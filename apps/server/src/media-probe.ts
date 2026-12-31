/**
 * Media probing with ffprobe. `summary` is the narrow LibraryEntry view the
 * serving plugin receives; `detail` keeps per-stream facts for playback
 * features (for example Jellyfin MediaStreams) without a schema change.
 */
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { detectFileVideoCodec, hasVideoCodecLabel, type FileVideoCodecName, type LibraryEntry, type VideoCodecName } from "@tantalar/contracts";

export type ProbedMedia = Pick<LibraryEntry, "videoCodec" | "audioCodec" | "audioTracks" | "height" | "bitrateKbps" | "hdr" | "hdrKind" | "durationMs" | "width" | "videoPixelFormat">;

export type MediaStreamType = "video" | "audio" | "subtitle" | "other";
export type VideoRange = "SDR" | "HDR";
export type VideoRangeType =
  | "SDR"
  | "HDR10"
  | "HLG"
  | "HDR10Plus"
  | "DOVI"
  | "DOVIWithHDR10"
  | "DOVIWithHLG"
  | "DOVIWithSDR"
  | "DOVIWithHDR10Plus";

export interface MediaProbeStream {
  index: number;
  type: MediaStreamType;
  /** Raw ffprobe codec_name, for example `hevc`, `eac3` or `hdmv_pgs_subtitle`. */
  codec?: string;
  codecTag?: string;
  profile?: string;
  level?: number;
  language?: string;
  title?: string;
  isDefault: boolean;
  isForced: boolean;
  isHearingImpaired?: boolean;
  isOriginal?: boolean;
  bitrateKbps?: number;
  // Video
  width?: number;
  height?: number;
  aspectRatio?: string;
  avgFrameRate?: number;
  realFrameRate?: number;
  bitDepth?: number;
  pixelFormat?: string;
  colorTransfer?: string;
  colorPrimaries?: string;
  colorSpace?: string;
  hdr?: boolean;
  videoRange?: VideoRange;
  videoRangeType?: VideoRangeType;
  isInterlaced?: boolean;
  // Audio
  channels?: number;
  channelLayout?: string;
  sampleRate?: number;
  /** Unmapped audio codec (the summary maps `eac3` to `ac3`; this does not). */
  rawCodec?: string;
  // Subtitle
  isText?: boolean;
}

export interface MediaProbeDetail {
  formatName?: string;
  durationMs?: number;
  bitrateKbps?: number;
  sizeBytes?: number;
  streams: MediaProbeStream[];
}

export interface MediaProbeResult {
  summary: ProbedMedia;
  detail: MediaProbeDetail;
}

const fallback = (): MediaProbeResult => ({
  summary: { videoCodec: "unknown", audioCodec: "unknown", audioTracks: [] },
  detail: { streams: [] },
});

const TEXT_SUBTITLE_CODECS = new Set([
  "subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text", "ttml", "microdvd",
  "subviewer", "subviewer1", "jacosub", "realtext", "sami", "mpl2", "pjs", "vplayer", "stl",
]);

interface RawStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  level?: number;
  width?: number;
  height?: number;
  display_aspect_ratio?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  bits_per_raw_sample?: string;
  pix_fmt?: string;
  color_transfer?: string;
  color_primaries?: string;
  color_space?: string;
  field_order?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string;
  bit_rate?: string;
  tags?: Record<string, string | undefined>;
  disposition?: Record<string, number | undefined>;
  side_data_list?: Array<Record<string, unknown>>;
}

interface RawProbe {
  format?: { format_name?: string; duration?: string; bit_rate?: string; size?: string };
  streams?: RawStream[];
}

/** Serving name of an ffprobe video codec. VP8, VP9 and AV1 matter for WebM direct play. */
export function servingVideoCodec(codec: string | undefined): LibraryEntry["videoCodec"] {
  return codec === "h264" || codec === "hevc" || codec === "av1" || codec === "vp8" || codec === "vp9" ? codec : "unknown";
}

/** Serving name of an ffprobe audio codec. E-AC-3 keeps its historical "ac3" name. */
export function servingAudioCodec(codec: string | undefined): LibraryEntry["audioCodec"] {
  switch (codec) {
    case "aac": case "ac3": case "dts": case "truehd": case "mp3": case "opus": case "vorbis": case "flac":
      return codec;
    case "eac3":
      return "ac3";
    default:
      return "unknown";
  }
}

