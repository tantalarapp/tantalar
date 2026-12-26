/**
 * AirPlay in the web player: the receiver source in each playback path, the
 * opt-in on negotiation, and the Safari picker button.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useRef } from "react";
import type { PlaybackNegotiation } from "@tantalar/contracts";
import { api } from "../src/api";
import { PlayerSurface } from "../src/player/PlayerSurface";
import { PlayerPage } from "../src/pages/PlayerPage";

vi.mock("../src/player/engine", async importOriginal => ({
  ...await importOriginal<typeof import("../src/player/engine")>(),
  attachPlayback: vi.fn((video, decision, hooks) => {
    video.src = decision.streamUrl ?? decision.manifestUrl;
    hooks.onQualities([{ index: -1, label: "Direct" }]);
    return { destroy: () => video.removeAttribute("src"), setQuality: vi.fn(), airplay: Boolean(decision.airplayUrl) };
  }),
}));
const realEngine = () => vi.importActual<typeof import("../src/player/engine")>("../src/player/engine");

const AIRPLAY_HLS = "/api/v1/airplay/grant-hls/manifest.m3u8";
const AIRPLAY_DIRECT = "/api/v1/airplay/grant-direct/stream";
const hooks = () => ({ onQualities: vi.fn(), onError: vi.fn() });

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  delete (HTMLVideoElement.prototype as { webkitShowPlaybackTargetPicker?: unknown }).webkitShowPlaybackTargetPicker;
});

/** iPhone Safari: ManagedMediaSource that decodes the converted stream, no MediaSource, native HLS. */
function iPhone(managed = true) {
  vi.stubGlobal("MediaSource", undefined);
  vi.stubGlobal("ManagedMediaSource", Object.assign(class {}, { isTypeSupported: vi.fn((type: string) => managed && /avc1.*mp4a/.test(type)) }));
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation(type => type === "application/vnd.apple.mpegurl" ? "maybe" : "");
}

/**
 * A stand-in for hls.js 1.7.1 with ManagedMediaSource. Its buffer controller
 * is the first MEDIA_ATTACHING listener: it forces disableRemotePlayback,
 * replaces every source child with the blob source and loads. Detach removes
 * the source children when the first one is its blob.
 */
function managedHls() {
  const listeners = new Map<string, Array<(event: string, data: unknown) => void>>();
  let media: HTMLVideoElement | null = null;
  let blobs = 0;
  const emit = (event: string, data: unknown) => { for (const fn of listeners.get(event) ?? []) fn(event, data); };
  const detach = () => {
    if (!media) return;
    const first = media.querySelector("source");
    if (first?.getAttribute("src")?.startsWith("blob:")) for (const source of Array.from(media.querySelectorAll("source"))) source.remove();
    media.load();
    media = null;
  };
  const attach = (target: HTMLVideoElement) => {
    media = target;
    target.removeAttribute("src");
    target.disableRemotePlayback = target.disableRemotePlayback || true;
    for (const source of Array.from(target.querySelectorAll("source"))) source.remove();
    const blob = document.createElement("source");
    blob.type = "video/mp4";
    blob.setAttribute("src", `blob:tantalar.test/${++blobs}`);
    target.appendChild(blob);
    target.load();
    emit("hlsMediaAttaching", { media: target });
  };
  const player = {
    levels: [], currentLevel: -1, bandwidthEstimate: NaN,
    on: vi.fn((event: string, fn: (event: string, data: unknown) => void) => { listeners.set(event, [...listeners.get(event) ?? [], fn]); }),
    loadSource: vi.fn(),
    attachMedia: vi.fn(attach),
    startLoad: vi.fn(),
    recoverMediaError: vi.fn(() => { const target = media; detach(); if (target) attach(target); }),
    destroy: vi.fn(detach),
  };
  const Hls = Object.assign(vi.fn(() => player), {
    isSupported: () => true,
    Events: { MANIFEST_PARSED: "parsed", ERROR: "error", FRAG_BUFFERED: "buffered", MEDIA_ATTACHING: "hlsMediaAttaching" },
    ErrorTypes: { NETWORK_ERROR: "network", MEDIA_ERROR: "media", OTHER_ERROR: "other" },
  });
  return { player, emit, load: vi.fn(async () => ({ default: Hls as never })) };
}
const sources = (video: HTMLVideoElement) => Array.from(video.querySelectorAll("source")).map(source => ({ type: source.type, src: source.getAttribute("src") }));

