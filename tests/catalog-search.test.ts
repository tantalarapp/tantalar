/**
 * Text search of the catalog on SQLite and PostgreSQL. The PostgreSQL run is
 * skipped unless TEST_POSTGRES_URL is set (CI sets it, see .github/workflows/ci.yml).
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
afterAll(cleanupTempDirectories);

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`catalog search on ${dialect}`, () => {
    let db: Kysely<Db>;
    let drop: () => Promise<void>;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let cookie = "";

    beforeAll(async () => {
      if (dialect === "postgres") {
        ({ db, drop } = await createPostgresDatabase(pgUrl!, "tantalar_catalog_search"));
      } else {
        db = await openDatabase({ dialect, sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-search-")), "test.db") });
        drop = () => db.destroy();
      }
      await migrate(db);
      const auth = new AuthService(db);
      const deps = { auth, db, bus: new EventBus(db), container: new ServiceContainer(), supervisor: { list: () => [] } as unknown as Supervisor };
      app = await buildServer({ ...deps, ready: () => true, ops: { ...deps, dataDir: mkdtempSync(join(tmpdir(), "tantalar-search-data-")) } });
      cookie = `tantalar_session=${(await auth.createSession(await auth.createUser("admin", "password-admin-1", "admin"))).token}`;
      const libraryId = (await new LibraryRepository(db).create({ name: "Films", rootPath: "/films", kind: "movie" })).id;
      for (const name of ["Blade Runner", "Élite Squad", "100% Wolf", "1000 Wolves", "Snake_Eyes", "Snake Eyes"]) {
        await new MediaCatalogRepository(db).put({ libraryId, itemKey: `existing:${name.length}-${name.charCodeAt(5)}`, path: `/films/${name}.mkv`, quality: "1080p", method: "existing", sourceHash: name });
      }
    });
    afterAll(async () => {
      await app?.close();
      await drop?.();
    });

    const find = async (search: string) => {
      const response = await app.inject({ method: "GET", url: `/api/v1/catalog/page?sort=path&dir=asc&search=${encodeURIComponent(search)}`, headers: { cookie } });
      expect(response.statusCode).toBe(200);
      return response.json<{ items: Array<{ path: string }> }>().items.map(item => item.path.slice(7, -4));
    };

    it("finds a file in any letter case", async () => {
      expect(await find("blade runner")).toEqual(["Blade Runner"]);
      expect(await find("BLADE")).toEqual(["Blade Runner"]);
      expect(await find("Élite")).toEqual(["Élite Squad"]);
    });

    it("does not read a percent sign or an underscore as any character", async () => {
      expect(await find("100%")).toEqual(["100% Wolf"]);
      expect(await find("%")).toEqual(["100% Wolf"]);
      // A separator can be written in another way in the file name.
      expect((await find("snake_eyes")).sort()).toEqual(["Snake Eyes", "Snake_Eyes"]);
      expect(await find("b____")).toEqual([]);
      expect(await find("snake_tail")).toEqual([]);
    });

    it("finds a file when the search has a typo, without matching parent folders or wrong numbers", async () => {
      expect(await find("blad runner")).toEqual(["Blade Runner"]);
      expect(await find("eliet squad")).toEqual(["Élite Squad"]);
      // Parent folder "/films/" must not match a typo query.
      expect(await find("flims")).toEqual([]);
      expect(await find("1001 wolves")).toEqual([]);
    });
  });
}
