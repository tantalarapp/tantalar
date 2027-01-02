/** Local-only installation. Host-owned paths and trust stores never come from HTTP. */
import { createReadStream } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { PluginManifest } from "@tantalar/contracts";
import type { Db, PluginDocumentStore } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { PluginLifecycleManager, PluginSet } from "./lifecycle.js";
import type { Supervisor } from "./supervisor.js";
import { extractPluginPackage, inspectInstalledPlugin, inspectPluginPackage, type PluginPackageInspection, type PluginPackageOptions, type PluginTier } from "./plugin-package.js";

export const INSTALLATION_OWNER = "dev.tantalar.core.plugin-installations";
export const INSTALLATION_KEY = "installed";
export interface InstallingAdmin { userId: string; username: string }
export interface InstalledVersion {
  manifest: PluginManifest;
  version: string;
  tier: PluginTier;
  digest: string;
  installPath: string;
  installedAt: string;
  installedBy: InstallingAdmin;
}
export interface InstalledPlugin extends InstalledVersion {
  enabled: boolean;
  previous?: InstalledVersion;
  failure?: string;
}
export interface InstallPreview extends PluginPackageInspection {
  token: string;
  expiresAt: string;
  current: { version: string; tier: PluginTier; digest: string } | null;
  tierChanged: boolean;
}
interface Staged { path: string; expires: number; actor: string; digest: string; currentDigest?: string; timer: NodeJS.Timeout }
interface InstallationOptions {
  dataDir: string;
  pluginRoot: string;
  db: Kysely<Db>;
  documents: PluginDocumentStore;
  desired: PluginSet;
  lifecycle: PluginLifecycleManager;
  supervisor: Supervisor;
  /** Core setup that a built-in module needs after a start outside the boot. */
  onEnabled?(id: string): Promise<void>;
  audit(actor: InstallingAdmin, action: string, plugin: InstalledVersion, detail?: Record<string, unknown>): Promise<void>;
  /** Host injection only. Never exposed in a request body. */
  packageOptions?: PluginPackageOptions;
  now?: () => number;
  tokenLifetimeMs?: number;
}
const error = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const CAPABILITY_DISABLE_EFFECTS: Readonly<Record<string, string>> = {
  "dev.tantalar.capability.metadata-provider": "Metadata search, artwork lookup, and new title matching stop.",
  "dev.tantalar.capability.serving": "Media playback, transcoding, and Jellyfin or Emby streaming stop.",
  "dev.tantalar.capability.importer": "Completed downloads stop importing into your library.",
  "dev.tantalar.capability.automation.movies": "Automatic movie monitoring and grabs stop.",
  "dev.tantalar.capability.automation.series": "Automatic TV show monitoring and episode grabs stop.",
  "dev.tantalar.capability.indexer": "Release searches across indexers stop.",
  "dev.tantalar.capability.download-client": "No download client remains active to queue or monitor downloads.",
  "dev.tantalar.capability.usenet.engine": "Built-in Usenet downloading stops.",
  "dev.tantalar.capability.torrent.engine": "Built-in torrent downloading stops.",
  "dev.tantalar.capability.vpn-binding": "VPN kill-switch checks stop; downloads bound to a VPN will not dispatch.",
  "dev.tantalar.capability.mcp.status": "MCP assistant connections stop.",
  "dev.tantalar.capability.webhook.status": "Outgoing webhook notifications stop.",
};

export interface PluginDisableImpact {
  requiredBy: string[];
  coreEffects: string[];
  serviceImpact: string | null;
}

/**
 * Plain-language summary of what stops when a module is disabled or removed,
 * combining both dependent plugins and core features for which this module is
 * the sole running provider.
 */
export function describePluginDisableImpact(
  soleProvides: readonly string[],
  requiredBy: readonly string[],
): PluginDisableImpact {
  const coreEffects: string[] = [];
  for (const cap of soleProvides) {
    const effect = CAPABILITY_DISABLE_EFFECTS[cap];
    if (effect && !coreEffects.includes(effect)) coreEffects.push(effect);
  }
  const parts: string[] = [];
  if (coreEffects.length > 0) parts.push(coreEffects.join(" "));
  if (requiredBy.length > 0) parts.push(`Stopping this module also affects: ${requiredBy.join(", ")}.`);
  return {
    requiredBy: [...requiredBy],
    coreEffects,
    serviceImpact: parts.length > 0 ? parts.join(" ") : null,
  };
}

