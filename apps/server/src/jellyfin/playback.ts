/**
 * Jellyfin playback decision.
 *
 * Resolves a client item or media-source ID inside the viewer catalog,
 * builds `MediaSourceInfo` objects for PlaybackInfo and decides between
 * direct play (the default) and the HLS transcode fallback.
 *
 * This layer keeps the synthetic `<id>.<ext>` name in Path. The route
 * substitutes an authenticated HTTPS URL for proxied Findroid direct play.
 */
import { randomBytes } from "node:crypto";
import type { MediaProbeDetail } from "../media-probe.js";
import type { CatalogFile, EpisodeNode, MovieNode } from "./catalog.js";
import { itemName, mediaSources, type DtoContext } from "./dto.js";
import { jellyfinItemId, naturalKeys, normalizeJellyfinId } from "./ids.js";
import type { ExternalSubtitle } from "./subtitles.js";
import type { Timeline } from "./timeline.js";

export type PlayableNode = MovieNode | EpisodeNode;

export interface PlayableTarget {
  node: PlayableNode;
  file: CatalogFile;
  /** Jellyfin media source ID of the file. */
  sourceId: string;
}

export const mediaSourceId = (idKey: string, fileId: string) => jellyfinItemId(idKey, naturalKeys.mediaSource(fileId));

export const newPlaySessionId = () => randomBytes(16).toString("hex");

const isPlayable = (node: { type: string } | null): node is PlayableNode => node?.type === "Movie" || node?.type === "Episode";

/**
 * Resolve `{itemId}` (an item ID or a media source ID) and an optional
 * `MediaSourceId` inside the viewer's grants. Null means 404.
 */
export function resolvePlayable(ctx: DtoContext, rawItemId: string | undefined, rawSourceId?: string): PlayableTarget | null {
  const id = normalizeJellyfinId(rawItemId);
  if (!id) return null;
  const wanted = rawSourceId === undefined || rawSourceId === "" ? null : normalizeJellyfinId(rawSourceId);
  if (rawSourceId !== undefined && rawSourceId !== "" && !wanted) return null;
  const pick = (node: PlayableNode): PlayableTarget | null => {
    const files = ctx.catalog.files(node);
    // Jellyfin clients may send the item ID as the source ID of its primary version.
    const file = wanted === null || wanted === node.id ? files[0]
      : files.find((candidate) => mediaSourceId(ctx.idKey, candidate.fileId) === wanted);
    return file ? { node, file, sourceId: mediaSourceId(ctx.idKey, file.fileId) } : null;
  };
  const node = ctx.catalog.get(id);
  if (isPlayable(node)) return pick(node);
  if (node) return null;
  // Not an item: try the ID as a media source ID of a visible version.
  const hit = ctx.catalog.structure.byMediaSourceId.get(id);
  if (hit && ctx.catalog.shared.items.has(hit.file.fileId) && ctx.catalog.allowedLibraries.has(hit.file.libraryId)) {
    if (wanted !== null && wanted !== id) return null;
    return { node: hit.node, file: hit.file, sourceId: id };
  }
  return null;
}

// ---- Device profile matching ----

export interface DirectPlayProfile {
  Container?: string;
  Type?: string;
  VideoCodec?: string;
  AudioCodec?: string;
}

export interface DeviceProfile {
  DirectPlayProfiles?: DirectPlayProfile[];
  TranscodingProfiles?: unknown[];
  CodecProfiles?: unknown[];
  SubtitleProfiles?: Array<{ Format?: string; Method?: string }>;
}

const CONTAINER_ALIASES: Readonly<Record<string, string>> = {
  matroska: "mkv", mk3d: "mkv", mpegts: "ts", m2ts: "ts", mts: "ts", m4v: "mp4",
};
const CODEC_ALIASES: Readonly<Record<string, string>> = {
  avc: "h264", avc1: "h264", h265: "hevc", hvc1: "hevc", hev1: "hevc", ec3: "eac3", dca: "dts",
};
const canonContainer = (value: string) => CONTAINER_ALIASES[value] ?? value;
const canonCodec = (value: string) => CODEC_ALIASES[value] ?? value;
const listOf = (value: unknown, canon: (value: string) => string) =>
  typeof value === "string" ? value.split(/[,|]/).map((part) => canon(part.trim().toLowerCase())).filter(Boolean) : [];

/**
 * True when one Video direct-play profile accepts the container, the video
 * codec and the selected (or default) audio codec of the file.
 */
