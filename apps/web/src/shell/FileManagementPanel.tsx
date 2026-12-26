/**
 * File issues and renames for one library. The matching page supplies the
 * tab, and can open the rename tab in a side pane for chosen managed titles.
 *
 * - Issues come from catalog metadata, so the list loads without a disk scan.
 * - Suspected duplicates: Compare (in Matching) moves one chosen file to the recycle bin after a confirmation. Nothing is removed automatically or in bulk.
 * - Every rename goes through a preview. Only the files the user selects are
 *   renamed, and a supplied scope (files or titles) is never widened.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMediaQuery } from "@mantine/hooks";
import { Alert, Anchor, Button, Group, Loader, Select, Stack, Switch, Text, TextInput } from "@mantine/core";
import { api, type FileIssue, type FileIssueKind, type FileIssuesPage, type FileMaintenancePreview, type FilePreviewScope, type JobRun, type RenameSettings } from "../api";
import { DenseGrid, initialExplorerQuery, type ExplorerQuery } from "../admin/DenseGrid";
import type { ColumnDef } from "@tanstack/react-table";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Disclosure } from "../components/Disclosure";
import {
  DEFAULT_RENAME_TIME, EXAMPLE_EPISODE, EXAMPLE_MOVIE, ISSUE_LABELS, ISSUE_ORDER, MAX_PREVIEW_FILES, MAX_PREVIEW_TITLES, PLACEHOLDERS, RUNS_HREF,
  canApplyItem, canFixIssue, changes, fileStem, importOnlyPlaceholders, pageCount, plural, schemeProblems, splitPath, titleLibraryIds, titlesForLibrary, validTime,
  type ManagedTitleRef,
} from "./file-management-model";
import "./file-management.css";

export interface FileManagementPanelProps {
  readonly tab: "issues" | "rename";
  /** Managed titles to rename. The preview then covers only their files. */
  readonly titles?: readonly ManagedTitleRef[];
  /** Opens matching for one file, for example to review a suspected duplicate. */
  readonly onMatch?: (fileId: string) => void;
  /** Opens the comparison of a suspected duplicate with the file that stays. */
  readonly onCompare?: (fileId: string) => void;
  /** The library to show first, for example from a link on Jobs. */
  readonly initialLibraryId?: string;
}

const SCHEMES_KEY = ["naming", "schemes"] as const;
const settingsKey = (libraryId: string) => ["jobs", "rename-settings", libraryId] as const;

export function FileManagementPanel({ tab, titles, onMatch, onCompare, initialLibraryId }: FileManagementPanelProps) {
  const libraries = useQuery({ queryKey: ["libraries"], queryFn: api.libraries });
  const titleLibraries = titles ? titleLibraryIds(titles) : null;
  const choices = (libraries.data?.libraries ?? []).filter(library => library.enabled && (!titleLibraries || titleLibraries.includes(library.id)));
  const [chosenLibraryId, setLibraryId] = useState<string | null>(initialLibraryId ?? null);
  // One library is the only sensible choice, and chosen titles start in the library of the first title.
  const libraryId = choices.some(l => l.id === chosenLibraryId) ? chosenLibraryId
    : choices.length === 1 ? choices[0]!.id
    : titleLibraries ? (choices.find(l => l.id === titleLibraries[0])?.id ?? null) : null;
  const library = choices.find(l => l.id === libraryId) ?? null;
  const schemes = useQuery({ queryKey: SCHEMES_KEY, queryFn: api.namingSchemes });
  const settings = useQuery({ queryKey: settingsKey(libraryId ?? ""), queryFn: ({ signal }) => api.renameSettings(libraryId!, signal), enabled: Boolean(libraryId), retry: false });
  const [chosenScheme, setScheme] = useState<string | null>(null);
  // The library's saved daily scheme is the best first guess.
  const scheme = chosenScheme ?? settings.data?.scheme ?? "default";
  const schemeNames = [...new Set([...(schemes.data?.schemes.map(s => s.name) ?? ["default"]), scheme])];

  if (libraries.isPending) return <Text role="status" aria-busy="true" size="sm" c="dimmed">Loading libraries…</Text>;
  if (libraries.isError) {
    return <Alert color="red" title="Libraries unavailable" role="alert">
      <Group gap="sm"><Text size="sm">{libraries.error.message}</Text><Button variant="default" size="compact-sm" onClick={() => void libraries.refetch()}>Retry</Button></Group>
    </Alert>;
  }
  if (!choices.length) {
    return <Stack gap="xs" className="file-management__empty" data-testid="file-management-no-library">
      <Text fw={500}>{titles ? "No enabled library holds these titles" : "No enabled libraries"}</Text>
      <Text size="sm" c="dimmed" maw="65ch">
        {titles ? "Enable the library that holds these titles to rename their files." : "File management works on enabled libraries only. Enable a library to review and rename its files."}
      </Text>
      <Group><Button component="a" href="#/admin/media/libraries" variant="default" size="compact-sm">Open Libraries</Button></Group>
    </Stack>;
  }

  return <div className="file-management" data-testid={`file-management-${tab}`}>
    <Group align="end" gap="sm" className="file-management__scope">
      <Select label="Library" placeholder="Choose a library" value={libraryId} data={choices.map(l => ({ value: l.id, label: l.name }))}
        onChange={id => { setLibraryId(id); setScheme(null); }} allowDeselect={false} searchable={choices.length > 6} w={220} />
      <Select label="Naming scheme" value={scheme} data={schemeNames} onChange={value => setScheme(value ?? "default")} allowDeselect={false} w={180}
        disabled={!libraryId} />
    </Group>
    {!libraryId || !library ? <Text size="sm" data-testid="file-management-hint">Choose a library to see its files.</Text>
      // The saved daily scheme is the first choice, so wait for it before loading files under a scheme.
      : settings.isPending && !chosenScheme ? <Text size="sm" c="dimmed" role="status" aria-busy="true">Loading the library's naming scheme…</Text>
      : tab === "issues"
        ? <FileIssues key={`${libraryId}:${scheme}`} libraryId={libraryId} libraryName={library.name} scheme={scheme} onMatch={onMatch} onCompare={onCompare} />
        : <RenameTab key={libraryId} libraryId={libraryId} libraryName={library.name} scheme={scheme} titles={titles} settings={settings.data} settingsError={settings.error} />}
  </div>;
}

