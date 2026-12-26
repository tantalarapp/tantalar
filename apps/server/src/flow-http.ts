/**
 * Guarded outbound HTTP executor for `action.http`.
 *
 * - The rendered URL is checked again against `flows.http.allowHosts`.
 * - DNS is resolved once. Every returned address is validated. The socket is
 *   pinned to a validated address through a custom `lookup`, so a second DNS
 *   answer cannot rebind the connection. `Host` and TLS SNI keep the name.
 * - Cloud metadata, link-local, unspecified, multicast and reserved
 *   addresses are always refused. Loopback is refused unless the URL names a
 *   loopback IP that a loopback allowlist entry covers, or names `localhost`
 *   and `localhost` is allowlisted.
 * - Redirects are never followed. Request and response bodies are capped.
 * - Secret header values are resolved at request time only and are redacted
 *   from every output and error text.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { FLOW_HTTP_METHODS, isCredentialQueryParam, isReservedHttpHeaderName } from "@tantalar/contracts";
import type { FlowsPolicy } from "@tantalar/config";
import { hostAllowed } from "./flows.js";
import type { FlowActionContext, FlowHttpRequest, HttpActionExecutor } from "./flow-engine.js";

export const FLOW_HTTP_LIMITS = {
  maxRequestBytes: 64 * 1024,
  maxResponseBytes: 64 * 1024,
  /** Characters of the response body kept in the step output. */
  previewChars: 4096,
} as const;

const MAX_SECRET_LENGTH = 8192;

/** `store:<name>` references read this SecretStore owner (the flows plugin id). */
export const FLOW_SECRET_OWNER = "dev.tantalar.plugin.flows";

export interface FlowSecretSource {
  get(owner: string, ref: string): Promise<string | null>;
}

export interface FlowDnsAddress {
  address: string;
  family: number;
}

/** Resolve every address of a host name once (default: `dns.lookup(..., { all: true })`). */
export type FlowDnsLookup = (hostname: string) => Promise<FlowDnsAddress[]>;

export interface GuardedHttpExecutorOptions {
  policy: FlowsPolicy;
  secrets?: FlowSecretSource;
  env?: NodeJS.ProcessEnv;
  lookup?: FlowDnsLookup;
  limits?: Partial<{ maxRequestBytes: number; maxResponseBytes: number; previewChars: number }>;
}

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const REDACTED = "[REDACTED]";
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// ---- Address classification ---------------------------------------------

/** Eight 16-bit words of an IPv6 address, or null when it is not one. */
function ipv6Words(address: string): number[] | null {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    if (isIP(dotted[2]!) !== 4) return null;
    const bytes = dotted[2]!.split(".").map(Number);
    tail.push((bytes[0]! << 8) | bytes[1]!, (bytes[2]! << 8) | bytes[3]!);
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string | undefined) => (part ? part.split(":") : []).map(word => (/^[0-9a-f]{1,4}$/.test(word) ? parseInt(word, 16) : NaN));
  const head = parse(halves[0]);
  const rest = [...parse(halves[1]), ...tail];
  if ([...head, ...rest].some(Number.isNaN)) return null;
  if (halves.length === 1) return head.length + tail.length === 8 ? [...head, ...tail] : null;
  const fill = 8 - head.length - rest.length;
  return fill >= 1 ? [...head, ...new Array<number>(fill).fill(0), ...rest] : null;
}

