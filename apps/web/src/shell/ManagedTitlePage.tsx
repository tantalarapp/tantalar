import { type DragEvent, Fragment, type MouseEvent, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, FileButton, Group, NativeSelect, Stack, Text, TextInput, Textarea, Title } from "@mantine/core";
import { api, type ApiError, type ManagedArtworkVariant, type ManagedMediaItem, type ManagedMediaPolicy, type ManagedMediaUpdate, type MetadataReview } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { knownMovieSummary, MediaArtwork } from "../components/MovieMetadata";
import { MovieVersionSelect } from "../components/MovieVersionSelect";
import { CodecTag, distinctCodecs, fullName } from "../components/CodecTag";
import { RemuxTag } from "../components/RemuxTag";
import { QualityTag } from "../components/QualityTag";
import { metadataLabel } from "../state-label";
import { TitleTags } from "./ReleaseSearchPage";
import { useAutoSearch } from "./auto-search";
import { BackToList } from "./BackToList";
import { MANAGED_LIST_HREF } from "./managed-list-return";
import { useSectionScroll } from "./section-scroll";
import { type Backlog, largeCount, LargeMonitoringDialog, searchesPastEpisodes, wantsPastEpisodes } from "./large-monitoring";
import { ManagedTitleFiles } from "./ManagedTitleFiles";
import { ManagedTitleHistory } from "./ManagedTitleHistory";
import { TitleAvailability } from "./TitleAvailability";
import "./managed-title.css";

import {
  isManageSection,
  managedTitleHref,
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
  /** "inherit" follows the quality profile. */
  videoCodec: NonNullable<ManagedMediaItem["videoCodecOverride"]> | "inherit";
  languages: string;
  minimumAvailability: ManagedMediaPolicy["minimumAvailability"];
  monitorMode: ManagedMediaPolicy["monitorMode"];
  searchSpecials: boolean;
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
    videoCodec: item.videoCodecOverride ?? "inherit",
    languages: (item.preferredLanguages ?? []).join(", "),
    minimumAvailability: item.minimumAvailability === "announced" || item.minimumAvailability === "in-cinemas" ? item.minimumAvailability : "released",
    monitorMode: item.monitorMode === "future" || item.monitorMode === "missing" || item.monitorMode === "none" ? item.monitorMode : "all",
    searchSpecials: item.searchSpecials === true,
    monitored: item.monitored,
  };
}

/** Help goes below the input, so the inputs of one row stay on one line. */
const HELP_BELOW: ("label" | "input" | "description" | "error")[] = ["label", "input", "description", "error"];

const ARTWORK_TYPES = ["image/jpeg", "image/png", "image/webp"];
const ARTWORK_LIMIT = 8 * 1024 * 1024;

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

/** What removing managed titles does. One title and a bulk removal say the same. */
export function RemovalEffects({ count }: { count: number }) {
  return <Text size="sm">
    Files in your libraries stay on disk. Tantalar stops managing {count === 1 ? "this title" : "these titles"} and searching for new releases.
    Downloads that are not in a library yet are cancelled and deleted. Uploaded artwork and tags are deleted.
  </Text>;
}

const SECTIONS: ReadonlyArray<{ id: ManageSection; label: string; only?: ManagedMediaItem["kind"] }> = [
  { id: "details", label: "Details" },
  { id: "artwork", label: "Artwork" },
  { id: "monitoring", label: "Monitoring and quality" },
  { id: "files", label: "Files", only: "movie" },
  { id: "episodes", label: "Episodes and files", only: "series" },
  { id: "history", label: "History" },
];

/** The list of files or episodes can be long, so it has its own view. The other sections share one. */
const viewOf = (section: ManageSection) => section === "files" || section === "episodes" ? "list" : section === "history" ? "history" : "overview";

/** The section that a link opens. The files of a series are with its episodes, and a film has no episodes. */
const sectionOf = (kind: ManagedMediaItem["kind"], section: unknown): ManageSection =>
  !isManageSection(section) ? "details" : kind === "series" ? section === "files" ? "episodes" : section : section === "episodes" ? "details" : section;