export function profileAllowsDirectPlay(
  profiles: readonly DirectPlayProfile[],
  container: string,
  probe: MediaProbeDetail | undefined,
  audioStreamIndex?: number,
): boolean {
  const streams = probe?.streams ?? [];
  const video = streams.find((stream) => stream.type === "video");
  const audios = streams.filter((stream) => stream.type === "audio");
  const audio = audios.find((stream) => stream.index === audioStreamIndex) ?? audios.find((stream) => stream.isDefault) ?? audios[0];
  const videoCodec = video?.codec ? canonCodec(video.codec.toLowerCase()) : null;
  const audioCodec = (audio?.rawCodec ?? audio?.codec)?.toLowerCase();
  const fileContainer = canonContainer(container.toLowerCase());
  return profiles.some((profile) => {
    if (profile.Type !== undefined && String(profile.Type).toLowerCase() !== "video") return false;
    const containers = listOf(profile.Container, canonContainer);
    if (containers.length > 0 && !containers.includes(fileContainer)) return false;
    const videoCodecs = listOf(profile.VideoCodec, canonCodec);
    if (videoCodecs.length > 0 && (!videoCodec || !videoCodecs.includes(videoCodec))) return false;
    const audioCodecs = listOf(profile.AudioCodec, canonCodec);
    if (audioCodecs.length > 0 && audioCodec && !audioCodecs.includes(canonCodec(audioCodec))) return false;
    return true;
  });
}

/**
 * True when the app can play only the first sound track of a file and the
 * viewer chose another one. An Emby web app says so in its codec profiles.
 */
function cannotSwitchAudio(profile: DeviceProfile | undefined, probe: MediaProbeDetail | undefined, audioStreamIndex?: number): boolean {
  const first = probe?.streams.find((stream) => stream.type === "audio");
  if (audioStreamIndex === undefined || !first || first.index === audioStreamIndex || !Array.isArray(profile?.CodecProfiles)) return false;
  return (profile.CodecProfiles as Array<{ Type?: unknown; Conditions?: unknown } | null>).some((codec) => codec?.Type === "VideoAudio"
    && Array.isArray(codec.Conditions) && codec.Conditions.some((rule: { Property?: unknown; Condition?: unknown; Value?: unknown } | null) =>
      rule?.Property === "IsSecondaryAudio" && rule.Condition === "Equals" && String(rule.Value).toLowerCase() === "false"));
}

/**
 * File format for an uploaded SRT track. As in Jellyfin, SRT itself wins over
 * a conversion when the app accepts it as a separate file. WebVTT is the default.
 */
function externalSubtitleFormat(profile: DeviceProfile | undefined): "srt" | "vtt" {
  const profiles = Array.isArray(profile?.SubtitleProfiles) ? profile.SubtitleProfiles : [];
  return profiles.some((item) => String(item?.Method).toLowerCase() === "external"
    && ["srt", "subrip"].includes(String(item?.Format).toLowerCase())) ? "srt" : "vtt";
}

export interface PlaybackRequest {
  itemId: string;
  playSessionId: string;
  /** Token for URLs that native players fetch without headers. */
  token: string;
  enableDirectPlay: boolean;
  enableTranscoding: boolean;
  maxStreamingBitrate?: number;
  maxHeight?: number;
  startTimeTicks?: number;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  profile?: DeviceProfile;
}

/**
 * One `MediaSourceInfo` per visible version of the node, with the playback
 * decision and external subtitle tracks.
 */
