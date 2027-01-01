/**
 * Two causes of stopped or slow automatic searches: a paused indexer, and a
 * monitored series with a large backlog. Both come from server state, so a
 * reload shows them again and a recovery removes them.
 */
import { useQuery } from "@tanstack/react-query";
import { api, type IndexerRecord, type SeriesBacklog } from "../api";
import { serverNow } from "../server-clock";
import { managedTitleHref } from "./control-routes";

/** Absent from an older server. */
type Allowance = {
  readonly recoverAt: string | null;
  readonly reason: "provider" | "window" | "hour" | "day" | null;
};
type LimitedIndexer = Pick<IndexerRecord, "id" | "name" | "enabled"> & {
  readonly searchModes?: IndexerRecord["searchModes"];
  readonly limits?: Pick<IndexerRecord["limits"], "automaticPerHour" | "automaticPerDay">;
  readonly allowance?: Allowance;
  readonly grabs?: IndexerRecord["grabs"];
};
/** "window", "grabs", "hour" and "day" are the limits that a person entered for the account. "provider" and "grabs-refused" are refusals of the indexer. */
type PauseReason = NonNullable<Allowance["reason"]> | "grabs" | "grabs-refused";
export type PausedIndexer = { readonly id: string; readonly name: string; readonly reason: PauseReason; readonly recoverAt: string | null };
type HealthLink = { readonly href: string; readonly label: string; readonly note: string };

const POLL_MS = 30_000;
// Air dates and new files change this slowly. A saved monitoring change refreshes it at once, by its key.
const BACKLOG_POLL_MS = 60_000;

const INDEXERS = { queryKey: ["admin", "indexers"], queryFn: () => api.indexers(), retry: false } as const;
const BACKLOG = { queryKey: ["admin", "media", "managed", "backlog"], queryFn: () => api.seriesBacklogs(), retry: false } as const;

/**
 * Each pause of one indexer now: at most one for searches and one for grabs. The one that ends last is first.
 * A pause whose end passed is over.
 */
export function pausesOf({ id, name, enabled, searchModes, limits, allowance, grabs }: LimitedIndexer, now = serverNow()): PausedIndexer[] {
  if (!enabled) return [];
  const pauses: PausedIndexer[] = [];
  // The hourly and daily limits stop automatic searches only, and only when a person entered one.
  const old = allowance?.reason === "hour" ? limits?.automaticPerHour : allowance?.reason === "day" ? limits?.automaticPerDay : undefined;
  if (allowance?.reason && (allowance.reason === "provider" || allowance.reason === "window" || (old && searchModes?.automatic !== false))) {
    pauses.push({ id, name, reason: allowance.reason, recoverAt: allowance.recoverAt });
  }
  if (grabs?.reason) pauses.push({ id, name, reason: grabs.reason === "limit" ? "grabs" : "grabs-refused", recoverAt: grabs.recoverAt });
  const end = ({ recoverAt }: PausedIndexer) => recoverAt ? Date.parse(recoverAt) : Infinity;
  return pauses.filter((pause) => !(end(pause) <= now)).sort((a, b) => end(b) - end(a));
}

/** Enabled indexers that automatic searches skip now. Without a grab they skip one too, so the pause that ends last counts. */
export function pausedIndexers(indexers: readonly LimitedIndexer[], now = serverNow()): PausedIndexer[] {
  return indexers.flatMap((indexer) => pausesOf(indexer, now).slice(0, 1));
}

/** The pause of grabs, also when a pause of searches ends later. */
export const grabPauseNow = (indexer: LimitedIndexer, now = serverNow()): PausedIndexer | undefined =>
  pausesOf(indexer, now).find(({ reason }) => reason === "grabs" || reason === "grabs-refused");

/** The next read: the normal poll, or just after the first pause ends. */
export function indexerPollMs(indexers: readonly LimitedIndexer[], now = serverNow()): number {
  const ends = indexers.flatMap((indexer) => pausesOf(indexer, now)).flatMap(({ recoverAt }) => recoverAt ? [Date.parse(recoverAt) - now + 1_000] : []);
  return Math.min(POLL_MS, ...ends);
}

