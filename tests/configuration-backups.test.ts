import { afterEach, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginDocumentStore } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { Backups } from "../apps/server/src/backups.js";
import { DeviceTokenService } from "../apps/server/src/jellyfin/device-tokens.js";
import { SecretStore } from "../apps/server/src/secret-store.js";

const kernels: Kernel[] = [], dirs: string[] = [];
afterEach(async () => { for (const kernel of kernels.splice(0)) await kernel.shutdown(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "tantalar-config-test-")); dirs.push(dir);
  const options = { skipConfigPlugins: true, env: {}, cliOverrides: { server: { port: 0 }, database: { sqlite: { path: join(dir, "test.db") } }, plugins: { requiredCapabilities: [] } } };
  const kernel = await boot(options); kernels.push(kernel);
  await kernel.auth.createInitialAdmin("saved-admin", "saved-password-1");
  const backups = new Backups(kernel.db, dir, join(dir, "test.db"), kernel.config.config, kernel.scheduler);
  const secrets = new SecretStore(join(dir, ".secrets.json"));
  return { dir, options, kernel, backups, secrets };
}

describe("complete configuration files", () => {
  it("restores database, settings and credentials before boot, preserving the host database location", async () => {
    const f = await fixture();
    const store = new PluginDocumentStore(f.kernel.db);
    await store.put("test-plugin", "settings", { library: "/media", enabled: true });
    await f.secrets.set("test-plugin", "api-key", "saved-secret");
    const vpnOwner = "dev.tantalar.plugin.vpn-manager";
    const vpnState = { version: 1, bindings: { "dev.tantalar.plugin.torrent-native": "saved-vpn" }, profiles: [] };
    await store.put(vpnOwner, "download-vpn-v1", vpnState);
    await f.secrets.set(vpnOwner, "saved-vpn", "[Interface]\nPrivateKey = saved-provider-key\n");
    const file = await f.backups.snapshot();
    file.config.logging = { level: "debug" };
    file.config.database = { dialect: "sqlite", sqlite: { path: "/must-not-be-used.db" } };
    await store.put("test-plugin", "settings", { enabled: false });
    await f.secrets.set("test-plugin", "api-key", "changed-secret");
    await f.backups.stage(file);
    expect((await store.get("test-plugin", "settings"))?.doc).toEqual({ enabled: false });
    expect((await f.backups.settings()).pendingImport).toBe(true);
    await f.kernel.shutdown(); kernels.splice(kernels.indexOf(f.kernel), 1);
    const restored = await boot(f.options); kernels.push(restored);
    expect((await new PluginDocumentStore(restored.db).get("test-plugin", "settings"))?.doc).toEqual({ library: "/media", enabled: true });
    expect(await f.secrets.get("test-plugin", "api-key")).toBe("saved-secret");
    expect(await f.secrets.get(vpnOwner, "saved-vpn")).toBe("[Interface]\nPrivateKey = saved-provider-key\n");
    expect((await new PluginDocumentStore(restored.db).get(vpnOwner, "download-vpn-v1"))?.doc).toEqual(vpnState);
    expect(restored.config.config.logging).toEqual({ level: "debug" });
    expect(restored.config.config.database).toMatchObject({ sqlite: { path: join(f.dir, "test.db") } });
    expect((await stat(join(f.dir, "configuration.pre-restore.db"))).size).toBeGreaterThan(0);
    expect((await stat(join(f.dir, "configuration.runtime.json"))).mode & 0o777).toBe(0o600);
    expect(await restored.db.selectFrom("sessions").selectAll().execute()).toEqual([]);
    expect((await new Backups(restored.db, f.dir, join(f.dir, "test.db"), restored.config.config, restored.scheduler).settings()).pendingImport).toBe(false);
  });

  it("signs out every Jellyfin device, also one that was signed out after the backup", async () => {
    const f = await fixture();
    const devices = new DeviceTokenService(f.kernel.db, f.kernel.auth);
    const signIn = async (deviceId: string) => (await devices.authenticateByName({ username: "saved-admin", password: "saved-password-1",
      client: "Findroid", deviceName: deviceId, deviceId, clientVersion: "1" }))!;
    const lost = await signIn("lost-phone");
    const kept = await signIn("tablet");
    const file = await f.backups.snapshot();
    await devices.revokeById(lost.record.id);
    await f.backups.stage(file);
    await f.kernel.shutdown(); kernels.splice(kernels.indexOf(f.kernel), 1);
    const restored = await boot(f.options); kernels.push(restored);
    const after = new DeviceTokenService(restored.db, restored.auth);
    expect(await after.authenticateToken(lost.token)).toBeNull();
    expect(await after.authenticateToken(kept.token)).toBeNull();
  });

  it("runs the daily job, preserves overrides and prunes only completed automatic backups", async () => {
    const { kernel, backups, dir } = await fixture();
    expect(await backups.settings()).toMatchObject({ enabled: true, schedule: "daily 02:00", retention: 7 });
    await backups.update({ directory: join(dir, "custom"), retention: 1, enabled: true, schedule: "daily 05:45" });
    await backups.register();
    expect(await backups.settings()).toMatchObject({ schedule: "daily 05:45" });
    const manual = await backups.save();
    await writeFile(join(dir, "custom", "unrelated.json"), "keep");
    await kernel.scheduler.runNow("core::backup");
    await kernel.scheduler.runNow("core::backup");
    const files = await readdir(join(dir, "custom"));
    expect(files.filter(name => name.startsWith("tantalar-auto-"))).toHaveLength(1);
    expect(files).toContain("unrelated.json");
    expect((await stat(manual.path)).mode & 0o777).toBe(0o600);
    expect((await backups.settings()).latestRun?.state).toBe("succeeded");
    await backups.update({ directory: join(dir, "custom"), retention: 0, enabled: false, schedule: "every 48h" });
    await backups.register();
    expect(await backups.settings()).toMatchObject({ enabled: false, nextRunAt: null, retention: 0 });
    await expect(backups.update({ directory: dir, retention: -1, enabled: true, schedule: "invalid" })).rejects.toThrow("Invalid backup settings");
  });

  it("goes on with other work while it writes a backup of a large library", async () => {
    const { kernel, backups } = await fixture();
    const store = new PluginDocumentStore(kernel.db);
    for (let i = 0; i < 24; i++) await store.put("test-plugin", `title-${i}`, { text: randomBytes(384 * 1024).toString("hex") });
    const before = performance.eventLoopUtilization();
    const saved = await backups.save();
    const during = performance.eventLoopUtilization(before);
    // On the main thread, the copy, the check and the base64 text keep the event loop busy for almost the complete time.
    expect(during.active).toBeLessThan(during.idle);
    const text = await readFile(saved.path, "utf8");
    expect(saved.bytes).toBe(Buffer.byteLength(text));
    const file = JSON.parse(text);
    expect(Object.keys(file)).toEqual(["format", "version", "createdAt", "config", "environment", "database", "secrets", "flows"]);
    expect(JSON.stringify(file)).toBe(text);
    const database = Buffer.from(file.database.data, "base64");
    expect(database.length).toBeGreaterThan(16 * 1024 * 1024);
    expect(createHash("sha256").update(database).digest("hex")).toBe(file.database.sha256);
    expect(database.toString("base64")).toBe(file.database.data);
  });

  it("leaves no unfinished file: not after an export, an error or a stop in the middle", async () => {
    const { dir, backups, kernel } = await fixture();
    const unfinished = async () => (await Promise.all([dir, join(dir, "backups")].map(path => readdir(path).catch(() => [] as string[])))).flat().filter(name => name.includes(".tmp"));
    const { bytes, stream } = await backups.export();
    expect(await unfinished()).toEqual([]);
    let received = 0;
    for await (const part of stream) received += part.length;
    expect(received).toBe(bytes);

    // A stop of the server in the middle leaves these files. The next backup removes them, and no other file.
    const id = randomUUID(), backup = `tantalar-auto-2026-12-25T02-00-00-000Z-${id}.json`;
    await backups.save();
    for (const name of [`configuration-${id}.tmp`, `configuration-${id}.tmp-journal`, `configuration-${id}.export.tmp.${id}.tmp`, `import-${id}.tmp`, `backups/${backup}.${id}.tmp`, "backups/mine.tmp", `backups/${backup}`]) await writeFile(join(dir, name), "x");
    // In the backup directory, a young file can belong to another server that makes its backup now.
    await backups.save();
    expect((await unfinished()).sort()).toEqual(["mine.tmp", `${backup}.${id}.tmp`]);
    await utimes(join(dir, `backups/${backup}.${id}.tmp`), 0, 0);
    await writeFile(join(dir, `configuration-${id}.tmp`), "x");
    // The start of the server removes them too: the next backup can be a day away.
    await backups.register();
    expect(await unfinished()).toEqual(["mine.tmp"]);
    expect(await readdir(join(dir, "backups"))).toContain(backup);
    await rm(join(dir, "backups", "mine.tmp"));

    const saved = (await readdir(join(dir, "backups"))).length;
    await kernel.db.insertInto("automation_flows").values({ id: "broken", name: "Broken", description: "", enabled: 1, trigger_type: "trigger.schedule", trigger_key: "daily 02:00", definition_json: "{" , created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T00:00:00.000Z" } as never).execute();
    await expect(backups.save()).rejects.toMatchObject({ message: "Configuration contains an unreadable flow definition.", statusCode: 400 });
    expect(await unfinished()).toEqual([]);
    expect(await readdir(join(dir, "backups"))).toHaveLength(saved);
  });

  it("rejects malformed, corrupt and unsafe files, and allows cancelling a staged import", async () => {
    const { backups, dir } = await fixture();
    const file = await backups.snapshot();
    await expect(backups.stage({})).rejects.toThrow("Invalid configuration");
    await expect(backups.stage({ ...file, version: 2 })).rejects.toThrow("Unsupported");
    await expect(backups.stage({ ...file, database: { ...file.database, sha256: "wrong" } })).rejects.toThrow("checksum");
    await expect(backups.stage(JSON.parse(JSON.stringify(file).replace('"config":{', '"config":{"__proto__":{},')))).rejects.toThrow("Unsafe");
    const saved = await backups.save();
    const outside = join(dir, "outside.json");
    await writeFile(outside, await readFile(saved.path));
    await symlink(outside, join(dir, "backups", "escape.json"));
    await expect(backups.stagePath(join(dir, "backups", "escape.json"))).rejects.toThrow("inside the managed");
    await backups.stage(file);
    await expect(backups.stage(file)).rejects.toThrow("already pending");
    await backups.cancel();
    expect((await backups.settings()).pendingImport).toBe(false);
  });

  it("restores the safety file that an import made, and no other file beside the database", async () => {
    const { backups, dir, kernel } = await fixture();
    const store = new PluginDocumentStore(kernel.db);
    const older = await backups.snapshot();
    await store.put("test-plugin", "settings", { madeBefore: "the import" });
    await backups.stage(older);
    await backups.cancel();
    const safety = join(dir, (await readdir(dir)).find(name => name.startsWith("configuration-safety-"))!);
    const copy = join(dir, "copy.json");
    await writeFile(copy, await readFile(safety));
    await backups.save();
    await expect(backups.stagePath(copy)).rejects.toThrow("inside the managed");
    await expect(backups.stagePath(safety)).resolves.toMatchObject({ note: expect.stringContaining("Import validated") });
    const pending = JSON.parse(await readFile(join(dir, "configuration.pending.json"), "utf8"));
    expect(pending.database.sha256).toBe(JSON.parse(await readFile(safety, "utf8")).database.sha256);
  });

  it("captures custom named credential references without copying unrelated environment values", async () => {
    const { backups, kernel } = await fixture();
    process.env["CUSTOM_NNTP_PASSWORD"] = "test-provider-password";
    try {
      await new PluginDocumentStore(kernel.db).put("test-plugin", "settings", { passwordEnv: "CUSTOM_NNTP_PASSWORD" });
      const file = await backups.snapshot();
      const alias = Object.keys(file.environment).find(key => key.startsWith("TANTALAR_SECRET_IMPORTED_"));
      expect(alias).toBeTruthy();
      expect(file.environment[alias!]).toBe("test-provider-password");
      expect(file.environment["CUSTOM_NNTP_PASSWORD"]).toBeUndefined();
      expect(file.environment["PATH"]).toBeUndefined();
      await backups.stage(file);
    } finally { delete process.env["CUSTOM_NNTP_PASSWORD"]; }
  });

  it("requires an administrator and CSRF for import, and prevents cached credential exports", async () => {
    const { kernel, backups } = await fixture();
    const address = await kernel.listen("127.0.0.1", 0);
    expect((await fetch(`${address}/api/v1/system/configuration`)).status).toBe(401);
    const login = await fetch(`${address}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "saved-admin", password: "saved-password-1" }) });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const { csrfToken } = await login.json() as { csrfToken: string };
    const exported = await fetch(`${address}/api/v1/system/configuration`, { headers: { cookie } });
    expect(exported.headers.get("cache-control")).toBe("no-store");
    const file = await exported.json();
    const input = { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(file) };
    expect((await fetch(`${address}/api/v1/system/configuration/import`, input)).status).toBe(403);
    const result = await fetch(`${address}/api/v1/system/configuration/import`, { ...input, headers: { ...input.headers, "x-csrf-token": csrfToken } });
    expect(result.status).toBe(200);
    expect((await backups.settings()).pendingImport).toBe(true);
  });
});
