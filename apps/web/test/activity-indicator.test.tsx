import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ActivityIndicator, MediaActivityIndicator, ageLabel, downloadKind, elapsedLabel, jobRow, playbackDetail, playbackKind, quickCancelPrompted, scanDetail, summarizeActivity } from "../src/shell/ActivityIndicator";
import { CollectionUserContext } from "../src/admin/DenseGrid";
import { NotificationProvider, show } from "../src/notifications";
import { api, type DownloadJob, type JobRun, type ViewerPlaybackSession } from "../src/api";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const run = (over: Partial<JobRun>): JobRun => ({
  id: "r1", jobKey: "core.library.lib1::scan", name: "Library scan", scope: "Films", state: "running", trigger: "manual",
  startedAt: "2026-12-13T11:57:00Z", finishedAt: null, durationMs: null, outcome: null, error: null, details: null, retryOf: null, ...over,
});
const download = (over: Partial<DownloadJob>) => ({
  jobId: "d1", itemKey: "m1", title: "Arrival.2160p", source: "torrent", state: "downloading", status: "downloading", progressPercent: 42,
  sizeBytes: 8 * 1024 ** 3, receivedBytes: 3.4 * 1024 ** 3, etaAt: "2026-12-13T12:12:00Z", warnings: [], retryCount: 0, priority: 0,
  failureReason: null, removed: false, importHandoffPath: "/downloads/secret/Release.2160p.mkv", correlationId: null,
  createdAt: "2026-12-13T11:00:00Z", updatedAt: "2026-12-13T12:00:00Z", media: { title: "Arrival", kind: "movie" }, ...over,
}) as DownloadJob;

beforeEach(() => {
  vi.spyOn(api, "activePlayback").mockResolvedValue({ sessions: [] });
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
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("counts each running job once and leaves out housekeeping and very new scheduled runs", () => {
  const summary = summarizeActivity([
    run({}),
    run({ id: "r0", startedAt: "2026-12-13T11:50:00Z" }),
    run({ id: "s1", jobKey: "core::download-sync", name: "Download and import reconciliation" }),
    run({ id: "s2", jobKey: "core::history-cleanup" }),
    run({ id: "w1", jobKey: "core::wanted-search", name: "Missing media search", trigger: "scheduled", startedAt: "2026-12-13T11:59:59Z" }),
    run({ id: "u1", jobKey: "core::upgrade-search", name: "Quality upgrade search", trigger: "scheduled", startedAt: "2026-12-13T11:40:00Z" }),
    run({ id: "done", jobKey: "core::backup", state: "succeeded" }),
  ], [download({})], 3, NOW);
  expect(summary.jobs.map(job => job.jobKey)).toEqual(["core.library.lib1::scan", "core::upgrade-search"]);
  expect(summary.jobs[0]!.libraryId).toBe("lib1");
  expect(summary.jobs[1]!.libraryId).toBeNull();
  expect(summary.downloadTotal).toBe(3);
  expect(summary.count).toBe(5);
});

it("writes elapsed time and scan progress from real counts only", () => {
  expect(elapsedLabel("2026-12-13T11:59:30Z", NOW)).toBe("Started just now");
  expect(elapsedLabel("2026-12-13T11:57:00Z", NOW)).toBe("Running for 3 min");
  expect(elapsedLabel("2026-12-13T10:30:00Z", NOW)).toBe("Running for 1 h 30 min");
  expect(elapsedLabel("2026-12-13T12:05:00Z", NOW)).toBe("Started just now");
  expect(scanDetail({ phase: "discovering", found: 1200, checked: 0, total: null })).toEqual({ text: "Finding files · 1,200 found", percent: null });
  expect(scanDetail({ phase: "cataloguing", found: 400, checked: 100, total: 400 })).toEqual({ text: "25% · 100 of 400 files checked", percent: 25 });
  expect(scanDetail(undefined)).toBeNull();
});

// jsdom has no layout, so Mantine marks the dropdown detached and hides it. Playwright checks real visibility.
function mount(links?: boolean, userId: string | null = "u1", withProvider = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const indicator = <ActivityIndicator {...(links === false ? { links } : {})} />;
  return render(<MantineProvider><QueryClientProvider client={client}><CollectionUserContext.Provider value={userId}>
    {withProvider ? <NotificationProvider userId={userId} isAdmin navigate={vi.fn()}>{indicator}</NotificationProvider> : indicator}
  </CollectionUserContext.Provider></QueryClientProvider></MantineProvider>);
}
// A hidden element has an empty name, so a role query by name works only until Mantine hides the dropdown.
async function findPanel() {
  const panel = await screen.findByTestId("activity-panel");
  expect(panel.getAttribute("role")).toBe("dialog");
  expect(document.getElementById(panel.getAttribute("aria-labelledby")!)?.textContent).toBe("Activity");
  return panel;
}
const idle = () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [run({ jobKey: "core::download-sync" })], total: 1 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0 });
};
const preferences = (stored: Record<string, unknown> = {}) => {
  vi.spyOn(api, "uiPreferences").mockResolvedValue({ preferences: stored });
  return vi.spyOn(api, "saveUiPreferences").mockResolvedValue({ saved: true });
};

