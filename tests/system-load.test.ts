import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { EventTypes } from "@tantalar/contracts";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import {
  SystemLoadMonitor,
  parseSystemLoadEvent,
  computeLinuxCpuUsage,
  computeOsCpuUsage,
  parseProcMemInfo,
  parseProcStatCpu,
  type SystemLoadChangedPayload,
  type SystemLoadSample,
} from "../apps/server/src/system-load.js";

function baseSample(overrides: Partial<SystemLoadSample> = {}): SystemLoadSample {
  return {
    cpuUsagePercent: 18,
    load1m: 1.2,
    load5m: 1.0,
    load15m: 0.9,
    cpuCount: 8,
    ioWaitPercent: 2.0,
    memoryTotalBytes: 16 * 1024 ** 3,
    memoryAvailableBytes: 8 * 1024 ** 3,
    eventLoopLagMs: 12,
    ...overrides,
  };
}

describe("procfs parsers", () => {
  it("parses aggregate CPU counters from /proc/stat without double-counting guest time (N2)", () => {
    // 10 columns including guest (30) and guest_nice (10) which Linux already folds into user/nice.
    const parsed = parseProcStatCpu("cpu  100 10 50 800 40 0 0 0 30 10\ncpu0 50 5 25 400 20 0 0 0 15 5\n");
    expect(parsed).toEqual({ idle: 800, iowait: 40, total: 1000 });
    expect(parseProcStatCpu("invalid")).toBeNull();
    expect(parseProcStatCpu("cpu  10 20")).toBeNull();
  });

  it("excludes iowait from Linux active CPU usage percentage (B1, N3)", () => {
    const first = parseProcStatCpu("cpu  100 0 0 900 0 0 0 0 0 0\n")!;
    // Next interval (+1000 ticks): 60 user (6%), 40 idle (4%), 900 iowait (90%).
    const second = parseProcStatCpu("cpu  160 0 0 940 900 0 0 0 0 0\n")!;
    expect(computeLinuxCpuUsage(first, second)).toEqual({
      cpuUsagePercent: 6,
      ioWaitPercent: 90,
    });
    expect(computeOsCpuUsage({ idle: 500, total: 1000 }, { idle: 600, total: 2000 })).toBe(90);
  });

  it("parses MemTotal and MemAvailable from /proc/meminfo", () => {
    const parsed = parseProcMemInfo(
      "MemTotal:       16384000 kB\nMemFree:          512000 kB\nMemAvailable:    4096000 kB\n",
    );
    expect(parsed).toEqual({
      totalBytes: 16384000 * 1024,
      availableBytes: 4096000 * 1024,
    });
    expect(parseProcMemInfo("MemTotal: 0 kB\nMemAvailable: 0 kB\n")).toBeNull();
    expect(parseProcMemInfo("MemFree: 512000 kB\n")).toBeNull();
  });
});

