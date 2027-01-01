import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type IndexerRecord, type SeriesBacklog } from "../src/api";
import { ControlNavigation } from "../src/shell/ControlSurface";
import { useNavActivity } from "../src/shell/ActivityIndicator";
import { OverviewDashboard, SystemHealthDashboard } from "../src/shell/HealthViews";
import { backlogActions, indexerPollMs, pausedIndexerActions, pausedIndexers } from "../src/shell/indexer-health";

const NOW = new Date(2026, 5, 10, 14, 0).getTime();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const indexer = (name: string, reason: string | null, recoverAt: string | null = null, over: object = {}) => ({
  id: name, name, enabled: true, searchModes: { interactive: true, automatic: true }, allowance: { remainingWindow: null, reason, recoverAt }, ...over,
}) as unknown as IndexerRecord;
const backlog = (name: string, missing: number, monitorMode: SeriesBacklog["monitorMode"] = "all"): SeriesBacklog => ({ seriesId: `id ${name}`, name, missing, monitorMode });

const diagnostics = {
  ready: true, plugins: [], missingCapabilities: [], unavailable: [], recentIncidents: [], eventCount: 1,
  versions: { tantalar: { version: "0.1.0", label: "0.1.0", channel: "alpha" }, node: "v22", platform: "linux", arch: "x64" },
  resources: { uptimeSeconds: 60, startedAt: at(-1), process: { rssBytes: 1, heapUsedBytes: 1 }, host: { totalMemoryBytes: 2, freeMemoryBytes: 1, usedMemoryBytes: 1, loadAverage: [0.1] } },
  storage: { dataVolume: { totalBytes: 2, usedBytes: 1, freeBytes: 1, unavailableReason: null } },
  libraries: { configured: 1, enabled: 1, byKind: { movie: 0, series: 1, mixed: 0 }, catalog: { files: 1, items: 1, movies: 0, series: 1, mixed: 0 }, unavailableReason: null, lastScanAt: at(-60) },
  work: { queue: { queued: 0, downloading: 0, paused: 0, failed: 0 }, activeStreams: 0, activeTranscodes: 0, playbackStarts: 0 },
  capabilities: { indexerMounted: true, downloadClientMounted: true, torrentEngineMounted: true, usenetEngineMounted: true, vpnMounted: true },
  transcoder: { ffmpegAvailable: true }, network: { vpnCapabilityMounted: true },
};

const indexers = vi.fn();
const backlogs = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) });
  // Each request that a test does not name stays open.
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.spyOn(api, "diagnostics").mockResolvedValue(diagnostics as never);
  vi.spyOn(api, "jobAttention").mockResolvedValue({ jobs: { failed: 0, warnings: 0 }, scans: { failed: 0, warnings: 0 }, issues: [] });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0 });
  vi.spyOn(api, "indexers").mockImplementation(async () => ({ indexers: indexers() }));
  vi.spyOn(api, "seriesBacklogs").mockImplementation(async () => ({ series: backlogs() }));
  indexers.mockReset().mockReturnValue([]);
  backlogs.mockReset().mockReturnValue([]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function Page({ health }: { health?: boolean }) {
  return <>
    <ControlNavigation area="overview" activity={useNavActivity()} onNavigate={vi.fn()} />
    {health ? <SystemHealthDashboard onNavigate={vi.fn()} /> : <OverviewDashboard onNavigate={vi.fn()} />}
  </>;
}
async function mount(health = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><Page health={health} /></QueryClientProvider></MantineProvider>);
  await act(() => vi.advanceTimersByTimeAsync(20));
}

it("counts only a pause that stops searches now", () => {
  const names = (list: IndexerRecord[]) => pausedIndexers(list, NOW).map(item => item.name);
  expect(names([
    indexer("Limit", "window", at(5)), indexer("Provider", "provider"), indexer("Over", "window", at(-1)), indexer("Ready", null),
    indexer("Off", "provider", at(5), { enabled: false }), indexer("Old server", null, null, { allowance: undefined }),
    // Older servers had quotas of their own. Their pauses do not count.
    indexer("Old hour", "hour", at(5)), indexer("Old day", "day", at(5)),
    indexer("Manual refused", "provider", at(5), { searchModes: { interactive: true, automatic: false } }),
  ])).toEqual(["Limit", "Provider", "Manual refused"]);
});

it("reads again just after the first pause ends", () => {
  expect(indexerPollMs([], NOW)).toBe(30_000);
  expect(indexerPollMs([indexer("A", "window", at(5))], NOW)).toBe(30_000);
  expect(indexerPollMs([indexer("A", "window", at(5)), indexer("B", "window", at(0.1))], NOW)).toBe(7_000);
});

