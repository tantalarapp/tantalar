/**
 * A start, resume or seek that copies H.264 or HEVC from the keyframe before the position:
 * the real serving routes, the real plugin and real FFmpeg with small films.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { FastifyInstance } from "fastify";
import { migrate, openDatabase } from "@tantalar/db";
import type { PlaybackDecision } from "@tantalar/contracts";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { probeMedia } from "../apps/server/src/media-probe.js";
import { AIRPLAY_REQUEST_HEADER } from "../apps/server/src/airplay.js";
import { registerServingRoutes, waitForHlsFile, wakeDisk } from "../apps/server/src/serving.js";
import { readAnswer } from "../plugins/serving/src/copy-start.js";
import { readFmp4 } from "./support/fmp4.js";

// fastify is a dependency of the server package, not of the workspace root.
const Fastify = createRequire(resolve("apps/server/package.json"))("fastify") as () => FastifyInstance;
const FFMPEG = "/usr/bin/ffmpeg";
const FPS = 25;
const dir = mkdtempSync(join(tmpdir(), "tantalar-copy-start-"));
const media = join(dir, "media");
const hls = join(dir, "hls");
const db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
const container = new ServiceContainer();
const supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
  restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
  healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
const invoke = (operation: string, payload: Record<string, unknown> = {}) =>
  container.resolve("dev.tantalar.capability.serving").invoke(operation, payload) as Promise<Record<string, any>>;
const sources: Record<string, string> = {};
/** Milliseconds that the disk still needs. FFmpeg gets no data before that. */
let asleepUntil = 0;
const woken: string[] = [];
const app = Fastify();
const caps = { canPlayContainers: [], canPlayVideo: [], canPlayAudio: [], canDirectSubtitles: ["srt"], seeksToStart: true,
  hlsHevcFormats: ["yuv420p", "yuv420p10le"] };
type Hls = Extract<PlaybackDecision, { mode: "hls" }>;

const ffmpeg = (args: string[], encoding: "utf8" = "utf8") =>
  execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], { encoding, maxBuffer: 1e8 });
