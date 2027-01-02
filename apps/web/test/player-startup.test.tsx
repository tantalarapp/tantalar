import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlaybackNegotiation } from "@tantalar/contracts";
import { api } from "../src/api";
import { attachPlayback } from "../src/player/engine";
import { PlayerPage } from "../src/pages/PlayerPage";

vi.mock("../src/player/engine", async importOriginal => ({
  ...await importOriginal<typeof import("../src/player/engine")>(),
  attachPlayback: vi.fn((video, decision) => {
    video.src = decision.streamUrl ?? decision.manifestUrl;
    return { destroy: () => video.removeAttribute("src"), setQuality: vi.fn() };
  }),
}));

const converted = (sessionId: string, streamOffsetMs = 0): PlaybackNegotiation => ({
  fileId: "file", versionId: "hd", mediaInfo: { videoCodec: "hevc", audioCodec: "aac", height: 578 },
  decision: { mode: "hls", sessionId, manifestUrl: `/hls/${sessionId}`, qualities: ["720x578"], reason: "The browser does not support the mkv container.",
    streamOffsetMs, durationMs: 2_620_000 },
  selectedAudioTrack: { streamIndex: 1, lang: "eng", codec: "aac", default: true },
  audioTracks: [{ streamIndex: 1, lang: "eng", codec: "aac", default: true }],
} as PlaybackNegotiation);

