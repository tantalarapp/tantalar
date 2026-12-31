import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import { api, type PluginInstallPreview } from "../src/api";
import { PluginPreview, PluginTierBadge, PluginsView } from "../src/admin/ExtensionsView";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }) });

const preview: PluginInstallPreview = {
  manifest: { id: "org.example.plugin.demo", name: "Demo plugin", version: "2.0.0" }, tier: "unlisted", digest: "abc123".repeat(11).slice(0, 64), fileCount: 3, unpackedSize: 120,
  provides: ["org.example.capability.demo"], requires: ["dev.tantalar.capability.log"], facts: { nativeAddonPaths: ["native.node"], executablePaths: ["helper.sh"] },
  token: "a".repeat(64), expiresAt: "2026-10-27T18:00:00.000Z", current: null, tierChanged: false,
};
const plugin = { manifest: { ...preview.manifest, provides: preview.provides }, state: "healthy", restartCount: 0, builtIn: false, installed: { version: "2.0.0", tier: "unlisted" as const, digest: preview.digest, enabled: true, previous: { version: "1.0.0", tier: "community" as const, digest: "b".repeat(64) } } };
function wrap(ui: React.ReactNode) {
  return <MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider></MantineProvider>;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("plugin preview", () => {
  it.each(["official", "community", "unlisted"] as const)("shows the %s tier", tier => {
    render(wrap(<PluginTierBadge tier={tier} />));
    expect(screen.getByText(tier === "official" ? "Official" : tier === "community" ? "Community" : "Unlisted")).toBeTruthy();
    expect(!!screen.queryByText("Reviewed by Tantalar")).toBe(tier === "community");
  });
  it("shows all package facts and the Unlisted full-access warning", () => {
    const acknowledge = vi.fn(); render(wrap(<PluginPreview preview={preview} acknowledged={false} onAcknowledge={acknowledge} />));
    for (const text of ["Demo plugin", "org.example.plugin.demo", "Version 2.0.0", "org.example.capability.demo", "dev.tantalar.capability.log", "native.node", "helper.sh", "120 bytes", "3", preview.digest.slice(0, 16), "This plugin gets the same access as Tantalar. Install it only if you trust its author."]) expect(screen.getByText(text)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox")); expect(acknowledge).toHaveBeenCalledWith(true);
  });
  it("states current and new versions and the tier change", () => {
    render(wrap(<PluginPreview preview={{ ...preview, current: { version: "1.0.0", tier: "community", digest: "b".repeat(64) }, tierChanged: true }} acknowledged={false} onAcknowledge={() => {}} />));
    expect(screen.getByText("Update: 1.0.0 → 2.0.0")).toBeTruthy();
    expect(screen.getByText("Trust tier changes: Community → Unlisted")).toBeTruthy();
  });
  it("gates Install on the Unlisted checkbox and submits the token", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [] });
    vi.spyOn(api, "previewPlugin").mockResolvedValue(preview);
    const install = vi.spyOn(api, "installPlugin").mockResolvedValue({ plugin: plugin.installed });
    render(wrap(<PluginsView />)); await screen.findByRole("button", { name: "Import plugin" });
    fireEvent.click(screen.getByRole("button", { name: "Import plugin" }));
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(["archive"], "demo.tpk")] } });
    fireEvent.click(screen.getByRole("button", { name: "Preview", exact: true }));
    const button = await screen.findByRole("button", { name: "Install", exact: true }); expect(button).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("checkbox")); expect(button).toHaveProperty("disabled", false);
    fireEvent.click(button); await waitFor(() => expect(install).toHaveBeenCalledWith(preview.token, true));
  });
});

const openMore = async (name: string) => fireEvent.click(await screen.findByRole("button", { name: `More actions for ${name}` }));

