import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiMock = vi.hoisted(() => ({
  vpnStatus: vi.fn(), jobAttention: vi.fn(),
  overviewUpcomingJobs: vi.fn().mockResolvedValue({ jobs: [], available: true }),
  overviewRecentActivity: vi.fn().mockResolvedValue({ downloads: [], runs: [] }),
  diagnostics: vi.fn(), jobs: vi.fn(), storageCheck: vi.fn(), activeDownloads: vi.fn(), jobRuns: vi.fn(), playbackAdmin: vi.fn(), supportBundle: vi.fn() }));
vi.mock("../src/api", () => ({ api: apiMock }));

import { OverviewDashboard, SystemHealthDashboard, releaseHeadline } from "../src/shell/HealthViews";
import { hashFor, parseHash } from "../src/App";
import { summarizeLibraryScans } from "../src/shell/overview-scans";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

const report = {
  versions: {
    tantalar: { version: "0.0.1-alpha.0", label: "0.0.1 Alpha", channel: "alpha" },
    node: "v22.0.0",
    platform: "linux",
    arch: "x64",
  },
  ready: true,
  plugins: [{ id: "dev.tantalar.plugin.usenet-native", version: "0.0.1", state: "healthy", restarts: 0, provides: ["dev.tantalar.capability.usenet.engine"] }],
  eventCount: 227,
  missingCapabilities: [],
  resources: {
    uptimeSeconds: 90_061,
    startedAt: "2026-08-24T10:00:00.000Z",
    process: { rssBytes: 268_435_456, heapUsedBytes: 67_108_864, cpuUserSeconds: 12.5, cpuSystemSeconds: 2.5 },
    host: { totalMemoryBytes: 8_589_934_592, freeMemoryBytes: 3_221_225_472, usedMemoryBytes: 5_368_709_120, loadAverage: [0.25, 0.2, 0.15] },
  },
  storage: {
    dataVolume: { totalBytes: 1_099_511_627_776, usedBytes: 549_755_813_888, freeBytes: 549_755_813_888, unavailableReason: null },
    catalogKnownBytes: null,
    catalogKnownBytesReason: "Catalog file sizes are not stored yet.",
  },
  libraries: {
    configured: 2,
    enabled: 2,
    byKind: { movie: 1, series: 1, mixed: 0 },
    catalog: { files: 18, items: 12, movies: 7, series: 5, mixed: 0 },
    unavailableReason: null,
    lastScanAt: "2026-08-25T10:00:00.000Z",
  },
  work: {
    queue: { queued: 2, downloading: 1, paused: 0, failed: 1 },
    queueUnavailableReason: null,
    playbackStarts: 25,
    activeStreams: null,
    activeStreamsReason: "The runtime does not expose active playback sessions yet.",
    activeTranscodes: null,
    activeTranscodesReason: "The runtime does not expose active transcode sessions yet.",
  },
  capabilities: {
    indexerMounted: true,
    downloadClientMounted: true,
    torrentEngineMounted: true,
    usenetEngineMounted: true,
    vpnMounted: false,
  },
  recentIncidents: [{ id: "incident-1", type: "dev.tantalar.event.download.failed", occurredAt: "2026-08-25T11:00:00.000Z", subject: "job-1" }],
  incidentsUnavailableReason: null,
  unavailable: [],
  transcoder: { ffmpegAvailable: false },
  network: { vpnCapabilityMounted: false },
} as const;

function mount(node: React.ReactElement, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(<MantineProvider><QueryClientProvider client={client}>{node}</QueryClientProvider></MantineProvider>);
}

beforeEach(() => {
  apiMock.vpnStatus.mockReset().mockResolvedValue({ bindings: [] });
  apiMock.diagnostics.mockReset().mockResolvedValue(report);
  apiMock.jobAttention.mockReset().mockResolvedValue({ jobs: { failed: 0, warnings: 0 }, scans: { failed: 0, warnings: 0 }, issues: [] });
  apiMock.jobs.mockReset().mockResolvedValue({ items: [], total: 0 });
  apiMock.storageCheck.mockReset();
  apiMock.activeDownloads.mockReset().mockResolvedValue({ jobs: [], total: 0 });
  apiMock.jobRuns.mockReset().mockResolvedValue({ runs: [], total: 0 });
  apiMock.playbackAdmin.mockReset().mockResolvedValue({ sessions: [] });
});
afterEach(() => cleanup());

const hour = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

function scanJob(id: string, scope: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `job-${id}`, jobKey: `core.library.${id}::scan`, name: "Library scan", scope, schedule: "every 168h", defaultSchedule: "every 168h",
    enabled: 1, protected: false, manualOnly: false, registered: true, state: "enabled",
    lastRunAt: null, nextRunAt: iso(3 * hour), lockedAt: null, latestRun: null,
    ...overrides,
  };
}

function run(state: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `run-${state}`, jobKey: "core.library.movies::scan", name: "Library scan", scope: "Movies", state, trigger: "scheduled",
    startedAt: iso(-2 * hour - 60_000), finishedAt: state === "running" ? null : iso(-2 * hour), durationMs: null,
    outcome: null, error: null, details: null, retryOf: null, ...overrides,
  };
}

const healthyReport = {
  ...report,
  transcoder: { ffmpegAvailable: true },
  capabilities: { ...report.capabilities, vpnMounted: true },
  work: { ...report.work, queue: { queued: 0, downloading: 0, paused: 0, failed: 0 }, activeStreams: 0, activeTranscodes: 0 },
  recentIncidents: [],
};

