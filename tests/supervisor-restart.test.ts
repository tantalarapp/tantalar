import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { PluginManifest } from "@tantalar/contracts";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";

/** True: the server has no free file handle, so a new process gets no pid and no streams. */
let noHandles = false;
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
    if (!noHandles) return actual.spawn(...args);
    const proc = new actual.ChildProcess();
    process.nextTick(() => proc.emit("error", Object.assign(new Error("spawn node EMFILE"), { code: "EMFILE" })));
    return proc;
  } };
});

const CAP = "dev.tantalar.capability.flaky";
const manifest: PluginManifest = {
  id: "dev.example.plugin.flaky", version: "0.1.0", protocolVersion: 1,
  provides: [CAP], requires: [], subscriptions: [], entry: { command: "node plugin.js" },
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let dir: string;
let db: Kysely<Db>;
let bus: EventBus;
let container: ServiceContainer;
let sup: Supervisor;
let starts: string;
let logged: string[];

/** The plugin appends its pid on each start and exits at once when `fail` lists that start number. */
const script = (failing: number[], emits?: string) => `
  const fs = require('node:fs');
  fs.appendFileSync(${JSON.stringify(starts)}, process.pid + '\\n');
  const start = fs.readFileSync(${JSON.stringify(starts)}, 'utf8').trim().split('\\n').length;
  if (${JSON.stringify(failing)}.includes(start)) process.exit(1);
  process.stdin.on('end', () => process.exit(0));
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, op } = JSON.parse(line);
    if (!op) return;
    if (op === 'call' && ${JSON.stringify(emits ?? "")}) process.stdout.write(JSON.stringify({ id: 'e1', op: 'emit', payload: { type: ${JSON.stringify(emits ?? "")}, payload: {} } }) + '\\n');
    const result = op === 'handshake' ? { manifest: ${JSON.stringify(manifest)}, protocolVersion: 1 }
      : op === 'call' ? { value: process.pid } : { ok: true };
    process.stdout.write(JSON.stringify({ id, result }) + '\\n');
  });
`;
const pids = () => existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n").map(Number) : [];
const alive = () => pids().filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });

type Entry = { command: string; args: string[]; env: Record<string, string> };
function supervisor(failing: number[], emits?: string, prepareEntry?: (entry: Entry) => Promise<Entry>) {
  return new Supervisor({
    bus, container, scheduler: new Scheduler(db), healthIntervalMs: 60_000,
    log: { error: (fields, message) => { logged.push(`${message}: ${String((fields as { err?: unknown }).err)}`); } },
    restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 1000, backoffMultiplier: 2, windowMs: 60_000, maxRestartsInWindow: 5 },
    resolveEntry: () => ({ command: process.execPath, args: ["--eval", script(failing, emits)], env: {} }),
    ...(prepareEntry ? { prepareEntry: (_manifest: PluginManifest, entry: Entry) => prepareEntry(entry) } : {}),
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-sup-restart-"));
  starts = join(dir, "starts.txt");
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
  await migrate(db);
  bus = new EventBus(db);
  container = new ServiceContainer();
  logged = [];
});
afterEach(async () => {
  await sup.stopAll().catch(() => undefined);
  for (const pid of alive()) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  await sleep(100);
  await db.destroy();
  cleanupTempDirectories();
});

