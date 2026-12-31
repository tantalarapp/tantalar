import { latestFor, useSeriesMatches } from "../media/series-match";
import { DenseGrid, initialExplorerQuery, type ExplorerQuery } from "../admin/DenseGrid";
import type { ColumnDef } from "@tanstack/react-table";
import { createContext, useContext, useMemo, useRef, useState } from "react";
import { useMediaQuery } from "@mantine/hooks";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Group, Loader, Progress, Stack, Text } from "@mantine/core";
import { api, type CatalogItem, type CatalogRematchStatus, type ManagedMatchSummary } from "../api";
import { SegmentedSwitch } from "../components/SegmentedSwitch";
import { CodecTag, codecColumn, codecFilter } from "../components/CodecTag";
import { remuxColumn, remuxFilter } from "../components/RemuxTag";
import { codecLabel, REMUX_LABEL } from "../state-label";
import { VersionBadge } from "../components/VersionBadge";
import { describeCatalogPath, IdentifyFileForm, identifyTargetFromPath } from "./IdentifyFile";
import { SeriesGroupScope, unmatchedGroupBlock, useSeriesGroup } from "../media/SeriesGroupMatch";
import { PaneFooter } from "../components/SidePane";
import { isMatchingView, matchingHref, type MatchingView } from "./control-routes";
import { REMATCH_KEY, rematchEnded, useRematchStage, useCatalogRematch } from "./catalog-rematch";
import "./media-management.css";

