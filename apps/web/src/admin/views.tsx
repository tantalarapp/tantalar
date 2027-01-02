import { ffmpegAdvice } from "../ffmpeg-status";
import { codecColumn, codecFilter, releaseCodec } from "../components/CodecTag";
import { RemuxTag, remuxFilter } from "../components/RemuxTag";
import { QualityTag } from "../components/QualityTag";
import { VersionBadge } from "../components/VersionBadge";
/**
 * Admin views: queue, wanted, history, plugins,
 * users, settings/theme editor and system health. Every view implements the
 * full state set: loading, empty, error+retry, permission-denied and
 * degraded-service handling. All styling reads `--tantalar-*` tokens.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useDebouncedValue, useMediaQuery } from "@mantine/hooks";
import type { CellContext, ColumnDef } from "@tanstack/react-table";
import {
  ActionIcon,
  Alert,
  Box,
  Button,
  Checkbox,
  CopyButton,
  Group,
  Menu,
  Modal,
  NativeSelect,
  Stack,
  Switch,
  Tabs,
  Text,
  TextInput,
  Title,
  Tooltip,
  VisuallyHidden,
} from "@mantine/core";
import { IconChevronDown, IconPauseFill, IconPlayFill } from "symbols-react";
import { api, type ApiError, type DownloadJob, type ClientDevice, type ClientListenerStatus, type ClientProtocol, type ClientRemoteStatus, type TrajectoryEvent, type WantedLedgerItem } from "../api";
import { formatDateTime, formatShortDate } from "../date";
import { ACTIVITY_CATEGORIES, type ActivityCategory, type ActivityEntry } from "@tantalar/contracts";
import { ActivityTimeline } from "./ActivityTimeline";
import { readAllActivity, useActivityLog, type ActivityLog } from "./use-activity-log";
import { DenseGrid, initialExplorerQuery, type GridLayout } from "./DenseGrid";
import { MediaArtwork } from "../components/MovieMetadata";
import { stateLabel } from "../state-label";
import { DownloadProgress, activityStatus, downloadRate } from "./DownloadProgress";
import { useTheme } from "../theme/engine";
import { DEFAULT_TOKENS, TOKEN_PREFIX, TOKEN_LABELS, resolveThemeTokens, sanitizeTokenOverrides, validateThemeDraftContrast } from "../theme/tokens";
import { assembleChains, reconstructDecision, type DecisionNarrative } from "../activity/trajectory";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Disclosure } from "../components/Disclosure";
import { SidePane } from "../components/SidePane";
import { StatusIndicator } from "../components/StatusIndicator";
import "./audit.css";
import "./client-apps.css";
import "../shell/settings-panels.css";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { UsersView } from "./PeoplePage";
import { RecordBar } from "../components/RecordBar";
import { bulkSummary, nameRows, plural, runBulk } from "./bulk-actions";
import { autoSearchMiss, deleteAndSearchAgain, removalMessage, replaceScope, type ReplaceSearchTarget } from "./queue-replace";
import { QUEUE_SORT, QueueOrderContext, QueuePlaceCell, queueValue, useQueueOrder } from "./QueueOrder";
import "./queue-actions.css";

// ---- Shared state wrappers -------------------------------------------------

function LoadState() {
  return (
    <div aria-busy="true" role="status" style={{ padding: "var(--tantalar-space-unit)" }}>
      Loading…
    </div>
  );
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Alert
      role="alert"
      color="red"
      title="Something went wrong"
      style={{ background: "var(--tantalar-color-surface)", borderColor: "var(--tantalar-color-danger)" }}
    >
      <Group>
        <Text size="sm" c="var(--tantalar-color-text-dimmed)">{message}</Text>
        <Button variant="light" onClick={onRetry}>Retry</Button>
      </Group>
    </Alert>
  );
}

function PermissionState() {
  return (
    <Alert role="alert" title="Admin access required" color="yellow">
      <Text size="sm">This view needs an administrator account.</Text>
    </Alert>
  );
}

function useAdminQuery<T>(key: readonly unknown[], fn: () => Promise<T>) {
  return useQuery({ queryKey: key, queryFn: fn, retry: false });
}

// ---- Queue view (durable jobs + full actions) -------------------------------

function DownloadTitle({ item }: { item: DownloadJob | WantedLedgerItem }) {
  const { media } = item;
  const facts = media ? [media.year, stateLabel(media.kind), media.episode] : "kind" in item ? [stateLabel(item.kind)] : [];
  const remux = "jobId" in item && item.bluRayRemux === true;
  return <div className="tantalar-download-title">
    <Text size="sm" fw={600}>{media?.title ?? item.title}</Text>
    <VersionBadge {...item} />
    {media?.quality && <QualityTag value={media.quality} />}
    {facts.length > 0 || remux ? <Text size="xs" c="dimmed">{facts.filter(Boolean).join(" · ")}{remux ? <> <RemuxTag value /></> : null}</Text> : null}
  </div>;
}

type QueueBulkAction = "pause" | "resume" | "retry" | "remove";
const downloadName = (item: DownloadJob | WantedLedgerItem) => item.media?.title ?? item.title;
const canPauseDownload = (job: DownloadJob) => job.state === "downloading" || (job.state === "queued" && Boolean(job.spaceWait));
const canRemoveDownload = (job: DownloadJob) => !job.removed && (job.state !== "completed" || Boolean(job.notImported));
/** The bulk actions mirror the row buttons: a row offers an action only when its own button would. */
const QUEUE_ACTIONS: ReadonlyArray<{ action: QueueBulkAction; label: string; past: string; applies: (job: DownloadJob) => boolean }> = [
  { action: "retry", label: "Retry", past: "Retried", applies: job => job.state === "failed" && !job.removeOnly && !job.removed },
  { action: "resume", label: "Resume", past: "Resumed", applies: job => job.state === "paused" },
  { action: "pause", label: "Pause", past: "Paused", applies: canPauseDownload },
  { action: "remove", label: "Remove", past: "Removed", applies: canRemoveDownload },
];
const queueSelectable = (job: DownloadJob) => !job.removed && !job.importProgress && QUEUE_ACTIONS.some(({ applies }) => applies(job));
const canToggleDownload = (job: DownloadJob) => queueSelectable(job) && (canPauseDownload(job) || job.state === "paused");

/** "Retry" when every selected row takes the action, "Retry 2 of 3" when only some do. */
function BulkButton({ label, count, total, busy, disabled, danger, onClick }: {
  label: string; count: number; total: number; busy: boolean; disabled: boolean; danger?: boolean; onClick: () => void;
}) {
  if (!count) return null;
  return <Button size="compact-sm" variant={danger ? "light" : "default"} color={danger ? "red" : undefined} loading={busy} disabled={disabled} onClick={onClick}>
    {count === total ? label : `${label} ${count} of ${total}`}
  </Button>;
}

/** The search scope in words: the title, plus its episode or named version. */
function replaceScopeLabel(job: DownloadJob, target: ReplaceSearchTarget): string {
  const name = downloadName(job);
  if (target.kind === "series") return `${name} ${target.episodeKey}`;
  return job.versionName && job.versionId !== "default" ? `${name} (${job.versionName})` : name;
}

/**
 * Advice only: PAR2 can still repair the download, so this is neutral text and not a failure.
 * The Progress column shows the real count after the transfer misses an article.
 */
function availabilityNote({ availability, articles }: Pick<DownloadJob, "availability" | "articles">): string | undefined {
  if (!availability?.missing || articles) return undefined;
  return `${availability.missing} of ${availability.sampled} sampled articles ${availability.missing === 1 ? "is" : "are"} missing. PAR2 may still repair the download.`;
}

function DownloadFailure({ reason, spaceWait }: { reason: string | null; spaceWait?: string | undefined }) {
  if (reason) return <Text size="xs" c="var(--tantalar-color-danger)" className="tantalar-download-failure">{reason}</Text>;
  // A space wait is not a failure: neutral text, and the job continues by itself.
  return spaceWait ? <Text size="xs" c="dimmed" className="tantalar-download-failure">{spaceWait}</Text> : null;
}

/** The row callbacks. They change on every render; the cell component that reads them does not. */
const QueueRowActionsContext = createContext<{
  act: (job: DownloadJob, action: "pause" | "resume" | "retry" | "remove") => void;
  openReplace: (job: DownloadJob) => void;
  onSearchReleases: ((target: NonNullable<DownloadJob["search"]>) => void) | undefined;
  narrow: boolean;
} | null>(null);

function QueueToggle({ job }: { job: DownloadJob }) {
  const { act, narrow } = useContext(QueueRowActionsContext)!;
  const running = canPauseDownload(job);
  const name = downloadName(job);
  return (
    <Tooltip label={running ? "Pause" : "Resume"} openDelay={400} withinPortal>
      <ActionIcon
        variant="default"
        size={narrow ? 40 : 36}
        radius="md"
        className="tantalar-queue-toggle"
        data-state={running ? "running" : "paused"}
        data-testid={`${running ? "pause" : "resume"}-${job.jobId}`}
        aria-label={`${running ? "Pause" : "Resume"} ${name}`}
        onClick={() => act(job, running ? "pause" : "resume")}
      >
        <IconPauseFill aria-hidden="true" fill="currentColor" className="tantalar-queue-toggle__pause" />
        <IconPlayFill aria-hidden="true" fill="currentColor" className="tantalar-queue-toggle__play" />
      </ActionIcon>
    </Tooltip>
  );
}

function QueueActionsCell({ row }: CellContext<DownloadJob, unknown>) {
  const { act, openReplace, onSearchReleases, narrow } = useContext(QueueRowActionsContext)!;
  const j = row.original;
  // History keeps the last transfer state. Only actionable rows get controls.
  if (!queueSelectable(j)) return null;
  const scope = replaceScope(j);
  const name = downloadName(j);
  return (
    <Group key={j.jobId} gap={narrow ? "xs" : 4} wrap={narrow ? "wrap" : "nowrap"} className="tantalar-queue-actions" data-has-search={onSearchReleases ? "true" : "false"}>
      {j.search && onSearchReleases ? (
        <Button size="compact-xs" variant="default" className="tantalar-queue-search" data-testid={`search-${j.jobId}`} onClick={() => onSearchReleases(j.search!)}>
          Search
        </Button>
      ) : null}
      {canRemoveDownload(j) ? (
        <Button.Group className="tantalar-queue-remove">
          <Button size="compact-xs" variant="light" color="red" className="tantalar-queue-remove__main" data-testid={`remove-${j.jobId}`} onClick={() => act(j, "remove")}>
            Remove
          </Button>
          <Menu position="bottom-end" shadow="md" width={252} withinPortal>
            <Menu.Target>
              <Button size="compact-xs" variant="light" color="red" className="tantalar-queue-remove__more"
                data-testid={`remove-menu-${j.jobId}`} aria-label={`More remove options for ${name}`}>
                <IconChevronDown aria-hidden="true" fill="currentColor" width={10} height={10} />
              </Button>
            </Menu.Target>
            <Menu.Dropdown aria-label={`Remove options for ${name}`}>
              <Menu.Item data-testid={`remove-option-${j.jobId}`} onClick={() => act(j, "remove")}>Remove…</Menu.Item>
              <Menu.Item color="red" data-testid={`replace-${j.jobId}`} disabled={!("target" in scope)}
                onClick={() => openReplace(j)}>
                <span className="tantalar-queue-remove__label">Delete and search again…</span>
                {"reason" in scope ? <Text size="xs" c="dimmed" component="span" className="tantalar-queue-remove__reason">{scope.reason}</Text> : null}
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Button.Group>
      ) : null}
      {j.state === "failed" && !j.removeOnly && !j.removed ? (
        <Button size="compact-xs" variant="default" className="tantalar-queue-retry" data-testid={`retry-${j.jobId}`} onClick={() => act(j, "retry")}>
          Retry
        </Button>
      ) : null}
    </Group>
  );
}

