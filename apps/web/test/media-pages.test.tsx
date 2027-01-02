import { clearTitleReturn } from "../src/media/title-link";
import { formatCalendarDate } from "../src/date";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({
  api: {
    lookupLibrary: vi.fn(),
    home: vi.fn(),
    homeDiscovery: vi.fn(),
    browsePage: vi.fn(),
    upcoming: vi.fn(),
    wakeTitle: vi.fn(),
  },
}));

import { api, type LibraryItem } from "../src/api";
import { CalendarPage, FEATURED_INTERVAL_MS, HomePage } from "../src/pages/ProductPages";

let reducedMotion = false;
Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: reducedMotion && query.includes("prefers-reduced-motion: reduce"), media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });

const MOVIE: LibraryItem = {
  fileId: "movie", itemKey: "movie-1", kind: "movie", libraryId: "l1", title: "The Last Orbiter", year: 2026,
  overview: "A lone astronaut follows a signal.", artworkUrl: "/poster/movie.jpg", backdropUrl: "/backdrop/movie.jpg",
};
const EPISODE = (n: number): LibraryItem => ({
  fileId: `ep${n}`, itemKey: `show/s01e0${n}`, kind: "series", libraryId: "l1", title: "Northern Passage",
  episode: { episodeKey: `S01E0${n}`, title: `Chapter ${n}`, runtimeMinutes: 47 },
});
const NO_ART: LibraryItem = { fileId: "plain", itemKey: "plain-1", kind: "movie", libraryId: "l1", title: "City of Glass" };
/** The server's show row: one card for the show, its first file plays. */
const SHOW: LibraryItem = { fileId: "ep1", itemKey: "show/s01e01", kind: "series", libraryId: "l1", title: "Northern Passage", episodeCount: 2 };

function renderUi(node: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MantineProvider><QueryClientProvider client={client}>{node}</QueryClientProvider></MantineProvider>);
}

beforeEach(() => {
  vi.mocked(api.home).mockResolvedValue({
    items: [MOVIE, EPISODE(1), EPISODE(2), NO_ART],
    collections: [],
    continueWatching: [{ fileId: "movie", positionMs: 30 * 60_000, durationMs: 90 * 60_000 }],
  });
  vi.mocked(api.homeDiscovery).mockResolvedValue({
    shelves: [{ id: "new", title: "New in your library", fileIds: ["movie", "ep1", "plain"] }],
    items: [MOVIE, SHOW, NO_ART],
    totals: { movie: 2, series: 1 },
  });
});
afterEach(() => { cleanup(); clearTitleReturn(); window.history.replaceState(null, "", "/"); vi.clearAllMocks(); vi.useRealTimers(); reducedMotion = false; });

