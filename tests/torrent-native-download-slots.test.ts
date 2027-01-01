/**
 * Torrent download slots.
 *
 * maxConcurrent limits the unfinished torrents that transfer in the engine
 * itself, not only the deterministic advance step. Seeding torrents and
 * manual pauses are never changed by the slots. The three download settings
 * are saved in plugin storage and load after a restart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import plugin, { setEngine } from "../plugins/torrent-native/src/plugin.js";
import { MemoryTorrentEngine } from "../plugins/torrent-native/src/engine.js";
import { WebTorrentEngine } from "../plugins/torrent-native/src/webtorrent-engine.js";
import { makeSyntheticTorrent } from "../plugins/torrent-native/src/synthetic.js";

const CLIENT = "dev.tantalar.capability.download-client";
const ENGINE = "dev.tantalar.capability.torrent.engine";

interface Status { downloadId: string; state: string; receivedBytes: number }
interface Stored { jobs: Record<string, { infoHash: string; paused?: boolean }> }

let root: string;
let downloads: string;
let fixtures: string;
let docs: Map<string, unknown>;
let allowDispatch = true;
let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
let mounted = false;

const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload);
const engineCap = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[ENGINE]!(operation, payload);
const status = async (downloadId: string) => (await client("status", { downloadId })) as Status;
const states = async (...ids: string[]) => Promise.all(ids.map(async id => (await status(id)).state));
const stored = () => (docs.get("resume-state") as Stored).jobs;

async function add(name: string): Promise<Status> {
  const torrent = makeSyntheticTorrent(fixtures, name, { fileCount: 2, fileBytes: 64 * 1024, pieceLength: 32 * 1024 });
  return (await client("add", { kind: "torrent", itemKey: `movie:${name}`, title: name, sourceUrl: torrent.torrentPath })) as Status;
}

function configure(config: Record<string, unknown>): void {
  process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [downloads], engineMode: "memory", ...config });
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
  root = mkdtempSync(join(tmpdir(), "tantalar-torrent-slots-"));
  downloads = join(root, "downloads");
  fixtures = join(root, "fixtures");
  mkdirSync(downloads);
  mkdirSync(fixtures);
  allowDispatch = true;
  configure({ maxConcurrent: 1 });
  docs = new Map();
  ctx = {
    pluginId: "dev.tantalar.plugin.torrent-native",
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
  await unmount();
  rmSync(root, { recursive: true, force: true });
  cleanupTempDirectories();
});

describe("torrent-native download slots", () => {
  it("holds torrents past maxConcurrent in the engine and starts the next one when a slot frees", async () => {
    await mount();
    const first = await add("SlotFirst");
    const second = await add("SlotSecond");
    // The held torrent is paused in the engine, but reports queued and is not saved as a manual pause.
    expect(await states(first.downloadId, second.downloadId)).toEqual(["queued", "queued"]);
    expect(Object.values(stored()).map(job => job.paused)).toEqual([false, false]);

    await client("advance");
    expect((await status(first.downloadId)).receivedBytes).toBeGreaterThan(0);
    expect((await status(second.downloadId)).receivedBytes).toBe(0);

    for (let i = 0; i < 4 && (await status(first.downloadId)).state !== "completed"; i++) await client("advance");
    expect((await status(first.downloadId)).state).toBe("completed");
    await client("advance");
    // The completed torrent seeds and no longer holds the slot.
    expect((await status(second.downloadId)).receivedBytes).toBeGreaterThan(0);
    expect((await status(first.downloadId)).state).toBe("completed");
  });

  it("starts waiting torrents in the moved order after a reload and never stops the running one", async () => {
    await mount();
    const [run, a, b, c] = [await add("Run"), await add("WaitA"), await add("WaitB"), await add("WaitC")].map(job => job.downloadId) as [string, string, string, string];
    await client("advance");
    expect(await engineCap("queue-order")).toEqual({ started: [run], waiting: [a, b, c] });
    await expect(engineCap("queue-move", { downloadId: c, before: a, seen: [a, b, c] })).resolves.toEqual({ moved: true, started: [run], waiting: [c, a, b] });
    expect(await states(run, c)).toEqual(["downloading", "queued"]);
    await expect(engineCap("queue-move", { downloadId: run, step: "last" })).resolves.toEqual({ moved: false, reason: "not_waiting" });
    await expect(engineCap("queue-move", { downloadId: b, step: "first", seen: [a, b, c] })).resolves.toEqual({ moved: false, reason: "order_changed" });

    await unmount();
    await mount();
    expect(await engineCap("queue-order")).toEqual({ started: [run], waiting: [c, a, b] });
    const started: string[] = [];
    for (let i = 0; i < 40 && started.length < 4; i++) {
      await client("advance");
      for (const id of [run, a, b, c]) if (!started.includes(id) && (await status(id)).receivedBytes > 0) started.push(id);
    }
    expect(started).toEqual([run, c, a, b]);
  });

  it("does not start a torrent by the old order when a move lands during the VPN check", async () => {
    await mount();
    const [run, a, b] = [await add("Run"), await add("OldNext"), await add("NewNext")].map(job => job.downloadId) as [string, string, string];
    await client("advance");
    await client("pause", { downloadId: run });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(ctx, "invoke").mockImplementationOnce(async () => { await gate; return { allowDispatch: true, health: "healthy" }; });
    const pass = client("advance");
    await engineCap("queue-move", { downloadId: b, step: "first" });
    release();
    await pass;
    expect((await status(b)).receivedBytes).toBeGreaterThan(0);
    expect((await status(a)).receivedBytes).toBe(0);
  });

  it("gives a manual pause's slot to the next torrent and keeps queue priority after resume", async () => {
    await mount();
    const first = await add("PauseFirst");
    const second = await add("PauseSecond");
    await client("advance");
    await client("pause", { downloadId: first.downloadId });
    await client("advance");
    expect(await states(first.downloadId, second.downloadId)).toEqual(["paused", "downloading"]);
    expect(stored()[first.downloadId]!.paused).toBe(true);

    // The slots never end a manual pause.
    for (let i = 0; i < 2; i++) await client("advance");
    expect((await status(first.downloadId)).state).toBe("paused");

    await client("resume", { downloadId: first.downloadId });
    // The first torrent is earlier in the queue, so it takes the only slot back.
    expect(await states(first.downloadId, second.downloadId)).toEqual(["downloading", "queued"]);
    expect(stored()[second.downloadId]!.paused).toBe(false);
  });

  it("applies a new maxConcurrent at once and keeps it after a restart", async () => {
    await mount();
    const first = await add("LiveFirst");
    const second = await add("LiveSecond");
    await client("advance");
    expect((await status(second.downloadId)).receivedBytes).toBe(0);

    const saved = { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 };
    await expect(client("set-download-settings", saved)).resolves.toEqual(saved);
    await client("advance");
    expect((await status(second.downloadId)).receivedBytes).toBeGreaterThan(0);
    await client("pause", { downloadId: first.downloadId });

    await unmount();
    configure({ maxConcurrent: 1 });
    await mount();
    await expect(client("download-settings")).resolves.toEqual(saved);
    // The manual pause survives the restart; the slot limit is the saved one.
    expect(await states(first.downloadId, second.downloadId)).toEqual(["paused", "queued"]);
    await client("advance");
    expect(await states(first.downloadId, second.downloadId)).toEqual(["paused", "downloading"]);
  });

  it("keeps a torrent queued when it was added during a poll's VPN check", async () => {
    const engine = new MemoryTorrentEngine();
    setEngine(engine);
    configure({ maxConcurrent: 1, engineMode: "webtorrent", trackerMode: "loopback", progressIntervalMs: 250 });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await mount();
      const first = await add("First");
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const check = vi.spyOn(ctx, "invoke").mockImplementationOnce(async () => {
        await gate;
        return { allowDispatch: true, health: "healthy" };
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(check).toHaveBeenCalledOnce();
      const second = await add("Second");
      release();
      await vi.advanceTimersByTimeAsync(250);
      expect((await status(second.downloadId)).state).toBe("queued");
      expect(stored()[second.downloadId]!.paused).toBe(false);
      await client("pause", { downloadId: first.downloadId });
      await vi.advanceTimersByTimeAsync(250);
      expect(engine.get(stored()[second.downloadId]!.infoHash)?.paused).toBe(false);
    } finally {
      await unmount();
      vi.useRealTimers();
    }
  });

  it("keeps held torrents stopped across repeated blocked polls with no active torrent", async () => {
    setEngine(new MemoryTorrentEngine());
    await mount();
    await add("First");
    await add("Held");
    await unmount();
    const engine = new MemoryTorrentEngine();
    setEngine(engine);
    configure({ maxConcurrent: 1, engineMode: "webtorrent", trackerMode: "loopback", progressIntervalMs: 250 });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await mount();
      await vi.waitFor(() => expect(engine.list()).toHaveLength(2));
      expect(engine.list().filter(t => !t.paused)).toHaveLength(1);
      allowDispatch = false;
      for (let poll = 0; poll < 3; poll++) {
        await vi.advanceTimersByTimeAsync(250);
        expect(engine.list().every(t => t.paused)).toBe(true);
      }
      allowDispatch = true;
      await vi.advanceTimersByTimeAsync(250);
      expect(engine.list().filter(t => !t.paused)).toHaveLength(1);
    } finally {
      await unmount();
      vi.useRealTimers();
    }
  });

  it("holds recovered torrents through the real-engine progress poll and releases them only when the VPN is up", async () => {
    // The persisted queue as a restart finds it: three unfinished torrents, none paused.
    configure({ maxConcurrent: 1 });
    await mount();
    const ids = [(await add("PollA")).downloadId, (await add("PollB")).downloadId, (await add("PollC")).downloadId];
    await unmount();

    const engine = new MemoryTorrentEngine();
    setEngine(engine);
    configure({ maxConcurrent: 2, engineMode: "webtorrent", trackerMode: "loopback", progressIntervalMs: 250 });
    await mount();
    const transferring = () => engine.list().filter(torrent => !torrent.paused).length;
    for (let i = 0; i < 40 && engine.list().length < 3; i++) await new Promise(done => setTimeout(done, 50));
    expect(engine.list()).toHaveLength(3);
    expect(transferring()).toBe(2);
    expect(await states(...ids)).toEqual(["queued", "queued", "queued"]);

    // A closed kill switch pauses transfers; a held torrent does not start then.
    allowDispatch = false;
    await client("set-download-settings", { maxConcurrent: 3, minFreeBytes: 0, maxJobBytes: 0 });
    expect(transferring()).toBe(2);
    allowDispatch = true;
    for (let i = 0; i < 20 && transferring() < 3; i++) await new Promise(done => setTimeout(done, 100));
    expect(transferring()).toBe(3);
  });
});

describe("torrent-native download settings", () => {
  it("reports deployment values, rejects invalid input, and keeps other plugin documents", async () => {
    configure({ maxConcurrent: 9, minFreeBytes: 1_000, maxJobBytes: 2_000 });
    await mount();
    await expect(client("download-settings")).resolves.toEqual({ maxConcurrent: 9, minFreeBytes: 1_000, maxJobBytes: 2_000 });
    await engineCap("configure", { downloadRoots: [downloads], trackerMode: "loopback" });
    const roots = structuredClone(docs.get("configured-download-roots"));
    const settings = structuredClone(docs.get("configured-settings"));

    const valid = { maxConcurrent: 1_000, minFreeBytes: 0, maxJobBytes: 0 };
    for (const bad of [
      { ...valid, maxConcurrent: 0 },
      { ...valid, maxConcurrent: 1_001 },
      { ...valid, minFreeBytes: -1 },
      { ...valid, maxJobBytes: 1.5 },
      { ...valid, maxJobBytes: null },
      { ...valid, trackerMode: "public" },
    ]) {
      await expect(client("set-download-settings", bad)).rejects.toThrow();
    }
    expect(docs.has("download-settings")).toBe(false);

    await expect(client("set-download-settings", valid)).resolves.toEqual(valid);
    expect(docs.get("download-settings")).toEqual(valid);
    expect(docs.get("configured-download-roots")).toEqual(roots);
    expect(docs.get("configured-settings")).toEqual(settings);
    await engineCap("configure", { trackerMode: "disabled" });
    expect(docs.get("download-settings")).toEqual(valid);
  });

  it("refuses a stale write when two admins save at once from the same settings", async () => {
    await mount();
    const expected = { maxConcurrent: 1, minFreeBytes: 0, maxJobBytes: 0 };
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

  it("applies a saved job size limit to new torrents at once", async () => {
    await mount();
    await client("set-download-settings", { maxConcurrent: 1, minFreeBytes: 0, maxJobBytes: 1024 });
    await expect(add("TooLarge")).rejects.toThrow(/exceeds quota 1024/);
  });

  it("saves download and upload speed limits, loads them after a restart, and 0 removes them", async () => {
    const limits = (download: number, upload: number) => ({
      providers: [
        { id: "peers", name: "Torrent peers", bytesPerSecond: download },
        { id: "peers-upload", name: "Torrent upload", bytesPerSecond: upload },
      ],
    });
    const downloadLimit = 3 * 1024 * 1024;
    const uploadLimit = 512 * 1024;
    await mount();
    await expect(client("speed-limits")).resolves.toEqual(limits(0, 0));
    await expect(client("set-speed-limit", { id: "peers", bytesPerSecond: downloadLimit })).resolves.toEqual(limits(downloadLimit, 0));
    await expect(client("set-speed-limit", { id: "peers-upload", bytesPerSecond: uploadLimit })).resolves.toEqual(limits(downloadLimit, uploadLimit));
    for (const bad of [
      { id: "other", bytesPerSecond: downloadLimit },
      { id: "peers", bytesPerSecond: 1 },
      { id: "peers-upload", bytesPerSecond: 1 },
      { id: "peers-upload", bytesPerSecond: null },
    ]) {
      await expect(client("set-speed-limit", bad)).rejects.toThrow();
    }
    // Separate documents: an older version refuses download settings with an unknown field.
    expect(docs.has("download-settings")).toBe(false);
    await unmount();
    await mount();
    await expect(client("speed-limits")).resolves.toEqual(limits(downloadLimit, uploadLimit));
    await expect(client("set-speed-limit", { id: "peers", bytesPerSecond: 0 })).resolves.toEqual(limits(0, uploadLimit));
    await expect(client("set-speed-limit", { id: "peers-upload", bytesPerSecond: 0 })).resolves.toEqual(limits(0, 0));
  });

  it("changes the live WebTorrent connection cap without a new client", async () => {
    const engine = new WebTorrentEngine({ trackerMode: "disabled", maxConnections: 40 });
    try {
      expect(engine.connectionLimit).toBe(40);
      engine.updateLimits({ maxConnections: 60, maxPayloadBytes: 1024 });
      expect(engine.connectionLimit).toBe(60);
      engine.updateLimits({ maxConnections: 5_000 });
      expect(engine.connectionLimit).toBe(200);
    } finally {
      await engine.destroy();
    }
  });
});
