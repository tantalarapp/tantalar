/**
 * Administrator metadata tools in Media: edit the title, year, overview and
 * poster of a managed title, or match the card's file to another title.
 *
 * Both modes call the existing Control endpoints, and the server checks the
 * administrator role again. Editing first loads the managed title and checks
 * that it owns the card's file, so a save can never change another title.
 * Only changed fields are sent: the server marks each sent field as manual,
 * and a metadata refresh keeps manual fields.
 */
import { useRef, useState, type FormEvent, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Group, Modal, Stack, Text, TextInput, Textarea } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { api, type LibraryItem, type ManagedMediaDetail, type ManagedMediaUpdate } from "../api";
import { show } from "../notifications";
import { IdentifyFileForm } from "../shell/IdentifyFile";
import { seriesKey } from "./items";
import { clearSeriesMatches } from "./series-match";
import { SeriesGroupMatch } from "./SeriesGroupMatch";

export type MetadataMode = "edit" | "match";

/** A Series page card stands for every file of one show. An episode card is one file. */
export function isSeriesGroup(item: Pick<LibraryItem, "kind" | "episodeCount">): boolean {
  return item.kind === "series" && typeof item.episodeCount === "number";
}

const FIELD_NAMES: Record<string, string> = { title: "title", year: "year", overview: "overview", artworkUrl: "poster" };
const TITLE_MAX = 300;
const OVERVIEW_MAX = 5000;
const ARTWORK_MAX = 1000;

interface Draft { title: string; year: string; overview: string; artworkUrl: string }
type Errors = Partial<Record<keyof Draft, string>>;

/** The managed id that the card's file belongs to. Series episodes use the show id. */
export function managedIdOf(item: Pick<LibraryItem, "itemKey" | "kind">): string {
  return item.kind === "movie" ? item.itemKey : seriesKey(item);
}

/** The same limits the server applies, so the person sees them before a save. */
export function validateDraft(draft: Draft, current: { year?: number }): Errors {
  const errors: Errors = {};
  const title = draft.title.trim();
  if (!title) errors.title = "Enter a title.";
  else if (title.length > TITLE_MAX) errors.title = `Use ${TITLE_MAX} characters or fewer.`;
  const year = draft.year.trim();
  if (year) {
    const value = Number(year);
    if (!Number.isInteger(value) || value < 1800 || value > 3000) errors.year = "Enter a year from 1800 to 3000.";
  } else if (current.year) errors.year = "A year cannot be removed. Enter a year from 1800 to 3000.";
  if (draft.overview.length > OVERVIEW_MAX) errors.overview = `Use ${OVERVIEW_MAX} characters or fewer.`;
  const artwork = draft.artworkUrl.trim();
  if (artwork) {
    let url: URL | null = null;
    try { url = new URL(artwork); } catch { url = null; }
    if (!url || url.protocol !== "https:") errors.artworkUrl = "Enter an HTTPS image address.";
    else if (artwork.length > ARTWORK_MAX) errors.artworkUrl = `Use ${ARTWORK_MAX} characters or fewer.`;
  }
  return errors;
}

/** Only the fields that differ from the managed title. */
export function changedFields(draft: Draft, current: { title: string; year?: number; overview?: string }): ManagedMediaUpdate {
  const title = draft.title.trim();
  const year = draft.year.trim();
  const artwork = draft.artworkUrl.trim();
  return {
    ...(title !== current.title ? { title } : {}),
    ...(year && Number(year) !== current.year ? { year: Number(year) } : {}),
    ...(draft.overview !== (current.overview ?? "") ? { overview: draft.overview } : {}),
    ...(artwork ? { artworkUrl: artwork } : {}),
  };
}

/**
 * The menu returns focus to its trigger after the dialog mounts, so the dialog
 * moves focus inside once its enter transition ends, and gives it back to the
 * trigger when it closes.
 */
function focusInside(root: HTMLElement | null) {
  if (!root || root.contains(document.activeElement)) return;
  const target = root.querySelector<HTMLElement>("[data-autofocus], input:not([disabled]), textarea, button:not([disabled])");
  target?.focus();
}

