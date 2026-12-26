/**
 * Per-viewer Watched and Unwatched state in the serving plugin and its route:
 * movie versions, single episodes, playback completion at the existing 95 %
 * threshold, manual marks, Continue watching, rewatch, restart, legacy
 * progress, viewer scope and library access.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import type { LibraryEntry } from "@tantalar/contracts";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { DEFAULT_HLS_FFMPEG_ARGS } from "../apps/server/src/kernel.js";
import { AuthService } from "../apps/server/src/auth.js";
import { applyFavouritesOp, EMPTY_FAVOURITES, favouriteKey } from "../apps/web/src/media/lists.js";

const ID = "dev.tantalar.plugin.serving";
const CAP = "dev.tantalar.capability.serving";
const dir = mkdtempSync(join(tmpdir(), "tantalar-watched-"));
const stateFile = join(dir, "state.json");
const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
const container = new ServiceContainer();
const supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
  restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10000, maxRestartsInWindow: 5 },
  healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
const manifest = { id: ID, version: "0.1.0", protocolVersion: 1, provides: [CAP],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"], subscriptions: [], entry: { command: "node plugin.js" } };
const invoke = (operation: string, payload: Record<string, unknown> = {}) => container.resolve(CAP).invoke(operation, payload) as Promise<any>;
const DURATION = 600_000;
const entry = (fileId: string, overrides: Partial<LibraryEntry> = {}) => invoke("register-entry", {
  fileId, itemKey: "movie-a", versionId: fileId, title: "Movie A", kind: "movie", libraryId: "main",
  container: "mp4", videoCodec: "h264", audioCodec: "aac", sizeBytes: 1000, height: 1080, durationMs: DURATION, subtitles: [], ...overrides,
});
const remount = async () => {
  await supervisor.unmount(ID);
  await supervisor.mount(manifest, { stateFile, ffmpegArgs: DEFAULT_HLS_FFMPEG_ARGS });
  for (const userId of ["viewer", "other"]) await invoke("set-viewer", { userId, libraries: ["main"] });
};
type Item = { fileId: string; watched: boolean; watchedAt?: string; unwatchedAt?: string };
const browse = async (userId = "viewer") => await invoke("browse", { userId }) as { items: Item[]; continueWatching: Array<{ fileId: string }> };
const itemOf = async (fileId: string, userId = "viewer") => (await browse(userId)).items.find(item => item.fileId === fileId)!;
const progress = (fileId: string, positionMs: number, extra: Record<string, unknown> = {}) =>
  invoke("set-resume", { userId: "viewer", fileId, positionMs, durationMs: DURATION, ...extra });

let app: Awaited<ReturnType<typeof buildServer>>;
let headers: Record<string, string>;
/** The session user's ID, which the HTTP routes use as the serving viewer. */
let httpViewer = "";
beforeAll(async () => {
  await migrate(db);
  for (const capability of manifest.requires) container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  await supervisor.mount(manifest, { stateFile, ffmpegArgs: DEFAULT_HLS_FFMPEG_ARGS });
  await entry("a-hd");
  await entry("a-uhd", { height: 2160 });
  await entry("b", { itemKey: "movie-b", title: "Movie B" });
  await entry("c", { itemKey: "movie-c", title: "Movie C" });
  await entry("hidden", { itemKey: "movie-hidden", title: "Hidden", libraryId: "private" });
  for (const [fileId, key] of [["s1e1", "S01E01"], ["s1e2", "S01E02"], ["s1e2-alt", "S01E02"]] as const)
    await entry(fileId, { itemKey: `series-show:${key}`, title: "Show", kind: "series", versionId: "default" });
  for (const userId of ["viewer", "other"]) await invoke("set-viewer", { userId, libraries: ["main"] });
  const auth = new AuthService(db);
  httpViewer = await auth.createUser("viewer", "password-viewer-1", "viewer");
  app = await buildServer({ auth, db, bus: new EventBus(db), supervisor, container, ready: () => true,
    serving: provider => ({ invoke: provider, resolvePath: () => null, mediaRoots: [], resolveLibraryAccess: async () => ["main"] }) });
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "viewer", password: "password-viewer-1" } });
  headers = { cookie: login.cookies.map(c => `${c.name}=${c.value}`).join("; "), "x-csrf-token": login.json().csrfToken };
});
afterAll(async () => { await supervisor.stopAll(); await app?.close(); await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

describe("watched state in the serving plugin", () => {
  it("starts unwatched and lists no user IDs in browse items", async () => {
    const items = (await browse()).items;
    expect(items.every(item => item.watched === false && !("watchedAt" in item) && !("unwatchedAt" in item))).toBe(true);
    expect(JSON.stringify(items)).not.toContain("viewer");
  });

  it("marks a movie watched when playback reaches the existing 95 % threshold, for every version", async () => {
    await progress("a-hd", DURATION * 0.94);
    expect(await itemOf("a-hd")).toMatchObject({ watched: false });
    await progress("a-hd", DURATION * 0.95);
    const hd = await itemOf("a-hd"), uhd = await itemOf("a-uhd");
    expect(hd).toMatchObject({ watched: true, watchedAt: expect.any(String) });
    expect(uhd).toMatchObject({ watched: true, watchedAt: hd.watchedAt });
    expect(await itemOf("a-hd", "other")).toMatchObject({ watched: false });
  });

  it("keeps a movie watched during a rewatch, which resumes and shows in Continue watching", async () => {
    await progress("a-uhd", 60_000, { allowRewind: true });
    expect(await itemOf("a-hd")).toMatchObject({ watched: true });
    expect((await browse()).continueWatching.map(row => row.fileId)).toContain("a-uhd");
    expect(await invoke("resume-point", { userId: "viewer", fileId: "a-hd" })).toMatchObject({ resumePoint: { positionMs: 60_000 } });
  });

  it("manual Mark watched removes partial progress, and a later play saves new progress and keeps watched", async () => {
    await progress("b", 200_000);
    expect((await browse()).continueWatching.map(row => row.fileId)).toContain("b");
    expect(await invoke("set-watched", { userId: "viewer", fileId: "b", watched: true })).toEqual({ watched: true });
    expect(await itemOf("b")).toMatchObject({ watched: true, watchedAt: expect.any(String) });
    expect((await browse()).continueWatching.map(row => row.fileId)).not.toContain("b");
    expect(await invoke("resume-point", { userId: "viewer", fileId: "b" })).toEqual({ resumePoint: null });
    const marked = await invoke("history", { userId: "viewer", fileId: "b" });
    expect(marked).toMatchObject({ history: [{ fileId: "b", completed: true, lastWatchedAt: (await itemOf("b")).watchedAt }] });
    expect(await progress("b", 30_000)).toMatchObject({ accepted: true });
    expect(await itemOf("b")).toMatchObject({ watched: true });
    expect((await browse()).continueWatching.map(row => row.fileId)).toContain("b");
  });

  it("keeps the original History completion when a viewer removes a partial rewatch", async () => {
    const target = { userId: "viewer", fileId: "history-rewatch" };
    await entry(target.fileId, { itemKey: "movie-history-rewatch" });
    await progress(target.fileId, DURATION);
    const watchedAt = (await itemOf(target.fileId)).watchedAt;
    await progress(target.fileId, 20_000, { allowRewind: true });
    expect(await invoke("history", target)).toMatchObject({ history: [{ completed: false, positionMs: 20_000 }] });
    await progress(target.fileId, 0, { allowRewind: true });
    expect(await invoke("resume-point", target)).toMatchObject({ resumePoint: { positionMs: 0 } });
    expect(await invoke("history", target)).toMatchObject({ history: [{ completed: true, lastWatchedAt: watchedAt }] });
    const all = await invoke("history", { userId: target.userId });
    expect(all.history).toContainEqual(expect.objectContaining({ fileId: target.fileId, completed: true, lastWatchedAt: watchedAt }));
  });

  it("manual unwatch keeps the last completion time, records the unwatch and restarts a finished title", async () => {
    await progress("c", DURATION);
    const watchedAt = (await itemOf("c")).watchedAt;
    expect(await invoke("set-watched", { userId: "viewer", fileId: "c", watched: false })).toEqual({ watched: false });
    expect(await itemOf("c")).toMatchObject({ watched: false, watchedAt, unwatchedAt: expect.any(String) });
    expect(await invoke("resume-point", { userId: "viewer", fileId: "c" })).toEqual({ resumePoint: null });
    // A new completion overrides the manual unwatch.
    await progress("c", DURATION);
    const again = await itemOf("c");
    expect(again.watched).toBe(true);
    expect(again.unwatchedAt).toBeUndefined();
  });

  it("an unwatch during a rewatch keeps the unfinished position", async () => {
    await invoke("set-watched", { userId: "viewer", fileId: "a-hd", watched: false });
    expect(await itemOf("a-uhd")).toMatchObject({ watched: false });
    expect(await invoke("resume-point", { userId: "viewer", fileId: "a-hd" })).toMatchObject({ resumePoint: { positionMs: 60_000 } });
  });

  it("marks one episode with all of its files and never the whole show", async () => {
    await invoke("set-watched", { userId: "viewer", fileId: "s1e2", watched: true });
    expect(await itemOf("s1e2")).toMatchObject({ watched: true });
    expect(await itemOf("s1e2-alt")).toMatchObject({ watched: true });
    expect(await itemOf("s1e1")).toMatchObject({ watched: false });
    await progress("s1e1", DURATION);
    expect(await itemOf("s1e1")).toMatchObject({ watched: true });
    await invoke("set-watched", { userId: "viewer", fileId: "s1e1", watched: false });
    expect(await itemOf("s1e2")).toMatchObject({ watched: true });
  });

  it("refuses hidden titles, unknown files and invalid values", async () => {
    await expect(invoke("set-watched", { userId: "viewer", fileId: "hidden", watched: true })).rejects.toThrow(/forbidden/);
    await expect(invoke("set-watched", { userId: "viewer", fileId: "missing", watched: true })).rejects.toThrow(/not_found|unknown fileId/);
    await expect(invoke("set-watched", { userId: "viewer", fileId: "b", watched: "yes" })).rejects.toThrow(/boolean/);
    expect((await browse()).items.some(item => item.fileId === "hidden")).toBe(false);
  });

  it("imports the provider date without losing a later resume point or manual unwatch", async () => {
    const target = { userId: "sync-viewer", fileId: "b" };
    await invoke("set-viewer", { userId: target.userId, libraries: ["main"] });
    const importedWatchTime = "2024-09-10T18:00:00.000Z";
    const remote = { ...target, watched: true, importedWatchTime };
    await progress(target.fileId, 60_000, { userId: target.userId });
    await invoke("set-watched", remote);
    expect(await itemOf("b", target.userId)).toMatchObject({ watched: true, watchedAt: importedWatchTime });
    expect(await invoke("resume-point", target)).toMatchObject({ resumePoint: { positionMs: 60_000 } });
    await invoke("set-watched", { ...target, watched: false });
    expect(await invoke("set-watched", remote)).toMatchObject({ watched: false, keptUnwatched: true });
    await expect(invoke("set-watched", { ...remote, importedWatchTime: "invalid" })).rejects.toThrow(/invalid imported watch time/);
  });

  it("restores every viewer's state after a restart", async () => {
    const before = { viewer: await browse(), other: await browse("other") };
    await remount();
    expect((await browse()).items).toEqual(before.viewer.items);
    expect((await browse("other")).items).toEqual(before.other.items);
    expect(await itemOf("c")).toMatchObject({ watched: true });
    expect(await itemOf("a-hd")).toMatchObject({ watched: false, unwatchedAt: expect.any(String) });
  });

  it.each([
    { kind: "movie", itemKey: "movie-legacy-rewatch" },
    { kind: "series", itemKey: "series-legacy-rewatch:S01E01" },
  ] as const)("keeps a legacy watched mark after removing a partial rewatch of $itemKey", async ({ kind, itemKey }) => {
    const userId = "other";
    const fileId = "legacy-rewatch";
    const original = readFileSync(stateFile);
    try {
      await entry(fileId, { kind, itemKey, title: "Legacy rewatch" });
      await invoke("set-resume", { userId, fileId, positionMs: DURATION, durationMs: DURATION });
      await invoke("set-resume", { userId, fileId, positionMs: 200_000, durationMs: DURATION, allowRewind: true });
      // Releases before explicit records saved only progress and history.
      const snapshot = JSON.parse(readFileSync(stateFile, "utf8"));
      writeFileSync(stateFile, JSON.stringify({ ...snapshot, watched: undefined }));
      await remount();
      const legacy = await itemOf(fileId, userId);
      expect(legacy).toMatchObject({ watched: true });
      expect(legacy.watchedAt).toBeUndefined();
      expect((await browse(userId)).continueWatching.map(row => row.fileId)).toContain(fileId);
      // Remove from Continue watching keeps the inferred watched status.
      await invoke("set-resume", { userId, fileId, positionMs: 0, durationMs: DURATION, allowRewind: true });
      expect(await itemOf(fileId, userId)).toMatchObject({ watched: true });
      expect((await browse(userId)).continueWatching.map(row => row.fileId)).not.toContain(fileId);
      await remount();
      expect(await itemOf(fileId, userId)).toMatchObject({ watched: true });
      expect((await itemOf(fileId, userId)).watchedAt).toBeUndefined();
      // An explicit unwatch stays unwatched through the same reset.
      await invoke("set-watched", { userId, fileId, watched: false });
      await invoke("set-resume", { userId, fileId, positionMs: 100_000, durationMs: DURATION, allowRewind: true });
      await invoke("set-resume", { userId, fileId, positionMs: 0, durationMs: DURATION, allowRewind: true });
      expect(await itemOf(fileId, userId)).toMatchObject({ watched: false });
      await remount();
      expect(await itemOf(fileId, userId)).toMatchObject({ watched: false });
    } finally {
      writeFileSync(stateFile, original);
      await remount();
    }
  });

  it.each([0, 10_000])("keeps the mark and the date of a title finished before watched records after a second viewing that starts at %i ms", async (firstSave) => {
    const original = readFileSync(stateFile);
    try {
      for (const fileId of ["legacy-second", "legacy-unwatched"]) await entry(fileId, { kind: "movie", itemKey: `movie-${fileId}`, title: fileId });
      await expect.poll(() => readFileSync(stateFile, "utf8")).toContain("legacy-unwatched");
      const snapshot = JSON.parse(readFileSync(stateFile, "utf8"));
      const finished = { userId: "other", fileId: "legacy-second", positionMs: DURATION, durationMs: DURATION, updatedAt: "2026-01-02T03:04:05.000Z" };
      writeFileSync(stateFile, JSON.stringify({ ...snapshot, resumes: [...snapshot.resumes, finished] }));
      await remount();
      // The first save of the second viewing replaces the finished position. Its later saves fill the history.
      await progress("legacy-second", firstSave, { userId: "other", allowRewind: true });
      expect(await itemOf("legacy-second", "other")).toMatchObject({ watched: true, watchedAt: finished.updatedAt });
      for (let save = 2; save <= 110; save++) await progress("legacy-second", 10_000 + save * 2_000, { userId: "other" });
      expect(await itemOf("legacy-second", "other")).toMatchObject({ watched: true, watchedAt: finished.updatedAt });
      // An explicit unwatch stays.
      await progress("legacy-unwatched", DURATION, { userId: "other" });
      await invoke("set-watched", { userId: "other", fileId: "legacy-unwatched", watched: false });
      await progress("legacy-unwatched", 10_000, { userId: "other", allowRewind: true });
      expect(await itemOf("legacy-unwatched", "other")).toMatchObject({ watched: false });
    } finally {
      writeFileSync(stateFile, original);
      await remount();
    }
  });

  it("reads completed progress saved before watched records as watched", async () => {
    await progress("s1e1", DURATION, { userId: "other" });
    await progress("s1e1", 0, { userId: "other", allowRewind: true });
    const snapshot = JSON.parse(readFileSync(stateFile, "utf8"));
    const legacy = { userId: "other", fileId: "b", positionMs: DURATION, durationMs: DURATION, updatedAt: "2026-01-02T03:04:05.000Z" };
    writeFileSync(stateFile, JSON.stringify({ ...snapshot, watched: undefined, resumes: [...snapshot.resumes, legacy] }));
    await remount();
    expect(await itemOf("b", "other")).toEqual(expect.objectContaining({ watched: true, watchedAt: legacy.updatedAt }));
    expect(await itemOf("s1e1", "other")).toMatchObject({ watched: false });
    // Explicit records written before the restart were dropped with the field.
    expect(await itemOf("c")).toMatchObject({ watched: true });
    expect(await itemOf("s1e2")).toMatchObject({ watched: false });
  });
});

describe("watched route", () => {
  it("changes only the signed-in viewer's state", async () => {
    const response = await app.inject({ method: "POST", url: "/api/v1/library/s1e2/watched", headers, payload: { watched: true } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ watched: true });
    expect(await itemOf("s1e2", httpViewer)).toMatchObject({ watched: true });
    expect(await itemOf("s1e2-alt", httpViewer)).toMatchObject({ watched: true });
    expect(await itemOf("s1e1", httpViewer)).toMatchObject({ watched: false });
    expect(await itemOf("s1e2", "other")).toMatchObject({ watched: false });
  });

  it("rejects invalid bodies, hidden files, other viewers and missing CSRF", async () => {
    const post = (url: string, payload: unknown, extra = headers) => app.inject({ method: "POST", url, headers: extra, payload: payload as Record<string, unknown> });
    expect((await post("/api/v1/library/b/watched", { watched: "true" })).statusCode).toBe(400);
    expect((await post("/api/v1/library/hidden/watched", { watched: true })).statusCode).toBe(403);
    expect((await post("/api/v1/library/b/watched", { watched: true, userId: "other" })).statusCode).toBe(403);
    expect((await post("/api/v1/library/b/watched", { watched: true }, { cookie: headers.cookie! })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/v1/library/b/watched", payload: { watched: true } })).statusCode).toBe(401);
  });

  it("filters Movies by watch status and Series rows by every episode", async () => {
    for (const fileId of ["b", "c"]) await invoke("set-watched", { userId: httpViewer, fileId, watched: true });
    const titles = async (query: string) => (await app.inject({ method: "GET", url: `/api/v1/library?explorer=1&filter_kind=movie&${query}`, headers })).json().items.map((item: Item) => item.fileId);
    expect(await titles("filter_watched=Watched")).toEqual(expect.arrayContaining(["b", "c"]));
    expect(await titles("filter_watched=Watched")).not.toContain("a-hd");
    expect(await titles("filter_watched=unwatched")).toEqual(expect.arrayContaining(["a-hd", "a-uhd"]));
    expect(await titles("search=watched")).toEqual([]);
    const series = async (query = "") => (await app.inject({ method: "GET", url: `/api/v1/library?group=series&${query}`, headers })).json();
    expect((await series()).items[0]).toMatchObject({ episodeCount: 3, watchedCount: 2, watched: false });
    expect((await series("filter_watched=Watched")).items).toEqual([]);
    await app.inject({ method: "POST", url: "/api/v1/library/s1e1/watched", headers, payload: { watched: true } });
    expect((await series("filter_watched=Watched")).items[0]).toMatchObject({ episodeCount: 3, watchedCount: 3, watched: true });
    const episodes = (await app.inject({ method: "GET", url: "/api/v1/library?seriesOf=s1e1", headers })).json().items as Item[];
    expect(episodes.every(item => item.watched)).toBe(true);
  });
});

describe("watched state across library views", () => {
  it("preserves each viewer's marks across identification and a restart", async () => {
    for (const kind of ["movie", "series"] as const) {
      const fileId = "scan-" + kind;
      await entry(fileId, { kind, itemKey: "existing:" + fileId });
      await invoke("set-watched", { userId: "other", fileId, watched: true });
      await progress(fileId, DURATION);
      await invoke("set-watched", { userId: "viewer", fileId, watched: false });
      const before = await itemOf(fileId);
      await entry(fileId, { kind, itemKey: kind === "movie" ? "movie-identified" : "series-identified:S01E01" });
      await remount();
      expect(await itemOf(fileId, "other")).toMatchObject({ watched: true });
      expect(await itemOf(fileId)).toMatchObject({ watched: false, watchedAt: before.watchedAt, unwatchedAt: before.unwatchedAt });
    }
  });

  it("includes state on Home and preserves a rewatch when the same mark arrives twice", async () => {
    const target = { fileId: "b", userId: "viewer" };
    await invoke("set-watched", { ...target, watched: true });
    const home = await invoke("browse", { userId: target.userId, view: "home" });
    expect(home.items.find((item: Item) => item.fileId === "b")).toEqual(await itemOf("b"));
    await progress("b", 120_000);
    await invoke("set-watched", { ...target, watched: true });
    expect(await invoke("resume-point", target)).toMatchObject({ resumePoint: { positionMs: 120_000 } });
  });

  it("preserves media facts when rematching an existing file without a saved probe", async () => {
    const fileId = "legacy-rematch";
    await entry(fileId, { itemKey: "existing:legacy" });
    await invoke("register-scan-entry", {
      fileId, itemKey: "movie-identified", versionId: fileId, title: "Identified", kind: "movie", libraryId: "main",
      container: "mp4", videoCodec: "unknown", audioCodec: "unknown", sizeBytes: 0, audioTracks: [], subtitles: [],
    });
    await invoke("flush-scan");
    await remount();
    const snapshot = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(snapshot.entries.find((row: LibraryEntry) => row.fileId === fileId)).toMatchObject({ itemKey: "movie-identified", durationMs: DURATION, height: 1080,
      videoCodec: "h264", audioCodec: "aac", sizeBytes: 1000 });
  });

  it("recovers marks if the catalogue committed identification before serving saved it", async () => {
    const fileId = "recovered";
    await entry(fileId, { itemKey: "existing:recovered" });
    await invoke("set-watched", { userId: "viewer", fileId, watched: true });
    const before = await itemOf(fileId);
    await remount();
    const identified = { fileId, itemKey: "movie-recovered", title: "Recovered", kind: "movie", libraryId: "main" };
    await invoke("restore-entries", { reset: true, entries: [identified] });
    await invoke("restore-entries", { final: true, entries: [] });
    await remount();
    expect(await itemOf(fileId)).toMatchObject({ watched: true, watchedAt: before.watchedAt });
    expect(await itemOf(fileId, "other")).toMatchObject({ watched: false });
  });
});

describe("a favourite show without a match", () => {
  it("stays a favourite on the Series page and on Home when the next episode plays", async () => {
    const now = "2026-12-25T00:00:00.000Z";
    await db.insertInto("libraries").values({ id: "main", name: "TV", rootPath: "/media", kind: "series", enabled: 1, createdAt: now, updatedAt: now }).execute();
    for (const n of [1, 2, 3]) {
      const fileId = `lagoon-${n}`, itemKey = `existing:${n}`;
      await entry(fileId, { itemKey, title: "Lagoon", kind: "series", versionId: "default" });
      await db.insertInto("media_catalog").values({ fileId, libraryId: "main", itemKey, versionId: "default", path: `/media/Lagoon/Lagoon S01E0${n}.mkv`,
        quality: "unknown", method: "existing", sourceHash: fileId, importedAt: now, updatedAt: now }).execute();
    }
    const watch = (fileId: string) => invoke("set-watched", { userId: httpViewer, fileId, watched: true });
    const card = async (query: string) => (await app.inject({ method: "GET", url: `/api/v1/library?${query}`, headers })).json().items.find((item: { title: string }) => item.title === "Lagoon");
    await watch("lagoon-1");
    const { doc } = applyFavouritesOp(EMPTY_FAVOURITES, { type: "add", item: await card("group=series") });
    expect(doc.items).toMatchObject([{ fileId: "lagoon-2" }]);
    const saved = await app.inject({ method: "PUT", url: `/api/v1/users/${httpViewer}/ui-preferences`, headers, payload: { preferences: { mediaFavourites: doc } } });
    expect(saved.statusCode).toBe(200);
    await watch("lagoon-2");
    for (const query of ["group=series", "view=discover"]) {
      const next = await card(query);
      expect(next.fileId).toBe("lagoon-3");
      // The heart finds the saved show, so it can remove it.
      expect(applyFavouritesOp(doc, { type: "remove", key: favouriteKey(next), fileId: next.fileId, savedAs: next.savedAs }).doc.items).toEqual([]);
    }
    // Continue watching and the large picture of Home show one episode.
    await invoke("set-resume", { userId: httpViewer, fileId: "lagoon-3", positionMs: 60_000, durationMs: 600_000 });
    const home = (await app.inject({ method: "GET", url: "/api/v1/library?view=home", headers })).json();
    expect(home.continueWatching).toMatchObject([{ fileId: "lagoon-3" }]);
    const episode = home.items.find((item: { fileId: string }) => item.fileId === "lagoon-3");
    expect(applyFavouritesOp(doc, { type: "remove", key: favouriteKey(episode), fileId: episode.fileId, savedAs: episode.savedAs }).doc.items).toEqual([]);
  });
});
