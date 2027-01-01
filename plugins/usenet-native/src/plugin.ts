/**
 * dev.tantalar.plugin.usenet-native — first-party embedded Usenet
 * download-client. NO SABnzbd or external daemon: NNTP TLS/authentication,
 * server priorities, connection pools, scheduling, yEnc/CRC, storage safety,
 * queue controls and events are all owned here. Optional operator-installed
 * par2 and 7-Zip processes handle recovery and contained archive extraction.
 *
 * Durable segment checkpoints live in core through ctx.storage. Production
 * uses the local certificate-validating NNTP transport. Tests use a legal
 * local TLS fixture or an in-memory transport.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runPlugin, definePlugin, cacheReleaseSource, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import {
  PROTOCOL_VERSION,
  validateManifest,
  validateDownloadRequest,
  DownloadClientError,
  EventTypes,
  TransferMeter,
  isVideoFile,
  validateSpeedLimit,
  type DownloadActivity,
  type DownloadStatus,
  type DownloadState,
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
  MemoryNntpEngine,
  parseNzb,
  type EngineJob,
  type EngineResumeState,
  type NntpEngine,
  type NntpPoolEntry,
} from "./engine.js";
import { TlsNntpTransport, type TlsNntpServerConfig } from "./nntp.js";
import { SpeedLimiter } from "./speed-limit.js";
import { ArchiveUnpacker, Par2FileRepairer, postprocessTools } from "./postprocess.js";
import {
  SPACE_RECHECK_MS,
  decideSpace,
  probeStorage,
  releaseBytes,
  spaceWaitLog,
  type SpaceStage,
  type StorageProbe,
} from "./capacity.js";

const CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const ENGINE_CAPABILITY = "dev.tantalar.capability.usenet.engine";
const PLUGIN_ID = "dev.tantalar.plugin.usenet-native";

const RESUME_KEY = "resume-state";
const CONFIG_KEY = "server-configuration";
const DOWNLOAD_SETTINGS_KEY = "download-settings";
/** Separate from the download settings: an older version refuses a settings document with an unknown field. */
const SPEED_LIMITS_KEY = "speed-limits";
const MAX_CONCURRENT_LIMIT = 128;
const SECRET_ENV_PATTERN = /^TANTALAR_SECRET_[A-Z0-9_]+$/;
const WORKER_INTERVAL_MS = 250;
/**
 * Maximum time mount() and configure() wait for restart recovery before
 * returning and letting remaining disk I/O finish in the background. Keeps
 * control RPCs well inside the 10 s supervisor timeout even on spun-down HDDs.
 */
const DEFAULT_MOUNT_RECOVERY_GRACE_MS = 500;
const UNMOUNT_RECOVERY_WAIT_MS = 500;

export interface UsenetServerConfig {
  readonly id: string;
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly tls: "implicit" | "starttls";
  readonly username: string;
  readonly passwordEnv?: string;
  readonly passwordRef?: string;
  readonly priority: number;
  readonly connections: number;
}

export interface RedactedUsenetServerConfig extends Omit<UsenetServerConfig, "passwordEnv" | "passwordRef"> {
  readonly hasPassword: boolean;
  readonly passwordSource: "stored" | "environment";
}

interface EngineConfig {
  downloadRoots: string[];
  minFreeBytes: number;
  maxJobBytes: number;
  maxConcurrent: number;
  servers: UsenetServerConfig[];
}

