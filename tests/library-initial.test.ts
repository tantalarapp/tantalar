import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { titleInitial } from "../apps/server/src/collection-page.js";
import { registerServingRoutes } from "../apps/server/src/serving.js";
import { applyPlaylistsOp, EMPTY_PLAYLISTS, indexLibrary } from "../apps/web/src/media/lists.js";
const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

// The Media alphabet index filters the whole authorised result by the first
// letter of the title. It must apply before paging, so page 1 of "M" holds
// the first M titles, and the count is the count of M titles.
describe("library explorer title initial", () => {
  it("folds accents to A–Z and puts every other initial under #", () => {
    expect(["Amélie", "  émile", "Ötzi", "Ærø", "Øresund", "Łódź", "ßtraße", "zed"].map(titleInitial)).toEqual(["A", "E", "O", "A", "O", "L", "S", "Z"]);
    expect(["(500) Days of Summer", "12 Strong", "'Salem's Lot", "東京物語", "", null, undefined].map(titleInitial)).toEqual(["#", "#", "#", "#", "#", "#", "#"]);
  });

  const titles = ["(500) Days of Summer", "12 Strong", "Alien", "Amélie", "Arrival", "Brazil", "Élite", "Ex Machina", "Movie 1", "Movie 2", "Movie 3"];
  const build = (granted: readonly string[]) => {
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async (operation: string) => {
        if (operation === "browse") return { items: titles.filter(title => granted.includes(title)).map((title, index) => ({ fileId: `f-${index}`, itemKey: `k-${index}`, kind: title === "Movie 3" ? "series" : "movie", title })) };
        throw new Error(`unexpected ${operation}`);
      },
      resolvePath: () => null, mediaRoots: [],
    } as never);
    return app;
  };
  type Page = { items: Array<{ title: string }>; total: number; facets: Record<string, string[]> };
  const page = async (app: ReturnType<typeof build>, query: string) => {
    const response = await app.inject(`/api/v1/library?explorer=1&${query}`);
    expect(response.statusCode).toBe(200);
    return response.json() as Page;
  };

  it("filters every authorised title before paging and keeps search, filters, sorting and facets", async () => {
    const app = build(titles);
    try {
      const a = await page(app, "sort=title&filter_initial=A&pageSize=2&page=1");
      expect(a).toMatchObject({ total: 3, items: [{ title: "Alien" }, { title: "Amélie" }] });
      expect((await page(app, "sort=title&filter_initial=a&pageSize=2&page=2")).items.map(item => item.title)).toEqual(["Arrival"]);
      expect((await page(app, "sort=title&filter_initial=E")).items.map(item => item.title)).toEqual(["Élite", "Ex Machina"]);
      expect((await page(app, "sort=title&filter_initial=%23")).items.map(item => item.title)).toEqual(["(500) Days of Summer", "12 Strong"]);
      expect(await page(app, "filter_initial=M&search=movie&filter_kind=movie")).toMatchObject({ total: 2 });
      expect((await page(app, "filter_initial=M&sort=title&desc=true&pageSize=1")).items.map(item => item.title)).toEqual(["Movie 3"]);
      // Facets describe the whole collection, so other filters stay available.
      expect(a.facets.kind).toEqual(["movie", "series"]);
      expect((await page(app, "filter_initial=Q")).total).toBe(0);
      // No letter, or a value that is not a letter or #, means All.
      expect((await page(app, "")).total).toBe(titles.length);
      expect((await page(app, "filter_initial=AB")).total).toBe(titles.length);
    } finally { await app.close(); }
  });

  it("names where each initial starts in the sorted result, so a jump needs no filter", async () => {
    const app = build(titles);
    try {
      type Indexed = Page & { index: { initials: Record<string, number> } };
      const ascending = await page(app, "sort=title&pageSize=2&page=3") as Indexed;
      // (500) Days, 12 Strong, Alien, Amélie, Arrival, Brazil, Élite, Ex Machina, Movie 1–3.
      expect(ascending.index.initials).toEqual({ "#": 0, A: 2, B: 5, E: 6, M: 8 });
      expect(ascending.items.map(item => item.title)).toEqual(["Arrival", "Brazil"]);
      const descending = await page(app, "sort=title&desc=true") as Indexed;
      expect(descending.index.initials).toEqual({ M: 0, E: 3, B: 5, A: 6, "#": 9 });
      // Search narrows the offsets with the rows.
      expect((await page(app, "search=a&sort=title") as Indexed).index.initials).toEqual({ "#": 0, A: 1, B: 4, E: 5 });
      // Letters mean nothing in another order.
      expect((await page(app, "sort=year") as Indexed).index.initials).toEqual({});
    } finally { await app.close(); }
  });

  it("shows one card for a film with a second copy, and keeps the cards of its other versions and libraries", async () => {
    const film = { itemKey: "movie-1", kind: "movie", title: "The Odyssey", libraryId: "films", versionId: "default" };
    const rows = [
      { ...film, fileId: "installed" },
      // "Keep both" gives the second file the same title and the same version.
      { ...film, fileId: "copy" },
      { ...film, fileId: "uhd", versionId: "four-k" },
      { ...film, fileId: "other-library", libraryId: "archive" },
      { fileId: "episode", itemKey: "series-1:S01E01", kind: "series", title: "Show", libraryId: "tv" },
      { fileId: "episode-copy", itemKey: "series-1:S01E01", kind: "series", title: "Show", libraryId: "tv" },
    ];
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async () => ({ items: rows }), resolvePath: () => null, mediaRoots: [],
    } as never);
    try {
      const movies = await page(app, "filter_kind=movie") as Page & { items: Array<{ fileId: string }> };
      expect(movies.items.map(item => item.fileId)).toEqual(["installed", "uhd", "other-library"]);
      expect(movies.total).toBe(3);
      expect((await page(app, "filter_kind=movie&filter_libraryId=archive")).total).toBe(1);
      expect((await page(app, "filter_kind=series")).total).toBe(2);
    } finally { await app.close(); }
  });

  it("looks up only the files, items and saved titles asked for, within the viewer's library", async () => {
    const app = build(["Alien", "Brazil", "Movie 3"]);
    try {
      const lookup = async (query: string) => {
        const response = await app.inject(`/api/v1/library?lookup=1&${query}`);
        return { status: response.statusCode, titles: (response.json().items as Array<{ title: string }> | undefined)?.map(item => item.title) };
      };
      // f-0 is Alien, k-1 is Brazil, series:k-2 is Movie 3. f-9 is not visible.
      expect(await lookup("file=f-0&item=k-1&key=series%3Ak-2&file=f-9")).toEqual({ status: 200, titles: ["Alien", "Brazil", "Movie 3"] });
      expect(await lookup("key=movie%3Ak-0")).toEqual({ status: 200, titles: ["Alien"] });
      const tooMany = Array.from({ length: 101 }, (_, n) => `file=x${n}`).join("&");
      expect((await lookup(tooMany)).status).toBe(400);
    } finally { await app.close(); }
  });

  it("finds the next episode of a saved show without a match, and of a show that got its match later", async () => {
    const rows = [
      ...[1, 2, 3].map(n => ({ fileId: `u${n}`, itemKey: `existing:u${n}`, kind: "series", title: "Unmatched Show", libraryId: "tv", watched: n === 1 })),
      ...[1, 2, 3].map(n => ({ fileId: `m${n}`, itemKey: `series-9:S01E0${n}`, kind: "series", title: "Matched Show", libraryId: "tv", watched: n < 3 })),
    ];
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async () => ({ items: rows }), resolvePath: () => null, mediaRoots: [],
      seriesFiles: async (fileIds: readonly string[]) => new Map(fileIds.map(fileId => [fileId, { libraryId: "tv",
        relativePath: fileId.startsWith("u") ? `Unmatched Show/Unmatched Show S01E0${fileId[1]}.mkv` : `Matched Show/Matched Show S01E0${fileId[1]}.mkv` }])),
    } as never);
    try {
      const unmatched = { key: "series:existing:u1", fileId: "u1", title: "Unmatched Show" };
      const matchedLater = { key: "series:existing:m2", fileId: "m2", title: "Matched Show" };
      const query = new URLSearchParams([unmatched, matchedLater].flatMap(({ key, fileId }) => [["file", fileId], ["key", key]]));
      const { favourite } = indexLibrary((await app.inject(`/api/v1/library?lookup=1&${query}`)).json().items);
      expect([favourite(unmatched)?.fileId, favourite(matchedLater)?.fileId]).toEqual(["u2", "m3"]);
      // A playlist names one episode, so its answer keeps that file.
      expect((await app.inject("/api/v1/library?lookup=1&file=u1&item=existing:u1")).json().items).toEqual([rows[0]]);
    } finally { await app.close(); }
  });

  it.each([
    ["the Series page", "explorer=1&group=series"],
    ["Home", "view=discover"],
    ["the page of a person", "person=Ada"],
    ["Favourites", "lookup=1&key=series%3Aseries-9"],
  ])("keeps the episode of a show added to a playlist from %s after its file is replaced", async (_name, query) => {
    const episode = (n: number, fileId: string, versionId: string) => ({ fileId, itemKey: `series-9:S01E0${n}`, versionId, kind: "series", title: "Show", libraryId: "tv", watched: n === 1 });
    let rows = [episode(1, "one", "default"), episode(2, "two", "four-k")];
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async () => ({ items: rows }), resolvePath: () => null, mediaRoots: [],
      enrichItems: async (items: typeof rows) => items.map(item => ({ ...item, metadataSnapshot: { actors: ["Ada"] } })),
    } as never);
    try {
      const card = (await app.inject(`/api/v1/library?${query}`)).json().items.at(-1);
      expect(card.fileId).toBe("two");
      const { doc } = applyPlaylistsOp(EMPTY_PLAYLISTS, { type: "create", id: "p1", name: "Tonight", item: card });
      const saved = doc.playlists[0]!.entries[0]!;
      rows = [episode(1, "one", "default"), episode(2, "two-new", "four-k")];
      const answer = await app.inject(`/api/v1/library?lookup=1&${new URLSearchParams({ file: saved.fileId, item: saved.itemKey! })}`);
      expect(indexLibrary(answer.json().items).entry(saved)?.fileId).toBe("two-new");
    } finally { await app.close(); }
  });

  it.each([
    ["the Series page", "explorer=1&group=series"],
    ["Home", "view=discover"],
    ["the page of a person", "person=Ada"],
    ["More like this", "relatedTo=other"],
  ])("names the saved file of a show on %s, also when another episode plays", async (_name, query) => {
    const rows = [
      ...[1, 2, 3].map(n => ({ fileId: `u${n}`, itemKey: `existing:u${n}`, kind: "series", title: "Unmatched Show", libraryId: "tv", watched: n < 3 })),
      ...[1, 2, 3].map(n => ({ fileId: `m${n}`, itemKey: `series-9:S01E0${n}`, kind: "series", title: "Matched Show", libraryId: "tv", watched: n < 3 })),
      { fileId: "other", itemKey: "series-7:S01E01", kind: "series", title: "Other", libraryId: "tv", watched: false },
    ];
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async () => ({ items: rows }), resolvePath: () => null, mediaRoots: [],
      enrichItems: async (items: typeof rows) => items.map(item => ({ ...item, metadataSnapshot: { actors: ["Ada"], genres: ["Mystery"], provider: "tmdb", externalId: item.title } })),
      seriesFiles: async (fileIds: readonly string[]) => new Map(rows.filter(row => fileIds.includes(row.fileId)).map(row => [row.fileId, { libraryId: "tv", relativePath: `${row.title}/${row.title} S01E0${row.fileId.at(-1)}.mkv` }])),
      savedFavourites: async (userId: string) => new Set(userId === "viewer" ? ["series:existing:u1", "u1", "series:existing:m2", "m2"] : []),
    } as never);
    try {
      const response = await app.inject(`/api/v1/library?${query}`);
      const cards = new Map(response.json().items.map((item: { title: string }) => [item.title, item]));
      expect(cards.get("Unmatched Show")).toMatchObject({ fileId: "u3", savedAs: ["u1", "series:existing:u1"] });
      expect(cards.get("Matched Show")).toMatchObject({ fileId: "m3", savedAs: ["m2"] });
      if (cards.has("Other")) expect(cards.get("Other")).not.toHaveProperty("savedAs");
      // The other files of a show stay out of the answer.
      expect(response.body).not.toContain('"u2"');
    } finally { await app.close(); }
  });

  it("keeps the version badge when a lookup names only one version of a film", async () => {
    const rows = [
      { fileId: "hd", itemKey: "movie-one", kind: "movie", title: "One", versionId: "default" },
      { fileId: "uhd", itemKey: "movie-one", kind: "movie", title: "One", versionId: "uhd" },
      { fileId: "two", itemKey: "movie-two", kind: "movie", title: "Two", versionId: "default" },
    ];
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async (operation: string, { fileIds, itemKeys }: { fileIds: string[]; itemKeys: string[] }) => {
        if (operation === "lookup") return { items: rows.filter(row => fileIds.includes(row.fileId) || itemKeys.includes(row.itemKey)) };
        throw new Error(`unexpected ${operation}`);
      },
      enrichItems: async (items: typeof rows, versioned: ReadonlySet<string>) => items.map(item => ({ ...item, showVersionBadge: versioned.has(item.itemKey) })),
      resolvePath: () => null, mediaRoots: [],
    } as never);
    try {
      const response = await app.inject("/api/v1/library?lookup=1&file=hd&file=two");
      expect(response.json().items).toEqual([{ ...rows[0], showVersionBadge: true }, { ...rows[2], showVersionBadge: false }]);
    } finally { await app.close(); }
  });

  it("never counts titles that the viewer may not see", async () => {
    const app = build(["Alien", "Brazil"]);
    try {
      expect(await page(app, "filter_initial=A")).toMatchObject({ total: 1, items: [{ title: "Alien" }] });
    } finally { await app.close(); }
  });
});
