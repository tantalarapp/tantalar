import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../src/api", () => ({ api: { diagnostics: vi.fn(), playbackAdmin: vi.fn(), browsePage: vi.fn(), onboardPreferences: vi.fn() } }));

vi.mock("../src/admin/views", () => ({
  ActivityView: () => <div>Activity</div>,
  AuditView: () => <div>Audit</div>,
  DensityToggle: () => <div>Density control</div>,
  HistoryView: () => <div>History</div>,
  PluginsView: () => <div>Plugins</div>,
  QueueView: () => <div>Queue</div>,
  SystemHealthView: () => <div>Health view</div>,
  UsersView: () => <div>Users</div>,
  WantedView: () => <div>Wanted</div>,
}));

vi.mock("../src/pages/SettingsPage", () => ({
  AppearanceSettings: () => <div data-testid="appearance-settings">Canonical appearance settings</div>,
}));

import { ControlPage } from "../src/shell/ControlSurface";
import { api } from "../src/api";
import { NotificationProvider } from "../src/notifications";
import { diagnosticsFixture } from "./diagnostics-fixture";

describe("Control appearance routing", () => {
  afterEach(cleanup);

  beforeAll(() => {
    window.matchMedia =
      window.matchMedia ??
      ((query: string) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => false,
        }) as unknown as MediaQueryList);
  });

  beforeEach(() => {
    vi.mocked(api.diagnostics).mockReset().mockResolvedValue(diagnosticsFixture);
    vi.mocked(api.playbackAdmin).mockReset().mockReturnValue(new Promise(() => undefined));
    vi.mocked(api.browsePage).mockReset().mockReturnValue(new Promise(() => undefined));
    vi.mocked(api.onboardPreferences).mockReset();
  });

  it("keeps Advanced inside Appearance instead of presenting it as a System peer", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MantineProvider>
        <QueryClientProvider client={client}>
          <ControlPage area="system" adminId="admin-1" onNavigate={vi.fn()} />
        </QueryClientProvider>
      </MantineProvider>,
    );

    expect(await screen.findByTestId("system-health-dashboard")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Advanced" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Appearance" }));

    expect(screen.getByTestId("appearance-settings").textContent).toBe("Canonical appearance settings");
    expect(screen.queryByText("Built-in modes")).toBeNull();
  });

  const mountPage = (props: Partial<Parameters<typeof ControlPage>[0]>) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <MantineProvider>
        <QueryClientProvider client={client}>
          <NotificationProvider>
            <ControlPage area="playback" adminId="admin-1" onNavigate={vi.fn()} {...props} />
          </NotificationProvider>
        </QueryClientProvider>
      </MantineProvider>,
    );
    return within(container);
  };

  it("keeps the Media switch out of Appearance", () => {
    const page = mountPage({ area: "system", child: "appearance" });
    expect(page.getByTestId("appearance-settings")).toBeTruthy();
    expect(page.queryByRole("switch", { name: "Enable Tantalar Media" })).toBeNull();
  });

  it.each([true, false])("shows the current Media value (%s) in its own Playback section, before playback data loads", (mediaEnabled) => {
    const page = mountPage({ mediaEnabled });
    expect(page.getByText("Loading playback administration…")).toBeTruthy();
    const section = page.getByRole("region", { name: "Tantalar Media" });
    expect((within(section).getByRole("switch", { name: "Enable Tantalar Media" }) as HTMLInputElement).checked).toBe(mediaEnabled);
    expect(api.onboardPreferences).not.toHaveBeenCalled();
  });

  it("saves the Media switch from Playback and reports the saved value", async () => {
    vi.mocked(api.onboardPreferences).mockResolvedValue({ mediaEnabled: false } as Awaited<ReturnType<typeof api.onboardPreferences>>);
    const onMediaEnabledChange = vi.fn();
    const page = mountPage({ mediaEnabled: true, onMediaEnabledChange });
    fireEvent.click(page.getByRole("switch", { name: "Enable Tantalar Media" }));
    await waitFor(() => expect(onMediaEnabledChange).toHaveBeenCalledWith(false));
    expect(api.onboardPreferences).toHaveBeenCalledExactlyOnceWith({ mediaEnabled: false });
  });

  it("keeps the Media value when the save fails", async () => {
    vi.mocked(api.onboardPreferences).mockRejectedValue(new Error("Could not save"));
    const onMediaEnabledChange = vi.fn();
    const page = mountPage({ mediaEnabled: true, onMediaEnabledChange });
    const toggle = page.getByRole("switch", { name: "Enable Tantalar Media" }) as HTMLInputElement;
    fireEvent.click(toggle);
    expect(toggle.disabled).toBe(true);
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    expect(onMediaEnabledChange).not.toHaveBeenCalled();
  });
});
