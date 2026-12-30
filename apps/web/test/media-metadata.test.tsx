import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({
  api: {
    refreshManagedMedia: vi.fn(),
    managedMediaDetail: vi.fn(),
    updateManagedMedia: vi.fn(),
    managedMedia: vi.fn(),
    versionProfiles: vi.fn(),
    searchMedia: vi.fn(),
    addManagedMedia: vi.fn(),
    matchManagedMedia: vi.fn(),
    matchManagedEpisode: vi.fn(),
    seriesGroup: vi.fn(),
    matchSeriesGroup: vi.fn(),
  },
}));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));

import { api, type LibraryItem, type ManagedMediaDetail } from "../src/api";
import { show } from "../src/notifications";
import { MediaAccessContext, MediaCardMenu } from "../src/media/MediaCardMenu";
import { changedFields, validateDraft } from "../src/media/MediaMetadataDialog";
import { clearSeriesMatches } from "../src/media/series-match";
import { scopeLocation, sharedFolder } from "../src/media/SeriesGroupMatch";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });

const MOVIE: LibraryItem = { fileId: "f-fast", itemKey: "movie-fast", kind: "movie", libraryId: "l1", title: "2 Fast 2 Furious", year: 2003 };
const IMPORTED: LibraryItem = { fileId: "f-deep", itemKey: "existing:4be1c0de", kind: "movie", libraryId: "l1", title: "12 Feet Deep" };
const EPISODE: LibraryItem = {
  fileId: "ep2", itemKey: "series-north:S01E02", kind: "series", libraryId: "l1", title: "Northern Passage",
  episode: { episodeKey: "S01E02", title: "Chapter 2", runtimeMinutes: 47 },
};
const detail = (id: string, kind: "movie" | "series", fileIds: string[], extra: Partial<ManagedMediaDetail["item"]> = {}): ManagedMediaDetail => ({
  item: { id, kind, title: kind === "movie" ? "2 Fast 2 Furious" : "Northern Passage", year: 2003, overview: "Two friends run an undercover job.", monitored: false, episodes: [], manualFields: [], ...extra } as ManagedMediaDetail["item"],
  files: fileIds.map(fileId => ({ fileId, libraryId: "l1", itemKey: id, path: `/media/${fileId}.mkv`, quality: "1080p" })),
});

