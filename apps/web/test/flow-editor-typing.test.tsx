/** The flow editor during a save, and its timeout field. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EventTypes, FLOW_LIMITS, FLOW_SCHEMA_VERSION, type FlowCatalog, type FlowDefinition, type FlowRecord } from "@tantalar/contracts";
import { FlowsPage } from "../src/shell/FlowsPage";

const definition: FlowDefinition = {
  schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } },
  steps: [{ stepId: "step1", type: "action.http", params: { method: "POST", url: "https://hooks.example.test/", timeoutMs: 5000 } }],
};
const catalog: FlowCatalog = {
  schemaVersion: FLOW_SCHEMA_VERSION, limits: FLOW_LIMITS, eventTypes: Object.values(EventTypes).filter(type => type !== EventTypes.ImportCompleted), conditionOperators: ["eq", "neq", "contains", "gte", "lte", "exists"], blocks: [],
  policy: { http: { enabled: true, allowHosts: ["hooks.example.test"] }, scripts: { enabled: false, availableScripts: [] } },
};
let flow: FlowRecord;
let finishSave: (() => void) | null;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

async function handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname;
  if (path === "/api/v1/flows/catalog") return json(catalog);
  if (path === "/api/v1/flows") return json({ flows: [flow], page: 1, pageSize: 25, total: 1, totalPages: 1 });
  if (path.endsWith("/runs")) return json({ runs: [], page: 1, pageSize: 10, total: 0, totalPages: 1 });
  if (init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as FlowRecord;
    // A save over a slow connection.
    await new Promise<void>(done => { finishSave = done; });
    flow = { ...flow, name: body.name, description: body.description, enabled: body.enabled, definition: body.definition };
  }
  return json({ flow });
}

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() })) });
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(async () => {
  finishSave = null;
  flow = {
    id: "a", name: "Call my server", description: "", enabled: false, schemaVersion: 1, triggerType: "trigger.event", triggerDetail: EventTypes.ImportCompleted, blockCount: 2,
    usesHttp: true, usesScript: false, createdBy: "u1", createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
    lastRunAt: null, lastStatus: null, metrics7d: { runs: 0, failures: 0, averageDurationMs: null }, definition,
  };
  vi.stubGlobal("fetch", vi.fn(handle));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><FlowsPage /></QueryClientProvider></MantineProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Call my server" }));
  await screen.findByTestId("flow-editor");
});
afterEach(() => { cleanup(); });
afterAll(() => { vi.unstubAllGlobals(); });

describe("flow editor", () => {
  it("keeps the text that you type while a save is running", async () => {
    const name = () => screen.getByLabelText("Flow name") as HTMLInputElement;
    const description = () => screen.getByLabelText("Flow description") as HTMLTextAreaElement;
    fireEvent.change(name(), { target: { value: "Call the server" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(finishSave).toBeTruthy());
    // The field accepts the text during the save.
    fireEvent.change(description(), { target: { value: "Tells the living room lights" } });
    expect(description().value).toBe("Tells the living room lights");
    finishSave!();
    await waitFor(() => expect(screen.getByRole("button", { name: /^Saved?$/ }).hasAttribute("disabled") || description().value !== "").toBe(true));
    await new Promise(done => setTimeout(done, 100));
    expect(description().value).toBe("Tells the living room lights");
  });

  it("accepts a new timeout that you type over the old one", async () => {
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-testid='flow-block-step1'] .flow-block__sentence")!);
    const timeout = await screen.findByLabelText("Timeout (ms)") as HTMLInputElement;
    const user = userEvent.setup();
    await user.tripleClick(timeout);
    await user.keyboard("3000");
    expect(timeout.value).toBe("3000");
    await user.clear(timeout);
    expect(timeout.value).toBe("");
    await user.type(timeout, "99999");
    await user.tab();
    expect(timeout.value).toBe("15000");
    await user.clear(timeout);
    await user.tab();
    expect(timeout.value).toBe("5000");
  });

  it("shows the saved trigger when the catalog no longer offers it", async () => {
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-testid='flow-block-trigger'] .flow-block__sentence")!);
    expect((await screen.findByLabelText("Event", { selector: "input:not([type=radio])" }) as HTMLInputElement).value).toBe("import.completed");
  });
});
