import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const fields = "index,name,utilization.gpu,utilization.encoder,utilization.decoder,memory.used,memory.total";

const SAMPLE_MS = 2_000;
const HISTORY_MS = 60_000;
/** Samples without a probe after a failure, so a broken driver does not start a process every 2 s. */
const RETRY_TICKS = 10_000 / SAMPLE_MS;
/** The longest wait: a host without the utility, or one that never gave a reading. */
const UNSUPPORTED_TICKS = 600_000 / SAMPLE_MS;

async function queryNvidia(signal: AbortSignal) {
  const { stdout } = await exec("nvidia-smi", [`--query-gpu=${fields}`, "--format=csv,noheader,nounits"], {
    timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 16_384, windowsHide: true, signal,
  });
  return stdout;
}

function reading(raw: string, max = Number.MAX_SAFE_INTEGER): number | null {
  return /^\d+$/.test(raw) && Number(raw) <= max ? Number(raw) : null;
}

type Point = { at: number; value: number | null };
type Device = {
  index: number; name: string; history: Point[];
  utilization: number | null; encoder: number | null; decoder: number | null;
  usedMiB: number | null; totalMiB: number | null;
};

const extend = (history: readonly Point[], point: Point) =>
  [...history.filter(old => old.at >= point.at - HISTORY_MS && old.at < point.at), point];

/** The devices without a new reading: no current values, and a gap in the history until the last reading is too old. */
function missed(devices: readonly Device[], at: number): Device[] {
  return devices.flatMap(({ index, name, history }) => {
    const next = extend(history, { at, value: null });
    return next.some(point => point.value !== null)
      ? [{ index, name, history: next, utilization: null, encoder: null, decoder: null, usedMiB: null, totalMiB: null }]
      : [];
  });
}

function measured(output: string, at: number, previous: readonly Device[]): Device[] {
  const found = output.trim().split(/\r?\n/).flatMap((line): Device[] => {
    const parts = line.split(",").map(field => field.trim());
    if (parts.length !== 7) return [];
    const [id, name, gpu, encode, decode, used, total] = parts as [string, string, string, string, string, string, string];
    const index = reading(id);
    if (index === null || !name) return [];
    const utilization = reading(gpu, 100);
    const totalMiB = reading(total) || null;
    const history = previous.find(device => device.index === index && device.name === name)?.history ?? [];
    return [{
      index, name, utilization, history: extend(history, { at, value: utilization }),
      encoder: reading(encode, 100), decoder: reading(decode, 100),
      totalMiB, usedMiB: totalMiB ? reading(used, totalMiB) : null,
    }];
  });
  if (found.length === 0) throw new Error("nvidia-smi reported no device");
  const absent = previous.filter(device => !found.some(({ index }) => index === device.index));
  return [...found, ...missed(absent, at)].sort((a, b) => a.index - b.index);
}

/** Keeps the last minute of GPU readings in memory. The server samples, so the history does not depend on viewers. */
export class GpuMonitor {
  readonly #run: (signal: AbortSignal) => Promise<string>;
  readonly #now: () => number;
  #devices: Device[] = [];
  #timer: ReturnType<typeof setInterval> | null = null;
  #probe: { done: Promise<void>; abort: AbortController } | null = null;
  #skip = 0;
  #failures = 0;
  #supported = false;

  constructor(run = queryNvidia, now = Date.now) {
    this.#run = run;
    this.#now = now;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#tick(), SAMPLE_MS);
    this.#timer.unref();
    this.#tick();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#probe?.abort.abort();
    await this.#probe?.done;
  }

  snapshot(): readonly Device[] {
    return this.#devices;
  }

  #tick(): void {
    // A sample without a probe is still a point in time: the chart shows it as a gap.
    if (this.#probe || this.#skip > 0) {
      if (this.#skip > 0) this.#skip -= 1;
      this.#devices = missed(this.#devices, this.#now());
      return;
    }
    const abort = new AbortController();
    const done = this.#measure(abort.signal).finally(() => { this.#probe = null; });
    this.#probe = { done, abort };
  }

  async #measure(signal: AbortSignal): Promise<void> {
    try {
      const output = await this.#run(signal);
      if (signal.aborted) return;
      this.#devices = measured(output, this.#now(), this.#devices);
      this.#supported = true;
      this.#failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      this.#devices = missed(this.#devices, this.#now());
      const absent = (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
      // A card that worked before is tried again soon. A host that never gave a reading waits longer each time.
      this.#skip = absent ? UNSUPPORTED_TICKS
        : this.#supported ? RETRY_TICKS
          : Math.min(RETRY_TICKS * 2 ** this.#failures, UNSUPPORTED_TICKS);
      this.#failures += 1;
    }
  }
}
