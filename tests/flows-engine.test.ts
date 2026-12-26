import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { EventTypes, uuidv7, type EventEnvelope, type FlowRunRecord } from "@tantalar/contracts";
import type { FlowsPolicy } from "@tantalar/config";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { mkdir } from "node:fs/promises";
import { LibraryService } from "../apps/server/src/library.js";
import { EventBus } from "../apps/server/src/events.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { FlowStore, SECURE_FLOWS_POLICY, type FlowActor } from "../apps/server/src/flows.js";
import { FLOWS_PLUGIN_ID, FlowEngine, type FlowEngineOptions, type HttpActionExecutor, type FlowHttpRequest } from "../apps/server/src/flow-engine.js";
import { createCoreFlowActions } from "../apps/server/src/flow-actions.js";

const actor: FlowActor = { userId: "u-admin", username: "admin" };

interface Deferred { promise: Promise<void>; resolve: () => void }
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
};

interface Env {
  dir: string;
  db: Kysely<Db>;
  bus: EventBus;
  scheduler: Scheduler;
  store: FlowStore;
  engine: FlowEngine;
  container: ServiceContainer;
  events: EventEnvelope[];
  rescans: Array<{ libraryId: string; correlationId?: string }>;
  rescanGate: { wait?: Promise<void>; hang?: boolean };
  jobs: Array<{ jobId: string; providerPluginId: string; providerJobId: string; state: string }>;
  clientCalls: Array<{ pluginId: string; operation: string; downloadId: unknown }>;
}

let env: Env;

async function setup(options: { policy?: FlowsPolicy; engine?: Partial<FlowEngineOptions> } = {}): Promise<Env> {
  const dir = await mkdtemp(join(tmpdir(), "tantalar-flows-engine-"));
  const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  const bus = new EventBus(db);
  const scheduler = new Scheduler(db, 60_000, bus);
  const policy = options.policy ?? SECURE_FLOWS_POLICY;
  const store = new FlowStore(db, bus, policy);
  const container = new ServiceContainer();
  const events: EventEnvelope[] = [];
  bus.subscribe("", envelope => { events.push(envelope); });
  const rescans: Env["rescans"] = [];
  const rescanGate: Env["rescanGate"] = {};
  const jobs: Env["jobs"] = [
    { jobId: "j1", providerPluginId: "dev.tantalar.plugin.torrent-native", providerJobId: "t1", state: "downloading" },
    { jobId: "j2", providerPluginId: "dev.tantalar.plugin.usenet-native", providerJobId: "u1", state: "downloading" },
    { jobId: "j3", providerPluginId: "dev.tantalar.plugin.torrent-native", providerJobId: "t2", state: "completed" },
  ];
  const clientCalls: Env["clientCalls"] = [];
  for (const pluginId of ["dev.tantalar.plugin.torrent-native", "dev.tantalar.plugin.usenet-native"]) {
    container.register({
      pluginId,
      capability: "dev.tantalar.capability.download-client",
      invoke: async (operation, payload) => { clientCalls.push({ pluginId, operation, downloadId: payload.downloadId }); return {}; },
    });
  }
  const actions = createCoreFlowActions({
    db,
    container,
    library: {
      rescan: async (libraryId: string, context?: string | { correlationId?: string }) => {
        const correlationId = typeof context === "string" ? context : context?.correlationId;
        rescans.push({ libraryId, ...(correlationId ? { correlationId } : {}) });
        if (rescanGate.hang) await new Promise(() => undefined);
        if (rescanGate.wait) await rescanGate.wait;
        return { checked: 2, discovered: 1, missingRemoved: 0, skipped: 0, errors: [] } as never;
      },
    },
    downloadJobs: {
      list: async () => jobs as never,
      updateProgress: async (jobId: string, patch: { state?: string }) => {
        const job = jobs.find(entry => entry.jobId === jobId)!;
        if (patch.state) job.state = patch.state;
        return job as never;
      },
    } as never,
  });
  const engine = new FlowEngine({ db, bus, scheduler, policy, actions, log: { warn: () => undefined }, ...options.engine });
  await engine.start();
  return { dir, db, bus, scheduler, store, engine, container, events, rescans, rescanGate, jobs, clientCalls };
}

async function teardown(current: Env | undefined) {
  if (!current) return;
  await current.engine.stop().catch(() => undefined);
  await current.db.destroy();
  await rm(current.dir, { recursive: true, force: true });
}

