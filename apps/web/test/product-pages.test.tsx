/**
 * Unit tests: product shell navigation, Home/Catalog/Calendar states,
 * Settings page sections (role gating, human-readable theme labels, indexer
 * and library wiring against mocked fetch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import { NotificationProvider } from "../src/notifications";
import React from "react";

// ---- api mock -------------------------------------------------------------------

type Handler = (path: string, init?: RequestInit) => { status: number; body: unknown } | undefined;
const routes: Array<Handler> = [];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// jsdom fetch mock routed through the handler table.
vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  for (const h of routes) {
    const res = h(path, init);
    if (res) return jsonResponse(res.status, res.body);
  }
  return jsonResponse(404, { error: `no route: ${path}` });
}));

const { HomePage, CatalogPage, CalendarPage } = await import("../src/pages/ProductPages.js");
const { SettingsPage: RawSettingsPage } = await import("../src/pages/SettingsPage.js");
const { ThemeEngineProvider } = await import("../src/theme/engine.js");

/** SettingsPage needs the theme context; wrap it the way App does. */
function SettingsPage(props: { adminId: string | null; isAdmin: boolean }): React.ReactElement {
  return (
    <ThemeEngineProvider adminId={props.adminId}>
      <RawSettingsPage {...props} />
    </ThemeEngineProvider>
  );
}

// Mantine needs matchMedia in jsdom.
if (!window.matchMedia) {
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
}

function renderUi(node: React.ReactElement): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MantineProvider defaultColorScheme="dark"><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
      <QueryClientProvider client={qc}>{node}</QueryClientProvider>
    </NotificationProvider></MantineProvider>,
  );
}

const BROWSE = {
  items: [
    { fileId: "f-ep1", itemKey: "show/s01e01", title: "Show E1", kind: "series", libraryId: "l1" },
    { fileId: "f-mov", itemKey: "mov/1", title: "A Movie", kind: "movie", libraryId: "l1" },
  ],
  collections: [],
  continueWatching: [{ fileId: "f-ep1", positionMs: 30_000, durationMs: 60_000 }],
};

function seedProductRoutes(overrides: Record<string, () => unknown> = {}): void {
  routes.push((path, init) => {
    const method = init?.method ?? "GET";
    if (path === "/api/v1/library?view=home") return { status: 200, body: { ...BROWSE, total: BROWSE.items.length } };
    if (path === "/api/v1/library?view=discover") {
      return { status: 200, body: { shelves: [{ id: "new", title: "New in your library", fileIds: ["f-mov", "f-ep1"] }], items: BROWSE.items, totals: { movie: 1, series: 1 } } };
    }
    if (path.startsWith("/api/v1/library?")) {
      const q = new URL(path, "http://localhost").searchParams;
      const items = BROWSE.items.filter(item => (!q.get("filter_kind") || item.kind === q.get("filter_kind")) && item.title.toLowerCase().includes((q.get("search") ?? "").toLowerCase()));
      return { status: 200, body: { ...BROWSE, items, total: items.length } };
    }
    if (path === "/api/v1/library") return { status: 200, body: BROWSE };
    if (path.startsWith("/api/v1/libraries")) {
      return {
        status: 200,
        body: {
          libraries: [
            { id: "lib-1", name: "Movies", rootPath: "/media/movies", kind: "movie", enabled: true, createdAt: "2026-01-01T00:00:00Z" },
          ],
        },
      };
    }
    if (path === "/api/v1/indexers") {
      return {
        status: 200,
        body: {
          indexers: [
            { id: "ix-1", name: "Fixture", protocol: "torznab", baseUrl: "http://fixture/api", hasApiKey: true, priority: 10, enabled: true, limits: { maxSearchesPerWindow: 5, windowMs: 60_000, retentionDays: 100 } },
          ],
        },
      };
    }
    if (path === "/api/v1/users") {
      return { status: 200, body: { users: [{ id: "u1", username: "admin", role: "admin", createdAt: "" }] } };
    }
    if (path === "/api/v1/plugins") {
      return { status: 200, body: { plugins: [] } };
    }
    if (path === "/api/v1/system/health") {
      return { status: 200, body: { ready: true, plugins: [], eventCount: 0 } };
    }
    if (path.startsWith("/api/v1/upcoming?from=")) {
      if (overrides["calendar"]) {
        const body = overrides["calendar"]();
        if (body === null) return jsonResponse(500, { error: "capability unavailable" });
        return { status: 200, body };
      }
      return { status: 200, body: { upcoming: [
        { itemKey: "k", kind: "series", title: "Upcoming Show", date: "2099-01-01", episodeKey: "S02E05", episodeTitle: "The Return" },
        { itemKey: "k", kind: "series", title: "Upcoming Show", date: "2099-01-01", episodeKey: "S02E06" },
      ] } };
    }
    if (path === "/api/v1/catalog") {
      return { status: 200, body: { items: overrides["catalog"]?.() ?? [] } };
    }
    if (path === "/api/v1/themes") return { status: 200, body: { themes: overrides["themes"]?.() ?? [] } };
    if (/\/ui-preferences$/.test(path)) {
      return { status: 200, body: { preferences: overrides["preferences"]?.() ?? {} } };
    }
    if (/\/resume$/.test(path)) return { status: 200, body: { resumePoint: null } };
    return undefined;
  });
}

