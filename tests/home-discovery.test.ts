/**
 * Home discovery shelves, person results and cast headshots. No network:
 * provider artwork requests go to a stubbed fetch.
 */
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { homeDiscovery } from "../apps/server/src/home-discovery.js";
import { PERSON_PAGE_SIZE, registerServingRoutes } from "../apps/server/src/serving.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { createMovieMetadataService } from "../apps/server/src/movie-metadata.js";
import type { SeriesFile } from "../apps/server/src/series-groups.js";
const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

type Row = { fileId: string; itemKey: string; kind: string; title: string; libraryId: string; watched?: boolean; watchedAt?: string; unwatchedAt?: string };

const movie = (id: string, extra: Partial<Row> = {}): Row => ({ fileId: `f-${id}`, itemKey: id, kind: "movie", title: id, libraryId: "films", ...extra });
const snapshotFor = (genres: string[], rating = 7, runtimeMinutes = 110, actors: string[] = []) => ({ genres, rating, voteCount: 100, runtimeMinutes, actors, directors: [], externalIds: {} });

/** One managed episode and 27 imported files in Season 1 to 3. */
function foundation(): { rows: Row[]; files: Map<string, SeriesFile> } {
  const rows: Row[] = [];
  const files = new Map<string, SeriesFile>();
  const add = (fileId: string, itemKey: string, season: number, episode: number) => {
    rows.push({ fileId, itemKey, kind: "series", title: "Foundation (2021)", libraryId: "tv" });
    const key = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
    files.set(fileId, { libraryId: "tv", relativePath: `Foundation (2021)/Season ${season}/Foundation (2021) - ${key} - Episode ${episode}.mkv` });
  };
  add("managed-1", "series-9:S01E01", 1, 1);
  let index = 0;
  for (const [season, count] of [[1, 9], [2, 10], [3, 8]] as const) {
    for (let episode = season === 1 ? 2 : 1; episode <= (season === 1 ? count + 1 : count); episode += 1) add(`existing-${index += 1}`, `existing:${index}`, season, episode);
  }
  return { rows, files };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("home discovery", () => {
  it("shows Foundation once with every visible episode, from groupSeries", async () => {
    const { rows, files } = foundation();
    expect(rows).toHaveLength(28);
    const result = await homeDiscovery(rows, [], {
      userId: "u", seriesFiles: async () => files,
      enrichItems: async items => items.map(item => ({ ...item, title: "Foundation", metadataSnapshot: snapshotFor(["Drama"]) })),
    });
    expect(result.totals).toEqual({ movie: 0, series: 1 });
    expect(result.shelves.map(shelf => shelf.id)).toEqual(["new"]);
    expect(result.shelves[0]!.fileIds).toEqual(["managed-1"]);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ fileId: "managed-1", episodeCount: 28, title: "Foundation" });
  });

  it("names the managed episode for metadata when an imported file plays first", async () => {
    const rows: Row[] = [
      { fileId: "imported", itemKey: "existing:a", kind: "series", title: "Show", libraryId: "tv" },
      { fileId: "managed", itemKey: "series-1:S01E02", kind: "series", title: "Show", libraryId: "tv" },
    ];
    const files = new Map<string, SeriesFile>([
      ["imported", { libraryId: "tv", relativePath: "Show/Season 1/Show - S01E01.mkv" }],
      ["managed", { libraryId: "tv", relativePath: "Show/Season 1/Show - S01E02.mkv" }],
    ]);
    const enrichItems = vi.fn(async (items: Array<Record<string, unknown>>) => items.map(item => ({ ...item, episode: { episodeKey: "S01E02" } })));
    const result = await homeDiscovery(rows, [], { userId: "u", seriesFiles: async () => files, enrichItems: enrichItems as never });
    expect(enrichItems.mock.calls[0]![0].map(item => item.fileId)).toEqual(["managed"]);
    expect(result.items[0]).toMatchObject({ fileId: "imported", metadataFileId: "managed", episodeCount: 2 });
    expect(result.items[0]).not.toHaveProperty("episode");
  });

  it("recommends from watched seeds, never recommends finished titles, and keeps lookups bounded", async () => {
    const rows: Row[] = [];
    for (let index = 0; index < 600; index += 1) rows.push(movie(`m${index}`));
    rows.push(movie("seed", { watched: true, watchedAt: "2026-12-15T20:00:00.000Z" }));
    rows.push(movie("finished-scifi", { watched: true, watchedAt: "2026-12-01T20:00:00.000Z" }));
    const genre = (id: string) => id === "seed" || id === "finished-scifi" || Number(id.slice(1)) % 3 === 0 ? ["Science Fiction"] : Number(id.slice(1)) % 3 === 1 ? ["Comedy"] : ["Drama"];
    const enrichItems = vi.fn(async (items: Array<Record<string, unknown>>) => items.map(item => ({
      ...item, title: item.itemKey === "seed" ? "Arrival" : item.itemKey, metadataSnapshot: snapshotFor(genre(String(item.itemKey)), 8, 95),
    })));
    const result = await homeDiscovery(rows, [], { userId: "u", day: "2026-12-16", enrichItems: enrichItems as never });
    const lookups = enrichItems.mock.calls.flatMap(call => call[0]);
    expect(lookups.length).toBeLessThanOrEqual(18 + 3 + 120);
    expect(result.totals).toEqual({ movie: 602, series: 0 });
    const because = result.shelves.find(shelf => shelf.id === "because");
    expect(because?.title).toBe("Because you watched Arrival");
    const recommended = result.shelves.filter(shelf => shelf.id !== "new").flatMap(shelf => shelf.fileIds);
    expect(recommended).not.toContain("f-seed");
    expect(recommended).not.toContain("f-finished-scifi");
    for (const shelf of result.shelves) {
      expect(new Set(shelf.fileIds).size).toBe(shelf.fileIds.length);
      expect(shelf.fileIds.length).toBeLessThanOrEqual(18);
    }
    expect(result.shelves.map(shelf => shelf.id)).toEqual(expect.arrayContaining(["new", "because", "top", "quick"]));
    expect(result.shelves.some(shelf => shelf.id.startsWith("genre:"))).toBe(true);
    // Opening a shelf card seeds the title query from its public snapshot.
    expect(result.items.length).toBeGreaterThan(0);
    for (const item of result.items) {
      expect(item.metadataSnapshot).toMatchObject({ actors: expect.any(Array), directors: expect.any(Array), externalIds: expect.any(Object) });
    }
    // The same viewer and day give the same shelves; another day differs.
    const again = await homeDiscovery(rows, [], { userId: "u", day: "2026-12-16", enrichItems: enrichItems as never });
    expect(again.shelves).toEqual(result.shelves);
  });

  it("orders New in your library by import time", async () => {
    const rows = [movie("old"), movie("newest"), movie("middle")];
    const imported = new Map([["f-old", "2026-01-01T00:00:00Z"], ["f-newest", "2026-12-16T00:00:00Z"], ["f-middle", "2026-06-01T00:00:00Z"]]);
    const result = await homeDiscovery(rows, [], { userId: "u", importedAt: async () => imported });
    expect(result.shelves[0]).toMatchObject({ id: "new", title: "New in your library", fileIds: ["f-newest", "f-middle", "f-old"] });
  });

  it("treats a show as watched only when every visible file is watched", async () => {
    const rows: Row[] = [
      { fileId: "s1", itemKey: "series-1:S01E01", kind: "series", title: "Half", libraryId: "tv", watched: true, watchedAt: "2026-12-10T00:00:00Z" },
      { fileId: "s2", itemKey: "series-1:S01E02", kind: "series", title: "Half", libraryId: "tv", watched: false },
      ...Array.from({ length: 30 }, (_, index) => movie(`m${index}`)),
    ];
    const enrichItems = async (items: Array<Record<string, unknown>>) => items.map(item => ({ ...item, metadataSnapshot: snapshotFor(["Drama"], 9) }));
    const result = await homeDiscovery(rows, [], { userId: "u", enrichItems: enrichItems as never });
    // Half watched: not a seed, and still recommended after the 18 newest films fill New.
    expect(result.shelves.find(shelf => shelf.id === "because")).toBeUndefined();
    // The card starts the episode that is not watched.
    expect(result.shelves.find(shelf => shelf.id === "top")?.fileIds).toContain("s2");
  });
});