/* ---------- File issues ---------- */

function FileIssues({ libraryId, libraryName, scheme, onMatch, onCompare }: {
  libraryId: string; libraryName: string; scheme: string; onMatch?: (fileId: string) => void; onCompare?: (fileId: string) => void;
}) {
  const [explorer, setExplorer] = useState<ExplorerQuery>(initialExplorerQuery);
  const [issue, setIssue] = useState<FileIssueKind | null>(null);
  const [group, setGroup] = useState<{ id: string; name: string } | null>(null);
  // A filter change starts the grid again on page one and keeps the search.
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [fixScope, setFixScope] = useState<string[] | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!fixScope) return;
    previewHeading.current?.focus({ preventScroll: true });
    previewHeading.current?.scrollIntoView?.({ block: "center" });
  }, [fixScope]);
  const sort = explorer.sort === "fix" ? "destination" : explorer.sort === "file" ? "source" : undefined;
  const issues = useQuery({
    queryKey: ["admin", "file-issues", libraryId, scheme, issue, group?.id, explorer],
    queryFn: ({ signal }) => api.fileIssues({ libraryId, scheme, page: explorer.page, pageSize: explorer.pageSize, search: explorer.search || undefined, ...(sort ? { sort, dir: explorer.desc ? "desc" : "asc" } : {}), ...(issue ? { issue } : {}), ...(group ? { duplicateGroup: group.id } : {}) }, signal),
    placeholderData: keepPreviousData,
  });
  const [counts, setCounts] = useState<FileIssuesPage["counts"] | null>(null);
  useEffect(() => { if (issues.data) setCounts(issues.data.counts); }, [issues.data]);
  const restart = (next: Partial<ExplorerQuery>, nextIssue: FileIssueKind | null, nextGroup: { id: string; name: string } | null = null) => {
    setIssue(nextIssue);
    setGroup(nextGroup);
    setExplorer(current => ({ ...current, ...next, page: 1 }));
    setSelected(new Set());
    setRevision(value => value + 1);
  };
  // The group id finds copies with different names. Older servers send no id, so the file name is the search.
  const showCopies = (row: FileIssue) => row.duplicateGroup
    ? restart({ search: "", filters: {} }, "duplicate", { id: row.duplicateGroup, name: splitPath(row.source).name })
    : restart({ search: fileStem(row.destination || row.source), filters: {} }, "duplicate");
  const issueColumns = useMemo<ColumnDef<FileIssue, unknown>[]>(() => [
        { id: "file", header: "File", accessorKey: "source", size: 320, meta: { rawCell: true }, cell: ({ row }) => <PathCell path={row.original.source} /> },
        { id: "fix", header: "Proposed path", accessorKey: "destination", size: 320, meta: { rawCell: true }, cell: ({ row }) => <FixCell issue={row.original} /> },
        { id: "issues", header: "Issues", accessorFn: row => row.issues.map(kind => ISSUE_LABELS[kind]).join(", "), size: 170, enableSorting: false, meta: { rawCell: true },
          cell: ({ row }) => <span className="file-issues__kinds">{row.original.issues.map(kind => <span key={kind} className="file-issues__kind" data-kind={kind}>{ISSUE_LABELS[kind]}</span>)}</span> },
        { id: "review", header: "Review", enableSorting: false, enableHiding: false, size: 300, meta: { rawCell: true }, cell: ({ row }) => row.original.issues.includes("duplicate")
          ? <Group gap={4} wrap="wrap">
            {onCompare ? <Button size="compact-xs" variant="default" aria-label={`Compare copies of ${splitPath(row.original.source).name}`} onClick={() => onCompare(row.original.fileId)}>Compare</Button> : null}
            {onMatch ? <Button size="compact-xs" variant="default" aria-label={`Review the match of ${splitPath(row.original.source).name}`} onClick={() => onMatch(row.original.fileId)}>Review match</Button> : null}
            <Button size="compact-xs" variant="subtle" aria-label={`Show copies of ${splitPath(row.original.source).name}`} onClick={() => showCopies(row.original)}>Show copies</Button>
          </Group> : null },
  ], [onMatch, onCompare]);
  // Phones show each file as a list entry, so the proposed path stays on screen.
  const narrow = useMediaQuery("(max-width: 40em)", undefined, { getInitialValueInEffect: false });
  const pageIds = (issues.data?.items ?? []).map(item => item.fileId);
  const chosen = [...selected].filter(id => pageIds.includes(id));
  const noIssues = counts && !counts.duplicate && !counts.misplaced && !counts.name;

  return <Stack gap="md">
    <div className="file-issues__filter" role="group" aria-label="Show files with">
      <FilterButton pressed={issue === null} onClick={() => restart({}, null)}>All issues</FilterButton>
      {ISSUE_ORDER.map(kind => <FilterButton key={kind} pressed={issue === kind} onClick={() => restart({}, kind)} count={counts?.[kind]}>{ISSUE_LABELS[kind]}</FilterButton>)}
    </div>
    {group ? <Group gap="sm" className="file-issues__group" data-testid="file-issues-group">
      <Text size="sm">Copies of <span translate="no">{group.name}</span></Text>
      <Button variant="subtle" size="compact-sm" onClick={() => restart({}, "duplicate")}>Show all duplicates</Button>
    </Group> : null}
    <Text size="sm" c="dimmed" maw="72ch">
      Checked against the {scheme} scheme from catalog records, without a disk scan. Suspected duplicates are files of the same title and version, or files imported from the same content with the same version. Compare shows both files and can move one chosen file to the recycle bin after you confirm. Nothing is removed automatically.
    </Text>
    {issues.isError ? <Alert color="red" title="File issues unavailable" role="alert">
      <Group gap="sm"><Text size="sm">{issues.error.message}</Text><Button variant="default" size="compact-sm" onClick={() => void issues.refetch()}>Retry</Button></Group>
    </Alert> : null}
    {!issues.isError && noIssues && !issue && !group && !explorer.search && issues.data?.total === 0 ? <Text size="sm" maw="72ch" data-testid="file-issues-clear">
      No issues found in the files Tantalar could check in {libraryName}. Files without a match or without full catalog details are not checked. Match them under Files first.
    </Text> : null}
    <DenseGrid key={revision} initialQuery={revision ? explorer : undefined} testId="file-issues" ariaLabel={`File issues in ${libraryName}`}
      data={issues.data?.items ?? []} total={issues.data?.total ?? 0} loading={issues.isFetching && !issues.data} onQueryChange={setExplorer} defaultView={narrow ? "list" : "details"}
      emptyMessage={issues.isError ? "File check unavailable." : issue ? "No files with this issue." : "No files need attention."}
      rowTestId={row => `file-issue-${row.fileId}`}
      selection={{
        rowId: row => row.fileId, selected, onChange: setSelected, canSelect: canFixIssue, rowLabel: row => splitPath(row.source).name,
        actions: <Button size="compact-sm" disabled={!chosen.length || chosen.length > MAX_PREVIEW_FILES} onClick={() => setFixScope(chosen)}>Preview {plural(chosen.length, "fix", "fixes")}</Button>,
      }}
      columns={issueColumns}
    />
    {fixScope ? <section className="file-management__section" aria-labelledby="file-issues-fix">
      <Group justify="space-between" gap="sm">
        <h3 ref={previewHeading} tabIndex={-1} id="file-issues-fix" className="file-management__heading">Fix {plural(fixScope.length, "file")}</h3>
        <Button variant="subtle" size="compact-sm" onClick={() => setFixScope(null)}>Close preview</Button>
      </Group>
      <RenamePreview key={fixScope.join(",")} libraryId={libraryId} libraryName={libraryName} scheme={scheme} scope={{ fileIds: fixScope }} autoLoad
        onApplied={() => setSelected(new Set())} />
    </section> : null}
  </Stack>;
}

