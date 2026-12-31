/** Installs without Docker: the first settings, the copy before an update and the pinned tools. */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
// @ts-expect-error plain JavaScript, shipped as it is
import { goBackHint, isPublicAddress, protectDatabase, starterConfig } from "../packaging/launch.mjs";
// @ts-expect-error plain JavaScript, shipped as it is
import { ChecksumError, TOOLS, installTools } from "../packaging/tools.mjs";

const folder = () => mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "tantalar-packaging-"));
afterAll(cleanupTempDirectories);
afterEach(() => vi.unstubAllEnvs());

describe("first settings", () => {
  it.each(["10.0.0.4", "100.100.100.200", "127.0.0.1", "169.254.1.1", "172.16.0.9", "172.31.255.1", "192.168.1.20"])("%s is a private address", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["8.8.8.8", "100.63.0.1", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1"])("%s is a public address", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it("accepts the home network, but only this computer on a server with a public address", () => {
    expect(starterConfig("/data/tantalar.db", ["192.168.1.20"]).server).toEqual({ host: "0.0.0.0", port: 8790 });
    expect(starterConfig("/data/tantalar.db", ["10.0.0.4", "8.8.8.8"]).server).toEqual({ host: "127.0.0.1", port: 8790 });
  });
});

describe("copy of the database before an update", () => {
  function install() {
    const home = folder();
    const database = join(home, "data", "tantalar.db");
    mkdirSync(join(home, "data"));
    writeFileSync(database, "database one");
    writeFileSync(`${database}-wal`, "recent changes");
    return { home, database };
  }

  it("copies the database and its journal once for each new version", () => {
    const { home, database } = install();
    protectDatabase(home, database, "1.0.0");
    protectDatabase(home, database, "1.0.0");
    expect(existsSync(join(home, "before-update"))).toBe(false);

    protectDatabase(home, database, "1.1.0");
    const copy = join(home, "before-update");
    expect(readdirSync(copy).sort()).toEqual(["tantalar.db", "tantalar.db-wal", "version"]);
    expect(readFileSync(join(copy, "tantalar.db"), "utf8")).toBe("database one");
    expect(readFileSync(join(copy, "version"), "utf8")).toBe("1.0.0\n");

    // Only the owner can read the accounts in the copy.
    expect(statSync(copy).mode & 0o777).toBe(0o700);

    // A restart of the same version must not replace the copy with the changed database.
    writeFileSync(database, "changed by 1.1.0");
    protectDatabase(home, database, "1.1.0");
    expect(readFileSync(join(copy, "tantalar.db"), "utf8")).toBe("database one");

    // Nor must a return to the old version: it can read only the copy.
    protectDatabase(home, database, "1.0.0");
    expect(readFileSync(join(copy, "tantalar.db"), "utf8")).toBe("database one");
  });

  it("does not record the new version when the copy fails", () => {
    const { home, database } = install();
    protectDatabase(home, database, "1.0.0");
    writeFileSync(join(home, "before-update"), "a file is in the way");
    mkdirSync(join(home, "before-update.new"));
    // A folder with the name of the journal cannot be copied as a file.
    execFileSync("rm", [`${database}-wal`]);
    mkdirSync(`${database}-wal`);
    expect(() => protectDatabase(home, database, "1.1.0")).toThrow();
    expect(readFileSync(join(home, "installed-version"), "utf8")).toBe("1.0.0\n");
  });
});

