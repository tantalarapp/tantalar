import type { PlaybackVersion } from "@tantalar/contracts";
import { WEB_CAPABILITIES, type PlaybackPreferences, type PlayerCapabilities } from "../api";
import type { RemuxLabelled } from "../components/RemuxTag";
import { airplayPickerSupported, playsNativeHls } from "./engine";

/** MIME probes for each codec name the server understands. A codec counts when any probe passes. */
const VIDEO_PROBES: Readonly<Record<string, readonly string[]>> = {
  h264: ['video/mp4; codecs="avc1.640028"'],
  hevc: ['video/mp4; codecs="hvc1.1.6.L120.90"', 'video/mp4; codecs="hev1.1.6.L120.90"'],
  av1: ['video/mp4; codecs="av01.0.08M.08"', 'video/webm; codecs="av01.0.08M.08"'],
  vp9: ['video/webm; codecs="vp9"', 'video/webm; codecs="vp09.00.40.08"'],
  vp8: ['video/webm; codecs="vp8"'],
};
const AUDIO_PROBES: Readonly<Record<string, readonly string[]>> = {
  aac: ['audio/mp4; codecs="mp4a.40.2"'],
  mp3: ["audio/mpeg"],
  opus: ['audio/webm; codecs="opus"', 'audio/mp4; codecs="opus"'],
  vorbis: ['audio/webm; codecs="vorbis"'],
  flac: ["audio/flac", 'audio/mp4; codecs="flac"'],
  ac3: ['audio/mp4; codecs="ac-3"'],
  eac3: ['audio/mp4; codecs="ec-3"'],
};
const WEBM_VIDEO = ["vp8", "vp9", "av1"];

export interface BrowserCodecs {
  readonly containers: readonly string[];
  readonly video: readonly string[];
  readonly audio: readonly string[];
}

/**
 * Ask the browser which containers and codecs it decodes. The existing MP4, H.264, AAC and MP3
 * declaration stays as the floor, so a browser that answers nothing keeps today's behaviour.
 */
export function probeBrowserCodecs(): BrowserCodecs {
  let probe: (type: string) => boolean = () => false;
  try {
    const element = document.createElement("video");
    if (typeof element.canPlayType === "function") probe = type => element.canPlayType(type) !== "";
  } catch { /* Without a DOM only the floor applies. */ }
  const supported = (table: Readonly<Record<string, readonly string[]>>) =>
    Object.entries(table).filter(([, types]) => types.some(probe)).map(([codec]) => codec);
  const video = [...new Set([...WEB_CAPABILITIES.canPlayVideo, ...supported(VIDEO_PROBES)])];
  const audio = [...new Set([...WEB_CAPABILITIES.canPlayAudio, ...supported(AUDIO_PROBES)])];
  const webm = WEBM_VIDEO.some(codec => VIDEO_PROBES[codec]!.some(type => type.startsWith("video/webm") && probe(type)));
  const m4v = probe('video/mp4; codecs="avc1.640028"');
  return { containers: [...WEB_CAPABILITIES.canPlayContainers, ...(m4v ? ["m4v"] : []), ...(webm ? ["webm"] : [])], video, audio };
}

/** Only choices that differ from automatic go to the server. */
export function playbackRequest(preferences?: PlaybackPreferences): PlaybackPreferences | undefined {
  if (!preferences) return undefined;
  const request = {
    ...(preferences.mode && preferences.mode !== "auto" ? { mode: preferences.mode } : {}),
    ...(preferences.height ? { height: preferences.height } : {}),
    ...(preferences.encoder && preferences.encoder !== "auto" ? { encoder: preferences.encoder } : {}),
  };
  return Object.keys(request).length ? request : undefined;
}

const HLS_HEVC_PROBES: Readonly<Record<string, string>> = {
  yuv420p: 'video/mp4; codecs="hvc1.1.6.L150.B0"',
  yuv420p10le: 'video/mp4; codecs="hvc1.2.4.L150.B0"',
  "yuv420p10le/hdr10": 'video/mp4; codecs="hvc1.2.4.L150.B0"',
  "yuv420p10le/hlg": 'video/mp4; codecs="hvc1.2.4.L150.B0"',
};

const HLS_AV1_PROBES: Readonly<Record<string, string>> = {
  yuv420p: 'video/mp4; codecs="av01.0.12M.08"',
  yuv420p10le: 'video/mp4; codecs="av01.0.12M.10"',
  // The short name means BT.709, and Chrome then refuses the HDR question.
  "yuv420p10le/hdr10": 'video/mp4; codecs="av01.0.12M.10.0.110.09.16.09.0"',
  "yuv420p10le/hlg": 'video/mp4; codecs="av01.0.12M.10.0.110.09.18.09.0"',
};
/** The HDR part of the question, by the end of the format name. Chrome refuses HDR10 metadata for HLG. */
const HDR_KINDS: Readonly<Record<string, Partial<VideoConfiguration>>> = {
  hdr10: { colorGamut: "rec2020", transferFunction: "pq", hdrMetadataType: "smpteSt2086" },
  hlg: { colorGamut: "rec2020", transferFunction: "hlg" },
};

