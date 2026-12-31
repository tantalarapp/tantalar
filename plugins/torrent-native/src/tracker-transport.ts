/**
 * Hardened HTTP and UDP tracker request guards for WebTorrent's bittorrent-tracker client.
 *
 * `bittorrent-tracker` uses `simple-get`, which follows 3xx redirects inside a response
 * callback using legacy `url.parse` without validating scheme, port, or host and without
 * catching synchronous errors from `http.request` / `https.request`. A hostile tracker
 * redirecting to a bad port, non-HTTP scheme, or malformed URL throws an uncaught
 * exception that terminates the plugin process. Similarly, `UDPTracker` calls `dgram.send`
 * synchronously on port 0 before attaching error handling.
 */
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { isPrivateLiteral } from "@tantalar/plugin-sdk";

const MAX_URL_BYTES = 4_096;
const DEFAULT_MAX_REDIRECTS = 10;
const MAX_TRACKER_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_WEB_SEEDS_PER_TORRENT = 16;
const WEB_SEED_TIMEOUT_MS = 60_000;
const HARDENED = Symbol("tantalar.trackerTransportHardened");
const WEB_SEED_AGENT = Symbol("tantalar.webSeedAgent");
const ACTIVE_WEB_SEED_REQUESTS = Symbol("tantalar.activeWebSeedRequests");
const INFLIGHT_WEB_SEED_RANGES = Symbol("tantalar.inflightWebSeedRanges");

interface TrackerGetOptions {
  url?: string;
  method?: string;
  agent?: http.Agent | boolean;
  timeout?: number;
  headers?: Record<string, string>;
  maxRedirects?: number;
  followRedirects?: boolean;
  json?: boolean;
}

type TrackerGetCallback = (error: Error | null, res?: http.IncomingMessage, data?: Buffer | unknown) => void;

interface AbortableRequest {
  abort(): void;
  destroy(): void;
}

