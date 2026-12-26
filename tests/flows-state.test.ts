/** schedules over a restart, last run columns and search. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { EventTypes } from "@tantalar/contracts";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { FLOWS_PLUGIN_ID, FlowEngine } from "../apps/server/src/flow-engine.js";
import { FlowStore, parseFlowInput, SECURE_FLOWS_POLICY } from "../apps/server/src/flows.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const actor = { userId: "u-admin", username: "admin" };
const HOUR = 3_600_000;

describe("flow schedules, last run and search", () => {
  let db: Kysely<Db>, bus: EventBus, scheduler: Scheduler, store: FlowStore, engine: FlowEngine;
  const boot = async () => {
    bus = new EventBus(db);
    scheduler = new Scheduler(db, 60_000, bus);
    store = new FlowStore(db, bus, SECURE_FLOWS_POLICY);
    engine = new FlowEngine({
      db, bus, scheduler, policy: SECURE_FLOWS_POLICY, log: { warn: () => undefined },
      actions: {
        libraryRescan: async () => ({}), downloads: async () => ({}), webhookSend: async () => ({}),
        metadataRefresh: async ({ itemKey }) => { if (itemKey === "bad") throw new Error("no such title"); return {}; },
        activityNote: async () => ({}),
      },
    });
    await scheduler.declareJob("core.system", "nightly", "every 24h", async () => undefined);
    await engine.start();
  };
  const nextRunAt = async (jobKey: string) => (await db.selectFrom("scheduler_jobs").select("nextRunAt").where("jobKey", "=", jobKey).executeTakeFirst())?.nextRunAt ?? null;

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-flows-engine-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    await boot();
  });
  afterEach(async () => { await engine.stop(); await db.destroy(); cleanupTempDirectories(); });

  const scheduled = async (schedule: string) => {
    const flow = await store.create(parseFlowInput({
      name: "Nightly rescan", enabled: true, definition: {
        schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.schedule", params: { schedule } },
        steps: [{ stepId: "note", type: "action.tantalar.activity.note", params: { message: "tick", severity: "info" } }],
      },
    }), actor);
    await engine.idle();
    return flow;
  };

  it("keeps the next run of a schedule over a server restart, as the other jobs do", async () => {
    const flow = await scheduled("every 24h");
    const keys = [`${FLOWS_PLUGIN_ID}::${flow.id}`, "core.system::nightly"];
    // 23 hours passed: both jobs are due in one hour.
    const due = new Date(Date.now() + HOUR).toISOString();
    await db.updateTable("scheduler_jobs").set({ nextRunAt: due }).where("jobKey", "in", keys).execute();
    await engine.stop();
    await boot();
    expect(await nextRunAt(keys[1]!)).toBe(due);
    expect(await nextRunAt(keys[0]!)).toBe(due);
  });

  it("runs a schedule that became due while the server was off", async () => {
    const flow = await scheduled("daily 03:00");
    const keys = [`${FLOWS_PLUGIN_ID}::${flow.id}`, "core.system::nightly"];
    await engine.stop();
    // The container was off from 02:59 to 03:01.
    await db.updateTable("scheduler_jobs").set({ nextRunAt: new Date(Date.now() - 60_000).toISOString() }).where("jobKey", "in", keys).execute();
    await boot();
    await scheduler.tick();
    await engine.idle();
    expect((await db.selectFrom("scheduler_runs").select("jobKey").execute()).map(run => run.jobKey).sort()).toEqual(keys.sort());
  });

  it("shows the newest run as the last run when an older run ends later", async () => {
    const flow = await store.create(parseFlowInput({
      name: "Refresh", enabled: true, definition: {
        schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } },
        steps: [
          { stepId: "check", type: "logic.if", params: { left: "{{event.payload.itemKey}}", operator: "eq", right: "slow" }, thenSteps: [{ stepId: "wait", type: "logic.delay", params: { seconds: 1 } }], otherwiseSteps: [] },
          { stepId: "refresh", type: "action.tantalar.metadata.refresh", params: { itemKey: "{{event.payload.itemKey}}" } },
        ],
      },
    }), actor);
    await bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: { itemKey: "slow" } });
    await new Promise(resolve => setTimeout(resolve, 100));
    await bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: { itemKey: "bad" } });
    await engine.idle();
    const [newest, older] = (await store.runs(flow.id, { pageSize: 10 })).runs;
    expect([newest!.status, older!.status]).toEqual(["failed", "succeeded"]);
    expect(await store.get(flow.id)).toMatchObject({ lastRunAt: newest!.startedAt, lastStatus: "failed" });
  });

  it("finds a flow by its exact name with a capital umlaut", async () => {
    await store.create(parseFlowInput({
      name: "Überwachung VPN", enabled: false, definition: {
        schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } },
        steps: [{ stepId: "note", type: "action.tantalar.activity.note", params: { message: "x", severity: "info" } }],
      },
    }), actor);
    expect((await store.list({ search: "vpn" })).total).toBe(1);
    expect((await store.list({ search: "Überwachung VPN" })).total).toBe(1);
    expect((await store.list({ search: "überwachung" })).total).toBe(1);
    expect((await store.list({ search: "Überwachung TV" })).total).toBe(0);
  });

  it("runs a missed schedule one time, not one time for each missed period", async () => {
    const flow = await scheduled("every 1h");
    const jobKey = `${FLOWS_PLUGIN_ID}::${flow.id}`;
    await engine.stop();
    await db.updateTable("scheduler_jobs").set({ nextRunAt: new Date(Date.now() - 72 * HOUR).toISOString() }).where("jobKey", "=", jobKey).execute();
    await boot();
    for (let n = 0; n < 3; n += 1) await scheduler.tick();
    await engine.idle();
    expect((await store.runs(flow.id, { pageSize: 10 })).runs).toHaveLength(1);
    expect(Date.parse((await nextRunAt(jobKey))!)).toBeGreaterThan(Date.now());
  });

  it("leaves a schedule due when it comes up while the engine stops", async () => {
    const flow = await scheduled("every 1h");
    const jobKey = `${FLOWS_PLUGIN_ID}::${flow.id}`;
    await engine.stop();
    const due = new Date(Date.now() - 1000).toISOString();
    await db.updateTable("scheduler_jobs").set({ nextRunAt: due }).where("jobKey", "=", jobKey).execute();
    await scheduler.tick();
    expect(await nextRunAt(jobKey)).toBe(due);
  });

  it("offers only events that the server sends, and still loads a saved flow with another event", async () => {
    const flow = await store.create(parseFlowInput({
      name: "Old trigger", enabled: true, definition: {
        schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ReleaseGrabbed } },
        steps: [{ stepId: "note", type: "action.tantalar.activity.note", params: { message: "x", severity: "info" } }],
      },
    }), actor);
    const catalog = await store.catalog();
    const never = [EventTypes.ReleaseGrabbed, EventTypes.SchedulerJobFired, EventTypes.WebhookDelivery, EventTypes.CapabilityRegistered, EventTypes.CapabilityRevoked] as string[];
    const options = catalog.blocks.find(block => block.type === "trigger.event")!.fields[0]!.options!;
    expect(catalog.eventTypes.filter(type => never.includes(type))).toEqual([]);
    expect(options).toEqual(catalog.eventTypes);
    expect(catalog.eventTypes).toHaveLength(Object.values(EventTypes).length - never.length);
    expect(await store.get(flow.id)).toMatchObject({ enabled: true, triggerDetail: EventTypes.ReleaseGrabbed });
  });
});
