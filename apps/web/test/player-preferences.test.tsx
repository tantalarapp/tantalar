import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlaybackNegotiation } from "@tantalar/contracts";
import { api, type PlayerCapabilities } from "../src/api";
import { attachPlayback, HLS_RECOVERY_LIMIT } from "../src/player/engine";
import { playbackCapabilities, probeBrowserCodecs } from "../src/player/versions";
import { PlayerPage } from "../src/pages/PlayerPage";

vi.mock("../src/player/engine", async importOriginal => ({
  ...await importOriginal<typeof import("../src/player/engine")>(),
  attachPlayback: vi.fn((video, decision, hooks) => {
    video.src = decision.streamUrl ?? decision.manifestUrl;
    hooks.onQualities([{ index: -1, label: "Direct" }]);
    return { destroy: () => video.removeAttribute("src"), setQuality: vi.fn() };
  }),
}));

const direct = (sessionId = "direct-session"): PlaybackNegotiation => ({
  fileId: "file", versionId: "hd", mediaInfo: { videoCodec: "h264", audioCodec: "aac", height: 720 },
  decision: { mode: "direct", sessionId, streamUrl: `/stream/${sessionId}`, reason: "Direct" },
  selectedAudioTrack: { streamIndex: 1, lang: "und", codec: "aac", default: true },
  audioTracks: [{ streamIndex: 1, lang: "und", codec: "aac", default: true }],
});
const converted = (sessionId = "hls-session", extra: Record<string, unknown> = {}): PlaybackNegotiation => ({
  ...direct(), decision: { mode: "hls", sessionId, manifestUrl: `/hls/${sessionId}`, qualities: ["720p"], reason: "Transcode",
    streamOffsetMs: 0, durationMs: 600_000, ...extra } as PlaybackNegotiation["decision"],
});
const caps = (call = -1) => vi.mocked(api.negotiate).mock.calls.at(call)?.[1] as PlayerCapabilities;

let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(api, "lookupLibrary").mockResolvedValue({ items: [], collections: [], continueWatching: [] });
  vi.spyOn(api, "negotiate").mockResolvedValue(direct());
  vi.spyOn(api, "subtitles").mockResolvedValue({ tracks: [] });
  vi.spyOn(api, "resumePoint").mockResolvedValue({ resumePoint: null });
  vi.spyOn(api, "setResume").mockResolvedValue({ accepted: true } as never);
  vi.spyOn(api, "closePlaybackSession").mockResolvedValue({ closed: true });
  vi.spyOn(api, "touchPlaybackSession").mockResolvedValue({ touched: "session" });
  vi.spyOn(api, "startTranscodeSession").mockResolvedValue({ started: "hls-session", ready: true });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
});
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open(source = "/stream/direct-session") {
  render(<MantineProvider env="test"><QueryClientProvider client={client}><PlayerPage fileId="file" /></QueryClientProvider></MantineProvider>);
  await waitFor(() => expect(screen.getByTestId("player-video").getAttribute("src")).toBe(source));
  const video = screen.getByTestId("player-video") as HTMLVideoElement;
  Object.defineProperty(video, "duration", { configurable: true, value: 600 });
  fireEvent.loadedMetadata(video);
  return video;
}
function settingRow(label: string) {
  if (!screen.queryByRole("menu", { name: "Playback settings" })) {
    const back = screen.queryByRole("menuitem", { name: "Back to settings" });
    if (back) fireEvent.click(back);
    else fireEvent.click(screen.getByRole("button", { name: "Settings", exact: true }));
  }
  return screen.getByRole("menuitem", { name: new RegExp(`^${label}:`) });
}
function choose(label: string, value: string) {
  fireEvent.click(settingRow(label));
  fireEvent.click((screen.getAllByRole("menuitemradio") as HTMLButtonElement[]).find(item => item.value === value)!);
}

describe("autoplay", () => {
  it("starts the first source once it can play", async () => {
    const video = await open();
    expect(video.play).not.toHaveBeenCalled();
    fireEvent.canPlay(video);
    expect(video.play).toHaveBeenCalledTimes(1);
    fireEvent.canPlay(video);
    expect(video.play).toHaveBeenCalledTimes(1);
  });
  it("asks for a manual play when the browser blocks autoplay", async () => {
    const video = await open();
    vi.mocked(video.play).mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    fireEvent.canPlay(video);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("The browser blocked autoplay. Press play to start."));
    expect(screen.getByRole("button", { name: "Play", exact: true })).toBeTruthy();
  });
  it("keeps a paused viewer paused across a mode switch", async () => {
    const video = await open();
    fireEvent.pause(video);
    vi.mocked(api.negotiate).mockResolvedValue(converted());
    choose("Mode", "transcode");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/hls-session"));
    fireEvent.loadedMetadata(video); fireEvent.canPlay(video);
    expect(video.play).not.toHaveBeenCalled();
    expect(caps().playback).toEqual({ mode: "transcode" });
  });
});

