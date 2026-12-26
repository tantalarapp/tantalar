import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db, type LibraryRecord } from "@tantalar/db";
import { CatalogRematch, REMATCH_FAULT_LIMIT, rematchFile, rematchFinish, rematchSettle, type RematchFileDeps, type RematchStatus } from "../apps/server/src/catalog-rematch.js";
import { SeriesAcquisitions } from "../apps/server/src/catalog-identification.js";
import { identificationPacing, metadataWaitReason } from "../apps/server/src/metadata-pacing.js";
import { catalogPath } from "../apps/server/src/catalog-probes.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { LibraryService } from "../apps/server/src/library.js";
import { AuthService } from "../apps/server/src/auth.js";
import { boot } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";

// Retry identification from saved data for unmatched rows only.

type Candidate = { kind: "series" | "movie"; name: string; externalId: string; provider: string; year?: number };
const office: Candidate = { kind: "series", name: "The Office", externalId: "us", provider: "tmdb", year: 2005 };
const arrival: Candidate = { kind: "movie", name: "Arrival", externalId: "329865", provider: "tmdb", year: 2016 };
const officeEpisodes = ["Fun Run", "Dunder Mifflin Infinity", "Chair Model", "Job Fair"].map((title, index) => ({ season: 4, episode: index + 1, title }));

let dir: string;
let db: Kysely<Db>;
let catalog: MediaCatalogRepository;
let libraries: LibraryRepository;
let service: LibraryService;
let container: ServiceContainer;
let movies: LibraryRecord, tv: LibraryRecord, off: LibraryRecord;
let serving: string[];
let failServing: boolean;
let failFlush: boolean;
let outage: boolean;
let scanSnapshots: boolean;
const durations = new Map<string, number>();
/** Series plugin calls. With `saved`, the fake plugin keeps the series it adds, as the real plugin does. */
let seriesCalls: Array<[string, Record<string, unknown>]>;
let saved: Array<Record<string, unknown>> | null;
let unregisterSeries: () => void;
let markAcquired: (payload: Record<string, unknown>) => void;
const ids: Record<string, string> = {};

async function file(library: LibraryRecord, name: string, relativePath: string, itemKey?: string) {
  const path = join(library.rootPath, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "video bytes");
  ids[name] = (await catalog.put({ libraryId: library.id, itemKey: itemKey ?? `existing:${name}`, path, quality: "1080p", method: "existing", sourceHash: name })).record.fileId;
  return path;
}
const keyOf = async (name: string) => (await catalog.get(ids[name]!))?.itemKey;

function register(options: { movies?: boolean; series?: boolean; metadata?: boolean } = {}) {
  container = new ServiceContainer();
  if (options.metadata !== false) container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async (operation, payload) => {
    if (outage) throw new Error("unavailable: provider unavailable (HTTP 503)");
    if (operation === "search") return { candidates: [office, arrival].filter(item => item.name === String(payload.query)) };
    const candidate = [office, arrival].find(item => item.externalId === payload.externalId)!;
    return { found: true, metadata: candidate, episodes: candidate.kind === "series" ? officeEpisodes : [] };
  } });
  const manager = async (operation: string, payload: Record<string, unknown>) => {
    if (operation === "list-series") return { series: saved ?? [] };
    if (operation === "list-movies") return { movies: [] };
    if (operation === "add-series") return { seriesId: `series-${String(payload.externalId)}` };
    if (operation === "add-movie") return { movieId: `movie-${String(payload.externalId)}` };
    if (operation === "get-movie") return { movieId: payload.movieId };
    return { marked: true };
  };
  if (options.series !== false) unregisterSeries = container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async (operation, payload) => {
    seriesCalls.push([operation, payload]);
    if (operation === "add-series" && saved) saved.push({ seriesId: `series-${String(payload.externalId)}`, externalId: payload.externalId, provider: payload.provider });
    if (operation === "get-series" && saved) return { seriesId: payload.seriesId, episodes: officeEpisodes.map(episode => ({ ...episode, episodeKey: `S04E0${episode.episode}` })) };
    if (operation === "mark-acquired") markAcquired(payload);
    return manager(operation, payload);
  } });
  if (options.movies !== false) container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: manager });
  container.register({ pluginId: "serving", capability: "dev.tantalar.capability.serving", invoke: async (operation, payload) => {
    if (operation === "flush-scan") {
      serving.push("flush");
      if (failFlush) throw new Error("serving restarting");
      return { flushed: true };
    }
    if (failServing) throw new Error("serving unavailable");
    serving.push(`${operation}:${String(payload.itemKey)}`);
    return { registered: payload.fileId };
  } });
}

