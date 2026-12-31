/**
 * Layered YAML configuration per ADR-0010.
 *
 * Order (lowest to highest precedence):
 *   defaults (built-in) -> profile file -> host file -> CLI flag overrides.
 *
 * Rules (locked):
 *  - Later layers override earlier by deep merge; plain lists replace.
 *  - A list key ending in "+" appends instead of replacing.
 *  - Environment variables supply secrets only: TANTALAR_SECRET_*.
 *  - dumpConfig() prints the effective tree with secrets redacted; the dumped
 *    output must be valid as an input layer.
 *  - Unknown keys warn, never silently pass; boot still succeeds.
 */
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export interface ConfigWarning {
  readonly layer: string;
  readonly message: string;
}

export interface LoadedConfig {
  readonly config: Record<string, unknown>;
  readonly warnings: readonly ConfigWarning[];
}

type Json = Record<string, unknown>;

export const DEFAULT_CONFIG: Json = {
  server: {
    host: "127.0.0.1",
    port: 8790, // default surface port; in containers, TANTALAR_PORT sets the port only when creating a new starter config
  },
  // Jellyfin-compatible client listener. Off by default; when
  // enabled it opens a second port. An empty host inherits server.host.
  jellyfin: {
    enabled: false,
    host: "",
    port: 8096,
    serverName: "Tantalar",
    // The official Android TV app refuses a server below 10.11, Findroid one below 12.
    reportedVersion: "12.4.0",
  },
  // Emby-compatible client listener: the same library for apps made for Emby,
  // on its own port. Off by default. An empty host inherits server.host.
  emby: {
    enabled: false,
    host: "",
    port: 8097,
    serverName: "Tantalar",
    // The stable Emby release whose answers this listener was compared with.
    reportedVersion: "4.10.3.0",
  },
  database: {
    dialect: "sqlite", // "sqlite" | "postgres"
    sqlite: {
      path: "./data/tantalar.db",
    },
    // postgres: { url } supplied via TANTALAR_SECRET_DATABASE_POSTGRES_URL
  },
  logging: {
    level: "info",
  },
  auth: {
    sessionTtlSeconds: 60 * 60 * 24 * 7,
    csrfCookie: "tantalar_csrf",
  },
  plugins: {
    // Standard install: the first-party modules below mount
    // by default so the required capabilities exist. Every first-party module
    // speaks the public capability contract (ADR-0006); none link core.
    // Paths resolve relative to the process working directory (repo root or
    // /app in the container image).
    set: {
      "dev.tantalar.plugin.fixture-indexer": { enabled: true, manifestPath: "plugins/fixture-indexer/manifest.json" },
      "dev.tantalar.plugin.fixture-tracker": { enabled: false, manifestPath: "plugins/fixture-tracker/manifest.json" },
      "dev.tantalar.plugin.fixture-download-client": { enabled: true, manifestPath: "plugins/fixture-download-client/manifest.json" },
      "dev.tantalar.plugin.usenet-native": {
        enabled: true,
        manifestPath: "plugins/usenet-native/manifest.json",
        config: { downloadRoots: [] },
      },
      "dev.tantalar.plugin.torrent-native": {
        enabled: true,
        manifestPath: "plugins/torrent-native/manifest.json",
        config: { downloadRoots: [], trackerMode: "public" },
      },
      "dev.tantalar.plugin.library": { enabled: true, manifestPath: "plugins/library/manifest.json" },
      "dev.tantalar.plugin.metadata-tmdb-tvdb": { enabled: true, manifestPath: "plugins/metadata-tmdb-tvdb/manifest.json" },
      "dev.tantalar.plugin.movies": { enabled: true, manifestPath: "plugins/movies/manifest.json" },
      "dev.tantalar.plugin.series": { enabled: true, manifestPath: "plugins/series/manifest.json" },
      "dev.tantalar.plugin.serving": { enabled: true, manifestPath: "plugins/serving/manifest.json" },
      "dev.tantalar.plugin.vpn-manager": { enabled: true, manifestPath: "plugins/vpn-manager/manifest.json" },
    } as Json,
    // Readiness gate: these capabilities MUST have live
    // providers before /readyz reports ready. Mount completion alone is not
    // capability readiness.
    requiredCapabilities: [
      "dev.tantalar.capability.indexer",
      "dev.tantalar.capability.importer",
      "dev.tantalar.capability.metadata-provider",
    ] as unknown as Json,
    restart: {
      initialBackoffMs: 500,
      maxBackoffMs: 30000,
      backoffMultiplier: 2,
      windowMs: 60_000,
      maxRestartsInWindow: 5,
    },
  },
  scheduler: {
    tickMs: 1000,
  },
  // Visual Flows host policy. Set only in YAML layers
  // or the TANTALAR_FLOWS_* environment variables; the web UI never changes
  // it. Secure defaults: no custom HTTP hosts and no custom scripts.
  flows: {
    http: {
      allowHosts: [] as unknown as Json, // exact host names, IP addresses or CIDR blocks
    },
    scripts: {
      enabled: false,
      dir: "/config/scripts",
    },
  },
};

