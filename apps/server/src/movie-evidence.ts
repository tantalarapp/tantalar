import { basename, dirname, extname, isAbsolute, relative, sep } from "node:path";
import { sql, type Kysely } from "kysely";
import type { Db } from "@tantalar/db";

/**
 * Evidence about one movie file that comes from its own name and folder.
 * Nothing here contacts a provider.
 */

const normalized = (value: unknown) => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/&/g, " and ").replace(/[^\p{L}\p{N}]/gu, "");
/** One key for the spellings of a title, also without a leading article. Empty without a letter or digit. */
export const withoutArticle = (value: unknown) => normalized(String(value ?? "").replace(/^\s*(?:the|a|an)\s+/i, ""));

/** Two names of one title, e.g. "Deadpool and Wolverine" and "Deadpool & Wolverine". */
export const sameTitle = (a: unknown, b: unknown) => normalized(a) !== "" && normalized(a) === normalized(b);
/** The same, also when one name lacks a leading article, e.g. "School of Rock". */
export const sameTitleOrArticle = (a: unknown, b: unknown) => withoutArticle(a) !== "" && withoutArticle(a) === withoutArticle(b);

export interface ProviderIds { tmdb?: string; imdb?: string }

/** Plex, Jellyfin and Radarr tags, e.g. "{tmdb-603}", "[tmdbid-603]", "{imdb-tt0133093}" and "[imdbid=tt0133093]". */
const ID_TAG = /[{[](tmdb|imdb)(?:id)?[-=]([^}\]\s]+)[}\]]/gi;

/** Provider IDs that the names state. Null when a tag is malformed or two tags disagree. */
export function providerIds(...names: string[]): ProviderIds | null {
  const ids: ProviderIds = {};
  for (const name of names) {
    for (const [, provider, raw] of name.matchAll(ID_TAG)) {
      const key = provider!.toLowerCase() as keyof ProviderIds;
      const value = key === "tmdb" ? (/^\d+$/.test(raw!) ? raw! : null) : (/^tt\d+$/i.test(raw!) ? raw!.toLowerCase() : null);
      if (value === null) return null;
      if (ids[key] !== undefined && ids[key] !== value) return null;
      ids[key] = value;
    }
  }
  return ids;
}

/** Removes provider ID and edition tags from a title, e.g. "Heat {tmdb-949}" becomes "Heat". */
export const withoutTags = (title: string) => title.replace(ID_TAG, " ").replace(/\{edition-[^}]*\}/gi, " ").replace(/\s+/g, " ").trim();

const yearMatch = (name: string) => /\(((?:19|20)\d{2})\)/.exec(name)
  ?? [...name.matchAll(/\b((?:19|20)\d{2})\b/g)].filter(match => match.index > 0).at(-1);

/**
 * Edition words after the year, e.g. "Alien (1979) Director's Cut", or a "{edition-…}" tag.
 * A title such as "Uncut Gems (2019)" keeps its words, because only the tail counts.
 * The runtime of another cut is not evidence against the provider's runtime.
 */
const EDITION = /\b(?:extended|director'?s[\s-]*cut|unrated|uncut|redux|final[\s-]*cut|ultimate[\s-]*(?:cut|edition)|special[\s-]*edition)\b/i;
export function editionTail(path: string): boolean {
  const name = basename(path, extname(path)).replace(/[._]+/g, " ");
  if (/\{edition-[^}]+\}/i.test(name)) return true;
  const year = yearMatch(name);
  return year !== undefined && EDITION.test(name.slice(year.index + year[0].length));
}

/** Folders that hold extras of a film. */
const EXTRA_FOLDERS = new Set(["extras", "trailers", "featurettes", "behindthescenes", "deletedscenes", "bonus", "bonusfeatures", "specialfeatures"]);
/** Plex and Jellyfin use these too, but they are also normal folder names. They count only for the files directly inside them. */
const LOOSE_EXTRA_FOLDERS = new Set(["interviews", "scenes", "shorts", "clips", "other"]);
const EXTRA_WORDS = /(?<![\p{L}\p{N}])(?:trailers?|teasers?|featurettes?|behind[\s-]?the[\s-]?scenes|deleted[\s-]?scenes?)\d*(?!\p{L})/iu;
const RELEASE_WORDS = /\b(?:\d{3,4}p|blu-?ray|web[ -]?dl|webrip|hdtv|dvdrip|remux|hevc|[xh] ?26[45])\b/i;
/** The end of a name before its release group, e.g. "x264" in "x264-short" and "DDP5 1" in "DDP5 1-other". */
const RELEASE_TAG_END = /\b(?:\d{3,4}p|blu-?ray|b[dr]rip|web(?:[ -]?dl|rip)?|hdtv|dvd(?:rip)?|remux|hevc|avc|av1|xvid|divx|[xh] ?26[45]|\d+bit|hdr(?:10)?\+?|dv|aac|e?ac-?3|ddp?|dts(?:-?hd)?|truehd|atmos|flac|opus|mp3|(?:aac|ddp?|dts|truehd|flac)?\d \d|proper|repack)$/i;

/**
 * A trailer or other extra of a film, e.g. "Alien (1979)-trailer.mkv" or a file in "Alien (1979)/Extras".
 * Only the text after the title counts, so "Trailer Park Boys (2006)" and "The Big Short (2015)" are films.
 * With the library root, folders above it never count.
 */
