import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHash } from "../src/App";
import { CONTROL_CHILDREN } from "../src/shell/control-routes";
import { FilmListsView } from "../src/shell/FilmListsView";
import { api, type FilmListConfig, type FilmListPreviewResult, type FilmListReviewItem, type FilmListRunRecord } from "../src/api";

vi.mock("../src/api", () => ({
  api: {
    filmLists: vi.fn(),
    createFilmList: vi.fn(),
    updateFilmList: vi.fn(),
    deleteFilmList: vi.fn(),
    previewFilmList: vi.fn(),
    runFilmList: vi.fn(),
    approveFilmListReview: vi.fn(),
    dismissFilmListReview: vi.fn(),
    quality: vi.fn(),
  },
}));

const mock = vi.mocked(api);

const SAMPLE_LIST: FilmListConfig = {
  id: "list-1",
  name: "Weekend Sci-Fi",
  enabled: true,
  mode: "review",
  source: { kind: "trakt", chart: "trending" },
  filters: { minRating: 7.2, minVotes: 1500, minYear: 2010, maxYear: null, minRuntimeMinutes: 90, maxRuntimeMinutes: null },
  caps: { maxAdditionsPerRun: 5, maxTotalAdditions: 25 },
  intervalMinutes: 720,
  qualityProfileId: "uhd",
  searchOnAdd: true,
  createdAt: "2026-12-30T10:00:00.000Z",
  updatedAt: "2026-12-30T10:00:00.000Z",
  lastRunAt: "2026-12-30T12:00:00.000Z",
  nextRunAt: "2026-12-31T00:00:00.000Z",
  totalAdded: 3,
  lastError: null,
};

const SAMPLE_REVIEW: FilmListReviewItem = {
  id: "rev-1",
  listId: "list-1",
  listName: "Weekend Sci-Fi",
  candidate: {
    key: "tmdb:910301",
    title: "Winter Signal",
    year: 2025,
    imdbId: "tt9003001",
    tmdbId: 910301,
    rating: 7.8,
    votes: 3200,
    runtimeMinutes: 112,
    sourceUrl: "https://trakt.tv/movies/winter-signal-2025",
  },
  status: "pending_review",
  queuedAt: "2026-12-30T12:00:00.000Z",
  decidedAt: null,
  managedMovieId: null,
  error: null,
};

const SAMPLE_RUN: FilmListRunRecord = {
  id: "run-1",
  listId: "list-1",
  startedAt: "2026-12-30T11:59:50.000Z",
  finishedAt: "2026-12-30T12:00:00.000Z",
  status: "ok",
  mode: "review",
  fetchedCount: 20,
  matchedCount: 1,
  addedCount: 0,
  queuedCount: 1,
  skippedCount: 19,
  cappedCount: 0,
  error: null,
};

const SAMPLE_PREVIEW: FilmListPreviewResult = {
  fetchedAt: "2026-12-31T00:00:00.000Z",
  sourceUrl: "https://www.imdb.com/list/ls012345678/",
  totalFetched: 4,
  matched: [
    {
      candidate: {
        key: "imdb:tt9001001",
        title: "Harbor of Glass",
        year: 2024,
        imdbId: "tt9001001",
        tmdbId: null,
        rating: 8.1,
        votes: 42000,
        runtimeMinutes: 115,
        sourceUrl: "https://www.imdb.com/title/tt9001001/",
      },
      decision: "matched",
      reasons: [],
    },
  ],
  filtered: [
    {
      candidate: {
        key: "imdb:tt9001002",
        title: "Lantern on the Ridge",
        year: 1994,
        imdbId: "tt9001002",
        tmdbId: null,
        rating: 6.2,
        votes: 400,
        runtimeMinutes: 70,
        sourceUrl: "https://www.imdb.com/title/tt9001002/",
      },
      decision: "filtered",
      reasons: ["Rating 6.2 is below minimum 7.5", "Year 1994 is below minimum 2000"],
    },
  ],
  alreadyInLibrary: [
    {
      candidate: {
        key: "imdb:tt9001003",
        title: "Copper Horizon",
        year: 2023,
        imdbId: "tt9001003",
        tmdbId: null,
        rating: 7.9,
        votes: 12000,
        runtimeMinutes: 120,
        sourceUrl: null,
      },
      decision: "already_in_library",
      reasons: ["Already in your library"],
    },
  ],
  alreadyManaged: [],
  duplicates: [],
  dismissed: [],
  alreadyAdded: [],
  capped: [
    {
      candidate: {
        key: "imdb:tt9001004",
        title: "Paper Compass",
        year: 2025,
        imdbId: "tt9001004",
        tmdbId: null,
        rating: 8.0,
        votes: 8000,
        runtimeMinutes: 108,
        sourceUrl: null,
      },
      decision: "capped",
      reasons: ["Exceeds per-run cap of 1"],
    },
  ],
};

