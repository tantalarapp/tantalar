import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginManifest } from "@tantalar/contracts";
import { PluginDocumentStore } from "@tantalar/db";
import type { PluginSet } from "../apps/server/src/lifecycle.js";
import { firstPartyPluginEnvironment } from "../apps/server/src/plugin-environment.js";
import { boot } from "../apps/server/src/kernel.js";
import { PluginLifecycleManager } from "../apps/server/src/lifecycle.js";

const prefix = "dev.tantalar.plugin.";
const configs: PluginSet = {
  [prefix + "metadata-tmdb-tvdb"]: {},
  [prefix + "indexer-torznab-newznab"]: {},
  [prefix + "usenet-native"]: { config: { servers: [{ passwordEnv: "NNTP_PASSWORD" }] } },
  [prefix + "webhook"]: { config: { targets: [{ secretEnvVar: "HOOK_SIGNING_SECRET" }] } },
};
const environment = {
  TANTALAR_SECRET_TMDB_API_KEY: "metadata-key",
  TANTALAR_SECRET_INDEXER_API_KEY: "indexer-key",
  NNTP_PASSWORD: "nntp-password",
  SAVED_NNTP_PASSWORD: "saved-nntp-password",
  HOOK_SIGNING_SECRET: "hook-secret",
  TANTALAR_WEBHOOK_API_KEY: "hook-key",
  TANTALAR_SECRET_DATABASE_POSTGRES_URL: "postgres://never-forward",
  UNLISTED_API_TOKEN: "never-forward",
};
const expected: Record<string, Record<string, string>> = {
  "metadata-tmdb-tvdb": { TANTALAR_SECRET_TMDB_API_KEY: "metadata-key" },
  "indexer-torznab-newznab": { TANTALAR_SECRET_INDEXER_API_KEY: "indexer-key" },
  "usenet-native": { NNTP_PASSWORD: "nntp-password" },
  webhook: { HOOK_SIGNING_SECRET: "hook-secret", TANTALAR_WEBHOOK_API_KEY: "hook-key" },
};
let root: string;
const manifests = new Map<string, PluginManifest>();
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-plugin-env-"));
  for (const name of Object.keys(expected)) {
    const manifest = JSON.parse(await readFile(resolve("plugins", name, "manifest.json"), "utf8")) as PluginManifest;
    manifests.set(name, manifest);
    await mkdir(join(root, "plugins", name), { recursive: true });
    await writeFile(join(root, "plugins", name, "manifest.json"), JSON.stringify(manifest));
  }
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

