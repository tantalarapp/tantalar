import { OverviewTimeline } from "./OverviewTimeline";
import { downloadVpnState } from "./download-vpn";
import { ffmpegAdvice } from "../ffmpeg-status";
import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Group, Skeleton, Stack, Text, Title } from "@mantine/core";
import { api, type ActiveDownload, type OpenIssue, type DiagnosticsReport, type PlaybackAdminSession } from "../api";
import { serverNow } from "../server-clock";
import { formatBytes } from "../format-bytes";
import { STORAGE_STATUS_LABEL, StorageIssues, storageSummary, useStorageCheck, type StorageCheckView } from "../components/DatabaseStorage";
import { SupportBundle } from "../components/SupportBundle";
import { StatusIndicator, StatusMark, type StatusTone } from "../components/StatusIndicator";
import type { ControlArea, ControlChild } from "./ControlSurface";
import { issueHref } from "./control-routes";
import { UpdateNotice } from "./UpdatesPage";
import { releaseName } from "./overview-timeline-model";
import { remainingTimeLabel } from "../admin/DownloadProgress";
import { importStatus, runningJobs } from "./ActivityIndicator";
import { backlogActions, pausedIndexerActions, useIndexerHealth } from "./indexer-health";
import { useLibraryScans, type LibraryScanRow, type LibraryScanSummary } from "./overview-scans";
import { incidentName, DismissAllIncidents, IncidentDismissalStatus, IncidentRows, useIncidentDismissals, useIncidentReview, type Incident, type IncidentDismissal } from "./IncidentReview";
import "./health.css";

type Navigate = (area: ControlArea, child?: ControlChild) => void;
type HealthTone = "healthy" | "degraded" | "blocked" | "unavailable";
type Action = {
  /** Stable key for actions that a page handles in another place. */
  id?: string;
  title: string;
  detail: string;
  area: ControlArea;
  child?: ControlChild;
  run?: () => void;
  /** Opens one record instead of a page. */
  href?: string;
  /** One link for each record, in place of the button. */
  links?: ReadonlyArray<{ href: string; label: string; note: string }>;
  tone: Exclude<HealthTone, "healthy">;
  /** A second control beside the action, such as Dismiss all. */
  aside?: React.ReactNode;
  /** The button text. It names the result, for example "Open Downloads". */
  label: string;
  /** An incident is a past problem. It does not change the current status. */
  kind?: "fault" | "incident";
};

