/**
 * Relevance rules for "More like this" on a Media title page. Everything here
 * compares saved snapshots of titles that the viewer may already see.
 */
export interface RelatedFacts {
  /** Provider order: the first genre leads. */
  readonly genres: readonly string[];
  readonly directors: readonly string[];
  /** Billing order. */
  readonly actors: readonly string[];
  readonly rating: number | null;
}

/** What both titles have in common. The page shows this as the reason. */
export interface RelatedReason {
  readonly genres: readonly string[];
  readonly directors: readonly string[];
  readonly cast: readonly string[];
}

export const RELATED_LIMIT = 12;
const LEAD_CAST = 5;
/** Two of the same lead cast count. The reason names the first two, so it stays short. */
const SHARED_CAST = 2;
/** Most films carry one of these, so sharing only these says little. */
const BROAD_GENRES = new Set(["comedy", "drama"]);

const strings = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.filter((entry): entry is string => typeof entry === "string"))] : [];
const isBroad = (genre: string) => BROAD_GENRES.has(genre.toLowerCase());

export function relatedFacts(row: Record<string, unknown>): RelatedFacts {
  const snapshot = (row.metadataSnapshot ?? {}) as Record<string, unknown>;
  return {
    genres: strings(snapshot.genres), directors: strings(snapshot.directors), actors: strings(snapshot.actors),
    rating: typeof snapshot.rating === "number" && Number(snapshot.voteCount) > 0 ? snapshot.rating : null,
  };
}

/**
 * The genre mixes match when each title has the other's lead genre, they share
 * more than half of their combined genres, and a shared genre is informative.
 * Two titles with only broad genres need two in common instead.
 */
function genresMatch(source: readonly string[], candidate: readonly string[], shared: readonly string[]): boolean {
  if (!shared.includes(source[0]!) || !shared.includes(candidate[0]!)) return false;
  if (shared.length * 2 <= new Set([...source, ...candidate]).size) return false;
  return [...source, ...candidate].every(isBroad) ? shared.length >= 2 : shared.some(genre => !isBroad(genre));
}

/** Overlap from 0 to 1 in which earlier genres count more. */
function orderedOverlap(a: readonly string[], b: readonly string[]): number {
  const weight = (list: readonly string[], genre: string) => list.includes(genre) ? 1 / (list.indexOf(genre) + 1) : 0;
  let shared = 0;
  let total = 0;
  for (const genre of new Set([...a, ...b])) {
    shared += Math.min(weight(a, genre), weight(b, genre));
    total += Math.max(weight(a, genre), weight(b, genre));
  }
  return shared / total;
}

/**
 * Compare two titles of the same kind. A match needs a comparable genre mix,
 * or one shared genre with the same director or two of the same lead cast.
 */
export function relatedMatch(source: RelatedFacts, candidate: RelatedFacts): { reason: RelatedReason; score: number } | null {
  const genres = source.genres.filter(genre => candidate.genres.includes(genre));
  if (!genres.length) return null;
  const directors = source.directors.filter(name => candidate.directors.includes(name));
  const lead = candidate.actors.slice(0, LEAD_CAST);
  const sharedCast = source.actors.slice(0, LEAD_CAST).filter(name => lead.includes(name) && !directors.includes(name));
  const cast = sharedCast.length >= SHARED_CAST ? sharedCast.slice(0, SHARED_CAST) : [];
  if (!directors.length && !cast.length && !genresMatch(source.genres, candidate.genres, genres)) return null;
  const score = orderedOverlap(source.genres, candidate.genres) + (directors.length ? 0.5 : 0) + (cast.length ? 0.25 : 0);
  return { reason: { genres, directors, cast }, score };
}

/** Provider identity, so two imports of one title count as one title. */
const identity = (row: Record<string, unknown>): string | null => {
  const snapshot = row.metadataSnapshot as { provider?: unknown; externalId?: unknown } | undefined;
  return snapshot?.externalId ? `${String(snapshot.provider)}:${String(snapshot.externalId)}` : null;
};

/** Closest match first, then the better rated title. Each row carries its reason in `relatedBy`. */
export function relatedTitles(source: Record<string, unknown>, candidates: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> {
  const wanted = relatedFacts(source);
  const seen = new Set([identity(source)]);
  return candidates.flatMap(row => {
    const id = identity(row);
    if (id && seen.has(id)) return [];
    seen.add(id);
    const facts = relatedFacts(row);
    const match = relatedMatch(wanted, facts);
    return match ? [{ row, rating: facts.rating ?? 0, ...match }] : [];
  }).sort((a, b) => b.score - a.score || b.rating - a.rating || String(a.row.title ?? "").localeCompare(String(b.row.title ?? "")))
    .slice(0, RELATED_LIMIT).map(({ row, reason }) => ({ ...row, relatedBy: reason }));
}
