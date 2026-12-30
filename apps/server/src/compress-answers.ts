import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const gzipped = promisify(gzip);
/** Characters of the answers that stay compressed, and the time after which all of them leave. */
const KEPT_CHARACTERS = 6_000_000;
const KEPT_MS = 5 * 60_000;
/** A smaller answer fits in one network packet, so it does not arrive earlier when it is compressed. */
const MINIMUM_LENGTH = 1_400;
/**
 * The CSRF token is in these answers. The size of a compressed answer can show a part of its text, so an
 * answer with a secret must not be compressed.
 */
const SECRET = /^\/api\/v1\/(?:auth|bootstrap)\//;

function accepts(request: FastifyRequest): boolean {
  return String(request.headers["accept-encoding"] ?? "").split(",")
    .some(entry => /^\s*gzip\s*(?:;\s*q\s*=\s*(?:1(?:\.0*)?|0?\.0*[1-9]\d*)\s*)?$/i.test(entry));
}

/** Compresses a text only one time while it stays the same: a page of titles is asked for again and again. */
function keptBodies(): (text: string) => Promise<Buffer> {
  const bodies = new Map<string, Promise<Buffer>>();
  let characters = 0;
  let cleanup: NodeJS.Timeout | undefined;
  const remove = (text: string) => { if (bodies.delete(text)) characters -= text.length; };
  return (text) => {
    const known = bodies.get(text);
    remove(text);
    const body = known ?? gzipped(text, { level: 1 });
    if (text.length > KEPT_CHARACTERS) return body;
    cleanup ??= setTimeout(() => { bodies.clear(); characters = 0; cleanup = undefined; }, KEPT_MS).unref();
    bodies.set(text, body);
    characters += text.length;
    for (const oldest of bodies.keys()) {
      if (characters <= KEPT_CHARACTERS) break;
      remove(oldest);
    }
    body.catch(() => remove(text));
    return body;
  };
}

/**
 * Sends a large JSON answer of a read compressed, when the client accepts it. A list of titles then needs about a
 * tenth of the bytes. The compression runs outside the main thread. Media, images, subtitles, playlists and
 * event streams are not JSON text and stay as they are. A saved file (`Content-Disposition`) stays as it is too.
 * HEAD gets the same headers as GET.
 */
export function compressAnswers(app: FastifyInstance): void {
  const compressed = keptBodies();
  app.addHook("onSend", async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if ((request.method !== "GET" && request.method !== "HEAD") || reply.statusCode !== 200 || typeof payload !== "string" || payload.length < MINIMUM_LENGTH
      || !/^application\/json\b/i.test(String(reply.getHeader("content-type") ?? "")) || reply.hasHeader("content-encoding")
      // The route, not the address: an address can have escaped letters.
      || reply.hasHeader("content-disposition") || SECRET.test(request.routeOptions.url ?? request.url)) return payload;
    const vary = String(reply.getHeader("vary") ?? "");
    if (!/(?:^|,)\s*(?:accept-encoding|\*)\s*(?:,|$)/i.test(vary)) reply.header("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
    if (!accepts(request)) return payload;
    const body = await compressed(payload);
    // The length of the plain text can already be set. Fastify sets the length of the new body.
    reply.removeHeader("content-length");
    reply.header("content-encoding", "gzip");
    return body;
  });
}
