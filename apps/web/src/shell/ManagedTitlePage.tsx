import { type DragEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDebouncedValue } from "@mantine/hooks";
import { Alert, Button, FileButton, Group, Modal, NativeSelect, Stack, Text, TextInput, Textarea, Title } from "@mantine/core";
import { api, type EpisodePresentation, type ManagedArtworkVariant, type ManagedMediaDetail, type ManagedMediaItem, type ManagedMediaPolicy, type ManagedMediaUpdate, type MetadataReview } from "../api";
import { DenseGrid, initialExplorerQuery, type ExplorerQuery } from "../admin/DenseGrid";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { MediaArtwork, movieSummary } from "../components/MovieMetadata";
import { MovieVersionSelect } from "../components/MovieVersionSelect";
import { CodecTag, distinctCodecs } from "../components/CodecTag";
import { RemuxTag } from "../components/RemuxTag";
import { QualityTag } from "../components/QualityTag";
import { VersionBadge } from "../components/VersionBadge";
import { metadataLabel } from "../state-label";
import { TitleTags } from "./ReleaseSearchPage";
import { useAutoSearch } from "./auto-search";
import { plural } from "./file-management-model";
import { describeCatalogPath, EPISODE_KEY, specialChoices } from "./IdentifyFile";
import "./managed-title.css";

import {
  isManageSection,
  managedTitleHref,
  matchingHref,
  releasesHref,
  type ManageSection,
  type ManagedTitleTarget,
} from "./control-routes";
export {
  isManageSection,
  managedTitleHref,
  releasesHref,
  type ManageSection,
  type ManagedTitleTarget,
};

/** The state that a title card and the quick panel show, in plain words. */
export function managedState(item: Pick<ManagedMediaItem, "acquisitionState" | "monitored">): string {
  return metadataLabel("state", item.acquisitionState ?? (item.monitored ? "wanted" : "unmonitored"));
}

interface ManageForm {
  wantedVersionProfileIds: readonly string[];
  title: string;
  year: string;
  overview: string;
  artworkUrl: string;
  destinationLibraryId: string;
  qualityProfile: ManagedMediaPolicy["qualityProfile"];
  languages: string;
  minimumAvailability: ManagedMediaPolicy["minimumAvailability"];
  monitorMode: ManagedMediaPolicy["monitorMode"];
  monitored: boolean;
}

function formFor(item: ManagedMediaItem): ManageForm {
  return {
    wantedVersionProfileIds: item.wantedVersionProfileIds ?? ["default"],
    title: item.title,
    year: item.year ? String(item.year) : "",
    overview: item.overview ?? "",
    artworkUrl: "",
    destinationLibraryId: item.destinationLibraryId ?? "",
    qualityProfile: item.qualityProfile === "any" || item.qualityProfile === "uhd" ? item.qualityProfile : "hd",
    languages: (item.preferredLanguages ?? []).join(", "),
    minimumAvailability: item.minimumAvailability === "announced" || item.minimumAvailability === "in-cinemas" ? item.minimumAvailability : "released",
    monitorMode: item.monitorMode === "future" || item.monitorMode === "missing" || item.monitorMode === "none" ? item.monitorMode : "all",
    monitored: item.monitored,
  };
}

const ARTWORK_TYPES = ["image/jpeg", "image/png", "image/webp"];
const ARTWORK_LIMIT = 8 * 1024 * 1024;
/** Files that the match list shows at once. The server allows no more in one answer. */
const MATCH_PAGE_SIZE = 200;
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error("The image could not be read."));
    reader.readAsDataURL(file);
  });
}

/** One artwork slot: preview, where the image comes from, upload and reset. */
function ArtworkSlot({ item, variant, busy, onUpload, onReset }: {
  item: ManagedMediaItem;
  variant: ManagedArtworkVariant;
  busy: "upload" | "reset" | "disabled" | null;
  onUpload: (file: File) => void;
  onReset: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const custom = item.customArtwork?.[variant] ?? false;
  const linked = variant === "poster" && (item.manualFields ?? []).includes("artworkUrl");
  const src = variant === "poster" ? item.artworkUrl : item.backdropUrl;
  const provider = item.provider === "tmdb" ? "TMDB" : "the metadata provider";
  const source = custom ? "Your uploaded image"
    : linked ? (src ? "Your image link" : "Removed by you")
    : src ? `From ${provider}` : `${provider === "TMDB" ? "TMDB" : "The metadata provider"} has no image`;
  const label = variant === "poster" ? "Poster" : "Backdrop";
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file && !busy) onUpload(file);
  };
  return (
    <div className="manage-artwork__slot" data-variant={variant}>
      <div className="manage-artwork__frame" data-dragging={dragging || undefined}
        onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={drop}>
        <MediaArtwork src={src} title={item.title} variant={variant} />
      </div>
      <div className="manage-artwork__meta">
        <Text fw={600}>{label}</Text>
        <Text size="sm" c="dimmed" data-testid={`artwork-source-${variant}`}>{source}</Text>
        <Group gap="xs" mt="xs">
          <FileButton accept={ARTWORK_TYPES.join(",")} onChange={file => { if (file) onUpload(file); }} disabled={busy !== null}>
            {props => <Button {...props} type="button" variant="default" size="sm" loading={busy === "upload"} aria-label={`Upload ${label.toLowerCase()} image`}>Upload image</Button>}
          </FileButton>
          {custom || linked ? <Button type="button" variant="default" size="sm" loading={busy === "reset"} disabled={busy !== null} onClick={onReset}
            aria-label={`Use the ${provider} ${label.toLowerCase()}`}>Use {provider === "TMDB" ? "TMDB" : "provider"} image</Button> : null}
        </Group>
        <Text size="xs" c="dimmed">JPEG, PNG or WebP, up to 8 MB. {variant === "poster" ? "Best at 2:3, for example 1000 × 1500." : "Best at 16:9, for example 1920 × 1080."} You can also drop a file on the image.</Text>
      </div>
    </div>
  );
}

