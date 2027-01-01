import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { identifyCatalogFile } from "../apps/server/src/catalog-identification.js";
import { refreshManagedMetadata } from "../apps/server/src/managed-metadata-refresh.js";
import { listManagedWanted, managedReleaseContext } from "../apps/server/src/acquisition/managed-search.js";

// The real series, movies and serving plugins run. Only the metadata provider is a fake: no request leaves this host.
const METADATA = "dev.tantalar.capability.metadata-provider";
const SERIES = "dev.tantalar.capability.automation.series";
const MOVIES = "dev.tantalar.capability.automation.movies";
type Title = { metadata: Record<string, unknown>; episodes: Record<string, unknown>[] };
const titles = new Map<string, Title>();
let gate: Promise<void> | null = null;
let entered: (() => void) | null = null;

let kernel: Kernel, root: string, address: string, headers: Record<string, string>;
let tv: string, films: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-managed-records-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  await kernel.supervisor.unmount("dev.tantalar.plugin.metadata-tmdb-tvdb");
  kernel.container.register({ pluginId: "dev.tantalar.plugin.fixture-metadata", capability: METADATA, invoke: async (operation, payload) => {
    if (operation === "search") return { candidates: [...titles.values()].map(item => item.metadata).filter(item => item.kind === payload.kind) };
    if (operation !== "details") return {};
    if (payload.refresh === true && gate) { entered?.(); await gate; }
    const title = titles.get(String(payload.externalId));
    return title ? { found: true, metadata: title.metadata, episodes: title.episodes } : { found: false, episodes: [] };
  } });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken, "content-type": "application/json" };
  await mkdir(join(root, "tv"));
  await mkdir(join(root, "films"));
  tv = (await new LibraryRepository(kernel.db).create({ name: "TV", rootPath: join(root, "tv"), kind: "series" })).id;
  films = (await new LibraryRepository(kernel.db).create({ name: "Films", rootPath: join(root, "films"), kind: "movie" })).id;
}, 60_000);
afterAll(async () => {
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
}, 60_000);
beforeEach(() => { gate = null; entered = null; });

const call = async (path: string, method = "GET", body?: unknown) => {
  const response = await fetch(`${address}/api/v1/acquisition/managed${path}`, { method, headers: body === undefined ? { cookie: headers.cookie!, "x-csrf-token": headers["x-csrf-token"]! } : headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) as any : null };
};
const episode = (season: number, number: number) => ({ season, episode: number, externalId: `tmdb-${season * 1000 + number}`, title: `Part ${season}.${number}`, airDate: "2020-01-01" });
const provide = (externalId: string, kind: "movie" | "series", name: string, year: number, episodes: Record<string, unknown>[] = []) =>
  titles.set(externalId, { metadata: { kind, externalId, provider: "tmdb", name, year, source: "fixture", locale: "en-US", fetchedAt: "2026-12-25T00:00:00.000Z",
    ...(kind === "movie" ? { releaseDate: `${year}-03-31`, runtimeMinutes: 120 } : { airDate: `${year}-01-01` }) }, episodes });
const add = async (externalId: string, extra: Record<string, unknown> = {}) => {
  const { metadata } = titles.get(externalId)!;
  const added = await call("", "POST", { kind: metadata.kind, externalId, provider: "tmdb", title: metadata.name, year: metadata.year,
    destinationLibraryId: metadata.kind === "movie" ? films : tv, ...extra });
  expect(added.status, JSON.stringify(added.data)).toBe(201);
  return added.data.item.id as string;
};
const series = (id: string) => kernel.container.resolve(SERIES).invoke("get-series", { seriesId: id }) as Promise<Record<string, any>>;
const keys = async (id: string) => ((await series(id)).episodes as Array<{ episodeKey: string }>).map(item => item.episodeKey);
/** Starts the scheduled refresh and returns when it waits for the provider. */
const pausedRefresh = async (id: string, kind: "movie" | "series" = "series") => {
  let release!: () => void;
  gate = new Promise(done => { release = done; });
  const started = new Promise<void>(done => { entered = done; });
  const finished = refreshManagedMetadata(kernel.container, kind, id, undefined, true).then(() => "done", (error: Error) => error.message);
  await started;
  return async () => { release(); return finished; };
};
const file = async (itemKey: string, name: string, libraryId: string, folder: string) => {
  const path = join(root, folder, name);
  await writeFile(path, name);
  return (await new MediaCatalogRepository(kernel.db).put({ libraryId, itemKey, path, quality: "1080p", method: "existing", sourceHash: name })).record.fileId;
};