it("keeps a still square in the header while idle", async () => {
  idle();
  preferences();
  mount();
  const trigger = await screen.findByRole("button", { name: "Activity: nothing running. Show details" });
  expect(trigger.hasAttribute("data-idle")).toBe(true);
  expect(trigger.textContent).toBe("");
  expect(screen.getByRole("status").textContent).toBe("");
});

it("shows an import after the download finishes without offering quick cancellation", async () => {
  idle();
  preferences();
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0, imports: { total: 1, failed: 0, jobs: [
    { jobId: "copy", title: "Elf Me", status: "importing", importProgress: { phase: "copying", bytes: 42, totalBytes: 100, bytesPerSecond: 50 } },
  ] } });
  mount();
  await userEvent.setup().click(await screen.findByRole("button", { name: /Activity: 1 running/ }));
  expect(await screen.findByText("Copying · 42% · 2 s left")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Cancel/i, hidden: true })).toBeNull();
});

it("opens live details with links, and hides links and file paths in Setup", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [run({})], total: 1 });
  vi.spyOn(api, "libraryScans").mockResolvedValue({ scans: [] });
  preferences();
  const queue = vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [download({})], total: 1 });
  const user = userEvent.setup();
  mount();
  const trigger = await screen.findByRole("button", { name: "Activity: 2 running. Show details" });
  expect(trigger.hasAttribute("data-idle")).toBe(false);
  expect(queue).toHaveBeenCalledOnce();
  expect(screen.getByRole("status").textContent).toBe("Activity: 2 running");
  await user.click(trigger);
  const panel = await findPanel();
  expect(panel.textContent).toContain("Running now");
  expect(panel.textContent).toContain("Scanning library Films");
  expect(panel.textContent).toContain("Running for");
  expect(panel.textContent).toContain("Arrival");
  expect(panel.textContent).toContain("42% · 3.4 GB of 8.0 GB");
  expect(panel.textContent).not.toContain("/downloads");
  expect((await screen.findByRole("link", { name: /Scanning library Films/, hidden: true })).getAttribute("href")).toBe("#/admin/media/libraries");
  expect((await screen.findByRole("link", { name: /Arrival/, hidden: true })).getAttribute("href")).toBe("#/admin/acquisition/downloads");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
  expect(document.activeElement).toBe(trigger);
  cleanup();

  mount(false, null);
  await user.click(await screen.findByRole("button", { name: /Activity: 2 running/ }));
  await findPanel();
  expect(screen.queryAllByRole("link", { hidden: true })).toHaveLength(0);
  // Without a signed-in account there is nowhere to remember the first-use dialog.
  expect(screen.queryByRole("button", { name: /Cancel download/, hidden: true })).toBeNull();
});

