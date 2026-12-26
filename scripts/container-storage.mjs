// Container storage checks, backup and restore for docker/entrypoint.sh.
//
//   node scripts/container-storage.mjs server-check   refuse unsafe starts (run as root, before ownership changes)
//   node scripts/container-storage.mjs access-check   refuse when this user cannot use the database (run as PUID)
//   node scripts/container-storage.mjs backup [file]  write a verified snapshot of the configured database
//   node scripts/container-storage.mjs restore <file> replace the configured database with a verified backup
//
// The database location comes from the same config loader and rules as the
// server (apps/server/src/kernel.ts): host YAML layer, TANTALAR_SECRET_* env,
// relative paths from the working directory. When the host config file is
// absent, the values of the entrypoint starter config apply.
// Nothing here deletes a database. Restore keeps the replaced database and
// its sidecar files next to it as <name>.pre-restore-<stamp>.
import { accessSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { fileURLToPath } from "node:url";

const env = process.env;
const DATA_DIR = env.TANTALAR_DATA_DIR || "/data";
const CONFIG = env.TANTALAR_CONFIG_FILE || "/config/tantalar.yaml";
const LEGACY_DIRS = (env.TANTALAR_LEGACY_DATA_DIRS ?? "/data").split(":").filter(Boolean);
const MOUNTINFO = env.TANTALAR_MOUNTINFO || "/proc/self/mountinfo";
const REQUIRE_MOUNTS = env.TANTALAR_REQUIRE_MOUNTS === "1";
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");
const WAL_MAGIC = [0x377f0682, 0x377f0683];
const SIDECARS = ["-wal", "-shm", "-journal"];

class StorageError extends Error {}
const fail = (message) => { throw new StorageError(message); };
const warn = (message) => process.stderr.write(`tantalar-storage: WARNING: ${message}\n`);
const note = (message) => process.stderr.write(`tantalar-storage: ${message}\n`);
const identity = () => `${process.getuid?.() ?? "?"}:${process.getgid?.() ?? "?"}`;

// True when the config file exists. Any error other than "not found", such as
// a folder this user cannot enter, stops instead of using the starter values.
function configExists() {
  try {
    statSync(CONFIG);
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    fail(`cannot read ${CONFIG} (${error.code}). Give user ${identity()} read access to it and its folder, then try again.`);
  }
}

async function loadDatabaseConfig() {
  if (!configExists()) {
    if ((env.TANTALAR_DB_DIALECT || "sqlite") === "postgres") return { dialect: "postgres" };
    return { dialect: "sqlite", sqlitePath: resolve(DATA_DIR, "tantalar.db"), source: "the starter defaults" };
  }
  const configModule = fileURLToPath(new URL("../packages/config/dist/index.js", import.meta.url));
  const { loadConfig, unsecret } = await import(configModule);
  const { config, warnings } = loadConfig({ hostFile: CONFIG });
  const broken = warnings.filter((w) => w.layer === "host" && !w.message.startsWith("unknown config key"));
  if (broken.length > 0) {
    fail(`cannot use ${CONFIG}: ${broken.map((w) => w.message).join("; ")}. `
      + "Tantalar will not open a database at the built-in default path instead. Correct the file, then try again.");
  }
  const db = unsecret(config.database ?? {});
  if (db.dialect === "postgres") return { dialect: "postgres" };
  const configured = db.sqlite?.path ?? "./data/tantalar.db";
  if (typeof configured !== "string" || configured.length === 0) fail(`database.sqlite.path in ${CONFIG} must be a file path.`);
  return { dialect: "sqlite", sqlitePath: resolve(configured), source: CONFIG };
}

function noLineBreak(path) {
  if (/[\n\r]/.test(path)) fail(`the path contains a line break: ${JSON.stringify(path)}.`);
  return path;
}

// The path with links resolved, through its deepest existing directory.
function existingReal(path) {
  let current = resolve(path);
  const rest = [];
  for (;;) {
    try { return join(realpathSync(current), ...rest); } catch { /* not created yet */ }
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    rest.unshift(basename(current));
    current = parent;
  }
}

function decodeMount(field) {
  return field.replace(/\\(040|011|012|134)/g, (_m, code) => ({ "040": " ", "011": "\t", "012": "\n", "134": "\\" })[code]);
}

// The mount that holds `path`: { point, fsType }, or null without mountinfo.
function mountOf(path) {
  let text;
  try { text = readFileSync(MOUNTINFO, "utf8"); } catch { return null; }
  const target = existingReal(path);
  let best = null;
  for (const line of text.split("\n")) {
    const [left, right] = line.split(" - ");
    if (!left || !right) continue;
    const point = decodeMount(left.split(" ")[4] ?? "");
    const inside = point === "/" || target === point || target.startsWith(point + sep);
    if (inside && (!best || point.length >= best.point.length)) best = { point, fsType: right.split(" ")[0] ?? "" };
  }
  return best;
}

// File systems in memory. On Unraid, a folder made under /mnt/<name> without a
// pool of that name is in the RAM root file system.
const MEMORY_FS = new Set(["rootfs", "tmpfs", "ramfs"]);

// Why `path` is unsafe for SQLite, or null: it is in the container layer, in
// memory, or on an Unraid user share (FUSE shfs).
function mountProblem(path) {
  const mount = mountOf(path);
  if (!mount) return null;
  if (mount.point === "/") return `${path} is not on a mounted volume, so its files are lost when the container is recreated`;
  if (MEMORY_FS.has(mount.fsType)) return `${path} is on a memory file system (${mount.fsType}), so its files are lost when the host restarts. On Unraid, check that the pool in the host path exists and is mounted`;
  if (mount.fsType === "fuse.shfs") return `${path} is on an Unraid user share (${mount.point}). Use a direct pool path for the database, for example /mnt/cache/appdata/tantalar/db`;
  return null;
}

function readHead(path, length) {
  let fd;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size < length) return null;
    fd = openSync(path, "r");
    const head = Buffer.alloc(length);
    readSync(fd, head, 0, length, 0);
    return head;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const isSqliteFile = (path) => readHead(path, SQLITE_HEADER.length)?.equals(SQLITE_HEADER) ?? false;

// A database, a WAL file or a non-empty rollback journal: data that a new,
// empty database at another path would hide.
function isDatabaseData(path) {
  if (isSqliteFile(path)) return true;
  if (path.endsWith("-wal")) {
    const head = readHead(path, 4);
    return head !== null && WAL_MAGIC.includes(head.readUInt32BE(0));
  }
  return path.endsWith("-journal") && (readHead(path, 1) !== null);
}

// Database data at the top level of `dirs`, other than the database `except` itself.
function otherDatabaseData(dirs, except) {
  const exceptReal = existingReal(except);
  const found = new Set();
  for (const dir of dirs) {
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      let real;
      try { real = realpathSync(join(dir, name)); } catch { continue; }
      if (real !== exceptReal && isDatabaseData(real)) found.add(real);
    }
  }
  return [...found].sort();
}


