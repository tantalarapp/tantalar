import React, { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../src/shell/HealthViews", () => ({ OverviewDashboard: () => null, SystemHealthDashboard: () => null }));

import { ActivityIndicator, useNavActivity } from "../src/shell/ActivityIndicator";
import { ControlNavigation, navActivityCounts, navActivityWords, type ControlArea, type ControlChild } from "../src/shell/ControlSurface";
import { CollectionUserContext } from "../src/admin/DenseGrid";
import { NotificationProvider, show } from "../src/notifications";
import type { UpdateStatus } from "@tantalar/contracts";
import { api, type ActiveDownload, type JobRun } from "../src/api";

const run = (over: Partial<JobRun>): JobRun => ({
  id: "r1", jobKey: "core.library.lib1::scan", name: "Library scan", scope: "Films", state: "running", trigger: "manual",
  startedAt: "2026-12-13T11:57:00Z", finishedAt: null, durationMs: null, outcome: null, error: null, details: null, retryOf: null, ...over,
});
const download = { jobId: "d1", title: "Arrival.2160p", progressPercent: 42, sizeBytes: 0, receivedBytes: 0, etaAt: null } as unknown as ActiveDownload;

beforeEach(() => {
  vi.spyOn(api, "activePlayback").mockResolvedValue({ sessions: [] });
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) });
  vi.spyOn(api, "catalogRematch").mockResolvedValue({ state: "idle", total: 0, checked: 0, matched: 0, errors: 0 });
  vi.spyOn(api, "updates").mockResolvedValue({
    current: { version: "0.1.0", label: "0.1.0", channel: "alpha" },
    install: "docker",
    check: { enabled: true, lastCheckedAt: null, error: null },
    available: null,
    active: { streams: 0, downloads: 0 },
    progress: null,
    lastResult: null,
  });
  vi.spyOn(api, "libraryScans").mockResolvedValue({ scans: [] });
  vi.spyOn(api, "uiPreferences").mockResolvedValue({ preferences: {} });
  vi.spyOn(api, "jobAttention").mockResolvedValue({ jobs: { failed: 0, warnings: 0 }, scans: { failed: 0, warnings: 0 } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function Navigation({ area, child, collapsed }: { area: ControlArea; child?: ControlChild; collapsed?: boolean }) {
  const [route, setRoute] = useState<{ area: ControlArea; child?: ControlChild }>({ area, ...(child ? { child } : {}) });
  return <ControlNavigation area={route.area} child={route.child} collapsed={collapsed} activity={useNavActivity(route.area === "playback")}
    onNavigate={(next, nested) => setRoute({ area: next, ...(nested ? { child: nested } : {}) })} />;
}

function mount(area: ControlArea, child?: ControlChild, { header = true, collapsed = false, notices = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const body = <>{header ? <ActivityIndicator /> : null}<Navigation area={area} child={child} collapsed={collapsed} /></>;
  return render(<MantineProvider><QueryClientProvider client={client}><CollectionUserContext.Provider value="u1">
    {notices ? <NotificationProvider userId="u1" isAdmin navigate={vi.fn()}>{body}</NotificationProvider> : body}
  </CollectionUserContext.Provider></QueryClientProvider></MantineProvider>);
}

function busy() {
  const runs = vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [
    run({}),
    run({ id: "u1", jobKey: "core::upgrade-search", name: "Quality upgrade search", scope: "All" }),
    run({ id: "s1", jobKey: "core::download-sync" }),
  ], total: 3 });
  const queue = vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [download], total: 2, imports: { jobs: [], total: 1, failed: 0 } });
  return { runs, queue };
}

it("maps open work to its destinations and words it most urgent first", () => {
  const counts = (running: number, failed = 0, warnings = 0) => ({ running, failed, warnings });
  const activity = { downloads: counts(3, 2, 1), scans: counts(1, 1), jobs: counts(2, 4, 1) };
  expect(navActivityCounts(activity, "acquisition")).toEqual(counts(3, 2, 1));
  expect(navActivityCounts(activity, "acquisition", "downloads")).toEqual(counts(3, 2, 1));
  expect(navActivityCounts(activity, "acquisition", "indexers")).toEqual(counts(0));
  expect(navActivityCounts(activity, "media")).toEqual(counts(1, 1));
  expect(navActivityCounts(activity, "media", "libraries")).toEqual(counts(1, 1));
  expect(navActivityCounts(activity, "media", "managed")).toEqual(counts(0));
  expect(navActivityCounts(activity, "jobs")).toEqual(counts(2, 4, 1));
  expect(navActivityCounts(activity, "system")).toEqual(counts(0));
  expect(navActivityCounts(undefined, "jobs")).toEqual(counts(0));
  expect(navActivityWords(counts(3, 2, 1))).toBe("2 failed, 1 warning, 3 running");
  expect(navActivityWords(counts(0, 0, 2))).toBe("2 warnings");
  expect(navActivityWords(counts(0))).toBe("");
});

