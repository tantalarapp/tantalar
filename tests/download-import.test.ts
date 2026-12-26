/** A completed download goes through the real core import, series plugin and library plugin. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

const SERIES = "dev.tantalar.capability.automation.series";
const IMPORTER = "dev.tantalar.capability.importer";
const manifest = (id: string, capability: string, entry: string) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides: [capability], requires: [], subscriptions: [], entry: { command: `node ${resolve(entry)}` } });

let kernel: Kernel, root: string, library: string, libraryId: string, jobs: DownloadJobStore, sequence: number;
let discFile: string | undefined, extraFiles: Array<{ path: string; sizeBytes: number }>, files: Map<string, string>, keys: Map<string, string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-download-import-"));
  library = join(root, "tv");
  await mkdir(library);
  kernel = await boot({ env: {}, skipConfigPlugins: true,
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.series", SERIES, "plugins/series/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", IMPORTER, "plugins/library/dist/plugin.js"),
    { sourceRoots: [join(root, "downloads")] });
  libraryId = (await new LibraryRepository(kernel.db).create({ name: "TV", kind: "series", rootPath: library })).id;
  jobs = new DownloadJobStore(kernel.db);
  extraFiles = [];
  discFile = undefined;
  files = new Map();
  keys = new Map();
  sequence = 0;
  kernel.container.register({ pluginId: "fixture-client", capability: "dev.tantalar.capability.download-client", invoke: async (operation, payload) => {
    const id = String(payload.downloadId);
    if (operation === "status") return { downloadId: id, itemKey: keys.get(id), state: "completed", progressPercent: 100, sizeBytes: 1024 };
    if (operation === "completed-files") return { files: [...extraFiles, ...(discFile ? [{ path: join(library, ".disc", discFile), sizeBytes: 9999 }] : []), { path: files.get(id), sizeBytes: 1024 }] };
    if (operation === "remove") return { removed: true };
    throw new Error(`Unexpected client operation ${operation}`);
  } });
});
afterEach(async () => {
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

const series = (operation: string, payload: Record<string, unknown>) => kernel.container.resolve(SERIES).invoke(operation, payload) as Promise<Record<string, unknown>>;
const addShow = async (name: string, year: number, externalId: string) => String((await series("add-series", {
  name, year, provider: "tmdb", externalId, monitorMode: "all", minimumAvailability: "announced", destinationLibraryId: libraryId,
  episodes: [{ season: 1, episode: 1, title: "Pilot", airDate: "2020-01-01" }],
})).seriesId);

/** One finished download for one episode. It returns the import result that the queue shows. */
async function download(itemKey: string, title: string, extension = "mkv") {
  const id = `download-${++sequence}`;
  const source = join(root, "tv", `.source-${id}.${extension}`);
  await writeFile(source, `${itemKey}:${title}:${id}`);
  files.set(id, source);
  keys.set(id, itemKey);
  await jobs.create({ itemKey, title, source: "usenet", providerPluginId: "fixture-client", providerJobId: id,
    sourceRef: `sha256:${String(sequence).padStart(64, "0")}`, sizeBytes: 1024 });
  for (let pass = 0; pass < 3; pass++) {
    await kernel.scheduler.runNow("core::download-sync").catch(() => undefined);
    await kernel.queueOwners.drain();
  }
  const job = (await jobs.list({ includeHistory: true })).find(row => row.providerJobId === id)!;
  return { state: job.state, warnings: job.warnings, path: job.importHandoffPath ? relative(library, job.importHandoffPath) : null };
}

