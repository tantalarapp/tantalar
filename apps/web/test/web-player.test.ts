/**
 * Web app unit/integration tests: srt→vtt conversion, progress
 * reporting semantics (monotonic + rewind escape), negotiation decision
 * handling against a mocked fetch, and library page rendering boundaries.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// ---- engine -------------------------------------------------------------------

const { attachPlayback, srtToVtt } = await import("../src/player/engine.js");
const { ProgressReporter } = await import("../src/player/progress.js");

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: "",
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

describe("srtToVtt", () => {
  it("converts an SRT payload into valid WebVTT", () => {
    const srt = "1\n00:00:01,000 --> 00:00:02,500\nHello\n";
    const vtt = srtToVtt(srt);
    expect(vtt.startsWith("WEBVTT")).toBe(true);
    expect(vtt).toContain("00:00:01.000 --> 00:00:02.500");
  });
  it("shifts VTT cues, clips crossing cues, and removes cues before the offset", () => {
    const shifted = srtToVtt("WEBVTT\n\nold\n00:00:01.000 --> 00:00:02.000\nOld\n\ncrossing\n00:01:59.000 --> 00:02:01.000 align:start\nCrossing\n\n00:02:03.000 --> 00:02:04.000\nLater", 120_000);
    expect(shifted).not.toContain("Old");
    expect(shifted).toContain("00:00:00.000 --> 00:00:01.000 align:start");
    expect(shifted).toContain("00:00:03.000 --> 00:00:04.000");
    expect(shifted.match(/WEBVTT/g)).toHaveLength(1);
  });
  it("removes the position tags of an SRT file", () => {
    const vtt = srtToVtt("1\n00:00:01,000 --> 00:00:02,500\n{\\an8}A sign {\\i1}at{\\i0} the top {smiles}\n");
    expect(vtt).toContain("\nA sign at the top {smiles}\n");
  });
});

function makeVideo(): HTMLVideoElement {
  const v = document.createElement("video");
  Object.defineProperty(v, "duration", { value: 100, configurable: true });
  return v;
}

describe("attachPlayback", () => {
  it("direct mode sets src and reports the original-quality label", () => {
    const video = makeVideo();
    const onQualities = vi.fn();
    const engine = attachPlayback(
      video,
      { mode: "direct", streamUrl: "/api/v1/stream/f-x" },
      { onQualities, onError: () => undefined },
    );
    expect(video.getAttribute("src")).toBe("/api/v1/stream/f-x");
    expect(onQualities).toHaveBeenCalledWith([{ index: -1, label: "Direct (original)" }]);
    engine.destroy();
    expect(video.getAttribute("src")).toBeNull();
  });

  it("setQuality is a safe no-op in direct mode", () => {
    const video = makeVideo();
    const engine = attachPlayback(
      video,
      { mode: "direct", streamUrl: "/s" },
      { onQualities: () => undefined, onError: () => undefined },
    );
    expect(() => engine.setQuality(2)).not.toThrow();
    engine.destroy();
  });

  it("marks native HLS manifests for the server prebuffer and keeps the query and fragment", () => {
    const video = makeVideo();
    video.canPlayType = () => "maybe";
    const mediaSource = Object.getOwnPropertyDescriptor(window, "MediaSource");
    Object.defineProperty(window, "MediaSource", { value: undefined, configurable: true, writable: true });
    try {
      const engine = attachPlayback(
        video,
        { mode: "hls", manifestUrl: "/api/v1/hls/s-1/manifest.m3u8?token=a#t=5" },
        { onQualities: () => undefined, onError: () => undefined },
        () => Promise.reject(new Error("hls.js must not load for native playback")),
      );
      expect(video.getAttribute("src")).toBe("/api/v1/hls/s-1/manifest.m3u8?token=a&native=1#t=5");
      engine.destroy();
      const second = attachPlayback(
        video,
        { mode: "hls", manifestUrl: "/api/v1/hls/s-1/manifest.m3u8" },
        { onQualities: () => undefined, onError: () => undefined },
      );
      expect(video.getAttribute("src")).toBe("/api/v1/hls/s-1/manifest.m3u8?native=1");
      second.destroy();
    } finally {
      if (mediaSource) Object.defineProperty(window, "MediaSource", mediaSource);
      else delete (window as { MediaSource?: unknown }).MediaSource;
    }
  });

  it("gives hls.js the unmarked manifest", async () => {
    const video = makeVideo();
    const loadSource = vi.fn();
    class FakeHls {
      static isSupported() { return true; }
      static Events = { MANIFEST_PARSED: "m", FRAG_BUFFERED: "f", ERROR: "e" };
      static ErrorTypes = { NETWORK_ERROR: "n", MEDIA_ERROR: "x" };
      on() {}
      loadSource = loadSource;
      attachMedia() {}
      destroy() {}
    }
    const mediaSource = Object.getOwnPropertyDescriptor(window, "MediaSource");
    Object.defineProperty(window, "MediaSource", { value: function MediaSource() {}, configurable: true, writable: true });
    try {
      const engine = attachPlayback(
        video,
        { mode: "hls", manifestUrl: "/api/v1/hls/s-2/manifest.m3u8" },
        { onQualities: () => undefined, onError: () => undefined },
        () => Promise.resolve({ default: FakeHls as unknown as typeof import("hls.js").default }),
      );
      await vi.waitFor(() => expect(loadSource).toHaveBeenCalledWith("/api/v1/hls/s-2/manifest.m3u8"));
      expect(video.getAttribute("src")).toBeNull();
      engine.destroy();
    } finally {
      if (mediaSource) Object.defineProperty(window, "MediaSource", mediaSource);
      else delete (window as { MediaSource?: unknown }).MediaSource;
    }
  });
});

// ---- progress reporter ----------------------------------------------------------

import { api } from "../src/api.js";
const { ensurePlaybackReady, PlayerPage } = await import("../src/pages/PlayerPage.js");

function mockApiSetResume() {
  const calls: Array<{ positionMs: number; allowRewind?: boolean }> = [];
  const original = api.setResume;
  api.setResume = ((fileId: string, positionMs: number, durationMs?: number, allowRewind?: boolean) => {
    calls.push({ positionMs, allowRewind });
    return Promise.resolve({ accepted: true });
  }) as typeof api.setResume;
  return {
    calls,
    restore: () => {
      api.setResume = original;
    },
  };
}

describe("ProgressReporter", () => {
  let mocked: ReturnType<typeof mockApiSetResume>;

  beforeEach(() => {
    mocked = mockApiSetResume();
  });
  afterEach(() => {
    mocked.restore();
    cleanup();
  });

  function makeVideoWithTime(currentTime: number): HTMLVideoElement {
    const v = document.createElement("video");
    Object.defineProperty(v, "duration", { value: 600, configurable: true });
    Object.defineProperty(v, "currentTime", { value: currentTime, configurable: true });
    return v;
  }

  it("reports title time and title duration for a converted stream", () => {
    const resume = vi.spyOn(api, "setResume");
    const reporter = new ProgressReporter("f-x", 10_000, { streamOffsetMs: 120_000, durationMs: 600_000 });
    reporter.tick(makeVideoWithTime(3), false);
    expect(resume).toHaveBeenCalledWith("f-x", 123_000, 600_000, undefined);
    resume.mockRestore();
  });

  it("suppresses non-user rewinds but sends user seeks with allowRewind", async () => {
    const reporter = new ProgressReporter("f-x", 10);
    reporter.tick(makeVideoWithTime(100), false);
    // Non-user late-arriving older event → suppressed.
    reporter.tick(makeVideoWithTime(10), false);
    // User seek back → sent with allowRewind.
    reporter.tick(makeVideoWithTime(30), true);
    await vi.waitFor(() => expect(mocked.calls.length).toBe(2));
    expect(mocked.calls[1]!.allowRewind).toBe(true);
    expect(mocked.calls[1]!.positionMs).toBe(30000);
    reporter.stop();
  });
  it("continues reporting from the new position after a user rewind", () => {
    const reporter = new ProgressReporter("f-x");
    reporter.tick(makeVideoWithTime(100), false);
    reporter.tick(makeVideoWithTime(30), true);
    reporter.tick(makeVideoWithTime(35), false);
    expect(mocked.calls.map(call => call.positionMs)).toEqual([100000, 30000, 35000]);
  });

  it("protects restored progress even when a short replacement stream ends", () => {
    const reporter = new ProgressReporter("f-x");
    reporter.protectPosition(2_700_000);
    const short = makeVideoWithTime(2);
    Object.defineProperty(short, "ended", { configurable: true, value: true });
    reporter.tick(short, false);
    expect(mocked.calls).toHaveLength(0);
    reporter.tick(makeVideoWithTime(2701), false);
    reporter.tick(makeVideoWithTime(0), true);
    expect(mocked.calls.map(call => call.positionMs)).toEqual([2_701_000, 0]);
    expect(mocked.calls[1]!.allowRewind).toBe(true);
  });

  it("locks lower writes after a failed restore until playback passes the protected position", () => {
    const reporter = new ProgressReporter("f-x");
    reporter.protectPosition(2_700_000, true);
    reporter.tick(makeVideoWithTime(10), false);
    reporter.tick(makeVideoWithTime(0), true);
    expect(mocked.calls).toHaveLength(0);
    const passed = makeVideoWithTime(2701);
    Object.defineProperty(passed, "paused", { configurable: true, value: false });
    reporter.observePlayback(passed);
    reporter.tick(makeVideoWithTime(10), true);
    expect(mocked.calls).toEqual([{ positionMs: 10_000, allowRewind: true }]);
  });
  it("allows rewinds above a protected floor after a paused seek passes it", () => {
    const reporter = new ProgressReporter("f-x");
    reporter.protectPosition(2_700_000, true);
    reporter.tick(makeVideoWithTime(3000), false);
    reporter.tick(makeVideoWithTime(2990), true);
    expect(mocked.calls).toEqual([
      { positionMs: 3_000_000, allowRewind: undefined },
      { positionMs: 2_990_000, allowRewind: true },
    ]);
  });
  it("does not release the failed-restore lock for a paused seek above the floor", () => {
    const reporter = new ProgressReporter("f-x");
    reporter.protectPosition(2_700_000, true);
    reporter.observePlayback(makeVideoWithTime(2701));
    reporter.tick(makeVideoWithTime(10), true);
    expect(mocked.calls).toHaveLength(0);
  });

  it("keeps a failed-restore lock across replacement reporters", () => {
    const state = { lastSent: 0, rewindFloorMs: null as number | null };
    const old = new ProgressReporter("f-x", 10_000, undefined, state);
    old.protectPosition(120_000, true);
    const next = new ProgressReporter("f-x", 10_000, { streamOffsetMs: 60_000, durationMs: 600_000 }, state);
    next.tick(makeVideoWithTime(0), true);
    expect(mocked.calls).toHaveLength(0);
    const passed = makeVideoWithTime(61);
    Object.defineProperty(passed, "paused", { configurable: true, value: false });
    next.observePlayback(passed);
    next.tick(makeVideoWithTime(0), true);
    expect(mocked.calls).toEqual([{ positionMs: 60_000, allowRewind: true }]);
  });

  it("sends an explicit rewind while a recovery write is in flight", async () => {
    let finish!: (value: { accepted: boolean }) => void;
    const save = vi.spyOn(api, "setResume").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ accepted: true } as never);
    try {
      const reporter = new ProgressReporter("f-x", 10_000, { streamOffsetMs: 0, durationMs: 7_200_000 });
      reporter.protectPosition(7_800_000, true);
      const recovered = makeVideoWithTime(7195);
      Object.defineProperty(recovered, "paused", { configurable: true, value: false });
      reporter.observePlayback(recovered);
      reporter.tick(recovered, false);
      reporter.tick(makeVideoWithTime(7196), false);
      expect(save).toHaveBeenCalledTimes(1);
      reporter.tick(makeVideoWithTime(30), true);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenLastCalledWith("f-x", 30_000, 7_200_000, true);
      await act(async () => { await Promise.resolve(); });
      reporter.tick(makeVideoWithTime(31), false);
      expect(save).toHaveBeenCalledTimes(2);
      await act(async () => { finish({ accepted: true }); });
      reporter.tick(makeVideoWithTime(31), false);
      expect(save).toHaveBeenLastCalledWith("f-x", 31_000, 7_200_000, true);
    } finally { save.mockRestore(); }
  });

  it("preserves a rewind when the older recovery write reaches the server last", async () => {
    let stored = 0;
    let finishRecovery!: () => void;
    const slowRecovery = new Promise<void>(resolve => { finishRecovery = resolve; });
    let first = true;
    const save = vi.spyOn(api, "setResume").mockImplementation(async (_file, position, _duration, allowRewind) => {
      if (first) { first = false; await slowRecovery; }
      const accepted = allowRewind === true || position >= stored - 1000;
      if (accepted) stored = position;
      return { accepted } as never;
    });
    try {
      const reporter = new ProgressReporter("f-x", 10_000, { streamOffsetMs: 0, durationMs: 7_200_000 });
      reporter.protectPosition(7_800_000, true);
      const recovered = makeVideoWithTime(7195);
      Object.defineProperty(recovered, "paused", { configurable: true, value: false });
      reporter.observePlayback(recovered);
      reporter.tick(recovered, false);
      await act(async () => { reporter.tick(makeVideoWithTime(30), true); });
      expect(stored).toBe(30_000);
      await act(async () => { finishRecovery(); });
      expect(stored).toBe(7_195_000);
      await act(async () => { reporter.tick(makeVideoWithTime(31), false); });
      expect(save).toHaveBeenLastCalledWith("f-x", 31_000, 7_200_000, true);
      expect(stored).toBe(31_000);
      await act(async () => { reporter.tick(makeVideoWithTime(32), false); });
      expect(save).toHaveBeenLastCalledWith("f-x", 32_000, 7_200_000, undefined);
      expect(stored).toBe(32_000);
    } finally { save.mockRestore(); }
  });

  it("retries an authorized shorter-cut recovery write after a failed request", async () => {
    const save = vi.spyOn(api, "setResume").mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValue({ accepted: true } as never);
    try {
      const reporter = new ProgressReporter("f-x", 10_000, { streamOffsetMs: 0, durationMs: 7_200_000 });
      reporter.protectPosition(7_800_000, true);
      const video = makeVideoWithTime(7195);
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      reporter.observePlayback(video); reporter.tick(video, false);
      await act(async () => { await Promise.resolve(); });
      Object.defineProperty(video, "currentTime", { configurable: true, value: 7196 }); reporter.tick(video, false);
      expect(save).toHaveBeenLastCalledWith("f-x", 7_196_000, 7_200_000, true);
      await act(async () => { await Promise.resolve(); });
      Object.defineProperty(video, "currentTime", { configurable: true, value: 7200 }); reporter.tick(video, false);
      expect(save).toHaveBeenLastCalledWith("f-x", 7_200_000, 7_200_000, undefined);
    } finally { save.mockRestore(); }
  });

});

describe("PlayerPage HLS startup", () => {
  it("starts the real transcode session before attaching HLS playback", async () => {
    const original = api.startTranscodeSession;
    const start = vi.fn().mockResolvedValue({ started: "session-1", ready: true });
    api.startTranscodeSession = start;
    try {
      await ensurePlaybackReady({
        mode: "hls",
        sessionId: "session-1",
        manifestUrl: "/api/v1/hls/session-1/manifest.m3u8",
        qualities: ["1280x720"],
      });
      expect(start).toHaveBeenCalledWith("session-1");
    } finally {
      api.startTranscodeSession = original;
    }
  });

  it("stops local playback when the server ends the session", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const originals = {
      negotiate: api.negotiate,
      subtitles: api.subtitles,
      lookupLibrary: api.lookupLibrary,
      resumePoint: api.resumePoint,
      touchPlaybackSession: api.touchPlaybackSession,
      closePlaybackSession: api.closePlaybackSession,
      setResume: api.setResume,
    };
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const missing = Object.assign(new Error("unknown session"), { status: 404 });
    api.negotiate = vi.fn().mockResolvedValue({
      decision: { mode: "direct", sessionId: "session-1", streamUrl: "/stream", reason: "direct" },
    });
    api.subtitles = vi.fn().mockResolvedValue({ tracks: [] });
    api.lookupLibrary = vi.fn().mockResolvedValue({ items: [] });
    api.resumePoint = vi.fn().mockResolvedValue({ resumePoint: null });
    api.touchPlaybackSession = vi.fn().mockRejectedValue(missing);
    api.closePlaybackSession = vi.fn().mockResolvedValue({ closed: true });
    api.setResume = vi.fn().mockResolvedValue({ accepted: true });

    try {
      render(createElement(MantineProvider, null,
        createElement(QueryClientProvider, { client }, createElement(PlayerPage, { fileId: "file-1" })),
      ));
      await vi.waitFor(() => expect(screen.getByTestId("player-page").getAttribute("data-mode")).toBe("direct"));
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getAllByText(/Playback session ended on the server/).length).toBeGreaterThan(0);
      expect(pause).toHaveBeenCalled();
      expect(load).toHaveBeenCalled();
      expect(screen.getByTestId("player-video").getAttribute("src")).toBeNull();
    } finally {
      Object.assign(api, originals);
      client.clear();
      pause.mockRestore();
      load.mockRestore();
      vi.useRealTimers();
      cleanup();
    }
  });
});
