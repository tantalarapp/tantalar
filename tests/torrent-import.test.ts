/** A finished torrent goes from the real torrent plugin through the core import and the real library plugin. Loopback only. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DownloadJobStore, LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

const SERIES = "dev.tantalar.capability.automation.series";
const IMPORTER = "dev.tantalar.capability.importer";
const CLIENT = "dev.tantalar.capability.download-client";
const TORRENT = "dev.tantalar.plugin.torrent-native";
const VPN = "dev.tantalar.capability.vpn-binding";
const PIECE = 16 * 1024;
const manifest = (id: string, provides: string[], entry: string, requires: string[] = []) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides, requires, subscriptions: [], entry: { command: `node ${resolve(entry)}` } });

interface Seed { readonly torrentFile: Buffer }
interface Client { seed(path: string, options: Record<string, unknown>, done: (torrent: Seed) => void): void; destroy(done: () => void): void }
interface Tracker { readonly http: { address(): { port: number } }; listen(port: number, host: string, done: () => void): void; close(done: () => void): void; on(event: string, listener: () => void): void }

let seeder: Client, tracker: Tracker, announce: string;
let kernel: Kernel, root: string, library: string, downloads: string, libraryId: string, jobs: DownloadJobStore;

beforeAll(async () => {
  const fromPlugin = createRequire(resolve("plugins/torrent-native/package.json"));
  const WebTorrent = (await import(pathToFileURL(fromPlugin.resolve("webtorrent")).href)).default as new (options: object) => Client;
  const Server = (await import(pathToFileURL(resolve("plugins/torrent-native/node_modules/bittorrent-tracker/server.js")).href)).default as new (options: object) => Tracker;
  tracker = new Server({ http: true, udp: false, ws: false, stats: false });
  tracker.on("warning", () => undefined);
  await new Promise<void>(done => tracker.listen(0, "127.0.0.1", done));
  announce = `http://127.0.0.1:${tracker.http.address().port}/announce`;
  seeder = new WebTorrent({ dht: false, tracker: {}, lsd: false, utPex: false, utp: false, webSeeds: false });
});
afterAll(async () => {
  if (seeder) await new Promise<void>(done => seeder.destroy(done));
  if (tracker) await new Promise<void>(done => tracker.close(done));
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-torrent-import-"));
  library = join(root, "tv");
  downloads = join(root, "downloads");
  await mkdir(library);
  await mkdir(downloads);
  kernel = await boot({ env: {}, skipConfigPlugins: true,
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.series", [SERIES], "plugins/series/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", [IMPORTER], "plugins/library/dist/plugin.js"), {});
  kernel.container.register({ pluginId: "fixture-vpn", capability: VPN,
    invoke: async () => ({ allowDispatch: true, health: "healthy" }) });
  await kernel.supervisor.mount(manifest(TORRENT, [CLIENT, "dev.tantalar.capability.torrent.engine"], "plugins/torrent-native/dist/plugin.js", [VPN]),
    { downloadRoots: [downloads], engineMode: "webtorrent", trackerMode: "loopback", progressIntervalMs: 250, minFreeBytes: 0 });
  libraryId = (await new LibraryRepository(kernel.db).create({ name: "TV", kind: "series", rootPath: library })).id;
  jobs = new DownloadJobStore(kernel.db);
});
afterEach(async () => {
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

const client = (operation: string, payload: Record<string, unknown> = {}) => kernel.container.resolveProvider(CLIENT, TORRENT).invoke(operation, payload);
const video = (bytes: number, fill: number) => Buffer.alloc(bytes, fill);

/** Seed these files, download them with the torrent plugin, and wait for the end of the download. */
async function finishedTorrent(name: string, files: Record<string, Buffer>) {
  const { seriesId } = await kernel.container.resolve(SERIES).invoke("add-series", { name: "Example Show", monitorMode: "all",
    minimumAvailability: "announced", destinationLibraryId: libraryId, episodes: [{ season: 1, episode: 1, title: "Pilot", airDate: "2020-01-01" }] }) as { seriesId: string };
  const source = join(root, "seed", name);
  await mkdir(source, { recursive: true });
  for (const [file, data] of Object.entries(files)) await writeFile(join(source, file), data);
  const seed = await new Promise<Seed>(done => seeder.seed(source, { name, announce: [announce], pieceLength: PIECE, private: true }, done));
  const metainfo = join(root, `${name}.torrent`);
  await writeFile(metainfo, seed.torrentFile);
  const itemKey = `${seriesId}:S01E01`;
  const { downloadId } = await client("add", { kind: "torrent", itemKey, title: name, sourceUrl: metainfo }) as { downloadId: string };
  const deadline = Date.now() + 15_000;
  while ((await client("status", { downloadId }) as { state: string }).state !== "completed") {
    if (Date.now() > deadline) throw new Error("the torrent did not finish");
    await new Promise(done => setTimeout(done, 50));
  }
  await jobs.create({ itemKey, title: name, source: "torrent", providerPluginId: TORRENT, providerJobId: downloadId,
    sourceRef: `sha256:${"1".repeat(64)}`, sizeBytes: 1024 });
  return downloadId;
}

