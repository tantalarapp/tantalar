import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlaybackNegotiation } from "@tantalar/contracts";
import { api } from "../src/api";
import { playbackCapabilities } from "../src/player/versions";
import { attachPlayback } from "../src/player/engine";
import { PlayerPage } from "../src/pages/PlayerPage";

vi.mock("../src/player/engine", async importOriginal => ({
  ...await importOriginal<typeof import("../src/player/engine")>(),
  attachPlayback: vi.fn((video, decision, hooks) => {
    video.src = decision.streamUrl ?? decision.manifestUrl;
    hooks.onQualities([{ index: -1, label: "Direct" }]);
    return { destroy: () => video.removeAttribute("src"), setQuality: vi.fn(), streamStart: () => deletedUntil };
  }),
}));
let deletedUntil = 0;

const versions = [
  { id: "hd", fileId: "hd-file", profileName: "Standard HD", quality: "1080p", directPlay: true },
  { id: "uhd", fileId: "uhd-file", profileName: "Ultra HD", quality: "2160p", directPlay: true },
];
const result = (versionId = "hd"): PlaybackNegotiation => ({
  fileId: `${versionId}-file`, versionId, versions,
  decision: { mode: "direct", sessionId: `${versionId}-session`, streamUrl: `/stream/${versionId}`, reason: "Direct" },
  selectedAudioTrack: { streamIndex: 1, lang: "eng", codec: "aac", default: true },
  audioTracks: [{ streamIndex: 1, lang: "eng", codec: "aac", default: true }, { streamIndex: 3, lang: "eng", codec: "aac" }],
});
let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(api, "lookupLibrary").mockResolvedValue({ items: [], collections: [], continueWatching: [] });
  vi.spyOn(api, "negotiate").mockImplementation(async (_file, _caps, version) => result(version));
  vi.spyOn(api, "subtitles").mockResolvedValue({ tracks: [] });
  vi.spyOn(api, "resumePoint").mockResolvedValue({ resumePoint: null });
  vi.spyOn(api, "setResume").mockResolvedValue({ accepted: true } as never);
  vi.spyOn(api, "closePlaybackSession").mockResolvedValue({ closed: true });
  vi.spyOn(api, "touchPlaybackSession").mockResolvedValue({ touched: "session" });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
});
afterEach(() => { deletedUntil = 0; cleanup(); client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function open(source = "/stream/hd") {
  render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="hd-file" /></QueryClientProvider></MantineProvider>);
  await waitFor(() => expect(screen.getByTestId("player-video").getAttribute("src")).toContain(source));
  return screen.getByTestId("player-video") as HTMLVideoElement;
}
function metadata(video: HTMLVideoElement, seconds = 600) {
  Object.defineProperty(video, "duration", { configurable: true, value: seconds });
  fireEvent.loadedMetadata(video);
}

function rootSettings() {
  if (screen.queryByRole("menu", { name: "Playback settings" })) return;
  const back = screen.queryByRole("menuitem", { name: "Back to settings" });
  if (back) fireEvent.click(back);
  else fireEvent.click(screen.getByRole("button", { name: "Settings", exact: true }));
}
function settingOptions(name: string) {
  // Subtitles have their own menu on the captions button.
  if (name === "Subtitles") {
    if (!screen.queryByRole("menu", { name: "Subtitles options" })) {
      if (screen.queryByRole("menu", { name: /options$|Playback settings/ })) fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: "Subtitles", exact: true }));
    }
    return screen.getAllByRole("menuitemradio") as HTMLButtonElement[];
  }
  const label = name === "Audio track" ? "Audio" : name;
  if (!screen.queryByRole("menu", { name: `${label} options` })) {
    rootSettings();
    fireEvent.click(screen.getByRole("menuitem", { name: new RegExp(`^${label}:`) }));
  }
  return screen.getAllByRole("menuitemradio") as HTMLButtonElement[];
}
function chooseSetting(name: string, value: string) {
  const option = settingOptions(name).find(item => item.value === value);
  expect(option).toBeDefined();
  fireEvent.click(option!);
}
function settingValue(name: string) {
  return settingOptions(name).find(item => item.getAttribute("aria-checked") === "true")?.value;
}

function converted(offset: number, sessionId = "converted-session", durationMs = 600_000): PlaybackNegotiation {
  return { ...result("uhd"), decision: { mode: "hls", sessionId, manifestUrl: `/hls/${sessionId}`,
    qualities: ["720p"], reason: "Transcode", streamOffsetMs: offset, durationMs } };
}

