/**
 * Kept lists: a page of the Movies or Series list, a person page, More like
 * this and the Home shelves from the kept lists are always the answer that a
 * new computation gives. Real kernel, plugins, HTTP routes and SQLite database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { getSqliteDatabase, LibraryRepository, openDatabase, PluginDocumentStore } from "@tantalar/db";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { createServingInvoke, KeptLists, KEPT_LISTS, KEPT_MAX_AGE_MS, KEPT_VIEWERS } from "../apps/server/src/kept-lists.js";
import { ManagedArtworkStore } from "../apps/server/src/managed-artwork.js";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";
import { defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";

// A background encoder probe can configure the provider while the test counts list requests.
// Use a software-only host so every recorded operation still counts.
vi.mock(import("../apps/server/src/ffmpeg-command.js"), async importOriginal => ({
  ...await importOriginal(),
  verifyHardwareEncoders: async () => ({ hardwareEncoders: [], gpuPictures: [], toneMap: false, readBurst: false }),
}));

const MOVIES = "dev.tantalar.capability.automation.movies", SERIES = "dev.tantalar.capability.automation.series";
const METADATA = "dev.tantalar.capability.metadata-provider", SERVING = "dev.tantalar.capability.serving";
const SERVING_ID = "dev.tantalar.plugin.serving";
const ALL_FILES = "explorer=1&sort=title&pageSize=100", ALL_SHOWS = "group=series&pageSize=100";
const SHELVES = "view=discover", PERSON = "person=Ada%20Fixture", related = (fileId: string) => `relatedTo=${fileId}`;
const DURATION = 600_000;

interface File { fileId: string; libraryId: string; itemKey: string; versionId: string; title: string; kind: "movie" | "series"; path: string; quality: string }
interface Viewer { id: string; headers: Record<string, string> }
type Page = { items: Array<Record<string, any>>; total: number };

let kernel: Kernel, url: string, films: string, shows: string;
let admin: Viewer, one: Viewer, two: Viewer;
let files: Map<string, File>;
let calls: string[] = [];
/** True: no provider names a revision, so the server computes each answer again. */
let compute = false;
let intercept: ((operation: string) => unknown) | null = null;
let number = 0;

let seed = Number(process.env.KEPT_LISTS_SEED ?? 7);
const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;

const manifest = (id: string, capability: string, folder: string) => ({ id, version: "0.1.0", protocolVersion: 1, provides: [capability],
  requires: [], subscriptions: [], entry: { command: `node ${resolve(`plugins/${folder}/dist/plugin.js`)}` } });
const mountServing = () => kernel.supervisor.mount(manifest(SERVING_ID, SERVING, "serving"), {});
const invoke = (capability: string, operation: string, payload: Record<string, unknown> = {}) =>
  kernel.container.resolve(capability).invoke(operation, payload) as Promise<any>;
const entryOf = (file: File) => ({ ...file, container: "mp4", videoCodec: "h264", audioCodec: "aac", sizeBytes: 1000, durationMs: DURATION, subtitles: [] });

async function addFile(input: Partial<File> & { itemKey: string }): Promise<File> {
  const name = `file-${String(++number).padStart(3, "0")}`, kind = input.kind ?? "movie";
  const file: File = { fileId: name, libraryId: kind === "movie" ? films : shows, versionId: "default", title: `Raw ${name}`, kind,
    path: `/media/${kind === "movie" ? "films" : "shows"}/${name}.mkv`, quality: "1080p", ...input };
  const now = new Date().toISOString();
  await kernel.db.insertInto("media_catalog").values({ fileId: file.fileId, libraryId: file.libraryId, itemKey: file.itemKey, versionId: file.versionId,
    path: file.path, quality: file.quality, method: "existing", sourceHash: `hash-${name}`, importedAt: now, updatedAt: now }).execute();
  await invoke(SERVING, "register-entry", entryOf(file));
  files.set(file.fileId, file);
  return file;
}
async function removeFile(file: File, afterEntry?: () => Promise<void>) {
  await invoke(SERVING, "remove-entry", { fileId: file.fileId });
  await afterEntry?.();
  await kernel.db.deleteFrom("media_catalog").where("fileId", "=", file.fileId).execute();
  files.delete(file.fileId);
}
const setCatalog = (fileId: string, values: { quality?: string; path?: string }) =>
  kernel.db.updateTable("media_catalog").set(values).where("fileId", "=", fileId).execute();

