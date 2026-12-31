/**
 * Skip intro, recap, and credits detection and persistence.
 *
 * Combines two on-demand strategies without touching disks in a background loop:
 *  1. Fast chapter metadata parsing via ffprobe (zero audio decode).
 *  2. Original cross-episode spectral-energy-band audio fingerprinting using a
 *     Hann-windowed radix-2 FFT over 8 kHz mono PCM frames.
 *
 * Results are cached per media item in PluginDocumentStore with file size and
 * modification time checks so replaced files invalidate automatically.
 */
import { execFile } from "node:child_process";
import type { Kysely } from "kysely";
import {
  MEDIA_SEGMENT_KINDS,
  MEDIA_SEGMENT_SOURCES,
  type MediaFileFingerprint,
  type MediaSegment,
  type MediaSegmentKind,
  type MediaSegmentRecord,
  type MediaSegmentSource,
} from "@tantalar/contracts";
import { PluginDocumentStore, type Db } from "@tantalar/db";
import { configuredFfmpegCommand } from "./ffmpeg-command.js";

export { MEDIA_SEGMENT_KINDS, MEDIA_SEGMENT_SOURCES };
export type {
  MediaFileFingerprint,
  MediaSegment,
  MediaSegmentKind,
  MediaSegmentRecord,
  MediaSegmentSource,
};

export interface MediaEpisodeInput {
  readonly mediaItemId: string;
  readonly filePath: string;
  readonly fingerprint: MediaFileFingerprint;
  /** Known duration in seconds, if already probed by the library scanner. */
  readonly durationSec?: number | null;
}

export interface RawChapter {
  readonly startSec: number;
  readonly endSec: number;
  readonly title: string;
}

export interface ChapterProbeOutput {
  readonly durationSec: number | null;
  readonly chapters: readonly RawChapter[];
}

export type ChapterProbeRunner = (filePath: string, signal?: AbortSignal) => Promise<ChapterProbeOutput>;

export interface AudioWindowRequest {
  readonly filePath: string;
  readonly startSec: number;
  readonly durationSec: number;
  readonly sampleRate: number;
  readonly signal?: AbortSignal;
}

/** Returns mono signed 16-bit PCM samples at the requested sample rate. */
export type AudioPcmExtractor = (request: AudioWindowRequest) => Promise<Int16Array>;

export interface AudioFingerprint {
  readonly sampleRate: number;
  readonly frameDurationSec: number;
  /** Offset from the start of the media file to frame 0, in seconds. */
  readonly windowStartSec: number;
  /** Packed 31-bit spectral-energy-band hashes per frame. */
  readonly hashes: Uint32Array;
  /** Non-zero when the frame has enough energy to participate in matching. */
  readonly active: Uint8Array;
}

export interface AudioSpanMatch {
  readonly episodeAStartSec: number;
  readonly episodeAEndSec: number;
  readonly episodeBStartSec: number;
  readonly episodeBEndSec: number;
  readonly confidence: number;
  readonly matchedFrames: number;
}

export interface AudioMatchOptions {
  readonly minDurationSec?: number;
  readonly maxDurationSec?: number;
  /** Maximum Hamming distance (out of 31 bits) for two active frames to count as matching. */
  readonly maxHammingDistance?: number;
  /** Maximum consecutive mismatched frames bridged inside a matched span. */
  readonly maxGapFrames?: number;
  /** Minimum fraction of matching bits across the matched span. */
  readonly minAgreement?: number;
}

const OWNER = "core.media-segments";

export const FINGERPRINT_SAMPLE_RATE = 8_000;
export const FFT_SIZE = 1_024;
export const HOP_SIZE = 1_024;
export const FRAME_DURATION_SEC = HOP_SIZE / FINGERPRINT_SAMPLE_RATE;
export const INTRO_WINDOW_MAX_SEC = 600;
export const INTRO_WINDOW_MAX_FRACTION = 0.5;
export const CREDITS_WINDOW_MAX_SEC = 300;
export const MIN_AUDIO_SEGMENT_SEC = 15;
export const MAX_AUDIO_SEGMENT_SEC = 180;

const BAND_COUNT = 16;
const MIN_BAND_HZ = 200;
const MAX_BAND_HZ = 3_600;
const HASH_BITS = BAND_COUNT + (BAND_COUNT - 1); // 16 mean-relative + 15 adjacent-slope = 31 bits
const SILENCE_RMS_THRESHOLD = 0.0025;
const MIN_CHAPTER_DURATION_SEC = 3;
const MAX_CHAPTER_DURATION_FRACTION = 0.6;
const DEFAULT_MAX_HAMMING = 7;
const DEFAULT_MAX_GAP_FRAMES = 18; // ~2.3 seconds
const DEFAULT_MIN_AGREEMENT = 0.78;
const COARSE_STRIDE = 4;
const MAX_PEER_COMPARISONS = 6;
const SUBPROCESS_TIMEOUT_MS = 60_000;
const MAX_PCM_BYTES = 16 * 1024 * 1024; // 16 MiB (> 17 minutes of 8 kHz mono s16le)