function requireAccess(path, mode, what) {
  try {
    accessSync(path, mode);
  } catch (error) {
    if (error.code === "ENOENT") fail(`${what} ${path} does not exist.`);
    const need = mode & constants.W_OK ? "read and write" : "read";
    fail(`${what} ${path} is not usable by user ${identity()} (${error.code}). Give that user ${need} access `
      + "(on Unraid, for example chown -R 99:100 on the host folder), then try again. Nothing was changed.");
  }
}

// The current user must be able to use the database file, its sidecars and
// its folder, where the server also keeps credentials, backups and HLS files.
function assertDatabaseAccess(path) {
  const dir = dirname(path);
  requireAccess(dir, constants.R_OK | constants.W_OK | constants.X_OK, "the database folder");
  for (const suffix of ["", ...SIDECARS]) {
    if (existsSync(path + suffix)) requireAccess(path + suffix, constants.R_OK | constants.W_OK, "the database file");
  }
}

// The Unraid Compose file passes the host folder of the database volume.
function checkHostPath() {
  const host = env.TANTALAR_DB_HOST_PATH;
  if (host === undefined) return;
  if (!isAbsolute(host) || host.split("/").includes("..")) fail(`TANTALAR_DB_HOST_PATH must be an absolute host path, got ${JSON.stringify(host)}.`);
  if (/^\/mnt\/(user|user0)(\/|$)/.test(host)) {
    fail(`TANTALAR_DB_HOST_PATH is an Unraid user share (${host}). Use a direct pool path, for example /mnt/cache/appdata/tantalar/db.`);
  }
}