function errorOf(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function validPortNumber(portText: string): boolean {
  if (portText === "") return true;
  if (!/^\d+$/.test(portText)) return false;
  const value = Number(portText);
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** Parse and validate an HTTP/HTTPS tracker URL or redirect Location header. */
export function parseSafeTrackerHttpUrl(raw: string, base?: URL): URL {
  if (typeof raw !== "string") throw new Error("invalid tracker URL");
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    Buffer.byteLength(trimmed, "utf8") > MAX_URL_BYTES ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    throw new Error("invalid tracker URL");
  }
  // Reject malformed authority forms such as `http:///path` or `https://\host`
  // before WHATWG URL parsing reinterprets the path segment as a hostname.
  if (/^https?:(?:\/{3,}|\/(?!\/)|\/\/\\)/i.test(trimmed)) {
    throw new Error("invalid tracker URL");
  }
  let parsed: URL;
  try {
    parsed = base ? new URL(trimmed, base) : new URL(trimmed);
  } catch {
    throw new Error("invalid tracker URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`unsupported tracker redirect protocol: ${parsed.protocol}`);
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    throw new Error("invalid tracker URL");
  }
  if (!validPortNumber(parsed.port)) {
    throw new Error(`invalid tracker port: ${parsed.port}`);
  }
  return parsed;
}

/** Validate a UDP tracker URL before `dgram.Socket.send` can throw synchronously. */
export function parseSafeUdpTrackerUrl(raw: string): URL {
  if (typeof raw !== "string" || raw.trim().length === 0) throw new Error("invalid udp tracker URL");
  const normalized = raw.trim().replace(/^udp:/i, "http:");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("invalid udp tracker URL");
  }
  if (!parsed.hostname || !validPortNumber(parsed.port)) {
    throw new Error(`invalid udp tracker URL: ${raw}`);
  }
  return parsed;
}

function decodeBody(raw: Buffer, encoding: string | undefined): Buffer {
  if (raw.length === 0 || !encoding) return raw;
  const kind = encoding.split(",")[0]?.trim().toLowerCase();
  if (!kind || kind === "identity") return raw;
  const opts = { maxOutputLength: MAX_TRACKER_RESPONSE_BYTES };
  if (kind === "gzip" || kind === "x-gzip") return gunzipSync(raw, opts);
  if (kind === "br") return brotliDecompressSync(raw, opts);
  if (kind === "deflate") {
    try {
      return inflateSync(raw, opts);
    } catch {
      return inflateRawSync(raw, opts);
    }
  }
  return raw;
}

/**
 * Drop-in replacement for `simple-get.concat` used by `bittorrent-tracker`.
 * Validates every redirect hop, catches all synchronous request errors, bounds
 * response size, and propagates `abort()` to the currently active redirected request.
 */
export function safeTrackerGetConcat(
  input: string | TrackerGetOptions,
  cb: TrackerGetCallback,
): AbortableRequest {
  const opts: TrackerGetOptions = typeof input === "string" ? { url: input } : { ...input };
  let finished = false;
  let activeRequest: http.ClientRequest | null = null;
  let activeResponse: http.IncomingMessage | null = null;

  const finish = (error: Error | null, res?: http.IncomingMessage, data?: Buffer | unknown): void => {
    if (finished) return;
    finished = true;
    activeRequest = null;
    activeResponse = null;
    cb(error, res, data);
  };

  const abort = (): void => {
    finished = true;
    const req = activeRequest;
    const res = activeResponse;
    activeRequest = null;
    activeResponse = null;
    res?.destroy();
    req?.destroy();
  };

  const baseHeaders: Record<string, string> = { "accept-encoding": "gzip, deflate" };
  if (opts.headers) {
    for (const [key, value] of Object.entries(opts.headers)) {
      if (value !== undefined) baseHeaders[key.toLowerCase()] = value;
    }
  }
  if (opts.json) baseHeaders.accept = "application/json";

  let initialUrl: URL;
  try {
    initialUrl = parseSafeTrackerHttpUrl(opts.url ?? "");
  } catch (error) {
    queueMicrotask(() => finish(errorOf(error)));
    return { abort, destroy: abort };
  }

  const maxRedirects = typeof opts.maxRedirects === "number" && opts.maxRedirects >= 0
    ? opts.maxRedirects
    : DEFAULT_MAX_REDIRECTS;
  const followRedirects = opts.followRedirects !== false;
  const initialMethod = (opts.method ?? "GET").toUpperCase();

  const issue = (currentUrl: URL, method: string, headers: Record<string, string>, redirectsLeft: number): void => {
    if (finished) return;
    const transport = currentUrl.protocol === "https:" ? https : http;
    let req: http.ClientRequest;
    try {
      req = transport.request(
        currentUrl,
        {
          method,
          headers,
          agent: opts.agent,
          timeout: opts.timeout,
        },
        (res) => {
          if (finished) {
            res.on("error", () => undefined);
            res.resume();
            return;
          }
          activeResponse = res;
          const status = res.statusCode ?? 0;
          const location = res.headers.location;
          if (followRedirects && status >= 300 && status < 400 && typeof location === "string" && location.length > 0) {
            res.on("error", () => undefined);
            res.resume();
            activeRequest = null;
            activeResponse = null;
            if (redirectsLeft <= 0) {
              finish(new Error("too many redirects"));
              return;
            }
            let nextUrl: URL;
            try {
              nextUrl = parseSafeTrackerHttpUrl(location, currentUrl);
            } catch (error) {
              finish(errorOf(error));
              return;
            }
            const nextHeaders = { ...headers };
            delete nextHeaders.host;
            if (nextUrl.origin !== currentUrl.origin) {
              delete nextHeaders.cookie;
              delete nextHeaders.authorization;
            }
            let nextMethod = method;
            if (method === "POST" && (status === 301 || status === 302)) {
              nextMethod = "GET";
              delete nextHeaders["content-length"];
              delete nextHeaders["content-type"];
            }
            issue(nextUrl, nextMethod, nextHeaders, redirectsLeft - 1);
            return;
          }

          const declaredLength = Number(res.headers["content-length"]);
          if (Number.isFinite(declaredLength) && declaredLength > MAX_TRACKER_RESPONSE_BYTES) {
            res.destroy();
            finish(new Error("tracker response exceeds size limit"));
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer | string) => {
            if (finished) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > MAX_TRACKER_RESPONSE_BYTES) {
              res.destroy();
              finish(new Error("tracker response exceeds size limit"));
              return;
            }
            chunks.push(buf);
          });
          res.on("error", (error) => finish(errorOf(error)));
          res.on("aborted", () => finish(new Error("tracker response aborted")));
          res.on("end", () => {
            if (finished) return;
            let body: Buffer;
            try {
              body = decodeBody(Buffer.concat(chunks), res.headers["content-encoding"]);
            } catch (error) {
              finish(errorOf(error));
              return;
            }
            if (opts.json) {
              try {
                finish(null, res, JSON.parse(body.toString("utf8")));
              } catch (error) {
                finish(errorOf(error), res, body);
              }
              return;
            }
            finish(null, res, body);
          });
        },
      );
    } catch (error) {
      queueMicrotask(() => finish(errorOf(error)));
      return;
    }

    activeRequest = req;
    req.on("timeout", () => {
      req.destroy();
      finish(new Error("Request timed out"));
    });
    req.on("error", (error) => finish(errorOf(error)));
    req.on("close", () => {
      if (!finished && activeRequest === req && activeResponse === null) {
        finish(new Error("tracker request closed without a response"));
      }
    });

    try {
      req.end();
    } catch (error) {
      finish(errorOf(error));
    }
  };

  issue(initialUrl, initialMethod, baseHeaders, maxRedirects);
  return { abort, destroy: abort };
}

