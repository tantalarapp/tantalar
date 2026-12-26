import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import type { ReadStream } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { PluginDocumentStore, type Db } from "@tantalar/db";
import { unsecret } from "@tantalar/config";
import type { Kysely } from "kysely";
import { nextRunAt, type Scheduler } from "./scheduler.js";
import { validSecretValue } from "./secret-store.js";
import { validateFlowDefinition } from "@tantalar/contracts";
import { CONFIGURATION_LIMIT, hasTable, storedFlows, writeConfigurationFile, type ExportedFlow } from "./backup-snapshot.js";
import { freeBytes } from "./storage-check.js";

export { CONFIGURATION_LIMIT };
const OWNER = "core.backups";
const JOB = "core::backup";
/** Another server can use the same backup directory at the same time. Its unfinished file is younger than this. */
const UNFINISHED_AGE_MS = 60 * 60 * 1000;
const UNFINISHED = /^(configuration-(safety-)?|import-|tantalar-(auto|config)-[\dTZ-]+-)[a-f0-9-]{36}[a-z.]*([a-f0-9-]{36})?\.tmp(-journal|-wal|-shm)?$/;
const fail = (message: string, statusCode = 400): never => { throw Object.assign(new Error(message), { statusCode }); };
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Secrets = { version: 1; secrets: Record<string, Record<string, string>> };
interface RuntimeConfiguration { config: Record<string, unknown>; environment: Record<string, string> }
interface ConfigurationFile extends RuntimeConfiguration {
  format: "tantalar-configuration";
  version: 1;
  createdAt: string;
  database: { encoding: "base64"; sha256: string; data: string };
  secrets: Secrets;
  /**
   * Flow definitions held in `database`, listed for review and checked on
   * import. Never run history, never secrets. Older files have no section.
   */
  flows?: ExportedFlow[];
}
export interface BackupSettings { directory: string; retention: number }

async function atomicWrite(path: string, value: string | Buffer) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, value, { mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function readJson(path: string): Promise<unknown | null> {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateRuntime(value: unknown): asserts value is RuntimeConfiguration {
  if (!object(value) || !object(value.config) || !object(value.environment)) return fail("Invalid configuration mapping.");
  const check = (node: unknown, depth = 0) => {
    if (depth > 40) fail("Configuration is nested too deeply.");
    if (node && typeof node === "object") for (const [key, child] of Object.entries(node)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) fail("Unsafe configuration key.");
      check(child, depth + 1);
    }
  };
  check(value);
  for (const [name, secret] of Object.entries(value.environment)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || !name.startsWith("TANTALAR_SECRET_") && !name.startsWith("TANTALAR_WEBHOOK_") || typeof secret !== "string" || secret.includes("\0")) {
      fail("Invalid credential environment entry.");
    }
  }
  const config = value.config;
  if (!object(config.server) || typeof config.server.host !== "string" || !Number.isInteger(config.server.port) || Number(config.server.port) < 0 || Number(config.server.port) > 65535
    || !object(config.plugins) || !object(config.plugins.set) || !Array.isArray(config.plugins.requiredCapabilities)
    || !object(config.auth) || !Number.isFinite(config.auth.sessionTtlSeconds) || Number(config.auth.sessionTtlSeconds) <= 0
    || !object(config.scheduler) || !Number.isFinite(config.scheduler.tickMs) || Number(config.scheduler.tickMs) < 1) fail("Invalid server, plugin, authentication or scheduler configuration.");
}

/**
 * The `flows` section is host security policy (HTTP allowlist, script
 * opt-in). It comes only from host YAML or env layers on each server, so a
 * configuration file never carries it in or out.
 */
export function withoutHostPolicy(config: Record<string, unknown>): Record<string, unknown> {
  // deepMerge treats a trailing "+" as an append marker and strips one per
  // merge, so "flows+", "flows++", ... would all become "flows" later.
  return Object.fromEntries(Object.entries(config).filter(([key]) => !HOST_POLICY_KEY.test(key)));
}
export const HOST_POLICY_KEY = /^(flows|remote)\+*$/;

/** An optional `flows` section must list exactly the flows stored in the file's database. */
function checkFlowSection(section: unknown, stored: ExportedFlow[]): void {
  if (section === undefined) return; // Files written before flows existed.
  if (!Array.isArray(section) || section.length !== stored.length) fail("Flow definitions do not match the configuration database.");
  const byId = new Map(stored.map(flow => [flow.id, flow]));
  const seen = new Set<string>();
  for (const entry of section as unknown[]) {
    if (!object(entry) || Object.keys(entry).some(key => !["id", "name", "description", "enabled", "definition"].includes(key))) fail("Invalid flows section.");
    const flow = entry as Record<string, unknown>;
    const result = validateFlowDefinition(flow.definition);
    if (!result.ok) return fail(`Invalid flow definition in flows section: ${result.issues[0]?.path || "definition"} ${result.issues[0]?.message ?? ""}`.trim());
    const match = typeof flow.id === "string" ? byId.get(flow.id) : undefined;
    if (!match) return fail("Flow definitions do not match the configuration database.");
    if (seen.has(match.id) || flow.name !== match.name || flow.description !== match.description || flow.enabled !== match.enabled
      || JSON.stringify(result.definition) !== JSON.stringify(match.definition)) fail("Flow definitions do not match the configuration database.");
    seen.add(match.id);
  }
}

