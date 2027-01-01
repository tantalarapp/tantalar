/**
 * dev.tantalar.plugin.torrent-native — embedded torrent
 * engine plugin. First-party; speaks the provider-neutral download-client
 * schema from @tantalar/contracts plus a torrent-engine capability surface
 * (piece verification, file selection, storage safety).
 *
 * NO qBittorrent or any external daemon: transfers run through the injected
 * TorrentEngine seam. Tests use MemoryTorrentEngine with legal synthetic
 * .torrent fixtures — no real trackers, no copyrighted content.
 *
 * Tantalar owns everything else here:
 *  - Durable job + resume state via ctx.storage (core DB, survives restart);
 *  - Storage-safety controls: root containment fail-closed on every write,
 *    free-space stop thresholds (fs.statfs), per-root quotas, cleanup;
 *  - Queue order, pause/resume/retry/recovery;
 *  - Events for every mutation with the caller's correlationId.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { runPlugin, definePlugin, cacheReleaseSource, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import {
  PROTOCOL_VERSION,
  validateManifest,
  validateDownloadRequest,
  DownloadClientError,
  EventTypes,
  TransferMeter,
  validateSpeedLimit,
  type DownloadState,
  type DownloadStatus,
  type ProviderSpeedLimit,
  byQueuePosition,
  moveInQueue,
  parseQueueMove,
  queueOrder,
  type QueueEntry,
  type QueueMoveResult,
  type QueueOrder,
} from "@tantalar/contracts";
import {
  DEFAULT_TORRENT_LIMITS,
  MemoryTorrentEngine,
  parseMagnet,
  parseTorrentFile,
  type EngineTorrent,
  type TorrentEngine,
} from "./engine.js";
import { WebTorrentEngine, type TrackerMode } from "./webtorrent-engine.js";
import {
  TRACKER_RULES_CAPABILITY,
  matchTrackerRule,
  evaluateObligations,
  validateTrackerRule,
  TrackerRuleError,
  type TrackerRule,
  type ObligationReport,
  type SeedingStats,
} from "@tantalar/contracts";

const CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const ENGINE_CAPABILITY = "dev.tantalar.capability.torrent.engine";
const PLUGIN_ID = "dev.tantalar.plugin.torrent-native";

const RESUME_KEY = "resume-state";
const ROOTS_KEY = "configured-download-roots";
const SETTINGS_KEY = "configured-settings";
/** Separate from SETTINGS_KEY: configure() rewrites that document whole. */
const DOWNLOAD_SETTINGS_KEY = "download-settings";
/** Separate from the download settings: an older version refuses a settings document with an unknown field. */
const SPEED_LIMITS_KEY = "speed-limits";
const MAX_CONCURRENT_LIMIT = 1_000;
const MAX_DOWNLOAD_ROOTS = 32;
const MAX_ROOT_PATH_BYTES = 4_096;
const TRACKER_MODES = new Set<TrackerMode>(["disabled", "loopback", "public"]);

interface EngineConfig {
  /** Absolute directories the engine may write into. Required: fail closed without one. */
  downloadRoots: string[];
  /** Stop all transfers when a root's free space falls below this (bytes). */
  minFreeBytes: number;
  /** Per-job byte quota (0 = unlimited). */
  maxJobBytes: number;
  /** Max concurrent downloading jobs (queue order control). */
  maxConcurrent: number;
  /** Real transport by default. Memory is an explicit deterministic test seam. */
  engineMode: "webtorrent" | "memory";
  /** Network policy: public (default, internet), loopback (test tracer), or disabled. */
  trackerMode: TrackerMode;
  maxMetadataBytes: number;
  maxTorrentFiles: number;
  maxTorrentPathBytes: number;
  maxTorrentPieces: number;
  metadataTimeoutMs: number;
  progressIntervalMs: number;
  /** Default upload speed limit in bytes/sec (0 = unlimited); persisted speed-limits override it. */
  uploadLimitBytesPerSecond: number;
  /**
   * Test/deterministic seam: when set (>= 0), freeBytes reports exactly this
   * value instead of querying the filesystem. Ambient disk activity cannot
   * invalidate threshold checks while it is active.
   */
  freeBytesOverride?: number;
}

