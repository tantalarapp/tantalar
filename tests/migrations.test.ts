import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase, type Db } from "@tantalar/db";

let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-db-"));
});

afterAll(async () => {
  try {
    // databases destroyed per-test
  } finally { cleanupTempDirectories(); }
});

describe("dual-engine migrations (ADR-0009)", () => {
  it("applies the initial schema on SQLite and is idempotent", async () => {
    const path = join(dir, "sqlite1.db");
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: path });
    const applied = await migrate(db);
    expect(applied).toContain("0001_initial_schema");
    // Second run: no new migrations.
    const again = await migrate(db);
    expect(again.filter((n) => !applied.includes(n))).toEqual([]);
    // Core tables exist.
    const tables = await db
      .selectFrom("sqlite_master" as never)
      .select("name" as never)
      .execute();
    const names = tables.map((t: unknown) => (t as { name: string }).name);
    for (const t of ["users", "sessions", "api_keys", "events", "scheduler_jobs", "plugin_state"]) {
      expect(names).toContain(t);
    }
    await db.destroy();
  });

  it.each(["0020_visual_flows", "0021_device_tokens"])("fills a missing %s and accepts the next restart", async missing => {
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, missing + ".db") });
    try {
      await migrate(db);
      // 0022 depends on 0021, so this history ends before it.
      await sql.raw("ALTER TABLE device_tokens DROP COLUMN protocol").execute(db);
      await sql`DELETE FROM kysely_migration WHERE name = '0022_device_token_protocol'`.execute(db);
      if (missing === "0020_visual_flows") {
        await sql.raw("DROP TABLE automation_flow_runs").execute(db);
        await sql.raw("DROP TABLE automation_flows").execute(db);
      } else {
        await sql.raw("DROP TABLE device_tokens").execute(db);
      }
      await sql`DELETE FROM kysely_migration WHERE name = ${missing}`.execute(db);
      const statements = readFileSync(new URL("../packages/db/migrations/sqlite/" + missing + ".sql", import.meta.url), "utf8");
      for (const statement of statements.split(";").filter(part => part.trim())) await sql.raw(statement).execute(db);
      expect(await migrate(db)).toEqual(["0022_device_token_protocol"]);
      expect(await migrate(db)).toEqual([]);
      const names = (await db.introspection.getTables()).map(table => table.name);
      expect(names).toEqual(expect.arrayContaining(["automation_flows", "automation_flow_runs", "device_tokens"]));
    } finally { await db.destroy(); }
  });

  it("0021_device_tokens creates the table, its indexes and the user cascade", async () => {
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "device-tokens.db") });
    const applied = await migrate(db);
    expect(applied).toContain("0021_device_tokens");
    expect(applied).not.toContain("0020_other_feature");
    const raw = async (sql: string) =>
      ((await db.executeQuery({
        sql,
        parameters: [],
        query: { kind: "RawNode", sqlFragments: [sql], parameters: [] },
      } as never)) as unknown as { rows: Array<Record<string, unknown>> }).rows;
    const columns = await raw("PRAGMA table_info(device_tokens)");
    expect(columns.map((c) => [c["name"], c["notnull"]])).toEqual([
      ["id", 0],
      ["user_id", 1],
      ["token_hash", 1],
      ["device_id", 1],
      ["device_name", 1],
      ["client", 1],
      ["client_version", 1],
      ["created_at", 1],
      ["last_seen_at", 1],
      ["revoked_at", 0],
      ["protocol", 1],
    ]);
    const indexes = (await raw("PRAGMA index_list(device_tokens)")).map((i) => i["name"]);
    expect(indexes).toEqual(
      expect.arrayContaining(["idx_device_tokens_user_device", "idx_device_tokens_user_revoked"]),
    );
    const unique = (await raw("PRAGMA index_list(device_tokens)")).filter((i) => i["unique"] === 1 && i["origin"] === "u");
    expect(unique).toHaveLength(1);
    const fks = await raw("PRAGMA foreign_key_list(device_tokens)");
    expect(fks.map((f) => [f["table"], f["from"], f["to"], f["onDelete"]])).toEqual([["users", "user_id", "id", "CASCADE"]]);
    await db.destroy();
  });

  it("SQLite runs in WAL mode", async () => {
    const path = join(dir, "wal.db");
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: path });
    // Kysely raw-node execution returns rows via the driver; PRAGMA results
    // come back as an array-like row with the column named journal_mode.
    const result = (await db.executeQuery({
      sql: "PRAGMA journal_mode",
      parameters: [],
      query: { kind: "RawNode", sqlFragments: ["PRAGMA journal_mode"], parameters: [] },
    } as never)) as unknown as { rows: Array<Record<string, string>> };
    const first = result.rows?.[0] ?? (result as unknown as Array<Record<string, string>>)[0];
    const mode = Object.values(first ?? {})[0];
    expect(String(mode).toLowerCase()).toBe("wal");
    await db.destroy();
  });
});
