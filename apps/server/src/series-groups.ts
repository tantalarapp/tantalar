/**
 * One Media "series" row per show. The serving provider lists one entry per
 * episode file, so the Series page repeated a show once per file. Group after
 * authorization and enrichment, before paging, so totals, search, filters and
 * sorting count shows.
 *
 * Managed episodes share `series-<id>:SxxEyy`. Imported files have opaque
 * `existing:<hash>` keys, so they group by library, show folder and the title
 * in the file name. A title alone never joins two folders or two libraries.
 */
import { relative, sep } from "node:path";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { seriesOfItemKey, type FileVideoCodecName } from "@tantalar/contracts";
import { remuxField } from "./file-sources.js";
import { videoCodecsOf } from "./media-probe.js";
import { catalogIdentity, SEASON_FOLDER } from "./catalog-identification.js";
import { showExtra } from "./movie-evidence.js";
import { parseFileEpisodes } from "./episode-resolution.js";

const TRAILER_FOLDER_RE = /^trailers?$/i;
const TRAILER_STEM_RE = /(?:^|\S)-(?:trailer|teaser)s?\d*$|\b(?:trailer|teaser)s?\b/i;

/**
 * True when an unmatched file inside a show folder is a trailer or teaser
 * (either inside a `Trailers/` subfolder or named with a trailer/teaser extra
 * pattern recognised by `showExtra`). Episodes titled e.g. "The Trailer" or
 * "Trailer Trash" return false because `showExtra` rejects them.
 */
export function isShowTrailerPath(relativePath: string): boolean {
  const parts = relativePath.split("/").filter(Boolean);
  if (parts.length < 2) return false;
  const file = parts.pop() ?? "";
  const stem = file.replace(/\.[^.]+$/, "");
  if (parts.length >= 2 && parts.slice(1).some((folder) => TRAILER_FOLDER_RE.test(folder))) return true;
  const plain = (text: string) => text.replace(/[._]+/g, " ").toLowerCase();
  const plainStem = plain(stem);
  const marker = parseFileEpisodes(stem);
  if (marker && marker.season > 0) {
    const tail = stem.slice(marker.end);
    return showExtra([], tail) === "name" && TRAILER_STEM_RE.test(tail);
  }
  const shows = parts
    .filter((folder) => !SEASON_FOLDER.test(folder))
    .map((folder) => plain(catalogIdentity(folder, "", "series").title || folder));
  const show = shows.findLast((name) => name.length > 0 && plainStem.startsWith(name)) ?? "";
  const tail = plainStem.slice(show.length);
  return showExtra([], tail) === "name" && TRAILER_STEM_RE.test(tail);
}

export interface SeriesFile {
  readonly libraryId: string;
  /** Path below the library root, with "/" separators. */
  readonly relativePath: string;
}

function seriesFile(row: { libraryId: string; rootPath: string; path: string }): SeriesFile | null {
  const path = relative(row.rootPath, row.path);
  return !path || path === ".." || path.startsWith(".." + sep) ? null : { libraryId: row.libraryId, relativePath: path.split(sep).join("/") };
}

/** Catalog locations of the given files. A path outside its library root is left out. */
export async function catalogSeriesFiles(db: Kysely<Db>, fileIds: readonly string[]): Promise<Map<string, SeriesFile>> {
  if (fileIds.length === 0) return new Map();
  const wanted = new Set(fileIds);
  const query = db.selectFrom("media_catalog").innerJoin("libraries", "libraries.id", "media_catalog.libraryId")
    .select(["media_catalog.fileId", "media_catalog.libraryId", "media_catalog.path", "libraries.rootPath"]);
  const rows = await (fileIds.length <= 500 ? query.where("media_catalog.fileId", "in", [...fileIds]) : query).execute();
  const files = new Map<string, SeriesFile>();
  for (const row of rows) {
    const file = wanted.has(row.fileId) ? seriesFile(row) : null;
    if (file) files.set(row.fileId, file);
  }
  return files;
}

type Item = Record<string, unknown> & { fileId: string; itemKey: string; kind: string };

