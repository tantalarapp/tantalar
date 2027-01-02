/**
 * Unit tests: operations UI.
 * Queue actions on durable jobs with destructive-intent confirmation,
 * plugin restart/disable with impact notice, user management with truthful
 * last-admin errors, API-key secret shown exactly once, webhook test
 * delivery feedback, backup/restore + diagnostics sections, audit view.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import { NotificationProvider } from "../src/notifications";
import React from "react";

// ---- api mock -------------------------------------------------------------------

type Handler = (path: string, init?: RequestInit) => { status: number; body: unknown } | undefined;
const routes: Array<Handler> = [];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  for (const h of routes) {
    const res = h(path, init);
    if (res) return jsonResponse(res.status, res.body);
  }
  return jsonResponse(404, { error: `no route: ${path}` });
}));

const { QueueView, WantedView, PluginsView, UsersView, AuditView, AdminTabs } = await import("../src/admin/views.js");
const { api } = await import("../src/api.js");

function withProviders(ui: React.ReactElement): React.ReactElement {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <MantineProvider env="test"><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
      <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
    </NotificationProvider></MantineProvider>
  );
}

if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}
// Mantine ScrollArea needs ResizeObserver in jsdom.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (!("ResizeObserver" in window)) {
  (window as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;
}
if (!HTMLCanvasElement.prototype.getContext) {
  HTMLCanvasElement.prototype.getContext = () => null;
}

beforeEach(() => {
  routes.length = 0;
});
afterEach(() => {
  cleanup();
});

// ---- Queue -----------------------------------------------------------------------

const ONE_JOB = {
  jobId: "job-1",
  itemKey: "series.sample",
  title: "Sample Show",
  source: "torrent",
  enginePluginId: "dev.tantalar.plugin.torrent-native",
  state: "downloading",
  progressPercent: 40,
  sizeBytes: 1000,
  receivedBytes: 400,
  etaAt: null,
  warnings: [],
  retryCount: 0,
  priority: 0,
  failureReason: null,
  removed: false,
  importHandoffPath: null,
  createdAt: "2026-08-24T00:00:00Z",
  updatedAt: "2026-08-24T00:00:00Z",
};

describe("QueueView", () => {
  it("renders durable jobs with their owning engine and operational detail", async () => {
    routes.push((p) =>
      p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [ONE_JOB] } } : undefined,
    );
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByText("Sample Show")).toBeTruthy());
    expect(screen.getByRole("cell", { name: "Torrent", exact: true })).toBeTruthy();
    // Failure and handoff columns exist even when empty.
    expect(screen.getByRole("columnheader", { name: "Detail" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Import" })).toBeTruthy();
  });

  it("shows a space wait as a neutral waiting state with its reason", async () => {
    const reason = "Waiting for free space to download. Needs 88 GB, 65 GB free. Continues automatically.";
    routes.push((p) =>
      p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [{ ...ONE_JOB, state: "queued", spaceWait: reason }] } } : undefined,
    );
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByText(reason)).toBeTruthy());
    expect(screen.getByRole("cell", { name: "Waiting", exact: true })).toBeTruthy();
    // A user can pause automatic resumption while a download waits for space.
    expect(screen.getByTestId("pause-job-1")).toBeTruthy();
    expect(screen.queryByTestId("retry-job-1")).toBeNull();
    expect(screen.getByTestId("remove-job-1")).toBeTruthy();
  });

  it("shows missing sampled articles as neutral advice, and a failure reason before it", async () => {
    const availability = { sampled: 64, missing: 3 };
    routes.push((p) =>
      p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [
        { ...ONE_JOB, availability },
        { ...ONE_JOB, jobId: "job-2", state: "failed", failureReason: "The archive is damaged.", availability },
        { ...ONE_JOB, jobId: "job-3", availability: { sampled: 64, missing: 0 } },
        { ...ONE_JOB, jobId: "job-4", availability, articles: { checked: 90, total: 200, missing: 5 } },
      ] } } : undefined,
    );
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByText("The archive is damaged.")).toBeTruthy());
    expect(screen.getAllByText("3 of 64 sampled articles are missing. PAR2 may still repair the download.")).toHaveLength(1);
    expect(screen.queryByText(/0 of 64/)).toBeNull();
    // Advice never changes the state or the controls.
    expect(screen.getByTestId("pause-job-1")).toBeTruthy();
  });

  it("offers state-appropriate actions only", async () => {
    routes.push((p) =>
      p.includes("/api/v1/queue")
        ? { status: 200, body: { jobs: [ONE_JOB, { ...ONE_JOB, jobId: "job-2", state: "failed", failureReason: "CRC mismatch" }] } }
        : undefined,
    );
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByTestId("pause-job-1")).toBeTruthy());
    // downloading job has pause; failed job has retry + shows the reason.
    expect(screen.getByTestId(`retry-job-2`)).toBeTruthy();
    expect(screen.queryByTestId(`retry-job-1`)).toBeNull();
    expect(screen.getByText("CRC mismatch")).toBeTruthy();
  });

  it("only offers to remove the queue entry when ownership is ambiguous", async () => {
    const job = { ...ONE_JOB, state: "failed", removeOnly: true, failureReason: "Saved progress is ambiguous." };
    routes.push(p => p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [job] } } : undefined);
    render(withProviders(<QueueView adminId={null} />));
    fireEvent.click(await screen.findByTestId("remove-job-1"));
    expect(screen.queryByTestId("retry-job-1")).toBeNull();
    expect(await screen.findByText("Keep downloaded files")).toBeTruthy();
    expect(screen.queryByText("Delete downloaded files")).toBeNull();
  });

  it("removes a job while keeping downloaded files when that choice is explicit", async () => {
    let actionPayload: unknown;
    routes.push(
      (p) => (p.includes("/api/v1/queue") && !p.includes("actions") ? { status: 200, body: { jobs: [ONE_JOB] } } : undefined),
      (p, init) => {
        if (p.endsWith("/actions")) {
          actionPayload = init?.body;
          return { status: 200, body: { removed: true, dataFilesDeleted: false, note: "Removed from the queue; downloaded files were kept." } };
        }
        return undefined;
      },
    );
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByTestId("remove-job-1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("remove-job-1"));
    fireEvent.click(await screen.findByRole("button", { name: "Keep downloaded files" }));
    await waitFor(() => expect(actionPayload).toContain("remove"));
    expect(actionPayload).toContain('"deleteDataFiles":false');
    await waitFor(() => expect(screen.getByText("Removed. Files kept.").closest("article")).toBeTruthy());
  });

  it("separates cancel from destructive data deletion", async () => {
    let actionPayload: string | undefined;
    routes.push(
      (p) => (p.includes("/api/v1/queue") && !p.includes("actions") ? { status: 200, body: { jobs: [ONE_JOB] } } : undefined),
      (p, init) => {
        if (!p.endsWith("/actions")) return undefined;
        actionPayload = String(init?.body ?? "");
        return { status: 200, body: { removed: true, dataFilesDeleted: "unknown", note: "File deletion was not independently verified." } };
      },
    );
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByTestId("remove-job-1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("remove-job-1"));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(actionPayload).toBeUndefined();
    fireEvent.click(screen.getByTestId("remove-job-1"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete downloaded files" }));
    await waitFor(() => expect(actionPayload).toContain('"deleteDataFiles":true'));
    expect(await screen.findByText("Removed. File deletion unconfirmed.")).toBeTruthy();
  });

  it("blocks the release only when the admin ticks the box, and names the state they saw", async () => {
    const payloads: string[] = [];
    const failed = { ...ONE_JOB, state: "failed", failureReason: "Par repair failed", releaseBlockable: true };
    routes.push(
      (p) => (p.includes("/api/v1/queue") && !p.includes("actions") ? { status: 200, body: { jobs: [failed] } } : undefined),
      (p, init) => {
        if (!p.endsWith("/actions")) return undefined;
        payloads.push(String(init?.body ?? ""));
        return { status: 200, body: { removed: true, dataFilesDeleted: false, releaseBlocked: payloads.length > 1, note: "Removed from the queue; downloaded files were kept." } };
      },
    );
    render(withProviders(<QueueView adminId={null} />));
    fireEvent.click(await screen.findByTestId("remove-job-1"));
    const box = await screen.findByRole("checkbox", { name: "Block this release" });
    expect((box as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText("Searches skip this download link for Sample Show until you allow it again in its release search. Other releases stay available.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep downloaded files" }));
    await waitFor(() => expect(payloads).toHaveLength(1));
    expect(JSON.parse(payloads[0]!)).toEqual({ action: "remove", deleteDataFiles: false });

    fireEvent.click(await screen.findByTestId("remove-job-1"));
    const reopened = await screen.findByRole("checkbox", { name: "Block this release" });
    expect((reopened as HTMLInputElement).checked).toBe(false);
    fireEvent.click(reopened);
    fireEvent.click(screen.getByRole("button", { name: "Delete downloaded files" }));
    await waitFor(() => expect(payloads).toHaveLength(2));
    expect(JSON.parse(payloads[1]!)).toEqual({ action: "remove", deleteDataFiles: true, blockRelease: true, expectedState: "failed" });
  });

  it("closes a stale removal confirmation and refreshes the queue on a conflict", async () => {
    let calls = 0;
    routes.push(p => {
      if (p.endsWith("/actions")) return { status: 409, body: { error: "This download changed. Nothing was changed." } };
      if (!p.includes("/queue")) return undefined;
      calls++;
      return { status: 200, body: { jobs: [{ ...ONE_JOB, state: "failed", releaseBlockable: true }] } };
    });
    render(withProviders(<QueueView adminId={null} />));
    fireEvent.click(await screen.findByTestId("remove-job-1"));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Block this release" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep downloaded files" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls).toBeGreaterThan(1);
    expect(screen.getByText("This download changed. Nothing was changed.")).toBeTruthy();
  });

  it("does not offer a block when the release cannot be blamed", async () => {
    const ambiguous = { ...ONE_JOB, state: "failed", removeOnly: true, releaseBlockable: false, failureReason: "Saved progress is ambiguous." };
    routes.push(p => p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [ambiguous] } } : undefined);
    render(withProviders(<QueueView adminId={null} />));
    fireEvent.click(await screen.findByTestId("remove-job-1"));
    expect(await screen.findByText("Keep downloaded files")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Block this release" })).toBeNull();
  });

  it("opens release search for the row's managed title and version without a grab", async () => {
    const calls: string[] = [];
    const target = { kind: "movie", id: "movie-sample", versionId: "uhd" } as const;
    routes.push((p, init) => {
      calls.push(`${init?.method ?? "GET"} ${p}`);
      return p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [
        { ...ONE_JOB, state: "failed", search: target },
        { ...ONE_JOB, jobId: "job-manual", state: "failed" },
      ] } } : undefined;
    });
    const onSearch = vi.fn();
    render(withProviders(<QueueView adminId={null} onSearchReleases={onSearch} />));
    fireEvent.click(await screen.findByTestId("search-job-1"));
    expect(onSearch).toHaveBeenCalledWith(target);
    expect(screen.queryByTestId("search-job-manual")).toBeNull();
    // Retry and Remove stay on the row.
    expect(screen.getByTestId("retry-job-1")).toBeTruthy();
    expect(screen.getByTestId("remove-job-1")).toBeTruthy();
    expect(calls.every(call => call.startsWith("GET "))).toBe(true);
  });

  it("labels a running import and hides actions until it ends", async () => {
    const importing = {
      ...ONE_JOB, jobId: "job-import", state: "completed", status: "importing", progressPercent: 100,
      importProgress: { phase: "copying", bytes: 600, totalBytes: 1000, bytesPerSecond: 2048 },
    };
    const awaiting = { ...ONE_JOB, jobId: "job-await", title: "Waiting import", state: "completed", status: "awaiting_import", progressPercent: 100 };
    const failedImport = { ...ONE_JOB, jobId: "job-failed", title: "Failed import", state: "failed", status: "failed", failureReason: "Import failed: timeout" };
    routes.push((p) => (p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [importing, awaiting, failedImport] } } : undefined));
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByTestId("import-progress-job-import")).toBeTruthy());
    expect(screen.getByText("Importing")).toBeTruthy();
    expect(screen.getByText("Copying · 60%")).toBeTruthy();
    expect(screen.getByText("600 B / 1000 B")).toBeTruthy();
    expect(screen.getByText("2.0 KB/s")).toBeTruthy();
    expect(screen.getByText("1 s left")).toBeTruthy();
    for (const action of ["pause", "resume", "retry", "remove"]) expect(screen.queryByTestId(`${action}-job-import`)).toBeNull();
    // Earlier states keep their labels and actions.
    expect(screen.getByText("Awaiting import")).toBeTruthy();
    expect(screen.getByText("100%")).toBeTruthy();
    expect(screen.getByTestId("retry-job-failed")).toBeTruthy();
    expect(screen.getByTestId("remove-job-failed")).toBeTruthy();
  });

  it("says where a download that was added by hand is, and lets a person remove it", async () => {
    const notImported = "Nothing was imported. The files stay in /downloads/holiday.mkv";
    const byHand = { ...ONE_JOB, jobId: "job-hand", title: "Holiday video", state: "completed", status: "completed", progressPercent: 100, failureReason: null, notImported };
    routes.push((p) => (p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [byHand] } } : undefined));
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByText(notImported)).toBeTruthy());
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(screen.getByTestId("remove-job-hand")).toBeTruthy();
    expect(screen.queryByTestId("retry-job-hand")).toBeNull();
  });

  it("shows a truthful empty state", async () => {
    routes.push((p) => (p.includes("/api/v1/queue") ? { status: 200, body: { jobs: [] } } : undefined));
    render(withProviders(<QueueView adminId={null} />));
    await waitFor(() => expect(screen.getByText("The download queue is empty.")).toBeTruthy());
  });
});

// ---- Wanted ledger + recovery ---------------------------------------------------

const WANTED_ITEMS = [
  {
    itemKey: "movie-missing",
    kind: "movie",
    id: "movie-missing",
    title: "Missing Fixture",
    media: { title: "Missing Fixture", kind: "movie", year: 2026, artworkUrl: "/poster" },
    state: "missing",
    failureDetail: null,
    recovery: { action: "search", label: "Search releases" },
  },
  {
    itemKey: "series-recovery:S01E01",
    kind: "series",
    id: "series-recovery",
    episodeKey: "S01E01",
    title: "Failed Fixture S01E01",
    state: "failed",
    failureDetail: "CRC mismatch",
    recovery: { action: "retry", label: "Retry download", jobId: "job-failed" },
  },
  {
    itemKey: "series-recovery:S01E02",
    kind: "series",
    id: "series-recovery",
    episodeKey: "S01E02",
    title: "Paused Fixture S01E02",
    state: "paused",
    failureDetail: null,
    recovery: { action: "resume", label: "Resume download", jobId: "job-paused" },
  },
  {
    itemKey: "series-recovery:S01E03",
    kind: "series",
    id: "series-recovery",
    episodeKey: "S01E03",
    title: "Queued Fixture S01E03",
    state: "queued",
    failureDetail: null,
    recovery: null,
  },
  {
    itemKey: "series-recovery:S01E04",
    kind: "series",
    id: "series-recovery",
    episodeKey: "S01E04",
    title: "Cancelled Fixture S01E04",
    state: "cancelled",
    failureDetail: null,
    recovery: { action: "remove", label: "Remove from queue", jobId: "job-cancelled" },
  },
] as const;

describe("WantedView", () => {
  it("shows unified state, failure detail, and only the prescribed recovery action", async () => {
    const onSearchReleases = vi.fn();
    routes.push((path) =>
      path.startsWith("/api/v1/acquisition/wanted?") ? { status: 200, body: { items: WANTED_ITEMS } } : undefined,
    );

    render(withProviders(<WantedView adminId={null} onSearchReleases={onSearchReleases} />));
    const grid = await screen.findByTestId("wanted-grid");
    expect(within(grid).getByAltText("Missing Fixture poster").getAttribute("src")).toBe("/poster");
    expect(within(grid).getByText("2026 · Movie")).toBeTruthy();
    expect(grid.textContent?.toLowerCase()).toContain("missing");
    expect(grid.textContent?.toLowerCase()).toContain("failed");
    expect(grid.textContent).toContain("CRC mismatch");

    const queuedRow = screen.getByText("Queued Fixture S01E03").closest("tr");
    expect(queuedRow).not.toBeNull();
    expect(within(queuedRow!).queryByRole("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry download" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume download" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove from queue" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Search releases" }));
    expect(onSearchReleases).toHaveBeenCalledWith(expect.objectContaining({
      itemKey: "movie-missing",
      kind: "movie",
      id: "movie-missing",
    }));
  });

  it("routes retry and resume through the existing queue action API", async () => {
    const actions: Array<{ path: string; body: Record<string, unknown> }> = [];
    routes.push(
      (path) => path.startsWith("/api/v1/acquisition/wanted?") ? { status: 200, body: { items: WANTED_ITEMS } } : undefined,
      (path, init) => {
        if (!path.endsWith("/actions")) return undefined;
        actions.push({ path, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return { status: 200, body: { job: ONE_JOB } };
      },
    );

    render(withProviders(<WantedView adminId={null} />));
    fireEvent.click(await screen.findByRole("button", { name: "Retry download" }));
    await waitFor(() => expect(actions).toContainEqual({
      path: "/api/v1/queue/job-failed/actions",
      body: { action: "retry" },
    }));

    fireEvent.click(screen.getByRole("button", { name: "Resume download" }));
    await waitFor(() => expect(actions).toContainEqual({
      path: "/api/v1/queue/job-paused/actions",
      body: { action: "resume" },
    }));
  });
});

// ---- Plugins ---------------------------------------------------------------------

describe("PluginsView", () => {
  it("lists plugins with restart/disable controls", async () => {
    routes.push((p) =>
      p === "/api/v1/plugins"
        ? { status: 200, body: { plugins: [{ manifest: { id: "dev.tantalar.plugin.serving", version: "1.0.0", provides: ["dev.tantalar.capability.serving"] }, state: "healthy", restartCount: 0 }] } }
        : undefined,
    );
    render(withProviders(<PluginsView />));
    fireEvent.click(await screen.findByRole("button", { name: "More actions for Media Serving" }));
    await waitFor(() => expect(screen.getByTestId("restart-dev.tantalar.plugin.serving")).toBeTruthy());
    expect(screen.getByTestId("disable-dev.tantalar.plugin.serving")).toBeTruthy();
    expect(within(screen.getByTestId("plugin-dev.tantalar.plugin.serving")).getByText("Healthy")).toBeTruthy();
    expect(screen.getByText("dev.tantalar.plugin.serving")).toBeTruthy();
    expect(screen.getByText("1.0.0")).toBeTruthy();
  });
});

// ---- Users -------------------------------------------------------------------------

describe("UsersView", () => {
  it("keeps account creation behind an explicit action", async () => {
    routes.push((p) =>
      p.split("?")[0] === "/api/v1/users" ? { status: 200, body: { users: [], total: 0 } } : undefined,
    );
    render(withProviders(<UsersView />));
    await waitFor(() => expect(screen.getByRole("button", { name: "Add person" })).toBeTruthy());
    expect(screen.queryByLabelText(/Username/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    expect(screen.getByLabelText(/Username/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
  });

  it("renders per-user management controls", async () => {
    routes.push((p) =>
      p.split("?")[0] === "/api/v1/users"
        ? { status: 200, body: { users: [{ id: "u1", username: "alice", role: "admin", createdAt: "2026-08-24T00:00:00Z" }] } }
        : undefined,
    );
    render(withProviders(<UsersView />));
    await waitFor(() => expect(screen.getByTestId("user-alice")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Manage profile" }));
    fireEvent.click(screen.getByRole("tab", { name: "Security" }));
    expect(screen.getByRole("button", { name: "Reset password" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out all sessions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deactivate account" })).toBeTruthy();
  });

  it("surfaces last-admin refusal messages verbatim", async () => {
    routes.push(
      (p) => (p.split("?")[0] === "/api/v1/users" ? { status: 200, body: { users: [{ id: "u1", username: "alice", role: "admin", createdAt: "2026-08-24T00:00:00Z" }] } } : undefined),
      (p) => (p.includes("/role") ? { status: 409, body: { error: "cannot remove the last administrator" } } : undefined),
    );
    render(withProviders(<UsersView />));
    fireEvent.click(await screen.findByRole("button", { name: "Manage profile" }));
    fireEvent.click(screen.getByRole("tab", { name: "Access" }));
    fireEvent.change(screen.getByLabelText("Access level"), { target: { value: "viewer" } });
    fireEvent.click(screen.getByRole("button", { name: "Save access level" }));
    await waitFor(() => expect(screen.getByText(/last administrator/).closest("[role=\"alert\"]")?.getAttribute("data-testid")).toBe("inline-notice"));
  });
});

// ---- Audit ---------------------------------------------------------------------------

describe("AuditView", () => {
  it("merges security audit entries and operational events", async () => {
    routes.push(
      (p) => p.includes("/api/v1/system/activity/timeline")
        ? { status: 200, body: { from: "2026-08-23T02:00:00.000Z", to: "2026-08-24T02:00:00.000Z", bucketMs: 900_000, buckets: [] } }
        : undefined,
      (p) => p.includes("/api/v1/system/activity?")
        ? {
            status: 200,
            body: {
              total: 2,
              asOf: "2026-08-24T02:00:00.001Z",
              entries: [
                { id: "event:e1", category: "Media", source: "Event", occurredAt: "2026-08-24T02:00:00Z", actor: "core.library", action: "library.rescan.completed", target: "library:movies", correlationId: "scan-1", detail: { discovered: 1 } },
                { id: "audit:a1", category: "Access", source: "Audit", occurredAt: "2026-08-24T01:00:00Z", actor: "admin", action: "apikey.created", target: "api_key:k1", detail: {} },
              ],
            },
          }
        : undefined,
    );
    render(withProviders(<AuditView />));
    await waitFor(() => expect(screen.getByText("apikey.created")).toBeTruthy());
    expect(screen.getByText("library.rescan.completed")).toBeTruthy();
    expect(screen.getByText("core.library")).toBeTruthy();
    expect(screen.getByText("library:movies")).toBeTruthy();
    expect(screen.getByText("admin")).toBeTruthy();
    expect(screen.getByText("api_key:k1")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Filter operations log" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Log category" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export JSON" })).toHaveProperty("disabled", false);
  });
});

// ---- Shell tabs include the audit tab --------------------------------------------

describe("AdminTabs shell", () => {
  it("exposes the Audit tab alongside operations tabs", async () => {
    routes.push(() => ({ status: 200, body: { jobs: [], plugins: [], users: [], entries: [] } }));
    render(withProviders(<AdminTabs adminId={null} />));
    expect(screen.getByRole("tab", { name: "Audit" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Queue" })).toBeTruthy();
  });
});

describe("API request headers", () => {
  it("does not claim an empty rescan request contains JSON", async () => {
    routes.push((path) =>
      path.endsWith("/api/v1/libraries/lib-1/rescan")
        ? { status: 200, body: { checked: 0, missingRemoved: 0 } }
        : undefined,
    );
    vi.mocked(fetch).mockClear();

    await api.rescanLibrary("lib-1");

    const [, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(new Headers(init?.headers).has("content-type")).toBe(false);
  });
});