describe("import of a finished series download", () => {
  it("puts the year of the show in the file name when the template asks for it", async () => {
    await kernel.container.resolve(IMPORTER).invoke("set-scheme", { name: "default",
      episodeTemplate: "{series} ({year})/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2}", movieTemplate: "{title} ({year})/{title} ({year}) {quality}" });
    const id = await addShow("Ghosts", 2021, "2021");
    const result = await download(`${id}:S01E01`, "Ghosts.US.S01E01.1080p.WEB-DL.H264-GRP");
    expect(result).toEqual({ state: "completed", warnings: [], path: "Ghosts (2021)/Season 01/Ghosts S01E01.mkv" });
  });

  const EPISODE = "{series} ({year})/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2} [{quality} {codec}] {language} {edition} - {group}";
  const MOVIE = "{title} ({year})/{title} ({year}) {edition} [{quality} {codec}] {language}-{group}";
  const setScheme = () => kernel.container.resolve(IMPORTER).invoke("set-scheme", { name: "default", episodeTemplate: EPISODE, movieTemplate: MOVIE });

  it.each([
    { release: "Ghosts.US.S01E01.German.1080p.WEB-DL.H264-GRP", path: "Ghosts (2021)/Season 01/Ghosts S01E01 [1080p H264] German - GRP.mkv" },
    { release: "Ghosts.US.S01E01.EXTENDED.2160p.WEB.x265-GRP", path: "Ghosts (2021)/Season 01/Ghosts S01E01 [2160p HEVC] Extended - GRP.mkv" },
    { release: "Ghosts.US.S01E01.1080p.WEB-DL", path: "Ghosts (2021)/Season 01/Ghosts S01E01 [1080p].mkv" },
    { release: "Ghosts S01E01", path: "Ghosts (2021)/Season 01/Ghosts S01E01.mkv" },
  ])("names an episode from the release $release", async ({ release, path }) => {
    await setScheme();
    const result = await download(`${await addShow("Ghosts", 2021, "2021")}:S01E01`, release);
    expect(result).toEqual({ state: "completed", warnings: [], path });
  });

  it.each([
    { year: 2017, release: "Blade.Runner.2049.2017.Directors.Cut.FRENCH.1080p.BluRay.x264-GRP", path: "Blade Runner 2049 (2017)/Blade Runner 2049 (2017) Directors Cut [1080p H264] French-GRP.mkv" },
    { year: 2017, release: "Blade.Runner.2049.2017", path: "Blade Runner 2049 (2017)/Blade Runner 2049 (2017).mkv" },
    { year: undefined, release: "Blade.Runner.2049.1080p.WEB-DL", path: "Blade Runner 2049/Blade Runner 2049 [1080p].mkv" },
  ])("names a film from the release $release and the year $year", async ({ year, release, path }) => {
    await setScheme();
    const movies = "dev.tantalar.capability.automation.movies";
    await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", movies, "plugins/movies/dist/plugin.js"), {});
    await kernel.db.updateTable("libraries").set({ kind: "mixed" }).where("id", "=", libraryId).execute();
    const { movieId } = await kernel.container.resolve(movies).invoke("add-movie", { title: "Blade Runner 2049", ...(year ? { year } : {}),
      provider: "tmdb", externalId: "335984", minimumAvailability: "announced", destinationLibraryId: libraryId }) as { movieId: string };
    expect(await download(movieId, release)).toEqual({ state: "completed", warnings: [], path });
  });

  it("imports an episode when the file of another show with the same name is gone", async () => {
    const uk = await addShow("Ghosts", 2019, "2019");
    const first = await download(`${uk}:S01E01`, "Ghosts.2019.S01E01.1080p.WEB-DL.H264-GRP");
    expect(first.path).toBeTruthy();
    // The administrator deletes the file. The scan removes it from the catalog.
    await rm(join(library, first.path!));
    await kernel.db.deleteFrom("media_catalog").execute();
    expect(await new MediaCatalogRepository(kernel.db).listByLibrary(libraryId)).toEqual([]);
    const us = await addShow("Ghosts", 2021, "2021");
    expect(us).not.toBe(uk);
    const second = await download(`${us}:S01E01`, "Ghosts.2021.S01E01.1080p.WEB-DL.H264-GRP");
    expect(second.warnings).toEqual([]);
    expect(second.path).toBe(first.path);
  });

  it("replaces the catalog entry of a deleted file before a scan removes it", async () => {
    const uk = await addShow("Ghosts", 2019, "2019"), us = await addShow("Ghosts", 2021, "2021");
    const first = await download(`${uk}:S01E01`, "Ghosts.2019.S01E01.1080p.WEB-DL.H264-GRP");
    await rm(join(library, first.path!));
    const second = await download(`${us}:S01E01`, "Ghosts.2021.S01E01.1080p.WEB-DL.H264-GRP");
    expect(second).toMatchObject({ warnings: [], path: first.path });
    expect((await new MediaCatalogRepository(kernel.db).listByLibrary(libraryId)).map(row => row.itemKey)).toEqual([`${us}:S01E01`]);
    // The new owner of the path can also replace its file later.
    const better = await download(`${us}:S01E01`, "Ghosts.2021.S01E01.2160p.WEB-DL.H264-GRP");
    expect(better.warnings).toEqual([]);
    expect(better.path).toContain("2160p");
  });

  it("does not replace an existing file of another show with the same name", async () => {
    const uk = await addShow("Ghosts", 2019, "2019"), us = await addShow("Ghosts", 2021, "2021");
    const first = await download(`${uk}:S01E01`, "Ghosts.2019.S01E01.1080p.WEB-DL.H264-GRP");
    const before = await readFile(join(library, first.path!), "utf8");
    const second = await download(`${us}:S01E01`, "Ghosts.2021.S01E01.1080p.WEB-DL.H264-GRP");
    expect(second.path).toBeNull();
    expect(second.warnings).toEqual([expect.stringContaining("conflicts with this download")]);
    expect(await readFile(join(library, first.path!), "utf8")).toBe(before);
    expect((await new MediaCatalogRepository(kernel.db).listByLibrary(libraryId)).map(row => row.itemKey)).toEqual([`${uk}:S01E01`]);
  });

  it.each(["mkv", "m2ts", "webm", "mpg", "wmv"])("imports an .%s video that the Usenet engine and the library scan accept", async extension => {
    const id = await addShow("Ghosts", 2021, "2021");
    const result = await download(`${id}:S01E01`, "Ghosts.US.S01E01.1080i.HDTV", extension);
    expect(result.warnings).toEqual([]);
    expect(result.path).toMatch(new RegExp(`\\.${extension}$`));
  });

  it("imports the .m2ts episode and not its .mkv sample", async () => {
    const id = await addShow("Ghosts", 2021, "2021");
    extraFiles = [{ path: join(library, ".source-sample.mkv"), sizeBytes: 100 }];
    await writeFile(extraFiles[0]!.path, "sample");
    const result = await download(`${id}:S01E01`, "Ghosts.US.S01E01.1080i.HDTV", "m2ts");
    expect(result).toMatchObject({ warnings: [], path: expect.stringMatching(/\.m2ts$/) });
  });

  it.each(["BDMV/STREAM/00001.m2ts", "video_ts/VTS_01_1.VOB", "VTS_01_1.vob"])("refuses the disc copy with %s and gives the reason", async name => {
    const id = await addShow("Ghosts", 2021, "2021");
    discFile = name;
    const result = await download(`${id}:S01E01`, "Ghosts.US.S01E01.COMPLETE.BLURAY", "nfo");
    expect(result.path).toBeNull();
    expect(result.warnings).toEqual([expect.stringMatching(/copy of a DVD or Blu-ray disc/)]);
  });
});