describe("Control overview", () => {
  it("shows recent imports, a scheduled job and an active import independently", async () => {
    apiMock.overviewUpcomingJobs.mockResolvedValueOnce({ available: true, jobs: [
      { jobKey: "core::backup", name: "Nightly backup", scope: "System", nextRunAt: iso(hour), running: false },
    ] });
    apiMock.overviewRecentActivity.mockResolvedValueOnce({ downloads: [
      { id: "done", title: "Gremlins.1984.1080p", source: "usenet", status: "imported", progressPercent: 100, at: iso(-hour) },
    ], runs: [] });
    apiMock.activeDownloads.mockResolvedValue({ jobs: [], total: 0, imports: { total: 1, failed: 0, jobs: [
      { jobId: "copy", title: "Elf.Me.2023", status: "importing", importProgress: { phase: "copying", bytes: 42, totalBytes: 100, bytesPerSecond: 50 } },
    ] } });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);
    expect((await screen.findByTestId("overview-import-copy")).textContent).toContain("Copying · 42% · 2 s left");
    expect(await screen.findByText(/Nightly backup/)).toBeTruthy();
    expect(within(screen.getByTestId("overview-recent-activity")).getByText("Imported")).toBeTruthy();
  });

  it("shows the newest five activities and five jobs, and links each row to its own record", async () => {
    apiMock.overviewUpcomingJobs.mockResolvedValueOnce({ available: true, jobs: Array.from({ length: 6 }, (_, i) => (
      { jobKey: `core.library.lib ${i}::scan`, name: `Job ${i}`, scope: "Movies", nextRunAt: iso((i + 1) * hour), running: false })) });
    apiMock.overviewRecentActivity.mockResolvedValueOnce({
      downloads: [1, 3, 5, 7].map(i => ({ id: `d&${i}`, title: `Film.${i}.2024.1080p`, source: "usenet", status: "imported", progressPercent: 100, at: iso(-i * hour) })),
      runs: [2, 4, 6].map(i => ({ id: `r${i}`, name: `Run ${i}`, scope: "System", state: "succeeded", at: iso(-i * hour) })),
    });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);
    const hrefs = async (name: string) => within(await screen.findByRole("list", { name })).getAllByRole("link").map(link => link.getAttribute("href"));
    expect(await hrefs("Recent downloads, imports and runs")).toEqual([
      "#/admin/acquisition/downloads?download=d%261", "#/admin/jobs?tab=runs&run=r2", "#/admin/acquisition/downloads?download=d%263",
      "#/admin/jobs?tab=runs&run=r4", "#/admin/acquisition/downloads?download=d%265",
    ]);
    const jobs = await hrefs("Next scheduled jobs");
    expect(jobs).toHaveLength(5);
    expect(jobs[0]).toBe("#/admin/jobs?job=core.library.lib+0%3A%3Ascan");
    for (const href of [...jobs, "#/admin/jobs?tab=runs&run=r2", "#/admin/acquisition/downloads?download=d%261"]) {
      expect(`#${hashFor(parseHash(href!))}`).toBe(href);
    }
  });

  it("keeps a year that is part of a film title in the name of a download", async () => {
    const titles = ["Blade.Runner.2049.2017.2160p.UHD.BluRay.x265-GRP", "Wonder.Woman.1984.2020.1080p.WEB-DL", "Gremlins.1984.2160p.UHD.BluRay.x265-GRP", "1917.2019.1080p.BluRay", "The.Film.(2019).2023.Remaster.1080p"];
    apiMock.overviewRecentActivity.mockResolvedValueOnce({
      downloads: titles.map((title, i) => ({ id: `d${i}`, title, source: "usenet", status: "imported", progressPercent: 100, at: iso(-(i + 1) * hour) })), runs: [],
    });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);
    const rows = within(await screen.findByRole("list", { name: "Recent downloads, imports and runs" })).getAllByRole("link").map(link => link.textContent);
    ["Blade Runner 2049 (2017)", "Wonder Woman 1984 (2020)", "Gremlins (1984)", "1917 (2019)", "The Film (2019)"].forEach((name, i) => expect(rows[i]).toContain(name));
  });

  it("lists open job and download issues as tasks and leaves out acknowledged ones", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...healthyReport, work: { ...healthyReport.work, queue: { queued: 0, downloading: 0, paused: 0, failed: 2 } } });
    const issue = (id: string, more: object) => ({ id, kind: "failed", status: "Failed", detail: "The plugin did not answer.", occurredAt: iso(-hour), acknowledged: false, retryable: true, ...more });
    apiMock.jobAttention.mockResolvedValue({ jobs: { failed: 2, warnings: 0 }, scans: { failed: 1, warnings: 0 }, issues: [
      issue("run:a", { source: "Recycle-bin cleanup", scope: "Movies" }),
      issue("run:b", { source: "Library scan", scope: "Movies", libraryId: "movies" }),
      issue("run:c", { source: "Backup", scope: "System", acknowledged: true }),
    ] });
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies", { latestRun: run("failed") })], total: 1 });
    const downloads = [1, 2].map(i => issue(`download:${i}`, { source: `Film.${i}.2024.1080p`, status: "Import failed" }));
    apiMock.activeDownloads.mockResolvedValue({ jobs: [], total: 0, failed: 0, imports: { jobs: [], total: 0, failed: 2 }, issues: downloads });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    const attention = within(await screen.findByTestId("overview-attention"));
    expect((await attention.findByRole("link", { name: "Review downloads" })).getAttribute("href")).toBe("#/admin/acquisition/downloads?issue=download%3A1");
    expect(attention.getByText("2 downloads need attention")).toBeTruthy();
    expect((await attention.findByRole("link", { name: "Review job" })).getAttribute("href")).toBe("#/admin/jobs?issue=run%3Aa");
    expect(await attention.findByText("Movies scan failed")).toBeTruthy();
    expect(attention.getAllByRole("listitem")).toHaveLength(3);
    expect(attention.queryByText(/acquisition job/)).toBeNull();
    expect(attention.queryByText(/Backup/)).toBeNull();
  });

  it("does not repeat an acknowledged scan failure as a task", async () => {
    apiMock.diagnostics.mockResolvedValue(healthyReport);
    apiMock.jobAttention.mockResolvedValue({ jobs: { failed: 0, warnings: 0 }, scans: { failed: 0, warnings: 0 }, issues: [
      { id: "run:b", kind: "failed", source: "Library scan", scope: "Movies", libraryId: "movies", status: "Failed", detail: "Gone.", occurredAt: iso(-hour), acknowledged: true, retryable: true },
    ] });
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies", { latestRun: run("failed") }), scanJob("series", "Series", { latestRun: run("failed") })], total: 2 });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);
    const attention = within(await screen.findByTestId("overview-attention"));
    expect(attention.getByText("Series scan failed")).toBeTruthy();
    expect(attention.queryByText("Movies scan failed")).toBeNull();
  });

  it("does not repeat acknowledged download failures as a task", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...healthyReport, work: { ...healthyReport.work, queue: { queued: 0, downloading: 0, paused: 0, failed: 1 } } });
    apiMock.activeDownloads.mockResolvedValue({ jobs: [], total: 0, failed: 0, imports: { jobs: [], total: 0, failed: 0 }, issues: [
      { id: "download:1", kind: "failed", source: "Film", status: "Download failed", detail: "Gone.", occurredAt: iso(-hour), acknowledged: true, retryable: true },
    ] });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);
    await waitFor(() => expect(within(screen.getByTestId("overview-status")).getByText("Healthy")).toBeTruthy());
    expect(screen.queryByTestId("overview-attention")).toBeNull();
  });

  it("shows a newer scan from the shared cache and drops it when refresh confirms completion", async () => {
    const client = new QueryClient();
    const startedAt = iso(-2_000);
    client.setQueryData(["library-scans"], [{
      libraryId: "movies", runId: "active", state: "running", startedAt,
      progress: { phase: "cataloguing", checked: 1, total: 3 },
    }]);
    apiMock.jobs.mockResolvedValueOnce({ items: [scanJob("movies", "Movies")], total: 1 })
      .mockResolvedValue({ items: [scanJob("movies", "Movies", { latestRun: run("succeeded", { id: "active", startedAt, finishedAt: iso(0) }) })], total: 1 });
    mount(<OverviewDashboard onNavigate={vi.fn()} />, client);
    expect(await within(await screen.findByTestId("overview-scan-movies")).findByText("Scanning · 1 of 3 files")).toBeTruthy();
    expect(within(screen.getByTestId("overview-live-scan-movies")).getByText("Scanning · 1 of 3 files")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh overview" }));
    expect(await screen.findByText("Scanned")).toBeTruthy();
    expect(screen.queryByText("Scanning · 1 of 3 files")).toBeNull();
    expect(screen.queryByTestId("overview-live-scan-movies")).toBeNull();
    expect(apiMock.diagnostics).toHaveBeenCalledTimes(2);
  });

  it("does not describe unavailable playback as idle", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...healthyReport, work: { ...healthyReport.work, activeStreams: null, activeTranscodes: null } });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);
    expect(await screen.findByText("Playback status is unavailable.")).toBeTruthy();
    expect(screen.queryByText("Nothing is downloading, playing or scanning.")).toBeNull();
    expect(apiMock.playbackAdmin).not.toHaveBeenCalled();
  });

  it("leads with the catalog and the library scan state", async () => {
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies", { latestRun: run("succeeded") }), scanJob("series", "Series", { latestRun: run("partial") })], total: 2 });
    const navigate = vi.fn();
    mount(<OverviewDashboard onNavigate={navigate} />);

    const catalog = await screen.findByTestId("overview-catalog");
    expect(within(catalog).getByText("12")).toBeTruthy();
    expect(within(catalog).getByText("titles")).toBeTruthy();
    const ledger = within(catalog).getAllByRole("term").map((term) => `${term.textContent} ${term.nextElementSibling?.textContent}`);
    // Zero counts (mixed titles here) take no line.
    expect(ledger).toEqual(["movies 7", "TV 5", "files 18", "libraries 2"]);
    expect(await screen.findByText("Last scan finished 2h ago")).toBeTruthy();
    expect(screen.getByText(/^Next scheduled scan in 3h$/)).toBeTruthy();
    expect(within(screen.getByTestId("overview-scan-series")).getByText("Scanned with errors")).toBeTruthy();
    expect(apiMock.jobs).toHaveBeenCalledWith(expect.stringContaining("filter_name=Library+scan"));

    fireEvent.click(screen.getByRole("button", { name: "Libraries" }));
    expect(navigate).toHaveBeenCalledWith("media", "libraries");
    fireEvent.click(screen.getByRole("button", { name: "Scan jobs" }));
    expect(navigate).toHaveBeenCalledWith("jobs");
  });

  it("shows a running scan instead of an old or missing result", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...report, libraries: { ...report.libraries, lastScanAt: null } });
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies", { state: "running", lockedAt: iso(-4 * 60_000), latestRun: run("running", { trigger: "manual", startedAt: iso(-4 * 60_000) }) })], total: 1 });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByText("Scanning 1 library")).toBeTruthy();
    const row = screen.getByTestId("overview-scan-movies");
    expect(row.dataset.state).toBe("scanning");
    expect(within(row).getByText("Manual scan running")).toBeTruthy();
    expect(within(row).getByText("started 4m ago")).toBeTruthy();
    expect(screen.queryByText(/never/i)).toBeNull();
  });

  it("does not claim never when only the schedule is known", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...report, libraries: { ...report.libraries, lastScanAt: null } });
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies")], total: 1 });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByText("First scan scheduled")).toBeTruthy();
    expect(screen.getByText("No finished scan on record")).toBeTruthy();
    expect(screen.queryByText(/never/i)).toBeNull();
  });

  it("says when the scan schedule cannot be read", async () => {
    apiMock.jobs.mockRejectedValue(new Error("Forbidden"));
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByText("The scan schedule is unavailable")).toBeTruthy();
    expect(screen.getByText(/^Last scan finished \d+d ago$/)).toBeTruthy();
  });

  it("opens the counted incidents inline and links a download failure to Downloads", async () => {
    const navigate = vi.fn();
    apiMock.diagnostics.mockResolvedValue({ ...report, recentIncidents: [
      { ...report.recentIncidents[0], subject: "movie-the-odyssey-2026", message: "The downloader could not find job un-0001." },
      { id: "browser", type: "client.incident.reported", subject: null, message: "Unhandled promise rejection (TypeError)", route: "/#/admin/audit/log", occurredAt: iso(-500) },
    ] });
    mount(<OverviewDashboard onNavigate={navigate} />);
    fireEvent.click(await screen.findByRole("button", { name: "Review incidents" }));
    expect(navigate).not.toHaveBeenCalled();
    const dialog = within(await screen.findByRole("dialog", { name: "Recent incidents" }));
    expect(dialog.getAllByRole("listitem")).toHaveLength(2);
    expect(dialog.getByText("The downloader could not find job un-0001.")).toBeTruthy();
    expect(dialog.getByText("Unhandled promise rejection (TypeError)")).toBeTruthy();
    expect(dialog.getByText("Audit log")).toBeTruthy();
    expect(dialog.getByText("The Odyssey (2026)")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Open Downloads" }));
    expect(navigate).toHaveBeenCalledWith("acquisition", "downloads");
  });

  it("opens the selected incident from System Health without changing pages", async () => {
    const navigate = vi.fn();
    mount(<SystemHealthDashboard onNavigate={navigate} />);
    fireEvent.click(await screen.findByRole("button", { name: /^View details/ }));
    expect(within(await screen.findByRole("dialog")).getByText("job-1")).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("exports the support bundle from System Health, without titles unless the person includes them", async () => {
    let file: Blob | undefined;
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: (value: Blob) => { file = value; return "blob:x"; } });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });
    const names: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
    apiMock.supportBundle.mockReset().mockResolvedValue({ bundle: { versions: {} } });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);

    const section = within(await screen.findByRole("region", { name: "Support bundle" }));
    fireEvent.click(section.getByRole("button", { name: "Download support bundle" }));
    await waitFor(() => expect(names).toEqual(["tantalar-support-bundle.json"]));
    expect(apiMock.supportBundle).toHaveBeenLastCalledWith(false);
    expect(file?.type).toBe("application/json");
    fireEvent.click(section.getByRole("button", { name: "Download with titles and folders" }));
    await waitFor(() => expect(apiMock.supportBundle).toHaveBeenLastCalledWith(true));

    apiMock.supportBundle.mockRejectedValue(new Error("Administrator access is required."));
    fireEvent.click(section.getByRole("button", { name: "Download support bundle" }));
    expect((await section.findByRole("alert")).textContent).toContain("Administrator access is required.");
    click.mockRestore();
  });

  it("lists only actionable problems and routes each one", async () => {
    const navigate = vi.fn();
    mount(<OverviewDashboard onNavigate={navigate} />);

    expect(await screen.findByRole("heading", { name: "Needs attention" })).toBeTruthy();
    const attention = within(screen.getByTestId("overview-attention"));
    const ffmpeg = attention.getByRole("button", { name: "Open Playback" });
    expect(document.getElementById(ffmpeg.getAttribute("aria-describedby")!)?.textContent).toBe("Check FFmpeg");
    fireEvent.click(ffmpeg);
    expect(navigate).toHaveBeenCalledWith("playback", undefined);
    // Current faults lead. The past incident comes last and does not count as a fault.
    const titles = attention.getAllByRole("listitem").map((item) => item.querySelector(".attention-item__title")?.textContent);
    expect(titles.at(-1)).toBe("Recent incidents");
    expect(within(screen.getByTestId("overview-status")).getByText("1 acquisition job has failed and 2 more")).toBeTruthy();
    expect(screen.getByText("Review the failure reason before retrying.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh overview" })).toBeTruthy();
    expect(apiMock.diagnostics).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("reports native downloaders that are not mounted", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...report,
      capabilities: { ...report.capabilities, torrentEngineMounted: false, usenetEngineMounted: false },
    });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByText("Usenet and Torrent downloaders are unavailable")).toBeTruthy();
    expect(screen.getByText("Check the downloader settings and plugin status.")).toBeTruthy();
    expect(apiMock.vpnStatus).not.toHaveBeenCalled();
  });

  it("explains a shared VPN outage on Overview and links to the saved connection", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport, capabilities: { ...healthyReport.capabilities, torrentEngineMounted: false, usenetEngineMounted: false },
      plugins: [{ ...report.plugins[0], state: "failed" }],
    });
    apiMock.vpnStatus.mockResolvedValue({ bindings: [], clients: ["usenet", "torrent"].map(id => ({
      clientId: `dev.tantalar.plugin.${id}-native`, profileId: "wg", allowDispatch: false,
    })) });
    const navigate = vi.fn();
    mount(<OverviewDashboard onNavigate={navigate} />);
    const attention = within(await screen.findByTestId("overview-attention"));
    expect(await attention.findByText("Usenet and Torrent need the VPN")).toBeTruthy();
    expect(attention.queryByRole("button", { name: "Open Plugins" })).toBeNull();
    expect(screen.queryByText(/Enable the downloaders/)).toBeNull();
    fireEvent.click(attention.getByRole("button", { name: "Open VPN" }));
    expect(navigate).toHaveBeenCalledWith("acquisition", "vpn");
  });

  it("keeps unrelated plugin failures separate from the VPN warning", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport, capabilities: { ...healthyReport.capabilities, usenetEngineMounted: false },
      plugins: [
        { ...report.plugins[0], state: "failed" },
        { ...report.plugins[0], id: "dev.tantalar.plugin.metadata", state: "failed" },
      ],
    });
    apiMock.vpnStatus.mockResolvedValue({ bindings: [
      { clientId: "dev.tantalar.plugin.usenet-native", profileId: "wg", blocked: true },
    ] });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);
    const attention = within(await screen.findByTestId("overview-attention"));
    expect(await attention.findByText("Usenet needs the VPN")).toBeTruthy();
    expect(attention.getByText("1 plugin needs attention")).toBeTruthy();
    expect(attention.getByText("Metadata")).toBeTruthy();
  });

  it("keeps missing downloaders visible when the VPN check fails", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport, capabilities: { ...healthyReport.capabilities, usenetEngineMounted: false },
    });
    apiMock.vpnStatus.mockRejectedValue(new Error("offline"));
    mount(<OverviewDashboard onNavigate={vi.fn()} />);
    await waitFor(() => expect(apiMock.vpnStatus).toHaveBeenCalledOnce());
    expect(await screen.findByRole("button", { name: "Open Usenet" })).toBeTruthy();
    expect(screen.queryByText(/needs the VPN/)).toBeNull();
  });

  it("keeps a healthy, idle server quiet", async () => {
    apiMock.diagnostics.mockResolvedValue(healthyReport);
    const navigate = vi.fn();
    mount(<OverviewDashboard onNavigate={navigate} />);

    expect(await screen.findByTestId("control-overview-dashboard")).toBeTruthy();
    expect(await screen.findAllByText("Healthy")).toHaveLength(1);
    expect(apiMock.vpnStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Needs attention" })).toBeNull();
    expect(screen.queryByText(/All clear|No operator action|No action is required/)).toBeNull();
    expect(screen.queryByRole("heading", { name: "Services" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Host" })).toBeNull();
    expect(screen.queryByText("Process memory")).toBeNull();
    expect(screen.getByText("Nothing is downloading, playing or scanning.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Downloads" }));
    expect(navigate).toHaveBeenCalledWith("acquisition", "downloads");
  });

  it("names each live download and stream with its progress", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...healthyReport, work: { ...healthyReport.work, queue: { queued: 2, downloading: 6, paused: 0, failed: 0 }, activeStreams: 1, activeTranscodes: 1 } });
    apiMock.activeDownloads.mockResolvedValue({ total: 6, jobs: [
      { jobId: "d1", title: "The.Last.Observatory.2026.UHD.BluRay.2160p.x265", progressPercent: 25, sizeBytes: 16_000_000_000, receivedBytes: 4_000_000_000, etaAt: iso(12 * 60_000) },
    ] });
    apiMock.jobRuns.mockResolvedValue({ total: 1, runs: [{ ...run("running"), id: "b", jobKey: "core::backup", name: "Configuration backup", scope: "System", trigger: "manual", startedAt: iso(-90_000) }] });
    apiMock.playbackAdmin.mockResolvedValue({ sessions: [{ sessionId: "s1", fileId: "f", title: "Gremlins", viewer: "robin", client: "Web", network: "local", mode: "hls", state: "transcoding", positionMs: 600_000, durationMs: 6_000_000, startedAt: iso(-600_000), endedAt: null, closeReason: null, workerAlive: true, maxBitrateKbps: 0 }] });
    const navigate = vi.fn();
    mount(<OverviewDashboard onNavigate={navigate} />);

    const download = await screen.findByTestId("overview-download-d1");
    expect(within(download).getByText("The Last Observatory (2026)")).toBeTruthy();
    expect(within(download).queryByText("The.Last.Observatory.2026.UHD.BluRay.2160p.x265")).toBeNull();
    const library = screen.getByRole("heading", { name: "Library" });
    expect(library.compareDocumentPosition(download) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(download).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    expect(within(download).getByText(/^25% · .+ of .+ · 12 min left$/)).toBeTruthy();
    const live = screen.getByTestId("overview-live");
    expect(within(live).getByText("6 downloading · 2 queued")).toBeTruthy();
    expect(within(live).getByText("And 5 more downloads")).toBeTruthy();
    const session = await screen.findByTestId("overview-session-s1");
    expect(within(session).getByText("Gremlins")).toBeTruthy();
    expect(within(session).getByText("robin · Web")).toBeTruthy();
    expect(within(session).getByText("10:00 of 1:40:00 · Transcoding")).toBeTruthy();
    expect(within(live).getByText("Configuration backup")).toBeTruthy();
    fireEvent.click(within(live).getByRole("button", { name: "Open Playback" }));
    expect(navigate).toHaveBeenCalledWith("playback");
    expect(screen.queryByText(/Nothing is downloading/)).toBeNull();
  });

  it("turns an empty server into one add-library step", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport,
      libraries: { ...report.libraries, configured: 0, enabled: 0, catalog: { files: 0, items: 0, movies: 0, series: 0, mixed: 0 }, lastScanAt: null },
    });
    const navigate = vi.fn();
    mount(<OverviewDashboard onNavigate={navigate} />);

    expect(await screen.findByTestId("overview-library-empty")).toBeTruthy();
    expect(screen.queryByText("Add your first library")).toBeNull();
    expect(screen.queryByTestId("overview-scans")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add library" }));
    expect(navigate).toHaveBeenCalledWith("media", "libraries");
  });

  it("explains an empty catalog instead of showing zero counts", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...healthyReport, libraries: { ...report.libraries, configured: 1, catalog: { files: 0, items: 0, movies: 0, series: 0, mixed: 0 }, lastScanAt: null } });
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies")], total: 1 });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    const catalog = await screen.findByTestId("overview-catalog");
    expect(within(catalog).getByText("No titles yet")).toBeTruthy();
    expect(within(catalog).getByText("Scan the library to add its movies and shows.")).toBeTruthy();
    expect(within(catalog).queryByText("0")).toBeNull();
  });

  it("shows live discovery, a progress meter and the failure reason per library", async () => {
    const client = new QueryClient();
    client.setQueryData(["library-scans"], [
      { libraryId: "movies", runId: "a", state: "running", startedAt: iso(-1_000), progress: { phase: "discovering", found: 120, checked: 0, total: null } },
      { libraryId: "series", runId: "b", state: "running", startedAt: iso(-1_000), progress: { phase: "cataloguing", found: 80, checked: 20, total: 80 } },
    ]);
    apiMock.jobs.mockResolvedValue({ items: [
      scanJob("movies", "Movies"),
      scanJob("series", "Series"),
      scanJob("music", "Music", { latestRun: run("failed", { error: "The folder is not mounted." }) }),
    ], total: 3 });
    const navigate = vi.fn();
    mount(<OverviewDashboard onNavigate={navigate} />, client);

    expect(await within(await screen.findByTestId("overview-scan-movies")).findByText("Finding files · 120 found")).toBeTruthy();
    const series = screen.getByTestId("overview-live-scan-series");
    expect(within(series).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    const music = screen.getByTestId("overview-scan-music");
    expect(within(music).getByText("Scan failed")).toBeTruthy();
    expect(within(music).getByText("The folder is not mounted.")).toBeTruthy();
    // A failed scan is also a task, and the single status follows it.
    const failed = within(screen.getByTestId("overview-attention")).getByRole("button", { name: "Open Libraries" });
    expect(document.getElementById(failed.getAttribute("aria-describedby")!)?.textContent).toBe("Music scan failed");
    fireEvent.click(failed);
    expect(navigate).toHaveBeenCalledWith("media", "libraries");
    expect(screen.getByText("Needs attention", { selector: ".health-status" })).toBeTruthy();
  });

  it("shows a retry when the overview cannot load", async () => {
    apiMock.diagnostics.mockRejectedValueOnce(new Error("Service unavailable")).mockResolvedValue(report);
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByText("Could not load system status")).toBeTruthy();
    expect(screen.getByText("Service unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("overview-catalog")).toBeTruthy();
    expect(screen.queryByText("Could not load system status")).toBeNull();
    expect(apiMock.jobs).toHaveBeenCalledTimes(2);
  });

  it("shows scan rows and downloads while diagnostics are still loading", async () => {
    apiMock.diagnostics.mockReturnValue(new Promise(() => undefined));
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies", { latestRun: run("succeeded") })], total: 1 });
    apiMock.activeDownloads.mockResolvedValue({ total: 1, jobs: [{ jobId: "d1", title: "Gremlins.1984.1080p.BluRay", progressPercent: 60, sizeBytes: 0, receivedBytes: 0, etaAt: null }] });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByTestId("overview-download-d1")).toBeTruthy();
    expect(screen.getByText("Gremlins (1984)")).toBeTruthy();
    expect(await within(await screen.findByTestId("overview-scan-movies")).findByText("Scanned")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Checking status" })).toBeTruthy();
    expect(screen.getByRole("status", { name: "Loading catalog counts" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Needs attention" })).toBeNull();
  });

  it("shows status, problems and catalog counts while the scan list is still loading", async () => {
    apiMock.jobs.mockReturnValue(new Promise(() => undefined));
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "Needs attention" })).toBeTruthy();
    expect(within(screen.getByTestId("overview-catalog")).getByText("12")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Loading scans" })).toBeTruthy();
    expect(screen.queryByTestId("overview-scans")).toBeNull();
  });

  it("keeps scan rows when diagnostics fail", async () => {
    apiMock.diagnostics.mockRejectedValue(new Error("Tantalar took too long to respond. Please try again."));
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies", { latestRun: run("succeeded") })], total: 1 });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByText("Could not load system status")).toBeTruthy();
    expect(screen.getByText("Status unavailable")).toBeTruthy();
    expect(await within(await screen.findByTestId("overview-scan-movies")).findByText("Scanned")).toBeTruthy();
    expect(within(screen.getByTestId("overview-catalog")).getByText("Catalog counts are unavailable")).toBeTruthy();
  });

  it("names a past incident without calling a healthy server unhealthy", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...healthyReport, recentIncidents: report.recentIncidents });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    const status = await screen.findByTestId("overview-status");
    await waitFor(() => expect(within(status).getByText("Healthy")).toBeTruthy());
    expect(within(status).getByText("1 recent incident")).toBeTruthy();
    expect(screen.getByText("1 incident in the past 7 days: Download failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review incidents" }));
    expect(await screen.findByRole("dialog", { name: "Recent incidents" })).toBeTruthy();
  });

  it("shows a failed download request with Retry and keeps the other sections", async () => {
    apiMock.diagnostics.mockResolvedValue(healthyReport);
    apiMock.activeDownloads.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ jobs: [], total: 0 });
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByText("Downloads did not load.")).toBeTruthy();
    expect(screen.getByTestId("overview-catalog")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("overview-live")).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Nothing is downloading, playing or scanning.")).toBeTruthy();
  });
});