export function movieExtra(path: string, root?: string): boolean {
  const name = basename(path, extname(path)).replace(/[._]+/g, " ");
  // The title ends at the year, the first release word or the first tag.
  const year = yearMatch(name);
  const ends = [year ? year.index + year[0].length : -1, name.search(RELEASE_WORDS), name.search(/[{[](?:(?:tmdb|imdb)(?:id)?[-=]|edition-)/i)].filter(end => end > 0);
  if (ends.length) {
    const tail = name.slice(Math.min(...ends));
    if (EXTRA_WORDS.test(tail)) return true;
    // The Plex and Jellyfin suffixes are lower case. After a release tag, the same word is the name of a release group.
    const suffix = /-(deleted|scene|short|interview|other|clip|extras?)\d*$/i.exec(tail);
    if (suffix && !RELEASE_TAG_END.test(tail.slice(0, suffix.index)) && (suffix[1] === suffix[1]!.toLowerCase() || !RELEASE_WORDS.test(tail))) return true;
  }
  const inside = root === undefined ? path : relative(root, path);
  const folders = (inside.startsWith("..") || isAbsolute(inside) ? path : inside).split(sep).slice(0, -1);
  const at = folders.findIndex((folder, index) => index > 0 && (EXTRA_FOLDERS.has(normalized(folder))
    || (index === folders.length - 1 && LOOSE_EXTRA_FOLDERS.has(normalized(folder)))));
  if (at < 0) return false;
  // Only the folder of a film has extras. "Pixar Shorts (2007)/Shorts/Piper (2016).mkv" states another film.
  const film = fileTitle(`${folders[at - 1]!}.mkv`), own = fileTitle(path);
  if (sameTitleOrArticle(film.title, own.title)) return true;
  return own.year === undefined && (film.year !== undefined || Object.keys(providerIds(folders[at - 1]!) ?? {}).length > 0);
}

const EXTRA_WORD = /^(?:trailers?|teasers?|featurettes?|behindthescenes|deletedscenes?)\d*$/;
const EXTRA_SUFFIX = /(?:^|\S)-(?:trailer|teaser|featurette|behindthescenes|deletedscene)s?\d*$/i;
const WORD_BESIDE_EXTRA = /^(?:season|series|part|volume|vol|official|final|new|full|hd|s?\d+)$/;

/**
 * Whether a file in the folder of a show is an extra, by the names of Plex and Jellyfin. `folders` are the folders
 * between the show and the file, and `name` is the file name without the show. "folder" is certain. "name" is weaker,
 * because an episode can have the title "Trailer". A name with other words, such as "Trailer Trash", is no extra,
 * but the suffix "-trailer" of Plex and Jellyfin can follow any words.
 */
export function showExtra(folders: readonly string[], name: string): "folder" | "name" | null {
  if (folders.some(folder => EXTRA_FOLDERS.has(normalized(folder)))) return "folder";
  const words = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/behind the scenes/g, "behindthescenes").replace(/deleted scene/g, "deletedscene").trim().split(" ");
  return EXTRA_SUFFIX.test(name) || words.some(word => EXTRA_WORD.test(word)) && words.every(word => EXTRA_WORD.test(word) || WORD_BESIDE_EXTRA.test(word)) ? "name" : null;
}

/** An extra in the folder of this film file, or in an extras folder below it. */
export function extraBeside(extra: string, film: string, root: string): boolean {
  const [first, ...below] = relative(dirname(film), extra).split(sep);
  return movieExtra(extra, root) && first !== ".." && (below.length === 0
    || EXTRA_FOLDERS.has(normalized(first)) || LOOSE_EXTRA_FOLDERS.has(normalized(first)));
}

/** The title and year that a movie file name states, as the scanner reads them. */
function fileTitle(path: string): { title: string; year?: number } {
  const name = basename(path, extname(path)).replace(/[._]+/g, " ");
  const year = yearMatch(name);
  const end = year?.index ?? name.search(/\b(?:bluray|web[ -]?dl|webrip|hdtv|dvdrip|remux|\d{3,4}p)\b/i);
  const title = withoutTags((end >= 0 ? name.slice(0, end) : name).replace(/[\s([\]-]+$/, "").trim());
  return { title, ...(year ? { year: Number(year[1]) } : {}) };
}

/**
 * A matched movie file in the same folder with the same title and a compatible
 * year, e.g. "RV (2006) Bluray-1080p.mp4" beside "Rv.mp4". The second file is
 * another copy of an installed movie. A scan never gives it that file's place.
 * `fileIds` are the rows of the file itself. `ignore` leaves out files that are no copy, such as trailers.
 */
export async function matchedCopy(db: Kysely<Db>, libraryId: string, fileIds: readonly string[], path: string, ignore?: (path: string) => boolean): Promise<{ path: string; itemKey: string } | null> {
  const folder = dirname(path);
  // An explicit ID can identify a different namesake. The destination version still refuses an overwrite.
  const ids = providerIds(basename(path));
  if (ids?.imdb || ids?.tmdb) return null;
  const own = fileTitle(path);
  if (!own.title) return null;
  const rows = await db.selectFrom("media_catalog").select(["path", "itemKey"])
    .where("libraryId", "=", libraryId).where("fileId", "not in", fileIds).where("itemKey", "not like", "existing:%")
    // A lexical range on paths depends on database collation. Compare the literal prefix instead.
    .where(sql<string>`substr(path, 1, ${Array.from(folder + sep).length})`, "=", folder + sep)
    .where(sql<string>`substr(path, ${Array.from(folder + sep).length + 1})`, "not like", `%${sep}%`).execute();
  for (const row of rows) {
    if (dirname(row.path) !== folder || row.itemKey.includes(":") || ignore?.(row.path)) continue;
    const other = fileTitle(row.path);
    if (!sameTitleOrArticle(other.title, own.title)) continue;
    if (own.year !== undefined && other.year !== undefined && own.year !== other.year) continue;
    return { path: row.path, itemKey: row.itemKey };
  }
  return null;
}
