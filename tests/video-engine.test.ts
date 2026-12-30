/**
 * Built-in HLS pipeline with real FFmpeg: remux, encode, viewer choices,
 * GPU fallback, worker cap and completed workers.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import { isDirectPlayable, parsePlaybackPreferences, type LibraryEntry, type PlaybackNegotiation } from "@tantalar/contracts";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { probeMedia } from "../apps/server/src/media-probe.js";
import { buildHlsArgs, planTranscode } from "../plugins/serving/src/transcode-plan.js";

const FFMPEG = "/usr/bin/ffmpeg";
const dir = mkdtempSync(join(tmpdir(), "tantalar-video-engine-"));
const media = join(dir, "media");
const hls = join(dir, "hls");
const db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
const container = new ServiceContainer();
const supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
  restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
  healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
const invoke = (operation: string, payload: Record<string, unknown> = {}) =>
  container.resolve("dev.tantalar.capability.serving").invoke(operation, payload) as Promise<Record<string, unknown>>;

const CHROME = { canPlayContainers: ["mp4", "webm"], canPlayVideo: ["h264", "vp9", "vp8", "av1"], canPlayAudio: ["aac", "mp3", "opus", "vorbis"], canDirectSubtitles: ["srt", "vtt"] };
const NONE = { canPlayContainers: [], canPlayVideo: [], canPlayAudio: [], canDirectSubtitles: [] };

const sources: Record<string, string> = {};
function ffmpeg(args: string[]) {
  execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args]);
}
function ffprobeStream(path: string, select: string): Record<string, unknown> {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", select, "-show_entries",
    "stream=codec_name,width,height,pix_fmt,start_time", "-of", "json", path], { encoding: "utf8" });
  return (JSON.parse(out) as { streams: Array<Record<string, unknown>> }).streams[0] ?? {};
}

async function register(fileId: string, file: string, container: LibraryEntry["container"]) {
  const { summary } = await probeMedia(file);
  await invoke("register-entry", {
    fileId, itemKey: fileId, title: fileId, kind: "movie", libraryId: "main", versionId: "default", container,
    sizeBytes: 1, subtitles: [], ...summary,
  });
}

async function negotiate(fileId: string, capabilities: Record<string, unknown>, startPositionMs?: number) {
  return await invoke("negotiate", { userId: "viewer", fileId, capabilities, network: "local", ...(startPositionMs ? { startPositionMs } : {}) }) as unknown as PlaybackNegotiation;
}

async function waitFor(check: () => boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 50));
  }
}

/** Start the worker, wait for its first segment, and return the elapsed milliseconds. */
async function startAndWait(sessionId: string, fileId: string) {
  const began = Date.now();
  const started = await invoke("start-worker", { sessionId, inputPath: sources[fileId] });
  await waitFor(() => existsSync(join(hls, sessionId, "playlist.m3u8")) && readdirSync(join(hls, sessionId)).some(n => /^seg\d+\.ts$/.test(n)));
  return { started, elapsedMs: Date.now() - began };
}

