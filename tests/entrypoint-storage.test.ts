/**
 * Docker entrypoint storage safety, backup and restore.
 *
 * Executes the real docker/entrypoint.sh and scripts/container-storage.mjs
 * with sh. Only `node apps/server/dist/main.js` is a PATH stub that records
 * the start; every other node invocation reaches the real runtime. The
 * storage helper loads the config parser from packages/config/dist, so run
 * `pnpm run build` first (CI does).
 *
 * Covers: starter config paths and downloads, refusal of an accidental empty
 * database (other database, orphan WAL, missing folder, unreadable config),
 * mount rules from a fixture mountinfo (container layer, Unraid user share),
 * the Unraid host path, permission errors, and backup and restore that follow
 * the configured SQLite path (custom names, quotes, PostgreSQL refusal,
 * invalid backups, a database in use, sidecar files kept with the old file).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "@tantalar/config";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";

const ENTRYPOINT = resolve("docker/entrypoint.sh");
let dir: string;
let bin: string;

beforeAll(() => {
  if (!existsSync(resolve("packages/config/dist/index.js"))) throw new Error("build @tantalar/config first: pnpm run build");
  dir = mkdtempSync(join(tmpdir(), "tantalar-storage-"));
  bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), `#!/bin/sh
if [ "\${1:-}" = "apps/server/dist/main.js" ]; then
  echo started > "$TANTALAR_STUB_RECORD"
  exit 0
fi
exec "${process.execPath}" "$@"
`);
  chmodSync(join(bin, "node"), 0o755);
});

afterAll(() => cleanupTempDirectories());

interface Install { root: string; data: string; config: string; legacy: string }

function install(name: string): Install {
  const root = join(dir, name);
  const install = { root, data: join(root, "data"), config: join(root, "config", "tantalar.yaml"), legacy: join(root, "legacy") };
  mkdirSync(install.data, { recursive: true });
  mkdirSync(install.legacy, { recursive: true });
  return install;
}

function run(target: Install, env: Record<string, string> = {}, args = ["server"]) {
  const record = join(target.root, "started");
  const result = spawnSync("sh", [ENTRYPOINT, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env["PATH"]}`,
      TANTALAR_CONFIG_FILE: target.config,
      TANTALAR_DATA_DIR: target.data,
      TANTALAR_LEGACY_DATA_DIRS: target.legacy,
      TANTALAR_INSTALL_USENET_TOOLS: "0",
      TANTALAR_STUB_RECORD: record,
      ...env,
    },
  });
  const started = existsSync(record);
  rmSync(record, { force: true });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, started };
}

function writeConfig(target: Install, body: string): void {
  mkdirSync(join(target.root, "config"), { recursive: true });
  writeFileSync(target.config, body);
}

/** A small Tantalar-shaped database: a migration ledger and one marker row. */
function tantalarDb(path: string, marker: string): void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE kysely_migration (name TEXT PRIMARY KEY, timestamp TEXT NOT NULL)");
  db.exec("INSERT INTO kysely_migration VALUES ('0001_init', '2026-01-01')");
  db.exec("CREATE TABLE marker (value TEXT)");
  db.prepare("INSERT INTO marker VALUES (?)").run(marker);
  db.close();
}

function marker(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT value FROM marker ORDER BY rowid").all() as Array<{ value: string }>).map((row) => row.value);
  } finally {
    db.close();
  }
}

function mountinfo(target: Install, mounts: Array<[string, string]>): string {
  const file = join(target.root, "mountinfo");
  const encode = (path: string) => path.replace(/\\/g, "\\134").replace(/ /g, "\\040");
  writeFileSync(file, [
    "1 0 0:1 / / rw - overlay overlay rw",
    ...mounts.map(([point, type], i) => `${i + 2} 1 0:${i + 2} / ${encode(point)} rw - ${type} src rw`),
  ].join("\n") + "\n");
  return file;
}

