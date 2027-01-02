import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DownloadSettings, parseSize, parseSpeed } from "../src/admin/DownloadSettings";
import { AcquisitionControl } from "../src/shell/OperationsViews";
import { api, type DownloadSettingsEngine } from "../src/api";

vi.mock("../src/api", () => ({ api: { downloadSettings: vi.fn(), saveDownloadSettings: vi.fn(), downloadSpeedLimits: vi.fn(), saveDownloadSpeedLimit: vi.fn() } }));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));
vi.mock("../src/admin/DownloadUsage", () => ({ DownloadUsage: () => <div data-testid="usage-chart">Usage chart</div> }));
vi.mock("../src/admin/views", () => ({
  QueueView: () => <div>Queue list</div>,
  WantedView: () => <div>Wanted list</div>,
}));
const mock = vi.mocked(api);

const usenet: DownloadSettingsEngine = {
  engine: "usenet", label: "Usenet", limits: { maxConcurrent: { min: 1, max: 128 } }, status: "ready",
  settings: { maxConcurrent: 2, minFreeBytes: 5_368_709_120, maxJobBytes: 0 },
};
const torrent: DownloadSettingsEngine = {
  engine: "torrent", label: "Torrents", limits: { maxConcurrent: { min: 1, max: 1000 } }, status: "ready",
  settings: { maxConcurrent: 4, minFreeBytes: 50_000_000_000, maxJobBytes: 2_000_000_000_000 },
};

function wrap(node: React.ReactNode) {
  return <MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider></MantineProvider>;
}

const form = (name: string) => screen.getByRole("form", { name });

beforeEach(() => {
  cleanup(); vi.clearAllMocks();
  mock.downloadSpeedLimits.mockResolvedValue({ providers: [] });
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
});

describe("parseSize", () => {
  it("converts exactly and refuses partial bytes", () => {
    expect(parseSize({ text: "2.5", unit: "GB" })).toEqual({ ok: true, value: 2_500_000_000 });
    expect(parseSize({ text: "5.36870912", unit: "GB" })).toEqual({ ok: true, value: 5_368_709_120 });
    expect(parseSize({ text: "0", unit: "TB" })).toEqual({ ok: true, value: 0 });
    expect(parseSize({ text: "1.0000001", unit: "MB" }).ok).toBe(false);
    expect(parseSize({ text: "-1", unit: "GB" }).ok).toBe(false);
    expect(parseSize({ text: "1e3", unit: "GB" }).ok).toBe(false);
    expect(parseSize({ text: "", unit: "GB" }).ok).toBe(false);
    expect(parseSize({ text: "9008", unit: "TB" }).ok).toBe(false);
  });

  it("reads a decimal comma only when it cannot be a thousands separator", () => {
    // A phone decimal keypad in a comma locale types "0,5". It must not become 5.
    expect(parseSize({ text: "0,5", unit: "GB" })).toEqual({ ok: true, value: 500_000_000 });
    expect(parseSize({ text: "2,25", unit: "TB" })).toEqual({ ok: true, value: 2_250_000_000_000 });
    for (const text of ["1,000", "1,000,000", "1,000.5", "1.000,5", ",5", "5,"]) {
      expect(parseSize({ text, unit: "GB" }), text).toEqual({ ok: false, error: "Use a dot for decimals, for example 2.5, and no thousands separators." });
    }
  });
});

