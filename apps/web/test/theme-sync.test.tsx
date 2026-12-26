import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider, useMantineColorScheme } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../src/api";
import { ThemeEngineProvider, useTheme } from "../src/theme/engine";
import { LIGHT_TOKENS, resolveThemeTokens } from "../src/theme/tokens";
import { engineColorSchemeManager, themeStorageKey } from "../src/theme/sync";
import { SettingsView } from "../src/admin/views";

function Harness({ adminId, children = <Probe /> }: { adminId: string | null; children?: React.ReactNode }) {
  return <StrictMode><MantineProvider defaultColorScheme="dark" colorSchemeManager={engineColorSchemeManager}>
    <ThemeEngineProvider adminId={adminId}>{children}</ThemeEngineProvider>
  </MantineProvider></StrictMode>;
}

vi.mock("../src/api", () => ({ api: {
  uiPreferences: vi.fn(), saveUiPreferences: vi.fn(), themes: vi.fn(), saveTheme: vi.fn(),
} }));
const mockApi = vi.mocked(api, true);
let theme: ReturnType<typeof useTheme>;
function Probe() {
  theme = useTheme();
  const { colorScheme } = useMantineColorScheme();
  return <output>{`${theme.scheme}/${colorScheme}`}</output>;
}
async function mount(adminId: string | null = "admin-1") {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<Harness adminId={adminId} />);
  });
  await waitFor(() => expect(theme.saved).not.toBeNull());
  return view;
}
function stored(adminId: string | null = "admin-1") {
  return JSON.parse(localStorage.getItem(themeStorageKey(adminId)) ?? "null");
}
function visible(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  act(() => document.dispatchEvent(new Event("visibilitychange")));
}
function receive(value: unknown, key = "tantalar-theme:admin-1") {
  act(() => window.dispatchEvent(new StorageEvent("storage", {
    key, newValue: typeof value === "string" ? value : JSON.stringify(value), storageArea: window.localStorage,
  })));
}
beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark", tokenOverrides: {} } });
  mockApi.saveUiPreferences.mockResolvedValue({ saved: true });
  mockApi.themes.mockResolvedValue({ themes: [] });
  mockApi.saveTheme.mockResolvedValue({ theme: { id: "saved-1", name: "Saved" } });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(window, "matchMedia", { configurable: true, value: vi.fn(() => ({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
  })) });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); document.documentElement.removeAttribute("style"); });