const NO_JOBS: readonly DownloadJob[] = [];

const historySort = { id: "updatedAt", desc: true };

export function QueueView({ adminId, history = false, downloadId, onDownloadClose, show, onSearchReleases }: {
  adminId: string | null;
  history?: boolean;
  /** Show only this download, also when it is in the history. */
  downloadId?: string;
  onDownloadClose?: () => void;
  /** Release to find: it fills the search, and a new revision applies it again. */
  show?: { title: string; revision: number } | null;
  /** Opens release search for the row's managed title and version. It never grabs a release. */
  onSearchReleases?: (target: NonNullable<DownloadJob["search"]>) => void;
}) {
  const qc = useQueryClient();
  const narrow = useMediaQuery("(max-width: 35em)");
  const [queueQuery, setQueueQuery] = useState(history ? { ...initialExplorerQuery, sort: historySort.id, desc: true } : initialExplorerQuery);
  const queueRef = useRef<HTMLDivElement>(null);
  const samples = useRef(new Map<string, { job: DownloadJob; rate: number | null; observedAt: number }>());
  const [note, setNote, noteSeverity, noteRevision] = useActionFeedback();
  const [removeTarget, setRemoveTarget] = useState<DownloadJob | null>(null);
  const [removing, setRemoving] = useState(false);
  // Off each time the dialog opens: blocking is a deliberate choice for one release.
  const [blockRelease, setBlockRelease] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState<QueueBulkAction | null>(null);
  // The rows to remove are fixed when the confirmation opens. A refetch, a new job or a page change cannot add to them.
  const [removeBatch, setRemoveBatch] = useState<readonly DownloadJob[] | null>(null);
  // "Delete and search again": the job and its exact search are fixed when the confirmation opens.
  const [replaceTarget, setReplaceTarget] = useState<{ job: DownloadJob; target: ReplaceSearchTarget } | null>(null);
  const [replacing, setReplacing] = useState(false);
  // A second click before React re-renders must not start a second removal and search.
  const replaceRunning = useRef(false);
  const q = useQuery({ queryKey: ["admin", "queue", history, queueQuery, downloadId], queryFn: async () => {
    const response = await (downloadId ? api.queue(true, queueQuery, downloadId) : api.queue(history, queueQuery, undefined, history ? "history" : "live"));
    const next = new Map(response.jobs.map(job => {
      const previous = samples.current.get(job.jobId);
      const unchanged = previous?.job.updatedAt === job.updatedAt;
      const rate = unchanged && Date.now() - previous.observedAt <= 10_000 ? previous.rate : downloadRate(previous?.job, job);
      return [job.jobId, { job, rate, observedAt: unchanged ? previous.observedAt : Date.now() }];
    }));
    const rates = Object.fromEntries([...next].map(([id, sample]) => [id, sample.rate]));
    samples.current = next;
    return { ...response, rates };
  }, retry: false, refetchInterval: 2_000, placeholderData: previous => previous });
  useEffect(() => {
    if (!show) return;
    const field = queueRef.current?.querySelector<HTMLInputElement>(".tantalar-explorer__search input");
    field?.scrollIntoView?.({ block: "center" });
    field?.focus({ preventScroll: true });
  }, [show, q.isPending]);

  const act = async (
    job: DownloadJob,
    action: "pause" | "resume" | "retry" | "remove",
  ) => {
    setNote(null);
    if (action === "remove") {
      setBlockRelease(false);
      setRemoveTarget(job);
      return;
    }
    try {
      await api.queueAction(job.jobId, action);
    } catch (err) {
      setNote((err as Error).message, "error");
    }
    void qc.invalidateQueries({ queryKey: ["admin", "queue"] });
  };

  const remove = async (deleteDataFiles: boolean) => {
    if (!removeTarget) return;
    setRemoving(true);
    setNote(null);
    try {
      const blocks = blockRelease && removeTarget.releaseBlockable === true;
      // A block names the state the user saw, so the server skips a job that changed since.
      const res = await api.queueAction(removeTarget.jobId, "remove", { deleteDataFiles, ...(blocks ? { blockRelease: true, expectedState: removeTarget.state } : {}) });
      setNote(removalMessage(res, blocks, deleteDataFiles), blocks && res.releaseBlocked === false ? "warning" : undefined);
      setRemoveTarget(null);
      void qc.invalidateQueries({ queryKey: ["admin", "queue"] });
    } catch (err) {
      if ((err as ApiError).status === 409) {
        setRemoveTarget(null);
        void qc.invalidateQueries({ queryKey: ["admin", "queue"] });
      }
      setNote((err as Error).message, "error");
    } finally {
      setRemoving(false);
    }
  };

  const openReplace = (job: DownloadJob) => {
    const scope = replaceScope(job);
    if (!("target" in scope)) return;
    setNote(null);
    setReplaceTarget({ job, target: scope.target });
  };

  const replace = async () => {
    if (!replaceTarget || replaceRunning.current) return;
    replaceRunning.current = true;
    setReplacing(true);
    setNote(null);
    try {
      const outcome = await deleteAndSearchAgain(replaceTarget.job, replaceTarget.target);
      setNote(outcome.message, outcome.severity);
    } finally {
      setReplaceTarget(null);
      setReplacing(false);
      replaceRunning.current = false;
      void Promise.all([
        qc.invalidateQueries({ queryKey: ["admin", "queue"] }),
        qc.invalidateQueries({ queryKey: ["admin", "wanted"] }),
        qc.invalidateQueries({ queryKey: ["admin", "media", "managed"] }),
      ]);
    }
  };

  const jobs = q.data?.jobs ?? NO_JOBS;
  const queueReversed = queueQuery.sort === QUEUE_SORT && queueQuery.desc;
  const queueOrder = useQueueOrder({
    jobs,
    loading: q.isPlaceholderData,
    reversed: queueReversed,
    root: queueRef,
    send: api.moveQueued,
    refresh: () => qc.invalidateQueries({ queryKey: ["admin", "queue"] }),
    report: error => setNote(error, "error"),
  });

  if (q.isPending) return <LoadState />;
  if (q.isError) return <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />;

  const selectedJobs = jobs.filter(job => selected.has(job.jobId) && queueSelectable(job));
  const runQueueBulk = async (action: QueueBulkAction, targets: readonly DownloadJob[]) => {
    const spec = QUEUE_ACTIONS.find(item => item.action === action)!;
    if (!targets.length) return;
    setBulkBusy(action);
    setNote(null);
    // Each action names the state the user saw, so the server skips a job that changed since.
    const result = await runBulk(targets, job => api.queueAction(job.jobId, action, {
      expectedState: job.state, ...(action === "remove" ? { deleteDataFiles: false } : {}),
    }));
    const { message, severity } = bulkSummary(spec.past, "download", result, downloadName, action === "remove" && result.done.length ? "Downloaded files were kept." : "");
    setNote(message, severity);
    // Rows that worked leave the selection. Rows that failed stay selected for another try.
    setSelected(new Set(result.failed.map(({ item }) => item.jobId)));
    setRemoveBatch(null);
    setBulkBusy(null);
    void qc.invalidateQueries({ queryKey: ["admin", "queue"] });
  };
  const columns: ReadonlyArray<ColumnDef<DownloadJob, unknown>> = [
    // With the selection and leading pause columns the defaults sum to 1235 px with comfortable spacing, inside the 1236 px table width
    // at 1540 px with the sidebar open, so all row actions fit on one line. Widths keep each header and the "Downloading" badge whole.
    history
      ? { id: "updatedAt", header: "Activity", size: 100, accessorKey: "updatedAt", sortDescFirst: true,
          meta: { compact: true, compactLabel: "Activity", dataType: "time", sortNames: { asc: "Oldest first", desc: "Newest first" } },
          cell: ({ row }) => {
            const date = new Date(row.original.updatedAt);
            return Number.isFinite(date.getTime()) ? <Text component="time" dateTime={row.original.updatedAt} size="xs">
              {formatShortDate(date)}<br />{date.toLocaleTimeString()}
            </Text> : null;
          } }
      : { id: QUEUE_SORT, size: 82, header: "Queue", accessorFn: queueValue, cell: QueuePlaceCell, meta: { compact: true, compactLabel: "Queue", sortLabel: "Queue order", sortNames: { asc: "First to start", desc: "Last to start" } } },
    { id: "title", header: "Title", size: history ? 154 : 172, meta: { lead: true }, accessorFn: r => r.media?.title ?? r.title, cell: ({ row }) => <DownloadTitle item={row.original} /> },
    { ...codecColumn<DownloadJob>(releaseCodec), size: 72 },
    // An active stage replaces "Downloading" in the label only; state and row actions stay the provider's.
    { id: "state", size: 103, header: "Status", accessorFn: r => r.spaceWait ? "waiting" : activityStatus(r) ?? r.status ?? r.state, meta: { compact: true }, cell: ({ row }) => stateLabel(row.original.spaceWait ? "waiting" : activityStatus(row.original) ?? row.original.status ?? row.original.state) },
    { id: "source", header: "Engine", size: 68, accessorFn: r => r.source, cell: ({ row }) => stateLabel(row.original.source), meta: { secondary: true } },
    { id: "progressPercent", header: "Progress", size: 110, accessorKey: "progressPercent", meta: { dataType: "number", compact: true }, cell: ({ row }) => <DownloadProgress job={row.original} bytesPerSecond={q.data.rates[row.original.jobId] ?? null} /> },
    { id: "release", header: "Release", size: 74, accessorFn: r => r.media && r.media.title !== r.title ? r.title : "", meta: { secondary: true } },
    { id: "retryCount", size: 70, header: "Retries", accessorKey: "retryCount", meta: { dataType: "number", secondary: true } },
    {
      id: "failure",
      header: "Detail",
      meta: { compact: true },
      accessorFn: (r) => r.failureReason ?? r.spaceWait ?? r.notImported ?? availabilityNote(r) ?? "",
      size: 86,
      cell: ({ row }) => <DownloadFailure reason={row.original.failureReason} spaceWait={row.original.spaceWait ?? row.original.notImported ?? availabilityNote(row.original)} />,
    },
    {
      id: "handoff", size: 70,
      header: "Import",
      meta: { secondary: true },
      accessorFn: (r) => r.importHandoffPath ?? "",
      cell: ({ row }) =>
        row.original.importHandoffPath ? (
          <Text size="xs">Imported</Text>
        ) : null,
    },
    {
      id: "actions",
      header: "Actions",
      // Fits the fixed Search, Remove split button, and Retry slots on one line.
      // Touch layouts keep a wider gap between targets.
      size: (onSearchReleases ? 232 : 168) + (narrow ? 12 : 0),
      enableSorting: false,
      cell: QueueActionsCell,
    },
  ];

  return (
    <Stack gap="sm">
      {downloadId ? <RecordBar title={jobs[0] ? downloadName(jobs[0]) : "Download"} detail={jobs[0]?.importHandoffPath ? "Imported" : undefined} allLabel="Show all downloads" onShowAll={onDownloadClose} /> : null}
      <ActionNotice message={note} title="Downloads" severity={noteSeverity} revision={noteRevision} />
      <Modal
        opened={removeTarget !== null}
        onClose={() => setRemoveTarget(null)}
        title="Remove download"
        centered
      >
        <Stack gap="md">
          <Text size="sm" style={{ overflowWrap: "anywhere" }}>Remove “{removeTarget?.title}” from the queue?</Text>
          {removeTarget?.releaseBlockable ? (
            <Checkbox
              data-testid="remove-block-release"
              checked={blockRelease}
              disabled={removing}
              onChange={event => setBlockRelease(event.currentTarget.checked)}
              label="Block this release"
              description={`Searches skip this download link for ${downloadName(removeTarget)} until you allow it again in its release search. Other releases stay available.`}
            />
          ) : null}
          <Group justify="flex-end">
            <Button variant="default" data-autofocus disabled={removing} onClick={() => setRemoveTarget(null)}>Cancel</Button>
            <Button variant="default" loading={removing} onClick={() => void remove(false)}>Keep downloaded files</Button>
            {!removeTarget?.removeOnly ? (
              <Button color="red.9" className="tantalar-confirm__danger" loading={removing} onClick={() => void remove(true)}>Delete downloaded files</Button>
            ) : null}
          </Group>
        </Stack>
      </Modal>
      <ConfirmDialog
        opened={replaceTarget !== null}
        title="Delete and search again"
        confirmLabel="Delete and search again"
        busy={replacing}
        onConfirm={() => void replace()}
        onCancel={() => setReplaceTarget(null)}
      >
        {replaceTarget ? (
          <Stack gap="xs" data-testid="replace-confirm">
            <Text size="sm" style={{ overflowWrap: "anywhere" }}>Replace “{replaceTarget.job.title}” for {downloadName(replaceTarget.job)}?</Text>
            <ul className="tantalar-queue-replace__effects">
              <li>Deletes the downloaded files of this release.</li>
              <li>Blocks this release for {downloadName(replaceTarget.job)}. Later searches skip it until you allow it again in the release search.</li>
              <li>Searches again for {replaceScopeLabel(replaceTarget.job, replaceTarget.target)} only, with the current quality and indexer rules.</li>
              <li>Deletion still applies if no other release qualifies or the title is no longer wanted.</li>
            </ul>
          </Stack>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        opened={removeBatch !== null}
        title={`Remove ${plural(removeBatch?.length ?? 0, "download")}`}
        confirmLabel="Remove and keep files"
        busy={bulkBusy === "remove"}
        onConfirm={() => removeBatch && void runQueueBulk("remove", removeBatch)}
        onCancel={() => setRemoveBatch(null)}
      >
        <Stack gap="xs">
          <Text size="sm" style={{ overflowWrap: "anywhere" }}>Remove {nameRows((removeBatch ?? []).map(job => `“${downloadName(job)}”`))} from the queue?</Text>
          <Text size="sm" c="dimmed">Downloaded files stay on disk. To delete files, remove one download at a time.</Text>
        </Stack>
      </ConfirmDialog>
      <QueueRowActionsContext.Provider value={{ act: (job, action) => void act(job, action), openReplace, onSearchReleases, narrow: Boolean(narrow) }}>
      <QueueOrderContext.Provider value={{ reversed: queueReversed, pending: queueOrder.pending, refused: queueOrder.refused, move: queueOrder.move }}>
      <VisuallyHidden role="status">{queueOrder.announcement}</VisuallyHidden>
      <div ref={queueRef} tabIndex={-1} className="tantalar-queue">
      <DenseGrid
        key={show?.revision ?? 0}
        initialQuery={show ? { ...initialExplorerQuery, search: show.title } : undefined}
        testId={history ? "download-history-grid" : "queue-grid"}
        rowKey={job => job.jobId}
        defaultView={narrow ? "list" : "details"}
        ariaLabel={history ? "Download history" : "Downloads"}
        selection={{
          rowId: job => job.jobId,
          selected,
          onChange: setSelected,
          canSelect: queueSelectable,
          rowLabel: downloadName,
          busy: bulkBusy !== null || removeBatch !== null,
          actions: QUEUE_ACTIONS.map(({ action, label, applies }) => <BulkButton key={action} label={label}
            count={selectedJobs.filter(applies).length} total={selectedJobs.length}
            busy={bulkBusy === action} disabled={bulkBusy !== null} danger={action === "remove"}
            onClick={() => action === "remove" ? setRemoveBatch(selectedJobs.filter(applies)) : void runQueueBulk(action, selectedJobs.filter(applies))} />),
        }}
        rowLeading={{
          label: "Pause or resume",
          canRender: canToggleDownload,
          render: job => <QueueToggle key={job.jobId} job={job} />,
        }}
        artwork={job => <MediaArtwork src={job.media?.artworkUrl} title={job.media?.title ?? job.title} />}
        defaultSort={history ? historySort : undefined}
        onQueryChange={setQueueQuery}
        total={q.data.total ?? jobs.length}
        filters={[...["state", "source"].map(id => ({ id, label: id === "state" ? "Status" : "Sources", options: (q.data.facets?.[id] ?? [...new Set(jobs.map(job => id === "state" ? (job.spaceWait ? "waiting" : activityStatus(job) ?? job.status ?? job.state) : job.source))]).sort().map(value => ({ value, label: stateLabel(value) })) })), ...codecFilter(q.data.facets?.videoCodec), ...remuxFilter(q.data.facets?.bluRayRemux)]}
        columns={columns}
        data={jobs}
        emptyMessage={downloadId ? "This download is no longer on record." : history ? "No download history yet." : "The download queue is empty."}
      />
      </div>
      </QueueOrderContext.Provider>
      </QueueRowActionsContext.Provider>
    </Stack>
  );
}

// ---- Wanted view ------------------------------------------------------------

type WantedBulkAction = "search" | "resume" | "retry" | "remove";
const WANTED_ACTIONS: ReadonlyArray<{ action: WantedBulkAction; label: string; past: string }> = [
  { action: "search", label: "Auto search", past: "Searched" },
  { action: "retry", label: "Retry", past: "Retried" },
  { action: "resume", label: "Resume", past: "Resumed" },
  { action: "remove", label: "Remove", past: "Removed" },
];
const wantedRowId = (item: WantedLedgerItem) => JSON.stringify([item.itemKey, item.versionId ?? null, item.episodeKey ?? null]);
const wantedSelectable = (item: WantedLedgerItem) => Boolean(item.recovery && (item.recovery.action === "search" || item.recovery.jobId));
export function WantedView({
  adminId,
  onSearchReleases,
}: {
  adminId: string | null;
  onSearchReleases?: (item: WantedLedgerItem) => void;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote, noteSeverity, noteRevision] = useActionFeedback();
  const narrow = useMediaQuery("(max-width: 35em)");
  const [query, setQuery] = useState(initialExplorerQuery);
  const [removeTarget, setRemoveTarget] = useState<WantedLedgerItem | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState<WantedBulkAction | null>(null);
  // Fixed when the confirmation opens, as in Queue.
  const [removeBatch, setRemoveBatch] = useState<readonly WantedLedgerItem[] | null>(null);
  const q = useQuery({ queryKey: ["admin", "wanted", query], queryFn: () => api.wanted(query),
    retry: false, placeholderData: previous => previous });

  const recover = async (item: WantedLedgerItem) => {
    const recovery = item.recovery;
    if (!recovery) return;
    if (recovery.action === "search") {
      onSearchReleases?.(item);
      return;
    }
    if (!recovery.jobId) return;
    setBusy(JSON.stringify([item.itemKey, item.versionId]));
    setNote(null);
    try {
      await api.queueAction(recovery.jobId, recovery.action, recovery.action === "remove" ? { deleteDataFiles: false } : {});
      setRemoveTarget(null);
    } catch (error) {
      setNote((error as Error).message, "error");
    } finally {
      setBusy(null);
      void Promise.all([
        qc.invalidateQueries({ queryKey: ["admin", "wanted"] }),
        qc.invalidateQueries({ queryKey: ["admin", "queue"] }),
      ]);
    }
  };

  if (q.isPending) return <LoadState />;
  if (q.isError) return <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />;

  const items = q.data.items;
  const selectedItems = items.filter(item => selected.has(wantedRowId(item)) && wantedSelectable(item));
  const runWantedBulk = async (action: WantedBulkAction, targets: readonly WantedLedgerItem[]) => {
    if (!targets.length) return;
    setBulkBusy(action);
    setNote(null);
    let summary: { message: string; severity: "success" | "warning" | "error" };
    let failedIds: string[];
    if (action === "search") {
      // Automatic search queues the best release for each title, as Auto search does on Managed titles.
      let refusedIndexers: string[] | undefined;
      const result = await runBulk(targets, async item => {
        const found = await api.autoSearchManaged(item.kind, item.id, { ...(refusedIndexers ? { refusedIndexers } : {}), ...(item.episodeKey ? { episodeKey: item.episodeKey } : {}), ...(item.versionId ? { versionId: item.versionId } : {}) });
        refusedIndexers = found.refusedIndexers ?? refusedIndexers;
        if (!found.attempts.some(attempt => attempt.outcome === "grabbed")) throw new Error(autoSearchMiss(found));
      });
      summary = result.failed.length
        ? { severity: result.done.length ? "warning" : "error", message: `Queued a release for ${result.done.length} of ${plural(targets.length, "title")}. Not queued: ${nameRows(result.failed.map(({ item, message }) => `${downloadName(item)}: ${message}`), "; ")}. Use Search releases on a row to see each reason.` }
        : { severity: "success", message: `Queued a release for ${plural(targets.length, "title")}.` };
      failedIds = result.failed.map(({ item }) => wantedRowId(item));
    } else {
      const result = await runBulk(targets, item => api.queueAction(item.recovery!.jobId!, action, {
        ...(item.state !== "missing" ? { expectedState: item.state } : {}),
        ...(action === "remove" ? { deleteDataFiles: false } : {}),
      }));
      summary = bulkSummary(WANTED_ACTIONS.find(spec => spec.action === action)!.past, "download", result, downloadName, action === "remove" && result.done.length ? "Downloaded files were kept. You can now search for other releases." : "");
      failedIds = result.failed.map(({ item }) => wantedRowId(item));
    }
    setNote(summary.message, summary.severity);
    setSelected(new Set(failedIds));
    setRemoveBatch(null);
    setBulkBusy(null);
    void Promise.all([
      qc.invalidateQueries({ queryKey: ["admin", "wanted"] }),
      qc.invalidateQueries({ queryKey: ["admin", "queue"] }),
      ...(action === "search" ? [qc.invalidateQueries({ queryKey: ["admin", "media", "managed"] })] : []),
    ]);
  };

  const columns: ReadonlyArray<ColumnDef<WantedLedgerItem, unknown>> = [
    { id: "title", header: "Title", size: narrow ? 190 : 218, accessorFn: item => item.media?.title ?? item.title, cell: ({ row }) => <DownloadTitle item={row.original} /> },
    { id: "state", header: "Status", size: 103, accessorKey: "state", meta: { compact: true } },
    { id: "source", header: "Engine", size: 84, accessorFn: item => item.source, cell: ({ row }) => stateLabel(row.original.source), meta: { secondary: true } },
    { id: "failureDetail", header: "Failure detail", size: 208, accessorFn: item => item.failureDetail ?? "",
      cell: ({ row }) => <DownloadFailure reason={row.original.failureDetail} /> },
    {
      id: "recovery",
      header: "Actions",
      size: 124,
      enableSorting: false,
      cell: ({ row }) => row.original.recovery ? (
        <Button
          size="compact-xs"
          variant={row.original.recovery.action === "remove" ? "light" : "default"}
          color={row.original.recovery.action === "remove" ? "red" : undefined}
          loading={busy === JSON.stringify([row.original.itemKey, row.original.versionId])}
          onClick={() => {
            if (row.original.recovery?.action === "remove") {
              setNote(null);
              setRemoveTarget(row.original);
            } else void recover(row.original);
          }}
        >
          {row.original.recovery.label}
        </Button>
      ) : null,
    },
  ];

  return (
    <Stack gap="sm">
      <ActionNotice message={note} title="Wanted media" severity={noteSeverity} revision={noteRevision} />
      <ConfirmDialog
        opened={removeBatch !== null}
        title={`Remove ${plural(removeBatch?.length ?? 0, "download")}`}
        confirmLabel="Remove and keep files"
        busy={bulkBusy === "remove"}
        onConfirm={() => removeBatch && void runWantedBulk("remove", removeBatch)}
        onCancel={() => setRemoveBatch(null)}
      >
        <Stack gap="xs">
          <Text size="sm" style={{ overflowWrap: "anywhere" }}>Remove {nameRows((removeBatch ?? []).map(item => `“${downloadName(item)}”`))} from the queue?</Text>
          <Text size="sm" c="dimmed">Downloaded files stay on disk. You can then search for other releases.</Text>
        </Stack>
      </ConfirmDialog>
      <ConfirmDialog opened={!!removeTarget} title="Remove download" busy={!!busy}
        confirmLabel="Keep downloaded files" onConfirm={() => removeTarget && void recover(removeTarget)}
        onCancel={() => setRemoveTarget(null)} error={note}>
        {`Remove “${removeTarget?.media?.title ?? removeTarget?.title}” from the queue? You can then search for another release.`}
      </ConfirmDialog>
      <DenseGrid
        testId="wanted-grid"
        ariaLabel="Wanted media"
        selection={{
          rowId: wantedRowId,
          selected,
          onChange: setSelected,
          canSelect: wantedSelectable,
          rowLabel: downloadName,
          busy: bulkBusy !== null || busy !== null || removeBatch !== null,
          actions: WANTED_ACTIONS.map(({ action, label }) => {
            const targets = selectedItems.filter(item => item.recovery?.action === action);
            return <BulkButton key={action} label={label} count={targets.length} total={selectedItems.length}
              busy={bulkBusy === action} disabled={bulkBusy !== null || busy !== null} danger={action === "remove"}
              onClick={() => action === "remove" ? setRemoveBatch(targets) : void runWantedBulk(action, targets)} />;
          }),
        }}
        artwork={item => <MediaArtwork src={item.media?.artworkUrl} title={item.media?.title ?? item.title} />}
        onQueryChange={setQuery}
        total={q.data.total ?? q.data.items.length}
        filters={["state", "kind", "source"].map(id => ({
          id, label: id === "state" ? "Status" : id === "kind" ? "Type" : "Sources",
          options: (q.data.facets?.[id] ?? []).map(value => ({ value, label: stateLabel(value) })),
        }))}
        columns={columns}
        data={items}
        emptyMessage="Nothing is missing — everything monitored is acquired."
      />
    </Stack>
  );
}

// ---- History view -----------------------------------------------------------

export function HistoryView({ adminId }: { adminId: string | null }) {
  const q = useAdminQuery(["admin", "history"], () => api.history());

  if (q.isPending) return <LoadState />;
  if (q.isError) return <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />;

  const rows: Record<string, unknown>[] = (q.data.history ?? []).map(entry => ({ ...entry }));
  const columns: ReadonlyArray<ColumnDef<Record<string, unknown>, unknown>> = [
    { id: "userId", header: "Viewer", accessorFn: (r) => String(r.userId ?? "") },
    { id: "fileId", header: "File", accessorFn: (r) => String(r.fileId ?? "") },
    { id: "completed", header: "Completed", accessorFn: (r) => String(r.completed ?? "") },
    {
      id: "startedAt",
      header: "Started",
      accessorFn: (r) => String(r.startedAt ?? ""),
      cell: ({ row }) => formatDateTime(String(row.original.startedAt ?? "")),
      meta: { dataType: "time" },
    },
  ];

  return (
    <Stack gap="sm">
      <Title order={4}>Watch history</Title>
      <DenseGrid
        testId="history-grid"
        columns={columns}
        data={rows}
        emptyMessage="No watch history yet."
      />
    </Stack>
  );
}

// ---- Plugins view (full management) -----------------------------------------

export { PluginsView } from "./ExtensionsView";
import { PluginsView } from "./ExtensionsView";

// ---- Users view (full management + last-admin safeguard) ---------------------

export { UsersView };

// ---- Audit view (unified operations log) -------------------------------------

export const OPERATIONS_LOG_CATEGORIES = ACTIVITY_CATEGORIES;
export type OperationsLogCategory = ActivityCategory;
export type OperationsLogEntry = ActivityEntry;

export const OPERATIONS_LOG_CATEGORY_COLORS: Readonly<Record<OperationsLogCategory, string>> = {
  Access: "violet",
  Plugins: "grape",
  Acquisition: "orange",
  Media: "cyan",
  Playback: "blue",
  Automation: "teal",
  System: "gray",
  Other: "indigo",
};

const AUDIT_LAYOUT_KEY = "tantalar.audit-grid.layout.v2";
const TRACE_LAYOUT_KEY = "tantalar.trace-grid.layout.v1";
const DEFAULT_AUDIT_LAYOUT: GridLayout = {
  hiddenColumns: ["trace"],
  density: "dense",
  columnOrder: ["occurredAt", "category", "source", "actor", "action", "target", "trace"],
  columnWidths: {
    occurredAt: 150,
    category: 100,
    source: 72,
    actor: 135,
    action: 210,
    target: 165,
    trace: 180,
  },
  sorting: [{ id: "occurredAt", desc: true }],
};
const DEFAULT_TRACE_LAYOUT: GridLayout = {
  hiddenColumns: ["source", "trace"],
  density: "dense",
  columnOrder: ["occurredAt", "category", "action", "target", "source", "trace"],
  columnWidths: {
    occurredAt: 150,
    category: 100,
    action: 250,
    target: 180,
    source: 90,
    trace: 180,
  },
  sorting: [{ id: "occurredAt", desc: true }],
};

function loadGridLayout(key: string, fallback: GridLayout): GridLayout {
  try {
    const stored = window.localStorage.getItem(key);
    return stored ? { ...fallback, ...JSON.parse(stored) as GridLayout } : fallback;
  } catch {
    return fallback;
  }
}

function saveGridLayout(key: string, layout: GridLayout): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(layout));
  } catch {
    // The layout remains usable for this session when storage is unavailable.
  }
}