function FilterButton({ pressed, onClick, count, children }: { pressed: boolean; onClick: () => void; count?: number; children: ReactNode }) {
  return <button type="button" className="file-issues__filter-button" aria-pressed={pressed} onClick={onClick}>
    <span>{children}</span>{count === undefined ? null : <span className="file-issues__count">{count.toLocaleString()}</span>}
  </button>;
}

function PathCell({ path, compare }: { path: string; compare?: string }) {
  const { folder, name } = splitPath(path);
  const other = compare === undefined ? null : splitPath(compare);
  return <span className="file-path" title={path} translate="no">
    <span className="file-path__name" data-changed={other ? other.name !== name || undefined : undefined}>{name}</span>
    <span className="file-path__folder" data-changed={other ? other.folder !== folder || undefined : undefined}>{folder ? `${folder}/` : "Library folder"}</span>
  </span>;
}

function FixCell({ issue }: { issue: FileIssue }) {
  if (issue.error) return <Text size="sm" c="var(--tantalar-color-danger)">{issue.error}</Text>;
  if (issue.issues.includes("duplicate") && !canFixIssue(issue)) return <span className="file-path__note">Review only</span>;
  if (issue.source === issue.destination) return <span className="file-path__note">No change</span>;
  return <PathCell path={issue.destination} compare={issue.source} />;
}

