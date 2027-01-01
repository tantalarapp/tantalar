import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type DownloadJob, type ManagedRelease } from "../src/api";
import { QueueView } from "../src/admin/views";
import { CodecTag, codecFilter, releaseCodec, titleCodecs, versionDetail, videoPlan } from "../src/components/CodecTag";
import { codecLabel, codecName } from "../src/state-label";
import { namesCodec } from "../src/player/versions";
import { DuplicateCompare } from "../src/shell/DuplicateCompare";
import { ManagedTitlesControl } from "../src/shell/OperationsViews";
import { MatchingPage } from "../src/shell/MatchingPage";
import { ManagedTitlePage } from "../src/shell/ManagedTitlePage";
import { filesOf, summaryOf } from "./managed-title-answers";
import { ReleaseSearchPage } from "../src/shell/ReleaseSearchPage";

const mount = (component: React.ReactNode) => render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>{component}</QueryClientProvider></MantineProvider>);
const movie = { id: "movie-fixture", kind: "movie" as const, title: "Fixture movie", monitored: true };
const release = (releaseId: string, title: string, extra: Partial<ManagedRelease> = {}): ManagedRelease => ({
  releaseId, title, kind: "nzb", sizeBytes: 1024 ** 3, publishedAt: "2026-10-27T00:00:00Z", indexerId: "indexer", quality: "1080p", accepted: true, reasons: [], rank: 0, ...extra,
});
const tagsIn = (node: HTMLElement) => [...node.querySelectorAll("[data-kind=codec]")].map(tag => tag.textContent);
/** Opens the filters of a list and picks one codec. */
async function pickCodec(grid: HTMLElement, name: string) {
  fireEvent.click(within(grid).getByRole("button", { name: /^Filters/ }));
  fireEvent.click(within(grid).getByRole("textbox", { name: "Codec" }));
  fireEvent.click(await screen.findByRole("option", { name }));
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [] });
  vi.spyOn(api, "indexers").mockResolvedValue({ indexers: [] });
  vi.spyOn(api, "versionProfiles").mockResolvedValue({ profiles: [{ id: "default", name: "Default", qualityProfile: null }] });
  vi.spyOn(api, "managedMedia").mockResolvedValue({ items: [movie] });
  vi.spyOn(api, "managedMediaPage").mockResolvedValue({ items: [movie], total: 1, tags: [], facets: {} });
  vi.spyOn(api, "managedMediaDetail").mockResolvedValue({ item: { ...movie, episodes: [] }, files: [] });
  vi.spyOn(api, "managedMediaSummary").mockImplementation(async (kind, id) => summaryOf(await api.managedMediaDetail(kind, id)));
  vi.spyOn(api, "managedFiles").mockImplementation(async (kind, id, query) => filesOf(await api.managedMediaDetail(kind, id), query));
  vi.spyOn(api, "catalogPage").mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25, totalPages: 1 });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("codec values", () => {
  it("reads a release name only when the server names no codec", () => {
    expect(releaseCodec({ title: "Film.2026.1080p.x265-GRP", videoCodec: "h264" })).toBe("h264");
    expect(releaseCodec({ title: "Film.2026.1080p.x265-GRP" })).toBe("hevc");
    expect(releaseCodec({ title: "Film 2026 1080p" })).toBeUndefined();
  });

  it("lists each known codec of a title one time", () => {
    expect(titleCodecs({ videoCodecs: ["hevc", "h264", "hevc", "unknown"] })).toEqual(["h264", "hevc"]);
    expect(titleCodecs({ videoCodec: "av1" })).toEqual(["av1"]);
    expect(titleCodecs({})).toEqual([]);
    expect(codecFilter(["hevc", "h264"])[0]?.options.map(option => option.label)).toEqual(["H.264 (AVC)", "HEVC (H.265)"]);
    expect(codecFilter(["unknown"])).toEqual([]);
    expect(codecFilter(undefined)).toEqual([]);
  });

  it("gives each spelling of a codec one name", () => {
    for (const value of ["hevc", "HEVC", "h265", "H.265", "x265", "hvc1", "hev1"]) expect(codecLabel(value)).toBe("HEVC");
    for (const value of ["h264", "H.264", "x264", "AVC", "avc1"]) expect(codecLabel(value)).toBe("H.264");
    expect(["AV1", "av01", "vp09", "vp8"].map(codecLabel)).toEqual(["AV1", "AV1", "VP9", "VP8"]);
    for (const value of ["unknown", "mpeg2video", "h264_nvenc", "constructor", "", undefined, null]) expect(codecName(value)).toBeUndefined();
    expect(titleCodecs({ videoCodecs: ["x265", "hevc", "AVC"] })).toEqual(["AVC", "x265"]);
    // A filter sends the value of the server, not the name on the screen.
    expect(codecFilter(["x265"])[0]?.options).toEqual([{ value: "x265", label: "HEVC (H.265)" }]);
  });

  it("gives a codec the same colour key for each spelling and in a playback plan", () => {
    const { container } = mount(<><CodecTag value="x265" /><CodecTag value="hevc" /><CodecTag value="unknown" />{videoPlan("hevc to H.264 (h264_nvenc)")}</>);
    const tags = [...container.querySelectorAll("[data-codec]")];
    expect(tags.map(tag => [tag.getAttribute("data-codec"), tag.textContent])).toEqual([["hevc", "HEVC"], ["hevc", "HEVC"], ["hevc", "HEVC"], ["h264", "H.264"]]);
    expect(container.textContent).toContain("HEVC to H.264 (h264_nvenc)");
  });

  it("tags only the format in the detail of a version, not a folder with the name of a codec", () => {
    const { container } = mount(<>{versionDetail("MKV · HEVC · HDR · x264")}</>);
    expect(container.textContent).toContain("MKV · HEVC · HDR · x264");
    expect(tagsIn(container)).toEqual(["HEVC"]);
    cleanup();
    expect(tagsIn(mount(<>{versionDetail("MKV · x265")}</>).container)).toEqual([]);
  });

  it("knows when the detail of a version names the codec already", () => {
    expect(namesCodec({ videoCodec: "h264", detail: "MKV · H264 · Extended" })).toBe(true);
    expect(namesCodec({ videoCodec: "h264", detail: "Extended" })).toBe(false);
    expect(namesCodec({ videoCodec: "h264" })).toBe(false);
  });
});

