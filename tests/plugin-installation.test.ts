import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_CONFIG } from "@tantalar/config";
import { PluginDocumentStore } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { packPluginDirectory, signPluginPackage, DEFAULT_PLUGIN_PACKAGE_LIMITS } from "../apps/server/src/plugin-package.js";
import { INSTALLATION_KEY, INSTALLATION_OWNER, installedPluginEntry } from "../apps/server/src/plugin-installation.js";

const id = "org.example.plugin.upload";
const capability = "org.example.capability.upload";
const actor = { userId: "test-admin", username: "admin" };
const key = generateKeyPairSync("ed25519");
const trustedKeys = { test: { tier: "official" as const, publicKeyPem: key.publicKey.export({ type: "spki", format: "pem" }).toString() } };
let root: string;
let kernel: Kernel | undefined;
const temps: string[] = [];
async function start() {
  root ??= await mkdtemp(join(tmpdir(), "tantalar-install-"));
  if (!temps.includes(root)) temps.push(root);
  kernel = await boot({ env: {}, pluginRoot: resolve("."), pluginPackageOptions: { trustedKeys },
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } }, plugins: { set: Object.fromEntries(Object.keys(DEFAULT_CONFIG.plugins!.set as object).map(id => [id, { enabled: false }])), requiredCapabilities: [] } } });
  return kernel;
}
afterEach(async () => { await kernel?.shutdown(); kernel = undefined; await Promise.all(temps.splice(0).map(path => rm(path, { recursive: true, force: true }))); root = undefined as unknown as string; vi.unstubAllEnvs(); });
async function archive(version = "1.0.0", options: { id?: string; fail?: boolean; requires?: string[]; command?: string; stopDelay?: number; exitAfterMount?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tantalar-install-source-")); temps.push(dir);
  const manifest = { id: options.id ?? id, version, protocolVersion: 1, provides: options.requires?.length ? ["org.example.capability.consumer"] : [capability], requires: options.requires ?? [], subscriptions: [], entry: { command: options.command ?? "node plugin.cjs", args: ["--safe-plugin-arg"] } };
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "plugin.cjs"), options.fail ? "process.exit(1)" : `
    const manifest = ${JSON.stringify(manifest)};
    ${options.stopDelay ? `process.once('SIGTERM', () => setTimeout(() => process.exit(0), ${options.stopDelay}));` : ""}
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, op } = JSON.parse(line);
      ${options.exitAfterMount ? "if (op === 'mount') setTimeout(() => process.exit(1), 50);" : ""}
      const result = op === 'handshake' ? { protocolVersion: 1, manifest }
        : op === 'health' ? { status: 'healthy' }
        : op === 'call' ? { value: { version: manifest.version, env: process.env, argv: process.argv } } : { ok: true };
      process.stdout.write(JSON.stringify({ id, result }) + '\\n');
    });
  `);
  return packPluginDirectory(dir);
}
async function install(version = "1.0.0") {
  const k = kernel ?? await start();
  const preview = await k.pluginInstallations.preview(await archive(version), actor);
  return k.pluginInstallations.confirm(preview.token, true, actor);
}
async function call() { return kernel!.container.resolve(capability).invoke("inspect", {}) as Promise<{ version: string; env: Record<string, string>; argv: string[] }>; }

