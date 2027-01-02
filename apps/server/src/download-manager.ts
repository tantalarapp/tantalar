import { dirname } from "node:path";
import { downloadApp } from "./download-route.js";
import { EventTypes, extractionFailureReason, isDownloadClientError, spaceWaitWarning, validateDownloadStatus } from "@tantalar/contracts";
import { DownloadJobStore, importFailure, type Db } from "@tantalar/db";
import type { DownloadActivity, DownloadArticles, DownloadAvailability, DownloadJobRecord, DownloadState } from "@tantalar/contracts";
import type { Kysely } from "kysely";
import type { CapabilityProvider, ServiceContainer } from "./container.js";
import type { EventBus } from "./events.js";
import { safeJobError } from "./scheduler.js";

export const LOST_DOWNLOAD_REASON =
  "The download client no longer has this download. Remove it from the queue, then search for another release.";
export const AMBIGUOUS_DOWNLOAD_REASON =
  "Saved progress belongs to more than one download. Keep the files, remove the queue entry and search again.";
const INTEGRITY_REASON = "Downloaded data failed its integrity check. Retry or search for another release.";
const DOWNLOAD_CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const USENET_NATIVE_PLUGIN_ID = "dev.tantalar.plugin.usenet-native";
export const LOST_COMPLETED_WARNING =
  "The download client no longer reports this completed download, so it cannot be imported. Remove it from the queue.";

const NOT_IMPORTED_PREFIX = "Nothing was imported.";

/** A job that a person added by hand has no title to import to. */
const addedByHand = (job: Pick<DownloadJobRecord, "itemKey">): boolean => job.itemKey.startsWith("manual:");

/** The final text of a completed job that was added by hand, or undefined. */
export function notImportedNote(warnings: readonly string[]): string | undefined {
  return warnings.findLast(warning => warning.startsWith(NOT_IMPORTED_PREFIX));
}

/** Where the files of a job without a title are: the file itself, or the folder that holds all of them. */
function describeNotImported(files: readonly unknown[]): string {
  const paths = files.flatMap(file => typeof (file as { path?: unknown } | null)?.path === "string" ? [(file as { path: string }).path] : []);
  let place = paths[0];
  if (place !== undefined && paths.length > 1) {
    place = dirname(place);
    while (place !== dirname(place) && !paths.every(path => path.startsWith(`${place}/`))) place = dirname(place);
  }
  const why = `${NOT_IMPORTED_PREFIX} This download was added by hand and has no title in Tantalar.`;
  return place ? `${why} The files stay in ${place}` : `${why} The files stay in the folder of the download client.`;
}

/** Only a fixed message or the measured PAR2 block count can reach the queue. */
function recoveryFailure(error: string, receivedBytes: number | undefined): string {
  if (error === "The release is damaged and has no PAR2 recovery files.") {
    return receivedBytes === 0
      ? "No data or PAR2 recovery files arrived. Search for another release."
      : "The download is incomplete and has no PAR2 recovery files. Search for another release.";
  }
  const missing = /^PAR2 could not recover this release: it needs ([1-9]\d{0,8}) more recovery blocks?\./.exec(error)?.[1];
  if (missing) return `Repair needs ${missing} more recovery block${missing === "1" ? "" : "s"}. Search for another release.`;
  return "Recovery data could not repair this release. Search for another release or add a fill server.";
}

/** NZBGet gives a status and no text. */
const NZBGET_FAILURES: Readonly<Record<string, string>> = {
  "FAILURE/HEALTH": "Too much of this release is missing on the news servers of NZBGet. Search for another release.",
  "WARNING/HEALTH": "A part of this release is missing on the news servers of NZBGet. Search for another release.",
  "WARNING/SPACE": "NZBGet has not enough free space to unpack this download. Free some space, then retry.",
  "FAILURE/MOVE": "NZBGet could not move the finished files. Check the free space and the folder permissions of NZBGet, then retry.",
  "WARNING/PASSWORD": "This release needs a password. Search for another release.",
  "FAILURE/PAR": "NZBGet could not repair this release. Search for another release.",
  "FAILURE/UNPACK": "NZBGet could not unpack this release. Search for another release.",
  "WARNING/DAMAGED": "This release is damaged, and NZBGet is set to not repair it. Search for another release.",
  "WARNING/REPAIRABLE": "This release is damaged, and NZBGet is set to not repair it. Search for another release.",
  "DELETED/MANUAL": "Someone deleted this download in NZBGet. Retry, or search for another release.",
};

