import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { Kysely } from "kysely";
import { Scheduler, nextRunAt } from "../apps/server/src/scheduler.js";

let db: Kysely<Db>;
let scheduler: Scheduler;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-sched-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  scheduler = new Scheduler(db);
});

afterAll(async () => {
  try {
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

describe("scheduler persistence and idempotency", () => {
  it("parses schedules and rejects unknown ones", async () => {
    expect(nextRunAt("every 5m")!.getTime()).toBeGreaterThan(Date.now());
    expect(nextRunAt("daily 03:00")).toBeTruthy();
    expect(nextRunAt("gibberish")).toBeNull();
    await expect(
      scheduler.declareJob("dev.tantalar.plugin.x", "job", "nonsense", () => undefined),
    ).rejects.toThrow(/unparseable/);
  });

  it("declaring the same jobKey twice does not duplicate (idempotency key)", async () => {
    await scheduler.declareJob("dev.tantalar.plugin.p1", "tick", "every 1h", () => undefined);
    await scheduler.declareJob("dev.tantalar.plugin.p1", "tick", "every 2h", () => undefined);
    const rows = await db
      .selectFrom("scheduler_jobs")
      .selectAll()
      .where("plugin_id", "=", "dev.tantalar.plugin.p1")
      .execute();
    expect(rows.length).toBe(1);
    expect(rows[0]?.schedule).toBe("every 2h");
  });

  it("fires due jobs exactly once per tick and persists last-run state", async () => {
    let fires = 0;
    await scheduler.declareJob("dev.tantalar.plugin.p2", "once", "every 1h", () => {
      fires++;
    });
    // Force due.
    await db
      .updateTable("scheduler_jobs")
      .set({ next_run_at: new Date(Date.now() - 1000).toISOString() } as never)
      .where("job_key", "=", "dev.tantalar.plugin.p2::once")
      .execute();

    await scheduler.tick();
    expect(fires).toBe(1);

    const [row] = await db
      .selectFrom("scheduler_jobs")
      .selectAll()
      .where("job_key", "=", "dev.tantalar.plugin.p2::once")
      .execute();
    expect(row?.lastRunAt).toBeTruthy();
    expect(row?.lockedAt).toBeNull(); // lock released
    expect(new Date(row?.nextRunAt ?? 0).getTime()).toBeGreaterThan(Date.now()); // not immediately re-due

    // A second tick must not double-fire.
    await scheduler.tick();
    expect(fires).toBe(1);
  });

  it("removing a plugin's jobs clears persisted state (unmount rollback)", async () => {
    await scheduler.declareJob("dev.tantalar.plugin.p3", "j", "every 1m", () => undefined);
    await scheduler.removeJobsFor("dev.tantalar.plugin.p3");
    const rows = await db
      .selectFrom("scheduler_jobs")
      .selectAll()
      .where("plugin_id", "=", "dev.tantalar.plugin.p3")
      .execute();
    expect(rows.length).toBe(0);
  });

  it("reports interval failures instead of creating an unhandled rejection", async () => {
    const intervalScheduler = new Scheduler(db, 5);
    const errors: unknown[] = [];
    await intervalScheduler.declareJob("dev.tantalar.plugin.failure", "fails", "every 1h", () => {
      throw new Error("expected scheduler failure");
    });
    await db
      .updateTable("scheduler_jobs")
      .set({ next_run_at: new Date(Date.now() - 1000).toISOString() } as never)
      .where("job_key", "=", "dev.tantalar.plugin.failure::fails")
      .execute();
    intervalScheduler.start((error) => errors.push(error));
    await new Promise((resolve) => setTimeout(resolve, 40));
    intervalScheduler.stop();
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain("expected scheduler failure");
  });

  it("runs a due job once after the job that holds its resource, and runs other jobs meanwhile", async () => {
    const busy = new Scheduler(db, 1000);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const runs: string[] = [];
    const declare = (key: string, resource: string, work: () => Promise<void> | void) =>
      busy.declareJob("test.busy", key, "every 6h", async () => { runs.push(key); await work(); }, { resource });
    const wanted = await declare("wanted-search", "acquisition-search", () => held);
    const upgrade = await declare("upgrade-search", "acquisition-search", () => undefined);
    const other = await declare("other", "other", () => undefined);
    const due = (...keys: string[]) => db.updateTable("scheduler_jobs").set({ nextRunAt: "2020-01-01T00:00:00Z" }).where("jobKey", "in", keys).execute();
    await due(wanted);
    const first = busy.tick();
    while (!runs.length) await new Promise((resolve) => setTimeout(resolve, 5));

    await due(upgrade, other);
    await busy.tick();
    await busy.tick();
    expect(runs).toEqual(["wanted-search", "other"]);
    // "Run now" cannot use the busy resource either, and does not move the scheduled run.
    await busy.runNow(upgrade);

    release();
    await first;
    await busy.tick();
    await busy.tick();
    expect(runs).toEqual(["wanted-search", "other", "upgrade-search"]);
    const { runs: history } = await busy.listRuns(upgrade);
    expect(history.map((run) => [run.trigger, run.state])).toEqual([["scheduled", "succeeded"], ["manual", "blocked"]]);
    const row = await db.selectFrom("scheduler_jobs").select("nextRunAt").where("jobKey", "=", upgrade).executeTakeFirstOrThrow();
    expect(Date.parse(row.nextRunAt!)).toBeGreaterThan(Date.now() + 5 * 3_600_000);
  });

  it("orders runs with identical start timestamps deterministically by creation order", async () => {
    const frozenMs = Date.parse("2027-02-01T12:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(frozenMs);
    try {
      const sameMs = new Scheduler(db, 1000);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let started = false;
      const holder = await sameMs.declareJob("test.equal-ts", "holder", "every 6h", async () => {
        started = true;
        await held;
      }, { resource: "shared-slot" });
      const waiter = await sameMs.declareJob("test.equal-ts", "waiter", "every 6h", () => ({ outcome: "ran after release" }), { resource: "shared-slot" });

      const due = (...keys: string[]) => db.updateTable("scheduler_jobs").set({ nextRunAt: "2020-01-01T00:00:00Z" }).where("jobKey", "in", keys).execute();
      await due(holder);
      const first = sameMs.tick();
      while (!started) await new Promise((resolve) => setTimeout(resolve, 2));

      await due(waiter);
      // Both the blocked manual run and the later scheduled run share the exact same frozen timestamp.
      await sameMs.runNow(waiter);
      release();
      await first;
      await sameMs.tick();

      const { runs: descRuns } = await sameMs.listRuns(waiter);
      expect(descRuns).toHaveLength(2);
      expect(descRuns[0]!.startedAt).toBe(descRuns[1]!.startedAt);
      expect(descRuns.map((run) => [run.trigger, run.state])).toEqual([
        ["scheduled", "succeeded"],
        ["manual", "blocked"],
      ]);
      expect(descRuns[0]!.id > descRuns[1]!.id).toBe(true);

      const jobRow = (await sameMs.listJobs()).find((job) => job.jobKey === waiter);
      expect(jobRow?.latestRun?.state).toBe("succeeded");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("ends a run whose start was saved while the database reported an error, and runs the job again", async () => {
    let breaks = false;
    // The connection ends after the write, so the row is saved and the caller gets an error.
    const flaky = new Proxy(db, { get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key !== "insertInto" || !breaks) return typeof value === "function" ? value.bind(target) : value;
      return (table: "scheduler_runs") => ({ values: (row: never) => ({ execute: async () => {
        await target.insertInto(table).values(row).execute();
        breaks = false;
        throw new Error("Connection terminated unexpectedly");
      } }) });
    } });
    const server = new Scheduler(flaky, 1000);
    let runs = 0;
    const job = await server.declareJob("core.library.films", "scan", "every 6h", () => { runs += 1; });
    await db.updateTable("scheduler_jobs").set({ nextRunAt: "2020-01-01T00:00:00Z" }).where("jobKey", "=", job).execute();
    breaks = true;
    await expect(server.tick()).rejects.toThrow("Connection terminated");
    expect(runs).toBe(0);
    await server.tick();
    await server.tick();
    expect(runs).toBe(1);
    // A run that stays "running" makes the library busy for file work until the next start of the server.
    // Runs of the same millisecond have no fixed order.
    const states = async () => (await server.listRuns(job)).runs.map((run) => run.state).sort();
    expect(await states()).toEqual(["failed", "succeeded"]);
    // "Run now" ends such a run too, and starts.
    breaks = true;
    await expect(server.runNow(job)).rejects.toThrow("Connection terminated");
    await server.runNow(job);
    expect(await states()).toEqual(["failed", "failed", "succeeded", "succeeded"]);
  });
});