describe("local plugin installation", () => {
  it("installs, mounts from provenance, survives restart, and receives no host credential env", async () => {
    vi.stubEnv("TANTALAR_SECRET_TMDB_API_KEY", "never-forward");
    vi.stubEnv("TANTALAR_SECRET_DATABASE_POSTGRES_URL", "never-forward");
    const installed = await install();
    expect(installed.installPath).toContain(join(root, "installed-plugins", id, installed.digest));
    expect((await call()).version).toBe("1.0.0");
    expect((await call()).env).not.toHaveProperty("TANTALAR_SECRET_TMDB_API_KEY");
    expect((await call()).env).not.toHaveProperty("TANTALAR_SECRET_DATABASE_POSTGRES_URL");
    expect((await call()).argv.slice(-1)).toEqual(["--safe-plugin-arg"]);
    expect((await new PluginDocumentStore(kernel!.db).get(INSTALLATION_OWNER, INSTALLATION_KEY))?.doc).toMatchObject([{ version: "1.0.0", enabled: true, installedBy: actor }]);
    await kernel!.shutdown(); kernel = undefined;
    await start();
    expect(kernel!.supervisor.get(id)?.state).toBe("healthy");
    expect((await call()).version).toBe("1.0.0");
  });
  it("marks a changed installed tree failed at boot and audits the failure", async () => {
    const installed = await install();
    await kernel!.shutdown(); kernel = undefined;
    await writeFile(join(installed.installPath, "plugin.cjs"), "process.exit(1)");
    await start();
    expect(kernel!.supervisor.get(id)).toBeUndefined();
    expect(kernel!.pluginInstallations.get(id)?.failure).toMatch(/digest/);
    const row = await kernel!.db.selectFrom("audit_log").selectAll().where("action", "=", "plugin.boot-digest-failed").executeTakeFirstOrThrow();
    expect(row.targetId).toBe(id);
  });
  it("updates beside the old version, previews changes, and rolls back", async () => {
    const old = await install();
    const bytes = await signPluginPackage(await archive("2.0.0"), key.privateKey, "official", "test");
    const preview = await kernel!.pluginInstallations.preview(bytes, actor);
    expect(preview).toMatchObject({ current: { version: "1.0.0", tier: "unlisted" }, tier: "official", tierChanged: true });
    const next = await kernel!.pluginInstallations.confirm(preview.token, false, actor);
    expect(next.installPath).not.toBe(old.installPath);
    expect(next.previous?.digest).toBe(old.digest);
    expect((await call()).version).toBe("2.0.0");
    await kernel!.pluginInstallations.action(id, "rollback", false, actor);
    expect((await call()).version).toBe("1.0.0");
    await expect(readFile(join(next.installPath, "manifest.json"))).resolves.toBeTruthy();
  });
  it("keeps the original process and capability running after a failed update", async () => {
    const old = await install();
    const proc = kernel!.supervisor.testGetProc(id);
    const preview = await kernel!.pluginInstallations.preview(await archive("2.0.0", { fail: true }), actor);
    await expect(kernel!.pluginInstallations.confirm(preview.token, true, actor)).rejects.toThrow(/previous version remains active/);
    expect(kernel!.supervisor.testGetProc(id)).toBe(proc);
    expect(kernel!.pluginInstallations.get(id)?.digest).toBe(old.digest);
    expect((await call()).version).toBe("1.0.0");
    expect(await readdir(join(root, "installed-plugins", id))).toEqual([old.installPath.split("/").pop()]);
    expect(await kernel!.db.selectFrom("audit_log").selectAll().where("action", "=", "plugin.update-failed-rolled-back").execute()).toHaveLength(1);
  });
  it("restores the previous version if the candidate exits while the old process drains", async () => {
    await start();
    const first = await kernel!.pluginInstallations.preview(await archive("1.0.0", { stopDelay: 200 }), actor);
    const old = await kernel!.pluginInstallations.confirm(first.token, true, actor);
    const update = await kernel!.pluginInstallations.preview(await archive("2.0.0", { exitAfterMount: true }), actor);
    await expect(kernel!.pluginInstallations.confirm(update.token, true, actor)).rejects.toThrow(/previous version remains active/);
    expect(kernel!.pluginInstallations.get(id)?.digest).toBe(old.digest);
    expect((await call()).version).toBe("1.0.0");
  });
  it("persists disable and enable, then uninstalls both versions and desired state", async () => {
    await install(); await install("2.0.0");
    await kernel!.pluginInstallations.action(id, "disable", false, actor);
    expect(kernel!.supervisor.get(id)).toBeUndefined();
    await kernel!.shutdown(); kernel = undefined; await start();
    expect(kernel!.pluginInstallations.get(id)?.enabled).toBe(false);
    expect(kernel!.supervisor.get(id)).toBeUndefined();
    await kernel!.pluginInstallations.action(id, "enable", false, actor);
    expect((await call()).version).toBe("2.0.0");
    await kernel!.pluginInstallations.action(id, "uninstall", true, actor);
    expect(kernel!.pluginInstallations.get(id)).toBeUndefined();
    expect(kernel!.supervisor.get(id)).toBeUndefined();
    await expect(readdir(join(root, "installed-plugins", id))).rejects.toMatchObject({ code: "ENOENT" });
    await kernel!.shutdown(); kernel = undefined; await start();
    expect(kernel!.supervisor.get(id)).toBeUndefined();
    const rows = await kernel!.db.selectFrom("audit_log").selectAll().where("targetId", "=", id).execute();
    expect(rows.map(r => r.action)).toEqual(expect.arrayContaining(["plugin.upload-previewed", "plugin.installed", "plugin.updated", "plugin.disabled", "plugin.enabled", "plugin.uninstalled"]));
    for (const row of rows) {
      expect(JSON.parse(row.detail as string)).toMatchObject({ id, version: expect.any(String), tier: expect.any(String), digest: expect.any(String) });
      expect(String(row.detail)).not.toContain("process.stdout");
    }
  });
  it("requires impact confirmation for uninstall when a mounted consumer requires a provided capability", async () => {
    await install();
    const preview = await kernel!.pluginInstallations.preview(await archive("1.0.0", { id: "org.example.plugin.consumer", requires: [capability] }), actor);
    await kernel!.pluginInstallations.confirm(preview.token, true, actor);
    expect(kernel!.pluginInstallations.impact(id).requiredBy).toEqual(["org.example.plugin.consumer"]);
    await expect(kernel!.pluginInstallations.action(id, "uninstall", false, actor)).rejects.toThrow(/Confirmation required/);
    expect((await kernel!.container.resolveProvider(capability, id).invoke("inspect", {}) as { version: string }).version).toBe("1.0.0");
    await kernel!.pluginInstallations.action(id, "uninstall", true, actor);
    expect(kernel!.supervisor.get(id)).toBeUndefined();
  });
  it("requires Unlisted acknowledgement and consumes the token on failure and success", async () => {
    await start();
    const preview = await kernel!.pluginInstallations.preview(await archive(), actor);
    await expect(kernel!.pluginInstallations.confirm(preview.token, false, actor)).rejects.toThrow(/acknowledgement/);
    await expect(kernel!.pluginInstallations.confirm(preview.token, true, actor)).rejects.toThrow(/token/);
    const second = await kernel!.pluginInstallations.preview(await archive(), actor);
    await kernel!.pluginInstallations.confirm(second.token, true, actor);
    await expect(kernel!.pluginInstallations.confirm(second.token, true, actor)).rejects.toThrow(/token/);
    expect(await readdir(join(root, "plugin-uploads"))).toEqual([]);
  });
  it("binds tokens to the uploading admin", async () => {
    await start(); const preview = await kernel!.pluginInstallations.preview(await archive(), actor);
    await expect(kernel!.pluginInstallations.confirm(preview.token, true, { userId: "other", username: "other" })).rejects.toThrow(/token/);
    await kernel!.pluginInstallations.confirm(preview.token, true, actor);
  });
  it("expires tokens and removes their staged bytes", async () => {
    await start(); const preview = await kernel!.pluginInstallations.preview(await archive(), actor);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    try { await expect(kernel!.pluginInstallations.confirm(preview.token, true, actor)).rejects.toThrow(/expired/); }
    finally { now.mockRestore(); }
    expect(await readdir(join(root, "plugin-uploads"))).toEqual([]);
  });
  it("rejects changed staged bytes during confirm", async () => {
    await start(); const preview = await kernel!.pluginInstallations.preview(await archive(), actor);
    await writeFile(join(root, "plugin-uploads", preview.token + ".tpk"), await archive("2.0.0"));
    await expect(kernel!.pluginInstallations.confirm(preview.token, true, actor)).rejects.toThrow(/changed after preview/);
    expect(kernel!.supervisor.get(id)).toBeUndefined();
    expect(await readdir(join(root, "installed-plugins"))).toEqual([]);
  });
  it("rejects overlapping inspection or extraction with a clear busy response", async () => {
    await start(); const bytes = await archive();
    const first = kernel!.pluginInstallations.preview(bytes, actor);
    await expect(kernel!.pluginInstallations.preview(bytes, actor)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("busy") });
    const preview = await first;
    const confirm = kernel!.pluginInstallations.confirm(preview.token, true, actor);
    await expect(kernel!.pluginInstallations.preview(bytes, actor)).rejects.toThrow(/busy/);
    await confirm;
  });
  it("rejects shadowing a shipped plugin even with an Official signature", async () => {
    await start(); const bytes = await signPluginPackage(await archive("1.0.0", { id: "dev.tantalar.plugin.webhook" }), key.privateKey, "official", "test");
    await expect(kernel!.pluginInstallations.preview(bytes, actor)).rejects.toThrow(/already uses this id/);
  });
  it("rejects unsupported installed commands", async () => {
    await start(); await expect(kernel!.pluginInstallations.preview(await archive("1.0.0", { command: "python plugin.cjs" }), actor)).rejects.toThrow(/node <relative script>/);
  });
  it.each(["node /tmp/plugin.js", "node ../plugin.js", "node --eval", "node plugin.js extra", "node ./plugin.js"])("rejects unsafe installed entry %s", command => {
    expect(() => installedPluginEntry({ entry: { command } } as never, "/tmp/install/manifest.json")).toThrow();
  });
});

