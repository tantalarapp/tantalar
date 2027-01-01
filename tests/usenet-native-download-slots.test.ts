/**
 * Usenet download slots.
 *
 * Jobs advance independently up to the saved maxConcurrent. A long PAR2
 * repair of one job must not hold back another job at 0%. The shared NNTP
 * connection cap, queue order, manual pause, the VPN guard and the saved
 * settings stay in force.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";

const fixture = vi.hoisted(() => ({
  articles: new Map<string, string>(),
  requested: [] as string[],
  /** Per-article waits. */
  gates: new Map<string, Promise<void>>(),
  /** A wait for every article, when set. */
  hold: null as Promise<void> | null,
  inFlight: 0,
  peak: 0,
  /** The speed limiter of the last transport of each server. */
  limiters: new Map<string, { active: boolean }>(),
  repairs: 0,
  repairGate: null as Promise<void> | null,
  /** Opens every gate a test made, so unmount never waits on one. */
  openers: [] as Array<() => void>,
}));

// Production uses TLS NNTP; these tests serve legal synthetic articles from memory.
vi.mock("../plugins/usenet-native/src/nntp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/usenet-native/src/nntp.js")>();
  const { MemoryNntpTransport } = await import("../plugins/usenet-native/src/engine.js");
  class FixtureTransport extends MemoryNntpTransport {
    constructor(server: ConstructorParameters<typeof MemoryNntpTransport>[0]) {
      super(server, fixture.articles);
      fixture.limiters.set(server.name, (server as unknown as { limiter: { active: boolean } }).limiter);
    }
    override async article(messageId: string) {
      fixture.requested.push(messageId);
      fixture.inFlight += 1;
      fixture.peak = Math.max(fixture.peak, fixture.inFlight);
      try {
        await fixture.gates.get(messageId);
        await fixture.hold;
        return await super.article(messageId);
      } finally {
        fixture.inFlight -= 1;
      }
    }
  }
  return { ...actual, TlsNntpTransport: FixtureTransport };
});

// A PAR2 repair that runs until the test releases it, like a long repair of a large release.
vi.mock("../plugins/usenet-native/src/postprocess.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/usenet-native/src/postprocess.js")>();
  class SlowRepairer {
    constructor(_max: number, _min: number, private readonly reserve: import("../plugins/usenet-native/src/postprocess.js").ReservedBytes) {}
    async repair(_dir: string, targetFiles: readonly string[], signal?: AbortSignal, report?: import("../plugins/usenet-native/src/engine.js").ProgressReport) {
      await this.reserve(_dir, 64 * 1024, "repair", 70 * 1024, 0);
      report?.({ step: "rebuilding", percent: 42.7 });
      fixture.repairs += 1;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("repair aborted")), { once: true });
        if (fixture.repairGate) void fixture.repairGate.then(resolve);
        else resolve();
      });
      return { repaired: true, missingBlocks: 0, recoveredFiles: [...targetFiles], detail: "repaired" };
    }
  }
  return { ...actual, postprocessTools: { par2: "/fixture/par2", archive: null }, Par2FileRepairer: SlowRepairer };
});

import { probeStorage } from "../plugins/usenet-native/src/capacity.js";
import plugin, { setStorageProbe, setSpaceClock } from "../plugins/usenet-native/src/plugin.js";
import { encodeYenc, makeSyntheticNzb, yencBodyFor } from "../plugins/usenet-native/src/fixtures.js";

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
  connections: 2,
};

interface Status { downloadId: string; itemKey: string; state: string; receivedBytes?: number }

let root: string;
let downloads: string;
let nzbs: string;
let docs: Map<string, unknown>;
let allowDispatch = true;
let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
let mounted = false;

const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload);
const engineCap = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[ENGINE]!(operation, payload);
const status = async (downloadId: string) => (await client("status", { downloadId })) as Status;
const tick = () => new Promise(done => setTimeout(done, 20));

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>(done => { open = done; });
  fixture.openers.push(open);
  return { wait, open };
}

