import { DenseGrid } from "../admin/DenseGrid";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Disclosure } from "../components/Disclosure";
import { SidePane } from "../components/SidePane";
import { Alert, Button, Group, NativeSelect, Stack, Text, TextInput, Title } from "@mantine/core";
import { parseEpisodeItemKey } from "@tantalar/contracts";
import { IconNosign } from "symbols-react";
import { plural } from "../admin/bulk-actions";
import { api, type ManagedMediaDetail, type ManagedMediaItem, type ManagedRelease, type ManagedReleaseSearch } from "../api";
import { MediaArtwork, MovieDetails, movieSummary } from "../components/MovieMetadata";
import { CodecTag, codecColumn, codecFilter, distinctCodecs, factLine, releaseCodec } from "../components/CodecTag";
import { codecLabel } from "../state-label";
import { QualityTag, qualityText, qualityTier } from "../components/QualityTag";
import { mediaSource, RemuxTag } from "../components/RemuxTag";
import type { ManagedReleaseTarget } from "./OperationsViews";
import { useAutoSearch } from "./auto-search";
import { BackToList } from "./BackToList";
import { formatShortDate } from "../date";
import "./media-management.css";

/** Tag editor. The Manage pane shows it directly; Releases opens it from Edit tags. */
export function TitleTags({ item }: { item: ManagedMediaItem }) {
  const client = useQueryClient();
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const update = async (tags: string[]) => {
    setBusy(true);
    setError("");
    try {
      await api.setManagedTags(item.kind, item.id, tags);
      setInput("");
      await client.invalidateQueries({ queryKey: ["admin", "media", "managed"] });
    } catch (error) { setError(error instanceof Error ? error.message : "Tags could not be saved."); }
    finally { setBusy(false); }
  };
  return <section className="media-tags" aria-label="Tags">
    <Text size="sm" fw={600}>Tags{item.tags?.length ? ` (${item.tags.length})` : ""}</Text>
    <ActionNotice message={error} title="Tags could not be saved" severity="error" />
    {item.tags?.length ? <ul>{item.tags.map(tag => <li key={tag}><span>{tag}</span><Button size="compact-xs" variant="subtle" disabled={busy} aria-label={`Remove tag ${tag}`} onClick={() => void update(item.tags!.filter(value => value !== tag))}>Remove</Button></li>)}</ul> : <Text size="sm" c="dimmed">No tags</Text>}
    <Group align="end" wrap="nowrap"><TextInput label="New tag" value={input} onChange={event => setInput(event.currentTarget.value)} maxLength={40} /><Button type="button" variant="default" disabled={busy || !input.trim() || (item.tags?.length ?? 0) >= 30} onClick={() => void update([...new Set([...(item.tags ?? []), input.trim().toLowerCase()])])}>Add tag</Button></Group>
  </section>;
}

/** Names each indexer that failed, when the server knows it. */
function describeFailures(failures: ManagedReleaseSearch["failures"]): string | null {
  if (!failures.length) return null;
  const named = failures.flatMap(failure => failure.message ? [`${failure.message}.`] : []);
  const other = failures.length - named.length;
  return [...named, other ? `${plural(other, "indexer connection")} failed.` : "", "Check Acquisition → Indexers."].filter(Boolean).join(" ");
}

/** Files of the searched version or episode. */
function currentFiles(detail: ManagedMediaDetail, target: ManagedReleaseTarget, episode: string, versionId: string) {
  return detail.files.filter(file => target.kind === "movie"
    ? (file.versionId ?? "default") === versionId
    // A file can hold several episodes: the key S06E01-E02 names both.
    : parseEpisodeItemKey(file.itemKey)?.episodeKeys.includes(episode));
}

/**
 * One line for the copy on disk; the file facts open on demand.
 * It does not judge the copy against the target: cutoffs, upgrade rules and version overrides live on the server,
 * and each release reason already applies them.
 */
