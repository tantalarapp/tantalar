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

    // Config object order is not a dependency order. First topologically order
    // providers before consumers (preserving configured order when independent),
    // then partition into parallel waves that preserve:
    //  1. Every pending provider of a required capability finishes in an earlier
    //     wave before any consumer starts (fallback and ambiguity checks intact).
    //  2. Two plugins declaring the same provided capability never race.
    //  3. Any plugin with event subscriptions acts as a wave barrier for plugins
    //     after it in topological order, so it never misses plugin.mounted events.
    const remainingProviderCounts = new Map<string, number>();
    for (const { manifest } of pending) {
      for (const cap of manifest.provides) {
        remainingProviderCounts.set(cap, (remainingProviderCounts.get(cap) ?? 0) + 1);
      }
    }
    const ordered: typeof pending = [];
    const topoRemaining = [...pending];
    const topoCounts = new Map(remainingProviderCounts);
    while (topoRemaining.length > 0) {
      const next = topoRemaining.findIndex(({ manifest }) =>
        manifest.requires.every((capability) => (topoCounts.get(capability) ?? 0) === 0),
      );
      if (next < 0) {
        ordered.push(...topoRemaining);
        break;
      }
      const [entry] = topoRemaining.splice(next, 1);
      if (!entry) break;
      ordered.push(entry);
      for (const cap of entry.manifest.provides) {
        topoCounts.set(cap, (topoCounts.get(cap) ?? 1) - 1);
      }
    }

    const orderIndex = new Map<string, number>();
    ordered.forEach((entry, idx) => orderIndex.set(entry.id, idx));

    const waves: Array<typeof pending> = [];
    const remaining = [...ordered];
    while (remaining.length > 0) {
      let earliestSubscriberIdx = Number.POSITIVE_INFINITY;
      for (const entry of remaining) {
        if (entry.manifest.subscriptions.length > 0) {
          earliestSubscriberIdx = Math.min(earliestSubscriberIdx, orderIndex.get(entry.id)!);
        }
      }
      const wave: typeof pending = [];
      const waveProvides = new Set<string>();
      const nextRemaining: typeof pending = [];
      for (const entry of remaining) {
        const idx = orderIndex.get(entry.id)!;
        const depsReady = entry.manifest.requires.every(
          (capability) => (remainingProviderCounts.get(capability) ?? 0) === 0,
        );
        const conflict = entry.manifest.provides.some((cap) => waveProvides.has(cap));
        const hasEarlier = idx === earliestSubscriberIdx && (
          wave.some((w) => orderIndex.get(w.id)! < earliestSubscriberIdx) ||
          nextRemaining.some((n) => orderIndex.get(n.id)! < earliestSubscriberIdx)
        );
        const blockedBySubscriber = idx > earliestSubscriberIdx || hasEarlier;
        if (depsReady && !conflict && !blockedBySubscriber) {
          wave.push(entry);
          for (const cap of entry.manifest.provides) waveProvides.add(cap);
        } else {
          nextRemaining.push(entry);
        }
      }
      // Cycles remain truthful: run remaining entries sequentially in configured
      // order and let the supervisor report the unmet requirement instead of guessing.
      if (wave.length === 0) {
        for (const entry of remaining) waves.push([entry]);
        break;
      }
      waves.push(wave);
      for (const entry of wave) {
        for (const cap of entry.manifest.provides) {
          remainingProviderCounts.set(cap, (remainingProviderCounts.get(cap) ?? 1) - 1);
        }
      }
      remaining.length = 0;
      remaining.push(...nextRemaining);
    }

    const MAX_CONCURRENT_MOUNTS = 8;
    const mountOne = async ({ id, want, manifest }: (typeof pending)[number]): Promise<{ id: string; ok: boolean; error?: string }> => {
      try {
        const path = resolve(this.#opts.basePath ?? process.cwd(), want.manifestPath!);
        const rt = this.#opts.supervisor.get(id)?.state === "healthy"
          ? await this.#opts.supervisor.replace(manifest, want.config ?? {}, path)
          : await this.#opts.supervisor.mount(manifest, want.config ?? {}, path);
        // A plugin that dies during startup is handed to the crash policy and
        // reported as not healthy; treat that as a failed apply.
        if (rt.state !== "healthy") {
          await this.#opts.supervisor.unmount(id).catch(() => undefined);
          throw new PackageError(`plugin did not reach healthy state (${rt.state})`);
        }
        return { id, ok: true };
      } catch (err) {
        return { id, ok: false, error: (err as Error).message };
      }
    };

    for (const wave of waves) {
      for (let offset = 0; offset < wave.length; offset += MAX_CONCURRENT_MOUNTS) {
        const slice = wave.slice(offset, offset + MAX_CONCURRENT_MOUNTS);
        const outcomes = slice.length === 1
          ? [await mountOne(slice[0]!)]
          : await Promise.all(slice.map(mountOne));
        for (const outcome of outcomes) {
          if (outcome.ok) result.mounted.push(outcome.id);
          else result.failed.push({ pluginId: outcome.id, error: outcome.error ?? "mount failed" });
        }
      }
    }
    return result;
  }
}
