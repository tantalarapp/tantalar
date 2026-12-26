import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const fields = "index,name,utilization.gpu,utilization.encoder,utilization.decoder,memory.used,memory.total";

async function queryNvidia() {
  const { stdout } = await exec("nvidia-smi", [`--query-gpu=${fields}`, "--format=csv,noheader,nounits"], {
    timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 16_384, windowsHide: true,
  });
  return stdout;
}

function reading(raw: string, max = Number.MAX_SAFE_INTEGER): number | null {
  return /^\d+$/.test(raw) && Number(raw) <= max ? Number(raw) : null;
}

type Point = { at: number; value: number | null };

function devices(output: string, at: number, previous: readonly { index: number; name: string; history: Point[] }[]) {
  return output.trim().split(/\r?\n/).flatMap(line => {
    const parts = line.split(",").map(field => field.trim());
    if (parts.length !== 7) return [];
    const [id, name, gpu, encode, decode, used, total] = parts as [string, string, string, string, string, string, string];
    const index = reading(id);
    if (index === null || !name) return [];
    const utilization = reading(gpu, 100);
    const totalMiB = reading(total) || null;
    const history = previous.find(device => device.index === index && device.name === name)?.history
      .filter(point => point.at >= at - 60_000 && point.at < at) ?? [];
    history.push({ at, value: utilization });
    return [{
      index, name, utilization, history,
      encoder: reading(encode, 100), decoder: reading(decode, 100),
      totalMiB, usedMiB: totalMiB ? reading(used, totalMiB) : null,
    }];
  });
}

// Sample on demand only. All administrators share one short-lived probe and a minute of readings.
export function createGpuMonitor(run = queryNvidia, now = Date.now) {
  let latest: ReturnType<typeof devices> = [];
  let next = 0;
  let pending: Promise<typeof latest> | undefined;
  return () => {
    if (pending) return pending;
    if (now() < next) return Promise.resolve(latest);
    next = now() + 1_500;
    pending = run().then(output => {
      latest = devices(output, now(), latest);
      return latest;
    }).catch(error => {
      next = now() + (error?.code === "ENOENT" ? 60_000 : 10_000);
      latest = [];
      return latest;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