describe("SystemLoadMonitor", () => {
  it("ignores brief spikes shorter than sustainMs", async () => {
    let clock = 1_700_000_000_000;
    let current = baseSample({ load1m: 16, cpuCount: 8 });
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
      recoverMs: 30_000,
    });

    await monitor.tick();
    clock += 10_000;
    await monitor.tick();
    clock += 10_000;
    await monitor.tick();
    expect(emitted).toHaveLength(0);
    expect(monitor.snapshot().level).toBe("normal");

    // Drops back to normal before 30s sustain window completes.
    current = baseSample({ load1m: 2, cpuCount: 8 });
    clock += 10_000;
    await monitor.tick();
    expect(emitted).toHaveLength(0);
    expect(monitor.snapshot().level).toBe("normal");
  });

  it("emits high, escalates to critical, holds through hysteresis band, and emits one recovery", async () => {
    let clock = 1_700_000_000_000;
    let current = baseSample({ load1m: 14, cpuCount: 8, ioWaitPercent: 32 }); // 1.75x CPU + 32% I/O wait
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
      escalateMs: 15_000,
      recoverMs: 30_000,
    });

    await monitor.tick();
    clock += 15_000;
    await monitor.tick();
    expect(emitted).toHaveLength(0);

    clock += 15_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      level: "high",
      previous: "normal",
      reasons: ["cpu_load", "io_wait"],
      loadPerCpu: 1.75,
      ioWaitPercent: 32,
    });
    expect(monitor.publicStatus().overloaded).toBe(true);

    // Escalate to critical after 15s sustained critical load.
    current = baseSample({ load1m: 24, cpuCount: 8, ioWaitPercent: 58 }); // 3.0x CPU + 58% I/O wait
    clock += 5_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    clock += 15_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({
      level: "critical",
      previous: "high",
      reasons: ["cpu_load", "io_wait"],
    });

    // Inside hysteresis band (1.3x CPU < 1.5 high, >= 1.2 recover): stays critical, does not flap.
    current = baseSample({ load1m: 10.4, cpuCount: 8, ioWaitPercent: 18 });
    clock += 20_000;
    await monitor.tick();
    clock += 20_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    expect(monitor.snapshot().level).toBe("critical");

    // Below recovery thresholds for 30s -> single recovery event.
    current = baseSample({ load1m: 2.0, cpuCount: 8, ioWaitPercent: 4 });
    clock += 10_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(3);
    expect(emitted[2]).toMatchObject({
      level: "normal",
      previous: "critical",
      reasons: [],
    });
    expect(monitor.publicStatus().overloaded).toBe(false);
    expect(monitor.snapshot().since).toBeNull();
  });

  it("alerts immediately after a multi-second server stall without waiting for sustainMs", async () => {
    let clock = 1_700_000_000_000;
    let current = baseSample({ eventLoopLagMs: 12_500 });
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
      recoverMs: 30_000,
    });

    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      level: "critical",
      previous: "normal",
      reasons: ["event_loop"],
      eventLoopLagMs: 12_500,
    });

    // Stays alerted until normal samples sustain for recoverMs.
    current = baseSample({ eventLoopLagMs: 25 });
    clock += 15_000;
    await monitor.tick();
    expect(monitor.snapshot().level).toBe("critical");
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ level: "normal", previous: "critical" });
  });

  it("alerts on sustained low available memory", async () => {
    let clock = 1_700_000_000_000;
    const total = 16 * 1024 ** 3;
    const current = baseSample({ memoryTotalBytes: total, memoryAvailableBytes: Math.round(total * 0.08) }); // 92% used
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
    });

    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ level: "high", reasons: ["memory"], memoryUsedPercent: 92 });
  });

  it("recovers cleanly when an unrelated signal stays inside its recovery band (B1)", async () => {
    let clock = 1_700_000_000_000;
    const total = 16 * 1024 ** 3;
    const avail87 = Math.round(total * 0.13); // 87% used: >= 85% recover, < 90% high
    let current = baseSample({ load1m: 14, cpuCount: 8, memoryTotalBytes: total, memoryAvailableBytes: avail87 });
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
      recoverMs: 30_000,
    });

    // CPU spike raises high; memory at 87% is NOT an active reason.
    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ level: "high", reasons: ["cpu_load"] });

    // CPU returns to idle while memory stays at 87% -> must recover.
    current = baseSample({ load1m: 1.0, cpuCount: 8, memoryTotalBytes: total, memoryAvailableBytes: avail87 });
    clock += 10_000;
    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ level: "normal", previous: "high", reasons: [] });
  });

  it("skips memory alerting on macOS and when reclaimable memory is unavailable (B2)", async () => {
    let clock = 1_700_000_000_000;
    const emitted: SystemLoadChangedPayload[] = [];
    const darwinMonitor = new SystemLoadMonitor({
      now: () => clock,
      platform: "darwin",
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 0,
    });
    expect(darwinMonitor.snapshot().memoryAvailableBytes).toBeNull();
    expect(darwinMonitor.snapshot().memoryUsedPercent).toBeNull();

    const nullMemMonitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => baseSample({ memoryAvailableBytes: null }),
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 0,
    });
    await nullMemMonitor.tick();
    clock += 60_000;
    await nullMemMonitor.tick();
    expect(emitted).toHaveLength(0);
    expect(nullMemMonitor.snapshot().level).toBe("normal");
    expect(nullMemMonitor.snapshot().memoryUsedPercent).toBeNull();
  });

  it("requires escalateMs before opening at critical and preserves stall text during recovery (N5, N6)", async () => {
    let clock = 1_700_000_000_000;
    let current = baseSample({ load1m: 14, cpuCount: 8 }); // high (1.75x)
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
      escalateMs: 15_000,
      recoverMs: 30_000,
    });

    // 25s of high load, then one critical sample at 30s -> must open at high, not critical.
    await monitor.tick();
    clock += 25_000;
    await monitor.tick();
    current = baseSample({ load1m: 24, cpuCount: 8 }); // critical (3.0x)
    clock += 5_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ level: "high", previous: "normal" });

    // 15s later still critical -> escalates to critical.
    clock += 15_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ level: "critical", previous: "high" });

    // Separate monitor: verify stall summary does not show "12ms" during recovery hold.
    let stallClock = 1_700_000_000_000;
    let stallSample = baseSample({ eventLoopLagMs: 12_500 });
    const stallMonitor = new SystemLoadMonitor({
      now: () => stallClock,
      sample: async () => stallSample,
      publish: () => undefined,
      recoverMs: 30_000,
    });
    await stallMonitor.tick();
    expect(stallMonitor.snapshot().summary).toBe("Server paused for 12.5s.");
    stallSample = baseSample({ eventLoopLagMs: 12 });
    stallClock += 10_000;
    await stallMonitor.tick();
    expect(stallMonitor.snapshot().level).toBe("critical");
    expect(stallMonitor.snapshot().summary).toBe("Server paused for 12.5s.");
    expect(stallMonitor.snapshot().eventLoopLagMs).toBe(12_500);
  });

  it("alerts and recovers on sustained CPU percentage even when load average is unavailable", async () => {
    let clock = 1_700_000_000_000;
    let current = baseSample({ cpuUsagePercent: 90, load1m: null, load5m: null, load15m: null });
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
      escalateMs: 15_000,
      recoverMs: 30_000,
    });

    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ level: "high", reasons: ["cpu_load"], cpuUsagePercent: 90, summary: "CPU at 90%." });

    // Stays active in hysteresis band (80% >= 75% recover).
    current = baseSample({ cpuUsagePercent: 80, load1m: null });
    clock += 30_000;
    await monitor.tick();
    expect(monitor.snapshot().level).toBe("high");

    // Drops below 75% for 30s -> recovers.
    current = baseSample({ cpuUsagePercent: 40, load1m: null });
    clock += 10_000;
    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ level: "normal", previous: "high" });
  });

  it("explains load-queue alerts without blaming a calm CPU percentage and keeps sub-signals separate (B2, N1)", async () => {
    let clock = 1_700_000_000_000;
    // Calm CPU (12%) but heavy task queue (load 24 on 8 CPUs = 3.0x).
    let current = baseSample({ cpuUsagePercent: 12, load1m: 24, cpuCount: 8 });
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
      escalateMs: 15_000,
      recoverMs: 30_000,
    });

    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.summary).toBe("Too many tasks waiting on CPU or drives.");
    expect(emitted[0]!.summary).not.toContain("12%");

    // Queue clears (load 0.8x) while CPU sits in its own recovery band (78% < 85% high, >= 75% recover):
    // must still recover because usage never caused the alert.
    current = baseSample({ cpuUsagePercent: 78, load1m: 6.4, cpuCount: 8 });
    clock += 10_000;
    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ level: "normal", previous: "critical" });
  });

  it("ignores wall-clock jumps when measuring monotonic tick drift (N2)", async () => {
    let wallClock = 1_700_000_000_000;
    let monoClock = 10_000;
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => wallClock,
      monotonicNow: () => monoClock,
      platform: "darwin",
      publish: (payload) => { emitted.push(payload); },
      intervalMs: 1_000,
      sustainMs: 30_000,
    });
    await monitor.tick();
    // Simulate a +1 hour NTP / wall-clock jump with normal monotonic progression.
    wallClock += 3_600_000;
    monoClock += 1_000;
    await monitor.tick();
    expect(emitted).toHaveLength(0);
    expect(monitor.snapshot().level).toBe("normal");
  });

  it("steps down from critical to high after sustained moderate load", async () => {
    let clock = 1_700_000_000_000;
    let current = baseSample({ cpuUsagePercent: 97, load1m: null });
    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => current,
      publish: (payload) => { emitted.push(payload); },
      sustainMs: 30_000,
      escalateMs: 15_000,
      recoverMs: 30_000,
    });

    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ level: "critical", previous: "normal" });

    // Load drops into the high band (88% < 95% critical, >= 85% high).
    current = baseSample({ cpuUsagePercent: 88, load1m: null });
    clock += 10_000;
    await monitor.tick();
    expect(monitor.snapshot().level).toBe("critical");

    // Still moderate after 30s -> steps down from critical to high.
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ level: "high", previous: "critical" });
    expect(monitor.snapshot().level).toBe("high");

    // Drops below recovery -> transitions from high to normal.
    current = baseSample({ cpuUsagePercent: 40, load1m: null });
    clock += 10_000;
    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(3);
    expect(emitted[2]).toMatchObject({ level: "normal", previous: "high" });
  });

  it("restores the last elevated alert level on restart so recovery alerts still fire", async () => {
    let clock = 1_700_000_000_000;
    const restored = parseSystemLoadEvent(
      { level: "critical", previous: "high", reasons: ["cpu_load"], summary: "CPU at 98%." },
      new Date(clock - 60_000).toISOString(),
    );
    expect(restored).toMatchObject({ level: "critical", reasons: ["cpu_load"], summary: "CPU at 98%." });
    expect(parseSystemLoadEvent({ level: "normal", previous: "high", reasons: [] })).toBeUndefined();

    const emitted: SystemLoadChangedPayload[] = [];
    const monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => baseSample({ cpuUsagePercent: 20, load1m: 0.5 }),
      publish: (payload) => { emitted.push(payload); },
      recoverMs: 30_000,
      initialState: restored,
    });
    expect(monitor.snapshot().level).toBe("critical");
    await monitor.tick();
    clock += 30_000;
    await monitor.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ level: "normal", previous: "critical" });
  });
});

