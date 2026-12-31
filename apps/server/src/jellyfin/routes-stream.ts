/**
 * Jellyfin media bytes: direct-play streams, downloads and
 * the HLS transcode fallback.
 *
 * Every request authenticates the device token and re-resolves the viewer's
 * live library grants, so a revoked grant stops the very next range or
 * segment request. Physical paths come only from core `resolvePath` and must
 * stay inside the enabled media roots (403 otherwise); HLS files must stay
 * inside the HLS root.
 */
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, resolve as pathResolve } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { assertContained, contentTypeFor, isInHlsRoot, isInMediaRoot, serveFileBytes, startHlsTranscode } from "../serving.js";
import type { JellyfinServing } from "./catalog.js";
import { normalizeJellyfinId } from "./ids.js";
import { newPlaySessionId, resolvePlayable, validPlaySessionId, type PlayableTarget, type PlaySession } from "./playback.js";
import { queryParam, routeParam, type JellyfinRouteContext, type JellyfinUser } from "./server.js";
import { newTimeline, segmentIndex, segmentName, timelinePlaylist, timelineSegment } from "./timeline.js";

const SEGMENT_NAME = /^[A-Za-z0-9._-]+$/;
const HLS_CONTENT_TYPE = "application/vnd.apple.mpegurl";
/** One MPEG-TS null packet: a valid segment without picture or sound. */
const EMPTY_SEGMENT = Buffer.concat([Buffer.from([0x47, 0x1f, 0xff, 0x10]), Buffer.alloc(184, 0xff)]);

const statusOf = (error: unknown) => {
  const status = (error as { statusCode?: number }).statusCode;
  if (typeof status === "number") return status;
  const message = (error as Error).message ?? "";
  if (/\bforbidden\b/.test(message)) return 404;
  if (/\bnot_found\b|unknown fileId|not active|unknown session/.test(message)) return 404;
  if (/\bsession_limit\b|\bno_worker\b/.test(message)) return 503;
  return 500;
};

/** Query suffix that keeps `api_key` for native players that cannot send headers. */
export function tokenQuery(user: JellyfinUser): string {
  return user.auth.tokenSource === "query" ? `?api_key=${encodeURIComponent(user.token)}` : "";
}

/** Point every media URI of an FFmpeg playlist at the contained segment route. */
export function rewritePlaylist(text: string, base: string, query: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) {
      out.push(trimmed.replace(/URI="([^"]*)"/g, (match, uri: string) => SEGMENT_NAME.test(uri) ? `URI="${base}${uri}${query}"` : match));
      continue;
    }
    // Only plain file names may appear; anything else is dropped.
    if (SEGMENT_NAME.test(trimmed)) out.push(`${base}${trimmed}${query}`);
  }
  // Without this line, an app can take a playlist that still grows for a live channel and start at its end.
  if (out[0] === "#EXTM3U") out.splice(1, 0, "#EXT-X-START:TIME-OFFSET=0,PRECISE=YES");
  return `${out.join("\n")}\n`;
}

const safeFileName = (name: string, extension: string) => {
  const stem = name.normalize("NFKD").replace(/[^\w .()-]+/g, "").replace(/\s+/g, " ").trim().slice(0, 120) || "video";
  return `${stem}.${extension.replace(/[^a-z0-9]/gi, "") || "bin"}`;
};

