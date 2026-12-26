/**
 * Playback engine for the web player.
 *
 * - direct play: <video src=/api/v1/stream/:fileId> with byte-range seeking
 *   (the browser issues the ranges; ffmpeg is bypassed entirely);
 * - HLS fallback: hls.js loads only when a converted stream starts. Browsers
 *   without Media Source Extensions use ManagedMediaSource (iPhone) when it
 *   decodes H.264 and AAC, else native HLS with the manifest directly. Fatal
 *   errors get a bounded number of recovery attempts;
 * - subtitles: embedded/external tracks from the inventory are rendered as
 *   text tracks (SRT converted to VTT client-side); PGS/ASS are listed but
 *   flagged as not browser-renderable and fall back to "off";
 * - AirPlay: in Safari, an `airplayUrl` from negotiation gives the receiver a
 *   source that it can fetch without the browser sign-in. Direct and native
 *   playback use it as the element source. Managed playback keeps the local
 *   blob first and adds the receiver HLS as a second source;
 * - progress reporting: throttled set-resume posts with allowRewind on user
 *   seeks, monotonic otherwise.
 */
import type Hls from "hls.js";

export interface EngineHooks {
  onQualities: (levels: readonly { index: number; label: string }[]) => void;
  /** `media` marks a fatal media error that recovery did not fix, such as a decode failure. */
  onError: (message: string, media?: boolean) => void;
}

export interface EngineStats {
  /** The rendition that plays now, for converted streams. */
  readonly level?: { readonly height?: number; readonly bitrateKbps?: number };
  readonly levels?: number;
  readonly bandwidthKbps?: number;
  readonly recoveries?: number;
}

export interface AttachResult {
  destroy: () => void;
  /** Select an HLS quality level (-1 = auto). No-op in direct mode. */
  setQuality: (index: number) => void;
  stats?: () => EngineStats;
  /** Stream time in seconds before which the server has deleted the parts of a long stream. */
  streamStart?: () => number;
  /** True when the element has a source that an AirPlay receiver can play. */
  airplay?: boolean;
}

/** Safari with the AirPlay picker: the only browser that asks the server for a receiver URL. */
export function airplayPickerSupported(): boolean {
  return typeof (window as { WebKitPlaybackTargetAvailabilityEvent?: unknown }).WebKitPlaybackTargetAvailabilityEvent !== "undefined"
    && typeof (HTMLVideoElement.prototype as { webkitShowPlaybackTargetPicker?: unknown }).webkitShowPlaybackTargetPicker === "function";
}

/** Consecutive fatal errors that HLS may recover from before playback reports a failure. */
export const HLS_RECOVERY_LIMIT = 3;

/** The text of a subtitle file: UTF-16 with a byte order mark, UTF-8, or Windows-1252 as in older files. */
export function decodeSubtitle(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return new TextDecoder("windows-1252").decode(bytes); }
}

