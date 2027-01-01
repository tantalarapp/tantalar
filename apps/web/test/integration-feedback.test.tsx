/** Feedback beside the action for webhooks, API keys, MCP and the indexers of the Settings page. All data is invented. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ApiKeyManager } from "../src/components/ApiKeyManager";
import { IntegrationsSection } from "../src/pages/IntegrationsOverview";
import { McpSettings, SettingsPage } from "../src/pages/SettingsPage";
import { ThemeEngineProvider } from "../src/theme/engine";

const RAW = "SQLITE_BUSY token=raw-secret";
const URL_ONE = "https://one.example.test/hook/private-path";
const hook = (more: object = {}) => ({
  id: "one", url: URL_ONE, eventTypes: ["dev.tantalar.event."], secretEnvVarConfigured: true, secretEnvVarNameSetInEnv: true,
  active: true, createdAt: "2026-12-25T00:00:00.000Z", lastStatus: null, lastDeliveryAt: null, lastDetail: null, ...more,
});
const savedKey = (name: string) => ({ id: name, name, scopes: ["events.read"], createdAt: "2026-12-01T00:00:00.000Z", revokedAt: null, expiresAt: null });
const LIMITS = { timeoutMs: 30_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 120 };
const MCP = {
  mounted: true, state: "healthy", healthy: true, version: "0.1.0", capabilities: [], auditedCalls: 7, defaultPolicy: "loopback bind",
  activeTransport: "Streamable HTTP", endpoint: "http://127.0.0.1:8642/mcp", mutatingToolsEnabled: false, tools: [], limits: LIMITS,
  configuration: { http: { enabled: true, bind: "127.0.0.1", port: 8642, tlsViaProxy: false }, mutatingToolsEnabled: false, limits: LIMITS },
  configError: null, recovery: null,
};
const PASSED = { ok: true, code: null, checks: ["initialize", "ping", "tools/list"].map((name) => ({ name, ok: true })), tools: [] };
const indexer = (more: object = {}) => ({
  id: "ix-1", name: "Fixture", protocol: "torznab", baseUrl: "http://fixture.test/api", hasApiKey: true, priority: 10, enabled: true,
  searchModes: { interactive: true, automatic: true }, categories: [], tags: [],
  limits: { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 100 }, ...more,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** An answer that the test gives later. */
function later() {
  let answer: (response: Response) => void = () => undefined;
  const response = new Promise<Response>((resolve) => { answer = resolve; });
  return { response, answer: (body: unknown, status = 200) => act(async () => { answer(json(body, status)); }) };
}

let answers: Record<string, () => Response | Promise<Response>>;
let sent: string[];

beforeAll(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
  sent = [];
  answers = {
    "GET /api/v1/webhooks": () => json({ webhooks: [hook()] }),
    "GET /api/v1/api-keys": () => json({ keys: [] }),
    "GET /api/v1/mcp/status": () => json(MCP),
    "GET /api/v1/indexers": () => json({ indexers: [indexer()] }),
    "POST /api/v1/api-keys": () => json({ key: savedKey("MCP client"), secret: "tantalar_invented" }),
    "POST /api/v1/mcp/test": () => json(PASSED),
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = `${init?.method ?? "GET"} ${new URL(String(input), "http://localhost").pathname}`;
    if (!call.startsWith("GET")) sent.push(call);
    return answers[call]?.() ?? json({ error: "no route" }, 404);
  }));
});
afterEach(() => cleanup());

const show = (node: ReactNode) => render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ThemeEngineProvider adminId={null}>{node}</ThemeEngineProvider></QueryClientProvider></MantineProvider>);
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
/** Resolves with the visible message of this role. */
const message = (role: "status" | "alert", text: string | RegExp, area: HTMLElement = document.body) =>
  waitFor(() => {
    const found = within(area).getAllByRole(role).find((element) => typeof text === "string" ? element.textContent!.includes(text) : text.test(element.textContent!));
    expect(found, `${role}: ${text}`).toBeTruthy();
    return found!;
  });
const noRawText = () => { expect(document.body.textContent).not.toContain("raw-secret"); expect(document.body.textContent).not.toContain("SQLITE"); };

