/**
 * Stored documents on SQLite (text) and PostgreSQL (JSONB): the same value comes
 * back on both. The PostgreSQL run needs TEST_POSTGRES_URL (CI sets it).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import { DownloadJobStore, LibraryRepository, migrate, openDatabase, PluginDocumentStore, ReleaseDecisionStore, type Db } from "@tantalar/db";
import { runAutomaticAcquisition } from "../apps/server/src/acquisition/managed-search.js";
import { runUpgradeSearch } from "../apps/server/src/acquisition/upgrade-search.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { registerLibraryJobs } from "../apps/server/src/runtime-jobs.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`stored documents on ${dialect}`, () => {
    let db: Kysely<Db>;
    let drop: () => Promise<void>;
    let store: PluginDocumentStore;
    beforeAll(async () => {
      if (dialect === "postgres") ({ db, drop } = await createPostgresDatabase(pgUrl!, "tantalar_documents"));
      else {
        db = await openDatabase({ dialect, sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-documents-")), "test.db") });
        drop = () => db.destroy();
      }
      await migrate(db);
      store = new PluginDocumentStore(db);
    });
    afterAll(async () => { try { await drop?.(); } finally { cleanupTempDirectories(); } });

    it("continues the automatic search for missing media after the last title", async () => {
      const container = new ServiceContainer();
      const seen: string[] = [];
      container.register({ pluginId: "test.movies", capability: "dev.tantalar.capability.automation.movies", async invoke(operation, payload) {
        if (operation === "scan") return { wanted: ["a", "b", "c"].map(movieId => ({ movieId })) };
        seen.push(String((payload as { movieId?: string }).movieId));
        throw new Error("Provider unavailable");
      } });
      for (let i = 0; i < 4; i++) await runAutomaticAcquisition(container, new ReleaseDecisionStore(db), new DownloadJobStore(db), new EventBus(db), 1, undefined, undefined, store);
      expect(seen).toEqual(["a", "b", "c", "a"]);
    });

    // Each first run reads a part of the titles and saves its place. The next run starts there.
    it.each([["upgrade search", 20], ["metadata refresh", 50]] as const)("runs the %s again after its first run", async (job, first) => {
      const library = await new LibraryRepository(db).create({ name: `Films for the ${job}`, kind: "movie", rootPath: join(tmpdir(), job) });
      const ids = Array.from({ length: 51 }, (_, n) => `movie-${String(n).padStart(2, "0")}`);
      await db.insertInto("media_catalog").values(ids.slice(0, 21).map(id => ({ fileId: `file-${id}`, libraryId: library.id, itemKey: id, versionId: "default", path: join(tmpdir(), `${id}.mkv`),
        quality: "1080p", method: "existing", sourceHash: `hash-${id}`, importedAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }))).execute();
      const container = new ServiceContainer();
      container.register({ pluginId: "test.indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => ({}) });
      container.register({ pluginId: "test.metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async () => ({}) });
      let read: string[] = [];
      container.register({ pluginId: "test.movies", capability: "dev.tantalar.capability.automation.movies", async invoke(operation, payload) {
        if (operation === "scan") return { wanted: [] };
        if (operation === "list-movies") return { movies: ids.map(movieId => ({ movieId, destinationLibraryId: library.id })) };
        read.push(String((payload as { movieId: string }).movieId));
        throw new Error("Not needed here");
      } });
      const bus = new EventBus(db);
      const jobs = new Map<string, (run: { runId: string }) => Promise<unknown>>([["upgrade search", () =>
        runUpgradeSearch(db, container, new DownloadJobStore(db), new ReleaseDecisionStore(db), bus, {} as never, "run")]]);
      const scheduler = { declareJob: async (_owner: string, name: string, _when: string, run: never) => { jobs.set(name.replace("-", " "), run); }, applyPolicy: async () => {}, listJobs: async () => [] };
      const stop = await registerLibraryJobs(scheduler as never, { list: async () => [library], get: async () => library } as never, container, bus, db);
      try {
        await jobs.get(job)!({ runId: "run" });
        expect(read).toEqual(ids.slice(0, first));
        read = [];
        await expect(jobs.get(job)!({ runId: "run" })).resolves.toBeTruthy();
        expect(read[0]).toBe(ids[first]);
      } finally {
        await stop();
        await db.deleteFrom("media_catalog").execute();
      }
    });

    it.each([
      ["a file ID, as the upgrade search saves it", "0197c0de-0000-7000-8000-000000000001"],
      ["text that is itself JSON, as the missing media search saves it", '["movie-1","default"]'],
      ["text that looks like a number", "42"],
      ["an object", { at: "2026-12-25", list: [1, "two", null], nested: { text: '{"a":1}' } }],
      ["a list", ["a", 1]],
      ["a number", 42],
      ["false", false],
      ["null", null],
    ])("returns %s unchanged", async (_name, value) => {
      await store.put("test.documents", "value", value);
      expect((await store.get("test.documents", "value"))?.doc).toEqual(value);
    });

    it("reads a position that an earlier version saved", async () => {
      await sql`INSERT INTO plugin_documents (plugin_id, doc_key, doc, updated_at) VALUES ('test.documents', 'saved', ${JSON.stringify("movie-1")}, '2026-12-01T00:00:00.000Z')`.execute(db);
      expect(await store.get("test.documents", "saved")).toEqual({ doc: "movie-1", updatedAt: "2026-12-01T00:00:00.000Z" });
    });
  });
}
