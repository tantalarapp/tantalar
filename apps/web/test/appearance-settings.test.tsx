import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { NotificationProvider } from "../src/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../src/api";
import { AppearanceSettings } from "../src/pages/SettingsPage";
import { ThemeEngineProvider } from "../src/theme/engine";
import { ActionNotice } from "../src/components/ActionNotice";
import { themeStorageKey } from "../src/theme/sync";
import {
  BUILT_IN_THEMES,
  DEFAULT_TOKENS,
  applyTokens,
  readableTextOn,
  resolveThemeTokens,
  validateThemeContrast,
  validateThemeDraftContrast,
} from "../src/theme/tokens";

vi.mock("../src/api", () => ({
  api: {
    uiPreferences: vi.fn(),
    saveUiPreferences: vi.fn(),
    themes: vi.fn(),
    saveTheme: vi.fn(),
    events: vi.fn(),
  },
}));

vi.mock("../src/admin/views", () => ({
  DensityToggle: () => <span>Comfortable density</span>,
}));

vi.mock("../src/components/LibraryManager", () => ({
  LibraryManager: () => null,
}));

vi.mock("../src/components/ActionNotice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/ActionNotice")>();
  return { ...actual, ActionNotice: vi.fn(actual.ActionNotice) };
});

const mockApi = vi.mocked(api, true);

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark", tokenOverrides: {} } });
  mockApi.saveUiPreferences.mockResolvedValue({ preferences: {} });
  mockApi.themes.mockResolvedValue({ themes: [] });
  mockApi.saveTheme.mockResolvedValue({ theme: { id: "theme-1" } });
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("style");
});

async function renderAppearance() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { render(
    <StrictMode><MantineProvider><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
      <QueryClientProvider client={client}>
        <ThemeEngineProvider adminId="admin-1">
          <AppearanceSettings adminId="admin-1" />
        </ThemeEngineProvider>
      </QueryClientProvider>
    </NotificationProvider></MantineProvider></StrictMode>,
  ); });
  await waitFor(() => expect(mockApi.themes).toHaveBeenCalled());
}

async function editHex(label: string, value: string) {
  const trigger = screen.getByRole("button", { name: `Edit ${label}` });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  fireEvent.change(await screen.findByLabelText(`${label} hex value`), { target: { value } });
}