/** The sections of the shared view, in page order. */
const OVERVIEW = SECTIONS.map(entry => entry.id).filter(section => viewOf(section) === "overview");

/** The full management page for one managed title. Deep link: `#/admin/media/managed/<kind>/<id>`. */
export function ManagedTitlePage({ kind, id, section }: { kind: ManagedMediaItem["kind"]; id: string; section?: ManageSection }) {
  const client = useQueryClient();
  const [notice, setNotice, noticeSeverity, noticeRevision] = useActionFeedback();
  const autoSearch = useAutoSearch(setNotice);
  const [current, setCurrent] = useState<ManageSection>(() => sectionOf(kind, section));
  const view = viewOf(current);
  // The list loads when its section opens for the first time. It then keeps its page, search and choices.
  const [visited, setVisited] = useState<ReadonlySet<ManageSection>>(() => new Set([current]));
  const detail = useQuery({
    queryKey: ["admin", "media", "managed", kind, id, "summary"],
    queryFn: ({ signal }) => api.managedMediaSummary(kind, id, signal),
    retry: false,
  });
  const item = detail.data?.item;
  const [form, setForm] = useState<ManageForm | null>(null);
  const [baseline, setBaseline] = useState<ManageForm | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [formError, setFormError] = useState("");
  const [removalPending, setRemovalPending] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [leavePending, setLeavePending] = useState(false);
  const [metadataReview, setMetadataReview] = useState<MetadataReview | null>(null);
  const [artworkBusy, setArtworkBusy] = useState<{ variant: ManagedArtworkVariant; action: "upload" | "reset" } | null>(null);
  const [artworkError, setArtworkError] = useState("");
  const [backlog, setBacklog] = useState<Backlog | null>(null);

  // Load the form once per title. A refetch after a save sets it again.
  useEffect(() => {
    if (!item || form) return;
    const next = formFor(item);
    setForm(next);
    setBaseline(next);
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

  const mark = (target: ManageSection) => {
    setCurrent(target);
    window.history.replaceState(window.history.state, "", managedTitleHref(kind, id, target));
  };
  const loaded = Boolean(item && form);
  // While the person scrolls, the link of the section on screen is marked.
  const aimAt = useSectionScroll({ ids: OVERVIEW, prefix: "manage-", active: loaded && view === "overview",
    onSection: seen => { if (seen !== current) mark(seen); } });
  // On a phone the section links scroll sideways. The marked one goes to the middle.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const link = nav.current?.querySelector<HTMLElement>("[aria-current]");
    if (nav.current && link) nav.current.scrollLeft = link.offsetLeft - (nav.current.clientWidth - link.offsetWidth) / 2;
  }, [current, loaded]);
  // Only a deep link or a change of view needs to wait for the form and section to mount.
  const pendingSection = useRef<ManageSection | null>(section ? current : null);
  const revealSection = (target: ManageSection, smooth: boolean) => {
    pendingSection.current = null;
    if (viewOf(target) === "overview") aimAt(target);
    document.getElementById(`manage-${target}`)?.scrollIntoView?.({ block: "start",
      behavior: smooth && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "smooth" : "auto" });
  };
  useEffect(() => {
    if (loaded && pendingSection.current) revealSection(pendingSection.current, false);
  });

  const goTo = (target: ManageSection) => {
    // Selecting the current tab again does not cause a render.
    if (loaded && viewOf(target) === view) revealSection(target, true);
    else pendingSection.current = target;
    mark(target);
    setVisited(open => open.has(target) ? open : new Set([...open, target]));
  };
  // A link elsewhere in Control can name another section of the title that is open.
  useEffect(() => {
    const follow = () => {
      const [path, search] = window.location.hash.split("?");
      const target = new URLSearchParams(search).get("section");
      if (path !== managedTitleHref(kind, id)) return;
      goTo(sectionOf(kind, target));
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  });

  const quality = useQuery({ queryKey: ["quality"], queryFn: api.quality, retry: false });
  const libraries = useQuery({ queryKey: ["admin", "libraries"], queryFn: api.libraries, retry: false });
  const writableDestinations = useQuery({ queryKey: ["admin", "acquisition", "destinations", kind], queryFn: () => api.importDestinations(kind), retry: false });
  const destinationBlocked = (libraryId?: string) => Boolean(libraryId && writableDestinations.data
    && !writableDestinations.data.libraries.some(library => library.id === libraryId));
  const refreshAll = async () => {
    await Promise.all([
      // The facts of this title, and its files or episodes when they are open.
      client.invalidateQueries({ queryKey: ["admin", "media", "managed"] }),
      // Media shows the same artwork and titles.
      client.invalidateQueries({ queryKey: ["library"] }),
    ]);
  };

  // The list asks before it takes the place of unsaved edits. A save that runs finishes first.
  const leave = (event: MouseEvent) => {
    if (!dirty || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (working !== "save") setLeavePending(true);
  };
  const back = <>
    <div className="manage-back"><BackToList onClick={leave} /></div>
    <ConfirmDialog opened={leavePending} title="Discard unsaved changes?" confirmLabel="Discard changes" cancelLabel="Keep editing"
      onCancel={() => setLeavePending(false)} onConfirm={() => { window.location.hash = MANAGED_LIST_HREF; }}>
      Your edits to this title are not saved.
    </ConfirmDialog>
  </>;

  if (detail.isLoading) return <Text role="status" aria-busy="true" className="manage-page">Loading title…</Text>;
  if (detail.isError || !item || !detail.data) {
    return <Stack className="manage-page" gap="md">
      {back}
      <Alert color="red" title="This title could not be loaded" role="alert">
        <Group justify="space-between" align="center">
          <Text size="sm">{detail.error instanceof Error ? detail.error.message : "The title may have been removed."}</Text>
          <Button variant="default" onClick={() => void detail.refetch()}>Retry</Button>
        </Group>
      </Alert>
    </Stack>;
  }
  const summary = detail.data;

  const save = async (confirmed = false, monitorMode = form?.monitorMode) => {
    if (!form || working) return;
    setFormError("");
    if (!form.title.trim()) { setFormError("Enter a title."); return; }
    if (kind === "movie") {
      if (!form.wantedVersionProfileIds.length) { setFormError("Select at least one version."); return; }
      const selected = new Set(form.wantedVersionProfileIds);
      const removed = new Set((item.wantedVersionProfileIds ?? ["default"]).filter(value => !selected.has(value)));
      const retained = [...removed].some(version => summary.fileVersions[version]);
      // The question is in Monitoring and quality, also when the save starts in Files.
      if (retained && !confirmed) { setRemovalPending(true); if (view !== "overview") goTo("monitoring"); return; }
    }
    if (kind === "series" && !confirmed && wantsPastEpisodes(monitorMode) && !searchesPastEpisodes(item)) {
      const large = largeCount(item.title, summary.episodeBacklog);
      if (large) { setBacklog(large); return; }
    }
    const update: ManagedMediaUpdate = {
      ...(kind === "movie" ? { wantedVersionProfileIds: form.wantedVersionProfileIds } : {}),
      ...(form.destinationLibraryId && form.destinationLibraryId !== item.destinationLibraryId ? { destinationLibraryId: form.destinationLibraryId } : {}),
      qualityProfile: form.qualityProfile,
      ...(form.videoCodec !== (item.videoCodecOverride ?? "inherit") ? { videoCodecOverride: form.videoCodec === "inherit" ? null : form.videoCodec } : {}),
      languages: form.languages.split(",").map(value => value.trim()).filter(Boolean),
      minimumAvailability: form.minimumAvailability,
      ...(kind === "series" ? { monitorMode } : { monitored: form.monitored }),
      ...(form.searchSpecials !== (item.searchSpecials === true) ? { searchSpecials: form.searchSpecials } : {}),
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

  const remove = async () => {
    setWorking("delete");
    try {
      await api.deleteManagedMedia(kind, id).catch((error: unknown) => {
        // The title is already gone, for example after a request that timed out.
        if ((error as ApiError)?.status !== 404) throw error;
      });
      setDeletePending(false);
      await client.invalidateQueries({ queryKey: ["admin", "media", "managed"] });
      window.location.hash = MANAGED_LIST_HREF;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The title could not be removed.", "error");
      setDeletePending(false);
    } finally {
      setWorking(null);
    }
  };

  // The default follows the profile that is selected in the form, also before a save.
  const selectedProfile = quality.data?.profiles.find(profile => profile.name === form?.qualityProfile);
  const profileCodec = selectedProfile && (selectedProfile.preferredVideoCodec ? fullName(selectedProfile.preferredVideoCodec) : "no preference");

  const facts = [kind === "movie" ? "Movie" : "Series", knownMovieSummary(item), item.metadataSnapshot?.certification].filter(Boolean).join(" · ");
  const snapshot = item.metadataSnapshot;
  // Only the facts that are known: a missing one is left out.
  const known = ([
    ["Genres", snapshot?.genres.join(", ")],
    [kind === "series" ? "First aired" : "Released", snapshot?.releaseDate],
    ["Rating", snapshot?.rating != null && snapshot.voteCount > 0 ? `${snapshot.rating.toFixed(1)}/10 from ${snapshot.voteCount.toLocaleString()} votes` : null],
    ["Provider", item.provider ? `${item.provider === "tmdb" ? "TMDB" : item.provider}${item.externalId ? ` · ${item.externalId}` : ""}` : null],
  ] as const).filter(([, value]) => value);
  const qualities = item.fileQualities ?? [];
  const destination = libraries.data?.libraries.find(library => library.id === item.destinationLibraryId)?.name;
  const canAutoSearch = item.monitored && item.acquisitionState !== "available";
  const sections = SECTIONS.filter(entry => !entry.only || entry.only === kind);

  const saveBar = (
    <div className="manage-savebar" data-dirty={dirty || undefined} role="group" aria-label="Save changes">
      {formError ? <Text role="alert" size="sm" c="var(--tantalar-color-danger)">{formError}</Text>
        : <Text size="sm" c="dimmed" aria-live="polite">{dirty ? "You have unsaved changes." : "All changes saved."}</Text>}
      <Group gap="xs">
        <Button type="button" variant="default" disabled={!dirty || Boolean(working)} onClick={() => { setForm(baseline); setFormError(""); setRemovalPending(false); }}>Discard</Button>
        <Button type="button" onClick={() => void save()} loading={working === "save"} disabled={!dirty || Boolean(working) || (kind === "movie" && !form?.wantedVersionProfileIds.length)}>Save changes</Button>
      </Group>
    </div>
  );

  return (
    <div className="manage-page">
      {back}
      <header className="manage-hero">
        {item.backdropUrl ? <img className="manage-hero__backdrop" src={item.backdropUrl} alt="" aria-hidden="true" /> : null}
        <div className="manage-hero__poster"><MediaArtwork src={item.artworkUrl} title={item.title} /></div>
        <div className="manage-hero__copy">
          <Title order={1} className="manage-hero__title">{item.title}</Title>
          <Text size="sm" c="dimmed" className="manage-hero__facts">{facts}</Text>
          <div className="manage-hero__tags" aria-label="Status and quality">
            <span className="tantalar-metadata-tag" data-kind="state">{managedState(item)}</span>
            {qualities.length ? qualities.map(quality => <QualityTag key={quality} value={quality} />) : null}
            {distinctCodecs(item.videoCodecs ?? []).map(codec => <CodecTag key={codec} value={codec} />)}
            <RemuxTag value={item.bluRayRemux} />
            {item.qualityProfile ? <QualityTag value={item.qualityProfile} role="target" /> : null}
          </div>
          <TitleAvailability item={item} />
          {destination ? <Text size="sm">Saves to {destination}</Text> : null}
          <Group gap="xs" mt="sm" className="manage-hero__actions">
            <Button component="a" href={releasesHref(kind, id)} size="sm">Search releases</Button>
            {canAutoSearch ? <Button type="button" variant="default" size="sm" loading={autoSearch.isRunning(item)} onClick={() => void autoSearch.run(item)}>Auto search</Button> : null}
            <Button type="button" variant="default" size="sm" loading={working === "refresh"} disabled={Boolean(working)} onClick={() => void refreshMetadata()}>Refresh metadata</Button>
            <Button type="button" variant="default" size="sm" className="managed-remove" loading={working === "delete"} disabled={Boolean(working)} onClick={() => setDeletePending(true)}>Remove title</Button>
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
        <nav ref={nav} className="manage-nav" aria-label="Title sections">
          {sections.map(entry => <button key={entry.id} type="button" className="manage-nav__link" data-label={entry.label} aria-current={current === entry.id ? "location" : undefined} onClick={() => goTo(entry.id)}>{entry.label}</button>)}
        </nav>

        {/* Not a form: the tag editor and file matching inside keep their own Enter behaviour. */}
        <div className="manage-content">
          <div className="manage-overview" hidden={view !== "overview"}>
          <section id="manage-details" className="manage-section" aria-labelledby="manage-details-heading">
            <Title order={2} size="h3" id="manage-details-heading">Details</Title>
            <Text size="sm" c="dimmed">Changes here stay when you refresh metadata. {item.manualFields?.length ? `Edited by you: ${item.manualFields.map(field => field === "artworkUrl" ? "poster" : field).join(", ")}.` : ""}</Text>
            {form ? <div className="manage-fields">
              <TextInput label="Title" name="title" autoComplete="off" value={form.title} required onChange={event => setForm({ ...form, title: event.currentTarget.value })} />
              <TextInput label="Year" name="year" type="number" inputMode="numeric" autoComplete="off" min={1800} max={3000} value={form.year} onChange={event => setForm({ ...form, year: event.currentTarget.value })} className="manage-fields__year" />
              <Textarea label="Overview" name="overview" minRows={4} autosize value={form.overview} placeholder={item.metadataSnapshot?.overview || "Add a short description of this title."} onChange={event => setForm({ ...form, overview: event.currentTarget.value })} className="manage-fields__wide" />
            </div> : null}
            {known.length ? <dl className="manage-facts">
              {known.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}
            </dl> : null}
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
              {kind === "series" ? <>
                <NativeSelect label="Monitor" value={form.monitorMode} onChange={event => setForm({ ...form, monitorMode: event.currentTarget.value as ManageForm["monitorMode"] })}
                  data={[{ value: "all", label: "All episodes" }, { value: "future", label: "Future episodes" }, { value: "missing", label: "Missing episodes" }, { value: "none", label: "None" }]} />
                <NativeSelect label="Specials" value={form.searchSpecials ? "yes" : "no"} onChange={event => setForm({ ...form, searchSpecials: event.currentTarget.value === "yes" })}
                  description="Specials are in season 0. You can search for them yourself." inputWrapperOrder={HELP_BELOW}
                  data={[{ value: "no", label: "No automatic searches" }, { value: "yes", label: "Search automatically" }]} />
              </> : (
                <NativeSelect label="Monitor" value={form.monitored ? "yes" : "no"} onChange={event => setForm({ ...form, monitored: event.currentTarget.value === "yes" })}
                  description="Monitored titles get automatic searches and upgrades." inputWrapperOrder={HELP_BELOW}
                  data={[{ value: "yes", label: "Monitored" }, { value: "no", label: "Unmonitored" }]} />
              )}
              <NativeSelect label="Quality profile" value={form.qualityProfile} onChange={event => setForm({ ...form, qualityProfile: event.currentTarget.value as ManageForm["qualityProfile"] })}
                data={[{ value: "any", label: "Any quality" }, { value: "hd", label: "HD — prefer 1080p" }, { value: "uhd", label: "UHD — prefer 2160p" }]} />
              <NativeSelect label="Minimum availability" value={form.minimumAvailability} onChange={event => setForm({ ...form, minimumAvailability: event.currentTarget.value as ManageForm["minimumAvailability"] })}
                data={[{ value: "announced", label: "Announced" }, { value: "in-cinemas", label: "In cinemas" }, { value: "released", label: "Released" }]} />
              <NativeSelect label="Preferred video codec" value={form.videoCodec} onChange={event => setForm({ ...form, videoCodec: event.currentTarget.value as ManageForm["videoCodec"] })}
                description="Ranks releases of the same quality. Other codecs stay allowed." inputWrapperOrder={HELP_BELOW}
                data={[{ value: "inherit", label: profileCodec ? `Use profile default: ${profileCodec}` : "Use profile default" }, { value: "none", label: "No preference" }, { value: "hevc", label: fullName("hevc") }, { value: "h264", label: fullName("h264") }]} />
              <TextInput label="Languages" name="languages" autoComplete="off" description="Separate languages with commas. Leave empty to accept all." inputWrapperOrder={HELP_BELOW} value={form.languages} onChange={event => setForm({ ...form, languages: event.currentTarget.value })} />
              <NativeSelect label="Destination library" value={form.destinationLibraryId} inputWrapperOrder={HELP_BELOW}
                className={kind === "series" ? "manage-fields__wide" : undefined}
                onChange={event => setForm({ ...form, destinationLibraryId: event.currentTarget.value })}
                description={destinationBlocked(item.destinationLibraryId) ? "Tantalar cannot write to this library. You can still save the title details. New downloads need a writable library." : undefined}
                data={(libraries.data?.libraries ?? [])
                  .filter(library => library.enabled && (library.kind === "mixed" || library.kind === kind))
                  .map(library => destinationBlocked(library.id)
                    // The server keeps the current library for metadata edits and rejects a change to another unwritable library.
                    ? { value: library.id, label: `${library.name} (not writable)`, disabled: library.id !== item.destinationLibraryId }
                    : { value: library.id, label: library.name })} />
              {kind === "movie" ? <div className="manage-fields__wide"><MovieVersionSelect value={form.wantedVersionProfileIds} inputWrapperOrder={HELP_BELOW} disabled={Boolean(working)}
                change={wantedVersionProfileIds => { setRemovalPending(false); setForm({ ...form, wantedVersionProfileIds }); }} /></div> : null}
            </div> : null}
            {removalPending && form ? <div className="manage-confirm" role="region" aria-label="Confirm version removal">
              <Text size="sm">The versions you removed have files. Their files and jobs stay. Future searches stop for these versions.</Text>
              <Group gap="xs"><Button type="button" variant="default" onClick={() => { setRemovalPending(false); setForm({ ...form, wantedVersionProfileIds: item.wantedVersionProfileIds ?? ["default"] }); }}>Keep versions</Button>
                <Button type="button" disabled={Boolean(working)} onClick={() => void save(true)}>Confirm version removal</Button></Group>
            </div> : null}
          </section>

          {view === "overview" ? saveBar : null}

          </div>

          {visited.has(kind === "movie" ? "files" : "episodes") ? <ManagedTitleFiles summary={summary} active={view === "list"} destinationLibraryId={form?.destinationLibraryId ?? item.destinationLibraryId}
            working={working} setWorking={setWorking} onChanged={refreshAll} onNotice={setNotice} /> : null}
          {visited.has("history") ? <ManagedTitleHistory kind={kind} id={id} active={view === "history"} /> : null}
          {/* Unsaved edits of the overview stay in reach beside a list. */}
          {view !== "overview" && (dirty || formError) ? saveBar : null}
        </div>
      </div>

      <LargeMonitoringDialog backlog={backlog} mode={form?.monitorMode ?? "all"} verb="Save" onCancel={() => setBacklog(null)}
        onChoose={monitorMode => {
          setBacklog(null);
          if (form) setForm({ ...form, monitorMode });
          void save(true, monitorMode);
        }} />

      <ConfirmDialog opened={deletePending} title={`Remove ${item.title} from managed titles?`} confirmLabel="Remove title" busy={working === "delete"}
        onCancel={() => setDeletePending(false)} onConfirm={() => void remove()}>
        <RemovalEffects count={1} />
      </ConfirmDialog>

    </div>
  );
}
