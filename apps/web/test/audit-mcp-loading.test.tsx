import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { activityEntry, mockActivity } from "./activity-api-mock";

const apiMock = vi.hoisted(() => ({ activity: vi.fn(), activityTimeline: vi.fn() }));
vi.mock("../src/api", () => ({ api: apiMock }));

import { AuditView } from "../src/admin/views";

const MCP = "dev.tantalar.event.mcp.call";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() })),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("WebSocket", class { close() {} });
});

beforeEach(() => {
  mockActivity(apiMock, () => []);
});
afterEach(() => cleanup());

function mount(typePrefix?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MantineProvider><QueryClientProvider client={client}><AuditView typePrefix={typePrefix} /></QueryClientProvider></MantineProvider>);
}

const call = activityEntry("mcp-1", `${MCP}.completed`, Date.now() - 1_000, { actor: "dev.tantalar.plugin.mcp", target: "tools/list" });

describe("MCP calls", () => {
  it("reads events only, because the audit log can never add an MCP row", async () => {
    mockActivity(apiMock, () => [call]);
    mount(MCP);

    expect((await screen.findAllByText(`${MCP}.completed`)).length).toBeGreaterThan(0);
    for (const read of [apiMock.activity, apiMock.activityTimeline]) {
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ typePrefix: MCP }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(read.mock.calls.every(([filters]) => !("audit" in filters))).toBe(true);
    }
  });

  it("turns a slow or failed request into an error with Retry", async () => {
    mockActivity(apiMock, () => [call]);
    apiMock.activity.mockRejectedValueOnce(Object.assign(new Error("Tantalar took too long to respond. Please try again."), { status: 408, code: "timeout" }));
    mount(MCP);

    expect(await screen.findByText("Tantalar took too long to respond. Please try again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect((await screen.findAllByText(`${MCP}.completed`)).length).toBeGreaterThan(0);
    expect(apiMock.activity).toHaveBeenCalledTimes(2);
  });

  it("still reads the audit log and all events for the full log", async () => {
    mount();
    expect(await screen.findByText("No records yet.")).toBeTruthy();
    expect(apiMock.activity).toHaveBeenCalledWith(expect.objectContaining({ audit: true }), expect.anything());
    expect(apiMock.activityTimeline).toHaveBeenCalledWith(expect.objectContaining({ audit: true }), expect.anything());
  });
});