describe("show cards with watch state", () => {
  const show = (watched: boolean[]) => watched.map((value, index): Row => ({
    fileId: `e${index + 1}`, itemKey: `series-3:S01E0${index + 1}`, kind: "series", title: "Show", libraryId: "tv",
    watched: value, ...(value ? { watchedAt: `2026-12-1${index}T00:00:00.000Z` } : { unwatchedAt: "2026-12-01T00:00:00.000Z" }),
  }));
  const cardOf = async (rows: Row[]) => (await homeDiscovery(rows, [], { userId: "u", enrichItems: async items => items })).items[0]!;

  it("counts watched episodes and keeps a partly watched show unwatched", async () => {
    const card = await cardOf(show([true, false, true]));
    expect(card).toMatchObject({ episodeCount: 3, watchedCount: 2, watched: false });
    expect(card).not.toHaveProperty("watchedAt");
    expect(card).not.toHaveProperty("unwatchedAt");
  });

  it.each([[[true, false, true], "e2"], [[true, true, false], "e3"], [[false, true, true], "e1"], [[true, true, true], "e1"]])(
    "plays the first episode that is not watched: %j starts %s", async (watched, fileId) => {
      const rows = show(watched);
      const result = await homeDiscovery(rows, [], { userId: "u", enrichItems: async items => items });
      expect(result.items[0]).toMatchObject({ fileId });
      // The shelf names the same file as its card.
      expect(result.shelves[0]?.fileIds).toEqual([fileId]);
    });

  it("marks a show watched when every visible episode is watched", async () => {
    const card = await cardOf(show([true, true]));
    expect(card).toMatchObject({ episodeCount: 2, watchedCount: 2, watched: true });
    expect(card).not.toHaveProperty("watchedAt");
  });

  it("adds no watch fields when the plugin reports no watch state", async () => {
    const card = await cardOf([{ fileId: "e1", itemKey: "series-3:S01E01", kind: "series", title: "Show", libraryId: "tv" }]);
    expect(card).not.toHaveProperty("watchedCount");
    expect(card).not.toHaveProperty("watched");
  });
});

