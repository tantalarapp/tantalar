import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sql, type Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import { planSeriesCorrection, seriesScopeOf, type SeriesScopeFile } from "../apps/server/src/series-correction.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

// One show folder holds managed "Marvel's Agents of S.H.I.E.L.D." files and imported
// files named "Agents Of S H I E L D": two Series cards. One correction moves the
// whole group. A second show sits in a folder below the folder of another show.

type Item = { fileId: string; itemKey: string; title: string; kind: "series"; libraryId: string };
const SHIELD = "series-shield";
const OFFICE = "series-office";
const episodes = (seasons: number, count: number) => Array.from({ length: seasons * count }, (_, index) =>
  ({ episodeKey: `S${String(Math.floor(index / count) + 1).padStart(2, "0")}E${String(index % count + 1).padStart(2, "0")}`, title: `Episode ${index % count + 1}` }));

let db: Kysely<Db>;
let app: Awaited<ReturnType<typeof buildServer>>;
let headers: Record<string, string>;
let viewerHeaders: Record<string, string>;
let tv = "", hidden = "";
let viewerLibraries = new Map<string, string[]>();
let marks: Array<{ seriesId: string; episodeKey: string }> = [];
let seriesOperations: string[] = [];
// Episodes that the series removes after the scope check.
let removedEpisodes: string[] = [];
let failMark: string | null = null;
// The local episodes that each mark-acquired call named.
let localCalls: unknown[] = [];
let refreshed: string[][] = [];
let busy = false;
let beforeBatch: (() => Promise<void>) | undefined;
const ids: Record<string, string> = {};
const series: Record<string, Record<string, unknown>> = {
  [SHIELD]: { seriesId: SHIELD, name: "Marvel's Agents of S.H.I.E.L.D.", episodes: episodes(2, 22) },
  [OFFICE]: { seriesId: OFFICE, name: "Inner Show", episodes: episodes(9, 25) },
};

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tantalar-series-correction-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  const libraries = new LibraryRepository(db);
  tv = (await libraries.create({ name: "TV", kind: "series", rootPath: "/media/tv" })).id;
  hidden = (await libraries.create({ name: "Old TV", kind: "series", rootPath: "/media/old" })).id;
  await db.updateTable("libraries").set({ enabled: 0 }).where("id", "=", hidden).execute();
  const catalog = new MediaCatalogRepository(db);
  const files: Array<[string, string, string, string?]> = [
    ["m1", tv, "Agents of SHIELD/Season 1/Marvels Agents of S H I E L D S01E01.mkv", `${SHIELD}:S01E01`],
    ["m2", tv, "Agents of SHIELD/Season 1/Marvels Agents of S H I E L D S01E02.mkv", `${SHIELD}:S01E02`],
    ["i1", tv, "Agents of SHIELD/Season 1/Agents Of S H I E L D S01E03.mkv"],
    ["i2", tv, "Agents of SHIELD/Season 2/Agents Of S H I E L D S02E01.mkv"],
    // A second file for an episode that a managed file already has.
    ["i3", tv, "Agents of SHIELD/Season 1/Agents Of S H I E L D S01E01.mkv"],
    ["i4", tv, "Agents of SHIELD/Season 9/Agents Of S H I E L D S09E01.mkv"],
    ["i5", tv, "Agents of SHIELD/Agents Of S H I E L D Behind the scenes.mkv"],
    ["o1", tv, "Outer Show/Inner Show/Season 9/Inner Show S09E01.mkv"],
    ["a1", tv, "Outer Show/Season 1/Outer Show S01E01.mkv"],
    // The same path in a disabled library is outside the administrator's scope.
    ["h1", hidden, "Agents of SHIELD/Season 1/Agents Of S H I E L D S01E04.mkv"],
  ];
  for (const [name, libraryId, path, itemKey] of files) {
    const root = libraryId === tv ? "/media/tv" : "/media/old";
    ids[name] = (await catalog.put({ libraryId, itemKey: itemKey ?? `existing:${name}`, path: `${root}/${path}`, quality: "1080p", method: "existing", sourceHash: name })).record.fileId;
  }
  const container = new ServiceContainer();
  container.register({
    pluginId: "dev.tantalar.plugin.serving", capability: "dev.tantalar.capability.serving",
    invoke: async (operation, payload) => {
      if (operation === "set-viewer") { viewerLibraries.set(String(payload.userId), payload.libraries as string[]); return { ok: true }; }
      if (operation === "browse") {
        const visible = new Set(viewerLibraries.get(String(payload.userId)) ?? []);
        const rows = await db.selectFrom("media_catalog").selectAll().execute();
        const items: Item[] = rows.filter(row => visible.has(row.libraryId)).map(row => ({
          fileId: row.fileId, itemKey: row.itemKey, kind: "series", libraryId: row.libraryId, title: row.path.split("/").at(-1)!,
        }));
        return { items, collections: [], continueWatching: [] };
      }
      throw new Error(`unexpected ${operation}`);
    },
  });
  container.register({
    pluginId: "dev.tantalar.plugin.series", capability: "dev.tantalar.capability.automation.series",
    invoke: async (operation, payload) => {
      seriesOperations.push(operation);
      const record = series[String(payload.seriesId)];
      if (!record) throw new Error(`unknown series ${String(payload.seriesId)}`);
      if (operation === "get-series") return record;
      if (operation === "update-series") { record.destinationLibraryId = payload.destinationLibraryId; return { updated: true }; }
      if (operation === "mark-acquired") {
        // Like the plugin, a list of episodes is recorded completely or not at all.
        const keys = Array.isArray(payload.episodeKeys) ? payload.episodeKeys.map(String) : [String(payload.episodeKey)];
        if (payload.localEpisodes !== undefined) localCalls.push(payload.localEpisodes);
        if (failMark !== null && keys.includes(failMark)) throw new Error("series state unavailable");
        const unknown = keys.find(key => removedEpisodes.includes(key));
        if (unknown) throw new Error(`unknown episode ${unknown}`);
        marks.push(...keys.map(episodeKey => ({ seriesId: String(payload.seriesId), episodeKey })));
        return { marked: true };
      }
      throw new Error(`unexpected ${operation}`);
    },
  });
  const auth = new AuthService(db);
  const bus = new EventBus(db);
  const supervisor = new Supervisor({ bus, container, scheduler: new Scheduler(db),
    restartPolicy: { initialBackoffMs: 10, maxBackoffMs: 50, backoffMultiplier: 2, windowMs: 1000, maxRestartsInWindow: 5 },
    resolveEntry: () => ({ command: "true", args: [], env: {} }) });
  // The route's library hooks: the lock and the batched serving refresh.
  const library = {
    exclusive: async <T>(_id: string, work: () => Promise<T>) => {
      if (busy) throw Object.assign(new Error("Library file work is already running. Retry after it finishes."), { statusCode: 409 });
      await beforeBatch?.();
      return work();
    },
    refreshCatalogEntries: async (fileIds: readonly string[]) => { refreshed.push([...fileIds]); },
    refreshCatalogEntry: async () => { throw new Error("one-file refresh is not used"); },
  };
  app = await buildServer({ auth, db, bus, supervisor, container, ready: () => true, library: library as never,
    ops: { auth, db, bus, supervisor, container, ready: () => true, dataDir: dir } });
  const session = await auth.createSession(await auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  const viewer = await auth.createSession(await auth.createUser("viewer", "password-viewer-1", "viewer"));
  viewerHeaders = { cookie: `tantalar_session=${viewer.token}; tantalar_csrf=${viewer.csrfToken}`, "x-csrf-token": viewer.csrfToken };
}