it("asks once before the first quick cancel, even when the dialog closes, and never deletes files", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [download({}), download({ jobId: "d2", title: "Heat.1080p" })], total: 2 });
  const save = preferences();
  let release!: () => void;
  const action = vi.spyOn(api, "queueAction").mockImplementation(() => new Promise(resolve => { release = () => resolve({ removed: true, dataFilesDeleted: false }); }));
  const user = userEvent.setup();
  mount();
  await user.click(await screen.findByRole("button", { name: /Activity: 2 running/ }));
  const cancel = await screen.findByRole("button", { name: "Cancel download Arrival.2160p", hidden: true });
  await waitFor(() => expect((cancel as HTMLButtonElement).disabled).toBe(false));
  await user.click(cancel);
  const dialog = await screen.findByRole("dialog", { name: "Cancel this download?" });
  expect(dialog.textContent).toContain("Arrival.2160p");
  expect(dialog.textContent).toContain("Data already downloaded stays on disk");
  expect(dialog.textContent).toContain("Tantalar asks only this once");
  expect(save).toHaveBeenCalledWith("u1", { activity: { quickCancelPromptedAt: expect.any(String) } });
  // Closing the dialog keeps the download.
  await user.click(screen.getByRole("button", { name: "Close and keep downloading" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Cancel this download?" })).toBeNull());
  expect(action).not.toHaveBeenCalled();
  // The panel stays open, and later clicks cancel at once without a second dialog.
  const second = screen.getByRole("button", { name: "Cancel download Heat.1080p", hidden: true });
  await user.click(second);
  await user.click(second);
  expect(screen.queryByRole("dialog", { name: "Cancel this download?" })).toBeNull();
  expect(action).toHaveBeenCalledTimes(1);
  expect(action).toHaveBeenCalledWith("d2", "remove", { deleteDataFiles: false, expectedState: "downloading" });
  expect(screen.getByRole("button", { name: "Cancelling Heat.1080p", hidden: true })).toBeTruthy();
  await act(async () => release());
  expect(save).toHaveBeenCalledTimes(1);
});

it("cancels at once for an account that was already asked, and shows a failure beside its download", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [download({})], total: 1 });
  const save = preferences({ activity: { quickCancelPromptedAt: "2026-12-15T10:00:00Z" } });
  const action = vi.spyOn(api, "queueAction").mockRejectedValue(new Error("This download is no longer downloading. Open Downloads to see its state."));
  const user = userEvent.setup();
  mount();
  await user.click(await screen.findByRole("button", { name: /Activity: 1 running/ }));
  const cancel = await screen.findByRole("button", { name: "Cancel download Arrival.2160p", hidden: true });
  await waitFor(() => expect((cancel as HTMLButtonElement).disabled).toBe(false));
  await user.click(cancel);
  expect(screen.queryByRole("dialog", { name: "Cancel this download?" })).toBeNull();
  expect(action).toHaveBeenCalledWith("d1", "remove", { deleteDataFiles: false, expectedState: "downloading" });
  expect((await screen.findByRole("alert", { hidden: true })).textContent).toContain("no longer downloading");
  expect(screen.getByTestId("activity-panel").textContent).toContain("Arrival.2160p");
  expect(save).not.toHaveBeenCalled();
});

