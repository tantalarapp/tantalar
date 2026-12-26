import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate, openDatabase } from "@tantalar/db";
import { registerServingRoutes } from "../apps/server/src/serving.js";
import { catalogSeriesFiles, groupSeries, seriesRow } from "../apps/server/src/series-groups.js";
const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

// Without groups, the Series page has one card per episode file: eight "Foundation (2021)"
// cards from imported files and one "24" card per managed episode.
type Entry = { fileId: string; itemKey: string; title: string; kind: "series" | "movie"; libraryId: string; artworkUrl?: string; qualityProfile?: string; episode?: { episodeKey: string; title: string } };
const tv = "lib-tv";
const foundation = Array.from({ length: 8 }, (_, index): Entry => ({
  fileId: `existing:f${index + 1}`, itemKey: `existing:f${index + 1}`, title: "Foundation (2021)", kind: "series", libraryId: tv,
}));
const twentyFour = Array.from({ length: 12 }, (_, index): Entry => {
  const key = `S01E${String(12 - index).padStart(2, "0")}`;
  return {
    fileId: `file-24-${key}`, itemKey: `series-24:${key}`, title: "24", kind: "series", libraryId: tv,
    artworkUrl: `/api/v1/library/file-24-${key}/artwork/poster`, qualityProfile: index % 2 ? "1080p" : "720p",
    episode: { episodeKey: key, title: `Hour ${12 - index}` },
  };
});
const paths: Record<string, string> = {
  ...Object.fromEntries(foundation.map((entry, index) => [entry.fileId,
    index === 7 ? "Foundation (2021)/Season 02/Foundation (2021) - S02E01 - The Sighted.mkv"
      : `Foundation (2021)/Season 01/Foundation.2021.S01E0${7 - index}.mkv`])),
  ...Object.fromEntries(twentyFour.map(entry => [entry.fileId, `24/Season 1/24 - ${entry.itemKey.slice(-6)}.mkv`])),
  // An episode that the saved metadata of 24 does not list stays imported.
  "existing:24-extra": "24/Season 1/24 - S01E13.mkv",
  // The same file title in another folder is another show.
  "existing:other-24": "Documentaries/24/24 - S01E01.mkv",
  // No episode number: it still belongs to its show.
  "existing:f-bonus": "Foundation (2021)/Foundation (2021) Behind the scenes.mkv",
};
const imported = (fileId: string, title: string): Entry => ({ fileId, itemKey: fileId, title, kind: "series", libraryId: tv });
const movie: Entry = { fileId: "movie-1", itemKey: "movie-1", title: "1917", kind: "movie", libraryId: "lib-movies" };
const catalog = [...foundation, ...twentyFour, imported("existing:24-extra", "24"), imported("existing:other-24", "24"), imported("existing:f-bonus", "Foundation (2021) Behind the scenes"), movie];

function build(visible = catalog) {
  const app = Fastify();
  registerServingRoutes(app, {
    requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
    invoke: async (operation: string) => {
      if (operation === "browse") return { items: visible, collections: [], continueWatching: [] };
      throw new Error(`unexpected ${operation}`);
    },
    enrichItems: (async (items: unknown[]) => items) as never,
    seriesFiles: async (fileIds: readonly string[]) => new Map(fileIds.flatMap(fileId => paths[fileId] ? [[fileId, { libraryId: tv, relativePath: paths[fileId]! }] as const] : [])),
    resolvePath: () => null, mediaRoots: [],
  } as never);
  return app;
}

const page = async (app: ReturnType<typeof build>, query: string) => {
  const response = await app.inject(`/api/v1/library?explorer=1&group=series&filter_kind=series&page=1&pageSize=25&sort=title&desc=false&search=${query}`);
  expect(response.statusCode).toBe(200);
  return response.json() as { items: Array<Entry & { episodeCount: number }>; total: number; facets: Record<string, string[]> };
};

