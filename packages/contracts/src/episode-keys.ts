/**
 * Episode item keys. A managed episode file uses `<seriesId>:S01E05`. A file
 * that holds several consecutive episodes of one season uses a range, for
 * example `<seriesId>:S06E01-E02`. A range always names every episode it
 * holds: a file is never recorded as only its first episode.
 */

/** Most episodes that one file can hold. Larger spans are season packs or bad names. */
export const MAX_EPISODES_PER_FILE = 6;

const EPISODE_SUFFIX = /:(S(\d{2,3})E(\d{2,4})(?:-E(\d{2,4}))?)$/i;
/** Every episode suffix that series grouping removes, including unpadded legacy keys. */
const LOOSE_EPISODE_SUFFIX = /:S\d+E\d+(?:-E\d+)?$/i;

const pad = (value: number) => String(value).padStart(2, "0");

export interface EpisodeSpan {
  readonly season: number;
  readonly first: number;
  readonly last: number;
}

export interface EpisodeItemKey extends EpisodeSpan {
  readonly seriesId: string;
  /** The key after the series, for example S06E01-E02. */
  readonly episodeKey: string;
  /** Every single episode key that the file holds, in order. */
  readonly episodeKeys: readonly string[];
}

/** `S06E01`, or `S06E01-E02` when the span holds more than one episode. */
export function formatEpisodeKey(season: number, first: number, last = first): string {
  return `S${pad(season)}E${pad(first)}${last > first ? `-E${pad(last)}` : ""}`;
}

function validSpan(season: number, first: number, last: number): boolean {
  return Number.isInteger(season) && season >= 0 && season <= 999
    && Number.isInteger(first) && first >= 1 && first <= 9999
    && Number.isInteger(last) && last >= first && last - first < MAX_EPISODES_PER_FILE;
}

/** The span of an episode key such as S01E05 or S06E01-E02. Null for anything else. */
export function parseEpisodeKey(episodeKey: string): EpisodeSpan | null {
  const match = /^S(\d{2,3})E(\d{2,4})(?:-E(\d{2,4}))?$/.exec(episodeKey);
  if (!match) return null;
  const season = Number(match[1]), first = Number(match[2]), last = match[3] === undefined ? first : Number(match[3]);
  // A range names at least two episodes, so one file has one canonical key.
  if (match[3] !== undefined && last === first) return null;
  return validSpan(season, first, last) ? { season, first, last } : null;
}

/** The single episode keys of an episode key or range. Empty when the key is invalid. */
export function episodeKeysOf(episodeKey: string): string[] {
  const span = parseEpisodeKey(episodeKey);
  if (!span) return [];
  return Array.from({ length: span.last - span.first + 1 }, (_, index) => formatEpisodeKey(span.season, span.first + index));
}

/** The series and episodes of a managed episode item key. Null for movies and imported files. */
export function parseEpisodeItemKey(itemKey: string): EpisodeItemKey | null {
  const match = EPISODE_SUFFIX.exec(itemKey);
  if (!match || match.index === 0) return null;
  const episodeKey = match[1]!.toUpperCase();
  const span = parseEpisodeKey(episodeKey);
  if (!span) return null;
  return { seriesId: itemKey.slice(0, match.index), episodeKey, episodeKeys: episodeKeysOf(episodeKey), ...span };
}

/** True when an item key ends with one episode or an episode range. */
export function isEpisodeItemKey(itemKey: string): boolean {
  return LOOSE_EPISODE_SUFFIX.test(itemKey);
}

/** The show part of a series item key: `series-x:S06E01-E02` gives `series-x`. Imported keys keep their first path part. */
export function seriesOfItemKey(itemKey: string): string {
  return itemKey.split("/")[0]!.replace(LOOSE_EPISODE_SUFFIX, "");
}

/** The special after the last one in `taken`, so a new local special never takes a number in use. */
export function nextFreeSpecial(taken: Iterable<string>): string {
  let last = 0;
  for (const key of taken) {
    const special = /^S0+E(\d+)(?:-?E(\d+))?$/i.exec(key);
    if (special) last = Math.max(last, Number(special[1]), Number(special[2] ?? 0));
  }
  return `S00E${pad(last + 1)}`;
}

/** Episodes of a series, and those that monitoring would search for because they have no file. */
export interface EpisodeBacklog {
  readonly episodes: number;
  /** Aired on or before today. */
  readonly past: number;
  /** Without an air date, so they can be past ones. */
  readonly undated: number;
}

/** Counts the backlog of a series. A local episode is never searched for, and a file can hold several episodes. */
export function countEpisodeBacklog(
  episodes: ReadonlyArray<{ readonly episodeKey: string; readonly airDate?: string | null; readonly local?: boolean }>,
  fileItemKeys: readonly string[],
  today: string,
): EpisodeBacklog {
  const held = new Set(fileItemKeys.flatMap(itemKey => parseEpisodeItemKey(itemKey)?.episodeKeys ?? []));
  const missing = episodes.filter(episode => !episode.local && !held.has(episode.episodeKey));
  return {
    episodes: episodes.length,
    past: missing.filter(episode => episode.airDate && episode.airDate <= today).length,
    undated: missing.filter(episode => !episode.airDate).length,
  };
}
