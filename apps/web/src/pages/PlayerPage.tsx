/**
 * Web player page: negotiation → direct play or HLS; overlay controls
 * with audio, subtitle, quality and version selection; seek with resume reporting; autoplay next episode from the
 * library's series ordering; accessible keyboard controls and live regions.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { Text, Title } from "@mantine/core";
import { IconChevronLeft } from "symbols-react";
import { api, type ApiError, type LibraryItem, type PlaybackDecision, type PlaybackPreferences, type SeriesEpisode, type SubtitleTrack } from "../api";
import "../components/quality-tag.css";
import { attachPlayback, BROWSER_RENDERABLE_SUBTITLE_FORMATS, decodeSubtitle, srtToVtt } from "../player/engine";
import { newViewing, ProgressReporter, type ProgressState } from "../player/progress";
import { canSeekInStream, playbackTimeline, titleDuration, titlePosition } from "../player/timeline";
import { PlayerSurface, type PlayerStepFocus } from "../player/PlayerSurface";
import { PlayerFailure, PlayerWaiting, type PlaybackFailure } from "../player/PlayerStatus";
import {
  fetchMediaSegments,
  fetchSeekPreviews,
  type MediaSegment,
  type SeekPreviewState,
} from "../player/player-extras-api";
import { trackInLanguage, type AudioTrack, type PlaybackNegotiation, type PlaybackTrackPreferences, type PlaybackVersion } from "@tantalar/contracts";
import type { PlayerSetting, SubtitleOption } from "../player/PlayerPanels";
import { hdrScreen, namesCodec, playbackCapabilities, probeBrowserCodecs, remuxVersion } from "../player/versions";
import { movieSummary } from "../components/MovieMetadata";
import { useMediaLists } from "../media/MediaLists";
import { nextInPlaylist, previousInPlaylist } from "../media/lists";
import { chunks, playlistBlock, useLookups } from "../media/lookups";
import { keepVersion, replacePlayer } from "../player/return";
import { CodecTag, factLine, versionDetail } from "../components/CodecTag";
import { codecLabel, REMUX_LABEL } from "../state-label";

const SEEK_PREVIEW_POLL_MS = 3_000;
const SEEK_PREVIEW_MAX_POLLS = 10;

function useMediaSegments(mediaId: string | undefined, enabled: boolean): readonly MediaSegment[] {
  const [segments, setSegments] = useState<readonly MediaSegment[]>([]);
  useEffect(() => {
    setSegments([]);
    if (!enabled || !mediaId) return;
    const controller = new AbortController();
    void fetchMediaSegments(mediaId, controller.signal).then((list) => {
      if (!controller.signal.aborted) setSegments(list);
    });
    return () => controller.abort();
  }, [mediaId, enabled]);
  return segments;
}

function useSeekPreviews(mediaId: string | undefined, enabled: boolean): SeekPreviewState | null {
  const [state, setState] = useState<SeekPreviewState | null>(null);
  useEffect(() => {
    setState(null);
    if (!enabled || !mediaId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let polls = 0;

    const load = async (prepare: boolean) => {
      const manifest = await fetchSeekPreviews(mediaId, { prepare, signal: controller.signal });
      if (controller.signal.aborted || !manifest) return;
      if (manifest.status === "ready") {
        setState({ mediaId, manifest });
        return;
      }
      if (manifest.status === "generating" && polls < SEEK_PREVIEW_MAX_POLLS) {
        polls += 1;
        timer = setTimeout(() => { void load(false); }, SEEK_PREVIEW_POLL_MS);
      }
    };

    void load(true);
    return () => {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [mediaId, enabled]);
  return state;
}

const RESUME_END_MARGIN_SECONDS = 5;
/** The server counts a title as finished from this share of its duration. */
const FINISHED_RATIO = 0.95;

const HEIGHTS = [2160, 1080, 720, 480, 360] as const;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const MODE_LABELS = { auto: "Auto", direct: "Direct play", transcode: "Convert" } as const;
const ENCODER_LABELS = { auto: "Auto", software: "Software", gpu: "GPU" } as const;
/** Local subtitle files above this size are not subtitle files. */
const LOCAL_SUBTITLE_MAX_BYTES = 5 * 1024 * 1024;
/** HTMLMediaElement error codes that mean the browser cannot decode this source. */
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;
/** After this long without playback, the player says that the wait is unusual. */
const SLOW_START_MS = 10_000;
/** After this long without an answer from the server, the player names the usual cause. */
const DISK_HINT_MS = 4_000;
/** Playlist entries in one library lookup. More entries can make the URL longer than the server accepts. */
const LOOKUP_ENTRIES = 48;
/** What the player waits for. "preparing" is the server's stream start; the server limits it to 32 seconds. */
const WAITING_LABELS = { preparing: "Preparing the stream…", loading: "Loading the video…", buffering: "Buffering…" } as const;
const START_FAILURE = "Tantalar could not prepare this video. Try again, or choose another mode in Settings.";
const NETWORK_FAILURE = "The video stopped loading. Check the connection to Tantalar, then try again.";
const DECODE_FAILURE = "This browser could not play the video. Try again, or choose another mode in Settings.";

// Only display known viewer messages. Other failures can contain server paths or decoder diagnostics.
function startFailure(reason: unknown, fallback = START_FAILURE): string {
  switch (reason) {
    case "The server is already converting as many videos as it can. Try again when another video stops.":
    case "Tantalar took too long to respond. Please try again.":
    case "Could not reach Tantalar. Check that the server is running and try again.":
      return reason;
    default:
      return fallback;
  }
}

/** A track from the inventory, or a file that the viewer opened from this device. */
type SubtitleChoice = Pick<SubtitleTrack, "trackId" | "lang" | "format" | "label" | "forced" | "hearingImpaired"> & {
  readonly source: SubtitleTrack["source"] | "device";
};

const languages = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames("en", { type: "language", fallback: "none" }) : null;

/** "und" and empty tags mean the file does not name the language. */
export function languageLabel(lang: string | undefined): string {
  if (!lang || lang.toLowerCase() === "und") return "Unknown";
  try { return languages?.of(lang) ?? lang; } catch { return lang; }
}

export function subtitleLabel(track: SubtitleChoice): string {
  const label = track.label?.trim();
  const name = label && (track.source === "device" || label.toLowerCase() !== track.lang.toLowerCase()) ? label : languageLabel(track.lang);
  const flags = [track.forced ? "Forced" : null, track.hearingImpaired ? "SDH" : null]
    .filter(flag => flag && !name.toLowerCase().includes(flag.toLowerCase()));
  return [name, ...flags].join(" · ");
}

/** Safari plays the video on an AirPlay receiver now. */
const playsOnReceiver = (video: HTMLVideoElement | null) =>
  (video as { webkitCurrentPlaybackTargetIsWireless?: boolean } | null)?.webkitCurrentPlaybackTargetIsWireless === true;

export async function ensurePlaybackReady(decision: PlaybackDecision): Promise<{ videoEncoder?: string } | undefined> {
  if (decision.mode === "hls") return await api.startTranscodeSession(decision.sessionId);
  return undefined;
}

export interface PlayerBack {
  label: string;
  onBack: () => void;
}

interface PlayerSound { volume: number; muted: boolean }
/** The languages that the viewer chose. Without a choice, the saved settings decide. null means subtitles off. */
interface PlayerTracks { audio?: PlaybackTrackPreferences["audio"]; subtitle?: { lang: string; forced: boolean } | null }

export function PlayerPage({ fileId, playlistId, anyVersion, versionId, onPlaybackProgress, back }: {
  fileId: string;
  /** Set when playback started from a playlist: the next title follows the playlist order. */
  playlistId?: string;
  /** Playback started from a card for the whole film, so no version was chosen. */
  anyVersion?: boolean;
  /** The version that the address names, after a choice in the player or on the title page. */
  versionId?: string;
  onPlaybackProgress?: (positionMs: number, durationMs: number) => void;
  /** The way out of the full-window player. */
  back?: PlayerBack;
}) {
  const [autoplayNext, setAutoplayNext] = useState(true);
  // Mode, quality, encoder and speed carry on to the next episode.
  const [preferences, setPreferences] = useState<PlaybackPreferences>({});
  const [speed, setSpeed] = useState(1);
  // Each title has its own video element. The sound carries on, and the stage keeps fullscreen open between two titles.
  const soundRef = useRef<PlayerSound>({ volume: 1, muted: false });
  const tracksRef = useRef<PlayerTracks>({});
  const stageRef = useRef<HTMLDivElement>(null);
  const stepFocusRef = useRef<PlayerStepFocus | null>(null);
  return <div ref={stageRef} className="tantalar-player-stage">
    <PlayerSession key={fileId} fileId={fileId} playlistId={playlistId} anyVersion={anyVersion} versionId={versionId} onPlaybackProgress={onPlaybackProgress}
      autoplayNext={autoplayNext} onAutoplayChange={setAutoplayNext} back={back} soundRef={soundRef} tracksRef={tracksRef} stageRef={stageRef} stepFocusRef={stepFocusRef}
      preferences={preferences} onPreferencesChange={setPreferences} speed={speed} onSpeedChange={setSpeed} />
  </div>;
}

function PlayerBackButton({ back }: { back?: PlayerBack }) {
  if (!back) return null;
  return <button type="button" className="tantalar-player__button tantalar-player__back" aria-label={back.label} title={back.label} onClick={back.onBack}>
    <IconChevronLeft aria-hidden="true" />
  </button>;
}

