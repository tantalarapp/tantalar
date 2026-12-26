import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import type { StorageCheckResult } from "../apps/server/src/storage-check.js";
import { runStorageCheck } from "../apps/server/src/admin.js";

const dir = mkdtempSync(join(tmpdir(), "tantalar-storage-check-"));
const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
const SECRET_PATH = "/mnt/user/appdata/tantalar/data/tantalar.db";
const STORAGE_BLOCKS_SETUP = "Database storage needs attention. Follow the steps under Database, then check again.";
let auth: AuthService;
let app: Awaited<ReturnType<typeof buildServer>>;
let calls = 0;
let next: () => Promise<unknown> = async () => ok;
const ok: StorageCheckResult = { dialect: "sqlite", status: "ok", freeBytes: 6_650_000_000, issues: [] };
const unsafe: StorageCheckResult = { dialect: "sqlite", status: "error", freeBytes: 6_650_000_000, issues: [{
  code: "unsafe_location",
  message: "The database is on an Unraid user share. SQLite files there can split between disks.",
  remedy: "Stop Tantalar. Map the database folder to a cache-only path. Start Tantalar, then check again.",
}] };

const deps = () => ({ db, auth, bus: new EventBus(db), container: new ServiceContainer(), supervisor: { list: () => [] } as unknown as Supervisor, ready: () => true });
const signIn = async (target: typeof app, username: string, password: string) => {
  const login = await target.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password } });
  return { cookie: login.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "), "x-csrf-token": login.json().csrfToken as string };
};
const setDraft = (draft: object) => db.updateTable("onboarding_state").set({ steps: JSON.stringify(draft) }).where("id", "=", "global").execute();
const readyForReview = () => {
  const pending = { status: "pending" };
  return setDraft({ version: 2, currentStep: "final-health", mediaEnabled: false, acquisitionMode: "none", titleFileId: null, metadataQuery: "", complete: false,
    steps: { administrator: { status: "done" }, appearance: { status: "configured" }, experience: { status: "done" }, libraries: { status: "skipped" },
      acquisition: { status: "skipped" }, metadata: { status: "configured" }, "first-title": pending, playback: pending, "final-health": pending } });
};

beforeAll(async () => {
  await migrate(db);
  auth = new AuthService(db);
  app = await buildServer({ ...deps(), storageCheck: () => { calls++; return next() as Promise<StorageCheckResult>; } });
});
beforeEach(() => { calls = 0; next = async () => ok; });
afterAll(async () => { await app.close(); await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

describe("before the administrator exists", () => {
  it("never runs the check and never gates the first account", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/onboarding" })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/v1/system/storage-check" })).statusCode).toBe(401);
    next = async () => unsafe;
    const created = await app.inject({ method: "POST", url: "/api/v1/bootstrap/admin", payload: { username: "admin", password: "password-admin-1" } });
    expect(created.statusCode).toBe(200);
    expect(calls).toBe(0);
  });
});