/** Convert a simple SRT subtitle payload into WebVTT text. */
export function srtToVtt(srt: string, streamOffsetMs = 0): string {
  const body = srt
    .replace(/\r+/g, "")
    .replace(/^\uFEFF/, "")
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  // WebVTT has no syntax for tags such as {\an8}: a player shows them as text.
  const vtt = body.startsWith("WEBVTT") ? body : "WEBVTT\n\n" + body.replace(/\{\\[^}]*\}/g, "");
  if (!streamOffsetMs) return vtt;
  const milliseconds = (stamp: string) => Math.round(stamp.replace(",", ".").split(":").reduce((value, part) => value * 60 + Number(part), 0) * 1000);
  const timestamp = (value: number) => {
    const ms = Math.max(0, value);
    return `${String(Math.floor(ms / 3_600_000)).padStart(2, "0")}:${String(Math.floor(ms / 60_000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
  };
  return vtt.split(/\n{2,}/).flatMap(block => {
    const timing = /^((?:\d{2,}:)?\d{2}:\d{2}[.,]\d{3})[ \t]+-->[ \t]+((?:\d{2,}:)?\d{2}:\d{2}[.,]\d{3})([^\n]*)$/m.exec(block);
    if (!timing) return [block];
    const start = milliseconds(timing[1]!) - streamOffsetMs;
    const end = milliseconds(timing[2]!) - streamOffsetMs;
    if (end <= 0) return [];
    return [block.replace(timing[0], `${timestamp(start)} --> ${timestamp(end)}${timing[3]}`)];
  }).join("\n\n");
}

export const BROWSER_RENDERABLE_SUBTITLE_FORMATS = new Set(["srt", "vtt"]);

/** The converted streams carry H.264 High and AAC-LC. */
const CONVERTED_STREAM_TYPE = 'video/mp4; codecs="avc1.640028,mp4a.40.2"';

/** ManagedMediaSource (iPhone Safari) can play the converted stream through hls.js. */
function managedMediaSourceUsable(): boolean {
  const managed = (window as { ManagedMediaSource?: { isTypeSupported?: (type: string) => boolean } }).ManagedMediaSource;
  try {
    return typeof managed?.isTypeSupported === "function" && managed.isTypeSupported(CONVERTED_STREAM_TYPE);
  } catch {
    return false;
  }
}

/**
 * This browser plays converted streams itself, without hls.js. It reports no
 * end for a stream that still grows, so the page cannot seek in it at the start.
 */
export function playsNativeHls(video: HTMLVideoElement): boolean {
  return typeof window.MediaSource === "undefined" && Boolean(video.canPlayType?.("application/vnd.apple.mpegurl"))
    && !managedMediaSourceUsable();
}

export function attachPlayback(
  video: HTMLVideoElement,
  decision: { mode: "direct"; streamUrl: string; airplayUrl?: string } | { mode: "hls"; manifestUrl: string; airplayUrl?: string },
  hooks: EngineHooks,
  loadHls: () => Promise<{ default: typeof Hls }> = () => import("hls.js"),
): AttachResult {
  // hls.js sets disableRemotePlayback for ManagedMediaSource; later sources must not keep it.
  // A page that blocked remote playback itself keeps the block, and gets no receiver source.
  const remotePlaybackDisabled = video.disableRemotePlayback === true;
  const airplayUrl = remotePlaybackDisabled ? undefined : decision.airplayUrl;
  if (decision.mode === "direct") {
    // The receiver fetches the element source itself, without the browser sign-in.
    video.src = airplayUrl ?? decision.streamUrl;
    hooks.onQualities([{ index: -1, label: "Direct (original)" }]);
    return {
      destroy: () => {
        video.removeAttribute("src");
        video.load();
      },
      setQuality: () => undefined,
      airplay: Boolean(airplayUrl),
    };
  }

  let destroyed = false;
  let native = false;
  let hls: Hls | null = null;
  let failures = 0;
  let recoveries = 0;
  let airplaySource: HTMLSourceElement | null = null;
  const useNative = () => {
    native = true;
    hooks.onQualities([{ index: -1, label: "Auto" }]);
    // The receiver route always holds its first playlist for the native prebuffer.
    if (airplayUrl) {
      video.src = airplayUrl;
      return;
    }
    // The server holds the first native playlist until enough segments exist.
    const hash = decision.manifestUrl.indexOf("#");
    const path = hash < 0 ? decision.manifestUrl : decision.manifestUrl.slice(0, hash);
    video.src = `${path}${path.includes("?") ? "&" : "?"}native=1${hash < 0 ? "" : decision.manifestUrl.slice(hash)}`;
  };
  const nativeHls = () => Boolean(video.canPlayType?.("application/vnd.apple.mpegurl"));
  // Safari on Mac and iPad can expose both APIs. hls.js defaults to the
  // ordinary MediaSource there, which uses a single src instead of source children.
  const noMse = typeof window.MediaSource === "undefined";
  const managed = (noMse || Boolean(airplayUrl)) && nativeHls() && managedMediaSourceUsable();
  const airplay = Boolean(airplayUrl) && (managed || (noMse && nativeHls()));
  if (playsNativeHls(video)) useNative();
  else void loadHls().then(({ default: HlsPlayer }) => {
    if (destroyed) return;
    if (!HlsPlayer.isSupported()) {
      if (nativeHls()) useNative();
      else hooks.onError("This browser cannot play converted streams.");
      return;
    }
    const player = new HlsPlayer({
      capLevelToPlayerSize: false, startPosition: 0,
      ...(managed && airplayUrl ? { preferManagedMediaSource: true } : {}),
    });
    hls = player;
    player.on(HlsPlayer.Events.MANIFEST_PARSED, (_e, data) => {
      if (destroyed) return;
      hooks.onQualities([
        ...(data.levels ?? []).map((l, index) => ({
          index,
          label: l.height ? `${l.height}p` : `${Math.round((l.bitrate ?? 0) / 1000)} kbps`,
        })),
        { index: -1, label: "Auto" },
      ]);
    });
    if (managed && airplayUrl) {
      // hls.js attaches ManagedMediaSource with one blob source and forces
      // disableRemotePlayback. Its buffer controller handles MEDIA_ATTACHING
      // first, so this runs after the blob source exists, on each attach
      // including recovery. WebKit then plays the blob locally and gives the
      // second source to an AirPlay receiver.
      player.on(HlsPlayer.Events.MEDIA_ATTACHING, () => {
        if (destroyed) return;
        airplaySource?.remove();
        airplaySource = document.createElement("source");
        airplaySource.type = "application/x-mpegURL";
        airplaySource.src = airplayUrl;
        video.appendChild(airplaySource);
        video.disableRemotePlayback = false;
      });
    }
    // Buffered media proves the stream recovered; later faults get a fresh budget.
    player.on(HlsPlayer.Events.FRAG_BUFFERED, () => { failures = 0; });
    player.on(HlsPlayer.Events.ERROR, (_e, data) => {
      if (!data.fatal || destroyed) return;
      const recoverable = data.type === HlsPlayer.ErrorTypes.NETWORK_ERROR || data.type === HlsPlayer.ErrorTypes.MEDIA_ERROR;
      if (!recoverable || failures >= HLS_RECOVERY_LIMIT) {
        hooks.onError(`playback error: ${data.details}`, data.type === HlsPlayer.ErrorTypes.MEDIA_ERROR);
        return;
      }
      failures++;
      recoveries++;
      if (data.type === HlsPlayer.ErrorTypes.NETWORK_ERROR) player.startLoad();
      else player.recoverMediaError();
    });
    player.loadSource(decision.manifestUrl);
    player.attachMedia(video);
  }, () => {
    if (destroyed) return;
    if (managed) useNative();
    else hooks.onError("Could not load the stream player.");
  });

  return {
    destroy: () => {
      destroyed = true;
      if (hls) {
        hls.destroy();
        hls = null;
        // hls.js removes the source children only when it still owns the first one.
        airplaySource?.remove();
        airplaySource = null;
        video.disableRemotePlayback = remotePlaybackDisabled;
      }
      if (native) {
        video.removeAttribute("src");
        video.load();
      }
    },
    setQuality: (index: number) => {
      if (hls) hls.currentLevel = index;
    },
    airplay,
    streamStart: () => hls?.levels[0]?.details?.fragmentStart ?? 0,
    stats: () => {
      if (!hls) return { recoveries };
      const level = hls.levels[hls.currentLevel];
      const estimate = hls.bandwidthEstimate;
      return {
        levels: hls.levels.length,
        recoveries,
        ...(level ? { level: { height: level.height || undefined, bitrateKbps: level.bitrate ? Math.round(level.bitrate / 1000) : undefined } } : {}),
        ...(Number.isFinite(estimate) && estimate > 0 ? { bandwidthKbps: Math.round(estimate / 1000) } : {}),
      };
    },
  };
}
