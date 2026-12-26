import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  deepMerge,
  dumpConfig,
  clientListenerSettings,
  loadConfig,
  parseConfigYaml,
  redact,
  unknownKeys,
  unsecret,
  DISABLED_REMOTE_POLICY,
  normalizeIpAddress,
  redactRemoteNetwork,
  RemoteConfigError,
  resolveRemotePolicy,
} from "@tantalar/config";
import { writeFileSync } from "node:fs";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("config layering (ADR-0010)", () => {
  it("defaults load without warnings", () => {
    const { config, warnings } = loadConfig({ env: {} });
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(warnings).toEqual([]);
  });

  it("accepts the PostgreSQL address without a warning", () => {
    const database = { dialect: "postgres", postgres: { url: "postgres://db.example/tantalar" } };
    expect(loadConfig({ env: {}, cliOverrides: { database } }).warnings).toEqual([]);
  });

  it("ships the Jellyfin listener disabled on port 8096 by default", () => {
    const { config } = loadConfig({ env: {} });
    expect(config.jellyfin).toEqual({
      enabled: false, host: "", port: 8096, serverName: "Tantalar", reportedVersion: "12.4.0",
    });
    expect(clientListenerSettings(config, "jellyfin")).toEqual({
      enabled: false, host: "127.0.0.1", port: 8096, serverName: "Tantalar", reportedVersion: "12.4.0",
    });
  });

  it("an empty Jellyfin host inherits server.host; explicit values override", () => {
    const container = loadConfig({ env: {}, cliOverrides: { server: { host: "0.0.0.0" }, jellyfin: { enabled: true } } });
    expect(container.warnings).toEqual([]);
    expect(clientListenerSettings(container.config, "jellyfin")).toMatchObject({ enabled: true, host: "0.0.0.0", port: 8096 });
    const custom = loadConfig({ env: {}, cliOverrides: {
      server: { host: "0.0.0.0" },
      jellyfin: { enabled: true, host: "127.0.0.1", port: 0, serverName: "Den", reportedVersion: "10.11.0" },
    } });
    expect(custom.warnings).toEqual([]);
    expect(clientListenerSettings(custom.config, "jellyfin")).toEqual({
      enabled: true, host: "127.0.0.1", port: 0, serverName: "Den", reportedVersion: "10.11.0",
    });
    expect(loadConfig({ env: {}, cliOverrides: { jellyfin: { bogus: 1 } } }).warnings)
      .toEqual([{ layer: "cli", message: "unknown config key: jellyfin.bogus" }]);
    // A non-boolean enabled flag does not open a port.
    expect(clientListenerSettings({ jellyfin: { enabled: "true" } }, "jellyfin").enabled).toBe(false);
  });

  it("later layers deep-merge over earlier ones", () => {
    const merged = deepMerge(DEFAULT_CONFIG, {
      server: { port: 9999 },
    });
    expect((merged.server as Record<string, unknown>).port).toBe(9999);
    expect((merged.server as Record<string, unknown>).host).toBe("127.0.0.1");
  });

  it("lists replace unless the key ends in +", () => {
    const base = { items: ["a"], tags: ["x"] };
    const merged = deepMerge(base, { items: ["b"], "tags+": ["y"] });
    expect(merged.items).toEqual(["b"]);
    expect(merged.tags).toEqual(["x", "y"]);
  });

  it("profile and host files compose with precedence", () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-cfg-"));
    const profile = join(dir, "profile.yaml");
    const host = join(dir, "host.yaml");
    writeFileSync(profile, "server:\n  port: 8000\nlogging:\n  level: debug\n");
    writeFileSync(host, "server:\n  port: 9000\n");
    const { config } = loadConfig({ profileFile: profile, hostFile: host, env: {} });
    const server = config.server as Record<string, unknown>;
    expect(server.port).toBe(9000); // host beats profile
    expect((config.logging as Record<string, unknown>).level).toBe("debug");
  });

  it("env secrets apply under their path", () => {
    const loaded = loadConfig({
      env: { TANTALAR_SECRET_DATABASE__POSTGRES__URL: "postgres://secret" },
    });
    // Raw config holds the secret wrapper; unsecret() resolves real values.
    const resolved = unsecret(loaded.config) as { database: { postgres?: { url: string } } };
    expect(resolved.database.postgres?.url).toBe("postgres://secret");
  });
  it("unknown keys warn but do not fail", () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-cfg-"));
    const file = join(dir, "host.yaml");
    writeFileSync(file, "server:\n  port: 1\n  bogusKey: 2\n");
    const { warnings } = loadConfig({ hostFile: file, env: {} });
    expect(warnings.some((w) => w.message.includes("server.bogusKey"))).toBe(true);
  });

  it("recognizes the documented opt-in MCP section without enabling it by default", () => {
    const mcp = {
      http: { enabled: false, bind: "127.0.0.1", port: 8642, tlsViaProxy: false },
      mutatingToolsEnabled: false,
      limits: { timeoutMs: 30_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 120 },
    };
    const loaded = loadConfig({ cliOverrides: { mcp }, env: {} });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.config.mcp).toEqual(mcp);
    expect(DEFAULT_CONFIG).not.toHaveProperty("mcp");
  });

  it("dumpConfig redacts secrets and output is a valid input layer", () => {
    const cfg = deepMerge(DEFAULT_CONFIG, {
      database: { postgres: { url: "postgres://user:pw123@h/db" } },
      auth: { password: "hunter2" },
    });
    const dumped = dumpConfig(cfg);
    expect(dumped).not.toContain("hunter2"); // secret-shaped key name
    // Non-secret key names are masked only when supplied via TANTALAR_SECRET_*:
    const loaded = loadConfig({
      env: { TANTALAR_SECRET_DATABASE__POSTGRES__URL: "plain-secret-value" },
    });
    const envDump = dumpConfig(loaded.config);
    expect(envDump).not.toContain("plain-secret-value");
    expect(envDump).toContain("[REDACTED]");
    expect(dumped).toContain("[REDACTED]");
    // The redacted dump is structurally a valid layer.
    const reparsed = parseConfigYaml(envDump);
    // The dump contains only sections that exist in the defaults schema
    // (database.postgres is an optional extension of the sqlite default).
    expect(Object.keys(reparsed).sort()).toEqual(
      Object.keys(DEFAULT_CONFIG).sort(),
    );
    expect(redact({ nested: { apiKey: "k" } })).toEqual({ nested: { apiKey: "[REDACTED]" } });
  });

  it("dumpConfig hides the part of a webhook address that can hold a key", () => {
    const config = { plugins: { webhook: { targets: [
      { url: "https://hooks.example.com/services/T0/B0/path-key", secretEnvVar: "TANTALAR_WEBHOOK_A" },
      { url: "https://chat.example.com:8443?hook=query-key", eventTypes: ["dev.tantalar.event."] },
      { url: "not an address with-key" },
    ] } } };
    const dumped = dumpConfig(config);
    for (const key of ["path-key", "query-key", "with-key"]) expect(dumped).not.toContain(key);
    // The host stays, so a person can see which service gets the messages.
    expect(parseConfigYaml(dumped)).toMatchObject({ plugins: { webhook: { targets: [
      { url: "https://hooks.example.com/[REDACTED]" }, { url: "https://chat.example.com:8443/[REDACTED]", eventTypes: ["dev.tantalar.event."] }, { url: "[REDACTED]" },
    ] } } });
  });
});