interface PatchableSimpleGet {
  concat: typeof safeTrackerGetConcat;
  [HARDENED]?: boolean;
}

interface PatchableHttpTracker {
  prototype: {
    _request(requestUrl: string, params: unknown, cb: (error: Error | null, data?: unknown) => void): void;
    [HARDENED]?: boolean;
  };
}

interface PatchableUdpTracker {
  prototype: {
    announceUrl?: string;
    client?: { emit(event: string, error: Error): void };
    _request(opts?: unknown): void;
    [HARDENED]?: boolean;
  };
}

interface WebSeedClient {
  [WEB_SEED_AGENT]?: http.Agent;
}

interface WebSeedTorrent {
  readonly destroyed?: boolean;
  readonly pieceLength: number;
  readonly path: string;
  readonly files: ReadonlyArray<{ readonly offset: number; readonly length: number; readonly path: string }>;
  readonly client?: WebSeedClient;
  readonly _peers?: Record<string, { readonly type?: string }>;
  emit(event: string, value: unknown): void;
}

interface PatchableTorrent {
  prototype: WebSeedTorrent & {
    addWebSeed(urlOrConn: unknown): void;
    [HARDENED]?: boolean;
  };
}

interface WirePeerRequest {
  readonly piece: number;
  readonly offset: number;
  readonly length: number;
}

interface PendingWebSeedCallback {
  readonly peerRequest: WirePeerRequest | undefined;
  readonly cb: (err: Error | null, data?: Buffer) => void;
}

interface PatchableWebConn {
  prototype: {
    url: string;
    destroyed?: boolean;
    _torrent: WebSeedTorrent | null;
    peerRequests?: WirePeerRequest[];
    [ACTIVE_WEB_SEED_REQUESTS]?: Set<AbortableRequest>;
    [INFLIGHT_WEB_SEED_RANGES]?: Map<string, PendingWebSeedCallback[]>;
    httpRequest(pieceIndex: number, offset: number, length: number, cb: (err: Error | null, data?: Buffer) => void): void;
    destroy(): void;
    [HARDENED]?: boolean;
  };
}

/** Associate a PublicAgent with a WebTorrent client so all web seed requests stay on the public internet. */
export function attachWebSeedAgent(client: object, agent: http.Agent): void {
  (client as WebSeedClient)[WEB_SEED_AGENT] = agent;
}

let installed = false;

/**
 * Harden `webtorrent`'s nested `simple-get`, `HTTPTracker`, `UDPTracker`, and
 * BEP 19 `WebConn` modules once per process before any tracker or web seed runs.
 */
