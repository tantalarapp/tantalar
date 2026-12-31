/**
 * Seek-bar preview thumbnails (sprite sheets + WebVTT cues).
 *
 * Previews are generated strictly on demand (when playback starts or on an
 * explicit admin/post-import request) so idle media disks can stay asleep.
 */

export const SEEK_PREVIEW_STATUSES = ["ready", "generating", "unavailable"] as const;
export type SeekPreviewStatus = (typeof SEEK_PREVIEW_STATUSES)[number];

/** Media file identity used to invalidate cached sprites when a file is replaced. */
export interface SeekPreviewFileFingerprint {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

/** One time range mapped to a rectangle inside a JPEG sprite sheet. */
export interface SeekPreviewCue {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly spriteIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Persisted manifest written beside the generated JPEG sprites and WebVTT file. */
export interface SeekPreviewManifest {
  readonly version: 1;
  readonly mediaItemId: string;
  readonly status: SeekPreviewStatus;
  readonly durationSeconds: number;
  readonly intervalSeconds: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly spriteCount: number;
  readonly cues: readonly SeekPreviewCue[];
  readonly fileFingerprint: SeekPreviewFileFingerprint;
  readonly generatedAt: string;
}

/** Bounded layout, concurrency, and disk-cache settings for seek previews. */
export interface SeekPreviewConfig {
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly maxCacheBytes: number;
  readonly maxConcurrency: number;
  readonly jpegQuality: number;
}

export const DEFAULT_SEEK_PREVIEW_CONFIG: SeekPreviewConfig = Object.freeze({
  tileWidth: 160,
  tileHeight: 90,
  columns: 5,
  rows: 5,
  maxCacheBytes: 512 * 1024 * 1024,
  maxConcurrency: 1,
  jpegQuality: 5,
});