function checkDownloads(dbDir) {
  const downloads = env.TANTALAR_DOWNLOADS_DIR;
  if (!downloads) return;
  if (!isAbsolute(downloads) || /[\n\r]/.test(downloads)) fail(`TANTALAR_DOWNLOADS_DIR must be an absolute container path, got ${JSON.stringify(downloads)}.`);
  const real = existingReal(downloads);
  const dbReal = existingReal(dbDir);
  if (real === dbReal || real.startsWith(dbReal + sep)) {
    fail(`TANTALAR_DOWNLOADS_DIR (${downloads}) is inside the database folder ${dbDir}. Use a folder on the media share.`);
  }
  if (REQUIRE_MOUNTS && mountOf(downloads)?.point === "/") {
    fail(`TANTALAR_DOWNLOADS_DIR (${downloads}) is not on a mounted volume. Map the media share, then restart.`);
  }
}

async function serverCheck() {
  checkHostPath();
  const db = await loadDatabaseConfig();
  if (db.dialect === "postgres") return;
  const path = noLineBreak(db.sqlitePath);
  const dir = dirname(path);
  checkDownloads(dir);
  // An empty file is not a database yet: the checks for a new database apply.
  if (existsSync(path) && !(statSync(path).isFile() && statSync(path).size === 0)) {
    if (!statSync(path).isFile()) fail(`the configured database ${path} is not a file.`);
    const problem = mountProblem(dir);
    if (problem) warn(`${problem}. Tantalar keeps using this database. See the storage section of the install guide.`);
    return;
  }
  // The server would create a new, empty database. Refuse when that is probably a mistake.
  if (!existsSync(dir)) {
    fail(`the folder of the configured database ${path} (from ${db.source}) does not exist. `
      + "Check database.sqlite.path for a typing error and check the volume mapping. Tantalar will not create the folder.");
  }
  const existing = otherDatabaseData([...new Set([DATA_DIR, dir, ...LEGACY_DIRS])], path);
  if (existing.length > 0 && env.TANTALAR_ALLOW_NEW_DATABASE !== "1") {
    fail([
      `the configured database ${path} (from ${db.source}) does not exist, but this database data does: ${existing.join(", ")}.`,
      "Tantalar will not create a new, empty database while other data exists.",
      `To keep the existing data, set database.sqlite.path to that database file in ${CONFIG} and restart.`,
      "A WAL or journal file without its database means the database file is missing: restore it from a backup.",
      "For an intentional fresh start, select a separate empty folder. TANTALAR_ALLOW_NEW_DATABASE=1 cannot bypass orphan journal checks.",
      "Tantalar never moves or deletes the existing files.",
    ].join(" "));
  }
  const problem = mountProblem(dir);
  if (problem && REQUIRE_MOUNTS) {
    fail(`${problem}. Tantalar will not create a new database there. Check the database volume mapping, then restart.`);
  }
  if (problem) warn(`${problem}.`);
  note(`creating a new database at ${path}.`);
}

async function accessCheck() {
  const db = await loadDatabaseConfig();
  if (db.dialect === "sqlite") assertDatabaseAccess(noLineBreak(db.sqlitePath));
}

