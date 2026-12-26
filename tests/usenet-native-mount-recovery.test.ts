/**
 * Background restart recovery for usenet-native (mount timeout on a slow or
 * spun-down disk).
 *
 * When a persisted NZB lives on a slow or spun-down disk, mount() and
 * configure() must return well inside the 10 s supervisor RPC timeout while
 * non-blocking async I/O finishes restoring persisted jobs in the background.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const fixture = vi.hoisted(() => ({
  articles: new Map<string, string>(),
  readGates: new Map<string, Array<Deferred<void>>>(),
  truncateCalls: [] as Array<{ path: string; len: number }>,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      const target = typeof args[0] === "string" ? args[0] : "";
      const queue = fixture.readGates.get(target);
      const gate = queue?.shift();
      if (gate) await gate.promise;
      return actual.readFile(...args);
    }) as typeof actual.readFile,
    truncate: (async (path: Parameters<typeof actual.truncate>[0], len?: number) => {
      fixture.truncateCalls.push({ path: String(path), len: len ?? 0 });
      return actual.truncate(path, len);
    }) as typeof actual.truncate,
  };
});

vi.mock("../plugins/usenet-native/src/nntp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/usenet-native/src/nntp.js")>();
  const { MemoryNntpTransport } = await import("../plugins/usenet-native/src/engine.js");
  class FixtureTransport extends MemoryNntpTransport {
    constructor(server: ConstructorParameters<typeof MemoryNntpTransport>[0]) {
      super(server, fixture.articles);
    }
  }
  return { ...actual, TlsNntpTransport: FixtureTransport };
});

import plugin, {
  currentEngine,
  setMountRecoveryGraceMs,
} from "../plugins/usenet-native/src/plugin.js";
import { makeSyntheticNzb, yencBodyFor } from "../plugins/usenet-native/src/fixtures.js";

const CLIENT = "dev.tantalar.capability.download-client";
const ENGINE = "dev.tantalar.capability.usenet.engine";
const SERVER = {
  id: "fixture",
  name: "Fixture",
  host: "127.0.0.1",
  port: 563,
  tls: "implicit",
  username: "fixture",
  passwordEnv: "TANTALAR_SECRET_TEST_USENET_PASSWORD",
  priority: 0,
  connections: 1,
};

interface Status {
  downloadId: string;
  itemKey: string;
  state: string;
  receivedBytes?: number;
  error?: string;
}

let root: string;
let downloads: string;
let nzbs: string;
let docs: Map<string, unknown>;
let logs: string[];
let events: Array<{ type: string; payload: Record<string, unknown> }>;
let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
let mounted = false;

const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload);
const engineCap = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[ENGINE]!(operation, payload);
const status = async (downloadId: string) => (await client("status", { downloadId })) as Status;
const stored = () => (docs.get("resume-state") as { jobs: Record<string, { jobId: string; itemKey: string }>; seq: number }).jobs;

function nzb(name: string, fileCount = 1) {
  const made = makeSyntheticNzb(nzbs, name, { fileCount, fileBytes: 4 * 1024 });
  for (const [index, fileName] of made.fileNames.entries()) {
    fixture.articles.set(`<synthetic-${name}-${index + 1}@fixture.invalid>`, yencBodyFor(made.payloads, fileName));
  }
  return made;
}

function gateRead(path: string): Deferred<void> {
  const gate = deferred<void>();
  const list = fixture.readGates.get(path) ?? [];
  list.push(gate);
  fixture.readGates.set(path, list);
  return gate;
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting for background recovery condition");
}

async function mount(): Promise<void> {
  await plugin.mount!(ctx);
  mounted = true;
}

async function unmount(): Promise<void> {
  if (mounted) await plugin.unmount!(ctx);
  mounted = false;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  root = mkdtempSync(join(tmpdir(), "tantalar-usenet-bg-recovery-"));
  downloads = join(root, "downloads");
  nzbs = join(root, "nzb");
  mkdirSync(downloads);
  mkdirSync(nzbs);
  fixture.articles.clear();
  fixture.readGates.clear();
  fixture.truncateCalls.length = 0;
  setMountRecoveryGraceMs(25);
  process.env.TANTALAR_SECRET_TEST_USENET_PASSWORD = "fixture-password";
  process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [downloads], maxConcurrent: 2, servers: [SERVER] });
  docs = new Map();
  logs = [];
  events = [];
  ctx = {
    pluginId: "dev.tantalar.plugin.usenet-native",
    config: {},
    emit: async (type: string, payload: Record<string, unknown>) => {
      events.push({ type, payload });
    },
    log: (_level: string, message: string) => {
      logs.push(message);
    },
    invoke: async () => ({ allowDispatch: true }),
    storage: {
      get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
      put: async (key: string, doc: unknown) => {
        docs.set(key, structuredClone(doc));
      },
      delete: async (key: string) => docs.delete(key),
    },
  } as unknown as typeof ctx;
});

afterEach(async () => {
  for (const queue of fixture.readGates.values()) {
    for (const gate of queue) gate.resolve();
  }
  fixture.readGates.clear();
  await unmount();
  setMountRecoveryGraceMs(500);
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
  cleanupTempDirectories();
});

describe("usenet-native background mount recovery", () => {
  it("returns from mount promptly on slow disk, keeps controls safe while recovering, and completes asynchronously", async () => {
    const slow = nzb("slow-disk");
    const pausedNzb = nzb("paused-disk");
    const fast = nzb("fast-disk");
    docs.set("resume-state", {
      seq: 3,
      jobs: {
        "un-0001": {
          itemKey: "movie:slow",
          title: "Slow Disk",
          jobId: "un-0001",
          nzbPath: slow.nzbPath,
          downloadPath: join(downloads, "un-0001"),
          queuePosition: 1,
        },
        "un-0002": {
          itemKey: "movie:paused",
          title: "Paused Disk",
          jobId: "un-0002",
          nzbPath: pausedNzb.nzbPath,
          downloadPath: join(downloads, "un-0002"),
          queuePosition: 2,
          resume: {
            paused: true,
            cursor: 0,
            segmentsDone: 0,
            receivedBytes: 0,
            warnings: [],
            files: [{ fileName: pausedNzb.fileNames[0]!, bytesWritten: 0, declaredCrc: null }],
          },
        },
        "un-0003": {
          itemKey: "movie:already-failed",
          title: "Already Failed",
          jobId: "un-0003",
          nzbPath: pausedNzb.nzbPath,
          downloadPath: join(downloads, "un-0003"),
          queuePosition: 3,
          failedReason: "Previous transfer failed",
        },
      },
    });

    const slowGate = gateRead(slow.nzbPath);
    const t0 = Date.now();
    await mount();
    expect(Date.now() - t0).toBeLessThan(500);
    expect(logs.some((line) => line.includes("continuing recovery"))).toBe(true);

    // Status and list respond immediately with truthful persisted states while disk is blocked.
    expect(await status("un-0001")).toMatchObject({ downloadId: "un-0001", state: "queued" });
    expect(await status("un-0002")).toMatchObject({ downloadId: "un-0002", state: "paused" });
    expect(await status("un-0003")).toMatchObject({ downloadId: "un-0003", state: "failed", error: "Previous transfer failed" });

    // Stale previous-process engine ids were cleared so a concurrent add cannot collide on crash.
    expect(stored()["un-0001"]!.jobId).toBe("");

    // Idempotent add of the recovering item does not duplicate it.
    const dup = (await client("add", { kind: "nzb", itemKey: "movie:slow", title: "Slow Disk", sourceUrl: slow.nzbPath })) as Status;
    expect(dup.downloadId).toBe("un-0001");

    // Adding a different job on a fast disk succeeds immediately while un-0001 is still blocked.
    const addedFast = (await client("add", { kind: "nzb", itemKey: "movie:fast", title: "Fast Disk", sourceUrl: fast.nzbPath })) as Status;
    expect(addedFast.downloadId).toBe("un-0004");
    expect(stored()["un-0004"]!.jobId).toBe("un-0001");

    // Mutating controls on a recovering job fail closed cleanly instead of racing with restore.
    await expect(client("pause", { downloadId: "un-0001" })).rejects.toThrow(/still restoring/);
    await expect(client("resume", { downloadId: "un-0001" })).rejects.toThrow(/still restoring/);
    await expect(client("retry", { downloadId: "un-0001" })).rejects.toThrow(/still restoring/);
    await expect(engineCap("verify-crc", { downloadId: "un-0001" })).rejects.toThrow(/still restoring/);
    await expect(client("remove", { downloadId: "un-0001", keepFiles: false })).rejects.toThrow(/still restoring/);

    // Release the slow disk read and wait for background recovery to finish.
    slowGate.resolve();
    await waitFor(
      () => Boolean(stored()["un-0001"]?.jobId) && Boolean(stored()["un-0002"]?.jobId) && Boolean(stored()["un-0003"]?.jobId),
    );

    // All three recovered jobs got distinct engine ids that never collide with the concurrent add.
    const ids = [stored()["un-0004"]!.jobId, stored()["un-0001"]!.jobId, stored()["un-0002"]!.jobId, stored()["un-0003"]!.jobId];
    expect(new Set(ids).size).toBe(4);
    expect(events.some((e) => e.payload.downloadId === "un-0001" && e.payload.recovered === true)).toBe(true);
    expect(logs.some((line) => line.includes("background recovery finished"))).toBe(true);

    // Advance completes both the concurrent fast job and the background-recovered slow job.
    await client("advance");
    expect((await status("un-0001")).state).toBe("completed");
    expect((await status("un-0004")).state).toBe("completed");
    expect((await status("un-0002")).state).toBe("paused");
    expect((await status("un-0003")).state).toBe("failed");
  });

  it("drops a late restore cleanly if the user removes the job with keepFiles during recovery", async () => {
    const slow = nzb("remove-while-recovering");
    docs.set("resume-state", {
      seq: 1,
      jobs: {
        "un-0001": {
          itemKey: "movie:remove-me",
          title: "Remove Me",
          jobId: "un-0001",
          nzbPath: slow.nzbPath,
          downloadPath: join(downloads, "un-0001"),
          queuePosition: 1,
        },
      },
    });

    const slowGate = gateRead(slow.nzbPath);
    await mount();
    await expect(client("remove", { downloadId: "un-0001", keepFiles: true })).resolves.toEqual({ removed: true });
    expect(stored()["un-0001"]).toBeUndefined();

    slowGate.resolve();
    await new Promise((r) => setTimeout(r, 40));

    expect(stored()["un-0001"]).toBeUndefined();
    expect(currentEngine().get("un-0001")).toBeUndefined();
  });

  it("cancels in-flight background recovery promptly on unmount without later storage writes", async () => {
    const slow = nzb("unmount-while-recovering");
    docs.set("resume-state", {
      seq: 1,
      jobs: {
        "un-0001": {
          itemKey: "movie:unmount",
          title: "Unmount",
          jobId: "un-0001",
          nzbPath: slow.nzbPath,
          downloadPath: join(downloads, "un-0001"),
          queuePosition: 1,
        },
      },
    });

    const slowGate = gateRead(slow.nzbPath);
    await mount();

    let writesAfterUnmount = 0;
    const origPut = ctx.storage.put;
    ctx.storage.put = async (key: string, doc: unknown) => {
      if (!mounted) writesAfterUnmount += 1;
      return origPut(key, doc);
    };

    await unmount();
    slowGate.resolve();
    await new Promise((r) => setTimeout(r, 40));

    expect(writesAfterUnmount).toBe(0);
  });

  it("supersedes prior recovery on configure and binds cleanly to the replacement engine", async () => {
    const slow = nzb("reconfigure-while-recovering");
    docs.set("resume-state", {
      seq: 1,
      jobs: {
        "un-0001": {
          itemKey: "movie:reconfig",
          title: "Reconfig",
          jobId: "un-0001",
          nzbPath: slow.nzbPath,
          downloadPath: join(downloads, "un-0001"),
          queuePosition: 1,
        },
      },
    });

    const gen1Gate = gateRead(slow.nzbPath);
    await mount();
    const oldEngine = currentEngine();

    const gen2Gate = gateRead(slow.nzbPath);
    const t0 = Date.now();
    await engineCap("configure", { servers: [SERVER] });
    expect(Date.now() - t0).toBeLessThan(500);
    const newEngine = currentEngine();
    expect(newEngine).not.toBe(oldEngine);

    // Release generation 1 first; it must not bind or populate the new engine.
    gen1Gate.resolve();
    await new Promise((r) => setTimeout(r, 40));
    expect(newEngine.get("un-0001")).toBeUndefined();
    expect(oldEngine.get("un-0001")).toBeUndefined();

    // Release generation 2; it restores into the new engine and completes cleanly.
    gen2Gate.resolve();
    await waitFor(() => Boolean(stored()["un-0001"]?.jobId));
    expect(newEngine.get(stored()["un-0001"]!.jobId)).toBeDefined();
    await client("advance");
    expect((await status("un-0001")).state).toBe("completed");
  });

  it("cleans up the engine job and reports restore failure if saving resume-state fails during background commit", async () => {
    const slow = nzb("save-fail-bg");
    docs.set("resume-state", {
      seq: 1,
      jobs: {
        "un-0001": {
          itemKey: "movie:save-fail",
          title: "Save Fail",
          jobId: "un-0001",
          nzbPath: slow.nzbPath,
          downloadPath: join(downloads, "un-0001"),
          queuePosition: 1,
        },
      },
    });

    const slowGate = gateRead(slow.nzbPath);
    await mount();

    // Fail the background commit write after mount() has returned.
    const origPut = ctx.storage.put;
    ctx.storage.put = async (key: string, doc: unknown) => {
      if (key === "resume-state") throw new Error("disk full");
      return origPut(key, doc);
    };

    slowGate.resolve();
    await waitFor(async () => (await status("un-0001")).state === "failed");

    const current = await status("un-0001");
    expect(current.error).toMatch(/Restart restore failed/);
    expect(currentEngine().get("un-0001")).toBeUndefined();
  });

  it("does not truncate existing files when recovery is cancelled by remove(keepFiles=true) or configure", async () => {
    const slow = nzb("no-truncate-after-cancel");
    const jobDir = join(downloads, "un-0001");
    mkdirSync(jobDir, { recursive: true });
    const payloadFile = join(jobDir, slow.fileNames[0]!);
    const preserved = Buffer.alloc(4096, 0x5a);
    writeFileSync(payloadFile, preserved);
    docs.set("resume-state", {
      seq: 1,
      jobs: {
        "un-0001": {
          itemKey: "movie:keep-bytes",
          title: "Keep Bytes",
          jobId: "un-0001",
          nzbPath: slow.nzbPath,
          downloadPath: jobDir,
          queuePosition: 1,
          resume: {
            cursor: 0,
            segmentsDone: 0,
            receivedBytes: 0,
            warnings: [],
            files: [{ fileName: slow.fileNames[0]!, bytesWritten: 0, declaredCrc: null }],
          },
        },
      },
    });

    const slowGate = gateRead(slow.nzbPath);
    await mount();
    await expect(client("remove", { downloadId: "un-0001", keepFiles: true })).resolves.toEqual({ removed: true });
    slowGate.resolve();
    await new Promise((r) => setTimeout(r, 40));

    expect(fixture.truncateCalls).toEqual([]);
    expect(readFileSync(payloadFile).length).toBe(4096);
    expect(readFileSync(payloadFile)).toEqual(preserved);
  });

  it("after a completed recovery, stays read-only on disk during mount and truncates extra partial bytes only when advancing", async () => {
    const partial = nzb("defer-truncate-until-advance");
    const jobDir = join(downloads, "un-0001");
    mkdirSync(jobDir, { recursive: true });
    const payloadFile = join(jobDir, partial.fileNames[0]!);
    const extra = Buffer.alloc(4096, 0xaa);
    writeFileSync(payloadFile, extra);
    docs.set("resume-state", {
      seq: 1,
      jobs: {
        "un-0001": {
          itemKey: "movie:defer-trunc",
          title: "Defer Trunc",
          jobId: "un-0001",
          nzbPath: partial.nzbPath,
          downloadPath: jobDir,
          queuePosition: 1,
          resume: {
            cursor: 0,
            segmentsDone: 0,
            receivedBytes: 0,
            warnings: [],
            files: [{ fileName: partial.fileNames[0]!, bytesWritten: 0, declaredCrc: null }],
          },
        },
      },
    });

    await mount();
    await waitFor(() => Boolean(stored()["un-0001"]?.jobId));
    // Recovery itself never truncates kept bytes on disk.
    expect(fixture.truncateCalls).toEqual([]);
    expect(readFileSync(payloadFile)).toEqual(extra);

    // Advancing the bound download truncates the trailing bytes and writes the exact payload.
    await client("advance");
    expect(fixture.truncateCalls).toEqual([{ path: payloadFile, len: 0 }]);
    expect((await status("un-0001")).state).toBe("completed");
    expect(readFileSync(payloadFile)).toEqual(partial.payloads.get(partial.fileNames[0]!));
  });

  it("rejects concurrent retry across engine replacement without binding stale engine ids", async () => {
    const first = nzb("retry-race-a");
    const second = nzb("retry-race-b");
    await mount();
    const addedA = (await client("add", { kind: "nzb", itemKey: "movie:race-a", title: "Race A", sourceUrl: first.nzbPath })) as Status;
    const addedB = (await client("add", { kind: "nzb", itemKey: "movie:race-b", title: "Race B", sourceUrl: second.nzbPath })) as Status;

    // Gate retry's engine.add readFile for A so configure replaces the engine mid-retry.
    const retryGate = gateRead(first.nzbPath);
    const retryPromise = client("retry", { downloadId: addedA.downloadId });
    await new Promise((r) => setTimeout(r, 20));

    const configPromise = engineCap("configure", { servers: [SERVER] });
    await new Promise((r) => setTimeout(r, 20));
    retryGate.resolve();

    await expect(retryPromise).rejects.toThrow(/configuration changed|configuration is changing/i);
    await configPromise;
    await waitFor(() => Boolean(stored()[addedA.downloadId]?.jobId) && Boolean(stored()[addedB.downloadId]?.jobId));

    expect(stored()[addedA.downloadId]!.jobId).not.toBe(stored()[addedB.downloadId]!.jobId);
    expect(currentEngine().get(stored()[addedA.downloadId]!.jobId)).toBeDefined();
    expect(currentEngine().get(stored()[addedB.downloadId]!.jobId)).toBeDefined();
  });

  it("blocks concurrent add during configure config-save so no duplicate download is created", async () => {
    const item = nzb("dup-during-config");
    await mount();
    const first = (await client("add", { kind: "nzb", itemKey: "movie:dup-cfg", title: "Dup Cfg", sourceUrl: item.nzbPath })) as Status;

    const saveGate = deferred<void>();
    const origPut = ctx.storage.put;
    ctx.storage.put = async (key: string, doc: unknown) => {
      if (key === "server-configuration") await saveGate.promise;
      return origPut(key, doc);
    };

    const configPromise = engineCap("configure", { servers: [SERVER] });
    await new Promise((r) => setTimeout(r, 20));

    await expect(
      client("add", { kind: "nzb", itemKey: "movie:dup-cfg", title: "Dup Cfg", sourceUrl: item.nzbPath }),
    ).rejects.toThrow(/configuration is changing/i);

    saveGate.resolve();
    await configPromise;
    expect(Object.keys(stored())).toEqual([first.downloadId]);
  });

  it("preserves pendingRecovery when remove fails to save resume-state", async () => {
    const slow = nzb("failed-remove-save");
    docs.set("resume-state", {
      seq: 1,
      jobs: {
        "un-0001": {
          itemKey: "movie:fail-rm",
          title: "Fail Rm",
          jobId: "un-0001",
          nzbPath: slow.nzbPath,
          downloadPath: join(downloads, "un-0001"),
          queuePosition: 1,
        },
      },
    });

    const slowGate = gateRead(slow.nzbPath);
    await mount();

    const origPut = ctx.storage.put;
    let failOnce = true;
    ctx.storage.put = async (key: string, doc: unknown) => {
      if (key === "resume-state" && failOnce) {
        failOnce = false;
        throw new Error("transient write failure");
      }
      return origPut(key, doc);
    };

    await expect(client("remove", { downloadId: "un-0001", keepFiles: true })).rejects.toThrow(/transient write failure/);
    expect(stored()["un-0001"]).toBeDefined();

    // Recovery must still complete and bind the download cleanly.
    slowGate.resolve();
    await waitFor(() => Boolean(stored()["un-0001"]?.jobId));
    expect(currentEngine().get(stored()["un-0001"]!.jobId)).toBeDefined();
  });

  it("does not strand downloads in pendingRecovery if prepareRecovery save fails during configure", async () => {
    const item = nzb("prep-fail-config");
    await mount();
    const first = (await client("add", { kind: "nzb", itemKey: "movie:prep-fail", title: "Prep Fail", sourceUrl: item.nzbPath })) as Status;

    const origPut = ctx.storage.put;
    let failResume = true;
    ctx.storage.put = async (key: string, doc: unknown) => {
      if (key === "resume-state" && failResume) throw new Error("storage offline");
      return origPut(key, doc);
    };

    await engineCap("configure", { servers: [SERVER] });
    expect((await status(first.downloadId)).state).toBe("failed");

    // Once storage recovers, retry must not be permanently blocked by pendingRecovery.
    failResume = false;
    const retried = (await client("retry", { downloadId: first.downloadId })) as Status;
    expect(retried.state).toBe("queued");
    expect(currentEngine().get(stored()[first.downloadId]!.jobId)).toBeDefined();
  });
});