it("lists recent messages with a static unread mark that clears when the panel opens", async () => {
  idle();
  preferences();
  const user = userEvent.setup();
  mount(true, "u1", true);
  const trigger = await screen.findByRole("button", { name: "Activity: nothing running. Show details" });
  await waitFor(() => expect(api.uiPreferences).toHaveBeenCalled());
  vi.spyOn(api, "saveNotification").mockResolvedValue({ saved: true });
  await act(async () => { await Promise.resolve(); });
  act(() => { show({ key: "indexer", severity: "success", title: "Indexers", message: "Example Indexer is reachable." }); });
  act(() => { show({ key: "plugin", severity: "error", title: "Plugin failed", message: "Open Plugins for recovery actions.", route: { name: "admin", area: "extensions" }, actionLabel: "Open Plugins" }); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Activity: nothing running, 2 new messages. Show details" })).toBe(trigger);
  expect(screen.getByTestId("activity-unread").getAttribute("data-severity")).toBe("error");
  await user.click(trigger);
  const panel = await findPanel();
  expect(panel.textContent).toContain("Nothing is running.");
  expect(panel.textContent).toContain("Example Indexer is reachable.");
  expect(panel.textContent).toContain("Open Plugins");
  await waitFor(() => expect(screen.queryByTestId("activity-unread")).toBeNull());
});

it("dismisses one message or all of them, keeps running work, and moves focus to the next control", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [download({})], total: 1 });
  preferences();
  const user = userEvent.setup();
  mount(true, "u1", true);
  await waitFor(() => expect(api.uiPreferences).toHaveBeenCalled());
  const save = vi.spyOn(api, "saveNotification").mockResolvedValue({ saved: true });
  await act(async () => { await Promise.resolve(); });
  act(() => { show({ key: "a", severity: "success", title: "First" }); });
  act(() => { show({ key: "b", severity: "warning", title: "Second" }); });
  act(() => { show({ key: "c", severity: "error", title: "Third" }); });
  await user.click(await screen.findByRole("button", { name: /Activity: 1 running/ }));
  const panel = await screen.findByTestId("activity-panel");
  const list = () => [...panel.querySelectorAll(".tantalar-activity__message-title")].map(node => node.textContent?.replace(/^\w+: /, ""));
  expect(list()).toEqual(["Third", "Second", "First"]);

  // The middle message: focus moves to the next one.
  await user.click(screen.getByRole("button", { name: "Dismiss message: Second", hidden: true }));
  expect(list()).toEqual(["Third", "First"]);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Dismiss message: First", hidden: true }));
  expect(panel.textContent).toContain("Dismissed Second.");
  // The last message: focus moves to the one before.
  await user.keyboard("{Enter}");
  expect(list()).toEqual(["Third"]);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Dismiss message: Third", hidden: true }));

  act(() => { show({ key: "d", severity: "success", title: "Fourth" }); });
  await user.click(screen.getByRole("button", { name: "Dismiss all messages", hidden: true }));
  expect(list()).toEqual([]);
  expect(document.activeElement?.textContent).toBe("Messages");
  expect(panel.textContent).toContain("Dismissed messages stay in history.");
  expect(screen.queryByRole("button", { name: "Dismiss all messages", hidden: true })).toBeNull();
  // Running work stays in the panel.
  expect(panel.textContent).toContain("Arrival.2160p");
  await waitFor(() => expect(save).toHaveBeenCalledTimes(4));
});

it("keeps the last visible slot focused and announces repeat titles as the list shrinks", async () => {
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [], total: 0 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ jobs: [], total: 0 });
  preferences();
  const user = userEvent.setup();
  mount(true, "u1", true);
  await waitFor(() => expect(api.uiPreferences).toHaveBeenCalled());
  vi.spyOn(api, "saveNotification").mockResolvedValue({ saved: true });
  await act(async () => { await Promise.resolve(); });
  for (const key of ["a", "b", "c", "d", "e", "f"]) {
    act(() => { show({ key, severity: "error", title: key === "a" || key === "b" ? "Failed" : key }); });
  }
  await user.click(await screen.findByRole("button", { name: /Activity: nothing running/ }));
  const panel = await screen.findByTestId("activity-panel");
  const failed = () => screen.getByRole("button", { name: "Dismiss message: Failed", hidden: true });
  await user.click(failed());
  expect(document.activeElement).toBe(failed());
  expect(panel.textContent).toContain("Dismissed Failed. 5 messages left.");
  await user.keyboard("{Enter}");
  expect(panel.textContent).toContain("Dismissed Failed. 4 messages left.");
});

it("remembers the first quick cancel per account and writes message ages", () => {
  expect(quickCancelPrompted(undefined)).toBe(false);
  expect(quickCancelPrompted({ activity: {} })).toBe(false);
  expect(quickCancelPrompted({ activity: { quickCancelPromptedAt: "2026-12-15T10:00:00Z" } })).toBe(true);
  expect(ageLabel("2026-12-13T11:59:30Z", NOW)).toBe("Just now");
  expect(ageLabel("2026-12-13T11:55:00Z", NOW)).toBe("5 min ago");
  expect(ageLabel("2026-12-13T09:00:00Z", NOW)).toBe("3 h ago");
});