describe("playback choices", () => {
  it("reports the delivered mode, not only the requested one", async () => {
    const video = await open();
    vi.mocked(api.negotiate).mockResolvedValue(converted("hls-session", { videoEncoder: "libx264" }));
    choose("Mode", "direct");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/hls-session"));
    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Direct play is unavailable. The server uses HLS."));
    expect(settingRow("Mode").getAttribute("aria-label")).toBe("Mode: Converted · Direct play unavailable");
    expect(settingRow("Encoder").getAttribute("aria-label")).toBe("Encoder: Auto · libx264");
  });
  it("labels a copied video stream as remuxed and prefers the encoder from the start response", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted("hls-session", { videoEncoder: "h264_nvenc", maxHeight: 2160 }));
    vi.mocked(api.startTranscodeSession).mockResolvedValue({ ready: true, videoEncoder: "copy" });
    await open("/hls/hls-session");
    await waitFor(() => expect(settingRow("Encoder").getAttribute("aria-label")).toBe("Encoder: Auto · Copy"));
    expect(settingRow("Mode").getAttribute("aria-label")).toBe("Mode: Auto · Remuxed");
    // A 2160p cap on a 720p source never claims more than the source.
    expect(settingRow("Quality").getAttribute("aria-label")).toBe("Quality: Auto · 720p");
  });
  it("sends quality and encoder inside the capabilities and restores them after a failed restart", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted());
    await open("/hls/hls-session");
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted("low"));
    choose("Quality", "480");
    await waitFor(() => expect(caps().playback).toEqual({ height: 480 }));
    await waitFor(() => expect(screen.getByTestId("player-video").getAttribute("src")).toBe("/hls/low"));
    fireEvent.loadedMetadata(screen.getByTestId("player-video"));
    vi.mocked(api.negotiate).mockRejectedValueOnce(new Error("No GPU"));
    choose("Encoder", "gpu");
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Could not change encoder. Try again."));
    expect(caps().playback).toEqual({ height: 480, encoder: "gpu" });
    expect(settingRow("Encoder").getAttribute("aria-label")).toBe("Encoder: Auto");
  });
  it("reports the decoded size after a direct switch and later video resize", async () => {
    const video = await open();
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted("low"));
    choose("Quality", "480");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/low"));
    fireEvent.loadedMetadata(video);
    vi.mocked(api.negotiate).mockResolvedValueOnce(direct("original"));
    choose("Mode", "direct");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/stream/original"));
    fireEvent.loadedMetadata(video);
    expect(settingRow("Quality").getAttribute("aria-label")).toBe("Quality: 720p");
    Object.defineProperty(video, "videoHeight", { configurable: true, value: 704 });
    fireEvent.resize(video);
    expect(settingRow("Quality").getAttribute("aria-label")).toBe("Quality: 704p");
  });

  it("labels an undetermined audio language as Unknown and changes speed locally", async () => {
    const video = await open();
    expect(settingRow("Audio").getAttribute("aria-label")).toBe("Audio: Unknown · AAC");
    choose("Speed", "1.5");
    expect(video.playbackRate).toBe(1.5);
    expect(api.negotiate).toHaveBeenCalledTimes(1);
  });
});

describe("direct play failure", () => {
  it("converts once when the browser cannot decode the original file", async () => {
    const video = await open();
    vi.mocked(api.negotiate).mockResolvedValue(converted());
    Object.defineProperty(video, "error", { configurable: true, value: { code: 4, message: "unsupported" } });
    fireEvent.error(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/hls-session"));
    expect(caps().playback).toEqual({ mode: "transcode" });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.loadedMetadata(video);
    expect(video.play).toHaveBeenCalledTimes(1);
    vi.mocked(api.negotiate).mockResolvedValue(direct("again"));
    choose("Mode", "auto");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/stream/again"));
    expect(caps().playback).toBeUndefined();
  });

  it("limits a decode fallback to the failed version and reports blocked autoplay on HLS", async () => {
    const video = await open();
    vi.mocked(api.negotiate).mockResolvedValueOnce({ ...converted(), versions: [
      { id: "hd", fileId: "file", profileName: "HD", quality: "720p", directPlay: false },
      { id: "other", fileId: "other", profileName: "Other", quality: "480p", directPlay: true },
    ] });
    Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });
    fireEvent.error(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/hls-session"));
    vi.mocked(video.play).mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("browser blocked autoplay"));
    vi.mocked(api.negotiate).mockResolvedValueOnce({ ...direct("other"), fileId: "other", versionId: "other" });
    choose("Version", "other");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/stream/other"));
    expect(caps().playback).toBeUndefined();
  });
  it("does not convert when the viewer chose direct play", async () => {
    const video = await open();
    vi.mocked(api.negotiate).mockResolvedValue(direct("forced"));
    choose("Mode", "direct");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/stream/forced"));
    fireEvent.loadedMetadata(video);
    Object.defineProperty(video, "error", { configurable: true, value: { code: 4, message: "unsupported" } });
    fireEvent.error(video);
    expect(api.negotiate).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert").textContent).toContain("This browser could not play the video");
  });
});

