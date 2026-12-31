/**
 * Per-account favourites and playlists for Media.
 *
 * The provider loads both lists from the signed-in account's UI preferences
 * and writes them back through the same per-user merge API. Every change is
 * an operation: it shows at once, then a serial queue reads the latest saved
 * copy, applies the operation and saves only that list's key. A failed save
 * drops the operation and tells the user.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button, Group, Modal, Stack, TextInput } from "@mantine/core";
import { api, type LibraryItem } from "../api";
import { parseEpisodeItemKey } from "@tantalar/contracts";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import {
  applyFavouritesOp, applyPlaylistsOp, cleanName, EMPTY_FAVOURITES, EMPTY_PLAYLISTS, favouriteKey, FAVOURITES_KEY, LIMITS,
  inspectFavourites, inspectPlaylists, newPlaylistId, PLAYLISTS_KEY,
  type FavouritesDoc, type FavouritesOp, type Outcome, type Playlist, type PlaylistsDoc, type PlaylistsOp,
} from "./lists";

/** What to tell the user for each outcome of one change. */
interface Messages {
  readonly changed: string | null;
  readonly failed: string;
  readonly limit?: string;
  readonly missing?: string;
}

type Pending =
  | { readonly seq: number; readonly list: "favourites"; readonly op: FavouritesOp }
  | { readonly seq: number; readonly list: "playlists"; readonly op: PlaylistsOp };

export interface MediaListsValue {
  readonly status: "loading" | "ready" | "error";
  readonly retry: () => void;
  readonly favourites: FavouritesDoc;
  readonly playlists: PlaylistsDoc;
  readonly isFavourite: (item: Pick<LibraryItem, "itemKey" | "kind" | "fileId" | "savedAs">) => boolean;
  readonly toggleFavourite: (item: LibraryItem) => void;
  readonly removeFavourite: (key: string, title: string) => void;
  readonly addToPlaylist: (playlist: Playlist, item: LibraryItem) => void;
  readonly removeFromPlaylist: (playlist: Playlist, fileId: string, title: string) => void;
  readonly moveEntry: (playlist: Playlist, fileId: string, offset: -1 | 1) => void;
  readonly deletePlaylist: (playlist: Playlist) => void;
  /** Ask for a name, then create a playlist. With an item, the playlist starts with it. */
  readonly openCreate: (item?: LibraryItem) => void;
  readonly openRename: (playlist: Playlist) => void;
  readonly create: (name: string, item?: LibraryItem) => void;
  readonly rename: (playlist: Playlist, name: string) => void;
}

/** A playlist holds single files. The card of a show stands for one episode, so name that episode. */
function entryName(item: LibraryItem): { name: string; note: string } {
  const episode = item.kind === "series" ? item.episode?.episodeKey ?? parseEpisodeItemKey((item.plays ?? item).itemKey)?.episodeKey : undefined;
  return episode
    ? { name: `${item.title} ${episode}`, note: ". Only this episode was added, because a playlist holds single episodes." }
    : { name: item.title, note: "" };
}

const MediaListsContext = createContext<MediaListsValue | null>(null);

/** Null outside the provider, so shared components can render without lists. */
export function useMediaLists(): MediaListsValue | null {
  return useContext(MediaListsContext);
}

type NameDialog = { mode: "create"; item?: LibraryItem } | { mode: "rename"; playlist: Playlist } | null;

