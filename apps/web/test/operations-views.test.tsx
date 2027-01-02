import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import userEvent from "@testing-library/user-event";
import { useCatalogRematch } from "../src/shell/catalog-rematch";
import { NotificationProvider } from "../src/notifications";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";

const state = vi.hoisted(() => ({ queueShouldThrow: false }));
const apiMock = vi.hoisted(() => ({
  downloadApps: vi.fn().mockResolvedValue({ apps: [{ app: "sabnzbd", name: "SABnzbd", kind: "usenet", connected: false }, { app: "qbittorrent", name: "qBittorrent", kind: "torrent", connected: false }] }),
  versionProfiles: vi.fn().mockResolvedValue({ profiles: [{ id: "default", name: "Default", qualityProfile: null }] }),
  indexers: vi.fn(),
  readSiteFile: vi.fn(),
  createIndexer: vi.fn(),
  updateIndexer: vi.fn(),
  deleteIndexer: vi.fn(),
  testIndexer: vi.fn(),
  testIndexerDraft: vi.fn(),
  setIndexerEnabled: vi.fn(),
  metadataStatus: vi.fn(),
  configureMetadata: vi.fn(),
  discovery: vi.fn(),
  dismissSuggestion: vi.fn(),
  searchMedia: vi.fn(),
  searchDetails: vi.fn(),
  managedIdentities: vi.fn().mockResolvedValue({ items: [] }),
  managedMedia: vi.fn(),
  managedMediaPage: vi.fn(),
  addManagedMedia: vi.fn(),
  managedReleases: vi.fn(),
  grabManagedRelease: vi.fn(),
  allowManagedRelease: vi.fn(),
  managedMediaDetail: vi.fn(),
  managedMediaSummary: vi.fn(),
  quality: vi.fn(),
  managedFiles: vi.fn(),
  updateManagedMedia: vi.fn(),
  refreshManagedMedia: vi.fn(),
  managedEpisodes: vi.fn(),
  managedEpisodeFiles: vi.fn(),
  matchManagedMedia: vi.fn(),
  matchManagedEpisode: vi.fn(),
  previewDuplicateRemoval: vi.fn(),
  recycleDuplicate: vi.fn(),
  previewManagedMediaMove: vi.fn(),
  deleteManagedMedia: vi.fn(),
  uploadManagedArtwork: vi.fn(),
  resetManagedArtwork: vi.fn(),
  setManagedTags: vi.fn(),
  catalogPage: vi.fn(),
  catalogItem: vi.fn(),
  filePreview: vi.fn(),
  fileIssues: vi.fn(),
  namingSchemes: vi.fn(),
  renameSettings: vi.fn(),
  autoSearchManaged: vi.fn(),
  catalogRematch: vi.fn(),
  startCatalogRematch: vi.fn(),
  seriesGroup: vi.fn(),
  matchSeriesGroup: vi.fn(),
  libraries: vi.fn(),
  importDestinations: vi.fn(),
  createDownload: vi.fn(),
  downloadSpeed: vi.fn().mockResolvedValue({ bytesPerSecond: null, sampledAt: null, now: "2026-12-16T12:00:00Z", samples: [] }),
  downloadUsage: vi.fn().mockResolvedValue({ today: null, timeZone: null, days: [], providers: [], totalBytes: 0 }),
  plugins: vi.fn(),
  diagnostics: vi.fn(),
  events: vi.fn(),
  usenetConfiguration: vi.fn(),
  configureUsenet: vi.fn(),
  testUsenetServer: vi.fn(),
  torrentStatus: vi.fn(),
  configureTorrent: vi.fn(),
  vpnStatus: vi.fn(),
  vpnPreflight: vi.fn(),
  configureVpn: vi.fn(),
  protectVpnClient: vi.fn(),
  reconnectVpn: vi.fn(),
  disconnectVpn: vi.fn(),
  playbackAdmin: vi.fn(),
  updatePlaybackPolicy: vi.fn(),
  previewPlaybackDecision: vi.fn(),
  stopPlaybackSession: vi.fn(),
  browsePage: vi.fn(),
}));

vi.mock("../src/api", () => ({ api: apiMock }));
vi.mock("../src/admin/views", () => ({
  QueueView: () => {
    if (state.queueShouldThrow) throw new Error("broken queue renderer");
    return <div>Queue view</div>;
  },
  WantedView: ({ onSearchReleases }: { onSearchReleases?: (item: Record<string, unknown>) => void }) => (
    <div>
      Wanted view
      <button
        type="button"
        onClick={() => onSearchReleases?.({
          itemKey: "series-recovery:S02E03",
          kind: "series",
          id: "series-recovery",
          episodeKey: "S02E03",
          title: "Recovery Series S02E03",
          state: "missing",
          failureDetail: null,
          recovery: { action: "search", label: "Search releases" },
        })}
      >
        Search releases
      </button>
    </div>
  ),
  HistoryView: () => <div>History view</div>,
}));

import { AcquisitionControl, AutomationControl, DiscoveryView, ManagedTitlesControl, MetadataControl, PlaybackControl } from "../src/shell/OperationsViews";
import { ControlPage } from "../src/shell/ControlSurface";
import { ReleaseSearchPage } from "../src/shell/ReleaseSearchPage";
import { LocalCatalogFiles, matchedPercent } from "../src/shell/LocalCatalogFiles";
import { MatchingPage } from "../src/shell/MatchingPage";

/**
 * Catalog pages for the Matching page. One-row pages are the rate counts:
 * all files, or the unmatched ones. Other pages list `items`.
 */
function catalogFixture(counts: () => { all: number; unmatched: number }, items: readonly unknown[] = []) {
  apiMock.catalogPage.mockImplementation(async (options: { pageSize?: number; match?: string } = {}) => options.pageSize === 1
    ? { items: [], page: 1, pageSize: 1, total: options.match === "unmatched" ? counts().unmatched : counts().all, totalPages: 1 }
    : { items, page: 1, pageSize: 25, total: items.length, totalPages: 1 });
}
const rateCalls = () => apiMock.catalogPage.mock.calls.filter(([options]) => options?.pageSize === 1).length;
import { ManagedTitlePage } from "../src/shell/ManagedTitlePage";
import { episodeFilesOf, episodesOf, filesOf, summaryOf } from "./managed-title-answers";

beforeAll(() => {
  // The open list scrolls to its selected title. jsdom has no layout.
  Element.prototype.scrollIntoView = () => undefined;
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

function mount(
  node: React.ReactElement,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <MantineProvider env="test"><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    </NotificationProvider></MantineProvider>,
  );
}

/** Confirm the focused "Stop this transcode?" step that follows the row button. */
function stopTranscode() {
  const dialog = screen.getByRole("dialog", { name: "Stop this transcode?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Stop transcode" }));
}

const plugins = {
  plugins: [
    {
      manifest: {
        id: "dev.tantalar.plugin.series",
        version: "0.1.0",
        provides: ["dev.tantalar.capability.automation.series"],
      },
      state: "healthy",
      restartCount: 0,
    },
    {
      manifest: {
        id: "dev.tantalar.plugin.vpn-manager",
        version: "0.1.0",
        provides: ["dev.tantalar.capability.vpn-binding"],
      },
      state: "healthy",
      restartCount: 0,
    },
  ],
};

