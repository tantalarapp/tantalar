import type { PlaybackDecision } from "@tantalar/contracts";

export interface PlaybackTimeline {
  readonly streamOffsetMs: number;
  readonly durationMs: number;
}

/** Older servers and unknown-duration sources retain the restore fallback. */
export function playbackTimeline(decision?: PlaybackDecision): PlaybackTimeline | undefined {
  return decision?.mode === "hls" && decision.streamOffsetMs !== undefined && (decision.durationMs ?? 0) > 0
    ? { streamOffsetMs: decision.streamOffsetMs, durationMs: decision.durationMs! } : undefined;
}

export function titlePosition(video: Pick<HTMLVideoElement, "currentTime">, timeline?: PlaybackTimeline): number {
  const position = video.currentTime + (timeline?.streamOffsetMs ?? 0) / 1000;
  return timeline ? Math.max(0, Math.min(timeline.durationMs / 1000, position)) : position;
}

export function titleDuration(video: Pick<HTMLVideoElement, "duration">, timeline?: PlaybackTimeline): number {
  return timeline ? timeline.durationMs / 1000 : Number.isFinite(video.duration) ? video.duration : 0;
}

/** Only bytes in a currently seekable range can satisfy an in-stream seek. */
export function canSeekInStream(video: HTMLVideoElement, seconds: number, timeline: PlaybackTimeline, streamStart = 0): boolean {
  const streamTime = seconds - timeline.streamOffsetMs / 1000;
  if (streamTime < streamStart) return false;
  for (let index = 0; index < video.seekable.length; index++) {
    if (streamTime >= video.seekable.start(index) && streamTime <= video.seekable.end(index)) return true;
  }
  return false;
}