const fileDeps = (): RematchFileDeps => ({ container, db, path: catalogPath, durationMs: fileId => durations.get(fileId), scanSnapshots,
  entry: (current, lib) => ({ fileId: current.fileId, itemKey: current.itemKey, versionId: current.versionId, libraryId: lib.id, title: "t", kind: "movie",
    container: "mkv", videoCodec: "h264", audioCodec: "aac", audioTracks: [], sizeBytes: 1, subtitles: [], quality: "1080p" }) });

/** The kernel's wiring, with saved probe durations and serving entries for every file. */
function rematch(waitMs = 5, finish = () => rematchFinish(container, scanSnapshots)) {
  return new CatalogRematch({
    db, libraries, waitMs,
    exclusive: (libraryId, work) => service.exclusive(libraryId, work),
    busy: async libraryId => service.isBusy(libraryId),
    container,
    durationMs: fileId => durations.get(fileId),
    identify: (record, library, paths, acquisitions) => rematchFile(fileDeps(), record, library, paths, acquisitions),
    settle: (acquisitions, library) => rematchSettle(fileDeps(), acquisitions, library),
    finish,
  });
}

async function finished(run: CatalogRematch): Promise<RematchStatus> {
  for (let i = 0; i < 500; i++) {
    const status = await run.status();
    if (status.state !== "running") return status;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("the retry did not finish");
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "tantalar-rematch-")));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  catalog = new MediaCatalogRepository(db);
  libraries = new LibraryRepository(db);
  service = new LibraryService({ bus: new EventBus(db), libraries, mediaCatalog: catalog });
  for (const name of ["movies", "tv", "off"]) await mkdir(join(dir, name));
  movies = await libraries.create({ name: "Movies", kind: "movie", rootPath: join(dir, "movies") });
  tv = await libraries.create({ name: "TV", kind: "series", rootPath: join(dir, "tv") });
  off = await libraries.create({ name: "Old", kind: "movie", rootPath: join(dir, "off") });
  await db.updateTable("libraries").set({ enabled: 0 }).where("id", "=", off.id).execute();
  off = (await libraries.get(off.id))!;
  seriesCalls = []; saved = null; markAcquired = () => {};
  serving = []; failServing = false; failFlush = false; outage = false; scanSnapshots = true; durations.clear();
  register();
});
afterEach(async () => { await db.destroy(); await rm(dir, { recursive: true, force: true }); });

