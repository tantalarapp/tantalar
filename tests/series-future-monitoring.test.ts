import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Runs the real plugin code in this process, so that the test controls the clock and the storage.
type Handler = (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
type Plugin = { mount(ctx: unknown): Promise<void>; handlers: Record<string, Handler> };
const captured = vi.hoisted(() => ({ plugins: [] as unknown[] }));
vi.mock("@tantalar/plugin-sdk", async (original) => ({
  ...(await original() as object),
  runPlugin: (plugin: unknown) => { captured.plugins.push(plugin); },
}));

let docs: Map<string, any>;
let series: Handler;
/** Starts the plugin as a new process does: only the saved document stays. */
async function start() {
  vi.resetModules();
  captured.plugins.length = 0;
  await import("../plugins/series/src/plugin.js");
  const plugin = captured.plugins[0] as Plugin;
  await plugin.mount({ config: {}, emit: async () => {}, log: () => {}, storage: {
    get: async (key: string) => docs.has(key) ? { doc: structuredClone(docs.get(key)) } : null,
    put: async (key: string, doc: unknown) => { docs.set(key, structuredClone(doc)); },
  } });
  series = plugin.handlers["dev.tantalar.capability.automation.series"]!;
}
const wanted = async () => ((await series("wanted", {})) as { wanted: Array<{ episodeKey: string }> }).wanted.map(item => item.episodeKey);
const show = { name: "Prime Time", provider: "tmdb", externalId: "tmdb-1", monitorMode: "future", episodes: [
  { season: 1, episode: 1, airDate: "2026-12-10" }, { season: 1, episode: 2, airDate: "2026-12-24" }, { season: 1, episode: 3, airDate: "2026-12-31" }] };

beforeEach(async () => {
  docs = new Map();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-20T12:00:00Z") });
  await start();
});
afterEach(() => { vi.useRealTimers(); });

it("wants a future episode after its air date until it is acquired", async () => {
  const { seriesId } = await series("add-series", show) as { seriesId: string };
  expect(await wanted()).toEqual(["S01E02", "S01E03"]);
  // 9.30 pm in New York on the air date.
  vi.setSystemTime(new Date("2026-12-25T02:30:00Z"));
  expect(await wanted()).toEqual(["S01E02", "S01E03"]);

  // A metadata refresh, a settings change and a restart keep the date of the choice.
  await series("add-series", show);
  await series("update-series", { seriesId, monitorMode: "future" });
  await series("set-monitor-mode", { seriesId, monitorMode: "future" });
  await start();
  expect(await wanted()).toEqual(["S01E02", "S01E03"]);
  await series("mark-acquired", { seriesId, episodeKey: "S01E02" });
  expect(await wanted()).toEqual(["S01E03"]);
});

it("starts again from the day on which future is chosen again", async () => {
  const { seriesId } = await series("add-series", { ...show, monitorMode: "all" }) as { seriesId: string };
  expect(await wanted()).toEqual(["S01E01", "S01E02", "S01E03"]);
  vi.setSystemTime(new Date("2026-12-25T02:30:00Z"));
  await series("update-series", { seriesId, monitorMode: "future" });
  expect(await wanted()).toEqual(["S01E03"]);
});

it("does not want old episodes of a series that an older version saved, and keeps the start date", async () => {
  await series("add-series", show);
  delete docs.get("state").shows[0].futureFrom;
  vi.setSystemTime(new Date("2026-12-25T02:30:00Z"));
  await start();
  expect(await wanted()).toEqual(["S01E03"]);
  vi.setSystemTime(new Date("2027-01-03T12:00:00Z"));
  await start();
  expect(await wanted()).toEqual(["S01E03"]);
});

it("still wants the episodes that aired while monitoring was off", async () => {
  const { seriesId } = await series("add-series", show) as { seriesId: string };
  await series("set-monitoring", { seriesId, monitored: false });
  vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
  await start();
  await series("set-monitoring", { seriesId, monitored: true });
  expect(await wanted()).toEqual(["S01E02", "S01E03"]);
  // A new choice of "future" starts from today, also when monitoring is off.
  await series("set-monitoring", { seriesId, monitored: false });
  await series("set-monitor-mode", { seriesId, monitorMode: "future" });
  expect(await wanted()).toEqual(["S01E03"]);
});

it.each(["future", "missing", "all"])("returns to the mode %s when monitoring is turned off and on again", async (monitorMode) => {
  const { seriesId } = await series("add-series", { ...show, monitorMode }) as { seriesId: string };
  const mode = async () => (await series("get-series", { seriesId }) as { monitorMode: string }).monitorMode;
  await series("set-monitoring", { seriesId, monitored: false });
  await series("set-monitoring", { seriesId, monitored: false });
  expect([await mode(), await wanted()]).toEqual(["none", []]);
  await start();
  await series("set-monitoring", { seriesId, monitored: true });
  expect(await mode()).toBe(monitorMode);
  // Monitoring that is on already changes nothing.
  await series("set-monitoring", { seriesId, monitored: true });
  expect(await mode()).toBe(monitorMode);
  expect(await wanted()).toEqual(monitorMode === "future" ? ["S01E02", "S01E03"] : ["S01E01", "S01E02", "S01E03"]);
});

it("returns to the earlier mode also when the edit form turns monitoring off and on again", async () => {
  const { seriesId } = await series("add-series", show) as { seriesId: string };
  await series("update-series", { seriesId, monitored: false });
  expect(await wanted()).toEqual([]);
  // An episode that aired in between stays wanted.
  vi.setSystemTime(new Date("2026-12-25T02:30:00Z"));
  await series("update-series", { seriesId, monitored: true });
  expect((await series("get-series", { seriesId }) as { monitorMode: string }).monitorMode).toBe("future");
  expect(await wanted()).toEqual(["S01E02", "S01E03"]);
});

it.each([
  // 7 pm on 24 December in Los Angeles. The show of that evening counts.
  ["America/Los_Angeles", "2026-12-25T03:00:00Z", ["S01E02", "S01E03"]],
  // 9 am on 25 December in Sydney. The episode of the day before does not count.
  ["Australia/Sydney", "2026-12-24T22:00:00Z", ["S01E03"]],
])("starts Future episodes on the day of the server in %s", async (zone, now, expected) => {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    vi.setSystemTime(new Date(now));
    const { seriesId } = await series("add-series", show) as { seriesId: string };
    expect(await wanted()).toEqual(expected);
    await series("set-monitor-mode", { seriesId, monitorMode: "all" });
    await series("set-monitor-mode", { seriesId, monitorMode: "future" });
    expect(await wanted()).toEqual(expected);
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
});

it("names the air date and the minimum availability of each wanted episode", async () => {
  await series("add-series", { ...show, monitorMode: "all", minimumAvailability: "released", episodes: [...show.episodes, { season: 1, episode: 4 }] });
  expect(((await series("wanted", {})) as { wanted: Array<Record<string, unknown>> }).wanted.map(({ episodeKey, airDate, minimumAvailability }) =>
    [episodeKey, airDate, minimumAvailability])).toEqual([
    ["S01E01", "2026-12-10", "released"], ["S01E02", "2026-12-24", "released"], ["S01E03", "2026-12-31", "released"], ["S01E04", null, "released"]]);
});

it("counts the episodes without a file for each asked series, also without monitoring", async () => {
  const { seriesId } = await series("add-series", { ...show, monitorMode: "none", episodes: [
    { season: 0, episode: 1, airDate: "2026-01-01" }, { season: 0, episode: 2 },
    { season: 1, episode: 1, airDate: "2026-12-10" }, { season: 1, episode: 2, airDate: "2026-12-20" }, { season: 1, episode: 3, airDate: "2026-12-21" }, { season: 1, episode: 4 }] }) as { seriesId: string };
  const missing = async (held: object) => (await series("missing-episodes", { held }) as { series: object }).series;
  // The episode of today aired. The one of tomorrow and those without a date did not.
  expect(await missing({ [seriesId]: [] })).toEqual({ [seriesId]: { aired: 3, episodes: 2, specials: 1, undated: 1 } });
  expect(await missing({ [seriesId]: ["S00E01", "S01E01", "S01E01", "S01E02", "S01E04"], "series-unknown": [] })).toEqual({ [seriesId]: { aired: 3, episodes: 0, specials: 0, undated: 0 } });
  expect(await missing({})).toEqual({});
});

it("does not count partial and invalid air dates as missing episodes", async () => {
  const { seriesId } = await series("add-series", { ...show, episodes: [
    { season: 1, episode: 1, airDate: "2025" }, { season: 1, episode: 2, airDate: "2025-02-29" }] }) as { seriesId: string };
  expect(await series("missing-episodes", { held: { [seriesId]: [] } })).toMatchObject({
    series: { [seriesId]: { aired: 0, episodes: 0, undated: 2 } },
  });
});

it("counts only the monitored missing episodes that aired as a backlog", async () => {
  const aired = (count: number, airDate = "2026-11-01") => Array.from({ length: count }, (_, i) => ({ season: 1, episode: i + 1, airDate }));
  const backlog = async (minimum = 100) => (await series("backlog", { minimum }) as { series: Array<{ name: string; missing: number; monitorMode: string }> }).series
    .map(({ name, missing, monitorMode }) => [name, missing, monitorMode]);
  const add = async (name: string, more: object) => (await series("add-series", { name, provider: "tmdb", externalId: name, monitorMode: "all", ...more }) as { seriesId: string }).seriesId;

  const daily = await add("Daily Show", { episodes: [...aired(100), { season: 2, episode: 1, airDate: "2026-12-20" }, { season: 2, episode: 2, airDate: "2026-12-21" }, { season: 2, episode: 3 }] });
  await add("Longer Show", { episodes: aired(150) });
  await add("Shorter Show", { episodes: aired(99) });
  await add("Coming Show", { episodes: aired(150, "2027-02-01") });
  await add("Quiet Show", { episodes: aired(150), monitorMode: "none" });
  await add("Later Show", { episodes: aired(150), monitorMode: "future" });
  // The episode of today counts. The one of tomorrow and the one without a date do not.
  expect(await backlog()).toEqual([["Longer Show", 150, "all"], ["Daily Show", 101, "all"]]);

  // It stays after a restart, and ends with new files or another choice.
  await start();
  expect(await backlog()).toHaveLength(2);
  await series("mark-acquired", { seriesId: daily, episodeKey: "S01E01" });
  expect(await backlog()).toHaveLength(2);
  await series("mark-acquired", { seriesId: daily, episodeKey: "S01E02" });
  expect((await backlog()).map(([name]) => name)).toEqual(["Longer Show"]);
  await series("set-monitor-mode", { seriesId: daily, monitorMode: "future" });
  expect((await backlog(1)).map(([name, missing]) => [name, missing])).toEqual([["Longer Show", 150], ["Shorter Show", 99], ["Daily Show", 1]]);
});
