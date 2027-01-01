/** The history of a managed title comes from stored records only, and it says when a record is missing. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventTypes, type TitleHistory } from "@tantalar/contracts";
import { LibraryRepository, migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { EventBus } from "../apps/server/src/events.js";
import { FILM_LISTS_OWNER } from "../apps/server/src/film-lists.js";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { readTitleHistory } from "../apps/server/src/title-history.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const at = (time: string) => `2026-05-${time}:00.000Z`;
const versions = { list: async () => [{ id: "default", name: "Default" }, { id: "four-k", name: "4K" }] } as never;

/** Writes stored records with chosen times. */
function recorder(db: Kysely<Db>) {
  return {
    event: async (type: string, time: string, payload: Record<string, unknown>, more: { subject?: string } = {}) => {
      const { eventId } = await new EventBus(db).append({ type, producer: "test", payload, ...more });
      await db.updateTable("events").set({ occurredAt: at(time) }).where("eventId", "=", eventId).execute();
    },
    audit: (action: string, time: string, targetType: string, targetId: string, detail: object = {}, actorUsername: string | null = "robin") => db.insertInto("audit_log")
      .values({ id: randomUUID(), actorUserId: null, actorUsername, action, targetType, targetId, detail: JSON.stringify(detail), occurredAt: at(time) }).execute(),
    file: (fileId: string, libraryId: string, itemKey: string, time: string, method: "existing" | "copy", quality = "1080p") => db.insertInto("media_catalog")
      .values({ fileId, libraryId, itemKey, versionId: "default", path: `/media/${fileId}.mkv`, quality, method, sourceHash: fileId, importedAt: at(time), updatedAt: at(time) }).execute(),
    job: (jobId: string, itemKey: string, title: string, time: string) => db.insertInto("download_jobs")
      .values({ jobId, itemKey, versionId: "default", title, source: "usenet", providerPluginId: "client", providerJobId: `client-${jobId}`, state: "completed", progressPercent: 100, sizeBytes: 1, receivedBytes: 1,
        etaAt: null, warnings: "[]", retryCount: 0, sourceRef: `ref-${jobId}`, failureReason: null, removed: 1, priority: 0, importHandoffPath: null, correlationId: null, createdAt: at(time), updatedAt: at(time) }).execute(),
    decision: (itemKey: string, title: string, mode: "automatic" | "interactive", time: string) => db.insertInto("release_decisions")
      .values({ decisionId: randomUUID(), versionId: "default", itemKey, mode, outcome: "accepted", guid: title, title, reasons: "[]", overridden: 0, blocked: 0, decidedAt: at(time) }).execute(),
  };
}

