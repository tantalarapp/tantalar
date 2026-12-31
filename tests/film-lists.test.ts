/** Film list subscriptions: IMDb, Trakt, and RSS parsers, SSRF checks, filtering, caps, preview, review, and auto-add. */
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { migrate, openDatabase, PluginDocumentStore } from "@tantalar/db";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import {
  FilmListService,
  FilmListValidationError,
  candidateMatchesExisting,
  fetchPublicText,
  parseImdbList,
  parseRssFeed,
  parseTraktResponse,
  resolveSourceRequest,
  validatePublicUrl,
  type FilmListAddMovieInput,
  type FilmListFetchRequest,
  type FilmListFetchResponse,
  type FilmListsDocumentStore,
} from "../apps/server/src/film-lists.js";

function memoryStore(): FilmListsDocumentStore {
  const docs = new Map<string, { doc: unknown; updatedAt: string }>();
  return {
    async get(pluginId, docKey) {
      const entry = docs.get(`${pluginId}:${docKey}`);
      return entry ? { doc: structuredClone(entry.doc), updatedAt: entry.updatedAt } : null;
    },
    async put(pluginId, docKey, doc) {
      docs.set(`${pluginId}:${docKey}`, { doc: structuredClone(doc), updatedAt: new Date().toISOString() });
    },
    async delete(pluginId, docKey) {
      return docs.delete(`${pluginId}:${docKey}`);
    },
  };
}

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

afterAll(cleanupTempDirectories);

const IMDB_NEXT_DATA_HTML = `<!doctype html>
<html><head>
<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: {
    pageProps: {
      mainColumnData: {
        list: {
          titleListItemSearch: {
            edges: [
              {
                listItem: {
                  id: "tt9001001",
                  titleType: { id: "movie" },
                  titleText: { text: "Harbor of Glass" },
                  releaseYear: { year: 2024 },
                  ratingsSummary: { aggregateRating: 8.1, voteCount: 42000 },
                  runtime: { seconds: 6900 },
                },
              },
              {
                listItem: {
                  id: "tt9001002",
                  titleType: { id: "movie" },
                  titleText: { text: "Lantern on the Ridge" },
                  releaseYear: { year: 1994 },
                  ratingsSummary: { aggregateRating: 6.2, voteCount: 400 },
                  runtime: { seconds: 4200 },
                },
              },
              {
                listItem: {
                  id: "tt9001003",
                  titleType: { id: "tvSeries" },
                  titleText: { text: "Ignored Series Entry" },
                  releaseYear: { year: 2025 },
                },
              },
            ],
          },
        },
      },
    },
  },
})}</script>
</head><body></body></html>`;

const IMDB_JSON_LD_HTML = `<!doctype html>
<html><head>
<script type="application/ld+json">${JSON.stringify({
  "@type": "ItemList",
  itemListElement: [
    {
      "@type": "ListItem",
      position: 1,
      item: {
        "@type": "Movie",
        url: "https://www.imdb.com/title/tt9002001/",
        name: "Copper Horizon",
        datePublished: "2023-09-14",
        duration: "PT2H5M",
        aggregateRating: { ratingValue: 7.9, ratingCount: 15000 },
      },
    },
  ],
})}</script>
</head><body></body></html>`;

const TRAKT_TRENDING_JSON = JSON.stringify([
  {
    watchers: 120,
    movie: {
      title: "Winter Signal",
      year: 2025,
      ids: { slug: "winter-signal-2025", imdb: "tt9003001", tmdb: 910301 },
      rating: 7.64,
      votes: 3200,
      runtime: 112,
    },
  },
  {
    watchers: 90,
    movie: {
      title: "Paper Compass",
      year: 2024,
      ids: { slug: "paper-compass-2024", imdb: "tt9003002", tmdb: 910308 },
      rating: 8.3,
      votes: 8500,
      runtime: 128,
    },
  },
  {
    type: "show",
    show: {
      title: "Not A Film",
      year: 2025,
      ids: { imdb: "tt9003999", tmdb: 910399 },
    },
  },
]);

const RSS_FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Curated Films</title>
    <item>
      <title><![CDATA[Northbound Echo (2025) - 7.8/10]]></title>
      <link>https://www.imdb.com/title/tt9004001/</link>
      <description>Runtime 104 min, 2,500 votes. Also on https://www.themoviedb.org/movie/910401</description>
    </item>
    <item>
      <title>Northbound Echo (2025)</title>
      <link>https://www.imdb.com/title/tt9004001/</link>
      <description>Duplicate entry inside the same feed.</description>
    </item>
    <item>
      <title>Saltwater Atlas (2022)</title>
      <link>https://feeds.example.test/items/saltwater-atlas</link>
      <description>Rating: 7.4, 1,900 votes, 118 minutes.</description>
    </item>
  </channel>
