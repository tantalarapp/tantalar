/** Persistent jobs. One kernel owns execution; database claims prevent duplicate dispatch. */
import { uuidv7 } from "@tantalar/contracts";
import { sql, type Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import type { EventBus } from "./events.js";
import { listIssues, type OpenIssue } from "./issue-acknowledgements.js";

export interface JobResult {
  state?: "succeeded" | "skipped" | "blocked" | "partial";
  outcome: string;
  counts?: Record<string, number>;
  reasons?: string[];
  /** A library scan that kept the records of missing titles: their number and some names. */
  missing?: { titles: number; names: string[] };
}
/** How much of a running job is done. Kept in memory only. */
export interface JobProgress { done: number; total: number }
export interface JobHandler { (context: { runId: string; trigger?: string; input?: Record<string, unknown>; progress?: (progress: JobProgress) => void }): Promise<JobResult | void> | JobResult | void }
export interface JobDefinition {
  name?: string;
  scope?: string;
  protected?: boolean;
  enabled?: boolean;
  resource?: string;
  successRetention?: number;
  manualOnly?: boolean;
  /** Delay before the first scheduled run of a job that has not run yet. */
  initialDelayMs?: number;
  /** The schedule and the enabled state come from this policy only. Regular job controls refuse a change with this message. */
  policy?: string;
  /** Skip a due scheduled run, without any database write, while this returns true. Manual runs still run. */
  idle?: () => Promise<boolean>;
}
export const safeJobError = (error: unknown): string => String((error as Error)?.message ?? error)
  .replace(/https?:\/\/[^\s]+/gi, "[provider URL]")
  .replace(/((?:password|token|secret|api[-_]?key|authorization)\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]")
  .slice(0, 500);
const fail = (message: string, statusCode = 409): never => { throw Object.assign(new Error(message), { statusCode }); };

/** Daily schedules are fixed UTC, including through daylight-saving changes. */
export function nextRunAt(schedule: string, from = new Date()): Date | null {
  const every = /^every (\d+)([smh])$/.exec(schedule);
  if (every) {
    const n = Number(every[1]);
    const ms = n * ({ s: 1000, m: 60_000, h: 3_600_000 }[every[2] as "s" | "m" | "h"]);
    if (!Number.isSafeInteger(n) || n < 1 || ms > 365 * 86_400_000) return null;
    const next = new Date(from.getTime() + ms);
    return Number.isNaN(next.getTime()) ? null : next;
  }
  const daily = /^daily (\d{2}):(\d{2})$/.exec(schedule);
  if (!daily || Number(daily[1]) > 23 || Number(daily[2]) > 59) return null;
  const next = new Date(from);
  next.setUTCHours(Number(daily[1]), Number(daily[2]), 0, 0);
  if (next <= from) next.setUTCDate(next.getUTCDate() + 1);
  return Number.isNaN(next.getTime()) ? null : next;
}

export interface AttentionCounts { failed: number; warnings: number }
/** The first reasons that a partial run stored. Historical rows can lack structured details. */
function runReasons(details: string | null): string[] {
  try {
    const reasons = (JSON.parse(details ?? "{}") as { reasons?: unknown } | null)?.reasons;
    return Array.isArray(reasons) ? [...new Set(reasons.map(String))].slice(0, 3) : [];
  } catch { return []; }
}
const LIBRARY_SCAN_JOB = /^core\.library\.([^:]+)::scan$/;

export class Scheduler {
  readonly #handlers = new Map<string, JobHandler>();
  readonly #definitions = new Map<string, JobDefinition>();
  readonly #active = new Map<string, Promise<unknown>>();
  readonly #resources = new Set<string>();
  readonly #progress = new Map<string, JobProgress>();
  /** IDs of the jobs that run in this process, from the claim until the lock is released. */
  readonly #running = new Set<string>();
  #lastRunMs = 0;
  #runSeq = 0;
  #timer: NodeJS.Timeout | null = null;
  #onError: (error: unknown) => void = error => process.stderr.write(`scheduler: ${safeJobError(error)}\n`);
  constructor(private readonly db: Kysely<Db>, private readonly tickMs = 1000, private readonly bus?: EventBus) {}

  /**
   * Monotonic RFC 9562 UUIDv7 run identity so runs created within the same
   * millisecond keep deterministic creation order when sorted by (startedAt, id).
   */
  #nextRunIdentity(nowMs = Date.now()): { readonly runId: string; readonly startedAt: string } {
    let ms = nowMs;
    if (ms <= this.#lastRunMs) {
      if (this.#runSeq < 0xfff) {
        ms = this.#lastRunMs;
        this.#runSeq += 1;
      } else {
        ms = this.#lastRunMs + 1;
        this.#lastRunMs = ms;
        this.#runSeq = 0;
      }
    } else {
      this.#lastRunMs = ms;
      this.#runSeq = 0;
    }
    const time = ms.toString(16).padStart(12, "0");
    const seq = this.#runSeq.toString(16).padStart(3, "0");
    const rand = uuidv7(ms).slice(18);
    return {
      runId: `${time.slice(0, 8)}-${time.slice(8)}-7${seq}${rand}`,
      startedAt: new Date(ms).toISOString(),
    };
  }

  async declareJob(pluginId: string, jobKey: string, schedule: string, handler: JobHandler, definition: JobDefinition = {}): Promise<string> {
    if (!nextRunAt(schedule)) throw new Error(`unparseable schedule: ${schedule}`);
    const composite = `${pluginId}::${jobKey}`;
    const existing = await this.db.selectFrom("scheduler_jobs").selectAll().where("jobKey", "=", composite).executeTakeFirst();
    const initialRun = typeof definition.initialDelayMs === "number" && Number.isFinite(definition.initialDelayMs) && definition.initialDelayMs >= 0
      ? new Date(Date.now() + definition.initialDelayMs)
      : null;
    if (existing) {
      const changedDefault = existing.defaultSchedule !== schedule;
      const overridden = existing.schedule !== (existing.defaultSchedule ?? schedule);
      const shouldShortenFirstRun = Boolean(
        initialRun
        && existing.enabled
        && existing.lastRunAt === null
        && (!existing.nextRunAt || Date.parse(existing.nextRunAt) > initialRun.getTime()),
      );
      await this.db.updateTable("scheduler_jobs").set({
        defaultSchedule: schedule,
        ...(changedDefault && !overridden
          ? { schedule, nextRunAt: existing.enabled ? (shouldShortenFirstRun ? initialRun! : nextRunAt(schedule)!).toISOString() : null }
          : shouldShortenFirstRun
            ? { nextRunAt: initialRun!.toISOString() }
            : {}),
      }).where("id", "=", existing.id).execute();
    } else {
      await this.db.insertInto("scheduler_jobs").values({
        id: uuidv7(), pluginId, jobKey: composite, schedule, defaultSchedule: schedule,
        enabled: definition.enabled === false ? 0 : 1, lastRunAt: null,
        nextRunAt: definition.enabled === false ? null : (initialRun ?? nextRunAt(schedule)!).toISOString(), lockedAt: null,
      }).onConflict(oc => oc.column("jobKey").doNothing()).execute();
    }
    this.#handlers.set(composite, handler);
    this.#definitions.set(composite, definition);
    return composite;
  }

  async removeJobsFor(pluginId: string): Promise<void> {
    const jobs = await this.db.selectFrom("scheduler_jobs").select("jobKey").where("pluginId", "=", pluginId).execute();
    for (const job of jobs) { this.#handlers.delete(job.jobKey); this.#definitions.delete(job.jobKey); }
    await this.db.deleteFrom("scheduler_jobs").where("pluginId", "=", pluginId).execute();
  }

  /** Drop the handlers of one owner and keep the rows. A due job then waits for the next declaration. */
  releaseJobsFor(pluginId: string): void {
    for (const jobKey of [...this.#handlers.keys()]) {
      if (!jobKey.startsWith(`${pluginId}::`)) continue;
      this.#handlers.delete(jobKey);
      this.#definitions.delete(jobKey);
    }
  }

  /** Remove one declared job (handler and row). Its run history stays. */
  async removeJob(pluginId: string, jobKey: string): Promise<void> {
    const composite = `${pluginId}::${jobKey}`;
    this.#handlers.delete(composite);
    this.#definitions.delete(composite);
    await this.db.deleteFrom("scheduler_jobs").where("jobKey", "=", composite).execute();
  }

  /** Stored schedule rows of one owner, for reconciliation. */
  async jobsFor(pluginId: string): Promise<Array<{ jobKey: string; schedule: string }>> {
    const rows = await this.db.selectFrom("scheduler_jobs").select(["jobKey", "schedule"]).where("pluginId", "=", pluginId).execute();
    const prefix = `${pluginId}::`;
    return rows.map(row => ({ jobKey: row.jobKey.startsWith(prefix) ? row.jobKey.slice(prefix.length) : row.jobKey, schedule: row.schedule }));
  }

  async listJobs() {
    const jobs = await this.db.selectFrom("scheduler_jobs").selectAll().orderBy("jobKey").execute();
    return Promise.all(jobs.map(async job => ({
      ...job, name: this.#definitions.get(job.jobKey)?.name ?? job.jobKey,
      scope: this.#definitions.get(job.jobKey)?.scope ?? "System",
      // A policy job has no regular schedule controls, as a protected job.
      protected: this.#definitions.get(job.jobKey)?.protected ?? Boolean(this.#definitions.get(job.jobKey)?.policy),
      policy: this.#definitions.get(job.jobKey)?.policy ?? null,
      manualOnly: this.#definitions.get(job.jobKey)?.manualOnly ?? false,
      registered: this.#handlers.has(job.jobKey),
      latestRun: await this.db.selectFrom("scheduler_runs").selectAll().where("jobKey", "=", job.jobKey)
        .orderBy("startedAt", "desc").orderBy("id", "desc").limit(1).executeTakeFirst() ?? null,
    })));
  }

  async updateJob(jobKey: string, input: { schedule?: string; enabled?: boolean; restoreDefault?: boolean }) {
    const row = await this.#job(jobKey);
    if (this.#definitions.get(jobKey)?.protected) fail("This system job has a protected schedule.");
    if (this.#definitions.get(jobKey)?.manualOnly) fail("This operation requires an approved preview and cannot be scheduled.");
    const policy = this.#definitions.get(jobKey)?.policy;
    if (policy) fail(policy);
    const schedule = input.restoreDefault ? row.defaultSchedule ?? row.schedule : input.schedule ?? row.schedule;
    const next = nextRunAt(schedule);
    if (!next) fail("Use a positive interval of at most 365 days or daily HH:MM in UTC.", 400);
    const enabled = input.enabled === undefined ? row.enabled : Number(input.enabled);
    await this.db.updateTable("scheduler_jobs").set({ schedule, enabled, nextRunAt: enabled ? next!.toISOString() : null })
      .where("id", "=", row.id).execute();
    await this.#event("updated", jobKey, uuidv7(), { schedule, enabled: Boolean(enabled) });
    return this.#job(jobKey);
  }

  /** Apply a policy job's schedule and enabled state. Writes only when they change. */
  async applyPolicy(jobKey: string, schedule: string, enabled: boolean): Promise<boolean> {
    const row = await this.db.selectFrom("scheduler_jobs").selectAll().where("jobKey", "=", jobKey).executeTakeFirst();
    if (!row) return false;
    const next = nextRunAt(schedule);
    if (!next) fail("Use daily HH:MM in UTC.", 400);
    if (row.schedule === schedule && Boolean(row.enabled) === enabled && (!enabled || row.nextRunAt !== null)) return false;
    await this.db.updateTable("scheduler_jobs").set({ schedule, enabled: Number(enabled), nextRunAt: enabled ? next!.toISOString() : null })
      .where("id", "=", row.id).execute();
    await this.#event("updated", jobKey, uuidv7(), { schedule, enabled });
    return true;
  }

  async listRuns(jobKey?: string, page = 1, pageSize = 25, query: Record<string, unknown> = {}) {
    const size = Number.isSafeInteger(pageSize) ? Math.min(100, Math.max(1, pageSize)) : 25;
    const current = Number.isSafeInteger(page) ? Math.min(1_000_000, Math.max(1, page)) : 1;
    let q = this.db.selectFrom("scheduler_runs");
    if (jobKey) q = q.where("jobKey", "=", jobKey);
    if (typeof query.runId === "string") q = q.where("id", "=", query.runId);
    if (typeof query.filter_state === "string") q = q.where("state", "=", query.filter_state as never);
    if (typeof query.filter_trigger === "string") q = q.where("trigger", "=", query.filter_trigger);
    if (typeof query.search === "string" && query.search.trim()) {
      const search = query.search.trim().toLowerCase().slice(0, 200);
      const matchingKeys = [...this.#definitions].filter(([key, d]) => `${key} ${d.name} ${d.scope}`.toLowerCase().includes(search)).map(([key]) => key);
      // lower() of SQLite changes only A to Z, so the other letters of the search are changed here.
      const letters = [...new Set(search)].filter(letter => /[^\x00-\x7f]/.test(letter) && letter.toUpperCase() !== letter);
      const lower = (column: "outcome" | "error") => letters.reduce(
        (text, letter) => sql<string>`replace(${text}, ${letter.toUpperCase()}, ${letter})`, sql<string>`lower(${sql.ref(column)})`);
      q = q.where(eb => eb.or([
        eb(sql`lower(job_key)`, "like", `%${search}%`), eb(lower("outcome"), "like", `%${search}%`),
        eb(lower("error"), "like", `%${search}%`), ...(matchingKeys.length ? [eb("jobKey", "in", matchingKeys)] : []),
      ]));
    }
    const sort = ["startedAt", "durationMs", "state", "jobKey", "trigger", "outcome"].includes(String(query.sort)) ? String(query.sort) : "startedAt";
    const direction = query.sort ? query.desc === "true" ? "desc" : "asc" : "desc";
    const count = await q.select(eb => eb.fn.countAll<number>().as("count")).executeTakeFirstOrThrow();
    const runs = await q.selectAll().orderBy(sort as "startedAt", direction).orderBy("id", direction)
      .limit(size).offset((current - 1) * size).execute();
    return { runs: runs.map(run => ({ ...run, ...(run.state === "running" && this.#progress.has(run.id) ? { progress: this.#progress.get(run.id)! } : {}), traceAvailable: !(this.#definitions.get(run.jobKey)?.successRetention && run.trigger === "scheduled" && ["running", "succeeded"].includes(run.state)), name: this.#definitions.get(run.jobKey)?.name ?? run.jobKey, scope: this.#definitions.get(run.jobKey)?.scope ?? "System" })), page: current, pageSize: size, total: Number(count.count) };
  }

  async #job(key: string) {
    const row = await this.db.selectFrom("scheduler_jobs").selectAll().where("jobKey", "=", key).executeTakeFirst();
    if (!row) return fail("Job not found.", 404);
    if (!this.#handlers.has(key)) return fail("The job provider is not available.");
    return row;
  }

  /** API dispatch returns after the durable running record exists. */
  async dispatch(jobKey: string, retryOf: string | null = null, input?: Record<string, unknown>): Promise<string> {
    const job = await this.#job(jobKey);
    const { runId, startedAt } = this.#nextRunIdentity();
    await this.#releaseLost(job);
    if (!await this.#claim(job.id, startedAt)) return fail("Job is already running.");
    await this.#begin(job, runId, startedAt, retryOf ? "retry" : "manual", retryOf, input);
    const work = this.#run(job, runId, startedAt).catch(this.#onError).finally(() => this.#active.delete(runId));
    this.#active.set(runId, work);
    return runId;
  }

  async runNow(jobKey: string): Promise<string> {
    const job = await this.#job(jobKey);
    const { runId, startedAt } = this.#nextRunIdentity();
    await this.#releaseLost(job);
    if (!await this.#claim(job.id, startedAt)) return fail("Job is already running.");
    await this.#begin(job, runId, startedAt, "manual", null);
    return this.#run(job, runId, startedAt);
  }

  async retryRun(runId: string): Promise<string> {
    const run = await this.db.selectFrom("scheduler_runs").selectAll().where("id", "=", runId).executeTakeFirst();
    if (!run) return fail("Run not found.", 404);
    if (!["failed", "partial", "blocked", "interrupted"].includes(run.state)) return fail("Only failed, partial, blocked or interrupted runs can be retried.");
    return this.dispatch(run.jobKey, runId, run.details ? JSON.parse(run.details).input : undefined);
  }

  /** Exclusive kernel startup only. Never expire a live worker's lock by age. */
  async recoverInterrupted(): Promise<void> {
    if (this.#timer || this.#active.size) fail("Cannot recover jobs while the scheduler is running.");
    await this.db.transaction().execute(async tx => {
      await tx.updateTable("scheduler_runs").set({ state: "interrupted", finishedAt: new Date().toISOString(), error: "Server stopped before the run completed. Review its outcome before retrying." }).where("state", "=", "running").execute();
      await tx.updateTable("scheduler_jobs").set({ lockedAt: null }).execute();
    });
  }

  /**
   * Failures and warnings for the Control navigation, from the latest run of
   * each registered job with an enabled schedule or manual-only action.
   * A later run replaces the earlier result, so
   * a job that failed and then succeeded counts as fixed. Blocked runs only
   * waited for another job and do not count. Library scans also count apart.
   * `issues` explains each count. The counts leave out acknowledged runs.
   */
  async attention(acknowledged: ReadonlySet<string> = new Set()): Promise<{ jobs: AttentionCounts; scans: AttentionCounts; issues: OpenIssue[] }> {
    const latest = this.db.selectFrom("scheduler_runs")
      .select(["id", "jobKey", "state"])
      .select(sql<number>`row_number() over (partition by ${sql.ref("jobKey")} order by ${sql.ref("startedAt")} desc, ${sql.ref("id")} desc)`.as("rank"))
      .as("latest");
    const rows = await this.db.selectFrom(latest)
      .innerJoin("scheduler_jobs", "scheduler_jobs.jobKey", "latest.jobKey")
      .innerJoin("scheduler_runs as run", "run.id", "latest.id")
      .select(["latest.id", "latest.jobKey", "latest.state", "scheduler_jobs.enabled", "run.startedAt", "run.finishedAt", "run.outcome", "run.error", "run.details"])
      .where("latest.rank", "=", 1)
      .where("latest.state", "in", ["failed", "partial", "interrupted"])
      .execute();
    const result = { jobs: { failed: 0, warnings: 0 }, scans: { failed: 0, warnings: 0 } };
    const issues: OpenIssue[] = [];
    for (const row of rows) {
      if (!this.#handlers.has(row.jobKey)) continue;
      if (!row.enabled && !this.#definitions.get(row.jobKey)?.manualOnly) continue;
      const kind = row.state === "failed" ? "failed" : "warnings";
      const definition = this.#definitions.get(row.jobKey);
      const libraryId = LIBRARY_SCAN_JOB.exec(row.jobKey)?.[1];
      const issue: OpenIssue = {
        id: `run:${row.id}`, kind: row.state === "failed" ? "failed" : "warning",
        source: definition?.name ?? row.jobKey, scope: definition?.scope ?? "System",
        status: row.state === "failed" ? "Failed" : row.state === "partial" ? "Partly completed" : "Interrupted",
        detail: row.error ?? row.outcome ?? "The run gave no reason.",
        reasons: runReasons(row.details),
        occurredAt: row.finishedAt ?? row.startedAt, acknowledged: acknowledged.has(`run:${row.id}`),
        runId: row.id, ...(libraryId ? { libraryId } : {}), retryable: true,
      };
      issues.push(issue);
      if (issue.acknowledged) continue;
      result.jobs[kind] += 1;
      if (libraryId) result.scans[kind] += 1;
    }
    return { ...result, issues: listIssues(issues) };
  }

  async pruneHistory(days = 30, apply = true): Promise<number> {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const q = this.db.selectFrom("scheduler_runs").where("state", "!=", "running").where("startedAt", "<", cutoff);
    if (!apply) return Number((await q.select(eb => eb.fn.countAll<number>().as("count")).executeTakeFirstOrThrow()).count);
    const ids = await q.select("id").orderBy("startedAt").limit(1000).execute();
    if (!ids.length) return 0;
    const result = await this.db.deleteFrom("scheduler_runs").where("id", "in", ids.map(r => r.id)).where("state", "!=", "running").executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  start(onError = this.#onError): void {
    if (this.#timer) return;
    this.#onError = onError;
    this.#timer = setInterval(() => {
      const id = uuidv7();
      const work = this.tick().catch(onError).finally(() => this.#active.delete(id));
      this.#active.set(id, work);
    }, this.tickMs);
    this.#timer.unref?.();
  }
  stop(): void { if (this.#timer) clearInterval(this.#timer); this.#timer = null; }
  async drain(): Promise<void> { await Promise.allSettled([...this.#active.values()]); }

  async tick(onFire?: (pluginId: string, jobKey: string) => Promise<void>): Promise<number> {
    const now = new Date().toISOString();
    const jobs = await this.db.selectFrom("scheduler_jobs").selectAll().where(eb => eb.or([
      eb("lockedAt", "is not", null),
      eb.and([eb("nextRunAt", "<=", now), eb("enabled", "=", 1)]),
    ])).execute();
    // The next tick starts a job that is released here and is due.
    for (const job of jobs) await this.#releaseLost(job);
    const due = jobs.filter(job => !job.lockedAt);
    let fired = 0;
    const errors: unknown[] = [];
    for (const job of due) {
      const definition = this.#definitions.get(job.jobKey);
      if (!this.#handlers.has(job.jobKey) || definition?.manualOnly) continue;
      // An idle job stays due, so the next tick checks again and new work starts within one tick.
      if (definition?.idle && await definition.idle().catch(() => false)) continue;
      // A job that finds its resource busy also stays due, and runs after the other job.
      if (this.#resources.has(definition?.resource ?? job.jobKey)) continue;
      const { runId, startedAt } = this.#nextRunIdentity();
      if (!await this.#claim(job.id, startedAt, true)) continue;
      try {
        await this.#begin(job, runId, startedAt, "scheduled", null);
        await this.#run(job, runId, startedAt, onFire);
      } catch (error) { errors.push(error); }
      fired++;
    }
    if (errors.length) throw errors[0];
    return fired;
  }

  /**
   * Only this process runs jobs. A stored lock of a job that does not run here
   * stayed because the database was away when the job started or ended. Its run ends as failed.
   */
  async #releaseLost(job: { id: string; jobKey: string; lockedAt: string | null }): Promise<void> {
    if (!job.lockedAt || this.#running.has(job.id)) return;
    await this.db.updateTable("scheduler_runs").set({ state: "failed", finishedAt: new Date().toISOString(),
      error: "The result of this run could not be saved, because the database was not available. Check the outcome before you retry." })
      .where("jobKey", "=", job.jobKey).where("startedAt", "=", job.lockedAt).where("state", "=", "running").execute();
    await this.db.updateTable("scheduler_jobs").set({ lockedAt: null }).where("id", "=", job.id).where("lockedAt", "=", job.lockedAt).execute();
  }

  async #claim(id: string, now: string, scheduled = false): Promise<boolean> {
    if (this.#running.has(id)) return false;
    this.#running.add(id);
    let claimed = false;
    try {
      claimed = await this.#lock(id, now, scheduled);
      return claimed;
    } finally { if (!claimed) this.#running.delete(id); }
  }
  async #lock(id: string, now: string, scheduled: boolean): Promise<boolean> {
    let q = this.db.updateTable("scheduler_jobs").set({ lockedAt: now }).where("id", "=", id).where("lockedAt", "is", null);
    if (scheduled) q = q.where("enabled", "=", 1).where("nextRunAt", "<=", now);
    return Number((await q.executeTakeFirst()).numUpdatedRows) === 1;
  }
  async claimedSqlite(id: string, now: string): Promise<boolean> { return this.#claim(id, now); }

  async #begin(job: { id: string; pluginId: string; jobKey: string }, runId: string, startedAt: string, trigger: string, retryOf: string | null, input?: Record<string, unknown>) {
    try {
      await this.db.insertInto("scheduler_runs").values({ id: runId, pluginId: job.pluginId, jobKey: job.jobKey, startedAt,
        trigger, retryOf, details: input ? JSON.stringify({ input }) : null, finishedAt: null, state: "running", outcome: null, error: null, durationMs: null }).execute();
    } catch (error) {
      // The database can save the row and still report an error. The lock stays, so that #releaseLost ends that run.
      this.#running.delete(job.id);
      throw error;
    }
  }

  async #event(action: string, jobKey: string, runId: string, payload: Record<string, unknown>) {
    await this.bus?.publish({ type: `dev.tantalar.event.job.${action}`, producer: "dev.tantalar.core.scheduler", subject: jobKey, correlationId: runId, payload: { runId, ...payload } });
  }

  async #run(job: { id: string; pluginId: string; jobKey: string }, runId: string, startedAt: string, onFire?: (pluginId: string, jobKey: string) => Promise<void>): Promise<string> {
    const definition = this.#definitions.get(job.jobKey);
    const resource = definition?.resource ?? job.jobKey;
    const occupied = this.#resources.has(resource);
    if (!occupied) this.#resources.add(resource);
    let ended = false;
    try {
      const started = await this.db.selectFrom("scheduler_runs").select(["details", "trigger"]).where("id", "=", runId).executeTakeFirst();
      const input = started?.details ? JSON.parse(started.details).input as Record<string, unknown> | undefined : undefined;
      const quiet = definition?.successRetention && started?.trigger === "scheduled";
      // Service success stays in bounded history; failures still emit durable Trace events.
      if (!quiet) await this.#event("started", job.jobKey, runId, {});
      const handler = this.#handlers.get(job.jobKey);
      if (!handler) throw new Error("The job provider is not available.");
      const result: JobResult | void = occupied ? { state: "blocked", outcome: "Another job is using this resource. Retry after it finishes." } : await handler({ runId, ...(started ? { trigger: started.trigger } : {}), ...(input ? { input } : {}), progress: value => { this.#progress.set(runId, value); } });
      await onFire?.(job.pluginId, job.jobKey);
      const state = result?.state ?? "succeeded";
      const outcome = safeJobError(result?.outcome ?? "Completed");
      const details = JSON.stringify({ ...(input ? { input } : {}), counts: result?.counts, reasons: result?.reasons?.slice(0, 100).map(safeJobError), missing: result?.missing });
      await this.db.updateTable("scheduler_runs").set({ finishedAt: new Date().toISOString(), state, outcome, details,
        durationMs: Math.max(0, Date.now() - Date.parse(startedAt)) }).where("id", "=", runId).execute();
      ended = true;
      if (!quiet || state !== "succeeded") await this.#event("finished", job.jobKey, runId, { state, outcome });
      if (definition?.successRetention) {
        const boundary = await this.db.selectFrom("scheduler_runs").select("startedAt").where("jobKey", "=", job.jobKey)
          .where("state", "=", "succeeded").where("trigger", "=", "scheduled").orderBy("startedAt", "desc").offset(definition.successRetention).limit(1).executeTakeFirst();
        if (boundary) await this.db.deleteFrom("scheduler_runs").where("jobKey", "=", job.jobKey).where("state", "=", "succeeded").where("trigger", "=", "scheduled").where("startedAt", "<=", boundary.startedAt).execute();
      }
      return runId;
    } catch (error) {
      const message = safeJobError(error);
      await this.db.updateTable("scheduler_runs").set({ finishedAt: new Date().toISOString(), state: "failed", error: message,
        durationMs: Math.max(0, Date.now() - Date.parse(startedAt)) }).where("id", "=", runId).execute();
      ended = true;
      await this.#event("failed", job.jobKey, runId, { error: message });
      throw error;
    } finally {
      this.#progress.delete(runId);
      if (!occupied) this.#resources.delete(resource);
      try { if (ended) await this.#unlock(job.id, startedAt, occupied); }
      finally { this.#running.delete(job.id); }
    }
  }

  /** A run whose end is not saved keeps its lock, so that #releaseLost can end it. */
  async #unlock(id: string, startedAt: string, occupied: boolean): Promise<void> {
    // A blocked run did no work, so the job keeps its place in the schedule.
    if (occupied) {
      await this.db.updateTable("scheduler_jobs").set({ lockedAt: null }).where("id", "=", id).execute();
      return;
    }
    const current = await this.db.selectFrom("scheduler_jobs").select(["schedule", "enabled"]).where("id", "=", id).executeTakeFirst();
    if (current) await this.db.updateTable("scheduler_jobs").set({ lockedAt: null, lastRunAt: startedAt,
      nextRunAt: current.enabled ? nextRunAt(current.schedule)?.toISOString() ?? null : null }).where("id", "=", id).execute();
  }
}