describe("trusted first-party credential grants", () => {
  it.each(Object.keys(expected))("grants %s only its own configured credentials", async (name) => {
    expect(await firstPartyPluginEnvironment(manifests.get(name)!, join(root, "plugins", name, "manifest.json"), root, configs, environment)).toEqual(expected[name]);
  });

  it("omits unset credentials", async () => {
    expect(await firstPartyPluginEnvironment(manifests.get("webhook")!, join(root, "plugins/webhook/manifest.json"), root, configs, {})).toEqual({});
  });

  it.each(["TANTALAR_SECRET_DATABASE_POSTGRES_URL", "TANTALAR_SECRET_DATABASE__POSTGRES__URL", "TANTALAR_SECRET_TMDB_API_KEY", "TANTALAR_SECRET_INDEXER_API_KEY", "TANTALAR_WEBHOOK_API_KEY", "HOOK_SIGNING_SECRET", "NODE_OPTIONS"])("rejects Usenet credential reference %s before startup", async (name) => {
    const configured = { ...configs, [prefix + "usenet-native"]: { config: { servers: [{ passwordEnv: name }] } } };
    await expect(firstPartyPluginEnvironment(manifests.get("usenet-native")!, join(root, "plugins/usenet-native/manifest.json"), root, configured, environment)).rejects.toThrow(/cannot receive credential variable/);
  });

  it.each(["TANTALAR_SECRET_DATABASE_POSTGRES_URL", "TANTALAR_SECRET_TMDB_API_KEY", "TANTALAR_SECRET_INDEXER_API_KEY", "NNTP_PASSWORD", "NODE_OPTIONS"])("rejects webhook credential reference %s before startup", async (name) => {
    const configured = { ...configs, [prefix + "webhook"]: { config: { targets: [{ secretEnvVar: name }] } } };
    await expect(firstPartyPluginEnvironment(manifests.get("webhook")!, join(root, "plugins/webhook/manifest.json"), root, configured, environment)).rejects.toThrow(/cannot receive credential variable/);
  });

  it("does not grant credentials to a copied manifest with a first-party id", async () => {
    const path = join(root, "uploaded-manifest.json");
    await writeFile(path, JSON.stringify(manifests.get("metadata-tmdb-tvdb")));
    expect(await firstPartyPluginEnvironment(manifests.get("metadata-tmdb-tvdb")!, path, root, configs, environment)).toEqual({});
    expect(await firstPartyPluginEnvironment(manifests.get("metadata-tmdb-tvdb")!, undefined, root, configs, environment)).toEqual({});
  });

  it("does not grant credentials through a shipped-directory symlink to an uploaded manifest", async () => {
    const directory = join(root, "plugins/metadata-tmdb-tvdb");
    const original = join(directory, "manifest.json");
    const uploaded = join(root, "symlink-target.json");
    await writeFile(uploaded, await readFile(original));
    await rm(original);
    await symlink(uploaded, original);
    try {
      expect(await firstPartyPluginEnvironment(manifests.get("metadata-tmdb-tvdb")!, original, root, configs, environment)).toEqual({});
    } finally {
      await rm(original);
      await writeFile(original, await readFile(uploaded));
    }
  });

  it("enforces grants through kernel startup, restart, reconfiguration, and manifest loading", async () => {
    const configured: PluginSet = {};
    for (const name of Object.keys(expected)) {
      const manifest = { ...manifests.get(name)!, requires: [], provides: ["dev.tantalar.capability.environment"], entry: { command: "node dist/probe.cjs" } };
      const path = join(root, "plugins", name, "manifest.json");
      await writeFile(path, JSON.stringify(manifest));
      await mkdir(join(root, "plugins", name, "dist"));
      await writeFile(join(root, "plugins", name, "dist/probe.cjs"), `
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
          const { id, op } = JSON.parse(line);
          const result = op === 'handshake' ? { manifest: ${JSON.stringify(manifest)}, protocolVersion: 1 }
            : op === 'call' ? { value: process.env } : { ok: true };
          process.stdout.write(JSON.stringify({ id, result }) + '\\n');
        });
      `);
      configured[manifest.id] = { ...configs[manifest.id], manifestPath: path };
    }
    for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
    const kernel = await boot({ env: {}, pluginRoot: root, skipConfigPlugins: true,
      cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } }, plugins: { set: configured } } });
    try {
      const lifecycle = new PluginLifecycleManager({ supervisor: kernel.supervisor, basePath: root });
      expect((await lifecycle.apply(configured)).failed).toEqual([]);
      const inspect = (id: string) => kernel.container.resolveProvider("dev.tantalar.capability.environment", id).invoke("inspect", {}) as Promise<Record<string, string>>;
      for (const name of Object.keys(expected)) {
        const id = prefix + name;
        for (const action of [async () => {}, () => kernel.supervisor.restart(id), () => kernel.supervisor.reconfigure(id, configs[id]?.config ?? {})]) {
          await action();
          const actual = await inspect(id);
          expect(Object.fromEntries(Object.keys(environment).filter(key => key in actual).map(key => [key, actual[key]]))).toEqual(expected[name]);
        }
      }
      const usenetId = prefix + "usenet-native";
      const documents = new PluginDocumentStore(kernel.db);
      await documents.put(usenetId, "server-configuration", { servers: [{ passwordEnv: "SAVED_NNTP_PASSWORD" }] });
      await kernel.supervisor.restart(usenetId);
      expect(await inspect(usenetId)).toHaveProperty("SAVED_NNTP_PASSWORD", "saved-nntp-password");
      expect(await inspect(usenetId)).not.toHaveProperty("NNTP_PASSWORD");
      await documents.delete(usenetId, "server-configuration");
      await kernel.supervisor.restart(usenetId);
      await expect(kernel.supervisor.reconfigure(usenetId, { servers: [{ passwordEnv: "TANTALAR_SECRET_DATABASE_POSTGRES_URL" }] })).rejects.toThrow(/cannot receive credential variable/);
      expect(kernel.supervisor.get(usenetId)?.state).toBe("healthy");

      // A package outside plugins/ cannot gain credentials by claiming an Official id.
      const id = prefix + "metadata-tmdb-tvdb";
      await kernel.supervisor.unmount(id);
      const uploaded = join(root, "outside-manifest.json");
      await writeFile(uploaded, await readFile(configured[id]!.manifestPath!));
      expect((await lifecycle.apply({ ...configured, [id]: { manifestPath: uploaded } })).failed).toEqual([]);
      const actual = await inspect(id);
      expect(Object.keys(environment).filter(key => key in actual)).toEqual([]);
    } finally {
      await kernel.shutdown();
      vi.unstubAllEnvs();
    }
  });
});