function CurrentCopy({ detail, target, episode, versionId, qualityTarget, libraryName, action }: {
  detail: ManagedMediaDetail;
  target: ManagedReleaseTarget;
  episode: string;
  versionId: string;
  qualityTarget?: ManagedReleaseSearch["qualityTarget"];
  libraryName: (id: string) => string;
  /** The next step while no file exists. */
  action?: ReactNode;
}) {
  const files = currentFiles(detail, target, episode, versionId);
  const unknown = files.some(file => qualityTier(file.quality) === "unknown");
  const met = qualityTarget?.met && files.some(file => file.quality === qualityTarget.installed);
  const state = !files.length ? `No file yet, ${detail.item.monitored ? "wanted" : "unmonitored"}`
    : [files.length > 1 ? `${files.length} files` : "", unknown ? "Quality not confirmed" : met ? `Meets the ${qualityTarget!.cutoff} target` : ""].filter(Boolean).join(" · ");
  return <section className="release-current" aria-labelledby="release-current-heading">
    <Text id="release-current-heading" component="h2" fw={600} size="sm">Current copy{target.kind === "series" && episode ? ` · ${episode}` : ""}</Text>
    {/* The state text already names an unknown quality. */}
    {[...new Set(files.map(file => file.quality))].filter(quality => qualityTier(quality) !== "unknown").map(quality => <QualityTag key={quality} value={quality} />)}
    {distinctCodecs(files.map(file => file.videoCodec)).map(codec => <CodecTag key={codec} value={codec} />)}
    <RemuxTag value={files.some(file => file.bluRayRemux)} />
    {state ? <span className="release-current__state">{state}</span> : null}
    {qualityTarget ? <QualityTag value={qualityTarget.cutoff} role="target" /> : null}
    {action ? <div className="release-current__action">{action}</div> : null}
    {files.length ? <Disclosure label="File details" className="release-current__details">
      <ul className="release-current__files">
        {files.map(file => <li key={file.fileId}>
          <span className="tantalar-file-tags"><QualityTag value={file.quality} /><CodecTag value={file.videoCodec} /><RemuxTag value={file.bluRayRemux} /></span>
          <span className="release-current__name">{file.path.split(/[\\/]/).pop()}</span>
          <span className="release-current__library">{libraryName(file.libraryId)}</span>
        </li>)}
      </ul>
      {unknown ? <p className="release-current__note">Tantalar cannot confirm the quality of this file. It does not replace a file of unknown quality. Identify the file first.</p> : null}
    </Disclosure> : null}
  </section>;
}

const reasonText = (message: string) => message.replace(/^Rejected:\s*/, "").replace(/^./, letter => letter.toUpperCase());

type Eligible = "Accepted" | "Blocked" | "Rejected";
const eligibility = (release: ManagedRelease): Eligible => release.accepted ? "Accepted" : release.blocked ? "Blocked" : "Rejected";

/** Blocked releases come directly after the best match, so a long result never moves them to a later page. */
const listPlace = (release: ManagedRelease) => release.blocked ? 1 : !release.accepted ? 3 : release.rank === 0 ? 0 : 2;

/** What the download history says about this link. The reason of a block can already name the same failure. */
function attemptText({ previousAttempt: attempt, blocked }: ManagedRelease): string | null {
  if (!attempt) return null;
  const date = formatShortDate(attempt.at);
  if (attempt.outcome === "imported") return `Downloaded on ${date}`;
  if (attempt.outcome !== "failed" || (attempt.reason && blocked?.reason.includes(attempt.reason))) return `Tried on ${date}`;
  return attempt.reason ? `Tried on ${date}: ${attempt.reason}` : `Tried on ${date}, download failed`;
}

function Eligibility({ release }: { release: ManagedRelease }) {
  const { blocked } = release;
  const state = eligibility(release);
  const attempt = attemptText(release);
  // The block decides, so its reason comes before the rules of the profile.
  const reasons = [...release.reasons].sort((a, b) => Number(b.code === "blacklisted_release") - Number(a.code === "blacklisted_release"));
  return <div className="release-eligibility">
    <span className="tantalar-metadata-tag release-eligibility__state" data-state={state.toLowerCase()}>
      {blocked ? <IconNosign width={12} height={12} fill="currentColor" aria-hidden="true" /> : null}
      {state}{release.accepted && release.rank === 0 ? " · Best match" : ""}
    </span>
    {reasons.length || attempt ? <ul>
      {reasons.map(reason => <li key={reason.code}>
        {blocked && reason.code === "blacklisted_release" ? `Since ${formatShortDate(blocked.since)}: ${blocked.reason}` : reasonText(reason.message)}
      </li>)}
      {attempt ? <li key="attempt" data-attempt>{attempt}</li> : null}
    </ul> : null}
  </div>;
}