describe("Series rows", () => {
  it("returns one row per show with distinct totals before paging", async () => {
    const app = build();
    try {
      const result = await page(app, "");
      expect(result.total).toBe(3);
      expect(result.items.map(item => [item.title, item.episodeCount])).toEqual([["24", 13], ["24", 1], ["Foundation (2021)", 9]]);
      const show = result.items.find(item => item.episodeCount === 13)!;
      expect(show.fileId).toBe("file-24-S01E01");
      expect(show.episode).toBeUndefined();
      expect(show.artworkUrl).toMatch(/^\/api\/v1\/library\/file-24-S01E\d\d\/artwork\/poster$/);
      expect(result.items.find(item => item.title.startsWith("Foundation"))!.fileId).toBe("existing:f7");
      expect(result.items.some(item => item.kind === "movie")).toBe(false);
    } finally { await app.close(); }
  });

  it("plays the first episode of a show that is not watched", async () => {
    const app = build(catalog.map(entry => ({ ...entry, watched: /S01E0[12]$/.test(entry.itemKey) })));
    try {
      const show = (await page(app, "")).items.find(item => item.episodeCount === 13)!;
      expect(show.fileId).toBe("file-24-S01E03");
    } finally { await app.close(); }
  });

  it("pages, searches and filters shows, not files", async () => {
    const app = build();
    try {
      const first = await app.inject("/api/v1/library?explorer=1&group=series&filter_kind=series&page=2&pageSize=2&sort=title&desc=true&search=");
      expect(first.json()).toMatchObject({ total: 3, items: [{ title: "24" }] });
      expect((await page(app, "found")).total).toBe(1);
      const initial = await app.inject("/api/v1/library?explorer=1&group=series&filter_kind=series&filter_initial=F&page=1&pageSize=1");
      expect(initial.json()).toMatchObject({ total: 1, items: [{ title: "Foundation (2021)", episodeCount: 9 }] });
      const numbers = await app.inject("/api/v1/library?explorer=1&group=series&filter_kind=series&filter_initial=%23&page=1&pageSize=1");
      expect(numbers.json()).toMatchObject({ total: 2, items: [{ title: "24" }] });
      const filtered = await app.inject("/api/v1/library?explorer=1&group=series&filter_kind=series&filter_qualityProfile=1080p&page=1&pageSize=25&sort=title&desc=false&search=");
      expect(filtered.json()).toMatchObject({ total: 1, items: [{ title: "24", episodeCount: 13 }] });
      expect((await page(app, "")).facets.qualityProfile).toEqual(["720p", "1080p"]);
    } finally { await app.close(); }
  });

  it("keeps the full library and other pages ungrouped", async () => {
    const app = build();
    try {
      expect((await app.inject("/api/v1/library")).json().items).toHaveLength(catalog.length);
      const all = await app.inject("/api/v1/library?explorer=1&page=1&pageSize=100&sort=title&desc=false&search=");
      expect(all.json().total).toBe(catalog.length);
    } finally { await app.close(); }
  });

  it("lists every visible file of a show in season and episode order", async () => {
    const app = build();
    try {
      const response = await app.inject("/api/v1/library?seriesOf=existing%3Af3");
      expect(response.statusCode).toBe(200);
      const { items } = response.json() as { items: Array<{ fileId: string; seasonNumber?: number; episodeNumber?: number; fileName?: string }> };
      expect(items.map(item => [item.seasonNumber, item.episodeNumber])).toEqual([
        [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6], [1, 7], [2, 1], [undefined, undefined],
      ]);
      expect(items.at(-1)!.fileName).toBe("Foundation (2021) Behind the scenes");
      const managed = (await app.inject("/api/v1/library?seriesOf=file-24-S01E05")).json() as { items: Array<{ fileId: string; episodeNumber: number }> };
      expect(managed.items.map(item => item.episodeNumber)).toEqual(Array.from({ length: 13 }, (_, index) => index + 1));
      expect(managed.items.at(-1)!.fileId).toBe("existing:24-extra");
    } finally { await app.close(); }
  });

  it("lists only files the viewer can see", async () => {
    const app = build(catalog.filter(entry => entry.fileId !== "file-24-S01E02"));
    try {
      expect((await app.inject("/api/v1/library?seriesOf=file-24-S01E02")).statusCode).toBe(404);
      const { items } = (await app.inject("/api/v1/library?seriesOf=file-24-S01E01")).json() as { items: Array<{ fileId: string }> };
      expect(items.map(item => item.fileId)).not.toContain("file-24-S01E02");
      expect((await app.inject("/api/v1/library?seriesOf=movie-1")).statusCode).toBe(404);
    } finally { await app.close(); }
  });
});