describe("theme synchronization", () => {
  it("applies cross-tab tokens and Mantine scheme together", async () => {
    await mount();
    receive({ version: 10, source: "other-tab", colorScheme: "light", themeId: "cream", tokenOverrides: { "color-bg": "#fff4d8" } });
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-bg")).toBe("#fff4d8");
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-text")).toBe(LIGHT_TOKENS["color-text"]);
    expect(theme.activeThemeId).toBe("cream");
  });

  it("keeps previews and revert local without changing the saved message", async () => {
    await mount();
    await act(async () => theme.setScheme("light"));
    const message = localStorage.getItem(themeStorageKey("admin-1"));
    const write = vi.spyOn(Storage.prototype, "setItem");
    act(() => { theme.applyPreview({ "color-primary": "#123456" }); });
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-primary")).toBe("#123456");
    expect(write).not.toHaveBeenCalled();
    act(() => theme.revert());
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-primary")).toBe(LIGHT_TOKENS["color-primary"]);
    act(() => { theme.applyPreview({ "color-primary": "#654321" }); theme.clearPreview(); });
    expect(write).not.toHaveBeenCalled();
    expect(localStorage.getItem(themeStorageKey("admin-1"))).toBe(message);
  });

  it.each(["scheme", "preset", "save", "activate"])("broadcasts complete preferences after %s", async (path) => {
    mockApi.themes.mockResolvedValue({ themes: [{ id: "existing", name: "Existing", tokens: { "color-primary": "#123456" } }] });
    await mount();
    await act(async () => {
      if (path === "scheme") await theme.setScheme("light");
      if (path === "preset") await theme.activatePreset("light", { "color-bg": "#fff4d8" });
      if (path === "save") await theme.save("New", { "color-primary": "#123456" });
      if (path === "activate") await theme.activate("existing");
    });
    expect(stored()).toEqual({
      source: expect.any(String), version: expect.any(Number),
      colorScheme: theme.scheme, themeId: theme.activeThemeId, tokenOverrides: theme.saved,
    });
    expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe(theme.scheme);
  });

  it("ignores stale, duplicate, echo and other-user messages without rebroadcasting", async () => {
    await mount();
    await act(async () => theme.setScheme("light"));
    const own = stored();
    const write = vi.spyOn(Storage.prototype, "setItem");
    receive({ ...own, colorScheme: "dark", version: own.version + 10 });
    receive({ ...own, source: "another", colorScheme: "dark", version: own.version - 1 });
    receive({ ...own, source: "another", colorScheme: "dark", version: own.version + 1 }, "tantalar-theme:other-user");
    expect(screen.getByText("light/light")).toBeTruthy();
    const newer = { ...own, source: "another", colorScheme: "dark", version: own.version + 1 };
    receive(newer);
    expect(screen.getByText("dark/dark")).toBeTruthy();
    act(() => { theme.applyPreview({ "color-primary": "#123456" }); });
    receive(newer);
    expect(theme.preview).toEqual({ "color-primary": "#123456" });
    expect(write).not.toHaveBeenCalled();
    expect(mockApi.saveUiPreferences).toHaveBeenCalledTimes(1);
  });

  it("orders equal timestamps by source and advances the clock for a local change", async () => {
    await mount();
    receive({ version: 10, source: "z", colorScheme: "light", themeId: null, tokenOverrides: {} });
    receive({ version: 10, source: "a", colorScheme: "dark", themeId: null, tokenOverrides: {} });
    expect(screen.getByText("light/light")).toBeTruthy();
    vi.spyOn(Date, "now").mockReturnValue(5);
    await act(async () => theme.setScheme("dark"));
    expect(stored().version).toBe(11);
  });

  it("refreshes on visibility, broadcasts device changes, and avoids hidden or overlapping reads", async () => {
    await mount();
    const initialReads = mockApi.uiPreferences.mock.calls.length;
    mockApi.uiPreferences.mockResolvedValue({ preferences: {
      colorScheme: "light", themeId: "device", tokenOverrides: { "color-bg": "#fff4d8" },
    } });
    visible("hidden");
    expect(mockApi.uiPreferences).toHaveBeenCalledTimes(initialReads);
    visible("visible");
    visible("visible");
    await waitFor(() => expect(screen.getByText("light/light")).toBeTruthy());
    expect(mockApi.uiPreferences).toHaveBeenCalledTimes(initialReads + 1);
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-bg")).toBe("#fff4d8");
    expect(stored().themeId).toBe("device");
  });

  it("preserves a draft on an unchanged visibility refresh", async () => {
    await mount();
    act(() => { theme.applyPreview({ "color-primary": "#123456" }); });
    await act(async () => visible("visible"));
    expect(theme.preview).toEqual({ "color-primary": "#123456" });
    expect(stored()).toBeNull();
  });

  it("does not overwrite a received change with a late visibility response", async () => {
    await mount();
    let resolve!: (value: Awaited<ReturnType<typeof api.uiPreferences>>) => void;
    mockApi.uiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    visible("visible");
    receive({ version: 10, source: "another", colorScheme: "light", themeId: null, tokenOverrides: {} });
    await act(async () => resolve({ preferences: { colorScheme: "dark" } }));
    expect(screen.getByText("light/light")).toBeTruthy();
  });

  it.each(["preset", "save", "activate"])("converges on the server after a superseded %s completes", async (path) => {
    mockApi.themes.mockResolvedValue({ themes: [{ id: "existing", name: "Existing", tokens: {} }] });
    await mount();
    let resolve!: (value: Awaited<ReturnType<typeof api.saveUiPreferences>>) => void;
    mockApi.saveUiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    let activation!: Promise<boolean>;
    await act(async () => {
      activation = path === "preset" ? theme.activatePreset("dark", { "color-primary": "#123456" })
        : path === "save" ? theme.save("New", {}) : theme.activate("existing");
    });
    receive({ version: 10, source: "another", colorScheme: "light", themeId: "latest", tokenOverrides: {} });
    const server = {
      colorScheme: "dark",
      themeId: path === "save" ? "saved-1" : path === "activate" ? "existing" : null,
      tokenOverrides: path === "preset" ? { "color-primary": "#123456" } : path === "save" ? resolveThemeTokens("dark") : {},
    };
    mockApi.uiPreferences.mockResolvedValue({ preferences: server });
    const externalRevision = theme.externalRevision;
    await act(async () => { resolve({ saved: true }); await activation; });
    expect(screen.getByText("dark/dark")).toBeTruthy();
    expect(theme.activeThemeId).toBe(server.themeId);
    expect(stored()).toEqual(expect.objectContaining(server));
    expect(theme.externalRevision).toBe(externalRevision);
  });

  it.each(["preset", "scheme", "save", "activate"])("serializes two local %s actions without obsolete feedback", async (path) => {
    mockApi.themes.mockResolvedValue({ themes: [
      { id: "P1", name: "P1", tokens: { "color-primary": "#123456" } },
      { id: "P2", name: "P2", tokens: { "color-primary": "#abcdef" } },
    ] });
    mockApi.saveTheme.mockImplementation(async (_id, name) => ({ theme: { id: name, name } }));
    await mount();
    const initialReads = mockApi.uiPreferences.mock.calls.length;
    let server: Record<string, unknown> = { colorScheme: "dark", tokenOverrides: {} };
    let release!: () => void;
    mockApi.saveUiPreferences.mockImplementationOnce((_id, preferences) => new Promise((done) => {
      release = () => { server = preferences; done({ saved: true }); };
    })).mockImplementation(async (_id, preferences) => { server = preferences; return { saved: true }; });
    const change = (second: boolean) => path === "scheme" ? theme.setScheme(second ? "dark" : "light")
      : path === "save" ? theme.save(second ? "P2" : "P1", { "color-primary": second ? "#abcdef" : "#123456" })
      : path === "activate" ? theme.activate(second ? "P2" : "P1")
      : theme.activatePreset("dark", { "color-primary": second ? "#abcdef" : "#123456" });
    let first!: ReturnType<typeof change>;
    let second!: ReturnType<typeof change>;
    await act(async () => { first = change(false); });
    await act(async () => { second = change(true); });
    try {
      expect(mockApi.saveUiPreferences).toHaveBeenCalledTimes(1);
      await act(async () => { release(); expect(await first).toBe(false); expect(await second).toBe(true); });
      expect(mockApi.saveUiPreferences).toHaveBeenCalledTimes(2);
      expect(mockApi.uiPreferences).toHaveBeenCalledTimes(initialReads);
      expect(theme.scheme).toBe(server.colorScheme);
      expect(theme.saved).toEqual(server.tokenOverrides);
      expect(stored()).toEqual(expect.objectContaining(server));
      expect(theme.scheme).toBe("dark");
      if (path !== "scheme") expect(theme.saved?.["color-primary"]).toBe("#abcdef");
    } finally {
      await act(async () => { const settled = Promise.allSettled([first, second]); release(); await settled; });
    }
  });

  it("rejects superseded feedback when the server re-read keeps the other tab's selection", async () => {
    await mount();
    let resolve!: (value: Awaited<ReturnType<typeof api.saveUiPreferences>>) => void;
    mockApi.saveUiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    let saving!: ReturnType<typeof theme.activatePreset>;
    await act(async () => { saving = theme.activatePreset("dark", { "color-primary": "#123456" }); });
    const peer = { version: 10, source: "another", colorScheme: "light", themeId: "peer", tokenOverrides: {} };
    localStorage.setItem(themeStorageKey("admin-1"), JSON.stringify(peer));
    receive(peer);
    mockApi.uiPreferences.mockResolvedValue({ preferences: peer });
    await act(async () => { resolve({ saved: true }); await expect(saving).rejects.toThrow("superseded"); });
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(theme.activeThemeId).toBe("peer");
    expect(stored().themeId).toBe("peer");
  });

  it("keeps the queue usable when a superseded local PUT fails", async () => {
    await mount();
    let reject!: (reason: Error) => void;
    mockApi.saveUiPreferences.mockReturnValueOnce(new Promise((_done, failed) => { reject = failed; }));
    let first!: ReturnType<typeof theme.activatePreset>;
    let second!: ReturnType<typeof theme.activatePreset>;
    await act(async () => { first = theme.activatePreset("dark", { "color-primary": "#123456" }); });
    await act(async () => { second = theme.activatePreset("light", { "color-primary": "#abcdef" }); });
    await act(async () => {
      reject(new Error("First request failed"));
      expect(await first).toBe(false);
      expect(await second).toBe(true);
    });
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(stored().tokenOverrides).toEqual({ "color-primary": "#abcdef" });
  });

  it("restores an acknowledged superseded write when the next local write fails", async () => {
    await mount();
    let release!: () => void;
    mockApi.saveUiPreferences.mockImplementationOnce(() => new Promise(done => { release = () => done({ saved: true }); }))
      .mockRejectedValueOnce(new Error("Second write failed"));
    let first!: Promise<boolean>, second!: Promise<boolean>;
    await act(async () => { first = theme.activatePreset("light", { "color-primary": "#2864c7" }); });
    await act(async () => { second = theme.activatePreset("dark", { "color-primary": "#80b4ff" }); });
    await act(async () => {
      release();
      expect(await first).toBe(false);
      await expect(second).rejects.toThrow("Second write failed");
    });
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(theme.saved).toEqual({ "color-primary": "#2864c7" });
    const externalRevision = theme.externalRevision;
    mockApi.uiPreferences.mockResolvedValue({ preferences: {
      colorScheme: "light", themeId: null, tokenOverrides: { "color-primary": "#2864c7" },
    } });
    await act(async () => visible("visible"));
    expect(theme.externalRevision).toBe(externalRevision);
  });

  it.each(["scheme", "preset"])("restores the committed theme after two failed local changes ending with %s", async (path) => {
    await mount();
    let reject!: (reason: Error) => void;
    mockApi.saveUiPreferences.mockReturnValueOnce(new Promise((_done, failed) => { reject = failed; }))
      .mockRejectedValueOnce(new Error("Still offline"));
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    await act(async () => { first = theme.setScheme("light"); });
    await act(async () => { second = path === "scheme" ? theme.setScheme("dark") : theme.activatePreset("dark", {}); });
    await act(async () => {
      reject(new Error("Offline"));
      expect(await first).toBe(false);
      await expect(second).rejects.toThrow("Still offline");
    });
    expect(screen.getByText("dark/dark")).toBeTruthy();
    expect(theme.saved).toEqual({});
    expect(stored()).toBeNull();
  });

  it("reconciles an abandoned committed PUT before an externally superseded queued action stops", async () => {
    await mount();
    let server: Record<string, unknown> = { colorScheme: "dark", themeId: null, tokenOverrides: {} };
    let release!: () => void;
    mockApi.uiPreferences.mockImplementation(async () => ({ preferences: server }));
    mockApi.saveUiPreferences.mockImplementationOnce((_id, preferences) => new Promise((done) => {
      release = () => { server = preferences; done({ saved: true }); };
    }));
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    await act(async () => { first = theme.activatePreset("dark", { "color-primary": "#123456" }); });
    await act(async () => { second = theme.activatePreset("light", { "color-primary": "#abcdef" }); });
    receive({ version: 10, source: "peer", colorScheme: "light", themeId: "peer", tokenOverrides: {} });
    await act(async () => {
      release();
      expect(await first).toBe(false);
      await expect(second).rejects.toThrow(/changed|superseded/);
    });
    expect(mockApi.saveUiPreferences).toHaveBeenCalledTimes(1);
    expect(screen.getByText("dark/dark")).toBeTruthy();
    expect(theme.saved).toEqual(server.tokenOverrides);
    expect(stored()).toEqual(expect.objectContaining(server));
  });

  it.each(["local", "external"])("refreshes a named theme created during %s supersession", async (kind) => {
    await mount();
    let finish!: (value: Awaited<ReturnType<typeof api.saveTheme>>) => void;
    mockApi.saveTheme.mockReturnValueOnce(new Promise((done) => { finish = done; }));
    let saving!: Promise<boolean>;
    await act(async () => { saving = theme.save("Created", {}); });
    let later: Promise<boolean> | undefined;
    if (kind === "local") await act(async () => { later = theme.activatePreset("light", {}); });
    else receive({ version: 10, source: "peer", colorScheme: "light", themeId: "peer", tokenOverrides: {} });
    mockApi.themes.mockResolvedValue({ themes: [{ id: "created", name: "Created", tokens: {} }] });
    await act(async () => {
      finish({ theme: { id: "created", name: "Created" } });
      if (kind === "local") expect(await saving).toBe(false);
      else await expect(saving).rejects.toThrow(/changed|superseded/);
      if (later) expect(await later).toBe(true);
    });
    expect(theme.themes).toEqual([{ id: "created", name: "Created", tokens: {} }]);
  });

  it("keeps the peer selection on a failed reconciliation and retries when visible", async () => {
    await mount();
    let resolve!: (value: Awaited<ReturnType<typeof api.saveUiPreferences>>) => void;
    mockApi.saveUiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    let saving!: ReturnType<typeof theme.activatePreset>;
    await act(async () => { saving = theme.activatePreset("dark", { "color-primary": "#123456" }); });
    const peer = { version: 10, source: "another", colorScheme: "light", themeId: "peer", tokenOverrides: {} };
    localStorage.setItem(themeStorageKey("admin-1"), JSON.stringify(peer));
    receive(peer);
    mockApi.uiPreferences.mockRejectedValueOnce(new Error("Reconciliation offline"));
    await act(async () => { resolve({ saved: true }); await expect(saving).rejects.toThrow("Reconciliation offline"); });
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(stored()).toEqual(peer);
    const catalogueReads = mockApi.themes.mock.calls.length;
    mockApi.uiPreferences.mockResolvedValue({ preferences: {
      colorScheme: "dark", themeId: null, tokenOverrides: { "color-primary": "#123456" },
    } });
    await act(async () => visible("visible"));
    expect(screen.getByText("dark/dark")).toBeTruthy();
    expect(theme.saved).toEqual({ "color-primary": "#123456" });
    expect(stored().tokenOverrides).toEqual(theme.saved);
    expect(mockApi.themes).toHaveBeenCalledTimes(catalogueReads + 1);
  });

  it("adopts a newer stored message before a visibility read can publish an old server value", async () => {
    await mount();
    let resolve!: (value: Awaited<ReturnType<typeof api.uiPreferences>>) => void;
    mockApi.uiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    visible("visible");
    const newer = { version: 20, source: "another", colorScheme: "light", themeId: "latest", tokenOverrides: {} };
    localStorage.setItem(themeStorageKey("admin-1"), JSON.stringify(newer));
    const write = vi.spyOn(Storage.prototype, "setItem");
    await act(async () => resolve({ preferences: { colorScheme: "dark", themeId: "old" } }));
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(theme.activeThemeId).toBe("latest");
    expect(stored()).toEqual(newer);
    expect(write).not.toHaveBeenCalled();
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark", themeId: "device", tokenOverrides: {} } });
    await act(async () => visible("visible"));
    expect(screen.getByText("dark/dark")).toBeTruthy();
    expect(theme.activeThemeId).toBe("device");
    expect(stored().themeId).toBe("device");
  });

  it("drops the previous user's pending read and accepts only the new user's messages", async () => {
    let resolve!: (value: Awaited<ReturnType<typeof api.uiPreferences>>) => void;
    mockApi.uiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const view = await mount();
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark" } });
    view.rerender(<Harness adminId="other-user" />);
    await act(async () => resolve({ preferences: { colorScheme: "light" } }));
    expect(screen.getByText("dark/dark")).toBeTruthy();
    receive({ version: 10, source: "another", colorScheme: "light", themeId: null, tokenOverrides: {} });
    expect(screen.getByText("dark/dark")).toBeTruthy();
    receive({ version: 11, source: "another", colorScheme: "light", themeId: null, tokenOverrides: {} }, "tantalar-theme:other-user");
    expect(screen.getByText("light/light")).toBeTruthy();
  });

  it("keeps the current theme on a failed visibility read", async () => {
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "light" } });
    await mount();
    const initial = stored();
    mockApi.uiPreferences.mockRejectedValue(new Error("offline"));
    await act(async () => visible("visible"));
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(stored()).toEqual(initial);
  });

  it("waits for persistence before broadcasting and skips visibility reads during a save", async () => {
    await mount();
    const initialReads = mockApi.uiPreferences.mock.calls.length;
    let resolve!: (value: Awaited<ReturnType<typeof api.saveUiPreferences>>) => void;
    mockApi.saveUiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    let saving!: Promise<boolean>;
    await act(async () => { saving = theme.setScheme("light"); });
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(stored()).toBeNull();
    visible("visible");
    expect(mockApi.uiPreferences).toHaveBeenCalledTimes(initialReads);
    await act(async () => { resolve({ saved: true }); await saving; });
    expect(stored().colorScheme).toBe("light");
  });

  it("rolls a failed scheme save back to the previous complete preferences", async () => {
    mockApi.uiPreferences.mockResolvedValue({ preferences: {
      colorScheme: "dark", themeId: "saved", tokenOverrides: { "color-primary": "#123456" },
    } });
    await mount();
    const initial = stored();
    mockApi.saveUiPreferences.mockRejectedValue(new Error("offline"));
    await act(async () => { await expect(theme.setScheme("light")).rejects.toThrow("offline"); });
    expect(screen.getByText("dark/dark")).toBeTruthy();
    expect(theme.activeThemeId).toBe("saved");
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-primary")).toBe("#123456");
    expect(stored()).toEqual(initial);
  });

  it("blocks a low-contrast player accent in the legacy editor", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(<Harness adminId="admin-1"><QueryClientProvider client={client}>
        <SettingsView adminId="admin-1" /><Probe />
      </QueryClientProvider></Harness>);
    });
    fireEvent.change(screen.getByLabelText("Player accent and focus"), { target: { value: "#404040" } });
    fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
    await waitFor(() => expect(screen.getByLabelText("Player accent and focus").getAttribute("aria-invalid")).toBe("true"));
    expect(mockApi.saveTheme).not.toHaveBeenCalled();
    expect(mockApi.saveUiPreferences).not.toHaveBeenCalled();
    client.clear();
  });

  it.each(["#fff", "white", "rgb(255,255,255)", "#ffffffff"])("saves a legacy radius-only edit with saved text %s", async color => {
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark", tokenOverrides: { "color-text": color } } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(<Harness adminId="admin-1"><QueryClientProvider client={client}>
        <SettingsView adminId="admin-1" /><Probe />
      </QueryClientProvider></Harness>);
    });
    fireEvent.change(screen.getByLabelText("Corner radius"), { target: { value: "12px" } });
    fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
    await waitFor(() => expect(mockApi.saveTheme).toHaveBeenCalledWith(null, "custom", expect.objectContaining({
      "--tantalar-color-text": color, "--tantalar-radius-md": "12px",
    })));
    client.clear();
  });

  it("keeps the legacy editor draft when its save fails during a scheme change", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(<Harness adminId="admin-1"><QueryClientProvider client={client}>
        <SettingsView adminId="admin-1" /><Probe />
      </QueryClientProvider></Harness>);
    });
    let release!: () => void;
    mockApi.saveUiPreferences.mockImplementationOnce(() => new Promise((_done, reject) => { release = () => reject(new Error("Scheme save failed")); }));
    let changing!: Promise<boolean>;
    await act(async () => { changing = theme.setScheme("light"); });
    fireEvent.change(screen.getByLabelText("Theme name"), { target: { value: "Keep draft" } });
    fireEvent.change(screen.getByLabelText("Player accent and focus"), { target: { value: "#abcdef" } });
    mockApi.saveTheme.mockRejectedValueOnce(new Error("Theme save failed"));
    fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
    await act(async () => { release(); expect(await changing).toBe(false); });
    await screen.findByText("Theme save failed");
    expect((screen.getByLabelText("Theme name") as HTMLInputElement).value).toBe("Keep draft");
    expect((screen.getByLabelText("Player accent and focus") as HTMLInputElement).value).toBe("#abcdef");
    expect(theme.preview).toEqual({ "color-media-accent": "#abcdef" });
    client.clear();
  });

  it("keeps the theme name when the user reverts the legacy editor", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(<Harness adminId="admin-1"><QueryClientProvider client={client}>
        <SettingsView adminId="admin-1" /><Probe />
      </QueryClientProvider></Harness>);
    });
    fireEvent.change(screen.getByLabelText("Theme name"), { target: { value: "Keep name" } });
    fireEvent.change(screen.getByLabelText("Player accent and focus"), { target: { value: "#abcdef" } });
    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    expect((screen.getByLabelText("Theme name") as HTMLInputElement).value).toBe("Keep name");
    expect((screen.getByLabelText("Player accent and focus") as HTMLInputElement).value).toBe("");
    expect(theme.preview).toBeNull();
    client.clear();
  });

  it("clears the legacy editor's applied draft when another tab replaces its preview", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(<Harness adminId="admin-1"><QueryClientProvider client={client}>
        <SettingsView adminId="admin-1" /><Probe />
      </QueryClientProvider></Harness>);
    });
    fireEvent.change(screen.getByLabelText("Theme name"), { target: { value: "Unsaved" } });
    fireEvent.change(screen.getByLabelText("Accent color"), { target: { value: "#123456" } });
    expect(theme.preview).toEqual({ "color-primary": "#123456" });
    receive({ version: 10, source: "another", colorScheme: "light", themeId: "latest", tokenOverrides: {} });
    expect((screen.getByLabelText("Theme name") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Accent color") as HTMLInputElement).value).toBe("");
    expect(theme.preview).toBeNull();
    expect(screen.getByText("light/light")).toBeTruthy();
    client.clear();
  });

  it("clears a new legacy draft when reconciliation replaces the current screen", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(<Harness adminId="admin-1"><QueryClientProvider client={client}>
        <SettingsView adminId="admin-1" /><Probe />
      </QueryClientProvider></Harness>);
    });
    let resolve!: (value: Awaited<ReturnType<typeof api.saveUiPreferences>>) => void;
    mockApi.saveUiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    let saving!: ReturnType<typeof theme.activatePreset>;
    await act(async () => { saving = theme.activatePreset("dark", { "color-primary": "#123456" }); });
    receive({ version: 10, source: "another", colorScheme: "light", themeId: "peer", tokenOverrides: {} });
    fireEvent.change(screen.getByLabelText("Theme name"), { target: { value: "Later draft" } });
    fireEvent.change(screen.getByLabelText("Accent color"), { target: { value: "#abcdef" } });
    expect(theme.preview).not.toBeNull();
    mockApi.uiPreferences.mockResolvedValue({ preferences: {
      colorScheme: "dark", themeId: null, tokenOverrides: { "color-primary": "#123456" },
    } });
    await act(async () => { resolve({ saved: true }); expect(await saving).toBe(true); });
    expect((screen.getByLabelText("Theme name") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Accent color") as HTMLInputElement).value).toBe("");
    expect(theme.preview).toBeNull();
    expect(screen.getByText("dark/dark")).toBeTruthy();
    client.clear();
  });

  it("loads a new user's preferences while an old user's activation is pending", async () => {
    const view = await mount();
    let resolve!: (value: Awaited<ReturnType<typeof api.saveUiPreferences>>) => void;
    mockApi.saveUiPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    let activation!: Promise<boolean>;
    await act(async () => { activation = theme.activatePreset("light", { "color-primary": "#123456" }); });
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "dark", themeId: "other" } });
    view.rerender(<Harness adminId="other-user" />);
    await waitFor(() => expect(theme.activeThemeId).toBe("other"));
    await act(async () => { resolve({ saved: true }); await activation; });
    expect(screen.getByText("dark/dark")).toBeTruthy();
    expect(theme.activeThemeId).toBe("other");
    expect(stored()).toBeNull();
  });

  it("supports users without an admin id", async () => {
    await mount(null);
    await act(async () => theme.setScheme("light"));
    expect(stored(null).colorScheme).toBe("light");
    expect(mockApi.uiPreferences).not.toHaveBeenCalled();
    expect(mockApi.saveUiPreferences).not.toHaveBeenCalled();
    receive({ version: stored(null).version + 1, source: "another", colorScheme: "dark", themeId: null, tokenOverrides: {} }, "tantalar-theme:anonymous");
    expect(screen.getByText("dark/dark")).toBeTruthy();
  });

  it("keeps local changes usable when browser storage is disabled", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("disabled"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disabled"); });
    await mount();
    await act(async () => theme.setScheme("light"));
    expect(screen.getByText("light/light")).toBeTruthy();
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-text")).toBe(LIGHT_TOKENS["color-text"]);
  });

  it("supports plain HTTP installations without randomUUID", async () => {
    vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(undefined as never);
    await mount();
    await act(async () => theme.setScheme("light"));
    expect(stored().source).toEqual(expect.any(String));
    expect(stored().source.length).toBeGreaterThan(0);
  });

  it("ignores malformed storage messages and sanitizes remote overrides", async () => {
    await mount();
    receive("invalid json");
    receive({ version: -1, source: "another", colorScheme: "light" });
    receive({ version: 10, source: "another", colorScheme: "auto" });
    expect(screen.getByText("dark/dark")).toBeTruthy();
    receive({ version: 11, source: "another", colorScheme: "light", tokenOverrides: { "color-bg": "url(https://example.com)" } });
    expect(document.documentElement.style.getPropertyValue("--tantalar-color-bg")).toBe(LIGHT_TOKENS["color-bg"]);
  });

  it("reloads preferences on remount, with no automatic recovery during ordinary renders", async () => {
    const view = await mount();
    const initialReads = mockApi.uiPreferences.mock.calls.length;
    mockApi.uiPreferences.mockResolvedValue({ preferences: { colorScheme: "light" } });
    view.rerender(<Harness adminId="admin-1" />);
    expect(mockApi.uiPreferences).toHaveBeenCalledTimes(initialReads);
    expect(screen.getByText("dark/dark")).toBeTruthy();
    view.unmount();
    await mount();
    expect(screen.getByText("light/light")).toBeTruthy();
  });
});