const foldAt = (fold: number, column: ColumnDef<ManagedRelease, unknown>): ColumnDef<ManagedRelease, unknown> => ({ ...column, meta: { ...column.meta, fold } });

/** Names the release, every rejection and the result, so one confirmation covers one known download. */
function OverrideDialog({ release, installed, busy, error, onConfirm, onCancel }: {
  release: ManagedRelease;
  /** Quality of the file that the download replaces. */
  installed?: string;
  busy: boolean;
  error: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const source = mediaSource(release);
  // The server knows more cinema tags than the source label does.
  const cinema = source === "CAM" || release.reasons.some(reason => reason.code === "cinema_recording_not_allowed");
  const quality = qualityText(release.quality);
  const codec = releaseCodec(release);
  return <ConfirmDialog opened title="Download this rejected release?" confirmLabel="Download anyway" destructive={false}
    busy={busy} error={error} onConfirm={onConfirm} onCancel={onCancel}>
    <div className="release-override">
      <div>
        <p className="release-override__name" translate="no">{release.title}</p>
        <p className="release-override__facts">{factLine([quality === "Unknown" ? "Unknown quality" : quality, codecLabel(codec) ? <CodecTag value={codec} /> : null, source, release.kind === "nzb" ? "Usenet" : "Torrent", releaseSize(release)])}</p>
      </div>
      <div>
        <p>Rejected for:</p>
        <ul>{release.reasons.map(reason => <li key={reason.code}>{reasonText(reason.message)}</li>)}</ul>
      </div>
      {cinema ? <p>This is a cinema recording, so expect poor picture and sound.{quality === "Unknown" ? "" : ` Tantalar records it as ${quality} and will not replace it with another ${quality} release.`}</p> : null}
      {quality === "Unknown" ? <p>Tantalar cannot confirm the quality, so it will not upgrade this copy automatically.</p> : null}
      {installed ? <p>The download replaces the current {qualityText(installed)} copy.</p> : null}
      <p>The override applies to this release only. Your quality profile and automatic search stay the same.</p>
    </div>
  </ConfirmDialog>;
}

const releaseSize = (release: ManagedRelease) => `${(release.sizeBytes / 1024 ** 3).toFixed(1)} GB`;

export function ReleaseSearchPage({ target, onGrabbed, embedded = false }: { target: ManagedReleaseTarget; onGrabbed?: (downloadId: string) => void; embedded?: boolean }) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [episode, setEpisode] = useState(target.episodeKey ?? "");
  const [versionId, setVersionId] = useState(target.versionId ?? "default");
  const [pane, setPane] = useState<"tags" | "details" | null>(null);
  const profiles = useQuery({ queryKey: ["version-profiles", "all"], queryFn: ({ signal }) => api.versionProfiles(signal), enabled: target.kind === "movie", retry: false });
  const [grabbing, setGrabbing] = useState<string | null>(null);
  const [override, setOverride] = useState<ManagedRelease | null>(null);
  const [overrideError, setOverrideError] = useState("");
  const [notice, setNotice, noticeSeverity, noticeRevision] = useActionFeedback();
  const autoSearch = useAutoSearch(setNotice);
  const client = useQueryClient();
  const [allowing, setAllowing] = useState<string | null>(null);
  const [allowNotice, setAllowNotice, allowSeverity, allowRevision] = useActionFeedback();
  const detail = useQuery({ queryKey: ["admin", "media", "managed", target.kind, target.id, "detail"], queryFn: ({ signal }) => api.managedMediaDetail(target.kind, target.id, signal), retry: false });
  const libraries = useQuery({ queryKey: ["admin", "libraries"], queryFn: api.libraries, retry: false });
  const item = detail.data?.item;
  const wantedVersions = item?.wantedVersionProfileIds ?? ["default"];
  useEffect(() => {
    const ids = item?.wantedVersionProfileIds ?? ["default"];
    if (item?.kind === "movie" && !ids.includes(versionId)) setVersionId(ids[0] ?? "default");
  }, [item, versionId]);
  useEffect(() => {
    const timer = window.setTimeout(() => { setQuery(input.trim()); }, 350);
    return () => window.clearTimeout(timer);
  }, [input]);
  useEffect(() => {
    if (episode || !item?.episodes[0]) return;
    // The list starts with the specials (S00).
    setEpisode(item.wantedEpisodeKey ?? (item.episodes.find(value => !value.episodeKey.startsWith("S00")) ?? item.episodes[0]).episodeKey);
  }, [item, episode]);
  const releases = useQuery({
    queryKey: ["admin", "media", "managed", target.kind, target.id, "releases", episode, query, versionId],
    queryFn: ({ signal }) => api.managedReleases(target.kind, target.id, signal, episode || undefined, query, target.kind === "movie" ? versionId : undefined),
    enabled: target.kind === "movie" ? Boolean(item) && wantedVersions.includes(versionId) : Boolean(episode), retry: false,
  });
  const indexers = useQuery({ queryKey: ["admin", "indexers"], queryFn: api.indexers, retry: false });
  const rows = [...(releases.data?.releases ?? [])].sort((a, b) => listPlace(a) - listPlace(b) || (a.rank ?? 0) - (b.rank ?? 0));
  const selectedVersion = profiles.data?.profiles.find(profile => profile.id === versionId);
  const destinationId = target.kind === "movie" && versionId !== "default" && !selectedVersion
    ? undefined : selectedVersion?.destinationLibraryId ?? item?.destinationLibraryId;
  const destination = libraries.data?.libraries.find(library => library.id === destinationId)?.name;
  const libraryName = (id: string) => libraries.data?.libraries.find(library => library.id === id)?.name ?? "Unknown library";
  const files = detail.data ? currentFiles(detail.data, target, episode, versionId) : [];
  const hasFile = files.length > 0;
  const grab = async (release: ManagedRelease, confirmed = false) => {
    setGrabbing(release.releaseId); setNotice(""); setOverrideError("");
    const version = target.kind === "movie" ? versionId : undefined;
    try {
      const result = confirmed
        ? await api.grabManagedRelease(target.kind, target.id, release.releaseId, episode || undefined, query, version, release.reasons.map(reason => reason.code))
        : await api.grabManagedRelease(target.kind, target.id, release.releaseId, episode || undefined, query, version);
      setOverride(null);
      setNotice(destination ? `Release queued for ${destination}.` : "Release queued.");
      onGrabbed?.(result.download.downloadId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Dispatch failed.";
      if (confirmed) setOverrideError(message);
      else setNotice(message, "error");
    } finally { setGrabbing(null); }
  };
  const allow = async (release: ManagedRelease) => {
    setAllowing(release.releaseId); setAllowNotice("");
    try {
      await api.allowManagedRelease(target.kind, target.id, release.blocked!.id);
      setAllowNotice(`Searches for this title can choose “${release.title}” again.`);
      void client.invalidateQueries({ queryKey: ["admin", "media", "managed", target.kind, target.id, "releases"] });
    } catch (error) {
      setAllowNotice(error instanceof Error ? error.message : "The release is still blocked. Try again.", "error");
    } finally { setAllowing(null); }
  };
  const blocked = grabbing !== null || allowing !== null || releases.isFetching || query !== input.trim();
  const facts = item ? [target.kind === "movie" ? "Movie" : "Series", movieSummary(item), item.metadataSnapshot?.certification].filter(Boolean).join(" · ") : "";
  return <Stack className="release-page" gap="lg">
    {!embedded ? <BackToList /> : null}
    <header className="release-heading tantalar-artwork-flow">
      {item ? <MediaArtwork src={item.artworkUrl} title={item.title} /> : null}
      <div className="tantalar-artwork-flow__copy"><Title order={embedded ? 2 : 1}>{item?.title ?? "Release search"}</Title>
        {facts ? <Text c="dimmed" size="sm" className="release-heading__facts">{facts}</Text> : null}
        {destination ? <Text size="sm">Import destination · {destination}</Text> : null}
        {item?.overview ? <Text size="sm" lineClamp={3} mt="sm" data-below>{item.overview}</Text> : null}
        {item ? <div className="release-heading__tags" aria-label="Tags">
          {item.tags?.map(tag => <span key={tag} className="tantalar-metadata-tag">{tag}</span>)}
        </div> : null}
        {item ? <Group gap="xs" mt="sm">
          <Button size="xs" variant="default" onClick={() => setPane("details")}>View details</Button>
          <Button size="xs" variant="default" onClick={() => setPane("tags")}>{item.tags?.length ? "Edit tags" : "Add tags"}</Button>
        </Group> : null}
      </div>
    </header>
    {detail.isError ? <Alert color="red">{detail.error.message}</Alert> : null}
    {detail.data ? <CurrentCopy detail={detail.data} target={target} episode={episode} versionId={versionId} qualityTarget={releases.data?.qualityTarget} libraryName={libraryName}
      action={item?.monitored && !hasFile ? <Button size="xs" loading={autoSearch.isRunning(item)}
        onClick={() => void autoSearch.run(item, target.kind === "movie" ? { versionId } : { episodeKey: episode })}>Auto search</Button> : null} /> : null}
    <Title order={2} id="release-search-heading" size="h3">Releases</Title>
      <ActionNotice
        message={notice}
        title={noticeSeverity === "success" ? "Release queued" : noticeSeverity === "warning" ? "No release queued" : "Download failed"}
        severity={noticeSeverity}
        revision={noticeRevision}
        route={!embedded && noticeSeverity === "success" ? { name: "admin", area: "acquisition", child: "downloads" } : undefined}
        actionLabel={!embedded && noticeSeverity === "success" ? "Open Downloads" : undefined}
      />
      <ActionNotice message={allowNotice} title={allowSeverity === "success" ? "Release allowed again" : "Release not allowed"} severity={allowSeverity} revision={allowRevision} />
    {releases.isError ? <Alert color="red" role="alert">{releases.error.message}</Alert> : null}
    {releases.isFetching ? <Text role="status" size="sm">Searching indexers…</Text> : null}
    <ActionNotice message={describeFailures(releases.data?.failures ?? [])} title="Release search incomplete" severity="warning" />
    <DenseGrid testId="releases-grid" ariaLabel="releases" data={rows} defaultView="list" loading={releases.isFetching} paginationResetKey={`${query}:${episode}`}
      searchControl={<TextInput aria-label="Search indexers" placeholder={item ? `${item.title}${item.year ? ` ${item.year}` : ""}` : "Title or release name"} value={input} onChange={event => setInput(event.currentTarget.value)} maxLength={300} autoFocus />}
      toolbarStart={<>{target.kind === "movie" && (item?.wantedVersionProfileIds?.some(id => id !== "default") || versionId !== "default") ? <NativeSelect aria-label="Release version" value={versionId} onChange={event => setVersionId(event.currentTarget.value)} data={(item?.wantedVersionProfileIds ?? ["default"]).map(id => ({ value: id, label: profiles.data?.profiles.find(profile => profile.id === id)?.name ?? (id === "default" ? "Default" : "Unavailable version") }))} /> : null}{target.kind === "series" ? <NativeSelect aria-label="Episode" value={episode} onChange={event => setEpisode(event.currentTarget.value)} data={item?.episodes.map(value => ({ value: value.episodeKey, label: value.episodeKey })) ?? []} /> : null}<Button variant="default" onClick={() => void releases.refetch()} loading={releases.isFetching}>Refresh</Button></>}
      emptyMessage="No matching releases. Change the search text or check the indexers."
      filters={[
        { id: "quality", label: "Quality", options: [...new Set(rows.map(release => release.quality))].sort().map(value => ({ value, label: qualityText(value) })) },
        ...codecFilter(rows.flatMap(release => releaseCodec(release) ?? [])),
        { id: "mediaSource", label: "Source", options: [...new Set(rows.map(release => mediaSource(release) ?? "Unknown"))].sort().map(value => ({ value, label: value })) },
        { id: "kind", label: "Protocol", options: [{ value: "nzb", label: "Usenet" }, { value: "torrent", label: "Torrent" }] },
        { id: "accepted", label: "Eligibility", options: (["Accepted", "Blocked", "Rejected"] satisfies Eligible[]).map(value => ({ value, label: value })) },
      ]}
      // Details keeps the name, the state and the action in sight. The other facts move under the name when they do not fit.
      columns={[
        { id: "title", header: "Release", accessorFn: release => release.title, size: 300, meta: { lead: true } },
        { id: "quality", header: "Quality", accessorKey: "quality", size: 90, meta: { labelFilter: true, compact: true, fold: 8 } },
        foldAt(5, codecColumn<ManagedRelease>(releaseCodec)),
        // Media source is the kind of copy. Protocol and indexer say where it comes from.
        { id: "mediaSource", header: "Source", accessorFn: release => mediaSource(release) ?? "Unknown", size: 125, meta: { labelFilter: true, compact: true, fold: 6 } },
        { id: "kind", header: "Protocol", accessorKey: "kind", size: 95, meta: { fold: 4 }, cell: ({ row }) => row.original.kind === "nzb" ? "Usenet" : "Torrent" },
        { id: "indexerId", header: "Indexer", accessorFn: release => indexers.data?.indexers.find(indexer => indexer.id === release.indexerId)?.name ?? "Indexer", size: 130, meta: { fold: 3 } },
        { id: "sizeBytes", header: "Size", accessorKey: "sizeBytes", size: 90, cell: ({ row }) => releaseSize(row.original), meta: { dataType: "number", fold: 7 } },
        { id: "publishedAt", header: "Published", accessorKey: "publishedAt", size: 110, meta: { fold: 2 }, cell: ({ row }) => new Date(row.original.publishedAt).toLocaleDateString() },
        { id: "seeders", header: "Seeders", accessorKey: "seeders", size: 85, meta: { fold: 1 } },
        { id: "accepted", header: "Eligibility", accessorFn: eligibility, size: 280, meta: { rawCell: true, compact: true, fold: 9 }, cell: ({ row: { original: release } }) => <Eligibility release={release} /> },
        { id: "actions", header: "Actions", enableHiding: false, size: 136, cell: ({ row: { original: release } }) => release.blocked
          ? <Button variant="default" size="sm" aria-label={`Allow again: ${release.title}`} disabled={blocked} loading={allowing === release.releaseId} onClick={() => void allow(release)}>Allow again</Button>
          : !release.accepted && release.overridable
          ? <Button variant="default" size="sm" aria-haspopup="dialog" aria-label={`Override rejection of ${release.title}`} disabled={blocked} onClick={() => { setOverrideError(""); setOverride(release); }}>Override</Button>
          : <Button variant={release.accepted ? undefined : "default"} size="sm" disabled={!release.accepted || blocked} loading={grabbing === release.releaseId} onClick={() => void grab(release)}>Grab</Button> },
      ]}
    />
    {override ? <OverrideDialog release={override} installed={hasFile ? releases.data?.qualityTarget?.installed ?? files[0]?.quality : undefined} busy={grabbing !== null} error={overrideError}
      onConfirm={() => void grab(override, true)} onCancel={() => setOverride(null)} /> : null}
    <SidePane opened={pane !== null && Boolean(item)} onClose={() => setPane(null)} size="md"
      title={pane === "tags" ? `Tags for ${item?.title ?? "title"}` : item?.title ?? "Details"}>
      {item && pane === "tags" ? <TitleTags item={item} /> : null}
      {item && pane === "details" ? <MovieDetails item={item} /> : null}
    </SidePane>
  </Stack>;
}
