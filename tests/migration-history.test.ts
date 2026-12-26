import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Migrator, sql, type Kysely, type Migration } from "kysely";
import { migrate, openDatabase, type Db, type Dialect } from "@tantalar/db";
import { createPostgresDatabase } from "./support/postgres-database.js";

/**
 * Historical migration histories that real installations can hold, checked
 * against the current runner on both engines (ADR-0009). Each case seeds a
 * frozen schema, writes a known kysely_migration order, then boots migrate().
 *
 * Verified with Kysely 0.28.17 (lockfile; package range ^0.28.0). The out-of-order
 * fallback in migrate() matches Kysely's exact "corrupted migrations" text.
 * Limits: the seeds are synthetic. Kysely applies each seed in name order and
 * the test then rewrites the history timestamps, always in ISO format, which is
 * the only format Kysely and the deployment SQL files write. PostgreSQL cases
 * need the createPostgresDatabase() rights (see tests/support/postgres-database.ts).
 */
const postgresUrl = process.env.TEST_POSTGRES_URL;

type Step = { name: string } & Record<Dialect, string[]>;
const fixture = (file: string) => JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8")) as Step[];
const sqlFile = (name: string): Step => {
  // The 0020 and 0021 schema statements are identical for both engines in packages/db/src/index.ts.
  // The deployment file also records its own history row: seed() records history instead.
  const statements = readFileSync(new URL(`../packages/db/migrations/sqlite/${name}.sql`, import.meta.url), "utf8")
    .split(";").map(part => part.trim()).filter(part => part && !part.startsWith("INSERT INTO kysely_migration"));
  return { name, sqlite: statements, postgres: statements };
};
/** v0.0.1-alpha.0 and v0.0.1-alpha.1 (published) share this schema: 0001..0017. */
const released = fixture("schema-0017.json");
/** The last schema before Flows and Jellyfin tokens: 0001..0019. */
const beforeFlows = fixture("schema-0019.json");
const flows = sqlFile("0020_visual_flows");
const tokens = sqlFile("0021_device_tokens");
const named = (name: string) => beforeFlows.find(step => step.name === name)!;
const upTo = (name: string) => beforeFlows.slice(0, beforeFlows.findIndex(step => step.name === name) + 1);
const unknown = (name: string): Step => ({ name, sqlite: [], postgres: [] });

