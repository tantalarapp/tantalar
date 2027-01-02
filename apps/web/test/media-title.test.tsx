import { formatCalendarDate } from "../src/date";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import type { PlaybackVersion } from "@tantalar/contracts";

vi.mock("../src/api", () => ({
  WEB_CAPABILITIES: { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"], canDirectSubtitles: ["vtt"] },
  api: {
    wakeTitle: vi.fn(),
    lookupLibrary: vi.fn(),
    browsePage: vi.fn(),
    related: vi.fn(),
    seriesEpisodes: vi.fn(),
    home: vi.fn(),
    resumePoint: vi.fn(),
    versions: vi.fn(),
    refreshManagedMedia: vi.fn(),
    uiPreferences: vi.fn(),
    saveUiPreferences: vi.fn(),
    seriesGroup: vi.fn(),
    managedMedia: vi.fn(),
    versionProfiles: vi.fn(),
    searchMedia: vi.fn(),
  },
}));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));

import { api, type LibraryItem, type RelatedItem } from "../src/api";
import { show } from "../src/notifications";
import { hashFor, parseHash } from "../src/App";
import { MediaAccessContext, MediaCardMenu } from "../src/media/MediaCardMenu";
import { MediaListsProvider } from "../src/media/MediaLists";
import { MediaTitlePage } from "../src/media/MediaTitlePage";
import { clearTitleReturn, openTitle, useTitleReturnFocus } from "../src/media/title-link";
import { CatalogPage } from "../src/pages/ProductPages";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });

const MOVIE: LibraryItem = {
  fileId: "f-fast", itemKey: "movie-fast", kind: "movie", libraryId: "l1", title: "2 Fast 2 Furious", year: 2003,
  overview: "Two friends run an undercover job.", artworkUrl: "/poster.jpg", backdropUrl: "/backdrop.jpg",
};
const BARE: LibraryItem = { fileId: "f-deep", itemKey: "local/12-feet-deep", kind: "movie", libraryId: "l1", title: "12 Feet Deep" };
const EPISODE = (n: number): LibraryItem => ({
  fileId: `ep${n}`, itemKey: `series-north:S01E0${n}`, kind: "series", libraryId: "l1", title: "Northern Passage",
  episode: { episodeKey: `S01E0${n}`, title: `Chapter ${n}`, runtimeMinutes: 47 },
});

/** The library answers a lookup with the requested files only. */
function library(items: readonly LibraryItem[]) {
  vi.mocked(api.lookupLibrary).mockImplementation(async ({ files = [] }) => ({
    items: items.filter((item) => files.includes(item.fileId)), collections: [], continueWatching: [],
  }));
}

let client: QueryClient;
function ui(node: React.ReactNode, admin = false) {
  return <MantineProvider><QueryClientProvider client={client}><MediaAccessContext.Provider value={admin}>{node}</MediaAccessContext.Provider></QueryClientProvider></MantineProvider>;
}
/** Simulates the anchor's hash navigation, which adds one history entry. */
function pushHistory() { window.history.pushState(null, "", `#/step-${Math.random()}`); }

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clearTitleReturn();
  vi.mocked(api.wakeTitle).mockResolvedValue(undefined);
  vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: null });
  vi.mocked(api.related).mockResolvedValue({ items: [] });
  vi.mocked(api.versions).mockResolvedValue({ versions: [] });
  library([MOVIE, BARE, EPISODE(1), EPISODE(2)]);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("title route", () => {
  it("parses and writes deep links", () => {
    expect(parseHash("#/title/a%2Fb")).toEqual({ name: "title", fileId: "a/b" });
    expect(hashFor({ name: "title", fileId: "a/b" })).toBe("/title/a%2Fb");
  });

  it("parses and writes person links, and ignores a malformed one", () => {
    expect(parseHash("#/people/Lee%20Pace")).toEqual({ name: "person", person: "Lee Pace" });
    expect(hashFor({ name: "person", person: "Zoë D'Arcy/Smith" })).toBe("/people/Zo%C3%AB%20D'Arcy%2FSmith");
    expect(parseHash("#/people/%E0%A4%A")).toEqual({ name: "home" });
  });

  it.each([
    ["#/watch/%", { name: "home" }],
    ["#/title/%E0%A4%A", { name: "home" }],
    ["#/admin/media/releases/movie/%", { name: "admin", area: "media", child: "managed" }],
    ["#/admin/media/managed/movie/%", { name: "admin", area: "media", child: "managed" }],
    ["#/playlists/%", { name: "playlists" }],
  ])("opens a page for the cut-off link %s", (hash, route) => {
    expect(() => parseHash(hash)).not.toThrow();
    expect(parseHash(hash)).toEqual(route);
  });
});