describe("metadata refresh", () => {
  it("still adds a new season after the admin kept an episode that the provider dropped", async () => {
    provide("tmdb-101", "series", "Kept Episode", 2020, [episode(1, 1), episode(1, 2)]);
    const id = await add("tmdb-101");
    await kernel.container.resolve(SERIES).invoke("mark-acquired", { seriesId: id, episodeKeys: ["S01E01", "S01E02"] });
    provide("tmdb-101", "series", "Kept Episode", 2020, [episode(1, 1)]);
    const review = await call(`/series/${id}/refresh`, "POST", {});
    expect(review.status).toBe(409);
    expect((await call(`/series/${id}/refresh`, "POST", { reviewToken: review.data.review.token })).status).toBe(200);
    expect(await keys(id)).toEqual(["S01E01", "S01E02"]);
    // The admin accepted this change. Later the provider adds a season, and the nightly refresh runs.
    provide("tmdb-101", "series", "Kept Episode", 2020, [episode(1, 1), episode(2, 1)]);
    const nightly = await refreshManagedMetadata(kernel.container, "series", id, undefined, true).then(() => "refreshed", (error: Error) => error.message);
    expect(nightly).toBe("refreshed");
    expect(await keys(id)).toEqual(["S01E01", "S02E01", "S01E02"]);
    // The kept episode survives each later refresh and is never wanted.
    await refreshManagedMetadata(kernel.container, "series", id, undefined, true);
    expect(await keys(id)).toEqual(["S01E01", "S02E01", "S01E02"]);
    const wanted = (await listManagedWanted(kernel.container)).filter(item => item.id === id).map(item => item.episodeKey);
    expect(wanted).toEqual(["S02E01"]);
    // The provider lists the episode again: its data replaces the kept episode.
    provide("tmdb-101", "series", "Kept Episode", 2020, [episode(1, 1), episode(1, 2), episode(2, 1)]);
    await refreshManagedMetadata(kernel.container, "series", id, undefined, true);
    expect((await series(id)).episodes.find((item: any) => item.episodeKey === "S01E02").kept).toBeUndefined();
    // Another dropped episode still needs a review.
    provide("tmdb-101", "series", "Kept Episode", 2020, [episode(1, 2), episode(2, 1)]);
    expect((await call(`/series/${id}/refresh`, "POST", {})).data.review.changes.map((change: any) => change.label)).toEqual(["S01E01"]);
  });

  it("keeps the monitoring choice and title that the admin saves while a refresh runs", async () => {
    provide("tmdb-102", "series", "Busy Show", 2020, [episode(1, 1)]);
    const id = await add("tmdb-102", { monitorMode: "all" });
    const finish = await pausedRefresh(id);
    expect((await call(`/series/${id}`, "PATCH", { monitorMode: "none", title: "My Title" })).status).toBe(200);
    expect(await series(id)).toMatchObject({ monitorMode: "none", name: "My Title", manualFields: ["title"] });
    await finish();
    expect(await series(id)).toMatchObject({ monitorMode: "none", name: "My Title", manualFields: ["title"] });
  });

  it("keeps the choices that the admin saves for a film while a refresh runs", async () => {
    provide("tmdb-106", "movie", "Busy Film", 2020);
    const id = await add("tmdb-106");
    provide("tmdb-106", "movie", "Provider Film", 2020);
    const finish = await pausedRefresh(id, "movie");
    expect((await call(`/movie/${id}`, "PATCH", { monitored: false, title: "My Film" })).status).toBe(200);
    expect(await finish()).toBe("done");
    expect(await kernel.container.resolve(MOVIES).invoke("get-movie", { movieId: id })).toMatchObject({ monitored: false, title: "My Film", manualFields: ["title"] });
  });

  it("does not bring back a series that the admin removes while a refresh runs", async () => {
    provide("tmdb-103", "series", "Removed Show", 2020, [episode(1, 1)]);
    const id = await add("tmdb-103", { monitorMode: "all" });
    const finish = await pausedRefresh(id);
    expect((await call(`/series/${id}`, "DELETE")).status).toBe(204);
    await finish();
    const listed = await kernel.container.resolve(SERIES).invoke("list-series", {}) as { series: Array<{ seriesId: string }> };
    expect(listed.series.map(item => item.seriesId)).not.toContain(id);
  });
});