describe("webhook feedback", () => {
  const TEST = "POST /api/v1/webhooks/one/test";
  const row = async () => (await screen.findByText(URL_ONE)).closest("li")!;

  it("shows progress, stops a second test, and keeps the success in the row", async () => {
    const reply = later();
    answers[TEST] = () => reply.response;
    show(<IntegrationsSection />);
    const area = await row();
    fireEvent.click(button(`Test delivery to ${URL_ONE}`));
    await message("status", "Sending a test to one.example.test", area);
    fireEvent.click(button(`Test delivery to ${URL_ONE}`));
    expect(button(`Delete ${URL_ONE}`).disabled).toBe(true);
    await reply.answer({ ok: true, status: 204 });
    const result = await message("status", "one.example.test accepted the test", area);
    // The result can go to the notification log, and the path of an address can hold a token.
    expect(result.textContent).not.toContain("private-path");
    expect(area.textContent).not.toContain("Sending a test");
    expect(sent).toEqual([TEST]);
  });

  it("says that a passed test does not turn an inactive webhook on", async () => {
    answers["GET /api/v1/webhooks"] = () => json({ webhooks: [hook({ active: false })] });
    answers[TEST] = () => json({ ok: true, status: 200 });
    show(<IntegrationsSection />);
    const area = await row();
    fireEvent.click(button(`Test delivery to ${URL_ONE}`));
    await message("status", "inactive, so it gets no events", area);
  });

  it.each([
    ["a missing signing variable", { ok: false, code: "skipped_no_secret", detail: RAW }, 409, "signing variable is not set on the server"],
    ["a refused signature", { ok: false, status: 401 }, 200, "refused the test (status 401)"],
    ["a wrong address", { ok: false, status: 404 }, 200, "nothing at this address (status 404)"],
    ["a fault at the destination", { ok: false, status: 502 }, 200, "had a fault (status 502)"],
    ["no connection", { ok: false, status: 0, detail: RAW }, 200, "could not reach one.example.test"],
    ["no answer in time", { ok: false, status: 0, detail: "The operation was aborted due to timeout" }, 200, "did not answer in time"],
    ["a server fault", { error: RAW }, 500, "Tantalar could not run the test"],
    ["an unexpected reply", {}, 200, "unexpected reply"],
  ])("explains %s without the raw text", async (_name, body, status, text) => {
    answers[TEST] = () => json(body, status);
    show(<IntegrationsSection />);
    const area = await row();
    fireEvent.click(button(`Test delivery to ${URL_ONE}`));
    await message("alert", text, area);
    noRawText();
    expect(button(`Test delivery to ${URL_ONE}`).disabled).toBe(false);
  });

  it("does not show the stored raw cause of the last delivery", async () => {
    answers["GET /api/v1/webhooks"] = () => json({ webhooks: [hook({ lastStatus: "failed", lastDeliveryAt: "2026-12-26T10:00:00.000Z", lastDetail: RAW })] });
    show(<IntegrationsSection />);
    expect((await row()).textContent).toMatch(/Delivery failed.*no answer/);
    noRawText();
  });

  it("deletes once, confirms it, and treats a webhook that is already gone as deleted", async () => {
    const reply = later();
    answers["DELETE /api/v1/webhooks/one"] = () => reply.response;
    show(<IntegrationsSection />);
    await row();
    fireEvent.click(button(`Delete ${URL_ONE}`));
    await message("status", "Deleting webhook");
    fireEvent.click(button(`Delete ${URL_ONE}`));
    expect(sent).toHaveLength(1);
    answers["GET /api/v1/webhooks"] = () => json({ webhooks: [] });
    await reply.answer({ error: "unknown webhook" }, 404);
    await message("status", "Webhook for one.example.test deleted");
    await screen.findByText("No webhooks.");
    expect(document.activeElement).toBe(button("New webhook"));
  });

  it("shows a failed delete in the row", async () => {
    answers["DELETE /api/v1/webhooks/one"] = () => json({ error: RAW }, 500);
    show(<IntegrationsSection />);
    const area = await row();
    fireEvent.click(button(`Delete ${URL_ONE}`));
    await message("alert", "Could not delete the webhook", area);
    noRawText();
  });

  it("confirms a new webhook in the panel", async () => {
    answers["POST /api/v1/webhooks"] = () => json({ webhook: hook() });
    show(<IntegrationsSection />);
    fireEvent.click(button("New webhook"));
    type("Destination URL", URL_ONE);
    type("Signing secret variable name", "HOOK_SECRET");
    fireEvent.click(button("Add webhook"));
    await message("status", "Webhook for one.example.test saved", screen.getByTestId("webhooks-block"));
  });
});

