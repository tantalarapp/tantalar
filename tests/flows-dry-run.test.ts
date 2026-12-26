import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import { EventTypes, type EventEnvelope, type FlowListResponse, type FlowRecord, type FlowRunListResponse, type FlowRunRecord } from "@tantalar/contracts";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { EventBus } from "../apps/server/src/events.js";
import { FlowStore, parseFlowInput, SECURE_FLOWS_POLICY } from "../apps/server/src/flows.js";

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

function call(method: string, path: string, options: { session?: Session; csrf?: boolean; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.session) headers["cookie"] = options.session.cookie;
  if (options.session && options.csrf) headers["x-csrf-token"] = options.session.csrf;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${address}${path}`, { method, headers, ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
}
const adminCall = (method: string, path: string, body?: unknown) => call(method, path, { session: admin, csrf: true, ...(body !== undefined ? { body } : {}) });

async function create(body: Record<string, unknown>): Promise<FlowRecord> {
  const response = await adminCall("POST", "/api/v1/flows", body);
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { flow: FlowRecord }).flow;
}

async function dryRun(flowId: string, body: unknown): Promise<FlowRunRecord> {
  const response = await adminCall("POST", `/api/v1/flows/${flowId}/dry-run`, body);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { run: FlowRunRecord }).run;
}

const importFlow = {
  schemaVersion: 1,
  trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted, filters: [{ left: "{{event.payload.itemKey}}", operator: "exists" }] } },
  steps: [
    {
      stepId: "is4k", type: "logic.if", params: { left: "{{event.payload.quality}}", operator: "eq", right: "2160p" },
      thenSteps: [
        { stepId: "rescan", type: "action.tantalar.library.rescan", params: { libraryId: "{{event.payload.libraryId}}" } },
        { stepId: "call", type: "action.http", params: { method: "POST", url: "https://hooks.example.com/4k/{{event.payload.itemKey}}", timeoutMs: 5000, bodyTemplate: "{\"title\":\"{{event.payload.title}}\",\"upgraded\":{{event.payload.upgraded}}}" } },
        { stepId: "wait", type: "logic.delay", params: { seconds: 300 } },
      ],
      otherwiseSteps: [{ stepId: "pause", type: "action.tantalar.downloads.pause", params: { clients: "all" } }],
    },
    { stepId: "note", type: "action.tantalar.activity.note", params: { message: "Imported {{event.payload.title}} [{{step.is4k.branch}}]", severity: "info" } },
  ],
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "tantalar-flows-dry-run-"));
  kernel = await boot({
    skipConfigPlugins: true,
    env: {},
    cliOverrides: {
      server: { port: 0 },
      database: { sqlite: { path: join(dir, "test.db") } },
      plugins: { requiredCapabilities: [] },
      flows: { http: { allowHosts: ["hooks.example.com"] }, scripts: { enabled: false } },
    },
  } as never);
  await kernel.auth.createUser("dry-admin", "dry-admin-password-1", "admin");
  await kernel.auth.createUser("dry-viewer", "dry-viewer-password-1", "viewer");
  unsubscribe = kernel.bus.subscribe("dev.tantalar.event.", envelope => { events.push(envelope); });
  address = await kernel.listen("127.0.0.1", 0);
  admin = await login("dry-admin", "dry-admin-password-1");
  viewer = await login("dry-viewer", "dry-viewer-password-1");
});

afterAll(async () => {
  unsubscribe?.();
  await kernel?.shutdown();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("POST /api/v1/flows/:id/dry-run: guards and input", () => {
  it("requires an admin session and the CSRF token", async () => {
    const flow = await create({ name: "Guarded", definition: importFlow });
    const path = `/api/v1/flows/${flow.id}/dry-run`;
    const body = { sample: "import-2160p" };
    expect((await call("POST", path, { body })).status).toBe(401);
    expect((await call("POST", path, { body, headers: { authorization: "Bearer not-a-session" } })).status).toBe(401);
    expect((await call("POST", path, { session: viewer, csrf: true, body })).status).toBe(403);
    expect((await call("POST", path, { session: admin, csrf: false, body })).status).toBe(403);
    expect((await call("POST", path, { session: admin, csrf: false, body, headers: { "x-csrf-token": "wrong" } })).status).toBe(403);
    expect((await call("POST", path, { session: admin, csrf: true, body })).status).toBe(200);
  });

  it("validates the body strictly and returns 404 for unknown flows and events", async () => {
    const flow = await create({ name: "Inputs", definition: importFlow });
    const path = `/api/v1/flows/${flow.id}/dry-run`;
    for (const body of [{}, { sample: "import-720p" }, { sample: "import-2160p", eventId: randomUUID() }, { eventId: "not-a-uuid" }, { sample: "import-2160p", extra: 1 }, []]) {
      expect((await adminCall("POST", path, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await adminCall("POST", `/api/v1/flows/${randomUUID()}/dry-run`, { sample: "import-2160p" })).status).toBe(404);
    const missingEvent = await adminCall("POST", path, { eventId: randomUUID() });
    expect(missingEvent.status).toBe(404);
    expect(await missingEvent.json()).toEqual({ error: "Event not found." });
  });
});

describe("POST /api/v1/flows/:id/dry-run: evaluation", () => {
  it("renders the Then branch for the 2160p sample with zero live side effects", async () => {
    const flow = await create({ name: "4K dry run", enabled: true, definition: importFlow });
    const before = events.length;
    const run = await dryRun(flow.id, { sample: "import-2160p" });

    expect(run).toMatchObject({ flowId: flow.id, mode: "dry_run", status: "succeeded", triggerEventId: null, causationId: null, errorSummary: null });
    const byId = Object.fromEntries(run.steps.map(step => [step.stepId, step]));
    expect(run.steps.map(step => [step.stepId, step.status])).toEqual([
      ["trigger", "dry_ok"], ["is4k", "dry_ok"], ["rescan", "dry_ok"], ["call", "dry_ok"], ["wait", "dry_ok"], ["pause", "skipped"], ["note", "dry_ok"],
    ]);
    expect(byId["is4k"]!.branch).toBe("then");
    expect(byId["rescan"]!.rendered).toEqual({ libraryId: "sample-2160p-library" });
    expect(byId["call"]!.rendered!["url"]).toBe("https://hooks.example.com/4k/movie%3Asample-2160p");
    expect(JSON.parse(byId["call"]!.rendered!["body"] as string)).toEqual({ title: "Sample \"Quoted\" Movie\nDirector's Cut", upgraded: false });
    expect(byId["wait"]!.rendered).toEqual({ seconds: 300, note: "dry run: the delay was not waited" });
    expect(byId["wait"]!.durationMs).toBeLessThan(1000);
    expect(byId["note"]!.rendered).toEqual({ message: "Imported Sample \"Quoted\" Movie\nDirector's Cut [then]", severity: "info" });

    // Zero side effects: no events, no last-run change; only the dry_run row.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(events.slice(before)).toEqual([]);
    const after = await (await adminCall("GET", `/api/v1/flows/${flow.id}`)).json() as { flow: FlowRecord };
    expect(after.flow.lastRunAt).toBeNull();
    expect(after.flow.lastStatus).toBeNull();
    expect(after.flow.metrics7d.runs).toBe(0);
    const runs = await (await adminCall("GET", `/api/v1/flows/${flow.id}/runs`)).json() as FlowRunListResponse;
    expect(runs.runs.map(entry => [entry.id, entry.mode])).toEqual([[run.id, "dry_run"]]);
  });

  it("reports runtime policy denial in the trace without running anything", async () => {
    const definition = {
      schemaVersion: 1,
      trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.DownloadFailed } },
      steps: [{ stepId: "call", type: "action.http", params: { method: "GET", url: "https://hooks.example.com/x?item={{event.payload.itemKey}}", timeoutMs: 5000 } }],
    };
    const flow = await create({ name: "Policy", definition });
    // Simulate an imported flow that names a host this server does not allow.
    await kernel.db.updateTable("automation_flows")
      .set({ definitionJson: JSON.stringify({ ...definition, steps: [{ ...definition.steps[0], params: { ...definition.steps[0]!.params, url: "https://evil.example.net/x" } }] }) })
      .where("id", "=", flow.id).execute();
    const run = await dryRun(flow.id, { sample: "download-failed" });
    expect(run.status).toBe("failed");
    expect(run.steps[1]).toMatchObject({ status: "failed" });
    expect(run.steps[1]!.error).toMatch(/^policy_denied: host 'evil.example.net'/);
  });

  it("uses a historical event by eventId and takes the Otherwise branch", async () => {
    const flow = await create({ name: "History", definition: importFlow });
    const stored = await kernel.bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: { itemKey: "movie-9", quality: "1080p", title: "Heat" } });
    const run = await dryRun(flow.id, { eventId: stored.eventId });
    expect(run.triggerEventId).toBe(stored.eventId);
    expect(run.causationId).toBe(stored.eventId);
    expect(run.steps.map(step => [step.stepId, step.status])).toEqual([
      ["trigger", "dry_ok"], ["is4k", "dry_ok"], ["pause", "dry_ok"], ["rescan", "skipped"], ["call", "skipped"], ["wait", "skipped"], ["note", "dry_ok"],
    ]);
    expect(run.steps.find(step => step.stepId === "note")!.rendered!["message"]).toBe("Imported Heat [otherwise]");
  });

  it("skips the steps when the sample does not match the trigger", async () => {
    const flow = await create({ name: "Mismatch", definition: importFlow });
    const run = await dryRun(flow.id, { sample: "tunnel-down" });
    // No step ran, so the run is not a success.
    expect(run.status).toBe("skipped_no_match");
    expect(run.steps[0]).toMatchObject({ status: "skipped", error: "event type does not match the trigger" });
    expect(run.steps.slice(1).every(step => step.status === "skipped")).toBe(true);
  });

  it("evaluates schedule flows with the schedule-tick sample", async () => {
    const flow = await create({
      name: "Tick",
      definition: {
        schemaVersion: 1,
        trigger: { stepId: "tick", type: "trigger.schedule", params: { schedule: "daily 03:30" } },
        steps: [{ stepId: "note", type: "action.tantalar.activity.note", params: { message: "tick {{event.payload.schedule}} {{event.payload.absent}}", severity: "warning" } }],
      },
    });
    const run = await dryRun(flow.id, { sample: "schedule-tick" });
    expect(run.steps.map(step => step.status)).toEqual(["dry_ok", "dry_ok"]);
    expect(run.steps[1]!.rendered).toEqual({ message: "tick daily 03:30 ", severity: "warning", missingTokens: ["event.payload.absent"] });
  });
});

describe("live event trigger through the kernel", () => {
  it("runs an enabled flow after an event commits", async () => {
    const flow = await create({
      name: "Live note",
      enabled: true,
      definition: {
        schemaVersion: 1,
        trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.MovieAdded } },
        steps: [{ stepId: "note", type: "action.tantalar.activity.note", params: { message: "Added {{event.payload.title}}", severity: "info" } }],
      },
    });
    const trigger = await kernel.bus.publish({ type: EventTypes.MovieAdded, producer: "test", payload: { title: "Alien" } });
    let runs: FlowRunRecord[] = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      runs = ((await (await adminCall("GET", `/api/v1/flows/${flow.id}/runs`)).json()) as FlowRunListResponse).runs;
      if (runs[0]?.status && runs[0].status !== "running") break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(runs[0]).toMatchObject({ mode: "live", status: "succeeded", triggerEventId: trigger.eventId });
    const noteEvent = events.find(event => event.type === EventTypes.FlowActivityNote && event.payload["flowId"] === flow.id)!;
    expect(noteEvent).toMatchObject({ causationId: trigger.eventId, payload: { message: "Added Alien" } });
    expect(events.some(event => event.type === EventTypes.FlowRunCompleted && event.payload["flowId"] === flow.id)).toBe(true);
  });
});

// ---- lastRunAt sort parity -------------------------------------------------

const postgresUrl = process.env.TEST_POSTGRES_URL;

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !postgresUrl)(`lastRunAt sort puts never-run flows last (${dialect})`, () => {
    let db: Kysely<Db>, root: Kysely<Db> | undefined, directory: string;
    const database = `tantalar_flows_sort_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    beforeAll(async () => {
      directory = await mkdtemp(join(tmpdir(), "tantalar-flows-sort-"));
      if (dialect === "postgres") {
        // A fresh database per run, so that tables of another test file cannot interfere.
        root = await openDatabase({ dialect, postgresUrl });
        await sql.raw(`CREATE DATABASE ${database}`).execute(root);
        const url = new URL(postgresUrl!);
        url.pathname = `/${database}`;
        db = await openDatabase({ dialect, postgresUrl: url.toString() });
      } else db = await openDatabase({ dialect, sqlitePath: join(directory, "test.db") });
      await migrate(db);
    });
    afterAll(async () => {
      await db?.destroy();
      if (root) {
        await sql.raw(`DROP DATABASE IF EXISTS ${database}`).execute(root);
        await root.destroy();
      }
      await rm(directory, { recursive: true, force: true });
    });

    it("orders NULL last for both directions", async () => {
      const store = new FlowStore(db, new EventBus(db), SECURE_FLOWS_POLICY);
      const actor = { userId: "u", username: "admin" };
      const definition = { schemaVersion: 1, trigger: { stepId: "t", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } }, steps: [] };
      const ids: Record<string, string> = {};
      for (const name of ["never-a", "old", "new", "never-b"]) ids[name] = (await store.create(parseFlowInput({ name, definition }), actor)).id;
      await db.updateTable("automation_flows").set({ lastRunAt: "2026-01-01T00:00:00.000Z", lastStatus: "succeeded" }).where("id", "=", ids["old"]!).execute();
      await db.updateTable("automation_flows").set({ lastRunAt: "2026-06-01T00:00:00.000Z", lastStatus: "failed" }).where("id", "=", ids["new"]!).execute();
      const names = async (dir: "asc" | "desc") => ((await store.list({ sort: "lastRunAt", dir })) as FlowListResponse).flows.map(flow => flow.name);
      expect((await names("asc")).slice(0, 2)).toEqual(["old", "new"]);
      expect((await names("asc")).slice(2).sort()).toEqual(["never-a", "never-b"]);
      expect((await names("desc")).slice(0, 2)).toEqual(["new", "old"]);
      expect((await names("desc")).slice(2).sort()).toEqual(["never-a", "never-b"]);
    });
  });
}