describe("release headline", () => {
  it.each([
    ["The.Last.Observatory.2026.UHD.BluRay.2160p.x265", "The Last Observatory (2026)"],
    ["Severance.S02E03.1080p.WEB-DL", "Severance · S02E03"],
    ["Blade Runner 2049 (2017) 2160p", "Blade Runner 2049 (2017)"],
    ["Blade.Runner.2049.2017.2160p", "Blade Runner 2049 (2017)"],
    ["no_year_here", "no year here"],
  ])("reads %s as %s", (release, expected) => {
    expect(releaseHeadline(release)).toBe(expected);
  });
});

describe("library scan summary", () => {
  it("gives a live scan priority over the job state and keeps the newest finished time", () => {
    const summary = summarizeLibraryScans({
      jobs: [scanJob("movies", "Movies", { latestRun: run("succeeded", { finishedAt: "2026-12-01T10:00:00.000Z" }) }), scanJob("series", "Series", { enabled: 0 })] as never,
      lastScanAt: "2026-12-02T10:00:00.000Z",
      live: [{ libraryId: "movies", startedAt: "2026-12-03T10:00:00.000Z", checked: 40, total: 100 }, { libraryId: "music", libraryName: "Music", startedAt: null }],
    });
    expect(summary.scanning).toBe(2);
    expect(summary.lastFinishedAt).toBe("2026-12-02T10:00:00.000Z");
    expect(summary.rows.map((row) => row.name)).toEqual(["Movies", "Music", "Series"]);
    expect(summary.rows[0]!.state).toEqual({ kind: "scanning", startedAt: "2026-12-03T10:00:00.000Z", found: null, checked: 40, total: 100, trigger: "manual" });
    expect(summary.rows[2]!.nextRunAt).toBeNull();
    expect(summary.nextRunAt).toBe(summary.rows[0]!.nextRunAt);
    expect(summary.nextRunAt).not.toBeNull();
  });
});