beforeEach(async () => {
  await app?.close();
  await db?.destroy();
  viewerLibraries = new Map(); marks = []; seriesOperations = []; removedEpisodes = []; refreshed = []; failMark = null; busy = false; localCalls = [];
  beforeBatch = undefined;
  await setup();
});
afterAll(async () => { await app?.close(); await db?.destroy(); cleanupTempDirectories(); });

type Scope = { files: Array<SeriesScopeFile & { libraryName: string }> };
const scope = async (name: string, as = headers) => app.inject({ url: `/api/v1/acquisition/series-groups/${encodeURIComponent(ids[name]!)}`, headers: as });
const reviewed = (files: Scope["files"]) => files.map(({ fileId, itemKey }) => ({ fileId, itemKey }));
const correct = (seriesId: string, name: string, files: unknown, as = headers) => app.inject({ method: "POST",
  url: `/api/v1/acquisition/managed/series/${seriesId}/match-group`, headers: as, payload: { fileId: ids[name], files } });
const keyOf = async (name: string) => (await db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", ids[name]!).executeTakeFirstOrThrow()).itemKey;
const named = (fileIds: string[]) => fileIds.map(fileId => Object.keys(ids).find(name => ids[name] === fileId));

describe("series group scope", () => {
  it("returns the imported card's files only, with each file's own episode and full folder", async () => {
    const response = await scope("i1");
    expect(response.statusCode, response.body).toBe(200);
    const { files } = response.json() as Scope;
    expect(named(files.map(file => file.fileId)).sort()).toEqual(["i1", "i2", "i3", "i4", "i5"]);
    expect(Object.fromEntries(files.map(file => [named([file.fileId])[0], file.episodeKey ?? null]))).toEqual({
      i1: "S01E03", i2: "S02E01", i3: "S01E01", i4: "S09E01", i5: null });
    expect(new Set(files.map(file => file.folder))).toEqual(new Set(["Agents of SHIELD/Season 1", "Agents of SHIELD/Season 2", "Agents of SHIELD/Season 9", "Agents of SHIELD"]));
    expect(files.every(file => file.libraryName === "TV")).toBe(true);
  });

  it("keeps a nested show apart from its parent folder", async () => {
    const { files } = (await scope("o1")).json() as Scope;
    expect(files.map(file => ({ name: named([file.fileId])[0], folder: file.folder }))).toEqual([{ name: "o1", folder: "Outer Show/Inner Show/Season 9" }]);
  });

  it("refuses viewers and files outside the administrator's scope", async () => {
    expect((await scope("i1", viewerHeaders)).statusCode).toBe(403);
    expect((await scope("h1")).statusCode).toBe(404);
  });
});

describe("series group correction", () => {
  it("joins the imported files to the managed series without touching its managed files", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    seriesOperations = [];
    const response = await correct(SHIELD, "i1", reviewed(files));
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as { matched: number; skipped: number; unchanged: number; failed: number; outcomes: Array<{ fileId: string; status: string; reason?: string }> };
    expect(body).toMatchObject({ matched: 3, skipped: 2, unchanged: 0, failed: 0 });
    expect(Object.fromEntries(body.outcomes.map(outcome => [named([outcome.fileId])[0], outcome.status]))).toEqual({
      i1: "matched", i2: "matched", i3: "matched", i4: "skipped", i5: "skipped" });
    expect(body.outcomes.find(outcome => outcome.fileId === ids.i4)?.reason).toBe("Marvel's Agents of S.H.I.E.L.D. has no episode S09E01 in its saved metadata.");
    expect(body.outcomes.find(outcome => outcome.fileId === ids.i5)?.reason).toBe("The file name has no episode number.");
    // Each file keeps its own episode across seasons.
    expect([await keyOf("i1"), await keyOf("i2"), await keyOf("i3")]).toEqual([`${SHIELD}:S01E03`, `${SHIELD}:S02E01`, `${SHIELD}:S01E01`]);
    expect([await keyOf("i4"), await keyOf("i5"), await keyOf("m1"), await keyOf("m2"), await keyOf("h1")])
      .toEqual(["existing:i4", "existing:i5", `${SHIELD}:S01E01`, `${SHIELD}:S01E02`, "existing:h1"]);
    expect(marks.map(mark => mark.episodeKey).sort()).toEqual(["S01E01", "S01E03", "S02E01"]);
    // One series read and one series write for the group, not one for each file.
    expect(seriesOperations).toEqual(["get-series", "mark-acquired"]);
    // One batched serving refresh for the library, not one per file.
    expect(refreshed.map(named)).toEqual([["i1", "i3", "i2"].sort((a, b) => files.findIndex(file => file.fileId === ids[a]) - files.findIndex(file => file.fileId === ids[b]))]);
    const audits = await db.selectFrom("audit_log").selectAll().where("action", "=", "managed-media.file.matched").execute();
    expect(audits).toHaveLength(3);
  });

  it("reports an already matched group as unchanged and changes nothing", async () => {
    const { files } = (await scope("m1")).json() as Scope;
    expect(named(files.map(file => file.fileId))).toEqual(["m1", "m2"]);
    const body = (await correct(SHIELD, "m1", reviewed(files))).json();
    expect(body).toMatchObject({ matched: 0, unchanged: 2, skipped: 0, failed: 0 });
    expect(marks).toEqual([]);
    expect(refreshed).toEqual([]);
  });

  it("corrects a nested show by its own folder", async () => {
    const { files } = (await scope("o1")).json() as Scope;
    expect((await correct(OFFICE, "o1", reviewed(files))).json()).toMatchObject({ matched: 1 });
    expect([await keyOf("o1"), await keyOf("a1")]).toEqual([`${OFFICE}:S09E01`, "existing:a1"]);
  });

  it("refuses a review that no longer matches the group and changes nothing", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    const list = reviewed(files);
    const first = await correct(SHIELD, "i1", list);
    expect(first.statusCode).toBe(200);
    marks = [];
    // The matched files left the imported group, so the old review is stale.
    const again = await correct(SHIELD, "i4", list);
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatch(/changed/);
    // A repeated id cannot stand in for another file of the group.
    // The remaining extra and S09E01 file now share the managed card: one card for the show.
    const fresh = reviewed(((await scope("i4")).json() as Scope).files);
    expect(named(fresh.map(file => file.fileId)).sort()).toEqual(["i1", "i2", "i3", "i4", "i5", "m1", "m2"]);
    expect((await correct(SHIELD, "i4", [fresh[0], fresh[0], ...fresh.slice(2)])).statusCode).toBe(409);
    // A changed match is stale too.
    expect((await correct(SHIELD, "i4", [{ ...fresh[0]!, itemKey: "existing:other" }, ...fresh.slice(1)])).statusCode).toBe(409);
    expect(marks).toEqual([]);
  });

  it("rejects invalid input, viewers and unknown series", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    expect((await correct(SHIELD, "i1", [])).statusCode).toBe(400);
    expect((await correct(SHIELD, "i1", [{ fileId: ids.i1 }])).statusCode).toBe(400);
    expect((await correct(SHIELD, "i1", reviewed(files), viewerHeaders)).statusCode).toBe(403);
    expect((await correct("series-missing", "i1", reviewed(files))).statusCode).toBe(404);
    expect((await correct(SHIELD, "h1", [{ fileId: ids.h1, itemKey: "existing:h1" }])).statusCode).toBe(404);
    expect(await keyOf("i1")).toBe("existing:i1");
    expect(marks).toEqual([]);
  });

  it("reports a saved match as matched when the series cannot record the episode", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    failMark = "S02E01";
    const body = (await correct(SHIELD, "i1", reviewed(files))).json() as { matched: number; failed: number; warnings: string[]; outcomes: Array<{ fileId: string; status: string; reason?: string }> };
    expect(await keyOf("i2")).toBe(`${SHIELD}:S02E01`);
    expect(body).toMatchObject({ matched: 3, failed: 0 });
    expect(body.outcomes.find(outcome => outcome.fileId === ids.i2)).toMatchObject({ status: "matched", reason: expect.stringMatching(/did not record/) });
    expect(body.warnings.join(" ")).toMatch(/Refresh the series/);
    expect(refreshed.flat()).toContain(ids.i2);
    // A fault is not replayed episode by episode. No episode of the batch is recorded.
    expect(seriesOperations.filter(operation => operation === "mark-acquired")).toHaveLength(1);
    expect(marks).toEqual([]);
    expect(body.outcomes.filter(outcome => outcome.reason?.includes("did not record"))).toHaveLength(3);
  });

  it("records the other episodes when the series refuses an episode removed after the review", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    removedEpisodes = ["S02E01"];
    seriesOperations = [];
    const body = (await correct(SHIELD, "i1", reviewed(files))).json() as { matched: number; failed: number; warnings: string[]; outcomes: Array<{ fileId: string; status: string; reason?: string }> };
    expect(body).toMatchObject({ matched: 3, failed: 0 });
    expect(marks.map(mark => mark.episodeKey).sort()).toEqual(["S01E01", "S01E03"]);
    expect(seriesOperations).toEqual(["get-series", "mark-acquired", "mark-acquired"]);
    expect(body.outcomes.find(outcome => outcome.fileId === ids.i2)).toMatchObject({ status: "matched", reason: expect.stringMatching(/did not record.*S02E01/) });
    expect(body.outcomes.filter(outcome => outcome.status === "matched" && outcome.reason)).toHaveLength(1);
    expect(body.warnings.join(" ")).toMatch(/Refresh the series/);
  });

  it("keeps a saved match in the playback refresh if its audit write fails", async () => {
    const { files } = (await scope("o1")).json() as Scope;
    await sql`CREATE TEMP TRIGGER fail_log BEFORE INSERT ON audit_log
      WHEN NEW.action = 'managed-media.file.matched' BEGIN SELECT RAISE(FAIL, 'audit unavailable'); END`.execute(db);
    const body = (await correct(OFFICE, "o1", reviewed(files))).json();
    expect(await keyOf("o1")).toBe(`${OFFICE}:S09E01`);
    expect(body).toMatchObject({ matched: 1, failed: 0, warnings: [expect.stringMatching(/audit log/)] });
    expect(refreshed).toEqual([[ids.o1]]);
  });

  it("does not apply the group across a series destination library boundary", async () => {
    const { files } = (await scope("o1")).json() as Scope;
    series[OFFICE]!.destinationLibraryId = hidden;
    try {
      const body = (await correct(OFFICE, "o1", reviewed(files))).json();
      expect(body).toMatchObject({ matched: 0, skipped: 1, failed: 0 });
      expect(await keyOf("o1")).toBe("existing:o1");
      expect(marks).toEqual([]);
      expect(refreshed).toEqual([]);
    } finally { delete series[OFFICE]!.destinationLibraryId; }
  });

  it("applies the group when the destination library of the series was removed", async () => {
    const { files } = (await scope("o1")).json() as Scope;
    series[OFFICE]!.destinationLibraryId = "removed-library";
    try {
      expect((await correct(OFFICE, "o1", reviewed(files))).json()).toMatchObject({ matched: 1, skipped: 0, failed: 0 });
      expect(await keyOf("o1")).toBe(`${OFFICE}:S09E01`);
      expect(series[OFFICE]!.destinationLibraryId).toBe(tv);
    } finally { delete series[OFFICE]!.destinationLibraryId; }
  });

  it("skips a file changed between scope validation and the library lock", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    beforeBatch = async () => {
      await db.updateTable("media_catalog").set({ itemKey: `${OFFICE}:S02E02` }).where("fileId", "=", ids.i2!).execute();
    };
    const body = (await correct(SHIELD, "i1", reviewed(files))).json();
    expect(body).toMatchObject({ matched: 2, skipped: 3, failed: 0 });
    expect(body.outcomes).toContainEqual(expect.objectContaining({ fileId: ids.i2, status: "skipped", reason: "The file changed after the review." }));
    expect(await keyOf("i2")).toBe(`${OFFICE}:S02E02`);
    expect(refreshed.flat()).not.toContain(ids.i2);
  });

  it("changes nothing while a library scan runs", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    busy = true;
    const body = (await correct(SHIELD, "i1", reviewed(files))).json() as { matched: number; failed: number };
    expect(body).toMatchObject({ matched: 0, failed: 3 });
    expect(await keyOf("i1")).toBe("existing:i1");
    expect(marks).toEqual([]);
  });
});

