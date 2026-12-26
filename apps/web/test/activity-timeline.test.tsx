import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ActivityEntry } from "@tantalar/contracts";
import { activityEntry, mockActivity } from "./activity-api-mock";

const apiMock = vi.hoisted(() => ({ activity: vi.fn(), activityTimeline: vi.fn() }));
vi.mock("../src/api", () => ({ api: apiMock }));

import { ActivityView, AuditView } from "../src/admin/views";

const DOWNLOAD = "dev.tantalar.event.download.progress";
const SCAN = "dev.tantalar.event.library.scan.completed";
const HOUR = 3_600_000;
let stored: ActivityEntry[] = [];
let sockets: { onopen?: () => void; onclose?: (event: { code: number }) => void }[] = [];

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() })),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("WebSocket", class { constructor() { sockets.push(this as never); } close() {} });
});
beforeEach(() => {
  localStorage.clear();
  sockets = [];
  const now = Date.now();
  // 600 downloads in one bucket: more than the old limit of 500 events.
  stored = [
    ...Array.from({ length: 600 }, (_, n) => activityEntry(`d${n}`, DOWNLOAD, now - 2 * HOUR, { target: `job-${n}` })),
    activityEntry("scan", SCAN, now - 23 * HOUR, { target: "library-1" }),
  ];
  mockActivity(apiMock, () => stored);
});
afterEach(() => cleanup());

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const tree = (view: React.ReactNode, client: QueryClient) => <MantineProvider><QueryClientProvider client={client}>{view}</QueryClientProvider></MantineProvider>;

