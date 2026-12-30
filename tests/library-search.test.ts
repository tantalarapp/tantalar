/** Media search: ranking, people and the authorized route. */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { foldText, fuzzyMatch, prepareFuzzy } from "../apps/server/src/fuzzy-search.js";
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

  it("keeps the last spelling of a title that credits a person in two spellings", () => {
    const cards = [film("One", { actors: ["Ada Ray"], directors: ["ADA RAY"] }), film("Two", { actors: ["ada ray"] })];
    expect(searchLibrary(cards, "ada").people).toEqual([{ name: "ADA RAY", fileId: "f-One", titles: 2 }]);
  });

  it("answers the same when a person types one more letter at a time", () => {
    const cards = [film("The Paper", { actors: ["Léa Garcia", "Tom Hanks"] }), film("Rocky 2", { directors: ["Lea Garcia"] })];
    const typed = Array.from("lea garcai").map((_, index, all) => all.slice(0, index + 1).join(""));
    // The first round folds the names, and the next ones use them again.
    const answers = [0, 1].map(() => typed.map(text => searchLibrary(cards, text)));
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]!.map(({ people }) => people.map(person => [person.name, person.titles]))).toEqual([
      [["Léa Garcia", 1], ["Lea Garcia", 1]], [["Léa Garcia", 1], ["Lea Garcia", 1]], [["Léa Garcia", 1], ["Lea Garcia", 1]],
      [["Léa Garcia", 1], ["Lea Garcia", 1]], [["Léa Garcia", 1], ["Lea Garcia", 1]], [["Léa Garcia", 1], ["Lea Garcia", 1]],
      [["Léa Garcia", 1], ["Lea Garcia", 1]], [["Léa Garcia", 1], ["Lea Garcia", 1]], [["Léa Garcia", 1], ["Lea Garcia", 1]],
      [["Léa Garcia", 1], ["Lea Garcia", 1]],
    ]);
  });

  it("finds each text that is within the permitted number of typos", () => {
    // Every letter changed, added, removed or exchanged at every place: the letters that are missing must not hide a match.
    const words = "interstellar voyage";
    for (let at = 0; at < words.length; at++) {
      for (const typed of [`${words.slice(0, at)}q${words.slice(at + 1)}`, `${words.slice(0, at)}q${words.slice(at)}`, words.slice(0, at) + words.slice(at + 1),
        `${words.slice(0, at)}${words[at + 1] ?? ""}${words[at]}${words.slice(at + 2)}`]) {
        expect(fuzzyMatch(prepareFuzzy(typed)!, foldText(words)), typed).not.toBeNull();
      }
    }
    expect(fuzzyMatch(prepareFuzzy("intqrstqllar")!, "interstellar")).toMatchObject({ distance: 2 });
    expect(fuzzyMatch(prepareFuzzy("intqrstqzlar")!, "interstellar")).toBeNull();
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

  it("finds titles and people with typos, and keeps closer matches first", () => {
    const cards = [
      film("The Paper"),
      film("The Paper Chase"),
      film("A Day at the Paper Mill"),
      film("The Matrix"),
      film("Matrix Reloaded"),
      film("Enter the Matrix"),
      film("Interstellar"),
      film("Spider-Man"),
      film("WALL·E"),
      film("Men in Black"),
      film("Harry Potter and the Philosopher's Stone"),
      film("Batman", { actors: ["Tom Hanks", "Scarlett Johansson", "Jason Bateman"], directors: ["Christopher Nolan"] }),
      film("Heat"),
      film("Heart"),
    ];
    expect(names(searchLibrary(cards, "thr paper"))).toEqual(["The Paper", "The Paper Chase", "A Day at the Paper Mill"]);
    expect(names(searchLibrary(cards, "thr pap"))).toEqual(["The Paper", "The Paper Chase", "A Day at the Paper Mill"]);
    expect(names(searchLibrary(cards, "thr papr"))).toEqual(["The Paper", "The Paper Chase", "A Day at the Paper Mill"]);
    expect(names(searchLibrary(cards, "teh matrix"))).toEqual(["The Matrix", "Enter the Matrix"]);
    expect(names(searchLibrary(cards, "matirx"))).toEqual(["The Matrix", "Matrix Reloaded", "Enter the Matrix"]);
    expect(names(searchLibrary(cards, "interstelar"))).toEqual(["Interstellar"]);
    expect(names(searchLibrary(cards, "interstela"))).toEqual(["Interstellar"]);
    expect(names(searchLibrary(cards, "spiderman"))).toEqual(["Spider-Man"]);
    expect(names(searchLibrary(cards, "walle"))).toEqual(["WALL·E"]);
    expect(names(searchLibrary(cards, "bat man"))).toEqual(["Batman"]);
    expect(names(searchLibrary(cards, "man in blck"))).toEqual(["Men in Black"]);
    expect(names(searchLibrary(cards, "harry philsophers"))).toEqual(["Harry Potter and the Philosopher's Stone"]);

    const hanks = searchLibrary(cards, "tom hnaks");
    expect(hanks.people).toEqual([{ name: "Tom Hanks", fileId: "f-Batman", titles: 1 }]);
    expect(hanks.peopleFirst).toBe(true);
    expect(searchLibrary(cards, "scarlet johanson").people[0]?.name).toBe("Scarlett Johansson");
    expect(searchLibrary(cards, "chistopher nolan").people[0]?.name).toBe("Christopher Nolan");

    // Exact matches stay clean and do not pull in typo neighbors.
    expect(names(searchLibrary(cards, "heat"))).toEqual(["Heat"]);
    expect(searchLibrary(cards, "batman").people).toEqual([]);
    expect(names(searchLibrary(cards, "bateman"))).toEqual([]);

    // Short queries and unrelated junk do not trigger typo matches.
    expect(names(searchLibrary(cards, "thr"))).toEqual([]);
    expect(names(searchLibrary(cards, "the q"))).toEqual([]);
    expect(searchLibrary(cards, "zzzzzz")).toEqual({ items: [], total: 0, people: [], peopleFirst: false });

    // Digits (years, sequels, episode codes) never take typo edits, while pure space fixes still work.
    const numbered = [film("Blade Runner 2049"), film("Heat 1996"), film("Heart 1999"), film("Rocky 2"), film("Rocky 3"), film("Severance S01E07"), film("Severance S02E07")];
    expect(names(searchLibrary(numbered, "blade runner 2048"))).toEqual([]);
    expect(names(searchLibrary(numbered, "heat 1995"))).toEqual([]);
    expect(names(searchLibrary(numbered, "rocky2"))).toEqual(["Rocky 2"]);
    expect(names(searchLibrary(numbered, "sevrance s02e07"))).toEqual(["Severance S02E07"]);
    expect(names(searchLibrary(numbered, "severance s02e08"))).toEqual([]);
  });

  it("still surfaces a close typo title when exact matching only finds scattered words", () => {
    const cards = [film("The Paper"), film("Three Papers")];
    expect(names(searchLibrary(cards, "thr paper"))).toEqual(["Three Papers", "The Paper"]);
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
      // Typo fallback keeps the same library access boundary.
      const typo = await app.inject("/api/v1/library?find=secrt%20gardn");
      expect(typo.statusCode).toBe(200);
      expect(names(typo.json())).toEqual(["Secret Garden"]);
      expect(typo.body).not.toMatch(/Private|Hidden|Other/);
      expect((await app.inject("/api/v1/library?find=%20")).statusCode).toBe(400);
    } finally { await app.close(); }
  });
});
