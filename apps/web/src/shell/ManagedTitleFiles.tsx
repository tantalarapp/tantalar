/**
 * The files of a managed title, one page at a time, and the match of another library file.
 * A film has the Files section. A series has Episodes and files, where each episode shows its files.
 * It sends no request while `active` is false. Its page, search and choices stay for the next visit.
 */
import { type ReactNode, useId, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useDebouncedValue } from "@mantine/hooks";
import { Alert, Button, Group, Modal, NativeSelect, Select, Stack, Text, TextInput, Title, VisuallyHidden } from "@mantine/core";
import type { ColumnDef } from "@tanstack/react-table";
import { api, type CatalogItem, type ManagedFile, type ManagedMediaSummary } from "../api";
import { DenseGrid, initialExplorerQuery, type ExplorerQuery } from "../admin/DenseGrid";
import { CodecTag, codecFilter } from "../components/CodecTag";
import { QualityTag, qualityTier } from "../components/QualityTag";
import { RemuxTag, remuxFilter } from "../components/RemuxTag";
import { VersionBadge } from "../components/VersionBadge";
import { codecLabel } from "../state-label";
import { matchingHref } from "./control-routes";
import { fileName, ManagedFileName } from "./ManagedFileName";
import { ManagedTitleEpisodes } from "./ManagedTitleEpisodes";
import { describeCatalogPath, EPISODE_KEY } from "./IdentifyFile";
import { plural } from "./file-management-model";

/** Files that the match list shows at once. The server allows no more in one answer. */
const MATCH_PAGE_SIZE = 200;
const EPISODE_CHOICES = 50;

type MovableFile = Pick<ManagedFile | CatalogItem, "fileId" | "libraryId" | "versionId" | "path">;

export function SectionError({ title, error, onRetry }: { title: string; error: Error; onRetry: () => void }) {
  return <Alert color="red" role="alert" title={title}>
    <Group justify="space-between" align="center">
      <Text size="sm">{error.message}</Text>
      <Button variant="default" size="sm" onClick={onRetry}>Retry</Button>
    </Group>
  </Alert>;
}

