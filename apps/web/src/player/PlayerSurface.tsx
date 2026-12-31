import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { IconPlayFill, IconPauseFill, IconSpeakerSlash, IconSpeakerWave2, IconArrowUpLeftAndArrowDownRight, IconArrowDownRightAndArrowUpLeft, Icon10ArrowTriangleheadCounterclockwise, Icon10ArrowTriangleheadClockwise, IconAirplayvideo, IconBackwardEndFill, IconForwardEndFill } from "symbols-react";
import { PlayerInfo, PlayerSettingsMenu, SubtitleMenu, type PlayerSetting, type SubtitleMenuProps } from "./PlayerPanels";
import { PlayerFailure, PlayerWaiting, type PlaybackFailure } from "./PlayerStatus";
import {
  clampPreviewLeft,
  findActiveSegment,
  findSeekPreviewCue,
  seekPreviewSpriteUrl,
  segmentKey,
  skipSegmentLabel,
  type MediaSegment,
  type SeekPreviewState,
} from "./player-extras-api";
import "./player.css";

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const rest = (whole % 60).toString().padStart(2, "0");
  return hours > 0 ? `${hours}:${minutes.toString().padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

interface CuePosition {
  line: VTTCue["line"];
  snapToLines: boolean;
  lineAlign?: VTTCue["lineAlign"];
}

/** The Safari AirPlay members of a video element. */
type AirPlayVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
};

/**
 * AirPlay state of a video element in Safari. `enabled` means that the
 * element has a source that a receiver can play. Other browsers have no
 * picker, so the state stays empty.
 */
function useAirPlay(videoRef: RefObject<HTMLVideoElement | null>, enabled: boolean) {
  const [available, setAvailable] = useState(false);
  const [active, setActive] = useState(false);
  useEffect(() => {
    const video = videoRef.current as AirPlayVideo | null;
    if (!enabled || typeof video?.webkitShowPlaybackTargetPicker !== "function") return;
    // WebKit reports the current availability when the listener is added.
    const availability = (event: Event) => setAvailable((event as Event & { availability?: string }).availability === "available");
    const wireless = () => setActive(video.webkitCurrentPlaybackTargetIsWireless === true);
    video.addEventListener("webkitplaybacktargetavailabilitychanged", availability);
    video.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", wireless);
    wireless();
    return () => {
      video.removeEventListener("webkitplaybacktargetavailabilitychanged", availability);
      video.removeEventListener("webkitcurrentplaybacktargetiswirelesschanged", wireless);
      setAvailable(false);
      setActive(false);
    };
  }, [videoRef, enabled]);
  return { shown: enabled && (available || active), active };
}

/** The keys that move a focused slider. All other shortcuts of the player keep working there. */
const SLIDER_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

const NO_SUBTITLES: SubtitleMenuProps = { value: "", options: [], disabled: true, onSelect: () => undefined };
const EMPTY_SEGMENTS: readonly MediaSegment[] = [];

export interface PlayerNavigationTarget {
  /** Accessible label for the control, for example "Previous episode". */
  label: string;
  /** Tooltip naming the target title or episode when available. */
  title?: string;
  /** Present when an adjacent playable title exists; absent disables the button. */
  onSelect?: () => void;
}

export interface PlayerNavigation {
  previous: PlayerNavigationTarget;
  next: PlayerNavigationTarget;
}

export type PlayerStepFocus = "previous" | "next" | "surface";

export function PlayerSurface({ videoRef, stageRef, position, duration, streamOffset = 0, onSeek, seekDisabled, getSeekPosition, settings, info, reason, stats, subtitles = NO_SUBTITLES, autoplay, navigation, navigationPending = false, stepFocusRef, segments = EMPTY_SEGMENTS, seekPreviews = null, header, children, status, disabled, error, airplay = false, waiting, failure }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  /** The element for fullscreen. It stays on the page when the next title replaces this surface. */
  stageRef?: RefObject<HTMLElement | null>;
  position: number;
  duration: number;
  streamOffset?: number;
  onSeek: (seconds: number, commit?: boolean) => void;
  getSeekPosition?: () => number;
  seekDisabled?: boolean;
  settings: readonly PlayerSetting[];
  info: readonly { label: string; value: string }[];
  reason: string;
  /** Live figures for the info panel. */
  stats?: () => readonly { label: string; value: string }[];
  /** The captions menu. onToggle serves the C shortcut. */
  subtitles?: SubtitleMenuProps & { onToggle?: () => void };
  autoplay?: { checked: boolean; onChange: (value: boolean) => void };
  /** Previous and next title buttons for series episodes and playlists. */
  navigation?: PlayerNavigation;
  /** True while adjacent episode/playlist targets are still loading. */
  navigationPending?: boolean;
  /** Focus target to restore after stepping to an adjacent episode or playlist item. */
  stepFocusRef?: RefObject<PlayerStepFocus | null>;
  /** Intro, recap, and credits segments for the active title. */
  segments?: readonly MediaSegment[];
  /** Ready seek-bar trickplay sprite manifest for hover/scrub thumbnails. */
  seekPreviews?: SeekPreviewState | null;
  /** Back action and title. They sit over the top of the picture and hide with the controls. */
  header?: ReactNode;
  children: ReactNode;
  status: string;
  disabled: boolean;
  error: string | null;
  /** The element has a source that an AirPlay receiver can play. */
  airplay?: boolean;
  /** Playback waits for data. `starting` means that no picture is on screen yet. */
  waiting?: { label: string; slow: boolean; diskHint: boolean; loadHint?: boolean; starting: boolean; onRetry?: () => void };
  failure?: PlaybackFailure & { title: string; onRetry: () => void };
}) {
  const dragSeekRef = useRef<number | null>(null);
  const seekChangedRef = useRef(false);
  const [draftSeek, setDraftSeek] = useState<number | null>(null);
  const commitSeek = () => {
    const target = dragSeekRef.current;
    dragSeekRef.current = null;
    setDraftSeek(null);
    const changed = seekChangedRef.current;
    seekChangedRef.current = false;
    if (changed && target !== null) onSeek(target, true);
  };
  const controlsRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const prevBtnRef = useRef<HTMLButtonElement>(null);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  const playBtnRef = useRef<HTMLButtonElement>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [visible, setVisible] = useState(true);
  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [panel, setPanel] = useState<"settings" | "subtitles" | "info" | "help" | null>(null);
  const [dismissedSegments, setDismissedSegments] = useState<ReadonlySet<string>>(() => new Set());
  const [hoverSeek, setHoverSeek] = useState<{ readonly time: number; readonly fraction: number; readonly width: number } | null>(null);
  const airPlay = useAirPlay(videoRef, airplay);

  const segmentsSignature = segments.map(segmentKey).join("|");
  useEffect(() => {
    setDismissedSegments((prev) => (prev.size === 0 ? prev : new Set()));
  }, [segmentsSignature]);

  const showControls = useCallback(() => {
    setVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setVisible(false), 3000);
  }, []);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const controls = controlsRef.current;
    const row = controls?.querySelector<HTMLElement>(".tantalar-player__transport");
    if (!frame || !controls || !row) return;
    const measure = () => {
      const style = getComputedStyle(controls);
      const padding = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
      // Keep the menu inside the picture when the toolbar floats above its lower edge.
      const inset = Number.parseFloat(style.bottom) || 0;
      frame.style.setProperty("--player-panel-height", `${Math.max(0, frame.clientHeight - row.offsetHeight - padding - inset)}px`);
      frame.style.setProperty("--player-controls-height", `${controls.offsetHeight + inset}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(frame); observer.observe(controls); observer.observe(row);
    measure();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const playback = () => { setPaused(video.paused); showControls(); };
    const sound = () => { setMuted(video.muted); setVolume(video.volume); };
    const screen = () => setFullscreen(document.fullscreenElement != null && document.fullscreenElement === (stageRef ?? frameRef).current);
    video.addEventListener("emptied", playback);
    video.addEventListener("loadstart", playback);
    video.addEventListener("loadedmetadata", playback);
    video.addEventListener("play", playback);
    video.addEventListener("pause", playback);
    video.addEventListener("ended", playback);
    playback();
    sound();
    screen();
    video.addEventListener("volumechange", sound);
    document.addEventListener("fullscreenchange", screen);
    return () => {
      video.removeEventListener("emptied", playback);
      video.removeEventListener("loadstart", playback);
      video.removeEventListener("loadedmetadata", playback);
      video.removeEventListener("play", playback);
      video.removeEventListener("pause", playback);
      video.removeEventListener("ended", playback);
      video.removeEventListener("volumechange", sound);
      document.removeEventListener("fullscreenchange", screen);
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
  }, [videoRef, stageRef, showControls]);

  useEffect(() => {
    const video = videoRef.current;
    const controls = controlsRef.current;
    if (!video || !controls) return;
    const originals = new Map<VTTCue, CuePosition>();
    const events = new AbortController();
    const tracks = new Set<TextTrack>();
    const apply = (cue: VTTCue, target: CuePosition) => {
      if (cue.snapToLines !== target.snapToLines) cue.snapToLines = target.snapToLines;
      if (target.lineAlign !== undefined && cue.lineAlign !== target.lineAlign) cue.lineAlign = target.lineAlign;
      if (cue.line !== target.line) cue.line = target.line;
    };
    const adjustCues = () => {
      const focused = document.activeElement;
      let keyboardFocus = false;
      if (focused && controls.contains(focused)) {
        try { keyboardFocus = focused.matches(":focus-visible"); }
        catch { keyboardFocus = true; }
      }
      const shown = visible || paused || disabled || keyboardFocus || panel !== null;
      const height = video.clientHeight;
      const style = getComputedStyle(controls);
      const margin = Number.parseFloat(style.paddingTop) || 0;
      const inset = Number.parseFloat(style.bottom) || 0;
      const bottom = height - controls.offsetHeight - inset - margin;
      const feedback = frameRef.current?.querySelector<HTMLElement>(".tantalar-player__feedback");
      const top = feedback?.childElementCount ? feedback.offsetTop + feedback.offsetHeight + margin : margin;
      // Chromium uses the video element box for cue line percentages, including letterbox bars.
      const fontSize = Math.min(video.clientWidth, height) * 0.05;
      for (const track of Array.from(video.textTracks)) {
        if (!tracks.has(track)) {
          tracks.add(track);
          track.addEventListener("cuechange", adjustCues, { signal: events.signal });
        }
        // Only showing cues need room. A cue that becomes active fires cuechange and is placed then.
        const cues = "activeCues" in track ? track.activeCues : (track as { cues?: TextTrackCueList | null }).cues;
        for (const cue of Array.from(cues ?? [])) {
          if (!("line" in cue) || !("snapToLines" in cue)) continue;
          const textCue = cue as VTTCue;
          if (!originals.has(textCue)) originals.set(textCue, { line: textCue.line, snapToLines: textCue.snapToLines, lineAlign: textCue.lineAlign });
          const original = originals.get(textCue)!;
          const authorTop = typeof original.line === "number"
            && (original.snapToLines ? original.line >= 0 : original.line <= 50);
          const width = video.clientWidth * (textCue.size ?? 100) / 100;
          const columns = Math.max(1, Math.floor(width / Math.max(1, fontSize * 0.6)));
          const text = textCue.text?.replace(/<[^>]*>/g, "") ?? "";
          const rows = text.split(/\r?\n/).reduce((sum, row) => sum + Math.max(1, Math.ceil(row.length / columns)), 0);
          const cueHeight = (rows + 1) * fontSize * 1.2;
          const room = height > 0 && bottom - cueHeight >= top;
          if (!shown || authorTop || !room) { apply(textCue, original); continue; }
          // Without lineAlign, reserve the full cue height. Chrome 156 anchors the top directly;
          // older Chromium also shifts it upward by line% of its own height.
          const anchor = original.lineAlign === undefined ? bottom - cueHeight : bottom;
          apply(textCue, { line: anchor / height * 100, snapToLines: false,
            lineAlign: original.lineAlign === undefined ? undefined : "end" });
        }
      }
    };
    const observer = new ResizeObserver(adjustCues);
    observer.observe(controls);
    video.textTracks.addEventListener?.("addtrack", adjustCues, { signal: events.signal });
    video.addEventListener("timeupdate", adjustCues, { signal: events.signal });
    video.addEventListener("load", adjustCues, { capture: true, signal: events.signal });
    adjustCues();
    return () => {
      observer.disconnect();
      events.abort();
      for (const [cue, original] of originals) apply(cue, original);
    };
  }, [visible, paused, disabled, panel, videoRef]);

  // The failed source cannot play. Play opens a new one.
  const retryRef = useRef(failure?.onRetry);
  useLayoutEffect(() => { retryRef.current = failure?.onRetry; });
  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video || disabled) return;
    if (retryRef.current) retryRef.current();
    else if (video.paused) void video.play().catch(() => { setPaused(video.paused); showControls(); });
    else video.pause();
    showControls();
  }, [videoRef, showControls, disabled]);
  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (video) video.muted = !video.muted;
    showControls();
  }, [videoRef, showControls]);
  const toggleFullscreen = useCallback(() => {
    const stage = (stageRef ?? frameRef).current;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else if (stage?.requestFullscreen) void stage.requestFullscreen().catch(() => undefined);
    else (videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null)?.webkitEnterFullscreen?.();
    showControls();
  }, [showControls, stageRef, videoRef]);

  const skip = useCallback((seconds: number) => {
    const video = videoRef.current;
    if (!video || (seekDisabled ?? disabled) || duration <= 0) return;
    onSeek((getSeekPosition?.() ?? video.currentTime + streamOffset) + seconds, true);
  }, [videoRef, seekDisabled, disabled, duration, onSeek, getSeekPosition, streamOffset]);

  const activeSegment = !disabled && !failure && !waiting?.starting && panel === null
    ? findActiveSegment(segments, draftSeek ?? position, dismissedSegments)
    : null;

  const skipActiveSegment = useCallback(() => {
    if (!activeSegment || (seekDisabled ?? disabled)) return;
    const key = segmentKey(activeSegment);
    setDismissedSegments((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    const target = duration > 0 ? Math.min(activeSegment.endSec, duration) : activeSegment.endSec;
    onSeek(target, true);
    showControls();
  }, [activeSegment, seekDisabled, disabled, duration, onSeek, showControls]);

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (event.altKey || event.ctrlKey || event.metaKey || target?.isContentEditable) return;
    if (event.key === "?" && !target?.closest('input:not([type="range"]), select, textarea')) {
      event.preventDefault(); setPanel("help"); showControls(); return;
    }
    if (panel || target?.closest('input:not([type="range"]), select, textarea')) return;
    if (SLIDER_KEYS.has(event.key) && target?.closest('input[type="range"], [role=slider]')) return;
    // A focused button owns Space and Enter. Do not also toggle playback.
    if (event.key === " " && target?.closest("button, summary, a")) return;
    const video = videoRef.current;
    if (!video) return;
    switch (event.key.toLowerCase()) {
      case " ": case "k": event.preventDefault(); togglePlay(); break;
      case "arrowleft": case "j": event.preventDefault(); skip(-10); break;
      case "arrowright": case "l": event.preventDefault(); skip(10); break;
      case "m": event.preventDefault(); toggleMute(); break;
      case "f": event.preventDefault(); toggleFullscreen(); break;
      case "c": if (!subtitles.onToggle || subtitles.disabled) return; event.preventDefault(); subtitles.onToggle(); break;
      case "s": if (event.shiftKey || event.repeat || !activeSegment) return; event.preventDefault(); skipActiveSegment(); return;
      case "p": if (!event.shiftKey || event.repeat || disabled || !navigation?.previous.onSelect) return; event.preventDefault(); navigation.previous.onSelect(); break;
      case "n": if (!event.shiftKey || event.repeat || disabled || !navigation?.next.onSelect) return; event.preventDefault(); navigation.next.onSelect(); break;
      default: return;
    }
    showControls();
  });
  useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const desired = stepFocusRef?.current;
    if (!desired) return;
    const container = (stageRef ?? frameRef).current;
    const active = document.activeElement;
    // Do not steal focus if the viewer already moved focus outside the player.
    if (active && active !== document.body && active !== document.documentElement && container && !container.contains(active)) {
      stepFocusRef.current = null;
      return;
    }
    const focusIfEnabled = (button: HTMLButtonElement | null) => {
      if (!button || button.disabled) return false;
      button.focus({ preventScroll: true });
      return true;
    };
    if (navigationPending && (desired === "previous" || desired === "next")) {
      // Keep focus inside the player immediately while adjacent episodes finish loading.
      if (!focusIfEnabled(playBtnRef.current)) frameRef.current?.focus({ preventScroll: true });
      return;
    }
    if (desired === "next") {
      if (!focusIfEnabled(nextBtnRef.current) && !focusIfEnabled(prevBtnRef.current) && !focusIfEnabled(playBtnRef.current)) {
        frameRef.current?.focus({ preventScroll: true });
      }
    } else if (desired === "previous") {
      if (!focusIfEnabled(prevBtnRef.current) && !focusIfEnabled(nextBtnRef.current) && !focusIfEnabled(playBtnRef.current)) {
        frameRef.current?.focus({ preventScroll: true });
      }
    } else if (!focusIfEnabled(playBtnRef.current)) {
      frameRef.current?.focus({ preventScroll: true });
    }
    stepFocusRef.current = null;
  }, [stepFocusRef, stageRef, navigationPending, navigation?.previous.onSelect, navigation?.next.onSelect, disabled]);

  const hidden = !visible && !paused && !disabled && panel === null && !failure && !waiting?.starting;
  const skipDisabled = (seekDisabled ?? disabled) || duration <= 0;
  const activeSeekPreview = (() => {
    if (skipDisabled || !seekPreviews || seekPreviews.manifest.status !== "ready" || seekPreviews.manifest.cues.length === 0) return null;
    const containerWidth = timelineRef.current?.clientWidth || hoverSeek?.width || 0;
    const point = draftSeek !== null
      ? { time: draftSeek, fraction: duration > 0 ? Math.min(1, Math.max(0, draftSeek / duration)) : 0 }
      : hoverSeek;
    if (!point) return null;
    const cue = findSeekPreviewCue(seekPreviews.manifest.cues, point.time);
    if (!cue) return null;
    const { manifest, mediaId } = seekPreviews;
    const displayWidth = containerWidth > 0 && containerWidth < 460 ? 128 : 160;
    const scale = manifest.tileWidth > 0 ? displayWidth / manifest.tileWidth : 1;
    const displayHeight = Math.max(1, Math.round(manifest.tileHeight * scale));
    const bubbleWidth = displayWidth + 10;
    const left = clampPreviewLeft(point.fraction, containerWidth || bubbleWidth, bubbleWidth, 4);
    return {
      time: point.time,
      left,
      displayWidth,
      displayHeight,
      bgX: Math.round(cue.x * scale),
      bgY: Math.round(cue.y * scale),
      sheetWidth: Math.round(manifest.columns * manifest.tileWidth * scale),
      sheetHeight: Math.round(manifest.rows * manifest.tileHeight * scale),
      spriteUrl: seekPreviewSpriteUrl(mediaId, cue.spriteIndex),
    };
  })();
  const updateHoverSeek = (clientX: number) => {
    if (skipDisabled) return;
    const rect = timelineRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    setHoverSeek({ time: fraction * duration, fraction, width: rect.width });
  };
  return <div className="tantalar-player__surface" ref={frameRef} tabIndex={-1} data-idle={hidden}
    onPointerMove={showControls} onPointerDown={showControls} onFocusCapture={showControls}
    onClick={event => {
      // A mouse click on the picture plays or pauses. A tap only shows the controls.
      if (event.target === videoRef.current && (event.nativeEvent as PointerEvent).pointerType !== "touch") togglePlay();
    }}>
    {children}
    {header || airPlay.shown ? <div className="tantalar-player__top" data-hidden={hidden}>
      {header}
      {airPlay.shown ? <button type="button" className="tantalar-player__button tantalar-player__airplay" data-active={airPlay.active}
        aria-label={airPlay.active ? "AirPlay: playing on another device" : "AirPlay"}
        // Safari opens the picker only inside the user's click, so call it synchronously.
        onClick={() => { (videoRef.current as AirPlayVideo | null)?.webkitShowPlaybackTargetPicker?.(); showControls(); }}>
        <IconAirplayvideo aria-hidden="true" />
      </button> : null}
    </div> : null}
    {activeSegment ? (
      <div className="tantalar-player__skip-wrap" data-controls-hidden={hidden || undefined}>
        <button
          type="button"
          className="tantalar-player__skip-segment"
          data-testid="skip-segment-button"
          data-kind={activeSegment.kind}
          onClick={skipActiveSegment}
        >
          <IconForwardEndFill aria-hidden="true" />
          <span>{skipSegmentLabel(activeSegment.kind)}</span>
          <kbd className="tantalar-player__skip-key" aria-hidden="true">S</kbd>
        </button>
      </div>
    ) : null}
    <div className="tantalar-player__controls" ref={controlsRef} role="group" aria-label="Playback controls"
      data-hidden={hidden}>
      <div
        className="tantalar-player__timeline"
        ref={timelineRef}
        onPointerMove={(event) => updateHoverSeek(event.clientX)}
        onPointerLeave={() => { if (dragSeekRef.current === null) setHoverSeek(null); }}
      >
        {activeSeekPreview ? (
          <div
            className="tantalar-player__seek-preview"
            data-testid="seek-preview-bubble"
            aria-hidden="true"
            style={{ left: `${activeSeekPreview.left}px` }}
          >
            <div
              className="tantalar-player__seek-preview-frame"
              data-testid="seek-preview-frame"
              style={{
                width: `${activeSeekPreview.displayWidth}px`,
                height: `${activeSeekPreview.displayHeight}px`,
                backgroundImage: `url("${activeSeekPreview.spriteUrl}")`,
                backgroundPosition: `-${activeSeekPreview.bgX}px -${activeSeekPreview.bgY}px`,
                backgroundSize: `${activeSeekPreview.sheetWidth}px ${activeSeekPreview.sheetHeight}px`,
              }}
            />
            <span className="tantalar-player__seek-preview-time">{formatTime(activeSeekPreview.time)}</span>
          </div>
        ) : null}
        <input type="range" min={0} max={duration || 0} step={0.1} value={Math.min(draftSeek ?? position, duration)}
          style={{ "--seek": `${duration > 0 ? Math.min(100, Math.max(0, ((draftSeek ?? position) / duration) * 100)) : 0}%` } as CSSProperties}
          aria-label="Seek" aria-valuenow={Math.min(draftSeek ?? position, duration)} aria-valuetext={`${formatTime(draftSeek ?? position)} of ${formatTime(duration)}`}
          disabled={(seekDisabled ?? disabled) || duration <= 0}
          onPointerDown={event => {
            seekChangedRef.current = false;
            dragSeekRef.current = Number(event.currentTarget.value);
            updateHoverSeek(event.clientX);
            event.currentTarget.setPointerCapture?.(event.pointerId);
          }}
          onPointerUp={() => { commitSeek(); setHoverSeek(null); }}
          onPointerCancel={() => { commitSeek(); setHoverSeek(null); }}
          onLostPointerCapture={() => { commitSeek(); setHoverSeek(null); }}
          onKeyDown={event => {
            if (SLIDER_KEYS.has(event.key))
              if (dragSeekRef.current === null) {
                seekChangedRef.current = false;
                dragSeekRef.current = Number(event.currentTarget.value);
              }
          }}
          onKeyUp={commitSeek} onBlur={commitSeek}
          onChange={event => {
            const target = Number(event.currentTarget.value);
            if (dragSeekRef.current !== null) {
              seekChangedRef.current = true;
              dragSeekRef.current = target;
              setDraftSeek(target);
              onSeek(target, false);
            } else onSeek(target, true);
          }} />
      </div>
      <div className="tantalar-player__transport" data-navigation={navigation ? "true" : undefined}>
        <div className="tantalar-player__cluster tantalar-player__cluster--start">
          <button type="button" className="tantalar-player__button" aria-label={muted ? "Unmute" : "Mute"} onClick={toggleMute}>
            {muted ? <IconSpeakerSlash aria-hidden="true" /> : <IconSpeakerWave2 aria-hidden="true" />}
          </button>
          <input className="tantalar-player__volume" type="range" aria-label="Volume" min={0} max={1} step={0.05}
            style={{ "--seek": `${(muted ? 0 : volume) * 100}%` } as CSSProperties}
            value={muted ? 0 : volume} onChange={event => {
              const video = videoRef.current;
              if (video) { video.volume = Number(event.currentTarget.value); video.muted = video.volume === 0; }
            }} />
          <span role="timer" className="tantalar-player__timer">{formatTime(position)} / {formatTime(duration)}</span>
        </div>
        <div className="tantalar-player__cluster tantalar-player__cluster--center">
          {navigation ? <button ref={prevBtnRef} type="button" className="tantalar-player__button tantalar-player__step"
            aria-label={navigation.previous.label} title={navigation.previous.title}
            disabled={disabled || !navigation.previous.onSelect}
            onClick={() => { navigation.previous.onSelect?.(); showControls(); }}>
            <IconBackwardEndFill aria-hidden="true" />
          </button> : null}
          <button type="button" className="tantalar-player__button tantalar-player__skip" aria-label="Back 10 seconds" disabled={skipDisabled} onClick={() => { skip(-10); showControls(); }}>
            <Icon10ArrowTriangleheadCounterclockwise aria-hidden="true" />
          </button>
          <button ref={playBtnRef} type="button" className="tantalar-player__button tantalar-player__button--primary" aria-label={paused ? "Play" : "Pause"} disabled={disabled} onClick={togglePlay}>
            {paused ? <IconPlayFill aria-hidden="true" /> : <IconPauseFill aria-hidden="true" />}
          </button>
          <button type="button" className="tantalar-player__button tantalar-player__skip" aria-label="Forward 10 seconds" disabled={skipDisabled} onClick={() => { skip(10); showControls(); }}>
            <Icon10ArrowTriangleheadClockwise aria-hidden="true" />
          </button>
          {navigation ? <button ref={nextBtnRef} type="button" className="tantalar-player__button tantalar-player__step"
            aria-label={navigation.next.label} title={navigation.next.title}
            disabled={disabled || !navigation.next.onSelect}
            onClick={() => { navigation.next.onSelect?.(); showControls(); }}>
            <IconForwardEndFill aria-hidden="true" />
          </button> : null}
        </div>
        <div className="tantalar-player__cluster tantalar-player__cluster--end">
          <SubtitleMenu {...subtitles} disabled={disabled || subtitles.disabled} opened={panel === "subtitles"}
            onChange={opened => { setPanel(opened ? "subtitles" : null); showControls(); }} />
          <PlayerSettingsMenu settings={settings} autoplay={autoplay} opened={panel === "settings"}
            onChange={opened => { setPanel(opened ? "settings" : null); showControls(); }} />
          <PlayerInfo panel={panel === "info" || panel === "help" ? panel : null} rows={info} reason={reason} stats={stats}
            onChange={next => { setPanel(next); showControls(); }} />
          <button type="button" className="tantalar-player__button" aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"} onClick={toggleFullscreen}>
            {fullscreen ? <IconArrowDownRightAndArrowUpLeft aria-hidden="true" /> : <IconArrowUpLeftAndArrowDownRight aria-hidden="true" />}
          </button>
        </div>
      </div>
    </div>
    <div className="tantalar-player__live" role="status" aria-live="polite">
      {status || (failure ? "" : [waiting?.label, waiting?.loadHint ? "The server is under heavy load, which can pause or slow playback." : ""].filter(Boolean).join(" ")) || (airPlay.active ? "Playing on AirPlay." : "")}
    </div>
    {failure ? <PlayerFailure {...failure} /> : waiting ? <PlayerWaiting {...waiting} /> : null}
    <div className="tantalar-player__feedback">
      {status ? <div className="tantalar-player__status" aria-hidden="true">{status}</div> : null}
      {error ? <div role="alert" className="tantalar-player__error">{error}</div> : null}
    </div>
  </div>;
}