function cleanString(value: unknown, field: string, maxLength = 512): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim().length > maxLength ||
    /[\0\r\n]/.test(value)
  ) {
    throw new DownloadClientError("invalid_request", `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function parseServerConfig(value: unknown): UsenetServerConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DownloadClientError("invalid_request", "server must be an object");
  }
  const raw = value as Record<string, unknown>;
  if (Object.hasOwn(raw, "password")) {
    throw new DownloadClientError("invalid_request", "inline Usenet passwords are forbidden; use passwordEnv");
  }
  const tls = raw.tls;
  if (tls !== "implicit" && tls !== "starttls") {
    throw new DownloadClientError("invalid_request", "server.tls must be implicit or starttls");
  }
  const port = Number(raw.port);
  const priority = Number(raw.priority);
  const connections = Number(raw.connections);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new DownloadClientError("invalid_request", "server.port must be an integer from 1 to 65535");
  }
  if (!Number.isSafeInteger(priority) || priority < 0) {
    throw new DownloadClientError("invalid_request", "server.priority must be a non-negative integer");
  }
  if (!Number.isInteger(connections) || connections < 1 || connections > 32) {
    throw new DownloadClientError("invalid_request", "server.connections must be an integer from 1 to 32");
  }
  const username = cleanString(raw.username, "server.username", 256);
  const passwordEnv = typeof raw.passwordEnv === "string" && raw.passwordEnv.trim() ? raw.passwordEnv.trim() : undefined;
  const passwordRef = typeof raw.passwordRef === "string" && raw.passwordRef.trim() ? raw.passwordRef.trim() : undefined;
  if ((!passwordEnv && !passwordRef) || (passwordEnv && passwordRef)) {
    throw new DownloadClientError("invalid_request", "server requires one password source");
  }
  if (passwordEnv && !SECRET_ENV_PATTERN.test(passwordEnv)) {
    throw new DownloadClientError(
      "invalid_request",
      "server.passwordEnv must match TANTALAR_SECRET_[A-Z0-9_]+",
    );
  }
  if (passwordRef && !/^usenet:[a-z0-9][a-z0-9-]{0,79}$/.test(passwordRef)) {
    throw new DownloadClientError("invalid_request", "server.passwordRef is invalid");
  }
  return {
    id: cleanString(raw.id, "server.id", 80),
    name: cleanString(raw.name, "server.name", 120),
    host: cleanString(raw.host, "server.host", 253),
    port,
    tls,
    username,
    ...(passwordEnv ? { passwordEnv } : {}),
    ...(passwordRef ? { passwordRef } : {}),
    priority,
    connections,
  };
}

function parseServerList(value: unknown): UsenetServerConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new DownloadClientError("invalid_request", "servers must be an array");
  const servers = value.map(parseServerConfig).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  const ids = new Set<string>();
  for (const server of servers) {
    if (ids.has(server.id)) throw new DownloadClientError("invalid_request", `duplicate Usenet server id: ${server.id}`);
    ids.add(server.id);
  }
  return servers;
}

function configInteger(value: unknown, fallback: number, field: string, min: number, max: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new DownloadClientError("invalid_request", `${field} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function loadConfig(): EngineConfig {
  const raw = JSON.parse(process.env["TANTALAR_PLUGIN_CONFIG"] ?? "{}") as Record<string, unknown>;
  if (Object.hasOwn(raw, "password")) {
    throw new DownloadClientError("invalid_request", "inline Usenet passwords are forbidden; use passwordEnv");
  }
  const roots = Array.isArray(raw.downloadRoots)
    ? (raw.downloadRoots as unknown[]).map(String).filter((r) => r.trim().length > 0)
    : [];
  return {
    downloadRoots: roots.map((r) => resolve(r)),
    minFreeBytes: configInteger(raw.minFreeBytes, 0, "minFreeBytes", 0, Number.MAX_SAFE_INTEGER),
    maxJobBytes: configInteger(raw.maxJobBytes, 0, "maxJobBytes", 0, Number.MAX_SAFE_INTEGER),
    maxConcurrent: configInteger(raw.maxConcurrent, 2, "maxConcurrent", 1, MAX_CONCURRENT_LIMIT),
    servers: parseServerList(raw.servers),
  };
}

// ---- Durable resume document ----------------------------------------------------

interface StoredJob {
  versionId?: string;
  sourceFingerprint?: string;
  itemKey: string;
  title: string;
  jobId: string; // engine id
  nzbPath: string;
  downloadPath: string;
  queuePosition: number;
  resume?: EngineResumeState;
  /** Written by older builds, which reserved PAR2 space at admission. Not used now. */
  repairBytes?: number;
  failedReason?: string;
  /**
   * Set when restart found this record's persisted engine id on another
   * record too. Older builds kept stale engine ids after a failed restore, so
   * either record may hold the other's checkpoint. It is never restored.
   */
  ownershipConflict?: string;
  /**
   * Set only when this build added the download into an absent or empty job
   * folder. Records from older builds, failed restores and ambiguous records
   * never have it, so their staging is never removed automatically.
   */
  stagingOwned?: boolean;
  correlationId?: string;
}

interface ResumeDoc {
  jobs: Record<string, StoredJob>; // downloadId -> job
  seq: number;
}

let emitFn: PluginContext["emit"] | null = null;
let logFn: PluginContext["log"] | null = null;
/** Cross-capability invoke bridge for the kill-switch gate (null when unmounted). */
let invokeCtx: Pick<PluginContext, "invoke" | "releaseRequest"> | null = null;
const resolvedPasswords = new Map<string, string>();
let storeGet: ((key: string) => Promise<{ doc: unknown } | null>) | null = null;
let storePut: ((key: string, doc: unknown) => Promise<void>) | null = null;
let cachedResume: ResumeDoc | null = null;
let workerTimer: ReturnType<typeof setInterval> | null = null;
let dispatchScheduled = false;
let immediateHandle: ReturnType<typeof setImmediate> | null = null;
/** Set while configureServers replaces the engine; no job step starts then. */
let reconfiguring = false;
/** Set while a new queue order is saved. No step starts then, so no download starts by the old order. */
let savingOrder = false;
/**
 * One in-flight engine step for each download. Jobs advance independently, so
 * a long PAR2 repair or extraction of one job does not hold back the others.
 */
const runningSteps = new Map<string, { engine: NntpEngine; engineId: string; promise: Promise<void> }>();
const lastPublishedProgress = new Map<string, string>();

let cfg: EngineConfig = loadConfig();
/** Bytes received per configured server since this process started. Engine replacement keeps it. */
const transferMeter = new TransferMeter();
/** Bytes per second by server id. A server without an entry has no limit. */
let speedLimits = new Map<string, number>();
/** One for each server id. Engine replacement keeps them, like the byte counts. */
const speedLimiters = new Map<string, SpeedLimiter>();

function speedLimiter(serverId: string): SpeedLimiter {
  let limiter = speedLimiters.get(serverId);
  if (!limiter) {
    limiter = new SpeedLimiter();
    limiter.set(speedLimits.get(serverId) ?? 0);
    speedLimiters.set(serverId, limiter);
  }
  return limiter;
}

function applySpeedLimits(limits: Map<string, number>): void {
  speedLimits = limits;
  for (const [id, limiter] of speedLimiters) limiter.set(limits.get(id) ?? 0);
}

function materializeServer(server: UsenetServerConfig, passwords: ReadonlyMap<string, string> = resolvedPasswords): TlsNntpServerConfig {
  if (server.tls !== "implicit") {
    throw new DownloadClientError("blocked", `STARTTLS is not supported for server ${server.name}; use implicit TLS`);
  }
  const password = serverPassword(server, passwords);
  if (!password) {
    throw new DownloadClientError("blocked", `secret environment reference is not available for server ${server.name}`);
  }
  if (/[\0\r\n]/.test(password)) {
    throw new DownloadClientError("blocked", `secret environment value is invalid for server ${server.name}`);
  }
  return {
    name: server.name,
    host: server.host,
    port: server.port,
    tls: true,
    username: server.username,
    password,
    priority: server.priority,
    maxConnections: server.connections,
    connectTimeoutMs: 8_000,
    responseTimeoutMs: 30_000,
    maxArticleBytes: 16 * 1024 * 1024,
    // Telemetry carries only the server id and its display name, never host or credentials.
    onReceived: (bytes) => transferMeter.add("usenet", server.id, server.name, bytes),
    limiter: speedLimiter(server.id),
  };
}

function usableServer(server: UsenetServerConfig, passwords: ReadonlyMap<string, string> = resolvedPasswords): boolean {
  return server.tls === "implicit" && Boolean(serverPassword(server, passwords));
}

function poolEntry(server: UsenetServerConfig, passwords: ReadonlyMap<string, string> = resolvedPasswords): NntpPoolEntry {
  const materialized = materializeServer(server, passwords);
  return { server: materialized, transport: new TlsNntpTransport(materialized) };
}

let passMs: number | undefined;

/** Replace the length of one download pass in the next engine (tests). With 0, a pass asks for one article on each connection. */
export function setPassTime(ms: number): void {
  passMs = ms;
}

/** The pool entry of each server id, for engines that createEngine made. Injected test engines have none. */
const enginePools = new WeakMap<NntpEngine, Map<string, NntpPoolEntry>>();

function createEngine(servers: readonly UsenetServerConfig[], passwords: ReadonlyMap<string, string> = resolvedPasswords): NntpEngine {
  const usable = servers.filter((server) => usableServer(server, passwords));
  const entries = usable.map((server) => poolEntry(server, passwords));
  const materialized = entries.map((entry) => entry.server);
  // Each run reads the current limits, so a settings change applies without a new engine.
  const created = new MemoryNntpEngine({
    // The last pass already counts this step as post-processing. If the
    // limit is full, return the checkpoint and wait for a scheduled slot.
    canFinalize: () => processingCount() <= cfg.maxConcurrent,
    ...(passMs === undefined ? {} : { passMs }),
    servers: materialized,
    transports: entries.map((entry) => entry.transport),
    repairer: {
      get available() {
        return Boolean(postprocessTools.par2);
      },
      repair: (dir, targetFiles, signal, report) =>
        new Par2FileRepairer(cfg.maxJobBytes || Number.MAX_SAFE_INTEGER, cfg.minFreeBytes, reservedByOtherJobs)
          .repair(dir, targetFiles, signal, report),
    },
    unpacker: {
      unpack: (archivePath, destDir, signal, report) =>
        new ArchiveUnpacker(cfg.maxJobBytes || Number.MAX_SAFE_INTEGER, cfg.minFreeBytes, reservedByOtherJobs)
          .unpack(archivePath, destDir, signal, report),
    },
    log: (level, message) => logFn?.(level, message),
    now: () => clock(),
  });
  enginePools.set(created, new Map(usable.map((server, index) => [server.id, entries[index]!])));
  return created;
}

let engine: NntpEngine = createEngine(cfg.servers);

/**
 * Engine ids restart at un-0001 for each engine instance, so a persisted
 * engine id is not proof of ownership. Only this map, which belongs to the
 * current engine, links an engine job to a durable download.
 */
const engineOwners = new Map<string, string>();
// Fixed text: core maps provider errors by keyword, and file paths can contain any word.
const RESTORE_FAILED = "Restart restore failed. The saved NZB or download folder is not available. Saved progress is kept; fix the storage, then retry.";
const RETRY_FAILED = "Retry could not restore the saved download. The saved NZB or download folder is not available. Saved progress is kept.";
const RECOVERING_JOB = "is still restoring after restart; try again shortly";
/** Why a durable download has no engine job in this process. */
const unboundReasons = new Map<string, string>();
/** Durable downloads queued for background restart recovery (not lost). */
const pendingRecovery = new Set<string>();
const recoveryAbortControllers = new Map<string, AbortController>();
let recoveryGeneration = 0;
let mountGeneration = 0;
let mountRecoveryGraceMs = DEFAULT_MOUNT_RECOVERY_GRACE_MS;
const activeRecoveries = new Set<Promise<void>>();

/** Override the mount/configure recovery grace window (tests). */
export function setMountRecoveryGraceMs(ms: number): void {
  mountRecoveryGraceMs = Math.max(0, ms);
}

function abortAllRecoveries(): void {
  for (const controller of recoveryAbortControllers.values()) controller.abort();
  recoveryAbortControllers.clear();
}

function replaceEngine(next: NntpEngine): void {
  recoveryGeneration += 1;
  abortAllRecoveries();
  pendingRecovery.clear();
  engine = next;
  engineOwners.clear();
  // Jobs of the new engine pass the download space check again.
  admittedDownloads.clear();
}

function bindEngineJob(downloadId: string, engineId: string): void {
  const owner = engineOwners.get(engineId);
  if (owner !== undefined && owner !== downloadId) {
    throw new DownloadClientError("blocked", `engine job ${engineId} already belongs to download ${owner}`);
  }
  engineOwners.set(engineId, downloadId);
  unboundReasons.delete(downloadId);
}

function releaseEngineJob(downloadId: string, engineId: string): void {
  if (engineOwners.get(engineId) === downloadId) engineOwners.delete(engineId);
}

/** The engine job of a download, or undefined when the current engine has none for it. */
function boundEngineJob(downloadId: string, job: StoredJob): EngineJob | undefined {
  if (!job.jobId || job.ownershipConflict || engineOwners.get(job.jobId) !== downloadId) return undefined;
  return engine.get(job.jobId);
}

function unboundReason(downloadId: string, job: StoredJob): string | undefined {
  return job.ownershipConflict ?? unboundReasons.get(downloadId);
}

/** Swap the transport/engine (tests inject here). */
export function setEngine(next: NntpEngine): void {
  replaceEngine(next);
}
export function currentEngine(): NntpEngine {
  return engine;
}
/** Register server priorities for fill-order documentation/health checks. */
export function serverPriorities(): RedactedUsenetServerConfig[] {
  return cfg.servers.map((server) => redactServer(server));
}

function serverPassword(server: UsenetServerConfig, passwords: ReadonlyMap<string, string> = resolvedPasswords): string | undefined {
  return server.passwordEnv ? process.env[server.passwordEnv] : passwords.get(server.id);
}

function redactServer(server: UsenetServerConfig, passwords: ReadonlyMap<string, string> = resolvedPasswords): RedactedUsenetServerConfig {
  const { passwordEnv, passwordRef: _passwordRef, ...safe } = server;
  return {
    ...safe,
    hasPassword: Boolean(serverPassword(server, passwords)),
    passwordSource: passwordEnv ? "environment" : "stored",
  };
}

/**
 * Resolve the stored passwords of these servers into a new map. The active
 * cache does not change: a server test or a refused save must not replace the
 * password that a configured server uses.
 */
async function resolvePasswords(servers: readonly UsenetServerConfig[]): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  for (const server of servers) {
    if (server.passwordEnv) continue;
    try {
      const result = await invokeCtx?.invoke("dev.tantalar.capability.secret.resolve", "resolve", { ref: server.passwordRef });
      const value = String((result as { value?: unknown } | null)?.value ?? "");
      if (value && !/[\0\r\n]/.test(value)) resolved.set(server.id, value);
    } catch {
      // No password: the server is saved but not used.
    }
  }
  return resolved;
}

/** Make these passwords the active cache. Call only when their servers become the configuration. */
function usePasswords(passwords: ReadonlyMap<string, string>): void {
  resolvedPasswords.clear();
  for (const [id, value] of passwords) resolvedPasswords.set(id, value);
}

async function loadResume(fresh = false): Promise<ResumeDoc> {
  if (!storeGet) throw new Error("not mounted");
  if (!fresh && cachedResume) return cachedResume;
  const hit = await storeGet(RESUME_KEY);
  const doc = hit && typeof hit.doc === "object" && hit.doc !== null ? (hit.doc as Partial<ResumeDoc>) : undefined;
  cachedResume = { jobs: doc?.jobs ?? {}, seq: doc?.seq ?? 0 };
  return cachedResume;
}

async function saveResume(doc: ResumeDoc): Promise<void> {
  if (!storePut) throw new Error("not mounted");
  await storePut(RESUME_KEY, doc);
}

let resumeUpdates: Promise<unknown> = Promise.resolve();

/**
 * Read, change, and save the resume state as one queued step. The worker and
 * the control operations interleave across awaits; with separate load and
 * save calls, a worker save from a stale read erased newly added jobs.
 * Mutations apply to a clone so failed saves never corrupt the in-memory cache.
 */
function updateResume<T>(change: (doc: ResumeDoc) => T | Promise<T>, fresh = false): Promise<T> {
  const update = resumeUpdates.then(async () => {
    const current = await loadResume(fresh);
    const before = JSON.stringify(current);
    const draft = JSON.parse(before) as ResumeDoc;
    const result = await change(draft);
    if (JSON.stringify(draft) !== before) {
      await saveResume(draft);
      cachedResume = draft;
    }
    return result;
  });
  resumeUpdates = update.catch(() => undefined);
  return update;
}

function scheduleDispatch(): void {
  if (dispatchScheduled || !workerTimer || reconfiguring) return;
  dispatchScheduled = true;
  immediateHandle = setImmediate(() => {
    dispatchScheduled = false;
    immediateHandle = null;
    if (!workerTimer || reconfiguring) return;
    void dispatchSteps(true).catch((err) => {
      logFn?.("warn", `Usenet worker paused: ${String((err as Error).message ?? err)}`);
    });
  });
  immediateHandle.unref?.();
}

// ---- Storage safety ----------------------------------------------------------------

export function containedInRoot(p: string): string | null {
  const abs = resolve(p);
  for (const root of cfg.downloadRoots) {
    if (abs === root || abs.startsWith(root + sep)) return root;
  }
  return null;
}

export function assertContained(p: string): string {
  const root = containedInRoot(p);
  if (!root) throw new DownloadClientError("blocked", `path outside configured download roots: ${p}`);
  return root;
}

function assertPerJobRoot(path: string): void {
  const root = assertContained(path);
  if (dirname(resolve(path)) !== resolve(root)) {
    throw new DownloadClientError("blocked", "Usenet job output must be a direct child of a configured download root");
  }
  if (!existsSync(root)) {
    throw new DownloadClientError("blocked", "configured download root does not exist");
  }
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new DownloadClientError("blocked", "configured download root is not a regular directory");
  }
  if (existsSync(path)) {
    const jobStat = lstatSync(path);
    if (jobStat.isSymbolicLink() || !jobStat.isDirectory()) {
      throw new DownloadClientError("blocked", "Usenet job output is not a regular directory");
    }
  }
}