describe("converted playback title timeline", () => {
  beforeEach(() => { vi.spyOn(api, "startTranscodeSession").mockResolvedValue({ started: "converted-session", ready: true }); });
  it.each([["resume", "hls"], ["switch", "hls"], ["resume", "direct"], ["switch", "direct"]])("protects a longer cut's position after a shorter %s in %s", async (action, mode) => {
    const shorter = mode === "hls" ? converted(0, "converted-session", 7_200_000) : result("uhd");
    const source = mode === "hls" ? "/hls/converted-session" : "/stream/uhd";
    if (action === "resume") {
      vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 7_800_000, durationMs: 8_400_000 } as never });
      vi.mocked(api.negotiate).mockResolvedValue(shorter);
    }
    const video = await open(action === "resume" ? source : undefined);
    if (action === "switch") {
      metadata(video, 8400); video.currentTime = 7800;
      vi.mocked(api.negotiate).mockResolvedValue(shorter);
      chooseSetting("Version", "uhd");
      await waitFor(() => expect(video.getAttribute("src")).toBe(source));
      video.currentTime = 0;
    }
    metadata(video, 7200);
    expect(video.currentTime).toBe(0);
    expect(screen.getByRole("status").textContent).toContain("starts from the beginning");
    vi.mocked(api.setResume).mockClear(); fireEvent.seeked(video);
    expect(api.setResume).not.toHaveBeenCalled();
    video.currentTime = 7200; fireEvent.ended(video);
    expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", 7_200_000, 7_200_000, true);
  });
  it("records shorter-cut progress after playback reaches its capped floor", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 7_800_000, durationMs: 8_400_000 } as never });
    vi.mocked(api.negotiate).mockResolvedValue(converted(0, "short-cut", 7_200_000));
    const video = await open("/hls/short-cut"); metadata(video, 7200);
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    video.currentTime = 7194; fireEvent.timeUpdate(video); fireEvent.seeked(video);
    expect(api.setResume).not.toHaveBeenCalled();
    video.currentTime = 7195; fireEvent.timeUpdate(video); fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", 7_195_000, 7_200_000, true);
    await act(async () => { await Promise.resolve(); });
    video.currentTime = 7200; fireEvent.ended(video);
    expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", 7_200_000, 7_200_000, undefined);
  });
  it("retries a single transient 5xx close without blocking playback", async () => {
    const video = await open(); metadata(video); video.currentTime = 123;
    vi.mocked(api.closePlaybackSession).mockRejectedValueOnce(Object.assign(new Error("Temporary gateway error"), { status: 503 }));
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(123_000, "retried-close"));
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/retried-close"));
    expect(vi.mocked(api.closePlaybackSession).mock.calls.filter(call => call[0] === "hd-session")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("allows a later restart after a transient close failure", async () => {
    const video = await open(); metadata(video); video.currentTime = 123;
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(123_000, "failed-close"));
    vi.mocked(api.closePlaybackSession)
      .mockRejectedValueOnce(Object.assign(new Error("Temporary close error"), { status: 503 }))
      .mockRejectedValueOnce(Object.assign(new Error("Temporary close error"), { status: 503 }));
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Tantalar could not prepare this video"));
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(500_000, "recovered"));
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "500" } });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/recovered"));
    expect(api.startTranscodeSession).toHaveBeenCalledWith("recovered");
  });
  it("keeps the restart lock across the restart's own emptied event", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(400_000, "next"));
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "400" } });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/next"));
    const calls = vi.mocked(api.negotiate).mock.calls.length;
    fireEvent(video, new Event("emptied"));
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(500_000, "queued"));
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "500" } });
    // A restart negotiates after its close barrier settles; let that work run before the check.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(api.negotiate).toHaveBeenCalledTimes(calls);
    metadata(video, 15);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/queued"));
  });
  it.each(["engine", "error"])("clears the restart lock after a source %s event", async kind => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(400_000, "broken"));
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "400" } });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/broken"));
    if (kind === "engine") act(() => vi.mocked(attachPlayback).mock.lastCall![2].onError("Fatal fixture error"));
    else fireEvent(video, new Event(kind));
    expect(screen.getByRole("alert").textContent).toContain("The video stopped loading");
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(500_000, "source-recovered"));
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "500" } });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/source-recovered"));
  });
  it.each(["pointer", "key"])("does not commit an unchanged %s gesture at a fractional HLS offset", async kind => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(4240));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    const seek = screen.getByRole("slider", { name: "Seek", exact: true }) as HTMLInputElement;
    seek.value = "4.2";
    if (kind === "pointer") { fireEvent.pointerDown(seek); fireEvent.pointerUp(seek); }
    else { fireEvent.keyDown(seek, { key: "ArrowRight" }); fireEvent.keyUp(seek, { key: "ArrowRight" }); }
    await act(async () => { await Promise.resolve(); });
    expect(api.negotiate).toHaveBeenCalledTimes(1);
    expect(api.setResume).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(0);
  });
  it("ignores a seek to the existing offset before playable ranges arrive", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(4240));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "4.24" } });
    await act(async () => { await Promise.resolve(); });
    expect(api.negotiate).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBe(0);
  });
  it("shows direct-play frames during a drag and commits without a duplicate seek", async () => {
    const video = await open(); metadata(video); video.currentTime = 30;
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.pointerDown(seek);
    fireEvent.change(seek, { target: { value: "20" } });
    expect(video.currentTime).toBe(20);
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("hd-file", 20_000, 600_000, true);
    vi.mocked(api.setResume).mockClear();
    fireEvent.pointerUp(seek);
    expect(api.setResume).not.toHaveBeenCalled();
  });
  it("seeks immediately during a drag within the converted playable range", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    Object.defineProperty(video, "seekable", { configurable: true, value: { length: 1, start: () => 0, end: () => 15 } });
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.pointerDown(seek);
    fireEvent.change(seek, { target: { value: "125" } });
    expect(video.currentTime).toBe(5);
    expect(api.negotiate).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(seek);
    expect(api.negotiate).toHaveBeenCalledTimes(1);
  });
  it("asks for a new stream when the server no longer has that part of a large film", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    deletedUntil = 8;
    const video = await open("/hls/converted-session"); metadata(video, 15);
    Object.defineProperty(video, "seekable", { configurable: true, value: { length: 1, start: () => 0, end: () => 15 } });
    video.currentTime = 12;
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.change(seek, { target: { value: "129" } });
    expect(video.currentTime).toBe(9);
    expect(api.negotiate).toHaveBeenCalledTimes(1);
    fireEvent.change(seek, { target: { value: "127" } });
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.negotiate).mock.lastCall![4]).toBe(127_000);
  });
  it("keeps a committed seek visible until replacement metadata restores it", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    let release!: (value: PlaybackNegotiation) => void;
    vi.mocked(api.negotiate).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.change(seek, { target: { value: "500" } });
    fireEvent.timeUpdate(video);
    expect((seek as HTMLInputElement).value).toBe("500");
    expect(seek.getAttribute("aria-valuenow")).toBe("500");
    await act(async () => release(converted(500_000, "displayed-target")));
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/displayed-target"));
    expect((seek as HTMLInputElement).value).toBe("500");
    video.currentTime = 0; metadata(video, 15);
    expect((seek as HTMLInputElement).value).toBe("500");
  });
  it("adds repeated hotkeys to the queued target during a restart", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    let release!: (value: PlaybackNegotiation) => void;
    vi.mocked(api.negotiate).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    fireEvent.keyDown(window, { key: "l" });
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    fireEvent.keyDown(window, { key: "l" }); fireEvent.keyDown(window, { key: "ArrowRight" });
    expect((screen.getByRole("slider", { name: "Seek", exact: true }) as HTMLInputElement).value).toBe("150");
    await act(async () => release(converted(130_000, "first-key")));
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/first-key"));
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(150_000, "last-key"));
    video.currentTime = 0; metadata(video, 15);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/last-key"));
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(150_000);
  });
  it("opens direct play when the browser duration exceeds the probe by four milliseconds", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 600_004, durationMs: 700_000 } as never });
    const video = await open(); metadata(video, 600.004);
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(600_004);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(video.currentTime).toBeCloseTo(595.004);
    expect(api.startTranscodeSession).not.toHaveBeenCalled();
  });
  it("commits the last target of a pointer drag before restarting HLS", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.pointerDown(seek, { pointerId: 1 });
    fireEvent.change(seek, { target: { value: "136" } });
    fireEvent.change(seek, { target: { value: "400" } });
    fireEvent.change(seek, { target: { value: "500" } });
    expect(api.negotiate).toHaveBeenCalledTimes(1);
    vi.mocked(api.negotiate).mockResolvedValue(converted(500_000, "drag-session"));
    fireEvent.pointerUp(seek, { pointerId: 1 });
    await waitFor(() => expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(500_000));
  });
  it("commits the last range-key target on keyup", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.keyDown(seek, { key: "ArrowRight" });
    fireEvent.change(seek, { target: { value: "136" } });
    fireEvent.change(seek, { target: { value: "500" } });
    expect(api.negotiate).toHaveBeenCalledTimes(1);
    vi.mocked(api.negotiate).mockResolvedValue(converted(500_000, "key-session"));
    fireEvent.keyUp(seek, { key: "ArrowRight" });
    await waitFor(() => expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(500_000));
  });
  it.each(["resolve", "reject"])("retains the oldest pending closure after a second replacement: %s", async outcome => {
    const video = await open(); metadata(video); video.currentTime = 123;
    let resolve!: () => void; let reject!: (cause: Error) => void;
    vi.mocked(api.closePlaybackSession).mockImplementationOnce(() => new Promise((yes, no) => { resolve = () => yes({ closed: true }); reject = no; }));
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(123_000, "middle-session"));
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(api.closePlaybackSession).toHaveBeenCalledWith("hd-session", false));
    vi.mocked(api.negotiate).mockResolvedValueOnce({ ...converted(123_000, "last-session"), versionId: "hd" });
    chooseSetting("Version", "hd");
    await waitFor(() => expect(api.closePlaybackSession).toHaveBeenCalledWith("middle-session", false));
    expect(api.startTranscodeSession).not.toHaveBeenCalled();
    await act(async () => outcome === "resolve" ? resolve() : reject(new Error("Old closure failed")));
    if (outcome === "resolve") {
      await waitFor(() => expect(api.startTranscodeSession).toHaveBeenCalledWith("last-session"));
      expect(api.startTranscodeSession).toHaveBeenCalledTimes(1);
    } else {
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Tantalar could not prepare this video"));
      expect(api.startTranscodeSession).not.toHaveBeenCalled();
    }
  });
  it("sends resume before negotiation and displays title position and duration", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 120_000, durationMs: 600_000 } as never });
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session");
    metadata(video, 10);
    expect(api.negotiate).toHaveBeenCalledWith("hd-file", expect.anything(), undefined, undefined, 120_000, undefined);
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    expect(seek.getAttribute("max")).toBe("600");
    expect(seek.getAttribute("aria-valuetext")).toBe("2:00 of 10:00");
    expect(video.currentTime).toBe(0);
    video.currentTime = 3;
    fireEvent.timeUpdate(video);
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", 123_000, 600_000, undefined);
    expect(screen.getByRole("timer").textContent).toBe("2:03 / 10:00");
  });
  it("resumes inside a copied stream that starts at an earlier keyframe", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 120_000, durationMs: 600_000 } as never });
    vi.mocked(api.negotiate).mockResolvedValue(converted(111_500));
    const video = await open("/hls/converted-session");
    expect(vi.mocked(api.negotiate).mock.lastCall?.[1]).toMatchObject({ seeksToStart: true });
    metadata(video, 10);
    expect(video.currentTime).toBe(8.5);
    expect(screen.getByRole("timer").textContent).toBe("2:00 / 10:00");
    expect(screen.getByRole("status").textContent).not.toContain("starts from the beginning");
    // The picture before the position belongs to the stream, but it is not progress.
    video.currentTime = 2; fireEvent.timeUpdate(video); fireEvent.pause(video);
    expect(api.setResume).not.toHaveBeenCalled();
    video.currentTime = 8.5; fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", 120_000, 600_000, undefined);
    // Ten seconds back needs no new stream while the stream holds that time.
    Object.defineProperty(video, "seekable", { configurable: true, value: { length: 1, start: () => 0, end: () => 20 } });
    video.currentTime = 12;
    fireEvent.keyDown(screen.getByTestId("player-page").firstElementChild!, { key: "j" });
    expect(video.currentTime).toBe(2);
    expect(api.negotiate).toHaveBeenCalledTimes(1);
  });
  it.each([111_500, 118_200, 119_300])("keeps the saved position when the page closes before the picture of a stream from %i ms", async offset => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 120_000, durationMs: 600_000 } as never });
    vi.mocked(api.negotiate).mockResolvedValue(converted(offset));
    await open("/hls/converted-session");
    cleanup();
    for (const call of vi.mocked(api.setResume).mock.calls) expect(call[1]).toBeGreaterThanOrEqual(120_000);
  });
  it("plays on at the target of a seek into a copied stream", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    vi.mocked(api.negotiate).mockResolvedValue(converted(491_000, "seek-session"));
    vi.mocked(HTMLMediaElement.prototype.play).mockClear();
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.pointerDown(seek, { pointerId: 1 });
    fireEvent.change(seek, { target: { value: "500" } });
    fireEvent.pointerUp(seek, { pointerId: 1 });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/seek-session"));
    video.currentTime = 0; metadata(video, 10.5);
    expect(video.currentTime).toBe(9);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Playback position kept.");
  });
  it.each(["version", "audio"])("sends live title position for a %s switch into HLS", async choice => {
    const video = await open(); metadata(video); video.currentTime = 123;
    vi.mocked(api.negotiate).mockResolvedValue(converted(123_000));
    chooseSetting(choice === "audio" ? "Audio" : "Version", choice === "audio" ? "3" : "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/converted-session"));
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(123_000);
    video.currentTime = 0; metadata(video, 8);
    expect(video.currentTime).toBe(0);
    expect(screen.getByRole("status").textContent).toContain("Playback position kept.");
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", 123_000, 600_000, undefined);
  });
  it("uses title time for a later audio switch from a converted stream", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15); video.currentTime = 4;
    vi.mocked(api.negotiate).mockResolvedValue({ ...converted(124_000, "audio-session"), selectedAudioTrack: result().audioTracks![1] });
    chooseSetting("Audio", "3");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/audio-session"));
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(124_000);
  });
  it.each([60, 500])("restarts at title time %s outside the produced range and preserves track preferences", async target => {
    vi.mocked(api.negotiate).mockResolvedValue({ ...converted(120_000), selectedAudioTrack: result().audioTracks![1] });
    const video = await open("/hls/converted-session"); metadata(video, 15);
    Object.defineProperty(video, "seekable", { configurable: true, value: { length: 1, start: () => 0, end: () => 15 } });
    vi.mocked(api.negotiate).mockResolvedValue(converted(target * 1000, "seek-session"));
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: String(target) } });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/seek-session"));
    expect(api.negotiate).toHaveBeenLastCalledWith("hd-file", expect.anything(), "uhd", {
      audio: { lang: "eng", codec: "aac", streamIndex: 3 }, subtitle: null,
    }, target * 1000);
    expect(api.closePlaybackSession).toHaveBeenCalledWith("converted-session", false);
    video.currentTime = 0; metadata(video, 8);
    if (target < 120) expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", target * 1000, 600_000, true);
    expect(screen.getByRole("timer").textContent).toBe(target === 60 ? "1:00 / 10:00" : "8:20 / 10:00");
  });
  it("seeks within the produced range without replacing the session", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    Object.defineProperty(video, "seekable", { configurable: true, value: { length: 1, start: () => 0, end: () => 15 } });
    fireEvent.keyDown(window, { key: "l" });
    expect(video.currentTime).toBe(10);
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", 130_000, 600_000, undefined);
    expect(api.negotiate).toHaveBeenCalledTimes(1);
  });
  it.each([599.05, 600])("keeps a final second available for a tail seek: %s", async target => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    vi.mocked(api.negotiate).mockResolvedValue(converted(599_000, "end-session"));
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: String(target) } });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/end-session"));
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(599_000);
    video.currentTime = 0; metadata(video, 1);
    expect(video.currentTime).toBeCloseTo(target - 599);
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("uhd-file", Math.round(target * 1000), 600_000, undefined);
  });
  // The position comes from a longer cut, so the title is not finished.
  it.each([596_000, 600_000])("restarts a converted episode near its end from zero: %s", async positionMs => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs, durationMs: 700_000 } as never });
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(positionMs, "near-end-placeholder")).mockResolvedValueOnce(converted(0));
    const video = await open("/hls/converted-session"); metadata(video, 600);
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(0);
    expect(api.closePlaybackSession).toHaveBeenCalledWith("near-end-placeholder");
    expect(api.startTranscodeSession).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBe(0);
    expect(screen.getByRole("status").textContent).toContain("Near the end. Playback starts from the beginning.");
    vi.mocked(api.setResume).mockClear(); fireEvent.seeked(video);
    expect(api.setResume).not.toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();
  });
  it("uses the chosen longer cut's duration for the resume end margin", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 599_950, durationMs: 640_000 } as never });
    vi.mocked(api.negotiate).mockResolvedValue(converted(599_950, "longer-cut", 700_000));
    const video = await open("/hls/longer-cut"); metadata(video, 100);
    expect(api.negotiate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(599_950);
    expect(video.currentTime).toBe(0);
    expect(screen.getByRole("status").textContent).not.toContain("Near the end");
  });
  it("reopens at zero if only the chosen version reveals the end margin", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 599_950, durationMs: 700_000 } as never });
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(599_950)).mockResolvedValueOnce(converted(0, "from-start"));
    const video = await open("/hls/from-start"); metadata(video, 600);
    expect(api.closePlaybackSession).toHaveBeenCalledWith("converted-session");
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(0);
    expect(video.currentTime).toBe(0);
  });
  it("waits for drag release when a restart finishes during the drag", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    let release!: (value: PlaybackNegotiation) => void;
    vi.mocked(api.negotiate).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.change(seek, { target: { value: "136" } });
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    fireEvent.pointerDown(seek, { pointerId: 1 });
    fireEvent.change(seek, { target: { value: "400" } });
    await act(async () => release(converted(136_000, "first-seek")));
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/first-seek"));
    video.currentTime = 0;
    await act(async () => { metadata(video, 15); });
    expect(api.negotiate).toHaveBeenCalledTimes(2);
    expect((seek as HTMLInputElement).value).toBe("400");
    fireEvent.change(seek, { target: { value: "500" } });
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(500_000, "released-seek"));
    fireEvent.pointerUp(seek, { pointerId: 1 });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/released-seek"));
    expect(api.negotiate).toHaveBeenCalledTimes(3);
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(500_000);
  });

  it("queues the latest committed seek until the current restart has restored playback", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    const video = await open("/hls/converted-session"); metadata(video, 15);
    let release!: (value: PlaybackNegotiation) => void;
    vi.mocked(api.negotiate).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const seek = screen.getByRole("slider", { name: "Seek", exact: true });
    fireEvent.change(seek, { target: { value: "136" } });
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    fireEvent.change(seek, { target: { value: "400" } });
    fireEvent.change(seek, { target: { value: "500" } });
    expect(api.negotiate).toHaveBeenCalledTimes(2);
    await act(async () => release(converted(136_000, "first-seek")));
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/first-seek"));
    expect(api.negotiate).toHaveBeenCalledTimes(2);
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted(500_000, "latest-seek"));
    video.currentTime = 0; metadata(video, 15);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/latest-seek"));
    expect(vi.mocked(api.negotiate).mock.lastCall?.[4]).toBe(500_000);
  });
  it("keeps playing after an offset restore with infinite stream duration", async () => {
    const video = await open(); metadata(video); video.currentTime = 123;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    vi.mocked(api.negotiate).mockResolvedValue(converted(123_000));
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/converted-session"));
    video.currentTime = 0; metadata(video, Infinity);
    expect(video.play).toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Playback position kept.");
  });
  it("does not start a replacement worker when closing the old session fails", async () => {
    const video = await open(); metadata(video); video.currentTime = 123;
    vi.mocked(api.negotiate).mockResolvedValue(converted(123_000));
    vi.mocked(api.closePlaybackSession).mockRejectedValueOnce(new Error("Connection lost"));
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Tantalar could not prepare this video"));
    expect(api.startTranscodeSession).not.toHaveBeenCalled();
  });
  it("shifts the selected external subtitle to stream time", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted(120_000));
    vi.mocked(api.subtitles).mockResolvedValue({ tracks: [{ trackId: "external", lang: "eng", format: "srt", source: "external" }] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, text: async () => "WEBVTT\n\n00:02:01.000 --> 00:02:04.000\nHello" }));
    const video = await open("/hls/converted-session");
    await waitFor(() => expect(screen.getByRole("button", { name: "Subtitles", exact: true }).disabled).toBe(false));
    chooseSetting("Subtitles", "external");
    await waitFor(() => expect(video.querySelector("track")).not.toBeNull());
    const content = decodeURIComponent(video.querySelector("track")!.src);
    expect(content).toContain("00:00:01.000 --> 00:00:04.000");
    expect(content.match(/WEBVTT/g)).toHaveLength(1);
  });
});

