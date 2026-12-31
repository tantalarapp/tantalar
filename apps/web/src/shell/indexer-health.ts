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
  readonly reason: "hour" | "day" | "provider" | "window" | null;
};
type LimitedIndexer = Pick<IndexerRecord, "name" | "enabled"> & {
  readonly searchModes?: IndexerRecord["searchModes"];
  readonly allowance?: Allowance;
};
export type PausedIndexer = { readonly name: string; readonly reason: NonNullable<Allowance["reason"]>; readonly recoverAt: string | null };
type HealthLink = { readonly href: string; readonly label: string; readonly note: string };

const POLL_MS = 30_000;
// Air dates and new files change this slowly. A saved monitoring change refreshes it at once, by its key.
const BACKLOG_POLL_MS = 60_000;

const INDEXERS = { queryKey: ["admin", "indexers"], queryFn: () => api.indexers(), retry: false } as const;
const BACKLOG = { queryKey: ["admin", "media", "managed", "backlog"], queryFn: () => api.seriesBacklogs(), retry: false } as const;

/** Enabled indexers that Tantalar does not search now. A pause whose end passed is over. */
export function pausedIndexers(indexers: readonly LimitedIndexer[], now = serverNow()): PausedIndexer[] {
  return indexers.flatMap(({ name, enabled, searchModes, allowance }) => {
    if (!enabled || !allowance?.reason) return [];
    const { reason, recoverAt } = allowance;
    // The hourly and daily allowances count automatic searches only.
    if ((reason === "hour" || reason === "day") && searchModes?.automatic === false) return [];
    if (recoverAt && Date.parse(recoverAt) <= now) return [];
    return [{ name, reason, recoverAt }];
  });
}

/** The next read: the normal poll, or just after the first pause ends. */
export function indexerPollMs(indexers: readonly LimitedIndexer[], now = serverNow()): number {
  const ends = pausedIndexers(indexers, now).flatMap(({ recoverAt }) => recoverAt ? [Date.parse(recoverAt) - now + 1_000] : []);
  return Math.min(POLL_MS, ...ends);
}

/** `poll` is for the navigation, which is on every Control page. Overview and System Health read the same cache. */
export function useIndexerHealth({ poll = false } = {}) {
  const indexers = useQuery({ ...INDEXERS,
    // The end of a pause depends on the clock, so each read renders again, also when the answer is the same.
    notifyOnChangeProps: ["data", "dataUpdatedAt", "errorUpdatedAt"],
    refetchInterval: poll ? (query) => indexerPollMs(query.state.data?.indexers ?? []) : false });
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
  hour: "It reached its hourly limit for automatic searches.",
  day: "It reached its daily limit for automatic searches.",
  provider: "The indexer refused more requests.",
  window: "It reached the search limit in its settings.",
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
  const cause = "Searches for episodes that already aired use up your indexers' limits.";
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
