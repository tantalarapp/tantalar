/**
 * The metadata cache, the movie list and the show list are each one document
 * with a second document for the last changes. A scan and the nightly refresh
 * must not write everything again for each title, and a stop loses nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Kysely } from "kysely";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const METADATA = "dev.tantalar.capability.metadata-provider", MOVIES = "dev.tantalar.capability.automation.movies", SERIES = "dev.tantalar.capability.automation.series";
/** The complete document follows 300 ms after the last change here, not 30 seconds. */
const FAST = `data:text/javascript,${encodeURIComponent("const wait = setTimeout; globalThis.setTimeout = (run, ms, ...rest) => wait(run, ms === 30000 ? 300 : ms, ...rest);")}`;

let db: Kysely<Db>, supervisor: Supervisor, container: ServiceContainer, documents: PluginDocumentStore;
let saves: Array<{ key: string; bytes: number }> = [], failing = false, unreadable = false, fast = false;

beforeEach(async () => {
  saves = [];
  failing = unreadable = fast = false;
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-title-saves-")), "t.db") });
  await migrate(db);
  container = new ServiceContainer();
  for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"])
    container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  container.register({ pluginId: "core", capability: "dev.tantalar.capability.secret.resolve", invoke: async () => ({ value: "" }) });
  start();
});
/** A server on the same database. */
const start = () => {
  documents = new PluginDocumentStore(db);
  const get = documents.get.bind(documents);
  documents.get = async (pluginId, key) => {
    if (unreadable) throw new Error("disk error");
    return get(pluginId, key);
  };
  const put = documents.put.bind(documents);
  documents.put = async (pluginId, key, doc) => {
    if (failing) throw new Error("disk full");
    saves.push({ key, bytes: JSON.stringify(doc).length });
    return put(pluginId, key, doc);
  };
  supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000), documents,
    restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 }, healthIntervalMs: 500,
    resolveEntry: ({ id }) => ({ command: process.execPath, args: [...fast ? ["--import", FAST] : [], resolve(`plugins/${id.split(".").at(-1)}/dist/plugin.js`)], env: {} }) });
};
afterEach(async () => {
  await supervisor.stopAll();
  await db.destroy();
  cleanupTempDirectories();
});

const mount = async (folder: string, config = {}) => {
  const runtime = await supervisor.mount({ ...JSON.parse(readFileSync(`plugins/${folder}/manifest.json`, "utf8")), subscriptions: [] }, config);
  expect(runtime.state).toBe("healthy");
  saves = [];
};
const call = (capability: string, operation: string, payload: Record<string, unknown>) => container.resolve(capability).invoke(operation, payload);
const count = () => saves.splice(0).length;

/** Stop the server and start another one, as a restart of the container does. */
const restart = async (folder: string, config = {}) => {
  await supervisor.stopAll();
  start();
  await mount(folder, config);
};
const saved = async (plugin: string, key: string) => (await new PluginDocumentStore(db).get(`dev.tantalar.plugin.${plugin}`, key))?.doc as any;

describe("the metadata cache", () => {
  const PLUGIN = "metadata-tmdb-tvdb";
  const FILM = { kind: "movie", externalId: "tmdb-9001" }, SHOW = { kind: "series", externalId: "tvdb-121", name: "Fixture Show", metadataOnly: true };
  const details = (title: typeof FILM | typeof SHOW, background: boolean) => call(METADATA, "details", { ...title, refresh: true, background });
  const cached = async (title: typeof FILM | typeof SHOW) => (await call(METADATA, "details", { ...title, cacheOnly: true }) as { found: boolean }).found;
  const OLD = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`snapshot:tmdb-fixture:movie:old-${index}`,
    { meta: { kind: "movie", externalId: `old-${index}`, name: `Old ${index}`, provider: "tmdb-fixture", locale: "en-US" }, cachedAt: new Date().toISOString() }]));

  it("saves one entry for one title, and keeps it after a stop directly after the answer", async () => {
    await documents.put(`dev.tantalar.plugin.${PLUGIN}`, "metadata-cache", OLD);
    await mount(PLUGIN, { fixtureMode: true });
    await details(FILM, true);
    await details(SHOW, true);
    expect(saves.map(save => save.key)).toEqual(["metadata-cache", "metadata-cache-changes"]);
    expect(saves[1]!.bytes).toBeLessThan(saves[0]!.bytes / 10);
    await restart(PLUGIN, { fixtureMode: true });
    for (const title of [FILM, SHOW, { kind: "movie", externalId: "old-299" }]) expect(await cached(title), title.externalId).toBe(true);
  });

  it("does not replace the saved entries after a failed read", async () => {
    await documents.put(`dev.tantalar.plugin.${PLUGIN}`, "metadata-cache", OLD);
    await mount(PLUGIN, { fixtureMode: true });
    unreadable = true;
    expect(await details(FILM, false)).toMatchObject({ found: true });
    unreadable = false;
    expect(count()).toBe(0);
    await details(SHOW, false);
    expect(Object.keys(await saved(PLUGIN, "metadata-cache"))).toHaveLength(302);
  });
});