describe("groupSeries", () => {
  it.each([
    ["Foundation (2021)", "Season 01/S01E01 - Pilot", "Season 01/S01E02", "Behind the scenes"],
    ["1923", "1923 - S01E01", "1923 - S01E02", "1923 Behind the scenes"],
    ["24", "24 S01E01", "24 S01E02", "24 Behind the scenes"],
  ])("groups episodes and extras inside %s", (folder, ...names) => {
    const items = names.map(name => imported(name, folder));
    const groups = groupSeries(items, new Map(names.map(name => [name, { libraryId: tv, relativePath: folder + "/" + name + ".mkv" }])));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.members.map(member => member.episode)).toEqual([1, 2, undefined]);
  });

  it.each([
    ["The Office (US)", "The Office (US) (2005)"],
    ["What If...?", "What If...? (2021)"],
    ["Foundation", "Foundation [2021]"],
    ["1923", "1923 (2022)"],
  ])("groups plain, dated and bare episode names for %s", (title, folder) => {
    const names = [title + " - S01E01", folder + " - S01E02", "S01E03"];
    const items = names.map(name => imported(name, title));
    const files = new Map(names.map(name => [name, { libraryId: tv, relativePath: folder + "/Season 01/" + name + ".mkv" }]));
    const groups = groupSeries(items, files);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.members.map(member => member.episode)).toEqual([1, 2, 3]);
  });

  it("groups a show whose files write & as and", () => {
    const at = (relativePath: string) => ({ libraryId: tv, relativePath });
    const groups = groupSeries([imported("a", "Mike & Molly"), imported("b", "Mike and Molly"), imported("c", "Mike and Moll")], new Map([
      ["a", at("Mike & Molly/Mike & Molly - S01E01.mkv")], ["b", at("Mike & Molly/Mike.and.Molly.S01E02.mkv")], ["c", at("Mike & Molly/Mike.and.Moll.S01E03.mkv")]]));
    expect(groups.map(group => group.members.map(member => member.item.fileId))).toEqual([["a", "b"], ["c"]]);
  });

  it("keeps backdrop art when the poster is missing", () => {
    const item = { ...imported("x", "Show"), backdropUrl: "/backdrop" };
    expect(seriesRow({ key: "show", members: [{ item }] }).backdropUrl).toBe("/backdrop");
  });

  it("never joins imported shows by title alone", () => {
    const groups = groupSeries([imported("a", "Show"), imported("b", "Show"), imported("c", "Show")], new Map([
      ["a", { libraryId: "one", relativePath: "Show/Show S01E01.mkv" }],
      ["b", { libraryId: "two", relativePath: "Show/Show S01E02.mkv" }],
    ]));
    expect(groups).toHaveLength(3);
  });

  it("keeps two shows apart in one flat folder", () => {
    const groups = groupSeries([imported("a", "Alpha"), imported("b", "Beta"), imported("c", "Alpha")], new Map([
      ["a", { libraryId: "tv", relativePath: "Downloads/Alpha S01E01.mkv" }],
      ["b", { libraryId: "tv", relativePath: "Downloads/Beta S01E01.mkv" }],
      ["c", { libraryId: "tv", relativePath: "Downloads/Alpha.S01E02.mkv" }],
    ]));
    expect(groups.map(group => group.members.map(member => member.item.fileId))).toEqual([["a", "c"], ["b"]]);
  });
});

describe("catalogSeriesFiles", () => {
  it("returns paths below the library root and leaves out other files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tantalar-series-groups-"));
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    try {
      await migrate(db);
      await db.insertInto("libraries").values({ id: "tv", name: "TV", rootPath: "/media/tv", kind: "series", enabled: 1, createdAt: "2026-12-15", updatedAt: "2026-12-15" }).execute();
      const file = (fileId: string, path: string) => ({ fileId, libraryId: "tv", itemKey: fileId, path, quality: "unknown", method: "existing" as const, sourceHash: fileId, importedAt: "2026-12-15", updatedAt: "2026-12-15" });
      await db.insertInto("media_catalog").values([
        file("a", "/media/tv/Foundation (2021)/Season 01/Foundation S01E01.mkv"),
        file("b", "/elsewhere/Foundation S01E02.mkv"),
        file("c", "/media/tv/Other S01E01.mkv"),
      ]).execute();
      const files = await catalogSeriesFiles(db, ["a", "b"]);
      expect([...files.entries()]).toEqual([["a", { libraryId: "tv", relativePath: "Foundation (2021)/Season 01/Foundation S01E01.mkv" }]]);
    } finally {
      await db.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