const roundTime = (value: number): number => Math.round(value * 100) / 100;
const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

// ---- Chapter metadata detection ---------------------------------------------

const INTRO_TITLE_RE = /^(?:\d+\s*[.:)-]\s*)?(?:intro(?:duction)?|opening(?:\s+(?:credits|theme|title|titles|sequence))?|title\s+sequence|main\s+titles?|theme\s+song|op(?:\s*\d+)?)$/i;
const RECAP_TITLE_RE = /^(?:\d+\s*[.:)-]\s*)?(?:recap|previously(?:\s+on\b.*)?|last\s+time(?:\s+on\b.*)?|story\s+so\s+far)$/i;
const CREDITS_TITLE_RE = /^(?:\d+\s*[.:)-]\s*)?(?:(?:end(?:ing)?\s+)?credits?|outro|ending(?:\s+(?:theme|sequence|credits))?|closing(?:\s+(?:credits|theme))?|ed(?:\s*\d+)?)$/i;

export function classifyChapterTitle(title: string): MediaSegmentKind | null {
  const clean = title.trim();
  if (!clean) return null;
  if (RECAP_TITLE_RE.test(clean)) return "recap";
  if (INTRO_TITLE_RE.test(clean)) return "intro";
  if (CREDITS_TITLE_RE.test(clean)) return "credits";
  return null;
}

/** Parse raw `ffprobe -show_chapters -show_entries format=duration -of json` output. */
export function parseFfprobeChapters(rawJson: string): ChapterProbeOutput {
  let parsed: { chapters?: unknown; format?: { duration?: unknown } };
  try {
    parsed = JSON.parse(rawJson) as { chapters?: unknown; format?: { duration?: unknown } };
  } catch {
    return { durationSec: null, chapters: [] };
  }
  const rawDuration = Number(parsed.format?.duration);
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
  const rawChapters = Array.isArray(parsed.chapters) ? parsed.chapters : [];
  const chapters: RawChapter[] = [];
  for (const item of rawChapters) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { start_time?: unknown; end_time?: unknown; tags?: { title?: unknown } };
    const startSec = Number(rec.start_time);
    const endSec = Number(rec.end_time);
    const title = typeof rec.tags?.title === "string" ? rec.tags.title.trim() : "";
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || !title) continue;
    chapters.push({ startSec, endSec, title });
  }
  return { durationSec, chapters };
}

/** Convert probed chapters into clamped, validated, deduplicated media segments. */
export function detectChapterSegments(probe: ChapterProbeOutput): MediaSegment[] {
  const maxDuration = probe.durationSec && probe.durationSec > 0 ? probe.durationSec : null;
  const candidates: MediaSegment[] = [];

  for (const chapter of probe.chapters) {
    const kind = classifyChapterTitle(chapter.title);
    if (!kind) continue;
    if (!Number.isFinite(chapter.startSec) || !Number.isFinite(chapter.endSec)) continue;

    let startSec = Math.max(0, chapter.startSec);
    let endSec = chapter.endSec;
    if (maxDuration !== null) {
      startSec = Math.min(startSec, maxDuration);
      endSec = Math.min(endSec, maxDuration);
    }
    const span = endSec - startSec;
    if (span < MIN_CHAPTER_DURATION_SEC) continue;
    if (maxDuration !== null && span > maxDuration * MAX_CHAPTER_DURATION_FRACTION) continue;

    candidates.push({
      kind,
      startSec: roundTime(startSec),
      endSec: roundTime(endSec),
      source: "chapter",
      confidence: 0.95,
      label: chapter.title.trim(),
    });
  }

  return normalizeSegments(candidates);
}

/** Probe chapters from disk using ffprobe. Never throws; returns empty chapters on failure. */
export function probeMediaChapters(filePath: string, signal?: AbortSignal, command = "ffprobe"): Promise<ChapterProbeOutput> {
  return new Promise((resolve) => {
    execFile(
      command,
      ["-v", "error", "-show_chapters", "-show_entries", "format=duration", "-of", "json", filePath],
      { timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, signal },
      (error, stdout) => {
        if (error) {
          resolve({ durationSec: null, chapters: [] });
          return;
        }
        resolve(parseFfprobeChapters(String(stdout)));
      },
    );
  });
}

// ---- Radix-2 FFT & spectral-energy-band fingerprinting ----------------------