// Documented opt-in sections are part of validation without becoming defaults.
const OPTIONAL_CONFIG_SCHEMA: Json = {
  database: { postgres: { url: "" } },
  mcp: {
    http: {
      enabled: true,
      bind: "",
      port: 0,
      tlsViaProxy: false,
      clientEndpoint: "",
    },
    mutatingToolsEnabled: false,
    limits: {
      timeoutMs: 0,
      maxResultBytes: 0,
      rateLimitPerMinute: 0,
    },
  },
  // Private remote access (host layers only). Absent means no remote access.
  // resolveRemotePolicy() validates it strictly and refuses to boot on error.
  remote: {
    proxies: [] as unknown as Json,
    jellyfin: { enabled: false, publicUrl: "" },
    emby: { enabled: false, publicUrl: "" },
    control: { enabled: false, publicUrl: "" },
  },
};

function isPlainObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep merge; lists replace unless the key ends in "+". */
export function deepMerge<T extends Json>(base: T, override: Json): Json {
  const out: Json = { ...base };
  for (const [rawKey, value] of Object.entries(override)) {
    const append = rawKey.endsWith("+");
    const key = append ? rawKey.slice(0, -1) : rawKey;
    const existing = out[key];
    if (append && Array.isArray(existing) && Array.isArray(value)) {
      out[key] = [...existing, ...value];
    } else if (isPlainObject(existing) && isPlainObject(value)) {
      out[key] = deepMerge(existing, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Collect dotted paths of keys in `obj` not present in the schema tree. */
export function unknownKeys(obj: Json, schema: Json, prefix = ""): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!(key in schema)) {
      out.push(path);
    } else if (isPlainObject(value) && isPlainObject(schema[key])) {
      out.push(...unknownKeys(value, schema[key] as Json, path));
    }
  }
  return out;
}

/** Recursively redact any key matching the secret patterns. */
const SECRET_KEY_RE = /secret|passwd|password|passphrase|passkey|credential|token|api[_-]?key|private[_-]?key|preshared[_-]?key|psk|bearer|authorization|session[_-]?id|(?<!csrf)cookie/i;
/** Short names that are also normal section names: these hide a value, not a section. */
const SECRET_VALUE_KEY_RE = /^(pass|pwd|key|auth)$/i;

/** Remove sign-in data from an address, such as postgres://user:password@host or ?password=. */
const redactAddress = (value: string): string => value
  .replace(/:\/\/[^\s/?#]*@/g, "://[REDACTED]@")
  .replace(/(?<![a-z0-9])(password|passwd|passphrase|passkey|pass|pwd|psk|token|secret|(?:api|auth|private|preshared)[_-]?key|key|auth|authorization|bearer|cookie|session[_-]?id)=[^&\s]+/gi, "$1=[REDACTED]");

/** Webhook services put the key in the path or in the query, so only the host of a target stays. */
const redactTarget = (target: unknown): unknown => isPlainObject(target) && typeof target["url"] === "string"
  ? { ...target, url: /^https?:\/\/[^\s/?#@]+(?=[/?#]|$)/i.exec(target["url"])?.[0].concat("/[REDACTED]") ?? "[REDACTED]" } : target;

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (isPlainObject(value)) {
    const out: Json = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) || (SECRET_VALUE_KEY_RE.test(k) && !isPlainObject(v)) ? "[REDACTED]"
        : redact(k === "targets" && Array.isArray(v) ? v.map(redactTarget) : v);
    }
    return out;
  }
  return typeof value === "string" ? redactAddress(value) : value;
}

function readLayer(file: string, layer: string, warnings: ConfigWarning[]): Json {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    warnings.push({ layer, message: `cannot read ${file}: ${(err as Error).message}` });
    return {};
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (err) {
    warnings.push({ layer, message: `invalid YAML in ${file}: ${(err as Error).message}` });
    return {};
  }
  if (parsed === undefined || parsed === null) return {};
  if (!isPlainObject(parsed)) {
    warnings.push({ layer, message: `${file}: top level must be a mapping` });
    return {};
  }
  return parsed;
}

function applyEnvSecrets(config: Json, env: NodeJS.ProcessEnv): void {
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("TANTALAR_SECRET_") || value === undefined) continue;
    // TANTALAR_SECRET_DATABASE__POSTGRES__URL -> database.postgres.url
    const segments = name
      .slice("TANTALAR_SECRET_".length)
      .split("__")
      .map((seg) => seg.toLowerCase());
    let cursor: Json = config;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i] as string;
      if (!isPlainObject(cursor[seg])) cursor[seg] = {};
      cursor = cursor[seg] as Json;
    }
    // Store { value, secret: true } so dumps redact even non-secret key names.
    cursor[segments[segments.length - 1] as string] = { value, secret: true };
  }
}

