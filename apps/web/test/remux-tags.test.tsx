import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type DownloadJob, type LibraryItem, type ManagedRelease } from "../src/api";
import { QueueView } from "../src/admin/views";
import { mediaSource, remuxColumn, remuxFilter } from "../src/components/RemuxTag";
import { CatalogPage } from "../src/pages/ProductPages";
import { remuxVersion } from "../src/player/versions";
import { DuplicateCompare } from "../src/shell/DuplicateCompare";
import { ManagedTitlePage } from "../src/shell/ManagedTitlePage";
import { filesOf, summaryOf } from "./managed-title-answers";
import { MatchingPage } from "../src/shell/MatchingPage";
import { ManagedTitlesControl } from "../src/shell/OperationsViews";
import { ReleaseSearchPage } from "../src/shell/ReleaseSearchPage";

const mount = (component: React.ReactNode) => render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>{component}</QueryClientProvider></MantineProvider>);
const movie = { id: "movie-fixture", kind: "movie" as const, title: "Fixture movie", monitored: true };
const release = (releaseId: string, title: string, extra: Partial<ManagedRelease> = {}): ManagedRelease => ({
  releaseId, title, kind: "nzb", sizeBytes: 1024 ** 3, publishedAt: "2026-10-27T00:00:00Z", indexerId: "indexer", quality: "2160p", accepted: true, reasons: [], rank: 0, ...extra,
});
const file = (fileId: string, extra: object = {}) => ({ fileId, libraryId: "movies", itemKey: movie.id, path: `/movies/${fileId}.mkv`, quality: "2160p", videoCodec: "hevc", ...extra });
const job = (jobId: string, title: string, extra: Partial<DownloadJob> = {}) => ({ jobId, itemKey: movie.id, title, source: "usenet", enginePluginId: "e", state: "completed", progressPercent: 100, sizeBytes: 1, receivedBytes: 1,
  etaAt: null, warnings: [], retryCount: 0, priority: 0, failureReason: null, removed: false, importHandoffPath: null, correlationId: null, createdAt: "", updatedAt: "",
  media: { title: "Fixture movie", kind: "movie", quality: "2160p" }, ...extra }) as unknown as DownloadJob;
const remuxTags = (node: HTMLElement) => node.querySelectorAll("[data-kind=remux]").length;
const CHIP = "Filter Release type: Blu-ray Remux";
const catalog = (items: object[]) => ({ items, total: items.length, page: 1, pageSize: 25, totalPages: 1 }) as never;
/** Opens the filters of a list and picks Blu-ray Remux. */
async function pickRemux(grid: HTMLElement, filter = "Release type") {
  fireEvent.click(within(grid).getByRole("button", { name: /^Filters/ }));
  fireEvent.click(within(grid).getByRole("textbox", { name: filter }));
  fireEvent.click(await screen.findByRole("option", { name: "Blu-ray Remux" }));
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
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
  vi.spyOn(api, "catalogPage").mockResolvedValue(catalog([]));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Blu-ray Remux values", () => {
  it("takes the label from the server only", () => {
    expect(mediaSource({ title: "Film.2026.2160p.BluRay.REMUX-GRP", bluRayRemux: true })).toBe("Blu-ray Remux");
    expect(mediaSource({ title: "Film.2026.2160p.BluRay.REMUX-GRP" })).toBe("Remux");
    expect(mediaSource({ title: "Film.2026.2160p.WEB-DL.REMUX-GRP", bluRayRemux: false })).toBe("Remux");
    expect(mediaSource({ title: "Film 2026" })).toBeNull();
    expect(remuxVersion(undefined)).toBe(false);
    expect(remuxVersion({ id: "v", fileId: "f", profileName: "4K", quality: "2160p", directPlay: true })).toBe(false);
  });

  it("offers the filter and the column only for a list with a remux", () => {
    expect(remuxFilter(undefined)).toEqual([]);
    expect(remuxFilter([])).toEqual([]);
    expect(remuxFilter(["true"])[0]?.options).toEqual([{ value: "true", label: "Blu-ray Remux" }]);
    expect(remuxColumn(false)).toEqual([]);
    expect(remuxColumn(true)).toHaveLength(1);
  });
});