</rss>`;

describe("source parsers and URL validation", () => {
  it("parses IMDb __NEXT_DATA__, JSON-LD, and HTML fallback lists", () => {
    const nextItems = parseImdbList(IMDB_NEXT_DATA_HTML);
    expect(nextItems).toEqual([
      expect.objectContaining({
        key: "imdb:tt9001001",
        title: "Harbor of Glass",
        year: 2024,
        imdbId: "tt9001001",
        rating: 8.1,
        votes: 42000,
        runtimeMinutes: 115,
      }),
      expect.objectContaining({
        key: "imdb:tt9001002",
        title: "Lantern on the Ridge",
        year: 1994,
        imdbId: "tt9001002",
        rating: 6.2,
        votes: 400,
        runtimeMinutes: 70,
      }),
    ]);

    const jsonLdItems = parseImdbList(IMDB_JSON_LD_HTML);
    expect(jsonLdItems).toEqual([
      expect.objectContaining({
        imdbId: "tt9002001",
        title: "Copper Horizon",
        year: 2023,
        rating: 7.9,
        votes: 15000,
        runtimeMinutes: 125,
      }),
    ]);

    const fallbackItems = parseImdbList('<a href="/title/tt9002009/">Velvet Station (2021)</a>');
    expect(fallbackItems).toEqual([
      expect.objectContaining({ imdbId: "tt9002009", title: "Velvet Station", year: 2021 }),
    ]);
  });

  it("parses Trakt charts and public list JSON while skipping non-movie entries", () => {
    const items = parseTraktResponse(TRAKT_TRENDING_JSON);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      key: "tmdb:910301",
      title: "Winter Signal",
      year: 2025,
      imdbId: "tt9003001",
      tmdbId: 910301,
      rating: 7.6,
      votes: 3200,
      runtimeMinutes: 112,
    });

    const req = resolveSourceRequest(
      { kind: "trakt", user: "curator", listSlug: "weekend-picks", clientId: "sample-client-id" },
    );
    expect(req.url).toBe("https://api.trakt.tv/users/curator/lists/weekend-picks/items/movies?extended=full&limit=40");
    expect(req.headers["trakt-api-version"]).toBe("2");
    expect(req.headers["trakt-api-key"]).toBe("sample-client-id");

    const webReq = resolveSourceRequest({ kind: "trakt", url: "https://trakt.tv/users/me/lists/sci-fi" });
    expect(webReq.url).toBe("https://api.trakt.tv/users/me/lists/sci-fi/items/movies?extended=full&limit=40");
  });

  it("parses RSS 2.0 and Atom feeds extracting IMDb IDs, TMDB IDs, years, ratings, votes, and runtimes", () => {
    const rssItems = parseRssFeed(RSS_FEED_XML);
    expect(rssItems).toHaveLength(3);
    expect(rssItems[0]).toMatchObject({
      key: "tmdb:910401",
      title: "Northbound Echo",
      year: 2025,
      imdbId: "tt9004001",
      tmdbId: 910401,
      rating: 7.8,
      votes: 2500,
      runtimeMinutes: 104,
    });
    expect(rssItems[2]).toMatchObject({
      key: "title:saltwater atlas:2022",
      title: "Saltwater Atlas",
      year: 2022,
      rating: 7.4,
      votes: 1900,
      runtimeMinutes: 118,
    });

    const atom = `<feed><entry><title>Meadow Clock (2023)</title><link href="https://www.imdb.com/title/tt9004099/"/><summary>Runtime 96 min</summary></entry></feed>`;
    expect(parseRssFeed(atom)).toEqual([
      expect.objectContaining({ title: "Meadow Clock", year: 2023, imdbId: "tt9004099", runtimeMinutes: 96 }),
    ]);
  });

  it("blocks SSRF private/loopback addresses, bad schemes, credentials, and wrong source hosts", async () => {
    for (const bad of [
      "file:///etc/passwd",
      "ftp://feeds.example.test/list.xml",
      "http://127.0.0.1:8790/api",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/feed.xml",
      "http://192.168.1.10/feed.xml",
      "http://100.101.102.103/feed.xml",
      "http://[::1]/feed.xml",
      "http://localhost:8080/feed.xml",
      "https://user:pass@feeds.example.test/feed.xml",
    ]) {
      expect(() => validatePublicUrl(bad), bad).toThrow(FilmListValidationError);
    }

    expect(() => resolveSourceRequest({ kind: "imdb", url: "https://feeds.example.test/list/ls123456" })).toThrow(/www\.imdb\.com/);
    expect(() => resolveSourceRequest({ kind: "trakt", url: "https://eviltrakt.tv/lists/b" })).toThrow(/trakt\.tv/);

    // Verify PublicAgent rejects DNS resolving to loopback even on a public-looking hostname.
    const server = createServer((_req, res) => res.end("secret")).listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const loopbackLookup = ((_host: string, _opts: unknown, cb: (err: Error | null, addrs: Array<{ address: string; family: number }>) => void) => {
      cb(null, [{ address: "127.0.0.1", family: 4 }]);
    }) as never;

    await expect(
      fetchPublicText({ url: `http://feeds.example.test:${port}/rss`, headers: {} }, { lookup: loopbackLookup }),
    ).rejects.toThrow(/public internet/);
  });

  it("matches existing movies by TMDB ID, IMDb ID, or normalized title and year", () => {
    const [candidate] = parseRssFeed(RSS_FEED_XML);
    expect(candidateMatchesExisting(candidate!, { tmdbId: 910401, title: "Different Title", year: 2020 })).toBe(true);
    expect(candidateMatchesExisting(candidate!, { imdbId: "TT9004001", title: "Other", year: 2020 })).toBe(true);
    expect(candidateMatchesExisting(candidate!, { title: "northbound   echo!", year: 2025 })).toBe(true);
    expect(candidateMatchesExisting(candidate!, { title: "Northbound Echo", year: 2024 })).toBe(false);
  });
});