function PlayerSession({ fileId, playlistId, anyVersion, versionId: openedVersion, onPlaybackProgress, autoplayNext, onAutoplayChange, back, soundRef, tracksRef, stageRef, stepFocusRef,
  preferences = {}, onPreferencesChange, speed = 1, onSpeedChange }: {
  fileId: string;
  playlistId?: string;
  anyVersion?: boolean;
  versionId?: string;
  back?: PlayerBack;
  soundRef: RefObject<PlayerSound>;
  tracksRef: RefObject<PlayerTracks>;
  stageRef: RefObject<HTMLDivElement | null>;
  stepFocusRef: RefObject<PlayerStepFocus | null>;
  onPlaybackProgress?: (positionMs: number, durationMs: number) => void;
  autoplayNext: boolean;
  onAutoplayChange: (value: boolean) => void;
  preferences?: PlaybackPreferences;
  onPreferencesChange?: (value: PlaybackPreferences) => void;
  speed?: number;
  onSpeedChange?: (value: number) => void;
}) {
  const preparingRef = useRef<HTMLElement>(null);
  const library = useQuery({ queryKey: ["library", "file", fileId], queryFn: ({ signal }) => api.lookupLibrary({ files: [fileId] }, signal) });
  const item = library.data?.items.find((candidate) => candidate.fileId === fileId);
  const videoRef = useRef<HTMLVideoElement>(null);
  const attachVideo = useCallback((video: HTMLVideoElement | null) => {
    if (video) {
      video.volume = soundRef.current.volume;
      video.muted = soundRef.current.muted;
    } else if (videoRef.current) soundRef.current = { volume: videoRef.current.volume, muted: videoRef.current.muted };
    videoRef.current = video;
  }, [soundRef]);
  const engineRef = useRef<ReturnType<typeof attachPlayback> | null>(null);
  const reporterRef = useRef<ProgressReporter | null>(null);
  const progressStateRef = useRef<ProgressState>({ lastSent: 0, rewindFloorMs: null });
  const initialResumeMsRef = useRef<number | null>(null);
  const switchingRef = useRef(false);
  const restartInProgressRef = useRef(false);
  const restartGenerationRef = useRef(0);
  const queuedSeekRef = useRef<number | null>(null);
  const pendingTargetRef = useRef<number | null>(null);
  const restoringTargetRef = useRef<number | null>(null);
  const initialNearEndRef = useRef(false);
  const restartPlaybackRef = useRef<(positionMs: number, allowRewind: boolean) => void>(() => {});
  const restartRewindRef = useRef(false);
  const seekChainStartRef = useRef<number | null>(null);
  const seekAllowsRewindRef = useRef(false);
  const seekWasRestoreRef = useRef(false);
  const pendingResumeMsRef = useRef<number | null>(null);
  const lastSubtitleRef = useRef<SubtitleChoice | null>(null);
  const defaultSubtitleSessionRef = useRef<string | null>(null);
  /** A same-file restart keeps the chosen track by id: multiple tracks can share a language. */
  const retainSubtitleRef = useRef<string | null>(null);
  const preferencesRef = useRef(preferences);
  /** Only the current version needs conversion after a decode failure. */
  const fallbackTranscodeRef = useRef(false);
  /** A GPU or copied stream that the browser cannot decode converts once in software, for the current version only. */
  const fallbackSoftwareRef = useRef(false);
  /** The session that started a recovery. Its later errors belong to the same failure. */
  const recoveringSessionRef = useRef<string | null>(null);
  const recoverPlaybackRef = useRef<(video: HTMLVideoElement, failure: PlaybackFailure) => boolean>(() => false);
  const toReceiverRef = useRef<() => void>(() => undefined);
  const autoplayPendingRef = useRef(false);
  const localContentRef = useRef(new Map<string, string>());
  const [localTracks, setLocalTracks] = useState<readonly SubtitleChoice[]>([]);
  const [startedEncoder, setStartedEncoder] = useState<string | undefined>(undefined);
  /** The current engine gave the element a source that an AirPlay receiver can play. */
  const [airplay, setAirplay] = useState(false);
  const loadSubtitle = (track: SubtitleChoice, signal: AbortSignal): Promise<string> => track.source === "device"
    ? Promise.resolve(localContentRef.current.get(track.trackId) ?? "")
    // The content route returns SRT or VTT. srtToVtt passes VTT through.
    : fetch(`/api/v1/library/subtitles/${encodeURIComponent(track.trackId)}`, { signal }).then(async res => {
      if (!res.ok) throw new Error(`subtitle request failed (${res.status})`);
      return res.text();
    });
  const capabilities = (changingVersion = false) => {
    const chosen = preferencesRef.current;
    if (!changingVersion && fallbackSoftwareRef.current) return playbackCapabilities({ ...chosen, mode: "transcode", encoder: "software" }, true);
    return playbackCapabilities(!changingVersion && fallbackTranscodeRef.current && (chosen.mode ?? "auto") === "auto" ? { ...chosen, mode: "transcode" } : chosen,
      playsOnReceiver(videoRef.current));
  };

  const [override, setOverride] = useState<PlaybackNegotiation | null>(null);
  const [switching, setSwitching] = useState(false);
  const [versionNotice, setVersionNotice] = useState<string | null>(null);
  const switchRestoreRef = useRef<{ positionMs: number; notice: string } | null>(null);
  const switchPositionRef = useRef<{ positionMs: number; playing: boolean; notice: string; allowRewind?: boolean } | null>(null);
  const restorePlayingRef = useRef(false);
  const resumeWasSwitchRef = useRef(false);
  const mountedRef = useRef(true);
  const pendingClosesRef = useRef(new Set<Promise<unknown>>());
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  /** A problem beside playback, such as a subtitle that did not load. */
  const [error, setError] = useState<string | null>(null);
  /** Playback itself stopped or never started. */
  const [failure, setFailure] = useState<PlaybackFailure | null>(null);
  const [waiting, setWaiting] = useState<keyof typeof WAITING_LABELS | null>("preparing");
  const [slow, setSlow] = useState(false);
  const [diskHint, setDiskHint] = useState(false);
  const [serverOverloaded, setServerOverloaded] = useState(false);
  const playedRef = useRef(false);
  /** The title position to return to. Teardown of a failed source resets the element to zero. */
  const failedPositionMsRef = useRef<number | null>(null);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [selectedTrackId, setSelectedTrackId] = useState("");
  const [videoSize, setVideoSize] = useState("");
  const [pictureHeight, setPictureHeight] = useState(0);

  const updatePictureSize = (video: HTMLVideoElement) => {
    setVideoSize(video.videoWidth > 0 && video.videoHeight > 0 ? `${video.videoWidth} × ${video.videoHeight}` : "");
    setPictureHeight(video.videoHeight > 0 ? video.videoHeight : 0);
  };
  const playWhenReady = (video: HTMLVideoElement) => {
    const generation = restartGenerationRef.current;
    void video.play().catch((cause: unknown) => {
      if (!mountedRef.current || generation !== restartGenerationRef.current || !video.paused) return;
      if ((cause as Error)?.name === "NotAllowedError") setVersionNotice("The browser blocked autoplay. Press play to start.");
    });
  };

  const negotiate = useQuery({
    queryKey: ["negotiate", fileId],
    queryFn: async () => {
      const [resume, caps] = await Promise.all([
        api.resumePoint(fileId).catch(() => ({ resumePoint: null })), capabilities(),
      ]);
      const point = resume.resumePoint;
      const finished = !!point && point.durationMs > 0 && point.positionMs >= point.durationMs * FINISHED_RATIO;
      // A finished title starts at the beginning, and its new viewing is saved.
      if (finished) progressStateRef.current = newViewing();
      initialResumeMsRef.current = point && !finished && point.positionMs > 1000 ? point.positionMs : null;
      const positionMs = initialResumeMsRef.current ?? 0;
      const nearEnd = (durationMs: number) => durationMs > 0 && positionMs > durationMs - RESUME_END_MARGIN_SECONDS * 1000 && positionMs <= durationMs;
      initialNearEndRef.current = false;
      const { audio, subtitle } = tracksRef.current;
      const chosen: PlaybackTrackPreferences | undefined = audio || subtitle === null
        ? { ...(audio ? { audio } : {}), ...(subtitle === null ? { subtitle } : {}) } : undefined;
      const start = (version?: string) => api.negotiate(fileId, caps, version, chosen, positionMs, anyVersion);
      // The file in the address can be gone after a reload. The film then starts as it does without a choice.
      let result = await (openedVersion ? start(openedVersion).catch(cause => {
        if ((cause as ApiError).status !== 403) throw cause;
        return start();
      }) : start());
      if (result.decision.mode === "hls") {
        initialNearEndRef.current = nearEnd(result.decision.durationMs ?? 0);
        if (initialNearEndRef.current && (result.decision.streamOffsetMs ?? 0) > 0) {
          await api.closePlaybackSession(result.decision.sessionId);
          result = await api.negotiate(fileId, caps, result.versionId, chosen, 0);
        }
      }
      if (!mountedRef.current) await api.closePlaybackSession(result.decision.sessionId);
      return result;
    },
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const negotiation = override ?? negotiate.data;
  const activeFileId = negotiation?.fileId ?? fileId;
  const decision: PlaybackDecision | undefined = negotiation?.decision;
  const timeline = useMemo(() => playbackTimeline(decision), [decision]);
  const streamOffsetMs = timeline?.streamOffsetMs ?? 0;
  const timelineRef = useRef(timeline);
  useLayoutEffect(() => { timelineRef.current = timeline; }, [timeline]);
  const subtitles = useQuery({
    queryKey: ["subtitles", activeFileId],
    queryFn: () => api.subtitles(activeFileId),
  });
  const serverTracks: readonly SubtitleTrack[] = subtitles.data?.tracks ?? [];
  const tracks: readonly SubtitleChoice[] = useMemo(() => [...serverTracks, ...localTracks], [serverTracks, localTracks]);

  useEffect(() => {
    if (!versionNotice) return;
    const timer = window.setTimeout(() => setVersionNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [versionNotice]);

  const finishSwitchRestore = useCallback((video: HTMLVideoElement, nearEnd = false) => {
    const restore = switchRestoreRef.current;
    if (!restore) return;
    const kept = !nearEnd && Math.abs(titlePosition(video, timelineRef.current) * 1000 - restore.positionMs) <= 2000;
    const chosenDuration = timelineRef.current?.durationMs
      ?? (decision?.mode === "direct" && Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined);
    if (!kept) reporterRef.current?.protectPosition(restore.positionMs, true, chosenDuration);
    if (restore.notice || !kept) setVersionNotice(`${restore.notice ? `${restore.notice} ` : ""}${kept ? "Playback position kept."
      : nearEnd ? "Near the end. Playback starts from the beginning. Your saved position is unchanged."
        : "This stream starts from the beginning. Your saved position is unchanged."}`);
    switchRestoreRef.current = null;
  }, [decision?.mode]);

  const resetSeekChain = useCallback(() => {
    seekChainStartRef.current = null;
    seekAllowsRewindRef.current = false;
    seekWasRestoreRef.current = false;
  }, []);

  const abortRestart = useCallback((clearDisplay = true) => {
    restartInProgressRef.current = false;
    queuedSeekRef.current = null;
    restartGenerationRef.current++;
    resetSeekChain();
    if (clearDisplay) {
      pendingTargetRef.current = null;
      restoringTargetRef.current = null;
      if (videoRef.current) setPosition(titlePosition(videoRef.current, timelineRef.current));
    }
  }, [resetSeekChain]);

  const currentPositionMs = useCallback(() => {
    const video = videoRef.current;
    return pendingResumeMsRef.current ?? Math.round((pendingTargetRef.current ?? (video ? titlePosition(video, timelineRef.current) : 0)) * 1000);
  }, []);
  /** A failure ends its source. Later errors of that source, such as an expired session, have the same cause. */
  const failPlayback = useCallback((next: PlaybackFailure, positionMs: number) => {
    if (failedPositionMsRef.current !== null) return;
    failedPositionMsRef.current = positionMs;
    setWaiting(null);
    setFailure(next);
    // Buffered data would play on behind the failure. Without data, Pause would stay over a black picture.
    videoRef.current?.pause();
  }, []);

  const audioTracks = negotiation?.audioTracks ?? [];
  const selectedAudio = negotiation?.selectedAudioTrack;
  const seekTo = useCallback((seconds: number, user = true, commit = true) => {
    const video = videoRef.current;
    const mapping = timelineRef.current;
    if (!video) return false;
    const total = titleDuration(video, mapping);
    if (total <= 0) return false;
    const target = Math.max(0, Math.min(total, seconds));
    const current = titlePosition(video, mapping);
    if (user && (switchingRef.current || restartInProgressRef.current)) {
      pendingTargetRef.current = target;
      setPosition(target);
      if (commit) queuedSeekRef.current = target;
      return true;
    }
    if (target === current) {
      if (user) pendingTargetRef.current = null;
      if (pendingTargetRef.current === null) setPosition(current);
      return false;
    }
    if (user && mapping && !canSeekInStream(video, target, mapping, engineRef.current?.streamStart?.())) {
      pendingTargetRef.current = target;
      setPosition(target);
      if (commit) restartPlaybackRef.current(Math.round(target * 1000), target < current);
      return true;
    }
    if (user) {
      pendingTargetRef.current = null;
      if (failedPositionMsRef.current !== null) failedPositionMsRef.current = Math.round(target * 1000);
    }
    seekChainStartRef.current ??= current;
    seekAllowsRewindRef.current = user && target < seekChainStartRef.current;
    seekWasRestoreRef.current = !user && switchRestoreRef.current !== null;
    if (user && switchRestoreRef.current) {
      setVersionNotice(switchRestoreRef.current.notice);
      switchRestoreRef.current = null;
    }
    video.currentTime = target - (mapping?.streamOffsetMs ?? 0) / 1000;
    if (pendingTargetRef.current === null) setPosition(titlePosition(video, mapping));
    return true;
  }, []);

  const finishPendingSeek = (generation = restartGenerationRef.current) => {
    if (generation !== restartGenerationRef.current) return;
    restartInProgressRef.current = false;
    // Only committed seeks can start another restart. A drag preview stays pending until release.
    const queued = queuedSeekRef.current;
    queuedSeekRef.current = null;
    restoringTargetRef.current = null;
    if (queued !== null && mountedRef.current) seekTo(queued);
    else {
      pendingTargetRef.current = null;
      if (videoRef.current) setPosition(titlePosition(videoRef.current, timelineRef.current));
    }
  };

  const switchPlayback = async (versionId: string | undefined, audio?: AudioTrack, seekPositionMs?: number, allowRewind = false, options: {
    /** A restart of the same version: keep the audio stream index and the subtitle track. */
    sameFile?: boolean;
    positionMs?: number;
    playing?: boolean;
    notice?: string | ((next: PlaybackNegotiation) => string);
    /** Names the change in a failure message. */
    action?: string;
    onFailure?: () => void;
    /** Replaces the notice, when the old source cannot continue. */
    failure?: (message: string) => void;
  } = {}) => {
    if (!decision || switchingRef.current) return;
    switchingRef.current = true;
    const generation = ++restartGenerationRef.current;
    if (seekPositionMs !== undefined) restartInProgressRef.current = true;
    setSwitching(true);
    setVersionNotice(null);
    const video = videoRef.current;
    // After a failure, each new source continues where playback stopped.
    const failedMs = failedPositionMsRef.current;
    const positionMs = seekPositionMs ?? options.positionMs ?? failedMs ?? Math.round((pendingTargetRef.current ?? (video ? titlePosition(video, timeline) : position)) * 1000);
    const totalMs = Math.round(video ? titleDuration(video, timeline) * 1000 : duration * 1000);
    const startPositionMs = totalMs > 0 && positionMs > totalMs - 1000 && positionMs <= totalMs ? Math.max(0, totalMs - 1000) : positionMs;
    const playing = options.playing ?? (failedMs !== null || (video ? !video.paused : false));
    if (playing) video?.pause();
    const sameFile = options.sameFile || seekPositionMs !== undefined;
    const chosenSubtitle = tracks.find(track => track.trackId === selectedTrackId);
    const selectedSubtitle = chosenSubtitle && chosenSubtitle.source !== "device" ? chosenSubtitle as SubtitleTrack : undefined;
    let changed = false;
    try {
      const changingVersion = versionId !== undefined && versionId !== negotiation?.versionId;
      const next = await api.negotiate(fileId, await capabilities(changingVersion), versionId, {
        audio: audio ?? (selectedAudio ? { lang: selectedAudio.lang, codec: selectedAudio.codec,
          ...(sameFile ? { streamIndex: selectedAudio.streamIndex } : {}) } : undefined),
        subtitle: selectedSubtitle ? { lang: selectedSubtitle.lang, format: selectedSubtitle.format, source: selectedSubtitle.source } : null,
      }, startPositionMs);
      if (!mountedRef.current) {
        await api.closePlaybackSession(next.decision.sessionId);
        return;
      }
      switchPositionRef.current = {
        positionMs, playing, allowRewind,
        notice: next.trackFallbacks?.length
          ? `${next.trackFallbacks.map(track => track === "audio" ? "Audio" : "Subtitle").join(" and ")} track unavailable in this version. The default track is selected.`
          : (typeof options.notice === "function" ? options.notice(next) : options.notice) ?? (seekPositionMs !== undefined ? "Playback position changed." : audio ? "Audio track changed." : "Version changed."),
      };
      // Device files follow every restart. Inventory tracks follow restarts of the same file.
      retainSubtitleRef.current = chosenSubtitle && (chosenSubtitle.source === "device" || (next.fileId ?? activeFileId) === activeFileId)
        ? chosenSubtitle.trackId : null;
      if (changingVersion) {
        fallbackTranscodeRef.current = false;
        fallbackSoftwareRef.current = false;
        if (next.versionId) keepVersion(next.versionId);
      }
      if (audio && !sameFile) tracksRef.current.audio = { lang: audio.lang, codec: audio.codec };
      setSelectedTrackId("");
      setOverride(next);
      changed = true;
    } catch (cause) {
      restartInProgressRef.current = false;
      if (mountedRef.current) {
        options.onFailure?.();
        const message = cause instanceof Error ? cause.message : "Unknown error";
        if (options.failure) options.failure(message);
        else setVersionNotice(`Could not change ${options.action ?? (seekPositionMs !== undefined ? "playback position" : audio ? "audio track" : "version")}. Try again.`);
        if (playing && failedPositionMsRef.current === null) void video?.play().catch(() => undefined);
      }
    } finally {
      switchingRef.current = false;
      if (mountedRef.current) {
        setSwitching(false);
        if (!changed) queueMicrotask(() => finishPendingSeek(generation));
      }
    }
  };
  /**
   * A source that the browser cannot decode gets one more attempt with the same position, tracks, quality and
   * intent to play. Direct play converts. A GPU or copied stream converts in software. A manual direct choice stays.
   */
  const recoverPlayback = (video: HTMLVideoElement, failed: PlaybackFailure): boolean => {
    if (!decision) return false;
    if (recoveringSessionRef.current === decision.sessionId) return true;
    // Another change replaces this source. Report the failure and leave the fallbacks unchanged.
    if (switchingRef.current) return false;
    const chosenMode = preferencesRef.current.mode ?? "auto";
    let notice: string;
    let fallback: typeof fallbackTranscodeRef;
    if (decision.mode === "direct") {
      if (fallbackTranscodeRef.current || chosenMode !== "auto") return false;
      fallback = fallbackTranscodeRef;
      notice = "This browser cannot play the original file. Playback converts it instead.";
    } else {
      const delivered = startedEncoder ?? decision.videoEncoder;
      if (fallbackSoftwareRef.current || chosenMode === "direct" || !(decision.browserOnly || delivered === "copy" || delivered?.startsWith("h264_"))) return false;
      fallback = fallbackSoftwareRef;
      notice = "This browser cannot decode the stream. Playback converts it in software instead.";
    }
    fallback.current = true;
    recoveringSessionRef.current = decision.sessionId;
    const restoreMs = pendingResumeMsRef.current;
    const positionMs = currentPositionMs();
    void switchPlayback(negotiation?.versionId, undefined, undefined, false, {
      sameFile: true, notice, action: "playback mode",
      playing: autoplayPendingRef.current || restorePlayingRef.current || !video.paused,
      ...(restoreMs !== null ? { positionMs: restoreMs } : {}),
      // The failed source stays, so the fallback did not start.
      failure: () => { fallback.current = false; failPlayback(failed, positionMs); },
    });
    return true;
  };
  /** Open a new session for the same version, at the position where playback stopped. */
  const retryPlayback = () => {
    if (switchingRef.current) return;
    const positionMs = failedPositionMsRef.current ?? currentPositionMs();
    abortRestart(false);
    pendingTargetRef.current = null;
    void switchPlayback(negotiation?.versionId, undefined, undefined, false, {
      sameFile: true, playing: true, positionMs, notice: "",
      failure: detail => {
        // The new attempt has its own cause. The position stays.
        failedPositionMsRef.current = null;
        failPlayback({ message: startFailure(detail) }, positionMs);
      },
    });
  };
  useLayoutEffect(() => {
    recoverPlaybackRef.current = recoverPlayback;
    toReceiverRef.current = () => {
      void switchPlayback(negotiation?.versionId, undefined, undefined, false, { sameFile: true, action: "the format for AirPlay", notice: "Playback changed to a format for AirPlay." });
    };
    restartPlaybackRef.current = (positionMs, allowRewind) => { void switchPlayback(negotiation?.versionId, selectedAudio, positionMs, allowRewind); };
    preferencesRef.current = preferences;
  });

  useEffect(() => {
    if (!decision || defaultSubtitleSessionRef.current === decision.sessionId) return;
    const retained = retainSubtitleRef.current;
    // Wait for the inventory before the retained track is given up.
    if (retained && !subtitles.isFetched && !retained.startsWith("device:")) return;
    // A new title starts with the language that the viewer chose before.
    const carried = override ? undefined : tracksRef.current.subtitle;
    if (carried && !subtitles.isFetched) return;
    const renderable = carried ? tracks.filter(track => BROWSER_RENDERABLE_SUBTITLE_FORMATS.has(track.format)) : [];
    const sameLanguage = carried ? trackInLanguage(renderable.filter(track => Boolean(track.forced) === carried.forced), carried.lang)
      ?? trackInLanguage(renderable, carried.lang) : undefined;
    const trackId = retained && tracks.some(track => track.trackId === retained) ? retained : sameLanguage?.trackId ?? decision.subtitleTrackId;
    retainSubtitleRef.current = null;
    if (!trackId) {
      setSelectedTrackId("");
      if (videoRef.current) clearSelectedTrack(videoRef.current);
      defaultSubtitleSessionRef.current = decision.sessionId;
      return;
    }
    const track = tracks.find((item) => item.trackId === trackId);
    if (!track || !BROWSER_RENDERABLE_SUBTITLE_FORMATS.has(track.format)) return;
    defaultSubtitleSessionRef.current = decision.sessionId;
    setSelectedTrackId(trackId);
    lastSubtitleRef.current = track;
    selectTrack(videoRef.current, tracks, trackId, loadSubtitle, (message) => {
      setError(message);
      if (message) setSelectedTrackId("");
    }, streamOffsetMs);
  }, [decision, override, tracks, tracksRef, streamOffsetMs, subtitles.isFetched]);

  useEffect(() => { if (videoRef.current) applySpeed(videoRef.current, speed); }, [speed]);

  // Not each AirPlay receiver decodes what this browser decodes, so the TV gets a stream that plays on each one.
  const browserOnly = decision?.mode === "hls" && decision.browserOnly === true;
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !browserOnly) return;
    // Before this source plays, the element does not have its position, pause state and subtitle yet.
    let started = false;
    const change = () => { if (started && playsOnReceiver(video)) toReceiverRef.current(); };
    const playing = () => { started = true; change(); };
    video.addEventListener("playing", playing, { once: true });
    video.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", change);
    return () => {
      video.removeEventListener("playing", playing);
      video.removeEventListener("webkitcurrentplaybacktargetiswirelesschanged", change);
    };
  }, [browserOnly, decision?.sessionId]);

  // Attach playback once negotiation resolves.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !decision) return;
    setError(null);
    setFailure(null);
    setWaiting(decision.mode === "hls" ? "preparing" : "loading");
    failedPositionMsRef.current = null;
    setVideoSize("");
    setPictureHeight(0);
    setStartedEncoder(undefined);
    const mapping = playbackTimeline(decision);
    const reporter = new ProgressReporter(activeFileId, 10_000, mapping, progressStateRef.current);
    if (mapping && progressStateRef.current.lastSent > mapping.durationMs)
      reporter.protectPosition(progressStateRef.current.lastSent, true, mapping.durationMs);
    reporterRef.current = reporter;
    let cancelled = false;
    let engine: ReturnType<typeof attachPlayback> | null = null;
    let sessionClosed = false;
    const closeSession = (keepalive = false) => {
      if (sessionClosed) return;
      sessionClosed = true;
      const attempt = () => api.closePlaybackSession(decision.sessionId, keepalive).catch((cause: unknown) => {
        if ((cause as { status?: number })?.status !== 404) throw cause;
      });
      const closing = attempt().catch((cause: unknown) => {
        const status = (cause as { status?: number })?.status ?? 0;
        if (status >= 500 && status <= 599) return attempt();
        throw cause;
      });
      pendingClosesRef.current.add(closing);
      const settled = () => pendingClosesRef.current.delete(closing);
      void closing.then(settled, settled);
    };
    // Loading a source also pauses the element. Report a viewer pause only after playback starts.
    let paused: boolean | undefined;
    const onPlaying = () => { paused = false; };
    const onPause = () => { if (paused !== undefined && !switchingRef.current && !video.ended) paused = true; };
    video.addEventListener("playing", onPlaying);
    video.addEventListener("pause", onPause);
    const touchSession = () => {
      void api.touchPlaybackSession(
        decision.sessionId,
        Math.max(0, Math.round(titlePosition(video, mapping) * 1000)),
        Math.max(0, Math.round(titleDuration(video, mapping) * 1000)),
        paused,
      ).then((response) => {
        if (!cancelled && response?.serverLoad) {
          setServerOverloaded(Boolean(response.serverLoad.overloaded));
        }
      }, (cause: unknown) => {
        if (cancelled || (cause as { status?: number })?.status !== 404) return;
        cancelled = true;
        sessionClosed = true;
        const positionMs = currentPositionMs();
        window.clearInterval(heartbeat);
        reporter.stop();
        engine?.destroy();
        engine = null;
        engineRef.current = null;
        setAirplay(false);
        video.pause();
        video.removeAttribute("src");
        video.load();
        failPlayback({ message: "Playback session ended on the server." }, positionMs);
      });
    };
    const heartbeat = window.setInterval(touchSession, 10_000);
    const onPageHide = () => closeSession(true);
    window.addEventListener("pagehide", onPageHide);

    void (async () => {
      try {
        await Promise.all([...pendingClosesRef.current]);
        if (cancelled) return;
        const started = await ensurePlaybackReady(decision);
        if (cancelled) return;
        if (started?.videoEncoder) setStartedEncoder(started.videoEncoder);
        engine = attachPlayback(video, decision, {
          onQualities: () => {}, // The server selects a single rendition per session.
          onError: (msg: string, media?: boolean) => {
            if (cancelled) return;
            const positionMs = currentPositionMs();
            abortRestart();
            const failed = { message: media || msg === "This browser cannot play converted streams." ? DECODE_FAILURE : NETWORK_FAILURE };
            if (media && recoverPlaybackRef.current(video, failed)) return;
            failPlayback(failed, positionMs);
          },
        });
        setWaiting(current => current === "preparing" ? "loading" : current);
        engineRef.current = engine;
        setAirplay(engine.airplay === true);
        reporter.start(video);
      } catch (cause) {
        if (!cancelled) {
          const detail = cause instanceof Error ? cause.message : undefined;
          const positionMs = currentPositionMs();
          abortRestart();
          failPlayback({ message: startFailure(detail) }, positionMs);
        }
      }
    })();

    // A version switch uses the live position, including zero and explicit rewinds.
    const switched = switchPositionRef.current;
    switchPositionRef.current = null;
    const restorePosition = switched?.positionMs ?? initialResumeMsRef.current;
    switchRestoreRef.current = restorePosition !== null ? { positionMs: restorePosition, notice: switched?.notice ?? "" } : null;
    seekWasRestoreRef.current = false;
    seekAllowsRewindRef.current = false;
    seekChainStartRef.current = null;
    // A stream that starts at the position needs no client seek. Protect the
    // position when the stream starts earlier, when the server cannot provide
    // the offset, or when a legacy/direct restore is pending.
    if (restorePosition !== null && (!mapping || mapping.streamOffsetMs < restorePosition || mapping.streamOffsetMs - restorePosition > 2000))
      reporter.protectPosition(restorePosition);
    pendingResumeMsRef.current = restorePosition;
    restoringTargetRef.current = restorePosition === null ? null : restorePosition / 1000;
    restartRewindRef.current = switched?.allowRewind ?? false;
    restorePlayingRef.current = switched?.playing ?? false;
    // The first source of a session starts on its own once it can play. Switches keep the viewer's state.
    autoplayPendingRef.current = switched === null;
    resumeWasSwitchRef.current = switched !== null;
    setPosition(pendingTargetRef.current ?? (mapping?.streamOffsetMs ?? 0) / 1000);
    setDuration(mapping ? mapping.durationMs / 1000 : 0);

    return () => {
      cancelled = true;
      pendingResumeMsRef.current = null;
      switchRestoreRef.current = null;
      seekWasRestoreRef.current = false;
      seekAllowsRewindRef.current = false;
      seekChainStartRef.current = null;
      clearSelectedTrack(video);
      reporter.stop();
      reporter.tick(video, false);
      engine?.destroy();
      setAirplay(false);
      window.clearInterval(heartbeat);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("pause", onPause);
      window.removeEventListener("pagehide", onPageHide);
      closeSession();
      engineRef.current = null;
      reporterRef.current = null;
    };
  }, [decision, activeFileId, abortRestart, currentPositionMs, failPlayback]);

  const isWaiting = negotiate.isPending || switching || (waiting !== null && !failure);
  useEffect(() => {
    if (!isWaiting) return;
    const controller = new AbortController();
    const checkLoad = () => {
      void api.systemLoad({ signal: controller.signal })
        .then((status) => {
          if (!controller.signal.aborted && status) setServerOverloaded(Boolean(status.overloaded));
        })
        .catch(() => undefined);
    };
    if (serverOverloaded) checkLoad();
    const hint = window.setTimeout(() => {
      setDiskHint(true);
      checkLoad();
    }, DISK_HINT_MS);
    const timer = window.setTimeout(() => {
      setSlow(true);
      checkLoad();
    }, SLOW_START_MS);
    return () => {
      controller.abort();
      window.clearTimeout(hint);
      window.clearTimeout(timer);
      setDiskHint(false);
      setSlow(false);
    };
  }, [isWaiting, switching, decision?.sessionId]);

  // Previous and next playlist entries, or outside a playlist the adjacent episodes of the show.
  const seriesAdjacent = useSeriesAdjacent(playlistId ? undefined : item, fileId);
  const playlistAdjacent = usePlaylistAdjacent(playlistId, fileId);
  const navigationPending = playlistId ? playlistAdjacent.loading : seriesAdjacent.loading;
  const previousFileId = playlistId ? playlistAdjacent.previous?.fileId ?? null : seriesAdjacent.previous?.fileId ?? null;
  const nextFileId = playlistId ? playlistAdjacent.next?.fileId ?? null : seriesAdjacent.next?.fileId ?? null;
  const previousTitle = playlistId
    ? (playlistAdjacent.previous ? `Previous in playlist: ${playlistItemLabel(playlistAdjacent.previous)}` : undefined)
    : (seriesAdjacent.previous ? `Previous episode: ${episodeTargetLabel(seriesAdjacent.previous)}` : undefined);
  const nextTitle = playlistId
    ? (playlistAdjacent.next ? `Next in playlist: ${playlistItemLabel(playlistAdjacent.next)}` : undefined)
    : (seriesAdjacent.next ? `Next episode: ${episodeTargetLabel(seriesAdjacent.next)}` : undefined);
  const stepTo = (targetFileId: string, direction: "previous" | "next") => {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement || stageRef.current?.contains(active)) {
      stepFocusRef.current = direction;
    }
    replacePlayer(targetFileId, playlistId);
  };
  const showNavigation = Boolean(previousFileId || nextFileId || navigationPending);
  const navigation = showNavigation ? {
    previous: {
      label: playlistId ? "Previous in playlist" : "Previous episode",
      ...(previousTitle ? { title: previousTitle } : {}),
      ...(previousFileId ? { onSelect: () => stepTo(previousFileId, "previous") } : {}),
    },
    next: {
      label: playlistId ? "Next in playlist" : "Next episode",
      ...(nextTitle ? { title: nextTitle } : {}),
      ...(nextFileId ? { onSelect: () => stepTo(nextFileId, "next") } : {}),
    },
  } : undefined;

  useEffect(() => {
    if (!(negotiate.isPending || negotiate.isError) || !stepFocusRef.current) return;
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) {
      preparingRef.current?.focus({ preventScroll: true });
    }
  }, [negotiate.isPending, negotiate.isError, stepFocusRef]);
  const onEnded = useCallback(() => {
    const v = videoRef.current;
    if (v && reporterRef.current) {
      if (timeline || (decision?.mode === "direct" && Number.isFinite(v.duration))) reporterRef.current.releaseProtection();
      reporterRef.current.tick(v, false);
    }
    if (autoplayNext && nextFileId) {
      replacePlayer(nextFileId, playlistId);
    }
  }, [autoplayNext, nextFileId, playlistId, timeline, decision?.mode]);

  const chooseSubtitle = (trackId: string, available: readonly SubtitleChoice[] = tracks) => {
    const track = available.find(item => item.trackId === trackId);
    const renderable = !trackId || (track && BROWSER_RENDERABLE_SUBTITLE_FORMATS.has(track.format));
    if (!renderable) {
      setError(`Subtitle format ${track?.format ?? "unknown"} is not browser-renderable.`);
      return;
    }
    if (track) lastSubtitleRef.current = track;
    // A subtitle file from the device belongs to this title only.
    if (!track) tracksRef.current.subtitle = null;
    else tracksRef.current.subtitle = track.source === "device" ? undefined : { lang: track.lang, forced: Boolean(track.forced) };
    setSelectedTrackId(trackId);
    setError(null);
    selectTrack(videoRef.current, available, trackId, loadSubtitle, message => {
      setError(message);
      if (message) setSelectedTrackId("");
    }, timeline?.streamOffsetMs);
  };
  const openSubtitleFile = (file: File) => {
    const format = /\.vtt$/i.test(file.name) ? "vtt" : /\.srt$/i.test(file.name) ? "srt" : null;
    if (!format) { setError("Choose an SRT or VTT subtitle file."); return; }
    if (file.size > LOCAL_SUBTITLE_MAX_BYTES) { setError("This subtitle file is larger than 5 MB."); return; }
    void file.arrayBuffer().then(buffer => {
      if (!mountedRef.current) return;
      const content = decodeSubtitle(new Uint8Array(buffer));
      const trackId = `device:${localContentRef.current.size + 1}`;
      localContentRef.current.set(trackId, content);
      const track: SubtitleChoice = { trackId, lang: "und", format, source: "device", label: file.name.replace(/\.(srt|vtt)$/i, "") };
      const next = [...localTracks, track];
      setLocalTracks(next);
      chooseSubtitle(trackId, [...serverTracks, ...next]);
    }, () => setError("Could not read this subtitle file."));
  };
  const renderableTracks = tracks.filter(track => BROWSER_RENDERABLE_SUBTITLE_FORMATS.has(track.format));
  const toggleSubtitles = () => {
    if (switching) return;
    const remembered = renderableTracks.find(track => track.trackId === lastSubtitleRef.current?.trackId)
      ?? renderableTracks.find(track => track.lang === lastSubtitleRef.current?.lang
      && track.format === lastSubtitleRef.current?.format && track.source === lastSubtitleRef.current?.source);
    const preferred = remembered ?? renderableTracks.find(track => track.trackId === decision?.subtitleTrackId) ?? renderableTracks[0];
    chooseSubtitle(selectedTrackId ? "" : preferred?.trackId ?? "");
  };
  const currentVersion = negotiation?.versions?.find(version => version.id === negotiation.versionId);
  // The server says "unknown" for a file that it did not probe. The version can still name its codec.
  const probedCodec = negotiation?.mediaInfo?.videoCodec;
  const sourceCodec = probedCodec && probedCodec !== "unknown" ? probedCodec : currentVersion?.videoCodec;
  // A title with one file has no list of versions, so its label is on the open file.
  const remux = negotiation?.versions?.length ? remuxVersion(currentVersion) : item?.bluRayRemux === true;
  const versionFacts = (version: PlaybackVersion, codec: ReactNode) => [version.profileName, version.quality, codec, remuxVersion(version) ? REMUX_LABEL : null].filter(Boolean);
  const codecTag = (version: PlaybackVersion) => codecLabel(version.videoCodec) ? <CodecTag value={version.videoCodec} /> : null;
  const audioLabel = (track: AudioTrack, index: number) => `Track ${index + 1} · ${languageLabel(track.lang)} · ${track.codec.toUpperCase()}${track.default ? " · Default" : ""}`;
  const hlsDecision = decision?.mode === "hls" ? decision : undefined;
  const actualEncoder = startedEncoder ?? hlsDecision?.videoEncoder;
  // HLS with a copied video stream only repackages the file. Only a real encoder converts the picture.
  const copied = actualEncoder === "copy";
  const actualMode = !decision ? "Preparing" : decision.mode === "direct" ? "Direct play" : copied ? "Remuxed" : "Converted";
  const deliveryLabel = !decision ? "Preparing" : decision.mode === "direct" ? "Direct play"
    : copied ? "Remuxed · video copied" : actualEncoder ? `Converted · ${actualEncoder}` : "Converted";
  const sourceHeight = negotiation?.mediaInfo?.height;
  // Before the first frame, a converted stream names its planned output size, e.g. 1920x1080.
  const plannedSize = hlsDecision && !copied ? /^(\d+)x(\d+)$/.exec(hlsDecision.qualities[0] ?? "") : null;
  // The decoded picture is the truth. Before it loads, a stream cap never exceeds the source.
  const capHeight = (height?: number) => height && sourceHeight ? Math.min(height, sourceHeight) : height ?? sourceHeight;
  const actualHeight = pictureHeight || (copied ? sourceHeight : capHeight(hlsDecision?.maxHeight));
  const heights = HEIGHTS.filter(height => height === preferences.height || !sourceHeight || height <= Math.max(sourceHeight, 360));
  const mode = preferences.mode ?? "auto";
  const encoder = preferences.encoder ?? "auto";
  /** Change a playback choice and restart the same file with it. A failed restart keeps the old choice. */
  const changePreference = (patch: PlaybackPreferences, notice: string | ((next: PlaybackNegotiation) => string), action: string) => {
    if (switching || !decision) return;
    const previous = preferencesRef.current;
    const next = { ...previous, ...patch };
    preferencesRef.current = next;
    onPreferencesChange?.(next);
    const previousFallback = fallbackTranscodeRef.current;
    const previousSoftware = fallbackSoftwareRef.current;
    if (patch.mode) fallbackTranscodeRef.current = false;
    // A manual mode or encoder choice replaces the software recovery. A quality change keeps it.
    if (patch.mode || patch.encoder) fallbackSoftwareRef.current = false;
    void switchPlayback(negotiation?.versionId, undefined, undefined, false, {
      sameFile: true, notice, action,
      onFailure: () => {
        fallbackTranscodeRef.current = previousFallback;
        fallbackSoftwareRef.current = previousSoftware;
        preferencesRef.current = previous;
        onPreferencesChange?.(previous);
      },
    });
  };
  const hdrSourceAt2160 = Boolean(negotiation?.mediaInfo?.hdr && (sourceHeight ?? 0) >= 2160);
  const autoConvertsHdrToSdr = hdrSourceAt2160 && Boolean(hlsDecision && !copied) && hdrScreen();
  const settings: PlayerSetting[] = [
    ...(negotiation?.versions && negotiation.versions.length > 1 ? [{
      id: "version", label: "Version", value: negotiation.versionId ?? "",  valueLabel: currentVersion ? versionFacts(currentVersion, codecLabel(currentVersion.videoCodec)).join(" · ") : "Default",
      valueContent: currentVersion ? factLine(versionFacts(currentVersion, codecTag(currentVersion))) : undefined,
      disabled: switching, options: negotiation.versions.map(version => ({ value: version.id, label: factLine([...versionFacts(version, namesCodec(version) ? null : codecTag(version)), version.directPlay ? null : "Converted"]), detail: version.detail ? versionDetail(version.detail) : undefined })),
      onSelect: (id: string) => { if (!switching && id !== negotiation.versionId) void switchPlayback(id); },
    }] : []),
    { id: "audio", label: "Audio", value: selectedAudio ? String(selectedAudio.streamIndex) : "", valueLabel: selectedAudio ? `${languageLabel(selectedAudio.lang)} · ${selectedAudio.codec.toUpperCase()}` : "Default",
      disabled: switching || audioTracks.length <= 1,
      options: audioTracks.length ? audioTracks.map((track, index) => ({ value: String(track.streamIndex), label: audioLabel(track, index) })) : [{ value: "", label: "Default" }],
      onSelect: value => { const track = audioTracks.find(track => String(track.streamIndex) === value); if (track && !switching && track.streamIndex !== selectedAudio?.streamIndex) void switchPlayback(negotiation?.versionId, track); } },
    { id: "quality", label: "Quality", value: String(preferences.height ?? ""),
      valueLabel: preferences.height ? `${actualHeight ?? preferences.height}p` : actualHeight ? `Auto · ${actualHeight}p` : "Auto",
      note: autoConvertsHdrToSdr && !preferences.height ? "Auto converts to SDR here. Choose 2160p to keep HDR." : undefined,
      disabled: switching || !decision,
      options: [
        { value: "", label: sourceHeight ? `Auto · up to ${sourceHeight}p` : "Auto", ...(autoConvertsHdrToSdr ? { detail: "Converts to SDR" } : {}) },
        ...heights.map(height => ({
          value: String(height),
          label: sourceHeight && height > sourceHeight ? `Up to ${height}p` : `${height}p`,
          ...(autoConvertsHdrToSdr && height === 2160 ? { detail: "Preserves HDR" } : {}),
        })),
      ],
      onSelect: value => {
        const height = value ? Number(value) as NonNullable<PlaybackPreferences["height"]> : undefined;
        if (height !== preferences.height) changePreference({ height }, "Quality changed.", "quality");
      } },
    // The label reports what the server delivers, never only what the viewer asked for.
    { id: "mode", label: "Mode", value: mode,
      valueLabel: mode === "auto" ? `Auto · ${actualMode}`
        : (mode === "direct") === (decision?.mode === "direct") ? MODE_LABELS[mode] : `${actualMode} · ${MODE_LABELS[mode]} unavailable`,
      disabled: switching || !decision,
      options: (["auto", "direct", "transcode"] as const).map(value => ({ value, label: MODE_LABELS[value] })),
      onSelect: value => {
        if (value === mode && !fallbackTranscodeRef.current && !fallbackSoftwareRef.current) return;
        changePreference({ mode: value as typeof mode }, next =>
          value === "direct" && next.decision.mode !== "direct" ? "Direct play is unavailable. The server uses HLS."
            : value === "transcode" && next.decision.mode === "direct" ? "The server plays this file directly. It does not convert it."
              : "Playback mode changed.", "playback mode");
      } },
    { id: "encoder", label: "Encoder", value: encoder,
      valueLabel: copied ? `${ENCODER_LABELS[encoder]} · Copy` : actualEncoder ? `${ENCODER_LABELS[encoder]} · ${actualEncoder}` : ENCODER_LABELS[encoder],
      disabled: switching || !decision,
      options: (["auto", "software", "gpu"] as const).map(value => ({ value, label: ENCODER_LABELS[value] })),
      onSelect: value => {
        if (value === encoder && !fallbackSoftwareRef.current) return;
        const patch = { encoder: value as typeof encoder };
        // Direct play does not encode. Keep the choice for the next converted stream.
        if (decision?.mode === "direct") {
          preferencesRef.current = { ...preferencesRef.current, ...patch };
          onPreferencesChange?.(preferencesRef.current);
          setVersionNotice("Encoder saved. It applies when playback converts.");
        } else changePreference(patch, "Encoder changed.", "encoder");
      } },
    { id: "speed", label: "Speed", value: String(speed), valueLabel: speed === 1 ? "Normal" : `${speed}×`,
      options: SPEEDS.map(value => ({ value: String(value), label: value === 1 ? "Normal" : `${value}×` })),
      onSelect: value => onSpeedChange?.(Number(value)) },
  ];
  const subtitleOptions: SubtitleOption[] = [{ value: "", label: "Off" }, ...tracks.map(track => {
    const renderable = BROWSER_RENDERABLE_SUBTITLE_FORMATS.has(track.format);
    return { value: track.trackId, label: subtitleLabel(track), disabled: !renderable,
      detail: track.source === "device" ? "From device" : !renderable ? `${track.format.toUpperCase()} · Not supported`
        : `${track.source === "embedded" ? "Embedded" : "External"} · ${track.format.toUpperCase()}` };
  })];
  const hdrSource = negotiation?.mediaInfo?.hdr ? negotiation.mediaInfo.hdrKind?.toUpperCase() ?? "HDR" : null;
  // The original picture reaches the screen as HDR only without a conversion, and only on an HDR screen.
  const hdrPicture = Boolean(hdrSource) && (decision?.mode === "direct" || copied) && hdrScreen();
  const infoRows = [
    { label: "Playback", value: deliveryLabel },
    { label: "Version", value: currentVersion?.profileName ?? "Default" },
    { label: "Resolution", value: videoSize || (plannedSize ? `${plannedSize[1]} × ${plannedSize[2]}`
      : hlsDecision && actualHeight ? `${actualHeight}p` : currentVersion?.quality || (sourceHeight ? `${sourceHeight}p` : "Unavailable")) },
    { label: "Source", value: factLine([remux ? REMUX_LABEL : null, codecLabel(sourceCodec) ? <CodecTag value={sourceCodec} /> : sourceCodec?.toUpperCase() ?? "Unknown",
      (selectedAudio?.codec ?? negotiation?.mediaInfo?.audioCodec)?.toUpperCase() ?? "Unknown"]) },
    ...(hdrSource && decision ? [{ label: "Dynamic range", value: hdrPicture ? hdrSource : `SDR, from ${hdrSource}` }] : []),
  ];
  const codecs = useMemo(() => probeBrowserCodecs(), []);
  /** Live figures only. The rows above already name the delivery, version and picture. */
  const stats = () => {
    const video = videoRef.current;
    const engine = engineRef.current?.stats?.();
    const quality = video?.getVideoPlaybackQuality?.();
    let ahead = 0;
    if (video) for (let index = 0; index < video.buffered.length; index++) {
      if (video.buffered.start(index) <= video.currentTime && video.currentTime <= video.buffered.end(index)) ahead = video.buffered.end(index) - video.currentTime;
    }
    const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
    const limit = [hlsDecision?.maxHeight ? `${capHeight(hlsDecision.maxHeight)}p` : null,
      hlsDecision?.maxBitrateKbps ? `${number.format(hlsDecision.maxBitrateKbps)} kbps` : null].filter(Boolean).join(" · ");
    return [
      { label: "Dropped frames", value: quality ? `${number.format(quality.droppedVideoFrames)} of ${number.format(quality.totalVideoFrames)}` : "Not reported" },
      { label: "Buffer ahead", value: `${ahead.toFixed(1)} s` },
      ...(engine?.bandwidthKbps ? [{ label: "Est. bandwidth", value: `${(engine.bandwidthKbps / 1000).toFixed(1)} Mbps` }] : []),
      ...(engine?.level ? [{ label: "HLS manifest", value: [engine.level.height ? `${engine.level.height}p` : null,
        engine.level.bitrateKbps ? `${number.format(engine.level.bitrateKbps)} kbps` : null].filter(Boolean).join(" · ") || "Auto" }] : []),
      ...(limit ? [{ label: "Video limit", value: limit }] : []),
      { label: "Viewport", value: video ? `${video.clientWidth} × ${video.clientHeight} · ${window.devicePixelRatio || 1}×` : "None" },
      ...(engine?.recoveries ? [{ label: "Stream recoveries", value: String(engine.recoveries) }] : []),
      { label: "Browser video", value: <span className="tantalar-file-tags">{codecs.video.map(codec => <CodecTag key={codec} value={codec} />)}</span> },
      { label: "Browser audio", value: codecs.audio.join(", ") },
    ];
  };
  const reason = negotiation?.selectionReason?.startsWith("Selected by") ? "You selected this version."
    : fallbackSoftwareRef.current && decision?.mode === "hls" ? "The browser could not decode the earlier stream, so the server converts it in software."
    : copied ? "The server copies the video into a compatible stream without re-encoding it."
    : decision?.mode === "hls" ? decision.reason
      : "The best compatible version plays directly on your device.";

  const extrasMediaId = negotiation?.fileId ?? fileId;
  const mediaSegments = useMediaSegments(extrasMediaId, Boolean(decision));
  const seekPreviews = useSeekPreviews(extrasMediaId, Boolean(decision));

  if (negotiate.isPending || negotiate.isError) return <section ref={preparingRef} tabIndex={-1} className="tantalar-player tantalar-player--state" aria-busy={negotiate.isPending}>
    <div className="tantalar-player__top"><PlayerBackButton back={back} /></div>
    {negotiate.isError ? <PlayerFailure title="Playback unavailable" message={startFailure(negotiate.error?.message, "Tantalar could not prepare this video. Try again.")} onRetry={() => void negotiate.refetch()} />
      : <PlayerWaiting label="Preparing playback…" slow={slow} diskHint={diskHint} loadHint={serverOverloaded} announce />}
  </section>;

  return (
    <section className="tantalar-player" data-testid="player-page" data-mode={decision?.mode ?? ""}>
      <PlayerSurface videoRef={videoRef} stageRef={stageRef} position={position} duration={duration} streamOffset={(timeline?.streamOffsetMs ?? 0) / 1000}
        onSeek={(seconds, commit) => seekTo(seconds, true, commit)} seekDisabled={false}
        getSeekPosition={() => pendingTargetRef.current ?? titlePosition(videoRef.current ?? { currentTime: 0 }, timelineRef.current)} disabled={switching} error={error} status={error ? "" : switching ? "Changing playback…" : versionNotice ?? ""}
        settings={settings} info={infoRows} reason={reason}
        stats={stats} airplay={airplay}
        failure={failure && !switching ? { title: playedRef.current ? "Playback stopped" : "Playback could not start", ...failure, onRetry: retryPlayback } : undefined}
        waiting={!switching && !waiting ? undefined : {
          label: switching ? "" : WAITING_LABELS[waiting!], slow, starting: waiting !== "buffering",
          // The disk is awake after the server prepared a stream. A direct file is read only when it loads.
          diskHint: diskHint && (switching || waiting === "preparing" || (waiting === "loading" && decision?.mode === "direct")),
          loadHint: serverOverloaded,
          // The server ends a slow stream start itself. A retry before that would only start it again.
          onRetry: switching || waiting === "preparing" ? undefined : retryPlayback,
        }}
        subtitles={{ value: selectedTrackId, options: subtitleOptions, disabled: switching,
          onSelect: value => { if (!switching) chooseSubtitle(value); },
          onOpenFile: typeof File !== "undefined" && "arrayBuffer" in File.prototype ? openSubtitleFile : undefined,
          onToggle: renderableTracks.length ? toggleSubtitles : undefined }}
        autoplay={playlistId || item?.kind === "series" ? { checked: autoplayNext, onChange: onAutoplayChange } : undefined}
        navigation={navigation}
        navigationPending={navigationPending}
        stepFocusRef={stepFocusRef}
        segments={mediaSegments}
        seekPreviews={seekPreviews}
        header={<>
          <PlayerBackButton back={back} />
          <div className="tantalar-player__titles">
            <Title order={1} className="tantalar-player__heading">{item?.title ?? "Now playing"}</Title>
            {hdrPicture || item?.episode || item?.kind === "movie" ? <div className="tantalar-player__summary-row">
              {item?.episode || item?.kind === "movie" ? <Text className="tantalar-player__summary">
                {[item.episode ? `${item.episode.episodeKey} · ${item.episode.title}` : null, movieSummary(item)].filter(Boolean).join(" · ")}
              </Text> : null}
              {hdrPicture ? <span className="tantalar-metadata-tag">HDR</span> : null}
            </div> : null}
          </div>
        </>}>
        <video
          ref={attachVideo}
          data-testid="player-video"
          playsInline
          aria-label="Video player"
          // A restart's own teardown fires emptied before the new source loads; keep its lock.
          // Engine and media errors release the lock for a failed source.
          onEmptied={resetSeekChain}
          onError={event => {
            const video = event.currentTarget;
            const code = video.error?.code;
            const decode = code === MEDIA_ERR_DECODE || code === MEDIA_ERR_SRC_NOT_SUPPORTED;
            const failed = { message: decode ? DECODE_FAILURE : NETWORK_FAILURE };
            const positionMs = currentPositionMs();
            abortRestart();
            if (decode && recoverPlayback(video, failed)) return;
            failPlayback(failed, positionMs);
          }}
          onWaiting={() => setWaiting(current => current ?? "buffering")}
          onPlaying={() => { playedRef.current = true; setWaiting(null); }}
          // A browser that waits for a press of Play stops loading early. The Play button is the next step then.
          onSuspend={event => { if (event.currentTarget.paused && event.currentTarget.readyState >= HTMLMediaElement.HAVE_METADATA) setWaiting(null); }}
          onCanPlay={event => {
            setWaiting(null);
            if (!autoplayPendingRef.current || switchingRef.current) return;
            autoplayPendingRef.current = false;
            const video = event.currentTarget;
            if (!video.paused) return;
            playWhenReady(video);
          }}
          // A viewer who pauses before the first frame keeps the pause.
          onPause={() => { if (!switchingRef.current) autoplayPendingRef.current = false; }}
          onResize={event => updatePictureSize(event.currentTarget)}
          onLoadedMetadata={(e) => {
            const generation = restartGenerationRef.current;
            const video = e.currentTarget;
            applySpeed(video, speed);
            setDuration(titleDuration(video, timeline));
            if (decision?.mode === "direct" && Number.isFinite(video.duration) && progressStateRef.current.lastSent > video.duration * 1000 + 1000)
              reporterRef.current?.protectPosition(progressStateRef.current.lastSent, true, Math.round(video.duration * 1000));
            updatePictureSize(video);
            const pendingResumeMs = pendingResumeMsRef.current;
            if (pendingResumeMs !== null && video.duration > 0) {
              pendingResumeMsRef.current = null;
              const total = titleDuration(video, timeline);
              const maxResume = timeline ? total : Math.max(0, total - RESUME_END_MARGIN_SECONDS);
              const nearEndResume = decision?.mode === "hls" && !resumeWasSwitchRef.current
                && (initialNearEndRef.current || (total > 0 && pendingResumeMs / 1000 > total - RESUME_END_MARGIN_SECONDS && pendingResumeMs / 1000 <= total));
              const target = nearEndResume ? 0 : resumeWasSwitchRef.current || timeline || pendingResumeMs / 1000 > total
                ? pendingResumeMs / 1000 : Math.min(pendingResumeMs / 1000, maxResume);
              const streamTarget = target - (timeline?.streamOffsetMs ?? 0) / 1000;
              const canRestore = !nearEndResume && streamTarget >= 0 && target <= maxResume
                && ((timeline && streamTarget === 0) || (Number.isFinite(video.duration) && streamTarget <= video.duration));
              const started = canRestore && seekTo(target, false);
              if (!started || !video.seeking) {
                seekWasRestoreRef.current = false;
                seekChainStartRef.current = null;
                finishSwitchRestore(video, nearEndResume || (resumeWasSwitchRef.current && !timeline && Number.isFinite(video.duration) && target > maxResume && target <= total));
                if (canRestore && restartRewindRef.current) reporterRef.current?.tick(video, true);
                restartRewindRef.current = false;
                queueMicrotask(() => finishPendingSeek(generation));
              }
              if (canRestore && restorePlayingRef.current) playWhenReady(video);
              else if (!canRestore && resumeWasSwitchRef.current) video.pause();
              restorePlayingRef.current = false;
            }
            if (pendingResumeMs === null) queueMicrotask(() => finishPendingSeek(generation));
            if (pendingTargetRef.current === null) setPosition(titlePosition(video, timeline));
          }}
          onDurationChange={e => setDuration(titleDuration(e.currentTarget, timeline))}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            if (pendingTargetRef.current === null) setPosition(titlePosition(v, timeline));
            if (seekChainStartRef.current === null) reporterRef.current?.observePlayback(v);
            setDuration(titleDuration(v, timeline));
            if (!v.paused && titlePosition(v, timeline) >= 1) onPlaybackProgress?.(Math.round(titlePosition(v, timeline) * 1000), Math.round(titleDuration(v, timeline) * 1000));
          }}
          onSeeked={(e) => {
            const v = e.currentTarget;
            const allowRewind = seekAllowsRewindRef.current || restartRewindRef.current;
            restartRewindRef.current = false;
            const restore = seekWasRestoreRef.current;
            seekAllowsRewindRef.current = false;
            seekWasRestoreRef.current = false;
            seekChainStartRef.current = null;
            reporterRef.current?.tick(v, allowRewind);
            if (restore) {
              finishSwitchRestore(v);
              finishPendingSeek();
            }
          }}
          onEnded={onEnded}
        />

      </PlayerSurface>
    </section>
  );
}

