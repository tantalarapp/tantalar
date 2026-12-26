/** the "VPN drop guard" starter template with the managed download VPN. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Kysely } from "kysely";
import { EventTypes } from "@tantalar/contracts";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import { ServiceContainer } from "../apps/server/src/container.js";
import { DownloadVpn, VPN_CLIENTS, VPN_CONTROL, VPN_PLUGIN } from "../apps/server/src/download-vpn.js";
import { EventBus } from "../apps/server/src/events.js";
import { createCoreFlowActions } from "../apps/server/src/flow-actions.js";
import { FlowEngine } from "../apps/server/src/flow-engine.js";
import { FlowStore, parseFlowInput, SECURE_FLOWS_POLICY } from "../apps/server/src/flows.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { STARTER_TEMPLATES } from "../apps/web/src/shell/flow-model.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const TORRENT = VPN_CLIENTS[0];
const VPN_BINDING = "dev.tantalar.capability.vpn-binding";
const profile = `[Interface]\nPrivateKey = ${"A".repeat(43)}=\nAddress = 10.72.0.2/32\nDNS = 10.72.0.1\n[Peer]\nPublicKey = ${"B".repeat(43)}=\nEndpoint = 192.0.2.1:51820\nAllowedIPs = 0.0.0.0/0\n`;

describe("VPN drop guard", () => {
  let db: Kysely<Db>, bus: EventBus, supervisor: Supervisor, engine: FlowEngine, store: FlowStore, container: ServiceContainer, flowId: string, vpn: DownloadVpn;
  let tunnelUp = true;
  const job = { jobId: "j1", providerPluginId: TORRENT, providerJobId: "t1", state: "downloading" };

  beforeEach(async () => {
    tunnelUp = true;
    job.state = "downloading";
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-flows-vpn-")));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    bus = new EventBus(db);
    container = new ServiceContainer();
    for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"]) container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
    container.register({ pluginId: TORRENT, capability: "dev.tantalar.capability.download-client", invoke: async () => ({}) });
    // The host tools. The last handshake is fresh while the tunnel is up.
    vpn = new DownloadVpn({
      stateDir: join(dir, "vpn"), netnsConfigDir: join(dir, "etc"), platform: "linux", restartClient: async () => undefined,
      publishHealth: payload => bus.publish({ type: EventTypes.TunnelHealthChanged, producer: "core", payload }),
      documents: { get: async (_owner, key) => key === "download-vpn-v1" ? { doc: { version: 1, bindings: { [TORRENT]: "wg" }, profiles: [{ profileId: "wg", protocol: "wireguard", endpointHost: "192.0.2.1" }] } } : null, put: async () => undefined },
      secrets: { get: async () => profile, set: async () => undefined },
      runner: { run: async ({ argv }) => {
        const text = argv.join(" ");
        const stdout = argv[0] === "cat" ? "CapEff:\t0000000000201000\n" : text.includes("latest-handshakes") ? `peer\t${Math.floor(Date.now() / 1000) - (tunnelUp ? 5 : 600)}\n`
          : text.includes("route show default") ? "default dev wg0\n" : text.includes("list chain") ? "policy drop;\n" : "";
        return { code: 0, stdout, stderr: "" };
      } },
    });
    await vpn.initialize();
    await vpn.prepareEntry(TORRENT, { command: "node", args: [], env: {} });
    container.register({ pluginId: "core", capability: VPN_CONTROL, invoke: (operation, payload) => vpn.invoke(operation, payload) });
    supervisor = new Supervisor({
      bus, container, scheduler: new Scheduler(db, 100_000), healthIntervalMs: 100, documents: new PluginDocumentStore(db),
      restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
      // The same environment as kernel.ts:583.
      resolveEntry: () => ({ command: "node", args: [resolve("plugins/vpn-manager/dist/plugin.js")], env: { TANTALAR_MANAGED_VPN: "1" } }),
    });
    const { default: manifest } = await import("../plugins/vpn-manager/manifest.json", { with: { type: "json" } });
    expect((await supervisor.mount(manifest as never, {})).state).toBe("healthy");
    engine = new FlowEngine({
      db, bus, policy: SECURE_FLOWS_POLICY, log: { warn: () => undefined },
      actions: createCoreFlowActions({
        db, container, library: { rescan: async () => ({}) } as never,
        downloadJobs: { list: async () => [job], updateProgress: async (_id: string, patch: { state?: string }) => { if (patch.state) job.state = patch.state; return job; } } as never,
      }),
    });
    await engine.start();
    store = new FlowStore(db, bus, SECURE_FLOWS_POLICY);
    const template = STARTER_TEMPLATES.find(entry => entry.id === "vpn-drop-guard")!.draft();
    flowId = (await store.create(parseFlowInput({ ...template, enabled: true }), { userId: "u-admin", username: "admin" })).id;
    expect(supervisor.get(VPN_PLUGIN)?.state).toBe("healthy");
    expect(await health()).toBe("healthy");
    vpn.watchHealth?.(100);
  });
  afterEach(async () => {
    try { vpn?.stopWatching?.(); await engine?.stop(); await supervisor?.stopAll(); await db?.destroy(); } finally { cleanupTempDirectories(); }
  });
  const health = async () => (await container.resolve(VPN_BINDING).invoke("pre-dispatch-check", { clientId: TORRENT }) as { health: string }).health;
  const settle = async () => { await new Promise(done => setTimeout(done, 1500)); await engine.idle(); };

  it("runs when the tunnel goes down", async () => {
    // Nothing asks for the health here. The server must see the loss itself.
    tunnelUp = false;
    await settle();
    expect((await store.runs(flowId, { pageSize: 10 })).runs.length).toBeGreaterThan(0);
    expect(job.state).toBe("paused");
  });

  it("sends one event for each change of the tunnel, not one for each check", async () => {
    const changes = async () => (await bus.read({ limit: 500 })).filter(event => event.type === EventTypes.TunnelHealthChanged).map(event => event.payload);
    await settle();
    expect(await changes()).toEqual([]);
    tunnelUp = false;
    await settle();
    tunnelUp = true;
    await settle();
    expect(await changes()).toEqual([
      { clientId: TORRENT, profileId: "wg", health: "down", previous: "healthy", dispatchBlocked: true },
      { clientId: TORRENT, profileId: "wg", health: "healthy", previous: "down", dispatchBlocked: false },
    ]);
    vpn.stopWatching();
    tunnelUp = false;
    await settle();
    expect(await changes()).toHaveLength(2);
  });

  it("sends the recovery after a restart during the outage", async () => {
    vpn.watchHealth(100, { [TORRENT]: "down" });
    await settle();
    expect((await bus.read({ limit: 500 })).filter(event => event.type === EventTypes.TunnelHealthChanged).map(event => event.payload))
      .toEqual([{ clientId: TORRENT, profileId: "wg", health: "healthy", previous: "down", dispatchBlocked: false }]);
  });

  it("resumes the paused downloads when the tunnel recovers", async () => {
    tunnelUp = false;
    // A new download is refused during the outage. The dispatch gate sends this event (pipeline.ts).
    await bus.publish({ type: EventTypes.TunnelHealthChanged, producer: "core", payload: { clientId: TORRENT, profileId: "wg", health: await health(), dispatchBlocked: true } });
    await engine.idle();
    expect(job.state).toBe("paused");
    tunnelUp = true;
    expect(await health()).toBe("healthy");
    await settle();
    expect(job.state).toBe("downloading");
  });
});