/** The reason that an app gives, or undefined for another client. Links and credentials stay out. */
function externalClientFailure(error: string): string | undefined {
  if (error === "qBittorrent: missingFiles") return "qBittorrent cannot find the files of this download. Check its download folder, then retry.";
  if (error.startsWith("qBittorrent: ")) return "qBittorrent stopped this download with an error. Check its log, free space and folder permissions, then retry.";
  const torrentApp = /^(Transmission|Deluge): /.exec(error)?.[1];
  // Their text can hold a path or a link.
  if (torrentApp) return /^Transmission: (?:No data found|Paused torrent as no data)/.test(error)
    ? "Transmission cannot find the files of this download. Check its download folder, then retry."
    : `${torrentApp} stopped this download with an error. Check its log, free space and folder permissions, then retry.`;
  if (error.startsWith("NZBGet: ")) return NZBGET_FAILURES[error.slice("NZBGet: ".length)] ?? "NZBGet stopped this download. Check its log, or search for another release.";
  if (!error.startsWith("SABnzbd: ")) return undefined;
  const text = safeJobError(error.slice("SABnzbd: ".length)).replaceAll("[provider URL]", "").replace(/\s+/g, " ").slice(0, 200).replace(/[\s.;:,?-]+$/, "").trim();
  // The text can also hold a release name, for example Lost.in.Space.r05.
  if (/(?<![\w.])(?:space|disk|write|permission)(?!\w*\.\w)/i.test(text)) return `SABnzbd stopped this download: ${text}. Check the free space and the folder permissions of SABnzbd, then retry.`;
  return text ? `SABnzbd stopped this download: ${text}. Search for another release.`
    : "SABnzbd stopped this download and gave no reason. Search for another release.";
}

/**
 * True when another release can help: the queue text sends the person to one.
 * An outage, a full disk or a missing tool stops each release, so such a job waits for Retry.
 */
export function isReleaseFault(job: DownloadJobRecord): boolean {
  const reason = job.failureReason ?? "";
  return /Search for (?:another|an unencrypted) release/.test(reason) || reason === INTEGRITY_REASON || reason === LOST_DOWNLOAD_REASON;
}

/**
 * The folder an import could not write. The library importer names the nearest
 * existing folder. Node file errors quote the path that failed.
 */
