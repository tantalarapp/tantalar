/**
 * Media favourites for Jellyfin apps: the same saved list as in the web app.
 * A show is one favourite. A season or an episode shows and changes the one of its show.
 */
import { FAVOURITES_KEY, FAVOURITES_LIMIT, favouriteKey, inspectFavourites } from "@tantalar/contracts";
import type { Preferences } from "../ui-preferences.js";
import type { CatalogNode, MovieNode, SeriesNode } from "./catalog.js";

/** The movie or the whole show of a node. Null for a library. */
export function favouriteTitle(node: CatalogNode): MovieNode | SeriesNode | null {
  if (node.type === "CollectionFolder") return null;
  return node.type === "Season" ? node.series : node.type === "Episode" ? node.season.series : node;
}

/** The saved-title key of one file. A favourite from before a match has only its file ID in common with the title. */
const keyOf = (title: MovieNode | SeriesNode, itemKey: string) => favouriteKey({ itemKey, kind: title.type === "Movie" ? "movie" : "series" });

/** Tells for each node if its title is in the saved list. */
export function favouriteCheck(preferences: Preferences): (node: CatalogNode) => boolean {
  const { items } = inspectFavourites(preferences[FAVOURITES_KEY]).doc;
  if (items.length === 0) return () => false;
  const keys = new Set(items.map((entry) => entry.key));
  const fileIds = new Set(items.map((entry) => entry.fileId));
  const known = new Map<CatalogNode, boolean>();
  return (node) => {
    const title = favouriteTitle(node);
    if (!title) return false;
    const saved = known.get(title) ?? title.files.some((file) => fileIds.has(file.fileId) || keys.has(keyOf(title, file.itemKey)));
    known.set(title, saved);
    return saved;
  };
}

/**
 * Add a title, with the file to open and the name to show, or remove it.
 * As in the web app, a full list takes no new title, and a list that this
 * version cannot read completely is never written.
 */
export const changeFavourite = (title: MovieNode | SeriesNode, add: { fileId: string; title: string } | null) =>
  (preferences: Preferences): Preferences | null => {
    const { doc: { items }, damaged } = inspectFavourites(preferences[FAVOURITES_KEY]);
    const keys = new Set(title.files.map((file) => keyOf(title, file.itemKey)));
    const fileIds = new Set(title.files.map((file) => file.fileId));
    const others = items.filter((entry) => !keys.has(entry.key) && !fileIds.has(entry.fileId));
    if (damaged || (others.length < items.length) === (add !== null) || (add && items.length >= FAVOURITES_LIMIT)) return null;
    const file = title.files.find((candidate) => candidate.fileId === add?.fileId);
    return { [FAVOURITES_KEY]: { version: 1, items: add && file ? [{ key: keyOf(title, file.itemKey), ...add }, ...items] : others } };
  };
