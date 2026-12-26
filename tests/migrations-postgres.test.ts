import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase, migrate, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { createPostgresDatabase } from "./support/postgres-database.js";

/**
 * Postgres boot behaviour without a server (architecture §11): boot must
 * fail loudly, never degrade silently. The full migration-on-Postgres run
 * needs TEST_POSTGRES_URL (CI sets it, see .github/workflows/ci.yml).
 */
const pgUrl = process.env["TEST_POSTGRES_URL"];

let db: Kysely<Db> | null = null;
let drop: (() => Promise<void>) | undefined;
// Gate on pgUrl, not db: it.skipIf is evaluated during suite definition,
// before beforeAll assigns db (same pattern as bootstrap-postgres-concurrency).
const pgUrlForGate = pgUrl !== undefined;

beforeAll(async () => {
  if (!pgUrl) return;
  // Its own database: another file can migrate the shared one first.
  ({ db, drop } = await createPostgresDatabase(pgUrl, "tantalar_migrations"));
});

afterAll(async () => {
  await drop?.();
});

describe("PostgreSQL migration path (ADR-0009)", () => {
  it.skipIf(!pgUrlForGate)("applies the initial schema and is idempotent", async () => {
    if (!db) return;
    const applied = await migrate(db);
    expect(applied).toContain("0001_initial_schema");
    const again = await migrate(db);
    expect(again.filter((n) => !applied.includes(n))).toEqual([]);
    const users = await db.selectFrom("users").selectAll().limit(0).execute();
    expect(users).toEqual([]);
  });

  it.skipIf(!pgUrlForGate)("0021_device_tokens creates the table, indexes and user cascade", async () => {
    if (!db) return;
    await migrate(db);
    const raw = async (sql: string) =>
      ((await db!.executeQuery({
        sql,
        parameters: [],
        query: { kind: "RawNode", sqlFragments: [sql], parameters: [] },
      } as never)) as unknown as { rows: Array<Record<string, unknown>> }).rows;
    const [applied] = await raw("SELECT name FROM kysely_migration WHERE name = '0021_device_tokens'");
    expect(applied?.["name"]).toBe("0021_device_tokens");
    const columns = await raw(
      "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'device_tokens' ORDER BY ordinal_position",
    );
    expect(columns.map((c) => [c["columnName"], c["isNullable"]])).toEqual([
      ["id", "NO"],
      ["user_id", "NO"],
      ["token_hash", "NO"],
      ["device_id", "NO"],
      ["device_name", "NO"],
      ["client", "NO"],
      ["client_version", "NO"],
      ["created_at", "NO"],
      ["last_seen_at", "NO"],
      ["revoked_at", "YES"],
      ["protocol", "NO"],
    ]);
    const indexes = (await raw("SELECT indexname FROM pg_indexes WHERE tablename = 'device_tokens'")).map(
      (i) => i["indexname"],
    );
    expect(indexes).toEqual(
      expect.arrayContaining(["idx_device_tokens_user_device", "idx_device_tokens_user_revoked"]),
    );
    const fks = await raw(
      "SELECT confdeltype FROM pg_constraint WHERE conrelid = 'device_tokens'::regclass AND contype = 'f'",
    );
    expect(fks.map((f) => f["confdeltype"])).toEqual(["c"]);
    const uniques = await raw(
      "SELECT conname FROM pg_constraint WHERE conrelid = 'device_tokens'::regclass AND contype = 'u'",
    );
    expect(uniques).toHaveLength(1);
  });

  it("fails loudly when the Postgres server is unreachable", async () => {
    await expect(
      openDatabase({
        dialect: "postgres",
        postgresUrl: "postgres://postgres:postgres@127.0.0.1:1/none",
      }),
    ).rejects.toThrow();
  });
});
