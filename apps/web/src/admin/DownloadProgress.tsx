import { Progress, Text } from "@mantine/core";
import type { DownloadActivity, DownloadJob, ImportProgress } from "../api";
import { formatBytes } from "../format-bytes";
import { serverNow } from "../server-clock";

export function downloadRate(previous: DownloadJob | undefined, current: DownloadJob): number | null {
  if (current.state !== "downloading" || current.removed) return 0;
  if (!previous || previous.state !== "downloading" || previous.retryCount !== current.retryCount) return null;
  const elapsed = Date.parse(current.updatedAt) - Date.parse(previous.updatedAt);
  const bytes = current.receivedBytes - previous.receivedBytes;
  // Discard stale samples after navigation, pause, restart, or counter resets.
  return elapsed > 0 && elapsed <= 10_000 && bytes >= 0 ? bytes * 1_000 / elapsed : null;
}

/** The filled part uses the secondary accent while work moves. The track stays neutral in every theme. */
const TRACK = { root: { background: "color-mix(in srgb, var(--tantalar-color-text) 12%, transparent)" } };
export function progressColor(state: DownloadJob["state"]): string {
  if (state === "failed") return "var(--tantalar-color-danger)";
  return state === "downloading" || state === "completed" ? "var(--tantalar-color-secondary)" : "var(--tantalar-color-text-dimmed)";
}

const PHASE_LABELS: Record<ImportProgress["phase"], string> = {
  hashing: "Hashing",
  copying: "Copying",
  verifying: "Verifying",
  recycling: "Saving the old file",
};

/** Whole percent, rounded down, so a phase never reads 100% before it ends. */
export function phasePercent(progress: ImportProgress): number {
  if (!(progress.totalBytes > 0) || !Number.isFinite(progress.bytes)) return 0;
  return Math.max(0, Math.min(100, Math.floor(progress.bytes * 100 / progress.totalBytes)));
}

const MAX_REMAINING_MS = 99 * 24 * 3_600_000;

