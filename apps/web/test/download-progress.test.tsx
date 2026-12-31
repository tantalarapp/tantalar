import React from "react";
import { it, expect, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { DownloadProgress, activityStatus, articlesChecked, downloadRate, downloadRemainingMs, durationLabel, phasePercent, remainingMsFromRate, remainingTimeLabel } from "../src/admin/DownloadProgress";
import { importStatus } from "../src/shell/ActivityIndicator";
import { recordServerClock, resetServerClockOffset } from "../src/server-clock";
import type { DownloadJob } from "../src/api";

it("shows measured byte speed and rejects stale, restarted, or reversed samples", () => {
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) });
  const job = { jobId: "one", title: "Release", media: { title: "Movie", kind: "movie" }, state: "downloading", retryCount: 0, receivedBytes: 1_000_000, sizeBytes: 4_000_000, progressPercent: 25, updatedAt: "2026-09-06T12:00:00Z" } as DownloadJob;
  const next = { ...job, receivedBytes: 2_000_000, progressPercent: 50, updatedAt: "2026-09-06T12:00:02Z" };
  expect(downloadRate(job, next)).toBe(500_000);
  expect(downloadRate(undefined, next)).toBeNull();
  expect(downloadRate(job, { ...next, receivedBytes: 1 })).toBeNull();
  expect(downloadRate(job, { ...next, retryCount: 1 })).toBeNull();
  expect(downloadRate(job, { ...next, updatedAt: "2026-09-06T12:01:00Z" })).toBeNull();
  expect(downloadRate(job, { ...next, state: "paused" })).toBe(0);
  render(<MantineProvider><DownloadProgress job={next} bytesPerSecond={downloadRate(job, next)} /></MantineProvider>);
  expect(screen.getByText(/50% · 488 KB\/s/)).toBeTruthy();
  // Without a server etaAt, no remaining time is fabricated from a single-poll jump.
  expect(screen.queryByText(/left$/)).toBeNull();
  expect(screen.getByRole("progressbar", { name: "Movie download progress" }).getAttribute("aria-valuenow")).toBe("50");
  cleanup();

  // Server etaAt shows remaining time for active downloads, and paused jobs never show one.
  const withEta = { ...next, etaAt: new Date(Date.now() + 5 * 60_000).toISOString() };
  render(<MantineProvider><DownloadProgress job={withEta} bytesPerSecond={null} /></MantineProvider>);
  expect(screen.getByText("5 min left")).toBeTruthy();
  cleanup();

  render(<MantineProvider><DownloadProgress job={{ ...withEta, state: "paused" }} bytesPerSecond={500_000} /></MantineProvider>);
  expect(screen.queryByText(/left$/)).toBeNull();
});

it("formats remaining time smoothly across seconds, minutes, hours and days", () => {
  expect(remainingTimeLabel(null)).toBeNull();
  expect(remainingTimeLabel(0)).toBeNull();
  expect(remainingTimeLabel(-500)).toBeNull();
  expect(remainingTimeLabel(Number.NaN)).toBeNull();
  expect(remainingTimeLabel(400)).toBe("1 s left");
  expect(remainingTimeLabel(59_000)).toBe("59 s left");
  expect(remainingTimeLabel(59_500)).toBe("1 min left");
  expect(remainingTimeLabel(89_000)).toBe("1 min left");
  expect(remainingTimeLabel(90_000)).toBe("2 min left");
  expect(remainingTimeLabel(59 * 60_000 + 30_000)).toBe("1 h left");
  expect(remainingTimeLabel(65 * 60_000)).toBe("1 h 5 min left");
  expect(remainingTimeLabel(24 * 3_600_000)).toBe("1 d left");
  expect(remainingTimeLabel(26 * 3_600_000)).toBe("1 d 2 h left");
  expect(remainingTimeLabel(100 * 24 * 3_600_000)).toBeNull();
  expect(remainingMsFromRate(500, 500, 100)).toBeNull();
  expect(remainingMsFromRate(100, 500, 0)).toBeNull();
  expect(downloadRemainingMs({ receivedBytes: 1_000, sizeBytes: 1_000, etaAt: "2099-01-01T00:00:00Z" }, 0)).toBeNull();
  expect(downloadRemainingMs({ receivedBytes: 500, sizeBytes: 1_000, etaAt: null }, 0)).toBeNull();
});