/** The files that the grid shows. */
const VIEWS: { value: MatchingView; label: string }[] = [
  { value: "unmatched", label: "Unmatched" },
  { value: "matched", label: "Matched" },
  { value: "all", label: "All files" },
];
const EMPTY: Record<MatchingView, string> = {
  unmatched: "Every library file is matched.",
  matched: "No file is matched yet.",
  all: "No catalog files. Scan a configured library to find local media.",
};
/** The duplicate filter works in each view: a suspected copy can be matched or not. */
const DUPLICATE_OPTIONS = [{ value: "Suspected", label: "Suspected duplicates" }];
const count = (value: number, noun: string) => `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;

/**
 * A rounded whole percent that never rounds a gap away: 9,999 of 10,000 is
 * ">99%", not 100%, and 1 of 10,000 is "<1%", not 0%.
 */
export function matchedPercent(matched: number, total: number): string {
  if (total <= 0 || matched >= total) return "100%";
  if (matched <= 0) return "0%";
  const percent = Math.round((matched * 100) / total);
  return percent >= 100 ? ">99%" : percent <= 0 ? "<1%" : `${percent}%`;
}

/** `matched` is absent on older servers; the key then decides. */
export const unmatchedFile = (file: Pick<CatalogItem, "matched" | "itemKey">) => file.matched === false || (file.matched === undefined && file.itemKey.startsWith("existing:"));

/** The show or movie name and episode of a file, so nobody has to read an `existing:` hash. */
export function readableName(file: Pick<CatalogItem, "path">) {
  const parts = describeCatalogPath(file.path);
  return `${parts.title}${parts.year && !parts.episode ? ` (${parts.year})` : ""}${parts.episode ? ` ${parts.episode}` : ""}`;
}

/**
 * Library file counts for the match rate. Two one-row pages of the catalog
 * give the same counts as the Managed titles summary, without the title list.
 */
export function useMatchSummary(): { summary?: ManagedMatchSummary; isError: boolean } {
  const all = useQuery({ queryKey: ["admin", "catalog", "summary", "all"], queryFn: ({ signal }) => api.catalogPage({ pageSize: 1, signal }) });
  const open = useQuery({ queryKey: ["admin", "catalog", "summary", "unmatched"], queryFn: ({ signal }) => api.catalogPage({ pageSize: 1, match: "unmatched", signal }) });
  const summary = all.data && open.data ? { libraryFiles: all.data.total, matchedFiles: Math.max(0, all.data.total - open.data.total) } : undefined;
  return { summary, isError: all.isError || open.isError };
}

/** The row action reads the open file and the handler here, so the columns, and the buttons, stay mounted between renders. */
const MatchActionContext = createContext<{ activeFileId?: string | null; comparing?: boolean; onMatch: (file: CatalogItem) => void; onCompare?: (file: CatalogItem) => void }>({ onMatch: () => {} });

function MatchAction({ row }: { row: { original: CatalogItem } }) {
  const { activeFileId, comparing, onMatch, onCompare } = useContext(MatchActionContext);
  const item = row.original;
  const open = unmatchedFile(item);
  const match = <Button variant="default" size="xs" aria-pressed={!comparing && activeFileId === item.fileId} aria-label={`${open ? "Match" : "Change match of"} ${readableName(item)}`} onClick={() => onMatch(item)}>{open ? "Match" : "Change"}</Button>;
  if (!item.duplicateGroup || !onCompare) return match;
  return <span className="local-file-actions">
    {match}
    <Button variant="default" size="xs" aria-pressed={!!comparing && activeFileId === item.fileId} aria-label={`Compare copies of ${readableName(item)}`} onClick={() => onCompare(item)}>Compare</Button>
  </span>;
}

const FileCell = ({ row }: { row: { original: CatalogItem } }) => <FileName file={row.original} />;
const ImportedCell = ({ row }: { row: { original: CatalogItem } }) => new Date(row.original.importedAt).toLocaleDateString();

/**
 * The Files tab of Matching: the match rate, the retry and the catalog grid.
 * The grid always shows, by default as the queue of unmatched files.
 * `onMatch` opens the match pane, which the page owns.
 */
export function LocalCatalogFiles({ summary, view = "unmatched", onViewChange, activeFileId, comparing, onMatch, onCompare }: {
  readonly summary?: ManagedMatchSummary;
  /** From `?match=` in the address. The page owns it. */
  readonly view?: MatchingView;
  readonly onViewChange?: (view: MatchingView) => void;
  readonly activeFileId?: string | null;
  readonly comparing?: boolean;
  readonly onMatch: (file: CatalogItem) => void;
  /** Opens the comparison of a suspected duplicate with the file that stays. */
  readonly onCompare?: (file: CatalogItem) => void;
}) {
  const [explorer, setExplorer] = useState<ExplorerQuery>(initialExplorerQuery);
  // Start the new view on page one immediately, including navigation with Back.
  const [previousView, setPreviousView] = useState(view);
  if (previousView !== view) {
    setPreviousView(view);
    if (explorer.page !== 1) setExplorer({ ...explorer, page: 1 });
  }
  // The view and the filters decide which files are in the list. Rows of one
  // selection never stand in for another while it loads.
  const selection = `${view}|${explorer.filters.duplicate ?? ""}|${explorer.filters.quality ?? ""}|${explorer.filters.videoCodec ?? ""}|${explorer.filters.bluRayRemux ?? ""}`;
  const files = useQuery({
    queryKey: ["admin", "catalog", "files", selection, explorer],
    queryFn: ({ signal }) => api.catalogPage({ page: explorer.page, pageSize: explorer.pageSize, search: explorer.search, sort: explorer.sort, dir: explorer.desc ? "desc" : "asc", quality: explorer.filters.quality, videoCodec: explorer.filters.videoCodec, bluRayRemux: explorer.filters.bluRayRemux === "true", match: view === "all" ? undefined : view, duplicate: !!explorer.filters.duplicate, includeDuplicates: true, signal }),
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[3] === selection ? previous : undefined,
    // A page from before a match is not kept to show again.
    gcTime: 0,
  });
  const unmatched = summary ? summary.libraryFiles - summary.matchedFiles : 0;
  // A phone table keeps File and Action inside the screen; the other columns scroll.
  const narrow = useMediaQuery("(max-width: 40em)");
  const matchRef = useRef(onMatch);
  matchRef.current = onMatch;
  const compareRef = useRef(onCompare);
  compareRef.current = onCompare;
  const canCompare = !!onCompare;
  const action = useMemo(() => ({ activeFileId, comparing, onMatch: (file: CatalogItem) => matchRef.current(file), ...(canCompare ? { onCompare: (file: CatalogItem) => compareRef.current?.(file) } : {}) }), [activeFileId, comparing, canCompare]);
  const hasRemux = files.data?.items.some(item => item.bluRayRemux === true);
  const columns = useMemo(() => [
    { id: "path", header: "File", accessorKey: "path", size: narrow ? 180 : 340, meta: { rawCell: true }, cell: FileCell },
    // Second, so the action never sits past the right edge of a narrow table.
    { id: "match-action", header: "Action", enableHiding: false, enableResizing: false, size: 172, cell: MatchAction },
    { id: "match", header: "Match", accessorFn: (item: CatalogItem) => item.matched === undefined ? "" : item.matched ? "Matched" : "Unmatched", size: 100, meta: { compact: true } },
    { id: "quality", header: "Quality", accessorKey: "quality", size: 80, meta: { labelFilter: true, compact: true } },
    // The server does not sort files by codec.
    { ...codecColumn<CatalogItem>(item => codecLabel(item.videoCodec) ? item.videoCodec : undefined), enableSorting: false },
    ...remuxColumn<CatalogItem>(hasRemux),
    { id: "importedAt", header: "Imported", accessorKey: "importedAt", size: 100, cell: ImportedCell },
  ] satisfies ColumnDef<CatalogItem, unknown>[], [narrow, hasRemux]);
  return <div className="local-files">
    {summary && summary.libraryFiles > 0 ? <section className="library-match" data-testid="library-match" aria-label="Library matching">
      <p className="library-match__rate">
        <strong>{matchedPercent(summary.matchedFiles, summary.libraryFiles)}</strong> of library files matched ({summary.matchedFiles.toLocaleString()} of {summary.libraryFiles.toLocaleString()})
      </p>
      <RetryMatching unmatched={unmatched} />
    </section> : null}
    {files.isError ? <Alert color="red" title="Files did not load">
      <Group gap="sm">{files.error.message}<Button size="xs" variant="default" loading={files.isFetching} onClick={() => void files.refetch()}>Retry</Button></Group>
    </Alert> : null}
    {/* Its own row, so the grid toolbar keeps one row on a desktop. */}
    <SegmentedSwitch aria-label="Files to show" className="local-files__views" fullWidth={narrow} value={view} data={VIEWS} onChange={value => { if (isMatchingView(value)) onViewChange?.(value); }} />
    <MatchActionContext.Provider value={action}>
    <DenseGrid testId="local-files-grid" ariaLabel="local files" data={files.data?.items ?? []} total={files.data?.total ?? 0} onQueryChange={setExplorer} loading={files.isFetching} defaultView="list"
      paginationResetKey={view}
      emptyMessage={summary?.libraryFiles === 0 ? EMPTY.all : EMPTY[view]}
      filters={[
        { id: "duplicate", label: "Duplicates", options: DUPLICATE_OPTIONS },
        { id: "quality", label: "Quality", options: ["2160p", "1080p", "720p", "480p"].map(value => ({ value, label: value })) },
        ...codecFilter(["hevc", "h264"]),
        ...remuxFilter(["true"]),
      ]}
      columns={columns}
    />
    </MatchActionContext.Provider>
  </div>;
}

/**
 * The match rate on Managed titles, with one link to the files that still
 * need a title. Matching itself happens on the Matching page.
 */
export function MatchSummaryLink({ summary }: { readonly summary?: ManagedMatchSummary }) {
  if (!summary || summary.libraryFiles <= 0) return null;
  const unmatched = Math.max(0, summary.libraryFiles - summary.matchedFiles);
  return <p className="library-match library-match__summary" data-testid="library-match">
    <span><strong>{matchedPercent(summary.matchedFiles, summary.libraryFiles)}</strong> of library files matched ({summary.matchedFiles.toLocaleString()} of {summary.libraryFiles.toLocaleString()})</span>
    {unmatched > 0
      ? <a className="tantalar-text-link" href={matchingHref({ match: "unmatched" })}>Match {count(unmatched, "unmatched file")}</a>
      : <a className="tantalar-text-link" href={matchingHref()}>Open Matching</a>}
  </p>;
}

function FileName({ file }: { file: CatalogItem }) {
  const parts = describeCatalogPath(file.path);
  return <div className="local-file-name">
    <span className="local-file-name__title">
      <span>{parts.title}{parts.year && !parts.episode ? ` (${parts.year})` : ""}</span>
      {parts.episode ? <span className="local-file-name__episode">{parts.episode}</span> : null}
      <VersionBadge {...file} />
      {file.duplicateGroup ? <span className="tantalar-metadata-tag" data-tone="warning">Suspected duplicate</span> : null}
    </span>
    {/* The full path stays in the page for copy and screen readers. A narrow table cuts it with an ellipsis. */}
    <span className="local-file-name__path" title={file.path} translate="no">{file.path}</span>
  </div>;
}

/**
 * "Retry automatic matching". The retry
 * runs on the server, so its progress survives a page reload. When it ends,
 * the counts and the file list load again.
 */
function RetryMatching({ unmatched }: { unmatched: number }) {
  const client = useQueryClient();
  const status = useCatalogRematch(false);
  const start = useMutation({
    mutationFn: () => api.startCatalogRematch(),
    onSuccess: async next => {
      // A slow status request from before the click must not overwrite the new run.
      await client.cancelQueries({ queryKey: REMATCH_KEY });
      client.setQueryData(REMATCH_KEY, next);
      // A small retry can end before the server answers.
      if (next.state === "completed" || next.state === "failed") rematchEnded(client, next);
    },
  });
  const running = status.data?.state === "running";
  if (unmatched <= 0 && !running) return <RetryProgress status={status.data} />;
  return <div className="library-match__retry">
    <Group gap="sm" wrap="wrap">
      <Button size="sm" onClick={() => start.mutate()} loading={start.isPending} disabled={running}>
        {running ? "Retry is running" : "Retry automatic matching"}
      </Button>
    </Group>
    <Text size="sm" c="dimmed" className="library-match__scope">
      Checks the unmatched files of enabled libraries again. No file is moved, renamed or downloaded.
    </Text>
    <RetryProgress status={status.data} updatedAt={status.dataUpdatedAt} failed={status.isError} />
    {start.isError ? <Alert color="red" title="The retry did not start">{start.error.message}</Alert> : null}
    {status.isError && !running ? <Text size="sm" c="dimmed" role="status">The retry status could not load. {status.error.message}</Text> : null}
  </div>;
}

function CurrentCheck({ status, updatedAt, failed }: { status: CatalogRematchStatus; updatedAt: number; failed: boolean }) {
  const stage = useRematchStage(status, updatedAt, failed);
  if (!stage) {
    return <Text size="sm" role="status">No recent update from the server. Showing the last counts.</Text>;
  }
  return <div className="library-match__current">
    <Loader size={14} aria-hidden="true" />
    <Text size="sm">{stage}</Text>
    {status.fileName ? <Text size="sm" c="dimmed" title={status.fileName} translate="no" truncate>{status.fileName}</Text> : null}
  </div>;
}

function RetryProgress({ status, updatedAt = 0, failed = false }: { status?: CatalogRematchStatus; updatedAt?: number; failed?: boolean }) {
  if (!status || status.state === "idle") return null;
  const counts = `${count(status.matched, "file")} matched, ${count(status.errors, "error")}`;
  if (status.state === "running") {
    const percent = status.total > 0 ? Math.min(100, (status.checked * 100) / status.total) : 0;
    return <div className="library-match__progress">
      <Text size="sm" role="status">Checked {status.checked.toLocaleString()} of {count(status.total, "file")}. {counts}.</Text>
      <Progress value={percent} size={6} aria-label="Retry progress" />
      <CurrentCheck status={status} updatedAt={updatedAt} failed={failed} />
    </div>;
  }
  if (status.state === "failed") {
    return <Alert color="red" title="The retry stopped">{status.message || "The retry stopped before it checked every file."} {counts} before it stopped.</Alert>;
  }
  return <Text size="sm" role="status">
    Last retry: {status.matched.toLocaleString()} of {count(status.total, "file")} matched{status.errors ? `, ${count(status.errors, "error")}` : ""}.{status.message ? ` ${status.message}` : ""}
  </Text>;
}

/**
 * Match one file, or every unmatched episode of its show with one series
 * choice. The show option shows only when the server finds more than one
 * unmatched file and the group has no scope risk.
 */
export function MatchFile({ file, initialSingle, onClose, onMatched }: { file: CatalogItem; initialSingle?: boolean; onClose: () => void; onMatched: (message: string, warning?: boolean) => void }) {
  const target = identifyTargetFromPath(file);
  const parts = describeCatalogPath(file.path);
  const codec = codecLabel(file.videoCodec);
  const [error, setError] = useState("");
  const offerShow = target.kind === "series" && unmatchedFile(file);
  // A file link from the group results opens just that file, even if other files still need attention.
  const [choice, setChoice] = useState<"show" | "file" | "only" | undefined>(initialSingle ? "file" : undefined);
  const group = useSeriesGroup(file.fileId, true, offerShow);
  const list = group.data?.files ?? [];
  const job = latestFor(useSeriesMatches(), file.fileId, list);
  const blocked = list.length > 1 ? unmatchedGroupBlock(list) : null;
  // Reopening can return an old group while the current files load. An explicit
  // single-file choice during that lookup must survive the response.
  const waiting = offerShow && !choice && (group.isPending || (group.isFetching && !group.isFetchedAfterMount));
  const canChoose = offerShow && !waiting && choice !== "only" && group.isSuccess && list.length > 1 && !blocked;
  const mode = waiting ? "pending" : canChoose && choice !== "file" ? "show" : "file";
  // A file opened from a link refreshes as matched before the group result arrives.
  if ((offerShow || job?.variables?.unmatchedOnly) && (job?.status === "pending" || job?.status === "success")) {
    return <SeriesGroupScope fileId={file.fileId} query={target.query} unmatchedOnly scope={group} onDone={onClose} />;
  }
  return <Stack gap="md">
    <dl className="tantalar-series-scope" aria-label="File">
      <div><dt>File</dt><dd translate="no">{parts.fileName}</dd></div>
      <div><dt>Folder</dt><dd translate="no">{parts.folder || "/"}</dd></div>
      <div><dt>Status</dt><dd>{unmatchedFile(file) ? "Unmatched" : "Matched"}{file.quality && file.quality !== "unknown" ? `, ${file.quality}` : ""}{codec ? <>, <CodecTag value={file.videoCodec} /></> : null}{file.bluRayRemux ? `, ${REMUX_LABEL}` : ""}</dd></div>
    </dl>
    {mode === "pending" ? <Group gap="sm" justify="space-between" wrap="wrap">
      <Text size="sm" c="dimmed" role="status">Looking for other unmatched episodes of this show…</Text>
      <Button size="xs" variant="default" onClick={() => setChoice("only")}>Match only this file</Button>
    </Group> : null}
    {canChoose ? <SegmentedSwitch fullWidth value={mode} onChange={value => { setChoice(value as "show" | "file"); setError(""); }}
      aria-label="What to match"
      data={[{ value: "show", label: `All ${list.length} files` }, { value: "file", label: "This file only" }]} /> : null}
    {mode === "file" && offerShow && blocked ? <Text size="sm" c="dimmed">{blocked.replace("Match the files one at a time.", "Only this file can be matched here.")}</Text> : null}
    {mode === "show" ? <SeriesGroupScope fileId={file.fileId} query={target.query} unmatchedOnly scope={group} onDone={onClose} /> : null}
    {mode === "file" ? <>
      <IdentifyFileForm target={target} autoFocus={!canChoose}
        onMatched={(candidate, result) => onMatched(result.additionalCopy
          ? `Kept both files. ${readableName(file)} is now a second copy of ${candidate.title}.`
          : `Matched ${readableName(file)} to ${candidate.title}.`)}
        onError={setError} onFileRemoved={onMatched} />
      {error ? <Alert color="red" title="The file was not matched">{error}</Alert> : null}
    </> : null}
    <PaneFooter><Button variant="default" onClick={onClose}>Close</Button></PaneFooter>
  </Stack>;
}
