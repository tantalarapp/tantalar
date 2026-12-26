/**
 * Background library scans: POST /libraries/:id/scan, GET /libraries/scans,
 * scan on create, dedup, live progress, conflicts and errors. The scan is a
 * run of the scheduler job that registerLibraryJobs declares.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { migrate, openDatabase, LibraryRepository, MediaCatalogRepository, PluginDocumentStore, type Db } from "@tantalar/db";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import { LibraryScans, type LibraryScanStatus } from "../apps/server/src/library-scans.js";
import { registerLibraryJobs } from "../apps/server/src/runtime-jobs.js";

let db: Kysely<Db>;
let scheduler: Scheduler;
let stopJobs: () => Promise<void>;
let app: Awaited<ReturnType<typeof buildServer>>;
let address = "";
let dir = "";
let admin = { cookie: "", csrf: "" };
let viewer = { cookie: "", csrf: "" };

/** While set, each catalog upsert waits for this gate: it holds a scan open. */
let gate: Promise<void> | null = null;
let openGate: () => void = () => {};
function closeGate() { gate = new Promise((resolve) => { openGate = resolve; }); }

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-library-scans-")));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  const auth = new AuthService(db);
  const bus = new EventBus(db);
  const container = new ServiceContainer();
  const service = new LibraryService({
    bus, libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db), documents: new PluginDocumentStore(db),
    onCatalogUpsert: async () => { if (gate) await gate; },
  });
  scheduler = new Scheduler(db, 60_000, bus);
  stopJobs = await registerLibraryJobs(scheduler, service, container, bus, db);
  app = await buildServer({
    auth, db, bus, container, supervisor: { list: () => [] } as unknown as Supervisor, ready: () => true,
    library: service, libraryScans: new LibraryScans(scheduler, service),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  address = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  await auth.createUser("admin", "password-admin-1", "admin");
  await auth.createUser("viewer", "password-viewer-1", "viewer");
  admin = await login("admin", "password-admin-1");
  viewer = await login("viewer", "password-viewer-1");
});

