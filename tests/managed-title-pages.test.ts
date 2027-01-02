/** The title page of Control reads small answers: a summary first, then one page of files or episodes. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ApiKeyScope } from "@tantalar/contracts";
import { DownloadJobStore, LibraryRepository } from "@tantalar/db";
import { LOST_COMPLETED_WARNING } from "../apps/server/src/download-manager.js";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const SERIES = "dev.tantalar.capability.automation.series", MOVIES = "dev.tantalar.capability.automation.movies";
const pad = (value: number) => String(value).padStart(2, "0");
const SEASONS = 9, EPISODES = 24;

let kernel: Kernel, url: string, headers: Record<string, string>, seriesId: string, movieId: string, tv: string, films: string;
const request = async (path: string, init: Record<string, string> = headers) => {
  const response = await fetch(`${url}/api/v1/acquisition/managed${path.startsWith("?") ? "" : "/"}${path}`, { headers: init });
  const text = await response.text();
  return { status: response.status, bytes: text.length, body: JSON.parse(text) as Record<string, any> };
};
const get = async (path: string) => { const answer = await request(path); expect(answer.status, path).toBe(200); return answer.body; };
const keyFor = async (...scopes: ApiKeyScope[]) => ({ authorization: `Bearer ${(await kernel.auth.createApiKey(`key-${scopes.join("-")}`, scopes)).key}` });
const add = (fileId: string, libraryId: string, itemKey: string, path: string, quality: string, versionId = "default") => kernel.db.insertInto("media_catalog").values({
  fileId, libraryId, itemKey, versionId, path, quality, sourceHash: fileId, method: "existing", importedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }).execute();

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-title-pages-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false }, database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  url = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  const libraries = new LibraryRepository(kernel.db);
  tv = (await libraries.create({ name: "TV", rootPath: join(root, "tv"), kind: "series" })).id;
  films = (await libraries.create({ name: "Films", rootPath: join(root, "films"), kind: "movie" })).id;
  const episodes = [
    { season: 0, episode: 1, title: "Making of", airDate: "2010-01-01" },
    ...Array.from({ length: SEASONS }, (_, season) => Array.from({ length: EPISODES }, (_, episode) => ({
      season: season + 1, episode: episode + 1, title: `Harbour story ${season + 1}.${episode + 1}`, airDate: `20${pad(10 + season)}-03-01`, overview: "A long text about this episode. ".repeat(8) }))).flat(),
    { season: 10, episode: 1, title: "Not yet", airDate: "2999-01-01" },
  ];
  seriesId = (await kernel.container.resolve(SERIES).invoke("add-series", { name: "Harbour Lights", provider: "tmdb", externalId: "1", monitored: false, monitorMode: "none", episodes }) as { seriesId: string }).seriesId;
  movieId = (await kernel.container.resolve(MOVIES).invoke("add-movie", { title: "Two Copies", year: 2024 }) as { movieId: string }).movieId;
  // Seasons 1 to 4 have files. One file holds two episodes, and one name comes late in the order of the ids.
  for (let season = 1; season <= 4; season++) for (let episode = 1; episode <= EPISODES; episode++) {
    if (season === 4 && episode === 2) continue;
    const key = season === 4 && episode === 1 ? "S04E01-E02" : `S${pad(season)}E${pad(episode)}`;
    await add(`f-${100 - season}-${episode}`, tv, `${seriesId}:${key}`, `/media/tv/Harbour Lights/Secret Folder/Harbour ${key}${season === 2 ? " x265" : ""}.mkv`, season === 1 ? "720p" : "1080p");
  }
  await add("copy-a", films, movieId, "/media/films/Two Copies x264.mkv", "1080p");
  await add("copy-b", films, movieId, "/media/films/Two Copies BluRay REMUX x265.mkv", "2160p", "four-k");
}, 60_000);
afterAll(async () => { try { await kernel?.shutdown(); } finally { cleanupTempDirectories(); } });

describe("the summary", () => {
  it("names the facts of a long series without its files and episodes", async () => {
    const full = await request(`series/${seriesId}`);
    const summary = await request(`series/${seriesId}/summary`);
    expect(summary.status).toBe(200);
    expect(summary.body).not.toHaveProperty("files");
    expect(summary.body.item).not.toHaveProperty("episodes");
    expect(JSON.stringify(summary.body)).not.toContain("Harbour story");
    expect(summary.bytes).toBeLessThan(2_000);
    expect(full.bytes).toBeGreaterThan(60_000);
    expect(summary.body.item).toMatchObject({ id: seriesId, title: "Harbour Lights", localFileCount: 95, episodeCount: 218, fileQualities: ["1080p", "720p"], videoCodecs: ["hevc"] });
    expect(summary.body.fileVersions).toEqual({ default: 95 });
    // Every other fact is the one of the full answer.
    const { episodes: _episodes, wantedEpisodeKey: _wanted, ...facts } = full.body.item;
    expect(summary.body.item).toMatchObject(facts);
  });

  it("counts the past episodes without a file, with both episodes of one file", async () => {
    // Seasons 5 to 9 and one special. Season 10 airs later.
    expect((await get(`series/${seriesId}/summary`)).episodeBacklog).toEqual({ episodes: 218, past: 5 * EPISODES + 1, undated: 0 });
    expect((await get(`series/${seriesId}/summary`)).nextSpecial).toBe("S00E02");
  });

  it("names the missing episodes of a series that is not monitored, the same on the title page and in the list", async () => {
    // Seasons 5 to 9 aired. Season 10 is in the future, and the file with two episodes covers both.
    const missingEpisodes = { aired: 217, episodes: 5 * EPISODES, specials: 1, undated: 0 };
    const listed = async (id: string) => (await get("?explorer=1&pageSize=100")).items.find((item: { id: string }) => item.id === id);
    expect((await get(`series/${seriesId}/summary`)).item).toMatchObject({ monitored: false, missingEpisodes });
    expect(await listed(seriesId)).toMatchObject({ monitored: false, missingEpisodes });

    // A second copy changes nothing. A new episode does, and the kept list follows.
    await add("copy-of-one", tv, `${seriesId}:S01E01`, "/media/tv/Harbour Lights/Copy.mkv", "2160p");
    expect((await listed(seriesId)).missingEpisodes).toEqual(missingEpisodes);
    await add("new-one", tv, `${seriesId}:S05E01-E02`, "/media/tv/Harbour Lights/New.mkv", "1080p");
    expect((await listed(seriesId)).missingEpisodes).toEqual({ ...missingEpisodes, episodes: 5 * EPISODES - 2 });
    // A file whose episode is not readable makes the count unknown.
    await add("unreadable", tv, `${seriesId}:S5E3`, "/media/tv/Harbour Lights/Old.mkv", "1080p");
    expect(await listed(seriesId)).not.toHaveProperty("missingEpisodes");
    expect((await get(`series/${seriesId}/summary`)).item).not.toHaveProperty("missingEpisodes");
    await kernel.db.deleteFrom("media_catalog").where("fileId", "in", ["copy-of-one", "new-one", "unreadable"]).execute();
  });

  it("calls a movie file missing only after a known release", async () => {
    const movie = async (title: string, more: object) => (await kernel.container.resolve(MOVIES).invoke("add-movie", { title, monitored: false, ...more }) as { movieId: string }).movieId;
    const ids = await Promise.all([movie("Out Now", { year: 2024, availableAt: "2024-05-01" }), movie("Next Century", { year: 2999, availableAt: "2999-01-01" }), movie("No Date", {}), movie("Only a Year", { year: 1999 }), movie("Partial Date", { availableAt: "2001" }), movie("Invalid Date", { availableAt: "2001-02-29" })]);
    const { items } = await get("?explorer=1&pageSize=100");
    expect([...ids, movieId].map(id => items.find((item: { id: string }) => item.id === id).missingFile)).toEqual([true, undefined, undefined, true, undefined, undefined, undefined]);
    expect((await get(`movie/${ids[0]}/summary`)).item.missingFile).toBe(true);
    expect((await get(`movie/${movieId}/summary`)).item).not.toHaveProperty("missingFile");
  });

  it("counts the files of each version of a movie", async () => {
    const summary = await get(`movie/${movieId}/summary`);
    expect(summary).toMatchObject({ fileVersions: { default: 1, "four-k": 1 }, item: { kind: "movie", fileQualities: ["1080p", "2160p"], videoCodecs: ["h264", "hevc"], bluRayRemux: true, wantedVersionProfileIds: ["default"] } });
    expect(summary).not.toHaveProperty("episodeBacklog");
    expect(summary.item).not.toHaveProperty("versionAcquisitions");
  });
});

describe("the files", () => {
  const keys = (body: Record<string, any>) => body.items.map((file: { itemKey: string }) => file.itemKey.split(":")[1]);

  it("gives pages in episode order that together hold each file once", async () => {
    const first = await get(`series/${seriesId}/files?explorer=1`);
    expect(first).toMatchObject({ total: 95, facets: { season: ["1", "2", "3", "4"], quality: ["720p", "1080p"], videoCodec: ["hevc"], libraryId: [tv] } });
    expect(first.items).toHaveLength(25);
    expect(keys(first).slice(0, 3)).toEqual(["S01E01", "S01E02", "S01E03"]);
    const rest = await Promise.all([2, 3, 4].map(page => get(`series/${seriesId}/files?page=${page}`)));
    expect(new Set([first, ...rest].flatMap(page => page.items.map((file: { fileId: string }) => file.fileId))).size).toBe(95);
    // One request never gives more than 100 rows.
    expect((await get(`series/${seriesId}/files?pageSize=5000`)).items.length).toBeLessThanOrEqual(100);
  });

  it("searches names, filters and sorts before the page is cut", async () => {
    expect(await get(`series/${seriesId}/files?filter_season=4&pageSize=1`)).toMatchObject({ total: 23, items: [{ itemKey: `${seriesId}:S04E01-E02` }] });
    expect((await get(`series/${seriesId}/files?filter_season=2&filter_videoCodec=hevc`)).total).toBe(24);
    expect(keys(await get(`series/${seriesId}/files?search=s03e07`))).toEqual(["S03E07"]);
    expect(keys(await get(`series/${seriesId}/files?sort=episodeKey&desc=true&pageSize=2`))).toEqual(["S04E24", "S04E23"]);
    // The folder is not a part of the name, so it does not match every file.
    expect((await get(`series/${seriesId}/files?search=Secret`)).total).toBe(0);
    expect(await get(`movie/${movieId}/files?filter_versionId=four-k`)).toMatchObject({ total: 1, items: [{ fileId: "copy-b", versionId: "four-k", showVersionBadge: true, bluRayRemux: true, path: "/media/films/Two Copies BluRay REMUX x265.mkv" }] });
  });

  it("does not tell an API key the paths, also not through a search or an order", async () => {
    const key = await keyFor("acquisition.read");
    const { status, body } = await request(`movie/${movieId}/files?sort=name&desc=true`, key);
    expect(status).toBe(200);
    expect(JSON.stringify(body)).not.toContain("Two Copies");
    const unsorted = await request(`movie/${movieId}/files`, key);
    expect(body.items).toEqual(unsorted.body.items);
    // The person sees path order. The key gets the order of the file IDs.
    expect(unsorted.body.items.map((file: { fileId: string }) => file.fileId)).toEqual(["copy-a", "copy-b"]);
    expect((await get(`movie/${movieId}/files`)).items.map((file: { fileId: string }) => file.fileId)).toEqual(["copy-b", "copy-a"]);
    expect((await request(`movie/${movieId}/files?search=REMUX`, key)).body.total).toBe(0);
    expect((await request(`movie/${movieId}/files?filter_name=x`, key)).body.total).toBe(2);
  });
});

it("needs the acquisition scope and a known title", async () => {
  const other = await keyFor("library.read");
  for (const path of ["summary", "files"]) {
    expect((await request(`series/${seriesId}/${path}`, {})).status, path).toBe(401);
    expect((await request(`series/${seriesId}/${path}`, other)).status, path).toBe(403);
    expect((await request(`series/series-unknown/${path}`)).status, path).toBe(404);
  }
});

it("finds one episode by its exact number, and a few by a search", async () => {
  expect(await get(`series/${seriesId}/episodes?filter_episodeKey=S07E03`)).toMatchObject({ total: 1, items: [{ episodeKey: "S07E03" }] });
  const found = await get(`series/${seriesId}/episodes?search=S07E0&pageSize=5`);
  expect(found.total).toBe(9);
  expect(found.items).toHaveLength(5);
});

describe("the episodes with their files", () => {
  const list = (query = "", init = headers) => request(`series/${seriesId}/episodes?view=files${query}`, init);
  const row = async (key: string) => (await list(`&search=${key}`)).body.items.find((item: { episodeKey: string }) => item.episodeKey === key);

  it("gives a page of episodes in order, each with its files or what is known about a missing one", async () => {
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(body).toMatchObject({ total: 218, facets: { fileStatus: ["available", "missing", "upcoming"], quality: ["720p", "1080p"], videoCodec: ["hevc"], libraryId: [tv] } });
    expect(body.facets.season).toEqual(Array.from({ length: 11 }, (_, season) => String(season)));
    expect(body.items).toHaveLength(25);
    expect(body.items[0]).toMatchObject({ episodeKey: "S00E01", title: "Making of", fileStatus: "missing", files: [] });
    expect(body.items[1]).toMatchObject({ episodeKey: "S01E01", fileStatus: "available", files: [{ fileId: "f-99-1", quality: "720p", path: "/media/tv/Harbour Lights/Secret Folder/Harbour S01E01.mkv" }] });
    expect(await row("S10E01")).toMatchObject({ fileStatus: "upcoming", files: [] });
    // Both episodes of one file name it.
    for (const key of ["S04E01", "S04E02"]) expect(await row(key)).toMatchObject({ fileStatus: "available", files: [{ itemKey: `${seriesId}:S04E01-E02` }] });
    expect((await list("&page=9")).body.items).toHaveLength(18);
    // The list of episodes for the match does not change.
    expect((await get(`series/${seriesId}/episodes?pageSize=1`)).items[0]).not.toHaveProperty("files");
  });

  it("tracks the exact series and episode range through import and hides queue data from acquisition keys", async () => {
    const jobs = new DownloadJobStore(kernel.db);
    const create = async (itemKey: string) => (await jobs.create({
      itemKey, title: "Harbour Lights S05E04", source: "torrent", providerPluginId: "dev.tantalar.plugin.torrent-native",
      providerJobId: itemKey, sourceRef: `sha256:${"a".repeat(64)}`,
    })).record;
    const job = await create(`${seriesId}:S05E02-E03`);
    const other = await create(`${seriesId}-other:S05E04`);
    const upgrade = await create(`${seriesId}:S01E01`);
    const progress = vi.spyOn(kernel.supervisor, "getImportProgress");
    try {
      expect((await row("S05E02")).transfer).toEqual({ stage: "queued" });
      expect(await row("S01E01")).toMatchObject({ fileStatus: "available", transfer: { stage: "queued" } });
      await jobs.updateProgress(upgrade.jobId, { state: "completed", warning: LOST_COMPLETED_WARNING });
      expect((await row("S01E01")).transfer).toBeUndefined();
      expect((await row("S05E04")).transfer).toBeUndefined();
      await jobs.updateProgress(job.jobId, { state: "downloading", progressPercent: 36 });
      expect((await row("S05E03")).transfer).toEqual({ stage: "downloading", percent: 36 });
      expect((await list("&search=S05E03", await keyFor("acquisition.read"))).body.items[0]).not.toHaveProperty("transfer");
      await jobs.updateProgress(job.jobId, { state: "completed", progressPercent: 100 });
      expect((await row("S05E02")).transfer).toEqual({ stage: "awaiting_import" });
      progress.mockReturnValue({ phase: "copying", bytes: 60, totalBytes: 100, bytesPerSecond: 5 });
      expect((await row("S05E02")).transfer).toEqual({ stage: "copying", percent: 60 });
      await jobs.recordImportHandoff(job.jobId, "/media/TV/harbour.mkv");
      expect((await row("S05E02")).transfer).toBeUndefined();
    } finally {
      progress.mockRestore();
      await jobs.remove(job.jobId);
      await jobs.remove(other.jobId);
      await jobs.remove(upgrade.jobId);
    }
  });

  it("filters by status and by the facts of one file, and finds a file name", async () => {
    expect((await list("&filter_fileStatus=missing")).body.total).toBe(5 * EPISODES + 1);
    expect((await list("&filter_season=2&filter_videoCodec=hevc")).body.total).toBe(24);
    expect((await list("&search=x265&filter_season=2")).body.total).toBe(24);
    expect((await list("&search=Secret")).body.total).toBe(0);
    expect((await list("&filter_videoCodec=undefined")).body.total).toBe(0);
    await add("second-copy", tv, `${seriesId}:S01E01`, "/media/tv/Harbour Lights/Second x265.mkv", "2160p");
    try {
      expect((await row("S01E01")).files).toHaveLength(2);
      expect((await list("&filter_quality=2160p&filter_videoCodec=hevc")).body.total).toBe(1);
      expect((await list("&filter_quality=720p&filter_videoCodec=hevc")).body.total).toBe(0);
    } finally { await kernel.db.deleteFrom("media_catalog").where("fileId", "=", "second-copy").execute(); }
  });

  it("keeps a file whose episode is not listed, and then calls no episode missing when the number is not readable", async () => {
    await add("stray", tv, `${seriesId}:S99E01`, "/media/tv/Harbour Lights/Stray.mkv", "1080p");
    try {
      const last = (await list("&page=9")).body;
      expect(last.total).toBe(219);
      expect(last.items.at(-1)).toMatchObject({ episodeKey: "S99E01", notListed: true, fileStatus: "available", files: [{ fileId: "stray" }] });
      expect(await row("S05E01")).toMatchObject({ fileStatus: "missing" });
      await add("unreadable", tv, `${seriesId}:S5E3`, "/media/tv/Harbour Lights/Old.mkv", "1080p");
      expect(await row("S5E3")).toMatchObject({ notListed: true, files: [{ fileId: "unreadable" }] });
      expect((await list("&filter_fileStatus=missing")).body.total).toBe(0);
    } finally { await kernel.db.deleteFrom("media_catalog").where("fileId", "in", ["stray", "unreadable"]).execute(); }
  });

  it("does not tell an API key the paths, also not through a search", async () => {
    const key = await keyFor("acquisition.read");
    const { status, body } = await list("", key);
    expect(status).toBe(200);
    expect(body.items[1].files[0]).toMatchObject({ fileId: "f-99-1", quality: "720p" });
    expect(JSON.stringify(body)).not.toContain("Secret Folder");
    expect((await list("&search=x265", key)).body.total).toBe(0);
    expect((await list("", {})).status).toBe(401);
    expect((await list("", await keyFor("library.read"))).status).toBe(403);
  });
});