beforeEach(async () => { env = await setup(); });
afterEach(async () => { await teardown(env); });

const eventFlow = (eventType: string, steps: unknown[], filters?: unknown[]) => ({
  schemaVersion: 1 as const,
  trigger: { stepId: "trigger", type: "trigger.event", params: { eventType, ...(filters ? { filters } : {}) } },
  steps,
});
const note = (stepId: string, message: string) => ({ stepId, type: "action.tantalar.activity.note", params: { message, severity: "info" } });

async function createFlow(name: string, definition: unknown, enabled = true) {
  const { parseFlowInput } = await import("../apps/server/src/flows.js");
  const flow = await env.store.create(parseFlowInput({ name, enabled, definition }), actor);
  await env.engine.idle();
  return flow;
}

/** Insert a flow row directly, as a backup import or older policy would leave it. */
async function insertFlowRow(definition: Record<string, unknown>, enabled = true) {
  const id = uuidv7();
  const now = new Date().toISOString();
  const trigger = definition["trigger"] as { type: string; params: { eventType?: string; schedule?: string } };
  await env.db.insertInto("automation_flows").values({
    id, name: `Imported ${id.slice(-4)}`, description: "", enabled: enabled ? 1 : 0, schemaVersion: 1,
    triggerType: trigger.type, triggerKey: trigger.params.eventType ?? trigger.params.schedule ?? "",
    definitionJson: JSON.stringify(definition), createdBy: null, createdAt: now, updatedAt: now, lastRunAt: null, lastStatus: null,
  }).execute();
  return id;
}

async function runsOf(flowId: string): Promise<FlowRunRecord[]> {
  return (await env.store.runs(flowId, { pageSize: 100 })).runs;
}

async function publish(type: string, payload: Record<string, unknown>, extra: { correlationId?: string; metadata?: Record<string, unknown> } = {}) {
  const envelope = await env.bus.publish({ type, producer: "test", payload, ...extra });
  await env.engine.idle();
  return envelope;
}