describe("Media home", () => {
  it("features an in-progress title with its backdrop, resume and details", async () => {
    const onWatch = vi.fn();
    renderUi(<HomePage onWatch={onWatch} />);
    const hero = await screen.findByRole("region", { name: "The Last Orbiter" });
    expect(hero.getAttribute("data-art")).toBe("backdrop");
    expect(hero.querySelector("img")?.getAttribute("src")).toBe("/backdrop/movie.jpg");
    expect(within(hero).getByText("60 min left")).toBeTruthy();
    fireEvent.click(within(hero).getByRole("button", { name: "Resume The Last Orbiter" }));
    expect(onWatch).toHaveBeenCalledWith("movie");

    // Details is a link to the title page; Resume stays a direct play action.
    expect(within(hero).getByRole("link", { name: "More about The Last Orbiter" }).getAttribute("href")).toBe("#/title/movie");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("plays the next episode from Home without showing resume controls or a zero progress bar", async () => {
    const episode = { ...EPISODE(4), episode: { ...EPISODE(4).episode!, airDate: "2026-03-01" }, backdropUrl: "/ridge.jpg" };
    vi.mocked(api.home).mockResolvedValue({
      items: [episode], collections: [],
      continueWatching: [{ fileId: episode.fileId, positionMs: 0, durationMs: 2_820_000, nextEpisode: "S01E04" }],
    });
    const onWatch = vi.fn();
    renderUi(<HomePage onWatch={onWatch} />);
    const row = await screen.findByRole("region", { name: "Continue watching" });
    expect(within(row).getByText("Next episode")).toBeTruthy();
    expect(within(row).getByText(formatCalendarDate("2026-03-01"))).toBeTruthy();
    const subtitle = within(row).getByText("S01E04 · Chapter 4");
    const link = within(row).getByText("Northern Passage").closest("a");
    expect(link?.getAttribute("href")).toBe("#/title/ep4");
    expect(subtitle.closest("a")).toBe(link);
    fireEvent.click(subtitle);
    expect(window.location.hash).toBe("#/title/ep4");
    expect(onWatch).not.toHaveBeenCalled();
    expect(row.querySelector(".tantalar-media-card__progress")).toBeNull();
    expect(screen.queryByText(/% watched|min left/)).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: /Play.*Northern Passage.*S01E04/ }));
    expect(onWatch).toHaveBeenLastCalledWith("ep4");
    const hero = screen.getByRole("region", { name: "Northern Passage" });
    expect(hero.textContent).toContain(formatCalendarDate("2026-03-01"));
    fireEvent.click(within(hero).getByRole("button", { name: "Play Northern Passage" }));
    expect(onWatch).toHaveBeenLastCalledWith("ep4");
  });

  it("does not wake a disk, also not under the pointer or the focus", async () => {
    renderUi(<HomePage onWatch={() => {}} />);
    await screen.findByRole("region", { name: "The Last Orbiter" });
    for (const link of screen.getAllByRole("link")) { fireEvent.mouseEnter(link); fireEvent.mouseOver(link); fireEvent.focus(link); }
    expect(api.wakeTitle).not.toHaveBeenCalled();
  });

  it("opens title pages from poster cards and keeps Play and Resume direct", async () => {
    const onWatch = vi.fn();
    renderUi(<HomePage onWatch={onWatch} />);
    const card = await screen.findByTestId("home-new-movie");
    expect(card.tagName).toBe("A");
    expect(card.getAttribute("href")).toBe("#/title/movie");
    expect(card.getAttribute("aria-label")).toBe("Details for The Last Orbiter");
    fireEvent.click(within(card.closest("article")!).getByRole("button", { name: "Play The Last Orbiter" }));
    // The card stands for the whole film. Continue watching names one file.
    expect(onWatch).toHaveBeenLastCalledWith("movie", true);
    fireEvent.click(screen.getByTestId("continue-movie"));
    expect(onWatch).toHaveBeenLastCalledWith("movie");
    expect(onWatch).toHaveBeenCalledTimes(2);
    expect(screen.getAllByRole("button", { name: "Edit The Last Orbiter" }).length).toBeGreaterThan(1);
  });

  it("shows landscape progress, one card per series and an accessible missing poster", async () => {
    renderUi(<HomePage onWatch={() => {}} />);
    const continueCard = await screen.findByTestId("continue-movie");
    const details = continueCard.closest("article")!.querySelector("a[href='#/title/movie']")!;
    expect(details.textContent).toContain("33% watched · 60 min left");
    const show = await screen.findByTestId("home-new-ep1");
    expect(show.textContent).toContain("Series · 2 episodes");
    expect(screen.queryByTestId("home-new-ep2")).toBeNull();
    const fallback = screen.getAllByRole("img", { name: "City of Glass poster unavailable" })[0]!;
    expect(fallback).toBeTruthy();
    // Unknown year and runtime are left out, not spelled out.
    expect(screen.getByTestId("home-new-plain").textContent).not.toContain("unavailable");
    expect(screen.getByRole("heading", { name: "New in your library" })).toBeTruthy();
    // The alphabetical shelves are gone.
    expect(screen.queryByRole("heading", { name: "In your library" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Movies" })).toBeNull();
  });

  it("falls back from failed featured artwork to a poster and then to text", async () => {
    renderUi(<HomePage onWatch={() => {}} />);
    const hero = await screen.findByRole("region", { name: MOVIE.title });
    fireEvent.error(hero.querySelector("img")!);
    expect(hero.getAttribute("data-art")).toBe("poster");
    fireEvent.error(hero.querySelector("img")!);
    expect(hero.getAttribute("data-art")).toBe("none");
    expect(hero.querySelector("img")).toBeNull();
    expect(within(hero).getByRole("button", { name: "Resume The Last Orbiter" })).toBeTruthy();
  });

  it("shows discovery shelves in server order with grouped title counts on the links", async () => {
    // The legacy Home count (one per file) is not used for the links.
    vi.mocked(api.home).mockResolvedValue({
      items: [EPISODE(1), MOVIE, NO_ART], collections: [], continueWatching: [], total: 9000,
      titleTotals: { movie: 1204, series: 2718 },
    });
    vi.mocked(api.homeDiscovery).mockResolvedValue({
      shelves: [
        { id: "new", title: "New in your library", fileIds: ["ep1"] },
        { id: "because", title: "Because you watched Arrival", fileIds: ["movie", "plain"] },
        { id: "genre:Drama", title: "Drama", fileIds: ["plain", "missing"] },
      ],
      items: [SHOW, MOVIE, NO_ART], totals: { movie: 1204, series: 1 },
    });
    renderUi(<HomePage onWatch={() => {}} />);
    const first = (await screen.findByRole("heading", { name: "New in your library" })).closest("section")!;
    expect(within(first).getByRole("link", { name: "All 1,204 movies" }).getAttribute("href")).toBe("#/movies");
    expect(within(first).getByRole("link", { name: "All 1 series" }).getAttribute("href")).toBe("#/series");
    expect([...document.querySelectorAll(".tantalar-media-shelf__title")].map(heading => heading.textContent))
      .toEqual(["New in your library", "Because you watched Arrival", "Drama"]);
    const because = screen.getByRole("heading", { name: "Because you watched Arrival" }).closest("section")!;
    expect(within(because).getAllByRole("button", { name: /^Play / }).map(button => button.getAttribute("aria-label")))
      .toEqual(["Play The Last Orbiter", "Play City of Glass"]);
    expect(within(because).queryByRole("link", { name: /^All / })).toBeNull();
    // A shelf entry the response does not describe is skipped, not drawn empty.
    const drama = screen.getByRole("heading", { name: "Drama" }).closest("section")!;
    expect(within(drama).getAllByRole("button", { name: /^Play / })).toHaveLength(1);
  });

  it("leaves out the link to a kind the library does not have", async () => {
    vi.mocked(api.homeDiscovery).mockResolvedValue({
      shelves: [{ id: "new", title: "New in your library", fileIds: ["movie", "plain"] }],
      items: [MOVIE, NO_ART], totals: { movie: 2, series: 0 },
    });
    renderUi(<HomePage onWatch={() => {}} />);
    expect(await screen.findByRole("link", { name: "All 2 movies" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /series/ })).toBeNull();
  });

  it("keeps Home usable when a server returns the old library response without shelves", async () => {
    vi.mocked(api.homeDiscovery).mockResolvedValueOnce({ items: [MOVIE] } as Awaited<ReturnType<typeof api.homeDiscovery>>);
    renderUi(<HomePage onWatch={() => {}} />);
    expect(await screen.findByText(/Shelves could not load/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "The Last Orbiter" })).toBeTruthy();
  });

  it("keeps the hero and Continue watching when the shelves fail, and retries", async () => {
    vi.mocked(api.homeDiscovery).mockRejectedValueOnce(new Error("offline"));
    renderUi(<HomePage onWatch={() => {}} />);
    expect(await screen.findByText(/Shelves could not load/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "The Last Orbiter" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Continue watching" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "New in your library" })).toBeTruthy();
  });

  it("falls back to a titled hero when no title has artwork", async () => {
    vi.mocked(api.home).mockResolvedValue({ items: [NO_ART], collections: [], continueWatching: [] });
    renderUi(<HomePage onWatch={() => {}} />);
    const hero = await screen.findByRole("region", { name: "City of Glass" });
    expect(hero.getAttribute("data-art")).toBe("none");
    expect(within(hero).getByRole("button", { name: "Play City of Glass" })).toBeTruthy();
  });
});

describe("Media home carousel", () => {
  const FILM = (n: number): LibraryItem => ({
    fileId: `film${n}`, itemKey: `film-${n}`, kind: "movie", libraryId: "l1", title: `Film ${n}`,
    artworkUrl: `/poster/film${n}.jpg`, backdropUrl: `/backdrop/film${n}.jpg`,
  });
  const SHOW = (n: number, episode = 1): LibraryItem => ({
    fileId: `show${n}-e${episode}`, itemKey: `show-${n}/s01e0${episode}`, kind: "series", libraryId: "l1", title: `Show ${n}`,
    artworkUrl: `/poster/show${n}.jpg`, episode: { episodeKey: `S01E0${episode}`, title: `Episode ${episode}` },
  });

  it("alternates films and series, resumes the active title and opens its details", async () => {
    vi.mocked(api.home).mockResolvedValue({
      items: [FILM(1), FILM(2), FILM(3), SHOW(1), SHOW(1, 2), SHOW(2), NO_ART],
      collections: [],
      continueWatching: [{ fileId: "show1-e2", positionMs: 10 * 60_000, durationMs: 40 * 60_000 }],
    });
    const onWatch = vi.fn();
    renderUi(<HomePage onWatch={onWatch} />);
    const carousel = await screen.findByRole("region", { name: "Featured" });
    expect(carousel.getAttribute("aria-roledescription")).toBe("carousel");
    const picker = within(carousel).getByRole("group", { name: "Featured titles" });
    // Film 1 has the backdrop; the rest alternate kinds. No art: no slide.
    expect(within(picker).getAllByRole("button", { name: /^Show / }).map(b => b.getAttribute("aria-label")))
      .toEqual(["Show Film 1", "Show Show 1", "Show Film 2", "Show Show 2", "Show Film 3"]);
    expect(within(carousel).getByRole("group", { name: "1 of 5" })).toBeTruthy();
    expect(within(picker).getByRole("button", { name: "Show Film 1" }).getAttribute("aria-current")).toBe("true");

    expect(within(carousel).queryByRole("button", { name: /Next|Previous/ })).toBeNull();
    expect(within(carousel).queryByText("1 / 5")).toBeNull();
    fireEvent.click(within(picker).getByRole("button", { name: "Show Show 1" }));
    const slide = within(carousel).getByRole("group", { name: "2 of 5" });
    expect(within(slide).getByRole("heading", { name: "Show 1" })).toBeTruthy();
    expect(within(picker).getByRole("button", { name: "Show Show 1" }).getAttribute("aria-current")).toBe("true");
    // The series resumes its in-progress episode.
    fireEvent.click(within(slide).getByRole("button", { name: "Resume Show 1" }));
    expect(onWatch).toHaveBeenLastCalledWith("show1-e2");
    expect(within(slide).getByText("30 min left")).toBeTruthy();

    expect(within(slide).getByRole("link", { name: "More about Show 1" }).getAttribute("href")).toBe("#/title/show1-e2");
  });

  it("moves with arrow keys, wraps around and follows a touch swipe", async () => {
    vi.mocked(api.home).mockResolvedValue({ items: [FILM(1), SHOW(1), FILM(2)], collections: [], continueWatching: [] });
    renderUi(<HomePage onWatch={() => {}} />);
    const carousel = await screen.findByRole("region", { name: "Featured" });
    const picker = within(carousel).getByRole("group", { name: "Featured titles" });
    const dot = (name: string) => within(picker).getByRole("button", { name: `Show ${name}` });
    // One tab stop: only the current dash is focusable with Tab.
    expect([dot("Film 1"), dot("Show 1"), dot("Film 2")].map(b => b.tabIndex)).toEqual([0, -1, -1]);
    dot("Film 1").focus();
    fireEvent.keyDown(dot("Film 1"), { key: "ArrowLeft" });
    expect(within(carousel).getByRole("heading", { name: "Film 2" })).toBeTruthy();
    expect(document.activeElement).toBe(dot("Film 2"));
    expect(dot("Film 2").tabIndex).toBe(0);
    fireEvent.keyDown(dot("Film 2"), { key: "ArrowRight" });
    expect(within(carousel).getByRole("heading", { name: "Film 1" })).toBeTruthy();
    expect(document.activeElement).toBe(dot("Film 1"));
    fireEvent.keyDown(dot("Film 1"), { key: "End" });
    expect(within(carousel).getByRole("group", { name: "3 of 3" })).toBeTruthy();
    expect(document.activeElement).toBe(dot("Film 2"));
    fireEvent.keyDown(dot("Film 2"), { key: "Home" });
    fireEvent.click(dot("Film 2"));
    expect(within(carousel).getByRole("group", { name: "3 of 3" })).toBeTruthy();

    fireEvent.pointerDown(carousel, { pointerType: "touch", clientX: 300, clientY: 100 });
    fireEvent.pointerUp(carousel, { pointerType: "touch", clientX: 200, clientY: 110 });
    expect(within(carousel).getByRole("heading", { name: "Film 1" })).toBeTruthy();
    // A short or vertical drag is a scroll, not a swipe.
    fireEvent.pointerDown(carousel, { pointerType: "touch", clientX: 300, clientY: 100 });
    fireEvent.pointerUp(carousel, { pointerType: "touch", clientX: 260, clientY: 300 });
    expect(within(carousel).getByRole("heading", { name: "Film 1" })).toBeTruthy();
  });

  it("advances by itself, holds on hover and keyboard focus, and stops with Pause", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.home).mockResolvedValue({ items: [FILM(1), SHOW(1), FILM(2)], collections: [], continueWatching: [] });
    renderUi(<HomePage onWatch={() => {}} />);
    const carousel = await screen.findByRole("region", { name: "Featured" });
    const heading = () => within(carousel).getByRole("heading", { level: 2 }).textContent;
    const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    expect(heading()).toBe("Film 1");
    // While it moves by itself, the slide is not announced.
    expect(within(carousel).getByRole("group", { name: "1 of 3" }).getAttribute("aria-live")).toBe("off");
    await wait(FEATURED_INTERVAL_MS - 500);
    expect(heading()).toBe("Film 1");
    await wait(500);
    expect(heading()).toBe("Show 1");

    // Hover holds the slide and keeps the time already spent.
    await wait(FEATURED_INTERVAL_MS - 1000);
    fireEvent.pointerEnter(carousel, { pointerType: "mouse" });
    expect(within(carousel).getByRole("group", { name: "2 of 3" }).getAttribute("aria-live")).toBe("polite");
    await wait(FEATURED_INTERVAL_MS * 2);
    expect(heading()).toBe("Show 1");
    fireEvent.pointerLeave(carousel, { pointerType: "mouse" });
    await wait(1000);
    expect(heading()).toBe("Film 2");
    // The last slide wraps to the first.
    await wait(FEATURED_INTERVAL_MS);
    expect(heading()).toBe("Film 1");

    // A manual choice starts a full interval on the chosen slide.
    const picker = within(carousel).getByRole("group", { name: "Featured titles" });
    await wait(FEATURED_INTERVAL_MS - 500);
    fireEvent.click(within(picker).getByRole("button", { name: "Show Film 2" }));
    await wait(FEATURED_INTERVAL_MS - 500);
    expect(heading()).toBe("Film 2");
    await wait(500);
    expect(heading()).toBe("Film 1");

    // Keyboard focus inside the hero holds it.
    const play = within(carousel).getByRole("button", { name: "Play Film 1" });
    act(() => { play.focus(); });
    await wait(FEATURED_INTERVAL_MS * 2);
    expect(heading()).toBe("Film 1");
    act(() => { play.blur(); });
    await wait(FEATURED_INTERVAL_MS);
    expect(heading()).toBe("Show 1");

    // Pause stops it until the viewer starts it again.
    fireEvent.click(within(carousel).getByRole("button", { name: "Pause featured titles" }));
    await wait(FEATURED_INTERVAL_MS * 3);
    expect(heading()).toBe("Show 1");
    fireEvent.click(within(carousel).getByRole("button", { name: "Play featured titles" }));
    await wait(FEATURED_INTERVAL_MS);
    expect(heading()).toBe("Film 2");
  });

  it("starts paused under reduced motion and still moves by hand", async () => {
    reducedMotion = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.home).mockResolvedValue({ items: [FILM(1), SHOW(1)], collections: [], continueWatching: [] });
    renderUi(<HomePage onWatch={() => {}} />);
    const carousel = await screen.findByRole("region", { name: "Featured" });
    expect(within(carousel).getByRole("button", { name: "Play featured titles" })).toBeTruthy();
    await act(() => { vi.advanceTimersByTime(FEATURED_INTERVAL_MS * 3); });
    expect(within(carousel).getByRole("heading", { name: "Film 1" })).toBeTruthy();
    expect(within(carousel).getByRole("group", { name: "1 of 2" }).getAttribute("aria-live")).toBe("polite");
    fireEvent.click(within(carousel).getByRole("button", { name: "Show Show 1" }));
    expect(within(carousel).getByRole("heading", { name: "Show 1" })).toBeTruthy();
  });

  it("keeps one plain hero and an All movies action for a single titled item", async () => {
    vi.mocked(api.home).mockResolvedValue({ items: [FILM(1), NO_ART], collections: [], continueWatching: [] });
    // Without grouped totals the links carry no number.
    vi.mocked(api.homeDiscovery).mockResolvedValue({ shelves: [{ id: "new", title: "New in your library", fileIds: ["plain"] }], items: [NO_ART] });
    renderUi(<HomePage onWatch={() => {}} />);
    const hero = await screen.findByRole("region", { name: "Film 1" });
    expect(hero.getAttribute("aria-roledescription")).toBeNull();
    expect(within(hero).queryByRole("group", { name: "Featured titles" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Continue watching" })).toBeNull();
    expect((await screen.findByRole("link", { name: "All movies" })).getAttribute("href")).toBe("#/movies");
    // Home asks for the bounded view and the shelves, never the full library.
    expect(api.home).toHaveBeenCalledTimes(1);
    expect(api.homeDiscovery).toHaveBeenCalledTimes(1);
  });
});

describe("Upcoming calendar", () => {
  it("groups releases by day and asks only for the posters of its titles", async () => {
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: [MOVIE, { ...SHOW, savedAs: ["series:show"] }], collections: [], continueWatching: [] });
    vi.mocked(api.upcoming).mockResolvedValue({ upcoming: [
      { itemKey: "movie-1", kind: "movie", title: "The Last Orbiter", date: "2026-12-28" },
      { itemKey: "show", kind: "series", title: "Northern Passage", date: "2026-12-28" },
      { itemKey: "other", kind: "series", title: "Later Show", date: "2027-01-04" },
    ] });
    renderUi(<CalendarPage />);
    await screen.findByText("Later Show");
    const days = document.querySelectorAll(".tantalar-media-calendar__day");
    expect(days).toHaveLength(2);
    expect(days[0]!.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-28");
    expect(days[0]!.textContent).toContain("28");
    await waitFor(() => expect(days[0]!.querySelector("img")?.getAttribute("src")).toBe("/poster/movie.jpg"));
    fireEvent.error(days[0]!.querySelector("img")!);
    expect(days[0]!.querySelector("li [data-fallback]")).toBeTruthy();
    expect(days[0]!.querySelector("img")).toBeNull();
    expect(vi.mocked(api.lookupLibrary).mock.calls.map(([lookup]) => lookup)).toEqual([{ keys: ["movie:movie-1", "series:show", "series:other"] }]);
  });

  it("asks one time for a show with many episodes, and splits a long calendar", async () => {
    vi.mocked(api.lookupLibrary).mockImplementation(async ({ keys = [] }) => ({
      items: keys.map(key => ({ ...SHOW, fileId: key, title: key, artworkUrl: `/poster/${key}`, savedAs: [key] })), collections: [], continueWatching: [],
    }));
    vi.mocked(api.upcoming).mockResolvedValue({ upcoming: Array.from({ length: 180 }, (_, n) => (
      { itemKey: `show-${n % 60}`, kind: "series" as const, title: `Show ${n % 60}`, date: `2027-01-${String(1 + n % 28).padStart(2, "0")}`, episodeKey: `S01E${n}` })) });
    renderUi(<CalendarPage />);
    await waitFor(() => expect(document.querySelectorAll(".tantalar-media-calendar__entry img")).toHaveLength(180));
    expect(vi.mocked(api.lookupLibrary).mock.calls.map(([lookup]) => lookup.keys!.length)).toEqual([48, 12]);
  });

  it("shows the releases when the posters cannot load", async () => {
    vi.mocked(api.lookupLibrary).mockRejectedValue(new Error("offline"));
    vi.mocked(api.upcoming).mockResolvedValue({ upcoming: [{ itemKey: "movie-1", kind: "movie", title: "The Last Orbiter", date: "2026-12-28" }] });
    renderUi(<CalendarPage />);
    expect(await screen.findByText("The Last Orbiter")).toBeTruthy();
    expect(document.querySelector("li [data-fallback]")).toBeTruthy();
  });
});