beforeAll(async () => {
  await migrate(db);
  execFileSync("mkdir", ["-p", media, hls]);
  const lavfi = (seconds: number, size: string) => ["-f", "lavfi", "-i", `testsrc2=duration=${seconds}:size=${size}:rate=25`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`];
  sources.h264 = join(media, "h264.mp4");
  ffmpeg([...lavfi(8, "640x360"), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "50", "-c:a", "aac", "-shortest", sources.h264]);
  sources.h264hd = join(media, "h264hd.mkv");
  ffmpeg([...lavfi(6, "1280x720"), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "ac3", "-shortest", sources.h264hd]);
  sources.h444 = join(media, "h444.mkv");
  ffmpeg([...lavfi(4, "640x360"), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-c:a", "aac", "-shortest", sources.h444]);
  sources.odd = join(media, "odd.mkv");
  ffmpeg(["-f", "lavfi", "-i", "testsrc=duration=3:size=640x359:rate=25", "-c:v", "libx264", "-pix_fmt", "yuv444p", sources.odd]);
  sources.webm = join(media, "vp9.webm");
  ffmpeg([...lavfi(4, "640x360"), "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "500k", "-c:a", "libopus", "-shortest", sources.webm]);
  for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"])
    container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  // No ffmpegArgs: the built-in pipeline.
  await supervisor.mount({ id: "dev.tantalar.plugin.serving", version: "0.1.0", protocolVersion: 1,
    provides: ["dev.tantalar.capability.serving"], requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
    subscriptions: [], entry: { command: "node plugin.js" } }, {
    ffmpegCommand: FFMPEG, segmentsDir: hls, stateFile: join(dir, "state.json"), hangTimeoutMs: 60_000,
  });
  const { policy } = await invoke("playback-policy") as { policy: Record<string, unknown> };
  await invoke("set-playback-policy", { ...policy, hardwareAcceleration: "auto", maxConcurrentTranscodes: 2 });
  await register("h264", sources.h264, "mp4");
  await register("h264hd", sources.h264hd, "mkv");
  await register("h444", sources.h444, "mkv");
  await register("odd", sources.odd, "mkv");
  await register("webm", sources.webm, "webm");
  await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
}, 120_000);

afterAll(async () => {
  await supervisor.stopAll();
  await db.destroy();
  rmSync(dir, { recursive: true, force: true });
});

describe("contracts", () => {
  it("direct-plays WebM only with VP8, VP9 or AV1 and Opus or Vorbis", () => {
    expect(isDirectPlayable({ container: "webm", videoCodec: "vp9", audioCodec: "opus" }, CHROME)).toBe(true);
    expect(isDirectPlayable({ container: "webm", videoCodec: "h264", audioCodec: "opus" }, CHROME)).toBe(false);
    expect(isDirectPlayable({ container: "webm", videoCodec: "vp9", audioCodec: "aac" }, CHROME)).toBe(false);
    expect(isDirectPlayable({ container: "mp4", videoCodec: "h264", audioCodec: "aac" }, CHROME)).toBe(true);
    expect(isDirectPlayable({ container: "mkv", videoCodec: "h264", audioCodec: "aac" }, { ...CHROME, canPlayContainers: ["mkv"] })).toBe(false);
  });
  it("rejects invalid playback choices", () => {
    expect(() => parsePlaybackPreferences({ height: 900 })).toThrow(/playback.height/);
    expect(() => parsePlaybackPreferences({ mode: "fast" })).toThrow(/playback.mode/);
    expect(() => parsePlaybackPreferences("gpu")).toThrow(/playback must be an object/);
    expect(parsePlaybackPreferences({ mode: "direct", height: 720, encoder: "gpu" })).toEqual({ mode: "direct", height: 720, encoder: "gpu" });
  });
});

describe("transcode plan", () => {
  const policy = { preferDirectPlay: true, localBitrateKbps: 40_000, remoteBitrateKbps: 8_000, maxConcurrentTranscodes: 2,
    hardwareAcceleration: "auto", defaultAudioLanguage: "und", defaultSubtitleLanguage: "und", subtitleMode: "manual" as const,
    transcodeCacheMaxBytes: 1 << 30, idleTimeoutMs: 60_000 };
  const entry = { fileId: "f", itemKey: "f", title: "f", kind: "movie" as const, libraryId: "l", versionId: "v", container: "mkv" as const,
    videoCodec: "h264" as const, audioCodec: "aac" as const, sizeBytes: 1, subtitles: [], height: 1080, width: 1920,
    videoPixelFormat: "yuv420p", bitrateKbps: 6_000, durationMs: 7_200_000 };
  const base = { entry, audioCodec: "aac" as const, preferences: {}, policy, network: "local" as const, hardwareEncoders: [] };
  it("remuxes safe H.264 and copies AAC", () => {
    const plan = planTranscode(base);
    expect(plan).toMatchObject({ videoEncoder: "copy", audio: "copy", maxHeight: 1080, outputWidth: 1920, outputHeight: 1080, readRate: 2.5 });
    expect(buildHlsArgs(plan)).toEqual(expect.arrayContaining(["-c:v", "copy", "-c:a", "copy", "-readrate", "2.5"]));
    expect(buildHlsArgs(plan)).not.toContain("-re");
  });
  it("encodes for a start offset, a transcode choice, 4:4:4, 10-bit, HDR, a lower height or a high bitrate", () => {
    expect(planTranscode({ ...base, startOffsetMs: 3_000 })).toMatchObject({ videoEncoder: "libx264", audio: "aac" });
    expect(planTranscode({ ...base, forceEncode: true }).videoEncoder).toBe("libx264");
    expect(planTranscode({ ...base, entry: { ...entry, videoPixelFormat: "yuv444p" } }).videoEncoder).toBe("libx264");
    expect(planTranscode({ ...base, entry: { ...entry, videoPixelFormat: "yuv420p10le" } }).videoEncoder).toBe("libx264");
    expect(planTranscode({ ...base, entry: { ...entry, hdr: true } }).videoEncoder).toBe("libx264");
    expect(planTranscode({ ...base, entry: { ...entry, bitrateKbps: 12_000 } }).videoEncoder).toBe("libx264");
    const low = planTranscode({ ...base, preferences: { height: 480 } });
    expect(low).toMatchObject({ videoEncoder: "libx264", maxHeight: 480, maxBitrateKbps: 2_000, outputWidth: 854, outputHeight: 480 });
  });
  it("uses the local bitrate ceiling at home, as far as the output fits the cache limit", () => {
    const roomy = { ...base, policy: { ...policy, transcodeCacheMaxBytes: 100 * 1024 ** 3 } };
    const film = { ...entry, bitrateKbps: 25_000 };
    // A high-bitrate H.264 film at home needs no encode, and HEVC gets the full ceiling.
    expect(planTranscode({ ...roomy, entry: film })).toMatchObject({ videoEncoder: "copy", maxBitrateKbps: 40_000 });
    expect(planTranscode({ ...roomy, policy: { ...roomy.policy, localBitrateKbps: 20_000 }, entry: film })).toMatchObject({ videoEncoder: "libx264", maxBitrateKbps: 20_000 });
    expect(planTranscode({ ...roomy, policy: { ...roomy.policy, localBitrateKbps: 5_000 } }).maxBitrateKbps).toBe(5_000);
    // A two-hour film above this limit would stop at 10 GiB.
    const limited = planTranscode({ ...base, policy: { ...policy, transcodeCacheMaxBytes: 10 * 1024 ** 3 }, entry: film }).maxBitrateKbps;
    expect(limited).toBeGreaterThan(8_000);
    expect(limited * 1000 / 8 * 7_200).toBeLessThan(10 * 1024 ** 3);
    // Unchanged: away from home, a lower choice of the viewer, and the limits of the client.
    expect(planTranscode({ ...roomy, network: "remote" }).maxBitrateKbps).toBe(4_000);
    expect(planTranscode({ ...roomy, network: "remote", preferences: { height: 1080 } }).maxBitrateKbps).toBe(8_000);
    expect(planTranscode({ ...roomy, preferences: { height: 720 } }).maxBitrateKbps).toBe(4_000);
    expect(planTranscode({ ...roomy, clientMaxBitrateKbps: 6_000 }).maxBitrateKbps).toBe(6_000);
    // VAAPI and VideoToolbox aim at a bitrate. They aim at the source, not at the ceiling, so a small film stays small.
    const target = (entry: typeof film, encoder: string) => {
      const args = buildHlsArgs(planTranscode({ ...roomy, entry: { ...entry, videoCodec: "hevc" }, hardwareEncoders: [encoder] }));
      return [args[args.indexOf("-b:v") + 1], args[args.indexOf("-maxrate") + 1]];
    };
    for (const encoder of ["h264_vaapi", "h264_videotoolbox"]) {
      expect(target({ ...film, bitrateKbps: 3_000 }, encoder)).toEqual(["8000k", "40000k"]);
      expect(target(film, encoder)).toEqual(["25000k", "40000k"]);
      expect(target({ ...film, bitrateKbps: 60_000 }, encoder)).toEqual(["40000k", "40000k"]);
    }
  });
  it("copies a film above the cache limit at home for a player that takes a stream without its first parts", () => {
    const small = { ...policy, transcodeCacheMaxBytes: 10 * 1024 ** 3 };
    const film = { ...entry, bitrateKbps: 25_000 };
    const sliding = { ...base, policy: small, entry: film, slidingStream: true };
    const limited = planTranscode({ ...sliding, slidingStream: false });
    expect(limited).toMatchObject({ videoEncoder: "libx264", maxHeight: 1080 });
    expect(limited).not.toHaveProperty("encodeLimits");
    const encodeLimits = { maxHeight: 1080, maxBitrateKbps: limited.maxBitrateKbps, targetBitrateKbps: limited.targetBitrateKbps };
    expect(planTranscode(sliding)).toEqual({ videoEncoder: "copy", audio: "copy", maxHeight: 1080, maxBitrateKbps: 25_000, targetBitrateKbps: limited.targetBitrateKbps,
      readRate: 2.5, outputWidth: 1920, outputHeight: 1080, encodeLimits });
    // A film inside the limits has the same plan as before.
    expect(planTranscode({ ...sliding, entry })).toEqual(planTranscode({ ...base, policy: small }));
    // The policy, the client and the choice of the viewer still count, and so does a conversion.
    for (const change of [
      { policy: { ...small, localBitrateKbps: 20_000 } }, { clientMaxBitrateKbps: 20_000 }, { network: "remote" as const },
      { preferences: { height: 720 as const } }, { forceEncode: true }, { entry: { ...film, hdr: true } },
      // Less than two minutes of this film fit.
      { policy: { ...small, transcodeCacheMaxBytes: 256 * 1024 ** 2 } },
    ]) expect(planTranscode({ ...sliding, ...change })).toEqual(planTranscode({ ...sliding, ...change, slidingStream: false }));
  });
  it("limits the read speed of a short film that is larger than the cache", () => {
    const film = { ...entry, bitrateKbps: 14_000, durationMs: 300_000 };
    const sliding = { ...base, entry: film, slidingStream: true };
    expect(planTranscode({ ...sliding, policy: { ...policy, transcodeCacheMaxBytes: 256 * 1024 ** 2 } })).toMatchObject({ videoEncoder: "copy", readRate: 2.5 });
    expect(planTranscode({ ...sliding, policy: { ...policy, transcodeCacheMaxBytes: 10 * 1024 ** 3 } })).not.toHaveProperty("readRate");
  });
  it("copies a 4K film at home for such a player when it plays 4K", () => {
    const film = { ...entry, height: 2160, width: 3840, videoCodec: "hevc" as const, videoPixelFormat: "yuv420p10le", bitrateKbps: 18_000 };
    const sliding = { ...base, policy: { ...policy, transcodeCacheMaxBytes: 10 * 1024 ** 3 }, entry: film, slidingStream: true, clientHevcFormats: ["yuv420p10le"], clientMaxHeight: 2160 };
    expect(planTranscode(sliding)).toMatchObject({ videoEncoder: "copy", maxHeight: 2160, outputWidth: 3840, outputHeight: 2160, encodeLimits: { maxHeight: 1080 } });
    expect(planTranscode({ ...sliding, preferences: { height: 2160 } }).videoEncoder).toBe("copy");
    for (const change of [{ clientMaxHeight: 1080 }, { clientMaxHeight: undefined }, { preferences: { height: 1080 as const } }, { slidingStream: false }, { network: "remote" as const }])
      expect(planTranscode({ ...sliding, ...change })).toMatchObject({ videoEncoder: "libx264" });
  });
  it("chooses NVENC first, obeys the software choice and the software policy", () => {
    const encoders = ["h264_vaapi", "h264_nvenc"];
    const encode = { ...base, preferences: { height: 720 as const }, hardwareEncoders: encoders };
    const nvenc = planTranscode(encode);
    expect(nvenc.videoEncoder).toBe("h264_nvenc");
    // NVENC needs IDR frames at the forced key frames to cut 2-second segments.
    const args = buildHlsArgs(nvenc);
    expect(args.slice(args.indexOf("-forced-idr"), args.indexOf("-forced-idr") + 2)).toEqual(["-forced-idr", "1"]);
    expect(args).toEqual(expect.arrayContaining(["-force_key_frames", "expr:gte(t,n_forced*2)"]));
    // NVENC B-frames gave a 23.976 fps HEVC source a 126 s video start and segments without audio.
    expect(args.slice(args.indexOf("-bf"), args.indexOf("-bf") + 2)).toEqual(["-bf", "0"]);
    expect(buildHlsArgs(planTranscode({ ...encode, hardwareEncoders: [] }))).not.toContain("-bf");
    expect(planTranscode({ ...encode, preferences: { height: 720, encoder: "software" } }).videoEncoder).toBe("libx264");
    expect(planTranscode({ ...encode, policy: { ...policy, hardwareAcceleration: "software" } }).videoEncoder).toBe("libx264");
    expect(planTranscode({ ...encode, policy: { ...policy, hardwareAcceleration: "vaapi" } }).videoEncoder).toBe("h264_vaapi");
    expect(planTranscode({ ...encode, hardwareEncoders: [] }).videoEncoder).toBe("libx264");
  });
  it("copies HEVC only for a client that names its pixel format, inside the same limits", () => {
    const film = { ...entry, videoCodec: "hevc" as const, videoPixelFormat: "yuv420p10le" };
    const client = { ...base, entry: film, clientHevcFormats: ["yuv420p", "yuv420p10le"] };
    expect(planTranscode(client)).toMatchObject({ videoEncoder: "copy", outputWidth: 1920, outputHeight: 1080 });
    for (const changed of [{ clientHevcFormats: undefined }, { clientHevcFormats: ["yuv420p"] }, { forceEncode: true }, { startOffsetMs: 1 }, { clientMaxHeight: 720 },
      { clientMaxBitrateKbps: 1_000 }, { entry: { ...film, hdr: true } }, { entry: { ...film, videoPixelFormat: "yuv422p10le" } }, { entry: { ...film, videoPixelFormat: undefined } }])
      expect(planTranscode({ ...client, ...changed }).videoEncoder, JSON.stringify(changed)).toBe("libx264");
    // 10-bit H.264 stays a conversion.
    expect(planTranscode({ ...client, entry: { ...film, videoCodec: "h264" } }).videoEncoder).toBe("libx264");
  });
  it("keeps the pictures on a graphics card that passed the test for it", () => {
    const film = { ...base, entry: { ...entry, videoCodec: "hevc" as const, height: 2160, width: 3840, videoPixelFormat: "yuv420p10le" } };
    const text = (input: Parameters<typeof planTranscode>[0]) => buildHlsArgs(planTranscode(input)).join(" ");
    const nvenc = text({ ...film, hardwareEncoders: ["h264_nvenc"], gpuPictures: ["h264_nvenc"] });
    expect(nvenc).toContain("-init_hw_device cuda=gpu -filter_hw_device gpu -hwaccel cuda -hwaccel_device gpu -hwaccel_output_format cuda -readrate 2.5 -i ");
    expect(nvenc).toContain("-vf hwupload,scale_cuda=-2:trunc(min(1080\\,ih)/2)*2:passthrough=0:format=nv12 -c:v h264_nvenc ");
    const vaapi = text({ ...film, hardwareEncoders: ["h264_vaapi"], gpuPictures: ["h264_vaapi"] });
    expect(vaapi).toContain("-init_hw_device vaapi=gpu:/dev/dri/renderD128 -filter_hw_device gpu -hwaccel vaapi ");
    expect(vaapi).toContain("-vf hwupload,scale_vaapi=w=-2:h=trunc(min(1080\\,ih)/2)*2:format=nv12 -c:v h264_vaapi ");
    expect(vaapi).not.toContain("-vaapi_device");
    // Without that test, and with the software encoder, the command stays the same.
    for (const gpuPictures of [undefined, []]) {
      expect(text({ ...film, hardwareEncoders: ["h264_nvenc"], gpuPictures })).toContain("-vf scale=-2:trunc(min(1080\\,ih)/2)*2,format=yuv420p -c:v h264_nvenc ");
    }
    expect(text({ ...film, hardwareEncoders: ["h264_nvenc"], gpuPictures: ["h264_nvenc"], preferences: { encoder: "software" } })).not.toMatch(/cuda|hwupload/);
    // Quick Sync has no such way here. The same card with VAAPI has one.
    const both = { ...film, hardwareEncoders: ["h264_qsv", "h264_vaapi"] };
    expect(planTranscode(both).videoEncoder).toBe("h264_qsv");
    expect(planTranscode({ ...both, gpuPictures: ["h264_vaapi"] })).toMatchObject({ videoEncoder: "h264_vaapi", gpuPictures: true });
    expect(planTranscode({ ...both, gpuPictures: ["h264_vaapi"], policy: { ...policy, hardwareAcceleration: "qsv" } }).videoEncoder).toBe("h264_qsv");
  });
  it("reads short sources at full speed", () => {
    expect(planTranscode({ ...base, entry: { ...entry, durationMs: 60_000 } }).readRate).toBeUndefined();
  });
  it("reads the start of an encode at full speed, when FFmpeg can do it", () => {
    const text = (change: object) => buildHlsArgs(planTranscode({ ...base, ...change })).join(" ");
    expect(text({ forceEncode: true, readBurst: true })).toContain("-readrate 2.5 -readrate_initial_burst 10 -i ");
    for (const change of [{ forceEncode: true }, { readBurst: true }, { forceEncode: true, readBurst: true, entry: { ...entry, durationMs: 60_000 } }])
      expect(text(change)).not.toContain("initial_burst");
  });
});

describe("built-in pipeline with real FFmpeg", () => {
  it("direct-plays VP9 and Opus WebM when the browser declares them", async () => {
    const { decision } = await negotiate("webm", CHROME);
    expect(decision.mode).toBe("direct");
    await invoke("close-session", { sessionId: decision.sessionId });
  });

  it("remuxes safe H.264 without a video encode and serves the first segment quickly", async () => {
    const { decision } = await negotiate("h264", { ...NONE, playback: { mode: "auto" } });
    expect(decision).toMatchObject({ mode: "hls", videoEncoder: "copy", maxHeight: 1080, qualities: ["640x360"] });
    const { started, elapsedMs } = await startAndWait(decision.sessionId, "h264");
    expect(started.videoEncoder).toBe("copy");
    expect(elapsedMs).toBeLessThan(5_000);
    const segment = join(hls, decision.sessionId, "seg00000.ts");
    expect(ffprobeStream(segment, "v:0")).toMatchObject({ codec_name: "h264", width: 640, height: 360 });
    expect(ffprobeStream(segment, "a:0")).toMatchObject({ codec_name: "aac" });
    console.log(`remux first segment: ${elapsedMs} ms`);
    await invoke("close-session", { sessionId: decision.sessionId });
  });

  it("re-encodes for a start offset and for the transcode choice", async () => {
    const offset = (await negotiate("h264", NONE, 3_000)).decision;
    expect(offset).toMatchObject({ mode: "hls", videoEncoder: "libx264", streamOffsetMs: 3_000 });
    await startAndWait(offset.sessionId, "h264");
    const segment = join(hls, offset.sessionId, "seg00000.ts");
    const start = (type: string) => Number(ffprobeStream(segment, type).start_time);
    expect(Math.abs(start("v:0") - start("a:0"))).toBeLessThan(0.1);
    await invoke("close-session", { sessionId: offset.sessionId });
    const forced = (await negotiate("h264", { ...CHROME, playback: { mode: "transcode" } })).decision;
    expect(forced).toMatchObject({ mode: "hls", videoEncoder: "libx264" });
    expect(forced.reason).toBe("The viewer chose transcoding.");
    await invoke("close-session", { sessionId: forced.sessionId });
  });

  it("encodes 4:4:4 H.264 to 4:2:0 and converts AC-3 audio to AAC", async () => {
    const { decision } = await negotiate("h444", NONE);
    expect(decision).toMatchObject({ mode: "hls", videoEncoder: "libx264" });
    await startAndWait(decision.sessionId, "h444");
    expect(ffprobeStream(join(hls, decision.sessionId, "seg00000.ts"), "v:0")).toMatchObject({ codec_name: "h264", pix_fmt: "yuv420p" });
    await invoke("close-session", { sessionId: decision.sessionId });
    const hd = (await negotiate("h264hd", NONE)).decision;
    expect(hd.videoEncoder).toBe("copy");
    await startAndWait(hd.sessionId, "h264hd");
    expect(ffprobeStream(join(hls, hd.sessionId, "seg00000.ts"), "a:0")).toMatchObject({ codec_name: "aac" });
    await invoke("close-session", { sessionId: hd.sessionId });
  });

  it("applies the viewer's height choice instead of direct play", async () => {
    const { decision } = await negotiate("h264hd", { ...CHROME, canPlayContainers: ["mkv"], playback: { height: 360 } });
    expect(decision).toMatchObject({ mode: "hls", videoEncoder: "libx264", maxHeight: 360, maxBitrateKbps: 1_000, qualities: ["640x360"] });
    await startAndWait(decision.sessionId, "h264hd");
    expect(ffprobeStream(join(hls, decision.sessionId, "seg00000.ts"), "v:0")).toMatchObject({ width: 640, height: 360 });
    // Forced key frames cut the 6-second source into 2-second segments.
    const deadline = Date.now() + 20_000;
    while ((await invoke("session-state", { sessionId: decision.sessionId })).transcodeComplete !== true && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 100));
    expect(readdirSync(join(hls, decision.sessionId)).filter(n => /^seg\d+\.ts$/.test(n)).length).toBeGreaterThanOrEqual(3);
    await invoke("close-session", { sessionId: decision.sessionId });
  });

  it("rounds odd source heights and client limits down to even HLS output", async () => {
    for (const [file, height] of [["odd", 358], ["h264hd", 718]] as const) {
      const { decision } = await negotiate(file, { ...CHROME, maxVideoHeight: 719 });
      expect(decision).toMatchObject({ mode: "hls", maxHeight: 718 });
      expect(decision.qualities[0]).toMatch(new RegExp("x" + height + "$"));
      await startAndWait(decision.sessionId, file);
      expect(ffprobeStream(join(hls, decision.sessionId, "seg00000.ts"), "v:0").height).toBe(height);
      await invoke("close-session", { sessionId: decision.sessionId });
    }
  });

  it("transcodes VP9 WebM for a browser without VP9", async () => {
    const { decision } = await negotiate("webm", { ...CHROME, canPlayVideo: ["h264"] });
    expect(decision).toMatchObject({ mode: "hls", videoEncoder: "libx264" });
    await startAndWait(decision.sessionId, "webm");
    expect(ffprobeStream(join(hls, decision.sessionId, "seg00000.ts"), "a:0")).toMatchObject({ codec_name: "aac" });
    await invoke("close-session", { sessionId: decision.sessionId });
  });

  it("falls back to software when the GPU encoder fails, and reports the real encoder", async () => {
    // Simulate an unavailable GPU on every host. Reject both NVENC and CUDA decoding.
    const wrapper = join(dir, "ffmpeg-no-gpu");
    writeFileSync(wrapper, `#!/bin/sh
for arg do
  case "$arg" in h264_nvenc|-hwaccel) exit 1 ;; esac
done
exec "${FFMPEG}" "$@"
`, { mode: 0o700 });
    const { policy } = await invoke("playback-policy") as { policy: Record<string, unknown> };
    await invoke("set-playback-policy", { ...policy, hardwareAcceleration: "cuda" });
    await invoke("configure", { ffmpegCommand: wrapper, hardwareEncoders: ["h264_nvenc"] });
    try {
      expect((await invoke("playback-policy")).hardwareEncoder).toBe("h264_nvenc");
      const { decision } = await negotiate("h444", { ...NONE, playback: { encoder: "gpu" } });
      expect(decision.videoEncoder).toBe("h264_nvenc");
      await startAndWait(decision.sessionId, "h444");
      const state = await invoke("session-state", { sessionId: decision.sessionId });
      expect(state.videoEncoder).toBe("libx264");
      expect((await invoke("playback-policy")).hardwareEncoder).toBeNull();
      // The failed encoder is not offered again.
      const next = (await negotiate("h444", { ...NONE, playback: { encoder: "gpu" } })).decision;
      expect(next.videoEncoder).toBe("libx264");
      await invoke("close-session", { sessionId: decision.sessionId });
      await startAndWait(next.sessionId, "h444");
      await invoke("close-session", { sessionId: next.sessionId });
    } finally {
      await invoke("configure", { ffmpegCommand: FFMPEG, hardwareEncoders: [] });
      await invoke("set-playback-policy", policy);
    }
  });

  it("tries a film again with pictures in main memory when the card refuses them, and keeps the encoder", async () => {
    // Stands for a card that encodes, but refuses the pictures of this film in its own memory.
    const wrapper = join(dir, "ffmpeg-no-card-memory");
    const log = join(dir, "card-memory.log");
    writeFileSync(wrapper, `#!/bin/sh
case "$*" in
  *hwaccel_output_format*) echo card >> "${log}"; exit 1 ;;
  *h264_nvenc*) echo memory >> "${log}" ;;
