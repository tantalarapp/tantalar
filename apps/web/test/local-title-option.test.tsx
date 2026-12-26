import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiMock = vi.hoisted(() => ({
  versionProfiles: vi.fn(),
  managedMedia: vi.fn(),
  searchMedia: vi.fn(),
  addManagedMedia: vi.fn(),
  addLocalTitle: vi.fn(),
  matchManagedMedia: vi.fn(),
  matchManagedEpisode: vi.fn(),
}));
vi.mock("../src/api", () => ({ api: apiMock }));

const { IdentifyFileForm } = await import("../src/shell/IdentifyFile");

// Example: no show matches "Outnumbered/Christmas Special (2009)/Christmas Special (2009).mkv".
const target = { fileId: "outnumbered-file", query: "Christmas Special", kind: "movie" as const, episode: "" };

function mount(onMatched = vi.fn(), onChoose?: () => void) {
  render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <IdentifyFileForm target={target} onMatched={onMatched} onError={vi.fn()} {...(onChoose ? { onChoose } : {})} />
  </QueryClientProvider></MantineProvider>);
  return onMatched;
}
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn().mockImplementation(() => ({
    matches: false, media: "", onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })) });
});
beforeEach(() => {
  apiMock.versionProfiles.mockResolvedValue({ profiles: [] });
  apiMock.managedMedia.mockResolvedValue({ items: [] });
  apiMock.searchMedia.mockRejectedValue(new Error("Metadata search is unavailable."));
  apiMock.matchManagedEpisode.mockResolvedValue({ matched: true, itemKey: 'series-outnumbered:S00E01' });
  apiMock.matchManagedMedia.mockResolvedValue({ matched: true, itemKey: "series-outnumbered:S00E01" });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("local title option", () => {
  it("adds an unmonitored local series with the entered title, year and episode, then matches this file", async () => {
    apiMock.addLocalTitle.mockResolvedValue({ item: { id: "series-outnumbered", kind: "series", title: "Outnumbered", monitored: false }, created: true });
    const onMatched = mount();
    expect(await screen.findByText("Metadata search is unavailable.")).toBeTruthy();
    choose("Media type", "series");
    fireEvent.change(screen.getByLabelText("Episode"), { target: { value: "s00e01" } });
    fireEvent.click(screen.getByRole("button", { name: "Use a local title" }));
    const panel = screen.getByRole("region", { name: "Local title" });
    expect((within(panel).getByLabelText("Title") as HTMLInputElement).value).toBe("Christmas Special");
    fireEvent.change(within(panel).getByLabelText("Title"), { target: { value: "  Outnumbered " } });
    fireEvent.change(within(panel).getByLabelText("Year (optional)"), { target: { value: "2009" } });
    expect(panel.textContent).toContain("Adds only S00E01. The series stays unmonitored.");
    fireEvent.click(within(panel).getByRole("button", { name: "Add and match" }));
    await waitFor(() => expect(onMatched).toHaveBeenCalled());
    expect(apiMock.addLocalTitle).toHaveBeenCalledWith({ kind: "series", title: "Outnumbered", year: 2009, episodeKey: "S00E01" });
    expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-outnumbered", "outnumbered-file", "S00E01");
    expect(onMatched.mock.calls[0]![0]).toMatchObject({ kind: "series", title: "Outnumbered" });
    expect(apiMock.addManagedMedia).not.toHaveBeenCalled();
  });

  it("asks for the episode of a series before it adds anything", async () => {
    mount();
    choose("Media type", "series");
    fireEvent.click(screen.getByRole("button", { name: "Use a local title" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Outnumbered" } });
    fireEvent.click(screen.getByRole("button", { name: "Add and match" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Enter the episode above, for example S00E01.");
    expect(apiMock.addLocalTitle).not.toHaveBeenCalled();
  });

  it("names a managed title of the same name, changes nothing, and matches the file to it on request", async () => {
    apiMock.addLocalTitle.mockRejectedValue(Object.assign(new Error("Outnumbered (2007) is already managed. It was not changed."),
      { status: 409, code: "local_title_exists", item: { id: "series-outnumbered", kind: "series", title: "Outnumbered", year: 2007 } }));
    const onMatched = mount();
    choose("Media type", "series");
    fireEvent.change(screen.getByLabelText("Episode"), { target: { value: "S00E01" } });
    fireEvent.click(screen.getByRole("button", { name: "Use a local title" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Outnumbered" } });
    fireEvent.click(screen.getByRole("button", { name: "Add and match" }));
    const conflict = (await screen.findByRole("button", { name: "Match to Outnumbered" })).closest("[role=alert]") as HTMLElement;
    expect(conflict.textContent).toContain("Outnumbered (2007) is already managed and was not changed.");
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
    fireEvent.click(within(conflict).getByRole("button", { name: "Match to Outnumbered" }));
    await waitFor(() => expect(onMatched).toHaveBeenCalled());
    expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-outnumbered", "outnumbered-file", "S00E01");
  });

  it("uses the managed movie's requested version if Default is unavailable", async () => {
    const item = { id: "movie-home-video-2001", kind: "movie", title: "Home Video", wantedVersionProfileIds: ["extended"] };
    apiMock.addLocalTitle.mockRejectedValueOnce(Object.assign(new Error("exists"), { code: "local_title_exists", item }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Use a local title" }));
    choose("Title", item.title);
    fireEvent.click(screen.getByRole("button", { name: "Add and match" }));
    fireEvent.click(await screen.findByRole("button", { name: "Match to Home Video" }));
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalledWith("movie", item.id, target.fileId, undefined, "extended"));
  });

  it("offers a copy decision when an existing local movie already has a file", async () => {
    const item = { id: "movie-home-video-0", kind: "movie", title: "Home Video" };
    const copy = { sourcePath: "/media/Home Video.mkv", installedPath: "/media/Home Video.mp4", installedFileId: "first" };
    apiMock.addLocalTitle.mockRejectedValueOnce(Object.assign(new Error("exists"), { code: "local_title_exists", item }));
    apiMock.matchManagedMedia.mockRejectedValueOnce(Object.assign(new Error("duplicate"), { code: "movie_copy_conflict", copy }))
      .mockResolvedValueOnce({ matched: true, additionalCopy: true });
    const onMatched = mount();
    fireEvent.click(screen.getByRole("button", { name: "Use a local title" }));
    choose("Title", item.title);
    fireEvent.click(screen.getByRole("button", { name: "Add and match" }));
    fireEvent.click(await screen.findByRole("button", { name: "Match to Home Video" }));
    const keep = await screen.findByRole("button", { name: "Keep both" });
    expect(onMatched).not.toHaveBeenCalled();
    fireEvent.click(keep);
    await waitFor(() => expect(onMatched).toHaveBeenCalledWith(expect.objectContaining({ title: item.title }), { additionalCopy: true }));
    expect(apiMock.matchManagedMedia).toHaveBeenLastCalledWith("movie", item.id, target.fileId, undefined, "default", undefined, undefined, copy);
  });

  it("clears the named title when the media type changes", async () => {
    apiMock.addLocalTitle.mockRejectedValue(Object.assign(new Error("exists"),
      { code: "local_title_exists", item: { id: "movie-outnumbered-0", kind: "movie", title: "Outnumbered" } }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Use a local title" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Outnumbered" } });
    fireEvent.click(screen.getByRole("button", { name: "Add and match" }));
    await screen.findByRole("button", { name: "Match to Outnumbered" });
    choose("Media type", "series");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Match to Outnumbered" })).toBeNull());
  });

  it("locks the search results while the local title saves", async () => {
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "movie", provider: "tmdb", externalId: "1", title: "Christmas Special", year: 2009, overview: "" }] });
    let finish!: (value: unknown) => void;
    apiMock.addLocalTitle.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    apiMock.matchManagedMedia.mockResolvedValue({ matched: true, itemKey: "movie-home-video-0" });
    mount();
    const candidate = await screen.findByRole("button", { name: "Use this movie" });
    await waitFor(() => expect((candidate as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Use a local title" }));
    fireEvent.click(screen.getByRole("button", { name: "Add and match" }));
    await waitFor(() => expect((candidate as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByLabelText("Media type") as HTMLSelectElement).disabled).toBe(true);
    finish({ item: { id: "movie-home-video-0", kind: "movie", title: "Christmas Special", monitored: false }, created: true });
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalledWith("movie", "movie-home-video-0", "outnumbered-file", undefined, "default"));
  });

  it("is not offered for a grouped show", async () => {
    mount(vi.fn(), vi.fn());
    await screen.findByLabelText("Find series");
    expect(screen.queryByRole("button", { name: "Use a local title" })).toBeNull();
  });
});

describe("metadata search in the match form", () => {
  it("searches for a title of one character, but not for an empty one", async () => {
    mount();
    await waitFor(() => expect(apiMock.searchMedia).toHaveBeenCalledTimes(1));
    choose("Find title", "");
    choose("Find title", "M");
    await waitFor(() => expect(apiMock.searchMedia).toHaveBeenLastCalledWith("M", "movie", expect.anything()));
    expect(apiMock.searchMedia).toHaveBeenCalledTimes(2);
  });
});
