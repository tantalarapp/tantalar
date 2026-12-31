/**
 * Control → Acquisition → Film lists: subscribe to public IMDb lists, Trakt
 * charts or public lists, and RSS/Atom feeds; preview filter matches before
 * turning on automatic additions; and approve or dismiss held films.
 */
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Button,
  Group,
  NumberInput,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
} from "@mantine/core";
import {
  IconArrowClockwise,
  IconCheckmark,
  IconPencil,
  IconPlus,
  IconTrash,
  IconXmark,
} from "symbols-react";
import {
  api,
  type CreateFilmListInput,
  type FilmListConfig,
  type FilmListMode,
  type FilmListPreviewResult,
  type FilmListReviewItem,
  type FilmListSource,
  type FilmListSourceKind,
  type TraktChartKind,
} from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { PageActions } from "../components/PageActions";
import { SegmentedButtonGroup } from "../components/SegmentedSwitch";
import { PaneFooter, SidePane } from "../components/SidePane";
import { metadataLabel } from "../state-label";
import "./film-lists.css";

type TraktInputMode = "chart" | "user_list" | "url";

interface FilmListDraft {
  readonly id?: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly mode: FilmListMode;
  readonly sourceKind: FilmListSourceKind;
  readonly imdbInput: string;
  readonly traktMode: TraktInputMode;
  readonly traktChart: TraktChartKind;
  readonly traktUser: string;
  readonly traktListSlug: string;
  readonly traktUrl: string;
  readonly traktClientId: string;
  readonly rssUrl: string;
  readonly minRating: number | "";
  readonly minVotes: number | "";
  readonly minYear: number | "";
  readonly maxYear: number | "";
  readonly minRuntimeMinutes: number | "";
  readonly maxRuntimeMinutes: number | "";
  readonly maxAdditionsPerRun: number | "";
  readonly maxTotalAdditions: number | "";
  readonly intervalMinutes: string;
  readonly qualityProfileId: string;
  readonly searchOnAdd: boolean;
  readonly totalAdded: number;
}

const INTERVAL_OPTIONS = [
  { value: "60", label: "Every 1 hour" },
  { value: "360", label: "Every 6 hours" },
  { value: "720", label: "Every 12 hours" },
  { value: "1440", label: "Every 24 hours" },
  { value: "10080", label: "Every 7 days" },
];

const TRAKT_CHART_OPTIONS: Array<{ value: TraktChartKind; label: string }> = [
  { value: "trending", label: "Trending movies" },
  { value: "popular", label: "Popular movies" },
  { value: "anticipated", label: "Most anticipated" },
  { value: "boxoffice", label: "Box office" },
];

const MODE_TONES = { auto: "primary", review: "warning" } as const;
const SOURCE_KIND_LABELS: Record<FilmListSourceKind, string> = {
  imdb: "IMDb list",
  trakt: "Trakt",
  rss: "RSS feed",
};

const ICON = { width: 15, height: 15, fill: "currentColor", "aria-hidden": true as const };

function emptyDraft(): FilmListDraft {
  return {
    name: "",
    enabled: true,
    mode: "review",
    sourceKind: "imdb",
    imdbInput: "",
    traktMode: "chart",
    traktChart: "trending",
    traktUser: "",
    traktListSlug: "",
    traktUrl: "",
    traktClientId: "",
    rssUrl: "",
    minRating: "",
    minVotes: "",
    minYear: "",
    maxYear: "",
    minRuntimeMinutes: "",
    maxRuntimeMinutes: "",
    maxAdditionsPerRun: 10,
    maxTotalAdditions: "",
    intervalMinutes: "720",
    qualityProfileId: "",
    searchOnAdd: true,
    totalAdded: 0,
  };
}

