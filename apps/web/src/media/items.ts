import { seriesOfItemKey } from "@tantalar/contracts";
import type { ContinueWatchingEntry, LibraryItem } from "../api";

/** Managed episodes use series-id:S01E01 or series-id:S01E01-E02. Imported libraries can use show/s01e01. */
export function seriesKey(item: Pick<LibraryItem, "itemKey" | "kind">): string {
  return item.kind === "series" ? seriesOfItemKey(item.itemKey) : item.itemKey;
}

/** Landscape art for strips: an episode still, then the backdrop, then the poster. */
export function landscapeArt(item?: LibraryItem): { src?: string; fromPoster: boolean } {
  const still = item?.episode?.artworkUrl ?? item?.backdropUrl;
  if (still) return { src: still, fromPoster: false };
  return { src: item?.artworkUrl, fromPoster: Boolean(item?.artworkUrl) };
}

export function progressOf(entry: ContinueWatchingEntry): { pct: number; minutesLeft: number | null } {
  const pct = entry.durationMs > 0 ? Math.min(100, Math.max(0, (entry.positionMs / entry.durationMs) * 100)) : 0;
  const left = entry.durationMs - entry.positionMs;
  return { pct, minutesLeft: entry.durationMs > 0 && left > 0 ? Math.max(1, Math.round(left / 60_000)) : null };
}

/** One card per title, preserving library order. */
export function uniqueTitles(items: readonly LibraryItem[]): LibraryItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = item.kind + ":" + seriesKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The featured title: the most recent in-progress title with a backdrop,
 * then any title with a backdrop, then any title with a poster.
 */
export function pickFeatured(items: readonly LibraryItem[], continueWatching: readonly ContinueWatchingEntry[]): { item: LibraryItem; resume?: ContinueWatchingEntry } | null {
  const byId = new Map(items.map((item) => [item.fileId, item]));
  for (const entry of continueWatching) {
    const item = byId.get(entry.fileId);
    if (item?.backdropUrl) return { item, resume: entry };
  }
  const resumeFor = (item: LibraryItem) => continueWatching.find((entry) => entry.fileId === item.fileId);
  const withBackdrop = items.find((item) => item.backdropUrl);
  if (withBackdrop) return { item: withBackdrop, resume: resumeFor(withBackdrop) };
  const withPoster = items.find((item) => item.artworkUrl);
  if (withPoster) return { item: withPoster, resume: resumeFor(withPoster) };
  const first = items[0];
  return first ? { item: first, resume: resumeFor(first) } : null;
}

export function kindLabel(item: Pick<LibraryItem, "kind">): string {
  return item.kind === "series" ? "Series" : "Movie";
}

export type FeaturedSlide = { item: LibraryItem; resume?: ContinueWatchingEntry };

/**
 * Carousel slides from the bounded Home data: the featured title first, then
 * other titles with artwork, alternating films and series while both remain.
 * Titles without artwork stay out, so every slide keeps the same height.
 */
export function pickFeaturedSlides(items: readonly LibraryItem[], continueWatching: readonly ContinueWatchingEntry[], max = 6): FeaturedSlide[] {
  const first = pickFeatured(items, continueWatching);
  if (!first) return [];
  const titleOf = (item: LibraryItem) => item.kind + ":" + seriesKey(item);
  const rest = uniqueTitles(items.filter((item) => (item.backdropUrl || item.artworkUrl) && titleOf(item) !== titleOf(first.item)));
  const queues = { movie: rest.filter((item) => item.kind === "movie"), series: rest.filter((item) => item.kind === "series") };
  // Keep the exact episode from Continue watching, including an unstarted next episode.
  const byId = new Map(items.map((item) => [item.fileId, item]));
  const resumes = new Map<string, FeaturedSlide>();
  for (const entry of continueWatching) {
    const item = byId.get(entry.fileId);
    if (item && !resumes.has(titleOf(item))) resumes.set(titleOf(item), { item, resume: entry });
  }
  const slideFor = (item: LibraryItem): FeaturedSlide => {
    const saved = resumes.get(titleOf(item));
    if (!saved) return { item };
    if (saved.item.artworkUrl || saved.item.backdropUrl) return saved;
    // Keep the playable file and its metadata when a sibling supplies the art.
    return { ...saved, item: { ...saved.item, artworkUrl: item.artworkUrl, backdropUrl: item.backdropUrl } };
  };
  const slides: FeaturedSlide[] = [slideFor(first.item)];
  let kind: LibraryItem["kind"] = first.item.kind === "movie" ? "series" : "movie";
  while (slides.length < max && queues.movie.length + queues.series.length > 0) {
    const next = queues[kind].shift() ?? queues[kind === "movie" ? "series" : "movie"].shift()!;
    slides.push(slideFor(next));
    kind = next.kind === "movie" ? "series" : "movie";
  }
  return slides;
}
