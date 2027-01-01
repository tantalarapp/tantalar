import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type ManagedMediaDetail } from "../src/api";
import { ManagedTitlePage } from "../src/shell/ManagedTitlePage";
import { episodeFilesOf, episodesOf, filesOf, summaryOf } from "./managed-title-answers";

const pad = (value: number) => String(value).padStart(2, "0");
const numbers = Array.from({ length: 60 }, (_, index) => `S${pad(Math.floor(index / 20) + 1)}E${pad(index % 20 + 1)}`);
const series: ManagedMediaDetail = {
  item: { id: "series-harbour", kind: "series", title: "Harbour Lights", monitored: true, monitorMode: "future", destinationLibraryId: "tv",
    episodes: numbers.map(episodeKey => ({ episodeKey, title: `Story ${episodeKey}`, airDate: "2020-01-01" })) },
  files: numbers.map((key, index) => ({ fileId: `file-${key}`, libraryId: "tv", itemKey: `series-harbour:${key}`, path: `/media/tv/Harbour Lights ${key}.mkv`, quality: index % 2 ? "1080p" : "578p", ...(index % 3 ? { videoCodec: "hevc" } : {}) })),
} as ManagedMediaDetail;

const mount = (ui: React.ReactNode) => render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider></MantineProvider>);
const go = (name: string) => fireEvent.click(within(screen.getByRole("navigation", { name: "Title sections" })).getByRole("button", { name }));
const serve = (detail: ManagedMediaDetail) => {
  vi.spyOn(api, "managedMediaSummary").mockResolvedValue(summaryOf(detail));
  vi.spyOn(api, "managedFiles").mockImplementation(async (_kind, _id, query) => filesOf(detail, query));
  vi.spyOn(api, "managedEpisodeFiles").mockImplementation(async (_id, query) => episodeFilesOf(detail, query));
  vi.spyOn(api, "managedEpisodes").mockImplementation(async (_id, query) => episodesOf(detail, query));
};

