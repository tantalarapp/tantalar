import { describe, expect, it } from "vitest";
import type { IndexerRecord } from "../src/api";
import { formatUpcomingTime } from "../src/date";
import { describeAllowance } from "../src/shell/indexer-limits";

type Allowance = NonNullable<IndexerRecord["allowance"]>;
const limits: IndexerRecord["limits"] = { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0, automaticPerHour: 20, automaticPerDay: 400, spacingSeconds: 3, repeatHours: 24, recoveryMinutes: 60 };
const describeWith = (allowance: Partial<Allowance>, automatic = true) => describeAllowance({
  limits, searchModes: { interactive: true, automatic },
  allowance: { remainingHour: 8, remainingDay: 312, recoverAt: null, reason: null, ...allowance },
});

describe("describeAllowance", () => {
  const recoverAt = new Date(2040, 4, 6, 14, 32).toISOString();
  const time = formatUpcomingTime(recoverAt);

  it("says what is left, and leaves out a period without a limit", () => {
    expect(describeWith({})?.text).toBe("8 of 20 left per hour, 312 of 400 per day");
    expect(describeWith({ remainingHour: null })?.text).toBe("312 of 400 left per day");
    expect(describeWith({ remainingHour: null, remainingDay: null })?.text).toBe("No limit");
  });

  it("says why requests wait and when they start again", () => {
    expect(describeWith({ reason: "hour", recoverAt })?.text).toBe(`Paused until ${time}, hourly limit reached`);
    expect(describeWith({ reason: "day", recoverAt })?.text).toBe(`Paused until ${time}, daily limit reached`);
    expect(describeWith({ reason: "window", recoverAt })?.text).toBe(`All searches paused until ${time}, window full`);
    expect(describeWith({ reason: "provider", recoverAt })).toEqual({ text: `Indexer paused all searches until ${time}`, tone: "warning" });
    expect(describeWith({ reason: "provider", recoverAt: "not a time" })?.text).toBe("Indexer paused all searches");
  });

  it("shows a pause of all searches also when automatic search is off", () => {
    expect(describeWith({ reason: "hour", recoverAt }, false)?.text).toBe("Off");
    expect(describeWith({ reason: "provider", recoverAt }, false)?.text).toContain("Indexer paused all searches");
  });

  it("says nothing when the server does not count requests", () => {
    expect(describeAllowance({ limits, searchModes: { interactive: true, automatic: true } })).toBeNull();
  });
});

describe("formatUpcomingTime", () => {
  it("adds the day only when it is not today", () => {
    const today = new Date();
    const clock = (date: Date) => date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    expect(formatUpcomingTime(today)).toBe(clock(today));
    const later = new Date(2040, 4, 6, 14, 32);
    expect(formatUpcomingTime(later)).toBe(`${later.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${clock(later)}`);
    expect(formatUpcomingTime(null)).toBeNull();
  });
});
