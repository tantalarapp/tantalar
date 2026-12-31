import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({
  api: {
    uiPreferences: vi.fn(),
    saveUiPreferences: vi.fn(),
    lookupLibrary: vi.fn(),
  },
}));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));

import { api, type LibraryItem } from "../src/api";
import { show } from "../src/notifications";
import { MediaListsProvider } from "../src/media/MediaLists";
import { MediaCardMenu } from "../src/media/MediaCardMenu";
import { FAVOURITES_KEY, favouriteKey, LIMITS, PLAYLISTS_KEY } from "../src/media/lists";
import { FavouritesPage, PlaylistPage, PlaylistsPage } from "../src/pages/MediaListsPages";
import { PosterCard } from "../src/pages/ProductPages";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });

const movie = (n: number, extra: Partial<LibraryItem> = {}): LibraryItem => ({
  fileId: `m${n}`, itemKey: `movie-${n}`, kind: "movie", libraryId: "l1", title: `Movie ${n}`, year: 2020 + n, ...extra,
});

/** The account's library, as the server's bounded lookup returns it: files, every file of an item, the first file of a title. */
let library: LibraryItem[] = [];
function serveLookups() {
  vi.mocked(api.lookupLibrary).mockImplementation(async ({ files = [], items = [], keys = [] }) => {
    expect(files.length).toBeLessThanOrEqual(100);
    expect(items.length).toBeLessThanOrEqual(100);
    expect(keys.length).toBeLessThanOrEqual(100);
    const keyed = new Set<string>();
    return { items: library.filter(item => {
      const key = favouriteKey(item);
      const match = files.includes(item.fileId) || items.includes(item.itemKey) || (keys.includes(key) && !keyed.has(key));
      if (match && keys.includes(key)) keyed.add(key);
      return match;
    }), collections: [], continueWatching: [] };
  });
}

/** A fake account store with the server's one-level merge. */
let store: Record<string, Record<string, unknown>>;
/** The server gives a short mark of each list. */
const marks = (saved: Record<string, unknown> = {}) => Object.fromEntries([FAVOURITES_KEY, PLAYLISTS_KEY].map(key => [key, JSON.stringify(saved[key]) ?? ""]));
function serve() {
  vi.mocked(api.uiPreferences).mockImplementation(async (userId: string) => ({ preferences: structuredClone(store[userId] ?? {}), lists: marks(store[userId]) }));
  vi.mocked(api.saveUiPreferences).mockImplementation(async (userId: string, preferences: Record<string, unknown>, expected: Record<string, string> = {}) => {
    for (const [key, value] of Object.entries(expected)) {
      if (marks(store[userId])[key] !== value) throw Object.assign(new Error("changed"), { status: 409 });
    }
    store[userId] = { ...(store[userId] ?? {}), ...structuredClone(preferences) };
    return { saved: true };
  });
}

function renderLists(node: React.ReactNode, userId: string | null = "u1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (id: string | null, child: React.ReactNode) => (
    <MantineProvider env="test"><QueryClientProvider client={client}><MediaListsProvider userId={id}>{child}</MediaListsProvider></QueryClientProvider></MantineProvider>
  );
  const result = render(ui(userId, node));
  return { ...result, switchUser: (id: string | null, child: React.ReactNode = node) => result.rerender(ui(id, child)) };
}

async function openMenu(title: string) {
  fireEvent.click(await screen.findByRole("button", { name: `Edit ${title}` }));
  return screen.findByRole("menu");
}

const notices = () => vi.mocked(show).mock.calls.map(([notice]) => ({ severity: notice.severity, message: notice.message }));

