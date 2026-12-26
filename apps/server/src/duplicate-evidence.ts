/**
 * Suspected duplicate files: pure rules over catalog rows. No queries, no file system.
 *
 * Three signals, each inside one library and one version:
 * - item: one managed item, e.g. two files of "movie-x" or of "series-y:S01E01".
 * - content: one imported source hash. Unidentified files have a path identity, not a hash.
 * - name: one file name identity in one folder. A movie needs the same title, year and
 *   edition. An episode needs the same show, year, season and exact episode numbers.
 *   This signal also covers unmatched files, e.g. a PROPER beside the imported copy,
 *   and an unmatched file without a year beside its matched copy in a title folder.
 *
 * duplicateReason compares two rows. duplicateGroups groups many rows in linear time
 * with the same keys, so File issues and the catalog page give one opaque group ID.
 */
import { createHash } from "node:crypto";
import { basename, dirname, extname } from "node:path";
import { SEASON_FOLDER } from "./catalog-identification.js";
import { parseFileEpisodes } from "./episode-resolution.js";
import { movieExtra, providerIds, withoutTags } from "./movie-evidence.js";

export type DuplicateReason = "item" | "content" | "name";
export interface DuplicateRow { libraryId: string; fileId: string; path: string; itemKey: string; versionId: string; method: string; sourceHash: string }

const UNMATCHED = "existing:";
/** Edition words after the year. Different editions are never duplicates. */
const EDITION = /\b(?:extended|director'?s[\s-]*cut|unrated|uncut|redux|final[\s-]*cut|ultimate[\s-]*(?:cut|edition)|special[\s-]*edition|theatrical|remastered|imax|criterion|anniversary)\b/gi;
const plain = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/&/g, " and ").replace(/^\s*(?:the|a|an)\s+/, "").replace(/[^\p{L}\p{N}]/gu, "");

const YEAR = /\(((?:19|20)\d{2})\)/;
/** The year that a name states: "(2015)", or the last bare year after the start of the name. */
const statedYear = (name: string) => YEAR.exec(name) ?? [...name.matchAll(/\b((?:19|20)\d{2})\b/g)].filter(match => match.index > 0).at(-1);
const withoutYears = (value: string) => value.replace(/\(?\b(?:19|20)\d{2}\b\)?/g, " ");
const fileName = (path: string) => basename(path, extname(path)).replace(/[._]+/g, " ");

interface MovieParts { title: string; year?: string; editions: string[]; ids: string }
/** Title, year, edition and stated provider IDs of a movie file name. Undefined without a title. */
function movieParts(path: string): MovieParts | undefined {
  const raw = fileName(path);
  const name = withoutTags(raw);
  const ids = providerIds(raw);
  if (ids === null) return undefined;
  const year = statedYear(name);
  // "Blade Runner 2049 (2017)/Blade Runner 2049.mkv": the folder shows that the number belongs to the title.
  const folder = basename(dirname(path)).replace(/[._]+/g, " "), folderYear = YEAR.exec(folder);
  const named = year && folderYear && !YEAR.test(name) ? plain(name.slice(0, year.index + year[0].length)) : undefined;
  const numbered = named !== undefined && named === plain(folder.slice(0, folderYear!.index));
  const release = name.search(/\b(?:bluray|web[ -]?dl|webrip|hdtv|dvdrip|remux|\d{3,4}p)\b/i);
  const end = numbered ? year!.index + year![0].length : year?.index ?? release;
  const title = plain(end >= 0 ? name.slice(0, end) : name);
  if (!title) return undefined;
  const tail = end >= 0 ? name.slice(end) : "";
  if (/\b(?:cd|dis[ck]|part|pt)[ -]*\d+\b/i.test(tail)) return undefined;
  const editions = [...tail.matchAll(EDITION)].map(match => plain(match[0])).sort();
  const tag = /\{edition-([^}]+)\}/i.exec(raw);
  if (tag) editions.push(`tag:${plain(tag[1]!)}`);
  return { title, ...(year ? { year: numbered ? folderYear![1]! : year[1]! } : {}), editions, ids: JSON.stringify([ids.tmdb ?? "", ids.imdb ?? ""]) };
}

