/**
 * Media favourites: the saved format of one account. The web app and the
 * Jellyfin part of the server read and write the same list, in the account's
 * UI preferences under `FAVOURITES_KEY`.
 */
import { seriesOfItemKey } from "./episode-keys.js";

export const FAVOURITES_KEY = "mediaFavourites";
/** Applies only when something is added. A larger saved list is kept whole. */
export const FAVOURITES_LIMIT = 500;

/** One title the user marked. A series is one favourite, not one per episode. */
export interface FavouriteEntry {
  /** kind:seriesKey, stable across versions and episodes. */
  readonly key: string;
  /** The file to open when the saved title is opened from Favourites. */
  readonly fileId: string;
  readonly title: string;
}

export interface FavouritesDoc { readonly version: 1; readonly items: readonly FavouriteEntry[] }

export const EMPTY_FAVOURITES: FavouritesDoc = { version: 1, items: [] };

/** The saved-title key: kind and show, stable across versions and episodes. */
export function favouriteKey(item: { readonly itemKey: string; readonly kind: string }): string {
  return `${item.kind}:${item.kind === "series" ? seriesOfItemKey(item.itemKey) : item.itemKey}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => typeof value === "string" && value.length > 0 && value.length <= 512 ? value : null;

/**
 * Valid entries in saved order. A missing value is an empty list. Any other
 * value that is not a complete version 1 list is damaged, and must not be
 * written. Exact repeats of a key are dropped; they carry no meaning.
 */
export function inspectFavourites(value: unknown): { readonly doc: FavouritesDoc; readonly damaged: boolean } {
  if (value === undefined || value === null) return { doc: EMPTY_FAVOURITES, damaged: false };
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items)) return { doc: EMPTY_FAVOURITES, damaged: true };
  let damaged = false;
  const seen = new Set<string>();
  const items: FavouriteEntry[] = [];
  for (const raw of value.items) {
    const key = isRecord(raw) ? text(raw.key) : null, fileId = isRecord(raw) ? text(raw.fileId) : null, title = isRecord(raw) ? text(raw.title) : null;
    if (!key || !fileId || !title) { damaged = true; continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ key, fileId, title });
  }
  return { doc: { version: 1, items }, damaged };
}
