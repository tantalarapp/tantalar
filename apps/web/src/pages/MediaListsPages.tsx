/**
 * Media lists: Favourites, the Playlists index and one playlist. Lists come
 * from the account (media/MediaLists). Entries show in steps as the reader
 * scrolls. Artwork and availability come from bounded library lookups for
 * the entries on the page only. A list entry that the library no longer
 * returns is shown as unavailable and never plays.
 */
import { episodeDate } from "../date";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { ActionIcon, Button, Group, Modal, Skeleton, Stack, Text, Title } from "@mantine/core";
import { IconChevronDown, IconChevronLeft, IconChevronUp, IconHeart, IconListBullet, IconPencil, IconPlayFill, IconPlus, IconTrash, IconXmark } from "symbols-react";
import type { LibraryItem } from "../api";
import { MediaArtwork, movieSummary } from "../components/MovieMetadata";
import { useMediaLists } from "../media/MediaLists";
import { firstInPlaylist, type FavouriteEntry, type Playlist } from "../media/lists";
import { chunks, playlistBlock, useLookups, type Lookup } from "../media/lookups";
import { useSentinel } from "../media/continuous";
import { ErrorState, LoadState, PosterCard } from "./ProductPages";
import "../media/media.css";

/** Entries that join the page each time the reader nears its end. One step is also one lookup. */
const STEP = 48;
/** Playlists in the index per lookup. Each asks for its first COVER_ENTRIES entries. */
const PLAYLIST_STEP = 16;
const COVER_ENTRIES = 3;

/** Show `count` entries in steps. `RevealEnd` adds the next step as the reader nears the end. */
function useReveal(count: number, step = STEP) {
  const [shown, setShown] = useState(step);
  const more = shown < count;
  return { shown: Math.min(shown, count), more, next: () => setShown((current) => Math.min(count, current + step)) };
}

/**
 * The point near the end of a list where the next step loads. It observes
 * only while it is mounted, so a list that first shows placeholders still
 * loads its next step when its entries appear.
 */
function RevealEnd({ reveal }: { reveal: ReturnType<typeof useReveal> }) {
  const end = useSentinel(reveal.next, reveal.more, reveal.shown);
  return <div ref={end} className="tantalar-media-more" data-edge={reveal.more ? "after" : undefined} aria-hidden="true" />;
}

const favouriteBlock = (entries: readonly FavouriteEntry[]): Lookup => ({ files: entries.map((entry) => entry.fileId), keys: entries.map((entry) => entry.key) });

