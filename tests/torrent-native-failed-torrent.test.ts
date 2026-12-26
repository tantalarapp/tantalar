/** A torrent that WebTorrent destroyed on a disk error, with the real engine, offline (loopback, no peers). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import plugin, { currentEngine } from "../plugins/torrent-native/src/plugin.js";
import { makeSyntheticTorrent, type SyntheticTorrent } from "../plugins/torrent-native/src/synthetic.js";

type Native = { infoHash: string; _destroy(error: Error): void; _onStore(): void };
const fromPlugin = createRequire(resolve("plugins/torrent-native/package.json"));
const NativeTorrent = fromPlugin(resolve(fromPlugin.resolve("webtorrent"), "../lib/torrent.js")) as { prototype: Native };
const natives: Native[] = [];
const onStore = NativeTorrent.prototype._onStore;
NativeTorrent.prototype._onStore = function (this: Native) { natives.push(this); return onStore.call(this); };

const CLIENT = "dev.tantalar.capability.download-client";
interface Status { downloadId: string; state: string; receivedBytes: number; error?: string }
let root: string, downloads: string, fixtures: string, docs: Map<string, unknown>;
let allowDispatch = true;
let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
let mounted = false;
const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload);
const status = async (downloadId: string) => (await client("status", { downloadId })) as Status;
const delay = (ms: number) => new Promise(done => setTimeout(done, ms));

async function add(name: string): Promise<Status> {
  const torrent = makeSyntheticTorrent(fixtures, name, { fileCount: 1, fileBytes: 64 * 1024, pieceLength: 16 * 1024, announceUrls: ["http://127.0.0.1:1/announce"] });
  return (await client("add", { kind: "torrent", itemKey: `movie:${name}`, title: name, sourceUrl: torrent.torrentPath })) as Status;
}
const mount = async () => { await plugin.mount!(ctx); mounted = true; };
const unmount = async () => { if (mounted) await plugin.unmount!(ctx); mounted = false; };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tantalar-failed-torrent-"));
  downloads = join(root, "downloads"); fixtures = join(root, "fixtures");
  mkdirSync(downloads); mkdirSync(fixtures);
  allowDispatch = true;
  process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [downloads], engineMode: "webtorrent", trackerMode: "loopback", maxConcurrent: 5, progressIntervalMs: 250 });
  docs = new Map();
  ctx = {
    pluginId: "dev.tantalar.plugin.torrent-native", config: {},
    emit: async () => undefined, log: () => undefined,
    invoke: async () => ({ allowDispatch, health: allowDispatch ? "healthy" : "down" }),
    storage: {
      get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
      put: async (key: string, doc: unknown) => void docs.set(key, structuredClone(doc)),
      delete: async (key: string) => docs.delete(key),
    },
  } as unknown as typeof ctx;
});
afterEach(async () => { await unmount(); rmSync(root, { recursive: true, force: true }); cleanupTempDirectories(); });

/** The same call that WebTorrent makes when a piece cannot be written (ENOSPC, EIO, EACCES). */
async function fail(infoHash: string): Promise<void> {
  natives.findLast(torrent => torrent.infoHash === infoHash)!._destroy(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));
  await delay(300);
}
function writePayload(torrent: SyntheticTorrent): string[] {
  return Object.entries(torrent.payloads).map(([path, bytes]) => {
    const target = join(downloads, torrent.name, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    return target;
  });
}
const fixture = (name: string) => makeSyntheticTorrent(fixtures, name, { fileCount: 2, fileBytes: 60 * 1024, pieceLength: 16 * 1024, announceUrls: ["http://127.0.0.1:1/announce"] });
const addFixture = (torrent: SyntheticTorrent, itemKey = `movie:${torrent.name}`, title = torrent.name) =>
  client("add", { kind: "torrent", itemKey, title, sourceUrl: torrent.torrentPath }) as Promise<Status>;
async function until(downloadId: string, state: string): Promise<void> {
  for (let i = 0; i < 50 && (await status(downloadId)).state !== state; i++) await delay(100);
  expect((await status(downloadId)).state).toBe(state);
}

describe("a torrent that failed with a disk error", () => {
  it("can be retried and removed", async () => {
    await mount();
    const added = await add("DiskFullMovie");
    await fail(currentEngine().list()[0]!.infoHash);
    expect((await status(added.downloadId)).state).toBe("failed");
    const retried = await client("retry", { downloadId: added.downloadId }) as Status;
    expect.soft(retried.state).not.toBe("failed");
    await expect(client("remove", { downloadId: added.downloadId, keepFiles: true })).resolves.toEqual({ removed: true });
  }, 20_000);

  it("continues from the files on disk after a retry", async () => {
    await mount();
    const torrent = fixture("RetryMovie");
    const added = await addFixture(torrent);
    await fail(torrent.infoHash);
    writePayload(torrent);
    await client("retry", { downloadId: added.downloadId });
    await until(added.downloadId, "completed");
    expect((await client("completed-files", { downloadId: added.downloadId }) as { files: unknown[] }).files).toHaveLength(2);
  }, 20_000);

  it("stays paused when a person pauses it while the files are checked after a retry", async () => {
    await mount();
    const torrent = fixture("PausedRetryMovie");
    const added = await addFixture(torrent);
    await fail(torrent.infoHash);
    await client("retry", { downloadId: added.downloadId });
    await client("pause", { downloadId: added.downloadId });
    await delay(700);
    expect((await status(added.downloadId)).state).toBe("paused");
    expect((natives.at(-1) as unknown as { paused: boolean }).paused).toBe(true);
  }, 20_000);

  it("starts again when the same release is added again", async () => {
    await mount();
    const torrent = fixture("AgainMovie");
    const added = await addFixture(torrent);
    await fail(torrent.infoHash);
    const again = await addFixture(torrent, undefined, "AgainMovie from another indexer");
    expect(again.downloadId).toBe(added.downloadId);
    expect(again.state).not.toBe("failed");
  }, 20_000);

  it("does not block another release of the same film", async () => {
    await mount();
    const first = await addFixture(fixture("FirstRelease"), "movie:one");
    await fail(currentEngine().list()[0]!.infoHash);
    const second = await addFixture(fixture("SecondRelease"), "movie:one");
    expect(second.downloadId).not.toBe(first.downloadId);
    expect(second.state).not.toBe("failed");
  }, 20_000);

  it("deletes only its own files when it is removed with its data", async () => {
    await mount();
    const torrent = fixture("DeleteMovie");
    const added = await addFixture(torrent);
    const own = writePayload(torrent);
    const foreign = join(downloads, torrent.name, "data", "file-of-another-job.mkv");
    writeFileSync(foreign, "keep");
    const neighbour = fixture("NeighbourMovie");
    await addFixture(neighbour);
    const neighbourFiles = writePayload(neighbour);
    await fail(torrent.infoHash);
    await expect(client("remove", { downloadId: added.downloadId, keepFiles: false })).resolves.toEqual({ removed: true });
    expect(own.filter(path => existsSync(path))).toEqual([]);
    expect(readFileSync(foreign, "utf8")).toBe("keep");
    expect(neighbourFiles.every(path => existsSync(path))).toBe(true);
    await expect(status(added.downloadId)).rejects.toThrow(/unknown download/);
  }, 20_000);

  it("keeps a file that another torrent also uses", async () => {
    await mount();
    // Two different releases with the same folder and file names. Neither wrote a file yet when they were added.
    const one = fixture("SharedName");
    const first = await addFixture(one, "movie:first");
    const two = makeSyntheticTorrent(join(fixtures, "other"), "SharedName", { fileCount: 1, fileBytes: 32 * 1024, pieceLength: 16 * 1024, announceUrls: ["http://127.0.0.1:1/announce"] });
    await addFixture(two, "movie:second");
    const [shared, own] = writePayload(one);
    await fail(one.infoHash);
    await client("remove", { downloadId: first.downloadId, keepFiles: false });
    expect(existsSync(shared!)).toBe(true);
    expect(existsSync(own!)).toBe(false);
  }, 20_000);
});
