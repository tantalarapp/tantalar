/**
 * The account footer opens one routed account screen in Media and in Control.
 * Media has a visible light/dark switch.
 */
import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../src/api", () => ({
  api: {
    me: vi.fn(),
    metadataStatus: vi.fn().mockResolvedValue({ mode: "fixture" }),
    userProfile: vi.fn().mockResolvedValue({ user: { id: "admin-1", username: "admin", role: "admin", avatar: { preset: "smile" } } }),
    history: vi.fn().mockResolvedValue({ history: [] }),
    logout: vi.fn().mockResolvedValue(undefined),
    changeOwnUsername: vi.fn(),
    changeOwnPassword: vi.fn(),
    signOutOtherSessions: vi.fn(),
    version: vi.fn().mockResolvedValue({ version: "0.0.1-alpha.0", label: "0.0.1 Alpha" }),
    reportClientIncident: vi.fn().mockResolvedValue({ accepted: true }),
    bootstrapStatus: vi.fn().mockResolvedValue({ required: false }),
    onboarding: vi.fn(),
    diagnostics: vi.fn().mockResolvedValue({}),
    uiPreferences: vi.fn(),
    saveUiPreferences: vi.fn().mockResolvedValue({ saved: true }),
    profileAlbum: vi.fn().mockResolvedValue({ canManage: false, pictures: [], hiddenDefaults: [] }),
  },
}));

const theme = vi.hoisted(() => ({
  scheme: "dark" as "dark" | "light",
  saved: null as Record<string, string> | null,
  activeThemeId: null as string | null,
  setScheme: vi.fn(),
  activatePreset: vi.fn(),
}));
vi.mock("../src/theme/engine", () => ({
  useTheme: () => ({ saved: theme.saved, preview: null, scheme: theme.scheme, activeThemeId: theme.activeThemeId, setScheme: theme.setScheme, activatePreset: theme.activatePreset, themes: [] }),
  ThemeEngineProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("../src/pages/ProductPages", () => ({
  HomePage: () => <div data-testid="home-page">Media home</div>,
  CalendarPage: () => <div>Upcoming</div>,
  CatalogPage: ({ heading }: { heading: string }) => <div>{heading}</div>,
}));
vi.mock("../src/pages/MediaActivityPage", () => ({ MediaActivityPage: () => <div>My activity</div> }));
vi.mock("../src/pages/PlayerPage", () => ({ PlayerPage: () => <div>Player</div> }));
vi.mock("../src/shell/ControlSurface", () => ({
  CONTROL_AREAS: [{ value: "overview", label: "Overview" }, { value: "system", label: "System" }],
  childrenFor: () => [],
  ControlNavigation: () => <nav aria-label="Control areas" />,
  ControlPage: () => <div data-testid="control-page">Control overview</div>,
  isControlArea: (value?: string) => value === "overview" || value === "system",
  isControlChild: () => false,
}));
vi.mock("../src/pages/SetupPage", () => ({ SetupPage: () => <div>Setup</div> }));
vi.mock("../src/pages/SignInPage", () => ({ SignInPage: () => <div>Sign in page</div> }));

import { App, hashFor, parseHash } from "../src/App";
import { api } from "../src/api";

const storage = new Map<string, string>();

function renderApp(hash: string, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  window.location.hash = hash;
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
      matches: query.includes("min-width"),
      media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
    }),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  storage.clear();
  theme.scheme = "dark";
  theme.saved = null;
  theme.activeThemeId = null;
  theme.setScheme.mockReset().mockResolvedValue(true);
  theme.activatePreset.mockReset().mockResolvedValue(true);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() { return storage.size; },
  } satisfies Storage);
  vi.mocked(api.me).mockReset().mockResolvedValue({ user: { id: "admin-1", username: "admin", role: "admin" } });
  vi.mocked(api.onboarding).mockReset().mockResolvedValue({ steps: {}, complete: true });
  vi.mocked(api.uiPreferences).mockReset().mockResolvedValue({ preferences: { startPage: "media", mediaGlass: "frosted" } });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.location.hash = "";
  delete document.documentElement.dataset.surface;
});

