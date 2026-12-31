/**
 * Jellyfin PlaybackInfo: `GET|POST /Items/:itemId/PlaybackInfo`.
 *
 * Direct play is the default. A non-empty `DeviceProfile.DirectPlayProfiles`
 * that does not accept the file, `EnableDirectPlay: false` or a source above
 * `MaxStreamingBitrate` switches that source to the HLS fallback.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { normalizeJellyfinId, sameUserId } from "./ids.js";
import { newPlaySessionId, playbackMediaSources, resolvePlayable, validPlaySessionId, type DeviceProfile } from "./playback.js";
import { queryListParam, queryParam, routeParam, type JellyfinRouteContext } from "./server.js";
import { externalSubtitleTracks, type ExternalSubtitle } from "./subtitles.js";
import { isLocalAddress } from "../serving.js";

const PROXY_HEADERS = ["forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];

/** Addresses and names that only a home network or a tailnet resolves. */
function isHomeHost(host: string): boolean {
  if (/^[\d.]+$/.test(host) || host.includes(":")) {
    const [first, second] = host.split(".").map(Number);
    return isLocalAddress(host) || host.startsWith("fd7a:115c:a1e0:") || (first === 100 && second! >= 64 && second! <= 127);
  }
  return !host.includes(".") || /\.(local|lan|home|internal|home\.arpa|ts\.net)$/.test(host);
}

/**
 * Origin of a request that reached this listener without a proxy. The app used
 * this plain address for its sign-in, so a path with the token shows nothing new.
 * Null when the address could be public or behind an unknown HTTPS proxy: there
 * a plain address could send the token unprotected over the internet.
 */
function homeOrigin(request: FastifyRequest): string | null {
  // A proxy without header settings, for example nginx, closes the connection after each request. An app keeps it open.
  if (PROXY_HEADERS.some((name) => request.headers[name] !== undefined) || request.headers.connection === "close") return null;
  const host = String(request.headers.host ?? "").toLowerCase();
  const name = /^(?:\[([\da-f:.]+)\]|([a-z\d._-]+))(?::\d{1,5})?$/.exec(host);
  return name && isHomeHost((name[1] ?? name[2])!) ? `${request.protocol}://${host}` : null;
}

/** Value from the JSON body (case-insensitive key) or else the query. */
export function inputParam(request: FastifyRequest, name: string): unknown {
  const body = request.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const wanted = name.toLowerCase();
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (key.toLowerCase() === wanted && value !== null && value !== undefined) return value;
    }
  }
  return queryParam(request, name);
}

export function inputNumber(request: FastifyRequest, name: string): number | undefined {
  const raw = inputParam(request, name);
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isFinite(value) ? value : undefined;
}

export function inputBoolean(request: FastifyRequest, name: string): boolean | undefined {
  const raw = inputParam(request, name);
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") return raw.toLowerCase() === "true" ? true : raw.toLowerCase() === "false" ? false : undefined;
  return undefined;
}

export function inputString(request: FastifyRequest, name: string): string | undefined {
  const raw = inputParam(request, name);
  return typeof raw === "string" ? raw : undefined;
}

const DEFAULT_SLOW_PLAYBACK_INFO_MS = 5_000;

