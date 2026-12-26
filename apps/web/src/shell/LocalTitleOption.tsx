/**
 * The last resort of the single-file match form: when metadata search has no
 * right title, is offline, or cannot add it, the person adds a local title.
 * It is unmonitored, has no provider identity and no provider data, and a
 * series gets only the episode of this file. Then the file is matched to it
 * through the normal match route.
 *
 * The add is create-only. When a managed title already has the id that the
 * name gives, the server changes nothing and names it, and the person can
 * match the file to that title instead.
 */
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Group, Text, TextInput } from "@mantine/core";
import { refreshMatches } from "./catalog-rematch";
import { api, type MovieCopyConflict, type LocalTitleConflict, type MediaSearchCandidate } from "../api";
import { CopyConflict, useRevealed } from "./DuplicateCompare";

const EPISODE_KEY = /^S\d{2,3}E\d{2,4}$/;

export function LocalTitleOption({ onFileRemoved, fileId, kind, episode, query, disabled, onBusy, onMatched }: {
  readonly fileId: string;
  readonly onFileRemoved?: (message: string, warning?: boolean) => void;
  /** The media type and episode of the parent form. */
  readonly kind: "movie" | "series";
  readonly episode: string;
  /** The search text. It becomes the first title. */
  readonly query: string;
  /** True while the parent form saves another match. */
  readonly disabled: boolean;
  /** Called with true when this option starts to save and false when it stops, so the parent locks its own matches. */
  readonly onBusy: (busy: boolean) => void;
  /** The same callback as the parent form. The candidate carries only the kind, title and year. */
  readonly onMatched: (candidate: MediaSearchCandidate, result: { readonly additionalCopy: boolean }) => void;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copy, setCopy] = useState<MovieCopyConflict | null>(null);
  const [existing, setExisting] = useState<LocalTitleConflict | null>(null);
  const errorRef = useRevealed<HTMLParagraphElement>(error);
  const existingRef = useRevealed<HTMLDivElement>(existing?.id ?? "");
  const series = kind === "series";
  const name = title.trim().replace(/\s+/g, " ");

  const reset = () => { setError(""); setExisting(null); setCopy(null); };
  // A title of the other media type is a different title.
  useEffect(() => { setError(""); setExisting(null); setCopy(null); }, [kind]);
  const matchTo = async (id: string, matchedTitle: string, matchedYear?: number, confirm?: MovieCopyConflict) => {
    const version = existing?.id === id ? existing.wantedVersionProfileIds?.[0] ?? "default" : "default";
    const result = series
      ? await api.matchManagedEpisode(id, fileId, episode)
      : confirm
        ? await api.matchManagedMedia("movie", id, fileId, undefined, version, undefined, undefined, confirm)
        : await api.matchManagedMedia("movie", id, fileId, undefined, version);
    await refreshMatches(client, [fileId]);
    onMatched({ kind, provider: "", externalId: "", title: matchedTitle, year: matchedYear ?? null, overview: "" }, { additionalCopy: "additionalCopy" in result && result.additionalCopy === true });
  };
  const run = async (action: () => Promise<void>) => {
    if (busy || disabled) return;
    if (series && !EPISODE_KEY.test(episode)) { setError("Enter the episode above, for example S00E01."); return; }
    setBusy(true);
    onBusy(true);
    try { await action(); }
    catch (failure) {
      const conflict = failure as { code?: string; copy?: MovieCopyConflict };
      if (existing && conflict.code === "movie_copy_conflict" && conflict.copy) {
        setCopy(conflict.copy);
        if (!copy) return;
      }
      setError(failure instanceof Error ? failure.message : "The file could not be matched.");
    }
    finally { setBusy(false); onBusy(false); }
  };
  const add = () => run(async () => {
    reset();
    if (!name) { setError("Enter a title."); return; }
    const number = year.trim() ? Number(year.trim()) : undefined;
    if (number !== undefined && !(Number.isInteger(number) && number >= 1800 && number <= 3000)) { setError("Enter a year such as 2009, or leave it empty."); return; }
    let item;
    try {
      ({ item } = await api.addLocalTitle({ kind, title: name, ...(number ? { year: number } : {}), ...(series ? { episodeKey: episode } : {}) }));
    } catch (failure) {
      const conflict = (failure as { code?: string; item?: LocalTitleConflict }).code === "local_title_exists" ? (failure as { item?: LocalTitleConflict }).item : undefined;
      if (!conflict) throw failure;
      setExisting(conflict);
      return;
    }
    // The title stays when the match fails. A retry offers it as the existing title.
    await matchTo(item.id, item.title, number);
  });
  const useExisting = (conflict: LocalTitleConflict) => run(async () => { setError(""); await matchTo(conflict.id, conflict.title, conflict.year); });

  if (!open) {
    return <Group gap="xs" className="local-title">
      <Text size="sm" c="dimmed">Title not listed, or search unavailable?</Text>
      <Button size="xs" variant="default" disabled={disabled} onClick={() => { setTitle(query.trim()); setYear(""); reset(); setOpen(true); }}>Use a local title</Button>
    </Group>;
  }
  const what = existing ? `${existing.title}${existing.year ? ` (${existing.year})` : ""}` : "";
  return <section className="local-title local-title--open" aria-labelledby={`local-title-${fileId}`}>
    <Text id={`local-title-${fileId}`} size="sm" fw={600}>Local title</Text>
    <Group align="end" gap="sm">
      {/* The button that opened the panel is gone, so focus moves to its first field. */}
      <TextInput label="Title" name="local-title" autoComplete="off" value={title} autoFocus disabled={busy} className="local-title__name"
        onChange={event => { setTitle(event.currentTarget.value); reset(); }} />
      <TextInput label="Year (optional)" name="local-year" autoComplete="off" inputMode="numeric" maxLength={4} value={year} disabled={busy} className="local-title__year"
        onChange={event => { setYear(event.currentTarget.value.replace(/\D/g, "")); reset(); }} />
    </Group>
    <Text size="sm" c="dimmed">
      {series
        ? `Adds only ${EPISODE_KEY.test(episode) ? episode : "the episode above"}. The series stays unmonitored.`
        : "The movie stays unmonitored."}
      {" No download starts."}
    </Text>
    {existing && copy ? <CopyConflict copy={copy} title={existing.title} busy={busy} fileId={fileId}
      onRemoved={onFileRemoved} onCancel={() => { setCopy(null); setError(""); }}
      onKeep={() => void run(() => matchTo(existing.id, existing.title, existing.year, copy))} />
      : existing ? <div ref={existingRef} className="local-title__existing" role="alert">
      <Text size="sm">{what} is already managed and was not changed. Match this file to it, or change the title.</Text>
      <Group gap="xs">
        <Button size="xs" variant="default" loading={busy} disabled={disabled} onClick={() => void useExisting(existing)}>Match to {existing.title}</Button>
      </Group>
    </div> : null}
    {error ? <Text ref={errorRef} size="sm" role="alert" className="local-file-identify__error">{error}</Text> : null}
    {!copy ? <Group gap="xs">
      <Button size="xs" loading={busy && !existing} disabled={disabled || (busy && !!existing)} onClick={() => void add()}>Add and match</Button>
      <Button size="xs" variant="default" disabled={busy} onClick={() => { setOpen(false); reset(); }}>Cancel</Button>
    </Group> : null}
  </section>;
}
