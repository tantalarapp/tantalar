/** Saved torrent jobs during a slow add and during a VPN outage (offline memory engine). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import plugin, { setEngine } from "../plugins/torrent-native/src/plugin.js";
import { MemoryTorrentEngine } from "../plugins/torrent-native/src/engine.js";
import { makeSyntheticTorrent } from "../plugins/torrent-native/src/synthetic.js";

const CLIENT = "dev.tantalar.capability.download-client";
const RULES = "dev.tantalar.capability.torrent.tracker-rules";
interface Status { downloadId: string; state: string }
interface Stored { jobs: Record<string, { itemKey: string; paused?: boolean; done?: boolean }> }
let root: string, downloads: string, fixtures: string, docs: Map<string, unknown>, engine: MemoryTorrentEngine;
let allowDispatch = true, mounted = false;
let gate: Promise<void> | null = null;
let recoverDone = false, slowRead = false;
let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload);
const delay = (ms: number) => new Promise(done => setTimeout(done, ms));
const stored = () => (docs.get("resume-state") as Stored).jobs;
/** WebTorrent waits up to some seconds here for the metadata of a magnet. */
class SlowAddEngine extends MemoryTorrentEngine {
  override async add(input: Parameters<MemoryTorrentEngine["add"]>[0]) {
    if (gate) await gate;
    const torrent = await super.add(input);
    // The real engine finds the complete files on disk again.
    if (recoverDone) torrent.done = slowRead = true;
    return torrent;
  }
}
const add = (name: string) => {
  const torrent = makeSyntheticTorrent(fixtures, name, { fileCount: 1, fileBytes: 64 * 1024, pieceLength: 32 * 1024 });
  return client("add", { kind: "torrent", itemKey: `movie:${name}`, title: name, sourceUrl: torrent.torrentPath }) as Promise<Status>;
};
const mount = async () => { engine = new SlowAddEngine(); setEngine(engine); await plugin.mount!(ctx); mounted = true; };
const unmount = async () => { if (mounted) await plugin.unmount!(ctx); mounted = false; };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tantalar-torrent-saved-jobs-"));
  downloads = join(root, "downloads"); fixtures = join(root, "fixtures");
  mkdirSync(downloads); mkdirSync(fixtures);
  allowDispatch = true; gate = null; recoverDone = false; slowRead = false; docs = new Map();
  process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [downloads], engineMode: "webtorrent", trackerMode: "loopback", maxConcurrent: 5, progressIntervalMs: 250 });
  ctx = {
    pluginId: "dev.tantalar.plugin.torrent-native", config: {}, emit: async () => undefined, log: () => undefined,
    invoke: async () => ({ allowDispatch, health: allowDispatch ? "healthy" : "down" }),
    storage: {
      get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
      put: async (key: string, doc: unknown) => void docs.set(key, structuredClone(doc)),
      delete: async (key: string) => docs.delete(key),
    },
  } as unknown as typeof ctx;
});
afterEach(async () => { await unmount(); rmSync(root, { recursive: true, force: true }); cleanupTempDirectories(); });

describe("torrent-native saved jobs", () => {
  it("does not bring a removed torrent back when another torrent was being added", async () => {
    await mount();
    const removed = await add("RemovedMovie");
    let open!: () => void;
    gate = new Promise(done => { open = done; });
    const adding = add("SlowMagnetMovie");
    await delay(50);
    expect(await client("remove", { downloadId: removed.downloadId, keepFiles: true })).toEqual({ removed: true });
    expect(Object.values(stored()).map(job => job.itemKey)).toEqual([]);
    open(); gate = null;
    await adding;
    expect.soft(Object.values(stored()).map(job => job.itemKey)).toEqual(["movie:SlowMagnetMovie"]);
    await unmount();
    await mount();
    for (let i = 0; i < 40 && engine.list().length < 1; i++) await delay(25);
    await delay(300);
    expect(engine.list().map(torrent => torrent.name)).toEqual(["SlowMagnetMovie"]);
  }, 20_000);

  it("keeps a removal, a tracker rule and a pause that arrive together", async () => {
    // Storage of the real plugin answers over a pipe.
    const { get } = ctx.storage;
    ctx.storage.get = async (key: string) => { const found = await get(key); await delay(5); return found; };
    await mount();
    const removed = await add("RemovedTogether");
    const paused = await add("PausedTogether");
    await Promise.all([
      client("remove", { downloadId: removed.downloadId, keepFiles: true }),
      plugin.handlers[RULES]!("put-rule", { name: "Private", announceHosts: ["tracker.invalid"] }),
      client("pause", { downloadId: paused.downloadId }),
    ]);
    const saved = docs.get("resume-state") as Stored & { rules: Record<string, { name: string }> };
    expect(Object.values(saved.jobs).map(job => [job.itemKey, job.paused])).toEqual([["movie:PausedTogether", true]]);
    expect(Object.values(saved.rules).map(rule => rule.name)).toEqual(["Private"]);
  }, 20_000);
});

