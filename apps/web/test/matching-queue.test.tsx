import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * Matching → Files as an Unmatched queue, against a small fake catalog that
 * filters, counts and pages like the server.
 */
const apiMock = vi.hoisted(() => ({
  catalogPage: vi.fn(),
  catalogItem: vi.fn(),
  catalogRematch: vi.fn(),
  startCatalogRematch: vi.fn(),
  managedMedia: vi.fn(),
  managedIdentities: vi.fn(),
  versionProfiles: vi.fn(),
  searchMedia: vi.fn(),
  matchManagedMedia: vi.fn(),
  addManagedMedia: vi.fn(),
  seriesGroup: vi.fn(),
  fileIssues: vi.fn(),
}));
vi.mock("../src/api", () => ({ api: apiMock }));

import { MatchingPage } from "../src/shell/MatchingPage";
import { parseHash } from "../src/App";
import { matchingHref, type MatchingTarget } from "../src/shell/control-routes";

interface FakeFile { fileId: string; path: string; itemKey: string; matched: boolean; libraryId: string; quality: string; method: string; importedAt: string; duplicateGroup?: string }
const movie = (fileId: string, title: string, matched = false, extra: Partial<FakeFile> = {}): FakeFile => ({
  fileId, path: `/media/Movies/${title}/${title} 1080p.mkv`, itemKey: matched ? `movie-${fileId}` : `existing:${fileId}`, matched,
  libraryId: "movies", quality: "1080p", method: "existing", importedAt: "2026-12-17T00:00:00.000Z", ...extra,
});
const WILDWOOD = movie("wildwood", "Wildwood (2026)", true);

let files: FakeFile[] = [];
/** When `holding`, the next list request waits for `hold` and then answers with the rows of the moment it was asked. */
let hold: ((value: unknown) => void) | null = null;
let holding = false;
function page(options: { page?: number; pageSize?: number; match?: string; duplicate?: boolean; search?: string } = {}) {
  let rows = files;
  if (options.match === "unmatched") rows = rows.filter(file => !file.matched);
  if (options.match === "matched") rows = rows.filter(file => file.matched);
  if (options.duplicate) rows = rows.filter(file => file.duplicateGroup);
  if (options.search) rows = rows.filter(file => file.path.toLowerCase().includes(options.search!.toLowerCase()));
  const size = options.pageSize ?? 25;
  const number = options.page ?? 1;
  return { items: rows.slice((number - 1) * size, number * size).map(file => ({ ...file })), page: number, pageSize: size, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / size)) };
}
const listCalls = () => apiMock.catalogPage.mock.calls.map(([options]) => options).filter(options => options?.pageSize !== 1);

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({ matches: false, media: "", onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })),
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = "";
  hold = null;
  holding = false;
  files = [movie("fallen", "Fallen (2024)"), WILDWOOD, movie("ruins", "Ruins (2023)")];
  apiMock.catalogPage.mockImplementation(async (options: Parameters<typeof page>[0] = {}) => {
    const snapshot = page(options);
    if (!holding || options.pageSize === 1) return snapshot;
    holding = false;
    return new Promise(resolve => { hold = () => resolve(snapshot); });
  });
  apiMock.catalogRematch.mockResolvedValue({ state: "idle", total: 0, checked: 0, matched: 0, errors: 0 });
  apiMock.managedMedia.mockResolvedValue({ items: [{ id: "movie-tmdb-1", kind: "movie", title: "Fallen", monitored: true, provider: "tmdb", externalId: "1" }] });
  apiMock.managedIdentities.mockResolvedValue({ items: [] });
  apiMock.versionProfiles.mockResolvedValue({ profiles: [{ id: "default", name: "Default", qualityProfile: null }] });
  apiMock.searchMedia.mockResolvedValue({ candidates: [{ kind: "movie", provider: "tmdb", externalId: "1", title: "Fallen", year: 2024 }] });
  apiMock.matchManagedMedia.mockImplementation(async (_kind: string, _id: string, fileId: string) => {
    files = files.map(file => file.fileId === fileId ? { ...file, matched: true, itemKey: `movie-${fileId}` } : file);
    return {};
  });
});
afterEach(cleanup);

function mount(node: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider env="test"><QueryClientProvider client={client}>{node}</QueryClientProvider></MantineProvider>);
  return client;
}

/** The page as the app runs it: the address holds the view. */
function Routed({ initial }: { initial?: MatchingTarget }) {
  const [target, setTarget] = React.useState<MatchingTarget | undefined>(initial);
  return <MatchingPage target={target} onTargetChange={next => { window.location.hash = matchingHref(next); setTarget(next); }} />;
}

