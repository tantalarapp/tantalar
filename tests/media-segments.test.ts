/**
 * Skip intro, recap, and credits detection: chapter metadata parsing,
 * cross-episode spectral audio matching, and fingerprint-invalidated persistence.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import type {
  MediaFileFingerprint as ContractFingerprint,
  MediaSegment as ContractSegment,
  MediaSegmentRecord as ContractRecord,
} from "../packages/contracts/src/media-segments.js";
import {
  FINGERPRINT_SAMPLE_RATE,
  MediaSegmentStore,
  classifyChapterTitle,
  computeAudioFingerprint,
  detectChapterSegments,
  matchAudioFingerprints,
  parseFfprobeChapters,
  type AudioWindowRequest,
  type ChapterProbeOutput,
  type MediaEpisodeInput,
  type MediaSegmentRecord,
} from "../apps/server/src/media-segments.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

/** Deterministic PRNG for invented synthetic audio signals. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Synthesize a multi-chord musical phrase with rich spectral variation over time. */
function synthesizeTheme(durationSec: number, seed: number, gain = 0.55): Int16Array {
  const sampleCount = Math.floor(durationSec * FINGERPRINT_SAMPLE_RATE);
  const out = new Int16Array(sampleCount);
  const rand = mulberry32(seed);
  // 16 distinct 3-note chords stepped every 0.5 seconds for realistic spectral variation.
  const chordStepSamples = Math.floor(0.5 * FINGERPRINT_SAMPLE_RATE);
  const chordCount = Math.ceil(sampleCount / chordStepSamples);
  const chords: Array<[number, number, number]> = [];
  for (let c = 0; c < chordCount; c++) {
    const f1 = 260 + rand() * 520;
    const f2 = 850 + rand() * 900;
    const f3 = 1_850 + rand() * 1_400;
    chords.push([f1, f2, f3]);
  }
  for (let i = 0; i < sampleCount; i++) {
    const t = i / FINGERPRINT_SAMPLE_RATE;
    const [f1, f2, f3] = chords[Math.floor(i / chordStepSamples)]!;
    const env = 0.8 + 0.2 * Math.sin(2 * Math.PI * 2.5 * t);
    const val = (
      0.45 * Math.sin(2 * Math.PI * f1 * t)
      + 0.35 * Math.sin(2 * Math.PI * f2 * t)
      + 0.2 * Math.sin(2 * Math.PI * f3 * t)
    ) * gain * env;
    out[i] = Math.max(-32_767, Math.min(32_767, Math.round(val * 32_767)));
  }
  return out;
}

/** Synthesize unique episode audio and splice optional shared theme segments at exact offsets. */
function buildEpisodePcm(
  durationSec: number,
  episodeSeed: number,
  splices: readonly { readonly atSec: number; readonly clip: Int16Array; readonly noiseLevel?: number; readonly gainScale?: number }[],
): Int16Array {
  const base = synthesizeTheme(durationSec, episodeSeed, 0.45);
  const noiseRand = mulberry32(episodeSeed + 99_991);
  for (const splice of splices) {
    const startIdx = Math.floor(splice.atSec * FINGERPRINT_SAMPLE_RATE);
    const scale = splice.gainScale ?? 1;
    const noise = splice.noiseLevel ?? 0;
    for (let i = 0; i < splice.clip.length && startIdx + i < base.length; i++) {
      const n = noise > 0 ? (noiseRand() * 2 - 1) * noise * 32_767 : 0;
      const sample = Math.round(splice.clip[i]! * scale + n);
      base[startIdx + i] = Math.max(-32_767, Math.min(32_767, sample));
    }
  }
  return base;
}

let db: Kysely<Db>;

beforeEach(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-segments-")), "t.db") });
  await migrate(db);
});

afterEach(() => db.destroy());
afterAll(cleanupTempDirectories);