/* ---------- Rename ---------- */

function RenameTab({ libraryId, libraryName, scheme, titles, settings, settingsError }: {
  libraryId: string; libraryName: string; scheme: string; titles?: readonly ManagedTitleRef[]; settings?: RenameSettings; settingsError: Error | null;
}) {
  if (titles) {
    const { known, unsure, noFiles } = titlesForLibrary(titles, libraryId);
    const inLibrary = [...known, ...unsure];
    const names = inLibrary.slice(0, 3).map(t => t.title).join(", ");
    const ref = ({ kind, id }: ManagedTitleRef) => ({ kind, id });
    return <Stack gap="md">
      <Text size="sm" data-testid="rename-title-scope">
        {inLibrary.length
          ? <>Renames files of {plural(inLibrary.length, "title")} in {libraryName}: {names}{inLibrary.length > 3 ? `, and ${inLibrary.length - 3} more` : ""}. Series include all their episodes. Other files stay as they are.</>
          : <>None of the chosen titles have files in {libraryName}.</>}
      </Text>
      {noFiles.length ? <Text size="sm" c="dimmed" data-testid="rename-title-skipped">
        Left out, no local files: {noFiles.slice(0, 3).map(t => t.title).join(", ")}{noFiles.length > 3 ? `, and ${noFiles.length - 3} more` : ""}.
      </Text> : null}
      {inLibrary.length > MAX_PREVIEW_TITLES
        ? <Alert color="yellow" title="Too many titles">Choose {MAX_PREVIEW_TITLES} titles or fewer. You chose {inLibrary.length.toLocaleString()}.</Alert>
        : inLibrary.length
          ? <RenamePreview key={`${scheme}:${inLibrary.map(t => t.id).join(",")}`} libraryId={libraryId} libraryName={libraryName} scheme={scheme} autoLoad
            scope={{ titles: inLibrary.map(ref) }}
            narrowOnFailure={unsure.length && known.length ? { scope: { titles: known.map(ref) }, note: `The preview left out ${plural(unsure.length, "title")} with no known library, because the first preview failed` } : undefined} />
          : null}
    </Stack>;
  }
  return <Stack gap="xl">
    <section className="file-management__section" aria-labelledby="rename-library">
      <h3 id="rename-library" className="file-management__heading">Rename files in {libraryName}</h3>
      <RenamePreview key={scheme} libraryId={libraryId} libraryName={libraryName} scheme={scheme} scope={{}} />
    </section>
    <DailyRename libraryId={libraryId} libraryName={libraryName} saved={settings} loadError={settingsError} />
    <NamingSchemes />
  </Stack>;
}

type PreviewState = { status: "idle" } | { status: "loading" } | { status: "failed"; error: string } | { status: "ready"; preview: FileMaintenancePreview };

/**
 * One page of up to 100 files. The user selects the safe changes to apply.
 * Files with errors or no change cannot be selected.
 */
