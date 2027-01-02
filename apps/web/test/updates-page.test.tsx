import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AvailableUpdate, UpdateStatus } from "@tantalar/contracts";
import { ProductVersion, shortVersion } from "../src/shell/ProductVersion";
import { UpdateNotice, UpdatesPage } from "../src/shell/UpdatesPage";
import { interruptions, splitPoint } from "../src/shell/updates-model";
import { matchingPages, matchingSettings } from "../src/shell/control-search";
import { api } from "../src/api";

vi.mock("../src/api", () => ({ api: { updates: vi.fn(), updateHistory: vi.fn(), checkForUpdates: vi.fn(), setUpdateCheck: vi.fn(), installUpdate: vi.fn(), version: vi.fn() } }));
const mock = vi.mocked(api);

const available = (over: Partial<AvailableUpdate> = {}): AvailableUpdate => ({
  version: "0.0.2", label: "0.0.2 Alpha", publishedAt: "2026-12-20T10:00:00Z", notesUrl: "https://example.test/v0.0.2", installBlocked: null,
  notes: [{ version: "0.0.2", label: "0.0.2 Alpha", changes: ["Flows: build your own automations. See https://example.test/flows."] }],
  ...over,
});
const status = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({
  current: { version: "0.0.1", label: "0.0.1 Alpha", channel: "alpha" },
  install: "mac",
  check: { enabled: true, lastCheckedAt: "2026-12-25T10:00:00Z", error: null },
  available: null, active: { streams: 0, downloads: 0 }, progress: null, lastResult: null,
  ...over,
});
const updated = vi.fn();
function mount(node: React.ReactNode = <UpdatesPage onUpdated={updated} />) {
  return render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider></MantineProvider>);
}
const heading = (name: string | RegExp) => screen.findByRole("heading", { name });