describe("Blu-ray Remux tags and filters", () => {
  it("names the source of a release, filters by it and tags the current copy", async () => {
    vi.mocked(api.managedMediaDetail).mockResolvedValue({ item: { ...movie, episodes: [] }, files: [file("current", { bluRayRemux: true })] });
    vi.spyOn(api, "managedReleases").mockResolvedValue({ item: { ...movie, itemKey: movie.id }, failures: [], releases: [
      release("a", "Fixture.Movie.2026.2160p.BluRay.REMUX.HEVC-GRP", { bluRayRemux: true, videoCodec: "hevc" }),
      release("b", "Fixture.Movie.2026.2160p.BluRay.x265-GRP"),
      release("c", "Fixture.Movie.2026.2160p.WEB-DL.REMUX-GRP"),
    ] });
    mount(<ReleaseSearchPage target={{ kind: "movie", id: movie.id }} />);
    const grid = await screen.findByTestId("releases-grid");
    await within(grid).findByText("Fixture.Movie.2026.2160p.WEB-DL.REMUX-GRP");
    // One tag in the summary line and one beside the file name.
    expect(remuxTags(screen.getByRole("region", { name: "Current copy" }))).toBeGreaterThan(0);
    expect(within(grid).getAllByRole("button", { name: /^Filter Source/ }).map(button => button.textContent)).toEqual(["Blu-ray Remux", "Blu-ray", "Remux"]);
    await pickRemux(grid, "Source");
    await waitFor(() => expect(within(grid).queryByText("Fixture.Movie.2026.2160p.BluRay.x265-GRP")).toBeNull());
    expect(within(grid).queryByText("Fixture.Movie.2026.2160p.WEB-DL.REMUX-GRP")).toBeNull();
    expect(within(grid).getByText("Fixture.Movie.2026.2160p.BluRay.REMUX.HEVC-GRP")).toBeTruthy();
    expect(within(grid).getByRole("button", { name: "Filter Codec: HEVC" })).toBeTruthy();
  });

  it("asks the server for managed titles with a remux", async () => {
    vi.mocked(api.managedMediaPage).mockResolvedValue({ items: [{ ...movie, localFileCount: 1, fileQualities: ["2160p"], videoCodecs: ["hevc"], bluRayRemux: true }], total: 1, tags: [], facets: { videoCodec: ["hevc"], bluRayRemux: ["true"] } });
    const { unmount } = mount(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    await within(grid).findByRole("button", { name: CHIP });
    await pickRemux(grid);
    await waitFor(() => expect(vi.mocked(api.managedMediaPage).mock.calls.at(-1)?.[0].filters).toEqual({ bluRayRemux: "true" }));
    expect(within(grid).getByRole("button", { name: "Remove Release type: Blu-ray Remux filter" })).toBeTruthy();
    unmount();
    vi.mocked(api.managedMediaPage).mockResolvedValue({ items: [movie], total: 1, tags: [], facets: {} });
    mount(<ManagedTitlesControl mode="managed" />);
    const plain = await screen.findByTestId("managed-titles-grid");
    await within(plain).findByText("Fixture movie");
    fireEvent.click(within(plain).getByRole("button", { name: /^Filters/ }));
    expect(within(plain).queryByRole("textbox", { name: "Release type" })).toBeNull();
  });

  it("tags the title page and only the file with the label", async () => {
    vi.mocked(api.managedMediaDetail).mockResolvedValue({ item: { ...movie, episodes: [] }, files: [file("labelled", { bluRayRemux: true }), file("REMUX in the name only")] });
    mount(<ManagedTitlePage kind="movie" id={movie.id} section="files" />);
    expect(remuxTags(await screen.findByLabelText("Status and quality"))).toBe(1);
    expect(remuxTags((await screen.findByRole("group", { name: "File labelled.mkv" })).closest("tr")!)).toBe(1);
    expect(remuxTags(screen.getByRole("group", { name: "File REMUX in the name only.mkv" }).closest("tr")!)).toBe(0);
  });

  it("asks the server for library files with a remux", async () => {
    vi.mocked(api.catalogPage).mockResolvedValue(catalog([file("f1", { bluRayRemux: true, method: "existing", importedAt: "2026-10-27T00:00:00Z", matched: true })]));
    mount(<MatchingPage />);
    const grid = await screen.findByTestId("local-files-grid");
    await within(grid).findByRole("button", { name: CHIP });
    expect(vi.mocked(api.catalogPage).mock.calls.some(([options]) => options?.bluRayRemux)).toBe(false);
    await pickRemux(grid);
    await waitFor(() => expect(vi.mocked(api.catalogPage).mock.calls.some(([options]) => options?.bluRayRemux === true)).toBe(true));
  });

  it("sends bluRayRemux=true to the file list, and nothing without the filter", async () => {
    vi.mocked(api.catalogPage).mockRestore();
    const fetched = vi.fn(async (_url: string) => new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 25, totalPages: 1 }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetched);
    await api.catalogPage({ page: 1, bluRayRemux: true });
    await api.catalogPage({ page: 1, bluRayRemux: false });
    expect(String(fetched.mock.calls[0]?.[0])).toContain("bluRayRemux=true");
    expect(String(fetched.mock.calls[1]?.[0])).not.toContain("bluRayRemux");
  });

  it("tags a labelled download and filters the queue", async () => {
    const queue = vi.spyOn(api, "queue").mockResolvedValue({ jobs: [job("j1", "Fixture.Movie.2026.2160p.BluRay.REMUX.HEVC-GRP", { bluRayRemux: true }), job("j2", "Fixture.Movie.2026.2160p.REMUX-GRP")], total: 2, facets: { state: ["completed"], source: ["usenet"], bluRayRemux: ["true"] } });
    mount(<QueueView adminId={null} />);
    const grid = await screen.findByTestId("queue-grid");
    expect(remuxTags(grid)).toBe(1);
    await pickRemux(grid);
    await waitFor(() => expect(queue.mock.calls.at(-1)?.[1]?.filters).toEqual({ bluRayRemux: "true" }));
  });

  it("shows the difference between two duplicate files", async () => {
    vi.spyOn(api, "previewDuplicateRemoval").mockResolvedValue({ remove: { ...file("f1", { videoCodec: "h264" }), sizeBytes: 1 }, keep: { ...file("f2", { bluRayRemux: true }), sizeBytes: 2 }, reason: "item", token: "t" } as never);
    mount(<DuplicateCompare fileId="f1" onRecycled={() => {}} onCancel={() => {}} />);
    await screen.findAllByRole("radio");
    expect(screen.getByText("H.264")).toBeTruthy();
    expect(screen.getByText("HEVC")).toBeTruthy();
    expect(screen.getAllByText("Release type")).toHaveLength(2);
    expect(screen.getByText("Blu-ray Remux")).toBeTruthy();
    expect(screen.getByText("No label")).toBeTruthy();
  });

  it("filters Media by the label", async () => {
    const item = { fileId: "f1", itemKey: movie.id, title: "Fixture movie", kind: "movie", libraryId: "movies", videoCodec: "hevc", bluRayRemux: true } as LibraryItem;
    const page = vi.spyOn(api, "browsePage").mockResolvedValue({ items: [item], total: 1, facets: { bluRayRemux: ["true"] } } as never);
    mount(<CatalogPage kindFilter="movie" heading="Movies" onWatch={() => {}} />);
    const grid = await screen.findByTestId("catalog-movie-grid");
    await within(grid).findByRole("button", { name: CHIP });
    await pickRemux(grid);
    await waitFor(() => expect(JSON.stringify(page.mock.calls.at(-1))).toContain('"bluRayRemux":"true"'));
  });
});
