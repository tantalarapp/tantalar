/** The History section of a title: how the title was added, what changed later, and what no record tells. */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TitleHistory, TitleHistoryEntry } from "@tantalar/contracts";
import { api } from "../src/api";
import { episodeRanges, ManagedTitleHistory } from "../src/shell/ManagedTitleHistory";

const entry = (type: TitleHistoryEntry["type"], at: string, more: Partial<TitleHistoryEntry> = {}): TitleHistoryEntry => ({ id: `${type}:${at}`, type, at, count: 1, ...more });
const history = (more: Partial<TitleHistory> = {}): TitleHistory => ({ added: null, entries: [], total: more.entries?.length ?? 0, oldestAt: null, ...more });
const mount = (active = true) => render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient()}><ManagedTitleHistory kind="series" id="series-harbour" active={active} /></QueryClientProvider></MantineProvider>);
const added = (more: Partial<TitleHistoryEntry>) => history({ added: entry("added", "2026-03-02T09:14:00", more), oldestAt: "2026-03-02T09:14:00" });

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("the history of a title", () => {
  it.each([
    [added({ by: "robin", source: "person" }), /^Added on .*2026.* by robin$/, null],
    [added({ source: "film-list", listName: "Night films" }), /^Added on .* by the film list Night films$/, null],
    [added({ source: "library-scan" }), /^Added on .* by a library scan$/, null],
    [added({}), /^Added on .*2026/, "There is no record of who or what added it."],
    [history({ oldestAt: "2026-04-01T10:00:00" }), /^Date added not recorded$/, /^The oldest record of this title is from .*2026/],
    [history(), /^Date added not recorded$/, "There are no records of this title yet. New changes will show here."],
  ])("says how the title was added, or that no record tells (%#)", async (answer, fact, note) => {
    vi.spyOn(api, "managedHistory").mockResolvedValue(answer);
    mount();
    expect(await screen.findByText(fact)).toBeTruthy();
    if (note) expect(screen.getByText(note)).toBeTruthy(); else expect(screen.queryByText(/no record/i)).toBeNull();
    expect(screen.queryByText(/^No later changes are recorded\./) !== null).toBe(answer.oldestAt !== null);
    expect(screen.getByText(/outside Tantalar have no entry\.$/)).toBeTruthy();
  });

  it("puts the changes under their day, with old and new values", async () => {
    vi.spyOn(api, "managedHistory").mockResolvedValue(history({ entries: [
      entry("settings", "2026-03-05T12:00:00", { by: "robin", changes: [{ field: "monitorMode", from: "none", to: "future" }, { field: "destinationLibraryId", from: null, to: "Shows" }, { field: "overview" }] }),
      entry("settings", "2026-03-05T11:00:00"),
      entry("file-found", "2026-03-04T10:08:00", { from: "2026-03-04T10:00:00", count: 3, library: "Shows", episodes: ["S01E01", "S01E02", "S01E03"] }),
      entry("import-failed", "2026-03-04T09:00:00", { reason: "The disk is full." }),
    ] }));
    mount();
    await screen.findByText("3 settings changed");
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(2);
    const [first, second, third, fourth] = screen.getAllByRole("listitem").map(item => item.textContent!);
    expect(first).toContain("Monitoring: None → Future episodes");
    expect(first).toContain("Destination library: Not set → Shows");
    expect(first).toContain("Overview");
    expect(first).toContain("By robin");
    expect(second).toContain("The record does not say which values changed.");
    expect(third).toMatch(/3 files found in Shows.*S01E01 to S01E03 · from .* to /);
    expect(fourth).toContain("The disk is full.");
  });

  it("asks for older entries, and keeps the shown ones while they load", async () => {
    const all = Array.from({ length: 70 }, (_, index) => entry("metadata", new Date(Date.UTC(2026, 2, 5, 12, 0) - index * 60_000).toISOString()));
    const read = vi.spyOn(api, "managedHistory").mockImplementation(async (_kind, _id, limit) => history({ entries: all.slice(0, limit), total: 70 }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Show 20 older" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(50);
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(70));
    expect(screen.queryByRole("button", { name: /older/ })).toBeNull();
    expect(read.mock.calls.map(call => call[2])).toEqual([50, 100]);
  });

  it("asks for nothing before it opens, and tries again after a failure", async () => {
    const read = vi.spyOn(api, "managedHistory").mockRejectedValueOnce(new Error("The server is busy.")).mockResolvedValue(added({ by: "robin", source: "person" }));
    mount(false);
    expect(read).not.toHaveBeenCalled();
    cleanup();
    mount();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The server is busy.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/^Added on .* by robin$/)).toBeTruthy();
  });

  it("writes consecutive episodes as a range", () => {
    expect(episodeRanges(["S01E01", "S01E02", "S01E04", "S02E01-E02", "S02E03"])).toBe("S01E01 to S01E02, S01E04, S02E01-E02 to S02E03");
    expect(episodeRanges(["S01E01", "S01E03", "S01E05", "S01E07", "S01E09", "S01E10"])).toBe("S01E01, S01E03, S01E05, S01E07 and 2 more");
  });
});