describe("multi-episode file names", () => {
  it("skips imported files that name several episodes and keeps managed keys", () => {
    const names: Record<string, string> = {
      a: "Show S01E01-E02.mkv", b: "Show S01E03 S01E04.mkv", c: "Show.S01E05E06.mkv", d: "Show S01E07-08.mkv",
      e: "Show S01E09 - 1080p.mkv", f: "Show S01E10-720p.mkv", g: "Show S01E11 S01E12.mkv",
      h: "Show S01E13 & E14.mkv", i: "Show S01E15 - E16.mkv", j: "Show S01E17+E18.mkv",
    };
    const items = Object.keys(names).map(id => ({ fileId: id, kind: "series", title: "Show",
      itemKey: id === "g" ? "series-show:S01E11" : `existing:${id}` }));
    const files = new Map(Object.entries(names).map(([id, name]) => [id, { libraryId: "tv", relativePath: `Show/Season 1/${name}` }]));
    // Each file's own group: S01E05E06 has no marker for grouping, so it is a group of its own.
    const scope = Object.keys(names).flatMap(id => (seriesScopeOf(items, files, id) ?? []).filter(file => file.fileId === id));
    const byId = Object.fromEntries(scope.map(file => [file.fileId, file.episodeKey ?? (file.multiEpisode ? "several" : null)]));
    expect(byId).toEqual({ a: "several", b: "several", c: "several", d: "several", e: "S01E09", f: "S01E10", g: "S01E11",
      h: "several", i: "several", j: "several" });
    const [entry] = planSeriesCorrection(scope.filter(file => file.fileId === "a"), { id: "series-show", name: "Show", episodeKeys: new Set(["S01E01"]) });
    expect(entry!.outcome).toMatchObject({ status: "skipped", reason: "The file name has more than one episode number. Correct this file in Media > Matching." });
  });
});