describe("torrent-native after a VPN outage", () => {
  it("seeds a completed torrent again after a short VPN outage", async () => {
    await mount();
    const seed = await add("SeedingMovie");
    for (let i = 0; i < 10 && engine.list()[0]!.done !== true; i++) await engine.advance(engine.list()[0]!.infoHash);
    expect(engine.list()[0]).toMatchObject({ done: true, paused: false });
    allowDispatch = false;
    await delay(700);
    expect(engine.list()[0]!.paused).toBe(true);
    allowDispatch = true;
    await delay(900);
    expect.soft(engine.list()[0]!.paused).toBe(false);
    await unmount();
    await mount();
    for (let i = 0; i < 40 && engine.list().length < 1; i++) await delay(25);
    await delay(700);
    expect(stored()[seed.downloadId]!.paused).toBe(false);
  }, 20_000);

  const outage = async (whileDown?: () => Promise<unknown>) => {
    allowDispatch = false;
    await delay(700);
    expect(engine.list().every(torrent => torrent.paused)).toBe(true);
    await whileDown?.();
    allowDispatch = true;
    await delay(900);
  };
  const running = () => engine.list().filter(torrent => !torrent.paused).map(torrent => torrent.name).sort();

  it("continues an unfinished download and saves no pause during the outage", async () => {
    await mount();
    const download = await add("UnfinishedMovie");
    await outage(async () => {
      expect(stored()[download.downloadId]!.paused).toBe(false);
      await expect(client("resume", { downloadId: download.downloadId })).rejects.toThrow(/kill switch/);
      expect(running()).toEqual([]);
    });
    expect(running()).toEqual(["UnfinishedMovie"]);
  }, 20_000);

  it("continues a download when the module restarts during the outage", async () => {
    await mount();
    await add("RestartMovie");
    allowDispatch = false;
    await delay(700);
    await unmount();
    await mount();
    await delay(400);
    expect(running()).toEqual([]);
    allowDispatch = true;
    for (let i = 0; i < 40 && running().length < 1; i++) await delay(50);
    expect(running()).toEqual(["RestartMovie"]);
  }, 20_000);

  it("keeps the pause of a person, before, during and after the check", async () => {
    await mount();
    const before = await add("PausedBefore"), during = await add("PausedDuring"), atCheck = await add("PausedAtCheck");
    await add("NotPaused");
    await client("pause", { downloadId: before.downloadId });
    // The person presses Pause while the failing check runs.
    const { invoke } = ctx;
    ctx.invoke = async () => {
      ctx.invoke = invoke;
      await client("pause", { downloadId: atCheck.downloadId });
      return { allowDispatch: false, health: "down" };
    };
    await outage(() => client("pause", { downloadId: during.downloadId }));
    expect(running()).toEqual(["NotPaused"]);
    await unmount();
    await mount();
    for (let i = 0; i < 40 && engine.list().length < 4; i++) await delay(25);
    await delay(600);
    expect(running()).toEqual(["NotPaused"]);
  }, 20_000);

  it("keeps a completed torrent paused after a restart only when a person paused it", async () => {
    await mount();
    const manual = await add("SeedPausedByPerson");
    const old = await add("SeedPausedByOldVersion");
    for (const torrent of engine.list()) for (let i = 0; i < 10 && !torrent.done; i++) await engine.advance(torrent.infoHash);
    await client("pause", { downloadId: manual.downloadId });
    await unmount();
    // An older version saved the pause of its VPN check like this.
    (docs.get("resume-state") as Stored).jobs[old.downloadId]!.paused = true;
    recoverDone = true;
    await mount();
    for (let i = 0; i < 40 && engine.list().length < 2; i++) await delay(25);
    await delay(600);
    expect(running()).toEqual(["SeedPausedByOldVersion"]);
    expect(stored()[manual.downloadId]!.paused).toBe(true);
  }, 20_000);

  it("keeps the pause of a person when a restart saves the jobs between the add and the pause", async () => {
    await mount();
    const { downloadId } = await add("SeedPausedTwice");
    const [torrent] = engine.list();
    for (let i = 0; i < 10 && !torrent!.done; i++) await engine.advance(torrent!.infoHash);
    await client("pause", { downloadId });
    recoverDone = true;
    // The first read after the add is slow, so the poll saves the jobs before the recovery continues.
    const { get } = ctx.storage;
    ctx.storage.get = async (key: string) => { const found = await get(key); if (slowRead) { slowRead = false; await delay(800); } return found; };
    for (let restart = 0; restart < 2; restart++) {
      await unmount();
      await mount();
      for (let i = 0; i < 80 && engine.list().length < 1; i++) await delay(25);
      await delay(1500);
      expect(running()).toEqual([]);
    }
  }, 30_000);

  it("pauses every torrent before it waits for an event", async () => {
    let open!: () => void;
    const opened = new Promise<void>(done => { open = done; });
    ctx.emit = async (_type: string, payload: unknown) => { if ((payload as { blocked?: string }).blocked) await opened; };
    await mount();
    await add("FirstMovie");
    await add("SecondMovie");
    allowDispatch = false;
    await delay(700);
    const left = running();
    open();
    expect(left).toEqual([]);
  }, 20_000);
});
