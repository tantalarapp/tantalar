/**
 * On-demand seek-bar preview sprite generator and LRU cache.
 *
 * Idle-disk-sleep discipline: this service never runs a background library scan.
 * Sprites are generated only when explicitly requested (for example when playback
 * starts and the media disk is already awake, or on a post-import/admin request).
 * Cached manifests and sprites live under `<cacheDir>/seek-previews/<safeId>/`
 * and are invalidated automatically when `sizeBytes` or `mtimeMs` changes.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type {
  SeekPreviewConfig,
  SeekPreviewCue,
  SeekPreviewFileFingerprint,
  SeekPreviewManifest,
  SeekPreviewStatus,
} from "@tantalar/contracts";
import { configuredFfmpegCommand } from "./ffmpeg-command.js";

const DEFAULT_CONFIG: SeekPreviewConfig = Object.freeze({
  tileWidth: 160,
  tileHeight: 90,
  columns: 5,
  rows: 5,
  maxCacheBytes: 512 * 1024 * 1024,
  maxConcurrency: 1,
  jpegQuality: 5,
});

const SUBDIR_NAME = "seek-previews";
const MANIFEST_FILENAME = "manifest.json";
const VTT_FILENAME = "thumbnails.vtt";
const TEMP_PREFIX = ".tmp-";
const MAX_MEDIA_ID_LENGTH = 256;
const MAX_SPRITE_INDEX = 99_999;
const DEFAULT_FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

export interface SeekPreviewRequest {
  readonly mediaItemId: string;
  readonly filePath: string;
  readonly durationSeconds: number;
  readonly fileFingerprint?: SeekPreviewFileFingerprint;
  readonly signal?: AbortSignal;
}

export interface SeekPreviewFfmpegInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly filePath: string;
  readonly outputDir: string;
  readonly outputPattern: string;
  readonly intervalSeconds: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly signal: AbortSignal;
}

export type SeekPreviewFfmpegRunner = (input: SeekPreviewFfmpegInput) => Promise<void>;

export interface SeekPreviewServiceOptions extends Partial<SeekPreviewConfig> {
  readonly cacheDir: string;
  readonly ffmpegCommand?: string;
  readonly ffmpegTimeoutMs?: number;
  readonly ffmpegRunner?: SeekPreviewFfmpegRunner;
  readonly now?: () => number;
}

export interface SeekPreviewPruneResult {
  readonly evictedCount: number;
  readonly evictedBytes: number;
  readonly remainingBytes: number;
}

/**
 * Validate `mediaItemId` against path traversal and control characters, then
 * return a filesystem-safe directory name.
 */
export function safeSeekPreviewDirName(mediaItemId: string): string {
  if (
    typeof mediaItemId !== "string" ||
    mediaItemId.length === 0 ||
    mediaItemId.length > MAX_MEDIA_ID_LENGTH ||
    mediaItemId !== mediaItemId.trim() ||
    mediaItemId === "." ||
    mediaItemId === ".." ||
    mediaItemId.includes("..") ||
    /[\\/:\0\u0000-\u001f\u007f]/u.test(mediaItemId.replaceAll(":", "")) ||
    /[\\/\0\u0000-\u001f\u007f\s]/u.test(mediaItemId)
  ) {
    throw new Error("seek-previews: invalid mediaItemId");
  }
  if (/^[A-Za-z0-9_-]{1,128}$/.test(mediaItemId)) return mediaItemId;
  const prefix = mediaItemId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "item";
  const digest = createHash("sha256").update(mediaItemId).digest("hex").slice(0, 16);
  return `${prefix}-${digest}`;
}

/** Format a validated zero-based sprite sheet file name (e.g. `sprite-0000.jpg`). */
export function spriteFileName(spriteIndex: number): string {
  if (!Number.isSafeInteger(spriteIndex) || spriteIndex < 0 || spriteIndex > MAX_SPRITE_INDEX) {
    throw new Error(`seek-previews: invalid spriteIndex ${String(spriteIndex)}`);
  }
  return `sprite-${String(spriteIndex).padStart(4, "0")}.jpg`;
}

/** Choose a thumbnail interval adapted to the duration of the video. */
export function chooseSeekPreviewInterval(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("seek-previews: durationSeconds must be a positive finite number");
  }
  if (durationSeconds < 15 * 60) return 5;
  if (durationSeconds > 150 * 60) return 15;
  return 10;
}

