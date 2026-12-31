import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { activityEntry, mockActivity } from "./activity-api-mock";

const apiMock = vi.hoisted(() => ({ activity: vi.fn(), activityTimeline: vi.fn() }));
vi.mock("../src/api", () => ({ api: apiMock }));

import { ActivityView, AuditView } from "../src/admin/views";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

beforeEach(() => {
  mockActivity(apiMock, () => [activityEntry("event-1", "dev.tantalar.event.download.completed", Date.parse("2026-08-24T10:00:00.000Z"), {
    actor: "dev.tantalar.plugin.usenet-native", target: "job-1", correlationId: "trace-1", causationId: "cause-1", detail: { bytes: 42 },
  })]);
});

afterEach(() => cleanup());

function mount(view: React.ReactNode = <AuditView />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider>
      <QueryClientProvider client={client}>{view}</QueryClientProvider>
    </MantineProvider>,
  );
}

describe("operations log selected-record inspector", () => {
  it("keeps the activity map, log, and stored record inspector in one workspace", async () => {
    mount();
    expect(await screen.findByTestId("audit-activity-map")).toBeTruthy();
    const row = await screen.findByRole("row", { name: /Inspect dev\.tantalar\.event\.download\.completed/i });
    fireEvent.click(row);
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Audit inspector panel" })).toBeTruthy();
    const inspector = screen.getByRole("region", { name: "Selected audit record" });
    expect(within(inspector).getByRole("tab", { name: "Summary" })).toBeTruthy();
    expect(within(inspector).getByText("dev.tantalar.plugin.usenet-native")).toBeTruthy();
    expect(within(inspector).getByText("job-1")).toBeTruthy();

    fireEvent.click(within(inspector).getByRole("tab", { name: "Raw" }));
    expect(within(inspector).getByText(/"bytes": 42/)).toBeTruthy();

    fireEvent.click(within(inspector).getByRole("tab", { name: "Links" }));
    expect(within(inspector).getByText(/trace-1/)).toBeTruthy();
    expect(within(inspector).getByText(/cause-1/)).toBeTruthy();
    expect(within(inspector).queryByRole("tab", { name: "Input" })).toBeNull();
    expect(within(inspector).queryByRole("tab", { name: "Output" })).toBeNull();
    expect(within(inspector).queryByRole("tab", { name: "Timing" })).toBeNull();
  });

  it.each([
    ["Audit log", <AuditView />, "Audit inspector panel"],
    ["Trace", <ActivityView />, "Trace inspector panel"],
    ["MCP calls", <AuditView typePrefix="dev.tantalar.event" />, "Audit inspector panel"],
  ] as const)("shows the details column of %s only while a record is open", async (_, view, panel) => {
    mount(view);
    const row = await screen.findByRole("row", { name: /^Inspect / });
    expect(screen.queryByRole("complementary", { name: panel })).toBeNull();
    fireEvent.click(row);
    fireEvent.click(within(screen.getByRole("complementary", { name: panel })).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("complementary", { name: panel })).toBeNull();
  });
});