function boundedNumber(
  raw: unknown,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  const value = raw === undefined || raw === null ? fallback : Number(raw);
  if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`torrent-native: ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function loadConfig(): EngineConfig {
  const raw = JSON.parse(process.env["TANTALAR_PLUGIN_CONFIG"] ?? "{}") as Record<string, unknown>;
  const roots = Array.isArray(raw.downloadRoots)
    ? (raw.downloadRoots as unknown[]).map(String).filter((r) => r.trim().length > 0)
    : [];
  return {
    downloadRoots: roots.map((r) => resolve(r)),
    minFreeBytes: boundedNumber(raw.minFreeBytes, 0, "minFreeBytes", 0, Number.MAX_SAFE_INTEGER),
    maxJobBytes: boundedNumber(raw.maxJobBytes, 0, "maxJobBytes", 0, Number.MAX_SAFE_INTEGER),
    maxConcurrent: boundedNumber(raw.maxConcurrent, 2, "maxConcurrent", 1, MAX_CONCURRENT_LIMIT),
    engineMode: raw.engineMode === "memory" ? "memory" : "webtorrent",
    trackerMode: raw.trackerMode === undefined || raw.trackerMode === null
      ? "public"
      : raw.trackerMode === "public"
        ? "public"
        : raw.trackerMode === "loopback"
          ? "loopback"
          : "disabled",
    maxMetadataBytes: boundedNumber(
      raw.maxMetadataBytes,
      DEFAULT_TORRENT_LIMITS.maxMetadataBytes,
      "maxMetadataBytes",
      16 * 1024,
      10 * 1024 * 1024,
    ),
    maxTorrentFiles: boundedNumber(raw.maxTorrentFiles, DEFAULT_TORRENT_LIMITS.maxFiles, "maxTorrentFiles", 1, 100_000),
    maxTorrentPathBytes: boundedNumber(
      raw.maxTorrentPathBytes,
      DEFAULT_TORRENT_LIMITS.maxPathBytes,
      "maxTorrentPathBytes",
      64,
      16 * 1024,
    ),
    maxTorrentPieces: boundedNumber(
      raw.maxTorrentPieces,
      DEFAULT_TORRENT_LIMITS.maxPieces,
      "maxTorrentPieces",
      1,
      4_000_000,
    ),
    // Keep metadata wait strictly under the 10 s supervisor plugin-call limit
    // so slow magnet fetches fail cleanly instead of creating orphan jobs.
    metadataTimeoutMs: boundedNumber(raw.metadataTimeoutMs, 7_500, "metadataTimeoutMs", 1_000, 8_000),
    progressIntervalMs: boundedNumber(raw.progressIntervalMs, 1_000, "progressIntervalMs", 250, 10_000),
    uploadLimitBytesPerSecond: raw.uploadLimitBytesPerSecond === undefined || raw.uploadLimitBytesPerSecond === null
      ? 0
      : validateSpeedLimit(raw.uploadLimitBytesPerSecond),
    ...(raw.freeBytesOverride !== undefined && raw.freeBytesOverride !== null
      ? { freeBytesOverride: Number(raw.freeBytesOverride) }
      : {}),
  };
}

function validateDownloadRoots(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new DownloadClientError("invalid_request", "downloadRoots must be an array");
  }
  if (raw.length > MAX_DOWNLOAD_ROOTS) {
    throw new DownloadClientError(
      "invalid_request",
      `downloadRoots cannot contain more than ${MAX_DOWNLOAD_ROOTS} entries`,
    );
  }

  const roots: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
      throw new DownloadClientError("invalid_request", "each download root must be a non-empty path without surrounding whitespace");
    }
    if (!isAbsolute(value) || Buffer.byteLength(value, "utf8") > MAX_ROOT_PATH_BYTES || /[\0-\x1f\x7f]/u.test(value)) {
      throw new DownloadClientError("invalid_request", "each download root must be a valid bounded absolute path");
    }
    const root = resolve(value);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(root);
    } catch {
      throw new DownloadClientError("invalid_request", `download root does not exist: ${root}`);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new DownloadClientError("invalid_request", `download root must be a real directory, not a symlink: ${root}`);
    }
    if (!seen.has(root)) {
      seen.add(root);
      roots.push(root);
    }
  }
  return roots;
}

// ---- Durable resume document ----------------------------------------------------

interface StoredJob {
  versionId?: string;
  sourceFingerprint?: string;
  itemKey: string;
  title: string;
  infoHash: string;
  sourceKind: "file" | "magnet";
  sourcePath?: string;
  magnetUri?: string;
  downloadId: string;
  queuePosition: number;
  selectedFiles?: string[];
  downloadPath?: string;
  correlationId?: string;
  /** Size and times of the files when every piece was verified. See EngineTorrent. */
  verifiedStamp?: string;
  sizeBytes?: number;
  receivedBytes?: number;
  done?: boolean;
  paused?: boolean;
  /** A person paused it. Older versions also saved a VPN pause in "paused". */
  pausedByPerson?: boolean;
}

interface ResumeDoc {
  jobs: Record<string, StoredJob>; // downloadId -> job
  seq: number;
  /** Per-tracker rules, durable across restart. */
  rules?: Record<string, TrackerRule>;
}

function emptyResume(): ResumeDoc {
  return { jobs: {}, seq: 0, rules: {} };
}

let emitFn: PluginContext["emit"] | null = null;
let logFn: PluginContext["log"] | null = null;
/** Cross-capability invoke bridge for the kill-switch gate (null when unmounted). */
let invokeCtx: Pick<PluginContext, "invoke" | "releaseRequest"> | null = null;
let storeGet: ((key: string) => Promise<{ doc: unknown } | null>) | null = null;
let storePut: ((key: string, doc: unknown) => Promise<void>) | null = null;
let progressTimer: NodeJS.Timeout | null = null;
let progressPollActive = false;
const lastPublishedProgress = new Map<string, string>();
/** Jobs queued for background recovery (not yet in the engine, but not lost). */
const pendingRecovery = new Set<string>();
/** Jobs intentionally suspended while internet downloads are off or VPN blocks. */
const suspendedJobs = new Set<string>();
/**
 * Info hashes that Tantalar itself paused: the download-slot scheduler, because
 * maxConcurrent unfinished torrents already download, or the VPN check. They are
 * not manual pauses: they report "queued", are not saved as paused, and start
 * again when the VPN check passes and a slot is free. Completed torrents need no slot.
 */
const heldTorrents = new Set<string>();
let recoveryGeneration = 0;
let recoveryWork: Promise<void> = Promise.resolve();

let cfg: EngineConfig = loadConfig();
let engine: TorrentEngine = new MemoryTorrentEngine();
let engineInjected = false;
/** Swap the transport (tests inject MemoryTorrentEngine seeds this way). */
export function setEngine(next: TorrentEngine): void {
  engine = next;
  engineInjected = true;
}
export function currentEngine(): TorrentEngine {
  return engine;
}

async function loadResume(): Promise<ResumeDoc> {
  if (!storeGet) throw new Error("not mounted");
  const hit = await storeGet(RESUME_KEY);
  if (!hit || typeof hit.doc !== "object" || hit.doc === null) return emptyResume();
  const doc = hit.doc as Partial<ResumeDoc>;
  return { jobs: doc.jobs ?? {}, seq: doc.seq ?? 0, rules: doc.rules ?? {} };
}

async function saveResume(doc: ResumeDoc): Promise<void> {
  if (!storePut) throw new Error("not mounted");
  await storePut(RESUME_KEY, doc);
}

let resumeUpdates: Promise<unknown> = Promise.resolve();

/**
 * Serialized read-change-save of the saved document, as in the Usenet client.
 * With separate load and save calls, a slow add or a progress save from an old
 * read brought removed jobs back. Do not call it again inside `change`.
 */
function updateResume<T>(change: (doc: ResumeDoc) => T): Promise<T> {
  const update = resumeUpdates.then(async () => {
    const doc = await loadResume();
    const before = JSON.stringify(doc);
    const result = change(doc);
    if (JSON.stringify(doc) !== before) await saveResume(doc);
    return result;
  });
  resumeUpdates = update.catch(() => undefined);
  return update;
}

async function loadConfiguredRoots(): Promise<string[] | null> {
  if (!storeGet) throw new Error("not mounted");
  const hit = await storeGet(ROOTS_KEY);
  if (!hit) return null;
  const doc = hit.doc as { downloadRoots?: unknown } | null;
  return validateDownloadRoots(doc?.downloadRoots);
}

async function saveConfiguredRoots(downloadRoots: string[]): Promise<void> {
  if (!storePut) throw new Error("not mounted");
  await storePut(ROOTS_KEY, { downloadRoots });
}

interface StoredSettings {
  trackerMode?: TrackerMode;
}

function parseTrackerMode(raw: unknown): TrackerMode {
  if (typeof raw !== "string" || !TRACKER_MODES.has(raw as TrackerMode)) {
    throw new DownloadClientError("invalid_request", "trackerMode must be disabled, loopback, or public");
  }
  return raw as TrackerMode;
}

async function loadConfiguredSettings(): Promise<StoredSettings | null> {
  if (!storeGet) throw new Error("not mounted");
  const hit = await storeGet(SETTINGS_KEY);
  if (!hit || typeof hit.doc !== "object" || hit.doc === null) return null;
  const doc = hit.doc as { trackerMode?: unknown };
  if (doc.trackerMode === undefined) return {};
  return { trackerMode: parseTrackerMode(doc.trackerMode) };
}

async function saveConfiguredSettings(settings: StoredSettings): Promise<void> {
  if (!storePut) throw new Error("not mounted");
  await storePut(SETTINGS_KEY, settings);
}

/**
 * Bytes received from torrent peers since this process started. Engine replacement keeps it.
 * Peers, not trackers, send the data, so all torrents share one source.
 */
const transferMeter = new TransferMeter();
const PEERS = { id: "peers", name: "Torrent peers" } as const;
const UPLOAD = { id: "peers-upload", name: "Torrent upload" } as const;
/** Download bytes per second for all peers together. 0 is no limit. */
let speedLimit = 0;
/** Upload bytes per second for all peers together (including finished seeding torrents). 0 is no limit. */
let uploadSpeedLimit = 0;
/** Two saves at the same time run in order, so the saved limit is also the one in use. */
let limitWork: Promise<unknown> = Promise.resolve();

function createWebTorrentEngine(): WebTorrentEngine {
  return new WebTorrentEngine({
    onReceived: (bytes) => transferMeter.add("torrent", PEERS.id, PEERS.name, bytes),
    downloadLimitBytesPerSecond: speedLimit,
    uploadLimitBytesPerSecond: uploadSpeedLimit,
    trackerMode: cfg.trackerMode,
    metadataTimeoutMs: cfg.metadataTimeoutMs,
    maxConnections: cfg.maxConcurrent * 20,
    maxMetadataBytes: cfg.maxMetadataBytes,
    maxFiles: cfg.maxTorrentFiles,
    maxPathBytes: cfg.maxTorrentPathBytes,
    maxPieces: cfg.maxTorrentPieces,
    maxPayloadBytes: cfg.maxJobBytes > 0 ? cfg.maxJobBytes : DEFAULT_TORRENT_LIMITS.maxPayloadBytes,
  });
}

// ---- Storage safety helpers ---------------------------------------------

/** Fail closed unless `p` sits inside one of the configured download roots. */
export function containedInRoot(p: string): string | null {
  return containedInRoots(p, cfg.downloadRoots);
}

function containedInRoots(p: string, roots: string[]): string | null {
  const abs = resolve(p);
  for (const root of roots) {
    if (abs === root || abs.startsWith(root + sep)) return root;
  }
  return null;
}

export function assertContained(p: string): string {
  const root = containedInRoot(p);
  if (!root) throw new DownloadClientError("blocked", `path outside configured download roots: ${p}`);
  return root;
}

/** Free bytes on the filesystem of `dir`; null when unsupported. */
export function freeBytes(dir: string): number | null {
  // Deterministic seam (tests): a configured override pins the reported
  // value so ambient disk activity cannot flip a threshold check.
  if (cfg.freeBytesOverride !== undefined) return cfg.freeBytesOverride;
  try {
    // Node >= 18.15 exposes statfs on Linux/macOS.
    const s = statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

export function assertStorageSafe(jobSizeBytes: number): void {
  if (cfg.downloadRoots.length === 0) {
    throw new DownloadClientError("blocked", "no download roots configured");
  }
  for (const root of cfg.downloadRoots) {
    const free = freeBytes(root);
    if (free !== null && free < cfg.minFreeBytes) {
      throw new DownloadClientError(
        "blocked",
        `free-space threshold: ${root} has ${free} bytes, minimum ${cfg.minFreeBytes}`,
      );
    }
  }
  if (cfg.maxJobBytes > 0 && jobSizeBytes > cfg.maxJobBytes) {
    throw new DownloadClientError("blocked", `job size ${jobSizeBytes} exceeds quota ${cfg.maxJobBytes}`);
  }
}

// ---- Job state mapping ------------------------------------------------------------

function statusOf(downloadId: string, job: StoredJob, t: EngineTorrent): DownloadStatus {
  const progress = t.sizeBytes > 0 ? Math.round((t.receivedBytes / t.sizeBytes) * 100) : 0;
  let state: DownloadState;
  if (t.error) state = "failed";
  else if (t.done && t.piecesVerified >= t.piecesTotal && t.piecesTotal > 0) state = "completed";
  else if (t.paused && heldTorrents.has(t.infoHash)) state = "queued";
  else if (t.paused) state = "paused";
  else if (t.piecesVerified === 0 && t.receivedBytes === 0) state = "queued";
  else state = "downloading";
  return {
    downloadId,
    itemKey: job.itemKey,
    state,
    progressPercent: Math.min(100, progress),
    sizeBytes: t.sizeBytes,
    receivedBytes: t.receivedBytes,
    ...(t.error ? { error: t.error } : {}),
  };
}

function persistedStatusOf(downloadId: string, job: StoredJob): DownloadStatus {
  const sizeBytes = job.sizeBytes ?? 0;
  const receivedBytes = job.receivedBytes ?? 0;
  const progress = sizeBytes > 0 ? Math.round((receivedBytes / sizeBytes) * 100) : 0;
  return {
    downloadId,
    itemKey: job.itemKey,
    state: job.done ? "completed" : "paused",
    progressPercent: Math.min(100, progress),
    sizeBytes,
    receivedBytes,
  };
}

function cacheMetainfoBytes(infoHash: string, bytes: Uint8Array, root: string): string {
  const safeHash = infoHash.toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(safeHash)) {
    throw new DownloadClientError("invalid_request", "invalid torrent infoHash");
  }
  const directory = join(root, ".tantalar-sources");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(directory);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new DownloadClientError("blocked", "release cache is not a regular directory");
  }
  const path = join(directory, `${safeHash}.torrent`);
  const buf = Buffer.from(bytes);
  try {
    writeFileSync(path, buf, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new DownloadClientError("blocked", "cached metainfo path is not a regular file");
    }
    writeFileSync(path, buf, { mode: 0o600 });
  }
  return path;
}

function jobEventOptions(job: StoredJob): { correlationId?: string } | undefined {
  return job.correlationId ? { correlationId: job.correlationId } : undefined;
}

async function publishJobStatus(downloadId: string, job: StoredJob, torrent: EngineTorrent): Promise<void> {
  if (!emitFn) return;
  const status = statusOf(downloadId, job, torrent);
  const key = `${status.state}:${status.progressPercent}`;
  if (lastPublishedProgress.get(downloadId) === key) return;
  lastPublishedProgress.set(downloadId, key);
  const type = status.state === "completed"
    ? EventTypes.DownloadCompleted
    : status.state === "failed"
      ? EventTypes.DownloadFailed
      : EventTypes.DownloadProgress;
  await emitFn(type, {
    downloadId,
    itemKey: job.itemKey,
    state: status.state,
    progressPercent: status.progressPercent,
    sizeBytes: status.sizeBytes,
    ...(status.error ? { error: status.error } : {}),
  }, jobEventOptions(job));
}

// ---- Tracker rules ---------------------------------------------------

function statsOf(t: EngineTorrent): SeedingStats {
  const ratio = t.receivedBytes > 0 ? t.uploadedBytes / t.receivedBytes : t.uploadedBytes > 0 ? Infinity : 0;
  return {
    uploadedBytes: t.uploadedBytes,
    downloadedBytes: t.receivedBytes,
    seedingSeconds: t.seedingSeconds,
    ratio,
  };
}

async function listRules(): Promise<{ rules: TrackerRule[] }> {
  const doc = await loadResume();
  return { rules: Object.values(doc.rules ?? {}).sort((a, b) => a.name.localeCompare(b.name)) };
}

async function putRule(payload: Record<string, unknown>): Promise<TrackerRule> {
  const input = validateTrackerRule(payload);
  const { rule, existing } = await updateResume((doc) => {
    doc.rules ??= {};
    const id = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : `rule-${Object.keys(doc.rules).length + 1}`;
    const existing = doc.rules[id];
    const name = input.name.trim();
    if (!existing && Object.values(doc.rules).some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      throw new TrackerRuleError("duplicate_rule", `a rule named "${name}" already exists`);
    }
    const rule: TrackerRule = {
      id,
      name,
      announceHosts: (input.announceHosts ?? existing?.announceHosts ?? []).map((h: string) => h.trim()).filter(Boolean),
      minRatio: input.minRatio ?? existing?.minRatio ?? 0,
      minSeedTimeHours: input.minSeedTimeHours ?? existing?.minSeedTimeHours ?? 0,
      ...(input.tag ?? existing?.tag ? { tag: input.tag ?? existing?.tag } : {}),
      maxConcurrent: input.maxConcurrent ?? existing?.maxConcurrent ?? 0,
      allowDataRemoval: input.allowDataRemoval ?? existing?.allowDataRemoval ?? false,
      enabled: input.enabled ?? existing?.enabled ?? true,
    };
    doc.rules[id] = rule;
    return { rule, existing };
  });
  await emitFn?.("dev.tantalar.event.tracker.rule.updated", { ruleId: rule.id, name: rule.name, action: existing ? "updated" : "created" });
  return rule;
}

async function deleteRule(payload: Record<string, unknown>): Promise<{ removed: boolean }> {
  const id = String(payload.id ?? "");
  await updateResume((doc) => {
    if (!doc.rules?.[id]) throw new TrackerRuleError("unknown_rule", `unknown rule ${id}`);
    delete doc.rules[id];
  });
  await emitFn?.("dev.tantalar.event.tracker.rule.updated", { ruleId: id, action: "deleted" });
  return { removed: true };
}

function ruleFor(t: EngineTorrent, doc: ResumeDoc): TrackerRule | null {
  return matchTrackerRule(Object.values(doc.rules ?? {}), t.announceUrls);
}

async function obligationsFor(id: string): Promise<ObligationReport> {
  const doc = await loadResume();
  const job = doc.jobs[id];
  const t = job ? engine.get(job.infoHash) : undefined;
  if (!job || !t) throw new DownloadClientError("unknown_download", `unknown download ${id}`);
  return evaluateObligations(id, ruleFor(t, doc), statsOf(t));
}

async function reportObligations(payload: Record<string, unknown>): Promise<ObligationReport> {
  return obligationsFor(String(payload.downloadId ?? ""));
}

async function listObligations(): Promise<{ obligations: ObligationReport[] }> {
  const doc = await loadResume();
  const out: ObligationReport[] = [];
  for (const [id, job] of Object.entries(doc.jobs)) {
    const t = engine.get(job.infoHash);
    if (t) out.push(evaluateObligations(id, ruleFor(t, doc), statsOf(t)));
  }
  out.sort((a, b) => a.downloadId.localeCompare(b.downloadId));
  return { obligations: out };
}


function nextQueuePosition(doc: ResumeDoc): number {
  const positions = Object.values(doc.jobs).map((j) => j.queuePosition);
  return positions.length === 0 ? 1 : Math.max(...positions) + 1;
}

// ---- Fail-closed kill switch gate -----------------------------------
//
// Before this client opens ANY socket for a new job it consults the
// vpn-manager binding gate. Bound clients dispatch only while their tunnel
// is explicitly healthy. A gate error OTHER than "capability absent" blocks
// (fail-closed): we never transfer while unsure. When the whole VPN
// subsystem is absent the client is direct by definition.
const VPN_BINDING_CAP = "dev.tantalar.capability.vpn-binding";

export async function assertKillSwitchOpen(
  ctx: Pick<PluginContext, "invoke">,
  clientId: string,
): Promise<void> {
  let check: { allowDispatch?: boolean; health?: string; profileId?: string | null } | null;
  try {
    check = (await ctx.invoke(VPN_BINDING_CAP, "pre-dispatch-check", { clientId })) as typeof check;
  } catch (err) {
    const msg = String((err as Error)?.message ?? err);
    throw new DownloadClientError("blocked", `kill switch: binding gate unavailable (${msg})`);
  }
  if (!check?.allowDispatch) {
    throw new DownloadClientError(
      "blocked",
      `kill switch: tunnel ${String(check?.profileId ?? "?")} health=${String(check?.health ?? "down")}`,
    );
  }
}

function torrentLimits() {
  return {
    maxMetadataBytes: cfg.maxMetadataBytes,
    maxFiles: cfg.maxTorrentFiles,
    maxPathBytes: cfg.maxTorrentPathBytes,
    maxPieces: cfg.maxTorrentPieces,
    // The plugin's storage gate reports quota failures consistently. The
    // real engine separately receives maxJobBytes for magnet metadata.
    maxPayloadBytes: DEFAULT_TORRENT_LIMITS.maxPayloadBytes,
  };
}

let addWork = Promise.resolve();

async function addJob(rawPayload: unknown): Promise<DownloadStatus> {
  const req = validateDownloadRequest(rawPayload);
  const sourceFingerprint = createHash("sha256").update(req.sourceUrl).digest("hex");
  if (req.kind !== "torrent") {
    throw new DownloadClientError("invalid_request", "torrent-native accepts torrent releases only");
  }
  if (cfg.engineMode === "webtorrent" && cfg.trackerMode === "disabled") {
    throw new DownloadClientError(
      "blocked",
      "Internet torrent downloads are disabled. Enable internet downloads in Acquisition -> Torrent.",
    );
  }
  await assertKillSwitchOpen(
    invokeCtx ?? { invoke: async () => { throw new Error("no provider: not mounted"); } },
    PLUGIN_ID,
  );
  const doc = await loadResume();
  const existing = Object.entries(doc.jobs).find(([, j]) => j.itemKey === req.itemKey
    && (j.versionId ?? "default") === (req.versionId ?? "default") && engine.get(j.infoHash)
    && !engine.get(j.infoHash)?.error && (!engine.get(j.infoHash)?.done || (j.sourceFingerprint ? j.sourceFingerprint === sourceFingerprint : j.title === req.title)));
  if (existing && engine.get(existing[1].infoHash)) {
    return statusOf(existing[0], existing[1], engine.get(existing[1].infoHash)!); // idempotent add
  }

  // Resolve the metainfo and compute the job footprint BEFORE touching disk.
  assertStorageSafe(0);
  const resolvedSource = /^https?:\/\//i.test(req.sourceUrl)
    ? await cacheReleaseSource(req.sourceUrl, cfg.downloadRoots[0]!, ".torrent", cfg.maxMetadataBytes, req.publicOnly, invokeCtx?.releaseRequest?.({ indexerId: req.trackerId, url: req.sourceUrl }))
    : req.sourceUrl;
  let infoHash: string;
  let displayName: string;
  let announceUrls: string[];
  let sizeBytes: number;
  let sourceKind: "file" | "magnet";
  let sourceRef: string;
  let magnetUri: string | undefined;

  if (resolvedSource.startsWith("magnet:?")) {
    const m = parseMagnet(resolvedSource);
    infoHash = m.infoHash;
    displayName = m.displayNames[0] ?? infoHash;
    announceUrls = m.trackers;
    sourceKind = "magnet";
    sourceRef = resolvedSource;
    magnetUri = resolvedSource;
    // Size unknown until metadata arrives; conservative 0 passes quota check.
    sizeBytes = 0;
  } else if (isAbsolute(resolvedSource) && resolvedSource.endsWith(".torrent")) {
    // Local .torrent metainfo path (seeded/test surface or cached HTTP download).
    // The .torrent file itself is metadata, not payload: it must exist and read
    // as a torrent, but WRITE containment applies to downloadPath, checked below.
    const metainfoStat = lstatSync(resolvedSource);
    if (!metainfoStat.isFile() || metainfoStat.isSymbolicLink()) {
      throw new DownloadClientError("invalid_request", "torrent metainfo must be a regular file");
    }
    if (metainfoStat.size > cfg.maxMetadataBytes) {
      throw new DownloadClientError("invalid_request", "torrent metadata exceeds configured limit");
    }
    const parsed = parseTorrentFile(readFileSync(resolvedSource), torrentLimits());
    infoHash = parsed.infoHash;
    displayName = parsed.name;
    announceUrls = parsed.announceUrls;
    sizeBytes = parsed.files.reduce((a, f) => a + f.lengthBytes, 0);
    sourceKind = "file";
    sourceRef = resolvedSource;
  } else {
    throw new DownloadClientError(
      "invalid_request",
      "sourceUrl must be a magnet URI or a contained absolute .torrent path",
    );
  }

  // An engine torrent has one owner. Do not add or clean up another job's torrent.
  const lost: string[] = [];
  for (const [id, job] of Object.entries(doc.jobs)) {
    if (job.infoHash !== infoHash) continue;
    const torrent = engine.get(infoHash);
    if (!torrent && !pendingRecovery.has(id) && !suspendedJobs.has(id)) {
      // Do not let a lost record attach itself to a newly acquired engine torrent.
      lost.push(id);
      continue;
    }
    if (job.itemKey === req.itemKey && (job.versionId ?? "default") === (req.versionId ?? "default")) {
      // The same release after an error starts the failed torrent again.
      if (torrent?.error) return retryJob({ downloadId: id });
      return torrent ? statusOf(id, job, torrent) : persistedStatusOf(id, job);
    }
    throw new DownloadClientError("duplicate_release", "This torrent already belongs to another download job.");
  }

  assertStorageSafe(sizeBytes);

  // Apply the matched tracker rule — tag the torrent and enforce
  // the per-tracker concurrent-download limit.
  {
    const rule = matchTrackerRule(Object.values(doc.rules ?? {}), announceUrls);
    if (rule) {
      if (rule.maxConcurrent > 0) {
        const active = Object.values(doc.jobs).filter((j) => {
          const t = engine.get(j.infoHash);
          if (!t || t.done) return false;
          const r = matchTrackerRule(Object.values(doc.rules ?? {}), t.announceUrls);
          return r?.id === rule.id;
        }).length;
        if (active >= rule.maxConcurrent) {
          throw new DownloadClientError(
            "blocked",
            `tracker rule "${rule.name}" allows ${rule.maxConcurrent} concurrent download(s)`,
          );
        }
      }
    }
  }

  const downloadPath = join(cfg.downloadRoots[0] ?? "", displayName || infoHash);
  assertContained(downloadPath);

  const torrent = await engine.add({
    source: sourceKind === "magnet" ? sourceRef : sourceRef,
    sourceKind,
    downloadPath,
    // Keep transport deselected until metadata-derived quota checks complete.
    fileSelection: [],
  });
  try {
    assertStorageSafe(torrent.sizeBytes);
  } catch (error) {
    await engine.remove(torrent.infoHash, { keepFiles: false });
    throw error;
  }
  engine.selectFiles?.(torrent.infoHash, torrent.files.map((file) => file.path));
  {
    const effectiveAnnounces = torrent.announceUrls.length > 0 ? torrent.announceUrls : announceUrls;
    const rule = matchTrackerRule(Object.values(doc.rules ?? {}), effectiveAnnounces);
    if (rule?.tag) torrent.tag = rule.tag;
  }

  let cachedMetainfoPath: string | undefined;
  if (sourceKind === "magnet") {
    const rawMetainfo = engine.getMetainfo?.(torrent.infoHash);
    if (rawMetainfo && cfg.downloadRoots[0]) {
      try {
        cachedMetainfoPath = cacheMetainfoBytes(torrent.infoHash, rawMetainfo, cfg.downloadRoots[0]);
      } catch (err) {
        logFn?.("warn", `failed to cache magnet metainfo: ${(err as Error).message}`);
      }
    }
  }

  // The add can take seconds. Change the document as it is now, not as it was at the start.
  const job = await updateResume((doc) => {
    doc.seq += 1;
    const downloadId = `tn-${String(doc.seq).padStart(4, "0")}`;
    const job: StoredJob = {
      itemKey: req.itemKey,
      versionId: req.versionId ?? "default",
      sourceFingerprint,
      title: req.title,
      infoHash: torrent.infoHash,
      sourceKind,
      ...(sourceKind === "magnet"
        ? { magnetUri, ...(cachedMetainfoPath ? { sourcePath: cachedMetainfoPath } : {}) }
        : { sourcePath: sourceRef }),
      downloadId,
      queuePosition: nextQueuePosition(doc),
      downloadPath,
      sizeBytes: torrent.sizeBytes,
      receivedBytes: torrent.receivedBytes,
      done: torrent.done,
      paused: torrent.paused,
      ...(req.correlationId ? { correlationId: req.correlationId } : {}),
    };
    for (const id of lost) delete doc.jobs[id];
    doc.jobs[downloadId] = job;
    // Metadata can take time. Leave existing holds for a fresh VPN check.
    enforceSlots(doc, false);
    job.paused = torrent.paused && !heldTorrents.has(torrent.infoHash);
    return job;
  });
  const { downloadId } = job;

  await emitFn?.(
    EventTypes.DownloadQueued,
    {
      downloadId,
      itemKey: req.itemKey,
      infoHash: torrent.infoHash,
      queuePosition: job.queuePosition,
      state: "queued",
    },
    jobEventOptions(job),
  );
  return statusOf(downloadId, job, torrent);
}

async function getJob(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const id = String(payload.downloadId ?? "");
  const doc = await loadResume();
  const job = doc.jobs[id];
  if (!job) throw new DownloadClientError("unknown_download", `unknown download ${id}`);
  const t = engine.get(job.infoHash);
  if (t) return statusOf(id, job, t);
  if (pendingRecovery.has(id) || suspendedJobs.has(id)) return persistedStatusOf(id, job);
  throw new DownloadClientError("unknown_download", `unknown download ${id}`);
}

async function listJobs(): Promise<{ downloads: DownloadStatus[] }> {
  const doc = await loadResume();
  const out: DownloadStatus[] = [];
  for (const [id, job] of Object.entries(doc.jobs)) {
    const t = engine.get(job.infoHash);
    if (t) out.push(statusOf(id, job, t));
    else if (pendingRecovery.has(id) || suspendedJobs.has(id)) out.push(persistedStatusOf(id, job));
  }
  out.sort((a, b) => a.downloadId.localeCompare(b.downloadId));
  return { downloads: out };
}

async function completedFiles(payload: Record<string, unknown>): Promise<{ files: Array<{ path: string; sizeBytes: number }> }> {
  const { job, torrent, id } = await requireTorrent(payload);
  if (statusOf(id, job, torrent).state !== "completed") return { files: [] };
  const files: Array<{ path: string; sizeBytes: number }> = [];
  for (const file of torrent.files) {
    if (!file.selected || file.downloadedBytes < file.lengthBytes) continue;
    const path = join(torrent.downloadPath, file.path);
    assertContained(path);
    try {
      const info = lstatSync(path);
      if (info.isFile() && !info.isSymbolicLink()) files.push({ path, sizeBytes: info.size });
    } catch {
      // A completed engine record can outlive files removed outside Tantalar.
    }
  }
  return { files };
}

async function snapshotLiveJobs(): Promise<ResumeDoc> {
  return updateResume((doc) => {
    for (const job of Object.values(doc.jobs)) {
      const t = engine.get(job.infoHash);
      if (!t) continue;
      job.sizeBytes = t.sizeBytes;
      job.receivedBytes = t.receivedBytes;
      job.done = t.done;
      // A slot hold is not a manual pause. Restart must not keep it paused.
      job.paused = t.paused && !heldTorrents.has(t.infoHash);
      if (!job.paused) delete job.pausedByPerson;
      job.verifiedStamp = t.verifiedStamp;
    }
    return doc;
  });
}

async function publishLiveProgress(): Promise<void> {
  if (progressPollActive || !emitFn) return;
  // Without a live, suspended or held torrent there is nothing to save, gate or report.
  if (suspendedJobs.size === 0 && heldTorrents.size === 0 && engine.list().length === 0) return;
  progressPollActive = true;
  try {
    const doc = await snapshotLiveJobs();
    // Cover both active downloads and active seeding torrents under the software kill switch.
    const active = Object.entries(doc.jobs).filter(([, job]) => {
      const torrent = engine.get(job.infoHash);
      return torrent && !torrent.paused;
    });
    // A held torrent can be the only remaining work after the previous
    // blocked poll paused all transfers. Only a fresh check can release it.
    let killSwitchOpen = false;
    if (active.length > 0 || ((suspendedJobs.size > 0 || heldTorrents.size > 0) && cfg.trackerMode !== "disabled")) {
      try {
        await assertKillSwitchOpen(
          invokeCtx ?? { invoke: async () => { throw new Error("VPN binding gate unavailable"); } },
          PLUGIN_ID,
        );
        killSwitchOpen = true;
      } catch {
        // Pause every torrent before the first event: an event can wait.
        const blocked = active.filter(([, job]) => {
          // A person can pause or remove a torrent while the check runs.
          const torrent = engine.get(job.infoHash);
          if (!torrent || torrent.paused) return false;
          engine.pause(job.infoHash);
          heldTorrents.add(job.infoHash);
          return true;
        });
        for (const [downloadId, job] of blocked) {
          const key = "blocked:vpn";
          if (lastPublishedProgress.get(downloadId) === key) continue;
          lastPublishedProgress.set(downloadId, key);
          await emitFn(EventTypes.DownloadProgress, {
            downloadId,
            itemKey: job.itemKey,
            paused: true,
            blocked: "VPN binding unavailable",
          }, jobEventOptions(job));
        }
      }
    }

    await applySlots(killSwitchOpen && cfg.trackerMode !== "disabled");

    if (killSwitchOpen && cfg.trackerMode !== "disabled" && suspendedJobs.size > 0 && pendingRecovery.size === 0) {
      await scheduleBackgroundRecovery();
    }

    for (const [downloadId, job] of Object.entries(doc.jobs)) {
      const torrent = engine.get(job.infoHash);
      if (!torrent) continue;
      await publishJobStatus(downloadId, job, torrent);
    }
  } catch (error) {
    logFn?.("warn", `progress poll failed: ${(error as Error).message}`);
  } finally {
    progressPollActive = false;
  }
}

async function requireTorrent(payload: Record<string, unknown>): Promise<{ job: StoredJob; torrent: EngineTorrent; id: string }> {
  const id = String(payload.downloadId ?? "");
  const doc = await loadResume();
  const job = doc.jobs[id];
  const t = job ? engine.get(job.infoHash) : undefined;
  if (!job || !t) throw new DownloadClientError("unknown_download", `unknown download ${id}`);
  return { job, torrent: t, id };
}

async function pauseJob(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, torrent, id } = await requireTorrent(payload);
  heldTorrents.delete(torrent.infoHash);
  engine.pause(torrent.infoHash);
  await updateResume((doc) => {
    if (doc.jobs[id]) doc.jobs[id] = { ...doc.jobs[id], paused: true, pausedByPerson: true };
  });
  await emitFn?.(EventTypes.DownloadProgress, {
    downloadId: id,
    itemKey: job.itemKey,
    paused: true,
  }, jobEventOptions(job));
  return statusOf(id, job, engine.get(job.infoHash)!);
}

async function resumeJob(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, torrent, id } = await requireTorrent(payload);
  if (cfg.engineMode === "webtorrent" && cfg.trackerMode === "disabled") {
    throw new DownloadClientError(
      "blocked",
      "Internet torrent downloads are disabled. Enable internet downloads in Acquisition -> Torrent.",
    );
  }
  await assertKillSwitchOpen(
    invokeCtx ?? { invoke: async () => { throw new Error("VPN binding gate unavailable"); } },
    PLUGIN_ID,
  );
  // The manual pause ends. The job then waits for a download slot like any other.
  if (torrent.paused && !torrent.done) {
    heldTorrents.add(torrent.infoHash);
  } else {
    engine.resume(torrent.infoHash);
  }
  const doc = await updateResume((current) => {
    if (current.jobs[id]) {
      current.jobs[id].paused = false;
      delete current.jobs[id].pausedByPerson;
    }
    return current;
  });
  enforceSlots(doc, true);
  await engine.advance?.(torrent.infoHash);
  return statusOf(id, job, engine.get(job.infoHash)!);
}

async function removeJob(payload: Record<string, unknown>): Promise<{ removed: boolean }> {
  const downloadId = String(payload.downloadId ?? "");
  const forget = () => updateResume((doc) => {
    delete doc.jobs[downloadId];
  });
  const job = (await loadResume()).jobs[downloadId];
  if (!job) throw new DownloadClientError("unknown_download", `unknown download ${downloadId}`);
  const torrent = engine.get(job.infoHash);
  if (!torrent) {
    if (pendingRecovery.has(downloadId) || suspendedJobs.has(downloadId)) {
      if (payload.keepFiles === false) {
        throw new DownloadClientError(
          "blocked",
          "Cannot delete payload files while torrent downloads are suspended or recovering.",
        );
      }
      pendingRecovery.delete(downloadId);
      suspendedJobs.delete(downloadId);
      await forget();
      return { removed: true };
    }
    // Forget the lost record, but report it as unknown: no engine data was removed.
    await forget();
    throw new DownloadClientError("unknown_download", `unknown download ${downloadId}`);
  }
  // Safe removal: Tantalar never removes payload data before all
  // tracker obligations pass. keepFiles=false (data deletion) additionally
  // requires the rule's explicit allowDataRemoval.
  const report = await obligationsFor(downloadId);
  const wantsDataRemoval = payload.keepFiles === false;
  if (report.status === "unsatisfied" && wantsDataRemoval) {
    throw new TrackerRuleError(
      "obligations_unmet",
      `tracker rule "${report.ruleName}" not satisfied: ${report.reasons.join("; ")}`,
    );
  }
  let keepFiles = payload.keepFiles !== false;
  if (report.status === "satisfied" && report.ruleId) {
    const doc = await loadResume();
    const rule = doc.rules?.[report.ruleId];
    if (rule && !rule.allowDataRemoval) keepFiles = true; // rule forces file retention
  }
  await engine.remove(torrent.infoHash, { keepFiles });
  heldTorrents.delete(torrent.infoHash);
  await forget();
  // Rule decisions are visible in job history (event log).
  await emitFn?.("dev.tantalar.event.tracker.removal.decision", {
    downloadId,
    ruleId: report.ruleId,
    ruleName: report.ruleName,
    obligationStatus: report.status,
    keepFiles,
    reasons: report.reasons,
  });
  return { removed: true };
}

async function retryJob(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, torrent, id } = await requireTorrent(payload);
  if (cfg.engineMode === "webtorrent" && cfg.trackerMode === "disabled") {
    throw new DownloadClientError(
      "blocked",
      "Internet torrent downloads are disabled. Enable internet downloads in Acquisition -> Torrent.",
    );
  }
  await assertKillSwitchOpen(
    invokeCtx ?? { invoke: async () => { throw new Error("VPN binding gate unavailable"); } },
    PLUGIN_ID,
  );
  // An error destroyed the torrent in the engine. Resume opens it again; then the slots apply.
  if (torrent.error || !torrent.paused || torrent.done) engine.resume(torrent.infoHash);
  else heldTorrents.add(torrent.infoHash);
  await applySlots(true);
  await engine.advance?.(torrent.infoHash);
  return statusOf(id, job, engine.get(job.infoHash)!);
}

function inQueueOrder(doc: ResumeDoc): StoredJob[] {
  return Object.values(doc.jobs).sort((a, b) =>
    byQueuePosition({ id: a.downloadId, position: a.queuePosition }, { id: b.downloadId, position: b.queuePosition }));
}

/** Which torrents hold a slot and which ones wait for one. */
function queueEntries(doc: ResumeDoc): QueueEntry[] {
  return Object.values(doc.jobs).map((job) => {
    const t = engine.get(job.infoHash);
    const kind = !t || t.error || t.done ? "other" : heldTorrents.has(t.infoHash) ? "waiting" : t.paused ? "other" : "started";
    return { id: job.downloadId, position: job.queuePosition, kind };
  });
}

async function readQueueOrder(): Promise<QueueOrder> {
  return queueOrder(queueEntries(await loadResume()));
}

/** Save a new order of the waiting torrents. Torrents that hold a slot stay in front, so none of them stops. */
async function moveQueued(payload: Record<string, unknown>): Promise<QueueMoveResult> {
  const move = parseQueueMove(payload);
  if (!move) throw new DownloadClientError("invalid_request", "a queue move needs a download and one destination");
  return updateResume((doc) => {
    const { positions, result } = moveInQueue(queueEntries(doc), move);
    for (const [id, position] of positions) doc.jobs[id]!.queuePosition = position;
    return result;
  });
}

/**
 * Apply the slots by the saved order. It runs between saves: with an order that
 * was read before a move, a torrent could start and then lose its slot.
 */
function applySlots(release: boolean): Promise<void> {
  return updateResume((doc) => enforceSlots(doc, release));
}

/**
 * Download slots in the real engine. In queue order, the first maxConcurrent
 * unfinished torrents that are not manually paused may transfer; the scheduler
 * pauses the others and marks them held. Completed (seeding) torrents, failed
 * torrents and manual pauses are never changed here. A held torrent
 * starts again only when `release` is true, that is when the caller checked
 * that the VPN kill switch is open.
 */
function enforceSlots(doc: ResumeDoc, release: boolean): void {
  let active = 0;
  const seen = new Set<string>();
  const ordered = inQueueOrder(doc);
  for (const job of ordered) {
    const t = engine.get(job.infoHash);
    if (!t || seen.has(t.infoHash)) continue;
    seen.add(t.infoHash);
    // Only a paused torrent can be held. A replaced engine adds torrents unpaused.
    if (!t.paused) heldTorrents.delete(t.infoHash);
    const held = heldTorrents.has(t.infoHash);
    if (t.error) {
      heldTorrents.delete(t.infoHash);
      continue;
    }
    if (t.done) {
      // A torrent that completed while held seeds like every other completed torrent.
      if (held && release) {
        engine.resume(t.infoHash);
        heldTorrents.delete(t.infoHash);
      }
      continue;
    }
    if (t.paused && !held) continue;
    if (active < cfg.maxConcurrent) {
      active += 1;
      if (held && release) {
        engine.resume(t.infoHash);
        heldTorrents.delete(t.infoHash);
      }
    } else if (!held) {
      engine.pause(t.infoHash);
      heldTorrents.add(t.infoHash);
    }
  }
  for (const infoHash of [...heldTorrents]) {
    // A poll can predate an add that finished during its VPN check.
    if (!seen.has(infoHash) && !engine.get(infoHash)) heldTorrents.delete(infoHash);
  }
}

async function advanceAll(): Promise<{ downloads: DownloadStatus[] }> {
  // Deterministic test/step surface: apply the download slots, then drive
  // every transferring job one step in queue order. Completed jobs keep
  // advancing so seeding time accrues for tracker-obligation evaluation.
  const wantsNetwork = inQueueOrder(await loadResume()).some((job) => {
    const t = engine.get(job.infoHash);
    return t && (!t.paused || heldTorrents.has(t.infoHash));
  });
  if (wantsNetwork) {
    await assertKillSwitchOpen(
      invokeCtx ?? { invoke: async () => { throw new Error("VPN binding gate unavailable"); } },
      PLUGIN_ID,
    );
  }
  await applySlots(true);
  for (const job of inQueueOrder(await loadResume())) {
    const t = engine.get(job.infoHash);
    if (!t || t.paused) continue;
    await engine.advance?.(job.infoHash);
    const torrent = engine.get(job.infoHash);
    if (torrent) await publishJobStatus(job.downloadId, job, torrent);
  }
  return listJobs();
}

// ---- Download settings ---------------------------------------------------------------

interface DownloadSettings {
  maxConcurrent: number;
  minFreeBytes: number;
  maxJobBytes: number;
}

function settingInteger(raw: Record<string, unknown>, field: keyof DownloadSettings, min: number, max: number): number {
  const value = raw[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new DownloadClientError("invalid_request", `${field} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function parseDownloadSettings(value: unknown): DownloadSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DownloadClientError("invalid_request", "download settings must be an object");
  }
  const raw = value as Record<string, unknown>;
  const unknown = Object.keys(raw).find((key) => !["maxConcurrent", "minFreeBytes", "maxJobBytes"].includes(key));
  if (unknown !== undefined) throw new DownloadClientError("invalid_request", `unknown download setting ${unknown}`);
  return {
    maxConcurrent: settingInteger(raw, "maxConcurrent", 1, MAX_CONCURRENT_LIMIT),
    minFreeBytes: settingInteger(raw, "minFreeBytes", 0, Number.MAX_SAFE_INTEGER),
    maxJobBytes: settingInteger(raw, "maxJobBytes", 0, Number.MAX_SAFE_INTEGER),
  };
}

