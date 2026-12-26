import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { ActivityCategory, ActivityEntry } from "@tantalar/contracts";
import { api, type ActivityFilters } from "../api";
import { useLiveEventFeed } from "../live-event-feed";
import { initialExplorerQuery, type ExplorerQuery, type GridLayout } from "./DenseGrid";
import { liveRange, timelineLanes, zoomPeriod, type Period, type Selection } from "./activity-timeline-model";

export type TimelineWindowMinutes = 5 | 15 | 30 | 360 | 1_440;

/** Count again before the feed drops events: it keeps the newest 1,000. */
const RECOUNT_AFTER = 500;
const EXPORT_PAGE = 500;

const iso = (period: Period) => ({ from: new Date(period.from).toISOString(), to: new Date(period.to).toISOString() });

/** Every entry that matches, up to `most`, from one snapshot. */
export async function readAllActivity(filters: ActivityFilters, most: number, signal?: AbortSignal): Promise<{ entries: ActivityEntry[]; total: number }> {
  const entries: ActivityEntry[] = [];
  let asOf = filters.asOf;
  for (let page = 1; ; page++) {
    const result = await api.activity({ ...filters, page, pageSize: EXPORT_PAGE, ...(asOf ? { asOf } : {}) }, { signal });
    asOf = result.asOf;
    entries.push(...result.entries);
    if (entries.length >= Math.min(most, result.total) || result.entries.length === 0) return { entries: entries.slice(0, most), total: result.total };
  }
}

/**
 * The timeline and the table of Audit and Trace. The server counts the timeline and
 * pages the table, so neither depends on how many entries the browser holds.
 */
export function useActivityLog({ typePrefix, subject, correlationId, audit = false, category, bucketCount, layout, sortKeys = {} }: {
  readonly typePrefix?: string;
  readonly subject?: string;
  readonly correlationId?: string;
  readonly audit?: boolean;
  readonly category?: ActivityCategory;
  readonly bucketCount: number;
  readonly layout: GridLayout;
  /** Column ids that differ from the stored field they show. */
  readonly sortKeys?: Readonly<Record<string, string>>;
}) {
  const [minutes, setMinutes] = useState<TimelineWindowMinutes>(1_440);
  const [zooms, setZooms] = useState<readonly Period[]>([]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [{ query: gridQuery, key: gridKey }, setGrid] = useState<{ query: ExplorerQuery; key?: string }>(() => ({ query: {
    ...initialExplorerQuery, sort: layout.sorting?.[0]?.id ?? "", desc: layout.sorting?.[0]?.desc ?? false,
  } }));
  const zoom = zooms.at(-1);
  const scope: ActivityFilters = {
    ...(typePrefix ? { typePrefix } : {}),
    ...(subject ? { subject } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(audit ? { audit } : {}),
  };
  const feed = useLiveEventFeed({
    ...(typePrefix ? { typePrefix } : {}),
    ...(subject ? { subject } : {}),
    ...(correlationId ? { correlationId } : {}),
  });

  const liveEvents = useMemo(
    () => typePrefix ? feed.events.filter(event => event.type.startsWith(typePrefix)) : feed.events,
    [feed.events, typePrefix],
  );

  // Live events exist only while the page is open, so opening it always counts again.
  const timeline = useQuery({
    queryKey: ["admin", "activity-timeline", scope, zoom ?? minutes, bucketCount],
    queryFn: ({ signal }) => api.activityTimeline({ ...scope, ...(zoom ? iso(zoom) : { minutes }), buckets: bucketCount }, { signal }),
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const recount = timeline.refetch;
  // The feed does not replay what it missed before it connected.
  useEffect(() => {
    if (feed.status === "live") void recount();
  }, [feed.status, recount]);
  const counted = timeline.data ? Date.parse(timeline.data.to) : 0;
  const uncounted = liveEvents.filter(event => Date.parse(event.occurredAt) >= counted).length;
  useEffect(() => {
    if (counted && uncounted >= RECOUNT_AFTER) void recount();
  }, [counted, uncounted >= RECOUNT_AFTER, recount]);

  // Move the live window with the server clock.
  const [clock, setClock] = useState(Date.now);
  const bucketMs = timeline.data?.bucketMs ?? 60_000;
  const step = Math.min(15_000, Math.max(1_000, bucketMs / 4));
  useEffect(() => {
    if (zoom) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), step);
    return () => window.clearInterval(timer);
  }, [zoom, step]);
  const range = useMemo<Period>(() => {
    if (zoom) return zoom;
    const newest = liveEvents[0] ? Date.parse(liveEvents[0].occurredAt) : 0;
    const now = Math.max(counted ? counted - 1 + Math.max(0, clock - timeline.dataUpdatedAt) : clock, newest);
    return liveRange(now, minutes, bucketMs);
  }, [zoom, minutes, bucketMs, counted, clock, timeline.dataUpdatedAt, liveEvents]);
  const lanes = useMemo(
    () => timeline.data ? timelineLanes(timeline.data, liveEvents, range, category) : [],
    [timeline.data, liveEvents, range, category],
  );

  const period = selection ?? zoom;
  const listCategory = selection?.category ?? category;
  const listFilters: ActivityFilters = {
    ...scope,
    ...(period ? iso(period) : {}),
    ...(listCategory ? { category: listCategory } : {}),
    ...(gridQuery.search ? { search: gridQuery.search } : {}),
    ...(gridQuery.sort ? { sort: sortKeys[gridQuery.sort] ?? gridQuery.sort, desc: gridQuery.desc } : {}),
  };
  const snapshotKey = JSON.stringify([scope, period, listCategory]);
  // The grid returns to page one a moment after the key changes. Do not read its old page until then.
  const page = gridKey === snapshotKey ? gridQuery.page : 1;
  const snapshot = useRef<{ key: string; asOf?: string }>({ key: snapshotKey });
  const asOf = () => snapshot.current.key === snapshotKey ? snapshot.current.asOf : undefined;
  const list = useQuery({
    queryKey: ["admin", "activity", listFilters, page, gridQuery.pageSize],
    queryFn: async ({ signal }) => {
      const at = asOf();
      const result = await api.activity({ ...listFilters, page, pageSize: gridQuery.pageSize, ...(at ? { asOf: at } : {}) }, { signal });
      snapshot.current = { key: snapshotKey, asOf: result.asOf };
      return result;
    },
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    retry: false,
  });

  return {
    minutes, zoomed: Boolean(zoom), selection, range, bucketMs, lanes, live: feed, timeline, list,
    listLoading: list.isPending || list.isPlaceholderData,
    listKey: snapshotKey,
    setGridQuery: (query: ExplorerQuery) => setGrid({ query, key: snapshotKey }),
    select: setSelection,
    setMinutes: (next: TimelineWindowMinutes) => { setMinutes(next); setZooms([]); setSelection(null); },
    zoomIn: () => {
      const next = selection && zoomPeriod(selection, range);
      if (!next) return;
      setZooms(current => [...current, next]);
      setSelection(null);
    },
    zoomOut: () => { setZooms(current => current.slice(0, -1)); setSelection(null); },
    resetZoom: () => { setZooms([]); setSelection(null); },
    refresh: () => {
      snapshot.current = { key: snapshotKey };
      void timeline.refetch();
      void list.refetch();
    },
    readAll: (most: number) => {
      const at = asOf();
      return readAllActivity({ ...listFilters, ...(at ? { asOf: at } : {}) }, most);
    },
  };
}

export type ActivityLog = ReturnType<typeof useActivityLog>;
