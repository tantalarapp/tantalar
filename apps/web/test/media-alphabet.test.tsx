import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AlphabetIndex } from "../src/media/AlphabetIndex";
import * as artwork from "../src/components/MovieMetadata";
import { CatalogPage, clearCatalogQueries } from "../src/pages/ProductPages";
import { api, type LibraryItem } from "../src/api";
import type { ExplorerQuery } from "../src/admin/DenseGrid";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
  matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
}) });

/** Every IntersectionObserver the page creates, so a test can bring a sentinel into view. */
const observers: Array<{ callback: IntersectionObserverCallback; targets: Element[]; live: boolean }> = [];
class FakeObserver {
  record: (typeof observers)[number];
  constructor(callback: IntersectionObserverCallback) {
    this.record = { callback, targets: [], live: true };
    observers.push(this.record);
  }
  observe(target: Element) { this.record.targets.push(target); }
  unobserve() {}
  disconnect() { this.record.live = false; }
  takeRecords() { return []; }
}
const reach = (edge: "before" | "after") => act(() => {
  for (const observer of observers.filter(candidate => candidate.live)) {
    const target = observer.targets.find(node => (node as HTMLElement).dataset.edge === edge);
    if (target) observer.callback([{ isIntersecting: true, target } as unknown as IntersectionObserverEntry], observer as never);
  }
});

const watch = () => {};
const scrolled: string[] = [];
beforeEach(() => {
  observers.length = 0;
  scrolled.length = 0;
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push((this as HTMLElement).dataset.index ?? this.tagName); };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); clearCatalogQueries(); document.querySelector(".mantine-AppShell-header")?.remove(); });

// 624 titles in title order: 24 for # and for each letter except Q.
const LETTERS = [..."#ABCDEFGHIJKLMNOPRSTUVWXYZ"];
const TITLES = LETTERS.flatMap(letter => Array.from({ length: 24 }, (_, n) => `${letter === "#" ? "1" : letter} title ${String(n).padStart(2, "0")}`));
const INITIALS = Object.fromEntries(LETTERS.map((letter, i) => [letter, i * 24]));
const offsetOf = (letter: string) => INITIALS[letter]!;
const movie = (n: number): LibraryItem => ({ fileId: `f${n}`, itemKey: `movie-${n}`, kind: "movie", libraryId: "l1", title: TITLES[n]! });

/** The server sorts, filters and pages; it also names where each initial starts. */
function mockBrowse() {
  return vi.spyOn(api, "browsePage").mockImplementation(async (query: ExplorerQuery) => {
    const start = (query.page - 1) * query.pageSize;
    const titleOrder = query.sort === "" || query.sort === "title";
    return {
      items: Array.from({ length: Math.max(0, Math.min(query.pageSize, TITLES.length - start)) }, (_, i) => movie(start + i)),
      total: TITLES.length, collections: [], continueWatching: [],
      index: { initials: titleOrder ? INITIALS : {} },
    };
  });
}
const renderCatalog = (kindFilter: LibraryItem["kind"], heading: string) => render(
  <MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CatalogPage heading={heading} kindFilter={kindFilter} onWatch={() => {}} />
  </QueryClientProvider></MantineProvider>,
);
const lastQuery = (browse: ReturnType<typeof mockBrowse>) => browse.mock.calls.at(-1)![0];
const row = (offset: number) => document.querySelector<HTMLElement>(`[data-index="${offset}"]`);
const rowCount = () => document.querySelectorAll("[data-index]").length;

