import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventTypes } from "@tantalar/contracts";
import type { ChildProcess } from "node:child_process";
import type { PluginContext, PluginDefinition } from "@tantalar/plugin-sdk";

const state = vi.hoisted(() => ({ plugin: undefined as PluginDefinition | undefined, spawn: vi.fn() }));
vi.mock("@tantalar/plugin-sdk", () => ({ definePlugin: (definition: PluginDefinition) => definition, revisionChanged: () => undefined,
  runPlugin: (definition: PluginDefinition) => { state.plugin = definition; } }));
vi.mock("node:child_process", () => ({ spawn: state.spawn }));

let dir: string;
let child: ChildProcess;
let children: ChildProcess[];
let context: PluginContext;
let invoke: (operation: string, payload?: Record<string, unknown>) => Promise<any>;
beforeEach(async () => {
  vi.useFakeTimers(); vi.resetModules();
  children = [];
  dir = mkdtempSync(join(tmpdir(), "tantalar-worker-close-"));
  state.spawn.mockImplementation(() => {
    child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, kill: vi.fn(() => true) }) as unknown as ChildProcess;
    children.push(child);
    return child;
  });
  await import("../plugins/serving/src/plugin.js");
  context = { config: { maxWorkers: 1, ffmpegArgs: [], stateFile: join(dir, "state.json"), segmentsDir: dir },
    emit: vi.fn().mockResolvedValue(undefined), log: vi.fn() } as unknown as PluginContext;
  await state.plugin!.mount!(context);
  invoke = async (operation, payload = {}) => state.plugin!.handlers!["dev.tantalar.capability.serving"]!(operation, payload);
  await invoke("register-entry", { fileId: "movie", itemKey: "movie", title: "Movie", kind: "movie", libraryId: "main", container: "mp4",
    videoCodec: "h264", audioCodec: "aac", sizeBytes: 1, subtitles: [] });
  await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
});
afterEach(async () => {
  for (const item of children) { Object.assign(item, { exitCode: 0 }); item.emit("exit", 0); }
  await state.plugin!.unmount!(context);
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});
async function worker() {
  const session = await invoke("open-session", { fileId: "movie", userId: "viewer" });
  // Empty ffmpegArgs selects the built-in pipeline, which reads a source path.
  await invoke("start-worker", { sessionId: session.sessionId, inputPath: "/media/movie.mp4" });
  return session.sessionId as string;
}

