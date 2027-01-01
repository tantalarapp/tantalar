import { describe, expect, it } from "vitest";
import { collectionPage, collectionFacets, mediaCollectionFields } from "../apps/server/src/collection-page.js";
import { movieSnapshot } from "../plugins/metadata-tmdb-tvdb/src/tmdb.js";

it("combines exact labels, search, numeric sorting and bounded pages without mutating source rows", () => {
  const items = [{ title: "Movie 2", year: 2001, actors: ["Sam", "Lee"] }, { title: "Movie 10", year: 2001, actors: ["Sam"] }, { title: "Movie 1", year: 2026, actors: ["Lee"] }];
  const fields = { title: (i: typeof items[number]) => i.title, year: (i: typeof items[number]) => i.year, actors: (i: typeof items[number]) => i.actors };
  expect(collectionPage(items, { search: "movie", filter_actors: "Sam", filter_year: "2001", sort: "title", desc: "true", pageSize: "1", page: "2" }, fields)).toEqual({ items: [items[0]], total: 2 });
  expect(collectionPage(items, { filter_actors: "Sa" }, fields).total).toBe(0);
  expect(collectionPage(items, { page: "-1", pageSize: "Infinity", sort: "__proto__" }, fields).items).toEqual(items);
  expect(collectionFacets(items, fields)).toEqual({ year: ["2001", "2026"], actors: ["Lee", "Sam"] });
  expect(items[0]?.title).toBe("Movie 2");
});

it("keeps numeric order for filter labels and titles", () => {
  const rows = ["Part 10", "Part 2", "Part 1"];
  const fields = { title: (value: string) => value, tags: (value: string) => [value] };
  const expected = ["Part 1", "Part 2", "Part 10"];
  expect(collectionFacets(rows, fields).tags).toEqual(expected);
  expect(collectionPage(rows, { sort: "title" }, fields).items).toEqual(expected);
});

it("puts rows without a value last in both directions only for the fields that ask for it", () => {
  const rows = [{ id: "a" }, { id: "b", n: 10 }, { id: "c", n: 0 }, { id: "d" }, { id: "e", n: 9 }] as { id: string; n?: number }[];
  const order = (desc: string, unknownLast?: string[]) => collectionPage(rows, { sort: "n", desc }, { n: row => row.n }, { unknownLast }).items.map(row => row.id).join("");
  expect([order("false", ["n"]), order("true", ["n"])]).toEqual(["cebad", "becad"]);
  expect([order("false"), order("true")]).toEqual(["adceb", "becad"]);
});

it("normalizes cast and director credits while excluding other crew jobs", () => {
  const snapshot = movieSnapshot({ id: 1, title: "Movie", credits: { cast: [{ name: " Sam " }, { name: "Sam" }, null], crew: [{ name: "Lee", job: "Director" }, { name: "Pat", job: "Producer" }] } }, { externalId: "tmdb-1", locale: "en-GB", fetchedAt: new Date().toISOString(), source: "hosted" });
  expect(snapshot?.actors).toEqual(["Sam"]);
  expect(snapshot?.directors).toEqual(["Lee"]);
});

describe("search by relevance", () => {
  const fields = { title: (item: { title: string }) => item.title, actors: (item: { actors?: string[] }) => item.actors };
  const rows = [
    { title: "Paper Boats", actors: ["Ann House", "Max Reed"] }, { title: "Glasshouse" }, { title: "Beach House" },
    { title: "The Housekeeper" }, { title: "House of Paper" }, { title: "House" },
  ];
  const find = (search: string, query = {}) => collectionPage(rows, { search, sort: "relevance", ...query }, fields, { fuzzy: true });

  it("ranks titles before it cuts the page", () => {
    expect(find("house").items.map(item => item.title)).toEqual(["House", "House of Paper", "The Housekeeper", "Beach House", "Glasshouse", "Paper Boats"]);
    expect(collectionPage(rows, { search: "house", sort: "relevance" }, fields, { index: true }).items[0]?.title).toBe("House");
    expect(find("house", { pageSize: "1" })).toEqual({ items: [{ title: "House" }], total: 6 });
  });
  it("does not join the end of one name and the start of the next one", () => {
    expect(find("house,m").total).toBe(0);
    expect(collectionPage(rows, { search: "house m" }, fields).total).toBe(0);
  });
  it("guesses a spelling from titles only and says so", () => {
    expect(find("glashouse")).toMatchObject({ items: [{ title: "Glasshouse" }], approximate: true });
    expect(find("max reeb").total).toBe(0);
  });
});