function downloadSettings(): DownloadSettings {
  return { maxConcurrent: cfg.maxConcurrent, minFreeBytes: cfg.minFreeBytes, maxJobBytes: cfg.maxJobBytes };
}

/** Saved settings replace the deployment values. Without a saved document the deployment values stay. */
async function loadPersistedDownloadSettings(): Promise<DownloadSettings | null> {
  if (!storeGet) throw new Error("not mounted");
  const hit = await storeGet(DOWNLOAD_SETTINGS_KEY);
  if (!hit || hit.doc === null || hit.doc === undefined) return null;
  try {
    return parseDownloadSettings(hit.doc);
  } catch (err) {
    logFn?.("warn", `saved download settings ignored: ${(err as Error).message}`);
    return null;
  }
}

function applyEngineLimits(): void {
  if (engine instanceof WebTorrentEngine) {
    engine.updateLimits({
      maxConnections: cfg.maxConcurrent * 20,
      maxPayloadBytes: cfg.maxJobBytes > 0 ? cfg.maxJobBytes : DEFAULT_TORRENT_LIMITS.maxPayloadBytes,
    });
  }
}

function sameSettings(a: DownloadSettings, b: DownloadSettings): boolean {
  return a.maxConcurrent === b.maxConcurrent && a.minFreeBytes === b.minFreeBytes && a.maxJobBytes === b.maxJobBytes;
}

