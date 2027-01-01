import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type IndexerActivity, type IndexerRecord } from "../src/api";
import { IndexersPanel } from "../src/shell/OperationsViews";
import { ControlNavigation } from "../src/shell/ControlSurface";
import { useNavActivity } from "../src/shell/ActivityIndicator";

const NOW = new Date(2026, 5, 10, 14, 0).getTime();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const clock = (minutes: number) => new Date(NOW + minutes * 60_000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
type Reason = NonNullable<IndexerRecord["allowance"]>["reason"];
const indexer = (name: string, reason: Reason = null, recoverAt: string | null = null, more: Partial<IndexerRecord> = {}): IndexerRecord => ({
  id: name, name, protocol: "newznab", baseUrl: "https://example.invalid", hasApiKey: true, priority: 1, enabled: true, categories: [], tags: [],
  searchModes: { interactive: true, automatic: true },
  limits: { maxSearchesPerWindow: 5, windowMs: 60_000, retentionDays: 0, checkNewUploads: true, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 },
  allowance: { remainingWindow: reason === "window" ? 0 : 4, reason, recoverAt },
  manualFrom: reason ? recoverAt : null, contact: { state: "ok", at: at(-3) }, ...more,
});
const quiet: IndexerActivity = { day: { automatic: 0, manual: 0, test: 0, link: 0, found: 0, empty: 0, failed: 0 }, waitingTitles: 0, recent: [] };
const indexers = vi.fn<() => IndexerRecord[]>();

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) });
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(api, "indexers").mockImplementation(async () => ({ indexers: indexers() }));
  vi.spyOn(api, "indexerActivity").mockResolvedValue(quiet);
  indexers.mockReset();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function Page() {
  return <><ControlNavigation area="acquisition" activity={useNavActivity()} onNavigate={vi.fn()} /><IndexersPanel /></>;
}
async function mount() {
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Page /></QueryClientProvider></MantineProvider>);
  await tick(50);
}
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const warning = () => screen.getByRole("status", { name: "Paused indexers" });

it("shows one warning with the pauses of the sidebar badge, also when the search hides the indexers", async () => {
  indexers.mockReturnValue([indexer("Alpha", "window", at(55)), indexer("Beta", "provider", at(10)), indexer("Gamma"), indexer("Off", "provider", at(5), { enabled: false })]);
  await mount();
  expect(screen.getByRole("button", { name: "Acquisition, 2 warnings" })).toBeTruthy();
  const rows = within(warning()).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[0]!.textContent).toContain(`Alpha is paused until ${clock(55)}`);
  expect(rows[0]!.textContent).toContain(`Tantalar paused searches. Account search limit reached (5/5 in 60 seconds). Searches by hand wait until ${clock(55)} too.`);
  expect(rows[1]!.textContent).toContain("The indexer accepts no more requests now, so Tantalar waits.");
  expect(rows[1]!.textContent).toContain(`Searches by hand wait until ${clock(10)} too.`);
  expect(within(screen.getByTestId("indexer-Alpha")).getByText(`Account search limit · Until ${clock(55)}`)).toBeTruthy();
  expect(within(screen.getByTestId("indexer-Beta")).getByText(`Limited by indexer · Until ${clock(10)}`)).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Filter indexers" }), { target: { value: "Gamma" } });
  await tick(500);
  expect(screen.queryByTestId("indexer-Alpha")).toBeNull();
  expect(within(warning()).getAllByRole("listitem")).toHaveLength(2);
});

it("removes the warning and the badge at the end of the pause, also when the server does not answer", async () => {
  indexers.mockReturnValue([indexer("Alpha", "window", at(0.2))]);
  await mount();
  expect(warning().textContent).toContain("Alpha");
  vi.mocked(api.indexers).mockRejectedValue(new Error("offline"));
  await tick(14_000);
  expect(warning().textContent).toBe("");
  expect(screen.getByRole("button", { name: "Acquisition" })).toBeTruthy();
  expect(within(screen.getByTestId("indexer-Alpha")).queryByText(/Account search limit/)).toBeNull();
});

it("opens the limit that caused the pause", async () => {
  indexers.mockReturnValue([indexer("Alpha", "window", at(5))]);
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Change limits of Alpha" }));
  await tick(50);
  expect(within(screen.getByRole("form", { name: "Edit indexer" })).getByRole("button", { name: "Account limits" }).getAttribute("aria-expanded")).toBe("true");
});

