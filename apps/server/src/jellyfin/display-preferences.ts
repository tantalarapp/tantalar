/**
 * Display settings of Jellyfin apps, for example the rows on Home and the
 * sort order of a library. An app saves them for each account and reads them
 * back at the next start. They are one key in the preferences of the account.
 */
import type { Preferences } from "../ui-preferences.js";

const KEY = "jellyfinDisplay";
/** Saved views of one account. The view that was saved first goes first. */
const MAX_VIEWS = 100;
const MAX_CUSTOM = 50;
const MAX_TEXT = 1_000;
/** The preferences are read for each page of an app, so all views together stay small. */
const MAX_SIZE = 256 * 1024;

const DEFAULTS = {
  SortBy: "SortName",
  RememberIndexing: false,
  PrimaryImageHeight: 250,
  PrimaryImageWidth: 250,
  ScrollDirection: "Horizontal",
  ShowBackdrop: true,
  RememberSorting: false,
  SortOrder: "Ascending",
  ShowSidebar: false,
} as const;
/** An app cannot read an answer that has another word here. */
const WORDS: Partial<Record<keyof typeof DEFAULTS, readonly string[]>> = {
  ScrollDirection: ["Horizontal", "Vertical"],
  SortOrder: ["Ascending", "Descending"],
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const viewKey = (client: string, id: string) => `${client}/${id}`;

/** The settings that this server knows, each with a value that an app can read back. */
function settings(value: unknown): Record<string, unknown> {
  const source = isRecord(value) ? value : {};
  const out: Record<string, unknown> = {};
  for (const [name, fallback] of Object.entries(DEFAULTS) as Array<[keyof typeof DEFAULTS, unknown]>) {
    const given = source[name];
    const valid = typeof given === typeof fallback
      && (typeof given !== "number" || (Number.isInteger(given) && Math.abs(given) <= 100_000))
      && (typeof given !== "string" || (given.length <= MAX_TEXT && (WORDS[name]?.includes(given) ?? true)));
    out[name] = valid ? given : fallback;
  }
  const custom = isRecord(source.CustomPrefs) ? Object.entries(source.CustomPrefs) : [];
  out.CustomPrefs = Object.fromEntries(custom.filter(([name, entry]) => name.length <= MAX_TEXT
    && (entry === null || (typeof entry === "string" && entry.length <= MAX_TEXT))).slice(0, MAX_CUSTOM));
  return out;
}

export function displayPreferences(preferences: Preferences, client: string, id: string): Record<string, unknown> {
  const views = isRecord(preferences[KEY]) ? preferences[KEY] : {};
  return { Id: id, ...settings(views[viewKey(client, id)]), Client: client };
}

export const saveDisplayPreferences = (client: string, id: string, value: unknown) => (preferences: Preferences): Preferences | null => {
  const views = isRecord(preferences[KEY]) ? preferences[KEY] : {};
  const key = viewKey(client, id);
  const others = Object.entries(views).filter(([name]) => name !== key).slice(1 - MAX_VIEWS);
  const kept: Array<[string, unknown]> = [];
  let size = 0;
  for (const view of [...others, [key, settings(value)] as [string, unknown]].reverse()) {
    size += JSON.stringify(view).length;
    if (size > MAX_SIZE) break;
    kept.unshift(view);
  }
  // One view that is too large changes nothing.
  return kept.length ? { [KEY]: Object.fromEntries(kept) } : null;
};
