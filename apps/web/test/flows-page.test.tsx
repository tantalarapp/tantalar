import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  EventTypes,
  FLOW_LIMITS,
  FLOW_SCHEMA_VERSION,
  flowBlocks,
  type FlowCatalog,
  type FlowDefinition,
  type FlowRecord,
  type FlowRunRecord,
  type FlowStepBlock,
} from "@tantalar/contracts";
import { FlowsPage } from "../src/shell/FlowsPage";
import { appendBlock, appendBlocked, availableVariables, createBlock, moveBlock, moveBlockTo, removeBlock, STARTER_TEMPLATES } from "../src/shell/flow-model";

// ---- In-memory Flows API behind fetch --------------------------------------

interface Fake {
  flows: FlowRecord[];
  runs: FlowRunRecord[];
  calls: Array<{ method: string; url: string; body?: unknown }>;
  failList: number;
  nextWrite?: { status: number; body: unknown };
  /** Replaces the next replies of a test run. */
  dryRun?: () => Response | Promise<Response>;
  /** Replaces the next replies when one flow loads. */
  detail?: () => Response | Promise<Response>;
  catalog: FlowCatalog;
}

let fake: Fake;

const catalog = (http: string[] = ["hooks.example.test"], scripts = false): FlowCatalog => ({
  schemaVersion: FLOW_SCHEMA_VERSION,
  limits: FLOW_LIMITS,
  eventTypes: Object.values(EventTypes),
  conditionOperators: ["eq", "neq", "contains", "gte", "lte", "exists"],
  blocks: [],
  policy: { http: { enabled: http.length > 0, allowHosts: http }, scripts: { enabled: scripts, availableScripts: scripts ? ["notify.sh"] : [] } },
});

function record(id: string, name: string, definition: FlowDefinition, extra: Partial<FlowRecord> = {}): FlowRecord {
  const trigger = definition.trigger;
  return {
    id, name, description: "", enabled: false, schemaVersion: 1,
    triggerType: trigger.type, triggerDetail: trigger.type === "trigger.event" ? trigger.params.eventType : trigger.params.schedule,
    blockCount: flowBlocks(definition).length,
    usesHttp: JSON.stringify(definition).includes("action.http"), usesScript: JSON.stringify(definition).includes("action.script"),
    createdBy: "u1", createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
    lastRunAt: null, lastStatus: null, metrics7d: { runs: 0, failures: 0, averageDurationMs: null },
    definition, ...extra,
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function dryRun(flow: FlowRecord, sample: string): FlowRunRecord {
  const quality = sample === "import-2160p" ? "2160p" : "1080p";
  const steps: FlowRunRecord["steps"] = [{ stepId: flow.definition.trigger.stepId, type: flow.definition.trigger.type, status: "dry_ok", startedAt: "", durationMs: 1 }];
  const walk = (list: FlowStepBlock[], skipped: boolean) => {
    for (const step of list) {
      if (step.type === "logic.if") {
        const branch = step.params.right === quality ? "then" : "otherwise";
        steps.push({ stepId: step.stepId, type: step.type, status: skipped ? "skipped" : "dry_ok", startedAt: "", durationMs: 2, ...(skipped ? {} : { branch }) });
        walk(step.thenSteps, skipped || branch !== "then");
        walk(step.otherwiseSteps, skipped || branch !== "otherwise");
      } else {
        steps.push({ stepId: step.stepId, type: step.type, status: skipped ? "skipped" : "dry_ok", startedAt: "", durationMs: 3, rendered: { message: `rendered for ${quality}`, missingTokens: [] } });
      }
    }
  };
  walk(flow.definition.steps, false);
  return { id: `run-${fake.runs.length + 1}`, flowId: flow.id, correlationId: `corr-${quality}`, causationId: null, triggerEventId: null, mode: "dry_run", status: "succeeded", startedAt: "2026-12-13T01:00:00.000Z", finishedAt: "2026-12-13T01:00:00.010Z", durationMs: 10, steps, errorSummary: null };
}

async function handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), "http://localhost");
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  fake.calls.push({ method, url: url.pathname + url.search, body });
  const path = url.pathname;
  if (path === "/api/v1/flows/catalog") return json(200, fake.catalog);
  if (path === "/api/v1/flows" && method === "GET") {
    if (fake.failList > 0) { fake.failList -= 1; return json(500, { error: "Database is busy" }); }
    const q = url.searchParams;
    let list = fake.flows.filter(flow => !q.get("search") || flow.name.toLowerCase().includes(q.get("search")!.toLowerCase()));
    if (q.get("status")) list = list.filter(flow => flow.enabled === (q.get("status") === "enabled"));
    if (q.get("kind") === "http") list = list.filter(flow => flow.usesHttp);
    if (q.get("sort") === "name") list = [...list].sort((a, b) => a.name.localeCompare(b.name) * (q.get("dir") === "desc" ? -1 : 1));
    const page = Number(q.get("page") ?? 1);
    const pageSize = Number(q.get("pageSize") ?? 25);
    return json(200, { flows: list.slice((page - 1) * pageSize, page * pageSize).map(({ definition: _d, ...summary }) => summary), page, pageSize, total: list.length, totalPages: Math.max(1, Math.ceil(list.length / pageSize)) });
  }
  if (path === "/api/v1/flows" && method === "POST") {
    if (fake.nextWrite) { const reply = fake.nextWrite; fake.nextWrite = undefined; return json(reply.status, reply.body); }
    const flow = record(`flow-${fake.flows.length + 1}`, body.name, body.definition, { description: body.description, enabled: body.enabled });
    fake.flows.push(flow);
    return json(201, { flow });
  }
  const match = /^\/api\/v1\/flows\/([^/]+)(?:\/(enabled|dry-run|runs))?$/.exec(path);
  const flow = match ? fake.flows.find(entry => entry.id === match[1]) : undefined;
  if (!match || !flow) return json(404, { error: "Flow not found." });
  if (!match[2] && method === "GET") return fake.detail ? fake.detail() : json(200, { flow });
  if (!match[2] && method === "PUT") {
    if (fake.nextWrite) { const reply = fake.nextWrite; fake.nextWrite = undefined; return json(reply.status, reply.body); }
    Object.assign(flow, record(flow.id, body.name, body.definition, { description: body.description, enabled: body.enabled }));
    return json(200, { flow });
  }
  if (!match[2] && method === "DELETE") { fake.flows = fake.flows.filter(entry => entry !== flow); return json(200, { deleted: true, id: flow.id }); }
  if (match[2] === "enabled") { flow.enabled = body.enabled; return json(200, { flow }); }
  if (match[2] === "dry-run" && fake.dryRun) return fake.dryRun();
  if (match[2] === "dry-run") { const run = dryRun(flow, body.sample); fake.runs.unshift(run); return json(200, { run }); }
  if (match[2] === "runs") return json(200, { runs: fake.runs.filter(run => run.flowId === flow.id), page: 1, pageSize: 10, total: fake.runs.length, totalPages: 1 });
  return json(405, { error: "unsupported" });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MantineProvider><QueryClientProvider client={client}><FlowsPage /></QueryClientProvider></MantineProvider>);
}

