import { createHash } from "node:crypto";
import { IndexerError } from "@tantalar/contracts";
import type { PluginDocumentStore } from "@tantalar/db";
import type { IndexerSettingsRecord } from "./indexer-settings.js";

const OWNER = "dev.tantalar.core.indexer-usage";
/** The uploads of each indexer that were compared before. */
const SEEN = "dev.tantalar.core.indexer-feed";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Tantalar sets no quota of its own: only the indexer, or a person who knows its plan, limits the requests. */
export const defaults = {
  /** A limit for automatic requests that a person entered in an older version. 0 means none. */
  automaticPerHour: 0, automaticPerDay: 0,
  spacingSeconds: 3, repeatHours: 24, recoveryMinutes: 60, checkNewUploads: true };
export type SearchLimits = typeof defaults;
/** Older versions and their open pages also have `feedShare`, a part of the limits for new uploads. 0 turned the check off. */
export type OlderLimits = Partial<SearchLimits> & { readonly feedShare?: number };

/** Older versions saved their own quota of 20 requests per hour and 400 per day with each indexer. Another number came from a person. */
export function withoutOldQuota({ feedShare, ...limits }: OlderLimits): Partial<SearchLimits> {
  return { ...limits,
    ...(limits.automaticPerHour === 20 ? { automaticPerHour: 0 } : {}),
    ...(limits.automaticPerDay === 400 ? { automaticPerDay: 0 } : {}),
    ...(feedShare === 0 ? { checkNewUploads: false } : {}) };
}

/** The limits of a saved indexer. Only records of this version have `checkNewUploads`. */
export const savedLimits = (saved: OlderLimits = {}): SearchLimits =>
  ({ ...defaults, ...(saved.checkNewUploads === undefined ? withoutOldQuota(saved) : saved) });
export type Allowance = {
  remainingHour: number | null;
  remainingDay: number | null;
  /** What is left of the search limit that automatic searches and searches by hand share. */
  remainingWindow: number | null;
  recoverAt: string | null;
  reason: "hour" | "day" | "window" | "provider" | null;
};

/** How the indexer handled the last request. "unreachable" means that no answer came. */
export type Contact = "ok" | "limited" | "auth_failed" | "unreachable" | "failed";
/** What a search is for, so that a person can find the title again. */
export interface SearchSubject {
  readonly title: string;
  readonly kind?: "movie" | "series";
  readonly id?: string;
  readonly episodeKey?: string;
  readonly versionId?: string;
}
type Outcome = "found" | "empty" | "unsuitable" | "failed" | "limited";
interface RecentSearch extends SearchSubject {
  readonly key: string;
  readonly at: number;
  readonly automatic: boolean;
  readonly outcome: Outcome;
  /** One search can use more than one request, for more pages or a redirect. */
  readonly requests: number;
}
/** Requests and searches that started in one hour. */
interface HourCounts { automatic: number; manual: number; test: number; link: number; found: number; empty: number; failed: number;
  /** Requests for new uploads, then the uploads that they gave, those that matched a title, and those that were downloaded. */
  feed: number; uploads: number; matched: number; grabbed: number }
const noCounts = (): HourCounts => ({ automatic: 0, manual: 0, test: 0, link: 0, found: 0, empty: 0, failed: 0, feed: 0, uploads: 0, matched: 0, grabbed: 0 });
/** "probe" is a connection test. "link" opens the page of a release for its download link. "feed" reads new uploads.
 *  "draft" tests changes that are not saved: the account is the same, but the answer says nothing about the saved settings. */
type Mode = "automatic" | "interactive" | "probe" | "link" | "feed" | "draft";
const REQUESTS = { automatic: "automatic", interactive: "manual", probe: "test", link: "link", feed: "feed", draft: "test" } as const;

