/**
 * Home discovery shelves: New in your library, Because you watched, Highly
 * rated, genre shelves and two themes. Shows group with `groupSeries`, the
 * same grouping as the Series page, so a show never repeats once per file.
 *
 * Bounded work: the newest titles, the viewer's in-progress titles and a
 * sample of the other titles are enriched (at most about 140 lookups for any
 * library size). The sample changes each UTC day and differs per viewer, so
 * shelves vary without a stored recommendation model. When browse rows carry
 * watch state, finished titles seed Because you watched and no shelf except
 * New in your library recommends a title the viewer has finished. All input comes from
 * the viewer's authorized browse result. No request leaves the server.
 */
import type { FileVideoCodecName } from "@tantalar/contracts";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { remuxField } from "./file-sources.js";
import { videoCodecsOf } from "./media-probe.js";
import { groupSeries, playsFirst, showFiles, type SeriesFile } from "./series-groups.js";

/** A browse row. `watched` and `watchedAt` are present when the serving plugin reports watch state. */
type Row = Record<string, unknown> & { fileId: string; itemKey: string; kind: string; versionId?: string; watched?: boolean; watchedAt?: string };

export interface DiscoveryShelf {
  readonly id: string;
  readonly title: string;
  readonly fileIds: readonly string[];
}