it("jumps inside the full result without filtering it and then scrolls both ways", { timeout: 30_000 }, async () => {
  const browse = mockBrowse();
  renderCatalog("movie", "Movies");
  const index = screen.getByRole("toolbar", { name: "Movies by first letter" });
  expect(within(index).getAllByRole("button").map(button => button.textContent)).toEqual(["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"]);
  await waitFor(() => expect(row(0)).not.toBeNull());
  expect(screen.getByTestId("catalog-count").textContent).toBe(`${TITLES.length} titles`);
  // Q has no titles.
  expect(within(index).getByRole("button", { name: "Titles starting with Q" }).getAttribute("aria-disabled")).toBe("true");

  fireEvent.click(within(index).getByRole("button", { name: "Titles starting with M" }));
  const m = offsetOf("M");
  await waitFor(() => expect(row(m)?.textContent).toContain("M title 00"));
  expect(lastQuery(browse)).toMatchObject({ page: Math.floor(m / 60) + 1, pageSize: 60, filters: { kind: "movie" } });
  expect(scrolled).toContain(String(m));
  expect(screen.getByTestId("catalog-count").textContent).toBe(`${TITLES.length} titles`);
  expect(within(index).getByRole("button", { name: "Titles starting with M" }).getAttribute("aria-current")).toBe("true");
  expect(screen.getByText("Showing titles starting with M").getAttribute("role")).toBe("status");

  // Rows above the jump load when the reader scrolls up, and rows below when they scroll down.
  reach("before");
  await waitFor(() => expect(row(m - 1)?.textContent).toContain("L title 23"));
  reach("after");
  await waitFor(() => expect(row(360)).not.toBeNull());
  expect(rowCount()).toBe(180);

  // A jump back to a loaded letter needs no request.
  const calls = browse.mock.calls.length;
  fireEvent.click(within(index).getByRole("button", { name: "Titles starting with L" }));
  await waitFor(() => expect(scrolled.at(-1)).toBe(String(offsetOf("L"))));
  expect(browse.mock.calls.length).toBe(calls);
});

it("ignores an earlier letter request when it finishes after a second jump", async () => {
  const browse = mockBrowse();
  renderCatalog("movie", "Movies");
  await waitFor(() => expect(row(0)).not.toBeNull());
  const original = browse.getMockImplementation()!;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  browse.mockImplementationOnce(async (...args) => { await pending; return original(...args); });
  const index = screen.getByRole("toolbar", { name: "Movies by first letter" });
  fireEvent.click(within(index).getByRole("button", { name: "Titles starting with M" }));
  fireEvent.click(within(index).getByRole("button", { name: "Titles starting with A" }));
  await act(async () => { finish(); await pending; });
  expect(scrolled.at(-1)).toBe(String(offsetOf("A")));
});

it("keeps at most six pages in the page while scrolling down", async () => {
  mockBrowse();
  renderCatalog("movie", "Movies");
  await waitFor(() => expect(row(0)).not.toBeNull());
  for (let page = 2; page <= 8; page++) {
    reach("after");
    await waitFor(() => expect(row(page * 60 - 1)).not.toBeNull());
  }
  expect(rowCount()).toBe(360);
  expect(row(0)).toBeNull();
  expect(row(120)).not.toBeNull();
}, 30_000);