const fourK = () => STARTER_TEMPLATES[0]!.draft().definition;

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() })) });
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  fake = { flows: [], runs: [], calls: [], failList: 0, catalog: catalog() };
  vi.stubGlobal("fetch", vi.fn(handle));
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });

const listCalls = () => fake.calls.filter(call => call.method === "GET" && call.url.startsWith("/api/v1/flows?") || call.url === "/api/v1/flows");

// ---- Pure model -------------------------------------------------------------

describe("flow model", () => {
  it("adds, reorders and deletes blocks, and enforces the branch and size limits", () => {
    let definition = fourK();
    definition = appendBlock(definition, createBlock("logic.delay", "wait1"), { list: "main" });
    definition = appendBlock(definition, createBlock("action.tantalar.activity.note", "note1"), { list: "main" });
    expect(definition.steps.map(step => step.stepId)).toEqual(["step1", "wait1", "note1"]);
    definition = moveBlock(definition, "note1", -1);
    expect(definition.steps.map(step => step.stepId)).toEqual(["step1", "note1", "wait1"]);
    definition = moveBlock(definition, "step2", 1);
    const branch = (definition.steps[0] as Extract<FlowStepBlock, { type: "logic.if" }>).thenSteps;
    expect(branch.map(step => step.stepId)).toEqual(["step3", "step2"]);
    definition = removeBlock(definition, "step3");
    expect(flowBlocks(definition).some(block => block.stepId === "step3")).toBe(false);
    expect(appendBlocked(definition, "logic.if", { list: "then", ifId: "step1" })).toMatch(/cannot be nested/);
    expect(appendBlocked(definition, "logic.if", { list: "main" })).toBeNull();
    let full = definition;
    for (let n = 0; flowBlocks(full).length < FLOW_LIMITS.maxBlocks; n += 1) full = appendBlock(full, createBlock("logic.delay", `d${n}`), { list: "main" });
    expect(appendBlocked(full, "logic.delay", { list: "main" })).toMatch(/at most 20 blocks/);
    expect(appendBlocked(definition, "action.script", { list: "main" }, catalog())).toMatch(/Scripts are off/);
  });

  it("moves actions between lists, including empty branches, without changing their IDs", () => {
    const original = fourK();
    const main = moveBlockTo(original, "step4", { list: "main" }, 0);
    expect(main.steps.map(step => step.stepId)).toEqual(["step4", "step1"]);
    expect(main.steps[1]).toMatchObject({ otherwiseSteps: [] });
    const moved = moveBlockTo(main, "step3", { list: "otherwise", ifId: "step1" }, 0);
    expect(moved.steps[1]).toMatchObject({ thenSteps: [{ stepId: "step2" }], otherwiseSteps: [{ stepId: "step3" }] });
    expect(flowBlocks(moved)).toHaveLength(5);
    expect(original).toEqual(fourK());
  });

  it("uses the gap before removal and moves a condition with both paths", () => {
    const definition = appendBlock(fourK(), createBlock("logic.delay", "wait"), { list: "main" });
    const moved = moveBlockTo(definition, "step1", { list: "main" }, 2);
    expect(moved.steps).toEqual([definition.steps[1], definition.steps[0]]);
    expect(moveBlockTo(moved, "step1", { list: "main" }, 0)).toEqual(definition);
    expect(moveBlockTo(definition, "step2", { list: "then", ifId: "step1" }, 2)).toEqual(moveBlock(definition, "step2", 1));
  });

  it("ignores invalid and unchanged drops without losing blocks", () => {
    const definition = fourK();
    const branch = { list: "then", ifId: "step1" } as const;
    expect(moveBlockTo(definition, "trigger", branch, 0)).toBe(definition);
    expect(moveBlockTo(definition, "step1", branch, 1)).toBe(definition);
    expect(moveBlockTo(definition, "step2", branch, 1)).toBe(definition);
    expect(moveBlockTo(definition, "step2", branch, 3)).toBe(definition);
    expect(moveBlockTo(definition, "step2", { list: "otherwise", ifId: "missing" }, 0)).toBe(definition);
  });

  it("does not offer Then-branch outputs to blocks in the Otherwise branch", () => {
    let definition = fourK();
    definition = appendBlock(definition, createBlock("action.http", "hook1"), { list: "then", ifId: "step1" });
    definition = appendBlock(definition, createBlock("action.http", "hook2"), { list: "otherwise", ifId: "step1" });
    definition = appendBlock(definition, createBlock("logic.delay", "after1"), { list: "main" });
    expect(availableVariables(definition, "step4").steps.some(path => path.startsWith("step.hook1."))).toBe(false);
    expect(availableVariables(definition, "hook2").steps.some(path => path.startsWith("step.hook1."))).toBe(false);
    expect(availableVariables(definition, "after1").steps.some(path => path.startsWith("step.hook"))).toBe(false);
  });
});