function RenamePreview({ libraryId, libraryName, scheme, scope: fullScope, autoLoad = false, onApplied, narrowOnFailure }: {
  libraryId: string; libraryName: string; scheme: string; scope: FilePreviewScope; autoLoad?: boolean; onApplied?: () => void;
  /** A smaller scope to try once when the full scope fails, for example without titles of unknown library. */
  narrowOnFailure?: { scope: FilePreviewScope; note: string };
}) {
  const [narrowed, setNarrowed] = useState<string | null>(null);
  const scope = narrowed && narrowOnFailure ? narrowOnFailure.scope : fullScope;
  const client = useQueryClient();
  const [page, setPage] = useState(1);
  const [state, setState] = useState<PreviewState>({ status: "idle" });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const preview = state.status === "ready" ? state.preview : null;
  const items = preview?.items ?? [];
  const safe = items.filter(canApplyItem);
  const chosen = safe.filter(item => selected.has(item.fileId));
  const errors = items.filter(item => item.error).length;
  const pages = preview ? pageCount(preview.total, items.length) : null;
  const scoped = Boolean(scope.fileIds || scope.titles);
  const narrow = useMediaQuery("(max-width: 40em)", undefined, { getInitialValueInEffect: false });
  const previewColumns = useMemo<ColumnDef<FileMaintenancePreview["items"][number], unknown>[]>(() => [
          { id: "source", header: "Current path", accessorKey: "source", size: 330, meta: { rawCell: true }, cell: ({ row }) => <PathCell path={row.original.source} /> },
          { id: "destination", header: "New path", accessorKey: "destination", size: 330, meta: { rawCell: true }, cell: ({ row }) => changes(row.original)
            ? <PathCell path={row.original.destination} compare={row.original.source} /> : <span className="file-path__note">{row.original.error ? "No new path" : "Already correct"}</span> },
          { id: "result", header: "Result", accessorFn: item => item.error ?? (changes(item) ? "Rename" : "No change"), size: 200, meta: { rawCell: true },
            cell: ({ row }) => row.original.error ? <Text size="sm" c="var(--tantalar-color-danger)">{row.original.error}</Text> : <span className="file-path__note">{changes(row.original) ? "Rename" : "No change"}</span> },
  ], []);

  async function load(nextPage: number) {
    setPage(nextPage); setSelected(new Set()); setApplyError(null); setState({ status: "loading" });
    try {
      const result = await api.filePreview({ libraryId, kind: "rename", scheme, page: nextPage, ...scope });
      setState({ status: "ready", preview: result });
    } catch (error) {
      if (narrowOnFailure && !narrowed) {
        // Try once with the smaller scope. It only removes titles, so it never widens the choice.
        const reason = (error as Error).message;
        try {
          const preview = await api.filePreview({ libraryId, kind: "rename", scheme, page: nextPage, ...narrowOnFailure.scope });
          setNarrowed(reason);
          setState({ status: "ready", preview });
        } catch (second) { setState({ status: "failed", error: (second as Error).message }); }
        return;
      }
      setState({ status: "failed", error: (error as Error).message });
    }
  }
  // A preview creates a stored plan. Start only one per mounted scope, even under StrictMode.
  const started = useRef(false);
  useEffect(() => {
    if (!autoLoad || started.current) return;
    started.current = true;
    void load(1);
  }, [autoLoad]);

  async function apply() {
    if (!preview || !chosen.length) return;
    setApplying(true); setApplyError(null);
    try {
      const result = await api.applyFilePreview(preview.token, chosen.map(item => item.fileId));
      setRunId(result.runId); setConfirming(false); setState({ status: "idle" }); setSelected(new Set());
      void client.invalidateQueries({ queryKey: ["jobs"] });
      onApplied?.();
    } catch (error) { setApplyError((error as Error).message); }
    finally { setApplying(false); }
  }

  return <Stack gap="sm" className="rename-preview">
    {runId ? <RunStatus libraryId={libraryId} runId={runId} /> : null}
    {narrowed && narrowOnFailure ? <Alert color="yellow" title="Some titles were left out" data-testid="rename-narrowed">{narrowOnFailure.note}: {narrowed}</Alert> : null}
    <Group gap="sm" align="center" wrap="wrap">
      <Button variant={preview ? "default" : "filled"} loading={state.status === "loading"} onClick={() => void load(page)}>
        {preview || runId ? "Preview again" : "Preview"}
      </Button>
      {pages && pages > 1 ? <Group gap={4} role="group" aria-label="Preview batches" wrap="nowrap">
        <Button variant="default" size="sm" disabled={page <= 1 || state.status === "loading"} onClick={() => void load(page - 1)}>Previous</Button>
        <Text size="sm" className="rename-preview__page" aria-live="polite">Batch {page} of {pages}</Text>
        <Button variant="default" size="sm" disabled={page >= pages || state.status === "loading"} onClick={() => void load(page + 1)}>Next</Button>
      </Group> : null}
    </Group>
    {state.status === "idle" && !runId ? <Text size="sm" c="dimmed" maw="72ch">
      {scoped ? "Builds a preview for the chosen files only." : `Builds a preview of ${libraryName} in batches of 100 files.`} Nothing changes until you select files and rename them. A preview expires after 24 hours.
    </Text> : null}
    {state.status === "loading" ? <Text size="sm" role="status" aria-busy="true">Building the preview…</Text> : null}
    {state.status === "failed" ? <Alert color="red" title="Preview failed" role="alert">
      <Group gap="sm"><Text size="sm">{state.error}</Text><Button variant="default" size="compact-sm" onClick={() => void load(page)}>Retry</Button></Group>
    </Alert> : null}
    {preview ? <>
      <Text size="sm" role="status" className="rename-preview__summary" data-testid="rename-preview-summary">
        {preview.total !== undefined ? `${plural(preview.total, "file")} in scope. ` : ""}
        This batch: {plural(safe.length, "change")}, {plural(items.length - safe.length - errors, "file")} already correct{errors ? `, ${plural(errors, "error")}` : ""}.
      </Text>
      {items.length ? <DenseGrid testId="rename-preview" ariaLabel="Rename preview" data={items} pagination={false} defaultView={narrow || scope.titles ? "list" : "details"}
        rowTestId={item => `rename-item-${item.fileId}`}
        selection={{
          rowId: item => item.fileId, selected, onChange: setSelected, canSelect: canApplyItem, rowLabel: item => splitPath(item.source).name, busy: applying,
          actions: <Button size="compact-sm" disabled={!chosen.length} onClick={() => { setApplyError(null); setConfirming(true); }}>Rename {plural(chosen.length, "file")}</Button>,
        }}
        columns={previewColumns} /> : <Text size="sm" data-testid="rename-preview-empty">No files in this batch.</Text>}
      {safe.length && !chosen.length ? <Text size="sm" c="dimmed">Select the files to rename. Use the checkbox in the header to select every safe change in this batch.</Text> : null}
    </> : null}
    <ConfirmDialog opened={confirming} title={`Rename ${plural(chosen.length, "file")}?`} confirmLabel={`Rename ${plural(chosen.length, "file")}`} destructive={false}
      busy={applying} error={applyError} onCancel={() => setConfirming(false)} onConfirm={() => void apply()}>
      <Stack gap="xs">
        <Text size="sm">Tantalar moves the selected files in {libraryName} to their new paths under the {scheme} scheme. Files you did not select stay where they are.</Text>
        <Text size="sm" c="dimmed">The rename runs as a job. Its result shows in Runs.</Text>
      </Stack>
    </ConfirmDialog>
  </Stack>;
}