describe("API key feedback", () => {
  it("shows the progress of a key test, hides raw failures, and drops a result of another endpoint", async () => {
    answers["GET /api/v1/api-keys"] = () => json({ keys: [savedKey("Phone")] });
    let finish: { resolve: (value: { ok: boolean; message: string }) => void; reject: (error: Error) => void };
    const onTest = () => new Promise<{ ok: boolean; message: string }>((resolve, reject) => { finish = { resolve, reject }; });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = (target: string) => <MantineProvider><QueryClientProvider client={client}><ApiKeyManager onTest={onTest} testTarget={target} /></QueryClientProvider></MantineProvider>;
    const { rerender } = render(page("http://first.test"));
    fireEvent.click(await screen.findByRole("button", { name: "Test Phone" }));
    type("Key value", "tantalar_invented");
    fireEvent.click(button("Run test"));
    await message("status", "Testing key");
    await act(async () => finish.reject(new Error(RAW)));
    await message("alert", "The test did not finish");
    noRawText();
    fireEvent.click(button("Run test"));
    await act(async () => finish.resolve({ ok: true, message: "Connected." }));
    await message("status", "Connected.");
    rerender(page("http://second.test"));
    expect(screen.queryByText("Connected.")).toBeNull();
  });
});

describe("MCP feedback", () => {
  const TEST = "POST /api/v1/mcp/test";
  const CONFIG = "PUT /api/v1/mcp/config";
  const open = async () => {
    show(<McpSettings onOpenAudit={() => undefined} />);
    await screen.findByRole("heading", { name: "MCP setup" });
  };
  const section = (name: string) => screen.getByRole("heading", { name }).closest("section")!;

  it("shows the progress of a protocol test and ignores a late result for a changed key", async () => {
    const [first, second] = [later(), later()];
    const queue = [first, second];
    answers[TEST] = () => queue.shift()!.response;
    await open();
    type("Client API key", "tantalar_first");
    fireEvent.click(button("Run protocol test"));
    await message("status", "Testing the MCP server", section("3. Verify access"));
    type("Client API key", "tantalar_second");
    fireEvent.click(button("Run protocol test"));
    await first.answer({ ok: false, code: "authentication", checks: [], tools: [] });
    expect(screen.queryByText("Protocol test failed")).toBeNull();
    await second.answer(PASSED);
    await message("status", "Protocol test passed", section("3. Verify access"));
  });

  it("rejects a reply that claims success without the protocol checks", async () => {
    answers[TEST] = () => json({ ok: true });
    await open();
    type("Client API key", "tantalar_first");
    fireEvent.click(button("Run protocol test"));
    await message("alert", "incomplete test result", section("3. Verify access"));
    expect(screen.queryByText("Protocol test passed")).toBeNull();
  });

  it("shows a test that did not finish beside its button", async () => {
    answers[TEST] = () => json({ error: `${RAW} tantalar_first` }, 500);
    await open();
    type("Client API key", "tantalar_first");
    fireEvent.click(button("Run protocol test"));
    const result = await message("alert", "The test did not finish", section("3. Verify access"));
    expect(result.textContent).not.toContain("tantalar_first");
    noRawText();
  });

  it("reports the creation and the test of a new key beside its button, and protects the value", async () => {
    const reply = later();
    answers[TEST] = () => reply.response;
    await open();
    fireEvent.click(button("Create read-only key"));
    await message("status", "Key created. Testing it", section("1. Connection keys"));
    await reply.answer(PASSED);
    await message("status", "MCP client is created and connects to the MCP server", section("1. Connection keys"));
    // A second key would replace a value that shows only once.
    expect(button("Create read-only key").disabled).toBe(true);
    fireEvent.click(button("Done"));
    expect(button("Create read-only key").disabled).toBe(false);
  });

  it("says that a new key exists when only its test failed", async () => {
    answers[TEST] = () => json({ error: RAW }, 500);
    await open();
    fireEvent.click(button("Create read-only key"));
    await message("status", "MCP client is created, but its test did not pass", section("1. Connection keys"));
    expect(screen.getByTestId("apikey-secret-once")).toBeTruthy();
    noRawText();
  });

  it("shows the progress and the result of the settings beside Apply, and clears a success on a change", async () => {
    const reply = later();
    answers[CONFIG] = () => reply.response;
    await open();
    fireEvent.click(button("Server settings"));
    const area = section("Streamable HTTP");
    type("Port", "8650");
    fireEvent.click(button("Apply configuration"));
    await message("status", "MCP restarts", area);
    expect(screen.getByLabelText("Port").closest("fieldset")!.disabled).toBe(true);
    await reply.answer({ saved: true, status: { ...MCP, configuration: { ...MCP.configuration, http: { ...MCP.configuration.http, port: 8650 } } } });
    await message("status", "The new settings are active", area);
    type("Port", "8651");
    expect(area.textContent).not.toContain("The new settings are active");
  });

  it("says what to do when the result of the settings is unknown", async () => {
    answers[CONFIG] = () => Promise.reject(new TypeError(RAW));
    await open();
    fireEvent.click(button("Server settings"));
    fireEvent.click(button("Apply configuration"));
    await message("alert", "Select Refresh to see which settings are active", section("Streamable HTTP"));
    noRawText();
  });

  it("shows the result of a copy beside its button", async () => {
    await open();
    const area = section("2. Add to your MCP client");
    fireEvent.click(button("Copy client configuration"));
    await message("status", "Client configuration copied", area);
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error(RAW));
    fireEvent.click(button("Copy client configuration"));
    await message("alert", "Select the text above and copy it", area);
    noRawText();
  });
});

