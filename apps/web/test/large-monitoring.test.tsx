/**
 * The warning before a series starts to search for many past episodes: on Add title, on the title page and in the
 * bulk Monitor action. No request leaves the browser before the person confirms.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import React from "react";
import { NotificationProvider } from "../src/notifications";
import type { ManagedMediaDetail } from "../src/api";

type Handler = (path: string, init?: RequestInit) => { status: number; body: unknown } | undefined;
const routes: Handler[] = [];
const writes: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  if (init?.method && init.method !== "GET") writes.push({ method: init.method, path, body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} });
  for (const handler of routes) {
    const res = handler(path, init);
    if (res) return new Response(JSON.stringify(res.body), { status: res.status, headers: { "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({ error: `no route: ${path}` }), { status: 404, headers: { "content-type": "application/json" } });
}));

if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
    matches: false, media: query, onchange: null, addListener: () => undefined, removeListener: () => undefined,
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
  }) });
}
if (!("ResizeObserver" in window)) {
  class ResizeObserverStub { observe(): void {} unobserve(): void {} disconnect(): void {} }
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;
}

const { largeBacklog, canHaveLargeBacklog, searchesPastEpisodes, backlogSentence } = await import("../src/shell/large-monitoring.js");
const { summaryOf } = await import("./managed-title-answers.js");
const { ManagedTitlePage } = await import("../src/shell/ManagedTitlePage.js");
const { DiscoveryView, ManagedTitlesControl } = await import("../src/shell/OperationsViews.js");

const TODAY = "2026-06-15";
const key = (n: number) => `S01E${String(n).padStart(2, "0")}`;
const episodes = (count: number, airDate?: string, from = 1) => Array.from({ length: count }, (_, i) => ({
  season: 1, episode: from + i, episodeKey: key(from + i), title: `Episode ${from + i}`, ...(airDate ? { airDate } : {}),
}));
const detail = (list: ReturnType<typeof episodes>, item: Record<string, unknown> = {}, files: readonly string[] = []) => ({
  item: { id: "series-harbour", kind: "series", title: "Harbour Lights", monitored: false, monitorMode: "none", manualFields: [], episodes: list, ...item },
  files: files.map((episodeKey, i) => ({ fileId: `f${i}`, libraryId: "tv", itemKey: `series-harbour:${episodeKey}`, quality: "1080p" })),
}) as unknown as ManagedMediaDetail;

describe("the size of a backlog", () => {
  it("warns from 100 past episodes without a file", () => {
    expect(largeBacklog(detail(episodes(99, "2020-01-01")), TODAY)).toBeUndefined();
    expect(largeBacklog(detail(episodes(100, "2020-01-01")), TODAY)).toEqual({ title: "Harbour Lights", count: 100 });
  });

  it("leaves out files and episodes that air later, and counts today", () => {
    expect(largeBacklog(detail(episodes(100, "2020-01-01"), {}, [key(1)]), TODAY)).toBeUndefined();
    expect(largeBacklog(detail([...episodes(99, "2020-01-01"), ...episodes(50, "2026-06-16", 100)]), TODAY)).toBeUndefined();
    expect(largeBacklog(detail(episodes(100, TODAY)), TODAY)?.count).toBe(100);
  });

  it("counts each episode of a file that holds several, and no local episode", () => {
    expect(largeBacklog(detail(episodes(101, "2020-01-01"), {}, ["S01E01-E02"]), TODAY)).toBeUndefined();
    const local = episodes(1, undefined, 100).map(episode => ({ ...episode, local: true }));
    expect(largeBacklog(detail([...episodes(99, "2020-01-01"), ...local]), TODAY)).toBeUndefined();
  });

  it("does not know the count without episodes, or when episodes without a date decide it", () => {
    expect(largeBacklog(detail([]), TODAY)).toEqual({ title: "Harbour Lights", count: null });
    expect(largeBacklog(detail([...episodes(60, "2020-01-01"), ...episodes(40, undefined, 61)]), TODAY)).toEqual({ title: "Harbour Lights", count: null });
    expect(largeBacklog(detail([...episodes(60, "2020-01-01"), ...episodes(39, undefined, 61)]), TODAY)).toBeUndefined();
  });

  it("reads the list count, and the mode that is saved now", () => {
    const row = { id: "a", kind: "series" as const, title: "A", monitored: false };
    expect(canHaveLargeBacklog({ ...row, episodeCount: 150, acquiredEpisodeCount: 51 })).toBe(false);
    expect(canHaveLargeBacklog({ ...row, episodeCount: 150, acquiredEpisodeCount: 50 })).toBe(true);
    expect(canHaveLargeBacklog(row)).toBe(true);
    expect(canHaveLargeBacklog({ ...row, episodeCount: 0 })).toBe(true);
    expect(canHaveLargeBacklog({ ...row, kind: "movie" })).toBe(false);
    expect(searchesPastEpisodes({ monitored: true, monitorMode: "missing" })).toBe(true);
    expect(searchesPastEpisodes({ monitored: true, monitorMode: "future" })).toBe(false);
    expect(searchesPastEpisodes({ monitored: false, monitorMode: "none" })).toBe(false);
  });

  it("names each large series", () => {
    expect(backlogSentence([{ title: "A", count: 1200 }, { title: "B", count: null }]))
      .toBe("Past episodes without a file: “A” (1,200) and “B” (number not known yet).");
  });
});

function mount(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MantineProvider env="test"><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>
  </NotificationProvider></MantineProvider>);
}
const ok = (body: unknown) => ({ status: 200, body });
const isWrite = (init?: RequestInit) => Boolean(init?.method && init.method !== "GET");
const press = (name: string, scope: HTMLElement = document.body) => fireEvent.click(within(scope).getByRole("button", { name }));

beforeEach(() => { routes.length = 0; writes.length = 0; });
afterEach(() => { cleanup(); onlineManager.setOnline(true); });

describe("the title page", () => {
  const open = async (data: ManagedMediaDetail) => {
    routes.push((path, init) => {
      if (path === "/api/v1/acquisition/managed/series/series-harbour" && isWrite(init)) return ok({ updated: true });
      if (path === "/api/v1/acquisition/managed/series/series-harbour/summary") return ok(summaryOf(data));
      return undefined;
    });
    mount(<ManagedTitlePage kind="series" id="series-harbour" />);
    return await screen.findByLabelText("Monitor") as HTMLSelectElement;
  };
  const patches = () => writes.filter(write => write.method === "PATCH").map(write => write.body.monitorMode);

  it("sends nothing before the answer, and Cancel keeps the unsaved change", async () => {
    const select = await open(detail(episodes(186, "2020-01-01")));
    fireEvent.change(select, { target: { value: "all" } });
    press("Save changes");
    const dialog = await screen.findByRole("dialog", { name: "Search for 186 past episodes?" });
    expect(within(dialog).getByText(/“Harbour Lights” has 186 past episodes without a file/)).toBeTruthy();
    press("Cancel", dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(patches()).toEqual([]);
    expect(select.value).toBe("all");
  });

  it("saves the chosen mode or Future episodes", async () => {
    fireEvent.change(await open(detail(episodes(186, "2020-01-01"), { monitored: true, monitorMode: "future" })), { target: { value: "missing" } });
    press("Save changes");
    press("Save with missing episodes", await screen.findByRole("dialog"));
    await waitFor(() => expect(patches()).toEqual(["missing"]));
    cleanup(); routes.length = 0;
    fireEvent.change(await open(detail(episodes(186, "2020-01-01"))), { target: { value: "all" } });
    press("Save changes");
    press("Save with future episodes", await screen.findByRole("dialog"));
    await waitFor(() => expect(patches()).toEqual(["missing", "future"]));
  });

  it("does not ask for a small series, for Future episodes or for a series that already searches for them", async () => {
    fireEvent.change(await open(detail(episodes(99, "2020-01-01"))), { target: { value: "all" } });
    press("Save changes");
    await waitFor(() => expect(patches()).toEqual(["all"]));
    cleanup(); routes.length = 0;
    fireEvent.change(await open(detail(episodes(186, "2020-01-01"))), { target: { value: "future" } });
    press("Save changes");
    await waitFor(() => expect(patches()).toEqual(["all", "future"]));
    cleanup(); routes.length = 0;
    fireEvent.change(await open(detail(episodes(186, "2020-01-01"), { monitored: true, monitorMode: "all" })), { target: { value: "missing" } });
    press("Save changes");
    await waitFor(() => expect(patches()).toEqual(["all", "future", "missing"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Add title", () => {
  const candidate = { kind: "series", provider: "tmdb", externalId: "tmdb-9", title: "Harbour Lights", year: 2009, overview: "" };
  const open = async () => {
    routes.push((path, init) => {
      if (path.startsWith("/api/v1/acquisition/search?")) return ok({ candidates: [candidate] });
      if (path.startsWith("/api/v1/acquisition/destinations")) return ok({ libraries: [{ id: "tv", name: "Series" }], selectedLibraryId: "tv" });
      if (path.startsWith("/api/v1/acquisition/managed") && isWrite(init) && !path.includes("search")) return { status: 201, body: { created: true, item: { ...candidate, id: "series-harbour", monitored: true } } };
      if (path.includes("identities")) return ok({ items: [] });
      return undefined;
    });
    mount(<DiscoveryView />);
    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), { target: { value: "Harbour" } });
    press("Search");
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    const pane = await screen.findByRole("dialog", { name: "Add Harbour Lights" });
    return { pane, select: within(pane).getByLabelText("Monitor") };
  };
  const added = () => writes.filter(write => write.method === "POST" && write.path === "/api/v1/acquisition/managed").map(write => write.body.monitorMode);

  it.each(["Add only", "Add & search manually", "Add & auto search"])("%s asks first, because the count is unknown", async (action) => {
    const { pane } = await open();
    press(action, pane);
    const dialog = await screen.findByRole("dialog", { name: "Search for all past episodes?" });
    expect(within(dialog).getByText(/number of past episodes of “Harbour Lights” is not known yet/)).toBeTruthy();
    expect(writes).toEqual([]);
    press("Cancel", dialog);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search for all past episodes?" })).toBeNull());
    expect(writes).toEqual([]);
    press(action, pane);
    press("Add with future episodes", await screen.findByRole("dialog", { name: "Search for all past episodes?" }));
    await waitFor(() => expect(added()).toEqual(["future"]));
  });

  it("adds all episodes after the confirmation, and Future episodes without a question", async () => {
    await open();
    press("Add only");
    press("Add with all episodes", await screen.findByRole("dialog", { name: "Search for all past episodes?" }));
    await waitFor(() => expect(added()).toEqual(["all"]));
    cleanup(); routes.length = 0;
    fireEvent.change((await open()).select, { target: { value: "future" } });
    press("Add only");
    await waitFor(() => expect(added()).toEqual(["all", "future"]));
  });
});

describe("bulk Monitor", () => {
  const rows = [
    { id: "series-harbour", kind: "series", title: "Harbour Lights", monitored: false, monitorMode: "none", episodeCount: 186, acquiredEpisodeCount: 0 },
    { id: "series-short", kind: "series", title: "Short Run", monitored: false, monitorMode: "none", episodeCount: 8, acquiredEpisodeCount: 0 },
  ];
  const open = async (answer: () => { status: number; body: unknown }, online = true) => {
    const asked: string[] = [];
    routes.push((path, init) => {
      if (path.startsWith("/api/v1/acquisition/managed?")) return ok({ items: rows, total: 2, page: 1, pageSize: 50, facets: {}, tags: [] });
      const one = /^\/api\/v1\/acquisition\/managed\/series\/([^/?]+)$/.exec(path);
      if (one && isWrite(init)) return ok({ updated: true });
      if (one) { asked.push(one[1]!); return answer(); }
      return undefined;
    });
    mount(<ManagedTitlesControl />);
    for (const row of rows) fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${row.title}` }));
    onlineManager.setOnline(online);
    press("Monitor");
    return { asked, dialog: await screen.findByRole("dialog", { name: "Monitor 2 titles" }) };
  };
  const patches = () => writes.filter(write => write.method === "PATCH").map(write => write.body.monitorMode);

  it("counts only the series that can be large, warns, and can switch to Future episodes", async () => {
    const { asked, dialog } = await open(() => ok(detail(episodes(186, "2020-01-01"))));
    const warning = await within(dialog).findByTestId("large-monitoring");
    expect(warning.textContent).toContain("“Harbour Lights” has 186 past episodes without a file.");
    expect(asked).toEqual(["series-harbour"]);
    expect(within(dialog).getByRole("button", { name: "Monitor all episodes" })).toBeTruthy();
    expect(writes).toEqual([]);
    press("Use future episodes", dialog);
    expect(within(dialog).queryByTestId("large-monitoring")).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByLabelText("Series episodes to monitor"));
    press("Monitor", dialog);
    await waitFor(() => expect(patches()).toEqual(["future", "future"]));
  });

  it("waits for the count, also when the browser reports no connection", async () => {
    const { dialog } = await open(() => ok(detail(episodes(186, "2020-01-01"))), false);
    const early = within(dialog).getByRole("button", { name: /^Monitor/ }) as HTMLButtonElement;
    expect(early.disabled || within(dialog).queryByTestId("large-monitoring") !== null).toBe(true);
    expect(await within(dialog).findByTestId("large-monitoring")).toBeTruthy();
    expect(writes).toEqual([]);
  });

  it("warns when the count cannot be read, and monitors only after the confirmation", async () => {
    const { dialog } = await open(() => ({ status: 503, body: { error: "Unavailable" } }));
    expect((await within(dialog).findByTestId("large-monitoring")).textContent).toContain("is not known yet");
    expect(writes).toEqual([]);
    press("Monitor all episodes", dialog);
    await waitFor(() => expect(patches()).toEqual(["all", "all"]));
  });
});
