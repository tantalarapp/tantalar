/**
 * Progress reporting: throttled monotonic updates with an explicit
 * allowRewind escape on user seeks, matching the serving plugin's race guard contract.
 */
import { api } from "../api";
import { titleDuration, titlePosition, type PlaybackTimeline } from "./timeline";

export interface ProgressState {
  lastSent: number;
  rewindFloorMs: number | null;
  recoveryWritePending?: boolean;
  recoveryWriteInFlight?: boolean;
  protectionRevision?: number;
}

/** A finished title starts again: its first saved position replaces the saved end of the title. */
export const newViewing = (): ProgressState => ({ lastSent: 0, rewindFloorMs: null, recoveryWritePending: true });

export class ProgressReporter {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly fileId: string,
    private readonly intervalMs = 10_000,
    private readonly timeline?: PlaybackTimeline,
    private readonly state: ProgressState = { lastSent: 0, rewindFloorMs: null },
  ) {}

  start(video: HTMLVideoElement): void {
    this.stop();
    this.timer = setInterval(() => this.tick(video, false), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Protect stored progress while a replacement stream starts at zero. */
  protectPosition(positionMs: number, blockRewinds = false, durationMs = this.timeline?.durationMs): void {
    if (!blockRewinds && !(durationMs && positionMs > durationMs)) {
      this.state.lastSent = Math.max(this.state.lastSent, positionMs);
      return;
    }
    const floor = durationMs && durationMs > 0 ? Math.min(positionMs, Math.max(0, durationMs - 5000)) : positionMs;
    this.state.recoveryWritePending ||= this.state.lastSent > floor || positionMs > floor;
    this.state.lastSent = floor;
    this.state.rewindFloorMs = floor;
    this.state.protectionRevision = (this.state.protectionRevision ?? 0) + 1;
  }

  releaseProtection(): void {
    this.state.rewindFloorMs = null;
  }

  /** Only observed playback beyond a failed restore releases its rewind lock. */
  observePlayback(video: HTMLVideoElement): void {
    if (this.state.rewindFloorMs !== null && !video.paused && !video.seeking
      && titlePosition(video, this.timeline) * 1000 >= this.state.rewindFloorMs) this.state.rewindFloorMs = null;
  }

  /** Immediate update; only an explicit backward user seek allows rewinding. */
  tick(video: HTMLVideoElement, allowRewind: boolean): void {
    const positionMs = Math.round(titlePosition(video, this.timeline) * 1000);
    const durationMs = this.timeline || Number.isFinite(video.duration) ? Math.round(titleDuration(video, this.timeline) * 1000) : undefined;
    if (this.state.rewindFloorMs !== null && positionMs < this.state.rewindFloorMs) return;
    if (this.state.recoveryWriteInFlight) {
      if (!allowRewind) return;
      // The older request can arrive last. Authorize another current-position write after it settles.
      this.state.recoveryWritePending = true;
      this.state.protectionRevision = (this.state.protectionRevision ?? 0) + 1;
    }
    const recovery = !this.state.recoveryWriteInFlight && this.state.recoveryWritePending && this.state.rewindFloorMs === null;
    // A start that nobody watches keeps the earlier state of the title.
    if (recovery && !allowRewind && positionMs <= 1000) return;
    const revision = this.state.protectionRevision;
    // Non-user updates never move stored progress backwards. A genuine user
    // seek back is sent with allowRewind so it is accepted.
    if (!allowRewind && !recovery && positionMs < this.state.lastSent) return;
    this.state.lastSent = allowRewind || recovery ? positionMs : Math.max(this.state.lastSent, positionMs);
    if (recovery) this.state.recoveryWriteInFlight = true;
    void api.setResume(this.fileId, positionMs, durationMs, allowRewind || recovery || undefined).then(result => {
      if (recovery && result.accepted && this.state.protectionRevision === revision) this.state.recoveryWritePending = false;
    }).catch(() => {
      /* transient failures are retried on the next tick */
    }).finally(() => {
      if (recovery) this.state.recoveryWriteInFlight = false;
    });
  }
}