async function assertPerJobRootAsync(path: string): Promise<void> {
  const root = assertContained(path);
  if (dirname(resolve(path)) !== resolve(root)) {
    throw new DownloadClientError("blocked", "Usenet job output must be a direct child of a configured download root");
  }
  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DownloadClientError("blocked", "configured download root does not exist");
    }
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new DownloadClientError("blocked", "configured download root is not a regular directory");
  }
  try {
    const jobStat = await lstat(path);
    if (jobStat.isSymbolicLink() || !jobStat.isDirectory()) {
      throw new DownloadClientError("blocked", "Usenet job output is not a regular directory");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

let storageProbe: StorageProbe = probeStorage;

/** Replace the free-space probe (tests use fixed byte budgets). */
export function setStorageProbe(next: StorageProbe): void {
  storageProbe = next;
}

export function freeBytes(dir: string): number | null {
  return storageProbe(dir)?.availableBytes ?? null;
}

/** New jobs write only to the first root: check that root, not the others. */
function destinationRoot(): string {
  const root = cfg.downloadRoots[0];
  if (!root) throw new DownloadClientError("blocked", "no download roots configured");
  return root;
}

/** The quota is a fixed limit. Free space is checked for each stage by the worker, not when a job is added. */
export function assertStorageSafe(sizeBytes: number): void {
  destinationRoot();
  if (cfg.maxJobBytes > 0 && sizeBytes > cfg.maxJobBytes)
    throw new DownloadClientError("blocked", `job size ${sizeBytes} exceeds quota ${cfg.maxJobBytes}`);
}

interface ShownSpaceWait {
  readonly stage: SpaceStage;
  readonly requiredBytes: number;
  readonly availableBytes: number;
}

/** A transfer reserves its remaining bytes (null). A resumed stage reserves its measured output. */
const admittedDownloads = new Map<string, number | null>();
/** Time of the last space measurement for a download, so that a waiting job rechecks at a bounded rate. */
const spaceChecks = new Map<string, { stage: SpaceStage; at: number }>();
/** The last wait measured for each download, for Downloads. */
const spaceWaits = new Map<string, ShownSpaceWait>();
let clock = (): number => Date.now();

/** Replace the clock of the space recheck interval (tests). */
export function setSpaceClock(next: () => number): void {
  clock = next;
}

/** When Downloads first showed the current wait of each download, for its elapsed time. Memory only. */
const waitShownSince = new Map<string, { stage: SpaceStage | "processing"; since: number }>();

function forgetSpace(downloadId: string): void {
  waitShownSince.delete(downloadId);
  admittedDownloads.delete(downloadId);
  spaceChecks.delete(downloadId);
  spaceWaits.delete(downloadId);
}

/** A device id for each root, measured at most once for each caller. */
type DeviceCache = Map<string, number | null>;

/**
 * Bytes that other admitted downloads on the filesystem `device` still write.
 * Paused, waiting, completed and failed jobs write nothing now; files on
 * disk already count in the measured free space.
 */
function competingBytes(doc: ResumeDoc, device: number, exclude: string | undefined, devices: DeviceCache): number {
  let total = 0;
  for (const [downloadId, stageBytes] of admittedDownloads) {
    if (downloadId === exclude) continue;
    const job = doc.jobs[downloadId];
    if (!job || job.failedReason) continue;
    const current = boundEngineJob(downloadId, job);
    if (!current || (current.spaceWait && stageBytes === null) || (current.state !== "queued" && current.state !== "downloading")) continue;
    const root = containedInRoot(job.downloadPath);
    if (!root) continue;
    if (!devices.has(root)) devices.set(root, storageProbe(root)?.device ?? null);
    if (devices.get(root) !== device) continue;
    total += stageBytes ?? (postProcessing(current) ? 0 : Math.max(0, current.totalBytes - current.receivedBytes));
  }
  return total;
}

/**
 * Space check before the worker advances a job. Returns true when the job can continue.
 *   - Download stage: the remaining download bytes. An admitted job is not measured again.
 *   - Repair or extraction: the bytes that the engine reported when the stage waited.
 *     The engine measures again when it continues the stage.
 * Each stage measures free space at most once each SPACE_RECHECK_MS, also after a pass,
 * so a stage that waits again does not repeat an expensive scan at worker speed.
 */
function spaceGate(doc: ResumeDoc, downloadId: string, job: StoredJob, current: EngineJob, devices: DeviceCache): boolean {
  const postWait = current.spaceWait;
  // Once all articles were checked, skipped bytes will never arrive. Repair
  // and extraction check their own space when they start.
  if (!postWait && postProcessing(current)) return true;
  if (!postWait && admittedDownloads.has(downloadId) && spaceChecks.has(downloadId)) return true;
  const stage: SpaceStage = postWait?.stage ?? "download";
  const last = spaceChecks.get(downloadId);
  if (last !== undefined && last.stage === stage && clock() - last.at < SPACE_RECHECK_MS) return false;
  spaceChecks.set(downloadId, { stage, at: clock() });
  const root = containedInRoot(job.downloadPath);
  const storage = root ? storageProbe(root) : null;
  if (!root || !storage) {
    // Unknown free space does not block, as before.
    spaceWaits.delete(downloadId);
    admittedDownloads.set(downloadId, postWait?.neededBytes ?? null);
    return true;
  }
  devices.set(root, storage.device);
  const decision = decideSpace({
    availableBytes: storage.availableBytes,
    minFreeBytes: cfg.minFreeBytes,
    neededBytes: postWait?.neededBytes ?? Math.max(0, current.totalBytes - current.receivedBytes),
    competingBytes: competingBytes(doc, storage.device, downloadId, devices),
  });
  if (!decision.fits) {
    admittedDownloads.delete(downloadId);
    if (spaceWaits.get(downloadId)?.stage !== stage) logFn?.("info", `${downloadId}: ${spaceWaitLog(root, stage, decision)}`);
    spaceWaits.set(downloadId, { stage, requiredBytes: Math.min(Number.MAX_SAFE_INTEGER, decision.requiredBytes), availableBytes: decision.availableBytes });
    return false;
  }
  // A repair or extraction wait stays visible until the engine continues the stage.
  if (stage === "download") spaceWaits.delete(downloadId);
  admittedDownloads.set(downloadId, postWait?.neededBytes ?? null);
  return true;
}

/** Repairer and unpacker check: bytes the other admitted downloads on this filesystem still write. */
async function reservedByOtherJobs(jobDir: string, bytes: number, stage: "repair" | "extract", available: number, minFreeBytes: number): Promise<number> {
  if (!storeGet) return 0;
  const storage = storageProbe(jobDir);
  if (!storage) return 0;
  const doc = await loadResume();
  const own = Object.entries(doc.jobs).find(([, job]) => resolve(job.downloadPath) === resolve(jobDir))?.[0];
  // No await between counting other writers and claiming this stage. Two
  // workers can reach the same filesystem while processing their last articles.
  const others = competingBytes(doc, storage.device, own, new Map());
  if (own && runningSteps.has(own)) {
    if (available - bytes - others >= minFreeBytes) {
      admittedDownloads.set(own, bytes);
      spaceWaits.delete(own);
    } else {
      admittedDownloads.delete(own);
      spaceChecks.set(own, { stage, at: clock() });
      spaceWaits.set(own, { stage, availableBytes: available, requiredBytes: Math.min(Number.MAX_SAFE_INTEGER, bytes + others + minFreeBytes) });
    }
  }
  return others;
}

/** The wait that Downloads shows: only for a queued job, and only for the stage that waits now. */
function shownSpaceWait(downloadId: string, current: EngineJob | undefined): ShownSpaceWait | undefined {
  if (!current || (current.state !== "queued" && current.state !== "downloading")) return undefined;
  const wait = spaceWaits.get(downloadId);
  if (!wait) return undefined;
  if (current.spaceWait) return current.spaceWait.stage === wait.stage ? wait : undefined;
  return wait.stage === "download" && !admittedDownloads.has(downloadId) ? wait : undefined;
}

// ---- Job state mapping ---------------------------------------------------------------

function statusOf(downloadId: string, job: StoredJob): DownloadStatus {
  const t = boundEngineJob(downloadId, job);
  const unbound = t ? undefined : unboundReason(downloadId, job);
  // NZB sizes include the yEnc overhead, so a complete transfer ends near 97% of them.
  const transferred = t !== undefined && t.segmentsTotal > 0 && postProcessing(t) && t.segmentsMissing === 0 && t.receivedBytes > 0;
  const progress =
    transferred ? 100 : t && t.totalBytes > 0 ? Math.round((t.receivedBytes / t.totalBytes) * 100) : 0;
  const spaceWait = job.failedReason || unbound ? undefined : shownSpaceWait(downloadId, t);
  let state: DownloadState;
  if (job.failedReason || unbound) state = "failed";
  else if (!t) state = job.resume?.paused === true ? "paused" : "queued";
  else if (spaceWait || (t.spaceWait && t.state === "queued")) state = "queued";
  else if (t.state === "completed") state = "completed";
  else if (t.state === "paused") state = "paused";
  else if (t.state === "failed") state = "failed";
  // The engine starts downloading before the first article arrives.
  else if (t.state === "queued" && !t.activity && t.receivedBytes === 0 && t.segmentsDone === 0) state = "queued";
  else state = "downloading";
  const missing = t?.segmentsMissing ?? 0;
  const activity = state === "queued" || state === "downloading" ? activityOf(downloadId, t, spaceWait) : undefined;
  return {
    downloadId,
    itemKey: job.itemKey,
    state: activity?.phase === "waiting" ? "queued" : state,
    progressPercent: state === "completed" || (state === "failed" && transferred) ? 100 : Math.min(99, progress),
    sizeBytes: t?.totalBytes ?? 0,
    receivedBytes: t?.receivedBytes ?? (pendingRecovery.has(downloadId) ? (job.resume?.receivedBytes ?? 0) : 0),
    ...(job.failedReason !== undefined || unbound !== undefined || t?.failureReason !== undefined
      ? { error: unbound ?? job.failedReason ?? t?.failureReason }
      : {}),
    ...(spaceWait ? { spaceWait } : {}),
    ...(activity ? { activity } : {}),
    // Counts only where the bytes do not tell the story: some articles were missing.
    ...(t && missing > 0 && (state === "downloading" || state === "queued")
      ? { articles: { checked: t.segmentsDone, total: t.segmentsTotal, missing } } : {}),
    // The sample is advice for the transfer. After it, the real counts replace it.
    ...(t?.availability && !postProcessing(t) && (state === "downloading" || state === "queued") ? { availability: t.availability } : {}),
  };
}

/**
 * The engine's post-processing phase, or the space wait, with its elapsed
 * time. Numbers and fixed words only: no file names or tool text.
 */
function activityOf(downloadId: string, t: EngineJob | undefined, spaceWait: ShownSpaceWait | undefined): DownloadActivity | undefined {
  // The final article can arrive while every processing slot is occupied.
  const stage = spaceWait?.stage ?? (t && !t.activity && !t.spaceWait && postProcessing(t) ? "processing" : undefined);
  if (stage) {
    const shown = waitShownSince.get(downloadId);
    const since = shown?.stage === stage ? shown.since : clock();
    if (shown?.stage !== stage) waitShownSince.set(downloadId, { stage, since });
    return { phase: "waiting", ...(stage === "processing" ? { step: stage } : {}), elapsedMs: Math.max(0, clock() - since) };
  }
  waitShownSince.delete(downloadId);
  const activity = t?.activity;
  if (!activity) return undefined;
  return {
    phase: activity.phase,
    ...(activity.step ? { step: activity.step } : {}),
    elapsedMs: Math.max(0, clock() - activity.startedAt),
    ...(activity.percent !== undefined ? { percent: activity.percent } : {}),
  };
}

function jobEventOptions(job: StoredJob): { correlationId?: string } | undefined {
  return job.correlationId ? { correlationId: job.correlationId } : undefined;
}

async function publishJobStatus(downloadId: string, job: StoredJob): Promise<void> {
  if (!emitFn) return;
  const status = statusOf(downloadId, job);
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

async function nextQueuePosition(doc: ResumeDoc): Promise<number> {
  const positions = Object.values(doc.jobs).map((j) => j.queuePosition);
  return positions.length === 0 ? 1 : Math.max(...positions) + 1;
}

// ---- Fail-closed kill switch gate -----------------------------------
//
// Before this client opens ANY socket for a new job it consults the
// vpn-manager binding gate. Dispatch proceeds only while the tunnel is
// explicitly healthy. Missing or failed policy is a hard block.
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

function assertNntpReady(): void {
  if (cfg.servers.length === 0) {
    throw new DownloadClientError("blocked", "no Usenet servers are configured");
  }
  const implicit = cfg.servers.filter((server) => server.tls === "implicit");
  if (implicit.length === 0) {
    throw new DownloadClientError("blocked", "STARTTLS is not supported in this build; configure an implicit TLS server");
  }
  const usable = implicit.filter((server) => Boolean(serverPassword(server)));
  if (usable.length === 0) {
    throw new DownloadClientError("blocked", "no configured Usenet server has an available secret reference");
  }
}

function assertSafeNzbSource(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new DownloadClientError("blocked", "NZB source must be a regular file, not a symlink");
  }
  if (stat.size > 16 * 1024 * 1024) {
    throw new DownloadClientError("blocked", "NZB source exceeds the 16 MiB parser limit");
  }
}

async function assertSafeNzbSourceAsync(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new DownloadClientError("blocked", "NZB source must be a regular file, not a symlink");
  }
  if (stat.size > 16 * 1024 * 1024) {
    throw new DownloadClientError("blocked", "NZB source exceeds the 16 MiB parser limit");
  }
}

async function addJob(rawPayload: unknown): Promise<DownloadStatus> {
  const req = validateDownloadRequest(rawPayload);
  const sourceFingerprint = createHash("sha256").update(req.sourceUrl).digest("hex");
  if (req.kind !== "nzb")
    throw new DownloadClientError("invalid_request", "usenet-native accepts NZB releases only");
  if (reconfiguring) {
    throw new DownloadClientError("blocked", "Usenet configuration is changing; try again shortly");
  }
  await assertKillSwitchOpen(
    invokeCtx ?? { invoke: async () => { throw new Error("no provider: not mounted"); } },
    PLUGIN_ID,
  );
  assertNntpReady();
  if (reconfiguring) {
    throw new DownloadClientError("blocked", "Usenet configuration is changing; try again shortly");
  }

  // Idempotent add by itemKey and version.
  const activeJob = (doc: ResumeDoc) => Object.entries(doc.jobs).find(
    ([id, j]) => j.itemKey === req.itemKey && (j.versionId ?? "default") === (req.versionId ?? "default")
      && !j.failedReason && (Boolean(boundEngineJob(id, j)) || pendingRecovery.has(id))
      && (boundEngineJob(id, j)?.state !== "completed" || (j.sourceFingerprint ? j.sourceFingerprint === sourceFingerprint : j.title === req.title)),
  );
  const existingId = activeJob(await loadResume());
  if (existingId) return statusOf(existingId[0], existingId[1]);

  assertStorageSafe(0);
  const sourcePath = /^https?:\/\//i.test(req.sourceUrl)
    ? await cacheReleaseSource(req.sourceUrl, cfg.downloadRoots[0]!, ".nzb", 16 * 1024 * 1024, false, invokeCtx?.releaseRequest?.({ indexerId: req.trackerId, url: req.sourceUrl }))
    : req.sourceUrl;
  if (!(isAbsolute(sourcePath) && sourcePath.endsWith(".nzb")))
    throw new DownloadClientError("invalid_request", "sourceUrl must be an absolute .nzb path");
  assertSafeNzbSource(sourcePath);

  const parsed = parseNzb(readFileSync(sourcePath, "utf8"));
  // Free space is checked by the worker for each stage. A job that does not fit waits in the queue.
  assertStorageSafe(releaseBytes(parsed.files));

  const createdInEngine: Array<{ engine: NntpEngine; id: string }> = [];
  let stored: {
    downloadId: string;
    job: StoredJob;
    added: { id: string; totalBytes: number; segmentsTotal: number } | null;
    targetEngine: NntpEngine | null;
  };
  try {
    stored = await updateResume(async (doc) => {
      if (reconfiguring) {
        throw new DownloadClientError("blocked", "Usenet configuration is changing; try again shortly");
      }
      const concurrent = activeJob(doc);
      if (concurrent) return { downloadId: concurrent[0], job: concurrent[1], added: null, targetEngine: null };
      doc.seq += 1;
      const downloadId = `un-${String(doc.seq).padStart(4, "0")}`;
      const downloadPath = join(cfg.downloadRoots[0] ?? "", downloadId);
      assertPerJobRoot(downloadPath);
      // A folder that already has entries can hold files of another download or of a person.
      const stagingOwned = !existsSync(downloadPath) || readdirSync(downloadPath).length === 0;
      const targetEngine = engine;
      const added = await targetEngine.add({ sourceKind: "nzb-path", sourcePath, downloadPath });
      if (reconfiguring || targetEngine !== engine || !storeGet) {
        await targetEngine.remove(added.id, { keepFiles: true }).catch(() => undefined);
        throw new DownloadClientError("blocked", "Usenet configuration changed while adding the download; try again");
      }
      createdInEngine.push({ engine: targetEngine, id: added.id });
      const job: StoredJob = {
        itemKey: req.itemKey,
        versionId: req.versionId ?? "default",
        sourceFingerprint,
        title: req.title,
        jobId: added.id,
        nzbPath: sourcePath,
        downloadPath,
        queuePosition: await nextQueuePosition(doc),
        resume: targetEngine.snapshot(added.id),
        ...(stagingOwned ? { stagingOwned } : {}),
        ...(req.correlationId ? { correlationId: req.correlationId } : {}),
      };
      doc.jobs[downloadId] = job;
      return { downloadId, job, added, targetEngine };
    });
  } catch (err) {
    for (const created of createdInEngine) {
      await created.engine.remove(created.id, { keepFiles: true }).catch(() => undefined);
    }
    throw err;
  }
  const { downloadId, job, added, targetEngine } = stored;
  if (!added || !targetEngine) return statusOf(downloadId, job);
  if (targetEngine === engine && storeGet) {
    bindEngineJob(downloadId, added.id);
  } else {
    await targetEngine.remove(added.id, { keepFiles: true }).catch(() => undefined);
  }

  await emitFn?.(
    EventTypes.DownloadQueued,
    { downloadId, itemKey: req.itemKey, jobId: added.id, queuePosition: job.queuePosition, state: "queued" },
    jobEventOptions(job),
  );
  return statusOf(downloadId, job);
}

async function requireJob(payload: Record<string, unknown>): Promise<{ job: StoredJob; id: string }> {
  const id = String(payload.downloadId ?? "");
  const doc = await loadResume();
  const job = doc.jobs[id];
  if (!job) throw new DownloadClientError("unknown_download", `unknown download ${id}`);
  return { job, id };
}

/** A download with an engine job that the current engine gives to it. Fails closed otherwise. */
async function requireBoundJob(payload: Record<string, unknown>): Promise<{ job: StoredJob; id: string; current: EngineJob }> {
  const { job, id } = await requireJob(payload);
  const current = boundEngineJob(id, job);
  if (!current) {
    if (pendingRecovery.has(id)) {
      throw new DownloadClientError("blocked", `download ${id} ${RECOVERING_JOB}`);
    }
    throw new DownloadClientError(
      "blocked",
      `download ${id} has no engine job in this process${unboundReason(id, job) ? `: ${unboundReason(id, job)}` : ""}`,
    );
  }
  return { job, id, current };
}

/** Save the engine checkpoint only while the record still owns that engine job. */
async function storeSnapshot(downloadId: string, engineId: string): Promise<void> {
  await updateResume((doc) => {
    const stored = doc.jobs[downloadId];
    if (!stored || stored.jobId !== engineId || engineOwners.get(engineId) !== downloadId || !engine.get(engineId)) return;
    stored.resume = engine.snapshot(engineId);
  });
}

async function getJob(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, id } = await requireJob(payload);
  return statusOf(id, job);
}