afterAll(() => cleanupTempDirectories());

describe("private remote access policy", () => {
  const withRemote = (remote: unknown, jellyfinEnabled = true) =>
    deepMerge(structuredClone(DEFAULT_CONFIG), { jellyfin: { enabled: jellyfinEnabled }, remote } as Record<string, unknown>);
  const proxy = (address: string, target = "jellyfin", cls = "remote") => ({ address, class: cls, target });
  const problems = (config: Record<string, unknown>, options: Parameters<typeof resolveRemotePolicy>[1] = {}) => {
    try {
      resolveRemotePolicy(config, options);
      return [];
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteConfigError);
      return [...(error as RemoteConfigError).problems];
    }
  };

  it("is disabled by default and adds no default keys or warnings", () => {
    const { config, warnings } = loadConfig({ env: {} });
    expect(config).not.toHaveProperty("remote");
    expect(warnings).toEqual([]);
    expect(resolveRemotePolicy(config)).toEqual(DISABLED_REMOTE_POLICY);
    expect(resolveRemotePolicy(withRemote({}))).toEqual(DISABLED_REMOTE_POLICY);
  });

  it("rejects IPv6 link-local proxies even when pinned without a zone", () => {
    for (const address of ["fe80::1", "fe90::1234", "fea0::abcd", "FEBF:FFFF::1"]) {
      expect(problems(withRemote({ proxies: [proxy(address)] }), { expectedPlaybackProxy: address }))
        .toEqual(["remote.proxies[0].address must not be an IPv6 link-local address"]);
    }
  });

  it("rejects empty YAML sections that would silently remove registered proxies", () => {
    expect(problems(parseConfigYaml("remote:"))).toEqual(["remote must be a mapping"]);
    expect(problems(parseConfigYaml("remote:\n  proxies:"))).toEqual(["remote.proxies must be a list"]);
  });

  it("accepts a registered playback proxy with a custom HTTPS port and normalises IPv4-mapped IPv6", () => {
    const policy = resolveRemotePolicy(withRemote({
      proxies: [proxy("::ffff:172.30.0.10"), proxy("::FFFF:AC1E:B", "control", "lan"), proxy("fd00::20")],
      jellyfin: { enabled: true, publicUrl: "https://Media.Example.test:8443/" },
    }));
    expect(policy.proxies).toEqual([
      { address: "172.30.0.10", class: "remote", target: "jellyfin" },
      { address: "172.30.0.11", class: "lan", target: "control" },
      { address: "fd00::20", class: "remote", target: "jellyfin" },
    ]);
    expect(policy.jellyfin).toEqual({ enabled: true, publicUrl: "https://media.example.test:8443" });
    expect(policy.control).toEqual({ enabled: false, publicUrl: null });
    expect(normalizeIpAddress("::ffff:10.0.0.5")).toBe("10.0.0.5");
    expect(normalizeIpAddress("FD00:0:0::1")).toBe("fd00::1");
    expect(normalizeIpAddress("fe80::1%eth0")).toBeNull();
  });

  it("refuses loopback, wildcard, subnet, gateway, duplicate and malformed proxy addresses instead of dropping them", () => {
    const options = { gateways: ["172.30.0.1", "::ffff:192.168.1.1"] };
    for (const address of ["127.0.0.1", "::ffff:127.0.0.9", "::1", "0.0.0.0", "::", "172.30.0.0/24", "172.30.0.1", "192.168.1.1", "nas.local", "", "fe80::1%eth0"]) {
      expect(problems(withRemote({ proxies: [proxy(address)] }), options).join(" "), address).toMatch(/remote\.proxies\[0\]\.address/);
    }
    expect(problems(withRemote({ proxies: [proxy("172.30.0.10"), proxy("::ffff:172.30.0.10", "control")] })))
      .toEqual(["remote.proxies[1].address duplicates another proxy"]);
    expect(problems(withRemote({ proxies: [{ ...proxy("172.30.0.10"), key: "tskey-secret" }] })))
      .toEqual(["remote.proxies[0].key is not a known setting"]);
    expect(problems(withRemote({ proxies: [{ ip: "172.30.0.10", class: "remote", target: "jellyfin" }] })).join(" ")).toMatch(/ip is not a known setting/);
    expect(problems(withRemote({ proxies: [proxy("172.30.0.10", "web", "wan")] })))
      .toEqual(["remote.proxies[0].class must be lan or remote", "remote.proxies[0].target must be jellyfin, emby or control"]);
    expect(problems(withRemote({ proxies: "172.30.0.10" }))).toEqual(["remote.proxies must be a list"]);
    expect(problems(withRemote("on"))).toEqual(["remote must be a mapping"]);
  });

  it("treats unknown keys as errors so a typo cannot unregister a proxy", () => {
    expect(problems(withRemote({ proxy: [proxy("172.30.0.10")] }))).toEqual(["remote.proxy is not a known setting"]);
    expect(problems(withRemote({ jellyfin: { enable: true } }))).toEqual(["remote.jellyfin.enable is not a known setting"]);
    expect(problems(withRemote({ jellyfin: { enabled: "yes" } }))).toEqual(["remote.jellyfin.enabled must be true or false"]);
  });

  it("validates the public URL and the conditions for enabling playback", () => {
    for (const url of ["http://media.example.test", "https://user:pw@media.example.test", "https://media.example.test/jellyfin",
      "https://media.example.test/?x=1", "https://media.example.test/#a", "media.example.test", "https://"]) {
      expect(problems(withRemote({ proxies: [proxy("172.30.0.10")], jellyfin: { enabled: true, publicUrl: url } })).join(" "), url)
        .toMatch(/remote\.jellyfin\.publicUrl/);
    }
    expect(problems(withRemote({ proxies: [proxy("172.30.0.10")], jellyfin: { enabled: true } })).join(" ")).toMatch(/publicUrl must be an absolute HTTPS URL/);
    expect(problems(withRemote({ proxies: [proxy("172.30.0.10")], jellyfin: { enabled: true, publicUrl: "https://m.example" } }, false)))
      .toEqual(["remote.jellyfin.enabled requires jellyfin.enabled"]);
    expect(problems(withRemote({ proxies: [proxy("172.30.0.10", "control")], jellyfin: { enabled: true, publicUrl: "https://m.example" } })))
      .toEqual(["remote.jellyfin.enabled requires a proxy with target jellyfin"]);
    expect(problems(withRemote({ control: { enabled: true } }))).toEqual(["remote.control.enabled is reserved and must stay false"]);
    expect(problems(withRemote({ control: { publicUrl: "https://admin.example" } }))).toEqual(["remote.control.publicUrl is reserved and must stay empty"]);
    // A registered but disabled route still validates and keeps the proxy registered.
    expect(resolveRemotePolicy(withRemote({ proxies: [proxy("172.30.0.10")] }, false)).proxies).toHaveLength(1);
  });

  it("reads the route for Emby apps, with the same rules as the route for Jellyfin apps", () => {
    const withEmby = (remote: unknown, enabled = true) => ({ ...withRemote(remote), emby: { ...DEFAULT_CONFIG.emby, enabled } });
    const remote = { proxies: [proxy("172.30.0.12", "emby")], emby: { enabled: true, publicUrl: "https://emby.example.test" } };
    expect(resolveRemotePolicy(withEmby(remote), { expectedPlaybackProxy: "172.30.0.12" })).toMatchObject({
      proxies: [{ address: "172.30.0.12", class: "remote", target: "emby" }],
      jellyfin: { enabled: false, publicUrl: null }, emby: { enabled: true, publicUrl: "https://emby.example.test" },
    });
    expect(problems(withEmby(remote, false))).toEqual(["remote.emby.enabled requires emby.enabled"]);
    expect(problems(withEmby({ ...remote, proxies: [proxy("172.30.0.12")] }))).toEqual(["remote.emby.enabled requires a proxy with target emby"]);
    expect(problems(withEmby({ ...remote, emby: { enabled: true, publicUrl: "http://emby.example.test" } })).join(" ")).toMatch(/remote\.emby\.publicUrl/);
  });

  it("requires TANTALAR_PLAYBACK_PROXY_IP to match a remote playback proxy, even while playback is disabled", () => {
    const registered = withRemote({ proxies: [proxy("172.30.0.10"), proxy("172.30.0.11", "control")] }, false);
    expect(resolveRemotePolicy(registered, { expectedPlaybackProxy: "::ffff:172.30.0.10" }).proxies).toHaveLength(2);
    expect(problems(registered, { expectedPlaybackProxy: "172.30.0.12" })).toEqual([
      "TANTALAR_PLAYBACK_PROXY_IP must match a remote.proxies entry with class remote and target jellyfin or emby",
    ]);
    expect(problems(registered, { expectedPlaybackProxy: "172.30.0.11" })).toHaveLength(1);
    expect(problems(withRemote({ proxies: [proxy("172.30.0.10", "jellyfin", "lan")] }), { expectedPlaybackProxy: "172.30.0.10" })).toHaveLength(1);
    expect(problems(registered, { expectedPlaybackProxy: "" })).toEqual(["TANTALAR_PLAYBACK_PROXY_IP must be one IP address"]);
    expect(problems(loadConfig({ env: {} }).config, { expectedPlaybackProxy: "172.30.0.10" }))
      .toEqual(["TANTALAR_PLAYBACK_PROXY_IP is set but the remote section is missing"]);
    expect(problems(withRemote({}), { expectedPlaybackProxy: "172.30.0.10" })).toHaveLength(1);
  });

  it("loads the section from YAML without warnings and masks network details for diagnostics", () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-remote-"));
    const hostFile = join(dir, "host.yaml");
    writeFileSync(hostFile, [
      "jellyfin:", "  enabled: true",
      "remote:", "  proxies:", "    - address: 172.30.0.10", "      class: remote", "      target: jellyfin",
      "  jellyfin:", "    enabled: true", "    publicUrl: https://media.example.test",
    ].join("\n"));
    const loaded = loadConfig({ hostFile, env: {} });
    expect(loaded.warnings).toEqual([]);
    expect(resolveRemotePolicy(loaded.config).jellyfin.publicUrl).toBe("https://media.example.test");
    const masked = dumpConfig(redactRemoteNetwork(loaded.config));
    expect(masked).not.toContain("172.30.0.10");
    expect(masked).not.toContain("media.example.test");
    expect(parseConfigYaml(masked)).toMatchObject({ remote: { proxies: [{ address: "[REDACTED]", class: "remote", target: "jellyfin" }] } });
    expect(loaded.config).toMatchObject({ remote: { proxies: [{ address: "172.30.0.10" }] } });
  });
});