describe("catalog rematch", () => {
  it("matches unmatched files with saved data and the library's full file list, and counts only eligible files", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    // Combined double broadcasts: only the season's full file list places the later files.
    const season = ["S04E01 S04E02 - The Office US Fun Run", "S04E03-04 - Dunder Mifflin Infinity", "S04E05 - The Chair Model", "S04E06 - Job Fair"];
    for (const [index, name] of season.entries()) await file(tv, `o${index + 1}`, `The Office (2005)/Season 4/The Office - ${name}.mkv`);
    await file(tv, "apple-episode", "The Office (2005)/Season 4/._The Office - S04E05 - The Chair Model.mkv");
    // Not eligible: matched and manually matched files, catalog artefacts, a disabled library.
    await file(movies, "manual", "Heat (1995)/Heat (1995) 2160p.mkv", "movie-manual-choice");
    await file(movies, "apple", "Arrival (2016)/._Arrival (2016) 1080p.mkv");
    await file(movies, "sample", "Arrival (2016)/Arrival (2016) 1080p-sample.mkv");
    durations.set(ids.sample!, 60_000);
    await file(off, "disabled", "Arrival (2016) 720p.mkv");

    const run = rematch();
    expect(await run.status()).toEqual({ state: "idle", total: 5, checked: 0, matched: 0, errors: 0 });
    const started = await run.start();
    expect(started).toMatchObject({ started: true, status: { state: "running", total: 5 } });
    expect(await finished(run)).toEqual({ state: "completed", total: 5, checked: 5, matched: 5, errors: 0 });

    expect(await keyOf("arrival")).toBe("movie-329865");
    expect(await Promise.all(["o1", "o2", "o3", "o4"].map(keyOf))).toEqual([1, 2, 3, 4].map(n => `series-us:S04E0${n}`));
    expect([await keyOf("manual"), await keyOf("apple"), await keyOf("sample"), await keyOf("disabled")])
      .toEqual(["movie-manual-choice", "existing:apple", "existing:sample", "existing:disabled"]);
    // Serving takes each new match through the scan path and writes one snapshot at the end.
    expect(serving.filter(call => call !== "flush")).toHaveLength(5);
    expect(serving.every(call => call === "flush" || call.startsWith("register-scan-entry:"))).toBe(true);
    expect(serving.at(-1)).toBe("flush");
    expect(serving.filter(call => call === "flush")).toHaveLength(1);
    // No file was deleted or moved.
    for (const name of ["arrival", "apple", "sample", "o1"]) expect((await stat((await catalog.get(ids[name]!))!.path)).isFile()).toBe(true);
  });

  it("uses a single serving registration per file without scan snapshots", async () => {
    scanSnapshots = false;
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ state: "completed", matched: 1 });
    expect(serving).toEqual(["register-entry:movie-329865"]);
  });

  it("waits for a scan's library lock and keeps a manual match saved meanwhile", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    await file(movies, "other", "Arrival (2016)/Arrival (2016) 720p.mkv");
    let release!: () => void;
    const scan = service.exclusive(movies.id, () => new Promise<void>(resolve => { release = resolve; }));
    const run = rematch();
    await run.start();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(await run.status()).toMatchObject({ state: "running", checked: 0, stage: "library" });
    expect(await keyOf("arrival")).toBe("existing:arrival");
    // An administrator matches the file manually while the scan runs.
    await db.updateTable("media_catalog").set({ itemKey: "movie-manual" }).where("fileId", "=", ids.arrival!).execute();
    release();
    await scan;
    expect(await finished(run)).toMatchObject({ state: "completed", total: 2, checked: 2, errors: 0 });
    expect(await keyOf("arrival")).toBe("movie-manual");
  });

  it("reports a provider wait for this file, then clears the progress details", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    const provider = container.resolve("dev.tantalar.capability.metadata-provider");
    vi.spyOn(provider, "invoke").mockRejectedValueOnce(new Error("deferred: background metadata budget in use; retry_after_ms=42000"));
    let release!: () => void;
    const sleep = vi.spyOn(identificationPacing, "sleep").mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const run = rematch();
    await run.start();
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledWith(42000));
    const status = await run.status();
    release();
    const result = await finished(run);
    sleep.mockRestore();
    expect(status).toMatchObject({ stage: "metadata", fileName: "Arrival (2016) 1080p.mkv", checked: 0, retryAt: expect.any(Number),
      waitReason: "budget" });
    expect(result).toEqual({ state: "completed", total: 1, checked: 1, matched: 1, errors: 0 });
  });

  it("names the limit that refused a lookup in the wait reason", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    const provider = container.resolve("dev.tantalar.capability.metadata-provider");
    vi.spyOn(provider, "invoke")
      .mockRejectedValueOnce(new Error("rate_limited: provider reported rate limiting (HTTP 429); retry_after_ms=39000; limiter=gateway"))
      .mockRejectedValueOnce(new Error("deferred: provider cooldown; retry_after_ms=20000; limiter=tmdb"));
    const reasons: unknown[] = [];
    const sleep = vi.spyOn(identificationPacing, "sleep").mockImplementation(async () => {
      reasons.push((await run.status()).waitReason);
    });
    const run = rematch();
    await run.start();
    const result = await finished(run);
    sleep.mockRestore();
    expect(reasons).toEqual(["gateway", "tmdb"]);
    expect(result).toEqual({ state: "completed", total: 1, checked: 1, matched: 1, errors: 0 });
  });

  it("returns the running retry instead of starting a second one", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    let release!: () => void;
    const scan = service.exclusive(movies.id, () => new Promise<void>(resolve => { release = resolve; }));
    const run = rematch();
    expect((await run.start()).started).toBe(true);
    expect(await run.start()).toEqual({ started: false, status: { state: "running", total: 1, checked: 0, matched: 0, errors: 0 } });
    release();
    await scan;
    expect(await finished(run)).toMatchObject({ matched: 1 });
  });

  it("starts a fresh search on the next retry after an empty result", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    const provider = container.resolve("dev.tantalar.capability.metadata-provider");
    vi.spyOn(provider, "invoke").mockResolvedValueOnce({ candidates: [] });
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ matched: 0 });
    await run.start();
    expect(await finished(run)).toMatchObject({ matched: 1 });
  });

  it("does not count a short query as a provider outage", async () => {
    await file(movies, "x", "X (2022)/X (2022).mkv");
    const provider = container.resolve("dev.tantalar.capability.metadata-provider");
    vi.spyOn(provider, "invoke").mockRejectedValueOnce(new Error("query must contain at least 2 characters"));
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ checked: 1, matched: 0, errors: 0 });
  });

  it("does not report a started retry when the initial query fails", async () => {
    vi.spyOn(libraries, "list").mockRejectedValueOnce(new Error("catalog unavailable"));
    expect(await rematch().start()).toMatchObject({ started: false, status: { state: "failed" } });
  });

  it("counts a refused match as checked, not as an error", async () => {
    // Two copies of one movie: the second stays unmatched by the scan's own rule.
    await file(movies, "a", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    await file(movies, "b", "Arrival (2016) copy/Arrival (2016) 1080p.mkv");
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ state: "completed", total: 2, checked: 2, matched: 1, errors: 0 });
  });

  it("stops after repeated provider faults and still writes the serving snapshot", async () => {
    outage = true;
    for (let index = 0; index < REMATCH_FAULT_LIMIT + 3; index++) await file(movies, `m${index}`, `Arrival (2016) ${index}/Arrival (2016) 1080p.mkv`);
    const run = rematch();
    await run.start();
    const status = await finished(run);
    expect(status).toMatchObject({ state: "failed", total: REMATCH_FAULT_LIMIT + 3, checked: REMATCH_FAULT_LIMIT, matched: 0, errors: REMATCH_FAULT_LIMIT });
    expect(status.message).toMatch(/^Stopped after 20 files in a row could not be checked: unavailable/);
    expect(serving).toEqual(["flush"]);
    // A later retry starts again.
    outage = false;
    await run.start();
    expect(await finished(run)).toMatchObject({ state: "completed", matched: 1 });
  });

  it("keeps saved matches when serving fails and says so", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    failServing = true;
    const run = rematch();
    await run.start();
    const status = await finished(run);
    expect(status).toMatchObject({ state: "completed", matched: 1, errors: 0 });
    expect(status.message).toMatch(/could not refresh/);
    expect(await keyOf("arrival")).toBe("movie-329865");
  });

  it("keeps polling until the playback refresh can report its result", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    const flushing = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<void>();
    const run = rematch(5, () => { flushing.resolve(); return snapshot.promise; });
    await run.start();
    await flushing.promise;
    const pending = await run.status();
    snapshot.reject(new Error("serving restarting"));
    await run.stop();
    expect(pending).toMatchObject({ state: "running", checked: 1, matched: 1 });
    expect((await run.status()).message).toMatch(/could not refresh/);
  });

  it("reports a failed final snapshot without undoing matches", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    failFlush = true;
    const run = rematch();
    await run.start();
    expect((await finished(run)).message).toMatch(/could not refresh/);
    expect(await keyOf("arrival")).toBe("movie-329865");
  });

  it("reads the series list once and records a show folder's episodes in one call", async () => {
    saved = [];
    for (const [index, name] of ["Fun Run", "Dunder Mifflin Infinity", "Chair Model", "Job Fair"].entries()) {
      await file(tv, `o${index + 1}`, `The Office (2005)/Season 4/The Office - S04E0${index + 1} - ${name}.mkv`);
    }
    const run = rematch();
    await run.start();
    expect(await finished(run)).toEqual({ state: "completed", total: 4, checked: 4, matched: 4, errors: 0 });
    expect(await Promise.all(["o1", "o2", "o3", "o4"].map(keyOf))).toEqual([1, 2, 3, 4].map(n => `series-us:S04E0${n}`));
    // The first file adds the series. The other files read the list once and the series records all episodes once.
    expect(seriesCalls.filter(([operation]) => operation === "add-series")).toHaveLength(1);
    expect(seriesCalls.filter(([operation]) => operation === "list-series")).toHaveLength(2);
    expect(seriesCalls.filter(([operation]) => operation === "mark-acquired"))
      .toEqual([["mark-acquired", { seriesId: "series-us", episodeKeys: ["S04E01", "S04E02", "S04E03", "S04E04"], durable: true }]]);
    // Serving takes each file after the series recorded its episode.
    expect(serving.filter(call => call !== "flush")).toEqual([1, 2, 3, 4].map(n => `register-scan-entry:series-us:S04E0${n}`));
  });

  it("keeps a discarded batch eligible until the series records its episodes", async () => {
    saved = [];
    const paths = [await file(tv, "o1", "The Office (2005)/Season 4/The Office - S04E01 - Fun Run.mkv"),
      await file(tv, "o2", "The Office (2005)/Season 4/The Office - S04E02 - Dunder Mifflin Infinity.mkv")];
    const pending = new SeriesAcquisitions();
    for (const name of ["o1", "o2"]) {
      const row = (await catalog.get(ids[name]!))!;
      expect(await rematchFile(fileDeps(), row, tv, paths, pending)).toBe("pending");
    }
    // A restart loses the pending batch. Nothing should have published its identities yet.
    expect(await Promise.all(["o1", "o2"].map(keyOf))).toEqual(["existing:o1", "existing:o2"]);
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ state: "completed", total: 2, checked: 2, matched: 2 });
    expect(await Promise.all(["o1", "o2"].map(keyOf))).toEqual(["series-us:S04E01", "series-us:S04E02"]);
  });

  it("leaves pending files eligible if the series provider disappears before the write", async () => {
    saved = [];
    const path = await file(tv, "o1", "The Office (2005)/Season 4/The Office - S04E01 - Fun Run.mkv");
    const pending = new SeriesAcquisitions();
    const row = (await catalog.get(ids.o1!))!;
    await rematchFile(fileDeps(), row, tv, [path], pending);
    unregisterSeries();
    await expect(rematchSettle(fileDeps(), pending, tv)).rejects.toThrow(/no provider/);
    expect(await keyOf("o1")).toBe("existing:o1");
    register();
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ checked: 1, matched: 1, errors: 0 });
  });

  it("counts a provider refusal outside the requested keys as a fault", async () => {
    saved = [];
    markAcquired = () => { throw new Error("unknown episode S01E99"); };
    await file(tv, "o1", "The Office (2005)/Season 4/The Office - S04E01 - Fun Run.mkv");
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ checked: 1, matched: 0, errors: 1 });
    expect(await keyOf("o1")).toBe("existing:o1");
  });

  it("can match a single episode after a rejected double episode in the same folder", async () => {
    saved = [];
    markAcquired = payload => { if ((payload.episodeKeys as string[]).includes("S04E01")) throw new Error("unknown episode S04E01"); };
    await file(tv, "pair", "The Office (2005)/Season 4/The Office - S04E01-E02.mkv");
    await file(tv, "second", "The Office (2005)/Season 4/The Office - S04E02 - Dunder Mifflin Infinity.mkv");
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ checked: 2, matched: 1, errors: 0 });
    expect(await keyOf("pair")).toBe("existing:pair");
    expect(await keyOf("second")).toBe("series-us:S04E02");
  });

  it("keeps a changed assignment out of the series write", async () => {
    saved = [];
    const path = await file(tv, "o1", "The Office (2005)/Season 4/The Office - S04E01 - Fun Run.mkv");
    const pending = new SeriesAcquisitions();
    const row = (await catalog.get(ids.o1!))!;
    expect(await rematchFile(fileDeps(), row, tv, [path], pending)).toBe("pending");
    await db.updateTable("media_catalog").set({ itemKey: "series-manual:S04E01" }).where("fileId", "=", row.fileId).execute();
    await rematchSettle(fileDeps(), pending, tv);
    expect(await keyOf("o1")).toBe("series-manual:S04E01");
    expect(seriesCalls.some(([op]) => op === "mark-acquired")).toBe(false);
  });

  it("keeps a single episode from overlapping an accepted double episode", async () => {
    saved = [];
    await file(tv, "pair", "The Office (2005)/Season 4/The Office - S04E01-E02.mkv");
    await file(tv, "second", "The Office (2005)/Season 4/The Office - S04E02 - Dunder Mifflin Infinity.mkv");
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ state: "completed", checked: 2, matched: 1, errors: 0 });
    expect(await keyOf("pair")).toMatch(/^series-us:S04E01/);
    expect(await keyOf("second")).toBe("existing:second");
  });

  it("leaves a refused episode's file and records the other episodes", async () => {
    saved = [];
    markAcquired = payload => { if ((payload.episodeKeys as string[]).includes("S04E03")) throw new Error("unknown episode S04E03"); };
    for (const [index, name] of ["Fun Run", "Dunder Mifflin Infinity", "Chair Model"].entries()) {
      await file(tv, `o${index + 1}`, `The Office (2005)/Season 4/The Office - S04E0${index + 1} - ${name}.mkv`);
    }
    const run = rematch();
    await run.start();
    expect(await finished(run)).toEqual({ state: "completed", total: 3, checked: 3, matched: 2, errors: 0 });
    expect(await Promise.all(["o1", "o2", "o3"].map(keyOf))).toEqual(["series-us:S04E01", "series-us:S04E02", "existing:o3"]);
    expect(seriesCalls.filter(([operation]) => operation === "mark-acquired").map(([, payload]) => payload.episodeKeys))
      .toEqual([["S04E01", "S04E02", "S04E03"], ["S04E01", "S04E02"]]);
    expect(serving.filter(call => call !== "flush")).toHaveLength(2);
  });

  it("leaves every file unmatched when the series cannot record it", async () => {
    saved = [];
    markAcquired = () => { throw new Error("series plugin restarting"); };
    for (const [index, name] of ["Fun Run", "Dunder Mifflin Infinity"].entries()) {
      await file(tv, `o${index + 1}`, `The Office (2005)/Season 4/The Office - S04E0${index + 1} - ${name}.mkv`);
    }
    const run = rematch();
    await run.start();
    expect(await finished(run)).toEqual({ state: "completed", total: 2, checked: 2, matched: 0, errors: 2 });
    expect([await keyOf("o1"), await keyOf("o2")]).toEqual(["existing:o1", "existing:o2"]);
    // A fault is not replayed: the series recorded none of the episodes.
    expect(seriesCalls.filter(([operation]) => operation === "mark-acquired")).toHaveLength(1);
    expect(serving).toEqual(["flush"]);
  });

  it("counts every settled file when one batch reaches the fault limit", async () => {
    saved = [];
    markAcquired = () => { throw new Error("series plugin restarting"); };
    const total = REMATCH_FAULT_LIMIT + 2;
    for (let i = 0; i < total; i++) {
      await file(tv, `copy${i}`, `The Office (2005)/Season 4/The Office - S04E01 - Fun Run.1080p.copy${i}.mkv`);
    }
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ state: "failed", checked: total, matched: 0, errors: total });
    expect(seriesCalls.filter(([op]) => op === "mark-acquired")).toHaveLength(1);
  });

  it("records the current file's episode at shutdown and leaves the rest of the batch", async () => {
    saved = [];
    for (const [index, name] of ["Fun Run", "Dunder Mifflin Infinity", "Chair Model"].entries()) {
      await file(tv, `o${index + 1}`, `The Office (2005)/Season 4/The Office - S04E0${index + 1} - ${name}.mkv`);
    }
    let stopped: Promise<void> | undefined;
    // Shutdown begins while the first file is checked.
    const run: CatalogRematch = new CatalogRematch({
      db, libraries, waitMs: 5, container,
      exclusive: (libraryId, work) => service.exclusive(libraryId, work),
      busy: async libraryId => service.isBusy(libraryId),
      identify: async (record, library, paths, acquisitions) => {
        const outcome = await rematchFile(fileDeps(), record, library, paths, acquisitions);
        stopped ??= run.stop();
        return outcome;
      },
      settle: (acquisitions, library) => rematchSettle(fileDeps(), acquisitions, library),
    });
    await run.start();
    expect(await finished(run)).toMatchObject({ state: "failed", checked: 1, matched: 1, message: "The server stopped before the retry finished." });
    expect(await Promise.all(["o1", "o2", "o3"].map(keyOf))).toEqual(["series-us:S04E01", "existing:o2", "existing:o3"]);
    expect(seriesCalls.filter(([operation]) => operation === "mark-acquired")).toEqual([["mark-acquired", { seriesId: "series-us", episodeKeys: ["S04E01"], durable: true }]]);
  });

  it("retries series in a series-only install and refuses to start without metadata", async () => {
    register({ movies: false });
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    await file(tv, "o1", "The Office (2005)/Season 4/The Office - S04E01 - Fun Run.mkv");
    const run = rematch();
    await run.start();
    expect(await finished(run)).toMatchObject({ state: "completed", total: 1, matched: 1 });
    expect([await keyOf("arrival"), await keyOf("o1")]).toEqual(["existing:arrival", "series-us:S04E01"]);

    register({ metadata: false });
    const blocked = rematch();
    expect(await blocked.start()).toEqual({ started: false, status: { state: "failed", total: 0, checked: 0, matched: 0, errors: 0,
      message: "Metadata matching is unavailable. Enable the metadata module, then try again." } });
  });

  it("stops at shutdown while it waits for a library", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    let release!: () => void;
    const scan = service.exclusive(movies.id, () => new Promise<void>(resolve => { release = resolve; }));
    const run = rematch(60_000);
    await run.start();
    await run.stop();
    expect(await run.status()).toMatchObject({ state: "failed", checked: 0, message: "The server stopped before the retry finished." });
    expect(await run.start()).toMatchObject({ started: false });
    release();
    await scan;
    expect(await keyOf("arrival")).toBe("existing:arrival");
  });
});

