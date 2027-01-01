import { describe, expect, it } from "vitest";
import type { IndexerRecord } from "../src/api";
import { formatUpcomingTime } from "../src/date";
import { describeAllowance, describeConnection, describeManual, pauseCause, savedTiming, timingToSave } from "../src/shell/indexer-limits";

type Allowance = NonNullable<IndexerRecord["allowance"]>;
const limits: IndexerRecord["limits"] = { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0, checkNewUploads: true, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 };
const indexer = (allowance?: Partial<Allowance>, more: Partial<IndexerRecord> = {}): IndexerRecord => ({
  id: "example", name: "Example", protocol: "newznab", baseUrl: "https://example.invalid", hasApiKey: true, priority: 1, enabled: true, categories: [], tags: [],
  limits, searchModes: { interactive: true, automatic: true },
  ...(allowance ? { allowance: { remainingWindow: null, recoverAt: null, reason: null, ...allowance } } : {}), ...more,
});
const manualOnly = { searchModes: { interactive: true, automatic: false } };
const recoverAt = new Date(2040, 4, 6, 14, 32).toISOString();
const time = formatUpcomingTime(recoverAt);

describe("describeAllowance", () => {
  it("says what is left of an account limit, and names no limit without one", () => {
    expect(describeAllowance(indexer({}))?.text).toBe("Ready");
    expect(describeAllowance(indexer({ remainingWindow: 988 }, { limits: { ...limits, maxSearchesPerWindow: 1_000, windowMs: 86_400_000 } }))?.text).toBe("988 of 1,000 searches left in 24 hours");
  });

  it.each([["window", "Account search limit"], ["provider", "Limited by indexer"]] as const)(
    "shows the cause and the end of a pause together (%s)", (reason, cause) => {
      expect(describeAllowance(indexer({ reason, recoverAt }))).toEqual({ text: `${cause} · Until ${time}`, tone: "warning" });
      expect(describeAllowance(indexer({ reason }))?.text).toBe(`${cause} · Paused`);
      expect(describeAllowance(indexer({ reason, recoverAt: "not a time" }))?.text).toBe(`${cause} · Paused`);
    });

  it("does not show a pause after its end", () => {
    expect(describeAllowance(indexer({ reason: "window", recoverAt: new Date(Date.now() - 1_000).toISOString() }))?.text).toBe("Ready");
  });

  it("shows a pause of all searches also when automatic search is off", () => {
    expect(describeAllowance(indexer({}, manualOnly))?.text).toBe("Off");
    expect(describeAllowance(indexer({ reason: "provider", recoverAt }, manualOnly))?.text).toBe(`Limited by indexer · Until ${time}`);
    expect(describeAllowance(indexer({ reason: "provider", recoverAt }, { enabled: false }))?.text).toBe("Off");
  });

  it.each(["hour", "day"])("ignores a pause by an old quota of Tantalar (%s)", (reason) => {
    const old = indexer({ reason: reason as never, recoverAt, ...{ remainingHour: 0, remainingDay: 0, kept: { hour: 5, day: 100, window: 0 } } });
    expect(describeAllowance(old)).toEqual({ text: "Ready", tone: "neutral" });
  });

  it("shows a limit that a person entered in an older version", () => {
    const own = { limits: { ...limits, automaticPerHour: 50 } };
    expect(describeAllowance(indexer({ remainingHour: 8 }, own))?.text).toBe("8 of 50 automatic requests left in 1 hour");
    expect(describeAllowance(indexer({ remainingHour: 0, reason: "hour", recoverAt }, own))).toEqual({ text: `Saved hourly limit · Until ${time}`, tone: "warning" });
    expect(describeAllowance(indexer({ remainingHour: 0, reason: "hour", recoverAt }, { ...own, ...manualOnly }))?.text).toBe("Off");
    expect(pauseCause(indexer({}, own), "hour")).toBe("Tantalar paused automatic searches. Saved hourly limit reached (50/50 in 1 hour).");
  });

  it("says nothing when the server does not count requests", () => {
    expect(describeAllowance(indexer())).toBeNull();
  });
});

it("says if a search by hand is possible now", () => {
  expect(describeManual(indexer({}, { manualFrom: null }))).toEqual({ text: "You can still search by hand.", possible: true });
  expect(describeManual(indexer({ reason: "provider", recoverAt }, { manualFrom: recoverAt }))).toEqual({ text: `Searches by hand wait until ${time} too.`, possible: false });
  expect(describeManual(indexer({}, { searchModes: { interactive: false, automatic: true } })).possible).toBe(false);
});

it("separates the connection from the limits", () => {
  const text = (state: NonNullable<IndexerRecord["contact"]>["state"]) => describeConnection(indexer({}, { contact: { state, at: recoverAt } }));
  expect(text("ok")).toEqual({ text: `Answered at ${time}`, tone: "neutral" });
  expect(text("limited")).toEqual({ text: `Answered at ${time}`, tone: "neutral" });
  expect(text("unreachable")).toEqual({ text: `No answer at ${time}`, tone: "warning" });
  expect(text("auth_failed")?.text).toBe(`API key refused at ${time}`);
  expect(text("failed")?.text).toBe(`Request failed at ${time}`);
  expect(describeConnection(indexer({}, { contact: null }))?.text).toBe("No requests yet");
  expect(describeConnection(indexer({}, { contact: null, hasApiKey: false }))?.text).toBe("No API key saved");
  expect(describeConnection(indexer({}))).toBeNull();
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

it("names who stopped the requests first", () => {
  const record = indexer({}, { limits: { ...limits, maxSearchesPerWindow: 1_000, windowMs: 3_600_000, maxGrabsPerWindow: 25, grabWindowMs: 86_400_000 } });
  expect(pauseCause(record, "window")).toBe("Tantalar paused searches. Account search limit reached (1,000/1,000 in 1 hour).");
  expect(pauseCause(record, "grabs")).toBe("Tantalar paused download requests (grabs). Account grab limit reached (25/25 in 24 hours).");
  for (const reason of ["provider", "grabs-refused"] as const) expect(pauseCause(record, reason)).toMatch(/^The indexer accepts no more .* now, so Tantalar waits\.$/);
});

it("fills an empty timing field with its initial value, and keeps a saved one", () => {
  expect(savedTiming()).toEqual({ spacingSeconds: 3, repeatHours: 24, recoveryMinutes: 60 });
  expect(timingToSave({ ...savedTiming({ spacingSeconds: 5 }), repeatHours: "", recoveryMinutes: 2_000_000 })).toEqual({ spacingSeconds: 5, repeatHours: 24, recoveryMinutes: 1_000_000 });
});