/**
 * Save first, then apply to the live engine. Other plugin documents are not
 * touched. With `expected`, the write happens only when the effective settings
 * still equal it, so a second admin cannot silently overwrite a change. The
 * caller runs this in the serial configuration queue.
 */
async function setDownloadSettings(
  payload: Record<string, unknown>,
): Promise<DownloadSettings | { stale: true; current: DownloadSettings }> {
  const { expected, ...values } = payload;
  const next = parseDownloadSettings(values);
  const previous = expected === undefined ? undefined : parseDownloadSettings(expected);
  if (previous && !sameSettings(previous, downloadSettings())) return { stale: true, current: downloadSettings() };
  if (!storePut) throw new DownloadClientError("blocked", "plugin is not mounted");
  await storePut(DOWNLOAD_SETTINGS_KEY, next);
  cfg = { ...cfg, ...next };
  applyEngineLimits();
  let release = cfg.engineMode !== "webtorrent" || cfg.trackerMode !== "disabled";
  if (release) {
    try {
      await assertKillSwitchOpen(
        invokeCtx ?? { invoke: async () => { throw new Error("VPN binding gate unavailable"); } },
        PLUGIN_ID,
      );
    } catch {
      release = false; // The progress poll starts held torrents when the tunnel is healthy.
    }
  }
  await applySlots(release);
  return downloadSettings();
}