const postgresUrl = process.env["TEST_POSTGRES_URL"];
describe.each([["sqlite"], ...(postgresUrl ? [["postgres"]] : [])] as Array<["sqlite" | "postgres"]>)("title history on %s", dialect => {
  let db: Kysely<Db>, drop: () => Promise<void>, write: ReturnType<typeof recorder>, films: string, tv: string;
  const read = (kind: "movie" | "series", id: string, limit = 50): Promise<TitleHistory> => readTitleHistory(db, versions, kind, id, limit);
  const id = (name: string) => `${name}-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    const root = mkdtempSync(join(tmpdir(), "tantalar-title-history-"));
    if (dialect === "postgres") ({ db, drop } = await createPostgresDatabase(postgresUrl!, "tantalar_title_history"));
    else {
      db = await openDatabase({ dialect, sqlitePath: join(root, "history.db") });
      drop = () => db.destroy();
    }
    await migrate(db);
    write = recorder(db);
    const libraries = new LibraryRepository(db);
    films = (await libraries.create({ name: "Films", rootPath: join(root, id("films")), kind: "movie" })).id;
    tv = (await libraries.create({ name: "Shows", rootPath: join(root, id("tv")), kind: "series" })).id;
  });
  afterAll(async () => { await drop?.(); });

  it("names the person who added a film, and joins the event with its audit record", async () => {
    const movie = id("movie-lantern"), other = `${movie}-2`;
    await write.event(EventTypes.MovieAdded, "03T10:00", { movieId: movie, monitored: true });
    await write.audit("managed-media.added", "03T10:01", "movie", movie);
    await write.event(EventTypes.MovieAdded, "04T10:00", { movieId: other, monitored: true });
    await write.audit("managed-media.tags.updated", "05T10:00", "movie", movie, { tags: ["quiet"] });
    const history = await read("movie", movie);
    expect(history).toMatchObject({ added: { at: at("03T10:00"), by: "robin", source: "person" }, total: 1, oldestAt: at("03T10:00"), entries: [{ type: "tags", tags: ["quiet"] }] });
    // Without a record of the person or the scan, the date is known and the way is not.
    const unknown = (await read("movie", other)).added!;
    expect(unknown.at).toBe(at("04T10:00"));
    expect(unknown).not.toHaveProperty("source");
    expect(unknown).not.toHaveProperty("by");
  });

  it("gives no date when no record of the add exists", async () => {
    const movie = id("movie-old");
    expect(await read("movie", movie)).toEqual({ added: null, entries: [], total: 0, oldestAt: null });
    await write.file(id("old-file"), films, movie, "02T08:00", "existing");
    expect(await read("movie", movie)).toMatchObject({ added: null, oldestAt: at("02T08:00"), entries: [{ type: "file-found", library: "Films", quality: "1080p" }] });
  });

  it("does not use an add from before a removal", async () => {
    const movie = id("movie-twice");
    await write.event(EventTypes.MovieAdded, "01T10:00", { movieId: movie });
    await write.audit("managed-media.deleted", "02T10:00", "movie", movie);
    await write.audit("managed-media.refreshed", "03T10:00", "movie", movie);
    const lost = await read("movie", movie);
    expect(lost.added).toBeNull();
    expect(lost.entries.map(entry => entry.type)).toEqual(["metadata", "removed", "added"]);
    await write.event(EventTypes.MovieAdded, "04T10:00", { movieId: movie, source: "library-scan" });
    expect((await read("movie", movie)).added).toMatchObject({ at: at("04T10:00"), source: "library-scan" });
  });

  it("names the film list that added a film", async () => {
    const movie = id("movie-listed");
    const documents = new PluginDocumentStore(db);
    await documents.put(FILM_LISTS_OWNER, "lists", [{ id: "list-1", name: "Festival picks" }]);
    const record = { status: "added", at: at("06T10:20"), listId: "list-1", managedMovieId: movie };
    await documents.put(FILM_LISTS_OWNER, "seen", { "tmdb:1": record, "title:listed": record });
    await write.event(EventTypes.MovieAdded, "06T10:00", { movieId: movie });
    expect(await read("movie", movie)).toMatchObject({ added: { at: at("06T10:00"), source: "film-list", listName: "Festival picks" }, total: 0 });
  });

  it("follows a download into the library and names an upgrade one time", async () => {
    const movie = id("movie-upgrade"), job = id("job");
    await write.job(job, movie, "Upgrade.2160p.WEB", "07T10:00");
    await write.decision(movie, "Upgrade.2160p.WEB", "interactive", "07T10:00");
    await write.audit("release.grabbed", "07T10:00", "movie", movie, { grabbed: true, versionId: "default" });
    await write.event(EventTypes.DownloadFailed, "07T10:10", { itemKey: movie, downloadId: `client-${job}`, error: "Missing articles" });
    await write.event(EventTypes.DownloadFailed, "07T10:20", { itemKey: movie, downloadId: `client-${job}`, error: "Missing articles" });
    const file = id("upgrade-file");
    await write.event(EventTypes.UpgradeReplaced, "07T11:00", { itemKey: movie, old: "/media/old.mkv", new: `/media/${file}.mkv`, oldQuality: "1080p", quality: "2160p" });
    await write.event(EventTypes.ImportCompleted, "07T11:00", { itemKey: movie, destinationPath: `/media/${file}.mkv`, upgraded: true, quality: "2160p", libraryId: films });
    await write.file(file, films, movie, "07T11:00", "copy", "2160p");
    expect((await read("movie", movie)).entries).toMatchObject([
      { type: "file-imported", upgraded: true, quality: "2160p", previousQuality: "1080p", library: "Films" },
      { type: "download-failed", at: at("07T10:10"), reason: "Missing articles", release: "Upgrade.2160p.WEB" },
      { type: "download-started", mode: "interactive", by: "robin", release: "Upgrade.2160p.WEB" },
    ]);
  });

  it("gives each decision to one download, and an older download without a decision gets none", async () => {
    const movie = id("movie-twice"), title = "Twice.1080p.WEB", old = id("job"), automatic = id("job"), chosen = id("job");
    await write.job(old, movie, title, "07T09:58"); await write.job(automatic, movie, title, "07T10:00"); await write.job(chosen, movie, title, "07T10:02");
    // The newest decision is written first, because the order in the table is not the order in time.
    await write.decision(movie, title, "interactive", "07T10:02");
    await write.decision(movie, title, "automatic", "07T10:00");
    await write.audit("release.grabbed", "07T10:02", "movie", movie, { grabbed: true, versionId: "four-k" }, "sam");
    await write.audit("release.grabbed", "07T10:02", "movie", movie, { grabbed: true, versionId: "default" });
    const [newest, middle, oldest] = (await read("movie", movie)).entries;
    expect(newest).toMatchObject({ at: at("07T10:02"), mode: "interactive", by: "robin" });
    expect(middle).toMatchObject({ at: at("07T10:00"), mode: "automatic" });
    expect(middle).not.toHaveProperty("by");
    expect(oldest).not.toHaveProperty("mode");
    expect(oldest).not.toHaveProperty("by");
  });

  it("keeps episodes above 100 in the order of their numbers", async () => {
    const series = id("series-long");
    for (const number of ["10", "11", "99", "100"]) await write.file(id("file"), tv, `${series}:S01E${number}`, "09T10:00", "existing");
    expect((await read("series", series)).entries[0]!.episodes).toEqual(["S01E10", "S01E11", "S01E99", "S01E100"]);
  });

  it("uses the catalog date of an import that has no event", async () => {
    const movie = id("movie-import");
    await write.file(id("import-file"), films, movie, "08T10:00", "copy");
    expect((await read("movie", movie)).entries).toMatchObject([{ type: "file-imported", at: at("08T10:00") }]);
  });

  it("keeps the episodes of one series and joins the files of one scan", async () => {
    const show = id("series-harbour_lights"), near = show.replace("_", "x");
    for (const [index, time] of ["09T10:00", "09T10:04", "09T10:08", "10T10:00"].entries()) await write.file(id("episode"), tv, `${show}:S01E0${index + 1}`, time, "existing", index ? "1080p" : "720p");
    await write.file(id("episode"), tv, `${near}:S01E01`, "09T10:00", "existing");
    await write.file(id("episode"), tv, `${show}-2:S01E01`, "09T10:00", "existing");
    const history = await read("series", show);
    expect(history.total).toBe(2);
    expect(history.entries).toMatchObject([
      { count: 1, episodes: ["S01E04"], quality: "1080p" },
      { count: 3, at: at("09T10:08"), from: at("09T10:00"), episodes: ["S01E01", "S01E02", "S01E03"], library: "Shows" },
    ]);
    expect(history.entries[1]).not.toHaveProperty("quality");
    expect((await read("series", show, 1)).entries).toHaveLength(1);
  });

  it("joins the episodes of one season import, and keeps a replacement apart", async () => {
    const series = id("series-pier");
    const add = (episode: string, time: string, more: object = {}) => write.event(EventTypes.ImportCompleted, time,
      { itemKey: `${series}:${episode}`, destinationPath: `/media/${series}/${episode}.mkv`, quality: "1080p", libraryId: tv, ...more });
    await add("S01E01", "08T10:00"); await add("S01E02", "08T10:04"); await add("S01E03", "08T10:08");
    await add("S01E04", "08T10:09", { upgraded: true });
    expect((await read("series", series)).entries).toMatchObject([
      { type: "file-imported", count: 1, upgraded: true, episodes: ["S01E04"] },
      { type: "file-imported", count: 3, from: at("08T10:00"), at: at("08T10:08"), quality: "1080p", library: "Shows", episodes: ["S01E01", "S01E02", "S01E03"] },
    ]);
  });

  it("shows a rename and a recycled duplicate at the title of the file", async () => {
    const movie = id("movie-files"), file = id("kept");
    await write.file(file, films, movie, "11T10:00", "existing");
    await write.event("dev.tantalar.event.job.file.renamed", "11T11:00", { libraryId: films, fileId: file }, { subject: file });
    await write.audit("catalog.duplicate.recycled", "11T12:00", "file", id("gone"), { libraryId: films, keepFileId: file });
    await write.audit("catalog.duplicate.recycled", "11T12:00", "file", id("gone"), { libraryId: films, keepFileId: "another-file" });
    expect((await read("movie", movie)).entries.map(entry => entry.type)).toEqual(["file-recycled", "file-renamed", "file-found"]);
  });

  it("names the changed settings, leaves out a save without a change, and marks a save without values", async () => {
    const movie = id("movie-settings");
    const save = (time: string, detail: object) => write.audit("managed-media.updated", time, "movie", movie, { fields: ["qualityProfile"], ...detail });
    await save("12T10:00", {});
    await save("12T11:00", { changes: [] });
    await save("12T12:00", { changes: [{ field: "destinationLibraryId", from: "gone", to: films }, { field: "wantedVersionProfileIds", from: "default", to: "default, four-k" }] });
    const { entries } = await read("movie", movie);
    expect(entries.map(entry => entry.at)).toEqual([at("12T12:00"), at("12T10:00")]);
    expect(entries[0]!.changes).toEqual([{ field: "destinationLibraryId", from: "Deleted library", to: "Films" }, { field: "wantedVersionProfileIds", from: "Default", to: "Default, 4K" }]);
    expect(entries[1]).not.toHaveProperty("changes");
  });
});

describe("the history route", () => {
  let kernel: Kernel, url: string, headers: Record<string, string>;
  const call = async (method: string, path: string, body?: object, init = headers) => {
    const response = await fetch(`${url}/api/v1/acquisition/managed/${path}`, { method, headers: { ...init, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };

  beforeAll(async () => {
    const root = mkdtempSync(join(tmpdir(), "tantalar-title-history-route-"));
    kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false }, database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
    url = await kernel.listen("127.0.0.1", 0);
    const session = await kernel.auth.createSession(await kernel.auth.createUser("robin", "password-robin-1", "admin"));
    headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  }, 60_000);
  afterAll(async () => { try { await kernel?.shutdown(); } finally { cleanupTempDirectories(); } });

  it("records an add and the old and new value of each changed setting", async () => {
    const added = await call("POST", "local", { kind: "movie", title: "Paper Boats", year: 2021 });
    expect(added.status).toBe(201);
    const path = `movie/${added.body.item.id}`;
    // The page sends every setting with a save.
    const settings = { monitored: false, qualityProfile: "any", languages: [], minimumAvailability: "released" };
    expect((await call("PATCH", path, settings)).status).toBe(200);
    expect((await call("PATCH", path, { ...settings, monitored: true, qualityProfile: "uhd", overview: "A long text." })).status).toBe(200);
    const { status, body } = await call("GET", `${path}/history`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ added: { by: "robin", source: "person" }, total: 1, entries: [{ type: "settings", by: "robin" }] });
    expect(body.entries[0].changes).toEqual([{ field: "overview" }, { field: "monitored", from: "false", to: "true" }, { field: "qualityProfile", from: "any", to: "uhd" }]);
  });

  it("follows the monitor mode and automatic searches for specials of a series", async () => {
    const { body: { item } } = await call("POST", "local", { kind: "series", title: "Tide Tables", episodeKey: "S01E01" });
    expect((await call("PATCH", `series/${item.id}`, { monitorMode: "future", searchSpecials: true })).status).toBe(200);
    expect((await call("GET", `series/${item.id}/history`)).body.entries).toMatchObject([{ type: "settings", changes: [{ field: "monitorMode", from: "none", to: "future" }, { field: "searchSpecials", from: "false", to: "true" }] }]);
  });

  it("is for administrators, and only for managed titles", async () => {
    expect((await call("GET", "movie/movie-nobody/history")).status).toBe(404);
    expect((await call("GET", "movie/movie-nobody/history", undefined, {})).status).toBe(401);
    const { key } = await kernel.auth.createApiKey("reader", ["acquisition.read"]);
    expect((await call("GET", "movie/movie-nobody/history", undefined, { authorization: `Bearer ${key}` })).status).toBe(401);
  });
});
