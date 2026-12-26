import { describe, expect, it, vi } from "vitest";
import { createGpuMonitor } from "../apps/server/src/gpu-monitor.js";

const idle = "0, NVIDIA GeForce RTX 3060, 0, 0, 0, 1, 12288";

describe("Control GPU samples", () => {
  it("preserves zero, separates devices and rejects unsupported or invalid readings", async () => {
    const read = createGpuMonitor(async () => [
      idle, "1, NVIDIA A2, 42, [N/A], 101, 10000, 8192", "invalid", "2, Other, -1, 5, 6, 0, 0",
    ].join("\n"));
    expect(await read()).toMatchObject([
      { index: 0, name: "NVIDIA GeForce RTX 3060", utilization: 0, encoder: 0, decoder: 0, usedMiB: 1, totalMiB: 12288 },
      { index: 1, utilization: 42, encoder: null, decoder: null, usedMiB: null, totalMiB: 8192 },
      { index: 2, utilization: null, usedMiB: null, totalMiB: null },
    ]);
  });

  it("shares concurrent probes, bounds history and never substitutes stale readings on failure", async () => {
    let now = 0;
    const run = vi.fn(async () => idle);
    const read = createGpuMonitor(run, () => now);
    await Promise.all([read(), read()]);
    now = 1000;
    await read();
    expect(run).toHaveBeenCalledTimes(1);
    for (now = 2000; now <= 70000; now += 2000) await read();
    const [device] = await read();
    expect(device!.history).toHaveLength(31);
    expect(device!.history[0]).toEqual({ at: 12000, value: 0 });
    now += 2000;
    run.mockRejectedValueOnce(new Error("/private/path/failed"));
    expect(await read()).toEqual([]);
    now += 2000;
    expect(await read()).toEqual([]);
    now += 65000;
    expect((await read())[0]!.history).toEqual([{ at: now, value: 0 }]);
  });

  it("backs off on hosts without the NVIDIA utility", async () => {
    let now = 0;
    const run = vi.fn().mockRejectedValue(Object.assign(new Error(), { code: "ENOENT" }));
    const read = createGpuMonitor(run, () => now);
    expect(await read()).toEqual([]);
    now += 10000;
    expect(await read()).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    now += 60000;
    await read();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
