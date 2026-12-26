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
import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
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
  const order = new Map(rows.map((row, index) => [row.fileId, index]));
  const newestOf = (members: readonly Row[]) => Math.max(...members.map(row => order.get(row.fileId)!));
  const titles: Title[] = [];
  const movies = new Map<string, Row[]>();
  for (const row of rows) {
    if (row.kind !== "movie") continue;
    const files = movies.get(row.itemKey);
    if (files) files.push(row);
    else movies.set(row.itemKey, [row]);
  }
  for (const [itemKey, members] of movies) titles.push({ key: `movie:${itemKey}`, kind: "movie", members, order: newestOf(members) });
  const series = rows.filter(row => row.kind === "series");
  const files = seriesFiles && series.length ? await seriesFiles(series.map(row => row.fileId)) : new Map<string, SeriesFile>();
  for (const group of groupSeries(series, files)) {
    const members = group.members.map(member => member.item);
    titles.push({ key: `series:${group.key}`, kind: "series", members, order: newestOf(members) });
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
export function titleCard(title: Title, row: Record<string, unknown>): Record<string, unknown> {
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

export async function homeDiscovery(rows: readonly Row[], continueWatching: ReadonlyArray<{ fileId: string }>, deps: DiscoveryDeps) {
  const titles = await libraryTitles(rows, deps.seriesFiles);
  // Distinct titles as the Movies and Series pages count them: shows grouped, not files.
  const totals = { movie: titles.filter(title => title.kind === "movie").length, series: titles.filter(title => title.kind === "series").length };
  if (titles.length === 0) return { shelves: [] as DiscoveryShelf[], items: [] as Array<Record<string, unknown>>, totals };

  const imported = deps.importedAt ? await deps.importedAt(rows.map(row => row.fileId)) : new Map<string, string>();
  const added = new Map<string, string>();
  for (const title of titles) {
    let newestAt = "";
    for (const row of title.members) {
      const at = imported.get(row.fileId) ?? "";
      if (at > newestAt) newestAt = at;
    }
    added.set(title.key, newestAt);
  }
  const compareDescIso = (a: string, b: string) => a > b ? -1 : a < b ? 1 : 0;
  const compareAscHex = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const newest = [...titles].sort((a, b) => compareDescIso(added.get(a.key)!, added.get(b.key)!) || b.order - a.order).slice(0, NEWEST);

  const titleOf = new Map<string, Title>();
  for (const title of titles) for (const row of title.members) titleOf.set(row.fileId, title);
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
  const rankCache = new Map<string, string>();
  const rank = (key: string) => {
    let cached = rankCache.get(key);
    if (cached === undefined) {
      cached = createHash("sha256").update(`${deps.userId}\0${day}\0${key}`).digest("hex");
      rankCache.set(key, cached);
    }
    return cached;
  };
  const taken = new Set([...newest, ...seeds].map(title => title.key));
  const sample = titles.filter(title => !taken.has(title.key))
    .map(title => ({ title, rank: rank(title.key) }))
    .sort((a, b) => compareAscHex(a.rank, b.rank))
    .slice(0, SAMPLE).map(entry => entry.title);
  const pool = [...new Map([...seeds, ...newest, ...sample].map(title => [title.key, title])).values()];

  const versioned = new Set(rows.filter(row => (row.versionId ?? "default") !== "default").map(row => row.itemKey));
  const lookups = pool.map(representative);
  const enriched = deps.enrichItems
    ? await deps.enrichItems(lookups, new Set(lookups.filter(row => versioned.has(row.itemKey)).map(row => row.itemKey)), { includeEpisodes: false })
    : lookups;
  const cards = new Map(pool.map((title, index) => [title.key, titleCard(title, enriched[index] ?? lookups[index]!)]));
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
  const rated = (a: Title, b: Title) => (info.get(b.key)!.rating ?? 0) - (info.get(a.key)!.rating ?? 0) || compareAscHex(rank(a.key), rank(b.key));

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
