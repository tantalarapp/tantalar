import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GpuMonitor } from "../apps/server/src/gpu-monitor.js";

const idle = "0, NVIDIA GeForce RTX 3060, 0, 0, 0, 1, 12288";
const load = (value: number) => `0, NVIDIA GeForce RTX 3060, ${value}, 5, 6, 100, 12288`;

describe("GPU history on the server", () => {
  let monitor: GpuMonitor;
  const started = (run: (signal: AbortSignal) => Promise<string>) => {
    monitor = new GpuMonitor(run);
    monitor.start();
    return monitor;
  };
  const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1_000);

  beforeEach(() => { vi.useFakeTimers({ now: 0 }); });
  afterEach(async () => {
    await monitor.stop();
    vi.useRealTimers();
  });

  it("preserves zero, separates devices and rejects unsupported or invalid readings", async () => {
    started(async () => [
      idle, "1, NVIDIA A2, 42, [N/A], 101, 10000, 8192", "invalid", "2, Other, -1, 5, 6, 0, 0",
    ].join("\n"));
    await pass(0);
    expect(monitor.snapshot()).toMatchObject([
      { index: 0, name: "NVIDIA GeForce RTX 3060", utilization: 0, encoder: 0, decoder: 0, usedMiB: 1, totalMiB: 12288 },
      { index: 1, utilization: 42, encoder: null, decoder: null, usedMiB: null, totalMiB: 8192 },
      { index: 2, utilization: null, usedMiB: null, totalMiB: null },
    ]);
  });

  it("has a full minute at the first open, and no viewer starts a probe", async () => {
    let value = 0;
    const run = vi.fn(async () => load(value++));
    started(run);
    await pass(70);
    expect(run).toHaveBeenCalledTimes(36);
    const [device] = monitor.snapshot();
    expect(device!.history).toHaveLength(31);
    expect(device!.history[0]).toEqual({ at: 10_000, value: 5 });
    expect(device!.history.at(-1)).toEqual({ at: 70_000, value: 35 });
    for (let viewer = 0; viewer < 20; viewer++) expect(monitor.snapshot()).toEqual([device]);
    expect(run).toHaveBeenCalledTimes(36);
    // The page is closed for 20 s and opens again.
    await pass(20);
    expect(monitor.snapshot()[0]!.history).toHaveLength(31);
    expect(monitor.snapshot()[0]!.history.at(-1)).toEqual({ at: 90_000, value: 45 });
  });

  it("starts one timer when it is started twice", async () => {
    const run = vi.fn(async () => idle);
    started(run).start();
    await pass(10);
    expect(run).toHaveBeenCalledTimes(6);
  });

  it("shows a failure as a gap between real readings, never as an old or zero value", async () => {
    const run = vi.fn(async () => load(40));
    started(run);
    await pass(10);
    run.mockRejectedValueOnce(new Error("/private/path/failed"));
    await pass(2);
    expect(monitor.snapshot()).toEqual([expect.objectContaining({ utilization: null, encoder: null, decoder: null, usedMiB: null, totalMiB: null })]);
    const calls = run.mock.calls.length;
    await pass(10);
    expect(run).toHaveBeenCalledTimes(calls);
    await pass(2);
    const [device] = monitor.snapshot();
    expect(device).toMatchObject({ utilization: 40, usedMiB: 100 });
    expect(device!.history.map(point => point.value)).toEqual([...Array(6).fill(40), ...Array(6).fill(null), 40]);
    // A point for each 2 s, so the newest one is always the present time.
    expect(device!.history.map(point => point.at)).toEqual(Array.from({ length: 13 }, (_, index) => index * 2_000));
  });

  it("removes a card one minute after its last reading, and tries it every 12 s", async () => {
    const run = vi.fn(async () => idle);
    started(run);
    await pass(0);
    run.mockRejectedValue(new Error("driver stopped"));
    await pass(60);
    expect(monitor.snapshot()).toHaveLength(1);
    await pass(2);
    expect(monitor.snapshot()).toEqual([]);
    const calls = run.mock.calls.length;
    await pass(120);
    expect(run).toHaveBeenCalledTimes(calls + 10);
    run.mockResolvedValue(load(9));
    await pass(12);
    expect(monitor.snapshot()[0]).toMatchObject({ utilization: 9 });
    expect(monitor.snapshot()[0]!.history[0]!.value).toBe(9);
  });

  it("keeps the other cards when one card disappears", async () => {
    const run = vi.fn(async () => `${idle}\n1, NVIDIA A2, 42, 0, 0, 1, 8192`);
    started(run);
    await pass(2);
    run.mockResolvedValue("1, NVIDIA A2, 43, 0, 0, 1, 8192");
    await pass(2);
    expect(monitor.snapshot().map(({ index, utilization, history }) => [index, utilization, history.map(point => point.value)])).toEqual([
      [0, null, [0, 0, null]],
      [1, 43, [42, 42, 43]],
    ]);
    await pass(60);
    expect(monitor.snapshot().map(device => device.index)).toEqual([1]);
  });

  it("does not start a second probe while one does not answer", async () => {
    let answer = (_output: string) => {};
    const run = vi.fn(async () => load(30));
    started(run);
    await pass(4);
    run.mockImplementation(() => new Promise<string>(resolve => { answer = resolve; }));
    await pass(20);
    expect(run).toHaveBeenCalledTimes(4);
    expect(monitor.snapshot()[0]).toMatchObject({ utilization: null });
    expect(monitor.snapshot()[0]!.history.at(-1)).toEqual({ at: 24_000, value: null });
    run.mockImplementation(async () => load(31));
    answer(load(30));
    await pass(2);
    expect(run).toHaveBeenCalledTimes(5);
    expect(monitor.snapshot()[0]).toMatchObject({ utilization: 31 });
  });

  it("probes a host without the utility once in 10 minutes", async () => {
    const run = vi.fn().mockRejectedValue(Object.assign(new Error(), { code: "ENOENT" }));
    started(run);
    await pass(600);
    expect(monitor.snapshot()).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    await pass(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([["fails", () => Promise.reject(new Error("no driver"))], ["reports no device", async () => "\n"]])("waits longer each time on a host where the utility %s", async (_name, answer) => {
    const run = vi.fn(answer);
    started(run);
    await pass(3_600);
    expect(monitor.snapshot()).toEqual([]);
    // 12, 22, 42, 82, 162, 322 and then 602 s apart.
    expect(run.mock.calls.length).toBeLessThanOrEqual(12);
    const calls = run.mock.calls.length;
    run.mockImplementation(async () => idle);
    await pass(602);
    expect(run.mock.calls.length).toBeGreaterThan(calls);
    expect(monitor.snapshot()).toHaveLength(1);
  });

  it("continues after the clock of the host moves back or forward", async () => {
    let shift = 0;
    const run = vi.fn(async () => load(50));
    monitor = new GpuMonitor(run, () => Date.now() + shift);
    monitor.start();
    await pass(10);
    shift = -3_600_000;
    await pass(4);
    // Times only go up, so the readings from before the correction are gone.
    expect(monitor.snapshot()[0]!.history.map(point => point.at - shift)).toEqual([12_000, 14_000]);
    shift = 3_600_000;
    await pass(2);
    expect(monitor.snapshot()[0]!.history.map(point => point.at - shift)).toEqual([16_000]);
    expect(run).toHaveBeenCalledTimes(9);
  });

  it("stops the timer and the open probe at shutdown", async () => {
    let signal: AbortSignal | undefined;
    const run = vi.fn((given: AbortSignal) => new Promise<string>((_resolve, reject) => {
      signal = given;
      given.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    started(run);
    await monitor.stop();
    expect(signal!.aborted).toBe(true);
    await pass(60);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe.skipIf(process.platform === "win32")("the nvidia-smi command", () => {
  let dir: string;
  let monitor: GpuMonitor;
  const path = process.env.PATH;
  const install = (script: string) => {
    writeFileSync(join(dir, "nvidia-smi"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, "nvidia-smi"), 0o755);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tantalar-gpu-"));
    process.env.PATH = `${dir}:${path}`;
    monitor = new GpuMonitor();
  });
  afterEach(async () => {
    await monitor.stop();
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads a simulated card", async () => {
    install(`echo "$@" > "${dir}/arguments"\necho "${load(37)}"`);
    monitor.start();
    await vi.waitFor(() => expect(monitor.snapshot()[0]).toMatchObject({ utilization: 37, usedMiB: 100, totalMiB: 12288 }), 5_000);
    expect(readFileSync(join(dir, "arguments"), "utf8")).toContain("--query-gpu=index,name,utilization.gpu");
  });

  it("ends a command that does not answer when the server stops", async () => {
    install(`echo $$ > "${dir}/pid"\nexec sleep 30`);
    monitor.start();
    await vi.waitFor(() => expect(existsSync(join(dir, "pid")) && readFileSync(join(dir, "pid"), "utf8")).toMatch(/\d/), { timeout: 5_000, interval: 10 });
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await monitor.stop();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5_000);
  });
});