describe("explicit administrator check", () => {
  let admin: Record<string, string>;
  beforeAll(async () => {
    await auth.createUser("viewer", "password-viewer-1", "viewer");
    admin = await signIn(app, "admin", "password-admin-1");
  });

  it("refuses viewers and requests without the CSRF token, without running the check", async () => {
    const viewer = await signIn(app, "viewer", "password-viewer-1");
    expect((await app.inject({ method: "POST", url: "/api/v1/system/storage-check", headers: viewer })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/v1/system/storage-check", headers: { cookie: admin.cookie } })).statusCode).toBe(403);
    expect(calls).toBe(0);
  });

  it("returns only the documented fields, and no free space for PostgreSQL", async () => {
    next = async () => ({ ...unsafe, path: SECRET_PATH, error: "EACCES: permission denied", issues: [{ ...unsafe.issues[0], path: SECRET_PATH }] });
    const result = await app.inject({ method: "POST", url: "/api/v1/system/storage-check", headers: admin });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual(unsafe);
    expect(result.body).not.toContain(SECRET_PATH);
    expect(result.body).not.toContain("EACCES");

    next = async () => ({ dialect: "postgres", status: "ok", freeBytes: 123, issues: [] });
    expect((await app.inject({ method: "POST", url: "/api/v1/system/storage-check", headers: admin })).json()).toMatchObject({ dialect: "postgres", freeBytes: null });
    expect(calls).toBe(2);
  });

  it("answers a fixed message when the check fails or returns a malformed result", async () => {
    next = async () => { throw new Error(`ENOSPC at ${SECRET_PATH}`); };
    const failed = await app.inject({ method: "POST", url: "/api/v1/system/storage-check", headers: admin });
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: "The storage check did not finish. Check again.", code: "storage-check-failed" });
    next = async () => ({ dialect: "mysql", status: "ok", issues: [] });
    expect((await app.inject({ method: "POST", url: "/api/v1/system/storage-check", headers: admin })).statusCode).toBe(500);
  });

  it("stops waiting for a check that does not answer", async () => {
    await expect(runStorageCheck(() => new Promise<StorageCheckResult>(() => {}), 20)).rejects.toThrow("timed out");
  });

  it("is not part of the system health read", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/system/health", headers: admin })).statusCode).toBe(200);
    expect(calls).toBe(0);
  });

  it("says when the server has no storage check", async () => {
    const bare = await buildServer(deps());
    try {
      const result = await bare.inject({ method: "POST", url: "/api/v1/system/storage-check", headers: await signIn(bare, "admin", "password-admin-1") });
      expect(result.statusCode).toBe(503);
      expect(result.json().code).toBe("storage-check-unavailable");
    } finally { await bare.close(); }
  });
});

describe("setup Review step", () => {
  let admin: Record<string, string>;
  const finish = () => app.inject({ method: "POST", url: "/api/v1/onboarding/steps/final-health", headers: admin, payload: { action: "complete" } });
  beforeAll(async () => { admin = await signIn(app, "admin", "password-admin-1"); });
  beforeEach(readyForReview);

  it("holds Finish on a storage error and stores no detail from the check", async () => {
    next = async () => ({ ...unsafe, issues: [{ ...unsafe.issues[0], message: `Unsafe ${SECRET_PATH}` }] });
    const result = await finish();
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toBe(STORAGE_BLOCKS_SETUP);
    const state = (await app.inject({ method: "GET", url: "/api/v1/onboarding", headers: admin })).json();
    expect(state.complete).toBe(false);
    expect(JSON.stringify(state)).not.toContain(SECRET_PATH);
    expect(calls).toBe(1);
  });

  it("finishes with a warning, and with a note when the check cannot finish", async () => {
    next = async () => ({ ...ok, status: "warning", issues: [{ code: "low_space", message: "Free space is low.", remedy: "Free some space." }] });
    const warned = (await finish()).json();
    expect(warned.complete).toBe(true);
    expect(warned.steps["final-health"].detail).toContain("Database storage has warnings.");

    await readyForReview();
    next = async () => { throw new Error(SECRET_PATH); };
    const unchecked = (await finish()).json();
    expect(unchecked.complete).toBe(true);
    expect(unchecked.steps["final-health"].detail).toContain("The database storage check did not finish.");
    expect(JSON.stringify(unchecked)).not.toContain(SECRET_PATH);
  });

  it("keeps the message for unfinished earlier steps", async () => {
    await setDraft({ version: 2, currentStep: "final-health", mediaEnabled: false, acquisitionMode: "usenet", titleFileId: null, metadataQuery: "", complete: true,
      steps: { administrator: { status: "done" }, appearance: { status: "configured" }, experience: { status: "done" }, libraries: { status: "skipped" },
        acquisition: { status: "pending" }, metadata: { status: "configured" }, "first-title": { status: "pending" }, playback: { status: "pending" }, "final-health": { status: "done" } } });
    next = async () => unsafe;
    const result = await finish();
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toBe("Finish or skip these steps first: Downloads.");
    expect(calls).toBe(0);
  });
});