describe("a scan of new titles", () => {
  it("saves each film alone, and the complete list after a quiet time for an older release", async () => {
    fast = true;
    await mount("movies");
    for (let index = 0; index < 12; index++) await call(MOVIES, "add-movie", { title: `Film ${index}`, year: 2000, provider: "tmdb", externalId: `${index}`, monitored: false });
    expect(saves.filter(save => save.key === "state").length).toBeLessThan(4);
    await expect.poll(async () => (await saved("movies", "state")).movies.length).toBe(12);
    await call(MOVIES, "delete-movie", { movieId: "movie-film-3-2000" });
    const before = await call(MOVIES, "list-movies", {});
    await restart("movies");
    expect(await call(MOVIES, "list-movies", {})).toMatchObject(before as object);
    expect((before as { movies: unknown[] }).movies).toHaveLength(11);
  });

  it("keeps the shows, their episodes and their files after a stop", async () => {
    await mount("series");
    for (let index = 0; index < 5; index++) await call(SERIES, "add-series", { name: `Show ${index}`, provider: "tmdb", externalId: `${index}`, seasons: 1, episodesPerSeason: 3 });
    const { series } = await call(SERIES, "list-series", {}) as { series: Array<{ seriesId: string }> };
    const [first, second, third] = series.map(show => show.seriesId);
    saves = [];
    await call(SERIES, "mark-acquired", { seriesId: first, episodeKeys: ["S01E01", "S01E02"] });
    await call(SERIES, "mark-acquired", { seriesId: first, localEpisodes: [{ episodeKey: "S01E09", title: "Extra" }], episodeKeys: ["S01E09"] });
    await call(SERIES, "set-monitoring", { seriesId: second, monitored: false });
    await call(SERIES, "set-monitor-mode", { seriesId: third, monitorMode: "none" });
    expect(new Set(saves.map(save => save.key))).toEqual(new Set(["state-changes"]));
    await call(SERIES, "release-acquired", { seriesId: first, episodeKeys: ["S01E02"] });
    const ids = [first, second, third];
    const shows = () => Promise.all(ids.map(seriesId => call(SERIES, "get-series", { seriesId })));
    const before = await shows();
    await restart("series");
    expect(await shows()).toEqual(before);
    expect(before[0]).toMatchObject({ acquiredEpisodeKeys: ["S01E01", "S01E09"] });
  });

  it("refuses the match of a file that it cannot save, and saves it with the next try", async () => {
    await mount("series");
    const { seriesId } = await call(SERIES, "add-series", { name: "Show", provider: "tmdb", externalId: "1", seasons: 1, episodesPerSeason: 3 }) as { seriesId: string };
    const match = () => call(SERIES, "mark-acquired", { seriesId, episodeKeys: ["S01E01"], durable: true });
    failing = true;
    await expect(match()).rejects.toThrow("disk full");
    failing = false;
    await match();
    await restart("series");
    expect(await call(SERIES, "get-series", { seriesId })).toMatchObject({ acquiredEpisodeKeys: ["S01E01"] });
  });
});

