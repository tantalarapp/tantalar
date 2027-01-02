/** Webhook destinations that an administrator adds in Integrations, on a standard server without the webhook plugin. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicAgent } from "@tantalar/plugin-sdk/public-agent";
import { connect } from "node:net";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventTypes, type FlowRunListResponse } from "@tantalar/contracts";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const SECRET_ENV = "FLOWS_TEST_WEBHOOK_SECRET";
const SECRET = "the-shared-secret";

describe("webhook destinations", () => {
  let kernel: Kernel, address: string, receiver: Server, base: string, headers: Record<string, string>;
  const received: Array<{ path: string; signature: string; body: string }> = [];
  const failures = new Map<string, number>();
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${address}/api/v1${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(res.ok, await res.clone().text()).toBe(true);
    return res.json() as Promise<Record<string, never>>;
  };
  const addWebhook = async (path: string, eventTypes = ["dev.tantalar.event."], extra: object = {}) =>
    (await call("POST", "/webhooks", { url: `${base}${path}`, eventTypes, secretEnvVar: SECRET_ENV, ...extra }) as unknown as { webhook: { id: string } }).webhook.id;
  const listed = async (id: string) => ((await call("GET", "/webhooks")) as unknown as { webhooks: Array<{ id: string; lastStatus: string | null; lastDetail: string | null }> }).webhooks.find(hook => hook.id === id)!;
  const typesAt = (path: string) => received.filter(entry => entry.path === path).map(entry => (JSON.parse(entry.body) as { type?: string }).type);
  const publish = (type: string, payload: Record<string, unknown> = {}) => kernel.bus.publish({ type, producer: "test", payload });
  const signed = (entry: { signature: string; body: string }) => {
    const time = /t=(\d+)/.exec(entry.signature)?.[1];
    return entry.signature === `t=${time},v1=${createHmac("sha256", SECRET).update(`${time}.${entry.body}`).digest("hex")}`;
  };

  beforeAll(async () => {
    process.env[SECRET_ENV] = SECRET;
    const dir = mkdtempSync(join(tmpdir(), "tantalar-webhook-delivery-"));
    const off = ["fixture-indexer", "fixture-tracker", "fixture-download-client", "usenet-native", "torrent-native", "library", "metadata-tmdb-tvdb", "movies", "series", "serving", "vpn-manager", "mcp"];
    kernel = await boot({
      env: {},
      cliOverrides: {
        server: { port: 0 }, database: { sqlite: { path: join(dir, "test.db") } },
        plugins: { requiredCapabilities: [], set: Object.fromEntries(off.map(name => [`dev.tantalar.plugin.${name}`, { enabled: false }])) },
      },
    } as never);
    await kernel.auth.createUser("hook-admin", "hook-admin-password-1", "admin");
    address = await kernel.listen("127.0.0.1", 0);
    const login = await fetch(`${address}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "hook-admin", password: "hook-admin-password-1" }) });
    headers = {
      "content-type": "application/json", cookie: login.headers.getSetCookie().map(value => value.split(";")[0]).join("; "),
      "x-csrf-token": ((await login.json()) as { csrfToken: string }).csrfToken,
    };
    receiver = createServer((req, res) => {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        const path = req.url!;
        received.push({ path, signature: String(req.headers["x-tantalar-signature"]), body });
        if (path === "/slow") return; // Never answers.
        const left = failures.get(path) ?? 0;
        if (left) failures.set(path, left - 1);
        res.statusCode = left ? 503 : 200;
        res.end("ok");
      });
    });
    await new Promise<void>(done => receiver.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    await kernel.db.deleteFrom("outbound_webhooks").execute();
    received.length = 0;
  });
  afterAll(async () => {
    delete process.env[SECRET_ENV];
    // The slow receiver still holds a request open here. The shutdown must not wait for it.
    const started = Date.now();
    try {
      await kernel?.shutdown();
      expect(Date.now() - started).toBeLessThan(5000);
    } finally { receiver?.closeAllConnections(); receiver?.close(); cleanupTempDirectories(); }
  });

  it.each(["http", "https"])("sends a signed %s test without registering the draft or recording a delivery", async (scheme) => {
    // Route the public test address to the fixture at the socket boundary.
    const socket = vi.spyOn(PublicAgent.prototype, "createConnection").mockImplementation(() =>
      connect((receiver.address() as AddressInfo).port, "127.0.0.1"));
    try {
      const draft = { url: scheme + "://receiver.example.invalid/draft", eventTypes: [], secretEnvVar: SECRET_ENV };
      expect(await call("POST", "/webhooks/test", draft)).toEqual({ ok: true, status: 200 });
      expect(socket).toHaveBeenCalledTimes(1);
      expect(received).toHaveLength(1);
      expect(signed(received[0]!)).toBe(true);
      expect(JSON.parse(received[0]!.body)).toMatchObject({ test: true });
      expect(await call("GET", "/webhooks")).toEqual({ webhooks: [] });
    } finally {
      socket.mockRestore();
    }
  });

  it("signs a test delivery with the shared secret", async () => {
    const id = await addWebhook("/test");
    expect(await call("POST", `/webhooks/${id}/test`, {})).toMatchObject({ ok: true, status: 200 });
    const [entry] = received.filter(item => item.body.includes("\"test\":true"));
    expect(signed(entry!), entry!.signature).toBe(true);
  });

  it("posts signed events, and the flow step Send webhook, to the saved address", async () => {
    const id = await addWebhook("/hook");
    const { flow } = await call("POST", "/flows", {
      name: "Tell my server", enabled: true, definition: {
        schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.DownloadCompleted } },
        steps: [{ stepId: "hook", type: "action.tantalar.webhook.send", params: { targetId: id } }],
      },
    }) as unknown as { flow: { id: string } };
    await publish(EventTypes.DownloadCompleted, { itemKey: "movie-tmdb-1" });
    await expect.poll(async () => (await call("GET", `/flows/${flow.id}/runs`) as unknown as FlowRunListResponse).runs[0]?.status).toBe("succeeded");
    for (let n = 0; n < 30 && received.length < 2; n += 1) await new Promise(done => setTimeout(done, 100));
    expect(typesAt("/hook")).toEqual(expect.arrayContaining([EventTypes.DownloadCompleted, EventTypes.FlowWebhookRequested]));
    expect(received.every(signed)).toBe(true);
    await expect.poll(async () => (await listed(id)).lastStatus).toBe("delivered");
    await call("DELETE", `/flows/${flow.id}`, {});
  });

  it("sends only the events that a destination selected, and a flow request only to its own target", async () => {
    await addWebhook("/all");
    await addWebhook("/imports", [EventTypes.ImportCompleted]);
    await addWebhook("/off", ["dev.tantalar.event."], { active: false });
    const target = await addWebhook("/target", [EventTypes.ImportFailed]);
    await publish(EventTypes.FlowWebhookRequested, { targetId: target, flowId: "f", runId: "r", stepId: "s" });
    await publish(EventTypes.DownloadCompleted);
    await publish(EventTypes.ImportCompleted);
    await expect.poll(() => typesAt("/all"), { timeout: 3000 }).toEqual([EventTypes.DownloadCompleted, EventTypes.ImportCompleted]);
    await expect.poll(() => typesAt("/imports")).toEqual([EventTypes.ImportCompleted]);
    await expect.poll(() => typesAt("/target")).toEqual([EventTypes.FlowWebhookRequested]);
    expect(typesAt("/off")).toEqual([]);
  });

  it("tries again after a failure, and shows a destination without its secret", async () => {
    failures.set("/busy", 2);
    const busy = await addWebhook("/busy", [EventTypes.ImportCompleted]);
    const unsigned = await addWebhook("/unsigned", [EventTypes.ImportCompleted], { secretEnvVar: "FLOWS_TEST_NOT_SET" });
    await publish(EventTypes.ImportCompleted);
    await expect.poll(async () => (await listed(busy)).lastStatus, { timeout: 5000 }).toBe("delivered");
    expect(typesAt("/busy")).toHaveLength(3);
    await expect.poll(async () => (await listed(unsigned)).lastStatus).toBe("skipped_no_secret");
    expect(typesAt("/unsigned")).toEqual([]);
  });

  it("does not wait for a receiver that never answers", async () => {
    await addWebhook("/slow");
    await addWebhook("/quick");
    const started = Date.now();
    for (let n = 0; n < 5; n += 1) await publish(EventTypes.ImportCompleted, { n });
    expect(Date.now() - started).toBeLessThan(1000);
    await expect.poll(() => typesAt("/quick"), { timeout: 3000 }).toHaveLength(5);
    // One open request, not one for each event.
    expect(typesAt("/slow")).toHaveLength(1);
  });
});
