import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({
  api: { home: vi.fn(), homeDiscovery: vi.fn() },
}));

import { api, type LibraryItem } from "../src/api";
import { HOLD_MS } from "../src/media/card-highlight";
import { HomePage, PosterCard } from "../src/pages/ProductPages";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}) });

const MOVIE: LibraryItem = { fileId: "movie", itemKey: "movie-1", kind: "movie", libraryId: "l1", title: "The Last Orbiter", year: 2026 };

function renderUi(node: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MantineProvider env="test"><QueryClientProvider client={client}>{node}</QueryClientProvider></MantineProvider>);
}

const touch = { pointerType: "touch", pointerId: 1, button: 0, clientX: 40, clientY: 40 };
const hold = () => act(() => { vi.advanceTimersByTime(HOLD_MS + 10); });
const cardOf = (el: HTMLElement) => el.closest("article")!;

beforeEach(() => {
  vi.mocked(api.home).mockResolvedValue({
    items: [MOVIE], collections: [],
    continueWatching: [{ fileId: "movie", positionMs: 30 * 60_000, durationMs: 90 * 60_000 }],
  });
  vi.mocked(api.homeDiscovery).mockResolvedValue({ shelves: [], items: [MOVIE], totals: { movie: 1, series: 0 } });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

describe("Touch highlight on Media cards", () => {
  it("highlights Continue watching on press and hold without playing, and a tap outside clears it", async () => {
    const onWatch = vi.fn();
    renderUi(<HomePage onWatch={onWatch} />);
    const open = await screen.findByTestId("continue-movie");
    vi.useFakeTimers();
    const card = cardOf(open);
    expect(card.hasAttribute("data-highlighted")).toBe(false);

    fireEvent.pointerDown(open, touch);
    hold();
    expect(card.hasAttribute("data-highlighted")).toBe(true);
    fireEvent.pointerUp(open, touch);
    fireEvent.click(open, { detail: 1 });
    expect(onWatch).not.toHaveBeenCalled();

    // The pencil is reachable while the card is highlighted.
    expect(card.querySelector(".tantalar-media-card__menu")).toBeTruthy();

    fireEvent.pointerDown(document.body, touch);
    expect(card.hasAttribute("data-highlighted")).toBe(false);
  });

  it("keeps keyboard activation when a long press ends without a click", async () => {
    const onWatch = vi.fn();
    renderUi(<HomePage onWatch={onWatch} />);
    const open = await screen.findByTestId("continue-movie");
    vi.useFakeTimers();
    fireEvent.pointerDown(open, touch);
    hold();
    fireEvent.pointerUp(open, touch);
    fireEvent.click(open, { detail: 0 });
    expect(onWatch).toHaveBeenCalledTimes(1);
  });

  it("keeps one-tap play and lets a scroll gesture pass without a highlight", async () => {
    const onWatch = vi.fn();
    renderUi(<HomePage onWatch={onWatch} />);
    const open = await screen.findByTestId("continue-movie");
    vi.useFakeTimers();
    const card = cardOf(open);

    fireEvent.pointerDown(open, touch);
    fireEvent.pointerUp(open, touch);
    fireEvent.click(open, { detail: 1 });
    expect(onWatch).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(open, touch);
    fireEvent.pointerMove(open, { ...touch, clientX: 120 });
    hold();
    expect(card.hasAttribute("data-highlighted")).toBe(false);

    fireEvent.pointerDown(open, touch);
    fireEvent.pointerCancel(open, touch);
    hold();
    expect(card.hasAttribute("data-highlighted")).toBe(false);
  });

  it("does not open the poster's title page after a long press, and mouse presses never highlight", () => {
    vi.useFakeTimers();
    renderUi(<PosterCard item={MOVIE} testId="poster" onPlay={() => {}} />);
    const link = screen.getByTestId("poster");
    const card = cardOf(link);

    fireEvent.pointerDown(link, { ...touch, pointerType: "mouse" });
    hold();
    expect(card.hasAttribute("data-highlighted")).toBe(false);

    fireEvent.pointerDown(link, touch);
    hold();
    expect(card.hasAttribute("data-highlighted")).toBe(true);
    expect(fireEvent.contextMenu(link)).toBe(false);
    fireEvent.pointerUp(link, touch);
    const navigations = vi.fn();
    window.addEventListener("hashchange", navigations);
    fireEvent.click(link, { detail: 1 });
    expect(navigations).not.toHaveBeenCalled();
    // The next tap opens the title page as before.
    fireEvent.pointerDown(link, touch);
    fireEvent.pointerUp(link, touch);
    fireEvent.click(link, { detail: 1 });
    expect(navigations).toHaveBeenCalledTimes(1);
    window.removeEventListener("hashchange", navigations);
  });
});