async function listJobs(): Promise<{ downloads: DownloadStatus[] }> {
  const doc = await loadResume();
  const out: DownloadStatus[] = [];
  for (const [id, job] of Object.entries(doc.jobs)) out.push(statusOf(id, job));
  out.sort((a, b) => a.downloadId.localeCompare(b.downloadId));
  return { downloads: out };
}

async function completedFiles(payload: Record<string, unknown>): Promise<{ files: Array<{ path: string; sizeBytes: number }> }> {
  const { job, id } = await requireJob(payload);
  const current = boundEngineJob(id, job);
  if (!current || statusOf(id, job).state !== "completed") return { files: [] };
  const files: Array<{ path: string; sizeBytes: number }> = [];
  for (const relativePath of current.outputFiles) {
    const path = join(job.downloadPath, relativePath);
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

async function pauseJob(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, id } = await requireBoundJob(payload);
  engine.pause(job.jobId);
  forgetSpace(id);
  await storeSnapshot(id, job.jobId);
  await emitFn?.(EventTypes.DownloadProgress, { downloadId: id, itemKey: job.itemKey, paused: true }, jobEventOptions(job));
  return statusOf(id, job);
}

async function resumeJob(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, id } = await requireBoundJob(payload);
  await assertKillSwitchOpen(
    invokeCtx ?? { invoke: async () => { throw new Error("plugin is not mounted"); } },
    PLUGIN_ID,
  );
  assertNntpReady();
  if (!boundEngineJob(id, job)) throw new DownloadClientError("blocked", `download ${id} lost its engine job`);
  engine.resume(job.jobId);
  await storeSnapshot(id, job.jobId);
  return statusOf(id, job);
}