/** The episode name identity: show folder, show name and year, season and the exact episode list. */
function episodeName(path: string): string | undefined {
  const name = basename(path, extname(path));
  const parsed = parseFileEpisodes(name);
  if (!parsed) return undefined;
  let show = dirname(path);
  if (SEASON_FOLDER.test(basename(show))) show = dirname(show);
  const prefix = name.slice(0, parsed.start).replace(/[._]+/g, " ");
  const folder = basename(show).replace(/[._]+/g, " ");
  const ids = providerIds(name, folder);
  if (!ids) return undefined;
  const title = plain(withoutYears(withoutTags(prefix))) || plain(withoutYears(withoutTags(folder)));
  if (!title) return undefined;
  // "Show (2015) - S06E01" never pairs with "Show - S06E01" in "Show (2005)": the years conflict.
  const year = statedYear(withoutTags(prefix))?.[1] ?? statedYear(withoutTags(folder))?.[1] ?? "";
  return JSON.stringify(["episode", show, title, year, ids.tmdb, ids.imdb, parsed.season, parsed.episodes]);
}

const isEpisode = (row: DuplicateRow) => !row.itemKey.startsWith(UNMATCHED)
  ? row.itemKey.includes(":")
  // Even an unsupported or invalid marker must not fall through to a movie title and year.
  : SEASON_FOLDER.test(basename(dirname(row.path)))
    || /\b(?:s\d+e\d+|\d{1,3}x\d+|(?:19|20)\d{2}[ -]\d{2}[ -]\d{2}\b)/i.test(fileName(row.path));

/** The duplicate keys of one row. Two rows that share a key are suspected duplicates. */
export function duplicateKeys(row: DuplicateRow): Array<{ reason: DuplicateReason; key: string }> {
  const keys: Array<{ reason: DuplicateReason; key: string }> = [];
  const scope = [row.libraryId, row.versionId];
  // A trailer is no copy of its film, also when it has the film's match.
  const extra = !isEpisode(row) && movieExtra(row.path);
  if (!extra && !row.itemKey.startsWith(UNMATCHED)) keys.push({ reason: "item", key: JSON.stringify(["item", ...scope, row.itemKey]) });
  if (row.method !== "existing" && row.sourceHash) keys.push({ reason: "content", key: JSON.stringify(["content", ...scope, row.sourceHash]) });
  // A matched file keeps the kind of its item. An unmatched file is an episode when its name has a marker.
  if (isEpisode(row)) {
    const name = episodeName(row.path);
    if (name) keys.push({ reason: "name", key: JSON.stringify(["name", ...scope, name]) });
  } else if (!extra) {
    const movie = movieParts(row.path);
    if (movie?.year) keys.push({ reason: "name", key: JSON.stringify(["name", ...scope, dirname(row.path), movie.title, movie.year, movie.editions, movie.ids]) });
  }
  return keys;
}

/**
 * A movie file without a year beside a matched copy that states one, e.g. "Rv/Rv.mp4"
 * beside "Rv/RV (2006) Bluray-1080p.mp4". The key holds the folder and the title.
 * Both need a title folder of the same name, no edition and no provider ID.
 * Undefined for any other row.
 */
function yearlessKey(row: DuplicateRow): { key: string; year?: string } | undefined {
  if (isEpisode(row) || movieExtra(row.path)) return undefined;
  const movie = movieParts(row.path);
  if (!movie || movie.editions.length || movie.ids !== '["",""]') return undefined;
  const unmatched = row.itemKey.startsWith(UNMATCHED);
  // Only an unmatched file can lack the year. Only a matched file can give it.
  if (unmatched === (movie.year !== undefined)) return undefined;
  const folder = basename(dirname(row.path)).replace(/[._]+/g, " ");
  if (plain(withoutYears(folder)) !== movie.title) return undefined;
  const folderYear = statedYear(folder)?.[1];
  if (folderYear && movie.year && folderYear !== movie.year) return undefined;
  return { key: JSON.stringify([row.libraryId, row.versionId, dirname(row.path), movie.title]), ...(movie.year ? { year: movie.year } : {}) };
}

/**
 * Why two catalog rows are suspected duplicates, or undefined. Never a match on itself.
 * A name match between two matched files needs the same item, so it reports "item".
 * duplicateGroups also checks the whole folder for a yearless name: the folder must state one year only.
 */
