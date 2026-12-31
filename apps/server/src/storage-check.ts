/**
 * SQLite storage check.
 *
 * `checkStorage` is the on-demand check for the UI: it never opens the
 * database, so it is safe while the server runs. `preflightSqlite` runs once
 * at boot, before a pending configuration import, migrations or any writable
 * open. Check nonempty journals on a copy. Even a read-only open
 * of a stale WAL can create or modify a shared-memory file.
 * Results carry no paths, secrets or raw errors. Nothing here polls.
 */
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdtemp, open, readFile, readdir, realpath, rm, stat, statfs } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { isContainerInstall } from "./update-installer.js";

export type StorageStatus = "ok" | "warning" | "error";
export interface StorageIssue { code: string; message: string; remedy: string }
export interface StorageCheckResult {
  dialect: "sqlite" | "postgres";
  status: StorageStatus;
  freeBytes: number | null;
  issues: StorageIssue[];
}

// Issue levels stay off the public objects so they serialise to the contract shape.
const issueLevel = new WeakMap<StorageIssue, "warning" | "error">();

export class StoragePreflightError extends Error {
  constructor(readonly result: StorageCheckResult) {
    const errors = result.issues.filter((issue) => issueLevel.get(issue) !== "warning");
    super(`SQLite storage check failed. Tantalar did not open the database. ${errors
      .map((issue) => `[${issue.code}] ${issue.message} ${issue.remedy}`).join(" ")}`);
    this.name = "StoragePreflightError";
  }
}

const MIB = 1024 * 1024;
const LOW_FREE_BYTES = 512 * MIB;
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
const WAL_MAGIC = new Set([0x377f0682, 0x377f0683]);
const WAL_VERSION = 3007000;
const SIDECARS = ["-wal", "-shm", "-journal"] as const;
const CHECK_FOLDER_PREFIX = ".tantalar-storage-check-";

const NETWORK_FS = new Set(["nfs", "nfs4", "cifs", "smb3", "smbfs", "9p", "fuse.sshfs", "fuse.rclone", "fuse.s3fs"]);
const POOLED_FS = new Set(["fuse.shfs", "fuse.mergerfs", "mergerfs", "fuse.unionfs"]);
/** Folders that Docker Desktop shares from the host computer into its Linux VM. */
const HOST_SHARE_FS = new Set(["virtiofs", "fakeowner"]);
/** statfs f_type values, used only when /proc/self/mountinfo is unavailable on Linux. */
const LINUX_FS_MAGIC = new Map<number, string>([
  [0x6969, "nfs"], [0xff534d42, "cifs"], [0xfe534d42, "smb3"], [0x517b, "smbfs"], [0x01021997, "9p"], [0x65735546, "fuse"],
]);

const keepFilesRemedy = (env: NodeJS.ProcessEnv = process.env): string =>
  isContainerInstall(env)
    ? "Tantalar did not change any file. Stop all Tantalar containers and copy the database and its -wal and -shm files to a safe folder before you change anything."
    : "Tantalar did not change any file. Stop Tantalar and copy the database and its -wal and -shm files to a safe folder before you change anything.";
const sidecarRemedy = () =>
  `${keepFilesRemedy()} Then find the original database file and put it beside its journal files. If this is a new install with leftover files, move the leftover files away.`;
const foreignWalRemedy = () =>
  `${keepFilesRemedy()} Then find the -wal file that belongs to this database, or restore the database from a backup.`;
const PERMISSION_REMEDY = "Give the Tantalar user read and write permission on the database files (for Docker, check PUID and PGID).";

class Report {
  readonly issues: StorageIssue[] = [];
  freeBytes: number | null = null;
  error(code: string, message: string, remedy: string) { this.add("error", code, message, remedy); }
  warn(code: string, message: string, remedy: string) { this.add("warning", code, message, remedy); }
  hasError() { return this.issues.some((issue) => issueLevel.get(issue) === "error"); }
  result(): StorageCheckResult {
    const levels = this.issues.map((issue) => issueLevel.get(issue));
    const status: StorageStatus = levels.includes("error") ? "error" : levels.length ? "warning" : "ok";
    return { dialect: "sqlite", status, freeBytes: this.freeBytes, issues: this.issues };
  }
  private add(level: "warning" | "error", code: string, message: string, remedy: string) {
    if (this.issues.some((issue) => issue.code === code)) return;
    const issue = { code, message, remedy };
    issueLevel.set(issue, level);
    this.issues.push(issue);
  }
}

type Entry = { kind: "missing" } | { kind: "file"; size: number } | { kind: "other" } | { kind: "denied" };