/** Export stops here. A larger log needs a shorter period or a filter. */
const EXPORT_LIMIT = 10_000;
const TRACE_LIMIT = 2_000;

function useActivityExport(log: ActivityLog) {
  const [note, setNote, severity, revision] = useActionFeedback();
  const [exporting, setExporting] = useState(false);
  const run = async () => {
    setExporting(true);
    setNote(null);
    try {
      const { entries, total } = await log.readAll(EXPORT_LIMIT);
      downloadAuditLog(entries);
      if (total > entries.length) {
        setNote(`Exported ${entries.length.toLocaleString()} of ${total.toLocaleString()} entries. Select a shorter period to export the rest.`, "warning");
      }
    } catch (error) {
      setNote(`Could not export the log: ${(error as Error).message}`, "error");
    } finally {
      setExporting(false);
    }
  };
  return {
    button: <Button variant="default" loading={exporting} disabled={!log.list.data?.total} onClick={() => void run()}>Export JSON</Button>,
    notice: <ActionNotice message={note} title="Log export" severity={severity} revision={revision} />,
  };
}

/** A bar with one event opens that event. The reader can still close it. */
function useSingleEntry(log: ActivityLog, open: (entry: OperationsLogEntry) => void) {
  const opened = useRef<unknown>(null);
  const only = log.selection?.category && !log.listLoading && log.list.data?.total === 1 ? log.list.data.entries[0] : undefined;
  useEffect(() => {
    if (!only || opened.current === log.selection) return;
    opened.current = log.selection;
    open(only);
  }, [only, log.selection]);
}