describe.each([["Audit", () => <AuditView />, "audit-grid"], ["Trace", () => <ActivityView />, "trace-grid"]] as const)("%s timeline", (_, view, grid) => {
  it("shows activity from the full 24 hours beside a dense hour", async () => {
    render(tree(view(), newClient()));
    expect(await screen.findByRole("button", { name: /^Acquisition: 600 events/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Media: 1 event,/ })).toBeTruthy();
    expect(screen.getByText(/to now · 601 events$/)).toBeTruthy();
    await waitFor(() => expect(within(screen.getByTestId(grid)).getByText("1–25 of 601")).toBeTruthy());
  });

  it("lists each event of a dense bar and opens one", async () => {
    render(tree(view(), newClient()));
    fireEvent.click(await screen.findByRole("button", { name: /^Acquisition: 600 events/ }));
    const table = screen.getByTestId(grid);
    await waitFor(() => expect(within(table).getByText("1–25 of 600")).toBeTruthy());
    fireEvent.click(within(table).getByRole("button", { name: "Next" }));
    await waitFor(() => expect(within(table).getByText("26–50 of 600")).toBeTruthy());
    const row = await within(table).findByText("job-30");
    fireEvent.click(row);
    expect(within(await screen.findByTestId("operations-log-inspector")).getByText("job-30")).toBeTruthy();
  });

  it("opens the event of a bar that holds one event", async () => {
    render(tree(view(), newClient()));
    fireEvent.click(await screen.findByRole("button", { name: /^Media: 1 event,/ }));
    expect(within(await screen.findByTestId("operations-log-inspector")).getByText("library-1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("operations-log-inspector")).toBeNull();
  });

  it("zooms into the selected period and back out", async () => {
    render(tree(view(), newClient()));
    fireEvent.click(await screen.findByRole("button", { name: /^Acquisition: 600 events/ }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    await waitFor(() => expect(apiMock.activityTimeline).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: expect.any(String), to: expect.any(String), buckets: 96 }), expect.anything()));
    const period = apiMock.activityTimeline.mock.lastCall![0] as { from: string; to: string };
    expect(Date.parse(period.to) - Date.parse(period.from)).toBe(900_000);
    // The table shows the zoomed period, not the full log.
    await waitFor(() => expect(within(screen.getByTestId(grid)).getByText("1–25 of 600")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(await screen.findByRole("button", { name: /^Media: 1 event,/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Zoom out" })).toBeNull();
  });

  it("counts again when it reopens and when the feed connects", async () => {
    const client = newClient();
    const first = render(tree(view(), client));
    await screen.findByRole("button", { name: /^Acquisition: 600 events/ });
    first.unmount();
    stored = [...stored, activityEntry("missed", "dev.tantalar.event.playback.started", Date.now() - 1_000)];
    render(tree(view(), client));
    expect(await screen.findByRole("button", { name: /^Playback: 1 event,/ })).toBeTruthy();
    stored = [...stored, activityEntry("gap", "dev.tantalar.event.plugin.started", Date.now() - 500)];
    act(() => sockets.at(-1)!.onopen!());
    expect(await screen.findByRole("button", { name: /^Plugins: 1 event,/ })).toBeTruthy();
  });
});

describe("activity table pages", () => {
  const ready = async (label: string) => {
    const table = screen.getByTestId("audit-grid");
    await waitFor(() => {
      expect(within(table).getByText(label)).toBeTruthy();
      expect(table.getAttribute("aria-busy")).toBeNull();
    });
    return table;
  };

  it("keeps the rows and the page label together when the window changes", async () => {
    render(tree(<AuditView />, newClient()));
    fireEvent.click((await screen.findByText("1–25 of 601")) && screen.getByRole("button", { name: "Next" }));
    await within(await ready("26–50 of 601")).findByText("job-30");
    fireEvent.change(screen.getByRole("combobox", { name: "Activity window" }), { target: { value: "360" } });
    await new Promise(resolve => setTimeout(resolve, 400));
    // The table lists the full log, so another window does not change its page.
    expect(within(await ready("26–50 of 601")).getByText("job-30")).toBeTruthy();
  });

  it("asks for page one only when a bar changes the list", async () => {
    render(tree(<AuditView />, newClient()));
    await screen.findByText("1–25 of 601");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await within(await ready("26–50 of 601")).findByText("job-30");
    apiMock.activity.mockClear();
    fireEvent.click(screen.getByRole("button", { name: /^Acquisition: 600 events/ }));
    await within(await ready("1–25 of 600")).findByText("job-3");
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(apiMock.activity.mock.calls.map(([filters]) => filters.page)).toEqual([1]);
    // Zooming in on the same bar changes the category, and the label still matches the rows.
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await within(await ready("26–50 of 600")).findByText("job-30");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    await within(await ready("1–25 of 600")).findByText("job-3");
  });
});

describe("activity timeline drag", () => {
  it("selects the dragged period without opening the bar under the pointer", async () => {
    render(tree(<AuditView />, newClient()));
    const bar = await screen.findByRole("button", { name: /^Acquisition: 600 events/ });
    const chart = bar.closest(".tantalar-activity-map__chart")!;
    chart.querySelector(".tantalar-activity-map__plot")!.getBoundingClientRect = () => ({ left: 100, width: 1_000 }) as DOMRect;
    const pointer = (type: string, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX, button: 0 });
      Object.defineProperty(event, "pointerId", { value: 1 });
      fireEvent(bar, event);
    };
    pointer("pointerdown", 200); pointer("pointermove", 1_100); pointer("pointerup", 1_100);
    fireEvent.click(bar);
    expect(bar.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeTruthy();
    // The scan of 23 hours ago is before the dragged period.
    await waitFor(() => expect(within(screen.getByTestId("audit-grid")).getByText("1–25 of 600")).toBeTruthy());
    // Zooming in keeps the listed period, so the table keeps its page and its rows.
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("job-30");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(screen.getByText("26–50 of 600")).toBeTruthy();
    expect(screen.getByText("job-30")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    await waitFor(() => expect(within(screen.getByTestId("audit-grid")).getByText("1–25 of 601")).toBeTruthy());
  });
});

describe("activity export", () => {
  it("exports every matching entry, not only the visible page", async () => {
    let blob: Blob | undefined;
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: (value: Blob) => { blob = value; return "blob:x"; } });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(tree(<AuditView />, newClient()));
    await screen.findByText("1–25 of 601");
    fireEvent.click(screen.getByRole("button", { name: "Export JSON" }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const text = await new Promise<string>(resolve => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(blob!); });
    expect(JSON.parse(text)).toHaveLength(601);
    click.mockRestore();
  });
});