// ---- Flows list ---------------------------------------------------------------

describe("Flows list", () => {
  it("shows a loading state, then server rows with total count", async () => {
    fake.flows = [record("a", "Alpha 4K alert", fourK(), { enabled: true, metrics7d: { runs: 14, failures: 1, averageDurationMs: 118 } }), record("b", "Bravo VPN guard", STARTER_TEMPLATES[1]!.draft().definition)];
    renderPage();
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(await screen.findByText("Alpha 4K alert")).toBeTruthy();
    expect(screen.getByTestId("flow-status-a").textContent).toBe("Enabled");
    expect(screen.getByTestId("flow-status-b").textContent).toBe("Paused");
    expect(screen.getByText("1–2 of 2")).toBeTruthy();
    expect(screen.getByText("avg 118 ms")).toBeTruthy();
    expect(screen.getByText("14 · 1 failed")).toBeTruthy();
    expect(screen.getByTestId("flow-policy-strip").textContent).toContain("HTTP allowlist: 1 host");
    expect(screen.getByTestId("flow-policy-strip").textContent).toContain("Scripts: off");
  });

  it("sends search, filters, sort and page size to the server", async () => {
    fake.flows = Array.from({ length: 30 }, (_, index) => record(`f${index}`, `Flow ${String(index).padStart(2, "0")}`, fourK()));
    renderPage();
    await screen.findByText("Flow 00");
    fireEvent.change(screen.getByLabelText("Rows per page"), { target: { value: "50" } });
    await waitFor(() => expect(listCalls().some(call => call.url.includes("pageSize=50"))).toBe(true), { timeout: 2000 });
    fireEvent.change(screen.getByLabelText("Filter Flows"), { target: { value: "Flow 1" } });
    await waitFor(() => expect(listCalls().some(call => call.url.includes("search=Flow+1"))).toBe(true), { timeout: 2000 });
    fireEvent.click(screen.getByRole("radio", { name: "Paused" }));
    await waitFor(() => expect(listCalls().some(call => call.url.includes("status=paused"))).toBe(true));
    fireEvent.click(screen.getByRole("columnheader", { name: /Name/ }));
    await waitFor(() => expect(listCalls().some(call => call.url.includes("sort=name") && call.url.includes("dir=asc"))).toBe(true), { timeout: 2000 });
  });

  it("toggles a flow and deletes it after a focused confirmation", async () => {
    fake.flows = [record("a", "Alpha 4K alert", fourK())];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Enable Alpha 4K alert" }));
    await waitFor(() => expect(screen.getByTestId("flow-status-a").textContent).toBe("Enabled"));
    expect(fake.calls.find(call => call.method === "PATCH")?.body).toEqual({ enabled: true });
    fireEvent.click(screen.getByRole("button", { name: "Pause Alpha 4K alert" }));
    await waitFor(() => expect(screen.getByTestId("flow-status-a").textContent).toBe("Paused"));
    fireEvent.click(screen.getByRole("button", { name: "Delete Alpha 4K alert" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete Alpha 4K alert?" });
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
    expect(within(confirm).getByText("This deletes the flow and its run history.")).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fake.calls.some(call => call.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Delete Alpha 4K alert" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Delete Alpha 4K alert?" })).getByRole("button", { name: "Delete flow" }));
    expect(await screen.findByTestId("flows-empty")).toBeTruthy();
    expect(fake.calls.some(call => call.method === "DELETE" && call.url === "/api/v1/flows/a")).toBe(true);
  });

  it("opens the toggled state after a list toggle, and a later save keeps it", async () => {
    fake.flows = [record("a", "Alpha 4K alert", fourK())];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Alpha 4K alert" }));
    await screen.findByTestId("flow-editor");
    await waitFor(() => expect((screen.getByLabelText("Flow name") as HTMLInputElement).value).toBe("Alpha 4K alert"));
    fireEvent.click(screen.getByRole("button", { name: "Back to flows" }));
    fireEvent.click(await screen.findByRole("button", { name: "Enable Alpha 4K alert" }));
    await waitFor(() => expect(screen.getByTestId("flow-status-a").textContent).toBe("Enabled"));
    fireEvent.click(screen.getByRole("button", { name: "Edit Alpha 4K alert" }));
    await screen.findByTestId("flow-editor");
    await waitFor(() => expect((screen.getByRole("switch", { name: "Enabled" }) as HTMLInputElement).checked).toBe(true));
    fireEvent.change(screen.getByLabelText("Flow name"), { target: { value: "Alpha renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.calls.some(call => call.method === "PUT")).toBe(true));
    expect(fake.calls.find(call => call.method === "PUT")?.body).toMatchObject({ name: "Alpha renamed", enabled: true });
  });

  it("shows an error banner and recovers with Retry", async () => {
    fake.failList = 1;
    renderPage();
    expect(await screen.findByText("Database is busy")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("flows-empty")).toBeTruthy();
  });

  it("opens a starter template from the empty state, pre-populated in the editor", async () => {
    renderPage();
    const empty = await screen.findByTestId("flows-empty");
    for (const name of ["4K import alert", "VPN drop guard", "Failed download triage"]) expect(within(empty).getByText(name)).toBeTruthy();
    fireEvent.click(within(empty).getByRole("button", { name: "Start from template: VPN drop guard" }));
    expect(await screen.findByTestId("flow-editor")).toBeTruthy();
    expect((screen.getByLabelText("Flow name") as HTMLInputElement).value).toBe("VPN drop guard");
    expect(screen.getByTestId("flow-block-step2").textContent).toContain("Pause downloads on");
    expect(screen.getByText("Save and test run")).toBeTruthy();
  });
});

// ---- Flow editor ----------------------------------------------------------------

async function openEditor(name = "Alpha 4K alert") {
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: `Edit ${name}` }));
  return screen.findByTestId("flow-editor");
}