/** The screen shows HDR video. Safari knows only the second name, and Firefox on a Mac says yes only to the first. */
export function hdrScreen(): boolean {
  try { return window.matchMedia("(video-dynamic-range: high), (dynamic-range: high)").matches; } catch { return false; }
}
const HLS_AUDIO_PROBES: Readonly<Record<string, string>> = {
  ac3: 'video/mp4; codecs="avc1.640028,ac-3"',
  eac3: 'video/mp4; codecs="avc1.640028,ec-3"',
};

/** Where hls.js puts a converted stream, or undefined where the browser plays it itself. An iPhone has only ManagedMediaSource. */
function mediaSource(): typeof MediaSource | undefined {
  if (playsNativeHls(document.createElement("video"))) return undefined;
  return window.MediaSource ?? (window as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
}

/** Pixel formats of one codec that hls.js can give to this browser, and that it decodes fast enough. */
async function hlsFormats(source: typeof MediaSource, probes: Readonly<Record<string, string>>, maxVideoHeight: number): Promise<string[]> {
  const size = maxVideoHeight > 1080 ? { width: 3840, height: 2160, bitrate: 40_000_000 } : { width: 1920, height: 1080, bitrate: 20_000_000 };
  const screen = hdrScreen();
  const formats = await Promise.all(Object.entries(probes).map(async ([format, contentType]) => {
    const kind = format.split("/")[1];
    if (kind && !screen) return [];
    try {
      if (!source.isTypeSupported(contentType)) return [];
      const result = await navigator.mediaCapabilities?.decodingInfo({ type: "media-source", video: { contentType, ...size, framerate: 30, ...(kind ? HDR_KINDS[kind] : {}) } });
      return result?.supported && result.smooth ? [format] : [];
    } catch { return []; }
  }));
  return formats.flat();
}

/** What hls.js takes from a stream with fMP4 segments. */
async function fmp4Capabilities(source: typeof MediaSource, maxVideoHeight: number) {
  const [hevc, av1] = await Promise.all([hlsFormats(source, HLS_HEVC_PROBES, maxVideoHeight), hlsFormats(source, HLS_AV1_PROBES, maxVideoHeight)]);
  const audio = Object.entries(HLS_AUDIO_PROBES).flatMap(([codec, type]) => {
    try { return source.isTypeSupported(type) ? [codec] : []; } catch { return []; }
  });
  return { hlsFmp4: true, ...(hevc.length ? { hlsHevcFormats: hevc } : {}), ...(av1.length ? { hlsAv1Formats: av1 } : {}), ...(audio.length ? { hlsAudioCodecs: audio } : {}) };
}

/**
 * Declare probed codecs and the viewer's choices; ask the browser before selecting UHD. `plain` asks for a stream that
 * each player takes: an AirPlay receiver reads it, or this browser failed with a better one.
 */
export async function playbackCapabilities(preferences?: PlaybackPreferences, plain = false): Promise<PlayerCapabilities> {
  let maxVideoHeight = 1080;
  try {
    const result = await navigator.mediaCapabilities?.decodingInfo({
      type: "file",
      video: { contentType: 'video/mp4; codecs="avc1.640033"', width: 3840, height: 2160,
        bitrate: 40_000_000, framerate: 30 },
    });
    if (result?.supported && result.smooth) maxVideoHeight = 2160;
  } catch { /* Older browsers retain the conservative HD limit. */ }
  const codecs = probeBrowserCodecs();
  const source = mediaSource();
  const playback = playbackRequest(preferences);
  return {
    ...WEB_CAPABILITIES,
    canPlayContainers: codecs.containers,
    canPlayVideo: codecs.video,
    canPlayAudio: codecs.audio,
    maxVideoHeight,
    supportsHdr: false,
    ...(playsNativeHls(document.createElement("video")) ? {} : { seeksToStart: true }),
    // It is not known how an AirPlay receiver handles a playlist without its first parts.
    ...(source && !(plain && airplayPickerSupported()) ? { slidingHls: true } : {}),
    ...(source && !plain ? await fmp4Capabilities(source, maxVideoHeight) : {}),
    ...(playback ? { playback } : {}),
  };
}

/** The server adds the label of the file name to a version. */
export const remuxVersion = (version: PlaybackVersion | Omit<PlaybackVersion, "directPlay"> | undefined): boolean =>
  (version as RemuxLabelled | undefined)?.bluRayRemux === true;

/** The detail of a version can name its codec already, for example "MKV · HEVC". */
export const namesCodec = (version: Pick<PlaybackVersion, "detail" | "videoCodec">): boolean =>
  Boolean(version.videoCodec && version.detail?.split(" · ").includes(version.videoCodec.toUpperCase()));
