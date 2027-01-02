import { formatCalendarDate } from "../src/date";
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { knownMovieSummary, MediaArtwork, MovieDetails, movieSummary } from "../src/components/MovieMetadata";
import { CatalogPage } from "../src/pages/ProductPages";
import { MediaTitlePage } from "../src/media/MediaTitlePage";
import { api, type LibraryItem } from "../src/api";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
}) });

it("keeps accessible artwork fallback and retries when the source changes", () => {
  const { rerender } = render(<MediaArtwork title="Movie" src="/poster" />);
  const poster = screen.getByRole("img", { name: "Movie poster" });
  expect(poster.getAttribute("loading")).toBe("lazy");
  fireEvent.error(poster);
  expect(screen.getByRole("img", { name: "Movie poster unavailable" })).toBeTruthy();
  rerender(<MediaArtwork title="Movie" src="/replacement" />);
  expect(screen.getByRole("img", { name: "Movie poster" }).getAttribute("src")).toBe("/replacement");
});

it("shows canonical movie facts and manual text from browse through details to playback", async () => {
  const item: LibraryItem = {
    fileId: "f1", itemKey: "movie-1", kind: "movie", libraryId: "l1", title: "Manual title", year: 2001, overview: "Manual overview",
    artworkUrl: "/poster", backdropUrl: "/backdrop", metadataSnapshot: {
      kind: "movie", name: "Provider title", externalId: "tmdb-1", provider: "tmdb", overview: "Provider overview", year: 2026,
      originalTitle: null, tagline: null, releaseDate: "2026-08-01", runtimeMinutes: 101, genres: ["Drama"], certification: "PG",
      status: "Released", originalLanguage: "en", rating: 7.5, voteCount: 42, posterPath: "/poster.jpg", backdropPath: "/backdrop.jpg",
      externalIds: {}, locale: "en-GB", fetchedAt: "2026-09-05T00:00:00Z", source: "hosted",
    },
  };
  vi.spyOn(api, "browsePage").mockResolvedValue({ items: [item], collections: [], continueWatching: [] });
  const lookup = vi.spyOn(api, "lookupLibrary");
  vi.spyOn(api, "resumePoint").mockResolvedValue({ resumePoint: null });
  vi.spyOn(api, "related").mockResolvedValue({ items: [] });
  const onWatch = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (node: React.ReactNode) => <MantineProvider><QueryClientProvider client={client}>{node}</QueryClientProvider></MantineProvider>;
  const { rerender } = render(ui(<CatalogPage heading="Movies" kindFilter="movie" onWatch={onWatch} />));
  const details = await screen.findByRole("link", { name: "Details for Manual title" });
  expect(details.getAttribute("href")).toBe("#/title/f1");
  fireEvent.click(details);
  // The route change renders the title page from the card's seeded data.
  rerender(ui(<MediaTitlePage fileId="f1" onWatch={onWatch} onBack={() => {}} />));
  const page = await screen.findByTestId("title-page");
  expect(lookup).not.toHaveBeenCalled();
  expect(within(page).getByText("2001 · 101 min · PG")).toBeTruthy();
  expect(within(page).getByText("Manual overview")).toBeTruthy();
  expect(within(page).getByText("Drama")).toBeTruthy();
  expect(page.querySelector('time[datetime="2026-08-01"]')).toBeTruthy();
  expect(within(page).getByText("7.5/10 (42 votes)")).toBeTruthy();
  fireEvent.click(within(page).getByRole("button", { name: "Play Manual title" }));
  expect(onWatch).toHaveBeenCalledWith("f1");
});

it("keeps legacy movie details readable without a snapshot", () => {
  render(<MovieDetails item={{ title: "Legacy", overview: "Legacy overview" }} />);
  expect(screen.getByText("Year unavailable · Runtime unavailable")).toBeTruthy();
  expect(screen.getByText("Legacy overview")).toBeTruthy();
  expect(screen.getByRole("img", { name: "Legacy backdrop unavailable" })).toBeTruthy();
});

it("offers series details with air dates and typical episode runtime", async () => {
  const item: LibraryItem = { fileId: "episode", itemKey: "series-1:S01E01", kind: "series", libraryId: "l1", title: "Series", metadataSnapshot: {
    kind: "series", name: "Series", externalId: "tmdb-1", provider: "tmdb", overview: "Series overview", year: 2024,
    originalTitle: null, tagline: null, releaseDate: "2024-01-01", lastAirDate: "2026-09-01", runtimeMinutes: 48,
    genres: ["Drama"], certification: null, status: "Returning Series", originalLanguage: "en", rating: 8, voteCount: 10,
    posterPath: null, backdropPath: null, externalIds: {}, locale: "en-GB", fetchedAt: "2026-09-06T00:00:00Z", source: "hosted",
  } };
  vi.spyOn(api, "lookupLibrary").mockResolvedValue({ items: [item], collections: [], continueWatching: [] });
  vi.spyOn(api, "resumePoint").mockResolvedValue({ resumePoint: null });
  vi.spyOn(api, "related").mockResolvedValue({ items: [] });
  vi.spyOn(api, "seriesEpisodes").mockResolvedValue({ items: [item] });
  // A direct link loads the title from the library.
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MediaTitlePage fileId="episode" onWatch={() => {}} onBack={() => {}} /></QueryClientProvider></MantineProvider>);
  const page = await screen.findByRole("article", { name: "Series" });
  for (const value of ["First aired", "Last aired", "Returning series", "2024 · 48 min typical episode"]) expect(within(page).getByText(value)).toBeTruthy();
  for (const date of ["2024-01-01", "2026-09-01"]) expect(page.querySelector(`time[datetime="${date}"]`)).toBeTruthy();
  expect(movieSummary({ ...item, episode: { episodeKey: "S01E01", title: "First steps", airDate: "2024-01-02", runtimeMinutes: 42 } })).toBe(`42 min · ${formatCalendarDate("2024-01-02")}`);
  expect(movieSummary({ ...item, episode: { episodeKey: "S01E01", title: "First steps" } })).toBe("");
  expect(knownMovieSummary({ ...item, episode: { episodeKey: "S01E01", title: "First steps" } })).toBe("");
  expect(knownMovieSummary({ metadataSnapshot: { ...item.metadataSnapshot!, year: undefined } })).toBe("48 min typical episode");
  expect(knownMovieSummary({})).toBe("");
  expect(knownMovieSummary({ ...item, episode: { episodeKey: "S01E01", title: "First steps", airDate: "2024-01-02", runtimeMinutes: 42 } })).toBe(`42 min · ${formatCalendarDate("2024-01-02")}`);
});