describe("System load HTTP routes and diagnostics integration", () => {
  let db: Kysely<Db>;
  let auth: AuthService;
  let bus: EventBus;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let address = "";
  let adminCookie = "";
  let adminCsrf = "";
  let viewerCookie = "";
  let adminId = "";
  let servingKey = "";
  let limitedKey = "";
  let monitor: SystemLoadMonitor;
  let clock = 1_700_000_000_000;
  let sample = baseSample();

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-sysload-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    auth = new AuthService(db);
    bus = new EventBus(db);
    const container = new ServiceContainer();
    const supervisor = { list: () => [] } as unknown as Supervisor;
    monitor = new SystemLoadMonitor({
      now: () => clock,
      sample: async () => sample,
      publish: (payload) => bus.publish({ type: EventTypes.SystemLoadChanged, producer: "core", payload }),
      sustainMs: 10_000,
      recoverMs: 10_000,
    });
    app = await buildServer({
      auth,
      db,
      bus,
      supervisor,
      container,
      ready: () => true,
      systemLoad: monitor,
      ops: {
        auth,
        db,
        bus,
        supervisor,
        container,
        ready: () => true,
        dataDir: dir,
      },
      serving: (invoke) => ({
        invoke: async (op, payload) => {
          if (op === "authorize") return { allowed: true, libraryIds: ["lib-1"] };
          if (op === "session-touch") return { touched: String(payload.sessionId) };
          if (op === "session-state") return { sessionId: String(payload.sessionId), userId: adminId, fileId: "f-1" };
          return invoke(op, payload);
        },
        requireAuth: async () => null,
      }),
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    address = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    adminId = await auth.createUser("admin", "password-admin-1", "admin");
    await auth.createUser("viewer", "password-viewer-1", "viewer");

    const loginAdmin = await fetch(`${address}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "password-admin-1" }),
    });
    adminCookie = (loginAdmin.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    adminCsrf = ((await loginAdmin.json()) as { csrfToken: string }).csrfToken;

    const loginViewer = await fetch(`${address}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "viewer", password: "password-viewer-1" }),
    });
    viewerCookie = (loginViewer.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

    servingKey = (await auth.createApiKey("player-key", ["serving.read"])).key;
    limitedKey = (await auth.createApiKey("library-only", ["library.read"])).key;
  });

  afterAll(async () => {
    await monitor.stop();
    await app.close();
    await db.destroy();
    cleanupTempDirectories();
  });

  it("enforces auth and scopes on GET /api/v1/system/load and exposes load in diagnostics and session touch", async () => {
    const unauth = await fetch(`${address}/api/v1/system/load`);
    expect(unauth.status).toBe(401);

    const forbidden = await fetch(`${address}/api/v1/system/load`, {
      headers: { authorization: `Bearer ${limitedKey}` },
    });
    expect(forbidden.status).toBe(403);

    const byKey = await fetch(`${address}/api/v1/system/load`, {
      headers: { authorization: `Bearer ${servingKey}` },
    });
    expect(byKey.status).toBe(200);
    expect(await byKey.json()).toMatchObject({ level: "normal", overloaded: false });

    // Drive sustained overload and confirm event, viewer endpoint, diagnostics and playback touch all reflect it.
    sample = baseSample({ load1m: 16, cpuCount: 8, ioWaitPercent: 42 });
    await monitor.tick();
    clock += 10_000;
    await monitor.tick();

    const events = await bus.read({ typePrefix: EventTypes.SystemLoadChanged, limit: 5 });
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ level: "high", previous: "normal", reasons: ["cpu_load", "io_wait"] });

    const viewerRes = await fetch(`${address}/api/v1/system/load`, { headers: { cookie: viewerCookie } });
    expect(viewerRes.status).toBe(200);
    const viewerBody = (await viewerRes.json()) as Record<string, unknown>;
    expect(viewerBody).toMatchObject({ level: "high", overloaded: true, reasons: ["cpu_load", "io_wait"] });
    expect(viewerBody).not.toHaveProperty("memoryTotalBytes");
    expect(viewerBody).not.toHaveProperty("cpuCount");

    const diagRes = await fetch(`${address}/api/v1/system/diagnostics`, { headers: { cookie: adminCookie } });
    expect(diagRes.status).toBe(200);
    const diagBody = (await diagRes.json()) as { resources: { host: { load?: Record<string, unknown> } } };
    expect(diagBody.resources.host.load).toMatchObject({
      level: "high",
      reasons: ["cpu_load", "io_wait"],
      cpuCount: 8,
      loadPerCpu: 2,
      ioWaitPercent: 42,
    });

    const touchRes = await fetch(`${address}/api/v1/playback-session/sess-1/touch`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie, "x-csrf-token": adminCsrf },
      body: JSON.stringify({ positionMs: 1000, durationMs: 60000 }),
    });
    expect(touchRes.status).toBe(200);
    expect(await touchRes.json()).toMatchObject({
      touched: "sess-1",
      serverLoad: { level: "high", overloaded: true, reasons: ["cpu_load", "io_wait"] },
    });

    // Notification preferences accept the system load toggle.
    const prefRes = await fetch(`${address}/api/v1/users/${adminId}/ui-preferences`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: adminCookie, "x-csrf-token": adminCsrf },
      body: JSON.stringify({ preferences: { notifications: { events: { system: false } } } }),
    });
    expect(prefRes.status).toBe(200);
  });
});
