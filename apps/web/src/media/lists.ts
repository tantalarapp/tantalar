/**
 * Media favourites and playlists: the per-account data model.
 *
 * Both lists live in the account's UI preferences under their own top-level
 * keys. The server merges preferences one key deep, so each write replaces
 * only its own key. Entries store only what a page needs when the title is
 * gone from the library: the file, a title to show and the stable title or episode key. Everything else comes from the library at display time.
 *
 * Limits apply only when something is added. A saved list that is already
 * larger than a limit is read and written back whole. A saved list that this
 * version cannot read completely is "damaged": it is shown as far as it can
 * be read, but it is never written, so no saved data is lost.
 */
import { FAVOURITES_LIMIT, favouriteKey, inspectFavourites, type FavouriteEntry, type FavouritesDoc } from "@tantalar/contracts";
import type { LibraryItem } from "../api";

export { EMPTY_FAVOURITES, FAVOURITES_KEY, favouriteKey, inspectFavourites, type FavouriteEntry, type FavouritesDoc } from "@tantalar/contracts";
export const PLAYLISTS_KEY = "mediaPlaylists";

export const LIMITS = {
  favourites: FAVOURITES_LIMIT,
  playlists: 50,
  entries: 200,
  name: 80,
} as const;

/** One playable file in a playlist. A file appears at most once per playlist. */
export interface PlaylistEntry {
  /** Earlier entries have a file ID only. */
  readonly itemKey?: string;
  readonly versionId?: string;
  readonly fileId: string;
  readonly title: string;
}

export interface Playlist {
  readonly id: string;
  readonly name: string;
  readonly entries: readonly PlaylistEntry[];
}

export interface PlaylistsDoc { readonly version: 1; readonly playlists: readonly Playlist[] }

export const EMPTY_PLAYLISTS: PlaylistsDoc = { version: 1, playlists: [] };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 512): string | null => typeof value === "string" && value.length > 0 && value.length <= max ? value : null;

export function cleanName(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, LIMITS.name);
}

/** A list as read: the valid entries, and whether anything could not be read. */
export interface Read<T> { readonly doc: T; readonly damaged: boolean }

export function inspectPlaylists(value: unknown): Read<PlaylistsDoc> {
  if (value === undefined || value === null) return { doc: EMPTY_PLAYLISTS, damaged: false };
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.playlists)) return { doc: EMPTY_PLAYLISTS, damaged: true };
  let damaged = false;
  const ids = new Set<string>();
  const playlists: Playlist[] = [];
  for (const raw of value.playlists) {
    const id = isRecord(raw) ? text(raw.id, 64) : null;
    const name = isRecord(raw) && typeof raw.name === "string" ? cleanName(raw.name) : "";
    if (!isRecord(raw) || !id || !name || name !== raw.name || ids.has(id) || !Array.isArray(raw.entries)) { damaged = true; continue; }
    ids.add(id);
    const files = new Set<string>();
    const entries: PlaylistEntry[] = [];
    for (const candidate of raw.entries) {
      const fileId = isRecord(candidate) ? text(candidate.fileId) : null, title = isRecord(candidate) ? text(candidate.title) : null;
      if (!fileId || !title || !isRecord(candidate)
        || (candidate.itemKey !== undefined && !text(candidate.itemKey))
        || (candidate.versionId !== undefined && (!text(candidate.versionId) || !candidate.itemKey))) {
        damaged = true;
        continue;
      }
      if (files.has(fileId)) continue;
      files.add(fileId);
      entries.push({ ...candidate, fileId, title });
    }
    playlists.push({ id, name, entries });
  }
  return { doc: { version: 1, playlists }, damaged };
}

export const readFavourites = (value: unknown): FavouritesDoc => inspectFavourites(value).doc;
export const readPlaylists = (value: unknown): PlaylistsDoc => inspectPlaylists(value).doc;

// ---- Operations ---------------------------------------------------------------
// The provider applies each operation to the latest saved copy just before it
// writes, so quick actions never overwrite each other. The outcome says what
// happened, so the user is never told that a refused change was saved.

