import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Migrator, sql, type Kysely, type Migration } from "kysely";
import { migrate, openDatabase, type Db, type Dialect } from "@tantalar/db";
import { createPostgresDatabase } from "./support/postgres-database.js";

const postgresUrl = process.env.TEST_POSTGRES_URL;

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !postgresUrl)(`0020_visual_flows migration (${dialect})`, () => {
    let db: Kysely<Db>, dropPostgres: (() => Promise<void>) | undefined, directory: string;
    beforeAll(async () => {
      directory = await mkdtemp(join(tmpdir(), "tantalar-flows-migration-"));
      // One new database, not a schema: Kysely tables that another file left in public broke this case.
      if (dialect === "postgres") ({ db, drop: dropPostgres } = await createPostgresDatabase(postgresUrl!, "tantalar_flows"));
      else db = await openDatabase({ dialect, sqlitePath: join(directory, "test.db") });
    });
    afterAll(async () => {
      if (dropPostgres) await dropPostgres();
      else await db?.destroy();
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    it("upgrades the frozen 0019 schema with existing rows, then runs idempotently", async () => {
      // Exact inline migration pairs through 0019, before flows existed.
      const baseline = JSON.parse(await readFile(new URL("./fixtures/schema-0019.json", import.meta.url), "utf8")) as
        Array<{ name: string } & Record<Dialect, string[]>>;
      expect(baseline.at(-1)?.name).toBe("0019_version_release_decisions");
      const migrations: Record<string, Migration> = Object.fromEntries(baseline.map(migration => [migration.name, {
        up: async (connection: Kysely<any>) => {
          for (const statement of migration[dialect]) await sql.raw(statement).execute(connection);
        },
      }]));
      const result = await new Migrator({ db, provider: { getMigrations: async () => migrations } }).migrateToLatest();
      if (result.error) throw result.error;
      const before = (await db.introspection.getTables()).map(table => table.name);
      expect(before).not.toContain("automation_flows");
      expect(before).not.toContain("automation_flow_runs");
      // Existing data must survive the additive migration.
      await db.insertInto("users").values({ id: "u1", username: "admin", passwordHash: "x", role: "admin", createdAt: "2026-12-13", active: 1 }).execute();

      expect(await migrate(db)).toEqual(["0020_visual_flows", "0021_device_tokens", "0022_device_token_protocol"]);

      const tables = await db.introspection.getTables();
      const flows = tables.find(table => table.name === "automation_flows");
      const runs = tables.find(table => table.name === "automation_flow_runs");
      expect(flows?.columns.map(column => column.name).sort()).toEqual([
        "created_at", "created_by", "definition_json", "description", "enabled", "id", "last_run_at", "last_status",
        "name", "schema_version", "trigger_key", "trigger_type", "updated_at",
      ]);
      expect(runs?.columns.map(column => column.name).sort()).toEqual([
        "causation_id", "correlation_id", "duration_ms", "error_summary", "finished_at", "flow_id", "id", "mode",
        "started_at", "status", "steps_json", "trigger_event_id",
      ]);
      expect(flows?.columns.find(column => column.name === "enabled")).toMatchObject({ isNullable: false, hasDefaultValue: true });
      expect((await db.selectFrom("users").selectAll().execute()).map(user => user.username)).toEqual(["admin"]);

      // Defaults: new flows start disabled on schema version 1.
      await db.insertInto("automation_flows").values({ id: "f1", name: "Flow", triggerType: "trigger.event", definitionJson: "{}",
        createdBy: "u1", createdAt: "2026-12-13", updatedAt: "2026-12-13", lastRunAt: null, lastStatus: null }).execute();
      expect(await db.selectFrom("automation_flows").selectAll().executeTakeFirstOrThrow()).toMatchObject({
        enabled: 0, schemaVersion: 1, description: "", triggerKey: "",
      });
      await db.insertInto("automation_flow_runs").values({ id: "r1", flowId: "f1", correlationId: "c1", causationId: null, triggerEventId: null,
        mode: "live", status: "succeeded", startedAt: "2026-12-13", finishedAt: null, durationMs: 4, stepsJson: "[]", errorSummary: null }).execute();
      // Runs need an existing flow and are removed with it.
      await expect(db.insertInto("automation_flow_runs").values({ id: "r2", flowId: "missing", correlationId: "c", causationId: null, triggerEventId: null,
        mode: "live", status: "running", startedAt: "2026-12-13", finishedAt: null, durationMs: null, stepsJson: "[]", errorSummary: null }).execute()).rejects.toThrow();
      await db.deleteFrom("automation_flows").where("id", "=", "f1").execute();
      expect(await db.selectFrom("automation_flow_runs").selectAll().execute()).toEqual([]);

      // Index names exist on both engines.
      const indexes = dialect === "sqlite"
        ? (await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_automation_%'`.execute(db)).rows
        : (await sql<{ name: string }>`SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'idx_automation_%'`.execute(db)).rows;
      expect(indexes.map(index => index.name).sort()).toEqual(["idx_automation_flow_runs_flow_started", "idx_automation_flows_enabled_trigger"]);

      // Idempotent: a second run applies nothing, and re-running the SQL is harmless.
      expect(await migrate(db)).toEqual([]);
    });

    it("re-applies the 0020 statements without error (IF NOT EXISTS)", async () => {
      const source = await readFile(new URL("../packages/db/src/index.ts", import.meta.url), "utf8");
      const block = source.slice(source.indexOf('name: "0020_visual_flows"'));
      const section = block.slice(block.indexOf(`${dialect}: [`), block.indexOf("],", block.indexOf(`${dialect}: [`)));
      const statements = [...section.matchAll(/`([^`]+)`/g)].map(match => match[1]!);
      expect(statements).toHaveLength(4);
      for (const statement of statements) await sql.raw(statement).execute(db);
    });
  });
}