it("shows failures and warnings apart from running work, from the queue and the job counts", async () => {
  busy();
  vi.mocked(api.activeDownloads).mockResolvedValue({ jobs: [download], total: 2, failed: 2, spaceWait: 1, imports: { jobs: [], total: 1, failed: 1 } });
  vi.mocked(api.jobAttention).mockResolvedValue({ jobs: { failed: 2, warnings: 1 }, scans: { failed: 1, warnings: 0 } });
  const user = userEvent.setup();
  mount("acquisition", "downloads");
  const downloads = await screen.findByRole("button", { name: "Downloads, 3 failed, 1 warning, 3 running" });
  expect(downloads.getAttribute("title")).toBe("Downloads, 3 failed, 1 warning, 3 running");
  const marks = within(downloads).getByTestId("nav-activity");
  // Three solid cells, told apart by colour; the words are in the name and the title.
  expect(marks.querySelectorAll("i")).toHaveLength(3);
  expect(marks.querySelector("svg")).toBeNull();
  expect([...marks.children].map(item => [item.getAttribute("data-kind"), item.textContent])).toEqual([["failed", "3"], ["warning", "1"], ["running", "3"]]);
  expect(screen.getByRole("button", { name: "Jobs, 2 failed, 1 warning, 2 running" })).toBeTruthy();
  const kinds = (row: HTMLElement) => [...within(row).getByTestId("nav-activity").children].map(item => [item.getAttribute("data-kind"), item.textContent]);
  // A group heading, open or closed, shows only the most urgent kind beside its label. Its pages show every kind.
  const acquisition = screen.getByRole("button", { name: "Acquisition, 3 failed, 1 warning, 3 running" });
  expect(acquisition.getAttribute("aria-expanded")).toBe("true");
  expect(kinds(acquisition)).toEqual([["failed", "3"]]);
  expect(acquisition.getAttribute("title")).toBe("Acquisition, 3 failed, 1 warning, 3 running");
  const media = screen.getByRole("button", { name: "Media, 1 failed, 1 running" });
  expect(kinds(media)).toEqual([["failed", "1"]]);
  await user.click(media);
  expect(kinds(media)).toEqual([["failed", "1"]]);
  expect(kinds(screen.getByRole("button", { name: "Libraries, 1 failed, 1 running" }))).toEqual([["failed", "1"], ["running", "1"]]);
});

it("shortens counts past 99 and keeps the exact number in the name", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0 });
  vi.mocked(api.jobAttention).mockResolvedValue({ jobs: { failed: 120, warnings: 99 }, scans: { failed: 0, warnings: 0 } });
  mount("overview");
  const jobs = await screen.findByRole("button", { name: "Jobs, 120 failed, 99 warnings" });
  expect([...within(jobs).getByTestId("nav-activity").children].map(item => item.textContent)).toEqual(["99+", "99"]);
});

it("marks a destination with only a failure and no running work", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0, failed: 1, imports: { jobs: [], total: 0, failed: 0 } });
  mount("overview");
  const acquisition = await screen.findByRole("button", { name: "Acquisition, 1 failed" });
  expect(acquisition.getAttribute("data-activity")).toBe("true");
  expect(within(acquisition).getByTestId("nav-activity").textContent).toBe("1");
});