describe("FilmListService preview, filtering, caps, review queue, auto-add, and scheduling", () => {
  function setup(fixtures: Record<string, string>, options: {
    inLibrary?: (imdbId: string | null, tmdbId: number | null, title: string) => boolean;
    inManaged?: (imdbId: string | null, tmdbId: number | null, title: string) => boolean;
    startTime?: Date;
  } = {}) {
    let clock = options.startTime ?? new Date("2026-12-31T00:00:00.000Z");
    const addedMovies: FilmListAddMovieInput[] = [];
    const managedKeys = new Set<string>();
    const store = memoryStore();

    const fetcher = async (request: FilmListFetchRequest): Promise<FilmListFetchResponse> => {
      const body = fixtures[request.url];
      if (body === undefined) return { status: 404, url: request.url, body: "not found" };
      return { status: 200, url: request.url, body };
    };

    const service = new FilmListService({
      store,
      fetcher,
      now: () => clock,
      catalog: {
        isInLibrary: (c) => options.inLibrary?.(c.imdbId, c.tmdbId, c.title) ?? false,
        isManaged: (c) => managedKeys.has(c.key) || (options.inManaged?.(c.imdbId, c.tmdbId, c.title) ?? false),
      },
      addManagedMovie: async (input) => {
        addedMovies.push(input);
        managedKeys.add(input.candidate.key);
        return { id: `managed-${addedMovies.length}` };
      },
    });

    return {
      service,
      addedMovies,
      advanceMinutes(minutes: number) {
        clock = new Date(clock.getTime() + minutes * 60_000);
      },
    };
  }

  it("previews without mutating state and classifies matched, filtered, library, managed, duplicate, and capped items", async () => {
    const feedUrl = "https://feeds.example.test/films.xml";
    const extraRss = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><title>Harbor of Glass (2024) - 8.1/10</title><link>https://www.imdb.com/title/tt9001001/</link><description>Runtime 115 min, 42,000 votes</description></item>
      <item><title>Harbor of Glass (2024)</title><link>https://www.imdb.com/title/tt9001001/</link><description>Duplicate</description></item>
      <item><title>Already Owned (2024) - 8.5/10</title><link>https://www.imdb.com/title/tt9005001/</link><description>Runtime 110 min, 10,000 votes</description></item>
      <item><title>Already Tracked (2024) - 8.4/10</title><link>https://www.imdb.com/title/tt9005002/</link><description>Runtime 110 min, 10,000 votes</description></item>
      <item><title>Low Rated (1995) - 5.2/10</title><link>https://www.imdb.com/title/tt9005003/</link><description>Runtime 70 min, 100 votes</description></item>
      <item><title>Second Match (2025) - 8.0/10</title><link>https://www.imdb.com/title/tt9005004/</link><description>Runtime 105 min, 5,000 votes</description></item>
    </channel></rss>`;

    const { service, addedMovies } = setup({ [feedUrl]: extraRss }, {
      inLibrary: (imdb) => imdb === "tt9005001",
      inManaged: (imdb) => imdb === "tt9005002",
    });

    const preview = await service.preview({
      source: { kind: "rss", url: feedUrl },
      filters: { minRating: 7.0, minVotes: 1000, minYear: 2000, minRuntimeMinutes: 90, maxRuntimeMinutes: 180 },
      caps: { maxAdditionsPerRun: 1 },
    });

    expect(preview.totalFetched).toBe(6);
    expect(preview.matched.map((item) => item.candidate.title)).toEqual(["Harbor of Glass"]);
    expect(preview.duplicates.map((item) => item.candidate.title)).toEqual(["Harbor of Glass"]);
    expect(preview.alreadyInLibrary.map((item) => item.candidate.title)).toEqual(["Already Owned"]);
    expect(preview.alreadyManaged.map((item) => item.candidate.title)).toEqual(["Already Tracked"]);
    expect(preview.filtered).toHaveLength(1);
    expect(preview.filtered[0]!.reasons).toEqual([
      "Rating 5.2 is below minimum 7",
      "Votes 100 is below minimum 1000",
      "Year 1995 is below minimum 2000",
      "Runtime 70 min is below minimum 90 min",
    ]);
    expect(preview.capped.map((item) => item.candidate.title)).toEqual(["Second Match"]);
    expect(preview.capped[0]!.reasons[0]).toContain("per-run cap of 1");
    expect(addedMovies).toHaveLength(0);
    expect(await service.listReviewQueue()).toEqual([]);
  });

  it("queues matches in review mode, approves into managed films, and permanently suppresses dismissed films across lists", async () => {
    const traktUrl = "https://api.trakt.tv/movies/trending?extended=full&limit=40";
    const rssUrl = "https://feeds.example.test/mirror.xml";
    const mirrorRss = `<rss><channel>
      <item><title>Paper Compass (2024) - 8.3/10</title><link>https://www.imdb.com/title/tt9003002/</link><description>Runtime 128 min, 8,500 votes</description></item>
    </channel></rss>`;

    const { service, addedMovies } = setup({
      [traktUrl]: TRAKT_TRENDING_JSON,
      [rssUrl]: mirrorRss,
    });

    const traktList = await service.createList({
      name: "Trakt Trending",
      mode: "review",
      source: { kind: "trakt", chart: "trending" },
      filters: { minRating: 7.0, minVotes: 1000 },
      qualityProfileId: "uhd-profile",
      searchOnAdd: true,
    });

    const run = await service.runList(traktList.id);
    expect(run).toMatchObject({ status: "ok", mode: "review", matchedCount: 2, queuedCount: 2, addedCount: 0 });
    expect(addedMovies).toHaveLength(0);

    const pending = await service.listReviewQueue("pending_review");
    expect(pending.map((item) => item.candidate.title)).toEqual(["Winter Signal", "Paper Compass"]);

    // Approve first film -> added using list's quality profile & search setting.
    const approved = await service.approveReviewItem(pending[0]!.id);
    expect(approved).toMatchObject({ status: "approved", managedMovieId: "managed-1" });
    expect(addedMovies).toHaveLength(1);
    expect(addedMovies[0]).toMatchObject({ qualityProfileId: "uhd-profile", searchOnAdd: true });
    expect((await service.getConfig(traktList.id))?.totalAdded).toBe(1);

    // Dismiss second film -> never re-queued on this list OR another list matching by IMDb ID.
    const dismissed = await service.dismissReviewItem(pending[1]!.id);
    expect(dismissed.status).toBe("dismissed");

    const secondRun = await service.runList(traktList.id);
    expect(secondRun).toMatchObject({ status: "ok", matchedCount: 0, queuedCount: 0, skippedCount: 2 });

    const rssList = await service.createList({
      name: "Second RSS List",
      mode: "auto",
      source: { kind: "rss", url: rssUrl },
    });
    const crossPreview = await service.preview({ source: rssList.source });
    expect(crossPreview.matched).toHaveLength(0);
    expect(crossPreview.dismissed).toHaveLength(1);
  });

  it("auto-adds matching films up to per-run and lifetime caps and runs due lists on schedule", async () => {
    const imdbUrl = "https://www.imdb.com/list/ls012345678/";
    const traktUrl = "https://api.trakt.tv/movies/trending?extended=full&limit=40";
    const { service, addedMovies, advanceMinutes } = setup({
      [imdbUrl]: IMDB_NEXT_DATA_HTML,
      [traktUrl]: TRAKT_TRENDING_JSON,
    });

    const imdbList = await service.createList({
      name: "IMDb Picks",
      mode: "auto",
      source: { kind: "imdb", listId: "ls012345678" },
      filters: { minRating: 7.5 },
      caps: { maxAdditionsPerRun: 5, maxTotalAdditions: 1 },
      intervalMinutes: 60,
    });

    const traktList = await service.createList({
      name: "Trakt Auto",
      mode: "auto",
      source: { kind: "trakt", chart: "trending" },
      caps: { maxAdditionsPerRun: 1, maxTotalAdditions: 2 },
      intervalMinutes: 120,
    });

    // First scheduled sweep: both lists are due immediately.
    const firstSweep = await service.runDueLists();
    expect(firstSweep.checked).toBe(2);
    expect(addedMovies.map((entry) => entry.candidate.title)).toEqual(["Harbor of Glass", "Winter Signal"]);

    // 30 minutes later: neither list is due yet.
    advanceMinutes(30);
    const earlySweep = await service.runDueLists();
    expect(earlySweep.checked).toBe(0);

    // 95 minutes later (125m total): both are due again; Trakt adds the 2nd film, IMDb is already at its lifetime cap of 1.
    advanceMinutes(95);
    const secondSweep = await service.runDueLists();
    expect(secondSweep.checked).toBe(2);
    expect(addedMovies.map((entry) => entry.candidate.title)).toEqual(["Harbor of Glass", "Winter Signal", "Paper Compass"]);

    const imdbConfig = await service.getConfig(imdbList.id);
    const traktConfig = await service.getConfig(traktList.id);
    expect(imdbConfig?.totalAdded).toBe(1);
    expect(traktConfig?.totalAdded).toBe(2);
    expect((await service.listRuns(traktList.id))).toHaveLength(2);
  });

  it("persists configs, runs, review items, and seen history in SQLite PluginDocumentStore without schema migrations", async () => {
    const dir = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "tantalar-film-lists-"));
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "tantalar.db") });
    await migrate(db);
    try {
      const store = new PluginDocumentStore(db);
      const traktUrl = "https://api.trakt.tv/movies/trending?extended=full&limit=40";
      const fetcher = async (request: FilmListFetchRequest): Promise<FilmListFetchResponse> => ({
        status: 200,
        url: request.url,
        body: TRAKT_TRENDING_JSON,
      });
      const added: string[] = [];

      const first = new FilmListService({
        store,
        fetcher,
        catalog: { isInLibrary: () => false, isManaged: () => false },
        addManagedMovie: async ({ candidate }) => {
          added.push(candidate.title);
          return { id: `m-${added.length}` };
        },
      });
      const list = await first.createList({
        name: "Persisted Trakt Chart",
        mode: "review",
        source: { kind: "trakt", chart: "trending" },
      });
      await first.runList(list.id);

      // Re-open with a fresh FilmListService against the same SQLite PluginDocumentStore.
      const second = new FilmListService({
        store: new PluginDocumentStore(db),
        fetcher,
        catalog: { isInLibrary: () => false, isManaged: () => false },
        addManagedMovie: async ({ candidate }) => {
          added.push(candidate.title);
          return { id: `m-${added.length}` };
        },
      });
      expect((await second.listConfigs()).map((item) => item.name)).toEqual(["Persisted Trakt Chart"]);
      const queued = await second.listReviewQueue("pending_review");
      expect(queued).toHaveLength(2);
      await second.approveReviewItem(queued[0]!.id);
      await second.dismissReviewItem(queued[1]!.id);
      expect(added).toEqual(["Winter Signal"]);
      const preview = await second.preview({ source: { kind: "trakt", chart: "trending" } });
      expect(preview.matched).toHaveLength(0);
      expect(preview.alreadyAdded).toHaveLength(1);
      expect(preview.dismissed).toHaveLength(1);
      expect(traktUrl).toContain("api.trakt.tv");
    } finally {
      await db.destroy();
    }
  });
});
