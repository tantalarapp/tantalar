/**
 * HDR films that the server converts: the colours of the real output, compared with the picture that
 * the HDR source was made from, and the way back when a host or a film refuses the tone mapping.
 * HDR films that the server copies for a browser that shows them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import type { LibraryEntry, PlaybackNegotiation } from "@tantalar/contracts";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { parseFfprobeOutput, probeMedia } from "../apps/server/src/media-probe.js";
import { buildHlsArgs, planTranscode } from "../plugins/serving/src/transcode-plan.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const FFMPEG = "/usr/bin/ffmpeg";
/** The SDR colours of the source: red, green, blue, yellow, skin, mid grey, dark grey, white. */
const PATCHES = ["C03030", "30A040", "3050C0", "D0B030", "C89678", "808080", "404040", "E0E0E0"];
const NONE = { canPlayContainers: [], canPlayVideo: [], canPlayAudio: [], canDirectSubtitles: [] };

let dir: string;
// A folder name with the characters that a filter graph reads as its own.
let hls: string;
const sources: Record<string, string> = {};
const db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
const container = new ServiceContainer();
const supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
  restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
  healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
const invoke = (operation: string, payload: Record<string, unknown> = {}) =>
  container.resolve("dev.tantalar.capability.serving").invoke(operation, payload) as Promise<Record<string, unknown>>;
const ffmpeg = (args: string[]) => execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 1 << 26 });

/** The first picture as the RGB of each patch, read as BT.709. */
function patches(file: string): number[][] {
  const picture = ffmpeg(["-i", file, "-vf", "scale=320:180:in_color_matrix=bt709:in_range=tv,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"]);
  return PATCHES.map((_, index) => {
    const at = ((index < 4 ? 45 : 135) * 320 + 40 + 80 * (index % 4)) * 3;
    return [...picture.subarray(at, at + 3)];
  });
}
const REFERENCE = PATCHES.map(hex => [0, 2, 4].map(at => parseInt(hex.slice(at, at + 2), 16)));
/** The largest difference of one colour channel, for each patch. */
const errors = (file: string) => patches(file).map((rgb, patch) => Math.max(...rgb.map((value, channel) => Math.abs(value - REFERENCE[patch]![channel]!))));

async function play(fileId: string, capabilities: Record<string, unknown> = NONE, startPositionMs?: number) {
  const { decision } = await invoke("negotiate", { userId: "viewer", fileId, capabilities, network: "local",
    ...(startPositionMs ? { startPositionMs, inputPaths: { [fileId]: sources[fileId] } } : {}) }) as unknown as PlaybackNegotiation;
  const { sessionId } = decision;
  await invoke("start-worker", { sessionId, inputPath: sources[fileId] });
  const segments = ["ts", "m4s"].map(kind => join(hls, sessionId, `seg00000.${kind}`));
  await expect.poll(() => segments.some(file => existsSync(file)), { timeout: 20_000 }).toBe(true);
  return { decision, segment: segments.find(file => existsSync(file))!, sessionId, state: await invoke("session-state", { sessionId }) };
}

const MASTERING = "G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1)";
/** The video facts of a file and of its first picture. */
function video(file: string) {
  const { streams, frames } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#1", "-show_streams", "-show_frames", "-of", "json", file],
    { encoding: "utf8" })) as { streams: Array<Record<string, any>>; frames: Array<Record<string, any>> };
  const { codec_tag_string: tag, pix_fmt: format, color_range: range, color_space: matrix, color_transfer: transfer, color_primaries: primaries } = streams[0]!;
  const light = (frames[0]!.side_data_list ?? []).filter((data: any) => /Mastering|light level/.test(data.side_data_type));
  return { tag, colours: { format, range, matrix, transfer, primaries }, light };
}