it("marks collapsed groups and their running destinations from the header's data, apart from the selection", async () => {
  const { runs, queue } = busy();
  const user = userEvent.setup();
  mount("overview");
  const acquisition = await screen.findByRole("button", { name: "Acquisition, 3 running" });
  // The group is collapsed, so only the heading carries the mark.
  expect(acquisition.getAttribute("aria-expanded")).toBe("false");
  expect(acquisition.hasAttribute("data-active")).toBe(false);
  expect(within(acquisition).getByTestId("nav-activity").textContent).toBe("3");
  expect(screen.getByRole("button", { name: "Media, 1 running" }).getAttribute("data-activity")).toBe("true");
  expect(screen.getByRole("button", { name: "Jobs, 2 running" })).toBeTruthy();
  expect(screen.getByTestId("control-nav-flows").hasAttribute("data-activity")).toBe(false);
  expect(screen.getByTestId("control-nav-overview").hasAttribute("data-activity")).toBe(false);
  // The header owns the polling. The navigation adds only the job counts.
  expect(runs).toHaveBeenCalledTimes(1);
  expect(queue).toHaveBeenCalledTimes(1);
  expect(api.jobAttention).toHaveBeenCalledTimes(1);

  // The heading only opens the group. The page stays where it was.
  await user.click(acquisition);
  expect(acquisition.getAttribute("aria-expanded")).toBe("true");
  const downloads = screen.getByRole("button", { name: "Downloads, 3 running" });
  expect(within(downloads).getByTestId("nav-activity").textContent).toBe("3");
  expect(screen.getByRole("button", { name: "Indexers" }).hasAttribute("aria-current")).toBe(false);
  expect(screen.getByTestId("control-nav-overview").getAttribute("aria-current")).toBe("page");
  expect(downloads.hasAttribute("aria-current")).toBe(false);
  await user.click(downloads);
  // Selected and running: both states show at once.
  expect(downloads.getAttribute("aria-current")).toBe("page");
  expect(downloads.getAttribute("data-activity")).toBe("true");
  await user.click(screen.getByRole("button", { name: "Media, 1 running" }));
  expect(screen.getByRole("button", { name: "Libraries, 1 running" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Discover" }).hasAttribute("data-activity")).toBe(false);
  expect(runs).toHaveBeenCalledTimes(1);
});

it("clears every mark when the work stops", async () => {
  vi.useFakeTimers();
  const { runs, queue } = busy();
  mount("acquisition", "downloads");
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(screen.getByRole("button", { name: "Downloads, 3 running" })).toBeTruthy();
  runs.mockResolvedValue({ runs: [], total: 0 });
  queue.mockResolvedValue({ jobs: [], total: 0 });
  // Only the header's own poll can bring the new data.
  await act(() => vi.advanceTimersByTimeAsync(4_500));
  expect(screen.getByTestId("activity-indicator").hasAttribute("data-idle")).toBe(true);
  expect(screen.queryAllByTestId("nav-activity")).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Downloads" }).getAttribute("aria-current")).toBe("page");
  expect(screen.getByRole("button", { name: "Acquisition" })).toBeTruthy();
});

it("shows the most urgent cell on the collapsed rail and keeps every count in the button name", async () => {
  busy();
  vi.mocked(api.jobAttention).mockResolvedValue({ jobs: { failed: 0, warnings: 1 }, scans: { failed: 0, warnings: 0 } });
  mount("system", "health", { collapsed: true });
  const acquisition = await screen.findByRole("button", { name: "Acquisition, 3 running" });
  expect(acquisition.getAttribute("title")).toBe("Acquisition, 3 running");
  expect(within(acquisition).getByTestId("nav-activity").textContent).toBe("");
  expect(within(acquisition).getByTestId("nav-activity").getAttribute("data-kind")).toBe("running");
  const jobs = await screen.findByRole("button", { name: "Jobs, 1 warning, 2 running" });
  expect(within(jobs).getByTestId("nav-activity").getAttribute("data-kind")).toBe("warning");
  expect(screen.getByRole("button", { name: "Media, 1 running" })).toBeTruthy();
  // A group on the rail opens a menu of its pages; the current page is marked there.
  expect(screen.getByRole("button", { name: "System" }).getAttribute("data-active")).toBe("true");
});

it("opens a menu of pages from a rail group and navigates only from a page", async () => {
  busy();
  const user = userEvent.setup();
  mount("system", "health", { collapsed: true });
  const acquisition = await screen.findByRole("button", { name: "Acquisition, 3 running" });
  await user.click(acquisition);
  // Mantine names the menu after its trigger, so find it through aria-controls.
  const openMenu = () => waitFor(() => {
    const menu = document.getElementById(acquisition.getAttribute("aria-controls") ?? "");
    if (!menu) throw new Error("menu is not open");
    expect(menu.getAttribute("role")).toBe("menu");
    return menu;
  });
  const menu = await openMenu();
  // Still on System: opening the group changed nothing.
  expect(screen.getByRole("button", { name: "System" }).getAttribute("data-active")).toBe("true");
  expect(acquisition.hasAttribute("data-active")).toBe(false);
  const downloads = within(menu).getByRole("menuitem", { name: "Downloads, 3 running", hidden: true });
  expect(within(downloads).getByTestId("nav-activity").textContent).toBe("3");
  await user.click(downloads);
  await waitFor(() => expect(acquisition.getAttribute("data-active")).toBe("true"));
  await user.click(acquisition);
  const reopened = await openMenu();
  expect(within(reopened).getByRole("menuitem", { name: "Downloads, 3 running", hidden: true }).getAttribute("aria-current")).toBe("page");
  // Pages without children still navigate at once.
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Overview" }));
  expect(screen.getByRole("button", { name: "Overview" }).getAttribute("aria-current")).toBe("page");
});

it("asks only for job counts without the header indicator", async () => {
  const { runs, queue } = busy();
  mount("overview", undefined, { header: false });
  await waitFor(() => expect(api.jobAttention).toHaveBeenCalledTimes(1));
  expect(runs).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
  expect(screen.queryAllByTestId("nav-activity")).toHaveLength(0);
});

it("drops the corner unread dot while work runs and keeps the unread count in the button name", async () => {
  busy();
  vi.spyOn(api, "saveUiPreferences").mockResolvedValue({ saved: true });
  vi.spyOn(api, "saveNotification").mockResolvedValue({ saved: true });
  mount("overview", undefined, { notices: true });
  await screen.findByRole("button", { name: "Activity: 5 running. Show details" });
  await waitFor(() => expect(api.uiPreferences).toHaveBeenCalled());
  await act(async () => { await Promise.resolve(); });
  act(() => { show({ key: "plugin", severity: "error", title: "Plugin failed", message: "Open Plugins." }); });
  expect(screen.getByRole("button", { name: "Activity: 5 running, 1 new message. Show details" })).toBeTruthy();
  expect(screen.queryByTestId("activity-unread")).toBeNull();
});

it("shares the automatic retry between Activity, Media and Matching without counting another scan", async () => {
  busy();
  vi.mocked(api.catalogRematch).mockResolvedValue({ state: "running", total: 800, checked: 15, matched: 3, errors: 0, stage: "library" });
  mount("media", "matching");
  expect(await screen.findByRole("button", { name: "Matching, 1 running" })).toBeTruthy();
  // Count before the slow click below: the shared poll repeats every 2 s.
  expect(api.catalogRematch).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Managed titles" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Media, 2 running" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Libraries, 1 running" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Activity: 6 running. Show details" }));
  const link = await screen.findByRole("link", { name: /Automatic matching/, hidden: true });
  expect(link.getAttribute("href")).toBe("#/admin/media/matching");
  expect(link.textContent).toContain("15 of 800");
  expect(link.textContent).toContain("Waiting for the library");
});

