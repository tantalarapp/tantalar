import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlaybackNegotiation } from "@tantalar/contracts";
import { api, type LibraryItem, type SeriesEpisode } from "../src/api";
import { PlayerPage, adjacentEpisodes } from "../src/pages/PlayerPage";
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

async function open(playlistId?: string, fileId = "first") {
  window.location.hash = `#/watch/${fileId}${playlistId ? `?playlist=${playlistId}` : ""}`;
  render(<MantineProvider env="test"><QueryClientProvider client={client}><MediaListsProvider userId="u1">
    <PlayerPage fileId={fileId} playlistId={playlistId} />
  </MediaListsProvider></QueryClientProvider></MantineProvider>);
  await waitFor(() => expect(screen.getByTestId("player-video").getAttribute("src")).toContain(`/stream/${fileId}`));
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
    expect(window.location.hash).toBe("#/watch/first?playlist=p1");
  });

  it("navigates forward and backward through playlist entries with the prev and next buttons", async () => {
    await open("p1", "first");
    const nextButton = await screen.findByRole("button", { name: "Next in playlist" }) as HTMLButtonElement;
    const prevButton = screen.getByRole("button", { name: "Previous in playlist" }) as HTMLButtonElement;
    expect(prevButton.disabled).toBe(true);
    expect(nextButton.disabled).toBe(false);
    expect(nextButton.title).toBe("Next in playlist: third");
    fireEvent.click(nextButton);
    expect(window.location.hash).toBe("#/watch/third?playlist=p1");

    cleanup();
    await open("p1", "third");
    const backButton = await screen.findByRole("button", { name: "Previous in playlist" }) as HTMLButtonElement;
    const endNext = screen.getByRole("button", { name: "Next in playlist" }) as HTMLButtonElement;
    expect(backButton.disabled).toBe(false);
    expect(backButton.title).toBe("Previous in playlist: first");
    expect(endNext.disabled).toBe(true);
    fireEvent.click(backButton);
    expect(window.location.hash).toBe("#/watch/first?playlist=p1");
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
    expect(screen.queryByRole("button", { name: /Previous/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Next/ })).toBeNull();
  });

  it("navigates to previous and next episodes from the buttons and disables boundaries", async () => {
    const items = [
      { ...episode("e1", "series-clock:S01E01", 1, 1), episode: { episodeKey: "S01E01", title: "Pilot" } },
      { ...episode("e2", "series-clock:S01E02", 1, 2), episode: { episodeKey: "S01E02", title: "Second" } },
      { ...episode("e3", "series-clock:S02E01", 2, 1), episode: { episodeKey: "S02E01", title: "Return" } },
    ];
    library(items);
    vi.spyOn(api, "seriesEpisodes").mockResolvedValue({ items });
    await open(undefined, "e2");
    const prevButton = await screen.findByRole("button", { name: "Previous episode" }) as HTMLButtonElement;
    const nextButton = screen.getByRole("button", { name: "Next episode" }) as HTMLButtonElement;
    expect(prevButton.disabled).toBe(false);
    expect(nextButton.disabled).toBe(false);
    expect(prevButton.title).toBe("Previous episode: S01E01 · Pilot");
    expect(nextButton.title).toBe("Next episode: S02E01 · Return");
    fireEvent.click(prevButton);
    expect(window.location.hash).toBe("#/watch/e1");
    fireEvent.click(nextButton);
    expect(window.location.hash).toBe("#/watch/e3");

    cleanup();
    await open(undefined, "e1");
    const firstPrev = await screen.findByRole("button", { name: "Previous episode" }) as HTMLButtonElement;
    const firstNext = screen.getByRole("button", { name: "Next episode" }) as HTMLButtonElement;
    expect(firstPrev.disabled).toBe(true);
    expect(firstNext.disabled).toBe(false);
  });

  it("computes previous episodes across versions, multi-episode files and specials", () => {
    const versions = [
      episode("e1-hd", "series-clock:S01E01", 1, 1),
      episode("e1-4k", "series-clock:S01E01", 1, 1),
      episode("e2-hd", "series-clock:S01E02", 1, 2),
      episode("e2-4k", "series-clock:S01E02", 1, 2),
      episode("e3", "series-clock:S01E03", 1, 3),
    ];
    expect(adjacentEpisodes(versions, "e1-4k")).toMatchObject({ previous: null, next: { fileId: "e2-hd" } });
    expect(adjacentEpisodes(versions, "e2-4k")).toMatchObject({ previous: { fileId: "e1-hd" }, next: { fileId: "e3" } });

    const multi = [
      episode("e1", "series-clock:S01E01", 1, 1),
      episode("e1-e2", "series-clock:S01E01-E02", 1, 1, 2),
      episode("e2", "series-clock:S01E02", 1, 2),
      episode("e3", "series-clock:S01E03", 1, 3),
    ];
    expect(adjacentEpisodes(multi, "e1-e2")).toMatchObject({ previous: null, next: { fileId: "e3" } });
    expect(adjacentEpisodes(multi, "e2")).toMatchObject({ previous: { fileId: "e1-e2" }, next: { fileId: "e3" } });
    expect(adjacentEpisodes(multi, "e3")).toMatchObject({ previous: { fileId: "e2" }, next: null });

    const withSpecials = [
      episode("e1", "series-clock:S01E01", 1, 1),
      episode("e2", "series-clock:S01E02", 1, 2),
      episode("sp1", "series-clock:S00E01", 0, 1),
      episode("sp2", "series-clock:S00E02", 0, 2),
    ];
    expect(adjacentEpisodes(withSpecials, "e2")).toMatchObject({ previous: { fileId: "e1" }, next: null });
    expect(adjacentEpisodes(withSpecials, "sp1")).toMatchObject({ previous: null, next: { fileId: "sp2" } });
    expect(adjacentEpisodes(withSpecials, "sp2")).toMatchObject({ previous: { fileId: "sp1" }, next: null });
  });

  it("reserves previous and next episode buttons while the episode list is still loading", async () => {
    const items = [
      { ...episode("e1", "series-clock:S01E01", 1, 1), episode: { episodeKey: "S01E01", title: "Pilot" } },
      { ...episode("e2", "series-clock:S01E02", 1, 2), episode: { episodeKey: "S01E02", title: "Second" } },
    ];
    library(items);
    let resolveEpisodes!: (value: { items: SeriesEpisode[] }) => void;
    vi.spyOn(api, "seriesEpisodes").mockReturnValue(new Promise(resolve => { resolveEpisodes = resolve; }));
    await open(undefined, "e1");
    // Buttons are already rendered in place (disabled) before seriesEpisodes resolves, preventing transport shift.
    const prevBtn = await screen.findByRole("button", { name: "Previous episode" }) as HTMLButtonElement;
    const nextBtn = screen.getByRole("button", { name: "Next episode" }) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(true);
    await act(async () => { resolveEpisodes({ items }); });
    await waitFor(() => expect(nextBtn.disabled).toBe(false));
    expect(prevBtn.disabled).toBe(true);
  });

  it("keeps keyboard focus inside the player when stepping to the next episode", async () => {
    const items = [
      { ...episode("e1", "series-clock:S01E01", 1, 1), episode: { episodeKey: "S01E01", title: "Pilot" } },
      { ...episode("e2", "series-clock:S01E02", 1, 2), episode: { episodeKey: "S01E02", title: "Second" } },
      { ...episode("e3", "series-clock:S01E03", 1, 3), episode: { episodeKey: "S01E03", title: "Third" } },
    ];
    library(items);
    vi.spyOn(api, "seriesEpisodes").mockResolvedValue({ items });
    let resolveSecond!: (value: PlaybackNegotiation) => void;
    vi.spyOn(api, "negotiate").mockImplementation((fileId) =>
      fileId === "e2" ? new Promise(resolve => { resolveSecond = resolve; }) : Promise.resolve(negotiation(fileId)),
    );
    const { rerender } = render(
      <MantineProvider env="test"><QueryClientProvider client={client}><MediaListsProvider userId="u1">
        <PlayerPage fileId="e1" />
      </MediaListsProvider></QueryClientProvider></MantineProvider>,
    );
    const nextBtn = await screen.findByRole("button", { name: "Next episode" }) as HTMLButtonElement;
    await waitFor(() => expect(nextBtn.disabled).toBe(false));
    nextBtn.focus();
    expect(document.activeElement).toBe(nextBtn);
    fireEvent.click(nextBtn);
    expect(window.location.hash).toBe("#/watch/e2");
    // Host router updates fileId prop to e2 while e2 negotiation is still pending.
    rerender(
      <MantineProvider env="test"><QueryClientProvider client={client}><MediaListsProvider userId="u1">
        <PlayerPage fileId="e2" />
      </MediaListsProvider></QueryClientProvider></MantineProvider>,
    );
    const stage = document.querySelector(".tantalar-player-stage")!;
    await waitFor(() => expect(stage.contains(document.activeElement)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
    await act(async () => { resolveSecond(negotiation("e2")); });
    await waitFor(() => {
      const next = screen.getByRole("button", { name: "Next episode" }) as HTMLButtonElement;
      expect(next.disabled).toBe(false);
      expect(document.activeElement).toBe(next);
    });
  });
});
