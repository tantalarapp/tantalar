/**
 * HLS rendition planning for the built-in (adaptive) FFmpeg pipeline.
 *
 * One session produces exactly one rendition. The plan decides whether the
 * video is copied (safe H.264 or HEVC remux) or encoded, which encoder runs, the
 * output size and the bitrate limit. Custom operator FFmpeg templates do not
 * use this module.
 */
import type { LibraryEntry, PlaybackPolicy, PlaybackPreferences } from "@tantalar/contracts";
import { TONE_MAP_FILTERS } from "./tone-map.js";

export type AudioPlan = "copy" | "aac";

export interface TranscodePlan {
  /** FFmpeg video encoder name, or "copy" for a remux. */
  videoEncoder: string;
  /** The graphics card decodes, resizes and encodes, and each picture stays in its memory. */
  gpuPictures?: boolean;
  /** Set for an HDR film on a host that can change it to SDR. False after FFmpeg refused that for this film. */
  toneMap?: boolean;
  audio: AudioPlan;
  /** The segments are fMP4, for video or sound that a player does not take from MPEG-TS. */
  fmp4?: boolean;
  /** Tag of copied video in fMP4, when the usual one does not play on Apple devices. */
  videoTag?: string;
  /** Bitstream filter for copied sound in fMP4, which does not take the AAC form of an MPEG-TS source. */
  audioFilter?: string;
  /** Output height limit in lines. */
  maxHeight: number;
  /** Output video bitrate limit. */
  maxBitrateKbps: number;
  /** Human-readable explanation when the bitrate ceiling is below the policy ceiling (e.g. 720p remote limit). */
  bitrateLimitReason?: string;
  /** Human-readable explanation when output height is capped below the requested height (e.g. software HDR tone mapping). */
  heightLimitReason?: string;
  /** Average video bitrate for an encoder that cannot aim at a quality. */
  targetBitrateKbps: number;
  /** Output size when the source size is known. */
  outputWidth?: number;
  outputHeight?: number;
  /** Input read speed limit as a multiple of real time; absent reads at full speed. */
  readRate?: number;
  /** This FFmpeg can read the first READ_BURST_SECONDS of an encode without that limit. */
  readBurst?: boolean;
  /** Set for a copy above the limits of an encoder, and for a copied HDR film: what a restart with an encoder needs. */
  encodeLimits?: Pick<TranscodePlan, "maxHeight" | "maxBitrateKbps" | "targetBitrateKbps" | "toneMap">;
  /** Set for a copy: the encoder for a restart when the copy fails. */
  fallbackEncoder?: string;
}

/** Sources longer than this, or of unknown length, read at READ_RATE times real time. */
const FULL_SPEED_MAX_MS = 10 * 60 * 1000;
/**
 * A film cannot be read and written to disk at full disk speed. With a limit
 * of 2.5, an FFmpeg without the initial read burst (5.1) needs less than one
 * second to read the first two-second segment.
 */
const READ_RATE = 2.5;
/** What an encoder reads at full speed: the segments that a player asks for before it starts, and some more. */
const READ_BURST_SECONDS = 10;

/** The cache must hold this much of a stream whose oldest parts go away: the store keeps half of it behind the viewer. */
const SLIDING_STREAM_MS = 120_000;

/** Hardware H.264 encoders in order of preference. NVENC is first: it is the most common server GPU path. */
export const HARDWARE_H264_ENCODERS = ["h264_nvenc", "h264_qsv", "h264_vaapi", "h264_videotoolbox"] as const;
export const SOFTWARE_H264_ENCODER = "libx264";

/**
 * The way through the memory of the graphics card, for each encoder that has one. A picture that the card
 * cannot decode arrives in main memory, and `hwupload` moves it to the card. The commands of
 * `verifyHardwareEncoders` in the server test the same steps.
 */
const GPU_PICTURES: Readonly<Record<string, { device: string; method: string; resize: (height: string, format: string) => string }>> = {
  h264_nvenc: { device: "cuda=gpu", method: "cuda", resize: (height, format) => `scale_cuda=-2:${height}:passthrough=0:format=${format}` },
  h264_vaapi: { device: "vaapi=gpu:/dev/dri/renderD128", method: "vaapi", resize: (height, format) => `scale_vaapi=w=-2:h=${height}:format=${format}` },
};

/** Video bitrate limit for each output height. */
const HEIGHT_BITRATE_KBPS: ReadonlyArray<readonly [number, number]> = [
  [360, 1_000], [480, 2_000], [720, 4_000], [1080, 8_000], [2160, 25_000],
];