it("marks System and Updates as running in navigation while an update runs", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0 });
  vi.mocked(api.updates).mockResolvedValue({
    current: { version: "0.1.0", label: "0.1.0", channel: "alpha" },
    install: "docker",
    check: { enabled: true, lastCheckedAt: null, error: null },
    available: null,
    active: { streams: 0, downloads: 0 },
    progress: { state: "installing", stage: "restarting", version: "0.1.1" },
    lastResult: null,
  });
  mount("system", "updates");
  expect(await screen.findByRole("button", { name: "System, 1 running" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Updates, 1 running" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Health" }).hasAttribute("data-activity")).toBe(false);
});

const updateStatus = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({
  current: { version: "0.1.0", label: "0.1.0", channel: "alpha" },
  install: "docker",
  check: { enabled: true, lastCheckedAt: null, error: null },
  available: { version: "0.1.1", label: "0.1.1", publishedAt: "2026-12-20T10:00:00Z", notesUrl: "https://example.test/v0.1.1", installBlocked: null, notes: [] },
  active: { streams: 0, downloads: 0 }, progress: null, lastResult: null, ...over,
});

it("marks an available update on Updates while System is open and on System while it is closed", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0 });
  vi.mocked(api.updates).mockResolvedValue(updateStatus());
  mount("jobs");
  const system = await screen.findByRole("button", { name: "System, update available" });
  expect(system.getAttribute("title")).toBe("System, update available");
  expect(within(system).getByTestId("nav-activity").querySelector('[data-kind="update"] svg')).toBeTruthy();
  await userEvent.click(system);
  expect(screen.getByRole("button", { name: "System" }).hasAttribute("data-activity")).toBe(false);
  const updates = screen.getByRole("button", { name: "Updates, update available" });
  expect(within(updates).getByTestId("nav-activity").querySelector('[data-kind="update"] svg')).toBeTruthy();
  // The header owns the one lookup.
  expect(api.updates).toHaveBeenCalledTimes(1);
});

