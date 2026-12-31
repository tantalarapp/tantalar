/** The labels of a release name stay with the imported file when the file name has none of them. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

const MOVIES = "dev.tantalar.capability.automation.movies", IMPORTER = "dev.tantalar.capability.importer", SERVING = "dev.tantalar.capability.serving";
const OWNER = "dev.tantalar.core.file-sources.v1";
const REMUX = "Fixture.Film.2024.2160p.UHD.BluRay.REMUX.HEVC-GRP", WEB = "Fixture.Film.2024.2160p.WEB-DL.H264-GRP";

let kernel: Kernel, root: string, films: string, libraryId: string, movieId: string, url: string, headers: Record<string, string>;
let jobs: DownloadJobStore, sources: Map<string, string>, keys: Map<string, string>, sequence: number;

async function start() {
  kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { server: { port: 0 }, database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  for (const [name, capability, config] of [["movies", MOVIES, {}], ["library", IMPORTER, {}], ["serving", SERVING, { stateFile: join(root, "serving.json") }]] as const) {
    await kernel.supervisor.mount({ id: `dev.tantalar.plugin.${name}`, version: "0.1.0", protocolVersion: 1, provides: [capability], requires: [], subscriptions: [],
      entry: { command: `node ${resolve(`plugins/${name}/dist/plugin.js`)}` } }, config);
  }
  jobs = new DownloadJobStore(kernel.db);
  kernel.container.register({ pluginId: "fixture-client", capability: "dev.tantalar.capability.download-client", invoke: async (operation, payload) => {
    const id = String(payload.downloadId);
    if (operation === "status") return { downloadId: id, itemKey: keys.get(id), state: "completed", progressPercent: 100, sizeBytes: 1024 };
    if (operation === "completed-files") return { files: [{ path: sources.get(id), sizeBytes: 1024 }] };
    if (operation === "remove") return { removed: true };
    throw new Error(`Unexpected client operation ${operation}`);
  } });
  url = await kernel.listen("127.0.0.1", 0);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-file-sources-"));
  films = join(root, "films");
  await mkdir(films);
  await mkdir(join(root, "downloads"));
  sources = new Map();
  keys = new Map();
  sequence = 0;
  await start();
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-sources-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken, "content-type": "application/json" };
  libraryId = (await new LibraryRepository(kernel.db).create({ name: "Films", kind: "movie", rootPath: films })).id;
  // The importer reads finished downloads only below a known folder. No test scans this one.
  await new LibraryRepository(kernel.db).create({ name: "Downloads", kind: "movie", rootPath: join(root, "downloads") });
  movieId = (await kernel.container.resolve(MOVIES).invoke("add-movie", { title: "Fixture Film", year: 2024, minimumAvailability: "announced", destinationLibraryId: libraryId }) as { movieId: string }).movieId;
});
afterEach(async () => {
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

const get = async (path: string) => {
  const response = await fetch(`${url}/api/v1${path}`, { headers });
  expect(response.status).toBe(200);
  return await response.json() as Record<string, any>;
};
const scan = async () => { const response = await fetch(`${url}/api/v1/libraries/${libraryId}/rescan`, { method: "POST", headers, body: "{}" }); expect(response.status).toBe(200); };
const rows = () => new MediaCatalogRepository(kernel.db).listByLibrary(libraryId);
/** The labels of the only file in the catalog. */
const labels = async () => {
  const { items } = await get("/catalog/page");
  expect(items).toHaveLength(1);
  return { remux: items[0].bluRayRemux, codec: items[0].videoCodec };
};
const ALL = { remux: true, codec: "hevc" }, NONE = { remux: undefined, codec: undefined };
/** The state of a file that an earlier version imported. */
const forget = async () => {
  await kernel.db.deleteFrom("plugin_documents").where("pluginId", "=", OWNER).execute();
  await kernel.shutdown();
  await start();
};

async function download(title: string, video = false) {
  const id = `download-${++sequence}`, source = join(root, "downloads", `${id}.mkv`);
  if (video) execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=32x32:r=5:d=2", "-c:v", "mpeg4", source]);
  else await writeFile(source, `${title}:${id}`);
  sources.set(id, source);
  keys.set(id, movieId);
  await jobs.create({ itemKey: movieId, title, source: "usenet", providerPluginId: "fixture-client", providerJobId: id, sourceRef: `sha256:${String(sequence).padStart(64, "0")}`, sizeBytes: 1024 });
  for (let pass = 0; pass < 3; pass++) {
    await kernel.scheduler.runNow("core::download-sync").catch(() => undefined);
    await kernel.queueOwners.drain();
  }
  const job = (await jobs.list({ includeHistory: true })).find(row => row.providerJobId === id)!;
  expect(job.warnings).toEqual([]);
  return job.importHandoffPath!;
}