describe("converted stream decode failure", () => {
  // iPhone Safari plays HLS natively: a failure arrives only as a media element error.
  const decodeError = (video: HTMLVideoElement, code = 3) => {
    Object.defineProperty(video, "error", { configurable: true, value: { code, message: "Media failed to decode" } });
    fireEvent.error(video);
  };
  const infoValue = (label: string) => {
    if (!screen.queryByRole("dialog")) fireEvent.click(screen.getByRole("button", { name: "Info" }));
    return [...screen.getByRole("dialog").querySelectorAll("dt")].find(term => term.textContent === label)?.nextElementSibling?.textContent;
  };

  it("asks for the stream that each player takes after copied sound or picture fails", async () => {
    vi.stubGlobal("MediaSource", class { static isTypeSupported() { return true; } });
    // The picture is converted in software already. Only the copied sound can be the cause.
    vi.mocked(api.negotiate).mockResolvedValue(converted("surround", { videoEncoder: "libx264", browserOnly: true }));
    const video = await open("/hls/surround");
    expect(caps()).toMatchObject({ hlsFmp4: true, hlsAudioCodecs: ["ac3", "eac3"] });
    vi.mocked(api.negotiate).mockResolvedValue(converted("software", { videoEncoder: "libx264" }));
    decodeError(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/software"));
    expect(caps()).not.toHaveProperty("hlsFmp4");
    expect(caps()).not.toHaveProperty("hlsAudioCodecs");
    decodeError(video);
    expect(api.negotiate).toHaveBeenCalledTimes(2);
  });

  it("names the codec of the version when the server did not probe the file", async () => {
    vi.mocked(api.negotiate).mockResolvedValue({ ...direct("plain"), versionId: "hd", mediaInfo: { videoCodec: "unknown", audioCodec: "aac", height: 1080 },
      versions: [{ id: "hd", fileId: "file", profileName: "Default", quality: "1080p", directPlay: true, videoCodec: "hevc" }] });
    await open("/stream/plain");
    expect(infoValue("Source")).toBe("HEVC · AAC");
  });

  it("names the Blu-ray Remux label of the version that plays", async () => {
    const versions = [
      { id: "uhd", fileId: "file", profileName: "4K", quality: "2160p", directPlay: true, videoCodec: "hevc", bluRayRemux: true },
      { id: "hd", fileId: "other", profileName: "Default", quality: "1080p", directPlay: true, videoCodec: "h264" },
    ] as PlaybackNegotiation["versions"];
    vi.mocked(api.negotiate).mockResolvedValue({ ...direct("plain"), versionId: "uhd", mediaInfo: { videoCodec: "hevc", audioCodec: "aac", height: 2160 }, versions });
    await open("/stream/plain");
    expect(infoValue("Source")).toBe("Blu-ray Remux · HEVC · AAC");
    expect(settingRow("Version").getAttribute("aria-label")).toBe("Version: 4K · 2160p · HEVC · Blu-ray Remux");
  });

  it("names the label of the open file when the title has one file, but not for another version", async () => {
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: [{ fileId: "file", itemKey: "film", kind: "movie", title: "Film", year: 2025, bluRayRemux: true }], collections: [], continueWatching: [] } as never);
    vi.mocked(api.negotiate).mockResolvedValue({ ...direct("plain"), mediaInfo: { videoCodec: "hevc", audioCodec: "aac", height: 2160 } });
    await open("/stream/plain");
    await waitFor(() => expect(infoValue("Source")).toBe("Blu-ray Remux · HEVC · AAC"));
    cleanup(); client.clear();
    vi.mocked(api.negotiate).mockResolvedValue({ ...direct("plain"), versionId: "hd", mediaInfo: { videoCodec: "h264", audioCodec: "aac", height: 1080 },
      versions: [{ id: "hd", fileId: "other", profileName: "Default", quality: "1080p", directPlay: true }] });
    await open("/stream/plain");
    await screen.findByRole("heading", { name: "Film" });
    expect(infoValue("Source")).toBe("H.264 · AAC");
  });

  it("converts a GPU stream once in software and keeps the position and audio track", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { positionMs: 120_000 } } as never);
    vi.mocked(api.negotiate).mockResolvedValue(converted("gpu", { videoEncoder: "h264_nvenc", streamOffsetMs: 120_000 }));
    const video = await open("/hls/gpu");
    vi.mocked(api.negotiate).mockResolvedValue(converted("software", { videoEncoder: "libx264", streamOffsetMs: 120_000 }));
    decodeError(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/software"));
    expect(caps().playback).toEqual({ mode: "transcode", encoder: "software" });
    const [, , , tracks, positionMs] = vi.mocked(api.negotiate).mock.lastCall!;
    expect(tracks?.audio).toEqual({ lang: "und", codec: "aac", streamIndex: 1 });
    expect(positionMs).toBe(120_000);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.loadedMetadata(video);
    expect(video.play).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Playback converts it in software instead."));
    // The software stream gets no further attempt.
    decodeError(video);
    expect(api.negotiate).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert").textContent).toContain("This browser could not play the video");
  });

  it("converts a remuxed stream in software at the chosen quality", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted("copy", { videoEncoder: "copy" }));
    const video = await open("/hls/copy");
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted("low", { videoEncoder: "copy" }));
    choose("Quality", "480");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/low"));
    fireEvent.loadedMetadata(video);
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted("software", { videoEncoder: "libx264" }));
    decodeError(video, 4);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/software"));
    expect(caps().playback).toEqual({ height: 480, mode: "transcode", encoder: "software" });
  });

  it("reports blocked autoplay after the software conversion", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted("gpu", { videoEncoder: "h264_nvenc" }));
    const video = await open("/hls/gpu");
    vi.mocked(api.negotiate).mockResolvedValue(converted("software", { videoEncoder: "libx264" }));
    decodeError(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/software"));
    vi.mocked(video.play).mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("The browser blocked autoplay. Press play to start."));
  });

  it("converts in software after a media error from hls.js, but not after a network error", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted("gpu", { videoEncoder: "h264_nvenc" }));
    await open("/hls/gpu");
    vi.mocked(api.negotiate).mockResolvedValue(converted("software", { videoEncoder: "libx264" }));
    act(() => vi.mocked(attachPlayback).mock.lastCall![2].onError("playback error: bufferAppendError", true));
    await waitFor(() => expect(screen.getByTestId("player-video").getAttribute("src")).toBe("/hls/software"));
    act(() => vi.mocked(attachPlayback).mock.lastCall![2].onError("playback error: fragLoadError", false));
    expect(screen.getByRole("alert").textContent).toContain("The video stopped loading");
    expect(api.negotiate).toHaveBeenCalledTimes(2);
  });

  it("follows a failed direct play with one software conversion", async () => {
    const video = await open();
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted("gpu", { videoEncoder: "h264_nvenc" }));
    decodeError(video, 4);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/gpu"));
    expect(caps().playback).toEqual({ mode: "transcode" });
    fireEvent.loadedMetadata(video);
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted("software", { videoEncoder: "libx264" }));
    decodeError(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/software"));
    expect(caps().playback).toEqual({ mode: "transcode", encoder: "software" });
    expect(infoValue("Playback")).toBe("Converted · libx264");
  });

  it("reports a failure during another change and keeps the next stream on the GPU", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted("gpu", { videoEncoder: "h264_nvenc" }));
    const video = await open("/hls/gpu");
    let finish: (value: PlaybackNegotiation) => void = () => {};
    vi.mocked(api.negotiate).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    choose("Quality", "480");
    await waitFor(() => expect(api.negotiate).toHaveBeenCalledTimes(2));
    decodeError(video);
    // The change already replaces the failed source. Its own result decides what the viewer sees.
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => finish(converted("low", { videoEncoder: "h264_nvenc" })));
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/low"));
    vi.mocked(api.negotiate).mockResolvedValueOnce(converted("software", { videoEncoder: "libx264" }));
    decodeError(video);
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/software"));
    expect(caps().playback).toEqual({ height: 480, mode: "transcode", encoder: "software" });
  });

  it("keeps the GPU description when the software negotiation fails", async () => {
    vi.mocked(api.negotiate).mockResolvedValue(converted("gpu", { videoEncoder: "h264_nvenc", reason: "The browser does not support the mkv container." }));
    const video = await open("/hls/gpu");
    vi.mocked(api.negotiate).mockRejectedValueOnce(new Error("No worker"));
    decodeError(video);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("This browser could not play the video"));
    expect(screen.getByRole("status").textContent).toBe("");
    expect(infoValue("Playback")).toBe("Converted · h264_nvenc");
    expect(screen.getByRole("dialog").textContent).toContain("The browser does not support the mkv container.");
  });

  it("does not override a manual direct play choice", async () => {
    const video = await open();
    vi.mocked(api.negotiate).mockResolvedValue(converted("forced", { videoEncoder: "h264_nvenc" }));
    choose("Mode", "direct");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/forced"));
    fireEvent.loadedMetadata(video);
    decodeError(video);
    expect(api.negotiate).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert").textContent).toContain("This browser could not play the video");
  });

  it("shows the delivered size, not the source height, before the first frame", async () => {
    vi.mocked(api.negotiate).mockResolvedValue({ ...converted("gpu", { videoEncoder: "h264_nvenc", maxHeight: 1080, qualities: ["1920x1080"] }),
      mediaInfo: { videoCodec: "hevc", audioCodec: "dts", height: 2160 } });
    const video = await open("/hls/gpu");
    expect(infoValue("Resolution")).toBe("1920 × 1080");
    // The source keeps its own codec while the server encodes to another one.
    expect(infoValue("Source")).toBe("HEVC · AAC");
    expect(infoValue("Playback")).toBe("Converted · h264_nvenc");
    Object.defineProperty(video, "videoWidth", { configurable: true, value: 1916 });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: 1076 });
    fireEvent.resize(video);
    expect(infoValue("Resolution")).toBe("1916 × 1076");
    expect(screen.queryByText("Dynamic range")).toBeNull();
  });

  it.each([
    { name: "a copied picture on an HDR screen", encoder: "copy", screenHdr: true, value: "HDR10", tag: true },
    { name: "a copied picture on an SDR screen", encoder: "copy", screenHdr: false, value: "SDR, from HDR10", tag: false },
    { name: "a converted picture on an HDR screen", encoder: "h264_nvenc", screenHdr: true, value: "SDR, from HDR10", tag: false },
  ])("says if the viewer sees HDR: $name", async ({ encoder, screenHdr, value, tag }) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: screenHdr && query.includes("dynamic-range"), addEventListener() {}, removeEventListener() {} }));
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: [{ fileId: "file", itemKey: "film", kind: "movie", title: "Film", year: 2025 }], collections: [], continueWatching: [] } as never);
    vi.mocked(api.negotiate).mockResolvedValue({ ...converted("hdr", { videoEncoder: encoder }),
      mediaInfo: { videoCodec: "hevc", audioCodec: "aac", height: 2160, hdr: true, hdrKind: "hdr10" } });
    await open("/hls/hdr");
    await screen.findByText("Film");
    expect(infoValue("Dynamic range")).toBe(value);
    expect(screen.queryByText("HDR") !== null).toBe(tag);
  });
});