esac
for output do :; done
exec "${FFMPEG}" -loglevel error -y -i "${sources.h444}" -c:v libx264 -pix_fmt yuv420p -c:a aac -f hls -hls_time 2 -hls_list_size 0 -hls_segment_filename "\${output%/*}/seg%05d.ts" "$output"
`, { mode: 0o700 });
    await invoke("configure", { ffmpegCommand: wrapper, hardwareEncoders: ["h264_nvenc"], gpuPictures: ["h264_nvenc", "h264_qsv"] });
    try {
      const { decision } = await negotiate("h444", { ...NONE, playback: { encoder: "gpu" } });
      await startAndWait(decision.sessionId, "h444");
      expect((await invoke("session-state", { sessionId: decision.sessionId })).videoEncoder).toBe("h264_nvenc");
      expect(readFileSync(log, "utf8")).toBe("card\nmemory\n");
      expect((await invoke("playback-policy")).hardwareEncoder).toBe("h264_nvenc");
      await invoke("close-session", { sessionId: decision.sessionId });
    } finally {
      await invoke("configure", { ffmpegCommand: FFMPEG, hardwareEncoders: [], gpuPictures: [] });
    }
  });

  it("runs two workers at the cap, refuses a third, and frees the slot of a completed worker", async () => {
    const open = async () => (await invoke("open-session", { userId: "viewer", fileId: "h264" })).sessionId as string;
    const [a, b, c] = [await open(), await open(), await open()];
    // A direct session does not use a worker slot.
    const direct = (await negotiate("webm", CHROME)).decision;
    await startAndWait(a, "h264");
    await startAndWait(b, "h264");
    // Both remuxes of an 8-second clip finish quickly and release their slots.
    const done = async (id: string) => (await invoke("session-state", { sessionId: id })).transcodeComplete === true;
    const deadline = Date.now() + 20_000;
    while (!(await done(a) && await done(b)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
    expect(await done(a)).toBe(true);
    // A repeated start of a completed stream does not spawn FFmpeg again.
    const repeat = await invoke("start-worker", { sessionId: a, inputPath: sources.h264 });
    expect(repeat.workers).toBe(0);
    expect((await invoke("session-state", { sessionId: a })).workerAlive).toBe(false);
    await startAndWait(c, "h264");
    for (const id of [a, b, c, direct.sessionId]) await invoke("close-session", { sessionId: id });
  });

  it("refuses a third running worker", async () => {
    await invoke("configure", { hardwareEncoders: [] });
    const open = async () => (await invoke("open-session", { userId: "viewer", fileId: "h444",
      capabilities: { ...NONE, playback: { height: 360 } } })).sessionId as string;
    const ids = [await open(), await open(), await open()];
    await invoke("start-worker", { sessionId: ids[0], inputPath: sources.h444 });
    await invoke("start-worker", { sessionId: ids[1], inputPath: sources.h444 });
    await expect(invoke("start-worker", { sessionId: ids[2], inputPath: sources.h444 })).rejects.toThrow(/session_limit/);
    for (const id of ids) await invoke("close-session", { sessionId: id });
  });

  it("rejects invalid playback choices in negotiation", async () => {
    await expect(negotiate("h264", { ...NONE, playback: { height: 900 } })).rejects.toThrow(/playback.height/);
  });
});
