/**
 * Unified durable download job store.
 *
 * Core-owned, provider-neutral persistence for every acquisition job
 * (torrent + usenet). The store enforces the transactional lifecycle:
 *  - idempotent creation per (itemKey, versionId, source) while the job is active;
 *    a failed or cancelled job is replaced and moves to the history;
 *  - progress/ETA/warning updates that never resurrect terminal jobs;
 *  - retry bookkeeping (retryCount increments, failure cleared);
 *  - removal as a FLAG — history rows are durable and never deleted;
 *  - import handoff recorded on the completed row.
 */
import { sql, type Kysely, type Selectable } from "kysely";
import type { Db, DownloadJobsTable } from "./index.js";
import {
  DOWNLOAD_JOB_STATES,
  DownloadJobError,
  SPACE_WAIT_WARNING_PREFIX,
  uuidv7,
  type DownloadJobRecord,
  type DownloadJobSource,
  type DownloadState,
} from "@tantalar/contracts";

function parseWarnings(raw: string | unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const parsed = JSON.parse(typeof raw === "string" ? raw : "[]") as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function rowToRecord(row: Selectable<DownloadJobsTable>): DownloadJobRecord {
  return {
    jobId: row.jobId,
    itemKey: row.itemKey,
    versionId: row.versionId ?? "default",
    title: row.title,
    source: row.source,
    providerPluginId: row.providerPluginId,
    providerJobId: row.providerJobId,
    state: row.state as DownloadState,
    progressPercent: row.progressPercent,
    sizeBytes: Number(row.sizeBytes),
    receivedBytes: Number(row.receivedBytes),
    etaAt: row.etaAt,
    warnings: parseWarnings(row.warnings),
    retryCount: row.retryCount,
    sourceRef: row.sourceRef,
    failureReason: row.failureReason,
    removed: row.removed === 1,
    priority: Number(row.priority ?? 0),
    importHandoffPath: row.importHandoffPath,
    correlationId: row.correlationId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Include failures saved by older installations before the first scheduler tick.
export function importFailure(job: DownloadJobRecord): string | undefined {
  if (job.removed || job.state !== "completed" || job.importHandoffPath) return;
  return job.warnings.findLast(warning => warning.startsWith("Import failed:"));
}

const ENDED_WITHOUT_DOWNLOAD: DownloadState[] = ["failed", "cancelled"];

/** A failed or cancelled entry stays in the queue, but a new download for the same item replaces it. */
export function isReplaceable(job: DownloadJobRecord): boolean {
  return !job.removed && ENDED_WITHOUT_DOWNLOAD.includes(job.state);
}

/** The current space wait of an active job, or undefined. */
export function currentSpaceWait(job: DownloadJobRecord): string | undefined {
  if (job.removed || job.state !== "queued") return;
  return job.warnings.findLast(warning => warning.startsWith(SPACE_WAIT_WARNING_PREFIX));
}

export class DownloadJobStore {
  readonly #db: Kysely<Db>;
  constructor(db: Kysely<Db>) {
    this.#db = db;
  }

  async get(jobId: string): Promise<DownloadJobRecord | null> {
    if (!jobId) throw new DownloadJobError("invalid_request", "jobId required");
    const [row] = await this.#db.selectFrom("download_jobs").selectAll().where("jobId", "=", jobId).execute();
    return row ? rowToRecord(row) : null;
  }

  /**
   * Releases that failed for an item, while a failed entry is in its queue.
   * Without this, automatic search would take turns between releases that fail.
   * A failure from before `allowedAt` does not count: a person allowed that release again.
   */
  async failedSourceRefs(itemKey: string, versionId = "default", allowedAt?: (sourceRef: string) => string | undefined): Promise<string[]> {
    const rows = await this.#db.selectFrom("download_jobs").select(["sourceRef", "removed", "createdAt"])
      .where("itemKey", "=", itemKey).where("versionId", "=", versionId)
      .where("state", "in", ENDED_WITHOUT_DOWNLOAD).execute();
    if (!rows.some(row => row.removed === 0)) return [];
    return rows.filter(row => row.createdAt > (allowedAt?.(row.sourceRef) ?? "")).map(row => row.sourceRef);
  }

  /** Active (non-removed) job for an itemKey+versionId+source, or null. */
  async findActive(itemKey: string, source: DownloadJobSource, versionId = "default"): Promise<DownloadJobRecord | null> {
    const [row] = await this.#db
      .selectFrom("download_jobs")
      .selectAll()
      .where("itemKey", "=", itemKey)
      .where("source", "=", source)
      .where("versionId", "=", versionId)
      .where("removed", "=", 0)
      .execute();
    return row ? rowToRecord(row) : null;
  }

  /** One read for the series, excluding history and keys with a different series prefix. */
  async seriesTransfers(seriesId: string): Promise<DownloadJobRecord[]> {
    const prefix = seriesId + ":";
    const rows = await this.#db.selectFrom("download_jobs").selectAll()
      .where("removed", "=", 0)
      .where("state", "in", ["queued", "downloading", "paused", "completed"])
      .where("importHandoffPath", "is", null)
      .where(sql<string>`substr(${sql.ref("itemKey")}, 1, length(${prefix}))`, "=", prefix)
      .orderBy("updatedAt", "desc").execute();
    return rows.map(rowToRecord);
  }

  /**
   * Finished transfers without an import, failed downloads and queued jobs
   * that wait for free space, oldest change first. Removed, cancelled and
   * imported jobs never match, so a poll does not read the history.
   */
  async listUnresolved(): Promise<DownloadJobRecord[]> {
    const rows = await this.#db.selectFrom("download_jobs").selectAll()
      .where("removed", "=", 0)
      .where(eb => eb.or([
        eb.and([eb("state", "=", "completed"), eb("importHandoffPath", "is", null)]),
        eb("state", "=", "failed"),
        eb.and([eb("state", "=", "queued"), eb(sql<string>`cast(${sql.ref("warnings")} as text)`, "like", `%"${SPACE_WAIT_WARNING_PREFIX}%`)]),
      ]))
      .orderBy("updatedAt").orderBy("jobId").execute();
    return rows.map(rowToRecord);
  }

  /** Releases held by another version, including imports still in the catalog. */
  async siblingSourceRefs(itemKey: string, versionId = "default"): Promise<string[]> {
    const rows = await this.#db.selectFrom("download_jobs as job").select("job.sourceRef").distinct()
      .where("job.itemKey", "=", itemKey)
      .where(eb => eb.or([
        eb.and([eb("job.versionId", "!=", versionId), eb("job.removed", "=", 0), eb("job.state", "not in", ["failed", "cancelled"])]),
        // Confirmed moves change the installed version, not acquisition history.
        eb.exists(eb.selectFrom("media_catalog as file").select("file.fileId")
          .whereRef("file.itemKey", "=", "job.itemKey").where("file.versionId", "!=", versionId)
          .whereRef("file.path", "=", "job.importHandoffPath")),
      ])).execute();
    return rows.map(row => row.sourceRef);
  }

  async findByProvider(providerPluginId: string, providerJobId: string): Promise<DownloadJobRecord | null> {
    const row = await this.#db
      .selectFrom("download_jobs")
      .selectAll()
      .where("providerPluginId", "=", providerPluginId)
      .where("providerJobId", "=", providerJobId)
      .executeTakeFirst();
    return row ? rowToRecord(row) : null;
  }

  async create(input: {
    itemKey: string;
    versionId?: string;
    title: string;
    source: DownloadJobSource;
    providerPluginId: string;
    providerJobId: string;
    sourceRef: string;
    sizeBytes?: number;
    jobId?: string;
    correlationId?: string;
  }): Promise<{ record: DownloadJobRecord; created: boolean; replaced?: DownloadJobRecord }> {
    for (const [k, v] of Object.entries({
      itemKey: input.itemKey,
      versionId: input.versionId ?? "default",
      title: input.title,
      sourceRef: input.sourceRef,
      providerPluginId: input.providerPluginId,
      providerJobId: input.providerJobId,
    })) {
      if (typeof v !== "string" || v.length === 0)
        throw new DownloadJobError("invalid_request", `${k} required`);
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(input.sourceRef)) {
      throw new DownloadJobError("invalid_request", "sourceRef must be a SHA-256 fingerprint");
    }
    if (input.correlationId !== undefined && input.correlationId.length === 0) {
      throw new DownloadJobError("invalid_request", "correlationId must not be empty");
    }
    const existing = await this.findActive(input.itemKey, input.source, input.versionId ?? "default");
    if (existing && !isReplaceable(existing)) return { record: existing, created: false };
    // Some clients name a download after its content, so a second add gives the same identity. That entry starts again.
    if (existing && existing.providerPluginId === input.providerPluginId && existing.providerJobId === input.providerJobId) {
      await this.#db.updateTable("download_jobs").set({
        state: "queued", failureReason: null, retryCount: existing.retryCount + 1, updatedAt: new Date().toISOString(),
        title: input.title, sourceRef: input.sourceRef, correlationId: input.correlationId ?? null,
      }).where("jobId", "=", existing.jobId).where("removed", "=", 0).where("state", "in", ENDED_WITHOUT_DOWNLOAD).execute();
      return { record: await this.getOrThrow(existing.jobId), created: false };
    }
    const now = new Date().toISOString();
    const jobId = input.jobId ?? uuidv7();
    const row: Selectable<DownloadJobsTable> = {
      jobId,
      itemKey: input.itemKey,
      versionId: input.versionId ?? "default",
      title: input.title,
      source: input.source,
      providerPluginId: input.providerPluginId,
      providerJobId: input.providerJobId,
      state: "queued",
      progressPercent: 0,
      sizeBytes: Math.max(0, Math.trunc(input.sizeBytes ?? 0)),
      receivedBytes: 0,
      etaAt: null,
      warnings: "[]",
      retryCount: 0,
      sourceRef: input.sourceRef,
      failureReason: null,
      removed: 0,
      priority: 0,
      importHandoffPath: null,
      correlationId: input.correlationId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      const insert = async (db: Kysely<Db>) => {
        // Conditional: a retry can make the old entry active in the meantime. The insert then loses.
        if (existing) await db.updateTable("download_jobs").set({ removed: 1, updatedAt: now })
          .where("jobId", "=", existing.jobId).where("state", "in", ENDED_WITHOUT_DOWNLOAD).execute();
        await db.insertInto("download_jobs").values(row).execute();
      };
      // One transaction, so a failed insert keeps the old entry in the queue.
      if (existing && !this.#db.isTransaction) await this.#db.transaction().execute(insert);
      else await insert(this.#db);
    } catch (err) {
      // Lost a race against a concurrent identical add.
      const msg = String((err as Error).message);
      if (msg.includes("UNIQUE") || (err as { code?: string }).code === "23505") {
        const winner = await this.findActive(input.itemKey, input.source, input.versionId ?? "default");
        if (winner && !isReplaceable(winner)) return { record: winner, created: false };
      }
      throw err;
    }
    return { record: rowToRecord(row), created: true, ...(existing ? { replaced: existing } : {}) };
  }

  /** Progress update. Refuses to mutate terminal jobs (completed/failed/cancelled). */
  async updateProgress(
    jobId: string,
    patch: {
      state?: DownloadState;
      progressPercent?: number;
      sizeBytes?: number;
      receivedBytes?: number;
      etaAt?: string | null;
      warning?: string;
      /**
       * The current space wait text, or null when the job does not wait. It
       * replaces the earlier wait text, so the list keeps at most one.
       */
      spaceWait?: string | null;
      /** Queue priority; higher runs first. */
      priority?: number;
  },
  ): Promise<DownloadJobRecord> {
    const current = await this.getOrThrow(jobId);
    if (!DOWNLOAD_JOB_STATES.has(current.state)) throw new DownloadJobError("invalid_request", `bad state ${current.state}`);
    if ((current.state === "completed" || current.state === "cancelled") && patch.state !== undefined && patch.state !== current.state) {
      throw new DownloadJobError("invalid_request", `job ${jobId} is ${current.state} and cannot move to ${patch.state}`);
    }
    const warnings = patch.spaceWait === undefined
      ? [...current.warnings]
      : current.warnings.filter(warning => !warning.startsWith(SPACE_WAIT_WARNING_PREFIX));
    if (patch.warning !== undefined && !warnings.includes(patch.warning)) warnings.push(patch.warning);
    // Last, so an unchanged wait gives an unchanged list and no write.
    if (patch.spaceWait) warnings.push(patch.spaceWait);
    const updates: Partial<Selectable<DownloadJobsTable>> = { updatedAt: new Date().toISOString() };
    if (patch.state !== undefined) {
      if (!DOWNLOAD_JOB_STATES.has(patch.state)) throw new DownloadJobError("invalid_request", `bad state ${patch.state}`);
      updates.state = patch.state;
      if (patch.state !== "failed") updates.failureReason = null;
      if (patch.state !== "downloading" && patch.etaAt === undefined) updates.etaAt = null;
    }
    if (patch.progressPercent !== undefined) {
      updates.progressPercent = Math.max(0, Math.min(100, Math.round(patch.progressPercent)));
    }
    if (patch.sizeBytes !== undefined) updates.sizeBytes = Math.max(0, Math.trunc(patch.sizeBytes));
    if (patch.receivedBytes !== undefined) updates.receivedBytes = Math.max(0, Math.trunc(patch.receivedBytes));
    if (patch.etaAt !== undefined) updates.etaAt = patch.etaAt;
    if (patch.priority !== undefined) {
      if (!Number.isInteger(patch.priority)) throw new DownloadJobError("invalid_request", "priority must be an integer");
      updates.priority = patch.priority;
    }
    updates.warnings = JSON.stringify(warnings);
    // Idle queue polls repeat the same status every 2 s. Skip those writes. Active
    // downloads still write each poll: the queue page derives speed from updatedAt.
    const unchanged = current.state !== "downloading"
      && (updates.state ?? current.state) === current.state
      && (updates.failureReason === undefined || current.failureReason === null)
      && (updates.progressPercent ?? current.progressPercent) === current.progressPercent
      && (updates.sizeBytes ?? current.sizeBytes) === current.sizeBytes
      && (updates.receivedBytes ?? current.receivedBytes) === current.receivedBytes
      && (updates.etaAt === undefined || updates.etaAt === current.etaAt)
      && (updates.priority ?? current.priority) === current.priority
      && warnings.length === current.warnings.length
      && warnings.every((warning, index) => warning === current.warnings[index]);
    if (unchanged) return current;
    // A failure keeps the time it happened. Later notes and priority changes are not a new failure.
    const failure = importFailure(current);
    if ((current.state === "failed" && (updates.state ?? current.state) === "failed")
      || (failure !== undefined && failure === importFailure({ ...current, warnings }))) updates.updatedAt = current.updatedAt;
    await this.#db.updateTable("download_jobs").set(updates).where("jobId", "=", jobId).execute();
    const next = await this.getOrThrow(jobId);
    return next;
  }

  /** Mark failure durably; the record stays in history. A new reason for the same failure keeps its time. */
  async markFailed(jobId: string, reason: string): Promise<DownloadJobRecord> {
    const current = await this.getOrThrow(jobId);
    if (current.state === "completed") throw new DownloadJobError("invalid_request", "completed jobs cannot fail retroactively");
    await this.#db
      .updateTable("download_jobs")
      .set({ state: "failed", failureReason: reason, etaAt: null, updatedAt: current.state === "failed" ? current.updatedAt : new Date().toISOString() })
      .where("jobId", "=", jobId)
      .execute();
    return this.getOrThrow(jobId);
  }

  /**
   * Fail a job its client no longer has, in one conditional write. Returns
   * null when the job was removed or reached a final state in the meantime.
   */
  async markLost(jobId: string, reason: string): Promise<DownloadJobRecord | null> {
    const result = await this.#db
      .updateTable("download_jobs")
      .set({ state: "failed", failureReason: reason, etaAt: null, updatedAt: new Date().toISOString() })
      .where("jobId", "=", jobId)
      .where("removed", "=", 0)
      .where("state", "not in", ["completed", "failed", "cancelled"])
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0 ? this.getOrThrow(jobId) : null;
  }

  /** Release only the import. The provider has already completed the download. */
  async retryImport(jobId: string): Promise<boolean> {
    const job = await this.getOrThrow(jobId);
    if (!importFailure(job)) return false;
    const result = await this.#db.updateTable("download_jobs")
      .set({
        warnings: JSON.stringify(job.warnings.filter(warning => !warning.startsWith("Import failed:"))),
        retryCount: job.retryCount + 1,
        updatedAt: new Date().toISOString(),
      })
      .where("jobId", "=", jobId)
      .where("removed", "=", 0)
      .where("state", "=", "completed")
      .where("importHandoffPath", "is", null)
      .where("retryCount", "=", job.retryCount)
      .where("updatedAt", "=", job.updatedAt)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  /** Retry a failed job: clears failure, bumps retryCount, back to queued. */
  async retry(jobId: string): Promise<DownloadJobRecord> {
    const current = await this.getOrThrow(jobId);
    if (current.removed) throw new DownloadJobError("invalid_request", "removed jobs cannot be retried");
    if (!(current.state === "failed" || current.state === "paused"))
      throw new DownloadJobError("invalid_request", `only failed or paused jobs can be retried (state=${current.state})`);
    await this.#db
      .updateTable("download_jobs")
      .set({
        state: "queued",
        failureReason: null,
        etaAt: null,
        retryCount: current.retryCount + 1,
        updatedAt: new Date().toISOString(),
      })
      .where("jobId", "=", jobId)
      .execute();
    return this.getOrThrow(jobId);
  }

  /**
   * Queue removal: flag only. The row stays forever as durable history.
   */
  async remove(jobId: string): Promise<{ flagged: boolean }> {
    await this.getOrThrow(jobId);
    await this.#db
      .updateTable("download_jobs")
      .set({ removed: 1, etaAt: null, updatedAt: new Date().toISOString() })
      .where("jobId", "=", jobId)
      .execute();
    return { flagged: true };
  }

  /** Record the import handoff on a completed job. */
  async recordImportHandoff(jobId: string, path: string): Promise<DownloadJobRecord> {
    const current = await this.getOrThrow(jobId);
    if (current.importHandoffPath) return current; // idempotent handoff
    if (current.state !== "completed") throw new DownloadJobError("invalid_request", "handoff requires a completed job");
    await this.#db
      .updateTable("download_jobs")
      .set({ importHandoffPath: path, updatedAt: new Date().toISOString() })
      .where("jobId", "=", jobId)
      .execute();
    return this.getOrThrow(jobId);
  }

  /**
   * Durable history: active queue first (queue order), then terminal and
   * removed rows newest-first. Never deletes anything.
   */
  async list(opts: { includeHistory?: boolean } = {}): Promise<DownloadJobRecord[]> {
    // The download sync calls this each second. Removed rows are never deleted, so leave them out of the read.
    const rows = await this.#db.selectFrom("download_jobs").selectAll()
      .$if(!opts.includeHistory, (query) => query.where("removed", "=", 0))
      .orderBy("createdAt asc").execute();
    const records = rows.map(rowToRecord);
    // Active first in creation order, then history newest-first.
    const active = records.filter((r) => !r.removed);
    const history = records.filter((r) => r.removed).reverse();
    return [...active, ...history];
  }

  /** Every download of one item, oldest first, with those that left the queue. */
  async listForItem(itemKey: string): Promise<DownloadJobRecord[]> {
    const rows = await this.#db.selectFrom("download_jobs").selectAll()
      .where("itemKey", "=", itemKey).orderBy("createdAt").orderBy("jobId").execute();
    return rows.map(rowToRecord);
  }

  async getOrThrow(jobId: string): Promise<DownloadJobRecord> {
    const rec = await this.get(jobId);
    if (!rec) throw new DownloadJobError("unknown_job", `unknown download job ${jobId}`);
    return rec;
  }
}