function release(name: string): void {
  const made = makeSyntheticNzb(nzbs, name, { fileCount: 3, fileBytes: 4 * 1024 });
  for (const [index, fileName] of made.fileNames.entries()) {
    fixture.articles.set(`<synthetic-${name}-${index + 1}@fixture.invalid>`, yencBodyFor(made.payloads, fileName));
  }
}

/** A video with one missing article and a PAR2 volume: it downloads, then needs a repair. */
function damagedRelease(name: string): void {
  const id = (n: number) => `${name}-${n}@fixture.invalid`;
  fixture.articles.set(`<${id(1)}>`, encodeYenc(randomBytes(1024), `${name}.mkv`, 1, 2));
  fixture.articles.set(`<${id(3)}>`, encodeYenc(randomBytes(512), `${name}.par2`, 1, 1));
  writeFileSync(join(nzbs, `${name}.nzb`), "<nzb>"
    + `<file subject="${name}.mkv (1/2)"><segments>`
    + `<segment bytes="1024" number="1">&lt;${id(1)}&gt;</segment>`
    + `<segment bytes="1024" number="2">&lt;${id(2)}&gt;</segment></segments></file>`
    + `<file subject="${name}.par2 (1/1)"><segments><segment bytes="512" number="1">&lt;${id(3)}&gt;</segment></segments></file>`
    + "</nzb>");
}

async function add(name: string): Promise<Status> {
  return (await client("add", { kind: "nzb", itemKey: `movie:${name}`, title: name, sourceUrl: join(nzbs, `${name}.nzb`) })) as Status;
}

/** One worker pass that does not wait for the steps it starts, like the 250 ms timer. */
function kick(): void {
  client("advance").catch(() => undefined);
}

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    kick();
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function mount(): Promise<void> {
  await plugin.mount!(ctx);
  mounted = true;
}
async function unmount(): Promise<void> {
  if (mounted) await plugin.unmount!(ctx);
  mounted = false;
}

function configure(config: Record<string, unknown>): void {
  process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [downloads], servers: [SERVER], ...config });
}

beforeEach(() => {
  // The tests drive the worker explicitly.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  root = mkdtempSync(join(tmpdir(), "tantalar-usenet-slots-"));
  downloads = join(root, "downloads");
  nzbs = join(root, "nzb");
  mkdirSync(downloads);
  mkdirSync(nzbs);
  fixture.articles.clear();
  fixture.requested.length = 0;
  fixture.gates.clear();
  fixture.hold = null;
  fixture.inFlight = 0;
  fixture.peak = 0;
  fixture.repairs = 0;
  fixture.repairGate = null;
  allowDispatch = true;
  process.env.TANTALAR_SECRET_TEST_USENET_PASSWORD = "fixture-password";
  configure({ maxConcurrent: 2 });
  docs = new Map();
  ctx = {
    pluginId: "dev.tantalar.plugin.usenet-native",
    config: {},
    emit: async () => undefined,
    log: () => undefined,
    invoke: async () => ({ allowDispatch, health: allowDispatch ? "healthy" : "down" }),
    storage: {
      get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
      put: async (key: string, doc: unknown) => void docs.set(key, structuredClone(doc)),
      delete: async (key: string) => docs.delete(key),
    },
  } as unknown as typeof ctx;
});

afterEach(async () => {
  for (const open of fixture.openers.splice(0)) open();
  fixture.hold = null;
  fixture.gates.clear();
  await unmount();
  setStorageProbe(probeStorage);
  setSpaceClock(Date.now);
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
  cleanupTempDirectories();
});

