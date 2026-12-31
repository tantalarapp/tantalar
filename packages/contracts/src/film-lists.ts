/**
 * Film list subscriptions: IMDb public lists, Trakt charts and public lists, and
 * RSS or Atom feeds. Lists can hold matches for administrator review or add
 * them directly to managed films using Tantalar's quality and search settings.
 */

export const FILM_LIST_SOURCE_KINDS = ["imdb", "trakt", "rss"] as const;
export type FilmListSourceKind = (typeof FILM_LIST_SOURCE_KINDS)[number];

export const TRAKT_CHART_KINDS = ["trending", "popular", "anticipated", "boxoffice"] as const;
export type TraktChartKind = (typeof TRAKT_CHART_KINDS)[number];

export const FILM_LIST_MODES = ["review", "auto"] as const;
export type FilmListMode = (typeof FILM_LIST_MODES)[number];

export const FILM_LIST_REVIEW_STATUSES = ["pending_review", "approved", "dismissed"] as const;
export type FilmListReviewStatus = (typeof FILM_LIST_REVIEW_STATUSES)[number];

export const FILM_LIST_DECISION_KINDS = [
  "matched",
  "filtered",
  "already_in_library",
  "already_managed",
  "duplicate",
  "dismissed",
  "already_added",
  "capped",
] as const;
export type FilmListDecisionKind = (typeof FILM_LIST_DECISION_KINDS)[number];

export type FilmListSource =
  | {
      readonly kind: "imdb";
      /** IMDb list identifier such as `ls012345678`. */
      readonly listId?: string;
      /** Public `https://www.imdb.com/...` list or chart URL. */
      readonly url?: string;
    }
  | {
      readonly kind: "trakt";
      /** Built-in Trakt movie chart. */
      readonly chart?: TraktChartKind;
      /** Trakt username for a public user list. */
      readonly user?: string;
      /** Trakt list slug for a public user list. */
      readonly listSlug?: string;
      /** Public `https://trakt.tv/...` or `https://api.trakt.tv/...` URL. */
      readonly url?: string;
      /** Optional Trakt API client ID sent in `trakt-api-key`. */
      readonly clientId?: string;
      /** Optional item limit passed to Trakt endpoints (1..100). */
      readonly limit?: number;
    }
  | {
      readonly kind: "rss";
      /** Public HTTP or HTTPS RSS 2.0 or Atom feed URL. */
      readonly url: string;
    };

export interface FilmListFilters {
  /** Minimum rating on a 0-10 scale. */
  readonly minRating?: number | null;
  /** Minimum rating vote count. */
  readonly minVotes?: number | null;
  /** Earliest release year (inclusive). */
  readonly minYear?: number | null;
  /** Latest release year (inclusive). */
  readonly maxYear?: number | null;
  /** Minimum runtime in minutes (inclusive). */
  readonly minRuntimeMinutes?: number | null;
  /** Maximum runtime in minutes (inclusive). */
  readonly maxRuntimeMinutes?: number | null;
}

export interface FilmListCaps {
  /** Maximum films queued or added in a single scheduled or manual run. */
  readonly maxAdditionsPerRun?: number | null;
  /** Maximum cumulative films added from this list across all runs. */
  readonly maxTotalAdditions?: number | null;
}

export interface FilmListConfig {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly mode: FilmListMode;
  readonly source: FilmListSource;
  readonly filters: FilmListFilters;
  readonly caps: FilmListCaps;
  /** Check interval in minutes. */
  readonly intervalMinutes: number;
  /** Optional quality profile ID; uses Tantalar's default profile when null. */
  readonly qualityProfileId: string | null;
  /** Whether to trigger Tantalar's release search immediately on add. */
  readonly searchOnAdd: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastRunAt: string | null;
  readonly nextRunAt: string | null;
  readonly totalAdded: number;
  readonly lastError: string | null;
}

export interface CreateFilmListInput {
  readonly name: string;
  readonly enabled?: boolean;
  readonly mode?: FilmListMode;
  readonly source: FilmListSource;
  readonly filters?: FilmListFilters;
  readonly caps?: FilmListCaps;
  readonly intervalMinutes?: number;
  readonly qualityProfileId?: string | null;
  readonly searchOnAdd?: boolean;
}

export interface UpdateFilmListInput {
  readonly name?: string;
  readonly enabled?: boolean;
  readonly mode?: FilmListMode;
  readonly source?: FilmListSource;
  readonly filters?: FilmListFilters;
  readonly caps?: FilmListCaps;
  readonly intervalMinutes?: number;
  readonly qualityProfileId?: string | null;
  readonly searchOnAdd?: boolean;
}

export interface FilmListCandidate {
  /** Canonical deduplication key (`tmdb:<id>`, `imdb:<tt...>`, or `title:<normalized>:<year>`). */
  readonly key: string;
  readonly title: string;
  readonly year: number | null;
  readonly imdbId: string | null;
  readonly tmdbId: number | null;
  readonly rating: number | null;
  readonly votes: number | null;
  readonly runtimeMinutes: number | null;
  readonly sourceUrl: string | null;
}

export interface FilmListPreviewItem {
  readonly candidate: FilmListCandidate;
  readonly decision: FilmListDecisionKind;
  readonly reasons: readonly string[];
}

export interface FilmListPreviewResult {
  readonly fetchedAt: string;
  readonly sourceUrl: string;
  readonly totalFetched: number;
  readonly matched: readonly FilmListPreviewItem[];
  readonly filtered: readonly FilmListPreviewItem[];
  readonly alreadyInLibrary: readonly FilmListPreviewItem[];
  readonly alreadyManaged: readonly FilmListPreviewItem[];
  readonly duplicates: readonly FilmListPreviewItem[];
  readonly dismissed: readonly FilmListPreviewItem[];
  readonly alreadyAdded: readonly FilmListPreviewItem[];
  readonly capped: readonly FilmListPreviewItem[];
}

export interface FilmListReviewItem {
  readonly id: string;
  readonly listId: string;
  readonly listName: string;
  readonly candidate: FilmListCandidate;
  readonly status: FilmListReviewStatus;
  readonly queuedAt: string;
  readonly decidedAt: string | null;
  readonly managedMovieId: string | null;
  readonly error: string | null;
}

export interface FilmListRunRecord {
  readonly id: string;
  readonly listId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly status: "ok" | "error";
  readonly mode: FilmListMode;
  readonly fetchedCount: number;
  readonly matchedCount: number;
  readonly addedCount: number;
  readonly queuedCount: number;
  readonly skippedCount: number;
  readonly cappedCount: number;
  readonly error: string | null;
}
