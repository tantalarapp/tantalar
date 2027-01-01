/**
 * What managed titles hold and lack, for the filters and sorts of the list in Control. Monitoring has no
 * part in it. A title whose missing files are unknown has no values, so it is in no filter and last in each sort.
 */
import { EventTypes } from "@tantalar/contracts";
import { jsonText, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";

/** Aired episodes, and those of them without a file. Specials count apart. An episode without an air date is only `undated`. */
export type MissingEpisodes = { aired: number; episodes: number; specials: number; undated: number };

export type CoverageState = "missing" | "missing-specials" | "complete";

export interface TitleCoverage {
  readonly coverage?: readonly CoverageState[];
  /** The missing film, or the aired episodes and specials without a file. */
  readonly missingCount?: number;
  /** The part of the aired episodes that has a file, rounded down, so 100 means that nothing is missing. */
  readonly percentComplete?: number;
}

export function titleCoverage(title: { readonly kind: "movie" | "series"; readonly localFileCount: number; readonly missingFile?: boolean; readonly missingEpisodes?: MissingEpisodes }): TitleCoverage {
  if (title.kind === "movie") {
    if (title.localFileCount > 0) return { coverage: ["complete"], missingCount: 0, percentComplete: 100 };
    return title.missingFile ? { coverage: ["missing"], missingCount: 1, percentComplete: 0 } : {};
  }
  const counts = title.missingEpisodes;
  if (!counts) return {};
  const missingCount = counts.episodes + counts.specials;
  // Without episodes that aired, or with undated ones, nobody knows that the series is complete.
  if (missingCount === 0 && (counts.aired === 0 || counts.undated > 0)) return {};
  return {
    coverage: missingCount === 0 ? ["complete"] : [...counts.episodes ? ["missing" as const] : [], ...counts.specials ? ["missing-specials" as const] : []],
    missingCount,
    percentComplete: Math.floor((counts.aired - missingCount) * 100 / counts.aired),
  };
}

/**
 * When each title was added, by `<kind>:<id>`, from the events that the movies and series plugins publish for a new
 * title. The event log is append-only. A title that was removed and added again has its last date, and a title without
 * an event has none: the date of a file or of a record is not the date of the title.
 */
export async function titleAddedDates(db: Kysely<Db>): Promise<ReadonlyMap<string, string>> {
  const rows = await db.selectFrom("events").select(["type", "occurredAt", jsonText("payload")])
    .where("type", "in", [EventTypes.MovieAdded, EventTypes.SeriesAdded]).orderBy("occurredAt").execute();
  return new Map(rows.flatMap(row => {
    const { movieId, seriesId } = JSON.parse(row.payload) as { movieId?: unknown; seriesId?: unknown };
    const [kind, id] = row.type === EventTypes.MovieAdded ? ["movie", movieId] : ["series", seriesId];
    return typeof id === "string" ? [[`${kind}:${id}`, row.occurredAt] as const] : [];
  }));
}