function applySpeed(video: HTMLVideoElement, speed: number): void {
  try {
    video.defaultPlaybackRate = speed;
    video.playbackRate = speed;
  } catch { /* Some engines refuse a rate; playback continues at the current one. */ }
}

interface SubtitleSelectionState {
  controller: AbortController;
  elements: Set<HTMLTrackElement>;
}

const subtitleSelections = new WeakMap<HTMLVideoElement, SubtitleSelectionState>();

function clearSelectedTrack(video: HTMLVideoElement): void {
  const state = subtitleSelections.get(video);
  if (!state) return;
  state.controller.abort();
  for (const element of state.elements) element.remove();
  subtitleSelections.delete(video);
}

function selectTrack(
  video: HTMLVideoElement | null,
  tracks: readonly SubtitleChoice[],
  trackId: string,
  load: (track: SubtitleChoice, signal: AbortSignal) => Promise<string>,
  onError: (message: string | null) => void,
  streamOffsetMs = 0,
): void {
  if (!video) return;
  clearSelectedTrack(video);
  for (let i = 0; i < video.textTracks.length; i++) {
    const tt = video.textTracks[i];
    if (tt) tt.mode = "disabled";
  }
  if (!trackId) {
    onError(null);
    return;
  }
  const track = tracks.find((t) => t.trackId === trackId);
  if (!track || !BROWSER_RENDERABLE_SUBTITLE_FORMATS.has(track.format)) return; // caller keeps non-renderable formats off
  const state: SubtitleSelectionState = {
    controller: new AbortController(),
    elements: new Set(),
  };
  subtitleSelections.set(video, state);
  // Load the SRT or VTT payload, convert to VTT and register it as a text track.
  load(track, state.controller.signal)
    .then((srt) => {
      if (!srt || state.controller.signal.aborted) return;
      const el = document.createElement("track");
      el.kind = "subtitles";
      el.label = subtitleLabel(track);
      el.srclang = track.lang;
      el.src = `data:text/vtt;charset=utf-8,${encodeURIComponent(srtToVtt(srt, streamOffsetMs))}`;
      state.elements.add(el);
      video.appendChild(el);
      const added = video.textTracks[video.textTracks.length - 1];
      if (added) added.mode = "showing";
      onError(null);
    })
    .catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        clearSelectedTrack(video);
        onError(error instanceof Error ? error.message : "subtitle request failed");
      }
    });
}