describe("player version choice", () => {
  it("hides the picker for a single-version response", async () => {
    vi.mocked(api.negotiate).mockResolvedValue({ decision: result().decision });
    await open();
    rootSettings();
    expect(screen.queryByRole("menuitem", { name: /^Version:/ })).toBeNull();
  });
  it("shows names, quality, and the selected version for two versions", async () => {
    await open();
    const options = settingOptions("Version");
    expect(options.find(option => option.value === "hd")!.getAttribute("aria-checked")).toBe("true");
    expect(options.map(option => option.textContent)).toEqual(["Standard HD · 1080p", "Ultra HD · 2160p"]);
  });
  it.each([0, 123, 598])("restores live position or stays paused within the end margin: %s seconds", async position => {
    const video = await open();
    metadata(video);
    video.currentTime = position;
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 500_000 } as never });
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    video.currentTime = 0;
    metadata(video);
    expect(video.currentTime).toBe(position > 595 ? 0 : position);
    expect(api.resumePoint).toHaveBeenCalledTimes(1);
    expect(api.closePlaybackSession).toHaveBeenCalledWith("hd-session", false);
    fireEvent.seeked(video);
    if (position <= 595) expect(api.setResume).toHaveBeenCalledWith("uhd-file", position * 1000, 600_000, undefined);
    else expect(api.setResume).not.toHaveBeenCalledWith("uhd-file", expect.anything(), expect.anything(), expect.anything());
  });
  it("reports unavailable tracks and uses the target defaults", async () => {
    const video = await open();
    metadata(video);
    vi.mocked(api.negotiate).mockResolvedValue({ ...result("uhd"), trackFallbacks: ["audio", "subtitle"] });
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    metadata(video);
    expect(screen.getByRole("status").textContent).toContain("Audio and Subtitle track unavailable in this version. The default track is selected.");
    expect(api.negotiate).toHaveBeenLastCalledWith("hd-file", expect.anything(), "uhd", { audio: { lang: "eng", codec: "aac" }, subtitle: null }, 0);
    expect(settingValue("Subtitles")).toBe("");
  });
  it("retains a matching subtitle on the target file", async () => {
    const subtitle = (id: string) => ({ trackId: id, lang: "eng", format: "srt" as const, source: "embedded" as const });
    vi.mocked(api.subtitles).mockImplementation(async file => ({ tracks: [subtitle(`${file}-sub`)] }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, text: async () => "1\n00:00:01,000 --> 00:00:02,000\nHello" }));
    const video = await open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Subtitles", exact: true }).disabled).toBe(false));
    chooseSetting("Subtitles", "hd-file-sub");
    vi.mocked(api.negotiate).mockResolvedValue({ ...result("uhd"), decision: { ...result("uhd").decision, subtitleTrackId: "uhd-file-sub" } });
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(settingValue("Subtitles")).toBe("uhd-file-sub"));
    expect(api.negotiate).toHaveBeenLastCalledWith("hd-file", expect.anything(), "uhd", expect.objectContaining({ subtitle: { lang: "eng", format: "srt", source: "embedded" } }), 0);
    await waitFor(() => expect(video.querySelector("track")?.srclang).toBe("eng"));
    vi.unstubAllGlobals();
  });
  it("keeps unsupported subtitle formats off and reports the reason", async () => {
    vi.mocked(api.subtitles).mockResolvedValue({ tracks: [{ trackId: "pgs", lang: "eng", format: "pgs", source: "embedded" }] });
    await open();
    chooseSetting("Subtitles", "pgs");
    expect(screen.getByRole("alert").textContent).toContain("not browser-renderable");
    expect(settingValue("Subtitles")).toBe("");
  });
  it("toggles captions off and restores the last renderable choice with the C key", async () => {
    vi.mocked(api.subtitles).mockResolvedValue({ tracks: [
      { trackId: "eng", lang: "eng", format: "srt", source: "external" },
      { trackId: "fra", lang: "fra", format: "srt", source: "external" },
    ] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, text: async () => "1\n00:00:01,000 --> 00:00:02,000\nHello" }));
    await open();
    const cc = screen.getByRole("button", { name: "Subtitles", exact: true });
    await waitFor(() => expect(cc.disabled).toBe(false));
    fireEvent.keyDown(window, { key: "c" });
    expect(cc.getAttribute("data-active")).toBe("true");
    chooseSetting("Subtitles", "fra");
    fireEvent.keyDown(window, { key: "c" }); expect(cc.getAttribute("data-active")).toBe("false");
    fireEvent.keyDown(window, { key: "c" }); expect(settingValue("Subtitles")).toBe("fra");
  });
  it("releases the old session before starting a replacement HLS worker", async () => {
    const video = await open();
    video.currentTime = 123;
    let release!: () => void;
    vi.mocked(api.closePlaybackSession).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ closed: true }); }));
    const start = vi.spyOn(api, "startTranscodeSession").mockResolvedValue({ started: "uhd-session", ready: true });
    vi.mocked(api.negotiate).mockResolvedValue({ ...result("uhd"), decision: { mode: "hls", sessionId: "uhd-session", manifestUrl: "/hls/uhd", qualities: ["720p"], reason: "Transcode" } });
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(api.closePlaybackSession).toHaveBeenCalledWith("hd-session", false));
    expect(start).not.toHaveBeenCalled();
    await act(async () => release());
    await waitFor(() => expect(start).toHaveBeenCalledWith("uhd-session"));
    await waitFor(() => expect(video.getAttribute("src")).toContain("/hls/uhd"));
    video.currentTime = 0;
    metadata(video);
    expect(video.currentTime).toBe(123);
  });
  it.each(["version", "audio"])("protects saved progress when a %s switch starts a short HLS stream", async choice => {
    const video = await open();
    Object.defineProperty(video, "duration", { configurable: true, value: 5400 });
    video.currentTime = 2700;
    vi.spyOn(api, "startTranscodeSession").mockResolvedValue({ started: "short-session", ready: true });
    vi.mocked(api.negotiate).mockResolvedValue({ ...result("uhd"), decision: {
      mode: "hls", sessionId: "short-session", manifestUrl: "/hls/short", qualities: ["720p"], reason: "Transcode",
    } });
    chooseSetting(choice === "audio" ? "Audio" : "Version", choice === "audio" ? "3" : "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/hls/short"));
    Object.defineProperty(video, "duration", { configurable: true, value: 2 });
    video.currentTime = 0;
    vi.mocked(api.setResume).mockClear();
    fireEvent.loadedMetadata(video);
    fireEvent.seeked(video);
    fireEvent.ended(video);
    expect(api.setResume).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("This stream starts from the beginning. Your saved position is unchanged.");
    expect(screen.getByRole("status").textContent).not.toContain("position kept");
    cleanup();
    expect(api.setResume).not.toHaveBeenCalled();
  });
  it.each(["l", "slider"])("keeps protected progress after a forward seek through %s in a zero-start stream", async control => {
    const video = await open();
    Object.defineProperty(video, "duration", { configurable: true, value: 5400 });
    video.currentTime = 2700;
    vi.spyOn(api, "startTranscodeSession").mockResolvedValue({ started: "zero-session", ready: true });
    vi.mocked(api.negotiate).mockResolvedValue({ ...result("uhd"), decision: {
      mode: "hls", sessionId: "zero-session", manifestUrl: "/hls/zero", qualities: ["720p"], reason: "Transcode",
    } });
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/hls/zero"));
    Object.defineProperty(video, "duration", { configurable: true, value: 60 });
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    vi.mocked(api.setResume).mockClear();
    if (control === "l") fireEvent.keyDown(window, { key: "l" });
    else fireEvent.change(screen.getByRole("slider", { name: "Seek" }), { target: { value: "10" } });
    expect(video.currentTime).toBe(10);
    fireEvent.seeked(video);
    expect(api.setResume).not.toHaveBeenCalled();
    cleanup();
    expect(api.setResume).not.toHaveBeenCalled();
  });
  it("does not report a user's position as the switch restore result", async () => {
    const video = await open();
    metadata(video);
    video.currentTime = 120;
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    Object.defineProperty(video, "seeking", { configurable: true, value: true });
    video.currentTime = 0;
    metadata(video);
    fireEvent.change(screen.getByRole("slider", { name: "Seek" }), { target: { value: "200" } });
    fireEvent.seeked(video);
    expect(screen.getByRole("status").textContent).toBe("Version changed.");
  });
  it("reports a seek chain from thirty to five to ten seconds as a rewind", async () => {
    const video = await open();
    metadata(video);
    video.currentTime = 30;
    const seek = screen.getByRole("slider", { name: "Seek" });
    fireEvent.change(seek, { target: { value: "5" } });
    fireEvent.change(seek, { target: { value: "10" } });
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("hd-file", 10_000, 600_000, true);
    fireEvent.keyDown(window, { key: "l" });
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("hd-file", 20_000, 600_000, undefined);
  });
  it("reports rapid J J L keys relative to the start of the seek chain", async () => {
    const video = await open();
    metadata(video);
    video.currentTime = 30;
    for (const key of ["j", "j", "l"]) fireEvent.keyDown(window, { key });
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("hd-file", 20_000, 600_000, true);
  });
  it("blocks every lower resume write after a failed switch restore, including a rewind", async () => {
    const video = await open();
    Object.defineProperty(video, "duration", { configurable: true, value: 5400 });
    video.currentTime = 2700;
    vi.spyOn(api, "startTranscodeSession").mockResolvedValue({ started: "locked-session", ready: true });
    vi.mocked(api.negotiate).mockResolvedValue({ ...result("uhd"), decision: {
      mode: "hls", sessionId: "locked-session", manifestUrl: "/hls/locked", qualities: ["720p"], reason: "Transcode",
    } });
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/hls/locked"));
    Object.defineProperty(video, "duration", { configurable: true, value: 60 });
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    vi.mocked(api.setResume).mockClear();
    fireEvent.keyDown(window, { key: "l" });
    fireEvent.seeked(video);
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.seeked(video);
    expect(video.currentTime).toBe(0);
    expect(api.setResume).not.toHaveBeenCalled();
    cleanup();
    expect(api.setResume).not.toHaveBeenCalled();
  });
  it.each([598, 600, 601])("does not restart playing when the restore target is near the end: %s", async target => {
    const video = await open();
    metadata(video);
    video.currentTime = target;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    video.currentTime = 0;
    metadata(video);
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(0);
    expect(screen.getByRole("status").textContent).toContain(target <= 600 ? "Near the end. Playback starts from the beginning." : "This stream starts from the beginning.");
  });
  it("finishes the restore notice for an infinite-duration stream without a seek", async () => {
    const video = await open();
    metadata(video);
    video.currentTime = 120;
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    video.currentTime = 0;
    Object.defineProperty(video, "duration", { configurable: true, value: Infinity });
    fireEvent.loadedMetadata(video);
    expect(screen.getByRole("status").textContent).toContain("starts from the beginning");
  });
  it("does not pause an early user play on an initial infinite-duration load", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 120_000 } as never });
    const video = await open();
    Object.defineProperty(video, "duration", { configurable: true, value: Infinity });
    await video.play();
    fireEvent.loadedMetadata(video);
    expect(video.pause).not.toHaveBeenCalled();
  });
  it.each(["emptied", "error"])("clears an abandoned seek chain on %s", async event => {
    const video = await open(); metadata(video); video.currentTime = 30;
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "5" } });
    fireEvent(video, new Event(event));
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "10" } });
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("hd-file", 10_000, 600_000, undefined);
  });
  it("keeps the failed-restore lock during a timeupdate in an active seek chain", async () => {
    const video = await open();
    Object.defineProperty(video, "duration", { configurable: true, value: 5400 }); video.currentTime = 2700;
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    video.currentTime = 0; Object.defineProperty(video, "duration", { configurable: true, value: 60 });
    fireEvent.loadedMetadata(video); vi.mocked(api.setResume).mockClear();
    Object.defineProperty(video, "duration", { configurable: true, value: 5400 });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "3000" } });
    fireEvent.timeUpdate(video);
    fireEvent.change(screen.getByRole("slider", { name: "Seek", exact: true }), { target: { value: "10" } });
    fireEvent.seeked(video);
    expect(api.setResume).not.toHaveBeenCalled();
  });
  it("does not restart playback when the active audio option is selected", async () => {
    const video = await open(); metadata(video); fireEvent.canPlay(video); video.currentTime = 75;
    chooseSetting("Audio", "1");
    expect(api.negotiate).toHaveBeenCalledTimes(1);
    expect(api.closePlaybackSession).not.toHaveBeenCalled();
    expect(video.getAttribute("src")).toContain("/stream/hd");
    expect(video.currentTime).toBe(75);
    expect(screen.getByRole("status").textContent).toBe("");
  });
  it("selects commentary by index in the same file and omits the index on a version switch", async () => {
    const video = await open();
    metadata(video);
    video.currentTime = 75;
    vi.mocked(api.negotiate).mockResolvedValueOnce({ ...result(), decision: { ...result().decision, sessionId: "audio-session", streamUrl: "/stream/audio" },
      selectedAudioTrack: { streamIndex: 3, lang: "eng", codec: "aac" } });
    chooseSetting("Audio track", "3");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/audio"));
    metadata(video);
    expect(screen.getByRole("status").textContent).toBe("Audio track changed. Playback position kept.");
    expect(api.negotiate).toHaveBeenLastCalledWith("hd-file", expect.anything(), "hd", {
      audio: { streamIndex: 3, lang: "eng", codec: "aac" }, subtitle: null,
    }, 75_000);
    expect(video.currentTime).toBe(75);
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    metadata(video);
    expect(screen.getByRole("status").textContent).toBe("Version changed. Playback position kept.");
    expect(api.negotiate).toHaveBeenLastCalledWith("hd-file", expect.anything(), "uhd", {
      audio: { lang: "eng", codec: "aac" }, subtitle: null,
    }, 75_000);
  });
  it.each(["j", "ArrowLeft", "slider"])("reports a user rewind through %s with allowRewind", async control => {
    const video = await open();
    metadata(video);
    video.currentTime = 100;
    if (control === "slider") fireEvent.change(screen.getByRole("slider", { name: "Seek" }), { target: { value: "90" } });
    else fireEvent.keyDown(window, { key: control });
    expect(video.currentTime).toBe(90);
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("hd-file", 90_000, 600_000, true);
  });
  it("restores playing state across a version change", async () => {
    const video = await open();
    metadata(video);
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    video.currentTime = 120;
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    metadata(video);
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBe(120);
  });
  it("uses one seek control, removes native controls, and clamps keyboard seeks", async () => {
    const video = await open();
    metadata(video);
    expect(video.hasAttribute("controls")).toBe(false);
    expect(screen.getAllByRole("slider", { name: "Seek" })).toHaveLength(1);
    video.currentTime = 5;
    fireEvent.keyDown(window, { key: "j" });
    expect(video.currentTime).toBe(0);
    video.currentTime = 599;
    fireEvent.keyDown(window, { key: "l" });
    expect(video.currentTime).toBe(600);
  });
  it("keeps form keys local and supports volume and mute", async () => {
    const video = await open();
    metadata(video);
    video.currentTime = 100;
    rootSettings();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: /^Version:/ }), { key: "j" });
    fireEvent.keyDown(screen.getByRole("menu", { name: "Playback settings" }), { key: "Escape" });
    expect(video.currentTime).toBe(100);
    fireEvent.change(screen.getByRole("slider", { name: "Volume" }), { target: { value: "0.25" } });
    expect(video.volume).toBe(0.25);
    fireEvent.click(screen.getByRole("button", { name: "Mute", exact: true }));
    expect(video.muted).toBe(true);
    fireEvent.keyDown(window, { key: "m" });
    expect(video.muted).toBe(false);
    fireEvent.keyDown(screen.getByRole("button", { name: "Mute", exact: true }), { key: " " });
    expect(video.play).not.toHaveBeenCalled();
  });
  it.each(["input", "textarea"])("ignores shortcut help while typing in a %s", async tag => {
    await open();
    const field = document.createElement(tag); document.body.append(field);
    try {
      field.focus(); fireEvent.keyDown(field, { key: "?" });
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
    } finally { field.remove(); }
  });
  it("opens help from a focused Info row with ? and resets a displaced settings submenu", async () => {
    await open();
    rootSettings(); fireEvent.click(screen.getByRole("menuitem", { name: /^Audio:/ }));
    fireEvent.keyDown(document.activeElement!, { key: "?" });
    expect(screen.queryByRole("menu")).toBeNull();
    let close = screen.getByRole("button", { name: "Close panel" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Info", exact: true }));
    rootSettings(); expect(screen.getByRole("menu", { name: "Playback settings" })).toBeDefined();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    fireEvent.click(screen.getByRole("button", { name: "Info", exact: true }));
    const help = screen.getByRole("button", { name: "Keyboard shortcuts", exact: true });
    help.focus(); fireEvent.keyDown(help, { key: "?" });
    close = screen.getByRole("button", { name: "Close panel" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Info", exact: true }));
  });
  it.each(["Settings", "Info"])("keeps controls visible beyond the hide timer while %s is open", async panel => {
    const video = await open();
    vi.useFakeTimers();
    try {
      Object.defineProperty(video, "paused", { configurable: true, value: false }); fireEvent.play(video);
      fireEvent.click(screen.getByRole("button", { name: panel, exact: true }));
      act(() => { vi.advanceTimersByTime(4000); });
      expect(screen.getByRole("group", { name: "Playback controls" }).getAttribute("data-hidden")).toBe("false");
      expect(screen.queryByRole(panel === "Settings" ? "menu" : "dialog")).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it("requests fullscreen on the stage that contains the overlay", async () => {
    const video = await open();
    const surface = video.closest(".tantalar-player-stage")!;
    const request = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(surface, "requestFullscreen", { configurable: true, value: request });
    fireEvent.keyDown(window, { key: "f" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(surface.contains(screen.getByRole("slider", { name: "Seek" }))).toBe(true);
  });
  it("hides controls after inactivity and shows them on pointer, focus, and pause", async () => {
    const video = await open();
    vi.useFakeTimers();
    try {
      const controls = screen.getByRole("group", { name: "Playback controls" });
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      fireEvent.play(video);
      act(() => { vi.advanceTimersByTime(3000); });
      // Without a picture there is nothing to uncover, and the way back stays.
      expect(controls.getAttribute("data-hidden")).toBe("false");
      fireEvent.playing(video);
      expect(controls.getAttribute("data-hidden")).toBe("true");
      fireEvent.pointerMove(video.parentElement!);
      expect(controls.getAttribute("data-hidden")).toBe("false");
      act(() => { vi.advanceTimersByTime(3000); });
      fireEvent.focus(screen.getByRole("button", { name: "Pause", exact: true }));
      expect(controls.getAttribute("data-hidden")).toBe("false");
      act(() => { vi.advanceTimersByTime(3000); });
      Object.defineProperty(video, "paused", { configurable: true, value: true });
      fireEvent.pause(video);
      expect(controls.getAttribute("data-hidden")).toBe("false");
    } finally { vi.useRealTimers(); }
  });
  it("returns focus to Settings and ignores disabled version choices during a switch", async () => {
    const video = await open();
    metadata(video);
    let resolve!: (value: PlaybackNegotiation) => void;
    vi.mocked(api.negotiate).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    chooseSetting("Version", "uhd");
    const gear = screen.getByRole("button", { name: "Settings", exact: true });
    expect(document.activeElement).toBe(gear);
    rootSettings();
    const row = screen.getByRole("menuitem", { name: /^Version:/ });
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("button", { name: "Subtitles", exact: true }).disabled).toBe(true);
    for (const label of ["Audio", "Quality", "Mode", "Encoder"]) {
      const disabledRow = screen.getByRole("menuitem", { name: new RegExp(`^${label}:`) });
      expect(disabledRow.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(disabledRow);
      expect(screen.queryByRole("menu", { name: `${label} options` })).toBeNull();
    }

    fireEvent.click(row);
    expect(screen.queryByRole("menu", { name: "Version options" })).toBeNull();
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    await act(async () => resolve(result("uhd")));
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    metadata(video);
    expect(screen.getByRole("menuitem", { name: /^Version:/ }).getAttribute("aria-disabled")).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu", { name: "Playback settings" }), { key: "Escape" });
    expect(document.activeElement).toBe(gear);
  });
  it("clears the visual toast after four seconds and keeps the live region mounted", async () => {
    const video = await open();
    metadata(video);
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(video.getAttribute("src")).toContain("/stream/uhd"));
    vi.useFakeTimers();
    try {
      metadata(video);
      fireEvent.canPlay(video);
      expect(video.parentElement!.querySelector(".tantalar-player__status")).not.toBeNull();
      act(() => { vi.advanceTimersByTime(4000); });
      expect(screen.getByRole("status").textContent).toBe("");
      expect(video.parentElement!.querySelector(".tantalar-player__status")).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it("falls back to native video fullscreen on iPhone and keeps errors inside the surface", async () => {
    const video = await open();
    const nativeFullscreen = vi.fn();
    Object.defineProperty(video, "webkitEnterFullscreen", { configurable: true, value: nativeFullscreen });
    fireEvent.click(screen.getByRole("button", { name: "Enter fullscreen" }));
    expect(nativeFullscreen).toHaveBeenCalledTimes(1);
    vi.mocked(api.subtitles).mockResolvedValue({ tracks: [{ trackId: "pgs", lang: "eng", format: "pgs", source: "embedded" }] });
    await act(async () => { await client.invalidateQueries({ queryKey: ["subtitles"] }); });
    settingOptions("Subtitles");
    await waitFor(() => expect(screen.getByRole("menuitemradio", { name: /PGS/ })).toBeDefined());
    chooseSetting("Subtitles", "pgs");
    expect(video.parentElement!.contains(screen.getByRole("alert"))).toBe(true);
  });
  it("syncs paused state on source events", async () => {
    const video = await open();
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.play(video);
    expect(screen.getByRole("button", { name: "Pause", exact: true })).toBeTruthy();
    Object.defineProperty(video, "paused", { configurable: true, value: true });
    fireEvent.loadStart(video);
    expect(screen.getByRole("button", { name: "Play", exact: true })).toBeTruthy();
  });
  it("does not autoplay another version when a movie ends", async () => {
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: versions.map(version => ({ fileId: version.fileId, itemKey: "movie", kind: "movie", title: "Movie", libraryId: "main" })), collections: [], continueWatching: [] });
    const video = await open();
    const hash = window.location.hash;
    fireEvent.ended(video);
    expect(window.location.hash).toBe(hash);
  });
  it("puts the way back, title and summary over the picture", async () => {
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: [{ fileId: "hd-file", itemKey: "movie", kind: "movie", title: "Movie", libraryId: "main", year: 2026,
      metadataSnapshot: { runtimeMinutes: 101 } } as never], collections: [], continueWatching: [] });
    const onBack = vi.fn();
    render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="hd-file" back={{ label: "Back to Media", onBack }} /></QueryClientProvider></MantineProvider>);
    const surface = (await screen.findByTestId("player-video")).parentElement!;
    const back = screen.getByRole("button", { name: "Back to Media" });
    expect(surface.contains(back)).toBe(true);
    expect(surface.contains(await screen.findByRole("heading", { level: 1, name: "Movie" }))).toBe(true);
    expect(screen.getByText("2026 · 101 min", { exact: true })).toBeTruthy();
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
  it("keeps the active source and position when version negotiation fails", async () => {
    const video = await open();
    video.currentTime = 42;
    vi.mocked(api.negotiate).mockRejectedValue(new Error("Not available"));
    chooseSetting("Version", "uhd");
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Could not change version. Try again."));
    expect(video.getAttribute("src")).toContain("/stream/hd");
    expect(video.currentTime).toBe(42);
  });
});

// The UHD limit is a browser report, not a codec-name assumption.
describe("playback capability limits", () => {
  it.each([false, true])("permits UHD only when decoding is supported and smooth: %s", async smooth => {
    const original = Object.getOwnPropertyDescriptor(navigator, "mediaCapabilities");
    Object.defineProperty(navigator, "mediaCapabilities", { configurable: true, value: {
      decodingInfo: vi.fn().mockResolvedValue({ supported: true, smooth }),
    } });
    try { expect(await playbackCapabilities()).toMatchObject({ maxVideoHeight: smooth ? 2160 : 1080, supportsHdr: false }); }
    finally {
      if (original) Object.defineProperty(navigator, "mediaCapabilities", original);
      else delete (navigator as unknown as Record<string, unknown>).mediaCapabilities;
    }
  });
});
