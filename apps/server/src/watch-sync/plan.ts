/**
 * Pure merge plan for one watch history sync.
 *
 * Rules (non-destructive):
 *  - Only titles with reliable metadata IDs take part: TMDB, IMDb or TVDB IDs
 *    from a TMDB or TVDB metadata snapshot. Everything else is skipped.
 *  - Remote history is never deleted. A local unwatch is never sent.
 *  - An explicit local unwatch wins over every remote completion at or before
 *    it. A remote completion after the unwatch is a new watch and imports.
 *  - A title is uploaded only when the provider has no completion for it, so
 *    repeated syncs never add duplicate plays.
 *  - A file that holds several episodes gives one unit for each episode. It is
 *    marked watched only when the provider has a completion for each of them.
 */
import { parseEpisodeItemKey } from "@tantalar/contracts";
import { cleanIds, hasIds, type HistoryUpload, type MediaIds, type RemoteHistory } from "./providers.js";

/** One browse item, after metadata enrichment. Watched fields come from the serving capability. */
export interface LocalItem {
  fileId: string;
  itemKey: string;
  kind?: string;
  watched?: boolean;
  watchedAt?: string;
  unwatchedAt?: string;
  metadataSnapshot?: { kind?: string; provider?: string; externalIds?: Record<string, string> } | null;
}

/** One movie (all its versions) or one episode. */
export interface LocalUnit {
  /** The item key. The episodes of one file have the same key. */
  key: string;
  kind: "movie" | "episode";
  ids: MediaIds;
  season?: number;
  episode?: number;
  /** Any visible file of the unit. `set-watched` applies to the whole unit. */
  fileId: string;
  watched: boolean;
  watchedAt?: string;
  unwatchedAt?: string;
}

const RELIABLE_PROVIDERS = new Set(["tmdb", "tvdb"]);
/** Older keys can have numbers without padding, such as S1E1. */
const EPISODE_KEY = /^S(\d{1,3})E(\d{1,4})$/i;

const latest = (a: string | undefined, b: unknown): string | undefined => {
  if (typeof b !== "string" || Number.isNaN(Date.parse(b))) return a;
  return !a || Date.parse(b) > Date.parse(a) ? new Date(b).toISOString() : a;
};

/** Group browse items into movie and episode units. Returns the count of units without reliable IDs. */
export function localUnits(items: readonly LocalItem[]): { units: LocalUnit[]; skipped: number } {
  const groups = new Map<string, LocalItem[]>();
  for (const item of items) {
    if (typeof item.itemKey !== "string" || !item.itemKey) continue;
    const list = groups.get(item.itemKey) ?? [];
    list.push(item);
    groups.set(item.itemKey, list);
  }
  const units: LocalUnit[] = [];
  let skipped = 0;
  for (const [itemKey, group] of groups) {
    const first = group[0]!;
    const legacy = itemKey.includes(":") ? EPISODE_KEY.exec(itemKey.split(":").pop() ?? "") : null;
    const episodes = parseEpisodeItemKey(itemKey)
      ?? (legacy ? { season: Number(legacy[1]), first: Number(legacy[2]), last: Number(legacy[2]) } : null);
    const kind = first.kind === "series" ? "episode" : first.kind === "movie" ? "movie" : null;
    const snapshot = group.map((item) => item.metadataSnapshot).find((value) => value && typeof value === "object") ?? null;
    const expectedKind = kind === "episode" ? "series" : "movie";
    const ids = snapshot && snapshot.kind === expectedKind && RELIABLE_PROVIDERS.has(String(snapshot.provider)) ? cleanIds(snapshot.externalIds) : {};
    if (!kind || !hasIds(ids) || (kind === "episode" && !episodes) || (kind === "movie" && !ids.tmdb && !ids.imdb)) {
      skipped++;
      continue;
    }
    let watchedAt: string | undefined;
    let unwatchedAt: string | undefined;
    for (const item of group) {
      watchedAt = latest(watchedAt, item.watchedAt);
      unwatchedAt = latest(unwatchedAt, item.unwatchedAt);
    }
    const unit = {
      key: itemKey,
      ids,
      fileId: first.fileId,
      watched: group.some((item) => item.watched === true),
      ...(watchedAt ? { watchedAt } : {}),
      ...(unwatchedAt ? { unwatchedAt } : {}),
    };
    if (kind === "movie") units.push({ ...unit, kind });
    else for (let episode = episodes!.first; episode <= episodes!.last; episode++) units.push({ ...unit, kind, season: episodes!.season, episode });
  }
  return { units, skipped };
}

/** Same title when at least one ID type agrees and none disagrees. */
function sameTitle(a: MediaIds, b: MediaIds): boolean {
  let shared = false;
  for (const key of ["tmdb", "imdb", "tvdb"] as const) {
    if (!a[key] || !b[key]) continue;
    if (a[key] !== b[key]) return false;
    shared = true;
  }
  return shared;
}