describe("System Health", () => {
  it.each([["Overview", OverviewDashboard, "overview-status"], ["System Health", SystemHealthDashboard, "health-toolbar"]] as const)(
    "names a failed scan, a failed job and a failed download on %s", async (_page, Page, status) => {
      apiMock.diagnostics.mockResolvedValue(healthyReport);
      apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies", { latestRun: run("failed", { error: "The folder is gone." }) })], total: 1 });
      apiMock.jobAttention.mockResolvedValue({ jobs: { failed: 1, warnings: 0 }, scans: { failed: 0, warnings: 0 }, issues: [
        { id: "run:b", kind: "failed", source: "Backup", scope: "System", status: "Failed", detail: "Disk full.", occurredAt: iso(-hour), acknowledged: false, retryable: true },
      ] });
      apiMock.activeDownloads.mockResolvedValue({ jobs: [], total: 0, failed: 1, imports: { jobs: [], total: 0, failed: 0 }, issues: [
        { id: "download:1", kind: "failed", source: "Film", status: "Download failed", detail: "Gone.", occurredAt: iso(-hour), acknowledged: false, retryable: true },
      ] });
      mount(<Page onNavigate={vi.fn()} />);
      await waitFor(() => expect(within(screen.getByTestId(status)).getByText(/^(Healthy|Needs attention)$/).textContent).toBe("Needs attention"));
      expect(await screen.findByText("Movies scan failed")).toBeTruthy();
      expect(await screen.findByText("Backup: failed")).toBeTruthy();
      expect(await screen.findByText("Film: download failed")).toBeTruthy();
    });

  it("does not repeat an acknowledged scan or download failure", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...healthyReport, work: { ...healthyReport.work, queue: { queued: 0, downloading: 0, paused: 0, failed: 1 } } });
    apiMock.jobs.mockResolvedValue({ items: [scanJob("movies", "Movies", { latestRun: run("failed") })], total: 1 });
    apiMock.jobAttention.mockResolvedValue({ jobs: { failed: 0, warnings: 0 }, scans: { failed: 0, warnings: 0 }, issues: [
      { id: "run:b", kind: "failed", source: "Library scan", scope: "Movies", libraryId: "movies", status: "Failed", detail: "Gone.", occurredAt: iso(-hour), acknowledged: true, retryable: true },
    ] });
    apiMock.activeDownloads.mockResolvedValue({ jobs: [], total: 0, failed: 0, imports: { jobs: [], total: 0, failed: 0 }, issues: [
      { id: "download:1", kind: "failed", source: "Film", status: "Download failed", detail: "Gone.", occurredAt: iso(-hour), acknowledged: true, retryable: true },
    ] });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    const toolbar = within(await screen.findByTestId("health-toolbar"));
    await waitFor(() => expect(toolbar.getByText("Healthy")).toBeTruthy());
    expect(screen.queryByText("Movies scan failed")).toBeNull();
    const queue = screen.getByText("Download queue").closest<HTMLElement>('[role="row"]')!;
    expect(queue.textContent).toContain("1 failed");
    expect(queue.textContent).not.toContain("Needs attention");
  });

  it("distinguishes a blocked downloader from another missing downloader and refreshes the VPN diagnosis", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport, capabilities: { ...healthyReport.capabilities, torrentEngineMounted: false, usenetEngineMounted: false },
    });
    apiMock.vpnStatus.mockResolvedValueOnce({ bindings: [
      { clientId: "dev.tantalar.plugin.usenet-native", profileId: "wg", blocked: false },
      { clientId: "dev.tantalar.plugin.torrent-native", profileId: "wg", blocked: true },
    ] });
    const navigate = vi.fn();
    mount(<SystemHealthDashboard onNavigate={navigate} />);
    const torrent = within((await screen.findByText("Native torrent")).closest<HTMLElement>('[role="row"]')!);
    expect(await torrent.findByText("Waiting for VPN")).toBeTruthy();
    expect(screen.getByText("VPN binding").closest('[role="row"]')?.textContent).toContain("tunnel is down");
    expect(screen.getByText("Native Usenet").closest('[role="row"]')?.textContent).toContain("Not mounted");
    fireEvent.click(torrent.getByRole("button", { name: "Open VPN" }));
    expect(navigate).toHaveBeenCalledWith("acquisition", "vpn");
    fireEvent.click(screen.getByRole("button", { name: "Refresh checks" }));
    await waitFor(() => expect(torrent.queryByText("Waiting for VPN")).toBeNull());
    expect(apiMock.vpnStatus).toHaveBeenCalledTimes(2);
  });

  it("groups measured state, keeps unknown state explicit and reveals technical extension details", async () => {
    const navigate = vi.fn();
    apiMock.diagnostics.mockResolvedValue({
      ...report,
      ready: false,
      missingCapabilities: ["dev.tantalar.capability.metadata-provider"],
      plugins: [{ ...report.plugins[0], state: "failed", restarts: 2 }],
      recentIncidents: [],
      incidentsUnavailableReason: "Recent incidents are unavailable.",
      unavailable: ["Event history is unavailable."],
    });
    mount(<SystemHealthDashboard onNavigate={navigate} />);

    expect(await screen.findByTestId("system-health-dashboard")).toBeTruthy();
    const toolbar = screen.getByTestId("health-toolbar");
    expect(within(toolbar).getByText("Overall")).toBeTruthy();
    expect(within(toolbar).getByText("Blocked")).toBeTruthy();
    expect(within(toolbar).getByRole("button", { name: "Refresh checks" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Resources" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Media pipeline" })).toBeTruthy();
    expect(screen.getByText("Native Usenet")).toBeTruthy();
    expect(screen.getByText("2 restarts")).toBeTruthy();
    expect(screen.getByText("Recent incidents are unavailable.")).toBeTruthy();
    expect(screen.getByText("VPN binding")).toBeTruthy();
    expect(screen.getAllByText("Unavailable").length).toBeGreaterThan(1);
    expect(screen.getByText("Required services are not ready")).toBeTruthy();
    expect(screen.getByText("Check FFmpeg")).toBeTruthy();
    expect(screen.getByText("Review network protection")).toBeTruthy();
    expect(screen.getByText("Some diagnostics are unavailable")).toBeTruthy();

    expect(screen.queryByText("dev.tantalar.plugin.usenet-native")).toBeNull();
    const reveal = screen.getByRole("button", { name: "Show technical details for Usenet Native" });
    expect(reveal.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(reveal);
    expect(screen.getByRole("button", { name: "Hide technical details for Usenet Native" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("dev.tantalar.plugin.usenet-native")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Advanced diagnostics" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show advanced diagnostics" }));
    expect(within(screen.getByRole("table", { name: "Advanced diagnostics" })).getByText("v22.0.0")).toBeTruthy();
    // A readiness fault points at this page, so it has no self-link.
    const readiness = screen.getAllByTestId("health-problem-row").find((row) => row.textContent?.includes("Required services are not ready"))!;
    expect(within(readiness).queryByRole("button")).toBeNull();
    expect(within(screen.getByTestId("health-toolbar")).getByText(/^Required services are not ready and \d+ more$/)).toBeTruthy();
    fireEvent.click(screen.getByText("Open queue"));
    expect(navigate).toHaveBeenCalledWith("acquisition", "downloads");
  });
});