it("draws a poster again only when its own title changed", async () => {
  mockBrowse();
  const drawn = vi.spyOn(artwork, "MediaArtwork");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><CatalogPage heading="Movies" kindFilter="movie" onWatch={watch} /></QueryClientProvider></MantineProvider>);
  await waitFor(() => expect(row(0)).not.toBeNull());
  const draws = async (action: () => void, done: () => void) => {
    drawn.mockClear();
    action();
    await waitFor(done);
    return drawn.mock.calls.length;
  };
  const field = screen.getByPlaceholderText<HTMLInputElement>("Search");
  // Neither a letter in the search field nor the next page draws the posters on screen again.
  expect(await draws(() => fireEvent.change(field, { target: { value: "s" } }), () => expect(field.value).toBe("s"))).toBe(0);
  fireEvent.change(field, { target: { value: "" } });
  const first = row(0)!;
  expect(await draws(() => reach("after"), () => expect(row(119)).not.toBeNull())).toBe(60);
  // The window moves: the first page leaves, and the cards of the other pages stay.
  for (let page = 3; page <= 6; page++) { reach("after"); await waitFor(() => expect(row(page * 60 - 1)).not.toBeNull()); }
  const kept = row(200)!;
  expect(await draws(() => reach("after"), () => expect(row(419)).not.toBeNull())).toBe(60);
  expect(first.isConnected).toBe(false);
  expect(row(200)).toBe(kept);
  expect(row(60)!.style.gridColumnStart).toBe("");
  // A title that changed is drawn again, and only that one.
  const key = client.getQueryCache().getAll().map(query => query.queryKey).find(key => key.includes("page") && key[key.indexOf("page") + 1] === 4)!;
  expect(await draws(() => act(() => { client.setQueryData(key, (page: { items: LibraryItem[] }) => ({ ...page, items: page.items.map(item => item.fileId === "f200" ? { ...item, title: "A new name" } : item) })); }),
    () => expect(row(200)!.textContent).toContain("A new name"))).toBe(1);
  expect(row(200)).toBe(kept);
  // So are a watched mark, a version badge and a poster.
  const change = (values: Partial<LibraryItem>) => act(() => { client.setQueryData(key, (page: { items: LibraryItem[] }) => ({ ...page, items: page.items.map(item => item.fileId === "f200" ? { ...item, ...values } : item) })); });
  expect(await draws(() => change({ watched: true }), () => expect(row(200)!.textContent).toContain("Watched"))).toBe(1);
  expect(await draws(() => change({ watched: false }), () => expect(row(200)!.textContent).not.toContain("Watched"))).toBe(1);
  expect(await draws(() => change({ versionId: "directors-cut", versionName: "Director's Cut" } as Partial<LibraryItem>), () => expect(row(200)!.textContent).toContain("Director's Cut"))).toBe(1);
  expect(await draws(() => change({ artworkUrl: "/new-poster.jpg" }), () => expect(row(200)!.querySelector("img")!.getAttribute("src")).toContain("/new-poster.jpg"))).toBe(1);
}, 30_000);

it("disables stale offsets while a search interrupts a jump and tracks letters after clearing it", async () => {
  const browse = mockBrowse();
  renderCatalog("movie", "Movies");
  await waitFor(() => expect(row(0)).not.toBeNull());
  const index = screen.getByRole("toolbar", { name: "Movies by first letter" });
  const button = (letter: string) => within(index).getByRole("button", { name: "Titles starting with " + letter });
  const original = browse.getMockImplementation()!;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  browse.mockImplementation(async (...args) => { await pending; return original(...args); });
  fireEvent.click(button("Z"));
  const search = screen.getByRole("textbox", { name: "Filter Movies" });
  fireEvent.change(search, { target: { value: "title" } });
  await waitFor(() => expect(lastQuery(browse).search).toBe("title"));
  expect(button("Z").getAttribute("aria-disabled")).toBe("true");
  fireEvent.change(search, { target: { value: "" } });
  await act(async () => { finish(); await pending; });
  await waitFor(() => expect(button("Z").hasAttribute("aria-disabled")).toBe(false));
  for (const node of document.querySelectorAll<HTMLElement>("[data-index]")) {
    node.getBoundingClientRect = () => new DOMRect(0, Number(node.dataset.index) * 200, 100, 200);
  }
  fireEvent.scroll(window);
  await waitFor(() => expect(index.querySelector("[aria-current]")?.textContent).toBe("#"));
});

