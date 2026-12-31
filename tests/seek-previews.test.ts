/** Unit and filesystem cache tests for on-demand seek-bar preview sprites. */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSeekPreviewCues,
  buildSeekPreviewFfmpegArgs,
  chooseSeekPreviewInterval,
  formatSeekPreviewVtt,
  safeSeekPreviewDirName,
  SeekPreviewService,
  spriteFileName,
  type SeekPreviewFfmpegInput,
} from "../apps/server/src/seek-previews.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

afterEach(cleanupTempDirectories);

function fakeJpeg(bytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(16, bytes), 0x42);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return buf;
}

async function writeFakeSprites(input: SeekPreviewFfmpegInput, count: number, bytesEach = 2_048): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await writeFile(join(input.outputDir, spriteFileName(i)), fakeJpeg(bytesEach));
  }
}

describe("seek preview math and formatting", () => {
  it("chooses adaptive intervals based on video duration", () => {
    expect(chooseSeekPreviewInterval(60)).toBe(5);
    expect(chooseSeekPreviewInterval(14 * 60 + 59)).toBe(5);
    expect(chooseSeekPreviewInterval(15 * 60)).toBe(10);
    expect(chooseSeekPreviewInterval(120 * 60)).toBe(10);
    expect(chooseSeekPreviewInterval(150 * 60)).toBe(10);
    expect(chooseSeekPreviewInterval(150 * 60 + 1)).toBe(15);
    expect(() => chooseSeekPreviewInterval(0)).toThrow(/positive/);
    expect(() => chooseSeekPreviewInterval(-5)).toThrow(/positive/);
  });

  it("computes multi-sprite tile coordinates accurately across grid boundaries", () => {
    // 255 s at 10 s interval => 26 cues => 2 sprites on a 5x5 grid.
    const { cues, spriteCount } = buildSeekPreviewCues(255, 10, {
      tileWidth: 160,
      tileHeight: 90,
      columns: 5,
      rows: 5,
    });
    expect(spriteCount).toBe(2);
    expect(cues).toHaveLength(26);
    expect(cues[0]).toEqual({ startSeconds: 0, endSeconds: 10, spriteIndex: 0, x: 0, y: 0, width: 160, height: 90 });
    expect(cues[4]).toEqual({ startSeconds: 40, endSeconds: 50, spriteIndex: 0, x: 640, y: 0, width: 160, height: 90 });
    expect(cues[5]).toEqual({ startSeconds: 50, endSeconds: 60, spriteIndex: 0, x: 0, y: 90, width: 160, height: 90 });
    expect(cues[24]).toEqual({ startSeconds: 240, endSeconds: 250, spriteIndex: 0, x: 640, y: 360, width: 160, height: 90 });
    expect(cues[25]).toEqual({ startSeconds: 250, endSeconds: 255, spriteIndex: 1, x: 0, y: 0, width: 160, height: 90 });
  });

  it("formats standard WebVTT thumbnail cues and fast keyframe FFmpeg args", () => {
    const { cues } = buildSeekPreviewCues(3_665, 10, { tileWidth: 160, tileHeight: 90, columns: 5, rows: 5 });
    const vtt = formatSeekPreviewVtt([cues[0]!, cues[366]!], (idx) => `/api/v1/media/item-1/previews/${spriteFileName(idx)}`);
    expect(vtt).toBe([
      "WEBVTT",
      "",
      "00:00:00.000 --> 00:00:10.000",
      "/api/v1/media/item-1/previews/sprite-0000.jpg#xywh=0,0,160,90",
      "",
      "01:01:00.000 --> 01:01:05.000",
      "/api/v1/media/item-1/previews/sprite-0014.jpg#xywh=160,270,160,90",
      "",
    ].join("\n"));

    const args = buildSeekPreviewFfmpegArgs({
      filePath: "/media/example.mkv",
      outputPattern: "/cache/sprite-%04d.jpg",
      intervalSeconds: 10,
      tileWidth: 160,
      tileHeight: 90,
      columns: 5,
      rows: 5,
      jpegQuality: 5,
    });
    expect(args).toContain("-skip_frame");
    expect(args).toContain("nokey");
    expect(args).toContain("fps=1/10,scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2,tile=5x5");
  });

  it("rejects path traversal and unsafe sprite indices", () => {
    for (const badId of ["", ".", "..", "../escape", "a/b", "a\\b", "id\0null", " space ", "a..b"]) {
      expect(() => safeSeekPreviewDirName(badId)).toThrow(/invalid mediaItemId/);
    }
    expect(safeSeekPreviewDirName("movie-101")).toBe("movie-101");
    expect(safeSeekPreviewDirName("movie:101")).toMatch(/^movie_101-[0-9a-f]{16}$/);

    for (const badIndex of [-1, 1.5, NaN, 100_000]) {
      expect(() => spriteFileName(badIndex)).toThrow(/invalid spriteIndex/);
    }
    expect(spriteFileName(0)).toBe("sprite-0000.jpg");
    expect(spriteFileName(12)).toBe("sprite-0012.jpg");
  });
});

