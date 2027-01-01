import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { DownloadClientError, grabPauseOf } from "@tantalar/contracts";
import { isPrivateLiteral, isPublicAddress, publicLookup } from "./public-address.js";

const DECODERS = { gzip: gunzipSync, "x-gzip": gunzipSync, br: brotliDecompressSync } as const;
const tooLarge = () => new DownloadClientError("invalid_request", "Indexer release file exceeds the metadata size limit.");

/** Newznab can report a used-up limit as a document with HTTP 200 instead of the file. */
const LIMIT_ANSWER = /^\uFEFF?\s*(?:<\?xml[^<>]*\?>\s*)?<error\b[^<>]*\bcode\s*=\s*["']?(?:429|50[01])\b/i;

/** Reports to core, which counts the grabs of each indexer and can refuse one. */
export interface ReleaseRequestReport {
  /** Runs one time for each file, directly before the request leaves. When it rejects, nothing is sent. */
  begin(): Promise<void>;
  /** The last HTTP answer. Rejects with the pause when the indexer refused more grabs. */
  answered(status: number, retryAfter?: string): Promise<void>;
}

/** One request without redirects. The body of an answer other than 2xx is not read. */
function get(url: URL, lookup: LookupFunction | undefined, maxBytes: number, signal: AbortSignal): Promise<{ response: http.IncomingMessage; address: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const call = (url.protocol === "https:" ? https : http).get(url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; Tantalar)", accept: "*/*", "accept-encoding": "gzip, br" },
      lookup, signal, agent: false,
    }, (response) => {
      answered = true;
      const address = response.socket.remoteAddress ?? "";
      const status = response.statusCode ?? 0;
      if (status < 200 || status > 299) {
        resolve({ response, address, body: Buffer.alloc(0) });
        call.destroy();
        return;
      }
      const stop = () => { reject(tooLarge()); call.destroy(); };
      if (Number(response.headers["content-length"]) > maxBytes) return stop();
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) stop();
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve({ response, address, body: Buffer.concat(chunks) }));
    });
    call.on("error", reject);
    // An answer that changes the protocol gives no response and no error.
    call.on("close", () => { if (!answered) reject(new Error("no answer")); });
  });
}

function decode(body: Buffer, encoding: string | undefined, maxBytes: number): Buffer {
  const decoder = DECODERS[encoding?.toLowerCase() as keyof typeof DECODERS];
  if (!decoder) return body;
  try {
    return decoder(body, { maxOutputLength: maxBytes });
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? tooLarge() : error;
  }
}

/**
 * Call only after the client's VPN gate. The source can be an indexer on the home
 * network. A redirect can lead there only from such an indexer to its own name, so
 * that a site cannot send a request into the home network. `publicOnly` also
 * closes the home network for the source. Redirects belong to the same grab.
 */
export async function cacheReleaseSource(source: string, root: string, extension: ".nzb" | ".torrent", maxBytes: number, publicOnly = false, report?: ReleaseRequestReport): Promise<string> {
  if (!root || !lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) {
    throw new DownloadClientError("blocked", "configured download root is not a regular directory");
  }
  let signal: AbortSignal | undefined;
  let body: Buffer | undefined;
  try {
    let url = new URL(source);
    let homeName = publicOnly ? null : url.hostname;
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("invalid URL");
      const mustBePublic = url.hostname !== homeName;
      if (mustBePublic && isPrivateLiteral(url.hostname)) throw new Error("private address");
      if (!signal) {
        await report?.begin().catch((error: unknown) => {
          const { message } = error as Error;
          throw new DownloadClientError("blocked", grabPauseOf(error) ? message : "Tantalar could not count this request at the indexer, so it did not send it. Try again.");
        });
        signal = AbortSignal.timeout(15_000);
      }
      const answer = await get(url, mustBePublic ? publicLookup() : undefined, maxBytes, signal);
      let status = answer.response.statusCode ?? 0;
      if (status >= 200 && status <= 299) {
        body = decode(answer.body, answer.response.headers["content-encoding"], maxBytes);
        if (LIMIT_ANSWER.test(body.toString("utf8", 0, 1_000))) status = 429;
      }
      if (![301, 302, 303, 307, 308].includes(status)) {
        // The answer is here already, so a failed report must not lose it.
        await report?.answered(status, answer.response.headers["retry-after"]).catch((error: unknown) => {
          if (grabPauseOf(error)) throw new DownloadClientError("blocked", (error as Error).message);
        });
      }
      if (!answer.address || isPublicAddress(answer.address.replace(/^::ffff:/i, ""))) homeName = null;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = answer.response.headers.location;
        if (!location) throw new Error("missing redirect");
        const next = new URL(location, url);
        if (extension === ".torrent" && next.protocol === "magnet:" && next.href.startsWith("magnet:?")) {
          return next.href;
        }
        if (url.protocol === "https:" && next.protocol !== "https:") throw new Error("insecure redirect");
        url = next;
        continue;
      }
      if (status < 200 || status > 299) throw new DownloadClientError("unavailable", `Indexer release fetch failed (HTTP ${status}).`);
      break;
    }
    if (!body?.length) throw new Error("empty response or redirect limit");
  } catch (error) {
    if (error instanceof DownloadClientError) throw error;
    // Never expose the indexer's URL, API key, redirect target, or response body.
    throw new DownloadClientError("unavailable", "Indexer release fetch failed. Check the indexer connection and retry.");
  }
  const directory = join(root, ".tantalar-sources");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory()) throw new DownloadClientError("blocked", "release cache is not a regular directory");
  const path = join(directory, `${createHash("sha256").update(body).digest("hex")}${extension}`);
  try { writeFileSync(path, body, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== body.length || !readFileSync(path).equals(body)) throw new DownloadClientError("blocked", "release cache file failed verification");
  }
  // Limit: keep bounded source files for durable retry; add reference-based cleanup when cache size requires it.
  return path;
}
