/** Media search: ranking, people and the authorized route. */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { SEARCH_TITLES, searchLibrary } from "../apps/server/src/library-search.js";
import { registerServingRoutes } from "../apps/server/src/serving.js";
const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

const film = (title: string, extra: { actors?: string[]; directors?: string[]; libraryId?: string } = {}) => ({
  fileId: `f-${title}`, itemKey: title, kind: "movie", title, libraryId: extra.libraryId ?? "films",
  metadataSnapshot: { actors: extra.actors ?? [], directors: extra.directors ?? [] },
});
const names = (found: { items: Array<Record<string, unknown>> }) => found.items.map(item => item.title);

describe("library search", () => {
  it("puts the closest title first", () => {
    const cards = ["Enter the Matrix", "Automatrix", "Matrix Reloaded", "The Matrix"].map(title => film(title));
    expect(names(searchLibrary(cards, "matrix"))).toEqual(["The Matrix", "Matrix Reloaded", "Enter the Matrix", "Automatrix"]);
  });

  it("ignores accents, case and punctuation, and accepts words that are apart", () => {
    const cards = [film("Amélie"), film("Harry Potter and the Philosopher's Stone"), film("Harry Brown")];
    expect(names(searchLibrary(cards, "AMELIE"))).toEqual(["Amélie"]);
    expect(names(searchLibrary(cards, "harry philosophers"))).toEqual(["Harry Potter and the Philosopher's Stone"]);
    expect(searchLibrary(cards, "?!")).toEqual({ items: [], total: 0, people: [], peopleFirst: false });
  });

  it("names people one time with their number of titles, and only from the start of a name", () => {
    const cards = [film("One", { actors: ["Anna Ray", "Joanna Lee"], directors: ["Anna Ray"] }), film("Two", { directors: ["anna ray"] })];
    expect(searchLibrary(cards, "anna").people).toEqual([{ name: "Anna Ray", fileId: "f-One", titles: 2 }]);
    expect(searchLibrary(cards, "ray").people).toHaveLength(1);
    expect(searchLibrary(cards, "anna").items).toEqual([]);
  });

  it("takes the portrait from a title that has the person in its cast", () => {
    const cards = [film("Directed", { directors: ["Ada Ray"] }), film("Played", { actors: ["Ada Ray"] })];
    expect(searchLibrary(cards, "ada").people).toEqual([{ name: "Ada Ray", fileId: "f-Played", titles: 2 }]);
  });

  it("puts people first only when a person is closer than each title", () => {
    const cards = [film("Tomorrow War", { actors: ["Tom Hanks", "Jeff Goldblum"] }), film("Jeffrey", { actors: ["Harry Melling"] }), film("Harry Potter")];
    const first = (text: string) => searchLibrary(cards, text).peopleFirst;
    expect(["tom", "tom hanks", "goldblum", "jeff"].map(first)).toEqual([true, true, true, true]);
    expect(["tomorrow", "jeffrey", "harry", "nobody"].map(first)).toEqual([false, false, false, false]);
  });

  it("bounds the answer and counts every match", () => {
    const found = searchLibrary(Array.from({ length: 50 }, (_, index) => film(`Star ${index}`)), "star");
    expect([found.items.length, found.total]).toEqual([SEARCH_TITLES, 50]);
  });
});

describe("library search route", () => {
  const show = (episode: number) => ({ ...film("Secret Show"), fileId: `show-${episode}`, itemKey: `series-1:S01E0${episode}`, kind: "series" });
  const rows = [
    film("Secret Garden", { actors: ["Visible Person"] }), { ...film("Secret Garden"), fileId: "f-uhd", versionId: "uhd" },
    film("Secret Private Film", { actors: ["Visible Other", "Visible Hidden"], libraryId: "private" }), show(1), show(2),
  ];
  const build = () => {
    let granted: string[] = [];
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      resolveLibraryAccess: async () => ["films"],
      invoke: async (operation: string, payload: { userId: string; libraries?: string[] }) => {
        if (operation === "set-viewer") { granted = payload.libraries!; return {}; }
        return { items: rows.filter(row => granted.includes(row.libraryId)), collections: [], continueWatching: [] };
      },
      enrichItems: async (items: unknown[]) => items,
      seriesFiles: async () => new Map(), resolvePath: () => null, mediaRoots: [],
    } as never);
    return app;
  };

  it("returns one card for each title, and nothing from a library that the viewer may not see", async () => {
    const app = build();
    try {
      const titles = await app.inject("/api/v1/library?find=secret");
      expect(titles.statusCode).toBe(200);
      expect(names(titles.json())).toEqual(["Secret Garden", "Secret Show"]);
      expect(titles.json()).toMatchObject({ total: 2, items: [{}, { episodeCount: 2 }] });
      const people = await app.inject("/api/v1/library?find=visible");
      expect(people.json().people).toEqual([{ name: "Visible Person", fileId: "f-Secret Garden", titles: 1 }]);
      expect(titles.body + people.body).not.toMatch(/Private|Hidden|Other/);
      expect((await app.inject("/api/v1/library?find=%20")).statusCode).toBe(400);
    } finally { await app.close(); }
  });
});