describe("a refresh that changes nothing", () => {
  it("does not save the movie list, unless the last save failed", async () => {
    await mount("movies");
    const { movieId } = await call(MOVIES, "add-movie", { title: "Arrival", year: 2016, provider: "tmdb", externalId: "7", overview: "Old" }) as { movieId: string };
    const refresh = (overview: string) => call(MOVIES, "update-movie", { movieId, title: "Arrival", year: 2016, overview, artworkUrl: null, manualFields: [] });
    await refresh("Old");
    saves = [];
    await refresh("Old");
    expect(count()).toBe(0);
    await refresh("New");
    expect(count()).toBe(1);
    failing = true;
    await refresh("Newer");
    failing = false;
    await refresh("Newer");
    expect(count()).toBe(1);
    await refresh("Newer");
    expect(count()).toBe(0);
    expect((await documents.get("dev.tantalar.plugin.movies", "state"))?.doc).toMatchObject({ movies: [{ id: movieId, overview: "Newer" }] });
  });

  it("does not save the show list, unless an episode or a field changed or the last save failed", async () => {
    await mount("series");
    const show = (title: string) => ({ name: "Sample", provider: "tmdb", externalId: "8", year: 2020, monitorMode: "all",
      episodes: [{ season: 1, episode: 1, title: "Pilot", airDate: "2020-01-01" }, { season: 1, episode: 2, title }] });
    const { seriesId } = await call(SERIES, "add-series", show("Second")) as { seriesId: string };
    const refresh = async (title: string) => { await call(SERIES, "add-series", show(title)); await call(SERIES, "update-series", { seriesId, manualFields: [] }); };
    await refresh("Second");
    saves = [];
    await refresh("Second");
    expect(count()).toBe(0);
    await refresh("Renamed");
    expect(count()).toBe(1);
    await call(SERIES, "mark-acquired", { seriesId, episodeKeys: ["S01E01"] });
    expect(count()).toBe(1);
    failing = true;
    await refresh("Last");
    failing = false;
    await refresh("Last");
    expect(count()).toBe(1);
    const saved = (await documents.get("dev.tantalar.plugin.series", "state"))?.doc as { shows: Array<{ acquiredEpisodeKeys: string[]; episodes: Array<{ title: string }> }> };
    expect(saved.shows[0]).toMatchObject({ acquiredEpisodeKeys: ["S01E01"], episodes: [{ title: "Pilot" }, { title: "Last" }] });
  });
});

