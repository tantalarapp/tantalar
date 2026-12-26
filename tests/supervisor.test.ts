/**
 * The hello-world out-of-process plugin mounts, resolves
 * declared capabilities, emits events into the log, survives kill -9 with
 * policy-driven restart, unmounts reversibly, and its activity reconstructs
 * from the event-log replay API.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { Kysely } from "kysely";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor, type RestartPolicy } from "../apps/server/src/supervisor.js";
import { CapabilityResolutionError } from "../apps/server/src/container.js";
import type { PluginManifest } from "@tantalar/contracts";
import { resolve } from "node:path";

const PLUGIN_ENTRY = "node " + resolve("plugins/hello-world/dist/plugin.js");

const manifest: PluginManifest = {
  id: "dev.tantalar.plugin.hello-world",
  version: "0.1.0",
  protocolVersion: 1,
  provides: ["dev.tantalar.capability.hello.greet"],
  requires: ["dev.tantalar.capability.event.emit"],
  subscriptions: [],
  entry: { command: PLUGIN_ENTRY },
};

const policy: RestartPolicy = {
  initialBackoffMs: 100,
  maxBackoffMs: 1000,
  backoffMultiplier: 2,
  windowMs: 60_000,
  maxRestartsInWindow: 5,
};

let db: Kysely<Db>;
let bus: EventBus;
let container: ServiceContainer;
let scheduler: Scheduler;
let supervisor: Supervisor;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-sup-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  bus = new EventBus(db);
  container = new ServiceContainer();
  scheduler = new Scheduler(db);
  // Core providers so the plugin's requires can resolve (mirrors kernel boot).
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.event.emit",
    invoke: async () => ({ ok: true }),
  });
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.log",
    invoke: async () => ({ ok: true }),
  });
  supervisor = new Supervisor({
    bus,
    container,
    scheduler,
    restartPolicy: policy,
    healthIntervalMs: 500,
    resolveEntry: (m) => {
      const [cmd, ...rest] = m.entry.command.split(" ");
      return { command: cmd ?? "node", args: rest.filter(Boolean), env: {} };
    },
  });
});

afterAll(async () => {
  try {
    await supervisor.stopAll();
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

describe("hello-world plugin lifecycle", () => {
  it("inherits only allowed runtime variables and trusted entry environment, including after restart", async () => {
    const envDb = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "environment.db") });
    await migrate(envDb);
    const envContainer = new ServiceContainer();
    const probeManifest = { ...manifest, requires: [], provides: ["dev.tantalar.capability.environment"] };
    const script = `
      const { createInterface } = require('node:readline');
      createInterface({ input: process.stdin }).on('line', line => {
        const { id, op } = JSON.parse(line);
        const result = op === 'handshake'
          ? { manifest: ${JSON.stringify(probeManifest)}, protocolVersion: 1 }
          : op === 'call' ? { value: process.env } : { ok: true };
        process.stdout.write(JSON.stringify({ id, result }) + '\\n');
      });
    `;
    const sup = new Supervisor({
      bus: new EventBus(envDb), container: envContainer, scheduler: new Scheduler(envDb), restartPolicy: policy,
      resolveEntry: () => ({ command: process.execPath, args: ["--eval", script], env: { ENTRY_ONLY: "trusted", TZ: "Etc/UTC", TANTALAR_PLUGIN_ID: "spoofed" } }),
      prepareEntry: async (_manifest, entry) => ({ ...entry, env: { ...entry.env, PREPARED_ONLY: "prepared" } }),
    });
    vi.stubEnv("TANTALAR_SECRET_DATABASE_POSTGRES_URL", "postgres://server-secret");
    vi.stubEnv("TANTALAR_SECRET_UNRELATED", "unrelated-secret");
    vi.stubEnv("ARBITRARY_HOST_VARIABLE", "server-only");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "cloud-secret");
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");
    vi.stubEnv("LD_PRELOAD", "/must-not-load.so");
    vi.stubEnv("LANG", "C");
    vi.stubEnv("TZ", "Europe/London");
    try {
      await sup.mount(probeManifest, { example: "config" });
      for (let attempt = 0; attempt < 2; attempt++) {
        const env = await envContainer.resolve("dev.tantalar.capability.environment").invoke("inspect", {}) as Record<string, string>;
        for (const name of ["TANTALAR_SECRET_DATABASE_POSTGRES_URL", "TANTALAR_SECRET_UNRELATED", "ARBITRARY_HOST_VARIABLE", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS", "LD_PRELOAD"]) {
          expect(env, name).not.toHaveProperty(name);
        }
        expect(env).toMatchObject({ LANG: "C", PATH: process.env.PATH, TZ: "Etc/UTC", ENTRY_ONLY: "trusted", PREPARED_ONLY: "prepared", TANTALAR_PLUGIN_ID: manifest.id });
        expect(JSON.parse(env.TANTALAR_PLUGIN_CONFIG!)).toEqual({ example: "config" });
        if (attempt === 0) await sup.restart(probeManifest.id);
      }
    } finally {
      await sup.stopAll();
      await envDb.destroy();
      vi.unstubAllEnvs();
    }
  });

  it("fails to mount when a required capability is missing", async () => {
    const bad = { ...manifest, requires: ["dev.tantalar.capability.does.not.exist"] };
    await expect(supervisor.mount(bad)).rejects.toThrow(CapabilityResolutionError);
    expect(supervisor.get(manifest.id)).toBeUndefined(); // no partial state
  });

  it("mounts out-of-process, registers capabilities reversibly, and emits events", async () => {
    const rt = await supervisor.mount(manifest, {});
    expect(rt.state).toBe("healthy");

    // Declared capability resolves and invokes across the process boundary.
    const provider = container.resolve("dev.tantalar.capability.hello.greet");
    const result = (await provider.invoke("greet", { name: "Tantalar" })) as { greeting: string };
    expect(result.greeting).toBe("hello, Tantalar");

    // The mount emitted an event through the bus into the persisted log.
    const events = await bus.read({ typePrefix: "dev.tantalar.event.hello." });
    expect(events.length).toBe(1);
    expect(events[0]?.producer).toBe(manifest.id);
  });

  it("survives kill -9; server stays healthy and restarts under policy", async () => {
    const rt0 = supervisor.get(manifest.id);
    expect(rt0?.state).toBe("healthy");

    // Kill -9 the plugin process directly (test hook).
    const handle = supervisor.testGetProc(manifest.id);
    expect(handle).toBeTruthy();
    handle!.kill("SIGKILL");

    // Wait for restart-with-backoff.
    await new Promise((r) => setTimeout(r, 1500));
    const after = supervisor.get(manifest.id);
    expect(after?.state).toBe("healthy");
    expect(after!.restartCount).toBeGreaterThanOrEqual(1);

    // Server-side components unaffected.
    expect(container.hasProviders("dev.tantalar.capability.hello.greet")).toBe(true);

    // Crash + restart were recorded as events.
    const crashed = await bus.read({ typePrefix: "dev.tantalar.event.plugin.crashed" });
    expect(crashed.length).toBe(1);
    const restarted = await bus.read({ typePrefix: "dev.tantalar.event.plugin.restarted" });
    expect(restarted.length).toBe(1);
  });

  it("unmounts reversibly: capability gone, events reconstruct history", async () => {
    await supervisor.unmount(manifest.id);
    expect(container.hasProviders("dev.tantalar.capability.hello.greet")).toBe(false);
    expect(supervisor.get(manifest.id)).toBeUndefined();

    const unmounted = await bus.read({ typePrefix: "dev.tantalar.event.plugin.unmounted" });
    expect(unmounted.length).toBe(1);

    // Replay API reconstructs the full lifecycle story.
    const story = await bus.read({ subject: manifest.id });
    const types = story.map((e) => e.type);
    expect(types).toContain("dev.tantalar.event.plugin.mounted");
    expect(types).toContain("dev.tantalar.event.plugin.crashed");
    expect(types).toContain("dev.tantalar.event.plugin.restarted");
    expect(types).toContain("dev.tantalar.event.plugin.unmounted");
    expect(types.indexOf("dev.tantalar.event.plugin.mounted"))
      .toBeLessThan(types.indexOf("dev.tantalar.event.plugin.unmounted"));
  });

  it("rejects requests immediately when the plugin control pipe closes", async () => {
    const ioSup = new Supervisor({
      bus,
      container,
      scheduler,
      restartPolicy: policy,
      healthIntervalMs: 5000,
      resolveEntry: (m) => {
        const [cmd, ...rest] = m.entry.command.split(" ");
        return { command: cmd ?? "node", args: rest.filter(Boolean), env: {} };
      },
    });
    await ioSup.mount(manifest, {});
    const provider = container.resolve("dev.tantalar.capability.hello.greet");
    const handle = ioSup.testGetProc(manifest.id);
    expect(handle?.stdin).toBeTruthy();
    handle!.stdin!.end();

    const outcome = await Promise.race([
      provider.invoke("greet", { name: "closed-pipe" }).then(
        () => "resolved",
        (error: unknown) => error,
      ),
      new Promise<string>((resolveTimeout) => setTimeout(() => resolveTimeout("timed-out"), 500)),
    ]);
    expect(outcome).toBeInstanceOf(Error);
    await ioSup.stopAll().catch(() => undefined);
  });

  it("starts a plugin again when its process closes the control pipe during its start", async () => {
    const early: PluginManifest = { id: "dev.tantalar.plugin.early-exit", version: "0.1.0", protocolVersion: 1,
      provides: ["dev.tantalar.capability.early-exit"], requires: [], subscriptions: [], entry: { command: "sh" } };
    // The first process answers the handshake without a control pipe, so the next write fails before its exit is known.
    const marker = join(dir, "early-exit-started");
    const script = `read -r line; id=$(printf %s "$line" | sed 's/.*"id":"\\([^"]*\\)".*/\\1/')
