import { vi } from "vitest";
import { classifyActivity, type ActivityEntry } from "@tantalar/contracts";
import type { ActivityFilters } from "../src/api";

export const activityEntry = (id: string, action: string, at: number, extra: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id: `event:${id}`, category: classifyActivity(action), source: "Event", occurredAt: new Date(at).toISOString(),
  actor: "core", action, target: "—", detail: {}, ...extra,
});

/** Answers the two activity routes from `stored`, with the same range, category and page rules as the server. */
export function mockActivity(api: { activity: ReturnType<typeof vi.fn>; activityTimeline: ReturnType<typeof vi.fn> }, stored: () => readonly ActivityEntry[]) {
  const match = (filters: ActivityFilters) => stored().filter(entry =>
    (!filters.from || entry.occurredAt >= filters.from) && (!filters.to || entry.occurredAt < filters.to)
    && (!filters.category || entry.category === filters.category)
    && (!filters.typePrefix || entry.action.startsWith(filters.typePrefix))
    && (!filters.correlationId || entry.correlationId === filters.correlationId))
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  api.activity.mockReset().mockImplementation(async (filters: ActivityFilters) => {
    const found = match(filters), page = filters.page ?? 1, size = filters.pageSize ?? 25;
    return { entries: found.slice((page - 1) * size, page * size), total: found.length, asOf: filters.asOf ?? new Date().toISOString() };
  });
  api.activityTimeline.mockReset().mockImplementation(async (filters: ActivityFilters & { minutes?: number; buckets: number }) => {
    const to = filters.to ? Date.parse(filters.to) : Date.now() + 1;
    const from = filters.from ? Date.parse(filters.from) : to - filters.minutes! * 60_000;
    const bucketMs = [1_000, 10_000, 60_000, 900_000, 3_600_000].find(size => size * filters.buckets >= to - from - 1)!;
    const start = Math.floor(from / bucketMs) * bucketMs;
    const buckets = new Map<string, { at: string; category: ActivityEntry["category"]; count: number }>();
    for (const entry of match({ ...filters, from: new Date(start).toISOString(), to: new Date(to).toISOString() })) {
      const at = new Date(Math.floor(Date.parse(entry.occurredAt) / bucketMs) * bucketMs).toISOString();
      const bucket = buckets.get(at + entry.category) ?? { at, category: entry.category, count: 0 };
      bucket.count += 1;
      buckets.set(at + entry.category, bucket);
    }
    return { from: new Date(start).toISOString(), to: new Date(to).toISOString(), bucketMs, buckets: [...buckets.values()] };
  });
}