describe("kept home shelves", () => {
  it("follows the titles in progress, the day and the viewer's revision, and reuses the shelves otherwise", async () => {
    const rows = Array.from({ length: 40 }, (_, index) => movie(`m${index}`)), genre = (id: string) => Number(id.slice(1)) % 2 ? "Crime" : "Western";
    let revision = "1", watching = ["f-m1"], failing = false;
    const enrichItems = vi.fn(async (items: Row[], _versions: unknown, options: { incomplete(): void }) => {
      if (failing) options.incomplete();
      return items.map(item => ({ ...item, metadataSnapshot: failing ? undefined : snapshotFor([genre(item.itemKey)]) }));
    });
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      resolveLibraryAccess: async () => ["films"], listRevision: async () => "library",
      invoke: async (operation: string, payload: Record<string, unknown>) => {
        if (operation === "set-viewer") return { revision };
        return { items: payload.view === "home" ? [] : rows, collections: [], continueWatching: watching.map(fileId => ({ fileId })) };
      },
      enrichItems, seriesFiles: async () => new Map(), resolvePath: () => null, mediaRoots: [],
    } as never);
    /** The shelves, and true when the server computed them for this request. */
    const shelves = async () => {
      enrichItems.mockClear();
      const { shelves: list } = (await app.inject("/api/v1/library?view=discover")).json() as { shelves: Array<{ id: string; title: string; fileIds: string[] }> };
      return { list, because: list.find(shelf => shelf.id === "because")?.title, computed: enrichItems.mock.calls.length > 0 };
    };
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T23:59:00Z") });
    try {
      const first = await shelves();
      expect(first).toMatchObject({ because: "Because you watched m1", computed: true });
      expect(await shelves()).toEqual({ ...first, computed: false });
      // A new position moves no revision, but another title now starts the shelf.
      watching = ["f-m2", "f-m1"];
      expect(await shelves()).toMatchObject({ because: "Because you watched m2", computed: true });
      watching = ["f-m1"];
      expect(await shelves()).toEqual({ ...first, computed: false });
      vi.setSystemTime(new Date("2026-12-26T00:01:00Z"));
      const next = await shelves();
      expect(next.computed).toBe(true);
      expect(next.list).not.toEqual(first.list);
      revision = "2";
      rows.push(movie("m41"));
      expect(await shelves()).toMatchObject({ computed: true });
      // Shelves without the facts of a failed read are not kept.
      revision = "3";
      failing = true;
      expect((await shelves()).because).toBeUndefined();
      failing = false;
      expect(await shelves()).toMatchObject({ because: "Because you watched m1", computed: true });
    } finally { vi.useRealTimers(); await app.close(); }
  });
});

