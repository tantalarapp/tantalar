/**
 * Playback segments (intro, recap, credits) for media items.
 * Stored per media item with file-fingerprint invalidation so segment caches
 * clear automatically whenever a media file is replaced on disk.
 */

export const MEDIA_SEGMENT_KINDS = ["intro", "recap", "credits"] as const;
export type MediaSegmentKind = (typeof MEDIA_SEGMENT_KINDS)[number];

export const MEDIA_SEGMENT_SOURCES = ["chapter", "audio_match", "manual"] as const;
export type MediaSegmentSource = (typeof MEDIA_SEGMENT_SOURCES)[number];

export interface MediaSegment {
  readonly kind: MediaSegmentKind;
  /** Segment start time in seconds from start of media. */
  readonly startSec: number;
  /** Segment end time in seconds from start of media (strictly greater than startSec). */
  readonly endSec: number;
  readonly source: MediaSegmentSource;
  /** Confidence score in [0, 1]. */
  readonly confidence: number;
  /** Optional chapter title or human-readable label. */
  readonly label?: string;
}

/** Lightweight file metadata used to detect replaced or modified media files. */
export interface MediaFileFingerprint {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

/** Persisted analysis result for one media item. */
export interface MediaSegmentRecord {
  readonly mediaItemId: string;
  readonly fingerprint: MediaFileFingerprint;
  readonly durationSec: number | null;
  readonly segments: readonly MediaSegment[];
  /** ISO-8601 timestamp when analysis completed. */
  readonly analyzedAt: string;
}
