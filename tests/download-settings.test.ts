/**
 * Admin download limits for the native engines.
 * Each engine loads and saves on its own. No coercion, no silent rounding,
 * no overwrite of values that changed after the form loaded them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Kysely } from "kysely";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { buildServer } from "../apps/server/src/http.js";

type Settings = { maxConcurrent: number; minFreeBytes: number; maxJobBytes: number };

let db: Kysely<Db>;
let auth: AuthService;
let app: Awaited<ReturnType<typeof buildServer>>;
let address = "";
const calls: Array<{ engine: string; operation: string; payload: Record<string, unknown> }> = [];
const stored: Record<"usenet" | "torrent", Settings> = {
  usenet: { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 },
  torrent: { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 },
};
/** Bytes per second by provider id. */
const speeds: Record<"usenet" | "torrent", Array<{ id: string; name: string; bytesPerSecond: number }>> = { usenet: [], torrent: [] };
const mode: Record<"usenet" | "torrent", "normal" | "throw" | "garbage" | "round" | "concurrent" | "fail-write"> = { usenet: "normal", torrent: "normal" };
let unregisterTorrent: (() => void) | null = null;
let container: ServiceContainer;

function engine(container: ServiceContainer, name: "usenet" | "torrent") {
  return container.register({
    pluginId: `dev.tantalar.plugin.${name}-native`,
    capability: "dev.tantalar.capability.download-client",
    invoke: async (operation, payload) => {
      calls.push({ engine: name, operation, payload });
      if (mode[name] === "throw") throw new Error("ENOENT /srv/secret/path/config.json token=abc");
      if (mode[name] === "garbage") return { maxConcurrent: "2", minFreeBytes: 0, maxJobBytes: 0 };
      if (operation === "download-settings") return { ...stored[name] };
      if (operation === "set-download-settings") {
        if (mode[name] === "fail-write") throw new Error("EACCES /srv/secret/config.json token=abc");
        const { expected, ...settings } = payload;
        if (mode[name] === "concurrent") stored[name].maxConcurrent = 7;
        if (expected && (expected as Settings).maxConcurrent !== stored[name].maxConcurrent) return { stale: true, current: stored[name] };
        stored[name] = { ...(settings as Settings) };
        if (mode[name] === "round") stored[name] = { ...stored[name], maxJobBytes: Math.floor(stored[name].maxJobBytes / 1000) * 1000 };
        return { ...stored[name] };
      }
      if (operation === "speed-limits") return { providers: speeds[name] };
      if (operation === "set-speed-limit") {
        if (mode[name] === "fail-write") throw new Error("EACCES /srv/secret/config.json token=abc");
        speeds[name] = speeds[name].map((limit) => limit.id === payload.id ? { ...limit, bytesPerSecond: payload.bytesPerSecond as number } : limit);
        return { providers: speeds[name] };
      }
      throw new Error(`unknown operation ${operation}`);
    },
  });
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "tantalar-download-settings-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  auth = new AuthService(db);
  const bus = new EventBus(db);
  container = new ServiceContainer();
  engine(container, "usenet");
  unregisterTorrent = engine(container, "torrent");
  const supervisor = new Supervisor({
    bus,
    container,
    scheduler: new Scheduler(db),
    restartPolicy: { initialBackoffMs: 10, maxBackoffMs: 50, backoffMultiplier: 2, windowMs: 1000, maxRestartsInWindow: 5 },
    resolveEntry: () => ({ command: "true", args: [], env: {} }),
  });
  app = await buildServer({
    auth, db, bus, supervisor, container, ready: () => true,
    ops: { auth, db, bus, supervisor, container, ready: () => true, sqlitePath: join(dir, "test.db"), dataDir: dir },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  address = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  await auth.createUser("admin", "password-admin-1", "admin");
  await auth.createUser("viewer", "password-viewer-1", "viewer");
});

afterAll(async () => {
  try {
    await app.close();
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

beforeEach(() => {
  calls.length = 0;
  mode.usenet = "normal";
  mode.torrent = "normal";
  stored.usenet = { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 };
  stored.torrent = { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 };
  speeds.usenet = [{ id: "main", name: "Main server", bytesPerSecond: 0 }, { id: "backup", name: "Backup", bytesPerSecond: 1_048_576 }];
  speeds.torrent = [{ id: "peers", name: "Torrent peers", bytesPerSecond: 0 }];
});

async function login(username: string, password: string) {
  const res = await fetch(`${address}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith("tantalar_session=")) ?? "";
  const csrf = ((await res.json()) as { csrfToken: string }).csrfToken;
  return (method = "GET", body?: unknown, withCsrf = true): RequestInit => ({
    method,
    headers: {
      "content-type": "application/json",
      cookie: `${cookie}; tantalar_csrf=${csrf}`,
      ...(method !== "GET" && withCsrf ? { "x-csrf-token": csrf } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const put = (engineId: string, body: unknown, init: (method?: string, body?: unknown, withCsrf?: boolean) => RequestInit, withCsrf = true) =>
  fetch(`${address}/api/v1/downloads/settings/${engineId}`, init("PUT", body, withCsrf));

describe("download settings API", () => {
  it("loads each engine with its limits", async () => {
    stored.usenet = { maxConcurrent: 6, minFreeBytes: 5_000_000_000, maxJobBytes: 0 };
    const admin = await login("admin", "password-admin-1");
    const res = await fetch(`${address}/api/v1/downloads/settings`, admin());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json() as { engines: Array<Record<string, unknown>> };
    expect(body.engines).toEqual([
      { engine: "usenet", label: "Usenet", limits: { maxConcurrent: { min: 1, max: 128 } }, status: "ready", settings: stored.usenet },
      { engine: "torrent", label: "Torrents", limits: { maxConcurrent: { min: 1, max: 1000 } }, status: "ready", settings: stored.torrent },
    ]);
    expect(calls.every((call) => call.operation === "download-settings")).toBe(true);
  });

  it("keeps one engine usable when the other fails, without leaking engine text", async () => {
    mode.torrent = "throw";
    const admin = await login("admin", "password-admin-1");
    const body = await (await fetch(`${address}/api/v1/downloads/settings`, admin())).json() as { engines: Array<Record<string, unknown>> };
    expect(body.engines[0]).toMatchObject({ engine: "usenet", status: "ready" });
    expect(body.engines[1]).toEqual({
      engine: "torrent", label: "Torrents", limits: { maxConcurrent: { min: 1, max: 1000 } },
      status: "unavailable", error: "The Torrents engine did not return its settings.",
    });
    expect(JSON.stringify(body)).not.toMatch(/secret|token|ENOENT/);

    mode.torrent = "garbage";
    const garbage = await (await fetch(`${address}/api/v1/downloads/settings`, admin())).json() as { engines: Array<Record<string, unknown>> };
    expect(garbage.engines[1]).toMatchObject({ status: "unavailable", error: "The Torrents engine returned settings that Tantalar cannot read." });

    const save = await put("torrent", { settings: { maxConcurrent: 3, minFreeBytes: 0, maxJobBytes: 0 }, expected: stored.torrent }, admin);
    expect(save.status).toBe(503);
    expect(calls.some((call) => call.operation === "set-download-settings")).toBe(false);
  });

  it("reports an engine that is not installed", async () => {
    unregisterTorrent?.();
    try {
      const admin = await login("admin", "password-admin-1");
      const body = await (await fetch(`${address}/api/v1/downloads/settings`, admin())).json() as { engines: Array<Record<string, unknown>> };
      expect(body.engines[1]).toMatchObject({ status: "unavailable", error: "The Torrents engine is not running." });

      // An app takes the torrents, so its limits count.
      const unregisterApp = container.register({ pluginId: "dev.tantalar.plugin.transmission", capability: "dev.tantalar.capability.download-client", invoke: async () => ({}) });
      try {
        const other = await (await fetch(`${address}/api/v1/downloads/settings`, admin())).json() as { engines: Array<Record<string, unknown>> };
        expect(other.engines[1]).toMatchObject({ status: "unavailable", error: "New downloads go to Transmission. Set their limits there." });
      } finally {
        unregisterApp();
      }
    } finally {
      unregisterTorrent = engine(container, "torrent");
    }
  });

  it("is admin only and needs CSRF for writes", async () => {
    expect((await fetch(`${address}/api/v1/downloads/settings`)).status).toBe(401);
    const viewer = await login("viewer", "password-viewer-1");
    expect((await fetch(`${address}/api/v1/downloads/settings`, viewer())).status).toBe(403);
    const body = { settings: { maxConcurrent: 3, minFreeBytes: 0, maxJobBytes: 0 }, expected: stored.usenet };
    expect((await put("usenet", body, viewer)).status).toBe(403);
    const admin = await login("admin", "password-admin-1");
    expect((await put("usenet", body, admin, false)).status).toBe(403);
    expect(calls.some((call) => call.operation === "set-download-settings")).toBe(false);
  });

  it("refuses a concurrent change made between reading and writing", async () => {
    const admin = await login("admin", "password-admin-1");
    mode.usenet = "concurrent";
    const expected = { ...stored.usenet };
    const res = await put("usenet", { expected, settings: { ...expected, maxConcurrent: 6 } }, admin);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "stale", current: { maxConcurrent: 7 } });
    expect(stored.usenet.maxConcurrent).toBe(7);
  });

  it("saves the exact values and writes an audit entry", async () => {
    const admin = await login("admin", "password-admin-1");
    const next = { maxConcurrent: 128, minFreeBytes: 21_474_836_480, maxJobBytes: Number.MAX_SAFE_INTEGER };
    const res = await put("usenet", { settings: next, expected: { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 } }, admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ engine: "usenet", status: "ready", settings: next, changed: true });
    expect(calls.find((call) => call.operation === "set-download-settings")).toEqual({ engine: "usenet", operation: "set-download-settings", payload: { ...next, expected: { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 } } });
    expect(stored.torrent.maxConcurrent).toBe(2);
    const entry = await db.selectFrom("audit_log").selectAll().where("action", "=", "downloads.settings.updated").orderBy("occurredAt", "desc").executeTakeFirstOrThrow();
    expect(entry.actorUsername).toBe("admin");
    expect(entry.targetId).toBe("dev.tantalar.plugin.usenet-native");
    const detail = typeof entry.detail === "string" ? JSON.parse(entry.detail) : entry.detail;
    expect(detail).toEqual({ engine: "usenet", before: { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 }, after: next });
  });

  it("accepts the torrent range and refuses values the engine would not take", async () => {
    const admin = await login("admin", "password-admin-1");
    const expected = { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 };
    expect((await put("torrent", { settings: { maxConcurrent: 1000, minFreeBytes: 0, maxJobBytes: 0 }, expected }, admin)).status).toBe(200);
    expect(stored.torrent.maxConcurrent).toBe(1000);
    calls.length = 0;
    const bad: unknown[] = [
      { maxConcurrent: 129, minFreeBytes: 0, maxJobBytes: 0 },
      { maxConcurrent: 0, minFreeBytes: 0, maxJobBytes: 0 },
      { maxConcurrent: 2.5, minFreeBytes: 0, maxJobBytes: 0 },
      { maxConcurrent: "4", minFreeBytes: 0, maxJobBytes: 0 },
      { maxConcurrent: 4, minFreeBytes: -1, maxJobBytes: 0 },
      { maxConcurrent: 4, minFreeBytes: 0, maxJobBytes: 1.5 },
      { maxConcurrent: 4, minFreeBytes: 0, maxJobBytes: 2 ** 53 },
      { maxConcurrent: 4, minFreeBytes: 0 },
      { maxConcurrent: 4, minFreeBytes: 0, maxJobBytes: 0, downloadRoots: ["/"] },
    ];
    for (const settings of bad) {
      const res = await put("usenet", { settings, expected }, admin);
      expect(res.status, JSON.stringify(settings)).toBe(400);
    }
    expect((await put("usenet", { settings: expected }, admin)).status).toBe(400);
    expect((await put("usenet", { settings: expected, expected, pluginOperation: "configure" }, admin)).status).toBe(400);
    expect((await put("sabnzbd", { settings: expected, expected }, admin)).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it("refuses a stale form and never overwrites a newer value", async () => {
    stored.usenet = { maxConcurrent: 8, minFreeBytes: 0, maxJobBytes: 0 };
    const admin = await login("admin", "password-admin-1");
    const res = await put("usenet", { settings: { maxConcurrent: 3, minFreeBytes: 0, maxJobBytes: 0 }, expected: { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 0 } }, admin);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "stale", current: { maxConcurrent: 8, minFreeBytes: 0, maxJobBytes: 0 } });
    expect(stored.usenet.maxConcurrent).toBe(8);
    expect(calls.some((call) => call.operation === "set-download-settings")).toBe(false);
  });

  it("does not write when nothing changed", async () => {
    const admin = await login("admin", "password-admin-1");
    const res = await put("usenet", { settings: stored.usenet, expected: stored.usenet }, admin);
    expect(await res.json()).toMatchObject({ changed: false });
    expect(calls.some((call) => call.operation === "set-download-settings")).toBe(false);
  });

  it("reports an engine that stores different values", async () => {
    mode.usenet = "round";
    const admin = await login("admin", "password-admin-1");
    const res = await put("usenet", { settings: { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 1_234_567 }, expected: stored.usenet }, admin);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "mismatch", current: { maxConcurrent: 2, minFreeBytes: 0, maxJobBytes: 1_234_000 } });
  });

  it("hides engine errors on save", async () => {
    mode.usenet = "fail-write";
    const admin = await login("admin", "password-admin-1");
    const res = await put("usenet", { settings: { ...stored.usenet, maxConcurrent: 5 }, expected: stored.usenet }, admin);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "The Usenet engine did not save the settings." });
    expect(text).not.toMatch(/secret|token/);
  });
});

describe("download speed limits API", () => {
  const url = () => `${address}/api/v1/downloads/speed-limits`;
  const save = (engineId: string, body: unknown, init: (method?: string, body?: unknown, withCsrf?: boolean) => RequestInit, withCsrf = true) =>
    fetch(`${url()}/${engineId}`, init("PUT", body, withCsrf));

  it("lists each provider of both engines and leaves out an engine that does not answer", async () => {
    const admin = await login("admin", "password-admin-1");
    const res = await fetch(url(), admin());
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ providers: [
      { engine: "usenet", id: "main", name: "Main server", bytesPerSecond: 0 },
      { engine: "usenet", id: "backup", name: "Backup", bytesPerSecond: 1_048_576 },
      { engine: "torrent", id: "peers", name: "Torrent peers", bytesPerSecond: 0 },
    ] });
    mode.usenet = "throw";
    const text = await (await fetch(url(), admin())).text();
    expect(JSON.parse(text).providers).toHaveLength(1);
    expect(text).not.toMatch(/secret|token/);
    mode.usenet = "garbage";
    expect((await (await fetch(url(), admin())).json() as { providers: unknown[] }).providers).toHaveLength(1);
  });

  it("saves one provider and writes an audit entry", async () => {
    const admin = await login("admin", "password-admin-1");
    const res = await save("usenet", { id: "backup", bytesPerSecond: 20_971_520 }, admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ engine: "usenet", id: "backup", name: "Backup", bytesPerSecond: 20_971_520 });
    expect(speeds.usenet[0]!.bytesPerSecond).toBe(0);
    const entry = await db.selectFrom("audit_log").selectAll().where("action", "=", "downloads.speed_limit.updated").executeTakeFirstOrThrow();
    expect(entry).toMatchObject({ actorUsername: "admin", targetId: "dev.tantalar.plugin.usenet-native" });
    expect(typeof entry.detail === "string" ? JSON.parse(entry.detail) : entry.detail)
      .toEqual({ engine: "usenet", provider: { id: "backup", name: "Backup" }, before: 1_048_576, after: 20_971_520 });
  });

  it("is admin only, needs CSRF, and refuses bad input before the engine sees it", async () => {
    const good = { id: "main", bytesPerSecond: 1_048_576 };
    expect((await fetch(url())).status).toBe(401);
    const viewer = await login("viewer", "password-viewer-1");
    expect((await fetch(url(), viewer())).status).toBe(403);
    expect((await save("usenet", good, viewer)).status).toBe(403);
    const admin = await login("admin", "password-admin-1");
    expect((await save("usenet", good, admin, false)).status).toBe(403);
    for (const bytesPerSecond of [-1, 1, 102_399, 1.5, "1048576", null, 2 ** 53]) {
      expect((await save("usenet", { id: "main", bytesPerSecond }, admin)).status, String(bytesPerSecond)).toBe(400);
    }
    expect((await save("usenet", { ...good, servers: [] }, admin)).status).toBe(400);
    expect((await save("sabnzbd", good, admin)).status).toBe(404);
    expect((await save("usenet", { ...good, id: "removed" }, admin)).status).toBe(404);
    expect(calls.some((call) => call.operation === "set-speed-limit")).toBe(false);
  });

  it("reports a failed save without engine text", async () => {
    const admin = await login("admin", "password-admin-1");
    mode.usenet = "fail-write";
    const res = await save("usenet", { id: "main", bytesPerSecond: 1_048_576 }, admin);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "The Usenet engine did not save the speed limit." });
    mode.usenet = "throw";
    expect((await save("usenet", { id: "main", bytesPerSecond: 1_048_576 }, admin)).status).toBe(503);
  });
});