describe("subtitle menu", () => {
  const tracks = [
    { trackId: "disk.1", lang: "eng", format: "vtt" as const, source: "embedded" as const, label: "eng", forced: true },
    { trackId: "disk.2", lang: "eng", format: "vtt" as const, source: "external" as const, label: "English", hearingImpaired: true },
    { trackId: "pgs", lang: "eng", format: "pgs" as const, source: "embedded" as const },
  ];
  it("names each track and keeps a disk track by id across a same-file restart", async () => {
    vi.mocked(api.subtitles).mockResolvedValue({ tracks });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, text: async () => "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello" }));
    const video = await open();
    const cc = screen.getByRole("button", { name: "Subtitles", exact: true });
    await waitFor(() => expect(cc.disabled).toBe(false));
    fireEvent.click(cc);
    const options = screen.getAllByRole("menuitemradio");
    expect(options.map(option => option.textContent)).toEqual([
      "Off", "English · ForcedEmbedded · VTT", "English · SDHExternal · VTT", "EnglishPGS · Not supported",
    ]);
    fireEvent.click(options[2]!);
    await waitFor(() => expect(video.querySelector("track")?.label).toBe("English · SDH"));
    vi.mocked(api.negotiate).mockResolvedValue(converted("restart"));
    choose("Mode", "transcode");
    await waitFor(() => expect(video.getAttribute("src")).toBe("/hls/restart"));
    await waitFor(() => expect(cc.getAttribute("data-active")).toBe("true"));
    expect(vi.mocked(fetch).mock.lastCall?.[0]).toBe("/api/v1/library/subtitles/disk.2");
  });
  it("loads a subtitle file from the device", async () => {
    const video = await open();
    fireEvent.click(screen.getByRole("button", { name: "Subtitles", exact: true }));
    const file = new File(["1\n00:00:01,000 --> 00:00:02,000\nLocal line\n"], "Night Shift.srt");
    await act(async () => { fireEvent.change(screen.getByLabelText("Subtitle file"), { target: { files: [file] } }); });
    await waitFor(() => expect(video.querySelector("track")?.label).toBe("Night Shift"));
    expect(decodeURIComponent(video.querySelector("track")!.src)).toContain("00:00:01.000 --> 00:00:02.000");
  });
  it.each([
    ["Windows-1252", Uint8Array.from("1\n00:00:01,000 --> 00:00:02,000\nI\x92m \x93fine\x94 caf\xe9\n", c => c.charCodeAt(0))],
    ["UTF-8", new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\nI’m “fine” café\n")],
    ["UTF-16", Uint8Array.from([0xff, 0xfe, ...[..."1\n00:00:01,000 --> 00:00:02,000\nI’m “fine” café\n"].flatMap(c => [c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8])])],
  ])("keeps the punctuation of a %s file from the device", async (_name, bytes) => {
    const video = await open();
    fireEvent.click(screen.getByRole("button", { name: "Subtitles", exact: true }));
    await act(async () => { fireEvent.change(screen.getByLabelText("Subtitle file"), { target: { files: [new File([bytes], "Quotes.srt")] } }); });
    await waitFor(() => expect(video.querySelector("track")?.label).toBe("Quotes"));
    expect(decodeURIComponent(video.querySelector("track")!.src)).toContain("I’m “fine” café");
  });
});

