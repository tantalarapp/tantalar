/**
 * The complete configuration file, written in a worker thread.
 *
 * To make the file, the server copies, checks and compacts the database. With a
 * library of 2,500 films that needs 10 to 20 seconds, and the daily backup must
 * not stop films and pages for that time. The worker starts from this same file.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { validateFlowDefinition } from "@tantalar/contracts";

export const CONFIGURATION_LIMIT = 256 * 1024 * 1024;
// Limit: the worker holds the database bytes in memory; use a streamed archive above 180 MiB.
const DATABASE_LIMIT = 180 * 1024 * 1024;
/** A multiple of three bytes, so the parts of the base64 text join without padding. */
const PART_BYTES = 3 * 1024 * 1024;

export interface ExportedFlow { id: string; name: string; description: string; enabled: boolean; definition: unknown }
export interface SnapshotRequest {
  sqlitePath: string;
  dataDir: string;
  /** The effective configuration without host policy, as JSON. */
  config: string;
  createdAt: string;
  /** The file to write. It appears only when it is complete. */
  path: string;
}
/** The unfinished files. The server names them, so that it can remove them also when the worker dies. */
interface SnapshotJob extends SnapshotRequest { copy: string; partial: string }
type FlowRow = { id: string; name: string; description: string; enabled: number; trigger_type: string; trigger_key: string; definition_json: string };

const fail = (message: string, statusCode = 400): never => { throw Object.assign(new Error(message), { statusCode }); };

/** Capture named NNTP/webhook credentials without importing arbitrary process environment variables. */
function portableReferences(value: unknown, environment: Record<string, string>): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (["passwordEnv", "secretEnvVar"].includes(key) && typeof child === "string" && process.env[child] !== undefined) {
      const alias = /^(TANTALAR_SECRET_|TANTALAR_WEBHOOK_)/.test(child) ? child : `TANTALAR_SECRET_IMPORTED_${createHash("sha256").update(child).digest("hex").slice(0, 16).toUpperCase()}`;
      environment[alias] = process.env[child]!;
      (value as Record<string, unknown>)[key] = alias;
    } else portableReferences(child, environment);
  }
}