async function register(fileId: string, file: string, extra: Record<string, unknown> = {}) {
  sources[fileId] = file;
  const { summary } = await probeMedia(file);
  await invoke("register-entry", { fileId, itemKey: fileId, title: fileId, kind: "movie", libraryId: "main", versionId: "default",
    container: "mkv", sizeBytes: 1, subtitles: [], ...summary, ...extra });
}
const post = (url: string, payload: Record<string, unknown> = {}) => app.inject({ method: "POST", url, payload });
async function negotiate(fileId: string, startPositionMs: number, body: Record<string, unknown> = {}) {
  const response = await post(`/api/v1/negotiate/${fileId}`, { ...caps, startPositionMs, ...body });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().decision as Hls;
}
async function start(decision: Hls) {
  const response = await post(`/api/v1/hls/${decision.sessionId}/start`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as Record<string, unknown>;
}
const playlistOf = (decision: Hls) => join(hls, decision.sessionId, "playlist.m3u8");
const heldSeconds = (decision: Hls) => [...readFileSync(playlistOf(decision), "utf8").matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
async function complete(decision: Hls) {
  await expect.poll(async () => (await invoke("session-state", { sessionId: decision.sessionId })).transcodeComplete, { timeout: 20_000 }).toBe(true);
}
/** Each frame or packet of an input: its own time in seconds and a checksum. */
function rows(args: string[], select: string, format: string) {
  const output = ffmpeg([...args, "-map", `0:${select}:0`, "-f", format, "-"]);
  const [, num, den] = /#tb 0: (\d+)\/(\d+)/.exec(output)!;
  return output.split("\n").filter(line => line.startsWith("0,")).map(line => line.split(",").map(cell => cell.trim()))
    .map(cells => ({ at: Number(cells[2]) * Number(num) / Number(den), sum: cells[5]! }));
}
const pictures = (input: string) => rows(["-i", input, "-copyts", "-vsync", "0", "-enc_time_base", "1:90000"], "v", "framemd5");
// MPEG-TS adds a header to each AAC packet. The filter removes it, so that a packet has one checksum in each file.
const sounds = (input: string) => rows(["-i", input, "-copyts", "-c", "copy", "-bsf:a", "aac_adtstoasc"], "a", "framecrc");
const shifted = (list: Array<{ at: number; sum: string }>, seconds: number) => list.map(row => ({ at: row.at + seconds, sum: row.sum }));
/** Title times: zero is the first timestamp of the file. */
function source(fileId: string) {
  const file = sources[fileId]!;
  const start = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", file], { encoding: "utf8" }));
  return { picture: shifted(pictures(file), -start), sound: fileId === "silent" ? [] : shifted(sounds(file), -start) };
}
/** Title times by the reported offset: hls.js takes the first picture or sound of the stream as its zero. */
function stream(decision: Hls, silent = false) {
  const picture = pictures(playlistOf(decision)), sound = silent ? [] : sounds(playlistOf(decision));
  // A decoder leaves out the pictures of an open GOP that need older ones, but hls.js counts them.
  const packets = rows(["-i", playlistOf(decision), "-copyts", "-c", "copy"], "v", "framecrc");
  const zero = Math.min(...packets.map(row => row.at), sound[0]?.at ?? Infinity);
  const offset = decision.streamOffsetMs! / 1000 - zero;
  return { picture: shifted(picture, offset), sound: shifted(sound, offset) };
}
/** The largest distance between the title time of a stream row and the source row with the same checksum. */
function worstError(got: Array<{ at: number; sum: string }>, film: Array<{ at: number; sum: string }>) {
  const at = new Map(film.map(row => [row.sum, row.at]));
  expect(at.size).toBe(film.length);
  expect(got.length).toBeGreaterThan(0);
  expect(got.filter(row => !at.has(row.sum))).toHaveLength(0);
  return Math.max(...got.map(row => Math.abs(row.at - at.get(row.sum)!)));
}

/** Replaces FFmpeg only for the question about the start of a copy. */
async function answering(script: string, fail = "") {
  const wrapper = join(dir, "ffmpeg-answer");
  writeFileSync(wrapper, `#!/bin/bash\necho "$*" >> "${dir}/calls"\ncase "$*" in *framecrc*) ${script} ;; ${fail} esac\nexec "${FFMPEG}" "$@"\n`, { mode: 0o700 });
  rmSync(join(dir, "calls"), { force: true });
  await invoke("configure", { ffmpegCommand: wrapper });
}
const calls = () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];

beforeAll(async () => {
  await migrate(db);
  mkdirSync(media); mkdirSync(hls);
  for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"])
    container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  await supervisor.mount({ id: "dev.tantalar.plugin.serving", version: "0.1.0", protocolVersion: 1,
    provides: ["dev.tantalar.capability.serving"], requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
    subscriptions: [], entry: { command: "node plugin.js" } }, {
    ffmpegCommand: FFMPEG, segmentsDir: hls, stateFile: join(dir, "state.json"), hangTimeoutMs: 60_000,
  });
  const { policy } = await invoke("playback-policy");
  await invoke("set-playback-policy", { ...policy, hardwareAcceleration: "software" });
  await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
  registerServingRoutes(app, {
    invoke, requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
    prepareProbe: async () => true,
    resolvePath: (fileId: string) => sources[fileId] ?? null,
    mediaRoots: [media], hlsRoot: hls,
    wakeDisk: (file: string) => wakeDisk(file, 20_000, async path => {
      woken.push(path);
      await new Promise(done => setTimeout(done, Math.max(0, asleepUntil - Date.now())));
    }),
    resolveSegmentPath: (sessionId: string, segment: string) => join(hls, sessionId, segment),
  } as never);
  const seconds = 40;
  const film = (name: string, params: string, args: string[] = ["-c:a", "aac"], codec: "x264" | "x265" = "x264", format = codec === "x264" ? "yuv420p" : "yuv420p10le") => {
    const file = join(media, name);
    ffmpeg(["-f", "lavfi", "-i", `testsrc2=duration=${seconds}:size=320x180:rate=${FPS}`,
      // The tone rises by 200 Hz each second, so that its frequency names the title time and no two sound packets are equal.
      "-f", "lavfi", "-i", `aevalsrc='sin(2*PI*(300*t+100*t*t))':s=48000:d=${seconds}`,
      "-c:v", `lib${codec}`, "-preset", codec === "x264" ? "veryfast" : "ultrafast", "-threads", "2", "-pix_fmt", format,
      `-${codec}-params`, `scenecut=0:${params}`, ...args, file]);
    return file;
  };
  const closed = "keyint=250:min-keyint=250:bframes=3";
  const mkv = film("bframes.mkv", closed);
  await register("bframes-mkv", mkv);
  const mp4 = join(media, "bframes.mp4");
  ffmpeg(["-i", mkv, "-c", "copy", mp4]);
  await register("bframes-mp4", mp4, { container: "mp4" });
  await register("plain-mkv", film("plain.mkv", "keyint=250:min-keyint=250:bframes=0"));
  await register("open-gop", film("open.mkv", "keyint=100:min-keyint=100:bframes=3:open-gop=1"));
  await register("short-gop", film("short.mkv", "keyint=25:min-keyint=25:bframes=2"));
  await register("long-gop", film("long.mkv", "keyint=1000:min-keyint=1000:bframes=3"));
  await register("ac3", film("ac3.mkv", closed, ["-c:a", "ac3"]));
  const hevc = (gop: string) => `log-level=error:pools=2:keyint=250:min-keyint=250:bframes=4:${gop}`;
  await register("hevc", film("hevc.mkv", hevc("open-gop=0"), undefined, "x265"));
  // The default of x265.
  await register("hevc-open", film("hevc-open.mkv", hevc("open-gop=1"), undefined, "x265"));
  const surround = (codec: string) => ["-filter:a", "pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0", "-c:a", codec, "-b:a", "448k"];
  await register("h264-eac3", film("h264-eac3.mkv", closed, surround("eac3")));
  await register("hevc8-eac3", film("hevc8-eac3.mkv", hevc("open-gop=0"), surround("eac3"), "x265", "yuv420p"));
  await register("hevc-ac3", film("hevc-ac3.mkv", hevc("open-gop=1"), surround("ac3"), "x265"));
  const silentOpen = join(media, "hevc-silent.mkv");
  ffmpeg(["-i", sources["hevc-open"]!, "-an", "-c", "copy", silentOpen]);
  await register("hevc-silent", silentOpen);
  for (const [name, format] of [["av1", "yuv420p"], ["av1-10", "yuv420p10le"]] as const) {
    const file = join(media, `${name}.mkv`);
    ffmpeg(["-i", sources["h264-eac3"]!, "-c:a", "copy", "-pix_fmt", format, "-c:v", "libaom-av1", "-usage", "realtime", "-cpu-used", "8", "-threads", "2",
      "-b:v", "300k", "-g", "250", "-keyint_min", "250", file]);
    await register(name, file);
  }
  const late = join(media, "late.mkv");
  ffmpeg(["-i", mkv, "-c", "copy", "-output_ts_offset", "7.3", late]);
  await register("late-start", late);
  const transport = join(media, "late.ts");
  ffmpeg(["-i", mkv, "-c", "copy", "-muxdelay", "3", transport]);
  await register("transport", transport, { durationMs: seconds * 1000 });
  // A pipe cannot be rewritten, so this file has no index and no duration.
  const noIndex = join(media, "no-index.mkv");
  execFileSync("bash", ["-c", `"${FFMPEG}" -v error -i "$1" -c copy -f matroska - > "$2"`, "bash", mkv, noIndex]);
  await register("no-index", noIndex, { durationMs: seconds * 1000, bitrateKbps: 500 });
  const silent = join(media, "silent.mkv");
  ffmpeg(["-i", mkv, "-an", "-c", "copy", silent]);
  await register("silent", silent);
  // Keyframes only at 0 and 60 seconds, as in a screen recording.
  const rare = join(media, "rare.mkv");
  ffmpeg(["-f", "lavfi", "-i", `testsrc2=duration=62:size=160x90:rate=${FPS}`, "-c:v", "libx264", "-preset", "veryfast", "-threads", "2", "-pix_fmt", "yuv420p",
    "-force_key_frames", "0,60", "-x264-params", "scenecut=0:keyint=9999:bframes=2", rare]);
  await register("rare-keyframes", rare, { durationMs: 1_200_000 });
}, 120_000);
afterEach(async () => {
  for (const { sessionId, state } of (await invoke("playback-sessions")).sessions)
    if (state !== "ended") await invoke("close-session", { sessionId });
  await invoke("configure", { ffmpegCommand: FFMPEG });
});
afterAll(async () => {
  await app.close();
  await supervisor.stopAll();
  await db.destroy();
  rmSync(dir, { recursive: true, force: true });
});

describe("a copy that starts at a keyframe", () => {
  // 10.04 s is one frame after a keyframe: there, the seek of a B-frame film in MKV reaches the keyframe before it.
  it.each([
    ["bframes-mkv", 17_000, 10_000], ["bframes-mkv", 10_040, 0], ["bframes-mkv", 5_500, 0], ["bframes-mp4", 17_000, 10_000], ["bframes-mp4", 10_040, 10_000],
    ["plain-mkv", 17_000, 10_000], ["plain-mkv", 10_040, 10_000], ["open-gop", 3_000, 0], ["short-gop", 17_500, 17_000],
    ["late-start", 17_000, 10_000], ["transport", 10_040, 10_000], ["no-index", 17_000, 10_000], ["silent", 17_000, 10_000],
    ["bframes-mkv", 39_000, 30_000], ["bframes-mkv", 40_000, 30_000], ["bframes-mkv", 0, 0], ["late-start", 0, 0], ["silent", 0, 0],
    ["hevc", 0, 0], ["hevc", 17_000, 10_000], ["hevc-open", 0, 0], ["hevc-open", 17_000, 10_000], ["hevc-open", 39_000, 30_000],
  ])("%s at %i ms: each picture and sound keeps its title time", async (fileId, position, keyframe) => {
    const decision = await negotiate(fileId, position);
    expect(decision).toMatchObject({ mode: "hls", videoEncoder: "copy" });
    console.info(`${fileId} at ${position} ms starts at ${decision.streamOffsetMs} ms`);
    // The stream can start with the sound that the file holds before the keyframe, up to 0.4 seconds in MPEG-TS.
    expect(decision.streamOffsetMs! - keyframe).toBeGreaterThanOrEqual(-500);
    expect(decision.streamOffsetMs! - keyframe).toBeLessThanOrEqual(30);
    expect(await start(decision)).toMatchObject({ videoEncoder: "copy", ready: true });
    await complete(decision);
    const silent = fileId === "silent";
    const got = stream(decision, silent), film = source(fileId);
    const picture = worstError(got.picture, film.picture);
    const sound = silent ? 0 : worstError(got.sound, film.sound);
    console.info(`${fileId} at ${position} ms: largest error of the picture ${Math.round(picture * 1000)} ms, of the sound ${Math.round(sound * 1000)} ms`);
    expect(Math.max(picture, sound)).toBeLessThan(0.005);
    // The stream holds the position itself.
    if (position < 40_000) expect(got.picture.some(row => Math.abs(row.at * 1000 - position) <= 1000 / FPS + 1)).toBe(true);
  }, 30_000);

  it("keeps sound that it converts at its title time", async () => {
    const decision = await negotiate("ac3", 17_000);
    expect(decision.videoEncoder).toBe("copy");
    await start(decision);
    await complete(decision);
    // The frequency of the tone at a stream time names the title time.
    const pcm = execFileSync(FFMPEG, ["-v", "error", "-i", playlistOf(decision), "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"], { maxBuffer: 1e8 });
    for (const at of [1, 7, 20]) {
      let crossings = 0;
      for (let i = (at - 0.5) * 48_000; i < (at + 0.5) * 48_000; i++)
        if (pcm.readInt16LE(i * 2) < 0 && pcm.readInt16LE(i * 2 + 2) >= 0) crossings++;
      expect(Math.abs((crossings - 300) / 200 - (decision.streamOffsetMs! / 1000 + at))).toBeLessThan(0.05);
    }
  }, 30_000);

  it("serves the segment with the position at once, although a long film is read at a limited speed", async () => {
    await register("feature", sources["bframes-mkv"]!, { durationMs: 1_200_000 });
    await register("hevc-feature", sources["hevc-open"]!, { durationMs: 1_200_000 });
    for (const [fileId, position] of [["feature", 10_300], ["feature", 10_040], ["feature", 0], ["hevc-feature", 0], ["hevc-feature", 10_300]] as const) {
      const decision = await negotiate(fileId, position);
      expect(decision.videoEncoder).toBe("copy");
      const began = performance.now();
      await start(decision);
      const elapsed = performance.now() - began;
      console.info(`${fileId} at ${position} ms: ready after ${Math.round(elapsed)} ms with ${heldSeconds(decision)} s`);
      expect(heldSeconds(decision)).toBeGreaterThanOrEqual((position - decision.streamOffsetMs!) / 1000);
      // At 2.5 times real time the rest of the segment takes 3.9 seconds.
      expect(elapsed).toBeLessThan(3_000);
      await invoke("close-session", { sessionId: decision.sessionId });
    }
  }, 30_000);

  it("does not answer before the stream holds the position, also when the file comes slowly", async () => {
    await register("feature", sources["bframes-mkv"]!, { durationMs: 1_200_000 });
    // Without the input offset, FFmpeg reads the segment after the keyframe at 2.5 times real time.
    await answering(`exec "${FFMPEG}" "$@"`, `*"-c:v copy"*) exec "${FFMPEG}" "\${@/#-15/0}" ;;`);
    const decision = await negotiate("feature", 10_040);
    expect(decision).toMatchObject({ videoEncoder: "copy", streamOffsetMs: 0 });
    await start(decision);
    expect(heldSeconds(decision)).toBeGreaterThanOrEqual(10.04);
  }, 20_000);

  it("waits for the segment that holds the position", async () => {
    const playlist = join(dir, "waiting.m3u8");
    writeFileSync(playlist, "#EXTM3U\n#EXTINF:9.969000,\nseg00000.ts\n");
    expect(await waitForHlsFile(playlist, 300)).toBe(true);
    let ready = false;
    const waiting = waitForHlsFile(playlist, 10_000, 10.013).then(result => { ready = true; return result; });
    await new Promise(done => setTimeout(done, 300));
    expect(ready).toBe(false);
    writeFileSync(playlist, "#EXTM3U\n#EXTINF:9.969000,\nseg00000.ts\n#EXTINF:10.010000,\nseg00001.ts\n");
    expect(await waiting).toBe(true);
    // The last segment ends the film, and at the limit the player starts with what there is.
    writeFileSync(playlist, "#EXTM3U\n#EXTINF:2.0,\nseg00000.ts\n#EXT-X-ENDLIST\n");
    expect(await waitForHlsFile(playlist, 10_000, 60)).toBe(true);
    writeFileSync(playlist, "#EXTM3U\n#EXTINF:2.0,\nseg00000.ts\n");
    expect(await waitForHlsFile(playlist, 250, 60)).toBe(true);
  });

  it("lists the session at the asked position, not at the keyframe", async () => {
    const decision = await negotiate("bframes-mkv", 17_000);
    const { sessions } = await invoke("playback-sessions");
    expect(sessions.find((row: { sessionId: string }) => row.sessionId === decision.sessionId)).toMatchObject({ positionMs: 17_000 });
  });
});

describe("a stream with fMP4 segments", () => {
  const fmp4 = { hlsFmp4: true, hlsAv1Formats: ["yuv420p", "yuv420p10le"], hlsAudioCodecs: ["ac3", "eac3"] };
  const folder = (decision: Hls) => join(hls, decision.sessionId);
  const parts = (decision: Hls) => readdirSync(folder(decision)).filter(name => name.endsWith(".m4s")).sort();
  const read = (decision: Hls) => readFmp4(readFileSync(join(folder(decision), "init.mp4")), parts(decision).map(name => readFileSync(join(folder(decision), name))));
  const channels = (input: string) => execFileSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name,channels", "-of", "csv=p=0", input], { encoding: "utf8" }).split("\n")[0]!.replace(/,$/, "");
  const packets = (input: string, select: string) => rows(["-i", input, "-copyts", "-c", "copy"], select, "framecrc");
  /** The time that hls.js calls zero: the first decode time of a fragment. */
  const zero = ({ video, audio }: ReturnType<typeof read>) => Math.min(video!.fragments[0]!, audio?.fragments[0] ?? Infinity);

  it.each([
    ["hevc8-eac3", 0, 0, "hvc1", "eac3,6"], ["hevc8-eac3", 17_000, 10_000, "hvc1", "eac3,6"], ["hevc-ac3", 0, 0, "hvc1", "ac3,6"], ["hevc-ac3", 17_000, 10_000, "hvc1", "ac3,6"],
    ["hevc-silent", 17_000, 10_000, "hvc1", null], ["av1", 0, 0, "av01", "eac3,6"], ["av1", 17_000, 10_000, "av01", "eac3,6"], ["av1-10", 17_000, 10_000, "av01", "eac3,6"],
    ["h264-eac3", 0, 0, "avc1", "eac3,6"], ["h264-eac3", 17_000, 10_000, "avc1", "eac3,6"],
  ])("copies the picture and the sound of %s at %i ms", async (fileId, position, keyframe, codec, sound) => {
    const decision = await negotiate(fileId, position, fmp4);
    expect(decision).toMatchObject({ videoEncoder: "copy", browserOnly: true });
    expect(Math.abs(decision.streamOffsetMs! - keyframe)).toBeLessThanOrEqual(500);
    await start(decision);
    await complete(decision);
    expect(readFileSync(playlistOf(decision), "utf8")).toContain('#EXT-X-MAP:URI="init.mp4"');
    const stream = read(decision);
    expect(stream.video!.codec).toBe(codec);
    // Not each browser reads an edit list, so the fragments must hold the times.
    expect(stream.editLists).toBe(0);
    const start0 = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", sources[fileId]!], { encoding: "utf8" }));
    const error = (select: "v" | "a", times: number[]) => {
      const copied = packets(playlistOf(decision), select);
      expect(copied).toHaveLength(times.length);
      return worstError(copied.map(({ sum }, index) => ({ sum, at: times[index]! - zero(stream) + decision.streamOffsetMs! / 1000 })), shifted(packets(sources[fileId]!, select), -start0));
    };
    // Pictures before the first keyframe of an open GOP have no exact time in MKV after a seek, and no player shows them.
    if (!(codec === "hvc1" && fileId !== "hevc8-eac3" && position > 0)) expect(error("v", stream.video!.times)).toBeLessThan(0.005);
    else expect(Math.abs(stream.video!.times[0]! - zero(stream) + decision.streamOffsetMs! / 1000 - keyframe / 1000)).toBeLessThan(0.03);
    if (!sound) return;
    expect(error("a", stream.audio!.times)).toBeLessThan(0.005);
    expect(channels(playlistOf(decision))).toBe(sound);
  }, 30_000);

  it("keeps surround sound at its title time beside a converted picture", async () => {
    for (const position of [0, 17_000]) {
      const decision = await negotiate("h264-eac3", position, { ...fmp4, playback: { mode: "transcode" } });
      expect(decision).toMatchObject({ videoEncoder: "libx264", streamOffsetMs: position, browserOnly: true });
      await start(decision);
      await complete(decision);
      const stream = read(decision);
      expect(channels(playlistOf(decision))).toBe("eac3,6");
      const sound = packets(playlistOf(decision), "a");
      const error = worstError(sound.map(({ sum }, index) => ({ sum, at: stream.audio!.times[index]! - zero(stream) + position / 1000 })), packets(sources["h264-eac3"]!, "a"));
      expect(error).toBeLessThan(0.04);
      // No sound comes before the first picture: a player would wait on a black screen.
      expect(stream.audio!.times[0]! - stream.video!.times[0]!).toBeGreaterThan(-0.03);
    }
  }, 30_000);

  it.each([
    ["does not name fMP4", "hevc8-eac3", { hlsFmp4: undefined }, "copy"], ["sends another value", "hevc8-eac3", { hlsFmp4: "true" }, "copy"],
    ["cannot take the picture and the sound", "av1", { hlsAv1Formats: undefined, hlsAudioCodecs: [] }, "libx264"],
    ["needs nothing that MPEG-TS does not have", "bframes-mkv", {}, "copy"],
  ])("stays with MPEG-TS and AAC when a player %s", async (_name, fileId, change, videoEncoder) => {
    const decision = await negotiate(fileId, 0, { ...fmp4, ...change });
    expect(decision).toMatchObject({ videoEncoder });
    expect(decision).not.toHaveProperty("browserOnly");
    await start(decision);
    expect(readFileSync(playlistOf(decision), "utf8")).not.toContain("EXT-X-MAP");
    expect(readdirSync(folder(decision))).toContain("seg00000.ts");
    expect(readdirSync(folder(decision))).not.toContain("init.mp4");
    expect(channels(playlistOf(decision))).toMatch(/^aac,/);
  });

  it("copies AAC sound from an MPEG-TS film beside the picture", async () => {
    const file = join(media, "hevc.ts");
    ffmpeg(["-i", sources["hevc"]!, "-c", "copy", file]);
    await register("hevc-ts", file);
    const decision = await negotiate("hevc-ts", 0, fmp4);
    expect(await start(decision)).toMatchObject({ videoEncoder: "copy" });
    expect(read(decision)).toMatchObject({ video: { codec: "hvc1" }, audio: { codec: "mp4a" } });
  });

  it("converts an HDR film as before", async () => {
    await register("hdr", sources["hevc-ac3"]!, { hdr: true });
    const decision = await negotiate("hdr", 0, fmp4);
    expect(decision).toMatchObject({ videoEncoder: "libx264" });
    expect(decision).not.toHaveProperty("browserOnly");
  });

  it("serves the init segment and the parts with their content type", async () => {
    const decision = await negotiate("hevc8-eac3", 0, fmp4);
    await start(decision);
    const get = (name: string) => app.inject({ url: `/api/v1/hls/${decision.sessionId}/0/${name}` });
    const init = await get("init.mp4"), part = await get("seg00000.m4s");
    expect([init.statusCode, init.headers["content-type"], init.rawPayload.toString("latin1", 4, 8)]).toEqual([200, "video/mp4", "ftyp"]);
    expect([part.statusCode, part.headers["content-type"]]).toEqual([200, "video/mp4"]);
  });

  it("leaves nothing of a failed copy for the encoder after it", async () => {
    // The copy writes its files and fails before the playlist.
    await answering(`exec "${FFMPEG}" "$@"`, `*"-c:v copy"*) out="\${@: -1}"; echo old > "\${out%/*}/init.mp4"; echo old > "\${out%/*}/seg00000.m4s"; exit 1 ;;`);
    for (const position of [0, 17_000]) {
      const decision = await negotiate("hevc8-eac3", position, fmp4);
      expect(decision.videoEncoder).toBe("copy");
      expect(await start(decision)).toMatchObject({ videoEncoder: "libx264", ready: true });
      expect(readdirSync(folder(decision)).filter(name => !name.endsWith(".ts") && !name.endsWith(".tmp"))).toEqual(["playlist.m3u8"]);
      expect(channels(playlistOf(decision))).toBe("aac,2");
    }
  }, 30_000);

  it("converts the sound when the encoder fails beside copied sound", async () => {
    await answering(`exec "${FFMPEG}" "$@"`, `*"-c:a copy"*) exit 1 ;;`);
    const decision = await negotiate("h264-eac3", 17_000, { ...fmp4, playback: { mode: "transcode" } });
    expect(await start(decision)).toMatchObject({ videoEncoder: "libx264", ready: true });
    expect(channels(playlistOf(decision))).toBe("aac,2");
  }, 20_000);

  it("starts a page that can send the video to an AirPlay receiver at the keyframe only for a stream that the receiver does not get", async () => {
    const ask = async (fileId: string) => (await app.inject({ method: "POST", url: `/api/v1/negotiate/${fileId}`, headers: { [AIRPLAY_REQUEST_HEADER]: "1" },
      payload: { ...caps, ...fmp4, startPositionMs: 17_000 } })).json().decision;
    expect(await ask("hevc8-eac3")).toMatchObject({ videoEncoder: "copy", browserOnly: true });
    expect(await ask("bframes-mkv")).toMatchObject({ videoEncoder: "libx264", streamOffsetMs: 17_000 });
  });
});

describe("a disk that sleeps", () => {
  /** FFmpeg waits for the disk too, as it does with a real one. */
  const sleep = async (ms: number) => {
    asleepUntil = Date.now() + ms;
    woken.length = 0;
    const script = `now=$(date +%s%3N); left=$(( ${asleepUntil} - now )); if [ $left -gt 0 ]; then sleep $(( left / 1000 + 1 )); fi`;
    const wrapper = join(dir, "ffmpeg-asleep");
    writeFileSync(wrapper, `#!/bin/bash\n${script}\nexec "${FFMPEG}" "$@"\n`, { mode: 0o700 });
    await invoke("configure", { ffmpegCommand: wrapper });
  };
  it.each([["the start", 0, 0], ["a resume", 17_000, 10_000]])("still copies the film from %s after 14 seconds", async (_name, position, offset) => {
    await sleep(14_000);
    const decision = await negotiate("bframes-mkv", position);
    expect(decision).toMatchObject({ videoEncoder: "copy" });
    expect(Math.abs(decision.streamOffsetMs! - offset)).toBeLessThanOrEqual(500);
    expect(await start(decision)).toMatchObject({ videoEncoder: "copy", ready: true });
    expect(new Set(woken)).toEqual(new Set([sources["bframes-mkv"]]));
  }, 40_000);

  it("wakes the disk of the chosen version", async () => {
    await register("two-a", sources["bframes-mkv"]!, { itemKey: "two", versionId: "a" });
    await register("two-b", sources["short-gop"]!, { itemKey: "two", versionId: "b" });
    woken.length = 0;
    const response = await post("/api/v1/negotiate/two-a?versionId=b", { ...caps, startPositionMs: 17_500 });
    expect(response.json()).toMatchObject({ fileId: "two-b", decision: { videoEncoder: "copy" } });
    expect(woken).toContain(sources["short-gop"]);
  });

  it("gives up on a disk that never answers, and leaves an unreadable file to FFmpeg", async () => {
    const began = performance.now();
    await wakeDisk("film", 200, () => new Promise(() => undefined));
    expect(performance.now() - began).toBeGreaterThanOrEqual(190);
    await expect(wakeDisk(join(media, "missing.mkv"))).resolves.toBeUndefined();
    const empty = join(dir, "empty.mkv");
    writeFileSync(empty, "");
    await expect(wakeDisk(empty)).resolves.toBeUndefined();
  });
});

describe("the answer of FFmpeg", () => {
  const rows = (...packets: Array<[stream: number, pts: number | string]>) =>
    ["#tb 0: 1/1000", "#tb 1: 1/1000", "#tb 2: 1/48000", ...packets.map(([stream, pts]) => `${stream}, ${pts}, ${pts}, 41, 9, 0x1`)].join("\n") + "\n";
  it("is the first sound or picture", () => {
    expect(readAnswer(rows([0, 10_000], [1, 10_000], [0, 10_160], [2, 480_100]), 17_000)).toBe(10_000);
    expect(readAnswer(rows([2, 476_640], [0, 10_000], [1, 10_000]), 17_000)).toBe(9_930);
    expect(readAnswer(rows([0, 10_000], [1, 10_000]), 10_000)).toBe(10_000);
    // The sound of an MP4 file can start a little before the film.
    expect(readAnswer(rows([2, -1_024], [0, 0], [1, 0]), 500)).toBe(0);
  });
  it("is the first picture of an fMP4 stream, also when an open GOP shows older pictures after it", () => {
    const answer = rows([0, 10_000], [1, 10_000], [0, 9_840], [2, 480_100]);
    expect(readAnswer(answer, 17_000)).toBe(9_840);
    expect(readAnswer(answer, 17_000, true)).toBe(10_000);
    expect(readAnswer(rows([2, 476_640], [0, 10_000], [1, 10_000]), 17_000, true)).toBe(9_930);
  });
  it.each([
    ["is empty", ""], ["has no packets", rows()], ["has no time base", "0, 10000, 10000, 40, 9, 0x1\n1, 10000, 10000, 40, 9, 0x1\n"],
    ["has no times", rows([0, "NOPTS"], [1, "NOPTS"])], ["has an unknown time", rows([0, "-9223372036854775808"], [1, "-9223372036854775808"], [2, 480_000])], ["is after the position", rows([0, 17_001], [1, 17_001], [2, 0])],
    ["is not an IDR picture", rows([0, 10_000], [2, 480_000])], ["has an IDR picture only later", rows([0, 10_000], [0, 10_400], [1, 10_400])],
    ["is more than 15 seconds before the position", rows([0, 1_999], [1, 1_999])],
  ])("is not used when it %s", (_name, output) => {
    expect(readAnswer(output, 17_000)).toBeNull();
  });
});

describe("a start position that still converts", () => {
  const exact = async (fileId: string, position: number, body: Record<string, unknown> = {}) => {
    const decision = await negotiate(fileId, position, body);
    expect(decision).toMatchObject({ mode: "hls", videoEncoder: "libx264", streamOffsetMs: position });
    return decision;
  };

  it("converts when the keyframe is more than 15 seconds before the position", async () => {
    await exact("long-gop", 15_500);
    expect(await negotiate("long-gop", 14_500)).toMatchObject({ videoEncoder: "copy", streamOffsetMs: 0 });
  });
  it("converts at a keyframe of an open GOP, where a player cannot start", async () => {
    await exact("open-gop", 17_000);
  });
  it("converts when FFmpeg reaches a keyframe after the position", async () => {
    // The seek in an MPEG-TS film goes to the next keyframe, at 20 seconds.
    await exact("transport", 17_000);
  });
  it("copies from the beginning for a position after the end", async () => {
    expect(await negotiate("bframes-mkv", 40_001 + 60_000)).toMatchObject({ videoEncoder: "copy", streamOffsetMs: 0 });
  });
  it("converts when the player cannot seek by itself, and when the viewer chose a conversion", async () => {
    await answering("exit 9");
    await exact("bframes-mkv", 17_000, { seeksToStart: undefined });
    await exact("bframes-mkv", 17_000, { seeksToStart: "true" });
    await exact("bframes-mkv", 17_000, { playback: { mode: "transcode" } });
    await exact("bframes-mkv", 17_000, { maxVideoHeight: 144 });
    expect(calls()).toEqual([]);
  });
  it.each([
    ["fails", "exit 1"], ["answers and fails", "\"${FFMPEG}\" \"$@\"; exit 1".replace("${FFMPEG}", FFMPEG)], ["gives nothing", "exit 0"],
  ])("converts when the question %s", async (_name, script) => {
    await answering(script);
    await exact("bframes-mkv", 17_000);
    expect(calls()).toHaveLength(1);
  });
  it("converts after the time limit, and other calls do not wait", async () => {
    await answering("exec sleep 30");
    const began = performance.now();
    const waiting = exact("bframes-mkv", 17_000);
    await expect.poll(calls).toHaveLength(1);
    const other = performance.now();
    await invoke("browse", { userId: "viewer" });
    expect(performance.now() - other).toBeLessThan(500);
    await waiting;
    expect(performance.now() - began).toBeLessThan(11_000);
  }, 20_000);
  it.each([
    ["names no HEVC format", undefined], ["names another format", ["yuv420p"]], ["sends another value", "yuv420p10le"],
  ])("converts HEVC for a player that %s", async (_name, hlsHevcFormats) => {
    await exact("hevc", 17_000, { hlsHevcFormats });
    await exact("hevc", 0, { hlsHevcFormats });
  });
  it.each([
    ["the home network", "192.168.1.20", {}, "copy"],
    ["a proxy that names a home address", "172.18.0.2", { "x-forwarded-for": "192.168.1.20, 172.18.0.1" }, "copy"],
    ["another network", "203.0.113.5", {}, "libx264"],
    ["a proxy that names another network", "172.18.0.2", { "x-forwarded-for": "203.0.113.5" }, "libx264"],
    ["a proxy after a false home address", "172.18.0.2", { "x-forwarded-for": "192.168.1.20, 203.0.113.5" }, "libx264"],
    ["a proxy with the standard header", "172.18.0.2", { forwarded: "for=203.0.113.5" }, "libx264"],
  ])("for a viewer from %s", async (_name, remoteAddress, headers, videoEncoder) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/negotiate/bframes-mkv", remoteAddress, headers, payload: { ...caps, startPositionMs: 17_000 } });
    expect(response.json().decision).toMatchObject({ videoEncoder });
  });
  it("for a page that can send the video to an AirPlay receiver", async () => {
    const response = await app.inject({ method: "POST", url: "/api/v1/negotiate/bframes-mkv", headers: { [AIRPLAY_REQUEST_HEADER]: "1" }, payload: { ...caps, startPositionMs: 17_000 } });
    expect(response.json().decision).toMatchObject({ videoEncoder: "libx264", streamOffsetMs: 17_000 });
  });
  it("never takes the source path from the request", async () => {
    await answering("exit 1");
    const outside = join(dir, "outside.mkv");
    writeFileSync(outside, "x");
    const named = { inputPath: outside, inputPaths: { "bframes-mkv": outside } };
    await exact("bframes-mkv", 17_000, { ...named, seeksToStart: undefined });
    expect(calls()).toEqual([]);
    await exact("bframes-mkv", 17_000, named);
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toContain(sources["bframes-mkv"]);
    // A catalog path that leaves the media roots gets no question either.
    const inside = sources["bframes-mkv"]!;
    const link = join(media, "link.mkv");
    symlinkSync(outside, link);
    sources["bframes-mkv"] = link;
    try { await exact("bframes-mkv", 17_000); } finally { sources["bframes-mkv"] = inside; }
    expect(calls()).toHaveLength(1);
  });
  it("starts exactly at the asked position for Jellyfin clients and explicit sessions", async () => {
    await answering("exit 9");
    const paths = { inputPath: sources["bframes-mkv"], inputPaths: { "bframes-mkv": sources["bframes-mkv"] }, capabilities: caps, seeksToStart: true };
    // apps/server/src/jellyfin/routes-stream.ts opens its sessions with this call.
    expect(await invoke("open-session", { userId: "viewer", fileId: "bframes-mkv", mode: "hls", startPositionMs: 17_000, ...paths }))
      .toMatchObject({ videoEncoder: "libx264", streamOffsetMs: 17_000 });
    expect((await post("/api/v1/transcode-session", { fileId: "bframes-mkv", startPositionMs: 17_000, ...paths })).json())
      .toMatchObject({ videoEncoder: "libx264", streamOffsetMs: 17_000 });
    expect(calls()).toEqual([]);
  });
  it("starts no worker for a client that leaves while FFmpeg reads", async () => {
    await answering("sleep 1");
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const before = (await invoke("playback-sessions")).sessions.length;
    const leave = new AbortController();
    const request = fetch(`${url}/api/v1/negotiate/bframes-mkv`, { method: "POST", signal: leave.signal,
      headers: { "content-type": "application/json" }, body: JSON.stringify({ ...caps, startPositionMs: 17_000 }) });
    await expect.poll(calls).toHaveLength(1);
    leave.abort();
    await expect(request).rejects.toThrow();
    // The session without a viewer closes at the idle limit, as each abandoned session.
    await expect.poll(async () => (await invoke("playback-sessions")).sessions.length, { timeout: 5_000 }).toBe(before + 1);
    expect(calls()).toHaveLength(1);
    expect((await invoke("playback-sessions")).sessions[0]).toMatchObject({ positionMs: 17_000 });
  });
  it("refuses a viewer who loses access while FFmpeg reads", async () => {
    await answering("sleep 1");
    const waiting = post("/api/v1/negotiate/bframes-mkv", { ...caps, startPositionMs: 17_000 });
    await expect.poll(calls).toHaveLength(1);
    await invoke("set-viewer", { userId: "viewer", libraries: [] });
    try { expect((await waiting).statusCode).toBe(403); } finally { await invoke("set-viewer", { userId: "viewer", libraries: ["main"] }); }
  });
});