const HANN_WINDOW = (() => {
  const table = new Float64Array(FFT_SIZE);
  const denom = FFT_SIZE - 1;
  for (let i = 0; i < FFT_SIZE; i++) {
    table[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
  }
  return table;
})();

const BIT_REVERSE = (() => {
  const table = new Uint16Array(FFT_SIZE);
  const bits = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let rev = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    table[i] = rev;
  }
  return table;
})();

const FFT_COS = (() => {
  const table = new Float64Array(FFT_SIZE / 2);
  for (let i = 0; i < table.length; i++) table[i] = Math.cos((-2 * Math.PI * i) / FFT_SIZE);
  return table;
})();

const FFT_SIN = (() => {
  const table = new Float64Array(FFT_SIZE / 2);
  for (let i = 0; i < table.length; i++) table[i] = Math.sin((-2 * Math.PI * i) / FFT_SIZE);
  return table;
})();

function buildBandEdges(sampleRate: number): Int32Array {
  const edges = new Int32Array(BAND_COUNT + 1);
  const nyquist = sampleRate / 2;
  const minHz = Math.min(MIN_BAND_HZ, nyquist * 0.1);
  const maxHz = Math.min(MAX_BAND_HZ, nyquist * 0.9);
  const ratio = maxHz / minHz;
  const maxBin = FFT_SIZE / 2 - 1;
  for (let b = 0; b <= BAND_COUNT; b++) {
    const hz = minHz * Math.pow(ratio, b / BAND_COUNT);
    const bin = Math.max(1, Math.min(maxBin, Math.round((hz * FFT_SIZE) / sampleRate)));
    edges[b] = b > 0 ? Math.max(edges[b - 1]! + 1, bin) : bin;
  }
  return edges;
}

const DEFAULT_BAND_EDGES = buildBandEdges(FINGERPRINT_SAMPLE_RATE);

/** In-place iterative radix-2 Cooley-Tukey FFT on pre-sized FFT_SIZE buffers. */
function fftInPlace(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REVERSE[i]!;
    if (j > i) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k++) {
        const twiddle = k * step;
        const wr = FFT_COS[twiddle]!;
        const wi = FFT_SIN[twiddle]!;
        const even = start + k;
        const odd = even + half;
        const or = re[odd]!;
        const oi = im[odd]!;
        const pr = wr * or - wi * oi;
        const pi = wr * oi + wi * or;
        re[odd] = re[even]! - pr;
        im[odd] = im[even]! - pi;
        re[even] = re[even]! + pr;
        im[even] = im[even]! + pi;
      }
    }
  }
}

/**
 * Compute compact spectral-energy-band bit-hashes from mono signed 16-bit PCM.
 * Each active frame encodes 16 mean-relative band bits + 15 adjacent-band slope
 * bits (31 bits total), invariant to gain scaling while discriminating tones.
 */
export function computeAudioFingerprint(
  pcm: Int16Array,
  options: { readonly sampleRate?: number; readonly windowStartSec?: number } = {},
): AudioFingerprint {
  const sampleRate = options.sampleRate ?? FINGERPRINT_SAMPLE_RATE;
  const windowStartSec = options.windowStartSec ?? 0;
  const frameDurationSec = HOP_SIZE / sampleRate;
  const frameCount = pcm.length >= FFT_SIZE ? Math.floor((pcm.length - FFT_SIZE) / HOP_SIZE) + 1 : 0;
  const hashes = new Uint32Array(frameCount);
  const active = new Uint8Array(frameCount);
  if (frameCount === 0) {
    return { sampleRate, frameDurationSec, windowStartSec, hashes, active };
  }

  const edges = sampleRate === FINGERPRINT_SAMPLE_RATE ? DEFAULT_BAND_EDGES : buildBandEdges(sampleRate);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const bands = new Float64Array(BAND_COUNT);

  for (let frame = 0; frame < frameCount; frame++) {
    const offset = frame * HOP_SIZE;
    let sumSq = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const sample = pcm[offset + i]! / 32_768;
      sumSq += sample * sample;
      re[i] = sample * HANN_WINDOW[i]!;
      im[i] = 0;
    }
    const rms = Math.sqrt(sumSq / FFT_SIZE);
    if (rms < SILENCE_RMS_THRESHOLD) continue;

    fftInPlace(re, im);

    let meanLogEnergy = 0;
    for (let b = 0; b < BAND_COUNT; b++) {
      const from = edges[b]!;
      const to = edges[b + 1]!;
      let energy = 0;
      for (let bin = from; bin < to; bin++) {
        const rv = re[bin]!;
        const iv = im[bin]!;
        energy += rv * rv + iv * iv;
      }
      const avgEnergy = energy / Math.max(1, to - from);
      const logEnergy = Math.log1p(avgEnergy);
      bands[b] = logEnergy;
      meanLogEnergy += logEnergy;
    }
    meanLogEnergy /= BAND_COUNT;

    let bits = 0;
    for (let b = 0; b < BAND_COUNT; b++) {
      if (bands[b]! > meanLogEnergy) bits |= 1 << b;
    }
    for (let b = 0; b < BAND_COUNT - 1; b++) {
      if (bands[b]! > bands[b + 1]!) bits |= 1 << (BAND_COUNT + b);
    }

    hashes[frame] = bits >>> 0;
    active[frame] = 1;
  }

  return { sampleRate, frameDurationSec, windowStartSec, hashes, active };
}