function blockedImportPath(message: string): string | null {
  const named = /destination is not writable: (\/.+?)\s*$/i.exec(message)?.[1];
  if (named) return named;
  return /\b(?:EACCES|EPERM|EROFS)\b[^']*'([^']+)'/.exec(message)?.[1] ?? null;
}

/** Provider errors arrive as typed errors in process and as `code: message` text over plugin RPC. */
export function isUnknownDownload(error: unknown): boolean {
  return isDownloadClientError(error, "unknown_download");
}

/**
 * Fail a job its client no longer has and record a DownloadFailed event in one
 * transaction, so the queue state and the notification cannot diverge.
 */
export async function reportLostDownload(db: Kysely<Db>, bus: EventBus, job: DownloadJobRecord): Promise<boolean> {
  const envelope = await db.transaction().execute(async (trx) => {
    if (!await new DownloadJobStore(trx).markLost(job.jobId, LOST_DOWNLOAD_REASON)) return null;
    return bus.append({
      type: EventTypes.DownloadFailed,
      producer: "core",
      payload: { downloadId: job.providerJobId, itemKey: job.itemKey, versionId: job.versionId, state: "failed", error: LOST_DOWNLOAD_REASON },
      ...(job.correlationId ? { correlationId: job.correlationId } : {}),
    }, trx);
  });
  if (!envelope) return false;
  await bus.fanout(envelope);
  return true;
}

/** A failed job changes only after a retry, which queues it again, or when its client recovers. */
export const FAILED_RECHECK_MS = 60_000;

/** True when syncDownloadJobs has a job to check: the same filter as its loop, without failed jobs on request. */
export async function hasDownloadSyncWork(jobs: Pick<DownloadJobStore, "list">, skipFailed = false): Promise<boolean> {
  return (await jobs.list()).some((job) => !job.removed && job.state !== "cancelled" && (!importFailure(job) || addedByHand(job))
    && !notImportedNote(job.warnings) && !(skipFailed && job.state === "failed"));
}

/** A reported activity is dropped when no sync confirmed it for this long, so a stopped provider never shows old work. */
const ACTIVITY_MAX_AGE_MS = 15_000;

/** Queue text when the PAR2 stall timer stopped a repair. Missing recovery blocks have their own text. */
export const PAR2_TIMEOUT_REASON =
  "PAR2 repair made no progress for 30 minutes and was stopped. This does not mean that recovery data is missing. Retry to run the repair again, or search for another release.";

/** Live provider facts of an active job that the queue shows but never saves. */
export interface DownloadLive {
  readonly activity?: DownloadActivity;
  readonly articles?: DownloadArticles;
  readonly availability?: DownloadAvailability;
}

/**
 * The last provider activity and article counts of each active job, in
 * memory only. They are not saved, so they cause no database writes; after
 * a restart the provider reports them again.
 */
export class DownloadActivities {
  readonly #entries = new Map<string, { live: DownloadLive; at: number }>();
  readonly #now: () => number;
  constructor(now: () => number = () => performance.now()) { this.#now = now; }

  set(jobId: string, live: DownloadLive | undefined): void {
    if (live?.activity || live?.articles || live?.availability) this.#entries.set(jobId, { live, at: this.#now() });
    else this.#entries.delete(jobId);
  }

  /** The facts with the activity's elapsed time now, or an empty object when none is current. */
  get(jobId: string): DownloadLive {
    const entry = this.#entries.get(jobId);
    if (!entry) return {};
    const age = this.#now() - entry.at;
    if (age > ACTIVITY_MAX_AGE_MS) {
      this.#entries.delete(jobId);
      return {};
    }
    const { activity, articles, availability } = entry.live;
    return {
      ...(activity ? { activity: { ...activity, elapsedMs: activity.elapsedMs + Math.max(0, Math.round(age)) } } : {}),
      ...(articles ? { articles } : {}),
      ...(availability ? { availability } : {}),
    };
  }

  /** Forget jobs that left the active queue. */
  keep(jobIds: Iterable<string>): void {
    const active = new Set(jobIds);
    for (const jobId of this.#entries.keys()) if (!active.has(jobId)) this.#entries.delete(jobId);
  }
}

const ETA_WINDOW_MS = 10_000;
const ETA_STALE_MS = 15_000;
const ETA_STALL_MS = 4_000;
const ETA_MIN_SPAN_MS = 500;
const ETA_MAX_MS = 99 * 24 * 3_600_000;

interface EtaSample {
  readonly at: number;
  readonly bytes: number;
  readonly retryCount: number;
}

/**
 * Rolling download rate window per active job, in memory only. Computes a
 * smoothed completion timestamp across sync ticks and drops stale or stalled
 * windows automatically.
 */
export class DownloadEtaTracker {
  readonly #windows = new Map<string, EtaSample[]>();
  readonly #now: () => number;
  readonly #wallNow: () => number;
  constructor(now: () => number = () => performance.now(), wallNow: () => number = () => Date.now()) {
    this.#now = now;
    this.#wallNow = wallNow;
  }

  sample(
    jobId: string,
    input: {
      readonly state: DownloadState;
      readonly receivedBytes: number;
      readonly sizeBytes: number;
      readonly retryCount: number;
      readonly hasActivity: boolean;
    },
  ): string | null {
    if (
      input.state !== "downloading"
      || input.hasActivity
      || !Number.isFinite(input.sizeBytes)
      || !Number.isFinite(input.receivedBytes)
      || input.sizeBytes <= 0
      || input.receivedBytes >= input.sizeBytes
    ) {
      this.#windows.delete(jobId);
      return null;
    }
    const now = this.#now();
    const bytes = Math.max(0, input.receivedBytes);
    const existing = this.#windows.get(jobId);
    const last = existing?.[existing.length - 1];
    const reset = !last
      || last.retryCount !== input.retryCount
      || bytes < last.bytes
      || now - last.at > ETA_STALE_MS
      || now < last.at;
    let window = reset ? [] : existing!.filter((entry) => now - entry.at <= ETA_WINDOW_MS);
    if (!reset && window.length === 0 && last) window = [last];
    if (!window.length || now > window[window.length - 1]!.at) {
      window.push({ at: now, bytes, retryCount: input.retryCount });
    }
    this.#windows.set(jobId, window);
    const first = window[0]!;
    const newest = window[window.length - 1]!;
    const firstAtCurrent = window.find((entry) => entry.bytes === newest.bytes)!;
    if (newest.at - firstAtCurrent.at >= ETA_STALL_MS) return null;
    const elapsedMs = newest.at - first.at;
    const deltaBytes = newest.bytes - first.bytes;
    if (elapsedMs < ETA_MIN_SPAN_MS || deltaBytes <= 0) return null;
    const remainingBytes = input.sizeBytes - bytes;
    const remainingMs = (remainingBytes / deltaBytes) * elapsedMs;
    if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > ETA_MAX_MS) return null;
    return new Date(this.#wallNow() + Math.round(remainingMs)).toISOString();
  }

  clear(jobId: string): void {
    this.#windows.delete(jobId);
  }

  /** Forget jobs that left the active queue. */
  keep(jobIds: Iterable<string>): void {
    const active = new Set(jobIds);
    for (const jobId of this.#windows.keys()) if (!active.has(jobId)) this.#windows.delete(jobId);
  }
}

type QueueJobOwner = { kind: "sync" | "import" | "control"; released: Promise<void>; release: () => void };

/**
 * One in-process owner for each queue job. The sync tick, the background
 * import and queue controls each claim a job before they write it, so their
 * writes never overlap. Imports run outside the sync tick, so a long copy does
 * not delay status updates for other jobs. One import runs at a time, because
 * the library lock rejects a second writer instead of waiting for it.
 */
export class QueueJobOwners {
  /** What each provider job does now, for Downloads. */
  readonly activities: DownloadActivities;
  /** Rolling ETA samples for active downloads. */
  readonly eta: DownloadEtaTracker;
  constructor(now?: () => number, wallNow?: () => number) {
    this.activities = new DownloadActivities(now);
    this.eta = new DownloadEtaTracker(now, wallNow);
  }
  readonly #owners = new Map<string, QueueJobOwner>();
  #import: Promise<void> | null = null;
  /** Start order of the last import attempt per job, so a deferred job cannot starve the others. */
  readonly #attempts = new Map<string, number>();
  #sequence = 0;
  #importFailure: unknown = null;
  #forgotImported = false;

  /** True until one sync asked the built-in Usenet client for downloads that it still holds after their import. */
  mustForgetImported(container: ServiceContainer): boolean {
    return !this.#forgotImported && container.providers(DOWNLOAD_CLIENT_CAPABILITY).some(provider => provider.pluginId === USENET_NATIVE_PLUGIN_ID);
  }

  forgotImported(): void {
    this.#forgotImported = true;
  }

  #take(jobId: string, kind: QueueJobOwner["kind"]): () => void {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const owner: QueueJobOwner = { kind, released, release };
    this.#owners.set(jobId, owner);
    return () => {
      if (this.#owners.get(jobId) === owner) this.#owners.delete(jobId);
      owner.release();
    };
  }

  /** The current owner kind of a job, if any. */
  owner(jobId: string): QueueJobOwner["kind"] | undefined {
    return this.#owners.get(jobId)?.kind;
  }

  /** The sync tick never waits: it skips a job that another owner holds. */
  claimForSync(jobId: string): (() => void) | null {
    return this.#owners.has(jobId) ? null : this.#take(jobId, "sync");
  }

  /**
   * A queue control waits for a sync pass or another control on the same job,
   * but never for an import. Null means that an import owns the job.
   */
  async claimForControl(jobId: string): Promise<(() => void) | null> {
    for (let owner = this.#owners.get(jobId); owner; owner = this.#owners.get(jobId)) {
      if (owner.kind === "import") return null;
      await owner.released;
    }
    return this.#take(jobId, "control");
  }

  get hasImportFailure(): boolean {
    return this.#importFailure !== null;
  }

  get importing(): boolean {
    return this.#import !== null;
  }

  /** Forget attempts of jobs that left the active queue. */
  keepAttempts(activeJobIds: Iterable<string>): void {
    const active = new Set(activeJobIds);
    for (const jobId of this.#attempts.keys()) if (!active.has(jobId)) this.#attempts.delete(jobId);
  }

  /** The ready job whose last import attempt started first; never-tried jobs come first. */
  nextImport(jobIds: readonly string[]): string | undefined {
    let next: string | undefined;
    for (const jobId of jobIds) {
      if (next === undefined || (this.#attempts.get(jobId) ?? 0) < (this.#attempts.get(next) ?? 0)) next = jobId;
    }
    return next;
  }

  /**
   * Start the one background import. Null when an import already runs or
   * another owner holds the job.
   */
  startImport(jobId: string, run: () => Promise<void>): Promise<void> | null {
    if (this.#import || this.#owners.has(jobId)) return null;
    this.#attempts.set(jobId, ++this.#sequence);
    const release = this.#take(jobId, "import");
    const task: Promise<void> = Promise.resolve()
      .then(run)
      .catch((error: unknown) => { this.#importFailure ??= error; })
      .finally(() => {
        release();
        this.#import = null;
      });
    this.#import = task;
    return task;
  }

  /** A failure of a finished background import, reported once by the next sync. */
  takeImportFailure(): unknown {
    const failure = this.#importFailure;
    this.#importFailure = null;
    return failure;
  }

  /** Wait for the running import. Shutdown calls this after the scheduler stops. */
  async drain(): Promise<void> {
    while (this.#import) await this.#import;
  }
}

export interface ImportHandoff {
  destinationPath: string;
  cleanupSource: string | null;
}

/**
 * Drop downloads that the built-in Usenet client still holds after their import.
 * Otherwise it checks and unpacks them again after each restart. Their files stay.
 */
async function forgetImported(jobs: DownloadJobStore, provider: CapabilityProvider, claims: QueueJobOwners): Promise<void> {
  try {
    const { downloads } = await provider.invoke("list", {}) as { downloads: Array<{ downloadId: string }> };
    for (const { downloadId } of downloads) {
      const job = await jobs.findByProvider(provider.pluginId, downloadId);
      if (!job?.importHandoffPath) continue; // Not imported: the download is still necessary.
      const release = claims.claimForSync(job.jobId);
      if (!release) continue; // The running import drops its own download.
      try {
        await provider.invoke("remove", { downloadId, keepFiles: true });
      } catch {
        // The next start tries again.
      } finally {
        release();
      }
    }
  } catch {
    // The next start tries again. The queue must not wait for this.
  }
}

/**
 * Mirror active provider jobs into the one core-owned queue.
 *
 * Without shared `owners`, the call owns its imports and waits for each one.
 * With shared owners, imports continue in the background after the call
 * returns; a later call reports their failures.
 */
export async function syncDownloadJobs(
  jobs: DownloadJobStore,
  container: ServiceContainer,
  onCompleted?: (job: DownloadJobRecord, provider: CapabilityProvider) => Promise<ImportHandoff | null>,
  /** Marks and reports a lost job; defaults to marking it only. */
  reportLost: (job: DownloadJobRecord) => Promise<unknown> = (job) => jobs.markLost(job.jobId, LOST_DOWNLOAD_REASON),
  owners?: QueueJobOwners,
): Promise<number> {
  const waitForImports = !owners;
  const claims = owners ?? new QueueJobOwners();
  if (claims.mustForgetImported(container)) {
    claims.forgotImported();
    await forgetImported(jobs, container.resolveProvider(DOWNLOAD_CLIENT_CAPABILITY, USENET_NATIVE_PLUGIN_ID), claims);
  }
  const active = (await jobs.list()).filter(
    (job) => !job.removed && job.state !== "cancelled",
  );
  let synced = 0;
  let reportFailure: unknown = claims.takeImportFailure();
  const ready = new Map<string, CapabilityProvider>();
  // An app on another computer can take seconds to fail. Ask it one time in each pass, so the other clients do not wait.
  const unanswered = new Set<string>();
  for (const job of active) {
    if (notImportedNote(job.warnings) || (importFailure(job) && !addedByHand(job))) continue;
    const release = claims.claimForSync(job.jobId);
    if (!release) continue; // An import or a queue control owns this job.
    try {
      const provider = await syncOne(job);
      if (provider) ready.set(job.jobId, provider);
    } finally {
      release();
    }
  }
  // Without shared owners, import every ready job now, one after another.
  // With shared owners, start at most one and let later ticks start the rest.
  claims.keepAttempts(active.map(job => job.jobId));
  claims.activities.keep(active.map(job => job.jobId));
  claims.eta.keep(active.map(job => job.jobId));
  while (ready.size > 0 && !claims.importing) {
    const jobId = claims.nextImport([...ready.keys()])!;
    const provider = ready.get(jobId)!;
    ready.delete(jobId);
    // importOne reads the job again under the import claim, so a removal since the sync pass is seen.
    const task = claims.startImport(jobId, () => importOne(jobId, provider));
    if (task && waitForImports) {
      await task;
      reportFailure ??= claims.takeImportFailure();
    }
  }
  if (reportFailure) throw reportFailure;
  return synced;

  /** Returns the provider when the job is ready to import. */
  async function syncOne(snapshot: DownloadJobRecord): Promise<CapabilityProvider | null> {
    // The snapshot can predate a queue removal or an import that finished during this tick.
    let job = await jobs.get(snapshot.jobId);
    // Earlier versions tried to import these jobs and stored a failure.
    if (job && addedByHand(job) && importFailure(job) && await jobs.retryImport(job.jobId)) job = await jobs.get(job.jobId);
    if (!job || job.removed || job.state === "cancelled" || importFailure(job)) return null;
    if (job.state === "completed" && job.importHandoffPath) {
      await jobs.remove(job.jobId);
      synced++;
      return null;
    }
    if (!job.providerJobId) {
      claims.eta.clear(job.jobId);
      await jobs.updateProgress(job.jobId, { etaAt: null, warning: "Legacy job has no provider identity." });
      return null;
    }
    if (unanswered.has(job.providerPluginId)) {
      claims.activities.set(job.jobId, undefined);
      claims.eta.clear(job.jobId);
      await jobs.updateProgress(job.jobId, { etaAt: null, warning: "Download provider status unavailable." });
      return null;
    }
    try {
      const provider = container.resolveProvider(DOWNLOAD_CLIENT_CAPABILITY, job.providerPluginId);
      const status = validateDownloadStatus(
        await provider.invoke("status", { downloadId: job.providerJobId }),
        { downloadId: job.providerJobId, itemKey: job.itemKey },
      );
      // An unbound client has no counters. Its zeros must not erase the last
      // progress the queue recorded before a restart.
      const unavailable = status.state === "failed" && !status.sizeBytes && !status.receivedBytes && !status.progressPercent;
      const receivedBytes = status.receivedBytes ?? Math.round(status.sizeBytes * (status.progressPercent / 100));
      // Only measure ETA from real transferred bytes; coarse whole-percent jumps produce wild estimates.
      const etaAt = unavailable || status.receivedBytes === undefined
        ? (claims.eta.clear(job.jobId), null)
        : claims.eta.sample(job.jobId, {
          state: status.state,
          receivedBytes: status.receivedBytes,
          sizeBytes: status.sizeBytes,
          retryCount: job.retryCount,
          hasActivity: Boolean(status.activity),
        });
      const updated = await jobs.updateProgress(job.jobId, {
        state: status.state,
        ...(!unavailable ? {
          progressPercent: status.progressPercent,
          sizeBytes: status.sizeBytes,
          receivedBytes,
        } : {}),
        etaAt,
        ...(status.error ? { warning: "Download provider reported a failure." } : {}),
        // Core writes its own text from the checked numbers, never provider text.
        spaceWait: status.state === "queued" && status.spaceWait ? spaceWaitWarning(status.spaceWait) : null,
      });
      // Only active work has an activity. A failed, paused or completed job shows its state.
      claims.activities.set(job.jobId, status.state === "queued" || status.state === "downloading"
        ? { ...(status.activity ? { activity: status.activity } : {}), ...(status.articles ? { articles: status.articles } : {}), ...(status.availability ? { availability: status.availability } : {}) }
        : undefined);
      if (status.state === "failed") {
        // Provider text can contain URLs or credentials; persist only reviewed recovery copy.
        const error = status.error ?? "";
        const extraction = extractionFailureReason(error);
        const reason = externalClientFailure(error) ?? (extraction !== undefined
          ? extraction
          : error.startsWith("Saved progress is ambiguous:")
          ? AMBIGUOUS_DOWNLOAD_REASON
          // Before the connection and recovery rules: a timeout is neither.
          : error.startsWith("PAR2 repair made no progress for 30 minutes")
          ? PAR2_TIMEOUT_REASON
          : /timed out|ECONNRESET|connection closed|ETIMEDOUT|EPIPE/.test(error)
          ? "The Usenet connection timed out or closed after retries. Retry to resume the saved download."
          : /authentication failed|NNTP password is not configured/.test(error)
            ? "The Usenet server rejected authentication. Check credentials and the provider connection limit, then retry."
          : /NNTP article exceeds \d+ bytes$/.test(error)
            ? "An article of this release is larger than Tantalar accepts. Search for another release."
          // Before the word rules: the name of a server can contain each of their words.
          : error.startsWith("NNTP server ")
            ? "The Usenet server did not answer correctly. Check its connection and settings, then retry."
          : error === "PAR2 repair could not start."
            ? "The repair tool could not start. Check the free memory of the server, then retry."
          : error === "PAR2 repair stopped before it finished."
            ? "The repair tool stopped before it finished. Check the memory and the download disk of the server, then retry."
          // A file error of the system. Its path can contain each word of the rules below.
          : /^E[A-Z0-9]+: /.test(error)
            ? "The server could not use the download files. Check the free space and the permissions of the download folder, then retry."
          : error === "Recovery files contain no playable media."
            ? "This release contains no playable video. Search for another release."
          : /unavailable on all configured servers/.test(error)
          ? "A Usenet article is missing on all configured servers. Search for another release or add a fill server."
          : /CRC|checksum|not valid yEnc data/i.test(error)
            ? INTEGRITY_REASON
            : /requires (?:par2cmdline|7-Zip)/.test(error)
              ? "Post-processing tools are unavailable. Install par2cmdline and 7-Zip, then restart Tantalar."
              : /password/i.test(error)
                ? "This archive requires a password. Search for an unencrypted release."
                : /PAR2|recovery/.test(error)
                  ? recoveryFailure(error, status.receivedBytes)
                  : /archive/i.test(error)
                    ? "Archive extraction failed. The release may be incomplete or unsupported. Search for another release."
                    : /free space|size limit/i.test(error)
                      ? "The download exceeded its storage limit. Check free space and download limits, then retry."
                      : "The download provider failed. Check its connection and settings, then retry.");
        if (job.failureReason !== reason) await jobs.markFailed(job.jobId, reason);
      }
      synced++;
      if (status.state === "completed" && addedByHand(job)) {
        const completed = await provider.invoke("completed-files", { downloadId: job.providerJobId }) as { files?: unknown[] } | null;
        await jobs.updateProgress(job.jobId, { warning: describeNotImported(completed?.files ?? []) });
        return null;
      }
      return status.state === "completed" && !updated.importHandoffPath && onCompleted ? provider : null;
    } catch (error) {
      claims.activities.set(job.jobId, undefined);
      claims.eta.clear(job.jobId);
      if (isUnknownDownload(error)) {
        // Keep the entry visible: a silent removal hid lost downloads from the user.
        if (job.state === "completed") {
          await jobs.updateProgress(job.jobId, { etaAt: null, warning: addedByHand(job)
            ? `${NOT_IMPORTED_PREFIX} This download was added by hand, and the download client no longer reports it.`
            : LOST_COMPLETED_WARNING });
        } else {
          // markLost is conditional: a queue removal can land between the snapshot and this write.
          // A failed report rolls back; keep syncing the other jobs and retry it next tick.
          try {
            await reportLost(job);
          } catch (failure) {
            reportFailure ??= failure;
          }
        }
        synced++;
        return null;
      }
      if (downloadApp(job.providerPluginId) && /did not answer|timed out|is not available|refused|answer that is not from/.test(String((error as Error).message))) {
        unanswered.add(job.providerPluginId);
      }
      await jobs.updateProgress(job.jobId, { etaAt: null, warning: "Download provider status unavailable." });
      return null;
    }
  }

  /** Runs while this import owns the job; a rejection reaches the next sync. */
  async function importOne(jobId: string, provider: CapabilityProvider): Promise<void> {
    // A removal or an earlier import can finish between the sync pass and this start.
    const job = await jobs.get(jobId);
    if (!job || job.removed || job.state !== "completed" || job.importHandoffPath || importFailure(job)) return;
    let result: ImportHandoff | null;
    try {
      result = await onCompleted!(job, provider);
      if (result === null) return; // Playback temporarily prevents replacement.
      await jobs.recordImportHandoff(jobId, result.destinationPath);
      await jobs.remove(jobId);
    } catch (error) {
      const message = String((error as Error).message ?? "");
      const blocked = blockedImportPath(message);
      const app = downloadApp(provider.pluginId);
      const reason = /could not be copied to the recycle bin/.test(message)
        ? "The old file stays in the library, because Tantalar could not copy it to the recycle bin. Check the free space and the permissions of the .tantalar-recycle folder in the library, then retry."
        : blocked && /EROFS|read-only file system|destination is not writable/i.test(message)
        ? `Tantalar cannot write to ${blocked}. Give Tantalar write access to this folder or choose a writable library, then retry.`
        : /EROFS|read-only file system|destination is not writable/i.test(message)
        ? "Tantalar cannot write to the destination. Choose a writable library before retrying."
        : /^The library of this title was removed/.test(message)
        ? message
        : /Tantalar cannot read the folder/.test(message)
        ? `${message.slice(message.indexOf("Tantalar cannot read the folder"))} Correct this, then retry.`
        : app && /outside_root: source/.test(message)
        ? `The files of this download are not in the finished downloads folder that Tantalar has for ${app.name}. Check that folder in Acquisition, ${app.kind === "nzb" ? "Usenet" : "Torrents"}, then retry.`
        : /outside_root|destination library|no import roots/.test(message)
        ? "Select an enabled destination library and check the configured download roots."
        : /Cannot identify the primary movie file/.test(message)
          ? "Cannot identify the primary movie file. Review the copies in Matching before retrying."
        : /collision|review_stale/.test(message)
          ? "A destination file or import review conflicts with this download. Review the library before retrying."
          : /is a disc copy/.test(message)
          ? "This download is a copy of a DVD or Blu-ray disc. Tantalar imports only separate video files. Choose another release."
          : /no supported video/.test(message)
            ? "No supported video was found in the completed download. Check extraction output."
            : /ERR_FS_FILE_TOO_LARGE/.test(message)
              ? "The importer cannot process this file size. Update the library importer."
              : /ENOSPC|disk full|not enough free space/i.test(message)
                ? "The destination has insufficient free space. Free space before retrying."
                : /staged copy verification failed/i.test(message)
                  ? "The copy checksum does not match the source. Check the source and destination storage before retrying."
                : /source file changed during import/i.test(message)
                  ? "The source file changed during import. Wait for the download to finish before retrying."
                : /import-in-progress/.test(message)
                  ? "The original import is still running. Wait for it to finish before retrying."
                : /timed out/.test(message)
                  ? "The importer timed out. Check storage and import progress. If the importer has stopped responding, restart the importer plugin before retrying."
                  : /EACCES|EPERM/.test(message)
                    ? blocked
                      ? `The importer cannot access ${blocked}. Give Tantalar access to this path, then retry.`
                      : "The importer cannot access the source or destination. Check folder permissions."
                    : "The library importer failed. Check importer health and destination settings.";
      await jobs.updateProgress(jobId, { warning: `Import failed: ${reason}` });
      throw new Error("Import failed. Check the queue before retrying the import.");
    }
    // A provider refusal or failure cannot turn a committed import into a retry.
    if (job.source !== "usenet" || provider.pluginId !== USENET_NATIVE_PLUGIN_ID) return;
    // Without its record, the client does not check and unpack the finished download again after a restart.
    const forget = () => provider.invoke("remove", { downloadId: job.providerJobId, keepFiles: true }).catch(() => undefined);
    if (!result.cleanupSource) {
      await forget();
      return;
    }
    try {
      const cleanup = await provider.invoke("cleanup-imported", {
        downloadId: job.providerJobId, destinationPath: result.destinationPath, sourcePath: result.cleanupSource,
      }) as { cleaned?: boolean } | null;
      if (cleanup?.cleaned === true) return;
    } catch {
      // Do not store provider errors or file paths in the queue.
    }
    await jobs.updateProgress(jobId, { warning: "Import complete. Usenet staging cleanup was not confirmed." });
    await forget();
  }
}