describe("labels of an imported release", () => {
  it("stay after the default file name, a scan and a restart", async () => {
    const path = await download(REMUX);
    expect(basename(path)).not.toMatch(/remux|hevc/i);
    expect(await labels()).toEqual(ALL);
    expect((await get("/catalog/page?bluRayRemux=true")).total).toBe(1);
    expect((await get("/library?explorer=1&filter_bluRayRemux=true&filter_videoCodec=hevc")).total).toBe(1);
    await scan();
    expect(await labels()).toEqual(ALL);
    await kernel.shutdown();
    await start();
    expect(await labels()).toEqual(ALL);
  });

  it("follow the file to a new name", async () => {
    // The scan knows a renamed file from its measurement. That also shows a third format, which wins over the release name.
    const path = await download(REMUX, true);
    // A library that loses its only file can be on an absent disk, so another file stays.
    await writeFile(join(films, "Another Film (2020).mkv"), "another film file");
    await scan();
    // One new name keeps the title. The other one has no title, so the scan compares two rows of the file.
    for (const name of ["Fixture Film (2024) new.mkv", "Other words.mkv"]) {
      const current = (await rows()).find(row => row.itemKey === movieId)!.path;
      await rename(current, join(dirname(path), name));
      await scan();
      const files = (await get("/catalog/page")).items as Array<Record<string, any>>;
      expect(files).toHaveLength(2);
      expect(files.filter(item => item.bluRayRemux).map(item => [basename(item.path), item.itemKey, item.videoCodec])).toEqual([[name, movieId, undefined]]);
    }
  });

  it("leave a file that another file replaced under the same name", async () => {
    const path = await download(REMUX);
    await rm(path);
    await writeFile(path, "another film file");
    await scan();
    expect(await labels()).toEqual(NONE);
    expect(await kernel.db.selectFrom("plugin_documents").select("docKey").where("pluginId", "=", OWNER).execute()).toEqual([]);
  });

  it("change with an import that replaces the file", async () => {
    await download("Fixture.Film.2024.1080p.BluRay.REMUX.HEVC-GRP");
    expect(await labels()).toEqual(ALL);
    await download(WEB);
    expect(await labels()).toEqual({ remux: undefined, codec: "h264" });
  });
});

describe("a file that an earlier version imported", () => {
  it("gets the labels of its download at the next scan", async () => {
    await download(REMUX);
    await forget();
    expect(await labels()).toEqual(NONE);
    await scan();
    expect(await labels()).toEqual(ALL);
  });

  it("gets none when the file changed after the import", async () => {
    const path = await download(REMUX);
    await forget();
    const { atime, mtime } = await stat(path);
    await rm(path);
    await writeFile(path, "another film file");
    await utimes(path, atime, mtime);
    await scan();
    expect(await labels()).toEqual(NONE);
  });

  it("gets none from an older download of the same title and path", async () => {
    const path = await download(REMUX);
    await rm(path);
    await kernel.db.deleteFrom("media_catalog").execute();
    const second = await download("Fixture.Film.2024.2160p.WEB-DL-GRP");
    expect(second).toBe(path);
    await forget();
    await scan();
    expect(await labels()).toEqual(NONE);
  });

  it("gets none for a file that no import made, also with a second name of the same bytes", async () => {
    const path = await download(REMUX);
    await link(path, join(films, "Unknown words.mkv"));
    await forget();
    await scan();
    const { items } = await get("/catalog/page?bluRayRemux=true");
    expect(items.map((item: { path: string }) => item.path)).toEqual([path]);
  });
});

it("knows without a read if a copy still has the bytes of its import", async () => {
  const sourcePath = join(root, "downloads", "copy.mkv"), importer = kernel.container.resolve(IMPORTER);
  await writeFile(sourcePath, "copied film file");
  await importer.invoke("configure-roots", { importRoots: [films], sourceRoots: [join(root, "downloads")] });
  const { destinationPath: path, sourceHash, method } = await importer.invoke("import", { itemKey: movieId, sourcePath, destinationRoot: films, quality: "2160p",
    title: "Fixture Film", kind: "movie", year: 2024, mode: "copy" }) as { destinationPath: string; sourceHash: string; method: string };
  expect(method).toBe("copy");
  const holds = async (hash = sourceHash) => (await importer.invoke("holds-import", { path, sourceHash: hash }) as { holds: boolean }).holds;
  expect(await holds()).toBe(true);
  expect(await holds("0".repeat(64))).toBe(false);
  await writeFile(path, "another film fil");
  expect(await holds()).toBe(false);
  // The hash of this new file is not known, and a request without a hash proves nothing.
  expect(await importer.invoke("holds-import", { path })).toEqual({ holds: false });
  await rm(path);
  expect(await holds()).toBe(false);
});
