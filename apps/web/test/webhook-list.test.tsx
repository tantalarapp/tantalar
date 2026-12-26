/** The webhook list in Integrations. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { IntegrationsSection } from "../src/pages/SettingsPage";

const hook = (id: string, set: boolean) => ({
  id, url: `https://${id}.example.test/hook`, eventTypes: ["dev.tantalar.event."], secretEnvVarConfigured: true, secretEnvVarNameSetInEnv: set,
  active: true, createdAt: "2026-12-25T00:00:00.000Z", lastStatus: null, lastDeliveryAt: null, lastDetail: null,
});

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() })) });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const body = path === "/api/v1/webhooks" ? { webhooks: [hook("ready", true), hook("unset", false)] } : path === "/api/v1/api-keys" ? { keys: [] } : null;
    return new Response(JSON.stringify(body ?? { error: "no route" }), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); });
afterAll(() => { vi.unstubAllGlobals(); });

const list = async () => {
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><IntegrationsSection isAdmin /></QueryClientProvider></MantineProvider>);
  await screen.findByText("https://ready.example.test/hook");
  const block = within(screen.getByTestId("webhooks-block"));
  return (id: string) => block.getByText(`https://${id}.example.test/hook`).parentElement!.textContent!;
};

describe("webhook list", () => {
  it("says that the signing variable is missing when the server does not have it", async () => {
    const row = await list();
    expect(row("ready")).toContain("signing env var configured");
    expect(row("unset")).toContain("signing env var missing");
  });

  it("shows the ID that the flow step Send webhook asks for", async () => {
    const row = await list();
    expect(row("ready")).toContain("ID ready");
  });
});