export function registerStreamRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  const { deps, playSessions } = context;
  const appName = context.emby ? "Emby client" : "Jellyfin client";
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "Not Found" });

  /**
   * Authenticate, re-resolve live grants and resolve the item (or source)
   * plus `MediaSourceId`. Null after a reply was sent.
   */
  const authorizedTarget = async (request: FastifyRequest, reply: FastifyReply, tokenInTag = false) => {
    const rawItemId = routeParam(request, "itemId");
    const user = await context.requireUser(request, reply, tokenInTag);
    if (!user) return null;
    const serving = deps.source.serving();
    if (!serving || !deps.media) {
      await notFound(reply);
      return null;
    }
    const targetId = normalizeJellyfinId(rawItemId) ?? undefined;
    const ctx = await context.viewer(user, { enrich: false, progress: false, targetId });
    const target = resolvePlayable(ctx, rawItemId, queryParam(request, "MediaSourceId"));
    if (!target) {
      await notFound(reply);
      return null;
    }
    try {
      // The serving choke point, after the live grants were pushed above.
      await serving.invoke("authorize", { userId: user.userId, fileId: target.file.fileId });
    } catch {
      await notFound(reply);
      return null;
    }
    return { user, serving, target, ctx };
  };

  /** Contained real path of a file, or an HTTP status. */
  const containedPath = async (fileId: string): Promise<string | number> => {
    const media = deps.media!;
    let real: string;
    try {
      real = assertContained(await media.resolvePath(fileId));
    } catch (error) {
      return statusOf(error) === 403 ? 403 : 404;
    }
    return isInMediaRoot(await media.mediaRoots(), real) ? real : 403;
  };

  // Swiftfin measures the connection with this before it plays in its automatic quality, which is its default.
  app.get("/Playback/BitrateTest", async (request, reply) => {
    if (!await context.requireUser(request, reply)) return reply;
    const size = Number(queryParam(request, "size") ?? 102_400);
    if (!Number.isInteger(size) || size < 1 || size > 100_000_000) return reply.code(400).send({ error: "Bad Request" });
    // Random bytes, so that no proxy can compress the test.
    const block = randomBytes(Math.min(size, 65_536));
    const blocks = function* () {
      for (let left = size; left > 0; left -= block.length) yield left < block.length ? block.subarray(0, left) : block;
    };
    return reply.header("content-type", "application/octet-stream").header("content-length", size).header("cache-control", "no-store").send(Readable.from(blocks()));
  });

  // ---- Direct play ----
  const stream = async (request: FastifyRequest, reply: FastifyReply) => {
    // The Android TV app sends no token here. It repeats the ETag of the media source as `tag`.
    const found = await authorizedTarget(request, reply, true);
    if (!found) return reply;
    const path = await containedPath(found.target.file.fileId);
    if (typeof path === "number") return reply.code(path).send({ error: path === 403 ? "Forbidden" : "Not Found" });
    const session = playSessions.get(found.user.userId, queryParam(request, "PlaySessionId"));
    if (session && session.fileId === found.target.file.fileId) {
      await found.serving.invoke("session-touch", { sessionId: session.servingSessionId }).catch(() => undefined);
    }
    return serveFileBytes(request, reply, path, contentTypeFor(path));
  };
  app.get("/Videos/:itemId/stream", stream);
  app.get("/Videos/:itemId/stream.:ext", stream);
  if (context.emby) {
    app.get("/Videos/:itemId/original", stream);
    app.get("/Videos/:itemId/original.:ext", stream);
  }

  app.get("/Items/:itemId/Download", async (request, reply) => {
    const found = await authorizedTarget(request, reply);
    if (!found) return reply;
    const path = await containedPath(found.target.file.fileId);
    if (typeof path === "number") return reply.code(path).send({ error: path === 403 ? "Forbidden" : "Not Found" });
    reply.header("Content-Disposition", `attachment; filename="${safeFileName(found.target.node.name, extname(path).slice(1))}"`);
    return serveFileBytes(request, reply, path, contentTypeFor(path));
  });

  // ---- HLS fallback ----

  const startTranscode = (serving: JellyfinServing, servingSessionId: string, fileId: string, startPositionMs?: number) => {
    const media = deps.media!;
    return startHlsTranscode({
      invoke: (operation, payload) => serving.invoke(operation, payload),
      resolvePath: (id) => media.resolvePath(id),
      mediaRoots: () => media.mediaRoots(),
      ...(media.hlsRoot !== undefined ? { hlsRoot: media.hlsRoot } : {}),
      ...(media.resolveSegmentPath ? { resolveSegmentPath: (id: string, name: string) => media.resolveSegmentPath!(id, name) } : {}),
    }, servingSessionId, fileId, startPositionMs);
  };

  /** Contained real path of one finished output file, or null. At the end of a title, FFmpeg can leave an empty file. */
  const outputFile = (session: PlaySession, name: string): string | null => {
    const path = deps.media?.resolveSegmentPath?.(session.servingSessionId, name) ?? null;
    const real = path && existsSync(path) ? realpathSync(pathResolve(path)) : null;
    const file = real && isInHlsRoot(deps.media?.hlsRoot, real) ? statSync(real) : null;
    return file?.isFile() && file.size > 0 ? real : null;
  };

  /** Map a requested bitrate ceiling (kbps) onto a matching height tier when no explicit MaxHeight is given. */
  const heightForBitrateKbps = (kbps: number): number | undefined => {
    if (kbps <= 1_000) return 360;
    if (kbps <= 2_000) return 480;
    if (kbps <= 4_000) return 720;
    if (kbps <= 8_000) return 1080;
    return undefined;
  };

  /** Reuse the caller's live HLS session for this file, or open and start one. */
  const hlsSession = async (
    user: JellyfinUser,
    serving: JellyfinServing,
    target: PlayableTarget,
    playSessionId: string,
    startTicks: number | undefined,
    client: string,
    network: "local" | "remote",
    audioStreamIndex: number | undefined,
    quality?: { maxBitrateKbps?: number; maxHeight?: number },
  ): Promise<PlaySession | { status: number; error: string }> => {
    const startPositionMs = startTicks && startTicks > 0 ? Math.floor(startTicks / 10_000) : 0;
    const maxBitrateKbps = quality?.maxBitrateKbps;
    const maxHeight = quality?.maxHeight ?? (maxBitrateKbps !== undefined ? heightForBitrateKbps(maxBitrateKbps) : undefined);
    const existing = playSessions.get(user.userId, playSessionId);
    if (existing) {
      const state = await serving.invoke("session-state", { sessionId: existing.servingSessionId }).catch(() => null) as
        { closed?: boolean; userId?: string; workerAlive?: boolean; transcodeComplete?: boolean } | null;
      // A worker that finished the whole stream has exited; its output still serves the session.
      // A session on the full timeline starts its worker with the first segment.
      if (existing.mode === "hls" && existing.fileId === target.file.fileId && existing.audioStreamIndex === audioStreamIndex
        && existing.maxHeight === maxHeight && existing.maxBitrateKbps === maxBitrateKbps
        && state && !state.closed && state.userId === user.userId
        && (existing.timeline || ((state.workerAlive || state.transcodeComplete) && (existing.streamOffsetMs ?? 0) === startPositionMs))) {
        return existing;
      }
      // An app can report the start of playback first. That report opened a direct-play session.
      if (state && !state.closed) {
        await serving.invoke("close-session", { sessionId: existing.servingSessionId, reason: "client_restart" }).catch(() => undefined);
      }
    }
    let opened: { sessionId?: string; streamOffsetMs?: number; segmentMs?: number; durationMs?: number; maxBitrateKbps?: number; maxHeight?: number };
    try {
      await deps.source.prepareProbe?.(target.file.fileId);
      const capabilities = maxHeight !== undefined || maxBitrateKbps !== undefined
        ? {
            canPlayContainers: [] as string[],
            canPlayVideo: ["h264"],
            canPlayAudio: ["aac"],
            ...(maxHeight !== undefined ? { maxVideoHeight: maxHeight } : {}),
            ...(maxBitrateKbps !== undefined ? { maxBitrateKbps } : {}),
          }
        : undefined;
      opened = await serving.invoke("open-session", {
        userId: user.userId,
        fileId: target.file.fileId,
        mode: "hls",
        reason: `${appName} requested a transcode.`,
        client,
        network,
        fullTimeline: true,
        ...(capabilities ? { capabilities } : {}),
        ...(audioStreamIndex !== undefined ? { audioStreamIndex } : {}),
        ...(startPositionMs > 0 ? { startPositionMs } : {}),
      }) as typeof opened;
    } catch (error) {
      return { status: statusOf(error), error: "transcode session unavailable" };
    }
    const servingSessionId = String(opened.sessionId ?? "");
    const base: PlaySession = {
      userId: user.userId, playSessionId, itemId: target.node.id, fileId: target.file.fileId, servingSessionId, mode: "hls",
      ...(audioStreamIndex !== undefined ? { audioStreamIndex } : {}),
      ...(maxHeight !== undefined ? { maxHeight } : {}),
      ...(maxBitrateKbps !== undefined ? { maxBitrateKbps } : {}),
    };
    if (opened.segmentMs && opened.durationMs) {
      const session: PlaySession = { ...base, timeline: newTimeline(opened.segmentMs, opened.durationMs) };
      playSessions.set(session);
      return session;
    }
    const streamOffsetMs = typeof opened.streamOffsetMs === "number" && Number.isFinite(opened.streamOffsetMs) && opened.streamOffsetMs > 0
      ? opened.streamOffsetMs
      : 0;
    const started = await startTranscode(serving, servingSessionId, target.file.fileId).catch((error: unknown) => ({ ok: false as const, status: statusOf(error), error: "transcode failed" }));
    if (!started.ok) {
      await serving.invoke("close-session", { sessionId: servingSessionId, reason: "start_failed" }).catch(() => undefined);
      return { status: started.status, error: started.error };
    }
    const session: PlaySession = { ...base, streamOffsetMs };
    playSessions.set(session);
    return session;
  };

  /** Serve the rewritten media playlist of a running session. */
  const sendMediaPlaylist = (reply: FastifyReply, session: PlaySession, user: JellyfinUser) => {
    const base = `/Videos/${session.itemId}/hls/${session.playSessionId}/`;
    reply.header("content-type", HLS_CONTENT_TYPE).header("cache-control", "no-store");
    if (session.timeline) return reply.send(timelinePlaylist(session.timeline, base, tokenQuery(user)));
    const real = outputFile(session, "playlist.m3u8");
    if (!real) return reply.code(503).header("content-type", "application/json").send({ error: "HLS playlist is not ready" });
    return reply.send(rewritePlaylist(readFileSync(real, "utf8"), base, tokenQuery(user)));
  };

  const playlist = (kind: "master" | "main") => async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await authorizedTarget(request, reply);
    if (!found) return reply;
    if (request.method === "HEAD") {
      return reply.header("content-type", HLS_CONTENT_TYPE).header("cache-control", "no-store").send();
    }
    const presented = queryParam(request, "PlaySessionId");
    const playSessionId = validPlaySessionId(presented) ? presented : newPlaySessionId();
    const startTicks = Number(queryParam(request, "StartTimeTicks"));
    const audio = queryParam(request, "AudioStreamIndex");
    const rawBitrate = Number(queryParam(request, "VideoBitrate") ?? queryParam(request, "MaxStreamingBitrate"));
    const maxBitrateKbps = Number.isFinite(rawBitrate) && rawBitrate > 0 ? Math.max(250, Math.floor(rawBitrate / 1000)) : undefined;
    const rawHeight = Number(queryParam(request, "MaxHeight") ?? queryParam(request, "Height"));
    const maxHeight = Number.isFinite(rawHeight) && rawHeight >= 144 ? Math.min(4320, Math.floor(rawHeight)) : undefined;
    const session = await hlsSession(found.user, found.serving, found.target, playSessionId,
      Number.isFinite(startTicks) ? startTicks : undefined, found.user.auth.client ?? appName, context.network(request),
      /^\d{1,4}$/.test(audio ?? "") ? Number(audio) : undefined,
      maxBitrateKbps !== undefined || maxHeight !== undefined ? { maxBitrateKbps, maxHeight } : undefined);
    if ("status" in session) return reply.code(session.status).send({ error: session.error });
    if (kind === "main") return sendMediaPlaylist(reply, session, found.user);
    const bandwidth = session.maxBitrateKbps ? Math.min(2_700_000, session.maxBitrateKbps * 1000) : 2_700_000;
    const lines = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},CODECS="avc1.640028,mp4a.40.2"`,
      `/Videos/${session.itemId}/hls/${session.playSessionId}/playlist.m3u8${tokenQuery(found.user)}`,
    ];
    return reply.header("content-type", HLS_CONTENT_TYPE).header("cache-control", "no-store").send(`${lines.join("\n")}\n`);
  };
  app.get("/Videos/:itemId/master.m3u8", playlist("master"));
  app.get("/Videos/:itemId/main.m3u8", playlist("main"));

  app.get("/Videos/:itemId/hls/:playSessionId/:segment", async (request, reply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const segment = routeParam(request, "segment") ?? "";
    const playSessionId = routeParam(request, "playSessionId");
    const session = playSessions.get(user.userId, playSessionId);
    const itemId = normalizeJellyfinId(routeParam(request, "itemId"));
    const serving = deps.source.serving();
    if (!session || !serving || !itemId || session.itemId !== itemId || !SEGMENT_NAME.test(segment)) return notFound(reply);
    try {
      // Live grants, then the serving choke point and session ownership.
      const libraries = await serving.resolveLibraryAccess(user.userId, user.role === "admin");
      await serving.invoke("set-viewer", { userId: user.userId, libraries: [...libraries] });
      await serving.invoke("authorize", { userId: user.userId, fileId: session.fileId });
      const state = await serving.invoke("session-state", { sessionId: session.servingSessionId }) as { closed?: boolean; userId?: string; fileId?: string };
      if (state.closed || state.userId !== user.userId || state.fileId !== session.fileId) return notFound(reply);
      await serving.invoke("session-touch", { sessionId: session.servingSessionId });
    } catch {
      return notFound(reply);
    }
    if (segment === "playlist.m3u8") return sendMediaPlaylist(reply, session, user);
    let real: string | null;
    if (session.timeline) {
      const { timeline, servingSessionId, fileId } = session;
      const index = segmentIndex(timeline, segment);
      if (index === null) return notFound(reply);
      const found = await timelineSegment(timeline, index, {
        file: (wanted) => outputFile(session, segmentName(wanted)),
        state: async () => {
          const state = await serving.invoke("session-state", { sessionId: servingSessionId }).catch(() => null) as
            { closed?: boolean; workerAlive?: boolean; transcodeComplete?: boolean } | null;
          return state && !state.closed ? { running: state.workerAlive === true, complete: state.transcodeComplete === true } : null;
        },
        start: async (first) => (await startTranscode(serving, servingSessionId, fileId, first * timeline.segmentMs)).ok,
        gone: () => reply.raw.destroyed,
      });
      if (found === null) return reply.code(503).send({ error: "transcode session unavailable" });
      // The sound or the container can be longer than the picture. There is nothing more to play.
      if (found === "end") return reply.header("content-type", "video/mp2t").header("cache-control", "no-store").send(EMPTY_SEGMENT);
      real = found;
    } else {
      real = outputFile(session, segment);
    }
    if (!real) return notFound(reply);
    const extension = extname(real).toLowerCase();
    return reply
      .header("content-type", extension === ".ts" ? "video/mp2t" : extension === ".m4s" || extension === ".mp4" ? "video/mp4" : "application/octet-stream")
      .header("content-length", String(statSync(real).size))
      .header("cache-control", "no-store")
      .send(createReadStream(real));
  });
}
