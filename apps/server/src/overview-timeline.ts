import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { notImportedNote } from "./download-manager.js";
import type { Scheduler } from "./scheduler.js";

/**
 * Overview timeline: the next scheduled jobs and the newest downloads and imports.
 *
 * Each route reads the database only. Neither route calls a plugin or reads a media
 * file, so the Overview stays fast during downloads. Responses carry names, states
 * and times only: no file paths, failure text or provider identifiers.
 */

export const UPCOMING_LIMIT = 5;
/** The page shows the newest five of both lists together, so each list needs five. */
export const RECENT_LIMIT = 5;
/** Runs are listed by start time. A few more let a long run count by its finish time. */
const RUNS_READ = 25;

export type RecentDownloadStatus =
  | "queued" | "downloading" | "paused" | "awaiting_import" | "not_imported" | "imported" | "import_failed" | "failed" | "cancelled";

export interface UpcomingJob {
  readonly jobKey: string;
  readonly name: string;
  readonly scope: string;
  readonly nextRunAt: string;
  readonly running: boolean;
}

export interface RecentDownload {
  readonly id: string;
  readonly title: string;
  readonly source: "torrent" | "usenet";
  readonly status: RecentDownloadStatus;
  readonly progressPercent: number;
  readonly at: string;
}

export interface RecentRun {
  readonly id: string;
  readonly name: string;
  readonly scope: string;
  readonly state: string;
  readonly at: string;
}

function warningsOf(raw: unknown): string[] {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) as unknown : raw;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/** The status rules of the Downloads queue, without its plugin enrichment. */
export function recentDownloadStatus(row: { state: string; importHandoffPath: string | null; warnings: unknown }): RecentDownloadStatus {
  if (row.state === "completed") {
    if (row.importHandoffPath) return "imported";
    const warnings = warningsOf(row.warnings);
    if (notImportedNote(warnings)) return "not_imported";
    return warnings.some(warning => warning.startsWith("Import failed:")) ? "import_failed" : "awaiting_import";
  }
  return (["queued", "downloading", "paused", "failed", "cancelled"] as const).find(state => state === row.state) ?? "queued";
}

export function registerOverviewTimelineRoutes(
  app: FastifyInstance,
  deps: { db: Kysely<Db>; scheduler?: Scheduler | undefined },
  requireAdmin: (request: any, reply: any) => Promise<unknown>,
): void {
  app.get("/api/v1/overview/upcoming-jobs", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    if (!deps.scheduler) return { jobs: [], available: false };
    const jobs: UpcomingJob[] = (await deps.scheduler.listJobs())
      .filter(job => job.jobKey !== "core::download-sync" && job.enabled && job.registered && !job.manualOnly && job.nextRunAt && !Number.isNaN(Date.parse(job.nextRunAt)))
      .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))
      .slice(0, UPCOMING_LIMIT)
      .map(job => ({ jobKey: job.jobKey, name: job.name, scope: job.scope, nextRunAt: job.nextRunAt!, running: Boolean(job.lockedAt) }));
    return { jobs, available: true };
  });

  app.get("/api/v1/overview/recent-activity", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const [downloadRows, runs] = await Promise.all([
      deps.db.selectFrom("download_jobs")
        .select(["jobId", "title", "source", "state", "progressPercent", "importHandoffPath", "warnings", "updatedAt"])
        .where(eb => eb.or([
          eb("removed", "=", 0),
          eb.and([eb("state", "=", "completed"), eb("importHandoffPath", "is not", null)]),
        ]))
        .orderBy("updatedAt", "desc")
        .orderBy("jobId", "desc")
        .limit(RECENT_LIMIT)
        .execute(),
      deps.scheduler
        ? deps.scheduler.listRuns(undefined, 1, RUNS_READ, { filter_trigger: "manual" }).then(result => result.runs)
        : Promise.resolve([]),
    ]);
    const downloads: RecentDownload[] = downloadRows.map(row => ({
      id: row.jobId,
      title: row.title,
      source: row.source,
      status: recentDownloadStatus(row),
      progressPercent: Math.max(0, Math.min(100, Math.round(Number(row.progressPercent) || 0))),
      at: row.updatedAt,
    }));
    const recentRuns: RecentRun[] = runs
      .filter(run => run.state !== "running")
      .map(run => ({ id: run.id, name: run.name, scope: run.scope, state: run.state, at: run.finishedAt ?? run.startedAt }))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, RECENT_LIMIT);
    return { downloads, runs: recentRuns };
  });
}