const RUN_DONE = new Set(["succeeded", "failed", "partial", "blocked", "skipped", "interrupted"]);

function RunStatus({ libraryId, runId }: { libraryId: string; runId: string }) {
  const client = useQueryClient();
  const jobKey = `core.library.${libraryId}::rename`;
  const runs = useQuery({
    queryKey: ["jobs", "runs", "file-rename", jobKey],
    queryFn: () => api.jobRuns(`?${new URLSearchParams({ jobKey, page: "1", pageSize: "10", sort: "startedAt", desc: "true" })}`),
    refetchInterval: query => { const run = query.state.data?.runs.find(r => r.id === runId); return run && RUN_DONE.has(run.state) ? false : 2000; },
  });
  const run: JobRun | undefined = runs.data?.runs.find(r => r.id === runId);
  const finished = !!run && RUN_DONE.has(run.state);
  useEffect(() => {
    if (!finished) return;
    void client.invalidateQueries({ queryKey: ["admin"] });
    void client.invalidateQueries({ queryKey: ["library"] });
  }, [client, finished, runId]);
  const link = <Anchor href={RUNS_HREF} size="sm">Open Runs</Anchor>;
  if (runs.isError && !finished) return <Alert color="yellow" title="Rename status unavailable">{runs.error.message} {link}</Alert>;
  if (!run || !finished) {
    return <div className="rename-run" role="status" data-testid="rename-run">
      <Loader size={14} aria-hidden="true" />
      <Text size="sm">{run?.state === "running" ? "Renaming files…" : "Rename queued. Waiting for the job to start…"}</Text>
      {link}
    </div>;
  }
  if (run.state === "succeeded") {
    return <div className="rename-run" role="status" data-testid="rename-run"><Text size="sm">Rename finished. {run.outcome ?? ""}</Text>{link}</div>;
  }
  return <Alert color={run.state === "partial" || run.state === "skipped" ? "yellow" : "red"} title={run.state === "partial" ? "Some files were not renamed" : "The rename did not finish"} data-testid="rename-run">
    <Stack gap={4}><Text size="sm">{run.error ?? run.outcome ?? "No details."}</Text>{link}</Stack>
  </Alert>;
}

/* ---------- Daily rename ---------- */

