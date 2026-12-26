/**
 * Requests for site files. A site file comes from the internet, so its requests
 * go only to public addresses: never to this server, the home network or a VPN
 * network. The address is checked when the name is resolved and at each redirect.
 */
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { IndexerError } from "@tantalar/contracts";
import { isPrivateLiteral, publicLookup as makePublicLookup } from "@tantalar/plugin-sdk";
import type { SiteAnswer, SiteRequest } from "./site-file.js";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;

const refused = () => new IndexerError("unavailable", "the site file asks for an address that is not on the public internet");

const publicLookup = makePublicLookup(refused);

function checkUrl(url: URL): void {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw refused();
  if (isPrivateLiteral(url.hostname)) throw refused();
}

/** Refuse a download link to a private address before a download client opens it. */
export async function checkPublicUrl(address: string): Promise<void> {
  const url = new URL(address);
  checkUrl(url);
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) return;
  await new Promise<void>((resolve, reject) => publicLookup(url.hostname, { all: true }, (error) => (error ? reject(error) : resolve())));
}

const OWN_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "upgrade"]);

function send(url: URL, request: SiteRequest, signal: AbortSignal, lookup: LookupFunction): Promise<{ response: http.IncomingMessage; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { "user-agent": "Mozilla/5.0 (compatible; Tantalar)", accept: "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8" };
    for (const [name, value] of request.headers) if (!OWN_HEADERS.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
    if (request.form !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";
    const call = (url.protocol === "https:" ? https : http).request(url, { method: request.form === undefined ? "GET" : "POST", headers: { ...headers, "accept-encoding": "gzip, deflate, br" }, lookup, signal, agent: false }, (response) => {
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

/** `lookup` changes only in tests. */
export async function fetchSitePage(request: SiteRequest, lookup: LookupFunction = publicLookup): Promise<SiteAnswer> {
  const signal = AbortSignal.timeout(10_000);
  let url = new URL(request.url);
  let current = request;
  for (let redirects = 0; ; redirects++) {
    checkUrl(url);
    const { response, body } = await send(url, current, signal, lookup);
    const status = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirects < MAX_REDIRECTS) {
      const next = new URL(response.headers.location, url);
      if (url.protocol === "https:" && next.protocol === "http:") throw new IndexerError("unavailable", "the site redirects to an address without encryption");
      if (status < 307) current = { url: next.href, headers: request.headers };
      url = next;
      continue;
    }
    const page = unpack(body, response.headers["content-encoding"]);
    if (response.headers["cf-mitigated"] === "challenge" || ([403, 503].includes(status) && /<title>Just a moment|cf-chl-/i.test(page.toString("latin1")))) {
      throw new IndexerError("unavailable", "the site asks for a browser check, which Tantalar cannot pass");
    }
    return { status, url: url.href, body: page };
  }
}