it("gives each kind of work an accurate label, and unknown work a general one", () => {
  const job = (jobKey: string, name = "Job name", scope = "Films") => { const row = jobRow({ jobKey, name, scope }); return [row.kind.label, row.title, row.scope]; };
  expect(job("core.library.lib1::scan")).toEqual(["Scanning library", "Films", null]);
  expect(job("core.library.lib1::rename")).toEqual(["Renaming files", "Films", null]);
  expect(job("core.library.lib1::auto-rename")).toEqual(["Renaming files", "Films", null]);
  expect(job("core.library.lib1::recycle-cleanup")).toEqual(["Cleaning recycle bin", "Films", null]);
  expect(job("core.library.lib1::metadata-refresh")).toEqual(["Refreshing metadata", "Films", null]);
  expect(job("core::wanted-search")).toEqual(["Searching", "Missing media", "Films"]);
  expect(job("core::release-feed")).toEqual(["Checking", "New uploads", "Films"]);
  expect(job("core::upgrade-search")).toEqual(["Searching", "Quality upgrades", "Films"]);
  expect(job("core::film-lists-sync")).toEqual(["Syncing", "Film lists", "Films"]);
  expect(job("core::update-check")).toEqual(["Checking for updates", "Tantalar", "Films"]);
  expect(job("core::backup")).toEqual(["Backing up", "Configuration", "Films"]);
  expect(job("dev.tantalar.plugin.flows::flow-1", "Flow: Tidy up")).toEqual(["Running flow", "Tidy up", null]);
  expect(job("core.library.lib1::new-work")).toEqual(["Running job", "Job name", "Films"]);
  expect(job("dev.example.plugin::sweep")).toEqual(["Running job", "Job name", "Films"]);

  expect(["playing", "transcoding", "waiting", "paused", "buffering"].map(state => playbackKind(state).label))
    .toEqual(["Playing", "Playing", "Starting playback", "Paused", "Playback"]);
  const phase = (value: string) => downloadKind({ activity: { phase: value as "verifying", elapsedMs: 0 } }).label;
  expect(["verifying", "repairing", "extracting", "waiting", "joining"].map(phase)).toEqual(["Verifying", "Repairing", "Extracting", "Waiting", "Processing download"]);
  expect(downloadKind({}).label).toBe("Downloading");
});

