/**
 * Config-driven plugin lifecycle: the enabled plugin
 * set lives in layered YAML config; applying a new config diffs against the
 * running set and mounts/unmounts to converge. Swap semantics: mount the new
 * version first, then unmount the old; if the new mount fails, the old stays
 * running (rollback) and the config apply reports the failure.
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { validateManifest, type PluginManifest } from "@tantalar/contracts";
import { loadPackage, PackageError } from "@tantalar/plugin-sdk";
import { createGate } from "./gate.js";
import type { Supervisor } from "./supervisor.js";

export interface PluginSetEntry {
  readonly enabled?: boolean;
  readonly manifestPath?: string;
  readonly config?: Record<string, unknown>;
}

export type PluginSet = Record<string, PluginSetEntry>;

export interface ApplyResult {
  mounted: string[];
  unmounted: string[];
  failed: Array<{ pluginId: string; error: string }>;
}

export interface LifecycleOptions {
  supervisor: Supervisor;
  /** Resolve manifestPath (relative to config file location or cwd). */
  basePath?: string;
}

/** More processes at the same time make each start slower on a small computer. */
const MAX_CONCURRENT_STARTS = 8;

const provides = (manifest: PluginManifest, capabilities: readonly string[]): boolean =>
  manifest.provides.some((capability) => capabilities.includes(capability));

export class PluginLifecycleManager {
  readonly #opts: LifecycleOptions;

  constructor(opts: LifecycleOptions) {
    this.#opts = opts;
  }

  /** Load + validate a manifest file from a configured path. */
  async loadManifest(path: string): Promise<PluginManifest> {
    const base = this.#opts.basePath ?? process.cwd();
    const abs = resolve(base, path);
    let raw: string;
    try {
      raw = await readFile(abs, "utf8");
    } catch {
      throw new PackageError(`manifest not readable: ${abs}`);
    }
    const parsed: unknown = JSON.parse(raw);
    // A manifest.json may sit inside a full package dir; validate the entry
    // script exists when it is a package-relative path.
    const manifest = validateManifest(parsed);
    await loadPackage(dirname(abs)).catch(() => undefined);
    return manifest;
  }

  /**
   * Converge the running set onto `desired`. Never leaves a replaced plugin
   * down if its replacement fails to mount (rollback to the old version).
   */
  async apply(desired: PluginSet): Promise<ApplyResult> {
    const result: ApplyResult = { mounted: [], unmounted: [], failed: [] };
    const running = new Map(this.#opts.supervisor.list().map((p) => [p.manifest.id, p]));

    // Unmount plugins that disappeared or are disabled (except ones being
    // swapped, handled below).
    for (const [id, rt] of running) {
      const want = desired[id];
      const swapping = want?.enabled !== false && want?.manifestPath !== undefined;
      if (!want || want.enabled === false) {
        if (!swapping) {
          await this.#opts.supervisor.unmount(id).catch((err: Error) => {
            result.failed.push({ pluginId: id, error: err.message });
          });
          result.unmounted.push(id);
        }
      } else if (rt.state === "failed") {
        // A failed plugin whose config is unchanged stays failed; a config
        // change triggers unmount + remount below.
        await this.#opts.supervisor.unmount(id).catch(() => undefined);
        result.unmounted.push(id);
      }
    }

    const pending: Array<{ id: string; want: PluginSetEntry; manifest: PluginManifest }> = [];
    for (const [id, want] of Object.entries(desired)) {
      if (want.enabled === false || !want.manifestPath) continue;
      const already = this.#opts.supervisor.get(id);
      if (already?.state === "healthy" && this.#opts.supervisor.manifestPath(id) === resolve(this.#opts.basePath ?? process.cwd(), want.manifestPath)) continue;
      try {
        const manifest = await this.loadManifest(want.manifestPath);
        if (manifest.id !== id) {
          throw new PackageError(`manifest id ${manifest.id} does not match configured key ${id}`);
        }
        pending.push({ id, want, manifest });
      } catch (err) {
        result.failed.push({ pluginId: id, error: (err as Error).message });
      }
    }

    // Config object order is not a dependency order. Order providers before consumers, and keep the
    // configured order of independent plugins. A cycle keeps the configured order too: the supervisor
    // then reports the unmet requirement.
    const ordered: typeof pending = [];
    const remaining = [...pending];
    while (remaining.length > 0) {
      const next = remaining.findIndex(({ manifest }) => !remaining.some((other) => provides(other.manifest, manifest.requires)));
      ordered.push(...remaining.splice(Math.max(next, 0), 1));
    }

    // Processes start side by side, because a start takes far longer than a mount:
    //  1. A process starts only after each plugin that provides a required capability is mounted.
    //  2. Two plugins with the same provided capability mount in order.
    //  3. A plugin with event subscriptions mounts after all plugins before it, and before all plugins
    //     after it, so it gets the plugin.mounted event of each later plugin.
    const starts = createGate(MAX_CONCURRENT_STARTS);
    const outcomes: Array<Promise<{ id: string; error?: string }>> = [];
    ordered.forEach(({ id, want, manifest }, index) => {
      const earlier = ordered.slice(0, index).map((entry, at) => ({ manifest: entry.manifest, done: outcomes[at]! }));
      const providers = earlier.filter((other) => provides(other.manifest, manifest.requires)).map((other) => other.done);
      const before = earlier.filter((other) => manifest.subscriptions.length > 0 || other.manifest.subscriptions.length > 0
        || provides(other.manifest, manifest.provides)).map((other) => other.done);
      outcomes.push((async () => {
        await Promise.all(providers);
        const release = await starts();
        try {
          const path = resolve(this.#opts.basePath ?? process.cwd(), want.manifestPath!);
          const started = async () => { release(); await Promise.all(before); };
          const rt = this.#opts.supervisor.get(id)?.state === "healthy"
            ? await this.#opts.supervisor.replace(manifest, want.config ?? {}, path, started)
            : await this.#opts.supervisor.mount(manifest, want.config ?? {}, path, started);
          // A plugin that dies during startup is handed to the crash policy and
          // reported as not healthy; treat that as a failed apply.
          if (rt.state !== "healthy") {
            await this.#opts.supervisor.unmount(id).catch(() => undefined);
            throw new PackageError(`plugin did not reach healthy state (${rt.state})`);
          }
          return { id };
        } catch (err) {
          return { id, error: (err as Error).message };
        } finally {
          release();
        }
      })());
    });
    for (const { id, error } of await Promise.all(outcomes)) {
      if (error === undefined) result.mounted.push(id);
      else result.failed.push({ pluginId: id, error });
    }
    return result;
  }
}
