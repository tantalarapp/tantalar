import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type DownloadSpeed, type DownloadSpeedSample, type DownloadUsage as Usage } from "../src/api";
import { dailyPoints, DownloadUsage, liveTicks, mergeSpeedSamples, speedLabel, speedPoints, usageDayLabel, usedPercent } from "../src/admin/DownloadUsage";
import { barPath, byteTicks, monotonePath, segments } from "../src/admin/DownloadUsageChart";

const GB = 1_073_741_824;
const usage: Usage = {
  today: "2026-12-16",
  timeZone: "Europe/London",
  days: [
    { date: "2026-12-15", totalBytes: 14 * GB, providers: { "u|primary": 12 * GB, "t|peers": 2 * GB } },
    { date: "2026-12-12", totalBytes: 3 * GB, providers: { "u|fill": 3 * GB } },
  ],
  providers: [
    { id: "u|primary", kind: "usenet", name: "Example News", totalBytes: 12 * GB },
    { id: "u|fill", kind: "usenet", name: "Example Block", totalBytes: 3 * GB },
    { id: "t|peers", kind: "torrent", name: "Torrent peers", totalBytes: 2 * GB },
  ],
  totalBytes: 17 * GB,
};

const START = Date.parse("2026-12-16T12:00:00Z");
const iso = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
/** A server sample `seconds` after noon. */
const sample = (seconds: number, bytesPerSecond: number | null = 1_048_576, downloadDisk: DownloadSpeedSample["downloadDisk"] = null): DownloadSpeedSample =>
  ({ sampledAt: iso(seconds), bytesPerSecond, downloadDisk });
/** An answer whose newest sample is the current speed. */
const answer = (samples: readonly DownloadSpeedSample[], now = samples.at(-1)?.sampledAt ?? iso(0)): DownloadSpeed => {
  const last = samples.at(-1);
  return { bytesPerSecond: last?.bytesPerSecond ?? null, sampledAt: last?.sampledAt ?? null, downloadDisk: last?.downloadDisk ?? null, now, samples };
};

function mount(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) });
  return render(<QueryClientProvider client={client}><MantineProvider><DownloadUsage /></MantineProvider></QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
});

it("formats speed and server dates without a browser time zone shift", () => {
  expect(speedLabel(12.5 * 1_048_576)).toBe("13 MB/s");
  expect(speedLabel(0)).toBe("0 B/s");
  expect(speedLabel(null)).toBe("Unavailable");
  expect(usageDayLabel("2026-12-16")).toMatch(/16/);
  expect(usageDayLabel("2026-12-16")).toMatch(/Dec/);
});