/** Fast 32-bit Hamming weight (SWAR popcount). */
function popcount32(value: number): number {
  let x = value >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Find the strongest contiguous matching audio span between two episode windows.
 * Uses coarse lag histogram voting followed by full-resolution diagonal gap-bridging.
 */
export function matchAudioFingerprints(
  fpA: AudioFingerprint,
  fpB: AudioFingerprint,
  options: AudioMatchOptions = {},
): AudioSpanMatch | null {
  const frameSec = fpA.frameDurationSec;
  if (Math.abs(frameSec - fpB.frameDurationSec) > 1e-6) return null;

  const minDurationSec = options.minDurationSec ?? MIN_AUDIO_SEGMENT_SEC;
  const maxDurationSec = options.maxDurationSec ?? MAX_AUDIO_SEGMENT_SEC;
  const maxHamming = options.maxHammingDistance ?? DEFAULT_MAX_HAMMING;
  const maxGapFrames = options.maxGapFrames ?? DEFAULT_MAX_GAP_FRAMES;
  const minAgreement = options.minAgreement ?? DEFAULT_MIN_AGREEMENT;

  const minFrames = Math.ceil(minDurationSec / frameSec);
  const maxFrames = Math.floor(maxDurationSec / frameSec);
  const lenA = fpA.hashes.length;
  const lenB = fpB.hashes.length;
  if (lenA < minFrames || lenB < minFrames) return null;

  // Step 1: coarse lag histogram voting (delta = j - i shifted by lenA).
  const offsetBase = lenA;
  const votes = new Uint16Array(lenA + lenB + 1);
  const coarseMinVotes = Math.max(3, Math.floor(minFrames / (COARSE_STRIDE * 2)));

  for (let i = 0; i < lenA; i += COARSE_STRIDE) {
    if (!fpA.active[i]) continue;
    const hA = fpA.hashes[i]!;
    for (let j = 0; j < lenB; j += COARSE_STRIDE) {
      if (!fpB.active[j]) continue;
      if (popcount32(hA ^ fpB.hashes[j]!) <= maxHamming) {
        votes[j - i + offsetBase] = Math.min(0xffff, votes[j - i + offsetBase]! + 1);
      }
    }
  }

  // Collect top candidate lags (including +/- 2 fine alignment offsets around each coarse peak).
  const peaks: Array<{ lag: number; score: number }> = [];
  for (let idx = 0; idx < votes.length; idx++) {
    const score = votes[idx]!;
    if (score >= coarseMinVotes) peaks.push({ lag: idx - offsetBase, score });
  }
  if (peaks.length === 0) return null;
  peaks.sort((a, b) => b.score - a.score);

  const candidateLags = new Set<number>();
  for (const peak of peaks) {
    if (candidateLags.size >= 40) break;
    for (let shift = -2; shift <= 2; shift++) {
      candidateLags.add(peak.lag + shift);
    }
  }

  // Step 2: full-resolution diagonal X-drop local alignment with gap bridging.
  // Tracking the peak cumulative score locks boundaries tightly to the true
  // theme edges so stray accidental frame matches after an intro cannot drag
  // the end timestamp outward, while genuine brief internal gaps still bridge.
  const mismatchPenalty = 1.5;
  const maxScoreDrop = maxGapFrames * mismatchPenalty;
  let best: AudioSpanMatch | null = null;
  let bestScore = 0;

  for (const lag of candidateLags) {
    const startI = Math.max(0, -lag);
    const endI = Math.min(lenA, lenB - lag);
    if (endI - startI < minFrames) continue;

    let runStart = -1;
    let peakEnd = -1;
    let gap = 0;
    let curScore = 0;
    let peakScore = 0;
    let matchedCount = 0;
    let bitAgreementSum = 0;
    let distinctHashes = 0;
    let lastHash = 0xffffffff;
    let peakMatched = 0;
    let peakAgreementSum = 0;
    let peakDistinct = 0;

    const finalizeRun = () => {
      if (runStart < 0 || peakEnd < runStart) return;
      const spanFrames = peakEnd - runStart + 1;
      if (spanFrames < minFrames || spanFrames > maxFrames) return;
      if (peakMatched < minFrames * 0.7) return;
      const avgAgreement = peakAgreementSum / peakMatched;
      const density = peakMatched / spanFrames;
      if (avgAgreement < minAgreement || density < 0.72) return;
      // Reject flat constant-spectrum runs (e.g. steady hum/buzz).
      if (peakDistinct < Math.min(4, Math.floor(peakMatched / 8))) return;

      const confidence = roundTime(clamp01(avgAgreement * 0.7 + density * 0.3));
      const score = peakMatched * confidence;
      if (score > bestScore) {
        bestScore = score;
        const aStart = fpA.windowStartSec + runStart * frameSec;
        const aEnd = fpA.windowStartSec + (peakEnd + 1) * frameSec;
        const bStart = fpB.windowStartSec + (runStart + lag) * frameSec;
        const bEnd = fpB.windowStartSec + (peakEnd + lag + 1) * frameSec;
        best = {
          episodeAStartSec: roundTime(aStart),
          episodeAEndSec: roundTime(aEnd),
          episodeBStartSec: roundTime(bStart),
          episodeBEndSec: roundTime(bEnd),
          confidence,
          matchedFrames: peakMatched,
        };
      }
    };

    for (let i = startI; i < endI; i++) {
      const j = i + lag;
      const bothActive = fpA.active[i] === 1 && fpB.active[j] === 1;
      const dist = bothActive ? popcount32(fpA.hashes[i]! ^ fpB.hashes[j]!) : HASH_BITS;
      if (bothActive && dist <= maxHamming) {
        if (runStart < 0) {
          runStart = i;
          peakEnd = i;
          curScore = 0;
          peakScore = 0;
          matchedCount = 0;
          bitAgreementSum = 0;
          distinctHashes = 0;
          lastHash = 0xffffffff;
          peakMatched = 0;
          peakAgreementSum = 0;
          peakDistinct = 0;
        }
        curScore += 1;
        gap = 0;
        matchedCount += 1;
        bitAgreementSum += 1 - dist / HASH_BITS;
        const currentHash = fpA.hashes[i]!;
        if (currentHash !== lastHash) {
          distinctHashes += 1;
          lastHash = currentHash;
        }
        if (curScore >= peakScore) {
          peakScore = curScore;
          peakEnd = i;
          peakMatched = matchedCount;
          peakAgreementSum = bitAgreementSum;
          peakDistinct = distinctHashes;
        }
      } else if (runStart >= 0) {
        curScore -= mismatchPenalty;
        gap += 1;
        if (curScore <= 0 || gap > maxGapFrames || peakScore - curScore > maxScoreDrop) {
          finalizeRun();
          runStart = -1;
          peakEnd = -1;
          curScore = 0;
          peakScore = 0;
          gap = 0;
        }
      }
    }
    finalizeRun();
  }

  return best;
}

/** Extract mono s16le PCM from a media window via FFmpeg. */
export function extractAudioWindowPcm(
  request: AudioWindowRequest,
  ffmpegCommand = configuredFfmpegCommand(),
): Promise<Int16Array> {
  return new Promise((resolve, reject) => {
    const args = [
      "-v", "error",
      "-ss", String(Math.max(0, request.startSec)),
      "-t", String(Math.max(0, request.durationSec)),
      "-i", request.filePath,
      "-vn", "-sn", "-dn",
      "-ac", "1",
      "-ar", String(request.sampleRate),
      "-f", "s16le",
      "pipe:1",
    ];
    execFile(
      ffmpegCommand,
      args,
      { encoding: "buffer", maxBuffer: MAX_PCM_BYTES, timeout: SUBPROCESS_TIMEOUT_MS, signal: request.signal },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
        const samples = Math.floor(buf.byteLength / 2);
        const out = new Int16Array(samples);
        for (let i = 0; i < samples; i++) {
          out[i] = buf.readInt16LE(i * 2);
        }
        resolve(out);
      },
    );
  });
}