describe("a copy that fails", () => {
  it("restarts once with the encoder at the same stream offset", async () => {
    await answering(`exec "${FFMPEG}" "$@"`, `*"-c:v copy"*) exit 1 ;;`);
    const decision = await negotiate("bframes-mkv", 17_000);
    expect(decision.videoEncoder).toBe("copy");
    expect(await start(decision)).toMatchObject({ videoEncoder: "libx264", ready: true });
    await complete(decision);
    expect(calls().filter(call => call.includes("-f hls"))).toHaveLength(2);
    const picture = pictures(playlistOf(decision));
    // The encoder starts with the picture at the promised offset.
    const pixels = (input: string, seconds: number) => execFileSync(FFMPEG, ["-v", "error", "-ss", String(seconds), "-i", input,
      "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=32:18,format=gray", "-f", "rawvideo", "-"]);
    const difference = (a: Buffer, b: Buffer) => a.reduce((sum, value, index) => sum + Math.abs(value - b[index]!), 0) / a.length;
    const firstSegment = join(hls, decision.sessionId, "seg00000.ts");
    const first = pixels(firstSegment, 0);
    const offset = decision.streamOffsetMs! / 1000;
    const near = [-3, -2, -1, 0, 1, 2, 3].map(frame => ({ frame, error: difference(first, pixels(sources["bframes-mkv"]!, offset + frame / FPS)) }));
    expect(Math.abs(near.sort((a, b) => a.error - b.error)[0]!.frame)).toBeLessThanOrEqual(1);
    expect(picture.length / FPS).toBeGreaterThan(40 - offset - 0.5);
  }, 30_000);
  it.each([
    ["the next keyframe is far away", "rare-keyframes", 12_000, false], ["the copy writes nothing", "bframes-mkv", 17_000, true],
    ["the first segment does not end", "rare-keyframes", 0, false],
  ])("gives way to the encoder when %s", async (_name, fileId, position, blocked) => {
    if (blocked) await answering(`exec "${FFMPEG}" "$@"`, `*"-c:v copy"*) exec sleep 60 ;;`);
    const decision = await negotiate(fileId, position);
    expect(decision.videoEncoder).toBe("copy");
    const began = performance.now();
    expect(await start(decision)).toMatchObject({ videoEncoder: "libx264", ready: true });
    console.info(`${fileId}: ready after ${Math.round(performance.now() - began)} ms`);
    expect(heldSeconds(decision)).toBeGreaterThan(0);
  }, 30_000);
  it("restarts once with the encoder at the start of a film", async () => {
    await answering("", `*"-c:v copy"*) exit 1 ;;`);
    const decision = await negotiate("hevc", 0);
    expect(decision).toMatchObject({ videoEncoder: "copy", streamOffsetMs: 0 });
    expect(await start(decision)).toMatchObject({ videoEncoder: "libx264", ready: true });
    await complete(decision);
    expect(pictures(playlistOf(decision)).length).toBeGreaterThan(39 * FPS);
  }, 30_000);
  it("closes the session when the encoder fails too", async () => {
    await answering(`exec "${FFMPEG}" "$@"`, `*"-f hls"*) exit 1 ;;`);
    const decision = await negotiate("bframes-mkv", 17_000);
    await invoke("start-worker", { sessionId: decision.sessionId, inputPath: sources["bframes-mkv"] });
    await expect.poll(async () => (await invoke("session-state", { sessionId: decision.sessionId })).closeReason).toBe("worker_failed");
    expect(calls().filter(call => call.includes("-f hls"))).toHaveLength(2);
  });
});