export function MediaListsProvider({ userId, children }: { userId: string | null; children: ReactNode }) {
  const [status, setStatus] = useState<MediaListsValue["status"]>("loading");
  const [saved, setSaved] = useState<{ favourites: FavouritesDoc; playlists: PlaylistsDoc }>({ favourites: EMPTY_FAVOURITES, playlists: EMPTY_PLAYLISTS });
  const [pending, setPending] = useState<readonly Pending[]>([]);
  const [reload, setReload] = useState(0);
  const [notice, setNotice, severity, revision] = useActionFeedback();
  const [dialog, setDialog] = useState<NameDialog>(null);
  // A new account gets a new generation. Late results from the old one are ignored.
  const generation = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const seq = useRef(0);

  useEffect(() => {
    const current = ++generation.current;
    queue.current = Promise.resolve();
    setPending([]);
    setSaved({ favourites: EMPTY_FAVOURITES, playlists: EMPTY_PLAYLISTS });
    if (!userId) { setStatus("ready"); return; }
    setStatus("loading");
    void Promise.resolve().then(() => api.uiPreferences(userId)).then(({ preferences }) => {
      if (generation.current !== current) return;
      setSaved({ favourites: inspectFavourites(preferences?.[FAVOURITES_KEY]).doc, playlists: inspectPlaylists(preferences?.[PLAYLISTS_KEY]).doc });
      setStatus("ready");
    }, () => { if (generation.current === current) setStatus("error"); });
  }, [userId, reload]);

  const run = useCallback((change: Omit<Pending, "seq">, messages: Messages) => {
    if (!userId) return;
    const current = generation.current;
    const entry = { ...change, seq: ++seq.current } as Pending;
    setPending((list) => [...list, entry]);
    const settle = () => setPending((list) => list.filter((candidate) => candidate.seq !== entry.seq));
    const save = async (): Promise<Outcome | "damaged" | "oversize" | null> => {
      if (generation.current !== current) return null;
      const { preferences, lists } = await api.uiPreferences(userId);
      const read = (key: string) => lists?.[key] === undefined ? undefined : { [key]: lists[key] };
      if (entry.list === "favourites") {
        const { doc: before, damaged } = inspectFavourites(preferences?.[FAVOURITES_KEY]);
        if (damaged) return "damaged";
        const { doc, outcome } = applyFavouritesOp(before, entry.op);
        if (outcome === "changed") await api.saveUiPreferences(userId, { [FAVOURITES_KEY]: doc }, read(FAVOURITES_KEY));
        if (generation.current === current) setSaved((value) => ({ ...value, favourites: doc }));
        return outcome;
      }
      const { doc: before, damaged } = inspectPlaylists(preferences?.[PLAYLISTS_KEY]);
      if (damaged) return "damaged";
      const { doc, outcome } = applyPlaylistsOp(before, entry.op);
      if (outcome === "changed") {
        const update = { [PLAYLISTS_KEY]: doc }, expected = read(PLAYLISTS_KEY);
        if (new Blob([JSON.stringify({ preferences: update, expected })]).size > 1024 * 1024) return "oversize";
        await api.saveUiPreferences(userId, update, expected);
      }
      if (generation.current === current) setSaved((value) => ({ ...value, playlists: doc }));
      return outcome;
    };
    // Another device or app can save the list between the read and the save. Then the change goes into that list.
    const saveLatest = (tries: number): ReturnType<typeof save> => save().catch((error: { status?: number }) => {
      if (error.status !== 409 || tries === 1) throw error;
      return saveLatest(tries - 1);
    });
    queue.current = queue.current.catch(() => undefined).then(() => saveLatest(5)).then((outcome) => {
      if (generation.current !== current || outcome === null) return;
      settle();
      if (outcome === "oversize") {
        setNotice("Your playlists are too large to save. Remove some entries and try again.", "error");
      } else if (outcome === "invalid") {
        setNotice("This title has incomplete or invalid metadata. Correct it before adding it.", "error");
      } else if (outcome === "damaged") {
        setNotice(entry.list === "favourites"
          ? "Your saved Favourites could not be read completely, so Tantalar did not change them. Nothing was lost. Ask an administrator to check your account's media lists."
          : "Your saved playlists could not be read completely, so Tantalar did not change them. Nothing was lost. Ask an administrator to check your account's media lists.", "error");
      } else if (outcome === "limit") setNotice(messages.limit ?? messages.failed, "warning");
      else if (outcome === "missing") setNotice(messages.missing ?? "That playlist no longer exists. It may have been deleted on another device.", "warning");
      else if (messages.changed) setNotice(messages.changed, "success");
    }, () => {
      if (generation.current !== current) return;
      settle();
      setNotice(messages.failed, "error");
    });
  }, [userId, setNotice]);

  const favourites = useMemo(() => pending.reduce((doc, entry) => entry.list === "favourites" ? applyFavouritesOp(doc, entry.op).doc : doc, saved.favourites), [pending, saved.favourites]);
  const playlists = useMemo(() => pending.reduce((doc, entry) => entry.list === "playlists" ? applyPlaylistsOp(doc, entry.op).doc : doc, saved.playlists), [pending, saved.playlists]);
  const favouriteKeys = useMemo(() => new Set(favourites.items.map((entry) => entry.key)), [favourites]);
  // A later match changes the key of a title, but not its file.
  const favouriteFiles = useMemo(() => new Set(favourites.items.map((entry) => entry.fileId)), [favourites]);

  const value = useMemo<MediaListsValue>(() => {
    const favouritesFull = `Favourites can hold ${LIMITS.favourites} titles. Remove one, then add this title again.`;
    const playlistsFull = `You can keep ${LIMITS.playlists} playlists. Delete one, then create the playlist again.`;
    const playlistFull = (name: string) => `${name} can hold ${LIMITS.entries} titles. Remove one, then add this title again.`;
    const retry = "Your change was not saved. Check your connection, then try again.";
    const isFavourite: MediaListsValue["isFavourite"] = (item) => favouriteKeys.has(favouriteKey(item)) || favouriteFiles.has(item.fileId)
      || (item.savedAs ?? []).some((saved) => favouriteKeys.has(saved) || favouriteFiles.has(saved));
    return {
      status,
      retry: () => setReload((count) => count + 1),
      favourites,
      playlists,
      isFavourite,
      toggleFavourite: (item) => {
        if (isFavourite(item)) {
          run({ list: "favourites", op: { type: "remove", key: favouriteKey(item), fileId: item.fileId, savedAs: item.savedAs } },
            { changed: `Removed ${item.title} from Favourites`, failed: `Could not remove ${item.title} from Favourites. ${retry}` });
        } else if (favourites.items.length >= LIMITS.favourites) {
          setNotice(favouritesFull, "warning");
        } else {
          run({ list: "favourites", op: { type: "add", item } },
            { changed: `Added ${item.title} to Favourites`, failed: `Could not add ${item.title} to Favourites. ${retry}`, limit: favouritesFull });
        }
      },
      removeFavourite: (key, title) => run({ list: "favourites", op: { type: "remove", key } },
        { changed: `Removed ${title} from Favourites`, failed: `Could not remove ${title} from Favourites. ${retry}` }),
      addToPlaylist: (playlist, item) => {
        if (playlist.entries.length >= LIMITS.entries) { setNotice(playlistFull(playlist.name), "warning"); return; }
        run({ list: "playlists", op: { type: "add", id: playlist.id, item } },
          { changed: `Added ${entryName(item).name} to ${playlist.name}${entryName(item).note}`, failed: `Could not add ${item.title} to ${playlist.name}. ${retry}`, limit: playlistFull(playlist.name) });
      },
      removeFromPlaylist: (playlist, fileId, title) => run({ list: "playlists", op: { type: "remove", id: playlist.id, fileId } },
        { changed: `Removed ${title} from ${playlist.name}`, failed: `Could not remove ${title} from ${playlist.name}. ${retry}` }),
      moveEntry: (playlist, fileId, offset) => run({ list: "playlists", op: { type: "move", id: playlist.id, fileId, offset } },
        { changed: null, failed: `Could not reorder ${playlist.name}. ${retry}` }),
      deletePlaylist: (playlist) => run({ list: "playlists", op: { type: "delete", id: playlist.id } },
        { changed: `Deleted ${playlist.name}`, failed: `Could not delete ${playlist.name}. ${retry}`, missing: `${playlist.name} was already deleted` }),
      openCreate: (item) => {
        if (playlists.playlists.length >= LIMITS.playlists) { setNotice(playlistsFull, "warning"); return; }
        setDialog({ mode: "create", ...(item ? { item } : {}) });
      },
      openRename: (playlist) => setDialog({ mode: "rename", playlist }),
      create: (name, item) => {
        const clean = cleanName(name);
        run({ list: "playlists", op: { type: "create", id: newPlaylistId(), name: clean, ...(item ? { item } : {}) } },
          { changed: item ? `Created ${clean} with ${entryName(item).name}${entryName(item).note}` : `Created ${clean}`, failed: `Could not create ${clean}. ${retry}`, limit: playlistsFull });
      },
      rename: (playlist, name) => run({ list: "playlists", op: { type: "rename", id: playlist.id, name } },
        { changed: null, failed: `Could not rename ${playlist.name}. ${retry}` }),
    };
  }, [status, favourites, playlists, favouriteKeys, favouriteFiles, run, setNotice]);

  const submitName = (name: string) => {
    if (!dialog) return;
    if (dialog.mode === "create") value.create(name, dialog.item);
    else value.rename(dialog.playlist, name);
    setDialog(null);
  };
  const showInlineSuccess = Boolean(notice && notice.includes("Only this episode was added"));

  return (
    <MediaListsContext.Provider value={value}>
      {children}
      <PlaylistNameDialog dialog={dialog} onClose={() => setDialog(null)} onSubmit={submitName} />
      <ActionNotice message={notice} title="Media lists" severity={severity} revision={revision} inlineSuccess={showInlineSuccess} className="tantalar-inline-notice--floating" />
    </MediaListsContext.Provider>
  );
}

function PlaylistNameDialog({ dialog, onClose, onSubmit }: { dialog: NameDialog; onClose: () => void; onSubmit: (name: string) => void }) {
  const [name, setName] = useState("");
  useEffect(() => { setName(dialog?.mode === "rename" ? dialog.playlist.name : ""); }, [dialog]);
  const clean = cleanName(name);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (clean) onSubmit(clean);
  };
  const title = dialog?.mode === "rename" ? "Rename playlist" : "New playlist";
  return (
    <Modal opened={dialog !== null} onClose={onClose} title={title} centered size="sm"
      className="tantalar-media tantalar-media-lists-dialog" closeButtonProps={{ "aria-label": `Close ${title.toLowerCase()}` }}>
      <form onSubmit={submit}>
        <Stack gap="md">
          <TextInput label="Name" data-autofocus value={name} maxLength={LIMITS.name} autoComplete="off"
            description={dialog?.mode === "create" && dialog.item ? `${entryName(dialog.item).name} is added first` : undefined}
            onChange={(event) => setName(event.currentTarget.value)} />
          <Group justify="flex-end" gap="sm">
            <Button variant="default" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!clean}>{dialog?.mode === "rename" ? "Save name" : "Create playlist"}</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
