import { useQuery } from "@tanstack/react-query";
import { api, type ScheduledJob } from "../api";
import { useLibraryScans as useScanProgress } from "../library-scans";

/** Live counts supplement the scheduler's names, schedules and run history. */
export interface LiveLibraryScan {
  readonly libraryId: string;
  readonly libraryName?: string;
  readonly startedAt: string | null;
  readonly trigger?: "manual" | "scheduled";
  /** Files checked so far, when the scan reports progress. */
  readonly checked?: number | null;
  /** Files to check, when the scan knows the total. */
  readonly total?: number | null;
  /** Files found so far while the scan is still walking the folders. */
  readonly found?: number | null;
}

export type LibraryScanState =
  | { readonly kind: "scanning"; readonly startedAt: string | null; readonly found: number | null; readonly checked: number | null; readonly total: number | null; readonly trigger: "manual" | "scheduled" | null }
  | { readonly kind: "finished"; readonly at: string; readonly withErrors: boolean }
  | { readonly kind: "failed"; readonly at: string | null; readonly result: "failed" | "interrupted" | "blocked"; readonly reason: string | null }
  | { readonly kind: "skipped"; readonly at: string | null }
  | { readonly kind: "none" };

export interface LibraryScanRow {
  readonly libraryId: string;
  readonly name: string;
  readonly state: LibraryScanState;
  readonly nextRunAt: string | null;
}

export interface LibraryScanSummary {
  readonly rows: readonly LibraryScanRow[];
  readonly scanning: number;
  /** Newest finished scan from any source, or null when no source records one. */
  readonly lastFinishedAt: string | null;
  /** Soonest scheduled scan of an enabled job. */
  readonly nextRunAt: string | null;
  /** False when the job list could not be read. */
  readonly scheduleAvailable: boolean;
}

const NO_LIVE_SCANS: readonly LiveLibraryScan[] = [];

function libraryIdOf(job: ScheduledJob): string {
  return /^core\.library\.(.+)::scan$/.exec(job.jobKey)?.[1] ?? job.jobKey;
}

function pick(values: ReadonlyArray<string | null | undefined>, better: (a: number, b: number) => boolean): string | null {
  let best: string | null = null;
  for (const value of values) {
    if (value && !Number.isNaN(Date.parse(value)) && (!best || better(Date.parse(value), Date.parse(best)))) best = value;
  }
  return best;
}

function jobState(job: ScheduledJob): LibraryScanState {
  const run = job.latestRun;
  if (job.lockedAt || job.state === "running" || run?.state === "running") {
    return {
      kind: "scanning",
      startedAt: run?.state === "running" ? run.startedAt : job.lockedAt,
      found: null,
      checked: null,
      total: null,
      trigger: run?.state !== "running" ? null : run.trigger === "manual" ? "manual" : "scheduled",
    };
  }
  if (!run) return { kind: "none" };
  if (run.state === "succeeded" || run.state === "partial") {
    return { kind: "finished", at: run.finishedAt ?? run.startedAt, withErrors: run.state === "partial" };
  }
  if (run.state === "skipped") return { kind: "skipped", at: run.finishedAt ?? run.startedAt };
  if (run.state === "failed" || run.state === "interrupted" || run.state === "blocked") {
    return { kind: "failed", at: run.finishedAt ?? run.startedAt, result: run.state, reason: run.error ?? run.outcome };
  }
  return { kind: "none" };
}

export function summarizeLibraryScans({ jobs, lastScanAt, live = NO_LIVE_SCANS }: {
  readonly jobs: readonly ScheduledJob[] | null;
  readonly lastScanAt: string | null;
  readonly live?: readonly LiveLibraryScan[];
}): LibraryScanSummary {
  const rows = new Map<string, LibraryScanRow>();
  for (const job of (jobs ?? []).filter((item) => item.jobKey.endsWith("::scan"))) {
    const libraryId = libraryIdOf(job);
    rows.set(libraryId, { libraryId, name: job.scope, state: jobState(job), nextRunAt: job.enabled ? job.nextRunAt : null });
  }
  for (const scan of live) {
    const current = rows.get(scan.libraryId);
    rows.set(scan.libraryId, {
      libraryId: scan.libraryId,
      name: current?.name ?? scan.libraryName ?? "Library",
      nextRunAt: current?.nextRunAt ?? null,
      state: { kind: "scanning", startedAt: scan.startedAt, found: scan.found ?? null, checked: scan.checked ?? null, total: scan.total ?? null, trigger: scan.trigger ?? "manual" },
    });
  }
  const list = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    rows: list,
    scanning: list.filter((row) => row.state.kind === "scanning").length,
    lastFinishedAt: pick([lastScanAt, ...list.map((row) => row.state.kind === "finished" ? row.state.at : null)], (a, b) => a > b),
    nextRunAt: pick(list.map((row) => row.nextRunAt), (a, b) => a < b),
    scheduleAvailable: jobs !== null,
  };
}

/** Scan state from the scheduler, the diagnostics snapshot and live scans. */
export function useLibraryScans(lastScanAt: string | null) {
  const jobs = useQuery({
    queryKey: ["admin", "overview", "library-scans"],
    queryFn: () => api.jobs(`?${new URLSearchParams({ filter_name: "Library scan", pageSize: "100" })}`),
    retry: false,
    refetchInterval: (query) => query.state.data?.items.some((job) => job.lockedAt) ? 5_000 : 30_000,
    refetchIntervalInBackground: false,
  });
  // The Control header owns the live poll. Observe its cache without adding another timer.
  const scans = useScanProgress({ enabled: false });
  const live: LiveLibraryScan[] = (scans.data ?? []).filter(scan => {
    if (scan.state !== "running") return false;
    const job = jobs.data?.items.find(job => libraryIdOf(job) === scan.libraryId);
    if (!job) return false;
    const latest = job.latestRun;
    if (!latest) return true;
    if (latest.id === scan.runId) return latest.state === "running";
    return !!scan.startedAt && Date.parse(scan.startedAt) > Date.parse(latest.startedAt);
  }).map(scan => ({
    libraryId: scan.libraryId,
    startedAt: scan.startedAt,
    trigger: scan.trigger === "scheduled" ? "scheduled" : "manual",
    checked: scan.progress?.phase === "cataloguing" ? scan.progress.checked : null,
    total: scan.progress?.total ?? null,
    found: scan.progress?.phase === "discovering" ? scan.progress.found : null,
  }));
  return {
    pending: jobs.isPending,
    summary: summarizeLibraryScans({ jobs: jobs.isError ? null : jobs.data?.items ?? [], lastScanAt, live }),
    refetch: () => void jobs.refetch(),
  };
}