function providerSpeedLimits(): { providers: ProviderSpeedLimit[] } {
  return {
    providers: [
      { ...PEERS, bytesPerSecond: speedLimit },
      { ...UPLOAD, bytesPerSecond: uploadSpeedLimit },
    ],
  };
}

async function loadPersistedSpeedLimits(): Promise<{ download: number; upload: number }> {
  const saved = (await storeGet?.(SPEED_LIMITS_KEY))?.doc as { limits?: Record<string, unknown> } | null | undefined;
  let download = 0;
  let upload = cfg.uploadLimitBytesPerSecond;
  try {
    download = validateSpeedLimit(saved?.limits?.[PEERS.id] ?? 0);
  } catch (err) {
    logFn?.("warn", `saved download speed limit ignored: ${(err as Error).message}`);
  }
  if (saved?.limits && Object.hasOwn(saved.limits, UPLOAD.id)) {
    try {
      upload = validateSpeedLimit(saved.limits[UPLOAD.id]);
    } catch (err) {
      logFn?.("warn", `saved upload speed limit ignored: ${(err as Error).message}`);
    }
  }
  return { download, upload };
}

/** Save first, then apply. Connected peers and seeding torrents use the new limit at once. */
async function setSpeedLimit(payload: Record<string, unknown>): Promise<ReturnType<typeof providerSpeedLimits>> {
  const bytesPerSecond = validateSpeedLimit(payload.bytesPerSecond);
  if (payload.id !== PEERS.id && payload.id !== UPLOAD.id) {
    throw new DownloadClientError("invalid_request", "unknown torrent provider");
  }
  if (!storePut) throw new DownloadClientError("blocked", "plugin is not mounted");
  const nextDownload = payload.id === PEERS.id ? bytesPerSecond : speedLimit;
  const nextUpload = payload.id === UPLOAD.id ? bytesPerSecond : uploadSpeedLimit;
  await storePut(SPEED_LIMITS_KEY, {
    limits: { [PEERS.id]: nextDownload, [UPLOAD.id]: nextUpload },
  });
  speedLimit = nextDownload;
  uploadSpeedLimit = nextUpload;
  if (engine instanceof WebTorrentEngine) {
    engine.updateLimits({
      downloadLimitBytesPerSecond: speedLimit,
      uploadLimitBytesPerSecond: uploadSpeedLimit,
    });
  }
  return providerSpeedLimits();
}