const grid = () => screen.findByTestId("local-files-grid");
const views = () => screen.getByRole("radiogroup", { name: "Files to show" });
async function matchFallen() {
  fireEvent.click(await within(await grid()).findByRole("button", { name: /Fallen \(2024\)$/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Use this movie" }));
  await waitFor(() => expect(apiMock.matchManagedMedia).toHaveBeenCalled());
}

describe("Matching Files queue", () => {
  it("opens on the unmatched files, so a file matched elsewhere is not in the list", async () => {
    mount(<Routed />);
    const list = await grid();
    expect(await within(list).findByText("Fallen (2024)")).toBeTruthy();
    expect(within(list).getByText("Ruins (2023)")).toBeTruthy();
    expect(within(list).queryByText("Wildwood (2026)")).toBeNull();
    expect(listCalls().every(options => options.match === "unmatched")).toBe(true);
    expect((within(views()).getByRole("radio", { name: "Unmatched" }) as HTMLInputElement).checked).toBe(true);
    // The view is the only match control: Filters has no second one.
    fireEvent.click(within(list).getByRole("button", { name: "Filters", exact: true }));
    expect(screen.queryByRole("textbox", { name: "Match" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Duplicates" })).toBeTruthy();
  });

  it("shows every file when All files is chosen, keeps it after a match and writes it to the address", async () => {
    mount(<Routed />);
    await within(await grid()).findByText("Fallen (2024)");
    fireEvent.click(within(views()).getByRole("radio", { name: "All files" }));
    expect(await within(await grid()).findByText("Wildwood (2026)")).toBeTruthy();
    expect(window.location.hash).toBe("#/admin/media/matching?match=all");
    expect(listCalls().at(-1)).toMatchObject({ match: undefined, page: 1 });
    await matchFallen();
    // No switch back to the queue: the matched file stays, now as matched.
    await waitFor(async () => expect(within(await grid()).getByRole("button", { name: "Change match of Fallen (2024)" })).toBeTruthy());
    expect((within(views()).getByRole("radio", { name: "All files" }) as HTMLInputElement).checked).toBe(true);
    expect(within(await grid()).getByText("Wildwood (2026)")).toBeTruthy();
  });

  it("opens a view from its link and keeps the search and the duplicate filter when the view changes", async () => {
    files = [...files, movie("heat", "Heat (1995)", true, { duplicateGroup: "g1" }), movie("heat-2", "Heat (1995) copy", false, { duplicateGroup: "g1" })];
    mount(<Routed initial={{ match: "matched" }} />);
    const list = await grid();
    expect(await within(list).findByText("Wildwood (2026)")).toBeTruthy();
    expect(within(list).queryByText("Fallen (2024)")).toBeNull();
    fireEvent.change(within(list).getByPlaceholderText("Search"), { target: { value: "heat" } });
    fireEvent.click(within(list).getByRole("button", { name: "Filters", exact: true }));
    fireEvent.click(screen.getByRole("textbox", { name: "Duplicates" }));
    fireEvent.click(await screen.findByRole("option", { name: "Suspected duplicates" }));
    await waitFor(() => expect(listCalls().at(-1)).toMatchObject({ match: "matched", duplicate: true, search: "heat" }));
    // Matched duplicates only, then unmatched duplicates only.
    expect(await within(list).findByRole("button", { name: /^Change match of Heat/ })).toBeTruthy();
    expect(within(list).queryByRole("button", { name: /^Match Heat/ })).toBeNull();
    fireEvent.click(within(views()).getByRole("radio", { name: "Unmatched" }));
    await waitFor(() => expect(listCalls().at(-1)).toMatchObject({ match: "unmatched", duplicate: true, search: "heat", page: 1 }));
    expect(window.location.hash).toBe("#/admin/media/matching");
    expect(await within(list).findByRole("button", { name: /^Match Heat/ })).toBeTruthy();
    expect(within(list).queryByRole("button", { name: /^Change match of Heat/ })).toBeNull();
    expect((within(list).getByPlaceholderText("Search") as HTMLInputElement).value).toBe("heat");
  });

  it("reads and writes each view in the address, with the queue as the default", () => {
    expect(parseHash("#/admin/media/matching")).toEqual({ name: "admin", area: "media", child: "matching" });
    for (const match of ["all", "matched"] as const) {
      expect(parseHash(`#/admin/media/matching?match=${match}`)).toEqual({ name: "admin", area: "media", child: "matching", matching: { match } });
      expect(matchingHref({ match })).toBe(`#/admin/media/matching?match=${match}`);
    }
    // Old links to the queue still open it.
    expect(parseHash("#/admin/media/matching?match=unmatched")).toEqual({ name: "admin", area: "media", child: "matching", matching: { match: "unmatched" } });
  });

  it("never shows the rows of another view while the queue loads", async () => {
    mount(<Routed initial={{ match: "all" }} />);
    expect(await within(await grid()).findByText("Wildwood (2026)")).toBeTruthy();
    holding = true;
    fireEvent.click(within(views()).getByRole("radio", { name: "Unmatched" }));
    await waitFor(() => expect(hold).not.toBeNull());
    expect(within(await grid()).queryByText("Wildwood (2026)")).toBeNull();
    act(() => hold!(null));
    expect(await within(await grid()).findByText("Fallen (2024)")).toBeTruthy();
    expect(within(await grid()).queryByText("Wildwood (2026)")).toBeNull();
  });

  it("never shows rows without the duplicate filter while the filtered list loads", async () => {
    files = [...files, movie("heat", "Heat (1995)", true, { duplicateGroup: "g1" })];
    mount(<Routed initial={{ match: "all" }} />);
    const list = await grid();
    expect(await within(list).findByText("Wildwood (2026)")).toBeTruthy();
    holding = true;
    fireEvent.click(within(list).getByRole("button", { name: "Filters", exact: true }));
    fireEvent.click(screen.getByRole("textbox", { name: "Duplicates" }));
    fireEvent.click(await screen.findByRole("option", { name: "Suspected duplicates" }));
    await waitFor(() => expect(hold).not.toBeNull());
    expect(within(list).queryByText("Wildwood (2026)")).toBeNull();
    act(() => hold!(null));
    expect(await within(list).findByText("Heat (1995)")).toBeTruthy();
    expect(within(list).queryByText("Wildwood (2026)")).toBeNull();
  });

  it("removes a matched file from the last page of the queue and shows the page before it", async () => {
    // The fake keeps this order: Fallen is the only unmatched row of page 2.
    files = [...Array.from({ length: 25 }, (_, index) => movie(`file-${index}`, `Title ${String(index).padStart(2, "0")} (2020)`)), WILDWOOD, movie("fallen", "Fallen (2024)")];
    mount(<Routed />);
    const list = await grid();
    await within(list).findByText("Title 00 (2020)");
    fireEvent.click(within(list).getByRole("button", { name: "Next" }));
    expect(await within(list).findByText("Fallen (2024)")).toBeTruthy();
    await matchFallen();
    expect(await within(list).findByText("Title 00 (2020)")).toBeTruthy();
    expect(within(list).queryByText("Fallen (2024)")).toBeNull();
    expect(within(list).queryByText("Wildwood (2026)")).toBeNull();
    expect(listCalls().at(-1)).toMatchObject({ match: "unmatched", page: 1 });
    expect(within(list).queryByText(/No unmatched files/)).toBeNull();
  });

  it("drops a file from the queue when it is matched, even when an older refresh answers last", async () => {
    const client = mount(<Routed />);
    const list = await grid();
    await within(list).findByText("Fallen (2024)");
    // A refresh starts before the match and answers after it, with Fallen still unmatched.
    holding = true;
    act(() => { void client.invalidateQueries({ queryKey: ["admin"] }); });
    await waitFor(() => expect(hold).not.toBeNull());
    const late = hold!;
    await matchFallen();
    await waitFor(() => expect(within(list).queryByText("Fallen (2024)")).toBeNull());
    act(() => late(null));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(within(list).queryByText("Fallen (2024)")).toBeNull();
    expect(within(list).getByText("Ruins (2023)")).toBeTruthy();
  });

  it("drops files from the queue when the automatic retry matches them", async () => {
    mount(<Routed />);
    const list = await grid();
    await within(list).findByText("Ruins (2023)");
    apiMock.startCatalogRematch.mockImplementation(async () => {
      files = files.map(file => file.fileId === "ruins" ? { ...file, matched: true, itemKey: "movie-ruins" } : file);
      return { state: "completed", total: 2, checked: 2, matched: 1, errors: 0 };
    });
    fireEvent.click(await screen.findByRole("button", { name: "Retry automatic matching" }));
    await waitFor(() => expect(within(list).queryByText("Ruins (2023)")).toBeNull());
    expect(within(list).getByText("Fallen (2024)")).toBeTruthy();
  });

  it("says when every file is matched and offers the other views", async () => {
    files = [WILDWOOD];
    mount(<Routed />);
    const list = await grid();
    expect(await within(list).findByText("Every library file is matched.")).toBeTruthy();
    expect(within(views()).getByRole("radio", { name: "All files" })).toBeTruthy();
  });
});
