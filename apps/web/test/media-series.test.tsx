import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({
  api: { resumePoint: vi.fn(async () => ({ resumePoint: null })), lookupLibrary: vi.fn(), browsePage: vi.fn(), related: vi.fn(async () => ({ items: [] })), seriesEpisodes: vi.fn() },
}));

import { api, type LibraryItem, type SeriesEpisode } from "../src/api";
import { MediaTitlePage } from "../src/media/MediaTitlePage";
import { CatalogPage } from "../src/pages/ProductPages";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });

const FOUNDATION: LibraryItem = { fileId: "f-s01e01", itemKey: "existing:f1", kind: "series", libraryId: "tv", title: "Foundation (2021)", episodeCount: 4 };
const TWENTY_FOUR: LibraryItem = { fileId: "24-s01e01", itemKey: "series-24:S01E01", kind: "series", libraryId: "tv", title: "24", artworkUrl: "/poster/24.jpg", episodeCount: 24 };
const file = (fileId: string, extra: Partial<SeriesEpisode>): SeriesEpisode => ({ fileId, itemKey: `existing:${fileId}`, kind: "series", libraryId: "tv", title: "Foundation (2021)", ...extra });

function renderSeries(onWatch = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider env="test"><QueryClientProvider client={client}><CatalogPage kindFilter="series" heading="Series" onWatch={onWatch} /></QueryClientProvider></MantineProvider>);
  return onWatch;
}

afterEach(() => { cleanup(); vi.clearAllMocks(); window.history.replaceState(null, ""); });

describe("Series page", () => {
  it("asks the server for one row per show and counts shows", async () => {
    vi.mocked(api.browsePage).mockResolvedValue({ items: [TWENTY_FOUR, FOUNDATION], total: 2, collections: [], continueWatching: [] });
    renderSeries();
    expect(await screen.findByText("2 series")).toBeTruthy();
    expect(vi.mocked(api.browsePage).mock.calls[0]![2]).toBe("series");
    expect(vi.mocked(api.browsePage).mock.calls[0]![0].filters).toMatchObject({ kind: "series" });
    expect(screen.getAllByText("Foundation (2021)")).toHaveLength(1);
    expect(screen.getByText("4 episodes")).toBeTruthy();
  });

  it.each([
    ["bonus", "Other files", "1 file"],
    ["special", "Specials", "1 episode"],
    ["later", "Season 8", "1 episode"],
  ])("starts on the open file %s", async (fileId, label, count) => {
    const items = [file("special", { seasonNumber: 0 }), file("later", { seasonNumber: 8 }), file("bonus", {})];
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: [{ ...FOUNDATION, fileId }], collections: [], continueWatching: [] });
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items });
    const client = new QueryClient();
    render(<MantineProvider env="test"><QueryClientProvider client={client}>
      <MediaTitlePage fileId={fileId} onWatch={vi.fn()} onBack={() => {}} />
    </QueryClientProvider></MantineProvider>);
    const region = within(await screen.findByRole("region", { name: "Episodes" }));
    expect((region.getByRole("combobox", { name: "Season" }) as HTMLInputElement).value).toBe(label);
    expect(region.getByText(count)).toBeTruthy();
    expect(region.getAllByRole("heading")).toHaveLength(1);
  });

  it("keeps runtime and Remux without a codec badge or an empty episode detail line", async () => {
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: [FOUNDATION], collections: [], continueWatching: [] });
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items: [
      file(FOUNDATION.fileId, { seasonNumber: 1, videoCodec: "hevc", episode: { episodeKey: "S01E01", title: "Arrival", runtimeMinutes: 45 } }),
      file("second", { seasonNumber: 1, videoCodec: "av1" }),
      file("third", { seasonNumber: 1, videoCodec: "h264", bluRayRemux: true }),
      file("fourth", { seasonNumber: 1, episodeNumber: 4, bluRayRemux: true, episode: { episodeKey: "S01E04", title: "Departure", runtimeMinutes: 52 } }),
    ] });
    render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient()}>
      <MediaTitlePage fileId={FOUNDATION.fileId} onWatch={vi.fn()} onBack={() => {}} />
    </QueryClientProvider></MantineProvider>);
    const region = await screen.findByRole("region", { name: "Episodes" });
    expect(region.querySelector('[data-kind="codec"]')).toBeNull();
    expect([...region.querySelectorAll(".tantalar-media-episode__meta")].map(line => line.textContent))
      .toEqual(["45 min", "Blu-ray Remux", "52 min Blu-ray Remux"]);
  });

  it("opens show details with every file grouped by season", async () => {
    vi.mocked(api.browsePage).mockResolvedValue({ items: [FOUNDATION], total: 1, collections: [], continueWatching: [] });
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items: [
      file("f-s01e01", { seasonNumber: 1, episodeNumber: 1, fileName: "Foundation (2021) - S01E01" }),
      file("f-s01e02", { seasonNumber: 1, episodeNumber: 2, fileName: "Foundation.2021.S01E02.Preparing.to.Live.1080p.WEB-DL" }),
      file("f-s02e01", { seasonNumber: 2, episodeNumber: 1, fileName: "Foundation (2021) - S02E01", episode: { episodeKey: "S02E01", title: "In Seldon's Shadow" } }),
      file("f-extra", { fileName: "Foundation (2021) Behind the scenes" }),
    ] });
    const onWatch = renderSeries();
    expect((await screen.findByRole("link", { name: "Details for Foundation (2021)" })).getAttribute("href")).toBe("#/title/f-s01e01");
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: [FOUNDATION], collections: [], continueWatching: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MantineProvider env="test"><QueryClientProvider client={client}>
      <MediaTitlePage fileId={FOUNDATION.fileId} onWatch={onWatch} onBack={() => {}} />
    </QueryClientProvider></MantineProvider>);
    const episodes = await screen.findByRole("region", { name: "Episodes" });
    expect(vi.mocked(api.seriesEpisodes).mock.calls[0]![0]).toBe("f-s01e01");
    // One season shows at a time; the picker starts on the season of the open file.
    const picker = within(episodes).getByRole("combobox", { name: "Season" }) as HTMLInputElement;
    expect(picker.value).toBe("Season 1");
    expect(picker.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(picker);
    expect(picker.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["Season 1", "Season 2", "Other files"]);
    expect(within(episodes).getAllByRole("button", { name: /^Play / }).map(button => button.getAttribute("aria-label")))
      .toEqual(["Play S01E01 Episode 1", "Play S01E02 Preparing to Live"]);
    expect(within(episodes).getAllByRole("button", { name: /^Watched: / })).toHaveLength(2);
    expect(within(episodes).getByText("2 episodes")).toBeTruthy();
    expect(within(episodes).getByText("S01E01 · Selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "Season 2" }));
    expect(picker.getAttribute("aria-expanded")).toBe("false");
    expect(within(episodes).queryByRole("button", { name: "Play S01E01 Episode 1" })).toBeNull();
    fireEvent.click(within(episodes).getByRole("button", { name: "Play S02E01 In Seldon's Shadow" }));
    expect(onWatch).toHaveBeenCalledWith("f-s02e01");
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("option", { name: "Other files" }));
    expect(within(episodes).getByText("1 file")).toBeTruthy();
    fireEvent.click(within(episodes).getByRole("button", { name: "Play Foundation (2021) Behind the scenes" }));
    expect(onWatch).toHaveBeenCalledWith("f-extra");
  });
});
