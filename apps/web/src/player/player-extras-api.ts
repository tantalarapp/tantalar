/**
 * Client fetchers and pure helpers for player extras:
 * - Playback segments (`GET /api/v1/media/:id/segments?probe=1`) for Skip Intro / Recap / Credits.
 * - Seek-bar preview thumbnails (`GET /api/v1/media/:id/seek-previews?prepare=1`).
 *
 * Kept separate from `src/api.ts` so player extras degrade silently on 404 or
 * network failures without interrupting playback.
 */

export type MediaSegmentKind = "intro" | "recap" | "credits";
export type MediaSegmentSource = "chapter" | "audio_match" | "manual";

export interface MediaSegment {
  readonly kind: MediaSegmentKind;
  readonly startSec: number;
  readonly endSec: number;
  readonly source: MediaSegmentSource;
  readonly confidence: number;
  readonly label?: string;
}

export type SeekPreviewStatus = "ready" | "generating" | "unavailable" | "idle";

export interface SeekPreviewCue {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly spriteIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SeekPreviewManifest {
  readonly version?: 1;
  readonly mediaItemId?: string;
  readonly status: SeekPreviewStatus;
  readonly durationSeconds: number;
  readonly intervalSeconds: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly spriteCount: number;
  readonly cues: readonly SeekPreviewCue[];
  readonly generatedAt?: string;
}

export interface SeekPreviewState {
  readonly mediaId: string;
  readonly manifest: SeekPreviewManifest;
}

const VALID_KINDS = new Set<MediaSegmentKind>(["intro", "recap", "credits"]);
const VALID_SOURCES = new Set<MediaSegmentSource>(["chapter", "audio_match", "manual"]);
const VALID_PREVIEW_STATUSES = new Set<SeekPreviewStatus>(["ready", "generating", "unavailable", "idle"]);

/** Leave a 0.5 s tail margin so the Skip button disappears just before a segment ends. */
const SKIP_TAIL_MARGIN_SEC = 0.5;

function parseSegment(raw: unknown): MediaSegment | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.kind !== "string" || !VALID_KINDS.has(item.kind as MediaSegmentKind)) return null;
  const startSec = Number(item.startSec);
  const endSec = Number(item.endSec);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) return null;
  const source = typeof item.source === "string" && VALID_SOURCES.has(item.source as MediaSegmentSource)
    ? item.source as MediaSegmentSource
    : "chapter";
  const confidence = Number.isFinite(Number(item.confidence)) ? Number(item.confidence) : 1;
  return {
    kind: item.kind as MediaSegmentKind,
    startSec,
    endSec,
    source,
    confidence,
    ...(typeof item.label === "string" && item.label.trim() ? { label: item.label.trim() } : {}),
  };
}

function parseCue(raw: unknown): SeekPreviewCue | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const startSeconds = Number(item.startSeconds);
  const endSeconds = Number(item.endSeconds);
  const spriteIndex = Number(item.spriteIndex);
  const x = Number(item.x);
  const y = Number(item.y);
  const width = Number(item.width);
  const height = Number(item.height);
  if (
    !Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || endSeconds <= startSeconds
    || !Number.isInteger(spriteIndex) || spriteIndex < 0
    || !Number.isFinite(x) || x < 0
    || !Number.isFinite(y) || y < 0
    || !Number.isFinite(width) || width <= 0
    || !Number.isFinite(height) || height <= 0
  ) return null;
  return { startSeconds, endSeconds, spriteIndex, x, y, width, height };
}

function parseSeekPreviewManifest(raw: unknown): SeekPreviewManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const source = root.manifest && typeof root.manifest === "object"
    ? { ...(root.manifest as Record<string, unknown>), status: root.status ?? (root.manifest as Record<string, unknown>).status }
    : root;
  const status = typeof source.status === "string" && VALID_PREVIEW_STATUSES.has(source.status as SeekPreviewStatus)
    ? source.status as SeekPreviewStatus
    : null;
  if (!status) return null;
  const cues = Array.isArray(source.cues)
    ? source.cues.map(parseCue).filter((cue): cue is SeekPreviewCue => cue !== null)
    : [];
  const tileWidth = Number(source.tileWidth) > 0 ? Number(source.tileWidth) : (cues[0]?.width ?? 160);
  const tileHeight = Number(source.tileHeight) > 0 ? Number(source.tileHeight) : (cues[0]?.height ?? 90);
  const columns = Number.isInteger(Number(source.columns)) && Number(source.columns) > 0 ? Number(source.columns) : 5;
  const rows = Number.isInteger(Number(source.rows)) && Number(source.rows) > 0 ? Number(source.rows) : 5;
  const spriteCount = Number.isInteger(Number(source.spriteCount)) && Number(source.spriteCount) >= 0 ? Number(source.spriteCount) : 0;
  return {
    status,
    durationSeconds: Number.isFinite(Number(source.durationSeconds)) ? Number(source.durationSeconds) : 0,
    intervalSeconds: Number.isFinite(Number(source.intervalSeconds)) ? Number(source.intervalSeconds) : 10,
    tileWidth,
    tileHeight,
    columns,
    rows,
    spriteCount,
    cues,
    ...(typeof source.mediaItemId === "string" ? { mediaItemId: source.mediaItemId } : {}),
    ...(typeof source.generatedAt === "string" ? { generatedAt: source.generatedAt } : {}),
  };
}