describe("plugin crash and restart", () => {
  it("one failed restart leaves exactly one process and one provider", async () => {
    sup = supervisor([2]);
    await sup.mount(manifest, {});
    sup.testGetProc(manifest.id)!.kill("SIGKILL");
    await sleep(2500);
    expect(sup.get(manifest.id)?.state).toBe("healthy");
    expect(alive()).toHaveLength(1);
    expect(container.providers(CAP)).toHaveLength(1);
    await expect(container.resolve(CAP).invoke("x", {})).resolves.toBeTypeOf("number");
  });

  it("one failed first start leaves exactly one process and counts one restart", async () => {
    sup = supervisor([1]);
    await sup.mount(manifest, {});
    await sleep(2000);
    expect(sup.get(manifest.id)).toMatchObject({ state: "healthy", restartCount: 1 });
    expect(alive()).toHaveLength(1);
    expect(container.providers(CAP)).toHaveLength(1);
  });

  it("counts each failed start one time against the restart limit", async () => {
    sup = supervisor([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await sup.mount(manifest, {});
    while (sup.get(manifest.id)?.state !== "failed") await sleep(50);
    await sleep(300);
    // The first start and the 5 restarts that maxRestartsInWindow permits.
    expect(pids()).toHaveLength(6);
  });

  it("a plugin that is unmounted after a crash at first start does not come back", async () => {
    sup = supervisor([1]);
    const runtime = await sup.mount(manifest, {});
    expect(runtime.state).not.toBe("healthy");
    // The lifecycle manager does this for each plugin that is not healthy after a mount.
    await sup.unmount(manifest.id);
    await sleep(1500);
    expect(sup.list()).toHaveLength(0);
    expect(alive()).toHaveLength(0);
    expect(container.hasProviders(CAP)).toBe(false);
  });

  it("a plugin that is unmounted during a restart stays unmounted", async () => {
    sup = supervisor([]);
    await sup.mount(manifest, {});
    sup.testGetProc(manifest.id)!.kill("SIGKILL");
    while (pids().length < 2) await sleep(5);
    await sup.unmount(manifest.id);
    await sleep(2000);
    expect(alive()).toHaveLength(0);
    expect(container.hasProviders(CAP)).toBe(false);
  });

  it("a plugin that is unmounted while its start is prepared does not start", async () => {
    let prepared!: () => void;
    const preparing = new Promise<void>(done => { prepared = done; });
    sup = supervisor([], undefined, async entry => { await preparing; return entry; });
    const mounting = sup.mount(manifest, {}).catch((error: Error) => error);
    await sleep(50);
    await sup.unmount(manifest.id);
    prepared();
    await mounting;
    await sleep(500);
    expect(alive()).toHaveLength(0);
    expect(container.hasProviders(CAP)).toBe(false);
  });

  it("a server shutdown during a restart leaves no process", async () => {
    sup = supervisor([]);
    await sup.mount(manifest, {});
    sup.testGetProc(manifest.id)!.kill("SIGKILL");
    while (pids().length < 2) await sleep(5);
    await sup.stopAll();
    await sleep(1000);
    expect(alive()).toHaveLength(0);
    expect(container.hasProviders(CAP)).toBe(false);
  });

  it.each(["restart", "reconfigure"] as const)("a plugin that is unmounted during a %s stays off and leaves the list", async action => {
    let prepare = async () => {};
    sup = supervisor([], undefined, async entry => { await prepare(); return entry; });
    await sup.mount(manifest, {});
    let prepared!: () => void;
    const preparing = new Promise<void>(done => { prepared = done; });
    prepare = () => preparing;
    const working = (action === "restart" ? sup.restart(manifest.id) : sup.reconfigure(manifest.id, {})).catch((error: Error) => error);
    while (sup.get(manifest.id)?.state !== "starting") await sleep(5);
    await sup.unmount(manifest.id);
    prepared();
    await working;
    await sleep(500);
    expect(sup.list()).toHaveLength(0);
    expect(alive()).toHaveLength(0);
  });

  it.each(["restart", "reconfigure"] as const)("a plugin that is unmounted during the first exchange of a %s stays off and leaves the list", async action => {
    // The second process never answers, so the unmount arrives while the start waits for it.
    sup = supervisor([], undefined, async entry => pids().length ? { ...entry, args: ["--eval", `require('node:fs').appendFileSync(${JSON.stringify(starts)}, process.pid + '\\n'); setInterval(() => {}, 1000);`] } : entry);
    await sup.mount(manifest, {});
    const working = (action === "restart" ? sup.restart(manifest.id) : sup.reconfigure(manifest.id, {})).catch((error: Error) => error);
    while (pids().length < 2) await sleep(5);
    await sup.unmount(manifest.id);
    expect(String(await working)).toContain("was stopped during its start");
    await sleep(500);
    expect(sup.list()).toHaveLength(0);
    expect(pids()).toHaveLength(2);
    expect(alive()).toHaveLength(0);
  });

  // Node stops the process on an unhandled rejection, and main.ts has no handler for it.
  const rejectionsDuring = async (work: () => Promise<unknown>) => {
    const listeners = process.listeners("unhandledRejection");
    const caught: string[] = [];
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", error => { caught.push(String(error)); });
    try { await work(); await sleep(300); } finally {
      process.removeAllListeners("unhandledRejection");
      for (const listener of listeners) process.on("unhandledRejection", listener);
    }
    return caught;
  };

  it("a crash that the database cannot save does not stop the server or the restart, and is logged", async () => {
    sup = supervisor([]);
    await sup.mount(manifest, {});
    await db.schema.alterTable("events").renameTo("events_unavailable").execute();
    expect(await rejectionsDuring(async () => {
      sup.testGetProc(manifest.id)!.kill("SIGKILL");
      await sleep(1500);
    })).toEqual([]);
    expect(sup.get(manifest.id)?.state).toBe("healthy");
    expect(alive()).toHaveLength(1);
    expect(logged.join()).toContain("no such table: events");
  });

  it("an event with an invalid type from a plugin does not stop the server", async () => {
    sup = supervisor([], "dev.example.event.item_added");
    await sup.mount(manifest, {});
    expect(await rejectionsDuring(() => container.resolve(CAP).invoke("x", {}))).toEqual([]);
    expect(logged.join()).toContain("item_added");
  });

  it("a plugin event that the database cannot save does not stop the server", async () => {
    sup = supervisor([], "dev.example.event.saved");
    await sup.mount(manifest, {});
    await db.schema.alterTable("events").renameTo("events_unavailable").execute();
    expect(await rejectionsDuring(() => container.resolve(CAP).invoke("x", {}))).toEqual([]);
  });

  it.each(["program", "free file handle"])("a plugin that has no %s for one start does not stop the server, and starts again later", async (cause) => {
    let start = 0;
    sup = supervisor([], undefined, async entry => {
      const fails = ++start === 2;
      noHandles = fails && cause === "free file handle";
      return fails && cause === "program" ? { ...entry, command: join(dir, "missing") } : entry;
    });
    await sup.mount(manifest, {});
    const uncaught: string[] = [];
    const others = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", error => { uncaught.push(error.message); });
    try {
      sup.testGetProc(manifest.id)!.kill("SIGKILL");
      await expect.poll(() => uncaught.length > 0 || (start > 2 && sup.get(manifest.id)?.state === "healthy"), { timeout: 8000 }).toBe(true);
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const listener of others) process.on("uncaughtException", listener);
    }
    expect(uncaught).toEqual([]);
    expect(alive()).toHaveLength(1);
  }, 15_000);
});