function runtimeStatus() {
  const activeJobs = engine.list().filter((torrent) => !torrent.done).length;
  const publicDiscoveryEnabled = cfg.engineMode === "webtorrent" && cfg.trackerMode === "public";
  const limitations: string[] = [];
  if (cfg.engineMode === "memory") {
    limitations.push("Memory transport is deterministic test-only mode");
  }
  if (cfg.trackerMode === "disabled") {
    limitations.push("Internet torrent downloads are disabled; public trackers, DHT and PEX are off");
    limitations.push("LSD, web seeds, NAT traversal and uTP are disabled");
  } else if (cfg.trackerMode === "loopback") {
    limitations.push("Public trackers, DHT and PEX are disabled in loopback mode");
    limitations.push("Only loopback trackers are reachable");
  } else {
    limitations.push("Private torrents (BEP 27) keep DHT and PEX disabled automatically");
    limitations.push("LSD, NAT traversal and uTP remain disabled");
  }
  return {
    ready:
      cfg.engineMode === "webtorrent" &&
      (cfg.trackerMode === "loopback" || cfg.trackerMode === "public") &&
      cfg.downloadRoots.length > 0,
    engine: cfg.engineMode,
    trackerMode: cfg.trackerMode,
    internetDownloadsEnabled: cfg.trackerMode === "public",
    dhtEnabled: publicDiscoveryEnabled,
    pexEnabled: publicDiscoveryEnabled,
    publicDiscoveryEnabled,
    downloadRootsConfigured: cfg.downloadRoots.length,
    downloadRoots: [...cfg.downloadRoots],
    activeJobs,
    limitations,
  };
}