export interface LoadOptions {
  readonly baseConfig?: Json;
  readonly profileFile?: string;
  readonly hostFile?: string;
  readonly cliOverrides?: Json;
  readonly env?: NodeJS.ProcessEnv;
}

export function loadConfig(options: LoadOptions = {}): LoadedConfig {
  const warnings: ConfigWarning[] = [];
  let config = deepMerge(structuredClone(DEFAULT_CONFIG), options.baseConfig ?? {});

  const layers: Array<[string, string | undefined]> = [
    ["profile", options.profileFile],
    ["host", options.hostFile],
  ];
  for (const [layer, file] of layers) {
    if (!file) continue;
    const parsed = readLayer(file, layer, warnings);
    for (const key of unknownKeys(parsed, deepMerge(config, OPTIONAL_CONFIG_SCHEMA))) {
      warnings.push({ layer, message: `unknown config key: ${key}` });
    }
    config = deepMerge(config, parsed);
  }

  if (options.cliOverrides) {
    for (const key of unknownKeys(options.cliOverrides, deepMerge(config, OPTIONAL_CONFIG_SCHEMA))) {
      warnings.push({ layer: "cli", message: `unknown config key: ${key}` });
    }
    config = deepMerge(config, options.cliOverrides);
  }

  applyEnvSecrets(config, options.env ?? process.env);
  applyFlowsEnv(config, options.env ?? process.env, warnings);
  // Warn about flows policy entries that the fail-closed resolver drops.
  resolveFlowsPolicy(config, warnings);

  return { config, warnings };
}

/**
 * Flows host-policy environment overrides (non-secret, highest precedence):
 *  - TANTALAR_FLOWS_HTTP_ALLOW_HOSTS: comma-separated hosts or CIDR blocks;
 *  - TANTALAR_FLOWS_SCRIPTS_ENABLED: "true" enables; any other value disables;
 *  - TANTALAR_FLOWS_SCRIPTS_DIR: absolute scripts directory.
 */
function applyFlowsEnv(config: Json, env: NodeJS.ProcessEnv, warnings: ConfigWarning[]): void {
  const hosts = env["TANTALAR_FLOWS_HTTP_ALLOW_HOSTS"];
  const enabled = env["TANTALAR_FLOWS_SCRIPTS_ENABLED"];
  const dir = env["TANTALAR_FLOWS_SCRIPTS_DIR"];
  if (hosts === undefined && enabled === undefined && dir === undefined) return;
  const flows = isPlainObject(config["flows"]) ? config["flows"] : (config["flows"] = {});
  if (hosts !== undefined) {
    const http = isPlainObject(flows["http"]) ? flows["http"] : (flows["http"] = {});
    http["allowHosts"] = hosts.split(",").map((host) => host.trim()).filter(Boolean);
  }
  if (enabled !== undefined || dir !== undefined) {
    const scripts = isPlainObject(flows["scripts"]) ? flows["scripts"] : (flows["scripts"] = {});
    if (enabled !== undefined) {
      // Fail closed: only the exact text "true" enables scripts; any other
      // value disables them, even when a YAML layer enabled them.
      scripts["enabled"] = enabled === "true";
      if (enabled !== "true" && enabled !== "false") {
        warnings.push({ layer: "env", message: "TANTALAR_FLOWS_SCRIPTS_ENABLED must be true or false; scripts disabled" });
      }
    }
    if (dir !== undefined) scripts["dir"] = dir;
  }
}

