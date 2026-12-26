import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiMock = vi.hoisted(() => ({
  overviewUpcomingJobs: vi.fn().mockResolvedValue({ jobs: [], available: true }),
  overviewRecentActivity: vi.fn().mockResolvedValue({ downloads: [], runs: [] }),
  diagnostics: vi.fn(), jobs: vi.fn(), activeDownloads: vi.fn().mockResolvedValue({ jobs: [], total: 0 }), jobRuns: vi.fn().mockResolvedValue({ runs: [] }), storageCheck: vi.fn(), uiPreferences: vi.fn(), saveUiPreferences: vi.fn() }));
vi.mock("../src/api", () => ({ api: apiMock }));

import { OverviewDashboard, SystemHealthDashboard } from "../src/shell/HealthViews";
import { CollectionUserContext } from "../src/admin/DenseGrid";
import { diagnosticsFixture } from "./diagnostics-fixture";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false, media: "", onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })),
  });
});

const at = (minute: number) => new Date(Date.UTC(2026, 11, 15, 20, minute)).toISOString();
const importFailed = (id: string, minute: number) => ({ id, type: "dev.tantalar.event.import.failed", occurredAt: at(minute), subject: "movie-the-odyssey-2026", message: "Check Downloads for the current status and any retry options." });

const odyssey = [importFailed("e4", 4), importFailed("e3", 3), importFailed("e2", 2), importFailed("e1", 1)];
const base = {
  ...diagnosticsFixture,
  transcoder: { ffmpegAvailable: false },
  recentIncidents: odyssey,
  recentIncidentTotal: odyssey.length,
};

function mount(node: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <CollectionUserContext.Provider value="admin-1">{node}</CollectionUserContext.Provider>
      </QueryClientProvider>
    </MantineProvider>,
  );
}

/** A preferences store that merges like the server. */
function preferenceStore(initial: Record<string, unknown> = {}) {
  let saved = initial;
  apiMock.uiPreferences.mockImplementation(async () => ({ preferences: saved }));
  apiMock.saveUiPreferences.mockImplementation(async (_user: string, patch: Record<string, unknown>) => {
    const current = (saved.incidentDismissals ?? { through: null, ids: [] }) as { through: string | null; ids: string[] };
    const incoming = patch.incidentDismissals as { through: string | null; ids: string[] };
    const through = [current.through, incoming.through].filter(Boolean).sort().at(-1) ?? null;
    saved = { ...saved, incidentDismissals: { through, ids: [...new Set([...current.ids, ...incoming.ids])] } };
    return { saved: true, preferences: saved };
  });
  return { get: () => saved };
}

beforeEach(() => {
  apiMock.diagnostics.mockReset().mockResolvedValue(base);
  apiMock.jobs.mockReset().mockResolvedValue({ items: [], total: 0 });
  apiMock.storageCheck.mockReset();
  apiMock.uiPreferences.mockReset();
  apiMock.saveUiPreferences.mockReset();
});
afterEach(() => cleanup());

