/**
 * Relevance rules for the Control Discover shelves. Everything here compares data
 * that is already on the server: the provider's popular lists and saved snapshots.
 */
export type SeedSource = "watched" | "added";

export interface SuggestionSeed {
  readonly title: string;
  readonly kind: "movie" | "series";
  readonly genres: readonly string[];
  readonly source: SeedSource;
}

export interface SuggestionCandidate {
  readonly kind: "movie" | "series";
  readonly provider: string;
  readonly externalId: string;
  readonly genres: readonly string[];
}

export interface SuggestionGroup {
  readonly title: string;
  readonly kind: "movie" | "series";
  readonly source: SeedSource;
  /** Closest match first. `sharedGenres` is the reason for each title. */
  readonly items: ReadonlyArray<{ provider: string; externalId: string; sharedGenres: string[] }>;
}

export const SEEDS_PER_SOURCE = 12;
const GROUP_LIMIT = 3;
const ITEM_LIMIT = 6;
const MIN_SHARED_GENRES = 2;
const MIN_OVERLAP = 0.5;

/**
 * One shared genre says very little: any comedy would match any other comedy. A match
 * needs two shared genres that are also at least half of both titles' combined genres.
 * Movies and series use different provider genre lists, so only one kind is compared.
 */
export function genreMatch(seed: SuggestionSeed, candidate: SuggestionCandidate): { sharedGenres: string[]; overlap: number } | null {
  if (seed.kind !== candidate.kind) return null;
  const wanted = new Set(seed.genres);
  const sharedGenres = [...new Set(candidate.genres)].filter(genre => wanted.has(genre));
  const overlap = sharedGenres.length / new Set([...seed.genres, ...candidate.genres]).size;
  return sharedGenres.length >= MIN_SHARED_GENRES && overlap >= MIN_OVERLAP ? { sharedGenres, overlap } : null;
}

/** Watched seeds come before added seeds. In each source, the seed with the most matches comes first. */
export function suggestionGroups(seeds: readonly SuggestionSeed[], candidates: readonly SuggestionCandidate[]): SuggestionGroup[] {
  const groups = seeds.flatMap((seed): SuggestionGroup[] => {
    const items = candidates.flatMap(candidate => {
      const match = genreMatch(seed, candidate);
      return match ? [{ provider: candidate.provider, externalId: candidate.externalId, ...match }] : [];
    }).sort((a, b) => b.overlap - a.overlap || b.sharedGenres.length - a.sharedGenres.length)
      .slice(0, ITEM_LIMIT).map(({ overlap: _overlap, ...item }) => item);
    return items.length ? [{ title: seed.title, kind: seed.kind, source: seed.source, items }] : [];
  });
  return groups.sort((a, b) => Number(b.source === "watched") - Number(a.source === "watched") || b.items.length - a.items.length)
    .slice(0, GROUP_LIMIT);
}

/** Managed IDs of the viewer's titles in progress, then the titles finished most recently. */
export function watchedTitleIds(browse: unknown): string[] {
  const { items = [], continueWatching = [] } = (browse ?? {}) as {
    items?: Array<{ fileId: string; itemKey: string; watched?: boolean; watchedAt?: string }>; continueWatching?: Array<{ fileId: string }>;
  };
  const keys = new Map(items.map(item => [item.fileId, item.itemKey]));
  // An older completion can have no time. It comes last.
  const at = (item: { watchedAt?: string }) => item.watchedAt ?? "";
  const finished = items.filter(item => item.watched === true)
    .sort((a, b) => at(a) > at(b) ? -1 : at(a) < at(b) ? 1 : 0).map(item => item.itemKey);
  return titleIds([...continueWatching.flatMap(entry => keys.get(entry.fileId) ?? []), ...finished]);
}

/** Every episode key of a series becomes one series ID, in the given order. */
export const titleIds = (itemKeys: readonly string[]): string[] => [...new Set(itemKeys.map(key => key.split(":")[0]!))];
