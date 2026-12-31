/**
 * Multi-select and bulk actions on Downloads → Queue and Wanted: removal
 * keeps files, names the state the user saw, is confirmed once for a fixed
 * set of rows, and reports partial failure with the failed rows still selected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import React from "react";
import { NotificationProvider } from "../src/notifications";

type Handler = (path: string, init?: RequestInit) => { status: number; body: unknown } | undefined;
const routes: Handler[] = [];
vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  for (const handler of routes) {
    const res = handler(path, init);
    if (res) return new Response(JSON.stringify(res.body), { status: res.status, headers: { "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({ error: `no route: ${path}` }), { status: 404, headers: { "content-type": "application/json" } });
}));

const { QueueView, WantedView } = await import("../src/admin/views.js");
const { nameRows, bulkSummary } = await import("../src/admin/bulk-actions.js");

if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
    matches: false, media: query, onchange: null, addListener: () => undefined, removeListener: () => undefined,
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
  }) });
}
if (!("ResizeObserver" in window)) {
  class ResizeObserverStub { observe(): void {} unobserve(): void {} disconnect(): void {} }
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;
}

function withProviders(ui: React.ReactElement): React.ReactElement {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <MantineProvider env="test"><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
    <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
  </NotificationProvider></MantineProvider>;
}

const job = (jobId: string, title: string, state: string, extra: Record<string, unknown> = {}) => ({
  jobId, itemKey: `movie:${jobId}`, title, source: "usenet", enginePluginId: "dev.tantalar.plugin.usenet-native", state,
  progressPercent: 0, sizeBytes: 1000, receivedBytes: 0, etaAt: null, warnings: [], retryCount: 0, priority: 0,
  failureReason: state === "failed" ? "Saved progress belongs to more than one download." : null, removed: false,
  importHandoffPath: null, correlationId: null, createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z", ...extra,
});

beforeEach(() => { routes.length = 0; });
afterEach(() => { cleanup(); });

describe("bulk action text", () => {
  it("names a short list in full and counts a long one", () => {
    expect(nameRows(["A"])).toBe("A");
    expect(nameRows(["A", "B"])).toBe("A and B");
    expect(nameRows(["A", "B", "C"])).toBe("A, B and C");
    expect(nameRows(["A", "B", "C", "D", "E"])).toBe("A, B, C and 2 more");
  });

  it("calls a partial run a warning and names each failure", () => {
    const summary = bulkSummary("Removed", "download", { done: ["a"], failed: [{ item: "b", message: "Engine offline" }] }, (x: string) => x.toUpperCase());
    expect(summary).toEqual({ severity: "warning", message: "Removed 1 of 2 downloads. Failed: B: Engine offline. The failed rows stay selected." });
    expect(bulkSummary("Removed", "download", { done: [], failed: [{ item: "b", message: "x" }] }, String).severity).toBe("error");
    expect(bulkSummary("Paused", "download", { done: ["a", "b"], failed: [] }, String)).toEqual({ severity: "success", message: "Paused 2 downloads." });
  });
});

describe("Queue multi-select", () => {
  it("keeps removed downloads read-only even when their last state was downloading or paused", async () => {
    const history = { removed: true, status: "removed" };
    const active = job("live", "Live download", "downloading");
    routes.push(p => p.startsWith("/api/v1/queue?") ? { status: 200, body: { jobs: p.includes("includeHistory=1")
      ? [active, job("gone", "The Odyssey", "downloading", history), job("old", "Old download", "paused", history)]
      : [active] } } : undefined);
    render(withProviders(<QueueView adminId={null} />));
    fireEvent.click(await screen.findByLabelText("Show download history"));
    await screen.findByText("The Odyssey");
    expect(screen.queryByTestId("pause-gone")).toBeNull();
    expect(screen.queryByTestId("resume-old")).toBeNull();
    expect(screen.getByTestId("pause-live")).toBeTruthy();
    for (const name of ["Select The Odyssey", "Select Old download"]) {
      expect((screen.getByRole("checkbox", { name }) as HTMLInputElement).disabled).toBe(true);
    }
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all rows on this page" }));
    expect(within(screen.getByRole("group", { name: "Selection" })).getByText("1 selected")).toBeTruthy();
  });

  it("offers only selectable rows and shows the actions that apply to the selection", async () => {
    routes.push(p => p.startsWith("/api/v1/queue?") ? { status: 200, body: { jobs: [
      job("j1", "Failed One", "failed"),
      job("j2", "Running Two", "downloading"),
      job("j3", "Done Three", "completed"),
      job("j4", "Importing Four", "failed", { importProgress: { phase: "copying", percent: 10 } }),
    ] } } : undefined);
    render(withProviders(<QueueView adminId={null} />));
    expect((await screen.findByRole("checkbox", { name: "Select Done Three" }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Select Importing Four" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all rows on this page" }));
    const bar = screen.getByRole("group", { name: "Selection" });
    expect(within(bar).getByText("2 selected")).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Retry 1 of 2" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Pause 1 of 2" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(within(bar).queryByRole("button", { name: /Resume/ })).toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: "Clear selection" }));
    expect(within(bar).getByText("Select all 2")).toBeTruthy();
  });

  it("removes the confirmed rows only, keeps files, guards each state and keeps failed rows selected", async () => {
    let jobs = [job("j1", "Sintel", "failed"), job("j2", "Big Buck Bunny", "failed"), job("j3", "Harbour Lights", "paused")];
    const actions: Array<{ jobId: string; body: Record<string, unknown> }> = [];
    routes.push(
      p => p.startsWith("/api/v1/queue?") ? { status: 200, body: { jobs } } : undefined,
      (p, init) => {
        const match = p.match(/^\/api\/v1\/queue\/([^/]+)\/actions$/);
        if (!match) return undefined;
        actions.push({ jobId: match[1]!, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (match[1] === "j2") return { status: 409, body: { error: "This download changed to queued after you selected it. Nothing was changed." } };
        jobs = jobs.filter(item => item.jobId !== match[1]);
        return { status: 200, body: { removed: true, dataFilesDeleted: false } };
      },
    );
    render(withProviders(<QueueView adminId={null} />));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Sintel" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Big Buck Bunny" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Selection" })).getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Remove “Sintel” and “Big Buck Bunny” from the queue?")).toBeTruthy();
    // The selection is frozen while the confirmation is open.
    expect((screen.getByRole("checkbox", { name: "Select Harbour Lights" }) as HTMLInputElement).disabled).toBe(true);
    // A refetch that adds a failed job does not add it to the confirmed rows.
    jobs = [...jobs, job("j5", "New Arrival", "failed")];
    await screen.findByText("New Arrival", undefined, { timeout: 4000 });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and keep files" }));
    await waitFor(() => expect(actions).toHaveLength(2));
    expect(actions).toEqual([
      { jobId: "j1", body: { action: "remove", deleteDataFiles: false, expectedState: "failed" } },
      { jobId: "j2", body: { action: "remove", deleteDataFiles: false, expectedState: "failed" } },
    ]);
    expect(await screen.findByText("Removed 1 of 2 downloads. Failed: Big Buck Bunny: This download changed to queued after you selected it. Nothing was changed. The failed rows stay selected.")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "Select Big Buck Bunny" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Select New Arrival" }) as HTMLInputElement).checked).toBe(false);
  }, 10_000);

  it("drops rows that leave the page from the selection", async () => {
    let search = "";
    routes.push(p => {
      if (!p.startsWith("/api/v1/queue?")) return undefined;
      search = new URL(p, "http://x").searchParams.get("search") ?? "";
      const all = [job("j1", "Alpha", "failed"), job("j2", "Beta", "failed")];
      return { status: 200, body: { jobs: all.filter(item => item.title.toLowerCase().includes(search.toLowerCase())) } };
    });
    render(withProviders(<QueueView adminId={null} />));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select all rows on this page" }));
    expect(within(screen.getByRole("group", { name: "Selection" })).getByText("2 selected")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter Downloads" }), { target: { value: "alp" } });
    await waitFor(() => expect(screen.queryByText("Beta")).toBeNull(), { timeout: 3000 });
    await waitFor(() => expect(within(screen.getByRole("group", { name: "Selection" })).getByText("1 selected")).toBeTruthy());
  });
});

describe("Wanted multi-select", () => {
  const ITEMS = [
    { itemKey: "movie:a", kind: "movie", id: "a", versionId: "default", title: "Quiet Meridian", state: "missing", failureDetail: null, recovery: { action: "search", label: "Search releases" } },
    { itemKey: "series:b:S01E02", kind: "series", id: "b", episodeKey: "S01E02", title: "Salt Road S01E02", state: "missing", failureDetail: null, recovery: { action: "search", label: "Search releases" } },
    { itemKey: "movie:c", kind: "movie", id: "c", title: "Paused Film", state: "paused", failureDetail: null, recovery: { action: "resume", label: "Resume download", jobId: "job-c" } },
    { itemKey: "movie:d", kind: "movie", id: "d", title: "Queued Film", state: "queued", failureDetail: null, recovery: null },
  ];

  it("guards bulk resume by state and opens a subsequent removal without an old success message", async () => {
    const items = [ITEMS[2]!, { itemKey: "movie:e", kind: "movie", id: "e", title: "Failed Film", state: "failed",
      failureDetail: "Ambiguous progress", recovery: { action: "remove", label: "Remove", jobId: "job-e" } }];
    let request: unknown;
    routes.push(
      p => p.startsWith("/api/v1/acquisition/wanted?") ? { status: 200, body: { items, total: items.length } } : undefined,
      (p, init) => {
        if (p !== "/api/v1/queue/job-c/actions") return undefined;
        request = JSON.parse(String(init?.body));
        return { status: 200, body: {} };
      },
    );
    render(withProviders(<WantedView adminId={null} />));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Paused Film" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Selection" })).getByRole("button", { name: "Resume" }));
    await screen.findByText("Resumed 1 download.");
    expect(request).toEqual({ action: "resume", expectedState: "paused" });
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText("Resumed 1 download.")).toBeNull();
  });

  it("auto searches the missing rows and reports the ones that queued nothing", async () => {
    const searches: Array<{ path: string; body: unknown }> = [];
    routes.push(
      p => p.startsWith("/api/v1/acquisition/wanted?") ? { status: 200, body: { items: ITEMS, total: ITEMS.length, facets: {} } } : undefined,
      (p, init) => {
        if (!p.endsWith("/auto-search")) return undefined;
        searches.push({ path: p, body: JSON.parse(String(init?.body)) });
        return { status: 200, body: { refusedIndexers: ["paused"], attempts: [{ itemKey: "x", versionId: "default", outcome: p.includes("/movie/a/") ? "grabbed" : "no-release", searched: true }], remaining: 0 } };
      },
    );
    render(withProviders(<WantedView adminId={null} />));
    expect((await screen.findByRole("checkbox", { name: "Select Queued Film" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all rows on this page" }));
    const bar = screen.getByRole("group", { name: "Selection" });
    expect(within(bar).getByText("3 selected")).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Resume 1 of 3" })).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Auto search 2 of 3" }));
    await waitFor(() => expect(searches).toHaveLength(2));
    expect(searches).toEqual([
      { path: "/api/v1/acquisition/managed/movie/a/auto-search", body: { versionId: "default" } },
      { path: "/api/v1/acquisition/managed/series/b/auto-search", body: { refusedIndexers: ["paused"], episodeKey: "S01E02" } },
    ]);
    expect(await screen.findByText("Queued a release for 1 of 2 titles. Not queued: Salt Road S01E02: no eligible release. Use Search releases on a row to see each reason.")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "Select Salt Road S01E02" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Select Quiet Meridian" }) as HTMLInputElement).checked).toBe(false);
  });
});