interface RemoteEntry { ids: MediaIds; watchedAt: string | null; importable: boolean; matched: boolean }

function index(entries: RemoteEntry[], suffix: (entry: RemoteEntry, i: number) => string) {
  const map = new Map<string, RemoteEntry[]>();
  entries.forEach((entry, i) => {
    for (const key of ["tmdb", "imdb", "tvdb"] as const) {
      const id = entry.ids[key];
      if (!id) continue;
      const name = `${key}:${id}${suffix(entry, i)}`;
      map.set(name, [...(map.get(name) ?? []), entry]);
    }
  });
  return map;
}

export interface SyncPlan {
  /** Units to mark watched locally. */
  imports: Array<{ fileId: string; importedWatchTime: string | null }>;
  /** Units to add to the provider history. */
  exports: LocalUnit[];
  /** Watched on both sides already. */
  inSync: number;
  /** Remote completions not imported because the viewer marked the title unwatched later. */
  keptUnwatched: number;
  /** Remote completions without a matching title in the viewer's libraries. */
  notInLibrary: number;
}

export function planSync(units: readonly LocalUnit[], remote: RemoteHistory): SyncPlan {
  const movies: RemoteEntry[] = remote.movies.map((movie) => ({ ids: movie.ids, watchedAt: movie.watchedAt, importable: true, matched: false }));
  const episodes = remote.episodes.map((episode) => ({ ids: episode.show, watchedAt: episode.watchedAt, importable: episode.importable, matched: false, season: episode.season, episode: episode.episode }));
  const movieIndex = index(movies, () => "");
  const episodeIndex = index(episodes, (_entry, i) => `:${episodes[i]!.season}:${episodes[i]!.episode}`);

  const plan: SyncPlan = { imports: [], exports: [], inSync: 0, keptUnwatched: 0, notInLibrary: 0 };
  const exported = new Map<string, MediaIds>();
  // `set-watched` marks a complete file, so each episode of the file must be ready to import.
  const files = new Map<string, { fileId: string; episodes: number; ready: number; newest: number | null; kept: boolean }>();
  for (const unit of units) {
    const suffix = unit.kind === "episode" ? `:${unit.season}:${unit.episode}` : "";
    const lookup = unit.kind === "episode" ? episodeIndex : movieIndex;
    const candidates = new Set<RemoteEntry>();
    for (const key of ["tmdb", "imdb", "tvdb"] as const) {
      const id = unit.ids[key];
      for (const entry of id ? lookup.get(`${key}:${id}${suffix}`) ?? [] : []) if (sameTitle(unit.ids, entry.ids)) candidates.add(entry);
    }
    for (const entry of candidates) entry.matched = true;
    const matches = [...candidates];
    if (unit.watched) {
      if (matches.length > 0) {
        plan.inSync++;
        continue;
      }
      // Two local titles with the same IDs (for example in two libraries) upload once.
      const keys = Object.entries(unit.ids).map(([field, id]) => `${unit.kind}:${field}:${id}${suffix}`);
      if (!keys.some(key => {
        const previous = exported.get(key);
        return previous && sameTitle(unit.ids, previous);
      })) {
        for (const key of keys) exported.set(key, unit.ids);
        plan.exports.push(unit);
      }
      continue;
    }
    const file = files.get(unit.key) ?? { fileId: unit.fileId, episodes: 0, ready: 0, newest: null, kept: false };
    files.set(unit.key, file);
    file.episodes++;
    if (matches.length === 0) continue;
    const importable = matches.filter(entry => entry.importable);
    if (!importable.length) continue;
    const newest = importable.reduce<number | null>((value, entry) => {
      const time = entry.watchedAt ? Date.parse(entry.watchedAt) : null;
      return time === null ? value : value === null ? time : Math.max(value, time);
    }, null);
    if (unit.unwatchedAt && (newest === null || newest <= Date.parse(unit.unwatchedAt))) {
      file.kept = true;
      continue;
    }
    file.ready++;
    if (newest !== null) file.newest = Math.max(file.newest ?? newest, newest);
  }
  for (const file of files.values()) {
    if (file.kept) plan.keptUnwatched++;
    else if (file.ready === file.episodes) plan.imports.push({ fileId: file.fileId, importedWatchTime: file.newest === null ? null : new Date(file.newest).toISOString() });
  }
  plan.notInLibrary = movies.filter((entry) => !entry.matched).length + episodes.filter((entry) => !entry.matched && entry.importable).length;
  return plan;
}

export function uploadFor(unit: LocalUnit): HistoryUpload {
  return unit.kind === "movie"
    ? { kind: "movie", ids: unit.ids, ...(unit.watchedAt ? { watchedAt: unit.watchedAt } : {}) }
    : { kind: "episode", show: unit.ids, season: unit.season!, episode: unit.episode!, ...(unit.watchedAt ? { watchedAt: unit.watchedAt } : {}) };
}
