import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginDocumentStore, ReleaseDecisionStore, DownloadJobStore, currentSpaceWait, LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { FileMaintenance } from "../apps/server/src/file-maintenance.js";
import { LibraryService } from "../apps/server/src/library.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { QualitySettings } from "../apps/server/src/quality-settings.js";
import type { Kysely } from "kysely";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { runUpgradeSearch } from "../apps/server/src/acquisition/upgrade-search.js";
import { hasDownloadSyncWork } from "../apps/server/src/download-manager.js";

const wait = (ms: number) => new Promise(done => setTimeout(done, ms));

describe("idle NAS writes", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function database(): Promise<Kysely<Db>> {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-idle-writes-"));
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => db.destroy());
    return db;
  }

  it("skips monitored local episodes before touching the disk or searching for upgrades", async () => {
    const db = await database();
    const container = new ServiceContainer();
    const { id } = await new LibraryRepository(db).create({ name: "TV", kind: "series", rootPath: "/offline/tv" });
    await new MediaCatalogRepository(db).put({ libraryId: id, itemKey: "series-dexter:S09E01", versionId: "default",
      path: "/offline/tv/Dexter.S09E01.mkv", quality: "1080p", method: "existing", sourceHash: "cold-snap" });
    container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => {
      throw new Error("Unexpected upgrade search");
    } });
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async () => ({
      name: "Dexter", monitored: true, destinationLibraryId: id, episodes: [{ episodeKey: "S09E01", local: true }],
    }) });
    const result = await runUpgradeSearch(db, container, new DownloadJobStore(db), new ReleaseDecisionStore(db),
      new EventBus(db), new QualitySettings(db), "local");
    expect(result).toMatchObject({ state: "succeeded", counts: { searched: 0, skipped: 1, failed: 0 }, reasons: [] });
  });

  it("skips upgrade work without automatic indexers and leaves unmatched files outside the cursor", async () => {
    const db = await database();
    const container = new ServiceContainer();
    const { id } = await new LibraryRepository(db).create({ name: "Movies", kind: "movie", rootPath: "/offline/movies" });
    const files = new MediaCatalogRepository(db);
    const add = (key: string) => files.put({ libraryId: id, itemKey: key, versionId: "default",
      path: `/offline/movies/${key}.mkv`, quality: "1080p", method: "existing", sourceHash: key });
    await add("existing:movie");
    const run = () => runUpgradeSearch(db, container, new DownloadJobStore(db), new ReleaseDecisionStore(db),
      new EventBus(db), new QualitySettings(db), "idle");
    const cursor = () => new PluginDocumentStore(db).get("dev.tantalar.core.jobs", "upgrade-cursor");
    expect((await run()).state).toBe("skipped");
    expect(await cursor()).toBeNull();
    let automatic = true;
    container.register({ pluginId: "dev.tantalar.core.configured-indexers", capability: "dev.tantalar.capability.indexer",
      invoke: async () => ({ automatic }) });
    expect((await run()).state).toBe("skipped");
    expect(await cursor()).toBeNull();
    await add("movie-managed");
    automatic = false;
    expect((await run()).state).toBe("skipped");
    expect(await cursor()).toBeNull();
  });

  it("skips a disabled scheduled recycle cleanup without touching an offline mount", async () => {
    const db = await database();
    const settings = new QualitySettings(db);
    await settings.save({ ...await settings.read(), recycleBinDays: 0 });
    const bus = new EventBus(db);
    const libraries = new LibraryRepository(db);
    const library = new LibraryService({ bus, libraries, mediaCatalog: new MediaCatalogRepository(db) });
    const { id } = await libraries.create({ name: "Movies", kind: "movie", rootPath: "/offline/movies" });
    const maintenance = new FileMaintenance(db, library, new ServiceContainer(), undefined, bus);
    await expect(maintenance.run(id, "recycle", "scheduled")).resolves.toMatchObject({
      state: "skipped", outcome: "Recycle-bin cleanup is disabled by the retention policy.",
    });
  });

  it("does not save an unchanged Usenet resume document while idle, and still saves control changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "tantalar-idle-usenet-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    process.env.TANTALAR_SECRET_TEST_USENET_PASSWORD = "fixture-password";
    process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({
      downloadRoots: [root],
      servers: [{ id: "fixture", name: "Fixture", host: "127.0.0.1", port: 9, tls: "implicit", username: "fixture", passwordEnv: "TANTALAR_SECRET_TEST_USENET_PASSWORD", priority: 0, connections: 1 }],
    });
    const { default: plugin } = await import("../plugins/usenet-native/src/plugin.js");
    const client = plugin.handlers["dev.tantalar.capability.download-client"]!;
    const docs = new Map<string, unknown>();
    const puts: string[] = [];
    // Only the add may dispatch. The worker then cannot open a connection to the fixture port.
    let allowDispatch = true;
    const ctx = {
      pluginId: "dev.tantalar.plugin.usenet-native",
      config: {},
      emit: async () => undefined,
      log: () => undefined,
      invoke: async () => ({ allowDispatch, health: allowDispatch ? "up" : "down" }),
      storage: {
        get: async (key: string) => docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null,
        put: async (key: string, doc: unknown) => { puts.push(key); docs.set(key, structuredClone(doc)); },
        delete: async (key: string) => docs.delete(key),
      },
    } as unknown as Parameters<NonNullable<typeof plugin.mount>>[0];

    await plugin.mount!(ctx);
    cleanups.push(() => plugin.unmount!(ctx));
    // Empty queue: the 250 ms worker ran several times and saved nothing.
    await wait(1200);
    expect(puts.filter(key => key === "resume-state")).toEqual([]);

    const nzbPath = join(root, "fixture.nzb");
    writeFileSync(nzbPath, '<nzb><file subject="Fixture.zip"><segments><segment number="1" bytes="10">fixture@fixture.invalid</segment></segments></file></nzb>');
    const added = await client("add", { kind: "nzb", itemKey: "movie-fixture", title: "Fixture", sourceUrl: nzbPath }) as { downloadId: string };
    allowDispatch = false;
    await client("pause", { downloadId: added.downloadId });
    const saved = puts.length;
    expect(saved).toBeGreaterThan(0);
    const stored = docs.get("resume-state") as { jobs: Record<string, { resume?: { paused?: boolean } }> };
    expect(stored.jobs[added.downloadId]?.resume?.paused).toBe(true);

    // A paused job: the worker keeps running and must not rewrite the same state.
    await wait(1200);
    expect(puts.length).toBe(saved);
    expect(docs.get("resume-state")).toEqual(stored);
    await expect(client("status", { downloadId: added.downloadId })).resolves.toMatchObject({ state: "paused" });
  });

  it("skips unchanged queue updates for idle jobs but keeps writes for real changes and active downloads", async () => {
    const db = await database();
    const jobs = new DownloadJobStore(db);
    const { record: job } = await jobs.create({
      itemKey: "movie.fixture", title: "Fixture", source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native", providerJobId: "un-0001", sourceRef: `sha256:${"c".repeat(64)}`,
    });
    const queued = await jobs.updateProgress(job.jobId, { state: "queued", progressPercent: 0, sizeBytes: 100, receivedBytes: 0 });
    await wait(5);
    const repeated = await jobs.updateProgress(job.jobId, { state: "queued", progressPercent: 0, sizeBytes: 100, receivedBytes: 0 });
    expect(repeated.updatedAt).toBe(queued.updatedAt);

    await wait(5);
    const warned = await jobs.updateProgress(job.jobId, { warning: "Download provider status unavailable." });
    expect(warned.updatedAt).not.toBe(queued.updatedAt);
    expect(warned.warnings).toEqual(["Download provider status unavailable."]);
    await wait(5);
    expect((await jobs.updateProgress(job.jobId, { warning: "Download provider status unavailable." })).updatedAt).toBe(warned.updatedAt);

    await wait(5);
    const started = await jobs.updateProgress(job.jobId, { state: "downloading", progressPercent: 10, receivedBytes: 10 });
    expect(started).toMatchObject({ state: "downloading", receivedBytes: 10 });
    await wait(5);
    // Active downloads keep a fresh updatedAt: the queue page derives speed from it.
    const stalled = await jobs.updateProgress(job.jobId, { state: "downloading", progressPercent: 10, receivedBytes: 10 });
    expect(stalled.updatedAt).not.toBe(started.updatedAt);

    await jobs.markFailed(job.jobId, "fixture failure");
    // Leaving the failed state clears the stored reason, so the write is required.
    const requeued = await jobs.updateProgress(job.jobId, { state: "paused", progressPercent: 10, receivedBytes: 10 });
    expect(requeued).toMatchObject({ state: "paused", failureReason: null });
  });

  it("skips idle scheduled runs without writes and still runs manual triggers and new work", async () => {
    const db = await database();
    const scheduler = new Scheduler(db, 1000);
    cleanups.push(async () => { scheduler.stop(); await scheduler.drain(); });
    const jobs = new DownloadJobStore(db);
    let runs = 0;
    const key = await scheduler.declareJob("core", "download-sync", "every 2s", async () => { runs++; }, {
      protected: true, successRetention: 30, idle: async () => !await hasDownloadSyncWork(jobs),
    });
    await db.updateTable("scheduler_jobs").set({ nextRunAt: new Date(Date.now() - 1000).toISOString() }).where("jobKey", "=", key).execute();
    const before = await db.selectFrom("scheduler_jobs").selectAll().where("jobKey", "=", key).executeTakeFirstOrThrow();

    expect(await scheduler.tick()).toBe(0);
    expect(await scheduler.tick()).toBe(0);
    expect(runs).toBe(0);
    expect(await db.selectFrom("scheduler_jobs").selectAll().where("jobKey", "=", key).executeTakeFirstOrThrow()).toEqual(before);
    expect(await db.selectFrom("scheduler_runs").selectAll().execute()).toEqual([]);

    // A manual trigger is not subject to the idle check.
    await scheduler.dispatch(key);
    await scheduler.drain();
    expect(runs).toBe(1);

    // A new job makes the next due tick run.
    await jobs.create({
      itemKey: "movie.fixture", title: "Fixture", source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native", providerJobId: "un-0001", sourceRef: `sha256:${"d".repeat(64)}`,
    });
    await db.updateTable("scheduler_jobs").set({ nextRunAt: new Date(Date.now() - 1000).toISOString() }).where("jobKey", "=", key).execute();
    expect(await scheduler.tick()).toBe(1);
    expect(runs).toBe(2);

    // An idle check that fails does not block the run.
    const failing = await scheduler.declareJob("core", "failing-idle", "every 2s", async () => { runs++; }, { idle: async () => { throw new Error("fixture"); } });
    await db.updateTable("scheduler_jobs").set({ nextRunAt: new Date(Date.now() - 1000).toISOString() }).where("jobKey", "=", failing).execute();
    expect(await scheduler.tick()).toBe(1);
    expect(runs).toBe(3);
  });

  it("counts only jobs that the download sync loop would check", async () => {
    const db = await database();
    const jobs = new DownloadJobStore(db);
    expect(await hasDownloadSyncWork(jobs)).toBe(false);
    const { record: job } = await jobs.create({
      itemKey: "movie.fixture", title: "Fixture", source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native", providerJobId: "un-0001", sourceRef: `sha256:${"e".repeat(64)}`,
    });
    expect(await hasDownloadSyncWork(jobs)).toBe(true);
    await jobs.updateProgress(job.jobId, { state: "completed", progressPercent: 100, warning: "Import failed: fixture" });
    // A failed import waits for an explicit retry. The loop skips it.
    expect(await hasDownloadSyncWork(jobs)).toBe(false);
    await jobs.remove(job.jobId);
    expect(await hasDownloadSyncWork(jobs)).toBe(false);
  });
  it("can leave a failed job out until its slower recheck, but never other work", async () => {
    const db = await database();
    const jobs = new DownloadJobStore(db);
    const add = async (key: string, digit: string) => (await jobs.create({
      itemKey: key, title: "Fixture", source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native", providerJobId: `un-${key}`, sourceRef: `sha256:${digit.repeat(64)}`,
    })).record.jobId;
    const failed = await add("movie.failed", "a");
    await jobs.markFailed(failed, "fixture failure");
    expect(await hasDownloadSyncWork(jobs)).toBe(true);
    expect(await hasDownloadSyncWork(jobs, true)).toBe(false);
    await jobs.retry(failed);
    expect(await hasDownloadSyncWork(jobs, true)).toBe(true);
    await jobs.markFailed(failed, "fixture failure");
    await add("movie.active", "b");
    expect(await hasDownloadSyncWork(jobs, true)).toBe(true);
  });

  it("keeps one current space wait and does not rewrite an unchanged wait", async () => {
    const db = await database();
    const jobs = new DownloadJobStore(db);
    const { record: job } = await jobs.create({
      itemKey: "movie.space", title: "Fixture", source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native", providerJobId: "un-0001", sourceRef: `sha256:${"f".repeat(64)}`,
    });
    const first = "Waiting for free space to download. Needs 88 GB, 65 GB free. Continues automatically.";
    const second = "Waiting for free space to repair. Needs 29 GB, 22 GB free. Continues automatically.";
    const waiting = await jobs.updateProgress(job.jobId, { state: "queued", spaceWait: first, warning: "Other note" });
    expect(currentSpaceWait(waiting)).toBe(first);
    expect((await jobs.updateProgress(job.jobId, { state: "queued", spaceWait: first })).updatedAt).toBe(waiting.updatedAt);
    const repair = await jobs.updateProgress(job.jobId, { state: "queued", spaceWait: second });
    expect(repair.warnings).toEqual(["Other note", second]);
    const cleared = await jobs.updateProgress(job.jobId, { state: "downloading", spaceWait: null });
    expect(cleared.warnings).toEqual(["Other note"]);
    expect(currentSpaceWait(cleared)).toBeUndefined();
  });
});
