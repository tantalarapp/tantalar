/**
 * Download transfer usage: bytes that download clients received from the
 * network, by Usenet server and torrent peers.
 *
 * Each client reports cumulative counters for its process session through the
 * optional `transfer-usage` operation. Core samples them every 2 s and keeps
 * only the positive difference, so a restart, a counter reset or a repeated
 * report cannot count a byte twice. Differences collect in memory and go to
 * one `plugin_documents` row per local day at most once a minute, and only
 * when bytes changed. An idle system makes no writes. A crash loses at most
 * the last unsaved minute; a normal shutdown saves it.
 *
 * The last 5 minutes of speed and disk readings stay in memory. A browser stops
 * its polls while its tab is hidden, and then asks for the samples it missed.
 */
import { MAX_TRANSFER_COUNTERS, validateTransferUsageReport, type TransferUsageCounter } from "@tantalar/contracts";
import { jsonText, PluginDocumentStore, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { ServiceContainer } from "./container.js";

export const DOWNLOAD_USAGE_OWNER = "dev.tantalar.core.download-usage";
const CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const SAMPLE_MS = 2_000;
const FLUSH_MS = 60_000;
const SPEED_WINDOW_MS = 10_000;
const RECENT_MS = 5 * 60_000;
const UNSUPPORTED_RETRY_MS = 10 * 60_000;
export const USAGE_RETENTION_DAYS = 400;

interface UsageEntry {
  kind: TransferUsageCounter["kind"];
  name: string;
  bytes: number;
}
type DayUsage = Map<string, UsageEntry>;

export interface UsageProvider {
  readonly id: string;
  readonly kind: TransferUsageCounter["kind"];
  readonly name: string;
  readonly totalBytes: number;
}

/** The disk that holds the download folder. Null sizes: it could not be read. */
export interface DiskReading {
  readonly kind: "usenet" | "torrent";
  readonly usedBytes: number | null;
  readonly totalBytes: number | null;
}

export interface SpeedSample {
  readonly sampledAt: string;
  readonly bytesPerSecond: number | null;
  readonly downloadDisk: DiskReading | null;
}

interface Coverage {
  readonly measuring: boolean;
  readonly excludedClients: readonly string[];
}

export interface UsageHistory extends Coverage {
  /** The server's local date now, and its time zone: the history uses both. */
  readonly today: string;
  readonly timeZone: string;
  readonly days: ReadonlyArray<{ date: string; totalBytes: number; providers: Record<string, number> }>;
  readonly providers: readonly UsageProvider[];
  readonly totalBytes: number;
}

/** Local calendar day, so the history matches the server clock. */
export function usageDay(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The local day `offset` calendar days from `at`. Calendar arithmetic stays correct over DST changes. */
export function shiftDay(at: number, offset: number): string {
  const date = new Date(at);
  return usageDay(new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, 12).getTime());
}

function addUsage(target: Map<string, DayUsage>, day: string, id: string, entry: UsageEntry): void {
  const usage = target.get(day) ?? new Map<string, UsageEntry>();
  usage.set(id, { kind: entry.kind, name: entry.name, bytes: (usage.get(id)?.bytes ?? 0) + entry.bytes });
  target.set(day, usage);
}

function parseDay(doc: unknown): DayUsage {
  const usage: DayUsage = new Map();
  const providers = (doc as { providers?: unknown } | null)?.providers;
  if (!providers || typeof providers !== "object") return usage;
  for (const [id, value] of Object.entries(providers as Record<string, unknown>)) {
    const entry = value as Partial<UsageEntry> | null;
    if (!entry || (entry.kind !== "usenet" && entry.kind !== "torrent") || typeof entry.name !== "string") continue;
    if (!Number.isSafeInteger(entry.bytes) || (entry.bytes as number) < 0) continue;
    usage.set(id, { kind: entry.kind, name: entry.name, bytes: entry.bytes as number });
  }
  return usage;
}

const errorText = (error: unknown) => String((error as Error)?.message ?? error);

export class DownloadUsageRecorder {
  readonly #db: Kysely<Db>;
  readonly #container: ServiceContainer;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #disk: () => Promise<DiskReading | null>;
  /** Last counted value per client session and counter key. */
  readonly #cursors = new Map<string, { session: string; bytes: Map<string, number> }>();
  readonly #unsupported = new Map<string, number>();
  readonly #errors = new Map<string, string>();
  #pending = new Map<string, DayUsage>();
  /** Flush and history run one at a time, so history never sees a byte in memory and in the database. */
  #lock: Promise<unknown> = Promise.resolve();
  #ticks: Array<{ at: number; bytes: number }> = [];
  #recent: SpeedSample[] = [];
  #recording = false;
  #lastFlushAt: number;
  #prunedDay: string | null = null;
  #sampling: Promise<number> | null = null;
  #flushing: Promise<void> | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: {
    db: Kysely<Db>; container: ServiceContainer; now?: () => number; log?: (message: string) => void;
    disk?: () => Promise<DiskReading | null>;
  }) {
    this.#db = deps.db;
    this.#container = deps.container;
    this.#now = deps.now ?? Date.now;
    this.#log = deps.log ?? (() => undefined);
    this.#disk = deps.disk ?? (async () => null);
    this.#lastFlushAt = this.#now();
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick().catch(error => this.#log(`download usage sample failed: ${errorText(error)}`)), SAMPLE_MS);
    this.#timer.unref();
  }

  /** Stop sampling, take a last sample while the clients still answer, and save. */
  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#sampling;
    await this.sample();
    // An earlier flush already took its batch before the last sample.
    await this.#flushing;
    await this.flush();
  }

  #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#lock.then(run, run);
    this.#lock = result.catch(() => undefined);
    return result;
  }

  /** One sample for the live chart, and a save when the flush interval has passed. */
  async tick(): Promise<void> {
    const at = await this.sample();
    await Promise.all([this.#record(at), this.#now() - this.#lastFlushAt >= FLUSH_MS ? this.flush() : undefined]);
  }

  /**
   * Keeps the speed with a disk reading. A disk that does not answer delays only this list:
   * the byte counts and the saves continue, and no second read starts.
   */
  async #record(at: number): Promise<void> {
    const sampledAt = new Date(at).toISOString();
    if (this.#recording || this.#recent.at(-1)?.sampledAt === sampledAt) return;
    this.#recording = true;
    const { bytesPerSecond } = this.speed();
    try {
      const downloadDisk = await this.#disk().catch(() => null);
      // Times only go up: samples from before a clock correction would come after this one.
      const kept = this.#recent.filter(sample => sample.sampledAt < sampledAt && Date.parse(sample.sampledAt) >= at - RECENT_MS);
      this.#recent = [...kept, { sampledAt, bytesPerSecond, downloadDisk }];
    } finally {
      this.#recording = false;
    }
  }

  /** Samples of the last 5 minutes, oldest first, or only those after `since`. */
  recent(since = 0): readonly SpeedSample[] {
    const from = Math.max(since + 1, this.#now() - RECENT_MS);
    return this.#recent.filter(sample => Date.parse(sample.sampledAt) >= from);
  }

  /** Counts the new bytes and gives the time of the sample. */
  sample(): Promise<number> {
    this.#sampling ??= this.#sample().finally(() => { this.#sampling = null; });
    return this.#sampling;
  }

  async #sample(): Promise<number> {
    const at = this.#now();
    const day = usageDay(at);
    let tickBytes = 0;
    let measured = 0;
    // A failed client or a restarted session hides when its bytes arrived. Restart the speed window,
    // so the speed reads unavailable instead of 0 B/s, and the catch-up bytes become the new baseline.
    let unknownTiming = false;
    for (const provider of this.#container.providers(CLIENT_CAPABILITY)) {
      const pluginId = provider.pluginId;
      if ((this.#unsupported.get(pluginId) ?? 0) > at) continue;
      let cursor = this.#cursors.get(pluginId);
      let report;
      try {
        report = validateTransferUsageReport(await provider.invoke("transfer-usage", {}));
        // A cumulative report may add keys, but the per-session limit still applies.
        if (cursor?.session === report.session && cursor.bytes.size + report.counters.length > MAX_TRANSFER_COUNTERS) {
          const keys = new Set([...cursor.bytes.keys(), ...report.counters.map(counter => counter.key)]);
          if (keys.size > MAX_TRANSFER_COUNTERS) throw new Error("Too many transfer counters in this session");
        }
      } catch (error) {
        const message = errorText(error);
        if (message.includes("unknown operation")) {
          this.#unsupported.set(pluginId, at + UNSUPPORTED_RETRY_MS);
          continue;
        }
        unknownTiming = true;
        if (!this.#errors.has(pluginId)) {
          // Log once per outage with fixed text: client errors can quote hosts or paths.
          // The next good report of the same session counts the missed bytes.
          this.#errors.set(pluginId, message);
          this.#log(`download usage from ${pluginId} is unavailable; its bytes are counted when it answers again`);
        }
        continue;
      }
      // Bytes missed during the outage arrive now: they start a new speed window.
      if (this.#errors.delete(pluginId)) unknownTiming = true;
      this.#unsupported.delete(pluginId);
      measured += 1;
      if (!cursor || cursor.session !== report.session) {
        // A new session started from zero, so all of its bytes are new.
        if (cursor) unknownTiming = true;
        cursor = { session: report.session, bytes: new Map() };
        this.#cursors.set(pluginId, cursor);
      }
      for (const counter of report.counters) {
        const previous = cursor.bytes.get(counter.key) ?? 0;
        // A counter that went down was reset inside the session; count from zero.
        if (counter.bytes < previous) unknownTiming = true;
        const delta = counter.bytes >= previous ? counter.bytes - previous : counter.bytes;
        cursor.bytes.set(counter.key, counter.bytes);
        if (delta <= 0) continue;
        tickBytes += delta;
        addUsage(this.#pending, day, `${pluginId}|${counter.key}`, { kind: counter.kind, name: counter.name, bytes: delta });
      }
    }
    if (measured === 0) {
      // No client measures transfers: the speed is unknown, not zero.
      this.#ticks = [];
      return at;
    }
    if (unknownTiming) this.#ticks = [];
    this.#ticks.push({ at, bytes: tickBytes });
    this.#ticks = this.#ticks.filter(tick => at - tick.at <= SPEED_WINDOW_MS);
    return at;
  }

  #coverage(): Coverage {
    const excludedClients = this.#container.providers(CLIENT_CAPABILITY)
      .map(provider => provider.pluginId)
      .filter(id => this.#unsupported.has(id) || this.#errors.has(id));
    return { measuring: this.#ticks.length > 0, excludedClients };
  }

  /**
   * Bytes per second over the last 10 s for reporting clients, independent of the
   * queue filters. Null before two samples or when sampling stopped.
   */
  speed(): Coverage & { bytesPerSecond: number | null; sampledAt: string | null } {
    const coverage = this.#coverage();
    const last = this.#ticks.at(-1);
    const first = this.#ticks[0];
    if (!last || !first) return { ...coverage, bytesPerSecond: null, sampledAt: null };
    const sampledAt = new Date(last.at).toISOString();
    if (this.#now() - last.at > SAMPLE_MS * 3 || last.at === first.at) return { ...coverage, bytesPerSecond: null, sampledAt };
    // The first sample is the baseline: its bytes arrived before the window started.
    const bytes = this.#ticks.slice(1).reduce((sum, tick) => sum + tick.bytes, 0);
    return { ...coverage, bytesPerSecond: Math.round(bytes * 1_000 / (last.at - first.at)), sampledAt };
  }

  flush(): Promise<void> {
    this.#flushing ??= this.#exclusive(() => this.#flush()).finally(() => { this.#flushing = null; });
    return this.#flushing;
  }

  async #flush(): Promise<void> {
    this.#lastFlushAt = this.#now();
    const batch = this.#pending;
    if (batch.size === 0) return;
    this.#pending = new Map();
    try {
      await this.#db.transaction().execute(async (trx) => {
        const store = new PluginDocumentStore(trx);
        for (const [day, usage] of batch) {
          const saved = parseDay((await store.get(DOWNLOAD_USAGE_OWNER, day))?.doc ?? null);
          for (const [id, entry] of usage) {
            saved.set(id, { kind: entry.kind, name: entry.name, bytes: (saved.get(id)?.bytes ?? 0) + entry.bytes });
          }
          await store.put(DOWNLOAD_USAGE_OWNER, day, { version: 1, providers: Object.fromEntries(saved) });
        }
      });
    } catch (error) {
      // Keep the bytes for the next save. The transaction wrote nothing, so nothing counts twice.
      for (const [day, usage] of batch) for (const [id, entry] of usage) addUsage(this.#pending, day, id, entry);
      this.#log(`download usage save failed: ${errorText(error)}`);
      return;
    }
    const today = usageDay(this.#now());
    if (this.#prunedDay !== today) {
      this.#prunedDay = today;
      const cutoff = shiftDay(this.#now(), -USAGE_RETENTION_DAYS);
      await this.#db.deleteFrom("plugin_documents").where("pluginId", "=", DOWNLOAD_USAGE_OWNER).where("docKey", "<", cutoff).execute()
        .catch(error => this.#log(`download usage cleanup failed: ${errorText(error)}`));
    }
  }

  /** Days with usage in the last `days` local days, newest first, including bytes not yet saved. */
  history(days: number): Promise<UsageHistory> {
    return this.#exclusive(() => this.#history(days));
  }

  async #history(days: number): Promise<UsageHistory> {
    const span = Math.max(1, Math.min(USAGE_RETENTION_DAYS, Math.floor(days) || 1));
    const from = shiftDay(this.#now(), 1 - span);
    const rows = await this.#db.selectFrom("plugin_documents").select(["docKey", jsonText("doc")])
      .where("pluginId", "=", DOWNLOAD_USAGE_OWNER).where("docKey", ">=", from).execute();
    const merged = new Map<string, DayUsage>();
    for (const row of rows) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(row.docKey)) continue;
      for (const [id, entry] of parseDay(JSON.parse(row.doc))) addUsage(merged, row.docKey, id, entry);
    }
    for (const [day, usage] of this.#pending) if (day >= from) for (const [id, entry] of usage) addUsage(merged, day, id, entry);
    const providers = new Map<string, { kind: UsageEntry["kind"]; name: string; totalBytes: number }>();
    // Only days with measured bytes: a missing day can mean no transfers or no measurement.
    const out = [...merged].sort(([a], [b]) => b.localeCompare(a)).map(([date, usage]) => {
      let totalBytes = 0;
      const byProvider: Record<string, number> = {};
      for (const [id, entry] of usage) {
        totalBytes += entry.bytes;
        byProvider[id] = entry.bytes;
        const known = providers.get(id);
        // Days are newest first, so the first name seen is the current one.
        providers.set(id, { kind: entry.kind, name: known?.name ?? entry.name, totalBytes: (known?.totalBytes ?? 0) + entry.bytes });
      }
      return { date, totalBytes, providers: byProvider };
    });
    const list = [...providers].map(([id, p]) => ({ id, kind: p.kind, name: p.name, totalBytes: p.totalBytes }))
      .sort((a, b) => b.totalBytes - a.totalBytes || a.name.localeCompare(b.name));
    return {
      ...this.#coverage(),
      today: usageDay(this.#now()),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      days: out,
      providers: list,
      totalBytes: list.reduce((sum, p) => sum + p.totalBytes, 0),
    };
  }
}
