/** The episodes of one managed series beside the files that hold them. */
import { episodeKeysOf } from "@tantalar/contracts";

/**
 * `available`: a file holds it. `missing`: it aired and has no file. `upcoming`: it did not air yet.
 * `none`: no file, and nobody knows that one is missing.
 */
export type EpisodeFileStatus = "available" | "missing" | "upcoming" | "none";

export interface EpisodeFacts {
  readonly episodeKey: string;
  readonly title: string;
  readonly airDate?: string;
  readonly runtimeMinutes?: number;
  readonly local?: true;
}

const order = new Intl.Collator("en", { numeric: true });

/** The air date as a calendar day, or undefined for a partial or impossible date. */
const calendarDay = (date: string | undefined) =>
  date && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date ? date : undefined;

/**
 * One row for each episode, in season and episode order. A file with several episodes is in the row of each one.
 * A file whose episode the series does not list gets its own row, so no file of the series is left out.
 * `unlisted` names the episodes that the provider no longer lists. Like local ones, they are never missing.
 */
export function episodesWithFiles<E extends EpisodeFacts, F extends { readonly episodeKey: string }>(
  episodes: readonly E[], files: readonly F[], today: string, unlisted: ReadonlySet<string> = new Set(),
) {
  const listed = new Set(episodes.map(episode => episode.episodeKey));
  const held = new Map<string, F[]>();
  let unreadable = false;
  for (const file of files) {
    const keys = listed.has(file.episodeKey) ? [file.episodeKey] : episodeKeysOf(file.episodeKey.toUpperCase());
    unreadable ||= keys.length === 0;
    const known = keys.filter(key => listed.has(key));
    for (const key of known.length ? known : [file.episodeKey]) held.set(key, [...held.get(key) ?? [], file]);
  }
  const statusOf = (episode: E): EpisodeFileStatus => {
    if (held.has(episode.episodeKey)) return "available";
    const day = calendarDay(episode.airDate);
    if (day && day > today) return "upcoming";
    // A file whose episode is not readable can hold this one.
    return day && !episode.local && !unlisted.has(episode.episodeKey) && !unreadable ? "missing" : "none";
  };
  const rows = [
    ...episodes.map(episode => ({ ...episode, fileStatus: statusOf(episode), files: held.get(episode.episodeKey) ?? [], notListed: undefined })),
    ...[...held].filter(([key]) => !listed.has(key)).map(([episodeKey, own]) => (
      { episodeKey, title: episodeKey, airDate: undefined, runtimeMinutes: undefined, fileStatus: "available" as const, files: own, notListed: true as const })),
  ];
  return rows.sort((a, b) => order.compare(a.episodeKey, b.episodeKey));
}