let openMenuButton: HTMLElement | null = null;

function openAddMenu(label: string) {
  openMenuButton = screen.getByRole("button", { name: label });
  fireEvent.click(openMenuButton);
}

/**
 * Items of the menu that `openAddMenu` opened, found by visible text (a reason
 * line is part of the text). Options of an open Select use the "option" role.
 */
function menuItem(text: string, role = "menuitem"): Promise<HTMLElement> {
  return waitFor(() => {
    const dropdownId = role === "menuitem" ? openMenuButton?.getAttribute("aria-controls") : null;
    const scope = dropdownId ? document.getElementById(dropdownId) : document.body;
    if (!scope) throw new Error("menu is not open");
    const item = within(scope).queryAllByRole(role, { hidden: true }).filter(entry => entry.textContent?.startsWith(text)).at(-1);
    if (!item) throw new Error(`menu item ${text} not found`);
    return item;
  });
}

describe("Flow editor", () => {
  it("adds, reorders and deletes blocks, blocks nested conditions, and enforces the 20-block cap", async () => {
    const resumes = Array.from({ length: 14 }, (_, n) => createBlock("action.tantalar.downloads.resume", `resume${n + 1}`));
    fake.flows = [record("a", "Alpha 4K alert", resumes.reduce((definition, block) => appendBlock(definition, block, { list: "main" }), fourK()))];
    await openEditor();
    expect(screen.getByTestId("flow-block-count").textContent).toBe("19 of 20 blocks");
    openAddMenu("Add block to flow");
    fireEvent.click(await menuItem("Wait"));
    expect(screen.getByTestId("flow-block-step5")).toBeTruthy();
    expect(screen.getByTestId("flow-block-count").textContent).toBe("20 of 20 blocks");
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Move Wait up" }));
    const main = Array.from(document.querySelectorAll(".flow-stack--main > .flow-block")).map(node => node.getAttribute("data-testid"));
    const resumeIds = resumes.map(block => `flow-block-${block.stepId}`);
    expect(main).toEqual(["flow-block-trigger", "flow-block-step1", ...resumeIds.slice(0, -1), "flow-block-step5", ...resumeIds.slice(-1)]);
    fireEvent.click(screen.getByRole("button", { name: "Delete Wait" }));
    expect(screen.queryByTestId("flow-block-step5")).toBeNull();

    openAddMenu("Add block to Then branch");
    const nestedIf = await menuItem("Condition");
    expect(nestedIf.hasAttribute("data-disabled") || nestedIf.getAttribute("aria-disabled") === "true").toBe(true);
    expect(nestedIf.textContent).toContain("Conditions cannot be nested");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    openAddMenu("Add block to flow");
    fireEvent.click(await menuItem("Wait"));
    expect(screen.getByTestId("flow-block-count").textContent).toBe("20 of 20 blocks");
    expect((screen.getByRole("button", { name: "Add block to flow" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/20 of 20 blocks used/)).toBeTruthy();
  });

  it("inserts {{event.*}} tokens from the inspector into the active field", async () => {
    fake.flows = [record("a", "Alpha 4K alert", fourK())];
    await openEditor();
    fireEvent.click(screen.getAllByRole("button", { name: "Edit Add activity note" })[0]!);
    const message = screen.getAllByLabelText("Message")[0] as HTMLTextAreaElement;
    fireEvent.change(message, { target: { value: "Title: " } });
    fireEvent.focus(message);
    message.setSelectionRange(7, 7);
    expect(screen.getByText("Inserts into Message")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Insert event.payload.quality" }));
    await waitFor(() => expect((screen.getAllByLabelText("Message")[0] as HTMLTextAreaElement).value).toBe("Title: {{event.payload.quality}}"));
  });

  it("shows read-only HTTP and script safety policies", async () => {
    fake.catalog = catalog(["hooks.example.test"], false);
    fake.flows = [record("a", "Alpha 4K alert", fourK())];
    await openEditor();
    openAddMenu("Add block to flow");
    const script = await menuItem("Custom script");
    expect(script.textContent).toContain("Scripts are off on this server");
    fireEvent.click(await menuItem("Custom HTTP request"));
    const policy = screen.getByTestId("flow-safety-policy");
    expect(policy.textContent).toContain("hooks.example.test");
    expect(policy.textContent).toContain("Redirects are refused");
    expect(screen.getByTestId("flow-block-step5").textContent).toContain("Allowlisted host");
    expect(screen.getByLabelText("Request body preview").querySelector("mark")?.textContent).toBe("{{event.type}}");
  });

  it("explains disabled scripts in the inspector", async () => {
    const definition = { ...fourK(), steps: [{ stepId: "run1", type: "action.script", params: { scriptName: "notify.sh", args: ["{{event.type}}"], timeoutMs: 15000 } } as FlowStepBlock] };
    fake.flows = [record("a", "Alpha 4K alert", definition)];
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Edit Custom script" }));
    expect(screen.getByTestId("flow-script-disabled").textContent).toContain("TANTALAR_FLOWS_SCRIPTS_ENABLED=true");
    expect(screen.getByTestId("flow-block-run1").textContent).toContain("Scripts off");
  });

  it("shows server validation errors (422) next to the flow", async () => {
    fake.flows = [record("a", "Alpha 4K alert", fourK())];
    await openEditor();
    fireEvent.change(screen.getByLabelText("Flow name"), { target: { value: "Alpha renamed" } });
    fake.nextWrite = { status: 422, body: { error: "Flow is not allowed by the server flow policy.", issues: [{ path: "steps[0].thenSteps[1].params.itemKey", message: "is not allowed here" }] } };
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByTestId("flow-server-error");
    expect(alert.textContent).toContain("Flow is not allowed by the server flow policy.");
    expect(alert.textContent).toContain("Refresh metadata");
    expect(screen.getByTestId("flow-block-step3").getAttribute("data-invalid")).toBe("true");
    fake.nextWrite = { status: 400, body: { error: "Invalid flow definition: name: must not be empty", issues: [{ path: "name", message: "must not be empty" }] } };
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByTestId("flow-server-error").textContent).toContain("must not be empty"));
  });

  it("says that no step ran when the sample does not match the trigger", async () => {
    const flow = record("a", "Alpha 4K alert", fourK());
    fake.flows = [flow];
    fake.runs = [{ ...dryRun(flow, "import-1080p"), status: "skipped_no_match" as never }];
    await openEditor();
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    const history = await screen.findByTestId("flow-run-history");
    expect(history.textContent).toContain("Skipped: trigger did not match");
    fireEvent.click(within(history).getAllByRole("button")[0]!);
    expect((await screen.findByTestId("flow-run-trace")).textContent).toContain("No step ran, because the sample does not match the trigger of this flow.");
  });

  it("runs a dry run and switches the highlighted branch between 2160p and 1080p", async () => {
    fake.flows = [record("a", "Alpha 4K alert", fourK())];
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Test run" }));
    expect(await screen.findByTestId("flow-run-trace")).toBeTruthy();
    expect(screen.getByTestId("flow-correlation-id").textContent).toBe("corr-2160p");
    expect(screen.getByTestId("flow-branch-step1-then").getAttribute("data-taken")).toBe("true");
    expect(screen.getByTestId("flow-branch-step1-otherwise").getAttribute("data-taken")).toBe("false");
    expect(screen.getByTestId("flow-trace-step1").textContent).toContain("Then");
    expect(screen.getByTestId("flow-trace-step4").textContent).toBe("Skipped");
    expect(fake.calls.find(call => call.url.endsWith("/dry-run"))?.body).toEqual({ sample: "import-2160p" });

    fireEvent.click(screen.getByRole("textbox", { name: "Test sample" }));
    fireEvent.click(await menuItem("1080p import", "option"));
    fireEvent.click(screen.getAllByRole("button", { name: "Test run" })[0]!);
    await waitFor(() => expect(screen.getByTestId("flow-correlation-id").textContent).toBe("corr-1080p"));
    expect(screen.getByTestId("flow-branch-step1-otherwise").getAttribute("data-taken")).toBe("true");
    expect(screen.getByTestId("flow-trace-step2").textContent).toBe("Skipped");
    expect(screen.getByTestId("flow-trace-step4").textContent).toContain("Dry run ok");

    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(await screen.findByTestId("flow-run-history")).toBeTruthy();
    expect(screen.getAllByText("Test run").length).toBeGreaterThan(0);
  });

  it("sends no body after an HTTP block switches to GET", async () => {
    fake.flows = [record("a", "Alpha 4K alert", fourK())];
    await openEditor();
    openAddMenu("Add block to flow");
    fireEvent.click(await menuItem("Custom HTTP request"));
    expect(screen.getByLabelText("Body")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "GET" }));
    expect(screen.queryByLabelText("Body")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy());
    expect(screen.queryByTestId("flow-server-error")).toBeNull();
    const sent = fake.calls.find(call => call.method === "PUT")?.body as { definition: FlowDefinition };
    const http = sent.definition.steps.find(step => step.type === "action.http") as Extract<FlowStepBlock, { type: "action.http" }>;
    expect(http.params.method).toBe("GET");
    expect("bodyTemplate" in http.params).toBe(false);
  });

  it("keeps header rows while a second name is typed one character at a time", async () => {
    fake.flows = [record("a", "Alpha 4K alert", fourK())];
    await openEditor();
    openAddMenu("Add block to flow");
    fireEvent.click(await menuItem("Custom HTTP request"));
    fireEvent.click(screen.getByRole("button", { name: "Add header" }));
    fireEvent.change(screen.getByLabelText("Headers 1 name"), { target: { value: "X-App" } });
    fireEvent.change(screen.getByLabelText("Headers 1 value"), { target: { value: "tantalar" } });
    fireEvent.click(screen.getByRole("button", { name: "Add header" }));
    const name = "X-App-Id";
    for (let n = 1; n <= name.length; n += 1) fireEvent.change(screen.getByLabelText("Headers 2 name"), { target: { value: name.slice(0, n) } });
    expect((screen.getByLabelText("Headers 1 name") as HTMLInputElement).value).toBe("X-App");
    expect((screen.getByLabelText("Headers 1 value") as HTMLInputElement).value).toBe("tantalar");
    expect((screen.getByLabelText("Headers 2 name") as HTMLInputElement).value).toBe("X-App-Id");
    fireEvent.change(screen.getByLabelText("Headers 2 value"), { target: { value: "42" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.calls.some(call => call.method === "PUT")).toBe(true));
    const sent = fake.calls.find(call => call.method === "PUT")?.body as { definition: FlowDefinition };
    const http = sent.definition.steps.find(step => step.type === "action.http") as Extract<FlowStepBlock, { type: "action.http" }>;
    expect(http.params.headers).toEqual({ "X-App": "tantalar", "X-App-Id": "42" });
  });

  it("asks before it discards changes to a new flow", async () => {
    renderPage();
    await screen.findByTestId("flows-empty");
    fireEvent.click(screen.getByRole("button", { name: "New flow" }));
    await screen.findByTestId("flow-editor");
    fireEvent.change(screen.getByLabelText("Flow name"), { target: { value: "Draft flow" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to flows" }));
    expect(screen.getByRole("group", { name: "Discard unsaved changes" })).toBeTruthy();
    expect(screen.getByTestId("flow-editor")).toBeTruthy();
  });

  it("saves an unsaved template before a test run", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Start from template: 4K import alert" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save and test run" }));
    expect(await screen.findByTestId("flow-run-trace")).toBeTruthy();
    const order = fake.calls.filter(call => call.method === "POST").map(call => call.url);
    expect(order).toEqual(["/api/v1/flows", "/api/v1/flows/flow-1/dry-run"]);
    expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy();
  });

  it("shows a visible Test sample label and focuses newly added Custom script arguments to reveal Variables", async () => {
    const definition = {
      ...fourK(),
      steps: [{ stepId: "run1", type: "action.script", params: { scriptName: "notify.sh", args: [], timeoutMs: 15000 } } as FlowStepBlock],
    };
    fake.flows = [record("a", "Script alert", definition)];
    await openEditor("Script alert");
    expect(screen.getByText("Test sample")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit Custom script" }));
    // Before selecting a field, Variables still explains how to insert one.
    expect(screen.getByText("Select a text field above to insert a variable.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add argument" }));
    const argInput = await screen.findByLabelText("Argument 1");
    expect(document.activeElement).toBe(argInput);
    expect(screen.getByText("Inserts into Argument 1")).toBeTruthy();
  });
});