async function preserveRuntimeFiles(dataDir: string, overwrite: boolean): Promise<void> {
  for (const name of [".secrets.json", "configuration.runtime.json"]) {
    const target = join(dataDir, `${name}.pre-restore`);
    if (!overwrite && await stat(target).catch(() => null)) continue;
    const content = await readFile(join(dataDir, name)).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (content) await atomicWrite(target, content);
  }
}

/** Apply only before opening the database. The pending file is a replayable recovery journal. */
export async function applyPendingConfiguration(dataDir: string, sqlitePath: string): Promise<void> {
  const pending = join(dataDir, "configuration.pending.json");
  const value = await readJson(pending);
  if (!value) return;
  validateRuntime(value);
  const file = value as ConfigurationFile;
  const bytes = Buffer.from(file.database.data, "base64");
  if (hash(bytes) !== file.database.sha256) fail("Pending configuration checksum failed.");
  // Preserve the last live state, including writes made after the import was staged.
  // The boot storage preflight has already checked the live database.
  const safety = join(dataDir, "configuration.pre-restore.db");
  const size = async (path: string) => (await stat(path).catch(() => null))?.size ?? 0;
  const liveExists = Boolean(await stat(sqlitePath).catch(() => null));
  const needsSafety = liveExists && !await stat(safety).catch(() => null);
  const needed = bytes.length + (needsSafety ? await size(sqlitePath) + await size(`${sqlitePath}-wal`) : 0);
  const free = await freeBytes(dataDir);
  if (free !== null && free < needed) {
    fail("Not enough free space to apply the pending configuration import. The live database was not changed. Free space on the database disk, then restart Tantalar.", 507);
  }
  if (needsSafety) {
    const live = new Database(sqlitePath, { readonly: true });
    const temporary = `${safety}.tmp`;
    await writeFile(temporary, "", { mode: 0o600 });
    try { await live.backup(temporary); } finally { live.close(); }
    // Never replace the live database unless its safety copy is verified.
    let verified = false;
    try {
      // The temporary file is ours: rollback mode leaves no -wal or -shm beside it.
      const check = new Database(temporary);
      try {
        check.pragma("journal_mode = DELETE");
        verified = check.pragma("integrity_check", { simple: true }) === "ok";
      } finally { check.close(); }
    } catch { verified = false; }
    if (!verified) {
      await rm(temporary, { force: true });
      fail("The safety copy of the live database failed its integrity check. The pending configuration import was not applied and the live database was not changed.", 500);
    }
    await preserveRuntimeFiles(dataDir, true);
    await rename(temporary, safety);
  } else if (!liveExists) {
    // The operator moved the live database away: still keep the current settings and credentials once.
    await preserveRuntimeFiles(dataDir, false);
  }
  await atomicWrite(join(dataDir, ".secrets.json"), JSON.stringify(file.secrets));
  await atomicWrite(join(dataDir, "configuration.runtime.json"), JSON.stringify({ config: withoutHostPolicy(file.config), environment: file.environment }));
  await rm(`${sqlitePath}-wal`, { force: true });
  await rm(`${sqlitePath}-shm`, { force: true });
  await atomicWrite(sqlitePath, bytes);
  const restored = new Database(sqlitePath);
  try {
    restored.exec("DELETE FROM sessions");
    // Jellyfin device tokens end with the sessions: a token in the file may be revoked since then.
    if (hasTable(restored, "device_tokens")) {
      restored.prepare("UPDATE device_tokens SET revoked_at = ? WHERE revoked_at IS NULL").run(new Date().toISOString());
    }
    // Run history is never restored, even from a hand-built file.
    if (hasTable(restored, "automation_flow_runs")) restored.exec("DELETE FROM automation_flow_runs");
  } finally { restored.close(); }
  await rm(pending);
}

export async function readRuntimeConfiguration(dataDir: string): Promise<RuntimeConfiguration | null> {
  const value = await readJson(join(dataDir, "configuration.runtime.json"));
  if (value === null) return null;
  validateRuntime(value);
  return value;
}