describe("event trigger → branch → built-in action", () => {
  const definition = eventFlow(EventTypes.ImportCompleted, [
    {
      stepId: "is4k", type: "logic.if", params: { left: "{{event.payload.quality}}", operator: "eq", right: "2160p" },
      thenSteps: [
        { stepId: "rescan", type: "action.tantalar.library.rescan", params: { libraryId: "{{event.payload.libraryId}}" } },
        note("announce", "4K import: {{event.payload.title}} ({{step.rescan.discovered}} new)"),
      ],
      otherwiseSteps: [{ stepId: "pause", type: "action.tantalar.downloads.pause", params: { clients: "torrent-native" } }],
    },
  ], [{ left: "{{event.payload.quality}}", operator: "exists" }]);

  it("runs the Then branch, emits run events with correlation, causation and flowChain, and records the trace", async () => {
    const flow = await createFlow("4K import", definition);
    const trigger = await publish(EventTypes.ImportCompleted, { quality: "2160p", libraryId: "lib-4k", title: "Dune \"Part\" Two" }, { correlationId: "corr-1" });

    expect(env.rescans).toEqual([{ libraryId: "lib-4k", correlationId: "corr-1" }]);
    const own = env.events.filter(event => event.producer === FLOWS_PLUGIN_ID);
    expect(own.map(event => event.type)).toEqual([EventTypes.FlowRunStarted, EventTypes.FlowActivityNote, EventTypes.FlowRunCompleted]);
    for (const event of own) {
      expect(event.correlationId).toBe("corr-1");
      expect(event.causationId).toBe(trigger.eventId);
      expect(event.metadata?.["flowChain"]).toEqual([{ flowId: flow.id, depth: 1 }]);
    }
    expect(own[1]!.payload).toMatchObject({ flowId: flow.id, stepId: "announce", message: "4K import: Dune \"Part\" Two (1 new)", severity: "info" });

    const [run] = await runsOf(flow.id);
    expect(run).toMatchObject({ mode: "live", status: "succeeded", triggerEventId: trigger.eventId, causationId: trigger.eventId, correlationId: "corr-1" });
    expect(run!.steps.map(step => [step.stepId, step.status])).toEqual([
      ["trigger", "ok"], ["is4k", "ok"], ["rescan", "ok"], ["announce", "ok"], ["pause", "skipped"],
    ]);
    expect(run!.steps[1]!.branch).toBe("then");
    const record = await env.store.get(flow.id);
    expect(record.lastStatus).toBe("succeeded");
    expect(record.lastRunAt).toBe(run!.startedAt);
    expect(env.clientCalls).toEqual([]);
  });

  it("runs the Otherwise branch, and never starts a run when the trigger filters do not match", async () => {
    const flow = await createFlow("4K import", definition);
    await publish(EventTypes.ImportCompleted, { quality: "1080p", libraryId: "lib" });
    expect(env.rescans).toEqual([]);
    expect(env.clientCalls).toEqual([{ pluginId: "dev.tantalar.plugin.torrent-native", operation: "pause", downloadId: "t1" }]);
    expect(env.jobs.find(job => job.jobId === "j1")!.state).toBe("paused");
    expect(env.jobs.find(job => job.jobId === "j2")!.state).toBe("downloading");
    const [run] = await runsOf(flow.id);
    expect(run!.steps.find(step => step.stepId === "is4k")!.branch).toBe("otherwise");
    expect(run!.steps.find(step => step.stepId === "pause")!.output).toMatchObject({ changed: 1, failed: 0 });

    await publish(EventTypes.ImportCompleted, { libraryId: "lib" });
    await publish(EventTypes.ImportFailed, { quality: "2160p" });
    expect(await runsOf(flow.id)).toHaveLength(1);
  });

  it("does not run paused flows", async () => {
    const flow = await createFlow("Paused", definition, false);
    await publish(EventTypes.ImportCompleted, { quality: "2160p", libraryId: "lib" });
    expect(await runsOf(flow.id)).toHaveLength(0);
  });

  it("resumes all clients and skips muted steps", async () => {
    env.jobs.forEach(job => { if (job.state === "downloading") job.state = "paused"; });
    const flow = await createFlow("Resume", eventFlow(EventTypes.TunnelHealthChanged, [
      { ...note("muted", "never"), muted: true },
      { stepId: "resume", type: "action.tantalar.downloads.resume", params: { clients: "all" } },
    ]));
    await publish(EventTypes.TunnelHealthChanged, { health: "healthy" });
    expect(env.clientCalls.map(call => `${call.operation}:${call.downloadId}`).sort()).toEqual(["resume:t1", "resume:u1"]);
    const [run] = await runsOf(flow.id);
    expect(run!.steps.map(step => step.status)).toEqual(["ok", "muted", "ok"]);
    expect(env.events.some(event => event.type === EventTypes.FlowActivityNote)).toBe(false);
  });

  it("emits FlowRunFailed and stops at the first failed step", async () => {
    const flow = await createFlow("Bad webhook", eventFlow(EventTypes.ImportCompleted, [
      { stepId: "hook", type: "action.tantalar.webhook.send", params: { targetId: "missing-target" } },
      note("after", "never"),
    ]));
    await publish(EventTypes.ImportCompleted, {});
    const [run] = await runsOf(flow.id);
    expect(run!.status).toBe("failed");
    expect(run!.errorSummary).toContain("webhook target 'missing-target' does not exist");
    expect(run!.steps.map(step => step.status)).toEqual(["ok", "failed", "skipped"]);
    const failed = env.events.find(event => event.type === EventTypes.FlowRunFailed)!;
    expect(failed.payload).toMatchObject({ flowId: flow.id, status: "failed" });
    expect(env.events.some(event => event.type === EventTypes.FlowRunCompleted)).toBe(false);
    expect((await env.store.get(flow.id)).lastStatus).toBe("failed");
  });

  it("sends a webhook request event for an active configured target", async () => {
    await env.db.insertInto("outbound_webhooks").values({
      id: "hook-1", pluginId: "dev.tantalar.plugin.webhook", url: "https://example.invalid/x", eventTypes: "[]", secretEnvVar: "",
      active: 1, createdAt: new Date().toISOString(), lastStatus: null, lastDeliveryAt: null, lastDetail: null,
    }).execute();
    const flow = await createFlow("Webhook", eventFlow(EventTypes.DownloadFailed, [
      { stepId: "hook", type: "action.tantalar.webhook.send", params: { targetId: "hook-1", note: "failed {{event.payload.itemKey}}" } },
    ]));
    await publish(EventTypes.DownloadFailed, { itemKey: "movie-1" });
    const request = env.events.find(event => event.type === EventTypes.FlowWebhookRequested)!;
    expect(request.payload).toMatchObject({ targetId: "hook-1", note: "failed movie-1", flowId: flow.id });
    expect((await runsOf(flow.id))[0]!.status).toBe("succeeded");
  });

  it("fails metadata refresh cleanly when no provider is mounted", async () => {
    const flow = await createFlow("Refresh", eventFlow(EventTypes.ImportCompleted, [
      { stepId: "refresh", type: "action.tantalar.metadata.refresh", params: { itemKey: "{{event.payload.itemKey}}" } },
    ]));
    await publish(EventTypes.ImportCompleted, { itemKey: "movie-1" });
    const [run] = await runsOf(flow.id);
    expect(run!.status).toBe("failed");
    expect(run!.steps[1]!.error).toMatch(/no provider/);
  });

  it("lets steps read the trigger output", async () => {
    const flow = await createFlow("Trigger output", eventFlow(EventTypes.ImportCompleted, [note("n", "{{step.trigger.eventType}} matched={{step.trigger.matched}}")]));
    await publish(EventTypes.ImportCompleted, {});
    const [run] = await runsOf(flow.id);
    expect(run!.steps[1]!.rendered).toEqual({ message: `${EventTypes.ImportCompleted} matched=true`, severity: "info" });
  });

  it("reports the series error when the item is a series whose refresh fails", async () => {
    env.container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: async () => { throw new Error("unknown movie"); } });
    env.container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series",
      invoke: async (_operation, payload) => {
        if (payload["seriesId"] === "series-1") return { seriesId: "series-1", name: "Show" };
        throw new Error("unknown series");
      } });
    const flow = await createFlow("Refresh", eventFlow(EventTypes.ImportCompleted, [
      { stepId: "refresh", type: "action.tantalar.metadata.refresh", params: { itemKey: "{{event.payload.itemKey}}" } },
    ]));
    await publish(EventTypes.ImportCompleted, { itemKey: "series-1" });
    await publish(EventTypes.ImportCompleted, { itemKey: "nothing-1" });
    const runs = (await runsOf(flow.id)).reverse();
    expect(runs[0]!.steps[1]!.error).toBe("This item has no provider identity.");
    expect(runs[1]!.steps[1]!.error).toBe("unknown movie");
  });

  it("marks runs left 'running' by a crash as failed on start", async () => {
    const flow = await createFlow("Crash", eventFlow(EventTypes.ImportCompleted, [note("n", "x")]));
    await env.db.insertInto("automation_flow_runs").values({
      id: uuidv7(), flowId: flow.id, correlationId: "c", causationId: null, triggerEventId: null, mode: "live", status: "running",
      startedAt: new Date().toISOString(), finishedAt: null, durationMs: null, stepsJson: "[]", errorSummary: null,
    }).execute();
    await env.engine.stop();
    await env.engine.start();
    const [run] = await runsOf(flow.id);
    expect(run).toMatchObject({ status: "failed", errorSummary: "Server stopped before the run completed." });
  });
});

