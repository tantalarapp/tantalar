/** From the search to the library with the real kernel, series and library plugins, and a fake client. */
import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import type { DownloadStatus, IndexedRelease } from "@tantalar/contracts";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";

const seriesCap = "dev.tantalar.capability.automation.series";
const usenet = "dev.tantalar.plugin.usenet-native";
let kernel: Kernel, app: Awaited<ReturnType<typeof buildServer>>, root: string, headers: Record<string, string>;
let releases: IndexedRelease[], jobs: DownloadJobStore, status: Map<string, DownloadStatus>, seriesId: string;
const manifest = (id: string, capability: string, entry: string) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides: [capability], requires: [], subscriptions: [], entry: { command: `node ${resolve(entry)}` } });
const request = (method: "GET" | "POST", url: string, payload?: unknown) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
const release = (title: string): IndexedRelease => ({ guid: title, title, kind: "nzb", downloadUrl: `https://fixture.invalid/${title}.nzb`,
  sizeBytes: 2_500_000_000, publishedAt: "2026-10-27T00:00:00Z", categories: [5000], indexerId: "fixture-indexer" });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-acquisition-import-"));
  kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", "dev.tantalar.capability.automation.movies", "plugins/movies/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.series", seriesCap, "plugins/series/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", "dev.tantalar.capability.importer", "plugins/library/dist/plugin.js"), {});
  await mkdir(join(root, "tv")); await mkdir(join(root, "downloads"), { recursive: true });
  const library = await new LibraryRepository(kernel.db).create({ name: "TV", kind: "mixed", rootPath: join(root, "tv") });
  seriesId = (await kernel.container.resolve(seriesCap).invoke("add-series", {
    name: "Dark", year: 2017, monitored: true, minimumAvailability: "announced", destinationLibraryId: library.id,
    profile: { name: "hd", preferredQualities: ["1080p"] }, episodes: [{ season: 1, episode: 1, title: "Secrets", airDate: "2017-12-01", runtimeMinutes: 51 }],
  }) as { seriesId: string }).seriesId;
  jobs = new DownloadJobStore(kernel.db);
  releases = []; status = new Map();
  kernel.container.register({ pluginId: "fixture-indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => ({ releases }) });
  // The core asks the owner plugin for its download folder before the import.
  kernel.container.register({ pluginId: usenet, capability: "dev.tantalar.capability.usenet.engine", invoke: async () => ({ downloadRoots: [join(root, "downloads")] }) });
  kernel.container.register({ pluginId: usenet, capability: "dev.tantalar.capability.download-client", invoke: async (operation, payload) => {
    if (operation === "add") {
      const downloadId = `nzb-${status.size + 1}`;
      await writeFile(join(root, "downloads", `${downloadId}.mkv`), `video of ${payload.title}`);
      status.set(downloadId, { downloadId, itemKey: String(payload.itemKey), state: "completed", progressPercent: 100, sizeBytes: 1024 });
      return { ...status.get(downloadId)!, state: "queued", progressPercent: 0 };
    }
    const id = String(payload.downloadId);
    if (operation === "status") return status.get(id);
    if (operation === "completed-files") return { files: [{ path: join(root, "downloads", `${id}.mkv`), sizeBytes: 1024 }] };
    // The client deletes only the file of the download that it removes.
    if (operation === "remove" && payload.keepFiles === false) await rm(join(root, "downloads", `${id}.mkv`));
    return { removed: true };
  } });
  const user = await kernel.auth.createUser("admin", "fixture-password", "admin");
  const session = await kernel.auth.createSession(user);
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  const shared = { auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor, container: kernel.container, ready: () => true };
  app = await buildServer({ ...shared, ops: { ...shared, dataDir: root } });
});
afterEach(async () => { await app?.close(); await kernel?.shutdown(); if (root) await rm(root, { recursive: true, force: true }); });
async function sync() {
  for (let pass = 0; pass < 3; pass++) { await kernel.scheduler.runNow("core::download-sync").catch(() => undefined); await Promise.resolve(kernel.queueOwners.drain()).catch(() => undefined); }
}