async function sqliteTarget(action) {
  const db = await loadDatabaseConfig();
  if (db.dialect === "postgres") {
    fail(`${action} supports only SQLite. This install uses PostgreSQL: use pg_dump and pg_restore (docs/deploy.md#backup-and-restore). Nothing was changed.`);
  }
  return noLineBreak(db.sqlitePath);
}

function syncDir(dir) {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");

// A copy made with the backup API keeps the WAL flag of its source. Switch it
// to a rollback journal so the file is complete on its own.
function selfContained(path) {
  const db = new DatabaseSync(path);
  try { db.exec("PRAGMA journal_mode = DELETE"); } finally { db.close(); }
}

// Run `use` with a read-only connection. A read of a WAL-mode file creates
// empty WAL and index files. With `tidy`, remove only those that this read
// created. Never tidy the live database: a starting server may use them.
async function readOnly(path, use, tidy = true) {
  const created = tidy ? ["-wal", "-shm"].filter((suffix) => !existsSync(path + suffix)) : [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return await use(db);
  } finally {
    db.close();
    if (created.includes("-wal") && existsSync(`${path}-wal`) && statSync(`${path}-wal`).size === 0) {
      for (const suffix of created) rmSync(path + suffix, { force: true });
    }
  }
}

// Check integrity and that the file is a Tantalar database. Returns the count
// of applied migrations.
async function verifyDatabase(path, label) {
  if (!isSqliteFile(path)) fail(`${label} ${path} is not a SQLite database. Nothing was changed.`);
  try {
    return await readOnly(path, (db) => {
      const integrity = db.prepare("PRAGMA integrity_check").all().map((row) => Object.values(row)[0]);
      if (integrity.length !== 1 || integrity[0] !== "ok") fail(`${label} ${path} failed the SQLite integrity check: ${integrity.slice(0, 5).join("; ")}. Nothing was changed.`);
      const ledger = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kysely_migration'").get();
      const count = ledger ? Number(db.prepare("SELECT count(*) AS n FROM kysely_migration").get().n) : 0;
      if (count === 0) fail(`${label} ${path} is not a Tantalar database: it has no migration history. Nothing was changed.`);
      return count;
    });
  } catch (error) {
    if (error instanceof StorageError) throw error;
    fail(`cannot read ${label} ${path}: ${error.message}. Copy it to a writable folder and try again. Nothing was changed.`);
  }
}

async function backup(outArg) {
  const path = await sqliteTarget("backup");
  if (!isSqliteFile(path)) fail(`there is no database at the configured path ${path}. Nothing was written.`);
  assertDatabaseAccess(path);
  const out = noLineBreak(resolve(outArg || join(dirname(path), "backups", `tantalar-${stamp()}.db`)));
  if (["", ...SIDECARS].some((suffix) => existingReal(out) === existingReal(path + suffix))) {
    fail(`the backup file ${out} would replace the live database.`);
  }
  if (existsSync(out)) fail(`${out} already exists. Choose a new file name.`);
  mkdirSync(dirname(out), { recursive: true });
  requireAccess(dirname(out), constants.W_OK | constants.X_OK, "the backup folder");
  const partial = join(dirname(out), `.${basename(out)}.partial-${process.pid}`);
  try {
    await readOnly(path, (source) => sqliteBackup(source, partial), false);
    selfContained(partial);
    await verifyDatabase(partial, "the new backup");
    if (existsSync(out)) fail(`${out} already exists. Choose a new file name.`);
    renameSync(partial, out);
    syncDir(dirname(out));
  } finally {
    for (const suffix of ["", ...SIDECARS]) rmSync(partial + suffix, { force: true });
  }
  console.log(`backup written: ${out} (from ${path})`);
}

// Fails when another connection, such as a running server, has the database open.
function assertNotInUse(path) {
  let db;
  try {
    db = new DatabaseSync(path, { timeout: 0 });
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
  } catch (error) {
    if (error.errcode === 5 || error.errcode === 6 || /locked|busy/i.test(error.message)) {
      fail(`the database ${path} is in use. Stop the Tantalar server, then restore again. Nothing was changed.`);
    }
    warn(`cannot open the current database ${path} (${error.message}). It is kept as the pre-restore copy.`);
  } finally {
    try { db?.close(); } catch { /* reported above */ }
  }
}

async function restore(fileArg) {
  if (!fileArg) fail("usage: tantalar-entrypoint restore <backup-file>");
  const file = resolve(fileArg);
  if (!existsSync(file) || !statSync(file).isFile()) fail(`no such file: ${file}`);
  const path = await sqliteTarget("restore");
  if (realpathSync(file) === existingReal(path)) fail(`${file} is the live database. Choose a backup file.`);
  const dir = dirname(path);
  // Stricter than the start check: a restore never writes to an unsafe volume
  // under TANTALAR_REQUIRE_MOUNTS, also for an existing database. On a user
  // share, a replaced file can still show a stale WAL from a cached view.
  const problem = existsSync(dir) ? mountProblem(dir) : null;
  if (problem && REQUIRE_MOUNTS) fail(`${problem}. Restore into the pool folder (/sqlite) instead. Nothing was changed.`);
  if (problem) warn(`${problem}.`);
  requireAccess(file, constants.R_OK, "the backup");
  const migrations = await verifyDatabase(file, "the backup");
  if (!existsSync(dir)) fail(`the folder of the configured database ${path} does not exist. Check the volume mapping. Nothing was changed.`);
  assertDatabaseAccess(path);
  const partial = join(dir, `.${basename(path)}.restore-${process.pid}`);
  try {
    await readOnly(file, (source) => sqliteBackup(source, partial));
    selfContained(partial);
    await verifyDatabase(partial, "the restored copy");
    const kept = `${path}.pre-restore-${stamp()}`;
    // Even the exclusive lock probe can replay a stale WAL on close. Preserve
    // the whole file set as raw bytes before SQLite sees the current database.
    const files = ["", ...SIDECARS];
    if (files.some((suffix) => existsSync(kept + suffix))) fail(`${kept} already exists. Wait one second, then try again. Nothing was changed.`);
    const suffixes = files.filter((suffix) => existsSync(path + suffix));
    const saved = [];
    try {
      for (const suffix of suffixes) {
        const out = kept + suffix;
        copyFileSync(path + suffix, out, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        saved.push(out);
        const fd = openSync(out, "r");
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
      syncDir(dir);
      if (suffixes.includes("")) assertNotInUse(path);
    } catch (error) {
      // Copy failed before the probe, or a live writer refused the lock.
      for (const out of saved) rmSync(out, { force: true });
      throw error;
    }
    // Never discard an unexpected journal that appeared during the check.
    const remaining = SIDECARS.filter((suffix) => existsSync(path + suffix));
    if (remaining.some((suffix) => !suffixes.includes(suffix))) fail(`Database journals changed during restore. Check the files and the saved copy at ${kept} before retrying.`);
    for (const suffix of remaining) rmSync(path + suffix);
    renameSync(partial, path);
    syncDir(dir);
    if (suffixes.length > 0) console.log(`previous database kept: ${suffixes.map((suffix) => kept + suffix).join(", ")}`);
  } finally {
    for (const suffix of ["", ...SIDECARS]) rmSync(partial + suffix, { force: true });
  }
  console.log(`restored ${file} -> ${path} (${migrations} migrations)`);
}

const [command, arg] = process.argv.slice(2);
try {
  if (command === "server-check") {
    await serverCheck();
  } else if (command === "access-check") {
    await accessCheck();
  } else if (command === "backup") {
    await backup(arg);
  } else if (command === "restore") {
    await restore(arg);
  } else {
    fail(`unknown command ${JSON.stringify(command ?? "")}.`);
  }
} catch (error) {
  process.stderr.write(`tantalar-entrypoint: ${error instanceof StorageError ? error.message : error?.stack ?? error}\n`);
  process.exit(1);
}