export interface FlowsPolicy {
  readonly http: { readonly allowHosts: readonly string[] };
  readonly scripts: { readonly enabled: boolean; readonly dir: string };
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Normalize one `flows.http.allowHosts` entry, or explain why it is invalid.
 * Valid entries are an exact DNS host name (no wildcard, scheme, port or
 * path), an IPv4 or IPv6 address (an IPv6 address may be in brackets), or an
 * IPv4/IPv6 CIDR block with an in-range prefix and no brackets.
 */
export function parseFlowsAllowHost(raw: unknown): { ok: true; entry: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") return { ok: false, reason: "must be a string" };
  const text = raw.trim().toLowerCase();
  if (!text) return { ok: false, reason: "is empty" };
  if (text.includes("*")) return { ok: false, reason: "wildcards are not supported; list each host name" };
  if (text.includes("%")) return { ok: false, reason: "scoped IPv6 addresses (with '%') are not supported" };
  if (text.includes("://") || (text.includes("/") && !/^[0-9a-f.:]+\/\d{1,3}$/.test(text))) {
    return { ok: false, reason: "must be a host name, IP address or CIDR block (no scheme, path, or brackets in a CIDR block)" };
  }
  const slash = text.indexOf("/");
  if (slash >= 0) {
    const address = text.slice(0, slash);
    const prefix = Number(text.slice(slash + 1));
    const family = isIP(address);
    if (!family) return { ok: false, reason: "CIDR block must start with a plain IPv4 or IPv6 address" };
    const max = family === 4 ? 32 : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) return { ok: false, reason: `CIDR prefix must be 0 to ${max}` };
    return { ok: true, entry: `${address}/${prefix}` };
  }
  const bracketed = /^\[([^\]]+)\]$/.exec(text);
  if (bracketed) {
    return isIP(bracketed[1]!) === 6 ? { ok: true, entry: bracketed[1]! } : { ok: false, reason: "brackets must enclose an IPv6 address" };
  }
  if (isIP(text)) return { ok: true, entry: text };
  if (text.includes(":")) return { ok: false, reason: "must not contain a port" };
  const name = text.endsWith(".") ? text.slice(0, -1) : text;
  if (name.length > 253 || !name.split(".").every((label) => HOST_LABEL_RE.test(label))) {
    return { ok: false, reason: "is not a valid host name" };
  }
  // All-numeric dotted names are malformed IPv4 addresses, not host names.
  if (/^[0-9.]+$/.test(name)) return { ok: false, reason: "is not a valid IPv4 address" };
  return { ok: true, entry: name };
}

/**
 * Typed, fail-closed view of the `flows` section. Malformed values fall back
 * to the secure default: an invalid allowlist entry is dropped (with a
 * warning when `warnings` is given), a non-boolean `scripts.enabled`
 * disables scripts, and a relative or malformed `dir` disables scripts.
 */
export function resolveFlowsPolicy(config: Json, warnings?: ConfigWarning[]): FlowsPolicy {
  const flows = isPlainObject(config["flows"]) ? config["flows"] : {};
  const http = isPlainObject(flows["http"]) ? flows["http"] : {};
  const scripts = isPlainObject(flows["scripts"]) ? flows["scripts"] : {};
  const rawHosts = Array.isArray(http["allowHosts"]) ? http["allowHosts"] : [];
  if (http["allowHosts"] !== undefined && !Array.isArray(http["allowHosts"])) {
    warnings?.push({ layer: "flows", message: "flows.http.allowHosts must be a list; custom HTTP is disabled" });
  }
  const allowHosts: string[] = [];
  for (const raw of rawHosts) {
    const parsed = parseFlowsAllowHost(raw);
    if (!parsed.ok) {
      warnings?.push({ layer: "flows", message: `flows.http.allowHosts entry ${JSON.stringify(String(raw)).slice(0, 200)} ${parsed.reason}; the entry is ignored` });
      continue;
    }
    if (!allowHosts.includes(parsed.entry)) allowHosts.push(parsed.entry);
  }
  const dir = typeof scripts["dir"] === "string" ? scripts["dir"] : "";
  const dirOk = dir.startsWith("/") && !dir.includes("\0") && !dir.split("/").includes("..");
  if (scripts["enabled"] === true && !dirOk) {
    warnings?.push({ layer: "flows", message: "flows.scripts.dir must be an absolute path without '..'; custom scripts are disabled" });
  }
  return {
    http: { allowHosts },
    scripts: { enabled: scripts["enabled"] === true && dirOk, dir: dirOk ? dir : "/config/scripts" },
  };
}

