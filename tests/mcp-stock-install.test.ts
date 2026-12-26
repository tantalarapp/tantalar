import { afterAll, describe, expect, it } from "vitest";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { boot, resolveMcpDesiredEntry } from "../apps/server/src/kernel.js";

const MCP_ID = "dev.tantalar.plugin.mcp";
const DEFAULT_PORT = 8642;

afterAll(() => cleanupTempDirectories());

async function portFree(port: number): Promise<boolean> {
  const server = createNetServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

describe("MCP desired state at boot", () => {
  const persisted = (enabled: number, desiredConfig: unknown) => ({
    enabled,
    installedSource: "plugins/mcp-server/manifest.json",
    desiredConfig,
  });

  it("mounts the contract default on a stock install", () => {
    expect(resolveMcpDesiredEntry({})).toEqual({
      enabled: true,
      manifestPath: "plugins/mcp-server/manifest.json",
      config: {
        http: { enabled: true, bind: "127.0.0.1", port: DEFAULT_PORT, tlsViaProxy: false },
        mutatingToolsEnabled: false,
        limits: { timeoutMs: 30_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 120 },
      },
    });
  });

  it("keeps a plugin-set opt-out and a stored opt-out", () => {
    expect(resolveMcpDesiredEntry({ fileEntry: { enabled: true } })).toMatchObject({ manifestPath: "plugins/mcp-server/manifest.json" });
    expect(resolveMcpDesiredEntry({ fileEntry: { enabled: false } })).toEqual({ enabled: false });
    const stored = resolveMcpDesiredEntry({ persisted: persisted(0, JSON.stringify({ http: { port: 19001 } })) });
    expect(stored).toMatchObject({ enabled: false, config: { http: { port: 19001 } } });
  });

  it("keeps file and stored precedence, and falls back from invalid stored state", () => {
    const fileConfig = { http: { port: 19002 } };
    expect(resolveMcpDesiredEntry({ configuredMcp: fileConfig })).toMatchObject({ enabled: true, config: fileConfig });
    expect(resolveMcpDesiredEntry({
      configuredMcp: fileConfig,
      persisted: persisted(1, { http: { port: 19003 } }),
    })).toMatchObject({ enabled: true, config: { http: { port: 19003 } } });
    let warned = false;
    expect(resolveMcpDesiredEntry({
      configuredMcp: fileConfig,
      persisted: persisted(1, "[]"),
      onInvalidPersisted: () => { warned = true; },
    })).toMatchObject({ enabled: true, config: fileConfig });
    expect(warned).toBe(true);
    // An enabled row without stored config falls back to the file or default.
    expect(resolveMcpDesiredEntry({ persisted: persisted(1, null) })).toMatchObject({ enabled: true });
  });

  it("reports when saved settings replace a different value of the file", () => {
    let reports = 0;
    const resolve = (configuredMcp: unknown, saved: unknown) => resolveMcpDesiredEntry({ configuredMcp, persisted: persisted(1, saved), onFileOverridden: () => { reports += 1; } });
    const saved = { http: { enabled: true, bind: "127.0.0.1", port: 19002 }, limits: { timeoutMs: 30_000 } };
    resolve({ http: { port: 19002 } }, saved);
    resolve(undefined, saved);
    expect(reports).toBe(0);
    resolve({ http: { port: 19005 } }, saved);
    expect(reports).toBe(1);
  });

  it("keeps a stored opt-out off when its config is missing or invalid", () => {
    for (const desiredConfig of [null, "[]", "not json"]) {
      expect(resolveMcpDesiredEntry({ persisted: persisted(0, desiredConfig) })).toMatchObject({ enabled: false });
      expect(resolveMcpDesiredEntry({
        configuredMcp: { http: { port: 19004 } },
        persisted: persisted(0, desiredConfig),
        onInvalidPersisted: () => undefined,
      })).toMatchObject({ enabled: false });
    }
  });

  it("reports a healthy module with no recovery on a stock install, without Apply", async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-mcp-stock-"));
    const kernel = await boot({
      env: {},
      cliOverrides: {
        server: { port: 0 },
        database: { dialect: "sqlite", sqlite: { path: join(dir, "stock.db") } },
      },
    });
    try {
      const plugins = kernel.config.config.plugins as { set: Record<string, { enabled?: boolean }> };
      expect(plugins.set[MCP_ID]?.enabled).toBe(true);
      // Other test files can boot a stock install at the same time and hold
      // the contract default port. Only that real conflict may skip the rest.
      if (!kernel.supervisor.get(MCP_ID)) {
        expect(await portFree(DEFAULT_PORT)).toBe(false);
        ctx.skip();
      }
      const address = await kernel.listen("127.0.0.1", 0);
      await kernel.auth.createUser("mcp-stock-admin", "password-mcp-stock-1", "admin");
      const login = await fetch(`${address}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "mcp-stock-admin", password: "password-mcp-stock-1" }),
      });
      const cookie = (login.headers.getSetCookie?.() ?? [])
        .map((value) => value.split(";")[0])
        .find((value) => value.startsWith("tantalar_session=")) ?? "";
      const status = await (await fetch(`${address}/api/v1/mcp/status`, { headers: { cookie } })).json();
      expect(status).toMatchObject({
        mounted: true,
        healthy: true,
        activeTransport: "Streamable HTTP",
        endpoint: `http://127.0.0.1:${DEFAULT_PORT}/`,
        mutatingToolsEnabled: false,
        recovery: null,
      });
      // The default is derived at boot, not written as an applied configuration.
      const row = await kernel.db.selectFrom("plugin_state").selectAll().where("pluginId", "=", MCP_ID).executeTakeFirst();
      expect(row).toBeUndefined();
    } finally {
      await kernel.shutdown();
    }
  }, 30_000);

  it("shows the defaults for a port and limits that the file leaves out", async () => {
    const kernel = await boot({
      env: {}, skipConfigPlugins: true,
      cliOverrides: { server: { port: 0 }, mcp: { http: { enabled: true, bind: "127.0.0.1" } },
        database: { dialect: "sqlite", sqlite: { path: join(mkdtempSync(join(tmpdir(), "tantalar-mcp-yaml-")), "yaml.db") } } },
    });
    try {
      const address = await kernel.listen("127.0.0.1", 0);
      const session = await kernel.auth.createSession(await kernel.auth.createUser("mcp-yaml-admin", "password-mcp-yaml-1", "admin"));
      const status = await (await fetch(`${address}/api/v1/mcp/status`, { headers: { cookie: `tantalar_session=${session.token}` } })).json();
      expect(status.configError).toBeNull();
      expect(status.configuration).toEqual({
        http: { enabled: true, bind: "127.0.0.1", port: DEFAULT_PORT, tlsViaProxy: false }, mutatingToolsEnabled: false,
        limits: { timeoutMs: 30_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 120 },
      });
    } finally {
      await kernel.shutdown();
    }
  }, 30_000);

  it("boots without opening a listener when a stored opt-out has no config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-mcp-optout-"));
    const databasePath = join(dir, "optout.db");
    const first = await boot({
      env: {}, skipConfigPlugins: true,
      cliOverrides: { server: { port: 0 }, database: { dialect: "sqlite", sqlite: { path: databasePath } } },
    });
    try {
      expect(first.supervisor.get(MCP_ID)).toBeUndefined();
      await first.db.insertInto("plugin_state").values({
        pluginId: MCP_ID, state: "unmounted", restartCount: 0, updatedAt: new Date().toISOString(),
        installedSource: "plugins/mcp-server/manifest.json", enabled: 0, capabilitiesSnapshot: null, desiredConfig: null,
      }).execute();
    } finally {
      await first.shutdown();
    }
    const second = await boot({
      env: {},
      cliOverrides: { server: { port: 0 }, database: { dialect: "sqlite", sqlite: { path: databasePath } } },
    });
    try {
      const plugins = second.config.config.plugins as { set: Record<string, { enabled?: boolean }> };
      expect(plugins.set[MCP_ID]?.enabled).toBe(false);
      expect(second.supervisor.get(MCP_ID)).toBeUndefined();
      expect(second.supervisor.get("dev.tantalar.plugin.library")?.state).toBe("healthy");
    } finally {
      await second.shutdown();
    }
  }, 30_000);

  it("finishes startup and stays ready when the MCP port is in use", async () => {
    const holder = createNetServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const port = (holder.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), "tantalar-mcp-conflict-"));
    try {
      const kernel = await boot({
        env: {},
        cliOverrides: {
          server: { port: 0 },
          database: { dialect: "sqlite", sqlite: { path: join(dir, "conflict.db") } },
          mcp: { http: { enabled: true, bind: "127.0.0.1", port, tlsViaProxy: false } },
        },
      });
      try {
        await kernel.listen("127.0.0.1", 0);
        expect(kernel.supervisor.get(MCP_ID)).toBeUndefined();
        expect(kernel.readiness().ready).toBe(true);
      } finally {
        await kernel.shutdown();
      }
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  }, 30_000);
});
