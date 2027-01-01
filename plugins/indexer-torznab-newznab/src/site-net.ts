/**
 * Requests for site files. A site file comes from the internet, so its requests
 * go only to public addresses: never to this server, the home network or a VPN
 * network. The address is checked when the name is resolved and at each redirect.
 */
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { IndexerError } from "@tantalar/contracts";
import { isPrivateLiteral, publicLookup as makePublicLookup } from "@tantalar/plugin-sdk";
import type { SiteAnswer, SiteRequest } from "./site-file.js";
import type { SiteHooks } from "./site-runner.js";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const PAGE_TIMEOUT_MS = 10_000;

const refused = () => new IndexerError("unavailable", "the site file asks for an address that is not on the public internet");

const publicLookup = makePublicLookup(refused);

function normalizeIp(address: string): string {
  const bare = address.trim().replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  return bare.startsWith("::ffff:") && isIP(bare.slice(7)) === 4 ? bare.slice(7) : bare;
}

/** Collect all IPv4 and IPv6 addresses currently bound to this host's network interfaces. */
export function localHostAddresses(ifaces = networkInterfaces()): Set<string> {
  const out = new Set<string>();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry?.address) out.add(normalizeIp(entry.address));
    }
  }
  return out;
}

/** True when `address` matches one of this host's own bound interface addresses (including a public IP). */
export function isLocalHostAddress(address: string, localAddresses: ReadonlySet<string> = localHostAddresses()): boolean {
  const normalized = normalizeIp(address);
  return isIP(normalized) !== 0 && localAddresses.has(normalized);
}

function checkUrl(url: URL, localAddresses: ReadonlySet<string>): void {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw refused();
  if (isPrivateLiteral(url.hostname)) throw refused();
  if (isLocalHostAddress(url.hostname, localAddresses)) throw refused();
}

function guardLookup(base: LookupFunction, localAddresses: ReadonlySet<string>): LookupFunction {
  return ((hostname: string, options: unknown, callback: unknown) => {
    const cb = (typeof options === "function" ? options : callback) as (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void;
    const opts = typeof options === "function" ? {} : options;
    (base as (h: string, o: unknown, c: typeof cb) => void)(hostname, opts, (err, address, family) => {
      if (err) return cb(err, address, family);
      if (Array.isArray(address)) {
        if (address.some((entry) => typeof entry?.address === "string" && isLocalHostAddress(entry.address, localAddresses))) {
          return cb(refused() as unknown as NodeJS.ErrnoException, []);
        }
        return cb(null, address, family);
      }
      if (typeof address === "string" && isLocalHostAddress(address, localAddresses)) {
        return cb(refused() as unknown as NodeJS.ErrnoException, "", 0);
      }
      return cb(null, address, family);
    });
  }) as LookupFunction;
}

/** Refuse a download link to a private address or this server's own IP before a download client opens it. */
export async function checkPublicUrl(
  address: string,
  lookup: LookupFunction = publicLookup,
  localAddresses: ReadonlySet<string> = localHostAddresses(),
): Promise<void> {
  const url = new URL(address);
  checkUrl(url, localAddresses);
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) return;
  const checked = guardLookup(lookup, localAddresses);
  await new Promise<void>((resolve, reject) => checked(url.hostname, { all: true }, (error) => (error ? reject(error) : resolve())));
}

const OWN_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "upgrade"]);

/** HTTP 429, or HTTP 503 with the time of the next try. A browser check has its own message. */
const asksToWait = ({ statusCode, headers }: http.IncomingMessage): boolean =>
  statusCode === 429 || (statusCode === 503 && Boolean(headers["retry-after"]) && headers["cf-mitigated"] !== "challenge");

function send(url: URL, request: SiteRequest, signal: AbortSignal, lookup: LookupFunction): Promise<{ response: http.IncomingMessage; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { "user-agent": "Mozilla/5.0 (compatible; Tantalar)", accept: "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8" };
    for (const [name, value] of request.headers) if (!OWN_HEADERS.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
    if (request.form !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";
    const call = (url.protocol === "https:" ? https : http).request(url, { method: request.form === undefined ? "GET" : "POST", headers: { ...headers, "accept-encoding": "gzip, deflate, br" }, lookup, signal, agent: false }, (response) => {
      // The page of a rate limit is not used. Do not wait for it, so that a slow page cannot hide the limit.
      if (asksToWait(response)) {
        response.on("error", () => undefined);
        resolve({ response, body: Buffer.alloc(0) });
        call.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) call.destroy(new IndexerError("parse_error", "the page of the site is larger than 8 MB"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve({ response, body: Buffer.concat(chunks) }));
    });
    call.on("error", reject);
    call.end(request.form);
  });
}

function unpack(body: Buffer, encoding: string | undefined): Buffer {
  const options = { maxOutputLength: MAX_BODY_BYTES };
  try {
    return encoding === "gzip" ? gunzipSync(body, options) : encoding === "br" ? brotliDecompressSync(body, options) : encoding === "deflate" ? inflateSync(body, options) : body;
  } catch {
    throw new IndexerError("parse_error", "the site sent a page that Tantalar cannot unpack");
  }
}

/** `lookup` and `localAddresses` change only in tests. */
export async function fetchSitePage(
  request: SiteRequest,
  lookup: LookupFunction = publicLookup,
  localAddresses?: ReadonlySet<string>,
  hooks?: SiteHooks,
): Promise<SiteAnswer> {
  // The time of the site only: a wait in a hook does not count.
  let timeLeft = PAGE_TIMEOUT_MS;
  const hostAddresses = localAddresses ?? localHostAddresses();
  const checkedLookup = lookup === publicLookup || localAddresses !== undefined
    ? guardLookup(lookup, hostAddresses)
    : lookup;
  let url = new URL(request.url);
  let current = request;
  for (let redirects = 0; ; redirects++) {
    checkUrl(url, hostAddresses);
    await hooks?.beforeRequest();
    const start = performance.now();
    const { response, body } = await send(url, current, AbortSignal.timeout(Math.max(0, Math.ceil(timeLeft))), checkedLookup);
    timeLeft -= performance.now() - start;
    const status = asksToWait(response) ? 429 : response.statusCode ?? 0;
    if (status === 429) await hooks?.limited(response.headers["retry-after"]);
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirects < MAX_REDIRECTS) {
      const next = new URL(response.headers.location, url);
      if (url.protocol === "https:" && next.protocol === "http:") throw new IndexerError("unavailable", "the site redirects to an address without encryption");
      if (status < 307) current = { url: next.href, headers: request.headers };
      url = next;
      continue;
    }
    const page = status === 429 ? body : unpack(body, response.headers["content-encoding"]);
    if (response.headers["cf-mitigated"] === "challenge" || ([403, 503].includes(status) && /<title>Just a moment|cf-chl-/i.test(page.toString("latin1")))) {
      throw new IndexerError("unavailable", "the site asks for a browser check, which Tantalar cannot pass");
    }
    return { status, url: url.href, body: page };
  }
}
