import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { boot } from "../apps/server/src/kernel.js";

it("refuses a stale WAL from another disk before changing the current database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tantalar-split-storage-"));
  const path = join(dir, "tantalar.db");
  try {
    // A pooled share can reveal an older log after a clean shutdown removes the current log.
    const db = new Database(path);
    let stale: Buffer;
    try {
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE library (name TEXT); CREATE TABLE catalog (title TEXT)");
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.exec("INSERT INTO library VALUES ('first')");
      stale = await readFile(path + "-wal");
      // Reuse the old page as an index. quick_check can miss this inconsistent index.
      db.exec("DROP TABLE library; CREATE INDEX titles ON catalog(title); INSERT INTO catalog VALUES ('later')");
    } finally { db.close(); }
    const current = await readFile(path);
    await writeFile(path + "-wal", stale);

    await expect(boot({
      skipConfigPlugins: true, env: {},
      cliOverrides: { database: { dialect: "sqlite", sqlite: { path } } },
    }).then(kernel => kernel.shutdown())).rejects.toThrow(/integrity|inconsistent|corrupt/i);
    expect(await readFile(path)).toEqual(current);
    expect(await readFile(path + "-wal")).toEqual(stale);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
