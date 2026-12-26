/**
 * When a title is wanted again after its file went away, and when it is not.
 * The real server, plugins and scan run. Only the metadata provider is a fake.
 */
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { resetIdentificationMemos } from "../apps/server/src/catalog-identification.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const FILMS = [["tmdb-1", "Alpha", 2001], ["tmdb-2", "Bravo", 2002], ["tmdb-3", "Charlie", 2003], ["tmdb-4", "Delta", 2004]] as const;
const MORE_FILMS = [["tmdb-5", "Echo", 2005], ["tmdb-6", "Foxtrot", 2006], ["tmdb-7", "Golf", 2007]] as const;
/** Shows with one episode in each of two seasons. */
const SHOWS = ["Red Show", "Blue Show", "Green Show", "White Show", "Black Show", "Pink Show"];
const TITLES = [...[...FILMS, ...MORE_FILMS].map(([externalId, name, year]) => ({ kind: "movie", externalId, name, year, provider: "tmdb" })),
  { kind: "series", externalId: "tmdb-9", name: "Some Show", year: 2008, provider: "tmdb" },
  ...SHOWS.map((name, index) => ({ kind: "series", externalId: `tmdb-2${index}`, name, year: 2008, provider: "tmdb" }))];
const EPISODES = [1, 2, 3].map(episode => ({ season: 1, episode, title: `Novel ${episode}`, airDate: "2008-01-01" }));
const film = (name: string, year: number) => `${name} (${year})/${name} (${year}).mkv`;

