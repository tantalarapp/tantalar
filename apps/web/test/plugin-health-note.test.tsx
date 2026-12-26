import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import { api, type ExtensionPlugin } from "../src/api";
import { PluginsView } from "../src/admin/ExtensionsView";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }) });

const ID = "dev.tantalar.plugin.usenet-native";
const base: ExtensionPlugin = { manifest: { id: ID, version: "0.1.0", provides: ["dev.tantalar.capability.download-client"] }, state: "degraded", restartCount: 0, builtIn: true };
const noReply: ExtensionPlugin = { ...base, healthIssue: { reason: "no-reply", since: new Date().toISOString(), missedChecks: 3, timeoutMs: 2000, intervalMs: 2000 } };

function wrap(ui: React.ReactNode) {
  return <MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider></MantineProvider>;
}
async function openDetails() {
  fireEvent.click(await screen.findByRole("button", { name: "Details for Native Usenet" }));
  return within(await screen.findByTestId("plugin-health-note"));
}
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("degraded plugin cause and next step", () => {
  it("shows missed health checks in the row and advises waiting before a restart", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [noReply] });
    render(wrap(<PluginsView />));
    const row = await screen.findByTestId(`plugin-${ID}`);
    expect(within(row).getByText("Degraded")).toBeTruthy();
    expect(within(row).getByText("No reply to health checks")).toBeTruthy();
    const note = await openDetails();
    expect(note.getByText(/^The last 3 health checks got no reply within 2 seconds, since .+\. The reason is not known\.$/)).toBeTruthy();
    expect(note.getByText(/Wait a few minutes\. If it stays Degraded, restart the plugin\. A restart stops work in progress, such as downloads\./)).toBeTruthy();
    expect(note.queryByText(/busy|stuck/)).toBeNull();
  });

  it("restarts from the details only when asked", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [noReply] });
    const action = vi.spyOn(api, "pluginAction").mockResolvedValue({});
    render(wrap(<PluginsView />));
    const note = await openDetails();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(note.getByRole("button", { name: "Restart plugin" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith(ID, "restart", false));
  });

  it("says when the process stopped taking messages", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [{ ...base, healthIssue: { reason: "not-reachable", since: new Date().toISOString(), missedChecks: 1, timeoutMs: 2000, intervalMs: 2000 } }] });
    render(wrap(<PluginsView />));
    expect(within(await screen.findByTestId(`plugin-${ID}`)).getByText("Not taking messages")).toBeTruthy();
    const note = await openDetails();
    expect(note.getByText(/^Its process stopped taking messages at .+\.$/)).toBeTruthy();
    expect(note.getByText("Restart the plugin. Work sent to it can fail until then.")).toBeTruthy();
  });

  it("says plainly when no cause was recorded", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [base] });
    render(wrap(<PluginsView />));
    expect(within(await screen.findByTestId(`plugin-${ID}`)).getByText("Cause not recorded")).toBeTruthy();
    const note = await openDetails();
    expect(note.getByText("Tantalar did not record why this plugin is degraded.")).toBeTruthy();
    expect(note.getByText("Wait a few minutes. If it stays Degraded, restart the plugin. A restart stops work in progress, such as downloads.")).toBeTruthy();
  });

  it("advises disable and enable for installed plugins, which have no Restart", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [{ ...noReply, builtIn: false, installed: { version: "0.1.0", tier: "official", digest: "a".repeat(64), enabled: true } }] });
    render(wrap(<PluginsView />));
    const note = await openDetails();
    expect(note.getByText(/If it stays Degraded, disable the plugin, then enable it\./)).toBeTruthy();
    expect(note.queryByRole("button", { name: "Restart plugin" })).toBeNull();
  });

  it("shows no note for healthy plugins", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [{ ...base, state: "healthy" }] });
    render(wrap(<PluginsView />));
    fireEvent.click(await screen.findByRole("button", { name: "Details for Native Usenet" }));
    await screen.findByTestId("plugin-details");
    expect(screen.queryByTestId("plugin-health-note")).toBeNull();
  });

  it("refreshes while degraded so recovery shows without a reload, then stops polling", async () => {
    const list = vi.spyOn(api, "plugins").mockResolvedValueOnce({ plugins: [noReply] }).mockResolvedValue({ plugins: [{ ...base, state: "healthy" }] });
    vi.useFakeTimers();
    render(wrap(<PluginsView />));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(within(screen.getByTestId(`plugin-${ID}`)).getByText("Degraded")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(5_500));
    expect(within(screen.getByTestId(`plugin-${ID}`)).getByText("Healthy")).toBeTruthy();
    expect(screen.queryByText("No reply to health checks")).toBeNull();
    const calls = list.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(5_500));
    expect(list.mock.calls.length).toBe(calls);
  });
});