async function configure(payload: Record<string, unknown>) {
  const hasRoots = payload.downloadRoots !== undefined;
  const hasTrackerMode = payload.trackerMode !== undefined;
  const hasInternetToggle = payload.internetDownloadsEnabled !== undefined;
  if (!hasRoots && !hasTrackerMode && !hasInternetToggle) {
    throw new DownloadClientError(
      "invalid_request",
      "configure requires downloadRoots, trackerMode, or internetDownloadsEnabled",
    );
  }

  let nextRoots = cfg.downloadRoots;
  if (hasRoots) {
    nextRoots = validateDownloadRoots(payload.downloadRoots);
    const doc = await loadResume();
    const stranded = Object.values(doc.jobs).find(
      (job) => job.downloadPath && !containedInRoots(job.downloadPath, nextRoots),
    );
    if (stranded) {
      throw new DownloadClientError(
        "blocked",
        "download roots cannot be removed while a persisted job still uses them",
      );
    }
  }

  let nextTrackerMode = cfg.trackerMode;
  if (hasInternetToggle) {
    if (typeof payload.internetDownloadsEnabled !== "boolean") {
      throw new DownloadClientError("invalid_request", "internetDownloadsEnabled must be a boolean");
    }
    nextTrackerMode = payload.internetDownloadsEnabled ? "public" : "disabled";
  }
  if (hasTrackerMode) {
    const requested = parseTrackerMode(payload.trackerMode);
    if (hasInternetToggle && requested !== nextTrackerMode) {
      throw new DownloadClientError(
        "invalid_request",
        "trackerMode and internetDownloadsEnabled conflict",
      );
    }
    nextTrackerMode = requested;
  }

  const trackerModeChanged = nextTrackerMode !== cfg.trackerMode;
  if (hasRoots) await saveConfiguredRoots(nextRoots);
  if (hasTrackerMode || hasInternetToggle) {
    await saveConfiguredSettings({ trackerMode: nextTrackerMode });
  }
  cfg = { ...cfg, downloadRoots: nextRoots, trackerMode: nextTrackerMode };

  if (trackerModeChanged && cfg.engineMode === "webtorrent" && !engineInjected) {
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = null;
    await snapshotLiveJobs();
    recoveryGeneration += 1;
    await engine.destroy?.();
    lastPublishedProgress.clear();
    engine = createWebTorrentEngine();
    await scheduleBackgroundRecovery();
    progressTimer = setInterval(() => void publishLiveProgress(), cfg.progressIntervalMs);
    progressTimer.unref();
    logFn?.("info", `torrent-native reconfigured (tracker=${cfg.trackerMode})`);
  }

  return runtimeStatus();
}

// ---- Engine capability operations ---------------------------

async function verifyPieces(payload: Record<string, unknown>): Promise<{
  downloadId: string;
  verifiedPieces: number;
  totalPieces: number;
  corruptedFiles: string[];
}> {
  const { job, torrent, id } = await requireTorrent(payload);
  const result = await engine.verify(torrent.infoHash);
  // A fault removes the stamp. Save that now: a stop before the next poll would keep the old stamp.
  await snapshotLiveJobs();
  await emitFn?.(EventTypes.DownloadProgress, {
    downloadId: id,
    itemKey: job.itemKey,
    verification: result,
  }, jobEventOptions(job));
  return { downloadId: id, ...result };
}

async function selectFiles(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, torrent, id } = await requireTorrent(payload);
  const wanted = Array.isArray(payload.paths) ? (payload.paths as unknown[]).map(String) : [];
  const known = new Set(torrent.files.map((file) => file.path));
  const unknown = wanted.find((path) => !known.has(path));
  if (unknown) throw new DownloadClientError("invalid_request", `unknown torrent file ${unknown}`);
  engine.selectFiles?.(torrent.infoHash, wanted);
  for (const f of torrent.files) f.selected = wanted.includes(f.path);
  await updateResume((doc) => {
    if (doc.jobs[id]) doc.jobs[id].selectedFiles = wanted;
  });
  return statusOf(id, job, torrent);
}

async function setQueuePosition(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, id } = await requireTorrent(payload);
  const pos = Number(payload.queuePosition ?? 0);
  if (!(pos >= 1)) throw new DownloadClientError("invalid_request", "queuePosition must be >= 1");
  job.queuePosition = pos;
  await updateResume((doc) => {
    if (doc.jobs[id]) doc.jobs[id].queuePosition = pos;
  });
  const t = engine.get(job.infoHash)!;
  return statusOf(id, job, t);
}

/**
 * Cleanup: remove completed payloads under the configured roots. Explicit
 * only — every removed path is re-verified against containment before the
 * unlink, and an audit event records exactly what was cleaned.
 */
async function cleanupCompleted(payload: Record<string, unknown>): Promise<{ removedPaths: string[] }> {
  const { rmSync, existsSync } = await import("node:fs");
  const { job, torrent, id } = await requireTorrent(payload);
  const removed: string[] = [];
  for (const f of torrent.files) {
    if (f.downloadedBytes < f.lengthBytes) continue;
    const abs = join(torrent.downloadPath, f.path);
    assertContained(abs);
    if (existsSync(abs)) {
      if (payload.dryRun !== true) rmSync(abs, { force: false });
      removed.push(abs);
    }
  }
  await emitFn?.(EventTypes.DownloadProgress, {
    downloadId: id,
    itemKey: job.itemKey,
    cleanup: { removedPaths: removed },
  }, jobEventOptions(job));
  return { removedPaths: removed };
}

async function scheduleBackgroundRecovery(): Promise<void> {
  const gen = ++recoveryGeneration;
  const doc = await loadResume();
  suspendedJobs.clear();
  pendingRecovery.clear();
  for (const [id, job] of Object.entries(doc.jobs)) {
    if (!engine.get(job.infoHash)) pendingRecovery.add(id);
  }
  const run = recoveryWork.then(() => recoverOnMount(gen).then(() => undefined, (err) => {
    logFn?.("warn", `background recovery failed: ${(err as Error).message}`);
  }));
  recoveryWork = run;
}