describe("AirPlay sources", () => {
  it("adds the receiver HLS after the managed blob and enables remote playback only then", async () => {
    const { attachPlayback } = await realEngine();
    iPhone();
    const hls = managedHls();
    const video = document.createElement("video");
    const engine = attachPlayback(video, { mode: "hls", manifestUrl: "/api/v1/hls/s/manifest.m3u8", airplayUrl: AIRPLAY_HLS }, hooks(), hls.load);
    expect(engine.airplay).toBe(true);
    await waitFor(() => expect(hls.player.attachMedia).toHaveBeenCalledWith(video));
    expect(hls.player.loadSource).toHaveBeenCalledWith("/api/v1/hls/s/manifest.m3u8");
    expect(sources(video)).toEqual([
      { type: "video/mp4", src: "blob:tantalar.test/1" },
      { type: "application/x-mpegURL", src: AIRPLAY_HLS },
    ]);
    expect(video.getAttribute("src")).toBeNull();
    expect(video.disableRemotePlayback).toBe(false);
  });

  it("keeps the receiver source through media recovery and removes it at teardown", async () => {
    const { attachPlayback } = await realEngine();
    iPhone();
    const hls = managedHls();
    const video = document.createElement("video");
    const engine = attachPlayback(video, { mode: "hls", manifestUrl: "/m", airplayUrl: AIRPLAY_HLS }, hooks(), hls.load);
    await waitFor(() => expect(hls.player.attachMedia).toHaveBeenCalled());
    const error = hls.player.on.mock.calls.find(([event]) => event === "error")![1];
    error("error", { fatal: true, type: "media", details: "bufferAppendError" });
    expect(hls.player.recoverMediaError).toHaveBeenCalledTimes(1);
    expect(sources(video)).toEqual([
      { type: "video/mp4", src: "blob:tantalar.test/2" },
      { type: "application/x-mpegURL", src: AIRPLAY_HLS },
    ]);
    expect(video.disableRemotePlayback).toBe(false);
    engine.destroy();
    expect(sources(video)).toEqual([]);
    expect(video.disableRemotePlayback).toBe(false);
  });

  it("removes its receiver source at teardown when hls.js skips its own cleanup", async () => {
    const { attachPlayback } = await realEngine();
    iPhone();
    const hls = managedHls();
    hls.player.destroy.mockImplementation(() => undefined);
    const video = document.createElement("video");
    const engine = attachPlayback(video, { mode: "hls", manifestUrl: "/m", airplayUrl: AIRPLAY_HLS }, hooks(), hls.load);
    await waitFor(() => expect(sources(video)).toHaveLength(2));
    engine.destroy();
    expect(sources(video).map(source => source.src)).toEqual(["blob:tantalar.test/1"]);
    expect(video.disableRemotePlayback).toBe(false);
  });

  it("respects a remote playback block that the page set before playback", async () => {
    const { attachPlayback } = await realEngine();
    iPhone();
    const hls = managedHls();
    const video = document.createElement("video");
    video.disableRemotePlayback = true;
    const engine = attachPlayback(video, { mode: "hls", manifestUrl: "/m", airplayUrl: AIRPLAY_HLS }, hooks(), hls.load);
    expect(engine.airplay).toBe(false);
    await waitFor(() => expect(hls.player.attachMedia).toHaveBeenCalled());
    expect(sources(video)).toHaveLength(1);
    expect(video.disableRemotePlayback).toBe(true);
    engine.destroy();
    expect(video.disableRemotePlayback).toBe(true);
    const direct = attachPlayback(video, { mode: "direct", streamUrl: "/api/v1/stream/f?sessionId=s", airplayUrl: AIRPLAY_DIRECT }, hooks());
    expect(direct.airplay).toBe(false);
    expect(video.getAttribute("src")).toBe("/api/v1/stream/f?sessionId=s");
  });

  it("keeps the managed path unchanged without a receiver URL", async () => {
    const { attachPlayback } = await realEngine();
    iPhone();
    const hls = managedHls();
    const video = document.createElement("video");
    const engine = attachPlayback(video, { mode: "hls", manifestUrl: "/m" }, hooks(), hls.load);
    expect(engine.airplay).toBe(false);
    await waitFor(() => expect(hls.player.attachMedia).toHaveBeenCalled());
    expect(sources(video)).toHaveLength(1);
    expect(video.disableRemotePlayback).toBe(true);
    engine.destroy();
    expect(video.disableRemotePlayback).toBe(false);
  });

  it("plays native HLS and direct files from the receiver URL", async () => {
    const { attachPlayback } = await realEngine();
    iPhone(false);
    const load = vi.fn();
    const video = document.createElement("video");
    const native = attachPlayback(video, { mode: "hls", manifestUrl: "/api/v1/hls/s/manifest.m3u8", airplayUrl: AIRPLAY_HLS }, hooks(), load);
    // The receiver route always holds its first playlist for the native prebuffer.
    expect(video.getAttribute("src")).toBe(AIRPLAY_HLS);
    expect(native.airplay).toBe(true);
    expect(load).not.toHaveBeenCalled();
    native.destroy();
    expect(video.getAttribute("src")).toBeNull();
    const direct = attachPlayback(video, { mode: "direct", streamUrl: "/api/v1/stream/f?sessionId=s", airplayUrl: AIRPLAY_DIRECT }, hooks());
    expect(video.getAttribute("src")).toBe(AIRPLAY_DIRECT);
    expect(direct.airplay).toBe(true);
    expect(video.disableRemotePlayback).not.toBe(true);
    direct.destroy();
    expect(video.getAttribute("src")).toBeNull();
  });

  it("uses the receiver URL when the managed player falls back to native HLS", async () => {
    const { attachPlayback } = await realEngine();
    iPhone();
    const video = document.createElement("video");
    const engine = attachPlayback(video, { mode: "hls", manifestUrl: "/m", airplayUrl: AIRPLAY_HLS }, hooks(), () => Promise.reject(new Error("chunk")));
    await waitFor(() => expect(video.getAttribute("src")).toBe(AIRPLAY_HLS));
    expect(engine.airplay).toBe(true);
  });

  it("offers managed AirPlay when Safari exposes both media source APIs", async () => {
    const { attachPlayback } = await realEngine();
    iPhone();
    vi.stubGlobal("MediaSource", class {});
    const hls = managedHls();
    const video = document.createElement("video");
    const engine = attachPlayback(video, { mode: "hls", manifestUrl: "/m", airplayUrl: AIRPLAY_HLS }, hooks(), hls.load);
    await waitFor(() => expect(hls.player.attachMedia).toHaveBeenCalled());
    expect(engine.airplay).toBe(true);
    expect((await hls.load()).default).toHaveBeenCalledWith(expect.objectContaining({ preferManagedMediaSource: true }));
    expect(sources(video).at(-1)?.src).toBe(AIRPLAY_HLS);
    engine.destroy();
  });

  it("changes nothing for browsers with MediaSource", async () => {
    const { attachPlayback } = await realEngine();
    vi.stubGlobal("MediaSource", class {});
    const hls = managedHls();
    const video = document.createElement("video");
    const engine = attachPlayback(video, { mode: "hls", manifestUrl: "/m", airplayUrl: AIRPLAY_HLS }, hooks(), hls.load);
    expect(engine.airplay).toBe(false);
    await waitFor(() => expect(hls.player.attachMedia).toHaveBeenCalled());
    expect(sources(video).map(source => source.src)).toEqual(["blob:tantalar.test/1"]);
    const direct = attachPlayback(document.createElement("video"), { mode: "direct", streamUrl: "/s" }, hooks());
    expect(direct.airplay).toBe(false);
  });
});