/** The API that a client listener speaks. Each one has its own port, settings and device tokens. */
export type ClientProtocol = "jellyfin" | "emby";
export const CLIENT_PROTOCOLS: readonly ClientProtocol[] = ["jellyfin", "emby"];

export interface ClientListenerSettings {
  enabled: boolean;
  host: string;
  port: number;
  serverName: string;
  reportedVersion: string;
}

/** Effective settings of a client listener; an empty host inherits server.host. */
export function clientListenerSettings(config: Json, protocol: ClientProtocol): ClientListenerSettings {
  const section = isPlainObject(config[protocol]) ? config[protocol] : {};
  const defaults = DEFAULT_CONFIG[protocol] as Json;
  const server = isPlainObject(config["server"]) ? config["server"] : {};
  const text = (value: unknown, fallback: unknown) =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : String(fallback);
  const port = Number(section["port"] ?? defaults["port"]);
  return {
    enabled: section["enabled"] === true,
    host: text(section["host"], text(server["host"], (DEFAULT_CONFIG["server"] as Json)["host"])),
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : Number(defaults["port"]),
    serverName: text(section["serverName"], defaults["serverName"]),
    reportedVersion: text(section["reportedVersion"], defaults["reportedVersion"]),
  };
}

export type RemoteProxyClass = "lan" | "remote";
export type RemoteProxyTarget = ClientProtocol | "control";

export interface RemoteProxy {
  /** Normalised IP address: IPv4-mapped IPv6 becomes dotted IPv4. */
  readonly address: string;
  readonly class: RemoteProxyClass;
  readonly target: RemoteProxyTarget;
}

export interface RemoteRoute {
  readonly enabled: boolean;
  /** HTTPS origin without a trailing slash, for example https://media.example.test. */
  readonly publicUrl: string | null;
}

export interface RemotePolicy {
  readonly proxies: readonly RemoteProxy[];
  readonly jellyfin: RemoteRoute;
  readonly emby: RemoteRoute;
  /** Reserved for private administration; always off. */
  readonly control: { readonly enabled: false; readonly publicUrl: null };
}

export const DISABLED_REMOTE_POLICY: RemotePolicy = Object.freeze({
  proxies: Object.freeze([]) as readonly RemoteProxy[],
  jellyfin: Object.freeze({ enabled: false, publicUrl: null }),
  emby: Object.freeze({ enabled: false, publicUrl: null }),
  control: Object.freeze({ enabled: false as const, publicUrl: null }),
});