function count(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

function PageHeader({ title, meta, actions, back }: { title: string; meta?: string; actions?: ReactNode; back?: ReactNode }) {
  const header = (
    <header className="tantalar-media-page__header tantalar-media-lists__header">
      <div className="tantalar-media-lists__heading">
        <Title order={1} className="tantalar-media-page__title">{title}</Title>
        {meta ? <Text className="tantalar-media-page__count tantalar-tabular">{meta}</Text> : null}
      </div>
      {actions ? <Group gap="sm" className="tantalar-media-lists__actions">{actions}</Group> : null}
    </header>
  );
  return back ? <div className="tantalar-media-lists__back">{back}{header}</div> : header;
}

function SkeletonGrid({ n }: { n: number }) {
  return (
    <div className="tantalar-media-grid" aria-hidden="true">
      {Array.from({ length: Math.min(n, 12) }, (_, index) => <Skeleton key={index} radius="md" className="tantalar-media-skeleton-card" />)}
    </div>
  );
}

function UnavailableCard({ title, onRemove }: { title: string; onRemove: () => void }) {
  return (
    <article className="tantalar-media-card" data-shape="poster" data-unavailable>
      <div className="tantalar-media-card__open" aria-disabled="true">
        <span className="tantalar-media-card__art"><MediaArtwork title={title} /></span>
        <span className="tantalar-media-card__title">{title}</span>
        <span className="tantalar-media-card__meta">Not in your library</span>
      </div>
      <ActionIcon variant="default" radius="xl" size="md" className="tantalar-media-card__details"
        aria-label={`Remove ${title}`} title="Remove" onClick={onRemove}>
        <IconXmark aria-hidden="true" fill="currentColor" />
      </ActionIcon>
    </article>
  );
}

// ---- Favourites ---------------------------------------------------------------

export function FavouritesPage({ onWatch }: { onWatch: (fileId: string, anyVersion?: boolean) => void }) {
  const lists = useMediaLists();
  const entries = lists?.favourites.items ?? [];
  const reveal = useReveal(entries.length);
  const shown = entries.slice(0, reveal.shown);
  const library = useLookups(useMemo(() => chunks(shown, STEP).map(favouriteBlock), [entries, reveal.shown]));
  if (!lists || lists.status === "loading") return <LoadState label="Loading favourites…" />;
  if (lists.status === "error") return <ErrorState message="Could not load your favourites." onRetry={lists.retry} />;
  return (
    <Stack gap="lg" className="tantalar-media-page" data-testid="favourites-page">
      <PageHeader title="Favourites" meta={entries.length ? count(entries.length, "title", "titles") : undefined} />
      {entries.length === 0 ? (
        <div className="tantalar-media-empty">
          <IconHeart aria-hidden="true" />
          <Text size="sm">No favourites yet. Open the Edit menu on any title and choose Add to Favourites.</Text>
        </div>
      ) : library.pending[0] ? <SkeletonGrid n={entries.length} /> : library.error ? (
        <ErrorState message={library.error.message} onRetry={library.retry} />
      ) : (<>
        <div className="tantalar-media-grid">
          {shown.map((entry, index) => {
            if (library.pending[Math.floor(index / STEP)]) return <Skeleton key={entry.key} radius="md" className="tantalar-media-skeleton-card" />;
            const item = library.favourite(entry);
            return item ? (
              <PosterCard key={entry.key} item={item} testId={`favourite-${item.fileId}`}
                onPlay={() => onWatch(item.fileId, true)} />
            ) : <UnavailableCard key={entry.key} title={entry.title} onRemove={() => lists.removeFavourite(entry.key, entry.title)} />;
          })}
        </div>
        <RevealEnd reveal={reveal} />
      </>)}
    </Stack>
  );
}

// ---- Playlists index ------------------------------------------------------------

function PlaylistTile({ playlist, cover }: { playlist: Playlist; cover?: LibraryItem }) {
  return (
    <article className="tantalar-media-card" data-shape="poster">
      <a className="tantalar-media-card__open" href={`#/playlists/${encodeURIComponent(playlist.id)}`} data-testid={`playlist-${playlist.id}`}>
        <span className="tantalar-media-card__art tantalar-media-playlist-cover">
          {cover ? <MediaArtwork src={cover.artworkUrl} title={playlist.name} /> : (
            <span className="tantalar-movie-artwork tantalar-media-playlist-cover__empty" role="img" aria-label={`${playlist.name} has no cover`}>
              <IconListBullet className="tantalar-artwork-icon" aria-hidden="true" fill="currentColor" />
            </span>
          )}
        </span>
        <span className="tantalar-media-card__title">{playlist.name}</span>
        <span className="tantalar-media-card__meta tantalar-tabular">{count(playlist.entries.length, "title", "titles")}</span>
      </a>
    </article>
  );
}

export function PlaylistsPage() {
  const lists = useMediaLists();
  const playlists = lists?.playlists.playlists ?? [];
  const reveal = useReveal(playlists.length, PLAYLIST_STEP);
  const shown = playlists.slice(0, reveal.shown);
  // A cover comes from the first entries with artwork, so ask only for those.
  const library = useLookups(useMemo(() => chunks(shown, PLAYLIST_STEP)
    .map((block) => playlistBlock(block.flatMap((playlist) => playlist.entries.slice(0, COVER_ENTRIES))))
    .filter((block) => block.files!.length > 0), [playlists, reveal.shown]));
  if (!lists || lists.status === "loading") return <LoadState label="Loading playlists…" />;
  if (lists.status === "error") return <ErrorState message="Could not load your playlists." onRetry={lists.retry} />;
  const create = (
    <Button leftSection={<IconPlus width={14} height={14} fill="currentColor" aria-hidden="true" />} onClick={() => lists.openCreate()}>
      New playlist
    </Button>
  );
  return (
    <Stack gap="lg" className="tantalar-media-page" data-testid="playlists-page">
      <PageHeader title="Playlists" meta={playlists.length ? count(playlists.length, "playlist", "playlists") : undefined} actions={create} />
      {playlists.length === 0 ? (
        <div className="tantalar-media-empty">
          <IconListBullet aria-hidden="true" />
          <Text size="sm">No playlists yet. Create one here, or add a title from its list menu.</Text>
        </div>
      ) : (
        <>
          <div className="tantalar-media-grid">
            {shown.map((playlist) => (
              <PlaylistTile key={playlist.id} playlist={playlist}
                cover={playlist.entries.slice(0, COVER_ENTRIES).map((entry) => library.entry(entry)).find((item) => item?.artworkUrl)} />
            ))}
          </div>
          <RevealEnd reveal={reveal} />
        </>
      )}
    </Stack>
  );
}

// ---- One playlist ------------------------------------------------------------------

function entryMeta(item: LibraryItem | undefined): string {
  if (!item) return "Not in your library";
  if (item.episode) return [item.episode.episodeKey, item.episode.title, episodeDate(item.episode.airDate)].filter(Boolean).join(" · ");
  return item.kind === "movie" ? movieSummary(item) : "Series";
}

export function PlaylistPage({ playlistId, onPlay }: { playlistId: string; onPlay: (fileId: string, playlistId: string) => void }) {
  const lists = useMediaLists();
  const playlist = lists?.playlists.playlists.find((candidate) => candidate.id === playlistId);
  const entries = playlist?.entries ?? [];
  const reveal = useReveal(entries.length);
  const shown = entries.slice(0, reveal.shown);
  const library = useLookups(useMemo(() => chunks(shown, STEP).map(playlistBlock), [entries, reveal.shown]));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const listId = useId();
  // Play all must still work when the first block contains only missing files.
  const first = firstInPlaylist(playlist, library);
  useEffect(() => {
    if (!first && reveal.more && !library.error && !library.pending.some(Boolean)) reveal.next();
  }, [first, reveal, library.error, library.pending]);
  const back = (
    <Button component="a" href="#/playlists" variant="subtle" size="compact-md" className="tantalar-media-back"
      leftSection={<IconChevronLeft aria-hidden="true" />}>
      All playlists
    </Button>
  );
  if (!lists || lists.status === "loading") return <LoadState label="Loading playlist…" />;
  if (lists.status === "error") return <ErrorState message="Could not load your playlists." onRetry={lists.retry} />;
  if (!playlist) {
    return (
      <Stack gap="lg" className="tantalar-media-page" data-testid="playlist-page">
        <PageHeader title="Playlist not found" back={back} />
        <div className="tantalar-media-empty"><IconListBullet aria-hidden="true" /><Text size="sm">This playlist was deleted or belongs to another account.</Text></div>
      </Stack>
    );
  }
  const last = playlist.entries.length - 1;
  return (
    <Stack gap="lg" className="tantalar-media-page tantalar-media-playlist" data-testid="playlist-page">
      <PageHeader title={playlist.name} back={back} meta={count(playlist.entries.length, "title", "titles")} actions={<>
        <Button disabled={!first} data-testid="playlist-play-all"
          leftSection={<IconPlayFill width={14} height={14} fill="currentColor" aria-hidden="true" />}
          onClick={() => first && onPlay(first, playlist.id)}>
          Play all
        </Button>
        <Button variant="default" leftSection={<IconPencil width={14} height={14} fill="currentColor" aria-hidden="true" />} onClick={() => lists.openRename(playlist)}>
          Rename
        </Button>
        <Button variant="subtle" color="red" leftSection={<IconTrash width={14} height={14} fill="currentColor" aria-hidden="true" />} onClick={() => setConfirmDelete(true)}>
          Delete
        </Button>
      </>} />
      {library.error ? <ErrorState message={library.error.message} onRetry={library.retry} /> : null}
      {library.error ? null : playlist.entries.length === 0 ? (
        <div className="tantalar-media-empty">
          <IconListBullet aria-hidden="true" />
          <Text size="sm">This playlist is empty. Open the Edit menu on any title and choose {playlist.name}.</Text>
        </div>
      ) : (
        <><ol className="tantalar-media-playlist__entries" aria-label={`${playlist.name} order`} id={listId}>
          {shown.map((entry, index) => {
            const loadingLibrary = library.pending[Math.floor(index / STEP)] ?? true;
            const item = library.entry(entry);
            const playable = Boolean(item);
            return (
              <li key={entry.fileId} className="tantalar-media-playlist__entry" data-unavailable={!loadingLibrary && !playable ? "" : undefined}>
                <span className="tantalar-media-playlist__index tantalar-tabular" aria-hidden="true">{index + 1}</span>
                <button type="button" className="tantalar-media-playlist__open" disabled={!playable}
                  data-testid={`playlist-entry-${entry.fileId}`} data-watch={item?.fileId}
                  aria-label={playable ? `Play ${entry.title}${item?.episode ? ` ${item.episode.episodeKey}` : ""} from here` : `${entry.title} is not in your library`}
                  onClick={() => item && onPlay(item.fileId, playlist.id)}>
                  <span className="tantalar-media-playlist__thumb">
                    {loadingLibrary ? <Skeleton className="tantalar-media-playlist__thumb-skeleton" /> : <MediaArtwork src={item?.artworkUrl} title={entry.title} compact />}
                    {playable ? <span className="tantalar-media-card__play" aria-hidden="true"><IconPlayFill /></span> : null}
                  </span>
                  <span className="tantalar-media-playlist__copy">
                    <span className="tantalar-media-playlist__title">{entry.title}</span>
                    <span className="tantalar-media-playlist__meta tantalar-tabular">{loadingLibrary ? "" : entryMeta(item)}</span>
                  </span>
                </button>
                <Group gap={4} wrap="nowrap" className="tantalar-media-playlist__tools">
                  <ActionIcon variant="subtle" size="lg" disabled={index === 0} aria-label={`Move ${entry.title} up`}
                    onClick={() => lists.moveEntry(playlist, entry.fileId, -1)}><IconChevronUp aria-hidden="true" fill="currentColor" /></ActionIcon>
                  <ActionIcon variant="subtle" size="lg" disabled={index === last} aria-label={`Move ${entry.title} down`}
                    onClick={() => lists.moveEntry(playlist, entry.fileId, 1)}><IconChevronDown aria-hidden="true" fill="currentColor" /></ActionIcon>
                  <ActionIcon variant="subtle" size="lg" aria-label={`Remove ${entry.title} from ${playlist.name}`}
                    onClick={() => lists.removeFromPlaylist(playlist, entry.fileId, entry.title)}><IconXmark aria-hidden="true" fill="currentColor" /></ActionIcon>
                </Group>
              </li>
            );
          })}
        </ol>
        <RevealEnd reveal={reveal} /></>
      )}
      <Modal opened={confirmDelete} onClose={() => setConfirmDelete(false)} title={`Delete ${playlist.name}?`} centered size="sm"
        className="tantalar-media" closeButtonProps={{ "aria-label": "Close delete confirmation" }}>
        <Stack>
          <Text size="sm">The titles stay in your library. Only this playlist is removed.</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button color="red" onClick={() => {
              setConfirmDelete(false);
              lists.deletePlaylist(playlist);
              window.location.hash = "/playlists";
            }}>Delete playlist</Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}
