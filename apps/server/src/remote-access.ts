/**
 * Private remote access gate.
 *
 * Each listener installs one root `onRequest` hook before any route, static
 * handler or WebSocket upgrade. Requests are classified only by the immediate
 * socket address against the host-managed `remote.proxies` list:
 *  - Control denies every registered proxy, whatever its class or target.
 *  - The Jellyfin and Emby listeners each accept only a proxy that is registered
 *    for them, only while `remote.<listener>.enabled` is true and the request
 *    names the public host of that listener. Missing forwarding headers never make a proxied request local.
 *  - A direct (unregistered) peer that names a public host is refused.
 * A forwarded client address is recorded for logs only, never for decisions.
 */
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { CLIENT_PROTOCOLS, normalizeIpAddress, type ClientProtocol, type RemotePolicy, type RemoteProxy } from "@tantalar/config";

export type RemoteListener = "control" | ClientProtocol;

export interface RemoteThrottleStatus {
  /** Number of client/account sign-in lockouts active right now for this listener. */
  activeLockouts: number;
  /** Last time a proxied sign-in was refused for rate limits (ISO time). */
  lastThrottledAt: string | null;
  /** Scope of the most recent throttle event. */
  lastScope: "proxy" | "account" | null;
}

export interface RemoteAccessStatus {
  enabled: boolean;
  publicUrl: string | null;
  /** Last request this process accepted from a registered proxy (ISO time). */
  lastRequestAt: string | null;
  /** Present when remote sign-in throttling is active or has occurred. */
  throttle?: RemoteThrottleStatus;
}

export interface ProxiedRequest {
  readonly proxy: RemoteProxy;
  /** One valid X-Forwarded-For address from the trusted proxy; null when unknown. */
  readonly client: string | null;
}

export interface SignInLimits {
  /** Sign-in attempts through one proxy, shared by all of its clients. */
  readonly proxyAttempts: number;
  readonly proxyWindowMs: number;
  /** Sign-in attempts for one account name through any proxy; success clears them. */
  readonly accountAttempts: number;
  readonly accountWindowMs: number;
  /** Bound on the number of tracked account names. */
  readonly maxAccounts: number;
}

export const DEFAULT_SIGN_IN_LIMITS: SignInLimits = {
  proxyAttempts: 30,
  proxyWindowMs: 60_000,
  accountAttempts: 5,
  accountWindowMs: 15 * 60_000,
  maxAccounts: 10_000,
};

export interface RemoteAccessOptions {
  now?: () => number;
  limits?: Partial<SignInLimits>;
  log?: { warn(details: Record<string, unknown>, message: string): void };
}

interface Window {
  start: number;
  count: number;
}