it("labels mixed work once per row, colours playback and downloads, and shows a bar only for known progress", async () => {
  vi.mocked(api.activePlayback).mockResolvedValue({ sessions: [{ sessionId: "s1", fileId: "f1", title: "Heat", viewer: "Ari", client: "Den TV",
    state: "playing", mode: "direct", positionMs: 30_000, durationMs: 120_000 }] } as unknown as Awaited<ReturnType<typeof api.activePlayback>>);
  vi.mocked(api.catalogRematch).mockResolvedValue({ state: "running", total: 20, checked: 5, matched: 1, errors: 0 });
  vi.spyOn(api, "libraryScans").mockResolvedValue({ scans: [] });
  vi.spyOn(api, "jobRuns").mockResolvedValue({ runs: [run({}),
    run({ id: "r2", jobKey: "core.library.lib1::rename", name: "Rename files", progress: { done: 3, total: 12 } }),
    run({ id: "r3", jobKey: "core::wanted-search", name: "Missing media search", scope: "Monitored movies and episodes" })], total: 3 });
  vi.spyOn(api, "activeDownloads").mockResolvedValue({ total: 3, jobs: [download({}),
    download({ jobId: "d2", title: "Repair.One", activity: { phase: "repairing", elapsedMs: 5_000, percent: 12 } }),
    download({ jobId: "d3", title: "Extract.One", activity: { phase: "extracting", elapsedMs: 5_000 } })],
    imports: { total: 2, failed: 0, jobs: [
      { jobId: "i1", title: "Import.One", status: "importing", importProgress: { phase: "verifying", bytes: 1, totalBytes: 2, bytesPerSecond: 0 } },
      { jobId: "i2", title: "Import.Two", status: "awaiting_import" }] } });
  preferences();
  mount(true, "u1", true);
  await waitFor(() => expect(api.uiPreferences).toHaveBeenCalled());
  vi.spyOn(api, "saveNotification").mockResolvedValue({ saved: true });
  await act(async () => { await Promise.resolve(); });
  act(() => { show({ key: "bad", severity: "error", title: "Plugin failed" }); });
  await userEvent.setup().click(await screen.findByRole("button", { name: /Activity: 10 running/ }));
  const panel = await findPanel();
  const rows = [...panel.querySelectorAll<HTMLElement>(".tantalar-activity__item")].map(row => [
    row.querySelector(".tantalar-activity__kind")!.textContent, row.querySelector(".tantalar-activity__row-title")!.textContent,
    row.dataset.tone ?? null, row.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") ?? null,
  ]);
  expect(rows).toEqual([
    ["Playing", "Heat", "playback", "25"],
    ["Automatic matching", "Unmatched files", null, "25"],
    ["Scanning library", "Films", null, null],
    ["Renaming files", "Films", null, "25"],
    ["Searching", "Missing media", null, null],
    ["Importing", "Import.One", null, "50"],
    ["Waiting to import", "Import.Two", null, null],
    ["Downloading", "Arrival.2160p", "download", "42"],
    ["Repairing", "Repair.One", "download", "12"],
    ["Extracting", "Extract.One", "download", null],
  ]);
  expect(panel.querySelectorAll(".tantalar-activity__kind svg[aria-hidden='true']")).toHaveLength(10);
  expect(panel.textContent!.match(/Playing/g)).toHaveLength(1);
  expect(panel.textContent).toContain("3 of 12");
  expect(screen.getAllByRole("button", { name: /^Cancel download/, hidden: true })).toHaveLength(3);
  // A message keeps its own severity and takes no activity colour.
  const message = panel.querySelector<HTMLElement>(".tantalar-activity__message")!;
  expect([message.dataset.severity, message.dataset.tone]).toEqual(["error", undefined]);
});

const session = (over: Partial<ViewerPlaybackSession>): ViewerPlaybackSession => ({
  sessionId: "s1", fileId: "f/1", title: "Arrival", mode: "direct", state: "playing",
  positionMs: 754_000, durationMs: 6_960_000, startedAt: "2026-12-13T11:40:00Z", ...over,
});

it("words playback from the player's reported position", () => {
  expect(playbackDetail(session({}))).toEqual({ text: "12:34 of 1:56:00", percent: expect.closeTo(10.83, 1) });
  expect(playbackDetail(session({ state: "transcoding", mode: "hls" })).text).toBe("Converting · 12:34 of 1:56:00");
  expect(playbackDetail(session({ state: "waiting", durationMs: 0 }))).toEqual({ text: "", percent: null });
});

