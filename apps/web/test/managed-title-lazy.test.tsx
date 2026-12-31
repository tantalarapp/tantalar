import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type ManagedMediaDetail } from "../src/api";
import { ManagedTitlePage } from "../src/shell/ManagedTitlePage";
import { episodesOf, filesOf, summaryOf } from "./managed-title-answers";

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

describe("the lists of the title page", () => {
  it("load one page each, and only when their section opens", async () => {
    mount(<ManagedTitlePage kind="series" id="series-harbour" />);
    await screen.findByRole("textbox", { name: "Title" });
    go("Artwork"); go("Monitoring and quality");
    expect(api.managedFiles).not.toHaveBeenCalled();
    expect(api.managedEpisodes).not.toHaveBeenCalled();
    expect(api.catalogPage).not.toHaveBeenCalled();
    go("Files");
    expect(await screen.findByRole("group", { name: "File Harbour Lights S01E01.mkv" })).toBeTruthy();
    expect(screen.getAllByRole("group", { name: /^File Harbour/ })).toHaveLength(25);
    expect(vi.mocked(api.managedFiles).mock.calls[0]![2]).toMatchObject({ page: 1, pageSize: 25 });
    expect(api.managedEpisodes).not.toHaveBeenCalled();
    go("Episodes");
    expect(await screen.findByText("Story S01E01")).toBeTruthy();
    expect(api.managedEpisodes).toHaveBeenCalledTimes(1);
    expect(api.managedFiles).toHaveBeenCalledTimes(1);
    expect(api.managedMediaDetail).not.toHaveBeenCalled();
  });

  it("keep their page and the unsaved edits while the person looks elsewhere", async () => {
    vi.spyOn(api, "updateManagedMedia").mockResolvedValue({ updated: true } as never);
    mount(<ManagedTitlePage kind="series" id="series-harbour" />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Title" }), { target: { value: "Harbour Nights" } });
    go("Files");
    await screen.findByRole("group", { name: "File Harbour Lights S01E01.mkv" });
    expect(screen.getByText("You have unsaved changes.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("group", { name: "File Harbour Lights S02E06.mkv" });
    go("Details");
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Harbour Nights");
    go("Files");
    expect(screen.getByRole("group", { name: "File Harbour Lights S02E06.mkv" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updateManagedMedia).toHaveBeenCalledWith("series", "series-harbour", expect.objectContaining({ title: "Harbour Nights" })));
  });

  it("say what failed and try again", async () => {
    vi.mocked(api.managedFiles).mockRejectedValueOnce(new Error("The library is busy."));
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
    expect(screen.getByRole("button", { name: "Episodes" }).getAttribute("aria-current")).toBe("location");
    window.location.hash = "/admin/media/managed/series/series-harbour";
    expect(await screen.findByRole("textbox", { name: "Title" })).toBeTruthy();
  });

  it("offer every episode after a file name gave one, also a number that the series does not list", async () => {
    vi.mocked(api.catalogPage).mockResolvedValue({ items: ["S02E03", "S99E01"].map(key => ({ fileId: key, libraryId: "tv", itemKey: `existing:${key}`, path: `/media/tv/Harbour ${key}.mkv`, quality: "1080p" })), page: 1, pageSize: 200, total: 2, totalPages: 1 } as never);
    mount(<ManagedTitlePage kind="series" id="series-harbour" section="files" />);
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

  it("keep a cell for a codec that is not known, so the names stay in one column", async () => {
    mount(<ManagedTitlePage kind="series" id="series-harbour" section="files" />);
    const cells = (name: string) => screen.getByRole("group", { name }).closest("tr")!.querySelectorAll("td").length;
    await screen.findByRole("group", { name: "File Harbour Lights S01E01.mkv" });
    expect(cells("File Harbour Lights S01E01.mkv")).toBe(cells("File Harbour Lights S01E02.mkv"));
    expect(screen.getAllByText("Codec not known").length).toBeGreaterThan(0);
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