it("shows the import phase, bytes and server speed instead of a finished download", () => {
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) });
  const job = {
    jobId: "odyssey", title: "The.Odyssey.2160p", media: { title: "The Odyssey", kind: "movie" }, state: "completed", status: "importing",
    retryCount: 0, receivedBytes: 49_500_000_000, sizeBytes: 49_500_000_000, progressPercent: 100, updatedAt: "2026-12-15T12:00:00Z",
    importProgress: { phase: "copying", bytes: 49_400_000_000, totalBytes: 49_500_000_000, bytesPerSecond: 115_343_360 },
  } as DownloadJob;
  render(<MantineProvider><DownloadProgress job={job} bytesPerSecond={0} /></MantineProvider>);
  expect(screen.getByText("Copying · 99%")).toBeTruthy();
  expect(screen.getByText("46 GB / 46 GB")).toBeTruthy();
  expect(screen.getByText("110 MB/s")).toBeTruthy();
  expect(screen.getByText("1 s left")).toBeTruthy();
  expect(screen.getByRole("progressbar", { name: "The Odyssey import progress, copying" }).getAttribute("aria-valuenow")).toBe("99");
  expect(screen.queryByText(/^100%/)).toBeNull();
  expect(phasePercent({ phase: "hashing", bytes: 5, totalBytes: 0, bytesPerSecond: 0 })).toBe(0);
  expect(phasePercent({ phase: "verifying", bytes: 10, totalBytes: 10, bytesPerSecond: 0 })).toBe(100);
});

it("names the copy of the replaced file to a recycle folder on another disk", () => {
  const job = {
    jobId: "old-file", title: "Release", state: "completed", status: "importing", retryCount: 0, receivedBytes: 1, sizeBytes: 1, progressPercent: 100, updatedAt: "2026-12-15T12:00:00Z",
    importProgress: { phase: "recycling", bytes: 2_000, totalBytes: 4_000, bytesPerSecond: 100 },
  } as DownloadJob;
  render(<MantineProvider><DownloadProgress job={job} bytesPerSecond={0} /></MantineProvider>);
  expect(screen.getByText("Saving the old file · 50%")).toBeTruthy();
  expect(screen.getByText("20 s left")).toBeTruthy();
  expect(importStatus({ importProgress: job.importProgress } as Parameters<typeof importStatus>[0]).detail).toBe("Saving the old file · 50% · 20 s left");
  expect(importStatus({ importProgress: { ...job.importProgress!, bytesPerSecond: 0 } } as Parameters<typeof importStatus>[0]).detail).toBe("Saving the old file · 50%");
  cleanup();
});

it("says the speed is still being measured at the start of a phase", () => {
  const job = {
    jobId: "start", title: "Release", state: "completed", retryCount: 0, receivedBytes: 1, sizeBytes: 1, progressPercent: 100, updatedAt: "2026-12-15T12:00:00Z",
    importProgress: { phase: "verifying", bytes: 0, totalBytes: 4_000, bytesPerSecond: 0 },
  } as DownloadJob;
  render(<MantineProvider><DownloadProgress job={job} bytesPerSecond={0} /></MantineProvider>);
  expect(screen.getByText("Verifying · 0%")).toBeTruthy();
  expect(screen.getByText("Measuring…")).toBeTruthy();
  expect(screen.queryByText(/left$/)).toBeNull();
  cleanup();
  render(<MantineProvider><DownloadProgress job={{ ...job, importProgress: { ...job.importProgress!, bytesPerSecond: Number.POSITIVE_INFINITY } }} bytesPerSecond={0} /></MantineProvider>);
  expect(screen.getByText("Measuring…")).toBeTruthy();
});