export interface SeriesMember<T extends Item = Item> {
  readonly item: T;
  readonly season?: number;
  readonly episode?: number;
  /** Last episode of a managed file that holds several, e.g. 2 for S06E01-E02. */
  readonly episodeEnd?: number;
  /** File name without its extension, for imported files only. */
  readonly fileName?: string;
  /** True for unmatched trailers/teasers inside a show folder so they do not count as episodes or start on Play. */
  readonly isTrailer?: boolean;
}

export interface SeriesGroup<T extends Item = Item> {
  readonly key: string;
  readonly members: Array<SeriesMember<T>>;
}

const numericCollator = new Intl.Collator(undefined, { numeric: true });
const MANAGED = /^(series-[^:]*):S(\d{1,3})E(\d{1,4})(?:-E(\d{1,4}))?$/i;
/** "Mike & Molly" and "Mike and Molly" are one name. Strip a release year only when the title has other words. Keep shows such as 1923. */
function words(value: string) {
  const parts = value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (parts.length > 1 && /^(?:19|20)\d{2}$/.test(parts.at(-1)!)) parts.pop();
  return parts.filter((part, i) => part !== "and" || i === 0 || i === parts.length - 1).join("");
}

/**
 * Files and titles in the catalog, for each kind of library. A title is a film
 * or a show, as on the Media pages. Matched files count by their key. Only
 * imported files, and the matched files beside them, need their paths.
 */
export async function catalogTitleCounts(db: Kysely<Db>) {
  const catalog = () => db.selectFrom("media_catalog as media").innerJoin("libraries as library", "library.id", "media.libraryId");
  const [keys, imported] = await Promise.all([
    catalog().select(eb => ["library.kind as libraryKind", "media.itemKey", eb.fn.countAll<number>().as("files")])
      .groupBy(["library.kind", "media.itemKey"]).execute(),
    catalog().select(["library.kind as libraryKind", "library.rootPath", "media.libraryId", "media.fileId", "media.itemKey", "media.path"])
      .where("media.itemKey", "not like", "series-%").where("media.itemKey", "not like", "movie-%").execute(),
  ]);
  let files = 0;
  const titles = { movie: new Set<string>(), series: new Set<string>(), mixed: new Set<string>() };
  for (const row of keys) {
    files += Number(row.files);
    if (row.itemKey.startsWith("series-")) titles[row.libraryKind].add(seriesOfItemKey(row.itemKey));
    else if (row.itemKey.startsWith("movie-")) titles[row.libraryKind].add(row.itemKey);
  }
  const locations = new Map<string, SeriesFile>();
  const top = (file: SeriesFile) => `${file.libraryId}\0${file.relativePath.includes("/") ? file.relativePath.split("/")[0] : ""}`;
  const episodes: Array<Item & { libraryKind: keyof typeof titles }> = [];
  const folders = new Set<string>();
  for (const row of imported) {
    const { kind } = catalogIdentity(row.path, row.itemKey, row.libraryKind);
    if (kind === "movie") { titles[row.libraryKind].add(row.itemKey); continue; }
    episodes.push({ fileId: row.fileId, itemKey: row.itemKey, kind, libraryKind: row.libraryKind });
    const file = seriesFile(row);
    if (file) { locations.set(row.fileId, file); folders.add(top(file)); }
  }
  if (episodes.length > 0) {
    // An imported episode in the folder of a matched show belongs to that show.
    const libraryIds = [...new Set([...locations.values()].map(file => file.libraryId))];
    const matched = libraryIds.length === 0 ? [] : await catalog()
      .select(["library.kind as libraryKind", "library.rootPath", "media.libraryId", "media.fileId", "media.itemKey", "media.path"])
      .where("media.libraryId", "in", libraryIds).where("media.itemKey", "like", "series-%").execute();
    for (const row of matched) {
      const file = seriesFile(row);
      if (!file || !folders.has(top(file))) continue;
      locations.set(row.fileId, file);
      episodes.push({ fileId: row.fileId, itemKey: row.itemKey, kind: "series", libraryKind: row.libraryKind });
    }
    for (const kind of ["movie", "series", "mixed"] as const) {
      for (const group of groupSeries(episodes.filter(item => item.libraryKind === kind), locations)) {
        // The matched shows are counted by their keys.
        if (!group.members.some(member => member.item.itemKey.startsWith("series-"))) titles[kind].add(group.key);
      }
    }
  }
  const [movies, series, mixed] = [titles.movie.size, titles.series.size, titles.mixed.size];
  return { files, items: movies + series + mixed, movies, series, mixed };
}

