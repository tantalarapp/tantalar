import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { Kysely } from "kysely";
import { AuthService } from "../apps/server/src/auth.js";
import {
  MAX_TOKEN_LENGTH,
  parseAuthorizationParams,
  parseJellyfinAuth,
} from "../apps/server/src/jellyfin/auth-header.js";
import { DeviceTokenService, LAST_SEEN_THROTTLE_MS } from "../apps/server/src/jellyfin/device-tokens.js";

describe("Jellyfin auth header parser", () => {
  it("reads Token from Authorization: MediaBrowser (quoted) with client metadata", () => {
    const info = parseJellyfinAuth({
      Authorization:
        'MediaBrowser Client="Jellyfin Android", Device="Pixel 9", DeviceId="abc-123", Version="2.6.1", Token="tok-1"',
    });
    expect(info).toEqual({
      token: "tok-1",
      tokenSource: "authorization",
      client: "Jellyfin Android",
      device: "Pixel 9",
      deviceId: "abc-123",
      version: "2.6.1",
    });
  });

  it("reads unquoted Token from Authorization: Emby", () => {
    const info = parseJellyfinAuth({ authorization: "Emby Client=Infuse, DeviceId=d1, Token=tok-2" });
    expect(info.token).toBe("tok-2");
    expect(info.tokenSource).toBe("authorization");
    expect(info.client).toBe("Infuse");
    expect(info.deviceId).toBe("d1");
  });

  it("reads X-Emby-Authorization", () => {
    const info = parseJellyfinAuth({
      "x-emby-authorization": 'MediaBrowser Client="Swiftfin", DeviceId="ios-9", Token="tok-3"',
    });
    expect(info.token).toBe("tok-3");
    expect(info.tokenSource).toBe("x-emby-authorization");
    expect(info.client).toBe("Swiftfin");
  });

  it("reads X-Emby-Token, X-MediaBrowser-Token and api_key query", () => {
    expect(parseJellyfinAuth({ "X-Emby-Token": "tok-4" })).toMatchObject({ token: "tok-4", tokenSource: "x-emby-token" });
    expect(parseJellyfinAuth({ "X-MediaBrowser-Token": "tok-5" })).toMatchObject({
      token: "tok-5",
      tokenSource: "x-mediabrowser-token",
    });
    expect(parseJellyfinAuth({}, { api_key: "tok-6" })).toMatchObject({ token: "tok-6", tokenSource: "query" });
    expect(parseJellyfinAuth({}, { ApiKey: "tok-7" })).toMatchObject({ token: "tok-7", tokenSource: "query" });
    expect(parseJellyfinAuth({}, { API_KEY: ["tok-8", "x"] })).toMatchObject({ token: "tok-8", tokenSource: "query" });
  });

  it("applies the priority order", () => {
    const all = {
      Authorization: 'MediaBrowser Token="a"',
      "X-Emby-Authorization": 'MediaBrowser Token="b"',
      "X-Emby-Token": "c",
      "X-MediaBrowser-Token": "d",
    };
    expect(parseJellyfinAuth(all, { api_key: "e" }).token).toBe("a");
    const { Authorization: _a, ...noAuth } = all;
    expect(parseJellyfinAuth(noAuth, { api_key: "e" }).token).toBe("b");
    const { "X-Emby-Authorization": _b, ...noEmbyAuth } = noAuth;
    expect(parseJellyfinAuth(noEmbyAuth, { api_key: "e" }).token).toBe("c");
    const { "X-Emby-Token": _c, ...onlyMb } = noEmbyAuth;
    expect(parseJellyfinAuth(onlyMb, { api_key: "e" }).token).toBe("d");
    expect(parseJellyfinAuth({}, { api_key: "e" }).token).toBe("e");
  });

  it("falls through an empty higher-priority token", () => {
    const info = parseJellyfinAuth({ Authorization: 'MediaBrowser Client="x", Token=""', "X-Emby-Token": "real" });
    expect(info.token).toBe("real");
    expect(info.tokenSource).toBe("x-emby-token");
    expect(info.client).toBe("x");
  });

  it("handles escaped quotes, commas and spaces inside quoted values and mixed key case", () => {
    const params = parseAuthorizationParams('client="My \\"Best\\" App, v2", DEVICE="Living Room TV",deviceid=xyz');
    expect(params.get("client")).toBe('My "Best" App, v2');
    expect(params.get("device")).toBe("Living Room TV");
    expect(params.get("deviceid")).toBe("xyz");
    const info = parseJellyfinAuth({ AUTHORIZATION: 'mediabrowser tOkEn="T", cLiEnT="c"' });
    expect(info.token).toBe("T");
    expect(info.client).toBe("c");
  });

  it("handles whitespace-separated unquoted params and spaces around '='", () => {
    expect(parseJellyfinAuth({ Authorization: "MediaBrowser Token=abc Client=x" })).toMatchObject({
      token: "abc",
      client: "x",
    });
    expect(parseJellyfinAuth({ Authorization: "MediaBrowser Client=x Token=abc" })).toMatchObject({
      token: "abc",
      client: "x",
    });
    expect(parseJellyfinAuth({ Authorization: 'MediaBrowser Token = "t", Client = Zuno' })).toMatchObject({
      token: "t",
      client: "Zuno",
    });
  });

  it("ignores non-MediaBrowser Authorization schemes", () => {
    expect(parseJellyfinAuth({ Authorization: "Bearer abc" }).token).toBeNull();
    expect(parseJellyfinAuth({ Authorization: 'MediaBrowserX Token="abc"' }).token).toBeNull();
    expect(parseJellyfinAuth({ Authorization: 'Basic Token="abc"' }).token).toBeNull();
  });

  it("rejects malformed, empty, whitespace, control-char and oversize tokens", () => {
    expect(parseJellyfinAuth({}).token).toBeNull();
    expect(parseJellyfinAuth({ "X-Emby-Token": "" }).token).toBeNull();
    expect(parseJellyfinAuth({ "X-Emby-Token": "   " }).token).toBeNull();
    expect(parseJellyfinAuth({ "X-Emby-Token": "ab\u0000cd" }).token).toBeNull();
    expect(parseJellyfinAuth({ "X-Emby-Token": "a b" }).token).toBeNull();
    expect(parseJellyfinAuth({ "X-Emby-Token": "x".repeat(MAX_TOKEN_LENGTH + 1) }).token).toBeNull();
    expect(parseJellyfinAuth({ "X-Emby-Token": "x".repeat(MAX_TOKEN_LENGTH) }).token).toHaveLength(MAX_TOKEN_LENGTH);
    expect(parseJellyfinAuth({ Authorization: 'MediaBrowser Token="unterminated' }).token).toBeNull();
    expect(parseJellyfinAuth({ Authorization: "MediaBrowser Token" }).token).toBeNull();
    expect(parseJellyfinAuth({ Authorization: "MediaBrowser" }).token).toBeNull();
    expect(parseJellyfinAuth({ Authorization: "MediaBrowser " + "a".repeat(5000) }).token).toBeNull();
    expect(parseJellyfinAuth({}, { api_key: 42 } as never).token).toBeNull();
    expect(parseJellyfinAuth({}, null).token).toBeNull();
  });

  it("sanitizes control characters and bounds metadata length", () => {
    const info = parseJellyfinAuth({
      Authorization: `MediaBrowser Client="a\u0007b\u001b", Device="${"d".repeat(400)}", DeviceId="  "`,
    });
    expect(info.client).toBe("ab");
    expect(info.device).toHaveLength(256);
    expect(info.deviceId).toBeNull();
  });
});