beforeAll(async () => {
  await migrate(db);
  dir = mkdtempSync(join(tmpdir(), "tantalar-hdr-"));
  hls = join(dir, "a=it's, a [cache]; x:y");
  mkdirSync(hls);
  const chart = join(dir, "chart.png");
  ffmpeg([...PATCHES.flatMap(color => ["-f", "lavfi", "-i", `color=c=0x${color}:s=160x180:r=24:d=1`]),
    "-filter_complex", "[0][1][2][3]hstack=4[a];[4][5][6][7]hstack=4[b];[a][b]vstack,format=gbrp", "-frames:v", "1", chart]);
  // SDR white is 203 nits in HDR10 and in HLG (ITU-R BT.2408).
  for (const [name, transfer] of [["hdr10", "smpte2084"], ["hlg", "arib-std-b67"]] as const) {
    sources[name] = join(dir, `${name}.mkv`);
    ffmpeg(["-loop", "1", "-r", "24", "-t", "3", "-i", chart, "-vf",
      "format=gbrpf32le,setparams=color_primaries=bt709:color_trc=bt709:colorspace=gbr:range=pc,zscale=t=linear:npl=203,"
      + `zscale=p=bt2020:t=${transfer}:m=bt2020nc:r=tv:npl=203,format=yuv420p10le`,
      "-c:v", "libx265", "-preset", "ultrafast", "-crf", "12",
      "-x265-params", `log-level=error:keyint=24:colorprim=bt2020:transfer=${transfer}:colormatrix=bt2020nc:range=limited${name === "hdr10" ? `:hdr10=1:master-display=${MASTERING}:max-cll=1000,400` : ""}`,
      "-color_primaries", "bt2020", "-color_trc", transfer, "-colorspace", "bt2020nc", sources[name]]);
  }
  // Only the transfer is named, as in some files. The other colour facts are missing.
  sources.partTags = join(dir, "part-tags.mkv");
  ffmpeg(["-i", sources.hdr10!, "-c", "copy", "-bsf:v", "hevc_metadata=colour_primaries=2:matrix_coefficients=2",
    "-color_primaries", "unknown", "-colorspace", "unknown", sources.partTags]);
  sources.surround = join(dir, "surround.mkv");
  ffmpeg(["-i", sources.hdr10!, "-f", "lavfi", "-i", "sine=duration=3", "-c:v", "copy", "-c:a", "ac3", "-ac", "6", sources.surround]);
  sources.av1 = join(dir, "av1.mkv");
  ffmpeg(["-i", sources.hdr10!, "-c:v", "libsvtav1", "-preset", "12", "-g", "24", "-pix_fmt", "yuv420p10le",
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", sources.av1]);
  for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"])
    container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  await supervisor.mount({ id: "dev.tantalar.plugin.serving", version: "0.1.0", protocolVersion: 1,
    provides: ["dev.tantalar.capability.serving"], requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
    subscriptions: [], entry: { command: "node plugin.js" } }, {
    ffmpegCommand: FFMPEG, segmentsDir: hls, stateFile: join(dir, "state.json"), hangTimeoutMs: 60_000,
  });
  for (const [fileId, file] of Object.entries(sources)) {
    const { summary } = await probeMedia(file);
    expect(summary.hdr).toBe(true);
    await invoke("register-entry", { fileId, itemKey: fileId, title: fileId, kind: "movie", libraryId: "main", versionId: "default",
      container: "mkv", sizeBytes: 1, subtitles: [], ...summary });
  }
  await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
  await invoke("configure", { toneMap: true });
}, 60_000);

afterAll(async () => {
  await supervisor.stopAll();
  await db.destroy();
  cleanupTempDirectories();
});

describe("the colours of a converted HDR film", () => {
  it.each(["hdr10", "hlg", "partTags"])("shows %s with the colours of the original picture", async fileId => {
    const { segment, state, sessionId } = await play(fileId);
    expect(state.videoEncoder).toBe("libx264");
    const found = errors(segment);
    // Colours and greys stay. Only white gets darker, which leaves room for the lights above it.
    expect(Math.max(...found.slice(0, 7)), String(found)).toBeLessThanOrEqual(20);
    expect(found[7], String(found)).toBeLessThanOrEqual(30);
    const tags = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
      "stream=pix_fmt,color_range,color_space,color_transfer,color_primaries", "-of", "json", segment], { encoding: "utf8" });
    expect((JSON.parse(tags) as { streams: unknown[] }).streams[0]).toEqual(
      { pix_fmt: "yuv420p", color_range: "tv", color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709" });
    await invoke("close-session", { sessionId });
  });

  it("plays the film as before on a host that did not pass the test, and when FFmpeg refuses the tone mapping", async () => {
    const wrapper = join(dir, "ffmpeg-no-tone-map");
    const log = join(dir, "refused.log");
    writeFileSync(wrapper, `#!/bin/sh\ncase "$*" in *lut3d*) echo refused >> "${log}"; exit 1 ;; esac\nexec "${FFMPEG}" "$@"\n`, { mode: 0o700 });
    await invoke("configure", { toneMap: false, ffmpegCommand: wrapper });
    try {
      const plain = await play("hdr10");
      expect(Math.max(...errors(plain.segment))).toBeGreaterThan(80);
      expect(existsSync(log)).toBe(false);
      await invoke("close-session", { sessionId: plain.sessionId });
      await invoke("configure", { toneMap: true });
      const refused = await play("hdr10");
      expect(readFileSync(log, "utf8")).toBe("refused\n");
      expect(refused.state.closed).toBe(false);
      await invoke("close-session", { sessionId: refused.sessionId });
    } finally {
      await invoke("configure", { toneMap: true, ffmpegCommand: FFMPEG });
    }
  });
});

describe("an HDR film in a browser that shows it", () => {
  const HDR = { ...NONE, hlsFmp4: true, slidingHls: true, seeksToStart: true, maxVideoHeight: 2160, hlsAudioCodecs: ["ac3"],
    hlsHevcFormats: ["yuv420p", "yuv420p10le", "yuv420p10le/hdr10", "yuv420p10le/hlg"], hlsAv1Formats: ["yuv420p10le", "yuv420p10le/hdr10"] };

  it.each([["hdr10", "hvc1", 0], ["hlg", "hvc1", 0], ["av1", "av01", 0], ["surround", "hvc1", 2000]])("copies %s with its colours and the facts of its light", async (fileId, tag, position) => {
    const { decision, segment, sessionId, state } = await play(fileId, HDR, position);
    expect(state).toMatchObject({ videoEncoder: "copy" });
    // For an AirPlay receiver, the player asks again.
    expect(decision).toMatchObject({ browserOnly: true });
    expect(segment).toMatch(/\.m4s$/);
    const folder = join(hls, sessionId), whole = join(dir, `${fileId}.mp4`);
    writeFileSync(whole, Buffer.concat([readFileSync(join(folder, "init.mp4")), readFileSync(segment)]));
    const film = video(sources[fileId]!), copy = video(whole);
    expect(copy).toMatchObject({ tag, colours: film.colours, light: film.light });
    expect(film.colours).toEqual({ format: "yuv420p10le", range: "tv", matrix: "bt2020nc", transfer: fileId === "hlg" ? "arib-std-b67" : "smpte2084", primaries: "bt2020" });
    expect(copy.light).toHaveLength(fileId === "hdr10" || fileId === "surround" ? 2 : 0);
    // The init segment alone names the colours, before the first picture.
    expect(readFileSync(join(folder, "init.mp4")).includes(Buffer.from([...Buffer.from("colrnclx"), 0, 9, 0, fileId === "hlg" ? 18 : 16, 0, 9]))).toBe(true);
    if (fileId === "surround") expect(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name,channels", "-of", "csv=p=0", whole], { encoding: "utf8" })).toMatch(/^ac3,6\b/);
    expect(existsSync(join(folder, "tone-map.cube"))).toBe(false);
    await invoke("close-session", { sessionId });
  });

  it.each([
    ["names no kind", "hdr10", { hlsHevcFormats: ["yuv420p", "yuv420p10le"] }],
    ["names only the other kind", "hlg", { hlsHevcFormats: ["yuv420p10le", "yuv420p10le/hdr10"] }],
    ["does not take fMP4", "hdr10", { hlsFmp4: false }],
    ["chose a conversion", "hdr10", { playback: { mode: "transcode" } }],
    ["gets a film whose stream does not prove its kind", "partTags", {}],
  ])("converts the film for a player that %s", async (_name, fileId, caps) => {
    const { segment, sessionId, state } = await play(fileId, { ...HDR, ...caps });
    expect(state).toMatchObject({ videoEncoder: "libx264" });
    expect(segment).toMatch(/\.ts$/);
    expect(video(segment).colours).toMatchObject({ format: "yuv420p", transfer: "bt709", primaries: "bt709" });
    await invoke("close-session", { sessionId });
  });

  it.each([0, 2000])("converts with the right colours when the copy fails, from %d ms", async position => {
    const wrapper = join(dir, "ffmpeg-no-copy");
    writeFileSync(wrapper, `#!/bin/sh\ncase "$*" in *framecrc*) ;; *"-c:v copy"*) exit 1 ;; esac\nexec "${FFMPEG}" "$@"\n`, { mode: 0o700 });
    await invoke("configure", { ffmpegCommand: wrapper });
    try {
      const { decision, segment, sessionId, state } = await play("surround", HDR, position);
      expect(decision).toMatchObject({ videoEncoder: "copy" });
      expect(state).toMatchObject({ videoEncoder: "libx264", closed: false });
      expect(segment).toMatch(/\.ts$/);
      expect(Math.max(...errors(segment))).toBeLessThanOrEqual(30);
      await invoke("close-session", { sessionId });
    } finally {
      await invoke("configure", { ffmpegCommand: FFMPEG });
    }
  });

  it("learns the kind of a film when the server sends the facts again", async () => {
    const { summary: { hdrKind, ...summary } } = await probeMedia(sources.hdr10!);
    const older = { fileId: "older", itemKey: "older", title: "older", kind: "movie", libraryId: "main", versionId: "default", container: "mkv", sizeBytes: 1, subtitles: [], ...summary };
    sources.older = sources.hdr10!;
    await invoke("register-entry", older);
    const encoder = async () => ((await invoke("negotiate", { userId: "viewer", fileId: "older", capabilities: HDR, network: "local" })) as unknown as PlaybackNegotiation).decision;
    expect(await encoder()).toMatchObject({ videoEncoder: "libx264" });
    await invoke("update-media-facts", { ...older, hdrKind });
    expect(await encoder()).toMatchObject({ videoEncoder: "copy" });
  });
});

describe("the plan for an HDR film", () => {
  const entry: LibraryEntry = { fileId: "f", itemKey: "f", title: "f", kind: "movie", libraryId: "l", versionId: "v", container: "mkv",
    videoCodec: "hevc", audioCodec: "aac", sizeBytes: 1, subtitles: [], height: 2160, width: 3840, videoPixelFormat: "yuv420p10le",
    bitrateKbps: 60_000, durationMs: 7_200_000, hdr: true };
  const policy = { preferDirectPlay: true, localBitrateKbps: 40_000, remoteBitrateKbps: 8_000, maxConcurrentTranscodes: 2,
    hardwareAcceleration: "auto", defaultAudioLanguage: "und", defaultSubtitleLanguage: "und", subtitleMode: "manual" as const,
    transcodeCacheMaxBytes: 1 << 30, idleTimeoutMs: 60_000 };
  const base = { entry, audioCodec: "aac" as const, preferences: {}, policy, network: "local" as const, hardwareEncoders: [], toneMap: true };
  const filters = (input: Parameters<typeof planTranscode>[0]) => { const args = buildHlsArgs(planTranscode(input)); return args[args.indexOf("-vf") + 1]!; };

  it.each([
    ["libx264", [], []], ["h264_nvenc", ["h264_nvenc"], []], ["h264_nvenc", ["h264_nvenc"], ["h264_nvenc"]], ["h264_qsv", ["h264_qsv"], []],
    ["h264_vaapi", ["h264_vaapi"], []], ["h264_vaapi", ["h264_vaapi"], ["h264_vaapi"]], ["h264_videotoolbox", ["h264_videotoolbox"], []],
  ])("does not change the command of an SDR film for %s (%j, %j)", (videoEncoder, hardwareEncoders, gpuPictures) => {
    for (const height of [undefined, 720, 2160] as const) {
      const sdr = { ...base, entry: { ...entry, hdr: false }, preferences: height ? { height } : {}, hardwareEncoders, gpuPictures };
      const command = buildHlsArgs(planTranscode(sdr));
      expect(command).toContain(videoEncoder);
      expect(command.join(" ")).not.toMatch(/lut3d|zscale|setparams|hwdownload/);
      expect(command).toEqual(buildHlsArgs(planTranscode({ ...sdr, toneMap: false })));
    }
  });

  it("makes the picture small first, on the card when it can, and gives it back to VAAPI", () => {
    expect(filters({ ...base, entry: { ...entry, height: 1080, width: 1920 } })).toMatch(/^scale=-2:trunc\(min\(1080\\,ih\)\/2\)\*2,.*lut3d.*,format=yuv420p$/);
    expect(filters({ ...base, hardwareEncoders: ["h264_nvenc"], gpuPictures: ["h264_nvenc"] }))
      .toMatch(/^hwupload,scale_cuda=-2:trunc\(min\(1080\\,ih\)\/2\)\*2:passthrough=0:format=p010le,hwdownload,format=p010le,.*lut3d.*,format=yuv420p$/);
    for (const gpuPictures of [[], ["h264_vaapi"]])
      expect(filters({ ...base, hardwareEncoders: ["h264_vaapi"], gpuPictures })).toMatch(/lut3d.*,format=yuv420p,format=nv12,hwupload$/);
  });

  it("limits the picture to what is faster than the film", () => {
    const software = { ...base, preferences: { height: 2160 as const }, clientMaxHeight: 2160 };
    // Without a card, the processor also decodes the 2160 lines.
    expect(planTranscode(software)).toMatchObject({ videoEncoder: "libx264", maxHeight: 720, outputWidth: 1280, outputHeight: 720 });
    expect(planTranscode({ ...software, entry: { ...entry, height: 1080, width: 1920 } })).toMatchObject({ maxHeight: 1080, outputHeight: 1080 });
    expect(planTranscode({ ...software, preferences: { height: 480 } })).toMatchObject({ maxHeight: 480 });
    const wanted = { ...software, hardwareEncoders: ["h264_nvenc"] };
    expect(planTranscode(wanted)).toMatchObject({ toneMap: true, maxHeight: 1080, outputWidth: 1920, outputHeight: 1080 });
    expect(planTranscode({ ...wanted, toneMap: false })).toMatchObject({ maxHeight: 2160, outputHeight: 2160 });
  });

  it("copies up to the size and bitrate that an SDR film can have, and restarts with the limits of the conversion", () => {
    const wanted = { ...base, entry: { ...entry, hdrKind: "hdr10" as const, bitrateKbps: 30_000 }, clientMaxHeight: 2160, clientFmp4: true, slidingStream: true,
      clientHevcFormats: ["yuv420p10le", "yuv420p10le/hdr10"] };
    const copy = planTranscode(wanted);
    expect(copy).toMatchObject({ videoEncoder: "copy", fmp4: true, videoTag: "hvc1", outputHeight: 2160, encodeLimits: { maxHeight: 720, toneMap: true } });
    expect(copy.toneMap).toBeUndefined();
    // The same choice by hand, and a stream that keeps its parts.
    expect(planTranscode({ ...wanted, preferences: { height: 2160 } })).toMatchObject({ videoEncoder: "copy" });
    expect(planTranscode({ ...wanted, preferences: { height: 2160 }, slidingStream: false, policy: { ...policy, transcodeCacheMaxBytes: 2 ** 36 } })).toMatchObject({ videoEncoder: "copy" });
    for (const change of [{ preferences: { height: 1080 as const } }, { clientMaxHeight: 1080 }, { network: "remote" as const }, { policy: { ...policy, localBitrateKbps: 20_000 } },
      { entry: { ...wanted.entry, hdrKind: undefined } }, { entry: { ...wanted.entry, videoPixelFormat: "yuv420p12le" } }])
      expect(planTranscode({ ...wanted, ...change })).toMatchObject({ videoEncoder: "libx264", toneMap: true, audio: "copy" });
  });

  it("does not touch Dolby Vision without a normal base layer: the file names no HDR transfer", () => {
    const { summary, detail } = parseFfprobeOutput(JSON.stringify({ streams: [{ index: 0, codec_type: "video", codec_name: "hevc", width: 3840, height: 2160,
      pix_fmt: "yuv420p10le", side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 5, dv_bl_signal_compatibility_id: 0 }] }] }));
    expect(detail.streams[0]).toMatchObject({ videoRangeType: "DOVI", hdr: true });
    expect(summary.hdr).toBe(false);
    expect(planTranscode({ ...base, entry: { ...entry, ...summary } }).toneMap).toBeUndefined();
  });
});
