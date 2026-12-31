import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { NotificationProvider } from "../src/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { ControlPage, isControlArea, isControlChild } from "../src/shell/ControlSurface";

const STATUS = {
  mounted: true,
  state: "healthy",
  healthy: true,
  version: "1.0.0",
  capabilities: ["dev.tantalar.capability.mcp.status"],
  auditedCalls: 12,
  defaultPolicy: "loopback bind, read-only tools, per-call immutable audit",
  activeTransport: "Streamable HTTP",
  endpoint: "http://127.0.0.1:8642/",
  mutatingToolsEnabled: false,
  limits: { timeoutMs: 30_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 120 },
  tools: [{
    name: "dev.tantalar.tool.health",
    purpose: "Read module health.",
    mutates: false,
    enabled: true,
    requiredScopes: [],
  }],
  configuration: {
    http: { enabled: true, bind: "127.0.0.1", port: 8642, tlsViaProxy: false },
    mutatingToolsEnabled: false,
    limits: { timeoutMs: 30_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 120 },
  },
  configError: null,
  recovery: null,
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function renderControl(onNavigate = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MantineProvider><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
      <QueryClientProvider client={client}>
        <ControlPage area="integrations" child="mcp" adminId="admin-1" onNavigate={onNavigate} />
      </QueryClientProvider>
    </NotificationProvider></MantineProvider>,
  );
  return onNavigate;
}

