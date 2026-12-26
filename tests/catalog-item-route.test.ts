/**
 * GET /api/v1/catalog/items/:fileId: one catalog file for the admin match
 * pane that a file issue opens. Administrators only; read only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { LibraryService } from "../apps/server/src/library.js";
import { AuthService } from "../apps/server/src/auth.js";
import { buildServer } from "../apps/server/src/http.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";

let dir = "";
let db: Kysely<Db>;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "tantalar-catalog-item-")));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
});
afterEach(async () => { await db.destroy(); await rm(dir, { recursive: true, force: true }); });

describe("catalog item route", () => {
  it("returns one file with its match state to administrators only", async () => {
    const catalog = new MediaCatalogRepository(db);
    const libraries = new LibraryRepository(db);
    const library = await libraries.create({ name: "TV", kind: "series", rootPath: join(dir, "tv") });
    const put = async (itemKey: string, name: string) => (await catalog.put({ libraryId: library.id, itemKey, path: join(dir, "tv", name), quality: "1080p", method: "existing", sourceHash: name })).record.fileId;
    const unmatched = await put("existing:o1", "The Office - S04E01.mkv");
    const matched = await put("series-1:S04E02", "The Office - S04E02.mkv");
    const auth = new AuthService(db);
    const service = new LibraryService({ bus: new EventBus(db), libraries, mediaCatalog: catalog });
    const app = await buildServer({ auth, db, bus: new EventBus(db), supervisor: { list: () => [] } as unknown as Supervisor,
      container: new ServiceContainer(), ready: () => true, library: service });
    try {
      const admin = await auth.createSession(await auth.createUser("admin", "password-admin-1", "admin"));
      const viewer = await auth.createSession(await auth.createUser("viewer", "password-viewer-1", "viewer"));
      const as = (session: { token: string }) => ({ cookie: `tantalar_session=${session.token}` });
      const url = (fileId: string) => `/api/v1/catalog/items/${encodeURIComponent(fileId)}`;
      expect((await app.inject({ url: url(unmatched) })).statusCode).toBe(401);
      expect((await app.inject({ url: url(unmatched), headers: as(viewer) })).statusCode).toBe(403);
      const open = await app.inject({ url: url(unmatched), headers: as(admin) });
      expect(open.statusCode).toBe(200);
      expect(open.json().item).toMatchObject({ fileId: unmatched, libraryId: library.id, itemKey: "existing:o1", quality: "1080p", matched: false });
      expect(open.json().item).not.toHaveProperty("sourceHash");
      expect((await app.inject({ url: url(matched), headers: as(admin) })).json().item).toMatchObject({ itemKey: "series-1:S04E02", matched: true });
      const missing = await app.inject({ url: url("no-such-file"), headers: as(admin) });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: "Catalog file not found." });
    } finally { await app.close(); }
  });
});
