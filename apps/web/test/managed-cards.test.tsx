import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type ManagedMediaItem } from "../src/api";
import { ManagedTitlesControl } from "../src/shell/OperationsViews";
import { lacksFiles, TitleAvailability } from "../src/shell/TitleAvailability";

const wrap = (node: React.ReactNode) => render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>{node}</QueryClientProvider></MantineProvider>);

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("what a title has and lacks", () => {
  const counts = { aired: 20, episodes: 0, specials: 0, undated: 0 };
  it.each<[string, Parameters<typeof TitleAvailability>[0]["item"], string[]]>([
    ["missing episodes and specials", { localFileCount: 1204, missingEpisodes: { ...counts, episodes: 1, specials: 3 } }, ["1,204 files", "1 episode and 3 specials missing"]],
    ["missing specials", { localFileCount: 20, missingEpisodes: { ...counts, specials: 1 } }, ["20 files", "1 special missing"]],
    ["a complete series", { localFileCount: 20, missingEpisodes: counts }, ["20 files", "No episodes missing"]],
    ["episodes without a date", { localFileCount: 20, missingEpisodes: { ...counts, undated: 2 } }, ["20 files"]],
    ["a series that did not start", { localFileCount: 0, missingEpisodes: { ...counts, aired: 0 } }, ["No files"]],
    ["an unknown count", { localFileCount: 1 }, ["1 file"]],
    ["a released movie without a file", { localFileCount: 0, missingFile: true }, ["File missing"]],
    ["a movie without a known release", { localFileCount: 0 }, ["No files"]],
  ])("names %s", (_name, item, facts) => {
    const { container } = wrap(<TitleAvailability item={item} />);
    expect([...container.querySelectorAll(".tantalar-availability > span")].map(node => node.textContent)).toEqual(facts);
    expect([...container.querySelectorAll("[data-missing]")].map(node => node.textContent)).toEqual(facts.filter(fact => /^File missing|^\d+ episodes?.* missing/.test(fact)));
  });
});

it.each<[string, Parameters<typeof lacksFiles>[0], boolean | undefined]>([
  ["a movie with a file", { kind: "movie", localFileCount: 1 }, false],
  ["a released movie without a file", { kind: "movie", localFileCount: 0, missingFile: true }, true],
  ["a movie without a known release", { kind: "movie", localFileCount: 0 }, undefined],
  ["missing episodes and specials", { kind: "series", missingEpisodes: { aired: 9, episodes: 1, specials: 2, undated: 0 } }, true],
  ["missing episodes beside undated ones", { kind: "series", missingEpisodes: { aired: 9, episodes: 1, specials: 0, undated: 3 } }, true],
  ["only missing specials", { kind: "series", missingEpisodes: { aired: 9, episodes: 0, specials: 2, undated: 0 } }, false],
  ["missing specials beside undated episodes", { kind: "series", missingEpisodes: { aired: 9, episodes: 0, specials: 2, undated: 1 } }, undefined],
  ["a complete series", { kind: "series", missingEpisodes: { aired: 9, episodes: 0, specials: 0, undated: 0 } }, false],
  ["undated episodes", { kind: "series", missingEpisodes: { aired: 9, episodes: 0, specials: 0, undated: 1 } }, undefined],
  ["a series that did not start", { kind: "series", missingEpisodes: { aired: 0, episodes: 0, specials: 0, undated: 0 } }, undefined],
  ["files without readable episodes", { kind: "series", localFileCount: 4 }, undefined],
])("says Yes, No or nothing for %s", (_name, item, missing) => { expect(lacksFiles(item)).toBe(missing); });