function draftFromConfig(config: FilmListConfig): FilmListDraft {
  const base = emptyDraft();
  const source = config.source;
  const traktMode: TraktInputMode =
    source.kind === "trakt"
      ? source.chart
        ? "chart"
        : source.user && source.listSlug
          ? "user_list"
          : "url"
      : "chart";
  return {
    ...base,
    id: config.id,
    name: config.name,
    enabled: config.enabled,
    mode: config.mode,
    sourceKind: source.kind,
    imdbInput: source.kind === "imdb" ? (source.url ?? source.listId ?? "") : "",
    traktMode,
    traktChart: source.kind === "trakt" && source.chart ? source.chart : "trending",
    traktUser: source.kind === "trakt" ? (source.user ?? "") : "",
    traktListSlug: source.kind === "trakt" ? (source.listSlug ?? "") : "",
    traktUrl: source.kind === "trakt" ? (source.url ?? "") : "",
    traktClientId: source.kind === "trakt" ? (source.clientId ?? "") : "",
    rssUrl: source.kind === "rss" ? source.url : "",
    minRating: config.filters.minRating ?? "",
    minVotes: config.filters.minVotes ?? "",
    minYear: config.filters.minYear ?? "",
    maxYear: config.filters.maxYear ?? "",
    minRuntimeMinutes: config.filters.minRuntimeMinutes ?? "",
    maxRuntimeMinutes: config.filters.maxRuntimeMinutes ?? "",
    maxAdditionsPerRun: config.caps.maxAdditionsPerRun ?? "",
    maxTotalAdditions: config.caps.maxTotalAdditions ?? "",
    intervalMinutes: String(config.intervalMinutes),
    qualityProfileId: config.qualityProfileId ?? "",
    searchOnAdd: config.searchOnAdd,
    totalAdded: config.totalAdded,
  };
}

function numOrNull(value: number | ""): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function buildSourceFromDraft(draft: FilmListDraft): FilmListSource {
  if (draft.sourceKind === "imdb") {
    const raw = draft.imdbInput.trim();
    if (/^ls\d+$/i.test(raw)) return { kind: "imdb", listId: raw.toLowerCase() };
    return { kind: "imdb", url: raw };
  }
  if (draft.sourceKind === "trakt") {
    const clientId = draft.traktClientId.trim() || undefined;
    if (draft.traktMode === "chart") {
      return { kind: "trakt", chart: draft.traktChart, ...(clientId ? { clientId } : {}) };
    }
    if (draft.traktMode === "user_list") {
      return {
        kind: "trakt",
        user: draft.traktUser.trim(),
        listSlug: draft.traktListSlug.trim(),
        ...(clientId ? { clientId } : {}),
      };
    }
    return { kind: "trakt", url: draft.traktUrl.trim(), ...(clientId ? { clientId } : {}) };
  }
  return { kind: "rss", url: draft.rssUrl.trim() };
}

function buildPayloadFromDraft(draft: FilmListDraft): CreateFilmListInput {
  return {
    name: draft.name.trim(),
    enabled: draft.enabled,
    mode: draft.mode,
    source: buildSourceFromDraft(draft),
    filters: {
      minRating: numOrNull(draft.minRating),
      minVotes: numOrNull(draft.minVotes),
      minYear: numOrNull(draft.minYear),
      maxYear: numOrNull(draft.maxYear),
      minRuntimeMinutes: numOrNull(draft.minRuntimeMinutes),
      maxRuntimeMinutes: numOrNull(draft.maxRuntimeMinutes),
    },
    caps: {
      maxAdditionsPerRun: numOrNull(draft.maxAdditionsPerRun),
      maxTotalAdditions: numOrNull(draft.maxTotalAdditions),
    },
    intervalMinutes: Number(draft.intervalMinutes) || 720,
    qualityProfileId: draft.qualityProfileId || null,
    searchOnAdd: draft.searchOnAdd,
  };
}

function describeSource(source: FilmListSource): string {
  if (source.kind === "imdb") {
    if (source.listId) return `IMDb ${source.listId}`;
    return source.url ?? "IMDb list";
  }
  if (source.kind === "trakt") {
    if (source.chart) {
      return TRAKT_CHART_OPTIONS.find((item) => item.value === source.chart)?.label ?? `Trakt ${source.chart}`;
    }
    if (source.user && source.listSlug) return `Trakt ${source.user}/${source.listSlug}`;
    return source.url ?? "Trakt list";
  }
  try {
    return new URL(source.url).hostname;
  } catch {
    return source.url;
  }
}