/** What the last read of new uploads gave. */
export interface FeedState {
  /** Changes with the address, the key and the categories, so a changed indexer starts again. */
  readonly source: string;
  /** The last read that got an answer or a failure. */
  readonly at?: number;
  /** The last time that a read was due, also when a limit stopped it. */
  readonly tried?: number;
  readonly state?: "ok" | "failed" | "unsupported";
  /** Failed reads in a row. */
  readonly failures: number;
  /** More uploads came since the read before than Tantalar may read. */
  readonly gap?: boolean;
}

interface Usage {
  automatic: number[];
  searches: number[];
  /** For each title: the last search without a suitable release, and how many of them followed each other. */
  unsuccessful: Record<string, [at: number, count: number]>;
  last?: number;
  until: number;
  strikes: number;
  contact?: { at: number; state: Contact };
  recent: RecentSearch[];
  hours: Record<string, HourCounts>;
  feed?: FeedState;
  /** Requests in a row without a usable answer. `source` changes with the connection settings, so a corrected indexer starts again. */
  failed?: { readonly source: string; readonly count: number };
}

export interface IndexerActivity {
  /** Requests by their cause, and searches by their outcome, in the last 24 hours. */
  readonly day: HourCounts;
  /** Titles that an automatic search leaves alone now, because the last search found nothing suitable. */
  readonly waitingTitles: number;
  readonly recent: ReadonlyArray<SearchSubject & {
    readonly at: string;
    readonly automatic: boolean;
    readonly outcome: Outcome;
    readonly requests: number;
    /** Automatic searches do not ask this indexer for the title before this time. */
    readonly retryAt: string | null;
  }>;
}

const RECENT = 20;
/** Keep the count of a title this long after its wait, because a long list can take days to come around. */
const FORGET_MS = 14 * DAY;

/** The wait doubles after each search in a row without a suitable release, up to 8 times and 7 days. */
function repeatWait(repeatHours: number, count: number): number {
  const first = repeatHours * HOUR;
  return Math.max(first, Math.min(first * 2 ** Math.min(count - 1, 3), 7 * DAY));
}

function waitEnd(r: IndexerSettingsRecord, state: Usage, key: string): number {
  const entry = state.unsuccessful[key];
  return entry && r.budget.repeatHours ? entry[0] + repeatWait(r.budget.repeatHours, entry[1]) : 0;
}

export class Deferred extends IndexerError {
  constructor(message: string) { super("rate_limited", message); }
}
/** Only this title waits. The indexer itself can still be asked. */
export class TitleWaits extends Deferred {}
/** No answer came back, so the address or the network can be wrong. */
export class Unreachable extends IndexerError {
  constructor(message: string) { super("unavailable", message); }
}
const KEY_LENGTH = 16;
/** More than the uploads that one read can give, so that the next read finds where the last one stopped. */
const SEEN_UPLOADS = 2_000;
const digest = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, KEY_LENGTH);

/** The indexer asks to wait: HTTP 429, or HTTP 503 with the time of the next try. */
export const asksToWait = ({ status, retryAfter }: { readonly status: number; readonly retryAfter?: string }): boolean =>
  status === 429 || (status === 503 && Boolean(retryAfter));

/** A longer wait than this could leave requests unused after the indexer gives new ones. */
const LONGEST_GUESS = 6 * HOUR;

/** The end of a pause after a refusal: the time that the indexer gives, or a wait that doubles with each refusal in a row. */
export function refusalEnd(retryAfter: string | undefined, recoveryMinutes: number, strikes: number, now: number): number {
  const text = retryAfter?.trim() ?? "";
  const until = /^\d+$/.test(text) ? now + Number(text) * 1000 : Date.parse(text);
  const first = recoveryMinutes * 60_000;
  return Math.min(8.64e15, until > now ? until : now + Math.max(first, Math.min(first * 2 ** Math.min(strikes, 6), LONGEST_GUESS)));
}

export const uploadKey = (guid: string) => digest(guid);

function contactOf(error: unknown): Contact {
  if (error instanceof Deferred) return "ok";
  if (error instanceof Unreachable) return "unreachable";
  const code = error instanceof IndexerError ? error.code : "";
  return code === "auth_failed" ? "auth_failed" : code === "rate_limited" ? "limited" : "failed";
}