/** No page shows a failure of these requests, and the player needs the answer only at the end. The waits grow to 30 seconds. */
const NEXT_RETRIES = 10;

/** The previous and next playable entries of the playlist this session started from. */
function usePlaylistAdjacent(playlistId: string | undefined, fileId: string): { previous: LibraryItem | null; next: LibraryItem | null; loading: boolean } {
  const lists = useMediaLists();
  const playlist = playlistId ? lists?.playlists.playlists.find((candidate) => candidate.id === playlistId) : undefined;
  const library = useLookups(useMemo(() => chunks(playlist?.entries ?? [], LOOKUP_ENTRIES).map(playlistBlock), [playlist]), NEXT_RETRIES);
  return useMemo(() => {
    if (!playlistId) return { previous: null, next: null, loading: false };
    // An entry of a block without data can look unavailable, so wait for every block.
    if (!playlist || !library.complete) return { previous: null, next: null, loading: !playlist ? lists?.status === "loading" : true };
    const previousId = previousInPlaylist(playlist, fileId, library);
    const nextId = nextInPlaylist(playlist, fileId, library);
    return {
      previous: previousId ? library.items.find((candidate) => candidate.fileId === previousId) ?? null : null,
      next: nextId ? library.items.find((candidate) => candidate.fileId === nextId) ?? null : null,
      loading: false,
    };
  }, [library, playlist, playlistId, lists?.status, fileId]);
}

