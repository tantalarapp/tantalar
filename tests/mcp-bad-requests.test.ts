/** the MCP port with broken requests from a client without a key. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Kysely } from "kysely";
import { EventTypes } from "@tantalar/contracts";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { availablePort } from "./support/local-port.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const MCP = "dev.tantalar.plugin.mcp";
const core = (name: string) => `dev.tantalar.capability.${name}`;

describe("MCP server", () => {
  let db: Kysely<Db>, bus: EventBus, supervisor: Supervisor, port: number;

  beforeEach(async () => {
    port = await availablePort();
    const dir = mkdtempSync(join(tmpdir(), "tantalar-flows-mcp-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    bus = new EventBus(db);
    const container = new ServiceContainer();
    const provide = (name: string, invoke: (operation: string, payload: Record<string, unknown>) => Promise<unknown>) =>
      container.register({ pluginId: "core", capability: core(name), invoke: invoke as never });
    provide("event.emit", async () => ({ ok: true }));
    provide("log", async () => ({ ok: true }));
    provide("auth.introspection", async (_operation, payload) => payload["api_key"] === "reader"
      ? { valid: true, identity: "reader", scopes: ["events.read"] } : { valid: false, identity: "", scopes: [] });
    // The same body as kernel.ts:592.
    provide("mcp.activity.read", async (_operation, payload) => ({ events: await bus.read({
      limit: Math.min(200, Math.max(1, Number(payload.limit ?? 50))),
      ...(typeof payload.afterEventId === "string" ? { afterEventId: payload.afterEventId } : {}),
    }) }));
    provide("mcp.operation.read", async () => ({ plugins: [] }));
    provide("mcp.config.read", async () => ({ yaml: "" }));
    supervisor = new Supervisor({
      bus, container, scheduler: new Scheduler(db, 100_000), healthIntervalMs: 60_000,
      restartPolicy: { initialBackoffMs: 50, maxBackoffMs: 100, backoffMultiplier: 2, windowMs: 60_000, maxRestartsInWindow: 5 },
      resolveEntry: () => ({ command: "node", args: [resolve("plugins/mcp-server/dist/plugin.js")], env: {} }),
    });
    const mounted = await supervisor.mount({
      id: MCP, version: "0.1.0", protocolVersion: 1, provides: [core("mcp.status")],
      requires: ["auth.introspection", "event.emit", "mcp.activity.read", "mcp.operation.read", "mcp.config.read"].map(core),
      subscriptions: [], entry: { command: "node dist/plugin.js" },
    }, { http: { enabled: true, bind: "127.0.0.1", port }, mutatingToolsEnabled: false, limits: { timeoutMs: 5000, maxResultBytes: 1_048_576, rateLimitPerMinute: 1000 } });
    expect(mounted.state).toBe("healthy");
  });
  afterEach(async () => {
    try { await supervisor.stopAll(); await db.destroy(); } finally { cleanupTempDirectories(); }
  });

  const send = (body: string, key?: string) => fetch(`http://127.0.0.1:${port}/`, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-tantalar-key": key } : {}) }, body, signal: AbortSignal.timeout(5000),
  });
  const crashes = async () => (await db.selectFrom("events").select("type").where("type", "in", [EventTypes.PluginCrashed, EventTypes.PluginFailed]).execute()).map(row => row.type);
  const settle = () => new Promise(done => setTimeout(done, 700));

  it("answers a request with the JSON body null", async () => {
    const status = await send("null").then(res => res.status, () => "connection lost");
    await settle();
    expect.soft(await crashes()).toEqual([]);
    expect(status).toBeTypeOf("number");
  });

  it("stays up when a client disconnects in the middle of a request", async () => {
    await new Promise<void>((done, reject) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"jsonrpc\":", () => {
          setTimeout(() => { socket.destroy(); done(); }, 100);
        });
      });
      socket.on("error", reject);
    });
    await settle();
    expect(await crashes()).toEqual([]);
  });

  it("keeps the order of the checks: a broken body first, then the key", async () => {
    for (const body of ["[]", "\"text\"", "7"]) {
      const res = await send(body);
      expect(res.status, body).toBe(400);
      expect(await res.json(), body).toMatchObject({ id: null, error: { code: -32600 } });
    }
    const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(await (await send(call)).json()).toMatchObject({ error: { code: -32001, message: "unauthorized" } });
    expect(await (await send(call, "reader")).json()).toMatchObject({ result: {} });
    // An error without a key never shows internal text.
    expect(await (await send("{")).json()).toMatchObject({ error: { code: -32700, message: "parse error" } });
  });
});