describe("installed extension actions", () => {
  it("offers Enable for a built-in module that is disabled", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [{ manifest: { id: "dev.tantalar.plugin.serving", version: "1.0.0", provides: [] }, state: "disabled", restartCount: 0, builtIn: true }] });
    const action = vi.spyOn(api, "pluginAction").mockResolvedValue({});
    render(wrap(<PluginsView />));
    await openMore("Media Serving");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Enable" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith("dev.tantalar.plugin.serving", "enable", false));
    expect(screen.queryByRole("menuitem", { name: "Disable" })).toBeNull();
  });
  it("shows update, rollback, disable, uninstall and Built-in labels", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [plugin, { manifest: { id: "dev.tantalar.plugin.serving", version: "1.0.0", provides: [] }, state: "healthy", restartCount: 0, builtIn: true }] });
    render(wrap(<PluginsView />));
    // One action stays visible in the row. The others are in its More menu.
    const row = await screen.findByTestId(`plugin-${plugin.manifest.id}`);
    expect(within(row).getAllByRole("button").map(button => button.textContent)).toEqual(["Details", "More"]);
    await openMore("Demo plugin");
    expect((await screen.findAllByRole("menuitem")).map(item => item.textContent)).toEqual(["Update", "Roll back", "Disable", "Uninstall"]);
    expect(screen.getByText("Built-in")).toBeTruthy();
  });
  it("enables a disabled installation and shows an action error", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [{ ...plugin, state: "disabled", installed: { ...plugin.installed, enabled: false, previous: undefined } }] });
    const action = vi.spyOn(api, "pluginAction").mockRejectedValue(new Error("Verification failed"));
    render(wrap(<PluginsView />)); await openMore("Demo plugin"); fireEvent.click(await screen.findByRole("menuitem", { name: "Enable" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith(plugin.manifest.id, "enable", false));
    expect((await screen.findByRole("alert")).textContent).toBe("Verification failed");
    await openMore("Demo plugin");
    await screen.findByRole("menuitem", { name: "Enable" });
    expect(screen.queryByRole("menuitem", { name: "Roll back" })).toBeNull();
  });
  it("shows service impact before uninstall and sends explicit confirmation", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [plugin] });
    vi.spyOn(api, "pluginDetail").mockResolvedValue({ manifest: { ...plugin.manifest, requires: [] }, state: "healthy", restartCount: 0, requiredBy: ["consumer"], serviceImpact: "Stopping this module also affects: consumer." });
    const action = vi.spyOn(api, "pluginAction").mockResolvedValue({});
    render(wrap(<PluginsView />)); await openMore("Demo plugin"); fireEvent.click(await screen.findByRole("menuitem", { name: "Uninstall" }));
    const dialog = await screen.findByRole("dialog", { name: `Uninstall ${plugin.manifest.id}?` });
    expect(within(dialog).getByText(/Stored plugin settings and data remain in the database\./)).toBeTruthy();
    expect(within(dialog).getByText("Stopping this module also affects: consumer.")).toBeTruthy(); expect(action).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm uninstall" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith(plugin.manifest.id, "uninstall", true));
  });
  it("asks for confirmation before rolling back to the previous installation", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [plugin] });
    vi.spyOn(api, "pluginDetail").mockResolvedValue({ manifest: { ...plugin.manifest, requires: [] }, state: "healthy", restartCount: 0, requiredBy: [], serviceImpact: null });
    const action = vi.spyOn(api, "pluginAction").mockResolvedValue({});
    render(wrap(<PluginsView />)); await openMore("Demo plugin"); fireEvent.click(await screen.findByRole("menuitem", { name: "Roll back" }));
    const dialog = await screen.findByRole("dialog", { name: "Roll back Demo plugin?" });
    expect(within(dialog).getByText(/replaces version 2\.0\.0 with 1\.0\.0/)).toBeTruthy();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(action).not.toHaveBeenCalled();
    await openMore("Demo plugin"); fireEvent.click(await screen.findByRole("menuitem", { name: "Roll back" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "Roll back Demo plugin?" });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Roll back plugin" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith(plugin.manifest.id, "rollback", false));
  });
});
