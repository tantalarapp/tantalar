/**
 * Plugin supervisor (ADR-0005, ADR-0004, ADR-0006).
 * Spawns plugin processes, performs handshake, health checks on an interval,
 * applies restart policy (exponential backoff, max-restart window), and owns
 * reversible mount/unmount. Transport: gRPC-equivalent control framing over
 * stdio pipes (same message contract as the .proto service); a
 * Unix-socket/loopback-TCP gRPC transport is not implemented.
 * Crash isolation is identical: the plugin is a separate process.
 *
 * Lifecycle states: registered → starting → healthy → degraded → restarting →
 * stopped → failed → unmounted.
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { validateManifest, CapabilityNames, EventTypes, type PluginManifest } from "@tantalar/contracts";
import type { EventBus } from "./events.js";
import type { ServiceContainer, CapabilityProvider } from "./container.js";
import type { Scheduler } from "./scheduler.js";

// Runtime settings only. Never inherit NODE_OPTIONS (code injection), HOME
// (credential discovery), or arbitrary server/application variables.
// Kernel sends TANTALAR_FFMPEG_COMMAND through serving's configure capability.
const PLUGIN_HOST_ENV = [
  "PATH", // Node, ffmpeg, archive tools, and VPN ip/setpriv executable lookup.
  "SystemRoot", "WINDIR", "PATHEXT", // Windows runtime and executable lookup.
  "LANG", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME", // Locale.
  "TZ", // Preserve host time zone.
  "TMPDIR", "TMP", "TEMP", // Node and external-tool temporary files.
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", // Operator TLS trust roots.
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", // Network routing.
  "NODE_USE_ENV_PROXY", // Node's opt-in environment proxy support.
] as const;

function pluginHostEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PLUGIN_HOST_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export type PluginState =
  | "registered"
  | "starting"
  | "healthy"
  | "degraded"
  | "restarting"
  | "stopped"
  | "failed"
  | "unmounted";

export interface RestartPolicy {
  initialBackoffMs: number;
  maxBackoffMs: number;
  backoffMultiplier: number;
  windowMs: number;
  maxRestartsInWindow: number;
}

/** A health check gets no answer after this long. */
export const HEALTH_CHECK_TIMEOUT_MS = 2000;

/**
 * Why a plugin is degraded. Only fixed codes, counts and times: never a raw
 * error, so the admin API can show it without leaking plugin internals.
 */
export interface PluginHealthIssue {
  /** no-reply: a health check timed out. not-reachable: the control pipe refused the check. */
  reason: "no-reply" | "not-reachable";
  /** When the first check of the current run of missed checks failed (ISO). */
  since: string;
  /** Checks missed in a row. */
  missedChecks: number;
  timeoutMs: number;
  intervalMs: number;
}

export interface PluginRuntime {
  readonly manifest: PluginManifest;
  state: PluginState;
  restartCount: number;
  /** Present only while the state is degraded. */
  healthIssue?: PluginHealthIssue;
}

export type ImportPhase = "hashing" | "copying" | "verifying" | "recycling";

export interface ImportProgress {
  phase: ImportPhase;
  bytes: number;
  totalBytes: number;
  bytesPerSecond: number;
}

const IMPORTER_CAPABILITY = "dev.tantalar.capability.importer";
/** Importer calls that hash or copy whole files, or that wait for several sleeping disks. */
const LONG_IMPORTER_OPERATIONS = ["import", "review-import", "register-existing", "recycle-file", "recycle-preview", "recycle-cleanup"];
/** An importer call fails after this long without real progress. */
export const IMPORT_IDLE_TIMEOUT_MS = 30 * 60_000;
/** After this long without a new progress frame, report 0 B/s instead of holding a stale ETA for 30 minutes. */
export const IMPORT_PROGRESS_STALE_MS = 60_000;
const IMPORT_PHASES: readonly ImportPhase[] = ["hashing", "copying", "verifying", "recycling"];

/**
 * One importer request that the plugin is still running. A call with a queue
 * job id stays tracked after its callers time out, until the plugin replies
 * or its process exits, so that a retry for the job cannot start overlapping
 * work. At most one such call exists for each job id. A call without a job id
 * is released when its caller times out, as other requests are.
 */
interface ImportCall {
  readonly plugin: RunningPlugin;
  readonly proc: ChildProcess;
  readonly requestId: string;
  readonly jobId: string | undefined;
  readonly signature: string;
  readonly done: Promise<{ result: unknown } | { error: Error }>;
  /** Stop tracking: the plugin replied, its process exited, or nothing can join it. */
  readonly retire: (outcome: { result: unknown } | { error: Error }) => void;
  /** Monotonic time (performance.now) of the last accepted progress frame. */
  lastProgressAt: number;
  progress?: {
    phase: ImportPhase;
    bytes: number;
    totalBytes: number;
    phaseStartedAt: number;
    phaseStartBytes: number;
    updatedAt: number;
  };
}

interface RunningPlugin extends PluginRuntime {
  /** Trusted loader provenance, retained across restarts and reconfiguration. */
  manifestPath?: string;
  /** Original mount config, reused across restarts. */
  config: Record<string, unknown>;
  proc: ChildProcess | null;
  unregisterFns: Array<() => void>;
  pending: Map<string, (v: unknown) => void>;
  /** Long importer calls by request id; memory only, never persisted. */
  importCalls: Map<string, ImportCall>;
  seq: number;
  /** The `revision` answer of each capability. The plugin says when one changes. */
  revisions: Map<string, unknown>;
  /** The plugin says at the start that it reports each request for a release file. */
  reportsReleaseRequests: boolean;
  restartTimestamps: number[];
  backoffMs: number;
  restartTimer: NodeJS.Timeout | null;
  healthy: boolean;
  /** Why the last health checks failed; cleared when a check answers. */
  healthIssue?: PluginHealthIssue;
  /** Health checks started, and the newest one whose result was applied. */
  healthChecksSent?: number;
  healthChecksApplied?: number;
  unmountedIntentionally: boolean;
  candidate?: boolean;
}