export function downloadAuditLog(entries: readonly OperationsLogEntry[]): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(entries, null, 2)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `tantalar-operations-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function OperationsLogInspector({
  entry,
  onClose,
  narrative,
}: {
  readonly entry: OperationsLogEntry;
  readonly onClose: () => void;
  readonly narrative?: DecisionNarrative | null;
}) {
  return (
    <section
      role="region"
      aria-label="Selected audit record"
      className="tantalar-audit-inspector"
      data-testid="operations-log-inspector"
    >
      <Group className="tantalar-audit-inspector__header" justify="space-between" align="flex-start" mb="sm" wrap="nowrap">
        <div>
          <Title order={5} lineClamp={2}>{entry.action}</Title>
        </div>
        <Button size="compact-xs" variant="subtle" onClick={onClose}>Close</Button>
      </Group>
      <Tabs key={entry.id} defaultValue="summary" keepMounted={false}>
        <Tabs.List aria-label="Selected record details">
          <Tabs.Tab value="summary">Summary</Tabs.Tab>
          {narrative ? <Tabs.Tab value="trace">Trace</Tabs.Tab> : null}
          <Tabs.Tab value="raw">Raw</Tabs.Tab>
          <Tabs.Tab value="links">Links</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="summary" pt="sm">
          <Stack gap={4}>
            <Text size="sm"><strong>Category:</strong> {entry.category}</Text>
            <Text size="sm"><strong>Source:</strong> {entry.source}</Text>
            <Text size="sm"><strong>Recorded:</strong> {formatDateTime(entry.occurredAt)}</Text>
            <Text size="sm"><strong>Actor / producer:</strong> {entry.actor}</Text>
            <Text size="sm"><strong>Target / subject:</strong> {entry.target}</Text>
          </Stack>
        </Tabs.Panel>
        {narrative ? (
          <Tabs.Panel value="trace" pt="sm">
            <Stack gap="sm">
              <Text size="sm">{narrative.summary}</Text>
              <Stack component="ol" gap="xs" m={0} pl="md">
                {narrative.steps.map((step) => (
                  <Box component="li" key={step.id}>
                    <Text size="sm" fw={600}>{step.label}</Text>
                    <Text size="xs" c="dimmed">
                      {formatDateTime(step.at)}{step.detail ? ` · ${step.detail}` : ""}
                    </Text>
                  </Box>
                ))}
              </Stack>
            </Stack>
          </Tabs.Panel>
        ) : null}
        <Tabs.Panel value="raw" pt="sm">
          <Text component="pre" size="xs" ff="monospace" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {JSON.stringify(entry.detail, null, 2)}
          </Text>
        </Tabs.Panel>
        <Tabs.Panel value="links" pt="sm">
          {entry.correlationId || entry.causationId ? (
            <Stack gap={4}>
              <Text size="sm" ff="monospace"><strong>Operation:</strong> {entry.correlationId ?? "Not stored"}</Text>
              <Text size="sm" ff="monospace"><strong>Caused by:</strong> {entry.causationId ?? "Not stored"}</Text>
            </Stack>
          ) : (
            <Text size="sm" c="dimmed">No operation links were stored for this record.</Text>
          )}
        </Tabs.Panel>
      </Tabs>
    </section>
  );
}

export function AuditView({ typePrefix = "" }: { readonly typePrefix?: string } = {}) {
  const normalizedTypePrefix = typePrefix.trim();
  const [category, setCategory] = useState<"All" | OperationsLogCategory>("All");
  const [selectedEntry, setSelectedEntry] = useState<OperationsLogEntry | null>(null);
  const [layout, setLayout] = useState<GridLayout>(() => loadGridLayout(AUDIT_LAYOUT_KEY, DEFAULT_AUDIT_LAYOUT));
  const narrowInspector = useMediaQuery("(max-width: 74.99em)") ?? false;
  const narrowTimeline = useMediaQuery("(max-width: 47.99em)", undefined, { getInitialValueInEffect: false }) ?? false;
  const log = useActivityLog({
    typePrefix: normalizedTypePrefix,
    // Audit actions never start with an event type, so a filtered view reads events only.
    audit: !normalizedTypePrefix,
    ...(category === "All" ? {} : { category }),
    bucketCount: narrowTimeline ? 24 : 96,
    layout,
  });
  const logExport = useActivityExport(log);
  useSingleEntry(log, setSelectedEntry);

  const columns: ReadonlyArray<ColumnDef<OperationsLogEntry, unknown>> = [
    {
      id: "occurredAt",
      header: "When",
      accessorKey: "occurredAt",
      size: 150,
      cell: ({ row }) => <Text size="xs">{formatDateTime(row.original.occurredAt)}</Text>,
      meta: { dataType: "time" },
    },
    {
      id: "category",
      header: "Category",
      accessorKey: "category",
      size: 116,
      cell: ({ row }) => <Text size="xs">{row.original.category}</Text>,
      meta: { fold: 3 },
    },
    { id: "source", header: "Source", accessorKey: "source", size: 72, meta: { fold: 2 } },
    { id: "actor", header: "Actor", accessorKey: "actor", size: 135, meta: { fold: 4 } },
    { id: "action", header: "Action", accessorKey: "action", size: 210 },
    { id: "target", header: "Target", accessorKey: "target", size: 165, meta: { fold: 5 } },
    {
      id: "trace",
      header: "Trace",
      size: 180,
      accessorFn: (r) => [r.correlationId, r.causationId].filter(Boolean).join(" "),
      cell: ({ row }) => (
        <Text size="xs" ff="monospace">
          {row.original.correlationId ?? row.original.causationId ?? "—"}
        </Text>
      ),
      meta: { fold: 1 },
    },
  ];

  return (
    <Stack gap="sm" data-testid="audit-view">
      <Group justify="flex-end" gap="xs">
        <Button variant="default" onClick={() => {
          setSelectedEntry(null);
          log.refresh();
        }}>Refresh</Button>
        {logExport.button}
      </Group>
      {logExport.notice}
      <ActivityTimeline log={log} colors={OPERATIONS_LOG_CATEGORY_COLORS} narrow={narrowTimeline} />
      {log.list.isError ? <ErrorState message={log.list.error.message} onRetry={() => void log.list.refetch()} /> : null}
      <div className="tantalar-audit-workspace" data-inspector-open={Boolean(selectedEntry) || undefined}>
        <Box className="tantalar-audit-workspace__log">
          <DenseGrid
            testId="audit-grid"
            columns={columns}
            data={log.list.data?.entries ?? []}
            total={log.list.data?.total ?? 0}
            onQueryChange={log.setGridQuery}
            layout={layout}
            onLayoutChange={(next) => {
              setLayout(next);
              saveGridLayout(AUDIT_LAYOUT_KEY, next);
            }}
            loading={log.listLoading}
            ariaLabel="operations log"
            emptyMessage={log.selection || log.zoomed ? "No events in this period."
              : normalizedTypePrefix === "dev.tantalar.event.mcp.call" ? "No MCP calls recorded yet."
                : normalizedTypePrefix ? "No matching records yet."
                  : category === "All" ? "No records yet." : `No ${category.toLowerCase()} records yet.`}
            pagination
            paginationResetKey={log.listKey}
            onRowActivate={setSelectedEntry}
            isRowSelected={(entry) => entry.id === selectedEntry?.id}
            rowAriaLabel={(entry) => `Inspect ${entry.action}`}
            toolbarStart={(
              <NativeSelect
                aria-label="Log category"
                value={category}
                onChange={(event) => {
                  setCategory(event.currentTarget.value as typeof category);
                  log.select(null);
                  setSelectedEntry(null);
                }}
                data={[
                  { value: "All", label: "All categories" },
                  ...OPERATIONS_LOG_CATEGORIES.map((value) => ({ value, label: value })),
                ]}
                w={220}
              />
            )}
          />
        </Box>
        {selectedEntry && !narrowInspector ? (
          <aside className="tantalar-audit-workspace__inspector" aria-label="Audit inspector panel">
            <OperationsLogInspector entry={selectedEntry} onClose={() => setSelectedEntry(null)} />
          </aside>
        ) : null}
      </div>
      <SidePane
        opened={narrowInspector && selectedEntry !== null}
        onClose={() => setSelectedEntry(null)}
        size="lg"
        title="Inspect operation"
        closeLabel="Close inspector"
      >
        {selectedEntry ? <OperationsLogInspector entry={selectedEntry} onClose={() => setSelectedEntry(null)} /> : null}
      </SidePane>
    </Stack>
  );
}

// ---- Settings / theme editor --------------------------------------------------

export function SettingsView({ adminId }: { adminId: string | null }) {
  const theme = useTheme();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const keepNameOnRevert = useRef(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<ReadonlyArray<string>>([]);
  const [contrastErrors, setContrastErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string | null>(null);

  // This editor previews on the live page. A remote selection replaces that
  // preview, so its form must also discard the no-longer-applied draft.
  useEffect(() => {
    setValues({});
    setName("");
    setErrors([]);
    setContrastErrors({});
    setStatus(null);
  }, [theme.externalRevision]);

  useEffect(() => {
    if (theme.preview === null) {
      setValues({});
      setContrastErrors({});
      if (!keepNameOnRevert.current) setName("");
      keepNameOnRevert.current = false;
    }
  }, [theme.preview]);

  const tokenKeys = Object.keys(DEFAULT_TOKENS);

  const previewToken = (key: string, value: string) => {
    const next = { ...values, [`--tantalar-${key}`]: value };
    setValues(next);
    setContrastErrors({});
    const res = theme.applyPreview(next);
    setErrors(res.ok ? [] : (res.errors ?? []));
  };

  const saveTheme = async () => {
    setErrors([]);
    setStatus(null);
    const merged: Record<string, string> = {};
    for (const k of tokenKeys) {
      const v = values[`${TOKEN_PREFIX}${k}`];
      if (v !== undefined && v !== "") merged[`${TOKEN_PREFIX}${k}`] = v;
    }
    const check = sanitizeTokenOverrides(merged);
    if (!check.ok) {
      setErrors(check.errors);
      return;
    }
    const contrast = validateThemeDraftContrast(resolveThemeTokens(theme.scheme, theme.saved, check.tokens), check.tokens);
    setContrastErrors(contrast);
    if (Object.keys(contrast).length) {
      setErrors([...new Set(Object.values(contrast))]);
      return;
    }
    try {
      if (!await theme.save(name || "custom", check.tokens)) return;
      setStatus("Theme saved.");
      setName("");
      setValues({});
      if (adminId) void qc.invalidateQueries({ queryKey: ["prefs"] });
    } catch (err) {
      setErrors([(err as Error).message]);
    }
  };

  return (
    <Stack gap="md" data-testid="settings-view">
      <Title order={4}>Settings · Theme editor</Title>
      <Text size="sm" c="var(--tantalar-color-text-dimmed)">
        Overrides apply to both the admin UI and the player immediately. Colour roles need <code>#RRGGBB</code>,
        such as <code>#4d8df6</code>. Lengths accept values such as <code>6px</code>. Scripts, URLs and at-rules are rejected.
      </Text>

      <Stack gap="xs" data-testid="theme-editor">
        <TextInput
          label="Theme name"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          placeholder="midnight-blue"
        />
        {tokenKeys.map((key) => (
          <TextInput
            key={key}
            aria-label={TOKEN_LABELS[key] ?? key}
            label={TOKEN_LABELS[key] ?? key}
            value={values[`${TOKEN_PREFIX}${key}`] ?? ""}
            placeholder={DEFAULT_TOKENS[key]}
            error={contrastErrors[key]}
            onChange={(e) => previewToken(key, e.currentTarget.value)}
          />
        ))}
        {errors.length > 0 ? (
          <div role="alert" data-testid="theme-errors">
            {errors.map((e) => (
              <Text key={e} size="sm" c="var(--tantalar-color-danger)">{e}</Text>
            ))}
          </div>
        ) : null}
        <Group>
          <Button data-testid="save-theme" onClick={() => void saveTheme()}>Save theme</Button>
          <Button
            variant="default"
            data-testid="revert-theme"
            onClick={() => {
              keepNameOnRevert.current = theme.preview !== null;
              theme.revert();
              setValues({});
              setErrors([]);
              setContrastErrors({});
              setStatus(null);
            }}
          >
            Revert
          </Button>
        </Group>
        {status ? <Text size="sm" c="var(--tantalar-color-success)">{status}</Text> : null}
      </Stack>
    </Stack>
  );
}

// ---- Jellyfin and Emby clients -------------------------------------------------

/** The words that differ between the pages for Jellyfin and for Emby apps. */
const CLIENT_APPS: Record<ClientProtocol, { readonly name: string; readonly article: string; readonly install: string; readonly limit?: { readonly name: string; readonly help: string } }> = {
  jellyfin: {
    name: "Jellyfin",
    article: "a",
    install: "Install a Jellyfin app: Zuno, Infuse or Swiftfin on Apple devices, the official Jellyfin app on Android TV, or Findroid on Android phones.",
  },
  emby: {
    name: "Emby",
    article: "an",
    install: "Install an Emby app, for example the official Emby app on an Android phone or Android TV.",
    limit: { name: "Emby Premiere", help: "Some official Emby apps play only a short part of a title until you unlock the app or have Emby Premiere. Emby sells both, and Tantalar cannot change this." },
  },
};

const LOOPBACK_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i;

function urlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

type ClientAddress =
  | { readonly kind: "listener" | "page"; readonly url: string }
  | { readonly kind: "loopback"; readonly url: string }
  | { readonly kind: "unknown"; readonly url: string };

/**
 * Address that an app should use. A wildcard bind answers on every
 * address of the host, so the address of this page is the best guess, except
 * when this page itself runs on the same computer.
 */
export function clientAppAddress(status: ClientListenerStatus, pageHost = window.location.hostname): ClientAddress {
  const port = status.portSetting?.scope === "address" ? status.portSetting.port : status.port;
  const wildcard = status.host === "0.0.0.0" || status.host === "::" || status.host === "";
  if (!wildcard) {
    const url = `http://${urlHost(status.host)}:${port}`;
    return LOOPBACK_HOST.test(status.host) ? { kind: "loopback", url } : { kind: "listener", url };
  }
  if (pageHost && !LOOPBACK_HOST.test(pageHost)) return { kind: "page", url: `http://${urlHost(pageHost)}:${port}` };
  return { kind: "unknown", url: `http://<server address>:${port}` };
}