export function hasTable(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/** Read and strictly re-validate every stored flow. A file with an invalid flow is refused. */
export function storedFlows(db: Database.Database): ExportedFlow[] {
  if (!hasTable(db, "automation_flows")) return [];
  const rows = db.prepare("SELECT id, name, description, enabled, trigger_type, trigger_key, definition_json FROM automation_flows ORDER BY id").all() as FlowRow[];
  return rows.map(row => {
    let parsed: unknown;
    try { parsed = JSON.parse(row.definition_json); } catch { return fail("Configuration contains an unreadable flow definition."); }
    const result = validateFlowDefinition(parsed);
    if (!result.ok) return fail(`Configuration contains an invalid flow definition (${row.id}): ${result.issues[0]?.path || "definition"} ${result.issues[0]?.message ?? ""}`.trim());
    const trigger = result.definition.trigger;
    const key = trigger.type === "trigger.event" ? trigger.params.eventType : trigger.params.schedule;
    if (row.trigger_type !== trigger.type || row.trigger_key !== key || ![0, 1].includes(Number(row.enabled)) || typeof row.name !== "string" || !row.name.trim()) {
      fail(`Configuration contains an inconsistent flow record (${row.id}).`);
    }
    return { id: row.id, name: row.name, description: row.description, enabled: Number(row.enabled) === 1, definition: result.definition };
  });
}

/** Make the file from a copy of the database. Returns its size in bytes. */
async function writeSnapshot({ sqlitePath, dataDir, config: configText, createdAt, path, copy, partial }: SnapshotJob): Promise<number> {
  const source = new Database(sqlitePath, { readonly: true });
  try {
    await writeFile(copy, "", { mode: 0o600 });
    // All pages in one step. Between two steps, a write of the server starts the copy again.
    await source.backup(copy, { progress: () => 0x7fffffff });
    await chmod(copy, 0o600);
    const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => /^(TANTALAR_SECRET_|TANTALAR_WEBHOOK_)/.test(entry[0]) && entry[1] !== undefined));
    const config = JSON.parse(configText) as Record<string, unknown>;
    portableReferences(config, environment);
    let flows: ExportedFlow[];
    const probe = new Database(copy);
    try {
      probe.pragma("journal_mode = DELETE");
      probe.transaction(() => {
        for (const row of probe.prepare("SELECT plugin_id, doc_key, doc FROM plugin_documents").all() as Array<{ plugin_id: string; doc_key: string; doc: string }>) {
          const doc = JSON.parse(row.doc); portableReferences(doc, environment);
          const encoded = JSON.stringify(doc);
          if (encoded !== row.doc) probe.prepare("UPDATE plugin_documents SET doc = ? WHERE plugin_id = ? AND doc_key = ?").run(encoded, row.plugin_id, row.doc_key);
        }
        for (const row of probe.prepare("SELECT id, secret_env_var FROM outbound_webhooks").all() as Array<{ id: string; secret_env_var: string }>) {
          const ref = { secretEnvVar: row.secret_env_var }; portableReferences(ref, environment);
          if (ref.secretEnvVar !== row.secret_env_var) probe.prepare("UPDATE outbound_webhooks SET secret_env_var = ? WHERE id = ?").run(ref.secretEnvVar, row.id);
        }
        // plugin_state holds the module switches of the Plugins page. As a file setting, Enable could not undo them.
        const modules = (config.plugins as { set: Record<string, { enabled?: boolean }> }).set;
        for (const row of probe.prepare("SELECT plugin_id FROM plugin_state WHERE enabled = 0").all() as Array<{ plugin_id: string }>) {
          if (modules[row.plugin_id]) modules[row.plugin_id]!.enabled = true;
        }
        // Flow run history and run status stay on this server.
        if (hasTable(probe, "automation_flow_runs")) probe.exec("DELETE FROM automation_flow_runs");
        if (hasTable(probe, "automation_flows")) probe.exec("UPDATE automation_flows SET last_run_at = NULL, last_status = NULL");
      })();
      if (probe.pragma("integrity_check", { simple: true }) !== "ok") fail("Backup integrity check failed.", 500);
      flows = storedFlows(probe);
      probe.exec("VACUUM");
    }
    finally { probe.close(); }
    if ((await stat(copy)).size > DATABASE_LIMIT) fail("Database exceeds the 180 MiB configuration-file limit.", 413);
    const bytes = await readFile(copy);
    const secrets = await readFile(join(dataDir, ".secrets.json"), "utf8").then(text => JSON.parse(text) as unknown, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return { version: 1, secrets: {} };
      throw error;
    });
    // The database goes into the text in parts, so the memory never holds the complete file.
    const marker = randomUUID();
    const [before, after] = JSON.stringify({ format: "tantalar-configuration", version: 1, createdAt, config, environment,
      database: { encoding: "base64", sha256: createHash("sha256").update(bytes).digest("hex"), data: marker }, secrets, flows }).split(marker) as [string, string];
    const size = Buffer.byteLength(before) + Math.ceil(bytes.length / 3) * 4 + Buffer.byteLength(after);
    if (size > CONFIGURATION_LIMIT) fail("Configuration exceeds the 256 MiB file limit.", 413);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(partial, (function* () {
      yield before;
      for (let at = 0; at < bytes.length; at += PART_BYTES) yield bytes.toString("base64", at, at + PART_BYTES);
      yield after;
    })(), { mode: 0o600 });
    await rename(partial, path);
    return size;
  } finally { source.close(); }
}

type Answer = { bytes: number } | { message: string; statusCode?: number };

/** Write the configuration file in a worker thread. Returns its size in bytes. */
export async function writeConfigurationFile(request: SnapshotRequest): Promise<number> {
  const job: SnapshotJob = { ...request, copy: join(request.dataDir, `configuration-${randomUUID()}.tmp`), partial: `${request.path}.${randomUUID()}.tmp` };
  try {
    const answer = await new Promise<Answer>((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { configurationSnapshot: job } });
      let received: Answer | undefined;
      worker.once("message", (value: Answer) => { received = value; });
      worker.once("error", reject);
      // Wait for the end of the worker: then it holds no file open and its memory is free.
      worker.once("exit", (code) => received ? resolve(received) : reject(new Error(`The configuration file was not written: the worker stopped with code ${code}.`)));
    });
    if ("bytes" in answer) return answer.bytes;
    throw Object.assign(new Error(answer.message), answer.statusCode ? { statusCode: answer.statusCode } : {});
  } finally {
    for (const file of [job.copy, `${job.copy}-journal`, `${job.copy}-wal`, `${job.copy}-shm`, job.partial]) await rm(file, { force: true });
  }
}

const request = isMainThread ? undefined : (workerData as { configurationSnapshot?: SnapshotJob } | null)?.configurationSnapshot;
if (request) {
  parentPort!.postMessage(await writeSnapshot(request).then((bytes): Answer => ({ bytes }),
    (error: Error & { statusCode?: number }): Answer => ({ message: error.message, ...(error.statusCode ? { statusCode: error.statusCode } : {}) })));
}