async function removeJob(payload: Record<string, unknown>): Promise<{ removed: boolean }> {
  const { job, id } = await requireJob(payload);
  const keepFiles = payload.keepFiles !== false;
  let removedEngineId: string | null = null;
  if (boundEngineJob(id, job)) {
    await engine.remove(job.jobId, { keepFiles });
    releaseEngineJob(id, job.jobId);
    removedEngineId = job.jobId;
  } else if (!keepFiles) {
    // Without its own engine job, Tantalar cannot prove which files belong to this download.
    throw new DownloadClientError(
      "blocked",
      pendingRecovery.has(id)
        ? `download ${id} ${RECOVERING_JOB}; remove it with keepFiles to keep its files`
        : `download ${id} has no engine job in this process; remove it with keepFiles to keep its files`,
    );
  }
  const removal = await updateResume((doc) => {
    const current = doc.jobs[id];
    const lateBoundEngineId =
      current && current.jobId && current.jobId !== removedEngineId && engineOwners.get(current.jobId) === id
        ? current.jobId
        : null;
    delete doc.jobs[id];
    return { lateBoundEngineId };
  });
  // Mutate in-memory recovery and ownership state only after durable save succeeds.
  pendingRecovery.delete(id);
  recoveryAbortControllers.get(id)?.abort();
  recoveryAbortControllers.delete(id);
  if (removal.lateBoundEngineId) {
    releaseEngineJob(id, removal.lateBoundEngineId);
    await engine.remove(removal.lateBoundEngineId, { keepFiles: true }).catch(() => undefined);
  }
  unboundReasons.delete(id);
  lastPublishedProgress.delete(id);
  forgetSpace(id);
  return { removed: true };
}

/**
 * Remove the staging files of a download after core verified and recorded its
 * import. Every check fails closed: the download keeps its files and record when Tantalar
 * cannot prove that the files belong only to this download.
 */
async function cleanupImported(payload: Record<string, unknown>): Promise<{ cleaned: boolean; removedFiles: number; reason?: string }> {
  const id = String(payload.downloadId ?? "");
  const destination = String(payload.destinationPath ?? "");
  const source = String(payload.sourcePath ?? "");
  return updateResume(async (doc) => {
    const keep = (reason: string) => {
      logFn?.("warn", `staging kept for ${id}: ${reason}`);
      return { cleaned: false, removedFiles: 0, reason };
    };
    const job = doc.jobs[id];
    if (!job) return keep("unknown download");
    if (job.ownershipConflict) return keep("ownership is ambiguous");
    if (!job.stagingOwned) return keep("the staging folder was not created by this download");
    const current = boundEngineJob(id, job);
    if (!current) return keep("the download has no engine job in this process");
    if (current.state !== "completed" || statusOf(id, job).state !== "completed") return keep("the download is not complete");
    const jobRoot = resolve(job.downloadPath);
    if (basename(jobRoot) !== id) return keep("the staging folder is not named for this download");
    for (const [otherId, other] of Object.entries(doc.jobs)) {
      if (otherId === id) continue;
      if (other.jobId && other.jobId === job.jobId) return keep(`download ${otherId} also claims engine job ${job.jobId}`);
      const otherRoot = resolve(other.downloadPath || join(cfg.downloadRoots[0] ?? "", otherId));
      const fromOther = relative(otherRoot, jobRoot);
      const fromThis = relative(jobRoot, otherRoot);
      if (!fromOther || !fromOther.startsWith("..") || !fromThis.startsWith("..")) {
        return keep(`download ${otherId} shares the staging folder`);
      }
    }
    let target: { dev: number; ino: number };
    let realRoot: string;
    try {
      assertPerJobRoot(jobRoot);
      if (!isAbsolute(destination)) return keep("the import destination is not an absolute path");
      const realDestination = realpathSync(destination);
      const info = statSync(realDestination);
      if (!info.isFile()) return keep("the import destination is not a file");
      realRoot = realpathSync(jobRoot);
      if (realDestination === realRoot || realDestination.startsWith(realRoot + sep)) {
        return keep("the import destination is inside the staging folder");
      }
      target = { dev: info.dev, ino: info.ino };
    } catch (err) {
      return keep(`the staging folder or import destination cannot be checked: ${String((err as Error).message ?? err)}`);
    }
    const files: string[] = [];
    const verifiedOutputs: string[] = [];
    // Only the original NZB volumes are disposable. Extracted archives
    // can still hold the only copy of a subtitle or other extra.
    const declared = new Set(engine.snapshot(job.jobId).files.map(file => file.fileName));
    for (const relativePath of current.outputFiles) {
      const path = resolve(jobRoot, relativePath);
      if (!path.startsWith(jobRoot + sep)) return keep("an output file is outside the staging folder");
      // Subtitles, extras and unrecognised files may be the only copies.
      if (path !== source && (!declared.has(relativePath)
        || !/\.(?:rar|r\d{2,3}|(?:zip|7z)(?:\.\d{3})?|par2)$/i.test(relativePath))) continue;
      let info;
      try {
        info = lstatSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return keep("an output file cannot be checked");
        continue; // Already absent.
      }
      if (realpathSync(path) !== join(realRoot, relative(jobRoot, path))) return keep("an output path crosses a symbolic link");
      if (info.isSymbolicLink() || !info.isFile()) return keep("an output path is not a regular file");
      // A hardlink is a second name; the only name of the imported file is never removed.
      if (info.dev === target.dev && info.ino === target.ino && info.nlink < 2) return keep("an output file is the imported file");
      files.push(path);
      verifiedOutputs.push(relativePath);
    }
    if (!files.includes(source) || !isVideoFile(source)) return keep("the imported video is not a verified output");
    await engine.remove(job.jobId, { keepFiles: false, verifiedOutputs });
    releaseEngineJob(id, job.jobId);
    delete doc.jobs[id];
    unboundReasons.delete(id);
    lastPublishedProgress.delete(id);
    forgetSpace(id);
    // Remove only folders that the removal left empty, from the file up to the job folder.
    const folders = new Set<string>();
    for (const file of files) {
      for (let dir = dirname(file); dir.startsWith(jobRoot + sep); dir = dirname(dir)) folders.add(dir);
    }
    folders.add(jobRoot);
    for (const dir of [...folders].sort((a, b) => b.length - a.length)) {
      try {
        rmdirSync(dir);
      } catch {
        // Not empty or already absent: keep it.
      }
    }
    return { cleaned: true, removedFiles: files.length };
  }, true);
}

// Older engines counted the rest of a damaged PAR2 volume as downloaded
// after discarding it. Only rewind an empty suffix on an explicit repair retry.
// Replaying any later nonempty file would append data to its saved bytes.
function repairRetryCheckpoint(resume: EngineResumeState, files: ReturnType<typeof parseNzb>["files"]): EngineResumeState {
  if (!resume.needsRepair || resume.cursor !== resume.segmentsDone ||
      resume.cursor !== files.reduce((total, file) => total + file.segments.length, 0)) return resume;
  let cursor = resume.cursor;
  const stale = new Set<string>();
  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i]!;
    if (!/\.par2$/i.test(file.fileName) || resume.files[i]?.bytesWritten !== 0) break;
    cursor -= file.segments.length;
    stale.add(`Optional file is unavailable on all configured servers: ${file.fileName}`);
    stale.add(`Optional file is damaged: ${file.fileName}`);
    stale.add(`Some recovery data is unavailable; PAR2 will use the intact packets: ${file.fileName}`);
  }
  // Every article of an empty recovery volume was missing. Older checkpoints
  // have no counter and reconstruct missing payload articles from warnings.
  const rewound = resume.segmentsDone - cursor;
  return {
    ...resume, cursor, segmentsDone: cursor,
    ...(resume.segmentsMissing !== undefined ? { segmentsMissing: Math.max(0, resume.segmentsMissing - rewound) } : {}),
    warnings: resume.warnings.filter(warning => !stale.has(warning)),
  };
}

async function retryJob(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, id } = await requireJob(payload);
  if (job.ownershipConflict) throw new DownloadClientError("blocked", job.ownershipConflict);
  if (reconfiguring) throw new DownloadClientError("blocked", "Usenet configuration is changing; try again shortly");
  if (pendingRecovery.has(id)) throw new DownloadClientError("blocked", `download ${id} ${RECOVERING_JOB}`);
  await assertKillSwitchOpen(
    invokeCtx ?? { invoke: async () => { throw new Error("plugin is not mounted"); } },
    PLUGIN_ID,
  );
  assertNntpReady();
  if (reconfiguring) throw new DownloadClientError("blocked", "Usenet configuration is changing; try again shortly");
  // Admission and publication use the same serial update as a new grab.
  const createdInEngine: Array<{ engine: NntpEngine; id: string }> = [];
  let result:
    | { job: StoredJob; addedId: string; targetEngine: NntpEngine }
    | { error: unknown };
  try {
    result = await updateResume(async (doc) => {
      if (reconfiguring) {
        throw new DownloadClientError("blocked", "Usenet configuration is changing; try again shortly");
      }
      const current = doc.jobs[id];
      if (!current) throw new DownloadClientError("unknown_download", `unknown download ${id}`);
      if (current.ownershipConflict) throw new DownloadClientError("blocked", current.ownershipConflict);
      if (pendingRecovery.has(id)) throw new DownloadClientError("blocked", `download ${id} ${RECOVERING_JOB}`);
      if (current.jobId !== job.jobId) {
        throw new DownloadClientError("blocked", "The download changed. Refresh the queue before retrying.");
      }
      const targetEngine = engine;
      const previous = boundEngineJob(id, current);
      try {
        assertPerJobRoot(current.downloadPath);
        assertSafeNzbSource(current.nzbPath);
        assertContained(current.downloadPath);
        const { files } = parseNzb(readFileSync(current.nzbPath, "utf8"));
        // The worker checks free space for the stage that continues. A retry does not refuse for space.
        forgetSpace(id);
        if (previous) {
          await targetEngine.remove(current.jobId, { keepFiles: true });
          if (targetEngine === engine) releaseEngineJob(id, current.jobId);
        }
        if (reconfiguring || targetEngine !== engine || !storeGet) {
          throw new DownloadClientError("blocked", "Usenet configuration changed during retry; try again");
        }
        const added = await targetEngine.add({
          sourceKind: "nzb-path",
          sourcePath: current.nzbPath,
          downloadPath: current.downloadPath,
          ...(current.resume ? { resume: repairRetryCheckpoint(current.resume, files) } : {}),
        });
        if (reconfiguring || targetEngine !== engine || !storeGet) {
          await targetEngine.remove(added.id, { keepFiles: true }).catch(() => undefined);
          throw new DownloadClientError("blocked", "Usenet configuration changed during retry; try again");
        }
        createdInEngine.push({ engine: targetEngine, id: added.id });
        current.jobId = added.id;
        targetEngine.resume(added.id);
        current.resume = targetEngine.snapshot(added.id);
        delete current.repairBytes;
        current.failedReason = undefined;
        return { job: { ...current }, addedId: added.id, targetEngine };
      } catch (error) {
        if (reconfiguring || targetEngine !== engine || !storeGet) throw error;
        if (boundEngineJob(id, current)) throw error;
        unboundReasons.set(id, RETRY_FAILED);
        logFn?.("warn", `retry could not restore ${id}: ${String((error as Error).message ?? error)}`);
        current.jobId = "";
        delete current.stagingOwned;
        // Save the failed restore before reporting it to the caller.
        return { error };
      }
    });
  } catch (err) {
    for (const created of createdInEngine) {
      await created.engine.remove(created.id, { keepFiles: true }).catch(() => undefined);
    }
    throw err;
  }
  if ("error" in result) throw result.error;
  if (result.targetEngine === engine && storeGet) {
    bindEngineJob(id, result.addedId);
  } else {
    await result.targetEngine.remove(result.addedId, { keepFiles: true }).catch(() => undefined);
  }
  return statusOf(id, result.job);
}

