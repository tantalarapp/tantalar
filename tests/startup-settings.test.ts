/** Settings from the configuration file at the start of the server. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, dumpConfig, parseConfigYaml } from "@tantalar/config";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.resetModules(); cleanupTempDirectories(); });

describe("--dump-config", () => {
  /** Run main.ts as `node main.js --dump-config` does, with this configuration file. */
  const dump = async (yaml: string) => {
    const file = join(mkdtempSync(join(tmpdir(), "tantalar-dump-")), "tantalar.yaml");
    writeFileSync(file, yaml);
    vi.stubEnv("TANTALAR_CONFIG_FILE", file);
    vi.stubEnv("TANTALAR_SECRET_DATABASE__POSTGRES__URL", undefined);
    const argv = process.argv;
    process.argv = ["node", "main.js", "--dump-config"];
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation(((text: string) => { output += text; return true; }) as never);
    vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    try { await expect(import("../apps/server/src/main.js")).rejects.toThrow("exit"); }
    finally { process.argv = argv; vi.restoreAllMocks(); }
    return output;
  };

  it("shows the settings of the configuration file in use", async () => {
    const config = parseConfigYaml(await dump("server:\n  host: 0.0.0.0\n  port: 9123\nlogging:\n  level: debug\n"));
    expect(config).toMatchObject({ server: { host: "0.0.0.0", port: 9123 }, logging: { level: "debug" }, database: { dialect: "sqlite" } });
  });

  it("shows the settings of an imported configuration, and the configuration file wins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-dump-import-"));
    writeFileSync(join(dir, "configuration.runtime.json"), JSON.stringify({
      config: { ...DEFAULT_CONFIG, server: { host: "10.0.0.9", port: 9555 }, logging: { level: "debug" }, imported: { apiKey: "hidden-1" } }, environment: {},
    }));
    const output = await dump(`server:\n  port: 9123\ndatabase:\n  dialect: sqlite\n  sqlite:\n    path: ${join(dir, "t.db")}\n`);
    expect(parseConfigYaml(output)).toMatchObject({ server: { host: "10.0.0.9", port: 9123 }, logging: { level: "debug" }, database: { sqlite: { path: join(dir, "t.db") } } });
    expect(output).not.toContain("hidden-1");
  });

  it("shows no secret of the configuration file", async () => {
    const output = await dump([
      "server:", "  host: 0.0.0.0",
      "database:", "  dialect: postgres", "  postgres:", "    url: postgres://owner:db-pass-1@db.example:5432/tantalar",
      "plugins:", "  set:", "    org.example.plugin.one:", "      config:",
      "        apiKey: hidden-2", "        privateKey: hidden-3", "        feed: https://feed.example/rss?apikey=hidden-4&cat=5",
      "        servers:", "          - host: news.example", "            password: hidden-5",
    ].join("\n"));
    expect(output).toContain("0.0.0.0");
    expect(output).toContain("db.example:5432/tantalar");
    expect(output).toContain("news.example");
    expect(output).not.toMatch(/db-pass-1|hidden-/);
  });

  it("shows no value of other secret names in plugin settings or addresses", async () => {
    const names = ["cookie", "passkey", "pass", "pwd", "psk", "presharedKey", "key", "auth", "bearer", "authorization", "X-Api-Key", "sessionId"];
    const output = await dump([
      "plugins:", "  set:", "    org.example.plugin.one:", "      config:",
      ...names.map((name, index) => `        ${name}: hidden-${index}`),
      "        feeds:", ...["passkey", "pass", "torrent_pass", "authkey", "key", "auth", "session_id"].map(name => `          - https://feed.example/rss?cat=5&${name}=hidden-url&page=2`),
      "    org.example.plugin.two:", "      config:", "        auth:", "          mode: basic", "          username: shown-user",
    ].join("\n"));
    expect(output).not.toContain("hidden-");
    expect(output).toContain("page=2");
    expect(output).toContain("shown-user");
  });

  it("hides no default setting", () => {
    expect(parseConfigYaml(dumpConfig(DEFAULT_CONFIG))).toEqual(DEFAULT_CONFIG);
  });
});

describe("logging.level", () => {
  /** The messages of a server that starts with this level, and stops. */
  const start = async (logging: object | undefined) => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((line: string) => { lines.push(line); return true; }) as never);
    const { boot } = await import("../apps/server/src/kernel.js");
    const kernel = await boot({
      env: {},
      cliOverrides: {
        ...(logging ? { logging } : {}), not_a_setting: true,
        database: { dialect: "sqlite", sqlite: { path: join(mkdtempSync(join(tmpdir(), "tantalar-log-level-")), "t.db") } },
        plugins: { set: Object.fromEntries(Object.keys(DEFAULT_CONFIG.plugins!.set as object).map(id => [id, { enabled: false }])), requiredCapabilities: [] },
        mcp: { http: { port: 0 } },
      },
    });
    await kernel.shutdown();
    vi.restoreAllMocks();
    return lines.filter(line => line.startsWith("{")).map(line => (JSON.parse(line) as { msg: string }).msg);
  };
  const info = "migrations applied";
  const warning = "unknown config key: not_a_setting";

  it("is info when the file does not set it", async () => {
    const messages = await start(undefined);
    expect(messages).toContain(info);
    expect(messages).toContain(warning);
  });

  it("hides the messages below the level", async () => {
    const warn = await start({ level: "warn" });
    expect(warn).not.toContain(info);
    expect(warn).toContain(warning);
    expect(await start({ level: "error" })).not.toContain(warning);
  });

  it("gives a warning for an unknown level and uses info", async () => {
    const messages = await start({ level: "loud" });
    expect(messages.join("\n")).toContain('unknown logging.level "loud"; using info');
    expect(messages).toContain(info);
  });
});