describe("Media title page", () => {
  it("loads a direct link, plays directly and focuses its heading", async () => {
    const onWatch = vi.fn();
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={onWatch} onBack={() => {}} />));
    const heading = await screen.findByRole("heading", { level: 1, name: "2 Fast 2 Furious" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(screen.getByText("Two friends run an undercover job.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play 2 Fast 2 Furious" }));
    expect(onWatch).toHaveBeenCalledWith("f-fast");
  });

  it("asks once to wake the disk of the title, also after a refetch, and does not wait for it", async () => {
    vi.mocked(api.wakeTitle).mockReturnValue(new Promise(() => {}));
    const view = render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    await screen.findByRole("button", { name: "Play 2 Fast 2 Furious" });
    await waitFor(() => expect(api.wakeTitle).toHaveBeenCalledWith("f-fast", expect.objectContaining({ canPlayVideo: ["h264"] })));
    await client.refetchQueries();
    view.rerender(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    expect(api.lookupLibrary).toHaveBeenCalledTimes(2);
    expect(api.wakeTitle).toHaveBeenCalledTimes(1);
  });

  it("wakes only the episode that Play starts", async () => {
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items: [EPISODE(1), EPISODE(2)] });
    const onWatch = vi.fn();
    render(ui(<MediaTitlePage fileId="ep2" onWatch={onWatch} onBack={() => {}} />));
    fireEvent.click(await screen.findByRole("button", { name: "Play Northern Passage" }));
    expect(onWatch).toHaveBeenCalledWith("ep2");
    await waitFor(() => expect(vi.mocked(api.wakeTitle).mock.calls.map(([fileId]) => fileId)).toEqual(["ep2"]));
  });

  it("does not wake the disk of a page that closed at once", async () => {
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />)).unmount();
    await new Promise((done) => setTimeout(done, 50));
    expect(api.wakeTitle).not.toHaveBeenCalled();
  });

  it("shows nothing when the disk cannot be woken", async () => {
    vi.mocked(api.wakeTitle).mockRejectedValue(new Error("wake failed"));
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    await screen.findByRole("button", { name: "Play 2 Fast 2 Furious" });
    await waitFor(() => expect(api.wakeTitle).toHaveBeenCalled());
    expect(screen.queryByText(/wake failed/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(show).not.toHaveBeenCalled();
  });

  it("offers Resume with the time left when a resume point exists", async () => {
    vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: { userId: "u", fileId: "f-fast", positionMs: 30 * 60_000, durationMs: 90 * 60_000, updatedAt: "" } });
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    expect(await screen.findByRole("button", { name: "Resume 2 Fast 2 Furious" })).toBeTruthy();
    expect(screen.getByText("60 min left")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Watched" }).getAttribute("aria-valuenow")).toBe("33");
  });

  it("offers each file of a film with its difference, and plays the chosen one", async () => {
    vi.mocked(api.versions).mockResolvedValue({ versions: [
      { id: "f-fast", fileId: "f-fast", profileName: "Default", quality: "1080p", detail: "MKV · HEVC" },
      { id: "f-copy", fileId: "f-copy", profileName: "Default", quality: "1080p", detail: "MP4 · H264" },
    ] });
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    fireEvent.click(await screen.findByRole("button", { name: "Versions of 2 Fast 2 Furious" }));
    const entries = await screen.findAllByRole("menuitem");
    expect(entries.map(entry => [entry.textContent, parseHash(entry.getAttribute("href")!)])).toEqual([
      ["Default · 1080p MKV · HEVC", { name: "player", fileId: "f-fast", versionId: "f-fast" }],
      ["Default · 1080p MP4 · H.264", { name: "player", fileId: "f-fast", versionId: "f-copy" }],
    ]);
  });

  it("shows the codecs of a film, and names the codec of each version one time", async () => {
    vi.mocked(api.versions).mockResolvedValue({ versions: [
      { id: "uhd", fileId: "f-fast", profileName: "4K", quality: "2160p", videoCodec: "hevc" },
      { id: "f-copy", fileId: "f-copy", profileName: "Default", quality: "1080p", detail: "MP4 · H264", videoCodec: "h264" },
    ] });
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    fireEvent.click(await screen.findByRole("button", { name: "Versions of 2 Fast 2 Furious" }));
    expect((await screen.findAllByRole("menuitem")).map(entry => entry.textContent)).toEqual(["4K · 2160p HEVC", "Default · 1080p MP4 · H.264"]);
    expect([...document.querySelectorAll(".tantalar-title__meta [data-kind=codec]")].map(tag => tag.textContent)).toEqual(["H.264", "HEVC"]);
  });

  it("marks a film and only its version with the Blu-ray Remux label", async () => {
    vi.mocked(api.versions).mockResolvedValue({ versions: [
      { id: "uhd", fileId: "f-fast", profileName: "4K", quality: "2160p", videoCodec: "hevc", bluRayRemux: true } as PlaybackVersion,
      { id: "default", fileId: "f-copy", profileName: "Default", quality: "1080p" },
    ] });
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    expect((await screen.findByText("Blu-ray Remux")).parentElement!.className).toContain("tantalar-title__meta");
    fireEvent.click(await screen.findByRole("button", { name: "Versions of 2 Fast 2 Furious" }));
    expect((await screen.findAllByRole("menuitem")).map(entry => entry.textContent)).toEqual(["4K · 2160p HEVC Blu-ray Remux", "Default · 1080p"]);
  });

  it("marks a film and its versions that have HDR", async () => {
    vi.mocked(api.versions).mockResolvedValue({ versions: [
      { id: "uhd", fileId: "f-fast", profileName: "4K", quality: "2160p", hdr: true },
      { id: "default", fileId: "f-copy", profileName: "Default", quality: "1080p" },
    ] });
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    expect((await screen.findByText("HDR")).parentElement!.className).toContain("tantalar-title__meta");
    fireEvent.click(await screen.findByRole("button", { name: "Versions of 2 Fast 2 Furious" }));
    expect((await screen.findAllByRole("menuitem")).map(entry => entry.textContent)).toEqual(["4K · 2160p HDR", "Default · 1080p"]);
  });

  it("shows no Versions menu for a film with one file", async () => {
    vi.mocked(api.versions).mockResolvedValue({ versions: [{ id: "default", fileId: "f-fast", profileName: "Default", quality: "1080p" }] });
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    await screen.findByRole("heading", { level: 1, name: "2 Fast 2 Furious" });
    await waitFor(() => expect(api.versions).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /^Versions/ })).toBeNull();
    expect(screen.queryByText("HDR")).toBeNull();
  });

  it("pairs the original air date with duration and omits unavailable facts", async () => {
    const dates = ["2026-03-01", "2026-03-02", "2026-02-31", undefined];
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items: dates.map((airDate, i) => {
      const item = EPISODE(i + 1);
      return { ...item, seasonNumber: 1, episode: { ...item.episode!, airDate, runtimeMinutes: i % 2 ? undefined : 24 } };
    }) });
    render(ui(<MediaTitlePage fileId="ep1" onWatch={() => {}} onBack={() => {}} />));
    const episodes = await screen.findByRole("region", { name: "Episodes" });
    expect([...episodes.querySelectorAll(".tantalar-media-episode__meta")].map(node => node.textContent)).toEqual([
      `24 min · ${formatCalendarDate("2026-03-01")}`, formatCalendarDate("2026-03-02"), "24 min",
    ]);
  });

  it("lists sibling episodes and plays the selected one", async () => {
    const onWatch = vi.fn();
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items: [EPISODE(1), EPISODE(2)].map(item => ({ ...item, seasonNumber: 1 })) });
    render(ui(<MediaTitlePage fileId="ep1" onWatch={onWatch} onBack={() => {}} />));
    const episodes = await screen.findByRole("region", { name: "Episodes" });
    fireEvent.click(within(episodes).getByRole("button", { name: "Play S01E02 Chapter 2" }));
    expect(onWatch).toHaveBeenCalledWith("ep2");
  });

  it("reuses authorized series credits when a direct link opens an imported episode", async () => {
    const imported = { ...EPISODE(1), itemKey: "existing:one" };
    const managed: LibraryItem = { ...EPISODE(2), metadataSnapshot: {
      kind: "series", name: "Northern Passage", externalId: "tmdb-1", provider: "tmdb", year: 2020,
      overview: "", genres: [], actors: ["Lee Pace"], directors: [], runtimeMinutes: 45, rating: 7, voteCount: 20,
      originalTitle: null, tagline: null, releaseDate: null, certification: null, status: null, originalLanguage: null,
      posterPath: null, backdropPath: null, externalIds: { tmdb: "1" },
      locale: "en-GB", fetchedAt: "2026-09-05T00:00:00Z", source: "hosted",
    } };
    library([imported, managed]);
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items: [imported, managed] });
    render(ui(<MediaTitlePage fileId="ep1" onWatch={() => {}} onBack={() => {}} />));
    const link = await screen.findByRole("link", { name: "Lee Pace" });
    expect(link.querySelector("img")?.getAttribute("src")).toContain("/library/ep2/headshot");
    expect(api.seriesEpisodes).toHaveBeenCalledTimes(1);
  });

  it("shows provider facts, cast and crew, and links to provider pages", async () => {
    const actors = Array.from({ length: 14 }, (_, n) => `Actor ${n + 1}`);
    const RICH: LibraryItem = { ...MOVIE, qualityProfile: "1080p", metadataSnapshot: {
      kind: "movie", name: "2 Fast 2 Furious", externalId: "tmdb-584", provider: "tmdb", overview: "Provider overview", year: 2003,
      originalTitle: "2 Fast 2 Furious", tagline: "How fast do you like it?", releaseDate: "2003-06-05", runtimeMinutes: 108,
      genres: ["Action", "Crime"], actors, directors: ["John Singleton"], certification: "PG-13", status: "Released", originalLanguage: "en",
      rating: 6.5, voteCount: 8599, posterPath: null, backdropPath: null, externalIds: { tmdb: "584", imdb: "tt0322259" },
      locale: "en-GB", fetchedAt: "2026-09-05T00:00:00Z", source: "hosted",
    } };
    library([RICH]);
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    await screen.findByText("2003 · 108 min · PG-13");
    const page = screen.getByTestId("title-page");
    expect(within(page).getByText("How fast do you like it?")).toBeTruthy();
    const about = within(page).getByRole("region", { name: "About" });
    for (const value of ["Action, Crime", "Released", "6.5/10 (8,599 votes)", "English", "1080p"]) expect(within(about).getByText(value)).toBeTruthy();
    expect(about.querySelector('time[datetime="2003-06-05"]')).toBeTruthy();
    // The original title matches the title, so it is not repeated.
    expect(within(about).queryByText("Original title")).toBeNull();
    expect(within(about).getByRole("link", { name: /^IMDb page/ }).getAttribute("href")).toBe("https://www.imdb.com/title/tt0322259/");
    expect(within(about).getByRole("link", { name: /^TMDB page/ }).getAttribute("href")).toBe("https://www.themoviedb.org/movie/584");
    const people = within(page).getByRole("region", { name: "Cast and crew" });
    // Every billed person is a link to the titles in this library that credit them.
    expect(within(people).getByRole("link", { name: "John Singleton" }).getAttribute("href")).toBe("#/people/John%20Singleton");
    const cast = within(people).getByRole("list", { name: "Cast" });
    const links = within(cast).getAllByRole("link");
    expect(links).toHaveLength(14);
    expect(links[0]!.getAttribute("href")).toBe("#/people/Actor%201");
    expect(links[0]!.textContent).toBe("A1Actor 1");
    // Portraits come from this server's authorized proxy for this file, and fall back to initials.
    const portrait = links[0]!.querySelector("img")!;
    expect(portrait.getAttribute("src")).toBe("/api/v1/library/f-fast/headshot?name=Actor%201");
    expect(portrait.getAttribute("alt")).toBe("");
    fireEvent.error(portrait);
    expect(links[0]!.querySelector("img")).toBeNull();
    expect(links[0]!.querySelector("[data-state]")?.getAttribute("data-state")).toBe("failed");
    expect(within(people).queryByRole("button", { name: /^Show all/ })).toBeNull();
    // Nothing in the library is close, so the section stays hidden.
    await waitFor(() => expect(api.related).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "More like this" })).toBeNull();
  });

  it("shows the server's close matches in order with the reason for each one", async () => {
    vi.mocked(api.related).mockResolvedValue({ items: [
      { ...BARE, fileId: "ordinary-library-row" } as RelatedItem,
      { ...BARE, year: 2017, relatedBy: { genres: ["Thriller", "Horror"], directors: [], cast: [] } },
      { ...BARE, fileId: "f-four", title: "Four Brothers", relatedBy: { genres: ["Crime"], directors: ["John Singleton"], cast: ["Tyrese Gibson", "Cole Hauser"] } },
      { ...BARE, fileId: "f-fargo", title: "Fargo", relatedBy: { genres: ["Crime"], directors: ["Joel Coen", "Ethan Coen"], cast: [] } },
    ] });
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    const related = await screen.findByRole("region", { name: "More like this" });
    expect(vi.mocked(api.related).mock.calls[0]![0]).toBe("f-fast");
    const links = within(related).getAllByRole("link");
    expect(links.map(link => link.getAttribute("href"))).toEqual(["#/title/f-deep", "#/title/f-four", "#/title/f-fargo"]);
    expect(within(links[0]!).getByText("Shares Thriller and Horror")).toBeTruthy();
    expect(within(links[1]!).getByText("Shares Crime, director John Singleton, Tyrese Gibson and Cole Hauser")).toBeTruthy();
    expect(within(links[2]!).getByText("Shares Crime and directors Joel Coen and Ethan Coen")).toBeTruthy();
    fireEvent.click(links[0]!);
    expect(client.getQueryData(["library", "title", "f-deep"])).toMatchObject({ title: "12 Feet Deep" });
  });

  it("offers a retry when the suggestions cannot load", async () => {
    vi.mocked(api.related).mockRejectedValueOnce(new Error("offline"));
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    const related = await screen.findByRole("region", { name: "More like this" });
    fireEvent.click(within(related).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "More like this" })).toBeNull());
    expect(api.related).toHaveBeenCalledTimes(2);
  });

  it("toggles the title in the account's Favourites from the hero", async () => {
    vi.mocked(api.uiPreferences).mockResolvedValue({ preferences: {} });
    vi.mocked(api.saveUiPreferences).mockResolvedValue({ saved: true });
    render(ui(<MediaListsProvider userId="u1"><MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} /></MediaListsProvider>));
    const favourite = await screen.findByRole("button", { name: "Favourite 2 Fast 2 Furious" });
    await waitFor(() => expect(favourite.hasAttribute("disabled")).toBe(false));
    expect(favourite.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(favourite);
    expect(favourite.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalled());
    // The Edit menu stays next to it.
    expect(screen.getByRole("button", { name: "Edit 2 Fast 2 Furious" })).toBeTruthy();
  });

  it("keeps the heart of a show without a match on when it was saved under another episode", async () => {
    const files = [1, 2].map(n => ({ ...EPISODE(n), itemKey: `existing:ep${n}` }));
    library(files);
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items: files });
    vi.mocked(api.uiPreferences).mockResolvedValue({ preferences: { mediaFavourites: { version: 1, items: [{ key: "series:existing:ep1", fileId: "ep1", title: "Northern Passage" }] } }, lists: { mediaFavourites: "read-1" } });
    vi.mocked(api.saveUiPreferences).mockResolvedValue({ saved: true });
    render(ui(<MediaListsProvider userId="u1"><MediaTitlePage fileId="ep2" onWatch={() => {}} onBack={() => {}} /></MediaListsProvider>));
    const favourite = await screen.findByRole("button", { name: "Favourite Northern Passage" });
    await waitFor(() => expect(favourite.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "Edit Northern Passage" }));
    expect(await screen.findByRole("menuitem", { name: "Remove from Favourites" })).toBeTruthy();
    fireEvent.click(favourite);
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledWith("u1", { mediaFavourites: { version: 1, items: [] } }, { mediaFavourites: "read-1" }));
    expect(favourite.getAttribute("aria-pressed")).toBe("false");
  });

  it("says when a linked title is gone", async () => {
    render(ui(<MediaTitlePage fileId="missing" onWatch={() => {}} onBack={() => {}} />));
    expect(await screen.findByText("This title is no longer in your library.")).toBeTruthy();
  });
});

