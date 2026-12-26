/**
 * Which saved episodes one file holds. A file name gives a season and one or
 * more consecutive episode numbers. Numbers decide when the saved metadata
 * lists them and the file's title does not name other episodes. A file in a
 * different order, for example a DVD order, is placed only with title
 * evidence from the same season. Everything else stays unresolved, so the
 * file remains playable and is never recorded as only part of what it holds.
 */
import { formatEpisodeKey, MAX_EPISODES_PER_FILE } from "@tantalar/contracts";

export interface FileEpisodes {
  readonly season: number;
  /** Consecutive episode numbers that the file name gives. */
  readonly episodes: readonly number[];
  /** Position of the whole episode marker in the file name without its extension. */
  readonly start: number;
  readonly end: number;
  /** Normalized text after the marker, where an episode title usually starts. */
  readonly tail: string;
}

export interface ProviderEpisode {
  readonly season: number;
  readonly episode: number;
  readonly title?: string;
  readonly runtimeMinutes?: number;
}

export type EpisodeResolution =
  | { readonly status: "resolved"; readonly basis: "number" | "title"; readonly episodeKey: string; readonly episodeKeys: readonly string[] }
  | { readonly status: "unresolved"; readonly reason: string; readonly missing?: boolean };

const MARKER = /\bS(\d{1,3})E(\d{1,4})(?!\d)/i;
const ANY_MARKER = /\bS\d{1,3}E\d{1,4}/i;
// One more episode after a marker: "E02", " - E02", "+E02", " & S01E02", "-02".
const NEXT = /^(?:(\s*[-+&]?\s*)(?:S(\d{1,3}))?E(\d{1,4})(?!\d)|-(\d{1,4})\b)/i;
// "2x01" names an episode only when the name has no S02E01. Two digits before the "x" exclude 1920x1080 and 720x576,
// a letter after the number excludes 2x1080p, 8x10bit and 4x400m, and "5.1x264" is a codec. The caller refuses it for a film: "10x10 (2018)" is a title.
const CROSS = /\b(\d{1,2})x(?!26[456](?!\d))(\d{2,3})(?![\da-uwyz])/i;
// One more episode after "2x01": "x02", "-02", "+02", " - 2x02".
const CROSS_NEXT = /^(?:(\s*[-+&]?\s*)(\d{1,2})x(?!26[456](?!\d))(\d{2,3})(?![\da-uwyz])|[-+&](\d{2,3})\b|x(?!26[456](?!\d))(\d{2,3})(?![\da-uwyz]))/i;

/** The first episode marker of a name with spaces for separators: S02E01, or else 2x01. */
export function episodeMarker(name: string): { index: number; length: number; season: string; episode: string; cross: boolean } | null {
  const usual = MARKER.exec(name);
  const match = usual ?? CROSS.exec(name);
  return match && { index: match.index, length: match[0].length, season: match[1]!, episode: match[2]!, cross: !usual };
}

export const normalizedTitle = (value: unknown) => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Generic provider names, such as "Pilot" or "Episode 7", are not evidence. */
const distinctive = (title: string): boolean => title.length >= 5
  && !/^(?:episode|chapter|part|pilot|untitled|tba|tbd|proper|repack|extended|remastered|bluray|webrip|webdl)\d*$/.test(title);

/** A provider title without a part suffix: "There's No Place Like Home (2)" gives "There's No Place Like Home". */
export function withoutPart(title: string): string {
  return title.replace(/(?:\s*\(\s*(?:part\s*)?(?:\d{1,2}|one|two|three|four|i{1,3}|iv)\s*\)|[\s,:–—-]+(?:part|pt\.?)\s*(?:\d{1,2}|one|two|three|four|i{1,3}|iv))\s*$/i, "").trim();
}

/**
 * The episodes that a file name gives. Supports S01E01, S01E01E02, S01E01-E02,
 * S01E01-02, S01E01 E02, S01E01+E02, S01E01&E02 and S01E01-S01E02, and the same
 * with 1x01, for example 1x01x02 and 1x01-1x02. A repeated
 * identical marker, as in "S01E01 - S01E01", is one episode. Null when
 * the name has no marker, or has episodes that this module cannot place
 * safely: several seasons, gaps, reversed numbers, a span over
 * MAX_EPISODES_PER_FILE or a second marker later in the name.
 */