function countHour(state: Usage, at: number): HourCounts {
  const hour = Math.floor(at / HOUR);
  for (const old of Object.keys(state.hours)) if (Number(old) <= hour - 24) delete state.hours[old];
  return state.hours[hour] = { ...noCounts(), ...state.hours[hour] };
}

/** One row for each title, with the newest search first. */
function addRecent(state: Usage, entry: RecentSearch): void {
  state.recent = [entry, ...state.recent.filter(old => old.key !== entry.key)].slice(0, RECENT);
}

/** A second answer inside the wait, for example from a search by hand, does not make the wait longer. */
function addUnsuccessful(r: IndexerSettingsRecord, state: Usage, key: string): void {
  const now = Date.now();
  const count = state.unsuccessful[key]?.[1] ?? 0;
  state.unsuccessful[key] = [now, count && waitEnd(r, state, key) > now ? count : count + 1];
}

/** New uploads are read at most this often. */
const FEED_EVERY = HOUR / 4;
/** An indexer without a list of new uploads is asked again after this time. */
const UNSUPPORTED_WAIT = DAY;
const FAILED_WAIT = 6 * HOUR;
/** Automatic searches wait after this many requests in a row without a usable answer. */
const FAILURES = 3;

/** The limits of automatic requests, each with its period. 0 means no limit. */
const limitsOf = (r: IndexerSettingsRecord) => [
  { reason: "hour", limit: r.budget.automaticPerHour, duration: HOUR },
  { reason: "day", limit: r.budget.automaticPerDay, duration: DAY },
  { reason: "window", limit: r.maxSearchesPerWindow, duration: r.windowMs },
] as const;

/** The time between two reads of new uploads. With a low limit it is the time of four requests, so that older titles get searches too. */
function feedInterval(r: IndexerSettingsRecord): number {
  return Math.max(FEED_EVERY, ...limitsOf(r).map(({ limit, duration }) => limit ? 4 * duration / limit : 0));
}

/** Why Tantalar does not read the new uploads of this indexer. Null when it does. */
export function feedOff(r: IndexerSettingsRecord): "off" | "site" | "categories" | null {
  if (!r.enabled || !r.automaticSearch || !r.budget.checkNewUploads) return "off";
  if (r.protocol === "site") return "site";
  return r.categories.length && !r.categories.some(id => [2, 5].includes(Math.floor(id / 1000))) ? "categories" : null;
}

export const feedSource = (r: IndexerSettingsRecord) => digest(JSON.stringify([r.protocol, r.baseUrl, r.apiKey, r.categories]));

/** Changes with each setting that can correct a broken indexer. */
const connection = (r: IndexerSettingsRecord) => digest(JSON.stringify([r.protocol, r.baseUrl, r.apiKey, r.site?.source, r.site?.values]));

function savedFeed(r: IndexerSettingsRecord, state: Usage): FeedState {
  const source = feedSource(r);
  return state.feed?.source === source ? state.feed : { source, failures: 0 };
}

function feedDue(r: IndexerSettingsRecord, feed: FeedState): number {
  if (!feed.at) return 0;
  const wait = feed.state === "unsupported" ? UNSUPPORTED_WAIT
    : feed.failures > 1 ? Math.max(feedInterval(r), Math.min(FEED_EVERY * 2 ** Math.min(feed.failures - 1, 5), FAILED_WAIT)) : feedInterval(r);
  return feed.at + wait;
}

/**
 * A read of new uploads that is due gets the last free request of a limit. Searches could otherwise take each one, and
 * one read serves all titles. The request is free for searches again when the read does not come, for example because its job is off.
 */
function feedWaits(r: IndexerSettingsRecord, state: Usage, now: number): boolean {
  const feed = savedFeed(r, state);
  const due = feedDue(r, feed);
  return !feedOff(r) && due <= now && Math.max(feed.tried ?? 0, due) > now - 2 * FEED_EVERY;
}