async function request(viewer: Viewer, path: string, init: { method?: string; body?: unknown } = {}) {
  const response = await fetch(`${url}${path}`, { method: init.method ?? "GET", headers: viewer.headers, ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
  return { status: response.status, text: await response.text() };
}
const list = async (viewer: Viewer, query: string) => {
  const { status, text } = await request(viewer, `/api/v1/library?${query}`);
  expect(status, text.slice(0, 300)).toBe(200);
  return text;
};
const page = async (viewer: Viewer, query: string) => JSON.parse(await list(viewer, query)) as Page;
const computed = async <T>(work: () => Promise<T>) => { compute = true; try { return await work(); } finally { compute = false; } };
/** The answer now, which must equal a new computation. */
const checked = async (viewer: Viewer, query: string) => {
  const kept = await list(viewer, query);
  expect(kept).toBe(await computed(() => list(viewer, query)));
  return JSON.parse(kept) as Page;
};
const row = async (viewer: Viewer, fileId: string) => (await checked(viewer, ALL_FILES)).items.find(item => item.fileId === fileId);
/** Browse calls that `work` causes. Zero: each answer came from a kept list. */
const browses = async (work: () => Promise<unknown>) => { calls = []; await work(); return calls.filter(call => call === "browse").length; };
const grant = async (viewer: Viewer, libraryIds: string[]) =>
  expect((await request(admin, `/api/v1/users/${viewer.id}/libraries`, { method: "PUT", body: { libraryIds } })).status).toBe(200);
const watch = (viewer: Viewer, fileId: string, watched: boolean) => request(viewer, `/api/v1/library/${fileId}/watched`, { method: "POST", body: { watched } });
const progress = (viewer: Viewer, fileId: string, positionMs: number, allowRewind = true) =>
  request(viewer, `/api/v1/library/${fileId}/resume`, { method: "POST", body: { positionMs, durationMs: DURATION, allowRewind } });
const profile = (name: string) => ({ name, qualityProfile: defaultQualityConfiguration().profiles[0]! });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "tantalar-kept-lists-"));
  kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { server: { port: 0 }, database: { dialect: "sqlite", sqlite: { path: join(dir, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  const account = async (name: string, role: "admin" | "viewer"): Promise<Viewer> => {
    const id = await kernel.auth.createUser(name, "password-kept-1", role);
    const session = await kernel.auth.createSession(id);
    return { id, headers: { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken, "content-type": "application/json" } };
  };
  [admin, one, two] = [await account("admin", "admin"), await account("one", "viewer"), await account("two", "viewer")];
  // Progress of a release before explicit watched records. file-001 loses its completion when the
  // history is full. file-002 has a legacy unplay, which the next save ends. Two titles are watched
  // only by a completed position, which the next save replaces (file-003) or moves to the movie (file-001).
  const startedAt = "2025-01-01T00:00:00.000Z", unfinished = { startedAt, positionMs: 1_000, completed: false }, completed = { startedAt, positionMs: DURATION, completed: true };
  await new PluginDocumentStore(kernel.db).put(SERVING_ID, "state", { entries: [], history: [
    { key: `${one.id}:file-001`, list: [...Array.from({ length: 98 }, () => unfinished), completed] },
    { key: `${one.id}:file-002`, list: [{ startedAt, positionMs: 0, completed: false }, completed] },
    ...[1, 2, 3, 4, 5].map(id => ({ key: `${two.id}:file-00${id}`, list: [...Array.from({ length: 99 }, () => unfinished), completed] })),
  ], resumes: [[one.id, "file-003"], [admin.id, "file-001"]].map(([userId, fileId]) => ({ userId, fileId, positionMs: DURATION, durationMs: DURATION, updatedAt: startedAt })) });
  await new PluginDocumentStore(kernel.db).put("dev.tantalar.plugin.metadata-tmdb-tvdb", "metadata-cache", Object.fromEntries(Array.from({ length: 8 }, (_, index) => {
    const externalId = `film-${index}`, fetchedAt = new Date().toISOString();
    return [`snapshot:tmdb-fixture:movie:${externalId}`, { cachedAt: fetchedAt, meta: { externalId, kind: "movie", name: externalId, provider: "tmdb-fixture", locale: "en-US", fetchedAt, source: "fixture",
      overview: "", year: 1990 + index, runtimeMinutes: 90, genres: index % 3 ? ["Crime", "Thriller"] : ["Western"], actors: index % 2 ? ["Ada Fixture"] : [], cast: [], directors: index % 2 ? [] : ["Ada Fixture"], rating: 6 + index / 4, voteCount: 10, externalIds: {} } }];
  })));
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", MOVIES, "movies"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.series", SERIES, "series"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.metadata-tmdb-tvdb", METADATA, "metadata-tmdb-tvdb"), { fixtureMode: true });
  await mountServing();
  const resolveProvider = kernel.container.resolve.bind(kernel.container);
  kernel.container.resolve = capability => {
    const provider = resolveProvider(capability);
    return { pluginId: provider.pluginId, capability, invoke: async (operation, payload) => {
      if (compute && operation === "revision") return { revision: null };
      calls.push(operation);
      if (intercept) await intercept(operation);
      return provider.invoke(operation, payload);
    } };
  };
  const libraries = new LibraryRepository(kernel.db);
  films = (await libraries.create({ name: "Films", kind: "movie", rootPath: "/media/films" })).id;
  shows = (await libraries.create({ name: "Shows", kind: "series", rootPath: "/media/shows" })).id;
  url = await kernel.listen("127.0.0.1", 0);

  files = new Map();
  await new VersionProfiles(kernel.db).save(profile("Cinema"), "cinema");
  await invoke(MOVIES, "add-movie", { title: "Fixture Movie", year: 2024, externalId: "tmdb-9001", provider: "tmdb-fixture", overview: "Provider film" });
  for (let index = 0; index < 8; index++) await invoke(MOVIES, "add-movie", { title: `${pick(["Alpha", "Élan", "9 Lives", "Zebra"])} ${index}`, year: 1990 + index, externalId: `film-${index}`, provider: "tmdb-fixture", overview: `Film ${index}` });
  await invoke(SERIES, "add-series", { name: "Fixture Show", year: 2024, externalId: "tvdb-121", provider: "tvdb-fixture", episodes: [1, 2, 3].map(episode => ({ season: 1, episode, title: `Part ${episode}`, stillPath: `/still-${episode}.jpg` })) });
  await invoke(SERIES, "add-series", { name: "Other Show", year: 2010, episodes: [1, 2, 3].map(episode => ({ season: 1, episode })) });
  const movieIds = (await invoke(MOVIES, "list-movies")).movies.map((movie: { movieId: string }) => movie.movieId) as string[];
  for (const itemKey of movieIds) await addFile({ itemKey });
  await addFile({ itemKey: movieIds[0]!, versionId: "cinema", quality: "2160p" });
  await addFile({ itemKey: movieIds[1]!, versionId: "gone", quality: "unknown" });
  for (const show of ["series-fixture-show", "series-other-show"]) for (const episode of [1, 2, 3]) {
    await addFile({ itemKey: `${show}:S01E0${episode}`, kind: "series", path: `/media/shows/${show}/Season 1/${show} S01E0${episode}.mkv` });
  }
  for (const episode of [1, 2, 3, 4]) await addFile({ itemKey: `existing:${episode}`, kind: "series", title: "Loose", path: `/media/shows/Loose/Loose S01E0${episode}.mkv` });
  await addFile({ itemKey: "existing:film" });
}, 60_000);
afterAll(async () => { try { await kernel?.shutdown(); } finally { cleanupTempDirectories(); } });
const allowAll = async () => {
  const libraries = new LibraryRepository(kernel.db);
  await libraries.update(films, { enabled: true });
  await libraries.update(shows, { enabled: true, rootPath: "/media/shows" });
  await grant(one, [films, shows]);
  await grant(two, [films]);
};
beforeEach(async () => { intercept = null; compute = false; await allowAll(); });

/** One change of each input of a row. Every entry must alter an answer at least once, except `quiet` ones. */
const quiet = new Set(["rescan writes the same row", "serving restart"]);
const viewers = () => [admin, one, two];
const movieFiles = () => [...files.values()].filter(file => file.kind === "movie");
const managed = async () => (await invoke(MOVIES, "list-movies")).movies as Array<{ movieId: string }>;
/** A movie record that a file uses. */
const shown = async () => { const used = new Set(movieFiles().map(file => file.itemKey)); return pick((await managed()).filter(movie => used.has(movie.movieId))).movieId; };
const changes: Record<string, () => Promise<unknown>> = {
  "watched or unwatched": async () => watch(one, pick(movieFiles()).fileId, random() < 0.6),
  "finished playback": async () => progress(pick([admin, one, two]), pick(movieFiles()).fileId, DURATION),
  "legacy completion": async () => { const id = `file-00${1 + ++number % 5}`; if (files.has(id)) await progress(two, id, 5_000 + number); },
  "unfinished progress": async () => progress(two, pick(movieFiles()).fileId, 20_000 + ++number),
  "granted libraries": async () => grant(pick([one, two]), pick([[films, shows], [films], [shows], []])),
  "disabled library": async () => { const libraries = new LibraryRepository(kernel.db), id = pick([films, shows]); await libraries.update(id, { enabled: !(await libraries.get(id))!.enabled }); },
  "moved library root": async () => { const libraries = new LibraryRepository(kernel.db); await libraries.update(shows, { rootPath: (await libraries.get(shows))!.rootPath === "/media/shows" ? "/elsewhere" : "/media/shows" }); },
  "new file": async () => addFile({ itemKey: pick(await managed()).movieId, quality: pick(["720p", "2160p"]), versionId: pick(["default", "cinema"]) }),
  "deleted file": async () => removeFile(pick(movieFiles().slice(2))),
  "identified file": async () => { const file = pick(movieFiles()); file.itemKey = pick(await managed()).movieId; file.title = `Again ${++number}`; await invoke(SERVING, "register-entry", entryOf(file)); },
  "restored entries": async () => { const all = [...files.values()]; pick(all).title = `Restored ${++number}`; pick(all).versionId = pick(["default", "cinema"]); await invoke(SERVING, "restore-entries", { reset: true, final: true, entries: all.map(entryOf) }); },
  "file quality": async () => setCatalog(pick([...files.keys()]), { quality: pick(["480p", "720p", "1080p", "2160p"]) }),
  "file quality from another connection": async () => {
    const other = await openDatabase({ dialect: "sqlite", sqlitePath: getSqliteDatabase(kernel.db)!.name });
    try { await other.updateTable("media_catalog").set({ quality: `q${++number}` }).where("fileId", "=", pick([...files.keys()])).execute(); } finally { await other.destroy(); }
  },
  "rescan writes the same row": async () => setCatalog("file-001", { quality: (await kernel.db.selectFrom("media_catalog").select("quality").where("fileId", "=", "file-001").executeTakeFirstOrThrow()).quality }),
  "file path": async () => { const file = pick([...files.values()].filter(entry => entry.itemKey.startsWith("existing:") && entry.kind === "series")); await setCatalog(file.fileId, { path: `/media/shows/${pick(["Loose", "Apart", `Folder ${number}`])}/${pick(["Loose", "Apart"])} S01E0${pick([1, 2, 3, 4])}-${++number}.mkv` }); },
  "movie record": async () => invoke(MOVIES, "update-movie", { movieId: await shown(), title: `${pick(["Beta", "Ötzi", "1 Day"])} ${++number}`, year: 1980 + number % 40, overview: `Edited ${number}` }),
  "movie artwork link": async () => {
    const movieId = await shown(), { artworkUrl } = await invoke(MOVIES, "get-movie", { movieId });
    await invoke(MOVIES, "update-movie", { movieId, artworkUrl: artworkUrl ? null : "https://image.tmdb.org/t/p/w342/a.jpg", manualFields: ["artworkUrl"] });
  },
  "deleted movie record": async () => { const all = await managed(); if (all.length > 4) await invoke(MOVIES, "delete-movie", { movieId: pick(all).movieId }); },
  "series record": async () => invoke(SERIES, "update-series", { seriesId: pick(["series-fixture-show", "series-other-show"]), name: `${pick(["Kappa", "Émile"])} ${++number}` }),
  "series episodes": async () => invoke(SERIES, "add-series", { name: "Other Show", episodes: [1, 2, 3].map(episode => ({ season: 1, episode, title: `Title ${++number}`, ...(random() < 0.4 ? { stillPath: `/s${number}.jpg` } : {}) })) }),
  "provider snapshot": async () => invoke(METADATA, "details", { ...pick([{ kind: "movie", externalId: "tmdb-9001" }, { kind: "series", externalId: "tvdb-121", metadataOnly: true }]), name: "x", refresh: true }),
  "version profile name": async () => new VersionProfiles(kernel.db).save(profile(`Cut ${++number}`), "cinema"),
  "deleted version profile": async () => new PluginDocumentStore(kernel.db).delete("dev.tantalar.core.version-profiles", "cinema"),
  "custom artwork": async () => { const store = new ManagedArtworkStore(kernel.db), id = await shown(); if (random() < 0.7) await store.write("movie", id, pick(["poster", "backdrop"]), Buffer.from([++number])); else await store.remove("movie", id); },
  "serving restart": async () => { await kernel.supervisor.unmount(SERVING_ID); await mountServing(); },
};
const queries = () => pick([
  `explorer=1&filter_kind=movie&page=${pick([1, 2, 3])}&pageSize=${pick([4, 7])}`,
  `explorer=1&filter_kind=${pick(["movie", "series"])}&sort=${pick(["year", "rating", "qualityProfile", "title"])}&desc=${pick(["true", "false"])}&page=${pick([1, 2])}&pageSize=5`,
  `explorer=1&filter_watched=${pick(["watched", "unwatched"])}&sort=title`,
  `explorer=1&filter_initial=${pick(["A", "B", "E", "%23"])}&search=${pick(["", "1", "e"])}`,
  `explorer=1&filter_qualityProfile=${pick(["1080p", "2160p"])}&filter_libraryId=${films}`,
  `group=series&page=${pick([1, 2])}&pageSize=2&sort=${pick(["title", "year", "qualityProfile"])}`,
  `group=series&filter_watched=unwatched&search=${pick(["", "o"])}`,
]);

describe("kept explorer lists", () => {
  it("answers later pages, filters and sorts without a new browse, and the pages of an order without a new sort", async () => {
    await page(one, ALL_FILES);
    await page(one, ALL_SHOWS);
    expect(await browses(async () => {
      for (const query of ["explorer=1&filter_kind=movie&page=3&pageSize=4", "explorer=1&filter_kind=movie&page=1&pageSize=4", "explorer=1&sort=year&desc=true", "group=series&page=2&pageSize=1"]) await list(one, query);
    })).toBe(0);
    await checked(one, "explorer=1&filter_kind=movie&page=3&pageSize=4");
  });

  it("shares one computation between two parallel first requests", async () => {
    await grant(two, [films, shows]);
    let pages: Page[] = [];
    expect(await browses(async () => { pages = await Promise.all([page(two, "explorer=1&page=1&pageSize=6"), page(two, "explorer=1&page=3&pageSize=6")]); })).toBe(1);
    const all = (await page(two, ALL_FILES)).items.map(item => item.fileId);
    expect(pages.map(entry => entry.items.map(item => item.fileId))).toEqual([all.slice(0, 6), all.slice(12, 18)]);
  });

  it("answers title pages, person pages and the Home shelves again without the library", async () => {
    const asked = [related("file-003"), related("file-004"), PERSON, SHELVES];
    const first = await Promise.all(asked.map(query => checked(one, query)));
    first.forEach((answer, index) => expect(answer.items.length, asked[index]).toBeGreaterThan(0));
    await Promise.all(asked.map(query => list(one, query)));
    calls = [];
    for (const query of [...asked, related("file-005")]) await list(one, query);
    // Not even the titles in progress are read again.
    expect(calls.filter(call => call !== "revision")).toEqual([]);
    await checked(one, related("file-005"));
  });

  it("answers Home, History and a title page again without the provider, and shows a new playback position at once", async () => {
    const show = [...files.values()].find(file => file.itemKey.startsWith("series-fixture"))!.fileId;
    const ask = async () => [await list(one, "view=home"), (await request(one, "/api/v1/history")).text, await list(one, `seriesOf=${show}`), await list(one, "lookup=1&file=file-004&file=file-005")];
    const first = await ask();
    calls = [];
    expect(await ask()).toEqual(first);
    expect(calls.filter(call => call !== "revision")).toEqual([]);
    for (const positionMs of [70_000, 80_000]) {
      await progress(one, "file-004", positionMs);
      const [home, history] = await ask();
      expect((JSON.parse(home!) as { continueWatching: unknown[] }).continueWatching).toContainEqual(expect.objectContaining({ fileId: "file-004", positionMs }));
      expect((JSON.parse(history!) as { history: unknown[] }).history).toContainEqual(expect.objectContaining({ fileId: "file-004", positionMs }));
    }
  });

  it("answers the title page of a show when other lists pushed out some of its lists", async () => {
    const show = related([...files.values()].find(file => file.itemKey.startsWith("series-other"))!.fileId);
    for (let others = KEPT_LISTS - 3; others <= KEPT_LISTS + 1; others++) {
      // A new revision starts without lists. The person page then keeps the titles and the cards of both kinds.
      await watch(one, "file-007", others % 2 === 0);
      await list(one, PERSON);
      // The first filter keeps the files too.
      for (let index = 1; index < others; index++) await list(one, `explorer=1&filter_initial=${String.fromCharCode(64 + index)}`);
      await checked(one, show);
    }
  });

  it("answers a title page, a person page and the Home shelves from the present grant", async () => {
    const film = "file-003", show = [...files.values()].find(file => file.itemKey.startsWith("series-other"))!.fileId;
    const libraries = async (query: string) => new Set((await checked(one, query)).items.map(item => item.libraryId));
    const status = async (fileId: string) => (await request(one, `/api/v1/library?${related(fileId)}`)).status;
    expect([await status(film), await status(show)]).toEqual([200, 200]);
    expect(await libraries(SHELVES)).toEqual(new Set([films, shows]));
    await grant(one, [films]);
    expect([await status(film), await status(show)]).toEqual([200, 404]);
    expect(await libraries(SHELVES)).toEqual(new Set([films]));
    await grant(one, [shows]);
    expect([await status(film), await status(show)]).toEqual([404, 200]);
    expect(await libraries(SHELVES)).toEqual(new Set([shows]));
    expect((await checked(one, PERSON)).total).toBe(0);
  });

  it("removes the rows of a revoked grant from the next page, for that viewer only", async () => {
    expect((await page(one, ALL_FILES)).items.some(item => item.libraryId === shows)).toBe(true);
    const before = await list(admin, ALL_FILES);
    await grant(one, [films]);
    expect((await checked(one, ALL_FILES)).items.every(item => item.libraryId === films)).toBe(true);
    expect((await checked(one, ALL_SHOWS)).total).toBe(0);
    await grant(one, []);
    expect(await checked(one, ALL_FILES)).toMatchObject({ items: [], total: 0 });
    expect(await browses(async () => expect(await list(admin, ALL_FILES)).toBe(before))).toBe(0);
  });

  it("keeps an administrator session and an API key for the same viewer apart", async () => {
    // The session sees every library. The key has only the libraries of the account.
    await grant(admin, [films]);
    const { key } = await kernel.auth.createApiKey("kept-lists", ["serving.read"]);
    const keyed: Viewer = { id: admin.id, headers: { authorization: `Bearer ${key}` } }, asKey = `${ALL_FILES}&viewerId=${admin.id}`;
    const apart = async () => {
      expect((await checked(admin, ALL_FILES)).items.some(item => item.libraryId === shows)).toBe(true);
      const { items } = await checked(keyed, asKey);
      expect(items.length).toBeGreaterThan(0);
      expect(items.every(item => item.libraryId === films)).toBe(true);
    };
    await apart();
    await apart();
    // Requests at the same time can meet each other's libraries, as before. No later request gets such a list.
    for (let round = 0; round < 5; round++) {
      await Promise.all([list(admin, ALL_FILES), list(keyed, asKey), list(admin, ALL_FILES), list(keyed, asKey)]);
      expect((await page(keyed, asKey)).items.every(item => item.libraryId === films)).toBe(true);
      expect((await page(admin, ALL_FILES)).items.some(item => item.libraryId === shows)).toBe(true);
    }
  });

  it("shows a watched change to an immediate request, and keeps the lists of other viewers", async () => {
    await page(two, ALL_FILES);
    for (const watched of [true, false, true]) {
      await page(one, ALL_FILES);
      expect((await watch(one, "file-004", watched)).status).toBe(200);
      expect((await page(one, ALL_FILES)).items.find(item => item.fileId === "file-004")).toMatchObject({ watched });
      expect((await page(one, "explorer=1&filter_watched=watched&pageSize=100")).items.some(item => item.fileId === "file-004")).toBe(watched);
    }
    expect(await browses(() => list(two, ALL_FILES))).toBe(0);
  });

  it("keeps a list while a playback position is saved, until the title is complete", async () => {
    await page(one, ALL_FILES);
    expect(await browses(async () => { for (let n = 1; n <= 4; n++) { await progress(one, "file-005", n * 10_000); await list(one, ALL_FILES); } })).toBe(0);
    await progress(one, "file-005", DURATION);
    expect(await row(one, "file-005")).toMatchObject({ watched: true });
  });

  it("follows completions that only the old history holds", async () => {
    // Two saves push the completion of file-001 out of the last 100 rows, and the title keeps its mark. One save ends the unplay of file-002.
    expect([await row(one, "file-001"), await row(one, "file-002")]).toMatchObject([{ watched: true }, { watched: false }]);
    await progress(one, "file-001", 2_000);
    expect(await row(one, "file-001")).toMatchObject({ watched: true });
    await progress(one, "file-001", 3_000);
    await progress(one, "file-002", 2_000);
    expect([await row(one, "file-001"), await row(one, "file-002")]).toMatchObject([{ watched: true }, { watched: true }]);
  });

  it("follows a completion that only an old position holds", async () => {
    for (const [viewer, fileId] of [[one, "file-003"], [admin, "file-001"]] as const) {
      expect(await row(viewer, fileId)).toMatchObject({ watched: true });
      // A second viewing keeps the mark. An unwatch removes it.
      await progress(viewer, fileId, 2_000);
      expect(await row(viewer, fileId)).toMatchObject({ watched: true });
      await watch(viewer, fileId, false);
      expect(await row(viewer, fileId)).toMatchObject({ watched: false });
    }
  });

  it("shows the state after a serving restart, also when the counters are the same", async () => {
    const restart = changes["serving restart"]!;
    await watch(one, "file-006", true);
    await restart();
    await page(one, ALL_FILES);
    await watch(one, "file-006", false);
    await restart();
    expect((await page(one, ALL_FILES)).items.find(item => item.fileId === "file-006")).toMatchObject({ watched: false });
  });

  it("shows a changed title after a restart of the plugin, also when the counters are the same", async () => {
    const id = "dev.tantalar.plugin.movies", file = files.get("file-004")!;
    const restart = async () => { await kernel.supervisor.unmount(id); await kernel.supervisor.mount(manifest(id, MOVIES, "movies"), {}); };
    await restart();
    for (const title of ["First", "Second"]) {
      await invoke(MOVIES, "update-movie", { movieId: file.itemKey, title });
      expect(await row(one, file.fileId)).toMatchObject({ title });
      await restart();
    }
  });

  it("shows a changed quality and version name", async () => {
    const file = [...files.values()].find(entry => entry.versionId === "cinema")!;
    expect(await row(one, file.fileId)).toMatchObject({ qualityProfile: "2160p", versionName: "Cinema" });
    await setCatalog(file.fileId, { quality: "1440p" });
    expect(await row(one, file.fileId)).toMatchObject({ qualityProfile: "1440p" });
    await new VersionProfiles(kernel.db).save(profile("Festival"), "cinema");
    expect(await row(one, file.fileId)).toMatchObject({ versionName: "Festival" });
  });

  it("shows a new file and drops a deleted one", async () => {
    const { total } = await page(one, ALL_FILES);
    const file = await addFile({ itemKey: "existing:fresh", title: "Fresh" });
    expect(await row(one, file.fileId)).toMatchObject({ title: "Fresh" });
    await removeFile(file, async () => expect(await row(one, file.fileId)).toBeUndefined());
    expect((await page(one, ALL_FILES)).total).toBe(total);
  });

  it("shows a title that a plugin announces before it saves it", async () => {
    const file = await addFile({ itemKey: "movie-announced-2020", title: "Raw" });
    expect((await row(one, file.fileId))!.title).toBe("Raw");
    // The plugin waits for the subscriber, so it saves after this answer.
    let seen: Page | undefined;
    const stop = kernel.bus.subscribe("dev.tantalar.event.movie", async () => { seen ??= await page(one, ALL_FILES); });
    try { await invoke(MOVIES, "add-movie", { title: "Announced", year: 2020 }); } finally { stop(); }
    expect(seen!.items.find(item => item.fileId === file.fileId)).toMatchObject({ title: "Announced", year: 2020 });
    await removeFile(file);
  });

  it("shows a changed title when the plugin cannot save it", async () => {
    const file = files.get("file-003")!, sqlite = getSqliteDatabase(kernel.db)!;
    await page(one, ALL_FILES);
    sqlite.exec("CREATE TEMP TRIGGER refuse_movies BEFORE UPDATE ON main.plugin_documents WHEN NEW.plugin_id = 'dev.tantalar.plugin.movies' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    try { await invoke(MOVIES, "update-movie", { movieId: file.itemKey, title: "Unsaved" }); } finally { sqlite.exec("DROP TRIGGER temp.refuse_movies"); }
    expect(await row(one, file.fileId)).toMatchObject({ title: "Unsaved" });
  });

  it("does not keep an answer that a change overtook", async () => {
    await watch(one, "file-007", true);
    await watch(one, "file-007", false);
    // The rows are read. Their titles are not.
    let read = false;
    intercept = async operation => {
      if (operation === "browse") read = true;
      else if (read && operation === "revision") { intercept = null; await watch(one, "file-007", true); }
    };
    expect((await page(one, ALL_FILES)).items.find(item => item.fileId === "file-007")).toMatchObject({ watched: false });
    expect(await row(one, "file-007")).toMatchObject({ watched: true });
  });

  it("keeps no failed computation", async () => {
    await watch(one, "file-006", true);
    let failures = 0;
    intercept = async operation => {
      if (operation !== "browse" || failures++ > 0) return;
      await new Promise(done => setTimeout(done, 100));
      throw new Error("request call browse timed out");
    };
    const first = await Promise.all([1, 2].map(() => request(one, `/api/v1/library?${ALL_FILES}`)));
    expect(first.map(answer => answer.status)).toEqual([500, 500]);
    expect(await row(one, "file-006")).toMatchObject({ watched: true });
  });

  it("keeps no list whose enrichment missed a provider answer", async () => {
    for (const reads of [["get-movies", "get-movie"], ["get-series-batch", "get-series"], ["details-batch", "details"]]) {
      await watch(one, "file-007", (await row(one, "file-007"))!.watched !== true);
      // Each provider has a new state, so none of its earlier answers is used.
      await invoke(METADATA, "details", { kind: "movie", externalId: "tmdb-9001", name: "x", refresh: true });
      await invoke(MOVIES, "update-movie", { movieId: files.get("file-001")!.itemKey, overview: `Edited ${++number}` });
      await invoke(SERIES, "update-series", { seriesId: "series-fixture-show", name: `Fixture Show ${number}` });
      intercept = operation => { if (reads.includes(operation)) throw new Error(`request call ${operation} timed out`); };
      const partial = [await list(one, ALL_FILES), await list(one, ALL_SHOWS)];
      for (const query of [SHELVES, PERSON, related("file-003")]) await list(one, query);
      intercept = null;
      expect([await list(one, ALL_FILES), await list(one, ALL_SHOWS)]).not.toEqual(partial);
      for (const query of [ALL_FILES, ALL_SHOWS, SHELVES, PERSON, related("file-003")]) await checked(one, query);
    }
  });

  it("computes each answer while a state is unknown", async () => {
    await page(one, ALL_FILES);
    const sqlite = getSqliteDatabase(kernel.db)!;
    sqlite.exec("BEGIN");
    try { expect(await browses(async () => { await list(one, ALL_FILES); await list(one, ALL_FILES); })).toBe(2); } finally { sqlite.exec("ROLLBACK"); }
    // A failed read of the change counter.
    sqlite.exec("ALTER TABLE temp.list_changes RENAME TO list_changes_away");
    try { expect(await browses(async () => { await list(one, ALL_FILES); await list(one, ALL_FILES); })).toBe(2); } finally { sqlite.exec("ALTER TABLE temp.list_changes_away RENAME TO list_changes"); }
    // A provider without the operation, as an older or third-party one.
    intercept = operation => { if (operation === "revision") throw new Error("unknown operation revision"); };
    expect(await browses(async () => { await list(one, ALL_FILES); await list(one, ALL_FILES); })).toBe(2);
  });

  it("equals a new computation after random changes of every input", async () => {
    const visible = new Set<string>();
    const names = Object.keys(changes);
    // Some random steps change nothing, for example an unwatched mark on an unwatched title. More rounds then follow.
    const unseen = () => names.some(name => !quiet.has(name) && !visible.has(name));
    for (let round = 0; round < 5 || (round < 15 && unseen()); round++) {
      for (const name of [...names].sort(() => random() - 0.5)) {
        const asked = viewers().flatMap(viewer => [ALL_FILES, ALL_SHOWS, queries(), queries(), SHELVES, PERSON, related(pick([...files.keys()])), "view=home", "history",
          `lookup=1&file=${pick([...files.keys()])}&item=${encodeURIComponent(pick([...files.values()]).itemKey)}`, `seriesOf=${pick([...files.keys()])}`].map(query => ({ viewer, query })));
        // A title that the viewer may not see, and a movie as a series, get the answer 404.
        const answers = () => Promise.all(asked.map(async ({ viewer, query }) => {
          const { status, text } = await request(viewer, query === "history" ? "/api/v1/history" : `/api/v1/library?${query}`);
          expect(/^(?:relatedTo|seriesOf)/.test(query) ? [200, 404] : [200], text.slice(0, 300)).toContain(status);
          return text;
        }));
        if (random() < 0.7) await allowAll();
        const before = await answers();
        await changes[name]!();
        const kept = await answers(), expected = await computed(answers);
        kept.forEach((answer, index) => expect(answer, `${name}, round ${round}, viewer ${viewers().indexOf(asked[index]!.viewer)}, ${asked[index]!.query}`).toBe(expected[index]));
        if (expected.some((answer, index) => answer !== before[index])) visible.add(name);
      }
    }
    expect(names.filter(name => !visible.has(name))).toEqual([...quiet].filter(name => !visible.has(name)));
  }, 120_000);
});

describe("KeptLists", () => {
  it("keeps few viewers and few lists, and drops the least recently used first", async () => {
    const lists = new KeptLists();
    let runs = 0;
    const get = (viewer: string, key: string, revision: string | null = "r1") => lists.get(viewer, revision, key, async () => ++runs);
    for (let index = 0; index <= KEPT_LISTS; index++) { await get("a", `list-${index}`); await get("a", "rows"); }
    expect(runs).toBe(KEPT_LISTS + 2);
    await get("a", "list-0");
    expect(runs).toBe(KEPT_LISTS + 3);
    for (let index = 0; index < KEPT_VIEWERS; index++) await get(`viewer-${index}`, "rows");
    runs = 0;
    await get(`viewer-${KEPT_VIEWERS - 1}`, "rows");
    expect(runs).toBe(0);
    await get("a", "rows");
    expect(runs).toBe(1);
    await get("a", "rows", "r2");
    await get("a", "rows", null);
    expect(runs).toBe(3);
  });

  it("computes a list again after its maximum age, and releases the lists of a viewer who left", async () => {
    vi.useFakeTimers();
    try {
      const lists = new KeptLists();
      let runs = 0;
      const get = (viewer: string) => lists.get(viewer, "r1", "rows", async () => ++runs);
      await get("a");
      vi.advanceTimersByTime(KEPT_MAX_AGE_MS - 1);
      await get("b");
      expect(await get("a")).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1);
      expect(vi.getTimerCount()).toBe(1);
      expect(await get("a")).toBe(3);
      expect(await get("b")).toBe(2);
      vi.advanceTimersByTime(KEPT_MAX_AGE_MS);
      expect(vi.getTimerCount()).toBe(0);
      expect(await get("b")).toBe(4);
    } finally { vi.useRealTimers(); }
  });
});

describe("createServingInvoke", () => {
  it("shares a short answer until the provider changes, and does not keep a very long one", async () => {
    let revision = "r1", rows = 500, sent = 0;
    const provider = { invoke: async (operation: string) => operation === "revision" ? { revision } : { rows: Array(rows).fill({}), sent: ++sent } };
    const ask = createServingInvoke({ resolve: () => provider } as never);
    const lookup = () => ask("lookup", { seriesKey: "series:one" }) as Promise<{ sent: number }>;
    expect((await lookup()).sent).toBe(1);
    expect((await lookup()).sent).toBe(1);
    revision = "r2";
    rows = 501;
    expect((await lookup()).sent).toBe(2);
    expect((await lookup()).sent).toBe(3);
  });
});