const padEpisode = (value: number) => String(value).padStart(2, "0");

function episodeTargetLabel(episode: SeriesEpisode): string {
  const key = episode.episode?.episodeKey
    ?? (episode.seasonNumber !== undefined && episode.episodeNumber !== undefined
      ? `S${padEpisode(episode.seasonNumber)}E${padEpisode(episode.episodeNumber)}`
      : null);
  const name = episode.episode?.title;
  if (key && name) return `${key} · ${name}`;
  return key ?? name ?? episode.title;
}

function playlistItemLabel(item: LibraryItem): string {
  if (item.episode) return `${item.title} · ${item.episode.episodeKey} · ${item.episode.title}`;
  return item.title;
}

/** Previous and next episodes of a show, in season and episode order. Other versions of this episode do not count. */
export function adjacentEpisodes(files: readonly SeriesEpisode[], fileId: string): {
  previous: SeriesEpisode | null;
  next: SeriesEpisode | null;
} {
  const index = files.findIndex((file) => file.fileId === fileId);
  const current = files[index];
  if (!current) return { previous: null, next: null };
  // Specials and files without a number come after the last season. They do not continue the show.
  const part = (file: SeriesEpisode) => file.seasonNumber ? "season" : file.seasonNumber;
  const currentPart = part(current);
  const last = current.episodeNumberEnd ?? current.episodeNumber;
  const sameOrEarlier = (file: SeriesEpisode) => file.seasonNumber === current.seasonNumber
    && last !== undefined && file.episodeNumber !== undefined && (file.episodeNumberEnd ?? file.episodeNumber) <= last;
  const next = files.slice(index + 1).find((file) => part(file) === currentPart && !sameOrEarlier(file)) ?? null;

  const sameOrLater = (file: SeriesEpisode) => file.seasonNumber === current.seasonNumber
    && current.episodeNumber !== undefined && file.episodeNumber !== undefined && file.episodeNumber >= current.episodeNumber;
  let previous: SeriesEpisode | null = null;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = files[i]!;
    if (part(candidate) !== currentPart || sameOrLater(candidate)) continue;
    previous = candidate;
    // Pick the first listed version of that episode, matching forward navigation.
    if (candidate.episodeNumber !== undefined) {
      for (let j = i - 1; j >= 0; j--) {
        const earlier = files[j]!;
        if (earlier.seasonNumber !== candidate.seasonNumber || earlier.episodeNumber !== candidate.episodeNumber) break;
        if (earlier.episodeNumberEnd === candidate.episodeNumberEnd) previous = earlier;
      }
    }
    break;
  }
  return { previous, next };
}

/** The previous and next episodes of the show, in season and episode order. Other versions of this episode do not count. */
function useSeriesAdjacent(item: LibraryItem | undefined, fileId: string): { previous: SeriesEpisode | null; next: SeriesEpisode | null; loading: boolean } {
  const q = useQuery({
    queryKey: ["library", "series-episodes", fileId],
    queryFn: ({ signal }) => api.seriesEpisodes(fileId, signal),
    enabled: item?.kind === "series",
    retry: NEXT_RETRIES,
  });
  const adjacent = useMemo(() => adjacentEpisodes(q.data?.items ?? [], fileId), [q.data, fileId]);
  return { ...adjacent, loading: item?.kind === "series" && q.isPending };
}
