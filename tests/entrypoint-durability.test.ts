/**
 * Docker entrypoint durability.
 *
 * Proves the starter-config contract by executing the real entrypoint
 * script with sh in a sandboxed temp root:
 *   - first `server` invocation writes the starter config;
 *   - a second invocation PRESERVES operator edits (no overwrite);
 *   - TANTALAR_RESET_CONFIG=1 regenerates deliberately;
 *   - default port constant is 8790; TANTALAR_PORT overrides;
 *   - container installs start without fixture modules and stay ready.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "@tantalar/config";

const ENTRYPOINT = resolve("docker/entrypoint.sh");
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-entrypoint-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  chmodSync(ENTRYPOINT, 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runServer(extraEnv: Record<string, string> = {}): void {
  // The entrypoint execs node main.js on success; stub node resolution by
  // overriding PATH so the exec target is a no-op script.
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const stub = join(bin, "node");
  writeFileSync(stub, "#!/bin/sh\nexit 0\n");
  chmodSync(stub, 0o755);
  execFileSync(ENTRYPOINT, ["server"], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env["PATH"]}`,
      TANTALAR_CONFIG_FILE: join(dir, "tantalar.yaml"),
      TANTALAR_DATA_DIR: join(dir, "data"),
      TANTALAR_LEGACY_DATA_DIRS: join(dir, "legacy"),
      ...extraEnv,
    },
  });
}

const configPath = () => join(dir, "tantalar.yaml");

describe("entrypoint starter-config durability", () => {
  it("writes the starter config when absent, defaulting to port 8790", () => {
    runServer();
    const text = readFileSync(configPath(), "utf8");
    expect(text).toContain("port: 8790");
    expect(text).toContain("dialect: sqlite");
  });

  it("disables the fixture modules and requires only real-provider capabilities", () => {
    const { config, warnings } = loadConfig({ hostFile: configPath() });
    const plugins = config.plugins as { set: Record<string, { enabled: boolean; manifestPath?: string }>; requiredCapabilities: string[] };
    for (const fixture of ["fixture-indexer", "fixture-tracker", "fixture-download-client"]) {
      expect(plugins.set[`dev.tantalar.plugin.${fixture}`]?.enabled).toBe(false);
    }
    // Real modules keep their defaults; Acquisition setup still checks real indexers.
    expect(plugins.set["dev.tantalar.plugin.library"]?.enabled).toBe(true);
    expect(plugins.set["dev.tantalar.plugin.metadata-tmdb-tvdb"]?.enabled).toBe(true);
    expect(plugins.requiredCapabilities).toEqual([
      "dev.tantalar.capability.importer",
      "dev.tantalar.capability.metadata-provider",
    ]);
    expect(warnings).toEqual([]);
  });

  it("does NOT overwrite an existing config across restarts (operator edits survive)", () => {
    const edited = readFileSync(configPath(), "utf8").replace("8790", "9999");
    writeFileSync(configPath(), edited);
    runServer();
    expect(readFileSync(configPath(), "utf8")).toContain("port: 9999");
  });

  it("regenerates the starter config only when TANTALAR_RESET_CONFIG=1", () => {
    runServer({ TANTALAR_RESET_CONFIG: "1" });
    expect(readFileSync(configPath(), "utf8")).toContain("port: 8790");
  });

  it("TANTALAR_PORT overrides the starter port on a fresh install", () => {
    const bin = join(dir, "bin2");
    mkdirSync(bin, { recursive: true });
    const stub = join(bin, "node");
    writeFileSync(stub, "#!/bin/sh\nexit 0\n");
    chmodSync(stub, 0o755);
    const fresh = join(dir, "fresh.yaml");
    execFileSync(ENTRYPOINT, ["server"], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"]}`,
        TANTALAR_CONFIG_FILE: fresh,
        TANTALAR_DATA_DIR: join(dir, "data"),
        TANTALAR_PORT: "7654",
      },
    });
    expect(readFileSync(fresh, "utf8")).toContain("port: 7654");
  });

  it("warns when TANTALAR_PORT differs from server.port in an existing config and healthcheck follows the config port", () => {
    const bin = join(dir, "bin-health");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "node"), 0o755);
    const curlLog = join(dir, "curl-url.txt");
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf '%s' "$2" > "${curlLog}"\nexit 0\n`);
    chmodSync(join(bin, "curl"), 0o755);

    const existing = join(dir, "existing-port.yaml");
    writeFileSync(existing, "server:\n  host: 0.0.0.0\n  port: 8790\njellyfin:\n  port: 8096\n");

    const startResult = spawnSync(ENTRYPOINT, ["server"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"]}`,
        TANTALAR_CONFIG_FILE: existing,
        TANTALAR_DATA_DIR: join(dir, "data"),
        TANTALAR_LEGACY_DATA_DIRS: join(dir, "legacy"),
        TANTALAR_PORT: "8795",
      },
    });
    expect(startResult.status, startResult.stderr).toBe(0);
    expect(startResult.stderr).toContain("TANTALAR_PORT=8795 is ignored");
    expect(startResult.stderr).toContain("server.port=8790");

    // Health check must probe the configured port (8790), not the ignored TANTALAR_PORT (8795).
    const healthResult = spawnSync(ENTRYPOINT, ["healthcheck"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"]}`,
        TANTALAR_CONFIG_FILE: existing,
        TANTALAR_PORT: "8795",
      },
    });
    expect(healthResult.status, healthResult.stderr).toBe(0);
    expect(readFileSync(curlLog, "utf8")).toBe("http://127.0.0.1:8790/healthz");

    // Health check falls back to TANTALAR_PORT when no config file exists yet.
    const fallbackResult = spawnSync(ENTRYPOINT, ["healthcheck"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"]}`,
        TANTALAR_CONFIG_FILE: join(dir, "missing.yaml"),
        TANTALAR_PORT: "8795",
      },
    });
    expect(fallbackResult.status, fallbackResult.stderr).toBe(0);
    expect(readFileSync(curlLog, "utf8")).toBe("http://127.0.0.1:8795/healthz");

    // Reject invalid TANTALAR_PORT values on server start.
    const invalidPort = spawnSync(ENTRYPOINT, ["server"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"]}`,
        TANTALAR_CONFIG_FILE: existing,
        TANTALAR_DATA_DIR: join(dir, "data"),
        TANTALAR_PORT: "99999",
      },
    });
    expect(invalidPort.status).toBe(1);
    expect(invalidPort.stderr).toContain("TANTALAR_PORT is out of range");
  });
});