/** What the limits of an indexer leave for its automatic requests, and why it waits. */
function allowance(r: IndexerSettingsRecord, state: Usage, now: number): Allowance {
  const view: Allowance = { remainingHour: null, remainingDay: null, remainingWindow: null, recoverAt: null, reason: null };
  let end = 0;
  function remaining({ reason, limit, duration }: ReturnType<typeof limitsOf>[number]) {
    if (!limit) return null;
    const recent = (reason === "window" ? state.searches : state.automatic).filter(at => at > now - duration);
    if (recent.length >= limit) {
      const next = recent[recent.length - limit]! + duration;
      if (next > end) { end = next; view.reason = reason; }
    }
    return Math.max(0, limit - recent.length);
  }
  const [hour, day, window] = limitsOf(r);
  view.remainingHour = remaining(hour);
  view.remainingDay = remaining(day);
  view.remainingWindow = remaining(window);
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

/** What one check did with the uploads that it read. */
export interface ComparedUploads {
  /** The uploads that need no second look, the newest first. */
  readonly guids: readonly string[];
  /** The uploads whose download could not start now. */
  readonly again: readonly string[];
  readonly matched: number;
  readonly grabbed: number;
}

export class IndexerBudget {
  constructor(private store: PluginDocumentStore, private settingsOwner: string) {}

  async read(id: string): Promise<Usage> {
    const saved = (await this.store.get(OWNER, id))?.doc as Partial<Usage> | undefined;
    return {
      automatic: [], searches: [], until: 0, strikes: 0, recent: [], hours: {}, ...saved,
      // Older versions saved a longer key and only the time.
      unsuccessful: Object.fromEntries(Object.entries((saved?.unsuccessful ?? {}) as Record<string, number | [number, number]>)
        .map(([key, entry]) => [key.slice(0, KEY_LENGTH), typeof entry === "number" ? [entry, 1] : entry])),
    };
  }

  async view(record: IndexerSettingsRecord) {
    const state = await this.read(record.id);
    const now = Date.now();
    // The limits of automatic requests do not stop a search by hand.
    const byHand = allowance({ ...record, budget: { ...record.budget, automaticPerHour: 0, automaticPerDay: 0 } }, state, now);
    return {
      allowance: allowance(record, state, now),
      manualFrom: byHand.recoverAt,
      contact: state.contact ? { state: state.contact.state, at: new Date(state.contact.at).toISOString() } : null,
    };
  }

  async activity(record: IndexerSettingsRecord): Promise<IndexerActivity> {
    const now = Date.now();
    const state = await this.read(record.id);
    countHour(state, now);
    const day = noCounts();
    for (const hour of Object.values(state.hours)) for (const key of Object.keys(day) as (keyof HourCounts)[]) day[key] += hour[key] ?? 0;
    return {
      day,
      waitingTitles: Object.keys(state.unsuccessful).filter(key => waitEnd(record, state, key) > now).length,
      recent: state.recent.map(({ key, at, ...search }) => {
        const end = waitEnd(record, state, key);
        return { ...search, at: new Date(at).toISOString(), retryAt: end > now ? new Date(end).toISOString() : null };
      }),
    };
  }

  /** The end of the wait of one title at this indexer, or 0. */
  async waitsUntil(record: IndexerSettingsRecord): Promise<(key: string) => number> {
    const state = await this.read(record.id);
    return key => waitEnd(record, state, digest(key));
  }

  async remove(id: string) {
    await this.store.delete(OWNER, id);
    await this.store.delete(SEEN, id);
  }

  /** The state of the last read of new uploads, and when the next one is due. */
  async feed(record: IndexerSettingsRecord): Promise<FeedState & { due: number; waiting: boolean }> {
    const feed = savedFeed(record, await this.read(record.id));
    return { ...feed, due: feedDue(record, feed), waiting: (feed.tried ?? 0) > (feed.at ?? 0) };
  }

  /** The uploads that were compared before. Null before the first complete read of this source. */
  async seen(record: IndexerSettingsRecord): Promise<{ seen: ReadonlySet<string>; again: ReadonlySet<string> } | null> {
    const saved = (await this.store.get(SEEN, record.id))?.doc as { source?: string; seen?: string[]; again?: string[] } | undefined;
    return saved?.source === feedSource(record) && Array.isArray(saved.seen) ? { seen: new Set(saved.seen), again: new Set(saved.again ?? []) } : null;
  }

  /** Remember compared uploads, the newest first, those to compare again, and what they gave. Call it inside the turn of the indexer. */
  async compared(record: IndexerSettingsRecord, { guids, again, ...counts }: ComparedUploads) {
    if (!await this.store.get(this.settingsOwner, record.id)) return;
    const before = await this.seen(record);
    const added = guids.map(uploadKey).filter(key => !before?.seen.has(key));
    if (added.length || again.length || before?.again.size || !before) {
      await this.store.put(SEEN, record.id, { source: feedSource(record), seen: [...new Set([...added, ...before?.seen ?? []])].slice(0, SEEN_UPLOADS), again: again.map(uploadKey) });
    }
    if (!counts.matched && !counts.grabbed) return;
    const state = await this.read(record.id);
    const hour = countHour(state, Date.now());
    hour.matched += counts.matched;
    hour.grabbed += counts.grabbed;
    await this.store.put(OWNER, record.id, state);
  }

  /** Record the result of a read of new uploads. Call it inside the turn of the indexer. */
  async feedRead(record: IndexerSettingsRecord, result: Pick<FeedState, "state" | "gap"> & { uploads: number } | "deferred") {
    if (!await this.store.get(this.settingsOwner, record.id)) return;
    const state = await this.read(record.id);
    const now = Date.now();
    const feed = savedFeed(record, state);
    if (result === "deferred") state.feed = { ...feed, tried: now };
    else {
      state.feed = { source: feed.source, at: now, state: result.state, failures: result.state === "failed" ? feed.failures + 1 : 0, ...(result.gap ? { gap: true } : {}) };
      countHour(state, now).uploads += result.uploads;
    }
    await this.store.put(OWNER, record.id, state);
  }

  /** The indexer had releases for this title, but none of them was suitable. */
  async unsuccessful(record: IndexerSettingsRecord, key: string) {
    const state = await this.read(record.id);
    const hash = digest(key);
    if (record.budget.repeatHours) addUnsuccessful(record, state, hash);
    state.recent = state.recent.map(entry => entry.key === hash ? { ...entry, outcome: "unsuitable" } : entry);
    await this.store.put(OWNER, record.id, state);
  }

  async run<T>(record: IndexerSettingsRecord, mode: Mode, key: string,
    work: (hooks: { beforeRequest(): Promise<void>; limited(retryAfter?: string): Promise<void>; empty(): void; usedUp(): void }) => Promise<T>,
    refusedIndexers = new Set<string>(), subject?: SearchSubject) {
    const { id, budget, name } = record;
    const feed = mode === "feed";
    const automatic = mode === "automatic" || feed;
    const search = automatic || mode === "interactive";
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
      const hash = digest(key);
      if (mode === "automatic" && waitEnd(record, state, hash) > Date.now()) throw new TitleWaits(`${name} already searched this title recently`);
      const failures = state.failed?.source === connection(record) ? state.failed.count : 0;
      const failedUntil = failures < FAILURES ? 0 : (state.contact?.at ?? 0) + Math.min(FEED_EVERY * 2 ** Math.min(failures - FAILURES, 5), FAILED_WAIT);
      if (mode === "automatic" && failedUntil > Date.now()) throw new Deferred(`${name} did not answer correctly. The next try is after ${new Date(failedUntil).toISOString()}`);
      for (const old of Object.keys(state.unsuccessful)) {
        if (!budget.repeatHours || waitEnd(record, state, old) + FORGET_MS <= Date.now()) delete state.unsuccessful[old];
      }
      let sent = false;
      let requests = 0;
      let refused = false;
      let ended = false;
      const beforeRequest = async () => {
        blocked();
        const now = Date.now();
        state.searches = state.searches.filter(at => at > now - record.windowMs);
        state.automatic = state.automatic.filter(at => at > now - DAY);
        if (search && record.maxSearchesPerWindow && state.searches.length >= record.maxSearchesPerWindow) {
          throw new Deferred(`Tantalar paused searches on ${name}. The account reached its limit of ${record.maxSearchesPerWindow} ${record.maxSearchesPerWindow === 1 ? "search" : "searches"} in ${record.windowMs / 1_000} ${record.windowMs === 1_000 ? "second" : "seconds"}, set in Indexers under Account limits`);
        }
        const status = allowance(record, state, now);
        if (automatic && status.reason) throw new Deferred(`${name} paused until ${status.recoverAt}`);
        if (mode === "automatic" && feedWaits(record, state, now) && [status.remainingHour, status.remainingDay, status.remainingWindow].includes(1)) {
          throw new Deferred(`${name} uses its next request to read new uploads`);
        }
        const delay = state.last === undefined ? 0 : state.last + budget.spacingSeconds * 1000 - now;
        // Yield long waits between searches, but allow a redirect or next page to finish.
        if (!sent && delay > 10_000) throw new Deferred(`${name} is waiting until ${new Date(now + delay).toISOString()} between requests`);
        if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay).unref());
        if (ended) throw new Deferred("The search ended.");
        sent = true;
        state.last = Date.now();
        if (search && record.maxSearchesPerWindow) state.searches.push(state.last);
        if (automatic && (budget.automaticPerDay || budget.automaticPerHour)) state.automatic.push(state.last);
        countHour(state, state.last)[REQUESTS[mode]]++;
        requests++;
        await save();
      };
      const limited = async (value?: string) => {
        refusedIndexers.add(id);
        refused = true;
        state.until = refusalEnd(value, budget.recoveryMinutes, state.strikes, Date.now());
        state.strikes++;
        await save();
      };
      // The answer itself says that the plan has no request left, so the next one would be refused.
      const usedUp = () => {
        state.strikes = 0;
        state.until = Date.now() + budget.recoveryMinutes * 60_000;
      };
      let empty = false;
      const finish = async (contact: Contact, outcome: Outcome) => {
        if (mode === "draft") return save();
        const at = Date.now();
        state.contact = { at, state: contact };
        if (contact === "ok" || contact === "limited") delete state.failed;
        else state.failed = { source: connection(record), count: failures + 1 };
        if (subject) {
          if (outcome !== "limited" && outcome !== "unsuitable") countHour(state, at)[outcome]++;
          addRecent(state, { ...subject, key: hash, at, automatic, outcome, requests });
        }
        await save();
      };
      let result: T;
      try {
        result = await work({ beforeRequest, limited, empty: () => { empty = true; }, usedUp });
      } catch (error) {
        // A search that a local limit stopped before its last page has no outcome yet.
        const contact = refused ? "limited" : contactOf(error);
        if (sent && contact === "ok" && mode !== "draft") {
          state.contact = { at: Date.now(), state: contact };
          delete state.failed;
          await save().catch(() => undefined);
        } else if (sent) await finish(contact, contact === "limited" ? "limited" : "failed").catch(() => undefined);
        throw error;
      } finally { ended = true; }
      if (empty && mode === "automatic" && budget.repeatHours > 0) addUnsuccessful(record, state, hash);
      if (state.until <= Date.now()) state.strikes = state.until = 0;
      // The answer stays valid when the indexer was removed during the request.
      await finish("ok", empty ? "empty" : "found").catch((error: unknown) => { if (!(error instanceof Deferred)) throw error; });
      return result;
    });
  }
}