export function parseFileEpisodes(fileName: string): FileEpisodes | null {
  // Replace separators one for one, so positions match the original name.
  const name = fileName.replace(/[._]/g, " ");
  const marker = episodeMarker(name);
  if (!marker) return null;
  const [following, another] = marker.cross ? [CROSS_NEXT, CROSS] : [NEXT, ANY_MARKER];
  const season = Number(marker.season);
  const numbers = [Number(marker.episode)];
  let end = marker.index + marker.length;
  let dashRange = false;
  for (let next = following.exec(name.slice(end)); next; next = following.exec(name.slice(end))) {
    if (next[2] !== undefined && Number(next[2]) !== season) return null;
    const number = Number(next[3] ?? next[4] ?? next[5]);
    end += next[0].length;
    // Some names repeat the full marker, e.g. "24 - S01E01 - S01E01". That is one episode.
    if (next[2] !== undefined && number === numbers.at(-1)) continue;
    numbers.push(number);
    dashRange = numbers.length === 2 && next[0].includes("-");
  }
  if (another.test(name.slice(end))) return null;
  let episodes = numbers;
  // "S01E01-E03" is a range. Listed numbers, such as "S01E01E02", must be consecutive.
  if (dashRange && numbers.length === 2 && numbers[1]! > numbers[0]!) {
    episodes = Array.from({ length: numbers[1]! - numbers[0]! + 1 }, (_, index) => numbers[0]! + index);
  }
  if (episodes[0]! < 1 || episodes.length > MAX_EPISODES_PER_FILE || episodes.some((value, index) => index > 0 && value !== episodes[index - 1]! + 1)) return null;
  return { season, episodes, start: marker.index, end, tail: normalizedTitle(name.slice(end)) };
}

/**
 * The saved episodes that the file holds.
 * 1. Every number exists and the title names none of the other episodes: the numbers.
 * 2. Some numbers do not exist, as when an order splits one long episode in two:
 *    combine a pair only when its title and measured runtime confirm one long finale.
 * 3. A single-episode file whose title names exactly one other episode of the
 *    same season, while its own number has a different distinctive title: that episode.
 * Any other case is unresolved. `showTitle` allows file names that repeat the show before the episode title.
 */
export function resolveFileEpisodes(file: FileEpisodes, saved: readonly ProviderEpisode[], showTitle = "", durationMs?: number): EpisodeResolution {
  const season = saved.filter(episode => episode.season === file.season);
  const titles = new Map(season.map(episode => [episode.episode, episode.title ?? ""]));
  const show = normalizedTitle(showTitle);
  const bases = season.map(episode => normalizedTitle(withoutPart(episode.title ?? "")));
  // A title is evidence only when no other title of the season extends it. "Louis T. Steinhil (1)"
  // is a prefix of a file named for "Louis T. Steinhil: The Conclusion (2)", and says nothing.
  const named = (title: string) => {
    const full = normalizedTitle(title), base = normalizedTitle(withoutPart(title));
    const starts = (text: string) => distinctive(text) && !bases.some(other => other.length > text.length && other.startsWith(text))
      && (file.tail.startsWith(text) || (!!show && file.tail.startsWith(show + text)));
    return starts(full) || starts(base);
  };
  const titled = season.filter(episode => named(episode.title ?? "")).map(episode => episode.episode).sort((a, b) => a - b);
  const numbers = file.episodes;
  const present = numbers.filter(number => titles.has(number));
  const label = formatEpisodeKey(file.season, numbers[0]!, numbers.at(-1)!);
  const resolved = (episodes: readonly number[], basis: "number" | "title"): EpisodeResolution => ({
    status: "resolved", basis,
    episodeKey: formatEpisodeKey(file.season, episodes[0]!, episodes.at(-1)!),
    episodeKeys: episodes.map(episode => formatEpisodeKey(file.season, episode)),
  });
  const inTitle = numbers.filter(number => titled.includes(number));

  if (present.length === numbers.length) {
    if (titled.length === 0 || inTitle.length === numbers.length) return resolved(numbers, "number");
    if (numbers.length === 1 && inTitle.length === 0 && titled.length === 1) {
      const own = normalizedTitle(withoutPart(titles.get(numbers[0]!) ?? ""));
      if (distinctive(own)) return resolved(titled, "title");
    }
    return { status: "unresolved", reason: `The title in the file name does not match episode ${label} in the saved metadata.` };
  }
  // Missing metadata alone never proves that two broadcast slots were combined.
  // A stale list for an ongoing show could end at an ordinary first part.
  if (numbers.length === 2 && present.length === 1 && inTitle[0] === numbers[0]
    && !season.some(ep => ep.episode > numbers[0]!) && durationMs) {
    const finale = season.find(ep => ep.episode === numbers[0])?.runtimeMinutes;
    const earlier = season.flatMap(ep => ep.episode < numbers[0]! && ep.runtimeMinutes ? [ep.runtimeMinutes] : []).sort((a, b) => a - b);
    const typical = earlier[Math.floor(earlier.length / 2)];
    if (earlier.length >= 2 && typical && finale && finale >= typical * 1.5 && Math.abs(durationMs / 60_000 - finale) <= 3) {
      return resolved(present, "title");
    }
  }
  if (numbers.length === 1 && present.length === 0 && titled.length === 1) return resolved(titled, "title");
  return { status: "unresolved", missing: true, reason: `The saved metadata has no episode ${label}${titled.length > 1 ? ", and the file title names several episodes" : ""}.` };
}