describe("series group correction of unmatched files only", () => {
  const unmatchedScope = (name: string, as = headers) =>
    app.inject({ url: `/api/v1/acquisition/series-groups/${encodeURIComponent(ids[name]!)}?unmatchedOnly=1`, headers: as });
  const correctUnmatched = (seriesId: string, name: string, files: unknown) => app.inject({ method: "POST",
    url: `/api/v1/acquisition/managed/series/${seriesId}/match-group`, headers, payload: { fileId: ids[name], files, unmatchedOnly: true } });
  // A partly matched show: i1 already has a match that differs from its file name.
  const partlyMatched = () => db.updateTable("media_catalog").set({ itemKey: `${SHIELD}:S01E05` }).where("fileId", "=", ids.i1!).execute();

  it("groups only the unmatched files of the show and leaves the default scope as it was", async () => {
    await partlyMatched();
    const only = (await unmatchedScope("i3")).json() as Scope;
    expect(named(only.files.map(file => file.fileId)).sort()).toEqual(["i2", "i3", "i4", "i5"]);
    // Same library, folder and title rules: the nested show and other titles stay out.
    expect(only.files.every(file => file.libraryId === tv && file.folder.startsWith("Agents of SHIELD"))).toBe(true);
    const all = (await scope("i3")).json() as Scope;
    expect(named(all.files.map(file => file.fileId)).sort()).toEqual(["i1", "i2", "i3", "i4", "i5", "m1", "m2"]);
    // A matched file is not an unmatched file of any series.
    expect((await unmatchedScope("m1")).statusCode).toBe(404);
    expect((await unmatchedScope("i3", viewerHeaders)).statusCode).toBe(403);
  });

  it("matches the unmatched files and never touches their matched siblings", async () => {
    await partlyMatched();
    const { files } = (await unmatchedScope("i3")).json() as Scope;
    const response = await correctUnmatched(SHIELD, "i3", reviewed(files));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ matched: 2, skipped: 2, unchanged: 0, failed: 0 });
    expect([await keyOf("i2"), await keyOf("i3")]).toEqual([`${SHIELD}:S02E01`, `${SHIELD}:S01E01`]);
    // The earlier match of i1 and the managed files keep their keys and get no new marks.
    expect([await keyOf("i1"), await keyOf("m1"), await keyOf("m2")]).toEqual([`${SHIELD}:S01E05`, `${SHIELD}:S01E01`, `${SHIELD}:S01E02`]);
    expect(marks.map(mark => mark.episodeKey).sort()).toEqual(["S01E01", "S02E01"]);
    expect(refreshed.flat().sort()).toEqual([ids.i2, ids.i3].sort());
  });

  it("keeps scope protection in both directions", async () => {
    await partlyMatched();
    const only = reviewed(((await unmatchedScope("i3")).json() as Scope).files);
    const all = reviewed(((await scope("i3")).json() as Scope).files);
    // A full review cannot be applied as an unmatched-only correction, and the reverse.
    expect((await correctUnmatched(SHIELD, "i3", all)).statusCode).toBe(409);
    expect((await correct(SHIELD, "i3", only)).statusCode).toBe(409);
    // A file matched after the review makes the unmatched review stale.
    await db.updateTable("media_catalog").set({ itemKey: `${SHIELD}:S02E01` }).where("fileId", "=", ids.i2!).execute();
    expect((await correctUnmatched(SHIELD, "i3", only)).statusCode).toBe(409);
    expect(marks).toEqual([]);
    expect(await keyOf("i3")).toBe("existing:i3");
  });
});

