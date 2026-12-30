/**
 * Core keeps the `revision` answer of a plugin until the plugin says that it
 * changed. It never keeps an answer that a change can already have made old.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginManifest } from "@tantalar/contracts";

const CAPABILITY = "dev.tantalar.capability.titles";
const TITLES: PluginManifest = {
  id: "dev.tantalar.plugin.titles", version: "0.1.0", protocolVersion: 1,
  provides: [CAPABILITY], requires: [], subscriptions: [], entry: { command: "node plugin.js" },
};

class FakeProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  /** Calls that wait for their answer. */
  calls: string[] = [];
  constructor() {
    super();
    createInterface({ input: this.stdin }).on("line", (line) => {
      const { id, op } = JSON.parse(line) as { id: string; op: string };
      if (op === "handshake") this.send({ id, result: { manifest: TITLES, protocolVersion: 1 } });
      else if (op === "call") this.calls.push(id);
      else this.send({ id, result: { ok: true } });
    });
  }
  send(...messages: unknown[]): void { this.stdout.write(messages.map(message => JSON.stringify(message) + "\n").join("")); }
  kill(): boolean { queueMicrotask(() => this.emit("exit", 0, null)); return true; }
}

const spawned: FakeProc[] = [];
vi.mock("node:child_process", () => ({ spawn: () => { const proc = new FakeProc(); spawned.push(proc); return proc; } }));

const { ServiceContainer } = await import("../apps/server/src/container.js");
const { Supervisor } = await import("../apps/server/src/supervisor.js");

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
const changed = { op: "revision-changed" };
let container: InstanceType<typeof ServiceContainer>;
let supervisor: InstanceType<typeof Supervisor>;

/** Ask for the revision. With `answer`, the plugin gets a call and sends these frames after or before its answer. */
async function revision(answer?: { value: Record<string, unknown>; before?: unknown[]; after?: unknown[] }): Promise<unknown> {
  const proc = spawned.at(-1)!;
  const asked = container.resolve(CAPABILITY).invoke("revision", {});
  await flush();
  expect(proc.calls).toHaveLength(answer ? 1 : 0);
  if (answer) proc.send(...answer.before ?? [], { id: proc.calls.shift(), result: { value: answer.value } }, ...answer.after ?? []);
  return (await asked as { revision: unknown }).revision;
}

beforeEach(async () => {
  spawned.length = 0;
  container = new ServiceContainer();
  supervisor = new Supervisor({
    bus: { publish: async () => undefined } as never, container, scheduler: { removeJobsFor: async () => undefined } as never,
    restartPolicy: { maxRestartsInWindow: 5, windowMs: 60_000, initialBackoffMs: 1, backoffMultiplier: 1, maxBackoffMs: 1 },
    resolveEntry: () => ({ command: "node", args: [], env: {} }),
  });
  await supervisor.mount(TITLES, {});
});
afterEach(() => supervisor.stopAll());

it("asks one time, and again after the plugin says that it changed", async () => {
  expect(await revision({ value: { revision: "a", kept: true } })).toBe("a");
  expect(await revision()).toBe("a");
  expect(await revision()).toBe("a");
  spawned[0]!.send(changed);
  await flush();
  expect(await revision({ value: { revision: "b", kept: true } })).toBe("b");
  expect(await revision()).toBe("b");
});

it("does not keep an answer when a change arrives with it", async () => {
  expect(await revision({ value: { revision: "a", kept: true }, before: [changed] })).toBe("a");
  expect(await revision({ value: { revision: "b", kept: true }, after: [changed] })).toBe("b");
  expect(await revision({ value: { revision: "c", kept: true } })).toBe("c");
  expect(await revision()).toBe("c");
});

it("asks each time when the plugin does not say that core can keep the answer", async () => {
  expect(await revision({ value: { revision: "a" } })).toBe("a");
  expect(await revision({ value: { revision: null, kept: false } })).toBe(null);
  expect(await revision({ value: { revision: "a" } })).toBe("a");
});

it("asks a plugin that started again", async () => {
  expect(await revision({ value: { revision: "a", kept: true } })).toBe("a");
  spawned[0]!.emit("exit", 1, null);
  await vi.waitFor(() => expect(container.hasProviders(CAPABILITY) && spawned.length).toBe(2));
  expect(await revision({ value: { revision: "b", kept: true } })).toBe("b");
  expect(await revision()).toBe("b");
});
