import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({
  api: {
    lookupLibrary: vi.fn(),
    browsePage: vi.fn(),
    related: vi.fn(async () => ({ items: [] })),
    seriesEpisodes: vi.fn(),
    resumePoint: vi.fn(),
    setWatched: vi.fn(),
    setResume: vi.fn(),
    uiPreferences: vi.fn(),
    saveUiPreferences: vi.fn(),
  },
}));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));

import { api, type LibraryItem } from "../src/api";
import { show } from "../src/notifications";
import { MediaCardMenu } from "../src/media/MediaCardMenu";
import { MediaTitlePage } from "../src/media/MediaTitlePage";
import { PosterActions } from "../src/media/PosterActions";
import { clearTitleReturn } from "../src/media/title-link";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });

const MOVIE: LibraryItem = { fileId: "f-fast", itemKey: "movie-fast", kind: "movie", libraryId: "l1", title: "2 Fast 2 Furious", watched: false };
const EPISODE = (n: number, watched = false): LibraryItem => ({
  fileId: `ep${n}`, itemKey: `series-north:S01E0${n}`, kind: "series", libraryId: "l1", title: "Northern Passage", watched,
  episode: { episodeKey: `S01E0${n}`, title: `Chapter ${n}`, runtimeMinutes: 47 },
});

