/**
 * GET /api/v1/catalog/page, the list of library files, on SQLite and PostgreSQL.
 * The PostgreSQL run needs TEST_POSTGRES_URL (CI sets it).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { buildServer } from "../apps/server/src/http.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`library files on ${dialect}`, () => {
    let db: Kysely<Db>;
    let drop: () => Promise<void>;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let cookie = "";

    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), "tantalar-catalog-page-"));
      if (dialect === "postgres") ({ db, drop } = await createPostgresDatabase(pgUrl!, "tantalar_catalog_page"));
      else {
        db = await openDatabase({ dialect, sqlitePath: join(dir, "test.db") });
        drop = () => db.destroy();
      }
      await migrate(db);
      const auth = new AuthService(db);
      const deps = { auth, db, bus: new EventBus(db), container: new ServiceContainer(), supervisor: { list: () => [] } as unknown as Supervisor };
      app = await buildServer({ ...deps, ready: () => true, ops: { ...deps, dataDir: dir } });
      await auth.createUser("admin", "password-admin-1", "admin");
      const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "password-admin-1" } });
      cookie = login.cookies.map(entry => `${entry.name}=${entry.value}`).join("; ");
      const { id: libraryId } = await new LibraryRepository(db).create({ name: "Films", rootPath: "/media/films", kind: "movie" });
      const file = (fileId: string, itemKey: string, name: string) =>
        ({ fileId, libraryId, itemKey, path: `/media/films/${name}`, quality: "1080p", method: "existing" as const, sourceHash: fileId });
      await new MediaCatalogRepository(db).putBatch([
        file("f-1", "movie-tmdb-603", "The Matrix (1999).mkv"),
        file("f-2", "movie-tmdb-604", "The Matrix (1999) copy.mkv"),
        file("f-3", "existing:Amelie", "\u00c9toile (2001).mkv"),
      ]);
    });
    afterAll(async () => { try { await app?.close(); await drop?.(); } finally { cleanupTempDirectories(); } });

    const total = async (query: string) => {
      const res = await app.inject({ method: "GET", url: `/api/v1/catalog/page?${query}`, headers: { cookie } });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json<{ total: number; items: unknown[] }>();
      return [body.total, body.items.length];
    };

    it("lists the files with their total for each filter and order", async () => {
      expect(await total("pageSize=2")).toEqual([3, 2]);
      expect(await total("pageSize=2&page=2")).toEqual([3, 1]);
      for (const sort of ["title", "path", "quality", "match", "importedAt"]) expect(await total(`sort=${sort}&dir=asc`), sort).toEqual([3, 3]);
      expect(await total("match=unmatched")).toEqual([1, 1]);
      expect(await total("match=matched&quality=1080p")).toEqual([2, 2]);
      expect((await total("duplicate=1"))[0]).toBeTypeOf("number");
    });

    it("finds a file for any letter case of the search text", async () => {
      for (const search of ["matrix", "MATRIX", "The Matrix"]) expect(await total(`search=${encodeURIComponent(search)}`), search).toEqual([2, 2]);
      expect(await total("search=EXISTING:amelie")).toEqual([1, 1]);
      expect(await total(`search=${encodeURIComponent("\u00c9toile")}`)).toEqual([1, 1]);
      expect(await total("search=nothing")).toEqual([0, 0]);
    });
  });
}