export function MediaMetadataDialog({ item, mode, onModeChange, onClose, returnFocus, seriesGroup = isSeriesGroup(item) }: {
  item: LibraryItem;
  /** Correct every file of the show. The title page sets it, because a reload gives it one file without `episodeCount`. */
  seriesGroup?: boolean;
  mode: MetadataMode | null;
  onModeChange: (mode: MetadataMode) => void;
  onClose: () => void;
  /** The control that opened the dialog. It gets focus back on close. */
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const narrow = useMediaQuery("(max-width: 36em)", false, { getInitialValueInEffect: false });
  const [error, setError] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const close = () => {
    if (mode === "match" && seriesGroup) clearSeriesMatches(client, item.fileId);
    setError("");
    onClose();
  };
  const title = mode === "match" ? `Correct match for ${item.title}` : `Edit metadata for ${item.title}`;
  return (
    <Modal opened={mode !== null} onClose={close} title={title} centered size="lg" fullScreen={narrow}
      className="tantalar-media-metadata" closeButtonProps={{ "aria-label": "Close" }} returnFocus={false}
      onEnterTransitionEnd={() => focusInside(body.current)}
      onExitTransitionEnd={() => { if (returnFocus?.current?.isConnected) returnFocus.current.focus(); }}>
      <div ref={body}>
      {mode === "edit" ? <EditForm item={item} onDone={close} onMatch={() => { setError(""); onModeChange("match"); window.setTimeout(() => focusInside(body.current)); }} /> : null}
      {mode === "match" && seriesGroup ? <SeriesGroupMatch key={item.fileId} item={item} onDone={close} /> : null}
      {mode === "match" && !seriesGroup ? <Stack gap="md">
        <Text size="sm" c="dimmed">
          {item.kind === "series"
            ? `Choose the series and episode that this file contains. This changes one file${item.episode?.episodeKey ? `, ${item.episode.episodeKey}` : ""}. To correct every file of the series, use Correct match on its Series card.`
            : "Choose the movie that this file contains."}
          {" The file stays where it is. A title that Tantalar does not manage yet is added unmonitored, so no download starts."}
        </Text>
        <IdentifyFileForm key={item.fileId}
          target={{ fileId: item.fileId, kind: item.kind, query: item.title, episode: item.episode?.episodeKey ?? "" }}
          onError={setError}
          onFileRemoved={(message, warning) => { show({ key: `metadata:${item.fileId}`, severity: warning ? "warning" : "success", title: "File moved to the recycle bin", message }); close(); }}
          onMatched={(candidate, result) => {
            show({ key: `metadata:${item.fileId}`, severity: "success", title: result.additionalCopy ? "Both files kept" : "Match corrected",
              message: result.additionalCopy ? `This file is now a second copy of ${candidate.title}.` : `${item.title} now plays as ${candidate.title}.` });
            close();
          }} />
        {error ? <Text size="sm" role="alert" c="var(--tantalar-color-danger)">{error}</Text> : null}
        <Group justify="flex-end"><Button variant="default" onClick={close}>Cancel</Button></Group>
      </Stack> : null}
      </div>
    </Modal>
  );
}

function EditForm({ item, onDone, onMatch }: { item: LibraryItem; onDone: () => void; onMatch: () => void }) {
  const client = useQueryClient();
  const managedId = managedIdOf(item);
  const detail = useQuery({
    queryKey: ["admin", "media", "managed", item.kind, managedId, "detail"],
    queryFn: ({ signal }) => api.managedMediaDetail(item.kind, managedId, signal),
    retry: false,
  });
  if (detail.isPending) return <Text size="sm" role="status">Loading metadata…</Text>;
  const owned = detail.data?.files.some(file => file.fileId === item.fileId);
  if (detail.isError || !owned) {
    const missing = detail.isError ? (detail.error as { status?: number }).status === 404 : true;
    return <Stack gap="md">
      <Text size="sm" role={missing ? undefined : "alert"}>
        {missing
          ? "This file has no title match yet, for example because it was imported from an existing folder. Manual edits need a matched title. Correct the match first, then edit the metadata."
          : `${(detail.error as Error).message} The metadata was not changed.`}
      </Text>
      <Group justify="flex-end">
        <Button variant="default" onClick={onDone}>Cancel</Button>
        {missing ? <Button onClick={onMatch}>Correct match</Button> : <Button onClick={() => void detail.refetch()}>Try again</Button>}
      </Group>
    </Stack>;
  }
  return <Fields key={`${item.fileId}:${detail.dataUpdatedAt}`} item={item} managedId={managedId} detail={detail.data!} client={client} onDone={onDone} />;
}

function Fields({ item, managedId, detail, client, onDone }: {
  item: LibraryItem; managedId: string; detail: ManagedMediaDetail; client: ReturnType<typeof useQueryClient>; onDone: () => void;
}) {
  const current = detail.item;
  const [draft, setDraft] = useState<Draft>({ title: current.title, year: current.year ? String(current.year) : "", overview: current.overview ?? "", artworkUrl: "" });
  const [errors, setErrors] = useState<Errors>({});
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const update = changedFields(draft, current);
  const dirty = Object.keys(update).length > 0;
  const manual = (current.manualFields ?? []).map(field => FIELD_NAMES[field]).filter(Boolean);
  const set = (field: keyof Draft) => (value: string) => {
    setDraft(previous => ({ ...previous, [field]: value }));
    if (errors[field]) setErrors(previous => ({ ...previous, [field]: undefined }));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const found = validateDraft(draft, current);
    setErrors(found);
    setSaveError("");
    if (Object.keys(found).length) {
      const form = event.currentTarget as HTMLFormElement;
      window.setTimeout(() => form.querySelector<HTMLElement>("[aria-invalid='true']")?.focus());
      return;
    }
    if (!dirty) { onDone(); return; }
    setSaving(true);
    try {
      await api.updateManagedMedia(item.kind, managedId, update);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["library"] }),
        client.invalidateQueries({ queryKey: ["admin", "media", "managed"] }),
      ]);
      show({ key: `metadata:${item.fileId}`, severity: "success", title: "Metadata saved", message: `${update.title ?? current.title} was updated. A metadata refresh keeps these values.` });
      onDone();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "The metadata could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  return <Stack component="form" gap="md" onSubmit={(event: FormEvent) => void submit(event)} {...{ noValidate: true }}>
    <TextInput label="Title" required value={draft.title} maxLength={TITLE_MAX} error={errors.title} data-autofocus
      onChange={event => set("title")(event.currentTarget.value)} />
    <TextInput label="Year" inputMode="numeric" value={draft.year} error={errors.year} className="tantalar-media-metadata__year"
      onChange={event => set("year")(event.currentTarget.value.replace(/[^\d]/g, "").slice(0, 4))} />
    <Textarea label="Overview" autosize minRows={4} maxRows={10} value={draft.overview} maxLength={OVERVIEW_MAX} error={errors.overview}
      onChange={event => set("overview")(event.currentTarget.value)} />
    <TextInput label="Poster address" description="Optional. Leave empty to keep the current poster." placeholder="https://image.tmdb.org/t/p/w500/…"
      value={draft.artworkUrl} maxLength={ARTWORK_MAX} error={errors.artworkUrl} inputMode="url" autoComplete="off" spellCheck={false}
      onChange={event => set("artworkUrl")(event.currentTarget.value)} />
    <Text size="sm" c="dimmed">
      {manual.length
        ? `Edited by hand: ${manual.join(", ")}. A metadata refresh keeps these values.`
        : "Fields that you change here are kept when metadata refreshes."}
    </Text>
    {saveError ? <Text size="sm" role="alert" c="var(--tantalar-color-danger)">{saveError}</Text> : null}
    <Group justify="flex-end">
      <Button type="button" variant="default" onClick={onDone} disabled={saving}>Cancel</Button>
      <Button type="submit" loading={saving} disabled={!dirty}>Save metadata</Button>
    </Group>
  </Stack>;
}