let client: QueryClient;
let watched: Record<string, boolean>;
const ui = (node: React.ReactNode) => <MantineProvider><QueryClientProvider client={client}>{node}</QueryClientProvider></MantineProvider>;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clearTitleReturn();
  watched = {};
  const current = (item: LibraryItem) => ({ ...item, watched: watched[item.fileId] ?? item.watched });
  vi.mocked(api.resumePoint).mockResolvedValue({ resumePoint: null });
  vi.mocked(api.lookupLibrary).mockImplementation(async ({ files = [] }) => ({ items: [MOVIE, EPISODE(1), EPISODE(2)].filter((item) => files.includes(item.fileId)).map(current), collections: [], continueWatching: [] }));
  vi.mocked(api.seriesEpisodes).mockImplementation(async () => ({ items: [EPISODE(1), EPISODE(2)].map((item, index) => ({ ...current(item), seasonNumber: 1, episodeNumber: index + 1 })) }) as never);
  vi.mocked(api.setWatched).mockImplementation(async (fileId, value) => { watched[fileId] = value; return { watched: value }; });
  vi.mocked(api.setResume).mockImplementation(async (fileId, positionMs, durationMs = 0) => ({ accepted: true, resumePoint: { fileId, positionMs, durationMs } as never }));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("watched controls", () => {
  it("toggles a movie on its title page and reloads the library and the saved position", async () => {
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    const toggle = await screen.findByRole("button", { name: "Watched: 2 Fast 2 Furious" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    const resumeCalls = vi.mocked(api.resumePoint).mock.calls.length;
    fireEvent.click(toggle);
    expect(api.setWatched).toHaveBeenCalledWith("f-fast", true);
    await waitFor(() => expect(screen.getByText(/· Watched/)).toBeTruthy());
    expect(screen.getByRole("button", { name: "Watched: 2 Fast 2 Furious" }).getAttribute("aria-pressed")).toBe("true");
    expect(vi.mocked(api.resumePoint).mock.calls.length).toBeGreaterThan(resumeCalls);
    fireEvent.click(screen.getByRole("button", { name: "Watched: 2 Fast 2 Furious" }));
    expect(api.setWatched).toHaveBeenLastCalledWith("f-fast", false);
    await waitFor(() => expect(screen.queryByText(/· Watched/)).toBeNull());
  });

  it("toggles one episode on a show page and never offers a whole-show toggle", async () => {
    render(ui(<MediaTitlePage fileId="ep1" onWatch={() => {}} onBack={() => {}} />));
    const second = await screen.findByRole("button", { name: "Watched: S01E02 Chapter 2" });
    expect(screen.queryByRole("combobox", { name: "Season" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Watched: Northern Passage" })).toBeNull();
    fireEvent.click(second);
    expect(api.setWatched).toHaveBeenCalledWith("ep2", true);
    await waitFor(() => expect(document.querySelector(".tantalar-media-season__count")?.textContent).toBe("2 episodes · 1 watched"));
    expect(screen.getByRole("button", { name: "Watched: S01E01 Chapter 1" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Watched: S01E02 Chapter 2" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the state again and reports a failed change", async () => {
    vi.mocked(api.setWatched).mockRejectedValueOnce(new Error("Network down"));
    render(ui(<MediaTitlePage fileId="f-fast" onWatch={() => {}} onBack={() => {}} />));
    fireEvent.click(await screen.findByRole("button", { name: "Watched: 2 Fast 2 Furious" }));
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ severity: "error", title: "Watched state not saved" })));
    expect(screen.getByRole("button", { name: "Watched: 2 Fast 2 Furious" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("offers Mark as watched in the Edit menu of movies only", async () => {
    render(ui(<MediaCardMenu item={{ ...MOVIE, watched: true }} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit 2 Fast 2 Furious" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mark as unwatched" }));
    expect(api.setWatched).toHaveBeenCalledWith("f-fast", false);
    cleanup();
    render(ui(<MediaCardMenu item={{ ...EPISODE(1), episodeCount: 2 }} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit Northern Passage" }));
    expect(await screen.findByRole("menuitem", { name: "Play" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Mark as/ })).toBeNull();
  });

  it("marks watched movies and fully watched show rows on the poster, not single episodes", () => {
    const { container } = render(ui(<>
      <PosterActions item={{ ...MOVIE, watched: true }} />
      <PosterActions item={{ ...EPISODE(1, true), episodeCount: 3 }} />
      <PosterActions item={EPISODE(2, true)} />
      <PosterActions item={MOVIE} />
    </>));
    expect(container.querySelectorAll(".tantalar-watched-mark")).toHaveLength(2);
    expect(screen.getAllByText("Watched")).toHaveLength(2);
  });
});

describe("Continue watching card actions", () => {
  const openMenu = async (item: LibraryItem) => {
    render(ui(<MediaCardMenu item={item} continueWatching={{ durationMs: 5_460_000 }} />));
    fireEvent.click(screen.getByRole("button", { name: `Edit ${item.title}` }));
    return screen.findByRole("menu", { hidden: true });
  };
  const names = (menu: HTMLElement) => within(menu).getAllByRole("menuitem", { hidden: true }).map((entry) => entry.textContent);

  it("can remove a next episode without changing its watched status", async () => {
    render(ui(<MediaCardMenu item={EPISODE(5)} continueWatching={{ durationMs: 0, nextEpisode: "S01E05" }} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit Northern Passage" }));
    const menu = await screen.findByRole("menu", { hidden: true });
    expect(names(menu)).toContain("Mark as watched");
    expect(names(menu)).not.toContain("Mark as unwatched");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Remove from Continue watching", hidden: true }));
    await waitFor(() => expect(api.setResume).toHaveBeenCalledWith("ep5", 0, 0, true));
    expect(api.setWatched).not.toHaveBeenCalled();
  });

  it("offers watched, unwatched and remove for an unwatched movie, once each", async () => {
    const menu = await openMenu(MOVIE);
    expect(names(menu).filter((name) => /Mark as|Remove from Continue/.test(name ?? ""))).toEqual(["Mark as watched", "Mark as unwatched", "Remove from Continue watching"]);
  });

  it("marks a movie unwatched even when another device changed it after Home loaded", async () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await openMenu(MOVIE);
    watched[MOVIE.fileId] = true;
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mark as unwatched", hidden: true }));
    await waitFor(() => expect(api.setResume).toHaveBeenCalledWith("f-fast", 0, 5_460_000, true));
    expect(watched[MOVIE.fileId]).toBe(false);
    await waitFor(() => expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey?.[0])).toEqual(["library", "resume", "watch-history"]));
  });

  it("clears the watched state of a watched episode first, then its position", async () => {
    const menu = await openMenu(EPISODE(1, true));
    expect(names(menu)).not.toContain("Mark as watched");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark as unwatched", hidden: true }));
    await waitFor(() => expect(api.setResume).toHaveBeenCalledWith("ep1", 0, 5_460_000, true));
    expect(api.setWatched).toHaveBeenCalledWith("ep1", false);
    expect(vi.mocked(api.setWatched).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.setResume).mock.invocationCallOrder[0]!);
  });

  it("removes a watched episode from Continue watching and keeps it watched", async () => {
    await openMenu(EPISODE(2, true));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Continue watching", hidden: true }));
    await waitFor(() => expect(api.setResume).toHaveBeenCalledWith("ep2", 0, 5_460_000, true));
    expect(api.setWatched).not.toHaveBeenCalled();
  });

  it("marks an in-progress movie watched with one write", async () => {
    await openMenu(MOVIE);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mark as watched", hidden: true }));
    await waitFor(() => expect(api.setWatched).toHaveBeenCalledWith("f-fast", true));
    expect(api.setResume).not.toHaveBeenCalled();
  });

  it("reports a reset that failed after the unwatch and still reloads the saved state", async () => {
    vi.mocked(api.setResume).mockRejectedValueOnce(new Error("Network down"));
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await openMenu({ ...MOVIE, watched: true });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mark as unwatched", hidden: true }));
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({
      severity: "error", title: "Progress not reset",
      message: "2 Fast 2 Furious is unwatched, but its progress was not reset. Network down",
    })));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["library"] }));
  });

  it("keeps the action pending after the menu closes and opens again", async () => {
    let finish: () => void = () => {};
    vi.mocked(api.setResume).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ accepted: true, resumePoint: {} as never }); }));
    await openMenu(MOVIE);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Continue watching", hidden: true }));
    await waitFor(() => expect(api.setResume).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Edit 2 Fast 2 Furious" }));
    const again = await screen.findByRole("menuitem", { name: "Mark as unwatched", hidden: true });
    expect(again.hasAttribute("disabled") || again.getAttribute("data-disabled") === "true").toBe(true);
    fireEvent.click(again);
    expect(api.setResume).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Mark as unwatched", hidden: true }).hasAttribute("data-disabled")).toBe(false));
  });

  it("reports a failed removal", async () => {
    vi.mocked(api.setResume).mockRejectedValueOnce(new Error("Network down"));
    await openMenu(MOVIE);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Continue watching", hidden: true }));
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Not removed from Continue watching", message: "2 Fast 2 Furious is still in Continue watching. Network down",
    })));
  });
});