it("seeds 0020 and 0021 with the same statements as the inline migration array on both engines", () => {
  const source = readFileSync(new URL("../packages/db/src/index.ts", import.meta.url), "utf8");
  const normalise = (statement: string) => statement.replace(/\s+/g, " ").trim();
  for (const step of [flows, tokens]) {
    const block = source.slice(source.indexOf(`name: "${step.name}"`));
    for (const engine of ["sqlite", "postgres"] as const) {
      const start = block.indexOf(`${engine}: [`);
      const inline = [...block.slice(start, block.indexOf("],", start)).matchAll(/`([^`]+)`/g)].map(match => normalise(match[1]!));
      expect(step[engine].map(normalise)).toEqual(inline);
    }
  }
});

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !postgresUrl)(`historical migration histories (${dialect})`, () => {
    let db: Kysely<Db>, dropPostgres: (() => Promise<void>) | undefined, directory: string | undefined;

    beforeEach(async () => {
      if (dialect === "postgres") {
        ({ db, drop: dropPostgres } = await createPostgresDatabase(postgresUrl!, "tantalar_history"));
      } else {
        directory = await mkdtemp(join(tmpdir(), "tantalar-migration-history-"));
        db = await openDatabase({ dialect, sqlitePath: join(directory, "history.db") });
      }
    });
    afterEach(async () => {
      if (dropPostgres) await dropPostgres();
      else await db?.destroy();
      dropPostgres = undefined;
      if (directory) await rm(directory, { recursive: true, force: true });
      directory = undefined;
    });

    /** Apply the steps, then record them in the given order with distinct past timestamps. */
    async function seed(steps: Step[]): Promise<void> {
      const migrations: Record<string, Migration> = Object.fromEntries(steps.map(step => [step.name, {
        up: async (connection: Kysely<any>) => {
          for (const statement of step[dialect]) await sql.raw(statement).execute(connection);
        },
      }]));
      const result = await new Migrator({ db, provider: { getMigrations: async () => migrations } }).migrateToLatest();
      if (result.error) throw result.error;
      for (const [index, step] of steps.entries()) {
        const timestamp = new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString();
        await sql`UPDATE kysely_migration SET timestamp = ${timestamp} WHERE name = ${step.name}`.execute(db);
      }
    }
    /** History in the order Kysely 0.28 reads it: parsed timestamp, then name. */
    const history = async () =>
      (await sql<{ name: string; timestamp: string }>`SELECT name, timestamp FROM kysely_migration`.execute(db)).rows
        .sort((a, b) => a.timestamp === b.timestamp ? a.name.localeCompare(b.name) : Date.parse(a.timestamp) - Date.parse(b.timestamp));
    // migrate() creates the unused kysely_migrations table before Kysely checks the history.
    const tables = async () => (await db.introspection.getTables()).map(table => table.name).filter(name => name !== "kysely_migrations").sort();
    const columns = async (table: string) =>
      (await db.introspection.getTables()).find(entry => entry.name === table)?.columns.map(column => column.name) ?? [];
    /** The boot fails, and neither the history nor the table set changes. */
    async function expectRejected(pattern: RegExp): Promise<void> {
      const before = { history: await history(), tables: await tables() };
      await expect(migrate(db)).rejects.toThrow(pattern);
      expect({ history: await history(), tables: await tables() }).toEqual(before);
    }

    it("upgrades the published alpha schema (0001..0017) in order and restarts cleanly", async () => {
      await seed(released);
      const later = ["0018_multi_version_media", "0019_version_release_decisions", "0020_visual_flows", "0021_device_tokens", "0022_device_token_protocol"];
      expect(await migrate(db)).toEqual(later);
      expect(await migrate(db)).toEqual([]);
      expect((await history()).map(row => row.name).slice(-5)).toEqual(later);
    });

    it("upgrades an out-of-order history (0021 before 0020), keeps its rows and accepts later restarts", async () => {
      await seed([...beforeFlows, tokens]);
      await sql`INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'admin', 'x', 'admin', '2026-12-10')`.execute(db);
      await sql`INSERT INTO device_tokens (id, user_id, token_hash, device_id, device_name, client, client_version, created_at, last_seen_at)
        VALUES ('t1', 'u1', 'hash', 'd1', 'TV', 'Jellyfin', '10.10', '2026-12-10', '2026-12-10')`.execute(db);

      expect(await migrate(db)).toEqual(["0020_visual_flows", "0022_device_token_protocol"]);
      expect(await migrate(db)).toEqual([]);
      expect(await migrate(db)).toEqual([]);

      expect((await history()).map(row => row.name).slice(-4))
        .toEqual(["0019_version_release_decisions", "0021_device_tokens", "0020_visual_flows", "0022_device_token_protocol"]);
      expect(await tables()).toEqual(expect.arrayContaining(["automation_flow_runs", "automation_flows", "device_tokens"]));
      expect((await sql<{ id: string }>`SELECT id FROM device_tokens`.execute(db)).rows).toEqual([{ id: "t1" }]);
      // A device that signed in before Emby support is a Jellyfin device.
      expect((await sql<{ protocol: string }>`SELECT protocol FROM device_tokens`.execute(db)).rows).toEqual([{ protocol: "jellyfin" }]);
    });

    it("rejects a gap before 0021 (0019 never applied)", async () => {
      await seed([...upTo("0018_multi_version_media"), tokens]);
      await expectRejected(/expected previously executed migration 0021_device_tokens to be at index 17/);
      expect(await columns("release_decisions")).not.toContain("version_id");
    });

    it("rejects the published alpha schema followed directly by 0021", async () => {
      await seed([...released, tokens]);
      await expectRejected(/expected previously executed migration 0021_device_tokens to be at index 16/);
      expect(await tables()).not.toContain("automation_flows");
    });

    it("rejects 0021 recorded before an earlier migration that is not 0020", async () => {
      await seed([...upTo("0018_multi_version_media"), tokens, named("0019_version_release_decisions")]);
      await expectRejected(/expected previously executed migration 0021_device_tokens to be at index 17/);
      expect(await tables()).not.toContain("automation_flows");
    });

    it("rejects any other out-of-order pair", async () => {
      await seed([...upTo("0017_job_run_context"), named("0019_version_release_decisions"), named("0018_multi_version_media")]);
      await expectRejected(/expected previously executed migration 0019_version_release_decisions to be at index 16/);
    });

    it("rejects a recorded migration that this version does not have", async () => {
      await seed([...beforeFlows, unknown("0020_other_feature")]);
      await expectRejected(/previously executed migration 0020_other_feature is missing/);
      expect(await tables()).not.toContain("device_tokens");
    });
  });
}