afterAll(async () => {
  try {
    openGate();
    await scheduler.drain();
    await stopJobs();
    await app.close();
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

async function login(username: string, password: string) {
  const res = await fetch(`${address}/api/v1/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith("tantalar_session=")) ?? "";
  return { cookie, csrf: ((await res.json()) as { csrfToken: string }).csrfToken };
}

function send(path: string, method: string, body?: unknown, csrf = true): Promise<Response> {
  const headers: Record<string, string> = { cookie: `${admin.cookie}; tantalar_csrf=${admin.csrf}` };
  if (csrf) headers["x-csrf-token"] = admin.csrf;
  if (body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${address}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}

async function scans(): Promise<LibraryScanStatus[]> {
  const res = await fetch(`${address}/api/v1/libraries/scans`, { headers: { cookie: admin.cookie } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { scans: LibraryScanStatus[] }).scans;
}

async function scanOf(libraryId: string) { return (await scans()).find((s) => s.libraryId === libraryId)!; }

async function until(libraryId: string, done: (scan: LibraryScanStatus) => boolean): Promise<LibraryScanStatus> {
  for (let i = 0; i < 200; i++) {
    const scan = await scanOf(libraryId);
    if (done(scan)) return scan;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`scan of ${libraryId} did not reach the expected state`);
}

function makeRoot(name: string, files: string[] = []): string {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  for (const file of files) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "video");
  }
  return root;
}

async function createLibrary(name: string, files: string[], scan?: boolean) {
  const res = await send("/api/v1/libraries", "POST", { name, rootPath: makeRoot(name, files), kind: "movie", ...(scan ? { scan } : {}) });
  expect(res.status).toBe(201);
  return (await res.json()) as { library: { id: string; rootPath: string }; scan?: LibraryScanStatus };
}

describe("background library scans", () => {
  it("uses weekly scans for new and default libraries and preserves custom and disabled schedules", async () => {
    const scan = async (name: string) => {
      const { library } = await createLibrary(name, []);
      return `core.library.${library.id}::scan`;
    };
    const read = (key: string) => db.selectFrom("scheduler_jobs").selectAll().where("jobKey", "=", key).executeTakeFirstOrThrow();
    const unchanged = await scan("Default");
    const custom = await scan("Custom");
    const disabled = await scan("Disabled");
    const disabledCustom = await scan("Disabled custom");
    const hour = 3_600_000;
    const lastRunAt = new Date(Date.now() - hour).toISOString();
    await db.updateTable("scheduler_jobs").set({
      schedule: "every 12h", defaultSchedule: "every 12h", lastRunAt, nextRunAt: new Date(Date.now() + 11 * hour).toISOString(),
    }).where("jobKey", "in", [unchanged, custom, disabled, disabledCustom]).execute();
    const saved = await scheduler.updateJob(custom, { schedule: "daily 04:15" });
    await scheduler.updateJob(disabled, { enabled: false });
    await scheduler.updateJob(disabledCustom, { enabled: false, schedule: "daily 06:30" });
    // Creating another library also registers all existing jobs, as at boot.
    const before = Date.now();
    const fresh = await scan("Fresh");
    const after = Date.now();
    for (const key of [fresh, unchanged]) {
      const job = await read(key);
      expect(job).toMatchObject({ schedule: "every 168h", defaultSchedule: "every 168h", enabled: 1, lastRunAt: key === fresh ? null : lastRunAt });
      expect(Date.parse(job.nextRunAt!)).toBeGreaterThanOrEqual(before + 168 * hour);
      expect(Date.parse(job.nextRunAt!)).toBeLessThanOrEqual(after + 168 * hour);
    }
    expect(await read(custom)).toMatchObject({ schedule: "daily 04:15", defaultSchedule: "every 168h", nextRunAt: saved.nextRunAt });
    expect(await read(disabled)).toMatchObject({ enabled: 0, nextRunAt: null, defaultSchedule: "every 168h" });
    expect(await read(disabledCustom)).toMatchObject({ enabled: 0, schedule: "daily 06:30", nextRunAt: null, defaultSchedule: "every 168h", lastRunAt });
    expect(await scheduler.updateJob(custom, { restoreDefault: true })).toMatchObject({ schedule: "every 168h" });
  });

  it("starts a scan when a library is created with scan: true and returns before it ends", async () => {
    closeGate();
    const created = await createLibrary("onboarding", ["A (2001)/a.mkv", "B (2002)/b.mp4", "notes.txt"], true);
    expect(created.scan).toMatchObject({ libraryId: created.library.id, state: "running", trigger: "manual" });
    const live = await until(created.library.id, (s) => s.progress?.phase === "cataloguing");
    // The first file waits in its catalog hook, so no file is fully checked yet.
    expect(live.progress).toEqual({ phase: "cataloguing", found: 2, checked: 0, total: 2 });
    openGate(); gate = null;
    const done = await until(created.library.id, (s) => s.state !== "running");
    expect(done).toMatchObject({ state: "succeeded", progress: null, error: null });
    expect(done.counts).toEqual({ checked: 2, discovered: 2, existing: 0, missingRemoved: 0, skipped: 1 });
    expect(done.finishedAt).not.toBeNull();
  });

  it("keeps the create contract without scan: true", async () => {
    const created = await createLibrary("no-scan", ["c.mkv"]);
    expect(created.scan).toBeUndefined();
    expect(await scanOf(created.library.id)).toMatchObject({ state: "idle", runId: null, counts: null, progress: null });
  });

  it("deduplicates a second start and refuses unsafe changes while the scan runs", async () => {
    const { library } = await createLibrary("busy", ["d.mkv", "e.mkv"]);
    closeGate();
    const first = await send(`/api/v1/libraries/${library.id}/scan`, "POST");
    expect(first.status).toBe(202);
    const started = (await first.json()) as { scan: LibraryScanStatus; started: boolean };
    expect(started).toMatchObject({ started: true, scan: { state: "running" } });

    const second = (await (await send(`/api/v1/libraries/${library.id}/scan`, "POST")).json()) as { scan: LibraryScanStatus; started: boolean };
    expect(second.started).toBe(false);
    expect(second.scan.runId).toBe(started.scan.runId);
    await until(library.id, (s) => s.progress !== null);

    // Other libraries stay usable.
    const other = await createLibrary("other", ["f.mkv"]);
    expect((await send(`/api/v1/libraries/${other.library.id}/scan`, "POST")).status).toBe(202);

    for (const [path, method, body] of [
      [`/api/v1/libraries/${library.id}`, "DELETE", undefined],
      [`/api/v1/libraries/${library.id}`, "PATCH", { rootPath: makeRoot("busy-new") }],
      [`/api/v1/libraries/${library.id}`, "PATCH", { kind: "series" }],
      [`/api/v1/libraries/${library.id}/media/delete`, "POST", { confirmDelete: true }],
    ] as const) {
      const res = await send(path, method, body);
      expect(res.status, `${method} ${path}`).toBe(409);
      expect(await res.json()).toMatchObject({ code: "scan_running" });
    }
    expect((await send(`/api/v1/libraries/${library.id}`, "PATCH", { name: "Busy renamed" })).status).toBe(200);
    expect((await send(`/api/v1/libraries/${library.id}/enabled`, "PUT", { enabled: true })).status).toBe(200);

    openGate(); gate = null;
    expect((await until(library.id, (s) => s.state !== "running")).state).toBe("succeeded");
    await until(other.library.id, (s) => s.state !== "running");
    expect((await send(`/api/v1/libraries/${library.id}`, "DELETE")).status).toBe(200);
    expect((await scans()).some((s) => s.libraryId === library.id)).toBe(false);
  });

  it("reports a failed scan with its error, and a skipped scan of a disabled library", async () => {
    const { library } = await createLibrary("vanishes", ["g.mkv"]);
    rmSync(library.rootPath, { recursive: true, force: true });
    expect((await send(`/api/v1/libraries/${library.id}/scan`, "POST")).status).toBe(202);
    const failed = await until(library.id, (s) => s.state !== "running");
    expect(failed.state).toBe("failed");
    expect(failed.error).toMatch(/does not exist/);

    const disabled = await createLibrary("disabled", ["h.mkv"]);
    await send(`/api/v1/libraries/${disabled.library.id}/enabled`, "PUT", { enabled: false });
    await send(`/api/v1/libraries/${disabled.library.id}/scan`, "POST");
    expect(await until(disabled.library.id, (s) => s.state !== "running")).toMatchObject({ state: "skipped", outcome: "Library is disabled." });
  });

  it("says why a scan kept the records of missing files, and what to do", async () => {
    const { library } = await createLibrary("absent", Array.from({ length: 6 }, (_, n) => `Film ${n}/Film ${n}.mkv`), true);
    await until(library.id, (s) => s.state === "succeeded");
    for (let n = 0; n < 6; n++) rmSync(join(library.rootPath, `Film ${n}`), { recursive: true });
    writeFileSync(join(library.rootPath, "stray.mkv"), "video");
    expect((await send(`/api/v1/libraries/${library.id}/scan`, "POST")).status).toBe(202);
    const kept = await until(library.id, (s) => s.state !== "running");
    expect(kept).toMatchObject({ state: "partial", counts: { discovered: 1, missingRemoved: 0 },
      outcome: expect.stringMatching(/^6 titles lost .*disk can be absent.*Connect the disk and scan again.*"Remove missing titles".*$/) });
    // The list of open issues shows the text one time.
    expect((await scheduler.attention()).issues.filter((issue) => issue.runId === kept.runId)).toMatchObject([{ detail: kept.outcome, reasons: [] }]);
  });

  describe("remove missing titles", () => {
    /** A scanned library of 8 matched films that lost 7 of them. */
    const lost = async (name: string) => {
      const { library } = await createLibrary(name, Array.from({ length: 8 }, (_, n) => `Film ${n}/Film ${n}.mkv`), true);
      await until(library.id, (s) => s.state === "succeeded");
      for (let n = 0; n < 8; n++) await db.updateTable("media_catalog").set({ itemKey: `movie-${name}-${n}` }).where("path", "=", join(library.rootPath, `Film ${n}/Film ${n}.mkv`)).execute();
      for (let n = 0; n < 7; n++) rmSync(join(library.rootPath, `Film ${n}`), { recursive: true });
      return library;
    };
    const rows = async (id: string) => (await db.selectFrom("media_catalog").select("fileId").where("libraryId", "=", id).execute()).length;
    const run = async (id: string, body?: unknown) => {
      const response = await send(`/api/v1/libraries/${id}/scan`, "POST", body);
      expect(response.status).toBe(202);
      const { scan } = await response.json() as { scan: LibraryScanStatus };
      return until(id, (s) => s.runId === scan.runId && s.state !== "running");
    };
    const audited = async (id: string) => (await db.selectFrom("audit_log").selectAll().where("targetId", "=", id).execute())
      .map(({ actorUsername, action, targetType, detail }) => ({ actorUsername, action, targetType, detail: JSON.parse(String(detail)) }));

    it("removes the records only after a person confirms the list of titles", async () => {
      const library = await lost("confirmed");
      // A normal scan keeps the records each time.
      const first = await run(library.id), second = await run(library.id);
      for (const scan of [first, second]) expect(scan).toMatchObject({ state: "partial", counts: { missingRemoved: 0 } });
      expect(second.missing).toEqual(first.missing);
      expect(await audited(library.id)).toEqual([]);
      expect(await run(library.id, { removeMissingTitles: second.missing!.list })).toMatchObject({ state: "succeeded", error: null, counts: { checked: 1, missingRemoved: 7 }, missing: null });
      expect(await rows(library.id)).toBe(1);
      expect(await audited(library.id)).toEqual([{ actorUsername: "admin", action: "library.missing-titles.removed", targetType: "library", detail: { titles: 7 } }]);
      expect(await run(library.id)).toMatchObject({ state: "succeeded", counts: { missingRemoved: 0 }, missing: null });
    });

    it("names the missing titles for the confirmation", async () => {
      const library = await lost("named");
      expect(await run(library.id)).toMatchObject({ missing: { titles: 7, names: ["Film 0", "Film 1", "Film 2", "Film 3", "Film 4"] } });
    });

    it("keeps the records when other titles are missing than the person saw", async () => {
      const library = await lost("other-titles");
      const { missing } = await run(library.id);
      // One disk came back and another one went away, so the number is the same.
      makeRoot("other-titles", ["Film 0/Film 0.mkv"]);
      rmSync(join(library.rootPath, "Film 7"), { recursive: true });
      const later = await run(library.id, { removeMissingTitles: missing!.list });
      expect(later).toMatchObject({ state: "partial", counts: { missingRemoved: 0 }, missing: { titles: 7, names: ["Film 1", "Film 2", "Film 3", "Film 4", "Film 5"] } });
      expect(await rows(library.id)).toBe(8);
      // The page can still show the first list.
      const old = await send(`/api/v1/libraries/${library.id}/scan`, "POST", { removeMissingTitles: missing!.list });
      expect(old.status).toBe(409);
      expect(await old.json()).toEqual({ error: "The list of missing titles changed. Look at the new list." });
      expect(await run(library.id, { removeMissingTitles: later.missing!.list })).toMatchObject({ state: "succeeded", counts: { missingRemoved: 7 }, missing: null });
    });

    it("keeps the records when the folder of the library is empty, and when that run is started again", async () => {
      const library = await lost("unmounted");
      const { missing } = await run(library.id);
      rmSync(join(library.rootPath, "Film 7"), { recursive: true });
      const failed = await run(library.id, { removeMissingTitles: missing!.list });
      expect(failed).toMatchObject({ state: "failed", error: expect.stringContaining("is empty or not available") });
      // A part of the disks is there again. The retry of the run is a normal scan.
      makeRoot("unmounted", ["Film 7/Film 7.mkv"]);
      await scheduler.retryRun(failed.runId!);
      expect(await until(library.id, (s) => s.runId !== failed.runId && s.state !== "running")).toMatchObject({ trigger: "retry", state: "partial", missing: { titles: 7 } });
      expect(await rows(library.id)).toBe(8);
    });

    it("offers the removal for a small library whose files are all gone, until a person confirms it", async () => {
      const { library } = await createLibrary("small", ["Film 0/Film 0.mkv", "Film 1/Film 1.mkv"], true);
      await until(library.id, (s) => s.state === "succeeded");
      for (let n = 0; n < 2; n++) rmSync(join(library.rootPath, `Film ${n}`), { recursive: true });
      makeRoot("small", ["New/New.mkv"]);
      const first = await run(library.id), second = await run(library.id);
      expect(second).toMatchObject({ state: "partial", counts: { missingRemoved: 0 }, missing: { ...first.missing, titles: 2, names: ["Film 0", "Film 1"] } });
      expect(await run(library.id, { removeMissingTitles: second.missing!.list })).toMatchObject({ state: "succeeded", counts: { checked: 1, missingRemoved: 2 }, missing: null });
      expect(await rows(library.id)).toBe(1);
      expect(await run(library.id)).toMatchObject({ state: "succeeded", missing: null });
    });

    it("keeps the rest of a confirmed list when the removal stops halfway", async () => {
      const library = await lost("stopped");
      const { missing } = await run(library.id);
      const remove = MediaCatalogRepository.prototype.delete;
      let calls = 0;
      const spy = vi.spyOn(MediaCatalogRepository.prototype, "delete").mockImplementation(async function (this: MediaCatalogRepository, ...args) {
        if (++calls === 3) throw new Error("The database is not available.");
        return remove.apply(this, args);
      });
      try { expect(await run(library.id, { removeMissingTitles: missing!.list })).toMatchObject({ state: "failed" }); } finally { spy.mockRestore(); }
      const after = await run(library.id);
      expect(after).toMatchObject({ state: "partial", counts: { missingRemoved: 0 }, missing: { titles: 5 } });
      expect(await rows(library.id)).toBe(6);
      expect(await run(library.id, { removeMissingTitles: after.missing!.list })).toMatchObject({ state: "succeeded", counts: { missingRemoved: 5 }, missing: null });
    });

    it("keeps the records when another file of a confirmed title is missing since", async () => {
      const { library } = await createLibrary("other-files", Array.from({ length: 6 }, (_, n) => [1, 2, 3].map((e) => `Show ${n}/Show ${n} - S01E0${e}.mkv`)).flat(), true);
      await until(library.id, (s) => s.state === "succeeded");
      for (let n = 0; n < 6; n++) for (const e of [1, 2, 3]) await db.updateTable("media_catalog").set({ itemKey: `series-other-files-${n}:S01E0${e}` })
        .where("path", "=", join(library.rootPath, `Show ${n}/Show ${n} - S01E0${e}.mkv`)).execute();
      for (let n = 0; n < 6; n++) rmSync(join(library.rootPath, `Show ${n}/Show ${n} - S01E01.mkv`));
      const { missing } = await run(library.id);
      expect(missing).toMatchObject({ titles: 6 });
      rmSync(join(library.rootPath, "Show 0/Show 0 - S01E02.mkv"));
      const later = await run(library.id, { removeMissingTitles: missing!.list });
      expect(later).toMatchObject({ state: "partial", counts: { missingRemoved: 0 }, missing: { titles: 6 } });
      expect(await rows(library.id)).toBe(18);
      expect(await run(library.id, { removeMissingTitles: later.missing!.list })).toMatchObject({ state: "succeeded", counts: { missingRemoved: 7 }, missing: null });
    });

    it("is only for an administrator, and only with a list that a scan found", async () => {
      const library = await lost("guarded-removal");
      const { missing } = await run(library.id);
      expect((await fetch(`${address}/api/v1/libraries/${library.id}/scan`, {
        method: "POST", headers: { cookie: `${viewer.cookie}; tantalar_csrf=${viewer.csrf}`, "x-csrf-token": viewer.csrf, "content-type": "application/json" }, body: JSON.stringify({ removeMissingTitles: missing!.list }),
      })).status).toBe(403);
      for (const removeMissingTitles of [true, 7, "", null]) expect((await send(`/api/v1/libraries/${library.id}/scan`, "POST", { removeMissingTitles })).status).toBe(400);
      expect((await send(`/api/v1/libraries/${library.id}/scan`, "POST", { removeMissingTitles: "another list" })).status).toBe(409);
      expect(await rows(library.id)).toBe(8);
      expect(await audited(library.id)).toEqual([]);
    });
  });

  it("keeps the saved library if dispatch fails", async () => {
    const dispatch = vi.spyOn(scheduler, "dispatch").mockRejectedValueOnce(new Error("dispatch unavailable"));
    try {
      const created = await createLibrary("dispatch-failure", [], true);
      expect(created).toMatchObject({ scanError: expect.stringContaining("could not start its scan") });
      expect(await scanOf(created.library.id)).toMatchObject({ state: "idle" });
    } finally { dispatch.mockRestore(); }
  });

  it("guards the scan routes", async () => {
    const { library } = await createLibrary("guarded", []);
    expect((await fetch(`${address}/api/v1/libraries/scans`)).status).toBe(401);
    expect((await fetch(`${address}/api/v1/libraries/scans`, { headers: { cookie: viewer.cookie } })).status).toBe(403);
    expect((await fetch(`${address}/api/v1/libraries/${library.id}/scan`, {
      method: "POST", headers: { cookie: `${viewer.cookie}; tantalar_csrf=${viewer.csrf}`, "x-csrf-token": viewer.csrf },
    })).status).toBe(403);
    expect((await send(`/api/v1/libraries/${library.id}/scan`, "POST", undefined, false)).status).toBe(403);
    expect((await send("/api/v1/libraries/missing/scan", "POST")).status).toBe(404);
  });
});
