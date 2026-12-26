import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { join } from "node:path";
import Database from "better-sqlite3";
import { boot } from "../apps/server/src/kernel.js";
import { Backups } from "../apps/server/src/backups.js";
import {
  StoragePreflightError, assertSqliteStorage, checkStorage, filesystemIssues, lockedFiles, mountFor, preflightSqlite,
} from "../apps/server/src/storage-check.js";
import { SecretStore } from "../apps/server/src/secret-store.js";

vi.mock(import("node:fs/promises"), async (original) => {
  const fs = await original();
  return { ...fs, statfs: vi.fn(fs.statfs) };
});

const sqliteModule = createRequire(import.meta.url).resolve("better-sqlite3");

/**
 * A separate process that opens the database and runs `body` (JavaScript with
 * `db` in scope). It prints "ready" after `body`; a writer loop may follow.
 */
async function sqliteProcess(path: string, body: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", `
    const Database = require(${JSON.stringify(sqliteModule)});
    const db = new Database(${JSON.stringify(path)});
    ${body}
  `], { stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  child.stdout!.on("data", (chunk) => { output += String(chunk); });
  await new Promise<void>((resolveReady, reject) => {
    child.once("exit", (code) => reject(new Error(`writer exited early with ${code}`)));
    child.stdout!.on("data", () => { if (output.includes("ready")) resolveReady(); });
  });
  child.removeAllListeners("exit");
  return child;
}

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); } });
function tempDir() { const dir = mkdtempSync(join(tmpdir(), "tantalar-storage-")); dirs.push(dir); return dir; }

/** Hash, size and mtime of every file in the folder: proves originals are untouched. */
function snapshot(dir: string) {
  return Object.fromEntries(readdirSync(dir).sort().map((name) => {
    const path = join(dir, name);
    const info = statSync(path);
    return [name, info.isFile() ? { sha: createHash("sha256").update(readFileSync(path)).digest("hex"), size: info.size, mtime: info.mtimeMs } : "dir"];
  }));
}

const codes = (result: { issues: Array<{ code: string }> }) => result.issues.map((issue) => issue.code);

/** A database with live WAL frames, copied as a crash would leave it. */
function crashCopyWithWal(dir: string, name = "live.db") {
  const source = join(tempDir(), "source.db");
  const db = new Database(source);
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('a'), ('b');");
  copyFileSync(source, join(dir, name));
  copyFileSync(`${source}-wal`, join(dir, `${name}-wal`));
  db.close();
  return join(dir, name);
}

/** An older -wal file from another disk beside a newer database. */
function staleWalFixture(dir: string, name = "live.db") {
  const path = join(dir, name);
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE a(v TEXT); CREATE TABLE b(v TEXT);");
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("INSERT INTO a VALUES ('old')");
  const oldWal = readFileSync(`${path}-wal`);
  db.exec("DROP TABLE a; CREATE INDEX bidx ON b(v); INSERT INTO b VALUES ('kept');");
  db.close();
  expect(existsSync(`${path}-wal`)).toBe(false);
  writeFileSync(`${path}-wal`, oldWal);
  return path;
}

describe("storage check contract", () => {
  it("accepts a clean new install without creating anything", async () => {
    const dir = tempDir();
    const path = join(dir, "nested", "tantalar.db");
    const result = await preflightSqlite(path);
    expect(result.status).not.toBe("error");
    expect(result.freeBytes).toBeGreaterThan(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("reports a healthy running WAL database with the exact contract shape and no paths", async () => {
    const dir = tempDir();
    const path = join(dir, "live.db");
    const db = new Database(path);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('x');");
    const before = snapshot(dir);
    const result = await checkStorage(path);
    const after = snapshot(dir);
    db.close();
    expect(Object.keys(result).sort()).toEqual(["dialect", "freeBytes", "issues", "status"]);
    expect(result.dialect).toBe("sqlite");
    expect(codes(result)).not.toContain("sqlite_wal_inactive");
    expect(result.status).not.toBe("error");
    for (const issue of result.issues) expect(Object.keys(issue).sort()).toEqual(["code", "message", "remedy"]);
    expect(JSON.stringify(result)).not.toContain(dir);
    expect(after).toEqual(before);
  });

  it("warns at run time when WAL is not active", async () => {
    const dir = tempDir();
    const path = join(dir, "rollback.db");
    const db = new Database(path);
    db.exec("CREATE TABLE t(v TEXT)");
    db.close();
    expect(codes(await checkStorage(path))).toContain("sqlite_wal_inactive");
    // A rollback-mode file at boot is normal: openDatabase switches it to WAL.
    expect(codes(await preflightSqlite(path))).not.toContain("sqlite_wal_inactive");
  });
});

describe("boot preflight", () => {
  it("passes a healthy database with live WAL frames and leaves every file untouched", async () => {
    const dir = tempDir();
    const path = crashCopyWithWal(dir);
    const before = snapshot(dir);
    const result = await preflightSqlite(path);
    expect(result.status).not.toBe("error");
    expect(snapshot(dir)).toEqual(before);
    const db = new Database(path);
    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 2 });
    db.close();
  });

  it("checks a cleanly closed WAL database in place without changing or deleting files", async () => {
    const dir = tempDir();
    const path = join(dir, "clean.db");
    const db = new Database(path);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('x');");
    db.close();
    const before = snapshot(dir);
    expect(Object.keys(before)).toEqual(["clean.db"]);
    expect((await preflightSqlite(path)).status).not.toBe("error");
    const after = snapshot(dir);
    expect(after["clean.db"]).toEqual(before["clean.db"]);
    // A read-only open of a WAL file leaves empty sidecars for SQLite to reuse.
    expect(Object.keys(after).filter((name) => name !== "clean.db").every((name) => name === "clean.db-wal" || name === "clean.db-shm")).toBe(true);
    expect((after["clean.db-wal"] as { size: number } | undefined)?.size ?? 0).toBe(0);
  });

  it("reports a missing live database at run time but accepts it at boot as a new install", async () => {
    const dir = tempDir();
    expect(codes(await checkStorage(join(dir, "gone.db")))).toContain("sqlite_missing");
    expect((await checkStorage(join(dir, "gone.db"))).status).toBe("error");
    expect(codes(await preflightSqlite(join(dir, "gone.db")))).not.toContain("sqlite_missing");
  });

  it("rejects a stale WAL from another disk with integrity_check and changes no file", async () => {
    const dir = tempDir();
    const path = staleWalFixture(dir);
    const before = snapshot(dir);
    const result = await preflightSqlite(path);
    expect(result.status).toBe("error");
    expect(codes(result)).toContain("sqlite_integrity_failed");
    expect(result.issues.find((issue) => issue.code === "sqlite_integrity_failed")?.remedy).toMatch(/did not change any file/);
    expect(snapshot(dir)).toEqual(before);
  });

  it("rejects a -wal file without its database and does not create an empty database", async () => {
    const dir = tempDir();
    const source = crashCopyWithWal(tempDir());
    copyFileSync(`${source}-wal`, join(dir, "tantalar.db-wal"));
    writeFileSync(join(dir, "tantalar.db-shm"), Buffer.alloc(32768));
    const before = snapshot(dir);
    const result = await preflightSqlite(join(dir, "tantalar.db"));
    expect(codes(result)).toContain("sqlite_orphan_sidecar");
    expect(result.status).toBe("error");
    expect(snapshot(dir)).toEqual(before);
  });

  it("rejects an empty database file beside a -wal file with data", async () => {
    const dir = tempDir();
    const source = crashCopyWithWal(tempDir());
    writeFileSync(join(dir, "tantalar.db"), "");
    copyFileSync(`${source}-wal`, join(dir, "tantalar.db-wal"));
    expect(codes(await preflightSqlite(join(dir, "tantalar.db")))).toContain("sqlite_orphan_sidecar");
  });

  it("rejects a file that is not SQLite", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "tantalar.db"), Buffer.alloc(4096, 7));
    expect(codes(await preflightSqlite(join(dir, "tantalar.db")))).toEqual(expect.arrayContaining(["sqlite_not_database"]));
  });

  it("rejects a corrupt database with a valid header", async () => {
    const dir = tempDir();
    const path = join(dir, "tantalar.db");
    const db = new Database(path);
    db.exec("CREATE TABLE t(v TEXT); CREATE INDEX ti ON t(v);");
    const insert = db.prepare("INSERT INTO t VALUES (?)");
    db.transaction(() => { for (let index = 0; index < 2000; index += 1) insert.run(`value-${index}-${"x".repeat(40)}`); })();
    db.close();
    const bytes = readFileSync(path);
    bytes.fill(0xab, 4096 * 3 + 50, 4096 * 3 + 400);
    writeFileSync(path, bytes);
    const before = snapshot(dir);
    const result = await preflightSqlite(path);
    expect(codes(result)).toContain("sqlite_integrity_failed");
    expect(snapshot(dir)).toEqual(before);
  });

  it("rejects a -wal file with a different page size or beside a rollback-mode database", async () => {
    const dir = tempDir();
    const path = crashCopyWithWal(dir);
    const wal = readFileSync(`${path}-wal`);
    wal.writeUInt32BE(8192, 8);
    writeFileSync(`${path}-wal`, wal);
    expect(codes(await preflightSqlite(path))).toContain("sqlite_wal_mismatch");

    const other = tempDir();
    const rollback = join(other, "tantalar.db");
    const db = new Database(rollback);
    db.exec("CREATE TABLE t(v TEXT)");
    db.close();
    copyFileSync(`${crashCopyWithWal(tempDir())}-wal`, `${rollback}-wal`);
    expect(codes(await preflightSqlite(rollback))).toContain("sqlite_wal_mismatch");
  });

  it("rejects incompatible paths", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "folder.db"));
    expect(codes(await preflightSqlite(join(dir, "folder.db")))).toContain("sqlite_path_not_file");
    writeFileSync(join(dir, "plain"), "x");
    expect(codes(await preflightSqlite(join(dir, "plain", "tantalar.db")))).toContain("sqlite_directory_invalid");
  });

  it.skipIf(process.getuid?.() === 0)("rejects a folder that the server cannot write", async () => {
    const dir = tempDir();
    const path = crashCopyWithWal(dir);
    chmodSync(dir, 0o500);
    try {
      expect(codes(await preflightSqlite(path))).toContain("storage_not_writable");
    } finally { chmodSync(dir, 0o700); }
  });

  it("throws an actionable error without paths from the boot guard", async () => {
    const dir = tempDir();
    const path = staleWalFixture(dir);
    const logged: string[] = [];
    const error = await assertSqliteStorage(path, { warn: () => undefined, error: (_details, message) => logged.push(message) }).catch((caught) => caught);
    expect(error).toBeInstanceOf(StoragePreflightError);
    expect(error.message).toMatch(/sqlite_integrity_failed/);
    expect(error.message).not.toContain(dir);
    expect(error.result.status).toBe("error");
    expect(logged).toHaveLength(1);
  });
});

describe("kernel boot", () => {
  it("refuses to boot, migrate or apply a pending import over a stale WAL", async () => {
    const dir = tempDir();
    const path = staleWalFixture(dir, "boot.db");
    writeFileSync(join(dir, "configuration.pending.json"), "{}");
    const before = snapshot(dir);
    await expect(boot({
      skipConfigPlugins: true, env: {},
      cliOverrides: { server: { port: 0 }, database: { dialect: "sqlite", sqlite: { path } }, plugins: { requiredCapabilities: [] } },
    })).rejects.toBeInstanceOf(StoragePreflightError);
    expect(snapshot(dir)).toEqual(before);
  });
});

describe("pending configuration import", () => {
  it("applies after the operator moves a damaged live database away, as the remedy says", async () => {
    const dir = tempDir();
    const path = join(dir, "boot.db");
    const options = { skipConfigPlugins: true, env: {}, cliOverrides: { server: { port: 0 }, database: { dialect: "sqlite", sqlite: { path } }, plugins: { requiredCapabilities: [] } } };
    const kernel = await boot(options);
    await kernel.auth.createInitialAdmin("saved-admin", "saved-password-1");
    const backups = new Backups(kernel.db, dir, path, kernel.config.config, kernel.scheduler);
    await backups.stage(await backups.snapshot());
    await kernel.shutdown();
    mkdirSync(join(dir, "damaged"));
    for (const name of readdirSync(dir).filter((name) => name.startsWith("boot.db"))) copyFileSync(join(dir, name), join(dir, "damaged", name));
    for (const name of readdirSync(dir).filter((name) => name.startsWith("boot.db"))) rmSync(join(dir, name));
    const changedSecrets = JSON.stringify({ version: 1, secrets: { "test-plugin": { key: "changed-after-staging" } } });
    writeFileSync(join(dir, ".secrets.json"), changedSecrets);
    const restored = await boot(options);
    try {
      expect(await restored.db.selectFrom("users").select("username").execute()).toEqual([{ username: "saved-admin" }]);
      expect(existsSync(join(dir, "configuration.pending.json"))).toBe(false);
      expect(readFileSync(join(dir, ".secrets.json.pre-restore"), "utf8")).toBe(changedSecrets);
      expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);
    } finally { await restored.shutdown(); }
  });
});

describe("interrupted writes, low space and concurrent processes", () => {
  it("refuses an undersized journal check without altering the original files", async () => {
    const dir = tempDir();
    const path = crashCopyWithWal(dir);
    const before = snapshot(dir);
    const space = await statfs(dir);
    vi.mocked(statfs).mockResolvedValueOnce({ ...space, bavail: 0 });
    const check = await preflightSqlite(path);
    expect(check.status).toBe("error");
    expect(codes(check)).toContain("storage_space_critical");
    expect(snapshot(dir)).toEqual(before);
  });

  it.each([12, 32])("preserves an invalid %i-byte zero WAL header", async length => {
    const dir = tempDir();
    const path = crashCopyWithWal(dir);
    writeFileSync(path + "-wal", Buffer.alloc(length));
    const before = snapshot(dir);
    expect(codes(await preflightSqlite(path))).toContain("sqlite_wal_invalid");
    expect(snapshot(dir)).toEqual(before);
  });

  it("keeps committed WAL data after a writer is killed, and checks a copy", async () => {
    const dir = tempDir();
    const path = join(dir, "crash.db");
    const writer = await sqliteProcess(path, `
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE t(n INTEGER)");
      const insert = db.prepare("INSERT INTO t VALUES (?)");
      for (let n = 1; n <= 200; n += 1) insert.run(n);
      process.stdout.write("ready");
      let n = 1000;
      setInterval(() => db.transaction(() => { for (let i = 0; i < 50; i += 1) insert.run(n++); })(), 1);
    `);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    await kill(writer);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    const before = snapshot(dir);
    const result = await preflightSqlite(path);
    expect(result.status).not.toBe("error");
    const after = snapshot(dir);
    expect(after["crash.db"]).toEqual(before["crash.db"]);
    expect(after["crash.db-wal"]).toEqual(before["crash.db-wal"]);
    expect(readdirSync(dir).filter((name) => name.startsWith(".tantalar-storage-check-"))).toEqual([]);
    const db = new Database(path);
    try {
      expect((db.prepare("SELECT count(*) AS n FROM t WHERE n <= 200").get() as { n: number }).n).toBe(200);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally { db.close(); }
  });

  it("checks a hot rollback journal on a temporary copy, leaves the originals and removes only its own folder", async () => {
    const dir = tempDir();
    const path = join(dir, "rollback.db");
    const writer = await sqliteProcess(path, `
      db.exec("CREATE TABLE t(v TEXT)");
      const insert = db.prepare("INSERT INTO t VALUES (?)");
      db.transaction(() => { for (let n = 0; n < 500; n += 1) insert.run("committed-" + n); })();
      db.exec("BEGIN");
      db.exec("UPDATE t SET v = 'uncommitted'");
      db.exec("PRAGMA cache_spill = 1");
      for (let n = 0; n < 2000; n += 1) insert.run("x".repeat(500));
      process.stdout.write("ready");
      setInterval(() => undefined, 1000);
    `);
    await kill(writer);
    expect(statSync(`${path}-journal`).size).toBeGreaterThan(0);
    const before = snapshot(dir);
    const result = await preflightSqlite(path);
    expect(result.status).not.toBe("error");
    expect(snapshot(dir)).toEqual(before);
    const db = new Database(path);
    try {
      expect(db.prepare("SELECT count(*) AS n, min(v) AS v FROM t").get()).toEqual({ n: 500, v: "committed-0" });
    } finally { db.close(); }
  });

  it.skipIf(process.platform !== "linux")("refuses to start while another process has the database open, and changes no file", async () => {
    const dir = tempDir();
    const path = join(dir, "busy.db");
    const other = await sqliteProcess(path, `
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('x')");
      process.stdout.write("ready");
      setInterval(() => undefined, 1000);
    `);
    try {
      const before = snapshot(dir);
      const result = await preflightSqlite(path);
      expect(result.status).toBe("error");
      expect(codes(result)).toEqual(["sqlite_in_use"]);
      expect(snapshot(dir)).toEqual(before);
      // The run-time check is for the server's own open database: it does not report it.
      expect(codes(await checkStorage(path))).not.toContain("sqlite_in_use");
    } finally { await kill(other); }
    expect(codes(await preflightSqlite(path))).not.toContain("sqlite_in_use");
  });

  it("reads lock keys from /proc/locks text", () => {
    const keys = lockedFiles([
      "1: POSIX  ADVISORY  READ 4321 09:01:4242 128 128",
      "2: OFDLCK ADVISORY  READ -1 00:3a:42 128 128",
      "3: FLOCK  ADVISORY  WRITE 12 103:02:7 0 EOF",
      "4: -> POSIX  ADVISORY  WRITE 13 09:01:5 0 0",
      "",
    ].join("\n"));
    expect([...keys].sort()).toEqual(["0:58:42", "259:2:7", "9:1:4242", "9:1:5"].sort());
  });

  it("reports check folders that an interrupted start left behind, and never removes them", async () => {
    const dir = tempDir();
    const path = crashCopyWithWal(dir);
    const leftover = join(dir, ".tantalar-storage-check-AbC123");
    mkdirSync(leftover);
    writeFileSync(join(leftover, "check.db"), Buffer.alloc(3 * 1024 * 1024));
    writeFileSync(join(dir, ".tantalar-storage-check-foreign"), "keep");
    symlinkSync(leftover, join(dir, ".tantalar-storage-check-link"), "dir");
    const before = snapshot(leftover);
    for (const result of [await preflightSqlite(path), await checkStorage(path)]) {
      expect(result.status).toBe("warning");
      const issue = result.issues.find((item) => item.code === "storage_check_leftover");
      expect(issue?.message).toMatch(/1 temporary check folder .*\(3 MiB\)/);
      expect(issue?.remedy).toMatch(/When no Tantalar process runs/);
      expect(JSON.stringify(result)).not.toContain(dir);
    }
    expect(snapshot(leftover)).toEqual(before);
  });

  it("logs the database size and the check duration at boot", async () => {
    const dir = tempDir();
    const path = crashCopyWithWal(dir);
    const infos: Array<{ details: object }> = [];
    await assertSqliteStorage(path, { info: (details) => infos.push({ details }), warn: () => undefined, error: () => undefined });
    expect(infos[0]!.details).toEqual({ databaseBytes: statSync(path).size });
    expect(infos[1]!.details).toMatchObject({ status: "ok", durationMs: expect.any(Number) });
  });
});

describe("manual database move", () => {
  it("keeps users, runtime settings and credentials after the documented copy to a new folder", async () => {
    const oldDir = tempDir();
    const newDir = tempDir();
    const options = (dir: string) => ({ skipConfigPlugins: true, env: {}, cliOverrides: { server: { port: 0 }, database: { dialect: "sqlite", sqlite: { path: join(dir, "tantalar.db") } }, plugins: { requiredCapabilities: [] } } });
    const first = await boot(options(oldDir));
    await first.auth.createInitialAdmin("moved-admin", "moved-password-1");
    const runtime = { config: { ...first.config.config, auth: { ...(first.config.config.auth as object), sessionTtlSeconds: 4321 } }, environment: {} };
    await first.shutdown();
    writeFileSync(join(oldDir, "configuration.runtime.json"), JSON.stringify(runtime), { mode: 0o600 });
    await new SecretStore(join(oldDir, ".secrets.json")).set("test-plugin", "apiKey", "fixture-value");
    // docs/guides/unraid.md: copy the database, its journals, runtime settings and credentials together.
    for (const name of readdirSync(oldDir).filter((name) => name.startsWith("tantalar.db") || name === "configuration.runtime.json" || name === ".secrets.json")) {
      copyFileSync(join(oldDir, name), join(newDir, name));
    }
    const moved = await boot(options(newDir));
    try {
      expect(await moved.db.selectFrom("users").select("username").execute()).toEqual([{ username: "moved-admin" }]);
      expect((moved.config.config.auth as { sessionTtlSeconds: number }).sessionTtlSeconds).toBe(4321);
      expect(await new SecretStore(join(newDir, ".secrets.json")).get("test-plugin", "apiKey")).toBe("fixture-value");
    } finally { await moved.shutdown(); }
  });
});

describe("filesystem classification", () => {
  const mountinfo = [
    "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "40 22 0:50 / /mnt/user rw,noatime shared:2 - fuse.shfs shfs rw,user_id=0",
    "41 22 0:51 / /mnt/nas rw shared:3 - nfs4 server:/export rw",
    "42 22 8:2 / /mnt/cache\\040pool ro,noatime shared:4 - btrfs /dev/sdb1 ro",
    "43 40 8:3 / /mnt/user/appdata rw shared:5 - xfs /dev/sdc1 rw",
  ].join("\n");

  it("finds the deepest mount and decodes escaped names", () => {
    expect(mountFor("/mnt/user/data/tantalar", mountinfo)).toEqual({ fstype: "fuse.shfs", readOnly: false });
    expect(mountFor("/mnt/user/appdata/tantalar", mountinfo)).toEqual({ fstype: "xfs", readOnly: false });
    expect(mountFor("/mnt/cache pool/db", mountinfo)).toEqual({ fstype: "btrfs", readOnly: true });
    expect(mountFor("/mnt/userdata", mountinfo)).toEqual({ fstype: "ext4", readOnly: false });
    expect(mountFor("/srv", "")).toBeNull();
  });

  it("warns for pooled or FUSE storage and rejects network or read-only storage", () => {
    expect(filesystemIssues({ fstype: "ext4", readOnly: false }).status).toBe("ok");
    expect(filesystemIssues(null).status).toBe("ok");
    expect(filesystemIssues({ fstype: "fuse.shfs", readOnly: false })).toMatchObject({ status: "warning", issues: [{ code: "storage_pooled_filesystem" }] });
    expect(filesystemIssues({ fstype: "fuse.grpcfuse", readOnly: false })).toMatchObject({ status: "warning", issues: [{ code: "storage_fuse_filesystem" }] });
    expect(filesystemIssues({ fstype: "nfs4", readOnly: false })).toMatchObject({ status: "error", issues: [{ code: "storage_network_filesystem" }] });
    expect(filesystemIssues({ fstype: "cifs", readOnly: false }).status).toBe("error");
    expect(codes(filesystemIssues({ fstype: "btrfs", readOnly: true }))).toEqual(["storage_read_only"]);
  });

  it("explains Docker Desktop host folders: rejects 9p with a Windows remedy and warns for virtiofs", () => {
    const windows = filesystemIssues({ fstype: "9p", readOnly: false });
    expect(windows).toMatchObject({ status: "error", issues: [{ code: "storage_network_filesystem" }] });
    expect(windows.issues[0]!.remedy).toMatch(/Docker Desktop for Windows.*named volume.*WSL 2/);
    expect(filesystemIssues({ fstype: "nfs4", readOnly: false }).issues[0]!.remedy).not.toMatch(/Windows/);
    expect(filesystemIssues({ fstype: "virtiofs", readOnly: false })).toMatchObject({ status: "warning", issues: [{ code: "storage_host_share" }] });
    expect(filesystemIssues({ fstype: "fakeowner", readOnly: false })).toMatchObject({ status: "warning", issues: [{ code: "storage_host_share" }] });
  });
});