const grabLimit = (reason: "limit" | "provider") => indexer("Alpha", null, null, {
  limits: { ...indexer("Alpha").limits, maxGrabsPerWindow: 25, grabWindowMs: 86_400_000 },
  grabs: { used: 25, remaining: reason === "limit" ? 0 : 5, recoverAt: at(90), reason },
});

it("warns when no grab is left, says that a search by hand is possible, and opens that limit", async () => {
  indexers.mockReturnValue([grabLimit("limit")]);
  await mount();
  const row = within(warning()).getByRole("listitem");
  expect(row.textContent).toContain(`Alpha is paused until ${clock(90)}`);
  expect(row.textContent).toContain("Tantalar paused download requests (grabs). Account grab limit reached (25/25 in 24 hours). You can still search by hand, but not download from this indexer.");
  expect(within(screen.getByTestId("indexer-Alpha")).getByText(`Account grab limit · Until ${clock(90)}`)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Change limits of Alpha" }));
  await tick(50);
  const form = within(screen.getByRole("form", { name: "Edit indexer" }));
  expect(form.getByRole("textbox", { name: "Grab limit" })).toHaveProperty("value", "25");
  expect(form.getByRole("combobox", { name: "Grab period" })).toHaveProperty("value", "86400");
});

it("shows the grabs of the period and of the last 24 hours in the activity", async () => {
  indexers.mockReturnValue([grabLimit("provider")]);
  vi.mocked(api.indexerActivity).mockResolvedValue({ ...quiet, grabs: 31 });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Activity of Alpha" }));
  await tick(50);
  const pane = within(screen.getByRole("dialog", { name: "Alpha activity" }));
  expect(pane.getByText(`Grabs limited by indexer · Until ${clock(90)}`)).toBeTruthy();
  expect(pane.getByText("Grabs, past 24 hours")).toBeTruthy();
  expect(pane.getByText("Limit of 25 reached")).toBeTruthy();
  expect(pane.getByText("Download requests (grabs)")).toBeTruthy();
  expect(pane.getByText("31")).toBeTruthy();
});

it.each([[30, 90], [90, 30]])("shows a pause by the indexer and an own limit together, whichever ends later", async (searches, grabs) => {
  indexers.mockReturnValue([{ ...grabLimit("limit"), allowance: { remainingWindow: 4, reason: "provider", recoverAt: at(searches) }, manualFrom: at(searches),
    grabs: { used: 25, remaining: 0, recoverAt: at(grabs), reason: "limit" } }]);
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Activity of Alpha" }));
  await tick(50);
  const pane = within(screen.getByRole("dialog", { name: "Alpha activity" }));
  expect(pane.getByText(`Limited by indexer · Until ${clock(searches)}`)).toBeTruthy();
  expect(pane.getByText(`Account grab limit · Until ${clock(grabs)}`)).toBeTruthy();
  expect(pane.queryAllByText(`From ${clock(grabs)}`)).toHaveLength(grabs < searches ? 1 : 0);
});

it("shows requests, outcomes, the next search and a link for each title", async () => {
  indexers.mockReturnValue([indexer("Alpha", "hour", at(55), { manualFrom: null, limits: { ...indexer("Alpha").limits, automaticPerHour: 50 }, contact: { state: "unreachable", at: at(-3) } })]);
  vi.mocked(api.indexerActivity).mockResolvedValue({
    day: { automatic: 212, manual: 4, test: 1, link: 0, found: 9, empty: 180, failed: 3 }, waitingTitles: 1,
    recent: [
      { title: "Example Show S01E02", kind: "series", id: "show", episodeKey: "S01E02", at: at(-3), automatic: true, outcome: "empty", requests: 2, retryAt: at(48 * 60) },
      { title: "Example Film", kind: "movie", id: "film", at: at(-4), automatic: true, outcome: "failed", requests: 1, retryAt: null },
      { title: "Typed", at: at(-5), automatic: false, outcome: "empty", requests: 1, retryAt: null },
    ],
  });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Activity of Alpha" }));
  await tick(50);
  const pane = within(screen.getByRole("dialog", { name: "Alpha activity" }));
  expect(pane.getByText(`No answer at ${clock(-3)}`)).toBeTruthy();
  expect(pane.getByText(`Saved hourly limit · Until ${clock(55)}`)).toBeTruthy();
  expect(pane.getByText("Available")).toBeTruthy();
  expect(pane.getByText("212")).toBeTruthy();
  expect(pane.getByText(/1 title waits/)).toBeTruthy();
  const rows = pane.getAllByRole("listitem").map(row => row.textContent);
  expect(rows[0]).toMatch(/Nothing found at .*Automatic · 2 requests.*Automatic search possible from .*12/);
  expect(rows[1]).toContain(`Automatic search possible from ${clock(55)}`);
  expect(rows[2]).not.toContain("possible");
  expect(pane.getByRole("link", { name: "Find releases for Example Show S01E02" }).getAttribute("href")).toBe("#/admin/media/releases/series/show/S01E02");
  expect(pane.queryByRole("link", { name: /Typed/ })).toBeNull();
});

it("shows the new state after a connection test", async () => {
  indexers.mockReturnValue([indexer("Alpha", null, null, { contact: { state: "unreachable", at: at(-3) } })]);
  vi.spyOn(api, "testIndexer").mockImplementation(async () => { indexers.mockReturnValue([indexer("Alpha", "window", at(-1))]); return { ok: true, detail: "" } as never; });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Activity of Alpha" }));
  await tick(50);
  const pane = within(screen.getByRole("dialog", { name: "Alpha activity" }));
  fireEvent.click(pane.getByRole("button", { name: "Test connection" }));
  await tick(50);
  expect(pane.getByText(`Answered at ${clock(-3)}`)).toBeTruthy();
  expect(api.indexerActivity).toHaveBeenCalledTimes(2);
  expect(pane.getByText(/Connection successful/).textContent).not.toContain("pause");
  fireEvent.click(pane.getByRole("button", { name: "Close indexer activity" }));
  await tick(500);
  expect(screen.queryByText(/Connection successful/)).toBeNull();
});

it("offers another try when the activity does not load", async () => {
  indexers.mockReturnValue([indexer("Alpha")]);
  vi.mocked(api.indexerActivity).mockRejectedValueOnce(new Error("offline"));
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Activity of Alpha" }));
  await tick(50);
  expect(screen.getByRole("alert").textContent).toContain("Could not load the activity.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await tick(50);
  expect(screen.getByText("Tantalar did not search this indexer yet.")).toBeTruthy();
});

it("shows no pause for an old quota of Tantalar, and the use of an account limit", async () => {
  const old = { remainingHour: 0, remainingDay: 0, remainingWindow: 4, reason: "hour", recoverAt: at(55), kept: { hour: 5, day: 100, window: 0 } } as unknown as IndexerRecord["allowance"];
  indexers.mockReturnValue([indexer("Alpha", null, null, { allowance: old })]);
  await mount();
  expect(warning().textContent).toBe("");
  expect(screen.getByRole("button", { name: "Acquisition" })).toBeTruthy();
  expect(within(screen.getByTestId("indexer-Alpha")).getByText("4 of 5 searches left in 60 seconds")).toBeTruthy();
});

it.each([
  ["ok", "On", { gap: true }, /The last check did not read every new upload/],
  ["unsupported", "Not possible with this indexer", {}, /Tantalar searches it for each title instead/],
  ["waiting", "Waits for the pause to end", {}, null],
  ["failed", "Last check failed", {}, null],
  ["pending", "On, first check in the next run", { checkedAt: null, nextAt: null }, null],
] as const)("says how the check of new uploads goes (%s)", async (state, text, more, note) => {
  indexers.mockReturnValue([indexer("Alpha")]);
  vi.mocked(api.indexerActivity).mockResolvedValue({ ...quiet, day: { ...quiet.day, feed: 41, uploads: 1312, matched: 3, grabbed: 2 }, feed: { state, checkedAt: at(-3), nextAt: at(12), gap: false, ...more } });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Activity of Alpha" }));
  await tick(50);
  const section = within(screen.getByRole("heading", { name: "New uploads" }).closest("section")!);
  expect(section.getByText(text)).toBeTruthy();
  expect(Boolean(section.queryByText("1,312"))).toBe(["ok", "waiting", "failed"].includes(state));
  expect(Boolean(section.queryByText(`From ${clock(12)}`))).toBe(["ok", "failed"].includes(state));
  if (note) expect(section.getByText(note)).toBeTruthy(); else expect(section.queryByRole("paragraph")).toBeNull();
});