describe("starter config", () => {
  it("quotes the database path so spaces and quotes survive", () => {
    const target = install("quoted");
    target.data = join(target.root, "it's my data");
    mkdirSync(target.data);
    const result = run(target);
    expect(result.status, result.stderr).toBe(0);
    expect(result.started).toBe(true);
    const { config, warnings } = loadConfig({ hostFile: target.config });
    expect(warnings).toEqual([]);
    expect((config.database as { sqlite: { path: string } }).sqlite.path).toBe(join(target.data, "tantalar.db"));
  });

  it("writes download roots on the media share and does not create them", () => {
    const target = install("downloads");
    const media = join(target.root, "media");
    mkdirSync(media);
    const result = run(target, { TANTALAR_DOWNLOADS_DIR: join(media, "downloads") });
    expect(result.status, result.stderr).toBe(0);
    const { config } = loadConfig({ hostFile: target.config });
    const set = (config.plugins as { set: Record<string, { enabled: boolean; config: { downloadRoots: string[]; trackerMode?: string } }> }).set;
    expect(set["dev.tantalar.plugin.usenet-native"]?.config.downloadRoots).toEqual([join(media, "downloads", "usenet")]);
    expect(set["dev.tantalar.plugin.torrent-native"]?.config.downloadRoots).toEqual([join(media, "downloads", "torrent")]);
    expect(set["dev.tantalar.plugin.torrent-native"]?.enabled).toBe(true);
    expect(set["dev.tantalar.plugin.torrent-native"]?.config.trackerMode).toBe("public");
    expect(readdirSync(media)).toEqual([]);
  });

  it("refuses downloads inside the database folder", () => {
    const target = install("downloads-in-db");
    const result = run(target, { TANTALAR_DOWNLOADS_DIR: join(target.data, "downloads") });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is inside the database folder");
    expect(result.started).toBe(false);
  });
});

