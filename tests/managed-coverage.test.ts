/** The list of managed titles filters by what a title lacks and sorts by it and by the added date, with every page in one order. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventTypes } from "@tantalar/contracts";
import { LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { titleCoverage } from "../apps/server/src/title-coverage.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const SERIES = "dev.tantalar.capability.automation.series", MOVIES = "dev.tantalar.capability.automation.movies";
const AIRED = "2010-01-01", FUTURE = "2999-01-01";
let kernel: Kernel, url: string, headers: Record<string, string>, tv: string, films: string, files = 0;
const ids = new Map<string, string>();

const list = async (query: string) => {
  const response = await fetch(`${url}/api/v1/acquisition/managed?explorer=1&${query.includes("pageSize=") ? "" : "pageSize=100&"}${query}`, { headers });
  expect(response.status).toBe(200);
  return await response.json() as { items: Array<Record<string, any>>; total: number };
};
const names = async (query: string) => (await list(query)).items.map(item => item.title);
const file = (libraryId: string, itemKey: string) => kernel.db.insertInto("media_catalog").values({ fileId: `file-${++files}`, libraryId, itemKey, versionId: "default",
  path: `/media/${files}.mkv`, quality: "1080p", sourceHash: String(files), method: "existing", importedAt: "2001-01-01T00:00:00.000Z", updatedAt: "2001-01-01T00:00:00.000Z" }).execute();
const film = async (title: string, more: object, held = false) => {
  const { movieId } = await kernel.container.resolve(MOVIES).invoke("add-movie", { title, ...more }) as { movieId: string };
  ids.set(title, movieId);
  if (held) await file(films, movieId);
};
/** Each episode has its key, its air date and whether a file holds it. */
const show = async (name: string, monitored: boolean, episodes: Array<[season: number, episode: number, airDate: string | undefined, held: boolean]>) => {
  const { seriesId } = await kernel.container.resolve(SERIES).invoke("add-series", { name, monitored, monitorMode: monitored ? "all" : "none",
    episodes: episodes.map(([season, episode, airDate]) => ({ season, episode, ...(airDate ? { airDate } : {}) })) }) as { seriesId: string };
  ids.set(name, seriesId);
  for (const [season, episode, , held] of episodes) if (held) await file(tv, `${seriesId}:S0${season}E0${episode}`);
};

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-coverage-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false }, database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  url = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  const libraries = new LibraryRepository(kernel.db);
  tv = (await libraries.create({ name: "TV", rootPath: join(root, "tv"), kind: "series" })).id;
  films = (await libraries.create({ name: "Films", rootPath: join(root, "films"), kind: "movie" })).id;
  await film("Film held", { availableAt: AIRED, monitored: false }, true);
  await film("Film absent", { availableAt: AIRED, monitored: false });
  await film("Film future", { availableAt: FUTURE, monitored: true });
  await film("Film undated", { monitored: true });
  await show("Show whole", true, [[1, 1, AIRED, true], [1, 2, FUTURE, false]]);
  await show("Show gaps", false, [[0, 1, AIRED, false], [1, 1, AIRED, true], [1, 2, AIRED, false], [1, 3, AIRED, false]]);
  await show("Show extras", false, [[0, 1, AIRED, false], [1, 1, AIRED, true], [1, 2, AIRED, true]]);
  await show("Show undated", true, [[1, 1, AIRED, true], [1, 2, undefined, false]]);
  await show("Show future", true, [[1, 1, FUTURE, false]]);
  await show("Show unreadable", true, [[1, 1, AIRED, false]]);
  await file(tv, `${ids.get("Show unreadable")}:extras`);
}, 60_000);
afterAll(async () => { try { await kernel?.shutdown(); } finally { cleanupTempDirectories(); } });

describe("filters", () => {
  it("finds what is missing and what is complete, monitored or not, and nothing that is unknown", async () => {
    expect(await names("filter_coverage=missing")).toEqual(["Film absent", "Show gaps"]);
    expect(await names("filter_coverage=missing-specials")).toEqual(["Show extras", "Show gaps"]);
    expect(await names("filter_coverage=complete")).toEqual(["Film held", "Show whole"]);
  });

  it("counts and pages the filtered titles, and works with another filter and a search", async () => {
    expect(await list("filter_coverage=missing&pageSize=1&page=2")).toMatchObject({ total: 2, items: [{ title: "Show gaps", missingCount: 3, percentComplete: 25 }] });
    expect(await names("filter_coverage=missing&filter_kind=movie")).toEqual(["Film absent"]);
    expect(await names("filter_coverage=complete&search=show")).toEqual(["Show whole"]);
    // The values of the filter and the sorts are not words of a title.
    expect(await names("search=complete")).toEqual([]);
  });

  it("follows a file that arrives", async () => {
    await file(films, ids.get("Film absent")!);
    expect(await names("filter_coverage=missing")).toEqual(["Show gaps"]);
    await kernel.db.deleteFrom("media_catalog").where("itemKey", "=", ids.get("Film absent")!).execute();
    expect(await names("filter_coverage=missing")).toEqual(["Film absent", "Show gaps"]);
  });
});