function ipv4FromWords(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

export type FlowAddressClass =
  | { kind: "public" }
  | { kind: "loopback" }
  | { kind: "blocked"; reason: string };

function classifyIpv4(address: string): FlowAddressClass {
  const [a, b] = address.split(".").map(Number) as [number, number];
  if (a === 0) return { kind: "blocked", reason: "unspecified address (0.0.0.0/8)" };
  if (a === 127) return { kind: "loopback" };
  if (a === 169 && b === 254) return { kind: "blocked", reason: "link-local or cloud metadata address (169.254.0.0/16)" };
  if (address === "100.100.100.200") return { kind: "blocked", reason: "cloud metadata address" };
  if (a >= 224 && a <= 239) return { kind: "blocked", reason: "multicast address (224.0.0.0/4)" };
  if (a >= 240) return { kind: "blocked", reason: "reserved or broadcast address (240.0.0.0/4)" };
  return { kind: "public" };
}

/**
 * Classify one resolved address. IPv4-mapped (`::ffff:a.b.c.d`), NAT64
 * (`64:ff9b::/96`) and 6to4 (`2002::/16`) addresses are judged by the IPv4
 * address that they carry. "public" means "not always refused": private LAN
 * ranges are allowed for an allowlisted host.
 */
export function classifyFlowAddress(address: string): FlowAddressClass {
  const family = isIP(address);
  if (family === 4) return classifyIpv4(address);
  if (family !== 6) return { kind: "blocked", reason: "value that is not an IP address" };
  const words = ipv6Words(address);
  if (!words) return { kind: "blocked", reason: "malformed IPv6 address" };
  const zeros = (count: number) => words.slice(0, count).every(word => word === 0);
  if (zeros(5) && words[5] === 0xffff) return classifyIpv4(ipv4FromWords(words[6]!, words[7]!));
  if (zeros(4) && words[4] === 0xffff && words[5] === 0) return { kind: "blocked", reason: "IPv4-translated (SIIT) address (::ffff:0:0:0/96)" };
  if (words[0] === 0x64 && words[1] === 0xff9b && words[2] === 1) return { kind: "blocked", reason: "local-use NAT64 address (64:ff9b:1::/48)" };
  if (words[0] === 0x2001 && words[1] === 0) return { kind: "blocked", reason: "Teredo address (2001::/32)" };
  const translated = (ipv4: string): FlowAddressClass => {
    const inner = classifyIpv4(ipv4);
    return inner.kind === "loopback" ? { kind: "blocked", reason: "translated loopback address" } : inner;
  };
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every(word => word === 0)) return translated(ipv4FromWords(words[6]!, words[7]!));
  if (words[0] === 0x2002) return translated(ipv4FromWords(words[1]!, words[2]!));
  if (zeros(8)) return { kind: "blocked", reason: "unspecified address (::)" };
  if (zeros(7) && words[7] === 1) return { kind: "loopback" };
  if (zeros(6)) return { kind: "blocked", reason: "IPv4-compatible address (::/96)" };
  if ((words[0]! & 0xffc0) === 0xfe80) return { kind: "blocked", reason: "link-local address (fe80::/10)" };
  if ((words[0]! & 0xffc0) === 0xfec0) return { kind: "blocked", reason: "site-local address (fec0::/10)" };
  if ((words[0]! & 0xff00) === 0xff00) return { kind: "blocked", reason: "multicast address (ff00::/8)" };
  if (words.join(":") === [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254].join(":")) return { kind: "blocked", reason: "cloud metadata address" };
  return { kind: "public" };
}

function stripBrackets(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

/** Loopback allowlist entries: a loopback IP or CIDR (`127.0.0.1`, `127.0.0.0/8`, `::1`). */
function loopbackEntries(allowHosts: readonly string[]): string[] {
  return allowHosts.filter(entry => {
    const address = entry.split("/")[0]!;
    return isIP(address) !== 0 && classifyFlowAddress(address).kind === "loopback";
  });
}

/**
 * Loopback is allowed only when the URL itself names it: a loopback IP
 * literal covered by a loopback allowlist entry, or `localhost` when
 * `localhost` is allowlisted. A DNS name never reaches loopback.
 */
function loopbackAllowed(hostname: string, address: string, allowHosts: readonly string[]): boolean {
  if (hostname === "localhost") return allowHosts.includes("localhost");
  return isIP(hostname) !== 0 && hostname === address && hostAllowed(address, loopbackEntries(allowHosts));
}

// ---- Redaction ----------------------------------------------------------

/** Replace every secret value (and its URL- and JSON-encoded forms) with `[REDACTED]`. */
export function redactFlowSecrets(text: string, secrets: readonly string[]): string {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    forms.add(secret);
    forms.add(encodeURIComponent(secret));
    forms.add(JSON.stringify(secret).slice(1, -1));
  }
  let out = text;
  for (const form of [...forms].sort((left, right) => right.length - left.length)) {
    if (form) out = out.split(form).join(REDACTED);
  }
  return out;
}

/**
 * Text that was cut at a byte cap can end with the first characters of a
 * secret. Replace such a trailing partial match with `[REDACTED]`.
 */
export function redactFlowSecretTail(text: string, secrets: readonly string[]): string {
  let cut = 0;
  for (const secret of secrets) {
    for (const form of [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]) {
      for (let length = Math.min(form.length - 1, text.length); length > cut; length -= 1) {
        if (text.endsWith(form.slice(0, length))) {
          cut = length;
          break;
        }
      }
    }
  }
  return cut ? `${text.slice(0, text.length - cut)}${REDACTED}` : text;
}

class FlowHttpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowHttpError";
  }
}

const fail = (message: string): never => {
  throw new FlowHttpError(message);
};

const defaultLookup: FlowDnsLookup = async hostname => dnsLookup(hostname, { all: true, verbatim: true });

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

// ---- Executor -------------------------------------------------------------

