import { Button, Group, Stack, Text, Title } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type RefObject } from "react";
import { IconCheckmark, IconXmark } from "symbols-react";
import { api, type DiscoverSuggestion, type DiscoverSuggestions, type ManagedIdentity, type MediaSearchCandidate } from "../api";
import { MediaArtwork } from "../components/MovieMetadata";
import { resultFacts } from "./DiscoverResult";

type Open = (candidate: MediaSearchCandidate) => void;
type Suggested = { item: DiscoverSuggestion; reason: string };
export type AddedSuggestion = {
  readonly id: string;
  readonly kind: "movie" | "series";
  readonly title: string;
  readonly autoSearched?: boolean;
};
const feedKey = ["admin", "media", "discover-shelves"];
const emptyAdded: Readonly<Record<string, AddedSuggestion>> = {};
const emptySet: ReadonlySet<string> = new Set();
const list = new Intl.ListFormat("en-GB", { type: "conjunction" });
const sameTitle = (a: { provider: string; externalId: string }, b: { provider: string; externalId: string }) =>
  a.provider === b.provider && a.externalId === b.externalId;
const popularReason = (item: DiscoverSuggestion) =>
  `No. ${item.popularRank} on the ${item.provider === "tmdb" ? "TMDB" : "provider"} popular list`;
const keyOf = (item: DiscoverSuggestion) => `${item.kind}:${item.provider}:${item.externalId}`;
/** What this visit did to one title. A hidden or added title keeps its place, so Undo stays where the person is. */
type Change = { key: string; state: "hidden" | "restored" | "failed" | "undo-failed" };

function Shelf({ title, note, items, changes, added, undoing, isAutoSearching, focusNext, busy, onOpen, onDismiss, onUndoAdded }: {
  title: string; note: string; items: Suggested[]; changes: readonly Change[];
  added: Readonly<Record<string, AddedSuggestion>>;
  undoing: ReadonlySet<string>;
  isAutoSearching?: (item: Pick<AddedSuggestion, "kind" | "id">) => boolean;
  focusNext: RefObject<string | null>; busy: boolean; onOpen: Open;
  onDismiss: (item: DiscoverSuggestion, dismissed: boolean) => void;
  onUndoAdded?: (item: DiscoverSuggestion, entry: AddedSuggestion) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  // The control that was used is replaced. Move keyboard focus to its replacement once.
  const takeFocus = (key: string) => (element: HTMLButtonElement | null) => {
    if (!element || focusNext.current !== key) return;
    focusNext.current = null;
    element.focus();
  };
  if (!items.length) return null;
  return <section className="tantalar-discover-shelf">
    <Group justify="space-between" align="flex-start" wrap="nowrap" mb="sm">
      <div>
        <Title order={2} size="h3">{title}</Title>
        <p className="tantalar-discover-shelf__note">{note}</p>
      </div>
      {items.length > 6 && <Button variant="subtle" size="compact-sm" aria-expanded={expanded} style={{ flexShrink: 0 }}
        onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : `Show all (${items.length})`}</Button>}
    </Group>
    <ul aria-label={title}>
      {items.slice(0, expanded ? items.length : 6).map(({ item, reason }) => {
        const key = keyOf(item);
        const state = changes.find(change => change.key === key)?.state;
        const addedEntry = added[key];
        const isUndoing = undoing.has(key);
        const undoBlocked = isUndoing || Boolean(addedEntry && isAutoSearching?.(addedEntry));
        return <li key={key} data-added={addedEntry ? "" : undefined}>{state === "hidden" && !addedEntry
          ? <div className="tantalar-discover-shelf__hidden">
            <p role="status">{`${item.title} is hidden`}</p>
            <Button size="compact-sm" variant="default" ref={takeFocus(`hidden:${key}`)} disabled={busy} onClick={() => onDismiss(item, false)}
              aria-label={`Undo, show ${item.title} again`}>Undo</Button>
          </div>
          : <>
            <button type="button" className="tantalar-discover-shelf__open" ref={takeFocus(`restored:${key}`)} onClick={() => onOpen(item)}
              aria-label={`View ${item.title} details${addedEntry ? ", added" : ""}, ${resultFacts(item).join(", ")}. ${reason}`}>
              <MediaArtwork src={item.artworkUrl} title={item.title} />
              <strong>{item.title}</strong>
              <span>{[item.year, item.kind === "movie" ? "Movie" : "Series"].filter(Boolean).join(" · ")}</span>
              <span className="tantalar-discover-shelf__reason">{reason}</span>
            </button>
            {addedEntry ? (
              <div className="tantalar-discover-shelf__added">
                <span className="tantalar-discover-shelf__added-label">
                  <IconCheckmark aria-hidden="true" />
                  <span>Added</span>
                </span>
                {onUndoAdded ? (
                  <button
                    type="button"
                    className="tantalar-discover-shelf__undo"
                    ref={takeFocus(`undo-failed:${key}`)}
                    disabled={undoBlocked}
                    aria-label={`Undo, remove ${item.title} from managed titles`}
                    onClick={() => onUndoAdded(item, addedEntry)}
                  >
                    {isUndoing ? "Undoing…" : "Undo"}
                  </button>
                ) : null}
              </div>
            ) : (
              <button type="button" className="tantalar-discover-shelf__dismiss" disabled={busy} onClick={() => onDismiss(item, true)}
                aria-label={`Hide ${item.title} from suggestions`} title="Hide from suggestions">
                <span><IconXmark aria-hidden="true" /></span>
              </button>
            )}
          </>}
          {state === "failed" ? <p role="alert" className="tantalar-discover-shelf__note">The change was not saved. Try again.</p> : null}
          {state === "undo-failed" && addedEntry ? <p role="alert" className="tantalar-discover-shelf__note">{`Could not remove ${item.title}. Try again.`}</p> : null}
        </li>;
      })}
    </ul>
  </section>;
}