/** Estimated remaining time in ms from bytes left and a measured transfer rate. */
export function remainingMsFromRate(doneBytes: number, totalBytes: number, bytesPerSecond: number | null): number | null {
  if (bytesPerSecond === null || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null;
  if (!Number.isFinite(doneBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const remaining = totalBytes - Math.max(0, doneBytes);
  if (remaining <= 0) return null;
  const ms = (remaining / bytesPerSecond) * 1_000;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Remaining time in ms for an active download, from the server's smoothed ETA. */
export function downloadRemainingMs(
  job: Pick<DownloadJob, "receivedBytes" | "sizeBytes" | "etaAt">,
  now = serverNow(),
): number | null {
  if (Number.isFinite(job.sizeBytes) && job.sizeBytes > 0 && Number.isFinite(job.receivedBytes) && job.receivedBytes >= job.sizeBytes) {
    return null;
  }
  const etaMs = job.etaAt ? Date.parse(job.etaAt) - now : NaN;
  return Number.isFinite(etaMs) && etaMs > 0 ? etaMs : null;
}

/** Estimated time remaining as "45 s left", "5 min left", "1 h 5 min left" or "2 d 3 h left". */
export function remainingTimeLabel(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0 || ms > MAX_REMAINING_MS) return null;
  const seconds = Math.ceil(ms / 1_000);
  if (seconds < 60) return `${seconds} s left`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return `${hours} h${restMinutes ? ` ${restMinutes} min` : ""} left`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return `${days} d${restHours ? ` ${restHours} h` : ""} left`;
}

function ImportProgressView({ job, progress }: { job: DownloadJob; progress: ImportProgress }) {
  const percent = phasePercent(progress);
  const phase = PHASE_LABELS[progress.phase] ?? "Importing";
  const speed = Number.isFinite(progress.bytesPerSecond) && progress.bytesPerSecond > 0 ? `${formatBytes(progress.bytesPerSecond)}/s` : "Measuring…";
  const remaining = remainingTimeLabel(remainingMsFromRate(progress.bytes, progress.totalBytes, progress.bytesPerSecond));
  return <div style={{ minWidth: 0, maxWidth: 280, width: "100%" }} data-testid={`import-progress-${job.jobId}`}>
    <Text size="xs" mb={4} style={{ fontVariantNumeric: "tabular-nums" }}>{phase} · {percent}%</Text>
    <Progress value={percent} size={5} radius={0} color="var(--tantalar-color-secondary)" styles={TRACK}
      aria-label={`${job.media?.title ?? job.title} import progress, ${phase.toLowerCase()}`} />
    {progress.totalBytes > 0 ? <Text size="xs" c="dimmed" mt={4} style={{ fontVariantNumeric: "tabular-nums" }}>{formatBytes(progress.bytes)} / {formatBytes(progress.totalBytes)}</Text> : null}
    <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>{speed}</Text>
    {remaining ? <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>{remaining}</Text> : null}
  </div>;
}

const ACTIVITY_LABELS: Record<DownloadActivity["phase"], string> = {
  verifying: "Verifying",
  repairing: "Repairing",
  extracting: "Extracting",
  waiting: "Waiting",
};

/** What each step does, in the words of the job. Verification checksums need no second label. */
// Short enough for the 130 px Progress column, which clips instead of wrapping.
const STEP_LABELS: Record<NonNullable<DownloadActivity["step"]>, string> = {
  processing: "Processing slot",
  checksums: "Checking files",
  preparing: "Preparing files",
  loading: "Loading recovery",
  scanning: "Finding damage",
  constructing: "Building matrix",
  solving: "Solving matrix",
  rebuilding: "Rebuilding data",
  rechecking: "Checking repair",
};

/** The phase, plus the active stage for filters and the Status column. Waiting keeps its own rules. */
export function activityStatus(job: Pick<DownloadJob, "activity">): DownloadActivity["phase"] | null {
  const phase = job.activity?.phase;
  return phase && (phase !== "waiting" || job.activity?.step === "processing") ? phase : null;
}

/** Elapsed time, rounded down, as "45 s", "12 min" or "1 h 5 min", like the activity list. */
export function durationLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(Number.isFinite(ms) ? ms / 1_000 : 0));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

/** One line for the phase and its real percent; the shell's activity list uses the same words. */
export function activityLine(activity: DownloadActivity): string {
  const percent = activity.percent === undefined ? null : Math.floor(activity.percent);
  return `${ACTIVITY_LABELS[activity.phase] ?? "Working"}${percent === null ? "" : ` · ${percent}%`}`;
}

/** The step in words, when it adds to the phase name. */
export function activityStep(activity: DownloadActivity): string | undefined {
  return activity.phase === "verifying" && activity.step === "checksums" ? undefined : activity.step && STEP_LABELS[activity.step];
}

/**
 * Verification, repair or extraction: the phase, the step's real percent
 * when the tool reports one, and the elapsed time. No bar without a real
 * measure, and no transfer rate, because no bytes arrive in these phases.
 */
function ActivityView({ job, activity }: { job: DownloadJob; activity: DownloadActivity }) {
  const percent = activity.percent === undefined ? null : Math.max(0, Math.min(100, Math.floor(activity.percent)));
  const step = activityStep(activity);
  const elapsed = `${durationLabel(activity.elapsedMs)} elapsed`;
  return <div style={{ minWidth: 0, maxWidth: 280, width: "100%" }} data-testid={`download-activity-${job.jobId}`}>
    <Text size="xs" mb={4} style={{ fontVariantNumeric: "tabular-nums" }}>{activityLine(activity)}</Text>
    {percent !== null
      ? <Progress value={percent} size={5} radius={0} color="var(--tantalar-color-secondary)" styles={TRACK}
          aria-label={`${job.media?.title ?? job.title} ${ACTIVITY_LABELS[activity.phase].toLowerCase()} progress`} aria-valuetext={[`${percent}%`, step, elapsed].filter(Boolean).join(", ")} />
      : null}
    {step ? <Text size="xs" c="dimmed" mt={percent !== null ? 4 : 0}>{step}</Text> : null}
    <Text size="xs" c="dimmed" mt={!step && percent !== null ? 4 : 0} style={{ fontVariantNumeric: "tabular-nums" }}>{elapsed}</Text>
  </div>;
}

export function DownloadProgress({ job, bytesPerSecond }: { job: DownloadJob; bytesPerSecond: number | null }) {
  if (job.importProgress) return <ImportProgressView job={job} progress={job.importProgress} />;
  if (job.activity && activityStatus(job) && !job.removed) return <ActivityView job={job} activity={job.activity} />;
  if (job.removeOnly && !job.sizeBytes && !job.receivedBytes) return <Text size="xs" c="dimmed">Unavailable</Text>;
  const percent = Math.max(0, Math.min(100, Number.isFinite(job.progressPercent) ? job.progressPercent : 0));
  const active = job.state === "downloading" && !job.removed;
  const remaining = active ? remainingTimeLabel(downloadRemainingMs(job)) : null;
  // A space wait shows how long it has waited instead of a rate.
  const waiting = job.activity?.phase === "waiting" && !job.removed ? ` · waiting ${durationLabel(job.activity.elapsedMs)}` : "";
  return <div style={{ minWidth: 0, maxWidth: 280, width: "100%" }}>
    <Text size="xs" mb={4} style={{ fontVariantNumeric: "tabular-nums" }}>{percent}%{active ? ` · ${bytesPerSecond === null ? "Measuring…" : `${formatBytes(bytesPerSecond)}/s`}` : waiting}</Text>
    <Progress value={percent} size={5} radius={0} color={progressColor(job.state)} styles={TRACK}
      aria-label={`${job.media?.title ?? job.title} download progress`} />
    {job.sizeBytes > 0 ? <Text size="xs" c="dimmed" mt={4} style={{ fontVariantNumeric: "tabular-nums" }}>{formatBytes(job.receivedBytes)} / {formatBytes(job.sizeBytes)}</Text> : null}
    {remaining ? <Text size="xs" c="dimmed" mt={job.sizeBytes > 0 ? 0 : 4} style={{ fontVariantNumeric: "tabular-nums" }}>{remaining}</Text> : null}
    {job.articles && !job.removed ? <>
      <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>{articlesChecked(job.articles)}</Text>
      <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>{articles(job.articles.missing)} missing</Text>
    </> : null}
  </div>;
}

const articles = (count: number) => `${count.toLocaleString()} ${count === 1 ? "article" : "articles"}`;

/** "4,800 / 5,000 checked": the work done when bytes alone show 0%. */
export function articlesChecked(counts: NonNullable<DownloadJob["articles"]>): string {
  return `${counts.checked.toLocaleString()} / ${counts.total.toLocaleString()} checked`;
}
