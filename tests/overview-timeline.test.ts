import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { DownloadJobStore, migrate, openDatabase, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { registerJobRoutes } from "../apps/server/src/job-routes.js";
import { EventBus } from "../apps/server/src/events.js";
import { RECENT_LIMIT, recentDownloadStatus, registerOverviewTimelineRoutes } from "../apps/server/src/overview-timeline.js";

const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");
let db: Kysely<Db>, scheduler: Scheduler, root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-overview-timeline-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(root, "timeline.db") });
  await migrate(db);
  scheduler = new Scheduler(db, 1000, new EventBus(db));
});
afterEach(async () => { scheduler.stop(); await scheduler.drain(); await db.destroy(); await rm(root, { recursive: true, force: true }); });

function app() {
  const server = Fastify();
  registerOverviewTimelineRoutes(server, { db, scheduler }, async (req: any, reply: any) => {
    if (req.headers.authorization !== "admin") { reply.code(403).send({ error: "admin only" }); return null; }
    return { userId: "admin" };
  });
  return server;
}

const ref = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;

describe("overview timeline routes", () => {
  it("requires an administrator", async () => {
    const server = app();
    try {
      expect((await server.inject({ url: "/api/v1/overview/upcoming-jobs" })).statusCode).toBe(403);
      expect((await server.inject({ url: "/api/v1/overview/recent-activity" })).statusCode).toBe(403);
    } finally { await server.close(); }
  });

  it("lists the soonest enabled scheduled jobs and leaves out disabled and manual-only jobs", async () => {
    const weekly = await scheduler.declareJob("core", "library.movies::scan", "every 168h", () => undefined, { name: "Library scan", scope: "Movies" });
    const hourly = await scheduler.declareJob("core", "wanted", "every 6h", () => undefined, { name: "Wanted search", scope: "Movies" });
    const disabled = await scheduler.declareJob("core", "cleanup", "every 1h", () => undefined, { name: "Recycle cleanup" });
    await scheduler.declareJob("core", "rename", "every 1h", () => undefined, { name: "Rename files", manualOnly: true });
    await scheduler.updateJob(disabled, { enabled: false });
    const server = app();
    try {
      const body = (await server.inject({ url: "/api/v1/overview/upcoming-jobs", headers: { authorization: "admin" } })).json();
      expect(body.available).toBe(true);
      expect(body.jobs.map((job: { jobKey: string }) => job.jobKey)).toEqual([hourly, weekly]);
      expect(body.jobs[0]).toEqual({ jobKey: hourly, name: "Wanted search", scope: "Movies", nextRunAt: expect.any(String), running: false });
    } finally { await server.close(); }
  });

  it("keeps imports visible beside operator runs and never returns paths or failure text", async () => {
    const store = new DownloadJobStore(db);
    const ids: string[] = [];
    for (let i = 0; i < RECENT_LIMIT + 2; i++) {
      const { record } = await store.create({ itemKey: `movie-${i}`, title: `Release.${i}.2026.1080p`, source: "usenet", providerPluginId: "usenet", providerJobId: `un-${i}`, sourceRef: ref(i) });
      ids.push(record.jobId);
    }
    await db.updateTable("download_jobs").set({ state: "completed", removed: 1, progressPercent: 100, importHandoffPath: "/media/Movies/Secret Path/file.mkv", updatedAt: "2099-01-02T00:00:00.000Z" }).where("jobId", "=", ids[0]!).execute();
    await db.updateTable("download_jobs").set({ state: "failed", failureReason: "token=secret /srv/private", updatedAt: "2099-01-01T00:00:00.000Z" }).where("jobId", "=", ids[1]!).execute();
    await db.updateTable("download_jobs").set({ removed: 1, updatedAt: "2099-01-03T00:00:00.000Z" }).where("jobId", "=", ids[2]!).execute();
    // Each list has its own five, so the page can merge them by time.
    const key = await scheduler.declareJob("core", "library.movies::scan", "every 168h", () => ({ outcome: "Scanned" }), { name: "Library scan", scope: "Movies" });
    for (let i = 0; i < RECENT_LIMIT + 2; i++) await scheduler.runNow(key);
    const server = app();
    try {
      const response = await server.inject({ url: "/api/v1/overview/recent-activity", headers: { authorization: "admin" } });
      const body = response.json();
      expect(body.downloads).toHaveLength(RECENT_LIMIT);
      expect(body.downloads[0]).toMatchObject({ id: ids[0], status: "imported", title: "Release.0.2026.1080p", source: "usenet", progressPercent: 100 });
      expect(body.downloads[1]).toMatchObject({ id: ids[1], status: "failed" });
      expect(body.downloads.some((row: { id: string }) => row.id === ids[2])).toBe(false);
      expect(body.runs).toHaveLength(RECENT_LIMIT);
      expect(body.runs[0]).toMatchObject({ name: "Library scan", scope: "Movies", state: "succeeded" });
      expect(response.body).not.toContain("Secret Path");
      expect(response.body).not.toContain("token=secret");
      expect(response.body).not.toContain("un-0");
    } finally { await server.close(); }
  });

  it("orders runs by their finish time, so a long run started earlier still counts", async () => {
    const key = await scheduler.declareJob("core", "backup", "every 24h", () => ({ outcome: "Done" }), { name: "Backup" });
    for (let i = 0; i < RECENT_LIMIT + 1; i++) await scheduler.runNow(key);
    const [first] = await db.selectFrom("scheduler_runs").select("id").orderBy("startedAt").orderBy("id").limit(1).execute();
    await db.updateTable("scheduler_runs").set({ finishedAt: "2099-01-01T00:00:00.000Z" }).where("id", "=", first!.id).execute();
    const server = app();
    try {
      const body = (await server.inject({ url: "/api/v1/overview/recent-activity", headers: { authorization: "admin" } })).json();
      expect(body.runs).toHaveLength(RECENT_LIMIT);
      expect(body.runs[0].id).toBe(first!.id);
    } finally { await server.close(); }
  });

  it("finds one job or one run by its exact ID for a link", async () => {
    const movies = await scheduler.declareJob("core", "library.movies::auto-rename", "every 24h", () => ({ outcome: "Renamed" }), { name: "Automatic rename", scope: "Movies" });
    await scheduler.declareJob("core", "library.movies-2::scan", "every 24h", () => undefined, { name: "Library scan" });
    const runId = await scheduler.runNow(movies);
    await scheduler.runNow(movies);
    const server = Fastify();
    registerJobRoutes(server, scheduler, async () => ({ userId: "admin" }));
    try {
      const jobs = (await server.inject({ url: `/api/v1/jobs?${new URLSearchParams({ jobKey: movies })}` })).json();
      expect(jobs.items.map((job: { jobKey: string }) => job.jobKey)).toEqual([movies]);
      const runs = (await server.inject({ url: `/api/v1/jobs/runs?runId=${runId}` })).json();
      expect(runs.runs.map((run: { id: string }) => run.id)).toEqual([runId]);
      expect(runs.total).toBe(1);
      expect((await server.inject({ url: "/api/v1/jobs/runs?runId=gone" })).json().runs).toEqual([]);
    } finally { await server.close(); }
  });

  it("derives the Downloads status without plugin data", () => {
    expect(recentDownloadStatus({ state: "completed", importHandoffPath: "/x", warnings: "[]" })).toBe("imported");
    expect(recentDownloadStatus({ state: "completed", importHandoffPath: null, warnings: '["Import failed: read-only"]' })).toBe("import_failed");
    expect(recentDownloadStatus({ state: "completed", importHandoffPath: null, warnings: '["Nothing was imported. The files stay in /x"]' })).toBe("not_imported");
    expect(recentDownloadStatus({ state: "completed", importHandoffPath: null, warnings: "not json" })).toBe("awaiting_import");
    expect(recentDownloadStatus({ state: "downloading", importHandoffPath: null, warnings: "[]" })).toBe("downloading");
    expect(recentDownloadStatus({ state: "unexpected", importHandoffPath: null, warnings: "[]" })).toBe("queued");
  });
});