/** The narrow summary of the original kernel.ts behaviour, plus codec names, width and bit depth. */
function summarize(probe: RawProbe): ProbedMedia {
  const streams = probe.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video")?.codec_name;
  const audioStreams = streams.filter((stream) => stream.codec_type === "audio");
  const audio = audioStreams[0]?.codec_name;
  const videoCodec = servingVideoCodec(video);
  const audioCodec = servingAudioCodec(audio);
  const audioTracks = audioStreams.flatMap((stream) => {
    if (!Number.isInteger(stream.index)) return [];
    return [{
      streamIndex: stream.index!,
      lang: stream.tags?.language?.trim().toLowerCase() || "und",
      codec: servingAudioCodec(stream.codec_name),
      default: stream.disposition?.default === 1,
    }];
  });
  const videoStream = streams.find(stream => stream.codec_type === "video");
  return { videoCodec, audioCodec, audioTracks,
    height: videoStream?.height,
    hdr: ["smpte2084", "arib-std-b67"].includes(videoStream?.color_transfer ?? ""),
    bitrateKbps: Number(probe.format?.bit_rate) > 0 ? Number(probe.format?.bit_rate) / 1000 : undefined,
    durationMs: Number(probe.format?.duration) > 0 ? Number(probe.format?.duration) * 1000 : undefined,
    width: videoStream?.width,
    videoPixelFormat: videoStream?.pix_fmt,
  };
}

/**
 * The HDR format of the picture that each HDR decoder shows. A Dolby Vision record must name it as the base
 * (`videoRangeType`), and the stream must have its three colour facts. A Dolby Vision codec tag without
 * such a proof could be profile 5, which has other colours.
 */
function hdrKind(detail: MediaProbeDetail): LibraryEntry["hdrKind"] {
  const video = detail.streams.find(stream => stream.type === "video");
  if (!video || video.colorPrimaries !== "bt2020" || video.colorSpace !== "bt2020nc" || DOVI_TAGS.includes(video.codecTag?.toLowerCase() ?? "")) return undefined;
  switch (video.videoRangeType) {
    case "HDR10": case "HDR10Plus": case "DOVIWithHDR10": case "DOVIWithHDR10Plus":
      return video.colorTransfer === "smpte2084" ? "hdr10" : undefined;
    case "HLG": case "DOVIWithHLG":
      return video.colorTransfer === "arib-std-b67" ? "hlg" : undefined;
    default:
      return undefined;
  }
}

/**
 * Recompute the codec facts of a cached summary from its cached stream detail.
 * A summary saved by an older release named VP9, Opus and similar codecs
 * "unknown", and had no HDR kind; this refresh corrects it without reading the media file again.
 */
export function refreshSummary(summary: ProbedMedia, detail: MediaProbeDetail): ProbedMedia {
  const video = detail.streams.find(stream => stream.type === "video");
  const audio = detail.streams.filter(stream => stream.type === "audio");
  const byIndex = new Map(audio.map(stream => [stream.index, stream]));
  return {
    ...summary,
    hdrKind: hdrKind(detail),
    videoCodec: servingVideoCodec(video?.codec),
    audioCodec: servingAudioCodec(audio[0]?.codec),
    audioTracks: (summary.audioTracks ?? []).map(track => ({ ...track, codec: servingAudioCodec(byIndex.get(track.streamIndex)?.codec) })),
    width: summary.width ?? video?.width,
    videoPixelFormat: summary.videoPixelFormat ?? video?.pixelFormat,
  };
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const positive = (value: unknown): number | undefined => {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 ? number : undefined;
};

/** ffprobe rational ("24000/1001") to a number; "0/0" is unknown. */
function rate(value: unknown): number | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const [num, den = "1"] = raw.split("/");
  const result = Number(num) / Number(den);
  return Number.isFinite(result) && result > 0 ? result : undefined;
}

/** Case-insensitive tag lookup. */
function tag(tags: RawStream["tags"], ...names: string[]): string | undefined {
  if (!tags || typeof tags !== "object") return undefined;
  for (const name of names) {
    for (const [key, value] of Object.entries(tags)) {
      if (key.toLowerCase() === name.toLowerCase() && text(value)) return text(value);
    }
  }
  return undefined;
}

/** MKV statistics bitrate tag lookup: prefer exact `BPS`, then any language-suffixed `BPS-*`. */
function bpsTag(tags: RawStream["tags"]): number | undefined {
  const exact = positive(tag(tags, "BPS"));
  if (exact) return exact;
  if (!tags || typeof tags !== "object") return undefined;
  for (const [key, value] of Object.entries(tags)) {
    if (key.toLowerCase().startsWith("bps-")) {
      const parsed = positive(value);
      if (parsed) return parsed;
    }
  }
  return undefined;
}