describe("codec tags and filters", () => {
  it("tags the current copy and filters the releases", async () => {
    vi.mocked(api.managedMediaDetail).mockResolvedValue({ item: { ...movie, episodes: [] }, files: [
      { fileId: "f1", libraryId: "movies", itemKey: movie.id, path: "/movies/Fixture.x265.mkv", quality: "1080p", videoCodec: "h264" },
    ] });
    vi.spyOn(api, "managedReleases").mockResolvedValue({ item: { ...movie, itemKey: movie.id }, failures: [], releases: [
      release("a", "Fixture.Movie.2026.1080p.WEB-DL.H.265-GRP"),
      release("b", "Fixture.Movie.2026.1080p.WEB-DL-GRP", { videoCodec: "h264" }),
      release("c", "Fixture.Movie.2026.1080p.WEB-DL-NONE"),
    ] });
    mount(<ReleaseSearchPage target={{ kind: "movie", id: movie.id }} />);
    const grid = await screen.findByTestId("releases-grid");
    await within(grid).findByText("Fixture.Movie.2026.1080p.WEB-DL-NONE");
    expect(tagsIn(screen.getByRole("region", { name: "Current copy" }))[0]).toBe("H.264");
    expect(within(grid).getAllByRole("button", { name: /^Filter Codec/ }).map(button => button.textContent)).toEqual(["HEVC", "H.264"]);
    await pickCodec(grid, "HEVC (H.265)");
    await waitFor(() => expect(within(grid).queryByText("Fixture.Movie.2026.1080p.WEB-DL-NONE")).toBeNull());
    expect(within(grid).getByText("Fixture.Movie.2026.1080p.WEB-DL.H.265-GRP")).toBeTruthy();
    expect(within(grid).queryByText("Fixture.Movie.2026.1080p.WEB-DL-GRP")).toBeNull();
  });

  it("asks the server for managed titles of one codec, only when the server names codecs", async () => {
    vi.mocked(api.managedMediaPage).mockResolvedValue({ items: [{ ...movie, localFileCount: 2, fileQualities: ["1080p"], videoCodecs: ["h264", "hevc"] }], total: 1, tags: [], facets: { videoCodec: ["h264", "hevc"] } });
    const { unmount } = mount(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    expect((await within(grid).findByRole("button", { name: "Filter Codec: HEVC" })).getAttribute("data-codec")).toBe("hevc");
    await pickCodec(grid, "H.264 (AVC)");
    expect(within(grid).getByRole("button", { name: "Remove Codec: H.264 filter" }).getAttribute("data-codec")).toBe("h264");
    await waitFor(() => expect(vi.mocked(api.managedMediaPage).mock.calls.at(-1)?.[0].filters).toEqual({ videoCodec: "h264" }));
    unmount();
    vi.mocked(api.managedMediaPage).mockResolvedValue({ items: [movie], total: 1, tags: [], facets: {} });
    mount(<ManagedTitlesControl mode="managed" />);
    const plain = await screen.findByTestId("managed-titles-grid");
    await within(plain).findByText("Fixture movie");
    fireEvent.click(within(plain).getByRole("button", { name: /^Filters/ }));
    expect(within(plain).queryByRole("textbox", { name: "Codec" })).toBeNull();
  });

  it("asks the server for library files of one codec", async () => {
    vi.mocked(api.catalogPage).mockResolvedValue({ items: [
      { fileId: "f1", libraryId: "movies", itemKey: "a", path: "/movies/Fixture (2026).mkv", quality: "1080p", videoCodec: "hevc", method: "existing", importedAt: "2026-10-27T00:00:00Z", matched: true },
    ], total: 1, page: 1, pageSize: 25, totalPages: 1 });
    mount(<MatchingPage />);
    const grid = await screen.findByTestId("local-files-grid");
    await within(grid).findByRole("button", { name: "Filter Codec: HEVC" });
    fireEvent.click(within(grid).getByRole("button", { name: "Small tiles layout" }));
    expect(within(grid).getByText("Matched")).toBeTruthy();
    expect(within(grid).getByText("1080p")).toBeTruthy();
    expect(within(grid).getByRole("button", { name: "Filter Codec: HEVC" })).toBeTruthy();
    await pickCodec(grid, "HEVC (H.265)");
    await waitFor(() => expect(vi.mocked(api.catalogPage).mock.calls.some(([options]) => options?.videoCodec === "hevc")).toBe(true));
  });

  it("gives the codec of a download its own column and filters the queue", async () => {
    const job = { jobId: "j1", itemKey: movie.id, title: "Fixture.Movie.2026.1080p.BluRay.x264-GRP", source: "usenet", enginePluginId: "e", state: "completed", progressPercent: 100, sizeBytes: 1, receivedBytes: 1,
      etaAt: null, warnings: [], retryCount: 0, priority: 0, failureReason: null, removed: false, importHandoffPath: null, correlationId: null, createdAt: "", updatedAt: "",
      media: { title: "Fixture movie", kind: "movie", quality: "1080p" } } as unknown as DownloadJob;
    const episode = { ...job, jobId: "j2", title: "Fixture.Series.S01E04.1080p.WEB-GRP", media: { title: "Fixture series", kind: "series", quality: "1080p", year: 2020, episode: "S01E04" } } as DownloadJob;
    const queue = vi.spyOn(api, "queue").mockResolvedValue({ jobs: [job, episode], total: 2, facets: { state: ["completed"], source: ["usenet"], videoCodec: ["h264"] } });
    mount(<QueueView adminId={null} />);
    const grid = await screen.findByTestId("queue-grid");
    const column = within(grid).getAllByRole("columnheader").findIndex(header => header.textContent === "Codec");
    const cells = (title: string) => within(within(grid).getByText(title).closest("tr")!).getAllByRole("cell");
    expect(within(cells("Fixture movie")[column]!).getByRole("button", { name: "Filter Codec: H.264" }).dataset.codec).toBe("h264");
    // The title does not repeat the codec. A download without a known codec has no tag, and an episode keeps its number.
    expect(within(grid).getAllByText("H.264")).toHaveLength(1);
    expect(cells("Fixture series")[column]!.textContent).toBe("—");
    expect(within(grid).getByText("2020 · Series · S01E04")).toBeTruthy();
    await pickCodec(grid, "H.264 (AVC)");
    await waitFor(() => expect(queue.mock.calls.at(-1)?.[1]?.filters).toEqual({ videoCodec: "h264" }));
  });

  // The server omits the codec when a probe contradicts the file name, for example AV1 in a file named x265.
  describe("a library file without a codec, whose name says x265", () => {
    const file = { fileId: "f1", libraryId: "movies", itemKey: movie.id, path: "/movies/Fixture.Movie.2026.1080p.x265-GRP.mkv", quality: "1080p" };

    it("has no tag as the current copy or on the title page", async () => {
      vi.mocked(api.managedMediaDetail).mockResolvedValue({ item: { ...movie, episodes: [] }, files: [file] });
      vi.spyOn(api, "managedReleases").mockResolvedValue({ item: { ...movie, itemKey: movie.id }, failures: [], releases: [] });
      const { unmount } = mount(<ReleaseSearchPage target={{ kind: "movie", id: movie.id }} />);
      const copy = await screen.findByRole("region", { name: "Current copy" });
      expect(within(copy).getAllByText("1080p").length).toBeGreaterThan(0);
      expect(tagsIn(copy)).toEqual([]);
      unmount();
      mount(<ManagedTitlePage kind="movie" id={movie.id} section="files" />);
      const page = (await screen.findByRole("heading", { name: "Fixture movie", level: 1 })).closest(".manage-page") as HTMLElement;
      expect(await within(page).findByText("Fixture.Movie.2026.1080p.x265-GRP.mkv")).toBeTruthy();
      expect(tagsIn(page)).toEqual([]);
    });

    it("has no tag in the file list, so the list agrees with its filter", async () => {
      vi.mocked(api.catalogPage).mockResolvedValue({ items: [{ ...file, method: "existing", importedAt: "2026-10-27T00:00:00Z", matched: true }], total: 1, page: 1, pageSize: 25, totalPages: 1 });
      mount(<MatchingPage />);
      const grid = await screen.findByTestId("local-files-grid");
      await within(grid).findByText(file.path);
      expect(within(grid).queryByRole("button", { name: /^Filter Codec/ })).toBeNull();
    });

    it("tags the codec of each file in a duplicate comparison", async () => {
      vi.spyOn(api, "previewDuplicateRemoval").mockResolvedValue({ remove: { ...file, videoCodec: "h264", sizeBytes: 1 }, keep: { ...file, fileId: "f2", videoCodec: "hevc", sizeBytes: 2 }, reason: "item", token: "t" } as never);
      const { container } = mount(<DuplicateCompare fileId="f1" onRecycled={() => {}} onCancel={() => {}} />);
      await screen.findAllByRole("radio");
      expect(tagsIn(container).sort()).toEqual(["H.264", "HEVC"]);
    });

    it("has no codec in a duplicate comparison", async () => {
      vi.spyOn(api, "previewDuplicateRemoval").mockResolvedValue({ remove: { ...file, sizeBytes: 1 }, keep: { ...file, fileId: "f2", sizeBytes: 2 }, reason: "item", token: "t" } as never);
      mount(<DuplicateCompare fileId="f1" onRecycled={() => {}} onCancel={() => {}} />);
      await screen.findAllByRole("radio");
      expect(screen.queryByText("Codec")).toBeNull();
    });
  });
});