describe("usenet-native download slots", () => {
  it("keeps in-flight bytes reserved when the minimum free space changes, then checks the next pass", async () => {
    const held = gate();
    // Each of the two connections waits for an article, so the third article belongs to the next pass.
    for (const n of [1, 2]) fixture.gates.set(`<synthetic-First-${n}@fixture.invalid>`, held.wait);
    setStorageProbe(() => ({ device: 1, availableBytes: 25 * 1024 }));
    configure({ maxConcurrent: 2, minFreeBytes: 3 * 1024 });
    await mount();
    release("First");
    release("Second");
    const a = await add("First");
    const b = await add("Second");
    await until(async () => fixture.inFlight > 0, "the first request");
    expect(await status(b.downloadId)).toMatchObject({ spaceWait: { stage: "download" } });
    await client("set-download-settings", { maxConcurrent: 2, minFreeBytes: 2 * 1024, maxJobBytes: 0 });
    kick();
    await tick();
    expect(await status(b.downloadId)).toMatchObject({ spaceWait: { requiredBytes: 26 * 1024 } });
    expect(fixture.requested.some(id => id.includes("synthetic-Second"))).toBe(false);
    await client("set-download-settings", { maxConcurrent: 2, minFreeBytes: 24 * 1024, maxJobBytes: 0 });
    held.open();
    await until(async () => "spaceWait" in await status(a.downloadId), "the new reserve to stop the next pass");
  });

  it("reports a very large reserve as a valid wait", async () => {
    setStorageProbe(() => ({ device: 1, availableBytes: 25 * 1024 }));
    configure({ maxConcurrent: 1, minFreeBytes: Number.MAX_SAFE_INTEGER });
    await mount();
    release("LargeReserve");
    const job = await add("LargeReserve");
    await client("advance");
    expect(await status(job.downloadId)).toMatchObject({ spaceWait: { requiredBytes: Number.MAX_SAFE_INTEGER } });
  });

  it("holds the space of a new repair until the running step releases it", async () => {
    const repair = gate();
    fixture.repairGate = repair.wait;
    let now = 0;
    setSpaceClock(() => now);
    setStorageProbe(() => ({ device: 1, availableBytes: 70 * 1024 }));
    configure({ maxConcurrent: 2, minFreeBytes: 0 });
    await mount();
    damagedRelease("Slow");
    release("Next");
    const first = await add("Slow");
    await until(async () => fixture.repairs > 0, "the repair to start");
    const second = await add("Next");
    await client("advance");
    expect(await status(second.downloadId)).toMatchObject({ spaceWait: { stage: "download" } });
    expect(fixture.requested.some(id => id.includes("synthetic-Next"))).toBe(false);
    repair.open();
    await until(async () => (await status(first.downloadId)).state === "completed", "the repair to finish");
    now += 16_000;
    await until(async () => (await status(second.downloadId)).state === "completed", "the transfer to resume");
  });

  it("downloads a second job to completion while the first job runs a long PAR2 repair", async () => {
    const repair = gate();
    fixture.repairGate = repair.wait;
    await mount();
    damagedRelease("Batman");
    release("Clayface");
    const slow = await add("Batman");
    const fast = await add("Clayface");

    await until(async () => fixture.repairs > 0, "the repair to start");
    await until(async () => (await status(fast.downloadId)).state === "completed", "the second job to complete");
    // The repair still runs: the first job did not complete, fail or start a second repair.
    expect(fixture.repairs).toBe(1);
    expect(await status(slow.downloadId)).toMatchObject({ state: "downloading", activity: { phase: "repairing", step: "rebuilding", percent: 42.7 } });
    // Each article of the second job was fetched once.
    const clayface = fixture.requested.filter(id => id.includes("synthetic-Clayface"));
    expect(clayface).toHaveLength(3);
    expect(new Set(clayface).size).toBe(3);

    repair.open();
    await until(async () => (await status(slow.downloadId)).state === "completed", "the repaired job to complete");
    expect(fixture.repairs).toBe(1);
  });

  it("requires a free processing slot after the last article of a second transfer", async () => {
    const repair = gate();
    fixture.repairGate = repair.wait;
    configure({ maxConcurrent: 1 });
    await mount();
    damagedRelease("First");
    damagedRelease("Second");
    const a = await add("First");
    const b = await add("Second");
    await until(async () => fixture.repairs > 0, "the first repair to start");
    await until(async () => fixture.requested.includes("<Second-3@fixture.invalid>"), "the second transfer to finish");
    for (let i = 0; i < 3; i++) { kick(); await tick(); }
    expect(fixture.repairs).toBe(1);
    expect(await status(b.downloadId)).toMatchObject({ state: "queued", activity: { phase: "waiting", step: "processing" } });
    // The second job has a missing article. Changing the reserve must not charge
    // it for bytes it will never download. The repairer checks its own space.
    setStorageProbe(() => ({ device: 1, availableBytes: 512 }));
    await client("set-download-settings", { maxConcurrent: 1, minFreeBytes: 512, maxJobBytes: 0 });
    repair.open();
    for (const job of [a, b]) await until(async () => (await status(job.downloadId)).state === "completed", "completion");
    expect(fixture.repairs).toBe(2);
  });

  it("stops a repair on manual pause, keeps it paused, and resumes from the checkpoint", async () => {
    const repair = gate();
    fixture.repairGate = repair.wait;
    await mount();
    damagedRelease("Paused");
    const job = await add("Paused");
    await until(async () => fixture.repairs > 0, "the repair to start");
    await client("pause", { downloadId: job.downloadId });
    for (let i = 0; i < 5; i++) await client("advance");
    expect((await status(job.downloadId)).state).toBe("paused");
    expect(fixture.repairs).toBe(1);
    const fetched = fixture.requested.length;

    await client("resume", { downloadId: job.downloadId });
    repair.open();
    await until(async () => (await status(job.downloadId)).state === "completed", "the resumed job to complete");
    // The checkpoint kept every article: the resume repaired again without new article requests.
    expect(fixture.requested.length).toBe(fetched);
    expect(fixture.repairs).toBe(2);
  });

  it("keeps maxConcurrent downloads in queue order and applies a new limit without a restart", async () => {
    configure({ maxConcurrent: 1 });
    await mount();
    release("First");
    release("Second");
    const second1 = gate();
    fixture.gates.set("<synthetic-Second-1@fixture.invalid>", second1.wait);
    const first = await add("First");
    const second = await add("Second");
    // Queue order, not add order, decides which job gets the only slot.
    await engineCap("queue-position", { downloadId: first.downloadId, queuePosition: 10 });

    for (let i = 0; i < 5; i++) { kick(); await tick(); }
    // One step of the second job fetches up to two articles (two connections), then waits.
    expect(fixture.requested.length).toBeGreaterThan(0);
    expect(fixture.requested.every(id => id.includes("synthetic-Second-"))).toBe(true);

    await expect(client("set-download-settings", { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 }))
      .resolves.toEqual({ maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 });
    kick();
    await tick();
    // The new second slot starts the other job while the first slot still waits on its article.
    expect(fixture.requested).toContain("<synthetic-First-1@fixture.invalid>");
    expect((await status(second.downloadId)).state).toBe("downloading");

    second1.open();
    await until(async () => (await status(first.downloadId)).state === "completed"
      && (await status(second.downloadId)).state === "completed", "both jobs to complete");
  });

  it("starts waiting downloads in the moved order after a reload and never stops the running one", async () => {
    configure({ maxConcurrent: 1 });
    await mount();
    const names = ["Run", "WaitA", "WaitB", "WaitC"];
    const held = gate();
    fixture.gates.set("<synthetic-Run-3@fixture.invalid>", held.wait);
    const ids: string[] = [];
    for (const name of names) { release(name); ids.push((await add(name)).downloadId); }
    const [run, a, b, c] = ids as [string, string, string, string];
    await until(async () => (await status(run)).state === "downloading", "the first download to start");

    expect(await engineCap("queue-order")).toEqual({ started: [run], waiting: [a, b, c] });
    await expect(engineCap("queue-move", { downloadId: c, before: a, seen: [a, b, c] })).resolves.toEqual({ moved: true, started: [run], waiting: [c, a, b] });
    await expect(engineCap("queue-move", { downloadId: run, step: "last" })).resolves.toEqual({ moved: false, reason: "not_waiting" });
    await expect(engineCap("queue-move", { downloadId: b, before: a, seen: [a, b, c] })).resolves.toEqual({ moved: false, reason: "order_changed" });
    for (let i = 0; i < 3; i++) { kick(); await tick(); }
    expect(fixture.requested.every(id => id.includes("synthetic-Run-"))).toBe(true);

    fixture.gates.clear();
    held.open();
    await unmount();
    fixture.requested.length = 0;
    await mount();
    // The saved bytes of the running download keep it in front of the ones that wait.
    expect(await engineCap("queue-order")).toEqual({ started: [run], waiting: [c, a, b] });
    await until(async () => (await Promise.all(ids.map(status))).every(job => job.state === "completed"), "all downloads to complete");
    const started = [...new Set(fixture.requested.map(id => id.split("-")[1]))].filter(name => name !== "Run");
    expect(started).toEqual(["WaitC", "WaitA", "WaitB"]);
  });

  it("starts nothing by the old order while a move is saved, and changes nothing when the save fails", async () => {
    configure({ maxConcurrent: 1 });
    await mount();
    release("OldNext");
    release("NewNext");
    const old = (await add("OldNext")).downloadId;
    const next = (await add("NewNext")).downloadId;
    const put = vi.spyOn(ctx.storage, "put").mockRejectedValueOnce(new Error("disk full"));
    await expect(engineCap("queue-move", { downloadId: next, step: "first" })).rejects.toThrow(/disk full/);
    expect(await engineCap("queue-order")).toEqual({ started: [], waiting: [old, next] });

    const saving = gate();
    const save = async (key: string, doc: unknown) => { await saving.wait; docs.set(key, structuredClone(doc)); };
    put.mockImplementationOnce(save as typeof ctx.storage.put);
    const move = engineCap("queue-move", { downloadId: next, step: "first" });
    for (let i = 0; i < 3; i++) { kick(); await tick(); }
    expect(fixture.requested).toEqual([]);
    saving.open();
    await move;
    await until(async () => fixture.requested.length > 0, "a download to start");
    expect(fixture.requested[0]).toContain("synthetic-NewNext-");
  });

  it("starts no step while the VPN kill switch is closed", async () => {
    await mount();
    release("Guarded");
    const job = await add("Guarded");
    allowDispatch = false;
    await expect(client("advance")).rejects.toThrow(/kill switch/);
    expect(fixture.requested).toEqual([]);
    allowDispatch = true;
    await until(async () => (await status(job.downloadId)).state === "completed", "the job to complete");
  });

  it("shares the primary server connection cap across jobs that advance together", async () => {
    configure({ maxConcurrent: 3 });
    await mount();
    const hold = gate();
    fixture.hold = hold.wait;
    const jobs = [];
    for (const name of ["PoolA", "PoolB", "PoolC"]) {
      release(name);
      jobs.push(await add(name));
    }
    for (let i = 0; i < 5; i++) { kick(); await tick(); }
    // Three jobs hold download slots, but the server allows two connections.
    expect(fixture.peak).toBe(SERVER.connections);
    fixture.hold = null;
    hold.open();
    await until(async () => {
      const states = await Promise.all(jobs.map(job => status(job.downloadId)));
      return states.every(state => state.state === "completed");
    }, "all pooled jobs to complete");
    expect(fixture.peak).toBe(SERVER.connections);
    expect(fixture.requested).toHaveLength(9);
  });
});