describe("plugin upload HTTP guards", () => {
  async function http() {
    const k = await start(); await k.auth.createUser("admin", "password-admin-1", "admin"); await k.auth.createUser("viewer", "password-viewer-1", "viewer");
    const address = await k.listen("127.0.0.1", 0);
    async function headers(username = "admin") {
      const res = await fetch(address + "/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: `password-${username}-1` }) });
      const body = await res.json() as { csrfToken: string };
      return { cookie: res.headers.getSetCookie().map(s => s.split(";")[0]).join("; "), "x-csrf-token": body.csrfToken };
    }
    return { address, headers };
  }
  it("guards upload and confirm for admin sessions and CSRF", async () => {
    const { address, headers } = await http(); const bytes = await archive();
    for (const path of ["/api/v1/plugins/uploads", "/api/v1/plugins/install"]) {
      const body = path.endsWith("uploads") ? bytes : JSON.stringify({ token: "0".repeat(64), acknowledgeUnlisted: true });
      const content = { "content-type": path.endsWith("uploads") ? "application/octet-stream" : "application/json" };
      expect((await fetch(address + path, { method: "POST", headers: content, body })).status).toBe(401);
      expect((await fetch(address + path, { method: "POST", headers: { ...content, ...await headers("viewer") }, body })).status).toBe(403);
      const admin = await headers(); delete (admin as Partial<typeof admin>)["x-csrf-token"];
      expect((await fetch(address + path, { method: "POST", headers: { ...content, ...admin }, body })).status).toBe(403);
    }
    // Raw package bytes are accepted only by the upload route.
    const admin = await headers();
    const elsewhere = await fetch(address + "/api/v1/plugins/install", { method: "POST", headers: { ...admin, "content-type": "application/octet-stream" }, body: bytes });
    expect(elsewhere.status).toBe(415);
  });
  it("applies the compressed upload limit and installs through both endpoints", async () => {
    const { address, headers } = await http(); const admin = await headers();
    const content = { ...admin, "content-type": "application/octet-stream" };
    const oversized = await fetch(address + "/api/v1/plugins/uploads", { method: "POST", headers: content, body: Buffer.alloc(DEFAULT_PLUGIN_PACKAGE_LIMITS.maxCompressedBytes + 1) });
    expect(oversized.status).toBe(413);
    const res = await fetch(address + "/api/v1/plugins/uploads", { method: "POST", headers: content, body: await archive() });
    expect(res.status).toBe(200); const preview = await res.json() as { token: string };
    const installed = await fetch(address + "/api/v1/plugins/install", { method: "POST", headers: { ...admin, "content-type": "application/json" }, body: JSON.stringify({ token: preview.token, acknowledgeUnlisted: true }) });
    expect(installed.status).toBe(200);
    const list = await (await fetch(address + "/api/v1/plugins", { headers: admin })).json() as { plugins: unknown[] };
    expect(list.plugins).toEqual(expect.arrayContaining([expect.objectContaining({ manifest: expect.objectContaining({ id }), installed: expect.objectContaining({ tier: "unlisted" }), builtIn: false })]));
    const detail = await fetch(address + `/api/v1/plugins/${id}/detail`, { headers: admin }); expect(detail.status).toBe(200);
    const disabled = await fetch(address + `/api/v1/plugins/${id}/actions`, { method: "POST", headers: { ...admin, "content-type": "application/json" }, body: JSON.stringify({ action: "disable" }) }); expect(disabled.status).toBe(200);
    const removed = await fetch(address + `/api/v1/plugins/${id}/actions`, { method: "POST", headers: { ...admin, "content-type": "application/json" }, body: JSON.stringify({ action: "uninstall", confirmed: true }) }); expect(removed.status).toBe(200);
  });
});
