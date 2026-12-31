import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { MantineProvider } from "@mantine/core";
import { PlayerInfo, PlayerSettingsMenu, type PlayerSetting } from "../src/player/PlayerPanels";

beforeEach(() => { Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) }); });
afterEach(cleanup);
function Settings({ select = vi.fn(), disabled = false, autoplay = vi.fn() }) {
  const [opened, setOpened] = useState(false);
  return <MantineProvider env="test"><PlayerSettingsMenu opened={opened} onChange={setOpened}
    settings={[{ id: "version", label: "Version", value: "hd", valueLabel: "HD", disabled,
      options: [{ value: "hd", label: "HD" }, { value: "uhd", label: "UHD" }], onSelect: select }]}
    autoplay={{ checked: true, onChange: autoplay }} /></MantineProvider>;
}
function Info() {
  const [panel, setPanel] = useState<"info" | "help" | null>(null);
  return <MantineProvider env="test"><div data-testid="surface"><PlayerInfo panel={panel} onChange={setPanel}
    rows={[{ label: "Playback", value: "Direct play" }]} reason="You selected this version." /></div></MantineProvider>;
}
describe("player panels", () => {
  it("moves focus with arrows, returns one level with Escape, and returns to Settings", () => {
    render(<Settings />);
    const gear = screen.getByRole("button", { name: "Settings" });
    fireEvent.click(gear);
    const version = screen.getByRole("menuitem", { name: "Version: HD" });
    expect(document.activeElement).toBe(version);
    fireEvent.keyDown(version, { key: "ArrowDown" });
    const autoplay = screen.getByRole("menuitemcheckbox", { name: "Autoplay next" });
    expect(document.activeElement).toBe(autoplay);
    fireEvent.keyDown(autoplay, { key: "ArrowUp" });
    expect(document.activeElement).toBe(version);
    fireEvent.click(version);
    const back = screen.getByRole("menuitem", { name: "Back to settings" });
    expect(document.activeElement).toBe(back);
    fireEvent.keyDown(back, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "HD", checked: true }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Version: HD" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(gear);
  });
  it("opens with ArrowRight, returns with ArrowLeft, and closes with Tab", () => {
    render(<Settings />);
    const gear = screen.getByRole("button", { name: "Settings" });
    fireEvent.click(gear);
    const version = screen.getByRole("menuitem", { name: "Version: HD" });
    fireEvent.keyDown(version, { key: "ArrowRight" });
    expect(screen.getByRole("menu", { name: "Version options" })).toBeDefined();
    expect(screen.queryByRole("heading")).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Version: HD" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(gear);
    fireEvent.click(gear);
    expect(screen.getByRole("menu", { name: "Playback settings" })).toBeDefined();
  });
  it("selects an option and closes; disabled settings ignore a choice", () => {
    const select = vi.fn(); render(<Settings select={select} />);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Version: HD" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "UHD" }));
    expect(select).toHaveBeenCalledWith("uhd");
    expect(screen.queryByRole("menu")).toBeNull();
    cleanup(); render(<Settings disabled select={select} />);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Version: HD" }));
    expect(screen.queryByRole("menu", { name: "Version options" })).toBeNull();
    expect(select).toHaveBeenCalledTimes(1);
  });
  it("shows the stats and a shortcut grid inside its container", () => {
    render(<Info />); fireEvent.click(screen.getByRole("button", { name: "Info" }));
    expect(screen.getByTestId("surface").contains(screen.getByRole("dialog"))).toBe(true);
    expect(screen.getByRole("dialog", { name: "Stats for nerds" }).textContent).toContain("Direct play");
    fireEvent.click(screen.getByRole("button", { name: "Keyboard shortcuts" }));
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Info" }));
  });
  it("renders a submenu note and option detail when Quality explains HDR preservation", () => {
    const qualitySettings: PlayerSetting[] = [{
      id: "quality",
      label: "Quality",
      value: "",
      valueLabel: "Auto · 1080p",
      note: "Auto converts to SDR here. Choose 2160p to keep HDR.",
      options: [
        { value: "", label: "Auto · up to 2160p", detail: "Converts to SDR" },
        { value: "2160", label: "2160p", detail: "Preserves HDR" },
      ],
      onSelect: vi.fn(),
    }];
    function QualityHarness() {
      const [open, setOpen] = useState(false);
      return <MantineProvider><PlayerSettingsMenu settings={qualitySettings} opened={open} onChange={setOpen} /></MantineProvider>;
    }
    render(<QualityHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Quality: Auto · 1080p" }));
    expect(screen.getByText("Auto converts to SDR here. Choose 2160p to keep HDR.")).toBeTruthy();
    expect(screen.getByText("Preserves HDR")).toBeTruthy();
  });
});