/** The remote section is invalid. Boot must stop: a dropped entry would turn proxy traffic into local traffic. */
export class RemoteConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid remote configuration: ${problems.join("; ")}`);
    this.name = "RemoteConfigError";
  }
}

/**
 * Canonical text form of an IP address, or null when `raw` is not one.
 * IPv4-mapped IPv6 (`::ffff:10.0.0.5`, `::ffff:a00:5`) becomes `10.0.0.5`.
 * Zone indexes (`%eth0`) are not accepted.
 */
export function normalizeIpAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().toLowerCase();
  if (text.includes("%")) return null;
  const family = isIP(text);
  if (family === 4) return text;
  if (family !== 6) return null;
  const canonical = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped) {
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return canonical;
}

const REMOTE_KEYS = ["proxies", ...CLIENT_PROTOCOLS, "control"];
const PROXY_KEYS = ["address", "class", "target"];
const ROUTE_KEYS = ["enabled", "publicUrl"];

function strictKeys(value: Json, allowed: readonly string[], path: string, problems: string[]): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) problems.push(`${path}.${key} is not a known setting`);
}

/** Absolute HTTPS origin with an optional port; no credentials, path, query or fragment. */
export function parseRemotePublicUrl(raw: unknown): { ok: true; origin: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, reason: "must be an absolute HTTPS URL" };
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "must be an absolute HTTPS URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "must use https" };
  if (url.username || url.password || text.includes("@")) return { ok: false, reason: "must not contain credentials" };
  if (!/^https:\/\/[^/?#\\]+\/?$/i.test(text)) return { ok: false, reason: "must not contain a path, query or fragment" };
  if (!url.hostname || url.hostname.includes("*")) return { ok: false, reason: "must name one host" };
  return { ok: true, origin: url.origin };
}

function isLoopback(ip: string): boolean {
  return ip === "::1" || (isIP(ip) === 4 && ip.startsWith("127."));
}

function isWildcard(ip: string): boolean {
  return ip === "0.0.0.0" || ip === "::";
}

export interface RemotePolicyOptions {
  /** Gateway addresses of this host's networks (for example the Docker bridge gateway). */
  readonly gateways?: readonly string[];
  /**
   * TANTALAR_PLAYBACK_PROXY_IP from a deployment overlay. When it is set, it
   * must equal the address of a configured `remote` proxy for playback, so a
   * reset or mistyped configuration cannot make that proxy a local client.
   */
  readonly expectedPlaybackProxy?: string;
}

/**
 * Validated, typed view of the `remote` section. It throws RemoteConfigError
 * for any problem instead of dropping an entry, so a registered proxy can
 * never be treated as a direct local client. An absent section disables
 * remote access.
 */
export function resolveRemotePolicy(config: Json, options: RemotePolicyOptions = {}): RemotePolicy {
  const section = config["remote"];
  const expected = options.expectedPlaybackProxy;
  if (section === undefined) {
    if (expected !== undefined) throw new RemoteConfigError(["TANTALAR_PLAYBACK_PROXY_IP is set but the remote section is missing"]);
    return DISABLED_REMOTE_POLICY;
  }
  const problems: string[] = [];
  if (!isPlainObject(section)) throw new RemoteConfigError(["remote must be a mapping"]);
  strictKeys(section, REMOTE_KEYS, "remote", problems);

  const gateways = new Set((options.gateways ?? []).map(normalizeIpAddress).filter((ip): ip is string => ip !== null));
  const proxies: RemoteProxy[] = [];
  const rawProxies = section["proxies"] === undefined ? [] : section["proxies"];
  if (!Array.isArray(rawProxies)) {
    problems.push("remote.proxies must be a list");
  } else {
    rawProxies.forEach((entry: unknown, index: number) => {
      const path = `remote.proxies[${index}]`;
      if (!isPlainObject(entry)) {
        problems.push(`${path} must be a mapping with address, class and target`);
        return;
      }
      strictKeys(entry, PROXY_KEYS, path, problems);
      const rawIp = entry["address"];
      const ip = typeof rawIp === "string" && rawIp.includes("/") ? null : normalizeIpAddress(rawIp);
      if (typeof rawIp === "string" && rawIp.includes("/")) problems.push(`${path}.address must be one address, not a subnet`);
      else if (!ip) problems.push(`${path}.address must be one IPv4 or IPv6 address`);
      else if (isWildcard(ip)) problems.push(`${path}.address must not be a wildcard address`);
      else if (isLoopback(ip)) problems.push(`${path}.address must not be a loopback address`);
      // A link-local socket includes an interface zone. An unzoned entry cannot identify that peer.
      else if (/^fe[89ab][0-9a-f]:/.test(ip)) problems.push(`${path}.address must not be an IPv6 link-local address`);
      else if (gateways.has(ip)) problems.push(`${path}.address must not be a network gateway address`);
      else if (proxies.some((proxy) => proxy.address === ip)) problems.push(`${path}.address duplicates another proxy`);
      const cls = entry["class"];
      const target = entry["target"];
      if (cls !== "lan" && cls !== "remote") problems.push(`${path}.class must be lan or remote`);
      const knownTarget = target === "jellyfin" || target === "emby" || target === "control";
      if (!knownTarget) problems.push(`${path}.target must be jellyfin, emby or control`);
      if (ip && !proxies.some((proxy) => proxy.address === ip) && (cls === "lan" || cls === "remote") && knownTarget) {
        proxies.push(Object.freeze({ address: ip, class: cls, target }));
      }
    });
  }

  if (expected !== undefined) {
    const address = normalizeIpAddress(expected);
    if (!address) problems.push("TANTALAR_PLAYBACK_PROXY_IP must be one IP address");
    else if (!proxies.some((proxy) => proxy.address === address && proxy.class === "remote" && proxy.target !== "control")) {
      problems.push("TANTALAR_PLAYBACK_PROXY_IP must match a remote.proxies entry with class remote and target jellyfin or emby");
    }
  }

  const route = (name: RemoteProxyTarget): Json => {
    const value = section[name] ?? {};
    if (!isPlainObject(value)) {
      problems.push(`remote.${name} must be a mapping`);
      return {};
    }
    strictKeys(value, ROUTE_KEYS, `remote.${name}`, problems);
    if (value["enabled"] !== undefined && typeof value["enabled"] !== "boolean") problems.push(`remote.${name}.enabled must be true or false`);
    if (value["publicUrl"] !== undefined && typeof value["publicUrl"] !== "string") problems.push(`remote.${name}.publicUrl must be text`);
    return value;
  };

  const playbackRoute = (name: ClientProtocol): RemoteRoute => {
    const value = route(name);
    const enabled = value["enabled"] === true;
    const rawUrl = typeof value["publicUrl"] === "string" ? value["publicUrl"].trim() : "";
    let publicUrl: string | null = null;
    if (rawUrl !== "" || enabled) {
      const parsed = parseRemotePublicUrl(rawUrl);
      if (parsed.ok) publicUrl = parsed.origin;
      else problems.push(`remote.${name}.publicUrl ${parsed.reason}`);
    }
    if (enabled) {
      if (clientListenerSettings(config, name).enabled !== true) problems.push(`remote.${name}.enabled requires ${name}.enabled`);
      if (!proxies.some((proxy) => proxy.target === name)) problems.push(`remote.${name}.enabled requires a proxy with target ${name}`);
    }
    return Object.freeze({ enabled, publicUrl });
  };
  const jellyfin = playbackRoute("jellyfin");
  const emby = playbackRoute("emby");

  const control = route("control");
  if (control["enabled"] === true) problems.push("remote.control.enabled is reserved and must stay false");
  if (typeof control["publicUrl"] === "string" && control["publicUrl"].trim() !== "") problems.push("remote.control.publicUrl is reserved and must stay empty");

  if (problems.length) throw new RemoteConfigError(problems);
  return Object.freeze({
    proxies: Object.freeze(proxies),
    jellyfin,
    emby,
    control: DISABLED_REMOTE_POLICY.control,
  });
}

/** Copy of `config` with proxy addresses and remote addresses masked, for diagnostic output. */
export function redactRemoteNetwork(config: Json): Json {
  const remote = config["remote"];
  if (!isPlainObject(remote)) return config;
  const mask = (value: unknown) => (typeof value === "string" && value !== "" ? "[REDACTED]" : value);
  const masked: Json = { ...remote };
  if (Array.isArray(remote["proxies"])) {
    masked["proxies"] = remote["proxies"].map((entry: unknown) => (isPlainObject(entry) ? { ...entry, address: mask(entry["address"]) } : "[REDACTED]"));
  }
  for (const name of [...CLIENT_PROTOCOLS, "control"]) {
    const route = remote[name];
    if (isPlainObject(route)) masked[name] = { ...route, publicUrl: mask(route["publicUrl"]) };
  }
  return { ...config, remote: masked };
}

/** Effective config as YAML with secrets redacted; valid as an input layer. */
export function dumpConfig(config: Json): string {
  // Mask env-secret wrappers ({value, secret:true}) BEFORE unwrapping: after
  // unsecret() the marker is gone and the value would leak into the dump.
  const masked = redact(maskSecretValues(config)) as Json;
  return stringifyYaml(unsecret(masked)).trimEnd() + "\n";
}

/** Replace secret-wrapper values with [REDACTED]. */
function maskSecretValues(config: Json): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(config)) {
    if (isPlainObject(value) && value["secret"] === true && "value" in value) {
      out[key] = "[REDACTED]";
    } else if (isPlainObject(value)) {
      out[key] = maskSecretValues(value);
    } else {
      out[key] = value as Json;
    }
  }
  return out;
}

/**
 * Env-supplied secrets are stored as { value, secret: true } wrappers.
 * unsecret() resolves them for runtime use; dumpConfig replaces them with
 * [REDACTED] so the plaintext never reaches the dumped layer.
 */
export function unsecret(config: Json): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(config)) {
    if (isPlainObject(value) && value["secret"] === true && "value" in value) {
      out[key] = value["value"];
    } else if (isPlainObject(value)) {
      out[key] = unsecret(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Parse a dumped (redacted) config back — proves round-trip validity. */
export function parseConfigYaml(text: string): Json {
  const parsed = parseYaml(text);
  if (!isPlainObject(parsed)) throw new Error("config text must be a mapping");
  return parsed;
}