export type Outcome = "changed" | "unchanged" | "limit" | "missing" | "invalid";
export interface Applied<T> { readonly doc: T; readonly outcome: Outcome }

export type FavouritesOp =
  | { type: "add"; item: LibraryItem }
  /** With a file ID, a favourite that was saved before its file got a match is removed too. */
  | { type: "remove"; key: string; fileId?: string; savedAs?: readonly string[] };

export function applyFavouritesOp(doc: FavouritesDoc, op: FavouritesOp): Applied<FavouritesDoc> {
  if (op.type === "remove") {
    const items = doc.items.filter((entry) => entry.key !== op.key && entry.fileId !== op.fileId
      && !op.savedAs?.includes(entry.key) && !op.savedAs?.includes(entry.fileId));
    return items.length < doc.items.length
      ? { doc: { version: 1, items }, outcome: "changed" }
      : { doc, outcome: "unchanged" };
  }
  if (!text(op.item.title) || !text(op.item.fileId) || !text(favouriteKey(op.item))) return { doc, outcome: "invalid" };
  const key = favouriteKey(op.item);
  if (doc.items.some((entry) => entry.key === key)) return { doc, outcome: "unchanged" };
  if (doc.items.length >= LIMITS.favourites) return { doc, outcome: "limit" };
  return { doc: { version: 1, items: [{ key, fileId: op.item.fileId, title: op.item.title }, ...doc.items] }, outcome: "changed" };
}

function entryFor({ fileId, title, plays, ...item }: LibraryItem): PlaylistEntry {
  // The card of a show can carry the key of another episode than the one that it plays.
  const { itemKey, versionId } = plays ?? item;
  return { fileId, title, itemKey, ...(versionId ? { versionId } : {}) };
}

export function matchesEntry(entry: PlaylistEntry, item: LibraryItem): boolean {
  const { itemKey, versionId } = item.plays ?? item;
  return entry.fileId === item.fileId || (entry.itemKey === itemKey && entry.versionId === versionId);
}

export type PlaylistsOp =
  | { type: "create"; id: string; name: string; item?: LibraryItem }
  | { type: "rename"; id: string; name: string }
  | { type: "delete"; id: string }
  | { type: "add"; id: string; item: LibraryItem }
  | { type: "remove"; id: string; fileId: string }
  | { type: "move"; id: string; fileId: string; offset: -1 | 1 };

function withPlaylist(doc: PlaylistsDoc, id: string, change: (playlist: Playlist) => Playlist | Outcome): Applied<PlaylistsDoc> {
  const index = doc.playlists.findIndex((playlist) => playlist.id === id);
  if (index < 0) return { doc, outcome: "missing" };
  const next = change(doc.playlists[index]!);
  if (typeof next === "string") return { doc, outcome: next };
  const playlists = [...doc.playlists];
  playlists[index] = next;
  return { doc: { version: 1, playlists }, outcome: "changed" };
}