function mountView() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <FilmListsView />
      </QueryClientProvider>
    </MantineProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation((query) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  mock.quality.mockResolvedValue({
    profiles: [
      { name: "hd", preferredQualities: ["1080p", "720p"], upgradeAllowed: true, cutoff: "1080p", preferProperRepack: true },
      { name: "uhd", preferredQualities: ["2160p", "1080p"], upgradeAllowed: true, cutoff: "2160p", preferProperRepack: true },
    ],
    sizes: {} as never,
    recycling: {} as never,
  });
  mock.filmLists.mockResolvedValue({ lists: [], reviewQueue: [], runs: [] });
  mock.previewFilmList.mockResolvedValue({ preview: SAMPLE_PREVIEW });
  mock.createFilmList.mockResolvedValue({ list: SAMPLE_LIST });
  mock.updateFilmList.mockResolvedValue({ list: { ...SAMPLE_LIST, enabled: false } });
  mock.deleteFilmList.mockResolvedValue({ deleted: true });
  mock.runFilmList.mockResolvedValue({ run: SAMPLE_RUN });
  mock.approveFilmListReview.mockResolvedValue({ item: { ...SAMPLE_REVIEW, status: "approved", managedMovieId: "m-1" } });
  mock.dismissFilmListReview.mockResolvedValue({ item: { ...SAMPLE_REVIEW, status: "dismissed" } });
});

afterEach(() => {
  cleanup();
});

describe("Control Acquisition Film lists routing and UI", () => {
  it("registers Film lists under Acquisition navigation and parses #/admin/acquisition/lists", () => {
    expect(CONTROL_CHILDREN.acquisition.some((item) => item.value === "lists" && item.label === "Film lists")).toBe(true);
    expect(parseHash("#/admin/acquisition/lists")).toEqual({ name: "admin", area: "acquisition", child: "lists" });
  });

  it("shows empty guidance and lets an admin preview an IMDb list before creating an auto-add list", async () => {
    mountView();
    await screen.findByText("Follow IMDb or Trakt lists and RSS feeds. Preview films before adding them automatically.");
    expect(screen.queryByRole("heading", { name: "Followed lists" })).toBeNull();

    // getByRole fails if the page has a second button with this name.
    fireEvent.click(screen.getByRole("button", { name: "Add film list" }));
    const pane = await screen.findByTestId("film-list-pane");

    fireEvent.change(within(pane).getByLabelText(/List name/i), { target: { value: "IMDb Top Picks" } });
    fireEvent.change(within(pane).getByLabelText(/IMDb list ID or URL/i), { target: { value: "ls012345678" } });
    fireEvent.click(within(pane).getByRole("button", { name: "Add automatically" }));
    expect(within(pane).getByText(/Preview this list before saving automatic additions/)).toBeTruthy();

    fireEvent.click(within(pane).getByRole("button", { name: "Preview list" }));
    const previewBox = await within(pane).findByTestId("film-list-preview");
    expect(within(previewBox).getByText("1 will match")).toBeTruthy();
    expect(within(previewBox).getByText("1 filtered out")).toBeTruthy();
    expect(within(previewBox).getByText("1 already in library or managed")).toBeTruthy();
    expect(within(previewBox).getByText("1 capped")).toBeTruthy();
    expect(within(previewBox).getByText(/Harbor of Glass/)).toBeTruthy();
    expect(within(previewBox).getByText(/Rating 6\.2 is below minimum 7\.5/)).toBeTruthy();

    fireEvent.click(within(pane).getByRole("button", { name: "Add film list" }));
    await waitFor(() => expect(mock.createFilmList).toHaveBeenCalledTimes(1));
    expect(mock.createFilmList).toHaveBeenCalledWith(expect.objectContaining({
      name: "IMDb Top Picks",
      mode: "auto",
      source: { kind: "imdb", listId: "ls012345678" },
      searchOnAdd: true,
    }));
  });

  it("renders review queue, approves and dismisses films, and supports run, toggle, edit, and delete", async () => {
    mock.filmLists.mockResolvedValue({
      lists: [SAMPLE_LIST],
      reviewQueue: [SAMPLE_REVIEW],
      runs: [SAMPLE_RUN],
    });
    mountView();

    await screen.findByText("Waiting for review");
    expect(screen.getByText("Winter Signal")).toBeTruthy();
    expect(screen.getByText("7.8/10")).toBeTruthy();
    expect(screen.getByText("112 min")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add film list" })).toBeTruthy();
    expect(screen.queryByText(/Follow IMDb or Trakt lists/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Add to managed films" }));
    await waitFor(() => expect(mock.approveFilmListReview).toHaveBeenCalledWith("rev-1"));

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(mock.dismissFilmListReview).toHaveBeenCalledWith("rev-1"));

    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(mock.runFilmList).toHaveBeenCalledWith("list-1"));

    fireEvent.click(screen.getByRole("switch", { name: "Enable Weekend Sci-Fi" }));
    await waitFor(() => expect(mock.updateFilmList).toHaveBeenCalledWith("list-1", { enabled: false }));

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const confirmButton = await screen.findByRole("button", { name: "Delete list" });
    fireEvent.click(confirmButton);
    await waitFor(() => expect(mock.deleteFilmList).toHaveBeenCalledWith("list-1"));
  });
});
