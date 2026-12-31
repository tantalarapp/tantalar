import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiMock = vi.hoisted(() => ({
  managedMediaPage: vi.fn(),
  catalogPage: vi.fn(),
  searchMedia: vi.fn(),
  managedIdentities: vi.fn(),
  metadataStatus: vi.fn(),
  addManagedMedia: vi.fn(),
  managedReleases: vi.fn(),
  grabManagedRelease: vi.fn(),
  createDownload: vi.fn(),
}));
vi.mock("../src/api", () => ({ api: apiMock }));

import { GlobalSearch, localTitles, mergeResults, titleRank } from "../src/shell/GlobalSearch";
import { CONTROL_SETTINGS, matchingPages, matchingSettings } from "../src/shell/control-search";
import type { CatalogItem, ManagedMediaItem, MediaSearchCandidate } from "../src/api";

const compact = { matches: false };
beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width") ? compact.matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

const managedNoFile: ManagedMediaItem = {
  id: "movie-tmdb-1000", kind: "movie", title: "The Last Observatory", year: 2026, monitored: true,
  provider: "tmdb", externalId: "1000", localFileCount: 0,
};
const scannedFile: CatalogItem = {
  fileId: "existing:abc", libraryId: "movies", itemKey: "existing:abc",
  path: "/media/Movies/Observatory Nights (1999)/Observatory Nights (1999).mkv",
  quality: "unknown", method: "existing", importedAt: "2026-12-15T10:00:00.000Z",
};
const providerMatch: MediaSearchCandidate = { kind: "movie", provider: "tmdb", externalId: "1000", title: "The Last Observatory", year: 2026, overview: "" };
const providerNew: MediaSearchCandidate = { kind: "series", provider: "tmdb", externalId: "77", title: "Observatory Park", year: 2025, overview: "" };