export interface ResolvedPluginEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export interface SupervisorLog {
  debug?(fields: object, message: string): void;
  info?(fields: object, message: string): void;
  warn?(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

export interface SupervisorOptions {
  bus: EventBus;
  container: ServiceContainer;
  scheduler: Scheduler;
  restartPolicy: RestartPolicy;
  /** Resolve the executable for a manifest entry command. */
  resolveEntry: (manifest: PluginManifest, manifestPath?: string) => ResolvedPluginEntry;
  /** Trusted host preparation runs before every spawn, including crash recovery. */
  prepareEntry?: (manifest: PluginManifest, entry: ResolvedPluginEntry, context: { config: Record<string, unknown>; manifestPath?: string }) => Promise<ResolvedPluginEntry>;
  healthIntervalMs?: number;
  /** Receives supervisor errors, forwarded plugin `ctx.log` messages and plugin stderr lines. */
  log?: SupervisorLog;
  /**
   * Durable document store backing the plugin storage
   * bridge. Optional so unit tests can mount plugins without a database;
   * production always supplies it (kernel boot wires PluginDocumentStore).
   */
  documents?: {
    get(pluginId: string, key: string): Promise<{ doc: unknown; updatedAt: string } | null>;
    put(pluginId: string, key: string, doc: unknown): Promise<void>;
    delete(pluginId: string, key: string): Promise<boolean>;
  };
}

/** An unmount or a shutdown ended the start. It is not a failure to recover from. */
class StoppedDuringStart extends Error {}

export class Supervisor {
  readonly #opts: SupervisorOptions;
  readonly #plugins = new Map<string, RunningPlugin>();
  readonly #importJobs = new Map<string, ImportCall>();
  #healthTimer: NodeJS.Timeout | null = null;
  #stopping = false;

  constructor(opts: SupervisorOptions) {
    this.#opts = opts;
  }

  list(): PluginRuntime[] {
    return [...this.#plugins.values()].map((p) => runtimeView(p));
  }

  /** Test hook: the live child process for a plugin, if any. */
  testGetProc(pluginId: string): ChildProcess | null {
    return this.#plugins.get(pluginId)?.proc ?? null;
  }

  get(pluginId: string): PluginRuntime | undefined {
    const p = this.#plugins.get(pluginId);
    if (!p) return undefined;
    return runtimeView(p);
  }

  /**
   * Operator-initiated restart: unmount then remount with
   * the original config. Mount completion is awaited so the response reports
   * the truthful post-restart state.
   */
  async restart(pluginId: string): Promise<PluginRuntime> {
    const existing = this.#plugins.get(pluginId);
    if (!existing) throw new Error(`plugin not mounted: ${pluginId}`);
    const { manifest, config, manifestPath } = existing;
    await this.unmount(pluginId);
    try { return await this.mount(manifest, config, manifestPath); }
    catch (error) {
      // Keep a failed protected client restartable without reverting its network requirement.
      if (this.#opts.prepareEntry && !this.#plugins.has(pluginId) && !(error instanceof StoppedDuringStart)) {
        existing.state = "failed";
        existing.proc = null;
        this.#plugins.set(pluginId, existing);
      }
      throw error;
    }
  }

  /** Apply new config and restore the last working process when it fails. */
  async reconfigure(pluginId: string, config: Record<string, unknown>): Promise<PluginRuntime> {
    const existing = this.#plugins.get(pluginId);
    if (!existing) throw new Error(`plugin not mounted: ${pluginId}`);
    const { manifest, config: previousConfig, manifestPath } = existing;
    await this.unmount(pluginId);
    try {
      const runtime = await this.mount(manifest, config, manifestPath);
      if (runtime.state !== "healthy") throw new Error(`plugin did not reach healthy state (${runtime.state})`);
      return runtime;
    } catch (error) {
      if (error instanceof StoppedDuringStart) throw error;
      if (this.#plugins.has(pluginId)) await this.unmount(pluginId).catch(() => undefined);
      try {
        const restored = await this.mount(manifest, previousConfig, manifestPath);
        if (restored.state !== "healthy") throw new Error(`plugin did not reach healthy state (${restored.state})`);
      } catch (rollbackError) {
        throw Object.assign(
          new Error(`configuration failed and rollback failed: ${(rollbackError as Error).message}`),
          { rolledBack: false, cause: error },
        );
      }
      throw Object.assign(new Error(`configuration failed: ${(error as Error).message}`), { rolledBack: true });
    }
  }

  /** `started` runs when the process answers, before the plugin mounts. The mount waits for it. */
  async mount(manifestInput: unknown, config: Record<string, unknown> = {}, manifestPath?: string, started?: () => Promise<void>): Promise<PluginRuntime> {
    return this.#mount(manifestInput, config, manifestPath, false, started);
  }

  /** Start a replacement while the old process and capabilities remain live. */
  async replace(manifest: PluginManifest, config: Record<string, unknown>, manifestPath: string, started?: () => Promise<void>): Promise<PluginRuntime> {
    return this.#mount(manifest, config, manifestPath, true, started);
  }

  manifestPath(pluginId: string): string | undefined { return this.#plugins.get(pluginId)?.manifestPath; }

  /** A timed-out caller may still have work running in the importer. */
  isImportRunning(jobId: string): boolean {
    return this.#importJobs.has(jobId);
  }

  /** Live progress of the importer call for a queue job, from memory only. */
  getImportProgress(jobId: string): ImportProgress | undefined {
    const progress = this.#importJobs.get(jobId)?.progress;
    if (!progress) return undefined;
    // Include time without new frames in the phase average. A timed-out
    // operation can still own the file, but has no current transfer rate.
    const now = performance.now();
    const seconds = (now - progress.phaseStartedAt) / 1000;
    return {
      phase: progress.phase,
      bytes: progress.bytes,
      totalBytes: progress.totalBytes,
      bytesPerSecond: seconds > 0 && now - progress.updatedAt < IMPORT_PROGRESS_STALE_MS
        ? Math.max(0, progress.bytes - progress.phaseStartBytes) / seconds : 0,
    };
  }

  async #mount(manifestInput: unknown, config: Record<string, unknown>, manifestPath: string | undefined, replacing: boolean, started?: () => Promise<void>): Promise<PluginRuntime> {
    const manifest = validateManifest(manifestInput);
    if (!replacing && this.#plugins.has(manifest.id)) {
      throw new Error(`plugin already mounted: ${manifest.id}`);
    }

    // Resolve required capabilities BEFORE spawning; fail hard (ADR-0006).
    this.#opts.container.assertResolvable(manifest.requires);

    const plugin: RunningPlugin = {
      manifest,
      manifestPath,
      state: "starting",
      restartCount: 0,
      config,
      proc: null,
      unregisterFns: [],
      pending: new Map(),
      importCalls: new Map(),
      seq: 0,
      revisions: new Map(),
      reportsReleaseRequests: false,
      restartTimestamps: [],
      backoffMs: this.#opts.restartPolicy.initialBackoffMs,
      restartTimer: null,
      healthy: false,
      unmountedIntentionally: false,
      candidate: replacing,
    };
    if (!replacing) this.#plugins.set(manifest.id, plugin);

    try {
      await this.#spawnAndStart(plugin, config, started);
      this.#assertWanted(plugin);
      plugin.state = "healthy";
      plugin.healthy = true;
    } catch (err) {
      // If the process crashed during startup, hand it to the crash/restart
      // policy instead of failing the mount outright: a plugin that dies at
      // boot must still be restarted (and eventually marked failed).
      if (!replacing && this.#isWanted(plugin) && (err as Error).message.includes("process exited")) {
        plugin.state = "restarting";
        await this.#handleCrash(plugin, null, "startup-exit");
        return { manifest, state: plugin.state, restartCount: plugin.restartCount };
      }
      const wanted = this.#isWanted(plugin);
      await this.#rollback(plugin);
      if (plugin.proc) {
        const proc = plugin.proc;
        plugin.proc = null;
        plugin.unmountedIntentionally = true;
        proc.kill("SIGKILL");
      }
      if (this.#plugins.get(manifest.id) === plugin) this.#plugins.delete(manifest.id);
      // An unmount during the handshake ends the process, which looks like a failed start.
      if (!wanted) this.#assertWanted(plugin);
      throw err;
    }

    if (replacing) {
      const previous = this.#plugins.get(manifest.id);
      try {
        if (!plugin.proc || plugin.proc.exitCode !== null) throw new Error("replacement exited during startup");
        if (previous) await this.unmount(manifest.id);
        // Stopping the old child can await its drain. The candidate can die
        // during that interval, before normal crash recovery owns it.
        if (!plugin.proc || plugin.proc.exitCode !== null) throw new Error("replacement exited during handover");
        this.#assertWanted(plugin);
      } catch (error) {
        await this.#rollback(plugin);
        plugin.unmountedIntentionally = true;
        plugin.proc?.kill("SIGTERM");
        if (previous && !this.#plugins.has(manifest.id)) await this.mount(previous.manifest, previous.config, previous.manifestPath);
        throw error;
      }
      plugin.candidate = false;
      this.#plugins.set(manifest.id, plugin);
    }

    // Reversible registration, in order; rolled back in reverse on failure.
    for (const cap of manifest.provides) {
      const provider = this.#makeProvider(plugin, cap);
      plugin.unregisterFns.push(this.#opts.container.register(provider));
    }

    await this.#opts.bus.publish({
      type: EventTypes.PluginMounted,
      producer: "core",
      subject: manifest.id,
      payload: { pluginId: manifest.id, version: manifest.version, provides: [...manifest.provides] },
    });
    this.#ensureHealthLoop();
    return plugin;
  }

  async unmount(pluginId: string): Promise<void> {
    const plugin = this.#plugins.get(pluginId);
    if (!plugin) throw new Error(`plugin not mounted: ${pluginId}`);
    plugin.unmountedIntentionally = true;
    if (plugin.restartTimer) clearTimeout(plugin.restartTimer);

    // Revoke capabilities/subscriptions first (reverse order), then stop.
    await this.#rollback(plugin);
    await this.#opts.scheduler.removeJobsFor(pluginId).catch(() => undefined);

    if (plugin.proc) {
      const proc = plugin.proc;
      // Give the plugin a bounded chance to run its declared `unmount` hook before SIGTERM.
      if (proc.exitCode === null && proc.signalCode === null && proc.stdin?.writable) {
        await this.#request(plugin, "unmount", {}, 2000).catch(() => undefined);
      }
      plugin.proc = null;
      if (proc.exitCode === null && proc.signalCode === null) {
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            proc.kill("SIGKILL");
            resolve();
          }, 3000);
          proc.once("exit", () => {
            clearTimeout(killTimer);
            resolve();
          });
          proc.kill("SIGTERM");
        });
      }
    }
    plugin.state = "unmounted";
    this.#plugins.delete(pluginId);

    await this.#opts.bus.publish({
      type: EventTypes.PluginUnmounted,
      producer: "core",
      subject: pluginId,
      payload: { pluginId },
    });
  }

  async stopAll(): Promise<void> {
    // Mark the whole supervisor before awaiting any unmount.
    // A process-group SIGINT can otherwise make later children look crashed
    // while an earlier child is still draining.
    this.#stopping = true;
    for (const plugin of this.#plugins.values()) {
      plugin.unmountedIntentionally = true;
      if (plugin.restartTimer) clearTimeout(plugin.restartTimer);
    }
    await Promise.allSettled([...this.#plugins.keys()].map((id) => this.unmount(id)));
    if (this.#healthTimer) clearInterval(this.#healthTimer);
    this.#healthTimer = null;
  }

  // ---- internals -----------------------------------------------------------

  /** Node stops the server on an unhandled rejection, so background work reports here. */
  #logError(plugin: RunningPlugin, error: unknown, message: string): void {
    (this.#opts.log ?? console).error({ err: error, pluginId: plugin.manifest.id }, message);
  }

  /** A crash event that cannot be saved must not stop the recovery of the plugin. */
  async #publishState(plugin: RunningPlugin, type: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.#opts.bus.publish({ type, producer: "core", subject: plugin.manifest.id, payload: { pluginId: plugin.manifest.id, ...payload } });
    } catch (error) {
      this.#logError(plugin, error, "plugin state event could not be saved");
    }
  }

  /** False after an unmount or a server shutdown: nothing may start or restart the plugin. */
  #isWanted(plugin: RunningPlugin): boolean {
    return !this.#stopping && !plugin.unmountedIntentionally;
  }

  #assertWanted(plugin: RunningPlugin): void {
    if (!this.#isWanted(plugin)) throw new StoppedDuringStart(`plugin ${plugin.manifest.id} was stopped during its start`);
  }

  async #spawnAndStart(plugin: RunningPlugin, config: Record<string, unknown>, started?: () => Promise<void>): Promise<void> {
    const resolvedEntry = this.#opts.resolveEntry(plugin.manifest, plugin.manifestPath);
    const entry = this.#opts.prepareEntry ? await this.#opts.prepareEntry(plugin.manifest, resolvedEntry, { config, manifestPath: plugin.manifestPath }) : resolvedEntry;
    // An unmount during the preparation found no process to stop.
    this.#assertWanted(plugin);
    const proc = spawn(entry.command, entry.args, {
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...pluginHostEnvironment(),
        ...entry.env,
        TANTALAR_PLUGIN_ID: plugin.manifest.id,
        TANTALAR_PLUGIN_CONFIG: JSON.stringify(config),
      },
    });
    // A program that cannot start gives an error and no exit. Without a listener, the error stops the server.
    proc.on("error", (error) => {
      this.#logError(plugin, error, "plugin process failed");
      if (proc.pid === undefined && proc.stdout) ended(null, "start-failed");
    });
    // A server without a free file handle gets a process without streams. It ended before its start.
    if (!proc.stdout) throw new Error(`handshake failed for ${plugin.manifest.id}: process exited`);
    plugin.proc = proc;

    const closeStderrReader = proc.stderr
      ? attachLineReader(proc.stderr, (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          this.#logPlugin(plugin, "warn", trimmed, "stderr");
        })
      : () => undefined;
    // A child can close its control pipe before the exit event updates state.
    // Request writes handle the failure below; keep the stream error expected.
    proc.stdin?.on("error", () => undefined);

    const closeReader = attachLineReader(proc.stdout, (line) => {
      let msg: { id?: string; op?: string; payload?: Record<string, unknown>; result?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id && plugin.pending.has(msg.id)) {
        plugin.pending.get(msg.id)!(msg.result);
        plugin.pending.delete(msg.id);
        return;
      }
      if (msg.op === "progress") {
        this.#acceptProgress(plugin, proc, msg.payload);
        return;
      }
      if (msg.op === "revision-changed") {
        plugin.revisions = new Map();
        return;
      }
      // Plugin-initiated messages (emit/log/invoke).
      this.#handlePluginMessage(plugin, msg as { op: string; payload?: Record<string, unknown> })
        .catch((error: unknown) => this.#logError(plugin, error, "plugin message failed"));
    });

    const ended = (code: number | null, signal: string | null) => {
      closeReader();
      closeStderrReader();
      plugin.revisions = new Map();
      // Fail any in-flight request immediately so mount/restart does not
      // block on a handshake timeout for an already-dead process.
      for (const [id, resolve] of [...plugin.pending]) {
        resolve({ __processExited: true, code, signal });
        plugin.pending.delete(id);
      }
      // During a start, the caller of #spawnAndStart gets the failure and owns the
      // crash policy. A second #handleCrash here would start a second process.
      if (this.#stopping || plugin.candidate || plugin.unmountedIntentionally || plugin.proc !== proc || plugin.state === "starting") {
        if (plugin.proc === proc) plugin.proc = null;
        return;
      }
      this.#handleCrash(plugin, code, signal).catch((error: unknown) => this.#logError(plugin, error, "plugin crash recovery failed"));
    };
    proc.once("exit", ended);

    // Handshake: protocol version check (ADR-0004).
    const ack = (await this.#request(plugin, "handshake", { releaseRequests: true }, 5000)) as {
      reportsReleaseRequests?: boolean;
      manifest?: unknown;
      protocolVersion?: number;
      __processExited?: boolean;
    };
    if (ack && ack.__processExited) {
      // Process died before responding; the caller drives the crash policy.
      // Surface a fast failure so mount() does not hang.
      throw new Error(`handshake failed for ${plugin.manifest.id}: process exited`);
    }
    if (!ack || ack.protocolVersion !== plugin.manifest.protocolVersion) {
      throw new Error(`handshake failed for ${plugin.manifest.id}: version mismatch`);
    }
    const remote = validateManifest(ack.manifest);
    if (remote.id !== plugin.manifest.id) {
      throw new Error(`handshake failed: manifest id mismatch ${remote.id}`);
    }
    plugin.reportsReleaseRequests = ack.reportsReleaseRequests === true;
    if (started) {
      await started();
      this.#assertWanted(plugin);
      // The process can end while the plugin waits for its turn.
      if (plugin.proc !== proc) throw new Error(`handshake failed for ${plugin.manifest.id}: process exited`);
    }
    const mounted = (await this.#request(plugin, "mount", {}, 10000)) as {
      ok?: boolean;
      error?: string;
      __processExited?: boolean;
    } | undefined;
    if (mounted?.__processExited) {
      throw new Error(`mount failed for ${plugin.manifest.id}: process exited`);
    }
    if (mounted?.error) {
      throw new Error(`mount failed for ${plugin.manifest.id}: ${mounted.error}`);
    }
    if (mounted?.ok !== true) {
      throw new Error(`mount failed for ${plugin.manifest.id}: invalid acknowledgement`);
    }
  }

  #makeProvider(plugin: RunningPlugin, capability: string): CapabilityProvider {
    return {
      pluginId: plugin.manifest.id,
      capability,
      get reportsReleaseRequests() { return plugin.reportsReleaseRequests; },
      invoke: async (operation, payload) => {
        if (plugin.state !== "healthy" && plugin.state !== "degraded") {
          throw new Error(`capability-unavailable: ${capability} (plugin ${plugin.state})`);
        }
        // A change during the call puts another map in place, so a late answer is not kept.
        const revisions = operation === "revision" ? plugin.revisions : undefined;
        if (revisions?.has(capability)) return revisions.get(capability);
        // Large-file hashing and cross-device copies stay bounded by inactivity, while health pings stay responsive.
        const long = capability === IMPORTER_CAPABILITY && LONG_IMPORTER_OPERATIONS.includes(operation);
        const timeout = capability === "dev.tantalar.capability.vpn-binding" && ["configure", "protect", "disconnect", "reconnect"].includes(operation) ? 120_000
          // The client reads the release and gives it to another program. Without its answer, nobody knows the download.
          : capability === "dev.tantalar.capability.download-client" && operation === "add" ? 60_000
          // It resolves the folder of each library, and each one can be on a sleeping disk.
          : capability === IMPORTER_CAPABILITY && operation === "configure-roots" ? 60_000 : 10_000;
        const result = (long
          ? await this.#importRequest(plugin, capability, operation, payload)
          : await this.#request(plugin, "call", { capability, operation, payload }, timeout)) as {
          value?: unknown;
          error?: string;
        };
        if (result && typeof result === "object" && "error" in result && result.error) {
          throw new Error(String(result.error));
        }
        if (revisions && (result?.value as { kept?: unknown } | null | undefined)?.kept === true) revisions.set(capability, result.value);
        return result?.value;
      },
    };
  }

  /** Forward plugin `ctx.log` entries and stderr output to the supervisor logger. */
  #logPlugin(plugin: RunningPlugin, rawLevel: string, message: string, source: "ctx.log" | "stderr"): void {
    const logger = this.#opts.log;
    if (!logger) return;
    const fields = { pluginId: plugin.manifest.id, source };
    switch (rawLevel) {
      case "debug":
        (logger.debug ?? logger.info ?? logger.warn)?.call(logger, fields, message);
        break;
      case "info":
        (logger.info ?? logger.warn)?.call(logger, fields, message);
        break;
      case "error":
        logger.error(fields, message);
        break;
      case "warn":
      default:
        (logger.warn ?? logger.error).call(logger, fields, message);
        break;
    }
  }

  async #handlePluginMessage(
    plugin: RunningPlugin,
    msg: { op: string; id?: string; payload?: Record<string, unknown> },
  ): Promise<void> {
    if (msg.op === "emit") {
      const p = msg.payload ?? {};
      let result: unknown = { ok: true };
      try {
        await this.#opts.bus.publish({
          type: String(p.type),
          producer: plugin.manifest.id,
          payload: (p.payload as Record<string, unknown>) ?? {},
          ...(p.subject !== undefined ? { subject: String(p.subject) } : {}),
          ...(p.correlationId !== undefined ? { correlationId: String(p.correlationId) } : {}),
          ...(p.causationId !== undefined ? { causationId: String(p.causationId) } : {}),
        });
      } catch (err) {
        this.#logError(plugin, err, "plugin event could not be saved");
        result = { error: (err as Error).message };
      }
      if (msg.id) {
        plugin.proc?.stdin?.write(JSON.stringify({ id: msg.id, result }) + "\n");
      }
    } else if (msg.op === "log") {
      const p = msg.payload ?? {};
      const level = typeof p.level === "string" ? p.level : "info";
      const message = typeof p.message === "string" ? p.message : String(p.message ?? "");
      if (message) this.#logPlugin(plugin, level, message, "ctx.log");
      if (msg.id) {
        plugin.proc?.stdin?.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\n");
      }
    } else if (msg.op === "storage") {
      // Durable plugin document storage. The plugin may
      // only touch documents namespaced under its OWN plugin id — the
      // namespace is derived here, never from the wire payload.
      const p = msg.payload ?? {};
      const action = String(p.action ?? "");
      const key = String(p.key ?? "");
      let result: unknown;
      try {
        const documents = this.#opts.documents;
        // Without a store nothing is saved, so a read finds nothing. A write must still fail.
        if (!documents && action !== "get") throw new Error("durable storage unavailable");
        if (!key) throw new Error("storage key required");
        switch (action) {
          case "get": {
            const hit = await documents?.get(plugin.manifest.id, key);
            result = { value: hit ?? null };
            break;
          }
          case "put":
            await documents!.put(plugin.manifest.id, key, p.doc ?? null);
            result = { value: { ok: true } };
            break;
          case "delete":
            result = { value: await documents!.delete(plugin.manifest.id, key) };
            break;
          default:
            throw new Error(`unknown storage action ${action}`);
        }
      } catch (err) {
        result = { error: (err as Error).message };
      }
      if (msg.id) {
        plugin.proc?.stdin?.write(JSON.stringify({ id: msg.id, result }) + "\n");
      }
    } else if (msg.op === "introspect") {
      // Auth introspection: routed through the core
      // capability; raw keys are processed here and never logged.
      const p = msg.payload ?? {};
      let result: unknown;
      try {
        if (!plugin.manifest.requires.includes("dev.tantalar.capability.auth.introspection")) {
          throw new Error("auth introspection capability not declared in requires");
        }
        const provider = this.#opts.container.resolve("dev.tantalar.capability.auth.introspection");
        result = { value: await provider.invoke("introspect", p) };
      } catch (err) {
        result = { error: (err as Error).message };
      }
      if (msg.id) {
        plugin.proc?.stdin?.write(JSON.stringify({ id: msg.id, result }) + "\n");
      }
    } else if (msg.op === "release-request") {
      // A download client asks an indexer for a release file now, or got its answer.
      const { operation, ...payload } = msg.payload ?? {};
      let result: unknown;
      try {
        if (!plugin.manifest.provides.includes(CapabilityNames.DownloadClient)) throw new Error("only a download client can request a release file");
        if (operation !== "begin" && operation !== "answered") throw new Error(`unknown release request operation ${String(operation)}`);
        // A server without indexer settings counts nothing.
        const [counter] = this.#opts.container.providers(CapabilityNames.ReleaseRequests);
        await counter?.invoke(operation, payload);
        result = { value: {} };
      } catch (err) {
        result = { error: (err as Error).message };
      }
      if (msg.id) {
        plugin.proc?.stdin?.write(JSON.stringify({ id: msg.id, result }) + "\n");
      }
    } else if (msg.op === "invoke") {
      // Plugin -> capability invocation. The plugin may
      // only call capabilities its manifest declared in `requires`; the
      // result (or error) is returned on the control channel under msg.id.
      const p = msg.payload ?? {};
      const capability = String(p.capability ?? "");
      let result: unknown;
      try {
        if (!plugin.manifest.requires.includes(capability)) {
          throw new Error(`capability ${capability} not declared in requires`);
        }
        if (capability === "dev.tantalar.capability.vpn-binding" && !["pre-dispatch-check", "profiles", "bindings", "tunnel-state", "status", "preflight", "conformance-probe"].includes(String(p.operation ?? ""))) {
          throw new Error("VPN configuration requires an authenticated administrator request.");
        }
        const provider = this.#opts.container.resolve(capability);
        const payload = (p.payload as Record<string, unknown>) ?? {};
        // Only the server can associate an import with a download queue job.
        if (capability === IMPORTER_CAPABILITY && LONG_IMPORTER_OPERATIONS.includes(String(p.operation ?? ""))) {
          delete payload.jobId;
        }
        const value = await provider.invoke(
          String(p.operation ?? ""),
          capability === "dev.tantalar.capability.secret.resolve"
            || capability === "dev.tantalar.capability.vpn.network-control"
            || capability.startsWith("dev.tantalar.capability.mcp.")
            ? { ...payload, requesterPluginId: plugin.manifest.id }
            : payload,
        );
        result = { value };
      } catch (err) {
        result = { error: (err as Error).message };
      }
      if (msg.id) {
        plugin.proc?.stdin?.write(JSON.stringify({ id: msg.id, result }) + "\n");
      }
    }
  }

  /** Deliver an event to every healthy plugin subscribed to its type prefix. */
  async deliverEventToPlugins(envelope: unknown): Promise<void> {
    const env = envelope as { type?: string; eventId?: string };
    if (!env || typeof env.type !== "string") return;
    for (const plugin of this.#plugins.values()) {
      if (plugin.state !== "healthy" && plugin.state !== "degraded") continue;
      const matched = plugin.manifest.subscriptions.some((prefix) =>
        env.type?.startsWith(prefix),
      );
      if (!matched) continue;
      this.#request(plugin, "subscribe-delivery", { envelope }, 10000).catch(() => undefined);
    }
  }

  async #handleCrash(plugin: RunningPlugin, code: number | null, signal: string | null): Promise<void> {
    if (!this.#isWanted(plugin)) return;
    plugin.healthy = false;
    plugin.healthIssue = undefined;
    plugin.state = "restarting";
    await this.#publishState(plugin, EventTypes.PluginCrashed, { code, signal });

    // Revoke capabilities while down: callers see capability-unavailable.
    await this.#rollback(plugin);
    // An unmount during the awaits above must not get a new restart timer.
    if (!this.#isWanted(plugin)) return;

    const now = Date.now();
    plugin.restartTimestamps = plugin.restartTimestamps.filter((t) => now - t < this.#opts.restartPolicy.windowMs);
    if (plugin.restartTimestamps.length >= this.#opts.restartPolicy.maxRestartsInWindow) {
      plugin.state = "failed";
      await this.#publishState(plugin, EventTypes.PluginFailed, { restarts: plugin.restartTimestamps.length });
      return;
    }

    plugin.restartTimestamps.push(now);
    plugin.restartCount++;
    const delay = Math.min(plugin.backoffMs, this.#opts.restartPolicy.maxBackoffMs);
    plugin.backoffMs = Math.min(
      plugin.backoffMs * this.#opts.restartPolicy.backoffMultiplier,
      this.#opts.restartPolicy.maxBackoffMs,
    );
    plugin.restartTimer = setTimeout(() => {
      plugin.restartTimer = null;
      (async () => {
        try {
          plugin.state = "starting";
          await this.#spawnAndStart(plugin, plugin.config);
          this.#assertWanted(plugin);
          plugin.state = "healthy";
          plugin.healthy = true;
          for (const cap of plugin.manifest.provides) {
            plugin.unregisterFns.push(this.#opts.container.register(this.#makeProvider(plugin, cap)));
          }
          await this.#publishState(plugin, EventTypes.PluginRestarted, { restartCount: plugin.restartCount });
        } catch {
          // Unmount already stopped the process and owns the state.
          if (!this.#isWanted(plugin)) return;
          plugin.state = "restarting";
          if (plugin.proc) {
            const proc = plugin.proc;
            plugin.proc = null;
            proc.kill("SIGKILL");
          }
          await this.#handleCrash(plugin, null, "restart-failed");
        }
      })().catch((error: unknown) => this.#logError(plugin, error, "plugin restart failed"));
    }, delay);
    plugin.restartTimer.unref?.();
  }

  /** Revoke all registration in reverse order (rollback, architecture §6). */
  async #rollback(plugin: RunningPlugin): Promise<void> {
    while (plugin.unregisterFns.length > 0) {
      const fn = plugin.unregisterFns.pop();
      try {
        fn?.();
      } catch {
        // rollback must be best-effort
      }
    }
  }

  #request(plugin: RunningPlugin, op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const proc = plugin.proc;
    const stdin = proc?.stdin;
    if (!proc || !stdin || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(new Error(`plugin ${plugin.manifest.id} not running`));
    }
    const id = `s${++plugin.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        plugin.pending.delete(id);
        reject(new Error(`request ${op} timed out for ${plugin.manifest.id}`));
      }, timeoutMs);
      plugin.pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      stdin.write(JSON.stringify({ id, op, payload }) + "\n", (error) => {
        if (!error || !plugin.pending.has(id)) return;
        // A process that ends during its start can close its control pipe before its exit is known.
        // End it and wait for the exit, so that the start counts as a crash and the plugin starts again.
        if (plugin.state === "starting") {
          proc.kill("SIGKILL");
          return;
        }
        clearTimeout(timer);
        plugin.pending.delete(id);
        reject(new Error(`request ${op} failed for ${plugin.manifest.id}: ${error.message}`));
      });
    });
  }

  /**
   * Send a long importer call. A call for a queue job that the plugin still
   * runs, also after its callers timed out, is joined when it is the same
   * request and refused when it differs; it never starts a second run.
   */
  #importRequest(plugin: RunningPlugin, capability: string, operation: string, payload: Record<string, unknown>): Promise<unknown> {
    const jobId = typeof payload.jobId === "string" && payload.jobId.length > 0 ? payload.jobId : undefined;
    const signature = stableJson({ capability, operation, payload });
    const running = jobId === undefined ? undefined : this.#importJobs.get(jobId);
    if (running) {
      if (running.plugin !== plugin || running.signature !== signature) {
        return Promise.reject(new Error(
          `import-in-progress: job ${jobId} is still running in ${running.plugin.manifest.id}; wait for it to finish or restart the plugin`,
        ));
      }
      return this.#awaitImport(running, operation);
    }
    const proc = plugin.proc;
    const stdin = proc?.stdin;
    if (!proc || !stdin || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(new Error(`plugin ${plugin.manifest.id} not running`));
    }
    const requestId = `s${++plugin.seq}`;
    let finish!: (outcome: { result: unknown } | { error: Error }) => void;
    const retire = (outcome: { result: unknown } | { error: Error }): void => {
      plugin.pending.delete(requestId);
      if (plugin.importCalls.get(requestId) === call) plugin.importCalls.delete(requestId);
      if (jobId !== undefined && this.#importJobs.get(jobId) === call) this.#importJobs.delete(jobId);
      finish(outcome);
    };
    const call: ImportCall = {
      plugin,
      proc,
      requestId,
      jobId,
      signature,
      done: new Promise((resolve) => { finish = resolve; }),
      retire,
      lastProgressAt: performance.now(),
    };
    plugin.importCalls.set(requestId, call);
    if (jobId !== undefined) this.#importJobs.set(jobId, call);
    // A reply or the process exit (which resolves every pending entry) retires the call.
    plugin.pending.set(requestId, (result) => {
      const exit = result as { __processExited?: boolean; code?: unknown; signal?: unknown } | undefined;
      retire(exit?.__processExited
        ? { error: new Error(`plugin ${plugin.manifest.id} exited during ${operation} (code ${String(exit.code)}, signal ${String(exit.signal)})`) }
        : { result });
    });
    stdin.write(JSON.stringify({ id: requestId, op: "call", payload: { capability, operation, payload } }) + "\n", (error) => {
      if (!error || !plugin.pending.has(requestId)) return;
      retire({ error: new Error(`request call failed for ${plugin.manifest.id}: ${error.message}`) });
    });
    return this.#awaitImport(call, operation);
  }

  /**
   * Wait for a tracked call; fail after the idle limit without real progress.
   * The monotonic clock keeps wall-clock changes out of the idle measure.
   */
  #awaitImport(call: ImportCall, operation: string): Promise<unknown> {
    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const arm = (): void => {
        const idleSince = Math.max(startedAt, call.lastProgressAt);
        const remaining = idleSince + IMPORT_IDLE_TIMEOUT_MS - performance.now();
        if (remaining > 0) {
          timer = setTimeout(arm, remaining);
          return;
        }
        timer = null;
        const error = new Error(`request call ${operation} timed out for ${call.plugin.manifest.id} after ${IMPORT_IDLE_TIMEOUT_MS / 60_000} minutes without progress`);
        // Nothing can join a call without a job id: release it, and ignore a late reply.
        if (call.jobId === undefined) call.retire({ error });
        reject(error);
      };
      arm();
      void call.done.then((outcome) => {
        if (timer) clearTimeout(timer);
        timer = null;
        if ("error" in outcome) reject(outcome.error);
        else resolve(outcome.result);
      });
    });
  }

  /**
   * Accept a progress frame only for a tracked call of this plugin process.
   * Phases only move forward; bytes only grow within a phase. Stale, repeated
   * or invalid frames are ignored and do not extend the idle limit.
   */
  #acceptProgress(plugin: RunningPlugin, proc: ChildProcess, payload: Record<string, unknown> | undefined): void {
    if (!payload || typeof payload.requestId !== "string") return;
    const call = plugin.importCalls.get(payload.requestId);
    if (!call || call.proc !== proc) return;
    const phase = payload.phase as ImportPhase;
    const { bytes, totalBytes } = payload;
    if (!IMPORT_PHASES.includes(phase)) return;
    if (typeof bytes !== "number" || typeof totalBytes !== "number") return;
    if (!Number.isFinite(bytes) || !Number.isFinite(totalBytes) || bytes < 0 || bytes > totalBytes) return;
    const now = performance.now();
    const previous = call.progress;
    if (previous && previous.phase === phase) {
      if (totalBytes !== previous.totalBytes || bytes <= previous.bytes) return;
      call.progress = { ...previous, bytes, updatedAt: now };
    } else {
      if (previous && IMPORT_PHASES.indexOf(phase) < IMPORT_PHASES.indexOf(previous.phase)) return;
      call.progress = { phase, bytes, totalBytes, phaseStartedAt: now, phaseStartBytes: bytes, updatedAt: now };
    }
    call.lastProgressAt = now;
  }

  #ensureHealthLoop(): void {
    if (this.#healthTimer) return;
    const interval = this.#opts.healthIntervalMs ?? 5000;
    this.#healthTimer = setInterval(() => {
      for (const plugin of this.#plugins.values()) {
        if (plugin.state !== "healthy" && plugin.state !== "degraded") continue;
        const proc = plugin.proc;
        const check = (plugin.healthChecksSent ?? 0) + 1;
        plugin.healthChecksSent = check;
        // Apply a result only to the process it checked, while the plugin is
        // still mounted and running, and never over the result of a newer check.
        const current = () => {
          if (this.#plugins.get(plugin.manifest.id) !== plugin || plugin.proc !== proc) return false;
          if (plugin.state !== "healthy" && plugin.state !== "degraded") return false;
          if (check <= (plugin.healthChecksApplied ?? 0)) return false;
          plugin.healthChecksApplied = check;
          return true;
        };
        void this.#request(plugin, "ping", { nonce: Math.floor(Math.random() * 1e6) }, HEALTH_CHECK_TIMEOUT_MS)
          .then((result) => {
            // An exit resolves in-flight requests; crash handling owns that state.
            if ((result as { __processExited?: boolean } | undefined)?.__processExited) return;
            if (!current()) return;
            plugin.healthy = true;
            plugin.state = "healthy";
            plugin.healthIssue = undefined;
          })
          .catch((error: unknown) => {
            if (!current()) return;
            plugin.state = "degraded";
            const reason = String((error as Error)?.message ?? "").includes("timed out") ? "no-reply" : "not-reachable";
            const previous = plugin.healthIssue;
            plugin.healthIssue = {
              reason,
              since: previous?.since ?? new Date().toISOString(),
              missedChecks: (previous?.missedChecks ?? 0) + 1,
              timeoutMs: HEALTH_CHECK_TIMEOUT_MS,
              intervalMs: interval,
            };
          });
      }
    }, interval);
    this.#healthTimer.unref?.();
  }
}

function runtimeView(p: RunningPlugin): PluginRuntime {
  const view: PluginRuntime = { manifest: p.manifest, state: p.state, restartCount: p.restartCount };
  if (p.state === "degraded" && p.healthIssue) view.healthIssue = { ...p.healthIssue };
  return view;
}

/** JSON with sorted object keys, so equal requests compare equal. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Newline-delimited UTF-8 frame reader backed by raw Buffer scans (0x0a).
 * Much faster than node:readline on multi-megabyte JSON-lines IPC payloads
 * while staying safe when multi-byte UTF-8 sequences span chunk boundaries.
 */
function attachLineReader(stream: Readable, onLine: (line: string) => void): () => void {
  let pending: Buffer[] = [];
  let closed = false;
  const emitSlice = (buf: Buffer, start: number, end: number): void => {
    const trimmedEnd = end > start && buf[end - 1] === 0x0d ? end - 1 : end;
    onLine(buf.toString("utf8", start, trimmedEnd));
  };
  const onData = (raw: Buffer | string): void => {
    if (closed) return;
    const chunk = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    let newline = chunk.indexOf(0x0a);
    if (newline === -1) {
      if (chunk.length > 0) pending.push(chunk);
      return;
    }
    let start = 0;
    if (pending.length > 0) {
      pending.push(chunk.subarray(0, newline));
      const merged = Buffer.concat(pending);
      pending = [];
      emitSlice(merged, 0, merged.length);
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    while (newline !== -1) {
      emitSlice(chunk, start, newline);
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  };
  const onEnd = (): void => {
    if (closed) return;
    if (pending.length > 0) {
      const merged = Buffer.concat(pending);
      pending = [];
      if (merged.length > 0) emitSlice(merged, 0, merged.length);
    }
  };
  stream.on("data", onData);
  stream.on("end", onEnd);
  return () => {
    closed = true;
    pending = [];
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
}
