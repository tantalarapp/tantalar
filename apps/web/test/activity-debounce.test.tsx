import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { activityEntry, mockActivity } from "./activity-api-mock";

const apiMock = vi.hoisted(() => ({ activity: vi.fn(), activityTimeline: vi.fn() }));
vi.mock("../src/api", () => ({ api: apiMock }));

import { ActivityView } from "../src/admin/views";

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
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", undefined);
  mockActivity(apiMock, () => []);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <ActivityView />
      </QueryClientProvider>
    </MantineProvider>,
  );
}

describe("Trace filtering", () => {
  it("debounces rapid typing and passes the query AbortSignal", async () => {
    mount();
    await act(async () => { await Promise.resolve(); });
    expect(apiMock.activity).toHaveBeenCalledTimes(1);

    const input = screen.getByLabelText("Filter by event type prefix");
    for (const value of ["d", "de", "dev", "dev.", "dev.tantalar.event"]) {
      fireEvent.change(input, { target: { value } });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(apiMock.activity).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(apiMock.activity).toHaveBeenCalledTimes(2);
    expect(apiMock.activityTimeline).toHaveBeenCalledTimes(2);
    for (const read of [apiMock.activity, apiMock.activityTimeline]) {
      expect(read).toHaveBeenLastCalledWith(
        expect.objectContaining({ typePrefix: "dev.tantalar.event" }),
        { signal: expect.any(AbortSignal) },
      );
    }
  });

  it("presents stored events as a trace workspace", async () => {
    vi.useRealTimers();
    mockActivity(apiMock, () => [activityEntry("event-1", "dev.tantalar.event.library.scan.completed", Date.now() - 1_000, {
      actor: "dev.tantalar.plugin.library", target: "library-1", correlationId: "operation-1", detail: { discovered: 2 },
    })]);

    mount();

    expect(await screen.findByText("Timeline")).toBeTruthy();
    expect(await screen.findByRole("button", { name: /^Media: 1 event,/ })).toBeTruthy();
    expect(screen.queryByText("No activity in this period")).toBeNull();
    const eventRow = await screen.findByRole("row", { name: /Inspect dev\.tantalar\.event\.library\.scan\.completed/i });
    fireEvent.click(eventRow);
    expect(await screen.findByRole("region", { name: "Selected audit record" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Raw" })).toBeTruthy();
    expect(await screen.findByRole("tab", { name: "Trace" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Trace" }));
    expect(screen.getByText("1 related operations under this correlation.")).toBeTruthy();
  });
});