describe("incident dismissal", () => {
  it("dismisses one incident, then the rest from Overview, and keeps unrelated warnings", async () => {
    const store = preferenceStore();
    mount(<OverviewDashboard onNavigate={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Review incidents" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Recent incidents" }));
    expect(dialog.getAllByRole("listitem")).toHaveLength(4);
    fireEvent.click(dialog.getAllByRole("button", { name: /^Dismiss Import failed/ })[0]!);

    // The stale diagnostics response still lists e4; the view hides it.
    await waitFor(() => expect(dialog.getAllByRole("listitem")).toHaveLength(3));
    expect(apiMock.saveUiPreferences).toHaveBeenCalledWith("admin-1", { incidentDismissals: { through: null, ids: ["e4"] } });
    fireEvent.click(screen.getByRole("button", { name: "Close incidents" }));
    expect(await screen.findByText(/3 incidents in the past 7 days/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss all 3 recent incidents" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Review incidents" })).toBeNull());
    expect(apiMock.saveUiPreferences).toHaveBeenLastCalledWith("admin-1", { incidentDismissals: { through: at(3), ids: ["e3", "e2", "e1"] } });
    expect(store.get()).toEqual({ incidentDismissals: { through: at(3), ids: ["e4", "e3", "e2", "e1"] } });
    // Unrelated warnings stay.
    expect(within(screen.getByTestId("overview-attention")).getByRole("button", { name: "Open Playback" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Recent incidents dismissed.");
  });

  it("keeps saved dismissals after a reload and shows a new failure for the same movie", async () => {
    preferenceStore({ incidentDismissals: { through: at(4), ids: [] } });
    apiMock.diagnostics.mockResolvedValue({ ...base, recentIncidents: [importFailed("e5", 9), ...odyssey], recentIncidentTotal: 5 });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);

    const table = await screen.findByRole("table", { name: "Recent incidents" });
    await waitFor(() => expect(within(table).getAllByRole("button", { name: /^Dismiss / })).toHaveLength(1));
    expect(within(table).getByText("The Odyssey (2026)")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Dismiss Import failed/ })).toBeTruthy();
    expect(screen.getByText("Incidents from the past seven days that you have not dismissed.")).toBeTruthy();
  });

  it("counts incidents past the five listed, fills the list after a dismissal and dismisses all of them", async () => {
    preferenceStore();
    const all = [9, 8, 7, 6, 5, 4, 3, 2].map((minute) => importFailed(`e${minute}`, minute));
    let hidden = new Set<string>();
    let through: string | null = null;
    // The server applies saved dismissals before it lists five.
    apiMock.diagnostics.mockImplementation(async () => {
      const open = all.filter((incident) => !hidden.has(incident.id) && (through === null || incident.occurredAt > through));
      return { ...base, recentIncidents: open.slice(0, 5), recentIncidentTotal: open.length };
    });
    apiMock.saveUiPreferences.mockImplementation(async (_user: string, patch: { incidentDismissals: { through: string | null; ids: string[] } }) => {
      hidden = new Set([...hidden, ...patch.incidentDismissals.ids]);
      through = patch.incidentDismissals.through ?? through;
      return { saved: true };
    });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);

    expect(await screen.findByText("The newest 5 of 8 incidents from the past seven days.")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Recent incidents" });
    const first = within(table).getAllByRole("button", { name: /^Dismiss Import failed/ })[0]!;
    first.focus();
    fireEvent.click(first);
    expect(await screen.findByText("The newest 5 of 7 incidents from the past seven days.")).toBeTruthy();
    // The next dismiss control takes focus.
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Dismiss Import failed/));

    fireEvent.click(screen.getByRole("button", { name: "Dismiss all 7 recent incidents" }));
    expect(await screen.findByText("No incidents need review.")).toBeTruthy();
    expect(apiMock.saveUiPreferences).toHaveBeenLastCalledWith("admin-1", { incidentDismissals: { through: at(8), ids: ["e8", "e7", "e6", "e5", "e4"] } });
    expect(screen.queryByRole("button", { name: "Review recent incidents" })).toBeNull();
  });

  it("shows the incident again when the dismissal cannot be saved", async () => {
    apiMock.uiPreferences.mockResolvedValue({ preferences: {} });
    apiMock.saveUiPreferences.mockRejectedValue(new Error("Server unavailable"));
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);

    const table = await screen.findByRole("table", { name: "Recent incidents" });
    await act(async () => { fireEvent.click(within(table).getAllByRole("button", { name: /^Dismiss Import failed/ })[0]!); });
    expect((await screen.findByRole("alert")).textContent).toBe("The dismissal was not saved. Try again.");
    expect(within(table).getAllByRole("button", { name: /^Dismiss Import failed/ })).toHaveLength(4);
  });

  it("keeps a dismissal when an older preferences read finishes after it", async () => {
    let finishRead: (value: { preferences: Record<string, unknown> }) => void = () => undefined;
    apiMock.uiPreferences.mockImplementation(() => new Promise((resolve) => { finishRead = resolve; }));
    apiMock.saveUiPreferences.mockResolvedValue({ saved: true, preferences: { incidentDismissals: { through: null, ids: ["e4"] } } });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);

    const table = await screen.findByRole("table", { name: "Recent incidents" });
    await act(async () => { fireEvent.click(within(table).getAllByRole("button", { name: /^Dismiss Import failed/ })[0]!); });
    await act(async () => { finishRead({ preferences: {} }); });
    expect(within(table).getAllByRole("button", { name: /^Dismiss Import failed/ })).toHaveLength(3);
  });

  it("shows only the incident whose save failed when two saves overlap", async () => {
    apiMock.uiPreferences.mockResolvedValue({ preferences: {} });
    let failFirst: (error: Error) => void = () => undefined;
    apiMock.saveUiPreferences
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject; }))
      .mockResolvedValueOnce({ saved: true, preferences: { incidentDismissals: { through: null, ids: ["e3"] } } });
    mount(<SystemHealthDashboard onNavigate={vi.fn()} />);

    const table = await screen.findByRole("table", { name: "Recent incidents" });
    const dismissButtons = () => within(table).queryAllByRole("button", { name: /^Dismiss Import failed/ });
    await waitFor(() => expect(apiMock.uiPreferences).toHaveBeenCalled());
    await act(async () => { fireEvent.click(dismissButtons()[0]!); });
    await act(async () => { fireEvent.click(dismissButtons()[0]!); });
    expect(dismissButtons()).toHaveLength(2);
    await act(async () => { failFirst(new Error("Server unavailable")); });
    // e4 failed and returns. e3 was saved and stays hidden.
    await waitFor(() => expect(dismissButtons()).toHaveLength(3));
    expect(within(table).getAllByRole("cell").some((cell) => cell.textContent?.includes(new Date(at(3)).toLocaleString()))).toBe(false);
    expect(screen.getByRole("alert").textContent).toBe("The dismissal was not saved. Try again.");
  });

  it("offers no dismissal without a signed-in user", async () => {
    render(<MantineProvider><QueryClientProvider client={new QueryClient()}><OverviewDashboard onNavigate={vi.fn()} /></QueryClientProvider></MantineProvider>);
    expect(await screen.findByRole("button", { name: "Review incidents" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Dismiss/ })).toBeNull();
    expect(apiMock.uiPreferences).not.toHaveBeenCalled();
  });
});