describe("Media profile page", () => {
  it("maps the profile route", () => {
    expect(parseHash("#/profile")).toEqual({ name: "profile" });
    expect(hashFor({ name: "profile" })).toBe("/profile");
    expect(parseHash("#/admin/account")).toEqual({ name: "profile", surface: "control" });
    expect(hashFor({ name: "profile", surface: "control" })).toBe("/admin/account");
  });

  it("opens a routed page from the Media account footer with every existing setting", async () => {
    renderApp("#/home");
    await screen.findByTestId("home-page");
    fireEvent.click(screen.getByRole("button", { name: "Edit profile for admin" }));
    const page = await screen.findByTestId("profile-page");
    expect(window.location.hash).toBe("#/profile");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(page).getByRole("heading", { level: 1, name: "Your account" })).toBeTruthy();
    expect(within(page).getByText("Administrator")).toBeTruthy();
    // The header has the one switch to Control.
    expect(screen.getAllByRole("button", { name: /Control$/ })).toHaveLength(1);
    const start = await within(page).findByRole("combobox", { name: "Start page" }) as HTMLSelectElement;
    await waitFor(() => expect(start.value).toBe("media"));
    fireEvent.change(start, { target: { value: "control" } });
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledWith("admin-1", { startPage: "control" }));
    expect(await within(page).findByRole("group", { name: "Choose an avatar" })).toBeTruthy();
    expect(within(page).getByLabelText("Upload photo")).toBeTruthy();
    expect(within(page).queryByRole("button", { name: "Save picture" })).toBeNull();
    fireEvent.click(within(page).getByText("Clear", { exact: true }));
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledWith("admin-1", { mediaGlass: "clear" }));
    expect(within(page).getByRole("radiogroup", { name: "Colour mode" })).toBeTruthy();
    const footerButton = screen.getByRole("button", { name: "Edit profile for admin" });
    expect(footerButton.getAttribute("aria-current")).toBe("page");
    fireEvent.click(within(page).getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("dialog", { name: "Sign out of Tantalar?" })).toBeTruthy();
    expect(api.logout).not.toHaveBeenCalled();
  });

  it("shows viewers their page without the administrator start page", async () => {
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    expect(within(page).getByText("Viewer")).toBeTruthy();
    expect(screen.queryByTestId("open-control")).toBeNull();
    expect(within(page).queryByRole("combobox", { name: "Start page" })).toBeNull();
    expect(within(page).getByRole("radiogroup", { name: "Media glass" })).toBeTruthy();
  });

  it("opens the same screen inside Control and returns to the exact page", async () => {
    renderApp("#/admin/system?tab=runs");
    await screen.findByTestId("control-page");
    fireEvent.click(screen.getByRole("button", { name: "Edit profile for admin" }));
    const page = await screen.findByTestId("profile-page");
    expect(window.location.hash).toBe("#/admin/account");
    expect(document.documentElement.dataset.surface).toBe("control");
    expect(screen.getByRole("navigation", { name: "Control areas" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    for (const name of ["Picture", "Sign-in", "Preferences", "Watch history"]) expect(within(page).getByRole("region", { name })).toBeTruthy();
    expect(within(page).getByRole("radiogroup", { name: "Media glass" })).toBeTruthy();
    expect(await within(page).findByRole("combobox", { name: "Start page" })).toBeTruthy();
    expect(screen.queryByTestId("open-control")).toBeNull();
    // A second click on the footer must not replace the return page.
    fireEvent.click(screen.getByRole("button", { name: "Edit profile for admin" }));
    fireEvent.click(within(page).getByRole("button", { name: "Back" }));
    await screen.findByTestId("control-page");
    expect(window.location.hash).toBe("#/admin/system?tab=runs");
  });

  it("has no Back button after a direct link", async () => {
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    expect(within(page).queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("opens notifications and themes in Control from the Control screen", async () => {
    renderApp("#/admin/account");
    fireEvent.click(await screen.findByRole("button", { name: "Open notifications" }));
    await screen.findByTestId("control-page");
    expect(window.location.hash).toBe("#/admin/system/notifications");
    cleanup();
    renderApp("#/admin/account");
    fireEvent.click(await screen.findByRole("button", { name: "Open themes" }));
    expect(window.location.hash).toBe("#/admin/system/appearance");
  });

  it.each(["#/profile", "#/admin/account"])("keeps administrators in Control at %s when Media is disabled", async (hash) => {
    vi.mocked(api.onboarding).mockResolvedValue({ steps: {}, complete: true, mediaEnabled: false } as never);
    renderApp(hash);
    const page = await screen.findByTestId("profile-page");
    expect(document.documentElement.dataset.surface).toBe("control");
    expect(within(page).queryByRole("radiogroup", { name: "Media glass" })).toBeNull();
    expect(within(page).queryByRole("combobox", { name: "Start page" })).toBeNull();
    expect(within(page).getByRole("button", { name: "Change password" })).toBeTruthy();
  });

  it("gives viewers their own Media screen at the Control address, also when Media is disabled", async () => {
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    vi.mocked(api.onboarding).mockResolvedValue({ steps: {}, complete: true, mediaEnabled: false } as never);
    renderApp("#/admin/account");
    const page = await screen.findByTestId("profile-page");
    expect(document.documentElement.dataset.surface).toBe("media");
    expect(screen.queryByRole("navigation", { name: "Control areas" })).toBeNull();
    expect(within(page).getByRole("button", { name: "Change password" })).toBeTruthy();
    expect(within(page).getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(within(page).queryByRole("button", { name: "Open themes" })).toBeNull();
    expect(within(page).queryByRole("radiogroup", { name: "Media glass" })).toBeNull();
  });

  it("shows the account role in the footer", async () => {
    renderApp("#/home");
    await screen.findByTestId("home-page");
    const footer = screen.getByRole("button", { name: "Edit profile for admin" });
    expect(within(footer).getByText("admin")).toBeTruthy();
    expect(within(footer).getByText("Admin")).toBeTruthy();
  });
});

describe("Profile appearance", () => {
  it("lets viewers apply a built-in theme to their own account", async () => {
    const { BUILT_IN_THEMES } = await import("../src/theme/tokens");
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    const themes = within(page).getByRole("group", { name: "Theme" });
    expect(within(themes).getAllByRole("button")).toHaveLength(BUILT_IN_THEMES.length);
    // The untouched default account uses the Tantalar theme.
    expect(within(themes).getByRole("button", { name: "Use Tantalar theme" }).getAttribute("aria-pressed")).toBe("true");
    const paper = BUILT_IN_THEMES.find(preset => preset.scheme === "light")!;
    fireEvent.click(within(themes).getByRole("button", { name: `Use ${paper.name} theme` }));
    await waitFor(() => expect(theme.activatePreset).toHaveBeenCalledWith(paper.scheme, paper.tokens));
    expect(screen.queryByTestId("open-control")).toBeNull();
  });

  it("shows a refreshed avatar without overwriting an unsaved upload", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const refresh = (preset: string) => client.setQueryData(["profile", "admin-1"], { user: { avatar: { preset } } });
    refresh("owl");
    renderApp("#/profile", client);
    const page = await screen.findByTestId("profile-page");
    const picture = () => page.querySelector(".tantalar-profile-picture");
    expect(picture()?.getAttribute("data-preset")).toBe("owl");
    refresh("cat");
    await waitFor(() => expect(picture()?.getAttribute("data-preset")).toBe("cat"));
    const file = new File(["photo"], "picture.png", { type: "image/png" });
    fireEvent.change(within(page).getByLabelText("Upload photo"), { target: { files: [file] } });
    await within(page).findByText("Unsaved picture");
    refresh("robot");
    await waitFor(() => expect(document.querySelector(".tantalar-account-footer [data-preset=robot]")).toBeTruthy());
    expect(picture()?.querySelector("img")?.src).toMatch(/^data:image/);
    fireEvent.click(within(page).getByRole("button", { name: "Revert" }));
    await waitFor(() => expect(picture()?.getAttribute("data-preset")).toBe("robot"));
  });

  it("describes a selected preset as the current theme", async () => {
    const { BUILT_IN_THEMES } = await import("../src/theme/tokens");
    theme.saved = { ...BUILT_IN_THEMES.find(preset => preset.id === "forest")!.tokens };
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    expect(within(page).getByText(/replaces your current theme/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to light mode" }));
    expect(await screen.findByRole("dialog", { name: "Replace your current theme?" })).toBeTruthy();
  });

  it("reports a theme that could not be saved", async () => {
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    theme.activatePreset.mockRejectedValue(new Error("offline"));
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    fireEvent.click(within(page).getByRole("button", { name: "Use Midnight blue theme" }));
    expect(await within(page).findByText("Could not save your theme. Try again.")).toBeTruthy();
  });

  it("keeps theme editing in Control for administrators", async () => {
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    expect(within(page).queryByRole("group", { name: "Theme" })).toBeNull();
    fireEvent.click(within(page).getByRole("button", { name: "Open themes" }));
    expect(await screen.findByTestId("control-page")).toBeTruthy();
  });

  it("shows one profile picture, one footer theme button and the colour mode selector", async () => {
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    await within(page).findByRole("group", { name: "Choose an avatar" });
    expect(page.querySelectorAll(".tantalar-profile-picture").length).toBe(1);
    // The footer keeps its single theme button; the page uses the labelled selector.
    expect(screen.getAllByRole("button", { name: /^Switch to (light|dark) mode$/ })).toHaveLength(1);
    expect(within(page).getByRole("radiogroup", { name: "Colour mode" })).toBeTruthy();
  });
});

describe("Account security", () => {
  it.each(["#/admin/account", "#/profile"])("renames the account without a password and updates the page and footer at %s", async hash => {
    vi.mocked(api.changeOwnUsername).mockResolvedValueOnce({ username: "Avery" });
    renderApp(hash);
    const page = await screen.findByTestId("profile-page");
    fireEvent.click(within(page).getByRole("button", { name: "Change username" }));
    const form = within(page).getByRole("form", { name: "Change username" });
    const field = within(form).getByRole("textbox", { name: "New username" }) as HTMLInputElement;
    expect(field.value).toBe("admin");
    expect(form.querySelector("input[type=password]")).toBeNull();
    const save = within(form).getByRole("button", { name: "Save username" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "  " } });
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: " Avery " } });
    fireEvent.click(save);
    expect(api.changeOwnUsername).toHaveBeenCalledWith("admin", "Avery");
    await screen.findByRole("button", { name: "Edit profile for Avery" });
    expect(page.querySelector("header")?.textContent).toContain("Avery");
    expect(within(page).queryByRole("form", { name: "Change username" })).toBeNull();
    expect(api.logout).not.toHaveBeenCalled();
  });

  it("keeps a rejected username editable and lets a viewer cancel", async () => {
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    vi.mocked(api.changeOwnUsername).mockRejectedValueOnce(new Error("That username is already in use."));
    renderApp("#/profile");
    const button = () => screen.getByRole("button", { name: "Change username" });
    await screen.findByTestId("profile-page");
    fireEvent.click(button());
    const field = screen.getByRole("textbox", { name: "New username" }) as HTMLInputElement;
    fireEvent.change(field, { target: { value: "taken" } });
    fireEvent.submit(field.form!);
    await screen.findByText("That username is already in use.");
    expect(field.value).toBe("taken");
    expect(document.activeElement).toBe(field);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(button()));
    fireEvent.click(button());
    expect((screen.getByLabelText("New username") as HTMLInputElement).value).toBe("viewer");
    expect(api.changeOwnUsername).toHaveBeenCalledTimes(1);
  });

  const openForm = async () => {
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    fireEvent.click(within(page).getByRole("button", { name: "Change password" }));
    const form = within(page).getByRole("form", { name: "Change password" });
    const fill = (current: string, next: string, repeat = next) => {
      fireEvent.change(within(form).getByLabelText("Current password"), { target: { value: current } });
      fireEvent.change(within(form).getByLabelText("New password"), { target: { value: next } });
      fireEvent.change(within(form).getByLabelText("Repeat new password"), { target: { value: repeat } });
      fireEvent.submit(form);
    };
    return { page, form, fill };
  };

  it("checks the fields before it sends anything", async () => {
    const { form, fill } = await openForm();
    fill("", "password-new-1");
    expect(within(form).getByText("Enter your current password")).toBeTruthy();
    expect(document.activeElement).toBe(within(form).getByLabelText("Current password"));
    fill("password-old-1", "short");
    expect(within(form).getByText("Use at least 8 characters")).toBeTruthy();
    expect(within(form).queryByText("At least 8 characters")).toBeNull();
    fill("password-old-1", "password-new-1", "password-new-2");
    expect(within(form).getByText("The passwords do not match")).toBeTruthy();
    expect(document.activeElement).toBe(within(form).getByLabelText("Repeat new password"));
    expect(api.changeOwnPassword).not.toHaveBeenCalled();
  });

  it("marks a wrong current password, then saves and closes the form", async () => {
    vi.mocked(api.changeOwnPassword)
      .mockRejectedValueOnce(Object.assign(new Error("no"), { status: 403, code: "current_password_incorrect" }))
      .mockResolvedValueOnce({ saved: true });
    const { page, form, fill } = await openForm();
    fill("password-old-1", "password-new-1");
    expect(await within(form).findByText("That is not your current password")).toBeTruthy();
    expect(document.activeElement).toBe(within(form).getByLabelText("Current password"));
    await waitFor(() => expect((within(form).getByLabelText("Current password") as HTMLInputElement).readOnly).toBe(false));
    fill("password-old-2", "password-new-1");
    expect(await within(page).findByText("Password changed. Your other devices were signed out")).toBeTruthy();
    expect(api.changeOwnPassword).toHaveBeenLastCalledWith("password-old-2", "password-new-1");
    expect(within(page).queryByRole("form", { name: "Change password" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(within(page).getByRole("button", { name: "Change password" })));
  });

  it("tells a signed-out device what to do", async () => {
    vi.mocked(api.changeOwnPassword).mockRejectedValueOnce(Object.assign(new Error("unauthorized"), { status: 401 }));
    const { form, fill } = await openForm();
    fill("password-old-1", "password-new-1");
    expect((await within(form).findByRole("alert")).textContent).toBe("This device was signed out. Reload the page and sign in again");
  });

  it("asks before it signs out the other devices and keeps a failure in the dialog", async () => {
    vi.mocked(api.signOutOtherSessions).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ revoked: 2 });
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    fireEvent.click(within(page).getByRole("button", { name: "Sign out others" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign out your other devices?" });
    expect(api.signOutOtherSessions).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out others" }));
    expect(await within(dialog).findByText("offline")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out others" }));
    expect(await within(page).findByText("Your other devices were signed out")).toBeTruthy();
    expect(api.logout).not.toHaveBeenCalled();
  });
});

describe("Media light and dark switch", () => {
  it("switches the scheme from a single account footer button and marks the Media surface", async () => {
    renderApp("#/home");
    await screen.findByTestId("home-page");
    expect(document.documentElement.dataset.surface).toBe("media");
    const header = screen.getByRole("banner");
    expect(within(header).queryByRole("radiogroup")).toBeNull();
    expect(within(header).queryByText("Control")).toBeNull();
    const mode = screen.getByRole("button", { name: "Switch to light mode" });
    expect(mode.closest(".tantalar-account-footer")).toBeTruthy();
    fireEvent.click(mode);
    expect(theme.setScheme).toHaveBeenCalledWith("light");
  });

  it("does not add the switch to Control", async () => {
    renderApp("#/admin");
    await screen.findByTestId("control-page");
    expect(within(screen.getByRole("banner")).queryByRole("radiogroup", { name: "Colour mode" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Switch to light mode" })).toBeNull();
    expect(document.documentElement.dataset.surface).toBe("control");
  });

  it("warns on the profile page before a custom theme is replaced", async () => {
    renderApp("#/profile");
    const page = await screen.findByTestId("profile-page");
    expect(within(page).queryByText(/replaces your current theme/)).toBeNull();
    cleanup();
    theme.saved = { "color-primary": "#edbcff" };
    theme.activeThemeId = "custom";
    renderApp("#/profile");
    expect(await within(await screen.findByTestId("profile-page")).findByText(/replaces your current theme/)).toBeTruthy();
  });

  it("asks before the switch replaces a custom theme", async () => {
    theme.saved = { "color-primary": "#edbcff" };
    renderApp("#/home");
    await screen.findByTestId("home-page");
    const mode = screen.getByRole("button", { name: "Switch to light mode" });
    fireEvent.click(mode);
    let dialog = await screen.findByRole("dialog", { name: "Replace your current theme?" });
    expect(theme.setScheme).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep current theme" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Replace your current theme?" })).toBeNull());
    expect(theme.setScheme).not.toHaveBeenCalled();
    fireEvent.click(mode);
    dialog = await screen.findByRole("dialog", { name: "Replace your current theme?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Light" }));
    expect(theme.setScheme).toHaveBeenCalledWith("light");
  });

  it("switches the built-in Tantalar preset without asking", async () => {
    const { TANTALAR_TOKENS } = await import("../src/theme/tokens");
    theme.saved = { ...TANTALAR_TOKENS };
    renderApp("#/home");
    await screen.findByTestId("home-page");
    const mode = screen.getByRole("button", { name: "Switch to light mode" });
    fireEvent.click(mode);
    expect(theme.setScheme).toHaveBeenCalledWith("light");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("chooses a mode on the profile track and spreads the new colours from the control", async () => {
    const started: Array<() => void> = [];
    const doc = document as Document & { startViewTransition?: unknown };
    doc.startViewTransition = vi.fn((update: () => void) => {
      started.push(update);
      expect(document.documentElement.dataset.schemeChange).toBe("");
      expect(document.documentElement.style.getPropertyValue("--tantalar-scheme-r")).toMatch(/px$/);
      update();
      return { finished: Promise.resolve() };
    });
    try {
      renderApp("#/profile");
      const page = await screen.findByTestId("profile-page");
      const group = within(page).getByRole("radiogroup", { name: "Colour mode" });
      expect((within(group).getByRole("radio", { name: "Dark" }) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(within(group).getByRole("radio", { name: "Light" }));
      expect(started).toHaveLength(1);
      expect(theme.setScheme).toHaveBeenCalledWith("light");
      await waitFor(() => expect(document.documentElement.dataset.schemeChange).toBeUndefined());
    } finally {
      delete doc.startViewTransition;
    }
  });

  it("swaps the scheme at once when motion is reduced", async () => {
    const transition = vi.fn();
    (document as Document & { startViewTransition?: unknown }).startViewTransition = transition;
    const matchMedia = window.matchMedia;
    window.matchMedia = vi.fn((query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
    try {
      renderApp("#/home");
      await screen.findByTestId("home-page");
      fireEvent.click(screen.getByRole("button", { name: "Switch to light mode" }));
      expect(theme.setScheme).toHaveBeenCalledWith("light");
      expect(transition).not.toHaveBeenCalled();
    } finally {
      window.matchMedia = matchMedia;
      delete (document as Document & { startViewTransition?: unknown }).startViewTransition;
    }
  });

  it("marks Notifications as the current page", async () => {
    renderApp("#/preferences");
    const bell = await screen.findByTestId("nav-notifications");
    expect(bell.getAttribute("aria-current")).toBe("page");
  });

  it("switches between Media and Control with one header button on each side", async () => {
    renderApp("#/home");
    await screen.findByTestId("home-page");
    const footer = document.querySelector(".tantalar-account-footer") as HTMLElement;
    expect(within(footer).getAllByRole("button").map((button) => button.getAttribute("aria-label")).slice(1)).toEqual(["Switch to light mode", "Notifications", "Sign out"]);
    const control = screen.getByRole("button", { name: "Open Control" });
    expect(control.closest("header")).toBeTruthy();
    expect(control.getAttribute("title")).toBe("Open Control");
    expect(control.textContent).toBe("");
    // Keyboard: the button takes focus and Enter opens the Control overview.
    control.focus();
    expect(document.activeElement).toBe(control);
    await userEvent.setup().keyboard("{Enter}");
    await screen.findByTestId("control-page");
    expect(window.location.hash).toBe("#/admin");
    expect(screen.queryByRole("button", { name: "Open Control" })).toBeNull();
    const header = screen.getByRole("banner");
    expect(within(header).queryByText("Setup")).toBeNull();
    const media = screen.getByRole("button", { name: "Back to Media" });
    expect(header.contains(media)).toBe(true);
    expect(media.getAttribute("title")).toBe("Back to Media");
    expect(media.textContent).toBe("");
    fireEvent.click(media);
    await screen.findByTestId("home-page");
  });

  it("offers no switch to Media while Media is disabled", async () => {
    vi.mocked(api.onboarding).mockResolvedValue({ steps: {}, complete: true, mediaEnabled: false });
    renderApp("#/admin");
    await screen.findByTestId("control-page");
    expect(screen.queryByRole("button", { name: "Back to Media" })).toBeNull();
  });

  it("hides the switch in the player", async () => {
    renderApp("#/watch/f-1");
    await screen.findByText("Player");
    expect(screen.queryByRole("button", { name: "Open Control" })).toBeNull();
  });

  it("never shows Open Control to viewers", async () => {
    vi.mocked(api.me).mockResolvedValue({ user: { id: "viewer-1", username: "viewer", role: "viewer" } });
    renderApp("#/home");
    await screen.findByTestId("home-page");
    expect(screen.queryByRole("button", { name: "Open Control" })).toBeNull();
  });

  it("reports a scheme that could not be saved", async () => {
    theme.setScheme.mockRejectedValue(new Error("offline"));
    renderApp("#/home");
    await screen.findByTestId("home-page");
    const mode = screen.getByRole("button", { name: "Switch to light mode" });
    fireEvent.click(mode);
    expect(await screen.findByText("Could not save your colour mode. Try again.")).toBeTruthy();
  });
});

describe("Play button colour", () => {
  it("keeps Play text readable on the accent in every built-in palette", async () => {
    const { BUILT_IN_THEMES, contrastRatio, resolveThemeTokens } = await import("../src/theme/tokens");
    const palettes = [resolveThemeTokens("dark"), resolveThemeTokens("light"), ...BUILT_IN_THEMES.map(preset => resolveThemeTokens(preset.scheme, preset.tokens))];
    for (const palette of palettes) {
      expect(contrastRatio(palette["color-primary"]!, palette["color-primary-contrast"]!)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
