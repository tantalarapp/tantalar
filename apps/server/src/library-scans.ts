/**
 * Background library scans owned by the server.
 *
 * A scan is a run of the scheduler job `core.library.<id>::scan` that
 * runtime-jobs.ts declares for each library. The scheduler claim prevents a
 * second run of the same library, the run record survives page reloads, and
 * kernel startup marks an unfinished run as interrupted. The synchronous
 * POST /libraries/:id/rescan route is unchanged.
 */
import type { Scheduler } from "./scheduler.js";
import type { LibraryScanProgress, LibraryService } from "./library.js";

export const libraryScanJobKey = (libraryId: string): string => `core.library.${libraryId}::scan`;

export type LibraryScanState = "idle" | "running" | "succeeded" | "partial" | "failed" | "blocked" | "skipped" | "interrupted";

export interface LibraryScanStatus {
  readonly libraryId: string;
  readonly state: LibraryScanState;
  readonly runId: string | null;
  readonly trigger: "manual" | "scheduled" | "retry" | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly outcome: string | null;
  readonly error: string | null;
  readonly counts: { checked: number; discovered: number; existing: number; missingRemoved: number; skipped: number } | null;
  /** The scan kept the records of missing files of this number of titles, because their disk can be absent. `names` has a few of the titles, and `list` is the mark of all the files. */
  readonly missing: { titles: number; names: string[]; list: string } | null;
  /** Live, memory-only progress while `state` is running in this server process; otherwise null. */
  readonly progress: LibraryScanProgress | null;
}

interface RunRow {
  id: string;
  state: string;
  trigger: string;
  startedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  error: string | null;
  details: string | null;
}

const idle = (libraryId: string): LibraryScanStatus => ({
  libraryId, state: "idle", runId: null, trigger: null, startedAt: null, finishedAt: null, outcome: null, error: null, counts: null, missing: null, progress: null,
});

function toStatus(libraryId: string, run: RunRow | null | undefined, progress: LibraryScanProgress | null): LibraryScanStatus {
  if (!run) return idle(libraryId);
  let counts: LibraryScanStatus["counts"] = null;
  let missing: LibraryScanStatus["missing"] = null;
  try {
    const details = run.details ? JSON.parse(run.details) as { counts?: Record<string, unknown>; missing?: { titles: number; names: string[]; list: string } } : undefined;
    // A person confirms the list, so a result without its mark has nothing to confirm.
    missing = details?.missing?.list ? details.missing : null;
    const c = details?.counts;
    if (c && typeof c.checked === "number") {
      counts = {
        checked: c.checked, discovered: Number(c.discovered ?? 0), existing: Number(c.existing ?? 0),
        missingRemoved: Number(c.missingRemoved ?? 0), skipped: Number(c.skipped ?? 0),
      };
    }
  } catch { /* malformed details: report no counts */ }
  return {
    libraryId,
    state: run.state as LibraryScanState,
    runId: run.id,
    trigger: ["manual", "scheduled", "retry"].includes(run.trigger) ? run.trigger as LibraryScanStatus["trigger"] : null,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    outcome: run.outcome,
    error: run.error,
    counts,
    missing,
    progress: run.state === "running" ? progress : null,
  };
}

export class LibraryScans {
  constructor(private readonly scheduler: Scheduler, private readonly library: LibraryService) {}

  async status(libraryId: string): Promise<LibraryScanStatus> {
    const { runs } = await this.scheduler.listRuns(libraryScanJobKey(libraryId), 1, 1);
    return toStatus(libraryId, runs[0] as RunRow | undefined, this.library.scanProgress(libraryId));
  }

  /** One entry for each library, in library list order. */
  async list(): Promise<LibraryScanStatus[]> {
    const libraries = await this.library.list();
    const latest = new Map<string, RunRow | null>();
    for (const job of await this.scheduler.listJobs()) latest.set(job.jobKey, job.latestRun as RunRow | null);
    return libraries.map((lib) => toStatus(lib.id, latest.get(libraryScanJobKey(lib.id)), this.library.scanProgress(lib.id)));
  }

  /** True while any scan or import of the library holds its file lock, or a scan run is open. */
  async isRunning(libraryId: string): Promise<boolean> {
    return this.library.isBusy(libraryId) || (await this.status(libraryId)).state === "running";
  }

  /**
   * Start a scan and return after the durable running record exists.
   * When a scan of this library already runs, return that scan.
   * `removeMissingTitles` is the list of missing files that a person confirmed as deleted, for this one run.
   */
  async start(libraryId: string, removeMissingTitles?: string): Promise<{ scan: LibraryScanStatus; started: boolean }> {
    await this.library.get(libraryId); // 404 when unknown
    try {
      await this.scheduler.dispatch(libraryScanJobKey(libraryId), null, removeMissingTitles === undefined ? undefined : { removeMissingTitles });
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 409 && /already running/i.test((err as Error).message)) {
        return { scan: await this.status(libraryId), started: false };
      }
      throw err;
    }
    return { scan: await this.status(libraryId), started: true };
  }
}