answer() { printf '{"id":"%s","result":%s}\\n' "$id" "$1"; }
if [ ! -e "$MARKER" ]; then touch "$MARKER"; exec 0<&-; answer "$HELLO"; sleep 0.3; exit 1; fi
answer "$HELLO"
while read -r line; do id=$(printf %s "$line" | sed 's/.*"id":"\\([^"]*\\)".*/\\1/'); answer '{"ok":true}'; done`;
    const sup = new Supervisor({ bus, container, scheduler, healthIntervalMs: 60_000,
      restartPolicy: { ...policy, initialBackoffMs: 10 },
      resolveEntry: () => ({ command: "sh", args: ["-c", script], env: { MARKER: marker, HELLO: JSON.stringify({ manifest: early, protocolVersion: 1 }) } }) });
    try {
      expect(await sup.mount(early, {}).catch((error: Error) => error)).toMatchObject({ state: "restarting" });
      await vi.waitFor(() => expect(sup.get(early.id)?.state).toBe("healthy"), 5000);
      expect(sup.get(early.id)?.restartCount).toBe(1);
      expect(container.resolve("dev.tantalar.capability.early-exit").pluginId).toBe(early.id);
    } finally { await sup.stopAll().catch(() => undefined); }
  });

  it("marks failed when restarts exceed the window policy", async () => {
    const crashy: PluginManifest = {
      id: "dev.tantalar.plugin.crashy",
      version: "0.1.0",
      protocolVersion: 1,
      provides: ["dev.tantalar.capability.crashy.noop"], // non-empty per contract
      requires: [],
      subscriptions: [],
      entry: { command: "node --bad-flag-crashy" }, // exits immediately every time
    };
    const tight: RestartPolicy = {
      initialBackoffMs: 10,
      maxBackoffMs: 20,
      backoffMultiplier: 1,
      windowMs: 60_000,
      maxRestartsInWindow: 2,
    };
    const sup = new Supervisor({
      bus,
      container,
      scheduler,
      restartPolicy: tight,
      healthIntervalMs: 5000,
      resolveEntry: (m) => {
        const [cmd, ...rest] = m.entry.command.split(" ");
        return { command: cmd ?? "node", args: rest.filter(Boolean), env: {} };
      },
    });
    await sup.mount(crashy, {});
    await new Promise((r) => setTimeout(r, 800));
    expect(sup.get(crashy.id)?.state).toBe("failed");
    const failed = await bus.read({ typePrefix: "dev.tantalar.event.plugin.failed" });
    expect(failed.some((e) => e.subject === crashy.id)).toBe(true);
    await sup.stopAll().catch(() => undefined);
  });
});
