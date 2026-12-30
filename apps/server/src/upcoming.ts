/**
 * Upcoming releases for one viewer: the saved air dates of monitored films and
 * shows. A viewer sees a title only when it belongs to one of their libraries.
 */
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { seriesOfItemKey } from "@tantalar/contracts";
import type { ServiceContainer } from "./container.js";

const MOVIES = "dev.tantalar.capability.automation.movies";
const SERIES = "dev.tantalar.capability.automation.series";

export interface UpcomingRelease {
  readonly itemKey: string;
  readonly kind: "movie" | "series";
  readonly title: string;
  /** A day, YYYY-MM-DD. */
  readonly date: string;
  readonly episodeKey?: string;
  readonly episodeTitle?: string;
}

type Dated = UpcomingRelease & { destinationLibraryId?: string };

export async function upcomingReleases(
  db: Kysely<Db>,
  container: ServiceContainer,
  viewer: { libraryIds: readonly string[]; isAdmin: boolean },
  /** The first day, YYYY-MM-DD: today where the viewer is. */
  from: string,
): Promise<UpcomingRelease[]> {
  const dated: Dated[] = [];
  if (!container.hasProviders(MOVIES) && !container.hasProviders(SERIES)) throw new Error("no provider of monitored titles");
  if (container.hasProviders(MOVIES)) {
    const { movies } = await container.resolve(MOVIES).invoke("list-movies", { availableFrom: from }) as {
      movies: Array<{ movieId: string; title: string; monitored: boolean; availableAt?: string; destinationLibraryId?: string }>;
    };
    for (const movie of movies) {
      const date = /^\d{4}-\d{2}-\d{2}/.exec(movie.availableAt ?? "")?.[0];
      if (!movie.monitored || !date || date < from) continue;
      dated.push({ itemKey: movie.movieId, kind: "movie", title: movie.title, date, destinationLibraryId: movie.destinationLibraryId });
    }
  }
  if (container.hasProviders(SERIES)) {
    const { episodes } = await container.resolve(SERIES).invoke("upcoming", { from }) as {
      episodes: Array<{ seriesId: string; name: string; episodeKey: string; title?: string; airDate: string; destinationLibraryId?: string }>;
    };
    for (const episode of episodes) {
      dated.push({ itemKey: episode.seriesId, kind: "series", title: episode.name, date: episode.airDate, episodeKey: episode.episodeKey,
        ...(episode.title ? { episodeTitle: episode.title } : {}), destinationLibraryId: episode.destinationLibraryId });
    }
  }
  if (dated.length > 0 && !viewer.isAdmin) {
    const allowed = new Set(viewer.libraryIds);
    const files = await db.selectFrom("media_catalog").select(["itemKey", "libraryId"]).distinct().execute();
    const libraries = new Map<string, Set<string>>();
    for (const file of files) {
      const title = seriesOfItemKey(file.itemKey);
      libraries.set(title, (libraries.get(title) ?? new Set()).add(file.libraryId));
    }
    // A title without a file belongs to the library that it is set to. Without one, only an administrator sees it.
    const visible = (entry: Dated) => {
      const own = libraries.get(entry.itemKey);
      return own ? [...own].some(id => allowed.has(id)) : entry.destinationLibraryId !== undefined && allowed.has(entry.destinationLibraryId);
    };
    dated.splice(0, dated.length, ...dated.filter(visible));
  }
  return dated
    .map(({ destinationLibraryId: _library, ...entry }) => entry)
    .sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title) || (a.episodeKey ?? "").localeCompare(b.episodeKey ?? ""));
}