describe("a show in a playlist", () => {
  const show = { fileId: "e1", itemKey: "series-bb:S01E01", kind: "series", libraryId: "l1", title: "Breaking Bad", episodeCount: 62 } as LibraryItem;

  it("says which episode is added, because a playlist holds single files", async () => {
    store = { u1: { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Night", entries: [] }] } } };
    renderLists(<MediaCardMenu item={show} />);
    fireEvent.click(within(await openMenu("Breaking Bad")).getByRole("menuitem", { name: "Add Breaking Bad to Night" }));
    await waitFor(() => expect(notices()).toEqual([{ severity: "success",
      message: "Added Breaking Bad S01E01 to Night. Only this episode was added, because a playlist holds single episodes." }]));
    expect(screen.getByTestId("inline-notice").textContent).toContain("Only this episode was added, because a playlist holds single episodes.");
    fireEvent.click(within(await openMenu("Breaking Bad")).getByRole("menuitem", { name: "New playlist…" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("Breaking Bad S01E01 is added first");
  });

  it("names the episode that the show plays next", async () => {
    store = { u1: { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Night", entries: [] }] } } };
    renderLists(<MediaCardMenu item={{ ...show, fileId: "e2", metadataFileId: "e1", plays: { itemKey: "series-bb:S01E02" } }} />);
    fireEvent.click(within(await openMenu("Breaking Bad")).getByRole("menuitem", { name: "Add Breaking Bad to Night" }));
    await waitFor(() => expect(notices()[0]?.message).toContain("Added Breaking Bad S01E02 to Night."));
    expect((store.u1![PLAYLISTS_KEY] as { playlists: Array<{ entries: unknown }> }).playlists[0]!.entries).toEqual([{ fileId: "e2", itemKey: "series-bb:S01E02", title: "Breaking Bad" }]);
  });
});

beforeEach(() => {
  store = {};
  serve();
  library = [movie(1), movie(2), movie(3)];
  serveLookups();
  window.location.hash = "";
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Poster Play and Favourite", () => {
  it("plays from the poster and saves a favourite to the account with a separate button", async () => {
    const onPlay = vi.fn();
    renderLists(<PosterCard item={movie(1)} testId="card" onPlay={onPlay} />);
    fireEvent.click(screen.getByRole("button", { name: "Play Movie 1" }));
    expect(onPlay).toHaveBeenCalledTimes(1);

    const favourite = await screen.findByRole("button", { name: "Favourite Movie 1" });
    await waitFor(() => expect((favourite as HTMLButtonElement).disabled).toBe(false));
    expect(favourite.getAttribute("aria-pressed")).toBe("false");
    expect(favourite.getAttribute("title")).toBe("Add to Favourites");
    fireEvent.click(favourite);
    await waitFor(() => expect(favourite.getAttribute("aria-pressed")).toBe("true"));
    expect(store.u1).toEqual({ [FAVOURITES_KEY]: { version: 1, items: [{ key: "movie:movie-1", fileId: "m1", title: "Movie 1" }] } });
    expect(favourite.getAttribute("title")).toBe("Remove from Favourites");
    // Favourite never opens the title page or plays.
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe("");

    fireEvent.click(favourite);
    await waitFor(() => expect(favourite.getAttribute("aria-pressed")).toBe("false"));
    expect(store.u1).toEqual({ [FAVOURITES_KEY]: { version: 1, items: [] } });
    // The Edit menu stays a separate control.
    expect(screen.getByRole("button", { name: "Edit Movie 1" })).toBeTruthy();
  });

  it("disables Favourite while lists load and hides it when they fail", async () => {
    let release: (value: { preferences: Record<string, unknown> }) => void = () => {};
    vi.mocked(api.uiPreferences).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    renderLists(<PosterCard item={movie(2)} testId="card" onPlay={() => {}} />);
    expect((screen.getByRole("button", { name: "Favourite Movie 2" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(api.uiPreferences).toHaveBeenCalled());
    await act(async () => release({ preferences: { [FAVOURITES_KEY]: { version: 1, items: [{ key: "movie:movie-2", fileId: "m2", title: "Movie 2" }] } } }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Favourite Movie 2" }).getAttribute("aria-pressed")).toBe("true"));
    cleanup();

    vi.mocked(api.uiPreferences).mockRejectedValue(new Error("offline"));
    renderLists(<PosterCard item={movie(3)} testId="card" onPlay={() => {}} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Favourite Movie 3" })).toBeNull());
    expect(screen.getByRole("button", { name: "Play Movie 3" })).toBeTruthy();
  });
});

describe("Media lists per account", () => {
  it("saves a favourite to the signed-in account only and keeps other accounts separate", async () => {
    store.u2 = { [FAVOURITES_KEY]: { version: 1, items: [{ key: "movie:movie-2", fileId: "m2", title: "Movie 2" }] } };
    const { switchUser } = renderLists(<MediaCardMenu item={movie(1)} />);
    fireEvent.click(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add to Favourites" }));
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveUiPreferences).mock.calls[0]!.slice(0, 2)).toEqual(["u1", { [FAVOURITES_KEY]: { version: 1, items: [{ key: "movie:movie-1", fileId: "m1", title: "Movie 1" }] } }]);
    await waitFor(() => expect(notices()).toContainEqual({ severity: "success", message: "Added Movie 1 to Favourites" }));

    switchUser("u2");
    await waitFor(() => expect(api.uiPreferences).toHaveBeenLastCalledWith("u2"));
    expect(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add to Favourites" })).toBeTruthy();
    expect(store.u2).toEqual({ [FAVOURITES_KEY]: { version: 1, items: [{ key: "movie:movie-2", fileId: "m2", title: "Movie 2" }] } });
  });

  it("ignores a late load from the previous account", async () => {
    let releaseU1: (value: { preferences: Record<string, unknown> }) => void = () => {};
    vi.mocked(api.uiPreferences).mockImplementation((userId: string) => userId === "u1"
      ? new Promise((resolve) => { releaseU1 = resolve; })
      : Promise.resolve({ preferences: {} }));
    const { switchUser } = renderLists(<FavouritesPage onWatch={() => {}} />);
    switchUser("u2");
    expect(await screen.findByText(/No favourites yet/)).toBeTruthy();
    await act(async () => releaseU1({ preferences: { [FAVOURITES_KEY]: { version: 1, items: [{ key: "movie:movie-1", fileId: "m1", title: "Movie 1" }] } } }));
    expect(screen.getByText(/No favourites yet/)).toBeTruthy();
    expect(api.lookupLibrary).not.toHaveBeenCalled();
  });

  it("applies each change to the latest saved copy, so changes from another device survive", async () => {
    store.u1 = { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip", entries: [] }] } };
    renderLists(<MediaCardMenu item={movie(1)} />);
    await openMenu("Movie 1");
    // Another device adds a playlist after this page loaded.
    store.u1 = { ...store.u1, [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip", entries: [] }, { id: "p2", name: "Other device", entries: [] }] }, mediaGlass: "clear" };
    fireEvent.click(screen.getByRole("menuitem", { name: "Add Movie 1 to Road trip" }));
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledTimes(1));
    expect(store.u1).toEqual({
      mediaGlass: "clear",
      [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip", entries: [{ fileId: "m1", title: "Movie 1", itemKey: "movie-1" }] }, { id: "p2", name: "Other device", entries: [] }] },
    });
  });

  it("keeps a heart that an app saves between the read and the save", async () => {
    const heart = (n: number) => ({ key: `movie:movie-${n}`, fileId: `m${n}`, title: `Movie ${n}` });
    renderLists(<MediaCardMenu item={movie(1)} />);
    await openMenu("Movie 1");
    vi.mocked(api.uiPreferences).mockImplementationOnce(async () => {
      const read = { preferences: structuredClone(store.u1 ?? {}), lists: marks(store.u1) };
      store.u1 = { [FAVOURITES_KEY]: { version: 1, items: [heart(2)] } };
      return read;
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to Favourites" }));
    await waitFor(() => expect(notices()).toContainEqual({ severity: "success", message: "Added Movie 1 to Favourites" }));
    expect(store.u1).toEqual({ [FAVOURITES_KEY]: { version: 1, items: [heart(1), heart(2)] } });
  });

  it("keeps a playlist change that another device saves between the read and the save", async () => {
    const playlist = (...n: number[]) => ({ [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip", entries: n.map(at => ({ fileId: `m${at}`, title: `Movie ${at}`, itemKey: `movie-${at}` })) }] } });
    store.u1 = playlist();
    renderLists(<MediaCardMenu item={movie(1)} />);
    await openMenu("Movie 1");
    vi.mocked(api.uiPreferences).mockImplementationOnce(async () => {
      const read = { preferences: structuredClone(store.u1 ?? {}), lists: marks(store.u1) };
      store.u1 = playlist(2);
      return read;
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Add Movie 1 to Road trip" }));
    await waitFor(() => expect(notices()).toContainEqual(expect.objectContaining({ severity: "success" })));
    expect(store.u1).toEqual(playlist(2, 1));
  });

  it("saves a large list without a second copy of it in the request", async () => {
    const items = Array.from({ length: LIMITS.favourites - 1 }, (_, n) => ({ key: `movie:x${n}`, fileId: `x${n}`, title: `Movie x${n}` }));
    store.u1 = { [FAVOURITES_KEY]: { version: 1, items } };
    vi.mocked(api.uiPreferences).mockImplementation(async () => ({ preferences: structuredClone(store.u1!), lists: { [FAVOURITES_KEY]: "mark", [PLAYLISTS_KEY]: "" } }));
    vi.mocked(api.saveUiPreferences).mockResolvedValue({ saved: true });
    renderLists(<MediaCardMenu item={movie(1)} />);
    fireEvent.click(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add to Favourites" }));
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledTimes(1));
    const [, preferences, expected] = vi.mocked(api.saveUiPreferences).mock.calls[0]!;
    expect((preferences[FAVOURITES_KEY] as { items: unknown[] }).items).toHaveLength(LIMITS.favourites);
    expect(JSON.stringify(expected).length).toBeLessThan(200);
  });

  it("shows an actionable error and undoes the change when saving fails", async () => {
    vi.mocked(api.saveUiPreferences).mockRejectedValue(new Error("disk full"));
    renderLists(<MediaCardMenu item={movie(1)} />);
    fireEvent.click(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add to Favourites" }));
    await waitFor(() => expect(notices()).toContainEqual({ severity: "error", message: "Could not add Movie 1 to Favourites. Your change was not saved. Check your connection, then try again." }));
    expect(notices().some((notice) => notice.severity === "success")).toBe(false);
    expect(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add to Favourites" })).toBeTruthy();
  });

  it("reports a limit reached on another device instead of success", async () => {
    renderLists(<MediaCardMenu item={movie(1)} />);
    await openMenu("Movie 1");
    store.u1 = { [FAVOURITES_KEY]: { version: 1, items: Array.from({ length: LIMITS.favourites }, (_, n) => ({ key: `movie:x${n}`, fileId: `x${n}`, title: "X" })) } };
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to Favourites" }));
    await waitFor(() => expect(notices()).toContainEqual({ severity: "warning", message: `Favourites can hold ${LIMITS.favourites} titles. Remove one, then add this title again.` }));
    expect(api.saveUiPreferences).not.toHaveBeenCalled();
    expect(notices().some((notice) => notice.severity === "success")).toBe(false);
  });

  it("keeps a full playlist unchanged and says why", async () => {
    const entries = Array.from({ length: LIMITS.entries }, (_, n) => ({ fileId: `x${n}`, title: `X${n}` }));
    store.u1 = { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip", entries }] } };
    const before = structuredClone(store.u1);
    renderLists(<MediaCardMenu item={movie(1)} />);
    fireEvent.click(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add Movie 1 to Road trip" }));
    await waitFor(() => expect(notices()).toContainEqual({ severity: "warning", message: `Road trip can hold ${LIMITS.entries} titles. Remove one, then add this title again.` }));
    expect(api.saveUiPreferences).not.toHaveBeenCalled();
    expect(store.u1).toEqual(before);
  });

  it("never overwrites a saved list that it cannot read completely", async () => {
    const damaged = { version: 1, playlists: [{ id: "p1", name: "Road trip", entries: [{ fileId: "m2", title: "Movie 2" }, { fileId: 7, title: "future shape" }] }] };
    store.u1 = { [PLAYLISTS_KEY]: structuredClone(damaged), [FAVOURITES_KEY]: { version: 2, items: "future" } };
    renderLists(<MediaCardMenu item={movie(1)} />);
    fireEvent.click(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add Movie 1 to Road trip" }));
    await waitFor(() => expect(notices()).toContainEqual({ severity: "error", message: expect.stringContaining("Your saved playlists could not be read completely, so Tantalar did not change them. Nothing was lost.") }));
    fireEvent.click(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add to Favourites" }));
    await waitFor(() => expect(notices()).toContainEqual({ severity: "error", message: expect.stringContaining("Your saved Favourites could not be read completely") }));
    expect(api.saveUiPreferences).not.toHaveBeenCalled();
    expect(store.u1).toEqual({ [PLAYLISTS_KEY]: damaged, [FAVOURITES_KEY]: { version: 2, items: "future" } });
    expect(notices().some((notice) => notice.severity === "success")).toBe(false);
  });

  it("offers a retry when the lists cannot load", async () => {
    vi.mocked(api.uiPreferences).mockRejectedValueOnce(new Error("offline"));
    renderLists(<MediaCardMenu item={movie(1)} />);
    const menu = await openMenu("Movie 1");
    fireEvent.click(await within(menu).findByRole("menuitem", { name: "Try again" }));
    expect(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Add to Favourites" })).toBeTruthy();
  });

  it("creates a playlist from a card with the title in it", async () => {
    renderLists(<><MediaCardMenu item={movie(2)} /><PlaylistsPage /></>);
    fireEvent.click(within(await openMenu("Movie 2")).getByRole("menuitem", { name: "New playlist…" }));
    const dialog = await screen.findByRole("dialog", { name: "New playlist" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "  Friday   films " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create playlist" }));
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledTimes(1));
    const saved = (store.u1![PLAYLISTS_KEY] as { playlists: Array<{ id: string; name: string; entries: unknown[] }> }).playlists;
    expect(saved).toHaveLength(1);
    expect(saved[0]!.id).toMatch(/^pl_[0-9a-f]{24}$/);
    expect(saved[0]).toMatchObject({ name: "Friday films", entries: [{ fileId: "m2", title: "Movie 2" }] });
    expect(await screen.findByText("Friday films")).toBeTruthy();
    expect(screen.getByText("1 title")).toBeTruthy();
  });
});

describe("Media list pages", () => {
  it("plays a replacement file and removes its saved entry from the card menu", async () => {
    const item = movie(1, { versionId: "main" });
    library = [movie(1, { fileId: "other", versionId: "extended" }), item];
    store.u1 = { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip",
      entries: [{ fileId: "old", title: item.title, itemKey: item.itemKey, versionId: "main" }] }] } };
    const play = vi.fn();
    renderLists(<><MediaCardMenu item={item} /><PlaylistPage playlistId="p1" onPlay={play} /></>);
    fireEvent.click(await screen.findByRole("button", { name: "Play Movie 1 from here" }));
    expect(play).toHaveBeenCalledWith("m1", "p1");
    fireEvent.click(within(await openMenu("Movie 1")).getByRole("menuitem", { name: "Remove Movie 1 from Road trip" }));
    await waitFor(() => expect(store.u1![PLAYLISTS_KEY]).toMatchObject({ playlists: [{ entries: [] }] }));
  });

  it("loads long favourites in bounded steps after the placeholders give way to entries", async () => {
    // The sentinel mounts only after the first lookup; it must still start observing then.
    const observed: Element[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) { observed.push(target); this.callback([{ isIntersecting: true, target } as unknown as IntersectionObserverEntry], this as never); }
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    });
    try {
      library = Array.from({ length: 111 }, (_, n) => movie(n + 1));
      store.u1 = { [FAVOURITES_KEY]: { version: 1, items: library.map(item => ({ key: favouriteKey(item), fileId: item.fileId, title: item.title })) } };
      renderLists(<FavouritesPage onWatch={() => {}} />);
      await waitFor(() => expect(screen.getAllByRole("link", { name: /^Details for Movie/ })).toHaveLength(111), { timeout: 10_000 });
      expect(vi.mocked(api.lookupLibrary).mock.calls.map(([lookup]) => lookup.files?.length)).toEqual([48, 48, 15]);
      expect(observed.length).toBeGreaterThan(0);
    } finally { vi.unstubAllGlobals(); }
  }, 30_000);

  it("plays and opens the next episode of a show, and its heart removes the saved entry", async () => {
    const episode = (n: number, extra: Partial<LibraryItem> = {}): LibraryItem => ({ fileId: `e${n}`, itemKey: `existing:e${n}`, kind: "series", libraryId: "l1", title: "Show", ...extra });
    // The heart was set when the first episode was next. The answer holds that file, and the card of the show.
    store.u1 = { [FAVOURITES_KEY]: { version: 1, items: [{ key: "series:existing:e1", fileId: "e1", title: "Show" }] } };
    vi.mocked(api.lookupLibrary).mockResolvedValue({ items: [episode(1, { watched: true }),
      episode(3, { episodeCount: 8, watchedCount: 2, watched: false, savedAs: ["e1", "series:existing:e1"] } as Partial<LibraryItem>)], collections: [], continueWatching: [] });
    const onWatch = vi.fn();
    renderLists(<FavouritesPage onWatch={onWatch} />);
    fireEvent.click(await screen.findByRole("button", { name: "Play Show" }));
    expect(onWatch).toHaveBeenCalledWith("e3", true);
    expect(screen.getByRole("link", { name: "Details for Show" }).getAttribute("href")).toBe("#/title/e3");
    const heart = screen.getByRole("button", { name: "Favourite Show" });
    expect(heart.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(heart);
    await waitFor(() => expect((store.u1![FAVOURITES_KEY] as { items: unknown[] }).items).toEqual([]));
  });

  it("lists favourites, links details to the details route and marks titles that are gone", async () => {
    store.u1 = { [FAVOURITES_KEY]: { version: 1, items: [
      { key: "movie:movie-1", fileId: "m1", title: "Movie 1" },
      { key: "movie:movie-9", fileId: "m9", title: "Lost title" },
    ] } };
    const onWatch = vi.fn();
    renderLists(<FavouritesPage onWatch={onWatch} />);
    expect((await screen.findByTestId("favourite-m1")).getAttribute("href")).toBe("#/title/m1");
    fireEvent.click(screen.getByRole("button", { name: "Play Movie 1" }));
    expect(onWatch).toHaveBeenCalledWith("m1", true);
    expect(screen.getByText("Not in your library")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Play Lost title" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove Lost title" }));
    await waitFor(() => expect((store.u1![FAVOURITES_KEY] as { items: unknown[] }).items).toEqual([{ key: "movie:movie-1", fileId: "m1", title: "Movie 1" }]));
  });

  it("finds the first playable entry even when the entire first block is unavailable", async () => {
    const missing = Array.from({ length: 48 }, (_, n) => ({ fileId: `gone${n}`, title: `Gone ${n}` }));
    store.u1 = { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip",
      entries: [...missing, { fileId: "m1", title: "Movie 1" }] }] } };
    const onPlay = vi.fn();
    renderLists(<PlaylistPage playlistId="p1" onPlay={onPlay} />);
    const playAll = await screen.findByTestId("playlist-play-all");
    await waitFor(() => expect((playAll as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(playAll);
    expect(onPlay).toHaveBeenCalledWith("m1", "p1");
  });

  it("plays a playlist in order, skips files this account cannot play and reorders entries", async () => {
    store.u1 = { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip", entries: [
      { fileId: "gone", title: "Revoked title" }, { fileId: "m1", title: "Movie 1" }, { fileId: "m3", title: "Movie 3" },
    ] }] } };
    const onPlay = vi.fn();
    renderLists(<PlaylistPage playlistId="p1" onPlay={onPlay} />);
    expect(await screen.findByRole("heading", { name: "Road trip" })).toBeTruthy();
    const playAll = await screen.findByTestId("playlist-play-all");
    await waitFor(() => expect((playAll as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(playAll);
    expect(onPlay).toHaveBeenLastCalledWith("m1", "p1");

    const revoked = screen.getByRole("button", { name: "Revoked title is not in your library" }) as HTMLButtonElement;
    expect(revoked.disabled).toBe(true);
    fireEvent.click(revoked);
    expect(onPlay).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Play Movie 3 from here" }));
    expect(onPlay).toHaveBeenLastCalledWith("m3", "p1");

    fireEvent.click(screen.getByRole("button", { name: "Move Movie 3 up" }));
    await waitFor(() => expect((store.u1![PLAYLISTS_KEY] as { playlists: Array<{ entries: Array<{ fileId: string }> }> }).playlists[0]!.entries.map((entry) => entry.fileId))
      .toEqual(["gone", "m3", "m1"]));
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Revoked title"), expect.stringContaining("Movie 3"), expect.stringContaining("Movie 1"),
    ]);
  });

  it("renames and deletes a playlist", async () => {
    store.u1 = { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Road trip", entries: [] }] } };
    renderLists(<PlaylistPage playlistId="p1" onPlay={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
    const rename = await screen.findByRole("dialog", { name: "Rename playlist" });
    fireEvent.change(within(rename).getByRole("textbox", { name: "Name" }), { target: { value: "Long drive" } });
    fireEvent.click(within(rename).getByRole("button", { name: "Save name" }));
    expect(await screen.findByRole("heading", { name: "Long drive" })).toBeTruthy();
    expect(api.lookupLibrary).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Delete Long drive?" })).getByRole("button", { name: "Delete playlist" }));
    await waitFor(() => expect(store.u1![PLAYLISTS_KEY]).toEqual({ version: 1, playlists: [] }));
    expect(window.location.hash).toBe("#/playlists");
  });

  it("does not show another account's playlist", async () => {
    store.u2 = { [PLAYLISTS_KEY]: { version: 1, playlists: [{ id: "p1", name: "Private", entries: [] }] } };
    renderLists(<PlaylistPage playlistId="p1" onPlay={() => {}} />);
    expect(await screen.findByRole("heading", { name: "Playlist not found" })).toBeTruthy();
    expect(screen.queryByText("Private")).toBeNull();
  });
});