export class Backups {
  #busy = false;
  readonly store: PluginDocumentStore;
  constructor(readonly db: Kysely<Db>, readonly dataDir: string, readonly sqlitePath: string | undefined,
    readonly config: Record<string, unknown>, readonly scheduler?: Scheduler) { this.store = new PluginDocumentStore(db); }

  async register() {
    // At the start, no backup of this server runs.
    await this.#removeUnfinished();
    await this.scheduler?.declareJob("core", "backup", "daily 02:00", async () => {
      const result = await this.save(true);
      return { outcome: `Configuration backup saved to ${result.path}.`, counts: { bytes: result.bytes } };
    }, { name: "Configuration backup", scope: "Complete configuration and database", enabled: Boolean(this.sqlitePath), resource: "configuration-backup" });
  }

  async settings() {
    const saved = (await this.store.get(OWNER, "settings"))?.doc as BackupSettings | undefined;
    const job = (await this.scheduler?.listJobs())?.find(job => job.jobKey === JOB);
    return { directory: saved?.directory ?? join(this.dataDir, "backups"), retention: saved?.retention ?? 7,
      supported: Boolean(this.sqlitePath), enabled: Boolean(job?.enabled), schedule: job?.schedule ?? "daily 02:00",
      nextRunAt: job?.nextRunAt ?? null, latestRun: job?.latestRun ?? null,
      pendingImport: Boolean(await stat(join(this.dataDir, "configuration.pending.json")).catch(() => null)) };
  }

  async update(input: BackupSettings & { enabled: boolean; schedule: string }) {
    if (!this.sqlitePath) fail("Configuration backups require SQLite storage.", 503);
    if (!this.scheduler) fail("Scheduler is unavailable.", 503);
    if (!nextRunAt(input.schedule) || !Number.isInteger(input.retention) || input.retention < 0 || input.retention > 3650 || !input.directory.trim() || input.directory.includes("\0")) fail("Invalid backup settings.");
    const directory = resolve(input.directory.trim());
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await this.scheduler!.updateJob(JOB, { schedule: input.schedule, enabled: input.enabled });
    await this.store.put(OWNER, "settings", { directory, retention: input.retention });
    return this.settings();
  }

  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.#busy) fail("A configuration operation is already running.", 409);
    this.#busy = true;
    try { return await work(); } finally { this.#busy = false; }
  }