describe("managed titles", () => {
  it("searches with the corrected series title", async () => {
    provide("tmdb-104", "series", "Provider Name", 2020, [episode(1, 1)]);
    const id = await add("tmdb-104");
    expect((await call(`/series/${id}`, "PATCH", { title: "Release Name" })).status).toBe(200);
    expect(await managedReleaseContext(kernel.container, "series", id, "S01E01")).toMatchObject({ title: "Release Name S01E01", query: "Release Name S01E01",
      // Releases can still use the name of the provider.
      seriesNames: ["Release Name", "Provider Name"] });
    expect((await listManagedWanted(kernel.container)).find(item => item.id === id)).toMatchObject({ query: "Release Name S01E01" });
  });

  it("stops monitoring a series when the request says monitored false", async () => {
    provide("tmdb-105", "series", "Quiet Show", 2020, [episode(1, 1)]);
    const id = await add("tmdb-105", { monitorMode: "all" });
    expect(await call(`/series/${id}`, "PATCH", { monitored: false })).toMatchObject({ status: 200, data: { updated: true } });
    expect(await series(id)).toMatchObject({ monitored: false, monitorMode: "none" });
    expect((await call(`/series/${id}`, "PATCH", { monitored: true })).status).toBe(200);
    expect(await series(id)).toMatchObject({ monitored: true, monitorMode: "all" });
    // A series that is monitored already keeps its mode.
    expect((await call(`/series/${id}`, "PATCH", { monitorMode: "missing" })).status).toBe(200);
    expect((await call(`/series/${id}`, "PATCH", { monitored: true })).status).toBe(200);
    expect(await series(id)).toMatchObject({ monitored: true, monitorMode: "missing" });
  });

  it("saves the choice for specials of a series, and refuses it for a film", async () => {
    provide("tmdb-110", "series", "Special Choice", 2020, [episode(0, 1), episode(1, 1)]);
    const id = await add("tmdb-110");
    const saved = async () => (await call(`/series/${id}/summary`)).data.item.searchSpecials;
    const automatic = async () => (await listManagedWanted(kernel.container, undefined, true)).filter(item => item.id === id).map(item => item.episodeKey);
    expect([await saved(), await automatic()]).toEqual([false, ["S01E01"]]);
    expect((await call(`/series/${id}`, "PATCH", { searchSpecials: true })).status).toBe(200);
    expect([await saved(), await automatic()]).toEqual([true, ["S00E01", "S01E01"]]);
    // Another edit keeps the choice.
    expect((await call(`/series/${id}`, "PATCH", { monitorMode: "missing" })).status).toBe(200);
    expect(await saved()).toBe(true);
    expect((await call(`/series/${id}`, "PATCH", { searchSpecials: false })).status).toBe(200);
    expect([await saved(), await automatic()]).toEqual([false, ["S01E01"]]);
    provide("tmdb-111", "movie", "No Specials", 2019);
    expect((await call(`/movie/${await add("tmdb-111")}`, "PATCH", { searchSpecials: true })).status).toBe(400);
  });

  it("finds an old film available after a library scan identified it", async () => {
    provide("tmdb-603", "movie", "Neon Harbour", 1999);
    const id = await identifyCatalogFile(kernel.container, "Neon Harbour (1999).mkv", films, "movie");
    expect(id).toBe("movie-neon-harbour-1999");
    expect((await call(`/movie/${id}`, "PATCH", { monitored: true })).status).toBe(200);
    expect(await managedReleaseContext(kernel.container, "movie", id!)).toMatchObject({ availabilityMet: true });
  });

  it("finds a saved film without a date available, but not a film of the future", async () => {
    // An older version saved no date for a film that a scan identified.
    const saved = async (externalId: string, year: number) => (await kernel.container.resolve(MOVIES).invoke("add-movie",
      { title: `Saved ${externalId}`, year, provider: "tmdb", externalId, monitored: false }) as { movieId: string }).movieId;
    const met = async (id: string) => (await managedReleaseContext(kernel.container, "movie", id)).availabilityMet;
    const before = (await listManagedWanted(kernel.container)).map(item => item.itemKey);
    const nextYear = new Date().getUTCFullYear() + 1;
    provide("tmdb-604", "movie", "Saved Old", 1999);
    provide("tmdb-605", "movie", "Saved Future", nextYear);
    expect(await met(await saved("tmdb-604", 1999))).toBe(true);
    expect(await met(await saved("tmdb-605", nextYear))).toBe(false);
    // The date of the provider counts more than the year.
    provide("tmdb-606", "movie", "Saved Late", nextYear);
    expect(await met(await saved("tmdb-606", 2001))).toBe(false);
    // The provider data is not available: only an earlier year is proof.
    expect(await met(await saved("tmdb-607", 2001))).toBe(true);
    expect(await met(await saved("tmdb-608", nextYear - 1))).toBe(false);
    // No film becomes wanted because of its date.
    expect((await listManagedWanted(kernel.container)).map(item => item.itemKey)).toEqual(before);
  });

  it("does not want a film and an episode that are in the library, after a remove and a new add", async () => {
    provide("tmdb-701", "movie", "Return Film", 2001);
    provide("tmdb-702", "series", "Return Show", 2001, [episode(1, 1)]);
    const movieId = await add("tmdb-701"), seriesId = await add("tmdb-702");
    const filmFile = await file(movieId, "Return Film (2001).mkv", films, "films");
    const showFile = await file(`${seriesId}:S01E01`, "Return Show S01E01.mkv", tv, "tv");
    await kernel.container.resolve(MOVIES).invoke("mark-acquired", { movieId, guid: `file:${filmFile}` });
    await kernel.container.resolve(SERIES).invoke("mark-acquired", { seriesId, episodeKey: "S01E01" });
    const wanted = async () => (await listManagedWanted(kernel.container)).map(item => item.itemKey).filter(key => key === movieId || key.startsWith(`${seriesId}:`));
    expect(await wanted()).toEqual([]);
    expect((await call(`/movie/${movieId}`, "DELETE")).status).toBe(204);
    expect((await call(`/series/${seriesId}`, "DELETE")).status).toBe(204);
    expect(await add("tmdb-701")).toBe(movieId);
    expect(await add("tmdb-702")).toBe(seriesId);
    // The title page connects both files to the title again.
    expect((await call(`/movie/${movieId}`)).data.files.map((item: any) => item.fileId)).toEqual([filmFile]);
    expect((await call(`/series/${seriesId}`)).data.files.map((item: any) => item.fileId)).toEqual([showFile]);
    expect(await wanted()).toEqual([]);
    // The library lost the file while the title was removed: then the title is wanted.
    expect((await call(`/movie/${movieId}`, "DELETE")).status).toBe(204);
    await kernel.db.deleteFrom("media_catalog").where("fileId", "=", filmFile).execute();
    expect(await add("tmdb-701")).toBe(movieId);
    expect(await wanted()).toEqual([movieId]);
  });

  it("does not give the files of a removed show to a different show with the same name", async () => {
    provide("tmdb-801", "series", "Phantoms", 2019, [episode(1, 1)]);
    provide("tmdb-802", "series", "Phantoms", 2021, [episode(1, 1)]);
    const british = await add("tmdb-801");
    const britishFile = await file(`${british}:S01E01`, "Phantoms (2019) S01E01.mkv", tv, "tv");
    expect((await call(`/series/${british}`, "DELETE")).status).toBe(204);
    const american = await add("tmdb-802");
    expect((await call(`/series/${american}`)).data.files.map((item: any) => item.fileId)).not.toContain(britishFile);
    expect((await listManagedWanted(kernel.container)).map(item => item.itemKey)).toContain(`${american}:S01E01`);
    // The first show gets its own files back, also beside the other show.
    expect(await add("tmdb-801")).toBe(british);
    expect((await call(`/series/${british}`)).data.files.map((item: any) => item.fileId)).toEqual([britishFile]);
    expect((await listManagedWanted(kernel.container)).map(item => item.itemKey)).not.toContain(`${british}:S01E01`);
  });

  it("does not give the files of a removed film to a different film with the same name and year", async () => {
    provide("tmdb-811", "movie", "Twins", 2012);
    provide("tmdb-812", "movie", "Twins", 2012);
    const first = await add("tmdb-811");
    const firstFile = await file(first, "Twins (2012).mkv", films, "films");
    expect((await call(`/movie/${first}`, "DELETE")).status).toBe(204);
    // A local title with this name is a different title too.
    const local = await call("/local", "POST", { kind: "movie", title: "Twins", year: 2012 });
    expect(local.status).toBe(201);
    const second = await add("tmdb-812");
    expect(new Set([first, second, local.data.item.id]).size).toBe(3);
    expect((await call(`/movie/${second}`)).data.files).toEqual([]);
    expect(await add("tmdb-811")).toBe(first);
    expect((await call(`/movie/${first}`)).data.files.map((item: any) => item.fileId)).toEqual([firstFile]);
    expect((await listManagedWanted(kernel.container)).map(item => item.itemKey)).not.toContain(first);
  });

  it("does not bring back the tags of a removed title", async () => {
    provide("tmdb-821", "movie", "Tagged Film", 2003);
    const id = await add("tmdb-821");
    expect((await call(`/movie/${id}/tags`, "PUT", { tags: ["kids"] })).status).toBe(200);
    expect((await call(`/movie/${id}`)).data).toMatchObject({ item: { tags: ["kids"] } });
    expect((await call(`/movie/${id}`, "DELETE")).status).toBe(204);
    expect(await add("tmdb-821")).toBe(id);
    expect((await call(`/movie/${id}`)).data).toMatchObject({ item: { tags: [] } });
  });

  it("searches for a title of one character", async () => {
    const search = async (query: string) => (await fetch(`${address}/api/v1/acquisition/search?query=${query}&kind=movie`, { headers: { cookie: headers.cookie! } })).status;
    expect(await search("M")).toBe(200);
    expect(await search("")).toBe(400);
  });
});