it("shows the viewer's playback sessions as Media jobs and never asks for Control activity", async () => {
  const jobs = vi.spyOn(api, "jobRuns");
  const downloads = vi.spyOn(api, "activeDownloads");
  const mine = vi.spyOn(api, "viewerPlaybackSessions").mockResolvedValue({ sessions: [session({}), session({ sessionId: "s2", fileId: "f2", title: "Heat", state: "transcoding", mode: "hls" })] });
  const user = userEvent.setup();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><CollectionUserContext.Provider value="viewer-1">
    <NotificationProvider userId="viewer-1" isAdmin={false} navigate={vi.fn()} surface="media"><MediaActivityIndicator /></NotificationProvider>
  </CollectionUserContext.Provider></QueryClientProvider></MantineProvider>);
  const trigger = await screen.findByRole("button", { name: "Activity: 2 running. Show details" });
  await user.click(trigger);
  const panel = await findPanel();
  expect(panel.textContent).toContain("Playing Arrival 12:34 of 1:56:00");
  expect(panel.textContent).toContain("Converting");
  expect((await screen.findByRole("link", { name: /Arrival/, hidden: true })).getAttribute("href")).toBe("#/title/f%2F1");
  expect((await screen.findByRole("link", { name: "View all notifications", hidden: true })).getAttribute("href")).toBe("#/preferences");
  expect(mine).toHaveBeenCalled();
  expect(api.catalogRematch).not.toHaveBeenCalled();
  expect(jobs).not.toHaveBeenCalled();
  expect(downloads).not.toHaveBeenCalled();
  // Media lists messages here, so a notice never covers the player.
  act(() => { show({ key: "fav", severity: "success", title: "Added to Favourites" }); });
  expect(screen.queryByRole("button", { name: "Dismiss Added to Favourites" })).toBeNull();
  expect(panel.textContent).toContain("Added to Favourites");
});

it("says nothing is playing when the viewer has no session", async () => {
  vi.spyOn(api, "viewerPlaybackSessions").mockResolvedValue({ sessions: [] });
  const user = userEvent.setup();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><CollectionUserContext.Provider value="viewer-1">
    <MediaActivityIndicator />
  </CollectionUserContext.Provider></QueryClientProvider></MantineProvider>);
  await user.click(await screen.findByRole("button", { name: "Activity: nothing running. Show details" }));
  expect((await screen.findByTestId("activity-panel")).textContent).toContain("Nothing is playing.");
});

it("names the engine phase of a download instead of bytes and an estimate", async () => {
  const { downloadDetail } = await import("../src/shell/ActivityIndicator");
  const job = { jobId: "elf", title: "Elf Me", progressPercent: 96, receivedBytes: 960, sizeBytes: 1000, etaAt: null };
  expect(downloadDetail({ ...job, activity: { phase: "repairing", step: "scanning", elapsedMs: 125_000, percent: 12.9 } })).toBe("12% · 2 min elapsed");
  expect(downloadDetail({ ...job, activity: { phase: "verifying", elapsedMs: 5_000 } })).toBe("5 s elapsed");
  expect(downloadDetail({ ...job, progressPercent: 0, receivedBytes: 0, articles: { checked: 4900, total: 5200, missing: 4900 } }))
    .toBe("0% · 0 B of 1000 B · 4,900 / 5,200 checked, 4,900 missing");
});