beforeEach(() => {
  state.queueShouldThrow = false;
  apiMock.catalogRematch.mockReset().mockResolvedValue({ state: "idle", total: 0, checked: 0, matched: 0, errors: 0 });
  apiMock.startCatalogRematch.mockReset();
  apiMock.seriesGroup.mockReset().mockRejectedValue(Object.assign(new Error("This series is not in the library."), { status: 404 }));
  apiMock.matchSeriesGroup.mockReset();
  apiMock.indexers.mockReset().mockResolvedValue({ indexers: [] });
  apiMock.createIndexer.mockReset().mockResolvedValue({ indexer: { id: "idx-1" } });
  apiMock.updateIndexer.mockReset().mockResolvedValue({ indexer: { id: "idx-1" } });
  apiMock.deleteIndexer.mockReset().mockResolvedValue(undefined);
  apiMock.testIndexer.mockReset().mockResolvedValue({ ok: true });
  apiMock.setIndexerEnabled.mockReset().mockResolvedValue({});
  apiMock.metadataStatus.mockReset().mockResolvedValue({ provider: "tmdb", state: "ready", mode: "hosted", configured: true, directKeyConfigured: false, locale: "en-GB" });
  apiMock.configureMetadata.mockReset().mockResolvedValue({ provider: "tmdb", state: "ready", mode: "direct", configured: true, directKeyConfigured: true });
  apiMock.searchDetails.mockReset().mockImplementation(async candidate => ({ candidate }));
  apiMock.discovery.mockReset().mockResolvedValue({ candidates: [], hidden: [], similar: [] });
  apiMock.dismissSuggestion.mockReset().mockResolvedValue({ dismissed: true });
  apiMock.searchMedia.mockReset().mockResolvedValue({ candidates: [] });
  apiMock.managedIdentities.mockReset().mockResolvedValue({ items: [] });
  apiMock.managedMedia.mockReset().mockResolvedValue({ items: [] });
  apiMock.managedMediaPage.mockReset().mockImplementation(async () => { const result = await apiMock.managedMedia(); return { ...result, total: result.items.length, tags: [], facets: {} }; });
  apiMock.addManagedMedia.mockReset().mockResolvedValue({ item: { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true }, created: true });
  apiMock.managedReleases.mockReset().mockResolvedValue({ item: { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", itemKey: "movie-tmdb-9001" }, releases: [], failures: [] });
  apiMock.grabManagedRelease.mockReset().mockResolvedValue({ download: { downloadId: "job-1", state: "downloading" } });
  apiMock.managedMediaDetail.mockReset().mockResolvedValue({ item: { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true, episodes: [], manualFields: [] }, files: [] });
  // The title page reads the same title in small answers.
  apiMock.managedMediaSummary.mockReset().mockImplementation(async () => summaryOf(await apiMock.managedMediaDetail()));
  apiMock.quality.mockReset().mockResolvedValue({ profiles: [] });
  apiMock.managedFiles.mockReset().mockImplementation(async (_kind, _id, query) => filesOf(await apiMock.managedMediaDetail(), query));
  apiMock.updateManagedMedia.mockReset().mockResolvedValue({ updated: true });
  apiMock.refreshManagedMedia.mockReset().mockResolvedValue({ refreshed: true });
  apiMock.managedEpisodeFiles.mockReset().mockImplementation(async (_id, query) => episodeFilesOf(await apiMock.managedMediaDetail(), query));
  apiMock.managedEpisodes.mockReset().mockResolvedValue({ items: [], total: 0, facets: { season: [] } });
  apiMock.previewManagedMediaMove.mockReset().mockResolvedValue({ rename: { source: "/movies/Fixture Movie 2160p.mkv", destination: "/movies/Fixture Movie (2024)/Fixture Movie (2024) 2160p - 4K HDR.mkv" } });
  apiMock.matchManagedMedia.mockReset().mockResolvedValue({ matched: true, itemKey: "movie-tmdb-9001" });
  apiMock.matchManagedEpisode.mockReset().mockResolvedValue({ matched: true, itemKey: "series-lanterns:S01E01" });
  apiMock.versionProfiles.mockResolvedValue({ profiles: [{ id: "default", name: "Default", qualityProfile: null }] });
  apiMock.deleteManagedMedia.mockReset().mockResolvedValue(undefined);
  apiMock.catalogPage.mockReset().mockResolvedValue({ items: [], page: 1, pageSize: 200, total: 0, totalPages: 1 });
  apiMock.importDestinations.mockReset().mockResolvedValue({ libraries: [{ id: "imports", name: "Movie imports" }] });
  apiMock.renameSettings.mockReset().mockImplementation(async libraryId => ({ libraryId, enabled: false, scheme: "default", time: "04:00" }));
  apiMock.namingSchemes.mockReset().mockResolvedValue({ schemes: [] });
  apiMock.filePreview.mockReset().mockResolvedValue({ items: [], total: 0 });
  apiMock.libraries.mockReset().mockResolvedValue({ libraries: [{ id: "movies", name: "Movies", rootPath: "/media/movies", kind: "movie", enabled: true, createdAt: "2026-08-26T00:00:00.000Z" }] });
  apiMock.createDownload.mockReset().mockResolvedValue({ created: true, job: { jobId: "job-1" } });
  apiMock.plugins.mockReset().mockResolvedValue(plugins);
  apiMock.diagnostics.mockReset().mockResolvedValue({
    plugins: [{ id: "dev.tantalar.plugin.serving", state: "healthy", version: "0.1.0", restarts: 0, provides: [] }],
    transcoder: { ffmpegAvailable: false },
  });
  apiMock.events.mockReset().mockResolvedValue({ events: [{ id: "event-1" }] });
  apiMock.usenetConfiguration.mockReset().mockResolvedValue({ ready: false, servers: [], downloadRoots: [], limitations: { starttls: false, par2: false, archives: false } });
  apiMock.configureUsenet.mockReset().mockResolvedValue({ ready: false, servers: [], downloadRoots: [], limitations: { starttls: false, par2: false, archives: false } });
  apiMock.testUsenetServer.mockReset().mockResolvedValue({ ok: true, server: {} });
  apiMock.torrentStatus.mockReset().mockResolvedValue({ ready: true, engine: "WebTorrent", dhtEnabled: false, publicDiscoveryEnabled: false, downloadRootsConfigured: true, activeJobs: 0, limitations: [] });
  apiMock.configureTorrent.mockReset().mockResolvedValue({ ready: true, engine: "WebTorrent", dhtEnabled: false, publicDiscoveryEnabled: false, downloadRootsConfigured: true, activeJobs: 0, limitations: [] });
  apiMock.disconnectVpn.mockReset();
  apiMock.reconnectVpn.mockReset();
  apiMock.vpnStatus.mockReset().mockResolvedValue({
    host: { platform: "darwin", tools: {}, tunDevice: false, netAdmin: false, supported: false, missing: ["linux-host"], checkedAt: "2026-08-25T00:00:00.000Z" },
    lifecycleControlReady: false,
    enforcementReady: false,
    openvpnApplySupported: false,
    profiles: [],
    bindings: [],
    checkedAt: "2026-08-25T00:00:00.000Z",
  });
  apiMock.vpnPreflight.mockReset().mockResolvedValue({ supported: false, missing: ["linux-host"] });
  const playbackPolicy = {
    preferDirectPlay: true,
    localBitrateKbps: 40_000,
    remoteBitrateKbps: 8_000,
    maxConcurrentTranscodes: 2,
    hardwareAcceleration: "auto",
    defaultAudioLanguage: "und",
    defaultSubtitleLanguage: "und",
    subtitleMode: "manual",
    transcodeCacheMaxBytes: 10 * 1024 * 1024 * 1024,
    idleTimeoutMs: 60_000,
  };
  apiMock.playbackAdmin.mockReset().mockResolvedValue({
    policy: playbackPolicy,
    sessions: [{
      sessionId: "session-1",
      fileId: "file-1",
      title: "Example movie",
      viewer: "alex",
      client: "Firefox",
      network: "local",
      mode: "hls",
      state: "transcoding",
      positionMs: 65_000,
      durationMs: 120_000,
      startedAt: "2026-08-26T10:00:00.000Z",
      endedAt: null,
      closeReason: null,
      workerAlive: true,
      maxBitrateKbps: 40_000,
    }],
    probe: { available: true, version: "ffmpeg 8", hardwareAcceleration: ["videotoolbox"], encoders: ["libx264", "aac"] },
    storage: { contained: true, freeBytes: 100 * 1024 * 1024 * 1024, totalBytes: 200 * 1024 * 1024 * 1024 },
  });
  apiMock.updatePlaybackPolicy.mockReset().mockResolvedValue({ policy: playbackPolicy });
  apiMock.previewPlaybackDecision.mockReset().mockResolvedValue({ fileId: "file-1", title: "Example movie", mode: "hls", reason: "MKV requires HLS.", video: "hevc to H.264", audio: "dts to AAC", subtitles: "manual", maxBitrateKbps: 40_000, network: "local" });
  apiMock.stopPlaybackSession.mockReset().mockResolvedValue({ closed: true });
  apiMock.browsePage.mockReset().mockResolvedValue({ items: [{ fileId: "file-1", title: "Example movie" }], collections: [], continueWatching: [] });
});

afterEach(() => cleanup());

describe("Control operation views", () => {
  it("recovers a timed-out Managed titles refresh without losing the visible cards", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1, refetchOnWindowFocus: false } } });
    const page = (title: string) => ({ items: [{ id: "movie-1", kind: "movie", title, monitored: false }], total: 1, tags: [], facets: {} });
    const timeout = Object.assign(new Error("Tantalar took too long to respond. Please try again."), { code: "timeout", status: 408 });
    apiMock.managedMediaPage.mockResolvedValueOnce(page("Cached film")).mockRejectedValueOnce(timeout).mockResolvedValue(page("Updated film"));
    mount(<ManagedTitlesControl />, client);
    await screen.findByText("Cached film");
    await client.invalidateQueries({ queryKey: ["admin", "media", "managed"] });
    await screen.findByText("Updated film");
    expect(apiMock.managedMediaPage).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("Could not load this section")).toBeNull();
  });

  it("stops after one timeout retry and recovers a failed first load on focus", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1, refetchOnWindowFocus: false } } });
    const timeout = Object.assign(new Error("Timed out"), { code: "timeout", status: 408 });
    apiMock.managedMediaPage.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout)
      .mockResolvedValue({ items: [{ id: "movie-1", kind: "movie", title: "Current film", monitored: false }], total: 1, tags: [], facets: {} });
    mount(<ManagedTitlesControl />, client);
    await screen.findByText("Could not load this section");
    expect(apiMock.managedMediaPage).toHaveBeenCalledTimes(2);
    try {
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await screen.findByText("Current film");
      expect(screen.queryByText("Could not load this section")).toBeNull();
      expect(apiMock.managedMediaPage).toHaveBeenCalledTimes(3);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it("labels stale Managed titles after a failed refresh and recovers on Retry", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
    const page = { items: [{ id: "movie-1", kind: "movie", title: "Cached film", monitored: false }], total: 1, tags: [], facets: {} };
    apiMock.managedMediaPage.mockResolvedValueOnce(page).mockRejectedValueOnce(Object.assign(new Error("Service unavailable"), { status: 503 })).mockResolvedValue(page);
    mount(<ManagedTitlesControl />, client);
    await screen.findByText("Cached film");
    await client.invalidateQueries({ queryKey: ["admin", "media", "managed"] });
    await screen.findByText("Could not refresh managed titles. Showing the last results.");
    expect(screen.getByText("Cached film")).toBeTruthy();
    expect(apiMock.managedMediaPage).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("Could not refresh managed titles. Showing the last results.")).toBeNull());
    expect(apiMock.managedMediaPage).toHaveBeenCalledTimes(3);
  });

  describe("Discover suggestions", () => {
    const pick = (externalId: string, title: string, genres: string[], popularRank: number, kind = "series") =>
      ({ kind, externalId, provider: "tmdb", title, genres, popularRank, year: 2005, overview: "" });
    const doraemon = pick("tmdb-1", "Doraemon", ["Animation", "Comedy", "Sci-Fi & Fantasy"], 4);
    const lost = pick("tmdb-2", "Lost", ["Mystery", "Drama"], 7);
    const recep = pick("tmdb-3", "Recep Ivedik 8", ["Comedy"], 3, "movie");
    const similar = [
      { title: "Futurama", kind: "series", source: "added", items: [{ provider: "tmdb", externalId: "tmdb-1", sharedGenres: ["Animation", "Comedy"] }] },
      { title: "Twin Peaks", kind: "series", source: "watched", items: [{ provider: "tmdb", externalId: "tmdb-2", sharedGenres: ["Mystery", "Drama"] }] },
    ];
    const feed = { candidates: [doraemon, lost, recep], hidden: [], similar };
    const cards = (shelf: string) => within(screen.getByRole("list", { name: shelf })).getAllByRole("listitem").map(item => item.textContent);

    it("states where each shelf and each title comes from, and opens details", async () => {
      apiMock.discovery.mockResolvedValue(feed);
      mount(<DiscoveryView />);
      expect(await screen.findByRole("heading", { name: "Similar to Futurama" })).toBeTruthy();
      expect(screen.getByText(/Futurama was added to your library recently/)).toBeTruthy();
      expect(cards("Similar to Futurama")).toEqual([expect.stringContaining("Shares Animation and Comedy")]);
      expect(cards("Popular movies")).toEqual([expect.stringContaining("No. 3 on the TMDB popular list")]);
      expect(cards("Popular series")).toEqual([expect.stringContaining("Lost")]);
      fireEvent.click(screen.getByRole("button", { name: /View Doraemon details/ }));
      expect(await screen.findByRole("dialog", { name: "Doraemon" })).toBeTruthy();
      expect(apiMock.searchMedia).not.toHaveBeenCalled();
    });

    it("moves to another seed on refresh and keeps the last suggestions when a refresh fails", async () => {
      apiMock.discovery.mockResolvedValue(feed);
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: "Refresh suggestions" }));
      expect(await screen.findByRole("heading", { name: "Because you watched Twin Peaks" })).toBeTruthy();
      expect(apiMock.discovery).toHaveBeenCalledTimes(2);
      apiMock.discovery.mockRejectedValueOnce(new Error("Unavailable"));
      fireEvent.click(screen.getByRole("button", { name: "Refresh suggestions" }));
      expect(await screen.findByText(/Could not refresh/)).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Because you watched Twin Peaks" })).toBeTruthy();
    });

    it("hides a title, moves focus to Undo and restores the title", async () => {
      apiMock.discovery.mockResolvedValue(feed);
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: "Hide Recep Ivedik 8 from suggestions" }));
      expect(await screen.findByText("Recep Ivedik 8 is hidden")).toBeTruthy();
      expect(apiMock.dismissSuggestion).toHaveBeenLastCalledWith(recep, true);
      expect(screen.queryByRole("button", { name: /View Recep Ivedik 8/ })).toBeNull();
      expect(screen.getByRole("button", { name: "Restore hidden titles (1)" })).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Undo, show Recep Ivedik 8 again" }));
      // A shelf that a filter brings back must not take focus again.
      const type = screen.getByRole("combobox", { name: "Type" });
      type.focus();
      fireEvent.change(type, { target: { value: "series" } });
      expect(screen.queryByText("Recep Ivedik 8 is hidden")).toBeNull();
      fireEvent.change(type, { target: { value: "movie" } });
      const undo = screen.getByRole("button", { name: "Undo, show Recep Ivedik 8 again" });
      expect(document.activeElement).toBe(type);
      fireEvent.click(undo);
      const card = await screen.findByRole("button", { name: /View Recep Ivedik 8/ });
      expect(document.activeElement).toBe(card);
      expect(apiMock.dismissSuggestion).toHaveBeenLastCalledWith(recep, false);
      expect(screen.queryByRole("button", { name: /Restore hidden/ })).toBeNull();
    });

    it("leaves out titles hidden on an earlier visit and restores them", async () => {
      apiMock.discovery.mockResolvedValueOnce({ candidates: [lost], hidden: [doraemon, recep], similar: [] }).mockResolvedValue(feed);
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: "Restore hidden titles (2)" }));
      expect(await screen.findByText("2 titles are restored.")).toBeTruthy();
      expect(apiMock.dismissSuggestion.mock.calls).toEqual([[doraemon, false], [recep, false]]);
      expect(screen.getByRole("button", { name: /View Recep Ivedik 8/ })).toBeTruthy();
    });

    it("keeps cards added during the current visit after Restore hidden titles and stale feed refreshes", async () => {
      const managedItems: Array<{ id: string; kind: "movie" | "series"; provider: string; externalId: string; monitored: boolean }> = [];
      apiMock.discovery
        .mockResolvedValueOnce({ candidates: [lost, recep], hidden: [doraemon], similar: [] })
        // Refreshed server feed omits recep because it is now managed.
        .mockResolvedValue({ candidates: [lost, doraemon], hidden: [], similar: [] });
      apiMock.managedIdentities.mockImplementation(async () => ({ items: [...managedItems] }));
      apiMock.addManagedMedia.mockImplementation(async () => {
        managedItems.push({ id: "movie-tmdb-3", kind: "movie", provider: "tmdb", externalId: "tmdb-3", monitored: true });
        return { item: { id: "movie-tmdb-3", kind: "movie", title: recep.title, monitored: true }, created: true };
      });
      apiMock.deleteManagedMedia.mockImplementation(async () => { managedItems.length = 0; });
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: /View Recep Ivedik 8 details/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Add" }));
      fireEvent.click(await screen.findByRole("button", { name: "Add only" }));
      await screen.findByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" });

      fireEvent.click(screen.getByRole("button", { name: "Restore hidden titles (1)" }));
      expect(await screen.findByText("Doraemon is restored.")).toBeTruthy();
      // The added card stays visible with Undo even though the refreshed feed omitted managed titles.
      expect(screen.getByRole("button", { name: /View Recep Ivedik 8 details, added/ })).toBeTruthy();
      const undo = screen.getByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" });
      fireEvent.click(undo);
      expect(await screen.findByRole("button", { name: /View Recep Ivedik 8 details,/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Undo, remove Recep Ivedik 8/ })).toBeNull();
    });

    it("keeps a title when it cannot be hidden", async () => {
      apiMock.discovery.mockResolvedValue(feed);
      apiMock.dismissSuggestion.mockRejectedValueOnce(new Error("Unavailable"));
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: "Hide Lost from suggestions" }));
      expect(await screen.findByText("The change was not saved. Try again.")).toBeTruthy();
      expect(screen.getByRole("button", { name: /View Lost details/ })).toBeTruthy();
    });

    it("keeps an added title visible with a faded poster, Added label and working Undo", async () => {
      const managedItems: Array<{ id: string; kind: "movie" | "series"; provider: string; externalId: string; monitored: boolean }> = [];
      apiMock.discovery.mockResolvedValue(feed);
      apiMock.managedIdentities.mockImplementation(async () => ({ items: [...managedItems] }));
      apiMock.addManagedMedia.mockImplementation(async () => {
        managedItems.push({ id: "movie-tmdb-3", kind: "movie", provider: "tmdb", externalId: "tmdb-3", monitored: true });
        return { item: { id: "movie-tmdb-3", kind: "movie", title: recep.title, monitored: true }, created: true };
      });
      apiMock.deleteManagedMedia.mockImplementation(async () => {
        managedItems.length = 0;
      });
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: /View Recep Ivedik 8 details/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Add" }));
      fireEvent.click(await screen.findByRole("button", { name: "Add only" }));

      const undo = await screen.findByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" });
      const card = screen.getByRole("button", { name: /View Recep Ivedik 8 details, added/ });
      expect(card.closest("li")?.hasAttribute("data-added")).toBe(true);
      expect(within(card.closest("li")!).getByText("Added")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Hide Recep Ivedik 8 from suggestions" })).toBeNull();

      fireEvent.click(undo);
      await waitFor(() => expect(apiMock.deleteManagedMedia).toHaveBeenCalledWith("movie", "movie-tmdb-3"));
      const restored = await screen.findByRole("button", { name: /View Recep Ivedik 8 details, Movie/ });
      expect(restored.closest("li")?.hasAttribute("data-added")).toBe(false);
      expect(screen.queryByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" })).toBeNull();
      expect(screen.getByRole("button", { name: "Hide Recep Ivedik 8 from suggestions" })).toBeTruthy();
      expect(document.activeElement).toBe(restored);
    });

    it("keeps Added and shows an error when Undo fails, and restores on 404", async () => {
      apiMock.discovery.mockResolvedValue(feed);
      apiMock.managedIdentities.mockResolvedValue({ items: [] });
      apiMock.addManagedMedia.mockResolvedValue({
        item: { id: "movie-tmdb-3", kind: "movie", title: recep.title, monitored: true },
        created: true,
      });
      apiMock.deleteManagedMedia
        .mockRejectedValueOnce(new Error("Service unavailable"))
        .mockRejectedValueOnce(Object.assign(new Error("Not found"), { status: 404 }));
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: /View Recep Ivedik 8 details/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Add" }));
      fireEvent.click(await screen.findByRole("button", { name: "Add only" }));

      const undo = await screen.findByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" });
      fireEvent.click(undo);
      expect(await screen.findByText("Could not remove Recep Ivedik 8. Try again.")).toBeTruthy();
      const retryUndo = screen.getByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" });
      expect(retryUndo).toBeTruthy();
      expect(document.activeElement).toBe(retryUndo);

      fireEvent.click(retryUndo);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" })).toBeNull());
      expect(screen.queryByText("Could not remove Recep Ivedik 8. Try again.")).toBeNull();
    });

    it("does not steal focus when the type filter changes during Undo, and reports Undo failure after Refresh", async () => {
      let finishDelete!: () => void;
      let failDelete!: (error: Error) => void;
      apiMock.discovery.mockResolvedValue(feed);
      apiMock.addManagedMedia.mockResolvedValue({
        item: { id: "movie-tmdb-3", kind: "movie", title: recep.title, monitored: true },
        created: true,
      });
      apiMock.deleteManagedMedia
        .mockReturnValueOnce(new Promise<void>(resolve => { finishDelete = resolve; }))
        .mockReturnValueOnce(new Promise<void>((_, reject) => { failDelete = reject; }));
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: /View Recep Ivedik 8 details/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Add" }));
      fireEvent.click(await screen.findByRole("button", { name: "Add only" }));

      fireEvent.click(await screen.findByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" }));
      const type = screen.getByRole("combobox", { name: "Type" });
      type.focus();
      fireEvent.change(type, { target: { value: "series" } });
      finishDelete();
      await waitFor(() => expect(apiMock.managedIdentities).toHaveBeenCalled());
      fireEvent.change(type, { target: { value: "movie" } });
      expect(await screen.findByRole("button", { name: /View Recep Ivedik 8 details, Movie/ })).toBeTruthy();
      expect(document.activeElement).toBe(type);

      // Re-add, start Undo, then Refresh before delete fails: error still surfaces via inline notice.
      fireEvent.click(screen.getByRole("button", { name: /View Recep Ivedik 8 details/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Add" }));
      fireEvent.click(await screen.findByRole("button", { name: "Add only" }));
      fireEvent.click(await screen.findByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" }));
      fireEvent.click(screen.getByRole("button", { name: "Refresh suggestions" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" })).toBeNull());
      failDelete(new Error("Delete failed"));
      expect(await screen.findByText("Delete failed")).toBeTruthy();
    });

    it("disables Undo while Add & auto search is running and clears Added on refresh", async () => {
      let finishAutoSearch!: (value: unknown) => void;
      apiMock.discovery.mockResolvedValue(feed);
      apiMock.addManagedMedia.mockResolvedValue({
        item: { id: "movie-tmdb-3", kind: "movie", title: recep.title, monitored: true },
        created: true,
      });
      apiMock.autoSearchManaged.mockReturnValueOnce(new Promise(resolve => { finishAutoSearch = resolve; }));
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: /View Recep Ivedik 8 details/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Add & auto search" }));
      expect(await screen.findByRole("dialog", { name: "Add Recep Ivedik 8" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Add & auto search" }));

      const undo = await screen.findByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" }) as HTMLButtonElement;
      await waitFor(() => expect(undo.disabled).toBe(true));
      finishAutoSearch({ attempts: [{ outcome: "no-release" }], remaining: 0 });
      await waitFor(() => expect(undo.disabled).toBe(false));

      apiMock.discovery.mockResolvedValueOnce({ candidates: [doraemon, lost], hidden: [], similar });
      fireEvent.click(screen.getByRole("button", { name: "Refresh suggestions" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" })).toBeNull());
    });

    it("does not offer Undo when a title was already managed before adding", async () => {
      apiMock.discovery.mockResolvedValue(feed);
      apiMock.addManagedMedia.mockResolvedValue({
        item: { id: "movie-tmdb-3", kind: "movie", title: recep.title, monitored: true },
        created: false,
      });
      mount(<DiscoveryView />);
      fireEvent.click(await screen.findByRole("button", { name: /View Recep Ivedik 8 details/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Add" }));
      fireEvent.click(await screen.findByRole("button", { name: "Add only" }));
      expect(await screen.findByText("Recep Ivedik 8 is already managed.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Undo, remove Recep Ivedik 8 from managed titles" })).toBeNull();
    });
  });

  it("still offers search and retry when suggestions fail", async () => {
    apiMock.discovery.mockRejectedValueOnce(new Error("Unavailable"));
    mount(<DiscoveryView />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/No new suggestions/)).toBeTruthy();
    expect(screen.getByRole("textbox", { name: /Title/ })).toBeTruthy();
  });

  it("searches for a title, adds it, and hands release search to managed titles", async () => {
    const openManagedReleases = vi.fn();
    apiMock.searchMedia.mockResolvedValue({
      candidates: [{
        kind: "movie",
        externalId: "tmdb-9001",
        provider: "fixture",
        title: "Fixture Movie",
        year: 2024,
        overview: "Legal fixture metadata.",
      }],
    });
    mount(<DiscoveryView onOpenManagedReleases={openManagedReleases} />);
    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), { target: { value: "Fixture" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByRole("heading", { name: "Fixture Movie", level: 3 })).toBeTruthy();
    expect(await screen.findByText("Available to add")).toBeTruthy();
    expect(apiMock.importDestinations).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    expect(await screen.findByRole("dialog", { name: "Add Fixture Movie" })).toBeTruthy();
    expect(apiMock.importDestinations).toHaveBeenCalledWith("movie");
    fireEvent.click(screen.getByRole("button", { name: "Add & search manually" }));
    expect(await screen.findByText("Fixture Movie added.")).toBeTruthy();
    expect(apiMock.addManagedMedia).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: "tmdb-9001" }),
      expect.objectContaining({ destinationLibraryId: "imports", qualityProfile: "uhd" }),
    );
    expect(openManagedReleases).toHaveBeenCalledWith(expect.objectContaining({ id: "movie-tmdb-9001" }));
  });

  it("searches once for a title passed from the header search", async () => {
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "movie", externalId: "tmdb-12", provider: "tmdb", title: "The Odyssey", year: 2026 }] });
    mount(<DiscoveryView discoverRequest={{ query: "The Odyssey" }} />);
    expect((screen.getByRole("textbox", { name: /Title/ }) as HTMLInputElement).value).toBe("The Odyssey");
    expect(await screen.findByRole("heading", { name: "The Odyssey", level: 3 })).toBeTruthy();
    expect(apiMock.searchMedia).toHaveBeenCalledTimes(1);
    expect(apiMock.searchMedia).toHaveBeenCalledWith("The Odyssey", "all", expect.anything());
    expect(apiMock.addManagedMedia).not.toHaveBeenCalled();
  });

  it("waits for Search and fetches only the details the user opens", async () => {
    const candidate = { kind: "movie", externalId: "tmdb-12", provider: "tmdb", title: "The Odyssey", year: 2026 };
    apiMock.searchMedia.mockResolvedValue({ candidates: [candidate] });
    apiMock.searchDetails.mockResolvedValue({ candidate: { ...candidate, overview: "A return voyage." } });
    mount(<DiscoveryView />);
    const title = screen.getByRole("textbox", { name: /Title/ });
    fireEvent.change(title, { target: { value: "The Od" } });
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 450)));
    expect(apiMock.searchMedia).not.toHaveBeenCalled();
    fireEvent.change(title, { target: { value: "The Odyssey" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const details = await screen.findByRole("button", { name: "The Odyssey: view details" });
    expect(apiMock.searchDetails).not.toHaveBeenCalled();
    fireEvent.click(details);
    const pane = await screen.findByRole("dialog", { name: "The Odyssey" });
    expect(pane.getAttribute("aria-modal")).toBe("false");
    await within(pane).findByText("A return voyage.");
    expect(apiMock.searchDetails).toHaveBeenCalledTimes(1);
    expect(apiMock.searchMedia).toHaveBeenCalledTimes(1);
  });

  it("keeps the query and pauses search buttons when the provider gives a wait time", async () => {
    apiMock.searchMedia.mockRejectedValueOnce(Object.assign(new Error("Limit"), { code: "rate_limited", retryAfterSeconds: 30 }));
    mount(<DiscoveryView />);
    const title = screen.getByRole("textbox", { name: /Title/ }) as HTMLInputElement;
    fireEvent.change(title, { target: { value: "The Odyssey" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText(/Try again in/);
    expect(title.value).toBe("The Odyssey");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(true);
    expect(apiMock.searchMedia).toHaveBeenCalledTimes(1);
  });

  it("shows a recoverable error when hosted metadata is unavailable", async () => {
    apiMock.searchMedia
      .mockRejectedValueOnce(Object.assign(new Error("TMDB is unavailable. Retry the connection."), { code: "unavailable" }))
      .mockResolvedValue({ candidates: [] });
    mount(<DiscoveryView />);
    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), { target: { value: "Fixture" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("TMDB is unavailable. Retry the connection.")).toBeTruthy();
    expect(screen.queryByText("No matching titles.")).toBeNull();
    expect(screen.queryByLabelText("TMDB API key")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(apiMock.searchMedia).toHaveBeenCalledTimes(2));
  });

  it("searches releases for managed media and grabs an accepted result", async () => {
    apiMock.managedMedia.mockResolvedValue({
      items: [{ id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", year: 2024, monitored: true, acquisitionState: "wanted", qualityProfile: "hd" }],
    });
    apiMock.managedReleases.mockResolvedValue({
      item: { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", itemKey: "movie-tmdb-9001" },
      releases: [{
        releaseId: "opaque-release-id",
        title: "Fixture Movie 2024 1080p WEB-DL",
        kind: "torrent",
        sizeBytes: 4_294_967_296,
        publishedAt: "2026-08-26T12:00:00.000Z",
        indexerId: "Fixture Indexer",
        seeders: 30,
        quality: "1080p",
        accepted: true,
        reasons: [
          { code: "preferred_quality", message: "Quality matches the monitoring profile" },
          { code: "seeders_sufficient", message: "Enough seeders" },
          { code: "best_quality_available", message: "Best quality available (1080p)" },
        ],
        rank: 0,
      }, {
        releaseId: "opaque-rejected-id",
        title: "Fixture Movie 2024 720p WEB-DL",
        kind: "torrent",
        sizeBytes: 6_442_450_944,
        publishedAt: "2026-08-26T12:00:00.000Z",
        indexerId: "Fixture Indexer",
        seeders: 2,
        quality: "720p",
        accepted: false,
        reasons: [
          { code: "quality_below_profile", message: "Rejected: quality below the profile minimum" },
          { code: "seeders_below_minimum", message: "Rejected: too few seeders" },
        ],
        overridable: true,
        rank: null,
      }, {
        releaseId: "opaque-blocked-id",
        title: "Fixture Movie 2024 480p HDCAM",
        kind: "nzb",
        sizeBytes: 1_073_741_824,
        publishedAt: "2026-08-26T12:00:00.000Z",
        indexerId: "Fixture Indexer",
        quality: "480p",
        accepted: false,
        reasons: [
          { code: "quality_below_profile", message: "Rejected: quality below the profile minimum" },
          { code: "blacklisted_release", message: "Rejected: release is on the blocklist" },
        ],
        overridable: false,
        rank: null,
      }],
      failures: [],
    });

    const mounted = mount(<ManagedTitlesControl />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Search releases" }).matches(":disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Search releases" }));
    await waitFor(() => expect(window.location.hash).toBe("#/admin/media/releases/movie/movie-tmdb-9001"));
    mounted.unmount();
    mount(<ReleaseSearchPage target={{ kind: "movie", id: "movie-tmdb-9001" }} />);
    expect(await screen.findByRole("heading", { name: "Fixture Movie", level: 1 })).toBeTruthy();
    expect(await screen.findByText("Fixture Movie 2024 1080p WEB-DL")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Filter Quality: 1080p" })).toBeTruthy();
    expect(screen.getByText("4.0 GB")).toBeTruthy();
    expect(screen.getByText("Quality matches the monitoring profile")).toBeTruthy();
    expect(screen.getByText("Enough seeders")).toBeTruthy();
    expect(screen.getByText("Best quality available (1080p)")).toBeTruthy();
    // Every rejected release states its own reasons, also when they are the same.
    expect(screen.getAllByText("Quality below the profile minimum")).toHaveLength(2);
    expect(screen.getByText("Too few seeders")).toBeTruthy();
    expect(screen.queryByText(/common reason/i)).toBeNull();
    expect(screen.getAllByText("Rejected").map(tag => tag.getAttribute("data-state"))).toEqual(["rejected", "rejected"]);
    // A final rejection has no override.
    expect(screen.getAllByRole("button", { name: /^Override rejection of/ })).toHaveLength(1);
    fireEvent.click(screen.getAllByRole("button", { name: "Grab" }).find((button) => !(button as HTMLButtonElement).disabled)!);
    await waitFor(() => expect(apiMock.grabManagedRelease).toHaveBeenCalledWith("movie", "movie-tmdb-9001", "opaque-release-id", undefined, "", "default"));
    expect((await screen.findByText("Release queued.")).closest("article")?.getAttribute("role")).toBe("status");
    expect(screen.getByRole("button", { name: "Open Downloads" })).toBeTruthy();
    apiMock.grabManagedRelease.mockRejectedValueOnce(new Error("The indexer could not provide the release file."));
    fireEvent.click(screen.getAllByRole("button", { name: "Grab" }).find((button) => !(button as HTMLButtonElement).disabled)!);
    const failure = await screen.findByText("The indexer could not provide the release file.");
    expect(failure.closest("[role=\"alert\"]")?.getAttribute("data-testid")).toBe("inline-notice");
    expect(screen.queryAllByText("The indexer could not provide the release file.")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Download failed" }));
    await waitFor(() => expect(screen.queryByText("The indexer could not provide the release file.")).toBeNull());
    fireEvent.change(screen.getByLabelText("Search indexers"), { target: { value: "custom release query" } });
    await waitFor(() => expect(apiMock.managedReleases).toHaveBeenLastCalledWith("movie", "movie-tmdb-9001", expect.any(AbortSignal), undefined, "custom release query", "default"));
  });

  it.each([["the first wanted episode", "S02E04", "S02E04"], ["S01E01 when nothing is wanted", undefined, "S01E01"]])("opens the release search of a show on %s", async (_name, wantedEpisodeKey, expected) => {
    apiMock.managedMediaDetail.mockResolvedValue({ item: { id: "series-1", kind: "series", title: "Severance", monitored: true, manualFields: [], ...(wantedEpisodeKey ? { wantedEpisodeKey } : {}),
      episodes: ["S00E01", "S00E02", "S01E01", "S01E02", "S02E04"].map(episodeKey => ({ episodeKey, title: episodeKey })) }, files: [] });
    mount(<ReleaseSearchPage target={{ kind: "series", id: "series-1" }} />);
    await waitFor(() => expect((screen.getByLabelText("Episode") as HTMLSelectElement).value).toBe(expected));
    await waitFor(() => expect(apiMock.managedReleases).toHaveBeenCalled());
    // No search for another episode ran first.
    expect(apiMock.managedReleases.mock.calls.map(call => call[3])).toEqual([expected]);
  });

  it("names the indexers that failed during a release search", async () => {
    apiMock.managedReleases.mockResolvedValue({ item: { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", itemKey: "movie-tmdb-9001" }, releases: [], failures: [
      { indexerId: "one", name: "Slow Indexer", reason: "unavailable", message: "Slow Indexer did not answer within 10 seconds" },
      { indexerId: "plugin", reason: "unavailable" },
    ] });
    mount(<ReleaseSearchPage target={{ kind: "movie", id: "movie-tmdb-9001" }} />);
    expect(await screen.findByText("Slow Indexer did not answer within 10 seconds. 1 indexer connection failed. Check Acquisition → Indexers.")).toBeTruthy();
  });

  it("downloads a rejected release only after its reasons are confirmed", async () => {
    const item = { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true, episodes: [] };
    apiMock.managedMediaDetail.mockResolvedValue({ item, files: [{ fileId: "copy", libraryId: "movies", path: "/Movies/Fixture Movie 480p.mkv", quality: "480p" }] });
    apiMock.managedReleases.mockResolvedValue({
      item, failures: [], releases: [{
        releaseId: "cam", title: "Fixture.Movie.2024.720p.HDTC.x264", kind: "nzb", sizeBytes: 4_294_967_296,
        publishedAt: "2026-08-26T12:00:00.000Z", indexerId: "fixture", quality: "720p", accepted: false, overridable: true, rank: null,
        reasons: [{ code: "quality_below_profile", message: "Rejected: quality below the profile minimum" }, { code: "size_exceeds_limit", message: "Rejected: size exceeds the configured limit" }, { code: "cinema_recording_not_allowed", message: "Rejected: recorded in a cinema (CAM or telesync)" }],
      }],
    });
    mount(<ReleaseSearchPage target={{ kind: "movie", id: "movie-tmdb-9001" }} />);
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Override rejection of Fixture.Movie.2024.720p.HDTC.x264" }));
      return screen.findByRole("dialog", { name: "Download this rejected release?" });
    };
    let dialog = await open();
    expect(within(dialog).getByText("Size exceeds the configured limit")).toBeTruthy();
    expect(dialog.textContent).toContain("cinema recording");
    expect(dialog.textContent).toContain("replaces the current 480p copy");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMock.grabManagedRelease).not.toHaveBeenCalled();

    dialog = await open();
    apiMock.grabManagedRelease.mockRejectedValueOnce(new Error("The rejection reasons changed."));
    fireEvent.click(within(dialog).getByRole("button", { name: "Download anyway" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("The rejection reasons changed.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Download anyway" }));
    await screen.findByText("Release queued.");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apiMock.grabManagedRelease).toHaveBeenLastCalledWith("movie", "movie-tmdb-9001", "cam", undefined, "", "default", ["quality_below_profile", "size_exceeds_limit", "cinema_recording_not_allowed"]);
  });

  it("shows why a release is blocked and allows it again", async () => {
    const item = { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true, episodes: [] };
    const release = { releaseId: "blocked", title: "Fixture.Movie.2024.1080p.WEB-DL", kind: "nzb", sizeBytes: 4_294_967_296, publishedAt: "2026-08-26T12:00:00.000Z",
      indexerId: "fixture", quality: "1080p", accepted: false, overridable: false, rank: null, reasons: [{ code: "blacklisted_release", message: "Rejected: release is on the blocklist" }],
      blocked: { id: "block-id", reason: "Removed from Downloads. Too many articles are missing.", since: "2026-12-20T12:00:00.000Z" } };
    apiMock.managedMediaDetail.mockResolvedValue({ item, files: [] });
    apiMock.managedReleases.mockResolvedValue({ item, failures: [], releases: [release] });
    mount(<ReleaseSearchPage target={{ kind: "movie", id: "movie-tmdb-9001" }} />);
    expect(await screen.findByText(release.title)).toBeTruthy();
    expect(screen.queryByRole("button", { name: `Allow again: ${release.title}` })).toBeTruthy();
    expect((await screen.findByText(/Too many articles are missing/)).textContent).toMatch(/^Since .*2026: Removed from Downloads\. Too many articles are missing\.$/);
    expect(screen.getByText("Blocked")).toBeTruthy();
    expect(screen.queryByText("Release is on the blocklist")).toBeNull();
    const button = () => screen.findByRole("button", { name: "Allow again: Fixture.Movie.2024.1080p.WEB-DL" });

    // A failure stays on the page, and the release stays blocked.
    apiMock.allowManagedRelease.mockRejectedValueOnce(new Error("The server did not answer."));
    fireEvent.click(await button());
    expect(await screen.findByText("The server did not answer.")).toBeTruthy();

    apiMock.allowManagedRelease.mockResolvedValue({ allowed: true });
    apiMock.managedReleases.mockResolvedValue({ item, failures: [], releases: [{ ...release, blocked: undefined, accepted: true, reasons: [], rank: 0 }] });
    fireEvent.click(await button());
    await waitFor(() => expect(apiMock.allowManagedRelease).toHaveBeenLastCalledWith("movie", "movie-tmdb-9001", "block-id"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Grab" }).matches(":disabled")).toBe(false));
    expect(screen.queryByText("Blocked")).toBeNull();
    expect(screen.queryByText("The server did not answer.")).toBeNull();
  });

  it("keeps a blocked release on the first page, apart from rejected ones, and names an earlier attempt", async () => {
    const item = { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true, episodes: [] };
    const release = (id: string, more: object) => ({ releaseId: id, title: `Fixture.Movie.${id}`, kind: "nzb", sizeBytes: 4_294_967_296, publishedAt: "2026-08-26T12:00:00.000Z",
      indexerId: "fixture", quality: "1080p", accepted: false, overridable: false, rank: null, reasons: [], ...more });
    const at = "2026-12-18T12:00:00.000Z";
    const rejected = { code: "quality_below_profile", message: "Rejected: quality below the profile minimum" }, onList = { code: "blacklisted_release", message: "Rejected: release is on the blocklist" };
    apiMock.managedMediaDetail.mockResolvedValue({ item, files: [] });
    apiMock.managedReleases.mockResolvedValue({ item, failures: [], releases: [
      ...Array.from({ length: 30 }, (_, rank) => release(`good-${rank}`, { accepted: true, rank, ...(rank === 1 ? { previousAttempt: { at, outcome: "failed", reason: "The archive is damaged." } } : {}) })),
      release("rejected", { overridable: true, reasons: [rejected] }),
      release("blocked", { reasons: [rejected, onList], blocked: { id: "block-id", reason: "Removed from Downloads. Too many articles are missing.", since: at }, previousAttempt: { at, outcome: "failed", reason: "Too many articles are missing." } }),
    ] });
    mount(<ReleaseSearchPage target={{ kind: "movie", id: "movie-tmdb-9001" }} />);
    const tag = await screen.findByText("Blocked");
    expect(tag.getAttribute("data-state")).toBe("blocked");
    const names = screen.getAllByText(/^Fixture\.Movie\./).map(node => node.textContent);
    expect(names).toHaveLength(25);
    expect(names.slice(0, 3)).toEqual(["Fixture.Movie.good-0", "Fixture.Movie.blocked", "Fixture.Movie.good-1"]);
    // The block comes first, and the failure that it names is not repeated.
    const reasons = [...tag.parentElement!.querySelectorAll("li")].map(node => node.textContent);
    expect(reasons).toEqual([expect.stringMatching(/^Since .*2026: Removed from Downloads\. Too many articles are missing\.$/), "Quality below the profile minimum", expect.stringMatching(/^Tried on .*2026$/)]);
    expect(screen.getByText(/^Tried on .*2026: The archive is damaged\.$/)).toBeTruthy();
    // Only the two explicit actions exist: no Grab and no Override on the blocked release.
    expect(screen.getByRole("button", { name: "Allow again: Fixture.Movie.blocked" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Override rejection of Fixture.Movie.blocked" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Grab" })).toHaveLength(24);
    expect(apiMock.grabManagedRelease).not.toHaveBeenCalled();
  });

  it("keeps Current copy to one line and opens the file details on demand", async () => {
    const item = { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true, episodes: [] };
    apiMock.managedMediaDetail.mockResolvedValue({ item, files: [{ fileId: "copy", libraryId: "movies", path: "/Movies/Fixture Movie.mkv", quality: "unknown" }] });
    const view = mount(<ReleaseSearchPage target={{ kind: "movie", id: "movie-tmdb-9001" }} />);
    const copy = await screen.findByRole("region", { name: "Current copy" });
    expect(within(copy).getByText("Quality not confirmed")).toBeTruthy();
    expect(within(copy).getByText("Fixture Movie.mkv").closest("[hidden]")).toBeTruthy();
    expect(within(copy).queryByRole("button", { name: "Auto search" })).toBeNull();
    fireEvent.click(within(copy).getByRole("button", { name: "File details" }));
    expect(within(copy).getByText("Fixture Movie.mkv").closest("[hidden]")).toBeNull();
    expect(within(copy).getByText(/Identify the file first/)).toBeTruthy();
    view.unmount();

    // Without a file there is nothing to open, and Auto search is the next step.
    apiMock.managedMediaDetail.mockResolvedValue({ item, files: [] });
    mount(<ReleaseSearchPage target={{ kind: "movie", id: "movie-tmdb-9001" }} />);
    const empty = await screen.findByRole("region", { name: "Current copy" });
    expect(within(empty).getByText("No file yet, wanted")).toBeTruthy();
    expect(within(empty).queryByRole("button", { name: /details/ })).toBeNull();
    expect(within(empty).getByRole("button", { name: "Auto search" })).toBeTruthy();
  });

  it.each(["S06E01", "S06E02"])("shows a two-episode file as the current copy of %s", async (episodeKey) => {
    apiMock.managedMediaDetail.mockResolvedValue({
      item: { id: "series-x", kind: "series", title: "Lost", monitored: true, episodes: ["S06E01", "S06E02", "S06E03"].map(key => ({ episodeKey: key, title: key })) },
      files: [{ fileId: "f1", libraryId: "series", itemKey: "series-x:S06E01-E02", versionId: "default", path: "/tv/Lost/Season 06/Lost - S06E01-E02.mkv", quality: "1080p" }],
    });
    apiMock.managedReleases.mockResolvedValue({ item: { id: "series-x", kind: "series", title: "Lost", monitored: true, episodes: [] }, failures: [], releases: [{
      releaseId: "better", title: `Lost.${episodeKey}.2160p.WEB-DL`, kind: "nzb", sizeBytes: 4_294_967_296, publishedAt: "2026-08-26T12:00:00.000Z",
      indexerId: "fixture", quality: "2160p", accepted: false, overridable: true, rank: null, reasons: [{ code: "size_exceeds_limit", message: "Rejected: size exceeds the configured limit" }],
    }] });
    mount(<ReleaseSearchPage target={{ kind: "series", id: "series-x", episodeKey }} />);
    // A new download replaces this file. The page says so before it starts.
    fireEvent.click(await screen.findByRole("button", { name: `Override rejection of Lost.${episodeKey}.2160p.WEB-DL` }));
    const dialog = await screen.findByRole("dialog", { name: "Download this rejected release?" });
    expect(dialog.textContent).toContain("replaces the current 1080p copy");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const copy = await screen.findByRole("region", { name: `Current copy · ${episodeKey}` });
    expect(within(copy).queryByText(/No file yet/)).toBeNull();
    expect(within(copy).getByText("Lost - S06E01-E02.mkv")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Episode"), { target: { value: "S06E03" } });
    expect(within(await screen.findByRole("region", { name: "Current copy · S06E03" })).getByText("No file yet, wanted")).toBeTruthy();
  });

  it("corrects a local file to a series without changing existing monitoring", async () => {
    apiMock.catalogPage.mockResolvedValue({ items: [{ fileId: "local-episode", path: "/Movies/Lanterns - S01E01 - Pilot.mkv", itemKey: "movie-lanterns", libraryId: "local" }], page: 1, total: 1, totalPages: 1 });
    apiMock.managedMedia.mockResolvedValue({ items: [{ id: "series-lanterns", kind: "series", provider: "tmdb", externalId: "123", title: "Lanterns", monitored: true }] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "series", provider: "tmdb", externalId: "123", title: "Lanterns", year: 2026, overview: "Series overview" }] });
    mount(<MatchingPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Change match of Lanterns S01E01" }));
    expect(await screen.findByRole("dialog", { name: "Match Lanterns S01E01" })).toBeTruthy();
    expect((screen.getByLabelText("Media type") as HTMLSelectElement).value).toBe("series");
    fireEvent.click(await screen.findByRole("button", { name: "Use this series" }));
    await waitFor(() => expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-lanterns", "local-episode", "S01E01"));
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
    expect(apiMock.addManagedMedia).not.toHaveBeenCalled();
  });

  it("rounds the match rate without hiding a gap", () => {
    expect(matchedPercent(6480, 8000)).toBe("81%");
    expect(matchedPercent(7999, 8000)).toBe(">99%");
    expect(matchedPercent(1, 8000)).toBe("<1%");
    expect(matchedPercent(8000, 8000)).toBe("100%");
    expect(matchedPercent(0, 8000)).toBe("0%");
  });

  it("shows the library match rate on Managed titles with one link to the unmatched files", async () => {
    apiMock.managedMediaPage.mockResolvedValue({
      items: [{ id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true }],
      total: 1, tags: [], facets: {}, summary: { libraryFiles: 8000, matchedFiles: 6480 },
    });
    mount(<ManagedTitlesControl />);
    // Wanted titles without a file are not part of this count.
    const summary = await screen.findByTestId("library-match");
    expect(summary.textContent).toContain("81% of library files matched (6,480 of 8,000)");
    const link = within(summary).getByRole("link", { name: "Match 1,520 unmatched files" });
    expect(link.getAttribute("href")).toBe("#/admin/media/matching?match=unmatched");
    // Matching has its own page: no file grid, no retry and no match pane here.
    expect(screen.queryByTestId("local-files-grid")).toBeNull();
    expect(screen.queryByRole("button", { name: /Show local files/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry automatic matching" })).toBeNull();
    expect(apiMock.catalogPage).not.toHaveBeenCalled();
  });

  it("opens on the unmatched files and loads the rate again after a match", async () => {
    let matched = 6480;
    catalogFixture(() => ({ all: 8000, unmatched: 8000 - matched }), [{ fileId: "file-1", libraryId: "movies", itemKey: "existing:abc", matched: false, path: "/media/movies/Fixture Movie (2024) Directors Cut Remastered 2160p.mkv", quality: "2160p", method: "existing", importedAt: "2026-08-26T00:00:00.000Z" }]);
    apiMock.managedMedia.mockResolvedValue({ items: [{ id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true, provider: "tmdb", externalId: "9001" }] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "movie", provider: "tmdb", externalId: "9001", title: "Fixture Movie", year: 2024 }] });
    mount(<MatchingPage />);

    // The grid always shows on Files. Its rate comes from catalog counts, not the title list.
    const summary = await screen.findByTestId("library-match");
    await waitFor(() => expect(summary.textContent).toContain("81% of library files matched (6,480 of 8,000)"));
    expect(apiMock.managedMediaPage).not.toHaveBeenCalled();
    const shortcutGrid = await screen.findByTestId("local-files-grid");
    await waitFor(() => expect(apiMock.catalogPage).toHaveBeenCalledWith(expect.objectContaining({ match: "unmatched", search: "", page: 1, pageSize: 25 })));
    // The queue is the view, so the rate needs no second shortcut to it.
    expect(within(summary).queryByRole("button", { name: /Review/ })).toBeNull();

    // Identifying a file refreshes the rate and the file list.
    const before = rateCalls();
    matched = 6481;
    fireEvent.click(await within(shortcutGrid).findByRole("button", { name: "Match Fixture Movie (2024)" }));
    fireEvent.click(await screen.findByRole("button", { name: "Use this movie" }));
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalledWith("movie", "movie-tmdb-9001", "file-1", undefined, "default"));
    await waitFor(() => expect(summary.textContent).toContain("(6,481 of 8,000)"));
    expect(rateCalls()).toBeGreaterThan(before);
    expect(await screen.findByText("Matched Fixture Movie (2024) to Fixture Movie.")).toBeTruthy();
  });

  it("opens the Files grid with the view from the address", async () => {
    catalogFixture(() => ({ all: 3, unmatched: 1 }));
    mount(<MatchingPage target={{ match: "matched" }} />);
    await screen.findByTestId("local-files-grid");
    await waitFor(() => expect(apiMock.catalogPage).toHaveBeenCalledWith(expect.objectContaining({ match: "matched", pageSize: 25 })));
    expect((screen.getByRole("radio", { name: "Matched" }) as HTMLInputElement).checked).toBe(true);
    expect(apiMock.catalogPage).not.toHaveBeenCalledWith(expect.objectContaining({ pageSize: 25, match: "unmatched" }));
  });

  it("links to Matching without a count when every file is matched, and hides the line for an empty library", async () => {
    apiMock.managedMediaPage.mockResolvedValue({ items: [], total: 0, tags: [], facets: {}, summary: { libraryFiles: 12, matchedFiles: 12 } });
    mount(<ManagedTitlesControl />);
    const summary = await screen.findByTestId("library-match");
    expect(summary.textContent).toContain("100% of library files matched (12 of 12)");
    expect(within(summary).getByRole("link", { name: "Open Matching" }).getAttribute("href")).toBe("#/admin/media/matching");
    expect(within(summary).queryByRole("button")).toBeNull();
    cleanup();
    apiMock.managedMediaPage.mockResolvedValue({ items: [], total: 0, tags: [], facets: {}, summary: { libraryFiles: 0, matchedFiles: 0 } });
    mount(<ManagedTitlesControl />);
    await screen.findByText("No matching managed titles.");
    expect(screen.queryByTestId("library-match")).toBeNull();
  });

  // The admin header owns the poll. Managed titles reads its cached status.
  function MatchingHeader() {
    useCatalogRematch();
    return null;
  }

  it("shows a wait on reload and flags stale counts when the update fails", async () => {
    catalogFixture(() => ({ all: 50, unmatched: 40 }));
    apiMock.catalogRematch.mockResolvedValueOnce({ state: "running", total: 40, checked: 1, matched: 1, errors: 0,
      stage: "metadata", fileName: "House.S03E01.mkv", serverNow: 100000, retryAt: 142000, waitReason: "gateway" }).mockRejectedValue(new Error("offline"));
    mount(<><MatchingHeader /><MatchingPage /></>);
    const summary = await screen.findByTestId("library-match");
    expect(await within(summary).findByText(/Metadata gateway limit · Retrying in 4[0-2] s/)).toBeTruthy();
    expect(within(summary).getByText("House.S03E01.mkv")).toBeTruthy();
    expect(await within(summary).findByText(/No recent update/, undefined, { timeout: 5000 })).toBeTruthy();
    expect(within(summary).getByText(/Checked 1 of 40/)).toBeTruthy();
  });

  it("retries automatic matching, shows its progress and loads the counts again when it ends", async () => {
    let matchedFiles = 6480;
    catalogFixture(() => ({ all: 8000, unmatched: 8000 - matchedFiles }));
    apiMock.startCatalogRematch.mockResolvedValue({ state: "running", total: 1600, checked: 0, matched: 0, errors: 0 });
    mount(<><MatchingHeader /><MatchingPage /></>);
    const summary = await screen.findByTestId("library-match");
    expect(await within(summary).findByText(/unmatched files of enabled libraries/)).toBeTruthy();
    const before = rateCalls();
    apiMock.catalogRematch.mockResolvedValue({ state: "running", total: 1600, checked: 400, matched: 25, errors: 2 });
    fireEvent.click(within(summary).getByRole("button", { name: "Retry automatic matching" }));
    expect(await within(summary).findByText("Checked 0 of 1,600 files. 0 files matched, 0 errors.")).toBeTruthy();
    expect(within(summary).getByRole("progressbar", { name: "Retry progress" })).toBeTruthy();
    expect((within(summary).getByRole("button", { name: "Retry is running" }) as HTMLButtonElement).disabled).toBe(true);
    matchedFiles = 6600;
    apiMock.catalogRematch.mockResolvedValue({ state: "completed", total: 1600, checked: 1600, matched: 120, errors: 3 });
    expect(await within(summary).findByText("Last retry: 120 of 1,600 files matched, 3 errors.", undefined, { timeout: 5000 })).toBeTruthy();
    await waitFor(() => expect(summary.textContent).toContain("(6,600 of 8,000)"));
    expect(rateCalls()).toBeGreaterThan(before);
    expect(apiMock.startCatalogRematch).toHaveBeenCalledTimes(1);
  }, 10_000);

  it("loads the counts again when the retry ends before the server answers, and shows a start error", async () => {
    let matchedFiles = 6480;
    catalogFixture(() => ({ all: 8000, unmatched: 8000 - matchedFiles }));
    apiMock.startCatalogRematch.mockRejectedValueOnce(new Error("Matching is unavailable while a library scan runs."));
    mount(<><MatchingHeader /><MatchingPage /></>);
    const summary = await screen.findByTestId("library-match");
    fireEvent.click(await within(summary).findByRole("button", { name: "Retry automatic matching" }));
    expect((await within(summary).findByRole("alert")).textContent).toContain("Matching is unavailable while a library scan runs.");

    matchedFiles = 6482;
    apiMock.startCatalogRematch.mockResolvedValueOnce({ state: "completed", total: 4, checked: 4, matched: 2, errors: 0 });
    fireEvent.click(within(summary).getByRole("button", { name: "Retry automatic matching" }));
    await waitFor(() => expect(summary.textContent).toContain("(6,482 of 8,000)"));
    expect(within(summary).getAllByText("Last retry: 2 of 4 files matched.")).toHaveLength(1);
    expect(within(summary).queryByRole("alert")).toBeNull();
  });

  it("keeps the final playback warning visible after the last unmatched file is matched", async () => {
    apiMock.catalogRematch.mockResolvedValue({ state: "completed", total: 1, checked: 1, matched: 1, errors: 0, message: "Restart the server before playback." });
    mount(<><MatchingHeader /><LocalCatalogFiles summary={{ libraryFiles: 12, matchedFiles: 12 }} onMatch={() => {}} /></>);
    expect(await screen.findByText(/Restart the server before playback/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry automatic matching" })).toBeNull();
  });

  const EPISODE_PATH = "/media/TV/Agents Of S H I E L D/Season 5/Agents.Of.S.H.I.E.L.D.S05E01.1080p.mkv";
  const groupFile = (n: number, itemKey = `existing:e${n}`) => ({ fileId: `ep-${n}`, itemKey, libraryId: "tv", libraryName: "TV", folder: "Agents Of S H I E L D/Season 5", fileName: `Agents.Of.S.H.I.E.L.D.S05E0${n}.1080p.mkv`, episodeKey: `S05E0${n}` });
  const shield = { id: "series-shield", kind: "series", provider: "tmdb", externalId: "1403", title: "Marvel's Agents of S.H.I.E.L.D.", monitored: false };
  const openEpisode = async (client?: QueryClient) => {
    apiMock.catalogPage.mockResolvedValue({ items: [{ fileId: "ep-1", libraryId: "tv", itemKey: "existing:e1", matched: false, path: EPISODE_PATH, quality: "1080p", method: "existing", importedAt: "2026-12-13T00:00:00.000Z" }], page: 1, pageSize: 25, total: 1, totalPages: 1 });
    apiMock.managedMedia.mockResolvedValue({ items: [shield] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ ...shield, year: 2013, overview: "" }] });
    mount(<MatchingPage />, client);
    const grid = await screen.findByTestId("local-files-grid");
    // A readable name and episode, the full path, and no opaque key.
    expect(await within(grid).findByText("Agents Of S H I E L D")).toBeTruthy();
    expect(within(grid).getByText("S05E01")).toBeTruthy();
    expect(within(grid).getByText(EPISODE_PATH)).toBeTruthy();
    expect(within(grid).queryByText("existing:e1")).toBeNull();
    fireEvent.click(within(grid).getByRole("button", { name: "Match Agents Of S H I E L D S05E01" }));
    return screen.findByRole("dialog", { name: "Match Agents Of S H I E L D S05E01" });
  };

  it("opens a skipped file link on its own even if the group still has other episodes", async () => {
    apiMock.catalogItem.mockResolvedValueOnce({ item: { ...groupFile(1), matched: false, path: EPISODE_PATH, quality: "1080p" } });
    apiMock.seriesGroup.mockResolvedValueOnce({ files: [groupFile(1), groupFile(2)] });
    mount(<MatchingPage target={{ fileId: "ep-1" }} />);
    const dialog = await screen.findByRole("dialog");
    const single = await within(dialog).findByRole("radio", { name: "This file only" });
    expect((single as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText("Episode") as HTMLInputElement).value).toBe("S05E01");
  });

  it("keeps the result after the linked episode refreshes as matched", async () => {
    const file = { ...groupFile(1), path: EPISODE_PATH, quality: "1080p" };
    apiMock.catalogItem.mockResolvedValueOnce({ item: { ...file, matched: false } })
      .mockResolvedValue({ item: { ...file, matched: true, itemKey: shield.id + ":S05E01" } });
    apiMock.seriesGroup.mockResolvedValueOnce({ files: [groupFile(1), groupFile(2)] });
    apiMock.managedMedia.mockResolvedValue({ items: [shield] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [shield] });
    apiMock.matchSeriesGroup.mockResolvedValueOnce({ title: shield.title, matched: 2, unchanged: 0, skipped: 0, failed: 0,
      outcomes: [1, 2].map(n => ({ ...groupFile(n), status: "matched" })), warnings: [] });
    mount(<MatchingPage target={{ fileId: "ep-1" }} />);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("radio", { name: "All 2 files" }));
    const match = await within(dialog).findByRole("button", { name: "Match 2 files to " + shield.title });
    await waitFor(() => expect((match as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(match);
    expect(await within(dialog).findByText("2 files now play as " + shield.title)).toBeTruthy();
    expect(apiMock.seriesGroup).toHaveBeenCalledTimes(1);
  });

  it("matches every unmatched episode of a show with one series choice and keeps the outcome", async () => {
    const files = [groupFile(1), groupFile(2), groupFile(3)];
    apiMock.seriesGroup.mockResolvedValueOnce({ files });
    apiMock.matchSeriesGroup.mockImplementation(async () => {
      // After the match the group has no unmatched files, so a refresh finds nothing.
      apiMock.seriesGroup.mockRejectedValue(Object.assign(new Error("This series is not in the library."), { status: 404 }));
      return { title: shield.title, matched: 3, unchanged: 0, skipped: 0, failed: 0, outcomes: [], warnings: [] };
    });
    const dialog = await openEpisode();
    expect(apiMock.seriesGroup).toHaveBeenCalledWith("ep-1", expect.any(AbortSignal), { unmatchedOnly: true });
    expect((await within(dialog).findByRole("radio", { name: "All 3 files" }) as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByLabelText("Files to correct").textContent).toContain("3 files without a match");
    expect((within(dialog).getByRole("textbox", { name: "Find series" }) as HTMLInputElement).value).toBe("Agents Of S H I E L D");
    fireEvent.click(await within(dialog).findByRole("button", { name: `Match 3 files to ${shield.title}` }));
    await waitFor(() => expect(apiMock.matchSeriesGroup).toHaveBeenCalledWith("series-shield", "ep-1", files, { unmatchedOnly: true, allowLocalEpisodes: true }));
    expect(await within(dialog).findByText(`3 files now play as ${shield.title}`)).toBeTruthy();
    await waitFor(() => expect(apiMock.seriesGroup.mock.calls.length).toBeGreaterThan(1));
    expect(within(dialog).getByText(`3 files now play as ${shield.title}`)).toBeTruthy();
    expect(within(dialog).queryByRole("radio")).toBeNull();
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
  });

  it("updates a changed group and clears its error after matching one file", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiMock.seriesGroup.mockResolvedValueOnce({ files: [groupFile(1), groupFile(2), groupFile(3)] })
      .mockResolvedValue({ files: [groupFile(1), groupFile(2)] });
    apiMock.matchSeriesGroup.mockRejectedValueOnce(Object.assign(new Error("Group changed"), { status: 409 }));
    apiMock.matchManagedMedia.mockResolvedValueOnce({ matched: true, itemKey: "series-shield:S05E01" });
    const dialog = await openEpisode(client);
    fireEvent.click(await within(dialog).findByRole("button", { name: `Match 3 files to ${shield.title}` }));
    await within(dialog).findByText("Group changed");
    expect(within(dialog).getByRole("radio", { name: "All 2 files" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("radio", { name: "This file only" }));
    const single = await within(dialog).findByRole("button", { name: "Use this series" });
    await waitFor(() => expect((single as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(single);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(client.getMutationCache().findAll({ mutationKey: ["media", "series-group-match"] })).toHaveLength(0);
  });

  it("offers only the single file when the group holds a matched file, and shows errors in the pane", async () => {
    apiMock.seriesGroup.mockResolvedValueOnce({ files: [groupFile(1), groupFile(2, "series-shield:S05E02")] });
    apiMock.matchManagedEpisode.mockRejectedValueOnce(new Error("Episode S05E01 is not in this series."));
    const dialog = await openEpisode();
    expect(await within(dialog).findByText("1 file in this group is already matched. Only this file can be matched here.")).toBeTruthy();
    expect(within(dialog).queryByRole("radio")).toBeNull();
    expect((within(dialog).getByRole("textbox", { name: "Episode" }) as HTMLInputElement).value).toBe("S05E01");
    fireEvent.click(await within(dialog).findByRole("button", { name: "Use this series" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Episode S05E01 is not in this series.");
    expect(apiMock.matchSeriesGroup).not.toHaveBeenCalled();
  });

  it("waits for the current file count on reopen and keeps focus on the scope choice", async () => {
    apiMock.seriesGroup.mockResolvedValueOnce({ files: [groupFile(1), groupFile(2)] });
    const first = await openEpisode();
    await within(first).findByRole("radio", { name: "All 2 files" });
    fireEvent.click(within(first).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    let resolveGroup!: (value: unknown) => void;
    apiMock.seriesGroup.mockReturnValueOnce(new Promise(resolve => { resolveGroup = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Match Agents Of S H I E L D S05E01" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("radio")).toBeNull();
    resolveGroup({ files: [groupFile(1), groupFile(2), groupFile(3)] });
    await within(dialog).findByRole("radio", { name: "All 3 files" });
    const single = within(dialog).getByRole("radio", { name: "This file only" });
    single.focus();
    fireEvent.click(single);
    expect(within(dialog).getByRole("textbox", { name: "Episode" })).toBeTruthy();
    expect(document.activeElement).toBe(single);
  });

  it("waits for the group instead of switching forms, and can match only this file", async () => {
    let resolveGroup: (value: unknown) => void = () => undefined;
    apiMock.seriesGroup.mockReturnValueOnce(new Promise(resolve => { resolveGroup = resolve; }));
    apiMock.matchManagedEpisode.mockResolvedValueOnce({ matched: true, itemKey: "series-shield:S05E01" });
    const dialog = await openEpisode();
    expect(within(dialog).getByRole("status").textContent).toContain("Looking for other unmatched episodes");
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Match only this file" }));
    // The group arrives after the choice: the form must not switch.
    resolveGroup({ files: [groupFile(1), groupFile(2)] });
    await act(async () => { await Promise.resolve(); });
    expect(within(dialog).queryByRole("radio")).toBeNull();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Use this series" }));
    await waitFor(() => expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-shield", "ep-1", "S05E01"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Match Agents Of S H I E L D S05E01" })).toBeNull());
  });

  it("opens release search for the wanted series episode", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiMock.managedMedia.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
      items: [{
        id: "series-recovery",
        kind: "series",
        title: "Recovery Series",
        monitored: true,
        acquisitionState: "wanted",
        qualityProfile: "hd",
      }],
      };
    });
    apiMock.managedReleases.mockResolvedValue({
      item: {
        id: "series-recovery",
        kind: "series",
        title: "Recovery Series S02E03",
        itemKey: "series-recovery:S02E03",
      },
      releases: [],
      failures: [],
    });

    function RoutedAcquisition() {
      const [releaseTarget, setReleaseTarget] = React.useState<React.ComponentProps<typeof ManagedTitlesControl>["releaseTarget"]>(null);
      return (
        <>
          <AcquisitionControl adminId="admin-1" activeSection="downloads" onSearchManagedReleases={setReleaseTarget} />
          <ManagedTitlesControl releaseTarget={releaseTarget} onReleaseTargetOpened={() => setReleaseTarget(null)} />
        </>
      );
    }

    mount(<RoutedAcquisition />, client);
    fireEvent.click(screen.getByRole("tab", { name: "Wanted" }));
    fireEvent.click(await screen.findByRole("button", { name: "Search releases" }));

    await waitFor(() => expect(window.location.hash).toBe("#/admin/media/releases/series/series-recovery/S02E03"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens release search directly from Add & search even when the title is not on page 1 of managed titles", async () => {
    const onOpenRelease = vi.fn();
    const onNavigate = vi.fn();
    apiMock.searchMedia.mockResolvedValue({
      candidates: [{
        kind: "movie",
        externalId: "tmdb-odyssey",
        provider: "tmdb",
        title: "The Odyssey",
        year: 2026,
        overview: "Epic adaptation.",
      }],
    });
    apiMock.addManagedMedia.mockResolvedValue({
      created: true,
      item: { id: "movie-the-odyssey", kind: "movie", title: "The Odyssey", year: 2026, monitored: true },
    });
    apiMock.managedMediaPage.mockResolvedValue({
      items: [{ id: "movie-500-days", kind: "movie", title: "(500) Days of Summer", year: 2009, monitored: true }],
      total: 40,
      tags: [],
      facets: {},
    });

    const first = mount(
      <ControlPage area="media" child="discover" adminId="admin-1" onNavigate={onNavigate} onOpenRelease={onOpenRelease} />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), { target: { value: "The Odyssey" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByRole("heading", { name: "The Odyssey", level: 3 })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    expect(await screen.findByRole("dialog", { name: "Add The Odyssey" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add & search manually" }));
    await waitFor(() => expect(onOpenRelease).toHaveBeenCalledWith({ kind: "movie", id: "movie-the-odyssey" }));
    expect(onNavigate).not.toHaveBeenCalled();
    first.unmount();

    const onOpened = vi.fn();
    window.location.hash = "#/admin/media/managed";
    mount(
      <ManagedTitlesControl
        releaseTarget={{ kind: "movie", id: "movie-the-odyssey" }}
        onReleaseTargetOpened={onOpened}
      />,
    );
    await waitFor(() => expect(window.location.hash).toBe("#/admin/media/releases/movie/movie-the-odyssey"));
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("The wanted item is no longer managed.")).toBeNull();
  });

  it("edits managed metadata and matches an existing catalog file", async () => {
    const item = {
      id: "movie-tmdb-9001",
      kind: "movie" as const,
      title: "Fixture Movie",
      year: 2024,
      overview: "Provider overview.",
      monitored: true,
      destinationLibraryId: "movies",
      qualityProfile: "hd",
      minimumAvailability: "released",
      manualFields: [],
    };
    apiMock.managedMedia.mockResolvedValue({ items: [item] });
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...item, episodes: [] }, files: [] });
    apiMock.catalogPage.mockResolvedValue({
      items: [{ fileId: "file-1", libraryId: "movies", itemKey: "unmatched", path: "/media/movies/Fixture Movie.mkv", quality: "1080p", method: "existing", importedAt: "2026-08-26T00:00:00.000Z" }],
      page: 1,
      pageSize: 200,
      total: 1,
      totalPages: 1,
    });

    mount(<ManagedTitlePage kind="movie" id="movie-tmdb-9001" />);
    await screen.findByRole("heading", { name: "Fixture Movie", level: 1 });
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), { target: { value: "Manual Fixture Movie" } });
    expect(screen.getByText("You have unsaved changes.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(apiMock.updateManagedMedia).toHaveBeenCalledWith(
      "movie",
      "movie-tmdb-9001",
      expect.objectContaining({ title: "Manual Fixture Movie", qualityProfile: "hd" }),
    ));

    expect(await screen.findByText("All changes saved.")).toBeTruthy();
    expect(apiMock.catalogPage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByRole("option", { name: "Fixture Movie.mkv · 1080p" });
    fireEvent.change(await screen.findByLabelText("Catalog file"), { target: { value: "file-1" } });
    // One column, so both selectors have the same width. The full path wraps below the chosen file.
    const matchFields = screen.getByLabelText("Catalog file").closest(".manage-match");
    expect(matchFields?.contains(screen.getByLabelText("File version"))).toBe(true);
    expect(within(matchFields as HTMLElement).getByText("/media/movies/Fixture Movie.mkv").className).toBe("manage-match__path");
    fireEvent.click(screen.getByRole("button", { name: "Match file" }));
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalledWith("movie", "movie-tmdb-9001", "file-1", undefined, "default"));

    fireEvent.click(screen.getByRole("button", { name: "Refresh metadata" }));
    await waitFor(() => expect(apiMock.refreshManagedMedia).toHaveBeenCalledWith("movie", "movie-tmdb-9001", undefined));
  });

  const openAddMovie = async () => {
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "movie", externalId: "tmdb-9001", provider: "fixture", title: "Fixture Movie", year: 2024 }] });
    mount(<DiscoveryView onOpenManagedReleases={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), { target: { value: "Fixture" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Fixture Movie" });
    return { dialog, select: within(dialog).getByLabelText(/Destination library/) as HTMLSelectElement };
  };

  it("saves only the edited fields after a metadata refresh changed the title", async () => {
    const film = { id: "movie-tmdb-1", kind: "movie", title: "Announced Film", year: 2026, monitored: true, overview: "First short text.", provider: "tmdb", externalId: "1",
      destinationLibraryId: "movies", minimumAvailability: "released", preferredLanguages: [], qualityProfile: "hd", manualFields: [], wantedVersionProfileIds: ["default"], episodes: [] };
    let item = film;
    apiMock.managedMediaDetail.mockImplementation(async () => ({ item, files: [] }));
    apiMock.refreshManagedMedia.mockImplementation(async () => {
      item = { ...film, title: "Announced Film: Part One", year: 2027, overview: "The final and longer text from TMDB." };
      return { refreshed: true };
    });
    apiMock.updateManagedMedia.mockReset().mockResolvedValue({ updated: true });
    mount(<ManagedTitlePage kind="movie" id={film.id} />);
    const field = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;
    fireEvent.change(await screen.findByRole("textbox", { name: "Languages" }), { target: { value: "en" } });
    fireEvent.change(field("Overview"), { target: { value: "My own text." } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh metadata" }));
    await screen.findByRole("heading", { level: 1, name: "Announced Film: Part One" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" }).matches(":disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(apiMock.updateManagedMedia).toHaveBeenCalled());
    const body = apiMock.updateManagedMedia.mock.calls[0]![2] as Record<string, unknown>;
    expect(body).toMatchObject({ languages: ["en"], overview: "My own text." });
    expect({ title: body.title, year: body.year }).toEqual({ title: undefined, year: undefined });
  });

  it("does not write the old description back after a metadata refresh", async () => {
    const film = { id: "movie-tmdb-1", kind: "movie", title: "Announced Film", year: 2026, monitored: true, overview: "First short text.", provider: "tmdb", externalId: "1",
      destinationLibraryId: "movies", minimumAvailability: "released", preferredLanguages: [], qualityProfile: "hd", manualFields: [], wantedVersionProfileIds: ["default"], episodes: [] };
    let item = film;
    apiMock.managedMediaDetail.mockImplementation(async () => ({ item, files: [] }));
    apiMock.refreshManagedMedia.mockImplementation(async () => {
      item = { ...film, title: "Announced Film: Part One", overview: "The final and longer text from TMDB." };
      return { refreshed: true };
    });
    apiMock.updateManagedMedia.mockReset().mockResolvedValue({ updated: true });
    mount(<ManagedTitlePage kind="movie" id={film.id} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Languages" }), { target: { value: "en" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh metadata" }));
    await screen.findByRole("heading", { level: 1, name: "Announced Film: Part One" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" }).matches(":disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(apiMock.updateManagedMedia).toHaveBeenCalled());
    const body = apiMock.updateManagedMedia.mock.calls[0]![2] as Record<string, unknown>;
    expect(body.languages).toEqual(["en"]);
    expect(body.overview).toBeUndefined();
  });

  it("finds a library file that is not among the newest 200 and says how many files exist", async () => {
    const item = { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true, destinationLibraryId: "movies", qualityProfile: "hd", minimumAvailability: "released", manualFields: [], episodes: [] };
    const file = (n: number, name = `Film ${n}`) => ({ fileId: `file-${n}`, libraryId: "movies", itemKey: "unmatched", path: `/media/movies/${name}.mkv`, quality: "1080p" });
    apiMock.managedMediaDetail.mockResolvedValue({ item, files: [] });
    apiMock.catalogPage.mockImplementation(async ({ search }: { search?: string }) => search
      ? { items: search === "old film" ? [file(901, "Old Film")] : [], page: 1, pageSize: 200, total: search === "old film" ? 1 : 0, totalPages: 1 }
      : { items: Array.from({ length: 200 }, (_, n) => file(n)), page: 1, pageSize: 200, total: 1_240, totalPages: 7 });
    mount(<ManagedTitlePage kind="movie" id={item.id} section="files" />);
    expect(await screen.findByText(/newest 200 of 1,240 files/)).toBeTruthy();
    const list = screen.getByLabelText("Catalog file") as HTMLSelectElement;
    fireEvent.change(list, { target: { value: "file-3" } });
    fireEvent.change(screen.getByLabelText("Find a file"), { target: { value: "old film" } });
    // A file from the list before the search cannot be matched by accident.
    expect(list.value).toBe("");
    expect(screen.getByRole("button", { name: "Match file" }).matches(":disabled")).toBe(true);
    expect(await screen.findByText("1 matching file")).toBeTruthy();
    expect(apiMock.catalogPage).toHaveBeenLastCalledWith(expect.objectContaining({ search: "old film", libraryId: "movies" }));
    fireEvent.change(list, { target: { value: "file-901" } });
    fireEvent.click(screen.getByRole("button", { name: "Match file" }));
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalledWith("movie", item.id, "file-901", undefined, "default"));
    fireEvent.change(screen.getByLabelText("Find a file"), { target: { value: "nothing" } });
    expect(await screen.findByRole("option", { name: "No file has this text in its name" })).toBeTruthy();
  });

  it("does not say that no file matches when the file search fails", async () => {
    const item = { id: "movie-tmdb-9001", kind: "movie", title: "Fixture Movie", monitored: true, destinationLibraryId: "movies", qualityProfile: "hd", minimumAvailability: "released", manualFields: [], episodes: [] };
    apiMock.managedMediaDetail.mockResolvedValue({ item, files: [] });
    apiMock.catalogPage.mockImplementation(async ({ search }: { search?: string }) => {
      if (search) throw new Error("The server does not answer.");
      return { items: [{ fileId: "file-1", libraryId: "movies", itemKey: "unmatched", path: "/media/movies/Film.mkv", quality: "1080p" }], page: 1, pageSize: 200, total: 1, totalPages: 1 };
    });
    mount(<ManagedTitlePage kind="movie" id={item.id} section="files" />);
    fireEvent.change(await screen.findByLabelText("Find a file"), { target: { value: "film" } });
    expect(await screen.findByRole("option", { name: "Files could not be loaded" })).toBeTruthy();
    expect(screen.getByText("The server does not answer.")).toBeTruthy();
    expect(screen.queryByRole("option", { name: "No file has this text in its name" })).toBeNull();
  });

  it("requires a choice when several writable libraries accept movies and no default exists", async () => {
    // Two writable movie libraries. The first by name is not a default.
    apiMock.importDestinations.mockResolvedValue({ libraries: [{ id: "imports", name: "Movie imports" }, { id: "movies", name: "Movies" }], defaultLibraryId: null, selectedLibraryId: null });
    const { dialog, select } = await openAddMovie();
    expect(select.value).toBe("");
    expect([...select.options].map(option => [option.textContent, option.disabled])).toEqual([["Choose a library", true], ["Movie imports", false], ["Movies", false]]);
    expect(within(dialog).getByText("Choose a library for this title. To skip this step, set a default for new movies in Libraries.")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Add only" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(select, { target: { value: "movies" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add only" }));
    await waitFor(() => expect(apiMock.addManagedMedia).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: "tmdb-9001" }), expect.objectContaining({ destinationLibraryId: "movies" })));
  });

  it("starts with the saved default movie library and still allows another library for one title", async () => {
    apiMock.importDestinations.mockResolvedValue({ libraries: [{ id: "imports", name: "Movie imports" }, { id: "movies", name: "Movies" }], defaultLibraryId: "movies", selectedLibraryId: "movies" });
    const { dialog, select } = await openAddMovie();
    expect(select.value).toBe("movies");
    expect([...select.options].map(option => option.textContent)).toEqual(["Movie imports", "Movies (default)"]);
    expect(within(dialog).getByText("The default for new movies. You can choose another library for this title.")).toBeTruthy();
    fireEvent.change(select, { target: { value: "imports" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add only" }));
    await waitFor(() => expect(apiMock.addManagedMedia).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: "tmdb-9001" }), expect.objectContaining({ destinationLibraryId: "imports" })));
  });

  it("asks for a library when the saved default can no longer take movies", async () => {
    apiMock.importDestinations.mockResolvedValue({ libraries: [{ id: "imports", name: "Movie imports" }, { id: "movies", name: "Movies" }],
      defaultLibraryId: "archive", selectedLibraryId: null, unavailableDefault: { id: "archive", name: "Archive" } });
    const { dialog, select } = await openAddMovie();
    expect(select.value).toBe("");
    expect(within(dialog).getByText("The default library for new movies, Archive, cannot take new titles. Choose a library for this title.")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Add only" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("selects the only writable library when the saved default is unavailable", async () => {
    apiMock.importDestinations.mockResolvedValue({ libraries: [{ id: "imports", name: "Movie imports" }],
      defaultLibraryId: "archive", selectedLibraryId: "imports", unavailableDefault: { id: "archive", name: null } });
    const { dialog, select } = await openAddMovie();
    expect(select.value).toBe("imports");
    expect(within(dialog).getByText("The default library for new movies cannot take new titles. Tantalar selected the only writable library.")).toBeTruthy();
  });

  it("labels unwritable libraries in Edit and still saves title details", async () => {
    // Movies is read-only, Movie imports is writable, Archive is read-only.
    const item = { id: "movie-tmdb-9001", kind: "movie" as const, title: "Fixture Movie", year: 2024, monitored: true,
      destinationLibraryId: "movies", qualityProfile: "hd", minimumAvailability: "released", manualFields: [] };
    apiMock.managedMedia.mockResolvedValue({ items: [item] });
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...item, episodes: [] }, files: [] });
    apiMock.libraries.mockResolvedValue({ libraries: [
      { id: "archive", name: "Archive", rootPath: "/media/archive", kind: "movie", enabled: true, createdAt: "2026-12-01T19:01:00.000Z" },
      { id: "imports", name: "Movie imports", rootPath: "/media/movie-imports", kind: "movie", enabled: true, createdAt: "2026-12-01T19:01:00.000Z" },
      { id: "movies", name: "Movies", rootPath: "/media/movies", kind: "movie", enabled: true, createdAt: "2026-12-01T19:01:00.000Z" },
    ] });
    apiMock.importDestinations.mockResolvedValue({ libraries: [{ id: "imports", name: "Movie imports" }] });
    const list = mount(<ManagedTitlesControl />);
    await screen.findByRole("link", { name: "Edit Fixture Movie" });
    // The list checks no library folders.
    expect(apiMock.importDestinations).not.toHaveBeenCalled();
    list.unmount();
    mount(<ManagedTitlePage kind="movie" id="movie-tmdb-9001" />);
    const dialog = (await screen.findByRole("heading", { name: "Fixture Movie", level: 1 })).closest(".manage-page") as HTMLElement;
    expect(apiMock.importDestinations).toHaveBeenCalledWith("movie");
    const select = within(dialog).getByLabelText(/Destination library/) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map(option => [option.textContent, option.disabled])).toEqual([
      ["Archive (not writable)", true], ["Movie imports", false], ["Movies (not writable)", false],
    ]));
    expect(select.value).toBe("movies");
    expect(within(dialog).getByText(/Tantalar cannot write to this library\. You can still save the title details\./)).toBeTruthy();
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Title/ }), { target: { value: "Fixture Movie Revised" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(apiMock.updateManagedMedia).toHaveBeenCalled());
    const update = apiMock.updateManagedMedia.mock.calls[0]![2];
    expect(update).toMatchObject({ title: "Fixture Movie Revised" });
    expect(update).not.toHaveProperty("destinationLibraryId");
  });

  it.each([[[]], [["Playback refresh needs a server restart."]]])("confirms a Default file move and reports warnings (%j)", async (warnings: string[]) => {
    const item = { id: "movie-tmdb-9001", kind: "movie" as const, title: "Fixture Movie", year: 2024,
      monitored: true, destinationLibraryId: "movies", qualityProfile: "hd", wantedVersionProfileIds: ["default", "four-k"] };
    const file = { fileId: "file-1", itemKey: item.id, libraryId: "movies", path: "/movies/Fixture Movie 2160p.mkv", quality: "2160p", versionId: "default" };
    apiMock.versionProfiles.mockResolvedValue({ profiles: [{ id: "default", name: "Default", qualityProfile: null },
      { id: "four-k", name: "4K HDR", qualityProfile: null }] });
    apiMock.managedMedia.mockResolvedValue({ items: [item] });
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...item, episodes: [] }, files: [file] });
    apiMock.catalogPage.mockResolvedValue({ items: [file], page: 1, total: 1, totalPages: 1, pageSize: 200 });
    mount(<ManagedTitlePage kind="movie" id={item.id} section="files" />);
    fireEvent.click(await screen.findByRole("button", { name: "Move to version", exact: true }));
    let confirmation = await screen.findByRole("dialog", { name: "Move file to version" });
    expect(within(confirmation).getByText("Move Fixture Movie 2160p.mkv from Default to 4K HDR?")).toBeTruthy();
    expect(within(confirmation).getByText("New file name: Fixture Movie (2024) 2160p - 4K HDR.mkv")).toBeTruthy();
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Move file to version" })).toBeNull());
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move to version", exact: true })));
    fireEvent.click(screen.getByRole("button", { name: "Move to version", exact: true }));
    confirmation = await screen.findByRole("dialog", { name: "Move file to version" });
    fireEvent.keyDown(confirmation, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Move file to version" })).toBeNull());
    expect(screen.getByRole("heading", { name: "Fixture Movie", level: 1 })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move to version", exact: true })));
    // The generic assignment controls must also show confirmation for an identified Default file.
    fireEvent.change(screen.getByLabelText("File version"), { target: { value: "four-k" } });
    fireEvent.change(screen.getByLabelText("Catalog file"), { target: { value: file.fileId } });
    fireEvent.click(screen.getByRole("button", { name: "Match file", exact: true }));
    confirmation = await screen.findByRole("dialog", { name: "Move file to version" });
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
    apiMock.matchManagedMedia.mockImplementationOnce(async () => {
      file.versionId = "four-k";
      return { matched: true, itemKey: item.id, warnings };
    });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Confirm move" }));
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalledWith("movie", item.id, file.fileId, undefined, "four-k", true, "/movies/Fixture Movie (2024)/Fixture Movie (2024) 2160p - 4K HDR.mkv"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Move file to version" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("group", { name: "File Fixture Movie 2160p.mkv", exact: true })));
    if (warnings.length) expect(await screen.findByText(/File moved to version. Playback refresh needs a server restart./)).toBeTruthy();
  });

  it("offers a confirmed retry when a partial move already changed the catalog version", async () => {
    const item = { id: "movie-tmdb-9001", kind: "movie" as const, title: "Fixture Movie", year: 2024,
      monitored: true, destinationLibraryId: "movies", wantedVersionProfileIds: ["default", "four-k"], acquiredGuid: "file:file-1" };
    const file = { fileId: "file-1", itemKey: item.id, libraryId: "movies", path: "/movies/Fixture Movie 2160p.mkv", quality: "2160p", versionId: "four-k" };
    apiMock.versionProfiles.mockResolvedValue({ profiles: [{ id: "default", name: "Default", qualityProfile: null },
      { id: "four-k", name: "4K HDR", qualityProfile: null }] });
    apiMock.managedMedia.mockResolvedValue({ items: [item] });
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...item, episodes: [] }, files: [file] });
    apiMock.catalogPage.mockResolvedValue({ items: [file], page: 1, total: 1, totalPages: 1, pageSize: 200 });
    mount(<ManagedTitlePage kind="movie" id={item.id} section="files" />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry move", exact: true }));
    const confirmation = await screen.findByRole("dialog", { name: "Move file to version" });
    expect(within(confirmation).getByText("Retry the move of Fixture Movie 2160p.mkv to 4K HDR?")).toBeTruthy();
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Confirm move" }));
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalledWith("movie", item.id, file.fileId, undefined, "four-k", true,
      "/movies/Fixture Movie (2024)/Fixture Movie (2024) 2160p - 4K HDR.mkv"));
  });

  it("shows episode facts and requires an explicit reviewed refresh", async () => {
    const item = { id: "series-journey", kind: "series", title: "Journey", monitored: true, qualityProfile: "hd" };
    const episode = { episodeKey: "S01E01", title: "First steps", runtimeMinutes: 42, airDate: "2024-01-01", artworkUrl: "/still" };
    apiMock.managedMedia.mockResolvedValue({ items: [item] });
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...item, episodes: [episode], manualFields: [] }, files: [] });
    const review = { token: "a".repeat(64), changes: [{ label: "S01E01", before: "First steps", after: "Provider correction" }] };
    apiMock.refreshManagedMedia.mockRejectedValueOnce(Object.assign(new Error("Review required"), { review }));
    mount(<ManagedTitlePage kind="series" id="series-journey" section="episodes" />);
    expect(await screen.findByRole("img", { name: "First steps backdrop" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh metadata" }));
    const region = await screen.findByRole("region", { name: "Review metadata changes" });
    expect(apiMock.refreshManagedMedia).toHaveBeenCalledTimes(1);
    expect(within(region).getByText("Current: First steps")).toBeTruthy();
    fireEvent.click(within(region).getByRole("button", { name: "Apply reviewed changes" }));
    await waitFor(() => expect(apiMock.refreshManagedMedia).toHaveBeenLastCalledWith("series", "series-journey", review.token));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Review metadata changes" })).toBeNull());
  });

  it("removes a title from its header, keeps it after a failure and has no Remove section", async () => {
    const item = { id: "movie-harbour", kind: "movie", title: "Harbour", monitored: true, qualityProfile: "hd" };
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...item, episodes: [], manualFields: [] }, files: [] });
    apiMock.deleteManagedMedia.mockRejectedValueOnce(new Error("The movie service is offline."))
      // The first request can finish on the server after the page reported a failure.
      .mockRejectedValueOnce(Object.assign(new Error("Managed item not found."), { status: 404 }));
    window.history.replaceState(null, "", "#/admin/media/managed/movie/movie-harbour?section=details");
    mount(<ManagedTitlePage kind="movie" id="movie-harbour" />);
    const remove = await screen.findByRole("button", { name: "Remove title" });
    expect(remove.previousElementSibling?.textContent).toBe("Refresh metadata");
    expect(within(screen.getByRole("navigation", { name: "Title sections" })).queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Remove from managed titles" })).toBeNull();
    for (const outcome of ["failed", "removed"]) {
      fireEvent.click(screen.getByRole("button", { name: "Remove title" }));
      const dialog = await screen.findByRole("dialog", { name: "Remove Harbour from managed titles?" });
      expect(within(dialog).getByText(/Files in your libraries stay on disk/)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove title" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      if (outcome === "failed") {
        expect(await screen.findByText("The movie service is offline.")).toBeTruthy();
        expect(window.location.hash).toBe("#/admin/media/managed/movie/movie-harbour?section=details");
      }
    }
    expect(apiMock.deleteManagedMedia.mock.calls).toEqual([["movie", "movie-harbour"], ["movie", "movie-harbour"]]);
    await waitFor(() => expect(window.location.hash).toBe("#/admin/media/managed"));
  });

  it("lists episodes with one line of values that screen readers can still name", async () => {
    const item = { id: "series-journey", kind: "series" as const, title: "Journey", monitored: true };
    const episodes = [
      { episodeKey: "S00E01", title: "First steps", runtimeMinutes: 3, airDate: "2024-03-09", artworkUrl: "/still" },
      { episodeKey: "S00E02", title: "Second steps", runtimeMinutes: 0 },
    ];
    apiMock.managedMedia.mockResolvedValue({ items: [item] });
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...item, episodes, manualFields: [] }, files: [] });
    mount(<ManagedTitlePage kind="series" id="series-journey" section="episodes" />);
    const grid = await screen.findByTestId("series-episodes-grid");
    const [first, second] = await within(grid).findAllByRole("listitem");
    const date = new Date("2024-03-09T00:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    const line = first!.querySelector(".tantalar-explorer__summary-line")!;
    expect(line.textContent).toBe(`Episode: S00E01\u00a0· Air date: ${date}\u00a0· Runtime: 3 min\u00a0· File: Missing`);
    // A value that the episode does not have leaves no separator and no placeholder.
    expect(second!.querySelector(".tantalar-explorer__summary-line")!.textContent).toBe("Episode: S00E02\u00a0· File: No file");
    expect(within(second!).getByRole("img", { name: "Second steps backdrop unavailable" })).toBeTruthy();
    expect(within(first!).getByRole("link", { name: "Search releases" }).getAttribute("href")).toContain("S00E01");
    // With the title hidden, the next value leads the row in the same words.
    fireEvent.click(within(grid).getByRole("button", { name: "Customize" }));
    for (const name of [/^Title/, /^Episode/]) fireEvent.click(await screen.findByRole("menuitem", { name }));
    expect(within(grid).getAllByRole("listitem")[0]!.querySelector("[data-primary]")!.textContent).toBe(date);
    // The other layouts keep their own fields.
    fireEvent.click(within(grid).getByRole("button", { name: "Details layout" }));
    expect(within(grid).getByRole("columnheader", { name: /Air date/ })).toBeTruthy();
    expect(within(grid).getByText("2024-03-09")).toBeTruthy();
  });

  it("opens the quick panel from the whole tile and by keyboard without taking over its actions", async () => {
    // A managed movie with no known file quality.
    const item = { id: "movie-500-days", kind: "movie" as const, title: "(500) Days of Summer", year: 2009, monitored: true,
      acquisitionState: "available", qualityProfile: "uhd", localFileCount: 1, fileQualities: ["unknown"], manualFields: [] };
    apiMock.managedMedia.mockResolvedValue({ items: [item] });
    window.location.hash = "#/admin/media/managed";
    mount(<ManagedTitlesControl />);
    const tile = await screen.findByRole("listitem", { name: "(500) Days of Summer, show details" });
    // The file resolution and the target each sit next to their own label.
    expect(within(tile).getByText("Files").parentElement!.textContent).toBe("FilesUnknown");
    expect(within(tile).getByText("Target").parentElement!.textContent).toBe("TargetUHD");
    // An action inside the tile keeps its own behaviour and does not open the panel.
    fireEvent.click(within(tile).getByRole("button", { name: "Search releases" }));
    expect(window.location.hash).toBe("#/admin/media/releases/movie/movie-500-days");
    expect(screen.queryByRole("dialog", { name: "(500) Days of Summer" })).toBeNull();
    expect(within(tile).getByRole("link", { name: "Edit (500) Days of Summer" }).getAttribute("href")).toBe("#/admin/media/managed/movie/movie-500-days");
    // A click on the poster or the free space opens the panel.
    fireEvent.click(within(tile).getByRole("img", { name: "(500) Days of Summer poster unavailable" }));
    let pane = await screen.findByRole("dialog", { name: "(500) Days of Summer" });
    expect(within(pane).getByText("Available")).toBeTruthy();
    expect(within(pane).getByText("Target UHD")).toBeTruthy();
    expect(within(pane).getByText("1 file")).toBeTruthy();
    expect(within(pane).getByRole("link", { name: "Edit title" }).getAttribute("href")).toBe("#/admin/media/managed/movie/movie-500-days");
    expect(within(pane).getByRole("link", { name: "Change artwork" }).getAttribute("href")).toBe("#/admin/media/managed/movie/movie-500-days?section=artwork");
    fireEvent.click(within(pane).getByRole("button", { name: "Close title" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "(500) Days of Summer" })).toBeNull());
    // Keyboard: Enter on the focused tile opens the panel. Enter on an inner button does not.
    fireEvent.keyDown(within(tile).getByRole("button", { name: "Search releases" }), { key: "Enter" });
    expect(screen.queryByRole("dialog", { name: "(500) Days of Summer" })).toBeNull();
    expect(tile.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(tile, { key: "Enter" });
    pane = await screen.findByRole("dialog", { name: "(500) Days of Summer" });
    expect(tile.getAttribute("data-selected")).toBe("true");
  });

  it("uploads, validates and resets custom artwork on the title page", async () => {
    const base = { id: "movie-tmdb-9001", kind: "movie" as const, title: "Fixture Movie", year: 2024, monitored: true, provider: "tmdb",
      destinationLibraryId: "movies", qualityProfile: "hd", manualFields: [], artworkUrl: "/api/v1/acquisition/managed/movie/movie-tmdb-9001/artwork",
      customArtwork: { poster: false, backdrop: false } };
    let current: Record<string, unknown> = base;
    apiMock.managedMediaDetail.mockImplementation(async () => ({ item: { ...current, episodes: [] }, files: [] }));
    apiMock.catalogPage.mockResolvedValue({ items: [], page: 1, pageSize: 200, total: 0, totalPages: 0 });
    apiMock.uploadManagedArtwork.mockImplementation(async () => {
      current = { ...base, artworkUrl: `${base.artworkUrl}?v=abc123abc123`, customArtwork: { poster: true, backdrop: false } };
      return { variant: "poster", custom: true };
    });
    apiMock.resetManagedArtwork.mockImplementation(async () => { current = base; return { variant: "poster", custom: false }; });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    mount(<ManagedTitlePage kind="movie" id="movie-tmdb-9001" section="artwork" />, client);
    expect((await screen.findByTestId("artwork-source-poster")).textContent).toBe("From TMDB");
    const inputs = document.querySelectorAll<HTMLInputElement>("#manage-artwork input[type=file]");
    expect(inputs).toHaveLength(2);
    // A wrong type never reaches the server.
    fireEvent.change(inputs[0]!, { target: { files: [new File(["<svg/>"], "poster.svg", { type: "image/svg+xml" })] } });
    expect((await screen.findByRole("alert")).textContent).toContain("Choose a JPEG, PNG or WebP image.");
    expect(apiMock.uploadManagedArtwork).not.toHaveBeenCalled();
    fireEvent.change(inputs[0]!, { target: { files: [new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "poster.png", { type: "image/png" })] } });
    await waitFor(() => expect(apiMock.uploadManagedArtwork).toHaveBeenCalledWith("movie", "movie-tmdb-9001", "poster", "iVBORw=="));
    await waitFor(() => expect(screen.getByTestId("artwork-source-poster").textContent).toBe("Your uploaded image"));
    expect(screen.getAllByRole("img", { name: "Fixture Movie poster" }).some(image => image.getAttribute("src")?.endsWith("?v=abc123abc123"))).toBe(true);
    // Media lists refresh too, so they load the new image.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["library"] });
    fireEvent.click(screen.getByRole("button", { name: "Use the TMDB poster" }));
    await waitFor(() => expect(apiMock.resetManagedArtwork).toHaveBeenCalledWith("movie", "movie-tmdb-9001", "poster"));
    await waitFor(() => expect(screen.getByTestId("artwork-source-poster").textContent).toBe("From TMDB"));
  });

  it("shows hosted metadata state and supports a personal-key override", async () => {
    mount(<MetadataControl />);

    expect((await screen.findByTestId("metadata-mode")).textContent).toBe("Hosted by Tantalar");
    expect(screen.getByTestId("metadata-state").textContent).toBe("Connected");
    // The privacy note sits beside the mode, and the attribution stays visible.
    expect(screen.getByText(/only Tantalar sees your server’s IP address for searches\. Artwork and images load directly from TMDB\./)).toBeTruthy();
    expect(screen.getByText(/Tantalar is not endorsed or certified by TMDB/)).toBeTruthy();
    expect(screen.queryByLabelText("TMDB API key")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Use my own TMDB key" }));
    fireEvent.change(screen.getByLabelText("TMDB API key"), { target: { value: "personal-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));

    await waitFor(() => expect(apiMock.configureMetadata).toHaveBeenCalledWith("personal-key"));
    expect(await screen.findByText("Direct TMDB access enabled.")).toBeTruthy();
  });

  it("returns a direct metadata override to hosted access", async () => {
    apiMock.metadataStatus.mockResolvedValue({ provider: "tmdb", state: "ready", mode: "direct", configured: true, directKeyConfigured: true });
    apiMock.configureMetadata.mockResolvedValue({ provider: "tmdb", state: "ready", mode: "hosted", configured: true, directKeyConfigured: false });
    mount(<MetadataControl />);

    expect((await screen.findByTestId("metadata-mode")).textContent).toBe("Your TMDB key");
    expect(screen.getByRole("button", { name: "Replace key" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use hosted access" }));

    await waitFor(() => expect(apiMock.configureMetadata).toHaveBeenCalledWith(""));
    expect(await screen.findByText("Hosted metadata access enabled.")).toBeTruthy();
  });

  it("makes indexer setup discoverable without opening a wall of fields", async () => {
    mount(<AcquisitionControl adminId="admin-1" />);
    expect(await screen.findByText("No indexers added")).toBeTruthy();
    const addButton = screen.getByRole("button", { name: "Add indexer" });
    expect(addButton).toBeTruthy();
    expect(screen.queryByLabelText("API key")).toBeNull();
    fireEvent.click(addButton);
    expect(await screen.findByRole("dialog", { name: "Add indexer" })).toBeTruthy();
    expect(screen.getByLabelText("API key")).toBeTruthy();
  });

  it("adds a torrent site from a file with the choices of that file", async () => {
    apiMock.readSiteFile.mockRejectedValueOnce(new Error("Tantalar cannot use this site file: it is not a valid YAML file."));
    apiMock.readSiteFile.mockResolvedValueOnce({ site: {
      name: "Harbour Films", description: "", links: ["https://harbour.example/", "https://mirror.harbour.example/"], browserCheck: true,
      settings: [{ name: "sort", type: "select", label: "Order", default: "date", options: [{ value: "date", label: "Newest" }, { value: "size", label: "Largest" }] }],
    } });
    apiMock.createIndexer.mockResolvedValue({});
    mount(<AcquisitionControl adminId="admin-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add indexer" }));
    const dialog = await screen.findByRole("dialog", { name: "Add indexer" });
    fireEvent.change(within(dialog).getByLabelText("Protocol"), { target: { value: "site" } });
    expect(within(dialog).queryByLabelText("API key")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Automatic search options" }));
    expect(within(dialog).getByLabelText("Hours before a search repeats")).toBeTruthy();
    expect(within(dialog).queryByRole("switch", { name: /^Check new uploads/ })).toBeNull();
    const save = within(dialog).getByRole("button", { name: "Save indexer" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const choose = (text: string) => fireEvent.change(document.querySelector("input[type=file]")!, { target: { files: [new File([text], "harbour.yml")] } });
    choose("bad");
    expect(await within(dialog).findByText(/not a valid YAML file/)).toBeTruthy();
    choose("name: Harbour Films");
    fireEvent.change(await within(dialog).findByLabelText("Order"), { target: { value: "size" } });
    expect(within(dialog).getByText(/can ask for a browser check/)).toBeTruthy();
    expect((within(dialog).getByRole("textbox", { name: /Name/ }) as HTMLInputElement).value).toBe("Harbour Films");
    fireEvent.change(within(dialog).getByLabelText("Address"), { target: { value: "https://mirror.harbour.example/" } });
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.createIndexer).toHaveBeenCalledWith(expect.objectContaining({
      name: "Harbour Films", protocol: "site", baseUrl: "https://mirror.harbour.example/", siteFile: "name: Harbour Films", siteValues: { sort: "size" },
    })));
    expect(apiMock.createIndexer.mock.calls[0]![0]).not.toHaveProperty("apiKey");
  });

  it("renders a successful indexer test as success", async () => {
    apiMock.indexers.mockResolvedValue({
      indexers: [{
        id: "idx-1",
        name: "Example Indexer",
        protocol: "newznab",
        baseUrl: "https://indexer.example",
        hasApiKey: true,
        priority: 0,
        enabled: true,
        limits: { maxSearchesPerWindow: 30, windowMs: 60_000, retentionDays: 30 },
      }],
    });
    mount(<AcquisitionControl adminId="admin-1" />);

    await screen.findByTestId("indexer-idx-1");
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText("Example Indexer is reachable.")).toBeTruthy();
    expect(screen.getByText("Example Indexer is reachable.").closest("article")?.getAttribute("data-severity")).toBe("success");
  });

  it("shows progress and safe test results beside the indexer and in the editor", async () => {
    apiMock.indexers.mockResolvedValue({ indexers: [{
      id: "fixture", name: "Example", protocol: "newznab", baseUrl: "https://example.invalid",
      hasApiKey: true, priority: 1, enabled: true, limits: { maxSearchesPerWindow: 30, windowMs: 60_000 },
      allowance: { reason: "provider", remainingWindow: null, recoverAt: null },
    }] });
    let finish!: (value: { ok: boolean }) => void;
    apiMock.testIndexer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mount(<AcquisitionControl adminId="admin-1" />);
    const row = within(await screen.findByTestId("indexer-fixture"));
    const live = row.getByRole("status");
    const test = row.getByRole("button", { name: "Test" });
    fireEvent.click(test);
    expect(row.getByText("Testing connection…")).toBe(live);
    expect(test.hasAttribute("disabled")).toBe(true);
    finish({ ok: true });
    expect(await row.findByText(/Connection successful.*pause/)).toBeTruthy();
    fireEvent.click(row.getByRole("button", { name: "Edit" }));
    const editor = within(await screen.findByRole("form", { name: "Edit indexer" }));
    const saved = editor.getByRole("button", { name: "Test connection" });
    apiMock.testIndexer.mockResolvedValueOnce({ ok: false, code: "auth_failed", detail: "private-value" });
    fireEvent.click(saved);
    expect(await editor.findByText(/did not accept the API key/)).toBeTruthy();
    expect(screen.queryByText(/private-value/)).toBeNull();
    apiMock.testIndexer.mockResolvedValueOnce({ ok: true, searchModes: ["search", "private-value"], categoryCount: 12 });
    fireEvent.click(saved);
    expect(await editor.findByText(/Saved settings work/)).toBeTruthy();
    expect(editor.getByText("Search types: search. Categories: 12")).toBeTruthy();
    expect(screen.queryByText(/private-value/)).toBeNull();
    fireEvent.change(editor.getByLabelText(/^Name/), { target: { value: "New name" } });
    expect(editor.queryByText(/Saved settings work/)).toBeNull();
    apiMock.testIndexer.mockRejectedValueOnce(new Error("private-value"));
    fireEvent.click(saved);
    expect(await editor.findByText(/Check its address/)).toBeTruthy();
    expect(screen.queryByText(/private-value/)).toBeNull();
    apiMock.testIndexer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(saved);
    expect(editor.getByText("Testing saved settings…")).toBeTruthy();
    expect(editor.queryByText(/Check its address/)).toBeNull();
    expect(editor.getByRole("button", { name: "Save indexer" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(editor.getByRole("button", { name: "Cancel" }));
    expect(row.getByText(/Finishing the saved settings test/)).toBeTruthy();
    await act(async () => finish({ ok: true }));
    expect(row.queryByText(/Connection successful/)).toBeNull();
    apiMock.testIndexer.mockResolvedValueOnce({ ok: "false" });
    fireEvent.click(row.getByRole("button", { name: "Test" }));
    expect(await row.findByRole("alert")).toBeTruthy();
    expect(row.queryByText(/Connection successful/)).toBeNull();
  });

  it("tests a new indexer before it is saved, and drops a result that no longer fits the form", async () => {
    mount(<AcquisitionControl adminId="admin-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add indexer" }));
    const form = within(await screen.findByRole("form", { name: "Add indexer" }));
    const test = form.getByRole("button", { name: "Test connection" });
    const address = form.getByLabelText(/^Base URL/);
    fireEvent.click(test);
    expect(apiMock.testIndexerDraft).not.toHaveBeenCalled();

    fireEvent.change(address, { target: { value: "https://index.example/api" } });
    fireEvent.change(form.getByLabelText("API key"), { target: { value: "fixture-key" } });
    const answers: Array<(value: object) => void> = [];
    apiMock.testIndexerDraft.mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
    fireEvent.click(test);
    expect(form.getByText("Testing connection…")).toBeTruthy();
    expect(test.getAttribute("data-loading")).toBe("true");
    fireEvent.click(test);
    expect(apiMock.testIndexerDraft.mock.calls).toEqual([[{ protocol: "newznab", baseUrl: "https://index.example/api", apiKey: "fixture-key" }]]);

    fireEvent.change(address, { target: { value: "https://index.example" } });
    expect(form.queryByText("Testing connection…")).toBeNull();
    await act(async () => answers[0]!({ ok: true }));
    expect(form.queryByText(/Connection successful/)).toBeNull();

    fireEvent.click(test);
    await act(async () => answers[1]!({ ok: false, code: "unavailable", detail: "provider returned HTTP 404 private-value" }));
    expect(form.getByRole("alert").textContent).toBe("The indexer answered, but there is no indexer at this address (HTTP 404). Check the address, then test again.");
    fireEvent.click(test);
    expect(form.queryByRole("alert")).toBeNull();
    await act(async () => answers[2]!({ ok: true }));
    expect(form.getByText("Connection successful. Save the indexer to use it.")).toBeTruthy();
    fireEvent.change(form.getByLabelText("API key"), { target: { value: "" } });
    expect(form.queryByText(/Connection successful/)).toBeNull();

    fireEvent.click(test);
    fireEvent.click(form.getByRole("button", { name: "Cancel" }));
    await act(async () => answers[3]!({ ok: true }));
    fireEvent.click(screen.getByRole("button", { name: "Add indexer" }));
    expect(within(await screen.findByRole("form", { name: "Add indexer" })).queryByText(/Connection successful/)).toBeNull();
    expect(apiMock.createIndexer).not.toHaveBeenCalled();
    expect(apiMock.testIndexer).not.toHaveBeenCalled();
  });

  it("tests changed settings of a saved indexer as a draft", async () => {
    apiMock.indexers.mockResolvedValue({ indexers: [{
      id: "fixture", name: "Example", protocol: "newznab", baseUrl: "https://example.invalid", hasApiKey: true, priority: 1, enabled: true,
      limits: { maxSearchesPerWindow: 0, windowMs: 60_000 },
    }] });
    apiMock.testIndexerDraft.mockResolvedValueOnce({ ok: true });
    apiMock.testIndexerDraft.mockRejectedValueOnce(Object.assign(new Error("Enter the API key to test a different server."), { status: 400 }));
    mount(<AcquisitionControl adminId="admin-1" />);
    fireEvent.click(within(await screen.findByTestId("indexer-fixture")).getByRole("button", { name: "Edit" }));
    const form = within(await screen.findByRole("form", { name: "Edit indexer" }));
    fireEvent.change(form.getByLabelText(/^Base URL/), { target: { value: "https://example.invalid/proxy" } });
    fireEvent.click(form.getByRole("button", { name: "Test connection" }));
    expect(await form.findByText("Connection successful. Save your changes to use them.")).toBeTruthy();
    expect(apiMock.testIndexerDraft).toHaveBeenCalledWith({ id: "fixture", protocol: "newznab", baseUrl: "https://example.invalid/proxy" });
    fireEvent.change(form.getByLabelText(/^Base URL/), { target: { value: "https://other.invalid" } });
    fireEvent.click(form.getByRole("button", { name: "Test connection" }));
    expect((await form.findByRole("alert")).textContent).toMatch(/^Enter the API key to test this address/);
    expect(apiMock.testIndexer).not.toHaveBeenCalled();
    expect(apiMock.updateIndexer).not.toHaveBeenCalled();
  });

  it("edits and removes an indexer through the protected editor", async () => {
    const indexer = {
      id: "idx-1",
      name: "Example Indexer",
      protocol: "newznab" as const,
      baseUrl: "https://indexer.example",
      hasApiKey: true,
      priority: 0,
      enabled: true,
      searchModes: { interactive: true, automatic: true },
      categories: [],
      tags: [],
      limits: { maxSearchesPerWindow: 30, windowMs: 60_000, retentionDays: 30 },
    };
    apiMock.indexers.mockResolvedValue({ indexers: [indexer] });
    mount(<AcquisitionControl adminId="admin-1" />);

    await screen.findByTestId("indexer-idx-1");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByRole("dialog", { name: "Edit Example Indexer" })).toBeTruthy();
    expect(screen.getByText("Leave blank to keep the saved key.")).toBeTruthy();
    expect(screen.getAllByText("0 means no limit.")).toHaveLength(2);
    expect(screen.queryByText(/They count what you start yourself too/)).toBeNull();
    expect(screen.getByLabelText("Search limit")).toBeTruthy();
    expect(screen.getByLabelText("Grab limit")).toHaveProperty("value", "0");
    fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "Indexer edited" } });
    fireEvent.click(screen.getByRole("button", { name: "Save indexer" }));
    await waitFor(() => expect(apiMock.updateIndexer).toHaveBeenCalledWith(
      "idx-1",
      expect.objectContaining({ name: "Indexer edited", apiKey: "", priority: 0 }),
    ));

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const confirm = await screen.findByRole("dialog", { name: "Remove Example Indexer?" });
    expect(within(confirm).getByText("This removes the saved indexer and its API key. Downloaded media stays on disk.")).toBeTruthy();
    expect(apiMock.deleteIndexer).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove indexer" }));
    await waitFor(() => expect(apiMock.deleteIndexer).toHaveBeenCalledWith("idx-1"));
  });

  const limitedIndexer = {
    id: "idx-1", name: "Example Indexer", protocol: "newznab" as const, baseUrl: "https://indexer.example", hasApiKey: true, priority: 7, enabled: true,
    searchModes: { interactive: true, automatic: true }, categories: [5000], tags: ["films"],
    limits: { maxSearchesPerWindow: 30, windowMs: 1_500, retentionDays: 30, checkNewUploads: false, spacingSeconds: 5, repeatHours: 12, recoveryMinutes: 90 },
  };
  const openLimits = async () => {
    mount(<AcquisitionControl adminId="admin-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Account limits" }));
    fireEvent.click(await screen.findByRole("button", { name: "Automatic search options" }));
  };
  const savedLimits = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save indexer" }));
    await waitFor(() => expect(apiMock.updateIndexer).toHaveBeenCalledTimes(1));
    return apiMock.updateIndexer.mock.calls[0]![1];
  };

  it("saves the timing and the check of new uploads, and keeps the account limits", async () => {
    apiMock.indexers.mockResolvedValue({ indexers: [limitedIndexer] });
    await openLimits();
    const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect(screen.queryByLabelText(/per hour|per day|kept for new uploads/)).toBeNull();
    const uploads = screen.getByRole("switch", { name: /^Check new uploads/ }) as HTMLInputElement;
    expect(uploads.checked).toBe(false);
    fireEvent.click(uploads);
    expect(screen.getByLabelText("Seconds between requests")).toHaveProperty("value", "5");
    set("Seconds between requests", "10");
    set("Hours before a search repeats", "48");
    set("Minutes to pause after a refusal", "0");
    const saved = await savedLimits();
    expect(saved).toMatchObject({ priority: 7, categories: [5000], tags: ["films"] });
    expect(saved.limits).toEqual({ maxSearchesPerWindow: 30, windowMs: 1_500, maxGrabsPerWindow: 0, grabWindowMs: 86_400_000, retentionDays: 30, checkNewUploads: true, spacingSeconds: 10, repeatHours: 48, recoveryMinutes: 0 });
  });

  it("keeps a check of new uploads that is off when something else is saved", async () => {
    apiMock.indexers.mockResolvedValue({ indexers: [limitedIndexer] });
    mount(<AcquisitionControl adminId="admin-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect((await savedLimits()).limits).toMatchObject({ maxSearchesPerWindow: 30, windowMs: 1_500, checkNewUploads: false, spacingSeconds: 5 });
  });

  it("saves separate limits for searches and grabs", async () => {
    apiMock.indexers.mockResolvedValue({ indexers: [{ ...limitedIndexer, limits: { ...limitedIndexer.limits, windowMs: 86_400_000 } }] });
    mount(<AcquisitionControl adminId="admin-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Account limits" }));
    const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect(screen.getByLabelText("Search period")).toHaveProperty("value", "86400");
    expect(screen.queryByLabelText("Grab period in seconds")).toBeNull();
    set("Grab limit", "25");
    set("Grab period", "other");
    set("Grab period in seconds", "43200");
    set("Search period", "3600");
    expect((await savedLimits()).limits).toMatchObject({ maxSearchesPerWindow: 30, windowMs: 3_600_000, maxGrabsPerWindow: 25, grabWindowMs: 43_200_000 });
  });

  it("adds no quota to an indexer that has none saved", async () => {
    const { maxSearchesPerWindow, windowMs, retentionDays } = limitedIndexer.limits;
    apiMock.indexers.mockResolvedValue({ indexers: [{ ...limitedIndexer, limits: { maxSearchesPerWindow, windowMs, retentionDays } }] });
    await openLimits();
    expect(["Seconds between requests", "Hours before a search repeats", "Minutes to pause after a refusal"]
      .map((label) => (screen.getByLabelText(label) as HTMLInputElement).value)).toEqual(["3", "24", "60"]);
    fireEvent.change(screen.getByLabelText("Hours before a search repeats"), { target: { value: "" } });
    expect((await savedLimits()).limits).toEqual({ maxSearchesPerWindow, windowMs, retentionDays, maxGrabsPerWindow: 0, grabWindowMs: 86_400_000, checkNewUploads: true, spacingSeconds: 3, repeatHours: 24, recoveryMinutes: 60 });
  });

  it("keeps an hourly limit from an older version, and can remove it", async () => {
    apiMock.indexers.mockResolvedValue({ indexers: [{ ...limitedIndexer, limits: { ...limitedIndexer.limits, automaticPerHour: 50, automaticPerDay: 0 } }] });
    await openLimits();
    const field = screen.getByLabelText("Automatic requests per hour");
    expect(field).toHaveProperty("value", "50");
    expect(screen.queryByLabelText("Automatic requests per day")).toBeNull();
    fireEvent.change(field, { target: { value: "0" } });
    const { limits } = await savedLimits();
    expect(limits).toMatchObject({ automaticPerHour: 0 });
    expect(limits).not.toHaveProperty("automaticPerDay");
  });

  it("keeps the list and an open editor when a refresh fails", async () => {
    apiMock.indexers.mockResolvedValueOnce({ indexers: [{ ...limitedIndexer, allowance: { remainingWindow: 8, recoverAt: null, reason: null } }] }).mockRejectedValue(new Error("offline"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount(<AcquisitionControl adminId="admin-1" />, client);
    expect(await screen.findByText("8 of 30 searches left in 1.5 seconds")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByRole("textbox", { name: /Name/ }), { target: { value: "Half typed" } });
    await client.refetchQueries({ queryKey: ["admin", "indexers"] });
    await waitFor(() => expect(client.getQueryState(["admin", "indexers"])?.status).toBe("error"));
    expect(await screen.findByText(/Could not refresh indexers/)).toBeTruthy();
    expect((screen.getByRole("textbox", { name: /Name/ }) as HTMLInputElement).value).toBe("Half typed");
  });

  it("keeps a broken download renderer inside Acquisition", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.queueShouldThrow = true;
    mount(<AcquisitionControl adminId="admin-1" />);
    await screen.findByText("No indexers added");
    fireEvent.click(screen.getByRole("tab", { name: "Downloads" }));
    expect(await screen.findByText("This acquisition section could not be displayed")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Indexers" })).toBeTruthy();
    log.mockRestore();
  });

  it("separates process health from functional downloader readiness", async () => {
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByRole("heading", { name: "VPN needs a Linux server" })).toBeTruthy();
    expect(screen.getByText("Unavailable", { selector: ".tantalar-status-pill" })).toBeTruthy();
    expect(screen.queryByText("Process running")).toBeNull();
    expect(screen.getByText(/Native macOS and Windows hosts are not supported/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    expect(screen.getByRole("button", { name: "Advanced" }).getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(screen.getByRole("tab", { name: "Torrents" }));
    const notice = await screen.findByRole("status", { name: "Torrent downloader is not loaded" });
    expect(within(notice).getByText("List it under plugins in tantalar.yaml, then restart Tantalar.")).toBeTruthy();
    // Plugins cannot load a module that is not in the configured set, so the notice does not send people there.
    expect(within(notice).queryByRole("link", { name: "Open Plugins" })).toBeNull();
    const calls = apiMock.plugins.mock.calls.length;
    fireEvent.click(within(notice).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(apiMock.plugins.mock.calls.length).toBe(calls + 1));
    expect(screen.queryByRole("button", { name: /Add Torrent job/ })).toBeNull();
  });

  it("shows VPN preflight failures instead of leaving an unhandled rejection", async () => {
    apiMock.vpnPreflight.mockRejectedValueOnce(new Error("VPN preflight unavailable"));
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    fireEvent.click(await screen.findByRole("button", { name: "Advanced" }));
    fireEvent.click(screen.getByRole("button", { name: "Check host again" }));
    expect(await screen.findByText("VPN preflight unavailable")).toBeTruthy();
  });

  const linuxVpn = (overrides: Record<string, unknown> = {}) => ({
    host: { platform: "linux", tools: {}, tunDevice: false, netAdmin: true, supported: true, missing: [], checkedAt: "2026-09-08T00:00:00Z" },
    lifecycleControlReady: true, enforcementReady: true, openvpnApplySupported: false,
    profiles: [], bindings: [], checkedAt: "2026-09-08T00:00:00Z",
    ...overrides,
  });
  const nativeClients = {
    plugins: [...plugins.plugins, ...["torrent-native", "usenet-native"].map(name => ({
      manifest: { id: `dev.tantalar.plugin.${name}`, version: "0.1.0", provides: [] }, state: "healthy", restartCount: 0,
    }))],
  };

  it("says when this build cannot enforce VPN routing", async () => {
    apiMock.vpnStatus.mockResolvedValue(linuxVpn({ lifecycleControlReady: false, enforcementReady: false }));
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByRole("heading", { name: "VPN is not available in this build" })).toBeTruthy();
    expect(screen.getByText(/Installing packages alone will not enable VPN protection/)).toBeTruthy();
    expect(screen.queryByText("Docker Compose")).toBeNull();
  });

  it("lists missing host requirements and gives Docker and Linux steps without granting anything", async () => {
    apiMock.vpnStatus.mockResolvedValue(linuxVpn({
      enforcementReady: false,
      host: { platform: "linux", tools: {}, tunDevice: false, netAdmin: false, supported: false, missing: ["wg", "CAP_NET_ADMIN", "CAP_SYS_ADMIN"], checkedAt: "2026-09-08T00:00:00Z" },
    }));
    apiMock.vpnPreflight.mockResolvedValue({ supported: false, missing: ["wg"] });
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByRole("heading", { name: "Prepare the server" })).toBeTruthy();
    expect(screen.getByText("Host setup required")).toBeTruthy();
    expect(screen.getByText("wireguard-tools (wg)")).toBeTruthy();
    expect(screen.getByText("Network permission (NET_ADMIN)")).toBeTruthy();
    expect(screen.getByText("Namespace permission (SYS_ADMIN)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download compose.vpn.yml" })).toBeTruthy();
    expect(screen.getByText(/Tantalar cannot grant them to itself/)).toBeTruthy();
    // The command must work for a person who has only a Compose file, without a source checkout.
    const setup = document.querySelector(".tantalar-vpn__steps")!;
    expect(setup.textContent).toContain("docker compose -f compose.yml -f compose.vpn.yml up -d");
    expect(setup.textContent).not.toMatch(/checkout|docker\//);
    expect(screen.queryByLabelText("WireGuard file")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Linux service" }));
    expect(await screen.findByText(/Install wireguard-tools, iproute2, nftables and util-linux/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(apiMock.vpnPreflight).toHaveBeenCalledTimes(1));
    expect(apiMock.configureVpn).not.toHaveBeenCalled();
  });

  it("connects a prepared host in two actions and protects only enabled clients by default", async () => {
    apiMock.plugins.mockResolvedValue({ plugins: [...plugins.plugins, nativeClients.plugins[2]] });
    apiMock.vpnStatus.mockResolvedValue(linuxVpn());
    apiMock.configureVpn.mockResolvedValue(linuxVpn());
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByRole("heading", { name: "Connect your VPN" })).toBeTruthy();
    expect(screen.getByText("Ready to connect")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: /Native Torrent/ }) as HTMLInputElement).checked).toBe(true);
    const usenet = screen.getByRole("checkbox", { name: /Native Usenet/ }) as HTMLInputElement;
    expect(usenet.checked).toBe(false);
    expect(usenet.disabled).toBe(true);
    const connect = screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["client\nremote vpn.example 1194\n"], "provider.ovpn")] } });
    fireEvent.click(connect);
    expect(await screen.findByText(/This is an OpenVPN file/)).toBeTruthy();
    expect(apiMock.configureVpn).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [new File(["[Interface]\nPrivateKey = x\n"], "provider.conf")] } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(apiMock.configureVpn).toHaveBeenCalledWith(["dev.tantalar.plugin.torrent-native"], "[Interface]\nPrivateKey = x\n"));
  });

  it("can retry a failed client list without reporting that all clients are disabled", async () => {
    apiMock.plugins.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValue(nativeClients);
    apiMock.vpnStatus.mockResolvedValue(linuxVpn());
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByText("Could not check which download clients are enabled.")).toBeTruthy();
    expect(screen.queryByText(/Enable Native Torrent or Native Usenet/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
  });

  it("shows an honest empty state when no built-in download client is enabled", async () => {
    apiMock.vpnStatus.mockResolvedValue(linuxVpn());
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByText(/Enable Native Torrent or Native Usenet in Plugins first/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });

  it("shows a live Protected pill when both clients use the VPN", async () => {
    apiMock.plugins.mockResolvedValue(nativeClients);
    apiMock.vpnStatus.mockResolvedValue(linuxVpn({
      profiles: [{ profileId: "wg-1", protocol: "wireguard", endpointHost: "vpn.example" }],
      clients: ["torrent-native", "usenet-native"].map(name => ({
        clientId: `dev.tantalar.plugin.${name}`, profileId: "wg-1", health: "healthy", allowDispatch: true,
      })),
    }));
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    const pill = await screen.findByText("Protected");
    expect(pill.classList.contains("tantalar-status-pill")).toBe(true);
    expect(pill.getAttribute("role")).toBe("status");
    expect(pill.getAttribute("aria-live")).toBe("polite");
    const switches = screen.getAllByRole("switch") as HTMLInputElement[];
    expect(switches.map(item => [item.getAttribute("aria-label"), item.checked])).toEqual([["Native Torrent VPN", true], ["Native Usenet VPN", true]]);
    expect(screen.getAllByText("Downloads go through the VPN")).toHaveLength(2);
    expect(screen.queryByText("VPN connected")).toBeNull();
  });

  it("does not call a downloader that an administrator disabled blocked by the VPN", async () => {
    apiMock.plugins.mockResolvedValue({ plugins: nativeClients.plugins.map(plugin =>
      plugin.manifest.id === "dev.tantalar.plugin.usenet-native" ? { ...plugin, state: "disabled" } : plugin) });
    apiMock.vpnStatus.mockResolvedValue(linuxVpn({
      profiles: [{ profileId: "wg-1", protocol: "wireguard", endpointHost: "nl-ams.vpn.example" }],
      clients: [
        { clientId: "dev.tantalar.plugin.torrent-native", profileId: "wg-1", health: "healthy", allowDispatch: true },
        { clientId: "dev.tantalar.plugin.usenet-native", profileId: "wg-1", health: "down", allowDispatch: false },
      ],
    }));
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByText("Protected")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Native Usenet connection" })).getByText("Not enabled")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull();
  });

  it("manages saved protection: blocked state, retry, protect another client and confirmed direct access", async () => {
    apiMock.plugins.mockResolvedValue(nativeClients);
    const saved = linuxVpn({
      profiles: [{ profileId: "wg-1", protocol: "wireguard", endpointHost: "nl-ams.vpn.example" }],
      bindings: [{ clientId: "dev.tantalar.plugin.torrent-native", profileId: "wg-1", blocked: true }],
      clients: [
        { clientId: "dev.tantalar.plugin.torrent-native", profileId: "wg-1", health: "down", allowDispatch: false },
        { clientId: "dev.tantalar.plugin.usenet-native", profileId: null, health: null, allowDispatch: true },
      ],
    });
    apiMock.vpnStatus.mockResolvedValue(saved);
    apiMock.reconnectVpn.mockResolvedValue(saved);
    apiMock.protectVpnClient.mockResolvedValue(saved);
    apiMock.disconnectVpn.mockResolvedValue(saved);
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByRole("heading", { name: "Download protection" })).toBeTruthy();
    expect(screen.queryByText("nl-ams.vpn.example")).toBeNull();
    expect(screen.getByRole("button", { name: "Saved profile" })).toBeTruthy();
    expect(screen.getByText("Blocked", { selector: ".tantalar-status-pill" })).toBeTruthy();
    const torrent = screen.getByRole("region", { name: "Native Torrent connection" });
    const torrentSwitch = within(torrent).getByRole("switch", { name: "Native Torrent VPN" }) as HTMLInputElement;
    expect(torrentSwitch.checked).toBe(true);
    expect(within(torrent).getByText(/Downloads are stopped/)).toBeTruthy();
    expect(torrentSwitch.getAttribute("aria-describedby")).toBe(within(torrent).getByText(/Downloads are stopped/).id);
    fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
    await waitFor(() => expect(apiMock.reconnectVpn).toHaveBeenCalledWith("dev.tantalar.plugin.torrent-native"));
    const usenet = screen.getByRole("region", { name: "Native Usenet connection" });
    const usenetSwitch = within(usenet).getByRole("switch", { name: "Native Usenet VPN" }) as HTMLInputElement;
    expect(usenetSwitch.checked).toBe(false);
    await waitFor(() => expect(usenetSwitch.disabled).toBe(false));
    fireEvent.click(usenetSwitch);
    await waitFor(() => expect(apiMock.protectVpnClient).toHaveBeenCalledWith("dev.tantalar.plugin.usenet-native"));
    await waitFor(() => expect(torrentSwitch.disabled).toBe(false));
    fireEvent.click(torrentSwitch);
    expect(apiMock.disconnectVpn).not.toHaveBeenCalled();
    expect(torrentSwitch.checked).toBe(true);
    expect(within(torrent).getByText(/can see this server's IP address/)).toBeTruthy();
    expect(document.activeElement).toBe(within(torrent).getByRole("button", { name: "Cancel" }));
    // Toggling again cancels the confirmation without any change.
    fireEvent.click(torrentSwitch);
    expect(within(torrent).queryByText(/can see this server's IP address/)).toBeNull();
    fireEvent.click(torrentSwitch);
    fireEvent.click(within(torrent).getByRole("button", { name: "Confirm direct connection" }));
    await waitFor(() => expect(apiMock.disconnectVpn).toHaveBeenCalledWith("dev.tantalar.plugin.torrent-native"));
  });

  describe("downloaders that a required VPN stopped at startup", () => {
    const USENET = "dev.tantalar.plugin.usenet-native";
    const TORRENT = "dev.tantalar.plugin.torrent-native";
    const vpnWith = (usenet: { profileId: string | null; allowDispatch: boolean }, extra: Record<string, unknown> = {}) => linuxVpn({
      profiles: [{ profileId: "wg-1", protocol: "wireguard" }],
      bindings: usenet.profileId ? [{ clientId: USENET, profileId: "wg-1", blocked: !usenet.allowDispatch }] : [],
      clients: [
        { clientId: TORRENT, profileId: null, health: null, allowDispatch: true },
        { clientId: USENET, profileId: usenet.profileId, health: usenet.allowDispatch ? "healthy" : "down", allowDispatch: usenet.allowDispatch },
      ],
      ...extra,
    });
    const blocked = vpnWith({ profileId: "wg-1", allowDispatch: false });
    const connected = vpnWith({ profileId: "wg-1", allowDispatch: true });
    const usenetHealthy = { plugins: [...plugins.plugins, nativeClients.plugins.find(plugin => plugin.manifest.id === USENET)!] };

    it("offers the Compose restart fix even when all VPN tools are installed", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
      fireEvent.click(await screen.findByRole("button", { name: "Fix for Docker restarts" }));
      expect(screen.getByText(/Recreate the Tantalar container/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Download compose.vpn.yml" })).toBeTruthy();
      expect(apiMock.disconnectVpn).not.toHaveBeenCalled();
    });

    it("retries the correct torrent VPN and reports a bindings-only response that still blocks it", async () => {
      const legacy = linuxVpn({ bindings: [{ clientId: TORRENT, profileId: "wg-1", blocked: true }], clients: undefined });
      apiMock.vpnStatus.mockResolvedValue(legacy);
      apiMock.reconnectVpn.mockResolvedValue(legacy);
      mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
      fireEvent.click(await screen.findByRole("button", { name: "Retry connection" }));
      await waitFor(() => expect(apiMock.reconnectVpn).toHaveBeenCalledWith(TORRENT));
      expect(await screen.findByText(/The VPN is still down/)).toBeTruthy();
      expect(screen.queryByText(/Protected downloads can start/)).toBeNull();
    });

    it("does not claim VPN protection when a concurrent change removed the binding", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      apiMock.reconnectVpn.mockImplementation(async () => {
        apiMock.plugins.mockResolvedValue(usenetHealthy);
        return vpnWith({ profileId: null, allowDispatch: true });
      });
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      fireEvent.click(await screen.findByRole("button", { name: "Retry VPN" }));
      expect(await screen.findByText(/Could not confirm VPN protection/)).toBeTruthy();
      expect(screen.queryByText(/VPN connected/)).toBeNull();
    });

    it("checks the original protected clients when retry returns no bindings", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      apiMock.reconnectVpn.mockResolvedValue(linuxVpn({ clients: [], bindings: [] }));
      mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
      fireEvent.click(await screen.findByRole("button", { name: "Retry connection" }));
      expect(await screen.findByText(/Could not confirm VPN protection/)).toBeTruthy();
      expect(screen.queryByText(/Protected downloads can start/)).toBeNull();
    });

    it("does not count a stopped plugin as running after a VPN retry", async () => {
      apiMock.plugins.mockResolvedValue({ plugins: usenetHealthy.plugins.map(plugin =>
        plugin.manifest.id === USENET ? { ...plugin, state: "stopped" } : plugin) });
      apiMock.vpnStatus.mockResolvedValue(blocked);
      apiMock.reconnectVpn.mockResolvedValue(connected);
      mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
      fireEvent.click(await screen.findByRole("button", { name: "Retry connection" }));
      expect(await screen.findByText(/The VPN connected, but the Usenet downloader did not start/)).toBeTruthy();
    });

    it("names the VPN as the reason instead of the yaml file, and links to the VPN settings", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const notice = await screen.findByRole("alert", { name: "Usenet needs the VPN" });
      expect(within(notice).getByText(/The VPN did not connect/)).toBeTruthy();
      expect(within(notice).queryByText(/tantalar.yaml/)).toBeNull();
      expect(within(notice).getByRole("link", { name: "Open VPN settings" }).getAttribute("href")).toBe("#/admin/acquisition/vpn");
      expect(within(notice).getByRole("button", { name: "Retry VPN" })).toBeTruthy();
      expect(apiMock.usenetConfiguration).not.toHaveBeenCalled();
    });

    it("also names the VPN when the downloader failed", async () => {
      apiMock.plugins.mockResolvedValue({ plugins: [...plugins.plugins, { ...nativeClients.plugins.find(plugin => plugin.manifest.id === USENET)!, state: "failed" }] });
      apiMock.vpnStatus.mockResolvedValue(blocked);
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      expect(await screen.findByRole("alert", { name: "Usenet needs the VPN" })).toBeTruthy();
    });

    it("does not claim success when the VPN is still down after a retry", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      let finish!: (value: typeof blocked) => void;
      apiMock.reconnectVpn.mockReturnValue(new Promise(resolve => { finish = resolve; }));
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const notice = await screen.findByRole("alert", { name: "Usenet needs the VPN" });
      fireEvent.click(within(notice).getByRole("button", { name: "Retry VPN" }));
      await waitFor(() => expect(apiMock.reconnectVpn).toHaveBeenCalledWith(USENET));
      const check = within(notice).getByRole("button", { name: "Check again" }) as HTMLButtonElement;
      expect(check.disabled).toBe(true);
      expect(check.hasAttribute("data-loading")).toBe(false);
      expect(within(notice).getByRole("button", { name: "Retry VPN" }).hasAttribute("data-loading")).toBe(true);
      finish(blocked);
      expect(await within(notice).findByText(/The VPN is still down/)).toBeTruthy();
      expect(screen.queryByText(/VPN connected/)).toBeNull();
    });

    it("does not claim success when the VPN connects but the downloader is still missing", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      apiMock.reconnectVpn.mockResolvedValue(connected);
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const notice = await screen.findByRole("alert", { name: "Usenet needs the VPN" });
      apiMock.vpnStatus.mockResolvedValue(connected);
      fireEvent.click(within(notice).getByRole("button", { name: "Retry VPN" }));
      expect(await screen.findByText(/The VPN connected, but the Usenet downloader did not start/)).toBeTruthy();
      expect(screen.queryByText(/Usenet downloader is running/)).toBeNull();
    });

    it("confirms only when the VPN connects and the downloader runs", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      apiMock.reconnectVpn.mockImplementation(async () => {
        apiMock.plugins.mockResolvedValue(usenetHealthy);
        apiMock.vpnStatus.mockResolvedValue(connected);
        return connected;
      });
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const notice = await screen.findByRole("alert", { name: "Usenet needs the VPN" });
      fireEvent.click(within(notice).getByRole("button", { name: "Retry VPN" }));
      expect(await screen.findByText("VPN connected. The Usenet downloader is running.")).toBeTruthy();
      expect(screen.queryByRole("alert", { name: "Usenet needs the VPN" })).toBeNull();
      expect(await screen.findByTestId("usenet-settings")).toBeTruthy();
    });

    it("shows the server error when the retry fails", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      apiMock.reconnectVpn.mockRejectedValue(new Error("Select a download client with a saved VPN profile."));
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const notice = await screen.findByRole("alert", { name: "Usenet needs the VPN" });
      fireEvent.click(within(notice).getByRole("button", { name: "Retry VPN" }));
      expect(await within(notice).findByText("Select a download client with a saved VPN profile.")).toBeTruthy();
    });

    it("waits while another VPN change runs", async () => {
      apiMock.vpnStatus.mockResolvedValue({ ...blocked, busy: true });
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const notice = await screen.findByRole("alert", { name: "Usenet needs the VPN" });
      expect((within(notice).getByRole("button", { name: "Retry VPN" }) as HTMLButtonElement).disabled).toBe(true);
      expect(within(notice).getByText(/A VPN change is in progress/)).toBeTruthy();
    });

    it("checks the VPN again with Check again", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const notice = await screen.findByRole("alert", { name: "Usenet needs the VPN" });
      const calls = apiMock.vpnStatus.mock.calls.length;
      fireEvent.click(within(notice).getByRole("button", { name: "Check again" }));
      await waitFor(() => expect(apiMock.vpnStatus.mock.calls.length).toBeGreaterThan(calls));
    });

    it("keeps the usual guidance when the VPN is off for that downloader", async () => {
      apiMock.vpnStatus.mockResolvedValue(vpnWith({ profileId: null, allowDispatch: true }));
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const notice = await screen.findByRole("status", { name: "Usenet downloader is not loaded" });
      expect(within(notice).queryByRole("button", { name: "Retry VPN" })).toBeNull();
      expect(within(notice).queryByText(/VPN/)).toBeNull();
    });

    it("keeps the usual guidance when the VPN status cannot be read", async () => {
      apiMock.vpnStatus.mockRejectedValue(new Error("VPN manager is not loaded"));
      mount(<AcquisitionControl adminId="admin-1" activeSection="torrent" />);
      expect(await screen.findByRole("status", { name: "Torrent downloader is not loaded" })).toBeTruthy();
    });

    it("does not report a restarted connection in VPN settings while the tunnel is still down", async () => {
      apiMock.plugins.mockResolvedValue(usenetHealthy);
      apiMock.vpnStatus.mockResolvedValue(blocked);
      apiMock.reconnectVpn.mockResolvedValue(blocked);
      mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
      fireEvent.click(await screen.findByRole("button", { name: "Retry connection" }));
      expect(await screen.findByText("The VPN is still down. Check the WireGuard file and the server network settings.")).toBeTruthy();
      expect(screen.queryByText("Connection restarted.")).toBeNull();
    });

    it("lets VPN settings retry a protected downloader that is missing from the plugin list, and says it did not start", async () => {
      apiMock.vpnStatus.mockResolvedValue(blocked);
      apiMock.reconnectVpn.mockResolvedValue(connected);
      mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
      fireEvent.click(await screen.findByRole("button", { name: "Retry connection" }));
      await waitFor(() => expect(apiMock.reconnectVpn).toHaveBeenCalledWith(USENET));
      expect(await screen.findByText(/The VPN connected, but the Usenet downloader did not start/)).toBeTruthy();
      expect(screen.queryByText("Connection restarted.")).toBeNull();
    });
  });

  it("keeps the saved profile after the last client goes direct, and switches it on again with a pending state", async () => {
    apiMock.plugins.mockResolvedValue({ plugins: [...plugins.plugins, nativeClients.plugins[2]] });
    const off = linuxVpn({
      profiles: [{ profileId: "wg-1", protocol: "wireguard", endpointHost: "nl-ams.vpn.example" }],
      clients: ["torrent-native", "usenet-native"].map(name => ({ clientId: `dev.tantalar.plugin.${name}`, profileId: null, health: null, allowDispatch: true })),
    });
    apiMock.vpnStatus.mockResolvedValue(off);
    apiMock.configureVpn.mockClear();
    let finish: (value: unknown) => void = () => undefined;
    apiMock.protectVpnClient.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByRole("heading", { name: "Download protection" })).toBeTruthy();
    expect(screen.getByText("Off", { selector: ".tantalar-status-pill" })).toBeTruthy();
    expect(screen.queryByText("nl-ams.vpn.example")).toBeNull();
    expect(screen.getByRole("button", { name: "Saved profile" })).toBeTruthy();
    expect(screen.queryByLabelText("WireGuard file")).toBeNull();
    const torrent = screen.getByRole("region", { name: "Native Torrent connection" });
    const usenet = screen.getByRole("region", { name: "Native Usenet connection" });
    expect(within(torrent).getByText("Off. Uses the server's direct network")).toBeTruthy();
    const usenetSwitch = within(usenet).getByRole("switch", { name: "Native Usenet VPN" }) as HTMLInputElement;
    expect(usenetSwitch.disabled).toBe(true);
    expect(within(usenet).getByText("Not enabled")).toBeTruthy();
    const torrentSwitch = within(torrent).getByRole("switch", { name: "Native Torrent VPN" }) as HTMLInputElement;
    fireEvent.click(torrentSwitch);
    expect(apiMock.protectVpnClient).toHaveBeenCalledWith("dev.tantalar.plugin.torrent-native");
    expect(apiMock.configureVpn).not.toHaveBeenCalled();
    expect(await within(torrent).findByText("Connecting to the VPN…")).toBeTruthy();
    expect(torrentSwitch.checked).toBe(true);
    expect(torrentSwitch.disabled).toBe(true);
    expect(torrent.getAttribute("aria-busy")).toBe("true");
    finish(off);
    expect(await screen.findByText("Native Torrent now uses the VPN.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Replace WireGuard file" }));
    expect((screen.getByRole("checkbox", { name: /Native Torrent/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /Native Usenet/ }) as HTMLInputElement).disabled).toBe(true);
  });

  it("disables switching on while the host cannot enforce the VPN, but still allows switching a protected client off", async () => {
    apiMock.plugins.mockResolvedValue(nativeClients);
    apiMock.vpnStatus.mockResolvedValue(linuxVpn({
      enforcementReady: false,
      host: { platform: "linux", tools: {}, tunDevice: false, netAdmin: false, supported: false, missing: ["wg"], checkedAt: "2026-09-08T00:00:00Z" },
      profiles: [{ profileId: "wg-1", protocol: "wireguard", endpointHost: "vpn.example" }],
      clients: [
        { clientId: "dev.tantalar.plugin.torrent-native", profileId: "wg-1", health: "down", allowDispatch: false },
        { clientId: "dev.tantalar.plugin.usenet-native", profileId: null, health: null, allowDispatch: true },
      ],
    }));
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    expect(await screen.findByText("The server lost its VPN setup")).toBeTruthy();
    expect((screen.getByRole("switch", { name: "Native Usenet VPN" }) as HTMLInputElement).disabled).toBe(true);
    const torrentSwitch = screen.getByRole("switch", { name: "Native Torrent VPN" }) as HTMLInputElement;
    expect(torrentSwitch.disabled).toBe(false);
    fireEvent.click(torrentSwitch);
    expect(screen.getByRole("button", { name: "Confirm direct connection" })).toBeTruthy();
  });

  it("keeps Usenet server setup behind an explicit action and accepts a saved password", async () => {
    apiMock.usenetConfiguration.mockResolvedValue({
      ready: true,
      servers: [{ id: "existing", name: "Existing", host: "news.existing.test", port: 563, tls: "implicit", username: "reader", priority: 0, connections: 2, hasPassword: true, passwordSource: "stored" }],
      downloadRoots: ["/srv/usenet"],
      limitations: { starttls: false, par2: false, archives: false },
    });
    apiMock.plugins.mockResolvedValue({
      plugins: [{
        manifest: { id: "dev.tantalar.plugin.usenet-native", version: "0.1.0", provides: ["dev.tantalar.capability.usenet.engine"] },
        state: "healthy",
        restartCount: 0,
      }],
    });
    mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
    expect(await screen.findByRole("button", { name: "Add server" })).toBeTruthy();
    expect(screen.queryByLabelText(/^Host/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add server" }));
    fireEvent.change(await screen.findByLabelText(/^Host/), { target: { value: "news.example.test" } });
    fireEvent.change(screen.getByLabelText(/^Username/), { target: { value: "reader" } });
    fireEvent.change(document.getElementById("usenet-server-password")!, { target: { value: "usenet-password" } });
    fireEvent.change(document.getElementById("usenet-server-password-confirm")!, { target: { value: "usenet-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(apiMock.testUsenetServer).toHaveBeenCalledWith(expect.objectContaining({
      host: "news.example.test",
      password: "usenet-password",
      confirmPassword: "usenet-password",
      tls: "implicit",
    }));
    const pane = screen.getByRole("dialog", { name: "Add news server" });
    expect(await within(pane).findByText("Connected to news.example.test:563. Save the server to use it.")).toBeTruthy();
    fireEvent.click(within(pane).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Existing" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Edit Existing" })).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Remove Existing?" })).getByRole("button", { name: "Remove server" }));
    await waitFor(() => expect(apiMock.configureUsenet).toHaveBeenCalledWith([]));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit Existing" })).toBeNull());
  });

  describe("news server list", () => {
    const server = (id: string, name: string, priority: number, more: object = {}) => ({ id, name, host: `${id}.example.test`, port: 563, tls: "implicit", username: "reader", priority, connections: 8, hasPassword: true, passwordSource: "stored", ...more });
    const servers = [server("zulu", "Zulu", 0), server("alpha", "Alpha", 1, { passwordSource: "environment" }), server("mike", "Mango", 2, { hasPassword: false })];
    const names = () => screen.getAllByTestId(/^usenet-server-/).map(row => row.getAttribute("data-testid")!.replace("usenet-server-", ""));
    beforeEach(() => {
      apiMock.usenetConfiguration.mockResolvedValue({ ...savedUsenet, servers });
      apiMock.plugins.mockResolvedValue(usenetPlugin("healthy"));
    });

    it("uses the shared list with its count, readiness, search, filter and layouts", async () => {
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const section = within(await screen.findByRole("region", { name: "News servers" }));
      expect(section.getByText("3 news servers")).toBeTruthy();
      expect(section.getByText("Ready")).toBeTruthy();
      expect(section.getByText("1–3 of 3")).toBeTruthy();
      expect(names()).toEqual(["zulu", "alpha", "mike"]);
      for (const name of ["Filters", "Sort", "Customize"]) expect(section.getByRole("button", { name })).toBeTruthy();
      fireEvent.click(section.getByRole("button", { name: "Details layout" }));
      expect(section.getByRole("table")).toBeTruthy();
      fireEvent.change(section.getByRole("textbox", { name: "Filter news servers" }), { target: { value: "mike.example" } });
      await waitFor(() => expect(names()).toEqual(["mike"]));
      expect(section.getByText("Missing")).toBeTruthy();
    });

    it("keeps the saved order when the list is sorted in another order", async () => {
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      fireEvent.click(await screen.findByRole("button", { name: "Sort" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Name" }));
      await waitFor(() => expect(names()).toEqual(["alpha", "mike", "zulu"]));
      fireEvent.click(screen.getByRole("button", { name: "Edit Mango" }));
      const pane = within(await screen.findByRole("dialog", { name: "Edit Mango" }));
      fireEvent.change(pane.getByLabelText(/^Username/), { target: { value: "reader2" } });
      fireEvent.click(pane.getByRole("button", { name: "Save server" }));
      await waitFor(() => expect(apiMock.configureUsenet).toHaveBeenCalled());
      const saved = apiMock.configureUsenet.mock.calls[0]![0] as Array<{ id: string; priority: number }>;
      expect(saved.map(item => [item.id, item.priority])).toEqual([["zulu", 0], ["alpha", 1], ["mike", 2]]);
    });

    it("tests a saved server in its row and clears the result when the editor opens", async () => {
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const row = within(await screen.findByTestId("usenet-server-alpha"));
      fireEvent.click(row.getByRole("button", { name: "Test Alpha" }));
      expect(await row.findByText("Connected to alpha.example.test:563.")).toBeTruthy();
      const sent = apiMock.testUsenetServer.mock.calls[0]![0];
      expect(sent).toMatchObject({ id: "alpha", host: "alpha.example.test" });
      expect(Object.keys(sent)).not.toEqual(expect.arrayContaining(["hasPassword"]));
      expect(apiMock.configureUsenet).not.toHaveBeenCalled();
      fireEvent.click(row.getByRole("button", { name: "Edit Alpha" }));
      await screen.findByRole("dialog", { name: "Edit Alpha" });
      expect(screen.queryByText("Connected to alpha.example.test:563.")).toBeNull();
    });

    it("keeps list tests separate from an open server editor", async () => {
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const row = within(await screen.findByTestId("usenet-server-alpha"));
      fireEvent.click(row.getByRole("button", { name: "Edit Alpha" }));
      const pane = within(await screen.findByRole("dialog", { name: "Edit Alpha" }));
      expect(row.getByRole("button", { name: "Test Alpha" })).toHaveProperty("disabled", true);
      fireEvent.click(pane.getByRole("button", { name: "Test connection" }));
      fireEvent.click(row.getByRole("button", { name: "Test Alpha" }));
      expect(await pane.findByText("Connected to alpha.example.test:563. Save the server to use it.")).toBeTruthy();
      expect(apiMock.testUsenetServer).toHaveBeenCalledTimes(1);
      fireEvent.click(pane.getByRole("button", { name: "Cancel" }));
      expect(row.getByRole("button", { name: "Test Alpha" })).toHaveProperty("disabled", false);
    });

    it("drops a row result when a refresh brings other settings for that server", async () => {
      apiMock.testUsenetServer.mockRejectedValue(new Error("Connection timed out."));
      apiMock.plugins.mockResolvedValue(usenetPlugin("degraded"));
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const row = within(await screen.findByTestId("usenet-server-zulu"));
      fireEvent.click(row.getByRole("button", { name: "Test Zulu" }));
      expect((await row.findByRole("alert")).textContent).toContain("did not answer in time");
      apiMock.usenetConfiguration.mockResolvedValue({ ...savedUsenet, servers: [{ ...servers[0]!, host: "moved.example.test" }, ...servers.slice(1)] });
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(await screen.findByText("moved.example.test:563")).toBeTruthy();
      expect(screen.queryByText(/did not answer in time/)).toBeNull();
    });

    it("tests an edited server before it is saved, also after a switch to an environment variable", async () => {
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit Zulu" }));
      const pane = within(await screen.findByRole("dialog", { name: "Edit Zulu" }));
      fireEvent.change(pane.getByLabelText(/^Host/), { target: { value: "new.example.test" } });
      fireEvent.change(document.getElementById("usenet-server-password")!, { target: { value: "half-typed" } });
      expect((pane.getByRole("button", { name: "Test connection" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(pane.getByRole("button", { name: "Advanced settings" }));
      fireEvent.click(pane.getByRole("switch", { name: /environment variable/ }));
      fireEvent.change(document.getElementById("usenet-server-secret")!, { target: { value: "TANTALAR_SECRET_USENET_TEST" } });
      fireEvent.click(pane.getByRole("button", { name: "Test connection" }));
      expect(await pane.findByText("Connected to new.example.test:563. Save the server to use it.")).toBeTruthy();
      const sent = apiMock.testUsenetServer.mock.calls[0]![0];
      expect(sent).toMatchObject({ id: "zulu", host: "new.example.test", passwordEnv: "TANTALAR_SECRET_USENET_TEST" });
      expect(sent).not.toHaveProperty("password");
      expect(apiMock.configureUsenet).not.toHaveBeenCalled();
    });
  });

  describe("news server editor feedback", () => {
    const fillNewServer = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Add server" }));
      const pane = await screen.findByRole("dialog", { name: "Add news server" });
      fireEvent.change(within(pane).getByLabelText(/^Host/), { target: { value: "news.example.test" } });
      fireEvent.change(within(pane).getByLabelText(/^Username/), { target: { value: "reader" } });
      fireEvent.change(document.getElementById("usenet-server-password")!, { target: { value: "fixture-pass" } });
      fireEvent.change(document.getElementById("usenet-server-password-confirm")!, { target: { value: "fixture-pass" } });
      return pane;
    };
    it("gives a new server a free id after another one with the same name was removed", async () => {
      // Three servers named Primary got these ids. The second one was removed.
      const saved = (id: string, priority: number) => ({ id, name: "Primary", host: `${id}.test`, port: 563, tls: "implicit", username: "reader", priority, connections: 4, hasPassword: true, passwordSource: "stored" });
      apiMock.plugins.mockResolvedValue({ plugins: [{ manifest: { id: "dev.tantalar.plugin.usenet-native", version: "0.1.0", provides: [] }, state: "healthy", restartCount: 0 }] });
      apiMock.usenetConfiguration.mockResolvedValue({ ready: true, servers: [saved("primary", 0), saved("primary-3", 2)], downloadRoots: ["/srv/usenet"], limitations: { starttls: false, par2: true, archives: true } });
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Save server" }));
      await waitFor(() => expect(apiMock.configureUsenet).toHaveBeenCalled());
      const ids = (apiMock.configureUsenet.mock.calls[0]![0] as Array<{ id: string }>).map(server => server.id);
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size, ids.join(", ")).toBe(3);
    });
    const paneResult = (pane: HTMLElement) => within(pane).getByTestId("usenet-pane-result");
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
      return { promise, resolve, reject };
    };
    beforeEach(() => {
      apiMock.usenetConfiguration.mockResolvedValue({ ...savedUsenet, servers: [] });
      apiMock.plugins.mockResolvedValue(usenetPlugin("healthy"));
    });

    it("shows the test progress and a lasting success inside the pane", async () => {
      const reply = deferred<{ ok: true; server: object }>();
      apiMock.testUsenetServer.mockReturnValue(reply.promise);
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Test connection" }));
      expect(paneResult(pane).textContent).toBe("Testing connection to news.example.test:563…");
      await act(async () => { reply.resolve({ ok: true, server: {} }); });
      expect(paneResult(pane).textContent).toBe("Connected to news.example.test:563. Save the server to use it.");
      expect(paneResult(pane).getAttribute("data-tone")).toBe("success");
      // The result stays: it is not a toast.
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
      expect(paneResult(pane).textContent).toContain("Connected to news.example.test:563");
      expect(screen.queryByTestId("inline-notice")).toBeNull();
    });

    it("treats an explicit ok:false reply as a failed test", async () => {
      apiMock.testUsenetServer.mockResolvedValue({ ok: false, error: "Authentication rejected by the server." });
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(paneResult(pane).getAttribute("data-tone")).toBe("error"));
      expect(paneResult(pane).textContent).toBe("The server did not accept the sign-in. Check the username and password.");
      expect(within(pane).getByRole("alert").textContent).toBe(paneResult(pane).textContent);
    });

    it("never claims success for a malformed test reply (a string ok)", async () => {
      apiMock.testUsenetServer.mockResolvedValue({ ok: "true", server: {} });
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(paneResult(pane).getAttribute("data-tone")).toBe("error"));
      expect(paneResult(pane).textContent).toBe("Tantalar got an unexpected reply. Test again.");
      expect(screen.queryByText(/Connected to/)).toBeNull();
    });

    it("shows a rejected test inside the pane, once", async () => {
      apiMock.testUsenetServer.mockRejectedValue(new Error("Connection timed out."));
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(paneResult(pane).textContent).toBe("The server did not answer in time. Check the host and TLS port, then test again."));
      expect(screen.getAllByText(/did not answer in time/)).toHaveLength(1);
    });

    it("clears a test result when a field changes and ignores a reply for old values", async () => {
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(paneResult(pane).getAttribute("data-tone")).toBe("success"));
      fireEvent.change(within(pane).getByLabelText(/^Host/), { target: { value: "news2.example.test" } });
      expect(paneResult(pane).textContent).toBe("");

      const late = deferred<{ ok: true; server: object }>();
      apiMock.testUsenetServer.mockReturnValue(late.promise);
      fireEvent.click(within(pane).getByRole("button", { name: "Test connection" }));
      expect(paneResult(pane).textContent).toBe("Testing connection to news2.example.test:563…");
      fireEvent.change(within(pane).getByLabelText(/^Username/), { target: { value: "reader2" } });
      expect(paneResult(pane).textContent).toBe("");
      await act(async () => { late.resolve({ ok: true, server: {} }); });
      expect(paneResult(pane).textContent).toBe("");
      expect((within(pane).getByRole("button", { name: "Test connection" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("drops a test reply that arrives after the pane closed", async () => {
      const late = deferred<{ ok: true; server: object }>();
      apiMock.testUsenetServer.mockReturnValue(late.promise);
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Test connection" }));
      fireEvent.click(within(pane).getByRole("button", { name: "Close news server editor" }));
      expect(screen.queryByRole("dialog", { name: "Add news server" })).toBeNull();
      await act(async () => { late.resolve({ ok: true, server: {} }); });
      fireEvent.click(screen.getByRole("button", { name: "Add server" }));
      const reopened = await screen.findByRole("dialog", { name: "Add news server" });
      expect(paneResult(reopened).textContent).toBe("");
      expect(screen.queryByText(/Connected to/)).toBeNull();
    });

    it("keeps the draft and shows a failed save inside the pane, not under Downloader", async () => {
      const save = deferred<unknown>();
      apiMock.configureUsenet.mockReturnValue(save.promise);
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Save server" }));
      expect(paneResult(pane).textContent).toBe("Saving server…");
      await act(async () => { save.reject(new Error("Usenet configuration cannot change while the worker is advancing a job")); });
      const result = paneResult(pane);
      expect(result.getAttribute("data-tone")).toBe("error");
      expect(result.textContent).toBe("Could not save the server: Usenet configuration cannot change while the worker is advancing a job. Your changes are still here.");
      expect(screen.getByRole("dialog", { name: "Add news server" })).toBe(pane);
      expect((within(pane).getByLabelText(/^Host/) as HTMLInputElement).value).toBe("news.example.test");
      expect(screen.queryByTestId("inline-notice")).toBeNull();
      expect(screen.getAllByText(/worker is advancing a job/)).toHaveLength(1);
    });

    it("closes the pane after a save, keeps the page success and opens clean next time", async () => {
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
      const pane = await fillNewServer();
      fireEvent.click(within(pane).getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(paneResult(pane).getAttribute("data-tone")).toBe("success"));
      fireEvent.click(within(pane).getByRole("button", { name: "Save server" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add news server" })).toBeNull());
      expect(await screen.findByText("Usenet server saved.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Add server" }));
      const reopened = await screen.findByRole("dialog", { name: "Add news server" });
      expect(paneResult(reopened).textContent).toBe("");
    });
  });

  const usenetPlugin = (state: string) => ({
    plugins: [{
      manifest: { id: "dev.tantalar.plugin.usenet-native", version: "0.1.0", provides: ["dev.tantalar.capability.usenet.engine"] },
      state,
      restartCount: 0,
    }],
  });
  const savedUsenet = {
    ready: true,
    servers: [{ id: "existing", name: "Existing", host: "news.existing.test", port: 563, tls: "implicit", username: "reader", priority: 0, connections: 2, hasPassword: true, passwordSource: "stored" }],
    downloadRoots: ["/srv/usenet"],
    limitations: { starttls: false, par2: true, archives: true },
  };

  it("shows Usenet as running with no plugin notice when the plugin is healthy", async () => {
    apiMock.usenetConfiguration.mockResolvedValue(savedUsenet);
    apiMock.plugins.mockResolvedValue(usenetPlugin("healthy"));
    mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
    expect(await screen.findByText("news.existing.test:563")).toBeTruthy();
    expect(screen.getByText("Running", { selector: ".tantalar-status" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Usenet downloader/ })).toBeNull();
  });

  it("keeps saved Usenet servers visible while a health check is missed and recovers on the next poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      apiMock.usenetConfiguration.mockResolvedValue(savedUsenet);
      apiMock.plugins.mockResolvedValue(usenetPlugin("degraded"));
      mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);

      const notice = await screen.findByRole("status", { name: "Usenet downloader missed a health check" });
      expect(within(notice).getByText("Tantalar checks again automatically. If this notice stays, restart it in Plugins.")).toBeTruthy();
      expect(within(notice).getByRole("link", { name: "Open Plugins" }).getAttribute("href")).toBe("#/admin/extensions");
      expect(await screen.findByText("Existing")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Edit Existing" }).hasAttribute("disabled")).toBe(false);
      expect(screen.getByText("Health check missed", { selector: ".tantalar-status" })).toBeTruthy();
      expect(screen.queryByText("Running", { selector: ".tantalar-status" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Add Usenet job/ })).toBeNull();

      apiMock.plugins.mockResolvedValue(usenetPlugin("healthy"));
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await waitFor(() => expect(screen.queryByRole("status", { name: "Usenet downloader missed a health check" })).toBeNull());
      expect(screen.getByText("Running", { selector: ".tantalar-status" })).toBeTruthy();
      expect(screen.getByText("Existing")).toBeTruthy();

      // Healthy plugins are not polled.
      const calls = apiMock.plugins.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(apiMock.plugins.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disables Add server when the last successful Usenet list was empty and refresh fails", async () => {
    apiMock.usenetConfiguration.mockResolvedValue({ ...savedUsenet, servers: [] });
    apiMock.plugins.mockResolvedValue(usenetPlugin("degraded"));
    mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
    expect(await screen.findByText("No news servers added")).toBeTruthy();
    apiMock.usenetConfiguration.mockRejectedValue(new Error("Usenet engine did not answer."));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText(/Editing is paused/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add server" }).hasAttribute("disabled")).toBe(true);
  });

  it("explains in the manual Add Usenet job form that manual downloads are not linked to a library title", async () => {
    apiMock.usenetConfiguration.mockResolvedValue(savedUsenet);
    apiMock.plugins.mockResolvedValue(usenetPlugin("healthy"));
    mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add Usenet job" }));
    const input = screen.getByLabelText(/^NZB URL or server path/);
    fireEvent.change(input, { target: { value: "invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "Test source format" }));
    expect(screen.getByText(/absolute .nzb path/)).toBeTruthy();
    fireEvent.change(input, { target: { value: "/example/download.NZB" } });
    fireEvent.click(screen.getByRole("button", { name: "Test source format" }));
    expect(screen.getByText(/absolute .nzb path/)).toBeTruthy();
    fireEvent.change(input, { target: { value: "C:\\example\\download.nzb" } });
    fireEvent.click(screen.getByRole("button", { name: "Test source format" }));
    expect(screen.getByText(/The source format looks valid/)).toBeTruthy();
    fireEvent.change(input, { target: { value: "/example/download.nzb" } });
    expect(screen.queryByText(/absolute .nzb path/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Test source format" }));
    expect(screen.getByText(/The source format looks valid/)).toBeTruthy();
    expect(apiMock.createDownload).not.toHaveBeenCalled();
    expect(await screen.findByText(/Manual downloads are not automatically linked to a library title\./)).toBeTruthy();
  });

  it("keeps the last good Usenet list read-only after a failed refresh and unlocks it on Retry", async () => {
    apiMock.usenetConfiguration.mockResolvedValue(savedUsenet);
    apiMock.plugins.mockResolvedValue(usenetPlugin("degraded"));
    mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
    expect(await screen.findByText("Existing")).toBeTruthy();

    apiMock.usenetConfiguration.mockRejectedValue(new Error("Usenet engine did not answer."));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Could not refresh the server list. Editing is paused until it loads.")).toBeTruthy();
    expect(screen.getByText("Existing")).toBeTruthy();
    expect(screen.queryByText("No news servers added")).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Existing" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Test Existing" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Add server" }).hasAttribute("disabled")).toBe(true);

    apiMock.usenetConfiguration.mockResolvedValue(savedUsenet);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("Could not refresh the server list. Editing is paused until it loads.")).toBeNull());
    expect(screen.getByRole("button", { name: "Edit Existing" }).hasAttribute("disabled")).toBe(false);
    expect(apiMock.configureUsenet).not.toHaveBeenCalled();
  });

  it("shows a retryable error instead of an empty Usenet list when a degraded plugin cannot answer", async () => {
    apiMock.usenetConfiguration.mockRejectedValue(new Error("Usenet engine did not answer."));
    apiMock.plugins.mockResolvedValue(usenetPlugin("degraded"));
    mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
    expect(await screen.findByRole("status", { name: "Usenet downloader missed a health check" })).toBeTruthy();
    expect(await screen.findByText("Usenet engine did not answer.")).toBeTruthy();
    expect(screen.queryByText("No news servers added")).toBeNull();

    apiMock.usenetConfiguration.mockResolvedValue(savedUsenet);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Existing")).toBeTruthy();
  });

  it("keeps the last known plugin state when Check again fails", async () => {
    apiMock.plugins.mockResolvedValue(usenetPlugin("failed"));
    mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);
    const notice = await screen.findByRole("alert", { name: "Usenet downloader failed" });
    expect(within(notice).getByText("Tantalar does not restart it automatically. Restart it in Plugins.")).toBeTruthy();
    expect(within(notice).getByRole("link", { name: "Open Plugins" })).toBeTruthy();
    // A failed plugin cannot answer, so its settings are not requested.
    expect(apiMock.usenetConfiguration).not.toHaveBeenCalled();
    expect(screen.queryByText("Running")).toBeNull();

    apiMock.plugins.mockRejectedValue(new Error("Plugins did not answer."));
    fireEvent.click(within(notice).getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Could not check the plugin state. This is the last known state.")).toBeTruthy();
    expect(screen.getByRole("alert", { name: "Usenet downloader failed" })).toBeTruthy();
  });

  it("says when the VPN manager is starting and when Usenet is not loaded", async () => {
    apiMock.plugins.mockResolvedValue({
      plugins: [{ manifest: { id: "dev.tantalar.plugin.vpn-manager", version: "0.1.0", provides: [] }, state: "starting", restartCount: 0 }],
    });
    mount(<AcquisitionControl adminId="admin-1" activeSection="vpn" />);
    const notice = await screen.findByRole("status", { name: "VPN manager is starting" });
    expect(within(notice).getByText("This page updates when it is ready.")).toBeTruthy();
    expect(within(notice).queryByRole("link", { name: "Open Plugins" })).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Usenet" }));
    expect(await screen.findByRole("status", { name: "Usenet downloader is not loaded" })).toBeTruthy();
    expect(apiMock.usenetConfiguration).not.toHaveBeenCalled();
  });

  it("shows how to recover when Usenet has no download root", async () => {
    apiMock.plugins.mockResolvedValue({
      plugins: [{
        manifest: { id: "dev.tantalar.plugin.usenet-native", version: "0.1.0", provides: ["dev.tantalar.capability.usenet.engine"] },
        state: "healthy",
        restartCount: 0,
      }],
    });
    mount(<AcquisitionControl adminId="admin-1" activeSection="usenet" />);

    expect(await screen.findByText("Needs setup")).toBeTruthy();
    expect(screen.getByText("No download root is configured. Add a download root to the Usenet host configuration, then restart Tantalar.")).toBeTruthy();
  });

  it("keeps manual native job creation behind an explicit action", async () => {
    apiMock.plugins.mockResolvedValue({
      plugins: [{
        manifest: { id: "dev.tantalar.plugin.torrent-native", version: "0.1.0", provides: ["dev.tantalar.capability.download-client"] },
        state: "healthy",
        restartCount: 0,
      }],
    });
    mount(<AcquisitionControl adminId="admin-1" activeSection="torrent" />);
    expect(await screen.findByRole("button", { name: "Add Torrent job" })).toBeTruthy();
    expect(screen.queryByLabelText(/^Absolute download root/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Set download root" }));
    fireEvent.change(screen.getByLabelText(/^Absolute download root/), { target: { value: "/srv/tantalar/downloads" } });
    fireEvent.click(screen.getByRole("button", { name: "Save root" }));
    expect(apiMock.configureTorrent).toHaveBeenCalledWith(["/srv/tantalar/downloads"]);
    expect(screen.queryByLabelText(/^Title/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add Torrent job" }));
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();
    fireEvent.change(await screen.findByLabelText(/^Title/), { target: { value: "Legal fixture" } });
    fireEvent.change(screen.getByLabelText(/^Magnet link, torrent URL or server path/), { target: { value: "magnet:?xt=urn:btih:0123456789012345678901234567890123456789" } });
    fireEvent.click(screen.getByRole("button", { name: "Test source format" }));
    expect(screen.getByText(/The source format looks valid/)).toBeTruthy();
    expect(apiMock.createDownload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add to Downloads" }));
    expect(apiMock.createDownload).toHaveBeenCalledWith(expect.objectContaining({ kind: "torrent", title: "Legal fixture" }));
    expect(await screen.findByText("Job added to Downloads.")).toBeTruthy();
  });

  it("toggles internet torrent downloads and warns when VPN protection is inactive or blocked", async () => {
    apiMock.plugins.mockResolvedValue({
      plugins: [{
        manifest: { id: "dev.tantalar.plugin.torrent-native", version: "0.1.0", provides: ["dev.tantalar.capability.download-client"] },
        state: "healthy",
        restartCount: 0,
      }],
    });
    apiMock.torrentStatus
      .mockResolvedValueOnce({
        ready: false,
        engine: "webtorrent",
        trackerMode: "disabled",
        internetDownloadsEnabled: false,
        dhtEnabled: false,
        pexEnabled: false,
        publicDiscoveryEnabled: false,
        downloadRootsConfigured: 1,
        downloadRoots: ["/srv/tantalar/downloads/torrent"],
        activeJobs: 0,
        limitations: [],
        vpn: { protected: false, allowDispatch: true, health: null, profileId: null },
      })
      .mockResolvedValueOnce({
        ready: true,
        engine: "webtorrent",
        trackerMode: "public",
        internetDownloadsEnabled: true,
        dhtEnabled: true,
        pexEnabled: true,
        publicDiscoveryEnabled: true,
        downloadRootsConfigured: 1,
        downloadRoots: ["/srv/tantalar/downloads/torrent"],
        activeJobs: 0,
        limitations: [],
        vpn: { protected: false, allowDispatch: true, health: null, profileId: null },
      });
    apiMock.configureTorrent.mockResolvedValueOnce({
      ready: true,
      engine: "webtorrent",
      trackerMode: "public",
      internetDownloadsEnabled: true,
      dhtEnabled: true,
      pexEnabled: true,
      publicDiscoveryEnabled: true,
      downloadRootsConfigured: 1,
      downloadRoots: ["/srv/tantalar/downloads/torrent"],
      activeJobs: 0,
      limitations: [],
      vpn: { protected: false, allowDispatch: true, health: null, profileId: null },
    });

    mount(<AcquisitionControl adminId="admin-1" activeSection="torrent" />);
    const toggle = await screen.findByRole("switch", { name: /Allow internet downloads/i });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText("Direct internet connection")).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(apiMock.configureTorrent).toHaveBeenCalledWith({ internetDownloadsEnabled: true }));
    expect(await screen.findByText("Direct internet connection")).toBeTruthy();
    expect(screen.getByText("Public trackers, DHT and PEX")).toBeTruthy();
    expect(screen.getByText("DHT and PEX off for private .torrent files")).toBeTruthy();
  });

  it("shows WireGuard protection and kill-switch status on the Torrent panel", async () => {
    apiMock.plugins.mockResolvedValue({
      plugins: [{
        manifest: { id: "dev.tantalar.plugin.torrent-native", version: "0.1.0", provides: ["dev.tantalar.capability.download-client"] },
        state: "healthy",
        restartCount: 0,
      }],
    });
    apiMock.torrentStatus.mockResolvedValueOnce({
      ready: true,
      engine: "webtorrent",
      trackerMode: "public",
      internetDownloadsEnabled: true,
      dhtEnabled: true,
      pexEnabled: true,
      publicDiscoveryEnabled: true,
      downloadRootsConfigured: 1,
      downloadRoots: ["/srv/tantalar/downloads/torrent"],
      activeJobs: 0,
      limitations: [],
      vpn: { protected: true, allowDispatch: false, health: "down", profileId: "wg-12345" },
    });

    mount(<AcquisitionControl adminId="admin-1" activeSection="torrent" />);
    expect(await screen.findByText("VPN kill switch active")).toBeTruthy();
    expect(screen.queryByText("Direct internet connection")).toBeNull();
    expect(screen.getByText("Blocked by kill switch")).toBeTruthy();
  });

  it("shows an error with Retry when the first load of playback administration fails", async () => {
    apiMock.playbackAdmin.mockRejectedValueOnce(new Error("capability-unavailable"));
    apiMock.playbackAdmin.mockReturnValue(new Promise(() => {}));
    mount(<PlaybackControl />);
    await waitFor(() => expect(apiMock.playbackAdmin).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText(/Loading playback administration/)?.textContent).toBeUndefined());
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("alert").textContent).toContain("capability-unavailable");
    // The next attempt has no answer yet. The error and Retry stay.
    fireEvent.click(retry);
    await waitFor(() => expect(apiMock.playbackAdmin).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText(/Loading playback administration/)).toBeNull();
  });

  it("reports a failed FFmpeg check without assuming that FFmpeg is missing", async () => {
    const snapshot = await apiMock.playbackAdmin();
    apiMock.playbackAdmin.mockResolvedValue({
      ...snapshot, probe: { available: false, version: null, hardwareAcceleration: [], encoders: [] },
    });
    mount(<PlaybackControl />);
    expect(await screen.findByText("FFmpeg check failed")).toBeTruthy();
    expect(screen.queryByText("FFmpeg missing")).toBeNull();
    expect(screen.queryByText(/Install FFmpeg/)).toBeNull();
    expect(screen.getByText("Try the check again before you change playback settings.")).toBeTruthy();
  });

  it.each([
    ["missing", "Tantalar could not find FFmpeg. Check the configured path."],
    ["not-executable", "The service account cannot run FFmpeg. Check the file permissions."],
  ])("explains an FFmpeg %s result", async (status, message) => {
    const snapshot = await apiMock.playbackAdmin();
    apiMock.playbackAdmin.mockResolvedValue({ ...snapshot, probe: { ...snapshot.probe, available: false, status, version: null } });
    mount(<PlaybackControl />);
    expect(await screen.findByText(message)).toBeTruthy();
  });

  it("distinguishes device load from a running Tantalar hardware encoder", async () => {
    const snapshot = await apiMock.playbackAdmin();
    const device = { index: 0, name: "NVIDIA GeForce GTX 1050 Ti", utilization: 0, encoder: 13, decoder: null,
      usedMiB: 256, totalMiB: 4096, history: [{ at: 0, value: 38 }, { at: 2000, value: 5 }, { at: 20000, value: 0 }] };
    const gpu = { hardwareEncoder: "h264_nvenc", devices: [device] };
    apiMock.playbackAdmin.mockResolvedValue({ ...snapshot, gpu });
    mount(<PlaybackControl />);
    const section = await screen.findByRole("region", { name: "GPU acceleration" });
    const panel = within(section);
    expect(panel.getByText("NVENC ready")).toBeTruthy();
    expect(panel.getByRole("meter", { name: "VRAM used on GPU 0, NVIDIA GeForce GTX 1050 Ti" }).getAttribute("aria-valuenow")).toBe("256");
    expect(panel.getByText("Unavailable")).toBeTruthy();
    const plot = panel.getByRole("img", { name: /Current 0%. Peak 38%/ });
    expect(plot.querySelector("path:last-child")?.getAttribute("d")).toBe("M400 62h0 L420 95 M600 100h0");
    apiMock.playbackAdmin.mockResolvedValue({ ...snapshot,
      gpu: { ...gpu, devices: [device, { ...device, index: 1, history: [], utilization: 17 }] },
      sessions: [{ ...snapshot.sessions[0], videoEncoder: "h264_nvenc" }] });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await panel.findByText("NVENC active")).toBeTruthy();
    expect(panel.getByRole("img", { name: /GPU 1, NVIDIA GeForce GTX 1050 Ti.*Peak 17%/ })).toBeTruthy();
    apiMock.playbackAdmin.mockResolvedValue({ ...snapshot, gpu: { hardwareEncoder: null, devices: [] } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await panel.findByText("No verified GPU encoder")).toBeTruthy();
    expect(panel.queryByRole("meter")).toBeNull();
    expect(panel.queryByRole("img")).toBeNull();
  });

  it("keeps the last minute of the GPU chart while a reading is missing, with the gap visible", async () => {
    const snapshot = await apiMock.playbackAdmin();
    const device = { index: 0, name: "NVIDIA A2", utilization: null, encoder: null, decoder: null, usedMiB: null, totalMiB: null,
      history: [{ at: 0, value: 60 }, { at: 2000, value: 40 }, { at: 4000, value: null }, { at: 6000, value: 20 }, { at: 8000, value: null }] };
    apiMock.playbackAdmin.mockResolvedValue({ ...snapshot, gpu: { hardwareEncoder: null, devices: [device] } });
    mount(<PlaybackControl />);
    const panel = within(await screen.findByRole("region", { name: "GPU acceleration" }));
    const plot = panel.getByRole("img", { name: /Current Unavailable. Peak 60%/ });
    expect(plot.querySelector("path:last-child")?.getAttribute("d")?.replace(/ +/g, " ").trim()).toBe("M520 40h0 L540 60 M580 80h0");
    expect(plot.querySelector("i")).toBeNull();
    expect(panel.queryByRole("meter")).toBeNull();
    // Without one real reading there is no chart to draw.
    apiMock.playbackAdmin.mockResolvedValue({ ...snapshot, gpu: { hardwareEncoder: null, devices: [{ ...device, history: [{ at: 0, value: null }] }] } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await panel.findByText("GPU utilisation unavailable")).toBeTruthy();
    expect(panel.queryByRole("img")).toBeNull();
  });

  it("shows a saved software policy and no invented readings without nvidia-smi", async () => {
    const snapshot = await apiMock.playbackAdmin();
    apiMock.playbackAdmin.mockResolvedValue({ ...snapshot, policy: { ...snapshot.policy, hardwareAcceleration: "software" } });
    mount(<PlaybackControl />);
    const panel = within(await screen.findByRole("region", { name: "GPU acceleration" }));
    expect(panel.getByText("Software only")).toBeTruthy();
    expect(panel.getByText(/GPU readings unavailable/)).toBeTruthy();
    expect(panel.queryByRole("meter")).toBeNull();
  });

  it.each(["auto", "vulkan"])("offers only hardware acceleration that has an encoder, with the saved value %s", async (saved) => {
    const snapshot = await apiMock.playbackAdmin();
    apiMock.playbackAdmin.mockResolvedValue({
      ...snapshot, policy: { ...snapshot.policy, hardwareAcceleration: saved },
      probe: { ...snapshot.probe, hardwareAcceleration: ["vdpau", "cuda", "vaapi", "qsv", "drm", "opencl", "vulkan"] },
    });
    mount(<PlaybackControl />);
    const select = await screen.findByLabelText("Hardware acceleration") as HTMLSelectElement;
    const offered = [...select.options].map(option => option.value);
    expect(offered).toEqual(["auto", "software", "cuda", "vaapi", "qsv", ...(saved === "vulkan" ? ["vulkan"] : [])]);
    expect(select.value).toBe(saved);
    expect(Boolean(screen.queryByText(/no encoder for vulkan/i))).toBe(saved === "vulkan");
  });

  it("manages live playback sessions, durable policy and decision previews", async () => {
    let finishPolicy!: () => void;
    const policySaved = new Promise<void>((resolve) => { finishPolicy = resolve; });
    apiMock.updatePlaybackPolicy.mockImplementationOnce(async (policy) => {
      await policySaved;
      return { policy };
    });
    mount(<PlaybackControl />);
    expect((await screen.findAllByText("Example movie")).length).toBeGreaterThan(0);
    expect(screen.getByText("alex")).toBeTruthy();
    expect(screen.getByText("1 active session")).toBeTruthy();
    // FFmpeg facts sit in an expandable section.
    const ffmpeg = screen.getByRole("button", { name: "FFmpeg details" });
    expect(ffmpeg.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(ffmpeg);
    expect(screen.getByRole("button", { name: "FFmpeg details" }).getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Stop transcode" }));
    expect(apiMock.stopPlaybackSession).not.toHaveBeenCalled();
    stopTranscode();
    await waitFor(() => expect(apiMock.stopPlaybackSession).toHaveBeenCalledWith("session-1", true));
    await waitFor(() => expect((screen.getByRole("button", { name: "Apply policy" }) as HTMLButtonElement).disabled).toBe(false));

    // The server applies this limit to each stream, not to the whole cache.
    expect(screen.getByLabelText("Transcode cache limit for each stream (GB)")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Maximum concurrent transcodes"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply policy" }));
    await waitFor(() => expect(apiMock.updatePlaybackPolicy).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrentTranscodes: 3 })));
    expect((screen.getByRole("button", { name: "Check playback" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finishPolicy());
    // The next action stays disabled while the policy request runs; the page also waits for its refetch.
    // An API invocation alone does not make the next button actionable.
    await waitFor(() => expect((screen.getByRole("button", { name: "Check playback" }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: "Check playback" }));
    expect(await screen.findByText("MKV requires HLS.")).toBeTruthy();
    expect(apiMock.previewPlaybackDecision).toHaveBeenCalledWith("file-1", "local");
    // The page reads one page of titles, never the full library.
    expect(apiMock.browsePage.mock.calls.map(([query]) => query)).toEqual([expect.objectContaining({ search: "", page: 1, pageSize: 50 })]);
  });

  it("finds the title of a playback check on the server", async () => {
    apiMock.browsePage.mockImplementation(async ({ search }: { search: string }) => ({
      items: search ? [{ fileId: "file-2", title: "Northern Passage", episode: { episodeKey: "S01E02", title: "Ice" } }] : [{ fileId: "file-1", title: "Example movie", year: 2020 }],
      collections: [], continueWatching: [],
    }));
    mount(<PlaybackControl />);
    const field = await screen.findByRole("textbox", { name: "Catalog item" }) as HTMLInputElement;
    await waitFor(() => expect(field.value).toBe("Example movie (2020)"));
    fireEvent.click(field);
    fireEvent.change(field, { target: { value: "north" } });
    fireEvent.click(await screen.findByRole("option", { name: "Northern Passage · S01E02 · Ice" }));
    expect(field.value).toBe("Northern Passage · S01E02 · Ice");
    fireEvent.click(screen.getByRole("button", { name: "Check playback" }));
    await waitFor(() => expect(apiMock.previewPlaybackDecision).toHaveBeenCalledWith("file-2", "local"));
    // The name of the chosen title is not sent as a search.
    expect([...new Set(apiMock.browsePage.mock.calls.map(([query]) => query.search))]).toEqual(["", "north"]);
  });

  it.each(["policy", "stop"])("releases playback actions when the %s refresh hangs", async action => {
    mount(<PlaybackControl />);
    await screen.findByText("1 active session");
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    const snapshot = await apiMock.playbackAdmin.mock.results[0]!.value;
    let finish!: (value: typeof snapshot) => void;
    const refresh = new Promise(resolve => { finish = resolve; });
    apiMock.playbackAdmin.mockReturnValue(refresh);
    if (action === "stop") {
      fireEvent.click(screen.getByRole("button", { name: "Stop transcode" }));
      await screen.findByRole("dialog", { name: "Stop this transcode?" });
    }
    vi.useFakeTimers();
    try {
      await act(async () => {
        if (action === "policy") fireEvent.click(screen.getByRole("button", { name: "Apply policy" }));
        else stopTranscode();
      });
      const check = screen.getByRole("button", { name: "Check playback" }) as HTMLButtonElement;
      expect(check.disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(check.disabled).toBe(false);
      expect(screen.getByText(/Playback data may be stale/)).toBe(status);
      await act(async () => { finish({ ...snapshot, sessions: [] }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.getByText("0 active sessions")).toBeTruthy();
      expect(screen.queryByText(/Playback data may be stale/)).toBeNull();
      expect(screen.getAllByRole("status")).toContain(status);
    } finally { vi.useRealTimers(); }
  });

  it.each(["policy", "stop"])("waits for fresh playback data when the %s refresh finishes in time", async action => {
    mount(<PlaybackControl />);
    await screen.findByText("1 active session");
    const snapshot = await apiMock.playbackAdmin.mock.results[0]!.value;
    let finish!: (value: typeof snapshot) => void;
    apiMock.playbackAdmin.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    if (action === "policy") fireEvent.click(screen.getByRole("button", { name: "Apply policy" }));
    else { fireEvent.click(screen.getByRole("button", { name: "Stop transcode" })); stopTranscode(); }
    await waitFor(() => expect(apiMock.playbackAdmin).toHaveBeenCalledTimes(2));
    const check = screen.getByRole("button", { name: "Check playback" }) as HTMLButtonElement;
    expect(check.disabled).toBe(true);
    await act(async () => { finish({ ...snapshot, sessions: [] }); });
    await waitFor(() => expect(check.disabled).toBe(false));
    expect(screen.getByText("0 active sessions")).toBeTruthy();
    expect(screen.queryByText(/Playback data may be stale/)).toBeNull();
  });

  it("lists the automation rule providers", async () => {
    mount(<AutomationControl />);
    expect(await screen.findByText("Series monitoring")).toBeTruthy();
  });
});

describe("catalog file names", () => {
  it("reads a title, year and episode from a path and falls back to the show folder", async () => {
    const { describeCatalogPath, identifyTargetFromPath } = await import("../src/shell/IdentifyFile");
    expect(describeCatalogPath("/m/Movies/13 Hours (2016) {tmdb-300671}/13.Hours.The.Secret.Soldiers.of.Benghazi.2016.2160p.UHD.BluRay.mkv")).toMatchObject({ title: "13 Hours The Secret Soldiers of Benghazi", year: "2016", episode: "" });
    expect(describeCatalogPath("/m/Movies/1917 (2019)/1917 (2019) 1080p.mkv")).toMatchObject({ title: "1917", year: "2019" });
    expect(describeCatalogPath("/m/Movies/Blade Runner 2049 (2017)/Blade.Runner.2049.2017.2160p.mkv")).toMatchObject({ title: "Blade Runner 2049", year: "2017" });
    expect(describeCatalogPath("/m/Movies/Charlotte's Web (2006)/Charlotte's Web (2006) WEB-DL.mkv").title).toBe("Charlotte's Web");
    expect(describeCatalogPath("/media/TV_Shows/Friends/Season 6/Friends.S06E25.1080p.mkv")).toMatchObject({ title: "Friends", episode: "S06E25", fileName: "Friends.S06E25.1080p.mkv", folder: "/media/TV_Shows/Friends/Season 6" });
    expect(describeCatalogPath("/tv/Benidorm (2007)/Season 2/Benidorm - 2x03.mkv")).toMatchObject({ title: "Benidorm", episode: "S02E03" });
    // A file with no name of its own takes the show folder above the season folder.
    expect(describeCatalogPath("/tv/The Office (US)/Season 1/S01E02.mkv")).toMatchObject({ title: "The Office (US)", episode: "S01E02" });
    expect(identifyTargetFromPath({ fileId: "f", itemKey: "existing:a", path: "/tv/Lost/Season 1/Lost - Pilot.mkv" })).toMatchObject({ kind: "series", query: "Lost", episode: "" });
    expect(identifyTargetFromPath({ fileId: "f", itemKey: "existing:a", path: "/movies/Arrival (2016)/Arrival (2016).mkv" })).toMatchObject({ kind: "movie", query: "Arrival" });
  });
});

describe("Matching page", () => {
  const unmatchedMovie = { fileId: "issue-file", libraryId: "movies", itemKey: "existing:issue", matched: false, path: "/media/movies/Heat (1995)/Heat (1995) 1080p.mkv", quality: "1080p", method: "existing", importedAt: "2026-12-01T00:00:00.000Z" };

  it("shows the Files grid by default and switches tabs through the address", async () => {
    catalogFixture(() => ({ all: 2, unmatched: 1 }));
    const change = vi.fn();
    mount(<MatchingPage onTargetChange={change} />);
    expect(await screen.findByTestId("local-files-grid")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Files" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "File issues" }));
    expect(change).toHaveBeenLastCalledWith({ tab: "issues" });
    cleanup();
    apiMock.libraries.mockResolvedValue({ libraries: [{ id: "movies", name: "Movies", enabled: true }, { id: "tv-1", name: "Shows", enabled: true }] });
    mount(<MatchingPage target={{ tab: "rename", libraryId: "tv-1" }} onTargetChange={change} />);
    // The Rename tab starts with the library from the address. Files keeps no library or filter.
    expect(await screen.findByText("Rename files in Shows")).toBeTruthy();
    expect(screen.queryByTestId("local-files-grid")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(change).toHaveBeenLastCalledWith(undefined);
    fireEvent.click(screen.getByRole("tab", { name: "File issues" }));
    expect(change).toHaveBeenLastCalledWith({ tab: "issues" });
  });

  it("opens the same match pane for a file from File issues, loading the file by its ID", async () => {
    apiMock.catalogItem.mockResolvedValue({ item: unmatchedMovie });
    apiMock.managedMedia.mockResolvedValue({ items: [{ id: "movie-heat", kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", monitored: true }] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", year: 1995 }] });
    apiMock.fileIssues.mockResolvedValue({ items: [{ fileId: unmatchedMovie.fileId, source: "Heat.mkv", destination: "Heat.mkv", issues: ["duplicate"] }],
      total: 1, fixable: 0, counts: { duplicate: 1, name: 0, misplaced: 0 } });
    mount(<MatchingPage target={{ tab: "issues" }} onTargetChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Review the match of Heat.mkv" }));
    const dialog = await screen.findByRole("dialog", { name: "Match Heat (1995)" });
    expect(apiMock.catalogItem).toHaveBeenCalledWith("issue-file", expect.any(AbortSignal));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Use this movie" }));
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalledWith("movie", "movie-heat", "issue-file", undefined, "default"));
    expect(await screen.findByText("Matched Heat (1995) to Heat.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("explains how to compare different folders without proposing an unverified removal", async () => {
    apiMock.catalogItem.mockResolvedValue({ item: unmatchedMovie });
    apiMock.managedMedia.mockResolvedValue({ items: [{ id: "movie-heat", kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", monitored: true }] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", year: 1995 }] });
    const copy = { installedFileId: "installed", installedPath: "/media/movies/incoming/Heat (1995).mkv", sourcePath: unmatchedMovie.path };
    apiMock.matchManagedMedia.mockRejectedValueOnce(Object.assign(new Error("Already installed"), { code: "movie_copy_conflict", copy }));
    mount(<MatchingPage target={{ fileId: unmatchedMovie.fileId }} onTargetChange={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Match Heat (1995)" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Use this movie" }));
    const conflict = await within(dialog).findByRole("alert");
    expect(within(conflict).queryByRole("button", { name: "Compare files" })).toBeNull();
    expect(conflict.textContent).toContain("different folders");
    expect(within(conflict).getByRole("button", { name: "Keep both" })).toBeTruthy();
  });

  it("shows an occupied Default version next to the chosen movie and keeps both files only on confirmation", async () => {
    apiMock.catalogItem.mockResolvedValue({ item: unmatchedMovie });
    apiMock.managedMedia.mockResolvedValue({ items: [{ id: "movie-heat", kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", monitored: true, wantedVersionProfileIds: ["default", "other"] }] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [
      { kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", year: 1995 },
      { kind: "movie", provider: "tmdb", externalId: "950", title: "Heat Wave", year: 2001 },
    ] });
    const copy = { installedFileId: "installed", installedPath: "/media/movies/Heat (1995)/Heat (1995) WEBDL-1080p.mkv", sourcePath: unmatchedMovie.path };
    const conflictError = () => Object.assign(new Error("This version already has a file. Its file was kept."), { status: 409, code: "movie_copy_conflict", copy });
    apiMock.matchManagedMedia.mockRejectedValueOnce(conflictError()).mockRejectedValueOnce(conflictError())
      .mockRejectedValueOnce(Object.assign(conflictError(), { message: "The files changed. Check both again." }))
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce({ matched: true, itemKey: "movie-heat", additionalCopy: true });
    mount(<MatchingPage target={{ fileId: "issue-file" }} onTargetChange={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Match Heat (1995)" });
    const [heat] = await within(dialog).findAllByRole("button", { name: "Use this movie" });
    fireEvent.click(heat!);
    const conflict = await within(dialog).findByRole("alert");
    // The conflict sits in the chosen candidate, not below the whole list.
    expect(conflict.closest(".local-file-identify__candidate")?.textContent).toContain("Heat (1995)");
    expect(conflict.textContent).toContain("Heat already has a Default file");
    expect(conflict.textContent).toContain("Heat (1995) WEBDL-1080p.mkv");
    expect(conflict.textContent).toContain("Heat (1995) 1080p.mkv");
    expect(conflict.textContent).toContain("/media/movies/Heat (1995)");
    expect(apiMock.matchManagedMedia).toHaveBeenCalledTimes(1);
    expect(apiMock.matchManagedMedia).toHaveBeenLastCalledWith("movie", "movie-heat", "issue-file", undefined, "default");
    // Cancel changes nothing and hides the choice.
    fireEvent.click(within(conflict).getByRole("button", { name: "Cancel" }));
    expect(within(dialog).queryByRole("alert")).toBeNull();
    fireEvent.click(heat!);
    fireEvent.click(within(await within(dialog).findByRole("alert")).getByRole("button", { name: "Keep both" }));
    await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenLastCalledWith("movie", "movie-heat", "issue-file", undefined, "default", undefined, undefined, copy));
    expect(await within(dialog).findByText("The files changed. Check both again.")).toBeTruthy();
    const version = within(dialog).getByLabelText("Version for Heat");
    fireEvent.change(version, { target: { value: "other" } });
    expect(within(dialog).queryByRole("button", { name: "Keep both" })).toBeNull();
    fireEvent.change(version, { target: { value: "default" } });
    fireEvent.click(heat!);
    fireEvent.click(await within(dialog).findByRole("button", { name: "Keep both" }));
    expect(await screen.findByText("Kept both files. Heat (1995) is now a second copy of Heat.")).toBeTruthy();
  });

  it("shows any other match failure under the chosen candidate", async () => {
    apiMock.catalogItem.mockResolvedValue({ item: unmatchedMovie });
    apiMock.managedMedia.mockResolvedValue({ items: [{ id: "movie-heat", kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", monitored: true }] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [
      { kind: "movie", provider: "tmdb", externalId: "950", title: "Heat Wave", year: 2001 },
      { kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", year: 1995 },
    ] });
    apiMock.matchManagedMedia.mockRejectedValueOnce(Object.assign(new Error("This version already has a file. Its file was kept."), { status: 409 }));
    mount(<MatchingPage target={{ fileId: "issue-file" }} onTargetChange={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Match Heat (1995)" });
    const buttons = await within(dialog).findAllByRole("button", { name: "Use this movie" });
    fireEvent.click(buttons[1]!);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe("This version already has a file. Its file was kept.");
    expect(alert.closest(".local-file-identify__candidate")?.textContent).toContain("Heat (1995)");
    expect(within(dialog).queryByRole("button", { name: "Keep both" })).toBeNull();
  });

  it("opens the match pane from a file link once and reports a file that did not load", async () => {
    window.location.hash = "#/admin/media/matching?file=gone";
    apiMock.catalogItem.mockRejectedValueOnce(new Error("Catalog file not found.")).mockResolvedValueOnce({ item: unmatchedMovie });
    catalogFixture(() => ({ all: 1, unmatched: 1 }));
    mount(<MatchingPage target={{ fileId: "gone" }} onTargetChange={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Match file" });
    // The address drops the file, so Back or a reload does not open the pane again.
    expect(window.location.hash).toBe("#/admin/media/matching");
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Catalog file not found.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("dialog", { name: "Match Heat (1995)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    window.location.hash = "";
  });
});

describe("Suspected duplicates in Matching", () => {
  const extra = { fileId: "extra", libraryId: "movies", itemKey: "movie-heat", matched: true, duplicateGroup: "g1", path: "/media/movies/Heat (1995)/Heat (1995) WEBDL-1080p.mkv", quality: "1080p", method: "existing", importedAt: "2026-12-01T00:00:00.000Z" };
  const single = { ...extra, fileId: "single", duplicateGroup: undefined, path: "/media/movies/Arrival (2016)/Arrival (2016).mkv" };
  const keepFile = { fileId: "primary", path: "/media/movies/Heat (1995)/Heat (1995) Bluray-2160p.mkv", quality: "2160p", sizeBytes: 60 * 1024 ** 3 };
  const removeFile = { fileId: "extra", path: extra.path, quality: "1080p", sizeBytes: 8 * 1024 ** 3 };
  const preview = { remove: removeFile, keep: keepFile, reason: "item", token: "tok-1", recycleBinDays: 30 };
  /** The card is the label of its radio. */
  const card = (scope: HTMLElement, name: string) => within(scope).getByRole("radio", { name }).closest("label")!;
  const checked = (scope: HTMLElement) => within(scope).getAllByRole("radio").filter(radio => (radio as HTMLInputElement).checked).map(radio => radio.getAttribute("aria-label"));
  beforeEach(() => {
    apiMock.previewDuplicateRemoval.mockReset();
    apiMock.recycleDuplicate.mockReset();
  });

  it("marks suspected duplicates in Files, asks for the groups and filters them on the server whatever the match filter", async () => {
    catalogFixture(() => ({ all: 2, unmatched: 0 }), [extra, single]);
    mount(<MatchingPage onTargetChange={vi.fn()} />);
    const grid = await screen.findByTestId("local-files-grid");
    await within(grid).findByText("Suspected duplicate");
    expect(within(grid).getAllByText("Suspected duplicate")).toHaveLength(1);
    expect(within(grid).getByRole("button", { name: "Compare copies of Heat (1995)" })).toBeTruthy();
    expect(within(grid).queryByRole("button", { name: "Compare copies of Arrival (2016)" })).toBeNull();
    const pages = () => apiMock.catalogPage.mock.calls.map(([options]) => options).filter(options => options?.pageSize !== 1);
    expect(pages().at(-1)).toMatchObject({ includeDuplicates: true, duplicate: false });
    // The rate counts do not ask for groups.
    expect(apiMock.catalogPage.mock.calls.filter(([options]) => options?.pageSize === 1).every(([options]) => !options.includeDuplicates)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Filters", exact: true }));
    fireEvent.click(screen.getByRole("textbox", { name: "Duplicates" }));
    fireEvent.click(await screen.findByRole("option", { name: "Suspected duplicates" }));
    await waitFor(() => expect(pages().at(-1)).toMatchObject({ duplicate: true, includeDuplicates: true }));
    // The filter keeps the view: unmatched duplicates here, all duplicates in All files.
    expect(pages().at(-1)?.match).toBe("unmatched");
  });

  it("compares a duplicate from Files and moves only the chosen file after confirmation", async () => {
    catalogFixture(() => ({ all: 2, unmatched: 0 }), [extra]);
    apiMock.previewDuplicateRemoval.mockResolvedValue(preview);
    apiMock.recycleDuplicate.mockResolvedValue({ recycled: true, warnings: ["The folder still holds a subtitle file."] });
    mount(<MatchingPage onTargetChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Compare copies of Heat (1995)" }));
    const pane = await screen.findByRole("dialog", { name: "Compare copies of Heat (1995)" });
    expect(apiMock.previewDuplicateRemoval).toHaveBeenCalledWith({ fileId: "extra" });
    await within(pane).findByRole("radiogroup", { name: "File to keep" });
    const keep = card(pane, "Keep Heat (1995) Bluray-2160p.mkv");
    expect(keep.textContent).toMatch(/^Keep.*2160p.*60 GB/);
    expect(card(pane, "Keep Heat (1995) WEBDL-1080p.mkv").textContent).toMatch(/^Move to recycle bin.*8\.0 GB/);
    expect(checked(pane)).toEqual(["Keep Heat (1995) Bluray-2160p.mkv"]);
    expect(pane.textContent).toContain("Both files are matched to the same title and version.");
    expect(pane.textContent).toContain("30 days");
    // Nothing moves without the confirmation.
    expect(apiMock.recycleDuplicate).not.toHaveBeenCalled();
    fireEvent.click(within(pane).getByRole("button", { name: "Move to recycle bin" }));
    const confirm = await screen.findByRole("dialog", { name: "Move Heat (1995) WEBDL-1080p.mkv to the recycle bin?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(apiMock.recycleDuplicate).not.toHaveBeenCalled();
    fireEvent.click(within(pane).getByRole("button", { name: "Move to recycle bin" }));
    const again = await screen.findByRole("dialog", { name: "Move Heat (1995) WEBDL-1080p.mkv to the recycle bin?" });
    const before = apiMock.catalogPage.mock.calls.length;
    fireEvent.click(within(again).getByRole("button", { name: "Move to recycle bin" }));
    await waitFor(() => expect(apiMock.recycleDuplicate).toHaveBeenCalledWith({ fileId: "extra", keepFileId: "primary", token: "tok-1" }));
    expect(apiMock.recycleDuplicate).toHaveBeenCalledTimes(1);
    const result = await within(pane).findByTestId("duplicate-result");
    expect(result.textContent).toContain("Moved Heat (1995) WEBDL-1080p.mkv to the recycle bin. Heat (1995) Bluray-2160p.mkv stays.");
    expect(result.textContent).toContain("The folder still holds a subtitle file.");
    // The file list and counts load again.
    await waitFor(() => expect(apiMock.catalogPage.mock.calls.length).toBeGreaterThan(before));
    expect(apiMock.previewDuplicateRemoval).toHaveBeenCalledTimes(1);
  });

  it("opens from a protected row and confirms each folder for identical names", async () => {
    const primary = { ...extra, fileId: "primary" };
    catalogFixture(() => ({ all: 2, unmatched: 0 }), [primary]);
    apiMock.previewDuplicateRemoval.mockResolvedValue({ ...preview, canSwap: false, recycleBinDays: 0,
      keep: { ...keepFile, path: "Original/Heat.mkv" }, remove: { ...removeFile, path: "Imports/Heat.mkv" } });
    mount(<MatchingPage onTargetChange={vi.fn()} />);
    const compare = await screen.findByRole("button", { name: "Compare copies of Heat (1995)" });
    fireEvent.click(compare);
    const pane = await screen.findByRole("dialog", { name: "Compare copies of Heat (1995)" });
    expect(compare.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(await within(pane).findByRole("button", { name: "Move to recycle bin" }));
    const confirm = await screen.findByRole("dialog", { name: /to the recycle bin\?$/ });
    expect(confirm.textContent).toContain("Imports");
    expect(confirm.textContent).toContain("Original");
    expect(confirm.textContent).toContain("Automatic cleanup is off");
    expect(apiMock.recycleDuplicate).not.toHaveBeenCalled();
  });

  it("returns to the previous choice after a refused choice and keeps a repeated removal failure next to the buttons", async () => {
    catalogFixture(() => ({ all: 2, unmatched: 0 }), [extra]);
    apiMock.previewDuplicateRemoval.mockImplementation(async ({ fileId }: { fileId: string }) => {
      if (fileId === "primary") throw Object.assign(new Error("The movie's primary file could not be confirmed. Both files were kept."), { status: 409 });
      return preview;
    });
    apiMock.recycleDuplicate.mockRejectedValue(Object.assign(new Error("The comparison is out of date. Compare the files again."), { status: 409 }));
    mount(<MatchingPage onTargetChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Compare copies of Heat (1995)" }));
    const pane = await screen.findByRole("dialog", { name: "Compare copies of Heat (1995)" });
    await within(pane).findByRole("radiogroup", { name: "File to keep" });
    // No separate swap button: the cards are the choice.
    expect(within(pane).queryByRole("button", { name: /instead$/ })).toBeNull();
    fireEvent.click(within(pane).getByRole("radio", { name: "Keep Heat (1995) WEBDL-1080p.mkv" }));
    await waitFor(() => expect(apiMock.previewDuplicateRemoval).toHaveBeenCalledWith({ fileId: "primary", keepFileId: "extra" }));
    const refused = await within(pane).findByRole("alert");
    expect(refused.textContent).toBe("The movie's primary file could not be confirmed. Both files were kept.");
    // The earlier choice is checked again with a new preview.
    await waitFor(() => expect(apiMock.previewDuplicateRemoval).toHaveBeenLastCalledWith({ fileId: "extra", keepFileId: "primary" }));
    await waitFor(() => expect(checked(pane)).toEqual(["Keep Heat (1995) Bluray-2160p.mkv"]));
    expect(apiMock.recycleDuplicate).not.toHaveBeenCalled();
    const remove = async () => {
      await waitFor(() => expect((within(pane).getByRole("button", { name: "Move to recycle bin" }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(within(pane).getByRole("button", { name: "Move to recycle bin" }));
      const confirm = await screen.findByRole("dialog", { name: /to the recycle bin\?$/ });
      fireEvent.click(within(confirm).getByRole("button", { name: "Move to recycle bin" }));
      await waitFor(() => expect(within(pane).getByRole("alert").textContent).toBe("The comparison is out of date. Compare the files again. Compare the files again before you retry."));
      // The spent token cannot be sent again: only Compare again, beside the error, enables the removal.
      expect((within(pane).getByRole("button", { name: "Move to recycle bin" }) as HTMLButtonElement).disabled).toBe(true);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: /to the recycle bin\?$/ })).toBeNull());
    };
    await remove();
    apiMock.previewDuplicateRemoval.mockRejectedValueOnce(new Error("Cannot compare now."));
    fireEvent.click(within(pane).getByRole("button", { name: "Compare again" }));
    await within(pane).findByText("Cannot compare now.");
    // The cards stay, but nothing can move without a fresh comparison.
    expect(checked(pane)).toEqual(["Keep Heat (1995) Bluray-2160p.mkv"]);
    expect((within(pane).getByRole("button", { name: "Move to recycle bin" }) as HTMLButtonElement).disabled).toBe(true);
    const previews = apiMock.previewDuplicateRemoval.mock.calls.length;
    fireEvent.click(within(pane).getByRole("button", { name: "Compare again" }));
    await waitFor(() => expect(apiMock.previewDuplicateRemoval.mock.calls.length).toBe(previews + 1));
    await waitFor(() => expect((within(pane).getByRole("button", { name: "Move to recycle bin" }) as HTMLButtonElement).disabled).toBe(false));
    expect(within(pane).queryByRole("alert")).toBeNull();
    // A repeated failure shows again in the same place.
    await remove();
    expect(apiMock.recycleDuplicate).toHaveBeenCalledTimes(2);
    expect(within(pane).queryByTestId("duplicate-result")).toBeNull();
  });

  it("keeps the unmatched copy in place of the primary file by choosing its card, in both directions", async () => {
    const cached = { fileId: "cached", path: "This Is the End (2013)/This Is the End (2013) WEBRip-2160p-TranscodeCacheFile-AbCd1234_.mkv", quality: "2160p", sizeBytes: 10 * 1024 ** 3 };
    const plain = { fileId: "plain", path: "This Is the End (2013)/This Is the End (2013) WEBRip-2160p.mkv", quality: "2160p", sizeBytes: 12 * 1024 ** 3 };
    const row = { ...extra, fileId: "plain", itemKey: "existing:plain", matched: false, path: `/media/movies/${plain.path}` };
    catalogFixture(() => ({ all: 2, unmatched: 1 }), [row]);
    const proposal = { ...preview, reason: "name", keep: cached, remove: plain, canSwap: true, transfer: false, token: "tok-proposal" };
    const chosen = { ...preview, reason: "name", keep: plain, remove: cached, canSwap: true, transfer: true, token: "tok-chosen" };
    let release!: () => void;
    apiMock.previewDuplicateRemoval.mockImplementation(async ({ keepFileId }: { keepFileId?: string }) => {
      if (keepFileId !== "plain") return { ...proposal, token: `tok-${apiMock.previewDuplicateRemoval.mock.calls.length}` };
      await new Promise<void>(resolve => { release = resolve; });
      return chosen;
    });
    apiMock.recycleDuplicate.mockResolvedValue({ recycled: true, warnings: [] });
    mount(<MatchingPage onTargetChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Compare copies of This Is the End (2013)" }));
    const pane = await screen.findByRole("dialog", { name: "Compare copies of This Is the End (2013)" });
    const group = await within(pane).findByRole("radiogroup", { name: "File to keep" });
    const names = () => within(group).getAllByRole("radio").map(radio => radio.getAttribute("aria-label"));
    const order = names();
    expect(order).toEqual(["Keep This Is the End (2013) WEBRip-2160p-TranscodeCacheFile-AbCd1234_.mkv", "Keep This Is the End (2013) WEBRip-2160p.mkv"]);
    // Tap anywhere on the card.
    fireEvent.click(within(card(pane, order[1]!)).getByText("12 GB"));
    await waitFor(() => expect(apiMock.previewDuplicateRemoval).toHaveBeenLastCalledWith({ fileId: "cached", keepFileId: "plain" }));
    // While the server checks the choice, the card shows it, nothing moves and the removal waits.
    expect(checked(pane)).toEqual([order[1]]);
    expect(group.getAttribute("aria-busy")).toBe("true");
    expect((within(pane).getByRole("button", { name: "Move to recycle bin" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { release(); });
    await waitFor(() => expect(group.getAttribute("aria-busy")).toBeNull());
    expect(names()).toEqual(order);
    expect(card(pane, order[0]!).textContent).toMatch(/^Move to recycle bin/);
    expect(card(pane, order[0]!).getAttribute("data-role")).toBe("remove");
    expect(card(pane, order[1]!).textContent).toMatch(/^Keep/);
    // The transfer is explained only in the confirmation, so the buttons do not move.
    expect(pane.textContent).not.toContain("becomes the movie's file");
    // The keyboard moves the choice back, and forth again.
    const user = userEvent.setup();
    await user.click(within(pane).getByRole("radio", { name: order[1] }));
    await user.keyboard("{ArrowUp}");
    await waitFor(() => expect(checked(pane)).toEqual([order[0]]));
    await waitFor(() => expect(apiMock.previewDuplicateRemoval).toHaveBeenLastCalledWith({ fileId: "plain", keepFileId: "cached" }));
    await waitFor(() => expect(card(pane, order[0]!).textContent).toMatch(/^Keep/));
    expect(pane.textContent).not.toContain("becomes the movie's file");
    fireEvent.click(within(pane).getByRole("radio", { name: order[1] }));
    await waitFor(() => expect(apiMock.previewDuplicateRemoval).toHaveBeenLastCalledWith({ fileId: "cached", keepFileId: "plain" }));
    await act(async () => { release(); });
    await waitFor(() => expect((within(pane).getByRole("button", { name: "Move to recycle bin" }) as HTMLButtonElement).disabled).toBe(false));
    expect(apiMock.recycleDuplicate).not.toHaveBeenCalled();
    fireEvent.click(within(pane).getByRole("button", { name: "Move to recycle bin" }));
    const confirm = await screen.findByRole("dialog", { name: "Move This Is the End (2013) WEBRip-2160p-TranscodeCacheFile-AbCd1234_.mkv to the recycle bin?" });
    expect(confirm.textContent).toContain("This Is the End (2013) WEBRip-2160p.mkv stays in This Is the End (2013) and becomes the movie's file.");
    // Cancel changes nothing.
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(apiMock.recycleDuplicate).not.toHaveBeenCalled();
    fireEvent.click(within(pane).getByRole("button", { name: "Move to recycle bin" }));
    const again = await screen.findByRole("dialog", { name: /to the recycle bin\?$/ });
    fireEvent.click(within(again).getByRole("button", { name: "Move to recycle bin" }));
    await waitFor(() => expect(apiMock.recycleDuplicate).toHaveBeenCalledWith({ fileId: "cached", keepFileId: "plain", token: "tok-chosen", transfer: true }));
    expect((await within(pane).findByTestId("duplicate-result")).textContent)
      .toContain("Moved This Is the End (2013) WEBRip-2160p-TranscodeCacheFile-AbCd1234_.mkv to the recycle bin. This Is the End (2013) WEBRip-2160p.mkv stays as the movie's file.");
  });

  it("opens the same comparison from File issues", async () => {
    apiMock.fileIssues.mockResolvedValue({ items: [{ fileId: "extra", source: "Heat (1995) WEBDL-1080p.mkv", destination: "Heat (1995) WEBDL-1080p.mkv", issues: ["duplicate"], duplicateGroup: "g1" }],
      total: 1, fixable: 0, counts: { duplicate: 1, name: 0, misplaced: 0 } });
    apiMock.previewDuplicateRemoval.mockResolvedValue(preview);
    apiMock.catalogItem.mockClear();
    mount(<MatchingPage target={{ tab: "issues" }} onTargetChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Compare copies of Heat (1995) WEBDL-1080p.mkv" }));
    const pane = await screen.findByRole("dialog", { name: "Compare copies" });
    expect(await within(pane).findByRole("radio", { name: "Keep Heat (1995) Bluray-2160p.mkv", checked: true })).toBeTruthy();
    expect(apiMock.previewDuplicateRemoval).toHaveBeenCalledWith({ fileId: "extra" });
    expect(apiMock.catalogItem).not.toHaveBeenCalled();
  });

  it("compares the two movie copies from the copy conflict and closes the pane when this file moves", async () => {
    const unmatched = { fileId: "issue-file", libraryId: "movies", itemKey: "existing:issue", matched: false, path: "/media/movies/Heat (1995)/Heat (1995) 1080p.mkv", quality: "1080p", method: "existing", importedAt: "2026-12-01T00:00:00.000Z" };
    apiMock.catalogItem.mockClear().mockResolvedValue({ item: unmatched });
    apiMock.managedMedia.mockResolvedValue({ items: [{ id: "movie-heat", kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", monitored: true }] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "movie", provider: "tmdb", externalId: "949", title: "Heat", year: 1995 }] });
    const copy = { installedFileId: "installed", installedPath: "/media/movies/Heat (1995)/Heat (1995) WEBDL-1080p.mkv", sourcePath: unmatched.path };
    apiMock.matchManagedMedia.mockRejectedValue(Object.assign(new Error("This version already has a file."), { status: 409, code: "movie_copy_conflict", copy }));
    apiMock.previewDuplicateRemoval.mockResolvedValue({ ...preview, remove: { fileId: "issue-file", path: unmatched.path, quality: "1080p", sizeBytes: 9e9 }, keep: { fileId: "installed", path: copy.installedPath, quality: "1080p", sizeBytes: 4e9 }, reason: "name", canSwap: false });
    apiMock.recycleDuplicate.mockResolvedValue({ recycled: true, warnings: ["Playback requires a restart."] });
    mount(<MatchingPage target={{ fileId: "issue-file" }} onTargetChange={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Match Heat (1995)" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Use this movie" }));
    const conflict = await within(dialog).findByRole("alert");
    // Compare sits beside Keep both.
    const keepBoth = within(conflict).getByRole("button", { name: "Keep both" });
    expect(keepBoth.parentElement?.contains(within(conflict).getByRole("button", { name: "Compare files" }))).toBe(true);
    fireEvent.click(within(conflict).getByRole("button", { name: "Compare files" }));
    await waitFor(() => expect(apiMock.previewDuplicateRemoval).toHaveBeenCalledWith({ fileId: "issue-file", keepFileId: "installed" }));
    expect(await within(dialog).findByText("Both files have the same title and version in their names.", { exact: false })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Keep both" })).toBeNull();
    // The cards are the choice. No separate swap button.
    expect(within(dialog).queryByRole("button", { name: /move .* instead$/ })).toBeNull();
    expect(within(dialog).getByRole("radio", { name: "Keep Heat (1995) WEBDL-1080p.mkv", checked: true })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to recycle bin" }));
    const confirm = await screen.findByRole("dialog", { name: "Move Heat (1995) 1080p.mkv to the recycle bin?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Move to recycle bin" }));
    await waitFor(() => expect(apiMock.recycleDuplicate).toHaveBeenCalledWith({ fileId: "issue-file", keepFileId: "installed", token: "tok-1" }));
    expect(await screen.findByText("Moved Heat (1995) 1080p.mkv to the recycle bin. Heat (1995) WEBDL-1080p.mkv stays. Playback requires a restart.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Match Heat (1995)" })).toBeNull());
    expect(apiMock.matchManagedMedia).toHaveBeenCalledTimes(1);
    expect(apiMock.catalogItem).toHaveBeenCalledTimes(1);
  });
});

describe("Managed titles bulk actions", () => {
  const titles = [
    { id: "movie-heat", kind: "movie", title: "Heat", monitored: false, localFileCount: 1, qualityProfile: "uhd", destinationLibraryId: "movies" },
    { id: "series-lost", kind: "series", title: "Lost", monitored: false, monitorMode: "none", localFileCount: 12, episodeCount: 25, acquiredEpisodeCount: 12, destinationLibraryId: "tv" },
    { id: "movie-dune", kind: "movie", title: "Dune", monitored: true, localFileCount: 0 },
  ];
  const select = async (...names: string[]) => {
    const grid = await screen.findByTestId("managed-titles-grid");
    for (const name of names) fireEvent.click(await within(grid).findByRole("checkbox", { name: `Select ${name}` }));
    return within(grid).getByRole("group", { name: "Selection" });
  };
  beforeEach(() => {
    apiMock.managedMedia.mockResolvedValue({ items: titles });
    apiMock.autoSearchManaged.mockReset();
  });

  it("monitors the selected titles after a confirmation, changes only monitoring and starts no search", async () => {
    apiMock.updateManagedMedia.mockImplementation(async (_kind: string, id: string) => {
      if (id === "series-lost") throw new Error("Managed media could not be updated.");
      return { updated: true };
    });
    mount(<ManagedTitlesControl />);
    const bar = await select("Heat", "Lost", "Dune");
    // Dune is already monitored, so Monitor counts the other two.
    fireEvent.click(within(bar).getByRole("button", { name: "Monitor 2 of 3" }));
    const dialog = await screen.findByRole("dialog", { name: "Monitor 2 titles" });
    expect(within(dialog).getByText(/No search starts now/)).toBeTruthy();
    expect(apiMock.updateManagedMedia).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("Series episodes to monitor"), { target: { value: "missing" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Monitor" }));
    await waitFor(() => expect(apiMock.updateManagedMedia).toHaveBeenCalledTimes(2));
    expect(apiMock.updateManagedMedia).toHaveBeenCalledWith("movie", "movie-heat", { monitored: true });
    expect(apiMock.updateManagedMedia).toHaveBeenCalledWith("series", "series-lost", { monitorMode: "missing" });
    // One outcome per failed title. The failed title stays selected for another try.
    expect(await screen.findByText("Monitored 1 of 2 titles. Failed: Lost: Managed media could not be updated. The failed rows stay selected.")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "Select Lost" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Select Heat" }) as HTMLInputElement).checked).toBe(false);
    expect(apiMock.autoSearchManaged).not.toHaveBeenCalled();
  });

  it("unmonitors only monitored titles, and Cancel changes nothing", async () => {
    mount(<ManagedTitlesControl />);
    const bar = await select("Heat", "Dune");
    fireEvent.click(within(bar).getByRole("button", { name: "Unmonitor 1 of 2" }));
    let dialog = await screen.findByRole("dialog", { name: "Unmonitor 1 title" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMock.updateManagedMedia).not.toHaveBeenCalled();
    fireEvent.click(within(bar).getByRole("button", { name: "Unmonitor 1 of 2" }));
    dialog = await screen.findByRole("dialog", { name: "Unmonitor 1 title" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Unmonitor" }));
    await waitFor(() => expect(apiMock.updateManagedMedia).toHaveBeenCalledWith("movie", "movie-dune", { monitored: false }));
    expect(apiMock.updateManagedMedia).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Unmonitored 1 title.")).toBeTruthy();
  });

  it("opens Rename with the selected titles that have files and names the titles without files", async () => {
    mount(<ManagedTitlesControl />);
    const bar = await select("Heat", "Lost", "Dune");
    expect(within(bar).getByText("1 title without local files")).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Rename files 2 of 3" }));
    const pane = await screen.findByRole("dialog", { name: "Rename files of 2 titles" });
    expect(within(pane).getByTestId("managed-rename-excluded").textContent).toBe("Not included because they have no local files: Dune.");
    await waitFor(() => expect(apiMock.filePreview).toHaveBeenCalledWith(expect.objectContaining({
      libraryId: "movies", titles: [{ kind: "movie", id: "movie-heat" }],
    })));
    cleanup();
    mount(<ManagedTitlesControl />);
    const only = await select("Dune");
    expect((within(only).getByRole("button", { name: "Rename files" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("removes exactly the confirmed titles and says that files stay", async () => {
    mount(<ManagedTitlesControl />);
    const bar = await select("Heat", "Lost");
    fireEvent.click(within(bar).getByRole("button", { name: "Remove" }));
    let dialog = await screen.findByRole("dialog", { name: "Remove 2 titles from managed titles?" });
    const listed = () => within(within(dialog).getByRole("list", { name: "Titles to remove" })).getAllByRole("listitem").map(row => row.textContent);
    expect(listed()).toEqual(["HeatMovie", "LostSeries"]);
    expect(within(dialog).getByText(/Files in your libraries stay on disk/).textContent).toMatch(/not in a library yet are cancelled and deleted/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMock.deleteManagedMedia).not.toHaveBeenCalled();
    fireEvent.click(within(bar).getByRole("button", { name: "Remove" }));
    dialog = await screen.findByRole("dialog", { name: "Remove 2 titles from managed titles?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove 2 titles" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMock.deleteManagedMedia.mock.calls).toEqual([["movie", "movie-heat"], ["series", "series-lost"]]);
    expect(await screen.findByText("Removed 2 titles. Files in your libraries stay on disk.")).toBeTruthy();
  });

  it("keeps the titles that were not removed in the dialog and tries only those again", async () => {
    apiMock.deleteManagedMedia.mockImplementation(async (_kind: string, id: string) => {
      if (id === "series-lost") throw new Error("The series service is offline.");
    });
    mount(<ManagedTitlesControl />);
    const bar = await select("Heat", "Lost");
    fireEvent.click(within(bar).getByRole("button", { name: "Remove" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove 2 titles" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove 1 title from managed titles?" });
    expect(within(dialog).getByRole("alert").textContent).toBe("Removed 1 of 2 titles. Try again, or cancel to keep the rest.");
    expect(within(dialog).getAllByRole("listitem").map(row => row.textContent)).toEqual(["LostSeriesThe series service is offline"]);
    expect((screen.getByRole("checkbox", { name: "Select Lost", hidden: true }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Select Heat", hidden: true }) as HTMLInputElement).checked).toBe(false);
    // The title is gone on the server by now. That counts as removed.
    apiMock.deleteManagedMedia.mockReset().mockRejectedValue(Object.assign(new Error("Managed item not found."), { status: 404 }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove 1 title" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMock.deleteManagedMedia.mock.calls).toEqual([["series", "series-lost"]]);
    expect((screen.getByRole("checkbox", { name: "Select Lost" }) as HTMLInputElement).checked).toBe(false);
  });
});

// Files with an episode number or a special that the provider does not list.
describe("Manual matches that save local episodes", () => {
  const benidorm = { id: "series-benidorm", kind: "series", provider: "tmdb", externalId: "3524", title: "Benidorm", monitored: false };
  const dexter = { id: "series-dexter", kind: "series", provider: "tmdb", externalId: "1405", title: "Dexter", monitored: false, destinationLibraryId: "tv" };
  const unmatched = (fileId: string, path: string) => ({ items: [{ fileId, libraryId: "tv", itemKey: `existing:${fileId}`, matched: false, path, quality: "1080p", method: "existing", importedAt: "2026-12-17T00:00:00.000Z" }], page: 1, pageSize: 25, total: 1, totalPages: 1 });
  const openFile = async (name: RegExp) => {
    mount(<MatchingPage />);
    fireEvent.click(await screen.findByRole("button", { name }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("textbox", { name: "Find title" });
    return dialog;
  };

  it("matches Dexter S09E01 to the chosen series in one step", async () => {
    apiMock.catalogPage.mockResolvedValue(unmatched("dexter-9", "/media/TV_Shows/Dexter/Season 9/Dexter - S09E01 - Cold Snap - WEBDL-1080p.mkv"));
    apiMock.managedMedia.mockResolvedValue({ items: [dexter] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ ...dexter, year: 2006, overview: "" }] });
    const dialog = await openFile(/^Match Dexter S09E01/);
    expect(within(dialog).getByText(/saved as a local episode/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Episode"), { target: { value: " s09e01 " } });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Use this series" }));
    await waitFor(() => expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-dexter", "dexter-9", "S09E01"));
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
  });

  it("prefills the show of an unnumbered special and offers the next free special number", async () => {
    apiMock.catalogPage.mockResolvedValue(unmatched("benidorm-xmas", "/media/TV_Shows/Benidorm/Benidorm Christmas Special.mkv"));
    apiMock.managedMedia.mockResolvedValue({ items: [benidorm] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ ...benidorm, year: 2007, overview: "" }] });
    // Benidorm lists two specials without a file. One file covers the third and fourth specials.
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...benidorm, manualFields: [], episodes: [{ episodeKey: "S00E01", title: "The Special" }, { episodeKey: "S00E02", title: "Christmas in Benidorm" }, { episodeKey: "S00E03", title: "Easter" }, { episodeKey: "S00E04", title: "Extra" }, { episodeKey: "S01E01", title: "Episode 1" }] },
      files: [{ fileId: "benidorm-easter", libraryId: "tv", itemKey: "series-benidorm:S00E03-E04", path: "/media/TV_Shows/Benidorm/Benidorm Easter Special.mkv", quality: "1080p" }] });
    const dialog = await openFile(/^Match Benidorm Christmas Special/);
    expect((within(dialog).getByLabelText("Media type") as HTMLSelectElement).value).toBe("series");
    expect((within(dialog).getByRole("textbox", { name: "Find title" }) as HTMLInputElement).value).toBe("Benidorm");
    const special = await within(dialog).findByRole("combobox", { name: "Special of Benidorm" }) as HTMLSelectElement;
    expect([...special.options].map(option => option.textContent)).toEqual(["Choose a special", "S00E01 · The Special", "S00E02 · Christmas in Benidorm", "S00E05 · New local special"]);
    // Nothing is chosen for the person.
    expect(special.value).toBe("");
    expect((within(dialog).getByRole("textbox", { name: "Episode" }) as HTMLInputElement).value).toBe("");
    fireEvent.change(special, { target: { value: "S00E02" } });
    expect((within(dialog).getByRole("textbox", { name: "Episode" }) as HTMLInputElement).value).toBe("S00E02");
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Special of Benidorm" }), { target: { value: "S00E05" } });
    expect((within(dialog).getByRole("textbox", { name: "Episode" }) as HTMLInputElement).value).toBe("S00E05");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use this series" }));
    await waitFor(() => expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-benidorm", "benidorm-xmas", "S00E05"));
  });

  it("still accepts a typed special number when the episode list does not load", async () => {
    apiMock.catalogPage.mockResolvedValue(unmatched("outnumbered-2009", "/media/TV_Shows/Outnumbered/Christmas Special (2009)/Christmas Special (2009).mkv"));
    const outnumbered = { ...benidorm, id: "series-outnumbered", externalId: "8592", title: "Outnumbered" };
    apiMock.managedMedia.mockResolvedValue({ items: [outnumbered] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ ...outnumbered, year: 2007, overview: "" }] });
    apiMock.managedMediaDetail.mockRejectedValue(new Error("Managed title not found."));
    const dialog = await openFile(/^Match Christmas Special/);
    expect((within(dialog).getByRole("textbox", { name: "Find title" }) as HTMLInputElement).value).toBe("Outnumbered");
    await within(dialog).findByRole("button", { name: "Use this series" });
    expect(within(dialog).queryByRole("combobox", { name: "Special of Outnumbered" })).toBeNull();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Episode" }), { target: { value: "s00e07" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Use this series" }));
    await waitFor(() => expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-outnumbered", "outnumbered-2009", "S00E07"));
  });

  it("offers the managed series when the search fails or finds nothing, without a duplicate", async () => {
    apiMock.catalogPage.mockResolvedValue(unmatched("dexter-9", "/media/TV_Shows/Dexter/Season 9/Dexter - S09E01 - Cold Snap - WEBDL-1080p.mkv"));
    apiMock.managedMedia.mockResolvedValue({ items: [dexter, benidorm] });
    apiMock.searchMedia.mockRejectedValueOnce(new Error("Metadata search is unavailable.")).mockResolvedValue({ candidates: [] });
    const dialog = await openFile(/^Match Dexter S09E01/);
    expect(await within(dialog).findByText(/Metadata search is unavailable/)).toBeTruthy();
    expect(within(dialog).getByText("In Tantalar")).toBeTruthy();
    expect(within(dialog).getAllByRole("button", { name: "Use this series" })).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Search again" }));
    await waitFor(() => expect(apiMock.searchMedia).toHaveBeenCalledTimes(2));
    expect(await within(dialog).findByText("In Tantalar")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Use this series" }));
    await waitFor(() => expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-dexter", "dexter-9", "S09E01"));
    expect(apiMock.addManagedMedia).not.toHaveBeenCalled();
  });

  it("offers a saved local show next to a provider result with the same name, and keeps them apart", async () => {
    apiMock.catalogPage.mockResolvedValue(unmatched("outnumbered-2009", "/media/TV_Shows/Outnumbered/Christmas Special (2009)/Christmas Special (2009).mkv"));
    // A local title from an earlier match has no provider ids.
    const local = { id: "series-local-outnumbered", kind: "series", title: "Outnumbered", monitored: false };
    apiMock.managedMedia.mockResolvedValue({ items: [local] });
    apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "series", provider: "tmdb", externalId: "8592", title: "Outnumbered", year: 2007, overview: "A family comedy." }] });
    const dialog = await openFile(/^Match Christmas Special/);
    const buttons = await within(dialog).findAllByRole("button", { name: "Use this series" });
    expect(buttons).toHaveLength(2);
    expect(within(dialog).getAllByText("Local title in Tantalar")).toHaveLength(1);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Episode" }), { target: { value: "S00E01" } });
    fireEvent.click(buttons[0]!);
    await waitFor(() => expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-local-outnumbered", "outnumbered-2009", "S00E01"));
    expect(apiMock.addManagedMedia).not.toHaveBeenCalled();
  });

  it("matches a library file to a number that the series does not list from the title page", async () => {
    apiMock.libraries.mockResolvedValue({ libraries: [{ id: "tv", name: "TV", rootPath: "/media/TV_Shows", kind: "series", enabled: true, createdAt: "2026-08-26T00:00:00.000Z" }] });
    apiMock.managedMedia.mockResolvedValue({ items: [dexter] });
    apiMock.managedMediaDetail.mockResolvedValue({ item: { ...dexter, manualFields: [], episodes: [{ episodeKey: "S00E01", title: "Early Cuts" }, { episodeKey: "S08E12", title: "Remember the Monsters?" }] }, files: [{ fileId: "cuts", libraryId: "tv", itemKey: "series-dexter:S00E01", path: "/media/TV_Shows/Dexter/Early Cuts.mkv", quality: "1080p" }] });
    apiMock.managedEpisodes.mockImplementation(async (_id, query) => episodesOf(await apiMock.managedMediaDetail(), query));
    apiMock.catalogPage.mockResolvedValue({ items: [{ fileId: "dexter-9", libraryId: "tv", itemKey: "existing:dexter-9", path: "/media/TV_Shows/Dexter/Season 9/Dexter - S09E01 - Cold Snap - WEBDL-1080p.mkv", quality: "1080p" }], page: 1, pageSize: 200, total: 1, totalPages: 1 });
    mount(<ManagedTitlePage kind="series" id="series-dexter" section="files" />);
    fireEvent.click(await screen.findByRole("button", { name: "Match a library file" }));
    expect(await screen.findByText(/saved as a local episode/)).toBeTruthy();
    await screen.findByRole("option", { name: /Dexter - S09E01/ });
    fireEvent.change(screen.getByLabelText("Catalog file"), { target: { value: "dexter-9" } });
    // The file name gives the number, so the person does not need to type it.
    expect((await screen.findByRole("textbox", { name: "Episode number" }) as HTMLInputElement).value).toBe("S09E01");
    fireEvent.click(screen.getByRole("button", { name: "Match file" }));
    await waitFor(() => expect(apiMock.matchManagedEpisode).toHaveBeenCalledWith("series-dexter", "dexter-9", "S09E01"));
    expect(apiMock.matchManagedMedia).not.toHaveBeenCalled();
    await waitFor(() => expect(apiMock.managedEpisodes.mock.calls.length).toBeGreaterThan(1));
    // The title page also allows a second file for an existing special.
    const episode = screen.getByRole("textbox", { name: "Episode" }) as HTMLInputElement;
    expect(episode.value).toBe("");
    fireEvent.click(episode);
    await screen.findByRole("option", { name: "S00E01 · Early Cuts" });
    expect(screen.getAllByRole("option").map(option => option.textContent).filter(text => /^S\d|number/.test(text ?? ""))).toEqual(["S00E01 · Early Cuts", "S08E12 · Remember the Monsters?", "S00E02 · New local special", "Another number…"]);
  });
});