describe("Database storage in System health", () => {
  const unsafe = { dialect: "sqlite", status: "error", freeBytes: 6_650_000_000, issues: [{
    code: "unsafe_location",
    message: "The database is on an Unraid user share. SQLite files there can split between disks.",
    remedy: "Stop Tantalar. Map the database folder to a cache-only path. Start Tantalar, then check again.",
  }] } as const;
  const storageRow = () => document.getElementById("health-database-storage")!;

  it("checks only when the administrator selects Check, then shows each problem with its next step", async () => {
    apiMock.diagnostics.mockResolvedValue(healthyReport);
    let resolve!: (value: unknown) => void;
    apiMock.storageCheck.mockReturnValue(new Promise(done => { resolve = done; }));
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    await screen.findByTestId("system-health-dashboard");
    expect(within(storageRow()).getByText("Not checked")).toBeTruthy();
    expect(within(screen.getByTestId("health-toolbar")).getByText("Healthy")).toBeTruthy();
    expect(apiMock.storageCheck).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Check database storage" }));
    expect((await within(storageRow()).findByText("Checking")).textContent).toBe("Checking");
    expect((screen.getByRole("button", { name: "Check database storage" }) as HTMLButtonElement).disabled).toBe(true);
    resolve(unsafe);

    expect(await within(storageRow()).findByText("Needs action")).toBeTruthy();
    expect(within(storageRow()).getByText("SQLite. 6.2 GB free.")).toBeTruthy();
    expect(within(storageRow()).getByText(unsafe.issues[0].remedy)).toBeTruthy();
    expect(within(screen.getByTestId("health-toolbar")).getByText("Blocked")).toBeTruthy();
    const problem = screen.getAllByTestId("health-problem-row").find(row => row.textContent?.includes("Database storage needs action"))!;
    expect(within(problem).getByText(unsafe.issues[0].message)).toBeTruthy();
    expect(apiMock.storageCheck).toHaveBeenCalledTimes(1);
  });

  it("does not claim free space for PostgreSQL, and says when the server has no check", async () => {
    apiMock.storageCheck.mockResolvedValueOnce({ dialect: "postgres", status: "ok", freeBytes: null, issues: [] });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    await screen.findByTestId("system-health-dashboard");
    fireEvent.click(screen.getByRole("button", { name: "Check database storage" }));
    expect(await within(storageRow()).findByText("PostgreSQL. The database server manages its own disk space.")).toBeTruthy();
    expect(within(storageRow()).getByText("Ready")).toBeTruthy();

    apiMock.storageCheck.mockRejectedValueOnce(Object.assign(new Error("This server cannot check database storage."), { status: 503, code: "storage-check-unavailable" }));
    fireEvent.click(screen.getByRole("button", { name: "Check database storage" }));
    expect(await within(storageRow()).findByText("This server does not report database storage.")).toBeTruthy();
    expect(within(storageRow()).getByText("Not available")).toBeTruthy();
  });

  it("separates past incidents from current problems in the summary", async () => {
    apiMock.diagnostics.mockResolvedValue({ ...healthyReport, recentIncidents: report.recentIncidents });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    const toolbar = within(await screen.findByTestId("health-toolbar"));
    expect(toolbar.getByText("Healthy")).toBeTruthy();
    expect(toolbar.getByText("No current problems · 1 recent incident")).toBeTruthy();
    expect(screen.getByText("No current problems. Recent incidents are listed for review.")).toBeTruthy();
    expect(within(screen.getAllByTestId("health-problem-row")[0]!).getByText("Past")).toBeTruthy();
    fireEvent.click(toolbar.getByRole("button", { name: "Review incidents" }));
    expect(await screen.findByRole("dialog", { name: "Recent incidents" })).toBeTruthy();
  });

  it("is not refreshed by the diagnostics refresh", async () => {
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    await screen.findByTestId("system-health-dashboard");
    fireEvent.click(screen.getByRole("button", { name: "Refresh checks" }));
    await waitFor(() => expect(apiMock.diagnostics).toHaveBeenCalledTimes(2));
    expect(apiMock.storageCheck).not.toHaveBeenCalled();
  });

  it("highlights sustained high system load, disk wait and server stalls in Diagnostics", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport,
      resources: {
        ...healthyReport.resources,
        host: {
          ...healthyReport.resources.host,
          loadAverage: [24.5, 20.1, 15.0],
          load: {
            level: "critical",
            reasons: ["cpu_load", "io_wait", "event_loop"],
            cpuUsagePercent: 95,
            load1m: 24.5,
            load5m: 20.1,
            load15m: 15.0,
            cpuCount: 8,
            loadPerCpu: 3.06,
            ioWaitPercent: 54,
            memoryUsedPercent: 72,
            memoryAvailableBytes: 4_294_967_296,
            memoryTotalBytes: 16_000_000_000,
            eventLoopLagMs: 12_000,
            summary: "CPU at 95%, disk wait at 54% and server paused for 12.0s.",
            since: "2026-08-25T00:00:00.000Z",
            updatedAt: "2026-08-25T00:01:00.000Z",
          },
        },
      },
    });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    await screen.findByTestId("system-health-dashboard");
    expect(within(screen.getByTestId("health-toolbar")).getByText("Needs attention")).toBeTruthy();
    expect(within(screen.getAllByTestId("health-problem-row")[0]!).getByText("Server is severely overloaded")).toBeTruthy();
    expect(screen.getByText("CPU usage")).toBeTruthy();
    expect(screen.getByText("95%")).toBeTruthy();
    expect(screen.getByText("8 CPUs · Overloaded")).toBeTruthy();
    expect(screen.getByText("Disk wait")).toBeTruthy();
    expect(screen.getByText("54%")).toBeTruthy();
    expect(screen.getByText("Server responsiveness")).toBeTruthy();
    expect(screen.getByText("12.0s pause")).toBeTruthy();
  });

  it("keeps Disk wait healthy on a transient sample while server load level is normal", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport,
      resources: {
        ...healthyReport.resources,
        host: {
          ...healthyReport.resources.host,
          load: {
            level: "normal",
            reasons: [],
            load1m: 1.5,
            load5m: 1.2,
            load15m: 1.0,
            cpuCount: 8,
            loadPerCpu: 0.19,
            ioWaitPercent: 52,
            memoryUsedPercent: 55,
            memoryAvailableBytes: 7_200_000_000,
            memoryTotalBytes: 16_000_000_000,
            eventLoopLagMs: 12,
            summary: "System load is normal.",
            since: null,
            updatedAt: "2026-08-25T00:01:00.000Z",
          },
        },
      },
    });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    await screen.findByTestId("system-health-dashboard");
    const diskWaitValue = screen.getByText("52%");
    expect(diskWaitValue.className).not.toContain("health-status--blocked");
    expect(diskWaitValue.className).not.toContain("health-status--degraded");
    expect(within(screen.getByTestId("health-toolbar")).getByText("Healthy")).toBeTruthy();
  });

  it("labels a CPU-%-only recovery window as Recovering instead of Heavy task queue", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport,
      resources: {
        ...healthyReport.resources,
        host: {
          ...healthyReport.resources.host,
          load: {
            level: "high",
            reasons: ["cpu_load"],
            cpuUsagePercent: 42,
            load1m: 2.0,
            load5m: 1.5,
            load15m: 1.0,
            cpuCount: 8,
            loadPerCpu: 0.25,
            ioWaitPercent: 2,
            memoryUsedPercent: 50,
            memoryAvailableBytes: 8_000_000_000,
            memoryTotalBytes: 16_000_000_000,
            eventLoopLagMs: 5,
            summary: "Heavy CPU load.",
            since: "2026-08-25T00:00:00.000Z",
            updatedAt: "2026-08-25T00:01:00.000Z",
          },
        },
      },
    });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    await screen.findByTestId("system-health-dashboard");
    expect(screen.getByText("8 CPUs · Recovering")).toBeTruthy();
    expect(screen.queryByText(/Heavy task queue/)).toBeNull();
  });

  it("labels high load-per-CPU with low CPU % as Heavy task queue", async () => {
    apiMock.diagnostics.mockResolvedValue({
      ...healthyReport,
      resources: {
        ...healthyReport.resources,
        host: {
          ...healthyReport.resources.host,
          load: {
            level: "high",
            reasons: ["cpu_load"],
            cpuUsagePercent: 40,
            load1m: 16.0,
            load5m: 12.0,
            load15m: 8.0,
            cpuCount: 8,
            loadPerCpu: 2.0,
            ioWaitPercent: 2,
            memoryUsedPercent: 50,
            memoryAvailableBytes: 8_000_000_000,
            memoryTotalBytes: 16_000_000_000,
            eventLoopLagMs: 5,
            summary: "Too many tasks waiting on CPU or drives.",
            since: "2026-08-25T00:00:00.000Z",
            updatedAt: "2026-08-25T00:01:00.000Z",
          },
        },
      },
    });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);
    await screen.findByTestId("system-health-dashboard");
    expect(screen.getByText("8 CPUs · Heavy task queue")).toBeTruthy();
  });
});