let db: Kysely<Db>;
let auth: AuthService;
let clock = new Date("2026-12-13T10:00:00.000Z");
let devices: DeviceTokenService;

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const login = (username: string, password: string, deviceId = "dev-1") =>
  devices.authenticateByName({
    username,
    password,
    client: "Jellyfin Web",
    deviceName: "Firefox",
    deviceId,
    clientVersion: "10.10.0",
  });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "tantalar-jf-auth-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  auth = new AuthService(db, 3600);
  devices = new DeviceTokenService(db, auth, { now: () => clock });
});

afterAll(async () => {
  try {
    await db.destroy();
  } finally {
    cleanupTempDirectories();
  }
});

describe("DeviceTokenService", () => {
  it("logs in with Argon2id credentials and stores only the token hash", async () => {
    const userId = await auth.createUser("jf-alice", "alice-password-1", "viewer");
    const result = await login("jf-alice", "alice-password-1");
    expect(result).not.toBeNull();
    const { token, record, user } = result!;
    expect(user).toEqual({ userId, username: "jf-alice", role: "viewer" });
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(record).not.toHaveProperty("tokenHash");

    const rows = await db.selectFrom("device_tokens").selectAll().where("userId", "=", userId).execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).toBe(sha256(token));
    expect(JSON.stringify(rows)).not.toContain(token);

    const resolved = await devices.authenticateToken(token);
    expect(resolved?.user).toEqual({ userId, username: "jf-alice", role: "viewer" });
    expect(resolved?.record.id).toBe(record.id);
  });

  it("rejects wrong passwords, unknown users and a missing device id", async () => {
    await auth.createUser("jf-bad", "bad-password-1", "viewer");
    expect(await login("jf-bad", "nope-nope-nope")).toBeNull();
    expect(await login("nobody", "whatever-123")).toBeNull();
    expect(await login("jf-bad", "bad-password-1", "")).toBeNull();
  });

  it("writes audit entries for success and failure without passwords or tokens", async () => {
    await auth.createUser("jf-audit", "audit-password-1", "viewer");
    const ok = await login("jf-audit", "audit-password-1");
    expect(await login("jf-audit", "wrong-password-xyz")).toBeNull();
    const rows = await db
      .selectFrom("audit_log")
      .selectAll()
      .where("action", "like", "jellyfin.auth.%")
      .execute();
    const succeeded = rows.filter((r) => r.action === "jellyfin.auth.succeeded" && r.actorUsername === "jf-audit");
    const failed = rows.filter((r) => r.action === "jellyfin.auth.failed" && r.actorUsername === "jf-audit");
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(succeeded[0]!.targetId).toBe(ok!.record.id);
    const dump = JSON.stringify(await db.selectFrom("audit_log").selectAll().execute());
    expect(dump).not.toContain("audit-password-1");
    expect(dump).not.toContain("wrong-password-xyz");
    expect(dump).not.toContain(ok!.token);
    expect(dump).not.toContain(sha256(ok!.token));
  });

  it("a new login on the same device revokes the earlier token; other devices stay", async () => {
    const userId = await auth.createUser("jf-replace", "replace-password-1", "viewer");
    const first = await login("jf-replace", "replace-password-1", "tv");
    const other = await login("jf-replace", "replace-password-1", "phone");
    const second = await login("jf-replace", "replace-password-1", "tv");
    expect(await devices.authenticateToken(first!.token)).toBeNull();
    expect(await devices.authenticateToken(second!.token)).not.toBeNull();
    expect(await devices.authenticateToken(other!.token)).not.toBeNull();
    const list = await devices.listForUser(userId);
    expect(list).toHaveLength(3);
    expect(list.filter((r) => r.revokedAt === null).map((r) => r.deviceId).sort()).toEqual(["phone", "tv"]);
    for (const r of list) expect(r).not.toHaveProperty("tokenHash");
  });

  it("logout revokes the token", async () => {
    await auth.createUser("jf-logout", "logout-password-1", "viewer");
    const { token } = (await login("jf-logout", "logout-password-1"))!;
    expect(await devices.revokeByToken(token)).toBe(true);
    expect(await devices.authenticateToken(token)).toBeNull();
    expect(await devices.revokeByToken(token)).toBe(false);
  });

  it("revokeById and revokeAllForUser revoke tokens", async () => {
    const userId = await auth.createUser("jf-admin-revoke", "revoke-password-1", "viewer");
    const a = await login("jf-admin-revoke", "revoke-password-1", "a");
    const b = await login("jf-admin-revoke", "revoke-password-1", "b");
    const c = await login("jf-admin-revoke", "revoke-password-1", "c");
    expect(await devices.revokeById(a!.record.id, { userId: null, username: "admin" })).toBe(true);
    expect(await devices.authenticateToken(a!.token)).toBeNull();
    expect(await devices.revokeAllForUser(userId)).toBe(2);
    expect(await devices.authenticateToken(b!.token)).toBeNull();
    expect(await devices.authenticateToken(c!.token)).toBeNull();
  });

  it("a deactivated user fails closed and the token is revoked", async () => {
    const userId = await auth.createUser("jf-deactivated", "deact-password-1", "viewer");
    const { token } = (await login("jf-deactivated", "deact-password-1"))!;
    // Bypass AuthService hooks to prove authenticateToken itself fails closed.
    await db.updateTable("users").set({ active: 0 }).where("id", "=", userId).execute();
    expect(await devices.authenticateToken(token)).toBeNull();
    const [row] = await db.selectFrom("device_tokens").select("revokedAt").where("userId", "=", userId).execute();
    expect(row!.revokedAt).not.toBeNull();
    // Reactivation does not resurrect the token, and login stays closed while inactive.
    expect(await login("jf-deactivated", "deact-password-1")).toBeNull();
    await db.updateTable("users").set({ active: 1 }).where("id", "=", userId).execute();
    expect(await devices.authenticateToken(token)).toBeNull();
  });

  it("setUserActive(false) revokes device tokens", async () => {
    const userId = await auth.createUser("jf-deact-hook", "deact-hook-pass-1", "viewer");
    const { token } = (await login("jf-deact-hook", "deact-hook-pass-1"))!;
    await auth.setUserActive(userId, false);
    const [row] = await db.selectFrom("device_tokens").select("revokedAt").where("userId", "=", userId).execute();
    expect(row!.revokedAt).not.toBeNull();
    await auth.setUserActive(userId, true);
    expect(await devices.authenticateToken(token)).toBeNull();
  });

  it("resetPassword revokes device tokens", async () => {
    const userId = await auth.createUser("jf-reset", "reset-password-1", "viewer");
    const { token } = (await login("jf-reset", "reset-password-1"))!;
    await auth.resetPassword(userId, "reset-password-2");
    expect(await devices.authenticateToken(token)).toBeNull();
    expect(await login("jf-reset", "reset-password-2")).not.toBeNull();
  });

  it("an in-flight login during resetPassword cannot issue a surviving old-password token", async () => {
    const userId = await auth.createUser("jf-reset-race", "race-password-1", "viewer");
    // Deterministic interleaving: resetPassword commits between password verification and token insert.
    const original = auth.verifyPasswordWithHash.bind(auth);
    let intercepted = false;
    const racingAuth = Object.create(auth) as AuthService;
    racingAuth.verifyPasswordWithHash = async (u, p) => {
      const result = await original(u, p);
      if (result && !intercepted) {
        intercepted = true;
        await auth.resetPassword(userId, "race-password-2");
      }
      return result;
    };
    const racingDevices = new DeviceTokenService(db, racingAuth, () => clock);
    const issued = await racingDevices.authenticateByName({
      username: "jf-reset-race",
      password: "race-password-1",
      client: "Zuno",
      deviceName: "Apple TV",
      deviceId: "race-dev",
      clientVersion: "1.0",
    });
    expect(intercepted).toBe(true);
    expect(issued).toBeNull();
    expect(await devices.listForUser(userId)).toEqual([]);
  });

  it("rejects NUL characters in username cleanly and writes a safe audit row", async () => {
    const res = await login("evil\0user", "some-password-1");
    expect(res).toBeNull();
    const rows = await db
      .selectFrom("audit_log")
      .selectAll()
      .where("action", "=", "jellyfin.auth.failed")
      .where("targetId", "=", "eviluser")
      .execute();
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.actorUsername).toBe("eviluser");
  });

  it("listAll lists across users while listForUser scopes to one user", async () => {
    const u1 = await auth.createUser("jf-list-1", "list-password-1", "viewer");
    const u2 = await auth.createUser("jf-list-2", "list-password-1", "viewer");
    await login("jf-list-1", "list-password-1", "d1");
    await login("jf-list-2", "list-password-1", "d2");
    expect(await devices.listForUser(u1)).toHaveLength(1);
    expect(await devices.listForUser(u2)).toHaveLength(1);
    const all = await devices.listAll();
    expect(all.some((r) => r.userId === u1)).toBe(true);
    expect(all.some((r) => r.userId === u2)).toBe(true);
  });

  it("revokeUserSessions revokes device tokens", async () => {
    const userId = await auth.createUser("jf-sessions", "sessions-password-1", "viewer");
    const { token } = (await login("jf-sessions", "sessions-password-1"))!;
    await auth.createSession(userId);
    expect(await auth.revokeUserSessions(userId)).toBe(1);
    expect(await devices.authenticateToken(token)).toBeNull();
  });

  it("rejects Control session tokens and tantalar_ API keys", async () => {
    const userId = await auth.createUser("jf-control", "control-password-1", "admin");
    const { token: sessionToken } = await auth.createSession(userId);
    const { key } = await auth.createApiKey("ci", ["read"]);
    expect(await auth.getSession(sessionToken)).not.toBeNull();
    expect(await auth.verifyApiKey(key)).not.toBeNull();
    expect(await devices.authenticateToken(sessionToken)).toBeNull();
    expect(await devices.authenticateToken(key)).toBeNull();
    expect(await devices.authenticateToken("")).toBeNull();
    expect(await devices.authenticateToken("x".repeat(MAX_TOKEN_LENGTH + 1))).toBeNull();
  });

  it("throttles last_seen_at writes", async () => {
    const userId = await auth.createUser("jf-seen", "seen-password-1", "viewer");
    const start = clock;
    const { token } = (await login("jf-seen", "seen-password-1"))!;
    const seen = async () =>
      (await db.selectFrom("device_tokens").select("lastSeenAt").where("userId", "=", userId).execute())[0]!.lastSeenAt;
    clock = new Date(start.getTime() + LAST_SEEN_THROTTLE_MS - 1000);
    await devices.authenticateToken(token);
    expect(await seen()).toBe(start.toISOString());
    clock = new Date(start.getTime() + LAST_SEEN_THROTTLE_MS + 1000);
    const resolved = await devices.authenticateToken(token);
    expect(await seen()).toBe(clock.toISOString());
    expect(resolved!.record.lastSeenAt).toBe(clock.toISOString());
    clock = start;
  });

  it("enforces token_hash uniqueness", async () => {
    const [row] = await db.selectFrom("device_tokens").selectAll().limit(1).execute();
    await expect(
      db
        .insertInto("device_tokens")
        .values({ ...row!, id: "dup-id" })
        .execute(),
    ).rejects.toThrow(/UNIQUE/i);
  });
});