interface HttpResult {
  status: number;
  contentType: string;
  bytes: number;
  truncated: boolean;
  text: string;
}

export class GuardedHttpExecutor implements HttpActionExecutor {
  readonly #policy: FlowsPolicy;
  readonly #secrets: FlowSecretSource | undefined;
  readonly #env: NodeJS.ProcessEnv;
  readonly #lookup: FlowDnsLookup;
  readonly #limits: { maxRequestBytes: number; maxResponseBytes: number; previewChars: number };

  constructor(options: GuardedHttpExecutorOptions) {
    this.#policy = options.policy;
    this.#secrets = options.secrets;
    this.#env = options.env ?? process.env;
    this.#lookup = options.lookup ?? defaultLookup;
    this.#limits = { ...FLOW_HTTP_LIMITS, ...options.limits };
  }

  async execute(request: FlowHttpRequest, ctx: FlowActionContext): Promise<Record<string, unknown>> {
    const secrets: string[] = [];
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const signal = AbortSignal.any([ctx.signal, timeout]);
    try {
      return await this.#execute(request, signal, secrets);
    } catch (error) {
      let message: string;
      if (ctx.signal.aborted) message = "aborted: the flow run was cancelled";
      else if (timeout.aborted) message = `timeout: no complete response within ${request.timeoutMs} ms`;
      else if (error instanceof FlowHttpError) message = error.message;
      else message = `request_failed: ${(error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? "unknown error"}`;
      // A resolved secret value never reaches the trace, events or logs.
      throw new FlowHttpError(redactFlowSecrets(message, secrets));
    }
  }