describe("Managed titles cards", () => {
  const genres = ["Animation", "Comedy", "Family", "Drama", "Mystery"];
  const item = {
    id: "series-1", kind: "series", title: "Harbour Lights", year: 2010, monitored: false, acquisitionState: "unmonitored", qualityProfile: "hd", localFileCount: 95, fileQualities: ["1080p"],
    missingEpisodes: { aired: 217, episodes: 120, specials: 0, undated: 0 }, tags: ["kids", "weekend"], metadataSnapshot: { rating: 8, voteCount: 10, actors: ["Sam Lee"], directors: [], genres },
  } as unknown as ManagedMediaItem;
  beforeEach(() => { vi.spyOn(api, "managedMediaPage").mockResolvedValue({ items: [item], total: 1, tags: ["kids"], facets: { genres } } as never); });

  it("omits the Genres label when a title has tags but no genres", async () => {
    const title = { ...item, metadataSnapshot: { genres: [] } };
    vi.mocked(api.managedMediaPage).mockResolvedValue({ items: [title], total: 1, tags: ["kids"], facets: { genres: [] } } as never);
    wrap(<ManagedTitlesControl mode="managed" />);
    const card = await within(await screen.findByTestId("managed-titles-grid")).findByRole("listitem");
    expect(within(card).getByText("Tags")).toBeTruthy();
    expect(within(card).queryByText("Genres")).toBeNull();
  });

  it("shows every genre, tag and what is missing in the list without a button for more", async () => {
    wrap(<ManagedTitlesControl mode="managed" />);
    const card = await within(await screen.findByTestId("managed-titles-grid")).findByRole("listitem");
    expect(within(card).queryByRole("button", { name: /^Show/ })).toBeNull();
    expect(card.querySelector(".tantalar-explorer__facts")!.textContent).toBe("Series20108.0/10Unmonitored");
    expect(card.querySelector(".tantalar-explorer__status")!.textContent).toBe("Missing Yes95 files");
    expect(within(card).getAllByRole("button", { name: /^Filter Genre/ }).map(button => button.textContent)).toEqual(genres);
    expect(within(card).getByText("Genres")).toBeTruthy();
    expect(within(card).getByText("kids")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Search releases" })).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Filter Genre: Mystery" }));
    await waitFor(() => expect(vi.mocked(api.managedMediaPage).mock.calls.at(-1)?.[0].filters).toEqual({ genres: "Mystery" }));
  });

  it("says what is missing in every tile, and leaves the genres out of small ones", async () => {
    wrap(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    for (const [layout, labels] of [["Two columns", 5], ["Small tiles", 0], ["Medium tiles", 5], ["Large tiles", 5]] as const) {
      fireEvent.click(within(grid).getByRole("button", { name: `${layout} layout` }));
      expect((await within(grid).findByRole("listitem")).querySelector(".tantalar-explorer__status")!.textContent, layout).toBe("Missing Yes95 files");
      expect(within(grid).queryAllByText("Genres"), layout).toHaveLength(labels ? 1 : 0);
      expect(within(grid).queryAllByRole("button", { name: /^Filter Genre/ }), layout).toHaveLength(labels);
      expect(within(grid).queryByRole("button", { name: /^Show/ })).toBeNull();
    }
  });

  it("shows the mark in the table directly after the title, and a dash when it is unknown", async () => {
    vi.mocked(api.managedMediaPage).mockResolvedValue({ items: [item, { ...item, id: "series-2", title: "Clock House", missingEpisodes: undefined }], total: 2, tags: [], facets: {} } as never);
    wrap(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    const cards = await within(grid).findAllByRole("listitem");
    expect(cards.map(card => card.querySelector(".tantalar-explorer__status")!.textContent)).toEqual(["Missing Yes95 files", "95 files"]);
    fireEvent.click(within(grid).getByRole("button", { name: "Details layout" }));
    expect((await within(grid).findAllByRole("columnheader")).slice(1, 4).map(header => header.textContent)).toEqual(["Title", "Missing", "Type"]);
    expect(within(grid).getAllByRole("row").slice(1).map(row => within(row).getAllByRole("cell")[2]!.textContent)).toEqual(["Yes", "—"]);
    expect(within(grid).getByText("Yes").matches('.tantalar-metadata-tag[data-tone="warning"]')).toBe(true);
  });

  it("hides the mark in every view after a person hides its column", async () => {
    wrap(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    await within(grid).findByRole("listitem");
    fireEvent.click(within(grid).getByRole("button", { name: "Customize" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Missing/, hidden: true }));
    for (const layout of ["List", "Two columns", "Small tiles", "Medium tiles", "Large tiles"]) {
      fireEvent.click(within(grid).getByRole("button", { name: `${layout} layout` }));
      expect((await within(grid).findByRole("listitem")).querySelector(".tantalar-explorer__status")!.textContent, layout).toBe("95 files");
    }
    fireEvent.click(within(grid).getByRole("button", { name: "Details layout" }));
    expect(within(grid).queryByRole("columnheader", { name: /^Missing/ })).toBeNull();
  });

  it("filters by what is missing, and sorts by the date added from the newest one with words for each direction", async () => {
    vi.mocked(api.managedMediaPage).mockResolvedValue({ items: [{ ...item, percentComplete: 44, missingCount: 120, addedAt: "2026-03-05T12:00:00.000Z" }, { ...item, id: "series-2", title: "Clock House" }], total: 2, tags: [], facets: {} } as never);
    wrap(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    const asked = () => vi.mocked(api.managedMediaPage).mock.calls.at(-1)![0];
    const choose = async (button: string, item: string) => {
      const target = within(grid).getByRole("button", { name: button });
      if (target.getAttribute("aria-expanded") !== "true") fireEvent.click(target);
      fireEvent.click(await screen.findByRole("menuitem", { name: item, hidden: true }));
    };
    const facts = async () => (await within(grid).findAllByRole("listitem")).map(card => card.querySelector(".tantalar-explorer__facts")!.textContent);
    expect((await facts())[0]).not.toContain("Added");
    await choose("Sort", "Date added");
    await waitFor(() => expect(asked()).toMatchObject({ sort: "addedAt", desc: true, page: 1 }));
    // A title without a recorded addition shows no date.
    await waitFor(async () => expect((await facts()).map(text => /Added .*2026/.test(text!))).toEqual([true, false]));
    await choose("Sort by Date added, newest first", "Oldest first");
    await waitFor(() => expect(asked()).toMatchObject({ sort: "addedAt", desc: false }));
    await choose("Sort by Date added, oldest first", "Missing");
    await waitFor(() => expect(asked()).toMatchObject({ sort: "missingCount", desc: true }));
    await choose("Sort by Missing, most first", "% complete");
    await waitFor(() => expect(asked()).toMatchObject({ sort: "percentComplete", desc: true }));
    await waitFor(async () => expect((await facts())[0]).toContain("44% complete"));
    // The next field starts in its own order again.
    await choose("Sort by % complete, highest first", "Title");
    await waitFor(() => expect(asked()).toMatchObject({ sort: "title", desc: false }));

    fireEvent.click(within(grid).getByRole("button", { name: "Filters" }));
    fireEvent.click(within(grid).getByRole("textbox", { name: "Files and episodes" }));
    fireEvent.click(await screen.findByRole("option", { name: "Missing specials", hidden: true }));
    await waitFor(() => expect(asked().filters).toEqual({ coverage: "missing-specials" }));
    expect(within(grid).getByRole("button", { name: "Remove Files and episodes: Missing specials filter" })).toBeTruthy();
  });

  it("shortens a long list of tags on a tile, and shows the rest in place", async () => {
    const tags = ["kids", "weekend", "restored", "silent", "winter", "live score"];
    vi.spyOn(api, "managedMediaPage").mockResolvedValue({ items: [{ ...item, tags }], total: 1, tags, facets: { genres } } as never);
    wrap(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    expect(await within(grid).findByText("live score")).toBeTruthy();
    fireEvent.click(within(grid).getByRole("button", { name: "Medium tiles layout" }));
    expect(within(grid).queryByText("winter")).toBeNull();
    fireEvent.click(within(grid).getByRole("button", { name: "Show 2 more tags" }));
    for (const tag of tags) expect(within(grid).getByText(tag)).toBeTruthy();
    fireEvent.click(within(grid).getByRole("button", { name: "Show fewer tags" }));
    expect(within(grid).queryByText("winter")).toBeNull();
  });

  it("closes the list of tags when another title takes the place of the tile", async () => {
    const tags = ["kids", "weekend", "restored", "silent", "winter", "live score"];
    const other = { ...item, id: "series-2", title: "Clock House", tags };
    vi.spyOn(api, "managedMediaPage").mockImplementation(async query => ({ items: query.filters.genres ? [other] : [{ ...item, tags }], total: 1, tags, facets: { genres } }) as never);
    wrap(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    await within(grid).findByText("Harbour Lights");
    fireEvent.click(within(grid).getByRole("button", { name: "Medium tiles layout" }));
    fireEvent.click(within(grid).getByRole("button", { name: "Show 2 more tags" }));
    fireEvent.click(within(grid).getByRole("button", { name: "Filter Genre: Comedy" }));
    await within(grid).findByText("Clock House");
    expect(within(grid).getByRole("button", { name: "Show 2 more tags" })).toBeTruthy();
    expect(within(grid).queryByText("winter")).toBeNull();
  });
});