describe("indexer tests of the Settings page", () => {
  const TEST = "POST /api/v1/indexers/ix-1/test";
  const open = async () => {
    show(<SettingsPage adminId={null} isAdmin />);
    fireEvent.click(screen.getByRole("tab", { name: "Indexers" }));
    return (await screen.findByText("Fixture")).closest<HTMLElement>("[data-testid='settings-indexer']")!;
  };

  it("shows progress, stops a second test, and keeps the success beside the indexer", async () => {
    const reply = later();
    answers[TEST] = () => reply.response;
    const area = await open();
    fireEvent.click(button("Test Fixture"));
    await message("status", "Testing Fixture", area);
    fireEvent.click(button("Test Fixture"));
    expect(sent).toEqual([TEST]);
    await reply.answer({ ok: true });
    await message("status", "connection successful", area);
  });

  it.each([
    ["provider", {}, "The indexer accepts no more requests now, so Tantalar paused all searches"],
    ["window", {}, "Account search limit reached. Searches start again automatically."],
    ["window", { enabled: false }, "This indexer is off"],
  ])("explains why searches can still wait after a passed test (%s)", async (reason, more, text) => {
    answers["GET /api/v1/indexers"] = () => json({ indexers: [indexer({ allowance: { remainingWindow: 0, reason, recoverAt: new Date(Date.now() + 600_000).toISOString() }, ...more })] });
    answers[TEST] = () => json({ ok: true });
    const area = await open();
    fireEvent.click(button("Test Fixture"));
    await message("status", "connection successful", area);
    expect(area.textContent).toContain(text);
  });

  it.each([
    [{ ok: false, code: "auth_failed", detail: RAW }, 200, "did not accept the API key"],
    [{ ok: false, code: "parse_error", detail: RAW }, 200, "answered, but not as an indexer"],
    [{ ok: false, code: "unavailable", detail: RAW }, 200, "did not respond"],
    [{ error: RAW }, 500, "did not respond"],
  ])("explains a failure without the raw text (%o)", async (body, status, text) => {
    answers[TEST] = () => json(body, status);
    const area = await open();
    fireEvent.click(button("Test Fixture"));
    await message("alert", text, area);
    noRawText();
  });

  it("keeps the result when the refresh of the list fails", async () => {
    answers[TEST] = () => { answers["GET /api/v1/indexers"] = () => json({ error: RAW }, 500); return json({ ok: true }); };
    await open();
    fireEvent.click(button("Test Fixture"));
    await message("alert", "Could not refresh the indexers");
    await message("status", "connection successful");
    noRawText();
  });
});
