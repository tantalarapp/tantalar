import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DownloadVpn, parseDownloadVpnProfile, VPN_CLIENTS, VPN_PLUGIN } from "../apps/server/src/download-vpn.js";

const profile = `[Interface]\nPrivateKey = ${"A".repeat(43)}=\nAddress = 10.72.0.2/32\nDNS = 10.72.0.1\n[Peer]\nPublicKey = ${"B".repeat(43)}=\nEndpoint = 192.0.2.1:51820\nAllowedIPs = 0.0.0.0/0\n`;
describe("download-only VPN", () => {
  it("explains an unusable VPN namespace on retry without exposing host paths or changing protection", async () => {
    const root = await mkdtemp(join(tmpdir(), "vpn-start-"));
    const clientId = VPN_CLIENTS[0];
    const entry = { command: "node", args: [], env: {} };
    const vpn: DownloadVpn = new DownloadVpn({
      stateDir: root, netnsConfigDir: join(root, "etc"), platform: "linux",
      documents: {
        get: async () => ({ doc: { version: 1, bindings: { [clientId]: "wg" }, profiles: [] } }),
        put: async () => { throw new Error("Retry must not change protection"); },
      },
      secrets: { get: async () => profile, set: async () => {} },
      restartClient: id => vpn.prepareEntry(id, entry),
      runner: { run: async ({ argv }) => {
        if (argv[1] === "netns") return {
          code: 1, stdout: "", stderr: argv[2] === "add" ? 'Cannot create namespace file "/run/netns/ta-test": File exists' : "Invalid argument",
        };
        return { code: 0, stdout: argv[0] === "cat" ? "CapEff:\t0000000000201000\n" : "", stderr: "" };
      } },
    });
    try {
      await vpn.initialize();
      await expect(vpn.invoke("reconnect", { clientId })).rejects.toThrow(
        /^An old VPN network file prevents startup\. .*recreate the Tantalar container\.$/,
      );
      expect((await vpn.status()).bindings).toEqual([{ clientId, profileId: "wg", blocked: true }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("keeps legacy protection required when its profile needs replacement", async () => {
    const vpn = new DownloadVpn({ stateDir: "/tmp/test-vpn", platform: "darwin", restartClient: async () => {},
      documents: { get: async () => null, put: async () => {} }, secrets: { get: async () => null, set: async () => {} } });
    await vpn.initialize({ bindings: [{ clientId: VPN_CLIENTS[0], profileId: "legacy" }], profiles: [{ profileId: "legacy", protocol: "wireguard", configText: profile.replace("DNS = 10.72.0.1", "") }] });
    expect(await vpn.invoke("pre-dispatch-check", { clientId: VPN_CLIENTS[0] })).toMatchObject({ allowDispatch: false, profileId: "legacy" });
  });
  it("accepts provider profiles and rejects incomplete, executable, or split routes", () => {
    expect(parseDownloadVpnProfile(profile).dns).toEqual(["10.72.0.1"]);
    for (const invalid of [profile.replace("DNS = 10.72.0.1", ""), profile.replace("0.0.0.0/0", "192.0.2.0/24"), profile + "PostUp = echo unsafe\n", profile.replace("Address =", "Table = off\nAddress ="), profile.replace("DNS =", "DNS = 10.72.0.1\nDNS =")]) {
      expect(() => parseDownloadVpnProfile(invalid)).toThrow();
    }
  });
  it("restores required intent and blocks unsupported hosts instead of returning a direct command", async () => {
    const vpn = new DownloadVpn({ stateDir: "/tmp/test-vpn", platform: "darwin", restartClient: async () => {},
      documents: { get: async (owner, key) => owner === VPN_PLUGIN && key === "download-vpn-v1" ? { doc: { version: 1, bindings: { [VPN_CLIENTS[0]]: "required" }, profiles: [] } } : null, put: async () => {} },
      secrets: { get: async () => null, set: async () => {} } });
    await vpn.initialize();
    await expect(vpn.prepareEntry(VPN_CLIENTS[0], { command: "node", args: [], env: {} })).rejects.toThrow("Direct fallback is disabled");
    expect(await vpn.invoke("pre-dispatch-check", { clientId: VPN_CLIENTS[0] })).toMatchObject({ allowDispatch: false });
    expect(await vpn.prepareEntry("dev.tantalar.plugin.serving", { command: "node", args: [], env: {} })).toMatchObject({ command: "node" });
    await expect(vpn.invoke("disconnect", { clientId: VPN_CLIENTS[0] })).rejects.toThrow("Confirm");
  });
  it("protects another client with the saved profile, and saves the requirement before its restart", async () => {
    const saved: Array<Record<string, string>> = [];
    const restarted: string[] = [];
    let capabilities = "CapEff:\t0000000000201000\n";
    const vpn = new DownloadVpn({ stateDir: "/tmp/test-vpn", platform: "linux",
      runner: { run: async ({ argv }) => ({ code: 0, stdout: argv[0] === "cat" ? capabilities : "", stderr: "" }) },
      restartClient: async (clientId) => { restarted.push(clientId); if (clientId === VPN_CLIENTS[1]) throw new Error("not enabled"); },
      documents: {
        get: async (owner, key) => owner === VPN_PLUGIN && key === "download-vpn-v1" ? { doc: { version: 1, bindings: { [VPN_CLIENTS[0]]: "wg-saved" }, profiles: [{ profileId: "wg-saved", protocol: "wireguard", endpointHost: "192.0.2.1" }] } } : null,
        put: async (_owner, _key, doc) => { saved.push({ ...(doc as { bindings: Record<string, string> }).bindings }); },
      },
      secrets: { get: async () => profile, set: async () => { throw new Error("protect must not write a secret"); } } });
    await vpn.initialize();
    await expect(vpn.invoke("protect", { clientId: VPN_CLIENTS[0] })).rejects.toThrow("already requires");
    await expect(vpn.invoke("protect", { clientId: "dev.tantalar.plugin.serving" })).rejects.toThrow("Select native");
    capabilities = "CapEff:\t0000000000000000\n";
    await expect(vpn.invoke("protect", { clientId: VPN_CLIENTS[1] })).rejects.toThrow("Complete runtime setup first");
    expect(saved).toEqual([]);
    capabilities = "CapEff:\t0000000000201000\n";
    // A failed relaunch keeps the requirement: the client stays blocked and never falls back to direct.
    await expect(vpn.invoke("protect", { clientId: VPN_CLIENTS[1] })).rejects.toThrow("Usenet remains blocked");
    expect(saved).toEqual([{ [VPN_CLIENTS[0]]: "wg-saved", [VPN_CLIENTS[1]]: "wg-saved" }]);
    expect(restarted).toEqual([VPN_CLIENTS[1]]);
    expect(await vpn.invoke("pre-dispatch-check", { clientId: VPN_CLIENTS[1] })).toMatchObject({ allowDispatch: false, profileId: "wg-saved" });
  });
  it("switches the last client off, then on again with the last active profile and no new upload", async () => {
    const saved: Array<Record<string, string>> = [];
    const restarted: string[] = [];
    const read: string[] = [];
    let secret: string | null | Error = profile;
    const vpn = new DownloadVpn({ stateDir: "/tmp/test-vpn", platform: "linux",
      runner: { run: async ({ argv }) => ({ code: 0, stdout: argv[0] === "cat" ? "CapEff:\t0000000000201000\n" : "", stderr: "" }) },
      restartClient: async (clientId) => { restarted.push(clientId); },
      documents: {
        get: async (owner, key) => owner === VPN_PLUGIN && key === "download-vpn-v1" ? { doc: { version: 1, bindings: { [VPN_CLIENTS[0]]: "wg-new" }, profiles: [
          { profileId: "wg-new", protocol: "wireguard", endpointHost: "192.0.2.1" }, { profileId: "wg-old", protocol: "wireguard", endpointHost: "192.0.2.9" },
        ] } } : null,
        put: async (_owner, _key, doc) => { saved.push({ ...(doc as { bindings: Record<string, string> }).bindings }); },
      },
      secrets: { get: async (_owner, id) => { read.push(id); if (secret instanceof Error) throw secret; return secret; }, set: async () => { throw new Error("protect must not write a secret"); } } });
    await vpn.initialize();
    await vpn.invoke("disconnect", { clientId: VPN_CLIENTS[0], confirmDirect: true });
    expect(saved.at(-1)).toEqual({});
    // A missing or damaged secret keeps the client direct and asks for a new upload.
    secret = new Error("Cannot read private path");
    await expect(vpn.invoke("protect", { clientId: VPN_CLIENTS[0] })).rejects.toThrow("Upload the provider profile again");
    secret = null;
    await expect(vpn.invoke("protect", { clientId: VPN_CLIENTS[0] })).rejects.toThrow("Upload the provider profile again");
    secret = profile.replace("DNS = 10.72.0.1", "");
    await expect(vpn.invoke("protect", { clientId: VPN_CLIENTS[0] })).rejects.toThrow("Upload the provider profile again");
    expect(saved).toHaveLength(1);
    secret = profile;
    const status = await vpn.invoke("protect", { clientId: VPN_CLIENTS[0] }) as { bindings: Array<{ clientId: string; profileId: string }> };
    expect(saved.at(-1)).toEqual({ [VPN_CLIENTS[0]]: "wg-new" });
    expect(read).toEqual(["wg-new", "wg-new", "wg-new", "wg-new"]);
    expect(restarted).toEqual([VPN_CLIENTS[0], VPN_CLIENTS[0]]);
    expect(status.bindings).toEqual([expect.objectContaining({ clientId: VPN_CLIENTS[0], profileId: "wg-new" })]);
  });
  it("refuses to protect a client when no shared profile is saved", async () => {
    const vpn = new DownloadVpn({ stateDir: "/tmp/test-vpn", platform: "linux", restartClient: async () => {},
      runner: { run: async () => ({ code: 0, stdout: "CapEff:\t0000000000201000\n", stderr: "" }) },
      documents: { get: async () => null, put: async () => {} }, secrets: { get: async () => null, set: async () => {} } });
    await vpn.initialize();
    await expect(vpn.invoke("protect", { clientId: VPN_CLIENTS[0] })).rejects.toThrow("Upload a WireGuard profile");
  });
  it("keeps a working Usenet client allowed when the torrent client cannot start", async () => {
    const root = await mkdtemp(join(tmpdir(), "vpn-retry-"));
    const [torrent, usenet] = VPN_CLIENTS;
    const entry = { command: "node", args: [], env: {} };
    const vpn: DownloadVpn = new DownloadVpn({
      stateDir: root, netnsConfigDir: join(root, "etc"), platform: "linux",
      documents: { get: async () => ({ doc: { version: 1, bindings: { [torrent]: "wg", [usenet]: "wg" }, profiles: [{ profileId: "wg", protocol: "wireguard", endpointHost: "192.0.2.1" }] } }), put: async () => {} },
      secrets: { get: async () => profile, set: async () => {} },
      restartClient: async id => {
        // kernel.ts throws this for a module that the user disabled.
        if (id === torrent) throw new Error("Enable the native download module in Plugins before configuring its VPN.");
        await vpn.prepareEntry(id, entry);
      },
      runner: { run: async ({ argv }) => ({ code: 0, stderr: "", stdout: argv[0] === "cat" ? "CapEff:\t0000000000201000\n"
        : argv.includes("latest-handshakes") ? `peer\t${Math.floor(Date.now() / 1000)}\n`
          : argv.includes("route") ? "default dev wg0 scope link\n" : argv.includes("list") ? "type filter hook output priority 0; policy drop;\n" : "" }) },
    });
    try {
      await vpn.initialize();
      await vpn.prepareEntry(usenet, entry); // The server started the Usenet module at boot.
      expect(await vpn.invoke("pre-dispatch-check", { clientId: usenet })).toMatchObject({ allowDispatch: true });
      const failure = await vpn.invoke("reconnect", { clientId: usenet }).then(() => "", (error: Error) => error.message);
      expect(await vpn.invoke("pre-dispatch-check", { clientId: usenet })).toMatchObject({ allowDispatch: true });
      expect(await vpn.invoke("pre-dispatch-check", { clientId: torrent })).toMatchObject({ allowDispatch: false });
      expect(failure).toBe("Torrent: Enable the native download module in Plugins before configuring its VPN.");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
