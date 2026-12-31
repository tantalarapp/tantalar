import { createHash } from "node:crypto";
import { IndexerError } from "@tantalar/contracts";
import type { PluginDocumentStore } from "@tantalar/db";
import type { IndexerSettingsRecord } from "./indexer-settings.js";

const OWNER = "dev.tantalar.core.indexer-usage";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const defaults = { automaticPerHour: 20, automaticPerDay: 400, spacingSeconds: 3, repeatHours: 24, recoveryMinutes: 60 };
export type SearchLimits = typeof defaults;
export type Allowance = {
  remainingHour: number | null;
  remainingDay: number | null;
  recoverAt: string | null;
  reason: "hour" | "day" | "window" | "provider" | null;
};

interface Usage {
  automatic: number[];
  searches: number[];
  unsuccessful: Record<string, number>;
  last?: number;
  until: number;
  strikes: number;
}
export class Deferred extends IndexerError {
  constructor(message: string) { super("rate_limited", message); }
}
const digest = (key: string) => createHash("sha256").update(key).digest("hex");

function allowance(r: IndexerSettingsRecord, state: Usage, now: number): Allowance {
  const view: Allowance = { remainingHour: null, remainingDay: null, recoverAt: null, reason: null };
  let end = 0;
  function remaining(reason: Allowance["reason"], times: number[], limit: number, duration: number) {
    if (!limit) return null;
    const recent = times.filter(at => at > now - duration);
    if (recent.length >= limit) {
      const next = recent[recent.length - limit]! + duration;
      if (next > end) { end = next; view.reason = reason; }
    }
    return Math.max(0, limit - recent.length);
  }
  view.remainingHour = remaining("hour", state.automatic, r.budget.automaticPerHour, HOUR);
  view.remainingDay = remaining("day", state.automatic, r.budget.automaticPerDay, DAY);
  remaining("window", state.searches, r.maxSearchesPerWindow, r.windowMs);
  if (state.until > now) { view.reason = "provider"; end = state.until; }
  if (end) view.recoverAt = new Date(end).toISOString();
  return view;
}

// One turn includes the response. A queued search must see a 429 before it can send anything.
const queues = new Map<string, { manual: (() => void)[]; background: (() => void)[] }>();
export async function inTurn<T>(id: string, automatic: boolean, work: () => Promise<T>): Promise<T> {
  const queue = queues.get(id);
  if (queue) await new Promise<void>(resolve => (automatic ? queue.background : queue.manual).push(resolve));
  else queues.set(id, { manual: [], background: [] });
  try { return await work(); }
  finally {
    const current = queues.get(id)!;
    const next = current.manual.shift() ?? current.background.shift();
    if (next) next();
    else queues.delete(id);
  }
}

export class IndexerBudget {
  constructor(private store: PluginDocumentStore, private settingsOwner: string) {}

  async read(id: string): Promise<Usage> {
    return (await this.store.get(OWNER, id))?.doc as Usage | undefined
      ?? { automatic: [], searches: [], unsuccessful: {}, until: 0, strikes: 0 };
  }

  async view(record: IndexerSettingsRecord) {
    return allowance(record, await this.read(record.id), Date.now());
  }

  async remove(id: string) { await this.store.delete(OWNER, id); }

  async unsuccessful(id: string, key: string) {
    const state = await this.read(id);
    state.unsuccessful[digest(key)] = Date.now();
    await this.store.put(OWNER, id, state);
  }

  async run<T>(record: IndexerSettingsRecord, mode: "automatic" | "interactive" | "probe", key: string,
    work: (hooks: { beforeRequest(): Promise<void>; limited(retryAfter?: string): Promise<void>; empty(): void }) => Promise<T>,
    refusedIndexers = new Set<string>()) {
    const { id, budget, name } = record;
    const automatic = mode === "automatic";
    return inTurn(id, automatic, async () => {
      const state = await this.read(id);
      const save = async () => {
        await this.store.put(OWNER, id, state);
        // Deleting settings must not wait for a slow network response.
        if (!await this.store.get(this.settingsOwner, id)) {
          await this.remove(id);
          throw new Deferred("The indexer was removed.");
        }
      };
      const blocked = () => {
        if (refusedIndexers.has(id)) throw new Deferred("The indexer refused this batch.");
        if (state.until > Date.now()) throw new Deferred(`${name}: provider request limit, paused until ${new Date(state.until).toISOString()}`);
      };
      blocked();
      for (const [hash, at] of Object.entries(state.unsuccessful)) {
        if (at + budget.repeatHours * HOUR <= Date.now()) delete state.unsuccessful[hash];
      }
      if (automatic && state.unsuccessful[digest(key)] !== undefined) throw new Deferred(`${name} already searched this title recently`);
      let sent = false;
      let ended = false;
      const beforeRequest = async () => {
        blocked();
        const now = Date.now();
        state.searches = state.searches.filter(at => at > now - record.windowMs);
        state.automatic = state.automatic.filter(at => at > now - DAY);
        if (mode !== "probe" && record.maxSearchesPerWindow && state.searches.length >= record.maxSearchesPerWindow) {
          throw new Deferred(`${name} reached its limit of ${record.maxSearchesPerWindow} ${record.maxSearchesPerWindow === 1 ? "search" : "searches"} in ${record.windowMs / 1_000} ${record.windowMs === 1_000 ? "second" : "seconds"}, set in Indexers under Advanced settings`);
        }
        const status = allowance(record, state, now);
        if (automatic && status.reason) throw new Deferred(`${name} paused until ${status.recoverAt}`);
        const delay = state.last === undefined ? 0 : state.last + budget.spacingSeconds * 1000 - now;
        // Yield long waits between searches, but allow a redirect or next page to finish.
        if (!sent && delay > 10_000) throw new Deferred(`${name} is waiting until ${new Date(now + delay).toISOString()} between requests`);
        if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay).unref());
        if (ended) throw new Deferred("The search ended.");
        sent = true;
        state.last = Date.now();
        if (mode !== "probe" && record.maxSearchesPerWindow) state.searches.push(state.last);
        if (automatic && (budget.automaticPerDay || budget.automaticPerHour)) state.automatic.push(state.last);
        await save();
      };
      const limited = async (value?: string) => {
        refusedIndexers.add(id);
        const now = Date.now();
        const text = value?.trim() ?? "";
        const until = /^\d+$/.test(text) ? now + Number(text) * 1000 : Date.parse(text);
        const fallback = budget.recoveryMinutes * 60_000 * 2 ** Math.min(state.strikes, 6);
        state.until = Math.min(8.64e15, until > now ? until : now + fallback);
        state.strikes++;
        await save();
      };
      let empty = false;
      const result = await work({ beforeRequest, limited, empty: () => { empty = true; } })
        .finally(() => { ended = true; });
      const remember = empty && automatic && budget.repeatHours > 0;
      if (remember) state.unsuccessful[digest(key)] = Date.now();
      if (remember || state.strikes && state.until <= Date.now()) {
        if (state.until <= Date.now()) state.strikes = state.until = 0;
        await save();
      }
      return result;
    });
  }
}