describe("person results and headshots", () => {
  const build = (rows: Row[], extra: Record<string, unknown> = {}) => {
    const app = Fastify();
    const authorize = vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.fileId === "hidden") throw Object.assign(new Error("forbidden"), { code: "forbidden" });
      return { ok: true };
    });
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async (operation: string, payload: Record<string, unknown>) => {
        if (operation === "browse") return { items: rows, collections: [], continueWatching: [] };
        if (operation === "authorize") return authorize(payload);
        throw new Error(`unexpected ${operation}`);
      },
      enrichItems: async (items: Array<Record<string, unknown>>) => items.map(item => ({
        ...item, year: Number(String(item.itemKey).replace(/\D/g, "")) || 2000,
        metadataSnapshot: snapshotFor([], 7, 100, String(item.itemKey).startsWith("series-") || Number(String(item.itemKey).replace(/\D/g, "")) % 2 === 0 ? ["Lee Pace"] : ["Someone Else"]),
      })),
      seriesFiles: async () => new Map(),
      resolvePath: () => null, mediaRoots: [],
      ...extra,
    } as never);
    return { app, authorize };
  };

  it("lists every credited film and show once, in pages, without truncation", async () => {
    const rows: Row[] = Array.from({ length: 150 }, (_, index) => movie(`m${index}`));
    rows.push({ fileId: "e1", itemKey: "series-7:S01E01", kind: "series", title: "Show", libraryId: "tv" });
    rows.push({ fileId: "e2", itemKey: "series-7:S01E02", kind: "series", title: "Show", libraryId: "tv" });
    const { app } = build(rows);
    try {
      const first = (await app.inject(`/api/v1/library?person=${encodeURIComponent("lee pace")}`)).json() as { items: Array<Record<string, unknown>>; total: number; pageSize: number };
      // 75 even-numbered films and one show.
      expect(first.total).toBe(76);
      expect(first.pageSize).toBe(PERSON_PAGE_SIZE);
      expect(first.items).toHaveLength(PERSON_PAGE_SIZE);
      const second = (await app.inject("/api/v1/library?person=Lee%20Pace&page=2")).json() as { items: Array<Record<string, unknown>> };
      expect(second.items).toHaveLength(76 - PERSON_PAGE_SIZE);
      const all = [...first.items, ...second.items];
      expect(new Set(all.map(item => item.fileId)).size).toBe(76);
      expect(all.filter(item => item.kind === "series")).toEqual([expect.objectContaining({ fileId: "e1", episodeCount: 2 })]);
      expect((await app.inject("/api/v1/library?person=%20")).statusCode).toBe(400);
    } finally { await app.close(); }
  });

  it("checks the grant before a headshot and answers 404 without one", async () => {
    const headshot = vi.fn(async (_fileId: string, name: string, held?: string) => {
      if (name !== "Lee Pace") throw new Error("headshot unavailable");
      return held === '"lee"' ? { etag: held } : { body: Buffer.from([1, 2, 3]), contentType: "image/jpeg", etag: '"lee"' };
    });
    const { app, authorize } = build([], { headshot });
    try {
      const ok = await app.inject("/api/v1/library/visible/headshot?name=Lee%20Pace");
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["content-type"]).toBe("image/jpeg");
      expect(ok.headers["cache-control"]).toBe("private, no-cache");
      expect(authorize).toHaveBeenCalledWith({ userId: "viewer", fileId: "visible" });
      const headers = { "if-none-match": '"lee"' };
      const kept = await app.inject({ url: "/api/v1/library/visible/headshot?name=Lee%20Pace", headers });
      expect([kept.statusCode, kept.rawPayload.length]).toEqual([304, 0]);
      expect((await app.inject({ url: "/api/v1/library/hidden/headshot?name=Lee%20Pace", headers })).statusCode).toBe(403);
      expect((await app.inject("/api/v1/library/visible/headshot?name=Nobody")).statusCode).toBe(404);
      expect((await app.inject("/api/v1/library/hidden/headshot?name=Lee%20Pace")).statusCode).toBe(403);
      expect(headshot).toHaveBeenCalledTimes(3);
      expect((await app.inject("/api/v1/library/visible/headshot")).statusCode).toBe(400);
      expect((await app.inject(`/api/v1/library/visible/headshot?name=${"x".repeat(161)}`)).statusCode).toBe(400);
    } finally { await app.close(); }
  });
});