it("marks an available update on the collapsed rail and clears it when the server is up to date", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0 });
  const client = new QueryClient();
  client.setQueryData(["system-updates"], updateStatus());
  render(<MantineProvider><QueryClientProvider client={client}><Navigation area="overview" collapsed /></QueryClientProvider></MantineProvider>);
  const system = screen.getByRole("button", { name: "System, update available" });
  expect(within(system).getByTestId("nav-activity").getAttribute("data-kind")).toBe("update");
  await userEvent.click(system);
  expect(await screen.findByRole("menuitem", { name: "Updates, update available" })).toBeTruthy();
  // jsdom has no layout, so the open menu hides itself. Read the row by its id from here.
  const row = () => screen.getByTestId("control-nav-system-updates");
  // While the update installs, the running mark replaces it.
  act(() => { client.setQueryData(["system-updates"], updateStatus({ progress: { state: "installing", version: "0.1.1" } })); });
  await waitFor(() => expect(row().title).toBe("Updates, 1 running"));
  expect(row().querySelector('[data-kind="update"]')).toBeNull();
  act(() => { client.setQueryData(["system-updates"], updateStatus({ available: null })); });
  await waitFor(() => expect(row().title).toBe(""));
  expect(document.querySelector('[data-kind="update"]')).toBeNull();
  expect(api.updates).not.toHaveBeenCalled();
});

it.each([false, true])("counts active playback in Control and navigation (collapsed %s)", async collapsed => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0 });
  const session = { sessionId: "direct", title: "Daybreak", viewer: "Ari", client: "Den TV", mode: "direct",
    state: "playing", positionMs: 30000, durationMs: 120000, endedAt: null };
  const client = new QueryClient();
  const key = ["admin", "playback"];
  client.setQueryData(key, { sessions: [session, { ...session, sessionId: "old", state: "ended" }] });
  render(<MantineProvider><QueryClientProvider client={client}><CollectionUserContext.Provider value="u1">
    <ActivityIndicator playbackPage /><Navigation area="playback" collapsed={collapsed} />
  </CollectionUserContext.Provider></QueryClientProvider></MantineProvider>);
  await userEvent.click(screen.getByRole("button", { name: "Activity: 1 running. Show details" }));
  expect(screen.getByRole("button", { name: "Playback, 1 running" })).toBeTruthy();
  expect(await screen.findByText("Daybreak")).toBeTruthy();
  expect(api.activePlayback).not.toHaveBeenCalled();
  expect(screen.getByText("Ari · Den TV · Playing · 0:30 of 2:00")).toBeTruthy();
  expect(document.querySelector('[aria-label="Daybreak: playback position"]')?.getAttribute("aria-valuenow")).toBe("25");
  act(() => { client.setQueryData(key, { sessions: [{ ...session, state: "transcoding", mode: "hls" }] }); });
  expect(await screen.findByText(/Den TV · Converting/)).toBeTruthy();
  act(() => { client.setQueryData(key, { sessions: [] }); });
  expect(await screen.findByText("Nothing is running.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Playback" })).toBeTruthy();
});

it("shares one lightweight session request with navigation alongside other work", async () => {
  busy();
  vi.mocked(api.activePlayback).mockResolvedValue({ sessions: [{
    sessionId: "live", fileId: "film", title: "Daybreak", viewer: "Ari", client: "Web", network: "local",
    mode: "direct", state: "playing", positionMs: 0, durationMs: 0, startedAt: new Date().toISOString(),
    endedAt: null, closeReason: null, workerAlive: false, maxBitrateKbps: 0,
  }] });
  mount("overview");
  await userEvent.click(await screen.findByRole("button", { name: "Activity: 6 running. Show details" }));
  expect(screen.getByRole("button", { name: "Playback, 1 running" })).toBeTruthy();
  expect((await screen.findByText("Daybreak")).closest("a")?.getAttribute("href")).toBe("#/admin/playback");
  expect(api.activePlayback).toHaveBeenCalledOnce();
});