it("shows aggregate speed, measured today as 0 B, and a day-by-provider table with only measured days", async () => {
  vi.spyOn(api, "downloadSpeed").mockResolvedValue(answer([sample(0, 3 * 1_048_576)]));
  const usageCall = vi.spyOn(api, "downloadUsage").mockResolvedValue(usage);
  mount();
  expect(await screen.findByText("3.0 MB/s")).toBeTruthy();
  const region = screen.getByRole("region", { name: "Download usage" });
  await waitFor(() => expect(within(region).getByText("Last 7 days").nextElementSibling?.textContent).toBe("17 GB"));
  expect(within(region).getByText("Today").nextElementSibling?.textContent).toBe("0 B");
  expect(usageCall).toHaveBeenCalledWith(7);

  const toggle = screen.getByRole("button", { name: "Show table" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(toggle);
  expect(screen.getByRole("button", { name: "Hide table" }).getAttribute("aria-expanded")).toBe("true");
  const table = screen.getByRole("table");
  const headers = within(table).getAllByRole("columnheader").map(cell => cell.textContent);
  expect(headers).toEqual(["Day", "Example NewsUsenet", "Example BlockUsenet", "Torrent peersTorrent", "Total"]);
  const rows = within(table).getAllByRole("row").map(row => [...row.querySelectorAll("th, td")].map(cell => cell.textContent));
  // Header, two measured days, total. No made-up zero rows for 13 or 14 December.
  expect(rows).toHaveLength(4);
  expect(rows[1]!.slice(1)).toEqual(["12 GB", "–", "2.0 GB", "14 GB"]);
  expect(rows[3]).toEqual(["Total", "12 GB", "3.0 GB", "2.0 GB", "17 GB"]);
  expect(screen.getByText(/server time zone \(Europe\/London\)/)).toBeTruthy();

  // A pending 30-day request never shows the 7-day figures under the 30-day label.
  usageCall.mockReturnValueOnce(new Promise(() => undefined));
  await userEvent.click(screen.getByRole("radio", { name: "30 days" }));
  expect(usageCall).toHaveBeenLastCalledWith(30);
  expect(within(region).getByText("Last 30 days").nextElementSibling?.textContent).toBe("…");
  expect(screen.queryByRole("table")).toBeNull();
});

it("says the speed is unavailable instead of 0 B/s when no client measures it, and handles a failed history", async () => {
  vi.spyOn(api, "downloadSpeed").mockResolvedValue(answer([sample(0, null)]));
  vi.spyOn(api, "downloadUsage").mockRejectedValue(new Error("offline"));
  mount();
  await waitFor(() => expect(screen.getByTestId("download-speed").textContent).toBe("Unavailable"));
  // The chart says so at once; the table says it too when opened. No zero line is drawn.
  expect((await screen.findByTestId("usage-chart-message")).textContent).toMatch(/Usage is unavailable/);
  expect(screen.queryByTestId("usage-chart")).toBeNull();
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Show table" }));
  expect(screen.getAllByText(/Usage is unavailable/)).toHaveLength(2);

  // Live view: every poll so far had no measurement, so there is no line.
  await userEvent.click(screen.getByRole("radio", { name: "Live" }));
  expect(screen.getByTestId("usage-chart-message").textContent).toMatch(/Speed is unavailable/);
});

it("builds calendar days with gaps, never zero, for days and providers without measurements", () => {
  const points = dailyPoints(usage, 7, "all");
  expect(points.map(point => point.key)).toEqual(["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16"]);
  expect(points.map(point => point.value)).toEqual([null, null, 3 * GB, null, null, 14 * GB, null]);
  expect(dailyPoints(usage, 7, "t|peers").map(point => point.value)).toEqual([null, null, null, null, null, 2 * GB, null]);
  expect(dailyPoints({ ...usage, today: null }, 7, "all")).toEqual([]);
  // A month boundary and a 30-day period end on the server's today.
  const month = dailyPoints({ ...usage, today: "2026-03-01" }, 30, "all");
  expect(month[0]!.key).toBe("2026-01-31");
  expect(month[28]!.key).toBe("2026-02-28");
});

it("joins only neighbouring measurements, and the curve stays inside the measured range", () => {
  const point = (x: number, value: number | null) => ({ key: String(x), x, value, label: String(x) });
  const runs = segments([point(0, 1), point(1, 2), point(2, null), point(3, 5), point(5, 4), point(6, 3)], 1);
  expect(runs.map(run => run.map(item => item.x))).toEqual([[0, 1], [3], [5, 6]]);
  const path = monotonePath([[0, 100], [10, 20], [20, 20], [30, 100], [40, 0]]);
  const ys = [...path.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(match => Number(match[2]));
  expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
  expect(Math.max(...ys)).toBeLessThanOrEqual(100);
});

it("draws flat-bottom bars with top corners that never exceed the bar height or width", () => {
  expect(barPath(10, 20, 24, 80)).toBe("M10,100V23Q10,20 13,20H31Q34,20 34,23V100Z");
  expect(barPath(10, 99.6, 24, 0.4)).toBe("M10,100V99.6H34V100Z");
});

it("uses round 1024-based axis steps that cover the largest value", () => {
  const scale = byteTicks(14 * GB);
  expect(scale.unitLabel).toBe("GB");
  expect(scale.ticks.map(tick => tick / GB)).toEqual([0, 5, 10, 15]);
  expect(byteTicks(0).ticks).toEqual([0, 1]);
  expect(byteTicks(900 * 1_048_576).unitLabel).toBe("MB");
});

it("keeps 5 minutes of server samples and ends in a gap only when the server did not measure or answer", () => {
  expect(mergeSpeedSamples([], [])).toEqual([]);
  const known = mergeSpeedSamples([sample(0), sample(2)], [sample(4)]);
  expect(known.map(item => item.sampledAt)).toEqual([iso(0), iso(2), iso(4)]);
  // A sample that comes again, or a server clock that went back, gives no double or unordered times.
  expect(mergeSpeedSamples(known, [sample(4)])).toHaveLength(3);
  expect(mergeSpeedSamples(known, [sample(1), sample(3)]).map(item => item.sampledAt)).toEqual([iso(0), iso(1), iso(3)]);
  expect(mergeSpeedSamples(known, [])).toEqual(known);
  expect(mergeSpeedSamples(known, [sample(302)]).map(item => item.sampledAt)).toEqual([iso(2), iso(4), iso(302)]);

  const values = (speed: DownloadSpeed, failedForMs: number | null = null) => speedPoints(speed, failedForMs).map(point => [(point.at - START) / 1_000, point.bytesPerSecond]);
  expect(values(answer([sample(0, 10), sample(2, Number.NaN), sample(4, 10)], iso(5)))).toEqual([[0, 10], [2, null], [4, 10]]);
  // The server answers, but its last measurement is old.
  expect(values(answer([sample(0, 10)], iso(8)))).toEqual([[0, 10], [8, null]]);
  // Polls fail: the times stay on the server clock, and the chart never covers more than 5 minutes.
  expect(values(answer([sample(0, 10), sample(200, 10)], iso(201)), 2_000)).toEqual([[0, 10], [200, 10], [203, null]]);
  expect(values(answer([sample(0, 10), sample(200, 10)], iso(201)), 200_000)).toEqual([[200, 10], [401, null]]);
  expect(values(answer([sample(0, 10)], iso(1)), 900_000)).toEqual([[901, null]]);
  expect(values(answer([]))).toEqual([]);
  const ticks = liveTicks(0, 70_000);
  expect(ticks.map(tick => tick.x)).toEqual([0, 15_000, 30_000, 45_000, 60_000]);
});

it("inspects days with the pointer, a tap, a drag and the keyboard, and shows each period and provider", async () => {
  vi.spyOn(api, "downloadSpeed").mockResolvedValue(answer([sample(0, 3 * 1_048_576)]));
  vi.spyOn(api, "downloadUsage").mockImplementation(async days => ({ ...usage, days: days === 30 ? [...usage.days, { date: "2026-11-20", totalBytes: GB, providers: { "u|fill": GB } }] : usage.days }));
  mount();
  const chart = await screen.findByRole("slider", { name: "Received per day, all providers, last 7 days" });
  const readout = screen.getByTestId("usage-chart-readout");
  // The newest day is shown first. Today has no row, so it is a gap, not 0 B.
  expect(chart.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-12-16")}: No transfers recorded`);
  expect(chart.getAttribute("aria-valuenow")).toBe("6");
  // Daily usage draws one bar per recorded day instead of disconnected dots, and leaves unrecorded days empty.
  expect(chart.getAttribute("data-variant")).toBe("bar");
  expect(screen.getAllByTestId("usage-chart-bar")).toHaveLength(2);
  expect(screen.queryAllByTestId("usage-chart-run")).toHaveLength(0);

  chart.focus();
  await userEvent.keyboard("{Home}");
  expect(chart.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-12-10")}: No transfers recorded`);
  expect(screen.getByTestId("usage-chart-slot")).toBeTruthy();
  expect(screen.getAllByTestId("usage-chart-bar").every(bar => bar.hasAttribute("data-dimmed"))).toBe(true);
  await userEvent.keyboard("{ArrowRight}{ArrowRight}");
  expect(chart.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-12-12")}: 3.0 GB`);
  expect(readout.textContent).toContain("3.0 GB");
  expect(screen.getAllByTestId("usage-chart-bar")[0]!.hasAttribute("data-active")).toBe(true);
  expect(screen.getAllByTestId("usage-chart-bar")[1]!.hasAttribute("data-dimmed")).toBe(true);
  await userEvent.keyboard("{End}{ArrowLeft}");
  expect(chart.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-12-15")}: 14 GB`);
  expect(screen.getAllByTestId("usage-chart-bar")[1]!.hasAttribute("data-active")).toBe(true);
  await userEvent.keyboard("{Escape}");
  expect(readout.hasAttribute("data-active")).toBe(false);
  expect(screen.queryByTestId("usage-chart-slot")).toBeNull();

  // jsdom has no layout: the plot is 640 px wide by default; 7 days span the area after the axis labels.
  chart.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 136, width: 640, height: 136, x: 0, y: 0, toJSON() {} });
  fireEvent.pointerMove(chart, { pointerType: "mouse", clientX: 632, buttons: 0 });
  expect(readout.textContent).toContain(usageDayLabel("2026-12-16"));
  expect(readout.hasAttribute("data-active")).toBe(true);
  fireEvent.pointerLeave(chart);
  expect(readout.hasAttribute("data-active")).toBe(false);
  // A tap pins the day, a drag moves it, and it stays after the finger lifts.
  fireEvent.pointerDown(chart, { pointerType: "touch", button: 0, buttons: 1, pointerId: 1, clientX: 632 });
  fireEvent.pointerMove(chart, { pointerType: "touch", buttons: 1, pointerId: 1, clientX: 530 });
  fireEvent.pointerUp(chart, { pointerType: "touch", button: 0, pointerId: 1 });
  fireEvent.pointerLeave(chart);
  expect(chart.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-12-15")}: 14 GB`);
  // A touch moving past without pressing does not change the selection.
  fireEvent.pointerMove(chart, { pointerType: "touch", buttons: 0, clientX: 80 });
  expect(chart.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-12-15")}: 14 GB`);

  const provider = screen.getByRole("combobox", { name: "Provider" });
  provider.focus();
  await userEvent.selectOptions(provider, "Torrent peers");
  expect(document.activeElement === provider).toBe(true);
  const peers = screen.getByRole("slider", { name: "Received per day, Torrent peers, last 7 days" });
  await userEvent.tab();
  expect(document.activeElement === peers).toBe(true);
  await userEvent.keyboard("{End}{ArrowLeft}");
  expect(peers.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-12-15")}: 2.0 GB`);
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  expect(peers.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-12-12")}: No transfers recorded`);

  await userEvent.click(screen.getByRole("radio", { name: "30 days" }));
  const month = await screen.findByRole("slider", { name: "Received per day, Torrent peers, last 30 days" });
  expect(month.getAttribute("aria-valuemax")).toBe("29");
  expect(month.getAttribute("data-variant")).toBe("bar");
  expect(screen.getAllByTestId("usage-chart-bar")).toHaveLength(1);
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Provider" }), "all");
  const all = screen.getByRole("slider", { name: "Received per day, all providers, last 30 days" });
  expect(screen.getAllByTestId("usage-chart-bar")).toHaveLength(3);
  all.focus();
  await userEvent.keyboard("{Home}{PageUp}");
  expect(all.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-11-24")}: No transfers recorded`);
  await userEvent.keyboard("{PageDown}{ArrowRight}{ArrowRight}{ArrowRight}");
  expect(all.getAttribute("aria-valuetext")).toBe(`${usageDayLabel("2026-11-20")}: 1.0 GB`);

  // Live: the speed poll answered once, so there is one measured point and no provider choice.
  await userEvent.click(screen.getByRole("radio", { name: "Live" }));
  const live = screen.getByRole("slider", { name: "Download speed and download disk used, last 5 minutes" });
  expect(live.getAttribute("data-variant")).toBe("line");
  expect(screen.queryAllByTestId("usage-chart-bar")).toHaveLength(0);
  expect(live.getAttribute("aria-valuetext")).toMatch(/: 3\.0 MB\/s, download disk used unavailable$/);
  expect(screen.queryByRole("combobox", { name: "Provider" })).toBeNull();
});

it("has a table and its toggle only in the day views, and keeps an open table open after Live", async () => {
  vi.spyOn(api, "downloadSpeed").mockResolvedValue(answer([sample(0, 3 * 1_048_576, { kind: "usenet", usedBytes: GB, totalBytes: 4 * GB })]));
  vi.spyOn(api, "downloadUsage").mockResolvedValue(usage);
  mount();
  await userEvent.click(await screen.findByRole("button", { name: "Show table" }));
  expect(await screen.findByRole("table")).toBeTruthy();
  const note = screen.getByText(/server time zone/);

  await userEvent.click(screen.getByRole("radio", { name: "Live" }));
  expect(await screen.findByRole("slider", { name: "Download speed and Usenet disk used, last 5 minutes" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /table/ })).toBeNull();
  // Its space stays, so the period control does not move.
  expect(screen.getByText("Hide table").closest("button")?.style.visibility).toBe("hidden");
  expect(screen.queryByRole("table")).toBeNull();
  expect(note.closest("[hidden]")).toBeTruthy();
  expect(screen.queryByText(/samples that the server takes|download folder/)).toBeNull();
  expect(screen.getByTestId("download-speed").textContent).toBe("3.0 MB/s");
  expect(screen.getByTestId("download-disk").textContent).toBe("25.0% of 4.0 GB");

  for (const period of ["7 days", "30 days"]) {
    await userEvent.click(screen.getByRole("radio", { name: period }));
    expect(screen.getByRole("button", { name: "Hide table" }).getAttribute("aria-expanded")).toBe("true");
    expect(await screen.findByRole("table")).toBeTruthy();
  }
});

it.each([true, false])("distinguishes idle measurements from unmeasured clients (measuring %s)", async measuring => {
  const coverage = { measuring, excludedClients: ["dev.tantalar.plugin.qbittorrent"] };
  vi.spyOn(api, "downloadSpeed").mockResolvedValue({ ...answer([]), ...coverage, bytesPerSecond: measuring ? 0 : null });
  vi.spyOn(api, "downloadUsage").mockResolvedValue({ ...usage, ...coverage, days: [], providers: [], totalBytes: 0 });
  mount();
  expect(await screen.findByText(/Excludes qBittorrent/)).toBeTruthy();
  expect(screen.getByTestId("download-speed").textContent).toBe(measuring ? "0 B/s" : "Not measured");
  expect(screen.getByText("Today").nextElementSibling?.textContent).toBe(measuring ? "0 B" : "Not measured");
  expect(screen.getByText("Last 7 days").nextElementSibling?.textContent).toBe(measuring ? "0 B" : "Not measured");
});

it("keeps only a measured download disk with each sample and gives its used share", () => {
  const TB = 1_024 * GB;
  const disk = (reading: { usedBytes: number | null; totalBytes: number | null } | null) =>
    speedPoints(answer([sample(0, 10, reading && { kind: "usenet", ...reading })]), null)[0]!.disk;
  expect(usedPercent(disk({ usedBytes: TB, totalBytes: 4 * TB }))).toBe(25);
  // Impossible or missing readings are not drawn: no size, more used than the size, not a number, or null.
  for (const reading of [{ usedBytes: 0, totalBytes: 0 }, { usedBytes: 5 * TB, totalBytes: 4 * TB }, { usedBytes: Number.NaN, totalBytes: TB }, { usedBytes: null, totalBytes: null }, null]) {
    expect(disk(reading)).toBeNull();
  }
  expect(usedPercent(null)).toBeNull();
});

it("draws the Usenet download disk as a second line on a 0 to 100% scale, with gaps and a live figure", async () => {
  const TB = 1_024 * GB;
  const answers = [
    sample(0, 2 * 1_048_576, { kind: "usenet", usedBytes: 2.5 * TB, totalBytes: 4 * TB }),
    sample(2, 3 * 1_048_576, { kind: "usenet", usedBytes: 2.52 * TB, totalBytes: 4 * TB }),
    sample(4, null, { kind: "usenet", usedBytes: 2.54 * TB, totalBytes: 4 * TB }),
    // The server could not read the disk: unavailable, never 0% and never another disk.
    sample(6, 1_048_576, { kind: "usenet", usedBytes: null, totalBytes: null }),
  ].map(item => answer([item]));
  let call = 0;
  vi.spyOn(api, "downloadSpeed").mockImplementation(async () => answers[Math.min(call++, answers.length - 1)]!);
  vi.spyOn(api, "downloadUsage").mockResolvedValue(usage);
  mount();
  // The figure is the newest reading, with the size of the volume it belongs to.
  await waitFor(() => expect(screen.getByTestId("download-disk").textContent).toBe("62.5% of 4.0 TB"));
  expect(screen.getByText("Usenet disk used")).toBeTruthy();
  await userEvent.click(screen.getByRole("radio", { name: "Live" }));
  const chart = await screen.findByRole("slider", { name: "Download speed and Usenet disk used, last 5 minutes" });
  expect(chart.getAttribute("aria-valuetext")).toMatch(/: 2\.0 MB\/s, Usenet disk used 62\.5%$/);
  expect(screen.getByText("100%")).toBeTruthy();
  expect(screen.getByText("0%")).toBeTruthy();

  // Three more polls: speed is missing once and the volume once. Each line breaks only where its own value is missing.
  for (let index = 0; index < 3; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
    const before = call;
    await waitFor(() => expect(call).toBeGreaterThan(before), { timeout: 3_000 });
  }
  await waitFor(() => expect(screen.getByTestId("download-disk").textContent).toBe("Unavailable"), { timeout: 3_000 });
  expect(screen.getAllByTestId("usage-chart-run2")).toHaveLength(1); // samples 1 to 3 joined, sample 4 missing
  chart.focus();
  await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}");
  expect(chart.getAttribute("aria-valuetext")).toMatch(/: Speed unavailable, Usenet disk used 63\.5%$/);
  expect(within(screen.getByTestId("usage-chart-secondary")).getByText("63.5%")).toBeTruthy();
  await userEvent.keyboard("{End}");
  expect(chart.getAttribute("aria-valuetext")).toMatch(/: 1\.0 MB\/s, Usenet disk used unavailable$/);
}, 20_000);

it("fills the time of a hidden tab, a failed poll and another page with the samples of the server", async () => {
  // The server measures every 2 s, also while no page asks.
  let clock = 20;
  let offline = false;
  const speedCall = vi.spyOn(api, "downloadSpeed").mockImplementation(async since => {
    if (offline) throw new Error("offline");
    const all = Array.from({ length: clock / 2 + 1 }, (_, index) => sample(index * 2));
    return answer(all.filter(item => !since || item.sampledAt > since), iso(clock));
  });
  vi.spyOn(api, "downloadUsage").mockResolvedValue(usage);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  const view = mount(client);
  await userEvent.click(await screen.findByRole("radio", { name: "Live" }));
  // The first answer already has the time before the page was open.
  const points = () => Number(screen.getByRole("slider").getAttribute("aria-valuemax")) + 1;
  await waitFor(() => expect(points()).toBe(11));

  act(() => focusManager.setFocused(false));
  clock = 120;
  const hidden = speedCall.mock.calls.length;
  await act(() => new Promise(resolve => setTimeout(resolve, 2_200)));
  expect(speedCall).toHaveBeenCalledTimes(hidden);
  // The first poll after the return fails. The chart shows that, and the next answer corrects it.
  offline = true;
  act(() => focusManager.setFocused(true));
  await waitFor(() => expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toMatch(/Speed unavailable/));
  offline = false;
  await waitFor(() => expect(points()).toBe(61), { timeout: 3_000 });
  expect(speedCall).toHaveBeenLastCalledWith(iso(20));
  expect(screen.getAllByTestId("usage-chart-run")).toHaveLength(1);

  view.unmount();
  clock = 180;
  mount(client);
  await userEvent.click(await screen.findByRole("radio", { name: "Live" }));
  await waitFor(() => expect(points()).toBe(91));
  expect(speedCall).toHaveBeenLastCalledWith(iso(120));
  expect(screen.getAllByTestId("usage-chart-run")).toHaveLength(1);
}, 20_000);

it("shows friendly names for excluded client plugins and flags active speed limits", async () => {
  vi.spyOn(api, "downloadSpeed").mockResolvedValue({
    ...answer([sample(0, 2 * 1_048_576)]),
    excludedClients: ["dev.tantalar.plugin.fixture-download-client", "dev.tantalar.plugin.qbittorrent"],
  });
  vi.spyOn(api, "downloadUsage").mockResolvedValue(usage);
  vi.spyOn(api, "downloadSpeedLimits").mockResolvedValue({
    providers: [
      { engine: "usenet", id: "primary", name: "Example News", bytesPerSecond: 10 * 1_048_576 },
      { engine: "torrent", id: "native", name: "Torrents", bytesPerSecond: 0 },
    ],
  });
  mount();
  expect(await screen.findByText(/Excludes Fixture Download Client, qBittorrent\./)).toBeTruthy();
  expect(screen.queryByText(/dev\.tantalar\.plugin\./)).toBeNull();
  const limitBanner = await screen.findByTestId("active-speed-limits");
  expect(limitBanner.textContent).toContain("Speed limit active: Example News (10 MB/s)");
});
