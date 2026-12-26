/** what an API key with the offered queue scopes can do. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { DownloadJobStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { buildServer } from "../apps/server/src/http.js";
import { SecretStore } from "../apps/server/src/secret-store.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const CLIENT = "dev.tantalar.plugin.torrent-native";

describe("API keys and the download queue", () => {
  let db: Kysely<Db>, app: Awaited<ReturnType<typeof buildServer>>, admin: Record<string, string>, viewer: Record<string, string>;
  const calls: string[] = [];

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-flows-keys-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    const auth = new AuthService(db);
    const container = new ServiceContainer();
    container.register({ pluginId: CLIENT, capability: "dev.tantalar.capability.download-client", invoke: async operation => { calls.push(operation); return {}; } });
    const deps = { auth, db, bus: new EventBus(db), container, supervisor: { list: () => [], get: () => undefined } as unknown as Supervisor };
    app = await buildServer({ ...deps, ready: () => true, ops: { ...deps, secrets: new SecretStore(join(dir, ".secrets.json")), dataDir: dir } });
    await auth.createUser("admin", "password-admin-1", "admin");
    await auth.createUser("kid", "password-kid-01", "viewer");
    const signIn = async (username: string, password: string) => {
      const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password } });
      return { cookie: login.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "), "x-csrf-token": login.json<{ csrfToken: string }>().csrfToken };
    };
    admin = await signIn("admin", "password-admin-1");
    viewer = await signIn("kid", "password-kid-01");
  });
  afterAll(async () => { try { await app?.close(); await db?.destroy(); } finally { cleanupTempDirectories(); } });

  const create = async (...scopes: string[]) => {
    const res = await app.inject({ method: "POST", url: "/api/v1/api-keys", headers: admin, payload: { name: `dashboard ${scopes}`, scopes, expiresAt: null } });
    expect(res.statusCode, res.body).toBe(200);
    return { authorization: `Bearer ${res.json<{ secret: string }>().secret}` };
  };
  const status = async (method: "GET" | "POST" | "PUT", url: string, headers: Record<string, string>, payload?: object) =>
    (await app.inject({ method, url, headers, ...(payload ? { payload } : {}) })).statusCode;

  it("lets a key with the scope queue.read read the queue, as events.read reads the events", async () => {
    expect(await status("GET", "/api/v1/queue", admin)).toBe(200);
    expect(await status("GET", "/api/v1/events", await create("events.read"))).toBe(200);
    const key = await create("queue.read");
    expect(await status("GET", "/api/v1/queue", key)).toBe(200);
    expect(await status("GET", "/api/v1/queue/active", key)).toBe(200);
  });

  it("lets a key with the scope queue.write change a download, and names the key in the audit log", async () => {
    const job = await new DownloadJobStore(db).create({ itemKey: "movie-1", title: "Film", source: "torrent", providerPluginId: CLIENT, providerJobId: "t1", sourceRef: `sha256:${"a".repeat(64)}` });
    await new DownloadJobStore(db).updateProgress(job.record.jobId, { state: "downloading" });
    const url = `/api/v1/queue/${job.record.jobId}/actions`;
    expect(await status("POST", url, await create("queue.write"), { action: "pause" })).toBe(200);
    expect(calls).toEqual(["pause"]);
    const [entry] = await db.selectFrom("audit_log").selectAll().where("action", "=", "queue.job.pause").execute();
    expect(entry).toMatchObject({ actorUsername: "API key: dashboard queue.write", targetId: job.record.jobId });

    expect(await status("POST", url, await create("queue.read"), { action: "resume" })).toBe(403);
    expect(await status("POST", url, viewer, { action: "resume" })).toBe(403);
    expect(calls).toEqual(["pause"]);
  });

  it("opens no other route for a queue key", async () => {
    const both = await create("queue.read", "queue.write");
    for (const url of ["/api/v1/users", "/api/v1/api-keys", "/api/v1/webhooks", "/api/v1/downloads/settings", "/api/v1/system/configuration"]) {
      expect([401, 403, 404], url).toContain(await status("GET", url, both));
    }
    expect(await status("POST", "/api/v1/queue", both, { kind: "torrent" })).toBe(401);
    expect(await status("GET", "/api/v1/events", both)).toBe(403);
  });

  it("refuses other keys, bad keys and viewers", async () => {
    expect(await status("GET", "/api/v1/queue", await create("events.read"))).toBe(403);
    expect(await status("GET", "/api/v1/queue", await create("queue.write"))).toBe(403);
    expect(await status("GET", "/api/v1/queue", { authorization: "Bearer tantalar_no-such-key" })).toBe(401);
    expect(await status("GET", "/api/v1/queue", {})).toBe(401);
    expect(await status("GET", "/api/v1/queue", viewer)).toBe(403);
    expect(await status("GET", "/api/v1/queue/active", viewer)).toBe(403);
    // A session cookie decides first: a key adds nothing to a viewer session.
    expect(await status("GET", "/api/v1/queue", { ...viewer, ...await create("queue.read") })).toBe(403);
  });
});
