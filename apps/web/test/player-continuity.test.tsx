/** What carries on in the player: a finished title starts again, sound and fullscreen stay, and the keyboard works after a click. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { PlaybackNegotiation } from "@tantalar/contracts";
import { api, type SeriesEpisode } from "../src/api";
import { hashFor, parseHash } from "../src/App";
import { MediaListsProvider } from "../src/media/MediaLists";
import { PlayerPage } from "../src/pages/PlayerPage";

vi.mock("../src/player/engine", async importOriginal => ({
  ...await importOriginal<typeof import("../src/player/engine")>(),
  attachPlayback: vi.fn((video, decision, hooks) => {
    video.src = decision.streamUrl ?? decision.manifestUrl;
    hooks.onQualities([{ index: -1, label: "Direct" }]);
    return { destroy: () => video.removeAttribute("src"), setQuality: vi.fn() };
  }),
}));

const TOTAL_MS = 600_000;
const EPISODES = [1, 2, 3].map((episodeNumber): SeriesEpisode => ({
  fileId: `e${episodeNumber}`, itemKey: `series-clock:S01E0${episodeNumber}`, kind: "series", title: "Clock", libraryId: "main", seasonNumber: 1, episodeNumber,
}));
const answer = (fileId: string, decision: object): PlaybackNegotiation => ({
  decision: { sessionId: `${fileId}-session`, reason: "Test", ...decision },
  selectedAudioTrack: { streamIndex: 1, lang: "eng", codec: "aac", default: true },
  audioTracks: [{ streamIndex: 1, lang: "eng", codec: "aac", default: true }],
} as PlaybackNegotiation);
const direct = (fileId: string) => answer(fileId, { mode: "direct", streamUrl: `/stream/${fileId}` });
const converted = (fileId: string, streamOffsetMs: number) => answer(fileId, { mode: "hls", manifestUrl: `/stream/${fileId}`, qualities: ["720p"], streamOffsetMs, durationMs: TOTAL_MS });

let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(api, "lookupLibrary").mockImplementation(async ({ files = [] }) => ({
    items: EPISODES.filter(item => files.includes(item.fileId)), collections: [], continueWatching: [],
  }));
  vi.spyOn(api, "seriesEpisodes").mockResolvedValue({ items: EPISODES });
  vi.spyOn(api, "uiPreferences").mockResolvedValue({ preferences: {} });
  vi.spyOn(api, "negotiate").mockImplementation(async fileId => direct(fileId));
  vi.spyOn(api, "startTranscodeSession").mockResolvedValue({ started: "session", ready: true });
  vi.spyOn(api, "subtitles").mockResolvedValue({ tracks: [] });
  vi.spyOn(api, "resumePoint").mockResolvedValue({ resumePoint: null });
  vi.spyOn(api, "setResume").mockResolvedValue({ accepted: true } as never);
  vi.spyOn(api, "closePlaybackSession").mockResolvedValue({ closed: true });
  vi.spyOn(api, "touchPlaybackSession").mockResolvedValue({ touched: "session" });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
});
afterEach(() => { cleanup(); client.clear(); window.location.hash = ""; vi.restoreAllMocks(); vi.unstubAllGlobals(); Reflect.deleteProperty(document, "fullscreenElement"); });

const wrap = (node: React.ReactNode) => <MantineProvider env="test"><QueryClientProvider client={client}><MediaListsProvider userId="u1">{node}</MediaListsProvider></QueryClientProvider></MantineProvider>;
const player = () => screen.getByTestId("player-video") as HTMLVideoElement;
async function opened(fileId: string) {
  await waitFor(() => expect(player().getAttribute("src")).toBe(`/stream/${fileId}`));
  Object.defineProperty(player(), "duration", { configurable: true, value: TOTAL_MS / 1000 });
  fireEvent.loadedMetadata(player());
  return player();
}
/** Follows the address as App.tsx does. */
function Routed() {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const follow = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  return route.name === "player" ? <PlayerPage fileId={route.fileId} anyVersion={route.anyVersion} versionId={route.versionId} /> : null;
}
const playNext = () => waitFor(() => { fireEvent.ended(player()); expect(window.location.hash).toBe("#/watch/e2"); });