/** "04:00" UTC in the viewer's time zone, for example "05:00". */
function localTime(utc: string): string | null {
  if (!validTime(utc)) return null;
  const [hours, minutes] = utc.split(":").map(Number);
  const date = new Date();
  date.setUTCHours(hours!, minutes!, 0, 0);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function DailyRename({ libraryId, libraryName, saved, loadError }: { libraryId: string; libraryName: string; saved?: RenameSettings; loadError: Error | null }) {
  const client = useQueryClient();
  const schemes = useQuery({ queryKey: SCHEMES_KEY, queryFn: api.namingSchemes });
  const base = saved ?? { libraryId, enabled: false, scheme: "default", time: DEFAULT_RENAME_TIME };
  const [draft, setDraft] = useState<RenameSettings | null>(null);
  const value = draft ?? base;
  const [review, setReview] = useState<{ episodeTemplate: string; movieTemplate: string } | null>(null);
  const confirming = review !== null;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [message, setMessage, severity, revision] = useActionFeedback();
  const timeOk = validTime(value.time);
  const dirty = draft !== null && (draft.enabled !== base.enabled || draft.scheme !== base.scheme || draft.time !== base.time);
  const local = localTime(value.time);
  const id = useId();

  async function save() {
    setSaving(true); setSaveError(null);
    try {
      const next = await api.saveRenameSettings(review ? { ...value, templates: review } : value);
      client.setQueryData(settingsKey(libraryId), next);
      // Schedules and the naming approval state depend on this policy.
      void client.invalidateQueries({ queryKey: ["jobs"] });
      void client.invalidateQueries({ queryKey: ["naming"] });
      setDraft(null); setReview(null);
      setMessage(next.enabled ? `Daily rename is on for ${libraryName} at ${next.time} UTC.` : `Daily rename is off for ${libraryName}.`);
    } catch (error) {
      if (confirming) {
        setSaveError((error as Error).message);
        void client.invalidateQueries({ queryKey: SCHEMES_KEY });
      }
      else setMessage((error as Error).message, "error");
    } finally { setSaving(false); }
  }
  // Saving an enabled policy always asks first. It also approves the scheme's current templates again after an edit.
  const templates = schemes.data?.schemes.find(s => s.name === value.scheme);
  const submit = () => {
    if (!value.enabled) return void save();
    if (!templates) return;
    setDraft(value);
    setSaveError(null);
    setReview({ episodeTemplate: templates.episodeTemplate, movieTemplate: templates.movieTemplate });
  };

  return <section className="file-management__section" aria-labelledby={`${id}-daily`}>
    <h3 id={`${id}-daily`} className="file-management__heading">Daily rename</h3>
    <Text size="sm" c="dimmed" maw="72ch">
      Renames files in {libraryName} that differ from the chosen scheme, once a day. Suspected duplicates and files with errors are skipped. Off by default.
    </Text>
    {loadError ? <Alert color="red" title="Daily rename settings unavailable">
      <Group gap="sm"><Text size="sm">{loadError.message}</Text>
        <Button size="compact-sm" variant="default" onClick={() => void client.refetchQueries({ queryKey: settingsKey(libraryId) })}>Retry</Button>
      </Group>
    </Alert> : null}
    {value.enabled && !templates && !schemes.isPending ? <Alert color="red" title="Naming scheme unavailable">Choose an available scheme before you approve daily renaming.</Alert> : null}
    <ActionNotice title="Daily rename" message={message} severity={severity} revision={revision} />
    <Group align="end" gap="md" className="daily-rename__form">
      <Switch label="Rename every day" checked={value.enabled} disabled={!saved || saving} onChange={event => setDraft({ ...value, enabled: event.currentTarget.checked })} />
      <Select label="Scheme" value={value.scheme} data={[...new Set([...(schemes.data?.schemes.map(s => s.name) ?? ["default"]), value.scheme])]} allowDeselect={false} w={160}
        disabled={!saved || saving} onChange={scheme => setDraft({ ...value, scheme: scheme ?? "default" })} />
      <TextInput label="Time (UTC)" type="time" value={value.time} w={128} disabled={!saved || saving}
        error={timeOk ? undefined : "Use HH:mm, for example 04:00"} onChange={event => setDraft({ ...value, time: event.currentTarget.value })} />
      <Button variant="default" disabled={!saved || !timeOk || (value.enabled ? !templates : !dirty)} loading={saving && !confirming} onClick={submit}>{value.enabled ? "Review and save" : "Save"}</Button>
    </Group>
    {timeOk && local ? <Text size="xs" c="dimmed">{value.time} UTC is {local} in your time zone.</Text> : null}
    {base.enabled ? <Text size="xs" c="dimmed" maw="72ch">After a change to the {base.scheme} scheme, the daily rename waits until you review and save it again.</Text> : null}
    <ConfirmDialog opened={confirming} title={base.enabled ? `Save daily rename for ${libraryName}?` : `Turn on daily rename for ${libraryName}?`}
      confirmLabel={base.enabled ? "Approve and save" : "Turn on daily rename"} destructive={false}
      busy={saving} error={saveError} onCancel={() => setReview(null)} onConfirm={() => void save()}>
      <Stack gap="xs">
        <Text size="sm">Every day at {value.time} UTC, Tantalar moves files in {libraryName} whose path differs from the {value.scheme} scheme. No preview is shown first.</Text>
        {review ? <dl className="scheme-examples" aria-label={`Templates of ${value.scheme}`}>
          <div><dt>Episode</dt><dd translate="no">{review.episodeTemplate}</dd></div>
          <div><dt>Movie</dt><dd translate="no">{review.movieTemplate}</dd></div>
        </dl> : null}
        <Text size="sm" c="dimmed">Suspected duplicates and files with errors are skipped. Each run shows in Runs. You can turn this off at any time.</Text>
      </Stack>
    </ConfirmDialog>
  </section>;
}

/* ---------- Naming schemes ---------- */

function useNamingExample(input: Record<string, unknown> | null) {
  return useQuery({
    queryKey: ["naming", "example", input],
    queryFn: () => api.previewNaming(input!),
    enabled: input !== null,
    retry: false,
    staleTime: 60_000,
  });
}

function SchemeExamples({ name }: { name: string }) {
  const episode = useNamingExample({ ...EXAMPLE_EPISODE, scheme: name });
  const movie = useNamingExample({ ...EXAMPLE_MOVIE, scheme: name });
  return <dl className="scheme-examples">
    <div><dt>Episode</dt><dd translate="no">{episode.data?.relativePath ?? (episode.isError ? "Example unavailable" : "…")}</dd></div>
    <div><dt>Movie</dt><dd translate="no">{movie.data?.relativePath ?? (movie.isError ? "Example unavailable" : "…")}</dd></div>
  </dl>;
}

function useDebounced<T>(value: T, ms: number): T {
  const [current, setCurrent] = useState(value);
  useEffect(() => { const timer = window.setTimeout(() => setCurrent(value), ms); return () => window.clearTimeout(timer); }, [value, ms]);
  return current;
}

function NamingSchemes() {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const schemes = useQuery({ queryKey: SCHEMES_KEY, queryFn: api.namingSchemes });
  const [form, setForm] = useState({ name: "", episodeTemplate: "", movieTemplate: "" });
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage, severity, revision] = useActionFeedback();
  const problems = schemeProblems(form);
  const typed = useDebounced(form, 300);
  const typedOk = open && typed === form && !problems.length;
  const episode = useNamingExample(typedOk ? { ...EXAMPLE_EPISODE, episodeTemplate: typed.episodeTemplate } : null);
  const movie = useNamingExample(typedOk ? { ...EXAMPLE_MOVIE, movieTemplate: typed.movieTemplate } : null);
  const serverProblem = typedOk ? episode.error?.message ?? movie.error?.message : null;
  const exists = schemes.data?.schemes.some(s => s.name === form.name.trim());
  const emptyFields = importOnlyPlaceholders(form.episodeTemplate, form.movieTemplate);

  async function save() {
    setTouched(true);
    if (problems.length) return;
    setSaving(true);
    try {
      await api.saveNamingScheme(form.name.trim(), form.episodeTemplate, form.movieTemplate);
      await client.invalidateQueries({ queryKey: ["naming"] });
      setMessage(`Scheme "${form.name.trim()}" saved.`);
    } catch (error) { setMessage(`Not saved: ${(error as Error).message}`, "error"); }
    finally { setSaving(false); }
  }

  return <Disclosure label="Naming schemes" testId="naming-schemes" open={open} onOpenChange={setOpen}>
    <Stack gap="md" className="naming-schemes">
      <Text size="sm" c="dimmed" maw="72ch">A scheme sets the folder and file name of each episode and movie. Paths start inside the library folder.</Text>
      {schemes.isError ? <Alert color="red" title="Schemes unavailable">{schemes.error.message}</Alert> : null}
      {schemes.data ? <ul className="naming-schemes__list" aria-label="Saved schemes">
        {schemes.data.schemes.map(scheme => <li key={scheme.name} className="naming-schemes__item">
          <Group justify="space-between" gap="sm" wrap="nowrap">
            <Text size="sm" fw={600} translate="no">{scheme.name}</Text>
            <Button variant="subtle" size="compact-sm" aria-label={`Edit the ${scheme.name} scheme`}
              onClick={() => { setForm({ name: scheme.name, episodeTemplate: scheme.episodeTemplate, movieTemplate: scheme.movieTemplate }); setTouched(false); }}>Edit</Button>
          </Group>
          {open ? <SchemeExamples name={scheme.name} /> : null}
        </li>)}
      </ul> : null}
      <fieldset className="naming-schemes__form">
        <legend>{exists ? `Edit ${form.name.trim()}` : "New scheme"}</legend>
        <Stack gap="sm">
          <TextInput label="Scheme name" value={form.name} maxLength={120} placeholder="default" onChange={event => setForm({ ...form, name: event.currentTarget.value })} />
          <TextInput label="Episode template" value={form.episodeTemplate} translate="no" placeholder="{series}/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2} {quality}"
            onChange={event => setForm({ ...form, episodeTemplate: event.currentTarget.value })} />
          <TextInput label="Movie template" value={form.movieTemplate} translate="no" placeholder="{title} ({year})/{title} ({year}) {quality}"
            onChange={event => setForm({ ...form, movieTemplate: event.currentTarget.value })} />
          <Text size="xs" c="dimmed">Placeholders: <span translate="no" className="naming-schemes__tokens">{PLACEHOLDERS.join(" ")}</span></Text>
          {emptyFields.length ? <Text size="xs" c="var(--tantalar-color-warning)" data-testid="scheme-import-only">
            {emptyFields.join(", ")} {emptyFields.length === 1 ? "stays" : "stay"} empty for files already in the library, because the catalog has no value for them. A bulk rename also removes them from the names of imported files. Daily renames skip these files.
          </Text> : null}
          {typedOk && !serverProblem ? <dl className="scheme-examples" aria-live="polite" data-testid="scheme-draft-examples">
            <div><dt>Episode</dt><dd translate="no">{episode.data?.relativePath ?? "…"}</dd></div>
            <div><dt>Movie</dt><dd translate="no">{movie.data?.relativePath ?? "…"}</dd></div>
          </dl> : null}
          {serverProblem ? <Alert color="yellow" title="Example unavailable">{serverProblem}</Alert> : null}
          {touched && problems.length ? <Alert color="red" title="The scheme cannot be saved" role="alert">
            <ul className="naming-schemes__problems">{problems.map(problem => <li key={problem}>{problem}</li>)}</ul>
          </Alert> : null}
          <ActionNotice title="Naming scheme" message={message} severity={severity} revision={revision} />
          <Group gap="sm">
            <Button loading={saving} onClick={() => void save()}>{exists ? "Save changes" : "Save scheme"}</Button>
            {exists ? <Text size="xs" c="dimmed">Saving replaces the templates of {form.name.trim()}.</Text> : null}
          </Group>
        </Stack>
      </fieldset>
    </Stack>
  </Disclosure>;
}
