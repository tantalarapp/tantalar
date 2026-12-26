import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventTypes, type EventEnvelope, type FlowCatalog, type FlowListResponse, type FlowRecord, type FlowRunListResponse } from "@tantalar/contracts";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

let kernel: Kernel, address: string, dir: string;
const events: EventEnvelope[] = [];
let unsubscribe: () => void;

interface Session { cookie: string; csrf: string }
let admin: Session, viewer: Session;

async function login(username: string, password: string): Promise<Session> {
  const response = await fetch(`${address}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  return { cookie, csrf: ((await response.json()) as { csrfToken: string }).csrfToken };
}

function call(method: string, path: string, options: { session?: Session; csrf?: boolean | string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.session) headers["cookie"] = options.session.cookie;
  if (options.session && options.csrf !== false && options.csrf !== undefined) headers["x-csrf-token"] = options.csrf === true ? options.session.csrf : options.csrf;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${address}${path}`, { method, headers, ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
}
const adminCall = (method: string, path: string, body?: unknown) => call(method, path, { session: admin, csrf: true, ...(body !== undefined ? { body } : {}) });

const definition = (eventType: string = EventTypes.ImportCompleted, steps: unknown[] = [
  { stepId: "note", type: "action.tantalar.activity.note", params: { message: "Imported {{event.payload.title}}", severity: "info" } },
]) => ({ schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.event", params: { eventType } }, steps });
const httpStep = (host = "hooks.example.com") => ({ stepId: "call", type: "action.http", params: { method: "POST", url: `https://${host}/x`, timeoutMs: 5000, bodyTemplate: "{}" } });
const scriptStep = { stepId: "run", type: "action.script", params: { scriptName: "notify.sh", args: [], timeoutMs: 5000 } };

async function create(body: Record<string, unknown>): Promise<FlowRecord> {
  const response = await adminCall("POST", "/api/v1/flows", body);
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { flow: FlowRecord }).flow;
}

async function auditRows(targetId: string) {
  return kernel.db.selectFrom("audit_log").selectAll().where("targetType", "=", "flow").where("targetId", "=", targetId).orderBy("occurredAt").orderBy("id").execute();
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "tantalar-flows-api-"));
  kernel = await boot({
    skipConfigPlugins: true,
    env: {},
    cliOverrides: {
      server: { port: 0 },
      database: { sqlite: { path: join(dir, "test.db") } },
      plugins: { requiredCapabilities: [] },
      flows: { http: { allowHosts: ["hooks.example.com", "10.20.0.0/16"] }, scripts: { enabled: false, dir: "/srv/should-not-leak/scripts" } },
    },
  } as never);
  await kernel.auth.createUser("flow-admin", "flow-admin-password-1", "admin");
  await kernel.auth.createUser("flow-viewer", "flow-viewer-password-1", "viewer");
  unsubscribe = kernel.bus.subscribe("dev.tantalar.event.flow.", envelope => { events.push(envelope); });
  address = await kernel.listen("127.0.0.1", 0);
  admin = await login("flow-admin", "flow-admin-password-1");
  viewer = await login("flow-viewer", "flow-viewer-password-1");
});

