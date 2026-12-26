/**
 * Degraded health: the supervisor records a safe cause when a health check
 * fails, returns to healthy when a later check answers, and ignores checks
 * that finish after the plugin's process changed.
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
import { HEALTH_CHECK_TIMEOUT_MS, Supervisor, type RestartPolicy } from "../apps/server/src/supervisor.js";
import type { PluginManifest } from "@tantalar/contracts";

const manifest: PluginManifest = {
  id: "dev.tantalar.plugin.health-probe",
  version: "0.1.0",
  protocolVersion: 1,
  provides: ["dev.tantalar.capability.health-probe"],
  requires: [],
  subscriptions: [],
  entry: { command: "node" },
};

// A plugin that stops answering health checks while muted.
const script = `
  const { createInterface } = require('node:readline');
  let muted = false;
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, op, payload } = JSON.parse(line);
    if (op === 'ping' && muted) return;
    if (op === 'call') muted = payload.operation === 'mute';
    const result = op === 'handshake' ? { manifest: ${JSON.stringify(manifest)}, protocolVersion: 1 }
      : op === 'ping' ? { pong: payload.nonce } : op === 'call' ? { value: muted } : { ok: true };
    process.stdout.write(JSON.stringify({ id, result }) + '\\n');
  });
`;

const INTERVAL_MS = 150;
const policy: RestartPolicy = { initialBackoffMs: 100, maxBackoffMs: 1000, backoffMultiplier: 2, windowMs: 60_000, maxRestartsInWindow: 5 };
let db: Kysely<Db>;
let dir: string;

function supervisorWith(restartPolicy: RestartPolicy) {
  const container = new ServiceContainer();
  const supervisor = new Supervisor({
    bus: new EventBus(db), container, scheduler: new Scheduler(db), restartPolicy, healthIntervalMs: INTERVAL_MS,
    resolveEntry: () => ({ command: process.execPath, args: ["--eval", script], env: {} }),
  });
  const call = (operation: string) => container.resolve("dev.tantalar.capability.health-probe").invoke(operation, {});
  return { supervisor, call };
}

async function until(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-sup-health-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
});

afterAll(async () => {
  try { await db.destroy(); } finally { cleanupTempDirectories(); }
});

describe("plugin health checks", () => {
  it("records why a plugin is degraded and returns it to healthy when checks answer again", async () => {
    const { supervisor, call } = supervisorWith(policy);
    try {
      await supervisor.mount(manifest, {});
      expect(supervisor.get(manifest.id)?.state).toBe("healthy");
      expect(supervisor.get(manifest.id)?.healthIssue).toBeUndefined();

      const mutedAt = Date.now();
      await call("mute");
      await until(() => (supervisor.get(manifest.id)?.healthIssue?.missedChecks ?? 0) >= 2, HEALTH_CHECK_TIMEOUT_MS * 3);
      const degraded = supervisor.get(manifest.id)!;
      expect(degraded.state).toBe("degraded");
      expect(degraded.healthIssue).toMatchObject({ reason: "no-reply", timeoutMs: HEALTH_CHECK_TIMEOUT_MS, intervalMs: INTERVAL_MS });
      // The run keeps the time of its first missed check while later checks also miss.
      const since = Date.parse(degraded.healthIssue!.since);
      expect(since).toBeGreaterThanOrEqual(mutedAt);
      expect(since).toBeLessThanOrEqual(mutedAt + HEALTH_CHECK_TIMEOUT_MS + INTERVAL_MS * 2);
      // Only fixed fields reach the API: no raw error text.
      expect(Object.keys(degraded.healthIssue!).sort()).toEqual(["intervalMs", "missedChecks", "reason", "since", "timeoutMs"]);
      expect(supervisor.list().find(p => p.manifest.id === manifest.id)?.healthIssue?.reason).toBe("no-reply");
      // A degraded plugin still takes work, as before. This call also unmutes it.
      expect(await call("probe")).toBe(false);

      // Checks sent while muted time out after newer checks answered; they must not undo the recovery.
      await until(() => supervisor.get(manifest.id)?.state === "healthy", HEALTH_CHECK_TIMEOUT_MS * 2);
      await wait(HEALTH_CHECK_TIMEOUT_MS + INTERVAL_MS);
      expect(supervisor.get(manifest.id)?.state).toBe("healthy");
      expect(supervisor.get(manifest.id)?.healthIssue).toBeUndefined();
      expect(supervisor.get(manifest.id)?.restartCount).toBe(0);
    } finally {
      await supervisor.stopAll();
    }
  }, 20_000);

  it("reports an unavailable command pipe without exposing the underlying error", async () => {
    const { supervisor } = supervisorWith(policy);
    try {
      await supervisor.mount(manifest, {});
      const pipe = supervisor.testGetProc(manifest.id)!.stdin!;
      const closed = vi.spyOn(pipe, "writableEnded", "get").mockReturnValue(true);
      try {
        await until(() => supervisor.get(manifest.id)?.state === "degraded", HEALTH_CHECK_TIMEOUT_MS);
        expect(supervisor.get(manifest.id)?.healthIssue?.reason).toBe("not-reachable");
      } finally {
        closed.mockRestore();
      }
      await until(() => supervisor.get(manifest.id)?.state === "healthy", HEALTH_CHECK_TIMEOUT_MS);
      expect(supervisor.get(manifest.id)?.healthIssue).toBeUndefined();
    } finally {
      await supervisor.stopAll();
    }
  });

  it("ignores checks that finish after the process stopped, so a failed plugin stays failed", async () => {
    const { supervisor, call } = supervisorWith({ ...policy, maxRestartsInWindow: 0 });
    try {
      await supervisor.mount(manifest, {});
      await call("mute");
      await until(() => supervisor.get(manifest.id)?.state === "degraded", HEALTH_CHECK_TIMEOUT_MS * 3);
      supervisor.testGetProc(manifest.id)!.kill("SIGKILL");
      await until(() => supervisor.get(manifest.id)?.state === "failed", 5_000);
      // In-flight checks resolve on exit or time out later; neither may change the state.
      await wait(HEALTH_CHECK_TIMEOUT_MS + INTERVAL_MS * 2);
      const failed = supervisor.get(manifest.id)!;
      expect(failed.state).toBe("failed");
      expect(failed.healthIssue).toBeUndefined();
    } finally {
      await supervisor.stopAll();
    }
  }, 20_000);

  it("does not apply an old check to a plugin that was restarted while the check was in flight", async () => {
    const { supervisor, call } = supervisorWith(policy);
    try {
      await supervisor.mount(manifest, {});
      await call("mute");
      await wait(INTERVAL_MS * 2);
      await supervisor.restart(manifest.id);
      await wait(HEALTH_CHECK_TIMEOUT_MS + INTERVAL_MS * 2);
      expect(supervisor.get(manifest.id)?.state).toBe("healthy");
      expect(supervisor.get(manifest.id)?.healthIssue).toBeUndefined();
    } finally {
      await supervisor.stopAll();
    }
  }, 20_000);
});