/** The sidebar badges, the health pages and the Indexers page read this one list, so they always show the same pauses. */
export function useIndexers(poll: boolean) {
  return useQuery({ ...INDEXERS,
    // The end of a pause depends on the clock, so each read renders again, also when the answer is the same.
    notifyOnChangeProps: ["data", "dataUpdatedAt", "errorUpdatedAt"],
    refetchInterval: poll ? (query) => indexerPollMs(query.state.data?.indexers ?? []) : false });
}

/** `poll` is for the navigation, which is on every Control page. Overview and System Health read the same cache. */
export function useIndexerHealth({ poll = false } = {}) {
  const indexers = useIndexers(poll);
  const backlog = useQuery({ ...BACKLOG, refetchInterval: poll ? BACKLOG_POLL_MS : false });
  return {
    paused: pausedIndexers(indexers.data?.indexers ?? []),
    backlogs: backlog.data?.series ?? [],
    refetch: () => {
      void indexers.refetch();
      void backlog.refetch();
    },
  };
}

function pauseEnd(recoverAt: string, now: number): string {
  const end = new Date(recoverAt);
  const time = end.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return end.toDateString() === new Date(now).toDateString() ? time
    : `${end.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${time}`;
}

const PAUSE_CAUSES: Record<PausedIndexer["reason"], string> = {
  provider: "The indexer accepts no more requests now, so Tantalar waits.",
  window: "Tantalar paused searches. Account search limit reached.",
  hour: "Tantalar paused automatic searches. Saved hourly limit reached.",
  day: "Tantalar paused automatic searches. Saved daily limit reached.",
  grabs: "Tantalar paused download requests (grabs). Account grab limit reached.",
  "grabs-refused": "The indexer accepts no more download requests (grabs) now, so Tantalar waits.",
};

export function pausedIndexerActions(paused: readonly PausedIndexer[], now = serverNow()) {
  return paused.map(({ name, reason, recoverAt }) => ({
    title: recoverAt ? `${name} is paused until ${pauseEnd(recoverAt, now)}` : `${name} is paused`,
    detail: `${PAUSE_CAUSES[reason]} Searches start again automatically.`,
    area: "acquisition" as const,
    child: "indexers" as const,
    label: "Open Indexers",
    tone: "degraded" as const,
  }));
}

const missingEpisodes = (count: number) => `${count.toLocaleString()} missing episodes`;

/** One task for all large backlogs. Each series keeps its own link to its monitoring settings. */
export function backlogActions(backlogs: readonly SeriesBacklog[]) {
  const first = backlogs[0];
  if (!first) return [];
  const href = (series: SeriesBacklog) => managedTitleHref("series", series.seriesId, "monitoring");
  const cause = "Each search for an episode that already aired uses a request to your indexers.";
  // A series that has this setting already cannot follow the advice.
  const allFuture = backlogs.every((series) => series.monitorMode === "future");
  const set = backlogs.length === 1 ? "Set" : "Open a series and set";
  const advice = allFuture ? `${set} Monitor to None to stop them.` : `${set} Monitor to Future episodes to search only for new ones.`;
  const shared = { area: "media" as const, child: "managed" as const, detail: `${cause} ${advice}`, label: "Change monitoring", tone: "degraded" as const };
  if (backlogs.length === 1) return [{ ...shared, title: `${first.name} has ${missingEpisodes(first.missing)}`, href: href(first) }];
  const links: HealthLink[] = backlogs.map((series) => ({ href: href(series), label: series.name,
    note: `${missingEpisodes(series.missing)}${series.monitorMode === "future" && !allFuture ? " · already set to Future episodes" : ""}` }));
  return [{ ...shared, title: `${backlogs.length.toLocaleString()} series have a large backlog`, links }];
}