export function installTrackerSafety(): void {
  if (installed) return;
  installed = true;

  const fromHere = createRequire(import.meta.url);
  const webTorrentRequire = createRequire(fromHere.resolve("webtorrent"));
  const discoveryRequire = createRequire(webTorrentRequire.resolve("torrent-discovery"));
  const trackerRequire = createRequire(discoveryRequire.resolve("bittorrent-tracker/client"));

  const patchSimpleGet = (target: PatchableSimpleGet): void => {
    if (target[HARDENED]) return;
    target[HARDENED] = true;
    target.concat = safeTrackerGetConcat;
  };

  patchSimpleGet(trackerRequire("simple-get") as PatchableSimpleGet);
  try {
    patchSimpleGet(webTorrentRequire("simple-get") as PatchableSimpleGet);
  } catch {
    // Same resolved instance or absent; tracker's copy is already hardened.
  }

  const HTTPTracker = trackerRequire("./lib/client/http-tracker") as PatchableHttpTracker;
  if (!HTTPTracker.prototype[HARDENED]) {
    HTTPTracker.prototype[HARDENED] = true;
    const originalHttpRequest = HTTPTracker.prototype._request;
    HTTPTracker.prototype._request = function hardenedHttpRequest(requestUrl, params, cb) {
      try {
        return originalHttpRequest.call(this, requestUrl, params, cb);
      } catch (error) {
        cb(errorOf(error));
      }
    };
  }

  const UDPTracker = trackerRequire("./lib/client/udp-tracker") as PatchableUdpTracker;
  if (!UDPTracker.prototype[HARDENED]) {
    UDPTracker.prototype[HARDENED] = true;
    const originalUdpRequest = UDPTracker.prototype._request;
    UDPTracker.prototype._request = function hardenedUdpRequest(opts) {
      try {
        parseSafeUdpTrackerUrl(this.announceUrl ?? "");
        return originalUdpRequest.call(this, opts);
      } catch (error) {
        const err = errorOf(error);
        queueMicrotask(() => this.client?.emit("warning", err));
      }
    };
  }

  const Torrent = webTorrentRequire("./lib/torrent.js") as PatchableTorrent;
  if (!Torrent.prototype[HARDENED]) {
    Torrent.prototype[HARDENED] = true;
    const originalAddWebSeed = Torrent.prototype.addWebSeed;
    Torrent.prototype.addWebSeed = function hardenedAddWebSeed(urlOrConn) {
      if (this.destroyed) return;
      if (typeof urlOrConn === "string") {
        let parsed: URL;
        try {
          parsed = parseSafeTrackerHttpUrl(urlOrConn);
        } catch (error) {
          this.emit("warning", errorOf(error));
          this.emit("invalidPeer", urlOrConn);
          return;
        }
        if (this.client?.[WEB_SEED_AGENT] && isPrivateLiteral(parsed.hostname)) {
          this.emit("warning", new Error(`ignoring non-public web seed: ${urlOrConn}`));
          this.emit("invalidPeer", urlOrConn);
          return;
        }
        const webSeedCount = Object.values(this._peers ?? {}).filter((peer) => peer?.type === "webSeed").length;
        if (webSeedCount >= MAX_WEB_SEEDS_PER_TORRENT) {
          this.emit("warning", new Error(`ignoring excess web seed: ${urlOrConn}`));
          return;
        }
      }
      return originalAddWebSeed.call(this, urlOrConn);
    };
  }

  const WebConn = webTorrentRequire("./lib/webconn.js") as PatchableWebConn;
  if (!WebConn.prototype[HARDENED]) {
    WebConn.prototype[HARDENED] = true;
    const originalDestroy = WebConn.prototype.destroy;
    const webTorrentVersion = (webTorrentRequire("./package.json") as { version?: string }).version ?? "1.9.7";

    WebConn.prototype.httpRequest = function hardenedWebSeedRequest(pieceIndex, offset, length, cb) {
      const torrent = this._torrent;
      if (this.destroyed || !torrent || torrent.destroyed) {
        cb(new Error("web seed connection is closed"));
        return;
      }

      // Coalesce duplicate in-flight requests for the same range and deliver
      // callbacks in the current `peerRequests` queue order: bittorrent-protocol
      // uses unordered-array-remove when earlier pieces finish, which can swap
      // duplicate (index, offset, length) entries and cause out-of-order
      // responses to be silently dropped.
      const rangeKey = `${pieceIndex}:${offset}:${length}`;
      const inflight = (this[INFLIGHT_WEB_SEED_RANGES] ??= new Map());
      const peerRequest = this.peerRequests?.at(-1);
      const pending: PendingWebSeedCallback = { peerRequest, cb };
      const existingCallbacks = inflight.get(rangeKey);
      if (existingCallbacks) {
        existingCallbacks.push(pending);
        return;
      }
      const callbacks: PendingWebSeedCallback[] = [pending];
      inflight.set(rangeKey, callbacks);

      const complete = (error: Error | null, data?: Buffer): void => {
        if (inflight.get(rangeKey) !== callbacks) return;
        inflight.delete(rangeKey);
        const remaining = [...callbacks];
        while (remaining.length > 0) {
          const head = this.peerRequests?.find(
            (req) => req.piece === pieceIndex && req.offset === offset && req.length === length,
          );
          const matchIndex = head ? remaining.findIndex((entry) => entry.peerRequest === head) : -1;
          const next = remaining.splice(matchIndex >= 0 ? matchIndex : 0, 1)[0]!;
          next.cb(error, data);
        }
      };

      const pieceOffset = pieceIndex * torrent.pieceLength;
      const rangeStart = pieceOffset + offset;
      const rangeEnd = rangeStart + length - 1;
      const files = torrent.files;
      let requests: Array<{ url: string; start: number; end: number; fileOffsetInRange: number }>;

      const encodeRelativePath = (rawPath: string): string =>
        rawPath.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");

      if (files.length <= 1) {
        const singleFile = files[0];
        const url = this.url.endsWith("/") && singleFile
          ? `${this.url}${encodeRelativePath(singleFile.path)}`
          : this.url;
        requests = [{ url, start: rangeStart, end: rangeEnd, fileOffsetInRange: 0 }];
      } else {
        const requestedFiles = files.filter((file) => file.offset <= rangeEnd && (file.offset + file.length) > rangeStart);
        if (requestedFiles.length < 1) {
          complete(new Error("Could not find file corresponding to web seed range request"));
          return;
        }
        requests = requestedFiles.map((requestedFile) => {
          const fileEnd = requestedFile.length - 1;
          const relativePath = encodeRelativePath(requestedFile.path.replace(torrent.path, ""));
          const url = `${this.url}${this.url.endsWith("/") ? "" : "/"}${relativePath}`;
          return {
            url,
            fileOffsetInRange: Math.max(requestedFile.offset - rangeStart, 0),
            start: Math.max(rangeStart - requestedFile.offset, 0),
            end: Math.min(fileEnd, rangeEnd - requestedFile.offset),
          };
        });
      }

      const agent = torrent.client?.[WEB_SEED_AGENT];
      const active = (this[ACTIVE_WEB_SEED_REQUESTS] ??= new Set());
      const handles: AbortableRequest[] = [];
      let numSucceeded = 0;
      let hasError = false;
      const combined = requests.length > 1 ? Buffer.alloc(length) : null;

      const fail = (error: Error): void => {
        if (hasError) return;
        hasError = true;
        for (const handle of handles) {
          active.delete(handle);
          handle.abort();
        }
        complete(error);
      };

      for (const request of requests) {
        const expectedLength = request.end - request.start + 1;
        const handle = safeTrackerGetConcat(
          {
            url: request.url,
            method: "GET",
            agent,
            headers: {
              "user-agent": `WebTorrent/${webTorrentVersion}`,
              range: `bytes=${request.start}-${request.end}`,
            },
            timeout: WEB_SEED_TIMEOUT_MS,
          },
          (err, res, data) => {
            active.delete(handle);
            if (hasError || this.destroyed || !this._torrent || this._torrent.destroyed) return;
            if (err) return fail(errorOf(err));
            const status = res?.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              return fail(new Error(`Unexpected HTTP status code ${status}`));
            }
            if (!Buffer.isBuffer(data)) {
              return fail(new Error("Invalid web seed response body"));
            }
            let chunk: Buffer;
            if (status === 206) {
              if (data.length !== expectedLength) {
                return fail(new Error(`Unexpected web seed range length ${data.length} (expected ${expectedLength})`));
              }
              chunk = data;
            } else if (data.length >= request.end + 1) {
              chunk = data.subarray(request.start, request.end + 1);
            } else {
              return fail(new Error(`Truncated web seed response (${data.length} bytes)`));
            }

            if (!combined) {
              complete(null, chunk);
            } else {
              chunk.copy(combined, request.fileOffsetInRange);
              if (++numSucceeded === requests.length) complete(null, combined);
            }
          },
        );
        handles.push(handle);
        active.add(handle);
      }
    };

    WebConn.prototype.destroy = function hardenedWebSeedDestroy() {
      const active = this[ACTIVE_WEB_SEED_REQUESTS];
      if (active) {
        for (const handle of active) handle.abort();
        active.clear();
      }
      this[INFLIGHT_WEB_SEED_RANGES]?.clear();
      return originalDestroy.call(this);
    };
  }
}