// ---- Test run feedback ----------------------------------------------------------

function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

const dryRuns = () => fake.calls.filter(call => call.url.endsWith("/dry-run"));
const topBar = () => within(screen.getByRole("region", { name: "Flow details" }));
const testButton = () => topBar().getByRole("button", { name: /test run$/i }) as HTMLButtonElement;
const RAW = "connect ECONNREFUSED 192.0.2.10:5432 password=hunter2";

describe("Flow test run feedback", () => {
  beforeEach(() => { fake.flows = [record("a", "Alpha 4K alert", fourK())]; });

  it("shows progress beside the button, sends one request, then keeps the result", async () => {
    const reply = deferred();
    fake.dryRun = () => reply.promise;
    await openEditor();
    const button = testButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(topBar().getByRole("status").textContent).toBe("Testing with 2160p import…"));
    expect(testButton().disabled).toBe(true);
    reply.resolve(json(200, { run: dryRun(fake.flows[0]!, "import-2160p") }));
    await waitFor(() => expect(topBar().getByRole("status").textContent).toBe("Test run succeeded with 2160p import. No actions ran."));
    expect(dryRuns()).toHaveLength(1);
    expect(testButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole("tab", { name: "Block settings" }));
    expect(topBar().getByRole("status").textContent).toContain("Test run succeeded");
  });

  it("shows progress while the list action opens the flow, then the result", async () => {
    const flow = fake.flows[0]!;
    const opening = deferred();
    fake.detail = () => opening.promise;
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Test run Alpha 4K alert" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Opening the flow for the test run…"));
    expect(screen.getByRole("status").closest("[aria-busy='true']")).toBeNull();
    opening.resolve(json(200, { flow }));
    await waitFor(() => expect(topBar().getByRole("status").textContent).toContain("Test run succeeded"));
    expect(dryRuns()).toHaveLength(1);
  });

  it("explains a list test that cannot open the flow, and Retry runs it once", async () => {
    fake.detail = () => json(500, { error: RAW });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Test run Alpha 4K alert" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The flow did not open, so the test did not run.");
    expect(document.body.textContent).not.toContain("ECONNREFUSED");
    const again = deferred();
    fake.detail = () => again.promise;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Opening the flow for the test run…"));
    expect(screen.queryByRole("alert")).toBeNull();
    again.resolve(json(200, { flow: fake.flows[0]! }));
    await waitFor(() => expect(topBar().getByRole("status").textContent).toContain("Test run succeeded"));
    expect(dryRuns()).toHaveLength(1);
  });

  it.each([
    [500, "The test did not finish. Try again. If it fails again, check the server log."],
    [503, "The test did not finish. Tantalar is not ready. Wait a moment, then try again."],
    [404, "The test did not finish. The flow no longer exists. Go back to flows."],
  ])("replaces a raw %i error with a safe next step", async (status, text) => {
    fake.dryRun = () => json(status, { error: RAW });
    await openEditor();
    fireEvent.click(testButton());
    expect((await topBar().findByRole("alert")).textContent).toBe(text);
    expect(topBar().getByRole("status").textContent).toBe("");
    expect(document.body.textContent).not.toContain("ECONNREFUSED");
    expect(testButton().disabled).toBe(false);
  });

  it.each([[{}], [{ run: null }], [{ run: { status: "succeeded" } }], [{ run: { status: "other", steps: [] } }]])("does not call the reply %j a success", async body => {
    fake.dryRun = () => json(200, body);
    await openEditor();
    fireEvent.click(testButton());
    expect((await topBar().findByRole("alert")).textContent).toContain("The test did not finish.");
    expect(screen.queryByTestId("flow-run-trace")).toBeNull();
  });

  it("names the failed block, and does not call an unmatched trigger a success", async () => {
    const run = dryRun(fake.flows[0]!, "import-2160p");
    fake.dryRun = () => json(200, { run: { ...run, status: "failed", errorSummary: "bad value", steps: run.steps.map(step => step.stepId === "step2" ? { ...step, status: "failed", error: "bad value" } : step) } });
    await openEditor();
    fireEvent.click(testButton());
    expect((await topBar().findByRole("alert")).textContent).toMatch(/^Test run failed at .+\. Run trace shows the cause\.$/);
    fake.dryRun = () => json(200, { run: { ...run, status: "skipped_no_match" } });
    fireEvent.click(testButton());
    await waitFor(() => expect(topBar().getByRole("status").textContent).toBe("No step ran. The sample does not match the trigger."));
    expect(topBar().queryByRole("alert")).toBeNull();
  });

  it("clears the last trace when a new test starts, so a failure never sits beside an old success", async () => {
    await openEditor();
    fireEvent.click(testButton());
    await screen.findByTestId("flow-run-trace");
    const reply = deferred();
    fake.dryRun = () => reply.promise;
    fireEvent.click(testButton());
    await screen.findByText("Test run in progress");
    expect(screen.queryByTestId("flow-run-trace")).toBeNull();
    reply.resolve(json(500, { error: RAW }));
    await topBar().findByRole("alert");
    expect(screen.queryByTestId("flow-run-trace")).toBeNull();
  });

  it("drops a result when the flow changes during the test", async () => {
    const reply = deferred();
    fake.dryRun = () => reply.promise;
    await openEditor();
    fireEvent.click(testButton());
    await waitFor(() => expect(dryRuns()).toHaveLength(1));
    openAddMenu("Add block to flow");
    fireEvent.click(await menuItem("Wait"));
    reply.resolve(json(200, { run: dryRun(fake.flows[0]!, "import-2160p") }));
    await waitFor(() => expect(topBar().getByRole("status").textContent).toBe("The flow or the sample changed during the test. Test again for a current result."));
    expect(screen.queryByTestId("flow-run-trace")).toBeNull();
  });

  it("clears a result when the sample or the event ID changes", async () => {
    await openEditor();
    fireEvent.click(testButton());
    await waitFor(() => expect(topBar().getByRole("status").textContent).toContain("succeeded"));
    fireEvent.click(screen.getByRole("textbox", { name: "Test sample" }));
    fireEvent.click(await menuItem("Event from the log", "option"));
    expect(topBar().getByRole("status").textContent).toBe("");
    fireEvent.click(testButton());
    expect((await topBar().findByRole("alert")).textContent).toBe("Enter the 36-character ID of an event from the event log.");
    expect(dryRuns()).toHaveLength(1);
    const eventId = "0190a000-0000-7000-8000-000000000001";
    fireEvent.change(screen.getByLabelText("Event ID"), { target: { value: eventId } });
    expect(topBar().queryByRole("alert")).toBeNull();
    fireEvent.click(testButton());
    await screen.findByTestId("flow-run-trace");
    fireEvent.change(screen.getByLabelText("Event ID"), { target: { value: `${eventId.slice(0, -1)}2` } });
    expect(screen.queryByTestId("flow-run-trace")).toBeNull();
    expect(topBar().getByRole("status").textContent).toBe("");
  });

  it("says that the test did not run when the save before it fails", async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText("Flow name"), { target: { value: "Alpha renamed" } });
    fake.nextWrite = { status: 500, body: { error: RAW } };
    fireEvent.click(testButton());
    expect((await topBar().findByRole("alert")).textContent).toBe("The flow was not saved, so the test did not run. Try again. If it fails again, check the server log.");
    expect(document.body.textContent).not.toContain("ECONNREFUSED");
    fake.nextWrite = { status: 422, body: { error: "Flow is not allowed by the server flow policy.", issues: [{ path: "steps[0].thenSteps[1].params.itemKey", message: "is not allowed here" }] } };
    fireEvent.click(testButton());
    expect((await screen.findByTestId("flow-server-error")).textContent).toContain("is not allowed here");
    expect(topBar().getByRole("alert").textContent).toContain("Correct the problems under “Flow not saved”");
    expect(dryRuns()).toHaveLength(0);
    // A later save corrects the problem, so the old message goes.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy());
    expect(topBar().queryByRole("alert")).toBeNull();
  });

  it("keeps a test failure visible after leaving Run trace", async () => {
    const reply = deferred();
    fake.dryRun = () => reply.promise;
    await openEditor();
    fireEvent.click(screen.getByRole("tab", { name: "Run trace" }));
    fireEvent.click(within(screen.getByRole("tabpanel")).getByRole("button", { name: "Test run" }));
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(topBar().getByRole("status").textContent).toContain("Testing with");
    reply.resolve(json(500, { error: RAW }));
    expect((await topBar().findByRole("alert")).textContent).toContain("The test did not finish.");
  });

  it("clears test feedback when opening a trace from History", async () => {
    await openEditor();
    fireEvent.click(topBar().getByRole("button", { name: "Test run" }));
    await screen.findByTestId("flow-run-trace");
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    fireEvent.click((await screen.findAllByRole("button", { name: /Show trace for/ }))[0]!);
    expect(topBar().getByRole("status").textContent).toBe("");
  });

  it("shows the result in Run trace when the test starts there", async () => {
    const reply = deferred();
    fake.dryRun = () => reply.promise;
    await openEditor();
    fireEvent.click(screen.getByRole("tab", { name: "Run trace" }));
    const panel = () => within(screen.getByRole("tabpanel"));
    fireEvent.click(panel().getByRole("button", { name: "Test run" }));
    await waitFor(() => expect(panel().getByRole("status").textContent).toBe("Testing with 2160p import…"));
    expect(topBar().getByRole("status").textContent).toBe("");
    reply.resolve(json(500, { error: RAW }));
    expect((await panel().findByRole("alert")).textContent).toContain("The test did not finish.");
  });
});