describe("sorts", () => {
  const unknown = ["Film future", "Film undated", "Show future", "Show undated", "Show unreadable"];

  it("orders by the missing count and the completed part, with unknown titles last in both directions", async () => {
    expect(await names("sort=missingCount&desc=true")).toEqual(["Show gaps", "Film absent", "Show extras", "Film held", "Show whole", ...unknown]);
    expect(await names("sort=missingCount")).toEqual(["Film held", "Show whole", "Film absent", "Show extras", "Show gaps", ...unknown]);
    expect(await names("sort=percentComplete&desc=true")).toEqual(["Film held", "Show whole", "Show extras", "Show gaps", "Film absent", ...unknown]);
    expect(await names("sort=percentComplete")).toEqual(["Film absent", "Show gaps", "Show extras", "Film held", "Show whole", ...unknown]);
  });

  it("orders by the recorded addition across pages, and gives an older title no date", async () => {
    const events = await kernel.db.selectFrom("events").select(["eventId", "payload"]).where("type", "in", [EventTypes.MovieAdded, EventTypes.SeriesAdded]).execute();
    const eventOf = (title: string) => events.find(event => event.payload.includes(`"${ids.get(title)}"`))!.eventId;
    const all = [...ids.keys()], undated = ["Film held", "Show gaps"], dated = all.filter(title => !undated.includes(title));
    for (const [index, title] of dated.entries()) await kernel.db.updateTable("events").set({ occurredAt: `2026-0${8 - index}-01T10:00:00.000Z` }).where("eventId", "=", eventOf(title)).execute();
    await kernel.db.deleteFrom("events").where("eventId", "in", undated.map(eventOf)).execute();
    // An event is only written when a title changes, and that change starts a new list.
    await kernel.container.resolve(MOVIES).invoke("set-monitoring", { movieId: ids.get("Film held"), monitored: false });
    expect((await list("sort=addedAt&desc=true&pageSize=3&page=2")).items).toHaveLength(3);
    const pages = async (desc: boolean) => (await Promise.all([1, 2, 3, 4].map(page => names(`sort=addedAt&desc=${desc}&pageSize=3&page=${page}`)))).flat();
    expect(await pages(true)).toEqual([...dated, ...undated]);
    expect(await pages(false)).toEqual([...[...dated].reverse(), ...undated]);
    const items = (await list("")).items;
    expect(items.find(item => item.title === "Film absent")!.addedAt).toBe("2026-08-01T10:00:00.000Z");
    // Its file has an import date, which is not the date of the title.
    expect(items.find(item => item.title === "Film held")).not.toHaveProperty("addedAt");
  });

  it("gives a title that returns the date of its last addition", async () => {
    await kernel.container.resolve(MOVIES).invoke("delete-movie", { movieId: ids.get("Film absent") });
    const before = new Date().toISOString();
    await film("Film absent", { availableAt: AIRED, monitored: false });
    const [first] = (await list("sort=addedAt&desc=true")).items;
    expect(first!.title).toBe("Film absent");
    expect(first!.addedAt >= before).toBe(true);
  });
});

it("rounds the completed part down, so only a complete title has 100 percent", () => {
  const series = (episodes: number, undated = 0, aired = 1000) => titleCoverage({ kind: "series", localFileCount: 1, missingEpisodes: { aired, episodes, specials: 0, undated } });
  expect(series(1)).toEqual({ coverage: ["missing"], missingCount: 1, percentComplete: 99 });
  expect(series(1, 5)).toEqual({ coverage: ["missing"], missingCount: 1, percentComplete: 99 });
  expect(series(0)).toEqual({ coverage: ["complete"], missingCount: 0, percentComplete: 100 });
  expect([series(0, 5), series(0, 0, 0)]).toEqual([{}, {}]);
});
