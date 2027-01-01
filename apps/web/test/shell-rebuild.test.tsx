import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../src/api", () => ({
  api: {
    me: vi.fn().mockResolvedValue({ user: { id: "admin-1", username: "admin", role: "admin" } }),
    userProfile: vi.fn().mockResolvedValue({ user: { id: "admin-1", username: "admin", role: "admin", avatar: { preset: "smile" } } }),
    history: vi.fn().mockResolvedValue({ history: [] }),
    logout: vi.fn().mockResolvedValue(undefined),
    version: vi.fn().mockResolvedValue({ version: "0.0.1-alpha.0", label: "0.0.1 Alpha" }),
    reportClientIncident: vi.fn().mockResolvedValue({ accepted: true }),
    bootstrapStatus: vi.fn().mockResolvedValue({ required: false }),
    onboarding: vi.fn().mockResolvedValue({ steps: {}, complete: true }),
    diagnostics: vi.fn(),
    uiPreferences: vi.fn(),
    saveUiPreferences: vi.fn().mockResolvedValue({ saved: true }),
    managedMediaPage: vi.fn().mockResolvedValue({ items: [], total: 0, tags: [] }),
    catalogPage: vi.fn().mockResolvedValue({ items: [], page: 1, pageSize: 40, total: 0, totalPages: 1 }),
    searchMedia: vi.fn().mockResolvedValue({ candidates: [] }),
    managedIdentities: vi.fn().mockResolvedValue({ items: [] }),
    metadataStatus: vi.fn().mockResolvedValue({ provider: "tmdb", state: "ready", mode: "hosted", configured: true, directKeyConfigured: false }),
    profileAlbum: vi.fn().mockResolvedValue({ canManage: false, pictures: [], hiddenDefaults: [] }),
  },
}));