describe("Back from a title", () => {
  function Return({ label, trigger }: { label: string; trigger: string }) {
    useTitleReturnFocus(true);
    return <button type="button" data-title-trigger={trigger}>{label}</button>;
  }

  it("goes back in history and refocuses the card that opened it", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    openTitle(client, MOVIE, "card:f-fast");
    const onBack = vi.fn();
    const { rerender } = render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={onBack} />));
    expect(api.lookupLibrary).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(back).toHaveBeenCalledTimes(1);
    expect(onBack).not.toHaveBeenCalled();
    rerender(ui(<Return label="2 Fast 2 Furious card" trigger="card:f-fast" />));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "2 Fast 2 Furious card" }));
  });

  it("returns from the second title after replacing a forward entry", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const onBack = vi.fn();
    vi.spyOn(window.history, "length", "get").mockReturnValue(4);
    openTitle(client, MOVIE, "card:f-fast");
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={onBack} />));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(back).toHaveBeenCalledOnce();
    expect(onBack).not.toHaveBeenCalled();
  });

  it("opens the library from a direct link and focuses that title's Details", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const onBack = vi.fn();
    const { rerender } = render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={onBack} />));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(back).not.toHaveBeenCalled();
    expect(onBack).toHaveBeenCalledTimes(1);
    rerender(ui(<Return label="Details for 2 Fast 2 Furious" trigger="details:f-fast" />));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Details for 2 Fast 2 Furious" }));
  });

  it("never reuses a record from another title, a later entry or a previous account", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const onBack = vi.fn();
    // Another title was opened from a card; this one came from a direct link.
    openTitle(client, BARE, "card:f-deep");
    const first = render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={onBack} />));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    first.unmount();
    // The same title, but reached after more navigation.
    openTitle(client, MOVIE, "card:f-fast");
    pushHistory();
    const second = render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={onBack} />));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    second.unmount();
    // Opened by the previous account, which then signed out.
    openTitle(client, MOVIE, "card:f-fast");
    clearTitleReturn();
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={onBack} />));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(back).not.toHaveBeenCalled();
    expect(onBack).toHaveBeenCalledTimes(3);
  });
});

