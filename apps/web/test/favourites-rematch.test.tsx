import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({ api: { uiPreferences: vi.fn(), saveUiPreferences: vi.fn(), lookupLibrary: vi.fn() } }));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));

import { api, type LibraryItem } from "../src/api";
import { MediaListsProvider } from "../src/media/MediaLists";
import { applyFavouritesOp, EMPTY_FAVOURITES, FAVOURITES_KEY, favouriteKey } from "../src/media/lists";
import { FavouritesPage } from "../src/pages/MediaListsPages";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

// A scan catalogues a file as `existing:<hash>`. A later match writes a new itemKey on the
// same catalog row (catalog-identification.ts: update media_catalog set itemKey where fileId).
describe("a favourite whose title gets its match later", () => {
  const fileId = "existing:0f3c2d6a9b1e4c55";
  const before: LibraryItem = { fileId, itemKey: fileId, kind: "movie", libraryId: "l1", title: "Heat" };
  const after: LibraryItem = { ...before, itemKey: "movie-0193f2f0-7d1c-7a52-9a42-3d4b8f0f2a11", title: "Heat", year: 1995 };

  it("still counts as a favourite and can be removed", async () => {
    let saved: Record<string, unknown> = { [FAVOURITES_KEY]: applyFavouritesOp(EMPTY_FAVOURITES, { type: "add", item: before }).doc };
    expect((saved[FAVOURITES_KEY] as { items: unknown[] }).items).toHaveLength(1);
    vi.mocked(api.uiPreferences).mockImplementation(async () => ({ preferences: structuredClone(saved) }) as never);
    vi.mocked(api.saveUiPreferences).mockImplementation(async (_user: string, preferences: Record<string, unknown>) => {
      saved = { ...saved, ...structuredClone(preferences) };
      return { saved: true } as never;
    });
    // The server lookup: by file ID, and by the current title key.
    vi.mocked(api.lookupLibrary).mockImplementation(async ({ files = [], keys = [] }) =>
      ({ items: files.includes(after.fileId) || keys.includes(favouriteKey(after)) ? [after] : [], collections: [], continueWatching: [] }) as never);

    render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MediaListsProvider userId="u1"><FavouritesPage onWatch={() => {}} /></MediaListsProvider>
    </QueryClientProvider></MantineProvider>);

    // The page lists the title from the saved entry.
    await screen.findByTestId(`favourite-${fileId}`);
    const heart = screen.getAllByRole("button", { name: /favourites?/i })[0]!;
    const pressed = heart.getAttribute("aria-pressed"), label = heart.getAttribute("aria-label");
    fireEvent.click(heart);
    await waitFor(() => expect(vi.mocked(api.saveUiPreferences)).toHaveBeenCalled());
    const items = (saved[FAVOURITES_KEY] as { items: Array<{ key: string }> }).items;
    expect({ pressed, label, savedAfterClick: items.map((item) => item.key) }).toEqual({ pressed: "true", label: expect.stringMatching(/remove|heat/i), savedAfterClick: [] });
  });
});