describe("SeekPreviewService caching, deduplication, failure cleanup, and LRU pruning", () => {
  it("deduplicates concurrent requests, serves cache hits without FFmpeg, and invalidates on fingerprint change", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "tantalar-seek-preview-"));
    let ffmpegCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const service = new SeekPreviewService({
      cacheDir,
      ffmpegRunner: async (input) => {
        ffmpegCalls += 1;
        if (ffmpegCalls === 1) await firstGate;
        await writeFakeSprites(input, 2, 1_500);
      },
    });

    const fp1 = { sizeBytes: 100_000_000, mtimeMs: 1_700_000_000_000 };
    expect(await service.getStatus("film-01", fp1)).toBe("unavailable");

    // Two concurrent requests share a single FFmpeg run (130 s => 5 s interval => 26 cues => 2 sprites).
    const reqA = service.ensureGenerated({ mediaItemId: "film-01", filePath: "/media/film-01.mkv", durationSeconds: 130, fileFingerprint: fp1 });
    const reqB = service.ensureGenerated({ mediaItemId: "film-01", filePath: "/media/film-01.mkv", durationSeconds: 130, fileFingerprint: fp1 });
    await new Promise((done) => setTimeout(done, 20));
    expect(await service.getStatus("film-01", fp1)).toBe("generating");
    releaseFirst();

    const [manifestA, manifestB] = await Promise.all([reqA, reqB]);
    expect(ffmpegCalls).toBe(1);
    expect(manifestA).toEqual(manifestB);
    expect(manifestA.intervalSeconds).toBe(5);
    expect(manifestA.spriteCount).toBe(2);
    expect(manifestA.cues).toHaveLength(26);
    expect(await service.getStatus("film-01", fp1)).toBe("ready");

    // Subsequent ensureGenerated and cache reads never invoke FFmpeg again.
    const cached = await service.ensureGenerated({ mediaItemId: "film-01", filePath: "/media/film-01.mkv", durationSeconds: 130, fileFingerprint: fp1 });
    expect(ffmpegCalls).toBe(1);
    expect(cached.generatedAt).toBe(manifestA.generatedAt);
    expect(await service.readVtt("film-01", fp1)).toContain("WEBVTT");
    const sprite0 = await service.resolveSpritePath("film-01", 0, fp1);
    expect(sprite0).not.toBeNull();
    expect(existsSync(sprite0!)).toBe(true);
    expect(await service.resolveSpritePath("film-01", 2, fp1)).toBeNull();

    // Replacing the file (new mtimeMs or sizeBytes) invalidates cache and regenerates cleanly.
    const fp2 = { sizeBytes: 120_000_000, mtimeMs: 1_700_000_050_000 };
    expect(await service.readManifest("film-01", fp2)).toBeNull();
    const regenerated = await service.ensureGenerated({ mediaItemId: "film-01", filePath: "/media/film-01.mkv", durationSeconds: 130, fileFingerprint: fp2 });
    expect(ffmpegCalls).toBe(2);
    expect(regenerated.fileFingerprint).toEqual(fp2);
  });

  it("cleans up staging files when FFmpeg fails and leaves no corrupt cache", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "tantalar-seek-fail-"));
    const service = new SeekPreviewService({
      cacheDir,
      ffmpegRunner: async (input) => {
        await writeFakeSprites(input, 1, 512);
        throw new Error("simulated decode error");
      },
    });

    await expect(service.ensureGenerated({
      mediaItemId: "broken-01",
      filePath: "/media/broken.mkv",
      durationSeconds: 120,
      fileFingerprint: { sizeBytes: 50_000, mtimeMs: 1_700_000_000_000 },
    })).rejects.toThrow(/simulated decode error/);

    expect(await service.readManifest("broken-01")).toBeNull();
    const remaining = await readdir(service.rootDir);
    expect(remaining).toEqual([]);
  });

  it("enforces bounded concurrency and aborts cleanly on shutdown", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "tantalar-seek-conc-"));
    let running = 0;
    let maxSeen = 0;
    let aborted = false;

    const service = new SeekPreviewService({
      cacheDir,
      maxConcurrency: 1,
      ffmpegRunner: async (input) => {
        running += 1;
        maxSeen = Math.max(maxSeen, running);
        try {
          if (input.filePath.includes("slow")) {
            await new Promise<void>((_, reject) => {
              input.signal.addEventListener("abort", () => {
                aborted = true;
                reject(new Error("aborted"));
              }, { once: true });
            });
          }
          await new Promise((done) => setTimeout(done, 25));
          await writeFakeSprites(input, 1, 1_024);
        } finally {
          running -= 1;
        }
      },
    });

    const fp = { sizeBytes: 10_000, mtimeMs: 1_700_000_000_000 };
    await Promise.all([
      service.ensureGenerated({ mediaItemId: "ep-1", filePath: "/media/ep-1.mkv", durationSeconds: 100, fileFingerprint: fp }),
      service.ensureGenerated({ mediaItemId: "ep-2", filePath: "/media/ep-2.mkv", durationSeconds: 100, fileFingerprint: fp }),
    ]);
    expect(maxSeen).toBe(1);

    const slowJob = service.ensureGenerated({ mediaItemId: "slow-1", filePath: "/media/slow.mkv", durationSeconds: 100, fileFingerprint: fp })
      .then(() => null, (err: Error) => err);
    const queuedJob = service.ensureGenerated({ mediaItemId: "queued-1", filePath: "/media/q.mkv", durationSeconds: 100, fileFingerprint: fp })
      .then(() => null, (err: Error) => err);
    await new Promise((done) => setTimeout(done, 15));
    await service.shutdown();
    expect((await slowJob)?.message).toMatch(/aborted/i);
    expect((await queuedJob)?.message).toMatch(/aborted/i);
    expect(aborted).toBe(true);
    expect(await readdir(service.rootDir)).not.toContain(expect.stringMatching(/^\.tmp-/));
  });

  it("evicts least-recently-used preview directories when exceeding maxCacheBytes", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "tantalar-seek-lru-"));
    let clock = 1_700_000_000_000;
    const service = new SeekPreviewService({
      cacheDir,
      // Each entry is ~12-13 KiB (10 KiB sprite + manifest + vtt); 30 KiB holds 2 entries and evicts on the 3rd.
      maxCacheBytes: 30 * 1024,
      now: () => (clock += 10_000),
      ffmpegRunner: async (input) => {
        await writeFakeSprites(input, 1, 10 * 1024);
      },
    });

    const fp = { sizeBytes: 1_000_000, mtimeMs: 1_700_000_000_000 };
    await service.ensureGenerated({ mediaItemId: "item-a", filePath: "/media/a.mkv", durationSeconds: 60, fileFingerprint: fp });
    await service.ensureGenerated({ mediaItemId: "item-b", filePath: "/media/b.mkv", durationSeconds: 60, fileFingerprint: fp });
    // Touch item-a so item-b becomes least recently used.
    expect(await service.readManifest("item-a", fp)).not.toBeNull();
    await service.ensureGenerated({ mediaItemId: "item-c", filePath: "/media/c.mkv", durationSeconds: 60, fileFingerprint: fp });

    expect(await service.readManifest("item-a", fp)).not.toBeNull();
    expect(await service.readManifest("item-b", fp)).toBeNull();
    expect(await service.readManifest("item-c", fp)).not.toBeNull();
  });
});