function inQueueOrder(doc: ResumeDoc): Array<[string, StoredJob]> {
  return Object.entries(doc.jobs).sort(([idA, a], [idB, b]) =>
    byQueuePosition({ id: idA, position: a.queuePosition }, { id: idB, position: b.queuePosition }));
}

/** Which downloads hold a slot and which ones wait for one. */
function queueEntries(doc: ResumeDoc): QueueEntry[] {
  return Object.entries(doc.jobs).map(([id, job]) => {
    const { state, receivedBytes } = statusOf(id, job);
    const current = boundEngineJob(id, job);
    // After a restart, a download with saved bytes continues. It does not go back to the waiting ones.
    const started = state === "downloading" || runningSteps.has(id)
      || (state === "queued" && (current ? postProcessing(current) : (receivedBytes ?? 0) > 0));
    return { id, position: job.queuePosition, kind: started ? "started" : state === "queued" ? "waiting" : "other" };
  });
}

async function readQueueOrder(): Promise<QueueOrder> {
  return queueOrder(queueEntries(await loadResume()));
}

/** Save a new order of the waiting downloads. Downloads that hold a slot stay in front, so none of them stops. */
async function moveQueued(payload: Record<string, unknown>): Promise<QueueMoveResult> {
  const move = parseQueueMove(payload);
  if (!move) throw new DownloadClientError("invalid_request", "a queue move needs a download and one destination");
  try {
    return await updateResume((doc) => {
      const { positions, result } = moveInQueue(queueEntries(doc), move);
      for (const [id, position] of positions) doc.jobs[id]!.queuePosition = position;
      savingOrder = result.moved;
      return result;
    });
  } finally {
    savingOrder = false;
    scheduleDispatch();
  }
}

/** True when the engine job has all its segments and only verification, repair or extraction remains. */
function postProcessing(current: EngineJob): boolean {
  return current.segmentsDone >= current.segmentsTotal;
}

function processingCount(): number {
  let count = 0;
  for (const step of runningSteps.values()) {
    const current = step.engine === engine ? engine.get(step.engineId) : undefined;
    if (current && postProcessing(current)) count++;
  }
  return count;
}

/**
 * Choose the jobs that get a new step now, in queue order. Downloads use at
 * most maxConcurrent slots. Post-processing needs no NNTP connection, so it
 * does not hold a download slot; it has its own maxConcurrent limit. A job in
 * flight keeps its slot until its step ends.
 */
function selectSteps(doc: ResumeDoc, checkSpace: boolean): Array<[string, StoredJob]> {
  let postprocessing = processingCount();
  let downloads = runningSteps.size - postprocessing;
  const devices: DeviceCache = new Map();
  const selected: Array<[string, StoredJob]> = [];
  const ordered = inQueueOrder(doc);
  for (const [downloadId, job] of ordered) {
    if (job.failedReason || runningSteps.has(downloadId)) continue;
    const current = boundEngineJob(downloadId, job);
    if (!current || (current.state !== "queued" && current.state !== "downloading")) continue;
    const post = postProcessing(current);
    if ((post ? postprocessing : downloads) >= cfg.maxConcurrent) continue;
    // The first pass only checks eligibility. Claim space once, after the VPN check.
    if (!checkSpace) {
      const last = spaceChecks.get(downloadId);
      if (spaceWaits.has(downloadId) && last?.stage === (current.spaceWait?.stage ?? "download")
        && clock() - last.at < SPACE_RECHECK_MS) continue;
    } else if (!spaceGate(doc, downloadId, job, current, devices)) continue;
    if (post) postprocessing += 1;
    else downloads += 1;
    selected.push([downloadId, job]);
  }
  return selected;
}

/** Run one engine step for a download and save its checkpoint when the step ends. */
function startStep(downloadId: string, engineId: string, autoChain = false): Promise<void> {
  const owner = engine;
  const run = async () => {
    let thrown: string | undefined;
    try {
      await owner.advance(engineId);
    } catch (err) {
      thrown = String((err as Error).message ?? err);
    }
    // Controls can remove, retry or reconfigure the download while the step runs.
    const saved = await updateResume((doc) => {
      const stored = doc.jobs[downloadId];
      if (!stored || stored.jobId !== engineId || owner !== engine || engineOwners.get(engineId) !== downloadId) return null;
      const result = engine.get(engineId);
      if (!result) return null;
      // Most failures are engine states, not exceptions. Keep them terminal
      // when a new engine restores the byte checkpoint as queued.
      if (result.spaceWait) admittedDownloads.delete(downloadId);
      else if (thrown !== undefined || result.state === "completed" || result.state === "failed" || result.state === "paused") forgetSpace(downloadId);
      if (thrown !== undefined) stored.failedReason = thrown;
      else if (result.state === "failed") stored.failedReason = result.failureReason || "Download failed.";
      stored.resume = engine.snapshot(engineId);
      return { ...stored };
    });
    if (saved) await publishJobStatus(downloadId, saved);
  };
  const promise: Promise<void> = run()
    .catch((err) => {
      logFn?.("warn", `Usenet step for ${downloadId} did not save: ${String((err as Error).message ?? err)}`);
    })
    .finally(() => {
      if (runningSteps.get(downloadId)?.promise === promise) runningSteps.delete(downloadId);
      if (autoChain) {
        const current = owner === engine ? engine.get(engineId) : undefined;
        if (current && (current.state === "queued" || current.state === "downloading") && !current.spaceWait) {
          scheduleDispatch();
        }
      }
    });
  runningSteps.set(downloadId, { engine: owner, engineId, promise });
  return promise;
}

/**
 * Start a step for every job that has a free slot. Returns the started steps
 * without waiting for them. Fails closed on the VPN kill switch before any start.
 */
async function dispatchSteps(autoChain = false): Promise<Promise<void>[]> {
  if (reconfiguring) return [];
  const doc = await loadResume();
  if (selectSteps(doc, false).length === 0) return [];
  await assertKillSwitchOpen(
    invokeCtx ?? { invoke: async () => { throw new Error("plugin is not mounted"); } },
    PLUGIN_ID,
  );
  assertNntpReady();
  // A control may have reordered or removed jobs during the VPN check.
  const current = await loadResume();
  if (reconfiguring || savingOrder) return [];
  return selectSteps(current, true).map(([downloadId, job]) => startStep(downloadId, job.jobId, autoChain));
}

/** Start the steps that have a free slot, wait for those steps, and report all downloads. */
async function advanceAll(): Promise<{ downloads: DownloadStatus[] }> {
  await Promise.all(await dispatchSteps(false));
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
  if (!storeGet) return null;
  const hit = await storeGet(DOWNLOAD_SETTINGS_KEY);
  if (!hit || hit.doc === null || hit.doc === undefined) return null;
  try {
    return parseDownloadSettings(hit.doc);
  } catch (err) {
    logFn?.("warn", `saved download settings ignored: ${String((err as Error).message ?? err)}`);
    return null;
  }
}

let settingsUpdates: Promise<unknown> = Promise.resolve();

function sameSettings(a: DownloadSettings, b: DownloadSettings): boolean {
  return a.maxConcurrent === b.maxConcurrent && a.minFreeBytes === b.minFreeBytes && a.maxJobBytes === b.maxJobBytes;
}

/**
 * Save first, then apply. Running steps keep going; the next dispatch uses the
 * new limits. With `expected`, the write happens only when the effective
 * settings still equal it, so a second admin cannot silently overwrite a change.
 */
function setDownloadSettings(
  payload: Record<string, unknown>,
): Promise<DownloadSettings | { stale: true; current: DownloadSettings }> {
  const update = settingsUpdates.then(async () => {
    const { expected, ...values } = payload;
    const next = parseDownloadSettings(values);
    const previous = expected === undefined ? undefined : parseDownloadSettings(expected);
    if (previous && !sameSettings(previous, downloadSettings())) return { stale: true as const, current: downloadSettings() };
    if (!storePut) throw new DownloadClientError("blocked", "plugin is not mounted");
    await storePut(DOWNLOAD_SETTINGS_KEY, next);
    if (next.minFreeBytes !== cfg.minFreeBytes) {
      // Check the new reserve before the next pass. Keep counting bytes
      // for in-flight passes and stages while they can still write.
      spaceChecks.clear();
      for (const [id, bytes] of admittedDownloads) {
        if (bytes === null && !runningSteps.has(id)) admittedDownloads.delete(id);
      }
    }
    cfg = { ...cfg, ...next };
    engine.endPasses?.();
    return downloadSettings();
  });
  settingsUpdates = update.catch(() => undefined);
  return update;
}

function providerSpeedLimits(): { providers: ProviderSpeedLimit[] } {
  return { providers: cfg.servers.map(({ id, name }) => ({ id, name, bytesPerSecond: speedLimits.get(id) ?? 0 })) };
}

async function loadPersistedSpeedLimits(): Promise<Map<string, number>> {
  const saved = (await storeGet?.(SPEED_LIMITS_KEY))?.doc as { limits?: Record<string, unknown> } | null | undefined;
  try {
    return new Map(Object.entries(saved?.limits ?? {}).map(([id, value]) => [id, validateSpeedLimit(value)]));
  } catch (err) {
    logFn?.("warn", `saved speed limits ignored: ${String((err as Error).message ?? err)}`);
    return new Map();
  }
}

/** Remove stored speed limits for any server no longer in `servers`. */
async function pruneRemovedSpeedLimits(servers: readonly UsenetServerConfig[]): Promise<void> {
  const activeIds = new Set(servers.map((server) => server.id));
  const next = new Map([...speedLimits].filter(([id]) => activeIds.has(id)));
  if (next.size === speedLimits.size) return;
  if (storePut) {
    await storePut(SPEED_LIMITS_KEY, { limits: Object.fromEntries(next) });
  }
  applySpeedLimits(next);
}

/** Save first, then apply. Open connections use the new limit at once. */
function setSpeedLimit(payload: Record<string, unknown>): Promise<ReturnType<typeof providerSpeedLimits>> {
  const update = settingsUpdates.then(async () => {
    const bytesPerSecond = validateSpeedLimit(payload.bytesPerSecond);
    const server = cfg.servers.find(({ id }) => id === payload.id);
    if (!server) throw new DownloadClientError("invalid_request", "unknown Usenet server");
    if (!storePut) throw new DownloadClientError("blocked", "plugin is not mounted");
    // Drops the limits of servers that were removed.
    const next = new Map([...speedLimits].filter(([id]) => cfg.servers.some((saved) => saved.id === id)));
    if (bytesPerSecond > 0) next.set(server.id, bytesPerSecond);
    else next.delete(server.id);
    await storePut(SPEED_LIMITS_KEY, { limits: Object.fromEntries(next) });
    applySpeedLimits(next);
    return providerSpeedLimits();
  });
  settingsUpdates = update.catch(() => undefined);
  return update;
}

// ---- Engine capability operations ------------------------------------------------------

async function verifyCrc(payload: Record<string, unknown>): Promise<{
  downloadId: string;
  warnings: readonly string[];
}> {
  const { job, id, current: t } = await requireBoundJob(payload);
  await emitFn?.(
    EventTypes.DownloadProgress,
    { downloadId: id, itemKey: job.itemKey, crcWarnings: t.warnings },
    jobEventOptions(job),
  );
  return { downloadId: id, warnings: t.warnings };
}