  async #resolveSecret(ref: string): Promise<string | null> {
    if (ref.startsWith("store:")) {
      const name = ref.slice("store:".length);
      if (!this.#secrets || PROTOTYPE_KEYS.has(name)) return null;
      const value: unknown = await this.#secrets.get(FLOW_SECRET_OWNER, name);
      return typeof value === "string" ? value : null;
    }
    if (ref.startsWith("env:TANTALAR_FLOW_SECRET_")) {
      const name = ref.slice("env:".length);
      const value: unknown = Object.hasOwn(this.#env, name) ? this.#env[name] : undefined;
      return typeof value === "string" ? value : null;
    }
    return null;
  }

  async #execute(request: FlowHttpRequest, signal: AbortSignal, secrets: string[]): Promise<Record<string, unknown>> {
    // 1. Check the rendered URL against the host policy again.
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return fail("invalid_url: the rendered URL is not valid");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") fail("policy_denied: only http and https URLs are allowed");
    if (url.username || url.password) fail("policy_denied: URLs must not contain credentials");
    for (const name of url.searchParams.keys()) {
      if (isCredentialQueryParam(name)) fail(`policy_denied: the URL carries the credential query parameter '${name.slice(0, 64)}'`);
    }
    const hostname = stripBrackets(url.hostname);
    const allowHosts = this.#policy.http.allowHosts;
    if (!allowHosts.length) fail("policy_denied: custom HTTP is disabled: flows.http.allowHosts is empty on this server");
    if (!hostAllowed(hostname, allowHosts)) fail(`policy_denied: host '${hostname}' is not in flows.http.allowHosts`);
    if (!(FLOW_HTTP_METHODS as readonly string[]).includes(request.method)) fail("invalid_request: unsupported method");

    // 2. Cap the body before any network work.
    const body = request.body === undefined ? undefined : Buffer.from(request.body, "utf8");
    if (body && body.length > this.#limits.maxRequestBytes) {
      fail(`request_too_large: the rendered body is ${body.length} bytes; the limit is ${this.#limits.maxRequestBytes} bytes`);
    }

    // 3. Inline headers, then secrets resolved at request time only.
    const headers: Record<string, string> = {};
    const setHeader = (name: string, value: string) => {
      if (!HEADER_NAME_RE.test(name) || isReservedHttpHeaderName(name)) fail(`invalid_request: header '${name.slice(0, 64)}' cannot be set`);
      if (Object.keys(headers).some(other => other.toLowerCase() === name.toLowerCase())) fail(`invalid_request: header '${name}' is set twice`);
      headers[name] = value;
    };
    for (const [name, value] of Object.entries(request.headers)) {
      if (/[\r\n\0]/.test(value)) fail(`invalid_request: header '${name.slice(0, 64)}' contains a line break`);
      setHeader(name, value);
    }
    for (const [name, ref] of Object.entries(request.secretHeaderRefs)) {
      const value = await this.#resolveSecret(ref);
      if (value === null || value === "") return fail(`secret_missing: the secret '${ref}' for header '${name}' is not set`);
      // Record the value before any check, so every later error is redacted.
      secrets.push(value);
      if (/[\r\n\0]/.test(value)) fail(`secret_invalid: the secret '${ref}' for header '${name}' contains a line break or NUL`);
      if (value.length > MAX_SECRET_LENGTH) fail(`secret_invalid: the secret '${ref}' for header '${name}' is too long`);
      setHeader(name, value);
    }
    if (signal.aborted) throw signal.reason;

    // 4. Resolve once, validate every address, pin the first one.
    const literal = isIP(hostname);
    const addresses = literal ? [{ address: hostname, family: literal }] : await abortable(this.#lookup(hostname), signal);
    if (!addresses.length) fail(`dns_failed: host '${hostname}' has no addresses`);
    for (const entry of addresses) {
      const verdict = classifyFlowAddress(entry.address);
      if (verdict.kind === "blocked") fail(`ssrf_blocked: host '${hostname}' resolves to ${entry.address}, a ${verdict.reason}`);
      if (verdict.kind === "loopback" && !loopbackAllowed(hostname, entry.address, allowHosts)) {
        fail(`ssrf_blocked: host '${hostname}' resolves to the loopback address ${entry.address}, which is not allowlisted for this URL`);
      }
    }
    const pinned = addresses[0]!.address;
    const pinnedFamily = isIP(pinned);

    // 5. One request: no redirects, capped response.
    const secure = url.protocol === "https:";
    const hasUserAgent = Object.keys(headers).some(name => name.toLowerCase() === "user-agent");
    const outgoing: http.OutgoingHttpHeaders = {
      ...headers,
      host: url.host,
      "accept-encoding": "identity",
      ...(hasUserAgent ? {} : { "user-agent": "Tantalar-Flows/1" }),
      ...(body ? { "content-length": String(body.length) } : {}),
    };
    // Net calls this instead of DNS: the socket can only reach the validated address.
    const pinnedLookup = (_host: string, options: unknown, callback: (...args: unknown[]) => void) => {
      const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
      if (all) callback(null, [{ address: pinned, family: pinnedFamily }]);
      else callback(null, pinned, pinnedFamily);
    };
    const options: https.RequestOptions = {
      protocol: url.protocol,
      hostname,
      port: url.port || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: request.method,
      headers: outgoing,
      agent: false,
      lookup: pinnedLookup as never,
      signal,
      ...(secure && !literal ? { servername: hostname } : {}),
    };
    const result = await this.#send(secure ? https : http, options, body);
    // Redact the full text first, then cut: a cut must never split a secret
    // and leave its first characters behind.
    let text = redactFlowSecrets(result.text, secrets);
    // A byte cut can also end in a broken UTF-8 character; drop it before the tail check.
    if (result.truncated) text = redactFlowSecretTail(text.replace(/\uFFFD+$/, ""), secrets);
    const preview = text.slice(0, this.#limits.previewChars);
    return {
      status: result.status,
      ok: result.status >= 200 && result.status < 300,
      truncated: result.truncated || text.length > preview.length,
      bytes: result.bytes,
      contentType: redactFlowSecrets(result.contentType, secrets).slice(0, 128),
      bodyPreview: preview,
    };
  }

  #send(transport: typeof http | typeof https, options: https.RequestOptions, body: Buffer | undefined): Promise<HttpResult> {
    const maxBytes = this.#limits.maxResponseBytes;
    return new Promise<HttpResult>((resolve, reject) => {
      let settled = false;
      const settle = (action: () => void) => {
        if (settled) return;
        settled = true;
        action();
      };
      const req = transport.request(options, res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          req.destroy();
          settle(() => reject(new FlowHttpError(`redirect_blocked: the server answered HTTP ${status}; flow HTTP actions never follow redirects`)));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const finish = (truncated: boolean) => settle(() => resolve({
          status,
          // Cut only after redaction (see #execute).
          contentType: String(res.headers["content-type"] ?? ""),
          bytes: total,
          truncated,
          text: Buffer.concat(chunks).toString("utf8"),
        }));
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          const room = maxBytes - total;
          if (chunk.length > room) {
            chunks.push(chunk.subarray(0, room));
            total = maxBytes;
            finish(true);
            // Stop reading: the socket closes and nothing more is buffered.
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(chunk);
          total += chunk.length;
        });
        res.on("end", () => finish(false));
        res.on("error", error => settle(() => reject(error)));
        res.on("aborted", () => settle(() => reject(new FlowHttpError("response_aborted: the server closed the connection early"))));
      });
      req.on("error", error => settle(() => reject(error)));
      req.end(body);
    });
  }
}
