/** The update check, its saved result, its routes and the start of an update. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import type { UpdateHistory, UpdateProgress, UpdateResult, UpdateStatus } from "@tantalar/contracts";
import { DownloadJobStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { buildServer } from "../apps/server/src/http.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { UpdateError, type Release } from "../apps/server/src/update-feed.js";
import type { UpdateInstaller } from "../apps/server/src/update-installer.js";
import { activeWork, Updates, type UpdatesOptions } from "../apps/server/src/updates.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const JOB = "core::update-check";
/** CI sets it. The audit log has another column type in PostgreSQL. */
const pgUrl = process.env["TEST_POSTGRES_URL"];
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keys = { test: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const current = { version: "1.0.0", label: "1.0", channel: "stable" };
const notes = (version: string) => ({ version, label: version, changes: [`Changes of ${version}`] });
const release = (version: string, ...older: string[]): Release => ({
  format: 1, version, label: `Tantalar ${version}`, publishedAt: "2027-01-02T03:04:05Z",
  notes: [version, ...older].map(notes), files: { "a.tar.gz": { size: 1, sha256: "0".repeat(64) } },
});
const signed = (value: Release) => {
  const text = JSON.stringify(value);
  return JSON.stringify({ keyId: "test", signature: sign(null, Buffer.from(text), privateKey).toString("base64"), release: text });
};

class FakeInstaller implements UpdateInstaller {
  reason: string | null = null;
  running: UpdateProgress | null = null;
  result: UpdateResult | null = null;
  started: Release[] = [];
  async blocked() { return this.reason; }
  async start(value: Release) {
    if (this.running) throw new UpdateError("An update is already running.");
    this.started.push(value);
    this.running = { state: "downloading", version: value.version, percent: 0 };
  }
  progress() { return this.running; }
  lastResult() { return this.result; }
}

let db: Kysely<Db>, feed: Server, env: NodeJS.ProcessEnv, answer: { status?: number; body: string }, requests: number;
beforeAll(async () => {
  feed = createServer((_request, response) => { requests++; response.writeHead(answer.status ?? 200).end(answer.body); }).listen(0, "127.0.0.1");
  await once(feed, "listening");
  env = { TANTALAR_DOWNLOAD_URL: `http://127.0.0.1:${(feed.address() as AddressInfo).port}`, TANTALAR_INSTALL: "linux" };
});
beforeEach(async () => {
  requests = 0;
  answer = { body: signed(release("1.1.0")) };
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-updates-")), "t.db") });
  await migrate(db);
});
afterEach(() => db.destroy());
afterAll(() => { feed.close(); cleanupTempDirectories(); });

/** One start of the server on the same database. */
async function start(options: Partial<UpdatesOptions> = {}) {
  const scheduler = new Scheduler(db);
  const updates = new Updates(db, scheduler, { installer: new FakeInstaller(), active: async () => ({ streams: 0, downloads: 0 }), current, keys, env, ...options });
  await updates.register();
  return { scheduler, updates };
}

describe("update check", () => {
  it("knows nothing before the first check, schedules an initial check soon, and checks each day after", async () => {
    const before = Date.now();
    const { updates, scheduler } = await start();
    expect(await updates.status()).toMatchObject({ current, install: "linux", available: null, check: { enabled: true, lastCheckedAt: null, error: null } });
    const job = (await scheduler.listJobs()).find(entry => entry.jobKey === JOB);
    expect(job).toMatchObject({ schedule: "every 24h", enabled: 1 });
    expect(requests).toBe(0);
    // First check runs shortly after startup (about 1 minute), not 24 hours later.
    const firstDueMs = Date.parse(job!.nextRunAt!);
    expect(firstDueMs).toBeGreaterThanOrEqual(before + 50_000);
    expect(firstDueMs).toBeLessThanOrEqual(Date.now() + 90_000);

    // Once the initial check runs, the next scheduled check moves out to 24 hours.
    await db.updateTable("scheduler_jobs").set({ nextRunAt: new Date(Date.now() - 1000).toISOString() }).where("jobKey", "=", JOB).execute();
    await scheduler.tick();
    expect(requests).toBe(1);
    expect((await updates.status()).check.lastCheckedAt).not.toBeNull();
    const afterJob = (await scheduler.listJobs()).find(entry => entry.jobKey === JOB);
    expect(Date.parse(afterJob!.nextRunAt!)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  });

  it("shows a newer release with the notes of each skipped version, newest first", async () => {
    answer = { body: signed(release("1.2.0", "1.0.0", "1.1.0-beta.1", "1.1.0", "0.9.0")) };
    const { updates } = await start();
    expect(await updates.check()).toBeNull();
    const status = await updates.status();
    expect(status.available).toMatchObject({ version: "1.2.0", installBlocked: null, notesUrl: "https://github.com/tantalarapp/tantalar/releases/tag/v1.2.0" });
    expect(status.available!.notes.map(entry => entry.version)).toEqual(["1.2.0", "1.1.0", "1.1.0-beta.1"]);
    expect(Date.parse(status.check.lastCheckedAt!)).toBeGreaterThan(Date.now() - 60_000);
  });

  it.each(["1.0.0", "0.9.0"])("offers nothing when the newest release is %s", async version => {
    answer = { body: signed(release(version)) };
    const { updates } = await start();
    await updates.check();
    expect(await updates.status()).toMatchObject({ available: null, check: { error: null } });
  });

  it("keeps the last good result after a failed check, without a failed job", async () => {
    const { updates, scheduler } = await start();
    await updates.check();
    const { lastCheckedAt } = (await updates.status()).check;
    for (const [bad, reason] of [
      [{ status: 503, body: "" }, "503"], [{ body: "<html>" }, "damaged"],
      [{ body: signed(release("9.9.9")).replace("9.9.9", "9.9.8") }, "does not come from Tantalar"],
    ] as const) {
      answer = bad;
      await scheduler.runNow(JOB);
      expect((await scheduler.listRuns(JOB)).runs[0]).toMatchObject({ state: "skipped", error: null });
      const status = await updates.status();
      expect(status.available?.version).toBe("1.1.0");
      expect(status.check.lastCheckedAt).toBe(lastCheckedAt);
      expect(status.check.error).toContain(reason);
    }
    expect(await scheduler.attention()).toMatchObject({ jobs: { failed: 0, warnings: 0 }, issues: [] });
    answer = { body: signed(release("1.1.0")) };
    await scheduler.runNow(JOB);
    expect((await updates.status()).check.error).toBeNull();
    answer = { status: 503, body: "" };
    await updates.check();
    await updates.setCheckEnabled(false);
    expect(await updates.status()).toMatchObject({ available: { version: "1.1.0" }, check: { enabled: false, error: null } });
  });

  it("explains a home without internet", async () => {
    const { updates } = await start({ env: { TANTALAR_DOWNLOAD_URL: "http://127.0.0.1:9" } });
    expect(await updates.check()).toContain("Check the internet connection");
    expect(await updates.status()).toMatchObject({ available: null, check: { lastCheckedAt: null } });
  });

  it("keeps the setting and the result after a restart, and forgets the release when it is installed", async () => {
    const first = await start();
    await first.updates.check();
    await first.updates.setCheckEnabled(false);
    const again = await start();
    expect(await again.updates.status()).toMatchObject({ available: { version: "1.1.0" }, check: { enabled: false } });
    const updated = await start({ current: { ...current, version: "1.1.0" } });
    expect((await updated.updates.status()).available).toBeNull();
  });

  it("does not run by itself when it is off, but still checks on request", async () => {
    const { updates, scheduler } = await start();
    await updates.setCheckEnabled(false);
    await db.updateTable("scheduler_jobs").set({ nextRunAt: "2020-01-01T00:00:00.000Z" }).where("jobKey", "=", JOB).execute();
    await scheduler.tick();
    expect(requests).toBe(0);
    await updates.check();
    expect((await updates.status()).available?.version).toBe("1.1.0");
  });

  it("sends one request for checks at the same time", async () => {
    const { updates } = await start();
    await Promise.all([updates.check(), updates.check(), updates.install("1.1.0")]);
    expect(requests).toBe(1);
  });

  it("does nothing in a nightly build", async () => {
    await (await start()).updates.check();
    requests = 0;
    const { updates, scheduler } = await start({ current: { version: "1.0.0-nightly.20270101", label: "Nightly", channel: "nightly" } });
    await scheduler.runNow(JOB);
    expect(await updates.status()).toMatchObject({ available: null, check: { enabled: false, lastCheckedAt: null, error: null } });
    await expect(updates.check()).rejects.toThrow("nightly");
    await expect(updates.install("1.1.0")).rejects.toThrow("nightly");
    expect(requests).toBe(0);
  });
});

describe("install", () => {
  it("reads the release again and gives it to the installer", async () => {
    const installer = new FakeInstaller();
    const { updates } = await start({ installer });
    await updates.install("1.1.0");
    expect(installer.started).toEqual([release("1.1.0")]);
    expect((await updates.status()).progress).toEqual({ state: "downloading", version: "1.1.0", percent: 0 });
    await expect(updates.install("1.1.0")).rejects.toThrow("already running");
  });

  it("refuses another version than the page showed, an old one, no internet, and a blocked copy", async () => {
    const installer = new FakeInstaller();
    const { updates } = await start({ installer });
    await updates.check();
    answer = { body: signed(release("1.2.0", "1.1.0")) };
    await expect(updates.install("1.1.0")).rejects.toThrow("newest version is now");
    expect((await updates.status()).available?.version).toBe("1.2.0");
    answer = { body: signed(release("0.9.0")) };
    await expect(updates.install("0.9.0")).rejects.toThrow("not newer");
    answer = { status: 500, body: "" };
    await expect(updates.install("1.2.0")).rejects.toThrow("500");
    installer.reason = "The folder is read-only.";
    await expect(updates.install("1.2.0")).rejects.toThrow("read-only");
    expect(installer.started).toEqual([]);
  });

  it.each(["docker", "source", "mac"])("explains a copy without an installer: %s", async kind => {
    const { updates } = await start({ installer: null, env: { ...env, TANTALAR_INSTALL: kind } });
    await updates.check();
    const status = await updates.status();
    expect(status.install).toBe(kind);
    expect(status.available?.installBlocked).toContain("cannot update itself");
    await expect(updates.install("1.1.0")).rejects.toThrow("cannot update itself");
  });

  it("detects Unraid and Kubernetes containers without claiming a missing host update service", async () => {
    const unraid = await start({ installer: null, env: { ...env, TANTALAR_INSTALL: "docker", HOST_OS: "Unraid" } });
    await unraid.updates.check();
    const unraidStatus = await unraid.updates.status();
    expect(unraidStatus.install).toBe("unraid");
    expect(unraidStatus.available?.installBlocked).toContain("Unraid Docker tab");
    expect(unraidStatus.available?.installBlocked).not.toContain("host update service");

    const k8s = await start({ installer: null, env: { ...env, TANTALAR_INSTALL: "docker", KUBERNETES_SERVICE_HOST: "10.96.0.1" } });
    await k8s.updates.check();
    const k8sStatus = await k8s.updates.status();
    expect(k8sStatus.install).toBe("kubernetes");
    expect(k8sStatus.available?.installBlocked).toContain("Kubernetes");
    expect(k8sStatus.available?.installBlocked).not.toContain("host update service");
  });

  it("shows a failed update until that version arrives in another way", async () => {
    const installer = new FakeInstaller();
    installer.result = { version: "1.1.0", installed: false, error: "The disk is full.", at: "2027-01-02T03:04:05Z" };
    expect((await (await start({ installer })).updates.status()).lastResult).toEqual(installer.result);
    expect((await (await start({ installer, current: { ...current, version: "1.1.0" } })).updates.status()).lastResult).toBeNull();
  });
});

describe("history", () => {
  const as = (version: string) => ({ current: { ...current, version, label: `Tantalar ${version}` } });
  const lines = ({ installs }: UpdateHistory) => installs.map(({ version, from, error }) => [version, from?.version ?? null, error]);

  it("records each version one time, however it was installed, even within the same millisecond", async () => {
    await start(as("1.0.0"));
    await start(as("1.0.0"));
    await start(as("1.1.0"));
    const { updates } = await start(as("1.0.0"));
    const history = await updates.history();
    expect(lines(history)).toEqual([["1.0.0", "1.1.0", null], ["1.1.0", "1.0.0", null], ["1.0.0", null, null]]);
    expect(history.installs[1]).toMatchObject({ label: "Tantalar 1.1.0" });
    expect(Date.parse(history.installs[0]!.at)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("keeps a failed update after the installer forgets it", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const installer = new FakeInstaller();
    const { updates } = await start({ installer });
    installer.result = { version: "1.1.0", installed: false, error: "The disk is full.", at: new Date(Date.now() + 1000).toISOString() };
    // The header asks for the status, also when nobody opens the page.
    await updates.status();
    // The installer still has the result after a person installed that version by hand.
    // Each start uses its timestamp as the history key. Restart after the failed attempt.
    vi.setSystemTime(Date.now() + 2000);
    const byHand = await start({ installer, ...as("1.1.0") });
    installer.result = null;
    const entries = lines(await byHand.updates.history());
    expect(entries).toHaveLength(3);
    expect(entries).toContainEqual(["1.1.0", "1.0.0", "The disk is full."]);
  });

  it.each(["sqlite", "postgres"] as const)("takes the updates from before the history out of the audit log, without the ones that did not install (%s)", async (dialect) => {
    if (dialect === "postgres") {
      if (!pgUrl) return;
      await db.destroy();
      db = await openDatabase({ dialect, postgresUrl: pgUrl });
      await migrate(db);
      for (const table of ["plugin_documents", "audit_log"] as const) await db.deleteFrom(table).execute();
    }
    const started = (from: string, to: string, occurredAt: string) => db.insertInto("audit_log").values({
      id: occurredAt, actorUserId: null, actorUsername: "admin", action: "system.update.started", targetType: "system", targetId: to, detail: JSON.stringify({ from }), occurredAt,
    }).execute();
    await started("0.8.0", "0.9.0", "2026-12-01T00:00:00.000Z");
    await started("0.9.0", "0.9.5", "2026-12-02T00:00:00.000Z");
    await started("0.9.0", "1.0.0", "2026-12-03T00:00:00.000Z");
    const { updates } = await start();
    expect(lines(await updates.history())).toEqual([["1.0.0", "0.9.0", null], ["0.9.0", "0.8.0", null]]);
    expect(lines(await (await start()).updates.history())).toHaveLength(2);
  });

  it("gives the changelog of this version and older ones, with their days and pages", async () => {
    const version = "1.0.0-alpha.20261229.1385";
    answer = { body: signed(release("1.1.0", "0.9.0", version)) };
    const { updates } = await start(as(version));
    expect((await updates.history()).releases).toEqual([]);
    await updates.check();
    expect((await updates.history()).releases).toEqual([
      { version, label: version, changes: [`Changes of ${version}`], day: "2026-12-29", url: `https://github.com/tantalarapp/tantalar/releases/tag/v${version}` },
      { version: "0.9.0", label: "0.9.0", changes: ["Changes of 0.9.0"], day: null, url: "https://github.com/tantalarapp/tantalar/releases/tag/v0.9.0" },
    ]);
  });
});

describe("routes", () => {
  let app: Awaited<ReturnType<typeof buildServer>>, installer: FakeInstaller, admin: Record<string, string>, viewer: Record<string, string>, key: Record<string, string>;
  const url = "/api/v1/system/updates";
  const all = [["GET", url], ["GET", `${url}/history`], ["POST", `${url}/check`], ["PUT", `${url}/settings`, { checkEnabled: false }], ["POST", `${url}/install`, { version: "1.1.0" }]] as const;
  const send = (method: "GET" | "POST" | "PUT", path: string, headers: Record<string, string>, payload?: object) => app.inject({ method, url: path, headers, ...(payload ? { payload } : {}) });

  beforeEach(async () => {
    const auth = new AuthService(db), container = new ServiceContainer(), bus = new EventBus(db);
    container.register({ pluginId: "serving", capability: "dev.tantalar.capability.serving", invoke: async () => ({ sessions: [{ state: "playing" }, { state: "paused" }, { state: "ended" }] }) });
    installer = new FakeInstaller();
    const { updates, scheduler } = await start({ installer, active: () => activeWork(db, container) });
    const deps = { auth, db, bus, container, supervisor: { list: () => [], get: () => undefined } as unknown as Supervisor };
    app = await buildServer({ ...deps, ready: () => true, ops: { ...deps, scheduler, updates, dataDir: tmpdir() } });
    await auth.createUser("admin", "password-admin-1", "admin");
    await auth.createUser("kid", "password-kid-01", "viewer");
    const signIn = async (username: string, password: string) => {
      const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password } });
      return { cookie: login.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "), "x-csrf-token": login.json<{ csrfToken: string }>().csrfToken };
    };
    admin = await signIn("admin", "password-admin-1");
    viewer = await signIn("kid", "password-kid-01");
    key = { authorization: `Bearer ${(await auth.createApiKey("everything", ["events.read", "plugins.read", "plugins.invoke", "queue.read", "queue.write"])).key}` };
  });
  afterEach(() => app.close());

  it("refuses an API key, a viewer, a visitor and a request without the CSRF token", async () => {
    for (const [method, path, body] of all) {
      expect((await send(method, path, key, body)).statusCode, `key ${path}`).toBe(403);
      expect((await send(method, path, viewer, body)).statusCode, `viewer ${path}`).toBe(403);
      expect((await send(method, path, {}, body)).statusCode, `visitor ${path}`).toBe(401);
      if (method !== "GET") expect((await send(method, path, { cookie: admin.cookie! }, body)).statusCode, `csrf ${path}`).toBe(403);
    }
    expect(requests).toBe(0);
    expect(installer.started).toEqual([]);
  });

  it("checks, counts what a restart interrupts, installs, and writes the audit log", async () => {
    const jobs = new DownloadJobStore(db);
    const job = await jobs.create({ itemKey: "movie-1", title: "Film", source: "torrent", providerPluginId: "torrent", providerJobId: "t1", sourceRef: `sha256:${"a".repeat(64)}` });
    await jobs.updateProgress(job.record.jobId, { state: "downloading" });
    expect((await send("POST", `${url}/check`, admin)).json<UpdateStatus>()).toMatchObject({ available: { version: "1.1.0" }, active: { streams: 2, downloads: 1 } });
    expect((await send("PUT", `${url}/settings`, admin, { checkEnabled: false })).json<UpdateStatus>().check.enabled).toBe(false);
    const old = await send("POST", `${url}/install`, admin, { version: "1.0.5" });
    expect([old.statusCode, old.json<{ error: string }>().error]).toEqual([409, expect.stringContaining("newest version is now")]);
    const started = await send("POST", `${url}/install`, admin, { version: "1.1.0" });
    expect([started.statusCode, started.json<UpdateStatus>().progress?.state]).toEqual([202, "downloading"]);
    const audit = await db.selectFrom("audit_log").select(["action", "targetId", "actorUsername"]).where("action", "like", "system.update.%").orderBy("occurredAt").execute();
    expect(audit).toEqual([
      { action: "system.update.settings", targetId: "update-check", actorUsername: "admin" },
      { action: "system.update.started", targetId: "1.1.0", actorUsername: "admin" },
    ]);
  });

  it("answers a failed check with the status, and refuses other settings", async () => {
    answer = { status: 500, body: "" };
    const failed = await send("POST", `${url}/check`, admin);
    expect([failed.statusCode, failed.json<UpdateStatus>().check.error]).toEqual([200, expect.stringContaining("500")]);
    expect((await send("PUT", `${url}/settings`, admin, { checkEnabled: "no" })).statusCode).toBe(400);
    expect((await send("POST", `${url}/install`, admin, {})).statusCode).toBe(400);
  });
});