describe("loop guard", () => {
  it("blocks a direct self-retrigger and never recurses", async () => {
    const flow = await createFlow("Echo", eventFlow(EventTypes.FlowActivityNote, [note("echo", "echo {{event.payload.message}}")]));
    await publish(EventTypes.FlowActivityNote, { message: "seed" });
    const runs = await runsOf(flow.id);
    expect(runs.map(run => run.status).sort()).toEqual(["skipped_loop", "succeeded"]);
    const skipped = runs.find(run => run.status === "skipped_loop")!;
    expect(skipped.errorSummary).toContain("already in the trigger chain");
    expect(env.events.filter(event => event.type === EventTypes.FlowActivityNote)).toHaveLength(2);
    // The skipped trigger is not a run in the 7-day metrics.
    expect((await env.store.get(flow.id)).metrics7d).toMatchObject({ runs: 1, failures: 0 });
  });

  it("keeps a real library rescan inside the loop guard", async () => {
    // Replace the fake-action engine with one that uses a real LibraryService.
    await env.engine.stop();
    const root = join(env.dir, "media");
    await mkdir(root);
    const library = new LibraryService({ bus: env.bus, libraries: new LibraryRepository(env.db), mediaCatalog: new MediaCatalogRepository(env.db) });
    const lib = await library.create({ name: "Movies", rootPath: root, kind: "movie" });
    env.engine = new FlowEngine({
      db: env.db, bus: env.bus, scheduler: env.scheduler, policy: SECURE_FLOWS_POLICY, log: { warn: () => undefined },
      actions: createCoreFlowActions({ db: env.db, container: env.container, library, downloadJobs: { list: async () => [], updateProgress: async () => undefined } as never }),
    });
    await env.engine.start();
    const flow = await createFlow("Rescan again", eventFlow(EventTypes.LibraryRescanCompleted, [
      { stepId: "rescan", type: "action.tantalar.library.rescan", params: { libraryId: "{{event.payload.libraryId}}" } },
    ]));
    await library.rescan(lib.id);
    await env.engine.idle();

    const runs = await runsOf(flow.id);
    expect(runs.map(run => run.status).sort()).toEqual(["skipped_loop", "succeeded"]);
    const completed = env.events.filter(event => event.type === EventTypes.LibraryRescanCompleted);
    expect(completed).toHaveLength(2);
    const fromFlow = completed[1]!;
    const run = runs.find(entry => entry.status === "succeeded")!;
    expect(fromFlow.causationId).toBe(completed[0]!.eventId);
    expect(fromFlow.correlationId).toBe(run.correlationId);
    expect(fromFlow.metadata).toEqual({ flowChain: [{ flowId: flow.id, depth: 1 }], flowRunId: run.id });
  });

  it("blocks a cross-flow chain at depth 3", async () => {
    const a = await createFlow("A", eventFlow(EventTypes.ImportCompleted, [note("n", "from A")]));
    const b = await createFlow("B", eventFlow(EventTypes.FlowActivityNote, [note("n", "from B")], [{ left: "{{event.payload.flowId}}", operator: "eq", right: a.id }]));
    const c = await createFlow("C", eventFlow(EventTypes.FlowActivityNote, [note("n", "from C")], [{ left: "{{event.payload.flowId}}", operator: "eq", right: b.id }]));
    const d = await createFlow("D", eventFlow(EventTypes.FlowActivityNote, [note("n", "from D")], [{ left: "{{event.payload.flowId}}", operator: "eq", right: c.id }]));
    const trigger = await publish(EventTypes.ImportCompleted, {}, { correlationId: "chain-1" });

    for (const flow of [a, b, c]) expect((await runsOf(flow.id)).map(run => run.status)).toEqual(["succeeded"]);
    const [blocked] = await runsOf(d.id);
    expect(blocked).toMatchObject({ status: "skipped_loop", correlationId: "chain-1" });
    expect(blocked!.errorSummary).toContain("already has 3 flows");
    const fromC = env.events.find(event => event.type === EventTypes.FlowActivityNote && event.payload["flowId"] === c.id)!;
    expect(fromC.metadata?.["flowChain"]).toEqual([{ flowId: a.id, depth: 1 }, { flowId: b.id, depth: 2 }, { flowId: c.id, depth: 3 }]);
    expect(fromC.correlationId).toBe("chain-1");
    expect(env.events.find(event => event.type === EventTypes.FlowActivityNote && event.payload["flowId"] === a.id)!.causationId).toBe(trigger.eventId);
    // Skipped triggers do not change the flow's last run columns or emit run events.
    expect((await env.store.get(d.id)).lastRunAt).toBeNull();
    expect(env.events.some(event => event.payload["flowId"] === d.id && event.type.startsWith("dev.tantalar.event.flow.run."))).toBe(false);
  });
});