describe("worker closure", () => {
  it.each([999, 1000])("shares one pending close and waits for actual exit at %s ms", async elapsed => {
    const sessionId = await worker();
    let firstDone = false, secondDone = false;
    const first = invoke("close-session", { sessionId }).then(() => { firstDone = true; });
    const second = invoke("close-session", { sessionId }).then(() => { secondDone = true; });
    await vi.advanceTimersByTimeAsync(elapsed);
    expect(firstDone).toBe(false); expect(secondDone).toBe(false);
    expect(child.kill).toHaveBeenCalledTimes(elapsed < 1000 ? 1 : 2);
    child.emit("exit", 0);
    await Promise.all([first, second]);
    expect(firstDone && secondDone).toBe(true);
    expect(await invoke("session-state", { sessionId })).toMatchObject({ workerAlive: false });
  });
  it("does not cache a not_found failure for a future session identifier", async () => {
    vi.spyOn(await import("@tantalar/contracts"), "uuidv7").mockReturnValue("future-session");
    await expect(invoke("close-session", { sessionId: "future-session" })).rejects.toThrow(/unknown session/);
    const opened = await invoke("open-session", { fileId: "movie", userId: "viewer" });
    expect(opened.sessionId).toBe("future-session");
    await expect(invoke("close-session", { sessionId: opened.sessionId })).resolves.toEqual({ closed: true });
  });
  it("finishes unmount cleanup and closes other sessions after a worker timeout", async () => {
    await invoke("configure", { maxWorkers: 3 });
    const stuckId = await worker();
    const otherId = await worker();
    const healthy = child;
    vi.mocked(healthy.kill).mockImplementation(() => {
      queueMicrotask(() => { Object.assign(healthy, { exitCode: 0 }); healthy.emit("exit", 0); });
      return true;
    });
    const unmount = Promise.resolve(state.plugin!.unmount!(context));
    const result = Promise.allSettled([unmount]);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await result)[0]!.status).toBe("fulfilled");
    expect(healthy.kill).toHaveBeenCalledWith("SIGTERM");
    expect(await invoke("session-state", { sessionId: otherId })).toMatchObject({ closed: true, workerAlive: false });
    expect(context.log).toHaveBeenCalledWith("info", "serving unmounted");
    expect(context.log).toHaveBeenCalledWith("error", expect.stringContaining("did not exit after SIGKILL"));
    expect(vi.getTimerCount()).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).workers).toEqual([{ sessionId: stuckId, pid: 12345 }]);
  });
  it("bounds the kill wait, logs, and keeps the slot and durable PID until a late exit", async () => {
    const sessionId = await worker();
    const stuck = child;
    const first = invoke("close-session", { sessionId });
    const second = invoke("close-session", { sessionId });
    const failures = Promise.allSettled([first, second]);
    await vi.advanceTimersByTimeAsync(2000);
    const results = await failures;
    expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(stuck.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(stuck.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
    expect(context.log).toHaveBeenCalledWith("error", expect.stringContaining("slot remains reserved"));
    expect(await invoke("session-state", { sessionId })).toMatchObject({ closed: true, workerAlive: true });
    expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).workers).toEqual([{ sessionId, pid: 12345 }]);
    await expect(invoke("close-session", { sessionId })).rejects.toThrow("did not exit after SIGKILL");
    expect(stuck.kill).toHaveBeenCalledTimes(2);
    const replacement = await invoke("open-session", { fileId: "movie", userId: "viewer" });
    await expect(invoke("start-worker", { sessionId: replacement.sessionId, inputPath: "/media/movie.mp4" })).rejects.toThrow(/worker cap/);
    stuck.emit("exit", 0);
    await expect(invoke("close-session", { sessionId })).resolves.toEqual({ closed: true });
    expect(context.emit).toHaveBeenCalledWith(EventTypes.TranscodeSessionClosed, expect.objectContaining({ sessionId }), expect.anything());
    expect(context.emit).toHaveBeenCalledWith(EventTypes.PlaybackEnded, expect.objectContaining({ sessionId }), expect.anything());
    expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).workers).toEqual([]);
    await invoke("start-worker", { sessionId: replacement.sessionId, inputPath: "/media/movie.mp4" });
    const closing = invoke("close-session", { sessionId: replacement.sessionId });
    await vi.advanceTimersByTimeAsync(0);
    child.emit("exit", 0);
    await closing;
  });
});

