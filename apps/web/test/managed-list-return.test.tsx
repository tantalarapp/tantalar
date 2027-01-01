/** The way back from a managed title: what the history entry of the title keeps, and the question about unsaved edits. */
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type ManagedMediaDetail } from "../src/api";
import { CollectionUserContext } from "../src/admin/collection-user-context";
import { trackManagedList, useManagedListPlace, useManagedListReturn } from "../src/shell/managed-list-return";
import { ManagedTitlePage } from "../src/shell/ManagedTitlePage";
import { summaryOf } from "./managed-title-answers";

const LIST = "#/admin/media/managed";
const TITLE = `${LIST}/movie/movie%2F1`;
const RELEASES = "#/admin/media/releases/movie/movie%2F1";
// `coverage` is a filter that the module does not know.
const query = { search: "night", sort: "year", desc: true, page: 3, pageSize: 50, filters: { kind: "movie", coverage: "partial" } };

/** One navigation, as the app follows it. */
const go = (hash: string, state: unknown = null) => {
  const oldURL = window.location.href;
  window.history.pushState(state, "", hash);
  trackManagedList(oldURL);
};
const as = (user: string) => ({ wrapper: ({ children }: { children: React.ReactNode }) => <CollectionUserContext.Provider value={user}>{children}</CollectionUserContext.Provider> });
const placeFor = (user: string) => renderHook(() => useManagedListPlace(), as(user)).result.current;
const showList = (user = "ann") => renderHook(() => useManagedListReturn(undefined, query, true, true), as(user)).unmount();

beforeEach(() => { vi.spyOn(window, "scrollTo").mockImplementation(() => {}); go("#/admin"); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("keeps the whole query through the title and its release search", () => {
  go(LIST);
  showList();
  go(TITLE);
  go(RELEASES);
  go(LIST);
  expect(placeFor("ann")).toMatchObject({ query, title: "movie/movie%2F1" });
  // Another account in the same tab starts at the beginning.
  expect(placeFor("ben")).toBeUndefined();
});

it("keeps the place in the history entry of the title, for a visit to another page and back", () => {
  go(LIST);
  showList();
  go(TITLE);
  const entry = window.history.state;
  go("#/admin");
  go(TITLE, entry);
  go(LIST);
  expect(placeFor("ann")?.query).toEqual(query);
});

it("starts the list at its beginning after a direct link or from another page", () => {
  go(LIST);
  showList();
  go("#/admin");
  go(TITLE);
  expect(window.history.state).toBeNull();
  go(LIST);
  expect(placeFor("ann")).toBeUndefined();
  go("#/admin");
  go(LIST);
  expect(placeFor("ann")).toBeUndefined();
  // A search can lead from one title to another, which the list did not open.
  showList();
  go(TITLE);
  go(`${LIST}/series/other`);
  go(LIST);
  expect(placeFor("ann")).toBeUndefined();
});

it("asks before it discards edits, and leaves a click for a new tab alone", async () => {
  const detail = { item: { id: "movie-1", kind: "movie", title: "Night Signal", monitored: true, episodes: [] }, files: [] } as unknown as ManagedMediaDetail;
  vi.spyOn(api, "managedMediaSummary").mockResolvedValue(summaryOf(detail));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  let finish = () => {};
  vi.spyOn(api, "updateManagedMedia").mockImplementation(() => new Promise((_, reject) => { finish = () => reject(new Error("The server is offline.")); }));
  window.history.replaceState(null, "", `${LIST}/movie/movie-1`);
  render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ManagedTitlePage kind="movie" id="movie-1" /></QueryClientProvider></MantineProvider>);
  const title = await screen.findByRole("textbox", { name: "Title" });
  const back = screen.getByRole("link", { name: "Back to list" });
  expect(back.getAttribute("href")).toBe(LIST);
  const click = (init = {}) => { const event = createEvent.click(back, init); fireEvent(back, event); return event.defaultPrevented; };
  const question = () => screen.queryByRole("dialog", { name: "Discard unsaved changes?" });
  fireEvent.change(title, { target: { value: "Night Signals" } });
  expect(click({ ctrlKey: true })).toBe(false);
  expect(question()).toBeNull();

  expect(click()).toBe(true);
  fireEvent.click(within(question()!).getByRole("button", { name: "Keep editing" }));
  await waitFor(() => expect(question()).toBeNull());
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Title" }).value).toBe("Night Signals");

  // A save that runs keeps the page, so its error is not lost.
  fireEvent.click(screen.getAllByRole("button", { name: "Save changes" })[0]!);
  expect(click()).toBe(true);
  expect(question()).toBeNull();
  await act(async () => finish());
  expect(screen.getAllByText("The server is offline.").length).toBeGreaterThan(0);

  click();
  fireEvent.click(within(question()!).getByRole("button", { name: "Discard changes" }));
  expect(window.location.hash).toBe(LIST);
});