/** Restart recovery: reload persisted jobs and reconcile with the engine. */
async function recoverOnMount(generation = recoveryGeneration): Promise<number> {
  if (generation !== recoveryGeneration || !storeGet) return 0;
  const doc = await loadResume();
  if (generation !== recoveryGeneration) return 0;
  let networkPermitted = cfg.engineMode !== "webtorrent" || cfg.trackerMode !== "disabled";
  if (cfg.engineMode === "webtorrent" && cfg.trackerMode !== "disabled") {
    try {
      await assertKillSwitchOpen(
        invokeCtx ?? { invoke: async () => { throw new Error("VPN binding gate unavailable"); } },
        PLUGIN_ID,
      );
    } catch {
      networkPermitted = false;
    }
  }
  if (generation !== recoveryGeneration) return 0;

  // Never add torrents to WebTorrent while internet downloads are disabled or
  // the VPN kill switch is closed: keep persisted jobs suspended so zero
  // sockets open and core never marks them as unknown/lost.
  if (cfg.engineMode === "webtorrent" && !networkPermitted) {
    for (const [id, job] of Object.entries(doc.jobs)) {
      if (!engine.get(job.infoHash)) {
        suspendedJobs.add(id);
      }
      pendingRecovery.delete(id);
    }
    return 0;
  }

  let recovered = 0;
  for (const job of inQueueOrder(doc)) {
    if (generation !== recoveryGeneration) return recovered;
    const latest = await loadResume();
    if (generation !== recoveryGeneration) return recovered;
    if (!latest.jobs[job.downloadId]) {
      pendingRecovery.delete(job.downloadId);
      suspendedJobs.delete(job.downloadId);
      continue;
    }
    if (engine.get(job.infoHash)) {
      pendingRecovery.delete(job.downloadId);
      suspendedJobs.delete(job.downloadId);
      recovered += 1;
      await emitFn?.(EventTypes.DownloadProgress, {
        downloadId: job.downloadId,
        itemKey: job.itemKey,
        recovered: true,
      }, jobEventOptions(job));
      continue;
    }
    try {
      const targetPath = job.downloadPath ?? join(cfg.downloadRoots[0] ?? "", job.title);
      if (job.sourcePath) {
        const added = await engine.add({
          source: job.sourcePath,
          sourceKind: "file",
          downloadPath: targetPath,
          verifiedStamp: job.verifiedStamp,
          fileSelection: job.selectedFiles,
          allowExisting: true,
        });
        // Before the next await: the poll must not see and save this torrent as running.
        if (job.paused && (!added.done || job.pausedByPerson)) engine.pause(added.infoHash);
        if (generation !== recoveryGeneration) return recovered;
        const afterAdd = await loadResume();
        if (!afterAdd.jobs[job.downloadId]) {
          await engine.remove(added.infoHash, { keepFiles: true }).catch(() => undefined);
          pendingRecovery.delete(job.downloadId);
          suspendedJobs.delete(job.downloadId);
          continue;
        }
        enforceSlots(afterAdd, false);
        pendingRecovery.delete(job.downloadId);
        suspendedJobs.delete(job.downloadId);
        recovered += 1;
        await emitFn?.(EventTypes.DownloadProgress, {
          downloadId: job.downloadId,
          itemKey: job.itemKey,
          recovered: true,
        }, jobEventOptions(job));
      } else if (job.magnetUri) {
        const added = await engine.add({
          source: job.magnetUri,
          sourceKind: "magnet",
          downloadPath: targetPath,
          fileSelection: job.selectedFiles,
          allowExisting: true,
        });
        // Before the next await: the poll must not see and save this torrent as running.
        if (job.paused && (!added.done || job.pausedByPerson)) engine.pause(added.infoHash);
        if (generation !== recoveryGeneration) return recovered;
        const afterAdd = await loadResume();
        if (!afterAdd.jobs[job.downloadId]) {
          await engine.remove(added.infoHash, { keepFiles: true }).catch(() => undefined);
          pendingRecovery.delete(job.downloadId);
          suspendedJobs.delete(job.downloadId);
          continue;
        }
        const rawMetainfo = engine.getMetainfo?.(added.infoHash);
        if (rawMetainfo && cfg.downloadRoots[0]) {
          try {
            const cached = cacheMetainfoBytes(added.infoHash, rawMetainfo, cfg.downloadRoots[0]);
            await updateResume((current) => {
              if (current.jobs[job.downloadId]) current.jobs[job.downloadId]!.sourcePath = cached;
            });
          } catch (err) {
            logFn?.("warn", `failed to cache recovered magnet metainfo: ${(err as Error).message}`);
          }
        }
        enforceSlots(afterAdd, false);
        pendingRecovery.delete(job.downloadId);
        suspendedJobs.delete(job.downloadId);
        recovered += 1;
        await emitFn?.(EventTypes.DownloadProgress, {
          downloadId: job.downloadId,
          itemKey: job.itemKey,
          recovered: true,
        }, jobEventOptions(job));
      } else {
        pendingRecovery.delete(job.downloadId);
      }
    } catch (err) {
      if (generation !== recoveryGeneration) return recovered;
      pendingRecovery.delete(job.downloadId);
      logFn?.("warn", `recovery skipped ${job.downloadId}: ${(err as Error).message}`);
    }
  }
  return recovered;
}

const plugin: PluginDefinition = definePlugin({
  manifest: validateManifest({
    id: PLUGIN_ID,
    version: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    provides: [CLIENT_CAPABILITY, ENGINE_CAPABILITY, TRACKER_RULES_CAPABILITY],
    requires: [
      "dev.tantalar.capability.event.emit",
      "dev.tantalar.capability.log",
      VPN_BINDING_CAP,
    ],
    subscriptions: [],
    entry: { command: "node dist/plugin.js" },
  }),
  reportsReleaseRequests: true,

  async mount(ctx: PluginContext) {
    emitFn = (type, payload, opts) => ctx.emit(type, payload, opts);
    logFn = (level, message) => ctx.log(level, message);
    invokeCtx = ctx;
    storeGet = (key) => ctx.storage.get(key);
    storePut = (key, doc) => ctx.storage.put(key, doc);
    cfg = loadConfig();
    const configuredRoots = await loadConfiguredRoots();
    if (configuredRoots) cfg = { ...cfg, downloadRoots: configuredRoots };
    const configuredSettings = await loadConfiguredSettings();
    if (configuredSettings?.trackerMode) cfg = { ...cfg, trackerMode: configuredSettings.trackerMode };
    const savedDownloadSettings = await loadPersistedDownloadSettings();
    if (savedDownloadSettings) cfg = { ...cfg, ...savedDownloadSettings };
    const savedLimits = await loadPersistedSpeedLimits();
    speedLimit = savedLimits.download;
    uploadSpeedLimit = savedLimits.upload;
    heldTorrents.clear();
    if (!engineInjected) {
      engine = cfg.engineMode === "memory"
        ? new MemoryTorrentEngine()
        : createWebTorrentEngine();
    }
    pendingRecovery.clear();
    suspendedJobs.clear();
    if (cfg.engineMode === "memory") {
      const recovered = await recoverOnMount(++recoveryGeneration);
      ctx.log(
        "info",
        `torrent-native mounted (transport=${cfg.engineMode}, tracker=${cfg.trackerMode}, recovered ${recovered} jobs)`,
      );
    } else {
      await scheduleBackgroundRecovery();
      progressTimer = setInterval(() => void publishLiveProgress(), cfg.progressIntervalMs);
      progressTimer.unref();
      ctx.log(
        "info",
        `torrent-native mounted (transport=${cfg.engineMode}, tracker=${cfg.trackerMode}, queued ${pendingRecovery.size} jobs for recovery)`,
      );
    }
  },

  async unmount(ctx: PluginContext) {
    recoveryGeneration += 1;
    pendingRecovery.clear();
    suspendedJobs.clear();
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = null;
    lastPublishedProgress.clear();
    await engine.destroy?.();
    emitFn = null;
    logFn = null;
    invokeCtx = null;
    storeGet = null;
    storePut = null;
    ctx.log("info", "torrent-native unmounted");
  },

  handlers: {
    [CLIENT_CAPABILITY]: async (operation: string, payload: Record<string, unknown>) => {
      switch (operation) {
        case "add": {
          const work = addWork.then(() => addJob(payload));
          addWork = work.then(() => undefined, () => undefined);
          return work;
        }
        case "status":
          return getJob(payload);
        case "list":
          return listJobs();
        case "completed-files":
          return completedFiles(payload);
        case "pause":
          return pauseJob(payload);
        case "resume":
          return resumeJob(payload);
        case "remove":
          return removeJob(payload);
        case "retry":
          return retryJob(payload);
        case "advance":
          return advanceAll();
        case "transfer-usage":
          return transferMeter.report();
        case "download-settings":
          return downloadSettings();
        case "set-download-settings": {
          const work = addWork.then(() => setDownloadSettings(payload));
          addWork = work.then(() => undefined, () => undefined);
          return work;
        }
        case "speed-limits":
          return providerSpeedLimits();
        case "set-speed-limit": {
          const work = limitWork.then(() => setSpeedLimit(payload));
          limitWork = work.then(() => undefined, () => undefined);
          return work;
        }
        case "conformance-probe":
          return {
            ok: true,
            transport: cfg.engineMode,
            trackerMode: cfg.trackerMode,
            publicDiscovery: cfg.engineMode === "webtorrent" && cfg.trackerMode === "public",
          };
        default:
          throw new DownloadClientError("invalid_request", `unknown operation ${operation}`);
      }
    },

    [ENGINE_CAPABILITY]: async (operation: string, payload: Record<string, unknown>) => {
      switch (operation) {
        case "runtime-status":
          return runtimeStatus();
        case "configure": {
          const work = addWork.then(() => configure(payload));
          addWork = work.then(() => undefined, () => undefined);
          return work;
        }
        case "verify":
          return verifyPieces(payload);
        case "select-files":
          return selectFiles(payload);
        case "queue-position":
          return setQueuePosition(payload);
        case "queue-order":
          return readQueueOrder();
        case "queue-move":
          return moveQueued(payload);
        case "cleanup-completed":
          return cleanupCompleted(payload);
        default:
          throw new DownloadClientError("invalid_request", `unknown operation ${operation}`);
      }
    },

    // Per-tracker rules + obligation reporting. Decisions surface
    // in job history via the removal-decision event.
    [TRACKER_RULES_CAPABILITY]: async (operation: string, payload: Record<string, unknown>) => {
      switch (operation) {
        case "list-rules":
          return listRules();
        case "put-rule":
          return putRule(payload);
        case "delete-rule":
          return deleteRule(payload);
        case "obligations":
          return reportObligations(payload);
        case "list-obligations":
          return listObligations();
        case "conformance-probe":
          return { ok: true };
        default:
          throw new TrackerRuleError("invalid_rule", `unknown operation ${operation}`);
      }
    },
  },
});

export default plugin;

// Unit tests import this module. Do not attach the plugin control protocol to
// their process stdin. The supervisor always sets TANTALAR_PLUGIN_ID for the
// real child process.
if (process.env["TANTALAR_PLUGIN_ID"] === PLUGIN_ID) runPlugin(plugin);
