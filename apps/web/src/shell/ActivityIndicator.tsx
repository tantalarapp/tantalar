/**
 * Header activity indicator for Control, Media and signed-in Setup. The square
 * always shows: still while idle, moving while work runs. Its panel lists
 * running work and recent messages, so notices never cover page content.
 * Control lists jobs, imports, downloads and playback. Media lists the viewer's
 * playback sessions. Administrators also see automatic matching.
 */
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Group, Modal, Popover, Progress, Stack, Text, VisuallyHidden } from "@mantine/core";
import { useReducedMotion } from "@mantine/hooks";
import {
  IconArchivebox, IconArrowClockwise, IconArrowTrianglehead2ClockwiseRotate90, IconBoltBadgeAutomatic, IconCheckmarkCircle, IconCheckmarkShield,
  IconExclamationmarkTriangle, IconFolder, IconGearshape, IconHourglass, IconLink, IconMagnifyingglass, IconPauseFill, IconPencil,
  IconPlayFill, IconSquareAndArrowDown, IconTrash, IconTrayAndArrowDown, IconWrenchAndScrewdriver, IconXmark, IconXmarkCircle,
  type IconComponent,
} from "symbols-react";
import { api, type CatalogRematchStatus, type ActiveImport, type ActiveDownload, type JobRun, type OpenIssue, type LibraryScanStatus, type ViewerPlaybackSession } from "../api";
import { serverNow } from "../server-clock";
import { titleHref } from "../media/title-link";
import { fileCount, useSeriesMatches, type SeriesMatchState } from "../media/series-match";
import { useLibraryScans } from "../library-scans";
import { articlesChecked, durationLabel, phasePercent, remainingMsFromRate, remainingTimeLabel } from "../admin/DownloadProgress";
import { formatBytes } from "../format-bytes";
import { CollectionUserContext } from "../admin/DenseGrid";
import { useNoticeFeed, type FeedEntry, type NoticeFeed } from "../notifications";
import { useRematchStage, useCatalogRematch } from "./catalog-rematch";
import { matchingHref } from "./control-routes";
import { useIndexerHealth } from "./indexer-health";
import {
  UPDATES_HREF,
  UPDATES_KEY,
  effectiveUpdateStage,
  formatUpdateElapsed,
  summarizeUpdateProgress,
  updateTargetLabel,
  useUpdates,
  useUpdateWatch,
} from "./updates-model";
import type { UpdateStatus } from "@tantalar/contracts";
import "./activity-indicator.css";

/** Housekeeping that runs every few seconds or hours. Downloads have their own section. */
const QUIET_JOBS = new Set(["core::download-sync", "core::history-cleanup"]);
/** Scheduled runs shorter than this do not flash the indicator. Manual runs show at once. */
const SCHEDULED_GRACE_MS = 2_000;
const SHOWN_ROWS = 5;
const RUNNING_JOBS_QUERY = "?filter_state=running&sort=startedAt&desc=true&page=1&pageSize=25";
const ACTIVE_POLL_MS = 4_000;
const IDLE_JOBS_POLL_MS = 10_000;
const IDLE_DOWNLOADS_POLL_MS = 15_000;
const LIBRARY_SCAN_KEY = /^core\.library\.([^:]+)::scan$/;

export interface ActivityJob {
  id: string; jobKey: string; name: string; scope: string; startedAt: string; trigger: string;
  /** Set for a library scan (`core.library.<id>::scan`). */
  libraryId: string | null;
  /** Only for a job that reports its real counts. */
  progress?: JobRun["progress"];
}
export interface ActivitySummary { jobs: ActivityJob[]; downloads: readonly ActiveDownload[]; downloadTotal: number; count: number }
type ScanProgress = NonNullable<LibraryScanStatus["progress"]>;

/** One row for each running job. Quiet housekeeping and runs still inside their grace time are left out. */
export function runningJobs(runs: readonly JobRun[], now = Date.now()): ActivityJob[] {
  const seen = new Set<string>();
  const jobs: ActivityJob[] = [];
  for (const run of runs) {
    if (run.state !== "running" || QUIET_JOBS.has(run.jobKey) || seen.has(run.jobKey)) continue;
    const started = Date.parse(run.startedAt);
    if (run.trigger === "scheduled" && Number.isFinite(started) && now - started < SCHEDULED_GRACE_MS) continue;
    seen.add(run.jobKey);
    jobs.push({
      id: run.id, jobKey: run.jobKey, name: run.name, scope: run.scope, startedAt: run.startedAt, trigger: run.trigger,
      libraryId: LIBRARY_SCAN_KEY.exec(run.jobKey)?.[1] ?? null,
      ...(run.progress ? { progress: run.progress } : {}),
    });
  }
  return jobs;
}

export function summarizeActivity(runs: readonly JobRun[], downloads: readonly ActiveDownload[], downloadTotal: number | undefined, now = Date.now()): ActivitySummary {
  const jobs = runningJobs(runs, now);
  const total = Math.max(downloads.length, downloadTotal ?? downloads.length);
  return { jobs, downloads, downloadTotal: total, count: jobs.length + total };
}