beforeAll(() => {
  window.matchMedia = window.matchMedia ?? ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => cleanup());

describe("Control MCP setup", () => {
  it("uses the URL-backed MCP child and completes the safe HTTP setup flow", async () => {
    let savedConfiguration: Record<string, unknown> | null = null;
    let rejectConfiguration = false;
    let createdKey: { name: string; scopes: string[]; expiresAt: string | null } | null = null;
    let testedKey: string | null = null;
    const keys: unknown[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/v1/mcp/status") return response(STATUS);
      if (path === "/api/v1/api-keys" && (!init?.method || init.method === "GET")) return response({ keys });
      if (path === "/api/v1/api-keys" && init?.method === "POST") {
        createdKey = JSON.parse(String(init.body));
        const key = {
          id: "key-1",
          name: createdKey!.name,
          scopes: createdKey!.scopes,
          createdAt: "2026-08-30T00:00:00.000Z",
          revokedAt: null,
          expiresAt: createdKey!.expiresAt,
        };
        keys.push(key);
        return response({ key, secret: "tantalar_once_only" });
      }
      if (path === "/api/v1/mcp/config" && init?.method === "PUT") {
        if (rejectConfiguration) {
          return response({
            error: "MCP could not start with the new configuration.",
            code: "port_conflict",
            rolledBack: true,
          }, 409);
        }
        savedConfiguration = JSON.parse(String(init.body));
        return response({ saved: true, status: { ...STATUS, configuration: savedConfiguration } });
      }
      if (path === "/api/v1/mcp/test" && init?.method === "POST") {
        testedKey = (JSON.parse(String(init.body)) as { apiKey: string }).apiKey;
        return response({
          ok: true,
          code: null,
          checks: [
            { name: "initialize", ok: true },
            { name: "ping", ok: true },
            { name: "tools/list", ok: true },
          ],
          tools: [],
        });
      }
      return response({ error: `No test route for ${path}` }, 404);
    }));

    expect(isControlArea("integrations")).toBe(true);
    expect(isControlChild("integrations", "mcp")).toBe(true);
    const onNavigate = renderControl();

    expect(await screen.findByRole("heading", { name: "MCP setup" })).toBeTruthy();
    expect(screen.getByText("dev.tantalar.tool.health")).toBeTruthy();
    expect(screen.getByText("http://127.0.0.1:8642/")).toBeTruthy();
    expect(screen.queryByText(/stdio/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Show server settings" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(/Loopback addresses work only/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show server settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Show advanced settings" }));
    expect(screen.getByRole("button", { name: "Hide server settings" }).getAttribute("aria-expanded")).toBe("true");

    fireEvent.change(screen.getByLabelText("Bind address"), { target: { value: "127.0.0.1" } });
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "8650" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply configuration" }));
    await waitFor(() => expect(savedConfiguration).not.toBeNull());
    expect((savedConfiguration as { http: { port: number } }).http.port).toBe(8650);
    expect(JSON.stringify(savedConfiguration)).not.toContain("stdio");

    fireEvent.click(screen.getByRole("button", { name: "Create read-only key" }));
    await waitFor(() => expect(createdKey).not.toBeNull());
    expect(await screen.findByTestId("apikey-secret-once")).toBeTruthy();
    expect(createdKey?.scopes).toEqual(["events.read", "operations.read", "config.read"]);
    await waitFor(() => expect(testedKey).toBe("tantalar_once_only"));

    const clientConfig = screen.getByRole("textbox", { name: "Generic MCP client configuration" }) as HTMLTextAreaElement;
    expect(clientConfig.value).toContain("<TANTALAR_API_KEY>");
    expect(clientConfig.value).not.toContain("tantalar_once_only");

    fireEvent.click(screen.getByRole("button", { name: "Copy configuration with key" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("tantalar_once_only")));

    fireEvent.click(screen.getByRole("button", { name: "Run protocol test" }));
    expect(await screen.findByText("Protocol test passed")).toBeTruthy();
    expect(testedKey).toBe("tantalar_once_only");
    expect(screen.getByText("tools/list: Passed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear key" }));
    expect((screen.getByRole("button", { name: "Copy configuration with key" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId("apikey-secret-once")).toBeNull();
    expect(screen.queryByText("Protocol test passed")).toBeNull();

    rejectConfiguration = true;
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "8651" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply configuration" }));
    const recovery = await screen.findByText(/The last working configuration is active/);
    expect(recovery.textContent).toContain("The last working configuration is active.");
    expect(recovery.textContent).toContain("Choose an unused port");

    fireEvent.click(screen.getByRole("button", { name: "Open MCP Audit" }));
    expect(onNavigate).toHaveBeenCalledWith("audit", "mcp");
  });

  it("keeps a new key available when automatic verification fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/v1/mcp/status") return response(STATUS);
      if (path === "/api/v1/api-keys" && init?.method === "POST") return response({ key: {}, secret: "tantalar_recoverable" });
      if (path === "/api/v1/api-keys") return response({ keys: [] });
      if (path === "/api/v1/mcp/test") return response({ ok: false, code: "transport", checks: [], tools: [] });
      return response({}, 404);
    }));
    renderControl();
    fireEvent.click(await screen.findByRole("button", { name: "Create read-only key" }));
    expect(await screen.findByText("Protocol test failed")).toBeTruthy();
    expect(screen.getByText(/Check the endpoint and reverse proxy/)).toBeTruthy();
    expect(screen.getByTestId("apikey-secret-once")).toBeTruthy();
    expect((screen.getByLabelText("Client API key") as HTMLInputElement).value).toBe("tantalar_recoverable");
  });

  it("does not offer a working connection when the endpoint is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => response(String(input) === "/api/v1/mcp/status"
      ? { ...STATUS, healthy: false, endpoint: null }
      : { keys: [] })));
    renderControl();
    const create = await screen.findByRole("button", { name: "Create read-only key" });
    expect((create as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Copy client configuration" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Generic MCP client configuration") as HTMLTextAreaElement).value).toContain("<MCP_ENDPOINT>");
    expect(screen.getByText(/Open Server settings to enable MCP/)).toBeTruthy();
  });

  it.each([false, true])("shows the switch for write tools of a server without such tools only while it is on (%s)", async (saved) => {
    const configuration = { ...STATUS.configuration, mutatingToolsEnabled: saved };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => response(String(input).startsWith("/api/v1/mcp/") ? { ...STATUS, mutatingToolsEnabled: saved, configuration } : { keys: [] }));
    vi.stubGlobal("fetch", fetchMock);
    renderControl();
    expect(await screen.findByText(/Read-only access/)).toBeTruthy();
    expect(screen.queryByText("Mutation gate")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /server settings/i }));
    fireEvent.click(await screen.findByRole("button", { name: /advanced settings/i }));
    const gate = screen.queryByLabelText("Enable the global mutation gate");
    expect(Boolean(gate)).toBe(saved);
    if (gate) fireEvent.click(gate);
    fireEvent.click(screen.getByRole("button", { name: "Apply configuration" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body ?? "").includes('"mutatingToolsEnabled":false'))).toBe(true));
  });

  it("accepts text and switches in the server settings, one change after the other", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => response(String(input) === "/api/v1/mcp/status" ? STATUS : { keys: [] })));
    renderControl();
    fireEvent.click(await screen.findByRole("button", { name: /server settings/i }));
    fireEvent.click(await screen.findByRole("button", { name: /advanced settings/i }));
    for (const [label, texts] of [["Client endpoint", ["h", "ht", "http"]], ["Bind address", ["0", "0.", "0.0"]]] as const) {
      const field = screen.getByLabelText(label) as HTMLInputElement;
      for (const value of texts) fireEvent.change(field, { target: { value } });
      expect(field.value).toBe(texts.at(-1));
    }
    for (const label of ["Enable Streamable HTTP", "Traffic uses a trusted reverse proxy with TLS"]) {
      const field = screen.getByLabelText(label) as HTMLInputElement;
      const before = field.checked;
      fireEvent.click(field);
      expect(field.checked).toBe(!before);
    }
  });

  it("offers write scopes when the server has mutating tools and warns when the mutation gate is off", async () => {
    let createdKey: { name: string; scopes: string[] } | null = null;
    const withWriteTools = {
      ...STATUS,
      tools: [
        ...STATUS.tools,
        {
          name: "dev.tantalar.mcp.library.scan",
          purpose: "Start a library scan.",
          mutates: true,
          enabled: false,
          requiredScopes: ["library.write"],
        },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/v1/mcp/status") return response(withWriteTools);
      if (path === "/api/v1/api-keys" && init?.method === "POST") {
        createdKey = JSON.parse(String(init.body));
        return response({ key: { id: "key-w1", name: createdKey!.name, scopes: createdKey!.scopes, createdAt: "2026-12-29T00:00:00.000Z", revokedAt: null, expiresAt: null }, secret: "tantalar_write_once" });
      }
      if (path === "/api/v1/api-keys") return response({ keys: [] });
      if (path === "/api/v1/mcp/test") return response({ ok: true, code: null, checks: [{ name: "initialize", ok: true }, { name: "ping", ok: true }, { name: "tools/list", ok: true }], tools: [] });
      return response({}, 404);
    }));

    renderControl();
    fireEvent.click(await screen.findByRole("button", { name: "Show connection permissions" }));
    fireEvent.click(screen.getByLabelText("library.read"));
    fireEvent.click(screen.getByLabelText("library.write"));
    expect(screen.getByText(/MCP write tools stay disabled until you enable the global mutation gate/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Create key with write scopes" }));
    await waitFor(() => expect(createdKey).not.toBeNull());
    expect(createdKey!.scopes).toEqual(expect.arrayContaining(["events.read", "library.read", "library.write"]));
  });

  it("shows Server disabled or Module disabled instead of Server needs attention when intentionally turned off", async () => {
    const httpOff = {
      ...STATUS,
      healthy: false,
      endpoint: null,
      activeTransport: null,
      configuration: { ...STATUS.configuration, http: { ...STATUS.configuration.http, enabled: false } },
      recovery: { code: "port", action: "Check that the MCP port is free." },
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      response(String(input) === "/api/v1/mcp/status" ? httpOff : { keys: [] })));
    renderControl();
    expect(await screen.findByText(/Server disabled · Read-only access/)).toBeTruthy();
    expect(screen.queryByText(/Server needs attention/)).toBeNull();
    expect(screen.queryByText(/Recovery required/)).toBeNull();
    expect(screen.getByLabelText("Expires (optional)")).toBeTruthy();

    cleanup();
    const moduleOff = {
      ...STATUS,
      mounted: false,
      state: "disabled",
      healthy: false,
      endpoint: null,
      recovery: { code: "port", action: "Check that the MCP port is free." },
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      response(String(input) === "/api/v1/mcp/status" ? moduleOff : { keys: [] })));
    renderControl();
    expect(await screen.findByText(/Module disabled · Read-only access/)).toBeTruthy();
    expect(screen.queryByText(/Server needs attention/)).toBeNull();
    expect(screen.queryByText(/Recovery required/)).toBeNull();
  });
});