/** Seasons in order, then specials (season 0), then files without a number. */
export function compareMembers(a: SeriesMember, b: SeriesMember): number {
  const rank = (member: SeriesMember) => member.season === undefined ? 2 : member.season === 0 ? 1 : 0;
  return rank(a) - rank(b)
    || (a.season ?? 0) - (b.season ?? 0)
    || (a.episode ?? Number.MAX_SAFE_INTEGER) - (b.episode ?? Number.MAX_SAFE_INTEGER)
    || numericCollator.compare(String(a.fileName ?? a.item.title ?? ""), String(b.fileName ?? b.item.title ?? ""))
    || a.item.fileId.localeCompare(b.item.fileId);
}

/**
 * Group visible series entries. `files` maps a fileId to its catalog location.
 * An imported file without a location or a title stays alone.
 */
export function groupSeries<T extends Item>(items: readonly T[], files: ReadonlyMap<string, SeriesFile>): Array<SeriesGroup<T>> {
  const groups = new Map<string, SeriesGroup<T>>();
  const add = (key: string, member: SeriesMember<T>) => {
    let group = groups.get(key);
    if (!group) groups.set(key, group = { key, members: [] });
    group.members.push(member);
  };
  const place = (item: T) => {
    const file = files.get(item.fileId);
    if (!file) return null;
    const isTrailer = !MANAGED.test(item.itemKey) && isShowTrailerPath(file.relativePath);
    const parts = file.relativePath.split("/").filter(Boolean);
    const name = parts.pop() ?? "";
    while (parts.length > 1 && (SEASON_FOLDER.test(parts.at(-1)!) || TRAILER_FOLDER_RE.test(parts.at(-1)!))) parts.pop();
    while (parts.length > 0 && SEASON_FOLDER.test(parts.at(-1)!)) parts.pop();
    const identity = catalogIdentity(name, "", "series");
    const marker = !isTrailer ? /^S(\d+)E(\d+)$/.exec(identity.episodeKey ?? "") : null;
    // A season folder can contain bare episode keys and a show folder can
    // contain extras. Explicit show titles still separate files in flat folders.
    const folder = words(parts.at(-1) ?? "");
    const title = words(identity.title) || folder;
    const suffix = title.startsWith(folder) ? title.slice(folder.length) : title;
    const show = isTrailer && folder
      ? folder
      : !marker && folder && /^(behindthescenes|extras?|bonus|featurette|trailer)/.test(suffix)
        ? folder : title;
    return {
      at: show ? `${file.libraryId}\0${parts.join("/")}\0${show}` : null,
      fileName: name.replace(/\.[^.]+$/, ""),
      ...(isTrailer ? { isTrailer: true } : {}),
      ...(marker ? { season: Number(marker[1]), episode: Number(marker[2]) } : {}),
    };
  };
  // Imported files join a managed show only from the same folder with the same
  // file title, e.g. an episode that the show's saved metadata does not list.
  const imported: T[] = [];
  for (const item of items) {
    if (item.kind !== "series") continue;
    const managed = MANAGED.exec(item.itemKey);
    if (!managed) { imported.push(item); continue; }
    add(`managed\0${managed[1]}`, { item, season: Number(managed[2]), episode: Number(managed[3]), ...(managed[4] ? { episodeEnd: Number(managed[4]) } : {}) });
  }
  if (imported.length > 0) {
    const managedAt = new Map<string, Set<string>>();
    for (const { key, members } of groups.values()) {
      for (const { item } of members) {
        const at = place(item)?.at;
        if (!at) continue;
        const keys = managedAt.get(at);
        if (keys) keys.add(key);
        else managedAt.set(at, new Set([key]));
      }
    }
    for (const item of imported) {
      const where = place(item);
      const member: SeriesMember<T> = {
        item,
        ...(where ? { fileName: where.fileName } : {}),
        ...(where?.isTrailer ? { isTrailer: true } : {}),
        ...(where?.season !== undefined ? { season: where.season, episode: where.episode } : {}),
      };
      if (!where?.at) { add(`file\0${item.fileId}`, member); continue; }
      const managed = managedAt.get(where.at);
      add(managed?.size === 1 ? [...managed][0]! : `folder\0${where.at}`, member);
    }
  }
  for (const group of groups.values()) group.members.sort(compareMembers);
  return [...groups.values()];
}