describe("the first start after an update", () => {
  it("says how to go back using the docs site, from started.json or installed-version", () => {
    const home = folder();
    expect(goBackHint(home, "1.1.0")).toBe("");
    mkdirSync(join(home, "updates"));
    writeFileSync(join(home, "updates", "started.json"), JSON.stringify({ from: "1.0.0", to: "1.1.0" }));
    expect(goBackHint(home, "1.0.0")).toBe("");
    const hint = goBackHint(home, "1.1.0");
    expect(hint).toContain("This was the first start after the update from Tantalar 1.0.0.");
    expect(hint).toContain("To go back to 1.0.0: https://docs.tantalar.app/install/update/#if-the-new-version-does-not-work");

    // Manual/install-command update without updates/started.json falls back to installed-version.
    const manualHome = folder();
    writeFileSync(join(manualHome, "installed-version"), "1.0.0\n");
    expect(goBackHint(manualHome, "1.0.0")).toBe("");
    const manualHint = goBackHint(manualHome, "1.1.0");
    expect(manualHint).toContain("This was the first start after the update from Tantalar 1.0.0.");
    expect(manualHint).toContain("To go back to 1.0.0: https://docs.tantalar.app/install/update/#if-the-new-version-does-not-work");

    // If protectDatabase already updated installed-version in the same boot, previousVersion still names the prior version.
    writeFileSync(join(manualHome, "installed-version"), "1.1.0\n");
    expect(goBackHint(manualHome, "1.1.0")).toBe("");
    expect(goBackHint(manualHome, "1.1.0", "1.0.0")).toContain("To go back to 1.0.0: https://docs.tantalar.app/install/update/#if-the-new-version-does-not-work");
  });
});

describe("the update units for Linux", () => {
  const script = readFileSync(new URL("../packaging/install.sh", import.meta.url), "utf8");
  const helper = readFileSync(new URL("../packaging/update.mjs", import.meta.url), "utf8");
  it("gives the helper of root no place that the user tantalar can write", () => {
    expect(script).toContain('ExecStart="$app/runtime/node" "$app/packaging/update.mjs"');
    expect(script).toContain("app=/opt/tantalar home=/var/lib/tantalar");
    expect(helper).not.toMatch(/TANTALAR_HOME|TANTALAR_UPDATE_STATUS|\/var\/lib|keys/);
  });
  it("keeps the option that an installed helper uses for a newer script", () => {
    expect(helper).toContain('"install.sh"), "--from", work]');
    expect(script).toContain("--from) from=");
  });
  it("puts no test key in a package", () => {
    const build = readFileSync(new URL("../packaging/build.mjs", import.meta.url), "utf8");
    expect(build).not.toContain("test-release");
  });
});

describe("FFmpeg, 7-Zip and PAR2", () => {
  it("pins every tool for every system that has a package", () => {
    for (const tool of Object.values(TOOLS) as Array<{ downloads: Record<string, [string, string]> }>) {
      expect(Object.keys(tool.downloads).sort()).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]);
      for (const [url, sha256] of Object.values(tool.downloads)) {
        expect(url).toMatch(/^https:\/\/github\.com\//);
        expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it("refuses wrong bytes and keeps the folder clean", async () => {
    const server = createServer((_request, response) => response.end("not the official archive")).listen(0, "127.0.0.1");
    await once(server, "listening");
    vi.stubEnv("TANTALAR_TOOLS_MIRROR", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    const tools = folder();
    await expect(installTools(tools, ["par2"])).rejects.toThrow(ChecksumError);
    expect(readdirSync(tools)).toEqual([]);
    server.close();
  });

  it("warns without a network and leaves an installed tool alone", async () => {
    vi.stubEnv("TANTALAR_TOOLS_MIRROR", "http://127.0.0.1:9");
    const tools = folder();
    writeFileSync(join(tools, "par2"), "installed");
    writeFileSync(join(tools, ".par2-version"), TOOLS.par2.version);
    const events: Array<{ type: string; message?: string }> = [];
    await installTools(tools, ["7zip", "par2"], (event: { type: string }) => events.push(event));
    expect(events.map(({ type }) => type)).toEqual(["download", "warning"]);
    expect(events[1]!.message).toContain("7-Zip could not be installed: ");
    expect(readdirSync(tools).sort()).toEqual([".par2-version", "par2"]);
  });

  it("warns when the folder cannot be made, and does not stop the start", async () => {
    const file = join(folder(), "file");
    writeFileSync(file, "");
    const events: Array<{ type: string; message?: string }> = [];
    await installTools(join(file, "tools"), ["par2"], (event: { type: string }) => events.push(event));
    expect(events).toEqual([{ type: "warning", message: expect.stringContaining("could not be installed: ENOTDIR") }]);
  });
});
