import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlaybackNegotiation } from "@tantalar/contracts";
import { api, type LibraryItem, type SeriesEpisode } from "../src/api";
import { PlayerPage } from "../src/pages/PlayerPage";
import { MediaListsProvider } from "../src/media/MediaLists";
import { PLAYLISTS_KEY } from "../src/media/lists";

vi.mock("../src/player/engine", async importOriginal => ({
  ...await importOriginal<typeof import("../src/player/engine")>(),
  attachPlayback: vi.fn((video, decision, hooks) => {
    video.src = decision.streamUrl ?? decision.manifestUrl;
    hooks.onQualities([{ index: -1, label: "Direct" }]);
    return { destroy: () => video.removeAttribute("src"), setQuality: vi.fn() };
  }),
}));

const movie = (fileId: string): LibraryItem => ({ fileId, itemKey: fileId, kind: "movie", title: fileId, libraryId: "main" });
const negotiation = (fileId: string): PlaybackNegotiation => ({
  fileId, versionId: "v", versions: [{ id: "v", fileId, profileName: "HD", quality: "1080p", directPlay: true }],
  decision: { mode: "direct", sessionId: `${fileId}-session`, streamUrl: `/stream/${fileId}`, reason: "Direct" },
  selectedAudioTrack: { streamIndex: 1, lang: "eng", codec: "aac", default: true },
  audioTracks: [{ streamIndex: 1, lang: "eng", codec: "aac", default: true }],
} as PlaybackNegotiation);

/** The library answers a lookup with the requested files and items only. */
function library(items: readonly LibraryItem[]) {
  vi.spyOn(api, "lookupLibrary").mockImplementation(async ({ files = [], items: keys = [] }) => ({
    items: items.filter((item) => files.includes(item.fileId) || keys.includes(item.itemKey)), collections: [], continueWatching: [],
  }));
}

let client: QueryClient;
beforeEach(() => {
  window.location.hash = "#/watch/first";
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  // "revoked" is in the playlist, but the library no longer returns it for this account.
  library([movie("first"), movie("third")]);
  vi.spyOn(api, "uiPreferences").mockResolvedValue({ preferences: { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip", entries: [
    { fileId: "old-first", itemKey: "first", title: "first" }, { fileId: "revoked", title: "revoked" }, { fileId: "old-third", itemKey: "third", title: "third" },
  ] }] } } });
  vi.spyOn(api, "negotiate").mockImplementation(async (fileId) => negotiation(fileId));
  vi.spyOn(api, "subtitles").mockResolvedValue({ tracks: [] });
  vi.spyOn(api, "resumePoint").mockResolvedValue({ resumePoint: null });
  vi.spyOn(api, "setResume").mockResolvedValue({ accepted: true } as never);
  vi.spyOn(api, "closePlaybackSession").mockResolvedValue({ closed: true });
  vi.spyOn(api, "touchPlaybackSession").mockResolvedValue({ touched: "session" });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
});
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open(playlistId?: string) {
  render(<MantineProvider env="test"><QueryClientProvider client={client}><MediaListsProvider userId="u1">
    <PlayerPage fileId="first" playlistId={playlistId} />
  </MediaListsProvider></QueryClientProvider></MantineProvider>);
  await waitFor(() => expect(screen.getByTestId("player-video").getAttribute("src")).toContain("/stream/first"));
  return screen.getByTestId("player-video") as HTMLVideoElement;
}

