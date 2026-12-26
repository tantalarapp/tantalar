/**
 * Queries as the public Jellyfin clients send them.
 * Same pattern as jellyfin-contract.test.ts: real listener, fake catalog source.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, openDatabase, type Db, type LibraryRecord, type MediaCatalogRecord } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { FastifyInstance } from "fastify";
import { AuthService } from "../apps/server/src/auth.js";
import { DeviceTokenService } from "../apps/server/src/jellyfin/device-tokens.js";
import { buildJellyfinServer } from "../apps/server/src/jellyfin/server.js";
import type { JellyfinIdentity } from "../apps/server/src/jellyfin/ids.js";
import type { CatalogSource } from "../apps/server/src/jellyfin/catalog.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const identity: JellyfinIdentity = { serverId: "1".repeat(32), idKey: "2".repeat(64) };
const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const library = (id: string, name: string, kind: LibraryRecord["kind"]): LibraryRecord =>
  ({ id, name, kind, rootPath: `/srv/${id}`, enabled: true, createdAt: at(1), updatedAt: at(1) });
const row = (fileId: string, libraryId: string, itemKey: string, path: string, day: number): MediaCatalogRecord =>
  ({ fileId, libraryId, itemKey, versionId: "default", path, quality: "1080p", method: "existing", sourceHash: fileId, importedAt: at(day), updatedAt: at(day) });

const libraries = [library("films", "Films", "movie"), library("tv", "TV", "series")];
const files: MediaCatalogRecord[] = [
  row("m1", "films", "rocky-1976", "/srv/films/Rocky (1976).mkv", 1),
  row("m2", "films", "rocky-2-1979", "/srv/films/Rocky 2 (1979).mkv", 1),
  row("m3", "films", "rocky-10-2030", "/srv/films/Rocky 10 (2030).mkv", 1),
  row("m4", "films", "10-things-1999", "/srv/films/10 Things (1999).mkv", 1),
  // One old show that got a new episode today, and one show added last week.
  row("a-s1e1", "tv", "series-alpha:S01E01", "/srv/tv/Alpha/Alpha S01E01.mkv", 1),
  row("a-s1e2", "tv", "series-alpha:S01E02", "/srv/tv/Alpha/Alpha S01E02.mkv", 1),
  row("a-s2e1", "tv", "series-alpha:S02E01", "/srv/tv/Alpha/Alpha S02E01.mkv", 2),
  row("a-s2e2", "tv", "series-alpha:S02E02", "/srv/tv/Alpha/Alpha S02E02.mkv", 24),
  row("a-s10e1", "tv", "series-alpha:S10E01", "/srv/tv/Alpha/Alpha S10E01.mkv", 2),
  row("b-s1e1", "tv", "series-beta:S01E01", "/srv/tv/Beta/Beta S01E01.mkv", 18),
];
const titles: Record<string, string> = {
  m1: "Rocky", m2: "Rocky 2", m3: "Rocky 10", m4: "10 Things", "a-s10e1": "Alpha", "a-s1e1": "Alpha", "a-s1e2": "Alpha", "a-s2e1": "Alpha", "a-s2e2": "Alpha", "b-s1e1": "Beta",
};
const episodeTitles: Record<string, string> = {
  "a-s1e1": "Winter", "a-s1e2": "Autumn", "a-s2e1": "Zebra", "a-s2e2": "Bear", "a-s10e1": "Aaron", "b-s1e1": "Pilot",
};
let history: Array<Record<string, unknown>> = [];
const source: CatalogSource = {
  libraries: async () => libraries,
  catalog: async (libraryId) => files.filter((file) => file.libraryId === libraryId),
  probe: () => undefined,
  serving: () => ({
    resolveLibraryAccess: async () => libraries.map((lib) => lib.id),
    invoke: async (operation) => {
      if (operation === "set-viewer") return {};
      if (operation === "browse") {
        return { items: files.map((file) => ({ fileId: file.fileId, itemKey: file.itemKey, versionId: file.versionId,
          kind: file.libraryId === "tv" ? "series" : "movie", libraryId: file.libraryId })) };
      }
      if (operation === "history") return { history };
      throw new Error(`unexpected ${operation}`);
    },
    enrichItems: async (items) => items.map((item) => ({ ...item, title: titles[item.fileId as string],
      ...(episodeTitles[item.fileId as string] ? { episode: { title: episodeTitles[item.fileId as string] } } : {}) })),
    artwork: async () => null,
  }),
};

type Item = { Id: string; Name: string; Type: string; SortName: string; ParentIndexNumber?: number; IndexNumber?: number };
let db: Kysely<Db>;
let app: FastifyInstance;
let token: string;
const get = async (url: string) => {
  const response = await app.inject({ url, headers: { "x-emby-token": token } });
  expect(response.statusCode, url).toBe(200);
  return response.json() as { Items: Item[]; TotalRecordCount: number };
};
const names = (body: { Items: Item[] }) => body.Items.map((item) => item.Name);
const code = (item: Item) => `S${item.ParentIndexNumber}E${item.IndexNumber}`;

beforeAll(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-jf-queries-")), "c.db") });
  await migrate(db);
  const auth = new AuthService(db);
  await auth.createUser("viewer", "viewer-password-1", "viewer");
  app = await buildJellyfinServer({
    settings: { serverName: "Tantalar", reportedVersion: "10.10.7" }, identity,
    deviceTokens: new DeviceTokenService(db, auth), source, log: { warn: () => {} },
  });
  const login = await app.inject({ method: "POST", url: "/Users/AuthenticateByName",
    headers: { authorization: 'MediaBrowser Client="Findroid", Device="Phone", DeviceId="d1", Version="1.0"' },
    payload: { Username: "viewer", Pw: "viewer-password-1" } });
  token = login.json().AccessToken;
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  cleanupTempDirectories();
});

describe("lists as repeated keys (Jellyfin Kotlin SDK)", () => {
  it("finds a series, as with the comma form", async () => {
    expect(names(await get("/Items?searchTerm=alpha&includeItemTypes=Movie,Series&recursive=true"))).toEqual(["Alpha"]);
    expect(names(await get("/Items?searchTerm=alpha&includeItemTypes=Movie&includeItemTypes=Series&recursive=true"))).toEqual(["Alpha"]);
    expect(names(await get("/Items?searchTerm=alpha&includeItemTypes=Movie&IncludeItemTypes=Series&recursive=true"))).toEqual(["Alpha"]);
  });
  it("returns every requested ID", async () => {
    const all = (await get("/Items?Recursive=true&IncludeItemTypes=Series")).Items;
    const body = await get(`/Items?${all.map((item) => `ids=${item.Id}`).join("&")}`);
    expect(names(body).sort()).toEqual(["Alpha", "Beta"]);
  });
  it("applies each sort key with its own order", async () => {
    const body = await get("/Items?Recursive=true&IncludeItemTypes=Episode&sortBy=ParentIndexNumber&sortBy=IndexNumber&sortBy=Name"
      + "&sortOrder=Descending&sortOrder=Ascending&sortOrder=Descending");
    expect(body.Items.map(code)).toEqual(["S10E1", "S2E1", "S2E2", "S1E1", "S1E1", "S1E2"]);
    expect(names(body).slice(3, 5)).toEqual(["Winter", "Pilot"]);
  });
  it("finds a series in the search hints", async () => {
    const hints = await get("/Search/Hints?searchTerm=alpha&includeItemTypes=Movie&includeItemTypes=Series") as unknown as { SearchHints: Item[] };
    expect(hints.SearchHints.map((hint) => hint.Name)).toEqual(["Alpha"]);
  });
});

describe("SortBy=SortName", () => {
  const alphaId = async () => (await get("/Items?Recursive=true&IncludeItemTypes=Series&searchTerm=alpha")).Items[0]!.Id;
  it("keeps the season and episode order", async () => {
    const body = await get(`/Items?ParentId=${await alphaId()}&Recursive=true&Filters=IsNotFolder&SortBy=SortName`);
    expect(body.Items.map(code)).toEqual(["S1E1", "S1E2", "S2E1", "S2E2", "S10E1"]);
  });
  it("puts Season 2 before Season 10", async () => {
    const body = await get(`/Items?ParentId=${await alphaId()}&IncludeItemTypes=Season&SortBy=SortName`);
    expect(names(body)).toEqual(["Season 1", "Season 2", "Season 10"]);
  });
  it("puts Rocky 2 before Rocky 10, also in the default order", async () => {
    for (const sort of ["&SortBy=SortName", "", "&IsPlayed=false"]) {
      expect(names(await get(`/Items?Recursive=true&IncludeItemTypes=Movie${sort}`)), sort).toEqual(["10 Things", "Rocky", "Rocky 2", "Rocky 10"]);
    }
  });
  it("keeps NameStartsWith and the default order of a mixed list on the title", async () => {
    expect(names(await get("/Items?Recursive=true&NameStartsWith=1"))).toEqual(["10 Things"]);
    expect(names(await get("/Items?Recursive=true&NameStartsWith=a&IncludeItemTypes=Series,Episode"))).toEqual(["Aaron", "Alpha", "Autumn"]);
  });
});

describe("SortBy=DateLastContentAdded", () => {
  it("puts the series with the newest episode first, not the last watched one", async () => {
    history = [{ fileId: "b-s1e1", itemKey: "series-beta:S01E01", positionMs: 60_000, durationMs: 600_000, completed: false, lastWatchedAt: at(20) }];
    try {
      const url = "/Items?Recursive=true&IncludeItemTypes=Series&SortBy=DateLastContentAdded";
      expect(names(await get(`${url}&SortOrder=Descending`))).toEqual(["Alpha", "Beta"]);
      expect(names(await get(`${url}&SortOrder=Ascending`))).toEqual(["Beta", "Alpha"]);
    } finally { history = []; }
  });
});

describe("NextUp", () => {
  it("leaves out a started episode only when enableResumable=false", async () => {
    const watched = { fileId: "a-s1e1", itemKey: "series-alpha:S01E01", positionMs: 600_000, durationMs: 600_000, completed: true, lastWatchedAt: at(20) };
    history = [watched];
    try {
      expect((await get("/Shows/NextUp?enableResumable=false")).Items.map(code)).toEqual(["S1E2"]);
      history = [watched, { fileId: "a-s1e2", itemKey: "series-alpha:S01E02", positionMs: 60_000, durationMs: 600_000, completed: false, lastWatchedAt: at(21) }];
      expect((await get("/UserItems/Resume")).Items.map(code)).toEqual(["S1E2"]);
      expect((await get("/Shows/NextUp")).Items.map(code)).toEqual(["S1E2"]);
      expect((await get("/Shows/NextUp?enableResumable=false")).Items.map(code)).toEqual([]);
    } finally { history = []; }
  });
  it("gives the episode to play for the page of one show, also when no episode is finished", async () => {
    const show = (await get("/Items?Recursive=true&IncludeItemTypes=Series&searchTerm=alpha")).Items[0]!.Id;
    const started = (fileId: string, code: string, day: number) =>
      ({ fileId, itemKey: `series-alpha:${code}`, positionMs: 60_000, durationMs: 600_000, completed: false, lastWatchedAt: at(day) });
    // Without a show, "Next up" stays a list of shows that a person watches.
    expect((await get("/Shows/NextUp")).Items).toEqual([]);
    expect((await get(`/Shows/NextUp?seriesId=${show}`)).Items.map(code)).toEqual(["S1E1"]);
    try {
      history = [started("a-s1e1", "S01E01", 20)];
      const [episode] = (await get(`/Shows/NextUp?seriesId=${show}&limit=1`)).Items;
      // Android TV shows its Resume button only when this episode has a position.
      expect(episode).toMatchObject({ IndexNumber: 1, ParentIndexNumber: 1, UserData: { PlaybackPositionTicks: 600_000_000 } });
      history = [started("a-s1e1", "S01E01", 20), started("a-s2e1", "S02E01", 21)];
      expect((await get(`/Shows/NextUp?seriesId=${show}`)).Items.map(code)).toEqual(["S2E1"]);
      expect((await get("/Shows/NextUp")).Items).toEqual([]);
    } finally { history = []; }
  });
});