it("does not file an episode of another show as the wanted episode", async () => {
  releases = [release("Dark.Matter.S01E01.1080p.WEB.h264-GRP")];
  const searched = await request("POST", `/api/v1/acquisition/managed/series/${seriesId}/auto-search`, { episodeKey: "S01E01" });
  expect(searched.statusCode, searched.body).toBe(200);
  await sync();
  const files = await new MediaCatalogRepository(kernel.db).findByItemKey(`${seriesId}:S01E01`);
  const content = await Promise.all(files.map(file => readFile(file.path, "utf8")));
  expect({ search: searched.json(), content }).toMatchObject({ content: [] });
});

const videos = async () => (await readdir(join(root, "downloads"))).filter(name => name.endsWith(".mkv")).sort();

it("replaces a failed download, also after an outage, when a person chooses a release", async () => {
  releases = [release("Dark.S01E01.1080p.WEB-ONE"), release("Dark.S01E01.1080p.WEB-TWO")];
  const base = `/api/v1/acquisition/managed/series/${seriesId}`;
  const choose = async (title: string) => {
    const found = (await request("GET", `${base}/releases?episodeKey=S01E01`)).json().releases as Array<{ title: string; releaseId: string }>;
    return request("POST", `${base}/grab`, { episodeKey: "S01E01", releaseId: found.find(row => row.title === title)!.releaseId });
  };
  expect((await choose("Dark.S01E01.1080p.WEB-ONE")).statusCode).toBe(202);
  await jobs.markFailed((await jobs.list())[0]!.jobId, "The Usenet connection timed out or closed after retries. Retry to resume the saved download.");
  await writeFile(join(root, "downloads", "holiday.mkv"), "a file of the person");

  const second = await choose("Dark.S01E01.1080p.WEB-TWO");
  expect(second.statusCode, second.body).toBe(202);
  expect((await jobs.list()).map(job => `${job.title} ${job.state}`)).toEqual(["Dark.S01E01.1080p.WEB-TWO queued"]);
  expect(await videos()).toEqual(["holiday.mkv", "nzb-2.mkv"]);
});

it("does not say that a release is queued while another download of the title stays in the queue", async () => {
  releases = [release("Dark.S01E01.1080p.WEB-ONE"), release("Dark.S01E01.1080p.WEB-TWO")];
  const base = `/api/v1/acquisition/managed/series/${seriesId}`;
  const choose = async (title: string) => {
    const found = (await request("GET", `${base}/releases?episodeKey=S01E01`)).json().releases as Array<{ title: string; releaseId: string }>;
    return request("POST", `${base}/grab`, { episodeKey: "S01E01", releaseId: found.find(row => row.title === title)!.releaseId });
  };
  expect((await choose("Dark.S01E01.1080p.WEB-ONE")).statusCode).toBe(202);
  expect((await choose("Dark.S01E01.1080p.WEB-ONE")).statusCode).toBe(202);
  const active = await choose("Dark.S01E01.1080p.WEB-TWO");
  expect(active.statusCode, active.body).toBe(409);
  expect(active.json().error).toContain("already in Downloads: Dark.S01E01.1080p.WEB-ONE");

  const [job] = await jobs.list();
  await jobs.updateProgress(job!.jobId, { state: "completed", progressPercent: 100, warning: "Import failed: the destination is not writable." });
  const failed = await choose("Dark.S01E01.1080p.WEB-TWO");
  expect(failed.statusCode, failed.body).toBe(409);
  expect(failed.json().error).toContain("its import failed");
  // The complete download stays, so the person can retry its import.
  expect((await jobs.list()).map(row => row.title)).toEqual(["Dark.S01E01.1080p.WEB-ONE"]);
  expect(await videos()).toContain("nzb-1.mkv");
});

it("starts a failed manual download again, and removes the old one from its client", async () => {
  const add = () => request("POST", "/api/v1/queue", { kind: "usenet", title: "Holiday video", sourceUrl: "https://fixture.invalid/holiday.nzb" });
  expect((await add()).json()).toMatchObject({ created: true });
  expect((await add()).json()).toMatchObject({ created: false });
  await jobs.markFailed((await jobs.list())[0]!.jobId, "The release is incomplete.");
  expect((await add()).json()).toMatchObject({ created: true, job: { state: "queued" } });
  expect(await jobs.list()).toHaveLength(1);
  expect(await videos()).toEqual(["nzb-2.mkv"]);
});
