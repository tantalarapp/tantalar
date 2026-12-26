import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { PluginManifest } from "@tantalar/contracts";
import type { PluginSet } from "./lifecycle.js";

// Explicit first-party credential grants. Never grant by environment prefix.
// Package verification reserves all dev.tantalar.* ids for Official packages.
const FIRST_PARTY_CREDENTIALS = {
  "dev.tantalar.plugin.metadata-tmdb-tvdb": { names: ["TANTALAR_SECRET_TMDB_API_KEY"], list: "", field: "" },
  "dev.tantalar.plugin.indexer-torznab-newznab": { names: ["TANTALAR_SECRET_INDEXER_API_KEY"], list: "", field: "" },
  "dev.tantalar.plugin.usenet-native": { names: [], list: "servers", field: "passwordEnv" },
  "dev.tantalar.plugin.webhook": { names: ["TANTALAR_WEBHOOK_API_KEY"], list: "targets", field: "secretEnvVar" },
} satisfies Record<string, { names: string[]; list: string; field: string }>;

/** Host-only credential selection; plugins cannot request arbitrary host env. */
export async function firstPartyPluginEnvironment(
  manifest: PluginManifest,
  manifestPath: string | undefined,
  pluginRoot: string,
  configuredPlugins: PluginSet,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  if (!Object.hasOwn(FIRST_PARTY_CREDENTIALS, manifest.id) || !manifestPath) return {};
  const root = await realpath(pluginRoot);
  const expected = resolve(root, "plugins", manifest.id.split(".").pop()!, "manifest.json");
  // Check the loaded manifest's real location, not a claimed id or configured alias.
  // A symlink outside the shipped directory receives no credential grant.
  if (await realpath(manifestPath) !== expected) return {};

  const grants = new Map<string, Set<string>>();
  for (const [id, grant] of Object.entries(FIRST_PARTY_CREDENTIALS)) {
    const names = new Set<string>(grant.names);
    const entries = configuredPlugins[id]?.config?.[grant.list];
    if (grant.field && Array.isArray(entries)) {
      for (const entry of entries) {
        if (entry && typeof entry === "object") {
          const name: unknown = entry[grant.field];
          if (typeof name === "string" && name) names.add(name);
        }
      }
    }
    grants.set(id, names);
  }

  const env: Record<string, string> = {};
  for (const name of grants.get(manifest.id)!) {
    // Dynamic references must not cross credential owners or inject runtime code.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
      || /^TANTALAR_SECRET_DATABASE_/i.test(name)
      || /^(NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|TANTALAR_PLUGIN_.*|TANTALAR_MANAGED_VPN)$/i.test(name)
      || [...grants].some(([id, names]) => id !== manifest.id && [...names].some(other => other.toUpperCase() === name.toUpperCase()))) {
      throw new Error(`Plugin ${manifest.id} cannot receive credential variable ${name}: reserved or assigned to another plugin`);
    }
    const value = environment[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