describe("no accidental empty database", () => {
  it("refuses a new database while an earlier database exists, and keeps it unchanged", () => {
    const target = install("legacy");
    tantalarDb(join(target.legacy, "tantalar.db"), "legacy");
    const before = readFileSync(join(target.legacy, "tantalar.db"));
    const result = run(target);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("this database data does");
    expect(result.stderr).toContain(join(target.legacy, "tantalar.db"));
    expect(result.stderr).toContain("set database.sqlite.path");
    expect(result.started).toBe(false);
    expect(existsSync(join(target.data, "tantalar.db"))).toBe(false);
    expect(readFileSync(join(target.legacy, "tantalar.db")).equals(before)).toBe(true);
  });

  it("finds a custom file name and starts with TANTALAR_ALLOW_NEW_DATABASE=1", () => {
    const target = install("custom-name");
    tantalarDb(join(target.data, "library.sqlite"), "custom");
    expect(run(target).status).toBe(1);
    const allowed = run(target, { TANTALAR_ALLOW_NEW_DATABASE: "1" });
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(allowed.started).toBe(true);
    expect(existsSync(join(target.data, "library.sqlite"))).toBe(true);
  });

  it("keeps an explicit path to an existing database outside the data folder (a separate /sqlite mount)", () => {
    const target = install("explicit");
    const sqlite = join(target.root, "sqlite");
    mkdirSync(sqlite);
    tantalarDb(join(sqlite, "live db.db"), "live");
    tantalarDb(join(target.legacy, "tantalar.db"), "stale");
    writeConfig(target, `database:\n  dialect: sqlite\n  sqlite:\n    path: "${join(sqlite, "live db.db")}"\n`);
    const result = run(target, { TANTALAR_DATA_DIR: sqlite });
    expect(result.status, result.stderr).toBe(0);
    expect(result.started).toBe(true);
    expect(readFileSync(target.config, "utf8")).toContain("live db.db");
  });

  it("refuses an orphan WAL file of the configured database", () => {
    const target = install("orphan-wal");
    // A crash copy: a WAL header (magic 0x377f0682) without its database file.
    const wal = Buffer.alloc(32);
    wal.writeUInt32BE(0x377f0682, 0);
    writeFileSync(join(target.data, "tantalar.db-wal"), wal);
    const result = run(target);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("tantalar.db-wal");
    expect(result.stderr).toContain("restore it from a backup");
    expect(result.started).toBe(false);
    expect(existsSync(join(target.data, "tantalar.db"))).toBe(false);
  });

  it("refuses a mistyped database folder instead of creating it", () => {
    const target = install("typo");
    writeConfig(target, `database:\n  sqlite:\n    path: ${join(target.root, "sqllite", "tantalar.db")}\n`);
    const result = run(target);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not exist");
    expect(result.stderr).toContain("typing error");
    expect(existsSync(join(target.root, "sqllite"))).toBe(false);
  });

  it("treats a zero-byte database file as new, so other data still stops the start", () => {
    const target = install("zero-byte");
    writeFileSync(join(target.data, "tantalar.db"), "");
    tantalarDb(join(target.legacy, "tantalar.db"), "legacy");
    const result = run(target);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(join(target.legacy, "tantalar.db"));
    expect(result.started).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("refuses a config folder that cannot be read instead of using the starter path", () => {
    const target = install("closed-config");
    tantalarDb(join(target.data, "tantalar.db"), "starter");
    writeConfig(target, "database:\n  sqlite:\n    path: /elsewhere/tantalar.db\n");
    chmodSync(join(target.root, "config"), 0o000);
    try {
      const result = run(target, {}, ["backup", join(target.root, "out.db")]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("EACCES");
      expect(existsSync(join(target.root, "out.db"))).toBe(false);
    } finally {
      chmodSync(join(target.root, "config"), 0o755);
    }
  });

  it("refuses a config file that cannot be parsed instead of using the default path", () => {
    const target = install("broken-yaml");
    writeConfig(target, "database: [unclosed\n");
    const result = run(target);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("invalid YAML");
    expect(result.started).toBe(false);
  });
});

describe("Unraid storage rules", () => {
  it("requires a mounted volume for a new database", () => {
    const target = install("no-mount");
    const result = run(target, { TANTALAR_REQUIRE_MOUNTS: "1", TANTALAR_MOUNTINFO: mountinfo(target, []) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is not on a mounted volume");
    expect(existsSync(join(target.data, "tantalar.db"))).toBe(false);
  });

  it("refuses a new database on an Unraid user share and accepts a pool mount", () => {
    const target = install("shfs");
    const shfs = run(target, { TANTALAR_REQUIRE_MOUNTS: "1", TANTALAR_MOUNTINFO: mountinfo(target, [[target.data, "fuse.shfs"]]) });
    expect(shfs.status).toBe(1);
    expect(shfs.stderr).toContain("Unraid user share");
    const pool = run(target, { TANTALAR_REQUIRE_MOUNTS: "1", TANTALAR_MOUNTINFO: mountinfo(target, [[target.data, "btrfs"]]) });
    expect(pool.status, pool.stderr).toBe(0);
    expect(pool.started).toBe(true);
  });

  it.each(["tmpfs", "rootfs", "ramfs"])("refuses a new database on a memory file system (%s), as on a missing Unraid pool", (type) => {
    const target = install(`memory-${type}`);
    const result = run(target, { TANTALAR_REQUIRE_MOUNTS: "1", TANTALAR_MOUNTINFO: mountinfo(target, [[target.data, type]]) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("memory file system");
    expect(result.started).toBe(false);
  });

  it("only warns for an existing database on a user share", () => {
    const target = install("shfs-existing");
    tantalarDb(join(target.data, "tantalar.db"), "existing");
    const result = run(target, { TANTALAR_REQUIRE_MOUNTS: "1", TANTALAR_MOUNTINFO: mountinfo(target, [[target.data, "fuse.shfs"]]) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("WARNING");
    expect(result.started).toBe(true);
  });

  it.each([
    ["cache/appdata/tantalar/db", "must be an absolute host path"],
    ["/mnt/cache/../user/appdata", "must be an absolute host path"],
    ["/mnt/user/appdata/tantalar/db", "Unraid user share"],
    ["/mnt/user0/appdata", "Unraid user share"],
  ])("refuses TANTALAR_DB_HOST_PATH=%s", (host, message) => {
    const target = install(`host-${host.replace(/\W/g, "-")}`);
    const result = run(target, { TANTALAR_DB_HOST_PATH: host });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.started).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("reports a database folder the user cannot write", () => {
    const target = install("read-only");
    tantalarDb(join(target.data, "tantalar.db"), "existing");
    chmodSync(target.data, 0o555);
    try {
      const result = run(target);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("the database folder");
      expect(result.stderr).toContain("is not usable by user");
      expect(result.started).toBe(false);
    } finally {
      chmodSync(target.data, 0o755);
    }
  });
});

describe("backup", () => {
  it("follows the configured path and writes a verified snapshot beside it", () => {
    const target = install("backup");
    const sqlite = join(target.root, "it's sqlite");
    mkdirSync(sqlite);
    tantalarDb(join(sqlite, "main.db"), "configured");
    writeConfig(target, `database:\n  sqlite:\n    path: "${join(sqlite, "main.db")}"\n`);
    const result = run(target, {}, ["backup"]);
    expect(result.status, result.stderr).toBe(0);
    const files = readdirSync(join(sqlite, "backups"));
    expect(files).toEqual([expect.stringMatching(/^tantalar-\d{8}-\d{6}\.db$/)]);
    expect(marker(join(sqlite, "backups", files[0]!))).toEqual(["configured"]);
    expect(existsSync(join(target.data, "tantalar.db"))).toBe(false);
  });

  it("takes an output path with quotes literally and never overwrites a file", () => {
    const target = install("backup-quote");
    tantalarDb(join(target.data, "tantalar.db"), "quoted");
    const out = join(target.root, "out", "it's'); process.exit(3); ('.db");
    const first = run(target, {}, ["backup", out]);
    expect(first.status, first.stderr).toBe(0);
    expect(marker(out)).toEqual(["quoted"]);
    const second = run(target, {}, ["backup", out]);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("already exists");
  });

  it("refuses a missing database without creating an empty one", () => {
    const target = install("backup-missing");
    const result = run(target, {}, ["backup", join(target.root, "x.db")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("there is no database");
    expect(existsSync(join(target.data, "tantalar.db"))).toBe(false);
    expect(existsSync(join(target.root, "x.db"))).toBe(false);
  });

  it("refuses PostgreSQL installs", () => {
    const target = install("backup-pg");
    writeConfig(target, "database:\n  dialect: postgres\n");
    const result = run(target, {}, ["backup"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("pg_dump");
  });
});

describe("restore", () => {
  function prepared(name: string) {
    const target = install(name);
    const sqlite = join(target.root, "sqlite");
    mkdirSync(sqlite);
    const live = join(sqlite, "custom.db");
    tantalarDb(live, "current");
    writeConfig(target, `database:\n  sqlite:\n    path: '${live}'\n`);
    const backupFile = join(target.root, "backup.db");
    tantalarDb(backupFile, "from-backup");
    return { target, live, backupFile };
  }

  it("preserves the original bytes before checking locks when a stale WAL reappears", () => {
    const { target, live, backupFile } = prepared("restore-stale");
    const db = new DatabaseSync(live);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE old_page (name TEXT); CREATE TABLE catalog (title TEXT)");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO old_page VALUES ('old')");
    const stale = readFileSync(live + "-wal");
    db.exec("DROP TABLE old_page; CREATE INDEX titles ON catalog(title); INSERT INTO catalog VALUES ('later')");
    db.close();
    const current = readFileSync(live);
    writeFileSync(live + "-wal", stale);
    const result = run(target, {}, ["restore", backupFile]);
    expect(result.status, result.stderr).toBe(0);
    const dir = join(target.root, "sqlite");
    const kept = readdirSync(dir).find(name => /^custom\.db\.pre-restore-\d{8}-\d{6}$/.test(name));
    expect(kept).toBeDefined();
    expect(readFileSync(join(dir, kept!)).equals(current)).toBe(true);
    expect(readFileSync(join(dir, kept! + "-wal")).equals(stale)).toBe(true);
    expect(marker(live)).toEqual(["from-backup"]);
  });

  it("replaces the configured database and keeps the old one with its WAL data", () => {
    const { target, live, backupFile } = prepared("restore");
    // Leave committed rows only in the WAL, as after a crash.
    const writer = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA wal_autocheckpoint = 0");
      db.prepare("INSERT INTO marker VALUES ('in-wal')").run();
      process.exit(0);
    `, live]);
    expect(writer.status, String(writer.stderr)).toBe(0);
    expect(existsSync(`${live}-wal`)).toBe(true);
    const result = run(target, {}, ["restore", backupFile]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(`${live}-wal`)).toBe(false);
    // The backup has the WAL flag (an older backup); reading it leaves nothing beside it.
    expect(existsSync(`${backupFile}-wal`) || existsSync(`${backupFile}-shm`)).toBe(false);
    expect(marker(live)).toEqual(["from-backup"]);
    const kept = readdirSync(join(target.root, "sqlite")).filter((name) => /^custom\.db\.pre-restore-\d{8}-\d{6}$/.test(name));
    expect(kept).toHaveLength(1);
    expect(marker(join(target.root, "sqlite", kept[0]!))).toEqual(["current", "in-wal"]);
    expect(result.stdout).toContain("previous database kept");
  });

  it.each([
    ["not SQLite", (file: string) => writeFileSync(file, "not a database"), "is not a SQLite database"],
    ["not Tantalar", (file: string) => { const db = new DatabaseSync(file); db.exec("CREATE TABLE other (id)"); db.close(); }, "no migration history"],
    ["damaged", (file: string) => {
      tantalarDb(file, "x");
      const bytes = readFileSync(file);
      bytes.fill(0xff, 4096, 8192);
      writeFileSync(file, bytes);
    }, "the backup"],
  ])("refuses a backup that is %s and changes nothing", (_label, make, message) => {
    const { target, live } = prepared(`restore-invalid-${_label.replace(/\W/g, "")}`);
    const bad = join(target.root, "bad.db");
    make(bad);
    const before = readFileSync(live);
    const result = run(target, {}, ["restore", bad]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(readFileSync(live).equals(before)).toBe(true);
    expect(readdirSync(join(target.root, "sqlite"))).toEqual(["custom.db"]);
  });

  it("refuses while the server has the database open", async () => {
    const { target, live, backupFile } = prepared("restore-busy");
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.prepare("SELECT * FROM marker").all();
      console.log("open");
      process.stdin.resume();
      process.stdin.on("end", () => { db.close(); process.exit(0); });
    `, live], { stdio: ["pipe", "pipe", "inherit"] });
    await new Promise<void>((done) => holder.stdout.once("data", () => done()));
    try {
      const result = run(target, {}, ["restore", backupFile]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("is in use");
      expect(marker(live)).toEqual(["current"]);
      expect(readdirSync(join(target.root, "sqlite")).filter((name) => name.includes("pre-restore"))).toEqual([]);
    } finally {
      holder.stdin.end();
      await new Promise((done) => holder.on("close", done));
    }
  });

  it("refuses to restore the live database onto itself and refuses PostgreSQL", () => {
    const { target, live } = prepared("restore-self");
    const self = run(target, {}, ["restore", live]);
    expect(self.status).toBe(1);
    expect(self.stderr).toContain("is the live database");
    writeConfig(target, "database:\n  dialect: postgres\n");
    const pg = run(target, {}, ["restore", live]);
    expect(pg.status).toBe(1);
    expect(pg.stderr).toContain("pg_restore");
  });

  it("refuses a restore onto an existing database on a user share", () => {
    const { target, live, backupFile } = prepared("restore-shfs");
    const env = { TANTALAR_REQUIRE_MOUNTS: "1", TANTALAR_MOUNTINFO: mountinfo(target, [[join(target.root, "sqlite"), "fuse.shfs"]]) };
    const before = readFileSync(live);
    const result = run(target, env, ["restore", backupFile]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unraid user share");
    expect(result.stderr).toContain("Restore into the pool folder");
    expect(readFileSync(live).equals(before)).toBe(true);
    expect(readdirSync(join(target.root, "sqlite"))).toEqual(["custom.db"]);
  });

  it("restores into an empty volume with no config file (starter defaults)", () => {
    const target = install("restore-fresh");
    const backupFile = join(target.data, "check.db");
    tantalarDb(backupFile, "fresh");
    const result = run(target, {}, ["restore", backupFile]);
    expect(result.status, result.stderr).toBe(0);
    expect(marker(join(target.data, "tantalar.db"))).toEqual(["fresh"]);
    expect(existsSync(target.config)).toBe(false);
  });
});