// ---- Multi-episode consensus & window planning ------------------------------

export function introWindowFor(durationSec: number | null): { readonly startSec: number; readonly durationSec: number } {
  if (!durationSec || durationSec <= 0) return { startSec: 0, durationSec: INTRO_WINDOW_MAX_SEC };
  return { startSec: 0, durationSec: Math.min(INTRO_WINDOW_MAX_SEC, durationSec * INTRO_WINDOW_MAX_FRACTION) };
}

export function creditsWindowFor(durationSec: number | null): { readonly startSec: number; readonly durationSec: number } | null {
  if (!durationSec || durationSec < MIN_AUDIO_SEGMENT_SEC * 2) return null;
  const windowLen = Math.min(CREDITS_WINDOW_MAX_SEC, durationSec * 0.5);
  return { startSec: Math.max(0, durationSec - windowLen), durationSec: windowLen };
}

interface EpisodeConsensusCandidate {
  readonly startSec: number;
  readonly endSec: number;
  readonly confidence: number;
  readonly durationSec: number;
}

/**
 * Given per-episode audio fingerprints for a season window (intro or credits),
 * compare episodes against peers and return the best consensus segment per episode.
 */
export function matchSeasonFingerprints(
  episodes: readonly { readonly mediaItemId: string; readonly fingerprint: AudioFingerprint }[],
  kind: "intro" | "credits",
  options: AudioMatchOptions = {},
): Map<string, MediaSegment> {
  const result = new Map<string, MediaSegment>();
  if (episodes.length < 2) return result;

  const perEpisode = new Map<string, EpisodeConsensusCandidate[]>();
  for (const ep of episodes) perEpisode.set(ep.mediaItemId, []);

  // Compare each episode against a bounded set of peers so large seasons stay O(N).
  for (let i = 0; i < episodes.length; i++) {
    const epA = episodes[i]!;
    const peerLimit = Math.min(episodes.length, i + 1 + MAX_PEER_COMPARISONS);
    for (let j = i + 1; j < peerLimit; j++) {
      const epB = episodes[j]!;
      const match = matchAudioFingerprints(epA.fingerprint, epB.fingerprint, options);
      if (!match) continue;
      perEpisode.get(epA.mediaItemId)!.push({
        startSec: match.episodeAStartSec,
        endSec: match.episodeAEndSec,
        confidence: match.confidence,
        durationSec: match.episodeAEndSec - match.episodeAStartSec,
      });
      perEpisode.get(epB.mediaItemId)!.push({
        startSec: match.episodeBStartSec,
        endSec: match.episodeBEndSec,
        confidence: match.confidence,
        durationSec: match.episodeBEndSec - match.episodeBStartSec,
      });
    }
  }

  for (const ep of episodes) {
    const hits = perEpisode.get(ep.mediaItemId)!;
    if (hits.length === 0) continue;

    // Group overlapping peer hits for this episode and select the cluster with
    // the strongest combined peer support.
    let bestCluster: EpisodeConsensusCandidate[] = [];
    let bestClusterWeight = 0;

    for (const seed of hits) {
      const cluster = hits.filter((other) => {
        const overlap = Math.min(seed.endSec, other.endSec) - Math.max(seed.startSec, other.startSec);
        return overlap >= Math.min(seed.durationSec, other.durationSec) * 0.5;
      });
      const weight = cluster.reduce((sum, item) => sum + item.confidence * item.durationSec, 0);
      if (weight > bestClusterWeight) {
        bestClusterWeight = weight;
        bestCluster = cluster;
      }
    }

    if (bestCluster.length === 0) continue;
    const sortedStarts = bestCluster.map((item) => item.startSec).sort((a, b) => a - b);
    const sortedEnds = bestCluster.map((item) => item.endSec).sort((a, b) => a - b);
    const medianStart = sortedStarts[Math.floor(sortedStarts.length / 2)]!;
    const medianEnd = sortedEnds[Math.floor(sortedEnds.length / 2)]!;
    if (medianEnd - medianStart < (options.minDurationSec ?? MIN_AUDIO_SEGMENT_SEC)) continue;

    const avgConfidence = bestCluster.reduce((sum, item) => sum + item.confidence, 0) / bestCluster.length;
    result.set(ep.mediaItemId, {
      kind,
      startSec: roundTime(medianStart),
      endSec: roundTime(medianEnd),
      source: "audio_match",
      confidence: roundTime(clamp01(avgConfidence)),
    });
  }

  return result;
}

