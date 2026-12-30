import { describe, expect, it, vi } from "vitest";
import { LibraryRepository, MediaCatalogRepository, DownloadJobStore, openDatabase, migrate } from "@tantalar/db";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";
import { defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";
import { createRequire } from "node:module";
import { ServiceContainer } from "../apps/server/src/container.js";
import { createMovieMetadataService } from "../apps/server/src/movie-metadata.js";
import { registerServingRoutes } from "../apps/server/src/serving.js";
import { ManagedArtworkStore, normalizeManagedArtwork } from "../apps/server/src/managed-artwork.js";
import { episodesFromSeason, seriesSnapshot } from "../plugins/metadata-tmdb-tvdb/src/tmdb.js";
const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

describe("movie presentation", () => {
  it("derives viewer badges only from visible entries and reads names again only after a change", async () => {
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    try {
      const profile = await new VersionProfiles(db).save({ name: "Private 4K", qualityProfile: defaultQualityConfiguration().profiles[2]! });
      const library = await new LibraryRepository(db).create({ name: "Hidden", kind: "movie", rootPath: "/hidden" });
      await new MediaCatalogRepository(db).put({ libraryId: library.id, itemKey: "movie", versionId: profile.id,
        path: "/hidden/movie.mkv", quality: "2160p", method: "existing", sourceHash: "hidden" });
      await new DownloadJobStore(db).create({ itemKey: "movie", versionId: profile.id, title: "Private 4K", source: "torrent",
        providerPluginId: "fixture", providerJobId: "hidden", sourceRef: `sha256:${"a".repeat(64)}` });
      const container = new ServiceContainer();
      const getMovie = vi.fn(async (_operation: string) => ({ title: "Movie", wantedVersionProfileIds: ["default", profile.id] }));
      container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: getMovie });
      const service = createMovieMetadataService(container, db);
      const queries = vi.spyOn(db, "selectFrom");
      const visible = [{ fileId: "visible", itemKey: "movie", kind: "movie", versionId: "default" }];
      expect(await service.enrichItems(visible)).toMatchObject([{ versionName: "Default", showVersionBadge: false }]);
      // Version names and custom artwork keys: one read each, not one for each item.
      expect(queries.mock.calls.map(call => call[0])).toEqual(["plugin_documents", "plugin_documents"]);
      queries.mockClear(); getMovie.mockClear();
      const withCustom = await service.enrichItems([...visible, { ...visible[0]!, fileId: "custom", versionId: profile.id }]);
      expect(withCustom).toMatchObject([{ versionName: "Default", showVersionBadge: true }, { versionName: "Private 4K", showVersionBadge: true }]);
      expect(queries).not.toHaveBeenCalled();
      expect(getMovie.mock.calls.filter(call => call[0] !== "revision")).toHaveLength(1);
      await new VersionProfiles(db).save({ ...profile, name: "Cinema 4K" }, profile.id);
      expect(await service.enrichItems([{ ...visible[0]!, versionId: profile.id }])).toMatchObject([{ versionName: "Cinema 4K" }]);
      queries.mockRestore();
    } finally { await db.destroy(); }
  });

  it("serves custom artwork before provider artwork in Media and keeps episode stills", async () => {
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    try {
      const container = new ServiceContainer();
      container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: async () => ({ title: "Movie" }) });
      container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async () => ({
        name: "Series", provider: "tmdb", episodes: [{ episodeKey: "S01E01", stillPath: "/still.jpg" }],
      }) });
      const service = createMovieMetadataService(container, db);
      const store = new ManagedArtworkStore(db);
      const plain = await service.enrichItems([{ fileId: "file-1", itemKey: "movie-1" }]);
      expect(plain[0]).not.toHaveProperty("artworkUrl");
      await store.write("movie", "movie-1", "poster", Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      await store.write("series", "series-1", "backdrop", Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      const [movie, episode] = await service.enrichItems([{ fileId: "file-1", itemKey: "movie-1" }, { fileId: "file-2", itemKey: "series-1:S01E01" }]);
      expect(movie?.artworkUrl).toMatch(/^\/api\/v1\/library\/file-1\/artwork\/poster\?v=[a-f0-9]{12}$/);
      expect(episode?.backdropUrl).toBe("/api/v1/library/file-2/artwork/backdrop");
      const poster = await service.itemArtwork("movie-1", "poster");
      expect(poster).toEqual({ body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), contentType: "image/jpeg", etag: expect.stringMatching(/^"[a-f0-9]{32}"$/) });
      expect(await service.itemArtwork("series-1", "backdrop")).toMatchObject({ body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), contentType: "image/jpeg" });
      // The browser already holds this image. A new upload has another tag, so it is sent.
      expect(await service.itemArtwork("movie-1", "poster", poster.etag)).toEqual({ etag: poster.etag });
      await store.write("movie", "movie-1", "poster", Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xd9]));
      expect(await service.itemArtwork("movie-1", "poster", poster.etag)).toMatchObject({ body: Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xd9]) });
      await store.remove("movie", "movie-1");
      await expect(service.itemArtwork("movie-1", "poster")).rejects.toThrow("artwork unavailable");
    } finally { await db.destroy(); }
  });

  it("re-encodes uploads as bounded JPEG and rejects other formats", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWMwTptpnDaTAUIBAB/uBMm6iK1UAAAAAElFTkSuQmCC";
    const jpeg = await normalizeManagedArtwork(png, "poster");
    expect([...jpeg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    await expect(normalizeManagedArtwork(Buffer.from("<svg/>").toString("base64"), "poster")).rejects.toThrow("Choose a JPEG, PNG or WebP image.");
    await expect(normalizeManagedArtwork("not base64!", "poster")).rejects.toThrow("The image data is not valid.");
    await expect(normalizeManagedArtwork(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64"), "backdrop")).rejects.toThrow("could not read this image");
    await expect(normalizeManagedArtwork(Buffer.alloc(8 * 1024 * 1024 + 3).toString("base64"), "poster")).rejects.toThrow("smaller than 8 MB");
  });

  it("normalizes episode facts without inventing runtimes or accepting remote still URLs", () => {
    const episodes = episodesFromSeason({ episodes: [
      { id: 123, season_number: 1, episode_number: 2, name: "Episode title", air_date: "2026-01-02", runtime: 47, still_path: "/still.jpg", overview: "Summary" },
      { season_number: 1, episode_number: 3, runtime: 0, still_path: "https://untrusted.invalid/still.jpg", air_date: "unknown" },
      { season_number: -1, episode_number: 0 },
    ] });
    expect(episodes).toEqual([
      { season: 1, episode: 2, title: "Episode title", externalId: "tmdb-123", airDate: "2026-01-02", runtimeMinutes: 47, stillPath: "/still.jpg", overview: "Summary" },
      { season: 1, episode: 3, title: "Episode 3" },
    ]);
  });
  it("shares series facts without fetching topology and rejects mismatched provider identities", async () => {
    const options = { externalId: "tmdb-12", locale: "en-GB", fetchedAt: "2026-09-06T12:00:00Z", source: "hosted" as const };
    const payload = { id: 12, name: "Series", first_air_date: "2024-01-01", last_air_date: "2026-09-01", episode_run_time: [0, 48], genres: [{ name: "Drama" }], status: "Returning Series", vote_average: 8, vote_count: 100, backdrop_path: "/series.jpg" };
    const snapshot = seriesSnapshot(payload, options)!;
    expect(snapshot).toMatchObject({ kind: "series", runtimeMinutes: 48, releaseDate: "2024-01-01", lastAirDate: "2026-09-01", genres: ["Drama"], status: "Returning Series", rating: 8 });
    expect(seriesSnapshot({ ...payload, id: 13 }, options)).toBeNull();
    expect(seriesSnapshot({ ...payload, episode_run_time: [] }, options)?.runtimeMinutes).toBeNull();
    const container = new ServiceContainer();
    const invoke = vi.fn(async () => ({ found: true, metadata: snapshot }));
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke });
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async () => ({ seriesId: "series-12", externalId: "tmdb-12", provider: "tmdb", name: "Manual series", overview: "Manual overview" }) });
    const service = createMovieMetadataService(container);
    const items = await service.enrichItems([{ fileId: "episode", itemKey: "series-12:S01E01" }]);
    expect(items[0]).toMatchObject({ title: "Manual series", overview: "Manual overview", metadataSnapshot: { kind: "series", runtimeMinutes: 48 }, backdropUrl: "/api/v1/library/episode/artwork/backdrop" });
    expect(invoke).toHaveBeenCalledWith("details", expect.objectContaining({ kind: "series", metadataOnly: true }));
    expect(await service.resolveMovieSnapshot({ externalId: "tmdb-12", provider: "tmdb", kind: "movie" })).toBeNull();
  });

  it("uses the series identity and poster for a cataloged episode", async () => {
    const container = new ServiceContainer();
    const invoke = vi.fn(async () => ({ name: "Lanterns", overview: "Series overview", year: 2026, artworkUrl: "https://image.tmdb.org/t/p/w342/lanterns.jpg" }));
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke });
    const items = await createMovieMetadataService(container).enrichItems([{ fileId: "episode", itemKey: "series-lanterns:S01E01", kind: "movie" }]);
    expect(invoke).toHaveBeenCalledWith("get-series", { seriesId: "series-lanterns" });
    expect(items[0]).toMatchObject({ title: "Lanterns", kind: "series", artworkUrl: "/api/v1/library/episode/artwork/poster", overview: "Series overview" });
  });
  it("shares provider facts, preserves overrides, bounds artwork, and keeps legacy items readable", async () => {
    const container = new ServiceContainer();
    const record = { provider: "tmdb", externalId: "tmdb-1", title: "Manual title", year: 1999, overview: "Manual overview", manualFields: ["title", "overview", "artworkUrl"], artworkUrl: null };
    const invoke = vi.fn(async (_operation: string) => record);
    container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke });
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async () => ({
      found: true, metadata: {
        kind: "movie", provider: "tmdb", externalId: "tmdb-1", name: "Provider title", overview: "Provider overview", year: 2026,
        runtimeMinutes: 101, posterPath: "/poster.jpg", backdropPath: "/backdrop.jpg", logoPath: "/logo.png", genres: ["Drama"],
        locale: "en-GB", fetchedAt: "2026-09-05T00:00:00Z", source: "hosted",
      },
    }) });
    const metadata = createMovieMetadataService(container);
    const items = [{ fileId: "f1", itemKey: "movie-1", kind: "movie", title: "Old title" }, { fileId: "f2", itemKey: "movie-1", kind: "movie", title: "Old title" }];
    const result = await metadata.enrichItems(items);
    expect(invoke.mock.calls.filter(call => call[0] !== "revision")).toHaveLength(1);
    expect(result[0]).toMatchObject({ title: "Manual title", year: 1999, overview: "Manual overview", metadataSnapshot: { name: "Provider title", runtimeMinutes: 101 } });
    expect(result[0]).not.toHaveProperty("artworkUrl");
    expect(result[0]).toHaveProperty("backdropUrl", "/api/v1/library/f1/artwork/backdrop");
    expect(JSON.stringify(result)).not.toContain("image.tmdb.org");
    const snapshot = await metadata.resolveMovieSnapshot(record);
    expect(metadata.artworkSource({}, snapshot, "poster")).toBe("https://image.tmdb.org/t/p/w342/poster.jpg");
    expect(metadata.artworkSource({}, snapshot, "backdrop")).toBe("https://image.tmdb.org/t/p/w780/backdrop.jpg");
    expect(metadata.artworkSource({}, snapshot, "logo")).toBe("https://image.tmdb.org/t/p/w500/logo.png");
    expect(metadata.artworkSource({}, { ...snapshot!, logoPath: null }, "logo")).toBeNull();
    expect(metadata.safeArtworkSource("https://evil.invalid/a.jpg")).toBeNull();
    expect(await createMovieMetadataService(new ServiceContainer()).enrichItems(items)).toEqual(items);
  });

  it("asks each plugin only for the titles and episodes that it did not give since its last change", async () => {
    const container = new ServiceContainer();
    const state: Record<string, string | null> = { movies: "1", series: "1", metadata: "1" };
    const reads: Array<[string, unknown]> = [];
    const plugin = (id: string, capability: string, answer: (operation: string, payload: any) => unknown) => container.register({ pluginId: id, capability, invoke: async (operation, payload) => {
      if (operation === "revision") return { revision: state[id] };
      reads.push([operation, payload]);
      return answer(operation, payload);
    } });
    const names: Record<string, string> = { "movie-1": "One", "movie-2": "Two", "movie-3": "Three" };
    plugin("movies", "dev.tantalar.capability.automation.movies", (operation, payload) => {
      if (operation === "get-movies") return { movies: Object.fromEntries(payload.movieIds.filter((id: string) => names[id]).map((id: string) => [id, { movieId: id, title: names[id], provider: "tmdb", externalId: id }])) };
      if (!names[payload.movieId]) throw new Error(`unknown movie ${payload.movieId}`);
      return { title: names[payload.movieId], provider: "tmdb", externalId: payload.movieId };
    });
    plugin("series", "dev.tantalar.capability.automation.series", (_operation, payload) => ({ series: Object.fromEntries(payload.seriesIds.map((id: string) => [id, { seriesId: id, name: id,
      episodes: payload.episodeKeys[id].filter((key: string) => key !== "S01E09").map((episodeKey: string) => ({ episodeKey, stillPath: "/still.jpg", ...(payload.includeEpisodes ? { title: `Part ${episodeKey}`, runtimeMinutes: 20 } : {}) })) }])) }));
    plugin("metadata", "dev.tantalar.capability.metadata-provider", (_operation, payload) => ({ snapshots: Object.fromEntries((payload.items as Array<{ externalId: string }>).filter(item => item.externalId !== "movie-3").map(item => [`movie:${item.externalId}`, {
      found: true, metadata: { kind: "movie", provider: "tmdb", externalId: item.externalId, name: item.externalId, posterPath: "/poster.jpg", locale: "en-GB", fetchedAt: "2026-09-05T00:00:00Z", source: "hosted" },
    }])) }));
    const metadata = createMovieMetadataService(container);
    const file = (itemKey: string) => ({ fileId: `file ${itemKey}`, itemKey });
    const films = ["movie-1", "movie-2", "movie-3", "movie-gone"].map(file);
    const shows = ["series-a:S01E01", "series-a:S01E02-E03", "series-b:S01E09", "series-b:S01E10"].map(file);
    const read = async (items: Array<{ fileId: string; itemKey: string }>, options?: { includeEpisodes?: boolean }) => {
      reads.length = 0;
      return { answer: await metadata.enrichItems(items, undefined, options) as any[], operations: reads.map(([operation]) => operation) };
    };

    const first = await read([...films, ...shows]);
    expect(first.operations.sort()).toEqual(["details-batch", "get-movies", "get-series-batch"]);
    expect(first.answer.map(item => item.title)).toEqual(["One", "Two", "Three", undefined, "series-a", "series-a", "series-b", "series-b"]);
    expect(first.answer.map(item => item.episode?.title)).toEqual([undefined, undefined, undefined, undefined, "Part S01E01", "Part S01E02 / Part S01E03", undefined, "Part S01E10"]);
    expect(first.answer[1]).toMatchObject({ metadataSnapshot: { name: "movie-2" }, artworkUrl: "/api/v1/library/file%20movie-2/artwork/poster" });
    // Also a title without a record, an episode that is not saved and a title without a snapshot are known.
    const again = await read([...films, ...shows]);
    expect(again).toEqual({ answer: first.answer, operations: [] });
    // Only the shows with a new episode are read.
    await read([file("series-a:S01E01"), file("series-b:S01E11"), file("series-c:S01E01")]);
    expect(reads.map(([, payload]: any) => payload.seriesIds)).toEqual([["series-b", "series-c"]]);
    // Cards have no episode details. They do not take the place of the details.
    expect((await read(shows, { includeEpisodes: false })).answer[0]).not.toHaveProperty("episode");
    expect(await read(shows)).toEqual({ answer: first.answer.slice(4), operations: [] });

    names["movie-1"] = "New name";
    state.movies = "2";
    const changed = await read([...films, ...shows]);
    expect(changed.operations).toEqual(["get-movies"]);
    expect(changed.answer.map(item => item.title).slice(0, 2)).toEqual(["New name", "Two"]);
    // A plugin that does not know its state gets the questions each time.
    state.metadata = null;
    expect((await read(films)).operations).toEqual(["details-batch"]);
    expect((await read(films)).operations).toEqual(["details-batch"]);
  });

  it("checks library access before artwork and after grant revocation", async () => {
    const app = Fastify();
    let permitted = true;
    const artwork = vi.fn(async (_fileId: string, _variant: string, held?: string) => held === '"fixture"'
      ? { etag: '"fixture"' }
      : { body: Buffer.from("fixture"), contentType: "image/jpeg", etag: '"fixture"' });
    const enrichItems = vi.fn(async <T extends { fileId: string; itemKey: string }>(items: T[]) => items);
    registerServingRoutes(app, {
      requireAuth: async (_request, _reply, scope) => {
        expect(scope).toBe("serving.read");
        return { kind: "session", scopes: [], userId: "viewer", role: "viewer" };
      },
      invoke: async (operation) => {
        if (operation === "browse") return { items: permitted ? [{ fileId: "visible", itemKey: "movie-1", kind: "movie" }] : [], collections: [], continueWatching: [] };
        if (!permitted) throw new Error("forbidden");
        return { allowed: true };
      },
      artwork, enrichItems, resolvePath: () => null, mediaRoots: [],
    });
    try {
      expect((await app.inject("/api/v1/library")).statusCode).toBe(200);
      expect(enrichItems.mock.lastCall?.[0]).toEqual([{ fileId: "visible", itemKey: "movie-1", kind: "movie" }]);
      const image = await app.inject("/api/v1/library/visible/artwork/poster");
      expect(image.statusCode).toBe(200);
      expect(image.headers["cache-control"]).toBe("private, no-cache");
      expect(image.headers.etag).toBe('"fixture"');
      const again = { url: "/api/v1/library/visible/artwork/poster", headers: { "if-none-match": '"fixture"' } };
      const kept = await app.inject(again);
      expect([kept.statusCode, kept.rawPayload.length, kept.headers.etag, kept.headers["cache-control"]]).toEqual([304, 0, '"fixture"', "private, no-cache"]);
      permitted = false;
      expect((await app.inject("/api/v1/library/visible/artwork/poster")).statusCode).toBe(403);
      // A browser that holds the image gets no permission to show it.
      expect((await app.inject(again)).statusCode).toBe(403);
      expect(artwork).toHaveBeenCalledTimes(2);
      await app.inject("/api/v1/library");
      expect(enrichItems.mock.lastCall?.[0]).toEqual([]);
      expect((await app.inject("/api/v1/library/visible/artwork/original")).statusCode).toBe(400);
    } finally { await app.close(); }
  });
});