describe("browser capabilities", () => {
  it("adds WebM, VP9, AV1, Opus and Vorbis only when the browser decodes them", async () => {
    const supported = ['video/mp4; codecs="avc1.640028"', 'video/webm; codecs="vp9"', 'video/webm; codecs="av01.0.08M.08"', 'audio/webm; codecs="opus"', 'audio/webm; codecs="vorbis"'];
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation(type => supported.includes(type) ? "probably" : "");
    expect(probeBrowserCodecs()).toEqual({ containers: ["mp4", "m4v", "webm"], video: ["h264", "av1", "vp9"], audio: ["aac", "mp3", "opus", "vorbis"] });
    vi.mocked(HTMLMediaElement.prototype.canPlayType).mockReturnValue("");
    const result = await playbackCapabilities({ mode: "auto", encoder: "auto" });
    expect(result).toMatchObject({ canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac", "mp3"] });
    expect(result).not.toHaveProperty("playback");
  });
  it("asks for an exact start only where the browser plays the stream itself", async () => {
    // A native player reports no end for a growing stream, so the page cannot seek in it at the start.
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation(type => type === "application/vnd.apple.mpegurl" ? "maybe" : "");
    vi.stubGlobal("MediaSource", undefined);
    expect(await playbackCapabilities()).not.toHaveProperty("seeksToStart");
    vi.stubGlobal("ManagedMediaSource", { isTypeSupported: () => true });
    expect(await playbackCapabilities()).toMatchObject({ seeksToStart: true });
    vi.stubGlobal("ManagedMediaSource", undefined);
    vi.stubGlobal("MediaSource", class {});
    expect(await playbackCapabilities()).toMatchObject({ seeksToStart: true });
  });
  it("takes fMP4 and a stream without its first parts through hls.js, and not where the browser plays the stream itself", async () => {
    vi.stubGlobal("MediaSource", undefined);
    expect(await playbackCapabilities()).not.toHaveProperty("slidingHls");
    expect(await playbackCapabilities()).not.toHaveProperty("hlsFmp4");
    vi.stubGlobal("MediaSource", class {});
    expect(await playbackCapabilities()).toMatchObject({ slidingHls: true, hlsFmp4: true });
    // iPhone Safari with a usable ManagedMediaSource, and an older one that plays the stream itself.
    vi.stubGlobal("MediaSource", undefined);
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation(type => type === "application/vnd.apple.mpegurl" ? "maybe" : "");
    vi.stubGlobal("ManagedMediaSource", { isTypeSupported: () => true });
    expect(await playbackCapabilities()).toMatchObject({ slidingHls: true, hlsFmp4: true });
    vi.stubGlobal("ManagedMediaSource", { isTypeSupported: () => false });
    expect(await playbackCapabilities()).not.toHaveProperty("slidingHls");
    expect(await playbackCapabilities()).not.toHaveProperty("hlsFmp4");
  });
  it("names the AV1 formats and the surround sound that an fMP4 stream can carry", async () => {
    const types = ['video/mp4; codecs="av01.0.12M.08"', 'video/mp4; codecs="avc1.640028,ec-3"'];
    vi.stubGlobal("MediaSource", class { static isTypeSupported(type: string) { return types.includes(type); } });
    vi.stubGlobal("navigator", { ...navigator, mediaCapabilities: { decodingInfo: async () => ({ supported: true, smooth: true }) } });
    const result = await playbackCapabilities();
    expect(result).toMatchObject({ hlsAv1Formats: ["yuv420p"], hlsAudioCodecs: ["eac3"] });
    expect(result).not.toHaveProperty("hlsHevcFormats");
    types.push('video/mp4; codecs="av01.0.12M.10"', 'video/mp4; codecs="avc1.640028,ac-3"');
    expect(await playbackCapabilities()).toMatchObject({ hlsAv1Formats: ["yuv420p", "yuv420p10le"], hlsAudioCodecs: ["ac3", "eac3"] });
    // For a TV or after a failure: the stream that each player takes.
    const plain = await playbackCapabilities(undefined, true);
    for (const name of ["hlsFmp4", "hlsAv1Formats", "hlsAudioCodecs", "hlsHevcFormats"]) expect(plain).not.toHaveProperty(name);
    types.length = 0;
    for (const name of ["hlsAv1Formats", "hlsAudioCodecs"]) expect(await playbackCapabilities()).not.toHaveProperty(name);
  });
  describe("HDR", () => {
    /** A browser that shows these kinds of HDR for these codecs. Chrome refuses an AV1 name whose colours are not those of the question. */
    const browser = (screen: string, answer: (codec: string, transfer: string) => boolean) => {
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.split(",").some(part => part.trim() === screen) }));
      vi.stubGlobal("MediaSource", class { static isTypeSupported() { return true; } });
      vi.stubGlobal("navigator", { ...navigator, mediaCapabilities: { decodingInfo: async ({ video }: MediaDecodingConfiguration) => {
        const { contentType, transferFunction, hdrMetadataType, colorGamut } = video as VideoConfiguration & Record<"transferFunction" | "hdrMetadataType" | "colorGamut", string>;
        if (!transferFunction) return { supported: true, smooth: true };
        const known = colorGamut === "rec2020" && (transferFunction === "pq" ? hdrMetadataType === "smpteSt2086" : hdrMetadataType === undefined);
        const named = !contentType.includes("av01") || contentType.includes(transferFunction === "pq" ? ".09.16.09." : ".09.18.09.");
        const supported = known && named && answer(contentType.includes("av01") ? "av1" : "hevc", transferFunction);
        return { supported, smooth: supported };
      } } });
    };
    const hdr = (result: Awaited<ReturnType<typeof playbackCapabilities>>) =>
      Object.fromEntries((["hlsHevcFormats", "hlsAv1Formats"] as const).map(name => [name, result[name]?.filter(format => format.includes("/"))]));
    it.each(["(video-dynamic-range: high)", "(dynamic-range: high)"])("names each kind that the browser decodes for a screen with %s", async screen => {
      browser(screen, () => true);
      expect(hdr(await playbackCapabilities())).toEqual({ hlsHevcFormats: ["yuv420p10le/hdr10", "yuv420p10le/hlg"], hlsAv1Formats: ["yuv420p10le/hdr10", "yuv420p10le/hlg"] });
      browser(screen, (codec, transfer) => codec === "hevc" && transfer === "pq");
      expect(hdr(await playbackCapabilities())).toEqual({ hlsHevcFormats: ["yuv420p10le/hdr10"], hlsAv1Formats: [] });
      // The server keeps its rules for direct play.
      expect(await playbackCapabilities()).toMatchObject({ supportsHdr: false });
      expect(await playbackCapabilities(undefined, true)).not.toHaveProperty("hlsHevcFormats");
    });
    it("names none for an SDR screen, or for a browser that does not know the question", async () => {
      browser("(dynamic-range: standard)", () => true);
      expect(hdr(await playbackCapabilities())).toEqual({ hlsHevcFormats: [], hlsAv1Formats: [] });
      browser("(dynamic-range: high)", () => true);
      vi.stubGlobal("matchMedia", undefined);
      expect(hdr(await playbackCapabilities())).toEqual({ hlsHevcFormats: [], hlsAv1Formats: [] });
    });
  });
  it("names the HEVC formats that an HLS stream can carry, also in Safari", async () => {
    const eight = 'video/mp4; codecs="hvc1.1.6.L150.B0"', ten = 'video/mp4; codecs="hvc1.2.4.L150.B0"';
    const source = (...types: string[]) => vi.stubGlobal("MediaSource", class { static isTypeSupported(type: string) { return types.includes(type); } });
    const decodes = (answer: (type: string, height: number) => boolean) => vi.stubGlobal("navigator", { ...navigator, mediaCapabilities: {
      decodingInfo: async ({ type, video }: MediaDecodingConfiguration) => ({ supported: true, smooth: type === "file" ? false : answer(video!.contentType, video!.height) }) } });
    decodes(() => true);
    source(eight, ten);
    expect(await playbackCapabilities()).toMatchObject({ hlsHevcFormats: ["yuv420p", "yuv420p10le"] });
    source(eight);
    expect(await playbackCapabilities()).toMatchObject({ hlsHevcFormats: ["yuv420p"] });
    // A computer that decodes HEVC too slowly.
    source(eight, ten);
    decodes((type, height) => type === ten && height === 1080);
    expect(await playbackCapabilities()).toMatchObject({ hlsHevcFormats: ["yuv420p10le"] });
    decodes(() => { throw new Error("no answer"); });
    expect(await playbackCapabilities()).not.toHaveProperty("hlsHevcFormats");
    source();
    decodes(() => true);
    expect(await playbackCapabilities()).not.toHaveProperty("hlsHevcFormats");
    source(eight, ten);
    vi.stubGlobal("WebKitPlaybackTargetAvailabilityEvent", class {});
    Object.defineProperty(HTMLVideoElement.prototype, "webkitShowPlaybackTargetPicker", { configurable: true, value: () => undefined });
    try {
      expect(await playbackCapabilities()).toMatchObject({ hlsFmp4: true, hlsHevcFormats: ["yuv420p", "yuv420p10le"] });
      // The stream for an AirPlay receiver stays as it was.
      const plain = await playbackCapabilities(undefined, true);
      for (const name of ["hlsHevcFormats", "slidingHls"]) expect(plain).not.toHaveProperty(name);
    } finally { delete (HTMLVideoElement.prototype as { webkitShowPlaybackTargetPicker?: unknown }).webkitShowPlaybackTargetPicker; }
  });
});