describe("usenet-native download settings", () => {
  it("rejects invalid values and changes nothing", async () => {
    await mount();
    const valid = { maxConcurrent: 3, minFreeBytes: 0, maxJobBytes: 0 };
    for (const bad of [
      { ...valid, maxConcurrent: 0 },
      { ...valid, maxConcurrent: 129 },
      { ...valid, maxConcurrent: 2.5 },
      { ...valid, maxConcurrent: "3" },
      { ...valid, minFreeBytes: -1 },
      { ...valid, maxJobBytes: Number.MAX_SAFE_INTEGER + 1 },
      { maxConcurrent: 3, minFreeBytes: 0 },
      { ...valid, downloadRoots: ["/"] },
    ]) {
      await expect(client("set-download-settings", bad)).rejects.toThrow();
    }
    expect(docs.has("download-settings")).toBe(false);
    await expect(client("download-settings")).resolves.toEqual({ maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 });
  });

  it("saves the settings, keeps the server configuration, and loads them after a restart", async () => {
    await mount();
    await engineCap("configure", { servers: [SERVER] });
    const servers = structuredClone(docs.get("server-configuration"));
    const saved = { maxConcurrent: 128, minFreeBytes: 10 * 1024 ** 3, maxJobBytes: 0 };
    await expect(client("set-download-settings", saved)).resolves.toEqual(saved);
    expect(docs.get("download-settings")).toEqual(saved);
    expect(docs.get("server-configuration")).toEqual(servers);

    // A later server change keeps the download settings.
    await engineCap("configure", { servers: [{ ...SERVER, connections: 3 }] });
    expect(docs.get("download-settings")).toEqual(saved);

    await unmount();
    configure({ maxConcurrent: 4, minFreeBytes: 1, maxJobBytes: 1 });
    await mount();
    await expect(client("download-settings")).resolves.toEqual(saved);
    const config = (await engineCap("configuration-status")) as { servers: Array<{ connections: number }> };
    expect(config.servers[0]!.connections).toBe(3);
  });

  it("refuses a stale write when two admins save at once from the same settings", async () => {
    await mount();
    const expected = { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 };
    const mine = { maxConcurrent: 4, minFreeBytes: 0, maxJobBytes: 0 };
    const theirs = { maxConcurrent: 8, minFreeBytes: 1024, maxJobBytes: 0 };
    const results = await Promise.all([
      client("set-download-settings", { ...mine, expected }),
      client("set-download-settings", { ...theirs, expected }),
    ]);
    // The first queued write wins; the second sees changed settings and writes nothing.
    expect(results).toEqual([mine, { stale: true, current: mine }]);
    expect(docs.get("download-settings")).toEqual(mine);
    await expect(client("download-settings")).resolves.toEqual(mine);
    // A write without expected keeps the plain contract.
    await expect(client("set-download-settings", theirs)).resolves.toEqual(theirs);
    await expect(client("set-download-settings", { ...mine, expected: { maxConcurrent: 2 } })).rejects.toThrow();
    expect(docs.get("download-settings")).toEqual(theirs);
  });

  it("applies a saved job size limit to new grabs at once", async () => {
    await mount();
    release("Large");
    await client("set-download-settings", { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 1024 });
    await expect(add("Large")).rejects.toThrow(/exceeds quota 1024/);
    await client("set-download-settings", { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 });
    await expect(add("Large")).resolves.toMatchObject({ state: "queued" });
  });
});