export function registerPlaybackRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  const slowThresholdMs = context.deps.slowPlaybackInfoMs ?? DEFAULT_SLOW_PLAYBACK_INFO_MS;
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    const startedAt = performance.now();
    let logItemId = routeParam(request, "itemId") ?? "";
    let logClient = "";
    try {
      const user = await context.requireUser(request, reply);
      if (!user) return reply;
      logClient = user.record.client;
      const bodyUser = inputString(request, "UserId");
      if (bodyUser && !sameUserId(bodyUser, user.userId)) return reply.code(403).send({ error: "Forbidden" });
      const targetId = normalizeJellyfinId(routeParam(request, "itemId")) ?? undefined;
      const ctx = await context.viewer(user, { enrich: false, progress: false, targetId });
      const target = resolvePlayable(ctx, routeParam(request, "itemId"), undefined);
      if (!target) return reply.code(404).send({ error: "Not Found" });
      logItemId = target.node.id;
      await ctx.catalog.ensureEnriched([target.node], { allFiles: true });
      const requestedSource = inputString(request, "MediaSourceId");
      const only = requestedSource ? resolvePlayable(ctx, target.node.id, requestedSource) : null;
      if (requestedSource && !only) return reply.code(404).send({ error: "Not Found" });

      const presented = inputString(request, "PlaySessionId");
      const playSessionId = validPlaySessionId(presented) ? presented : newPlaySessionId();
      const profile = inputParam(request, "DeviceProfile");
      const serving = context.deps.source.serving();
      const subtitles = new Map<string, ExternalSubtitle[]>();
      if (serving) {
        for (const file of ctx.catalog.files(target.node)) {
          if (only && only.file.fileId !== file.fileId) continue;
          await context.deps.source.prepareProbe?.(file.fileId);
          subtitles.set(file.fileId, await externalSubtitleTracks(serving, user.userId, file.fileId, ctx.catalog.probe(file.fileId)));
        }
      }
      const sources = playbackMediaSources(ctx, target.node, {
        itemId: target.node.id,
        playSessionId,
        token: user.token,
        enableDirectPlay: inputBoolean(request, "EnableDirectPlay") !== false,
        enableTranscoding: inputBoolean(request, "EnableTranscoding") !== false,
        maxStreamingBitrate: inputNumber(request, "MaxStreamingBitrate"),
        maxHeight: inputNumber(request, "MaxHeight") ?? inputNumber(request, "Height"),
        startTimeTicks: inputNumber(request, "StartTimeTicks"),
        audioStreamIndex: inputNumber(request, "AudioStreamIndex"),
        subtitleStreamIndex: inputNumber(request, "SubtitleStreamIndex"),
        profile: profile && typeof profile === "object" ? profile as DeviceProfile : undefined,
      }, subtitles, only?.file);
      // Findroid rebuilds File URLs without credentials. For Http sources it uses
      // Path verbatim. A verified proxy has a configured, trusted HTTPS origin.
      const origin = context.deps.remote?.publicOrigin(request) ?? homeOrigin(request);
      if (origin && user.record.client.toLowerCase() === "findroid") {
        for (const source of sources) {
          if (typeof source.DirectStreamUrl !== "string") continue;
          source.Protocol = "Http";
          source.Path = origin + source.DirectStreamUrl;
        }
      }
      reply.header("cache-control", "private, no-store");
      return { MediaSources: sources, PlaySessionId: playSessionId };
    } finally {
      const elapsedMs = Math.round(performance.now() - startedAt);
      if (elapsedMs >= slowThresholdMs) {
        context.deps.log?.warn(
          { protocol: context.emby ? "emby" : "jellyfin", itemId: logItemId, client: logClient, elapsedMs },
          `PlaybackInfo took ${elapsedMs}ms`,
        );
      }
    }
  };
  app.get("/Items/:itemId/PlaybackInfo", handler);
  app.post("/Items/:itemId/PlaybackInfo", handler);

  const segmentTypeOf = (kind: "intro" | "recap" | "credits"): "Intro" | "Recap" | "Outro" =>
    kind === "intro" ? "Intro" : kind === "recap" ? "Recap" : "Outro";

  app.get("/MediaSegments/:itemId", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const targetId = normalizeJellyfinId(routeParam(request, "itemId")) ?? undefined;
    const ctx = await context.viewer(user, { enrich: false, progress: false, targetId });
    const target = resolvePlayable(ctx, routeParam(request, "itemId"), undefined);
    if (!target) return reply.code(404).send({ error: "Not Found" });
    const file = ctx.catalog.files(target.node)[0];
    const cached = file && context.deps.mediaSegments
      ? await context.deps.mediaSegments.get(file.fileId)
      : null;
    const rawTypes = queryListParam(request, "includeSegmentTypes");
    const allowed = rawTypes
      ? new Set(rawTypes.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean))
      : null;
    const items = (cached?.segments ?? [])
      .map((seg, index) => {
        const type = segmentTypeOf(seg.kind);
        return {
          Id: `${target.node.id}-${seg.kind}-${index}`,
          ItemId: target.node.id,
          Type: type,
          StartTicks: Math.round(seg.startSec * 10_000_000),
          EndTicks: Math.round(seg.endSec * 10_000_000),
        };
      })
      .filter((item) => !allowed || allowed.has(item.Type.toLowerCase()));
    reply.header("cache-control", "private, no-store");
    return { Items: items, TotalRecordCount: items.length, StartIndex: 0 };
  });
}