async function imported(downloadId: string) {
  for (let pass = 0; pass < 3; pass++) {
    await kernel.scheduler.runNow("core::download-sync").catch(() => undefined);
    await kernel.queueOwners.drain();
  }
  const job = (await jobs.list({ includeHistory: true })).find(row => row.providerJobId === downloadId)!;
  return { state: job.state, warnings: job.warnings, path: job.importHandoffPath };
}

describe("import of a finished torrent", () => {
  it("puts the video in the library and keeps the files that seed", async () => {
    const data = video(3 * PIECE + 100, 7);
    const id = await finishedTorrent("Example.Show.S01E01.1080p.WEB-DL.H264-GRP", { "episode.mkv": data });
    const result = await imported(id);
    expect(result).toMatchObject({ state: "completed", warnings: [] });
    expect(relative(library, result.path!)).toMatch(/^Example Show.*S01E01.*\.mkv$/);
    expect(await readFile(result.path!)).toEqual(data);
    const seeding = join(downloads, "Example.Show.S01E01.1080p.WEB-DL.H264-GRP", "episode.mkv");
    expect(await readFile(seeding)).toEqual(data);
    expect(await client("status", { downloadId: id })).toMatchObject({ state: "completed" });
  }, 30_000);

  it("does not import a file outside the download folders", async () => {
    const name = "Example.Show.S01E01.720p.WEB-DL.H264-GRP";
    const id = await finishedTorrent(name, { "episode.mkv": video(3 * PIECE + 100, 7) });
    // Another program replaces the folder of the torrent with a link to a folder elsewhere.
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "episode.mkv"), "private");
    await rm(join(downloads, name), { recursive: true });
    await symlink(outside, join(downloads, name));
    const result = await imported(id);
    expect(result.path).toBeNull();
    expect(result.warnings).toHaveLength(1);
    expect(existsSync(join(library, "Example Show"))).toBe(false);
    // The importer refused the path. It did not stop earlier.
    await expect(kernel.container.resolve(IMPORTER).invoke("import", { itemKey: "x", title: "x", kind: "movie", destinationRoot: library,
      sourcePath: join(downloads, name, "episode.mkv") })).rejects.toThrow(/outside configured roots/);
  }, 30_000);

  it.each([
    { layout: "one file", files: { "episode.mkv": video(4 * PIECE, 7) } },
    // The padding file starts on a piece boundary, as in a padded torrent.
    { layout: "several files", files: { "a-episode.mkv": video(4 * PIECE, 7), "b-notes.txt": video(PIECE + 5, 1) } },
    { layout: "full pieces only", files: { "a-notes.txt": video(PIECE, 1), "b-episode.mkv": video(4 * PIECE, 7), "c-notes.txt": video(PIECE, 2) } },
  ])("imports a video that ends exactly on a piece boundary in a torrent of $layout", async ({ layout, files }) => {
    const id = await finishedTorrent(`Example.Show.S01E01.1080p-${layout.replaceAll(" ", ".")}`, files as Record<string, Buffer>);
    const completed = await client("completed-files", { downloadId: id }) as { files: Array<{ path: string; sizeBytes: number }> };
    expect(completed.files.map(file => file.sizeBytes).sort()).toEqual(Object.values(files).map(data => data.length).sort());
    const result = await imported(id);
    expect(result).toMatchObject({ state: "completed", warnings: [] });
    expect((await readFile(result.path!)).length).toBe(4 * PIECE);
  }, 30_000);
});