describe("cast headshots from saved metadata", () => {
  const legacy = { externalId: "tmdb-348", kind: "movie", name: "Alien", provider: "tmdb", locale: "en-US", fetchedAt: "2026-12-01T00:00:00.000Z", source: "hosted", overview: "", actors: ["Sigourney Weaver"], directors: [], genres: [] };

  it("refreshes a title saved before headshots once, then serves portraits from the saved cast", async () => {
    let saved: Record<string, unknown> = legacy;
    const details = vi.fn(async (_operation: string, payload: Record<string, unknown>) => {
      if (payload.cacheOnly) return { found: true, metadata: saved };
      await new Promise(done => setTimeout(done, 10));
      saved = { ...legacy, cast: [{ name: "Sigourney Weaver", profilePath: "/weaver.jpg" }, { name: "No Photo", profilePath: null }] };
      return { found: true, metadata: saved };
    });
    const container = new ServiceContainer();
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: details });
    container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: async () => ({ title: "Alien", externalId: "tmdb-348", provider: "tmdb" }) });
    const fetches: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      fetches.push(url);
      return new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/jpeg", "content-length": "2" } });
    }));
    const service = createMovieMetadataService(container);
    // Many portraits of one title open at once: one provider refresh for all of them.
    const results = await Promise.allSettled([
      service.personHeadshot("movie-1", "Sigourney Weaver"),
      service.personHeadshot("movie-1", "Sigourney Weaver"),
      service.personHeadshot("movie-1", "No Photo"),
    ]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
    expect(details.mock.calls.filter(call => !call[1].cacheOnly)).toHaveLength(1);
    expect(details.mock.calls.find(call => !call[1].cacheOnly)?.[1]).toHaveProperty("refresh", true);
    // Only the opaque provider path leaves the server, never a name.
    expect([...new Set(fetches)]).toEqual(["https://image.tmdb.org/t/p/w185/weaver.jpg"]);
    // The saved snapshot now has a cast: no further provider details request.
    const portrait = await service.personHeadshot("movie-1", "Sigourney Weaver");
    expect(details.mock.calls.filter(call => !call[1].cacheOnly)).toHaveLength(1);
    // A browser that holds the portrait needs no download, also after a restart. Proxies can weaken the tag.
    fetches.length = 0;
    const restarted = createMovieMetadataService(container);
    expect(await restarted.personHeadshot("movie-1", "Sigourney Weaver", `W/${portrait.etag}`)).toEqual({ etag: portrait.etag });
    expect(fetches).toEqual([]);
    // Imported files have no provider record.
    await expect(service.personHeadshot("existing:abc", "Sigourney Weaver")).rejects.toThrow("headshot unavailable");
  });

  it("keeps headshot paths on the server", async () => {
    const container = new ServiceContainer();
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async () => ({
      found: true, metadata: { ...legacy, cast: [{ name: "Sigourney Weaver", profilePath: "/weaver.jpg" }] },
    }) });
    container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: async () => ({ title: "Alien", externalId: "tmdb-348", provider: "tmdb" }) });
    const [item] = await createMovieMetadataService(container).enrichItems([{ fileId: "f", itemKey: "movie-1" }]);
    expect((item as { metadataSnapshot?: Record<string, unknown> }).metadataSnapshot?.actors).toEqual(["Sigourney Weaver"]);
    expect((item as { metadataSnapshot?: Record<string, unknown> }).metadataSnapshot).not.toHaveProperty("cast");
    expect(JSON.stringify(item)).not.toContain("weaver.jpg");
  });
});