function bitDepth(stream: RawStream): number | undefined {
  const raw = positive(stream.bits_per_raw_sample);
  if (raw) return raw;
  const format = stream.pix_fmt;
  if (!format) return undefined;
  const match = /p(\d{2})(?:le|be)?$/.exec(format);
  return match ? Number(match[1]) : 8;
}

const DOVI_TAGS: readonly string[] = ["dvh1", "dvhe", "dav1", "dva1", "dvav"];

function videoRangeType(stream: RawStream): VideoRangeType {
  const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  const sideDataType = (entry: Record<string, unknown>) => String(entry?.["side_data_type"] ?? "");
  const transfer = stream.color_transfer ?? "";
  const hdr10Plus = sideData.some((entry) => /SMPTE ?2094-40|HDR10\+/i.test(sideDataType(entry)));
  const dovi = sideData.find((entry) => /DOVI configuration record/i.test(sideDataType(entry)));
  const doviTag = DOVI_TAGS.includes((stream.codec_tag_string ?? "").toLowerCase());
  if (dovi || doviTag) {
    // dv_bl_signal_compatibility_id: 1 = HDR10 (profile 8.1), 6 = HDR10/Blu-ray (profile 7), 2 = SDR, 4 = HLG, 0 = none (profile 5).
    const compatibility = Number(dovi?.["dv_bl_signal_compatibility_id"]);
    if (compatibility === 1 || compatibility === 6) return hdr10Plus ? "DOVIWithHDR10Plus" : "DOVIWithHDR10";
    if (compatibility === 4) return "DOVIWithHLG";
    if (compatibility === 2) return "DOVIWithSDR";
    if (!dovi) {
      if (transfer === "smpte2084") return hdr10Plus ? "DOVIWithHDR10Plus" : "DOVIWithHDR10";
      if (transfer === "arib-std-b67") return "DOVIWithHLG";
    }
    return "DOVI";
  }
  if (transfer === "smpte2084") return hdr10Plus ? "HDR10Plus" : "HDR10";
  if (transfer === "arib-std-b67") return "HLG";
  return "SDR";
}

function streamType(stream: RawStream): MediaStreamType {
  if (stream.codec_type === "video") return stream.disposition?.["attached_pic"] === 1 ? "other" : "video";
  if (stream.codec_type === "audio" || stream.codec_type === "subtitle") return stream.codec_type;
  return "other";
}

function describeStream(stream: RawStream, position: number): MediaProbeStream {
  const type = streamType(stream);
  const codec = text(stream.codec_name);
  const codecTag = text(stream.codec_tag_string);
  const streamBitrate = positive(stream.bit_rate) ?? bpsTag(stream.tags);
  const base: MediaProbeStream = {
    index: Number.isInteger(stream.index) ? stream.index! : position,
    type,
    codec,
    codecTag: codecTag && codecTag !== "[0][0][0][0]" ? codecTag : undefined,
    profile: text(stream.profile),
    level: typeof stream.level === "number" && stream.level > 0 ? stream.level : undefined,
    language: tag(stream.tags, "language")?.toLowerCase(),
    title: tag(stream.tags, "title"),
    isDefault: stream.disposition?.["default"] === 1,
    isForced: stream.disposition?.["forced"] === 1,
    isHearingImpaired: stream.disposition?.["hearing_impaired"] === 1,
    isOriginal: stream.disposition?.["original"] === 1,
    bitrateKbps: streamBitrate ? streamBitrate / 1000 : undefined,
  };
  if (type === "video") {
    const rangeType = videoRangeType(stream);
    const aspect = text(stream.display_aspect_ratio);
    const fieldOrder = text(stream.field_order);
    return {
      ...base,
      width: positive(stream.width),
      height: positive(stream.height),
      aspectRatio: aspect && aspect !== "0:1" && aspect !== "N/A" ? aspect : undefined,
      avgFrameRate: rate(stream.avg_frame_rate),
      realFrameRate: rate(stream.r_frame_rate),
      bitDepth: bitDepth(stream),
      pixelFormat: text(stream.pix_fmt),
      colorTransfer: text(stream.color_transfer),
      colorPrimaries: text(stream.color_primaries),
      colorSpace: text(stream.color_space),
      hdr: rangeType !== "SDR",
      videoRange: rangeType === "SDR" ? "SDR" : "HDR",
      videoRangeType: rangeType,
      isInterlaced: fieldOrder !== undefined && fieldOrder !== "progressive" && fieldOrder !== "unknown",
    };
  }
  if (type === "audio") {
    return {
      ...base,
      channels: positive(stream.channels),
      channelLayout: text(stream.channel_layout),
      sampleRate: positive(stream.sample_rate),
      rawCodec: codec,
    };
  }
  if (type === "subtitle") return { ...base, isText: codec !== undefined && TEXT_SUBTITLE_CODECS.has(codec) };
  return base;
}