/** The file that Play on a show starts: the first one, in play order, that is not watched. A watched show starts again. */
export const playsFirst = <T extends object>(items: readonly T[]): T =>
  items.find(item => (item as { watched?: unknown }).watched !== true) ?? items[0]!;

/** Every visible file of the show of a row. A symbol, so no response contains the list. */
export const SHOW_FILES = Symbol("show files");
type ShowFile = { fileId: string; itemKey: string; kind: string; versionId?: unknown };

/** For the row of a show: its files, and the file that it plays when the other details are of the file `shown`. */
export const showFiles = (files: readonly ShowFile[], plays: ShowFile, shown: { fileId?: unknown }) => ({
  [SHOW_FILES]: files,
  ...(plays.fileId === shown.fileId ? {} : {
    metadataFileId: shown.fileId as string,
    plays: { itemKey: plays.itemKey, ...(plays.versionId ? { versionId: plays.versionId } : {}) },
  }),
});

/**
 * The row for one show. Its first unwatched episode plays; its artwork comes from the
 * same show. When the provider reports watched state, the show is watched only
 * when every visible file is, and `watchedCount` counts watched files.
 */
export function seriesRow<T extends Item>(group: SeriesGroup<T>): Record<string, unknown> & { fileId: string; episodeCount: number; metadataFileId?: string } {
  const episodes = group.members.filter(member => !member.isTrailer);
  const active = episodes.length > 0 ? episodes : group.members;
  const files = active.map(member => member.item);
  const first = playsFirst(files);
  const named = active.find(member => MANAGED.test(member.item.itemKey))?.item ?? first;
  const poster = active.find(member => member.item.artworkUrl)?.item.artworkUrl
    ?? group.members.find(member => member.item.artworkUrl)?.item.artworkUrl;
  const backdrop = active.find(member => member.item.backdropUrl)?.item.backdropUrl
    ?? group.members.find(member => member.item.backdropUrl)?.item.backdropUrl;
  const { episode: _episode, artworkUrl: _poster, backdropUrl: _backdrop, watched: _watched, watchedAt: _at, unwatchedAt: _unwatchedAt, videoCodec: _codec, bluRayRemux: _remux, ...rest } = named;
  const tracked = active.some(member => typeof member.item.watched === "boolean");
  const watchedCount = active.filter(member => member.item.watched === true).length;
  return {
    ...rest,
    fileId: first.fileId,
    ...showFiles(files, first, named),
    ...(poster ? { artworkUrl: poster } : {}),
    ...(backdrop ? { backdropUrl: backdrop } : {}),
    episodeCount: episodes.length,
    ...videoCodecsOf(files.map(file => file.videoCodec as FileVideoCodecName | undefined)),
    ...remuxField(files.some(file => file.bluRayRemux === true)),
    ...(tracked ? { watched: watchedCount === active.length, watchedCount } : {}),
  };
}

/**
 * Collection fields for show rows. Title and year come from the row; other
 * fields match when any file of the show matches.
 */
export function seriesFields(
  fields: Record<string, (item: Record<string, unknown>) => unknown>,
  membersOf: (row: Record<string, unknown>) => readonly Record<string, unknown>[],
): Record<string, (item: Record<string, unknown>) => unknown> {
  return Object.fromEntries(Object.entries(fields).map(([id, get]) => [id, (row: Record<string, unknown>) => {
    if (id === "title" || id === "year") return get(row);
    const values = [...new Set(membersOf(row).flatMap(member => {
      const value = get(member);
      return (Array.isArray(value) ? value : [value]).filter(entry => entry !== null && entry !== undefined && entry !== "");
    }))];
    return values.length <= 1 ? values[0] : values.sort();
  }]));
}
