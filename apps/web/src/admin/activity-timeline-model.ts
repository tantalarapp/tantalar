import { ACTIVITY_CATEGORIES, classifyActivity, type ActivityCategory, type ActivityTimeline } from "@tantalar/contracts";
import type { TrajectoryEvent } from "../api";

/** Ranges, buckets and labels for the activity timeline. Pure functions, so tests can fix the clock. */

const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
/** Zooming stops here: the list below the timeline separates events in the same second. */
export const MIN_ZOOM = 10 * SECOND;

/** Milliseconds, with an exclusive end. */
export interface Period { readonly from: number; readonly to: number }
export interface Selection extends Period { readonly category?: ActivityCategory }

export interface TimelineBar extends Period { readonly category: ActivityCategory; readonly count: number }
export interface TimelineLane { readonly category: ActivityCategory; readonly bars: readonly TimelineBar[] }

/** Whole buckets, so a bar at either end always shows its full count. */
export function liveRange(now: number, minutes: number, bucketMs: number): Period {
  return {
    from: Math.floor((now - minutes * MINUTE) / bucketMs) * bucketMs,
    to: (Math.floor(now / bucketMs) + 1) * bucketMs,
  };
}

/** Stored counts plus the events that arrived after the server counted. */
export function timelineLanes(
  timeline: ActivityTimeline,
  live: readonly TrajectoryEvent[],
  range: Period,
  category?: ActivityCategory,
): TimelineLane[] {
  const counted = Date.parse(timeline.to);
  const origin = Date.parse(timeline.from);
  const lanes = new Map<ActivityCategory, Map<number, number>>();
  const add = (at: number, name: ActivityCategory, count: number) => {
    if (at < range.from || at >= range.to || (category && name !== category)) return;
    const slot = origin + Math.floor((at - origin) / timeline.bucketMs) * timeline.bucketMs;
    const lane = lanes.get(name) ?? new Map<number, number>();
    lane.set(slot, (lane.get(slot) ?? 0) + count);
    lanes.set(name, lane);
  };
  for (const bucket of timeline.buckets) add(Date.parse(bucket.at), bucket.category, bucket.count);
  for (const event of live) {
    const at = Date.parse(event.occurredAt);
    if (at >= counted) add(at, classifyActivity(event.type), 1);
  }
  return ACTIVITY_CATEGORIES.flatMap(name => {
    const lane = lanes.get(name);
    if (!lane) return [];
    const bars = [...lane].sort(([a], [b]) => a - b)
      .map(([from, count]) => ({ category: name, from, to: Math.min(range.to, from + timeline.bucketMs), count }));
    return [{ category: name, bars }];
  });
}

export function totalOf(lanes: readonly TimelineLane[], period?: Period): number {
  return lanes.reduce((sum, lane) => sum + lane.bars.reduce((count, bar) =>
    count + (!period || (bar.from >= period.from && bar.from < period.to) ? bar.count : 0), 0), 0);
}

/** The buckets between two points of the plot, given as fractions of its width. */
export function periodBetween(a: number, b: number, range: Period, bucketMs: number): Period {
  const buckets = (part: number) => Math.min(1, Math.max(0, part)) * (range.to - range.from) / bucketMs;
  const last = Math.ceil((range.to - range.from) / bucketMs) - 1;
  const first = Math.min(last, Math.floor(buckets(Math.min(a, b))));
  const end = Math.max(first + 1, Math.ceil(buckets(Math.max(a, b))));
  return { from: range.from + first * bucketMs, to: Math.min(range.to, range.from + end * bucketMs) };
}

/** The range after zooming in, or null when it cannot get smaller. */
export function zoomPeriod(selection: Period, range: Period): Period | null {
  const length = Math.max(MIN_ZOOM, selection.to - selection.from);
  if (length >= range.to - range.from) return null;
  const from = Math.floor((selection.from + selection.to - length) / 2 / SECOND) * SECOND;
  return { from, to: from + length };
}

const TICKS = [2, 5, 10, 15, 30].map(n => n * SECOND)
  .concat([1, 2, 5, 10, 15, 30].map(n => n * MINUTE), [1, 2, 3, 4, 6, 12, 24].map(n => n * HOUR));

export interface AxisTick { readonly at: number; readonly label: string; readonly day: boolean }

/** Round local times. Midnight shows the date, because a 24-hour range covers two days. */
export function axisTicks(range: Period, most: number): AxisTick[] {
  const length = range.to - range.from;
  const step = TICKS.find(size => length / size <= most) ?? TICKS.at(-1)!;
  const times: number[] = [];
  if (step < HOUR) {
    for (let at = Math.ceil(range.from / step) * step; at < range.to; at += step) times.push(at);
  } else {
    // Local calendar hours keep the ticks round across a clock change.
    const first = new Date(range.from);
    for (let hour = 0; ; hour += step / HOUR) {
      const at = new Date(first.getFullYear(), first.getMonth(), first.getDate(), hour).getTime();
      if (at >= range.to) break;
      if (at >= range.from && at !== times.at(-1)) times.push(at);
    }
  }
  return times.map(at => {
    const date = new Date(at);
    const day = date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0;
    return { at, day, label: day ? dayLabel(at) : clockLabel(at, step < MINUTE) };
  });
}

export function dayLabel(at: number): string {
  return new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });
}

export function clockLabel(at: number, seconds = false): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });
}

/** "24 Dec, 13:45 to 14:00", or a date on each side when the period crosses midnight. */
export function periodLabel(period: Period, live = false): string {
  const seconds = period.from % MINUTE !== 0 || period.to % MINUTE !== 0;
  const start = `${dayLabel(period.from)}, ${clockLabel(period.from, seconds)}`;
  if (live) return `${start} to now`;
  const sameDay = new Date(period.from).toDateString() === new Date(period.to).toDateString();
  return `${start} to ${sameDay ? "" : `${dayLabel(period.to)}, `}${clockLabel(period.to, seconds)}`;
}

export function eventCount(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "event" : "events"}`;
}