describe("AirPlay opt-in on negotiation", () => {
  const sent = () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ decision: { mode: "direct", sessionId: "s", streamUrl: "/s", reason: "" } }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const headers = (fetchMock: ReturnType<typeof sent>) => (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;

  it("asks for a receiver URL only in a browser with the Safari AirPlay picker", async () => {
    const plain = sent();
    await api.negotiate("f");
    expect(headers(plain)["x-tantalar-airplay"]).toBeUndefined();
    vi.stubGlobal("WebKitPlaybackTargetAvailabilityEvent", class extends Event {});
    const noPicker = sent();
    await api.negotiate("f");
    expect(headers(noPicker)["x-tantalar-airplay"]).toBeUndefined();
    Object.assign(HTMLVideoElement.prototype, { webkitShowPlaybackTargetPicker: () => undefined });
    const safari = sent();
    await api.negotiate("f");
    expect(headers(safari)["x-tantalar-airplay"]).toBe("1");
  });
});

function Surface({ airplay }: { airplay: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  return <MantineProvider env="test"><PlayerSurface videoRef={ref} position={0} duration={600} onSeek={() => {}}
    settings={[]} info={[]} reason="" status="" error={null} disabled={false} airplay={airplay}>
    <video ref={ref} aria-label="Fixture video" />
  </PlayerSurface></MantineProvider>;
}
const availability = (video: HTMLVideoElement, value: "available" | "not-available") =>
  act(() => { video.dispatchEvent(Object.assign(new Event("webkitplaybacktargetavailabilitychanged"), { availability: value })); });
const wireless = (video: HTMLVideoElement, value: boolean) => act(() => {
  Object.defineProperty(video, "webkitCurrentPlaybackTargetIsWireless", { configurable: true, value });
  video.dispatchEvent(new Event("webkitcurrentplaybacktargetiswirelesschanged"));
});

describe("AirPlay picker button", () => {
  it("appears only for a receiver source in Safari while a device is available", () => {
    const picker = vi.fn();
    Object.assign(HTMLVideoElement.prototype, { webkitShowPlaybackTargetPicker: picker });
    const { rerender } = render(<Surface airplay={false} />);
    const video = screen.getByLabelText("Fixture video") as HTMLVideoElement;
    availability(video, "available");
    expect(screen.queryByRole("button", { name: /AirPlay/ })).toBeNull();
    rerender(<Surface airplay />);
    expect(screen.queryByRole("button", { name: /AirPlay/ })).toBeNull();
    availability(video, "available");
    const button = screen.getByRole("button", { name: "AirPlay" });
    expect(button.dataset.active).toBe("false");
    availability(video, "not-available");
    expect(screen.queryByRole("button", { name: /AirPlay/ })).toBeNull();
  });

  it("opens the picker synchronously inside the click", () => {
    let insideClick = false;
    const calledInside: boolean[] = [];
    const picker = vi.fn(() => { calledInside.push(insideClick); });
    Object.assign(HTMLVideoElement.prototype, { webkitShowPlaybackTargetPicker: picker });
    render(<Surface airplay />);
    const video = screen.getByLabelText("Fixture video") as HTMLVideoElement;
    availability(video, "available");
    const button = screen.getByRole("button", { name: "AirPlay" });
    button.addEventListener("click", () => { insideClick = true; }, { capture: true });
    // React handles the click at its root, before the document sees it.
    const after = () => { insideClick = false; };
    document.addEventListener("click", after);
    fireEvent.click(button);
    document.removeEventListener("click", after);
    expect(calledInside).toEqual([true]);
    expect(picker.mock.contexts[0]).toBe(video);
  });

  it("shows a clear active state while the video plays on another device", () => {
    Object.assign(HTMLVideoElement.prototype, { webkitShowPlaybackTargetPicker: vi.fn() });
    render(<Surface airplay />);
    const video = screen.getByLabelText("Fixture video") as HTMLVideoElement;
    availability(video, "available");
    wireless(video, true);
    const active = screen.getByRole("button", { name: "AirPlay: playing on another device" });
    expect(active.dataset.active).toBe("true");
    expect(screen.getAllByRole("status").some(node => node.textContent === "Playing on AirPlay.")).toBe(true);
    // The device stays reachable while it plays, even when discovery reports no other target.
    availability(video, "not-available");
    expect(screen.getByRole("button", { name: "AirPlay: playing on another device" })).toBeTruthy();
    wireless(video, false);
    expect(screen.queryByRole("button", { name: /AirPlay/ })).toBeNull();
  });
});

describe("AirPlay in the player page", () => {
  let client: QueryClient;
  const negotiation = (airplayUrl?: string): PlaybackNegotiation => ({
    fileId: "file", versionId: "hd", mediaInfo: { videoCodec: "h264", audioCodec: "aac", height: 720 },
    decision: { mode: "direct", sessionId: "s", streamUrl: "/stream/s", reason: "Direct", ...(airplayUrl ? { airplayUrl } : {}) },
  });
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(api, "lookupLibrary").mockResolvedValue({ items: [], collections: [], continueWatching: [] });
    vi.spyOn(api, "subtitles").mockResolvedValue({ tracks: [] });
    vi.spyOn(api, "resumePoint").mockResolvedValue({ resumePoint: null });
    vi.spyOn(api, "setResume").mockResolvedValue({ accepted: true } as never);
    vi.spyOn(api, "closePlaybackSession").mockResolvedValue({ closed: true });
    vi.spyOn(api, "touchPlaybackSession").mockResolvedValue({ touched: "s" });
    Object.assign(HTMLVideoElement.prototype, { webkitShowPlaybackTargetPicker: vi.fn() });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  });
  afterEach(() => client.clear());
  const open = async () => {
    render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="file" /></QueryClientProvider></MantineProvider>);
    await waitFor(() => expect(screen.getByTestId("player-video").getAttribute("src")).toBe("/stream/s"));
    const video = screen.getByTestId("player-video") as HTMLVideoElement;
    availability(video, "available");
    return video;
  };

  it("offers AirPlay when the engine installed a receiver source", async () => {
    vi.spyOn(api, "negotiate").mockResolvedValue(negotiation(AIRPLAY_DIRECT));
    const video = await open();
    await waitFor(() => {
      // WebKit reports the availability again when the player adds its listener.
      availability(video, "available");
      expect(screen.getByRole("button", { name: "AirPlay" })).toBeTruthy();
    });
  });

  const safari = () => {
    vi.stubGlobal("MediaSource", class { static isTypeSupported() { return true; } });
    vi.stubGlobal("WebKitPlaybackTargetAvailabilityEvent", class extends Event {});
    vi.spyOn(api, "startTranscodeSession").mockResolvedValue({ started: "s", ready: true });
  };
  const stream = (sessionId: string, browserOnly: boolean): PlaybackNegotiation => ({ ...negotiation(), decision: { mode: "hls", sessionId, manifestUrl: `/hls/${sessionId}`,
      airplayUrl: AIRPLAY_HLS, qualities: ["3840x2160"], reason: "", streamOffsetMs: 0, durationMs: 600_000, videoEncoder: "copy", ...(browserOnly ? { browserOnly } : {}) } });

  it("changes to a stream that each receiver plays when the video moves to a TV, and only then", async () => {
    safari();
    const negotiate = vi.spyOn(api, "negotiate").mockResolvedValue(stream("original", true));
    render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="file" /></QueryClientProvider></MantineProvider>);
    const video = await screen.findByTestId("player-video") as HTMLVideoElement;
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/original"));
    expect(negotiate.mock.lastCall![1]).toMatchObject({ hlsFmp4: true });
    Object.defineProperty(video, "duration", { configurable: true, value: 600 });
    fireEvent.loadedMetadata(video);
    fireEvent.playing(video);
    video.currentTime = 90;
    negotiate.mockResolvedValue(stream("receiver", false));
    wireless(video, true);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/receiver"));
    expect(negotiate.mock.lastCall![1]).not.toHaveProperty("hlsFmp4");
    expect(negotiate.mock.lastCall![1]).not.toHaveProperty("slidingHls");
    expect(negotiate.mock.lastCall![4]).toBe(90_000);
    // That stream stays, on the TV and back in the browser.
    wireless(video, false);
    wireless(video, true);
    expect(negotiate).toHaveBeenCalledTimes(2);
  });

  it("keeps the position when the video moves to a TV before the film starts", async () => {
    safari();
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 120_000, durationMs: 600_000 } } as never);
    const negotiate = vi.spyOn(api, "negotiate").mockResolvedValue(stream("original", true));
    render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="file" /></QueryClientProvider></MantineProvider>);
    const video = await screen.findByTestId("player-video") as HTMLVideoElement;
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/original"));
    negotiate.mockResolvedValue(stream("receiver", false));
    // The player did not go to the position yet.
    wireless(video, true);
    expect(negotiate).toHaveBeenCalledTimes(1);
    Object.defineProperty(video, "duration", { configurable: true, value: 600 });
    fireEvent.loadedMetadata(video);
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.playing(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/receiver"));
    expect(negotiate.mock.lastCall![4]).toBe(120_000);
    vi.mocked(video.play).mockClear();
    fireEvent.loadedMetadata(video);
    expect(video.play).toHaveBeenCalled();
  });

  it("keeps the position, playback and subtitle when the video moves to a TV during another change", async () => {
    safari();
    vi.spyOn(api, "subtitles").mockResolvedValue({ tracks: [{ trackId: "sub", lang: "en", format: "vtt", source: "embedded" }] } as never);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("WEBVTT\n\n")));
    const first = stream("first", true);
    const negotiate = vi.spyOn(api, "negotiate").mockResolvedValue({ ...first, decision: { ...first.decision, subtitleTrackId: "sub" } });
    render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="file" /></QueryClientProvider></MantineProvider>);
    const video = await screen.findByTestId("player-video") as HTMLVideoElement;
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/first"));
    Object.defineProperty(video, "duration", { configurable: true, value: 600 });
    let paused = false;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    vi.mocked(video.pause).mockImplementation(() => { paused = true; });
    vi.mocked(video.play).mockImplementation(async () => { paused = false; });
    fireEvent.loadedMetadata(video);
    fireEvent.playing(video);
    video.currentTime = 90;
    let answer!: (next: PlaybackNegotiation) => void;
    negotiate.mockReturnValueOnce(new Promise(done => { answer = done; }));
    fireEvent.click(screen.getByRole("button", { name: "Settings", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Quality:/ }));
    fireEvent.click((screen.getAllByRole("menuitemradio") as HTMLButtonElement[]).find(item => item.value === "720")!);
    await waitFor(() => expect(negotiate).toHaveBeenCalledTimes(2));
    wireless(video, true);
    negotiate.mockResolvedValue(stream("receiver", false));
    await act(async () => { answer(stream("second", true)); });
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/second"));
    expect(negotiate).toHaveBeenCalledTimes(2);
    // A new source starts at zero until the player restores the position.
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    fireEvent.playing(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/receiver"));
    const [, , , tracks, positionMs] = negotiate.mock.lastCall!;
    expect(positionMs).toBe(90_000);
    expect(tracks?.subtitle).toMatchObject({ lang: "en" });
    vi.mocked(video.play).mockClear();
    fireEvent.loadedMetadata(video);
    expect(video.play).toHaveBeenCalled();
  });

  it("asks one time for the stream of the TV when the server does not answer", async () => {
    safari();
    const negotiate = vi.spyOn(api, "negotiate").mockResolvedValue(stream("original", true));
    render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="file" /></QueryClientProvider></MantineProvider>);
    const video = await screen.findByTestId("player-video") as HTMLVideoElement;
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/original"));
    Object.defineProperty(video, "duration", { configurable: true, value: 600 });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.loadedMetadata(video);
    fireEvent.playing(video);
    negotiate.mockRejectedValue(new Error("offline"));
    vi.mocked(video.play).mockClear();
    wireless(video, true);
    // The film continues after the failure, and the browser then sends this event.
    await waitFor(() => expect(video.play).toHaveBeenCalled());
    await act(async () => { fireEvent.playing(video); });
    expect(negotiate).toHaveBeenCalledTimes(2);
    expect(video.getAttribute("src")).toBe("/hls/original");
  });

  it("offers no AirPlay without a receiver source", async () => {
    vi.spyOn(api, "negotiate").mockResolvedValue(negotiation());
    await open();
    expect(screen.queryByRole("button", { name: /AirPlay/ })).toBeNull();
  });
});