beforeEach(() => {
  vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation((query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  mock.updates.mockResolvedValue(status());
  mock.updateHistory.mockResolvedValue({ releases: [], installs: [] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the version", () => {
  it("is up to date", async () => {
    mount();
    await heading("Tantalar is up to date");
    expect(screen.queryByRole("heading", { name: "What changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
  });

  it("shows readable labels and inline hyphenated version tag copy buttons in the hero without a duplicate sidebar card", async () => {
    const version = (build: number) => ({ version: `0.1.0-alpha.20261225.${build}`, label: `0.1.0 alpha.20261225.${build}` });
    mock.updates.mockResolvedValue(status({ current: { ...version(1307), channel: "alpha" }, available: available(version(1309)) }));
    mount();
    const heroCard = (await heading("Tantalar 0.1.0 alpha.20261225.1309 is available")).closest("section")!;
    expect(screen.queryByRole("heading", { name: "This installation" })).toBeNull();
    expect(within(heroCard).getAllByText("0.1.0 alpha.20261225.1307").length).toBeGreaterThan(0);
    within(heroCard).getByRole("button", { name: "Copy installed version tag 0.1.0-alpha.20261225.1307" });
    within(heroCard).getByRole("button", { name: "Copy available version tag 0.1.0-alpha.20261225.1309" });
    const settingsCard = (await heading("Check for updates every day")).closest("section")!;
    expect(settingsCard).toBe(heroCard);
    within(settingsCard).getByText("Install method");
    within(settingsCard).getByText("Last check");
  });

  it("was never checked", async () => {
    mock.updates.mockResolvedValue(status({ check: { enabled: true, lastCheckedAt: null, error: null } }));
    mount();
    await heading("Not checked for updates yet");
    expect(screen.queryByText("Last check")).toBeNull();
  });

  it("shows why a check failed, and keeps the update that it knows", async () => {
    mock.updates.mockResolvedValue(status({ check: { enabled: true, lastCheckedAt: null, error: "GitHub does not answer." } }));
    mount();
    await heading("Could not check for updates");
    screen.getByText("GitHub does not answer.");
    cleanup();
    mock.updates.mockResolvedValue(status({ available: available(), check: { enabled: true, lastCheckedAt: "2026-12-25T10:00:00Z", error: "GitHub does not answer." } }));
    mount();
    await heading("Tantalar 0.0.2 Alpha is available");
    screen.getByText("The newest check failed. GitHub does not answer.");
  });

  it("checks now", async () => {
    mock.checkForUpdates.mockResolvedValue(status({ available: available() }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));
    await heading("Tantalar 0.0.2 Alpha is available");
  });

  it("turns the daily check off", async () => {
    mock.setUpdateCheck.mockResolvedValue(status({ check: { enabled: false, lastCheckedAt: null, error: null } }));
    mount();
    fireEvent.click(await screen.findByRole("switch", { name: "Check for updates every day" }));
    await waitFor(() => expect(mock.setUpdateCheck).toHaveBeenCalledWith(false));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(false));
  });

  it("has no check for a nightly build", async () => {
    mock.updates.mockResolvedValue(status({ current: { version: "0.0.2-nightly.1", label: "Nightly", channel: "nightly" }, install: "docker" }));
    mount();
    await heading("Nightly build");
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    screen.getByText("Install method");
    screen.getByText("Docker");
    screen.getByRole("button", { name: "Copy installed version tag 0.0.2-nightly.1" });
  });

  it("says why the last update did not install and reveals saved log lines", async () => {
    mock.updates.mockResolvedValue(status({
      available: available(),
      lastResult: {
        version: "0.0.2",
        installed: false,
        error: "The disk is full.",
        at: "2026-12-25T10:00:00Z",
        log: ["[10:00:00] Starting update to 0.0.2", "[10:00:02] Update failed: The disk is full."],
      },
    }));
    mount();
    expect((await screen.findAllByText("0.0.2 Alpha did not install")).length).toBeGreaterThan(0);
    screen.getByText("The disk is full. The installed version still runs.");
    fireEvent.click(screen.getByRole("button", { name: "Update log" }));
    screen.getByText("Starting update to 0.0.2");
  });

  it("shows a completion banner after a reload from a finished update", async () => {
    window.sessionStorage.setItem("tantalar:update-completed", JSON.stringify({
      from: "0.0.1", version: "0.0.2", label: "0.0.2 Alpha", finishedAt: "2026-12-25T10:02:00Z",
    }));
    mock.updates.mockResolvedValue(status({ current: { version: "0.0.2", label: "0.0.2 Alpha", channel: "alpha" } }));
    mount();
    const banner = await screen.findByTestId("update-completed-banner");
    expect(banner.textContent).toContain("Updated to 0.0.2 Alpha");
    fireEvent.click(within(banner).getByRole("button", { name: "Dismiss update confirmation" }));
    expect(screen.queryByTestId("update-completed-banner")).toBeNull();
  });
});

describe("the notes", () => {
  it("shows available release changes at the top of Release history without a duplicate card", async () => {
    mock.updates.mockResolvedValue(status({ available: available() }));
    mock.updateHistory.mockResolvedValue({
      releases: [
        { version: "0.0.2", label: "0.0.2 Alpha", changes: ["Flows: duplicate should be deduplicated."], day: "2026-12-20", url: "https://example.test/v0.0.2" },
        { version: "0.0.1", label: "0.0.1 Alpha", changes: ["Core: installed version."], day: "2026-12-19", url: "https://example.test/v0.0.1" },
      ],
      installs: [],
    });
    mount();
    const historyCard = (await heading("Release history")).closest("section")!;
    await within(historyCard).findByText("Installed");
    expect(screen.queryByRole("heading", { name: "What changes" })).toBeNull();
    expect(screen.getAllByRole("heading", { level: 2 }).map((node) => node.textContent)).toEqual([
      "Tantalar 0.0.2 Alpha is available",
      "Release history",
    ]);
    expect(within(historyCard).getAllByRole("heading", { level: 3 }).map((node) => node.textContent)).toEqual([
      "0.0.2 Alpha",
      "0.0.1 Alpha",
    ]);
    within(historyCard).getByText("Available");
    expect(within(historyCard).getByRole("link", { name: "example.test/flows" }).getAttribute("href")).toBe("https://example.test/flows");
    within(historyCard).getByText(/Build your own automations\./);
  });

  it("folds older versions in the unified Release history when a person skipped versions", async () => {
    const notes = ["0.0.4", "0.0.3", "0.0.2"].map((version) => ({ version, label: `${version} Alpha`, changes: [`Change: in ${version}.`] }));
    mock.updates.mockResolvedValue(status({ available: available({ version: "0.0.4", label: "0.0.4 Alpha", notes }) }));
    mock.updateHistory.mockResolvedValue({
      releases: [{ version: "0.0.1", label: "0.0.1 Alpha", changes: ["Base: current version."], day: "2026-12-18", url: "https://example.test/v0.0.1" }],
      installs: [],
    });
    mount();
    const historyCard = (await heading("Release history")).closest("section")!;
    const showOlder = await within(historyCard).findByRole("button", { name: "Show 1 older version" });
    within(historyCard).getByRole("heading", { level: 3, name: "0.0.4 Alpha" });
    within(historyCard).getByRole("heading", { level: 3, name: "0.0.3 Alpha" });
    within(historyCard).getByRole("heading", { level: 3, name: "0.0.2 Alpha" });
    expect(within(historyCard).queryByRole("heading", { level: 3, name: "0.0.1 Alpha" })).toBeNull();
    fireEvent.click(showOlder);
    within(historyCard).getByRole("heading", { level: 3, name: "0.0.1 Alpha" });
  });

  it("keeps the full changelog of a release closed below its short list, and shows none for an older release", async () => {
    const details = [{ group: "Downloads", changes: ["Codec column: shows <b>HEVC</b>.", "Queue order: stays after a reload."] }, { group: "Phones", changes: ["Menu: opens faster."] }];
    mock.updates.mockResolvedValue(status({ available: available({ notes: [{ version: "0.0.2", label: "0.0.2 Alpha", changes: ["Downloads: better."], details }] }) }));
    mock.updateHistory.mockResolvedValue({ releases: [{ version: "0.0.1", label: "0.0.1 Alpha", changes: ["Core: installed version."], day: null, url: "https://example.test/v0.0.1" }], installs: [] });
    mount();
    const historyCard = (await heading("Release history")).closest("section")!;
    await within(historyCard).findByText("Installed version.");
    const [toggle, ...others] = within(historyCard).getAllByRole("button", { name: /full changelog/i });
    expect(others).toEqual([]);
    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(within(historyCard).queryByRole("heading", { name: "Downloads" })).toBeNull();
    fireEvent.click(toggle!);
    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
    expect(within(historyCard).getAllByRole("heading", { level: 4 }).map((node) => node.textContent)).toEqual(["Downloads", "Phones"]);
    within(historyCard).getByText("Shows <b>HEVC</b>.");
    within(historyCard).getByText("Opens faster.");
  });

  it("splits a point only at a short topic", () => {
    expect(splitPoint("Webhooks: a saved webhook")).toEqual({ topic: "Webhooks", text: "A saved webhook" });
    expect(splitPoint("See https://example.test/a")).toEqual({ topic: null, text: "See https://example.test/a" });
    expect(splitPoint(`${"x".repeat(70)}: text`).topic).toBeNull();
  });
});

describe("the history", () => {
  const entry = (n: number) => ({ version: `0.0.${n}`, label: `0.0.${n} Alpha`, changes: [`Topic ${n}: change ${n}.`], day: n === 1 ? "2026-12-26" : null, url: `https://example.test/v0.0.${n}` });

  it("shows the changelog with the installed version marked, and folds the older versions", async () => {
    mock.updates.mockResolvedValue(status({ current: { version: "0.0.9", label: "0.0.9 Alpha", channel: "alpha" } }));
    mock.updateHistory.mockResolvedValue({ releases: [9, 8, 7, 6, 5].map(entry), installs: [] });
    mount();
    const card = (await heading("Release history")).closest("section")!;
    expect((await within(card).findByRole("link", { name: "0.0.9 Alpha" })).getAttribute("href")).toBe("https://example.test/v0.0.9");
    expect(within(card).getAllByText("Installed")).toHaveLength(1);
    expect(within(card).queryByRole("link", { name: "0.0.6 Alpha" })).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Show 2 older versions" }));
    within(card).getByRole("link", { name: "0.0.6 Alpha" });
    expect(screen.queryByRole("heading", { name: "Install history" })).toBeNull();
  });

  it("keeps current, failed and older installs in the collapsed status panel", async () => {
    mock.updates.mockResolvedValue(status({ current: { version: "0.0.1", label: "0.0.1 Alpha", channel: "alpha" } }));
    mock.updateHistory.mockResolvedValue({ releases: [entry(1)], installs: [
      { at: "2026-12-27T10:00:00Z", version: "0.0.2", label: "0.0.2 Alpha", from: { version: "0.0.1", label: "0.0.1 Alpha" }, error: "The disk is full." },
      { at: "2026-12-26T10:00:00Z", version: "0.0.1", label: "0.0.1 Alpha", from: { version: "0.0.0", label: "0.0.0 Alpha" }, error: null },
      ...Array.from({ length: 4 }, (_, n) => ({ at: "2026-12-24T10:00:00Z", version: `older-${n}`, label: `Older ${n}`, error: null })),
    ] });
    mount();
    const toggle = await screen.findByRole("button", { name: "Install history" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const card = toggle.closest("section")!;
    within(card).getByRole("button", { name: "Check now" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    within(card).getByText("0.0.2 Alpha");
    within(card).getByText("Failed");
    within(card).getByText("The disk is full.");
    within(card).getByText("Current");
    expect(within(card).queryByText(/Replaced/)).toBeNull();
    expect(card.querySelector("time")?.dateTime).toBe("2026-12-27T10:00:00Z");
    fireEvent.click(within(card).getByRole("button", { name: "Show 1 older entry" }));
    within(card).getByText("Older 3");
  });

  it("says how to load an empty changelog, and offers a new try after an error", async () => {
    mount();
    await screen.findByText(/The list has no changes/);
    cleanup();
    mock.updates.mockResolvedValue(status({ check: { enabled: true, lastCheckedAt: null, error: null } }));
    mount();
    await screen.findByText(/Select Check now to load/);
    cleanup();
    mock.updateHistory.mockRejectedValueOnce(new Error("No answer."));
    mount();
    await screen.findByText("No answer.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(/Select Check now to load/);
  });
});

describe("the installation", () => {
  it("starts a Docker update in one click and shows a refusal inline", async () => {
    mock.updates.mockResolvedValue(status({ install: "docker", available: available() }));
    mock.installUpdate.mockRejectedValue(new Error("The service stopped."));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Update now" }));
    expect((await screen.findByRole("alert")).textContent).toContain("The service stopped.");
    expect(mock.installUpdate).toHaveBeenCalledExactlyOnceWith("0.0.2");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks first, and names what a restart interrupts", async () => {
    mock.updates.mockResolvedValue(status({ available: available(), active: { streams: 2, downloads: 1 } }));
    mock.installUpdate.mockResolvedValue(status({ available: available(), progress: { state: "downloading", stage: "downloading", version: "0.0.2", percent: 42 } }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Update now" }));
    const dialog = await screen.findByRole("dialog", { name: "Update to 0.0.2 Alpha?" });
    expect(dialog.textContent).toContain("2 people are watching and 1 download is running now.");
    expect(mock.installUpdate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Update now" }));
    await heading("Updating to 0.0.2 Alpha");
    expect(mock.installUpdate).toHaveBeenCalledWith("0.0.2");
    screen.getByText("39%");
    screen.getByRole("heading", { name: "Included in this update" });
  });

  it("keeps the reason of a refused update in the dialog", async () => {
    mock.updates.mockResolvedValue(status({ available: available() }));
    mock.installUpdate.mockRejectedValue(new Error("The newest version is now 0.0.3 Alpha."));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Update now" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Update now" }));
    await within(dialog).findByText("The newest version is now 0.0.3 Alpha.");
  });

  it.each([
    ["linux", ["curl -fsSL https://tantalar.app/install.sh | sh"]],
    ["mac", ["curl -fsSL https://tantalar.app/install.sh | sh"]],
    ["windows", ["irm https://tantalar.app/install.ps1 | iex"]],
    ["source", []],
  ] as const)("shows the reason, backup link, docs link and commands for %s", async (install, commands) => {
    mock.updates.mockResolvedValue(status({ install, available: available({ installBlocked: "Not here." }) }));
    mount();
    const panel = (await heading("Tantalar 0.0.2 Alpha is available")).closest("section")!;
    within(panel).getByText("Not here.");
    expect(within(panel).getByRole("link", { name: "Open Configuration and backups" }).getAttribute("href")).toBe("#/admin/system/backups");
    expect(within(panel).getByRole("link", { name: "update guide" }).getAttribute("href")).toBe("https://docs.tantalar.app/install/update/");
    expect([...panel.querySelectorAll("code")].map((node) => node.textContent)).toEqual(commands);
    expect(within(panel).queryByRole("button", { name: "Update now" })).toBeNull();
  });

  it("shows Unraid Docker-tab steps, backup link and Unraid docs link without host service or Compose commands", async () => {
    mock.updates.mockResolvedValue(status({
      install: "unraid",
      available: available({
        version: "0.1.0-alpha.20261231.1500",
        label: "0.1.0 alpha.20261231.1500",
        installBlocked: "Unraid manages updates for this container from the Unraid Docker tab.",
      }),
    }));
    mount();
    const panel = (await heading("Tantalar 0.1.0 alpha.20261231.1500 is available")).closest("section")!;
    const settingsCard = (await heading("Check for updates every day")).closest("section")!;
    within(settingsCard).getByText("Unraid (Docker)");
    expect(panel.textContent).not.toContain("host update service");
    expect(panel.textContent).not.toContain("docker compose");
    expect(within(panel).getByRole("link", { name: "Open Configuration and backups" }).getAttribute("href")).toBe("#/admin/system/backups");
    expect(within(panel).getByRole("link", { name: "Unraid update guide" }).getAttribute("href")).toBe("https://docs.tantalar.app/install/unraid/#update");
    expect([...panel.querySelectorAll("code")].map((node) => node.textContent)).toEqual(["0.1.0-alpha.20261231.1500"]);
  });

  it("lets generic Docker switch between Docker Compose and docker run with segmented buttons (no radio buttons)", async () => {
    mock.updates.mockResolvedValue(status({
      install: "docker",
      available: available({
        version: "0.1.0-alpha.20261231.1500",
        label: "0.1.0 alpha.20261231.1500",
        installBlocked: "This Docker installation cannot update itself without the host update service.",
      }),
    }));
    mount();
    const panel = (await heading("Tantalar 0.1.0 alpha.20261231.1500 is available")).closest("section")!;
    expect(panel.querySelectorAll('input[type="radio"]')).toHaveLength(0);
    expect(within(panel).getByRole("link", { name: "Open Configuration and backups" }).getAttribute("href")).toBe("#/admin/system/backups");

    const composeBtn = within(panel).getByRole("button", { name: "Docker Compose" });
    const runBtn = within(panel).getByRole("button", { name: "docker run" });
    expect(composeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(runBtn.getAttribute("aria-pressed")).toBe("false");
    expect([...panel.querySelectorAll("code")].map((node) => node.textContent)).toEqual([
      "TANTALAR_IMAGE_TAG=0.1.0-alpha.20261231.1500",
      "docker compose pull && docker compose up -d",
    ]);
    expect(panel.textContent).not.toContain("docker exec tantalar");
    expect(within(panel).getByRole("link", { name: "Docker Compose update guide" }).getAttribute("href")).toBe("https://docs.tantalar.app/install/update/#with-docker-compose");

    fireEvent.click(runBtn);
    expect(composeBtn.getAttribute("aria-pressed")).toBe("false");
    expect(runBtn.getAttribute("aria-pressed")).toBe("true");
    expect([...panel.querySelectorAll("code")].map((node) => node.textContent)).toEqual([
      "docker pull ghcr.io/tantalarapp/tantalar:0.1.0-alpha.20261231.1500",
    ]);
    expect(within(panel).getByRole("link", { name: "Docker update guide" }).getAttribute("href")).toBe("https://docs.tantalar.app/install/update/#with-docker-without-a-compose-file");
  });

  it("shows Kubernetes image tag steps and backup link", async () => {
    mock.updates.mockResolvedValue(status({
      install: "kubernetes",
      available: available({
        version: "0.1.0-alpha.20261231.1500",
        label: "0.1.0 alpha.20261231.1500",
        installBlocked: "Kubernetes manages updates for this container. Update the image tag in your deployment or Helm values.",
      }),
    }));
    mount();
    const panel = (await heading("Tantalar 0.1.0 alpha.20261231.1500 is available")).closest("section")!;
    const settingsCard = (await heading("Check for updates every day")).closest("section")!;
    within(settingsCard).getByText("Kubernetes");
    expect(within(panel).getByRole("link", { name: "Open Configuration and backups" }).getAttribute("href")).toBe("#/admin/system/backups");
    expect([...panel.querySelectorAll("code")].map((node) => node.textContent)).toEqual([
      "ghcr.io/tantalarapp/tantalar:0.1.0-alpha.20261231.1500",
    ]);
  });

  it("counts what runs", () => {
    expect(interruptions({ streams: 0, downloads: 0 })).toBeNull();
    expect(interruptions({ streams: 1, downloads: 0 })).toBe("1 person is watching now.");
    expect(interruptions({ streams: 0, downloads: 2 })).toBe("2 downloads are running now.");
  });
});

describe("while an update runs", () => {
  const installing = status({ available: available(), progress: { state: "installing", version: "0.0.2" } });
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it("opens the page again when the new version answers", async () => {
    vi.useFakeTimers();
    mock.updates.mockResolvedValue(installing);
    mock.version.mockRejectedValue(new Error("offline"));
    mount();
    await pass(10_000);
    screen.getByText("Restarting Tantalar");
    screen.getByText("94%");
    expect(updated).not.toHaveBeenCalled();
    mock.version.mockResolvedValue({ version: "0.0.2" } as Awaited<ReturnType<typeof api.version>>);
    await pass(2_100);
    expect(updated).toHaveBeenCalledTimes(1);
    await pass(10_000);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it("shows Docker layer progress, stages, and live console output with hide toggle", async () => {
    mock.updates.mockResolvedValue(status({
      install: "docker",
      available: available(),
      progress: {
        state: "downloading",
        stage: "downloading",
        version: "0.0.2",
        percent: 50,
        detail: "4 of 8 layers",
        startedAt: "2026-12-25T10:00:00Z",
        log: ["[10:00:01] Verifying signed release", "[10:00:04] a1b2c3d4: Pull complete"],
      },
    }));
    mount();
    await heading("Updating to 0.0.2 Alpha");
    screen.getByText("Downloading image");
    screen.getByText("45%");
    expect(screen.getAllByText("4 of 8 layers").length).toBeGreaterThan(0);
    screen.getByText("Step 2 of 4");
    const consoleBox = screen.getByTestId("update-console");
    expect(consoleBox.textContent).toContain("Verifying signed release");
    expect(consoleBox.textContent).toContain("a1b2c3d4: Pull complete");
    fireEvent.click(within(consoleBox).getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("log", { name: "Live update output" })).toBeNull();
    fireEvent.click(within(consoleBox).getByRole("button", { name: "Show" }));
    screen.getByRole("log", { name: "Live update output" });
  });

  it("stays indeterminate for a legacy Docker host script without stage metadata", async () => {
    mock.updates.mockResolvedValue(status({
      install: "docker",
      available: available(),
      progress: { state: "installing", version: "0.0.2" },
    }));
    mount();
    await heading("Updating to 0.0.2 Alpha");
    screen.getByText("Updating Tantalar");
    expect(screen.queryByText("88%")).toBeNull();
    expect(screen.queryByText(/Step \d+ of 4/)).toBeNull();
  });

  it("says what to do after five minutes, and keeps trying", async () => {
    vi.useFakeTimers();
    mock.updates.mockResolvedValue(installing);
    mock.version.mockRejectedValue(new Error("offline"));
    mount();
    await pass(4 * 60_000);
    screen.getByRole("heading", { name: "Updating to 0.0.2 Alpha" });
    await pass(70_000);
    screen.getByRole("heading", { name: "The update takes longer than normal" });
    expect(screen.getByRole("alert").textContent).toContain("menu bar");
    mock.version.mockResolvedValue({ version: "0.0.2" } as Awaited<ReturnType<typeof api.version>>);
    await pass(2_100);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it("transitions to restarting when the server stops before the next answer and appends reconnect log once", async () => {
    vi.useFakeTimers();
    mock.updates.mockResolvedValue(status({
      available: available(),
      progress: { state: "downloading", version: "0.0.2", percent: 96, log: ["[10:00:00] Downloading update"] },
    }));
    mock.version.mockResolvedValue({ version: "0.0.1" } as Awaited<ReturnType<typeof api.version>>);
    mount();
    await pass(2_100);
    screen.getByText("77%");
    mock.version.mockRejectedValue(new Error("offline"));
    await pass(2_100);
    screen.getByText("Restarting Tantalar");
    screen.getByText("94%");
    expect(screen.queryByText("77%")).toBeNull();
    await pass(4_200);
    const consoleText = screen.getByTestId("update-console").textContent ?? "";
    expect(consoleText).toContain("Downloading update");
    expect(consoleText.match(/Server stopped for restart; waiting to reconnect\.\.\./g)).toHaveLength(1);
  });

  it("does not count a slow download as a missing answer", async () => {
    vi.useFakeTimers();
    mock.updates.mockResolvedValue(status({ available: available(), progress: { state: "downloading", version: "0.0.2", percent: 10 } }));
    mock.version.mockResolvedValue({ version: "0.0.1" } as Awaited<ReturnType<typeof api.version>>);
    mount();
    await pass(10 * 60_000);
    screen.getByRole("heading", { name: "Updating to 0.0.2 Alpha" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("returns to the page with the reason when the old version comes back", async () => {
    vi.useFakeTimers();
    mock.updates.mockResolvedValue(installing);
    mock.version.mockResolvedValue({ version: "0.0.1" } as Awaited<ReturnType<typeof api.version>>);
    mount();
    await pass(100);
    mock.updates.mockResolvedValue(status({ available: available(), lastResult: { version: "0.0.2", installed: false, error: "It did not start.", at: "2026-12-25T10:00:00Z" } }));
    await pass(2_100);
    expect(screen.getAllByText("0.0.2 Alpha did not install").length).toBeGreaterThan(0);
    expect(updated).not.toHaveBeenCalled();
  });
});

describe("the quiet signs outside the page", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ version: "0.0.1", label: "0.0.1 Alpha" }), { status: 200 }))));

  it("keeps the installed version in the header and adds a link only when an update exists", async () => {
    mount(<ProductVersion checkUpdates />);
    await screen.findByText("0.0.1 Alpha");
    expect(screen.queryByRole("link")).toBeNull();
    cleanup();
    mock.updates.mockResolvedValue(status({ available: available() }));
    mount(<ProductVersion checkUpdates />);
    expect((await screen.findByRole("link", { name: "Update available" })).getAttribute("href")).toBe("#/admin/system/updates");
    expect(await screen.findByText("0.0.1 Alpha")).toBeTruthy();
  });

  it.each([
    ["0.4.2 alpha.20300102.1234", "0.4.2 · 1234"],
    ["0.4.2 Alpha", "0.4.2 Alpha"],
    ["1.0.0", "1.0.0"],
  ])("shortens %s to %s in a narrow header", (label, short) => expect(shortVersion(label)).toBe(short));

  it("does not ask for updates outside Control", async () => {
    mount(<ProductVersion />);
    await screen.findByText("0.0.1 Alpha");
    expect(mock.updates).not.toHaveBeenCalled();
  });

  it("adds the update action to the Overview heading only when an update exists", async () => {
    mount(<UpdateNotice />);
    await waitFor(() => expect(mock.updates).toHaveBeenCalled());
    expect(screen.queryByRole("link")).toBeNull();
    cleanup();
    mock.updates.mockResolvedValue(status({ available: available() }));
    mount(<UpdateNotice />);
    const link = await screen.findByRole("link", { name: "Update available 0.0.2 Alpha Release notes" });
    expect(link.getAttribute("href")).toBe("#/admin/system/updates");
  });

  it("is in the search of Control", () => {
    expect(matchingPages("upgrade").map((page) => page.id)).toContain("system/updates");
    expect(matchingSettings("check for updates").map((entry) => entry.label)).toContain("Check for updates every day");
  });
});