describe("chapter metadata detection", () => {
  it("classifies standard intro, opening, recap, credits, and outro chapter titles", () => {
    expect(classifyChapterTitle("Intro")).toBe("intro");
    expect(classifyChapterTitle("01. Opening Credits")).toBe("intro");
    expect(classifyChapterTitle("2 - Title Sequence")).toBe("intro");
    expect(classifyChapterTitle("OP 1")).toBe("intro");
    expect(classifyChapterTitle("Recap")).toBe("recap");
    expect(classifyChapterTitle("Previously on Aurora")).toBe("recap");
    expect(classifyChapterTitle("End Credits")).toBe("credits");
    expect(classifyChapterTitle("Outro")).toBe("credits");
    expect(classifyChapterTitle("ED")).toBe("credits");
    expect(classifyChapterTitle("Act I")).toBeNull();
    expect(classifyChapterTitle("Chapter 4")).toBeNull();
  });

  it("parses ffprobe JSON and clamps or discards invalid and out-of-bounds chapters", () => {
    const probe = parseFfprobeChapters(JSON.stringify({
      format: { duration: "1800.0" },
      chapters: [
        { start_time: "-5.0", end_time: "32.5", tags: { title: "Previously On" } },
        { start_time: "32.5", end_time: "115.25", tags: { title: "Opening Theme" } },
        { start_time: "120.0", end_time: "121.5", tags: { title: "Intro" } }, // too short (< 3s)
        { start_time: "0.0", end_time: "1500.0", tags: { title: "Opening" } }, // absurd (> 60% of duration)
        { start_time: "1710.0", end_time: "1845.0", tags: { title: "End Credits" } }, // clamped to 1800
        { start_time: "500.0", end_time: "450.0", tags: { title: "Outro" } }, // inverted bounds
        { start_time: "200.0", end_time: "900.0", tags: { title: "Main Story" } }, // non-segment
      ],
    }));

    const segments = detectChapterSegments(probe);
    expect(segments).toEqual([
      { kind: "recap", startSec: 0, endSec: 32.5, source: "chapter", confidence: 0.95, label: "Previously On" },
      { kind: "intro", startSec: 32.5, endSec: 115.25, source: "chapter", confidence: 0.95, label: "Opening Theme" },
      { kind: "credits", startSec: 1710, endSec: 1800, source: "chapter", confidence: 0.95, label: "End Credits" },
    ]);

    // Verify structural alignment with contracts types.
    const contractCheck: readonly ContractSegment[] = segments;
    expect(contractCheck).toHaveLength(3);
  });

  it("handles malformed ffprobe JSON safely", () => {
    expect(parseFfprobeChapters("not-json")).toEqual({ durationSec: null, chapters: [] });
  });
});

describe("cross-episode spectral audio matching", () => {
  it("finds a shared intro placed at different cold-open offsets across episodes, tolerant to gain and noise", () => {
    const sharedIntro = synthesizeTheme(24, 101);
    const ep1Pcm = buildEpisodePcm(90, 201, [{ atSec: 15, clip: sharedIntro, gainScale: 1.0 }]);
    const ep2Pcm = buildEpisodePcm(90, 202, [{ atSec: 45, clip: sharedIntro, gainScale: 0.72, noiseLevel: 0.03 }]);

    const fp1 = computeAudioFingerprint(ep1Pcm);
    const fp2 = computeAudioFingerprint(ep2Pcm);
    const match = matchAudioFingerprints(fp1, fp2);

    expect(match).not.toBeNull();
    expect(match!.episodeAStartSec).toBeGreaterThanOrEqual(14);
    expect(match!.episodeAStartSec).toBeLessThanOrEqual(16);
    expect(match!.episodeAEndSec).toBeGreaterThanOrEqual(38);
    expect(match!.episodeAEndSec).toBeLessThanOrEqual(40);
    expect(match!.episodeBStartSec).toBeGreaterThanOrEqual(44);
    expect(match!.episodeBStartSec).toBeLessThanOrEqual(46);
    expect(match!.episodeBEndSec).toBeGreaterThanOrEqual(68);
    expect(match!.episodeBEndSec).toBeLessThanOrEqual(70);
    expect(match!.confidence).toBeGreaterThan(0.8);
  });

  it("returns null for episodes with unrelated audio or silence", () => {
    const epA = computeAudioFingerprint(synthesizeTheme(80, 301));
    const epB = computeAudioFingerprint(synthesizeTheme(80, 302));
    expect(matchAudioFingerprints(epA, epB)).toBeNull();

    const silentA = computeAudioFingerprint(new Int16Array(60 * FINGERPRINT_SAMPLE_RATE));
    const silentB = computeAudioFingerprint(new Int16Array(60 * FINGERPRINT_SAMPLE_RATE));
    expect(matchAudioFingerprints(silentA, silentB)).toBeNull();
  });
});