describe("runtime host policy", () => {
  const httpDefinition = eventFlow(EventTypes.ImportCompleted, [
    {
      stepId: "call", type: "action.http",
      params: { method: "POST", url: "https://hooks.example.com/notify/{{event.payload.itemKey}}", timeoutMs: 5000, bodyTemplate: "{\"title\":\"{{event.payload.title}}\",\"size\":{{event.payload.size}}}" },
    },
  ]);
  const scriptDefinition = eventFlow(EventTypes.ImportCompleted, [
    { stepId: "run", type: "action.script", params: { scriptName: "notify.sh", args: ["{{event.payload.title}}", "; rm -rf /"], timeoutMs: 5000 } },
  ]);

  it("fails imported enabled HTTP and script steps with policy_denied under the secure default policy", async () => {
    const httpFlow = await insertFlowRow(httpDefinition);
    const scriptFlow = await insertFlowRow(scriptDefinition);
    await publish(EventTypes.ImportCompleted, { itemKey: "a b", title: "x", size: 1 });
    for (const id of [httpFlow, scriptFlow]) {
      const [run] = await runsOf(id);
      expect(run!.status).toBe("failed");
      expect(run!.steps[1]!.error).toMatch(/^policy_denied: /);
    }
  });

  it("returns executor_unavailable when policy allows but no executor is wired, and never calls the network", async () => {
    await teardown(env);
    env = await setup({ policy: { http: { allowHosts: ["hooks.example.com"] }, scripts: { enabled: true, dir: "/config/scripts" } } });
    const httpFlow = await insertFlowRow(httpDefinition);
    const scriptFlow = await insertFlowRow(scriptDefinition);
    await publish(EventTypes.ImportCompleted, { itemKey: "a b", title: "x", size: 1 });
    expect((await runsOf(httpFlow))[0]!.steps[1]!.error).toMatch(/^executor_unavailable: /);
    expect((await runsOf(scriptFlow))[0]!.steps[1]!.error).toMatch(/^executor_unavailable: /);
  });

  it("passes rendered, JSON-safe requests to an injected HTTP executor", async () => {
    await teardown(env);
    const requests: FlowHttpRequest[] = [];
    const http: HttpActionExecutor = { execute: async request => { requests.push(request); return { status: 204 }; } };
    env = await setup({ policy: { http: { allowHosts: ["hooks.example.com"] }, scripts: { enabled: false, dir: "/config/scripts" } }, engine: { http } });
    const flowId = await insertFlowRow(httpDefinition);
    await publish(EventTypes.ImportCompleted, { itemKey: "a/b?c", title: "Say \"hi\"\nnow", size: 7 });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`https://hooks.example.com/notify/${encodeURIComponent("a/b?c")}`);
    expect(JSON.parse(requests[0]!.body!)).toEqual({ title: "Say \"hi\"\nnow", size: 7 });
    const [run] = await runsOf(flowId);
    expect(run!.steps[1]).toMatchObject({ status: "ok", output: { status: 204 } });
  });
});