it("shows the engine phase, its real percent and elapsed time instead of a stale transfer rate", () => {
  cleanup();
  const job = {
    jobId: "elf", title: "Elf.Me.2160p", media: { title: "Elf Me", kind: "movie" }, state: "downloading", retryCount: 0,
    receivedBytes: 960, sizeBytes: 1000, progressPercent: 96, updatedAt: "2026-12-16T12:00:00Z",
    activity: { phase: "repairing", step: "rebuilding", elapsedMs: 29 * 60_000 + 5_000, percent: 42.7 },
  } as DownloadJob;
  render(<MantineProvider><DownloadProgress job={job} bytesPerSecond={null} /></MantineProvider>);
  expect(screen.getByText("Repairing · 42%")).toBeTruthy();
  expect(screen.getByText("Rebuilding data")).toBeTruthy();
  expect(screen.getByText("29 min elapsed")).toBeTruthy();
  expect(screen.queryByText(/Measuring/)).toBeNull();
  const bar = screen.getByRole("progressbar", { name: "Elf Me repairing progress" });
  expect(bar.getAttribute("aria-valuenow")).toBe("42");
  cleanup();
  // No bar without a real measure.
  render(<MantineProvider><DownloadProgress job={{ ...job, activity: { phase: "extracting", elapsedMs: 3_725_000 } }} bytesPerSecond={null} /></MantineProvider>);
  expect(screen.getByText("Extracting")).toBeTruthy();
  expect(screen.getByText("1 h 2 min elapsed")).toBeTruthy();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(activityStatus(job)).toBe("repairing");
  expect(activityStatus({ activity: { phase: "waiting", elapsedMs: 0 } })).toBeNull();
});

it("shows checked and missing articles when a job received no bytes, and how long a space wait lasts", () => {
  cleanup();
  const job = {
    jobId: "clay", title: "Clayface", state: "downloading", retryCount: 0, receivedBytes: 0, sizeBytes: 4_000_000, progressPercent: 0,
    updatedAt: "2026-12-16T12:00:00Z", articles: { checked: 4900, total: 5200, missing: 4900 },
  } as DownloadJob;
  render(<MantineProvider><DownloadProgress job={job} bytesPerSecond={0} /></MantineProvider>);
  expect(screen.getByText("4,900 / 5,200 checked")).toBeTruthy();
  expect(screen.getByText("4,900 articles missing")).toBeTruthy();
  expect(articlesChecked({ checked: 1, total: 2, missing: 1 })).toBe("1 / 2 checked");
  cleanup();
  render(<MantineProvider><DownloadProgress job={{ ...job, state: "queued", articles: undefined, progressPercent: 96, activity: { phase: "waiting", elapsedMs: 45_000 } }} bytesPerSecond={null} /></MantineProvider>);
  expect(screen.getByText("96% · waiting 45 s")).toBeTruthy();
  expect(durationLabel(59_999)).toBe("59 s");
  expect(durationLabel(Number.NaN)).toBe("0 s");
});

it("explains the wait between download and processing without a stale transfer percentage", () => {
  cleanup();
  const job = {
    jobId: "second", state: "queued", progressPercent: 99,
    activity: { phase: "waiting", step: "processing", elapsedMs: 65_000 },
  } as DownloadJob;
  render(<MantineProvider><DownloadProgress job={job} bytesPerSecond={null} /></MantineProvider>);
  expect(activityStatus(job)).toBe("waiting");
  expect(screen.getByText("Processing slot")).toBeTruthy();
  expect(screen.getByText("1 min elapsed")).toBeTruthy();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.queryByText(/99%|Measuring/)).toBeNull();
});

it("compensates browser clock skew using the recorded server Date header", () => {
  const clientNow = Date.parse("2026-12-30T12:10:00Z");
  const serverDate = "Wed, 30 Dec 2026 12:00:00 GMT"; // browser clock is 10 minutes fast
  recordServerClock(serverDate, clientNow);
  try {
    vi.spyOn(Date, "now").mockReturnValue(clientNow);
    const etaAt = "2026-12-30T12:05:00Z"; // 5 minutes left in server time, already in the past on browser clock
    expect(downloadRemainingMs({ receivedBytes: 100, sizeBytes: 1_000, etaAt })).toBe(5 * 60_000);
    expect(remainingTimeLabel(downloadRemainingMs({ receivedBytes: 100, sizeBytes: 1_000, etaAt }))).toBe("5 min left");
  } finally {
    resetServerClockOffset();
    vi.restoreAllMocks();
  }
});