/**
 * Output height limit of a film that needs tone mapping. The processor does that step, with two threads: 1080 lines
 * ran at 53 to 58 pictures per second on a six-core processor of 2019. 2160 lines have four times the points, so they are too slow.
 * Without a graphics card the same threads also decode. A 2160-line film at 720 lines is then as fast as it was at
 * 1080 lines without tone mapping.
 */
function toneMapMaxHeight(encoder: string, sourceHeight: number): number {
  return encoder === SOFTWARE_H264_ENCODER && sourceHeight > 1080 ? 720 : 1080;
}

/** Default output height limit when the viewer does not choose one. */
export function defaultMaxHeight(network: "local" | "remote"): number {
  return network === "local" ? 1080 : 720;
}

function ladderBitrate(maxHeight: number): number {
  let bitrate = HEIGHT_BITRATE_KBPS[0]![1];
  for (const [height, kbps] of HEIGHT_BITRATE_KBPS) if (height <= maxHeight) bitrate = kbps;
  return bitrate;
}

/**
 * At home the policy is the limit, not the ladder, unless a lower height applies. A session ends when its output
 * passes the cache limit, so a film gets no more than what fits there with 10 percent for sound and container.
 */
function heightBitrate(maxHeight: number, network: "local" | "remote", cacheMaxBytes: number, durationMs: number | undefined): number {
  const ladder = ladderBitrate(maxHeight);
  if (network !== "local" || maxHeight < defaultMaxHeight(network) || !durationMs) return ladder;
  return Math.max(ladder, Math.floor(cacheMaxBytes * 8 / durationMs * 0.9));
}

const evenHeight = (height: number) => Math.max(2, Math.floor(height / 2) * 2);
const evenWidth = (value: number) => Math.max(2, Math.round(value / 2) * 2);

/** The hardware encoder that the policy allows, from the verified list. One that keeps the pictures on the card goes first. */
export function hardwareEncoderFor(policyAcceleration: string, verified: readonly string[], gpuPictures: readonly string[] = []): string | null {
  const method = policyAcceleration.toLowerCase();
  const allowed: readonly string[] =
    method === "auto" ? HARDWARE_H264_ENCODERS
      : method === "cuda" || method === "nvenc" || method === "nvidia" ? ["h264_nvenc"]
        : method === "qsv" ? ["h264_qsv"]
          : method === "vaapi" ? ["h264_vaapi"]
            : method === "videotoolbox" ? ["h264_videotoolbox"]
              : [];
  const usable = HARDWARE_H264_ENCODERS.filter(encoder => allowed.includes(encoder) && verified.includes(encoder));
  return usable.find(encoder => gpuPictures.includes(encoder)) ?? usable[0] ?? null;
}

export function isHardwareEncoder(encoder: string): boolean {
  return (HARDWARE_H264_ENCODERS as readonly string[]).includes(encoder);
}

export interface PlanInput {
  entry: LibraryEntry;
  /** Codec of the selected audio track, or the file's first audio codec. */
  audioCodec: LibraryEntry["audioCodec"];
  preferences: PlaybackPreferences;
  policy: PlaybackPolicy;
  network: "local" | "remote";
  /** Client limits from BrowserCapabilities. */
  clientMaxHeight?: number;
  clientMaxBitrateKbps?: number;
  /** Pixel formats of HEVC video that the client takes from an HLS stream, with "/hdr10" or "/hlg" for HDR. */
  clientHevcFormats?: readonly string[];
  /** The client takes fMP4 segments, and from them these pixel formats of AV1 video and this sound. */
  clientFmp4?: boolean;
  clientAv1Formats?: readonly string[];
  clientAudioCodecs?: readonly string[];
  /** The client plays a stream whose oldest parts go away, so the cache limit does not limit the size of a copy. */
  slidingStream?: boolean;
  /** Hardware encoders that passed a test encode on this host. */
  hardwareEncoders: readonly string[];
  /** Those of them that also passed a test with pictures in the memory of the graphics card. */
  gpuPictures?: readonly string[];
  /** This host passed the test of the tone mapping filters. */
  toneMap?: boolean;
  /** This FFmpeg has the initial read burst. */
  readBurst?: boolean;
  /** Title milliseconds where the stream starts. */
  startOffsetMs?: number;
  /** The viewer chose "transcode": encode the video even when a remux is possible. */
  forceEncode?: boolean;
}

/** Pixel formats that every H.264 HLS client decodes. 4:2:2, 4:4:4 and 10-bit need an encode. */
const COPY_PIXEL_FORMATS: readonly string[] = ["yuv420p", "yuvj420p"];