describe("HLS engine", () => {
  it("loads hls.js on demand and stops recovering after the limit", async () => {
    const { attachPlayback: realAttach } = await vi.importActual<typeof import("../src/player/engine")>("../src/player/engine");
    const handlers = new Map<string, (event: string, data: unknown) => void>();
    const player = { on: (event: string, handler: (event: string, data: unknown) => void) => handlers.set(event, handler),
      loadSource: vi.fn(), attachMedia: vi.fn(), startLoad: vi.fn(), recoverMediaError: vi.fn(), destroy: vi.fn(), levels: [], currentLevel: -1, bandwidthEstimate: NaN };
    const Hls = Object.assign(vi.fn(() => player), {
      isSupported: () => true,
      Events: { MANIFEST_PARSED: "parsed", ERROR: "error", FRAG_BUFFERED: "buffered" },
      ErrorTypes: { NETWORK_ERROR: "network", MEDIA_ERROR: "media", OTHER_ERROR: "other" },
    });
    vi.stubGlobal("MediaSource", class {});
    const onError = vi.fn();
    const load = vi.fn(async () => ({ default: Hls as never }));
    const engine = realAttach(document.createElement("video"), { mode: "hls", manifestUrl: "/hls/m" }, { onQualities: vi.fn(), onError }, load);
    await waitFor(() => expect(player.loadSource).toHaveBeenCalledWith("/hls/m"));
    const fail = (type: string) => handlers.get("error")!("error", { fatal: true, type, details: type });
    fail("network"); fail("media"); fail("network");
    expect(player.startLoad).toHaveBeenCalledTimes(2);
    expect(player.recoverMediaError).toHaveBeenCalledTimes(1);
    fail("network");
    expect(onError).toHaveBeenCalledWith("playback error: network", false);
    handlers.get("buffered")!("buffered", {});
    fail("media");
    expect(player.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(engine.stats?.()).toMatchObject({ recoveries: HLS_RECOVERY_LIMIT + 1 });
    fail("other");
    expect(onError).toHaveBeenLastCalledWith("playback error: other", false);
    // A media error that recovery cannot fix may be a decode failure.
    fail("media"); fail("media"); fail("media");
    expect(onError).toHaveBeenLastCalledWith("playback error: media", true);
    engine.destroy();
    expect(player.destroy).toHaveBeenCalled();
  });
  // iPhone Safari has ManagedMediaSource, but no MediaSource.
  const iPhone = (decodes: (type: string) => boolean) => {
    vi.stubGlobal("MediaSource", undefined);
    vi.stubGlobal("ManagedMediaSource", Object.assign(class {}, { isTypeSupported: vi.fn(decodes) }));
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation(type => type === "application/vnd.apple.mpegurl" ? "maybe" : "");
  };
  const h264Aac = (type: string) => /avc1\.64[^,]*,mp4a\.40\.2/.test(type);
  const fakeHls = (supported = true) => {
    const player = { on: vi.fn(), loadSource: vi.fn(), destroy: vi.fn(), levels: [], currentLevel: -1, bandwidthEstimate: NaN,
      // hls.js sets this flag before it opens a ManagedMediaSource.
      attachMedia: vi.fn((media: HTMLVideoElement) => { media.disableRemotePlayback = true; }) };
    const Hls = Object.assign(vi.fn(() => player), {
      isSupported: () => supported,
      Events: { MANIFEST_PARSED: "parsed", ERROR: "error", FRAG_BUFFERED: "buffered" },
      ErrorTypes: { NETWORK_ERROR: "network", MEDIA_ERROR: "media", OTHER_ERROR: "other" },
    });
    return { player, load: vi.fn(async () => ({ default: Hls as never })) };
  };
  it("falls back to native HLS when hls.js cannot use ManagedMediaSource", async () => {
    const { attachPlayback: realAttach } = await vi.importActual<typeof import("../src/player/engine")>("../src/player/engine");
    iPhone(h264Aac);
    const onError = vi.fn();
    const unsupported = fakeHls(false);
    const other = document.createElement("video");
    realAttach(other, { mode: "hls", manifestUrl: "/hls/b" }, { onQualities: vi.fn(), onError }, unsupported.load);
    await waitFor(() => expect(other.getAttribute("src")).toBe("/hls/b?native=1"));
    expect(unsupported.load).toHaveBeenCalledTimes(1);
    expect(unsupported.player.attachMedia).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