vi.mock("../src/theme/engine", () => ({
  useTheme: () => ({ saved: null, preview: null, scheme: "dark", activeThemeId: null, setScheme: vi.fn() }),
  ThemeEngineProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("../src/pages/ProductPages", () => ({
  clearCatalogQueries: vi.fn(),
  HomePage: () => <div data-testid="home-page">Media home</div>,
  CalendarPage: () => <div data-testid="calendar-page">Upcoming</div>,
  CatalogPage: ({ heading }: { heading: string }) => <div>{heading}</div>,
}));
vi.mock("../src/pages/MediaActivityPage", () => ({
  MediaActivityPage: ({ onWatch }: { onWatch: (fileId: string) => void }) => (
    <div data-testid="activity-page">
      <h1>My activity</h1>
      <button type="button" onClick={() => onWatch("activity-fixture")}>Resume fixture</button>
    </div>
  ),
}));

vi.mock("../src/pages/PlayerPage", () => ({ PlayerPage: ({ back }: { back?: { label: string; onBack: () => void } }) => <div>Player{back ? <button type="button" onClick={back.onBack}>{back.label}</button> : null}</div> }));
vi.mock("../src/shell/OperationsViews", () => ({
  AcquisitionControl: ({ activeSection }: { activeSection?: string }) => <div>Acquisition view: {activeSection}</div>,
  DiscoveryView: ({ discoverRequest }: { discoverRequest?: { query?: string } }) => (
    <div data-testid="discover-page">Discover titles{discoverRequest?.query ? ` for ${discoverRequest.query}` : ""}</div>
  ),
  ManagedTitlesControl: () => <div>Managed titles view</div>,
  MetadataControl: () => <div>Metadata control</div>,
  PlaybackControl: () => <div>Playback control</div>,
  AutomationControl: () => <div>Automation control</div>,
}));
vi.mock("../src/pages/SetupPage", () => ({
  SetupPage: ({ bootstrapRequired }: { bootstrapRequired?: boolean }) => (
    <div data-testid="setup-page">Setup {bootstrapRequired ? "bootstrap" : "resume"}</div>
  ),
}));
vi.mock("../src/pages/SignInPage", () => ({
  SignInPage: ({ onSignedIn }: { onSignedIn: () => void }) => (
    <button type="button" onClick={onSignedIn}>Sign in</button>
  ),
}));

vi.mock("../src/admin/views", () => ({
  QueueView: () => <div>Queue view</div>,
  WantedView: () => <div>Wanted view</div>,
  HistoryView: () => <div>History view</div>,
  PluginsView: () => <div>Plugins view</div>,
  UsersView: () => <div>Users view</div>,
  AuditView: () => <div>Audit view</div>,
  ActivityView: () => <div>Automation view</div>,
  SettingsView: () => <div>Appearance view</div>,
  DensityToggle: () => <div>Density control</div>,
  SystemHealthView: () => <div>Health view</div>,
}));

import { App, hashFor, parseHash } from "../src/App";
// The app loads these pages on demand. Load them before the tests, not inside a timed wait.
import "../src/shell/ControlSurface";
import "../src/pages/ProfilePage";
import { clearCatalogQueries } from "../src/pages/ProductPages";
import { api } from "../src/api";
import { ErrorBoundary } from "../src/shell/ErrorBoundary";
import { diagnosticsFixture } from "./diagnostics-fixture";

let desktopViewport = false;
const navigationStorage = new Map<string, string>();

function renderApp() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider>
      <QueryClientProvider client={client}><App /></QueryClientProvider>
    </MantineProvider>,
  );
}

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: desktopViewport && query.includes("min-width"),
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
  desktopViewport = false;
  navigationStorage.clear();
  vi.mocked(api.uiPreferences).mockReset().mockResolvedValue({ preferences: {} });
  // The Media header switch is a SegmentedControl, which measures itself.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => navigationStorage.get(key) ?? null,
    setItem: (key: string, value: string) => navigationStorage.set(key, value),
    removeItem: (key: string) => navigationStorage.delete(key),
    clear: () => navigationStorage.clear(),
    key: (index: number) => [...navigationStorage.keys()][index] ?? null,
    get length() { return navigationStorage.size; },
  } satisfies Storage);
  vi.mocked(api.me).mockReset().mockResolvedValue({ user: { id: "admin-1", username: "admin", role: "admin" } });
  vi.mocked(api.bootstrapStatus).mockReset().mockResolvedValue({ required: false });
  vi.mocked(api.onboarding).mockReset().mockResolvedValue({ steps: {}, complete: true });
  vi.mocked(api.diagnostics).mockReset().mockResolvedValue(diagnosticsFixture);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("Media and Control shell", () => {
  it("opens Control for administrators and saves a personal start page without leaving Control", async () => {
    renderApp();
    await screen.findByTestId("control-page-overview");
    fireEvent.click(screen.getByRole("button", { name: "Edit profile for admin" }));
    const select = await screen.findByLabelText("Start page");
    expect((select as HTMLSelectElement).value).toBe("control");
    fireEvent.change(select, { target: { value: "media" } });
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledWith("admin-1", { startPage: "media" }));
    await waitFor(() => expect((select as HTMLSelectElement).value).toBe("media"));
    expect(window.location.hash).toBe("#/admin/account");
    expect(screen.getByRole("navigation", { name: "Control navigation" })).toBeTruthy();
  });

  it("honours Media at the root and preserves explicit Control links", async () => {
    vi.mocked(api.uiPreferences).mockResolvedValue({ preferences: { startPage: "media" } });
    renderApp();
    await screen.findByTestId("home-page");
    cleanup();
    window.location.hash = "#/admin/media/discover";
    renderApp();
    await screen.findByTestId("discover-page");
  });

  it("keeps Control as the start page if Media is disabled", async () => {
    vi.mocked(api.uiPreferences).mockResolvedValue({ preferences: { startPage: "media" } });
    vi.mocked(api.onboarding).mockResolvedValue({ steps: {}, complete: true, mediaEnabled: false });
    renderApp();
    await screen.findByTestId("control-page-overview");
    expect(screen.queryByTestId("home-page")).toBeNull();
  });

  describe("with the cookie of a session", () => {
    beforeEach(() => { document.cookie = "tantalar_csrf=known"; });
    afterEach(() => { document.cookie = "tantalar_csrf=; max-age=0"; });

    it("asks for the state of the setup together with the account, one time", async () => {
      let answer!: (value: Awaited<ReturnType<typeof api.me>>) => void;
      vi.mocked(api.me).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      renderApp();
      expect(api.onboarding).toHaveBeenCalledTimes(1);
      answer({ user: { id: "admin-1", username: "admin", role: "admin" } });
      await screen.findByTestId("control-page-overview");
      expect(api.onboarding).toHaveBeenCalledTimes(1);
    });

    it("asks again after the first question failed, and after a sign-in", async () => {
      vi.mocked(api.onboarding).mockRejectedValueOnce(new Error("unauthorized"));
      renderApp();
      await screen.findByTestId("control-page-overview");
      expect(api.onboarding).toHaveBeenCalledTimes(2);
      cleanup();

      vi.mocked(api.me).mockRejectedValueOnce(new Error("unauthorized"));
      vi.mocked(api.history).mockRejectedValueOnce(new Error("unauthorized"));
      vi.mocked(api.onboarding).mockResolvedValueOnce({ steps: {}, complete: false } as unknown as Awaited<ReturnType<typeof api.onboarding>>);
      renderApp();
      fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
      await screen.findByTestId("control-page-overview");
      expect(screen.queryByTestId("setup-page")).toBeNull();
    });
  });

  it("always starts viewers in Media and hides the administrator choice", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    renderApp();
    await screen.findByTestId("home-page");
    fireEvent.click(screen.getByRole("button", { name: "Edit profile for viewer" }));
    await screen.findByTestId("profile-page");
    expect(window.location.hash).toBe("#/profile");
    expect(screen.getByRole("heading", { level: 1, name: "Your account" })).toBeTruthy();
    expect(screen.queryByLabelText("Start page")).toBeNull();
  });

  it("keeps account actions beside compact notifications in the navigation footer", async () => {
    desktopViewport = true;
    window.location.hash = "#/home";
    renderApp();
    await screen.findByTestId("home-page");
    const brand = within(screen.getByRole("banner")).getByRole("link", { name: "Tantalar home" });
    expect(brand.getAttribute("href")).toBe("#/");
    expect(within(brand).getByRole("img", { name: "Tantalar" })).toBeTruthy();
    const signOut = screen.getByRole("button", { name: "Sign out" });
    const footer = signOut.closest(".tantalar-account-footer")! as HTMLElement;
    expect(within(footer).getByRole("button", { name: "Notifications" })).toBeTruthy();
    expect(within(footer).getByRole("button", { name: "Edit profile for admin" })).toBeTruthy();
    expect(within(screen.getByRole("banner")).queryByRole("button", { name: "Sign out" })).toBeNull();
    fireEvent.click(signOut);
    const dialog = await screen.findByRole("dialog", { name: "Sign out of Tantalar?" });
    expect(api.logout).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.logout).not.toHaveBeenCalled();
    fireEvent.click(signOut);
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Sign out of Tantalar?" })).getByRole("button", { name: "Sign out", exact: true }));
    await waitFor(() => expect(api.logout).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(clearCatalogQueries).toHaveBeenCalled();
  });
  it("maps stable media and nested Control hash routes", () => {
    expect(parseHash("#/library")).toEqual({ name: "movies" });
    expect(parseHash("#/home")).toEqual({ name: "home" });
    for (const hash of ["/admin/acquisition/downloads?tab=wanted", "/admin/jobs?tab=recycle", "/admin/jobs?tab=runs"]) {
      expect(hashFor(parseHash(`#${hash}`))).toEqual(hash);
    }
    // Renames moved from Jobs to Matching. Old File maintenance links open Rename and keep a library.
    expect(parseHash("#/admin/jobs?tab=files")).toEqual({ name: "admin", area: "media", child: "matching", matching: { tab: "rename" } });
    expect(hashFor(parseHash("#/admin/jobs?tab=files&libraryId=tv%2Barchive"))).toBe("/admin/media/matching?tab=rename&libraryId=tv%2Barchive");
    expect(parseHash("#/discover")).toEqual({ name: "admin", area: "media", child: "discover" });
    expect(parseHash("#/admin/media/discover")).toEqual({ name: "admin", area: "media", child: "discover" });
    expect(parseHash("#/admin/media/managed")).toEqual({ name: "admin", area: "media", child: "managed" });
    // Edit on a managed title opens its own page. The link keeps a section and survives a reload.
    expect(parseHash("#/admin/media/managed/movie/movie-tmdb%2F9001?section=artwork")).toEqual({ name: "admin", area: "media", child: "managed", manage: { kind: "movie", id: "movie-tmdb/9001", section: "artwork" } });
    expect(parseHash("#/admin/media/managed/series/series-1?section=nonsense")).toEqual({ name: "admin", area: "media", child: "managed", manage: { kind: "series", id: "series-1" } });
    // Remove moved to the header. An old link to its section opens the top of the page.
    expect(parseHash("#/admin/media/managed/series/series-1?section=remove")).toEqual({ name: "admin", area: "media", child: "managed", manage: { kind: "series", id: "series-1" } });
    expect(parseHash("#/admin/media/managed/movie/%E0%A4%A")).toEqual({ name: "admin", area: "media", child: "managed" });
    expect(hashFor({ name: "admin", area: "media", child: "managed", manage: { kind: "movie", id: "movie-tmdb/9001", section: "files" } })).toBe("/admin/media/managed/movie/movie-tmdb%2F9001?section=files");
    // Matching: tabs, the Files filter, one file's match pane and the Rename library survive a reload.
    expect(parseHash("#/admin/media/matching")).toEqual({ name: "admin", area: "media", child: "matching" });
    expect(parseHash("#/admin/media/matching?tab=files")).toEqual({ name: "admin", area: "media", child: "matching" });
    expect(parseHash("#/admin/media/matching?tab=issues")).toEqual({ name: "admin", area: "media", child: "matching", matching: { tab: "issues" } });
    expect(parseHash("#/admin/media/matching?tab=nonsense&match=maybe")).toEqual({ name: "admin", area: "media", child: "matching" });
    expect(parseHash("#/admin/media/matching?file=existing%3Aab%2Fc")).toEqual({ name: "admin", area: "media", child: "matching", matching: { fileId: "existing:ab/c" } });
    for (const hash of ["/admin/media/matching", "/admin/media/matching?match=unmatched", "/admin/media/matching?tab=issues",
      "/admin/media/matching?tab=rename&libraryId=tv-1", "/admin/media/matching?file=existing%3Aab"]) {
      expect(hashFor(parseHash(`#${hash}`))).toEqual(hash);
    }
    expect(hashFor({ name: "admin", area: "media", child: "matching", matching: { tab: "rename", libraryId: "lib 1" } })).toBe("/admin/media/matching?tab=rename&libraryId=lib+1");
    expect(parseHash("#/admin/acquisition")).toEqual({ name: "admin", area: "acquisition" });
    expect(parseHash("#/admin/acquisition/torrent")).toEqual({ name: "admin", area: "acquisition", child: "torrent" });
    expect(parseHash("#/admin/system/appearance")).toEqual({ name: "admin", area: "system", child: "appearance" });
    // The Media switch moved into Playback; the old link still opens it.
    expect(parseHash("#/admin/system/frontend")).toEqual({ name: "admin", area: "playback" });
    expect(parseHash("#/admin/audit")).toEqual({ name: "admin", area: "audit" });
    expect(parseHash("#/admin/audit/trajectories")).toEqual({ name: "admin", area: "audit", child: "trace" });
    expect(parseHash("#/admin/acquisition/not-real")).toEqual({ name: "admin", area: "acquisition" });
    expect(parseHash("#/admin/not-a-page")).toEqual({ name: "admin", area: "overview" });
    expect(parseHash("#/settings")).toEqual({ name: "admin", area: "system" });
    expect(hashFor({ name: "admin", area: "extensions" })).toBe("/admin/extensions");
    expect(hashFor({ name: "admin", area: "media", child: "discover" })).toBe("/admin/media/discover");
    expect(hashFor({ name: "admin", area: "audit", child: "trace" })).toBe("/admin/audit/trace");
  });

  it("carries a Discover search in the hash", () => {
    expect(parseHash("#/admin/media/discover?q=The%20Odyssey%20%26%20more")).toEqual({ name: "admin", area: "media", child: "discover", query: "The Odyssey & more" });
    expect(parseHash("#/admin/media/discover?q=")).toEqual({ name: "admin", area: "media", child: "discover" });
    expect(parseHash("#/admin/media/managed?q=Ignored")).toEqual({ name: "admin", area: "media", child: "managed" });
    expect(hashFor({ name: "admin", area: "media", child: "discover", query: "The Odyssey & more" })).toBe("/admin/media/discover?q=The%20Odyssey%20%26%20more");
    expect(parseHash(`#${hashFor({ name: "admin", area: "media", child: "discover", query: "Amélie / 2001?" })}`))
      .toEqual({ name: "admin", area: "media", child: "discover", query: "Amélie / 2001?" });
  });

  it("searches from the Control header and opens Discover with the text", async () => {
    desktopViewport = true;
    window.location.hash = "#/admin";
    renderApp();
    await screen.findByTestId("control-page-overview");
    const search = screen.getByRole("combobox", { name: "Search titles and settings" });
    fireEvent.change(search, { target: { value: "The Odyssey" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(await screen.findByText("Discover titles for The Odyssey")).toBeTruthy();
    expect(window.location.hash).toBe("#/admin/media/discover?q=The%20Odyssey");
  });

  it("keeps the header search out of Media", async () => {
    window.location.hash = "#/home";
    renderApp();
    await screen.findByTestId("home-page");
    expect(screen.queryByRole("combobox", { name: "Search titles and settings" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Search titles and settings" })).toBeNull();
  });

  it("maps favourites, playlists and playlist playback routes", () => {
    expect(parseHash("#/favourites")).toEqual({ name: "favourites" });
    expect(parseHash("#/playlists")).toEqual({ name: "playlists" });
    expect(parseHash("#/playlists/pl_a%2Fb")).toEqual({ name: "playlist", playlistId: "pl_a/b" });
    expect(parseHash("#/watch/f1?playlist=pl_1")).toEqual({ name: "player", fileId: "f1", playlistId: "pl_1" });
    expect(parseHash("#/watch/f1")).toEqual({ name: "player", fileId: "f1" });
    expect(hashFor({ name: "playlist", playlistId: "pl_a/b" })).toBe("/playlists/pl_a%2Fb");
    expect(hashFor({ name: "player", fileId: "f 1", playlistId: "pl_1" })).toBe("/watch/f%201?playlist=pl_1");
    expect(hashFor({ name: "player", fileId: "f1" })).toBe("/watch/f1");
  });

  it("opens mobile groups without navigating until the user picks a page", async () => {
    window.location.hash = "#/admin";
    renderApp();
    const menu = await screen.findByRole("button", { name: "Navigation menu" });
    fireEvent.click(menu);
    const media = screen.getByTestId("control-nav-media");
    fireEvent.click(media);
    expect(window.location.hash).toBe("#/admin");
    expect(media.getAttribute("aria-expanded")).toBe("true");
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByTestId("control-nav-acquisition"));
    expect(media.getAttribute("aria-expanded")).toBe("false");
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByTestId("control-nav-acquisition-indexers"));
    expect(window.location.hash).toBe("#/admin/acquisition/indexers");
    expect(menu.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps personal activity in Media and administration in Control", async () => {
    desktopViewport = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/onboarding")) {
        return new Response(JSON.stringify({ complete: true }), { status: 200 });
      }
      if (url.endsWith("/api/v1/version")) {
        return new Response(JSON.stringify({ version: "0.0.1-alpha.0", label: "0.0.1 Alpha" }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }));

    window.location.hash = "#/home";
    renderApp();
    await screen.findByTestId("home-page");

    expect(screen.queryByTestId("nav-settings")).toBeNull();
    expect(screen.queryByTestId("nav-discover")).toBeNull();
    await screen.findByText("0.0.1 Alpha");

    fireEvent.click(screen.getByTestId("nav-activity"));
    await screen.findByTestId("activity-page");
    expect(screen.getByRole("heading", { name: "My activity" })).toBeTruthy();
    expect(screen.queryByText("Queue view")).toBeNull();
    expect(screen.queryByText("Automation view")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Resume fixture" }));
    await screen.findByText("Player");
    // The player fills the window: no header, navigation or account footer.
    expect(screen.queryByRole("navigation", { name: "Media navigation" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Edit profile for/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to My activity" }));
    await screen.findByTestId("activity-page");
    expect(window.location.hash).toBe("#/activity");

    fireEvent.click(await screen.findByRole("button", { name: /Edit profile for/ }));
    fireEvent.click(await screen.findByTestId("open-control"));
    await screen.findByTestId("control-page-overview");
    expect(screen.getByRole("navigation", { name: "Control navigation" })).toBeTruthy();
    for (const area of ["overview", "media", "acquisition", "extensions", "people", "audit", "system"]) {
      expect(screen.getByTestId(`control-nav-${area}`)).toBeTruthy();
    }

    // A group heading only opens its pages. The page opens from the list.
    fireEvent.click(screen.getByTestId("control-nav-media"));
    expect(window.location.hash).toBe("#/admin");
    fireEvent.click(screen.getByTestId("control-nav-media-discover"));
    await screen.findByTestId("discover-page");
    expect(window.location.hash).toBe("#/admin/media/discover");
    expect(screen.getByTestId("control-nav-media-discover")).toBeTruthy();
    expect(screen.getByTestId("control-nav-media-metadata")).toBeTruthy();

    fireEvent.click(screen.getByTestId("control-nav-media-managed"));
    await screen.findByText("Managed titles view");
    expect(window.location.hash).toBe("#/admin/media/managed");

    fireEvent.click(screen.getByTestId("control-nav-media-metadata"));
    await screen.findByText("Metadata control");
    expect(window.location.hash).toBe("#/admin/media/metadata");

    fireEvent.click(screen.getByTestId("control-nav-acquisition"));
    expect(window.location.hash).toBe("#/admin/media/metadata");
    fireEvent.click(screen.getByTestId("control-nav-acquisition-indexers"));
    await screen.findByTestId("control-page-acquisition");
    expect(screen.getByText("Acquisition view: indexers")).toBeTruthy();
    expect(window.location.hash).toBe("#/admin/acquisition/indexers");
    expect(screen.getByTestId("control-nav-acquisition-torrent")).toBeTruthy();

    fireEvent.click(screen.getByTestId("control-nav-acquisition-torrent"));
    await screen.findByText("Acquisition view: torrent");
    expect(window.location.hash).toBe("#/admin/acquisition/torrent");

    fireEvent.click(screen.getByTestId("control-nav-audit"));
    fireEvent.click(screen.getByTestId("control-nav-audit-log"));
    await screen.findByTestId("control-page-audit");
    expect(screen.getByText("Audit view")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Audit log" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Trace" })).toBeTruthy();
    expect(window.location.hash).toBe("#/admin/audit/log");

    fireEvent.click(screen.getByRole("tab", { name: "Trace" }));
    expect(window.location.hash).toBe("#/admin/audit/trace");

    fireEvent.click(screen.getByTestId("back-to-media"));
    await screen.findByTestId("home-page");
  });

  it("keeps Discover inside administrator-only Control", async () => {
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", role: "viewer" } });
    window.location.hash = "#/admin/media/discover";

    renderApp();

    expect(await screen.findByRole("heading", { name: "Administrator access required" })).toBeTruthy();
    expect(screen.getByText("Control is only available to administrator accounts.")).toBeTruthy();
    expect(screen.queryByTestId("nav-discover")).toBeNull();
  });

  it("redirects the old Discover deep link into Control", async () => {
    window.location.hash = "#/discover";
    renderApp();

    await screen.findByTestId("discover-page");
    await waitFor(() => expect(window.location.hash).toBe("#/admin/media/discover"));
  });

  it("redirects the old audit deep link to the canonical Trace route", async () => {
    window.location.hash = "#/admin/audit/trajectories";
    renderApp();

    await screen.findByRole("tab", { name: "Trace" });
    await waitFor(() => expect(window.location.hash).toBe("#/admin/audit/trace"));
  });

  it("redirects the old Media switch link to Playback", async () => {
    window.location.hash = "#/admin/system/frontend";
    renderApp();

    expect(await screen.findByRole("switch", { name: "Enable Tantalar Media" })).toBeTruthy();
    await waitFor(() => expect(window.location.hash).toBe("#/admin/playback"));
  });

  it("resumes incomplete onboarding after an existing administrator signs in", async () => {
    vi.mocked(api.me)
      .mockReset()
      .mockResolvedValueOnce({ user: null })
      .mockResolvedValue({ user: { id: "admin-1", role: "admin" } });
    vi.mocked(api.onboarding).mockResolvedValue({
      steps: { libraries: { status: "pending" } },
      complete: false,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));

    renderApp();

    const signIn = await screen.findByRole("button", { name: "Sign in" });
    expect(api.onboarding).not.toHaveBeenCalled();

    fireEvent.click(signIn);

    expect((await screen.findByTestId("setup-page")).textContent).toContain("Setup resume");
    expect(api.me).toHaveBeenCalledTimes(2);
    expect(api.onboarding).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("home-page")).toBeNull();
  });

  it("persists the desktop icon rail and opens a rail group's pages without a route change", async () => {
    desktopViewport = true;
    window.location.hash = "#/home";
    renderApp();
    await screen.findByTestId("home-page");

    const initialHash = window.location.hash;
    const navigationHeader = document.querySelector(".tantalar-nav-header");
    const firstMediaLink = screen.getByTestId("nav-home");
    expect(navigationHeader).toBeTruthy();
    expect(Boolean(navigationHeader!.compareDocumentPosition(firstMediaLink) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Collapse navigation" }));
    expect(window.location.hash).toBe(initialHash);
    expect(localStorage.getItem("tantalar.navigation.collapsed.admin-1")).toBe("true");
    expect(screen.getByRole("button", { name: "Expand navigation" })).toBeTruthy();
    expect(document.querySelector(".tantalar-nav-header")).toBe(navigationHeader);
    expect(screen.getByTestId("nav-home").textContent).toBe("");

    fireEvent.click(screen.getByRole("button", { name: /Edit profile for/ }));
    fireEvent.click(await screen.findByTestId("open-control"));
    await screen.findByTestId("control-page-overview");
    // Control keeps one button, after its links, so Overview starts directly below the logo.
    const expand = screen.getByRole("button", { name: "Expand navigation" });
    expect(document.querySelectorAll(".tantalar-nav-header")).toHaveLength(1);
    expect(Boolean(screen.getByTestId("control-nav-system").compareDocumentPosition(expand) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    const railGroup = screen.getByTestId("control-nav-acquisition");
    fireEvent.click(railGroup);
    expect(window.location.hash).toBe("#/admin");
    expect(railGroup.getAttribute("aria-haspopup")).toBe("menu");
    fireEvent.click(await waitFor(() => {
      const item = document.querySelector<HTMLElement>('[data-testid="control-nav-acquisition-torrent"]');
      if (!item) throw new Error("rail menu is not open");
      return item;
    }));
    expect(window.location.hash).toBe("#/admin/acquisition/torrent");

    cleanup();
    renderApp();
    await screen.findByTestId("control-page-acquisition");
    expect(screen.getByRole("button", { name: "Expand navigation" })).toBeTruthy();

    cleanup();
    vi.mocked(api.me).mockResolvedValue({ user: { id: "admin-2", role: "admin" } });
    renderApp();
    await screen.findByTestId("control-page-acquisition");
    expect(screen.getByRole("button", { name: "Collapse navigation" })).toBeTruthy();
  });

  it("keeps the mobile drawer expanded even when the desktop preference is collapsed", async () => {
    localStorage.setItem("tantalar.navigation.collapsed.admin-1", "true");
    window.location.hash = "#/home";
    renderApp();
    await screen.findByTestId("home-page");

    expect(screen.queryByRole("button", { name: "Expand navigation" })).toBeNull();
    expect(screen.getByTestId("nav-home").textContent).toContain("Home");
    const menu = screen.getByRole("button", { name: "Navigation menu" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("ErrorBoundary", () => {
  it("offers a recovery action without exposing error details", () => {
    let shouldFail = true;
    const Broken = () => {
      if (shouldFail) throw new Error("private stack detail");
      return <p>Recovered</p>;
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(
      <ErrorBoundary onReset={() => { shouldFail = false; }}>
        <Broken />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("alert").textContent).not.toContain("private stack detail");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("Recovered")).toBeTruthy();
  });
});
