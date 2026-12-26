import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { openDatabase, type Db } from "@tantalar/db";

/**
 * A new, empty PostgreSQL database for one test, dropped by drop().
 *
 * Use a database, not a schema: Kysely 0.28 finds its own migration tables in
 * any schema when no migration schema is set. Tables that another test file
 * left in public then make a schema-scoped run fail with
 * `relation "kysely_migration_lock" does not exist`.
 * Needs the CREATEDB right. Normal DROP waits for closing pool connections.
 * FORCE can interrupt those clients and emit an unhandled 57P01 after the test.
 * A killed run leaves a `<prefix>_<uuid>` database behind.
 */
export async function createPostgresDatabase(postgresUrl: string, prefix: string): Promise<{ db: Kysely<Db>; drop(): Promise<void> }> {
  const name = `${prefix}_${randomUUID().replaceAll("-", "")}`;
  const root = await openDatabase({ dialect: "postgres", postgresUrl });
  const remove = async () => {
    try { await sql.raw(`DROP DATABASE IF EXISTS ${name}`).execute(root); } finally { await root.destroy(); }
  };
  let db: Kysely<Db>;
  try {
    await sql.raw(`CREATE DATABASE ${name}`).execute(root);
    const url = new URL(postgresUrl);
    url.pathname = `/${name}`;
    db = await openDatabase({ dialect: "postgres", postgresUrl: url.toString() });
  } catch (error) {
    await remove();
    throw error;
  }
  const drop = async () => { try { await db.destroy(); } finally { await remove(); } };
  try {
    // openDatabase probes the pool directly. Kysely only destroys an initialized driver.
    await sql`SELECT 1`.execute(db);
  } catch (error) {
    await drop();
    throw error;
  }
  return { db, drop };
}