export interface DiscoveryDeps {
  readonly userId: string;
  /** UTC day `YYYY-MM-DD`; it seeds the daily sample. */
  readonly day?: string;
  readonly seriesFiles?: (fileIds: readonly string[]) => Promise<ReadonlyMap<string, SeriesFile>>;
  readonly importedAt?: (fileIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /** The known video formats of catalog files. */
  readonly videoCodecs?: (fileIds: readonly string[]) => Promise<ReadonlyMap<string, FileVideoCodecName>>;
  /** The catalog files that come from a Blu-ray remux. */
  readonly bluRayRemuxes?: (fileIds: readonly string[]) => Promise<ReadonlySet<string>>;
  readonly enrichItems?: (items: Row[], versionBadgeItemKeys?: ReadonlySet<string>, options?: { includeEpisodes?: boolean }) => Promise<Array<Record<string, unknown>>>;
}

export const SHELF_LIMIT = 18;
const MIN_SHELF = 4;
const NEWEST = 18;
const SAMPLE = 120;
const SEEDS = 3;
const GENRE_SHELVES = 4;
const MANAGED = /^series-[^:]*:S\d+E\d+(?:-E\d+)?$/i;

/** Import time of catalog files. A small set reads only its own rows. */
export async function catalogImportedAt(db: Kysely<Db>, fileIds: readonly string[]): Promise<Map<string, string>> {
  if (fileIds.length === 0) return new Map();
  const query = db.selectFrom("media_catalog").select(["fileId", "importedAt"]);
  const rows = await (fileIds.length <= 500 ? query.where("fileId", "in", [...fileIds]) : query).execute();
  return new Map(rows.map(row => [row.fileId, String(row.importedAt)]));
}

interface Title {
  readonly key: string;
  readonly kind: "movie" | "series";
  /** Files in play order. */
  readonly members: Row[];
  /** Position of the newest file in browse order, for libraries without import times. */
  readonly order: number;
}

interface Facts {
  readonly genres: readonly string[];
  readonly rating: number | null;
  readonly runtime: number | null;
}

function facts(row: Record<string, unknown>): Facts {
  const snapshot = (row.metadataSnapshot ?? {}) as { genres?: unknown; rating?: unknown; voteCount?: unknown; runtimeMinutes?: unknown };
  return {
    genres: Array.isArray(snapshot.genres) ? snapshot.genres.filter((genre): genre is string => typeof genre === "string") : [],
    rating: typeof snapshot.rating === "number" && Number(snapshot.voteCount) > 0 ? snapshot.rating : null,
    runtime: typeof snapshot.runtimeMinutes === "number" ? snapshot.runtimeMinutes : null,
  };
}

/** Distinct titles: movies by item, shows by `groupSeries`. */
export async function libraryTitles(rows: readonly Row[], seriesFiles?: DiscoveryDeps["seriesFiles"]): Promise<Title[]> {
  const movies = new Map<string, { key: string; kind: "movie"; members: Row[]; order: number }>();
  const order = new Map<string, number>();
  const series: Row[] = [];
  rows.forEach((row, index) => {
    if (row.kind === "series") {
      order.set(row.fileId, index);
      series.push(row);
    } else if (row.kind === "movie") {
      const title = movies.get(row.itemKey);
      if (title) { title.members.push(row); title.order = index; }
      else movies.set(row.itemKey, { key: `movie:${row.itemKey}`, kind: "movie", members: [row], order: index });
    }
  });
  const titles: Title[] = [...movies.values()];
  const files = seriesFiles && series.length ? await seriesFiles(series.map(row => row.fileId)) : new Map<string, SeriesFile>();
  for (const group of groupSeries(series, files)) {
    const episodes = group.members.filter(member => !member.isTrailer);
    const active = episodes.length > 0 ? episodes : group.members;
    const members = active.map(member => member.item);
    titles.push({ key: `series:${group.key}`, kind: "series", members, order: Math.max(...members.map(row => order.get(row.fileId)!)) });
  }
  return titles;
}

/**
 * Show card for a group: a managed episode carries the show's artwork and
 * facts, the first unwatched file plays, and the episode details are dropped.
 */
export const representative = (title: Title) => title.kind === "series"
  ? title.members.find(row => MANAGED.test(row.itemKey)) ?? title.members[0]!
  : title.members[0]!;
export function titleCard(title: Title, enriched: Record<string, unknown>, codecs?: ReadonlyMap<string, FileVideoCodecName>, remuxes?: ReadonlySet<string>): Record<string, unknown> {
  const { videoCodec, bluRayRemux, ...plain } = enriched;
  // The format and the source of one file do not describe a show, or a film with more files.
  const row = title.kind === "movie" && title.members.length === 1 ? enriched
    : { ...plain, ...videoCodecsOf(title.members.map(member => codecs?.get(member.fileId))), ...remuxField(title.members.some(member => remuxes?.has(member.fileId))) };
  if (title.kind === "movie") return row;
  // One episode's watch times do not describe the show.
  const { episode: _episode, watched: _watched, watchedAt: _watchedAt, unwatchedAt: _unwatchedAt, ...show } = row;
  const first = playsFirst(title.members);
  // With watch state, a show counts its watched files and is watched only when every visible file is.
  const tracked = title.members.some(member => typeof member.watched === "boolean");
  const watchedCount = title.members.filter(member => member.watched === true).length;
  return {
    ...show, fileId: first.fileId, ...showFiles(title.members, first, row), episodeCount: title.members.length,
    ...(tracked ? { watchedCount, watched: watchedCount === title.members.length } : {}),
  };
}

/** The first `count` items in the order of `compare`, without a sort of the complete list. */
function firstOf<T>(items: readonly T[], count: number, compare: (a: T, b: T) => number): T[] {
  const first: T[] = [];
  for (const item of items) {
    if (first.length === count) {
      if (compare(item, first[count - 1]!) >= 0) continue;
      first.pop();
    }
    let from = 0, to = first.length;
    while (from < to) {
      const middle = (from + to) >> 1;
      if (compare(item, first[middle]!) < 0) to = middle;
      else from = middle + 1;
    }
    first.splice(from, 0, item);
  }
  return first;
}

/** A number for a text that looks random and is always the same (FNV-1a, then the last step of MurmurHash3). It protects nothing. */
function scattered(text: string, hash = 0x811c9dc5): number {
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

export async function homeDiscovery(rows: readonly Row[], continueWatching: ReadonlyArray<{ fileId: string }>, deps: DiscoveryDeps) {
  const titles = await libraryTitles(rows, deps.seriesFiles);
  // Distinct titles as the Movies and Series pages count them: shows grouped, not files.
  const totals = { movie: titles.filter(title => title.kind === "movie").length, series: titles.filter(title => title.kind === "series").length };
  if (titles.length === 0) return { shelves: [] as DiscoveryShelf[], items: [] as Array<Record<string, unknown>>, totals };

  const compareDescIso = (a: string, b: string) => a > b ? -1 : a < b ? 1 : 0;
  const imported = await deps.importedAt?.(rows.map(row => row.fileId));
  const importedAt = (title: Title) => !imported ? "" : title.members.reduce((latest, row) => {
    const at = imported.get(row.fileId) ?? "";
    return at > latest ? at : latest;
  }, "");
  const newest = firstOf(titles.map(title => ({ title, at: importedAt(title) })), NEWEST,
    (a, b) => compareDescIso(a.at, b.at) || b.title.order - a.title.order).map(entry => entry.title);

  const inProgress = new Set(continueWatching.map(entry => entry.fileId));
  const titleOf = new Map<string, Title>();
  if (inProgress.size) for (const title of titles) for (const row of title.members) if (inProgress.has(row.fileId)) titleOf.set(row.fileId, title);
  // A film is watched when any of its files is. A show is watched when every visible file is.
  const watched = (title: Title) => title.kind === "movie"
    ? title.members.some(row => row.watched === true)
    : title.members.every(row => row.watched === true);
  const finishedAt = (title: Title) => title.members.reduce((latest, row) =>
    row.watched === true && typeof row.watchedAt === "string" && row.watchedAt > latest ? row.watchedAt : latest, "");
  // Seeds: titles in progress, then the titles finished most recently.
  const finished = titles.filter(watched).map(title => ({ title, at: finishedAt(title) }))
    .filter(entry => entry.at).sort((a, b) => compareDescIso(a.at, b.at)).map(entry => entry.title);
  const seeds = [...new Set([...continueWatching.flatMap(entry => titleOf.get(entry.fileId) ?? []), ...finished])].slice(0, SEEDS);

  const day = deps.day ?? new Date().toISOString().slice(0, 10);
  const today = scattered(`${deps.userId}\0${day}`);
  const rank = (title: Title) => scattered(title.key, today);
  const picked = new Set([...seeds, ...newest]);
  const sample = firstOf(titles.filter(title => !picked.has(title)).map(title => ({ title, rank: rank(title) })), SAMPLE, (a, b) => a.rank - b.rank);
  const pool = [...picked, ...sample.map(entry => entry.title)];

  const versioned = new Set(rows.filter(row => (row.versionId ?? "default") !== "default").map(row => row.itemKey));
  const lookups = pool.map(representative);
  const enriched = deps.enrichItems
    ? await deps.enrichItems(lookups, new Set(lookups.filter(row => versioned.has(row.itemKey)).map(row => row.itemKey)), { includeEpisodes: false })
    : lookups;
  const poolFiles = pool.flatMap(title => title.members.map(row => row.fileId));
  const [codecs, remuxes] = await Promise.all([deps.videoCodecs?.(poolFiles), deps.bluRayRemuxes?.(poolFiles)]);
  const cards = new Map(pool.map((title, index) => [title.key, titleCard(title, enriched[index] ?? lookups[index]!, codecs, remuxes)]));
  const info = new Map(pool.map(title => [title.key, facts(cards.get(title.key)!)]));

  const used = new Set<string>();
  const shelves: DiscoveryShelf[] = [];
  /** Titles not yet on a shelf come first, so shelves differ. A shelf needs `minimum` new titles. */
  const add = (id: string, heading: string, candidates: readonly Title[], minimum = MIN_SHELF) => {
    const fresh = candidates.filter(title => !used.has(title.key));
    if (fresh.length < minimum) return;
    const picked = [...fresh, ...candidates.filter(title => used.has(title.key))].slice(0, SHELF_LIMIT);
    for (const title of picked) used.add(title.key);
    shelves.push({ id, title: heading, fileIds: picked.map(title => String(cards.get(title.key)!.fileId)) });
  };
  /** Titles to recommend: none that the viewer has finished or is watching now. */
  const seedSet = new Set(seeds);
  const unseen = pool.filter(title => !watched(title) && !seedSet.has(title));
  const rated = (a: Title, b: Title) => (info.get(b.key)!.rating ?? 0) - (info.get(a.key)!.rating ?? 0) || rank(a) - rank(b);

  add("new", "New in your library", newest, 1);

  const seed = seeds.find(title => info.get(title.key)!.genres.length > 0);
  if (seed) {
    const wanted = new Set(info.get(seed.key)!.genres);
    const overlaps = new Map<string, number>();
    for (const title of unseen) {
      let count = 0;
      for (const genre of info.get(title.key)!.genres) if (wanted.has(genre)) count++;
      if (count > 0) overlaps.set(title.key, count);
    }
    const similar = unseen.filter(title => overlaps.has(title.key))
      .sort((a, b) => overlaps.get(b.key)! - overlaps.get(a.key)! || rated(a, b));
    add("because", `Because you watched ${String(cards.get(seed.key)!.title ?? "this title")}`, similar);
  }

  add("top", "Highly rated", unseen.filter(title => (info.get(title.key)!.rating ?? 0) >= 7.5).sort(rated));

  const counts = new Map<string, number>();
  for (const title of unseen) for (const genre of info.get(title.key)!.genres) counts.set(genre, (counts.get(genre) ?? 0) + 1);
  const genres = [...counts].filter(([, count]) => count >= MIN_SHELF + 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, GENRE_SHELVES).map(([genre]) => genre);
  const genreShelf = (genre: string | undefined) => {
    if (genre) add(`genre:${genre}`, genre, unseen.filter(title => info.get(title.key)!.genres.includes(genre)).sort(rated));
  };
  genreShelf(genres[0]);
  genreShelf(genres[1]);
  add("quick", "Quick watches", unseen.filter(title => title.kind === "movie" && (info.get(title.key)!.runtime ?? Infinity) <= 100).sort(rated));
  genreShelf(genres[2]);
  add("binge", "Series to binge", unseen.filter(title => title.kind === "series" && title.members.length >= 8).sort(rated));
  genreShelf(genres[3]);

  const shown = new Set(shelves.flatMap(shelf => shelf.fileIds));
  const items = [...cards.values()].filter(row => shown.has(String(row.fileId)));
  return { shelves, items, totals };
}