it("says why an indexer is paused and names the day when the pause ends on another day", () => {
  const [limit, day, provider] = pausedIndexerActions(pausedIndexers([indexer("A", "window", at(20)), indexer("B", "window", at(24 * 60)), indexer("C", "provider")], NOW), NOW);
  expect(limit!.detail).toBe("Tantalar paused searches. Account search limit reached. Searches start again automatically.");
  expect(limit!.title).toMatch(/^A is paused until 0?2:20|^A is paused until 14:20/);
  expect(day!.title).toMatch(/11/);
  expect(provider).toMatchObject({ title: "C is paused", detail: "The indexer accepts no more requests now, so Tantalar waits. Searches start again automatically." });
});

it("does not recommend a setting that the series already has", () => {
  expect(backlogActions([])).toEqual([]);
  expect(backlogActions([backlog("A", 120)])[0]!.detail).toContain("Set Monitor to Future episodes");
  expect(backlogActions([backlog("A", 120, "future")])[0]!.detail).toContain("Set Monitor to None");
  const mixed = backlogActions([backlog("A", 1200), backlog("B", 120, "future")])[0]!;
  expect(mixed).toMatchObject({ title: "2 series have a large backlog", links: [
    { href: "#/admin/media/managed/series/id%20A?section=monitoring", note: "1,200 missing episodes" },
    { note: "120 missing episodes · already set to Future episodes" },
  ] });
});

it("shows both causes on Overview and in the navigation, and clears them after recovery without a reload", async () => {
  indexers.mockReturnValue([indexer("Sample Index", "window", at(0.5)), indexer("Other Index", null)]);
  backlogs.mockReturnValue([backlog("The Morning Desk", 640)]);
  await mount();
  const tasks = within(screen.getByTestId("overview-attention"));
  expect(tasks.getByText(/^Sample Index is paused until/)).toBeTruthy();
  expect(tasks.getByRole("button", { name: "Open Indexers" })).toBeTruthy();
  expect(tasks.getByText("The Morning Desk has 640 missing episodes")).toBeTruthy();
  expect(tasks.getByRole("link", { name: "Change monitoring" }).getAttribute("href")).toBe("#/admin/media/managed/series/id%20The%20Morning%20Desk?section=monitoring");
  expect(screen.getByTestId("overview-status").textContent).toContain("Needs attention");
  expect(screen.getByRole("button", { name: "Overview, 1 warning" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Acquisition, 1 warning" })).toBeTruthy();

  indexers.mockReturnValue([indexer("Sample Index", null), indexer("Other Index", null)]);
  await act(() => vi.advanceTimersByTimeAsync(31_500));
  expect(screen.queryByText(/^Sample Index is paused/)).toBeNull();
  expect(screen.getByRole("button", { name: "Acquisition" })).toBeTruthy();
  backlogs.mockReturnValue([]);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.queryByTestId("overview-attention")).toBeNull();
  expect(screen.getByRole("button", { name: "Overview" })).toBeTruthy();
});

it("ends a pause at its time also when the server still repeats the old answer", async () => {
  indexers.mockReturnValue([indexer("Sample Index", "provider", at(0.2))]);
  await mount();
  expect(screen.getAllByText(/^Sample Index is paused/).length).toBeGreaterThan(0);
  await act(() => vi.advanceTimersByTimeAsync(14_000));
  expect(screen.queryByText(/^Sample Index is paused/)).toBeNull();
});

it("keeps the last known problems when a later read fails", async () => {
  backlogs.mockReturnValue([backlog("The Morning Desk", 640)]);
  await mount();
  vi.mocked(api.seriesBacklogs).mockRejectedValue(new Error("offline"));
  await act(() => vi.advanceTimersByTimeAsync(61_000));
  expect(within(screen.getByTestId("overview-attention")).getByText("The Morning Desk has 640 missing episodes")).toBeTruthy();
});

it.each([false, true])("links each series of several backlogs to its own monitoring (System Health: %s)", async (health) => {
  backlogs.mockReturnValue([900, 700, 500, 300, 100].map((missing, i) => backlog(`Show ${i}`, missing)));
  await mount(health);
  const list = () => screen.getAllByRole("link", { name: /^Show \d$/ }).map(link => link.getAttribute("href"));
  expect(screen.getAllByText("5 series have a large backlog").length).toBeGreaterThan(0);
  expect(list()).toHaveLength(3);
  await act(async () => screen.getByRole("button", { name: "Show 2 more" }).click());
  expect(list()).toHaveLength(5);
  expect(list()[4]).toBe("#/admin/media/managed/series/id%20Show%204?section=monitoring");
});
