import { Progress, Text } from "@mantine/core";
import type { DownloadActivity, DownloadJob, ImportProgress } from "../api";
import { formatBytes } from "../format-bytes";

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

function ImportProgressView({ job, progress }: { job: DownloadJob; progress: ImportProgress }) {
  const percent = phasePercent(progress);
  const phase = PHASE_LABELS[progress.phase] ?? "Importing";
  const speed = Number.isFinite(progress.bytesPerSecond) && progress.bytesPerSecond > 0 ? `${formatBytes(progress.bytesPerSecond)}/s` : "Measuring…";
  return <div style={{ minWidth: 0, maxWidth: 280, width: "100%" }} data-testid={`import-progress-${job.jobId}`}>
    <Text size="xs" mb={4} style={{ fontVariantNumeric: "tabular-nums" }}>{phase} · {percent}%</Text>
    <Progress value={percent} size={5} radius={0} color="var(--tantalar-color-secondary)" styles={TRACK} aria-label={`${job.media?.title ?? job.title} import progress, ${phase.toLowerCase()}`} />
    {progress.totalBytes > 0 ? <Text size="xs" c="dimmed" mt={4} style={{ fontVariantNumeric: "tabular-nums" }}>{formatBytes(progress.bytes)} / {formatBytes(progress.totalBytes)}</Text> : null}
    <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>{speed}</Text>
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
  // A space wait shows how long it has waited instead of a rate.
  const waiting = job.activity?.phase === "waiting" && !job.removed ? ` · waiting ${durationLabel(job.activity.elapsedMs)}` : "";
  return <div style={{ minWidth: 0, maxWidth: 280, width: "100%" }}>
    <Text size="xs" mb={4} style={{ fontVariantNumeric: "tabular-nums" }}>{percent}%{active ? ` · ${bytesPerSecond === null ? "Measuring…" : `${formatBytes(bytesPerSecond)}/s`}` : waiting}</Text>
    <Progress value={percent} size={5} radius={0} color={progressColor(job.state)} styles={TRACK} aria-label={`${job.media?.title ?? job.title} download progress`} />
    {job.sizeBytes > 0 ? <Text size="xs" c="dimmed" mt={4} style={{ fontVariantNumeric: "tabular-nums" }}>{formatBytes(job.receivedBytes)} / {formatBytes(job.sizeBytes)}</Text> : null}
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