/** Deduplicate overlapping segments of the same kind (higher confidence wins) and sort by startSec. */
export function normalizeSegments(segments: readonly MediaSegment[]): MediaSegment[] {
  const valid = segments
    .filter((seg) => Number.isFinite(seg.startSec) && Number.isFinite(seg.endSec) && seg.endSec > seg.startSec && seg.startSec >= 0)
    .sort((a, b) => b.confidence - a.confidence || (b.endSec - b.startSec) - (a.endSec - a.startSec));

  const kept: MediaSegment[] = [];
  for (const seg of valid) {
    const overlapsSameKind = kept.some((other) =>
      other.kind === seg.kind && Math.min(other.endSec, seg.endSec) - Math.max(other.startSec, seg.startSec) > 0);
    if (!overlapsSameKind) kept.push(seg);
  }
  return kept.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
}

// ---- Durable store & on-demand analysis orchestrator ------------------------

export function fingerprintsMatch(a: MediaFileFingerprint, b: MediaFileFingerprint): boolean {
  return a.sizeBytes === b.sizeBytes && a.mtimeMs === b.mtimeMs;
}

export interface MediaSegmentServiceOptions {
  readonly probeChapters?: ChapterProbeRunner;
  readonly extractPcm?: AudioPcmExtractor;
  readonly audioMatchOptions?: AudioMatchOptions;
  readonly now?: () => Date;
}