export function ManagedTitleFiles({ summary, active, destinationLibraryId, working, setWorking, onChanged, onNotice }: {
  readonly summary: ManagedMediaSummary;
  readonly active: boolean;
  /** The library that the form names, also before it is saved. */
  readonly destinationLibraryId: string | undefined;
  readonly working: string | null;
  readonly setWorking: (action: string | null) => void;
  /** Reads the title and its open lists again. */
  readonly onChanged: () => Promise<unknown>;
  readonly onNotice: (message: string, severity: "success" | "warning") => void;
}) {
  const { item, fileVersions } = summary;
  const { kind, id } = item;
  const [query, setQuery] = useState<ExplorerQuery>(initialExplorerQuery);
  const [matchFileId, setMatchFileId] = useState("");
  const [matchSearch, setMatchSearch] = useState("");
  const [matchQuery] = useDebouncedValue(matchSearch.trim(), 300);
  const [matchEpisodeKey, setMatchEpisodeKey] = useState("");
  /** The person chose "Another number" and types the episode. */
  const [otherEpisode, setOtherEpisode] = useState(false);
  const [chosenVersion, setChosenVersion] = useState("");
  const [matchError, setMatchError] = useState<ReactNode>("");
  // The dialog keeps its own file: a filter or another page can take the row out of the list.
  const [movePending, setMovePending] = useState<{ file: MovableFile; path: string; versionId: string; destination: string } | null>(null);
  const moveTrigger = useRef<HTMLElement | null>(null);
  const movedFileId = useRef("");
  const heading = useRef<HTMLHeadingElement>(null);
  // The episodes are a long list. The match opens above it on request, and only then reads the library files.
  const [matchOpen, setMatchOpen] = useState(kind === "movie");
  const matchId = useId();

  const wantedVersions = item.wantedVersionProfileIds ?? ["default"];
  const matchVersionId = wantedVersions.includes(chosenVersion) ? chosenVersion : wantedVersions[0] ?? "default";

  const versionProfiles = useQuery({ queryKey: ["version-profiles", "all"], queryFn: ({ signal }) => api.versionProfiles(signal), enabled: active && kind === "movie", retry: false });
  const libraries = useQuery({ queryKey: ["admin", "libraries"], queryFn: api.libraries, enabled: active, retry: false });
  const files = useQuery({
    queryKey: ["admin", "media", "managed", kind, id, "files", query],
    queryFn: ({ signal }) => api.managedFiles(kind, id, query, signal),
    enabled: active && kind === "movie",
    placeholderData: keepPreviousData,
    retry: false,
  });
  const episodes = useQuery({
    queryKey: ["admin", "media", "managed", kind, id, "episodes", "files", query],
    queryFn: ({ signal }) => api.managedEpisodeFiles(id, query, signal),
    enabled: active && kind === "series",
    // Refresh this page only. The title form and its unsaved edits stay untouched.
    refetchInterval: result => result.state.data?.items.some(row => row.transfer) ? 2500 : 15000,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const list = kind === "series" ? episodes : files;
  const profiles = versionProfiles.data?.profiles ?? [];
  const matchLibraryId = profiles.find(profile => profile.id === matchVersionId)?.destinationLibraryId ?? destinationLibraryId;
  const matchFiles = useQuery({
    queryKey: ["admin", "catalog", "match", matchLibraryId, matchQuery],
    queryFn: ({ signal }) => api.catalogPage({ pageSize: MATCH_PAGE_SIZE, libraryId: matchLibraryId, ...(matchQuery ? { search: matchQuery } : {}), signal }),
    enabled: active && matchOpen && Boolean(matchLibraryId),
    // The last list stays on screen while a new search of the same library runs.
    placeholderData: (previous, last) => last?.queryKey[3] === matchLibraryId ? previous : undefined,
    retry: false,
  });
  const matchTotal = matchFiles.data?.total ?? 0;
  // The list does not show the answer for the typed text yet.
  const matchSearching = matchSearch.trim() !== matchQuery || matchFiles.isPlaceholderData;

  const libraryName = (libraryId: string) => libraries.data?.libraries.find(library => library.id === libraryId)?.name ?? (libraries.isPending ? "" : "Unknown library");
  const versionName = (versionId: string) => profiles.find(profile => profile.id === versionId)?.name;
  const versionLabel = (versionId: string) => versionName(versionId) ?? (versionId === "default" ? "Default" : "Unavailable version");
  const isMoveRecovery = (file: MovableFile) => Boolean(file.versionId && file.versionId !== "default" && item.acquiredGuid === `file:${file.fileId}`);
  /** Versions that the file can move to. The counts cover all files of the title, not only the page that is open. */
  const moveTargets = (file: MovableFile) => kind === "movie" && ((file.versionId ?? "default") === "default" || isMoveRecovery(file))
    ? profiles.filter(profile => profile.id !== "default"
      && wantedVersions.includes(profile.id)
      && (!isMoveRecovery(file) || profile.id === file.versionId)
      && (fileVersions[profile.id] ?? 0) <= (file.versionId === profile.id ? 1 : 0)
      && (profile.destinationLibraryId ?? item.destinationLibraryId) === file.libraryId)
    : [];

  const openMove = async (file: MovableFile, versionId: string, trigger: HTMLElement) => {
    moveTrigger.current = trigger;
    movedFileId.current = file.fileId;
    setWorking("move-preview");
    setMatchError("");
    try {
      const preview = await api.previewManagedMediaMove(kind, id, file.fileId, versionId);
      setMovePending({ file, versionId, path: preview.rename.source, destination: preview.rename.destination });
    } catch (error) { setMatchError(error instanceof Error ? error.message : "The move could not be prepared."); }
    finally { setWorking(null); }
  };
  const returnMoveFocus = () => {
    const trigger = moveTrigger.current;
    const target = trigger?.isConnected && !trigger.matches(":disabled") ? trigger : document.getElementById(`managed-file-${movedFileId.current}`) ?? heading.current;
    target?.focus();
  };

  const matchFile = async (trigger: HTMLElement) => {
    if (!matchFileId || (kind === "series" && !EPISODE_KEY.test(matchEpisodeKey))) return;
    const selectedFile = matchFiles.data?.items.find(file => file.fileId === matchFileId);
    if (selectedFile?.itemKey === id && moveTargets(selectedFile).some(profile => profile.id === matchVersionId)) {
      await openMove(selectedFile, matchVersionId, trigger);
      return;
    }
    setMatchError("");
    setWorking("match");
    try {
      // The person chose the number, so one that the series does not list becomes a local episode.
      const result = kind === "series"
        ? await api.matchManagedEpisode(id, matchFileId, matchEpisodeKey)
        : await api.matchManagedMedia(kind, id, matchFileId, undefined, matchVersionId);
      onNotice(["Catalog file matched.", ...(result.warnings ?? [])].join(" "), result.warnings?.length ? "warning" : "success");
      setMatchFileId("");
      setMatchEpisodeKey("");
      setOtherEpisode(false);
      await Promise.all([onChanged(), matchFiles.refetch()]);
    } catch (error) {
      setMatchError(error instanceof Error && "code" in error && error.code === "movie_copy_conflict"
        ? <>This movie already has a file. <a href={matchingHref({ fileId: matchFileId })}>Review the copies in Matching</a></>
        : error instanceof Error ? error.message : "The file could not be matched.");
    } finally {
      setWorking(null);
    }
  };

  const moveFile = async () => {
    if (!movePending) return;
    setMatchError("");
    setWorking("move");
    try {
      const result = await api.matchManagedMedia("movie", id, movePending.file.fileId, undefined, movePending.versionId, true, movePending.destination);
      onNotice(["File moved to version.", ...(result.warnings ?? [])].join(" "), result.warnings?.length ? "warning" : "success");
      setMovePending(null);
      setMatchFileId("");
      await Promise.all([onChanged(), matchFiles.refetch()]);
    } catch (error) {
      setMatchError(error instanceof Error ? error.message : "The file could not be moved.");
    } finally {
      setWorking(null);
    }
  };

  const rows = files.data?.items ?? [];
  const facets = list.data?.facets ?? {};
  const noFiles = files.data?.total === 0 && !query.search && !Object.keys(query.filters).length;
  const choice = (id: string, label: string, values: readonly string[] | undefined, name: (value: string) => string) =>
    values && values.length > 1 ? [{ id, label, options: values.map(value => ({ value, label: name(value) })) }] : [];
  const columns: ColumnDef<ManagedFile, unknown>[] = [
    // "Unknown" is wider than each resolution.
    { id: "quality", header: "Quality", accessorKey: "quality", size: rows.some(file => qualityTier(file.quality) === "unknown") ? 86 : 72, meta: { compact: true, rawCell: true }, cell: ({ row }) => <QualityTag value={row.original.quality} /> },
    // One known codec gives every file the column, also a file without one, so each name starts on the same line.
    ...(facets.videoCodec?.length ? [{ id: "videoCodec", header: "Codec", accessorKey: "videoCodec", size: 72, meta: { compact: true, rawCell: true }, cell: ({ row }) => codecLabel(row.original.videoCodec)
      ? <CodecTag value={row.original.videoCodec} /> : <VisuallyHidden>Codec not known</VisuallyHidden> } satisfies ColumnDef<ManagedFile, unknown>] : []),
    { id: "name", header: "File", accessorFn: file => fileName(file.path), size: 200, meta: { lead: true }, cell: ({ row: { original: file } }) =>
      <ManagedFileName id={`managed-file-${file.fileId}`} path={file.path} /> },
    ...(facets.bluRayRemux?.length ? [{ id: "bluRayRemux", header: "Release type", accessorFn: file => file.bluRayRemux ? "true" : undefined, enableSorting: false, size: 130, meta: { compact: true, fold: 2, rawCell: true },
      cell: ({ row }) => <RemuxTag value={row.original.bluRayRemux} /> } satisfies ColumnDef<ManagedFile, unknown>] : []),
    ...(rows.some(file => file.showVersionBadge) ? [{ id: "versionId", header: "Version", accessorFn: file => file.versionName, size: 130, meta: { compact: true, fold: 4, rawCell: true },
      cell: ({ row }) => <VersionBadge {...row.original} /> } satisfies ColumnDef<ManagedFile, unknown>] : []),
    { id: "libraryId", header: "Library", accessorFn: file => libraryName(file.libraryId), size: 130, meta: { fold: 1 } },
    ...(rows.some(file => moveTargets(file).length) ? [{ id: "actions", header: "Actions", enableHiding: false, size: 148, meta: { fold: 5 }, cell: ({ row: { original: file } }) => {
      const [target] = moveTargets(file);
      return target ? <Button type="button" size="xs" variant="default" loading={working === "move-preview"} disabled={Boolean(working)}
        onClick={event => void openMove(file, target.id, event.currentTarget)}>{isMoveRecovery(file) ? "Retry move" : "Move to version"}</Button> : null;
    } } satisfies ColumnDef<ManagedFile, unknown>] : []),
  ];

  const fileFilters = [
    ...choice("quality", "Quality", facets.quality, value => value),
    ...codecFilter(facets.videoCodec),
    ...remuxFilter(facets.bluRayRemux),
    ...choice("libraryId", "Library", facets.libraryId, libraryName),
    ...choice("versionId", "Version", facets.versionId, versionLabel),
  ];
  const section = kind === "series" ? "episodes" : "files";

  const matchForm = (
    <div id={matchId} className="manage-match-form" data-kind={kind} role="group" aria-labelledby={`${matchId}-title`} hidden={!matchOpen}>
      <Title order={3} size="h5" id={`${matchId}-title`}>Match a file from the library</Title>
      {/* One column: the selectors share one width, and a long file name gets the full row. */}
      <div className="manage-fields manage-match">
        {kind === "movie" ? <NativeSelect label="File version" value={matchVersionId} onChange={event => { setChosenVersion(event.currentTarget.value); setMatchFileId(""); setMatchError(""); }}
          data={wantedVersions.map(value => ({ value, label: versionLabel(value) }))} /> : null}
        <TextInput label="Find a file" name="matchSearch" type="search" autoComplete="off" spellCheck={false} placeholder="Part of the file or folder name" value={matchSearch}
          onChange={event => { setMatchSearch(event.currentTarget.value); setMatchFileId(""); setMatchEpisodeKey(""); setOtherEpisode(false); setMatchError(""); }}
          inputWrapperOrder={["label", "input", "description", "error"]}
          description={<span role="status">{matchSearching ? "Searching files…"
            : !matchFiles.data ? "" : matchTotal > matchFiles.data.items.length
              ? `The list shows the newest ${matchFiles.data.items.length.toLocaleString()} of ${plural(matchTotal, "file")}. ${matchQuery ? "Type more of the name to find an older file." : "Type a name to find an older file."}`
              : `${plural(matchTotal, matchQuery ? "matching file" : "file")}${matchQuery ? "" : " in this library"}`}</span>} />
        <NativeSelect label="Catalog file" value={matchFileId} disabled={matchSearching} onChange={event => {
          const fileId = event.currentTarget.value;
          setMatchFileId(fileId);
          setMatchError("");
          // The episode number in the file name, such as S09E01, fills the episode. The person can change it.
          if (kind === "series") {
            setMatchEpisodeKey(describeCatalogPath(matchFiles.data?.items.find(file => file.fileId === fileId)?.path ?? "").episode);
            setOtherEpisode(false);
          }
        }}
          description={matchFileId ? <span className="manage-match__path">{matchFiles.data?.items.find(file => file.fileId === matchFileId)?.path}</span> : undefined}
          inputWrapperOrder={["label", "input", "description", "error"]}
          data={matchFiles.data?.items.length
            ? [{ value: "", label: "Choose a file" }, ...matchFiles.data.items.map(file => ({ value: file.fileId, label: `${fileName(file.path)} · ${file.quality}` }))]
            : [{ value: "", label: matchFiles.isLoading ? "Loading files…" : matchFiles.isError ? "Files could not be loaded" : matchQuery ? "No file has this text in its name" : "No catalog files in this library" }]} />
        {kind === "series" ? <EpisodeChoice seriesId={id} nextSpecial={summary.nextSpecial} active={active && matchOpen} value={matchEpisodeKey} other={otherEpisode}
          onChange={(value, other) => { setMatchEpisodeKey(value); setOtherEpisode(other); setMatchError(""); }} /> : null}
      </div>
      {kind === "series" ? <Text size="sm" c="dimmed">A number that the series does not list is saved as a local episode.</Text> : null}
      {matchFiles.isError ? <Alert color="red" role="alert">{matchFiles.error.message}</Alert> : null}
      {matchError && !movePending ? <Text role="alert" size="sm" c="var(--tantalar-color-danger)">{matchError}</Text> : null}
      <Group><Button type="button" variant="default" loading={working === "match"} disabled={Boolean(working) || !matchFileId || (kind === "series" && !EPISODE_KEY.test(matchEpisodeKey))} onClick={event => void matchFile(event.currentTarget)}>Match file</Button></Group>
    </div>
  );

  return (
    <section id={`manage-${section}`} className="manage-section" aria-labelledby={`manage-${section}-heading`} data-loading={list.isLoading || undefined} hidden={!active}>
      <Group justify="space-between" gap="sm">
        <Title order={2} size="h3" id={`manage-${section}-heading`} ref={heading} tabIndex={-1}>{kind === "series" ? "Episodes and files" : "Files"}</Title>
        {kind === "series" ? <Button type="button" variant="default" size="sm" className="manage-match-toggle" aria-expanded={matchOpen} aria-controls={matchId} onClick={() => setMatchOpen(open => !open)}>Match a library file</Button> : null}
      </Group>
      {kind === "series" ? matchForm : null}
      {episodes.isRefetchError && episodes.data ? <SectionError title="Could not refresh episode progress" error={episodes.error} onRetry={() => void episodes.refetch()} /> : null}
      {list.isError && !(kind === "series" && episodes.data) ? <SectionError title={kind === "series" ? "The episodes could not be loaded" : "The files could not be loaded"} error={list.error} onRetry={() => void list.refetch()} />
        : kind === "series" ? <ManagedTitleEpisodes id={id} rows={episodes.data?.items ?? []} total={episodes.data?.total ?? 0} facets={facets}
          query={query} onQueryChange={setQuery} loading={episodes.isPending || episodes.isPlaceholderData} fileFilters={fileFilters}
          libraryName={file => (facets.libraryId?.length ?? 0) > 1 || file.libraryId !== item.destinationLibraryId ? libraryName(file.libraryId) : undefined} />
        : noFiles ? <Text size="sm" c="dimmed">No file yet. {item.monitored ? "Tantalar is looking for this title." : "This title is unmonitored. Search releases to choose one."}</Text>
        : <DenseGrid<ManagedFile> testId="managed-movie-files-grid" ariaLabel="files" data={rows} total={files.data?.total ?? 0}
          initialQuery={query} onQueryChange={setQuery} loading={files.isFetching} columns={columns} filters={fileFilters} />}
      {item.fileQualities?.includes("unknown") ? <Text size="sm" c="dimmed">Tantalar could not read the quality of a file from its name. It does not replace a file of unknown quality automatically.</Text> : null}

      {kind === "movie" ? matchForm : null}

      <Modal returnFocus={false} onExitTransitionEnd={returnMoveFocus} opened={movePending !== null} onClose={() => { if (!working) setMovePending(null); }} title="Move file to version" centered>
        {movePending ? <Stack gap="sm">
          <Text size="sm">{isMoveRecovery(movePending.file)
            ? `Retry the move of ${fileName(movePending.path)} to ${versionName(movePending.versionId)}?`
            : `Move ${fileName(movePending.path)} from Default to ${versionName(movePending.versionId)}?`}</Text>
          <NativeSelect label="Target version" value={movePending.versionId} disabled={Boolean(working)}
            onChange={event => void openMove(movePending.file, event.currentTarget.value, moveTrigger.current ?? event.currentTarget)}
            data={moveTargets(movePending.file).map(profile => ({ value: profile.id, label: profile.name }))} />
          <Text size="sm">New file name: {fileName(movePending.destination)}</Text>
          <Text size="sm">The file is renamed. If no Default file remains, Default becomes wanted again when monitored and still wanted.</Text>
          {matchError ? <Text role="alert" size="sm" c="var(--tantalar-color-danger)">{matchError}</Text> : null}
          <Group justify="flex-end">
            <Button variant="default" disabled={Boolean(working)} onClick={() => setMovePending(null)}>Cancel</Button>
            <Button loading={working === "move" || working === "move-preview"} onClick={() => void moveFile()}>Confirm move</Button>
          </Group>
        </Stack> : null}
      </Modal>
    </section>
  );
}

const OTHER_EPISODE = "other";
const episodeLabel = (episode: { readonly episodeKey: string; readonly title: string }) => `${episode.episodeKey} · ${episode.title}`;

/**
 * The episode of a manual match: a listed episode or special, the next free special, or another number
 * that the person types. The server searches the episodes, so a long series sends only a few.
 */
function EpisodeChoice({ seriesId, nextSpecial, active, value, other, onChange }: {
  seriesId: string;
  nextSpecial: string | undefined;
  active: boolean;
  value: string;
  other: boolean;
  onChange: (value: string, other: boolean) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<{ value: string; label: string } | null>(null);
  const key = ["admin", "media", "managed", "series", seriesId, "episodes"];
  // A number from the file name: is it a listed episode?
  const known = value === "" || other || value === nextSpecial || chosen?.value === value;
  const lookup = useQuery({
    queryKey: [...key, "one", value],
    queryFn: ({ signal }) => api.managedEpisodes(seriesId, { ...initialExplorerQuery, filters: { episodeKey: value } }, signal),
    enabled: active && !known,
    retry: false,
  });
  const found = lookup.data?.items.find(episode => episode.episodeKey === value);
  const special = nextSpecial ? [{ value: nextSpecial, label: `${nextSpecial} · New local special` }] : [];
  const actions = [...special, { value: OTHER_EPISODE, label: "Another number…" }];
  // The field shows the label of the episode, also of one that a file name gave. That label is not a search.
  const shown = [...actions, ...(chosen ? [chosen] : []), ...(found ? [{ label: episodeLabel(found) }] : []), ...(known || found ? [] : [{ label: value }])];
  const typed = shown.some(option => option.label === text) ? "" : text.trim();
  const [search] = useDebouncedValue(typed, 250);
  const list = useQuery({
    queryKey: [...key, "choices", search],
    queryFn: ({ signal }) => api.managedEpisodes(seriesId, { ...initialExplorerQuery, search, pageSize: EPISODE_CHOICES }, signal),
    enabled: active && opened,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const listed = (list.data?.items ?? []).filter(episode => episode.episodeKey !== nextSpecial).map(episode => ({ value: episode.episodeKey, label: episodeLabel(episode) }));
  const offered = [...listed, ...actions];
  // A number that the series does not list shows as another number.
  const free = other || (!known && lookup.isSuccess && !found);
  const current = free || value === "" ? null
    : offered.find(option => option.value === value) ?? (chosen?.value === value ? chosen : { value, label: found ? episodeLabel(found) : value });
  const options = current && !offered.some(option => option.value === current.value) ? [current, ...offered] : offered;
  const total = list.data?.total ?? 0;
  return <>
    <Select label="Episode" placeholder="Choose an episode" searchable clearable value={free ? OTHER_EPISODE : current?.value ?? null} data={options}
      onDropdownOpen={() => setOpened(true)} onSearchChange={setText} maxDropdownHeight={280}
      // The server already searched. The two ways to use an unlisted number are always there.
      filter={({ options: all }) => typed && current ? all.filter(option => !("value" in option) || option.value !== current.value || offered.some(offer => offer.value === option.value)) : all}
      inputWrapperOrder={["label", "input", "description", "error"]}
      description={opened && list.isError ? undefined : opened && list.isFetching ? "Searching episodes…" : opened && total > listed.length && listed.length >= EPISODE_CHOICES - 1
        ? `The list shows the first ${EPISODE_CHOICES} of ${total.toLocaleString()} episodes. Type a number or a name to find another.` : undefined}
      error={opened && list.isError ? `Episodes could not be loaded. ${list.error.message}` : undefined}
      onChange={next => {
        if (next === OTHER_EPISODE) { setChosen(actions.at(-1)!); onChange("", true); return; }
        setChosen(options.find(option => option.value === next) ?? null);
        onChange(next ?? "", false);
      }} />
    {free ? <TextInput label="Episode number" placeholder="S01E01" value={value}
      error={value && !EPISODE_KEY.test(value) ? "Use the form S01E01. For a special, use S00." : undefined}
      onChange={event => onChange(event.currentTarget.value.trim().toUpperCase(), true)} /> : null}
  </>;
}