async function repairJob(payload: Record<string, unknown>): Promise<{
  downloadId: string;
  repaired: boolean;
  recoveredFiles: readonly string[];
  missingBlocks: number;
}> {
  const { job, id } = await requireBoundJob(payload);
  const result = await engine.repair(job.jobId);
  return { downloadId: id, repaired: result.repaired, recoveredFiles: result.recoveredFiles, missingBlocks: result.missingBlocks };
}

async function unpackJob(payload: Record<string, unknown>): Promise<{
  downloadId: string;
  unpacked: boolean;
  files: readonly string[];
}> {
  const { job, id } = await requireBoundJob(payload);
  const result = await engine.unpack(job.jobId);
  return { downloadId: id, unpacked: result.unpacked, files: result.files };
}

async function setQueuePosition(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, id } = await requireJob(payload);
  const pos = Number(payload.queuePosition ?? 0);
  if (!(pos >= 1)) throw new DownloadClientError("invalid_request", "queuePosition must be >= 1");
  const updated = await updateResume((doc) => {
    // Change only the queue position. A whole-record write could restore a stale engine id.
    if (doc.jobs[id]) {
      doc.jobs[id]!.queuePosition = pos;
      return { ...doc.jobs[id]! };
    }
    return { ...job, queuePosition: pos };
  });
  return statusOf(id, updated);
}

/**
 * Restart recovery: reload persisted jobs into the new engine without blocking
 * control RPCs when slow or spun-down storage takes longer than the supervisor
 * timeout. The first step runs purely in memory (conflict detection + pending queue);
 * the second step restores each job with non-blocking async I/O outside the resume lock.
 */
async function prepareRecovery(generation: number, targetEngine: NntpEngine): Promise<string[]> {
  let candidates: string[];
  try {
    candidates = await updateResume((doc) => {
      if (generation !== recoveryGeneration || targetEngine !== engine) return [];
      // Builds before this check kept stale engine ids after a failed restore.
      // Two records with one id can hold each other's checkpoints, and the
      // persisted data cannot show which record is correct. Restore neither.
      const holders = new Map<string, string[]>();
      for (const [downloadId, job] of Object.entries(doc.jobs)) {
        if (!job.jobId || job.ownershipConflict || boundEngineJob(downloadId, job)) continue;
        holders.set(job.jobId, [...(holders.get(job.jobId) ?? []), downloadId]);
      }
      for (const [engineId, downloadIds] of holders) {
        if (downloadIds.length < 2) continue;
        for (const downloadId of downloadIds) {
          const others = downloadIds.filter((other) => other !== downloadId).join(", ");
          delete doc.jobs[downloadId]!.stagingOwned;
          doc.jobs[downloadId]!.ownershipConflict =
            `Saved progress is ambiguous: download ${others} also claims engine job ${engineId}. ` +
            "Tantalar did not restore it. Remove this download and search again.";
          logFn?.("warn", `restore refused for ${downloadId}: engine job ${engineId} is also claimed by ${others}`);
        }
      }
      const list: string[] = [];
      for (const [downloadId, job] of inQueueOrder(doc)) {
        if (job.ownershipConflict) continue;
        if (boundEngineJob(downloadId, job)) continue;
        // Drop stale previous-process engine ids before releasing the lock so a
        // new add + crash during background recovery cannot look like a conflict.
        job.jobId = "";
        list.push(downloadId);
      }
      return list;
    });
  } catch (err) {
    if (generation === recoveryGeneration && targetEngine === engine) {
      pendingRecovery.clear();
      unboundReasons.clear();
      for (const [downloadId, job] of Object.entries(cachedResume?.jobs ?? {})) {
        if (!job.ownershipConflict && !boundEngineJob(downloadId, job)) {
          unboundReasons.set(downloadId, RESTORE_FAILED);
        }
      }
      logFn?.("warn", `restart recovery preparation failed: ${String((err as Error).message ?? err)}`);
    }
    return [];
  }
  if (generation !== recoveryGeneration || targetEngine !== engine) return [];
  unboundReasons.clear();
  admittedDownloads.clear();
  spaceChecks.clear();
  spaceWaits.clear();
  waitShownSince.clear();
  pendingRecovery.clear();
  for (const id of candidates) pendingRecovery.add(id);
  return candidates;
}

async function restoreCandidates(
  generation: number,
  targetEngine: NntpEngine,
  candidates: readonly string[],
): Promise<number> {
  let recovered = 0;
  for (const downloadId of candidates) {
    if (generation !== recoveryGeneration || targetEngine !== engine || !storeGet) return recovered;
    if (!pendingRecovery.has(downloadId)) continue;
    let latestDoc: ResumeDoc;
    try {
      latestDoc = await loadResume();
    } catch (err) {
      if (generation !== recoveryGeneration || targetEngine !== engine) return recovered;
      logFn?.("warn", `restore could not read resume state: ${String((err as Error).message ?? err)}`);
      return recovered;
    }
    if (generation !== recoveryGeneration || targetEngine !== engine) return recovered;
    const latestJob = latestDoc.jobs[downloadId];
    if (!latestJob || latestJob.ownershipConflict || !pendingRecovery.has(downloadId)) {
      pendingRecovery.delete(downloadId);
      continue;
    }
    if (boundEngineJob(downloadId, latestJob)) {
      pendingRecovery.delete(downloadId);
      recovered += 1;
      try {
        await emitFn?.(EventTypes.DownloadProgress, {
          downloadId,
          itemKey: latestJob.itemKey,
          recovered: true,
        }, jobEventOptions(latestJob));
      } catch (err) {
        logFn?.("warn", `restore event for ${downloadId} not sent: ${String((err as Error).message ?? err)}`);
      }
      continue;
    }
    const downloadPath = latestJob.downloadPath || join(cfg.downloadRoots[0] ?? "", downloadId);
    const controller = new AbortController();
    recoveryAbortControllers.set(downloadId, controller);
    let added: { id: string; totalBytes: number; segmentsTotal: number };
    try {
      await assertPerJobRootAsync(downloadPath);
      await assertSafeNzbSourceAsync(latestJob.nzbPath);
      if (controller.signal.aborted || generation !== recoveryGeneration || targetEngine !== engine || !pendingRecovery.has(downloadId)) {
        continue;
      }
      added = await targetEngine.add(
        {
          sourceKind: "nzb-path",
          sourcePath: latestJob.nzbPath,
          downloadPath,
          ...(latestJob.resume ? { resume: latestJob.resume } : {}),
        },
        controller.signal,
      );
    } catch (err) {
      if (controller.signal.aborted || generation !== recoveryGeneration || targetEngine !== engine || !pendingRecovery.has(downloadId)) {
        continue;
      }
      const message = String((err as Error).message ?? err);
      try {
        await updateResume((doc) => {
          if (generation !== recoveryGeneration || targetEngine !== engine) return;
          const current = doc.jobs[downloadId];
          if (!current || current.ownershipConflict || boundEngineJob(downloadId, current) || !pendingRecovery.has(downloadId)) {
            return;
          }
          current.jobId = "";
          delete current.stagingOwned;
        });
      } catch (saveErr) {
        logFn?.("warn", `restore failure state for ${downloadId} did not save: ${String((saveErr as Error).message ?? saveErr)}`);
      }
      if (generation === recoveryGeneration && targetEngine === engine && pendingRecovery.has(downloadId)) {
        pendingRecovery.delete(downloadId);
        unboundReasons.set(downloadId, RESTORE_FAILED);
        logFn?.("warn", `restore skipped ${latestJob.itemKey}: ${message}`);
      }
      continue;
    } finally {
      if (recoveryAbortControllers.get(downloadId) === controller) {
        recoveryAbortControllers.delete(downloadId);
      }
    }

    if (generation !== recoveryGeneration || targetEngine !== engine) {
      await targetEngine.remove(added.id, { keepFiles: true }).catch(() => undefined);
      return recovered;
    }

    let committed: StoredJob | null = null;
    try {
      committed = await updateResume((doc) => {
        if (generation !== recoveryGeneration || targetEngine !== engine) return null;
        const current = doc.jobs[downloadId];
        if (!current || current.ownershipConflict || boundEngineJob(downloadId, current) || !pendingRecovery.has(downloadId)) {
          return null;
        }
        current.downloadPath = downloadPath;
        current.jobId = added.id;
        current.resume = targetEngine.snapshot(added.id);
        return { ...current };
      });
    } catch (err) {
      await targetEngine.remove(added.id, { keepFiles: true }).catch(() => undefined);
      if (generation === recoveryGeneration && targetEngine === engine && pendingRecovery.has(downloadId)) {
        pendingRecovery.delete(downloadId);
        unboundReasons.set(downloadId, RESTORE_FAILED);
        logFn?.("warn", `restore skipped ${latestJob.itemKey}: ${String((err as Error).message ?? err)}`);
      }
      continue;
    }

    if (!committed || generation !== recoveryGeneration || targetEngine !== engine) {
      await targetEngine.remove(added.id, { keepFiles: true }).catch(() => undefined);
      continue;
    }
    bindEngineJob(downloadId, added.id);
    pendingRecovery.delete(downloadId);
    recovered += 1;
    try {
      await emitFn?.(EventTypes.DownloadProgress, {
        downloadId,
        itemKey: committed.itemKey,
        recovered: true,
      }, jobEventOptions(committed));
    } catch (err) {
      // The restore succeeded; an unavailable event bus must not undo it.
      logFn?.("warn", `restore event for ${downloadId} not sent: ${String((err as Error).message ?? err)}`);
    }
  }
  return recovered;
}