export interface AnalyzeSeasonOptions {
  readonly force?: boolean;
  readonly includeCredits?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * On-demand media segment store and analyzer backed by PluginDocumentStore.
 * Never scans media files automatically in the background (respects idle disk sleep).
 */
export class MediaSegmentStore {
  readonly #store: PluginDocumentStore;
  readonly #probeChapters: ChapterProbeRunner;
  readonly #extractPcm: AudioPcmExtractor;
  readonly #audioMatchOptions: AudioMatchOptions;
  readonly #now: () => Date;

  constructor(db: Kysely<Db>, options: MediaSegmentServiceOptions = {}) {
    this.#store = new PluginDocumentStore(db);
    this.#probeChapters = options.probeChapters ?? ((filePath, signal) => probeMediaChapters(filePath, signal));
    this.#extractPcm = options.extractPcm ?? ((req) => extractAudioWindowPcm(req));
    this.#audioMatchOptions = options.audioMatchOptions ?? {};
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * Read cached segments for a media item. When `currentFingerprint` is passed
   * and differs from the stored file size or mtime, returns null so callers
   * know the file was replaced and must be re-analyzed on demand.
   */
  async get(mediaItemId: string, currentFingerprint?: MediaFileFingerprint): Promise<MediaSegmentRecord | null> {
    const entry = await this.#store.get(OWNER, mediaItemId);
    if (!entry) return null;
    const doc = entry.doc as Partial<MediaSegmentRecord>;
    if (
      doc.mediaItemId !== mediaItemId
      || !doc.fingerprint
      || typeof doc.fingerprint.sizeBytes !== "number"
      || typeof doc.fingerprint.mtimeMs !== "number"
      || !Array.isArray(doc.segments)
    ) {
      return null;
    }
    if (currentFingerprint && !fingerprintsMatch(doc.fingerprint, currentFingerprint)) {
      return null;
    }
    return doc as MediaSegmentRecord;
  }

  async put(record: MediaSegmentRecord): Promise<void> {
    await this.#store.put(OWNER, record.mediaItemId, {
      ...record,
      segments: normalizeSegments(record.segments),
    } satisfies MediaSegmentRecord);
  }

  async delete(mediaItemId: string): Promise<void> {
    await this.#store.delete(OWNER, mediaItemId);
  }