describe("usenet-native speed limits", () => {
  const SECOND = { ...SERVER, id: "backup", name: "Backup", priority: 1 };
  const LIMIT = 5 * 1024 * 1024;
  const limits = (fixtureLimit: number, backupLimit: number) => ({ providers: [
    { id: "fixture", name: "Fixture", bytesPerSecond: fixtureLimit },
    { id: "backup", name: "Backup", bytesPerSecond: backupLimit },
  ] });

  it("limits one server, keeps the limit after a restart, and 0 removes it", async () => {
    configure({ servers: [SERVER, SECOND] });
    await mount();
    await expect(client("speed-limits")).resolves.toEqual(limits(0, 0));
    await expect(client("set-speed-limit", { id: "fixture", bytesPerSecond: LIMIT })).resolves.toEqual(limits(LIMIT, 0));
    // The open transport has the limit. The settings document does not: an older version reads that one.
    expect(fixture.limiters.get("Fixture")!.active).toBe(true);
    expect(fixture.limiters.get("Backup")!.active).toBe(false);
    expect(docs.has("download-settings")).toBe(false);

    await unmount();
    await mount();
    await expect(client("speed-limits")).resolves.toEqual(limits(LIMIT, 0));
    expect(fixture.limiters.get("Fixture")!.active).toBe(true);

    await expect(client("set-speed-limit", { id: "fixture", bytesPerSecond: 0 })).resolves.toEqual(limits(0, 0));
    expect(fixture.limiters.get("Fixture")!.active).toBe(false);
    expect(docs.get("speed-limits")).toEqual({ limits: {} });
  });

  it("changes the limit while a download runs", async () => {
    const held = gate();
    fixture.gates.set("<synthetic-Busy-1@fixture.invalid>", held.wait);
    await mount();
    release("Busy");
    const job = await add("Busy");
    await until(async () => fixture.inFlight > 0, "the first request");
    await client("set-speed-limit", { id: "fixture", bytesPerSecond: LIMIT });
    expect(fixture.limiters.get("Fixture")!.active).toBe(true);
    held.open();
    await until(async () => (await status(job.downloadId)).state === "completed", "the download");
  });

  it("refuses an unknown server and a value that is not a limit, and keeps the saved limits", async () => {
    await mount();
    await client("set-speed-limit", { id: "fixture", bytesPerSecond: LIMIT });
    for (const bad of [
      { id: "other", bytesPerSecond: LIMIT },
      { id: "fixture", bytesPerSecond: -1 },
      { id: "fixture", bytesPerSecond: 1_000 },
      { id: "fixture", bytesPerSecond: 200_000.5 },
      { id: "fixture", bytesPerSecond: String(LIMIT) },
      { id: "fixture" },
    ]) await expect(client("set-speed-limit", bad), JSON.stringify(bad)).rejects.toThrow();
    expect(docs.get("speed-limits")).toEqual({ limits: { fixture: LIMIT } });
  });

  it("does not use a limit that could not be saved", async () => {
    await mount();
    ctx.storage.put = async () => { throw new Error("disk full"); };
    await unmount();
    await mount();
    await expect(client("set-speed-limit", { id: "fixture", bytesPerSecond: LIMIT })).rejects.toThrow("disk full");
    expect(fixture.limiters.get("Fixture")!.active).toBe(false);
  });

  it("starts without limits when the saved document is damaged", async () => {
    docs.set("speed-limits", { limits: { fixture: "fast" } });
    await mount();
    await expect(client("speed-limits")).resolves.toEqual({ providers: [{ id: "fixture", name: "Fixture", bytesPerSecond: 0 }] });
  });

  it("clears a removed server's speed limit so a new server with the same name does not inherit it", async () => {
    configure({ servers: [SERVER, SECOND] });
    await mount();
    await expect(client("set-speed-limit", { id: "backup", bytesPerSecond: LIMIT })).resolves.toEqual(limits(0, LIMIT));
    // Remove the backup server via engine configure.
    await plugin.handlers![ENGINE]!("configure", { servers: [SERVER] });
    expect(docs.get("speed-limits")).toEqual({ limits: {} });
    // Re-add a server with the same name/id -> must start with 0 (unlimited), not the removed server's limit.
    await plugin.handlers![ENGINE]!("configure", { servers: [SERVER, { ...SECOND, host: "127.0.0.2" }] });
    await expect(client("speed-limits")).resolves.toEqual(limits(0, 0));
  });
});
