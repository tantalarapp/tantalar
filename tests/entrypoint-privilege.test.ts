/**
 * Docker entrypoint identity and Usenet tool installation (Unraid readiness).
 *
 * Executes the real entrypoint with sh. `node apps/server/dist/main.js` is
 * replaced by a PATH stub that records the identity it runs with; every other
 * node invocation reaches the real runtime.
 *
 * Always runs:
 *   - invalid PUID / PGID / UMASK input fails closed before any change;
 *   - a tool download with the wrong SHA-256 stops startup with exit 1;
 *   - a tool download that fails warns and the server still starts.
 * Root only (run in a disposable container, see docs/guides/unraid.md):
 *   - PUID/PGID/UMASK drop: ids, cleared groups, no_new_privs, umask;
 *   - /data and /config ownership, with media reached through a link untouched;
 *   - backup output owned by PUID:PGID;
 *   - VPN mode: PUID owns /run/netns and /etc/netns and keeps only granted VPN capabilities;
 *   - single-share hardlink import from /media/downloads to /media/library by
 *     the real library module running as PUID:PGID.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Kysely } from "kysely";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";

const ENTRYPOINT = resolve("docker/entrypoint.sh");
const isRoot = process.getuid?.() === 0;
const PUID = 99;
const PGID = 100;
let dir: string;
let bin: string;
let archive: Server;
let mirror: string;

beforeAll(async () => {
  // PUID must traverse the temp-leak guard's private run directory (root runs only).
  if (isRoot) chmodSync(tmpdir(), 0o711);
  dir = mkdtempSync(join(tmpdir(), "tantalar-privilege-"));
  chmodSync(dir, 0o755);
  bin = join(dir, "bin");
  mkdirSync(bin);
  // Stub only the server start; record identity, groups, umask and no_new_privs.
  writeFileSync(join(bin, "node"), `#!/bin/sh
if [ "\${1:-}" = "apps/server/dist/main.js" ]; then
  { echo "uid=$(id -u) gid=$(id -g) umask=$(umask)"; grep -E '^(Groups|NoNewPrivs|CapBnd|CapAmb):' /proc/self/status; } > "$TANTALAR_STUB_RECORD"
  exit 0
fi
exec "${process.execPath}" "$@"
`);
  chmodSync(join(bin, "node"), 0o755);
  // VPN packages count as present so no test reaches apt-get.
  for (const tool of ["wg", "ip", "nft"]) {
    writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, tool), 0o755);
  }
  archive = createServer((_request, response) => response.end("not the official archive"));
  await new Promise<void>((done) => archive.listen(0, "127.0.0.1", done));
  mirror = `http://127.0.0.1:${(archive.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((done) => archive.close(done));
  cleanupTempDirectories();
});

async function entrypoint(name: string, env: Record<string, string>, args = ["server"]) {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o755);
  // Inside the data directory, which PUID owns once the entrypoint has run.
  const record = join(root, "data", ".server-start-record");
  // Async spawn: the archive fixture server shares this event loop.
  const child = spawn("sh", [ENTRYPOINT, ...args], {
    env: {
      PATH: `${bin}:${process.env["PATH"]}`,
      TANTALAR_CONFIG_FILE: join(root, "config", "tantalar.yaml"),
      TANTALAR_DATA_DIR: join(root, "data"),
      TANTALAR_INSTALL_USENET_TOOLS: "0",
      TANTALAR_LEGACY_DATA_DIRS: join(root, "legacy"),
      TANTALAR_STUB_RECORD: record,
      ...env,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const status = await new Promise<number | null>((done) => child.on("close", done));
  return { status, stdout, stderr, root, started: existsSync(record), record: () => readFileSync(record, "utf8") };
}

describe("entrypoint identity validation fails closed", () => {
  it.each([
    [{ PUID: "abc", PGID: "100" }, "PUID must be a numeric ID"],
    [{ PUID: "-1", PGID: "100" }, "PUID must be a numeric ID"],
    [{ PUID: "99", PGID: "1e3" }, "PGID must be a numeric ID"],
    [{ PUID: "99999999999", PGID: "100" }, "PUID is out of range"],
    [{ PUID: "99" }, "PGID is required when PUID is set"],
    [{ PGID: "100" }, "PGID is set without PUID"],
    [{ UMASK: "0228" }, "UMASK must be 3 or 4 octal digits"],
    [{ UMASK: "u=rwx" }, "UMASK must be 3 or 4 octal digits"],
  ])("rejects %j", async (env, message) => {
    const run = await entrypoint(`invalid-${Object.values(env).join("-")}`, env);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(message);
    expect(run.started).toBe(false);
    expect(existsSync(join(run.root, "config", "tantalar.yaml"))).toBe(false);
  });

  it.skipIf(isRoot)("refuses PUID when the container does not start as root", async () => {
    const run = await entrypoint("not-root", { PUID: "99", PGID: "100" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("need the container to start as root");
    expect(run.started).toBe(false);
  });
});

describe("7-Zip and PAR2", () => {
  it("stops startup when a download fails its pinned SHA-256", async () => {
    const run = await entrypoint("checksum", { TANTALAR_INSTALL_USENET_TOOLS: "", TANTALAR_TOOLS_MIRROR: mirror });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("does not match its pinned SHA-256");
    expect(run.started).toBe(false);
    expect(readdirSync(join(run.root, "data", "tools"))).toEqual([]);
  });

  it("warns and still starts the server when the download fails", async () => {
    const run = await entrypoint("offline", { TANTALAR_INSTALL_USENET_TOOLS: "", TANTALAR_TOOLS_MIRROR: "http://127.0.0.1:9" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain("WARNING: 7-Zip could not be installed");
    expect(run.stderr).toContain("WARNING: PAR2 could not be installed");
    expect(run.started).toBe(true);
  });

  it("does not download when TANTALAR_INSTALL_USENET_TOOLS=0", async () => {
    const run = await entrypoint("no-tools", { TANTALAR_TOOLS_MIRROR: mirror });
    expect(run.status, run.stderr).toBe(0);
    expect(run.started).toBe(true);
    expect(existsSync(join(run.root, "data", "tools"))).toBe(false);
  });
});

describe("Jellyfin listener starter config", () => {
  it("writes jellyfin.enabled and the port when TANTALAR_JELLYFIN=1", async () => {
    const run = await entrypoint("jellyfin-on", { TANTALAR_JELLYFIN: "1", TANTALAR_JELLYFIN_PORT: "18096" });
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(join(run.root, "config", "tantalar.yaml"), "utf8")).toContain("jellyfin:\n  enabled: true\n  port: 18096\n");
  });

  it("leaves the listener out by default and rejects an invalid port", async () => {
    const off = await entrypoint("jellyfin-off", {});
    expect(off.status, off.stderr).toBe(0);
    expect(readFileSync(join(off.root, "config", "tantalar.yaml"), "utf8")).not.toContain("jellyfin:");
    const bad = await entrypoint("jellyfin-bad", { TANTALAR_JELLYFIN: "1", TANTALAR_JELLYFIN_PORT: "80a" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("TANTALAR_JELLYFIN_PORT must be a port number");
    expect(bad.started).toBe(false);
  });

  it("writes emby.enabled and the port when TANTALAR_EMBY=1, next to Jellyfin", async () => {
    const both = await entrypoint("emby-on", { TANTALAR_JELLYFIN: "1", TANTALAR_EMBY: "1", TANTALAR_EMBY_PORT: "18097" });
    expect(both.status, both.stderr).toBe(0);
    expect(readFileSync(join(both.root, "config", "tantalar.yaml"), "utf8"))
      .toContain("jellyfin:\n  enabled: true\n  port: 8096\nemby:\n  enabled: true\n  port: 18097\n");
    const off = await entrypoint("emby-off", {});
    expect(readFileSync(join(off.root, "config", "tantalar.yaml"), "utf8")).not.toContain("emby:");
    const bad = await entrypoint("emby-bad", { TANTALAR_EMBY: "1", TANTALAR_EMBY_PORT: "70000" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("TANTALAR_EMBY_PORT is out of range");
    expect(bad.started).toBe(false);
  });
});

describe("nested mount pruning", () => {
  // The real function from the entrypoint, run against a fixture mountinfo.
  const source = readFileSync(ENTRYPOINT, "utf8");
  const fn = /^mount_prune_patterns\(\) \{[\s\S]*?^\}$/m.exec(source)![0];

  it("decodes mountinfo octal escapes and prunes mounts with spaces and brackets", () => {
    const root = join(dir, "prune", "data");
    for (const sub of ["my media/inner", "tv[4k]/inner", "tv4/inner", "tvk/inner", "own/inner"]) mkdirSync(join(root, sub), { recursive: true });
    for (const sub of ["my media", "tv[4k]", "tv4", "tvk", "own"]) writeFileSync(join(root, sub, "inner", "file"), "");
    const mountinfo = join(dir, "prune", "mountinfo");
    const encode = (path: string) => path.replace(/\\/g, "\\134").replace(/ /g, "\\040").replace(/\t/g, "\\011");
    writeFileSync(mountinfo, [
      `36 35 98:0 / ${encode(root)} rw,noatime master:1 - ext3 /dev/root rw`,
      `37 36 98:1 / ${encode(join(root, "my media"))} rw - ext4 /dev/sdb rw`,
      `38 36 98:2 / ${encode(join(root, "tv[4k]"))} rw - ext4 /dev/sdc rw`,
      `39 35 98:3 / ${encode(join(dir, "prune", "elsewhere"))} rw - ext4 /dev/sdd rw`,
    ].join("\n") + "\n");
    const script = `${fn}
root="$1"
info="$2"
out="$3"
set --
saved_ifs="$IFS"
IFS='
'
set -f
for pattern in $(mount_prune_patterns "$root" "$info"); do
  set -- "$@" -path "$pattern" -prune -o
done
set +f
IFS="$saved_ifs"
mount_prune_patterns "$root" "$info" > "$out"
find "$root" "$@" -type f -print`;
    const patterns = join(dir, "prune", "patterns");
    const found = execFileSync("sh", ["-c", script, "sh", root, mountinfo, patterns], { encoding: "utf8" }).trim().split("\n").sort();
    expect(readFileSync(patterns, "utf8")).toBe(`${join(root, "my media")}\n${join(root, "tv\\[4k\\]")}\n`);
    // Only the mount contents are pruned; "tv4" and "tvk" (which the bare glob tv[4k] would match) are kept.
    expect(found).toEqual(["own", "tv4", "tvk"].map((sub) => join(root, sub, "inner", "file")));
  });

  it("prints nothing when mountinfo is unreadable", () => {
    expect(execFileSync("sh", ["-c", `${fn}\nmount_prune_patterns /data /nonexistent/mountinfo`], { encoding: "utf8" })).toBe("");
  });
});

describe.skipIf(!isRoot)("PUID/PGID privilege drop (root only)", () => {
  const owner = (path: string) => { const s = statSync(path); return `${s.uid}:${s.gid}`; };

  it("runs the server as PUID:PGID with cleared groups, no_new_privs and UMASK", async () => {
    const pre = join(dir, "drop", "data");
    mkdirSync(join(pre, "nested"), { recursive: true });
    writeFileSync(join(pre, "nested", "root-owned.db"), "");
    const media = join(dir, "drop-media");
    mkdirSync(media);
    symlinkSync(media, join(pre, "media-link"));
    const run = await entrypoint("drop", { PUID: String(PUID), PGID: String(PGID), UMASK: "002" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.record()).toContain(`uid=${PUID} gid=${PGID} umask=0002`);
    expect(run.record()).toMatch(/Groups:\s*\n/);
    expect(run.record()).toMatch(/NoNewPrivs:\s*1/);
    for (const path of ["data", "data/nested", "data/nested/root-owned.db", "config", "config/tantalar.yaml"]) {
      expect(owner(join(run.root, path)), path).toBe(`${PUID}:${PGID}`);
    }
    expect(statSync(join(run.root, "config", "tantalar.yaml")).mode & 0o777).toBe(0o664);
    expect(owner(media)).toBe("0:0");
  });

  it("gives PUID the VPN namespace directories and only granted VPN capabilities", async () => {
    const run = await entrypoint("vpn", { PUID: String(PUID), PGID: String(PGID), TANTALAR_INSTALL_VPN_TOOLS: "1" });
    expect(run.status, run.stderr).toBe(0);
    expect(owner("/run/netns")).toBe(`${PUID}:${PGID}`);
    expect(owner("/etc/netns")).toBe(`${PUID}:${PGID}`);
    const bounding = BigInt(`0x${/CapBnd:\s*([0-9a-f]+)/.exec(run.record())![1]}`);
    const ambient = BigInt(`0x${/CapAmb:\s*([0-9a-f]+)/.exec(run.record())![1]}`);
    const vpnCaps = (1n << 8n) | (1n << 12n) | (1n << 21n); // SETPCAP, NET_ADMIN, SYS_ADMIN
    expect(ambient).toBe(bounding & vpnCaps);
  });

  it("refuses to change ownership of /media", async () => {
    const run = await entrypoint("media", { PUID: String(PUID), PGID: String(PGID), TANTALAR_DATA_DIR: "/media" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("refusing to change ownership of /media");
    expect(run.started).toBe(false);
  });

  it("writes backups as PUID:PGID", async () => {
    const data = join(dir, "backup", "data");
    mkdirSync(data, { recursive: true });
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(data, "tantalar.db") });
    try { await migrate(db); } finally { await db.destroy(); }
    const out = join(data, "backups", "proof.db");
    const run = await entrypoint("backup", { PUID: String(PUID), PGID: String(PGID) }, ["backup", out]);
    expect(run.status, run.stderr).toBe(0);
    expect(owner(join(data, "backups"))).toBe(`${PUID}:${PGID}`);
    expect(owner(out)).toBe(`${PUID}:${PGID}`);
    expect(owner(join(data, "tantalar.db"))).toBe(`${PUID}:${PGID}`);
  });

  it("hardlinks a single-share import from /media/downloads to /media/library as PUID:PGID", async () => {
    // Operator share layout (docs/guides/unraid.md); the share already belongs to PUID:PGID.
    const media = join(dir, "share");
    const downloads = join(media, "downloads", "usenet", "Proof.Movie.2026");
    const library = join(media, "library", "movies");
    mkdirSync(downloads, { recursive: true });
    mkdirSync(library, { recursive: true });
    writeFileSync(join(downloads, "proof.mkv"), "single share hardlink bytes\n");
    for (const path of [media, join(media, "downloads"), join(media, "downloads", "usenet"), downloads, join(downloads, "proof.mkv"), join(media, "library"), library]) chownSync(path, PUID, PGID);

    const db: Kysely<Db> = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "import.db") });
    await migrate(db);
    const container = new ServiceContainer();
    for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"]) {
      container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
    }
    const config = { importRoots: [library], sourceRoots: [join(media, "downloads", "usenet")] };
    const supervisor = new Supervisor({
      bus: new EventBus(db),
      container,
      scheduler: new Scheduler(db, 100_000),
      restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
      documents: new PluginDocumentStore(db),
      // The same drop the entrypoint applies to the server, which its modules inherit.
      resolveEntry: () => ({
        command: "setpriv",
        args: [`--reuid=${PUID}`, `--regid=${PGID}`, "--clear-groups", "--no-new-privs", process.execPath, resolve("plugins/library/dist/plugin.js")],
        env: { TANTALAR_PLUGIN_CONFIG: JSON.stringify(config) },
      }),
    });
    try {
      const runtime = await supervisor.mount({
        id: "dev.tantalar.plugin.library",
        version: "0.1.0",
        protocolVersion: 1,
        provides: ["dev.tantalar.capability.importer"],
        requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
        subscriptions: [],
        entry: { command: "node" },
      } as never, config);
      expect(runtime.state).toBe("healthy");
      const out = await container.resolve("dev.tantalar.capability.importer").invoke("import", {
        itemKey: "movie-unraid-proof",
        sourcePath: join(downloads, "proof.mkv"),
        destinationRoot: library,
        quality: "1080p",
        title: "Proof Movie",
        year: 2026,
        kind: "movie",
      }) as { destinationPath: string; method: string };
      expect(out.method).toBe("hardlink");
      expect(statSync(out.destinationPath).ino).toBe(statSync(join(downloads, "proof.mkv")).ino);
      expect(owner(out.destinationPath)).toBe(`${PUID}:${PGID}`);
      expect(owner(media)).toBe(`${PUID}:${PGID}`);
    } finally {
      await supervisor.stopAll();
      await db.destroy();
    }
  });
});