/** Sound that a player takes only from fMP4 segments. */
const SURROUND_CODECS: readonly string[] = ["ac3", "eac3"];

const positiveLimit = (value: number | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : Number.POSITIVE_INFINITY;

export function planTranscode(input: PlanInput): TranscodePlan {
  const { entry, preferences, policy, network } = input;
  const requested = preferences.height ?? defaultMaxHeight(network);
  const encoder = (preferences.encoder === "software" ? null
    : hardwareEncoderFor(policy.hardwareAcceleration, input.hardwareEncoders, input.gpuPictures)) ?? SOFTWARE_H264_ENCODER;
  const sourceHeight = entry.height ?? 0;
  const toneMap = input.toneMap === true && entry.hdr === true;
  // The limit without the cost of tone mapping, which a copy does not have.
  const heightLimit = Math.max(144, evenHeight(Math.min(requested, positiveLimit(input.clientMaxHeight))));
  const maxHeight = toneMap ? Math.min(heightLimit, toneMapMaxHeight(encoder, sourceHeight)) : heightLimit;
  const policyBitrate = network === "local" ? policy.localBitrateKbps : policy.remoteBitrateKbps;
  const bitrateLimit = (height: number) =>
    Math.max(250, Math.floor(Math.min(policyBitrate, heightBitrate(height, network, policy.transcodeCacheMaxBytes, entry.durationMs), positiveLimit(input.clientMaxBitrateKbps))));
  const maxBitrateKbps = bitrateLimit(maxHeight);
  // A copy costs the same for each size. At home it follows the client, the policy and the viewer's choice, and the
  // cache must hold only the part around the viewer.
  const roomy = input.slidingStream === true && network === "local";
  const copyMaxHeight = roomy && preferences.height === undefined ? Math.max(heightLimit, input.clientMaxHeight ?? 0) : heightLimit;
  const copyMaxBitrateKbps = roomy
    ? Math.max(bitrateLimit(heightLimit), Math.min(policyBitrate, heightBitrate(copyMaxHeight, network, policy.transcodeCacheMaxBytes, entry.durationMs && Math.min(entry.durationMs, SLIDING_STREAM_MS)), positiveLimit(input.clientMaxBitrateKbps)))
    : bitrateLimit(heightLimit);
  const copyFormats = entry.videoCodec === "h264" ? COPY_PIXEL_FORMATS : entry.videoCodec === "hevc" ? input.clientHevcFormats ?? []
    : entry.videoCodec === "av1" && input.clientFmp4 ? input.clientAv1Formats ?? [] : [];
  // Remux only a source that the client decodes and that already meets the
  // size and bitrate limits: known facts, as 8-bit 4:2:0 H.264 for each client
  // and as HEVC or AV1 for a client that names the pixel format. HDR also needs
  // the name of its kind, and fMP4, which carries the colour facts. An
  // explicit transcode choice always encodes. A start offset encodes too,
  // because an input seek can start between keyframes. copy-start.ts finds
  // the offsets where the plan for offset zero can copy.
  const copyVideo = !input.forceEncode && (input.startOffsetMs ?? 0) === 0
    && (entry.hdr ? input.clientFmp4 === true && entry.hdrKind !== undefined && copyFormats.includes(`${entry.videoPixelFormat}/${entry.hdrKind}`)
      : copyFormats.includes(entry.videoPixelFormat ?? ""))
    && sourceHeight > 0 && sourceHeight <= copyMaxHeight
    && entry.bitrateKbps !== undefined && entry.bitrateKbps > 0 && entry.bitrateKbps <= copyMaxBitrateKbps;
  const videoEncoder = copyVideo ? "copy" : encoder;
  // A converted HDR film keeps MPEG-TS with AAC.
  const takesFmp4 = input.clientFmp4 === true && (copyVideo || entry.hdr !== true);
  const copySurround = takesFmp4 && SURROUND_CODECS.includes(input.audioCodec) && input.clientAudioCodecs?.includes(input.audioCodec) === true;
  const plan: TranscodePlan = {
    videoEncoder,
    // An input seek lands at the preceding keyframe. Copied audio keeps
    // the preroll, leaving a gap before the first decoded video frame.
    // buildHlsArgs cuts that part from surround sound.
    audio: copySurround || (input.audioCodec === "aac" && !input.startOffsetMs) ? "copy" : "aac",
    maxHeight,
    maxBitrateKbps,
    // Not the limit: a small film must not become larger than its source.
    targetBitrateKbps: Math.min(maxBitrateKbps, Math.max(ladderBitrate(maxHeight), entry.bitrateKbps ?? 0)),
  };
  if (!copyVideo && toneMap && maxHeight < heightLimit) {
    plan.heightLimitReason = `Output height is capped at ${maxHeight}p because HDR-to-SDR software transcoding without a GPU limits output to ${maxHeight}p.`;
  }
  const heightCapKbps = heightBitrate(maxHeight, network, policy.transcodeCacheMaxBytes, entry.durationMs);
  if (!copyVideo && maxBitrateKbps < policyBitrate && heightCapKbps <= maxBitrateKbps) {
    plan.bitrateLimitReason = `Applied ceiling (${maxBitrateKbps.toLocaleString("en-US")} kbps) is set by the ${maxHeight}p ${network === "remote" ? "remote " : ""}resolution limit instead of the ${policyBitrate.toLocaleString("en-US")} kbps ${network} ceiling.`;
  }
  // H.264 with AAC stays in MPEG-TS, which plays on each device.
  if (takesFmp4 && (copySurround || (copyVideo && entry.videoCodec !== "h264"))) plan.fmp4 = true;
  if (plan.fmp4 && copyVideo && entry.videoCodec === "hevc") plan.videoTag = "hvc1";
  if (plan.fmp4 && plan.audio === "copy" && !copySurround) plan.audioFilter = "aac_adtstoasc";
  if (copyVideo && (toneMap || sourceHeight > maxHeight || (entry.bitrateKbps ?? 0) > maxBitrateKbps)) {
    plan.encodeLimits = { maxHeight, maxBitrateKbps, targetBitrateKbps: plan.targetBitrateKbps, ...(toneMap ? { toneMap } : {}) };
    plan.maxHeight = Math.max(maxHeight, sourceHeight);
    plan.maxBitrateKbps = Math.max(maxBitrateKbps, entry.bitrateKbps ?? 0);
  }
  if (input.gpuPictures?.includes(videoEncoder)) plan.gpuPictures = true;
  if (toneMap && !copyVideo) plan.toneMap = true;
  if (copyVideo && encoder !== SOFTWARE_H264_ENCODER) plan.fallbackEncoder = encoder;
  // A film that does not fit in the cache must not fill it between two looks of the watchdog.
  const fits = plan.maxBitrateKbps * (entry.durationMs ?? 0) / 8 <= policy.transcodeCacheMaxBytes;
  if (!entry.durationMs || entry.durationMs > FULL_SPEED_MAX_MS || (input.slidingStream && !fits)) {
    plan.readRate = READ_RATE;
    if (input.readBurst) plan.readBurst = true;
  }
  if (sourceHeight > 0 && entry.width && entry.width > 0) {
    const outputHeight = copyVideo ? sourceHeight : evenHeight(Math.min(maxHeight, sourceHeight));
    plan.outputHeight = outputHeight;
    plan.outputWidth = copyVideo ? entry.width : evenWidth(entry.width * outputHeight / sourceHeight);
  }
  return plan;
}

/** The same plan with AAC sound in MPEG-TS, for a restart after a failure. */
export function plainSound(plan: TranscodePlan): TranscodePlan {
  const { fmp4: _fmp4, videoTag: _videoTag, audioFilter: _audioFilter, ...rest } = plan;
  return { ...rest, audio: "aac" };
}

/**
 * The fragments hold the real times of picture and sound, and there is no edit list: browsers differ in how they
 * read one, and picture and sound would then be up to 0.2 seconds apart. `skip_sidx` leaves out an index that HLS
 * does not use: for it, FFmpeg gives the first picture of an open GOP a wrong time. FFmpeg adds `delay_moov` itself,
 * which E-AC-3 needs.
 */
const FMP4_ARGS = ["-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
  "-hls_segment_options", "movflags=+negative_cts_offsets+frag_discont+skip_sidx:use_editlist=0"];

/** Length of one HLS segment. The encoder places a key frame at each multiple. */
export const HLS_SEGMENT_SECONDS = 2;

/** Threads for each FFmpeg stage. Each worker uses a bounded share of the host. */
const WORKER_THREADS = "2";

/**
 * FFmpeg arguments for one plan. They use the placeholders of operator
 * templates: {{inputPath}} and {{sessionIdPlaceholder}}. A tone mapped plan
 * also uses {{filterDirPlaceholder}}, the same folder in the notation of a
 * filter, and the caller writes the table there. The caller adds the
 * start offset, the output size limit and, without `gpuPictures`, the decode
 * acceleration.
 *
 * No `-re`: the first segment is ready as soon as FFmpeg can produce it.
 * Thread limits, the worker cap and the output size limit bound the cost.
 */
export function buildHlsArgs(plan: TranscodePlan): string[] {
  const encode = plan.videoEncoder !== "copy";
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-nostdin"];
  if (encode) args.push("-threads", WORKER_THREADS, "-filter_threads", WORKER_THREADS);
  const card = plan.gpuPictures ? GPU_PICTURES[plan.videoEncoder] : undefined;
  if (card) {
    args.push("-init_hw_device", card.device, "-filter_hw_device", "gpu",
      "-hwaccel", card.method, "-hwaccel_device", "gpu", "-hwaccel_output_format", card.method);
  } else if (plan.videoEncoder === "h264_vaapi") args.push("-vaapi_device", "/dev/dri/renderD128");
  if (plan.readRate) args.push("-readrate", String(plan.readRate));
  // A copy gets its first segments with an input offset, which each FFmpeg has: see copyInputArgs.
  if (encode && plan.readBurst) args.push("-readrate_initial_burst", String(READ_BURST_SECONDS));
  args.push("-i", "{{inputPath}}", "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-map_chapters", "-1");
  if (!encode) {
    args.push("-c:v", "copy");
    if (plan.videoTag) args.push("-tag:v", plan.videoTag);
  } else {
    const height = `trunc(min(${plan.maxHeight}\\,ih)/2)*2`;
    const filters = card ? ["hwupload", card.resize(height, plan.toneMap ? "p010le" : "nv12")] : [`scale=-2:${height}`];
    // The small picture leaves the card for the tone mapping.
    if (plan.toneMap) filters.push(...(card ? ["hwdownload", "format=p010le"] : []), ...TONE_MAP_FILTERS);
    else if (!card) filters.push("format=yuv420p");
    if ((!card || plan.toneMap) && plan.videoEncoder === "h264_vaapi") filters.push("format=nv12", "hwupload");
    const rate = `${plan.maxBitrateKbps}k`;
    const target = `${plan.targetBitrateKbps}k`;
    args.push("-vf", filters.join(","), "-c:v", plan.videoEncoder);
    switch (plan.videoEncoder) {
      case "h264_nvenc":
        // NVENC ignores forced key frames unless they are IDR frames; without
        // this a 10-second source produced one 10-second segment on a real GPU.
        // B-frames gave a 23.976 fps HEVC film a video start 126 s after the
        // audio, and the first segments had no audio, so Safari could not play it.
        args.push("-preset", "p4", "-forced-idr", "1", "-bf", "0", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-profile:v", "high");
        break;
      case "h264_qsv":
        args.push("-preset", "veryfast", "-forced_idr", "1", "-global_quality", "23", "-profile:v", "high");
        break;
      case "h264_vaapi":
        args.push("-rc_mode", "VBR", "-b:v", target, "-profile:v", "high");
        break;
      case "h264_videotoolbox":
        args.push("-b:v", target, "-profile:v", "high");
        break;
      default:
        args.push("-threads", WORKER_THREADS, "-preset", "veryfast", "-crf", "23", "-profile:v", "high");
    }
    args.push("-maxrate", rate, "-bufsize", `${plan.maxBitrateKbps * 2}k`, "-force_key_frames", `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`);
  }
  // Without the second option, copied sound starts at the keyframe before the position and the picture at the position.
  if (plan.audio === "copy") args.push("-c:a", "copy", ...(plan.audioFilter ? ["-bsf:a", plan.audioFilter] : []),
    ...(encode && plan.fmp4 ? ["-copypriorss:a", "0"] : []));
  else args.push("-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "160k");
  args.push(
    "-f", "hls", "-hls_time", String(HLS_SEGMENT_SECONDS), "-hls_list_size", "0",
    "-hls_flags", "independent_segments+temp_file",
    ...(plan.fmp4 ? FMP4_ARGS : []),
    "-hls_segment_filename", `{{sessionIdPlaceholder}}/seg%05d.${plan.fmp4 ? "m4s" : "ts"}`,
    "{{sessionIdPlaceholder}}/playlist.m3u8",
  );
  return args;
}

/** The video encoder that an operator template names, if any. */
export function templateVideoEncoder(args: readonly string[]): string | undefined {
  for (let i = args.length - 2; i >= 0; i--) {
    if (args[i] === "-c:v" || args[i] === "-vcodec" || args[i] === "-codec:v") return args[i + 1];
  }
  return undefined;
}