beforeEach(() => {
  window.location.hash = "";
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollIntoView = vi.fn();
  serve(series);
  vi.spyOn(api, "managedMediaDetail").mockRejectedValue(new Error("The title page must not read the full title."));
  vi.spyOn(api, "libraries").mockResolvedValue({ libraries: ["tv", "films"].map(id => ({ id, name: id, rootPath: `/media/${id}`, kind: "mixed", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" })) });
  vi.spyOn(api, "importDestinations").mockResolvedValue({ libraries: [] } as never);
  vi.spyOn(api, "versionProfiles").mockResolvedValue({ profiles: [{ id: "default", name: "Default" }, { id: "four-k", name: "4K" }] } as never);
  vi.spyOn(api, "catalogPage").mockResolvedValue({ items: [], page: 1, pageSize: 200, total: 0, totalPages: 0 });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const row = (key: string) => screen.getByRole("list", { name: `Files of ${key}` }).closest<HTMLElement>("[role=listitem]")!;

describe("the lists of the title page", () => {
  it("load one page of episodes with their files, and only when the section opens", async () => {
    mount(<ManagedTitlePage kind="series" id="series-harbour" />);
    await screen.findByRole("textbox", { name: "Title" });
    go("Artwork"); go("Monitoring and quality");
    expect(api.managedEpisodeFiles).not.toHaveBeenCalled();
    expect(within(screen.getByRole("navigation", { name: "Title sections" })).queryByRole("button", { name: "Files" })).toBeNull();
    go("Episodes and files");
    expect(await screen.findByRole("group", { name: "File Harbour Lights S01E01.mkv" })).toBeTruthy();
    expect(within(row("S01E01")).getByText("Story S01E01")).toBeTruthy();
    expect(screen.getAllByRole("group", { name: /^File Harbour/ })).toHaveLength(25);
    expect(vi.mocked(api.managedEpisodeFiles).mock.calls).toEqual([["series-harbour", expect.objectContaining({ page: 1, pageSize: 25 }), expect.anything()]]);
    // The match reads the library files only when the person opens it.
    expect(api.catalogPage).not.toHaveBeenCalled();
    expect(api.managedEpisodes).not.toHaveBeenCalled();
    expect(api.managedFiles).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Match a library file" }));
    await waitFor(() => expect(api.catalogPage).toHaveBeenCalledTimes(1));
    expect(api.managedMediaDetail).not.toHaveBeenCalled();
  });

  it("keep their page and the unsaved edits while the person looks elsewhere", async () => {
    vi.spyOn(api, "updateManagedMedia").mockResolvedValue({ updated: true } as never);
    mount(<ManagedTitlePage kind="series" id="series-harbour" />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Title" }), { target: { value: "Harbour Nights" } });
    go("Episodes and files");
    await screen.findByRole("group", { name: "File Harbour Lights S01E01.mkv" });
    expect(screen.getByText("You have unsaved changes.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("group", { name: "File Harbour Lights S02E06.mkv" });
    go("Details");
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Harbour Nights");
    go("Episodes and files");
    expect(screen.getByRole("group", { name: "File Harbour Lights S02E06.mkv" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updateManagedMedia).toHaveBeenCalledWith("series", "series-harbour", expect.objectContaining({ title: "Harbour Nights" })));
  });

  it("send the choice for specials only when the person changes it", async () => {
    const update = vi.spyOn(api, "updateManagedMedia").mockResolvedValue({ updated: true } as never);
    mount(<ManagedTitlePage kind="series" id="series-harbour" />);
    const save = async (label: string, value: string) => {
      fireEvent.change(await screen.findByLabelText(label), { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(screen.getByText("All changes saved.")).toBeTruthy());
      return update.mock.lastCall![2];
    };
    expect((await screen.findByLabelText("Specials") as HTMLSelectElement).value).toBe("no");
    expect(await save("Quality profile", "uhd")).not.toHaveProperty("searchSpecials");
    expect(await save("Specials", "yes")).toMatchObject({ searchSpecials: true, monitorMode: "future" });
  });

  it("say what failed and try again", async () => {
    vi.mocked(api.managedEpisodeFiles).mockRejectedValueOnce(new Error("The library is busy."));
    mount(<ManagedTitlePage kind="series" id="series-harbour" section="files" />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The library is busy.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("group", { name: "File Harbour Lights S01E01.mkv" })).toBeTruthy();
  });

  it("follow a link to another section of the open title", async () => {
    mount(<ManagedTitlePage kind="series" id="series-harbour" />);
    await screen.findByRole("textbox", { name: "Title" });
    window.location.hash = "/admin/media/managed/series/series-harbour?section=episodes";
    expect(await screen.findByText("Story S01E01")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Episodes and files" }).getAttribute("aria-current")).toBe("location");
    window.location.hash = "/admin/media/managed/series/series-harbour";
    expect(await screen.findByRole("textbox", { name: "Title" })).toBeTruthy();
  });

  it("offer every episode after a file name gave one, also a number that the series does not list", async () => {
    vi.mocked(api.catalogPage).mockResolvedValue({ items: ["S02E03", "S99E01"].map(key => ({ fileId: key, libraryId: "tv", itemKey: `existing:${key}`, path: `/media/tv/Harbour ${key}.mkv`, quality: "1080p" })), page: 1, pageSize: 200, total: 2, totalPages: 1 } as never);
    mount(<ManagedTitlePage kind="series" id="series-harbour" section="files" />);
    fireEvent.click(await screen.findByRole("button", { name: "Match a library file" }));
    await screen.findByRole("option", { name: /Harbour S02E03/ });
    const episode = screen.getByRole("textbox", { name: "Episode" }) as HTMLInputElement;
    for (const [file, label] of [["S02E03", "S02E03 · Story S02E03"], ["S99E01", "Another number…"]] as const) {
      fireEvent.change(screen.getByLabelText("Catalog file"), { target: { value: file } });
      await waitFor(() => expect(episode.value).toBe(label));
      fireEvent.click(episode);
      expect(await screen.findByRole("option", { name: "S01E01 · Story S01E01" })).toBeTruthy();
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(screen.getByRole("option", { name: "S01E01 · Story S01E01" })).toBeTruthy();
      fireEvent.keyDown(episode, { key: "Escape" });
    }
    expect(vi.mocked(api.managedEpisodes).mock.calls.map(([, query]) => query.search).filter(Boolean)).toEqual([]);
  });

  it("show the files or the missing file of each episode, and each file that has no listed episode", async () => {
    const file = (key: string, name: string, more: object = {}) => ({ fileId: name, libraryId: "tv", itemKey: `series-harbour:${key}`, path: `/media/tv/${name}.mkv`, quality: "1080p", ...more });
    serve({ item: { ...series.item, episodes: [{ episodeKey: "S00E01", title: "Making of", airDate: "2019-01-01" }, { episodeKey: "S01E01", title: "Arrival", airDate: "2020-01-01" }, { episodeKey: "S01E02", title: "Departure", airDate: "2020-01-08" },
      { episodeKey: "S01E03", title: "Lost at sea", airDate: "2020-01-15" }, { episodeKey: "S02E01", title: "Return", airDate: "2999-01-01" }] },
      files: [file("S00E01", "Extra"), file("S01E01-E02", "Double"), file("S01E01", "Arrival 4K", { quality: "2160p", videoCodec: "hevc", libraryId: "films" }), file("S09E09", "Stray"), file("S08E01-E02", "Stray pair")] } as unknown as ManagedMediaDetail);
    mount(<ManagedTitlePage kind="series" id="series-harbour" section="episodes" />);
    await screen.findByText("Arrival");
    const names = (key: string) => within(row(key)).getAllByRole("group").map(name => name.textContent);
    expect(names("S00E01")).toEqual(["Extra.mkv"]);
    expect(names("S01E01")).toEqual(["Double.mkv", "Arrival 4K.mkv"]);
    expect(names("S01E02")).toEqual(["Double.mkv"]);
    expect(within(row("S01E01")).getByText(/Also holds S01E02/)).toBeTruthy();
    // Another library than the one of the title is named.
    await waitFor(() => expect(within(row("S01E01")).getByText("films")).toBeTruthy());
    const lost = screen.getByText("Lost at sea").closest<HTMLElement>("[role=listitem]")!;
    expect(within(lost).getByText("Missing")).toBeTruthy();
    expect(within(lost).getByRole("link", { name: "Search releases" }).getAttribute("href")).toBe("#/admin/media/releases/series/series-harbour/S01E03");
    expect(within(screen.getByText("Return").closest<HTMLElement>("[role=listitem]")!).getByText("Not aired yet")).toBeTruthy();
    expect(names("S08E01-E02")).toEqual(["Stray pair.mkv"]);
    expect(within(row("S08E01-E02")).queryByText(/Also holds/)).toBeNull();
    expect(names("S09E09")).toEqual(["Stray.mkv"]);
    expect(within(row("S09E09")).getByText("Episode not in the series list")).toBeTruthy();
    expect(within(row("S09E09")).queryByRole("link")).toBeNull();
  });

  it("keep Files for a film, with the match open", async () => {
    serve({ item: { id: "movie-one", kind: "movie", title: "One", monitored: true, destinationLibraryId: "films", episodes: [] }, files: [] } as unknown as ManagedMediaDetail);
    mount(<ManagedTitlePage kind="movie" id="movie-one" />);
    await screen.findByRole("textbox", { name: "Title" });
    expect(within(screen.getByRole("navigation", { name: "Title sections" })).queryByRole("button", { name: /Episodes/ })).toBeNull();
    go("Files");
    expect(await screen.findByRole("combobox", { name: "Catalog file" })).toBeTruthy();
    expect(api.managedEpisodeFiles).not.toHaveBeenCalled();
  });
});

it("does not offer a move to a version that has a file on another page", async () => {
  const file = (fileId: string, versionId: string) => ({ fileId, libraryId: "films", itemKey: "movie-two", versionId, path: `/media/films/${fileId}.mkv`, quality: "1080p" });
  const movie = { item: { id: "movie-two", kind: "movie", title: "Two Copies", monitored: true, destinationLibraryId: "films", wantedVersionProfileIds: ["default", "four-k"], episodes: [] },
    files: [...Array.from({ length: 25 }, (_, index) => file(`copy-${pad(index)}`, "default")), file("late", "four-k")] } as unknown as ManagedMediaDetail;
  serve(movie);
  const page = mount(<ManagedTitlePage kind="movie" id="movie-two" section="files" />);
  await screen.findByRole("group", { name: "File copy-00.mkv" });
  await screen.findByRole("option", { name: "4K" });
  expect(screen.queryByRole("group", { name: "File late.mkv" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Move to version" })).toBeNull();
  page.unmount();
  serve({ ...movie, files: movie.files.slice(0, 25) });
  mount(<ManagedTitlePage kind="movie" id="movie-two" section="files" />);
  expect((await screen.findAllByRole("button", { name: "Move to version" })).length).toBe(25);
});
