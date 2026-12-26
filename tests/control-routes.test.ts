/** Administrator actions of the Control routes: accounts, keys, saved passwords and the support bundle. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import { SecretStore } from "../apps/server/src/secret-store.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const USENET = "dev.tantalar.plugin.usenet-native";

describe("Control routes", () => {
  let db: Kysely<Db>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let secrets: SecretStore;
  let bus: EventBus;
  let root = "";
  let dataDir = "";
  const who: Record<string, Record<string, string>> = {};
  const ids: Record<string, string> = {};

  const signIn = async (username: string, password: string) => {
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password } });
    expect(login.statusCode, login.body).toBe(200);
    return {
      cookie: login.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "),
      "x-csrf-token": login.json<{ csrfToken: string }>().csrfToken,
    };
  };
  const call = (user: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, headers: who[user]!, ...(payload ? { payload } : {}) });
  const addLibrary = async (name: string) => {
    mkdirSync(join(root, name), { recursive: true });
    const res = await call("admin", "POST", "/api/v1/libraries", { name, rootPath: join(root, name), kind: "movie" });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ library: { id: string } }>().library.id;
  };

  beforeAll(async () => {
    const dir = dataDir = mkdtempSync(join(tmpdir(), "tantalar-control-routes-ops-"));
    root = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-control-routes-media-")));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    secrets = new SecretStore(join(dir, ".secrets.json"));
    bus = new EventBus(db);
    const auth = new AuthService(db);
    const container = new ServiceContainer();
    container.register({
      pluginId: USENET, capability: "dev.tantalar.capability.usenet.engine",
      invoke: async (operation, payload) => operation === "configuration-status" ? { servers: [{ id: "main" }, { id: "backup" }] } : payload,
    });
    const library = new LibraryService({ bus, libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db) });
    const deps = { auth, db, bus, container, supervisor: { list: () => [], get: () => undefined } as unknown as Supervisor };
    app = await buildServer({ ...deps, ready: () => true, library, ops: { ...deps, secrets, dataDir: dir } });
    await auth.createUser("admin", "password-admin-1", "admin");
    ids.viewer = await auth.createUser("kid", "password-kid-01", "viewer");
    who.admin = await signIn("admin", "password-admin-1");
  });
  afterAll(async () => {
    try { await app?.close(); await db?.destroy(); } finally { cleanupTempDirectories(); }
  });

  it("saves library access after a granted library was removed", async () => {
    const [a, b, c] = [await addLibrary("GrantA"), await addLibrary("GrantB"), await addLibrary("GrantC")];
    expect((await call("admin", "PUT", `/api/v1/users/${ids.viewer}/libraries`, { libraryIds: [a, b] })).statusCode).toBe(200);
    expect((await call("admin", "DELETE", `/api/v1/libraries/${b}`)).statusCode).toBe(200);
    // The access tab starts from the saved list and adds the new selection (PeoplePage.tsx, Checkbox.Group).
    const saved = (await call("admin", "GET", `/api/v1/users/${ids.viewer}/libraries`)).json<{ libraryIds: string[] }>().libraryIds;
    const res = await call("admin", "PUT", `/api/v1/users/${ids.viewer}/libraries`, { libraryIds: [...saved, c] });
    expect(res.statusCode, res.body).toBe(200);
  });

  it("saves library access from a page that was open before a library was removed, and refuses other unknown libraries", async () => {
    const [a, b] = [await addLibrary("StaleA"), await addLibrary("StaleB")];
    const save = (libraryIds: string[]) => call("admin", "PUT", `/api/v1/users/${ids.viewer}/libraries`, { libraryIds });
    expect((await save([a, b])).statusCode).toBe(200);
    expect((await call("admin", "DELETE", `/api/v1/libraries/${b}`)).statusCode).toBe(200);
    expect((await save([a, b])).statusCode).toBe(200);
    expect((await call("admin", "GET", `/api/v1/users/${ids.viewer}/libraries`)).json()).toEqual({ libraryIds: [a] });
    expect((await save([a, "no-such-library"])).statusCode).toBe(400);
  });

  it("records the creation of an account in the security audit, without the password", async () => {
    const res = await call("admin", "POST", "/api/v1/users", { username: "second", password: "password-second", role: "admin" });
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json<{ user: { id: string } }>().user.id;
    const entries = await db.selectFrom("audit_log").selectAll().where("targetId", "=", id).execute();
    expect(entries).toMatchObject([{ action: "user.created", targetType: "user", actorUsername: "admin" }]);
    expect(JSON.parse(entries[0]!.detail)).toEqual({ username: "second", role: "admin" });
    expect((await call("admin", "POST", "/api/v1/users", { username: "second", password: "password-second", role: "admin" })).statusCode).toBe(409);
    expect(await db.selectFrom("audit_log").select("id").where("action", "=", "user.created").execute()).toHaveLength(1);
  });

  it("refuses to revoke an API key that does not exist or is already revoked, without an audit entry", async () => {
    const audits = async () => (await db.selectFrom("audit_log").select("id").where("action", "=", "apikey.revoked").execute()).length;
    expect((await call("admin", "DELETE", "/api/v1/api-keys/no-such-key")).statusCode).toBe(404);
    expect(await audits()).toBe(0);
    const { key } = (await call("admin", "POST", "/api/v1/api-keys", { name: "once", scopes: ["events.read"], expiresAt: null })).json<{ key: { id: string } }>();
    const revokedAt = async () => (await db.selectFrom("api_keys").select("revokedAt").where("id", "=", key.id).executeTakeFirstOrThrow()).revokedAt;
    expect((await call("admin", "DELETE", `/api/v1/api-keys/${key.id}`)).statusCode).toBe(200);
    const first = await revokedAt();
    await new Promise(done => setTimeout(done, 5));
    expect((await call("admin", "DELETE", `/api/v1/api-keys/${key.id}`)).statusCode).toBe(404);
    expect(await revokedAt()).toBe(first);
    expect(await audits()).toBe(1);
  });

  it.each([
    ["save library access", "PUT", "libraries", { libraryIds: [] }],
    ["sign out", "POST", "sessions/revoke", undefined],
  ] as const)("refuses to %s for a person who does not exist, without an audit entry", async (_name, method, path, body) => {
    const res = await call("admin", method, `/api/v1/users/no-such-user/${path}`, body);
    expect(res.statusCode, res.body).toBe(404);
    expect(await db.selectFrom("audit_log").select("id").where("targetId", "=", "no-such-user").execute()).toEqual([]);
  });

  it("keeps the saved Usenet password when the same save is refused", async () => {
    await secrets.set(USENET, "usenet:main", "old-password");
    const res = await call("admin", "PUT", "/api/v1/acquisition/usenet", { servers: [
      { id: "main", host: "news.invalid", password: "new-password", confirmPassword: "new-password" },
      { id: "backup", host: "backup.invalid", password: "one", confirmPassword: "two" },
    ] });
    expect(res.statusCode, res.body).toBe(400);
    expect(await secrets.get(USENET, "usenet:main")).toBe("old-password");
  });

  it("keeps the saved Usenet password when the save removes it and a later server is wrong", async () => {
    await secrets.set(USENET, "usenet:main", "old-password");
    const res = await call("admin", "PUT", "/api/v1/acquisition/usenet", { servers: [
      { id: "main", host: "news.invalid", removePassword: true },
      { id: "new", host: "new.invalid" },
    ] });
    expect(res.statusCode, res.body).toBe(400);
    expect(await secrets.get(USENET, "usenet:main")).toBe("old-password");
  });

  it("saves the passwords of two Usenet servers", async () => {
    const res = await call("admin", "PUT", "/api/v1/acquisition/usenet", { servers: [
      { id: "main", host: "news.invalid", password: "first-password", confirmPassword: "first-password" },
      { id: "backup", host: "backup.invalid", password: "second-password", confirmPassword: "second-password" },
    ] });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ servers: [{ id: "main", host: "news.invalid", passwordRef: "usenet:main" }, { id: "backup", host: "backup.invalid", passwordRef: "usenet:backup" }] });
    expect(await secrets.get(USENET, "usenet:main")).toBe("first-password");
    expect(await secrets.get(USENET, "usenet:backup")).toBe("second-password");
  });

  describe("the support bundle", () => {
    const bundle = async (includeMediaNames: boolean) => {
      const res = await call("admin", "POST", "/api/v1/system/support-bundle", { includeMediaNames });
      expect(res.statusCode, res.body).toBe(200);
      return res;
    };
    beforeAll(async () => {
      await addLibrary("Wedding Films");
      await bus.publish({ type: "dev.tantalar.event.import.completed", producer: "dev.tantalar.plugin.library", subject: "Private Home Video", payload: { title: "Private Home Video", itemKey: "Private Home Video", path: "/media/films/Private Home Video (2020)/film.mkv", state: "Private Home Video", password: "hunter-secret" } });
      await bus.publish({ type: "dev.tantalar.event.plugin.crashed", producer: "core", payload: { pluginId: "dev.tantalar.plugin.movies", code: 137, signal: "SIGKILL" } });
    });

    it("has no media names, file names or folder paths by default", async () => {
      const res = await bundle(false);
      expect(res.json<{ bundle: { mediaNames: string } }>().bundle.mediaNames).toBe("(redacted)");
      for (const text of ["Private Home Video", "film.mkv", "/media/films", "Wedding Films", root, dataDir]) expect(res.body).not.toContain(text);
    });

    it("still shows which events occurred and why a plugin stopped", async () => {
      const events = (await bundle(false)).json<{ bundle: { recentEventsRedacted: string } }>().bundle.recentEventsRedacted;
      expect(events).toContain("dev.tantalar.event.import.completed producer=dev.tantalar.plugin.library");
      expect(events).toContain('"pluginId":"dev.tantalar.plugin.movies","code":137,"signal":"SIGKILL"');
    });

    it("has the media names, but no passwords, when the administrator includes them", async () => {
      const res = await bundle(true);
      expect(res.body).toContain("Private Home Video");
      expect(res.body).not.toContain("hunter-secret");
    });
  });
});
