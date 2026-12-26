import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import type { PlaybackNegotiation } from "@tantalar/contracts";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { DEFAULT_HLS_FFMPEG_ARGS } from "../apps/server/src/kernel.js";

const dir = mkdtempSync(join(tmpdir(), "tantalar-hls-offset-"));
const input = join(dir, "source.mp4");
const db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
const container = new ServiceContainer();
const supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
  restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
  healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
const invoke = (operation: string, payload: Record<string, unknown> = {}) => container.resolve("dev.tantalar.capability.serving").invoke(operation, payload);
const caps = { canPlayContainers: [], canPlayVideo: [], canPlayAudio: [], canDirectSubtitles: ["srt", "vtt"] };
async function negotiate(startPositionMs?: unknown, fileId = "movie") {
  return await invoke("negotiate", { userId: "viewer", fileId, capabilities: caps, startPositionMs }) as unknown as PlaybackNegotiation;
}
function workerPid(sessionId: string): number {
  return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).workers.find((w: { sessionId: string }) => w.sessionId === sessionId).pid;
}
beforeAll(async () => {
  await migrate(db);
  execFileSync("/usr/bin/ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=duration=12:size=160x90:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:v", "libx264", "-threads", "1", "-preset", "ultrafast", "-g", "50", "-bf", "0", "-c:a", "aac", "-shortest", input]);
  for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"])
    container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  await supervisor.mount({ id: "dev.tantalar.plugin.serving", version: "0.1.0", protocolVersion: 1,
    provides: ["dev.tantalar.capability.serving"], requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
    subscriptions: [], entry: { command: "node plugin.js" } }, {
    ffmpegCommand: "/usr/bin/ffmpeg", ffmpegArgs: [...DEFAULT_HLS_FFMPEG_ARGS.slice(0, -1), "-force_key_frames", "expr:gte(t,n_forced*2)", DEFAULT_HLS_FFMPEG_ARGS.at(-1)!], segmentsDir: dir,
    stateFile: join(dir, "state.json"), hangTimeoutMs: 60_000,
  });
  const { policy } = await invoke("playback-policy") as unknown as { policy: Record<string, unknown> };
  await invoke("set-playback-policy", { ...policy, hardwareAcceleration: "software", maxConcurrentTranscodes: 1 });
  for (const fileId of ["movie", "unknown"]) await invoke("register-entry", {
    fileId, itemKey: fileId, title: fileId, kind: "movie", libraryId: "main", versionId: "default", container: "mp4",
    videoCodec: "h264", audioCodec: "aac", sizeBytes: 1, subtitles: [], ...(fileId === "movie" ? { durationMs: 12_000 } : {}),
  });
  await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
});
afterAll(async () => { await supervisor.stopAll(); await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

describe("HLS start offsets", () => {
  it.each([-1, 1.5, "5000", null, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid start position %s", async start => {
    await expect(negotiate(start)).rejects.toThrow(/startPositionMs/);
    await expect(invoke("open-session", { userId: "viewer", fileId: "movie", startPositionMs: start })).rejects.toThrow(/startPositionMs/);
  });
  it.each([0, 12_000, 12_001])("accepts the duration boundaries: %s", async start => {
    const { decision } = await negotiate(start);
    expect(decision).toMatchObject({ streamOffsetMs: start > 12_000 ? 0 : start, durationMs: 12_000 });
    await invoke("close-session", { sessionId: decision.sessionId });
    const explicit = await invoke("open-session", { userId: "viewer", fileId: "movie", startPositionMs: start }) as { sessionId: string };
    expect(explicit).toMatchObject({ streamOffsetMs: start > 12_000 ? 0 : start, durationMs: 12_000 });
    await invoke("close-session", { sessionId: explicit.sessionId });
  });
  it("keeps a zero offset when the title duration is unknown", async () => {
    const { decision } = await negotiate(5000, "unknown");
    expect(decision).toMatchObject({ streamOffsetMs: 0, durationMs: 0 });
    await invoke("close-session", { sessionId: decision.sessionId });
  });
  it("transcodes from the offset, maps title progress, and reaps a replaced worker", async () => {
    const { decision } = await negotiate(4250);
    expect(decision).toMatchObject({ streamOffsetMs: 4250, durationMs: 12_000 });
    const sessionId = decision.sessionId;
    try {
      await invoke("start-worker", { sessionId, inputPath: input });
      const pid = workerPid(sessionId);
      const playlist = join(dir, sessionId, "playlist.m3u8");
      await expect.poll(() => existsSync(playlist), { timeout: 15_000 }).toBe(true);
      const segment = readFileSync(playlist, "utf8").split("\n").find(line => line.endsWith(".ts"))!;
      const segmentPath = join(dir, sessionId, segment);
      const probe = JSON.parse(execFileSync("/usr/bin/ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "format=start_time:stream=start_time", "-of", "json", segmentPath], { encoding: "utf8" }));
      // HLS transport timestamps are local. hls.js removes the MPEG-TS origin.
      expect(Number(probe.streams[0].start_time)).toBeLessThan(2);
      // Compare decoded pixels with the accurately sought source frame.
      const pixels = (path: string, seek?: number) => execFileSync("/usr/bin/ffmpeg", ["-v", "error", ...(seek === undefined ? [] : ["-ss", String(seek)]), "-i", path,
        "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=32:18,format=gray", "-f", "rawvideo", "-"]);
      const actual = pixels(segmentPath);
      const errors = [4.20, 4.24, 4.28, 4.32, 4.36].map(time => {
        const expected = pixels(input, time);
        return { time, error: actual.reduce((sum, value, index) => sum + Math.abs(value - expected[index]!), 0) / actual.length };
      }).sort((a, b) => a.error - b.error);
      const errorMs = Math.abs(errors[0]!.time * 1000 - 4250);
      console.info(`HLS seek accuracy: requested 4250ms, matched ${errors[0]!.time * 1000}ms, error ${errorMs}ms`);
      expect(errorMs).toBeLessThanOrEqual(40);
      await invoke("session-touch", { sessionId, positionMs: 11_500, durationMs: 12_000 });
      await invoke("set-resume", { userId: "viewer", fileId: "movie", positionMs: 11_500, durationMs: 12_000 });
      expect(await invoke("resume-point", { userId: "viewer", fileId: "movie" })).toMatchObject({ resumePoint: { positionMs: 11_500, durationMs: 12_000 } });
      expect(await invoke("history", { userId: "viewer" })).toMatchObject({ history: [{ positionMs: 11_500, completed: true }] });
      await invoke("close-session", { sessionId });
      expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(join(dir, sessionId))).toBe(false);
      const replacement = await negotiate(8000);
      try {
        await invoke("start-worker", { sessionId: replacement.decision.sessionId, inputPath: input });
        expect(await invoke("session-state", { sessionId: replacement.decision.sessionId })).toMatchObject({ workerAlive: true });
      } finally { await invoke("close-session", { sessionId: replacement.decision.sessionId }); }
    } finally { await invoke("close-session", { sessionId }); }
  });
});