/** Compute sprite-sheet tile coordinates and cue ranges for a video duration. */
export function buildSeekPreviewCues(
  durationSeconds: number,
  intervalSeconds: number,
  layout: Pick<SeekPreviewConfig, "tileWidth" | "tileHeight" | "columns" | "rows"> = DEFAULT_CONFIG,
): { readonly cues: SeekPreviewCue[]; readonly spriteCount: number } {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("seek-previews: durationSeconds must be positive");
  }
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    throw new Error("seek-previews: intervalSeconds must be positive");
  }
  const { tileWidth, tileHeight, columns, rows } = layout;
  const tilesPerSprite = columns * rows;
  const cueCount = Math.max(1, Math.ceil(durationSeconds / intervalSeconds));
  const cues: SeekPreviewCue[] = [];
  for (let i = 0; i < cueCount; i += 1) {
    const startSeconds = Number((i * intervalSeconds).toFixed(3));
    const endSeconds = Number(Math.min(durationSeconds, (i + 1) * intervalSeconds).toFixed(3));
    const spriteIndex = Math.floor(i / tilesPerSprite);
    const tileInSprite = i % tilesPerSprite;
    const col = tileInSprite % columns;
    const row = Math.floor(tileInSprite / columns);
    cues.push({
      startSeconds,
      endSeconds,
      spriteIndex,
      x: col * tileWidth,
      y: row * tileHeight,
      width: tileWidth,
      height: tileHeight,
    });
  }
  return { cues, spriteCount: Math.ceil(cues.length / tilesPerSprite) };
}

function formatVttTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalMs = Math.round(clamped * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/** Format seek preview cues into a standard WebVTT thumbnail track. */
export function formatSeekPreviewVtt(
  cues: readonly SeekPreviewCue[],
  spriteUrlForIndex: (spriteIndex: number) => string = spriteFileName,
): string {
  const lines = ["WEBVTT", ""];
  for (const cue of cues) {
    lines.push(`${formatVttTimestamp(cue.startSeconds)} --> ${formatVttTimestamp(cue.endSeconds)}`);
    lines.push(`${spriteUrlForIndex(cue.spriteIndex)}#xywh=${cue.x},${cue.y},${cue.width},${cue.height}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Build fast keyframe-only FFmpeg arguments for tiled JPEG sprite sheets. */
export function buildSeekPreviewFfmpegArgs(options: {
  readonly filePath: string;
  readonly outputPattern: string;
  readonly intervalSeconds: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly jpegQuality: number;
}): string[] {
  const { filePath, outputPattern, intervalSeconds, tileWidth, tileHeight, columns, rows, jpegQuality } = options;
  const filterGraph = [
    `fps=1/${intervalSeconds}`,
    `scale=${tileWidth}:${tileHeight}:force_original_aspect_ratio=decrease`,
    `pad=${tileWidth}:${tileHeight}:(ow-iw)/2:(oh-ih)/2`,
    `tile=${columns}x${rows}`,
  ].join(",");
  return [
    "-hide_banner",
    "-loglevel", "error",
    "-nostdin",
    "-skip_frame", "nokey",
    "-i", filePath,
    "-an",
    "-sn",
    "-dn",
    "-vf", filterGraph,
    "-q:v", String(jpegQuality),
    "-start_number", "0",
    "-y",
    outputPattern,
  ];
}

function defaultFfmpegRunner(timeoutMs: number): SeekPreviewFfmpegRunner {
  return ({ command, args, signal }) =>
    new Promise<void>((resolvePromise, reject) => {
      if (signal.aborted) {
        reject(new Error("seek-previews: generation aborted"));
        return;
      }
      const child = spawn(command, [...args], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      let settled = false;
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderr.length < 4_096) stderr += String(chunk);
      });
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolvePromise();
      };
      const onAbort = (): void => {
        child.kill("SIGTERM");
        finish(new Error("seek-previews: generation aborted"));
      };
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(new Error("seek-previews: ffmpeg timed out"));
      }, timeoutMs);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("error", (error) => finish(error));
      child.once("close", (code, sig) => {
        if (code === 0) finish();
        else finish(new Error(`seek-previews: ffmpeg failed (${sig ?? code}): ${stderr.trim() || "no output"}`));
      });
    });
}

function fingerprintKey(fp: SeekPreviewFileFingerprint): string {
  return `${Math.trunc(fp.sizeBytes)}:${Math.trunc(fp.mtimeMs)}`;
}

function fingerprintsMatch(a: SeekPreviewFileFingerprint, b: SeekPreviewFileFingerprint): boolean {
  return Math.trunc(a.sizeBytes) === Math.trunc(b.sizeBytes) && Math.trunc(a.mtimeMs) === Math.trunc(b.mtimeMs);
}

function isValidManifest(raw: unknown): raw is SeekPreviewManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const doc = raw as Record<string, unknown>;
  const fp = doc.fileFingerprint as Record<string, unknown> | undefined;
  return (
    doc.version === 1 &&
    typeof doc.mediaItemId === "string" &&
    doc.status === "ready" &&
    typeof doc.durationSeconds === "number" &&
    doc.durationSeconds > 0 &&
    typeof doc.intervalSeconds === "number" &&
    doc.intervalSeconds > 0 &&
    typeof doc.tileWidth === "number" &&
    typeof doc.tileHeight === "number" &&
    typeof doc.columns === "number" &&
    typeof doc.rows === "number" &&
    typeof doc.spriteCount === "number" &&
    doc.spriteCount >= 1 &&
    Array.isArray(doc.cues) &&
    doc.cues.length >= 1 &&
    Boolean(fp) &&
    typeof fp?.sizeBytes === "number" &&
    typeof fp?.mtimeMs === "number"
  );
}

async function directorySizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    try {
      const info = await lstat(join(dirPath, entry));
      if (info.isFile()) total += info.size;
    } catch {
      // Ignore entries removed concurrently.
    }
  }
  return total;
}

interface InflightJob {
  readonly fingerprintKey: string;
  readonly dirName: string;
  readonly promise: Promise<SeekPreviewManifest>;
}

/**
 * Manages on-demand generation, caching, validation, and LRU eviction of
 * seek-bar preview sprite sheets.
 */
export class SeekPreviewService {
  readonly #rootDir: string;
  readonly #config: SeekPreviewConfig;
  readonly #ffmpegCommand: string;
  readonly #runner: SeekPreviewFfmpegRunner;
  readonly #now: () => number;
  readonly #shutdownController = new AbortController();
  readonly #inflight = new Map<string, InflightJob>();
  readonly #waiters: Array<() => void> = [];
  #activeWorkers = 0;
  #closed = false;

  constructor(options: SeekPreviewServiceOptions) {
    const cacheDir = resolve(options.cacheDir);
    this.#rootDir = resolve(cacheDir, SUBDIR_NAME);
    this.#config = {
      tileWidth: Math.max(32, Math.trunc(options.tileWidth ?? DEFAULT_CONFIG.tileWidth)),
      tileHeight: Math.max(18, Math.trunc(options.tileHeight ?? DEFAULT_CONFIG.tileHeight)),
      columns: Math.max(1, Math.trunc(options.columns ?? DEFAULT_CONFIG.columns)),
      rows: Math.max(1, Math.trunc(options.rows ?? DEFAULT_CONFIG.rows)),
      maxCacheBytes: Math.max(0, Math.trunc(options.maxCacheBytes ?? DEFAULT_CONFIG.maxCacheBytes)),
      maxConcurrency: Math.max(1, Math.trunc(options.maxConcurrency ?? DEFAULT_CONFIG.maxConcurrency)),
      jpegQuality: Math.min(31, Math.max(2, Math.trunc(options.jpegQuality ?? DEFAULT_CONFIG.jpegQuality))),
    };
    this.#ffmpegCommand = options.ffmpegCommand ?? configuredFfmpegCommand();
    this.#runner = options.ffmpegRunner ?? defaultFfmpegRunner(options.ffmpegTimeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS);
    this.#now = options.now ?? (() => Date.now());
  }

  get rootDir(): string {
    return this.#rootDir;
  }

  get config(): SeekPreviewConfig {
    return this.#config;
  }

  /**
   * Resolve a contained path inside `<cacheDir>/seek-previews/<safeDir>/...`.
   * Rejects any path traversal attempt on `mediaItemId` or `relativeFile`.
   */
  #itemDir(mediaItemId: string): { readonly dirName: string; readonly dirPath: string } {
    const dirName = safeSeekPreviewDirName(mediaItemId);
    const dirPath = resolve(this.#rootDir, dirName);
    if (!dirPath.startsWith(this.#rootDir + sep)) {
      throw new Error("seek-previews: path escapes preview cache root");
    }
    return { dirName, dirPath };
  }

  #assertInside(parent: string, childName: string): string {
    if (childName.includes("/") || childName.includes("\\") || childName.includes("..") || childName.includes("\0")) {
      throw new Error("seek-previews: invalid file name");
    }
    const target = resolve(parent, childName);
    if (!target.startsWith(parent + sep)) {
      throw new Error("seek-previews: file escapes item directory");
    }
    return target;
  }

  /** Touch manifest mtime to record LRU access without touching any media disk. */
  async #touchCacheEntry(dirPath: string): Promise<void> {
    const stamp = new Date(this.#now());
    try {
      await utimes(join(dirPath, MANIFEST_FILENAME), stamp, stamp);
      await utimes(dirPath, stamp, stamp);
    } catch {
      // Best-effort LRU timestamp update.
    }
  }

  /**
   * Read a cached manifest strictly from local cache (never reads the media disk).
   * Returns `null` on miss, corruption, or file-fingerprint mismatch.
   */
  async readManifest(
    mediaItemId: string,
    expectedFingerprint?: SeekPreviewFileFingerprint,
  ): Promise<SeekPreviewManifest | null> {
    const { dirPath } = this.#itemDir(mediaItemId);
    const manifestPath = this.#assertInside(dirPath, MANIFEST_FILENAME);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(manifestPath, "utf8"));
    } catch {
      return null;
    }
    if (!isValidManifest(parsed) || parsed.mediaItemId !== mediaItemId) return null;
    if (expectedFingerprint && !fingerprintsMatch(parsed.fileFingerprint, expectedFingerprint)) {
      return null;
    }
    await this.#touchCacheEntry(dirPath);
    return parsed;
  }

  /** Read the cached WebVTT file strictly from local cache without waking media disks. */
  async readVtt(
    mediaItemId: string,
    expectedFingerprint?: SeekPreviewFileFingerprint,
  ): Promise<string | null> {
    const manifest = await this.readManifest(mediaItemId, expectedFingerprint);
    if (!manifest) return null;
    const { dirPath } = this.#itemDir(mediaItemId);
    try {
      return await readFile(this.#assertInside(dirPath, VTT_FILENAME), "utf8");
    } catch {
      return null;
    }
  }

  /** Resolve a validated cached sprite sheet path strictly inside the cache root. */
  async resolveSpritePath(
    mediaItemId: string,
    spriteIndex: number,
    expectedFingerprint?: SeekPreviewFileFingerprint,
  ): Promise<string | null> {
    const fileName = spriteFileName(spriteIndex);
    const manifest = await this.readManifest(mediaItemId, expectedFingerprint);
    if (!manifest || spriteIndex >= manifest.spriteCount) return null;
    const { dirPath } = this.#itemDir(mediaItemId);
    const spritePath = this.#assertInside(dirPath, fileName);
    try {
      const info = await lstat(spritePath);
      if (!info.isFile() || info.isSymbolicLink()) return null;
      return spritePath;
    } catch {
      return null;
    }
  }

  /** Inspect current cache/in-flight status without triggering generation or disk reads. */
  async getStatus(
    mediaItemId: string,
    expectedFingerprint?: SeekPreviewFileFingerprint,
  ): Promise<SeekPreviewStatus> {
    const { dirName } = this.#itemDir(mediaItemId);
    const cached = await this.readManifest(mediaItemId, expectedFingerprint);
    if (cached) return "ready";
    if (this.#inflight.has(dirName)) return "generating";
    return "unavailable";
  }

  /**
   * Ensure seek previews exist for a media file.
   *
   * - Returns cached manifest immediately when the fingerprint matches (0 FFmpeg calls).
   * - Deduplicates concurrent requests for the same `mediaItemId` + fingerprint.
   * - Regenerates and atomically replaces the cache if `sizeBytes` or `mtimeMs` changed.
   * - Never leaves partial/corrupt files behind if FFmpeg fails or aborts.
   */
  async ensureGenerated(request: SeekPreviewRequest): Promise<SeekPreviewManifest> {
    if (this.#closed) throw new Error("seek-previews: service is shut down");
    const { dirName } = this.#itemDir(request.mediaItemId);
    const fingerprint = request.fileFingerprint ?? await this.#readFingerprint(request.filePath);
    const fpKey = fingerprintKey(fingerprint);

    const existingCached = await this.readManifest(request.mediaItemId, fingerprint);
    if (existingCached) return existingCached;

    const existingJob = this.#inflight.get(dirName);
    if (existingJob) {
      if (existingJob.fingerprintKey === fpKey) return existingJob.promise;
      // Wait for an older fingerprint's generation to settle before regenerating.
      await existingJob.promise.catch(() => undefined);
      const afterOld = await this.readManifest(request.mediaItemId, fingerprint);
      if (afterOld) return afterOld;
    }

    const promise = this.#runGeneration(request, dirName, fingerprint);
    const job: InflightJob = { fingerprintKey: fpKey, dirName, promise };
    this.#inflight.set(dirName, job);
    try {
      return await promise;
    } finally {
      if (this.#inflight.get(dirName) === job) this.#inflight.delete(dirName);
    }
  }

  /** Evict least-recently-used preview directories until total size fits `maxCacheBytes`. */
  async pruneCache(protectDirName?: string): Promise<SeekPreviewPruneResult> {
    let entries: string[];
    try {
      entries = await readdir(this.#rootDir);
    } catch {
      return { evictedCount: 0, evictedBytes: 0, remainingBytes: 0 };
    }

    const candidates: Array<{ readonly name: string; readonly path: string; readonly bytes: number; readonly lastUsedMs: number; readonly protectedEntry: boolean }> = [];
    let totalBytes = 0;

    for (const name of entries) {
      if (name.startsWith(TEMP_PREFIX)) continue;
      const entryPath = resolve(this.#rootDir, name);
      if (!entryPath.startsWith(this.#rootDir + sep)) continue;
      let dirStat;
      try {
        dirStat = await lstat(entryPath);
      } catch {
        continue;
      }
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
      const bytes = await directorySizeBytes(entryPath);
      let lastUsedMs = dirStat.mtimeMs;
      try {
        const manifestStat = await lstat(join(entryPath, MANIFEST_FILENAME));
        lastUsedMs = Math.max(lastUsedMs, manifestStat.mtimeMs);
      } catch {
        // Fall back to directory mtime.
      }
      totalBytes += bytes;
      candidates.push({
        name,
        path: entryPath,
        bytes,
        lastUsedMs,
        protectedEntry: name === protectDirName || this.#inflight.has(name),
      });
    }

    if (totalBytes <= this.#config.maxCacheBytes) {
      return { evictedCount: 0, evictedBytes: 0, remainingBytes: totalBytes };
    }

    candidates.sort((a, b) => a.lastUsedMs - b.lastUsedMs || a.name.localeCompare(b.name));
    let evictedCount = 0;
    let evictedBytes = 0;
    for (const candidate of candidates) {
      if (totalBytes <= this.#config.maxCacheBytes) break;
      if (candidate.protectedEntry) continue;
      await rm(candidate.path, { recursive: true, force: true });
      totalBytes -= candidate.bytes;
      evictedCount += 1;
      evictedBytes += candidate.bytes;
    }

    return { evictedCount, evictedBytes, remainingBytes: totalBytes };
  }

  /** Abort all queued and in-flight sprite generations and wait for cleanup. */
  async shutdown(): Promise<void> {
    this.#closed = true;
    this.#shutdownController.abort();
    while (this.#waiters.length > 0) {
      this.#waiters.shift()?.();
    }
    const pending = [...this.#inflight.values()].map((job) => job.promise.catch(() => undefined));
    await Promise.all(pending);
  }

  async #readFingerprint(filePath: string): Promise<SeekPreviewFileFingerprint> {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("seek-previews: media path is not a regular file");
    return { sizeBytes: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
  }

  async #acquireSlot(signal: AbortSignal): Promise<void> {
    while (this.#activeWorkers >= this.#config.maxConcurrency) {
      if (signal.aborted || this.#closed) throw new Error("seek-previews: generation aborted");
      await new Promise<void>((resolvePromise, reject) => {
        const onAbort = (): void => {
          const idx = this.#waiters.indexOf(wake);
          if (idx >= 0) this.#waiters.splice(idx, 1);
          reject(new Error("seek-previews: generation aborted"));
        };
        const wake = (): void => {
          signal.removeEventListener("abort", onAbort);
          resolvePromise();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.#waiters.push(wake);
      });
    }
    if (signal.aborted || this.#closed) throw new Error("seek-previews: generation aborted");
    this.#activeWorkers += 1;
  }

  #releaseSlot(): void {
    this.#activeWorkers = Math.max(0, this.#activeWorkers - 1);
    this.#waiters.shift()?.();
  }

  async #runGeneration(
    request: SeekPreviewRequest,
    dirName: string,
    fingerprint: SeekPreviewFileFingerprint,
  ): Promise<SeekPreviewManifest> {
    // Shared single-flight generation is bound strictly to service shutdown so
    // an individual HTTP caller disconnecting never aborts another viewer's job.
    const signal = this.#shutdownController.signal;
    if (signal.aborted) {
      throw new Error("seek-previews: generation aborted");
    }

    let acquired = false;
    let stagingDir: string | null = null;
    try {
      await this.#acquireSlot(signal);
      acquired = true;

      // Re-check cache after acquiring the slot in case an earlier run populated it.
      const rechecked = await this.readManifest(request.mediaItemId, fingerprint);
      if (rechecked) return rechecked;

      const intervalSeconds = chooseSeekPreviewInterval(request.durationSeconds);
      const planned = buildSeekPreviewCues(request.durationSeconds, intervalSeconds, this.#config);

      await mkdir(this.#rootDir, { recursive: true });
      stagingDir = resolve(this.#rootDir, `${TEMP_PREFIX}${dirName}-${randomUUID().slice(0, 8)}`);
      await mkdir(stagingDir, { recursive: true });

      const outputPattern = join(stagingDir, "sprite-%04d.jpg");
      const args = buildSeekPreviewFfmpegArgs({
        filePath: request.filePath,
        outputPattern,
        intervalSeconds,
        tileWidth: this.#config.tileWidth,
        tileHeight: this.#config.tileHeight,
        columns: this.#config.columns,
        rows: this.#config.rows,
        jpegQuality: this.#config.jpegQuality,
      });

      await this.#runner({
        command: this.#ffmpegCommand,
        args,
        filePath: request.filePath,
        outputDir: stagingDir,
        outputPattern,
        intervalSeconds,
        tileWidth: this.#config.tileWidth,
        tileHeight: this.#config.tileHeight,
        columns: this.#config.columns,
        rows: this.#config.rows,
        signal,
      });

      if (signal.aborted) {
        throw new Error("seek-previews: generation aborted");
      }

      const generatedFiles = (await readdir(stagingDir))
        .filter((name) => /^sprite-\d{4}\.jpg$/.test(name))
        .sort();
      if (generatedFiles.length === 0) {
        throw new Error("seek-previews: ffmpeg produced no sprite sheets");
      }
      for (let i = 0; i < generatedFiles.length; i += 1) {
        const expectedName = spriteFileName(i);
        if (generatedFiles[i] !== expectedName) {
          throw new Error(`seek-previews: missing expected sprite ${expectedName}`);
        }
        const info = await lstat(join(stagingDir, expectedName));
        if (!info.isFile() || info.size <= 0) {
          throw new Error(`seek-previews: empty sprite ${expectedName}`);
        }
      }

      const spriteCount = generatedFiles.length;
      const tilesPerSprite = this.#config.columns * this.#config.rows;
      const cues = planned.cues.filter((cue) => cue.spriteIndex < spriteCount).slice(0, spriteCount * tilesPerSprite);
      if (cues.length === 0) {
        throw new Error("seek-previews: no valid cues produced");
      }

      const generatedAt = new Date(this.#now()).toISOString();
      const manifest: SeekPreviewManifest = {
        version: 1,
        mediaItemId: request.mediaItemId,
        status: "ready",
        durationSeconds: request.durationSeconds,
        intervalSeconds,
        tileWidth: this.#config.tileWidth,
        tileHeight: this.#config.tileHeight,
        columns: this.#config.columns,
        rows: this.#config.rows,
        spriteCount,
        cues,
        fileFingerprint: {
          sizeBytes: Math.trunc(fingerprint.sizeBytes),
          mtimeMs: Math.trunc(fingerprint.mtimeMs),
        },
        generatedAt,
      };

      await writeFile(join(stagingDir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2), "utf8");
      await writeFile(join(stagingDir, VTT_FILENAME), formatSeekPreviewVtt(cues), "utf8");

      const targetDir = resolve(this.#rootDir, dirName);
      if (!targetDir.startsWith(this.#rootDir + sep)) {
        throw new Error("seek-previews: target directory escapes cache root");
      }
      await rm(targetDir, { recursive: true, force: true });
      await rename(stagingDir, targetDir);
      stagingDir = null;

      await this.#touchCacheEntry(targetDir);
      await this.pruneCache(dirName);
      return manifest;
    } finally {
      if (stagingDir) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (acquired) this.#releaseSlot();
    }
  }
}