describe("MediaSegmentStore persistence, season analysis, and invalidation", () => {
  it("analyzes a 3-episode season with shared intro at 0:15, 0:45, 0:05 and shared credits, then caches and invalidates on file change", async () => {
    const durationSec = 240; // 4-minute synthetic episodes -> intro window 0..120s, credits window 120..240s
    const sharedIntro = synthesizeTheme(22, 501);
    const sharedCredits = synthesizeTheme(20, 601);

    const pcmByFile = new Map<string, Int16Array>([
      ["/media/series/aurora/s01e01.mkv", buildEpisodePcm(durationSec, 701, [
        { atSec: 15, clip: sharedIntro },
        { atSec: 215, clip: sharedCredits },
      ])],
      ["/media/series/aurora/s01e02.mkv", buildEpisodePcm(durationSec, 702, [
        { atSec: 45, clip: sharedIntro, gainScale: 0.8, noiseLevel: 0.025 },
        { atSec: 210, clip: sharedCredits, gainScale: 0.9, noiseLevel: 0.02 },
      ])],
      ["/media/series/aurora/s01e03.mkv", buildEpisodePcm(durationSec, 703, [
        { atSec: 5, clip: sharedIntro, gainScale: 1.1, noiseLevel: 0.02 },
        { atSec: 218, clip: sharedCredits },
      ])],
    ]);

    const probeChapters = vi.fn(async (): Promise<ChapterProbeOutput> => ({ durationSec, chapters: [] }));
    const extractPcm = vi.fn(async (req: AudioWindowRequest): Promise<Int16Array> => {
      const full = pcmByFile.get(req.filePath)!;
      const start = Math.floor(req.startSec * req.sampleRate);
      const count = Math.floor(req.durationSec * req.sampleRate);
      return full.subarray(start, Math.min(full.length, start + count));
    });

    const store = new MediaSegmentStore(db, {
      probeChapters,
      extractPcm,
      now: () => new Date("2026-12-31T02:00:00.000Z"),
    });

    const episodes: MediaEpisodeInput[] = [
      { mediaItemId: "ep-01", filePath: "/media/series/aurora/s01e01.mkv", fingerprint: { sizeBytes: 1_000, mtimeMs: 10_000 }, durationSec },
      { mediaItemId: "ep-02", filePath: "/media/series/aurora/s01e02.mkv", fingerprint: { sizeBytes: 2_000, mtimeMs: 20_000 }, durationSec },
      { mediaItemId: "ep-03", filePath: "/media/series/aurora/s01e03.mkv", fingerprint: { sizeBytes: 3_000, mtimeMs: 30_000 }, durationSec },
    ];

    const records = await store.analyzeSeason(episodes);
    expect(records).toHaveLength(3);

    const expectBounds = (record: MediaSegmentRecord, kind: "intro" | "credits", startSec: number, endSec: number) => {
      const seg = record.segments.find((s) => s.kind === kind);
      expect(seg, `${record.mediaItemId} ${kind}`).toBeDefined();
      expect(seg!.source).toBe("audio_match");
      expect(seg!.startSec).toBeGreaterThanOrEqual(startSec - 1.5);
      expect(seg!.startSec).toBeLessThanOrEqual(startSec + 1.5);
      expect(seg!.endSec).toBeGreaterThanOrEqual(endSec - 1.5);
      expect(seg!.endSec).toBeLessThanOrEqual(endSec + 1.5);
    };

    expectBounds(records[0]!, "intro", 15, 37);
    expectBounds(records[1]!, "intro", 45, 67);
    expectBounds(records[2]!, "intro", 5, 27);
    expectBounds(records[0]!, "credits", 215, 235);
    expectBounds(records[1]!, "credits", 210, 230);
    expectBounds(records[2]!, "credits", 218, 238);

    // Verify stored contract compatibility & cache hit with zero disk probes.
    const cached: ContractRecord | null = await store.get("ep-01", episodes[0]!.fingerprint);
    expect(cached).toEqual(records[0]);

    probeChapters.mockClear();
    extractPcm.mockClear();
    const fromCache = await store.analyzeSeason(episodes);
    expect(fromCache).toEqual(records);
    expect(probeChapters).not.toHaveBeenCalled();
    expect(extractPcm).not.toHaveBeenCalled();

    // File replacement invalidates the cached record automatically.
    const replacedFingerprint: ContractFingerprint = { sizeBytes: 1_555, mtimeMs: 10_000 };
    expect(await store.get("ep-01", replacedFingerprint)).toBeNull();
    expect(await store.get("ep-01", { sizeBytes: 1_000, mtimeMs: 99_999 })).toBeNull();
  });

  it("uses chapter fast path without decoding audio when chapters already define intro and credits", async () => {
    const probeChapters = vi.fn(async (): Promise<ChapterProbeOutput> => ({
      durationSec: 1_800,
      chapters: [
        { startSec: 20, endSec: 85, title: "Intro" },
        { startSec: 1_720, endSec: 1_795, title: "End Credits" },
      ],
    }));
    const extractPcm = vi.fn(async () => new Int16Array(0));

    const store = new MediaSegmentStore(db, { probeChapters, extractPcm });
    const episodes: MediaEpisodeInput[] = [
      { mediaItemId: "ch-01", filePath: "/media/series/comet/s01e01.mkv", fingerprint: { sizeBytes: 500, mtimeMs: 1_000 }, durationSec: 1_800 },
      { mediaItemId: "ch-02", filePath: "/media/series/comet/s01e02.mkv", fingerprint: { sizeBytes: 600, mtimeMs: 2_000 }, durationSec: 1_800 },
    ];

    const records = await store.analyzeSeason(episodes);
    expect(records[0]!.segments.map((s) => [s.kind, s.source, s.startSec, s.endSec])).toEqual([
      ["intro", "chapter", 20, 85],
      ["credits", "chapter", 1_720, 1_795],
    ]);
    expect(extractPcm).not.toHaveBeenCalled();

    // Single-episode chapter check caches and avoids re-probing.
    probeChapters.mockClear();
    const single = await store.analyzeEpisodeChapters(episodes[0]!);
    expect(single.segments).toHaveLength(2);
    expect(probeChapters).not.toHaveBeenCalled();
  });

  it("stores empty segments for non-matching episodes without error", async () => {
    const durationSec = 140;
    const pcmByFile = new Map<string, Int16Array>([
      ["/media/series/drift/s01e01.mkv", synthesizeTheme(durationSec, 901)],
      ["/media/series/drift/s01e02.mkv", synthesizeTheme(durationSec, 902)],
    ]);
    const store = new MediaSegmentStore(db, {
      probeChapters: async () => ({ durationSec, chapters: [] }),
      extractPcm: async (req) => {
        const full = pcmByFile.get(req.filePath)!;
        const start = Math.floor(req.startSec * req.sampleRate);
        return full.subarray(start, Math.min(full.length, start + Math.floor(req.durationSec * req.sampleRate)));
      },
    });
    const records = await store.analyzeSeason([
      { mediaItemId: "nm-01", filePath: "/media/series/drift/s01e01.mkv", fingerprint: { sizeBytes: 100, mtimeMs: 1 }, durationSec },
      { mediaItemId: "nm-02", filePath: "/media/series/drift/s01e02.mkv", fingerprint: { sizeBytes: 200, mtimeMs: 2 }, durationSec },
    ]);
    expect(records.map((r) => r.segments)).toEqual([[], []]);
  });
});