describe("titles without a file", () => {
  let root: string;
  let kernel: Kernel;
  let address: string;
  let headers: Record<string, string>;
  let providerDown = false;
  let count = 0;
  const start = async () => {
    kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
      database: { dialect: "sqlite", sqlite: { path: join(root, "catalog.db") } } } });
    address = await kernel.listen("127.0.0.1", 0);
    const user = (await kernel.db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirst())?.id
      ?? await kernel.auth.createUser("admin", "fixture-password", "admin");
    const session = await kernel.auth.createSession(user);
    headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    vi.spyOn(kernel.container.resolve("dev.tantalar.capability.metadata-provider"), "invoke").mockImplementation(async (operation, payload) => {
      if (providerDown) throw new Error("unavailable: provider request failed");
      if (operation === "search") return { candidates: TITLES.filter(title => title.kind === payload.kind && title.name.toLowerCase() === String(payload.query).toLowerCase()) };
      const title = TITLES.find(entry => entry.externalId === payload.externalId);
      return title ? { found: true, metadata: { ...title, runtimeMinutes: 120 }, episodes: SHOWS.includes(title.name) ? [1, 2].map(season => ({ season, episode: 1, title: "Novel", airDate: "2008-01-01" })) : title.kind === "series" ? EPISODES : [] } : { found: false };
    });
  };
  const call = (method: string, url: string, body?: object) => fetch(`${address}/api/v1/${url}`, { method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const rows = (libraryId: string) => kernel.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryId).orderBy("path").execute();
  const movies = () => kernel.container.resolve("dev.tantalar.capability.automation.movies");
  const series = () => kernel.container.resolve("dev.tantalar.capability.automation.series");
  const files = async (folder: string, names: string[]) => {
    for (const name of names) { await mkdir(dirname(join(folder, name)), { recursive: true }); await writeFile(join(folder, name), `${folder}/${name}`); }
  };
  const scan = async (id: string) => { const response = await call("POST", `libraries/${id}/rescan`); return { status: response.status, ...await response.json() as Record<string, unknown> }; };
  /** A scanned library whose matched titles are all monitored. */
  const library = async (names: string[]) => {
    const folder = join(root, `Library ${++count}`);
    await files(folder, [...names, "poster.jpg"]);
    const { library: { id } } = await (await call("POST", "libraries", { name: `Library ${count}`, rootPath: folder, kind: "mixed" })).json() as { library: { id: string } };
    expect((await scan(id)).status).toBe(200);
    await monitor();
    return { id, folder };
  };
  const monitor = async () => {
    for (const { movieId } of (await movies().invoke("list-movies", {}) as { movies: Array<{ movieId: string }> }).movies) await movies().invoke("set-monitoring", { movieId, monitored: true });
    for (const { seriesId } of (await series().invoke("list-series", {}) as { series: Array<{ seriesId: string }> }).series) await series().invoke("set-monitoring", { seriesId, monitored: true });
  };
  const wanted = async () => [
    ...(await movies().invoke("scan", {}) as { wanted: Array<{ movieId: string }> }).wanted.map(item => item.movieId),
    ...(await series().invoke("wanted", {}) as { wanted: Array<{ seriesId: string; episodeKey: string }> }).wanted.map(item => `${item.seriesId}:${item.episodeKey}`),
  ].sort();

  beforeAll(async () => { root = await realpath(mkdtempSync(join(tmpdir(), "tantalar-missing-"))); await start(); });
  afterAll(async () => { await kernel?.shutdown(); vi.restoreAllMocks(); cleanupTempDirectories(); });
  beforeEach(async () => {
    providerDown = false;
    for (const { id } of await kernel.db.selectFrom("libraries").select("id").execute()) await call("DELETE", `libraries/${id}`);
    for (const { movieId } of (await movies().invoke("list-movies", {}) as { movies: Array<{ movieId: string }> }).movies) await movies().invoke("delete-movie", { movieId });
    for (const { seriesId } of (await series().invoke("list-series", {}) as { series: Array<{ seriesId: string }> }).series) await series().invoke("delete-series", { seriesId });
  });

  it("wants a film and an episode again after their files are deleted and a scan removes them", async () => {
    const { id, folder } = await library([film("Alpha", 2001), film("Bravo", 2002), "Some Show/Season 1/Some Show S01E01-E02.mkv", "Some Show/Season 1/Some Show S01E03.mkv"]);
    expect(await wanted()).toEqual([]);
    await rm(join(folder, "Alpha (2001)"), { recursive: true });
    await rm(join(folder, "Some Show/Season 1/Some Show S01E01-E02.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 2 });
    expect(await wanted()).toEqual(["movie-alpha-2001", "series-some-show:S01E01", "series-some-show:S01E02"]);
  }, 60_000);

  it("wants a film and an episode again after the administrator matches their files to other titles", async () => {
    const { id } = await library([film("Alpha", 2001), "Some Show/Season 1/Some Show S01E01.mkv", "Some Show/Season 1/Some Show S01E03.mkv"]);
    const { movieId } = await movies().invoke("add-movie", { title: "Alpha Two", year: 2011, provider: "tmdb", externalId: "x-2", monitored: false, destinationLibraryId: id }) as { movieId: string };
    const all = await rows(id);
    expect((await call("POST", `acquisition/managed/movie/${movieId}/match`, { fileId: all.find(row => row.path.includes("Alpha"))!.fileId })).status).toBe(200);
    expect(await wanted()).toEqual(["movie-alpha-2001", "series-some-show:S01E02"]);
    expect((await call("POST", "acquisition/managed/series/series-some-show/match", { fileId: all.find(row => row.path.includes("S01E01"))!.fileId, episodeKey: "S01E02" })).status).toBe(200);
    expect(await wanted()).toEqual(["movie-alpha-2001", "series-some-show:S01E01"]);
  }, 60_000);

  it("wants the episodes of the wrong show again after a correction of the whole group", async () => {
    const { id } = await library(["Some Show/Season 1/Some Show S01E01.mkv", "Some Show/Season 1/Some Show S01E02.mkv", "Some Show/Season 1/Some Show S01E03.mkv"]);
    const { seriesId } = await series().invoke("add-series", { name: "Other Show", provider: "tmdb", externalId: "x-9", monitorMode: "all", destinationLibraryId: id, episodes: EPISODES }) as { seriesId: string };
    expect(await wanted()).toEqual([1, 2, 3].map(n => `${seriesId}:S01E0${n}`));
    const all = await rows(id);
    const result = await call("POST", `acquisition/managed/series/${seriesId}/match-group`, { fileId: all[0]!.fileId, files: all.map(({ fileId, itemKey }) => ({ fileId, itemKey })) });
    expect(await result.json()).toMatchObject({ matched: 3 });
    expect(await wanted()).toEqual([1, 2, 3].map(n => `series-some-show:S01E0${n}`));
  }, 60_000);

  it("wants nothing after an update and a scan of an unchanged library", async () => {
    const { id } = await library([film("Alpha", 2001), film("Bravo", 2002), "Some Show/Season 1/Some Show S01E01-E02.mkv", "Some Show/Season 1/Some Show S01E03.mkv"]);
    // Earlier versions left a title available without a file.
    const { movieId } = await movies().invoke("add-movie", { title: "No File", year: 1999, provider: "tmdb", externalId: "x-1", monitored: true }) as { movieId: string };
    await movies().invoke("mark-acquired", { movieId, guid: "file:gone" });
    await kernel.shutdown();
    await start();
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 0 });
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it("wants nothing when a disk is absent or a library is removed", async () => {
    const { id, folder } = await library([`disk2/${film("Alpha", 2001)}`, `disk2/${film("Bravo", 2002)}`, film("Charlie", 2003), film("Delta", 2004)]);
    // The disk of the full library: its mount folder is empty.
    await rename(folder, `${folder} away`);
    await mkdir(folder);
    expect((await scan(id)).status).toBe(409);
    expect(await wanted()).toEqual([]);
    await rm(folder, { recursive: true });
    await rename(`${folder} away`, folder);
    // A second disk below the library folder: the other content is still there.
    await rm(join(folder, "disk2"), { recursive: true });
    await mkdir(join(folder, "disk2"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 0 });
    expect(await rows(id)).toHaveLength(4);
    expect(await wanted()).toEqual([]);
    expect((await call("DELETE", `libraries/${id}`)).status).toBe(200);
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it("wants nothing when the file only moved, or when another copy is left", async () => {
    const { id, folder } = await library([film("Alpha", 2001), film("Bravo", 2002), film("Charlie", 2003), "Some Show/Season 1/Some Show S01E01.mkv", "Some Show/Season 1/Some Show S01E02.mkv", "Some Show/Season 1/Some Show S01E03.mkv"]);
    await rename(join(folder, film("Alpha", 2001)), join(folder, "Alpha (2001)/Alpha.2001.1080p.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await wanted()).toEqual([]);
    // The provider does not answer, so the renamed files stay unmatched. They can still be these titles.
    providerDown = true;
    resetIdentificationMemos(kernel.container);
    await rename(join(folder, film("Bravo", 2002)), join(folder, "Bravo (2002)/Bravo.2002.1080p.mkv"));
    await rename(join(folder, "Some Show/Season 1/Some Show S01E01.mkv"), join(folder, "Some Show/Season 1/Some.Show.S01E01.1080p.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 2 });
    expect((await rows(id)).filter(row => row.itemKey.startsWith("existing:"))).toHaveLength(2);
    expect(await wanted()).toEqual([]);
    // A second copy of the same film.
    await kernel.db.insertInto("media_catalog").values({ fileId: "copy", libraryId: id, itemKey: "movie-charlie-2003", versionId: "default",
      path: join(folder, "poster.jpg"), quality: "1080p", method: "existing", sourceHash: "copy", importedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }).execute();
    await rm(join(folder, film("Charlie", 2003)));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it("wants nothing when an unmatched copy of a film is in another library", async () => {
    const one = await library([film("Alpha", 2001), film("Bravo", 2002)]);
    const two = await library([film("Alpha", 2001)]);
    expect((await rows(two.id)).map(row => row.itemKey)).toEqual([expect.stringMatching(/^existing:/)]);
    await rm(join(one.folder, "Alpha (2001)"), { recursive: true });
    expect(await scan(one.id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it.each([["the new library first", true], ["the old library first", false]])("wants nothing after a film and a show moved to another library, with a scan of %s", async (_, newFirst) => {
    const one = await library([film("Alpha", 2001), film("Bravo", 2002), "Some Show/Season 1/Some Show S01E01.mkv", "Some Show/Season 1/Some Show S01E02-E03.mkv"]);
    const two = await library([film("Charlie", 2003)]);
    for (const name of ["Alpha (2001)", "Some Show"]) await rename(join(one.folder, name), join(two.folder, name));
    for (const id of newFirst ? [two.id, one.id] : [one.id, two.id]) expect(await scan(id)).toMatchObject({ status: 200 });
    expect(await wanted()).toEqual([]);
    // The next scan matches the files in the new library.
    await scan(two.id);
    expect((await rows(two.id)).map(row => row.itemKey)).toEqual(["movie-alpha-2001", "movie-charlie-2003", "series-some-show:S01E01", "series-some-show:S01E02-E03"]);
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it.each([["in a show folder", "Some Show/Season 1/"], ["in the library folder", ""]])("wants nothing when episode files get a name without a readable number %s", async (_, folderName) => {
    const { id, folder } = await library([film("Alpha", 2001), ...[1, 2, 3].map(n => `${folderName}Some Show S01E0${n}.mkv`)]);
    for (const n of [1, 2, 3]) await rename(join(folder, `${folderName}Some Show S01E0${n}.mkv`), join(folder, `${folderName}Some Show - Novel ${n}.mkv`));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 3 });
    expect((await rows(id)).filter(row => row.itemKey.startsWith("existing:"))).toHaveLength(3);
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it("wants episodes again when the unreadable name is of another show", async () => {
    const { id, folder } = await library(["Some Show/Some Show S01E01.mkv", "Some Show/Some Show S01E02-E03.mkv", "Some Shower/Some Shower - Novel 1.mkv"]);
    await rm(join(folder, "Some Show/Some Show S01E01.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await wanted()).toEqual(["series-some-show:S01E01"]);
  }, 60_000);

  it.each([
    "Some Show/trailer.mkv", "Some Show/Some.Show-trailer.mkv", "Some Show/Some Show - Season 1 Official Trailer.mkv",
    "Some Show/Featurettes/Making of.mkv", "Some Show/Season 1/Extras/Some Show S01E01 commentary.mkv", "Some Show/Season 1/Sample/some.show.sample.mkv",
    "Drama/Some Show/Some Show - Trailer.mkv",
  ])("wants a deleted episode again beside the extra %s", async (extra) => {
    const { id, folder } = await library(["Some Show/Season 1/Some Show S01E01.mkv", "Some Show/Season 1/Some Show S01E02-E03.mkv", extra]);
    expect((await rows(id)).map(row => row.itemKey).filter(key => key.startsWith("existing:"))).toHaveLength(1);
    await rm(join(folder, "Some Show/Season 1/Some Show S01E01.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1, errors: [] });
    expect(await wanted()).toEqual(["series-some-show:S01E01"]);
  }, 60_000);

  it.each([
    ["Some Show/Some Show - Trailer Trash.mkv"], ["Some Show/Other/Novel one.mkv"], ["Some Show/Some Show - Novel 1.mkv"], ["Drama/Some Show/Some Show - The Trailer.mkv"],
    ["Some Show/Some Show - Trailer.mkv", 22 * 60_000], ["Some Show/Some Show Sample.mkv", 22 * 60_000],
  ])("wants nothing when the unmatched file %s can be the episode", async (name, durationMs?: number) => {
    const { id, folder } = await library(["Some Show/Season 1/Some Show S01E01.mkv", "Some Show/Season 1/Some Show S01E02-E03.mkv", name]);
    const { fileId } = (await rows(id)).find(row => row.path.endsWith(name))!;
    if (durationMs) await kernel.db.insertInto("plugin_documents").values({ pluginId: "dev.tantalar.core.probes.v1", docKey: fileId,
      doc: JSON.stringify({ fingerprint: "x", sizeBytes: 5, summary: { durationMs, audioTracks: [] }, detail: { durationMs, streams: [{}] } }), updatedAt: "2026-01-01T00:00:00.000Z" }).execute();
    await rm(join(folder, "Some Show/Season 1/Some Show S01E01.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it.each([
    "Some Show S01E01-trailer.mkv", "Some.Show.S01E01.1080p.WEB-DL-trailer.mkv", "Some Show - S01E01 - Trailer.mkv", "Some Show S01E01 Official Teaser 2.mkv",
  ])("does not give the match of an episode to its extra %s", async (extra) => {
    const { id, folder } = await library(["Some Show/Season 1/Some Show S01E01.mkv", "Some Show/Season 1/Some Show S01E02-E03.mkv", `Some Show/Season 1/${extra}`]);
    const match = async () => (await rows(id)).find(row => row.path.endsWith(extra))!.itemKey;
    expect(await match()).toMatch(/^existing:/);
    await rm(join(folder, "Some Show/Season 1/Some Show S01E01.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await match()).toMatch(/^existing:/);
    expect(await wanted()).toEqual(["series-some-show:S01E01"]);
  }, 60_000);

  it("wants a deleted episode again when an earlier version gave its match to the trailer", async () => {
    const { id, folder } = await library(["Some Show/Some Show S01E01.mkv", "Some Show/Some Show S01E02-E03.mkv", "Some Show/Some Show S01E01-trailer.mkv"]);
    await kernel.db.updateTable("media_catalog").set({ itemKey: "series-some-show:S01E01" }).where("path", "like", "%-trailer.mkv").execute();
    await rm(join(folder, "Some Show/Some Show S01E01.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await wanted()).toEqual(["series-some-show:S01E01"]);
  }, 60_000);

  it.each(["Some Show S01E01 The Trailer.mkv", "Some Show S01E01 - Trailer Trash.mkv", "Some Show S01E01-short.mkv"])("matches the episode file %s", async (name) => {
    const { id } = await library([`Some Show/${name}`, film("Alpha", 2001)]);
    expect((await rows(id)).map(row => row.itemKey)).toEqual(["movie-alpha-2001", "series-some-show:S01E01"]);
  }, 60_000);

  it("wants nothing when the absent disk held one title", async () => {
    const { id, folder } = await library(["disk2/Some Show/Season 1/Some Show S01E01.mkv", "disk2/Some Show/Season 1/Some Show S01E02-E03.mkv", `disk3/${film("Alpha", 2001)}`, film("Bravo", 2002)]);
    for (const disk of ["disk2", "disk3"]) { await rm(join(folder, disk), { recursive: true }); await mkdir(join(folder, disk)); }
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 0 });
    expect(await rows(id)).toHaveLength(4);
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it("wants nothing and gives a warning when one scan loses more than 5 complete titles", async () => {
    // A pooled folder without one of its disks: each film folder of that disk is gone.
    const all = [...FILMS, ...MORE_FILMS].map(([, name, year]) => film(name, year));
    const { id, folder } = await library([...all, "Some Show/Some Show S01E01.mkv", "Some Show/Some Show S01E02-E03.mkv"]);
    const lose = async (names: string[]) => { for (const name of names) await rm(join(folder, dirname(name)), { recursive: true }); };
    // One episode of a show that has other files can be on the same disk, so its show lost a file too.
    await lose(all.slice(0, 6));
    await rm(join(folder, "Some Show/Some Show S01E01.mkv"));
    const result = await scan(id);
    expect(result).toMatchObject({ status: 200, missingRemoved: 0 });
    expect(await rows(id)).toHaveLength(9);
    expect(await wanted()).toEqual([]);
    expect(result.errors).toEqual([expect.stringMatching(/^7 titles lost /)]);
  }, 60_000);

  it("wants nothing and gives a warning when one scan loses a season folder of more than 5 shows", async () => {
    // A pooled folder without one of its disks: the shows keep the seasons of the other disks.
    const { id, folder } = await library(SHOWS.flatMap(show => [1, 2].map(season => `${show}/Season ${season}/${show} S0${season}E01.mkv`)));
    for (const show of SHOWS) await rm(join(folder, show, "Season 2"), { recursive: true });
    const result = await scan(id);
    expect(result).toMatchObject({ status: 200, missingRemoved: 0 });
    expect(await rows(id)).toHaveLength(12);
    expect(await wanted()).toEqual([]);
    expect(result.errors).toEqual([expect.stringMatching(/^6 titles lost /)]);
  }, 60_000);

  it("removes the missing titles that a person confirmed, and does not want them again", async () => {
    const all = [...FILMS, ...MORE_FILMS].map(([, name, year]) => film(name, year));
    const { id, folder } = await library([...all, "Some Show/Some Show S01E01.mkv", "Some Show/Some Show S01E02-E03.mkv"]);
    const { movieId } = await movies().invoke("add-movie", { title: "Matched by hand", year: 1990, provider: "tmdb", externalId: "x-3", monitored: true, destinationLibraryId: id }) as { movieId: string };
    expect((await call("POST", `acquisition/managed/movie/${movieId}/match`, { fileId: (await rows(id)).find(row => row.path.includes("Alpha"))!.fileId })).status).toBe(200);
    await movies().invoke("set-monitoring", { movieId: "movie-alpha-2001", monitored: false });
    const background = async (body?: object) => {
      const { scan: { runId } } = await (await call("POST", `libraries/${id}/scan`, body)).json() as { scan: { runId: string } };
      let status: Record<string, unknown> | undefined;
      await vi.waitFor(async () => {
        status = (await (await call("GET", "libraries/scans")).json() as { scans: Array<Record<string, unknown>> }).scans.find(entry => entry.runId === runId);
        expect(status?.state).not.toBe("running");
      }, 10_000);
      return status;
    };
    for (const name of all.slice(0, 5)) await rm(join(folder, dirname(name)), { recursive: true });
    await rm(join(folder, "Some Show"), { recursive: true });
    const kept = await background();
    expect(kept).toMatchObject({ state: "partial", missing: { titles: 6, names: ["Bravo (2002)", "Charlie (2003)", "Delta (2004)", "Echo (2005)", "Matched by hand (1990)"] } });
    expect(await rows(id)).toHaveLength(9);
    expect(await background({ removeMissingTitles: (kept!.missing as { list: string }).list })).toMatchObject({ state: "succeeded", counts: { missingRemoved: 7 }, missing: null });
    expect(await rows(id)).toHaveLength(2);
    expect(await wanted()).toEqual([]);
    // A later scan does not search for them either.
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 0, errors: [] });
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it("wants 5 titles again that one scan lost", async () => {
    const all = [...FILMS, ...MORE_FILMS].map(([, name, year]) => film(name, year));
    const { id, folder } = await library(all);
    for (const name of all.slice(0, 5)) await rm(join(folder, dirname(name)), { recursive: true });
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 5, errors: [] });
    expect(await wanted()).toHaveLength(5);
  }, 60_000);

  it("wants nothing when a smaller library folder leaves files out", async () => {
    const { id, folder } = await library([`Movies/${film("Alpha", 2001)}`, `More/${film("Bravo", 2002)}`]);
    expect((await call("PATCH", `libraries/${id}`, { rootPath: join(folder, "Movies") })).status).toBe(200);
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await wanted()).toEqual([]);
  }, 60_000);

  it("leaves a title that is not monitored out of the wanted list", async () => {
    const { id, folder } = await library([film("Alpha", 2001), film("Bravo", 2002)]);
    await movies().invoke("set-monitoring", { movieId: "movie-alpha-2001", monitored: false });
    await rm(join(folder, "Alpha (2001)"), { recursive: true });
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect(await wanted()).toEqual([]);
  }, 60_000);
});