let client: QueryClient;
function mount(item: LibraryItem, admin = true) {
  return render(<MantineProvider><QueryClientProvider client={client}><MediaAccessContext.Provider value={admin}><MediaCardMenu item={item} /></MediaAccessContext.Provider></QueryClientProvider></MantineProvider>);
}
async function choose(item: LibraryItem, action: string) {
  fireEvent.click(screen.getByRole("button", { name: `Edit ${item.title}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: action, hidden: true }));
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(api.managedMedia).mockResolvedValue({ items: [] });
  vi.mocked(api.versionProfiles).mockResolvedValue({ profiles: [{ id: "default", name: "Default" }] } as never);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Media metadata tools", () => {
  it("mounts the menu of a card at the first press, and gives the focus back to its button", async () => {
    mount(MOVIE);
    const button = screen.getByRole("button", { name: "Edit 2 Fast 2 Furious" });
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    button.focus();
    fireEvent.click(button);
    const menu = await screen.findByRole("menu", { hidden: true });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-controls")).toBe(menu.id);
    expect(menu.getAttribute("aria-labelledby")).toBe(button.id);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => expect(document.activeElement).toBe(button));
    fireEvent.click(button);
    expect(await screen.findByRole("menu", { hidden: true })).toBeTruthy();
  });

  it("gives viewers no metadata actions and loads no administrator data", async () => {
    mount(MOVIE, false);
    fireEvent.click(screen.getByRole("button", { name: "Edit 2 Fast 2 Furious" }));
    await screen.findByRole("menuitem", { name: "Play", hidden: true });
    expect(screen.queryByRole("menuitem", { name: "Edit metadata…", hidden: true })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Correct match…", hidden: true })).toBeNull();
    expect(api.managedMediaDetail).not.toHaveBeenCalled();
    expect(api.managedMedia).not.toHaveBeenCalled();
  });

  it("saves only changed fields of the card's title and refreshes Media", async () => {
    vi.mocked(api.managedMediaDetail).mockResolvedValue(detail("movie-fast", "movie", ["f-fast"], { manualFields: ["overview"] }));
    vi.mocked(api.updateManagedMedia).mockResolvedValue({ updated: true });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    mount(MOVIE);
    await choose(MOVIE, "Edit metadata…");
    const dialog = await screen.findByRole("dialog", { name: "Edit metadata for 2 Fast 2 Furious" });
    const title = await within(dialog).findByRole("textbox", { name: "Title" });
    expect(api.managedMediaDetail).toHaveBeenCalledWith("movie", "movie-fast", expect.any(AbortSignal));
    expect(within(dialog).getByText("Edited by hand: overview. A metadata refresh keeps these values.")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Save metadata" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(title, { target: { value: "  2 Fast 2 Furious (Extended)  " } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Year" }), { target: { value: "2004" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save metadata" }));
    await waitFor(() => expect(api.updateManagedMedia).toHaveBeenCalledWith("movie", "movie-fast", { title: "2 Fast 2 Furious (Extended)", year: 2004 }));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["library"] }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["admin", "media", "managed"] });
    expect(vi.mocked(show).mock.calls.at(-1)![0]).toMatchObject({ severity: "success", title: "Metadata saved" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit metadata for 2 Fast 2 Furious" })).toBeNull());
  });

  it("blocks invalid values before a request and keeps server errors in the dialog", async () => {
    vi.mocked(api.managedMediaDetail).mockResolvedValue(detail("movie-fast", "movie", ["f-fast"]));
    vi.mocked(api.updateManagedMedia).mockRejectedValue(new Error("Artwork must use the supported HTTPS image host."));
    mount(MOVIE);
    await choose(MOVIE, "Edit metadata…");
    const dialog = await screen.findByRole("dialog", { name: "Edit metadata for 2 Fast 2 Furious" });
    fireEvent.change(await within(dialog).findByRole("textbox", { name: "Title" }), { target: { value: "   " } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Year" }), { target: { value: "" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Poster address" }), { target: { value: "http://image.tmdb.org/a.jpg" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save metadata" }));
    expect(await within(dialog).findByText("Enter a title.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Title" })));
    expect(within(dialog).getByText("A year cannot be removed. Enter a year from 1800 to 3000.")).toBeTruthy();
    expect(within(dialog).getByText("Enter an HTTPS image address.")).toBeTruthy();
    expect(api.updateManagedMedia).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), { target: { value: "2 Fast" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Year" }), { target: { value: "2003" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Poster address" }), { target: { value: "https://example.com/a.jpg" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save metadata" }));
    expect(await within(dialog).findByRole("alert")).toHaveProperty("textContent", "Artwork must use the supported HTTPS image host.");
    expect(api.updateManagedMedia).toHaveBeenCalledWith("movie", "movie-fast", { title: "2 Fast", artworkUrl: "https://example.com/a.jpg" });
    expect(screen.getByRole("dialog", { name: "Edit metadata for 2 Fast 2 Furious" })).toBeTruthy();
  });

  it("edits a series by its show id and refuses a title that does not own the card's file", async () => {
    vi.mocked(api.managedMediaDetail).mockResolvedValue(detail("series-north", "series", ["ep1"]));
    mount(EPISODE);
    await choose(EPISODE, "Edit metadata…");
    const dialog = await screen.findByRole("dialog", { name: "Edit metadata for Northern Passage" });
    await waitFor(() => expect(api.managedMediaDetail).toHaveBeenCalledWith("series", "series-north", expect.any(AbortSignal)));
    expect(await within(dialog).findByText(/Manual edits need a matched title/)).toBeTruthy();
    expect(within(dialog).queryByRole("textbox", { name: "Title" })).toBeNull();
  });

  it("explains the prerequisite for an imported file and corrects its match without a move or download", async () => {
    vi.mocked(api.managedMediaDetail).mockRejectedValue(Object.assign(new Error("Managed item not found."), { status: 404 }));
    vi.mocked(api.searchMedia).mockResolvedValue({ candidates: [{ kind: "movie", provider: "tmdb", externalId: "429", title: "12 Feet Deep", year: 2017, overview: "Two sisters are trapped." }] } as never);
    vi.mocked(api.addManagedMedia).mockResolvedValue({ item: { id: "movie-tmdb-429", kind: "movie", title: "12 Feet Deep", monitored: false, wantedVersionProfileIds: ["default"] }, created: true } as never);
    vi.mocked(api.matchManagedMedia).mockResolvedValue({ matched: true, itemKey: "movie-tmdb-429" });
    mount(IMPORTED);
    await choose(IMPORTED, "Edit metadata…");
    const edit = await screen.findByRole("dialog", { name: "Edit metadata for 12 Feet Deep" });
    expect(await within(edit).findByText("This file has no title match yet, for example because it was imported from an existing folder. Manual edits need a matched title. Correct the match first, then edit the metadata.")).toBeTruthy();
    expect(api.managedMediaDetail).toHaveBeenCalledWith("movie", "existing:4be1c0de", expect.any(AbortSignal));
    fireEvent.click(within(edit).getByRole("button", { name: "Correct match" }));

    const dialog = await screen.findByRole("dialog", { name: "Correct match for 12 Feet Deep" });
    expect(within(dialog).getByText(/The file stays where it is\. A title that Tantalar does not manage yet is added unmonitored, so no download starts\./)).toBeTruthy();
    expect((within(dialog).getByRole("textbox", { name: "Find title" }) as HTMLInputElement).value).toBe("12 Feet Deep");
    const use = await within(dialog).findByRole("button", { name: "Use this movie" });
    expect(within(dialog).queryByLabelText("Version for 12 Feet Deep")).toBeNull();
    fireEvent.click(use);
    await waitFor(() => expect(api.matchManagedMedia).toHaveBeenCalledWith("movie", "movie-tmdb-429", "f-deep", undefined, "default"));
    expect(vi.mocked(api.addManagedMedia).mock.calls[0]![1]).toMatchObject({ monitored: false, monitorMode: "none" });
    expect(vi.mocked(show).mock.calls.at(-1)![0]).toMatchObject({ severity: "success", title: "Match corrected" });
  });

  it("corrects one episode file to the chosen series episode", async () => {
    vi.mocked(api.managedMedia).mockResolvedValue({ items: [{ id: "series-lanterns", kind: "series", provider: "tmdb", externalId: "123", title: "Lanterns", monitored: true }] } as never);
    vi.mocked(api.searchMedia).mockResolvedValue({ candidates: [{ kind: "series", provider: "tmdb", externalId: "123", title: "Lanterns", year: 2026, overview: "" }] } as never);
    vi.mocked(api.matchManagedEpisode).mockRejectedValueOnce(new Error("The file is outside this version's destination library.")).mockResolvedValue({ matched: true, itemKey: "series-lanterns:S01E02" });
    mount(EPISODE);
    await choose(EPISODE, "Correct match…");
    const dialog = await screen.findByRole("dialog", { name: "Correct match for Northern Passage" });
    expect(within(dialog).getByText(/This changes one file, S01E02\./)).toBeTruthy();
    expect((within(dialog).getByRole("textbox", { name: "Episode" }) as HTMLInputElement).value).toBe("S01E02");
    fireEvent.click(await within(dialog).findByRole("button", { name: "Use this series" }));
    await within(dialog).findByText("The file is outside this version's destination library.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use this series" }));
    await waitFor(() => expect(api.matchManagedEpisode).toHaveBeenLastCalledWith("series-lanterns", "ep2", "S01E02"));
    expect(api.addManagedMedia).not.toHaveBeenCalled();
  });
});

describe("series card correction", () => {
  // One correction moves a whole series, without an episode number for each file.
  const SHOW: LibraryItem = { fileId: "i1", itemKey: "existing:i1", kind: "series", libraryId: "tv", title: "Agents Of S H I E L D", episodeCount: 3 };
  const file = (fileId: string, folder: string, fileName: string, episodeKey?: string) =>
    ({ fileId, itemKey: `existing:${fileId}`, libraryId: "tv", libraryName: "TV", folder, fileName, ...(episodeKey ? { episodeKey } : {}) });
  const FILES = [
    file("i1", "Agents of SHIELD/Season 1", "Agents Of S H I E L D S01E03.mkv", "S01E03"),
    file("i2", "Agents of SHIELD/Season 2", "Agents Of S H I E L D S02E01.mkv", "S02E01"),
    file("i5", "Agents of SHIELD", "Agents Of S H I E L D Behind the scenes.mkv"),
  ];
  const candidate = { kind: "series", provider: "tmdb", externalId: "1403", title: "Marvel's Agents of S.H.I.E.L.D.", year: 2013, overview: "" };

  beforeEach(() => {
    vi.mocked(api.seriesGroup).mockResolvedValue({ files: FILES });
    vi.mocked(api.searchMedia).mockResolvedValue({ candidates: [candidate] } as never);
    vi.mocked(api.managedMedia).mockResolvedValue({ items: [{ id: "series-shield", kind: "series", provider: "tmdb", externalId: "1403", title: candidate.title, monitored: true }] } as never);
  });

  it("asks only for the series, shows the scope and reports each file's outcome", async () => {
    vi.mocked(api.matchSeriesGroup).mockResolvedValue({
      title: candidate.title, matched: 2, unchanged: 0, skipped: 1, failed: 0, warnings: [],
      outcomes: [
        { fileId: "i1", fileName: FILES[0]!.fileName, episodeKey: "S01E03", status: "matched" },
        { fileId: "i2", fileName: FILES[1]!.fileName, episodeKey: "S02E01", status: "matched" },
        { fileId: "i5", fileName: FILES[2]!.fileName, status: "skipped", reason: "The file name has no episode number." },
      ],
    });
    mount(SHOW);
    await choose(SHOW, "Correct match…");
    const dialog = await screen.findByRole("dialog", { name: "Correct match for Agents Of S H I E L D" });
    expect(await within(dialog).findByText("3 files")).toBeTruthy();
    expect(within(dialog).getByText("1 file with no single episode number")).toBeTruthy();
    expect(within(dialog).getByText("TV / Agents of SHIELD")).toBeTruthy();
    expect(within(dialog).getByText(/This does not start downloads\./)).toBeTruthy();
    expect(within(dialog).getByText(/saved as local episodes/)).toBeTruthy();
    expect(within(dialog).queryByRole("textbox", { name: "Episode" })).toBeNull();
    expect(within(dialog).queryByRole("combobox", { name: "Media type" })).toBeNull();
    expect((within(dialog).getByRole("textbox", { name: "Find series" }) as HTMLInputElement).value).toBe("Agents Of S H I E L D");
    fireEvent.click(await within(dialog).findByRole("button", { name: "Match 2 of 3 files to Marvel's Agents of S.H.I.E.L.D." }));
    await waitFor(() => expect(api.matchSeriesGroup).toHaveBeenCalledWith("series-shield", "i1", FILES, { allowLocalEpisodes: true }));
    expect(api.matchManagedMedia).not.toHaveBeenCalled();
    expect(api.addManagedMedia).not.toHaveBeenCalled();
    expect(await within(dialog).findByText("2 files now play as Marvel's Agents of S.H.I.E.L.D.")).toBeTruthy();
    expect(within(dialog).getByText("1 file not changed")).toBeTruthy();
    const notes = within(dialog).getByRole("list", { name: "Files that need attention" });
    expect(within(notes).getByText("The file name has no episode number.")).toBeTruthy();
    expect(within(notes).queryByText(FILES[0]!.fileName)).toBeNull();
    // A skipped file is not a dead end: it opens on its own in Matching.
    expect(within(notes).getByRole("link", { name: `Match ${FILES[2]!.fileName} on its own` }).getAttribute("href")).toBe("#/admin/media/matching?file=i5");
  });

  it("reloads the files when the group changed and changes nothing", async () => {
    vi.mocked(api.matchSeriesGroup).mockRejectedValue(Object.assign(new Error("The files of this series changed. Review the series again. Nothing was changed."), { status: 409 }));
    mount(SHOW);
    await choose(SHOW, "Correct match…");
    const dialog = await screen.findByRole("dialog", { name: "Correct match for Agents Of S H I E L D" });
    fireEvent.click(await within(dialog).findByRole("button", { name: /^Match 2 of 3 files/ }));
    expect(await within(dialog).findByText("The files of this series changed. Review the series again. Nothing was changed.")).toBeTruthy();
    await waitFor(() => expect(api.seriesGroup).toHaveBeenCalledTimes(2));
  });

  it("does not add a series again while the managed list is missing", async () => {
    vi.mocked(api.managedMedia).mockRejectedValueOnce(new Error("Server unavailable.")).mockResolvedValue({ items: [{ id: "series-shield", kind: "series", provider: "tmdb", externalId: "1403", title: candidate.title, monitored: true }] } as never);
    vi.mocked(api.matchSeriesGroup).mockResolvedValue({ title: candidate.title, matched: 2, unchanged: 0, skipped: 1, failed: 0, warnings: [], outcomes: [] });
    mount(SHOW);
    await choose(SHOW, "Correct match…");
    const dialog = await screen.findByRole("dialog", { name: "Correct match for Agents Of S H I E L D" });
    expect(await within(dialog).findByText(/Managed titles could not load, so matching is off\./)).toBeTruthy();
    const action = await within(dialog).findByRole("button", { name: /^Match 2 of 3 files/ });
    expect((action as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect((within(dialog).getByRole("button", { name: /^Match 2 of 3 files/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole("button", { name: /^Match 2 of 3 files/ }));
    await waitFor(() => expect(api.matchSeriesGroup).toHaveBeenCalledWith("series-shield", "i1", FILES, { allowLocalEpisodes: true }));
    expect(api.addManagedMedia).not.toHaveBeenCalled();
  });

  // A match of many files takes minutes. The dialog must not wait for it.
  const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
  const RESULT = { title: candidate.title, matched: 2, unchanged: 0, skipped: 1, failed: 0, warnings: [], outcomes: [] };
  async function start() {
    mount(SHOW);
    await choose(SHOW, "Correct match…");
    const dialog = await screen.findByRole("dialog", { name: "Correct match for Agents Of S H I E L D" });
    fireEvent.click(await within(dialog).findByRole("button", { name: /^Match 2 of 3 files/ }));
    return dialog;
  }

  it("shows the target and the file count at once, and keeps matching after the dialog closes", async () => {
    const pending = deferred<typeof RESULT>();
    vi.mocked(api.matchSeriesGroup).mockReturnValue(pending.promise);
    const dialog = await start();
    const status = await within(dialog).findByRole("status", { name: "Matching 2 files to Marvel's Agents of S.H.I.E.L.D." });
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(within(dialog).queryByRole("button", { name: /^Match 2 of 3 files/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    pending.resolve(RESULT);
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ severity: "success", title: "Match to Marvel's Agents of S.H.I.E.L.D. finished", message: "2 files now play as Marvel's Agents of S.H.I.E.L.D. 1 file not changed." })));
    await choose(SHOW, "Correct match…");
    const again = await screen.findByRole("dialog", { name: "Correct match for Agents Of S H I E L D" });
    expect(await within(again).findByText("2 files now play as Marvel's Agents of S.H.I.E.L.D.")).toBeTruthy();
  });

  it("does not start the same group twice while it is matching", async () => {
    const pending = deferred<typeof RESULT>();
    vi.mocked(api.matchSeriesGroup).mockReturnValue(pending.promise);
    const dialog = await start();
    await within(dialog).findByRole("status", { name: /^Matching 2 files/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue in background" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await choose(SHOW, "Correct match…");
    const again = await screen.findByRole("dialog", { name: "Correct match for Agents Of S H I E L D" });
    expect(await within(again).findByRole("status", { name: /^Matching 2 files/ })).toBeTruthy();
    expect(within(again).queryByRole("button", { name: /^Match 2 of 3 files/ })).toBeNull();
    pending.resolve(RESULT);
    expect(await within(again).findByText("2 files now play as Marvel's Agents of S.H.I.E.L.D.")).toBeTruthy();
    expect(api.matchSeriesGroup).toHaveBeenCalledTimes(1);
  });

  it("clears the previous error and the finished result when the person closes a successful retry", async () => {
    vi.mocked(api.matchSeriesGroup).mockRejectedValueOnce(new Error("Previous failure")).mockResolvedValueOnce(RESULT);
    const dialog = await start();
    await within(dialog).findByText("Previous failure");
    fireEvent.click(await within(dialog).findByRole("button", { name: /^Match 2 of 3 files/ }));
    await within(dialog).findByText(/^2 files now play/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await choose(SHOW, "Correct match…");
    expect(await screen.findByRole("button", { name: /^Match 2 of 3 files/ })).toBeTruthy();
    expect(screen.queryByText("Previous failure")).toBeNull();
  });

  it("does not post the result to a new account after the old account's matches leave the cache", async () => {
    const pending = deferred<typeof RESULT>();
    vi.mocked(api.matchSeriesGroup).mockReturnValueOnce(pending.promise);
    const dialog = await start();
    await within(dialog).findByRole("status", { name: /^Matching 2 files/ });
    const mutation = client.getMutationCache().getAll()[0]!;
    clearSeriesMatches(client);
    pending.resolve(RESULT);
    await waitFor(() => expect(mutation.state.status).toBe("success"));
    expect(show).not.toHaveBeenCalled();
  });

  it("counts the title add as part of the match", async () => {
    vi.mocked(api.managedMedia).mockResolvedValue({ items: [] });
    const added = deferred<{ item: { id: string; kind: "series" }; created: boolean }>();
    vi.mocked(api.addManagedMedia).mockReturnValue(added.promise as never);
    vi.mocked(api.matchSeriesGroup).mockResolvedValue(RESULT);
    const dialog = await start();
    expect(await within(dialog).findByRole("status", { name: "Matching 2 files to Marvel's Agents of S.H.I.E.L.D." })).toBeTruthy();
    expect(api.matchSeriesGroup).not.toHaveBeenCalled();
    added.resolve({ item: { id: "series-new", kind: "series" }, created: true });
    await waitFor(() => expect(api.matchSeriesGroup).toHaveBeenCalledWith("series-new", "i1", FILES, { allowLocalEpisodes: true }));
    expect(await within(dialog).findByText("2 files now play as Marvel's Agents of S.H.I.E.L.D.")).toBeTruthy();
  });

  it("shows a failure, keeps the form and reports it in Activity", async () => {
    vi.mocked(api.matchSeriesGroup).mockRejectedValue(new Error("The library is busy."));
    const dialog = await start();
    expect(await within(dialog).findByText("The library is busy.")).toBeTruthy();
    expect(await within(dialog).findByRole("button", { name: /^Match 2 of 3 files/ })).toBeTruthy();
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ severity: "error", title: "Matching 2 files to Marvel's Agents of S.H.I.E.L.D. failed" }));
  });

  it("says that the server can still be working when the answer takes too long", async () => {
    vi.mocked(api.matchSeriesGroup).mockRejectedValue(Object.assign(new Error("Tantalar took too long to respond. Please try again."), { status: 408, code: "timeout" }));
    const dialog = await start();
    expect(await within(dialog).findByText(/Tantalar stopped waiting for an answer\. The server can still be matching these files\./)).toBeTruthy();
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ severity: "warning" }));
  });

  it("names the deepest shared folder, so a nested show is not its parent", () => {
    const nested = [file("o1", "Outer Show/Inner Show/Season 9", "Inner Show S09E01.mkv", "S09E01"), file("o2", "Outer Show/Inner Show/Season 8", "Inner Show S08E01.mkv", "S08E01")];
    expect(sharedFolder(nested)).toBe("Outer Show/Inner Show");
    expect(scopeLocation(nested)).toBe("TV / Outer Show / Inner Show");
    expect(scopeLocation([...nested, { ...nested[0]!, fileId: "x", libraryId: "old", libraryName: "Old TV" }])).toBe("2 libraries");
    expect(sharedFolder([file("r", "", "Show S01E01.mkv")])).toBe("");
  });
});

describe("metadata draft rules", () => {
  it("matches the server limits and sends only changes", () => {
    const current = { title: "A", year: 2001, overview: "x" };
    expect(validateDraft({ title: "A", year: "1799", overview: "", artworkUrl: "" }, current)).toEqual({ year: "Enter a year from 1800 to 3000." });
    expect(validateDraft({ title: "a".repeat(301), year: "", overview: "o".repeat(5001), artworkUrl: "nope" }, {})).toMatchObject({
      title: "Use 300 characters or fewer.", overview: "Use 5000 characters or fewer.", artworkUrl: "Enter an HTTPS image address.",
    });
    expect(changedFields({ title: "A", year: "2001", overview: "x", artworkUrl: "" }, current)).toEqual({});
    expect(changedFields({ title: "A", year: "2001", overview: "", artworkUrl: "" }, current)).toEqual({ overview: "" });
  });
});
