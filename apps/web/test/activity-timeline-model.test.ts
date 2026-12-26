import { describe, expect, it } from "vitest";
import {
  axisTicks, clockLabel, dayLabel, liveRange, periodBetween, periodLabel, timelineLanes, totalOf, zoomPeriod,
} from "../src/admin/activity-timeline-model";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const local = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 11, day, hour, minute, second).getTime();

describe("activity timeline model", () => {
  it("covers a live window with whole buckets", () => {
    const now = Date.parse("2026-12-24T15:27:42.500Z");
    const range = liveRange(now, 1_440, 15 * MINUTE);
    expect(new Date(range.from).toISOString()).toBe("2026-12-23T15:15:00.000Z");
    expect(new Date(range.to).toISOString()).toBe("2026-12-24T15:30:00.000Z");
  });

  it("labels a 24-hour axis with round local times and the date at midnight", () => {
    const ticks = axisTicks({ from: local(23, 15, 15), to: local(24, 15, 30) }, 10);
    expect(ticks[0]!.at).toBe(local(23, 18));
    expect(ticks.every(tick => new Date(tick.at).getMinutes() === 0)).toBe(true);
    expect(ticks.filter(tick => tick.day)).toEqual([{ at: local(24, 0), day: true, label: dayLabel(local(24, 0)) }]);
    expect(ticks.length).toBeLessThanOrEqual(10);
  });

  it("shows seconds only when the axis needs them", () => {
    expect(axisTicks({ from: local(24, 14), to: local(24, 14, 1) }, 10)[1]!.label).toBe(clockLabel(local(24, 14, 0, 10), true));
    expect(axisTicks({ from: local(24, 14), to: local(24, 15) }, 10)[1]!.label).toBe(clockLabel(local(24, 14, 10)));
  });

  it("names both dates only when a period crosses midnight", () => {
    const day = dayLabel(local(24, 12));
    expect(periodLabel({ from: local(24, 13, 45), to: local(24, 14) })).toBe(`${day}, ${clockLabel(local(24, 13, 45))} to ${clockLabel(local(24, 14))}`);
    expect(periodLabel({ from: local(23, 15), to: local(24, 14) })).toContain(`to ${day}, `);
    expect(periodLabel({ from: local(23, 15), to: local(24, 14) }, true)).toMatch(/ to now$/);
  });

  it("adds only the live events that the server did not count", () => {
    const from = Date.parse("2026-12-24T14:00:00.000Z");
    const live = (id: string, at: number) => ({ eventId: id, type: "dev.tantalar.event.download.progress", occurredAt: new Date(at).toISOString(), producer: "core", payload: {} });
    const lanes = timelineLanes(
      { from: new Date(from).toISOString(), to: new Date(from + 2 * MINUTE).toISOString(), bucketMs: MINUTE, buckets: [
        { at: new Date(from - MINUTE).toISOString(), category: "Media", count: 9 },
        { at: new Date(from).toISOString(), category: "Acquisition", count: 4 },
      ] },
      [live("counted", from + MINUTE), live("new", from + 2 * MINUTE)],
      { from, to: from + 5 * MINUTE },
    );
    expect(lanes).toHaveLength(1);
    expect(lanes[0]!.bars.map(bar => [bar.from - from, bar.count])).toEqual([[0, 4], [2 * MINUTE, 1]]);
    expect(totalOf(lanes)).toBe(5);
    expect(totalOf(lanes, { from, to: from + MINUTE })).toBe(4);
  });

  it("snaps a drag to whole buckets in both directions", () => {
    const range = { from: 0, to: 10 * MINUTE };
    expect(periodBetween(0.31, 0.12, range, MINUTE)).toEqual({ from: MINUTE, to: 4 * MINUTE });
    expect(periodBetween(-1, 0.05, range, MINUTE)).toEqual({ from: 0, to: MINUTE });
    expect(periodBetween(0.95, 2, range, MINUTE)).toEqual({ from: 9 * MINUTE, to: 10 * MINUTE });
  });

  it("keeps every bar inside a period that does not fit the bucket size", () => {
    const range = { from: 5 * MINUTE, to: 12 * MINUTE };
    const at = (minute: number) => new Date(minute * MINUTE).toISOString();
    const lanes = timelineLanes({ from: at(5), to: at(12), bucketMs: 2 * MINUTE, buckets: [
      { at: at(5), category: "Media", count: 3 }, { at: at(11), category: "Media", count: 2 },
    ] }, [], range);
    expect(lanes[0]!.bars.map(bar => [bar.from / MINUTE, bar.to / MINUTE, bar.count])).toEqual([[5, 7, 3], [11, 12, 2]]);
    expect(periodBetween(0, 0.1, range, 2 * MINUTE)).toEqual({ from: 5 * MINUTE, to: 7 * MINUTE });
    expect(periodBetween(1, 1, range, 2 * MINUTE)).toEqual({ from: 11 * MINUTE, to: 12 * MINUTE });
  });

  it("stops zooming at ten seconds", () => {
    expect(zoomPeriod({ from: HOUR, to: HOUR + 15 * MINUTE }, { from: 0, to: 24 * HOUR })).toEqual({ from: HOUR, to: HOUR + 15 * MINUTE });
    expect(zoomPeriod({ from: HOUR, to: HOUR + 1_000 }, { from: HOUR, to: HOUR + MINUTE })).toEqual({ from: HOUR - 5_000, to: HOUR + 5_000 });
    expect(zoomPeriod({ from: 0, to: 1_000 }, { from: 0, to: 10_000 })).toBeNull();
  });
});