function clientListenerState(status: ClientListenerStatus): { tone: "success" | "warning" | "neutral"; label: string } {
  if (!status.enabled) return { tone: "neutral", label: "Off" };
  return status.listening ? { tone: "success", label: `Listening on port ${status.port}${status.portSetting?.scope === "address" ? " in Docker" : ""}` } : { tone: "warning", label: "Not listening" };
}

const CLIENT_ADDRESS_HELP: Record<ClientAddress["kind"], string> = {
  listener: "Type this address in the app.",
  page: "This address uses the address of this page. If an app cannot connect, use the IP address of the computer that runs Tantalar.",
  loopback: "The listener accepts connections only from the computer that runs Tantalar. Other devices cannot connect.",
  unknown: "Replace <server address> with the IP address or host name of the computer that runs Tantalar, for example 192.168.1.20.",
};

type ClientRemoteState = { readonly tone: "success" | "warning" | "neutral"; readonly label: string };

/**
 * Summary of private remote playback. A request from the registered proxy is
 * the strongest fact the server has. It never proves that a device outside the
 * home network can connect, so no state claims that.
 */
export function clientRemoteState(status: ClientListenerStatus, remote: ClientRemoteStatus): ClientRemoteState {
  if (!remote.enabled) return { tone: "neutral", label: "Off" };
  if (!remoteHttpsAddress(remote)) return { tone: "warning", label: "No HTTPS address" };
  if (!status.enabled) return { tone: "warning", label: "Listener off" };
  if (!status.listening) return { tone: "warning", label: "Listener failed" };
  if (!remote.lastRequestAt) return { tone: "warning", label: "No proxy requests" };
  return { tone: "success", label: "Proxy requests received" };
}

