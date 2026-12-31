/**
 * The qBittorrent plugin against the simulated servers of tests/support/qbittorrent-server.ts, and against a real one:
 *   TEST_QBITTORRENT_URL=http://127.0.0.1:18089 TEST_QBITTORRENT_PASSWORD=... TEST_QBITTORRENT_DOWNLOADS=<its download folder, at the same path>
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DownloadJobStore, LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { GrabPipeline, toCandidate } from "../apps/server/src/acquisition/pipeline.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import { startQbittorrent, type QbittorrentVersion } from "./support/qbittorrent-server.js";

const PLUGIN = "dev.tantalar.plugin.qbittorrent";
const LIBRARY = "dev.tantalar.plugin.library";
const CLIENT = "dev.tantalar.capability.download-client";
const MOVIES = "dev.tantalar.capability.automation.movies";
const PASSWORD = "correct horse & battery";
const real = process.env.TEST_QBITTORRENT_URL;
const manifest = (id: string, provides: string[], name: string) => ({ id, version: "0.1.0", protocolVersion: 1, provides, requires: [], subscriptions: [],
  entry: { command: `node ${resolve(`plugins/${name}/dist/plugin.js`)}` } });

afterAll(cleanupTempDirectories);

describe.each<{ version: QbittorrentVersion | "real" }>([{ version: "4.6.7" }, { version: "5.1.2" }, { version: "5.3.1" }, ...(real ? [{ version: "real" as const }] : [])])("qBittorrent $version", ({ version }) => {
  let root: string, downloads: string, kernel: Kernel, indexer: Server, indexerUrl: string, torrentFile: Buffer, videoName: string, video: Buffer;
  let simulated: Awaited<ReturnType<typeof startQbittorrent>> | undefined;
  let config: Record<string, unknown>;
  const magnet = () => `magnet:?xt=urn:btih:${randomBytes(20).toString("hex")}&dn=Example`;
  const client = (operation: string, payload: Record<string, unknown> = {}) => kernel.container.resolveProvider(CLIENT, PLUGIN).invoke(operation, payload) as Promise<any>;
  const mount = (extra: Record<string, unknown> = {}) => kernel.supervisor.mount(manifest(PLUGIN, [CLIENT], "qbittorrent"), { ...config, ...extra });
  const add = (sourceUrl: string, itemKey = "movie-example") => client("add", { itemKey, title: "Example 2020 1080p", kind: "torrent", sourceUrl });
  const reaches = async (downloadId: string, state: string) => {
    await expect.poll(async () => (await client("status", { downloadId })).state, { timeout: 8_000, interval: 50 }).toBe(state);
  };

  beforeAll(async () => {
    indexer = createServer((request, response) => request.url === "/link"
      ? response.writeHead(302, { location: `magnet:?xt=urn:btih:${"c".repeat(40)}&dn=Linked` }).end()
      : request.url === "/file?key=private" ? response.end(torrentFile) : response.writeHead(404).end());
    await new Promise<void>(done => indexer.listen(0, "127.0.0.1", done));
    indexerUrl = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>(done => indexer.close(() => done())));
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "tantalar-qbittorrent-test-"));
    downloads = version === "real" ? process.env.TEST_QBITTORRENT_DOWNLOADS! : join(root, "downloads");
    mkdirSync(downloads, { recursive: true });
    mkdirSync(join(root, "movies"));
    simulated = version === "real" ? undefined : await startQbittorrent(version, { password: PASSWORD, savePath: downloads });
    config = { baseUrl: simulated?.baseUrl ?? real, username: "admin", password: simulated ? PASSWORD : process.env.TEST_QBITTORRENT_PASSWORD };
    video = randomBytes(40_000);
    videoName = `Example.2020.1080p.${randomBytes(4).toString("hex")}.mkv`;
    const pieces = Buffer.concat([0, 1, 2].map(index => createHash("sha1").update(video.subarray(index * 16_384, (index + 1) * 16_384)).digest()));
    torrentFile = Buffer.concat([Buffer.from(`d4:infod6:lengthi${video.length}e4:name${videoName.length}:${videoName}12:piece lengthi16384e6:pieces${pieces.length}:`), pieces, Buffer.from("ee")]);
    kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } },
      plugins: { set: { [LIBRARY]: { config: { sourceRoots: [downloads] } } } } } });
    kernel.scheduler.stop();
    await kernel.scheduler.drain();
    await mount();
  });
  afterEach(async () => {
    if (version === "real") for (const { downloadId } of (await client("list")).downloads) await client("remove", { downloadId });
    await kernel?.shutdown();
    await simulated?.stop();
  });

  it("adds a magnet link, pauses it, resumes it and removes it", async () => {
    const source = magnet();
    const added = await add(source, "series-example, one:S01E02");
    expect(added).toMatchObject({ itemKey: "series-example, one:S01E02", progressPercent: 0, sizeBytes: 0 });
    expect(["queued", "downloading"]).toContain(added.state);
    const { downloadId } = added;
    await client("pause", { downloadId });
    await reaches(downloadId, "paused");
    await client("resume", { downloadId });
    await reaches(downloadId, "downloading");
    expect((await client("list")).downloads).toEqual([expect.objectContaining({ downloadId })]);

    // qBittorrent has this torrent already.
    await expect(add(source)).rejects.toThrow(/qBittorrent refused this torrent/);
    await client("remove", { downloadId });
    await expect(client("status", { downloadId })).rejects.toThrow(/unknown_download/);
    // The same torrent again is a new download, because a removed one stays in the history.
    expect((await add(source)).downloadId).not.toBe(downloadId);
  }, 30_000);

  it("adds the torrent file or the magnet link behind an address, and knows its item after a restart", async () => {
    writeFileSync(join(downloads, videoName), video, { mode: 0o666 });
    const { downloadId } = await add(`${indexerUrl}/file?key=private`);
    await kernel.supervisor.unmount(PLUGIN);
    await mount();
    await reaches(downloadId, "completed");
    expect(await client("status", { downloadId })).toMatchObject({ itemKey: "movie-example", progressPercent: 100, sizeBytes: video.length, receivedBytes: video.length });
    expect(await client("completed-files", { downloadId })).toEqual({ files: [{ path: join(downloads, videoName), sizeBytes: video.length }] });
    // Files stay, unless a person asks for their deletion.
    await client("remove", { downloadId, keepFiles: true });
    expect(existsSync(join(downloads, videoName))).toBe(true);
    const again = await add(`${indexerUrl}/file?key=private`);
    await reaches(again.downloadId, "completed");
    // This file was in the folder before the download, so it is not a file of the download.
    await expect(client("remove", { downloadId: again.downloadId, keepFiles: false })).rejects.toThrow(/it did not download itself/);
    if (simulated) {
      for (const row of simulated.torrents.values()) row.downloaded = row.completed;
      await client("remove", { downloadId: again.downloadId, keepFiles: false });
    } else await client("remove", { downloadId: again.downloadId });
    expect(existsSync(join(downloads, videoName))).toBe(!simulated);

    expect(await add(`${indexerUrl}/link`)).toMatchObject({ itemKey: "movie-example" });
    await expect(add(`${indexerUrl}/gone?key=private`)).rejects.toThrow(/^unavailable: Indexer release fetch failed \(HTTP 404\)\.$/);
  }, 30_000);

  it("imports a finished download, and qBittorrent keeps its file", async () => {
    await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", [MOVIES], "movies"), {});
    await kernel.supervisor.mount(manifest(LIBRARY, ["dev.tantalar.capability.importer"], "library"), {});
    const library = await new LibraryRepository(kernel.db).create({ name: "Movies", kind: "movie", rootPath: join(root, "movies") });
    const { movieId } = await kernel.container.resolve(MOVIES).invoke("add-movie", { title: "Example", year: 2020, minimumAvailability: "announced", destinationLibraryId: library.id }) as { movieId: string };
    writeFileSync(join(downloads, videoName), video, { mode: 0o666 });
    const jobs = new DownloadJobStore(kernel.db);
    // The built-in Usenet client is also there. A torrent goes to qBittorrent when the built-in torrent client is off.
    kernel.container.register({ pluginId: "dev.tantalar.plugin.usenet-native", capability: CLIENT, invoke: async () => { throw new Error("not a torrent client"); } });
    const release = toCandidate({ guid: "one", title: "Example.2020.1080p", kind: "torrent", downloadUrl: `${indexerUrl}/file?key=private`, sizeBytes: video.length,
      publishedAt: "2026-01-01T00:00:00Z", categories: [], indexerId: "fixture", seeders: 5 });
    const dispatched = await new GrabPipeline({ bus: kernel.bus, container: kernel.container, jobs })
      .decide({ itemKey: movieId, candidates: [release], profile: { name: "any", preferredQualities: [] }, mode: "automatic" });
    expect(dispatched.grabbed).toBe(true);
    const { downloadId } = dispatched.download!;
    await reaches(downloadId, "completed");
    for (let pass = 0; pass < 3; pass++) {
      await kernel.scheduler.runNow("core::download-sync").catch(() => undefined);
      await kernel.queueOwners.drain();
    }
    const job = (await jobs.list({ includeHistory: true })).find(row => row.providerJobId === downloadId)!;
    expect(job).toMatchObject({ state: "completed", warnings: [] });
    expect(readFileSync(job.importHandoffPath!)).toEqual(video);
    expect(basename(job.importHandoffPath!)).toMatch(/^Example.*\.mkv$/);
    expect(existsSync(join(downloads, videoName))).toBe(true);
    expect(await client("status", { downloadId })).toMatchObject({ state: "completed" });
  }, 30_000);

  it("says that the sign-in is refused, and sends a wrong password one time", async () => {
    await kernel.supervisor.unmount(PLUGIN);
    await mount({ password: "wrong" });
    for (let attempt = 0; attempt < 3; attempt++) await expect(add(magnet())).rejects.toThrow(/qBittorrent refused the sign-in/);
    if (simulated) expect(simulated.signIns()).toBe(1);
    await kernel.supervisor.unmount(PLUGIN);
    await mount();
  }, 30_000);

  it("adds only one magnet link, and no other address", async () => {
    // qBittorrent reads each line as a torrent of its own, and it gets an address itself.
    for (const source of [`${magnet()}\n${indexerUrl}/file?key=private`, `${magnet()}\r${magnet()}`, ` ${indexerUrl}/file?key=private`, "ftp://192.0.2.1/a.torrent", "/etc/passwd", "bc://bt/x"]) {
      await expect(add(source)).rejects.toThrow(/^invalid_request: /);
    }
    expect((await client("list")).downloads).toEqual([]);
    expect(await add(magnet().replace("magnet:", "MAGNET:"))).toMatchObject({ itemKey: "movie-example" });
  }, 30_000);

  it.skipIf(version === "real").each([502, 404, 200])("works again after a reverse proxy answered %i in place of qBittorrent", async status => {
    await kernel.supervisor.unmount(PLUGIN);
    simulated!.setProxy(status);
    await mount();
    await expect(client("list")).rejects.toThrow(status === 200 ? /./ : /^unavailable: /);
    simulated!.setProxy();
    const { downloadId } = await add(magnet());
    // A signed-in add-on also gets the page of the proxy. The torrent is not refused then.
    simulated!.setProxy(status);
    await expect(add(magnet())).rejects.toThrow(status === 200 ? /./ : /^unavailable: /);
    simulated!.setProxy();
    expect((await client("list")).downloads).toEqual([expect.objectContaining({ downloadId })]);
  }, 30_000);

  it.skipIf(version === "real")("retries a failed download after a person corrected the cause", async () => {
    writeFileSync(join(downloads, videoName), video);
    const { downloadId } = await client("add", {
      itemKey: "movie-example",
      title: "Example 2020 1080p",
      kind: "torrent",
      sourceUrl: `${indexerUrl}/file?key=private`,
      correlationId: "qbit-fail-1",
    });
    await reaches(downloadId, "completed");
    const [row] = simulated!.torrents.values();

    Object.assign(row!, { state: "missingFiles", progress: 0 });
    expect(await client("status", { downloadId })).toMatchObject({ state: "failed", error: "qBittorrent: missingFiles" });
    // Repeated reads do not duplicate DownloadFailed events.
    await client("status", { downloadId });
    await client("list");
    const firstFailures = (await kernel.bus.read({ correlationId: "qbit-fail-1" }))
      .filter((event) => event.type === "dev.tantalar.event.download.failed");
    expect(firstFailures).toHaveLength(1);
    expect(firstFailures[0]!.payload).toMatchObject({
      downloadId,
      itemKey: "movie-example",
      state: "failed",
      error: "qBittorrent: missingFiles",
    });

    await client("retry", { downloadId });
    await reaches(downloadId, "completed");

    Object.assign(row!, { state: "error", progress: 0.2 });
    await client("list");
    const secondFailures = (await kernel.bus.read({ correlationId: "qbit-fail-1" }))
      .filter((event) => event.type === "dev.tantalar.event.download.failed");
    expect(secondFailures).toHaveLength(2);
    expect(secondFailures[1]!.payload).toMatchObject({
      downloadId,
      itemKey: "movie-example",
      state: "failed",
      error: "qBittorrent: error",
    });

    simulated!.setFull(true);
    await expect(client("retry", { downloadId })).rejects.toThrow(/did not start this download again/);
    simulated!.setFull(false);
    // The answer comes after the error is gone, so the next check of the queue does not see it.
    expect(await client("retry", { downloadId })).toMatchObject({ state: "downloading" });
    await expect(client("retry", { downloadId: "gone" })).rejects.toThrow(/unknown_download/);
  }, 30_000);

  it.skipIf(version === "real")("signs in again after qBittorrent ended the session, and leaves torrents of other programs alone", async () => {
    const { downloadId } = await add(magnet());
    simulated!.torrents.set("f".repeat(40), { hash: "f".repeat(40), name: "Other", state: "uploading", progress: 1, size: 1, completed: 1, downloaded: 1, save_path: downloads, tags: "other", category: "" });
    simulated!.endSessions();
    expect((await client("list")).downloads).toEqual([expect.objectContaining({ downloadId })]);
    expect(simulated!.signIns()).toBe(2);
    await expect(client("remove", { downloadId: "other-id", keepFiles: false })).rejects.toThrow(/unknown_download/);
    expect(simulated!.torrents.size).toBe(2);
  }, 30_000);
});
