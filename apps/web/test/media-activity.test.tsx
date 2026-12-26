import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({
  api: {
    history: vi.fn(),
    setResume: vi.fn(),
  },
}));

import { api } from "../src/api";
import { MediaActivityPage } from "../src/pages/MediaActivityPage";

const IN_PROGRESS = {
  fileId: "movie-in-progress",
  title: "A Film With A Long but Useful Title",
  kind: "movie" as const,
  positionMs: 30 * 60_000,
  durationMs: 60 * 60_000,
  completed: false,
  lastWatchedAt: "2026-08-25T12:30:00.000Z",
  artworkUrl: null,
};

const COMPLETED = {
  fileId: "series-completed",
  title: "Completed Series",
  kind: "series" as const,
  positionMs: 59 * 60_000,
  durationMs: 60 * 60_000,
  completed: true,
  lastWatchedAt: "2026-08-24T18:15:00.000Z",
  artworkUrl: "https://image.tmdb.org/t/p/w342/poster.jpg",
};

function renderPage(onWatch = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <MantineProvider defaultColorScheme="dark">
      <QueryClientProvider client={queryClient}>
        <MediaActivityPage onWatch={onWatch} />
      </QueryClientProvider>
    </MantineProvider>,
  );
  return onWatch;
}

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
});

beforeEach(() => {
  vi.mocked(api.history).mockReset();
  vi.mocked(api.setResume).mockReset();
  vi.mocked(api.setResume).mockResolvedValue({
    accepted: true,
    resumePoint: {
      userId: "viewer",
      fileId: COMPLETED.fileId,
      positionMs: 0,
      durationMs: COMPLETED.durationMs,
      updatedAt: "2026-08-25T13:00:00.000Z",
    },
  });
});

afterEach(() => cleanup());

describe("My activity", () => {
  it("shows compact viewer history and routes Resume and Play again", async () => {
    vi.mocked(api.history).mockResolvedValue({ history: [IN_PROGRESS, COMPLETED] });
    const onWatch = renderPage();

    expect(await screen.findByTestId("activity-row-movie-in-progress")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "50% watched" })).toBeTruthy();
    expect(screen.getByTestId("activity-artwork-fallback-movie-in-progress")).toBeTruthy();
    expect(screen.queryByText(/trajectory|correlation/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: `Resume ${IN_PROGRESS.title}` }));
    expect(onWatch).toHaveBeenCalledWith(IN_PROGRESS.fileId);

    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(await screen.findByTestId("activity-row-series-completed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: `Play again ${COMPLETED.title}` }));

    await waitFor(() => {
      expect(api.setResume).toHaveBeenCalledWith(
        COMPLETED.fileId,
        0,
        COMPLETED.durationMs,
        true,
      );
      expect(onWatch).toHaveBeenCalledWith(COMPLETED.fileId);
    });
  });

  it("keeps zero-progress rows out of In progress, as Continue watching does", async () => {
    // A title at "0 sec" must not show Resume.
    // An opened-but-not-played title, or a Play again restart, saves position 0.
    const ZERO = { ...IN_PROGRESS, fileId: "movie-zero", title: "1917", positionMs: 0 };
    vi.mocked(api.history).mockResolvedValue({ history: [ZERO, IN_PROGRESS] });
    renderPage();

    expect(await screen.findByTestId("activity-row-movie-in-progress")).toBeTruthy();
    expect(screen.queryByTestId("activity-row-movie-zero")).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume 1917" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.queryByTestId("activity-row-movie-zero")).toBeNull();
  });

  it("shows the empty state when the only rows have no progress", async () => {
    vi.mocked(api.history).mockResolvedValue({ history: [{ ...IN_PROGRESS, positionMs: 0 }] });
    renderPage();

    expect(await screen.findByRole("heading", { name: "Nothing watched yet" })).toBeTruthy();
  });

  it("shows library proxy artwork from the history response", async () => {
    const proxied = { ...IN_PROGRESS, artworkUrl: "/api/v1/library/movie-in-progress/artwork/poster" };
    vi.mocked(api.history).mockResolvedValue({ history: [proxied] });
    renderPage();

    const artwork = await screen.findByTestId("activity-artwork-movie-in-progress");
    expect(artwork.getAttribute("src")).toBe(`${window.location.origin}/api/v1/library/movie-in-progress/artwork/poster`);
  });

  it("does not load artwork from other hosts or paths", async () => {
    const unsafe = [
      { ...IN_PROGRESS, fileId: "a", artworkUrl: "https://evil.invalid/p.jpg" },
      { ...IN_PROGRESS, fileId: "b", artworkUrl: "http://image.tmdb.org/t/p/w342/p.jpg" },
      { ...IN_PROGRESS, fileId: "c", artworkUrl: "/api/v1/users/me" },
      { ...IN_PROGRESS, fileId: "d", artworkUrl: "javascript:alert(1)" },
    ];
    vi.mocked(api.history).mockResolvedValue({ history: unsafe });
    renderPage();

    for (const entry of unsafe) {
      expect(await screen.findByTestId(`activity-artwork-fallback-${entry.fileId}`)).toBeTruthy();
    }
  });

  it("falls back locally when allowed artwork fails", async () => {
    vi.mocked(api.history).mockResolvedValue({ history: [COMPLETED] });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "History" }));

    const artwork = await screen.findByTestId("activity-artwork-series-completed");
    fireEvent.error(artwork);
    expect(screen.getByTestId("activity-artwork-fallback-series-completed")).toBeTruthy();
  });

  it("shows a truthful empty state", async () => {
    vi.mocked(api.history).mockResolvedValue({ history: [] });
    renderPage();

    expect(await screen.findByRole("heading", { name: "Nothing watched yet" })).toBeTruthy();
  });

  it("shows a retryable error without exposing an admin activity view", async () => {
    vi.mocked(api.history)
      .mockRejectedValueOnce(new Error("History is unavailable"))
      .mockResolvedValueOnce({ history: [] });
    renderPage();

    expect(await screen.findByText("History is unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Nothing watched yet" })).toBeTruthy();
    expect(screen.queryByText(/activity & trajectory/i)).toBeNull();
  });
});