/** Configured HTTPS origin, or null when it is missing or is not HTTPS. */
function remoteHttpsAddress(remote: ClientRemoteStatus): string | null {
  const address = remote.publicUrl;
  if (!address || !/^https:\/\/[^/?#\s@*\\]+\/?$/i.test(address)) return null;
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
}

function ClientRemotePanel({ protocol, status, remote }: { protocol: ClientProtocol; status: ClientListenerStatus; remote: ClientRemoteStatus }) {
  const { name, article } = CLIENT_APPS[protocol];
  const state = clientRemoteState(status, remote);
  const address = remoteHttpsAddress(remote);
  return (
    <section className="tantalar-settings-panel client-apps__remote" aria-labelledby={`${protocol}-remote-heading`} data-testid={`${protocol}-remote`}>
      <div className="tantalar-settings-panel__head">
        <h2 id={`${protocol}-remote-heading`}>Remote playback</h2>
        <StatusIndicator tone={state.tone} data-testid={`${protocol}-remote-state`}>{state.label}</StatusIndicator>
      </div>
      <p className="tantalar-settings-panel__lead">
        Invited people use a private HTTPS address to play your library away from home. Control stays on your local network.
      </p>
      <dl className="tantalar-settings-rows">
        <div className="tantalar-settings-row">
          <dt>HTTPS address</dt>
          <dd>
            {remote.enabled && address ? (
              <>
                <span className="tantalar-settings-address">
                  <code data-testid={`${protocol}-remote-address`}>{address}</code>
                  <CopyButton value={address}>
                    {({ copied, copy }) => <Button variant="default" size="compact-xs" onClick={copy} aria-label={copied ? "HTTPS address copied" : "Copy HTTPS address"}>{copied ? "Copied" : "Copy"}</Button>}
                  </CopyButton>
                </span>
                <p className="tantalar-settings-help">
                  Use this address in the {name} app outside your home network. With the Tailscale setup, the device must join your tailnet first.
                </p>
              </>
            ) : remote.enabled ? (
              <>
                <span>No HTTPS address set</span>
                <p className="tantalar-settings-help">
                  Set <code>{`remote.${protocol}.publicUrl`}</code> in <code>tantalar.yaml</code> to the HTTPS address of your proxy, then restart Tantalar.
                </p>
              </>
            ) : (
              <>
                <span>Off</span>
                <p className="tantalar-settings-help">
                  Edit <code>/config/tantalar.yaml</code>. Register the proxy IP address in <code>remote.proxies</code> with remote playback still off, restart Tantalar and confirm that the proxy is refused.
                  Then set <code>{`remote.${protocol}.enabled`}</code> and <code>{`remote.${protocol}.publicUrl`}</code> and restart again. Local playback does not need this.
                </p>
                <p className="tantalar-settings-help">
                  The full steps are in <code>docs/guides/private-playback.md</code> in the <a href="https://github.com/tantalarapp/tantalar" target="_blank" rel="noreferrer">Tantalar repository on GitHub</a>.
                </p>
              </>
            )}
          </dd>
        </div>
        {remote.enabled ? (
          <div className="tantalar-settings-row">
            <dt>Proxy requests</dt>
            <dd>
              <span data-testid={`${protocol}-remote-last-request`}>
                {remote.lastRequestAt ? `Last request ${formatDateTime(remote.lastRequestAt)}` : "None received"}
              </span>
              <p className="tantalar-settings-help">
                {remote.lastRequestAt
                  ? `The proxy reached Tantalar. This does not prove that a device outside your network can connect. To test, play a title in ${article} ${name} app on mobile data.`
                  : !status.enabled ? `Enable the ${name} listener before testing remote playback.`
                  : !status.listening ? `The listener failed to start. ${status.problem ?? `Check port ${status.port}.`} Correct this, then restart Tantalar.`
                  : !address ? "Configure the HTTPS address before testing remote playback."
                  : `Tantalar has not received a valid request from the registered proxy. Open the HTTPS address in ${article} ${name} app, then check this page again.`}
              </p>
            </dd>
          </div>
        ) : null}
        {remote.enabled ? (
          <div className="tantalar-settings-row">
            <dt>End access</dt>
            <dd>
              <p className="tantalar-settings-help">
                Revoke a device under Signed-in devices to stop its next request. A person who still has network access and a valid password can sign in again.
                To end their access, also remove them from the private network or deactivate their account under People.
              </p>
            </dd>
          </div>
        ) : null}
      </dl>
      <Disclosure label="Troubleshooting" className="tantalar-settings-panel__more">
        <dl className="tantalar-settings-rows" aria-label="Remote playback troubleshooting">
          <div className="tantalar-settings-row">
            <dt>Listener off</dt>
            <dd><p className="tantalar-settings-help">Set <code>{`${protocol}.enabled`}</code> in <code>tantalar.yaml</code> and restart Tantalar. The proxy forwards to port {status.port}.</p></dd>
          </div>
          <div className="tantalar-settings-row">
            <dt>No proxy requests</dt>
            <dd><p className="tantalar-settings-help">Check that the IP address in <code>remote.proxies</code> is the address that the proxy uses to reach Tantalar, and that the proxy sends the host name of the HTTPS address. Tantalar refuses other peers and host names.</p></dd>
          </div>
          <div className="tantalar-settings-row">
            <dt>Certificate error</dt>
            <dd><p className="tantalar-settings-help">The proxy owns the certificate. Check that it matches the host name of the HTTPS address and has not expired. With Tailscale, turn on HTTPS certificates for your tailnet. Do not change the app to HTTP.</p></dd>
          </div>
          <div className="tantalar-settings-row">
            <dt>Network access denied</dt>
            <dd><p className="tantalar-settings-help">Check that the device joined the private network and that its access rules allow the playback address. Change Tailscale grants in the Tailscale admin console. Tantalar never asks for a Tailscale key.</p></dd>
          </div>
        </dl>
      </Disclosure>
    </section>
  );
}

const CLIENT_PORT_SYNC_PREFIX = "tantalar.client-port.";

function formatClientPortError(port: number, message: string): string {
  if (port > 0 && port < 1024 && !/1024|privileged|reserved|administrator|root/i.test(message)) {
    return `Port ${port} is reserved by the operating system (ports below 1024 require administrator privileges). Choose port 1024 or higher, or run behind a reverse proxy.`;
  }
  return message;
}

/** Port that apps use. In Docker it corrects the shown address; elsewhere it moves the listener at the next start. */
function ClientPortField({ protocol, status, setting }: { protocol: ClientProtocol; status: ClientListenerStatus; setting: NonNullable<ClientListenerStatus["portSetting"]> }) {
  const qc = useQueryClient();
  const [value, setValue] = useState(String(setting.port));
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const port = /^\d{1,5}$/.test(value.trim()) ? Number(value) : 0;
  const docker = setting.scope === "address";
  const syncKey = `${CLIENT_PORT_SYNC_PREFIX}${protocol}`;

  useEffect(() => {
    if (!dirty) setValue(String(setting.port));
  }, [dirty, setting.port]);

  useEffect(() => {
    const refresh = () => { void qc.invalidateQueries({ queryKey: ["admin", protocol] }); };
    const onFocus = () => refresh();
    const onVisibility = () => { if (document.visibilityState === "visible") refresh(); };
    const onStorage = (event: StorageEvent) => {
      if (event.key === syncKey) {
        setDirty(false);
        refresh();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("storage", onStorage);
    };
  }, [protocol, qc, syncKey]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (port < 1 || port > 65535) { setError("Enter a number from 1 to 65535."); return; }
    setSaving(true);
    setError(null);
    try {
      const updated = await api.setClientPort(protocol, port);
      qc.setQueryData(["admin", protocol], updated);
      setValue(String(updated.portSetting?.port ?? port));
      setDirty(false);
      try { window.localStorage.setItem(syncKey, `${port}:${Date.now()}`); } catch { /* Storage can be unavailable. */ }
    } catch (err) {
      setError(formatClientPortError(port, (err as Error).message));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="tantalar-settings-row">
      <dt><label htmlFor={`${protocol}-port`}>Port for apps</label></dt>
      <dd>
        <form className="client-apps__port" onSubmit={(event) => void save(event)} noValidate>
          <TextInput id={`${protocol}-port`} size="sm" inputMode="numeric" autoComplete="off" maxLength={5} value={value}
            error={error} aria-describedby={`${protocol}-port-help`} disabled={saving}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setValue(next);
              setDirty(next.trim() !== String(setting.port));
              setError(null);
            }} />
          <Button type="submit" variant="default" size="sm" loading={saving} disabled={port === setting.port}>Save port</Button>
        </form>
        <p className="tantalar-settings-help" id={`${protocol}-port-help`} role="status">
          {docker
            ? "Tantalar runs in Docker, and Docker decides which port your network uses. Enter that port here to correct the address above. To open a different port, change it in your Docker settings."
            : setting.restartRequired
              ? `Port ${setting.port} is saved. Restart Tantalar to use it, then enter the new address in each app.`
              : `A new port starts after you restart Tantalar. Then enter the new address in each app${status.remote?.enabled ? ", and change the port in your HTTPS proxy" : ""}.`}
        </p>
      </dd>
    </div>
  );
}

export function ClientAppsView({ protocol }: { readonly protocol: ClientProtocol }) {
  const { name, article, install, limit } = CLIENT_APPS[protocol];
  const qc = useQueryClient();
  const q = useAdminQuery(["admin", protocol], () => api.clientListener(protocol));
  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ClientDevice | null>(null);
  const [note, setNote, noteSeverity, noteRevision] = useActionFeedback();

  if (q.isPending) return <LoadState />;
  if (q.isError) {
    const message = (q.error as Error).message;
    return /admin/i.test(message) ? <PermissionState /> : <ErrorState message={message} onRetry={() => void q.refetch()} />;
  }

  const status = q.data;
  const state = clientListenerState(status);
  const address = clientAppAddress(status);
  const copyable = status.enabled && status.listening && (address.kind === "listener" || address.kind === "page");
  const active = status.devices.filter((device) => device.active).length;
  const revoke = async (device: ClientDevice) => {
    setRevoking(device.id);
    setNote(null);
    try {
      qc.setQueryData(["admin", protocol], await api.revokeClientDevice(protocol, device.id));
      setRevokeTarget(null);
      setNote(`${device.deviceName} is signed out.`);
    } catch (err) {
      setNote(`Could not sign out ${device.deviceName}: ${(err as Error).message}`, "error");
    } finally {
      setRevoking(null);
    }
  };

  return (
    <Stack gap="lg" className="client-apps tantalar-task-width" data-testid={`${protocol}-clients`}>
      <section className="tantalar-settings-panel client-apps__connect" aria-labelledby={`${protocol}-status-heading`}>
        <div className="tantalar-settings-panel__head">
          <h2 id={`${protocol}-status-heading`}>Connect {article} {name} app</h2>
          <StatusIndicator tone={state.tone} data-testid={`${protocol}-state`}>{state.label}</StatusIndicator>
        </div>
        <p className="tantalar-settings-panel__lead">Use {article} {name} app to watch your Tantalar library. You do not need a separate {name} server.</p>
        <ol className="tantalar-settings-steps" aria-label="How to connect">
          <li>{install}</li>
          <li>In the app, add a server with the address below.</li>
          <li>Sign in with your Tantalar user name and password.</li>
        </ol>
        <dl className="tantalar-settings-rows">
          <div className="tantalar-settings-row">
            <dt>{status.remote?.enabled ? "Local address" : "Server address"}</dt>
            <dd>
              {status.enabled ? (
                <>
                  <span className="tantalar-settings-address">
                    <code data-testid={`${protocol}-address`}>{address.url}</code>
                    {copyable ? (
                      <CopyButton value={address.url}>
                        {({ copied, copy }) => <Button variant="default" size="compact-xs" onClick={copy} aria-label={copied ? "Address copied" : status.remote?.enabled ? "Copy local address" : "Copy server address"}>{copied ? "Copied" : "Copy"}</Button>}
                      </CopyButton>
                    ) : null}
                  </span>
                  <p className="tantalar-settings-help">
                    {status.listening ? `${CLIENT_ADDRESS_HELP[address.kind]}${status.portSetting?.scope === "address" && status.portSetting.port === status.port ? " If the address opens a different server, Docker uses another port. Enter it below." : ""}` : `The listener did not start. ${status.problem ?? `Check that no other program uses port ${status.port}.`} Correct this, then restart Tantalar.`}
                  </p>
                </>
              ) : (
                <>
                  <span>Not available while the listener is off</span>
                  <p className="tantalar-settings-help">
                    To turn the listener on, set <code>{`${protocol}.enabled`}</code> to <code>true</code> in <code>tantalar.yaml</code> and restart Tantalar.
                  </p>
                </>
              )}
            </dd>
          </div>
          {status.enabled && status.portSetting ? <ClientPortField protocol={protocol} status={status} setting={status.portSetting} /> : null}
          {limit ? (
            <div className="tantalar-settings-row">
              <dt>{limit.name}</dt>
              <dd><p className="tantalar-settings-help" data-testid={`${protocol}-app-note`}>{limit.help}</p></dd>
            </div>
          ) : null}
        </dl>
        <Disclosure label="Technical details" className="tantalar-settings-panel__more">
          <dl className="tantalar-settings-rows">
            <div className="tantalar-settings-row"><dt>Server name</dt><dd>{status.serverName}</dd></div>
            <div className="tantalar-settings-row"><dt>Reported version</dt><dd className="tantalar-settings-mono">{status.reportedVersion || "Not reported"}</dd></div>
            <div className="tantalar-settings-row"><dt>Server ID</dt><dd className="tantalar-settings-mono">{status.serverId ?? "Created on first start"}</dd></div>
            <div className="tantalar-settings-row"><dt>Listener</dt><dd>
              <span className="tantalar-settings-mono">{urlHost(status.host || "0.0.0.0")}:{status.port}</span>
              <p className="tantalar-settings-help">The <code>{protocol}</code> section in <code>tantalar.yaml</code> turns the listener on or off. Restart Tantalar after a change.</p>
            </dd></div>
          </dl>
        </Disclosure>
      </section>

      {status.remote ? <ClientRemotePanel protocol={protocol} status={status} remote={status.remote} /> : null}

      <section className="client-apps__devices" aria-labelledby={`${protocol}-devices-heading`}>
        <div className="client-apps__devices-head">
          <Title order={3} id={`${protocol}-devices-heading`}>Signed-in devices</Title>
          <Text size="sm" c="var(--tantalar-color-text-dimmed)" className="client-apps__count">
            {active} active · {status.devices.length - active} revoked
          </Text>
        </div>
        <Text size="sm" c="var(--tantalar-color-text-dimmed)">
          Each app installation signs in with its own token. Revoking it stops the next request from that device, also during playback.
        </Text>
        <DenseGrid<ClientDevice>
          testId={`${protocol}-devices`}
          ariaLabel={`Signed-in ${name} devices`}
          defaultView="list"
          data={status.devices}
          rowTestId={(device) => `${protocol}-device-${device.id}`}
          emptyMessage={`No devices have signed in yet. Add this server in ${article} ${name} app to see it here.`}
          filters={[{ id: "status", label: "Status", options: [{ value: "Active", label: "Active" }, { value: "Revoked", label: "Revoked" }] }]}
          columns={[
            { id: "device", header: "Device", accessorKey: "deviceName", size: 180 },
            { id: "user", header: "User", accessorFn: (device) => device.username ?? "Deleted user", size: 140 },
            { id: "client", header: "App", accessorFn: (device) => `${device.client} ${device.clientVersion}`.trim(), size: 180 },
            { id: "lastSeenAt", header: "Last seen", accessorKey: "lastSeenAt", size: 170, cell: ({ row }) => formatDateTime(row.original.lastSeenAt), meta: { dataType: "time" } },
            { id: "status", header: "Status", accessorFn: (device) => (device.active ? "Active" : "Revoked"), size: 110,
              cell: ({ row }) => (
                <StatusIndicator tone={row.original.active ? "success" : "neutral"}>
                  {row.original.active ? "Active" : "Revoked"}
                </StatusIndicator>
              ) },
            { id: "actions", header: "Actions", enableHiding: false, enableSorting: false, size: 120,
              cell: ({ row }) => row.original.active ? (
                <Button
                  color="red"
                  variant="subtle"
                  size="compact-xs"
                  loading={revoking === row.original.id}
                  disabled={revoking !== null && revoking !== row.original.id}
                  aria-label={`Revoke ${row.original.deviceName} for ${row.original.username ?? "deleted user"}`}
                  onClick={() => { setNote(null); setRevokeTarget(row.original); }}
                >
                  Revoke
                </Button>
              ) : (
                <Text size="xs" c="var(--tantalar-color-text-dimmed)">{row.original.revokedAt ? `Since ${formatShortDate(row.original.revokedAt)}` : "Signed out"}</Text>
              ) },
          ]}
        />
      </section>
      <ActionNotice message={note} title={`${name} clients`} severity={noteSeverity} revision={noteRevision} />
      <ConfirmDialog
        opened={revokeTarget !== null}
        title={`Sign out ${revokeTarget?.deviceName ?? "this app"}?`}
        confirmLabel="Sign out app"
        busy={revokeTarget !== null && revoking === revokeTarget.id}
        error={noteSeverity === "error" ? note : undefined}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => { if (revokeTarget) void revoke(revokeTarget); }}
      >
        {revokeTarget ? `${revokeTarget.client} for ${revokeTarget.username ?? "this user"} stops working until it signs in again.` : ""}
      </ConfirmDialog>
    </Stack>
  );
}

// ---- System health view -------------------------------------------------------

export function SystemHealthView() {
  const q = useAdminQuery(["admin", "health"], () => api.systemHealth());
  if (q.isPending) return <LoadState />;
  if (q.isError) return <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />;

  const unhealthyPlugins = q.data.plugins.filter((p) => p.state !== "healthy" && p.state !== "running");
  const fixturePlugins = q.data.plugins.filter((p) => p.id.includes(".fixture-"));
  const runtimeDegraded = q.data.ready === false || q.data.eventCount === null || unhealthyPlugins.length > 0;
  const setupLimitations = [
    ...q.data.missingCapabilities.map((capability) => `Missing capability: ${capability}`),
    ...(!q.data.transcoder.ffmpegAvailable ? [ffmpegAdvice(q.data.transcoder.ffmpegStatus)] : []),
    ...(!q.data.network.vpnCapabilityMounted ? ["VPN control is not mounted; protected routing is unavailable."] : []),
    ...(fixturePlugins.length > 0
      ? [`Development fixtures are active: ${fixturePlugins.map((plugin) => plugin.id).join(", ")}.`]
      : []),
  ];
  return (
    <Stack gap="sm" data-testid="system-health">
      <Title order={4}>System health</Title>
      {runtimeDegraded ? (
        <Alert color="yellow" title="Degraded service">
          <Text size="sm">The runtime is not fully operational. Review the states below before relying on automation.</Text>
        </Alert>
      ) : setupLimitations.length > 0 ? (
        <Alert color="yellow" title="Alpha setup incomplete">
          <Stack gap={4}>
            {setupLimitations.map((limitation) => <Text size="sm" key={limitation}>{limitation}</Text>)}
          </Stack>
        </Alert>
      ) : (
        <Text c="var(--tantalar-color-success)">Configured capabilities are ready.</Text>
      )}
      <Text>Runtime ready: {String(q.data.ready)}</Text>
      <Text>Events in log: {q.data.eventCount === null ? "unknown" : q.data.eventCount}</Text>
      <Stack gap="xs">
        {q.data.plugins.map((p) => (
          <Group key={p.id} justify="space-between">
            <Text size="sm">{p.id}</Text>
            <Text size="sm" c={p.state === "healthy" || p.state === "running" ? "var(--tantalar-color-success)" : "var(--tantalar-color-warning)"}>
              {p.state} · {plural(p.restarts, "restart")}
            </Text>
          </Group>
        ))}
      </Stack>
    </Stack>
  );
}

// ---- Activity / Trajectory view ---------------------------------------------

/** The Source column of Trace shows the producer. */
const TRACE_SORT_KEYS = { source: "actor" };

function traceEvent(entry: OperationsLogEntry): TrajectoryEvent {
  return {
    eventId: entry.id.replace(/^event:/, ""), type: entry.action, occurredAt: entry.occurredAt, producer: entry.actor, payload: entry.detail,
    ...(entry.target === "—" ? {} : { subject: entry.target }),
    ...(entry.correlationId ? { correlationId: entry.correlationId } : {}),
    ...(entry.causationId ? { causationId: entry.causationId } : {}),
  };
}

export function ActivityView() {
  const [typePrefix, setTypePrefix] = useState("");
  const [subject, setSubject] = useState("");
  const [correlationId, setCorrelationId] = useState(() => new URLSearchParams(window.location.hash.split("?")[1]).get("correlationId") ?? "");
  const [selectedEntry, setSelectedEntry] = useState<OperationsLogEntry | null>(null);
  const [layout, setLayout] = useState<GridLayout>(() => loadGridLayout(TRACE_LAYOUT_KEY, DEFAULT_TRACE_LAYOUT));
  const narrowInspector = useMediaQuery("(max-width: 74.99em)") ?? false;
  const narrowTimeline = useMediaQuery("(max-width: 47.99em)", undefined, { getInitialValueInEffect: false }) ?? false;
  const [debouncedTypePrefix] = useDebouncedValue(typePrefix.trim(), 300);
  const [debouncedSubject] = useDebouncedValue(subject.trim(), 300);
  const [debouncedCorrelationId] = useDebouncedValue(correlationId.trim(), 300);
  const log = useActivityLog({
    typePrefix: debouncedTypePrefix,
    subject: debouncedSubject,
    correlationId: debouncedCorrelationId,
    bucketCount: narrowTimeline ? 24 : 96,
    layout,
    sortKeys: TRACE_SORT_KEYS,
  });
  const logExport = useActivityExport(log);
  useSingleEntry(log, setSelectedEntry);

  useEffect(() => {
    setSelectedEntry(null);
  }, [debouncedTypePrefix, debouncedSubject, debouncedCorrelationId]);

  // Read the operation itself. The table can hold only a part of it.
  const operationId = selectedEntry?.correlationId;
  const operation = useQuery({
    queryKey: ["admin", "trace-operation", operationId],
    queryFn: ({ signal }) => readAllActivity({ correlationId: operationId!, sort: "occurredAt" }, TRACE_LIMIT, signal),
    enabled: Boolean(operationId),
    refetchOnWindowFocus: false,
    retry: false,
  });
  const narrative = useMemo(() => {
    const [chain] = operationId && operation.data ? assembleChains(operation.data.entries.map(traceEvent)) : [];
    return chain ? reconstructDecision(chain) : null;
  }, [operationId, operation.data]);

  const columns: ReadonlyArray<ColumnDef<OperationsLogEntry, unknown>> = [
    { id: "occurredAt", header: "When", accessorKey: "occurredAt", size: 150, cell: ({ row }) => <Text size="xs">{formatDateTime(row.original.occurredAt)}</Text>, meta: { dataType: "time" } },
    { id: "category", header: "Category", accessorKey: "category", size: 116, cell: ({ row }) => <Text size="xs">{row.original.category}</Text>, meta: { fold: 3 } },
    { id: "action", header: "Operation", accessorKey: "action", size: 250 },
    { id: "target", header: "Subject", accessorKey: "target", size: 180, meta: { fold: 4 } },
    { id: "source", header: "Source", accessorKey: "actor", size: 90, meta: { fold: 2 } },
    { id: "trace", header: "Trace", accessorFn: (entry) => entry.correlationId ?? entry.causationId ?? "—", size: 180, meta: { fold: 1 } },
  ];

  return (
    <Stack gap="sm" data-testid="activity-view" className="tantalar-trace-view">
      <Group justify="flex-end" gap="xs">
        <Button variant="default" onClick={() => {
          setSelectedEntry(null);
          log.refresh();
        }}>Refresh</Button>
        {logExport.button}
      </Group>
      {logExport.notice}
      <ActivityTimeline log={log} colors={OPERATIONS_LOG_CATEGORY_COLORS} narrow={narrowTimeline} />
      {log.list.isError ? <ErrorState message={log.list.error.message} onRetry={() => void log.list.refetch()} /> : null}
      <div className="tantalar-audit-workspace" data-inspector-open={Boolean(selectedEntry) || undefined}>
        <main className="tantalar-audit-workspace__log">
          <DenseGrid
            testId="trace-grid"
            columns={columns}
            data={log.list.data?.entries ?? []}
            total={log.list.data?.total ?? 0}
            onQueryChange={log.setGridQuery}
            layout={layout}
            onLayoutChange={(next) => {
              setLayout(next);
              saveGridLayout(TRACE_LAYOUT_KEY, next);
            }}
            loading={log.listLoading}
            ariaLabel="operation trace"
            emptyMessage={log.selection || log.zoomed ? "No events in this period." : "No operations match those filters."}
            pagination
            paginationResetKey={log.listKey}
            onRowActivate={setSelectedEntry}
            isRowSelected={(entry) => entry.id === selectedEntry?.id}
            rowAriaLabel={(entry) => `Inspect ${entry.action}`}
            toolbarStart={(
              <Disclosure label="Trace filters" className="tantalar-trace-filters">
                <Group wrap="wrap">
                  <TextInput
                    aria-label="Filter by event type prefix"
                    placeholder="Event type"
                    value={typePrefix}
                    onChange={(e) => setTypePrefix(e.currentTarget.value)}
                    w={180}
                  />
                  <TextInput
                    aria-label="Filter by subject"
                    placeholder="Subject"
                    value={subject}
                    onChange={(e) => setSubject(e.currentTarget.value)}
                    w={180}
                  />
                  <TextInput
                    aria-label="Filter by operation id"
                    placeholder="Operation ID"
                    value={correlationId}
                    onChange={(e) => setCorrelationId(e.currentTarget.value)}
                    w={180}
                  />
                </Group>
              </Disclosure>
            )}
          />
        </main>
        {selectedEntry && !narrowInspector ? (
          <aside className="tantalar-audit-workspace__inspector" aria-label="Trace inspector panel">
            <OperationsLogInspector entry={selectedEntry} onClose={() => setSelectedEntry(null)} narrative={narrative} />
          </aside>
        ) : null}
      </div>
      <SidePane
        opened={narrowInspector && selectedEntry !== null}
        onClose={() => setSelectedEntry(null)}
        size="lg"
        title="Inspect event"
        closeLabel="Close inspector"
      >
        {selectedEntry ? (
          <OperationsLogInspector entry={selectedEntry} onClose={() => setSelectedEntry(null)} narrative={narrative} />
        ) : null}
      </SidePane>
    </Stack>
  );
}

// ---- Grid persistence helper (used by the admin shell) -------------------------

export function usePersistedGridPrefs(adminId: string | null) {
  const qc = useQueryClient();
  const prefsQ = useAdminQuery(["prefs", adminId], async () =>
    adminId ? api.uiPreferences(adminId) : { preferences: {} },
  );
  const [layout, setLayout] = useState<GridLayout>({ hiddenColumns: [], density: "dense" });
  useEffect(() => {
    const p = prefsQ.data?.preferences as { gridDensity?: string; hiddenColumns?: string[] } | undefined;
    if (!p) return;
    setLayout({
      density: p.gridDensity === "comfortable" ? "comfortable" : "dense",
      hiddenColumns: Array.isArray(p.hiddenColumns) ? p.hiddenColumns : [],
    });
  }, [prefsQ.data]);

  const update = (next: GridLayout) => {
    setLayout(next);
    if (adminId) {
      void api
        .saveUiPreferences(adminId, {
          gridDensity: next.density,
          hiddenColumns: [...next.hiddenColumns],
        })
        .then(() => qc.invalidateQueries({ queryKey: ["prefs"] }));
    }
  };
  return { layout, update };
}

/** Small toggle used by the settings tab for density preference. */
export function DensityToggle({ adminId }: { adminId: string | null }) {
  const { layout, update } = usePersistedGridPrefs(adminId);
  return (
    <Switch
      label="Comfortable density grids"
      checked={layout.density === "comfortable"}
      onChange={(e) => update({ ...layout, density: e.currentTarget.checked ? "comfortable" : "dense" })}
    />
  );
}

export function AdminTabs({ adminId }: { adminId: string | null }) {
  return (
    <Tabs defaultValue="queue" keepMounted={false}>
      <Tabs.List role="tablist">
        <Tabs.Tab value="queue">Queue</Tabs.Tab>
        <Tabs.Tab value="wanted">Wanted</Tabs.Tab>
        <Tabs.Tab value="history">History</Tabs.Tab>
        <Tabs.Tab value="plugins">Plugins</Tabs.Tab>
        <Tabs.Tab value="users">Users</Tabs.Tab>
        <Tabs.Tab value="activity">Activity</Tabs.Tab>
        <Tabs.Tab value="audit">Audit</Tabs.Tab>
        <Tabs.Tab value="settings">Settings</Tabs.Tab>
        <Tabs.Tab value="system">System</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="queue" pt="sm"><QueueView adminId={adminId} /></Tabs.Panel>
      <Tabs.Panel value="wanted" pt="sm"><WantedView adminId={adminId} /></Tabs.Panel>
      <Tabs.Panel value="history" pt="sm"><HistoryView adminId={adminId} /></Tabs.Panel>
      <Tabs.Panel value="plugins" pt="sm"><PluginsView /></Tabs.Panel>
      <Tabs.Panel value="users" pt="sm"><UsersView /></Tabs.Panel>
      <Tabs.Panel value="activity" pt="sm"><ActivityView /></Tabs.Panel>
      <Tabs.Panel value="audit" pt="sm"><AuditView /></Tabs.Panel>
      <Tabs.Panel value="settings" pt="sm"><SettingsView adminId={adminId} /><DensityToggle adminId={adminId} /></Tabs.Panel>
      <Tabs.Panel value="system" pt="sm"><SystemHealthView /></Tabs.Panel>
    </Tabs>
  );
}