describe("concurrency bounds", () => {
  it("runs at most 2 per flow, queues up to the limit, and records skipped_overloaded", async () => {
    await teardown(env);
    env = await setup({ engine: { limits: { maxQueued: 3 } } });
    const gate = deferred();
    env.rescanGate.wait = gate.promise;
    const flow = await createFlow("Slow", eventFlow(EventTypes.ImportCompleted, [{ stepId: "r", type: "action.tantalar.library.rescan", params: { libraryId: "lib" } }]));
    for (let index = 0; index < 6; index += 1) await env.bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: { index } });
    // Let the background matching settle without waiting for the runs.
    for (let i = 0; i < 50 && env.engine.load().queued + env.engine.load().running < 5; i += 1) await new Promise(r => setTimeout(r, 10));
    await new Promise(r => setTimeout(r, 50));
    expect(env.engine.load()).toEqual({ running: 2, queued: 3 });
    expect(env.rescans).toHaveLength(2);
    gate.resolve();
    await env.engine.idle();
    const runs = await runsOf(flow.id);
    expect(runs.filter(run => run.status === "succeeded")).toHaveLength(5);
    const overloaded = runs.filter(run => run.status === "skipped_overloaded");
    expect(overloaded).toHaveLength(1);
    expect(overloaded[0]!.errorSummary).toContain("Overloaded");
  });

  it("caps concurrent runs globally", async () => {
    await teardown(env);
    env = await setup({ engine: { limits: { maxConcurrentGlobal: 3 } } });
    const gate = deferred();
    env.rescanGate.wait = gate.promise;
    const flows = [];
    for (const name of ["one", "two", "three"]) {
      flows.push(await createFlow(name, eventFlow(EventTypes.ImportCompleted, [{ stepId: "r", type: "action.tantalar.library.rescan", params: { libraryId: name } }])));
    }
    await env.bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: {} });
    await env.bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: {} });
    for (let i = 0; i < 50 && env.engine.load().queued + env.engine.load().running < 6; i += 1) await new Promise(r => setTimeout(r, 10));
    expect(env.engine.load()).toEqual({ running: 3, queued: 3 });
    gate.resolve();
    await env.engine.idle();
    for (const flow of flows) expect((await runsOf(flow.id)).map(run => run.status)).toEqual(["succeeded", "succeeded"]);
  });
});