describe("batched catalog refresh", () => {
  it("uses the scan path, continues after a failure and writes one snapshot", async () => {
    const calls: string[] = [];
    const service = new LibraryService({
      bus: new EventBus(db), libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db),
      onCatalogUpsert: async (record, _library, scanning) => {
        calls.push(`${scanning ? "scan" : "single"}:${record.fileId}`);
        if (record.fileId === ids.i1) throw new Error("serving unavailable");
      },
      onScanEnd: async () => { calls.push("flush"); },
    });
    await expect(service.refreshCatalogEntries([ids.i1!, ids.i2!])).rejects.toThrow("serving unavailable");
    expect(calls).toEqual([`scan:${ids.i1}`, `scan:${ids.i2}`, "flush"]);
  });
});

// A library can hold episodes that the provider does not list, such as a special
// S00E08 or a later season S09E01. An administrator can keep them as local episodes.
describe("series group correction with local episodes", () => {
  type Body = { matched: number; skipped: number; unchanged: number; failed: number; warnings: string[]; outcomes: Array<{ fileId: string; status: string; reason?: string }> };
  const correctLocal = (name: string, files: unknown, allowLocalEpisodes: unknown = true) => app.inject({ method: "POST",
    url: `/api/v1/acquisition/managed/series/${SHIELD}/match-group`, headers, payload: { fileId: ids[name], files, allowLocalEpisodes } });
  const statusOf = (body: Body) => Object.fromEntries(body.outcomes.map(outcome => [named([outcome.fileId])[0], outcome.status]));

  it("matches normal and missing episodes in one series call", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    seriesOperations = [];
    const response = await correctLocal("i1", reviewed(files));
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as Body;
    expect(Object.keys(body).sort()).toEqual(["failed", "matched", "outcomes", "skipped", "title", "unchanged", "warnings"]);
    expect(body).toMatchObject({ matched: 4, skipped: 1, failed: 0, warnings: [] });
    expect(statusOf(body)).toEqual({ i1: "matched", i2: "matched", i3: "matched", i4: "matched", i5: "skipped" });
    expect(await keyOf("i4")).toBe(`${SHIELD}:S09E01`);
    expect(seriesOperations).toEqual(["get-series", "mark-acquired"]);
    expect(marks.map(mark => mark.episodeKey).sort()).toEqual(["S01E01", "S01E03", "S02E01", "S09E01"]);
    // Only the missing key is local. The file name has no clear title.
    expect(localCalls).toEqual([[{ episodeKey: "S09E01" }]]);
    const audits = await db.selectFrom("audit_log").select("detail").where("action", "=", "managed-media.file.matched").execute();
    expect(audits.filter(audit => String(audit.detail).includes("localEpisode"))).toHaveLength(1);
  });

  it("keeps the default and a false flag strict", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    const body = (await correctLocal("i1", reviewed(files), false)).json() as Body;
    expect(statusOf(body).i4).toBe("skipped");
    expect(await keyOf("i4")).toBe("existing:i4");
    expect(localCalls).toEqual([]);
    expect((await correctLocal("i1", reviewed(files), "yes")).statusCode).toBe(400);
  });

  it("gives a missing episode its previous match back when the series cannot add it", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    failMark = "S09E01";
    const body = (await correctLocal("i1", reviewed(files))).json() as Body;
    expect(statusOf(body)).toMatchObject({ i1: "matched", i2: "matched", i3: "matched", i4: "failed" });
    expect(body.outcomes.find(outcome => outcome.fileId === ids.i4)?.reason).toMatch(/could not add S09E01 as a local episode/);
    expect(await keyOf("i4")).toBe("existing:i4");
    expect(refreshed.flat()).not.toContain(ids.i4);
    // The normal episodes keep their saved matches, as before.
    expect(await keyOf("i2")).toBe(`${SHIELD}:S02E01`);
  });

  it("records the normal episodes when a series without local episodes refuses the missing one", async () => {
    const { files } = (await scope("i1")).json() as Scope;
    removedEpisodes = ["S09E01"];
    const body = (await correctLocal("i1", reviewed(files))).json() as Body;
    expect(statusOf(body)).toMatchObject({ i1: "matched", i2: "matched", i3: "matched", i4: "failed" });
    expect(await keyOf("i4")).toBe("existing:i4");
    expect(marks.map(mark => mark.episodeKey).sort()).toEqual(["S01E01", "S01E03", "S02E01"]);
  });

  it("adds the local episode for a row that already has the missing key", async () => {
    await db.updateTable("media_catalog").set({ itemKey: `${SHIELD}:S09E01` }).where("fileId", "=", ids.i4!).execute();
    const { files } = (await scope("m1")).json() as Scope;
    const strictResponse = await correctLocal("m1", reviewed(files), false);
    expect(strictResponse.statusCode, strictResponse.body).toBe(200);
    const strict = strictResponse.json() as Body;
    expect(statusOf(strict).i4).toBe("unchanged");
    expect(localCalls).toEqual([]);
    // The strict call matched the imported siblings, so the group is reviewed again.
    const again = reviewed(((await scope("m1")).json() as Scope).files);
    const localResponse = await correctLocal("m1", again);
    expect(localResponse.statusCode, localResponse.body).toBe(200);
    const body = localResponse.json() as Body;
    expect(statusOf(body)).toMatchObject({ m1: "unchanged", m2: "unchanged", i1: "unchanged", i4: "matched" });
    expect(localCalls).toEqual([[{ episodeKey: "S09E01" }]]);
    expect(await keyOf("i4")).toBe(`${SHIELD}:S09E01`);
  });

  it("plans only valid canonical keys as local", () => {
    const file = (episodeKey: string) => ({ fileId: episodeKey, itemKey: "existing:x", libraryId: tv, folder: "", fileName: `x ${episodeKey}.mkv`, episodeKey });
    const plan = planSeriesCorrection(["S00E08", "S09E01", "S201E01", "S01E9999", "S01E10000", "S01E00", "S001E01"].map(file),
      { id: SHIELD, name: "Shield", episodeKeys: new Set(["S01E01"]), allowLocalEpisodes: true });
    expect(Object.fromEntries(plan.map(entry => [entry.file.fileId, entry.local === true]))).toEqual({
      S00E08: true, S09E01: true, S201E01: false, S01E9999: true, S01E10000: false, S01E00: false, S001E01: false });
  });
});
