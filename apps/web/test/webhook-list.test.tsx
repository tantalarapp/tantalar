/** API and webhooks in Integrations: what exists comes first, forms open on request. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { API_KEY_SCOPES } from "@tantalar/contracts";
import { IntegrationsSection } from "../src/pages/IntegrationsOverview";

const hook = (id: string, set: boolean, more: object = {}) => ({
  id, url: `https://${id}.example.test/hook`, eventTypes: ["dev.tantalar.event."], secretEnvVarConfigured: true, secretEnvVarNameSetInEnv: set,
  active: true, createdAt: "2026-12-25T00:00:00.000Z", lastStatus: null, lastDeliveryAt: null, lastDetail: null, ...more,
});
const key = (name: string, scopes: readonly string[], more: object = {}) => ({
  id: `id-${name}`, name, scopes, createdAt: "2026-12-01T00:00:00.000Z", revokedAt: null, expiresAt: null, ...more,
});
const MCP = {
  mounted: true, state: "healthy", healthy: true, version: "0.1.0", capabilities: [], auditedCalls: 7, defaultPolicy: "loopback bind",
  activeTransport: "http", endpoint: "http://127.0.0.1:8642/mcp", mutatingToolsEnabled: false, tools: [],
};

let keys: object[];
let webhooks: object[];
let mcp: object | null;
let failure: { method: string; path: string; status: number; error: string } | null;
let sent: Array<{ method: string; path: string; body: unknown }>;

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() })) });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const method = init?.method ?? "GET";
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (method !== "GET") sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (failure && failure.method === method && failure.path === path) return reply({ error: failure.error }, failure.status);
    if (path === "/api/v1/api-keys" && method === "POST") return reply({ key: key("new", []), secret: "tantalar_example" });
    if (path.endsWith("/test")) return reply({ ok: true, status: 204 });
    if (method === "POST") return reply({ webhook: hook("new", true) });
    if (method === "DELETE") return reply({ revoked: true, deleted: true });
    if (path === "/api/v1/webhooks") return reply({ webhooks });
    if (path === "/api/v1/api-keys") return reply({ keys });
    if (path === "/api/v1/mcp/status" && mcp) return reply(mcp);
    return reply({ error: "no route" }, 404);
  }));
});
beforeEach(() => { keys = []; webhooks = []; mcp = MCP; failure = null; sent = []; });
afterEach(() => { cleanup(); });
afterAll(() => { vi.unstubAllGlobals(); });

const open = (onOpenMcp?: () => void) =>
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><IntegrationsSection {...(onOpenMcp ? { onOpenMcp } : {})} /></QueryClientProvider></MantineProvider>);
const button = (name: string) => screen.getByRole("button", { name });
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("webhook list", () => {
  it("tests a draft without saving it and clears the result on edit", async () => {
    open();
    await screen.findByText("No webhooks.");
    fireEvent.click(button("New webhook"));
    type("Destination URL", "https://receiver.example.test/hook");
    type("Signing secret variable name", "HOOK_SECRET");
    fireEvent.click(button("Test delivery"));
    await screen.findByText("receiver.example.test accepted the test.");
    expect(sent).toEqual([{ method: "POST", path: "/api/v1/webhooks/test", body: { url: "https://receiver.example.test/hook", secretEnvVar: "HOOK_SECRET", eventTypes: [] } }]);
    type("Signing secret variable name", "OTHER_SECRET");
    expect(screen.queryByText("receiver.example.test accepted the test.")).toBeNull();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: false, status: 0 }));
    fireEvent.click(button("Test delivery"));
    await screen.findByText(/Tests before saving can reach public addresses only/);
  });

  const row = async (id: string) => (await screen.findByText(`https://${id}.example.test/hook`)).closest("li")!.textContent!;

  it("says that the signing variable is missing when the server does not have it", async () => {
    webhooks = [hook("ready", true), hook("unset", false)];
    open();
    expect(await row("ready")).toContain("Signing variable is set");
    expect(await row("unset")).toContain("Signing variable is missing on the server");
  });

  it("shows the ID that the flow step Send webhook asks for", async () => {
    webhooks = [hook("ready", true)];
    open();
    expect(await row("ready")).toContain("ID ready");
  });

  it("shows the last delivery, the event selection and a paused destination", async () => {
    webhooks = [
      hook("failing", true, { lastStatus: "failed", lastDeliveryAt: "2026-12-26T10:00:00.000Z", lastDetail: "status 502" }),
      hook("some", true, { eventTypes: ["dev.tantalar.event.download."], active: false }),
    ];
    open();
    expect(await row("failing")).toMatch(/Delivery failed.*status 502.*All events/);
    expect(await row("some")).toMatch(/No deliveries yet.*dev\.tantalar\.event\.download\. · Inactive/);
  });

  it("adds a webhook for all events with the trimmed address and variable name", async () => {
    open();
    await screen.findByText("No webhooks.");
    expect(screen.queryByLabelText("Destination URL")).toBeNull();
    fireEvent.click(button("New webhook"));
    expect(document.activeElement).toBe(screen.getByLabelText("Destination URL"));
    type("Destination URL", " https://new.example.test/hook ");
    expect(button("Add webhook").hasAttribute("disabled")).toBe(true);
    type("Signing secret variable name", " HOOK_SECRET ");
    fireEvent.click(button("Add webhook"));
    await waitFor(() => expect(screen.queryByLabelText("Destination URL")).toBeNull());
    expect(sent).toEqual([{ method: "POST", path: "/api/v1/webhooks", body: { url: "https://new.example.test/hook", eventTypes: ["dev.tantalar.event."], secretEnvVar: "HOOK_SECRET" } }]);
  });

  it("keeps the form and its values when the server refuses the webhook", async () => {
    failure = { method: "POST", path: "/api/v1/webhooks", status: 400, error: "url must be absolute" };
    open();
    fireEvent.click(button("New webhook"));
    type("Destination URL", "somewhere");
    type("Signing secret variable name", "HOOK_SECRET");
    fireEvent.click(button("Add webhook"));
    expect((await screen.findByRole("alert")).textContent).toContain("url must be absolute");
    expect((screen.getByLabelText("Destination URL") as HTMLInputElement).value).toBe("somewhere");
    fireEvent.click(button("Cancel"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("tests and deletes the selected webhook", async () => {
    webhooks = [hook("one", true), hook("two", true)];
    open();
    await row("two");
    fireEvent.click(button("Test delivery to https://two.example.test/hook"));
    await waitFor(() => expect(button("Delete https://two.example.test/hook")).toBeTruthy());
    fireEvent.click(button("Delete https://two.example.test/hook"));
    await waitFor(() => expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /api/v1/webhooks/two/test", "DELETE /api/v1/webhooks/two"]));
  });
});

describe("API keys", () => {
  it("offers every scope that the server accepts, by its exact name, with only events.read selected", async () => {
    open();
    await screen.findByText(/No API keys\./);
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(button("New API key"));
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((box) => box.value).sort()).toEqual([...API_KEY_SCOPES].sort());
    // This scope reaches plugin operations that delete files, so its words must say so.
    expect(screen.getByRole("checkbox", { name: /plugins\.invoke/ }).closest("div")!.parentElement!.textContent).toContain("including file deletion");
    for (const box of boxes) expect(box.labels![0]!.textContent).toContain(box.value);
    expect(boxes.filter((box) => box.checked).map((box) => box.value)).toEqual(["events.read"]);
    const names = (group: string) => within(screen.getByRole("group", { name: group })).getAllByRole("checkbox").map((box) => (box as HTMLInputElement).value);
    expect(names("Read access").every((scope) => scope.endsWith(".read"))).toBe(true);
    expect(names("Write access")).toHaveLength(5);
  });

  it("creates a key with the exact scopes, shows the secret once, then forgets it", async () => {
    open();
    fireEvent.click(button("New API key"));
    expect(button("Create key").hasAttribute("disabled")).toBe(true);
    type("Key name", " Dashboard ");
    type("Expires (optional)", "2099-12-31");
    fireEvent.click(screen.getByRole("checkbox", { name: /events\.read/ }));
    expect(button("Create key").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /library\.read/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /queue\.write/ }));
    fireEvent.click(button("Create key"));
    const secret = await screen.findByTestId("apikey-secret-once");
    expect(secret.textContent).toContain("tantalar_example");
    expect(sent).toEqual([{ method: "POST", path: "/api/v1/api-keys", body: { name: "Dashboard", scopes: ["library.read", "queue.write"], expiresAt: "2099-12-31T00:00:00.000Z" } }]);
    expect(document.activeElement).toBe(secret.parentElement);
    // A second key cannot replace a secret that is still on screen.
    expect(screen.queryByRole("button", { name: "New API key" })).toBeNull();
    fireEvent.click(within(secret).getByRole("button", { name: "Done" }));
    expect(document.body.textContent).not.toContain("tantalar_example");
    expect(document.activeElement).toBe(button("New API key"));
    // The next key starts from the safe default again.
    fireEvent.click(button("New API key"));
    expect((screen.getAllByRole("checkbox") as HTMLInputElement[]).filter((box) => box.checked).map((box) => box.value)).toEqual(["events.read"]);
  });

  it("does not send a key with an expiry that is not a date", async () => {
    open();
    fireEvent.click(button("New API key"));
    type("Key name", "Dashboard");
    type("Expires (optional)", "next year");
    fireEvent.click(button("Create key"));
    expect((await screen.findByRole("alert")).textContent).toContain("YYYY-MM-DD");
    expect(sent).toEqual([]);
  });

  it("lists permissions in words and by exact scope, and keeps revoked keys behind a button", async () => {
    keys = [
      key("Dashboard", ["events.read", "queue.read", "queue.write", "future.scope"]),
      key("Old", ["events.read"], { expiresAt: "2020-01-02T00:00:00.000Z" }),
      key("Gone", ["library.read"], { revokedAt: "2026-12-02T00:00:00.000Z" }),
    ];
    open();
    const row = (await screen.findByText("Dashboard")).closest("li")!;
    expect(row.textContent).toContain("Read: Activity, Downloads");
    expect(row.textContent).toContain("Write: Downloads");
    expect(row.textContent).toContain("events.read, queue.read, queue.write, future.scope");
    expect(screen.queryByRole("button", { name: "Revoke Gone" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Revoked or expired API keys" })).toBeNull();
    fireEvent.click(button("2 revoked or expired keys"));
    expect(screen.getByText("Old").closest("li")!.textContent).toContain("Expired");
    expect(screen.getByRole("list", { name: "Revoked or expired API keys" }).textContent).toContain("Gone");
  });

  it("revokes the selected key and says when that failed", async () => {
    keys = [key("Dashboard", ["events.read"])];
    failure = { method: "DELETE", path: "/api/v1/api-keys/id-Dashboard", status: 404, error: "already revoked" };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Revoke Dashboard" }));
    expect(sent).toHaveLength(0);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke key" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already revoked");
    expect(sent).toMatchObject([{ method: "DELETE", path: "/api/v1/api-keys/id-Dashboard" }]);
  });
});

describe("MCP summary", () => {
  it("shows the endpoint, the write state and the audited calls, and opens the setup", async () => {
    const onOpen = vi.fn();
    open(onOpen);
    const panel = screen.getByTestId("mcp-status");
    await within(panel).findByText("http://127.0.0.1:8642/mcp");
    expect(panel.textContent).toMatch(/Healthy.*Write toolsOff.*Audited calls7.*loopback bind/);
    fireEvent.click(button("Open MCP setup"));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("does not say that write tools are on when the server has none", async () => {
    mcp = { ...MCP, mutatingToolsEnabled: true, tools: [{ name: "read", purpose: "", mutates: false, enabled: true, requiredScopes: [] }] };
    open();
    await screen.findByText("http://127.0.0.1:8642/mcp");
    expect(screen.getByTestId("mcp-status").textContent).toContain("Write toolsNone");
  });

  it("does not report a stopped module as healthy", async () => {
    mcp = { ...MCP, mounted: false, state: null, healthy: false, endpoint: null };
    open();
    expect(await screen.findByText("Not mounted")).toBeTruthy();
    expect(screen.queryByText("Healthy")).toBeNull();
  });
});
