/** Shapes and wording for the Overview timeline. Pure functions, so tests can fix the clock. */
import { recordHref } from "./control-routes";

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

export interface UpcomingJobsResponse { readonly jobs: readonly UpcomingJob[]; readonly available: boolean }
export interface RecentActivityResponse { readonly downloads: readonly RecentDownload[]; readonly runs: readonly RecentRun[] }

export type Tone = "quiet" | "active" | "good" | "danger";

export interface TimelineRow {
  readonly key: string;
  /** Opens this download, run or job. */
  readonly href: string;
  readonly name: string;
  readonly status: string;
  readonly tone: Tone;
  readonly meta: string | null;
  readonly at: string;
  readonly time: string;
}

/** Rows in each list. */
export const OVERVIEW_ROWS = 5;

const QUALITY = /\b(2160p|1080p|720p|480p)\b/i;
const EPISODE = /\bS(\d{1,2})E(\d{1,3})\b/i;
const YEAR = /\b(19\d{2}|20\d{2})\b/;
const RELEASE_TAG = /\b(2160p|1080p|720p|480p|uhd|bluray|blu-ray|web-?dl|webrip|hdtv|remux|x26[45]|h\.?26[45]|hevc|proper|repack)\b/i;

/** "Gremlins.1984.2160p.UHD.BluRay.x265-GRP" becomes "Gremlins (1984)". Unclear names stay as they are. */
export function releaseName(release: string): string {
  const text = release.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  const before = (index: number) => text.slice(0, index).replace(/[\s\-([]+$/, "").trim();
  const episode = EPISODE.exec(text);
  if (episode && episode.index > 0) {
    const name = before(episode.index).replace(YEAR, "").replace(/\s+/g, " ").trim();
    if (name) return `${name} · S${episode[1]!.padStart(2, "0")}E${episode[2]!.padStart(2, "0")}`;
  }
  // A year in brackets wins. Otherwise the last year before the release tags wins, so "Blade Runner 2049 2017" keeps 2049 in the name.
  const end = RELEASE_TAG.exec(text)?.index ?? text.length;
  const years = [...text.matchAll(new RegExp(YEAR, "g"))].filter((match) => match.index > 0 && match.index < end);
  const year = years.find((match) => text[match.index - 1] === "(") ?? years.at(-1);
  if (year) {
    const name = before(year.index);
    if (name) return `${name} (${year[1]})`;
  }
  const tag = RELEASE_TAG.exec(text);
  if (tag && tag.index > 0) {
    const name = before(tag.index);
    if (name) return name;
  }
  return release;
}

export function releaseQuality(release: string): string | null {
  return QUALITY.exec(release)?.[1]?.toLowerCase() ?? null;
}

const DOWNLOAD_STATUS: Record<RecentDownloadStatus, { text: string; tone: Tone }> = {
  imported: { text: "Imported", tone: "good" },
  awaiting_import: { text: "Waiting to import", tone: "active" },
  not_imported: { text: "Finished, not imported", tone: "quiet" },
  import_failed: { text: "Import failed", tone: "danger" },
  downloading: { text: "Downloading", tone: "active" },
  queued: { text: "Queued", tone: "quiet" },
  paused: { text: "Paused", tone: "quiet" },
  failed: { text: "Download failed", tone: "danger" },
  cancelled: { text: "Cancelled", tone: "quiet" },
};

const RUN_STATUS: Record<string, { text: string; tone: Tone }> = {
  succeeded: { text: "Finished", tone: "quiet" },
  partial: { text: "Finished with errors", tone: "danger" },
  failed: { text: "Failed", tone: "danger" },
  interrupted: { text: "Interrupted", tone: "danger" },
  blocked: { text: "Blocked", tone: "danger" },
  skipped: { text: "Skipped", tone: "quiet" },
};

function validTime(value: string): number | null {
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

function clock(date: Date): string {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function dayDifference(date: Date, now: Date): number {
  const start = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  return Math.round((start(date) - start(now)) / 86_400_000);
}

/** Past times: minutes for the last hour, then the clock, then the day. */
export function recentTime(value: string, now = new Date()): string {
  const time = validTime(value);
  if (time === null) return "";
  const date = new Date(time);
  const minutes = Math.floor((now.getTime() - time) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const days = dayDifference(date, now);
  if (days === 0) return clock(date);
  if (days === -1) return `Yesterday ${clock(date)}`;
  if (days > -7) return `${date.toLocaleDateString([], { weekday: "short" })} ${clock(date)}`;
  return date.toLocaleDateString([], { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** Future times: minutes for the next hour, then the day and the clock. */
export function upcomingTime(value: string, now = new Date()): string {
  const time = validTime(value);
  if (time === null) return "";
  const date = new Date(time);
  const minutes = Math.ceil((time - now.getTime()) / 60_000);
  if (minutes <= 0) return "Due now";
  if (minutes < 60) return `In ${minutes}m`;
  const days = dayDifference(date, now);
  if (days === 0) return `Today ${clock(date)}`;
  if (days === 1) return `Tomorrow ${clock(date)}`;
  if (days < 7) return `${date.toLocaleDateString([], { weekday: "short" })} ${clock(date)}`;
  return `${date.toLocaleDateString([], { day: "numeric", month: "short" })} ${clock(date)}`;
}

export function fullTime(value: string): string {
  const time = validTime(value);
  return time === null ? "" : new Date(time).toLocaleString();
}

function downloadRow(download: RecentDownload, now: Date): TimelineRow {
  const status = DOWNLOAD_STATUS[download.status] ?? DOWNLOAD_STATUS.queued;
  const progress = download.status === "downloading" ? ` · ${download.progressPercent}%` : "";
  const meta = [releaseQuality(download.title), download.source === "usenet" ? "Usenet" : "Torrent"].filter(Boolean).join(" · ");
  return { key: `download:${download.id}`, href: recordHref({ kind: "download", id: download.id }), name: releaseName(download.title), status: `${status.text}${progress}`, tone: status.tone, meta, at: download.at, time: recentTime(download.at, now) };
}

function runRow(run: RecentRun, now: Date): TimelineRow {
  const status = RUN_STATUS[run.state] ?? { text: run.state.charAt(0).toUpperCase() + run.state.slice(1), tone: "quiet" as const };
  const name = run.scope && run.scope !== "System" ? `${run.name} · ${run.scope}` : run.name;
  return { key: `run:${run.id}`, href: recordHref({ kind: "run", id: run.id }), name, status: status.text, tone: status.tone, meta: "Started manually", at: run.at, time: recentTime(run.at, now) };
}

/** The newest downloads, imports and operator runs together, newest first. */
export function recentRows(activity: RecentActivityResponse, now = new Date()): TimelineRow[] {
  return [...activity.downloads.map(row => downloadRow(row, now)), ...activity.runs.map(row => runRow(row, now))]
    .sort((a, b) => (validTime(b.at) ?? 0) - (validTime(a.at) ?? 0))
    .slice(0, OVERVIEW_ROWS);
}

export function upcomingRows(jobs: readonly UpcomingJob[], now = new Date()): TimelineRow[] {
  return jobs.slice(0, OVERVIEW_ROWS).map(job => ({
    key: job.jobKey,
    href: recordHref({ kind: "job", id: job.jobKey }),
    name: job.name,
    status: job.running ? "Running" : "",
    tone: job.running ? "active" : "quiet",
    meta: job.scope || null,
    at: job.nextRunAt,
    time: job.running ? "Now" : upcomingTime(job.nextRunAt, now),
  }));
}