export function applyPlaylistsOp(doc: PlaylistsDoc, op: PlaylistsOp): Applied<PlaylistsDoc> {
  if ((op.type === "create" || op.type === "add") && op.item) {
    const { fileId, title, itemKey, versionId } = op.item;
    if (!text(fileId) || !text(title) || !text(itemKey) || (versionId !== undefined && !text(versionId))) return { doc, outcome: "invalid" };
  }
  switch (op.type) {
    case "create": {
      const name = cleanName(op.name);
      if (!name || doc.playlists.some((playlist) => playlist.id === op.id)) return { doc, outcome: "unchanged" };
      if (doc.playlists.length >= LIMITS.playlists) return { doc, outcome: "limit" };
      return { doc: { version: 1, playlists: [...doc.playlists, { id: op.id, name, entries: op.item ? [entryFor(op.item)] : [] }] }, outcome: "changed" };
    }
    case "rename": {
      const name = cleanName(op.name);
      return withPlaylist(doc, op.id, (playlist) => !name || playlist.name === name ? "unchanged" : { ...playlist, name });
    }
    case "delete":
      return doc.playlists.some((playlist) => playlist.id === op.id)
        ? { doc: { version: 1, playlists: doc.playlists.filter((playlist) => playlist.id !== op.id) }, outcome: "changed" }
        : { doc, outcome: "missing" };
    case "add":
      return withPlaylist(doc, op.id, (playlist) => {
        if (playlist.entries.some((entry) => matchesEntry(entry, op.item))) return "unchanged";
        if (playlist.entries.length >= LIMITS.entries) return "limit";
        return { ...playlist, entries: [...playlist.entries, entryFor(op.item)] };
      });
    case "remove":
      return withPlaylist(doc, op.id, (playlist) => playlist.entries.some((entry) => entry.fileId === op.fileId)
        ? { ...playlist, entries: playlist.entries.filter((entry) => entry.fileId !== op.fileId) } : "unchanged");
    case "move":
      return withPlaylist(doc, op.id, (playlist) => {
        const from = playlist.entries.findIndex((entry) => entry.fileId === op.fileId);
        const to = from + op.offset;
        if (from < 0 || to < 0 || to >= playlist.entries.length) return "unchanged";
        const entries = [...playlist.entries];
        const [moved] = entries.splice(from, 1);
        entries.splice(to, 0, moved!);
        return { ...playlist, entries };
      });
  }
}

/** A random, URL-safe playlist ID. */
export function newPlaylistId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return "pl_" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ---- Playback ---------------------------------------------------------------------
// The library returns only files this account may play. A list entry that it
// does not return is unavailable: it shows, but it never plays.

/** Resolve only files returned by the account's library. Never substitute another episode or edition. */
export function indexLibrary(items: readonly LibraryItem[]) {
  const files = new Map<string, LibraryItem>();
  const versions = new Map<string, LibraryItem>();
  const titles = new Map<string, LibraryItem>();
  // The card of a whole show. It plays the next episode, not the saved file.
  const shows = new Map<string, LibraryItem>();
  for (const item of items) {
    for (const saved of item.savedAs ?? []) shows.set(saved, item);
    files.set(item.fileId, item);
    const { itemKey, versionId } = item.plays ?? item;
    versions.set(JSON.stringify([itemKey, versionId]), item);
    const key = favouriteKey(item);
    if (!titles.has(key)) titles.set(key, item);
  }
  return {
    entry: (saved: PlaylistEntry) => files.get(saved.fileId) ??
      (saved.itemKey ? versions.get(JSON.stringify([saved.itemKey, saved.versionId])) : undefined),
    /** A saved title by its key (kind:show). */
    title: (key: string) => shows.get(key) ?? titles.get(key),
    favourite: (saved: FavouriteEntry) => shows.get(saved.fileId) ?? files.get(saved.fileId) ?? shows.get(saved.key) ?? titles.get(saved.key),
  };
}

type LibraryIndex = ReturnType<typeof indexLibrary>;

export function nextInPlaylist(playlist: Playlist | undefined, fileId: string, library: LibraryIndex): string | null {
  if (!playlist) return null;
  const index = playlist.entries.findIndex(entry => entry.fileId === fileId || library.entry(entry)?.fileId === fileId);
  if (index < 0) return null;
  return firstInPlaylist(playlist, library, index + 1);
}

export function previousInPlaylist(playlist: Playlist | undefined, fileId: string, library: LibraryIndex): string | null {
  if (!playlist) return null;
  const index = playlist.entries.findIndex(entry => entry.fileId === fileId || library.entry(entry)?.fileId === fileId);
  if (index <= 0) return null;
  for (let i = index - 1; i >= 0; i--) {
    const item = library.entry(playlist.entries[i]!);
    if (item) return item.fileId;
  }
  return null;
}

export function firstInPlaylist(playlist: Playlist | undefined, library: LibraryIndex, start = 0): string | null {
  if (!playlist) return null;
  for (let i = start; i < playlist.entries.length; i++) {
    const item = library.entry(playlist.entries[i]!);
    if (item) return item.fileId;
  }
  return null;
}