export type SignInDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** Host header value without a port, lowercased; null when absent or malformed. */
function hostnameOf(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    return new URL(`http://${value}`).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

/** One header value; null when repeated or a list; undefined when absent. */
function singleHeader(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.length === 1 && typeof value[0] === "string" && !value[0].includes(",") ? value[0].trim() : null;
  if (typeof value !== "string" || value.includes(",")) return null;
  return value.trim();
}

/** Host names that a proxied request may carry for one listener. */
function acceptedHosts(publicUrl: string | null): ReadonlySet<string> {
  if (!publicUrl) return new Set();
  const url = new URL(publicUrl);
  const host = url.host.toLowerCase();
  // A proxy may also send the default HTTPS port explicitly.
  return new Set(url.port ? [host] : [host, `${host}:443`]);
}

const accountKey = (username: string) => username.trim().toLowerCase().slice(0, 256);

export class RemoteAccess {
  private readonly proxies: ReadonlyMap<string, RemoteProxy>;
  private readonly requests = new WeakMap<object, ProxiedRequest>();
  private readonly now: () => number;
  private readonly limits: SignInLimits;
  private readonly log: RemoteAccessOptions["log"];
  private readonly publicHosts: ReadonlySet<string>;
  private readonly acceptedHosts: Readonly<Record<ClientProtocol, ReadonlySet<string>>>;
  private readonly proxyWindows = new Map<string, Window>();
  private readonly accountWindows = new Map<string, Window & { protocol: ClientProtocol }>();
  private readonly lastAccepted = new Map<ClientProtocol, number>();
  private readonly lastThrottled = new Map<ClientProtocol, { at: number; scope: "proxy" | "account" }>();

  constructor(readonly policy: RemotePolicy, options: RemoteAccessOptions = {}) {
    this.proxies = new Map(policy.proxies.map((proxy) => [proxy.address, proxy]));
    this.now = options.now ?? Date.now;
    this.limits = { ...DEFAULT_SIGN_IN_LIMITS, ...options.limits };
    this.log = options.log;
    this.publicHosts = new Set(CLIENT_PROTOCOLS.flatMap((protocol) => {
      const url = policy[protocol].publicUrl;
      return hostnameOf(url ? new URL(url).host : null) ?? [];
    }));
    this.acceptedHosts = { jellyfin: acceptedHosts(policy.jellyfin.publicUrl), emby: acceptedHosts(policy.emby.publicUrl) };
  }

  status(protocol: ClientProtocol): RemoteAccessStatus {
    const lastAccepted = this.lastAccepted.get(protocol);
    const throttle = this.throttleStatus(protocol);
    return {
      enabled: this.policy[protocol].enabled,
      publicUrl: this.policy[protocol].publicUrl,
      lastRequestAt: lastAccepted === undefined ? null : new Date(lastAccepted).toISOString(),
      ...(throttle.activeLockouts > 0 || throttle.lastThrottledAt !== null ? { throttle } : {}),
    };
  }

  /** Current remote sign-in throttle state for a listener, safe to expose in Control status. */
  throttleStatus(protocol: ClientProtocol): RemoteThrottleStatus {
    const now = this.now();
    let activeLockouts = 0;
    for (const [key, window] of this.accountWindows) {
      if (now - window.start >= this.limits.accountWindowMs) {
        this.accountWindows.delete(key);
        continue;
      }
      if (window.protocol === protocol && window.count >= this.limits.accountAttempts) {
        activeLockouts += 1;
      }
    }
    const last = this.lastThrottled.get(protocol);
    return {
      activeLockouts,
      lastThrottledAt: last ? new Date(last.at).toISOString() : null,
      lastScope: last?.scope ?? null,
    };
  }

  /** The accepted proxy of a request to a client listener; null for a direct request. */
  proxied(request: FastifyRequest): ProxiedRequest | null {
    return this.requests.get(request.raw) ?? null;
  }

  /** Public origin for discovery responses to a proxied request; null for a direct request. */
  publicOrigin(request: FastifyRequest): string | null {
    const target = this.proxied(request)?.proxy.target;
    return target && target !== "control" ? this.policy[target].publicUrl : null;
  }

  /** Install the root gate. Call before any other plugin, hook or route is registered. */
  install(app: FastifyInstance, listener: RemoteListener): void {
    app.addHook("onRequest", async (request, reply) => {
      if (this.refuse(request, listener)) {
        if (request.headers.upgrade !== undefined) {
          // A refused upgrade keeps no socket: the WebSocket plugin only closes the ones it accepted.
          const socket = request.raw.socket;
          reply.header("connection", "close");
          reply.raw.once("finish", () => socket?.destroy());
        }
        return reply.code(403).header("cache-control", "no-store").send({ error: "Forbidden" });
      }
    });
  }

  private refuse(request: FastifyRequest, listener: RemoteListener): boolean {
    if (!this.proxies.size && !this.publicHosts.size) return false;
    // Node can append an interface zone to a local IPv6 socket address.
    const address = request.raw.socket?.remoteAddress;
    const ip = normalizeIpAddress(address?.includes(":") ? address.split("%", 1)[0] : address);
    if (!ip) return true;
    const proxy = this.proxies.get(ip);
    if (!proxy) {
      const namesPublicHost = (value: unknown) => {
        const name = hostnameOf(value);
        return name !== null && this.publicHosts.has(name);
      };
      if (namesPublicHost(request.headers.host)) return true;
      // An absolute request target has its own authority, independent of Host.
      const target = request.raw.url ?? "";
      return /^https?:\/\//i.test(target) && namesPublicHost(URL.parse(target)?.host);
    }
    if (listener === "control") return true;
    if (proxy.target !== listener || !this.policy[listener].enabled) return true;
    const accepted = this.acceptedHosts[listener];
    const headers = request.headers;
    const host = typeof headers.host === "string" ? headers.host.toLowerCase() : "";
    if (!accepted.has(host)) return true;
    const forwardedHost = singleHeader(headers["x-forwarded-host"]);
    if (forwardedHost !== undefined && (forwardedHost === null || !accepted.has(forwardedHost.toLowerCase()))) return true;
    const forwardedProto = singleHeader(headers["x-forwarded-proto"]);
    if (forwardedProto !== undefined && forwardedProto?.toLowerCase() !== "https") return true;
    const forwardedFor = singleHeader(headers["x-forwarded-for"]);
    this.requests.set(request.raw, { proxy, client: forwardedFor ? normalizeIpAddress(forwardedFor) : null });
    this.lastAccepted.set(listener, this.now());
    return false;
  }

  /** Count one attempt in a fixed window; returns seconds to wait when the limit is reached. */
  private hit(map: Map<string, Window>, key: string, limit: number, windowMs: number, now: number): number | null {
    let window = map.get(key);
    if (window && now - window.start >= windowMs) {
      map.delete(key);
      window = undefined;
    }
    if (!window) {
      window = { start: now, count: 0 };
      map.set(key, window);
    }
    if (window.count >= limit) return Math.max(1, Math.ceil((window.start + windowMs - now) / 1000));
    window.count += 1;
    return null;
  }

  private boundAccounts(now: number): void {
    if (this.accountWindows.size < this.limits.maxAccounts) return;
    for (const [key, window] of this.accountWindows) {
      if (now - window.start >= this.limits.accountWindowMs) this.accountWindows.delete(key);
    }
    // Still full: drop the oldest entries (insertion order).
    for (const key of this.accountWindows.keys()) {
      if (this.accountWindows.size < this.limits.maxAccounts) break;
      this.accountWindows.delete(key);
    }
  }

  /** Key per-(proxy, forwarded client, account) so one remote client cannot lock out another viewer. */
  private clientAccountKey(proxied: ProxiedRequest, username: string): string {
    return `${proxied.proxy.address}|${proxied.client ?? "unknown"}|${accountKey(username)}`;
  }

  /**
   * Call before the password check. Direct requests are not throttled here.
   * Each proxied attempt counts at once, so concurrent attempts are bounded
   * before any Argon2 work starts.
   */
  beginSignIn(request: FastifyRequest, username: string): SignInDecision {
    const proxied = this.proxied(request);
    if (!proxied) return { allowed: true };
    const now = this.now();
    const proxyWait = this.hit(this.proxyWindows, proxied.proxy.address, this.limits.proxyAttempts, this.limits.proxyWindowMs, now);
    if (proxyWait !== null) return this.throttled(proxied, "proxy", proxyWait, now);
    const key = this.clientAccountKey(proxied, username);
    if (!this.accountWindows.has(key)) this.boundAccounts(now);
    const protocol: ClientProtocol = proxied.proxy.target === "emby" ? "emby" : "jellyfin";
    let window = this.accountWindows.get(key);
    if (window && now - window.start >= this.limits.accountWindowMs) {
      this.accountWindows.delete(key);
      window = undefined;
    }
    if (!window) {
      window = { start: now, count: 0, protocol };
      this.accountWindows.set(key, window);
    }
    if (window.count >= this.limits.accountAttempts) {
      const accountWait = Math.max(1, Math.ceil((window.start + this.limits.accountWindowMs - now) / 1000));
      return this.throttled(proxied, "account", accountWait, now);
    }
    window.count += 1;
    return { allowed: true };
  }

  /** A successful proxied sign-in clears that client + account's attempts. */
  finishSignIn(request: FastifyRequest, username: string, success: boolean): void {
    const proxied = this.proxied(request);
    if (success && proxied) this.accountWindows.delete(this.clientAccountKey(proxied, username));
  }

  private throttled(proxied: ProxiedRequest, scope: "proxy" | "account", retryAfterSeconds: number, now: number): SignInDecision {
    if (proxied.proxy.target !== "control") {
      this.lastThrottled.set(proxied.proxy.target, { at: now, scope });
    }
    this.log?.warn({ scope, peer: proxied.proxy.address, client: proxied.client ?? "unknown" }, "remote sign-in throttled");
    return { allowed: false, retryAfterSeconds };
  }
}

function ipv4FromHexLittleEndian(hex: string): string | null {
  if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return null;
  const value = parseInt(hex, 16);
  return [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255].join(".");
}

const ipv4ToInt = (ip: string) => ip.split(".").reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
const intToIpv4 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");

/**
 * Gateway addresses of this host's networks, used only to refuse proxy entries:
 *  - IPv4 and IPv6 default-route gateways from /proc (Linux);
 *  - the first host address of each attached IPv4 network, which Docker gives
 *    to the bridge gateway, including on internal bridges.
 * An unreadable source adds nothing.
 */
export function hostGatewayAddresses(sources: {
  route?: string;
  ipv6Route?: string;
  interfaces?: ReturnType<typeof networkInterfaces>;
} = {}): string[] {
  const read = (path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  const out = new Set<string>();
  for (const line of (sources.route ?? read("/proc/net/route")).split("\n").slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination !== "00000000" || !gateway || gateway === "00000000") continue;
    const ip = ipv4FromHexLittleEndian(gateway);
    if (ip) out.add(ip);
  }
  for (const line of (sources.ipv6Route ?? read("/proc/net/ipv6_route")).split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 5 || !/^0{32}$/.test(fields[0]!) || fields[1] !== "00" || !/^[0-9a-f]{32}$/i.test(fields[4]!)) continue;
    const ip = normalizeIpAddress(fields[4]!.match(/.{4}/g)!.join(":"));
    if (ip && ip !== "::") out.add(ip);
  }
  for (const addresses of Object.values(sources.interfaces ?? networkInterfaces())) {
    for (const entry of addresses ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const mask = ipv4ToInt(entry.netmask);
      if (mask === 0 || ((~mask) >>> 0) < 3) continue; // skip /0, /31 and /32
      out.add(intToIpv4((((ipv4ToInt(entry.address) & mask) >>> 0) + 1) >>> 0));
    }
  }
  return [...out];
}