function describeFilters(config: FilmListConfig): string {
  const parts: string[] = [];
  const f = config.filters;
  if (f.minRating !== null && f.minRating !== undefined) parts.push(`Rating ≥ ${f.minRating}`);
  if (f.minVotes !== null && f.minVotes !== undefined) parts.push(`Votes ≥ ${f.minVotes.toLocaleString()}`);
  if (f.minYear && f.maxYear) parts.push(`${f.minYear}–${f.maxYear}`);
  else if (f.minYear) parts.push(`${f.minYear}+`);
  else if (f.maxYear) parts.push(`Up to ${f.maxYear}`);
  if (f.minRuntimeMinutes && f.maxRuntimeMinutes) parts.push(`${f.minRuntimeMinutes}–${f.maxRuntimeMinutes} min`);
  else if (f.minRuntimeMinutes) parts.push(`≥ ${f.minRuntimeMinutes} min`);
  else if (f.maxRuntimeMinutes) parts.push(`≤ ${f.maxRuntimeMinutes} min`);
  return parts.join(" · ");
}

function describeInterval(minutes: number): string {
  const preset = INTERVAL_OPTIONS.find((item) => Number(item.value) === minutes);
  if (preset) return preset.label;
  if (minutes % 1440 === 0) return `Every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return `Every ${minutes / 60} hours`;
  return `Every ${minutes} minutes`;
}

function formatTimestamp(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function FilmListsView() {
  const queryClient = useQueryClient();
  const listsQuery = useQuery({ queryKey: ["film-lists"], queryFn: ({ signal }) => api.filmLists({ signal }) });
  const qualityQuery = useQuery({ queryKey: ["quality"], queryFn: api.quality });

  const [notice, setNotice, severity, revision] = useActionFeedback();
  const [paneOpen, setPaneOpen] = useState(false);
  const [draft, setDraft] = useState<FilmListDraft>(emptyDraft);
  const [preview, setPreview] = useState<FilmListPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<FilmListConfig | null>(null);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["film-lists"] });

  const openCreate = () => {
    setDraft(emptyDraft());
    setPreview(null);
    setPreviewError(null);
    setPaneOpen(true);
  };

  const openEdit = (config: FilmListConfig) => {
    setDraft(draftFromConfig(config));
    setPreview(null);
    setPreviewError(null);
    setPaneOpen(true);
  };

  const updateDraft = (patch: Partial<FilmListDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setPreview(null);
    setPreviewError(null);
  };

  const runPreview = async () => {
    setPreviewing(true);
    setPreviewError(null);
    try {
      const payload = buildPayloadFromDraft(draft);
      const { preview: result } = await api.previewFilmList({
        source: payload.source,
        filters: payload.filters,
        caps: payload.caps,
        totalAdded: draft.totalAdded,
      });
      setPreview(result);
    } catch (error) {
      setPreview(null);
      setPreviewError((error as Error).message);
    } finally {
      setPreviewing(false);
    }
  };

  const saveDraft = async () => {
    if (!draft.name.trim()) {
      setNotice("Enter a name for this film list.", "error");
      return;
    }
    setSaving(true);
    try {
      const payload = buildPayloadFromDraft(draft);
      if (draft.id) {
        await api.updateFilmList(draft.id, payload);
        setNotice(`Saved "${payload.name}".`);
      } else {
        await api.createFilmList(payload);
        setNotice(`Added "${payload.name}".`);
      }
      await invalidate();
      setPaneOpen(false);
    } catch (error) {
      setNotice((error as Error).message, "error");
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (config: FilmListConfig, enabled: boolean) => {
    setBusyId(config.id);
    try {
      await api.updateFilmList(config.id, { enabled });
      await invalidate();
      setNotice(enabled ? `Enabled "${config.name}".` : `Paused "${config.name}".`);
    } catch (error) {
      setNotice((error as Error).message, "error");
    } finally {
      setBusyId(null);
    }
  };

  const runNow = async (config: FilmListConfig) => {
    setBusyId(config.id);
    try {
      const { run } = await api.runFilmList(config.id);
      await invalidate();
      if (run.status === "error") {
        setNotice(`${config.name}: ${run.error ?? "Check failed."}`, "error");
      } else if (run.addedCount > 0) {
        setNotice(`${config.name}: added ${run.addedCount} ${run.addedCount === 1 ? "film" : "films"} to managed films.`);
      } else if (run.queuedCount > 0) {
        setNotice(`${config.name}: held ${run.queuedCount} ${run.queuedCount === 1 ? "film" : "films"} for review.`);
      } else {
        setNotice(`${config.name}: no new films matched.`);
      }
    } catch (error) {
      setNotice((error as Error).message, "error");
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setBusyId(deleting.id);
    try {
      await api.deleteFilmList(deleting.id);
      await invalidate();
      setNotice(`Removed "${deleting.name}".`);
      setDeleting(null);
    } catch (error) {
      setNotice((error as Error).message, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleReviewAction = async (item: FilmListReviewItem, action: "approve" | "dismiss") => {
    setBusyId(item.id);
    try {
      if (action === "approve") {
        await api.approveFilmListReview(item.id);
        setNotice(`Added "${item.candidate.title}" to managed films.`);
      } else {
        await api.dismissFilmListReview(item.id);
        setNotice(`Dismissed "${item.candidate.title}".`);
      }
      await invalidate();
    } catch (error) {
      setNotice((error as Error).message, "error");
    } finally {
      setBusyId(null);
    }
  };

  if (listsQuery.isPending) {
    return <Text size="sm" c="dimmed">Loading film lists…</Text>;
  }

  if (listsQuery.isError || !listsQuery.data) {
    return (
      <Alert color="red" title="Film lists unavailable">
        <Stack gap="xs" align="flex-start">
          <Text size="sm">{listsQuery.error instanceof Error ? listsQuery.error.message : "Could not load film lists."}</Text>
          <Button variant="default" onClick={() => void listsQuery.refetch()}>Try again</Button>
        </Stack>
      </Alert>
    );
  }

  const { lists, reviewQueue, runs } = listsQuery.data;
  const pendingReview = reviewQueue.filter((item) => item.status === "pending_review");
  const recentRuns = runs.slice(0, 8);
  const listNameById = new Map(lists.map((list) => [list.id, list.name]));
  const profileOptions = [
    { value: "", label: "Default quality profile" },
    ...(qualityQuery.data?.profiles ?? []).map((profile) => ({
      value: profile.name,
      label: metadataLabel("quality", profile.name),
    })),
  ];

  const alreadyCount = preview ? preview.alreadyInLibrary.length + preview.alreadyManaged.length + preview.alreadyAdded.length : 0;

  return (
    <div className="tantalar-film-lists" data-testid="film-lists-view">
      <PageActions>
        <Button className="tantalar-film-lists__primary-btn" leftSection={<IconPlus {...ICON} />} onClick={openCreate}>Add film list</Button>
      </PageActions>

      <ActionNotice message={notice} title="Film lists" severity={severity} revision={revision} />

      {pendingReview.length > 0 ? (
        <section className="tantalar-film-lists__panel" aria-labelledby="film-lists-review-heading">
          <div className="tantalar-film-lists__panel-head">
            <h2 id="film-lists-review-heading">Waiting for review</h2>
            <span className="tantalar-film-lists__panel-count">
              {pendingReview.length} {pendingReview.length === 1 ? "film" : "films"}
            </span>
          </div>
          <ul className="tantalar-film-lists__rows" aria-label="Films waiting for review">
            {pendingReview.map((item) => {
              const c = item.candidate;
              const isBusy = busyId === item.id;
              return (
                <li key={item.id} className="tantalar-film-lists__review-row">
                  <div className="tantalar-film-lists__review-copy">
                    <div className="tantalar-film-lists__row-title">
                      <span className="tantalar-film-lists__name">{c.title}</span>
                      {c.year ? <span className="tantalar-film-lists__year">{c.year}</span> : null}
                    </div>
                    <div className="tantalar-film-lists__tags">
                      <span className="tantalar-metadata-tag">{item.listName}</span>
                      {c.rating !== null ? <span className="tantalar-metadata-tag">{c.rating.toFixed(1)}/10</span> : null}
                      {c.votes !== null ? <span className="tantalar-metadata-tag">{c.votes.toLocaleString()} votes</span> : null}
                      {c.runtimeMinutes !== null ? <span className="tantalar-metadata-tag">{c.runtimeMinutes} min</span> : null}
                      {c.imdbId ? <span className="tantalar-metadata-tag">{c.imdbId}</span> : null}
                    </div>
                  </div>
                  <div className="tantalar-film-lists__actions">
                    <Button
                      size="xs"
                      leftSection={<IconCheckmark {...ICON} />}
                      loading={isBusy}
                      disabled={busyId !== null}
                      onClick={() => void handleReviewAction(item, "approve")}
                    >
                      Add to managed films
                    </Button>
                    <Button
                      size="xs"
                      variant="default"
                      leftSection={<IconXmark {...ICON} />}
                      disabled={busyId !== null}
                      onClick={() => void handleReviewAction(item, "dismiss")}
                    >
                      Dismiss
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section className="tantalar-film-lists__panel" aria-labelledby="film-lists-followed-heading">
        <div className="tantalar-film-lists__panel-head">
          <h2 id="film-lists-followed-heading">Followed lists</h2>
          {lists.length > 0 ? (
            <span className="tantalar-film-lists__panel-count">
              {lists.length} {lists.length === 1 ? "list" : "lists"}
            </span>
          ) : null}
        </div>

        {lists.length === 0 ? (
          <div className="tantalar-film-lists__empty">
            <p>Follow IMDb lists, Trakt charts or public lists, and RSS feeds. Preview matches and filter by rating, votes, year, or runtime before enabling automatic additions.</p>
            <Button className="tantalar-film-lists__primary-btn" leftSection={<IconPlus {...ICON} />} onClick={openCreate}>Add film list</Button>
          </div>
        ) : (
          <ul className="tantalar-film-lists__rows" aria-label="Followed film lists">
            {lists.map((config) => {
              const filterSummary = describeFilters(config);
              const lastChecked = formatTimestamp(config.lastRunAt);
              const isBusy = busyId === config.id;
              return (
                <li key={config.id} className="tantalar-film-lists__row">
                  <div className="tantalar-film-lists__row-top">
                    <div className="tantalar-film-lists__row-title">
                      <h3 className="tantalar-film-lists__name">{config.name}</h3>
                      <span className="tantalar-metadata-tag">{SOURCE_KIND_LABELS[config.source.kind]}</span>
                      <span className="tantalar-metadata-tag" data-tone={MODE_TONES[config.mode]}>
                        {config.mode === "auto" ? "Add automatically" : "Hold for review"}
                      </span>
                      {!config.enabled ? <span className="tantalar-metadata-tag">Paused</span> : null}
                    </div>
                    <Switch
                      aria-label={`Enable ${config.name}`}
                      checked={config.enabled}
                      disabled={busyId !== null}
                      onChange={(event) => void toggleEnabled(config, event.currentTarget.checked)}
                    />
                  </div>

                  <p className="tantalar-film-lists__meta">
                    <span>{describeSource(config.source)}</span>
                    <span>{describeInterval(config.intervalMinutes)}</span>
                    {config.caps.maxAdditionsPerRun ? <span>Up to {config.caps.maxAdditionsPerRun} per run</span> : null}
                    {config.caps.maxTotalAdditions ? <span>{config.totalAdded} / {config.caps.maxTotalAdditions} total</span> : config.totalAdded > 0 ? <span>{config.totalAdded} added</span> : null}
                    {config.qualityProfileId ? <span>Profile: {metadataLabel("quality", config.qualityProfileId)}</span> : null}
                    {filterSummary ? <span>{filterSummary}</span> : null}
                    {lastChecked ? <span>Checked {lastChecked}</span> : null}
                  </p>

                  {config.lastError ? <p className="tantalar-film-lists__error">{config.lastError}</p> : null}

                  <div className="tantalar-film-lists__actions">
                    <Button
                      size="xs"
                      variant="default"
                      leftSection={<IconArrowClockwise {...ICON} />}
                      loading={isBusy}
                      disabled={busyId !== null}
                      onClick={() => void runNow(config)}
                    >
                      Run now
                    </Button>
                    <Button
                      size="xs"
                      variant="default"
                      leftSection={<IconPencil {...ICON} />}
                      disabled={busyId !== null}
                      onClick={() => openEdit(config)}
                    >
                      Edit
                    </Button>
                    <Button
                      size="xs"
                      variant="subtle"
                      className="tantalar-film-lists__danger-btn"
                      leftSection={<IconTrash {...ICON} />}
                      disabled={busyId !== null}
                      onClick={() => setDeleting(config)}
                    >
                      Delete
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {recentRuns.length > 0 ? (
        <section className="tantalar-film-lists__panel" aria-labelledby="film-lists-runs-heading">
          <div className="tantalar-film-lists__panel-head">
            <h2 id="film-lists-runs-heading">Recent checks</h2>
            <span className="tantalar-film-lists__panel-count">{recentRuns.length} recent</span>
          </div>
          <ul className="tantalar-film-lists__rows" aria-label="Recent film list checks">
            {recentRuns.map((run) => {
              const name = listNameById.get(run.listId) ?? "Removed list";
              const when = formatTimestamp(run.finishedAt);
              return (
                <li key={run.id} className="tantalar-film-lists__run-row">
                  <div className="tantalar-film-lists__row-title">
                    <span className="tantalar-film-lists__name">{name}</span>
                    {run.status === "error" ? (
                      <span className="tantalar-metadata-tag" data-tone="error">Failed</span>
                    ) : run.addedCount > 0 ? (
                      <span className="tantalar-metadata-tag" data-tone="primary">{run.addedCount} added</span>
                    ) : run.queuedCount > 0 ? (
                      <span className="tantalar-metadata-tag" data-tone="warning">{run.queuedCount} held</span>
                    ) : (
                      <span className="tantalar-metadata-tag">No new matches</span>
                    )}
                    {run.cappedCount > 0 ? <span className="tantalar-metadata-tag">{run.cappedCount} capped</span> : null}
                  </div>
                  <div className="tantalar-film-lists__meta">
                    <span>{run.fetchedCount} checked</span>
                    {when ? <span>{when}</span> : null}
                  </div>
                  {run.error ? <p className="tantalar-film-lists__error">{run.error}</p> : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <SidePane
        opened={paneOpen}
        onClose={() => setPaneOpen(false)}
        title={draft.id ? "Edit film list" : "Add film list"}
        size="lg"
        closeDisabled={saving}
        testId="film-list-pane"
      >
        <form
          className="tantalar-film-lists__form"
          onSubmit={(event) => {
            event.preventDefault();
            void saveDraft();
          }}
        >
          <TextInput
            label="List name"
            placeholder="Weekend sci-fi picks"
            value={draft.name}
            onChange={(event) => updateDraft({ name: event.currentTarget.value })}
            required
          />

          <div className="tantalar-film-lists__section">
            <p className="tantalar-film-lists__section-label">Source</p>
            <SegmentedButtonGroup<FilmListSourceKind>
              aria-label="List source"
              value={draft.sourceKind}
              onChange={(sourceKind) => updateDraft({ sourceKind })}
              options={[
                { value: "imdb", label: "IMDb list", content: "IMDb list" },
                { value: "trakt", label: "Trakt", content: "Trakt" },
                { value: "rss", label: "RSS feed", content: "RSS feed" },
              ]}
            />

            {draft.sourceKind === "imdb" ? (
              <TextInput
                label="IMDb list ID or URL"
                placeholder="ls012345678 or https://www.imdb.com/list/ls012345678/"
                value={draft.imdbInput}
                onChange={(event) => updateDraft({ imdbInput: event.currentTarget.value })}
              />
            ) : null}

            {draft.sourceKind === "trakt" ? (
              <Stack gap="sm">
                <SegmentedButtonGroup<TraktInputMode>
                  aria-label="Trakt list type"
                  value={draft.traktMode}
                  onChange={(traktMode) => updateDraft({ traktMode })}
                  options={[
                    { value: "chart", label: "Public chart", content: "Public chart" },
                    { value: "user_list", label: "Public user list", content: "Public user list" },
                    { value: "url", label: "URL", content: "URL" },
                  ]}
                />
                {draft.traktMode === "chart" ? (
                  <Select
                    label="Trakt chart"
                    data={TRAKT_CHART_OPTIONS}
                    value={draft.traktChart}
                    onChange={(value) => value && updateDraft({ traktChart: value as TraktChartKind })}
                  />
                ) : draft.traktMode === "user_list" ? (
                  <div className="tantalar-film-lists__grid-2">
                    <TextInput
                      label="Trakt username"
                      placeholder="curator"
                      value={draft.traktUser}
                      onChange={(event) => updateDraft({ traktUser: event.currentTarget.value })}
                    />
                    <TextInput
                      label="List slug"
                      placeholder="weekend-picks"
                      value={draft.traktListSlug}
                      onChange={(event) => updateDraft({ traktListSlug: event.currentTarget.value })}
                    />
                  </div>
                ) : (
                  <TextInput
                    label="Trakt list URL"
                    placeholder="https://api.trakt.tv/movies/popular"
                    value={draft.traktUrl}
                    onChange={(event) => updateDraft({ traktUrl: event.currentTarget.value })}
                  />
                )}
                <TextInput
                  label="Trakt client ID (optional)"
                  placeholder="Uses server Trakt client ID if blank"
                  value={draft.traktClientId}
                  onChange={(event) => updateDraft({ traktClientId: event.currentTarget.value })}
                />
              </Stack>
            ) : null}

            {draft.sourceKind === "rss" ? (
              <TextInput
                label="RSS or Atom feed URL"
                placeholder="https://feeds.example.test/films.xml"
                value={draft.rssUrl}
                onChange={(event) => updateDraft({ rssUrl: event.currentTarget.value })}
              />
            ) : null}
          </div>

          <div className="tantalar-film-lists__section">
            <p className="tantalar-film-lists__section-label">Filters</p>
            <div className="tantalar-film-lists__grid-2">
              <NumberInput
                label="Minimum rating (0–10)"
                min={0}
                max={10}
                step={0.1}
                decimalScale={1}
                value={draft.minRating}
                onChange={(value) => updateDraft({ minRating: value === "" ? "" : Number(value) })}
              />
              <NumberInput
                label="Minimum votes"
                min={0}
                step={100}
                value={draft.minVotes}
                onChange={(value) => updateDraft({ minVotes: value === "" ? "" : Number(value) })}
              />
              <NumberInput
                label="Earliest year"
                min={1880}
                max={2200}
                value={draft.minYear}
                onChange={(value) => updateDraft({ minYear: value === "" ? "" : Number(value) })}
              />
              <NumberInput
                label="Latest year"
                min={1880}
                max={2200}
                value={draft.maxYear}
                onChange={(value) => updateDraft({ maxYear: value === "" ? "" : Number(value) })}
              />
              <NumberInput
                label="Minimum runtime (min)"
                min={1}
                max={1440}
                value={draft.minRuntimeMinutes}
                onChange={(value) => updateDraft({ minRuntimeMinutes: value === "" ? "" : Number(value) })}
              />
              <NumberInput
                label="Maximum runtime (min)"
                min={1}
                max={1440}
                value={draft.maxRuntimeMinutes}
                onChange={(value) => updateDraft({ maxRuntimeMinutes: value === "" ? "" : Number(value) })}
              />
            </div>
          </div>

          <div className="tantalar-film-lists__section">
            <p className="tantalar-film-lists__section-label">Schedule, limits and quality</p>
            <div className="tantalar-film-lists__grid-2">
              <Select
                label="Check schedule"
                data={INTERVAL_OPTIONS}
                value={draft.intervalMinutes}
                onChange={(value) => value && updateDraft({ intervalMinutes: value })}
              />
              <Select
                label="Quality profile"
                data={profileOptions}
                value={draft.qualityProfileId}
                onChange={(value) => updateDraft({ qualityProfileId: value ?? "" })}
              />
              <NumberInput
                label="Max additions per run"
                min={1}
                max={200}
                value={draft.maxAdditionsPerRun}
                onChange={(value) => updateDraft({ maxAdditionsPerRun: value === "" ? "" : Number(value) })}
              />
              <NumberInput
                label="Max total additions"
                min={1}
                value={draft.maxTotalAdditions}
                onChange={(value) => updateDraft({ maxTotalAdditions: value === "" ? "" : Number(value) })}
              />
            </div>
            <Switch
              label="Search for releases immediately when added"
              checked={draft.searchOnAdd}
              onChange={(event) => updateDraft({ searchOnAdd: event.currentTarget.checked })}
            />
          </div>

          <div className="tantalar-film-lists__section">
            <p className="tantalar-film-lists__section-label">When new films match</p>
            <SegmentedButtonGroup<FilmListMode>
              aria-label="Addition mode"
              value={draft.mode}
              onChange={(mode) => updateDraft({ mode })}
              options={[
                { value: "review", label: "Hold for review", content: "Hold for review" },
                { value: "auto", label: "Add automatically", content: "Add automatically" },
              ]}
            />
            {draft.mode === "auto" && !preview ? (
              <p className="tantalar-film-lists__hint">
                Preview this list before saving automatic additions to confirm your filters and caps.
              </p>
            ) : null}
          </div>

          {previewError ? (
            <Alert color="red" title="Preview failed">{previewError}</Alert>
          ) : null}

          {preview ? (
            <div className="tantalar-film-lists__preview" data-testid="film-list-preview">
              <div className="tantalar-film-lists__preview-head">
                <h3>Preview result</h3>
                <span className="tantalar-film-lists__panel-count">{preview.totalFetched} checked</span>
              </div>
              <div className="tantalar-film-lists__tags">
                <span className="tantalar-metadata-tag" data-tone={MODE_TONES[draft.mode]}>
                  {preview.matched.length} will match
                </span>
                {preview.filtered.length > 0 ? (
                  <span className="tantalar-metadata-tag">{preview.filtered.length} filtered out</span>
                ) : null}
                {alreadyCount > 0 ? (
                  <span className="tantalar-metadata-tag">{alreadyCount} already in library or managed</span>
                ) : null}
                {preview.capped.length > 0 ? (
                  <span className="tantalar-metadata-tag">{preview.capped.length} capped</span>
                ) : null}
              </div>

              {preview.matched.length > 0 ? (
                <ul className="tantalar-film-lists__preview-list" aria-label="Matched films in preview">
                  {preview.matched.slice(0, 6).map(({ candidate }) => (
                    <li key={candidate.key} className="tantalar-film-lists__preview-item">
                      <span>
                        <strong>{candidate.title}</strong>
                        {candidate.year ? ` (${candidate.year})` : ""}
                        {candidate.rating !== null ? ` · ${candidate.rating.toFixed(1)}/10` : ""}
                        {candidate.runtimeMinutes !== null ? ` · ${candidate.runtimeMinutes} min` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="tantalar-film-lists__hint">No new films match the current filters.</p>
              )}

              {preview.filtered.length > 0 ? (
                <ul className="tantalar-film-lists__preview-list" aria-label="Filtered films in preview">
                  {preview.filtered.slice(0, 5).map(({ candidate, reasons }) => (
                    <li key={candidate.key} className="tantalar-film-lists__preview-item">
                      <span>{candidate.title}{candidate.year ? ` (${candidate.year})` : ""}</span>
                      <span className="tantalar-film-lists__preview-reason">{reasons.join(" · ")}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          <PaneFooter justify="space-between">
            <Button variant="default" loading={previewing} disabled={saving} onClick={() => void runPreview()}>
              Preview list
            </Button>
            <Group gap="xs">
              <Button variant="default" disabled={saving} onClick={() => setPaneOpen(false)}>Cancel</Button>
              <Button type="submit" loading={saving}>{draft.id ? "Save changes" : "Add film list"}</Button>
            </Group>
          </PaneFooter>
        </form>
      </SidePane>

      <ConfirmDialog
        opened={deleting !== null}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
        title="Delete film list"
        confirmLabel="Delete list"
        destructive
        busy={deleting !== null && busyId === deleting.id}
      >
        {deleting ? `Stop following "${deleting.name}"? Existing managed films stay in your library.` : ""}
      </ConfirmDialog>
    </div>
  );
}
