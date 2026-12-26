/** the "4K import alert" starter template with a real import by the library plugin. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Kysely } from "kysely";
import { EventTypes } from "@tantalar/contracts";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { FlowEngine } from "../apps/server/src/flow-engine.js";
import { FlowStore, parseFlowInput, SECURE_FLOWS_POLICY } from "../apps/server/src/flows.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { availableVariables, STARTER_TEMPLATES } from "../apps/web/src/shell/flow-model.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const IMPORTER = "dev.tantalar.capability.importer";

describe("4K import alert template on a real import", () => {
  let db: Kysely<Db>, bus: EventBus, engine: FlowEngine, supervisor: Supervisor, container: ServiceContainer, dir: string;
  const refreshed: string[] = [];

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-flows-import-")));
    mkdirSync(join(dir, "library"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    bus = new EventBus(db);
    container = new ServiceContainer();
    for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"]) {
      container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
    }
    const config = { importRoots: [join(dir, "library")], sourceRoots: [dir] };
    supervisor = new Supervisor({
      bus, container, scheduler: new Scheduler(db, 100_000), healthIntervalMs: 500, documents: new PluginDocumentStore(db),
      restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
      resolveEntry: () => ({ command: "node", args: [resolve("plugins/library/dist/plugin.js")], env: { TANTALAR_PLUGIN_CONFIG: JSON.stringify(config) } }),
    });
    const mounted = await supervisor.mount({
      id: "dev.tantalar.plugin.library", version: "0.1.0", protocolVersion: 1, provides: [IMPORTER],
      requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"], subscriptions: [],
      entry: { command: "node dist/plugin.js" },
    }, config);
    expect(mounted.state).toBe("healthy");
    engine = new FlowEngine({
      db, bus, policy: SECURE_FLOWS_POLICY, log: { warn: () => undefined },
      actions: {
        libraryRescan: async () => ({}), downloads: async () => ({}), webhookSend: async () => ({}),
        metadataRefresh: async ({ itemKey }) => { refreshed.push(itemKey); return { itemKey }; },
        activityNote: async ({ message }) => ({ message }),
      },
    });
    await engine.start();
  });
  afterAll(async () => {
    try { await engine?.stop(); await supervisor?.stopAll(); await db?.destroy(); } finally { cleanupTempDirectories(); }
  });

  it("takes the 2160p branch, and each offered event field has a value", async () => {
    const template = STARTER_TEMPLATES.find(entry => entry.id === "4k-import-alert")!.draft();
    const store = new FlowStore(db, bus, SECURE_FLOWS_POLICY);
    const flow = await store.create(parseFlowInput({ ...template, enabled: true }), { userId: "u-admin", username: "admin" });
    const source = join(dir, "Dune.2021.2160p.WEB-DL.mkv");
    writeFileSync(source, "video bytes");
    // The same payload that the kernel sends for a finished movie download (kernel.ts:1223).
    await container.resolve(IMPORTER).invoke("import", {
      itemKey: "movie-tmdb-438631", versionId: "default", sourcePath: source, destinationRoot: join(dir, "library"),
      quality: "2160p", title: "Dune", kind: "movie", year: 2021, libraryId: "lib-4k", libraryName: "Films 4K",
    });
    await expect.poll(async () => (await store.runs(flow.id, { pageSize: 10 })).runs.length).toBe(1);
    await engine.idle();
    const [run] = (await store.runs(flow.id, { pageSize: 10 })).runs;
    const [event] = (await bus.read({ limit: 500 })).filter(entry => entry.type === EventTypes.ImportCompleted);
    const offered = availableVariables(flow.definition, "step1").event.filter(name => name.startsWith("event.payload.")).map(name => name.slice("event.payload.".length));
    const missing = offered.filter(key => (event!.payload as Record<string, unknown>)[key] === undefined);
    expect.soft(missing).toEqual([]);
    expect.soft(event!.payload).toMatchObject({ title: "Dune", quality: "2160p", libraryId: "lib-4k", libraryName: "Films 4K" });
    expect.soft(run!.steps.map(step => `${step.stepId}:${step.status}`)).toContain("step2:ok");
    expect.soft(run!.steps.find(step => step.stepId === "step4")?.output).toBeUndefined();
    expect(refreshed).toEqual(["movie-tmdb-438631"]);
  });
});
