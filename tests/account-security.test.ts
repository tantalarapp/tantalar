/**
 * Self-service account security: a signed-in person changes their username or
 * password and manages their sessions. The PostgreSQL run needs TEST_POSTGRES_URL
 * (CI sets it, see .github/workflows/ci.yml).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { buildServer } from "../apps/server/src/http.js";
import { DeviceTokenService } from "../apps/server/src/jellyfin/device-tokens.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];

// argon2 is a dependency of the server package only.
const argon2 = createRequire(new URL("../apps/server/package.json", import.meta.url))("argon2") as {
  hash: (password: string, options?: object) => Promise<string>;
  verify: (hash: string, password: string) => Promise<boolean>;
};

const OLD = "password-old-1";
const NEW = "password-new-1";
const USERNAME_URL = "/api/v1/auth/username";
const PASSWORD_URL = "/api/v1/auth/password";
const REVOKE_URL = "/api/v1/auth/sessions/revoke-others";

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`own account security on ${dialect}`, () => {
    let db: Kysely<Db>;
    let drop: () => Promise<void>;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let auth: AuthService;
    let devices: DeviceTokenService;

    beforeAll(async () => {
      if (dialect === "postgres") {
        ({ db, drop } = await createPostgresDatabase(pgUrl!, "tantalar_account"));
      } else {
        db = await openDatabase({ dialect, sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-account-")), "test.db") });
        drop = () => db.destroy();
      }
      await migrate(db);
      auth = new AuthService(db);
      devices = new DeviceTokenService(db, auth);
      app = await buildServer({
        auth, db, bus: new EventBus(db), container: new ServiceContainer(),
        supervisor: { list: () => [] } as unknown as Supervisor, ready: () => true,
      });
    });

    afterAll(async () => {
      try {
        await app?.close();
        await drop?.();
      } finally { cleanupTempDirectories(); }
    });

    const login = async (username: string, password = OLD) => {
      const response = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password } });
      if (response.statusCode !== 200) return null;
      return {
        cookie: response.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "),
        "x-csrf-token": response.json<{ csrfToken: string }>().csrfToken,
      };
    };
    const post = (url: string, headers: Record<string, string>, payload: object = {}) => app.inject({ method: "POST", url, headers, payload });
    const status = async (headers: Record<string, string>) => (await app.inject({ method: "GET", url: "/api/v1/auth/me", headers })).statusCode;
    const device = (username: string) => devices.authenticateByName({ username, password: OLD, deviceId: `${username}-tv`, deviceName: "TV", client: "Test", clientVersion: "1" });
    const actions = async (userId: string) => (await db.selectFrom("audit_log").selectAll().where("actorUserId", "=", userId).orderBy("occurredAt").execute());

    it.each(["viewer", "admin"] as const)("lets a %s rename only their own account without a password or sign-out", async (role) => {
      const currentUsername = `original-${role}`;
      const username = `Renée ${role}`;
      const id = await auth.createUser(currentUsername, OLD, role);
      const other = await auth.createUser(`other-${role}`, OLD, "viewer");
      const here = (await login(currentUsername))!;
      const elsewhere = (await login(currentUsername))!;
      const tv = (await device(currentUsername))!;
      const response = await post(`${USERNAME_URL}?userId=${other}`, here, { currentUsername, newUsername: `  ${username}  `, userId: other });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ username });
      for (const headers of [here, elsewhere]) {
        const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers });
        expect(me.json().user).toMatchObject({ id, username, role });
      }
      expect((await devices.authenticateToken(tv.token))?.user).toMatchObject({ userId: id, username, role });
      expect(await login(currentUsername)).toBeNull();
      expect(await device(currentUsername)).toBeNull();
      expect(await login(username)).not.toBeNull();
      expect((await device(username))?.user.userId).toBe(id);
      expect(await auth.verifyPassword(`other-${role}`, OLD)).toMatchObject({ userId: other });
      expect(await actions(id)).toContainEqual(expect.objectContaining({ action: "auth.username.changed", actorUsername: currentUsername }));
    });

    it("refuses invalid, duplicate, unchanged and stale usernames without losing the account", async () => {
      const currentUsername = "rename-me";
      const id = await auth.createUser(currentUsername, OLD, "viewer");
      await auth.createUser("taken", OLD, "admin");
      const here = (await login(currentUsername))!;
      const rename = (newUsername: unknown) => post(USERNAME_URL, here, { currentUsername, newUsername });
      for (const invalid of ["", "  ", "\u200b", "taken\u200b", "SYSTEM", "bad\0name", "a\nb", "x".repeat(65), currentUsername, null, false, ["name"]]) {
        expect((await rename(invalid)).statusCode, JSON.stringify(invalid)).toBe(400);
      }
      expect((await rename(" taken ")).json()).toMatchObject({ code: "username_taken" });
      expect((await rename("Taken")).statusCode).toBe(409);
      expect(await auth.verifyPassword(currentUsername, OLD)).toMatchObject({ userId: id });
      const next = "N".repeat(64);
      expect((await rename(next)).statusCode).toBe(200);
      expect((await rename("stale")).statusCode).toBe(409);
      expect(await auth.verifyPassword(next, OLD)).toMatchObject({ userId: id });
      expect((await actions(id)).filter(row => row.action === "auth.username.changed")).toHaveLength(1);
    });

    it("keeps sign-in names distinct across case, Unicode forms and simultaneous changes", async () => {
      await auth.createUser("Mélanie", OLD, "admin");
      await auth.createUser("member", OLD, "viewer");
      const admin = (await login("Mélanie"))!;
      const viewer = (await login("member"))!;
      const change = (newUsername: string) => post(USERNAME_URL, viewer, { currentUsername: "member", newUsername });
      expect((await change("MÉLANIE")).statusCode).toBe(409);
      expect((await change("Me\u0301lanie")).statusCode).toBe(409);
      expect((await post(USERNAME_URL, admin, { currentUsername: "Mélanie", newUsername: "MÉLANIE" })).statusCode).toBe(200);
      const results = await Promise.all([change("Morgan"), post(USERNAME_URL, admin, { currentUsername: "MÉLANIE", newUsername: "morgan" })]);
      expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
      expect((await post("/api/v1/users", admin, { username: "MORGAN", password: OLD, role: "viewer" })).statusCode).toBe(409);
    });

    it("does not issue browser or app credentials for a username changed during sign-in", async () => {
      for (const signIn of [login, device]) {
        const currentUsername = signIn === login ? "browser-before" : "app-before";
        await auth.createUser(currentUsername, OLD, "viewer");
        const here = (await login(currentUsername))!;
        const verify = argon2.verify;
        const spy = vi.spyOn(argon2, "verify").mockImplementationOnce(async (hash, password) => {
          const valid = await verify(hash, password);
          const response = await post(USERNAME_URL, here, { currentUsername, newUsername: currentUsername + "-new" });
          expect(response.statusCode).toBe(200);
          return valid;
        });
        try {
          expect(await signIn(currentUsername)).toBeNull();
        } finally { spy.mockRestore(); }
      }
    });

    it.each(["viewer"] as const)("lets a %s change their own password and keeps only this session", async (role) => {
      const name = `change-${role}`;
      const id = await auth.createUser(name, OLD, role);
      const bystanderId = await auth.createUser(`bystander-${role}`, OLD, "viewer");
      const bystander = (await login(`bystander-${role}`))!;
      const here = (await login(name))!;
      const elsewhere = (await login(name))!;
      const app1 = (await device(name))!;
      expect(await devices.authenticateToken(app1.token)).not.toBeNull();

      const response = await post(PASSWORD_URL, here, { currentPassword: OLD, newPassword: NEW });
      expect(response.statusCode).toBe(200);
      expect(await status(here)).toBe(200);
      expect(await status(elsewhere)).toBe(401);
      expect(await devices.authenticateToken(app1.token)).toBeNull();
      expect(await status(bystander)).toBe(200);
      expect(await login(name, OLD)).toBeNull();
      expect(await login(name, NEW)).not.toBeNull();
      expect(await auth.verifyPassword(`bystander-${role}`, OLD)).toMatchObject({ userId: bystanderId });

      const audit = await actions(id);
      expect(audit.map(row => row.action)).toContain("auth.password.changed");
      expect(JSON.stringify(audit)).not.toContain(OLD);
      expect(JSON.stringify(audit)).not.toContain(NEW);
    });

    it("refuses a wrong current password, changes nothing and audits the attempt", async () => {
      const id = await auth.createUser("wrong", OLD, "admin");
      const here = (await login("wrong"))!;
      const elsewhere = (await login("wrong"))!;
      const response = await post(PASSWORD_URL, here, { currentPassword: "not-the-password", newPassword: NEW });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: "current_password_incorrect" });
      expect(await status(elsewhere)).toBe(200);
      expect(await auth.verifyPassword("wrong", OLD)).not.toBeNull();
      const audit = await actions(id);
      expect(audit.map(row => row.action)).toContain("auth.password.change.failed");
      expect(JSON.stringify(audit)).not.toContain("not-the-password");
    });

    it("requires a session, the CSRF token and a valid body", async () => {
      const id = await auth.createUser("guarded", OLD, "viewer");
      const here = (await login("guarded"))!;
      const elsewhere = (await login("guarded"))!;
      const { key } = await auth.createApiKey("account-key", ["*"]);
      for (const url of [PASSWORD_URL, REVOKE_URL, USERNAME_URL]) {
        const body = url === USERNAME_URL ? { currentUsername: "guarded", newUsername: "changed" } : { currentPassword: OLD, newPassword: NEW };
        expect((await post(url, {}, body)).statusCode).toBe(401);
        expect((await post(url, { authorization: `Bearer ${key}` }, body)).statusCode).toBe(401);
        expect((await post(url, { cookie: here.cookie }, body)).statusCode).toBe(403);
        expect((await post(url, { cookie: here.cookie, authorization: "Bearer x" }, body)).statusCode).toBe(403);
      }
      expect((await post(PASSWORD_URL, here, { currentPassword: OLD })).statusCode).toBe(400);
      expect((await post(PASSWORD_URL, here, { currentPassword: OLD, newPassword: "short" })).statusCode).toBe(400);
      expect((await post(PASSWORD_URL, here, { currentPassword: OLD, newPassword: "x".repeat(129) })).statusCode).toBe(400);
      expect(await auth.verifyPassword("guarded", OLD)).toMatchObject({ userId: id });
      expect(await status(elsewhere)).toBe(200);
    });

    it("ignores another account in the request", async () => {
      const victim = await auth.createUser("victim", OLD, "viewer");
      await auth.createUser("actor", OLD, "admin");
      const here = (await login("actor"))!;
      await post(`${PASSWORD_URL}?userId=${victim}`, here, { currentPassword: OLD, newPassword: NEW, userId: victim, username: "victim" });
      expect(await auth.verifyPassword("victim", OLD)).toMatchObject({ userId: victim });
    });

    it("does not overwrite a password that an administrator reset during the change", async () => {
      const id = await auth.createUser("raced", OLD, "viewer");
      const { token } = await auth.createSession(id);
      const hash = argon2.hash;
      const spy = vi.spyOn(argon2, "hash").mockImplementationOnce(async (password, options) => {
        await auth.resetPassword(id, "password-reset-1");
        return hash(password, options);
      });
      try {
        expect(await auth.changePassword(id, OLD, NEW, token)).toBe("conflict");
      } finally { spy.mockRestore(); }
      expect(await auth.verifyPassword("raced", "password-reset-1")).not.toBeNull();
      expect(await auth.getSession(token)).toBeNull();
    });

    it.each(["change", "reset", "deactivation"] as const)("refuses a sign-in that checked the old password before a %s", async (event) => {
      const name = `inflight-${event}`;
      const id = await auth.createUser(name, OLD, "viewer");
      const { token } = await auth.createSession(id);
      const verify = argon2.verify;
      // The sign-in has checked the old password, but has not stored its session yet.
      const spy = vi.spyOn(argon2, "verify").mockImplementationOnce(async (hash, password) => {
        const valid = await verify(hash, password);
        if (event === "change") expect(await auth.changePassword(id, OLD, NEW, token)).toBe("changed");
        else if (event === "reset") await auth.resetPassword(id, NEW);
        else await auth.setUserActive(id, false);
        return valid;
      });
      try {
        expect(await login(name)).toBeNull();
      } finally { spy.mockRestore(); }
      const sessions = await db.selectFrom("sessions").select("tokenHash").where("userId", "=", id).execute();
      expect(sessions).toHaveLength(event === "change" ? 1 : 0);
      const audit = (await actions(id)).map(row => row.action);
      expect(audit).toContain("auth.login.failed");
      expect(audit).not.toContain("auth.login.succeeded");
    });

    it("signs out only the caller's other sessions and connected apps", async () => {
      const id = await auth.createUser("many", OLD, "viewer");
      await auth.createUser("neighbour", OLD, "viewer");
      const neighbour = (await login("neighbour"))!;
      const here = (await login("many"))!;
      const others = [(await login("many"))!, (await login("many"))!];
      const tv = (await device("many"))!;
      const response = await post(REVOKE_URL, here);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ revoked: 2 });
      expect(await status(here)).toBe(200);
      for (const other of others) expect(await status(other)).toBe(401);
      expect(await devices.authenticateToken(tv.token)).toBeNull();
      expect(await status(neighbour)).toBe(200);
      expect((await actions(id)).map(row => row.action)).toContain("auth.sessions.revoked");
    });
  });
}
