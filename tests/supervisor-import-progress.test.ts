/**
 * Importer calls stay alive while the plugin reports real progress, expose
 * that progress per queue job from memory only, and never overlap: a call
 * whose callers timed out still blocks a retry until the plugin replies or
 * its process exits.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginManifest } from "@tantalar/contracts";

const IMPORTER = "dev.tantalar.capability.importer";
const LIBRARY: PluginManifest = {
  id: "dev.tantalar.plugin.library",
  version: "0.1.0",
  protocolVersion: 1,
  provides: [IMPORTER, "dev.tantalar.capability.other"],
  requires: [],
  subscriptions: [],
  entry: { command: "node plugin.js" },
};

class FakeProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  calls: Array<{ id: string; operation: string; payload: Record<string, unknown> }> = [];
  constructor(manifest: PluginManifest) {
    super();
    createInterface({ input: this.stdin }).on("line", (line) => {
      const msg = JSON.parse(line) as { id: string; op: string; payload: Record<string, unknown> };
      if (msg.op === "handshake") this.reply(msg.id, { manifest, protocolVersion: 1 });
      else if (msg.op === "call") this.calls.push({ id: msg.id, operation: String(msg.payload.operation), payload: msg.payload.payload as Record<string, unknown> });
      else this.reply(msg.id, { ok: true });
    });
  }
  send(msg: unknown): void { this.stdout.write(JSON.stringify(msg) + "\n"); }
  reply(id: string, result: unknown): void { this.send({ id, result }); }
  progress(requestId: string, phase: string, bytes: number, totalBytes: number): void {
    this.send({ op: "progress", payload: { requestId, phase, bytes, totalBytes } });
  }
  kill(): boolean {
    if (this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => this.emit("exit", 0, null));
    }
    return true;
  }
}

const spawned: FakeProc[] = [];
let nextManifest: PluginManifest = LIBRARY;

vi.mock("node:child_process", () => ({
  spawn: () => {
    const proc = new FakeProc(nextManifest);
    spawned.push(proc);
    return proc;
  },
}));

const { ServiceContainer } = await import("../apps/server/src/container.js");
const { Supervisor, IMPORT_IDLE_TIMEOUT_MS, IMPORT_PROGRESS_STALE_MS } = await import("../apps/server/src/supervisor.js");

/** Let stream data reach the readline handlers on both sides. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function track<T>(promise: Promise<T>): { settled: boolean; error?: Error; value?: T } {
  const state: { settled: boolean; error?: Error; value?: T } = { settled: false };
  promise.then((value) => { state.settled = true; state.value = value; }, (error: Error) => { state.settled = true; state.error = error; });
  return state;
}

let supervisor: InstanceType<typeof Supervisor>;
let container: InstanceType<typeof ServiceContainer>;
const documents = { get: vi.fn(), put: vi.fn(), delete: vi.fn() };

async function mountLibrary(): Promise<FakeProc> {
  nextManifest = LIBRARY;
  await supervisor.mount(LIBRARY);
  return spawned.at(-1)!;
}

function invoke(operation: string, payload: Record<string, unknown>, capability = IMPORTER): Promise<unknown> {
  return container.resolve(capability).invoke(operation, payload);
}

async function waitForCall(proc: FakeProc, count: number): Promise<FakeProc["calls"][number]> {
  await flush();
  expect(proc.calls).toHaveLength(count);
  return proc.calls[count - 1]!;
}

beforeEach(() => {
  spawned.length = 0;
  vi.clearAllMocks();
  // setImmediate stays real so stream delivery works while timers are fake.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  container = new ServiceContainer();
  supervisor = new Supervisor({
    bus: { publish: async () => undefined } as never,
    container,
    scheduler: { removeJobsFor: async () => undefined } as never,
    restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 100, backoffMultiplier: 1, windowMs: 1000, maxRestartsInWindow: 1 },
    healthIntervalMs: 24 * 60 * 60_000,
    resolveEntry: () => ({ command: "node", args: [], env: {} }),
    documents,
  });
});

afterEach(async () => {
  const stopping = supervisor.stopAll();
  await flush();
  // A crashed fake child does not exit twice; unmount then waits for its kill timer.
  await vi.advanceTimersByTimeAsync(3_000);
  await stopping;
  vi.useRealTimers();
});

it("gives a download client a minute to take a release, so a slow answer does not hide a started download", async () => {
  const client = "dev.tantalar.capability.download-client";
  nextManifest = { ...LIBRARY, id: "dev.tantalar.plugin.client", provides: [client] };
  await supervisor.mount(nextManifest);
  const proc = spawned.at(-1)!;
  const added = track(invoke("add", { itemKey: "movie" }, client)), asked = track(invoke("status", { downloadId: "one" }, client));
  const call = await waitForCall(proc, 2) && proc.calls.find(({ operation }) => operation === "add")!;
  await vi.advanceTimersByTimeAsync(59_000);
  expect([added.settled, asked.error?.message]).toEqual([false, expect.stringMatching(/timed out/)]);
  proc.reply(call.id, { value: { downloadId: "two" } });
  await flush();
  expect(added.value).toEqual({ downloadId: "two" });
});

describe("importer progress and idle timeout", () => {
  it("does not let a plugin claim a queue job through an importer call", async () => {
    const proc = await mountLibrary();
    nextManifest = { ...LIBRARY, id: "dev.tantalar.plugin.caller", provides: ["dev.tantalar.capability.caller"], requires: [IMPORTER] };
    await supervisor.mount(nextManifest);
    const caller = spawned.at(-1)!;
    caller.send({ id: "plugin-request", op: "invoke", payload: {
      capability: IMPORTER, operation: "import", payload: { jobId: "queue-1", itemKey: "movie" },
    } });
    const call = await waitForCall(proc, 1);
    expect(call.payload).toEqual({ itemKey: "movie" });
    expect(supervisor.isImportRunning("queue-1")).toBe(false);
    proc.reply(call.id, { value: {} });
    await flush();
  });

  it("keeps a progressing import alive past 30 minutes and reports in-memory progress per job", async () => {
    const proc = await mountLibrary();
    const result = track(invoke("import", { jobId: "job-1", itemKey: "m1" }));
    const call = await waitForCall(proc, 1);
    expect(supervisor.getImportProgress("job-1")).toBeUndefined();

    proc.progress(call.id, "hashing", 0, 1000);
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    proc.progress(call.id, "hashing", 1000, 1000);
    await flush();
    expect(supervisor.getImportProgress("job-1")).toEqual({ phase: "hashing", bytes: 1000, totalBytes: 1000, bytesPerSecond: 100 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(supervisor.getImportProgress("job-1")?.bytesPerSecond).toBe(50);

    // Once stalled past IMPORT_PROGRESS_STALE_MS (60s), rate drops to 0 so ETA is not held for 30 minutes.
    await vi.advanceTimersByTimeAsync(IMPORT_PROGRESS_STALE_MS);
    expect(supervisor.getImportProgress("job-1")?.bytesPerSecond).toBe(0);

    // Three 25-minute gaps: far past one 30-minute limit in total.
    for (let step = 1; step <= 3; step++) {
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      proc.progress(call.id, "copying", step * 100, 300);
      await flush();
    }
    expect(result.settled).toBe(false);
    const copying = supervisor.getImportProgress("job-1")!;
    expect(copying).toMatchObject({ phase: "copying", bytes: 300, totalBytes: 300 });
    expect(copying.bytesPerSecond).toBeCloseTo(200 / (50 * 60));

    proc.reply(call.id, { value: { done: true } });
    await flush();
    expect(result).toMatchObject({ settled: true, value: { done: true } });
    // Completion retires the progress and the job binding.
    expect(supervisor.getImportProgress("job-1")).toBeUndefined();
    // Progress is never written to durable plugin storage.
    expect(documents.put).not.toHaveBeenCalled();
  });

  it("times out 30 minutes after the last real progress; stale, invalid and foreign frames do not count", async () => {
    const proc = await mountLibrary();
    const result = track(invoke("register-existing", { jobId: "job-2" }));
    const call = await waitForCall(proc, 1);
    proc.progress(call.id, "copying", 50, 100);
    await flush();
    await vi.advanceTimersByTimeAsync(20 * 60_000);

    proc.progress(call.id, "copying", 50, 100); // no advance
    proc.progress(call.id, "copying", 40, 100); // goes back
    proc.progress(call.id, "copying", 60, 200); // total changed within the phase
    proc.progress(call.id, "hashing", 99, 100); // earlier phase
    proc.progress(call.id, "copying", 150, 100); // past the total
    proc.progress(call.id, "unpacking", 70, 100); // unknown phase
    proc.progress(call.id, "copying", -1, 100);
    proc.send({ op: "progress", payload: { requestId: call.id, phase: "copying", bytes: "90", totalBytes: 100 } });
    proc.progress("s999", "copying", 90, 100); // no such call
    proc.send({ op: "progress", payload: { phase: "copying", bytes: 90, totalBytes: 100 } }); // no request id
    await flush();
    expect(supervisor.getImportProgress("job-2")).toMatchObject({ phase: "copying", bytes: 50, totalBytes: 100 });

    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(result.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(result.error?.message).toMatch(/register-existing timed out .* without progress/);
  });

  it("rejects a silent import at the idle limit and keeps the bound of other operations", async () => {
    const proc = await mountLibrary();
    const result = track(invoke("import", { jobId: "job-3" }));
    await waitForCall(proc, 1);
    await vi.advanceTimersByTimeAsync(IMPORT_IDLE_TIMEOUT_MS - 1);
    expect(result.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(result.error?.message).toMatch(/without progress/);

    // Other importer operations keep their 10 second bound and ignore progress.
    const other = track(invoke("list-schemes", {}));
    const otherCall = await waitForCall(proc, 2);
    await vi.advanceTimersByTimeAsync(9_000);
    proc.progress(otherCall.id, "copying", 1, 10);
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(other.error?.message).toMatch(/timed out/);

    // The folders of the libraries can be on sleeping disks.
    const roots = track(invoke("configure-roots", {}));
    await waitForCall(proc, 3);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(roots.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(roots.error?.message).toMatch(/timed out/);
  });

  it("gives the copy of a duplicate to a recycle folder on another disk the time of an import", async () => {
    const proc = await mountLibrary();
    const result = track(invoke("recycle-file", { path: "/media/extra.mkv" }));
    const call = await waitForCall(proc, 1);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(result.error).toBeUndefined();
    proc.progress(call.id, "copying", 1, 10);
    await flush();
    await vi.advanceTimersByTimeAsync(IMPORT_IDLE_TIMEOUT_MS - 1);
    expect(result.settled).toBe(false);
    proc.reply(call.id, { value: { recycled: true } });
    await flush();
    expect(result.value).toEqual({ recycled: true });
  });

  it.each(["recycle-preview", "recycle-cleanup"])("waits for sleeping disks in %s", async (operation) => {
    const proc = await mountLibrary();
    const result = track(invoke(operation, { root: "/media", days: 7 }));
    const call = await waitForCall(proc, 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.settled).toBe(false);
    proc.reply(call.id, { value: { removed: 0, bytes: 0 } });
    await flush();
    expect(result.value).toEqual({ removed: 0, bytes: 0 });
  });

  it("starts no duplicate work after a timeout: joins an identical retry and refuses a different one", async () => {
    const proc = await mountLibrary();
    const first = track(invoke("import", { jobId: "job-4", itemKey: "m1", strictVerification: false }));
    const call = await waitForCall(proc, 1);
    await vi.advanceTimersByTimeAsync(IMPORT_IDLE_TIMEOUT_MS);
    expect(first.error?.message).toMatch(/without progress/);

    // The plugin still works on the original call; its progress stays visible.
    proc.progress(call.id, "copying", 10, 100);
    await flush();
    expect(supervisor.getImportProgress("job-4")).toMatchObject({ phase: "copying", bytes: 10 });

    await expect(invoke("import", { jobId: "job-4", itemKey: "m1", strictVerification: true })).rejects.toThrow(/import-in-progress/);
    await expect(invoke("register-existing", { jobId: "job-4" })).rejects.toThrow(/import-in-progress/);
    // An explicit identical retry joins the running call and sends nothing new.
    const retry = track(invoke("import", { strictVerification: false, itemKey: "m1", jobId: "job-4" }));
    await flush();
    expect(proc.calls).toHaveLength(1);

    proc.reply(call.id, { value: { method: "copy" } });
    await flush();
    expect(retry).toMatchObject({ settled: true, value: { method: "copy" } });
    expect(supervisor.getImportProgress("job-4")).toBeUndefined();

    // After real completion a new call for the job starts normally.
    const next = track(invoke("import", { jobId: "job-4" }));
    const nextCall = await waitForCall(proc, 2);
    proc.reply(nextCall.id, { value: "again" });
    await flush();
    expect(next.value).toBe("again");
  });

  it("keeps a joined retry alive only while the original call progresses", async () => {
    const proc = await mountLibrary();
    track(invoke("import", { jobId: "job-5" }));
    const call = await waitForCall(proc, 1);
    await vi.advanceTimersByTimeAsync(IMPORT_IDLE_TIMEOUT_MS);
    const retry = track(invoke("import", { jobId: "job-5" }));
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    proc.progress(call.id, "verifying", 1, 10);
    await flush();
    await vi.advanceTimersByTimeAsync(IMPORT_IDLE_TIMEOUT_MS - 1);
    expect(retry.settled).toBe(false);
    expect(proc.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(retry.error?.message).toMatch(/without progress/);
  });

  it("retires the job when the plugin process exits", async () => {
    const proc = await mountLibrary();
    const first = track(invoke("import", { jobId: "job-6" }));
    const call = await waitForCall(proc, 1);
    proc.progress(call.id, "copying", 5, 10);
    await flush();
    expect(supervisor.getImportProgress("job-6")).toBeDefined();
    proc.kill();
    await flush();
    expect(first.error?.message).toMatch(/exited during import/);
    expect(supervisor.getImportProgress("job-6")).toBeUndefined();
  });

  it("binds progress to the exact plugin process and importer request", async () => {
    const proc = await mountLibrary();
    const other: PluginManifest = { ...LIBRARY, id: "dev.tantalar.plugin.other", provides: ["dev.tantalar.capability.second"] };
    nextManifest = other;
    await supervisor.mount(other);
    const otherProc = spawned.at(-1)!;

    const result = track(invoke("import", { jobId: "job-7" }));
    const call = await waitForCall(proc, 1);
    // The same request id from another plugin is not this call.
    otherProc.progress(call.id, "copying", 5, 10);
    await flush();
    expect(supervisor.getImportProgress("job-7")).toBeUndefined();

    // A non-importer call gets no progress record, even with a job id.
    const plain = track(invoke("status", { jobId: "job-8" }, "dev.tantalar.capability.other"));
    const plainCall = await waitForCall(proc, 2);
    proc.progress(plainCall.id, "copying", 5, 10);
    await flush();
    expect(supervisor.getImportProgress("job-8")).toBeUndefined();

    proc.reply(plainCall.id, { value: 1 });
    proc.reply(call.id, { value: 2 });
    await flush();
    expect(plain.value).toBe(1);
    expect(result.value).toBe(2);
  });

  it("releases a timed-out call without a job id and never joins it", async () => {
    const proc = await mountLibrary();
    const first = track(invoke("review-import", { path: "/a" }));
    const firstCall = await waitForCall(proc, 1);
    await vi.advanceTimersByTimeAsync(IMPORT_IDLE_TIMEOUT_MS);
    expect(first.error?.message).toMatch(/without progress/);

    const second = track(invoke("review-import", { path: "/a" }));
    const secondCall = await waitForCall(proc, 2);
    expect(secondCall.id).not.toBe(firstCall.id);
    // The late reply of the released call reaches nobody.
    proc.reply(firstCall.id, { value: "late" });
    await flush();
    expect(second.settled).toBe(false);
    proc.reply(secondCall.id, { value: "fresh" });
    await flush();
    expect(second.value).toBe("fresh");
  });

  it("measures idle time on the monotonic clock, not the wall clock", async () => {
    const proc = await mountLibrary();
    const result = track(invoke("import", { jobId: "job-9" }));
    await waitForCall(proc, 1);
    vi.setSystemTime(Date.now() + 3 * 60 * 60_000); // wall clock jumps 3 hours
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(IMPORT_IDLE_TIMEOUT_MS - 60_000);
    expect(result.error?.message).toMatch(/without progress/);
  });
});