beforeEach(() => {
  routes.length = 0;
});
afterEach(() => {
  cleanup();
});

describe("Home page", () => {
  it("renders continue watching with progress and library rows", async () => {
    seedProductRoutes();
    const requested: string[] = [];
    routes.unshift((path) => { requested.push(path); return undefined; });
    renderUi(<HomePage onWatch={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId("continue-f-ep1")).toBeTruthy());
    expect(screen.getByText(/50% watched/)).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("home-new-f-mov")).toBeTruthy());
    // Home asks for the bounded view and then the shelves, never the full library.
    expect(requested.filter(path => path.startsWith("/api/v1/library"))).toEqual(["/api/v1/library?view=home", "/api/v1/library?view=discover"]);
  });

  it("shows an error with retry when Home data fails", async () => {
    let fail = true;
    routes.push((path) => {
      if (path !== "/api/v1/library?view=home") return undefined;
      return fail ? { status: 500, body: { error: "library unavailable" } } : { status: 200, body: BROWSE };
    });
    renderUi(<HomePage onWatch={() => undefined} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByTestId("continue-f-ep1")).toBeTruthy());
  });

  const PLUGIN_TIMEOUT = { error: "request call timed out for dev.tantalar.plugin.serving" };

  const timeouts = [
    { status: 500, body: PLUGIN_TIMEOUT },
    { status: 408, body: { code: "timeout", error: "Tantalar took too long to respond. Please try again." } },
  ];

  it.each(timeouts)("recovers by itself when a Home read times out once ($status)", async (failure) => {
    let calls = 0;
    routes.push((path) => {
      if (path !== "/api/v1/library?view=home") return undefined;
      calls += 1;
      return calls === 1 ? failure : { status: 200, body: BROWSE };
    });
    renderUi(<HomePage onWatch={() => undefined} />);
    // The skeleton stays while the retry runs: no error wall flashes first.
    await waitFor(() => expect(calls).toBe(1));
    expect(screen.getByRole("status", { name: "Loading home…" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("continue-f-ep1")).toBeTruthy(), { timeout: 4_000 });
    expect(calls).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(timeouts)("retries only the shelves when discovery times out ($status)", async (failure) => {
    seedProductRoutes();
    let home = 0;
    let shelves = 0;
    routes.unshift((path) => {
      if (path === "/api/v1/library?view=home") home++;
      if (path === "/api/v1/library?view=discover" && ++shelves === 1) return failure;
      return undefined;
    });
    renderUi(<HomePage onWatch={() => undefined} />);
    await screen.findByTestId("home-new-f-mov", {}, { timeout: 3000 });
    expect([home, shelves]).toEqual([1, 2]);
  });

  it.each(timeouts)("limits automatic attempts and keeps manual Retry on persistent timeout ($status)", async (failure) => {
    const attempts = failure.status === 408 ? 2 : 3;
    let calls = 0;
    let fail = true;
    routes.push((path) => {
      if (path !== "/api/v1/library?view=home") return undefined;
      calls += 1;
      return fail ? failure : { status: 200, body: BROWSE };
    });
    renderUi(<HomePage onWatch={() => undefined} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy(), { timeout: 6_000 });
    expect(calls).toBe(attempts);
    expect(screen.getByRole("alert").textContent).toContain("The library took too long to respond.");
    expect(screen.getByRole("alert").textContent).not.toContain("dev.tantalar.plugin");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByTestId("continue-f-ep1")).toBeTruthy());
    expect(calls).toBe(attempts + 1);
  }, 10_000);

  it("does not retry a Home error that is not a timeout", async () => {
    let calls = 0;
    routes.push((path) => {
      if (path !== "/api/v1/library?view=home") return undefined;
      calls += 1;
      return { status: 500, body: { error: "library unavailable" } };
    });
    renderUi(<HomePage onWatch={() => undefined} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(calls).toBe(1);
  });

  it("hides Continue watching and shows a truthful empty library", async () => {
    routes.push((path) => {
      if (path === "/api/v1/library?view=home") {
        return { status: 200, body: { items: [], total: 0, collections: [], continueWatching: [] } };
      }
      return undefined;
    });
    renderUi(<HomePage onWatch={() => undefined} />);
    await waitFor(() => expect(screen.getByText(/library is empty/i)).toBeTruthy());
    // Nothing to resume: no section, heading or filler copy.
    expect(screen.queryByRole("heading", { name: "Continue watching" })).toBeNull();
  });

  it("tells a viewer without library access to ask for access", async () => {
    routes.push((path) => path === "/api/v1/library?view=home"
      ? { status: 200, body: { items: [], total: 0, noAccess: true, collections: [], continueWatching: [] } } : undefined);
    renderUi(<HomePage onWatch={() => undefined} />);
    expect(await screen.findByText("You do not have access to a library yet. Ask an administrator to give you access.")).toBeTruthy();
    expect(screen.queryByText(/library is empty/i)).toBeNull();
  });
});

