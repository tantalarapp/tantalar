/**
 * Host system load monitor.
 *
 * Watches sustained CPU load per logical CPU, Linux storage I/O wait,
 * available host memory (from reclaimable-aware OS readings only) and Node.js
 * event-loop stalls. Uses per-signal hysteresis so brief spikes do not spam
 * alerts and unrelated signals never block recovery of a cleared alert.
 */
import { readFile } from "node:fs/promises";
import { availableParallelism, cpus, freemem, loadavg, totalmem } from "node:os";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

export type SystemLoadLevel = "normal" | "high" | "critical";
export type SystemLoadSignal = "cpu_load" | "io_wait" | "memory" | "event_loop";

export interface SystemLoadSnapshot {
  readonly level: SystemLoadLevel;
  readonly reasons: readonly SystemLoadSignal[];
  readonly cpuUsagePercent: number | null;
  readonly load1m: number | null;
  readonly load5m: number | null;
  readonly load15m: number | null;
  readonly cpuCount: number;
  readonly loadPerCpu: number | null;
  readonly ioWaitPercent: number | null;
  readonly memoryUsedPercent: number | null;
  readonly memoryAvailableBytes: number | null;
  readonly memoryTotalBytes: number;
  readonly eventLoopLagMs: number | null;
  readonly summary: string;
  readonly since: string | null;
  readonly updatedAt: string;
}

export interface PublicSystemLoadStatus {
  readonly level: SystemLoadLevel;
  readonly overloaded: boolean;
  readonly reasons: readonly SystemLoadSignal[];
  readonly summary: string;
  readonly updatedAt: string;
}

export interface SystemLoadChangedPayload {
  readonly level: SystemLoadLevel;
  readonly previous: SystemLoadLevel;
  readonly reasons: readonly SystemLoadSignal[];
  readonly cpuUsagePercent: number | null;
  readonly load1m: number | null;
  readonly cpuCount: number;
  readonly loadPerCpu: number | null;
  readonly ioWaitPercent: number | null;
  readonly memoryUsedPercent: number | null;
  readonly eventLoopLagMs: number | null;
  readonly summary: string;
}

export interface SystemLoadSample {
  readonly cpuUsagePercent?: number | null;
  readonly load1m: number | null;
  readonly load5m: number | null;
  readonly load15m: number | null;
  readonly cpuCount: number;
  readonly ioWaitPercent: number | null;
  readonly memoryTotalBytes: number;
  /** Reclaimable-aware available RAM in bytes, or null when the OS does not expose it reliably. */
  readonly memoryAvailableBytes: number | null;
  readonly eventLoopLagMs: number | null;
}

export interface SystemLoadThresholds {
  readonly cpuUsageHigh: number;
  readonly cpuUsageCritical: number;
  readonly cpuUsageRecover: number;
  readonly loadPerCpuHigh: number;
  readonly loadPerCpuCritical: number;
  readonly loadPerCpuRecover: number;
  readonly ioWaitHigh: number;
  readonly ioWaitCritical: number;
  readonly ioWaitRecover: number;
  readonly memoryHigh: number;
  readonly memoryCritical: number;
  readonly memoryRecover: number;
  readonly eventLoopLagHighMs: number;
  readonly eventLoopLagImmediateHighMs: number;
  readonly eventLoopLagCriticalMs: number;
  readonly eventLoopLagRecoverMs: number;
}

export const DEFAULT_SYSTEM_LOAD_THRESHOLDS: SystemLoadThresholds = {
  cpuUsageHigh: 85,
  cpuUsageCritical: 95,
  cpuUsageRecover: 75,
  loadPerCpuHigh: 1.5,
  loadPerCpuCritical: 2.5,
  loadPerCpuRecover: 1.2,
  ioWaitHigh: 25,
  ioWaitCritical: 50,
  ioWaitRecover: 15,
  memoryHigh: 90,
  memoryCritical: 95,
  memoryRecover: 85,
  eventLoopLagHighMs: 2_000,
  eventLoopLagImmediateHighMs: 5_000,
  eventLoopLagCriticalMs: 10_000,
  eventLoopLagRecoverMs: 1_000,
};

