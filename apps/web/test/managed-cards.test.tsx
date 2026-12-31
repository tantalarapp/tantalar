import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type ManagedMediaItem } from "../src/api";
import { ManagedTitlesControl } from "../src/shell/OperationsViews";
import { TitleAvailability } from "../src/shell/TitleAvailability";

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

describe("Managed titles cards", () => {
  const genres = ["Animation", "Comedy", "Family", "Drama", "Mystery"];
  const item = {
    id: "series-1", kind: "series", title: "Harbour Lights", year: 2010, monitored: false, acquisitionState: "unmonitored", qualityProfile: "hd", localFileCount: 95, fileQualities: ["1080p"],
    missingEpisodes: { aired: 217, episodes: 120, specials: 0, undated: 0 }, tags: ["kids", "weekend"], metadataSnapshot: { rating: 8, voteCount: 10, actors: ["Sam Lee"], directors: [], genres },
  } as unknown as ManagedMediaItem;
  beforeEach(() => { vi.spyOn(api, "managedMediaPage").mockResolvedValue({ items: [item], total: 1, tags: ["kids"], facets: { genres } } as never); });

  it("shows every genre, tag and the missing episodes in the list without a button for more", async () => {
    wrap(<ManagedTitlesControl mode="managed" />);
    const card = await within(await screen.findByTestId("managed-titles-grid")).findByRole("listitem");
    expect(within(card).queryByRole("button", { name: /^Show/ })).toBeNull();
    expect(card.querySelector(".tantalar-explorer__facts")!.textContent).toBe("Series20108.0/10Unmonitored");
    expect(card.querySelector(".tantalar-explorer__status")!.textContent).toBe("95 files · 120 episodes missing");
    expect(within(card).getAllByRole("button", { name: /^Filter Genre/ }).map(button => button.textContent)).toEqual(genres);
    expect(within(card).getByText("kids")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Search releases" })).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Filter Genre: Mystery" }));
    await waitFor(() => expect(vi.mocked(api.managedMediaPage).mock.calls.at(-1)?.[0].filters).toEqual({ genres: "Mystery" }));
  });

  it("keeps the missing episodes in every tile, and leaves the genres out of small ones", async () => {
    wrap(<ManagedTitlesControl mode="managed" />);
    const grid = await screen.findByTestId("managed-titles-grid");
    for (const [layout, labels] of [["Two columns", 5], ["Small tiles", 0], ["Medium tiles", 5], ["Large tiles", 5]] as const) {
      fireEvent.click(within(grid).getByRole("button", { name: `${layout} layout` }));
      expect(await within(grid).findByText("120 episodes missing"), layout).toBeTruthy();
      expect(within(grid).queryAllByRole("button", { name: /^Filter Genre/ }), layout).toHaveLength(labels);
      expect(within(grid).queryByRole("button", { name: /^Show/ })).toBeNull();
    }
  });
});
