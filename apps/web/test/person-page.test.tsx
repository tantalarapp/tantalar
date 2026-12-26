import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({ api: { person: vi.fn() } }));

import { api, type LibraryItem } from "../src/api";
import { PersonPage } from "../src/media/PersonPage";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });

const film = (n: number): LibraryItem => ({ fileId: `f${n}`, itemKey: `movie-${n}`, kind: "movie", libraryId: "l", title: `Film ${n}`, year: 2000 + n });
const show: LibraryItem = { fileId: "s1", metadataFileId: "managed", itemKey: "series-1:S01E01", kind: "series", libraryId: "l", title: "Foundation", episodeCount: 28 };

function renderPage(onWatch = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><PersonPage name="Lee Pace" onWatch={onWatch} /></QueryClientProvider></MantineProvider>);
  return onWatch;
}

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("person page", () => {
  it("lists credited films and shows, then reveals the next page", async () => {
    vi.mocked(api.person)
      .mockResolvedValueOnce({ items: [show, film(2)], total: 3, pageSize: 2, collections: [], continueWatching: [] })
      .mockResolvedValueOnce({ items: [film(1)], total: 3, pageSize: 2, collections: [], continueWatching: [] });
    const onWatch = renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: "Lee Pace" })).toBeTruthy();
    expect((await screen.findByTestId("person-count")).textContent).toBe("3 titles in your library");
    const list = screen.getByRole("list", { name: "Titles with Lee Pace" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("Series · 28 episodes")).toBeTruthy();
    // The portrait comes from the first credited title, through this server.
    expect(document.querySelector(".tantalar-person__header img")?.getAttribute("src")).toBe("/api/v1/library/managed/headshot?name=Lee%20Pace");
    fireEvent.click(screen.getByRole("button", { name: "Show more (1 left)" }));
    expect(await within(list).findByText("Film 1")).toBeTruthy();
    expect(api.person).toHaveBeenLastCalledWith("Lee Pace", 2, expect.anything());
    expect(screen.queryByRole("button", { name: /^Show more/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Play Film 2" }));
    expect(onWatch).toHaveBeenCalledWith("f2", true);
  });

  it("says so when no title credits the person", async () => {
    vi.mocked(api.person).mockResolvedValue({ items: [], total: 0, pageSize: 60, collections: [], continueWatching: [] });
    renderPage();
    expect(await screen.findByText("No films or shows in your library credit Lee Pace.")).toBeTruthy();
    expect(screen.getByTestId("person-count").textContent).toBe("0 titles in your library");
  });

  it("shows an error with retry", async () => {
    vi.mocked(api.person).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ items: [film(1)], total: 1, pageSize: 60, collections: [], continueWatching: [] });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("1 title in your library")).toBeTruthy();
  });
});
