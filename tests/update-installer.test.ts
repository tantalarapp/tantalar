/** "Update now": what the server does before and after the exchange of the program. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import type { Release } from "../apps/server/src/update-feed.js";
import { createUpdateInstaller, installKind, type UpdateInstaller } from "../apps/server/src/update-installer.js";

const bytes = Buffer.from("the new version".repeat(1_000));
const file = { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
const linuxFile = `tantalar-linux-${process.arch}.tar.gz`;
const release: Release = {
  format: 1, version: "1.1.0", label: "1.1", publishedAt: "2027-01-02T03:04:05Z", notes: [],
  files: { "Tantalar-mac.dmg": file, "Tantalar-windows.exe": file, [linuxFile]: file },
};
afterAll(cleanupTempDirectories);

let server: Server, base: string, home: string, updates: string, root: string, status: string, body: Buffer;
let output: string[];
beforeEach(async () => {
  body = bytes;
  server = createServer((_request, response) => response.end(body)).listen(0, "127.0.0.1");
  await once(server, "listening");
  base = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "tantalar-update-installer-"));
  home = join(base, "home");
  updates = join(home, "updates");
  root = join(base, "Applications/Tantalar.app/Contents/Resources/server");
  status = join(base, "status.json");
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(home, "data/tantalar.db"), "database");
  output = [];
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { output.push(String(text)); return true; });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); server.close(); });

function create(kind: string, version = "1.0.0", change: { sqlitePath?: undefined; env?: NodeJS.ProcessEnv; root?: string } = {}): UpdateInstaller {
  return createUpdateInstaller({
    sqlitePath: "sqlitePath" in change ? undefined : join(home, "data/tantalar.db"), version, root: change.root ?? root,
    env: { TANTALAR_INSTALL: kind, TANTALAR_HOME: home, TANTALAR_APP: "1", TANTALAR_UPDATE_STATUS: status,
      TANTALAR_DOWNLOAD_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ...change.env },
  })!;
}
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 5_000, interval: 10 });

describe("the saved state", () => {
  it.each(["{}", "null", "[]", "damaged", '{"to":7,"version":"x"}'])("starts the server when the files contain %s", (text) => {
    for (const kind of ["mac", "linux"]) {
      mkdirSync(updates, { recursive: true });
      for (const name of ["started.json", "result.json"]) writeFileSync(join(updates, name), text);
      const installer = create(kind);
      expect(installer.progress()).toBeNull();
      expect(installer.lastResult()).toBeNull();
    }
  });
});

describe("where the button works", () => {
  it.each(["docker", "unraid", "kubernetes", "source", "", "toString"])("has no installer for %j", (kind) => {
    expect(createUpdateInstaller({ sqlitePath: "/data/tantalar.db", env: { TANTALAR_INSTALL: kind, TANTALAR_HOME: home } })).toBeNull();
  });

  it("auto-detects Unraid and Kubernetes from safe container env signals without breaking host-managed Docker", () => {
    expect(installKind({ TANTALAR_INSTALL: "docker" })).toBe("docker");
    expect(installKind({ TANTALAR_INSTALL: "docker", HOST_OS: "Unraid" })).toBe("unraid");
    expect(installKind({ TANTALAR_INSTALL: "docker", UNRAID_VERSION: "7.0.0" })).toBe("unraid");
    expect(installKind({ TANTALAR_INSTALL: "docker", TANTALAR_CONTAINER_MANAGER: "unraid" })).toBe("unraid");
    expect(installKind({ TANTALAR_INSTALL: "unraid" })).toBe("unraid");
    expect(installKind({ TANTALAR_INSTALL: "docker", KUBERNETES_SERVICE_HOST: "10.96.0.1" })).toBe("kubernetes");
    expect(installKind({ TANTALAR_INSTALL: "kubernetes" })).toBe("kubernetes");
    // Host update service keeps the Docker one-click update path intact.
    expect(installKind({ TANTALAR_INSTALL: "docker", HOST_OS: "Unraid", TANTALAR_DOCKER_UPDATE: "/run/update" })).toBe("docker");
    expect(createUpdateInstaller({
      sqlitePath: "/sqlite/tantalar.db",
      env: { TANTALAR_INSTALL: "docker", HOST_OS: "Unraid", TANTALAR_DOCKER_UPDATE: base },
    })).not.toBeNull();
  });

  it("does not work with PostgreSQL", async () => {
    const installer = create("mac", "1.0.0", { sqlitePath: undefined });
    expect(await installer.blocked()).toContain("PostgreSQL");
    await expect(installer.start(release)).rejects.toThrow("PostgreSQL");
    expect(existsSync(updates)).toBe(false);
  });

  it("needs the app, in a folder that this user can change", async () => {
    expect(await create("mac").blocked()).toBeNull();
    expect(await create("mac", "1.0.0", { env: { TANTALAR_APP: "" } }).blocked()).toContain("without its app");
    expect(await create("mac", "1.0.0", { root: "/private/var/folders/x/AppTranslocation/1/d/Tantalar.app/Contents/Resources/server" }).blocked()).toContain("move it to Applications");
    expect(await create("mac", "1.0.0", { root: "/Volumes/Tantalar/Tantalar.app/Contents/Resources/server" }).blocked()).toContain("move it to Applications");
    chmodSync(join(base, "Applications"), 0o500);
    if (process.getuid!() !== 0) expect(await create("mac").blocked()).toContain("cannot change the folder");
    chmodSync(join(base, "Applications"), 0o700);
  });

  it("explains when the macOS package is still building for a newly published release", async () => {
    const installer = create("mac");
    const withoutMac = { ...release, files: { "Tantalar-windows.exe": release.files["Tantalar-windows.exe"]! } };
    expect(await installer.blocked(withoutMac)).toBe("The macOS download for this release is still building. Check again in a few minutes.");
    await expect(installer.start(withoutMac)).rejects.toThrow("still building");
    expect(await installer.blocked(release)).toBeNull();
  });

  it("needs the update units on Linux", async () => {
    expect(await create("linux", "1.0.0", { env: { TANTALAR_UPDATE_STATUS: undefined } }).blocked()).toContain("no update service");
    const bin = join(base, "bin");
    mkdirSync(bin);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"]}`);
    const answer = (text: string) => writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$@" > ${base}/asked\n${text}\n`, { mode: 0o755 });
    answer("echo inactive; exit 3");
    expect(await create("linux").blocked()).toContain("turned off");
    expect(readFileSync(join(base, "asked"), "utf8")).toBe("--user is-active tantalar-update.path\n");
    answer("echo active");
    expect(await create("linux", "1.0.0", { env: { TANTALAR_UPDATE_STATUS: "/run/tantalar-update/status.json" } }).blocked()).toBeNull();
    expect(readFileSync(join(base, "asked"), "utf8")).toBe("is-active tantalar-update.path\n");
    // A system that does not let a service ask.
    answer("echo 'Failed to connect to bus' >&2; exit 1");
    expect(await create("linux").blocked()).toBeNull();
  });
});

describe("Mac and Windows", () => {
  it.each([["mac", "Tantalar-mac.dmg"], ["windows", "Tantalar-windows.exe"]])("%s: downloads, checks and asks the app", async (kind, name) => {
    const installer = create(kind);
    expect(installer.progress()).toBeNull();
    const starting = installer.start(release);
    await expect(installer.start(release)).rejects.toThrow("already runs");
    await starting;
    expect(installer.progress()).toMatchObject({ version: "1.1.0" });
    await expect(installer.start(release)).rejects.toThrow("already runs");
    await until(() => output.length > 0);
    // The app gets no path and no name from the server.
    expect(output).toEqual(['@tantalar {"status":"update"}\n']);
    expect(readFileSync(join(updates, name))).toEqual(bytes);
    expect(installer.progress()).toMatchObject({ state: "installing", stage: "installing", version: "1.1.0", startedAt: expect.any(String) });
    expect(installer.lastResult()).toBeNull();

    // The new version starts, and its first start deletes the download.
    const next = create(kind, "1.1.0");
    expect(next.progress()).toBeNull();
    expect(next.lastResult()).toMatchObject({ version: "1.1.0", installed: true, error: null });
    await until(() => readdirSync(updates).join() === "result.json");
    expect(create(kind, "1.1.0").lastResult()).toMatchObject({ installed: true });
  });

  it("keeps the old version and the reason when the download is damaged", async () => {
    body = Buffer.alloc(bytes.length);
    const installer = create("mac");
    await installer.start(release);
    await until(() => installer.progress() === null);
    expect(installer.lastResult()).toMatchObject({ version: "1.1.0", installed: false, error: expect.stringContaining("damaged") });
    expect(output).toEqual([]);
    // It does not block the next one.
    body = bytes;
    await installer.start(release);
    expect(installer.lastResult()).toBeNull();
    await until(() => output.length > 0);
  });

  it("reads the reason of the app, with and without a restart of the server", async () => {
    const installer = create("mac");
    await installer.start(release);
    await until(() => output.length > 0);
    writeFileSync(join(updates, "error.txt"), "macOS did not let Tantalar replace its app");
    const old = create("mac");
    expect(old.lastResult()).toMatchObject({ version: "1.1.0", installed: false, error: "macOS did not let Tantalar replace its app" });

    await until(() => readdirSync(updates).join() === "result.json");
    await old.start(release);
    await until(() => output.length > 1);
    writeFileSync(join(updates, "error.txt"), "no space");
    expect(old.progress()).toBeNull();
    expect(old.lastResult()).toMatchObject({ installed: false, error: "no space" });
  });

  it("does not block the next update after a killed one", async () => {
    mkdirSync(updates);
    writeFileSync(join(updates, "started.json"), JSON.stringify({ from: "1.0.0", to: "1.1.0", at: new Date().toISOString() }));
    writeFileSync(join(updates, "Tantalar-mac.dmg"), "half a download");
    const installer = create("mac");
    expect(installer.lastResult()).toMatchObject({ installed: false, error: "The update did not finish. Try again." });
    await installer.start(release);
    await until(() => output.length > 0);
    expect(readFileSync(join(updates, "Tantalar-mac.dmg"))).toEqual(bytes);
  });

  it("refuses an older version, a missing file and a disk without space", async () => {
    await expect(create("mac", "1.1.0").start(release)).rejects.toThrow("not newer");
    await expect(create("mac").start({ ...release, files: {} })).rejects.toThrow("no download for this computer");
    await expect(create("mac").start({ ...release, files: { "Tantalar-mac.dmg": { ...file, size: 2 ** 50 } } })).rejects.toThrow("free disk space");
    expect(create("mac").lastResult()).toBeNull();
  });
});

describe("Linux", () => {
  // Two writes in one test can have the same time. A real helper needs longer.
  let time = Date.now() / 1000;
  const report = (value: object) => {
    writeFileSync(status, JSON.stringify({ pid: process.pid, ...value }));
    utimesSync(status, ++time, time);
  };
  beforeEach(() => {
    const bin = join(base, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), "#!/bin/sh\necho active\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"]}`);
  });

  it("only writes the request and reads the status of the helper", async () => {
    report({ state: "failed", error: "an older update" });
    const installer = create("linux");
    await installer.start(release);
    expect(Date.now() - Date.parse(readFileSync(join(updates, "request"), "utf8"))).toBeLessThan(5_000);
    expect(readdirSync(updates).sort()).toEqual(["request", "started.json"]);
    expect(installer.progress()).toMatchObject({ state: "downloading", stage: "verifying", version: "1.1.0", percent: 0, startedAt: expect.any(String) });
    report({ state: "downloading", stage: "downloading", percent: 40 });
    expect(installer.progress()).toMatchObject({ state: "downloading", stage: "downloading", version: "1.1.0", percent: 40, startedAt: expect.any(String) });
    report({ state: "installing", stage: "installing", detail: "Backing up database and installing" });
    expect(installer.progress()).toMatchObject({ state: "installing", stage: "installing", detail: "Backing up database and installing", version: "1.1.0", startedAt: expect.any(String) });
    const next = create("linux", "1.1.0");
    expect(next.progress()).toBeNull();
    expect(next.lastResult()).toMatchObject({ version: "1.1.0", installed: true });
    // A deletion of the request would ask for one more update.
    await until(() => readdirSync(updates).sort().join() === "request,result.json");
  });

  it("shows the reason of the helper, and notices a helper that was stopped", async () => {
    const installer = create("linux");
    await installer.start(release);
    report({ state: "failed", error: "The disk is full. Nothing was changed." });
    expect(installer.lastResult()).toMatchObject({ installed: false, error: "The disk is full. Nothing was changed." });
    await installer.start(release);
    report({ state: "installing", pid: 2 ** 30 });
    expect(installer.lastResult()).toMatchObject({ installed: false, error: "The update did not finish. Try again." });
    await installer.start(release);
    expect(installer.progress()).toMatchObject({ state: "downloading" });
  });

  it("does not wait for a helper that never starts", async () => {
    const installer = create("linux");
    await installer.start(release);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    expect(installer.progress()).toBeNull();
    expect(installer.lastResult()?.error).toContain("did not answer");
  });
});

describe("Docker host updates", () => {
  it.runIf(process.platform === "linux")("requires a live Docker service and a signed image", async () => {
    const installer = createUpdateInstaller({ sqlitePath: "/sqlite/tantalar.db", env: { TANTALAR_INSTALL: "docker", TANTALAR_DOCKER_UPDATE: base } })!;
    expect(await installer.blocked()).toContain("offline");
    const report = (state: string, extra: Record<string, unknown> = {}) =>
      writeFileSync(status, JSON.stringify({ state, version: release.version, at: new Date().toISOString(), ...extra }));
    report("idle");
    await expect(installer.start(release)).rejects.toThrow("signed Docker image");
    const signed = { ...release, imageDigest: "sha256:" + "a".repeat(64) };
    await expect(installer.start(signed)).rejects.toThrow("did not accept");
    const pipe = join(base, "request");
    execFileSync("mkfifo", [pipe]);
    await expect(installer.start(signed)).rejects.toThrow("did not accept");
    const reader = openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      await installer.start(signed);
      const buffer = Buffer.alloc(100);
      expect(buffer.toString("utf8", 0, readSync(reader, buffer))).toBe("1.1.0\n");
    } finally { closeSync(reader); }
    expect(installer.progress()).toMatchObject({ state: "installing", stage: "verifying", version: "1.1.0" });
    const startedAt = new Date().toISOString();
    report("installing", {
      stage: "downloading",
      percent: 60,
      detail: "3 of 5 layers",
      startedAt,
      log: ["\u001b[32m[12:00:01] Pulling image\u001b[0m", "[12:00:02] a1b2c3: Pull complete"],
    });
    expect(installer.progress()).toEqual({
      state: "downloading",
      stage: "downloading",
      version: "1.1.0",
      percent: 60,
      detail: "3 of 5 layers",
      startedAt,
      log: ["[12:00:01] Pulling image", "[12:00:02] a1b2c3: Pull complete"],
    });
    report("installing", { stage: "backing_up", percent: 80, detail: "Stopping Tantalar and backing up database", startedAt });
    expect(installer.progress()).toMatchObject({
      state: "installing",
      stage: "backing_up",
      version: "1.1.0",
      percent: 80,
      detail: "Stopping Tantalar and backing up database",
      startedAt,
    });
    report("installing");
    expect(installer.progress()?.version).toBe("1.1.0");
    await expect(installer.start(signed)).rejects.toThrow("already runs");
    report("failed", { log: ["[12:00:05] Update failed; check host service log"] });
    expect(installer.lastResult()).toMatchObject({
      installed: false,
      log: ["[12:00:05] Update failed; check host service log"],
    });
    report("installed");
    expect(installer.lastResult()?.installed).toBe(true);
    utimesSync(status, 1, 1);
    expect(await installer.blocked()).toContain("offline");
  });

  it.runIf(process.platform === "linux")("keeps state installing and monotonic percentages during docker/update.sh pull_image", () => {
    const bin = join(base, "docker-bin");
    const stateDir = join(base, "state");
    mkdirSync(bin, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
cat <<'OUT'
a1b2c3d4e5f6: Already exists
b2c3d4e5f6a1: Already exists
/secret/host/path: do not leak this line
c3d4e5f6a1b2: Pulling fs layer
d4e5f6a1b2c3: Pulling fs layer
c3d4e5f6a1b2: Verifying Checksum
c3d4e5f6a1b2: Download complete
c3d4e5f6a1b2: Extracting
c3d4e5f6a1b2: Pull complete
d4e5f6a1b2c3: Download complete
d4e5f6a1b2c3: Pull complete
Digest: sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
OUT
`, { mode: 0o755 });

    const script = `
set -euo pipefail
PATH="${bin}:$PATH"
state="${stateDir}"
version="1.1.0"
log="${base}/statuses.jsonl"
eval "$(sed -n '/^log_line()/,/^}/p; /^status()/,/^}/p; /^pull_image()/,/^}/p' docker/update.sh)"
orig_status=$(declare -f status)
eval "\${orig_status/status ()/real_status ()}"
status() { real_status "$@"; cat "$state/status.json" >> "$log"; }
: > "$state/log.txt"
pull_image "ghcr.io/tantalarapp/tantalar@sha256:aaaa" "2027-01-02T03:04:05.000Z" >/dev/null
`;
    execFileSync("bash", ["-c", script]);
    const entries = readFileSync(join(base, "statuses.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { state: string; stage: string; percent: number; detail: string; log?: string[] });
    expect(entries.length).toBeGreaterThan(3);
    for (const entry of entries) {
      expect(entry.state).toBe("installing");
      expect(entry.stage).toBe("downloading");
    }
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]!.percent).toBeGreaterThanOrEqual(entries[i - 1]!.percent);
    }
    const finalEntry = entries.at(-1)!;
    expect(finalEntry).toMatchObject({ state: "installing", stage: "downloading", percent: 100, detail: "4 of 4 layers" });
    expect(finalEntry.log?.length).toBeGreaterThan(4);
    expect(finalEntry.log?.some((line) => line.includes("c3d4e5f6a1b2: Pull complete"))).toBe(true);
    expect(finalEntry.log?.some((line) => line.includes("/secret/host/path"))).toBe(false);

    // A failing docker pull must stop pull_image with a non-zero exit under pipefail.
    writeFileSync(join(bin, "docker"), "#!/usr/bin/env bash\necho 'pull failed' >&2\nexit 1\n", { mode: 0o755 });
    expect(() => execFileSync("bash", ["-c", script], { stdio: "pipe" })).toThrow();
  });
});