/** Fetch playback segments for a media item; degrades silently to an empty list on errors. */
export async function fetchMediaSegments(mediaId: string, signal?: AbortSignal): Promise<readonly MediaSegment[]> {
  if (!mediaId) return [];
  try {
    const res = await fetch(`/api/v1/media/${encodeURIComponent(mediaId)}/segments?probe=1`, {
      signal,
      credentials: "same-origin",
    });
    if (!res.ok) return [];
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return [];
    const rawList = Array.isArray(body.segments)
      ? body.segments
      : body.record && typeof body.record === "object" && Array.isArray((body.record as Record<string, unknown>).segments)
        ? (body.record as Record<string, unknown>).segments as unknown[]
        : [];
    return rawList.map(parseSegment).filter((segment): segment is MediaSegment => segment !== null);
  } catch {
    return [];
  }
}

/** Fetch seek-bar preview manifest; degrades silently to null on 404 or network errors. */
export async function fetchSeekPreviews(
  mediaId: string,
  options: { readonly prepare?: boolean; readonly signal?: AbortSignal } = {},
): Promise<SeekPreviewManifest | null> {
  if (!mediaId) return null;
  try {
    const query = options.prepare ? "?prepare=1" : "";
    const res = await fetch(`/api/v1/media/${encodeURIComponent(mediaId)}/seek-previews${query}`, {
      signal: options.signal,
      credentials: "same-origin",
    });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    return parseSeekPreviewManifest(body);
  } catch {
    return null;
  }
}

/** Authenticated sprite image URL for a seek-bar preview sheet. */
export function seekPreviewSpriteUrl(mediaId: string, spriteIndex: number): string {
  return `/api/v1/media/${encodeURIComponent(mediaId)}/seek-previews/sprite/${spriteIndex}`;
}

export function segmentKey(segment: Pick<MediaSegment, "kind" | "startSec" | "endSec">): string {
  return `${segment.kind}:${segment.startSec}:${segment.endSec}`;
}

export function skipSegmentLabel(kind: MediaSegmentKind): string {
  switch (kind) {
    case "intro": return "Skip intro";
    case "recap": return "Skip recap";
    case "credits": return "Skip credits";
  }
}

/** Return the active non-dismissed segment containing `currentTime` (with a 0.5 s tail margin). */
export function findActiveSegment(
  segments: readonly MediaSegment[],
  currentTime: number,
  dismissedKeys?: ReadonlySet<string>,
): MediaSegment | null {
  if (!Number.isFinite(currentTime) || currentTime < 0 || segments.length === 0) return null;
  for (const segment of segments) {
    if (dismissedKeys?.has(segmentKey(segment))) continue;
    if (currentTime >= segment.startSec && currentTime < segment.endSec - SKIP_TAIL_MARGIN_SEC) {
      return segment;
    }
  }
  return null;
}

/** Find the seek-bar preview cue covering `seconds`. Assumes cues are ordered by `startSeconds`. */
export function findSeekPreviewCue(cues: readonly SeekPreviewCue[], seconds: number): SeekPreviewCue | null {
  if (!Number.isFinite(seconds) || seconds < 0 || cues.length === 0) return null;
  let low = 0;
  let high = cues.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const cue = cues[mid]!;
    if (seconds < cue.startSeconds) high = mid - 1;
    else if (seconds >= cue.endSeconds) low = mid + 1;
    else return cue;
  }
  const last = cues[cues.length - 1]!;
  if (seconds >= last.startSeconds && seconds <= last.endSeconds) return last;
  return null;
}

/** Clamp a preview bubble's left edge (in px) so it stays inside its timeline container. */
export function clampPreviewLeft(
  pointerFraction: number,
  containerWidth: number,
  bubbleWidth: number,
  margin = 4,
): number {
  const clampedFraction = Math.min(1, Math.max(0, Number.isFinite(pointerFraction) ? pointerFraction : 0));
  if (containerWidth <= bubbleWidth + margin * 2) return Math.max(0, (containerWidth - bubbleWidth) / 2);
  const idealLeft = clampedFraction * containerWidth - bubbleWidth / 2;
  return Math.min(containerWidth - bubbleWidth - margin, Math.max(margin, idealLeft));
}