describe("playlist playback", () => {
  it("plays the next available playlist entry and keeps the playlist", async () => {
    const video = await open("p1");
    await waitFor(() => expect(api.uiPreferences).toHaveBeenCalledWith("u1"));
    await waitFor(() => { fireEvent.ended(video); expect(window.location.hash).toBe("#/watch/third?playlist=p1"); });
  });

  it("finds the next entry of a long playlist in small lookups", async () => {
    const entries = Array.from({ length: 120 }, (_, index) => ({ fileId: index ? `gone-${index}` : "first", itemKey: `existing:${"0".repeat(60)}${index}`, title: `${index}` }));
    vi.mocked(api.uiPreferences).mockResolvedValue({ preferences: { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Long", entries: [
      ...entries, { fileId: "third", title: "third" },
    ] }] } } });
    const video = await open("p1");
    await waitFor(() => { fireEvent.ended(video); expect(window.location.hash).toBe("#/watch/third?playlist=p1"); });
    // Node refuses a request with more than 16 kB of headers, and the URL counts.
    for (const [lookup] of vi.mocked(api.lookupLibrary).mock.calls) expect(lookup.files!.length).toBeLessThanOrEqual(48);
  });

  it("keeps the next entry when a later refresh of the library fails", async () => {
    // The repeats of a failed lookup run at once, so the failure is final before the video ends.
    client.setDefaultOptions({ queries: { retry: false, gcTime: 0, retryDelay: 0 } });
    const video = await open("p1");
    await waitFor(() => expect(client.getQueriesData({ queryKey: ["library", "lookup"] }).some(([, data]) => data)).toBe(true));
    vi.mocked(api.lookupLibrary).mockRejectedValue(new Error("offline"));
    // The player renders the failure before the video ends.
    await act(async () => { await client.refetchQueries({ queryKey: ["library", "lookup"] }); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(client.getQueryCache().findAll({ queryKey: ["library", "lookup"] })[0]!.state.status).toBe("error");
    fireEvent.ended(video);
    expect(window.location.hash).toBe("#/watch/third?playlist=p1");
  });

  it("plays the next entry when the first lookup of the playlist failed", async () => {
    const answer = vi.mocked(api.lookupLibrary).getMockImplementation()!;
    let failures = 0;
    vi.mocked(api.lookupLibrary).mockImplementation(async (lookup, signal) => {
      if ((lookup.files?.length ?? 0) > 1 && failures++ === 0) throw new TypeError("Failed to fetch");
      return answer(lookup, signal);
    });
    const video = await open("p1");
    await waitFor(() => expect(failures).toBeGreaterThan(0));
    await waitFor(() => { fireEvent.ended(video); expect(window.location.hash).toBe("#/watch/third?playlist=p1"); }, { timeout: 4000 });
  });

  it("stops at the end of the playlist when autoplay is off", async () => {
    const video = await open("p1");
    fireEvent.click(screen.getByRole("button", { name: "Settings", exact: true }));
    const autoplay = await screen.findByRole("menuitemcheckbox", { name: "Autoplay next" });
    expect(autoplay.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(autoplay);
    await waitFor(() => expect(screen.getByRole("menuitemcheckbox", { name: "Autoplay next" }).getAttribute("aria-checked")).toBe("false"));
    await waitFor(() => expect(api.lookupLibrary).toHaveBeenCalled());
    fireEvent.ended(video);
    expect(window.location.hash).toBe("#/watch/first");
  });
});

describe("next episode", () => {
  const episode = (fileId: string, itemKey: string, seasonNumber: number, episodeNumber: number, episodeNumberEnd?: number): SeriesEpisode => ({
    ...movie(fileId), itemKey, kind: "series", seasonNumber, episodeNumber, ...(episodeNumberEnd ? { episodeNumberEnd } : {}),
  });

  it.each([
    ["the next episode", [
      episode("first", "series-clock:S01E09", 1, 9), episode("tenth", "series-clock:S01E10", 1, 10)], "#/watch/tenth"],
    ["the first episode of the next season", [
      episode("first", "series-clock:S01E10", 1, 10), episode("second-season", "series-clock:S02E01", 2, 1)], "#/watch/second-season"],
    ["no other version of the same episode", [
      episode("first", "series-clock:S01E01", 1, 1), episode("first-4k", "series-clock:S01E01", 1, 1), episode("second", "series-clock:S01E02", 1, 2)], "#/watch/second"],
    ["no episode that this file already holds", [
      episode("first", "series-clock:S01E01-E02", 1, 1, 2), episode("second", "series-clock:S01E02", 1, 2), episode("third", "series-clock:S01E03", 1, 3)], "#/watch/third"],
    ["a file that also holds this episode, when it holds the next one", [
      episode("first", "series-clock:S01E01", 1, 1), episode("both", "series-clock:S01E01-E02", 1, 1, 2), episode("third", "series-clock:S01E03", 1, 3)], "#/watch/both"],
  ])("plays %s", async (_name, items, expected) => {
    library(items);
    vi.spyOn(api, "seriesEpisodes").mockResolvedValue({ items });
    const video = await open();
    await waitFor(() => { fireEvent.ended(video); expect(window.location.hash).toBe(expected); });
  });

  it("plays the next episode when the first request for the episodes failed", async () => {
    const items = [episode("first", "series-clock:S01E09", 1, 9), episode("tenth", "series-clock:S01E10", 1, 10)];
    library(items);
    const episodes = vi.spyOn(api, "seriesEpisodes").mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ items });
    const video = await open();
    await waitFor(() => expect(episodes).toHaveBeenCalled());
    await waitFor(() => { fireEvent.ended(video); expect(window.location.hash).toBe("#/watch/tenth"); }, { timeout: 4000 });
  });

  it("stops after the last episode and does not start the specials", async () => {
    const items = [episode("earlier", "series-clock:S01E01", 1, 1), episode("first", "series-clock:S01E02", 1, 2), episode("special", "series-clock:S00E01", 0, 1)];
    library(items);
    vi.spyOn(api, "seriesEpisodes").mockResolvedValue({ items });
    const video = await open();
    await waitFor(() => expect(client.getQueryData(["library", "series-episodes", "first"])).toEqual({ items }));
    fireEvent.ended(video);
    expect(window.location.hash).toBe("#/watch/first");
  });

  it("does not ask for episodes of a movie", async () => {
    const episodes = vi.spyOn(api, "seriesEpisodes");
    await open();
    await waitFor(() => expect(api.lookupLibrary).toHaveBeenCalled());
    expect(episodes).not.toHaveBeenCalled();
  });
});
