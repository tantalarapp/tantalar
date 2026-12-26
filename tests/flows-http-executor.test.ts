/**
 * Negative security suite for the guarded `action.http` executor:
 * SSRF and metadata blocking, DNS rebinding and pinning, redirects, body
 * caps, timeouts and secret redaction, plus one end-to-end FlowEngine run.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Kysely } from "kysely";
import { EventTypes, type EventEnvelope } from "@tantalar/contracts";
import type { FlowsPolicy } from "@tantalar/config";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { FlowStore, parseFlowInput } from "../apps/server/src/flows.js";
import { FlowEngine, type FlowActionContext, type FlowHttpRequest } from "../apps/server/src/flow-engine.js";
import { classifyFlowAddress, FLOW_SECRET_OWNER, GuardedHttpExecutor, redactFlowSecrets, type FlowDnsLookup } from "../apps/server/src/flow-http.js";
import { SecretStore } from "../apps/server/src/secret-store.js";

interface Seen { method: string; url: string; headers: IncomingMessage["headers"]; body: string; local: string }

const STORE_SECRET = "store-secret-Value-7f3a91";
const ENV_SECRET = "env-secret-Value-c0ffee42";

let server: Server;
let port = 0;
let seen: Seen[] = [];
let altServer: Server;
let altPort = 0;

function handler(req: IncomingMessage, res: import("node:http").ServerResponse) {
  const chunks: Buffer[] = [];
  req.on("data", chunk => chunks.push(chunk));
  req.on("end", () => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8"), local: req.socket.localAddress ?? "" });
    const path = (req.url ?? "").split("?")[0];
    if (path === "/echo") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") }));
    } else if (path === "/redirect") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    } else if (path === "/big") {
      res.writeHead(200, { "content-type": "text/plain" });
      const block = Buffer.alloc(64 * 1024, "a");
      let sent = 0;
      const write = () => {
        while (sent < 16 && res.write(block)) sent += 1;
        if (sent < 16) res.once("drain", () => { sent += 1; write(); });
        else res.end();
      };
      res.on("error", () => undefined);
      write();
    } else if (path === "/echo-at") {
      // Echo the Authorization value after `offset` filler characters.
      const query = new URL(req.url ?? "", "http://x").searchParams;
      const offset = Number(query.get("offset") ?? 0);
      const secret = String(req.headers["authorization"] ?? "");
      if (query.get("where") === "type") {
        res.writeHead(200, { "content-type": `text/plain; ${"x".repeat(offset)}${secret}` });
        res.end("ok");
      } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`${"x".repeat(offset)}${secret}${"y".repeat(Number(query.get("after") ?? 0))}`);
      }
    } else if (path === "/slow") {
      // Never answers; the client must time out.
    } else if (path === "/fail") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("upstream exploded");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
}

beforeAll(async () => {
  server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  // A second server on 127.0.0.2 proves that the socket uses the pinned address.
  altServer = createServer(handler);
  await new Promise<void>(resolve => altServer.listen(0, "127.0.0.2", resolve));
  altPort = (altServer.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  altServer.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await new Promise<void>(resolve => altServer.close(() => resolve()));
});

afterEach(() => { seen = []; });

const policy = (allowHosts: string[]): FlowsPolicy => ({ http: { allowHosts }, scripts: { enabled: false, dir: "/config/scripts" } });

function context(signal: AbortSignal = new AbortController().signal): FlowActionContext {
  return {
    flowId: "flow-1", runId: "run-1", stepId: "call", correlationId: "corr-1", causationId: null, flowChain: [], signal,
    emit: async () => { throw new Error("not used"); },
    eventContext: { correlationId: "corr-1", metadata: {} },
  };
}

const request = (url: string, extra: Partial<FlowHttpRequest> = {}): FlowHttpRequest => ({
  method: "GET", url, headers: {}, secretHeaderRefs: {}, timeoutMs: 5000, ...extra,
});

function countingLookup(answers: Array<Array<{ address: string; family: number }>>): FlowDnsLookup & { calls: string[] } {
  const calls: string[] = [];
  const lookup = (async (hostname: string) => {
    calls.push(hostname);
    return answers[Math.min(calls.length - 1, answers.length - 1)]!;
  }) as FlowDnsLookup & { calls: string[] };
  lookup.calls = calls;
  return lookup;
}

describe("address classification", () => {
  it.each([
    ["169.254.169.254", "blocked"], ["::ffff:169.254.169.254", "blocked"], ["::ffff:a9fe:a9fe", "blocked"],
    ["fe80::1", "blocked"], ["fe80::1%eth0", "blocked"], ["0.0.0.0", "blocked"], ["::", "blocked"], ["224.0.0.1", "blocked"],
    ["255.255.255.255", "blocked"], ["ff02::1", "blocked"], ["fd00:ec2::254", "blocked"], ["100.100.100.200", "blocked"],
    ["64:ff9b::a9fe:a9fe", "blocked"], ["64:ff9b::7f00:1", "blocked"], ["2002:a9fe:a9fe::1", "blocked"], ["::7f00:1", "blocked"],
    ["127.0.0.1", "loopback"], ["127.9.9.9", "loopback"], ["::1", "loopback"], ["::ffff:127.0.0.1", "loopback"],
    ["93.184.216.34", "public"], ["10.1.2.3", "public"], ["192.168.1.20", "public"], ["2606:4700::1111", "public"],
    ["not-an-ip", "blocked"],
    ["::ffff:0:a9fe:a9fe", "blocked"], ["::ffff:0:a00:1", "blocked"], ["64:ff9b:1::a00:1", "blocked"], ["2001:0:4136:e378::1", "blocked"],
    ["2001:db8::1", "public"],
  ])("%s is %s", (address, kind) => {
    expect(classifyFlowAddress(address).kind).toBe(kind);
  });
});

describe("SSRF: metadata, link-local and loopback", () => {
  it.each([
    ["169.254.169.254", 4], ["::ffff:169.254.169.254", 6], ["fe80::1", 6],
  ])("blocks an allowlisted host name that resolves to %s", async (address, family) => {
    const executor = new GuardedHttpExecutor({ policy: policy(["metadata.example.com"]), lookup: countingLookup([[{ address, family }]]) });
    await expect(executor.execute(request("http://metadata.example.com/latest/meta-data/"), context())).rejects.toThrow(/^ssrf_blocked: /);
  });

  it("blocks the metadata IP even when 0.0.0.0/0 is allowlisted", async () => {
    const executor = new GuardedHttpExecutor({ policy: policy(["0.0.0.0/0", "::/0"]) });
    await expect(executor.execute(request("http://169.254.169.254/latest/meta-data/"), context())).rejects.toThrow(/ssrf_blocked: .*169\.254\.169\.254/);
    await expect(executor.execute(request("http://[fe80::1]/"), context())).rejects.toThrow(/ssrf_blocked/);
  });

  it("blocks loopback under 0.0.0.0/0, because that entry is not a loopback entry", async () => {
    const executor = new GuardedHttpExecutor({ policy: policy(["0.0.0.0/0"]) });
    await expect(executor.execute(request(`http://127.0.0.1:${port}/echo`), context())).rejects.toThrow(/ssrf_blocked: .*loopback/);
    expect(seen).toHaveLength(0);
  });

  it("validates every DNS answer, not only the first one", async () => {
    const lookup = countingLookup([[{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }]]);
    const executor = new GuardedHttpExecutor({ policy: policy(["mixed.example.com"]), lookup });
    await expect(executor.execute(request("http://mixed.example.com/"), context())).rejects.toThrow(/ssrf_blocked/);
  });

  it("blocks DNS rebinding of an allowlisted external name to 127.0.0.1, even when 127.0.0.1 is allowlisted", async () => {
    const lookup = countingLookup([[{ address: "127.0.0.1", family: 4 }]]);
    const executor = new GuardedHttpExecutor({ policy: policy(["rebind.example.com", "127.0.0.1"]), lookup });
    await expect(executor.execute(request(`http://rebind.example.com:${port}/echo`), context())).rejects.toThrow(/ssrf_blocked: .*loopback/);
    expect(lookup.calls).toEqual(["rebind.example.com"]);
    expect(seen).toHaveLength(0);
  });

  it("refuses a host that is not allowlisted, and an empty allowlist", async () => {
    await expect(new GuardedHttpExecutor({ policy: policy(["hooks.example.com"]) }).execute(request("http://evil.example.com/"), context()))
      .rejects.toThrow(/^policy_denied: host 'evil\.example\.com'/);
    await expect(new GuardedHttpExecutor({ policy: policy([]) }).execute(request("http://hooks.example.com/"), context()))
      .rejects.toThrow(/^policy_denied: custom HTTP is disabled/);
    await expect(new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]) }).execute(request(`http://127.0.0.1:${port}/echo?api_key=abc`), context()))
      .rejects.toThrow(/credential query parameter 'api_key'/);
    expect(seen).toHaveLength(0);
  });
});

describe("DNS pinning", () => {
  it("queries DNS once and connects to the validated address with the original Host header", async () => {
    // First answer 127.0.0.2 (where only altServer listens); any second lookup would answer elsewhere.
    const lookup = countingLookup([[{ address: "127.0.0.2", family: 4 }], [{ address: "10.255.255.1", family: 4 }]]);
    const executor = new GuardedHttpExecutor({ policy: policy(["localhost"]), lookup });
    const output = await executor.execute(request(`http://localhost:${altPort}/echo`), context());
    expect(output).toMatchObject({ status: 200, ok: true, truncated: false });
    expect(lookup.calls).toEqual(["localhost"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.local).toBe("127.0.0.2");
    expect(seen[0]!.headers.host).toBe(`localhost:${altPort}`);
  });
});

describe("redirects, caps and timeouts", () => {
  const executor = () => new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]) });

  it("never follows a 302 to an internal address", async () => {
    await expect(executor().execute(request(`http://127.0.0.1:${port}/redirect`), context())).rejects.toThrow(/^redirect_blocked: .*HTTP 302/);
    expect(seen.map(entry => entry.url)).toEqual(["/redirect"]);
  });

  it("rejects a request body over 64 KB before it connects", async () => {
    const body = "x".repeat(64 * 1024 + 1);
    await expect(executor().execute(request(`http://127.0.0.1:${port}/echo`, { method: "POST", body }), context())).rejects.toThrow(/^request_too_large: /);
    expect(seen).toHaveLength(0);
  });

  it("caps a 1 MB response at 64 KB and marks it truncated", async () => {
    const output = await executor().execute(request(`http://127.0.0.1:${port}/big`), context());
    expect(output).toMatchObject({ status: 200, ok: true, truncated: true, bytes: 64 * 1024 });
    expect(String(output["bodyPreview"]).length).toBe(4096);
  });

  it("returns ok: false for an HTTP error status", async () => {
    const output = await executor().execute(request(`http://127.0.0.1:${port}/fail`), context());
    expect(output).toMatchObject({ status: 500, ok: false, truncated: false, bodyPreview: "upstream exploded" });
  });

  it("aborts at the step timeout", async () => {
    const started = Date.now();
    await expect(executor().execute(request(`http://127.0.0.1:${port}/slow`, { timeoutMs: 1000 }), context())).rejects.toThrow(/^timeout: no complete response within 1000 ms/);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it("aborts when the flow run is cancelled", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("shutdown")), 200);
    await expect(executor().execute(request(`http://127.0.0.1:${port}/slow`, { timeoutMs: 15000 }), context(controller.signal))).rejects.toThrow(/^aborted: /);
  });
});

describe("secret header references", () => {
  let dir: string;
  let secrets: SecretStore;
  const env = { TANTALAR_FLOW_SECRET_API: ENV_SECRET, TANTALAR_FLOW_SECRET_BAD: "bad\r\nX-Injected: 1" };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tantalar-flow-secrets-"));
    secrets = new SecretStore(join(dir, ".secrets.json"));
    await secrets.set(FLOW_SECRET_OWNER, "hook-token", STORE_SECRET);
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it("sends store: and env: secrets and redacts them from the echoed output", async () => {
    const executor = new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]), secrets, env });
    const output = await executor.execute(request(`http://127.0.0.1:${port}/echo`, {
      method: "POST", body: "{}", headers: { "content-type": "application/json" },
      secretHeaderRefs: { Authorization: "store:hook-token", "X-Plex-Token": "env:TANTALAR_FLOW_SECRET_API" },
    }), context());
    expect(seen[0]!.headers["authorization"]).toBe(STORE_SECRET);
    expect(seen[0]!.headers["x-plex-token"]).toBe(ENV_SECRET);
    const text = JSON.stringify(output);
    expect(text).not.toContain(STORE_SECRET);
    expect(text).not.toContain(ENV_SECRET);
    expect(text).toContain("[REDACTED]");
  });

  it("rejects a secret value with CR/LF without echoing the value", async () => {
    const executor = new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]), secrets, env });
    const error = await executor.execute(request(`http://127.0.0.1:${port}/echo`, { secretHeaderRefs: { "X-Api-Key": "env:TANTALAR_FLOW_SECRET_BAD" } }), context()).catch(e => e as Error);
    expect(error.message).toMatch(/^secret_invalid: /);
    expect(error.message).not.toContain("X-Injected");
    expect(seen).toHaveLength(0);
  });

  it("fails clearly when a reference is not set, and ignores non-flow env names", async () => {
    const executor = new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]), secrets, env: { ...env, DATABASE_URL: "postgres://x" } });
    await expect(executor.execute(request(`http://127.0.0.1:${port}/echo`, { secretHeaderRefs: { Authorization: "store:missing" } }), context()))
      .rejects.toThrow(/^secret_missing: the secret 'store:missing'/);
    expect(seen).toHaveLength(0);
  });

  it.each([4086, 4064, 4095])("never leaks a secret prefix across the 4096-character preview cut (offset %i)", async offset => {
    const executor = new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]), secrets, env });
    const output = await executor.execute(request(`http://127.0.0.1:${port}/echo-at?offset=${offset}`, { secretHeaderRefs: { Authorization: "store:hook-token" } }), context());
    const preview = String(output["bodyPreview"]);
    expect(preview.length).toBeLessThanOrEqual(4096);
    for (let length = 3; length <= STORE_SECRET.length; length += 1) expect(preview).not.toContain(STORE_SECRET.slice(0, length));
    expect(preview.slice(offset)).toBe("[REDACTED]".slice(0, 4096 - offset));
  });

  it.each([110])("never leaks a secret prefix across the Content-Type cut (offset %i)", async offset => {
    const executor = new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]), secrets, env });
    const output = await executor.execute(request(`http://127.0.0.1:${port}/echo-at?where=type&offset=${offset}`, { secretHeaderRefs: { Authorization: "store:hook-token" } }), context());
    const type = String(output["contentType"]);
    for (let length = 3; length <= STORE_SECRET.length; length += 1) expect(type).not.toContain(STORE_SECRET.slice(0, length));
  });

  it("redacts a secret prefix cut by the 64 KB read cap", async () => {
    const executor = new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]), secrets, env, limits: { previewChars: 70_000 } });
    const offset = 64 * 1024 - 10;
    const output = await executor.execute(request(`http://127.0.0.1:${port}/echo-at?offset=${offset}&after=100000`, { secretHeaderRefs: { Authorization: "store:hook-token" } }), context());
    expect(output).toMatchObject({ truncated: true, bytes: 64 * 1024 });
    const preview = String(output["bodyPreview"]);
    expect(preview.endsWith("[REDACTED]")).toBe(true);
    expect(preview).not.toContain(STORE_SECRET.slice(0, 10));
  });

  it("never reads prototype members as store secrets", async () => {
    expect(await secrets.get(FLOW_SECRET_OWNER, "constructor")).toBeNull();
    const executor = new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]), secrets, env });
    for (const ref of ["store:constructor", "store:__proto__", "env:TANTALAR_FLOW_SECRET_CONSTRUCTOR"]) {
      await expect(executor.execute(request(`http://127.0.0.1:${port}/echo`, { secretHeaderRefs: { Authorization: ref } }), context()))
        .rejects.toThrow(/^secret_missing: /);
    }
    const prototypeSource = { get: async (_owner: string, ref: string) => ({} as Record<string, unknown>)[ref] as string | null };
    await expect(new GuardedHttpExecutor({ policy: policy(["127.0.0.1"]), secrets: prototypeSource })
      .execute(request(`http://127.0.0.1:${port}/echo`, { secretHeaderRefs: { Authorization: "store:tostring" } }), context()))
      .rejects.toThrow(/^secret_missing: /);
    expect(seen).toHaveLength(0);
  });

  it("redacts raw, URL-encoded and JSON-escaped forms", () => {
    expect(redactFlowSecrets('a=s3 cr"et&b=s3%20cr%22et&c="s3 cr\\"et"', ['s3 cr"et'])).toBe('a=[REDACTED]&b=[REDACTED]&c="[REDACTED]"');
  });
});

describe("end to end through FlowEngine", () => {
  let dir: string;
  let db: Kysely<Db>;
  let engine: FlowEngine;

  afterEach(async () => {
    await engine?.stop().catch(() => undefined);
    await db?.destroy();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("runs a live HTTP step with secrets against an allowlisted 127.0.0.1 server, and secrets never reach traces or events", async () => {
    dir = await mkdtemp(join(tmpdir(), "tantalar-flow-http-e2e-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const bus = new EventBus(db);
    const events: EventEnvelope[] = [];
    bus.subscribe("", envelope => { events.push(envelope); });
    const flowsPolicy = policy(["127.0.0.1"]);
    const secrets = new SecretStore(join(dir, ".secrets.json"));
    await secrets.set(FLOW_SECRET_OWNER, "hook-token", STORE_SECRET);
    const logs: string[] = [];
    engine = new FlowEngine({
      db, bus, policy: flowsPolicy, actions: {} as never,
      http: new GuardedHttpExecutor({ policy: flowsPolicy, secrets, env: { TANTALAR_FLOW_SECRET_API: ENV_SECRET } }),
      log: { warn: (detail, message) => { logs.push(JSON.stringify(detail) + message); } },
    });
    await engine.start();
    const store = new FlowStore(db, bus, flowsPolicy);
    const definition = (path: string, refs: Record<string, string>) => ({
      schemaVersion: 1,
      trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } },
      steps: [{
        stepId: "call", type: "action.http",
        params: { method: "POST", url: `http://127.0.0.1:${port}${path}`, headers: { "Content-Type": "application/json" }, secretHeaderRefs: refs,
          bodyTemplate: '{"title":"{{event.payload.title}}"}', timeoutMs: 5000 },
      }],
    });
    const ok = await store.create(parseFlowInput({ name: "Echo", enabled: true,
      definition: definition("/echo", { Authorization: "store:hook-token", "X-Emby-Token": "env:TANTALAR_FLOW_SECRET_API" }) }), { userId: "u", username: "admin" });
    const bad = await store.create(parseFlowInput({ name: "Redirect", enabled: true,
      definition: definition("/redirect", { Authorization: "store:hook-token" }) }), { userId: "u", username: "admin" });
    await engine.idle();

    await bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: { title: 'Dune "Part" Two' } });
    await engine.idle();

    const echoed = seen.find(entry => entry.url === "/echo")!;
    expect(echoed.headers["authorization"]).toBe(STORE_SECRET);
    expect(echoed.headers["x-emby-token"]).toBe(ENV_SECRET);
    expect(JSON.parse(echoed.body)).toEqual({ title: 'Dune "Part" Two' });

    const [okRun] = (await store.runs(ok.id)).runs;
    expect(okRun).toMatchObject({ status: "succeeded" });
    expect(okRun!.steps[1]).toMatchObject({ status: "ok", output: { status: 200, ok: true } });
    const [badRun] = (await store.runs(bad.id)).runs;
    expect(badRun).toMatchObject({ status: "failed" });
    expect(badRun!.steps[1]!.error).toMatch(/^redirect_blocked: /);

    const rows = await db.selectFrom("automation_flow_runs").selectAll().execute();
    const everything = JSON.stringify({ rows, events, logs });
    expect(everything).not.toContain(STORE_SECRET);
    expect(everything).not.toContain(ENV_SECRET);
    expect(events.some(event => event.type === EventTypes.FlowRunFailed)).toBe(true);
  });
});