it("lists a running series match in Media and counts it as running work", async () => {
  vi.spyOn(api, "viewerPlaybackSessions").mockResolvedValue({ sessions: [] });
  let finish!: (value: unknown) => void;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { SERIES_MATCH_KEY } = await import("../src/media/series-match");
  const job = { fileId: "house-1", files: [], candidate: { kind: "series", provider: "tmdb", externalId: "1408", title: "House", overview: "" }, managed: undefined, count: 150 };
  void client.getMutationCache().build(client, { mutationKey: SERIES_MATCH_KEY, mutationFn: () => new Promise(resolve => { finish = resolve; }) }).execute(job);
  const user = userEvent.setup();
  render(<MantineProvider><QueryClientProvider client={client}><CollectionUserContext.Provider value="viewer-1">
    <MediaActivityIndicator />
  </CollectionUserContext.Provider></QueryClientProvider></MantineProvider>);
  await user.click(await screen.findByRole("button", { name: "Activity: 1 running. Show details" }));
  const row = await screen.findByRole("link", { name: /^Matching House 150 files/ });
  expect(row.getAttribute("href")).toBe("#/title/house-1");
  expect(row.textContent).toContain("Started just now");
  await act(async () => { finish({}); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Activity: nothing running. Show details" })).toBeTruthy());
});

it("reports automatic matching in Media for administrators and announces completion", async () => {
  vi.spyOn(api, "viewerPlaybackSessions").mockResolvedValue({ sessions: [] });
  const result = { total: 20, checked: 7, matched: 3, errors: 0 };
  vi.mocked(api.catalogRematch).mockResolvedValue({ ...result, state: "running", stage: "metadata", retryAt: Date.now() + 42000, waitReason: "budget" });
  const client = new QueryClient();
  render(<MantineProvider><QueryClientProvider client={client}><CollectionUserContext.Provider value="admin">
    <NotificationProvider userId="admin" isAdmin navigate={vi.fn()} surface="media"><MediaActivityIndicator isAdmin /></NotificationProvider>
  </CollectionUserContext.Provider></QueryClientProvider></MantineProvider>);
  await userEvent.click(await screen.findByRole("button", { name: "Activity: 1 running. Show details" }));
  const panel = await screen.findByTestId("activity-panel");
  expect(panel.textContent).toMatch(/Tantalar request budget · Retrying in 4[0-2] s/);
  vi.mocked(api.catalogRematch).mockResolvedValue({ ...result, checked: 20, state: "completed" });
  await act(() => client.invalidateQueries({ queryKey: ["admin", "catalog", "rematch"] }));
  await waitFor(() => expect(panel.textContent).toContain("Automatic matching finished"));
  expect(panel.textContent).toContain("3 of 20 files matched");
});

it("shows a running system update as active work in Control Activity with percentage and link", async () => {
  idle();
  preferences();
  vi.mocked(api.updates).mockResolvedValue({
    current: { version: "0.1.0", label: "0.1.0 Alpha", channel: "alpha" },
    install: "docker",
    check: { enabled: true, lastCheckedAt: "2026-12-29T13:00:00Z", error: null },
    available: {
      version: "0.1.1",
      label: "0.1.1 Alpha",
      publishedAt: "2026-12-29T12:00:00Z",
      notes: [],
      notesUrl: "https://example.test/v0.1.1",
      installBlocked: null,
      dockerManaged: true,
    },
    active: { streams: 0, downloads: 0 },
    progress: { state: "downloading", stage: "downloading", version: "0.1.1", percent: 50, detail: "4 of 8 layers" },
    lastResult: null,
  });
  const user = userEvent.setup();
  mount();
  const trigger = await screen.findByRole("button", { name: "Activity: 1 running. Show details" });
  expect(trigger.hasAttribute("data-idle")).toBe(false);
  await user.click(trigger);
  const panel = await findPanel();
  expect(panel.textContent).toContain("Updating Tantalar 0.1.1 Alpha");
  expect(panel.textContent).toContain("Downloading image · 45%");
  expect(panel.textContent).toContain("4 of 8 layers");
  const link = await screen.findByRole("link", { name: /Updating Tantalar 0\.1\.1 Alpha/, hidden: true });
  expect(link.getAttribute("href")).toBe("#/admin/system/updates");
});

it("clears background update progress and announces completion once even when updates refetch fails", async () => {
  vi.useFakeTimers();
  idle();
  preferences();
  vi.spyOn(api, "saveNotification").mockResolvedValue({ saved: true });
  const versionSpy = vi.spyOn(api, "version").mockResolvedValue({ version: "0.1.1", label: "0.1.1 Alpha" } as Awaited<ReturnType<typeof api.version>>);
  vi.mocked(api.updates)
    .mockResolvedValueOnce({
      current: { version: "0.1.0", label: "0.1.0 Alpha", channel: "alpha" },
      install: "docker",
      check: { enabled: true, lastCheckedAt: "2026-12-29T13:00:00Z", error: null },
      available: null,
      active: { streams: 0, downloads: 0 },
      progress: { state: "installing", stage: "restarting", version: "0.1.1" },
      lastResult: null,
    })
    .mockRejectedValue(new Error("temporary failure"));
  window.sessionStorage.removeItem("tantalar:update-completed");
  mount(true, "u1", true);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByRole("button", { name: /Activity: 1 running/ })).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(2_100));
  expect(versionSpy).toHaveBeenCalled();
  expect(screen.getByRole("button", { name: /Activity: nothing running, 1 new message/ })).toBeTruthy();
  expect(window.sessionStorage.getItem("tantalar:update-completed")).toBeNull();
});