async function startRecovery(graceMs: number): Promise<{ completed: boolean; recovered: number; pending: number }> {
  const generation = recoveryGeneration;
  const targetEngine = engine;
  const candidates = await prepareRecovery(generation, targetEngine);
  if (candidates.length === 0) return { completed: true, recovered: 0, pending: 0 };

  let continuedInBackground = false;
  const run = restoreCandidates(generation, targetEngine, candidates).then(
    (count) => {
      if (continuedInBackground && generation === recoveryGeneration && targetEngine === engine) {
        logFn?.("info", `usenet-native background recovery finished (recovered ${count} jobs)`);
      }
      return count;
    },
    (err) => {
      if (generation === recoveryGeneration && targetEngine === engine) {
        logFn?.("warn", `usenet-native background recovery failed: ${String((err as Error).message ?? err)}`);
      }
      return 0;
    },
  );
  const tracked = run.then(() => undefined);
  activeRecoveries.add(tracked);
  void tracked.finally(() => activeRecoveries.delete(tracked));

  if (graceMs <= 0) {
    continuedInBackground = true;
    return { completed: false, recovered: 0, pending: pendingRecovery.size };
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const outcome = await Promise.race([
    run.then((recovered) => ({ completed: true as const, recovered })),
    new Promise<{ completed: false }>((resolveTimer) => {
      timer = setTimeout(() => resolveTimer({ completed: false }), graceMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome.completed) {
    return { completed: true, recovered: outcome.recovered, pending: pendingRecovery.size };
  }
  continuedInBackground = true;
  return { completed: false, recovered: 0, pending: pendingRecovery.size };
}

async function loadPersistedServers(): Promise<UsenetServerConfig[] | null> {
  if (!storeGet) return null;
  const hit = await storeGet(CONFIG_KEY);
  if (!hit || !hit.doc || typeof hit.doc !== "object") return null;
  return parseServerList((hit.doc as Record<string, unknown>).servers);
}

function configurationStatus(): {
  ready: boolean;
  servers: RedactedUsenetServerConfig[];
  downloadRoots: string[];
  limitations: { starttls: false; par2: boolean; archives: boolean };
} {
  const servers = serverPriorities();
  return {
    ready:
      cfg.downloadRoots.length > 0 &&
      servers.some((server) => server.tls === "implicit" && server.hasPassword),
    servers,
    downloadRoots: [...cfg.downloadRoots],
    limitations: { starttls: false, par2: Boolean(postprocessTools.par2), archives: Boolean(postprocessTools.archive) },
  };
}

async function testServer(payload: Record<string, unknown>): Promise<{
  ok: true;
  server: RedactedUsenetServerConfig;
}> {
  const raw = (payload.server ?? payload) as Record<string, unknown>;
  const existing = cfg.servers.find((server) => server.id === raw.id);
  const server = parseServerConfig(existing && raw.passwordEnv === undefined && raw.passwordRef === undefined
    ? { ...raw, ...(existing.passwordEnv ? { passwordEnv: existing.passwordEnv } : { passwordRef: existing.passwordRef }) }
    : raw);
  // The API gives a temporary reference for a typed password. Resolve it apart from the active cache.
  const passwords = await resolvePasswords([server]);
  await assertKillSwitchOpen(
    invokeCtx ?? { invoke: async () => { throw new Error("plugin is not mounted"); } },
    PLUGIN_ID,
  );
  const transport = new TlsNntpTransport(materializeServer(server, passwords));
  try {
    await transport.connect();
  } finally {
    await transport.close();
  }
  return {
    ok: true,
    server: redactServer(server, passwords),
  };
}

/** Set while configureServers runs. A second save at the same time is refused. */
let savingServers = false;

const BUSY_EDIT = "Usenet servers in use cannot be changed or removed while downloads, repairs or extractions run. "
  + "You can only add a server now. To change or remove a server, wait for the active downloads to finish or pause them, then save again.";

function sameServer(a: UsenetServerConfig, b: UsenetServerConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function configureServers(payload: Record<string, unknown>): Promise<ReturnType<typeof configurationStatus>> {
  if (Object.hasOwn(payload, "password")) {
    throw new DownloadClientError("invalid_request", "inline Usenet passwords are forbidden; use passwordEnv");
  }
  if (savingServers || reconfiguring) {
    throw new DownloadClientError("blocked", "Another Usenet server save is in progress. Try again when it finishes.");
  }
  savingServers = true;
  try {
    return await saveServers(payload);
  } finally {
    savingServers = false;
  }
}

async function saveServers(payload: Record<string, unknown>): Promise<ReturnType<typeof configurationStatus>> {
  const rawServers = Array.isArray(payload.servers)
    ? payload.servers.map((value) => {
        if (!value || typeof value !== "object") return value;
        const raw = value as Record<string, unknown>;
        const existing = cfg.servers.find((server) => server.id === raw.id);
        return existing && raw.passwordEnv === undefined && raw.passwordRef === undefined
          ? { ...raw, ...(existing.passwordEnv ? { passwordEnv: existing.passwordEnv } : { passwordRef: existing.passwordRef }) }
          : raw;
      })
    : payload.servers;
  const servers = parseServerList(rawServers);
  const passwords = await resolvePasswords(servers);

  // Only additions: every saved server stays with the same settings and password.
  const kept = (server: UsenetServerConfig) => {
    const current = cfg.servers.find((saved) => saved.id === server.id);
    return current !== undefined && sameServer(current, server) && serverPassword(current) === serverPassword(server, passwords);
  };
  const additive = cfg.servers.every((saved) => servers.some((server) => server.id === saved.id))
    && servers.every((server) => kept(server) || !cfg.servers.some((saved) => saved.id === server.id));
  const pool = enginePools.get(engine);
  if (runningSteps.size > 0 && additive && pool && engine.addServers) {
    // A job runs: keep its engine, checkpoint and repair. New transports
    // serve the next article batches and new downloads. With no job running,
    // the engine is replaced below, which also restores failed records.
    const added = new Map<string, NntpPoolEntry>();
    const next = servers.filter((server) => kept(server) ? pool.has(server.id) : usableServer(server, passwords)).map((server) => {
      const entry = pool.get(server.id) ?? poolEntry(server, passwords);
      if (!pool.has(server.id)) added.set(server.id, entry);
      return entry;
    });
    try {
      await storePut?.(CONFIG_KEY, { servers });
    } catch (err) {
      // Nothing changed: the configuration, passwords and engine stay as before.
      await Promise.allSettled([...added.values()].map((entry) => entry.transport.close()));
      throw err;
    }
    cfg = { ...cfg, servers };
    usePasswords(passwords);
    engine.addServers(next);
    for (const [id, entry] of added) pool.set(id, entry);
    return configurationStatus();
  }

  if (runningSteps.size > 0) throw new DownloadClientError("blocked", BUSY_EDIT);
  // No step starts while the engine is replaced.
  reconfiguring = true;
  try {
    // Validate every transport before persisting a configuration that must load on restart.
    const replacement = createEngine(servers, passwords);
    try {
      await storePut?.(CONFIG_KEY, { servers });
    } catch (err) {
      await replacement.close();
      throw err;
    }
    await engine.close();
    cfg = { ...cfg, servers };
    usePasswords(passwords);
    await pruneRemovedSpeedLimits(servers).catch((err) => {
      logFn?.("warn", `could not prune removed server speed limits: ${String((err as Error).message ?? err)}`);
    });
    replaceEngine(replacement);
    await startRecovery(mountRecoveryGraceMs);
    return configurationStatus();
  } finally {
    reconfiguring = false;
  }
}

const plugin: PluginDefinition = definePlugin({
  manifest: validateManifest({
    id: PLUGIN_ID,
    version: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    provides: [CLIENT_CAPABILITY, ENGINE_CAPABILITY],
    requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log", VPN_BINDING_CAP, "dev.tantalar.capability.secret.resolve"],
    subscriptions: [],
    entry: { command: "node dist/plugin.js" },
  }),
  reportsReleaseRequests: true,

  async mount(ctx: PluginContext) {
    const myMount = ++mountGeneration;
    emitFn = (type, payload, opts) => ctx.emit(type, payload, opts);
    logFn = (level, message) => ctx.log(level, message);
    invokeCtx = ctx;
    storeGet = (key) => ctx.storage.get(key);
    storePut = (key, doc) => ctx.storage.put(key, doc);
    cachedResume = null;
    cfg = loadConfig();
    const persistedServers = await loadPersistedServers();
    if (myMount !== mountGeneration) return;
    if (persistedServers) cfg = { ...cfg, servers: persistedServers };
    const persistedSettings = await loadPersistedDownloadSettings();
    if (myMount !== mountGeneration) return;
    if (persistedSettings) cfg = { ...cfg, ...persistedSettings };
    const persistedLimits = await loadPersistedSpeedLimits();
    if (myMount !== mountGeneration) return;
    applySpeedLimits(persistedLimits);
    const passwords = await resolvePasswords(cfg.servers);
    if (myMount !== mountGeneration) return;
    usePasswords(passwords);
    await engine.close();
    if (myMount !== mountGeneration) return;
    replaceEngine(createEngine(cfg.servers));
    const recovery = await startRecovery(mountRecoveryGraceMs);
    if (myMount !== mountGeneration) return;
    workerTimer = setInterval(() => {
      void dispatchSteps(true).catch((err) => {
        logFn?.("warn", `Usenet worker paused: ${String((err as Error).message ?? err)}`);
      });
    }, WORKER_INTERVAL_MS);
    workerTimer.unref();
    if (recovery.completed) {
      ctx.log("info", `usenet-native mounted (recovered ${recovery.recovered} jobs)`);
    } else {
      ctx.log("info", `usenet-native mounted (continuing recovery of ${recovery.pending} jobs in background)`);
    }
  },

  async unmount(ctx: PluginContext) {
    mountGeneration += 1;
    recoveryGeneration += 1;
    abortAllRecoveries();
    pendingRecovery.clear();
    if (workerTimer) clearInterval(workerTimer);
    workerTimer = null;
    if (immediateHandle) clearImmediate(immediateHandle);
    immediateHandle = null;
    dispatchScheduled = false;
    lastPublishedProgress.clear();
    await engine.close();
    await Promise.allSettled([...runningSteps.values()].map((step) => step.promise));
    if (activeRecoveries.size > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled([...activeRecoveries]),
        new Promise<void>((resolveTimer) => {
          timer = setTimeout(resolveTimer, UNMOUNT_RECOVERY_WAIT_MS);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    runningSteps.clear();
    engineOwners.clear();
    unboundReasons.clear();
    admittedDownloads.clear();
    spaceChecks.clear();
    spaceWaits.clear();
    waitShownSince.clear();
    emitFn = null;
    logFn = null;
    invokeCtx = null;
    resolvedPasswords.clear();
    cachedResume = null;
    storeGet = null;
    storePut = null;
    ctx.log("info", "usenet-native unmounted");
  },

  handlers: {
    [CLIENT_CAPABILITY]: async (operation: string, payload: Record<string, unknown>) => {
      switch (operation) {
        case "add":
          return addJob(payload as Record<string, unknown>);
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
        case "cleanup-imported":
          return cleanupImported(payload);
        case "advance":
          return advanceAll();
        case "transfer-usage":
          return transferMeter.report();
        case "download-settings":
          return downloadSettings();
        case "set-download-settings":
          return setDownloadSettings(payload);
        case "speed-limits":
          return providerSpeedLimits();
        case "set-speed-limit":
          return setSpeedLimit(payload);
        case "conformance-probe":
          return { ok: true };
        default:
          throw new DownloadClientError("invalid_request", `unknown operation ${operation}`);
      }
    },

    [ENGINE_CAPABILITY]: async (operation: string, payload: Record<string, unknown>) => {
      switch (operation) {
        case "verify-crc":
          return verifyCrc(payload);
        case "repair":
          return repairJob(payload);
        case "unpack":
          return unpackJob(payload);
        case "queue-position":
          return setQueuePosition(payload);
        case "queue-order":
          return readQueueOrder();
        case "queue-move":
          return moveQueued(payload);
        case "configuration-status":
          return configurationStatus();
        case "test-server":
          return testServer(payload);
        case "configure":
          return configureServers(payload);
        default:
          throw new DownloadClientError("invalid_request", `unknown operation ${operation}`);
      }
    },
  },
});

export default plugin;

// Unit tests import the fail-closed gate from this module. Do not attach the
// plugin control protocol to their process stdin. The supervisor always sets
// TANTALAR_PLUGIN_ID for the real child process.
if (process.env["TANTALAR_PLUGIN_ID"] === PLUGIN_ID) runPlugin(plugin);