  /** A server that stopped during a backup leaves unfinished files, and they contain credentials. */
  async #removeUnfinished(backups?: string): Promise<void> {
    for (const directory of new Set([this.dataDir, backups ?? (await this.settings()).directory])) {
      for (const name of await readdir(directory).catch(() => [])) {
        if (!UNFINISHED.test(name)) continue;
        const path = join(directory, name);
        if (directory !== this.dataDir && Date.now() - ((await stat(path).catch(() => null))?.mtimeMs ?? 0) < UNFINISHED_AGE_MS) continue;
        await rm(path, { force: true }).catch(() => undefined);
      }
    }
  }

  /** Write a complete configuration file. The work runs in a worker thread, so films and pages go on. */
  async #write(path: string, createdAt = new Date().toISOString()): Promise<number> {
    if (!this.sqlitePath) return fail("Configuration backups require SQLite storage.", 503);
    return writeConfigurationFile({ sqlitePath: this.sqlitePath, dataDir: this.dataDir, createdAt, path,
      config: JSON.stringify(withoutHostPolicy(unsecret(this.config) as Record<string, unknown>)) });
  }

  /** The configuration file as a stream. Its name on disk goes away before the first byte leaves the server. */
  async export(): Promise<{ bytes: number; stream: ReadStream }> {
    return this.exclusive(async () => {
      const path = join(this.dataDir, `configuration-${randomUUID()}.export.tmp`);
      try {
        const bytes = await this.#write(path);
        return { bytes, stream: (await open(path)).createReadStream() };
      } finally { await rm(path, { force: true }); }
    });
  }

  async snapshot(): Promise<ConfigurationFile> {
    const path = join(this.dataDir, `configuration-${randomUUID()}.export.tmp`);
    try {
      await this.#write(path);
      return JSON.parse(await readFile(path, "utf8")) as ConfigurationFile;
    } finally { await rm(path, { force: true }); }
  }

  async save(automatic = false) {
    return this.exclusive(async () => {
      const settings = await this.settings();
      await this.#removeUnfinished(settings.directory);
      const createdAt = new Date().toISOString();
      const prefix = automatic ? "tantalar-auto-" : "tantalar-config-";
      const path = join(settings.directory, `${prefix}${createdAt.replace(/[:.]/g, "-")}-${randomUUID()}.json`);
      const bytes = await this.#write(path, createdAt);
      if (automatic && settings.retention > 0) {
        const files = (await readdir(settings.directory)).filter(name => /^tantalar-auto-[\dTZ-]+-[a-f0-9-]{36}\.json$/.test(name)).sort().reverse();
        for (const name of files.slice(settings.retention)) await rm(join(settings.directory, name));
      }
      return { path, bytes, includes: ["complete database", "effective configuration", "saved credentials", "Tantalar credential environment", "flow definitions without run history"] };
    });
  }

  async stage(value: unknown) {
    return this.exclusive(async () => {
      if (!this.sqlitePath) fail("Configuration imports require SQLite storage.", 503);
      if ((await this.settings()).pendingImport) fail("An import is already pending. Restart or cancel it first.", 409);
      validateRuntime(value);
      const file = value as ConfigurationFile;
      if (file.format !== "tantalar-configuration" || file.version !== 1 || typeof file.createdAt !== "string"
        || !object(file.database) || file.database.encoding !== "base64" || typeof file.database.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.database.data)
        || !object(file.secrets) || file.secrets.version !== 1 || !object(file.secrets.secrets)) fail("Unsupported or invalid Tantalar configuration file.");
      for (const [owner, refs] of Object.entries(file.secrets.secrets)) {
        if (!object(refs) || Object.values(refs).some(secret => !validSecretValue(owner, secret))) fail("Invalid saved credentials.");
      }
      file.config = withoutHostPolicy(file.config);
      const text = JSON.stringify(file);
      if (Buffer.byteLength(text) > CONFIGURATION_LIMIT) fail("Configuration exceeds the 256 MiB file limit.", 413);
      const bytes = Buffer.from(file.database.data, "base64");
      if (hash(bytes) !== file.database.sha256) fail("Configuration database checksum failed.");
      const temporary = join(this.dataDir, `import-${randomUUID()}.tmp`);
      await atomicWrite(temporary, bytes);
      try {
        const probe = new Database(temporary, { readonly: true });
        const live = new Database(this.sqlitePath!, { readonly: true });
        try {
          const schema = (db: Database.Database) => JSON.stringify(db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all());
          if (schema(probe) !== schema(live)) fail("Configuration database schema differs. Import into the same Tantalar version.");
          if (probe.pragma("integrity_check", { simple: true }) !== "ok" || (probe.pragma("foreign_key_check") as unknown[]).length) fail("Configuration database integrity check failed.");
          if (!(probe.prepare("SELECT count(*) AS n FROM users WHERE role = 'admin' AND active = 1").get() as { n: number }).n) fail("Configuration must contain an active administrator.");
          checkFlowSection(file.flows, storedFlows(probe));
        } finally { probe.close(); live.close(); }
      } catch (error) { if ((error as { statusCode?: number }).statusCode) throw error; fail("Configuration database is unreadable."); }
      finally { await rm(temporary, { force: true }); }
      // Keep a complete safety file. Retention never deletes manual or safety backups.
      const safetyPath = join(this.dataDir, `configuration-safety-${randomUUID()}.json`);
      await this.#write(safetyPath);
      for (const name of ["configuration.pre-restore.db", ".secrets.json.pre-restore", "configuration.runtime.json.pre-restore"]) await rm(join(this.dataDir, name), { force: true });
      await atomicWrite(join(this.dataDir, "configuration.pending.json"), text);
      return { note: "Import validated. Restart Tantalar, then sign in with an administrator account from the imported file. Host configuration and environment overrides remain active. To go back, restore this server backup: " + safetyPath };
    });
  }

  async stagePath(path: string) {
    const candidate = await realpath(resolve(path)).catch(() => fail("Backup file not found."));
    // The safety file of an earlier import is beside the database, so it does not depend on the backup directory.
    const safety = dirname(candidate) === await realpath(this.dataDir) && /^configuration-safety-[a-f0-9-]{36}\.json$/.test(basename(candidate));
    const directory = safety ? dirname(candidate)
      : await realpath((await this.settings()).directory).catch(() => fail("Managed backups directory does not exist. Save a configuration first."));
    if (!candidate.startsWith(directory + sep)) fail("Path must be a file inside the managed backups directory.");
    if (!(await stat(candidate)).isFile() || (await stat(candidate)).size > CONFIGURATION_LIMIT) fail("Invalid backup file or file exceeds 256 MiB.");
    if (candidate.endsWith(".db")) {
      const file = await this.exclusive(() => this.snapshot());
      const bytes = await readFile(candidate);
      file.database = { encoding: "base64", data: bytes.toString("base64"), sha256: hash(bytes) };
      // The listed flows describe the live database, not this raw file.
      delete file.flows;
      return this.stage(file);
    }
    let value: unknown;
    try { value = JSON.parse(await readFile(candidate, "utf8")); } catch { return fail("Select a Tantalar configuration JSON file."); }
    return this.stage(value);
  }

  async cancel() { return this.exclusive(async () => { await rm(join(this.dataDir, "configuration.pending.json"), { force: true }); return { cancelled: true }; }); }
}
