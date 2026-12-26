/** A PostgreSQL restart ends each connection. The server must continue and use new connections. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type Kysely } from "kysely";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { createPostgresDatabase } from "./support/postgres-database.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];

describe.skipIf(!pgUrl)("PostgreSQL restart", () => {
  let db: Kysely<Db>;
  let drop: () => Promise<void>;
  beforeEach(async () => { ({ db, drop } = await createPostgresDatabase(pgUrl!, "tantalar_restart")); });
  afterEach(async () => { await drop(); });

  /** End the connections of `db` as a database restart does (57P01). */
  const terminate = async () => {
    const { rows: [current] } = await sql<{ name: string }>`select current_database() as name`.execute(db);
    const root = await openDatabase({ dialect: "postgres", postgresUrl: pgUrl! });
    try {
      const ended = await sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${current!.name}`.execute(root);
      expect(ended.rows.length).toBeGreaterThan(0);
    } finally { await root.destroy(); }
    await new Promise(done => setTimeout(done, 300));
  };

  // An 'error' event without a listener is an uncaught exception, and Node then stops the server.
  const uncaughtDuring = async (work: () => Promise<unknown>) => {
    const listeners = process.listeners("uncaughtException");
    const caught: string[] = [];
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", error => { caught.push(String(error)); });
    try { await work(); } finally {
      process.removeAllListeners("uncaughtException");
      for (const listener of listeners) process.on("uncaughtException", listener);
    }
    return caught;
  };

  it("does not stop the server when idle connections end, and answers the next query", async () => {
    expect(await uncaughtDuring(terminate)).toEqual([]);
    expect((await sql<{ n: number }>`select 1 as n`.execute(db)).rows).toEqual([{ n: 1 }]);
  });

  it("does not stop the server when a connection ends between two steps of a transaction", async () => {
    let failure: unknown;
    expect(await uncaughtDuring(() => db.transaction().execute(async transaction => {
      await sql`select 1`.execute(transaction);
      await terminate();
      await sql`select 1`.execute(transaction);
    }).catch((error: unknown) => { failure = error; }))).toEqual([]);
    expect(failure).toBeDefined();
    expect((await sql<{ n: number }>`select 1 as n`.execute(db)).rows).toEqual([{ n: 1 }]);
  });

  /** A database behind a TCP proxy, so that a test can take it away and bring it back. */
  const behindProxy = async () => {
    const target = new URL(pgUrl!);
    const sockets = new Set<Socket>();
    const server = createServer(client => {
      const upstream = connect(Number(target.port || 5432), target.hostname);
      for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
        sockets.add(from);
        from.on("error", () => undefined).on("close", () => { sockets.delete(from); to.destroy(); });
        from.pipe(to);
      }
    });
    const listen = (port: number) => new Promise<void>(done => { server.listen(port, "127.0.0.1", done); });
    await listen(0);
    const { port } = server.address() as AddressInfo;
    const { rows: [current] } = await sql<{ name: string }>`select current_database() as name`.execute(db);
    const url = new URL(pgUrl!);
    url.hostname = "127.0.0.1"; url.port = String(port); url.pathname = `/${current!.name}`;
    const proxied = await openDatabase({ dialect: "postgres", postgresUrl: url.toString(), onConnectionError: () => undefined });
    const cut = () => new Promise<void>(done => { server.close(() => done()); for (const socket of sockets) socket.destroy(); });
    return { proxied, cut, restore: () => listen(port), close: async () => { await proxied.destroy(); await cut(); } };
  };

  it.each(["the schedule", "Run now"])("runs a job again by %s after the database was away at the end of a run", async start => {
    await migrate(db);
    const { proxied, cut, restore, close } = await behindProxy();
    try {
      const scheduler = new Scheduler(proxied);
      let runs = 0;
      const key = await scheduler.declareJob("core", "download-sync", "every 1h", async () => { if (++runs === 1) await cut(); });
      if (start === "the schedule") await db.updateTable("scheduler_jobs").set({ nextRunAt: "2020-01-01T00:00:00Z" }).where("jobKey", "=", key).execute();
      await (start === "the schedule" ? scheduler.tick() : scheduler.runNow(key)).then(() => { throw new Error("the run was saved"); }, () => undefined);
      const history = () => db.selectFrom("scheduler_runs").select(["state", "error"]).where("jobKey", "=", key).orderBy("startedAt").orderBy("id").execute();
      expect(await history()).toEqual([{ state: "running", error: null }]);

      await restore();
      if (start === "the schedule") { await scheduler.tick(); await scheduler.tick(); }
      else await scheduler.runNow(key);
      expect(runs).toBe(2);
      expect(await history()).toEqual([
        { state: "failed", error: expect.stringContaining("database was not available") }, { state: "succeeded", error: null },
      ]);
      expect((await scheduler.listJobs())[0]!.lockedAt).toBeNull();
    } finally { await close(); }
  });

  it("does not start a job a second time while it runs in this process", async () => {
    await migrate(db);
    const scheduler = new Scheduler(db);
    let finish!: () => void;
    const held = new Promise<void>(done => { finish = done; });
    let runs = 0;
    const key = await scheduler.declareJob("core", "long", "every 1h", async () => { runs++; await held; });
    await scheduler.dispatch(key);
    await db.updateTable("scheduler_jobs").set({ nextRunAt: "2020-01-01T00:00:00Z" }).where("jobKey", "=", key).execute();
    await scheduler.tick();
    await expect(scheduler.runNow(key)).rejects.toThrow("already running");
    expect((await scheduler.listJobs())[0]!.latestRun?.state).toBe("running");
    finish();
    await scheduler.drain();
    expect(runs).toBe(1);
  });
});