describe("Catalog page (Movies / Series)", () => {
  it("filters by kind and search text", async () => {
    seedProductRoutes();
    renderUi(<CatalogPage kindFilter="series" heading="Series" onWatch={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId("catalog-f-ep1")).toBeTruthy());
    expect(document.querySelector('[data-testid="catalog-f-mov"]')).toBeNull();

    // Search narrows to no matches with a truthful message.
    const input = screen.getByLabelText("Filter Series") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "zzz-nothing");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => expect(screen.getByText(/No matching series/i)).toBeTruthy());
  });
});

describe("Calendar page", () => {
  it("lists the upcoming episodes of the signed-in viewer", async () => {
    seedProductRoutes();
    renderUi(<CalendarPage />);
    await waitFor(() => expect(screen.getAllByText("Upcoming Show")).toHaveLength(2));
    expect(screen.getByText("S02E05 · The Return")).toBeTruthy();
    expect(screen.getByText("S02E06")).toBeTruthy();
  });

  it("asks for the releases from the local day of the person, not from the UTC day", async () => {
    // 02:30 UTC on 26 December is still 25 December in New York.
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-26T02:30:00Z") });
    try {
      const asked: string[] = [];
      routes.push(path => { if (path.startsWith("/api/v1/upcoming")) asked.push(path); return undefined; });
      seedProductRoutes();
      renderUi(<CalendarPage />);
      await waitFor(() => expect(asked).toEqual(["/api/v1/upcoming?from=2026-12-25"]));
    } finally {
      vi.useRealTimers();
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
  });

  it("says that no release is upcoming only when the server says so", async () => {
    seedProductRoutes({ calendar: () => ({ upcoming: [] }) });
    renderUi(<CalendarPage />);
    expect(await screen.findByText(/^No upcoming releases\./)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an error with Retry when the upcoming releases cannot load", async () => {
    let failed = false;
    seedProductRoutes({ calendar: () => {
      if (!failed) { failed = true; return null; }
      return { upcoming: [{ itemKey: "k", kind: "movie", title: "Late Film", date: "2099-01-01" }] };
    } });
    renderUi(<CalendarPage />);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load upcoming releases.");
    expect(screen.queryByText(/No upcoming releases/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Late Film")).toBeTruthy();
  });
});

describe("Settings page", () => {
  it("shows admin-gated notice to viewers instead of hidden controls", async () => {
    seedProductRoutes();
    renderUi(<SettingsPage adminId="u1" isAdmin={false} />);
    await waitFor(() => expect(screen.getByTestId("settings-page")).toBeTruthy());
    // Switch to Libraries tab.
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Libraries") as HTMLElement;
    tab.click();
    await waitFor(() => expect(screen.getAllByText(/Administrator access required/).length).toBeGreaterThan(0));
  });

  it("keeps the simple color customizer obvious and Advanced collapsed", async () => {
    seedProductRoutes({
      themes: () => [{ id: "theme-cinema", name: "Cinema", tokens: { "color-primary": "#cc7744" } }],
    });
    renderUi(<SettingsPage adminId="u1" isAdmin={true} />);

    expect(await screen.findByRole("button", { name: "Edit Accent" })).toBeTruthy();
    expect(screen.queryByTestId("appearance-advanced-editor")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Advanced appearance" }));
    expect(screen.getByTestId("appearance-advanced-editor")).toBeTruthy();
    expect(screen.getByText("Import theme")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export theme" })).toBeTruthy();

    fireEvent.click(await screen.findByRole("button", { name: "Use Cinema theme" }));
    await waitFor(() => expect(screen.getByText("Cinema activated.")).toBeTruthy());
  });

  it("stores custom colors with the server-safe CSS token prefix", async () => {
    let savedBody: { name: string; tokens: Record<string, string> } | null = null;
    routes.push((path, init) => {
      if (path === "/api/v1/themes" && init?.method === "POST") {
        savedBody = JSON.parse(String(init.body));
        return { status: 201, body: { theme: { id: "theme-new", name: savedBody!.name } } };
      }
      return undefined;
    });
    seedProductRoutes();
    renderUi(<SettingsPage adminId="u1" isAdmin={true} />);

    fireEvent.click(await screen.findByRole("button", { name: "Edit Accent" }));
    fireEvent.change(await screen.findByLabelText("Accent hex value"), { target: { value: "#5da2ff" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Theme name" }), { target: { value: "My colors" } });
    fireEvent.click(screen.getByRole("button", { name: "Save theme" }));

    await waitFor(() => expect(screen.getByText("My colors saved and activated.")).toBeTruthy());
    expect(savedBody?.tokens["--tantalar-color-primary"]).toBe("#5da2ff");
    expect(savedBody?.tokens["color-primary"]).toBeUndefined();
  });

  it("restores a built-in mode instead of leaving custom overrides active", async () => {
    let savedPreferences: Record<string, unknown> | null = null;
    routes.push((path, init) => {
      if (/\/ui-preferences$/.test(path) && init?.method === "PUT") {
        savedPreferences = (JSON.parse(String(init.body)) as { preferences: Record<string, unknown> }).preferences;
        return { status: 200, body: { saved: true } };
      }
      return undefined;
    });
    seedProductRoutes({
      preferences: () => ({
        colorScheme: "dark",
        themeId: "theme-old",
        tokenOverrides: { "color-primary": "#f64c4c" },
      }),
    });
    renderUi(<SettingsPage adminId="u1" isAdmin={true} />);

    expect((await screen.findByRole("button", { name: "Edit Accent" })).textContent).toContain("#F64C4C");
    fireEvent.change(screen.getByRole("combobox", { name: "Theme" }), { target: { value: "light" } });
    fireEvent.click(await screen.findByRole("button", { name: "Use Light" }));

    await waitFor(() => expect(savedPreferences?.tokenOverrides).toEqual({}));
    expect(savedPreferences?.themeId).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Accent" }).textContent).toContain("#2864C7");
  });

  it("wires libraries and indexers to their real endpoints", async () => {
    seedProductRoutes();
    renderUi(<SettingsPage adminId="u1" isAdmin={true} />);

    const openTab = (name: string) => {
      const t = [...document.querySelectorAll('[role="tab"]')].find((x) => x.textContent === name) as HTMLElement;
      t.click();
    };

    await waitFor(() => {
      openTab("Indexers");
      expect(screen.getByTestId("settings-indexers")).toBeTruthy();
    });
    await waitFor(() => expect(screen.getByText("Fixture")).toBeTruthy());

    await waitFor(() => {
      openTab("Libraries");
      expect(screen.getByTestId("settings-libraries")).toBeTruthy();
    });
    await waitFor(() => expect(screen.getAllByText("Movies").length).toBeGreaterThan(0));
  });
});