export function elapsedLabel(startedAt: string, now = Date.now()): string {
  const seconds = Math.floor((now - Date.parse(startedAt)) / 1_000);
  if (!Number.isFinite(seconds) || seconds < 60) return "Started just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Running for ${minutes} min`;
  const rest = minutes % 60;
  return `Running for ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

/** Scan words from real counts only. A percentage shows only when the server knows the total. */
export function scanDetail(progress: ScanProgress | undefined): { text: string; percent: number | null } | null {
  if (!progress) return null;
  if (progress.phase === "discovering" || progress.total === null || progress.total <= 0) {
    return { text: `Finding files · ${progress.found.toLocaleString()} found`, percent: null };
  }
  const percent = Math.min(100, Math.floor((progress.checked / progress.total) * 100));
  return { text: `${percent}% · ${progress.checked.toLocaleString()} of ${progress.total.toLocaleString()} files checked`, percent };
}

function remainingLabel(etaAt: string | null, now: number): string | null {
  return remainingTimeLabel(etaAt ? Date.parse(etaAt) - now : null);
}

const clampPercent = (value: number) => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));

export function downloadDetail(job: ActiveDownload, now = serverNow()): string {
  // Verification, repair and extraction have no transfer: the time in the phase replaces the byte count and the estimate.
  if (job.activity && job.activity.phase !== "waiting") {
    const elapsed = `${durationLabel(job.activity.elapsedMs)} elapsed`;
    return job.activity.percent === undefined ? elapsed : `${Math.floor(clampPercent(job.activity.percent))}% · ${elapsed}`;
  }
  const parts = [`${Math.round(clampPercent(job.progressPercent))}%`];
  if (job.sizeBytes > 0) parts.push(`${formatBytes(job.receivedBytes)} of ${formatBytes(job.sizeBytes)}`);
  if (job.articles) parts.push(`${articlesChecked(job.articles)}, ${job.articles.missing.toLocaleString()} missing`);
  const left = remainingLabel(job.etaAt, now);
  if (left) parts.push(left);
  return parts.join(" · ");
}

/** The bar follows the shown phase: the real step percent, or no bar when the engine reports none. */
function downloadBar(job: ActiveDownload): { percent: number | null; barLabel: string } {
  const activity = job.activity && job.activity.phase !== "waiting" ? job.activity : undefined;
  if (!activity) return { percent: clampPercent(job.progressPercent), barLabel: `${job.title}: download progress` };
  return { percent: activity.percent === undefined ? null : Math.floor(clampPercent(activity.percent)), barLabel: `${job.title}: ${activity.phase} progress` };
}

/** What a row does, in words and an icon above its title. Playback and downloads have their own colour; other work stays neutral. */
export interface ActivityKind { readonly label: string; readonly icon: IconComponent; readonly tone?: "playback" | "download" }

const PLAYBACK_KINDS: Readonly<Record<string, ActivityKind>> = {
  playing: { label: "Playing", icon: IconPlayFill, tone: "playback" },
  transcoding: { label: "Playing", icon: IconPlayFill, tone: "playback" },
  waiting: { label: "Starting playback", icon: IconPlayFill, tone: "playback" },
  paused: { label: "Paused", icon: IconPauseFill, tone: "playback" },
};
export const playbackKind = (state: string): ActivityKind => PLAYBACK_KINDS[state] ?? { label: "Playback", icon: IconPlayFill, tone: "playback" };

const DOWNLOAD_PHASE_KINDS: Readonly<Record<string, ActivityKind>> = {
  verifying: { label: "Verifying", icon: IconCheckmarkShield, tone: "download" },
  repairing: { label: "Repairing", icon: IconWrenchAndScrewdriver, tone: "download" },
  extracting: { label: "Extracting", icon: IconArchivebox, tone: "download" },
  waiting: { label: "Waiting", icon: IconHourglass, tone: "download" },
};
export function downloadKind(job: Pick<ActiveDownload, "activity">): ActivityKind {
  if (!job.activity) return { label: "Downloading", icon: IconTrayAndArrowDown, tone: "download" };
  return DOWNLOAD_PHASE_KINDS[job.activity.phase] ?? { label: "Processing download", icon: IconGearshape, tone: "download" };
}

const IMPORTING: ActivityKind = { label: "Importing", icon: IconSquareAndArrowDown };
const IMPORT_WAITING: ActivityKind = { label: "Waiting to import", icon: IconHourglass };
const UPDATING: ActivityKind = { label: "Updating", icon: IconArrowClockwise };
const MATCHING: ActivityKind = { label: "Matching", icon: IconLink };
const AUTOMATIC_MATCHING: ActivityKind = { label: "Automatic matching", icon: IconLink };

/** `subject` replaces a job name that would repeat the label. */
type JobKind = ActivityKind & { readonly subject?: string };
const CORE_JOB_KINDS: Readonly<Record<string, JobKind>> = {
  "core::wanted-search": { label: "Searching", icon: IconMagnifyingglass, subject: "Missing media" },
  "core::release-feed": { label: "Checking", icon: IconMagnifyingglass, subject: "New uploads" },
  "core::upgrade-search": { label: "Searching", icon: IconMagnifyingglass, subject: "Quality upgrades" },
  "core::film-lists-sync": { label: "Syncing", icon: IconArrowTrianglehead2ClockwiseRotate90, subject: "Film lists" },
  "core::update-check": { label: "Checking for updates", icon: IconArrowClockwise, subject: "Tantalar" },
  "core::backup": { label: "Backing up", icon: IconArchivebox, subject: "Configuration" },
};
/** Jobs of one library. Their row has the library's name as its title. */
const LIBRARY_JOB = /^core\.library\.[^:]+::(.+)$/;
const LIBRARY_JOB_KINDS: Readonly<Record<string, ActivityKind>> = {
  scan: { label: "Scanning library", icon: IconFolder },
  rename: { label: "Renaming files", icon: IconPencil },
  "auto-rename": { label: "Renaming files", icon: IconPencil },
  "recycle-cleanup": { label: "Cleaning recycle bin", icon: IconTrash },
  "metadata-refresh": { label: "Refreshing metadata", icon: IconArrowTrianglehead2ClockwiseRotate90 },
};

/** The label and title of a job. A job that this list does not know keeps its own name under a general label. */
export function jobRow(job: Pick<ActivityJob, "jobKey" | "name" | "scope">): { kind: ActivityKind; title: string; scope: string | null } {
  const libraryKind = LIBRARY_JOB_KINDS[LIBRARY_JOB.exec(job.jobKey)?.[1] ?? ""];
  if (libraryKind) return { kind: libraryKind, title: job.scope, scope: null };
  const core = CORE_JOB_KINDS[job.jobKey];
  if (core) return { kind: core, title: core.subject ?? job.name, scope: job.scope };
  if (job.jobKey.startsWith("dev.tantalar.plugin.flows::")) {
    return { kind: { label: "Running flow", icon: IconBoltBadgeAutomatic }, title: job.name.replace(/^Flow: /, ""), scope: null };
  }
  return { kind: { label: "Running job", icon: IconGearshape }, title: job.name, scope: job.scope };
}

/** Real counts of a job that reports them, or null. */
function jobProgress(progress: JobRun["progress"]): { text: string; percent: number } | null {
  if (!progress || !(progress.total > 0)) return null;
  return {
    text: `${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}`,
    percent: Math.floor(clampPercent((progress.done / progress.total) * 100)),
  };
}

const JOBS_HREF = "#/admin/jobs";
const LIBRARIES_HREF = "#/admin/media/libraries";
const DOWNLOADS_HREF = "#/admin/acquisition/downloads";
const NOTIFICATIONS_HREF = "#/admin/system/notifications";
const SHOWN_MESSAGES = 5;

/** Short age for a message: "Just now", "4 min ago", "2 h ago", then the date. */
export function ageLabel(createdAt: string, now = Date.now()): string {
  const seconds = Math.floor((now - Date.parse(createdAt)) / 1_000);
  if (!Number.isFinite(seconds) || seconds < 60) return "Just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** The user's choice is stored on the server, so the first-use dialog shows once on any device. */
export const QUICK_CANCEL_PREFERENCE = "activity";
export function quickCancelPrompted(preferences: Record<string, unknown> | undefined): boolean {
  const value = preferences?.[QUICK_CANCEL_PREFERENCE];
  return !!value && typeof value === "object" && typeof (value as Record<string, unknown>)["quickCancelPromptedAt"] === "string";
}

/**
 * Quick cancel removes one queue entry and keeps its files. The first click
 * for each account opens a dialog. Tantalar saves that it asked as the dialog
 * opens, so closing it also counts. Later clicks cancel at once.
 */
function useQuickCancel(userId: string | null) {
  const client = useQueryClient();
  const preferencesKey = ["ui-preferences", userId, "activity"] as const;
  const preferences = useQuery({
    queryKey: preferencesKey,
    queryFn: () => api.uiPreferences(userId!),
    enabled: userId !== null,
    staleTime: Infinity,
    retry: false,
  });
  const askedHere = useRef(false);
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [confirming, setConfirming] = useState<ActiveDownload | null>(null);
  // A failed read shows the dialog again. That is the safe direction.
  const prompted = askedHere.current || quickCancelPrompted(preferences.data?.preferences);
  const ready = userId !== null && !preferences.isPending;

  const cancel = async (job: ActiveDownload) => {
    if (inFlight.current.has(job.jobId)) return;
    inFlight.current.add(job.jobId);
    setPending(current => new Set(current).add(job.jobId));
    setErrors(({ [job.jobId]: _, ...rest }) => rest);
    try {
      // Never ask the engine to delete data. The server refuses a download that stopped downloading.
      await api.queueAction(job.jobId, "remove", { deleteDataFiles: false, expectedState: "downloading" });
      await client.invalidateQueries({ queryKey: ["admin", "queue"] });
    } catch (error) {
      setErrors(current => ({ ...current, [job.jobId]: error instanceof Error && error.message ? error.message : "The download was not cancelled. Try again." }));
    } finally {
      inFlight.current.delete(job.jobId);
      setPending(current => { const next = new Set(current); next.delete(job.jobId); return next; });
    }
  };

  const request = (job: ActiveDownload) => {
    if (!ready || confirming || inFlight.current.has(job.jobId)) return;
    if (prompted) { void cancel(job); return; }
    askedHere.current = true;
    setConfirming(job);
    const askedAt = new Date().toISOString();
    void api.saveUiPreferences(userId!, { [QUICK_CANCEL_PREFERENCE]: { quickCancelPromptedAt: askedAt } })
      .then(() => client.setQueryData(preferencesKey, (old: { preferences: Record<string, unknown> } | undefined) => ({
        preferences: { ...(old?.preferences ?? {}), [QUICK_CANCEL_PREFERENCE]: { quickCancelPromptedAt: askedAt } },
      })))
      .catch(() => undefined);
  };

  return {
    available: userId !== null,
    ready,
    pending,
    errors,
    confirming,
    request,
    keep: () => setConfirming(null),
    confirm: () => { const job = confirming; setConfirming(null); if (job) void cancel(job); },
  };
}
type QuickCancel = ReturnType<typeof useQuickCancel>;

function ActivityRow({ kind, href, onOpen, title, detail, percent, barLabel, action, error }: {
  kind: ActivityKind; href?: string; onOpen: () => void; title: string; detail: ReactNode; percent?: number | null; barLabel?: string;
  action?: ReactNode; error?: string;
}) {
  const Icon = kind.icon;
  // The spaces keep the words apart in the link's accessible name.
  const text = <>
    <span className="tantalar-activity__kind"><Icon aria-hidden="true" />{kind.label}</span>{" "}
    <span className="tantalar-activity__row-title">{title}</span>{" "}
    {detail ? <span className="tantalar-activity__row-detail">{detail}</span> : null}
  </>;
  return <li className="tantalar-activity__item" data-tone={kind.tone} data-action={action ? true : undefined}>
    {href
      ? <a className="tantalar-activity__row" href={href} onClick={onOpen}>{text}</a>
      : <div className="tantalar-activity__row">{text}</div>}
    {action}
    {percent !== undefined && percent !== null
      ? <Progress className="tantalar-activity__bar" value={percent} size={4} radius="sm" color="var(--activity-tone)" aria-label={barLabel} />
      : null}
    {error ? <p className="tantalar-activity__error" role="alert">{error}</p> : null}
  </li>;
}

function MoreLine({ href, onOpen, children }: { href?: string; onOpen: () => void; children: ReactNode }) {
  return href
    ? <a className="tantalar-activity__more" href={href} onClick={onOpen}>{children}</a>
    : <p className="tantalar-activity__more">{children}</p>;
}

const SEVERITY_ICONS = { success: IconCheckmarkCircle, warning: IconExclamationmarkTriangle, error: IconXmarkCircle } as const;
const SEVERITY_WORDS = { success: "Done", warning: "Warning", error: "Error" } as const;

function MessageRow({ entry, feed, links, onOpen, onDismiss, now }: { entry: FeedEntry; feed: NoticeFeed; links: boolean; onOpen: () => void; onDismiss: () => void; now: number }) {
  const Icon = SEVERITY_ICONS[entry.notice.severity];
  const route = links ? entry.notice.route : undefined;
  return <li className="tantalar-activity__message" data-severity={entry.notice.severity} data-unread={entry.read ? undefined : true} data-message-id={entry.id}>
    <Icon className="tantalar-activity__message-icon" aria-hidden="true" />
    <div className="tantalar-activity__message-body">
      <p className="tantalar-activity__message-title">
        <VisuallyHidden>{SEVERITY_WORDS[entry.notice.severity]}: </VisuallyHidden>
        {entry.notice.title}{entry.count > 1 ? <span className="tantalar-activity__message-count"> ×{entry.count}</span> : null}
      </p>
      {entry.notice.message ? <p className="tantalar-activity__message-text">{entry.notice.message}</p> : null}
      <p className="tantalar-activity__message-meta">
        <time dateTime={entry.createdAt}>{ageLabel(entry.createdAt, now)}</time>
        {route ? <button type="button" className="tantalar-activity__message-link" onClick={() => { onOpen(); feed.open(route); }}>{entry.notice.actionLabel ?? "Open details"}</button> : null}
      </p>
    </div>
    <button type="button" className="tantalar-activity__dismiss" aria-label={`Dismiss message: ${entry.notice.title}`} onClick={onDismiss}>
      <IconXmark aria-hidden="true" />
    </button>
  </li>;
}

function AutomaticMatchRow({ status, updatedAt, failed, links, onOpen }: {
  status: CatalogRematchStatus; updatedAt: number; failed: boolean; links: boolean; onOpen: () => void;
}) {
  const stage = useRematchStage(status, updatedAt, failed);
  return <ul className="tantalar-activity__list" aria-label="Matching">
    <ActivityRow kind={AUTOMATIC_MATCHING} onOpen={onOpen} href={links ? matchingHref() : undefined} title="Unmatched files"
      detail={<>{status.checked.toLocaleString()} of {status.total.toLocaleString()} checked · {status.matched.toLocaleString()} matched
        <br />{stage ?? "No recent update from the server"}</>}
      percent={status.total ? 100 * status.checked / status.total : null} barLabel="Automatic matching progress" />
  </ul>;
}

function SystemUpdateRow({ status, links, onOpen }: { status: UpdateStatus; links: boolean; onOpen: () => void }) {
  const progress = status.progress;
  const [, tick] = useState(0);
  useEffect(() => {
    if (!progress) return;
    const timer = window.setInterval(() => tick((value) => value + 1), 1_000);
    return () => window.clearInterval(timer);
  }, [progress]);
  if (!progress) return null;
  const label = updateTargetLabel(status, progress);
  const summary = summarizeUpdateProgress(progress, status.install);
  const elapsed = formatUpdateElapsed(progress.startedAt, Date.now());
  const parts = [
    summary.overallPercent !== null ? `${summary.stageLabel} · ${summary.overallPercent}%` : summary.stageLabel,
    summary.detail && (summary.overallPercent === null || !summary.detail.includes(`${summary.overallPercent}%`)) ? summary.detail : null,
    elapsed,
  ].filter(Boolean);
  return <ul className="tantalar-activity__list" aria-label="System update">
    <ActivityRow
      kind={UPDATING}
      onOpen={onOpen}
      href={links ? UPDATES_HREF : undefined}
      title={`Tantalar ${label}`}
      detail={parts.join(" · ")}
      percent={summary.overallPercent}
      barLabel={`Updating to ${label}: ${summary.stageLabel}`}
    />
  </ul>;
}

/** Series matches that run in this browser. The server reports no progress, so the row shows the elapsed time only. */
function useRunningSeriesMatches(): readonly SeriesMatchState[] {
  return useSeriesMatches().filter(state => state.status === "pending" && state.variables);
}

function SeriesMatchRows({ matches, links, onOpen, now }: { matches: readonly SeriesMatchState[]; links: boolean; onOpen: () => void; now: number }) {
  if (!matches.length) return null;
  return <ul className="tantalar-activity__list" aria-label="Series matches">
    {matches.map(state => <ActivityRow key={state.mutationId} kind={MATCHING} onOpen={onOpen}
      href={links ? titleHref(state.variables!.fileId) : undefined}
      title={state.variables!.candidate.title} detail={`${fileCount(state.variables!.count)} · ${elapsedLabel(new Date(state.submittedAt).toISOString(), now)}`} />)}
  </ul>;
}

/** The square. Lit cells move round it only while work runs. */
function ActivityMark() {
  return <span className="tantalar-activity__mark" aria-hidden="true"><i /><i /><i /><i /></span>;
}

function CancelButton({ job, quick }: { job: ActiveDownload; quick: QuickCancel }) {
  const busy = quick.pending.has(job.jobId);
  return <button
    type="button"
    className="tantalar-activity__cancel"
    data-testid={`quick-cancel-${job.jobId}`}
    disabled={!quick.ready || busy}
    aria-busy={busy || undefined}
    aria-label={busy ? `Cancelling ${job.title}` : `Cancel download ${job.title}`}
    onClick={() => quick.request(job)}
  >{busy ? "Cancelling…" : "Cancel"}</button>;
}

/**
 * The square shows on every Control page. `links` is off in Setup, because a
 * link into Control would leave the guided flow.
 */
export function importStatus(job: ActiveImport) {
  const progress = job.importProgress;
  if (!progress) return { detail: "Waiting to import", percent: null };
  const percent = phasePercent(progress);
  const phase = { copying: "Copying", hashing: "Hashing", verifying: "Verifying", recycling: "Saving the old file" }[progress.phase];
  const remaining = remainingTimeLabel(remainingMsFromRate(progress.bytes, progress.totalBytes, progress.bytesPerSecond));
  return { detail: remaining ? `${phase} · ${percent}% · ${remaining}` : `${phase} · ${percent}%`, percent };
}

/**
 * The square and its panel. Control and Media share it, so both surfaces show
 * running work and messages the same way. Each surface supplies its own rows.
 */
function ActivityPopover({ count, links, notificationsHref, running, error, emptyText = "Nothing is running.", holdOpen = false, onBusyChange, onOpenChange }: {
  count: number;
  emptyText?: string;
  links: boolean;
  notificationsHref: string | undefined;
  running: (close: () => void, now: number) => ReactNode;
  error?: string | null;
  /** True while a dialog opened from the panel is on screen. */
  holdOpen?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onOpenChange?: (opened: boolean) => void;
}) {
  const [opened, setOpened] = useState(false);
  const reduceMotion = useReducedMotion();
  const titleId = useId();
  const feed = useNoticeFeed();
  // Messages are listed here instead of in pop-ups. The guided Setup flow keeps its pop-ups.
  const registerInbox = links ? feed?.registerInbox : undefined;
  useEffect(() => registerInbox?.(), [registerInbox]);
  const active = count > 0;
  useEffect(() => onBusyChange?.(active), [active, onBusyChange]);
  useEffect(() => onOpenChange?.(opened), [opened, onOpenChange]);
  const markRead = feed?.markRead;
  useEffect(() => { if (opened) markRead?.(); }, [opened, markRead, feed?.unread.count]);

  const now = Date.now();
  const label = `${count} running`;
  const unread = feed?.unread ?? { count: 0, severity: null };
  const unreadWords = unread.count ? `, ${unread.count} new ${unread.count === 1 ? "message" : "messages"}` : "";
  const close = () => setOpened(false);
  const messages = feed?.entries.slice(0, SHOWN_MESSAGES) ?? [];
  // After a removal, focus moves to the next message, else the one before, else the heading.
  const messagesHeading = useRef<HTMLHeadingElement>(null);
  const messageList = useRef<HTMLUListElement>(null);
  const [focusAfterDismiss, setFocusAfterDismiss] = useState<{ id: string | null } | null>(null);
  const [dismissNote, setDismissNote] = useState("");
  useLayoutEffect(() => {
    if (!focusAfterDismiss) return;
    const id = focusAfterDismiss.id;
    const row = id ? [...messageList.current?.children ?? []].find(item => (item as HTMLElement).dataset.messageId === id)?.querySelector<HTMLElement>(".tantalar-activity__dismiss") : null;
    (row ?? messagesHeading.current)?.focus();
    setFocusAfterDismiss(null);
  }, [focusAfterDismiss]);
  useEffect(() => { if (!opened) setDismissNote(""); }, [opened]);
  const dismissMessage = (index: number) => {
    if (!feed) return;
    const entry = messages[index]!;
    const next = feed.entries[index + 1] ?? messages[index - 1];
    feed.dismiss(entry.id);
    const left = feed.entries.length - 1;
    setDismissNote(`Dismissed ${entry.notice.title}. ${left} ${left === 1 ? "message" : "messages"} left.`);
    setFocusAfterDismiss({ id: next?.id ?? null });
  };
  const dismissAllMessages = () => {
    if (!feed) return;
    feed.dismissAll();
    setDismissNote("All messages dismissed.");
    setFocusAfterDismiss({ id: null });
  };

  return <>
    <VisuallyHidden role="status">{active ? `Activity: ${label}` : ""}</VisuallyHidden>
    <Popover
      opened={opened}
      onChange={setOpened}
      position="bottom-end"
      offset={8}
      width="min(22.5rem, calc(100vw - 1.5rem))"
      trapFocus={!holdOpen}
      closeOnClickOutside={!holdOpen}
      closeOnEscape={!holdOpen}
      returnFocus
      withinPortal
      transitionProps={{ transition: "pop-top-right", duration: reduceMotion ? 0 : 160, timingFunction: "cubic-bezier(0.23, 1, 0.32, 1)" }}
    >
      <Popover.Target>
        <button
          type="button"
          className="tantalar-activity__trigger"
          data-testid="activity-indicator"
          data-idle={active ? undefined : true}
          onClick={() => setOpened(value => !value)}
          aria-label={`${active ? `Activity: ${label}` : "Activity: nothing running"}${unreadWords}. Show details`}
        >
          <ActivityMark />
          {active ? <>
            <span className="tantalar-activity__count">{count}</span>
            <span className="tantalar-activity__word">running</span>
          </> : null}
          {/* While work runs, the count carries the trigger. The unread count stays in the button name and the panel. */}
          {unread.count && !active ? <span className="tantalar-activity__unread" data-severity={unread.severity ?? undefined} data-testid="activity-unread" aria-hidden="true" /> : null}
        </button>
      </Popover.Target>
      <Popover.Dropdown className="tantalar-activity__panel" aria-labelledby={titleId} data-testid="activity-panel">
        <h2 className="tantalar-activity__title" id={titleId}>Activity</h2>
        <section aria-labelledby={`${titleId}-running`}>
          <h3 className="tantalar-activity__section" id={`${titleId}-running`}>Running now</h3>
          {!active ? <p className="tantalar-activity__empty">{emptyText}</p> : null}
          {running(close, now)}
          {error ? <p className="tantalar-activity__note">{error}</p> : null}
        </section>
        {feed ? <section aria-labelledby={`${titleId}-messages`} className="tantalar-activity__messages">
          <div className="tantalar-activity__section-row">
            <h3 className="tantalar-activity__section" id={`${titleId}-messages`} ref={messagesHeading} tabIndex={-1}>Messages</h3>
            {messages.length ? <button type="button" className="tantalar-activity__dismiss-all" aria-label="Dismiss all messages" onClick={dismissAllMessages}>Dismiss all</button> : null}
          </div>
          <VisuallyHidden role="status" aria-live="polite">{dismissNote}</VisuallyHidden>
          {messages.length
            ? <ul className="tantalar-activity__list" ref={messageList}>{messages.map((entry, index) => <MessageRow key={entry.id} entry={entry} feed={feed} links={links} onOpen={close} onDismiss={() => dismissMessage(index)} now={now} />)}</ul>
            : <p className="tantalar-activity__empty">{dismissNote ? "No messages. Dismissed messages stay in history." : "No messages since you opened Tantalar."}</p>}
          {links && notificationsHref ? <a className="tantalar-activity__more" href={notificationsHref} onClick={close}>View all notifications</a> : null}
        </section> : null}
      </Popover.Dropdown>
    </Popover>
  </>;
}

/** Open work for one Control destination: running now, failed and still unresolved, and warnings. */
export interface NavCounts { readonly running: number; readonly failed: number; readonly warnings: number; /** The issue that the badge opens: the most urgent one that is not acknowledged. */ readonly issue?: string; /** A newer version is ready and no update runs. */ readonly update?: boolean }
/** Open work for each Control destination. Absent or all 0 means idle. */
export interface NavActivity { readonly playback?: NavCounts; readonly downloads: NavCounts; readonly scans: NavCounts; readonly matching?: number; readonly jobs: NavCounts; readonly updates?: NavCounts; /** Paused indexers. */ readonly indexers?: NavCounts; /** One warning for all large series backlogs, as Overview lists them in one task. */ readonly backlogs?: NavCounts }

const NAV_JOBS_POLL_MS = 30_000;
const NO_ATTENTION = { failed: 0, warnings: 0 };

// Playback already polls the full snapshot. Other Control pages need no hardware probes.
// The header owns polling, and navigation observes the same cache entry.
function useControlPlayback(playbackPage: boolean, poll = false, fast = false) {
  const userId = useContext(CollectionUserContext);
  const query = useQuery({
    queryKey: playbackPage ? ["admin", "playback"] : ["admin", "playback", "active", userId],
    queryFn: ({ signal }) => playbackPage ? api.playbackAdmin({ signal }) : api.activePlayback(signal),
    enabled: !playbackPage && poll && userId !== null,
    refetchInterval: fast ? ACTIVE_POLL_MS : IDLE_JOBS_POLL_MS,
    retry: false,
  });
  return { rows: query.isError ? [] : query.data?.sessions.filter(session => session.state !== "ended") ?? [], error: query.isError };
}

/**
 * Open work for the Control navigation. Running work comes from the header
 * indicator's cache: those observers never fetch, so the header owns that
 * polling. The navigation adds the job failures and warnings, the paused
 * indexers and the large series backlogs.
 */
export function useNavActivity(playbackPage = false): NavActivity {
  const playback = useControlPlayback(playbackPage);
  const rematch = useCatalogRematch(false);
  const matches = useRunningSeriesMatches();
  const runs = useQuery({ queryKey: ["jobs", "activity"], queryFn: () => api.jobRuns(RUNNING_JOBS_QUERY), enabled: false });
  const queue = useQuery({ queryKey: ["admin", "queue", "activity"], queryFn: () => api.activeDownloads(), enabled: false });
  const updates = useQuery({ queryKey: UPDATES_KEY, queryFn: () => api.updates(), enabled: false });
  // Jobs pages invalidate ["jobs"], so a retry or a run there refreshes these counts too.
  const attention = useQuery({ queryKey: ["jobs", "attention"], queryFn: () => api.jobAttention(), refetchInterval: NAV_JOBS_POLL_MS, retry: false });
  const search = useIndexerHealth({ poll: true });
  const summary = summarizeActivity(runs.data?.runs ?? [], queue.data?.jobs ?? [], queue.data?.total);
  // The server lists open issues before acknowledged ones and failures before warnings.
  const first = (issues: readonly OpenIssue[] = []) => {
    const issue = issues.find(item => !item.acknowledged);
    return issue ? { issue: issue.id } : {};
  };
  return {
    playback: { running: playback.rows.length, failed: 0, warnings: 0 },
    downloads: {
      ...first(queue.data?.issues),
      running: summary.downloadTotal + (queue.data?.imports?.total ?? 0),
      failed: (queue.data?.failed ?? 0) + (queue.data?.imports?.failed ?? 0),
      warnings: queue.data?.spaceWait ?? 0,
    },
    matching: matches.length + Number(rematch.data?.state === "running"),
    scans: { ...first(attention.data?.issues?.filter(item => item.libraryId)), running: summary.jobs.filter(job => job.libraryId).length, ...(attention.data?.scans ?? NO_ATTENTION) },
    jobs: { ...first(attention.data?.issues), running: summary.jobs.length, ...(attention.data?.jobs ?? NO_ATTENTION) },
    updates: { running: Number(Boolean(updates.data?.progress)), failed: 0, warnings: 0, update: Boolean(updates.data?.available && !updates.data.progress) },
    indexers: { running: 0, failed: 0, warnings: search.paused.length },
    backlogs: { running: 0, failed: 0, warnings: Number(search.backlogs.length > 0) },
  };
}

export function ActivityIndicator({ links = true, playbackPage = false }: { links?: boolean; playbackPage?: boolean }) {
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const reduceMotion = useReducedMotion();
  const userId = useContext(CollectionUserContext);
  const quick = useQuickCancel(userId);
  const updates = useUpdates(true);
  useUpdateWatch(updates.data, { primary: false });
  const updateProgress = updates.data?.progress ?? null;
  const updateRestarting = Boolean(updateProgress && effectiveUpdateStage(updateProgress) === "restarting");
  const queryClient = useQueryClient();
  const wasRestarting = useRef(false);
  useEffect(() => {
    if (wasRestarting.current && !updateRestarting) {
      void queryClient.invalidateQueries({ queryKey: ["jobs", "activity"] });
      void queryClient.invalidateQueries({ queryKey: ["admin", "queue", "activity"] });
    }
    wasRestarting.current = updateRestarting;
  }, [updateRestarting, queryClient]);
  const fast = busy || opened;
  const runs = useQuery({
    queryKey: ["jobs", "activity"],
    queryFn: () => api.jobRuns(RUNNING_JOBS_QUERY),
    refetchInterval: updateRestarting ? false : (fast ? ACTIVE_POLL_MS : IDLE_JOBS_POLL_MS),
    retry: false,
  });
  const queue = useQuery({
    queryKey: ["admin", "queue", "activity"],
    queryFn: () => api.activeDownloads(),
    refetchInterval: updateRestarting ? false : (fast ? ACTIVE_POLL_MS : IDLE_DOWNLOADS_POLL_MS),
    retry: false,
  });
  const now = Date.now();
  const summary = summarizeActivity(runs.data?.runs ?? [], queue.data?.jobs ?? [], queue.data?.total, now);
  const imports = queue.data?.imports;
  const matches = useRunningSeriesMatches();
  const rematch = useCatalogRematch(!updateRestarting);
  const playback = useControlPlayback(playbackPage, links && !updateRestarting, fast);
  const sessions = links ? playback.rows : [];
  const count = sessions.length + summary.count + (imports?.total ?? 0) + matches.length + Number(rematch.data?.state === "running") + Number(Boolean(updateProgress));
  const activeJob = summary.jobs.some(job => job.libraryId);
  const scans = useLibraryScans({ enabled: activeJob && !updateRestarting, activeJob });
  const hiddenJobs = summary.jobs.length - SHOWN_ROWS;
  const hiddenDownloads = summary.downloadTotal - summary.downloads.length;
  const confirming = quick.confirming !== null;
  const error = !updateProgress && (runs.isError || queue.isError)
    ? `${runs.isError && queue.isError ? "Jobs and downloads" : runs.isError ? "Jobs" : "Downloads"} did not load. Tantalar tries again in a few seconds.`
    : null;

  return <>
    <ActivityPopover
      count={count}
      links={links}
      notificationsHref={NOTIFICATIONS_HREF}
      error={error ?? (links && !updateProgress && playback.error ? "Playback did not load. Tantalar tries again in a few seconds." : null)}
      holdOpen={confirming}
      onBusyChange={setBusy}
      onOpenChange={setOpened}
      running={(close) => <>
        {sessions.length > 0 ? <>
          <ul className="tantalar-activity__list" aria-label="Playback">
            {sessions.slice(0, SHOWN_ROWS).map(session => {
              const detail = playbackDetail(session);
              return <ActivityRow key={session.sessionId} kind={playbackKind(session.state)} href="#/admin/playback" onOpen={close}
                title={session.title} detail={[session.viewer, session.client, detail.text].filter(Boolean).join(" · ")}
                percent={detail.percent} barLabel={`${session.title}: playback position`} />;
            })}
          </ul>
          {sessions.length > SHOWN_ROWS ? <MoreLine href="#/admin/playback" onOpen={close}>And {sessions.length - SHOWN_ROWS} more {sessions.length === SHOWN_ROWS + 1 ? "session" : "sessions"}</MoreLine> : null}
        </> : null}
        {updates.data?.progress ? <SystemUpdateRow status={updates.data} links={links} onOpen={close} /> : null}
        {rematch.data?.state === "running" ? <AutomaticMatchRow status={rematch.data} updatedAt={rematch.dataUpdatedAt}
          failed={rematch.isError} links={links} onOpen={close} /> : null}
        <SeriesMatchRows matches={matches} links={links} onOpen={close} now={now} />
        {summary.jobs.length ? <>
          <ul className="tantalar-activity__list" aria-label="Jobs">
            {summary.jobs.slice(0, SHOWN_ROWS).map(job => {
              const scan = job.libraryId ? scanDetail(scans.data?.find(row => row.runId === job.id)?.progress ?? undefined) : null;
              const { kind, title, scope } = jobRow(job);
              const progress = scan ?? jobProgress(job.progress);
              return <ActivityRow key={job.jobKey} kind={kind} onOpen={close}
                href={links ? job.libraryId ? LIBRARIES_HREF : JOBS_HREF : undefined}
                title={title}
                detail={scan?.text ?? [scope, progress?.text, elapsedLabel(job.startedAt, now)].filter(Boolean).join(" · ")}
                percent={progress?.percent} barLabel={`${job.name}, ${job.scope}: progress`} />;
            })}
          </ul>
          {hiddenJobs > 0 ? <MoreLine href={links ? JOBS_HREF : undefined} onOpen={close}>And {hiddenJobs} more {hiddenJobs === 1 ? "job" : "jobs"}</MoreLine> : null}
        </> : null}
        {imports?.jobs.length ? (
          <ul className="tantalar-activity__list" aria-label="Imports">
            {imports.jobs.map(job => <ActivityRow key={job.jobId} kind={job.importProgress ? IMPORTING : IMPORT_WAITING} onOpen={close}
              href={links ? DOWNLOADS_HREF : undefined} title={job.title}
              {...(job.importProgress ? importStatus(job) : { detail: null })} barLabel={`${job.title}: import progress`} />)}
          </ul>
        ) : null}
        {summary.downloads.length ? <>
          <ul className="tantalar-activity__list" aria-label="Downloads">
            {summary.downloads.map(job => <ActivityRow key={job.jobId} kind={downloadKind(job)} onOpen={close} href={links ? DOWNLOADS_HREF : undefined}
              title={job.title} detail={downloadDetail(job, serverNow(now))}
              {...downloadBar(job)}
              action={quick.available ? <CancelButton job={job} quick={quick} /> : undefined}
              error={quick.errors[job.jobId]} />)}
          </ul>
          {hiddenDownloads > 0 ? <MoreLine href={links ? DOWNLOADS_HREF : undefined} onOpen={close}>And {hiddenDownloads} more {hiddenDownloads === 1 ? "download" : "downloads"}</MoreLine> : null}
        </> : null}
      </>}
    />
    <Modal
      opened={confirming}
      onClose={quick.keep}
      title="Cancel this download?"
      centered
      size="sm"
      // Above the activity panel, so the overlay covers it too.
      zIndex={400}
      closeButtonProps={{ "aria-label": "Close and keep downloading" }}
      transitionProps={{ duration: reduceMotion ? 0 : 200 }}
      data-testid="quick-cancel-dialog"
    >
      <Stack gap="md">
        <Text size="sm" fw={600} className="tantalar-activity__confirm-title">{quick.confirming?.title}</Text>
        <Text size="sm">Tantalar stops this download and removes it from the queue. Data already downloaded stays on disk. Other downloads continue.</Text>
        <Text size="sm" c="dimmed">Tantalar asks only this once. After this, Cancel in Activity stops a download at once.</Text>
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={quick.keep} data-autofocus>Keep downloading</Button>
          <Button color="red" variant="light" onClick={quick.confirm}>Cancel download</Button>
        </Group>
      </Stack>
    </Modal>
  </>;
}

const MEDIA_NOTIFICATIONS_HREF = "#/preferences";
const PLAYBACK_ACTIVE_POLL_MS = 5_000;
const PLAYBACK_IDLE_POLL_MS = 15_000;

function clock(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** Position and progress for one playback session, from the player's last report. The row's label says that it plays. */
export function playbackDetail(session: Pick<ViewerPlaybackSession, "positionMs" | "durationMs"> & { state: string }): { text: string; percent: number | null } {
  const converting = session.state === "transcoding" ? "Converting" : null;
  if (session.durationMs <= 0) return { text: converting ?? "", percent: null };
  return {
    text: [converting, `${clock(session.positionMs)} of ${clock(session.durationMs)}`].filter(Boolean).join(" · "),
    percent: clampPercent((session.positionMs / session.durationMs) * 100),
  };
}

/** Media's square: the signed-in viewer's playback sessions are its jobs. */
export function MediaActivityIndicator({ isAdmin = false }: { isAdmin?: boolean }) {
  const rematch = useCatalogRematch(isAdmin);
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const userId = useContext(CollectionUserContext);
  const sessions = useQuery({
    queryKey: ["playback", "sessions", "viewer", userId],
    queryFn: () => api.viewerPlaybackSessions(),
    enabled: userId !== null,
    refetchInterval: busy || opened ? PLAYBACK_ACTIVE_POLL_MS : PLAYBACK_IDLE_POLL_MS,
    retry: false,
  });
  const rows = sessions.data?.sessions ?? [];
  const hidden = rows.length - SHOWN_ROWS;
  const matches = useRunningSeriesMatches();
  return <ActivityPopover
    count={rows.length + matches.length + Number(isAdmin && rematch.data?.state === "running")}
    links
    notificationsHref={MEDIA_NOTIFICATIONS_HREF}
    emptyText="Nothing is playing."
    error={sessions.isError ? "Playback did not load. Tantalar tries again in a few seconds." : null}
    onBusyChange={setBusy}
    onOpenChange={setOpened}
    running={(close, now) => <>
      {isAdmin && rematch.data?.state === "running" ? <AutomaticMatchRow status={rematch.data} updatedAt={rematch.dataUpdatedAt}
        failed={rematch.isError} links onOpen={close} /> : null}
      <SeriesMatchRows matches={matches} links onOpen={close} now={now} />
      {rows.length ? <>
      <ul className="tantalar-activity__list" aria-label="Playback">
        {rows.slice(0, SHOWN_ROWS).map(session => {
          const detail = playbackDetail(session);
          return <ActivityRow key={session.sessionId} kind={playbackKind(session.state)} onOpen={close} href={titleHref(session.fileId)}
            title={session.title} detail={detail.text} percent={detail.percent} barLabel={`${session.title}: playback position`} />;
        })}
      </ul>
      {hidden > 0 ? <MoreLine onOpen={close}>And {hidden} more {hidden === 1 ? "session" : "sessions"}</MoreLine> : null}
      </> : null}
    </>}
  />;
}
