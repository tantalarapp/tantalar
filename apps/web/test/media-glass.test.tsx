import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";

vi.mock("../src/api", () => ({
  api: {
    uiPreferences: vi.fn(),
    saveUiPreferences: vi.fn(),
  },
}));

import { api } from "../src/api";
import { GlassPreferenceControl, GlassPreferenceProvider, glassStorageKey } from "../src/media/glass";

let reducedTransparency = false;
function stubMatchMedia() {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: query.includes("reduced-transparency") ? reducedTransparency : false,
      media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
    }),
  });
}

function renderControl(userId: string | null = "u1") {
  return render(
    <MantineProvider>
      <GlassPreferenceProvider userId={userId}>
        <GlassPreferenceControl />
      </GlassPreferenceProvider>
    </MantineProvider>,
  );
}

const radio = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;

beforeEach(() => {
  reducedTransparency = false;
  stubMatchMedia();
  localStorage.clear();
  vi.mocked(api.uiPreferences).mockResolvedValue({ preferences: {} });
  vi.mocked(api.saveUiPreferences).mockResolvedValue({ saved: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Media glass preference", () => {
  it("defaults to frosted and marks the document", async () => {
    renderControl();
    expect(radio("Frosted").checked).toBe(true);
    expect(document.documentElement.dataset.glass).toBe("frosted");
    expect(screen.getByRole("radiogroup", { name: "Media glass" })).toBeTruthy();
  });

  it("persists a new level on the device and in the account", async () => {
    renderControl();
    fireEvent.click(radio("Solid"));
    expect(document.documentElement.dataset.glass).toBe("solid");
    expect(localStorage.getItem(glassStorageKey("u1"))).toBe("solid");
    await waitFor(() => expect(api.saveUiPreferences).toHaveBeenCalledWith("u1", { mediaGlass: "solid" }));

    cleanup();
    renderControl();
    expect(radio("Solid").checked).toBe(true);
  });

  it("adopts the account level when this device has none", async () => {
    vi.mocked(api.uiPreferences).mockResolvedValue({ preferences: { mediaGlass: "clear" } });
    renderControl();
    await waitFor(() => expect(radio("Clear").checked).toBe(true));
    expect(document.documentElement.dataset.glass).toBe("clear");
    expect(localStorage.getItem(glassStorageKey("u1"))).toBe("clear");
  });

  it("keeps a choice made before the account level arrives", async () => {
    let resolve!: (value: { preferences: Record<string, unknown> }) => void;
    vi.mocked(api.uiPreferences).mockReturnValue(new Promise((done) => { resolve = done; }));
    renderControl();
    fireEvent.click(radio("Solid"));
    await act(async () => resolve({ preferences: { mediaGlass: "clear" } }));
    expect(radio("Solid").checked).toBe(true);
  });

  it("ignores unknown stored values and survives a failed save", async () => {
    localStorage.setItem(glassStorageKey("u1"), "liquid");
    vi.mocked(api.saveUiPreferences).mockRejectedValue(new Error("offline"));
    renderControl();
    expect(radio("Frosted").checked).toBe(true);
    fireEvent.click(radio("Clear"));
    expect(await screen.findByText("Could not save this setting to your account.")).toBeTruthy();
    expect(localStorage.getItem(glassStorageKey("u1"))).toBe("clear");
  });

  it("explains solid surfaces when the device asks for less transparency", () => {
    reducedTransparency = true;
    renderControl();
    expect(screen.getByText("Your device asks for less transparency, so Media shows solid surfaces.")).toBeTruthy();
  });

  it("renders nothing outside the provider", () => {
    const { container } = render(<MantineProvider><GlassPreferenceControl /></MantineProvider>);
    expect(container.querySelector(".tantalar-glass-control")).toBeNull();
  });
});