describe("Appearance settings", () => {
  it("blocks a low-contrast player accent and marks its field", async () => {
    await renderAppearance();
    fireEvent.click(screen.getByRole("button", { name: "Advanced appearance" }));
    fireEvent.change(screen.getByLabelText("Player accent and focus"), { target: { value: "#404040" } });
    fireEvent.click(screen.getByTestId("save-theme"));
    await waitFor(() => expect(screen.getByLabelText("Player accent and focus").getAttribute("aria-invalid")).toBe("true"));
    expect(mockApi.saveTheme).not.toHaveBeenCalled();
    expect(mockApi.saveUiPreferences).not.toHaveBeenCalled();
    expect(screen.getAllByText(/Player accent needs more contrast/).length).toBeGreaterThan(0);
  });

  it.each(["rgb(255,255,255)"])("saves a radius-only edit with saved text %s", async color => {
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark", tokenOverrides: { "color-text": color } } });
    await renderAppearance();
    fireEvent.click(screen.getByRole("button", { name: "Advanced appearance" }));
    fireEvent.change(screen.getByLabelText("Corner radius"), { target: { value: "12px" } });
    fireEvent.click(screen.getByTestId("save-theme"));
    await waitFor(() => expect(mockApi.saveTheme).toHaveBeenCalledWith(null, expect.any(String), expect.objectContaining({
      "--tantalar-color-text": color, "--tantalar-radius-md": "12px",
    })));
  });

  it.each([
    { saved: { "color-bg": "white" }, draft: { "color-text": "#eef0f6" }, key: "color-text",
      message: "Saved Page background must use #RRGGBB before you change Text." },
    { saved: { "color-media-surface": "rgb(34,38,52)" }, draft: { "color-media-accent": "#80b4ff" }, key: "color-media-accent",
      message: "Saved Player panels must use #RRGGBB before you change Player accent and focus." },
  ])("identifies the saved contrast partner for $key", ({ saved, draft, key, message }) => {
    expect(validateThemeDraftContrast(resolveThemeTokens("dark", saved, draft), draft)[key]).toBe(message);
  });

  it("names the saved role that blocks an affected background change", async () => {
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark", tokenOverrides: { "color-text": "#fff" } } });
    await renderAppearance();
    await editHex("Background", "#20242e");
    fireEvent.click(screen.getByTestId("save-theme"));
    const message = "Saved Text must use #RRGGBB before you change Page background.";
    await waitFor(() => expect(screen.getAllByText(message).length).toBeGreaterThan(0));
    expect(screen.getByLabelText("Background hex value").getAttribute("aria-invalid")).toBe("true");
    expect(mockApi.saveTheme).not.toHaveBeenCalled();
  });

  it.each(["#ffffffff"])("rejects a changed player accent %s with a format message", async color => {
    await renderAppearance();
    fireEvent.click(screen.getByRole("button", { name: "Advanced appearance" }));
    fireEvent.change(screen.getByLabelText("Player accent and focus"), { target: { value: color } });
    fireEvent.click(screen.getByTestId("save-theme"));
    await waitFor(() => expect(screen.getAllByText(/Player accent and focus must use #RRGGBB/).length).toBeGreaterThan(0));
    expect(screen.getByLabelText("Player accent and focus").getAttribute("aria-invalid")).toBe("true");
    expect(mockApi.saveTheme).not.toHaveBeenCalled();
  });

  it("opens Advanced when a hidden draft field fails contrast validation", async () => {
    await renderAppearance();
    fireEvent.click(screen.getByRole("button", { name: "Advanced appearance" }));
    const file = { text: vi.fn().mockResolvedValue(JSON.stringify({ tokens: { "color-media-accent": "#404040" } })) } as unknown as File;
    fireEvent.drop(screen.getByTestId("import-theme-dropzone"), { dataTransfer: { files: [file] } });
    await waitFor(() => expect((screen.getByLabelText("Player accent and focus") as HTMLInputElement).value).toBe("#404040"));
    fireEvent.click(screen.getByRole("button", { name: "Hide advanced" }));
    expect(screen.queryByLabelText("Player accent and focus")).toBeNull();
    fireEvent.click(screen.getByTestId("save-theme"));
    const field = await screen.findByLabelText("Player accent and focus");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("button", { name: "Hide advanced" }).getAttribute("aria-expanded")).toBe("true");
    expect(mockApi.saveTheme).not.toHaveBeenCalled();
  });

  it("reports only the second quick local preset action", async () => {
    await renderAppearance();
    let release!: () => void;
    let server: Record<string, unknown> = {};
    mockApi.saveUiPreferences.mockImplementationOnce((_id, preferences) => new Promise((done) => {
      release = () => { server = preferences; done({ saved: true }); };
    })).mockImplementation(async (_id, preferences) => { server = preferences; return { saved: true }; });
    fireEvent.click(screen.getByRole("button", { name: "Use Graphite theme" }));
    await waitFor(() => expect(mockApi.saveUiPreferences).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Use Sage light theme" }));
    try {
      expect(mockApi.saveUiPreferences).toHaveBeenCalledTimes(1);
      await act(async () => release());
      expect(await screen.findByText("Sage light applied.")).toBeTruthy();
      expect(screen.queryByText("Graphite applied.")).toBeNull();
      expect(screen.queryByTestId("theme-errors")).toBeNull();
      expect(server.tokenOverrides).toEqual(BUILT_IN_THEMES.find((preset) => preset.id === "sage-light")!.tokens);
      expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe(server.colorScheme);
    } finally {
      await act(async () => release());
    }
  });

  it.each(["success", "error"])("clears old %s feedback after an external change without clearing the draft", async (kind) => {
    await renderAppearance();
    if (kind === "success") {
      fireEvent.click(screen.getByRole("button", { name: "Use Sage light theme" }));
      expect(await screen.findByText("Sage light applied.")).toBeTruthy();
    } else {
      await editHex("Accent", "#80b4ff");
      mockApi.saveUiPreferences.mockRejectedValueOnce(new Error("Save failed."));
      fireEvent.click(screen.getByTestId("save-theme"));
      expect(await screen.findByText("Save failed.")).toBeTruthy();
    }
    fireEvent.change(screen.getByLabelText("Theme name"), { target: { value: "Keep this draft" } });
    const preview = screen.getByRole("region", { name: "Tantalar preview" });
    const draftPrimary = preview.style.getPropertyValue("--tantalar-color-primary");
    const current = JSON.parse(localStorage.getItem(themeStorageKey("admin-1")) ?? "null");
    act(() => window.dispatchEvent(new StorageEvent("storage", {
      key: themeStorageKey("admin-1"), storageArea: localStorage,
      newValue: JSON.stringify({ version: (current?.version ?? 0) + 1, source: "peer", colorScheme: "dark", themeId: "peer", tokenOverrides: {} }),
    })));
    expect(vi.mocked(ActionNotice).mock.calls.filter(([props]) => props.title === "Appearance").at(-1)?.[0].message).toBeNull();
    expect(screen.queryByText("Save failed.")).toBeNull();
    expect((screen.getByLabelText("Theme name") as HTMLInputElement).value).toBe("Keep this draft");
    if (kind === "error") expect(preview.style.getPropertyValue("--tantalar-color-primary")).toBe(draftPrimary);
  });

  it("shows the scheme-save error and restores the previous theme", async () => {
    await renderAppearance();
    mockApi.saveUiPreferences.mockRejectedValue(new Error("Preference save failed."));
    fireEvent.change(screen.getByTestId("scheme-select"), { target: { value: "light" } });
    expect(await screen.findByText("Preference save failed.")).toBeTruthy();
    expect((screen.getByTestId("scheme-select") as HTMLSelectElement).value).toBe("dark");
    expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe("dark");
  });

  it("ships complete presets that pass the shared contrast gate", () => {
    expect(new Set(BUILT_IN_THEMES.map((preset) => preset.id)).size).toBe(BUILT_IN_THEMES.length);
    for (const preset of BUILT_IN_THEMES) {
      expect(Object.keys(preset.tokens).sort()).toEqual(Object.keys(DEFAULT_TOKENS).sort());
      expect(validateThemeContrast(preset.tokens), preset.name).toEqual([]);
    }
  });

  it("holds player focus and accent to a 3:1 contrast boundary", () => {
    expect(validateThemeContrast({ "color-media-accent": "#707070" })).toEqual([]);
    const errors = validateThemeContrast({ "color-media-accent": "#606060" });
    expect(errors).toHaveLength(2);
    expect(errors.every(error => error.includes("Player accent") && error.includes("Use 3:1"))).toBe(true);
  });

  it("makes Tantalar the default theme and applies brand details only to it", async () => {
    const [tantalar, midnight] = BUILT_IN_THEMES;
    expect(resolveThemeTokens("dark")).toEqual(tantalar!.tokens);
    // Brand details follow only the exact Tantalar palette.
    const root = document.documentElement;
    applyTokens(root, resolveThemeTokens("dark"));
    expect(root.hasAttribute("data-tantalar-brand")).toBe(true);
    applyTokens(root, resolveThemeTokens("dark", { "color-primary": "#ff8800" }));
    expect(root.hasAttribute("data-tantalar-brand")).toBe(false);
    applyTokens(root, resolveThemeTokens("dark", midnight!.tokens));
    expect(root.hasAttribute("data-tantalar-brand")).toBe(false);
    applyTokens(root, resolveThemeTokens("light"));
    expect(root.hasAttribute("data-tantalar-brand")).toBe(false);

    await renderAppearance();
    const card = screen.getByRole("button", { name: "Use Tantalar theme" });
    expect(card.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Use Midnight blue theme" }).getAttribute("aria-pressed")).toBe("false");
    expect(card.querySelector(".tantalar-preset__mock[data-brand] .tantalar-preset__mark")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use Midnight blue theme" }).querySelector("[data-brand]")).toBeNull();
    expect(root.hasAttribute("data-tantalar-brand")).toBe(true);
    root.removeAttribute("data-tantalar-brand");
  });

  it("expands one colour card inline at a time", async () => {
    await renderAppearance();
    fireEvent.click(screen.getByRole("button", { name: "Edit Accent" }));
    expect(await screen.findByTestId("color-primary-editor")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit Accent" }).getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Edit Text" }));
    expect(await screen.findByTestId("color-text-editor")).toBeTruthy();
    expect(screen.queryByTestId("color-primary-editor")).toBeNull();
  });

  it("applies a complete built-in preset without creating a custom theme", async () => {
    await renderAppearance();
    fireEvent.click(screen.getByRole("button", { name: "Use Sage light theme" }));

    await waitFor(() => expect(mockApi.saveUiPreferences).toHaveBeenCalledWith(
      "admin-1",
      expect.objectContaining({
        colorScheme: "light",
        themeId: null,
        tokenOverrides: BUILT_IN_THEMES.find((preset) => preset.id === "sage-light")!.tokens,
      }),
    ));
    expect((await screen.findByText("Sage light applied.")).closest("article")?.getAttribute("role")).toBe("status");
    expect(mockApi.saveTheme).not.toHaveBeenCalled();
  });

  it("keeps custom colour drafts inside the representative preview", async () => {
    const resolved = resolveThemeTokens("dark", { "color-surface": "#20242f" }, { "color-primary": "#5da2ff" });
    expect(resolved["color-bg"]).toBe("#10121a");
    expect(resolved["color-surface"]).toBe("#20242f");
    expect(resolved["color-primary"]).toBe("#5da2ff");

    await renderAppearance();
    const preview = screen.getByRole("region", { name: "Tantalar preview" });
    const rootPrimary = document.documentElement.style.getPropertyValue("--tantalar-color-primary");
    const rootText = document.documentElement.style.getPropertyValue("--tantalar-color-text");

    await editHex("Accent", "#5da2ff");
    await waitFor(() => {
      expect(preview.style.getPropertyValue("--tantalar-color-primary")).toBe("#5da2ff");
      expect(preview.style.getPropertyValue("--tantalar-color-primary-contrast"))
        .toBe(readableTextOn("#5da2ff"));
      expect(document.documentElement.style.getPropertyValue("--tantalar-color-primary")).toBe(rootPrimary);
    });

    await editHex("Text", "#f0e8d6");
    await waitFor(() => {
      expect(preview.style.getPropertyValue("--tantalar-color-text")).toBe("#f0e8d6");
      expect(document.documentElement.style.getPropertyValue("--tantalar-color-text")).toBe(rootText);
    });
  });

  it("blocks a low-contrast custom palette until the field is corrected", async () => {
    expect(validateThemeContrast(resolveThemeTokens("dark", undefined, { "color-bg": "#ffffff" })).length).toBeGreaterThan(0);
    await renderAppearance();

    await editHex("Text", "#10121a");
    fireEvent.change(screen.getByLabelText("Theme name"), { target: { value: "Low contrast" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByTestId("save-theme") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("save-theme"));
    await waitFor(() => expect(screen.getByLabelText("Text hex value").getAttribute("aria-invalid")).toBe("true"));
    expect(mockApi.saveTheme).not.toHaveBeenCalled();
    await editHex("Text", "#eef0f6");
    fireEvent.click(screen.getByTestId("save-theme"));
    await waitFor(() => expect(mockApi.saveTheme).toHaveBeenCalledWith(
      null, "Low contrast", expect.objectContaining({ "--tantalar-color-text": "#eef0f6" }),
    ));
  });

  it("imports theme JSON by drop and exposes native import and export controls", async () => {
    await renderAppearance();
    fireEvent.click(screen.getByRole("button", { name: "Advanced appearance" }));

    const input = screen.getByLabelText("Import theme") as HTMLInputElement;
    const dropzone = screen.getByTestId("import-theme-dropzone");
    expect(screen.getByRole("button", { name: "Export theme" })).toBeTruthy();
    expect(input.type).toBe("file");
    expect(input.accept).toContain(".json");

    const file = {
      text: vi.fn().mockResolvedValue(JSON.stringify({ tokens: { "color-primary": "#123456" } })),
    } as unknown as File;
    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });

    const preview = screen.getByRole("region", { name: "Tantalar preview" });
    await waitFor(() => expect(preview.style.getPropertyValue("--tantalar-color-primary")).toBe("#123456"));
  });

  it("saves a named theme and reverts later preview changes", async () => {
    await renderAppearance();
    const preview = screen.getByRole("region", { name: "Tantalar preview" });
    const rootPrimary = document.documentElement.style.getPropertyValue("--tantalar-color-primary");
    await editHex("Accent", "#5da2ff");
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-primary")).toBe(rootPrimary);
    fireEvent.change(screen.getByLabelText("Theme name"), { target: { value: "Quiet blue" } });
    fireEvent.click(screen.getByTestId("save-theme"));

    await waitFor(() => expect(mockApi.saveTheme).toHaveBeenCalledWith(
      null,
      "Quiet blue",
      expect.objectContaining({
        "--tantalar-color-primary": "#5da2ff",
        "--tantalar-color-primary-contrast": readableTextOn("#5da2ff"),
      }),
    ));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue("--tantalar-color-primary")).toBe("#5da2ff"));

    await editHex("Accent", "#75c78f");
    await waitFor(() => expect(preview.style.getPropertyValue("--tantalar-color-primary")).toBe("#75c78f"));
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-primary")).toBe("#5da2ff");
    fireEvent.click(screen.getByTestId("revert-theme"));
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-primary")).toBe("#5da2ff");
    expect(preview.style.getPropertyValue("--tantalar-color-primary")).toBe("#5da2ff");
  });

  it("shows a saved theme's background in its preview card", async () => {
    const savedTokens = BUILT_IN_THEMES[0]!.tokens;
    mockApi.themes.mockResolvedValue({
      themes: [{ id: "saved-1", name: "Saved sample", tokens: savedTokens }],
    });
    await renderAppearance();

    const card = screen.getByRole("button", { name: "Use Saved sample theme" });
    const mock = card.querySelector<HTMLElement>(".tantalar-preset__mock");
    const expected = document.createElement("span");
    expected.style.background = savedTokens["color-bg"]!;
    expect(mock?.style.background).toBe(expected.style.background);
  });

  // Dark text that was made on a light page. The account is on Dark when the theme is chosen.
  it.each([
    ["a complete palette", BUILT_IN_THEMES.find((preset) => preset.id === "warm-paper")!.tokens],
    ["an older theme with only the changed colours", { "color-text": "#2b241b" }],
  ])("opens a saved light theme in light mode: %s", async (_name, tokens) => {
    mockApi.themes.mockResolvedValue({ themes: [{ id: "paper", name: "My paper", tokens }] });
    await renderAppearance();
    const mock = screen.getByRole("button", { name: "Use My paper theme" }).querySelector<HTMLElement>(".tantalar-preset__mock");
    const page = document.createElement("span");
    page.style.background = resolveThemeTokens("light", tokens)["color-bg"]!;
    expect(mock?.style.background).toBe(page.style.background);

    fireEvent.click(screen.getByRole("button", { name: "Use My paper theme" }));
    await waitFor(() => expect(mockApi.saveUiPreferences).toHaveBeenCalledWith("admin-1", expect.objectContaining({ themeId: "paper", colorScheme: "light" })));
    const style = document.documentElement.style;
    expect(validateThemeContrast({ "color-text": style.getPropertyValue("--tantalar-color-text"), "color-bg": style.getPropertyValue("--tantalar-color-bg") }, "color-bg")
      .filter((message) => message.startsWith("Text needs"))).toEqual([]);
    expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe("light");
  });

  it("saves every colour of a theme that was made in light mode", async () => {
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "light", tokenOverrides: {} } });
    await renderAppearance();
    await editHex("Text", "#2b241b");
    fireEvent.click(screen.getByTestId("save-theme"));
    await waitFor(() => expect(mockApi.saveTheme).toHaveBeenCalledWith(null, expect.any(String), expect.objectContaining({
      "--tantalar-color-text": "#2b241b", "--tantalar-color-bg": resolveThemeTokens("light")["color-bg"],
    })));
  });

  it("saves an imported light theme as a light theme", async () => {
    await renderAppearance();
    fireEvent.click(screen.getByRole("button", { name: "Advanced appearance" }));
    const tokens = BUILT_IN_THEMES.find((preset) => preset.id === "warm-paper")!.tokens;
    const file = { text: vi.fn().mockResolvedValue(JSON.stringify({ version: 1, name: "Paper", tokens })) } as unknown as File;
    fireEvent.drop(screen.getByTestId("import-theme-dropzone"), { dataTransfer: { files: [file] } });
    await waitFor(() => expect((screen.getByLabelText("Theme name") as HTMLInputElement).value).toBe("Paper"));
    fireEvent.click(screen.getByTestId("save-theme"));
    await waitFor(() => expect(mockApi.saveUiPreferences).toHaveBeenCalledWith("admin-1", expect.objectContaining({ colorScheme: "light" })));
  });

  it("asks before Colour mode replaces a chosen theme", async () => {
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark", themeId: null, tokenOverrides: BUILT_IN_THEMES.find((preset) => preset.id === "forest")!.tokens } });
    await renderAppearance();
    await waitFor(() => expect(screen.getByRole("button", { name: "Use Forest theme" }).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.change(screen.getByTestId("scheme-select"), { target: { value: "light" } });
    // The chosen theme stays until the answer.
    expect(screen.getByRole("button", { name: "Use Forest theme" }).getAttribute("aria-pressed")).toBe("true");
    expect(mockApi.saveUiPreferences).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Keep current theme" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Keep current theme" })).toBeNull());
    expect(mockApi.saveUiPreferences).not.toHaveBeenCalled();
    expect((screen.getByTestId("scheme-select") as HTMLSelectElement).value).toBe("dark");

    fireEvent.change(screen.getByTestId("scheme-select"), { target: { value: "light" } });
    fireEvent.click(await screen.findByRole("button", { name: "Use Light" }));
    await waitFor(() => expect(mockApi.saveUiPreferences).toHaveBeenCalledWith("admin-1", { colorScheme: "light", themeId: null, tokenOverrides: {} }));
  });
});