afterAll(async () => {
  unsubscribe?.();
  await kernel?.shutdown();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("flows admin API: auth boundaries", () => {
  it("returns 401 without a session or with an API key, and 403 for viewers, on every route", async () => {
    const flow = await create({ name: "Boundary", definition: definition() });
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/api/v1/flows"], ["GET", "/api/v1/flows/catalog"], ["GET", `/api/v1/flows/${flow.id}`], ["GET", `/api/v1/flows/${flow.id}/runs`],
      ["POST", "/api/v1/flows", { name: "x", definition: definition() }], ["PUT", `/api/v1/flows/${flow.id}`, { name: "x", definition: definition() }],
      ["PATCH", `/api/v1/flows/${flow.id}/enabled`, { enabled: true }], ["DELETE", `/api/v1/flows/${flow.id}`],
    ];
    const { key } = await kernel.auth.createApiKey("flows-key", ["plugins.invoke", "events.read"]);
    for (const [method, path, body] of routes) {
      expect((await call(method, path, { ...(body ? { body } : {}) })).status, `${method} ${path} anonymous`).toBe(401);
      expect((await call(method, path, { session: viewer, csrf: true, ...(body ? { body } : {}) })).status, `${method} ${path} viewer`).toBe(403);
      expect((await call(method, path, { headers: { authorization: `Bearer ${key}` }, ...(body ? { body } : {}) })).status, `${method} ${path} api key`).toBe(401);
      expect((await call(method, path, { headers: { cookie: "tantalar_session=forged" }, ...(body ? { body } : {}) })).status).toBe(401);
    }
    // Nothing changed.
    expect((await adminCall("GET", `/api/v1/flows/${flow.id}`)).status).toBe(200);
  });

  it("refuses every mutation without a valid CSRF token", async () => {
    const flow = await create({ name: "Csrf", definition: definition() });
    const mutations: Array<[string, string, unknown?]> = [
      ["POST", "/api/v1/flows", { name: "x", definition: definition() }], ["PUT", `/api/v1/flows/${flow.id}`, { name: "renamed", definition: definition() }],
      ["PATCH", `/api/v1/flows/${flow.id}/enabled`, { enabled: true }], ["DELETE", `/api/v1/flows/${flow.id}`],
    ];
    const auditBefore = (await auditRows(flow.id)).length;
    for (const [method, path, body] of mutations) {
      for (const csrf of [false, "wrong-token"] as const) {
        const response = await call(method, path, { session: admin, csrf, ...(body ? { body } : {}) });
        expect(response.status, `${method} ${path} csrf=${String(csrf)}`).toBe(403);
        expect(await response.json()).toEqual({ error: "csrf required" });
      }
    }
    const after = ((await (await adminCall("GET", `/api/v1/flows/${flow.id}`)).json()) as { flow: FlowRecord }).flow;
    expect(after).toMatchObject({ name: "Csrf", enabled: false });
    expect((await auditRows(flow.id)).length).toBe(auditBefore);
  });
});

describe("flows admin API: CRUD, audit and events", () => {
  it("creates disabled by default, audits, emits FlowCreated and hides nothing it should not", async () => {
    events.length = 0;
    const flow = await create({ name: "  4K import alert ", description: "Notes 4K imports", definition: definition() });
    expect(flow).toMatchObject({
      name: "4K import alert", description: "Notes 4K imports", enabled: false, schemaVersion: 1, triggerType: "trigger.event",
      triggerDetail: EventTypes.ImportCompleted, blockCount: 2, usesHttp: false, usesScript: false, lastRunAt: null, lastStatus: null,
      metrics7d: { runs: 0, failures: 0, averageDurationMs: null },
    });
    expect(flow.definition).toEqual(definition());
    const [audit] = await auditRows(flow.id);
    expect(audit).toMatchObject({ action: "flow.created", actorUsername: "flow-admin", targetType: "flow" });
    expect(JSON.parse(audit!.detail)).toEqual({ name: "4K import alert", enabled: false, triggerType: "trigger.event", blockCount: 2 });
    expect(events.map(event => [event.type, event.subject, event.payload["flowId"]])).toEqual([[EventTypes.FlowCreated, `flow:${flow.id}`, flow.id]]);
    // The persisted event matches the fanned-out event.
    const logged = await kernel.db.selectFrom("events").selectAll().where("type", "=", EventTypes.FlowCreated).where("subject", "=", `flow:${flow.id}`).execute();
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain("activity.note");
  });

  it("rejects invalid bodies with path-addressed issues and writes nothing", async () => {
    const before = await kernel.db.selectFrom("automation_flows").select(eb => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
    const cases: unknown[] = [
      null,
      { definition: definition() },
      { name: "x".repeat(121), definition: definition() },
      { name: "ok", definition: definition(), extra: 1 },
      { name: "ok", enabled: "yes", definition: definition() },
      { name: "ok", definition: { ...definition(), schemaVersion: 2 } },
      { name: "ok", definition: definition("dev.tantalar.event.unknown") },
      { name: "ok", definition: definition(EventTypes.ImportCompleted, [{ stepId: "n", type: "action.tantalar.activity.note", params: { message: "{{event.__proto__.x}}", severity: "info" } }]) },
    ];
    for (const body of cases) {
      const response = await adminCall("POST", "/api/v1/flows", body);
      expect(response.status, JSON.stringify(body)?.slice(0, 120)).toBe(400);
      const json = await response.json() as { error: string; issues?: unknown[] };
      expect(json.error).toBeTruthy();
    }
    const response = await adminCall("POST", "/api/v1/flows", { name: "ok", definition: { ...definition(), schemaVersion: 2 } });
    expect(((await response.json()) as { issues: Array<{ path: string }> }).issues).toContainEqual({ path: "definition.schemaVersion", message: "must be 1" });
    const after = await kernel.db.selectFrom("automation_flows").select(eb => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(Number(before.n));
  });

  it("rejects URL authority tricks that would place a token in the host", async () => {
    for (const url of ["http:///e{{event.payload.a}}ample.com/hook", "http:///0{{event.payload.a}}a.0.0.1/", "https:////0{{event.payload.a}}7f.0.0.1/"]) {
      const step = { ...httpStep(), params: { ...httpStep().params, url } };
      const response = await adminCall("POST", "/api/v1/flows", { name: "Trick", definition: definition(EventTypes.ImportCompleted, [step]) });
      expect(response.status, url).toBe(400);
      expect(JSON.stringify(await response.json())).toContain("definition.steps[0].params.url");
    }
  });

  it("enforces the server HTTP allowlist and script opt-in on save and enable", async () => {
    const denied = await adminCall("POST", "/api/v1/flows", { name: "Bad host", definition: definition(EventTypes.ImportCompleted, [httpStep("169.254.169.254")]) });
    expect(denied.status).toBe(422);
    expect(JSON.stringify(await denied.json())).toContain("not in flows.http.allowHosts");
    const scripted = await adminCall("POST", "/api/v1/flows", { name: "Script", definition: definition(EventTypes.ImportCompleted, [scriptStep]) });
    expect(scripted.status).toBe(422);
    expect(JSON.stringify(await scripted.json())).toContain("custom scripts are disabled");
    expect((await create({ name: "Allowed host", definition: definition(EventTypes.ImportCompleted, [httpStep()]) })).usesHttp).toBe(true);
    expect((await create({ name: "Allowed CIDR", definition: definition(EventTypes.ImportCompleted, [httpStep("10.20.3.4")]) })).usesHttp).toBe(true);

    // A flow stored under a wider policy cannot be switched on now.
    const id = "legacy-script-flow";
    const now = new Date().toISOString();
    await kernel.db.insertInto("automation_flows").values({ id, name: "Legacy script", description: "", enabled: 0, schemaVersion: 1, triggerType: "trigger.event",
      triggerKey: EventTypes.ImportCompleted, definitionJson: JSON.stringify(definition(EventTypes.ImportCompleted, [scriptStep])), createdBy: null,
      createdAt: now, updatedAt: now, lastRunAt: null, lastStatus: null }).execute();
    expect((await adminCall("PATCH", `/api/v1/flows/${id}/enabled`, { enabled: true })).status).toBe(422);
    expect((await adminCall("PATCH", `/api/v1/flows/${id}/enabled`, { enabled: false })).status).toBe(200);
    expect((await adminCall("DELETE", `/api/v1/flows/${id}`)).status).toBe(200);
  });

  it("updates, toggles and deletes with audit rows, events and cascaded runs", async () => {
    const flow = await create({ name: "Lifecycle", definition: definition() });
    events.length = 0;
    const updated = await adminCall("PUT", `/api/v1/flows/${flow.id}`, {
      name: "Lifecycle v2", description: "now scheduled",
      definition: { schemaVersion: 1, trigger: { stepId: "tick", type: "trigger.schedule", params: { schedule: "every 15m" } }, steps: [] },
    });
    expect(updated.status).toBe(200);
    const v2 = ((await updated.json()) as { flow: FlowRecord }).flow;
    expect(v2).toMatchObject({ name: "Lifecycle v2", triggerType: "trigger.schedule", triggerDetail: "every 15m", enabled: false, createdAt: flow.createdAt });
    expect((await kernel.db.selectFrom("automation_flows").select(["triggerType", "triggerKey"]).where("id", "=", flow.id).executeTakeFirstOrThrow()))
      .toEqual({ triggerType: "trigger.schedule", triggerKey: "every 15m" });

    const toggled = await adminCall("PATCH", `/api/v1/flows/${flow.id}/enabled`, { enabled: true });
    expect(((await toggled.json()) as { flow: FlowRecord }).flow.enabled).toBe(true);
    expect((await adminCall("PATCH", `/api/v1/flows/${flow.id}/enabled`, { enabled: "true" })).status).toBe(400);
    expect((await adminCall("PATCH", `/api/v1/flows/${flow.id}/enabled`, { enabled: true, name: "x" })).status).toBe(400);
    // PUT without `enabled` keeps the current state.
    const kept = await adminCall("PUT", `/api/v1/flows/${flow.id}`, { name: "Lifecycle v3", definition: definition() });
    expect(((await kept.json()) as { flow: FlowRecord }).flow.enabled).toBe(true);

    await kernel.db.insertInto("automation_flow_runs").values({ id: "run-cascade", flowId: flow.id, correlationId: "c", causationId: null, triggerEventId: null,
      mode: "live", status: "succeeded", startedAt: new Date().toISOString(), finishedAt: null, durationMs: 3, stepsJson: "[]", errorSummary: null }).execute();
    const deleted = await adminCall("DELETE", `/api/v1/flows/${flow.id}`);
    expect(await deleted.json()).toEqual({ deleted: true, id: flow.id });
    expect((await adminCall("GET", `/api/v1/flows/${flow.id}`)).status).toBe(404);
    expect(await kernel.db.selectFrom("automation_flow_runs").selectAll().where("flowId", "=", flow.id).execute()).toEqual([]);

    expect((await auditRows(flow.id)).map(row => row.action)).toEqual(["flow.created", "flow.updated", "flow.toggled", "flow.updated", "flow.deleted"]);
    expect(events.map(event => event.type)).toEqual([EventTypes.FlowUpdated, EventTypes.FlowUpdated, EventTypes.FlowUpdated, EventTypes.FlowDeleted]);
    expect(events[1]!.payload).toMatchObject({ flowId: flow.id, enabled: true, previous: false });
  });

  it("returns 404 for unknown flows on every id route", async () => {
    for (const [method, path, body] of [
      ["GET", "/api/v1/flows/missing"], ["GET", "/api/v1/flows/missing/runs"], ["PUT", "/api/v1/flows/missing", { name: "x", definition: definition() }],
      ["PATCH", "/api/v1/flows/missing/enabled", { enabled: false }], ["DELETE", "/api/v1/flows/missing"],
    ] as Array<[string, string, unknown?]>) {
      expect((await adminCall(method, path, body)).status, `${method} ${path}`).toBe(404);
    }
  });
});

describe("flows admin API: list, metrics, runs and catalog", () => {
  let ids: Record<string, string>;
  beforeAll(async () => {
    await kernel.db.deleteFrom("automation_flows").execute();
    ids = {};
    ids["alpha"] = (await create({ name: "Alpha 4K alert", definition: definition(EventTypes.ImportCompleted), enabled: true })).id;
    ids["bravo"] = (await create({ name: "Bravo VPN guard", definition: definition(EventTypes.TunnelHealthChanged) })).id;
    ids["charlie"] = (await create({ name: "charlie webhook", description: "uses http_100%", definition: definition(EventTypes.DownloadFailed, [httpStep()]) })).id;
    ids["delta"] = (await create({ name: "Delta nightly", definition: { schemaVersion: 1, trigger: { stepId: "t", type: "trigger.schedule", params: { schedule: "daily 03:00" } }, steps: [] } })).id;
    const now = Date.now();
    const run = (id: string, flowId: string, ageDays: number, status: string, durationMs: number | null) => ({
      id, flowId, correlationId: `c-${id}`, causationId: null, triggerEventId: null, mode: "live", status,
      startedAt: new Date(now - ageDays * 86_400_000).toISOString(), finishedAt: null, durationMs,
      stepsJson: JSON.stringify([{ stepId: "note", type: "action.tantalar.activity.note", status: "ok", startedAt: "x", durationMs: 1 }]), errorSummary: status === "failed" ? "boom" : null,
    });
    await kernel.db.insertInto("automation_flow_runs").values([
      run("r1", ids["alpha"]!, 1, "succeeded", 10), run("r2", ids["alpha"]!, 2, "failed", 30), run("r3", ids["alpha"]!, 3, "running", null),
      run("r4", ids["alpha"]!, 8, "succeeded", 1000), run("r5", ids["bravo"]!, 0.5, "succeeded", 7),
    ]).execute();
  });

  const list = async (query = "") => {
    const response = await adminCall("GET", `/api/v1/flows${query}`);
    expect(response.status).toBe(200);
    return response.json() as Promise<FlowListResponse>;
  };

  it("lists with total count, pagination, sort and 7-day metrics without definitions", async () => {
    const all = await list("?sort=name&dir=asc");
    expect(all.total).toBe(4);
    expect(all.flows.map(flow => flow.name)).toEqual(["Alpha 4K alert", "Bravo VPN guard", "charlie webhook", "Delta nightly"]);
    expect(all.flows[0]).not.toHaveProperty("definition");
    expect(all.flows[0]!.metrics7d).toEqual({ runs: 3, failures: 1, averageDurationMs: 20 });
    expect(all.flows[1]!.metrics7d).toEqual({ runs: 1, failures: 0, averageDurationMs: 7 });
    expect(all.flows[3]!.metrics7d).toEqual({ runs: 0, failures: 0, averageDurationMs: null });
    expect((await list("?sort=name&dir=desc")).flows[0]!.name).toBe("Delta nightly");
    // The list sorts by the live 7-day run count.
    expect((await list("?sort=runs7d&dir=desc")).flows.slice(0, 2).map(flow => flow.name)).toEqual(["Alpha 4K alert", "Bravo VPN guard"]);
    expect((await list("?sort=runs7d&dir=asc")).flows.slice(2).map(flow => flow.name)).toEqual(["Bravo VPN guard", "Alpha 4K alert"]);
    const page2 = await list("?sort=name&dir=asc&page=2&pageSize=3");
    expect(page2).toMatchObject({ page: 2, pageSize: 3, total: 4, totalPages: 2 });
    expect(page2.flows.map(flow => flow.name)).toEqual(["Delta nightly"]);
    expect((await list("?pageSize=100")).pageSize).toBe(100);
    expect((await list("?page=100000")).flows).toEqual([]);
  });

  it("rejects invalid or overflowing paging values with 400", async () => {
    for (const query of ["page=1e30", "page=0", "page=-4", "page=100001", "page=abc", "page=1.5", "pageSize=0", "pageSize=101", "pageSize=1e3", "page=99999999999999999999"]) {
      expect((await adminCall("GET", `/api/v1/flows?${query}`)).status, query).toBe(400);
      expect((await adminCall("GET", `/api/v1/flows/${ids["alpha"]}/runs?${query}`)).status, query).toBe(400);
    }
  });

  it("searches name, description and trigger, and filters by status and kind", async () => {
    expect((await list("?search=vpn")).flows.map(flow => flow.name)).toEqual(["Bravo VPN guard"]);
    expect((await list("?search=download.failed")).flows.map(flow => flow.name)).toEqual(["charlie webhook"]);
    expect((await list("?search=daily")).flows.map(flow => flow.name)).toEqual(["Delta nightly"]);
    expect((await list("?search=100%25")).flows.map(flow => flow.name)).toEqual(["charlie webhook"]);
    expect((await list("?search=%25")).total).toBe(1); // "%" is literal, not a wildcard
    expect((await list("?search=_")).total).toBe(1); // "_" is literal too
    expect((await list("?status=enabled")).flows.map(flow => flow.name)).toEqual(["Alpha 4K alert"]);
    expect((await list("?status=paused")).total).toBe(3);
    expect((await list("?kind=http")).flows.map(flow => flow.name)).toEqual(["charlie webhook"]);
    expect((await list("?kind=script")).total).toBe(0);
    expect((await list("?kind=builtin&sort=name&dir=asc")).flows.map(flow => flow.name)).toEqual(["Alpha 4K alert", "Bravo VPN guard", "Delta nightly"]);
    expect((await list("?status=bogus&kind=bogus&sort=bogus")).total).toBe(4);
  });

  it("pages run history newest first with step traces", async () => {
    const response = await adminCall("GET", `/api/v1/flows/${ids["alpha"]}/runs?pageSize=2`);
    const body = await response.json() as FlowRunListResponse;
    expect(body).toMatchObject({ total: 4, page: 1, pageSize: 2, totalPages: 2 });
    expect(body.runs.map(run => run.id)).toEqual(["r1", "r2"]);
    expect(body.runs[1]).toMatchObject({ status: "failed", errorSummary: "boom", durationMs: 30, mode: "live" });
    expect(body.runs[0]!.steps[0]).toMatchObject({ stepId: "note", status: "ok" });
    const second = await (await adminCall("GET", `/api/v1/flows/${ids["alpha"]}/runs?page=2&pageSize=2`)).json() as FlowRunListResponse;
    expect(second.runs.map(run => run.id)).toEqual(["r3", "r4"]);
  });

  it("returns the catalog with read-only policy status and no secrets or paths", async () => {
    const response = await adminCall("GET", "/api/v1/flows/catalog");
    expect(response.status).toBe(200);
    const catalog = await response.json() as FlowCatalog;
    expect(catalog.schemaVersion).toBe(1);
    expect(catalog.limits).toMatchObject({ maxBlocks: 20, maxIfDepth: 1, delaySeconds: { min: 1, max: 300 } });
    expect(catalog.eventTypes).toContain(EventTypes.ImportCompleted);
    expect(catalog.blocks.map(block => block.type)).toEqual([
      "trigger.event", "trigger.schedule", "logic.if", "logic.delay",
      "action.tantalar.library.rescan", "action.tantalar.metadata.refresh", "action.tantalar.downloads.pause",
      "action.tantalar.downloads.resume", "action.tantalar.webhook.send", "action.tantalar.activity.note", "action.http", "action.script",
    ]);
    expect(catalog.policy).toEqual({ http: { enabled: true, allowHosts: ["hooks.example.com", "10.20.0.0/16"] }, scripts: { enabled: false, availableScripts: [] } });
    expect(catalog.blocks.find(block => block.type === "action.script")?.available).toBe(false);
    expect(catalog.blocks.find(block => block.type === "action.http")?.available).toBe(true);
    expect(JSON.stringify(catalog)).not.toContain("should-not-leak");
  });
});