  /**
   * Fast path for a single episode: check cache, then parse ffprobe chapters
   * with zero audio decoding.
   */
  async analyzeEpisodeChapters(
    episode: MediaEpisodeInput,
    options: { readonly force?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<MediaSegmentRecord> {
    if (!options.force) {
      const cached = await this.get(episode.mediaItemId, episode.fingerprint);
      if (cached) return cached;
    }
    const probe = await this.#probeChapters(episode.filePath, options.signal);
    const durationSec = probe.durationSec ?? episode.durationSec ?? null;
    const segments = detectChapterSegments({ durationSec, chapters: probe.chapters });
    const record: MediaSegmentRecord = {
      mediaItemId: episode.mediaItemId,
      fingerprint: episode.fingerprint,
      durationSec,
      segments,
      analyzedAt: this.#now().toISOString(),
    };
    await this.put(record);
    return record;
  }

  /**
   * On-demand season analysis:
   *  1. Returns cached records immediately for episodes whose file fingerprint matches.
   *  2. Probes chapters first (zero audio decode).
   *  3. Runs cross-episode audio matching for episodes missing intro (or credits)
   *     when at least two episodes are available.
   */
  async analyzeSeason(
    episodes: readonly MediaEpisodeInput[],
    options: AnalyzeSeasonOptions = {},
  ): Promise<MediaSegmentRecord[]> {
    if (episodes.length === 0) return [];
    const includeCredits = options.includeCredits ?? true;

    const cachedById = new Map<string, MediaSegmentRecord>();
    const pending: MediaEpisodeInput[] = [];
    for (const ep of episodes) {
      const cached = options.force ? null : await this.get(ep.mediaItemId, ep.fingerprint);
      if (cached) cachedById.set(ep.mediaItemId, cached);
      else pending.push(ep);
    }

    if (pending.length === 0) {
      return episodes.map((ep) => cachedById.get(ep.mediaItemId)!);
    }

    // Step 1: fast chapter pass for all uncached episodes.
    const chapterSegmentsById = new Map<string, MediaSegment[]>();
    const durationById = new Map<string, number | null>();

    for (const ep of episodes) {
      const cached = cachedById.get(ep.mediaItemId);
      if (cached) {
        chapterSegmentsById.set(ep.mediaItemId, [...cached.segments]);
        durationById.set(ep.mediaItemId, cached.durationSec ?? ep.durationSec ?? null);
        continue;
      }
      const probe = await this.#probeChapters(ep.filePath, options.signal);
      const durationSec = probe.durationSec ?? ep.durationSec ?? null;
      durationById.set(ep.mediaItemId, durationSec);
      chapterSegmentsById.set(ep.mediaItemId, detectChapterSegments({ durationSec, chapters: probe.chapters }));
    }

    // Step 2: cross-episode audio matching only when >= 2 episodes exist and at
    // least one uncached episode is missing an intro or credits segment.
    const needsIntroAudio = episodes.length >= 2 && pending.some(
      (ep) => !(chapterSegmentsById.get(ep.mediaItemId)?.some((seg) => seg.kind === "intro")),
    );
    const needsCreditsAudio = includeCredits && episodes.length >= 2 && pending.some(
      (ep) => !(chapterSegmentsById.get(ep.mediaItemId)?.some((seg) => seg.kind === "credits")),
    );

    const introAudioMatches = new Map<string, MediaSegment>();
    const creditsAudioMatches = new Map<string, MediaSegment>();

    if (needsIntroAudio) {
      const introFps: Array<{ mediaItemId: string; fingerprint: AudioFingerprint }> = [];
      for (const ep of episodes) {
        const win = introWindowFor(durationById.get(ep.mediaItemId) ?? null);
        if (win.durationSec < (this.#audioMatchOptions.minDurationSec ?? MIN_AUDIO_SEGMENT_SEC)) continue;
        try {
          const pcm = await this.#extractPcm({
            filePath: ep.filePath,
            startSec: win.startSec,
            durationSec: win.durationSec,
            sampleRate: FINGERPRINT_SAMPLE_RATE,
            signal: options.signal,
          });
          introFps.push({
            mediaItemId: ep.mediaItemId,
            fingerprint: computeAudioFingerprint(pcm, { sampleRate: FINGERPRINT_SAMPLE_RATE, windowStartSec: win.startSec }),
          });
        } catch {
          // One unreadable episode must not fail the rest of the season.
        }
      }
      for (const [id, seg] of matchSeasonFingerprints(introFps, "intro", this.#audioMatchOptions)) {
        introAudioMatches.set(id, seg);
      }
    }

    if (needsCreditsAudio) {
      const creditsFps: Array<{ mediaItemId: string; fingerprint: AudioFingerprint }> = [];
      for (const ep of episodes) {
        const win = creditsWindowFor(durationById.get(ep.mediaItemId) ?? null);
        if (!win) continue;
        try {
          const pcm = await this.#extractPcm({
            filePath: ep.filePath,
            startSec: win.startSec,
            durationSec: win.durationSec,
            sampleRate: FINGERPRINT_SAMPLE_RATE,
            signal: options.signal,
          });
          creditsFps.push({
            mediaItemId: ep.mediaItemId,
            fingerprint: computeAudioFingerprint(pcm, { sampleRate: FINGERPRINT_SAMPLE_RATE, windowStartSec: win.startSec }),
          });
        } catch {
          // One unreadable episode must not fail the rest of the season.
        }
      }
      for (const [id, seg] of matchSeasonFingerprints(creditsFps, "credits", this.#audioMatchOptions)) {
        creditsAudioMatches.set(id, seg);
      }
    }

    const analyzedAt = this.#now().toISOString();
    const results: MediaSegmentRecord[] = [];
    for (const ep of episodes) {
      const cached = cachedById.get(ep.mediaItemId);
      if (cached) {
        results.push(cached);
        continue;
      }
      const combined: MediaSegment[] = [...(chapterSegmentsById.get(ep.mediaItemId) ?? [])];
      if (!combined.some((seg) => seg.kind === "intro")) {
        const intro = introAudioMatches.get(ep.mediaItemId);
        if (intro) combined.push(intro);
      }
      if (includeCredits && !combined.some((seg) => seg.kind === "credits")) {
        const credits = creditsAudioMatches.get(ep.mediaItemId);
        if (credits) combined.push(credits);
      }
      const record: MediaSegmentRecord = {
        mediaItemId: ep.mediaItemId,
        fingerprint: ep.fingerprint,
        durationSec: durationById.get(ep.mediaItemId) ?? null,
        segments: normalizeSegments(combined),
        analyzedAt,
      };
      await this.put(record);
      results.push(record);
    }

    return results;
  }
}