describe("DownloadSettings", () => {
  it("shows each engine's exact values with units", async () => {
    mock.downloadSettings.mockResolvedValue({ engines: [usenet, torrent] });
    render(wrap(<DownloadSettings />));
    const panel = await screen.findByRole("form", { name: "Usenet" });
    expect((within(panel).getByLabelText(/Simultaneous downloads/) as HTMLInputElement).value).toBe("2");
    // A legacy binary value is shown exactly, not rounded to 5.4 GB.
    expect((within(panel).getByLabelText(/Minimum free space$/) as HTMLInputElement).value).toBe("5.36870912");
    expect((within(panel).getByLabelText("Minimum free space unit") as HTMLSelectElement).value).toBe("GB");
    expect(within(panel).getByText("5,368,709,120 bytes")).toBeTruthy();
    expect(within(panel).getByText("0 bytes: no size limit")).toBeTruthy();
    const torrents = form("Torrents");
    expect((within(torrents).getByLabelText(/Maximum download size$/) as HTMLInputElement).value).toBe("2");
    expect((within(torrents).getByLabelText("Maximum download size unit") as HTMLSelectElement).value).toBe("TB");
    expect(within(torrents).getByText(/1 to 1,000/)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Save Usenet" }).hasAttribute("disabled")).toBe(true);
  });

  it("tracks dirty state, resets and saves one engine with the loaded values as expected", async () => {
    mock.downloadSettings.mockResolvedValue({ engines: [usenet, torrent] });
    mock.saveDownloadSettings.mockResolvedValue({ ...usenet, settings: { maxConcurrent: 6, minFreeBytes: 5_368_709_120, maxJobBytes: 0 }, changed: true } as never);
    render(wrap(<DownloadSettings />));
    const panel = await screen.findByRole("form", { name: "Usenet" });
    const count = within(panel).getByLabelText(/Simultaneous downloads/);
    fireEvent.change(count, { target: { value: "9" } });
    expect(within(panel).getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Reset" }));
    expect((count as HTMLInputElement).value).toBe("2");
    expect(within(panel).getByText("Saved")).toBeTruthy();

    // Changing the unit keeps the byte count, so it is not a change.
    fireEvent.change(within(panel).getByLabelText("Minimum free space unit"), { target: { value: "MB" } });
    expect((within(panel).getByLabelText(/Minimum free space$/) as HTMLInputElement).value).toBe("5368.70912");
    expect(within(panel).getByText("Saved")).toBeTruthy();

    fireEvent.change(count, { target: { value: "6" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save Usenet" }));
    await waitFor(() => expect(mock.saveDownloadSettings).toHaveBeenCalledWith(
      "usenet",
      { maxConcurrent: 6, minFreeBytes: 5_368_709_120, maxJobBytes: 0 },
      { maxConcurrent: 2, minFreeBytes: 5_368_709_120, maxJobBytes: 0 },
    ));
    await waitFor(() => expect(within(panel).getByText("Saved")).toBeTruthy());
  });

  it("blocks out-of-range and partial values without rounding them", async () => {
    mock.downloadSettings.mockResolvedValue({ engines: [usenet, torrent] });
    render(wrap(<DownloadSettings />));
    const panel = await screen.findByRole("form", { name: "Usenet" });
    fireEvent.change(within(panel).getByLabelText(/Simultaneous downloads/), { target: { value: "129" } });
    expect(within(panel).getByText("Enter a whole number from 1 to 128.")).toBeTruthy();
    fireEvent.change(within(panel).getByLabelText(/Simultaneous downloads/), { target: { value: "2" } });
    fireEvent.change(within(panel).getByLabelText(/Maximum download size$/), { target: { value: "1.5" } });
    fireEvent.change(within(panel).getByLabelText("Maximum download size unit"), { target: { value: "MB" } });
    fireEvent.change(within(panel).getByLabelText(/Maximum download size$/), { target: { value: "0.0000001" } });
    expect(within(panel).getByText(/not a whole number of bytes/)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Save Usenet" }).hasAttribute("disabled")).toBe(true);
    expect(mock.saveDownloadSettings).not.toHaveBeenCalled();
  });

  it("keeps the edits and takes the new baseline when the engine changed elsewhere", async () => {
    mock.downloadSettings.mockResolvedValue({ engines: [usenet, torrent] });
    mock.saveDownloadSettings
      .mockRejectedValueOnce(Object.assign(new Error("The Usenet settings changed after this page loaded them."), { status: 409, code: "stale", current: { maxConcurrent: 8, minFreeBytes: 0, maxJobBytes: 0 } }))
      .mockResolvedValueOnce({ ...usenet, settings: { maxConcurrent: 6, minFreeBytes: 0, maxJobBytes: 0 }, changed: true } as never);
    render(wrap(<DownloadSettings />));
    const panel = await screen.findByRole("form", { name: "Usenet" });
    fireEvent.change(within(panel).getByLabelText(/Simultaneous downloads/), { target: { value: "6" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save Usenet" }));
    expect((await within(panel).findByRole("alert")).textContent).toContain("8 simultaneous downloads");
    expect((within(panel).getByLabelText(/^Minimum free space$/) as HTMLInputElement).value).toBe("0");
    expect((within(panel).getByLabelText(/Simultaneous downloads/) as HTMLInputElement).value).toBe("6");
    fireEvent.click(within(panel).getByRole("button", { name: "Save Usenet" }));
    await waitFor(() => expect(mock.saveDownloadSettings).toHaveBeenLastCalledWith(
      "usenet",
      { maxConcurrent: 6, minFreeBytes: 0, maxJobBytes: 0 },
      { maxConcurrent: 8, minFreeBytes: 0, maxJobBytes: 0 },
    ));
  });

  it("keeps a working engine editable when the other is unavailable", async () => {
    const onOpenSetup = vi.fn();
    mock.downloadSettings.mockResolvedValue({ engines: [usenet, { engine: "torrent", label: "Torrents", limits: torrent.limits, status: "unavailable", error: "The Torrents engine is not running." }] });
    render(wrap(<DownloadSettings onOpenSetup={onOpenSetup} />));
    await screen.findByRole("form", { name: "Usenet" });
    expect(screen.getByText(/The Torrents engine is not running\. Nothing was changed\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Torrents setup" }));
    expect(onOpenSetup).toHaveBeenCalledWith("torrent");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mock.downloadSettings).toHaveBeenCalledTimes(2));
    // The speed limits of that engine were not in the first answer.
    await waitFor(() => expect(mock.downloadSpeedLimits).toHaveBeenCalledTimes(2));
  });

  it("offers a retry when the settings cannot load", async () => {
    mock.downloadSettings.mockRejectedValue(new Error("admin only"));
    render(wrap(<DownloadSettings />));
    expect(await screen.findByText(/Download settings could not load\. admin only/)).toBeTruthy();
  });
});

describe("speed limits", () => {
  const providers = [
    { engine: "usenet", id: "main", name: "Example News", bytesPerSecond: 0 },
    { engine: "usenet", id: "block", name: "Block account", bytesPerSecond: 20 * 1024 * 1024 },
    { engine: "torrent", id: "peers", name: "Torrent peers", bytesPerSecond: 0 },
  ] as const;
  const open = async () => {
    mock.downloadSettings.mockResolvedValue({ engines: [usenet, torrent] });
    mock.downloadSpeedLimits.mockResolvedValue({ providers: [...providers] });
    render(wrap(<DownloadSettings />));
    const panel = await screen.findByRole("form", { name: "Speed limits" });
    return { panel, field: (name: string) => within(panel).getByLabelText(name) as HTMLInputElement, saveButton: () => within(panel).getByRole("button", { name: "Save limits" }) };
  };

  it("reads MB/s and refuses what is not a limit", () => {
    expect(parseSpeed("0")).toEqual({ ok: true, value: 0 });
    expect(parseSpeed("2.5")).toEqual({ ok: true, value: 2_621_440 });
    expect(parseSpeed("0,1")).toEqual({ ok: true, value: 104_858 });
    for (const text of ["", "-1", "0.05", "1e3", "1.234", "1,000", "fast", "12345678"]) expect(parseSpeed(text).ok, text).toBe(false);
  });

  it("has one field for each provider and saves only the changed one", async () => {
    mock.saveDownloadSpeedLimit.mockImplementation(async (limit) => limit);
    const { panel, field, saveButton } = await open();
    expect(["Example News", "Block account", "Torrent peers"].map(name => field(name).value)).toEqual(["0", "20", "0"]);
    expect(within(panel).getAllByText("No limit")).toHaveLength(2);
    expect(within(panel).getByText("About 168 Mbit/s")).toBeTruthy();
    expect(saveButton().hasAttribute("disabled")).toBe(true);

    fireEvent.change(field("Example News"), { target: { value: "5" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Reset" }));
    expect(field("Example News").value).toBe("0");
    expect(within(panel).getByText("Saved")).toBeTruthy();

    fireEvent.change(field("Example News"), { target: { value: "5" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(within(panel).getByText("Saved")).toBeTruthy());
    expect(mock.saveDownloadSpeedLimit.mock.calls).toEqual([[{ engine: "usenet", id: "main", name: "Example News", bytesPerSecond: 5_242_880 }]]);
    expect(field("Example News").value).toBe("5");
  });

  it("keeps the text of a provider that did not save and names it", async () => {
    mock.saveDownloadSpeedLimit.mockImplementation(async (limit) => {
      if (limit.engine === "torrent") throw new Error("The Torrents engine did not save the speed limit.");
      return limit;
    });
    const { panel, field, saveButton } = await open();
    fireEvent.change(field("Example News"), { target: { value: "5" } });
    fireEvent.change(field("Torrent peers"), { target: { value: "3" } });
    fireEvent.click(saveButton());
    expect((await within(panel).findByRole("alert")).textContent).toContain("Torrent peers: The Torrents engine did not save the speed limit.");
    expect([field("Example News").value, field("Torrent peers").value]).toEqual(["5", "3"]);
    expect(within(panel).getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Reset" }));
    expect([field("Example News").value, field("Torrent peers").value]).toEqual(["5", "0"]);
  });

  it("follows the server again after an edit is typed back to the saved value", async () => {
    mock.downloadSettings.mockResolvedValue({ engines: [usenet, torrent] });
    mock.downloadSpeedLimits.mockResolvedValue({ providers: [...providers] });
    const client = new QueryClient();
    render(<MantineProvider><QueryClientProvider client={client}><DownloadSettings /></QueryClientProvider></MantineProvider>);
    const panel = await screen.findByRole("form", { name: "Speed limits" });
    const field = within(panel).getByLabelText("Example News") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "5" } });
    fireEvent.change(field, { target: { value: "0" } });
    client.setQueryData(["admin", "download-speed-limits"], { providers: [{ ...providers[0], bytesPerSecond: 10 * 1024 * 1024 }] });
    await waitFor(() => expect(field.value).toBe("10"));
    expect(within(panel).getByText("Saved")).toBeTruthy();
  });

  it("does not save a value that is not a limit", async () => {
    const { panel, field, saveButton } = await open();
    fireEvent.change(field("Example News"), { target: { value: "0.05" } });
    expect(within(panel).getByText("The lowest limit is 0.1 MB/s. Use 0 for no limit.")).toBeTruthy();
    expect(saveButton().hasAttribute("disabled")).toBe(true);
  });
});

describe("Downloads tabs", () => {
  it("shows History after Queue and hides the usage chart in Settings", async () => {
    mock.downloadSettings.mockResolvedValue({ engines: [usenet, torrent] });
    const onTab = vi.fn();
    const { rerender } = render(wrap(<AcquisitionControl adminId="a" activeSection="downloads" downloadTab="queue" onDownloadTabChange={onTab} />));
    expect(screen.getByTestId("usage-chart")).toBeTruthy();
    const tabs = within(screen.getByRole("tablist", { name: "Download operations" })).getAllByRole("tab").map(tab => tab.textContent);
    expect(tabs).toEqual(["Queue", "History", "Wanted", "Settings"]);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(onTab).toHaveBeenCalledWith("history");
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    expect(onTab).toHaveBeenCalledWith("settings");
    rerender(wrap(<AcquisitionControl adminId="a" activeSection="downloads" downloadTab="settings" onDownloadTabChange={onTab} />));
    expect(await screen.findByRole("form", { name: "Usenet" })).toBeTruthy();
    expect(screen.queryByTestId("usage-chart")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Queue" }));
    expect(onTab).toHaveBeenLastCalledWith(undefined);
  });
});