describe("a session on the full timeline", () => {
  const open = async (startPositionMs?: number) => (await invoke("open-session", { fileId: "movie", userId: "viewer", fullTimeline: true,
    ...(startPositionMs !== undefined ? { startPositionMs } : {}) })).sessionId as string;
  const start = (sessionId: string, startPositionMs: number) => invoke("start-worker", { sessionId, inputPath: "/media/movie.mp4", startPositionMs });
  beforeEach(() => invoke("register-entry", { fileId: "movie", itemKey: "movie", title: "Movie", kind: "movie", libraryId: "main", container: "mkv",
    videoCodec: "hevc", audioCodec: "aac", sizeBytes: 1, durationMs: 600_000, subtitles: [] }));

  it("shows the resume point before the app reports its position", async () => {
    const sessionId = await open(300_000);
    const { sessions } = await invoke("playback-sessions");
    expect(sessions.find((row: { sessionId: string }) => row.sessionId === sessionId)).toMatchObject({ positionMs: 300_000 });
  });

  it("keeps the finished output when no place is free for a jump", async () => {
    const sessionId = await open();
    await start(sessionId, 400_000);
    writeFileSync(join(dir, sessionId, "seg00200.ts"), "picture");
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0);
    const other = await open();
    await start(other, 0);
    await expect(start(sessionId, 20_000)).rejects.toThrow(/worker cap/);
    expect(existsSync(join(dir, sessionId, "seg00200.ts"))).toBe(true);
    expect(await invoke("session-state", { sessionId })).toMatchObject({ closed: false, transcodeComplete: true });
  });
  it("keeps the output when another session takes the place while the old worker stops", async () => {
    const sessionId = await open();
    await start(sessionId, 400_000);
    writeFileSync(join(dir, sessionId, "seg00200.ts"), "picture");
    const other = (await invoke("open-session", { fileId: "movie", userId: "viewer", mode: "hls" })).sessionId as string;
    const jump = start(sessionId, 20_000), refused = expect(jump).rejects.toThrow(/worker cap/);
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0);
    await invoke("start-worker", { sessionId: other, inputPath: "/media/movie.mp4" });
    await refused;
    expect(existsSync(join(dir, sessionId, "seg00200.ts"))).toBe(true);
    expect(await invoke("session-state", { sessionId })).toMatchObject({ closed: false, workerAlive: false });
  });
});

