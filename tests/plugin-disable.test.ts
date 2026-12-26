/** A built-in module that an administrator disables stays off until an administrator enables it again. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_CONFIG } from "@tantalar/config";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { LibraryRepository } from "@tantalar/db";
import { Backups } from "../apps/server/src/backups.js";
import { packPluginDirectory } from "../apps/server/src/plugin-package.js";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";

const INDEXER = "dev.tantalar.plugin.fixture-indexer";
const USENET = "dev.tantalar.plugin.usenet-native";
const SERVING = "dev.tantalar.plugin.serving";
const VPN = "dev.tantalar.plugin.vpn-manager";
const actor = { userId: "test-admin", username: "admin" };

let root: string;
let kernel: Kernel | undefined;
let base: string;
let headers: Record<string, string>;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tantalar-disable-")); });
afterEach(async () => { await kernel?.shutdown(); kernel = undefined; cleanupTempDirectories(); });

/** Boots on the same database each time, with only the named modules on in the configuration. */
async function start(...modules: string[]) {
  await kernel?.shutdown();
  kernel = await boot({
    env: {}, pluginRoot: resolve("."),
    cliOverrides: {
      server: { port: 0 },
      database: { dialect: "sqlite", sqlite: { path: join(root, "t.db") } },
      plugins: { set: Object.fromEntries([...Object.keys(DEFAULT_CONFIG.plugins!.set as object), "dev.tantalar.plugin.mcp"].map(id => [id, { enabled: modules.includes(id) }])), requiredCapabilities: [] },
    },
  });
  base = await kernel.listen("127.0.0.1", 0);
  const user = await kernel.db.selectFrom("users").select("id").executeTakeFirst();
  const session = await kernel.auth.createSession(user?.id ?? await kernel.auth.createUser("admin", "test-admin-password", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken, "content-type": "application/json" };
  return kernel;
}
const act = (id: string, action: string) => fetch(`${base}/api/v1/plugins/${id}/actions`, { method: "POST", headers, body: JSON.stringify({ action }) });
const state = (id: string) => kernel!.supervisor.get(id)?.state ?? "off";
async function listed(id: string) {
  const { plugins } = await (await fetch(`${base}/api/v1/plugins`, { headers })).json() as { plugins: Array<{ manifest: { id: string }; state: string; builtIn: boolean }> };
  return plugins.find(plugin => plugin.manifest.id === id);
}

describe("disabled built-in module", () => {
  it("stays off when another plugin is installed", async () => {
    await start(INDEXER);
    expect((await act(INDEXER, "disable")).status).toBe(200);
    expect(state(INDEXER)).toBe("off");

    const source = join(root, "source");
    mkdirSync(source);
    const manifest = { id: "org.example.plugin.other", version: "1.0.0", protocolVersion: 1, provides: ["org.example.capability.other"], requires: [], subscriptions: [], entry: { command: "node plugin.cjs" } };
    writeFileSync(join(source, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(source, "plugin.cjs"), `
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, op } = JSON.parse(line);
        process.stdout.write(JSON.stringify({ id, result: op === 'handshake' ? { protocolVersion: 1, manifest: ${JSON.stringify(manifest)} } : { ok: true } }) + '\\n');
      });`);
    const preview = await kernel!.pluginInstallations.preview(await packPluginDirectory(source), actor);
    await kernel!.pluginInstallations.confirm(preview.token, true, actor);
    expect(state("org.example.plugin.other")).toBe("healthy");
    expect(state(INDEXER)).toBe("off");
  }, 60_000);

  it("stays off after a restart of the server", async () => {
    await start(INDEXER);
    expect((await act(INDEXER, "disable")).status).toBe(200);
    await start(INDEXER);
    expect(state(INDEXER)).toBe("off");
  }, 60_000);

  it("a downloader stays off when its VPN choice changes", async () => {
    await start(USENET, VPN);
    expect((await act(USENET, "disable")).status).toBe(200);
    await kernel!.container.resolve("dev.tantalar.capability.vpn.network-control")
      .invoke("disconnect", { requesterPluginId: VPN, clientId: USENET, confirmDirect: true });
    expect(state(USENET)).toBe("off");
  }, 60_000);

  it("stays in the plugin list, and runs again after it is enabled, also after a restart", async () => {
    await start(INDEXER);
    await act(INDEXER, "disable");
    expect(await listed(INDEXER)).toMatchObject({ state: "disabled", builtIn: true });
    await start(INDEXER);
    expect(await listed(INDEXER)).toMatchObject({ state: "disabled", builtIn: true });

    const enabled = await act(INDEXER, "enable");
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    expect(state(INDEXER)).toBe("healthy");
    expect((await act(INDEXER, "enable")).status).toBe(409);
    await start(INDEXER);
    expect(state(INDEXER)).toBe("healthy");
    const audit = await kernel!.db.selectFrom("audit_log").select("action").where("targetId", "=", INDEXER).orderBy("occurredAt").execute();
    expect(audit.map(entry => entry.action)).toEqual(["plugin.disabled", "plugin.enabled"]);
  }, 60_000);

  it("media serving works after it is enabled on a server that started without it", async () => {
    await start(SERVING);
    await act(SERVING, "disable");
    await start(SERVING);
    expect(state(SERVING)).toBe("off");
    const enabled = await act(SERVING, "enable");
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    const library = await fetch(`${base}/api/v1/library`, { headers });
    expect(library.status, await library.clone().text()).toBe(200);
  }, 60_000);

  it.each(["a crash", "Restart"])("a converted film still plays after %s of media serving", async (cause) => {
    await start(SERVING);
    const serving = (operation: string, payload: Record<string, unknown>) => kernel!.container.resolve("dev.tantalar.capability.serving").invoke(operation, payload);
    // The server sends its film list after a start, and that list replaces a film that came before it.
    const { container } = kernel!;
    const resolveProvider = container.resolve.bind(container);
    const listed = Promise.withResolvers<void>();
    container.resolve = capability => {
      const provider = resolveProvider(capability);
      return capability !== "dev.tantalar.capability.serving" ? provider : { ...provider, invoke: async (operation, payload) => {
        const answer = await provider.invoke(operation, payload);
        if (operation === "restore-entries" && (payload as { final: boolean }).final) listed.resolve();
        return answer;
      } };
    };
    const old = kernel!.supervisor.testGetProc(SERVING)!;
    if (cause === "Restart") expect((await act(SERVING, "restart")).status).toBe(200);
    else old.kill("SIGKILL");
    await expect.poll(() => state(SERVING) === "healthy" && kernel!.supervisor.testGetProc(SERVING) !== old, { timeout: 15_000 }).toBe(true);
    await listed.promise;

    await serving("register-entry", { fileId: "film", itemKey: "film", title: "Film", kind: "movie", libraryId: "main", versionId: "default",
      container: "mkv", videoCodec: "hevc", audioCodec: "dts", sizeBytes: 1, durationMs: 12_000, subtitles: [] });
    await serving("set-viewer", { userId: "viewer", libraries: ["main"] });
    const { decision } = await serving("negotiate", { userId: "viewer", fileId: "film",
      capabilities: { canPlayContainers: [], canPlayVideo: [], canPlayAudio: [], canDirectSubtitles: [] } }) as { decision: { sessionId: string } };
    await serving("start-worker", { sessionId: decision.sessionId, inputPath: join(root, "film.mkv") });
    // The server sends the parts of the stream from this folder.
    expect(existsSync(join(root, "hls", decision.sessionId))).toBe(true);
  }, 60_000);

  it("all films stay in the app when media serving stops again while its list loads", async () => {
    await start(SERVING);
    const library = await new LibraryRepository(kernel!.db).create({ name: "Films", rootPath: join(root, "films"), kind: "movie" });
    const now = new Date().toISOString();
    const count = 501;
    for (let from = 0; from < count; from += 100) {
      await kernel!.db.insertInto("media_catalog").values(Array.from({ length: Math.min(100, count - from) }, (_, index) => ({
        fileId: `film-${from + index}`, libraryId: library.id, itemKey: `existing:film-${from + index}`, path: join(root, "films", `${from + index}.mkv`),
        quality: "1080p", method: "existing" as const, sourceHash: String(from + index), importedAt: now, updatedAt: now,
      }))).execute();
    }
    // The list goes to media serving in three parts. The first load waits after two parts, the second after one.
    const { container } = kernel!;
    const resolveProvider = container.resolve.bind(container);
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let load = -1, part = 0;
    const waits = async (id: number) => { reached[id]!.resolve(); await gates[id]!.promise; };
    container.resolve = capability => {
      const provider = resolveProvider(capability);
      return capability !== "dev.tantalar.capability.serving" ? provider : { ...provider, invoke: async (operation, payload) => {
        const answer = await provider.invoke(operation, payload);
        if (operation !== "restore-entries") return answer;
        if ((payload as { reset: boolean }).reset) { load++; part = 0; }
        part++;
        if (load === 0 && part === 2) await waits(0);
        else if (load === 1 && part === 1) await waits(1);
        return answer;
      } };
    };
    const serving = resolveProvider("dev.tantalar.capability.serving");
    for (const id of [0, 1]) {
      await expect.poll(() => state(SERVING), { timeout: 15_000 }).toBe("healthy");
      kernel!.supervisor.testGetProc(SERVING)!.kill("SIGKILL");
      await reached[id]!.promise;
    }
    gates[0]!.resolve();
    await new Promise(done => setTimeout(done, 200));
    gates[1]!.resolve();
    const shown = async () => {
      await serving.invoke("set-viewer", { userId: "viewer", libraries: [library.id] });
      return (await serving.invoke("browse", { userId: "viewer" }) as { items: unknown[] }).items.length;
    };
    await expect.poll(shown, { timeout: 5_000 }).toBe(count);
  }, 60_000);

  it("an exported configuration keeps the choice as a switch, not as a file setting", async () => {
    await start(INDEXER);
    await act(INDEXER, "disable");
    const file = await new Backups(kernel!.db, root, join(root, "t.db"), kernel!.config.config, kernel!.scheduler).snapshot();
    const set = (file.config.plugins as { set: Record<string, { enabled: boolean }> }).set;
    expect({ disabledOnPage: set[INDEXER]!.enabled, disabledInFile: set[SERVING]!.enabled }).toEqual({ disabledOnPage: true, disabledInFile: false });
  }, 60_000);
});