describe("the saved data", () => {
  const ID = { movies: "dev.tantalar.plugin.movies", series: "dev.tantalar.plugin.series" };
  const profile = { name: "uhd", preferredQualities: ["2160p", "1080p"] };
  const FULL_SHOW = {
    id: "series-full", name: "Full Show", monitored: false, profile, seasons: 2, episodesPerSeason: 2, monitorMode: "none", modeBeforeOff: "future", futureFrom: "2026-11-02",
    destinationLibraryId: "tv", minimumAvailability: "released", year: 2019, originCountry: ["US", "GB"], externalId: "77", provider: "tmdb", overview: "Text", artworkUrl: "https://example.test/show.jpg",
    episodes: [
      { seriesId: "series-full", season: 1, episode: 1, query: "Full Show S01E01", airDate: "2019-01-01", title: "Pilot", externalId: "771", overview: "First", runtimeMinutes: 45, stillPath: "/still.jpg" },
      { seriesId: "series-full", season: 1, episode: 2, query: "Full Show S01E02", title: "Gone", kept: true },
      { seriesId: "series-full", season: 2, episode: 9, query: "Full Show S02E09", title: "Own", local: true },
    ],
    acquiredEpisodeKeys: ["S01E01", "S02E09"], manualFields: ["title", "overview"],
  };
  const FULL_FILM = {
    id: "movie-full", title: "Full Film", year: 2020, monitored: true, profile, wantedVersionProfileIds: ["default", "uhd"], externalId: "88", provider: "tmdb", overview: "Text",
    artworkUrl: "https://example.test/film.jpg", availableAt: "2020-02-03", destinationLibraryId: "films", minimumAvailability: "released", manualFields: ["year"],
    acquiredGuid: "file:a", versionAcquisitions: { default: { acquiredGuid: "file:a" }, uhd: { acquiredGuid: null } },
  };
  const film = (index: number) => ({ title: `New ${index}`, year: 2001, provider: "tmdb", externalId: `new-${index}`, monitored: false });
  const oldFilms = Array.from({ length: 300 }, (_, index) => ({ ...FULL_FILM, id: `movie-old-${index}`, title: `Old ${index}`, externalId: `old-${index}` }));

  it.each([
    { folder: "series" as const, list: "shows", record: FULL_SHOW, other: { ...FULL_SHOW, id: "series-other", externalId: "78" },
      change: (id: string, value: boolean) => call(SERIES, "update-series", { seriesId: id, minimumAvailability: value ? "announced" : "released" }), changed: { minimumAvailability: "announced" } },
    { folder: "movies" as const, list: "movies", record: FULL_FILM, other: { ...FULL_FILM, id: "movie-other", externalId: "89" },
      change: (id: string, value: boolean) => call(MOVIES, "update-movie", { movieId: id, minimumAvailability: value ? "announced" : "released" }), changed: { minimumAvailability: "announced" } },
  ])("keeps every field of $folder in both documents, and leaves out only a damaged record", async ({ folder, list, record, other, change, changed }) => {
    const removed = [{ id: "gone", identity: "tmdb\u00005" }];
    await documents.put(ID[folder], "state", { [list]: [record, null, other], removed });
    await mount(folder);
    await change(other.id, true);
    expect(await saved(folder, "state")).toEqual({ [list]: [record, { ...other, ...changed }], removed, revision: expect.any(String) });
    await change(record.id, true);
    expect((await saved(folder, "state-changes")).records).toEqual([{ id: record.id, record: { ...record, ...changed } }]);
    // A damaged record beside the changes does not stop the start either.
    const complete = await saved(folder, "state"), changes = await saved(folder, "state-changes");
    await documents.put(ID[folder], "state", { ...complete, [list]: [null, ...complete[list]] });
    await documents.put(ID[folder], "state-changes", { ...changes, records: [null, ...changes.records] });
    await restart(folder);
    await change(other.id, false);
    expect(await saved(folder, "state")).toEqual({ [list]: [{ ...record, ...changed }, other], removed, revision: expect.any(String) });
  });

  it("gives an older release every title after a sudden stop, also when nothing changes after the next start", async () => {
    await documents.put(ID.movies, "state", { movies: oldFilms, removed: [] });
    await mount("movies");
    for (let index = 0; index < 5; index++) await call(MOVIES, "add-movie", film(index));
    // The older release reads only this document.
    expect((await saved("movies", "state")).movies.slice(0, 300)).toEqual(oldFilms);
    fast = true;
    await restart("movies");
    await expect.poll(async () => (await saved("movies", "state")).movies.length).toBe(305);
  });

  it("loses no complete title and no confirmed title when the plugin is killed in a scan, and the next scan adds the rest", async () => {
    await documents.put(ID.movies, "state", { movies: oldFilms, removed: [] });
    await mount("movies");
    const confirmed: string[] = [];
    // Eight at a time: with all 200 at once, a fast computer can finish them before the stop.
    let next = 0, lost = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < 200) {
        try {
          const { movieId } = await call(MOVIES, "add-movie", film(next++)) as { movieId: string };
          if (confirmed.push(movieId) === 40) supervisor.testGetProc(ID.movies)!.kill("SIGKILL");
        } catch { lost++; }
      }
    }));
    expect(lost).toBeGreaterThan(0);
    await expect.poll(() => supervisor.list()[0]?.state, { timeout: 10_000 }).toBe("healthy");
    const titles = async () => (await call(MOVIES, "list-movies", {}) as { movies: Array<{ movieId: string }> }).movies.map(movie => movie.movieId);
    const after = await titles();
    expect(after).toEqual(expect.arrayContaining([...oldFilms.map(movie => movie.id), ...confirmed]));
    for (let index = 0; index < 200; index++) await call(MOVIES, "add-movie", film(index));
    const repaired = await titles();
    expect(repaired).toHaveLength(500);
    expect(new Set(repaired).size).toBe(500);
    await restart("movies");
    expect(await titles()).toEqual(repaired);
  });
});
