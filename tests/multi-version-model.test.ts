import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Migrator, sql, type Kysely, type Migration } from "kysely";
import { DownloadJobStore, MediaCatalogRepository, ReleaseDecisionStore, migrate, openDatabase, type Db, type Dialect } from "@tantalar/db";
import { createPostgresDatabase } from "./support/postgres-database.js";

const postgresUrl = process.env.TEST_POSTGRES_URL;

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !postgresUrl)(`multi-version migration (${dialect})`, () => {
    let db: Kysely<Db>, dropPostgres: (() => Promise<void>) | undefined, directory: string;
    beforeAll(async () => {
      directory = await mkdtemp(join(tmpdir(), "tantalar-version-model-"));
      if (dialect === "postgres") ({ db, drop: dropPostgres } = await createPostgresDatabase(postgresUrl!, "tantalar_versions"));
      else db = await openDatabase({ dialect, sqlitePath: join(directory, "test.db") });
    });
    afterAll(async () => {
      await (dropPostgres ? dropPostgres() : db?.destroy());
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    it("upgrades the frozen main schema with existing rows, then runs idempotently", async () => {
      // Exact inline migration pairs of the published alpha schema (0001..0017).
      const baseline = JSON.parse(await readFile(new URL("./fixtures/schema-0017.json", import.meta.url), "utf8")) as
        Array<{ name: string } & Record<Dialect, string[]>>;
      const migrations: Record<string, Migration> = Object.fromEntries(baseline.map(migration => [migration.name, {
        up: async (connection: Kysely<any>) => {
          for (const statement of migration[dialect]) await sql.raw(statement).execute(connection);
        },
      }]));
      const result = await new Migrator({ db, provider: { getMigrations: async () => migrations } }).migrateToLatest();
      if (result.error) throw result.error;
      const tables = await db.introspection.getTables();
      for (const name of ["media_catalog", "download_jobs"]) {
        expect(tables.find(table => table.name === name)?.columns.map(column => column.name)).not.toContain("version_id");
      }
      await db.insertInto("libraries").values({ id: "movies", name: "Movies", rootPath: directory, kind: "movie", enabled: 1,
        createdAt: "2026-10-27", updatedAt: "2026-10-27" }).execute();
      await db.insertInto("media_catalog").values({ fileId: "old-file", libraryId: "movies", itemKey: "movie-old", path: "/old.mkv",
        quality: "1080p", method: "copy", sourceHash: "old-hash", importedAt: "2026-10-27", updatedAt: "2026-10-27" }).execute();
      await db.insertInto("download_jobs").values({ jobId: "old-job", itemKey: "movie-old", title: "Old Movie", source: "usenet",
        providerPluginId: "fixture", providerJobId: "old-provider-job", state: "queued", progressPercent: 0, sizeBytes: 1,
        receivedBytes: 0, etaAt: null, warnings: "[]", retryCount: 0, sourceRef: `sha256:${"a".repeat(64)}`,
        failureReason: null, removed: 0, priority: 0, importHandoffPath: null, correlationId: null,
        createdAt: "2026-10-27", updatedAt: "2026-10-27" }).execute();
      await db.insertInto("release_decisions").values({ decisionId: "old-decision", itemKey: "movie-old", mode: "automatic",
        outcome: "accepted", guid: "old-guid", title: "Old Movie", reasons: "[]", overridden: 0, blocked: 0, decidedAt: "2026-10-27" }).execute();
      // Later migrations (0020+) also apply; the multi-version pair must be the first two.
      expect((await migrate(db)).slice(0, 2)).toEqual(["0018_multi_version_media", "0019_version_release_decisions"]);
      for (const table of (await db.introspection.getTables()).filter(table => ["media_catalog", "download_jobs"].includes(table.name))) {
        const column = table.columns.find(column => column.name === "version_id");
        expect(column?.isNullable).toBe(false);
        expect(column?.hasDefaultValue).toBe(true);
      }
      expect(await new DownloadJobStore(db).get("old-job")).toMatchObject({ versionId: "default", itemKey: "movie-old" });
      expect(await new MediaCatalogRepository(db).get("old-file")).toMatchObject({ versionId: "default", quality: "1080p" });
      expect((await db.selectFrom("release_decisions").selectAll().where("decisionId", "=", "old-decision").executeTakeFirstOrThrow()).versionId).toBe("default");
      const decisionsColumn = (await db.introspection.getTables()).find(table => table.name === "release_decisions")?.columns.find(column => column.name === "version_id");
      expect(decisionsColumn).toMatchObject({ isNullable: false, hasDefaultValue: true });
      expect(await migrate(db)).toEqual([]);
      expect((await new DownloadJobStore(db).get("old-job"))?.versionId).toBe("default");
      expect((await new MediaCatalogRepository(db).get("old-file"))?.versionId).toBe("default");
    });

    it("allows different active versions and keeps each version idempotent", async () => {
      const store = new DownloadJobStore(db);
      const input = { itemKey: "movie-new", title: "New Movie", source: "torrent" as const, providerPluginId: "fixture",
        sourceRef: `sha256:${"b".repeat(64)}` };
      const first = await store.create({ ...input, providerJobId: "1080", versionId: "1080p" });
      const second = await store.create({ ...input, providerJobId: "2160", versionId: "4k" });
      expect(first.created).toBe(true);
      expect(second.created).toBe(true);
      expect(first.record.versionId).toBe("1080p");
      expect(second.record.versionId).toBe("4k");
      expect((await store.create({ ...input, providerJobId: "duplicate", versionId: "4k" })).record.jobId).toBe(second.record.jobId);
      const row = await db.selectFrom("download_jobs").selectAll().where("jobId", "=", second.record.jobId).executeTakeFirstOrThrow();
      await expect(db.insertInto("download_jobs").values({ ...row, jobId: "duplicate", providerJobId: "unique" }).execute()).rejects.toThrow();
      expect((await store.findActive(input.itemKey, input.source, "1080p"))?.jobId).toBe(first.record.jobId);
      expect(await store.findActive(input.itemKey, input.source)).toBeNull();
      const legacy = await store.create({ ...input, providerJobId: "default" });
      expect(legacy.record.versionId).toBe("default");
      expect((await store.create({ ...input, providerJobId: "default-again" })).created).toBe(false);
      await store.remove(second.record.jobId);
      expect((await store.create({ ...input, providerJobId: "replacement", versionId: "4k" })).created).toBe(true);
    });

    it("replaces a failed or cancelled job, never an active one, and keeps it in the history", async () => {
      const store = new DownloadJobStore(db);
      const input = { itemKey: "movie-again", title: "Again", source: "usenet" as const, providerPluginId: "fixture",
        sourceRef: `sha256:${"c".repeat(64)}` };
      const other = await store.create({ ...input, providerJobId: "again-4k", versionId: "4k" });
      await store.markFailed(other.record.jobId, "incomplete");
      const first = await store.create({ ...input, providerJobId: "again-1" });
      expect((await store.create({ ...input, providerJobId: "again-2" })).created).toBe(false);
      await store.markFailed(first.record.jobId, "incomplete");

      // The same download of the same client starts its entry again.
      expect(await store.create({ ...input, providerJobId: "again-1" })).toMatchObject({ created: false,
        record: { jobId: first.record.jobId, state: "queued", failureReason: null, retryCount: 1 } });
      await store.markFailed(first.record.jobId, "incomplete");
      // A failed insert keeps the old entry in the queue.
      await expect(store.create({ ...input, providerJobId: "again-4k" })).rejects.toThrow();
      expect((await store.findActive(input.itemKey, input.source))?.jobId).toBe(first.record.jobId);

      const second = await store.create({ ...input, providerJobId: "again-2", sourceRef: `sha256:${"d".repeat(64)}` });
      expect(second).toMatchObject({ created: true, replaced: { jobId: first.record.jobId } });
      expect(await store.get(first.record.jobId)).toMatchObject({ removed: true, state: "failed", failureReason: "incomplete" });
      expect(await store.failedSourceRefs(input.itemKey)).toEqual([]);

      await db.updateTable("download_jobs").set({ state: "cancelled" }).where("jobId", "=", second.record.jobId).execute();
      expect((await store.failedSourceRefs(input.itemKey)).sort()).toEqual([input.sourceRef, `sha256:${"d".repeat(64)}`]);
      expect(await store.create({ ...input, providerJobId: "again-3" })).toMatchObject({ created: true, replaced: { jobId: second.record.jobId } });
      expect(await store.get(other.record.jobId)).toMatchObject({ removed: false, state: "failed" });
    });

    it("does not count a failure from before a person allowed the release again", async () => {
      const store = new DownloadJobStore(db);
      const decisions = new ReleaseDecisionStore(db);
      const input = { itemKey: "movie-allowed", title: "Allowed", source: "usenet" as const, providerPluginId: "fixture", sourceRef: `sha256:${"e".repeat(64)}` };
      const first = await store.create({ ...input, providerJobId: "allowed-1" });
      await store.markFailed(first.record.jobId, "incomplete");
      const other = await store.create({ ...input, providerJobId: "allowed-2", sourceRef: `sha256:${"f".repeat(64)}` });
      await store.markFailed(other.record.jobId, "incomplete");
      const block = await decisions.block({ guid: "queue:allowed", itemKey: input.itemKey, reason: "Removed from Downloads" });
      const failed = async () => {
        const allowed = await decisions.allowedAgain(input.itemKey);
        return (await store.failedSourceRefs(input.itemKey, "default", ref => ref === input.sourceRef ? allowed.get("queue:allowed") : undefined)).sort();
      };
      expect(await failed()).toEqual([input.sourceRef, other.record.sourceRef]);
      expect(await decisions.allowAgain(block)).toBe(true);
      expect(await decisions.allowAgain(block)).toBe(false);
      expect(await decisions.activeBlocks(input.itemKey)).toEqual([]);
      expect(await failed()).toEqual([other.record.sourceRef]);
    });

    it("round trips catalog version IDs and defaults legacy callers", async () => {
      const catalog = new MediaCatalogRepository(db);
      const input = { libraryId: "movies", itemKey: "movie-new", path: "/new.mkv", quality: "1080p", method: "copy" as const, sourceHash: "new-hash" };
      const legacy = await catalog.put(input);
      expect(legacy.record.versionId).toBe("default");
      const custom = await catalog.put({ ...input, path: "/new-4k.mkv", sourceHash: "4k-hash", versionId: "4k" });
      expect((await catalog.get(custom.record.fileId))?.versionId).toBe("4k");
      expect((await catalog.findByItemKey("movie-new")).map(row => row.versionId)).toEqual(["default", "4k"]);
      expect((await catalog.listByLibrary("movies")).map(row => row.versionId)).toContain("4k");
      expect((await catalog.put({ ...input, path: "/new-4k.mkv", sourceHash: "4k-hash" })).record.versionId).toBe("4k");
    });
  });
}