let client: QueryClient;
let start: { resolve: (value: { ready: boolean }) => void; reject: (cause: Error) => void };
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(api, "lookupLibrary").mockResolvedValue({ items: [], collections: [], continueWatching: [] });
  vi.spyOn(api, "negotiate").mockResolvedValue(converted("one"));
  vi.spyOn(api, "subtitles").mockResolvedValue({ tracks: [] });
  vi.spyOn(api, "resumePoint").mockResolvedValue({ resumePoint: null });
  vi.spyOn(api, "setResume").mockResolvedValue({ accepted: true } as never);
  vi.spyOn(api, "closePlaybackSession").mockResolvedValue({ closed: true });
  vi.spyOn(api, "touchPlaybackSession").mockResolvedValue({ touched: "session" });
  vi.spyOn(api, "systemLoad").mockResolvedValue({ level: "normal", overloaded: false, reasons: [], summary: "System load is normal.", updatedAt: "2026-01-01T00:00:00.000Z" });
  vi.spyOn(api, "startTranscodeSession").mockImplementation(() => new Promise((resolve, reject) => { start = { resolve, reject }; }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => { vi.useRealTimers(); cleanup(); client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const show = () => render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="file" /></QueryClientProvider></MantineProvider>);
const status = () => screen.getByRole("status").textContent;
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function open() {
  show();
  await waitFor(() => expect(api.startTranscodeSession).toHaveBeenCalled());
  return screen.getByTestId("player-video") as HTMLVideoElement;
}
async function attached(sessionId = "one") {
  const video = screen.getByTestId("player-video") as HTMLVideoElement;
  await act(async () => start.resolve({ ready: true }));
  await waitFor(() => expect(video.getAttribute("src")).toBe(`/hls/${sessionId}`));
  return video;
}

describe("player startup", () => {
  it("reports a viewer pause and resume with the session position", async () => {
    await open();
    const video = await attached();
    fireEvent.playing(video);
    fireEvent.pause(video);
    await wait(10_000);
    expect(vi.mocked(api.touchPlaybackSession).mock.calls.at(-1)?.[3]).toBe(true);
    fireEvent.playing(video);
    await wait(10_000);
    expect(vi.mocked(api.touchPlaybackSession).mock.calls.at(-1)?.[3]).toBe(false);
  });

  it("names each step until the first picture and explains a slow start", async () => {
    await open();
    expect(status()).toBe("Preparing the stream…");
    expect(screen.queryByText(/hard disk was asleep/)).toBeNull();
    await wait(4_000);
    expect(screen.getByText(/hard disk was asleep/)).toBeTruthy();
    expect(screen.queryByText("This is taking longer than usual.")).toBeNull();
    await wait(6_000);
    expect(screen.getByText("This is taking longer than usual.")).toBeTruthy();
    // The server is still at work. A new attempt would start the same work again.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    const video = await attached();
    expect(status()).toBe("Loading the video…");
    expect(screen.queryByText(/hard disk was asleep/)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    fireEvent.canPlay(video);
    expect(screen.queryByTestId("player-waiting")).toBeNull();
    expect(status()).toBe("");
  });

  it("opens a new session at the saved position when the video does not load", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 120_000 } } as never);
    vi.mocked(api.negotiate).mockResolvedValue(converted("one", 120_000));
    await open(); await attached();
    await wait(10_000);
    vi.mocked(api.negotiate).mockResolvedValue(converted("two", 120_000));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(api.startTranscodeSession).toHaveBeenLastCalledWith("two"));
    expect(api.closePlaybackSession).toHaveBeenCalledWith("one", false);
    expect(vi.mocked(api.negotiate).mock.lastCall![4]).toBe(120_000);
    // The new attempt gets its own time before the slow message.
    expect(screen.queryByText("This is taking longer than usual.")).toBeNull();
    const video = await attached("two");
    Object.defineProperty(video, "duration", { configurable: true, value: 600 });
    fireEvent.loadedMetadata(video);
    expect(video.play).toHaveBeenCalledTimes(1);
  });

  it("shows the conversion limit once with one retry", async () => {
    const message = "The server is already converting as many videos as it can. Try again when another video stops.";
    await open();
    await act(async () => start.reject(new Error(message)));
    expect((await screen.findByRole("alert")).textContent).toBe("Playback could not start" + message);
    expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
  });

  it.each(["", "FFmpeg did not produce a playable HLS stream within 12 seconds", "session_limit: /private/file"])("uses a safe fallback for %s and Play tries again", async reason => {
    await open();
    await act(async () => start.reject(new Error(reason)));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Playback could not start");
    expect(alert.textContent).toBe("Playback could not startTantalar could not prepare this video. Try again, or choose another mode in Settings.");
    expect(screen.queryByTestId("player-waiting")).toBeNull();
    vi.mocked(api.negotiate).mockResolvedValue(converted("two"));
    fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
    await waitFor(() => expect(api.startTranscodeSession).toHaveBeenLastCalledWith("two"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(status()).toBe("Preparing the stream…");
  });

  it("keeps the failure when the new attempt also fails", async () => {
    await open();
    await act(async () => start.reject(new Error("No worker")));
    vi.mocked(api.negotiate).mockRejectedValueOnce(new Error("Could not reach Tantalar. Check that the server is running and try again."));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not reach Tantalar."));
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("explains unsupported converted streams without blaming the network", async () => {
    await open(); await attached();
    act(() => vi.mocked(attachPlayback).mock.lastCall![2].onError("This browser cannot play converted streams."));
    expect(screen.getByRole("alert").textContent).toContain("This browser could not play the video");
  });

  it("hides technical errors before settings are available", async () => {
    vi.mocked(api.negotiate).mockRejectedValueOnce(new Error("/internal/worker"));
    show();
    expect((await screen.findByRole("alert")).textContent).toBe("Playback unavailableTantalar could not prepare this video. Try again.");
  });

  it("returns to the position where playback stopped", async () => {
    await open(); const video = await attached();
    Object.defineProperty(video, "duration", { configurable: true, value: 600 });
    fireEvent.loadedMetadata(video); fireEvent.playing(video);
    video.currentTime = 75;
    act(() => vi.mocked(attachPlayback).mock.lastCall![2].onError("playback error: fragLoadError", false));
    expect(screen.getByRole("alert").textContent).toContain("Playback stopped");
    // Teardown resets the element.
    video.currentTime = 0; fireEvent.timeUpdate(video);
    vi.mocked(api.negotiate).mockResolvedValue(converted("two", 75_000));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.negotiate).mock.lastCall![4]).toBe(75_000);
  });

  it("keeps the first cause and position when the server later drops the session", async () => {
    const video = await open();
    await attached();
    fireEvent.playing(video);
    video.currentTime = 600;
    vi.mocked(api.touchPlaybackSession).mockRejectedValue(Object.assign(new Error("gone"), { status: 404 }));
    act(() => vi.mocked(attachPlayback).mock.calls.at(-1)![2].onError("fragLoadError"));
    // Teardown of the failed source resets the element.
    video.currentTime = 0;
    await wait(20_000);
    expect(screen.getByRole("alert").textContent).toContain("The video stopped loading");
    expect(screen.getByRole("alert").textContent).not.toContain("session ended");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.negotiate).mock.calls.at(-1)![4]).toBe(600_000);
  });

  it("stops the picture on a failure, even with buffered data", async () => {
    const video = await open();
    await attached();
    fireEvent.playing(video);
    Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
    act(() => vi.mocked(attachPlayback).mock.calls.at(-1)![2].onError("fragLoadError"));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  });

  it("continues from the failed position after a change in Settings", async () => {
    const video = await open();
    await attached();
    fireEvent.playing(video);
    video.currentTime = 600;
    act(() => vi.mocked(attachPlayback).mock.calls.at(-1)![2].onError("fragLoadError"));
    video.currentTime = 0;
    vi.mocked(api.negotiate).mockResolvedValue(converted("two"));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Mode/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Convert/ }));
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.negotiate).mock.calls.at(-1)![4]).toBe(600_000);
    await waitFor(() => expect(api.startTranscodeSession).toHaveBeenCalledTimes(2));
    vi.mocked(HTMLMediaElement.prototype.play).mockClear();
    Object.defineProperty(video, "duration", { configurable: true, value: 2620 });
    await attached("two");
    fireEvent.loadedMetadata(video);
    fireEvent.canPlay(video);
    fireEvent.seeked(video);
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
  });

  it("shows buffering during playback only while data is missing", async () => {
    await open(); const video = await attached();
    fireEvent.playing(video); fireEvent.waiting(video);
    expect(status()).toBe("Buffering…");
    fireEvent.playing(video);
    expect(screen.queryByTestId("player-waiting")).toBeNull();
  });

  it("retries a refused negotiation from the first screen", async () => {
    vi.mocked(api.negotiate).mockRejectedValueOnce(new Error("Tantalar took too long to respond. Please try again."));
    show();
    expect(screen.getByRole("status").textContent).toBe("Preparing playback…");
    expect((await screen.findByRole("alert")).textContent).toContain("took too long");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(api.startTranscodeSession).toHaveBeenCalledWith("one"));
  });

  it("explains slow buffering when the server reports heavy load and clears it on recovery", async () => {
    vi.spyOn(api, "systemLoad").mockResolvedValue({
      level: "high",
      overloaded: true,
      reasons: ["cpu_load", "io_wait"],
      summary: "High CPU load and disk wait.",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const video = await open();
    await attached();
    fireEvent.playing(video);
    fireEvent.waiting(video);
    await wait(4_000);
    await waitFor(() => expect(screen.getByText(/server is under heavy load/i, { selector: "p" })).toBeTruthy());
    expect(status()).toContain("server is under heavy load");
    await wait(6_000);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("This is taking longer than usual.")).toBeNull();

    // Heartbeat reports recovery -> overload hint disappears while buffering.
    vi.mocked(api.touchPlaybackSession).mockResolvedValue({
      touched: "one",
      serverLoad: {
        level: "normal",
        overloaded: false,
        reasons: [],
        summary: "System load is normal.",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    });
    await wait(10_000);
    await waitFor(() => expect(screen.queryByText(/server is under heavy load/i, { selector: "p" })).toBeNull());
    expect(status()).toBe("Buffering…");
    expect(screen.getByText("This is taking longer than usual.")).toBeTruthy();
  });
});