async function entry(path: string): Promise<Entry> {
  try {
    const info = await stat(path);
    return info.isFile() ? { kind: "file", size: info.size } : { kind: "other" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ENOTDIR") return { kind: "other" };
    return { kind: "denied" };
  }
}

async function can(path: string, mode: number): Promise<boolean> {
  return access(path, mode).then(() => true, () => false);
}

async function readBytes(path: string, length: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

/** Free bytes for the folder, or null when the platform cannot say. */
export async function freeBytes(directory: string): Promise<number | null> {
  return statfs(directory).then((info) => Number(info.bavail) * Number(info.bsize), () => null);
}

function decodeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

export interface MountInfo { fstype: string; readOnly: boolean }

/** Linux: the mount that holds `path`, from /proc/self/mountinfo text. Null when unknown. */
export function mountFor(path: string, mountinfo: string): MountInfo | null {
  let best: { point: string; info: MountInfo } | null = null;
  for (const line of mountinfo.split("\n")) {
    const [left, right] = line.split(" - ");
    if (!left || !right) continue;
    const fields = left.split(" ");
    const point = decodeMountField(fields[4] ?? "");
    const fstype = right.split(" ")[0] ?? "";
    if (!point.startsWith("/") || !fstype) continue;
    const inside = point === "/" || path === point || path.startsWith(point + sep);
    // Later lines win ties: they are mounted over the earlier ones.
    if (inside && (!best || point.length >= best.point.length)) {
      best = { point, info: { fstype, readOnly: (fields[5] ?? "").split(",").includes("ro") } };
    }
  }
  return best?.info ?? null;
}

async function filesystem(directory: string): Promise<MountInfo | null> {
  if (process.platform !== "linux") return null; // Portable fallback: no classification.
  const mountinfo = await readFile("/proc/self/mountinfo", "utf8").catch(() => null);
  if (mountinfo) return mountFor(directory, mountinfo);
  const type = await statfs(directory).then((info) => LINUX_FS_MAGIC.get(Number(info.type)), () => undefined);
  return type ? { fstype: type, readOnly: false } : null;
}

/** Filesystem issues for a mount. Exported for tests. */
export function filesystemIssues(mount: MountInfo | null): StorageCheckResult {
  const report = new Report();
  checkFilesystem(report, mount);
  return report.result();
}

function checkFilesystem(report: Report, mount: MountInfo | null) {
  if (!mount) return;
  const fstype = mount.fstype.toLowerCase();
  if (mount.readOnly) {
    report.error("storage_read_only", "The database folder is on a read-only mount.",
      "Mount the database folder read-write, or set database.sqlite.path to a writable local disk.");
  }
  if (NETWORK_FS.has(fstype)) {
    report.error("storage_network_filesystem", `The database folder is on a network filesystem (${fstype}). SQLite write-ahead logging is not safe there.`,
      "Set database.sqlite.path to a folder on a local disk (for Docker, bind a local SSD folder or use a named volume), or use PostgreSQL."
      + (fstype === "9p" ? " On Docker Desktop for Windows, a folder on a Windows drive (for example C:\\tantalar) uses 9p: use a named volume or a folder inside the WSL 2 Linux file system." : ""));
  } else if (HOST_SHARE_FS.has(fstype)) {
    report.warn("storage_host_share", `The database folder is shared from the host computer (${fstype}). Docker Desktop uses this for folders from Windows or macOS. SQLite locking on this storage is not verified.`,
      "Use a named Docker volume for the database folder.");
  } else if (POOLED_FS.has(fstype)) {
    report.warn("storage_pooled_filesystem", `The database folder is on pooled FUSE storage (${fstype}). The pool can put the database and its journal files on different disks.`,
      "Put the database on one direct disk path, for example an Unraid pool path such as /mnt/cache/appdata or an exclusive share. Keep the database and its -wal and -shm files together.");
  } else if (fstype === "fuse" || fstype.startsWith("fuse.") || fstype === "fuseblk") {
    report.warn("storage_fuse_filesystem", `The database folder is on FUSE storage (${fstype}). Locking and shared memory on this storage are not verified.`,
      "Prefer a folder on a local disk for database.sqlite.path.");
  }
}

/** Linux kernel dev_t from a userspace st_dev (glibc encoding). */
function deviceKey(dev: bigint, ino: bigint): string {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${major}:${minor}:${ino}`;
}

/**
 * Keys `major:minor:inode` of files that hold a POSIX, OFD or flock lock, from
 * /proc/locks text. The kernel lists only locks of processes in the reader's
 * PID namespace, so another Docker container is not visible. Exported for tests.
 */
export function lockedFiles(procLocks: string): Set<string> {
  const keys = new Set<string>();
  for (const line of procLocks.split("\n")) {
    const match = /\s([0-9a-f]+):([0-9a-f]+):(\d+)\s/.exec(line);
    if (match) keys.add(`${BigInt(`0x${match[1]}`)}:${BigInt(`0x${match[2]}`)}:${match[3]}`);
  }
  return keys;
}

/** Linux: true when a process in this PID namespace holds a lock on the database or its -shm file. */
async function inUse(dbPath: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const procLocks = await readFile("/proc/locks", "utf8").catch(() => null);
  if (!procLocks) return false;
  const locked = lockedFiles(procLocks);
  for (const path of [dbPath, `${dbPath}-shm`]) {
    const info = await stat(path, { bigint: true }).catch(() => null);
    if (info && locked.has(deviceKey(info.dev, info.ino))) return true;
  }
  return false;
}

/** Temporary check folders that an interrupted boot check left beside the database. Reported, never removed. */
async function leftoverCheckFolders(report: Report, directory: string) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const folders = entries.filter(entry => entry.isDirectory() && entry.name.startsWith(CHECK_FOLDER_PREFIX));
  if (!folders.length) return;
  let bytes = 0;
  for (const { name } of folders) {
    for (const file of await readdir(join(directory, name)).catch(() => [] as string[])) {
      const info = await lstat(join(directory, name, file)).catch(() => null);
      if (info?.isFile()) bytes += info.size;
    }
  }
  report.warn("storage_check_leftover", `${folders.length} temporary check ${folders.length === 1 ? "folder" : "folders"} may remain from an interrupted start (${formatBytes(bytes)}).`,
    "When no Tantalar process runs, verify the owner and contents of each folder. Keep all files if you cannot confirm that they are temporary copies.");
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * MIB ? `${(bytes / (1024 * MIB)).toFixed(1)} GiB` : `${Math.floor(bytes / MIB)} MiB`;
}

/** `needed`: bytes the check itself must write (a temporary copy), else 0. */
function checkFreeSpace(report: Report, needed: number) {
  const free = report.freeBytes;
  if (free === null) return;
  if (needed > 0 && free < needed) {
    report.error("storage_space_critical", `Only ${formatBytes(free)} is free on the database disk. Tantalar needs ${formatBytes(needed)} to check the database and its journal safely.`,
      "Free space on the database disk, or move the database to a disk with more free space. Then start Tantalar again.");
  } else if (free < LOW_FREE_BYTES + needed) {
    report.warn("storage_space_low", `Only ${formatBytes(free)} is free on the database disk.`,
      "Free space on the database disk. Backups, imports and database growth need room.");
  }
}

interface Inspection { report: Report; realDb: string; walSize: number; journalSize: number; existing: boolean }

async function inspect(sqlitePath: string, live: boolean): Promise<Inspection | Report> {
  const report = new Report();
  if (sqlitePath.includes("\0")) {
    report.error("sqlite_path_invalid", "The configured SQLite path is not valid.", "Set database.sqlite.path to a file path.");
    return report;
  }
  const configured = resolve(sqlitePath);
  // SQLite resolves symbolic links and keeps journals beside the target file.
  let dbPath = configured;
  const real = await realpath(configured).catch(() => null);
  if (real) dbPath = real;
  else {
    const realDir = await realpath(dirname(configured)).catch(() => null);
    if (realDir) dbPath = join(realDir, basename(configured));
  }

  // The nearest existing folder decides permissions, space and filesystem for a new install.
  let existingDir = dirname(dbPath);
  for (;;) {
    let info;
    try { info = await stat(existingDir); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        report.error("storage_permission_denied", "Tantalar cannot read the database folder.", "Give the Tantalar user read, write and search permission on the database folder.");
        return report;
      }
    }
    if (info) {
      if (!info.isDirectory()) {
        report.error("sqlite_directory_invalid", "A file is in the place of the database folder.", "Set database.sqlite.path to a path inside a folder.");
        return report;
      }
      break;
    }
    const parent = dirname(existingDir);
    if (parent === existingDir) break;
    existingDir = parent;
  }

  report.freeBytes = await freeBytes(existingDir);
  checkFilesystem(report, await filesystem(existingDir));
  if (!await can(existingDir, constants.W_OK | constants.X_OK)) {
    report.error("storage_not_writable", "Tantalar cannot create files in the database folder. SQLite must create its -wal and -shm files there.",
      "Give the Tantalar user write permission on the database folder (for Docker, check PUID and PGID).");
  }

  const db = await entry(dbPath);
  const sidecars = await Promise.all(SIDECARS.map(async (suffix) => ({ suffix, info: await entry(dbPath + suffix) })));
  for (const { suffix, info } of sidecars) {
    if (info.kind === "other") report.error("sqlite_path_not_file", `The database ${suffix} path is not a regular file.`, "Move the object at that path away. SQLite must create a file there.");
    if (info.kind === "denied" || info.kind === "file" && !await can(dbPath + suffix, constants.R_OK | constants.W_OK)) {
      report.error("storage_permission_denied", `Tantalar cannot read and write the database ${suffix} file.`, PERMISSION_REMEDY);
    }
  }
  const sizeOf = (suffix: string) => {
    const found = sidecars.find((item) => item.suffix === suffix)?.info;
    return found?.kind === "file" ? found.size : 0;
  };
  const walSize = sizeOf("-wal");
  const journalSize = sizeOf("-journal");
  const hasSidecar = sidecars.some(({ info }) => info.kind !== "missing");

  if (db.kind === "other") {
    report.error("sqlite_path_not_file", "The database path is not a regular file.", "Set database.sqlite.path to a file, not a folder or device.");
    return report;
  }
  if (db.kind === "denied") {
    report.error("storage_permission_denied", "Tantalar cannot read the database file.", PERMISSION_REMEDY);
    return report;
  }
  if (db.kind === "missing") {
    if (live) {
      report.error("sqlite_missing", "The database file is missing.", "Check that the database folder is mounted, and that database.sqlite.path names the live database. Then restart Tantalar.");
    }
    if (hasSidecar) {
      report.error("sqlite_orphan_sidecar", "The database file is missing, but its journal files are present. The database is probably on another disk or path.", sidecarRemedy());
    }
    checkFreeSpace(report, 0);
    return { report, realDb: dbPath, walSize, journalSize, existing: false };
  }
  if (!await can(dbPath, constants.R_OK | constants.W_OK)) {
    report.error("storage_permission_denied", "Tantalar cannot read and write the database file.", PERMISSION_REMEDY);
  }
  if (db.size === 0) {
    // SQLite deletes a -wal file beside an empty database, and replays a journal onto it.
    if (walSize > 0 || journalSize > 0) {
      report.error("sqlite_orphan_sidecar", "The database file is empty, but its journal files hold data. SQLite would discard or misapply that data.", sidecarRemedy());
    }
    checkFreeSpace(report, 0);
    return { report, realDb: dbPath, walSize, journalSize, existing: false };
  }

  const header = await readBytes(dbPath, 100).catch(() => null);
  if (!header || header.length < 100 || !header.subarray(0, 16).equals(SQLITE_MAGIC) || ![1, 2].includes(header[18]!) || ![1, 2].includes(header[19]!)) {
    report.error("sqlite_not_database", "The database file is not a valid SQLite database.", `${keepFilesRemedy()} Then restore the database from a backup.`);
    return report;
  }
  const rawPageSize = header.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  const walMode = header[18] === 2 && header[19] === 2;

  if (walSize > 0) {
    const wal = await readBytes(dbPath + "-wal", 32).catch(() => null);
    if (!wal || wal.length < 32 || !WAL_MAGIC.has(wal.readUInt32BE(0)) || wal.readUInt32BE(4) !== WAL_VERSION) {
      report.error("sqlite_wal_invalid", "The database -wal file is not a valid SQLite write-ahead log. SQLite cannot read it and would overwrite it.",
        `${keepFilesRemedy()} If a matching -wal file exists, put it beside the database. Otherwise move this -wal file to the safe folder and start Tantalar again.`);
    } else if (walSize > 32 && wal.readUInt32BE(8) !== pageSize) {
      report.error("sqlite_wal_mismatch", "The database -wal file belongs to a different database: its page size does not match.", foreignWalRemedy());
    } else if (walSize > 32 && !walMode) {
      report.error("sqlite_wal_mismatch", "A -wal file with data is beside a database that is not in write-ahead mode. The -wal file is probably from another copy of the database.", foreignWalRemedy());
    }
  }
  if (live && !walMode) {
    report.warn("sqlite_wal_inactive", "SQLite write-ahead logging is not active on the database file.", "Restart Tantalar. If this warning stays, move the database to a local disk.");
  }

  await leftoverCheckFolders(report, dirname(dbPath));
  checkFreeSpace(report, !live && (walSize > 0 || journalSize > 0) ? db.size + walSize + journalSize : 0);
  return { report, realDb: dbPath, walSize, journalSize, existing: true };
}

const memoryResult = (): StorageCheckResult => ({ dialect: "sqlite", status: "ok", freeBytes: null, issues: [] });
const isMemory = (path: string) => path === "" || path === ":memory:";

/**
 * On-demand storage check for the UI, safe while the server runs: it reads
 * file metadata and headers only, and never opens the database.
 * `undefined` means PostgreSQL: nothing is probed.
 */
export async function checkStorage(sqlitePath?: string): Promise<StorageCheckResult> {
  if (sqlitePath === undefined) return { dialect: "postgres", status: "ok", freeBytes: null, issues: [] };
  if (isMemory(sqlitePath)) return memoryResult();
  const inspection = await inspect(sqlitePath, true);
  return (inspection instanceof Report ? inspection : inspection.report).result();
}

/**
 * Boot preflight: everything `checkStorage` does, a check for other processes
 * that hold the database open (Linux, same PID namespace only), plus a full
 * integrity_check. Never replay a journal against the original database.
 */
export async function preflightSqlite(sqlitePath: string): Promise<StorageCheckResult> {
  if (isMemory(sqlitePath)) return memoryResult();
  const inspection = await inspect(sqlitePath, false);
  if (inspection instanceof Report) return inspection.result();
  const { report, realDb, walSize, journalSize, existing } = inspection;
  if (!existing || report.hasError()) return report.result();
  if (await inUse(realDb)) {
    report.error("sqlite_in_use", "Another process has the database open. Two Tantalar servers must not use the same database.",
      "Stop the other Tantalar server or program that uses the database, then start Tantalar again. Tantalar did not change any file.");
    return report.result();
  }

  const journalData = walSize > 0 || journalSize > 0;
  let work: string | null = null;
  try {
    let target = realDb;
    if (journalData) {
      work = await mkdtemp(join(dirname(realDb), CHECK_FOLDER_PREFIX));
      target = join(work, "check.db");
      await copyFile(realDb, target, constants.COPYFILE_FICLONE);
      if (walSize > 0) await copyFile(`${realDb}-wal`, `${target}-wal`, constants.COPYFILE_FICLONE);
      if (journalSize > 0) await copyFile(`${realDb}-journal`, `${target}-journal`, constants.COPYFILE_FICLONE);
    }
    let healthy = false;
    try {
      // The copy replays the WAL or hot rollback journal as the real open would.
      // quick_check misses some foreign-WAL damage that integrity_check finds.
      const probe = new Database(target, { readonly: !journalData, fileMustExist: true });
      try { healthy = probe.pragma("integrity_check", { simple: true }) === "ok"; } finally { probe.close(); }
    } catch { healthy = false; }
    if (!healthy) {
      report.error("sqlite_integrity_failed",
        journalData
          ? "The database failed the SQLite integrity check with its journal files applied. The -wal or -journal file may belong to another copy of the database."
          : "The database failed the SQLite integrity check.",
        `${keepFilesRemedy()} Then restore the database from a backup, or put the matching journal files beside it. To apply a pending configuration import instead, move the damaged files away first.`);
    }
  } catch {
    report.error("storage_check_failed", "Tantalar could not make a temporary copy of the database to check it.",
      "Check free space and write permission in the database folder. Then start Tantalar again.");
  } finally {
    if (work) await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
  return report.result();
}

export interface StorageLogger {
  info?(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

/** Boot guard: log warnings, and throw `StoragePreflightError` on any error. */
export async function assertSqliteStorage(sqlitePath: string, log?: StorageLogger): Promise<StorageCheckResult> {
  // integrity_check reads the whole file: on a slow disk a large database takes minutes.
  const size = isMemory(sqlitePath) ? 0 : (await stat(sqlitePath).catch(() => null))?.size ?? 0;
  if (size > 0) log?.info?.({ databaseBytes: size }, "Checking the SQLite database before start. A large database on a slow disk can take several minutes.");
  const started = Date.now();
  const result = await preflightSqlite(sqlitePath);
  if (size > 0) log?.info?.({ durationMs: Date.now() - started, status: result.status }, "SQLite database check finished.");
  for (const issue of result.issues) {
    if (issueLevel.get(issue) === "warning") log?.warn({ code: issue.code, remedy: issue.remedy }, issue.message);
  }
  if (result.status === "error") {
    // The path goes only to the operator log, never into the result.
    log?.error({ sqlitePath, issues: result.issues }, "SQLite storage check failed. Tantalar did not open the database.");
    throw new StoragePreflightError(result);
  }
  return result;
}
