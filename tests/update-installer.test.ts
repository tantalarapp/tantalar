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
import { createUpdateInstaller, type UpdateInstaller } from "../apps/server/src/update-installer.js";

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
  it.each(["docker", "source", "", "toString"])("has no installer for %j", (kind) => {
    expect(createUpdateInstaller({ sqlitePath: "/data/tantalar.db", env: { TANTALAR_INSTALL: kind, TANTALAR_HOME: home } })).toBeNull();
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
    expect(installer.progress()).toEqual({ state: "installing", version: "1.1.0" });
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
    expect(installer.progress()).toEqual({ state: "downloading", version: "1.1.0", percent: 0 });
    report({ state: "downloading", percent: 40 });
    expect(installer.progress()).toEqual({ state: "downloading", version: "1.1.0", percent: 40 });
    report({ state: "installing" });
    expect(installer.progress()).toEqual({ state: "installing", version: "1.1.0" });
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
    const report = (state: string) => writeFileSync(status, JSON.stringify({ state, version: release.version, at: new Date().toISOString() }));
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
    report("installing");
    expect(installer.progress()?.version).toBe("1.1.0");
    await expect(installer.start(signed)).rejects.toThrow("already runs");
    report("failed");
    expect(installer.lastResult()?.installed).toBe(false);
    report("installed");
    expect(installer.lastResult()?.installed).toBe(true);
    utimesSync(status, 1, 1);
    expect(await installer.blocked()).toContain("offline");
  });
});