function describe(probe: RawProbe): MediaProbeDetail {
  const format = probe.format ?? {};
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  return {
    formatName: text(format.format_name),
    durationMs: Number(format.duration) > 0 ? Number(format.duration) * 1000 : undefined,
    bitrateKbps: Number(format.bit_rate) > 0 ? Number(format.bit_rate) / 1000 : undefined,
    sizeBytes: positive(format.size),
    streams: streams.filter((stream) => stream && typeof stream === "object").map(describeStream),
  };
}

/** Parse `ffprobe -show_streams -show_format -of json` output. Never throws. */
export function parseFfprobeOutput(rawJson: string): MediaProbeResult {
  let probe: RawProbe;
  let summary: ProbedMedia;
  try {
    probe = JSON.parse(rawJson) as RawProbe;
    summary = summarize(probe);
  } catch {
    return fallback();
  }
  try {
    const detail = describe(probe);
    const kind = hdrKind(detail);
    return { summary: kind ? { ...summary, hdrKind: kind } : summary, detail };
  } catch {
    return { summary, detail: { streams: [] } };
  }
}

export function probeMedia(filePath: string, command = "ffprobe"): Promise<MediaProbeResult> {
  return new Promise((done) => {
    execFile(
      command,
      ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath],
      { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => done(error ? fallback() : parseFfprobeOutput(stdout)),
    );
  });
}

/** The one video stream that is the picture of the file, or undefined when more than one can be. */
function primaryVideo(detail: MediaProbeDetail | undefined): MediaProbeStream | undefined {
  const streams = detail?.streams.filter(stream => stream.type === "video") ?? [];
  const defaults = streams.filter(stream => stream.isDefault);
  return defaults.length === 1 ? defaults[0] : streams.length === 1 ? streams[0] : undefined;
}

/**
 * The video format of a library file. A measured format always wins over the file name, also when it is
 * one that Tantalar does not name here, such as MPEG-2. The name counts only without a measurement.
 * `imported` is the format that the release name of the import states. It counts only when the file name states none.
 */
export function fileVideoCodec(detail: MediaProbeDetail | undefined, path: string, imported?: VideoCodecName): FileVideoCodecName | undefined {
  const measured = new Set(detail?.streams.flatMap(stream => stream.type === "video" && stream.codec ? [stream.codec] : []));
  if (measured.size === 0) {
    const name = basename(path);
    return imported && !hasVideoCodecLabel(name) ? imported : detectFileVideoCodec(name);
  }
  const primary = primaryVideo(detail);
  const codec = primary ? primary.codec : measured.size === 1 ? [...measured][0] : undefined;
  const named = servingVideoCodec(codec);
  return named === "unknown" ? undefined : named;
}

/** `videoCodecs` for a row that stands for several files: each known format one time. Without a known format, nothing. */
export function videoCodecsOf(codecs: Iterable<FileVideoCodecName | undefined>): { videoCodecs?: FileVideoCodecName[] } {
  const known = [...new Set(codecs)].filter(codec => codec !== undefined).sort();
  return known.length ? { videoCodecs: known } : {};
}

/** Display the measured video class without changing automatic upgrade eligibility. */
export function videoQuality(detail: MediaProbeDetail | undefined): string | undefined {
  const primary = primaryVideo(detail);
  if (!primary?.height || !Number.isSafeInteger(primary.height) || primary.height < 1) return;
  const { width, height, isInterlaced } = primary;
  // A widescreen film can omit black bars. Recognise full-width encodes
  // before matching height, e.g. 3840 × 1600 and 1920 × 800.
  // Include cinema widths and allow up to one 16-pixel block of side cropping.
  const cropped = [[4096, 2160], [3840, 2160], [2048, 1080], [1920, 1080], [1280, 720]] as const;
  const lines = cropped.find(([w, h]) => width && width >= w - 16 && width <= w && height <= h && height >= w / 3)?.[1] ?? height;
  return `${lines}${isInterlaced ? "i" : "p"}`;
}