it("keeps search, and disables letters when the sort is not by title", async () => {
  const browse = mockBrowse();
  renderCatalog("movie", "Movies");
  await waitFor(() => expect(row(0)).not.toBeNull());
  fireEvent.change(screen.getByRole("textbox", { name: "Filter Movies" }), { target: { value: "title" } });
  await waitFor(() => expect(lastQuery(browse)).toMatchObject({ search: "title", page: 1 }));
  const index = screen.getByRole("toolbar", { name: "Movies by first letter" });
  fireEvent.click(within(index).getByRole("button", { name: "Titles starting with T" }));
  await waitFor(() => expect(lastQuery(browse)).toMatchObject({ search: "title", page: Math.floor(offsetOf("T") / 60) + 1 }));
  expect(lastQuery(browse).filters).toEqual({ kind: "movie" });

  fireEvent.click(screen.getByRole("button", { name: "Sort" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Year" }));
  await waitFor(() => expect(lastQuery(browse)).toMatchObject({ sort: "year", search: "title" }));
  await waitFor(() => expect(within(index).getAllByRole("button").every(button => button.getAttribute("aria-disabled") === "true")).toBe(true));
  expect(index.getAttribute("title")).toBe("Sort by title to jump to a letter.");
});

it("marks the letter of the first row below the header and returns there after a visit", async () => {
  const browse = mockBrowse();
  const header = document.createElement("header");
  header.className = "mantine-AppShell-header";
  header.getBoundingClientRect = () => new DOMRect(0, 0, 1440, 64);
  document.body.append(header);
  const first = renderCatalog("movie", "Movies");
  const index = screen.getByRole("toolbar", { name: "Movies by first letter" });
  await waitFor(() => expect(row(0)).not.toBeNull());
  fireEvent.click(within(index).getByRole("button", { name: "Titles starting with M" }));
  const m = offsetOf("M");
  await waitFor(() => expect(row(m)).not.toBeNull());
  // One line of five L tiles ends `lBottom` px from the top of the window; the M tiles are below it.
  let lBottom = 60;
  for (const node of document.querySelectorAll<HTMLElement>("[data-index]")) {
    const offset = Number(node.dataset.index);
    node.getBoundingClientRect = () => {
      const bottom = offset < m - 5 ? -200 : offset < m ? lBottom : lBottom + 320;
      return new DOMRect(0, bottom - 300, 200, 300);
    };
  }
  const marked = async () => {
    await act(async () => { window.dispatchEvent(new Event("scroll")); await new Promise(resolve => requestAnimationFrame(resolve)); });
    return [...index.querySelectorAll("[aria-current]")].map(button => button.textContent);
  };
  // The first M shares a line with the last L. Keep the requested letter.
  const previous = row(m - 1)!;
  const previousRect = previous.getBoundingClientRect;
  previous.getBoundingClientRect = row(m)!.getBoundingClientRect;
  expect(await marked()).toEqual(["M"]);
  previous.getBoundingClientRect = previousRect;
  // With the L line clearly below the 64px header, it is the current letter.
  lBottom = 120;
  expect(await marked()).toEqual(["L"]);
  // With only 4px of it showing under the header, M is current, as after a jump to M.
  lBottom = 68;
  expect(await marked()).toEqual(["M"]);

  first.unmount();
  browse.mockClear();
  renderCatalog("movie", "Movies");
  await waitFor(() => expect(row(m)).not.toBeNull());
  expect(browse.mock.calls[0]![0].page).toBe(Math.floor(m / 60) + 1);
  expect(scrolled.at(-1)).toBe(String(m));
});

it("is one tab stop that arrow, Home, End and letter keys move through", async () => {
  mockBrowse();
  renderCatalog("series", "Series");
  const index = screen.getByRole("toolbar", { name: "Series by first letter" });
  expect(index.getAttribute("aria-orientation")).toBe("vertical");
  const tabStops = () => within(index).getAllByRole("button").filter(button => button.tabIndex === 0);
  expect(tabStops().map(button => button.textContent)).toEqual(["#"]);
  within(index).getByRole("button", { name: "Titles starting with a number or symbol" }).focus();
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.textContent).toBe("A");
  fireEvent.keyDown(document.activeElement!, { key: "k" });
  expect(document.activeElement?.textContent).toBe("K");
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement?.textContent).toBe("Z");
  fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
  expect(document.activeElement?.textContent).toBe("Y");
  expect(tabStops().map(button => button.textContent)).toEqual(["Y"]);
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement?.textContent).toBe("#");
});