describe("timeouts, delay and shutdown", () => {
  it("fails a run that exceeds the run time limit", async () => {
    await teardown(env);
    env = await setup({ engine: { limits: { runTimeoutMs: 50 } } });
    env.rescanGate.hang = true;
    const flow = await createFlow("Hang", eventFlow(EventTypes.ImportCompleted, [{ stepId: "r", type: "action.tantalar.library.rescan", params: { libraryId: "lib" } }]));
    await publish(EventTypes.ImportCompleted, {});
    const [run] = await runsOf(flow.id);
    expect(run!.status).toBe("failed");
    expect(run!.steps[1]!.error).toMatch(/^timeout: /);
  });

  it("does not count logic.delay against the run time limit", async () => {
    await teardown(env);
    const waits: number[] = [];
    env = await setup({
      engine: {
        limits: { runTimeoutMs: 60 },
        sleep: async ms => { waits.push(ms); await new Promise(r => setTimeout(r, 150)); },
      },
    });
    const flow = await createFlow("Wait", eventFlow(EventTypes.ImportCompleted, [{ stepId: "wait", type: "logic.delay", params: { seconds: 2 } }, note("n", "done")]));
    await publish(EventTypes.ImportCompleted, {});
    expect(waits).toEqual([2000]);
    const [run] = await runsOf(flow.id);
    expect(run!.status).toBe("succeeded");
  });

  it("cancels a waiting delay on shutdown and keeps schedule jobs", async () => {
    await teardown(env);
    env = await setup({ engine: { sleep: (_ms, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) } });
    const flow = await createFlow("Long wait", eventFlow(EventTypes.ImportCompleted, [{ stepId: "wait", type: "logic.delay", params: { seconds: 300 } }]));
    const scheduled = await createFlow("Tick", { schemaVersion: 1, trigger: { stepId: "t", type: "trigger.schedule", params: { schedule: "every 5m" } }, steps: [note("n", "tick")] });
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([{ jobKey: scheduled.id, schedule: "every 5m" }]);
    await env.bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: {} });
    for (let i = 0; i < 50 && env.engine.load().running === 0; i += 1) await new Promise(r => setTimeout(r, 10));
    await env.engine.stop();
    const [run] = await runsOf(flow.id);
    expect(run!.status).toBe("failed");
    expect(run!.steps[1]!.error).toMatch(/^cancelled: /);
    // The row keeps the time of the next run for the next start.
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([{ jobKey: scheduled.id, schedule: "every 5m" }]);
  });
});

describe("shutdown race", () => {
  it("resolves stop() promptly when a trigger resumes after stop began under saturated concurrency", async () => {
    await teardown(env);
    env = await setup({ engine: { limits: { maxConcurrentGlobal: 1 } } });
    const gate = deferred();
    env.rescanGate.wait = gate.promise;
    await createFlow("Busy", eventFlow(EventTypes.ImportCompleted, [{ stepId: "r", type: "action.tantalar.library.rescan", params: { libraryId: "lib" } }]));
    const tick = await createFlow("Tick", { schemaVersion: 1, trigger: { stepId: "t", type: "trigger.schedule", params: { schedule: "every 5m" } }, steps: [note("n", "tick")] });
    await env.bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: {} });
    for (let i = 0; i < 100 && env.engine.load().running === 0; i += 1) await new Promise(r => setTimeout(r, 10));
    expect(env.engine.load()).toEqual({ running: 1, queued: 0 });

    // The schedule trigger is suspended at its flow lookup when stop() begins.
    const pending = env.engine.triggerSchedule(tick.id);
    const stopped = env.engine.stop().then(() => "stopped");
    const result = await Promise.race([stopped, new Promise(resolve => setTimeout(() => resolve("hung"), 2000))]);
    gate.resolve();
    expect(result).toBe("stopped");
    expect(await pending).toBe("inactive");
    expect(env.engine.load()).toEqual({ running: 0, queued: 0 });
    expect(await runsOf(tick.id)).toHaveLength(0);
  });
});

