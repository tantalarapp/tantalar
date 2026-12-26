/**
 * Jellyfin external subtitle delivery.
 *
 * Only uploaded external text tracks (SRT) are served, as SRT or WebVTT.
 * Embedded tracks stay inside the media file (DeliveryMethod "Embed") and
 * their subtitle URLs return 404. Each request authenticates and re-checks
 * the viewer's live grants.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { MediaProbeDetail } from "../media-probe.js";
import type { JellyfinServing } from "./catalog.js";
import { normalizeJellyfinId } from "./ids.js";
import { resolvePlayable } from "./playback.js";
import { routeParam, type JellyfinRouteContext } from "./server.js";

export interface ExternalSubtitle {
  /** Jellyfin MediaStream index: after every probed stream of the file. */
  index: number;
  trackId: string;
  lang: string;
  format: "srt";
}

/**
 * Uploaded external SRT tracks of a file, in upload order. Indexes start
 * after the highest probed stream index so they never collide.
 */
export async function externalSubtitleTracks(
  serving: JellyfinServing,
  userId: string,
  fileId: string,
  probe: MediaProbeDetail | undefined,
): Promise<ExternalSubtitle[]> {
  const inventory = await serving.invoke("subtitle-inventory", { userId, fileId }).catch(() => ({ tracks: [] })) as {
    tracks?: Array<{ trackId?: unknown; lang?: unknown; format?: unknown; source?: unknown }>;
  };
  const base = (probe?.streams ?? []).reduce((max, stream) => Math.max(max, stream.index), -1) + 1;
  const external = (inventory.tracks ?? []).filter((track) => track.source === "external");
  const out: ExternalSubtitle[] = [];
  external.forEach((track, position) => {
    if (track.format !== "srt" || typeof track.trackId !== "string") return;
    out.push({ index: base + position, trackId: track.trackId, lang: typeof track.lang === "string" && track.lang ? track.lang : "und", format: "srt" });
  });
  return out;
}

const TIMING = /^(\s*)((?:\d+:)?\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[,.]\d{1,3})(.*)$/;

const normalizeText = (text: string) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

/** `HH:MM:SS.mmm` (or `,` for SRT) from an SRT or VTT timestamp. */
function timestamp(value: string, separator: "." | ","): string {
  const [clock = "0", fraction = "0"] = value.split(/[,.]/);
  const parts = clock.split(":");
  while (parts.length < 3) parts.unshift("00");
  const [hours, minutes, seconds] = parts.map((part) => part.padStart(2, "0"));
  return `${hours}:${minutes}:${seconds}${separator}${fraction.padEnd(3, "0").slice(0, 3)}`;
}

export function isWebVtt(text: string): boolean {
  return /^WEBVTT(?:[ \t].*)?$/m.test(normalizeText(text).split("\n", 1)[0] ?? "");
}

/** Position and style tags such as {\an8}. WebVTT has no such syntax, so a player shows them as text. */
const ASS_TAG = /\{\\[^}]*\}/g;

/** SRT to WebVTT. A file that is already WebVTT passes through. */
export function srtToVtt(text: string): string {
  const source = normalizeText(text);
  if (isWebVtt(source)) return source;
  const lines = source.split("\n").map((line) => {
    const match = TIMING.exec(line);
    return match ? `${timestamp(match[2]!, ".")} --> ${timestamp(match[3]!, ".")}` : line.replace(ASS_TAG, "");
  });
  return `WEBVTT\n\n${lines.join("\n").trim()}\n`;
}

/** WebVTT to SRT: header and notes removed, cues numbered, settings dropped. */
export function vttToSrt(text: string): string {
  const source = normalizeText(text);
  if (!isWebVtt(source)) return source;
  const blocks = source.split(/\n{2,}/).slice(1);
  const cues: string[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const at = lines.findIndex((line) => TIMING.test(line));
    if (at < 0) continue; // NOTE, STYLE and REGION blocks
    const match = TIMING.exec(lines[at]!)!;
    const body = lines.slice(at + 1).join("\n").trim();
    cues.push(`${cues.length + 1}\n${timestamp(match[2]!, ",")} --> ${timestamp(match[3]!, ",")}\n${body}`);
  }
  return cues.length ? `${cues.join("\n\n")}\n` : "";
}

export function registerSubtitleRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "Not Found" });

  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const format = (routeParam(request, "format") ?? "").toLowerCase();
    if (format !== "vtt" && format !== "srt") return notFound(reply);
    const index = Number(routeParam(request, "index"));
    if (!Number.isSafeInteger(index) || index < 0) return notFound(reply);
    const serving = context.deps.source.serving();
    if (!serving) return notFound(reply);
    // Live grants on every request (the light catalog re-resolves them).
    const targetId = normalizeJellyfinId(routeParam(request, "itemId")) ?? undefined;
    const ctx = await context.viewer(user, { enrich: false, progress: false, targetId });
    const target = resolvePlayable(ctx, routeParam(request, "itemId"), routeParam(request, "sourceId"));
    if (!target) return notFound(reply);
    await context.deps.source.prepareProbe?.(target.file.fileId);
    const track = (await externalSubtitleTracks(serving, user.userId, target.file.fileId, ctx.catalog.probe(target.file.fileId)))
      .find((candidate) => candidate.index === index);
    if (!track) return notFound(reply);
    let content: string;
    try {
      const out = await serving.invoke("subtitle-content", { userId: user.userId, trackId: track.trackId }) as { content?: unknown };
      if (typeof out.content !== "string") return notFound(reply);
      content = out.content;
    } catch {
      return notFound(reply);
    }
    return reply
      .header("content-type", format === "vtt" ? "text/vtt; charset=utf-8" : "application/x-subrip; charset=utf-8")
      .header("cache-control", "private, no-store")
      .send(format === "vtt" ? srtToVtt(content) : vttToSrt(content));
  };

  for (const base of context.emby ? ["Videos", "Items"] : ["Videos"]) {
    app.get(`/${base}/:itemId/:sourceId/Subtitles/:index/Stream.:format`, handler);
    app.get(`/${base}/:itemId/:sourceId/Subtitles/:index/:startTicks/Stream.:format`, handler);
  }
}