export function playbackMediaSources(
  ctx: DtoContext,
  node: PlayableNode,
  request: PlaybackRequest,
  externalSubtitles: ReadonlyMap<string, readonly ExternalSubtitle[]>,
  only?: CatalogFile,
): Array<Record<string, unknown>> {
  const files = ctx.catalog.files(node);
  const sources = mediaSources(ctx, node, itemName(ctx, node));
  const out: Array<Record<string, unknown>> = [];
  files.forEach((file, position) => {
    if (only && only.fileId !== file.fileId) return;
    const source = sources[position]!;
    const sourceId = String(source.Id);
    const probe = ctx.catalog.probe(file.fileId);
    const profiles = request.profile?.DirectPlayProfiles ?? [];
    const bitrate = typeof source.Bitrate === "number" ? source.Bitrate : undefined;
    const overBitrate = request.maxStreamingBitrate !== undefined && request.maxStreamingBitrate > 0
      && bitrate !== undefined && bitrate > request.maxStreamingBitrate;
    const direct = request.enableDirectPlay && !overBitrate
      && (profiles.length === 0 || profileAllowsDirectPlay(profiles, file.container, probe, request.audioStreamIndex))
      && !(ctx.emby && cannotSwitchAudio(request.profile, probe, request.audioStreamIndex));
    const auth = `api_key=${encodeURIComponent(request.token)}`;
    const rawStreams = (source.MediaStreams as Array<Record<string, unknown>>);
    // HLS transcodes do not carry embedded subtitle tracks inside the stream, so
    // only expose embedded subtitles on direct play and external subtitles always.
    const streams = rawStreams
      .filter((stream) => direct || stream.Type !== "Subtitle")
      .map((stream) => (stream.Type === "Subtitle" ? { ...stream, DeliveryMethod: "Embed" } : stream));
    for (const track of externalSubtitles.get(file.fileId) ?? []) {
      streams.push({
        Index: track.index,
        Type: "Subtitle",
        // The FFmpeg name, as Jellyfin sends it. Findroid does not know "srt".
        Codec: ctx.emby ? "srt" : "subrip",
        Language: track.lang,
        DisplayTitle: `${track.lang} - ${track.format.toUpperCase()} - External`,
        IsDefault: false,
        IsForced: false,
        IsHearingImpaired: false,
        IsOriginal: false,
        IsExternal: true,
        IsInterlaced: false,
        VideoRange: "Unknown",
        VideoRangeType: "Unknown",
        IsTextSubtitleStream: true,
        SupportsExternalStream: true,
        DeliveryMethod: "External",
        DeliveryUrl: `/Videos/${request.itemId}/${sourceId}/Subtitles/${track.index}/Stream.${externalSubtitleFormat(request.profile)}?${auth}`,
        IsExternalUrl: false,
        ...(ctx.emby ? { VideoRange: undefined, VideoRangeType: undefined, DeliveryFormat: externalSubtitleFormat(request.profile), Protocol: "File" } : {}),
      });
    }
    const audio = streams.find((stream) => stream.Type === "Audio" && stream.Index === request.audioStreamIndex);
    // An Emby app shows only the subtitle that the server names here. HLS does not carry the ones inside the file.
    const subtitle = ctx.emby ? streams.find((stream) => stream.Type === "Subtitle" && stream.Index === request.subtitleStreamIndex
      && (direct || stream.DeliveryMethod === "External")) : undefined;
    const info: Record<string, unknown> = {
      ...source,
      ...(audio ? { DefaultAudioStreamIndex: audio.Index } : {}),
      ...(subtitle ? { DefaultSubtitleStreamIndex: subtitle.Index } : {}),
      MediaStreams: streams,
      SupportsDirectPlay: direct,
      SupportsDirectStream: direct,
      SupportsTranscoding: !direct && request.enableTranscoding,
    };
    if (direct) {
      // The Android TV app builds its own stream address without a token, but it repeats this value in it.
      if (!ctx.emby) info.ETag = request.token;
      info.DirectStreamUrl = `/Videos/${request.itemId}/${ctx.emby ? "original" : "stream"}.${file.container}?Static=true&MediaSourceId=${sourceId}`
        + `&PlaySessionId=${request.playSessionId}&${auth}`;
    } else if (request.enableTranscoding) {
      const start = request.startTimeTicks && request.startTimeTicks > 0 ? `&StartTimeTicks=${Math.floor(request.startTimeTicks)}` : "";
      const bitrateParam = request.maxStreamingBitrate && request.maxStreamingBitrate > 0
        ? `&VideoBitrate=${Math.floor(request.maxStreamingBitrate)}` : "";
      const heightParam = request.maxHeight && request.maxHeight > 0
        ? `&MaxHeight=${Math.floor(request.maxHeight)}` : "";
      info.TranscodingUrl = `/Videos/${request.itemId}/master.m3u8?MediaSourceId=${sourceId}`
        + `&PlaySessionId=${request.playSessionId}${start}${audio ? `&AudioStreamIndex=${String(audio.Index)}` : ""}${bitrateParam}${heightParam}&${auth}`;
      info.TranscodingSubProtocol = "hls";
      info.TranscodingContainer = "ts";
    }
    out.push(info);
  });
  return out;
}

// ---- Client play sessions ----

export interface PlaySession {
  userId: string;
  playSessionId: string;
  /** Normalized Jellyfin item ID the session plays. */
  itemId: string;
  fileId: string;
  /** Session ID inside the serving plugin. */
  servingSessionId: string;
  mode: "direct" | "hls";
  /** Sound track that the app chose for an HLS session. */
  audioStreamIndex?: number;
  /** Requested maximum output video height for a transcoded HLS session. */
  maxHeight?: number;
  /** Requested maximum output bitrate (kbps) for a transcoded HLS session. */
  maxBitrateKbps?: number;
  /** Source offset applied to an HLS transcode session (ms). */
  streamOffsetMs?: number;
  /** The app sees the full title and may ask for any segment. Its positions need no offset. */
  timeline?: Timeline;
}

/**
 * Maps a client's PlaySessionId to a serving session. Keys include the user,
 * so a PlaySessionId from another account never resolves. Bounded; the
 * oldest entries go first.
 */
export class PlaySessionRegistry {
  static readonly MAX = 2_000;
  readonly #sessions = new Map<string, PlaySession>();

  static key(userId: string, playSessionId: string) {
    return `${userId}\0${playSessionId}`;
  }

  get(userId: string, playSessionId: string | undefined): PlaySession | undefined {
    return playSessionId ? this.#sessions.get(PlaySessionRegistry.key(userId, playSessionId)) : undefined;
  }

  set(session: PlaySession): void {
    const key = PlaySessionRegistry.key(session.userId, session.playSessionId);
    this.#sessions.delete(key);
    this.#sessions.set(key, session);
    while (this.#sessions.size > PlaySessionRegistry.MAX) {
      const oldest = this.#sessions.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#sessions.delete(oldest);
    }
  }

  delete(userId: string, playSessionId: string): void {
    this.#sessions.delete(PlaySessionRegistry.key(userId, playSessionId));
  }
}

/** Valid client PlaySessionId: bounded and path-safe. */
export function validPlaySessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}
