/**
 * Downloads queue row: the leading pause or resume toggle, the Remove split
 * button, and "Delete and search again" with each failure path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import React from "react";
import { NotificationProvider } from "../src/notifications";

type Call = { method: string; path: string; body: Record<string, unknown> | null };
type Reply = { status: number; body: unknown };
let jobs: unknown[] = [];
let calls: Call[] = [];
let onAction: (body: Record<string, unknown>) => Reply = () => ({ status: 200, body: {} });
let onAutoSearch: (body: Record<string, unknown>) => Reply | Promise<Reply> = () => ({ status: 200, body: { attempts: [], remaining: 0 } });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  calls.push({ method: init?.method ?? "GET", path, body });
  if (path.endsWith("/actions")) { const r = onAction(body ?? {}); return json(r.status, r.body); }
  if (path.endsWith("/auto-search")) { const r = await onAutoSearch(body ?? {}); return json(r.status, r.body); }
  if (path.includes("/api/v1/queue")) return json(200, { jobs });
  return json(404, { error: `no route: ${path}` });
}));

const { QueueView } = await import("../src/admin/views.js");

if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
    matches: false, media: query, onchange: null, addListener: () => undefined, removeListener: () => undefined,
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
  }) });
}
if (!("ResizeObserver" in window)) {
  class ResizeObserverStub { observe(): void {} unobserve(): void {} disconnect(): void {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
}

function renderQueue() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider env="test"><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
      <QueryClientProvider client={qc}><QueueView adminId={null} onSearchReleases={() => {}} /></QueryClientProvider>
    </NotificationProvider></MantineProvider>,
  );
}

const MOVIE = {
  jobId: "job-m", itemKey: "movie-elf", title: "Elf.Me.2023.2160p", source: "usenet", enginePluginId: "dev.tantalar.plugin.usenet-native",
  state: "downloading", progressPercent: 20, sizeBytes: 2000, receivedBytes: 400, etaAt: null, warnings: [], retryCount: 0, priority: 0,
  failureReason: null, removed: false, importHandoffPath: null, correlationId: null, createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z",
  releaseBlockable: true, versionId: "uhd", versionName: "4K", search: { kind: "movie", id: "movie-elf", versionId: "uhd" },
  media: { title: "Elf Me", kind: "movie", year: 2023 },
};
const EPISODE = {
  ...MOVIE, jobId: "job-e", itemKey: "series-w:S01E02", title: "Wild.S01E02.1080p", versionId: "default", versionName: undefined,
  search: { kind: "series", id: "series-w", episodeKey: "S01E02" }, media: { title: "Wildwood", kind: "series", episode: "S01E02" },
};
const actionCalls = () => calls.filter(call => call.path.endsWith("/actions"));
const searchCalls = () => calls.filter(call => call.path.endsWith("/auto-search"));

async function openReplace(jobId: string) {
  fireEvent.click(await screen.findByTestId(`remove-menu-${jobId}`));
  fireEvent.click(await screen.findByTestId(`replace-${jobId}`));
  return screen.findByTestId("replace-confirm");
}
const confirm = () => fireEvent.click(screen.getByRole("button", { name: "Delete and search again" }));

beforeEach(() => {
  jobs = [MOVIE];
  calls = [];
  onAction = () => ({ status: 200, body: { removed: true, dataFilesDeleted: "unknown", releaseBlocked: true, note: "Removed from the queue. Searches for this title now skip this release." } });
  onAutoSearch = () => ({ status: 200, body: { attempts: [{ outcome: "grabbed", release: { title: "Elf.Me.2023.2160p.OTHER", quality: "2160p" } }], remaining: 0 } });
});
afterEach(() => cleanup());

describe("queue row pause or resume toggle", () => {
  it("is one icon-only button, placed before Queue and Title, that names its action and title", async () => {
    jobs = [MOVIE, { ...MOVIE, jobId: "job-p", state: "paused" }, { ...MOVIE, jobId: "job-f", state: "failed", failureReason: "CRC" }];
    renderQueue();
    const pause = await screen.findByRole("button", { name: "Pause Elf Me" });
    expect(pause.textContent).toBe("");
    // The leading toggle keeps its own cell before the first data column.
    const row = pause.closest("tr")!;
    const cells = [...row.children];
    const toggleCell = pause.closest("td")!;
    expect(toggleCell.classList.contains("tantalar-grid-leading")).toBe(true);
    expect(cells.indexOf(toggleCell)).toBe(1);
    const headers = row.closest("table")!.querySelectorAll("thead th");
    expect(headers[2]!.textContent).toBe("Queue");
    expect(headers[3]!.textContent).toBe("Title");
    expect(cells[3]!.textContent).toContain("Elf Me");
    expect(screen.getByTestId("remove-job-m").closest("td")).not.toBe(toggleCell);
    const resume = screen.getByRole("button", { name: "Resume Elf Me" });
    expect(resume.getAttribute("data-testid")).toBe("resume-job-p");
    expect(screen.queryByTestId("pause-job-p")).toBeNull();
    // A failed row keeps Retry and has an empty leading cell so titles stay aligned.
    const retry = screen.getByTestId("retry-job-f");
    expect(retry).toBeTruthy();
    expect(screen.queryByTestId("pause-job-f")).toBeNull();
    expect(screen.queryByTestId("resume-job-f")).toBeNull();
    expect(retry.closest("tr")!.children[1]!.classList.contains("tantalar-grid-leading")).toBe(true);
    expect(retry.closest("tr")!.children[1]!.childElementCount).toBe(0);
    fireEvent.click(pause);
    await waitFor(() => expect(actionCalls()[0]?.body).toEqual({ action: "pause" }));
    fireEvent.click(await screen.findByRole("button", { name: "Resume Elf Me" }));
    await waitFor(() => expect(actionCalls()[1]?.body).toEqual({ action: "resume" }));
  });

  it("omits the leading column when no rows on the page can pause or resume", async () => {
    jobs = [{ ...MOVIE, jobId: "job-f", state: "failed", failureReason: "CRC" }];
    renderQueue();
    const retry = await screen.findByTestId("retry-job-f");
    expect(retry.closest("table")!.querySelector(".tantalar-grid-leading")).toBeNull();
  });

  it("places the toggle before the artwork in list view, reserves the slot for other rows, and places it beside the title in tile view", async () => {
    jobs = [MOVIE, { ...MOVIE, jobId: "job-p", state: "paused" }, { ...MOVIE, jobId: "job-f", state: "failed", failureReason: "CRC" }];
    renderQueue();
    await screen.findByTestId("pause-job-m");
    fireEvent.click(screen.getByRole("button", { name: "List layout" }));
    const listPause = await screen.findByTestId("pause-job-m");
    const media = listPause.closest(".tantalar-explorer__media");
    expect(media).toBeTruthy();
    expect(media!.firstElementChild!.contains(listPause)).toBe(true);
    expect(media!.querySelector(".tantalar-explorer__artwork")).toBeTruthy();
    // A failed row in List view keeps the same media wrapper and an empty leading slot so posters stay aligned.
    const failedCard = screen.getByTestId("retry-job-f").closest("article")!;
    const failedSlot = failedCard.querySelector(".tantalar-explorer__media > .tantalar-explorer__leading");
    expect(failedSlot).toBeTruthy();
    expect(failedSlot!.childElementCount).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Small tiles layout" }));
    const tilePause = await screen.findByTestId("pause-job-m");
    const primaryRow = tilePause.closest(".tantalar-explorer__primary-row");
    expect(primaryRow).toBeTruthy();
    expect(primaryRow!.firstElementChild!.contains(tilePause)).toBe(true);
    expect(primaryRow!.textContent).toContain("Elf Me");
    // A failed tile uses the same primary-row container so status rows align across tiles.
    const failedTile = screen.getByTestId("retry-job-f").closest("article")!;
    expect(failedTile.querySelector(".tantalar-explorer__primary-row")).toBeTruthy();
  });

  it("keeps the eligibility rules: a space wait can pause, a plain queued job cannot", async () => {
    jobs = [{ ...MOVIE, jobId: "job-w", state: "queued", spaceWait: "Waiting for space." }, { ...MOVIE, jobId: "job-q", state: "queued" }];
    renderQueue();
    expect(await screen.findByTestId("pause-job-w")).toBeTruthy();
    expect(screen.queryByTestId("pause-job-q")).toBeNull();
    expect(screen.queryByTestId("resume-job-q")).toBeNull();
  });

  it("keeps Search, Remove and Retry in fixed order and slot classes across rows", async () => {
    jobs = [MOVIE, { ...MOVIE, jobId: "job-f", state: "failed", failureReason: "CRC" }, { ...MOVIE, jobId: "job-m2", state: "failed", failureReason: "CRC", search: undefined }];
    renderQueue();
    const retry = await screen.findByTestId("retry-job-f");
    const group = retry.closest(".tantalar-queue-actions")!;
    expect([...group.children].map(el => el.className)).toEqual([
      expect.stringContaining("tantalar-queue-search"),
      expect.stringContaining("tantalar-queue-remove"),
      expect.stringContaining("tantalar-queue-retry"),
    ]);
    // A row without Search still marks the container as having a search slot so Remove and Retry stay aligned.
    const manualGroup = screen.getByTestId("retry-job-m2").closest(".tantalar-queue-actions")!;
    expect(manualGroup.getAttribute("data-has-search")).toBe("true");
    expect(manualGroup.querySelector(".tantalar-queue-search")).toBeNull();
    expect(manualGroup.querySelector(".tantalar-queue-remove")).toBeTruthy();
    expect(manualGroup.querySelector(".tantalar-queue-retry")).toBeTruthy();
  });
});

describe("Remove split button", () => {
  it("keeps normal removal on the button and in the menu", async () => {
    renderQueue();
    fireEvent.click(await screen.findByTestId("remove-job-m"));
    expect(await screen.findByRole("button", { name: "Keep downloaded files" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "More remove options for Elf Me" }));
    fireEvent.click(await screen.findByTestId("remove-option-job-m"));
    expect(await screen.findByRole("button", { name: "Keep downloaded files" })).toBeTruthy();
    expect(actionCalls()).toHaveLength(0);
  });

  it("stays open across a progress poll", async () => {
    renderQueue();
    fireEvent.click(await screen.findByTestId("remove-menu-job-m"));
    const item = await screen.findByTestId("replace-job-m");
    const polls = () => calls.filter(call => call.path.includes("/api/v1/queue?")).length;
    const before = polls();
    jobs = [{ ...MOVIE, progressPercent: 30, receivedBytes: 600, updatedAt: "2026-12-16T00:00:02Z" }];
    await waitFor(() => expect(polls()).toBeGreaterThan(before), { timeout: 4000 });
    await waitFor(() => expect(screen.getByText("30%", { exact: false })).toBeTruthy());
    expect(screen.getByTestId("replace-job-m")).toBe(item);
  }, 10_000);

  it("closes the menu when another download takes the same row", async () => {
    renderQueue();
    fireEvent.click(await screen.findByTestId("remove-menu-job-m"));
    await screen.findByTestId("replace-job-m");
    jobs = [EPISODE];
    await screen.findByTestId("remove-menu-job-e", {}, { timeout: 4000 });
    expect(screen.queryByTestId("replace-job-e")).toBeNull();
    expect(screen.queryByTestId("replace-job-m")).toBeNull();
  });

  it.each([
    ["the release cannot be blocked", { releaseBlockable: false }, "This release cannot be blocked"],
    ["the job has no managed target", { search: undefined }, "Not linked to a wanted title"],
    ["a series job covers several episodes", { search: { kind: "series", id: "series-w" } }, "Covers several episodes. Use Search to choose"],
    ["a movie job has no version", { search: { kind: "movie", id: "movie-elf" } }, "The wanted version is not known"],
    ["the ownership is ambiguous", { state: "failed", removeOnly: true, releaseBlockable: false }, "This release cannot be blocked"],
  ])("disables Delete and search again when %s", async (_case, patch, reason) => {
    jobs = [{ ...MOVIE, ...patch }];
    renderQueue();
    fireEvent.click(await screen.findByTestId("remove-menu-job-m"));
    const item = await screen.findByTestId("replace-job-m");
    expect(item.hasAttribute("disabled") || item.getAttribute("data-disabled") === "true").toBe(true);
    expect(item.textContent).toContain(reason);
    fireEvent.click(item);
    expect(screen.queryByTestId("replace-confirm")).toBeNull();
  });
});

describe("Delete and search again", () => {
  it("needs explicit confirmation and does nothing on Cancel", async () => {
    renderQueue();
    const dialog = await openReplace("job-m");
    expect(dialog.textContent).toContain("Deletes the downloaded files of this release.");
    expect(dialog.textContent).toContain("Blocks this release for Elf Me.");
    expect(dialog.textContent).toContain("Deletion still applies");
    expect(dialog.textContent).toContain("Searches again for Elf Me (4K) only");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("replace-confirm")).toBeNull());
    expect(actionCalls()).toHaveLength(0);
    expect(searchCalls()).toHaveLength(0);
  });

  it("removes with files and block for the state seen, then searches the same movie version", async () => {
    renderQueue();
    await openReplace("job-m");
    confirm();
    await waitFor(() => expect(searchCalls()).toHaveLength(1));
    expect(actionCalls().map(call => call.body)).toEqual([{ action: "remove", expectedState: "downloading", deleteDataFiles: true, blockRelease: true }]);
    expect(searchCalls()[0]!.path).toBe("/api/v1/acquisition/managed/movie/movie-elf/auto-search");
    expect(searchCalls()[0]!.body).toEqual({ versionId: "uhd" });
    expect(await screen.findByText("Removed and blocked. Replacement queued. File deletion unconfirmed.")).toBeTruthy();
  });

  it("searches one episode of a series and nothing wider", async () => {
    jobs = [EPISODE];
    renderQueue();
    const dialog = await openReplace("job-e");
    expect(dialog.textContent).toContain("Searches again for Wildwood S01E02 only");
    confirm();
    await waitFor(() => expect(searchCalls()).toHaveLength(1));
    expect(searchCalls()[0]!.path).toBe("/api/v1/acquisition/managed/series/series-w/auto-search");
    expect(searchCalls()[0]!.body).toEqual({ episodeKey: "S01E02" });
  });

  it("does not search when the job changed since the user saw it", async () => {
    onAction = () => ({ status: 409, body: { error: "This download changed to paused after you selected it. Nothing was changed." } });
    renderQueue();
    await openReplace("job-m");
    confirm();
    expect(await screen.findByText(/Nothing was changed\. No new search ran\./)).toBeTruthy();
    expect(searchCalls()).toHaveLength(0);
    expect(screen.queryByTestId("replace-confirm")).toBeNull();
  });

  it.each([
    ["false", { releaseBlocked: false, note: "Removed. The release could not be blocked. Search results can still offer it." }],
    ["absent", { note: "Removed." }],
  ])("does not search when the block result is %s", async (_case, body) => {
    onAction = () => ({ status: 200, body: { removed: true, dataFilesDeleted: "unknown", ...body } });
    renderQueue();
    await openReplace("job-m");
    confirm();
    expect(await screen.findByText(_case === "false" ? "Removed. Could not block the release. No new search ran. File deletion unconfirmed." : "Removed. Release block unconfirmed. No new search ran. File deletion unconfirmed.")).toBeTruthy();
    expect(searchCalls()).toHaveLength(0);
  });

  it("does not search when the server did not confirm the removal", async () => {
    onAction = () => ({ status: 200, body: { job: MOVIE } });
    renderQueue();
    await openReplace("job-m");
    confirm();
    expect(await screen.findByText("The download was not removed. No new search ran.")).toBeTruthy();
    expect(searchCalls()).toHaveLength(0);
  });

  it("reports a failed search after a confirmed removal and block", async () => {
    onAutoSearch = () => ({ status: 503, body: { error: "Indexers are unavailable" } });
    renderQueue();
    await openReplace("job-m");
    confirm();
    expect(await screen.findByText("Removed and blocked. Replacement search failed: Indexers are unavailable. File deletion unconfirmed.")).toBeTruthy();
  });

  it.each([
    ["no alternative release", { attempts: [{ outcome: "no-release" }], remaining: 0 }, "No matching replacement found."],
    ["a duplicate active download", { attempts: [{ outcome: "active" }], remaining: 0 }, "Another download is active."],
    ["an unmonitored title", { refused: "unmonitored", attempts: [], remaining: 0 }, "Monitoring is off."],
  ])("explains %s", async (_case, body, reason) => {
    onAutoSearch = () => ({ status: 200, body });
    renderQueue();
    await openReplace("job-m");
    confirm();
    expect(await screen.findByText(`Removed and blocked. ${reason} File deletion unconfirmed.`)).toBeTruthy();
  });

  it("runs once when the confirmation is clicked twice", async () => {
    let finish: (reply: Reply) => void = () => {};
    onAutoSearch = () => new Promise<Reply>(resolve => { finish = resolve; });
    renderQueue();
    await openReplace("job-m");
    const button = screen.getByRole("button", { name: "Delete and search again" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(searchCalls()).toHaveLength(1));
    finish({ status: 200, body: { attempts: [{ outcome: "grabbed" }], remaining: 0 } });
    expect(await screen.findByText("Removed and blocked. Replacement queued. File deletion unconfirmed.")).toBeTruthy();
    expect(actionCalls()).toHaveLength(1);
    expect(searchCalls()).toHaveLength(1);
  });
});