describe("catalog rematch routes", () => {
  it("uses the serving snapshot capability negotiated at kernel startup", async () => {
    const kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
      database: { dialect: "sqlite", sqlite: { path: join(dir, "kernel.db") } } } });
    try {
      const address = await kernel.listen("127.0.0.1", 0);
      const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
      const headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
      const lib = await new LibraryRepository(kernel.db).create({ name: "TV", rootPath: tv.rootPath, kind: "series" });
      const path = await file(tv, "o1", "The Office (2005)/Season 4/The Office - S04E01 - Fun Run.mkv");
      await new MediaCatalogRepository(kernel.db).put({ libraryId: lib.id, itemKey: "existing:o1", path, quality: "1080p", method: "existing", sourceHash: "o1" });
      // Keep lookups offline, but use the actual serving plugin and kernel wiring.
      for (const suffix of ["metadata-provider", "automation.series"]) {
        const capability = "dev.tantalar.capability." + suffix;
        vi.spyOn(kernel.container.resolve(capability), "invoke").mockImplementation(container.resolve(capability).invoke);
      }
      const calls = vi.spyOn(kernel.container.resolve("dev.tantalar.capability.serving"), "invoke");
      const url = address + "/api/v1/catalog/rematch";
      const response = await fetch(url, { method: "POST", headers });
      expect(response.status).toBe(202);
      await vi.waitFor(async () => {
        expect(await (await fetch(url, { headers })).json()).toMatchObject({ state: "completed", matched: 1 });
      });
      const operations = calls.mock.calls.map(([operation]) => operation);
      expect(operations).toContain("register-scan-entry");
      expect(operations).not.toContain("register-entry");
      expect(operations).toContain("flush-scan");
    } finally { await kernel.shutdown(); }
  });

  it("allows administrators only and starts or reports the retry", async () => {
    await file(movies, "arrival", "Arrival (2016)/Arrival (2016) 1080p.mkv");
    const auth = new AuthService(db);
    const run = rematch();
    const app = await buildServer({ auth, db, bus: new EventBus(db), supervisor: { list: () => [] } as unknown as Supervisor,
      container, ready: () => true, library: service, catalogRematch: run });
    try {
      const admin = await auth.createSession(await auth.createUser("admin", "password-admin-1", "admin"));
      const viewer = await auth.createSession(await auth.createUser("viewer", "password-viewer-1", "viewer"));
      const as = (session: { token: string; csrfToken: string }, csrf = true) => ({ cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`,
        ...(csrf ? { "x-csrf-token": session.csrfToken } : {}) });
      const url = "/api/v1/catalog/rematch";
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url, headers: as(viewer) })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url, headers: as(viewer) })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url, headers: as(admin, false) })).statusCode).toBe(403);
      expect(await keyOf("arrival")).toBe("existing:arrival");
      const idle = await app.inject({ url, headers: as(admin) });
      expect((await app.inject({ url: url + "?progress=1", headers: as(admin) })).json().total).toBe(0);
      expect(idle.json()).toEqual({ state: "idle", total: 1, checked: 0, matched: 0, errors: 0 });
      const started = await app.inject({ method: "POST", url, headers: as(admin) });
      expect(started.statusCode).toBe(202);
      expect(started.json()).toMatchObject({ state: "running", total: 1, serverNow: expect.any(Number) });
      await finished(run);
      const done = await app.inject({ url, headers: as(admin) });
      expect(done.json()).toEqual({ state: "completed", total: 1, checked: 1, matched: 1, errors: 0 });
    } finally { await app.close(); }
  });
});

describe("metadata wait reason", () => {
  it("separates Tantalar's own budget from the gateway, TMDB and an unknown provider limit", () => {
    expect(metadataWaitReason("deferred: background metadata budget in use; retry_after_ms=39000")).toBe("budget");
    expect(metadataWaitReason("rate_limited: provider reported rate limiting (HTTP 429); retry_after_ms=1000; limiter=gateway")).toBe("gateway");
    expect(metadataWaitReason("deferred: provider cooldown; retry_after_ms=1000; limiter=tmdb")).toBe("tmdb");
    expect(metadataWaitReason("rate_limited: provider rate limit cooldown, no request sent; retry_after_ms=1000; limiter=unknown")).toBe("unknown");
    expect(metadataWaitReason("rate_limited: provider reported rate limiting (HTTP 429); retry_after_ms=1000")).toBe("unknown");
  });
});