export function installedPluginEntry(manifest: PluginManifest, manifestPath: string) {
  const match = /^node ([^\s]+)$/.exec(manifest.entry.command);
  const script = match?.[1];
  if (!script || script.startsWith("-") || script.startsWith("/") || /[\\:\x00-\x1f]/.test(script)
    || script.split("/").some(p => !p || p === "." || p === "..")) throw error("Installed plugins require node <relative script> entries");
  const root = dirname(manifestPath);
  const target = resolve(root, script);
  if (!target.startsWith(root + sep)) throw error("Installed entry escapes its directory");
  return { command: process.execPath, args: [target, ...(manifest.entry.args ?? [])], env: {} as Record<string, string> };
}

export class PluginInstallationManager {
  readonly #opts: InstallationOptions;
  readonly #staged = new Map<string, Staged>();
  readonly #installed = new Map<string, InstalledPlugin>();
  readonly #shipped = new Set<string>();
  /** Built-in modules that an administrator switched off, as stored in plugin_state. */
  readonly #disabled = new Set<string>();
  readonly root: string;
  readonly stagingRoot: string;
  #busy = false;
  constructor(opts: InstallationOptions) {
    this.#opts = opts;
    this.root = resolve(opts.dataDir, "installed-plugins");
    this.stagingRoot = resolve(opts.dataDir, "plugin-uploads");
  }
  #now() { return this.#opts.now?.() ?? Date.now(); }
  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#busy) throw error("Plugin installer is busy. Try again after the current operation.", 409);
    this.#busy = true;
    try { return await operation(); } finally { this.#busy = false; }
  }
  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    // Tokens do not survive restart. Remove their private files as well.
    await rm(this.stagingRoot, { recursive: true, force: true });
    await mkdir(this.stagingRoot, { recursive: true, mode: 0o700 });
    const shippedRoot = resolve(this.#opts.pluginRoot, "plugins");
    for (const name of await readdir(shippedRoot).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return []; throw e; })) {
      const path = join(shippedRoot, name, "manifest.json");
      try { this.#shipped.add((JSON.parse(await readFile(path, "utf8")) as PluginManifest).id); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    for (const { pluginId } of await this.#opts.db.selectFrom("plugin_state").select("pluginId").where("enabled", "=", 0).execute()) {
      const entry = this.#opts.desired[pluginId];
      if (!entry) continue;
      this.#disabled.add(pluginId);
      this.#opts.desired[pluginId] = { ...entry, enabled: false };
    }
    const stored = (await this.#opts.documents.get(INSTALLATION_OWNER, INSTALLATION_KEY))?.doc as InstalledPlugin[] | undefined;
    for (const record of stored ?? []) {
      this.#installed.set(record.manifest.id, record);
      try {
        this.#assertAvailable(record.manifest.id);
        await this.#verify(record);
        delete record.failure;
        this.#opts.desired[record.manifest.id] = this.#desired(record);
      } catch (e) {
        record.failure = `Installed package verification failed: ${(e as Error).message}`;
        // Override stale file configuration too; a failed package must never mount.
        this.#opts.desired[record.manifest.id] = { enabled: false };
        await this.#opts.audit({ userId: "core", username: "core" }, "plugin.boot-digest-failed", record, { reason: record.failure });
      }
    }
    await this.#save();
  }
  isShipped(id: string) { return this.#shipped.has(id); }
  /** True while a built-in module is off because an administrator disabled it. */
  isDisabled(id: string) { return this.#disabled.has(id) && this.#opts.desired[id]?.enabled === false; }
  /** The disabled built-in modules, so that an administrator can find and enable them. */
  async disabledModules(): Promise<PluginManifest[]> {
    const manifests: PluginManifest[] = [];
    for (const id of this.#disabled) {
      const path = this.#opts.desired[id]?.manifestPath;
      if (!this.isDisabled(id) || !path || this.#opts.supervisor.get(id)) continue;
      const manifest = await this.#opts.lifecycle.loadManifest(path).catch(() => null);
      if (manifest) manifests.push(manifest);
    }
    return manifests;
  }
  async #saveEnabled(id: string, state: string, enabled: 0 | 1) {
    const updatedAt = new Date().toISOString();
    await this.#opts.db.insertInto("plugin_state")
      .values({ pluginId: id, state, restartCount: 0, updatedAt, installedSource: null, enabled, capabilitiesSnapshot: null, desiredConfig: null })
      .onConflict(conflict => conflict.column("pluginId").doUpdateSet({ state, updatedAt, enabled }))
      .execute();
  }
  /** Switches a built-in module off. It stays off after other plugin actions and after a restart. */
  async disableModule(id: string) {
    return this.#exclusive(async () => {
      const entry = this.#opts.desired[id];
      if (entry) {
        await this.#saveEnabled(id, "disabled", 0);
        this.#disabled.add(id);
        this.#opts.desired[id] = { ...entry, enabled: false };
      }
      if (this.#opts.supervisor.get(id)) await this.#opts.supervisor.unmount(id);
    });
  }
  async enableModule(id: string, connection?: PluginSet[string]) {
    return this.#exclusive(async () => {
      const entry = connection ?? this.#opts.desired[id];
      if (!entry || (!connection && !this.isDisabled(id))) throw error("This module is not disabled", 409);
      const enabled = { ...entry, enabled: true };
      const result = await this.#opts.lifecycle.apply({ ...this.#opts.desired, [id]: enabled });
      const failed = result.failed.find(f => f.pluginId === id);
      if (failed) throw error(`The module did not start and stays disabled: ${failed.error}`, 503);
      try {
        await this.#opts.onEnabled?.(id);
        await this.#saveEnabled(id, "healthy", 1);
      } catch (e) { await this.#opts.lifecycle.apply(this.#opts.desired); throw e; }
      this.#disabled.delete(id);
      this.#opts.desired[id] = enabled;
      return this.#opts.supervisor.get(id)!;
    });
  }
  list() { return [...this.#installed.values()].map(p => structuredClone(p)); }
  get(id: string) { const p = this.#installed.get(id); return p ? structuredClone(p) : undefined; }
  #desired(p: InstalledPlugin) { return { enabled: p.enabled, manifestPath: join(p.installPath, "manifest.json") }; }
  #assertAvailable(id: string) {
    if (this.#shipped.has(id) || this.#opts.desired[id] && !this.#installed.has(id)) throw error("A shipped or configured plugin already uses this id", 409);
  }
  #assertPath(p: InstalledVersion) {
    const parent = join(this.root, p.manifest.id);
    if (!/^[a-f0-9]{64}$/.test(p.digest) || !/^[a-zA-Z0-9.-]+$/.test(p.manifest.id)
      || dirname(p.installPath) !== parent || !p.installPath.startsWith(parent + sep)) throw error("Invalid installed plugin path");
  }
  async #verify(p: InstalledVersion) {
    this.#assertPath(p);
    const verified = await inspectInstalledPlugin(p.installPath, this.#opts.packageOptions);
    if (verified.digest !== p.digest || verified.manifest.id !== p.manifest.id || verified.manifest.version !== p.version || verified.tier !== p.tier) throw error("Installed package digest or identity mismatch");
    installedPluginEntry(verified.manifest, join(p.installPath, "manifest.json"));
    return verified;
  }
  #save() { return this.#opts.documents.put(INSTALLATION_OWNER, INSTALLATION_KEY, [...this.#installed.values()]); }
  async #discard(token: string) {
    const staged = this.#staged.get(token);
    if (!staged) return;
    this.#staged.delete(token);
    clearTimeout(staged.timer);
    await rm(staged.path, { force: true });
  }
  async preview(bytes: Buffer, actor: InstallingAdmin): Promise<InstallPreview> {
    return this.#exclusive(async () => {
      for (const [token, staged] of this.#staged) if (staged.expires <= this.#now()) await this.#discard(token);
      if (this.#staged.size >= 8) throw error("Too many staged uploads. Wait for an upload to expire.", 409);
      const inspected = await inspectPluginPackage(bytes, this.#opts.packageOptions);
      installedPluginEntry(inspected.manifest, join(this.root, "manifest.json"));
      this.#assertAvailable(inspected.manifest.id);
      const current = this.#installed.get(inspected.manifest.id);
      if (current?.digest === inspected.digest) throw error("This package is already installed", 409);
      const token = randomBytes(32).toString("hex");
      const path = join(this.stagingRoot, token + ".tpk");
      const expires = this.#now() + (this.#opts.tokenLifetimeMs ?? 15 * 60_000);
      await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
      const timer = setTimeout(() => { void this.#discard(token).catch(() => undefined); }, Math.max(1, expires - this.#now()));
      timer.unref();
      this.#staged.set(token, { path, expires, actor: actor.userId, digest: inspected.digest, currentDigest: current?.digest, timer });
      await this.#opts.audit(actor, "plugin.upload-previewed", { ...inspected, version: inspected.manifest.version, installPath: path, installedAt: "", installedBy: actor });
      return { ...inspected, token, expiresAt: new Date(expires).toISOString(), current: current ? { version: current.version, tier: current.tier, digest: current.digest } : null, tierChanged: !!current && current.tier !== inspected.tier };
    });
  }
  async confirm(token: string, acknowledgeUnlisted: boolean, actor: InstallingAdmin) {
    return this.#exclusive(async () => {
      const staged = this.#staged.get(token);
      if (!staged || staged.actor !== actor.userId) throw error("Install token is invalid or expired", 410);
      if (staged.expires <= this.#now()) { await this.#discard(token); throw error("Install token expired", 410); }
      // Consume before any await. A failed confirm also needs a fresh preview.
      this.#staged.delete(token);
      clearTimeout(staged.timer);
      let extracted: string | undefined;
      let activated = false;
      let candidate: InstalledPlugin | undefined;
      let previous: InstalledPlugin | undefined;
      try {
        const result = await extractPluginPackage(createReadStream(staged.path), this.root, this.#opts.packageOptions);
        extracted = result.stagingDirectory;
        const inspected = result.inspection;
        if (inspected.digest !== staged.digest) throw error("Staged package changed after preview");
        this.#assertAvailable(inspected.manifest.id);
        previous = this.#installed.get(inspected.manifest.id);
        if (previous?.digest !== staged.currentDigest) throw error("Installed version changed. Preview the update again.", 409);
        if (inspected.tier === "unlisted" && acknowledgeUnlisted !== true) throw error("Explicit acknowledgement is required for Unlisted plugins");
        installedPluginEntry(inspected.manifest, join(extracted, "manifest.json"));
        const parent = join(this.root, inspected.manifest.id);
        await mkdir(parent, { recursive: true, mode: 0o700 });
        const installPath = join(parent, inspected.digest + "-" + randomBytes(8).toString("hex"));
        await rename(extracted, installPath);
        extracted = installPath;
        candidate = { manifest: inspected.manifest, version: inspected.manifest.version, digest: inspected.digest, tier: inspected.tier, installPath,
          installedAt: new Date(this.#now()).toISOString(), installedBy: actor, enabled: previous?.enabled ?? true,
          ...(previous ? { previous: this.#version(previous) } : {}) };
        await this.#activate(candidate, previous);
        activated = true;
        extracted = undefined;
        await this.#opts.audit(actor, previous ? "plugin.updated" : "plugin.installed", candidate);
        if (previous?.previous) { this.#assertPath(previous.previous); await rm(previous.previous.installPath, { recursive: true, force: true }); }
        return this.get(candidate.manifest.id)!;
      } catch (e) {
        if (candidate && previous && !activated) await this.#opts.audit(actor, "plugin.update-failed-rolled-back", candidate, { previousDigest: previous.digest });
        throw e;
      } finally {
        await rm(staged.path, { force: true });
        if (extracted) await rm(extracted, { recursive: true, force: true });
      }
    });
  }
  #version(p: InstalledPlugin): InstalledVersion { const { previous: _previous, enabled: _enabled, failure: _failure, ...version } = p; return version; }
  async #activate(candidate: InstalledPlugin, previous?: InstalledPlugin) {
    const id = candidate.manifest.id;
    await this.#verify(candidate);
    const result = await this.#opts.lifecycle.apply({ ...this.#opts.desired, [id]: this.#desired(candidate) });
    const failed = result.failed.find(f => f.pluginId === id);
    if (failed) throw error(previous ? `Plugin mount failed. The previous version remains active: ${failed.error}` : `Plugin mount failed: ${failed.error}`, 503);
    this.#installed.set(id, candidate);
    try { await this.#save(); }
    catch (e) {
      if (previous) this.#installed.set(id, previous); else this.#installed.delete(id);
      await this.#opts.lifecycle.apply(this.#opts.desired);
      throw e;
    }
    this.#opts.desired[id] = this.#desired(candidate);
  }
  impact(id: string) {
    const manifest = this.#installed.get(id)?.manifest ?? this.#opts.supervisor.get(id)?.manifest;
    const provides = new Set(manifest?.provides ?? []);
    const running = this.#opts.supervisor.list();
    const requiredBy = running.filter(p => p.manifest.id !== id && p.manifest.requires.some(cap => provides.has(cap))).map(p => p.manifest.id);
    // Capabilities for which this plugin is the only running provider.
    const soleProvides = [...provides].filter(cap => !running.some(p => p.manifest.id !== id && p.manifest.provides.includes(cap)));
    return describePluginDisableImpact(soleProvides, requiredBy);
  }
  async action(id: string, action: string, confirmed: boolean, actor: InstallingAdmin) {
    return this.#exclusive(async () => {
      const current = this.#installed.get(id);
      if (!current) throw error("Installed plugin not found", 404);
      switch (action) {
        case "restart": {
          await this.#verify(current);
          await this.#opts.supervisor.restart(id);
          await this.#opts.audit(actor, "plugin.restarted", current);
          break;
        }
        case "rollback": {
          if (!current.previous) throw error("No previous version is available", 409);
          const restored = { ...current.previous, enabled: current.enabled, previous: this.#version(current) };
          await this.#activate(restored, current);
          await this.#opts.audit(actor, "plugin.rolled-back", restored);
          break;
        }
        case "enable":
        case "disable": {
          const next = { ...current, enabled: action === "enable" };
          if (!next.enabled) {
            if (this.#opts.supervisor.get(id)) await this.#opts.supervisor.unmount(id);
            this.#installed.set(id, next);
            try { await this.#save(); } catch (e) { this.#installed.set(id, current); await this.#opts.lifecycle.apply(this.#opts.desired); throw e; }
            this.#opts.desired[id] = this.#desired(next);
          } else { delete next.failure; await this.#activate(next, current); }
          await this.#opts.audit(actor, `plugin.${action === "enable" ? "enabled" : "disabled"}`, next);
          break;
        }
        case "uninstall": {
          const impact = this.impact(id);
          if (impact.requiredBy.length && !confirmed) throw error(`Confirmation required. ${impact.serviceImpact}`, 409);
          if (this.#opts.supervisor.get(id)) await this.#opts.supervisor.unmount(id);
          this.#installed.delete(id);
          try { await this.#save(); } catch (e) { this.#installed.set(id, current); await this.#opts.lifecycle.apply(this.#opts.desired); throw e; }
          delete this.#opts.desired[id];
          this.#assertPath(current);
          await rm(join(this.root, id), { recursive: true, force: true });
          await this.#opts.audit(actor, "plugin.uninstalled", current);
          return { removed: true };
        }
        default: throw error("Unknown installed plugin action");
      }
      return { plugin: this.get(id) };
    });
  }
  async close() { for (const token of this.#staged.keys()) await this.#discard(token); }
}
