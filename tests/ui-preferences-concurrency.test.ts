/**
 * Concurrent ui-preferences saves on SQLite and PostgreSQL. PostgreSQL gives
 * each request its own pool connection, so two saves can read the same document
 * and the later write can then drop the earlier one.
 *
 * The PostgreSQL run is skipped unless TEST_POSTGRES_URL is set
 * (CI sets it, see .github/workflows/ci.yml).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import { DownloadJobStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { EventTypes } from "@tantalar/contracts";
import { AuthService } from "../apps/server/src/auth.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { buildServer } from "../apps/server/src/http.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];

type Preferences = Record<string, unknown>;

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`concurrent ui-preferences saves on ${dialect}`, () => {
    let db: Kysely<Db>;
    let drop: () => Promise<void>;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let auth: AuthService;
    let bus: EventBus;
    let adminId = "";
    let headers: Record<string, string>;

    beforeAll(async () => {
      if (dialect === "postgres") {
        ({ db, drop } = await createPostgresDatabase(pgUrl!, "tantalar_prefs"));
      } else {
        db = await openDatabase({ dialect, sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-prefs-")), "test.db") });
        drop = () => db.destroy();
      }
      await migrate(db);
      auth = new AuthService(db);
      bus = new EventBus(db);
      const deps = { auth, db, bus, container: new ServiceContainer(), supervisor: { list: () => [] } as unknown as Supervisor };
      app = await buildServer({ ...deps, ready: () => true, ops: { ...deps, dataDir: mkdtempSync(join(tmpdir(), "tantalar-prefs-data-")) } });
      adminId = await auth.createUser("admin", "password-admin-1", "admin");
      const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "password-admin-1" } });
      headers = {
        cookie: login.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "),
        "x-csrf-token": login.json<{ csrfToken: string }>().csrfToken,
      };
    });

    afterAll(async () => {
      try {
        await app?.close();
        await drop?.();
      } finally { cleanupTempDirectories(); }
    });

    const newUser = (name: string) => auth.createUser(name, "password-viewer-1", "viewer");
    const save = (id: string, preferences: Preferences) =>
      app.inject({ method: "PUT", url: `/api/v1/users/${id}/ui-preferences`, headers, payload: { preferences } });
    const read = async (id: string) => {
      const response = await app.inject({ method: "GET", url: `/api/v1/users/${id}/ui-preferences`, headers });
      expect(response.statusCode).toBe(200);
      return response.json<{ preferences: Preferences }>().preferences;
    };

    /** Start all saves before any can write. On PostgreSQL a SHARE lock lets each one read and stops each write. */
    async function saveTogether(id: string, documents: Preferences[]) {
      if (dialect === "sqlite") return Promise.all(documents.map(document => save(id, document)));
      let pending: Array<ReturnType<typeof save>> = [];
      await db.transaction().execute(async transaction => {
        await sql`LOCK TABLE ui_preferences IN SHARE MODE`.execute(transaction);
        pending = documents.map(document => save(id, document));
        await expect.poll(async () => {
          const { rows } = await sql<{ count: number }>`SELECT count(*)::int AS count FROM pg_locks
            WHERE relation = 'ui_preferences'::regclass AND NOT granted`.execute(transaction);
          return rows[0]?.count;
        }, { timeout: 3_000, interval: 10 }).toBe(documents.length);
      });
      return Promise.all(pending);
    }

    it("keeps every first save", async () => {
      const id = await newUser("first");
      const saved = await saveTogether(id, [{ colorScheme: "light" }, { startPage: "media" }, { "collection:movies": { view: "list" } }]);
      expect(saved.map(response => response.statusCode)).toEqual([200, 200, 200]);
      expect(await read(id)).toEqual({ colorScheme: "light", startPage: "media", "collection:movies": { view: "list" } });
    });

    it("keeps every later save, with the nested merges", async () => {
      const id = await newUser("later");
      expect((await save(id, {
        "collection:my_list": { hidden_columns: ["year"] },
        notifications: { enabled: true, events: { downloads: true } },
        issueAcknowledgements: { ids: ["run:0"] },
      })).statusCode).toBe(200);
      const saved = await saveTogether(id, [
        { notifications: { events: { imports: false } }, issueAcknowledgements: { ids: ["run:1"] } },
        { notifications: { durations: { error: 12_000 } }, issueAcknowledgements: { ids: ["run:2"] } },
        { colorScheme: "dark" },
      ]);
      expect(saved.map(response => response.statusCode)).toEqual([200, 200, 200]);
      const { issueAcknowledgements, ...rest } = await read(id);
      expect((issueAcknowledgements as { ids: string[] }).ids.sort()).toEqual(["run:0", "run:1", "run:2"]);
      expect(rest).toEqual({
        // Keys with an underscore must survive the read and write of the full document.
        "collection:my_list": { hidden_columns: ["year"] },
        notifications: { enabled: true, events: { downloads: true, imports: false }, durations: { error: 12_000 } },
        colorScheme: "dark",
      });
    });

    it("saves a list only while it is the one that the program read", async () => {
      const id = await newUser("lists");
      const list = (...keys: string[]) => ({ version: 1, items: keys.map(key => ({ title: key, key, fileId: key })) });
      const change = (mediaFavourites: unknown, expected: unknown) => app.inject({ method: "PUT", url: `/api/v1/users/${id}/ui-preferences`, headers,
        payload: { preferences: { mediaFavourites }, expected: { mediaFavourites: expected } } });
      const mark = async () => (await app.inject({ method: "GET", url: `/api/v1/users/${id}/ui-preferences`, headers })).json().lists.mediaFavourites as string;
      expect((await change(list("a"), await mark())).statusCode).toBe(200);
      const seen = await mark();
      // Two devices read the same list. The second save must not remove the heart of the first one.
      expect((await change(list("b", "a"), seen)).statusCode).toBe(200);
      const late = await change(list("c", "a"), seen);
      expect([late.statusCode, late.json()]).toEqual([409, { error: "This list changed on another device. Try again." }]);
      expect((await read(id)).mediaFavourites).toEqual(list("b", "a"));
      expect((await change(list("c", "b", "a"), await mark())).statusCode).toBe(200);
      // A list that is almost as large as a request can still change.
      const large = { version: 1, items: Array.from({ length: 7_000 }, (_, n) => ({ title: "a".repeat(80), key: `movie:${n}`, fileId: `${n}` })) };
      expect((await change(large, await mark())).statusCode).toBe(200);
      expect((await change({ ...large, items: large.items.slice(1) }, await mark())).statusCode).toBe(200);
    });

    it("applies saved acknowledgements and dismissals to the badge counts", async () => {
      const get = async <T>(url: string) => (await app.inject({ method: "GET", url, headers })).json<T>();
      const queue = () => get<{ failed: number; issues: Array<{ id: string; acknowledged: boolean }> }>("/api/v1/queue/active");
      const incidents = () => get<{ recentIncidentTotal: number; recentIncidents: Array<{ id: string }> }>("/api/v1/system/diagnostics");
      const jobs = new DownloadJobStore(db);
      const { record } = await jobs.create({
        itemKey: "movie-badge", title: "Badge", source: "torrent", providerPluginId: "dev.tantalar.plugin.torrent-native",
        providerJobId: "torrent-badge", sourceRef: `sha256:${"a".repeat(64)}`,
      });
      await jobs.markFailed(record.jobId, "Archive extraction failed.");
      await bus.publish({ type: EventTypes.ImportFailed, producer: "fixture", subject: "movie-badge", payload: {} });
      const open = await queue();
      expect(open).toMatchObject({ failed: 1, issues: [{ acknowledged: false }] });
      const listed = await incidents();
      expect(listed.recentIncidentTotal).toBe(1);

      expect((await save(adminId, {
        issueAcknowledgements: { ids: [open.issues[0]!.id] },
        incidentDismissals: { through: null, ids: [listed.recentIncidents[0]!.id] },
      })).statusCode).toBe(200);
      expect(await queue()).toMatchObject({ failed: 0, issues: [{ acknowledged: true }] });
      expect(await incidents()).toMatchObject({ recentIncidentTotal: 0, recentIncidents: [] });
    });

    it("leaves library access and other accounts alone", async () => {
      const id = await newUser("separate");
      const other = await newUser("other");
      const updatedAt = "2026-12-24T00:00:00.000Z";
      await db.insertInto("ui_preferences").values({ userId: `libaccess:${id}`, preferences: JSON.stringify({ libraryIds: ["films"] }), updatedAt }).execute();
      await save(other, { colorScheme: "light" });
      await saveTogether(id, [{ colorScheme: "dark" }, { startPage: "media" }]);
      const access = await db.selectFrom("ui_preferences").select([sql<string>`cast(preferences as text)`.as("preferences"), "updatedAt"])
        .where("userId", "=", `libaccess:${id}`).executeTakeFirstOrThrow();
      expect({ ...access, preferences: JSON.parse(access.preferences) }).toEqual({ preferences: { libraryIds: ["films"] }, updatedAt });
      expect(await read(id)).toEqual({ colorScheme: "dark", startPage: "media" });
      expect(await read(other)).toEqual({ colorScheme: "light" });
    });
  });
}