function useDiagnostics() {
  const query = useQuery({
    queryKey: ["admin", "diagnostics", "snapshot"],
    queryFn: ({ signal }) => api.diagnostics({ signal }),
    retry: false,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
  const caps = query.data?.capabilities;
  const checkVpn = Boolean(caps?.vpnMounted && (!caps.usenetEngineMounted || !caps.torrentEngineMounted));
  const vpn = useQuery({
    queryKey: ["admin", "vpn-status"],
    queryFn: api.vpnStatus,
    enabled: checkVpn,
    retry: false,
    refetchInterval: checkVpn ? 30_000 : false,
  });
  // A VPN manager can be healthy while its required tunnel is down.
  const blocked = (client: "usenet" | "torrent") => checkVpn && vpn.isSuccess &&
    downloadVpnState(vpn.data, `dev.tantalar.plugin.${client}-native`) === "blocked";
  return {
    query,
    vpnBlocked: {
      usenet: !caps?.usenetEngineMounted && blocked("usenet"),
      torrent: !caps?.torrentEngineMounted && blocked("torrent"),
    },
    refreshChecks: () => {
      void query.refetch();
      if (checkVpn) void vpn.refetch();
    },
  };
}

function formatDuration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "Never";
}

function formatAgo(value: string | null): string {
  if (!value) return "never";
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

function humanize(value: string): string {
  const slug = value.split(".plugin.").at(-1) ?? value.replace(/^dev\.tantalar\.event\./, "");
  const acronyms: Record<string, string> = { api: "API", ffmpeg: "FFmpeg", mcp: "MCP", nntp: "NNTP", tmdb: "TMDB", tvdb: "TVDB", vpn: "VPN" };
  return slug.split(/[.-]/).map((part) => acronyms[part] ?? `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join(" ");
}

function overallTone(report: DiagnosticsReport): HealthTone {
  if (report.ready === null) return "unavailable";
  if (report.ready === false || report.missingCapabilities.length > 0) return "blocked";
  const loadLevel = report.resources.host.load?.level;
  if (
    loadLevel === "high"
    || loadLevel === "critical"
    || report.unavailable.length > 0
    || report.plugins.some((plugin) => !["healthy", "running"].includes(plugin.state))
    || (report.work.queue?.failed ?? 0) > 0
    || !report.transcoder.ffmpegAvailable
    || !report.capabilities.torrentEngineMounted
    || !report.capabilities.usenetEngineMounted
    || !report.capabilities.vpnMounted
  ) return "degraded";
  return "healthy";
}

function toneLabel(tone: HealthTone): string {
  return { healthy: "Healthy", degraded: "Needs attention", blocked: "Blocked", unavailable: "Unavailable" }[tone];
}

/** The undismissed incidents and the controls that act on them. */
type IncidentView = { incidents: readonly Incident[]; total: number; open: (items: readonly Incident[], all?: boolean) => void; aside?: React.ReactNode };

function incidentView(report: DiagnosticsReport, dismissal: IncidentDismissal, open: IncidentView["open"], focusTo: readonly string[]): IncidentView {
  const { incidents, total } = dismissal.visible(report);
  return { incidents, total, open, aside: <DismissAllIncidents incidents={incidents} total={total} dismissal={dismissal} className="incident-dismiss" focusTo={focusTo} /> };
}

type VpnBlocked = Record<"usenet" | "torrent", boolean>;

function requiredActions(report: DiagnosticsReport, incidents: IncidentView, vpnBlocked: VpnBlocked): Action[] {
  const actions: Action[] = [];
  if (report.ready !== true || report.missingCapabilities.length > 0) {
    actions.push({
      title: report.ready === null ? "Readiness could not be confirmed" : "Required services are not ready",
      detail: report.missingCapabilities.length > 0
        ? `Missing: ${report.missingCapabilities.join(", ")}`
        : "Open System Health for the current readiness evidence.",
      area: "system",
      child: "health",
      label: "Open System Health",
      tone: report.ready === null ? "unavailable" : "blocked",
    });
  }
  const hostLoad = report.resources.host.load;
  if (hostLoad && hostLoad.level !== "normal") {
    actions.push({
      id: "system-load",
      title: hostLoad.level === "critical" ? "Server is severely overloaded" : "Server is under heavy load",
      detail: hostLoad.summary || "Playback and background tasks may slow down until host load drops.",
      area: "system",
      child: "health",
      label: "Review resources",
      tone: hostLoad.level === "critical" ? "blocked" : "degraded",
    });
  }
  // The VPN action below already explains these stopped downloaders.
  const unhealthy = report.plugins.filter(({ id, state }) => {
    if (state === "healthy" || state === "running") return false;
    if (state !== "failed" && state !== "stopped") return true;
    return !(vpnBlocked.usenet && id === "dev.tantalar.plugin.usenet-native")
      && !(vpnBlocked.torrent && id === "dev.tantalar.plugin.torrent-native");
  });
  if (unhealthy.length > 0) {
    actions.push({
      title: `${unhealthy.length} ${unhealthy.length === 1 ? "plugin needs" : "plugins need"} attention`,
      detail: unhealthy.map((plugin) => humanize(plugin.id)).join(", "),
      area: "extensions",
      label: "Open Plugins",
      tone: "degraded",
    });
  }
  if ((report.work.queue?.failed ?? 0) > 0) {
    actions.push({
      title: `${report.work.queue!.failed} acquisition job${report.work.queue!.failed === 1 ? " has" : "s have"} failed`,
      detail: "Review the failure reason before retrying.",
      area: "acquisition",
      child: "downloads",
      label: "Open Downloads",
      tone: "degraded",
    });
  }
  if (report.libraries.configured === 0) {
    actions.push({ id: "no-libraries", title: "Add your first library", detail: "Tantalar has no media roots to scan.", area: "media", child: "libraries", label: "Open Libraries", tone: "degraded" });
  }
  if (!report.transcoder.ffmpegAvailable) {
    actions.push({ title: "Check FFmpeg", detail: ffmpegAdvice(report.transcoder.ffmpegStatus), area: "playback", label: "Open Playback", tone: "degraded" });
  }
  if (!report.capabilities.indexerMounted) {
    actions.push({ title: "Set up an indexer", detail: "Connect an indexer to search for releases.", area: "acquisition", child: "indexers", label: "Open Indexers", tone: "degraded" });
  }
  const blocked = [vpnBlocked.usenet && "Usenet", vpnBlocked.torrent && "Torrent"].filter(Boolean);
  if (blocked.length) {
    actions.push({
      title: `${blocked.join(" and ")} ${blocked.length === 1 ? "needs" : "need"} the VPN`,
      detail: "The VPN did not connect. Retry the saved connection to resume downloads.",
      area: "acquisition", child: "vpn", label: "Open VPN", tone: "blocked",
    });
  }
  const usenetMissing = !report.capabilities.usenetEngineMounted && !vpnBlocked.usenet;
  const torrentMissing = !report.capabilities.torrentEngineMounted && !vpnBlocked.torrent;
  const missing = [usenetMissing && "Usenet", torrentMissing && "Torrent"].filter(Boolean);
  if (missing.length) {
    actions.push({
      title: `${missing.join(" and ")} downloader${missing.length === 1 ? " is" : "s are"} unavailable`,
      detail: "Check the downloader settings and plugin status.",
      area: "acquisition",
      child: usenetMissing ? "usenet" : "torrent",
      label: usenetMissing ? "Open Usenet" : "Open Torrents",
      tone: "degraded",
    });
  }
  if (!report.capabilities.vpnMounted) {
    actions.push({ title: "Review network protection", detail: "Downloads cannot use the VPN connection.", area: "acquisition", child: "vpn", label: "Open VPN", tone: "degraded" });
  }
  if (report.unavailable.length > 0) {
    actions.push({ title: "Some diagnostics are unavailable", detail: report.unavailable.join(" "), area: "system", child: "health", label: "Open System Health", tone: "unavailable" });
  }
  if (incidents.total > 0) {
    const names = [...new Set(incidents.incidents.map((incident) => incidentName(incident.type)))];
    actions.push({
      kind: "incident",
      title: "Recent incidents",
      detail: `${count(incidents.total, "incident", "incidents")} in the past 7 days: ${names.join(", ")}`,
      area: "system",
      child: "health",
      label: "Review incidents",
      run: () => incidents.open(incidents.incidents, true),
      aside: incidents.aside,
      tone: "degraded",
    });
  }
  return actions;
}

const TONE_RANK = { blocked: 0, unavailable: 1, degraded: 2 } as const;

/** Current faults first, by impact. Past incidents last. */
function rankActions(actions: readonly Action[]): Action[] {
  return [...actions].sort((a, b) =>
    Number(a.kind === "incident") - Number(b.kind === "incident") || TONE_RANK[a.tone] - TONE_RANK[b.tone]);
}

type HealthSummary = { tone: HealthTone; faults: Action[]; incidents: Action | null; reason: string | null };

/**
 * One status for the whole server. Current faults set the tone and name the
 * reason. A recent incident is named, but it does not make a healthy server
 * look unhealthy.
 */
function summarizeHealth(baseTone: HealthTone, actions: readonly Action[], incidentCount: number): HealthSummary {
  const ranked = rankActions(actions);
  const faults = ranked.filter((action) => action.kind !== "incident");
  const incidents = ranked.find((action) => action.kind === "incident") ?? null;
  const tone = baseTone === "healthy" && faults.length > 0 ? "degraded" : baseTone;
  const reason = faults.length > 0
    ? faults.length === 1 ? faults[0]!.title : `${faults[0]!.title} and ${faults.length - 1} more`
    : incidents ? count(incidentCount, "recent incident", "recent incidents") : null;
  return { tone, faults, incidents, reason };
}

const STATUS_TONE = { healthy: "success", degraded: "warning", blocked: "danger", unavailable: "unknown" } as const satisfies Record<HealthTone, StatusTone>;

function Status({ tone, children }: { tone: HealthTone; children?: string }) {
  return <StatusIndicator tone={STATUS_TONE[tone]}>{children ?? toneLabel(tone)}</StatusIndicator>;
}

function LoadingHealth() {
  return (
    <Stack gap="lg" role="status" aria-label="Loading system status">
      <Skeleton height={84} radius="md" />
      <Skeleton height={92} radius="md" />
      <Skeleton height={210} radius="md" />
    </Stack>
  );
}

function LoadFailure({ retry, message, title = "Could not load system status" }: { retry: () => void; message: string; title?: string }) {
  return (
    <Alert color="red" title={title}>
      <Group justify="space-between" align="center">
        <Text size="sm">{message}</Text>
        <Button variant="default" onClick={retry}>Retry</Button>
      </Group>
    </Alert>
  );
}

function formatRelative(value: string): string {
  const seconds = Math.round((new Date(value).getTime() - Date.now()) / 1000);
  if (seconds <= 0) return formatAgo(value);
  if (seconds < 3_600) return `in ${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 86_400) return `in ${Math.round(seconds / 3_600)}h`;
  return `in ${Math.round(seconds / 86_400)}d`;
}

function count(value: number, one: string, many: string): string {
  return `${value.toLocaleString()} ${value === 1 ? one : many}`;
}

type ScanView = { text: string; tone: StatusTone; time: string | null; detail: string | null; progress: number | null };

function scanRowView(row: LibraryScanRow): ScanView {
  const state = row.state;
  switch (state.kind) {
    case "scanning": {
      const text = state.checked !== null
        ? `Scanning · ${state.checked.toLocaleString()}${state.total !== null ? ` of ${state.total.toLocaleString()}` : ""} files`
        : state.found !== null ? `Finding files · ${state.found.toLocaleString()} found`
        : state.trigger === "manual" ? "Manual scan running" : "Scanning";
      const progress = state.checked !== null && state.total ? Math.min(1, state.checked / state.total) : null;
      return { text, tone: "active", time: state.startedAt ? `started ${formatAgo(state.startedAt)}` : null, detail: null, progress };
    }
    case "finished":
      return { text: state.withErrors ? "Scanned with errors" : "Scanned", tone: state.withErrors ? "warning" : "success", time: formatAgo(state.at), detail: null, progress: null };
    case "failed":
      return {
        text: { failed: "Scan failed", interrupted: "Scan interrupted", blocked: "Scan blocked" }[state.result],
        tone: "danger",
        time: state.at ? formatAgo(state.at) : null,
        detail: state.reason,
        progress: null,
      };
    case "skipped":
      return { text: "Library disabled", tone: "neutral", time: null, detail: null, progress: null };
    case "none":
      return { text: row.nextRunAt ? "First scan scheduled" : "No scan on record", tone: "neutral", time: row.nextRunAt ? formatRelative(row.nextRunAt) : null, detail: null, progress: null };
  }
}

function SectionLink({ children, onClick }: { children: string; onClick: () => void }) {
  return <button type="button" className="overview-link" onClick={onClick}>{children}</button>;
}

/** A library whose last scan did not finish needs a rescan or a fix. */
function scanActions(rows: readonly LibraryScanRow[]): Action[] {
  return rows.flatMap((row): Action[] => {
    if (row.state.kind !== "failed") return [];
    const verb = { failed: "failed", interrupted: "was interrupted", blocked: "is blocked" }[row.state.result];
    return [{
      title: `${row.name} scan ${verb}`,
      detail: row.state.reason ?? "Open the library to scan it again.",
      area: "media",
      child: "libraries",
      label: "Open Libraries",
      tone: row.state.result === "blocked" ? "blocked" : "degraded",
    }];
  });
}

/**
 * Open issues behind the sidebar badges, as one task for each page. An
 * acknowledged issue is no longer a task. The button opens the first issue.
 */
function issueAction(issues: readonly OpenIssue[], total: number, page: "jobs" | "downloads"): Action[] {
  const open = issues.filter((issue) => !issue.acknowledged);
  const first = open[0];
  if (!first) return [];
  const name = (issue: OpenIssue) => page === "downloads" ? releaseName(issue.source)
    : issue.scope && issue.scope !== "System" ? `${issue.source} (${issue.scope})` : issue.source;
  const area = page === "jobs" ? "jobs" : "acquisition";
  const child = page === "jobs" ? undefined : "downloads";
  const shared = { area, child, href: issueHref(area, child, first.id), tone: "degraded" } as const;
  const many = Math.max(total, open.length);
  if (many === 1) {
    return [{ ...shared, title: `${name(first)}: ${first.status.toLowerCase()}`, detail: first.detail, label: page === "jobs" ? "Review job" : "Review download" }];
  }
  const names = open.slice(0, 3).map(name);
  return [{
    ...shared,
    title: `${many.toLocaleString()} ${page} need attention`,
    detail: `${names.join(", ")}${many > names.length ? ` and ${many - names.length} more` : ""}`,
    label: `Review ${page}`,
  }];
}

// ---- Overview: live work --------------------------------------------------

const RUNNING_JOBS_QUERY = "?filter_state=running&sort=startedAt&desc=true&page=1&pageSize=25";
const LIVE_POLL_MS = 4_000;
const IDLE_POLL_MS = 15_000;

function useActiveDownloads() {
  // The header indicator uses the same key, so one poll serves both.
  return useQuery({
    queryKey: ["admin", "queue", "activity"],
    queryFn: () => api.activeDownloads(),
    retry: false,
    refetchInterval: (query) => (query.state.data?.total ?? 0) > 0 ? LIVE_POLL_MS : IDLE_POLL_MS,
    refetchIntervalInBackground: false,
  });
}

/**
 * Failed downloads, jobs and library scans, paused indexers and large backlogs. Overview and System Health both
 * use this rule, so they always name the same problems.
 */
function useOpenIssues(report: DiagnosticsReport | undefined) {
  const scans = useLibraryScans(report?.libraries.lastScanAt ?? null);
  const downloads = useActiveDownloads();
  // The sidebar badges use the same key, so this adds no poll.
  const jobIssues = useQuery({ queryKey: ["jobs", "attention"], queryFn: () => api.jobAttention(), retry: false });
  // The navigation polls these.
  const search = useIndexerHealth();
  const queue = downloads.data;
  // The issue list names each failed download and respects acknowledgements, so it replaces the plain count.
  const status = report?.work.queue && queue?.issues
    ? { ...report, work: { ...report.work, queue: { ...report.work.queue, failed: 0 } } }
    : report;
  // A failed scan already has its own row, with the name of the library.
  const failedScans = new Set(scans.summary.rows.filter((row) => row.state.kind === "failed").map((row) => row.libraryId));
  const jobs = (jobIssues.data?.issues ?? []).filter((issue) => !issue.acknowledged && !failedScans.has(issue.libraryId ?? ""));
  const acknowledgedScans = new Set((jobIssues.data?.issues ?? []).filter((issue) => issue.acknowledged).map((issue) => issue.libraryId));
  return {
    status,
    scans,
    actions: [
      ...issueAction(queue?.issues ?? [], (queue?.failed ?? 0) + (queue?.imports?.failed ?? 0) + (queue?.spaceWait ?? 0), "downloads"),
      ...issueAction(jobs, jobs.length, "jobs"),
      ...(scans.pending || jobIssues.isPending ? [] : scanActions(scans.summary.rows.filter((row) => !acknowledgedScans.has(row.libraryId)))),
      // A large backlog can be the cause of a pause, so it comes first.
      ...backlogActions(search.backlogs),
      ...pausedIndexerActions(search.paused),
    ],
    refetch: () => {
      search.refetch();
      scans.refetch();
      void downloads.refetch();
      void jobIssues.refetch();
    },
  };
}

/**
 * Live work from the sources that the header indicator and Playback already
 * use. Each source loads and fails alone, so one slow request hides nothing else.
 */
function useLiveWork(report: DiagnosticsReport | undefined) {
  const downloads = useActiveDownloads();
  const jobs = useQuery({
    queryKey: ["admin", "overview", "running-jobs"],
    queryFn: () => api.jobRuns(RUNNING_JOBS_QUERY),
    retry: false,
    refetchInterval: (query) => (query.state.data?.runs.length ?? 0) > 0 ? LIVE_POLL_MS : IDLE_POLL_MS,
    refetchIntervalInBackground: false,
  });
  // The playback snapshot also probes FFmpeg. Read it only while diagnostics count a stream.
  const streaming = (report?.work.activeStreams ?? 0) + (report?.work.activeTranscodes ?? 0) > 0;
  const playback = useQuery({
    queryKey: ["admin", "playback"],
    queryFn: ({ signal }) => api.playbackAdmin({ signal }),
    enabled: streaming,
    retry: false,
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
  });
  return {
    downloads,
    jobs,
    playback,
    streaming,
    refetch: () => {
      void downloads.refetch();
      void jobs.refetch();
      if (streaming) void playback.refetch();
    },
  };
}

/** A readable name from a release name: "The.Film.2026.2160p" becomes "The Film (2026)". */
export function releaseHeadline(release: string): string {
  const spaced = release.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  const episode = /^(.+?)\s+(S\d{1,2}E\d{1,3})\b/i.exec(spaced);
  if (episode) return `${episode[1]} · ${episode[2]!.toUpperCase()}`;
  // A year in brackets wins. Otherwise the last year wins, so "Blade Runner 2049 2017" keeps 2049 in the name.
  const film = /^(.+?)\s+\(((?:19|20)\d{2})\)/.exec(spaced) ?? /^(.+)\s+((?:19|20)\d{2})(?:\s|$)/.exec(spaced);
  if (film) return `${film[1]} (${film[2]})`;
  return spaced || release;
}

function percentOf(value: number): number {
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
}

function etaText(etaAt: string | null, now = serverNow()): string | null {
  return remainingTimeLabel(etaAt ? Date.parse(etaAt) - now : null);
}

function downloadFacts(job: ActiveDownload): string {
  const parts = [`${Math.round(percentOf(job.progressPercent))}%`];
  if (job.sizeBytes > 0) parts.push(`${formatBytes(job.receivedBytes)} of ${formatBytes(job.sizeBytes)}`);
  const eta = etaText(job.etaAt);
  if (eta) parts.push(eta);
  return parts.join(" · ");
}

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3_600);
  const m = Math.floor((total % 3_600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function Meter({ percent, label }: { percent: number | null; label: string }) {
  if (percent === null) return null;
  return (
    <span className="live-meter" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}>
      <span style={{ transform: `scaleX(${percent / 100})` }} />
    </span>
  );
}

function LiveItem({ testId, title, subtitle, percent, facts, meterLabel }: {
  testId?: string; title: string; subtitle?: string | null; percent: number | null; facts: string; meterLabel: string;
}) {
  return (
    <li className="live-item" data-testid={testId}>
      <span className="live-item__name">
        <span className="live-item__title" title={title}>{title}</span>
        {subtitle ? <span className="live-item__subtitle" title={subtitle}>{subtitle}</span> : null}
      </span>
      <span className="live-item__progress">
        <Meter percent={percent} label={meterLabel} />
        <span className="live-item__facts">{facts}</span>
      </span>
    </li>
  );
}

function LiveGroup({ title, meta, action, children, hideHeading }: { title: string; hideHeading?: boolean; meta?: string | null; action?: React.ReactNode; children: React.ReactNode }) {
  const id = useId();
  return (
    <section className="live-group" aria-labelledby={id}>
      <header className="live-group__head" hidden={hideHeading}>
        <span className="live-group__label">
          <h3 id={id}>{title}</h3>
          {meta ? <span className="live-group__meta">{meta}</span> : null}
        </span>
        {action}
      </header>
      {children}
    </section>
  );
}

function LiveNote({ children, retry }: { children: string; retry?: () => void }) {
  return (
    <p className="live-note">
      <span>{children}</span>
      {retry ? <SectionLink onClick={retry}>Retry</SectionLink> : null}
    </p>
  );
}

function sessionFacts(session: PlaybackAdminSession): string {
  const mode = session.state === "transcoding" || session.mode === "hls" ? "Transcoding" : "Direct play";
  const position = session.durationMs > 0 ? `${clock(session.positionMs)} of ${clock(session.durationMs)}` : clock(session.positionMs);
  return `${position} · ${mode}`;
}

function RunningNow({ report, reportPending, live, scans, scansPending, onNavigate }: {
  report: DiagnosticsReport | undefined;
  reportPending: boolean;
  live: ReturnType<typeof useLiveWork>;
  scans: LibraryScanSummary;
  scansPending: boolean;
  onNavigate: Navigate;
}) {
  const downloads = live.downloads.data;
  const queue = report?.work.queue ?? null;
  const downloadTotal = Math.max(downloads?.total ?? 0, downloads?.jobs.length ?? 0);
  const waiting = queue ? queue.queued + queue.paused : 0;
  const scanning = scans.rows.filter((row) => row.state.kind === "scanning");
  const jobs = runningJobs(live.jobs.data?.runs ?? []).filter((job) => job.libraryId === null);
  const sessions = (live.playback.data?.sessions ?? []).filter((session) => session.state !== "ended");
  const playbackUnknown = report !== undefined && (report.work.activeStreams === null || report.work.activeTranscodes === null);

  const imports = downloads?.imports;
  const showDownloads = Boolean(imports?.total) || downloadTotal > 0 || waiting > 0 || live.downloads.isError;
  const showPlayback = live.streaming || playbackUnknown;
  const showScans = scanning.length > 0;
  const showJobs = jobs.length > 0 || live.jobs.isError;
  const firstLoad = live.downloads.isPending || live.jobs.isPending || scansPending || reportPending;
  const downloadsOnly = showDownloads && !showPlayback && !showScans && !showJobs;
  const idle = !firstLoad && !showDownloads && !showPlayback && !showScans && !showJobs;

  return (
    <section className="overview-panel" aria-labelledby="overview-live-heading" data-testid="overview-live" aria-busy={firstLoad || undefined}>
      <header className="overview-section__head">
        <Group align="baseline" gap="sm">
          <Title order={2} id="overview-live-heading">Running now</Title>
          {downloadsOnly && downloadTotal > 0 && !waiting && !imports?.total ? <span className="live-group__meta">{downloadTotal} downloading</span> : null}
        </Group>
        {downloadsOnly ? <SectionLink onClick={() => onNavigate("acquisition", "downloads")}>Open Downloads</SectionLink> : null}
      </header>

      {showDownloads ? (
        <LiveGroup
          title="Downloads"
          hideHeading={downloadsOnly && !waiting && !imports?.total}
          meta={[
            imports?.total ? count(imports.total, "import", "imports") : null,
            downloadTotal > 0 ? `${downloadTotal.toLocaleString()} downloading` : null,
            queue && queue.queued > 0 ? `${queue.queued.toLocaleString()} queued` : null,
            queue && queue.paused > 0 ? `${queue.paused.toLocaleString()} paused` : null,
          ].filter(Boolean).join(" · ") || null}
          action={!downloadsOnly && <SectionLink onClick={() => onNavigate("acquisition", "downloads")}>Open Downloads</SectionLink>}
        >
          {live.downloads.isError ? <LiveNote retry={() => void live.downloads.refetch()}>Downloads did not load.</LiveNote> : null}
          {imports?.jobs.length ? (
            <ul className="live-list" aria-label="Imports">
              {imports.jobs.map(job => {
                const { detail, percent } = importStatus(job);
                return <LiveItem key={job.jobId} testId={`overview-import-${job.jobId}`} title={releaseHeadline(job.title)}
                  facts={detail} percent={percent} meterLabel={`${releaseHeadline(job.title)}: import progress`} />;
              })}
            </ul>
          ) : null}
          {downloads && downloads.jobs.length > 0 ? (
            <ul className="live-list" aria-label="Active downloads">
              {downloads.jobs.map((job) => (
                <LiveItem key={job.jobId} testId={`overview-download-${job.jobId}`} title={releaseHeadline(job.title)}
                  percent={percentOf(job.progressPercent)} facts={downloadFacts(job)} meterLabel={`${releaseHeadline(job.title)}: download progress`} />
              ))}
            </ul>
          ) : null}
          {downloads && downloadTotal > downloads.jobs.length ? (
            <LiveNote>{`And ${count(downloadTotal - downloads.jobs.length, "more download", "more downloads")}`}</LiveNote>
          ) : null}
          {downloads && downloadTotal === 0 && waiting > 0 ? <LiveNote>Nothing is downloading now.</LiveNote> : null}
        </LiveGroup>
      ) : null}

      {showPlayback ? (
        <LiveGroup title="Playback" action={<SectionLink onClick={() => onNavigate("playback")}>Open Playback</SectionLink>}>
          {playbackUnknown && !live.streaming ? <LiveNote>Playback status is unavailable.</LiveNote> : null}
          {live.playback.isError ? <LiveNote retry={() => void live.playback.refetch()}>Playback sessions did not load.</LiveNote> : null}
          {live.streaming && live.playback.isPending ? <Skeleton height={44} radius="sm" /> : null}
          {sessions.length > 0 ? (
            <ul className="live-list" aria-label="Playback sessions">
              {sessions.map((session) => (
                <LiveItem key={session.sessionId} testId={`overview-session-${session.sessionId}`} title={session.title}
                  subtitle={[session.viewer, session.client].filter(Boolean).join(" · ")}
                  percent={session.durationMs > 0 ? percentOf((session.positionMs / session.durationMs) * 100) : null}
                  facts={sessionFacts(session)} meterLabel={`${session.title}: playback position`} />
              ))}
            </ul>
          ) : null}
          {live.streaming && live.playback.isSuccess && sessions.length === 0 ? <LiveNote>The sessions are ending.</LiveNote> : null}
        </LiveGroup>
      ) : null}

      {showScans ? (
        <LiveGroup title="Library scans" action={<SectionLink onClick={() => onNavigate("media", "libraries")}>Open Libraries</SectionLink>}>
          <ul className="live-list" aria-label="Running library scans">
            {scanning.map((row) => {
              const view = scanRowView(row);
              return (
                <LiveItem key={row.libraryId} testId={`overview-live-scan-${row.libraryId}`} title={row.name} subtitle={view.time}
                  percent={view.progress === null ? null : view.progress * 100} facts={view.text} meterLabel={`${row.name} scan progress`} />
              );
            })}
          </ul>
        </LiveGroup>
      ) : null}

      {showJobs ? (
        <LiveGroup title="Jobs" action={<SectionLink onClick={() => onNavigate("jobs")}>Open Jobs</SectionLink>}>
          {live.jobs.isError ? <LiveNote retry={() => void live.jobs.refetch()}>Running jobs did not load.</LiveNote> : null}
          {jobs.length > 0 ? (
            <ul className="live-list" aria-label="Running jobs">
              {jobs.map((job) => (
                <LiveItem key={job.jobKey} title={job.name} subtitle={job.scope} percent={null} facts={`Started ${formatAgo(job.startedAt)}`} meterLabel={`${job.name} progress`} />
              ))}
            </ul>
          ) : null}
        </LiveGroup>
      ) : null}

      {firstLoad && !showDownloads && !showScans && !showJobs ? (
        <div className="live-loading" role="status" aria-label="Loading running work">
          <Skeleton height={14} width="40%" radius="sm" />
          <Skeleton height={14} width="70%" radius="sm" />
        </div>
      ) : null}

      {idle ? (
        <div className="live-idle">
          <p>Nothing is downloading, playing or scanning.</p>
          <div className="overview-links">
            <SectionLink onClick={() => onNavigate("acquisition", "downloads")}>Downloads</SectionLink>
            <SectionLink onClick={() => onNavigate("playback")}>Playback</SectionLink>
          </div>
        </div>
      ) : null}
    </section>
  );
}

// ---- Overview: attention and library -------------------------------------

const SHOWN_LINKS = 3;

function ActionLinks({ links }: { links: NonNullable<Action["links"]> }) {
  const [showAll, setShowAll] = useState(false);
  const rest = links.length - SHOWN_LINKS;
  return (
    <>
      <ul className="action-links">
        {(showAll ? links : links.slice(0, SHOWN_LINKS)).map((link) => (
          <li key={link.href}><a href={link.href}>{link.label}</a><span>{link.note}</span></li>
        ))}
      </ul>
      {!showAll && rest > 0 ? <SectionLink onClick={() => setShowAll(true)}>{`Show ${rest} more`}</SectionLink> : null}
    </>
  );
}

function AttentionList({ summary, onNavigate }: { summary: HealthSummary; onNavigate: Navigate }) {
  const [showAll, setShowAll] = useState(false);
  const rows = [...summary.faults, ...(summary.incidents ? [summary.incidents] : [])];
  const shown = showAll ? rows : summary.incidents ? [...summary.faults.slice(0, 4), summary.incidents] : rows.slice(0, 5);
  const baseId = useId();
  return (
    <section className="overview-panel attention" aria-labelledby="overview-problems-heading" data-testid="overview-attention">
      <header className="overview-section__head">
        <Title order={2} id="overview-problems-heading">Needs attention</Title>
        <span className="overview-section__count" role="img" aria-label={count(rows.length, "task", "tasks")}>{rows.length}</span>
      </header>
      <ul className="attention-list">
        {shown.map((action, index) => {
          const titleId = `${baseId}-${index}`;
          return (
            <li key={`${action.area}:${action.child ?? ""}:${action.title}`} className="attention-item" data-kind={action.kind ?? "fault"}>
              <span className="attention-item__mark"><StatusMark tone={action.kind === "incident" ? "neutral" : STATUS_TONE[action.tone]} /></span>
              <div className="attention-item__body">
                <span className="attention-item__title" id={titleId}>{action.title}</span>
                <span className="attention-item__detail">{action.detail}</span>
                {action.links ? <ActionLinks links={action.links} /> : null}
              </div>
              {action.links ? null : <Group className="attention-item__action" gap="xs">
                {action.href
                  ? <Button component="a" href={action.href} variant="default" size="xs" aria-describedby={titleId}>{action.label}</Button>
                  : <Button variant="default" size="xs" aria-describedby={titleId}
                    onClick={action.run ?? (() => onNavigate(action.area, action.child))}>
                    {action.label}
                  </Button>}
                {action.aside}
              </Group>}
            </li>
          );
        })}
      </ul>
      {rows.length > shown.length ? <SectionLink onClick={() => setShowAll(true)}>{`Show all ${rows.length}`}</SectionLink> : null}
    </section>
  );
}

function CatalogLedger({ report, scans }: { report: DiagnosticsReport; scans: LibraryScanSummary }) {
  const { libraries } = report;
  const catalog = libraries.catalog;
  if (!catalog) {
    return (
      <div className="desk-catalog desk-catalog--unavailable" data-testid="overview-catalog">
        <Status tone="unavailable">Catalog counts are unavailable</Status>
        {libraries.unavailableReason ? <p>{libraries.unavailableReason}</p> : null}
      </div>
    );
  }
  if (catalog.items === 0) {
    return (
      <div className="desk-catalog desk-catalog--empty" data-testid="overview-catalog">
        <p className="desk-catalog__headline">No titles yet</p>
        <p className="desk-catalog__hint">
          {scans.scanning > 0
            ? "Titles appear here as the scan adds them."
            : `Scan ${libraries.configured === 1 ? "the library" : "a library"} to add its movies and shows.`}
        </p>
      </div>
    );
  }
  // Only non-zero counts: a mixed library or an unused kind adds no line.
  const ledger: Array<[string, number]> = [
    ["movies", catalog.movies],
    ["TV", catalog.series],
    ["mixed", catalog.mixed],
    ["files", catalog.files],
    [libraries.configured === 1 ? "library" : "libraries", libraries.configured ?? 0],
  ];
  return (
    <div className="desk-catalog" data-testid="overview-catalog">
      <p className="desk-catalog__figure">
        <span className="desk-catalog__value">{catalog.items.toLocaleString()}</span>
        <span className="desk-catalog__unit">{catalog.items === 1 ? "title" : "titles"}</span>
      </p>
      <dl className="desk-ledger" aria-label="Catalog breakdown">
        {ledger.filter(([, value]) => value > 0).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value.toLocaleString()}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function ScanLanes({ scans, onNavigate }: { scans: LibraryScanSummary; onNavigate: Navigate }) {
  const [open, setOpen] = useState(false);
  const lanesId = useId();
  const headline = scans.scanning > 0
    ? `Scanning ${count(scans.scanning, "library", "libraries")}`
    : scans.lastFinishedAt ? `Last scan finished ${formatAgo(scans.lastFinishedAt)}` : "No finished scan on record";
  const schedule = !scans.scheduleAvailable
    ? "The scan schedule is unavailable"
    : scans.nextRunAt ? `Next scheduled scan ${formatRelative(scans.nextRunAt)}` : "No scan is scheduled";
  return (
    <div className="desk-scans" data-testid="overview-scans">
      <div className="desk-scans__head">
        <div className="desk-scans__summary">
          {scans.scanning > 0 ? <StatusIndicator tone="active">{headline}</StatusIndicator> : <span>{headline}</span>}
          <span>{schedule}</span>
        </div>
        <div className="overview-links">
          {scans.rows.length > 0 ? (
            <button type="button" className="overview-link" aria-expanded={open} aria-controls={lanesId} onClick={() => setOpen(!open)}>
              {open ? "Hide scans" : "Show scans"}
            </button>
          ) : null}
          <SectionLink onClick={() => onNavigate("jobs")}>Scan jobs</SectionLink>
        </div>
      </div>
      {scans.rows.length > 0 ? (
        <ul id={lanesId} hidden={!open} className="desk-lanes" aria-label="Library scans">
          {scans.rows.map((row) => {
            const view = scanRowView(row);
            return (
              <li key={row.libraryId} className="desk-lane" data-testid={`overview-scan-${row.libraryId}`} data-state={row.state.kind}>
                <span className="desk-lane__name">{row.name}</span>
                <StatusIndicator tone={view.tone} className="desk-lane__status">{view.text}</StatusIndicator>
                <span className="desk-lane__time">{view.time ?? ""}</span>
                {view.detail ? <span className="desk-lane__detail">{view.detail}</span> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function LibrarySection({ report, reportFailed, onNavigate, scans, scansPending }: {
  report: DiagnosticsReport | undefined;
  reportFailed: boolean;
  onNavigate: Navigate;
  scans: LibraryScanSummary;
  scansPending: boolean;
}) {
  const noLibraries = report?.libraries.configured === 0;
  return (
    <section className="overview-panel" aria-labelledby="overview-library-heading">
      <header className="overview-section__head">
        <Title order={2} id="overview-library-heading">Library</Title>
        {noLibraries ? null : (
          <nav className="overview-links" aria-label="Library destinations">
            <SectionLink onClick={() => onNavigate("media", "discover")}>Discover</SectionLink>
            <SectionLink onClick={() => onNavigate("media", "libraries")}>Libraries</SectionLink>
          </nav>
        )}
      </header>
      {noLibraries ? (
        <div className="desk-empty" data-testid="overview-library-empty">
          <p className="desk-empty__title">No libraries yet</p>
          <p>Add a media folder. Tantalar scans it and lists its movies and shows here.</p>
          <Button size="sm" onClick={() => onNavigate("media", "libraries")}>Add library</Button>
        </div>
      ) : (
        <>
          {/* Scan rows come from the job list, so they show while diagnostics are slow or failed. */}
          {report ? <CatalogLedger report={report} scans={scans} />
            : reportFailed ? (
              <div className="desk-catalog desk-catalog--unavailable" data-testid="overview-catalog">
                <Status tone="unavailable">Catalog counts are unavailable</Status>
              </div>
            ) : (
              <div role="status" aria-label="Loading catalog counts" className="live-loading">
                <Skeleton height={28} width="30%" radius="sm" />
                <Skeleton height={14} width="60%" radius="sm" />
              </div>
            )}
          {scansPending
            ? <div role="status" aria-label="Loading scans" className="live-loading"><Skeleton height={44} radius="sm" /></div>
            : <ScanLanes scans={scans} onNavigate={onNavigate} />}
        </>
      )}
    </section>
  );
}

export function OverviewDashboard({ onNavigate }: { onNavigate: Navigate }) {
  const { query, vpnBlocked, refreshChecks } = useDiagnostics();
  const dismissal = useIncidentDismissals();
  const incidents = useIncidentReview(onNavigate, dismissal);
  const issues = useOpenIssues(query.data);
  const { status, scans } = issues;
  const live = useLiveWork(query.data);
  const client = useQueryClient();
  const refresh = () => {
    refreshChecks();
    issues.refetch();
    live.refetch();
    void client.invalidateQueries({ queryKey: ["admin", "overview", "recent-activity"] });
    void client.invalidateQueries({ queryKey: ["admin", "overview", "upcoming-jobs"] });
  };
  const report = query.data;
  // The Library section shows its own empty state, so that action is not repeated.
  const recent = report ? incidentView(report, dismissal, incidents.open, ["#overview-problems-heading", "#overview-heading"]) : null;
  const actions = status && recent
    ? [...requiredActions(status, recent, vpnBlocked).filter((action) => action.id !== "no-libraries"), ...issues.actions]
    : [];
  const summary = status ? summarizeHealth(overallTone(status), actions, recent?.total ?? 0) : null;

  return (
    <div className="health-overview" data-testid="control-overview-dashboard">
      {incidents.dialog}
      <header className="health-overview-toolbar">
        <Title order={1} id="overview-heading">Overview</Title>
        <UpdateNotice />
        <div className="health-overview-toolbar__controls">
          <div className="health-overview-toolbar__state" data-testid="overview-status">
            {summary ? (
              <p className="status-line">
                <Status tone={summary.tone} />
                {summary.reason ? <span className="status-line__reason">{summary.reason}</span> : null}
              </p>
            ) : query.isError ? <Status tone="unavailable">Status unavailable</Status>
              : <span role="status" aria-label="Checking status"><Skeleton height={12} width={112} radius="sm" /></span>}
            {report ? (
              <Text size="xs" c="var(--tantalar-color-text-dimmed)">
                Updated {new Date(query.dataUpdatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </Text>
            ) : null}
          </div>
          <Button variant="default" size="xs" aria-label="Refresh overview" onClick={refresh}>Refresh</Button>
        </div>
      </header>

      {query.isError ? <LoadFailure message={(query.error as Error).message} retry={refresh} /> : null}
      <IncidentDismissalStatus dismissal={dismissal} />
      {summary && (summary.faults.length > 0 || summary.incidents) ? <AttentionList summary={summary} onNavigate={onNavigate} /> : null}
      <OverviewTimeline onNavigate={onNavigate} />
      <LibrarySection report={report} reportFailed={query.isError} onNavigate={onNavigate} scans={scans.summary} scansPending={scans.pending} />
      <RunningNow report={report} reportPending={query.isPending} live={live} scans={scans.summary} scansPending={scans.pending} onNavigate={onNavigate} />
    </div>
  );
}

// ---- System Health -------------------------------------------------------

function HealthTableHeader() {
  return (
    <div className="health-table__header" role="row">
      <span role="columnheader">Name</span>
      <span role="columnheader">Detail</span>
      <span role="columnheader">Value or status</span>
      <span role="columnheader">Action</span>
    </div>
  );
}

function HealthRow({ id, label, value, detail, tone = "healthy", kind = "value", action }: {
  id?: string;
  label: string;
  value: string;
  detail?: React.ReactNode;
  tone?: HealthTone;
  kind?: "value" | "status";
  action?: { label: string; run: () => void; ariaLabel?: string; disabled?: boolean };
}) {
  return (
    <div className="health-table__row" role="row" data-testid="health-row" id={id}>
      <strong className="health-table__name" role="cell">{label}</strong>
      <div className="health-table__detail" role="cell">{detail ?? <span aria-hidden="true">—</span>}</div>
      <div className="health-table__value" role="cell">
        {kind === "status" ? <Status tone={tone}>{value}</Status> : <span data-tone={tone}>{value}</span>}
      </div>
      <div className="health-table__action" role="cell">
        {action ? <button type="button" onClick={action.run} disabled={action.disabled} aria-label={action.ariaLabel}>{action.label}</button> : <span aria-hidden="true">—</span>}
      </div>
    </div>
  );
}

function HealthGroup({ title, summary, action, children }: { title: string; summary: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="health-table-section" aria-labelledby={`health-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`}>
      <header className="health-table-section__heading">
        <Title order={3} id={`health-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`}>{title}</Title>
        <Text size="xs" c="var(--tantalar-color-text-dimmed)">{summary}</Text>
        {action}
      </header>
      <div className="health-table" role="table" aria-label={title}>
        <HealthTableHeader />
        <div role="rowgroup">{children}</div>
      </div>
    </section>
  );
}

const PROBLEMS_ID = "health-problems-heading";

function ProblemsTable({ actions, onNavigate }: { actions: readonly Action[]; onNavigate: Navigate }) {
  const sorted = rankActions(actions);
  const faults = sorted.filter((action) => action.kind !== "incident").length;
  const summary = sorted.length === 0 ? "No current problems."
    : faults === 0 ? "No current problems. Recent incidents are listed for review."
      : `${count(faults, "current problem", "current problems")}, highest impact first.`;
  return (
    <section className="health-table-section health-problems" aria-labelledby={PROBLEMS_ID}>
      <header className="health-table-section__heading">
        <Title order={3} id={PROBLEMS_ID} tabIndex={-1}>Problems</Title>
        <Text size="xs" c="var(--tantalar-color-text-dimmed)">{summary}</Text>
      </header>
      <div className="health-table" role="table" aria-label="Problems">
        <HealthTableHeader />
        <div role="rowgroup">
          {sorted.length === 0 ? (
            <div className="health-table__empty" role="row"><span role="cell">No operator action is required.</span></div>
          ) : sorted.map((action) => {
            // An action that points at this page has its evidence in the tables below.
            const here = action.area === "system" && action.child === "health" && !action.run;
            return (
              <div className="health-table__row" role="row" data-testid="health-problem-row" data-kind={action.kind ?? "fault"} key={`${action.area}:${action.child ?? ""}:${action.title}`}>
                <strong className="health-table__name" role="cell">{action.title}</strong>
                <div className="health-table__detail" role="cell">{action.detail}{action.links ? <ActionLinks links={action.links} /> : null}</div>
                <div className="health-table__value" role="cell">
                  {action.kind === "incident" ? <StatusIndicator tone="neutral">Past</StatusIndicator> : <Status tone={action.tone} />}
                </div>
                <div className="health-table__action" role="cell">
                  {action.links ? null : here ? <span aria-hidden="true">—</span>
                    : action.href ? <a href={action.href}>{action.label}</a>
                      : <button type="button" onClick={action.run ?? (() => onNavigate(action.area, action.child))}>{action.label}</button>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

const STORAGE_ROW_ID = "health-database-storage";

/** Tone of a finished storage check. A check that did not run adds no tone. */
function storageTone(view: StorageCheckView): HealthTone | null {
  if (view.state === "failed") return "unavailable";
  if (view.state !== "done") return null;
  const tones: Record<typeof view.result.status, HealthTone> = { ok: "healthy", warning: "degraded", error: "blocked" };
  return tones[view.result.status];
}

/** The database storage row. The check runs only when the administrator selects Check. */
function DatabaseStorageRow({ view, check }: { view: StorageCheckView; check: () => void }) {
  const tone = storageTone(view) ?? "unavailable";
  const value = view.state === "done" ? STORAGE_STATUS_LABEL[view.result.status]
    : { idle: "Not checked", checking: "Checking", unavailable: "Not available", failed: "Check failed" }[view.state];
  const detail = view.state === "done" ? <><span>{storageSummary(view.result)}</span><StorageIssues issues={view.result.issues} /></>
    : view.state === "failed" ? view.message
      : view.state === "unavailable" ? "This server does not report database storage."
        : view.state === "checking" ? "Checking the database location, access and free space."
          : "Checks the database location, access and free space. It runs only when you select Check.";
  return (
    <HealthRow id={STORAGE_ROW_ID} label="Database storage" value={value} detail={detail} tone={tone} kind="status"
      action={{ label: "Check", ariaLabel: "Check database storage", run: check, disabled: view.state === "checking" }} />
  );
}

/** Technical identity of a plugin, shown on request with a labelled button. */
function ExtensionDetail({ plugin }: { plugin: DiagnosticsReport["plugins"][number] }) {
  const [open, setOpen] = useState(false);
  const regionId = useId();
  const name = humanize(plugin.id);
  return (
    <div className="health-extension-detail">
      <span>{plugin.restarts} restart{plugin.restarts === 1 ? "" : "s"}</span>
      <button type="button" className="health-reveal" aria-expanded={open} aria-controls={regionId}
        aria-label={`${open ? "Hide" : "Show"} technical details for ${name}`} onClick={() => setOpen((value) => !value)}>
        {open ? "Hide technical details" : "Show technical details"}
      </button>
      {open ? (
        <dl className="health-extension-detail__facts" id={regionId}>
          <div><dt>ID</dt><dd><code>{plugin.id}</code></dd></div>
          <div><dt>Version</dt><dd>{plugin.version}</dd></div>
          <div><dt>Provides</dt><dd>{plugin.provides.join(", ") || "No declared capabilities"}</dd></div>
        </dl>
      ) : null}
    </div>
  );
}

function AdvancedDiagnostics({ report }: { report: DiagnosticsReport }) {
  const [open, setOpen] = useState(false);
  const regionId = useId();
  return (
    <section className="health-advanced" aria-labelledby="health-advanced-heading">
      <header className="health-table-section__heading">
        <Title order={3} id="health-advanced-heading">Advanced diagnostics</Title>
        <button type="button" className="health-reveal" aria-expanded={open} aria-controls={regionId} onClick={() => setOpen((value) => !value)}>
          {open ? "Hide advanced diagnostics" : "Show advanced diagnostics"}
        </button>
      </header>
      {open ? (
        <div className="health-table" role="table" aria-label="Advanced diagnostics" id={regionId}>
          <HealthTableHeader />
          <div role="rowgroup">
            <HealthRow label="Tantalar" value={report.versions.tantalar.label} />
            <HealthRow label="Runtime" value={report.versions.node} detail={`${report.versions.platform} · ${report.versions.arch}`} />
            <HealthRow label="Recorded events" value={report.eventCount === null ? "Unavailable" : String(report.eventCount)} tone={report.eventCount === null ? "unavailable" : "healthy"} />
            <HealthRow label="Missing capabilities" value={report.missingCapabilities.length === 0 ? "None" : String(report.missingCapabilities.length)} detail={report.missingCapabilities.join(", ") || undefined} tone={report.missingCapabilities.length === 0 ? "healthy" : "blocked"} />
          </div>
        </div>
      ) : null}
    </section>
  );
}

function focusProblems() {
  const heading = document.getElementById(PROBLEMS_ID);
  heading?.scrollIntoView?.({ block: "start" });
  heading?.focus({ preventScroll: true });
}

export function SystemHealthDashboard({ onNavigate }: { onNavigate: Navigate }) {
  const { query, vpnBlocked, refreshChecks } = useDiagnostics();
  const dismissal = useIncidentDismissals();
  const incidents = useIncidentReview(onNavigate, dismissal);
  const issues = useOpenIssues(query.data);
  const storage = useStorageCheck({ auto: false });
  if (query.isPending) return <LoadingHealth />;
  if (query.isError) return <LoadFailure message={(query.error as Error).message} retry={() => void query.refetch()} />;

  const report = query.data;
  const storageResult = storage.view.state === "done" ? storage.view.result : null;
  const status = issues.status ?? report;
  const reportTone = overallTone(status);
  // An acknowledged failure stays in the count, but it needs no action.
  const failedDownloads = (status.work.queue?.failed ?? 0) > 0 || issues.actions.some((action) => action.child === "downloads");
  const baseTone = storageResult?.status === "error" ? "blocked"
    : storageResult?.status === "warning" && reportTone === "healthy" ? "degraded" : reportTone;
  const recent = incidentView(report, dismissal, incidents.open, ["#health-problems-heading"]);
  const actions = [
    ...requiredActions(status, recent, vpnBlocked).map((action) => action.id === "system-load"
      ? { ...action, run: () => document.getElementById("health-host-load")?.scrollIntoView?.({ block: "center" }) }
      : action),
    ...issues.actions,
  ];
  if (storageResult && storageResult.status !== "ok") {
    actions.push({
      id: "database-storage",
      title: storageResult.status === "error" ? "Database storage needs action" : "Database storage has warnings",
      detail: storageResult.issues[0]?.message ?? storageSummary(storageResult),
      area: "system",
      child: "health",
      label: "Show storage check",
      tone: storageResult.status === "error" ? "blocked" : "degraded",
      run: () => {
        const row = document.getElementById(STORAGE_ROW_ID);
        row?.scrollIntoView?.({ block: "center" });
        row?.querySelector("button")?.focus({ preventScroll: true });
      },
    });
  }
  const summary = summarizeHealth(baseTone, actions, recent.total);
  const volume = report.storage.dataVolume;
  const hostLoad = report.resources.host.load;
  const cpuPercent = hostLoad?.cpuUsagePercent ?? null;
  const fallbackLoad = hostLoad ? hostLoad.load1m : report.resources.host.loadAverage[0] ?? null;
  const cpuLabel = hostLoad ? `${hostLoad.cpuCount} ${hostLoad.cpuCount === 1 ? "CPU" : "CPUs"}` : "";
  const cpuTone: HealthTone = hostLoad?.reasons.includes("cpu_load")
    ? (hostLoad.level === "critical" ? "blocked" : "degraded")
    : cpuPercent === null && fallbackLoad === null
      ? "unavailable"
      : "healthy";
  const cpuValue = cpuPercent !== null
    ? `${Math.round(cpuPercent)}%`
    : fallbackLoad !== null
      ? (hostLoad ? `Load ${fallbackLoad.toFixed(1)}` : fallbackLoad.toFixed(2))
      : "Unavailable";
  const cpuDetail = hostLoad
    ? hostLoad.reasons.includes("cpu_load")
      ? cpuPercent !== null && cpuPercent < 75
        ? hostLoad.loadPerCpu !== null && hostLoad.loadPerCpu >= 1.2
          ? `${cpuLabel} · Heavy task queue`
          : `${cpuLabel} · Recovering`
        : `${cpuLabel} · ${hostLoad.level === "critical" ? "Overloaded" : "Heavy load"}`
      : cpuLabel
    : "1 minute average";
  const memoryTone: HealthTone = hostLoad?.reasons.includes("memory")
    ? (hostLoad.level === "critical" ? "blocked" : "degraded")
    : "healthy";
  const ioWaitTone: HealthTone = hostLoad?.ioWaitPercent === null || hostLoad?.ioWaitPercent === undefined
    ? "unavailable"
    : hostLoad.reasons.includes("io_wait")
      ? (hostLoad.level === "critical" ? "blocked" : "degraded")
      : "healthy";
  const pluginTone = (state: string): HealthTone => ["healthy", "running"].includes(state) ? "healthy" : state === "failed" ? "blocked" : "degraded";
  return (
    <Stack gap="md" className="system-health-console" data-testid="system-health-dashboard">
      {incidents.dialog}
      <div className="health-toolbar" data-testid="health-toolbar">
        <div className="health-toolbar__state">
          <span>Overall</span>
          <Status tone={summary.tone} />
          <small>
            {summary.faults.length > 0 ? summary.reason
              : summary.incidents ? `No current problems · ${summary.reason}`
                : "No operator action required"}
          </small>
        </div>
        <div className="health-toolbar__actions">
          {summary.faults.length > 0 ? <Button variant="default" size="compact-xs" onClick={focusProblems}>View problems</Button>
            : summary.incidents ? <Button variant="default" size="compact-xs" onClick={() => incidents.open(recent.incidents, true)}>Review incidents</Button>
              : null}
          <Button variant="default" size="compact-xs" onClick={() => { refreshChecks(); issues.refetch(); }}>Refresh checks</Button>
        </div>
      </div>

      <IncidentDismissalStatus dismissal={dismissal} />
      <ProblemsTable actions={actions} onNavigate={onNavigate} />

      <div className="health-groups">
        <HealthGroup title="Resources" summary="Current host and Tantalar process snapshot.">
          <HealthRow label="Server uptime" value={formatDuration(report.resources.uptimeSeconds)} detail={`Started ${formatDate(report.resources.startedAt)}`} />
          <HealthRow label="Process memory" value={formatBytes(report.resources.process.rssBytes)} detail={`${formatBytes(report.resources.process.heapUsedBytes)} heap`} />
          <HealthRow label="Host memory" value={formatBytes(report.resources.host.usedMemoryBytes)} detail={`${formatBytes(report.resources.host.freeMemoryBytes)} available of ${formatBytes(report.resources.host.totalMemoryBytes)}`} tone={memoryTone} kind="value" />
          <HealthRow id="health-host-load" label={hostLoad ? "CPU usage" : "Host load"} value={cpuValue} detail={cpuDetail} tone={cpuTone} kind={cpuPercent === null && !hostLoad && fallbackLoad === null ? "status" : "value"} />
          {hostLoad?.ioWaitPercent !== null && hostLoad?.ioWaitPercent !== undefined ? (
            <HealthRow label="Disk wait" value={`${Math.round(hostLoad.ioWaitPercent)}%`} detail="Time spent waiting for busy drives" tone={ioWaitTone} kind="value" />
          ) : null}
          {hostLoad?.reasons.includes("event_loop") && hostLoad.eventLoopLagMs !== null && hostLoad.eventLoopLagMs >= 1_000 ? (
            <HealthRow label="Server responsiveness" value={`${(hostLoad.eventLoopLagMs / 1000).toFixed(1)}s pause`} detail="Tantalar paused while waiting on the server" tone={hostLoad.level === "critical" ? "blocked" : "degraded"} kind="status" />
          ) : null}
        </HealthGroup>

        <HealthGroup title="Storage and libraries" summary="Data-volume capacity and durable catalog counts.">
          <DatabaseStorageRow view={storage.view} check={storage.check} />
          <HealthRow label="Tantalar data volume" value={formatBytes(volume.usedBytes)} detail={volume.unavailableReason ?? `${formatBytes(volume.freeBytes)} free of ${formatBytes(volume.totalBytes)}`} tone={volume.usedBytes === null ? "unavailable" : "healthy"} kind={volume.usedBytes === null ? "status" : "value"} />
          <HealthRow label="Configured libraries" value={report.libraries.configured === null ? "Unavailable" : String(report.libraries.configured)} detail={report.libraries.byKind ? `${report.libraries.byKind.movie} movie · ${report.libraries.byKind.series} series · ${report.libraries.byKind.mixed} mixed` : report.libraries.unavailableReason ?? undefined} tone={report.libraries.configured === null ? "unavailable" : report.libraries.configured === 0 ? "degraded" : "healthy"} kind={report.libraries.configured === null ? "status" : "value"} action={{ label: "Manage", run: () => onNavigate("media") }} />
          <HealthRow label="Catalog" value={report.libraries.catalog ? count(report.libraries.catalog.items, "title", "titles") : "Unavailable"} detail={report.libraries.catalog ? count(report.libraries.catalog.files, "file", "files") : report.libraries.unavailableReason ?? undefined} tone={report.libraries.catalog ? "healthy" : "unavailable"} kind={report.libraries.catalog ? "value" : "status"} />
          <HealthRow label="Known media size" value="Unavailable" detail={report.storage.catalogKnownBytesReason} tone="unavailable" kind="status" />
          <HealthRow label="Last library scan" value={formatDate(report.libraries.lastScanAt)} tone={report.libraries.lastScanAt ? "healthy" : "degraded"} />
        </HealthGroup>

        <HealthGroup title="Media pipeline" summary="Playback dependencies and durable playback evidence.">
          <HealthRow label="FFmpeg transcoding" value={report.transcoder.ffmpegAvailable ? "Available" : "Check failed"} detail={report.transcoder.ffmpegAvailable ? "Transcoding can be started when required." : ffmpegAdvice(report.transcoder.ffmpegStatus)} tone={report.transcoder.ffmpegAvailable ? "healthy" : "blocked"} kind="status" action={{ label: "Manage", run: () => onNavigate("playback") }} />
          <HealthRow label="Playback starts" value={report.work.playbackStarts === null ? "Unavailable" : String(report.work.playbackStarts)} detail="Durable lifetime count" tone={report.work.playbackStarts === null ? "unavailable" : "healthy"} kind={report.work.playbackStarts === null ? "status" : "value"} />
          <HealthRow label="Active streams" value={report.work.activeStreams === null ? "Unavailable" : String(report.work.activeStreams)} detail={report.work.activeStreamsReason ?? "Current serving sessions"} tone={report.work.activeStreams === null ? "unavailable" : "healthy"} kind={report.work.activeStreams === null ? "status" : "value"} action={{ label: "Manage", run: () => onNavigate("playback") }} />
          <HealthRow label="Active transcodes" value={report.work.activeTranscodes === null ? "Unavailable" : String(report.work.activeTranscodes)} detail={report.work.activeTranscodesReason ?? "Current FFmpeg workers"} tone={report.work.activeTranscodes === null ? "unavailable" : "healthy"} kind={report.work.activeTranscodes === null ? "status" : "value"} action={{ label: "Manage", run: () => onNavigate("playback") }} />
        </HealthGroup>

        <HealthGroup title="Acquisition and network" summary="Queue state and mounted search, download and protection capabilities.">
          <HealthRow label="Download queue" value={report.work.queue ? `${report.work.queue.downloading} active` : "Unavailable"} detail={report.work.queue ? `${report.work.queue.queued} queued · ${report.work.queue.paused} paused · ${report.work.queue.failed} failed` : report.work.queueUnavailableReason ?? undefined} tone={!report.work.queue ? "unavailable" : failedDownloads ? "degraded" : "healthy"} kind={report.work.queue ? "value" : "status"} action={{ label: "Open queue", run: () => onNavigate("acquisition", "downloads") }} />
          <HealthRow label="Indexers" value={report.capabilities.indexerMounted ? "Mounted" : "Not mounted"} tone={report.capabilities.indexerMounted ? "healthy" : "blocked"} kind="status" action={{ label: "Configure", run: () => onNavigate("acquisition", "indexers") }} />
          {(["torrent", "usenet"] as const).map(client => {
            const mounted = client === "torrent" ? report.capabilities.torrentEngineMounted : report.capabilities.usenetEngineMounted;
            const blocked = vpnBlocked[client];
            return <HealthRow key={client} label={client === "torrent" ? "Native torrent" : "Native Usenet"}
              value={blocked ? "Waiting for VPN" : mounted ? "Mounted" : "Not mounted"}
              detail={blocked ? "The downloader needs the VPN to start." : mounted ? "Check the downloader settings for connection details." : "Check the downloader settings and plugin status."}
              tone={mounted ? "healthy" : "blocked"} kind="status"
              action={{ label: blocked ? "Open VPN" : "Configure", run: () => onNavigate("acquisition", blocked ? "vpn" : client) }} />;
          })}
          {vpnBlocked.usenet || vpnBlocked.torrent
            ? <HealthRow label="VPN binding" value="Blocked" detail="The VPN manager is running, but the tunnel is down." tone="blocked" kind="status" action={{ label: "Review", run: () => onNavigate("acquisition", "vpn") }} />
            : <HealthRow label="VPN binding" value={report.capabilities.vpnMounted ? "Mounted" : "Not mounted"} detail="This reports capability presence, not tunnel enforcement." tone={report.capabilities.vpnMounted ? "healthy" : "blocked"} kind="status" action={{ label: "Review", run: () => onNavigate("acquisition", "vpn") }} />}
        </HealthGroup>

        <HealthGroup title="Plugins" summary="Human names first; technical identities remain available on demand.">
          {report.plugins.length === 0 ? <HealthRow label="Mounted plugins" value="None" tone="blocked" kind="status" action={{ label: "Plugins", run: () => onNavigate("extensions") }} /> : report.plugins.map((plugin) => (
            <HealthRow
              key={plugin.id}
              label={humanize(plugin.id)}
              value={humanize(plugin.state)}
              tone={pluginTone(plugin.state)}
              kind="status"
              action={{ label: "Manage", run: () => onNavigate("extensions") }}
              detail={<ExtensionDetail plugin={plugin} />}
            />
          ))}
        </HealthGroup>

        <HealthGroup title="Recent incidents" summary={recent.total > recent.incidents.length ? `The newest ${recent.incidents.length} of ${recent.total} incidents from the past seven days.` : "Incidents from the past seven days that you have not dismissed."}
          action={recent.total > 1 && <DismissAllIncidents incidents={recent.incidents} total={recent.total} dismissal={dismissal} className="health-section-action" focusTo={["#health-recent-incidents"]} />}>
          {report.incidentsUnavailableReason ? <HealthRow label="Incident history" value="Unavailable" detail={report.incidentsUnavailableReason} tone="unavailable" kind="status" /> : recent.incidents.length === 0 ? <HealthRow label="Incident history" value="Clear" detail="No incidents need review." kind="status" /> : (
            <IncidentRows incidents={recent.incidents} dismissal={dismissal} onView={(incident) => incidents.open([incident])} />
          )}
        </HealthGroup>
      </div>

      <AdvancedDiagnostics report={report} />
      <SupportBundle />
    </Stack>
  );
}