export interface SystemLoadMonitorOptions {
  publish: (payload: SystemLoadChangedPayload) => Promise<unknown> | unknown;
  sample?: () => Promise<SystemLoadSample>;
  now?: () => number;
  monotonicNow?: () => number;
  platform?: NodeJS.Platform;
  intervalMs?: number;
  sustainMs?: number;
  escalateMs?: number;
  recoverMs?: number;
  thresholds?: Partial<SystemLoadThresholds>;
  log?: (message: string) => void;
  /** Restored alert state from the event log across a server restart. */
  initialState?: {
    readonly level: SystemLoadLevel;
    readonly reasons?: readonly SystemLoadSignal[];
    readonly since?: string | null;
    readonly summary?: string | null;
  };
}

const VALID_SIGNALS = new Set<SystemLoadSignal>(["cpu_load", "io_wait", "memory", "event_loop"]);

/** Parse the payload of the last `SystemLoadChanged` event to restore alert state on boot. */
export function parseSystemLoadEvent(
  payload: Record<string, unknown> | null | undefined,
  occurredAt?: string | null,
): SystemLoadMonitorOptions["initialState"] | undefined {
  if (!payload) return undefined;
  const level = payload.level;
  if (level !== "normal" && level !== "high" && level !== "critical") return undefined;
  if (level === "normal") return undefined;
  const reasons = Array.isArray(payload.reasons)
    ? payload.reasons.filter((value): value is SystemLoadSignal => typeof value === "string" && VALID_SIGNALS.has(value as SystemLoadSignal))
    : [];
  const summary = typeof payload.summary === "string" && payload.summary.trim() ? payload.summary : null;
  return {
    level,
    reasons,
    since: typeof occurredAt === "string" && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : null,
    summary,
  };
}

interface ProcStatCpuTotals {
  readonly idle: number;
  readonly iowait: number;
  readonly total: number;
}

interface OsCpuTotals {
  readonly idle: number;
  readonly total: number;
}

/** Parse the aggregate `cpu` line of Linux `/proc/stat`. */
export function parseProcStatCpu(text: string): ProcStatCpuTotals | null {
  const line = text.split("\n", 1)[0];
  if (!line || !line.startsWith("cpu ")) return null;
  const parts = line.trim().split(/\s+/).slice(1).map(Number);
  if (parts.length < 5 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  // Linux already folds guest (index 8) and guest_nice (index 9) into user and nice.
  let total = 0;
  for (const part of parts.slice(0, 8)) total += part;
  if (total <= 0) return null;
  return { idle: parts[3]!, iowait: parts[4]!, total };
}

/** Compute active CPU % (excluding idle and iowait) and disk wait % from two Linux `/proc/stat` totals. */
export function computeLinuxCpuUsage(
  prev: ProcStatCpuTotals,
  next: ProcStatCpuTotals,
): { cpuUsagePercent: number; ioWaitPercent: number } | null {
  if (next.total <= prev.total) return null;
  const deltaTotal = next.total - prev.total;
  const deltaIdle = Math.max(0, next.idle - prev.idle);
  const deltaIowait = Math.max(0, next.iowait - prev.iowait);
  const deltaBusy = Math.max(0, deltaTotal - deltaIdle - deltaIowait);
  return {
    cpuUsagePercent: clampPercent((deltaBusy / deltaTotal) * 100),
    ioWaitPercent: clampPercent((deltaIowait / deltaTotal) * 100),
  };
}

/** Compute active CPU % from two `os.cpus()` aggregate totals. */
export function computeOsCpuUsage(prev: OsCpuTotals, next: OsCpuTotals): number | null {
  if (next.total <= prev.total) return null;
  const deltaTotal = next.total - prev.total;
  const deltaIdle = Math.max(0, next.idle - prev.idle);
  return clampPercent(((deltaTotal - deltaIdle) / deltaTotal) * 100);
}

function readOsCpuTotals(): OsCpuTotals | null {
  const list = cpus();
  if (list.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of list) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return total > 0 ? { idle, total } : null;
}

/** Parse `MemTotal` and `MemAvailable` from Linux `/proc/meminfo`. */
export function parseProcMemInfo(text: string): { totalBytes: number; availableBytes: number } | null {
  let totalKb: number | null = null;
  let availableKb: number | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("MemTotal:")) {
      const m = /^MemTotal:\s+(\d+)\s+kB/.exec(line);
      if (m) totalKb = Number(m[1]);
    } else if (line.startsWith("MemAvailable:")) {
      const m = /^MemAvailable:\s+(\d+)\s+kB/.exec(line);
      if (m) availableKb = Number(m[1]);
    }
    if (totalKb !== null && availableKb !== null) break;
  }
  if (totalKb === null || availableKb === null || totalKb <= 0 || availableKb < 0) return null;
  return {
    totalBytes: totalKb * 1024,
    availableBytes: Math.min(totalKb, availableKb) * 1024,
  };
}