describe("search text", () => {
  const find = (titles: string[], search: string) => collectionPage(titles.map(title => ({ title })), { search }, { title: item => item.title }).items.map(item => item.title);
  const titles = ["Amélie", "WALL·E", "Léon: The Professional", "Schindler's List", "千と千尋の神隠し", "ガメラ", "カメラ", "Süper Hiro", "Hi There", "Firewall Escape", "It", "Up"];

  it.each([
    ["amélie", "Amélie"], ["amelie", "Amélie"], ["AMELIE", "Amélie"], ["Ame\u0301lie", "Amélie"], ["wall-e", "WALL·E"],
    ["léon the professional", "Léon: The Professional"], ["leon the prof", "Léon: The Professional"], ["schindlers list", "Schindler's List"], ["schindler’s", "Schindler's List"],
    ["千と千尋", "千と千尋の神隠し"], ["神隠し", "千と千尋の神隠し"], ["ガメラ", "ガメラ"], ["カメラ", "カメラ"],
  ])("finds the title of %s", (search, title) => expect(find(titles, search)).toEqual([title]));

  it("finds nothing more for a short text or for a separator", () => {
    expect(find(titles, "it")).toEqual(["It"]);
    expect(find(titles, "up")).toEqual(["Up"]);
    expect(find(titles, "·")).toEqual(["WALL·E"]);
    expect(find(titles, "--")).toEqual([]);
  });

  const films = ["Arrival", "Heat", "Up"].map((title, index) => ({ title, kind: "movie", year: 2000 + index, libraryId: "0193f5a2-7c1e-7b3a-9f00-123456789abc" }));
  const fields = { ...mediaCollectionFields, libraryId: (item: Record<string, unknown>) => item.libraryId };
  it.each(["9f0", "mov", "7c"])("does not match the kind or the code of a library: %s", search => {
    expect(collectionPage(films, { search }, fields, { filterOnly: ["kind", "libraryId"] }).items).toEqual([]);
  });
  it("matches the kind in a table that shows it", () => {
    expect(collectionPage(films, { search: "movie" }, fields).total).toBe(3);
  });
  it("finds a number or a date only by its own text", () => {
    const rows = [{ at: "2026-01-05T10:00:00Z", year: 1984 }];
    const count = (search: string) => collectionPage(rows, { search }, { at: row => row.at, year: row => row.year }).total;
    expect([count("2026-01"), count("198"), count("01 05")]).toEqual([1, 1, 0]);
  });
  it("still filters by kind and library", () => {
    expect(collectionPage(films, { filter_kind: "movie", filter_libraryId: films[0]!.libraryId, search: "heat" }, fields, { filterOnly: ["kind", "libraryId"] }).items.map(item => item.title)).toEqual(["Heat"]);
    expect(collectionPage(films, { filter_kind: "series" }, fields).total).toBe(0);
  });

  it("falls back to typo matching only when enabled, without editing digits or crossing array entries", () => {
    const extended = [...titles, "The Paper", "Heat", "Heart", "Blade Runner 2049", "Rocky 2", "Rocky 3", "S01E01", "S01E04"];
    const findFuzzy = (list: string[], search: string) =>
      collectionPage(list.map(title => ({ title })), { search }, { title: item => item.title }, { fuzzy: true }).items.map(item => item.title);
    expect(find(extended, "thr paper")).toEqual([]);
    expect(findFuzzy(extended, "thr paper")).toEqual(["The Paper"]);
    expect(findFuzzy(extended, "amleie")).toEqual(["Amélie"]);
    expect(findFuzzy(extended, "shindlers lsit")).toEqual(["Schindler's List"]);
    expect(findFuzzy(extended, "walle")).toEqual(["WALL·E"]);
    expect(findFuzzy(extended, "rocky2")).toEqual(["Rocky 2"]);
    expect(findFuzzy(extended, "heat")).toEqual(["Heat"]);
    expect(findFuzzy(extended, "thr")).toEqual([]);
    expect(findFuzzy(extended, "blade runner 2048")).toEqual([]);
    expect(findFuzzy(extended, "S01E05")).toEqual([]);
    const cast = [{ title: "Cast Film", actors: ["Tom Hanks", "Robin Wright"] }];
    const castFields = { title: (i: typeof cast[number]) => i.title, actors: (i: typeof cast[number]) => i.actors };
    expect(collectionPage(cast, { search: "tom hnaks" }, castFields, { fuzzy: true }).total).toBe(1);
    expect(collectionPage(cast, { search: "hnaks robin" }, castFields, { fuzzy: true }).total).toBe(0);
  });
});
