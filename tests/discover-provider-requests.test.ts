/**
 * Discover provider request counts behind the real Control API. A fake metadata provider
 * counts each call that would reach the external provider. A details call with
 * `cacheOnly: true` reads only the provider cache. No external network.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { createMovieMetadataService } from "../apps/server/src/movie-metadata.js";
import { buildServer } from "../apps/server/src/http.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

let db: Kysely<Db>;
let app: Awaited<ReturnType<typeof buildServer>>;
let address = "";
let limitedFor = 0;
let limiter = "";
const container = new ServiceContainer();
/** Calls that would send a request to the external provider. */
const providerCalls: string[] = [];
const detailsCache = new Map<string, Record<string, unknown>>();
const managedMovies = new Map<string, Record<string, unknown>>();
const managedSeries = new Map<string, Record<string, unknown>>();
/** Genres for one test. Other titles are comedies. */
const popularGenres = new Map<string, string[]>();
let popularSeries: string[] | null = null;
let browse: unknown = null;
const session = { cookie: "", csrf: "" };

const snapshot = (kind: "movie" | "series", externalId: string) => ({
  externalId, kind, name: `${kind === "movie" ? "Movie" : "Show"} ${externalId}`, originalTitle: null, overview: "Full overview", tagline: null,
  releaseDate: "2004-12-22", year: 2004, runtimeMinutes: 115, genres: popularGenres.get(externalId) ?? ["Comedy"], actors: ["Actor"], directors: ["Director"],
  certification: "PG-13", status: "Released", originalLanguage: "en", rating: 6.3, voteCount: 900,
  posterPath: `/p-${externalId}.jpg`, backdropPath: `/b-${externalId}.jpg`, externalIds: {}, provider: "tmdb",
  locale: "en-US", fetchedAt: "2026-12-13T00:00:00.000Z", source: "hosted",
});

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "tantalar-discover-requests-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
  await migrate(db);
  const bus = new EventBus(db);
  container.register({
    pluginId: "dev.tantalar.plugin.metadata-fake", capability: "dev.tantalar.capability.metadata-provider",
    invoke: async (operation, payload) => {
      const kind = payload.kind === "movie" ? "movie" : "series";
      if (operation === "popular") {
        providerCalls.push(`popular:${kind}`);
        if (kind === "series") {
          if (!popularSeries) throw new Error("Temporarily unavailable");
          return { candidates: popularSeries.map(id => snapshot(kind, id)) };
        }
        return { candidates: ["tmdb-301", "tmdb-302"].map(id => snapshot(kind, id)) };
      }
      if (operation === "search") {
        providerCalls.push(`search:${kind}`);
        if (limitedFor) throw new Error(`rate_limited: provider reported rate limiting (HTTP 429); retry_after_ms=${limitedFor}${limiter}`);
        return { candidates: Array.from({ length: Number(payload.limit ?? 10) }, (_, index) => ({
          externalId: `tmdb-${kind === "movie" ? 100 + index : 200 + index}`, kind, name: `${String(payload.query)} ${index}`,
          overview: "Search overview", year: 2004, airDate: "2004-12-22", artworkUrl: `https://image.tmdb.org/t/p/w500/p${index}.jpg`, provider: "tmdb",
        })) };
      }
      if (operation === "details") {
        const key = `${kind}:${String(payload.externalId)}`;
        if (payload.cacheOnly === true) {
          const hit = detailsCache.get(key);
          return hit ? { found: true, metadata: hit, episodes: [], source: "cache" } : { found: false };
        }
        const full = kind === "series" && payload.metadataOnly !== true;
        providerCalls.push(`details:${key}${full ? ":episodes" : ""}`);
        if (limitedFor) throw new Error(`rate_limited: provider reported rate limiting (HTTP 429); retry_after_ms=${limitedFor}${limiter}`);
        const metadata = snapshot(kind, String(payload.externalId));
        detailsCache.set(key, metadata);
        return { found: true, metadata, episodes: full ? [{ season: 1, episode: 1, title: "Pilot" }, { season: 1, episode: 2, title: "Second" }] : [] };
      }
      return { ok: true };
    },
  });
  container.register({
    pluginId: "dev.tantalar.plugin.movies", capability: "dev.tantalar.capability.automation.movies",
    invoke: async (operation, payload) => {
      if (operation === "list-movies") return { movies: [...managedMovies.values()] };
      if (operation === "get-movie") return managedMovies.get(String(payload.movieId)) ?? {};
      if (operation === "add-movie") {
        const movieId = `movie-${String(payload.externalId)}`;
        const created = !managedMovies.has(movieId);
        managedMovies.set(movieId, { movieId, ...payload });
        return { movieId, created };
      }
      return { ok: true };
    },
  });
  container.register({
    pluginId: "dev.tantalar.plugin.series", capability: "dev.tantalar.capability.automation.series",
    invoke: async (operation, payload) => {
      if (operation === "list-series") return { series: [...managedSeries.values()] };
      if (operation === "get-series") return managedSeries.get(String(payload.seriesId)) ?? {};
      if (operation === "add-series") {
        const seriesId = `series-${String(payload.externalId)}`;
        const created = !managedSeries.has(seriesId);
        managedSeries.set(seriesId, { seriesId, ...payload });
        return { seriesId, created };
      }
      return { ok: true };
    },
  });
  container.register({
    pluginId: "dev.tantalar.plugin.serving-fake", capability: "dev.tantalar.capability.serving",
    invoke: async operation => {
      if (operation !== "browse" || !browse) throw new Error("Unavailable");
      return browse;
    },
  });
  const supervisor = new Supervisor({
    bus, container, scheduler: new Scheduler(db),
    restartPolicy: { initialBackoffMs: 10, maxBackoffMs: 50, backoffMultiplier: 2, windowMs: 1000, maxRestartsInWindow: 5 },
    resolveEntry: () => ({ command: "true", args: [], env: {} }),
  });
  const auth = new AuthService(db);
  app = await buildServer({
    auth, db, bus, supervisor, container, ready: () => true,
    ops: { auth, db, bus, supervisor, container, ready: () => true, sqlitePath: join(dir, "t.db"), dataDir: dir },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  address = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  await auth.createUser("admin", "password-admin-1", "admin");
  const login = await fetch(`${address}/api/v1/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "password-admin-1" }),
  });
  session.cookie = (login.headers.getSetCookie?.() ?? []).map(c => c.split(";")[0]).find(c => c?.startsWith("tantalar_session=")) ?? "";
  session.csrf = (await login.json() as { csrfToken: string }).csrfToken;
});

afterAll(async () => {
  try {
    await app.close();
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

const api = (path: string, method = "GET", body?: unknown) => fetch(`${address}${path}`, {
  method,
  headers: {
    "content-type": "application/json",
    cookie: `${session.cookie}; tantalar_csrf=${session.csrf}`,
    ...(method !== "GET" ? { "x-csrf-token": session.csrf } : {}),
  },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});
const search = (query: string, kind = "all") => api(`/api/v1/acquisition/search?query=${encodeURIComponent(query)}&kind=${kind}`);
const sent = () => providerCalls.splice(0);
type Candidate = Record<string, unknown> & { externalId: string; metadataSnapshot?: Record<string, unknown> };

describe("Discover provider requests", () => {
  const show = (id: string, genres: string[]) => {
    managedSeries.set(id, { seriesId: id, name: id, provider: "tmdb", externalId: `tmdb-${id}` });
    popularGenres.set(`tmdb-${id}`, genres);
    detailsCache.set(`series:tmdb-${id}`, { ...snapshot("series", `tmdb-${id}`), name: id });
  };
  const suggestions = async () => (await api("/api/v1/acquisition/discover")).json();

  it("keeps a shared comedy genre out of the matches, excludes owned titles and handles a missing feed", async () => {
    const library = await new LibraryRepository(db).create({ name: "Movies", rootPath: "/movies", kind: "movie" });
    const files = new MediaCatalogRepository(db);
    const { record } = await files.put({ libraryId: library.id, itemKey: "seed", path: "/movies/seed.mkv", quality: "1080p", method: "existing", sourceHash: "seed" });
    managedMovies.set("seed", { movieId: "seed", title: "Seed", provider: "tmdb", externalId: "tmdb-301" });
    detailsCache.set("movie:tmdb-301", snapshot("movie", "tmdb-301"));
    try {
      const body = await suggestions();
      expect(body.candidates).toMatchObject([{ title: "Movie tmdb-302", genres: ["Comedy"], popularRank: 2 }]);
      expect(body.similar).toEqual([]);
      expect(sent().sort()).toEqual(["popular:movie", "popular:series"]);
    } finally {
      managedMovies.delete("seed");
      detailsCache.delete("movie:tmdb-301");
      await files.delete(record.fileId);
    }
  });

  it("prefers watched seeds, and a long new series does not hide other recent titles", async () => {
    const library = await new LibraryRepository(db).create({ name: "Shows", rootPath: "/shows", kind: "series" });
    const files = new MediaCatalogRepository(db);
    const add = (itemKey: string) => files.put({ libraryId: library.id, itemKey, path: `/shows/${itemKey}.mkv`, quality: "1080p", method: "existing", sourceHash: itemKey });
    show("older", ["Crime", "Drama"]);
    show("Futurama", ["Animation", "Comedy", "Sci-Fi & Fantasy"]);
    popularSeries = ["tmdb-401", "tmdb-402"];
    popularGenres.set("tmdb-401", ["Crime", "Drama"]);
    popularGenres.set("tmdb-402", ["Animation", "Comedy", "Sci-Fi & Fantasy"]);
    const records = [await add("older:S01E01")];
    for (let episode = 1; episode <= 120; episode++) records.push(await add(`Futurama:S01E${String(episode).padStart(2, "0")}`));
    try {
      expect((await suggestions()).similar).toEqual([
        { title: "Futurama", kind: "series", source: "added", items: [{ provider: "tmdb", externalId: "tmdb-402", sharedGenres: ["Animation", "Comedy", "Sci-Fi & Fantasy"] }] },
        { title: "older", kind: "series", source: "added", items: [{ provider: "tmdb", externalId: "tmdb-401", sharedGenres: ["Crime", "Drama"] }] },
      ]);
      browse = { items: [{ fileId: "f1", itemKey: "older:S01E01", watched: true, watchedAt: "2026-12-20T00:00:00.000Z" }], continueWatching: [] };
      expect((await suggestions()).similar.map((group: { title: string; source: string }) => [group.title, group.source]))
        .toEqual([["older", "watched"], ["Futurama", "added"]]);
      expect(sent().every(call => call.startsWith("popular:"))).toBe(true);
    } finally {
      browse = null;
      popularSeries = null;
      popularGenres.clear();
      detailsCache.clear();
      managedSeries.clear();
      for (const { record } of records) await files.delete(record.fileId);
    }
  });

  it("stores a dismissal for one administrator and restores it", async () => {
    const item = { kind: "movie", provider: "tmdb", externalId: "tmdb-302" };
    const put = (body: unknown) => api("/api/v1/acquisition/discover/dismissed", "PUT", body);
    const ids = (rows: Candidate[]) => rows.map(row => row.externalId);
    // Two quick changes are both kept.
    const changed = await Promise.all([put({ ...item, dismissed: true }), put({ ...item, externalId: "tmdb-301", dismissed: true })]);
    expect(changed.map(response => response.status)).toEqual([200, 200]);
    const hidden = await suggestions();
    expect(ids(hidden.candidates)).toEqual([]);
    expect(ids(hidden.hidden)).toEqual(["tmdb-301", "tmdb-302"]);
    await put({ ...item, dismissed: false });
    const restored = await suggestions();
    expect(ids(restored.candidates)).toEqual(["tmdb-302"]);
    expect(ids(restored.hidden)).toEqual(["tmdb-301"]);
    await put({ ...item, externalId: "tmdb-301", dismissed: false });
    expect((await put({ ...item, kind: "all", dismissed: true })).status).toBe(400);
    expect((await fetch(`${address}/api/v1/acquisition/discover/dismissed`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...item, dismissed: true }) })).status).toBe(401);
    sent();
  });

  it("sends one search per kind and no detail request for each result", async () => {
    const response = await search("Meet the fockers");
    expect(response.status).toBe(200);
    const { candidates } = await response.json() as { candidates: Candidate[] };
    const calls = sent();
    console.info(`[measure] cold mixed search: ${calls.length} provider requests`);
    expect(calls.sort()).toEqual(["search:movie", "search:series"]);
    expect(candidates).toHaveLength(20);
    // Search hits still carry the useful card fields.
    expect(candidates[0]).toMatchObject({ kind: "movie", provider: "tmdb", title: "Meet the fockers 0", year: 2004, overview: "Search overview" });
    expect(candidates[0]?.artworkUrl).toMatch(/^\/api\/v1\/acquisition\/artwork\/[a-f0-9]{64}$/);
    expect(candidates[0]?.metadataSnapshot).toBeUndefined();
  });

  it("loads full details for one result on request and shows them in later searches", async () => {
    const detail = await api("/api/v1/acquisition/search/details?kind=movie&externalId=tmdb-100&provider=tmdb&title=Meet%20the%20fockers%200");
    expect(detail.status).toBe(200);
    const body = await detail.json() as { candidate: Candidate };
    expect(body.candidate).toMatchObject({ kind: "movie", externalId: "tmdb-100", provider: "tmdb", title: "Movie tmdb-100", year: 2004, overview: "Full overview" });
    expect(body.candidate.availableAt).toBe("2004-12-22");
    expect(body.candidate.metadataSnapshot).toMatchObject({ runtimeMinutes: 115, genres: ["Comedy"], rating: 6.3, directors: ["Director"] });
    expect(body.candidate.artworkUrl).toMatch(/^\/api\/v1\/acquisition\/artwork\/[a-f0-9]{64}$/);
    expect(body.candidate.backdropUrl).toMatch(/^\/api\/v1\/acquisition\/artwork\/[a-f0-9]{64}$/);
    expect(sent()).toEqual(["details:movie:tmdb-100"]);

    const series = await api("/api/v1/acquisition/search/details?kind=series&externalId=tmdb-200&provider=tmdb&title=Show");
    expect(series.status).toBe(200);
    // A preview needs the show summary only, not every season page.
    expect(sent()).toEqual(["details:series:tmdb-200"]);

    const again = await search("Meet the fockers");
    const { candidates } = await again.json() as { candidates: Candidate[] };
    expect(candidates.find(candidate => candidate.externalId === "tmdb-100")?.metadataSnapshot).toMatchObject({ runtimeMinutes: 115 });
    expect(candidates.find(candidate => candidate.externalId === "tmdb-101")?.metadataSnapshot).toBeUndefined();
    expect(sent().sort()).toEqual(["search:movie", "search:series"]);
  });

  it("rejects a details request for an unknown provider identity", async () => {
    expect((await api("/api/v1/acquisition/search/details?kind=movie&externalId=tmdb-999&provider=other&title=x")).status).toBe(404);
    expect((await api("/api/v1/acquisition/search/details?kind=series&externalId=tmdb-1&provider=tmdb&title=%20")).status).toBe(400);
    expect((await api("/api/v1/acquisition/search/details?kind=film&externalId=tmdb-1&provider=tmdb&title=x")).status).toBe(400);
    sent();
  });

  it("adds a movie and a series with full metadata", async () => {
    const movie = await api("/api/v1/acquisition/managed", "POST", { kind: "movie", externalId: "tmdb-102", provider: "tmdb", title: "Meet the fockers 2" });
    expect(movie.status).toBe(201);
    expect(sent()).toEqual(["details:movie:tmdb-102"]);
    expect(managedMovies.get("movie-tmdb-102")).toMatchObject({ title: "Movie tmdb-102", year: 2004, availableAt: "2004-12-22", overview: "Full overview" });
    const series = await api("/api/v1/acquisition/managed", "POST", { kind: "series", externalId: "tmdb-201", provider: "tmdb", title: "Meet the fockers 1" });
    expect(series.status).toBe(201);
    expect(sent()).toEqual(["details:series:tmdb-201:episodes"]);
    expect(managedSeries.get("series-tmdb-201")?.episodes).toHaveLength(2);
  });

  it("opens lists and checks managed identities without external metadata requests", async () => {
    managedMovies.set("local", { movieId: "local", kind: "movie", title: "Local", provider: "tmdb", externalId: "tmdb-301" });
    managedSeries.set("tv", { seriesId: "tv", name: "TV", provider: "tmdb", externalId: "tmdb-302" });
    try {
      const list = await api("/api/v1/acquisition/managed");
      expect(list.status).toBe(200);
      expect((await list.json()).items).toContainEqual(expect.objectContaining({ title: "Local" }));
      expect(sent()).toEqual([]);
      expect((await api("/api/v1/acquisition/managed/movie/local")).status).toBe(200);
      expect((await api("/api/v1/acquisition/managed/movie/local/artwork")).status).toBe(404);
      const media = createMovieMetadataService(container);
      expect(await media.enrichItems([{ fileId: "test", itemKey: "local" }])).toMatchObject([{ title: "Local" }]);
      await expect(media.itemArtwork("local", "poster")).rejects.toThrow("artwork unavailable");
      expect(sent()).toEqual([]);
      const identities = await api("/api/v1/acquisition/managed?view=identities");
      const { items } = await identities.json();
      expect(items).toContainEqual({ kind: "movie", id: "local", monitored: false, provider: "tmdb", externalId: "tmdb-301" });
      expect(items).toContainEqual({ kind: "series", id: "tv", monitored: false, provider: "tmdb", externalId: "tmdb-302" });
      expect(sent()).toEqual([]);
    } finally {
      managedMovies.delete("local");
      managedSeries.delete("tv");
    }
  });

  it.each(["tmdb", "gateway"])("reports a known rate limit from %s", async source => {
    limitedFor = 10_000;
    limiter = `; limiter=${source}`;
    try {
      const response = await search("The Odyssey");
      expect(await response.json()).toMatchObject({ source, code: "rate_limited", retryAfterSeconds: 10 });
    } finally {
      limitedFor = 0;
      limiter = "";
      sent();
    }
  });

  it("reports a metadata request limit with a retry time in the body and the header", async () => {
    limitedFor = 42_100;
    const refused = await search("Little fockers");
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("43");
    expect(await refused.json()).toEqual({
      code: "rate_limited", retryAfterSeconds: 43,
      error: "Metadata request limit reached. Search again in 43 seconds. Library scans continue more slowly until the limit clears.",
    });
    const details = await api("/api/v1/acquisition/search/details?kind=movie&externalId=tmdb-109&provider=tmdb&title=x");
    expect(details.status).toBe(503);
    expect(await details.json()).toMatchObject({ code: "rate_limited", retryAfterSeconds: 43 });
    const add = await api("/api/v1/acquisition/managed", "POST", { kind: "movie", externalId: "tmdb-108", provider: "tmdb", title: "x" });
    expect(add.status).toBe(503);
    expect(add.headers.get("retry-after")).toBe("43");
    expect(await add.json()).toMatchObject({ code: "rate_limited", retryAfterSeconds: 43 });
    limitedFor = 0;
    sent();
  });
});