it("asks for no specific version when playback starts from a card for the whole film", async () => {
  window.location.hash = `#${hashFor({ name: "player", fileId: "e1", anyVersion: true })}`;
  render(wrap(<Routed />));
  await opened("e1");
  expect(vi.mocked(api.negotiate).mock.lastCall![5]).toBe(true);
  cleanup();
  window.location.hash = "#/watch/e2";
  render(wrap(<Routed />));
  await opened("e2");
  expect(vi.mocked(api.negotiate).mock.lastCall![5]).toBeUndefined();
});

describe("a film with two files of the same version", () => {
  const files = [
    { id: "copy-a", fileId: "copy-a", profileName: "Default", quality: "1080p", detail: "MP4 · H264", directPlay: true },
    { id: "copy-b", fileId: "copy-b", profileName: "Default", quality: "1080p", detail: "MKV · HEVC", directPlay: true },
  ];
  const film = (version = "copy-a") => ({ ...direct(version), fileId: version, versionId: version, versions: files });
  const openVersions = () => {
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Version:/ }));
    return screen.getAllByRole("menuitemradio");
  };
  beforeEach(() => { vi.mocked(api.negotiate).mockImplementation(async (_file, _caps, version) => film(version)); });

  it.each(["", "?version=any", "?playlist=p1"])("names both files and plays the chosen one again after a reload: %s", async query => {
    window.location.hash = `#/watch/film${query}`;
    render(wrap(<Routed />));
    await opened("copy-a");
    const options = openVersions();
    expect(options.map(option => option.textContent)).toEqual(["Default · 1080p MP4 · H.264", "Default · 1080p MKV · HEVC"]);
    fireEvent.click(options[1]!);
    await opened("copy-b");
    expect(parseHash(window.location.hash)).toEqual({ name: "player", fileId: "film", versionId: "copy-b", ...(query === "?playlist=p1" ? { playlistId: "p1" } : {}) });
    expect(parseHash(`#${hashFor(parseHash(window.location.hash))}`)).toEqual(parseHash(window.location.hash));
    // The page loads again from its address.
    cleanup(); client.clear();
    render(wrap(<Routed />));
    await opened("copy-b");
    expect(openVersions().map(option => option.getAttribute("aria-checked"))).toEqual(["false", "true"]);
  });

  it("plays the film when the file in the address is gone", async () => {
    vi.mocked(api.negotiate).mockImplementation(async (_file, _caps, version) => {
      if (version === "removed") throw Object.assign(new Error("version is not available to this viewer"), { status: 403 });
      return film(version);
    });
    window.location.hash = "#/watch/film?version=removed";
    render(wrap(<Routed />));
    await opened("copy-a");
  });
});

describe("Play on a finished title", () => {
  const saved = (positionMs: number) => vi.mocked(api.resumePoint).mockImplementation(async fileId => (
    { resumePoint: { userId: "u1", fileId, positionMs, durationMs: TOTAL_MS, updatedAt: "2026-12-20T20:00:00.000Z" } }));
  // The end of the title, and the credits at 97 %.
  it.each([600_000, 582_000])("starts a direct-play title at its beginning and saves the new viewing: saved at %s ms", async positionMs => {
    saved(positionMs);
    render(wrap(<PlayerPage fileId="e1" />));
    const video = await opened("e1");
    expect(video.currentTime).toBe(0);
    // A start that nobody watches does not replace the finished state.
    fireEvent.seeked(video);
    expect(api.setResume).not.toHaveBeenCalled();
    video.currentTime = 30;
    await act(async () => { fireEvent.seeked(video); });
    // The server refuses a lower position without the rewind mark.
    expect(api.setResume).toHaveBeenLastCalledWith("e1", 30_000, TOTAL_MS, true);
    video.currentTime = 40;
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("e1", 40_000, TOTAL_MS, undefined);
  });

  it.each([600_000, 582_000])("starts a converted title at its beginning and saves the new viewing: saved at %s ms", async positionMs => {
    saved(positionMs);
    vi.mocked(api.negotiate).mockImplementation(async (fileId, _caps, _version, _tracks, start) => converted(fileId, start ?? 0));
    render(wrap(<PlayerPage fileId="e1" />));
    const video = await opened("e1");
    expect(vi.mocked(api.negotiate).mock.calls.map(call => call[4])).toEqual([0]);
    expect(video.currentTime).toBe(0);
    video.currentTime = 30;
    fireEvent.seeked(video);
    expect(api.setResume).toHaveBeenLastCalledWith("e1", 30_000, TOTAL_MS, true);
  });

  it("still resumes an unfinished title where it stopped", async () => {
    saved(300_000);
    render(wrap(<PlayerPage fileId="e1" />));
    expect((await opened("e1")).currentTime).toBe(300);
  });
});

