/**
 * Control routes on SQLite and on PostgreSQL. A JSON column is text on SQLite
 * and a parsed object on PostgreSQL, and only SQLite has rowid.
 * The PostgreSQL run needs TEST_POSTGRES_URL, as the other dual-dialect tests.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, ReleaseDecisionStore, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`Control reads on ${dialect}`, () => {
    let db: Kysely<Db>;
    let drop: () => Promise<void>;
    let bus: EventBus;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let headers: Record<string, string>;
    let root = "";

    beforeAll(async () => {
      if (dialect === "postgres") ({ db, drop } = await createPostgresDatabase(pgUrl!, "tantalar_control_reads"));
      else {
        db = await openDatabase({ dialect, sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-control-reads-")), "test.db") });
        drop = () => db.destroy();
      }
      await migrate(db);
      root = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-control-reads-media-")));
      const auth = new AuthService(db);
      bus = new EventBus(db);
      const deps = { auth, db, bus, container: new ServiceContainer(), supervisor: { list: () => [] } as unknown as Supervisor };
      app = await buildServer({
        ...deps, ready: () => true,
        library: new LibraryService({ bus, libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db) }),
        ops: { ...deps, dataDir: mkdtempSync(join(tmpdir(), "tantalar-control-reads-data-")) },
      });
      await auth.createUser("admin", "password-admin-1", "admin");
      // The sign-in writes the first audit entry.
      const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "password-admin-1" } });
      headers = {
        cookie: login.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "),
        "x-csrf-token": login.json<{ csrfToken: string }>().csrfToken,
      };
      await bus.publish({ type: "dev.tantalar.event.library.created", producer: "core", payload: { name: "Films" } });
    });
    afterAll(async () => { try { await app?.close(); await drop?.(); } finally { cleanupTempDirectories(); } });

    const get = (url: string) => app.inject({ method: "GET", url, headers });
    const send = (method: "POST" | "PUT" | "PATCH", url: string, payload: object) => app.inject({ method, url, headers, payload });

    it("lists the security audit log", async () => {
      const res = await get("/api/v1/system/audit");
      expect(res.statusCode, res.body).toBe(200);
    });

    it("lists a saved notification", async () => {
      const saved = await send("POST", "/api/v1/notifications", { id: "n-1", severity: "error", title: "Import failed", createdAt: "2026-12-25T10:00:00.000Z", count: 1 });
      expect(saved.statusCode, saved.body).toBe(200);
      const res = await get("/api/v1/notifications?surface=control");
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<{ total: number }>().total).toBe(1);
    });

    it("lists the themes after one is saved", async () => {
      const saved = await send("POST", "/api/v1/themes", { name: "Night", tokens: { "--tantalar-accent": "#112233" } });
      expect(saved.statusCode, saved.body).toBe(201);
      const res = await get("/api/v1/themes");
      expect(res.statusCode, res.body).toBe(200);
    });

    it("shows the profile picture album after a picture is hidden or added", async () => {
      await db.insertInto("plugin_documents").values({ pluginId: "core.profile-album", docKey: "p-1", doc: JSON.stringify({ name: "Cat", url: "data:image/png;base64,AAAA" }), updatedAt: new Date().toISOString() }).execute();
      const res = await get("/api/v1/profile-album");
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<{ pictures: unknown[] }>().pictures).toEqual([{ id: "p-1", name: "Cat", url: "data:image/png;base64,AAAA" }]);
    });

    it("puts the recent events in the support bundle", async () => {
      const res = await send("POST", "/api/v1/system/support-bundle", {});
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<{ bundle: { recentEventsRedacted: string } }>().bundle.recentEventsRedacted).toContain("library.created");
    });

    it("replays events", async () => {
      const res = await get("/api/v1/events?limit=10");
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<{ events: unknown[] }>().events.length).toBeGreaterThan(0);
    });

    it("reads the events after a cursor, in order and with the stored content", async () => {
      const sent = [];
      for (const step of [1, 2, 3]) {
        sent.push(await bus.publish({ type: "dev.tantalar.event.cursor.step", producer: "core", payload: { step_number: step }, metadata: { trace_id: "t" } }));
        await new Promise(done => setTimeout(done, 5));
      }
      const typePrefix = "dev.tantalar.event.cursor.";
      expect(await bus.read({ typePrefix })).toEqual(sent);
      expect(await bus.read({ typePrefix, newestFirst: true })).toEqual([...sent].reverse());
      expect(await bus.read({ typePrefix, afterEventId: sent[0]!.eventId })).toEqual(sent.slice(1));
    });

    it("lists the release decisions of a title", async () => {
      const store = new ReleaseDecisionStore(db);
      await store.record({ itemKey: "movie-tmdb-603", mode: "interactive", outcome: "rejected", guid: "g-1", title: "The.Matrix.1999", reasons: ["too_few_seeders", "size"] });
      expect((await store.listForItem("movie-tmdb-603")).map(decision => decision.reasons)).toEqual([["too_few_seeders", "size"]]);
    });

    it("shows the details of an activity entry with the stored key names", async () => {
      await bus.publish({ type: "dev.tantalar.event.library.scanned", producer: "core", payload: { file_count: 3 } });
      const res = await get("/api/v1/system/activity?typePrefix=dev.tantalar.event.library.scanned");
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<{ entries: Array<{ detail: unknown }> }>().entries.map(entry => entry.detail)).toEqual([{ file_count: 3 }]);
    });

    it.each(["ADMIN", "admin", "aDmIn"])("finds activity entries for %s, whatever the letter case", async search => {
      const res = await get(`/api/v1/system/activity?audit=1&search=${search}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<{ total: number }>().total).toBeGreaterThan(0);
    });

    it("answers 409 when a library is renamed to a name that exists", async () => {
      const ids: string[] = [];
      for (const name of ["Films", "Kids"]) {
        mkdirSync(join(root, name));
        const res = await send("POST", "/api/v1/libraries", { name, rootPath: join(root, name), kind: "movie" });
        expect(res.statusCode, res.body).toBe(201);
        ids.push(res.json<{ library: { id: string } }>().library.id);
      }
      const res = await send("PATCH", `/api/v1/libraries/${ids[1]}`, { name: "Films" });
      expect(res.statusCode, res.body).toBe(409);
    });

    it("answers 400 for a library name of spaces, on create and on rename", async () => {
      mkdirSync(join(root, "Blank"));
      const created = await send("POST", "/api/v1/libraries", { name: "   ", rootPath: join(root, "Blank"), kind: "movie" });
      expect(created.statusCode, created.body).toBe(400);
      const saved = await send("POST", "/api/v1/libraries", { name: "Blank", rootPath: join(root, "Blank"), kind: "movie" });
      const renamed = await send("PATCH", `/api/v1/libraries/${saved.json<{ library: { id: string } }>().library.id}`, { name: "   " });
      expect(renamed.statusCode, renamed.body).toBe(400);
    });

    it("finds only the files that contain the typed text, also for _, % and a backslash", async () => {
      mkdirSync(join(root, "Typed"));
      const library = await send("POST", "/api/v1/libraries", { name: "Typed", rootPath: join(root, "Typed"), kind: "movie" });
      const libraryId = library.json<{ library: { id: string } }>().library.id;
      const names = ["Show_One.mkv", "ShowXOne.mkv", "100% Wolf.mkv", "Back\\slash.mkv"];
      await new MediaCatalogRepository(db).putBatch(names.map((name, n) => ({ fileId: `typed-${n}`, libraryId, itemKey: `movie-tmdb-9${n}`, path: `/typed/${name}`, quality: "1080p", method: "existing" as const, sourceHash: `t${n}` })));
      const found = async (search: string) => (await get(`/api/v1/catalog/page?libraryId=${libraryId}&sort=path&dir=asc&search=${encodeURIComponent(search)}`))
        .json<{ items: Array<{ path: string }> }>().items.map(item => item.path.slice("/typed/".length));
      expect(await found("show_one")).toEqual(["Show_One.mkv"]);
      expect(await found("%")).toEqual(["100% Wolf.mkv"]);
      expect(await found("back\\")).toEqual(["Back\\slash.mkv"]);
      expect(await found("show")).toHaveLength(2);
    });
  });
}