describe("schedule triggers", () => {
  const scheduleFlow = (schedule: string) => ({
    schemaVersion: 1 as const,
    trigger: { stepId: "tick", type: "trigger.schedule", params: { schedule } },
    steps: [note("n", "scheduled {{event.payload.schedule}}")],
  });
  const jobKey = (id: string) => `${FLOWS_PLUGIN_ID}::${id}`;

  it("registers, fires, updates, disables, re-enables and deletes the scheduler job", async () => {
    const { parseFlowInput } = await import("../apps/server/src/flows.js");
    const flow = await createFlow("Tick", scheduleFlow("every 5m"));
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([{ jobKey: flow.id, schedule: "every 5m" }]);
    const listed = (await env.scheduler.listJobs()).find(job => job.jobKey === jobKey(flow.id))!;
    expect(listed).toMatchObject({ name: "Flow: Tick", scope: "Visual Flows", protected: true, registered: true });

    await env.scheduler.runNow(jobKey(flow.id));
    await env.engine.idle();
    const [run] = await runsOf(flow.id);
    expect(run).toMatchObject({ status: "succeeded", triggerEventId: null, causationId: null });
    expect(run!.steps[0]).toMatchObject({ stepId: "tick", status: "ok", rendered: { schedule: "every 5m" } });
    const tickNote = env.events.find(event => event.type === EventTypes.FlowActivityNote)!;
    expect(tickNote.payload["message"]).toBe("scheduled every 5m");
    expect(tickNote.metadata?.["flowChain"]).toEqual([{ flowId: flow.id, depth: 1 }]);

    await env.store.update(flow.id, parseFlowInput({ name: "Tick", definition: scheduleFlow("daily 04:15") }), actor);
    await env.engine.idle();
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([{ jobKey: flow.id, schedule: "daily 04:15" }]);

    await env.store.setEnabled(flow.id, false, actor);
    await env.engine.idle();
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([]);

    await env.store.setEnabled(flow.id, true, actor);
    await env.engine.idle();
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([{ jobKey: flow.id, schedule: "daily 04:15" }]);

    // Changing to an event trigger removes the job.
    await env.store.update(flow.id, parseFlowInput({ name: "Tick", definition: eventFlow(EventTypes.ImportCompleted, [note("n", "x")]) }), actor);
    await env.engine.idle();
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([]);

    const other = await createFlow("Other", scheduleFlow("every 1h"));
    await env.store.remove(other.id, actor);
    await env.engine.idle();
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([]);
  });

  it("re-declares jobs on boot and removes stale ones", async () => {
    const flow = await createFlow("Tick", scheduleFlow("every 5m"));
    await env.engine.stop();
    expect((await env.scheduler.listJobs()).filter(job => job.registered)).toEqual([]);
    await env.scheduler.declareJob(FLOWS_PLUGIN_ID, "deleted-flow-id", "every 1m", () => undefined);
    await env.engine.start();
    await env.engine.idle();
    expect(await env.scheduler.jobsFor(FLOWS_PLUGIN_ID)).toEqual([{ jobKey: flow.id, schedule: "every 5m" }]);
  });

  it("skips a tick for a paused flow without running it", async () => {
    const flow = await createFlow("Tick", scheduleFlow("every 5m"));
    await env.db.updateTable("automation_flows").set({ enabled: 0 }).where("id", "=", flow.id).execute();
    expect(await env.engine.triggerSchedule(flow.id)).toBe("inactive");
    expect(await runsOf(flow.id)).toHaveLength(0);
  });
});

describe("run history pruning", () => {
  it("keeps the newest 200 rows per flow", async () => {
    const flow = await createFlow("Prune", eventFlow(EventTypes.ImportCompleted, [note("n", "x")]));
    const other = await createFlow("Other", eventFlow(EventTypes.ImportFailed, [note("n", "x")]));
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const rows = [];
    for (let index = 0; index < 205; index += 1) {
      for (const flowId of [flow.id, other.id]) {
        rows.push({
          id: uuidv7(), flowId, correlationId: "c", causationId: null, triggerEventId: null, mode: "live", status: "succeeded",
          startedAt: new Date(base + index * 1000).toISOString(), finishedAt: null, durationMs: 1, stepsJson: "[]", errorSummary: null,
        });
      }
    }
    await env.db.insertInto("automation_flow_runs").values(rows).execute();
    await publish(EventTypes.ImportCompleted, {});
    const kept = await env.db.selectFrom("automation_flow_runs").select(["startedAt"]).where("flowId", "=", flow.id).orderBy("startedAt", "asc").execute();
    expect(kept).toHaveLength(200);
    // The oldest 6 seeded rows are gone; the new live run is kept.
    expect(kept[0]!.startedAt).toBe(new Date(base + 6 * 1000).toISOString());
    const otherCount = await env.db.selectFrom("automation_flow_runs").select(eb => eb.fn.countAll<number>().as("n")).where("flowId", "=", other.id).executeTakeFirst();
    expect(Number(otherCount!.n)).toBe(205);
  });
});