export function DiscoverShelves({
  kind,
  managed,
  added = emptyAdded,
  undoing = emptySet,
  isAutoSearching,
  onOpen,
  onUndoAdded,
  onRefresh,
}: {
  kind: "movie" | "series" | "all";
  managed: ManagedIdentity[];
  added?: Readonly<Record<string, AddedSuggestion>>;
  undoing?: ReadonlySet<string>;
  isAutoSearching?: (item: Pick<AddedSuggestion, "kind" | "id">) => boolean;
  onOpen: Open;
  onUndoAdded?: (item: DiscoverSuggestion, entry: AddedSuggestion, onBeforeRestore?: () => void) => Promise<boolean>;
  onRefresh?: () => void;
}) {
  const queryClient = useQueryClient();
  const feed = useQuery({ queryKey: feedKey,
    queryFn: ({ signal }) => api.discovery(signal), staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false });
  /** Each refresh moves to the next title that suggestions can be based on. */
  const [turn, setTurn] = useState(0);
  const [saving, setSaving] = useState(false);
  const [changes, setChanges] = useState<readonly Change[]>([]);
  const focusNext = useRef<string | null>(null);
  const previousKind = useRef(kind);
  const currentKind = useRef(kind);
  currentKind.current = kind;
  // Clear pending focus synchronously before child ref callbacks run when the filter changes.
  if (previousKind.current !== kind) {
    previousKind.current = kind;
    focusNext.current = null;
  }
  const [status, setStatus] = useState<string | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  /** Retain suggestions added during this visit across background refetches and Restore hidden titles. */
  const retainedCandidates = useRef(new Map<string, DiscoverSuggestion>());
  const retainedSimilar = useRef(new Map<string, { groupKey: string; match: DiscoverSuggestions["similar"][number]["items"][number] }>());
  // Refresh and Restore are disabled or removed while they run. Keep keyboard focus next to them.
  useEffect(() => { if (status) statusRef.current?.focus(); }, [status]);

  for (const key of [...retainedCandidates.current.keys()]) {
    if (!added[key]) retainedCandidates.current.delete(key);
  }
  for (const key of [...retainedSimilar.current.keys()]) {
    if (!added[key]) retainedSimilar.current.delete(key);
  }
  if (feed.data) {
    for (const candidate of feed.data.candidates) {
      const key = keyOf(candidate);
      if (added[key]) retainedCandidates.current.set(key, candidate);
    }
    for (const group of feed.data.similar) {
      const groupKey = `${group.kind}:${group.title}`;
      for (const match of group.items) {
        const key = `${group.kind}:${match.provider}:${match.externalId}`;
        if (added[key]) retainedSimilar.current.set(key, { groupKey, match });
      }
    }
  }

  if (feed.isPending) return <Text mt="lg" role="status" c="dimmed">Finding titles…</Text>;
  if (!feed.data) return <Group mt="lg">
    <Text size="sm" role="status">Suggestions are unavailable. You can still search by title.</Text>
    <Button size="compact-sm" variant="default" loading={feed.isFetching} onClick={() => void feed.refetch()}>Try again</Button>
  </Group>;

  const busy = saving || feed.isFetching;
  const refresh = async () => {
    setStatus(null);
    const { isError } = await feed.refetch();
    if (!isError) {
      retainedCandidates.current.clear();
      retainedSimilar.current.clear();
      setTurn(turn + 1);
      setChanges([]);
      onRefresh?.();
    }
    setStatus(isError ? "Could not refresh. These are the last suggestions." : "Suggestions refreshed.");
  };
  const dismiss = async (item: DiscoverSuggestion, dismissed: boolean) => {
    const key = keyOf(item);
    const change = (state: Change["state"]) => setChanges(previous => [...previous.filter(other => other.key !== key), { key, state }]);
    setSaving(true);
    setStatus(null);
    try {
      await api.dismissSuggestion(item, dismissed);
      queryClient.setQueryData<DiscoverSuggestions>(feedKey, data => data && {
        ...data, hidden: [...data.hidden.filter(other => keyOf(other) !== key), ...(dismissed ? [item] : [])],
      });
      const state = dismissed ? "hidden" : "restored";
      focusNext.current = `${state}:${key}`;
      change(state);
    } catch {
      // A failed Undo keeps the title hidden, with Undo still available.
      if (dismissed) change("failed");
      else setStatus(`Could not restore ${item.title}. Try again.`);
    } finally { setSaving(false); }
  };
  const undoAdded = async (item: DiscoverSuggestion, entry: AddedSuggestion) => {
    if (!onUndoAdded) return;
    const key = keyOf(item);
    const similarEntry = retainedSimilar.current.get(key);
    setStatus(null);
    setChanges(previous => previous.filter(other => !(other.key === key && other.state === "undo-failed")));
    const ok = await onUndoAdded(item, entry, () => {
      // If a background refetch or Restore dropped this title while it was managed, put it back in the feed.
      queryClient.setQueryData<DiscoverSuggestions>(feedKey, data => {
        if (!data) return data;
        const candidates = data.candidates.some(candidate => keyOf(candidate) === key)
          ? data.candidates
          : [...data.candidates, item];
        const similar = similarEntry
          ? data.similar.map(group => `${group.kind}:${group.title}` === similarEntry.groupKey
              && !group.items.some(match => sameTitle(match, similarEntry.match))
            ? { ...group, items: [...group.items, similarEntry.match] }
            : group)
          : data.similar;
        return { ...data, candidates, similar };
      });
      if (currentKind.current === "all" || currentKind.current === item.kind) {
        focusNext.current = `restored:${key}`;
      }
    });
    if (!ok) {
      if (currentKind.current === "all" || currentKind.current === item.kind) {
        focusNext.current = `undo-failed:${key}`;
      }
      setChanges(previous => [...previous.filter(other => other.key !== key), { key, state: "undo-failed" }]);
    }
  };
  const restoreAll = async (items: readonly DiscoverSuggestion[]) => {
    setSaving(true);
    setStatus(null);
    const results = await Promise.allSettled(items.map(item => api.dismissSuggestion(item, false)));
    const { isError } = await feed.refetch();
    setSaving(false);
    const failed = results.filter(result => result.status === "rejected").length;
    if (!isError) setChanges([]);
    setStatus(failed ? `Could not restore ${failed} of ${items.length} titles. Try again.`
      : isError ? "Titles are restored. Refresh to show them." : items.length === 1 ? `${items[0]!.title} is restored.` : `${items.length} titles are restored.`);
  };

  const isManaged = (item: DiscoverSuggestion) =>
    managed.some(m => m.kind === item.kind && m.externalId === item.externalId && m.provider === item.provider);
  const inKind = (item: DiscoverSuggestion) => kind === "all" || kind === item.kind;
  const inView = (item: DiscoverSuggestion) => inKind(item) && (Boolean(added[keyOf(item)]) || !isManaged(item));
  const hidden = feed.data.hidden.filter(item => inKind(item) && !added[keyOf(item)] && !isManaged(item));
  const undoable = (item: DiscoverSuggestion) => changes.some(change => change.state === "hidden" && change.key === keyOf(item));
  const serverKeys = new Set(feed.data.candidates.map(keyOf));
  const mergedCandidates = [
    ...feed.data.candidates,
    ...[...retainedCandidates.current.entries()]
      .filter(([key]) => Boolean(added[key]) && !serverKeys.has(key))
      .map(([, item]) => item),
  ];
  const items = mergedCandidates.filter(item => inView(item)
    && (Boolean(added[keyOf(item)]) || undoable(item) || !hidden.some(other => keyOf(other) === keyOf(item))));
  const groups = feed.data.similar.map(group => {
    const groupKey = `${group.kind}:${group.title}`;
    const mergedMatches = [
      ...group.items,
      ...[...retainedSimilar.current.entries()]
        .filter(([key, entry]) => Boolean(added[key]) && entry.groupKey === groupKey
          && !group.items.some(match => sameTitle(match, entry.match)))
        .map(([, entry]) => entry.match),
    ];
    return {
      ...group,
      items: mergedMatches.flatMap(match => {
        const item = items.find(candidate => candidate.kind === group.kind && sameTitle(candidate, match));
        return item ? [{ item, reason: `Shares ${list.format(match.sharedGenres)}` }] : [];
      }),
    };
  }).filter(group => group.items.length);
  const group = groups[turn % (groups.length || 1)];
  const popular = (shelf: "movie" | "series") => items
    .filter(item => item.kind === shelf && !group?.items.some(match => match.item === item))
    .map(item => ({ item, reason: popularReason(item) }));
  const shelf = {
    busy,
    changes,
    added,
    undoing,
    isAutoSearching,
    focusNext,
    onOpen,
    onDismiss: (item: DiscoverSuggestion, dismissed: boolean) => void dismiss(item, dismissed),
    onUndoAdded: onUndoAdded ? (item: DiscoverSuggestion, entry: AddedSuggestion) => { void undoAdded(item, entry); } : undefined,
  };
  const popularNote = "From the provider’s popular list. Not matched to your library or watch history.";
  return <Stack gap="xl" mt="xl">
    <div className="tantalar-discover-toolbar">
      <Button size="compact-sm" variant="default" loading={feed.isFetching && !saving} disabled={saving} onClick={() => void refresh()}>Refresh suggestions</Button>
      {hidden.length ? <Button size="compact-sm" variant="default" disabled={busy} onClick={() => void restoreAll(hidden)}>
        {`Restore hidden titles (${hidden.length})`}</Button> : null}
      <p ref={statusRef} role="status" tabIndex={-1}>{status}</p>
    </div>
    {!items.length && <Text c="dimmed">No new suggestions. Search for a title above.</Text>}
    {group && <Shelf {...shelf} key={`${group.kind}:${group.title}`} items={group.items}
      title={group.source === "watched" ? `Because you watched ${group.title}` : `Similar to ${group.title}`}
      note={`${group.source === "watched" ? `${group.title} is in your watch history.` : `${group.title} was added to your library recently.`} These popular titles have similar genres.`} />}
    <Shelf {...shelf} title="Popular movies" note={popularNote} items={popular("movie")} />
    <Shelf {...shelf} title="Popular series" note={popularNote} items={popular("series")} />
  </Stack>;
}