describe("the question where a copy starts", () => {
  const film = { fileId: "film", itemKey: "film", title: "Film", kind: "movie", libraryId: "main", container: "mkv", videoCodec: "h264", audioCodec: "aac",
    videoPixelFormat: "yuv420p", height: 1080, width: 1920, bitrateKbps: 5_000, durationMs: 7_200_000, sizeBytes: 1, subtitles: [] };
  const negotiate = (startPositionMs = 900_000, more = {}) => invoke("negotiate", { userId: "viewer", fileId: "film", network: "local", startPositionMs,
    capabilities: { canPlayContainers: [], canPlayVideo: [], canPlayAudio: [], canDirectSubtitles: [], ...more }, inputPaths: { film: "/media/film.mkv" } });
  const args = (call: number) => state.spawn.mock.calls[call]![1] as string[];
  const answer = (item: ChildProcess, line: string | null, code = 0) => {
    if (line) item.stdout!.emit("data", Buffer.from(`#tb 0: 1/1000\n#tb 1: 1/1000\n0, ${line}, ${line}, 41, 9, 0x1\n1, ${line}, ${line}, 41, 9, 0x1\n`));
    item.emit("close", code);
  };
  const seek = (list: string[]) => list.slice(list.indexOf("-ss"), list.indexOf("-i"));
  beforeEach(async () => {
    const plain = state.spawn.getMockImplementation()!;
    state.spawn.mockImplementation((...call: unknown[]) => Object.assign(plain(...call), { stdout: new EventEmitter() }));
    state.spawn.mockClear();
    await invoke("register-entry", film);
  });

  it("uses the same seek for the answer and for the copy", async () => {
    const pending = negotiate(900_040);
    answer(child, "890337");
    const { decision } = await pending;
    expect(decision).toMatchObject({ videoEncoder: "copy", streamOffsetMs: 890_337 });
    expect(await invoke("start-worker", { sessionId: decision.sessionId, inputPath: "/media/film.mkv" })).toMatchObject({ leadMs: 9_703 });
    expect(seek(args(0))).toEqual(["-ss", "900.04", "-noaccurate_seek"]);
    expect(seek(args(1))).toEqual(seek(args(0)));
    expect(args(1)[args(1).indexOf("-c:v") + 1]).toBe("copy");
  });
  it("gives up on a process that a dead disk holds, and does not start more than the worker limit", async () => {
    const pending = negotiate();
    const stuck = child;
    await vi.advanceTimersByTimeAsync(7_999);
    expect(stuck.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).decision).toMatchObject({ videoEncoder: "libx264", streamOffsetMs: 900_000 });
    expect(stuck.kill).toHaveBeenCalledWith("SIGKILL");
    // One worker is allowed here, and the process has not ended.
    expect((await negotiate()).decision).toMatchObject({ videoEncoder: "libx264", streamOffsetMs: 900_000 });
    expect(state.spawn).toHaveBeenCalledTimes(1);
    answer(stuck, "890337", 0);
    const next = negotiate();
    expect(state.spawn).toHaveBeenCalledTimes(2);
    answer(child, "890337");
    expect((await next).decision.videoEncoder).toBe("copy");
  });
  it.each(["event", "throw"])("converts when no process can start: %s", async kind => {
    const plain = state.spawn.getMockImplementation()!;
    // Without a free file handle, Node gives a child without pipes and only an error event.
    state.spawn.mockImplementationOnce((...call: unknown[]) => {
      if (kind === "throw") throw new Error("spawn EAGAIN");
      const failed = Object.assign(plain(...call), { stdout: undefined });
      queueMicrotask(() => failed.emit("error", new Error("spawn EMFILE")));
      return failed;
    });
    expect((await negotiate()).decision).toMatchObject({ videoEncoder: "libx264", streamOffsetMs: 900_000 });
    const next = negotiate();
    answer(child, "890337");
    expect((await next).decision.videoEncoder).toBe("copy");
  });
  it("restarts a failed copy once with an encoder at the stream offset", async () => {
    const pending = negotiate();
    answer(child, "890337");
    const { decision } = await pending;
    const { sessionId } = decision;
    await invoke("start-worker", { sessionId, inputPath: "/media/film.mkv" });
    child.emit("exit", 1);
    expect(state.spawn).toHaveBeenCalledTimes(3);
    expect(seek(args(2))).toEqual(["-ss", "890.337"]);
    expect(args(2)[args(2).indexOf("-c:v") + 1]).toBe("libx264");
    expect(await invoke("session-state", { sessionId })).toMatchObject({ closed: false, workerAlive: true, videoEncoder: "libx264" });
    child.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.spawn).toHaveBeenCalledTimes(3);
    expect(await invoke("session-state", { sessionId })).toMatchObject({ closed: true, closeReason: "worker_failed" });
  });
  it("waits for a disk that needs some seconds to start", async () => {
    const pending = negotiate();
    await vi.advanceTimersByTimeAsync(7_000);
    answer(child, "890337");
    expect((await pending).decision).toMatchObject({ videoEncoder: "copy", streamOffsetMs: 890_337 });
  });
  it.each([["writes nothing for 8 seconds", 8_000], ["fails", 0]])("changes a copy from the start of a film once to the encoder when it %s", async (_name, afterMs) => {
    const { decision: { sessionId, videoEncoder } } = await negotiate(0);
    expect(videoEncoder).toBe("copy");
    expect(state.spawn).not.toHaveBeenCalled();
    await invoke("start-worker", { sessionId, inputPath: "/media/film.mkv" });
    // The first 15 seconds come without the read speed limit, and there is no seek.
    expect(args(0).slice(args(0).indexOf("-readrate"), args(0).indexOf("-i"))).toEqual(["-readrate", "2.5", "-itsoffset", "-15"]);
    if (afterMs) {
      await vi.advanceTimersByTimeAsync(afterMs - 1);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    }
    child.emit("exit", afterMs ? null : 1);
    expect(state.spawn).toHaveBeenCalledTimes(2);
    expect(args(1)).toEqual(expect.arrayContaining(["libx264", "aac"]));
    expect(args(1)).not.toContain("-itsoffset");
    expect(await invoke("session-state", { sessionId })).toMatchObject({ closed: false, workerAlive: true, videoEncoder: "libx264" });
    child.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.spawn).toHaveBeenCalledTimes(2);
    expect(await invoke("session-state", { sessionId })).toMatchObject({ closed: true, closeReason: "worker_failed" });
  });
  it("restarts a failed copy with the graphics card, and without it when the viewer chose the software encoder", async () => {
    await invoke("configure", { hardwareEncoders: ["h264_nvenc"], gpuPictures: ["h264_nvenc"], maxWorkers: 2 });
    const first = await negotiate(0);
    expect(first.decision.videoEncoder).toBe("copy");
    await invoke("start-worker", { sessionId: first.decision.sessionId, inputPath: "/media/film.mkv" });
    child.emit("exit", 1);
    expect(args(1)).toEqual(expect.arrayContaining(["h264_nvenc", "cuda=gpu", "aac"]));
    const second = await negotiate(0, { playback: { encoder: "software" } });
    await invoke("start-worker", { sessionId: second.decision.sessionId, inputPath: "/media/film.mkv" });
    child.emit("exit", 1);
    expect(args(3)).toContain("libx264");
  });
  it("keeps the graphics card for other films when one film refuses the tone mapping, and maps again without a broken card", async () => {
    await invoke("configure", { hardwareEncoders: ["h264_nvenc"], gpuPictures: ["h264_nvenc"], toneMap: true });
    await invoke("register-entry", { ...film, hdr: true });
    const { decision: { sessionId } } = await negotiate(0);
    await invoke("start-worker", { sessionId, inputPath: "/media/film.mkv" });
    const steps = () => state.spawn.mock.calls.map((_, index) => {
      const command = args(index).join(" ");
      return [/-c:v (\S+)/.exec(command)![1], command.includes("hwaccel_output_format"), command.includes("lut3d")];
    });
    child.emit("exit", 1);
    child.emit("exit", 1);
    expect(steps()).toEqual([["h264_nvenc", true, true], ["h264_nvenc", false, true], ["h264_nvenc", false, false]]);
    expect((await invoke("playback-policy")).hardwareEncoder).toBe("h264_nvenc");
    // Without tone mapping it fails too: the card is the cause.
    child.emit("exit", 1);
    expect((await invoke("playback-policy")).hardwareEncoder).toBeNull();
    child.emit("exit", 1);
    expect(steps().slice(3)).toEqual([["libx264", false, true], ["libx264", false, false]]);
    child.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.spawn).toHaveBeenCalledTimes(5);
    expect(await invoke("session-state", { sessionId })).toMatchObject({ closed: true, closeReason: "worker_failed" });
  });
  it("restarts a failed copy of a large film inside the limits of an encoder", async () => {
    await invoke("register-entry", { ...film, bitrateKbps: 30_000 });
    const { decision: { sessionId, videoEncoder } } = await negotiate(0, { slidingHls: true });
    expect(videoEncoder).toBe("copy");
    expect(await invoke("session-state", { sessionId })).toMatchObject({ maxBitrateKbps: 30_000 });
    await invoke("start-worker", { sessionId, inputPath: "/media/film.mkv" });
    child.emit("exit", 1);
    const { maxBitrateKbps } = await invoke("session-state", { sessionId });
    expect(maxBitrateKbps).toBeLessThan(12_000);
    expect(args(1).slice(args(1).indexOf("-maxrate"), args(1).indexOf("-maxrate") + 2)).toEqual(["-maxrate", `${maxBitrateKbps}k`]);
  });
  it("lets a copy from the start go on when its playlist exists", async () => {
    const { decision: { sessionId } } = await negotiate(0);
    await invoke("start-worker", { sessionId, inputPath: "/media/film.mkv" });
    writeFileSync(join(dir, sessionId, "playlist.m3u8"), "#EXTM3U\n");
    await vi.advanceTimersByTimeAsync(9_000);
    expect(child.kill).not.toHaveBeenCalled();
  });
  it("asks nothing without a source path from the server", async () => {
    const { decision } = await invoke("negotiate", { userId: "viewer", fileId: "film", network: "local", startPositionMs: 900_000,
      capabilities: { canPlayContainers: [], canPlayVideo: [], canPlayAudio: [], canDirectSubtitles: [], inputPaths: { film: "/etc/passwd" }, inputPath: "/etc/passwd" } });
    expect(decision).toMatchObject({ videoEncoder: "libx264", streamOffsetMs: 900_000 });
    expect(state.spawn).not.toHaveBeenCalled();
  });
});
