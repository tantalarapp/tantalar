/** Search in GET /api/v1/catalog/page, the server list of library files. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { titleNamesOf } from "../apps/server/src/name-rank.js";
import { AuthService } from "../apps/server/src/auth.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { buildServer } from "../apps/server/src/http.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

let db: Kysely<Db>;
let app: Awaited<ReturnType<typeof buildServer>>;
let cookie = "";

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "tantalar-catalog-search-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  const auth = new AuthService(db);
  const deps = { auth, db, bus: new EventBus(db), container: new ServiceContainer(), supervisor: { list: () => [] } as unknown as Supervisor };
  app = await buildServer({ ...deps, ready: () => true, ops: { ...deps, dataDir: dir,
    // The name of this file says 1080p, but its picture has 360 lines.
    probeDetail: (fileId) => fileId === "f-2" ? { durationMs: 1, streams: [{ index: 0, type: "video", isDefault: true, isForced: false, width: 640, height: 360 }] } as never : undefined } });
  await auth.createUser("admin", "password-admin-1", "admin");
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "password-admin-1" } });
  cookie = login.cookies.map(entry => `${entry.name}=${entry.value}`).join("; ");
  const { id: libraryId } = await new LibraryRepository(db).create({ name: "Films", rootPath: "/media/films", kind: "movie" });
  await new MediaCatalogRepository(db).putBatch(["Amélie (2001)", "WALL·E (2008)", "Heat (1995)", "Heat (1995) copy"].map((name, index) => ({
    fileId: `f-${index}`, libraryId, itemKey: `movie-tmdb-${index}`, path: `/media/films/${name}.mkv`, quality: "1080p", method: "existing" as const, sourceHash: `f-${index}`,
  })));
});
afterAll(async () => { try { await app?.close(); await db?.destroy(); } finally { cleanupTempDirectories(); } });

const page = async (query: Record<string, string>) => {
  const res = await app.inject({ method: "GET", url: `/api/v1/catalog/page?${new URLSearchParams({ sort: "path", dir: "asc", ...query })}`, headers: { cookie } });
  expect(res.statusCode, res.body).toBe(200);
  const { total, items } = res.json<{ total: number; items: Array<{ fileId: string }> }>();
  return { total, files: items.map(item => item.fileId) };
};

it.each([["AMÉLIE", "f-0"], ["amelie", "f-0"], ["wall-e", "f-1"]])("finds the file of a title for the search text %s", async (search, fileId) => {
  expect(await page({ search })).toEqual({ total: 1, files: [fileId] });
});
it("keeps the order, the pages, the filters and the count of a search", async () => {
  expect(await page({ search: "heat", pageSize: "1", page: "2" })).toEqual({ total: 2, files: ["f-2"] });
  expect(await page({ search: "heat", dir: "desc" })).toEqual({ total: 2, files: ["f-2", "f-3"] });
  expect((await page({ search: "heat", quality: "720p" })).total).toBe(0);
  expect((await page({ search: "nothing" })).total).toBe(0);
});

it("shows, filters and sorts by the measured quality, as the managed title does", async () => {
  const res = await app.inject({ method: "GET", url: "/api/v1/catalog/page?search=heat&sort=path&dir=asc", headers: { cookie } });
  expect(res.json<{ items: Array<{ quality: string }> }>().items.map(item => item.quality)).toEqual(["1080p", "360p"]);
  expect(await page({ quality: "360p" })).toEqual({ total: 1, files: ["f-2"] });
  expect((await page({ quality: "1080p" })).files).toEqual(["f-0", "f-3", "f-1"]);
  expect((await page({ sort: "quality" })).files).toEqual(["f-0", "f-1", "f-3", "f-2"]);
  expect((await page({ sort: "quality", dir: "desc", pageSize: "1" })).files).toEqual(["f-2"]);
});

it("gives one file for each title, closest name first, before it cuts the page", async () => {
  // Each episode title also matches, but its rank is lower than a series name.
  const { id: libraryId } = await new LibraryRepository(db).create({ name: "Shows", rootPath: "/media/lantern", kind: "series" });
  const files = [
    ...Array.from({ length: 30 }, (_, index) => ["series-tmdb-1", index + 1, "Alder Road (2001)", "Alder Road"] as const),
    ["series-tmdb-2", 1, "Green Lantern Street", "Green Lantern Street"] as const,
    ["series-tmdb-3", 1, "Birch Hill", "Birch Hill"] as const,
    ...Array.from({ length: 30 }, (_, index) => ["series-tmdb-9", index + 1, "Lantern M.D. (2004)", "Lantern"] as const),
  ].map(([title, episode, folder, name]) => {
    const code = `S01E${String(episode).padStart(2, "0")}`;
    return { fileId: `${title}-${code}`, libraryId, itemKey: `${title}:${code}`, path: `/media/lantern/${folder}/Season 01/${name} - ${code} - The Lantern.mkv`, quality: "1080p", method: "existing" as const, sourceHash: `${title}-${code}` };
  });
  await new MediaCatalogRepository(db).putBatch(files);
  const res = await app.inject({ method: "GET", url: "/api/v1/catalog/page?search=lantern&titles=1&sort=title&dir=asc&pageSize=2", headers: { cookie } });
  const body = res.json<{ total: number; items: Array<{ fileId: string; searchRank: number }> }>();
  expect(body.total).toBe(4);
  expect(body.items.map(item => [item.fileId, item.searchRank])).toEqual([["series-tmdb-9-S01E01", 0], ["series-tmdb-2-S01E01", 3]]);
  expect(await page({ search: "lantern m", titles: "1" })).toEqual({ total: 1, files: ["series-tmdb-9-S01E01"] });
  // The file type is not a part of the name.
  expect((await page({ search: "lantern mkv", titles: "1" })).total).toBe(0);
  expect((await page({ search: "hill season", titles: "1" })).total).toBe(0);
  // Without the option each file stays a row.
  expect((await page({ search: "lantern" })).total).toBe(62);
});

it("keeps the library root out of title matches", async () => {
  expect((await page({ search: "films", titles: "1" })).total).toBe(0);
});

it("keeps the episode name out of the series name after an underscore", () => {
  expect(titleNamesOf("/media/Harbour_Lane_S01E02_Safe_House.mkv", "/media")).toEqual(["Harbour_Lane"]);
});