function round(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, round(value, 1)));
}

function hostCpuCount(): number {
  const detected = cpus().length;
  return Math.max(1, detected > 0 ? detected : availableParallelism());
}

function defaultMonotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

type CpuSubSignal = "usage" | "queue";

function formatSummary(
  level: SystemLoadLevel,
  reasons: readonly SystemLoadSignal[],
  metrics: {
    cpuUsagePercent: number | null;
    cpuMeasures: ReadonlySet<CpuSubSignal>;
    loadPerCpu: number | null;
    ioWaitPercent: number | null;
    memoryUsedPercent: number | null;
    eventLoopLagMs: number | null;
  },
): string {
  if (level === "normal" || reasons.length === 0) {
    return "System load is normal.";
  }
  const parts: string[] = [];
  if (reasons.includes("cpu_load")) {
    if (metrics.cpuMeasures.has("usage") && metrics.cpuUsagePercent !== null) {
      parts.push(`CPU at ${Math.round(metrics.cpuUsagePercent)}%`);
    } else if (metrics.cpuMeasures.has("queue")) {
      parts.push("too many tasks waiting on CPU or drives");
    } else {
      parts.push(level === "critical" ? "heavy CPU overload" : "heavy CPU load");
    }
  }
  if (reasons.includes("io_wait") && metrics.ioWaitPercent !== null) {
    parts.push(`disk wait at ${Math.round(metrics.ioWaitPercent)}%`);
  }
  if (reasons.includes("memory") && metrics.memoryUsedPercent !== null) {
    parts.push(`memory at ${Math.round(metrics.memoryUsedPercent)}%`);
  }
  if (reasons.includes("event_loop") && metrics.eventLoopLagMs !== null) {
    const seconds = metrics.eventLoopLagMs >= 1_000
      ? `${(metrics.eventLoopLagMs / 1_000).toFixed(1)}s`
      : `${Math.round(metrics.eventLoopLagMs)}ms`;
    parts.push(`server paused for ${seconds}`);
  }
  if (parts.length === 0) {
    return level === "critical" ? "The server is severely overloaded." : "The server is under heavy load.";
  }
  const joined = parts.length === 1
    ? parts[0]!
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`;
}

function evaluateSample(
  sample: SystemLoadSample,
  thresholds: SystemLoadThresholds,
  activeReasons: ReadonlySet<SystemLoadSignal>,
  activeCpuMeasures: ReadonlySet<CpuSubSignal>,
): {
  rawLevel: SystemLoadLevel;
  immediateLevel: SystemLoadLevel | null;
  reasons: SystemLoadSignal[];
  cpuMeasures: CpuSubSignal[];
  cpuUsagePercent: number | null;
  loadPerCpu: number | null;
  memoryUsedPercent: number | null;
  memoryAvailableBytes: number | null;
  belowRecovery: boolean;
} {
  const cpuCount = Math.max(1, Math.floor(sample.cpuCount) || 1);
  const cpuUsagePercent = sample.cpuUsagePercent !== undefined && sample.cpuUsagePercent !== null && Number.isFinite(sample.cpuUsagePercent)
    ? clampPercent(sample.cpuUsagePercent)
    : null;
  const loadPerCpu = sample.load1m !== null && Number.isFinite(sample.load1m) && sample.load1m >= 0
    ? round(sample.load1m / cpuCount, 2)
    : null;
  const totalBytes = Math.max(0, sample.memoryTotalBytes);
  const memoryAvailableBytes = sample.memoryAvailableBytes !== null && Number.isFinite(sample.memoryAvailableBytes) && totalBytes > 0
    ? Math.max(0, Math.min(totalBytes, sample.memoryAvailableBytes))
    : null;
  const memoryUsedPercent = memoryAvailableBytes !== null && totalBytes > 0
    ? clampPercent(((totalBytes - memoryAvailableBytes) / totalBytes) * 100)
    : null;
  const ioWait = sample.ioWaitPercent !== null && Number.isFinite(sample.ioWaitPercent)
    ? clampPercent(sample.ioWaitPercent)
    : null;
  const lagMs = sample.eventLoopLagMs !== null && Number.isFinite(sample.eventLoopLagMs) && sample.eventLoopLagMs >= 0
    ? Math.round(sample.eventLoopLagMs)
    : null;

  const reasons: SystemLoadSignal[] = [];
  const cpuMeasures: CpuSubSignal[] = [];
  let rawLevel: SystemLoadLevel = "normal";
  let immediateLevel: SystemLoadLevel | null = null;

  const elevate = (next: SystemLoadLevel) => {
    if (next === "critical") rawLevel = "critical";
    else if (next === "high" && rawLevel === "normal") rawLevel = "high";
  };

  // Hysteresis applies only to signals already active, so an unrelated signal
  // sitting in its recovery band cannot hold another alert open.
  let cpuLevel: SystemLoadLevel = "normal";
  if (cpuUsagePercent !== null) {
    if (cpuUsagePercent >= thresholds.cpuUsageCritical) {
      cpuMeasures.push("usage");
      cpuLevel = "critical";
    } else if (cpuUsagePercent >= thresholds.cpuUsageHigh || (activeCpuMeasures.has("usage") && cpuUsagePercent >= thresholds.cpuUsageRecover)) {
      cpuMeasures.push("usage");
      if (cpuLevel === "normal") cpuLevel = "high";
    }
  }
  if (loadPerCpu !== null) {
    if (loadPerCpu >= thresholds.loadPerCpuCritical) {
      cpuMeasures.push("queue");
      cpuLevel = "critical";
    } else if (loadPerCpu >= thresholds.loadPerCpuHigh || (activeCpuMeasures.has("queue") && loadPerCpu >= thresholds.loadPerCpuRecover)) {
      cpuMeasures.push("queue");
      if (cpuLevel === "normal") cpuLevel = "high";
    }
  }
  if (cpuLevel !== "normal") {
    reasons.push("cpu_load");
    elevate(cpuLevel);
  }
  if (ioWait !== null) {
    if (ioWait >= thresholds.ioWaitCritical) {
      reasons.push("io_wait");
      elevate("critical");
    } else if (ioWait >= thresholds.ioWaitHigh || (activeReasons.has("io_wait") && ioWait >= thresholds.ioWaitRecover)) {
      reasons.push("io_wait");
      elevate("high");
    }
  }
  if (memoryUsedPercent !== null) {
    if (memoryUsedPercent >= thresholds.memoryCritical) {
      reasons.push("memory");
      elevate("critical");
    } else if (memoryUsedPercent >= thresholds.memoryHigh || (activeReasons.has("memory") && memoryUsedPercent >= thresholds.memoryRecover)) {
      reasons.push("memory");
      elevate("high");
    }
  }
  if (lagMs !== null) {
    if (lagMs >= thresholds.eventLoopLagCriticalMs) {
      reasons.push("event_loop");
      elevate("critical");
      immediateLevel = "critical";
    } else if (lagMs >= thresholds.eventLoopLagImmediateHighMs) {
      reasons.push("event_loop");
      elevate("high");
      immediateLevel = "high";
    } else if (lagMs >= thresholds.eventLoopLagHighMs || (activeReasons.has("event_loop") && lagMs >= thresholds.eventLoopLagRecoverMs)) {
      reasons.push("event_loop");
      elevate("high");
    }
  }

  return {
    rawLevel,
    immediateLevel,
    reasons,
    cpuMeasures,
    cpuUsagePercent,
    loadPerCpu,
    memoryUsedPercent,
    memoryAvailableBytes,
    belowRecovery: reasons.length === 0,
  };
}

function defaultSynchronousSnapshot(nowMs: number, platform: NodeJS.Platform): SystemLoadSnapshot {
  const isWin = platform === "win32";
  const [l1, l5, l15] = isWin ? [null, null, null] : loadavg();
  const cpuCount = hostCpuCount();
  const totalBytes = totalmem();
  const availableBytes = isWin ? freemem() : null;
  const loadPerCpu = l1 !== null ? round(l1 / cpuCount, 2) : null;
  const memoryUsedPercent = availableBytes !== null && totalBytes > 0
    ? clampPercent(((totalBytes - availableBytes) / totalBytes) * 100)
    : null;
  return {
    level: "normal",
    reasons: [],
    cpuUsagePercent: null,
    load1m: l1 !== null ? round(l1, 2) : null,
    load5m: l5 !== null ? round(l5, 2) : null,
    load15m: l15 !== null ? round(l15, 2) : null,
    cpuCount,
    loadPerCpu,
    ioWaitPercent: null,
    memoryUsedPercent,
    memoryAvailableBytes: availableBytes,
    memoryTotalBytes: totalBytes,
    eventLoopLagMs: null,
    summary: "System load is normal.",
    since: null,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export class SystemLoadMonitor {
  readonly #publish: SystemLoadMonitorOptions["publish"];
  readonly #customSample?: () => Promise<SystemLoadSample>;
  readonly #now: () => number;
  readonly #monotonicNow: () => number;
  readonly #platform: NodeJS.Platform;
  readonly #intervalMs: number;
  readonly #sustainMs: number;
  readonly #escalateMs: number;
  readonly #recoverMs: number;
  readonly #thresholds: SystemLoadThresholds;
  readonly #log?: (message: string) => void;

  #timer: ReturnType<typeof setInterval> | null = null;
  #histogram: IntervalHistogram | null = null;
  #prevCpu: ProcStatCpuTotals | null = null;
  #prevOsCpu: OsCpuTotals | null = null;
  #lastTickMonoMs: number | null = null;
  #pendingDriftMs = 0;
  #inFlight: Promise<SystemLoadSnapshot> | null = null;
  #stopped = false;

  #level: SystemLoadLevel = "normal";
  #activeReasons = new Set<SystemLoadSignal>();
  #activeCpuMeasures = new Set<CpuSubSignal>();
  #sinceMs: number | null = null;
  #elevatedSinceMs: number | null = null;
  #criticalSinceMs: number | null = null;
  #deescalateSinceMs: number | null = null;
  #normalSinceMs: number | null = null;
  #lastElevatedSummary = "The server is under heavy load.";
  #lastElevatedLagMs: number | null = null;
  #lastSnapshot: SystemLoadSnapshot;

  constructor(options: SystemLoadMonitorOptions) {
    this.#publish = options.publish;
    this.#customSample = options.sample;
    this.#now = options.now ?? (() => Date.now());
    this.#monotonicNow = options.monotonicNow ?? defaultMonotonicMs;
    this.#platform = options.platform ?? process.platform;
    this.#intervalMs = Math.max(250, options.intervalMs ?? 5_000);
    this.#sustainMs = Math.max(0, options.sustainMs ?? 30_000);
    this.#escalateMs = Math.max(0, options.escalateMs ?? 15_000);
    this.#recoverMs = Math.max(0, options.recoverMs ?? 30_000);
    this.#thresholds = { ...DEFAULT_SYSTEM_LOAD_THRESHOLDS, ...options.thresholds };
    this.#log = options.log;
    const baseSnapshot = defaultSynchronousSnapshot(this.#now(), this.#platform);
    const restored = options.initialState;
    if (restored && (restored.level === "high" || restored.level === "critical")) {
      const reasons = [...new Set(restored.reasons ?? [])];
      const sinceMs = restored.since && Number.isFinite(Date.parse(restored.since)) ? Date.parse(restored.since) : this.#now();
      const summary = restored.summary
        || (restored.level === "critical" ? "The server is severely overloaded." : "The server is under heavy load.");
      this.#level = restored.level;
      this.#activeReasons = new Set(reasons);
      this.#sinceMs = sinceMs;
      this.#elevatedSinceMs = sinceMs;
      this.#criticalSinceMs = restored.level === "critical" ? sinceMs : null;
      this.#lastElevatedSummary = summary;
      this.#lastSnapshot = {
        ...baseSnapshot,
        level: restored.level,
        reasons,
        summary,
        since: new Date(sinceMs).toISOString(),
      };
    } else {
      this.#lastSnapshot = baseSnapshot;
    }
  }

  start(): void {
    if (this.#timer) return;
    this.#stopped = false;
    this.#lastTickMonoMs = this.#monotonicNow();
    this.#pendingDriftMs = 0;
    if (!this.#customSample) {
      try {
        this.#histogram = monitorEventLoopDelay({ resolution: 100 });
        this.#histogram.enable();
      } catch {
        this.#histogram = null;
      }
    }
    this.#timer = setInterval(() => {
      // Capture monotonic timer drift right when the timer callback fires,
      // even if a previous tick is still awaiting async publish I/O.
      const monoNow = this.#monotonicNow();
      if (this.#lastTickMonoMs !== null) {
        const drift = Math.max(0, monoNow - this.#lastTickMonoMs - this.#intervalMs);
        this.#pendingDriftMs = Math.max(this.#pendingDriftMs, drift);
      }
      this.#lastTickMonoMs = monoNow;
      void this.tick();
    }, this.#intervalMs);
    this.#timer.unref?.();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#histogram) {
      try { this.#histogram.disable(); } catch { /* ignore */ }
      this.#histogram = null;
    }
    const pending = this.#inFlight;
    if (pending) await pending.catch(() => undefined);
  }

  snapshot(): SystemLoadSnapshot {
    return this.#lastSnapshot;
  }

  publicStatus(): PublicSystemLoadStatus {
    const s = this.#lastSnapshot;
    return {
      level: s.level,
      overloaded: s.level !== "normal",
      reasons: s.reasons,
      summary: s.summary,
      updatedAt: s.updatedAt,
    };
  }

  async tick(): Promise<SystemLoadSnapshot> {
    if (this.#inFlight) return this.#inFlight;
    const run = this.#runTick();
    this.#inFlight = run;
    try {
      return await run;
    } finally {
      if (this.#inFlight === run) this.#inFlight = null;
    }
  }

  async #defaultSample(): Promise<SystemLoadSample> {
    const isWin = this.#platform === "win32";
    const [l1, l5, l15] = isWin ? [null, null, null] : loadavg();
    const cpuCount = hostCpuCount();

    let cpuUsagePercent: number | null = null;
    let ioWaitPercent: number | null = null;
    let memoryTotalBytes = totalmem();
    // On macOS/BSD, os.freemem() excludes reclaimable pages and stays near 0%
    // on healthy machines, so only use reclaimable-aware readings.
    let memoryAvailableBytes: number | null = isWin ? freemem() : null;

    if (this.#platform === "linux") {
      const [statText, memText] = await Promise.all([
        readFile("/proc/stat", "utf8").catch(() => null),
        readFile("/proc/meminfo", "utf8").catch(() => null),
      ]);
      if (statText) {
        const nextCpu = parseProcStatCpu(statText);
        if (nextCpu) {
          if (this.#prevCpu) {
            const usage = computeLinuxCpuUsage(this.#prevCpu, nextCpu);
            if (usage) {
              cpuUsagePercent = usage.cpuUsagePercent;
              ioWaitPercent = usage.ioWaitPercent;
            }
          }
          this.#prevCpu = nextCpu;
        }
      }
      if (memText) {
        const mem = parseProcMemInfo(memText);
        if (mem) {
          memoryTotalBytes = mem.totalBytes;
          memoryAvailableBytes = mem.availableBytes;
        }
      }
    } else {
      const nextOsCpu = readOsCpuTotals();
      if (nextOsCpu) {
        if (this.#prevOsCpu) {
          cpuUsagePercent = computeOsCpuUsage(this.#prevOsCpu, nextOsCpu);
        }
        this.#prevOsCpu = nextOsCpu;
      }
    }

    const driftMs = this.#pendingDriftMs;
    this.#pendingDriftMs = 0;

    let histMaxMs = 0;
    if (this.#histogram) {
      const rawMax = this.#histogram.max;
      if (Number.isFinite(rawMax) && rawMax > 0) {
        histMaxMs = rawMax / 1_000_000;
      }
      this.#histogram.reset();
    }
    const eventLoopLagMs = Math.round(Math.max(driftMs, histMaxMs));

    return {
      cpuUsagePercent,
      load1m: l1 !== null ? round(l1, 2) : null,
      load5m: l5 !== null ? round(l5, 2) : null,
      load15m: l15 !== null ? round(l15, 2) : null,
      cpuCount,
      ioWaitPercent,
      memoryTotalBytes,
      memoryAvailableBytes,
      eventLoopLagMs,
    };
  }

  async #runTick(): Promise<SystemLoadSnapshot> {
    let sample: SystemLoadSample;
    try {
      sample = this.#customSample ? await this.#customSample() : await this.#defaultSample();
    } catch (error) {
      this.#log?.(`system load sample failed: ${error instanceof Error ? error.message : String(error)}`);
      return this.#lastSnapshot;
    }

    const nowMs = this.#now();
    const prevLevel = this.#level;
    const evaluated = evaluateSample(sample, this.#thresholds, this.#activeReasons, this.#activeCpuMeasures);

    let nextLevel = prevLevel;

    if (prevLevel === "normal") {
      this.#normalSinceMs = null;
      this.#deescalateSinceMs = null;
      if (evaluated.immediateLevel !== null) {
        nextLevel = evaluated.immediateLevel;
        this.#elevatedSinceMs = nowMs;
        this.#criticalSinceMs = evaluated.immediateLevel === "critical" ? nowMs : null;
      } else if (evaluated.rawLevel !== "normal") {
        if (this.#elevatedSinceMs === null) this.#elevatedSinceMs = nowMs;
        if (evaluated.rawLevel === "critical") {
          if (this.#criticalSinceMs === null) this.#criticalSinceMs = nowMs;
        } else {
          this.#criticalSinceMs = null;
        }
        if (nowMs - this.#elevatedSinceMs >= this.#sustainMs) {
          // Only open directly at critical when critical itself stayed sustained
          // for escalateMs; a single critical sample opens at high first.
          nextLevel = evaluated.rawLevel === "critical"
            && this.#criticalSinceMs !== null
            && nowMs - this.#criticalSinceMs >= this.#escalateMs
            ? "critical"
            : "high";
        }
      } else {
        this.#elevatedSinceMs = null;
        this.#criticalSinceMs = null;
      }
    } else {
      // Currently elevated ("high" or "critical").
      if (evaluated.belowRecovery) {
        this.#criticalSinceMs = null;
        this.#deescalateSinceMs = null;
        if (this.#normalSinceMs === null) this.#normalSinceMs = nowMs;
        if (nowMs - this.#normalSinceMs >= this.#recoverMs) {
          nextLevel = "normal";
          this.#elevatedSinceMs = null;
          this.#normalSinceMs = null;
        }
      } else {
        this.#normalSinceMs = null;
        if (prevLevel === "high") {
          this.#deescalateSinceMs = null;
          if (evaluated.immediateLevel === "critical") {
            nextLevel = "critical";
            this.#criticalSinceMs = nowMs;
          } else if (evaluated.rawLevel === "critical") {
            if (this.#criticalSinceMs === null) this.#criticalSinceMs = nowMs;
            if (nowMs - this.#criticalSinceMs >= this.#escalateMs) {
              nextLevel = "critical";
            }
          } else {
            this.#criticalSinceMs = null;
          }
        } else if (prevLevel === "critical") {
          // Step down from critical to high after sustained moderate (non-critical) load
          // rather than staying critical until full recovery to normal.
          if (evaluated.rawLevel === "critical" || evaluated.immediateLevel === "critical") {
            this.#deescalateSinceMs = null;
          } else {
            this.#criticalSinceMs = null;
            if (this.#deescalateSinceMs === null) this.#deescalateSinceMs = nowMs;
            if (nowMs - this.#deescalateSinceMs >= this.#recoverMs) {
              nextLevel = "high";
              this.#deescalateSinceMs = null;
            }
          }
        }
      }
    }

    if (nextLevel !== prevLevel) {
      this.#level = nextLevel;
      this.#sinceMs = nextLevel === "normal" ? null : (this.#sinceMs ?? nowMs);
    }

    if (nextLevel === "normal") {
      this.#activeReasons.clear();
      this.#activeCpuMeasures.clear();
      this.#lastElevatedLagMs = null;
    } else if (evaluated.reasons.length > 0) {
      this.#activeReasons = new Set(evaluated.reasons);
      this.#activeCpuMeasures = new Set(evaluated.cpuMeasures);
    }

    const activeReasons: SystemLoadSignal[] = nextLevel === "normal"
      ? []
      : [...this.#activeReasons];

    const ioWaitPercent = sample.ioWaitPercent !== null && Number.isFinite(sample.ioWaitPercent)
      ? clampPercent(sample.ioWaitPercent)
      : null;
    const rawLagMs = sample.eventLoopLagMs !== null && Number.isFinite(sample.eventLoopLagMs) && sample.eventLoopLagMs >= 0
      ? Math.round(sample.eventLoopLagMs)
      : null;

    let displayLagMs = rawLagMs;
    let summary: string;
    if (nextLevel === "normal") {
      summary = "System load is normal.";
    } else if (evaluated.reasons.length > 0) {
      if (evaluated.reasons.includes("event_loop") && rawLagMs !== null) {
        this.#lastElevatedLagMs = rawLagMs;
      } else if (!activeReasons.includes("event_loop")) {
        this.#lastElevatedLagMs = null;
      }
      summary = formatSummary(nextLevel, activeReasons, {
        cpuUsagePercent: evaluated.cpuUsagePercent,
        cpuMeasures: this.#activeCpuMeasures,
        loadPerCpu: evaluated.loadPerCpu,
        ioWaitPercent,
        memoryUsedPercent: evaluated.memoryUsedPercent,
        eventLoopLagMs: rawLagMs,
      });
      this.#lastElevatedSummary = summary;
    } else {
      // Holding active alert during the recovery window: keep the active
      // summary and stall duration instead of pairing old reasons with calm values.
      summary = this.#lastElevatedSummary;
      if (activeReasons.includes("event_loop") && this.#lastElevatedLagMs !== null) {
        displayLagMs = this.#lastElevatedLagMs;
      }
    }

    const snapshot: SystemLoadSnapshot = {
      level: nextLevel,
      reasons: activeReasons,
      cpuUsagePercent: evaluated.cpuUsagePercent,
      load1m: sample.load1m !== null ? round(sample.load1m, 2) : null,
      load5m: sample.load5m !== null ? round(sample.load5m, 2) : null,
      load15m: sample.load15m !== null ? round(sample.load15m, 2) : null,
      cpuCount: Math.max(1, Math.floor(sample.cpuCount) || 1),
      loadPerCpu: evaluated.loadPerCpu,
      ioWaitPercent,
      memoryUsedPercent: evaluated.memoryUsedPercent,
      memoryAvailableBytes: evaluated.memoryAvailableBytes,
      memoryTotalBytes: Math.max(0, sample.memoryTotalBytes),
      eventLoopLagMs: displayLagMs,
      summary,
      since: this.#sinceMs !== null ? new Date(this.#sinceMs).toISOString() : null,
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.#lastSnapshot = snapshot;

    if (nextLevel !== prevLevel && !this.#stopped) {
      const payload: SystemLoadChangedPayload = {
        level: nextLevel,
        previous: prevLevel,
        reasons: activeReasons,
        cpuUsagePercent: snapshot.cpuUsagePercent,
        load1m: snapshot.load1m,
        cpuCount: snapshot.cpuCount,
        loadPerCpu: snapshot.loadPerCpu,
        ioWaitPercent: snapshot.ioWaitPercent,
        memoryUsedPercent: snapshot.memoryUsedPercent,
        eventLoopLagMs: snapshot.eventLoopLagMs,
        summary,
      };
      try {
        await this.#publish(payload);
      } catch (error) {
        this.#log?.(`system load event publish failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    return snapshot;
  }
}