describe("the next episode", () => {
  it("keeps the volume, the mute and the fullscreen element", async () => {
    window.location.hash = "#/watch/e1";
    let target: Element | null = null;
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => target?.isConnected ? target : null });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: async function (this: Element) { target = this; } });
    try {
      render(wrap(<Routed />));
      const video = await opened("e1");
      fireEvent.change(screen.getByRole("slider", { name: "Volume" }), { target: { value: "0.25" } });
      fireEvent.keyDown(window, { key: "m" });
      fireEvent.click(screen.getByRole("button", { name: "Enter fullscreen" }));
      expect(document.fullscreenElement?.contains(video)).toBe(true);
      await playNext();
      const next = await opened("e2");
      expect(next).not.toBe(video);
      expect.soft({ volume: next.volume, muted: next.muted }).toEqual({ volume: 0.25, muted: true });
      expect.soft(document.fullscreenElement?.contains(next)).toBe(true);
      expect.soft(screen.queryByRole("button", { name: "Exit fullscreen" })).not.toBeNull();
      expect.soft(screen.queryByRole("button", { name: "Unmute" })).not.toBeNull();
    } finally { Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen"); }
  });

  it("keeps volume, mute and fullscreen when stepping with the prev and next buttons", async () => {
    window.location.hash = "#/watch/e1";
    let target: Element | null = null;
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => target?.isConnected ? target : null });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: async function (this: Element) { target = this; } });
    try {
      render(wrap(<Routed />));
      await opened("e1");
      fireEvent.change(screen.getByRole("slider", { name: "Volume" }), { target: { value: "0.4" } });
      fireEvent.keyDown(window, { key: "m" });
      fireEvent.click(screen.getByRole("button", { name: "Enter fullscreen" }));
      fireEvent.click(await screen.findByRole("button", { name: "Next episode" }));
      const second = await opened("e2");
      expect.soft({ volume: second.volume, muted: second.muted }).toEqual({ volume: 0.4, muted: true });
      expect.soft(document.fullscreenElement?.contains(second)).toBe(true);
      fireEvent.click(await screen.findByRole("button", { name: "Previous episode" }));
      const firstAgain = await opened("e1");
      expect.soft({ volume: firstAgain.volume, muted: firstAgain.muted }).toEqual({ volume: 0.4, muted: true });
      expect.soft(document.fullscreenElement?.contains(firstAgain)).toBe(true);
    } finally { Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen"); }
  });

  describe("tracks", () => {
    const audio = [{ streamIndex: 1, lang: "eng", codec: "aac" as const, default: true }, { streamIndex: 2, lang: "deu", codec: "aac" as const }];
    const subtitle = (fileId: string, lang: string) => ({ trackId: `${fileId}-${lang}`, fileId, lang, format: "srt", source: "embedded", label: lang });
    const choose = (menu: string, value: string) => {
      if (menu === "Subtitles") fireEvent.click(screen.getByRole("button", { name: "Subtitles", exact: true }));
      else {
        fireEvent.click(screen.getByRole("button", { name: "Settings", exact: true }));
        fireEvent.click(screen.getByRole("menuitem", { name: new RegExp(`^${menu}:`) }));
      }
      fireEvent.click((screen.getAllByRole("menuitemradio") as HTMLButtonElement[]).find(option => option.value === value)!);
    };
    const subtitles = () => {
      fireEvent.click(screen.getByRole("button", { name: "Subtitles", exact: true }));
      return (screen.getAllByRole("menuitemradio") as HTMLButtonElement[]).find(option => option.getAttribute("aria-checked") === "true")?.value;
    };
    const tracksOf = (fileId: string) => vi.mocked(api.negotiate).mock.calls.filter(call => call[0] === fileId).at(-1)?.[3];
    beforeEach(() => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("1\n00:00:01,000 --> 00:00:02,000\nText\n")));
      vi.mocked(api.subtitles).mockImplementation(async fileId => ({ tracks: [subtitle(fileId, "eng"), subtitle(fileId, "deu")] }) as never);
      // The saved policy turns English subtitles on, except when the viewer turned them off.
      vi.mocked(api.negotiate).mockImplementation(async (fileId, _caps, _version, tracks) => ({
        ...answer(fileId, { mode: "direct", streamUrl: `/stream/${fileId}`, ...(tracks?.subtitle === null ? {} : { subtitleTrackId: `${fileId}-eng` }) }), audioTracks: audio,
        selectedAudioTrack: audio.find(track => track.lang === tracks?.audio?.lang) ?? audio[0]!,
      }));
      window.location.hash = "#/watch/e1";
    });

    it("keeps the chosen sound language", async () => {
      render(wrap(<Routed />));
      await opened("e1");
      choose("Audio", "2");
      await waitFor(() => expect(tracksOf("e1")).toMatchObject({ audio: { lang: "deu" } }));
      await opened("e1");
      await playNext(); await opened("e2");
      // A track number belongs to one file.
      expect(tracksOf("e2")).toEqual({ audio: { lang: "deu", codec: "aac" } });
    });
    it("keeps the chosen subtitle language", async () => {
      render(wrap(<Routed />));
      await opened("e1");
      await waitFor(() => expect(api.subtitles).toHaveBeenCalled());
      choose("Subtitles", "e1-deu");
      await playNext(); await opened("e2");
      await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/v1/library/subtitles/e2-deu", expect.anything()));
      expect(subtitles()).toBe("e2-deu");
    });
    it("keeps the subtitles off", async () => {
      render(wrap(<Routed />));
      await opened("e1");
      choose("Subtitles", "");
      await playNext(); await opened("e2");
      expect(tracksOf("e2")).toEqual({ subtitle: null });
      expect(subtitles()).toBe("");
    });
    it("leaves the start of the next episode alone when nothing was chosen", async () => {
      render(wrap(<Routed />));
      await opened("e1"); await playNext(); await opened("e2");
      expect(tracksOf("e2")).toBeUndefined();
      await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/v1/library/subtitles/e2-eng", expect.anything()));
    });
  });
});

describe("keyboard after a click on a slider", () => {
  it.each(["Seek", "Volume"])("plays with Space and mutes with M while the %s slider has the focus", async name => {
    render(wrap(<PlayerPage fileId="e1" />));
    const video = await opened("e1");
    const slider = screen.getByRole("slider", { name });
    slider.focus();
    vi.mocked(video.play).mockClear();
    fireEvent.keyDown(slider, { key: " " });
    expect.soft(video.play).toHaveBeenCalled();
    fireEvent.keyDown(slider, { key: "m" });
    expect.soft(video.muted).toBe(true);
    fireEvent.keyDown(slider, { key: "l" });
    expect.soft(video.currentTime).toBe(10);
  });

  it.each(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"])("leaves %s to the slider", async key => {
    render(wrap(<PlayerPage fileId="e1" />));
    const video = await opened("e1");
    video.currentTime = 100;
    const slider = screen.getByRole("slider", { name: "Seek" });
    slider.focus();
    // fireEvent returns false when a handler took the key from the slider.
    expect(fireEvent.keyDown(slider, { key })).toBe(true);
    expect(video.currentTime).toBe(100);
  });
});