describe("Edit menu", () => {
  it("corrects the whole series from the title page after a reload without episodeCount", async () => {
    vi.mocked(api.seriesEpisodes).mockResolvedValue({ items: [EPISODE(1), EPISODE(2)] } as never);
    vi.mocked(api.seriesGroup).mockResolvedValue({ files: [] });
    vi.mocked(api.managedMedia).mockResolvedValue({ items: [] });
    vi.mocked(api.versionProfiles).mockResolvedValue({ profiles: [] } as never);
    vi.mocked(api.searchMedia).mockResolvedValue({ candidates: [] } as never);
    render(ui(<MediaTitlePage fileId="ep1" onWatch={() => {}} onBack={() => {}} />, true));
    fireEvent.click(await screen.findByRole("button", { name: "Edit Northern Passage" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Correct match…", hidden: true }));
    const dialog = await screen.findByRole("dialog", { name: "Correct match for Northern Passage" });
    await waitFor(() => expect(api.seriesGroup).toHaveBeenCalledWith("ep1", expect.any(AbortSignal)));
    expect(await within(dialog).findByRole("textbox", { name: "Find series" })).toBeTruthy();
    expect(within(dialog).queryByRole("textbox", { name: "Episode" })).toBeNull();
    expect(within(dialog).getByRole("link", { name: "Matching in Control" }).getAttribute("href")).toBe("#/admin/media/matching?file=ep1");
  });

  it("gives viewers Play and Details only", async () => {
    render(ui(<MediaCardMenu item={MOVIE} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit 2 Fast 2 Furious" }));
    // jsdom does not finish Mantine's fade; the browser check covers visibility.
    expect((await screen.findByRole("menuitem", { name: "Play", hidden: true })).getAttribute("href")).toBe("#/watch/f-fast");
    expect(screen.getByRole("menuitem", { name: "Details", hidden: true }).getAttribute("href")).toBe("#/title/f-fast");
    expect(screen.queryByRole("menuitem", { name: "Refresh metadata", hidden: true })).toBeNull();
  });

  it("refreshes a series by its managed id and refreshes the library", async () => {
    vi.mocked(api.refreshManagedMedia).mockResolvedValue({ refreshed: true });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    render(ui(<MediaCardMenu item={EPISODE(1)} />, true));
    fireEvent.click(screen.getByRole("button", { name: "Edit Northern Passage" }));
    expect(await screen.findByRole("menuitem", { name: "Correct match…", hidden: true })).toBeTruthy();
    expect((await screen.findByRole("menuitem", { name: "Manage files in Control", hidden: true })).getAttribute("href")).toBe("#/admin/media/managed/series/series-north?section=files");
    expect(screen.getByRole("menuitem", { name: "Change artwork", hidden: true }).getAttribute("href")).toBe("#/admin/media/managed/series/series-north?section=artwork");
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh metadata", hidden: true }));
    await waitFor(() => expect(api.refreshManagedMedia).toHaveBeenCalledWith("series", "series-north", undefined));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["library"] }));
    expect(vi.mocked(show).mock.calls.at(-1)![0]).toMatchObject({ severity: "success", title: "Metadata refreshed" });
  });

  it("asks before it applies reviewed provider changes", async () => {
    vi.mocked(api.refreshManagedMedia)
      .mockRejectedValueOnce(Object.assign(new Error("review"), { review: { token: "a".repeat(64), changes: [{ label: "Title", before: "2 Fast", after: "2 Fast 2 Furious" }] } }))
      .mockResolvedValueOnce({ refreshed: true });
    render(ui(<MediaCardMenu item={MOVIE} />, true));
    fireEvent.click(screen.getByRole("button", { name: "Edit 2 Fast 2 Furious" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh metadata" }));
    const dialog = await screen.findByRole("dialog", { name: "Review metadata changes" });
    expect(within(dialog).getByText("2 Fast 2 Furious")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));
    await waitFor(() => expect(api.refreshManagedMedia).toHaveBeenLastCalledWith("movie", "movie-fast", "a".repeat(64)));
  });

  it("keeps metadata and opens the match of this file in Matching when a title cannot refresh", async () => {
    vi.mocked(api.refreshManagedMedia).mockRejectedValue(Object.assign(new Error("Metadata refresh is unavailable; existing metadata was kept."), { status: 503 }));
    render(ui(<MediaCardMenu item={BARE} />, true));
    fireEvent.click(screen.getByRole("button", { name: "Edit 12 Feet Deep" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh metadata" }));
    await waitFor(() => expect(show).toHaveBeenCalled());
    expect(vi.mocked(show).mock.calls.at(-1)![0]).toMatchObject({
      severity: "error", actionLabel: "Correct match", route: { name: "admin", area: "media", child: "matching", matching: { fileId: BARE.fileId } },
    });
  });
});

describe("Movie cards", () => {
  it("links posters and Details to the title page and keeps the rows after Back", async () => {
    vi.mocked(api.browsePage).mockImplementation(async () => ({
      items: [MOVIE, BARE], total: 2, collections: [], continueWatching: [],
    }));
    const first = render(ui(<CatalogPage kindFilter="movie" heading="Movies" onWatch={() => {}} />));
    const details = await screen.findByRole("link", { name: "Details for 2 Fast 2 Furious" });
    expect(details.getAttribute("href")).toBe("#/title/f-fast");
    const poster = screen.getByTestId("poster-f-fast");
    expect(poster.getAttribute("href")).toBe("#/title/f-fast");
    expect(poster.getAttribute("tabindex")).toBe("-1");
    expect(screen.getByRole("button", { name: "Edit 2 Fast 2 Furious" })).toBeTruthy();
    // The poster Play serves pointers. The labelled row Play stays the one keyboard and screen reader route.
    expect(screen.getAllByRole("button", { name: "Play 2 Fast 2 Furious" })).toEqual([screen.getByTestId("catalog-f-fast")]);
    const posterPlay = screen.getByTestId("poster-f-fast").parentElement!.querySelector<HTMLButtonElement>(".tantalar-poster-actions__play")!;
    expect(posterPlay.getAttribute("aria-hidden")).toBe("true");
    expect(posterPlay.tabIndex).toBe(-1);
    await screen.findByRole("link", { name: "Details for 12 Feet Deep" });
    // Movies is a continuous list: one bounded page, no pager.
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(vi.mocked(api.browsePage).mock.calls.at(-1)).toMatchObject([{ page: 1, pageSize: 60 }, expect.anything(), undefined]);
    first.unmount();
    render(ui(<CatalogPage kindFilter="movie" heading="Movies" onWatch={() => {}} />));
    expect(await screen.findByRole("link", { name: "Details for 12 Feet Deep" })).toBeTruthy();
  });
});