export function duplicateReason(a: DuplicateRow, b: DuplicateRow): DuplicateReason | undefined {
  if (a.fileId === b.fileId) return undefined;
  const other = new Set(duplicateKeys(b).map(entry => entry.key));
  const shared = duplicateKeys(a).filter(entry => other.has(entry.key)).map(entry => entry.reason);
  for (const reason of ["item", "content"] as const) if (shared.includes(reason)) return reason;
  const unmatched = a.itemKey.startsWith(UNMATCHED) || b.itemKey.startsWith(UNMATCHED);
  // Two matched files with different items stay separate identities.
  if (shared.includes("name")) return unmatched ? "name" : undefined;
  const [x, y] = [yearlessKey(a), yearlessKey(b)];
  return x && y && x.key === y.key && (x.year === undefined) !== (y.year === undefined) ? "name" : undefined;
}

/**
 * The opaque group ID of each row that has a suspected duplicate. Linear in the row count.
 * A file in two groups joins them. A name key that two matched items share links
 * only its unmatched files, so different items never join through a name.
 */
export function duplicateGroups(rows: readonly DuplicateRow[]): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (fileId: string): string => {
    let top = fileId;
    while (parent.has(top)) top = parent.get(top)!;
    for (let node = fileId; node !== top;) { const up = parent.get(node)!; parent.set(node, top); node = up; }
    return top;
  };
  const union = (a: string, b: string) => { const [x, y] = [find(a), find(b)]; if (x !== y) parent.set(x, y); };
  const buckets = new Map<string, DuplicateRow[]>();
  for (const row of rows) {
    for (const { key } of duplicateKeys(row)) {
      const bucket = buckets.get(key);
      if (bucket) bucket.push(row); else buckets.set(key, [row]);
    }
  }
  const grouped = new Set<string>();
  for (const [key, members] of buckets) {
    let linked = members;
    if (key.startsWith('["name"')) {
      const items = new Set(members.filter(row => !row.itemKey.startsWith(UNMATCHED)).map(row => row.itemKey));
      if (items.size > 1) linked = members.filter(row => row.itemKey.startsWith(UNMATCHED));
    }
    const ids = [...new Set(linked.map(row => row.fileId))];
    if (ids.length < 2) continue;
    for (const fileId of ids) { grouped.add(fileId); union(ids[0]!, fileId); }
  }
  // Yearless names: the folder states one year only, and one matched item gives it.
  const folderYears = new Map<string, Set<string>>(), yearless = new Map<string, Array<{ row: DuplicateRow; year?: string }>>();
  for (const row of rows) {
    const folder = JSON.stringify([row.libraryId, dirname(row.path)]);
    const years = folderYears.get(folder) ?? new Set<string>();
    folderYears.set(folder, years);
    const year = statedYear(fileName(row.path))?.[1] ?? YEAR.exec(basename(dirname(row.path)))?.[1];
    if (year) years.add(year);
    const entry = yearlessKey(row);
    if (!entry) continue;
    const bucket = yearless.get(entry.key);
    if (bucket) bucket.push({ row, ...entry }); else yearless.set(entry.key, [{ row, ...entry }]);
  }
  for (const bucket of yearless.values()) {
    const { row: first } = bucket[0]!;
    const years = folderYears.get(JSON.stringify([first.libraryId, dirname(first.path)]))!;
    const items = new Set(bucket.filter(entry => entry.year).map(entry => entry.row.itemKey));
    if (years.size !== 1 || items.size !== 1 || bucket.every(entry => entry.year)) continue;
    for (const { row } of bucket) { grouped.add(row.fileId); union(first.fileId, row.fileId); }
  }
  const members = new Map<string, string[]>();
  for (const fileId of grouped) {
    const top = find(fileId), group = members.get(top);
    if (group) group.push(fileId); else members.set(top, [fileId]);
  }
  const result = new Map<string, string>();
  for (const group of members.values()) {
    const id = createHash("sha256").update(group.sort().join("\0")).digest("hex").slice(0, 16);
    for (const fileId of group) result.set(fileId, id);
  }
  return result;
}