it("moves to the letter under the finger during a touch drag", async () => {
  const browse = mockBrowse();
  renderCatalog("series", "Series");
  await waitFor(() => expect(row(0)).not.toBeNull());
  const index = screen.getByRole("toolbar", { name: "Series by first letter" });
  vi.spyOn(index, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 28, 700));
  const at = (name: string) => within(index).getByRole("button", { name });
  let under = at("Titles starting with A");
  document.elementFromPoint = () => under;
  fireEvent.pointerDown(under, { pointerType: "touch", pointerId: 1 });
  expect(under.getAttribute("data-preview")).toBe("true");
  under = at("Titles starting with D");
  fireEvent.pointerMove(index, { pointerType: "touch", pointerId: 1, clientY: 60 });
  expect(under.getAttribute("data-preview")).toBe("true");
  // The catalogue follows before the finger lifts.
  await waitFor(() => expect(lastQuery(browse).page).toBe(Math.floor(offsetOf("D") / 60) + 1));
  fireEvent.pointerUp(index, { pointerType: "touch", pointerId: 1 });
  // The browser then clicks the first letter; the drag wins.
  fireEvent.click(at("Titles starting with A"));
  await waitFor(() => expect(lastQuery(browse).page).toBe(Math.floor(offsetOf("D") / 60) + 1));
  await waitFor(() => expect(scrolled.at(-1)).toBe(String(offsetOf("D"))));
  expect(at("Titles starting with D").getAttribute("aria-current")).toBe("true");
  expect(index.querySelector("[data-preview]")).toBeNull();
});

it("jumps to the tapped letter on a short rail and ignores a second finger", async () => {
  mockBrowse();
  renderCatalog("movie", "Movies");
  await waitFor(() => expect(row(0)).not.toBeNull());
  const rail = screen.getByRole("toolbar", { name: "Movies by first letter" });
  Object.defineProperties(rail, { scrollHeight: { value: 452 }, clientHeight: { value: 230 } });
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 28, 230));
  const f = within(rail).getByRole("button", { name: "Titles starting with F" });
  const point = (type: string, pointerId: number) => {
    const event = new MouseEvent(type, { bubbles: true, clientY: 120 });
    Object.assign(event, { pointerType: "touch", pointerId });
    fireEvent(f, event);
  };
  point("pointerdown", 1);
  point("pointermove", 1);
  point("pointerup", 2);
  expect(f.getAttribute("data-preview")).toBe("true");
  point("pointerup", 1);
  await waitFor(() => expect(scrolled.at(-1)).toBe(String(offsetOf("F"))));
});

it("forwards the wheel to the catalogue and stops a held mouse drag on cancellation", () => {
  const jump = vi.fn();
  const view = render(<div style={{ overflowY: "auto" }}>
    <AlphabetIndex label="Movies" current="A" available={new Set(["A", "B", "C"])} onJump={jump} />
  </div>);
  const catalogue = view.container.firstElementChild as HTMLElement;
  Object.defineProperty(catalogue, "scrollHeight", { value: 500 });
  catalogue.scrollBy = vi.fn();
  const rail = screen.getByRole("toolbar");
  fireEvent.wheel(rail, { deltaY: 3, deltaMode: 1 });
  expect(catalogue.scrollBy).toHaveBeenCalledWith(expect.objectContaining({ top: 48 }));
  const first = screen.getByRole("button", { name: "Titles starting with A" });
  const point = (type: string, y: number) => fireEvent(first, Object.assign(
    new MouseEvent(type, { bubbles: true, clientY: y, buttons: 1 }), { pointerType: "mouse", pointerId: 7 },
  ));
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 28, 648));
  document.elementFromPoint = () => screen.getByRole("button", { name: "Titles starting with B" });
  point("pointerdown", 30);
  expect(rail.parentElement?.dataset.scrubbing).toBe("true");
  point("pointermove", 54);
  expect(jump).toHaveBeenCalledWith("B");
  point("pointercancel", 54);
  expect(rail.parentElement?.dataset.scrubbing).toBeUndefined();
  point("pointermove", 78);
  point("pointerup", 78);
  expect(jump).toHaveBeenCalledTimes(1);
});