const SECTIONS: ReadonlyArray<{ id: ManageSection; label: string; series?: true }> = [
  { id: "details", label: "Details" },
  { id: "artwork", label: "Artwork" },
  { id: "monitoring", label: "Monitoring and quality" },
  { id: "files", label: "Files" },
  { id: "episodes", label: "Episodes", series: true },
  { id: "remove", label: "Remove" },
];

/** The full management page for one managed title. Deep link: `#/admin/media/managed/<kind>/<id>`. */
export function ManagedTitlePage({ kind, id, section }: { kind: ManagedMediaItem["kind"]; id: string; section?: ManageSection }) {
  const client = useQueryClient();
  const [notice, setNotice, noticeSeverity, noticeRevision] = useActionFeedback();
  const autoSearch = useAutoSearch(setNotice);
  const [current, setCurrent] = useState<ManageSection>(section ?? "details");
  const detail = useQuery({
    queryKey: ["admin", "media", "managed", kind, id, "detail"],
    queryFn: ({ signal }) => api.managedMediaDetail(kind, id, signal),
    retry: false,
  });
  const item = detail.data?.item;
  const [form, setForm] = useState<ManageForm | null>(null);
  const [baseline, setBaseline] = useState<ManageForm | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [formError, setFormError] = useState("");
  const [removalPending, setRemovalPending] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [metadataReview, setMetadataReview] = useState<MetadataReview | null>(null);
  const [artworkBusy, setArtworkBusy] = useState<{ variant: ManagedArtworkVariant; action: "upload" | "reset" } | null>(null);
  const [artworkError, setArtworkError] = useState("");
  const [matchFileId, setMatchFileId] = useState("");
  const [matchSearch, setMatchSearch] = useState("");
  const [matchQuery] = useDebouncedValue(matchSearch.trim(), 300);
  const [matchEpisodeKey, setMatchEpisodeKey] = useState("");
  /** The person chose "Another number" and types the episode. */
  const [otherEpisode, setOtherEpisode] = useState(false);
  const [matchVersionId, setMatchVersionId] = useState("default");
  const [matchError, setMatchError] = useState<ReactNode>("");
  const [movePending, setMovePending] = useState<{ fileId: string; path: string; versionId: string; destination: string } | null>(null);
  const moveTrigger = useRef<HTMLElement | null>(null);
  const moveRow = useRef<HTMLElement | null>(null);
  const [episodeQuery, setEpisodeQuery] = useState<ExplorerQuery>(initialExplorerQuery);

  // Load the form once per title. A refetch after a save sets it again.
  useEffect(() => {
    if (!item || form) return;
    const next = formFor(item);
    setForm(next);
    setBaseline(next);
    setMatchVersionId(item.wantedVersionProfileIds?.[0] ?? "default");
  }, [item, form]);
  // A refresh can change the title while the form is open. Fields that the person did not edit
  // follow it, so a save does not store old provider text as an edit.
  useEffect(() => {
    if (!item || !form || !baseline) return;
    const next = formFor(item);
    const edited = Object.fromEntries(Object.entries(form).filter(([field, value]) =>
      JSON.stringify(value) !== JSON.stringify(baseline[field as keyof ManageForm])));
    setForm({ ...next, ...edited });
    setBaseline(next);
    // Only a new item starts this. The form and its baseline are read as they are at that time.
  }, [item]);

  const dirty = Boolean(form && baseline && JSON.stringify(form) !== JSON.stringify(baseline));
  // Warn before the browser leaves the page with unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // A deep link to a section scrolls to it after the title loads.
  const scrolled = useRef(false);
  useEffect(() => {
    if (!item || !section || scrolled.current) return;
    scrolled.current = true;
    document.getElementById(`manage-${section}`)?.scrollIntoView?.({ block: "start" });
  }, [item, section]);

  const versionProfiles = useQuery({ queryKey: ["version-profiles", "all"], queryFn: ({ signal }) => api.versionProfiles(signal), retry: false });
  const libraries = useQuery({ queryKey: ["admin", "libraries"], queryFn: api.libraries, retry: false });
  const writableDestinations = useQuery({ queryKey: ["admin", "acquisition", "destinations", kind], queryFn: () => api.importDestinations(kind), retry: false });
  const destinationBlocked = (libraryId?: string) => Boolean(libraryId && writableDestinations.data
    && !writableDestinations.data.libraries.some(library => library.id === libraryId));
  const matchLibraryId = versionProfiles.data?.profiles.find(profile => profile.id === matchVersionId)?.destinationLibraryId ?? form?.destinationLibraryId;
  const matchFiles = useQuery({
    queryKey: ["admin", "catalog", "match", matchLibraryId, matchQuery],
    queryFn: ({ signal }) => api.catalogPage({ pageSize: MATCH_PAGE_SIZE, libraryId: matchLibraryId, ...(matchQuery ? { search: matchQuery } : {}), signal }),
    enabled: Boolean(item && matchLibraryId),
    // The last list stays on screen while a new search of the same library runs.
    placeholderData: (previous, query) => query?.queryKey[3] === matchLibraryId ? previous : undefined,
    retry: false,
  });
  const matchTotal = matchFiles.data?.total ?? 0;
  // The list does not show the answer for the typed text yet.
  const matchSearching = matchSearch.trim() !== matchQuery || matchFiles.isPlaceholderData;
  const episodePage = useQuery({
    queryKey: ["admin", "media", "episodes", id, episodeQuery],
    queryFn: ({ signal }) => api.managedEpisodes(id, episodeQuery, signal),
    enabled: kind === "series",
    placeholderData: keepPreviousData,
  });

  const refreshAll = async () => {
    await Promise.all([
      detail.refetch(),
      client.invalidateQueries({ queryKey: ["admin", "media", "managed"] }),
      // Media shows the same artwork and titles.
      client.invalidateQueries({ queryKey: ["library"] }),
    ]);
  };

  const libraryName = (libraryId: string) => libraries.data?.libraries.find(library => library.id === libraryId)?.name ?? "Unknown library";
  const wantedMoveVersions = new Set(item?.wantedVersionProfileIds ?? ["default"]);
  const isMoveRecovery = (file: { fileId?: string; versionId?: string }) => Boolean(file.versionId && file.versionId !== "default"
    && item?.acquiredGuid === `file:${file.fileId}`);
  const moveTargets = (file: { fileId?: string; libraryId: string; versionId?: string }) => item?.kind === "movie" && ((file.versionId ?? "default") === "default" || isMoveRecovery(file))
    ? (versionProfiles.data?.profiles ?? []).filter(profile => profile.id !== "default"
      && wantedMoveVersions.has(profile.id)
      && (!isMoveRecovery(file) || profile.id === file.versionId)
      && !detail.data?.files.some(other => other.fileId !== file.fileId && (other.versionId ?? "default") === profile.id)
      && (profile.destinationLibraryId ?? item.destinationLibraryId) === file.libraryId)
    : [];

  if (detail.isLoading) return <Text role="status" aria-busy="true" className="manage-page">Loading title…</Text>;
  if (detail.isError || !item || !detail.data) {
    return <Stack className="manage-page" gap="md">
      <a href="#/admin/media/managed" className="media-back">Managed titles</a>
      <Alert color="red" title="This title could not be loaded" role="alert">
        <Group justify="space-between" align="center">
          <Text size="sm">{detail.error instanceof Error ? detail.error.message : "The title may have been removed."}</Text>
          <Button variant="default" onClick={() => void detail.refetch()}>Retry</Button>
        </Group>
      </Alert>
    </Stack>;
  }
  const files: ManagedMediaDetail["files"] = detail.data.files;

  const save = async (confirmed = false) => {
    if (!form || working) return;
    setFormError("");
    if (!form.title.trim()) { setFormError("Enter a title."); return; }
    if (kind === "movie") {
      if (!form.wantedVersionProfileIds.length) { setFormError("Select at least one version."); return; }
      const selected = new Set(form.wantedVersionProfileIds);
      const removed = new Set((item.wantedVersionProfileIds ?? ["default"]).filter(value => !selected.has(value)));
      const retained = files.filter(file => removed.has(file.versionId ?? "default"));
      if (removed.size && retained.length && !confirmed) { setRemovalPending(true); return; }
    }
    const update: ManagedMediaUpdate = {
      ...(kind === "movie" ? { wantedVersionProfileIds: form.wantedVersionProfileIds } : {}),
      ...(form.destinationLibraryId && form.destinationLibraryId !== item.destinationLibraryId ? { destinationLibraryId: form.destinationLibraryId } : {}),
      qualityProfile: form.qualityProfile,
      languages: form.languages.split(",").map(value => value.trim()).filter(Boolean),
      minimumAvailability: form.minimumAvailability,
      ...(kind === "series" ? { monitorMode: form.monitorMode } : { monitored: form.monitored }),
      ...(form.title.trim() !== item.title ? { title: form.title.trim() } : {}),
      ...(form.year && Number(form.year) !== item.year ? { year: Number(form.year) } : {}),
      ...(form.overview !== (item.overview ?? "") ? { overview: form.overview } : {}),
      ...(form.artworkUrl.trim() ? { artworkUrl: form.artworkUrl.trim() } : {}),
    };
    setWorking("save");
    try {
      await api.updateManagedMedia(kind, id, update);
      setRemovalPending(false);
      setNotice(`${form.title.trim()} saved.`);
      await refreshAll();
      setForm(null);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "The title could not be saved.");
    } finally {
      setWorking(null);
    }
  };

  const refreshMetadata = async (reviewToken?: string) => {
    setWorking("refresh");
    try {
      await api.refreshManagedMedia(kind, id, reviewToken);
      setMetadataReview(null);
      setNotice(`${item.title} metadata refreshed. Your edited fields were kept.`);
      await refreshAll();
      if (kind === "series") await episodePage.refetch();
    } catch (error) {
      const review = (error as { review?: MetadataReview }).review;
      if (review) { setMetadataReview(review); return; }
      setNotice(error instanceof Error ? error.message : "Metadata refresh failed.", "error");
    } finally {
      setWorking(null);
    }
  };

  const uploadArtwork = async (variant: ManagedArtworkVariant, file: File) => {
    setArtworkError("");
    if (!ARTWORK_TYPES.includes(file.type)) { setArtworkError("Choose a JPEG, PNG or WebP image."); return; }
    if (file.size > ARTWORK_LIMIT) { setArtworkError("Choose an image smaller than 8 MB."); return; }
    setArtworkBusy({ variant, action: "upload" });
    try {
      await api.uploadManagedArtwork(kind, id, variant, await readBase64(file));
      setNotice(`${variant === "poster" ? "Poster" : "Backdrop"} updated for ${item.title}. Media shows it too.`);
      await refreshAll();
    } catch (error) {
      setArtworkError(error instanceof Error ? error.message : "The image could not be uploaded.");
    } finally {
      setArtworkBusy(null);
    }
  };

  const resetArtwork = async (variant: ManagedArtworkVariant) => {
    setArtworkError("");
    setArtworkBusy({ variant, action: "reset" });
    try {
      await api.resetManagedArtwork(kind, id, variant);
      setNotice(`${item.title} uses the provider ${variant} again.`);
      await refreshAll();
    } catch (error) {
      setArtworkError(error instanceof Error ? error.message : "The image could not be reset.");
    } finally {
      setArtworkBusy(null);
    }
  };

  const openMove = async (file: { fileId: string; path: string; versionId: string }, trigger: HTMLElement) => {
    moveTrigger.current = trigger;
    moveRow.current = document.getElementById(`managed-file-${file.fileId}`);
    setWorking("move-preview");
    setMatchError("");
    try {
      const preview = await api.previewManagedMediaMove(kind, id, file.fileId, file.versionId);
      setMovePending({ ...file, path: preview.rename.source, destination: preview.rename.destination });
    } catch (error) { setMatchError(error instanceof Error ? error.message : "The move could not be prepared."); }
    finally { setWorking(null); }
  };
  const returnMoveFocus = () => {
    const target = moveTrigger.current?.isConnected && !moveTrigger.current.matches(":disabled") ? moveTrigger.current : moveRow.current;
    if (target?.isConnected) target.focus();
  };

  const matchFile = async (trigger: HTMLElement) => {
    if (!matchFileId || (kind === "series" && !EPISODE_KEY.test(matchEpisodeKey))) return;
    const selectedFile = matchFiles.data?.items.find(file => file.fileId === matchFileId);
    if (selectedFile?.itemKey === id && moveTargets(selectedFile).some(profile => profile.id === matchVersionId)) {
      await openMove({ fileId: selectedFile.fileId, path: selectedFile.path, versionId: matchVersionId }, trigger);
      return;
    }
    setMatchError("");
    setWorking("match");
    try {
      // The person chose the number, so one that the series does not list becomes a local episode.
      const result = kind === "series"
        ? await api.matchManagedEpisode(id, matchFileId, matchEpisodeKey)
        : await api.matchManagedMedia(kind, id, matchFileId, undefined, matchVersionId);
      setNotice(["Catalog file matched.", ...(result.warnings ?? [])].join(" "), result.warnings?.length ? "warning" : "success");
      setMatchFileId("");
      setMatchEpisodeKey("");
      setOtherEpisode(false);
      await Promise.all([refreshAll(), matchFiles.refetch(), kind === "series" && episodePage.refetch()]);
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
      const result = await api.matchManagedMedia("movie", id, movePending.fileId, undefined, movePending.versionId, true, movePending.destination);
      setNotice(["File moved to version.", ...(result.warnings ?? [])].join(" "), result.warnings?.length ? "warning" : "success");
      setMovePending(null);
      setMatchFileId("");
      await Promise.all([refreshAll(), matchFiles.refetch()]);
    } catch (error) {
      setMatchError(error instanceof Error ? error.message : "The file could not be moved.");
    } finally {
      setWorking(null);
    }
  };

  const remove = async () => {
    setWorking("delete");
    try {
      await api.deleteManagedMedia(kind, id);
      setDeletePending(false);
      await client.invalidateQueries({ queryKey: ["admin", "media", "managed"] });
      window.location.hash = "/admin/media/managed";
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The title could not be removed.", "error");
      setDeletePending(false);
    } finally {
      setWorking(null);
    }
  };

  const goTo = (target: ManageSection) => {
    setCurrent(target);
    document.getElementById(`manage-${target}`)?.scrollIntoView?.({ block: "start", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    window.history.replaceState(window.history.state, "", managedTitleHref(kind, id, target));
  };

  const facts = [kind === "movie" ? "Movie" : "Series", movieSummary(item), item.metadataSnapshot?.certification].filter(Boolean).join(" · ");
  const qualities = item.fileQualities?.length ? item.fileQualities : [...new Set(files.map(file => file.quality || "unknown"))];
  const destination = libraries.data?.libraries.find(library => library.id === item.destinationLibraryId)?.name;
  const canAutoSearch = item.monitored && item.acquisitionState !== "available";
  const sections = SECTIONS.filter(entry => !entry.series || kind === "series");

  return (
    <div className="manage-page">
      <a href="#/admin/media/managed" className="media-back">Managed titles</a>
      <header className="manage-hero">
        {item.backdropUrl ? <img className="manage-hero__backdrop" src={item.backdropUrl} alt="" aria-hidden="true" /> : null}
        <div className="manage-hero__poster"><MediaArtwork src={item.artworkUrl} title={item.title} /></div>
        <div className="manage-hero__copy">
          <Title order={1} className="manage-hero__title">{item.title}</Title>
          <Text size="sm" c="dimmed" className="manage-hero__facts">{facts}</Text>
          <div className="manage-hero__tags" aria-label="Status and quality">
            <span className="tantalar-metadata-tag" data-kind="state">{managedState(item)}</span>
            {qualities.length ? qualities.map(quality => <QualityTag key={quality} value={quality} />) : <span className="tantalar-metadata-tag">No file</span>}
            {distinctCodecs([...item.videoCodecs ?? [], ...files.map(file => file.videoCodec)]).map(codec => <CodecTag key={codec} value={codec} />)}
            <RemuxTag value={item.bluRayRemux || files.some(file => file.bluRayRemux)} />
            {item.qualityProfile ? <QualityTag value={item.qualityProfile} role="target" /> : null}
          </div>
          {destination ? <Text size="sm">Saves to {destination}</Text> : null}
          <Group gap="xs" mt="sm" className="manage-hero__actions">
            <Button component="a" href={releasesHref(kind, id)} size="sm">Search releases</Button>
            {canAutoSearch ? <Button type="button" variant="default" size="sm" loading={autoSearch.isRunning(item)} onClick={() => void autoSearch.run(item)}>Auto search</Button> : null}
            <Button type="button" variant="default" size="sm" loading={working === "refresh"} disabled={Boolean(working)} onClick={() => void refreshMetadata()}>Refresh metadata</Button>
          </Group>
        </div>
      </header>

      <ActionNotice message={notice} title={item.title} severity={noticeSeverity} revision={noticeRevision} />
      {metadataReview ? <section className="manage-review" role="region" aria-label="Review metadata changes">
        <Title order={2} size="h4">Review metadata changes</Title>
        {metadataReview.changes.map(change => <div key={change.label}><Text fw={600} size="sm">{change.label}</Text><Text size="sm">Current: {change.before}</Text><Text size="sm">Provider: {change.after}</Text></div>)}
        <Group><Button type="button" variant="default" onClick={() => setMetadataReview(null)}>Keep current metadata</Button><Button type="button" loading={working === "refresh"} onClick={() => void refreshMetadata(metadataReview.token)}>Apply reviewed changes</Button></Group>
      </section> : null}

      <div className="manage-layout">
        <nav className="manage-nav" aria-label="Title sections">
          {sections.map(entry => <button key={entry.id} type="button" className="manage-nav__link" aria-current={current === entry.id ? "location" : undefined} onClick={() => goTo(entry.id)}>{entry.label}</button>)}
        </nav>

        {/* Not a form: the tag editor and file matching inside keep their own Enter behaviour. */}
        <div className="manage-content">
          <section id="manage-details" className="manage-section" aria-labelledby="manage-details-heading">
            <Title order={2} size="h3" id="manage-details-heading">Details</Title>
            <Text size="sm" c="dimmed">Changes here stay when you refresh metadata. {item.manualFields?.length ? `Edited by you: ${item.manualFields.map(field => field === "artworkUrl" ? "poster" : field).join(", ")}.` : ""}</Text>
            {form ? <div className="manage-fields">
              <TextInput label="Title" name="title" autoComplete="off" value={form.title} required onChange={event => setForm({ ...form, title: event.currentTarget.value })} />
              <TextInput label="Year" name="year" type="number" inputMode="numeric" autoComplete="off" min={1800} max={3000} value={form.year} onChange={event => setForm({ ...form, year: event.currentTarget.value })} className="manage-fields__year" />
              <Textarea label="Overview" name="overview" minRows={4} autosize value={form.overview} placeholder={item.metadataSnapshot?.overview || "Add a short description of this title."} onChange={event => setForm({ ...form, overview: event.currentTarget.value })} className="manage-fields__wide" />
            </div> : null}
            <dl className="manage-facts">
              <dt>Genres</dt><dd>{item.metadataSnapshot?.genres.length ? item.metadataSnapshot.genres.join(", ") : "Unknown"}</dd>
              <dt>{kind === "series" ? "First aired" : "Released"}</dt><dd>{item.metadataSnapshot?.releaseDate ?? "Unknown"}</dd>
              <dt>Rating</dt><dd>{item.metadataSnapshot?.rating != null && item.metadataSnapshot.voteCount > 0 ? `${item.metadataSnapshot.rating.toFixed(1)}/10 from ${item.metadataSnapshot.voteCount.toLocaleString()} votes` : "Unknown"}</dd>
              <dt>Provider</dt><dd>{item.provider ? `${item.provider === "tmdb" ? "TMDB" : item.provider}${item.externalId ? ` · ${item.externalId}` : ""}` : "Unknown"}</dd>
            </dl>
            <TitleTags item={item} />
          </section>

          <section id="manage-artwork" className="manage-section" aria-labelledby="manage-artwork-heading">
            <Title order={2} size="h3" id="manage-artwork-heading">Artwork</Title>
            <Text size="sm" c="dimmed">Your images replace the provider images in Control, Media, and Jellyfin and Emby apps. A metadata refresh keeps them.</Text>
            {artworkError ? <Alert color="red" role="alert" title="Artwork not changed">{artworkError}</Alert> : null}
            <div className="manage-artwork">
              {(["poster", "backdrop"] as const).map(variant => <ArtworkSlot key={variant} item={item} variant={variant}
                busy={artworkBusy?.variant === variant ? artworkBusy.action : artworkBusy ? "disabled" : null}
                onUpload={file => void uploadArtwork(variant, file)} onReset={() => void resetArtwork(variant)} />)}
            </div>
            {form ? <TextInput label="Poster image link" name="artworkUrl" type="url" autoComplete="off" spellCheck={false}
              placeholder="https://image.tmdb.org/t/p/original/…"
              description="Use a TMDB image address instead of an upload. It replaces an uploaded poster when you save."
              value={form.artworkUrl} onChange={event => setForm({ ...form, artworkUrl: event.currentTarget.value })} className="manage-fields__link" /> : null}
          </section>

          <section id="manage-monitoring" className="manage-section" aria-labelledby="manage-monitoring-heading">
            <Title order={2} size="h3" id="manage-monitoring-heading">Monitoring and quality</Title>
            {form ? <div className="manage-fields">
              {kind === "series" ? (
                <NativeSelect label="Monitor" value={form.monitorMode} onChange={event => setForm({ ...form, monitorMode: event.currentTarget.value as ManageForm["monitorMode"] })}
                  data={[{ value: "all", label: "All episodes" }, { value: "future", label: "Future episodes" }, { value: "missing", label: "Missing episodes" }, { value: "none", label: "None" }]} />
              ) : (
                <NativeSelect label="Monitor" value={form.monitored ? "yes" : "no"} onChange={event => setForm({ ...form, monitored: event.currentTarget.value === "yes" })}
                  description="Monitored titles get automatic searches and upgrades."
                  data={[{ value: "yes", label: "Monitored" }, { value: "no", label: "Unmonitored" }]} />
              )}
              <NativeSelect label="Quality profile" value={form.qualityProfile} onChange={event => setForm({ ...form, qualityProfile: event.currentTarget.value as ManageForm["qualityProfile"] })}
                data={[{ value: "any", label: "Any quality" }, { value: "hd", label: "HD — prefer 1080p" }, { value: "uhd", label: "UHD — prefer 2160p" }]} />
              <NativeSelect label="Minimum availability" value={form.minimumAvailability} onChange={event => setForm({ ...form, minimumAvailability: event.currentTarget.value as ManageForm["minimumAvailability"] })}
                data={[{ value: "announced", label: "Announced" }, { value: "in-cinemas", label: "In cinemas" }, { value: "released", label: "Released" }]} />
              <TextInput label="Languages" name="languages" autoComplete="off" description="Separate languages with commas. Leave empty to accept all." value={form.languages} onChange={event => setForm({ ...form, languages: event.currentTarget.value })} />
              <NativeSelect label="Destination library" value={form.destinationLibraryId} className="manage-fields__wide"
                onChange={event => setForm({ ...form, destinationLibraryId: event.currentTarget.value })}
                description={destinationBlocked(item.destinationLibraryId) ? "Tantalar cannot write to this library. You can still save the title details. New downloads need a writable library." : undefined}
                data={(libraries.data?.libraries ?? [])
                  .filter(library => library.enabled && (library.kind === "mixed" || library.kind === kind))
                  .map(library => destinationBlocked(library.id)
                    // The server keeps the current library for metadata edits and rejects a change to another unwritable library.
                    ? { value: library.id, label: `${library.name} (not writable)`, disabled: library.id !== item.destinationLibraryId }
                    : { value: library.id, label: library.name })} />
              {kind === "movie" ? <div className="manage-fields__wide"><MovieVersionSelect value={form.wantedVersionProfileIds} disabled={Boolean(working)}
                change={wantedVersionProfileIds => { setRemovalPending(false); setForm({ ...form, wantedVersionProfileIds }); }} /></div> : null}
            </div> : null}
            {removalPending && form ? <div className="manage-confirm" role="region" aria-label="Confirm version removal">
              <Text size="sm">The versions you removed have files. Their files and jobs stay. Future searches stop for these versions.</Text>
              <Group gap="xs"><Button type="button" variant="default" onClick={() => { setRemovalPending(false); setForm({ ...form, wantedVersionProfileIds: item.wantedVersionProfileIds ?? ["default"] }); }}>Keep versions</Button>
                <Button type="button" disabled={Boolean(working)} onClick={() => void save(true)}>Confirm version removal</Button></Group>
            </div> : null}
          </section>

          <div className="manage-savebar" data-dirty={dirty || undefined} role="group" aria-label="Save changes">
            {formError ? <Text role="alert" size="sm" c="var(--tantalar-color-danger)">{formError}</Text>
              : <Text size="sm" c="dimmed" aria-live="polite">{dirty ? "You have unsaved changes." : "All changes saved."}</Text>}
            <Group gap="xs">
              <Button type="button" variant="default" disabled={!dirty || Boolean(working)} onClick={() => { setForm(baseline); setFormError(""); setRemovalPending(false); }}>Discard</Button>
              <Button type="button" onClick={() => void save()} loading={working === "save"} disabled={!dirty || Boolean(working) || (kind === "movie" && !form?.wantedVersionProfileIds.length)}>Save changes</Button>
            </Group>
          </div>

          <section id="manage-files" className="manage-section" aria-labelledby="manage-files-heading">
            <Title order={2} size="h3" id="manage-files-heading">Files</Title>
            {files.length ? <div className="manage-files">
              {files.map(file => {
                const targets = moveTargets(file);
                return <div key={file.fileId} id={`managed-file-${file.fileId}`} className="tantalar-managed-file" role="group" tabIndex={-1} aria-label={`File ${fileName(file.path)}`}>
                  <span className="tantalar-file-tags"><QualityTag value={file.quality} /><CodecTag value={file.videoCodec} /><RemuxTag value={file.bluRayRemux} /></span>
                  <span className="manage-files__name" title={file.path}>{fileName(file.path)}</span>
                  <span className="manage-files__library">{libraryName(file.libraryId)}{kind === "series" ? ` · ${file.itemKey.split(":")[1] ?? ""}` : ""}</span>
                  <VersionBadge {...file} />
                  {targets.length ? <Button type="button" size="xs" variant="default" loading={working === "move-preview"} disabled={Boolean(working)}
                    onClick={event => { setMatchError(""); void openMove({ fileId: file.fileId, path: file.path, versionId: targets[0]!.id }, event.currentTarget); }}>
                    {isMoveRecovery(file) ? "Retry move" : "Move to version"}</Button> : null}
                </div>;
              })}
            </div> : <Text size="sm" c="dimmed">No file yet. {item.monitored ? "Tantalar is looking for this title." : "This title is unmonitored. Search releases to choose one."}</Text>}
            {qualities.includes("unknown") ? <Text size="sm" c="dimmed">Tantalar could not read the quality of a file from its name. It does not replace a file of unknown quality automatically.</Text> : null}

            <Title order={3} size="h5" mt="md">Match a file from the library</Title>
            {/* One column: the selectors share one width, and a long file name gets the full row. */}
            <div className="manage-fields manage-match">
              {kind === "movie" ? <NativeSelect label="File version" value={matchVersionId} onChange={event => { setMatchVersionId(event.currentTarget.value); setMatchFileId(""); setMatchError(""); }}
                data={(item.wantedVersionProfileIds ?? ["default"]).map(value => ({ value, label: versionProfiles.data?.profiles.find(profile => profile.id === value)?.name ?? (value === "default" ? "Default" : "Unavailable version") }))} /> : null}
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
              {kind === "series" ? <EpisodeChoice detail={detail.data} value={matchEpisodeKey} other={otherEpisode}
                onChange={(value, other) => { setMatchEpisodeKey(value); setOtherEpisode(other); setMatchError(""); }} /> : null}
            </div>
            {kind === "series" ? <Text size="sm" c="dimmed">A number that the series does not list is saved as a local episode.</Text> : null}
            {matchFiles.isError ? <Alert color="red" role="alert">{matchFiles.error.message}</Alert> : null}
            {matchError ? <Text role="alert" size="sm" c="var(--tantalar-color-danger)">{matchError}</Text> : null}
            <Group><Button type="button" variant="default" loading={working === "match"} disabled={!matchFileId || (kind === "series" && !EPISODE_KEY.test(matchEpisodeKey))} onClick={event => void matchFile(event.currentTarget)}>Match file</Button></Group>
          </section>

          {kind === "series" ? <section id="manage-episodes" className="manage-section" aria-labelledby="manage-episodes-heading">
            <Title order={2} size="h3" id="manage-episodes-heading">Episodes</Title>
            {episodePage.isError ? <Alert color="red" role="alert">{episodePage.error.message}</Alert> : null}
            <DenseGrid<EpisodePresentation> testId="series-episodes-grid" ariaLabel="series episodes" data={episodePage.data?.items ?? []} total={episodePage.data?.total ?? 0}
              onQueryChange={setEpisodeQuery} loading={episodePage.isFetching} defaultView="list"
              emptyMessage="No episodes. Refresh metadata to get them."
              artwork={episode => <MediaArtwork src={episode.artworkUrl} title={episode.title} variant="backdrop" />}
              filters={[{ id: "season", label: "Season", options: (episodePage.data?.facets.season ?? []).map(value => ({ value, label: `Season ${value}` })) }]}
              columns={[
                { id: "title", header: "Title", accessorKey: "title", size: 240 },
                { id: "episodeKey", header: "Episode", accessorKey: "episodeKey", size: 100, meta: { compact: true } },
                { id: "airDate", header: "Air date", accessorKey: "airDate", size: 115 },
                { id: "runtimeMinutes", header: "Runtime", accessorKey: "runtimeMinutes", size: 90, cell: ({ row }) => row.original.runtimeMinutes ? `${row.original.runtimeMinutes} min` : "Unknown" },
                { id: "actions", header: "Actions", enableHiding: false, size: 160, cell: ({ row }) => <Button component="a" href={releasesHref(kind, id, row.original.episodeKey)} size="xs" variant="default">Search releases</Button> },
              ]}
            />
          </section> : null}

          <section id="manage-remove" className="manage-section manage-section--danger" aria-labelledby="manage-remove-heading">
            <Title order={2} size="h3" id="manage-remove-heading">Remove from managed titles</Title>
            <Text size="sm" c="dimmed">Tantalar stops searching for this title. Files on disk stay, and Media keeps playing them.</Text>
            <Group><Button type="button" color="red" variant="outline" loading={working === "delete"} onClick={() => setDeletePending(true)}>Remove title</Button></Group>
          </section>
        </div>
      </div>

      <ConfirmDialog opened={deletePending} title={`Remove ${item.title} from managed titles?`} confirmLabel="Remove title" busy={working === "delete"}
        onCancel={() => setDeletePending(false)} onConfirm={() => void remove()}>
        Tantalar stops managing this title. Files on disk stay. Uploaded artwork is deleted.
      </ConfirmDialog>

      <Modal returnFocus={false} onExitTransitionEnd={returnMoveFocus} opened={movePending !== null} onClose={() => { if (!working) setMovePending(null); }} title="Move file to version" centered>
        {movePending ? <Stack gap="sm">
          <Text size="sm">{isMoveRecovery(files.find(file => file.fileId === movePending.fileId) ?? {})
            ? `Retry the move of ${fileName(movePending.path)} to ${versionProfiles.data?.profiles.find(profile => profile.id === movePending.versionId)?.name}?`
            : `Move ${fileName(movePending.path)} from Default to ${versionProfiles.data?.profiles.find(profile => profile.id === movePending.versionId)?.name}?`}</Text>
          <NativeSelect label="Target version" value={movePending.versionId} disabled={Boolean(working)}
            onChange={event => void openMove({ ...movePending, versionId: event.currentTarget.value }, moveTrigger.current ?? event.currentTarget)}
            data={moveTargets(files.find(file => file.fileId === movePending.fileId) ?? { libraryId: matchLibraryId ?? "" }).map(profile => ({ value: profile.id, label: profile.name }))} />
          <Text size="sm">New file name: {fileName(movePending.destination)}</Text>
          <Text size="sm">The file is renamed. If no Default file remains, Default becomes wanted again when monitored and still wanted.</Text>
          {matchError ? <Text role="alert" size="sm" c="var(--tantalar-color-danger)">{matchError}</Text> : null}
          <Group justify="flex-end">
            <Button variant="default" disabled={Boolean(working)} onClick={() => setMovePending(null)}>Cancel</Button>
            <Button loading={working === "move" || working === "move-preview"} onClick={() => void moveFile()}>Confirm move</Button>
          </Group>
        </Stack> : null}
      </Modal>
    </div>
  );
}

const OTHER_EPISODE = "other";

/**
 * The episode of a manual match: a listed episode, a listed special,
 * the next free special, or another number that the person types.
 */
function EpisodeChoice({ detail, value, other, onChange }: {
  detail: ManagedMediaDetail | undefined;
  value: string;
  other: boolean;
  onChange: (value: string, other: boolean) => void;
}) {
  const episodes = detail?.item.episodes ?? [];
  const listed = episodes.filter(episode => !/^S0+E/i.test(episode.episodeKey)).map(episode => ({ value: episode.episodeKey, label: `${episode.episodeKey} · ${episode.title}` }));
  const specials = detail ? specialChoices(detail, true) : [];
  const choices = [...specials, ...listed];
  // A number from the file name that the series does not list shows as another number.
  const typed = other || (value !== "" && !choices.some(choice => choice.value === value));
  return <>
    <NativeSelect label="Episode" value={typed ? OTHER_EPISODE : value}
      onChange={event => event.currentTarget.value === OTHER_EPISODE ? onChange("", true) : onChange(event.currentTarget.value, false)}
      data={[{ value: "", label: "Choose an episode" }, ...choices, { value: OTHER_EPISODE, label: "Another number…" }]} />
    {typed ? <TextInput label="Episode number" placeholder="S01E01" value={value}
      error={value && !EPISODE_KEY.test(value) ? "Use the form S01E01. For a special, use S00." : undefined}
      onChange={event => onChange(event.currentTarget.value.trim().toUpperCase(), true)} /> : null}
  </>;
}