function mount(onOpenTitle = vi.fn(), onOpenDiscover = vi.fn()) {
  const onOpenPage = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MantineProvider env="test">
      <QueryClientProvider client={client}>
        <GlobalSearch onOpenPage={onOpenPage} onOpenTitle={onOpenTitle} onOpenDiscover={onOpenDiscover} />
      </QueryClientProvider>
    </MantineProvider>,
  );
  return { onOpenPage, onOpenTitle, onOpenDiscover, get input() { return screen.getByRole("combobox", { name: "Search titles and settings" }) as HTMLInputElement; } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  compact.matches = false;
  apiMock.managedMediaPage.mockResolvedValue({ items: [managedNoFile], total: 1, tags: [] });
  apiMock.catalogPage.mockResolvedValue({ items: [scannedFile], page: 1, pageSize: 40, total: 1, totalPages: 1 });
  apiMock.searchMedia.mockResolvedValue({ candidates: [providerMatch, providerNew] });
  apiMock.managedIdentities.mockResolvedValue({ items: [] });
  apiMock.metadataStatus.mockResolvedValue({ provider: "tmdb", state: "ready", mode: "hosted", configured: true, directKeyConfigured: false });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("header search results", () => {
  it("lists a scanned file that is not managed and marks a managed title with a file as in the library", () => {
    const managedWithFile = { ...managedNoFile, id: "movie-tmdb-2", externalId: "2", title: "Observatory Two" };
    const fileOfManaged: CatalogItem = { ...scannedFile, fileId: "f2", itemKey: "movie-tmdb-2", title: "Observatory Two", path: "/m/two.mkv" };
    const titles = localTitles([managedNoFile, managedWithFile], [scannedFile, fileOfManaged]);
    expect(titles.find(item => !item.identified)?.fileId).toBe(scannedFile.fileId);
    expect(titles.map((item) => [item.title, item.status, item.identified])).toEqual([
      ["The Last Observatory", "managed-no-file", true],
      ["Observatory Two", "in-library", true],
      ["Observatory Nights (1999)", "in-library", false],
    ]);
  });

  it("groups episode files of one series under one title", () => {
    const episodes: CatalogItem[] = ["S01E01", "S01E02"].map((episode) => ({
      ...scannedFile, fileId: episode, itemKey: `series-tmdb-77:${episode}`, title: "Observatory Park", path: `/tv/${episode}.mkv`,
    }));
    expect(localTitles([], episodes)).toHaveLength(1);
  });

  it("deduplicates a catalog title outside the managed search page by its identity", () => {
    const file = { ...scannedFile, itemKey: managedNoFile.id, title: managedNoFile.title };
    const options = mergeResults("observatory", localTitles([], [file]), [providerMatch], [managedNoFile]);
    expect(options.map(option => option.type)).toEqual(["library"]);
  });

  it("shows a provider match that equals a library title once, in the library group", () => {
    const options = mergeResults("observatory", localTitles([managedNoFile], []), [providerMatch, providerNew], [{ kind: "series", provider: "tmdb", externalId: "77" }]);
    expect(options.map((option) => [option.type, option.status])).toEqual([
      ["library", "managed-no-file"],
      ["provider", "managed"],
    ]);
  });

  it("puts the same title first, then titles that start with the text, then other matches, before the limit", () => {
    const titles = ["A Glasshouse", "Beach House", "The Housekeeper", "House of Paper", "Unrelated", "Boat House", "Tree House", "House"];
    const managed = titles.map((title, index): ManagedMediaItem => ({ ...managedNoFile, id: `movie-${index}`, externalId: String(index), title }));
    const names = (options: ReturnType<typeof mergeResults>) => options.map(option => option.type === "library" ? option.item.title : option.type === "provider" ? option.candidate.title : "");
    expect(names(mergeResults("house", localTitles(managed, [], "house"), []))).toEqual(["House", "House of Paper", "The Housekeeper", "Beach House", "Boat House", "Tree House"]);
    const candidates = titles.concat("House Two", "Red House").map((title, index): MediaSearchCandidate => ({ kind: "movie", provider: "tmdb", externalId: `9${index}`, title, overview: "" }));
    expect(names(mergeResults("house", [], candidates)).slice(0, 3)).toEqual(["House", "House of Paper", "House Two"]);
    expect([titleRank("Café House", "cafe"), titleRank("千と千尋の神隠し", "千と千尋")]).toEqual([1, 2]);
  });

  it("finds a managed series by the name of its files, above cast matches, and opens the series", () => {
    const cast = { ...managedNoFile, id: "movie-cast", externalId: "5", title: "Paper Boats", metadataSnapshot: { actors: ["Ann House Moore"] } } as unknown as ManagedMediaItem;
    const episode = { ...scannedFile, fileId: "e1", itemKey: "series-tmdb-8:S01E01", kind: "series", title: "House", year: 2004, path: "/tv/House M.D. (2004)/Season 01/01.mkv", searchRank: 1 } as CatalogItem;
    const titles = localTitles([cast], [episode], "house m");
    const [first, second] = mergeResults("house m", titles, []);
    expect(first).toMatchObject({ item: { title: "House", target: { kind: "series", id: "series-tmdb-8" } } });
    expect(second).toMatchObject({ item: { title: "Paper Boats", reason: "With Ann House Moore" } });
  });

  it("names the episode that matched instead of the title of its series", () => {
    const episode = { ...scannedFile, fileId: "e2", itemKey: "series-tmdb-9:S01E02", kind: "series", title: "Harbour Lane", path: "/tv/Harbour Lane/Harbour Lane - S01E02 - Safe House.mkv", episode: { episodeKey: "S01E02", title: "Safe House" }, searchRank: 8 } as CatalogItem;
    expect(localTitles([], [episode], "house")[0]).toMatchObject({ title: "Harbour Lane", reason: "Episode “Safe House”" });
  });

  it("gives no managed destination to a file without a title", () => {
    expect(localTitles([], [scannedFile], "observatory")[0]).toMatchObject({ fileId: scannedFile.fileId, identified: false });
    expect(localTitles([], [scannedFile], "observatory")[0]?.target).toBeUndefined();
  });

  it("excludes scanned-file typo fallback matches when managed titles match the query directly", () => {
    const typoScanned: CatalogItem = {
      ...scannedFile,
      fileId: "existing:typo",
      itemKey: "existing:typo",
      path: "/media/Movies/Observatroy (2020)/Observatroy.mkv",
    };
    const exactCatalog: CatalogItem = {
      ...scannedFile,
      fileId: "existing:exact",
      itemKey: "existing:exact",
      path: "/media/Movies/Observatory Nights (1999)/Observatory Nights (1999).mkv",
    };
    const titles = localTitles([managedNoFile], [typoScanned, exactCatalog], "Observatory");
    expect(titles.map(item => item.title)).toEqual(["The Last Observatory", "Observatory Nights (1999)"]);
    // Without a direct managed match, scanned typo fallbacks still appear.
    const fuzzyOnly = localTitles([], [typoScanned], "Observatory");
    expect(fuzzyOnly.map(item => item.title)).toEqual(["Observatroy"]);
  });
});

describe("GlobalSearch", () => {
  it("finds the Plugins page by its name and by the former name Extensions", () => {
    for (const query of ["plugins", "Extensions", "ext"]) {
      expect(matchingPages(query).map(page => [page.label, page.destination])).toContainEqual(["Plugins", { name: "admin", area: "extensions" }]);
    }
  });

  it("finds settings immediately, keeps matching queries local and opens the destination", async () => {
    const { input, onOpenPage, onOpenDiscover } = mount();
    fireEvent.change(input, { target: { value: "wireguard settings" } });
    expect(screen.getAllByText("VPN").length).toBeGreaterThan(0);
    await screen.findByText("The Last Observatory");
    await act(() => new Promise(resolve => setTimeout(resolve, 450)));
    expect(apiMock.searchMedia).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenPage).toHaveBeenCalledWith({ name: "admin", area: "acquisition", child: "vpn" });
    expect(onOpenDiscover).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "wanted" } });
    fireEvent.click(screen.getByText("Wanted"));
    expect(onOpenPage).toHaveBeenCalledWith({ name: "admin", area: "acquisition", child: "downloads", tab: "wanted" });
    fireEvent.change(input, { target: { value: "rename" } });
    expect(screen.queryByText("File maintenance")).toBeNull();
    // The page comes first. Its settings name it as their section.
    fireEvent.click(screen.getAllByText("Rename files")[0]!);
    expect(onOpenPage).toHaveBeenCalledWith({ name: "admin", area: "media", child: "matching", matching: { tab: "rename" } });
    fireEvent.change(input, { target: { value: "recycle" } });
    fireEvent.click(screen.getByText("Recycle bin"));
    expect(onOpenPage).toHaveBeenCalledWith({ name: "admin", area: "jobs", tab: "recycle" });
    fireEvent.change(input, { target: { value: "settings" } });
    fireEvent.click(screen.getByText("Appearance"));
    expect(onOpenPage).toHaveBeenCalledWith({ name: "admin", area: "system", child: "appearance" });
  });

  it("finds the settings that the pages show, by label and by other words", () => {
    const labels = (query: string) => matchingSettings(query).map(item => item.label);
    expect(labels("direct play")).toEqual(["Prefer direct play"]);
    expect(labels("Prefer direct play")[0]).toBe("Prefer direct play");
    expect(labels("bitrate")).toEqual(["Local bitrate ceiling (kbps)", "Remote bitrate ceiling (kbps)"]);
    expect(labels("vpn")).toEqual(expect.arrayContaining(["VPN protection", "WireGuard file"]));
    expect(labels("nvenc settings")).toEqual(["Hardware acceleration"]);
    expect(matchingSettings("tantalar media")[0]).toMatchObject({ label: "Tantalar Media", destination: { name: "admin", area: "playback" } });
    expect(labels("the last observatory")).toEqual([]);
    expect(matchingPages("vpn")[0]!.label).toBe("VPN");
  });

  it("finds pages and settings with typos without blocking provider search or overriding Enter", async () => {
    expect(matchingPages("downlaods")[0]).toMatchObject({ label: "Downloads", fuzzy: true });
    expect(matchingPages("notifictions")[0]).toMatchObject({ label: "Notifications", fuzzy: true });
    expect(matchingPages("web hooks")[0]).toMatchObject({ label: "API and webhooks", fuzzy: true });
    expect(matchingPages("back ups")[0]).toMatchObject({ label: "Configuration and backups", fuzzy: true });
    expect(matchingSettings("bitarte").map(item => item.label)).toEqual(["Local bitrate ceiling (kbps)", "Remote bitrate ceiling (kbps)"]);
    expect(matchingSettings("dirct play").map(item => item.label)).toEqual(["Prefer direct play"]);
    expect(matchingSettings("directplay").map(item => item.label)).toEqual(["Prefer direct play"]);
    expect(matchingSettings("freespace").map(item => item.label)).toEqual(["Minimum free space"]);
    expect(matchingSettings("namingscheme").map(item => item.label)).toEqual(["Naming scheme"]);
    // Short 5-letter title words do not trigger typo page matches.
    expect(matchingPages("flaws")).toEqual([]);
    expect(matchingPages("films")).toEqual([]);
    expect(matchingPages("there")).toEqual([]);

    const { input, onOpenPage, onOpenDiscover } = mount();
    fireEvent.change(input, { target: { value: "downlaods" } });
    expect(screen.getAllByText("Downloads").length).toBeGreaterThan(0);
    await screen.findByText("Observatory Park");
    expect(apiMock.searchMedia).toHaveBeenCalledWith("downlaods", "all", expect.anything());
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenDiscover).toHaveBeenCalledWith("downlaods");
    expect(onOpenPage).not.toHaveBeenCalled();
  });

  it("opens Discover on Enter when a setting matches only by its other words", () => {
    const { input, onOpenPage, onOpenDiscover } = mount();
    fireEvent.change(input, { target: { value: "throttle" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenDiscover).toHaveBeenCalledWith("throttle");
    expect(onOpenPage).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "bitrate" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenPage).toHaveBeenCalledWith({ name: "admin", area: "playback" });
  });

  it("names only settings whose text is in the web source", () => {
    const root = resolve(__dirname, "../src");
    const source = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".tsx")).map(file => readFileSync(resolve(root, file), "utf8")).join("\n");
    const missing = CONTROL_SETTINGS.map(item => item.label).filter(label => !source.includes(`"${label}"`) && !source.includes(`>${label}<`));
    expect(missing).toEqual([]);
  });

  it("keeps title suggestions beside a matching setting and moves to the control", async () => {
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ ...providerNew, title: "Direct Play" }] });
    const { input, onOpenPage } = mount();
    onOpenPage.mockImplementation(() => {
      const page = document.createElement("main");
      page.id = "main-content";
      document.body.append(page);
      // The page loads its form later.
      setTimeout(() => { page.innerHTML = '<label for="direct">Prefer direct play<span>Uses the original file.</span></label><input id="direct" type="checkbox">'; }, 60);
    });
    fireEvent.change(input, { target: { value: "direct play" } });
    const panel = await screen.findByTestId("global-search-panel");
    expect(within(panel).getByText("Prefer direct play")).toBeTruthy();
    expect(await within(panel).findByText("Direct Play")).toBeTruthy();
    expect(within(panel).getByText("Not in your library")).toBeTruthy();
    fireEvent.click(within(panel).getByText("Prefer direct play"));
    expect(onOpenPage).toHaveBeenCalledWith({ name: "admin", area: "playback" });
    await waitFor(() => expect(document.activeElement?.id).toBe("direct"));
    document.getElementById("main-content")!.remove();
  });

  it("shows library results and keeps them when provider search fails", async () => {
    apiMock.searchMedia.mockRejectedValue(new Error("upstream down"));
    const { input } = mount();
    fireEvent.change(input, { target: { value: "Observatory" } });
    const panel = await screen.findByTestId("global-search-panel");
    await within(panel).findByText("The Last Observatory");
    expect(within(panel).getByText("Observatory Nights (1999)")).toBeTruthy();
    expect(within(panel).getByText("Managed, no file")).toBeTruthy();
    expect(within(panel).getAllByText("In library")).toHaveLength(1);
    expect(within(panel).getByText(/Not identified/)).toBeTruthy();
    await screen.findByTestId("global-search-provider-error");
    expect(within(panel).getByText("The Last Observatory")).toBeTruthy();
    expect(apiMock.managedMediaPage).toHaveBeenCalledWith(expect.objectContaining({ search: "Observatory", pageSize: 20 }), expect.anything());
    expect(apiMock.catalogPage).toHaveBeenCalledWith(expect.objectContaining({ search: "Observatory", pageSize: 40 }));
  });

  it("keeps provider results when library search fails", async () => {
    apiMock.managedMediaPage.mockRejectedValue(new Error("down"));
    apiMock.catalogPage.mockRejectedValue(new Error("down"));
    const { input } = mount();
    fireEvent.change(input, { target: { value: "Observatory" } });
    await screen.findByText("Observatory Park");
    expect(screen.getByTestId("global-search-library-error").textContent).toContain("Library search failed");
  });

  it("removes old library matches as soon as the text changes", async () => {
    const { input } = mount();
    fireEvent.change(input, { target: { value: "Observatory" } });
    await screen.findByText("The Last Observatory");
    fireEvent.change(input, { target: { value: "Forest" } });
    expect(screen.queryAllByTestId("global-search-library")).toHaveLength(0);
  });

  it("never shows provider results for older text", async () => {
    const first = deferred<{ candidates: MediaSearchCandidate[] }>();
    apiMock.searchMedia.mockImplementation((query: string) => query === "Obs" ? first.promise : Promise.resolve({ candidates: [providerNew] }));
    const { input } = mount();
    fireEvent.change(input, { target: { value: "Obs" } });
    await waitFor(() => expect(apiMock.searchMedia).toHaveBeenCalledWith("Obs", "all", expect.anything()));
    fireEvent.change(input, { target: { value: "Observatory P" } });
    await act(async () => first.resolve({ candidates: [{ ...providerNew, externalId: "old", title: "Obsolete Answer" }] }));
    await screen.findByText("Observatory Park");
    expect(screen.queryByText("Obsolete Answer")).toBeNull();
  });

  it("waits for three characters before it contacts the provider and explains where the text goes", async () => {
    const { input } = mount();
    fireEvent.change(input, { target: { value: "Ob" } });
    await waitFor(() => expect(apiMock.managedMediaPage).toHaveBeenCalled());
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 500)));
    expect(apiMock.searchMedia).not.toHaveBeenCalled();
    expect(screen.getByText("Type 3 or more characters to search TMDB")).toBeTruthy();
    fireEvent.change(input, { target: { value: "Obs" } });
    await waitFor(() => expect(screen.getByTestId("global-search-privacy").textContent)
      .toBe("Provider search sends your text to the Tantalar metadata gateway and TMDB. Typing never adds or downloads a title."));
  });

  it("opens results with the keyboard and never adds or downloads while typing", async () => {
    const { input, onOpenTitle, onOpenDiscover } = mount();
    fireEvent.change(input, { target: { value: "Observatory" } });
    await screen.findByText("Observatory Park");
    // Title matches that start with the text lead.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBeTruthy();
    const active = document.getElementById(input.getAttribute("aria-activedescendant")!)!;
    expect(active.getAttribute("aria-selected")).toBe("true");
    expect(active.textContent).toContain("The Last Observatory");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenTitle).toHaveBeenCalledWith(expect.objectContaining({ key: "movie-tmdb-1000", managed: managedNoFile }));
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "Observatory" } });
    await screen.findByText("Observatory Park");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenDiscover).toHaveBeenCalledWith("Observatory");

    for (const fn of [apiMock.addManagedMedia, apiMock.managedReleases, apiMock.grabManagedRelease, apiMock.createDownload]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it("opens Discover for a provider title with the typed text", async () => {
    const { input, onOpenDiscover } = mount();
    fireEvent.change(input, { target: { value: "Observatory" } });
    fireEvent.click(await screen.findByText("Observatory Park"));
    expect(onOpenDiscover).toHaveBeenCalledWith("Observatory");
  });

  it("focuses the field with the slash key and clears it with Escape", async () => {
    const { input } = mount();
    fireEvent.keyDown(document.body, { key: "/" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: "Observatory" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "Observatory" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("global-search-panel")).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
  });

  it("opens a managed title that only the provider search found", async () => {
    apiMock.managedIdentities.mockResolvedValue({ items: [{ ...providerNew, id: "series-tmdb-77" }] });
    const { input, onOpenTitle, onOpenDiscover } = mount();
    fireEvent.change(input, { target: { value: "Observatory" } });
    await screen.findByText("Observatory Park");
    await waitFor(() => expect(within(screen.getByRole("group", { name: "Library" })).getByText("Observatory Park")).toBeTruthy());
    fireEvent.click(screen.getByText("Observatory Park"));
    expect(onOpenTitle).toHaveBeenCalledWith({ target: { kind: "series", id: "series-tmdb-77" } });
    expect(onOpenDiscover).not.toHaveBeenCalled();
  });

  it("drops almost equal names of one source when the other source has the text itself", async () => {
    apiMock.managedMediaPage.mockResolvedValue({ items: [{ ...managedNoFile, title: "Observatry" }], total: 1, tags: [], approximate: true });
    const { input } = mount();
    fireEvent.change(input, { target: { value: "Observatory" } });
    await screen.findByText("Observatory Nights (1999)");
    expect(screen.queryByText("Observatry")).toBeNull();
  });

  it("focuses the field inside the first tap on a phone, so that iOS opens the keyboard", () => {
    compact.matches = true;
    mount();
    const later = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 0);
    screen.getByRole("button", { name: "Search titles and settings" }).click();
    expect(document.activeElement).toBe(screen.getByRole("combobox"));
    later.mockRestore();
  });

  it("starts as one button on a phone and opens a field with Cancel", async () => {
    compact.matches = true;
    mount();
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search titles and settings" }));
    const input = screen.getByRole("combobox", { name: "Search titles and settings" });
    fireEvent.change(input, { target: { value: "Observatory" } });
    await screen.findByText("The Last Observatory");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("button", { name: "Search titles and settings" })).toBeTruthy();
  });
});
