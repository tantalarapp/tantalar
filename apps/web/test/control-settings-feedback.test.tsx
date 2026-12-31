import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import { api, type ClientListenerStatus, type LibraryRecord, type ScheduledJob } from "../src/api";
import { ClientAppsView, clientAppAddress, clientRemoteState } from "../src/admin/views";
import { PluginsView } from "../src/admin/ExtensionsView";
import { RecycleBinPage } from "../src/shell/RecycleBinPage";
import { JobsPage } from "../src/shell/JobsPage";
import { QueueView } from "../src/admin/views";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }) });

function wrap(ui: React.ReactNode) {
  return <MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider></MantineProvider>;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const jellyfin = (overrides: Partial<ClientListenerStatus> = {}): ClientListenerStatus => ({
  enabled: true, listening: true, address: "http://0.0.0.0:8096", host: "0.0.0.0", port: 8096,
  serverName: "Tantalar", reportedVersion: "12.4.0", serverId: "4f1c2b0a9d8e4c7b8a6f5e4d3c2b1a09", devices: [], ...overrides,
});

describe("Jellyfin connection panel", () => {
  it("chooses an address that another device can use", () => {
    expect(clientAppAddress(jellyfin({ host: "192.168.1.20" }), "localhost")).toEqual({ kind: "listener", url: "http://192.168.1.20:8096" });
    expect(clientAppAddress(jellyfin({ host: "fd00::20" }), "localhost")).toEqual({ kind: "listener", url: "http://[fd00::20]:8096" });
    expect(clientAppAddress(jellyfin(), "nas.local")).toEqual({ kind: "page", url: "http://nas.local:8096" });
    expect(clientAppAddress(jellyfin({ host: "" }), "127.0.0.1")).toEqual({ kind: "unknown", url: "http://<server address>:8096" });
    expect(clientAppAddress(jellyfin({ host: "127.0.0.1" }), "nas.local").kind).toBe("loopback");
  });

  it("leads with the task and offers Copy only for a usable address", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue(jellyfin({ host: "192.168.1.20" }));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    expect(await screen.findByRole("heading", { name: "Connect a Jellyfin app" })).toBeTruthy();
    expect(screen.getByTestId("jellyfin-state").textContent).toBe("Listening on port 8096");
    expect(screen.getByText(/You do not need a separate Jellyfin server/)).toBeTruthy();
    expect(screen.getByTestId("jellyfin-address").textContent).toBe("http://192.168.1.20:8096");
    expect(screen.getByRole("button", { name: "Copy server address" })).toBeTruthy();
    // Technical facts stay out of the first view.
    const details = screen.getByRole("button", { name: "View technical details" });
    expect(screen.getByText("4f1c2b0a9d8e4c7b8a6f5e4d3c2b1a09").closest("dl")?.hidden).toBe(true);
    fireEvent.click(details);
    expect(screen.getByText("4f1c2b0a9d8e4c7b8a6f5e4d3c2b1a09").closest("dl")?.hidden).toBe(false);
  });

  it("corrects the shown address when Docker uses another port", async () => {
    const inDocker = (port: number) => jellyfin({ host: "192.168.1.20", portSetting: { scope: "address", port, restartRequired: false } });
    vi.spyOn(api, "clientListener").mockResolvedValue(inDocker(8096));
    const save = vi.spyOn(api, "setClientPort").mockResolvedValue(inDocker(8097));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    const field = await screen.findByLabelText("Port for apps");
    expect(screen.getByTestId("jellyfin-state").textContent).toBe("Listening on port 8096 in Docker");
    expect(screen.getByText(/Docker uses another port/)).toBeTruthy();
    fireEvent.change(field, { target: { value: "70000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save port" }));
    expect(await screen.findByText("Enter a number from 1 to 65535.")).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "8097" } });
    fireEvent.click(screen.getByRole("button", { name: "Save port" }));
    await waitFor(() => expect(screen.getByTestId("jellyfin-address").textContent).toBe("http://192.168.1.20:8097"));
    expect(save).toHaveBeenCalledWith("jellyfin", 8097);
    expect(screen.queryByText(/Docker uses another port/)).toBeNull();
  });

  it("keeps the current address until a restart, and shows why a port is refused", async () => {
    const own = (port: number, restartRequired: boolean) => jellyfin({ host: "192.168.1.20", portSetting: { scope: "listener", port, restartRequired } });
    vi.spyOn(api, "clientListener").mockResolvedValue(own(8096, false));
    vi.spyOn(api, "setClientPort").mockRejectedValueOnce(new Error("Port 8200 is already in use on this server.")).mockResolvedValue(own(8201, true));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    const field = await screen.findByLabelText("Port for apps");
    fireEvent.change(field, { target: { value: "8200" } });
    fireEvent.click(screen.getByRole("button", { name: "Save port" }));
    expect(await screen.findByText("Port 8200 is already in use on this server.")).toBeTruthy();
    fireEvent.change(field, { target: { value: "8201" } });
    fireEvent.click(screen.getByRole("button", { name: "Save port" }));
    expect(await screen.findByText(/Port 8201 is saved\. Restart Tantalar/)).toBeTruthy();
    expect(screen.getByTestId("jellyfin-address").textContent).toBe("http://192.168.1.20:8096");
  });

  it("explains privileged ports below 1024 and refreshes Port for apps when another tab changes it", async () => {
    const own = (port: number, restartRequired: boolean) => jellyfin({ host: "192.168.1.20", portSetting: { scope: "listener", port, restartRequired } });
    const read = vi.spyOn(api, "clientListener")
      .mockResolvedValueOnce(own(8096, false))
      .mockResolvedValueOnce(own(8199, true));
    vi.spyOn(api, "setClientPort").mockRejectedValueOnce(new Error("request failed: 400"));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    const field = await screen.findByLabelText("Port for apps") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "80" } });
    fireEvent.click(screen.getByRole("button", { name: "Save port" }));
    expect(await screen.findByText(/Port 80 is reserved by the operating system/)).toBeTruthy();

    window.dispatchEvent(new StorageEvent("storage", { key: "tantalar.client-port.jellyfin", newValue: "8199:1" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(field.value).toBe("8199"));
  });

  it("has its own page for Emby apps, with the limit that Emby sets", async () => {
    const status = jellyfin({ host: "192.168.1.20", port: 8097, reportedVersion: "4.10.3.0" });
    const read = vi.spyOn(api, "clientListener").mockResolvedValue(status);
    render(wrap(<ClientAppsView protocol="emby" />));
    expect(await screen.findByRole("heading", { name: "Connect an Emby app" })).toBeTruthy();
    expect(read).toHaveBeenCalledWith("emby");
    expect(screen.getByTestId("emby-address").textContent).toBe("http://192.168.1.20:8097");
    expect(screen.getByTestId("emby-app-note").textContent).toMatch(/Emby sells both/);
    expect(document.body.textContent).not.toMatch(/Jellyfin/);
  });

  it("explains how to find the host when the address is unknown", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue(jellyfin({ host: "" }));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    expect((await screen.findByTestId("jellyfin-address")).textContent).toBe("http://<server address>:8096");
    expect(screen.queryByRole("button", { name: "Copy server address" })).toBeNull();
    expect(screen.getByText(/IP address or host name of the computer that runs Tantalar/)).toBeTruthy();
  });

  it("shows why the listener did not start", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue({ ...jellyfin({ host: "nas.local", listening: false }), problem: "This server does not have the address 192.168.1.9." } as ClientListenerStatus);
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    expect((await screen.findByTestId("jellyfin-state")).textContent).toBe("Not listening");
    expect(screen.getByText(/The listener did not start\. This server does not have the address 192\.168\.1\.9\./)).toBeTruthy();
  });

  it("does not offer Copy when the listener failed to start", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue(jellyfin({ host: "nas.local", listening: false }));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    await screen.findByTestId("jellyfin-state");
    expect(screen.queryByRole("button", { name: "Copy server address" })).toBeNull();
  });

  it("says how to turn the listener on when it is off", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue(jellyfin({ enabled: false, listening: false }));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    expect((await screen.findByTestId("jellyfin-state")).textContent).toBe("Off");
    expect(screen.queryByTestId("jellyfin-address")).toBeNull();
    expect(screen.getByText(/To turn the listener on, set/).textContent).toMatch(/jellyfin\.enabled to true in tantalar\.yaml and restart Tantalar/);
  });
});

describe("Jellyfin remote playback panel", () => {
  const remote = (overrides: Partial<NonNullable<ClientListenerStatus["remote"]>> = {}) =>
    ({ enabled: true, publicUrl: "https://watch.media.example", lastRequestAt: null, ...overrides });

  it("keeps a proxy request separate from proof of remote access", () => {
    expect(clientRemoteState(jellyfin(), remote({ enabled: false, publicUrl: null }))).toEqual({ tone: "neutral", label: "Off" });
    expect(clientRemoteState(jellyfin(), remote({ publicUrl: null })).label).toBe("No HTTPS address");
    expect(clientRemoteState(jellyfin({ listening: false }), remote()).label).toBe("Listener failed");
    for (const publicUrl of ["https://user@media.example", "https://*.example", "https://media.example\\foo", "https://media.example:80000"]) {
      expect(clientRemoteState(jellyfin(), remote({ publicUrl })).label).toBe("No HTTPS address");
    }
    expect(clientRemoteState(jellyfin({ enabled: false, listening: false }), remote()).label).toBe("Listener off");
    expect(clientRemoteState(jellyfin(), remote())).toEqual({ tone: "warning", label: "No proxy requests" });
    const seen = clientRemoteState(jellyfin(), remote({ lastRequestAt: "2026-12-20T18:00:00.000Z" }));
    expect(seen).toEqual({ tone: "success", label: "Proxy requests received" });
    expect(seen.label).not.toMatch(/reachable|connected|working/i);
  });

  it("hides the panel for a server that does not report remote playback", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue(jellyfin({ host: "192.168.1.20" }));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    await screen.findByTestId("jellyfin-state");
    expect(screen.queryByRole("heading", { name: "Remote playback" })).toBeNull();
    expect(screen.getByText("Server address")).toBeTruthy();
  });

  it("explains how to turn remote playback on without touching local setup", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue(jellyfin({ host: "192.168.1.20", remote: remote({ enabled: false, publicUrl: null }) }));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    const panel = await screen.findByTestId("jellyfin-remote");
    expect(within(panel).getByTestId("jellyfin-remote-state").textContent).toBe("Off");
    expect(within(panel).queryByRole("button", { name: "Copy HTTPS address" })).toBeNull();
    // Proxy trust comes first, with remote playback still off; exposure comes second.
    expect(panel.textContent).toMatch(/Register the proxy IP address in remote\.proxies with remote playback still off/);
    expect(panel.textContent!.indexOf("remote.proxies")).toBeLessThan(panel.textContent!.indexOf("remote.jellyfin.enabled"));
    // A person without a source checkout needs the place of the file and of the guide.
    expect(panel.textContent).toContain("/config/tantalar.yaml");
    expect(within(panel).getByRole("link", { name: /Tantalar repository on GitHub/ }).getAttribute("href")).toBe("https://github.com/tantalarapp/tantalar");
    // Local setup keeps its address and Copy action.
    expect(screen.getByText("Server address")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy server address" })).toBeTruthy();
  });

  it("offers the HTTPS address and says what a proxy request does not prove", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue(jellyfin({ host: "192.168.1.20", remote: remote({ lastRequestAt: "2026-12-20T18:00:00.000Z" }) }));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    const panel = await screen.findByTestId("jellyfin-remote");
    expect(within(panel).getByTestId("jellyfin-remote-address").textContent).toBe("https://watch.media.example");
    expect(within(panel).getByRole("button", { name: "Copy HTTPS address" })).toBeTruthy();
    expect(within(panel).getByTestId("jellyfin-remote-last-request").textContent).toMatch(/^Last request /);
    expect(panel.textContent).toMatch(/does not prove that a device outside your network can connect/);
    expect(panel.textContent).toMatch(/can sign in again/);
    expect(screen.getByText("Local address")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy local address" })).toBeTruthy();
    // Troubleshooting stays out of the first view and opens from the keyboard-reachable button.
    const help = within(panel).getByRole("button", { name: "Show troubleshooting" });
    expect(help.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById("jellyfin-remote-help")?.hidden).toBe(true);
    fireEvent.click(help);
    expect(within(panel).getByRole("button", { name: "Hide troubleshooting" }).getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("jellyfin-remote-help")?.hidden).toBe(false);
    for (const problem of ["Listener off", "No proxy requests", "Certificate error", "Network access denied"]) {
      expect(within(panel).getAllByText(problem).length).toBeGreaterThan(0);
    }
    expect(panel.textContent).toMatch(/never asks for a Tailscale key/);
  });

  it("does not offer Copy for an address that is not HTTPS", async () => {
    vi.spyOn(api, "clientListener").mockResolvedValue(jellyfin({ remote: remote({ publicUrl: "http://watch.example.net" }) }));
    render(wrap(<ClientAppsView protocol="jellyfin" />));
    const panel = await screen.findByTestId("jellyfin-remote");
    expect(within(panel).queryByTestId("jellyfin-remote-address")).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Copy HTTPS address" })).toBeNull();
    expect(within(panel).getByText("No HTTPS address set")).toBeTruthy();
    expect(panel.textContent).not.toContain("Open the HTTPS address");
    expect(within(panel).getByTestId("jellyfin-remote-state").textContent).toBe("No HTTPS address");
  });
});

const library = (id: string, enabled = true): LibraryRecord => ({ id, name: `Library ${id}`, rootPath: `/media/${id}`, kind: "movie", enabled, createdAt: "2026-12-01T00:00:00.000Z" } as LibraryRecord);

describe("Recycle bin", () => {
  it("explains an empty library list and links to Libraries", async () => {
    vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [library("a", false)] });
    render(wrap(<RecycleBinPage />));
    expect(await screen.findByText("No enabled libraries")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Libraries" }).getAttribute("href")).toBe("#/admin/media/libraries");
  });

  it("asks for a library when several qualify and links to rename in Matching", async () => {
    vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [library("a"), library("b")] });
    render(wrap(<RecycleBinPage />));
    expect(await screen.findByText("Choose a library to preview the cleanup.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("link", { name: "Rename in Matching" }).getAttribute("href")).toBe("#/admin/media/matching?tab=rename");
  });

  it("locks the library during preview and drops a preview for a disabled library", async () => {
    vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [library("a")] });
    let finish!: () => void;
    vi.spyOn(api, "filePreview").mockImplementation(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { token: "t", libraryId: "a", kind: "recycle", items: [], entries: [] };
    });
    const client = new QueryClient();
    render(<MantineProvider env="test"><QueryClientProvider client={client}><RecycleBinPage /></QueryClientProvider></MantineProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
    expect((screen.getByRole("textbox", { name: "Library" }) as HTMLInputElement).disabled).toBe(true);
    finish();
    await screen.findByTestId("recycle-bin-empty-preview");
    client.setQueryData(["libraries"], { libraries: [library("a", false), library("b")] });
    await waitFor(() => expect(screen.queryByTestId("recycle-bin-empty-preview")).toBeNull());
  });

  it("asks before it deletes the expired files, with their count", async () => {
    vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [library("a")] });
    const entry = (id: string, expired: boolean) => ({ id, name: `${id}.mkv`, size: 1048576, recycledAt: "2026-12-01T00:00:00.000Z", expired });
    vi.spyOn(api, "filePreview").mockResolvedValue({ token: "t", libraryId: "a", kind: "recycle", items: [], entries: [entry("one", true), entry("two", true), entry("three", false)] });
    const apply = vi.spyOn(api, "applyFilePreview").mockResolvedValue({} as never);
    render(wrap(<RecycleBinPage />));
    fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete expired files" }));
    expect(apply).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "Delete 2 expired files?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete expired files" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete 2 files" }));
    await waitFor(() => expect(apply).toHaveBeenCalledWith("t"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("selects the only library, previews the cleanup and separates an empty bin from a failure", async () => {
    vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [library("a")] });
    const preview = vi.spyOn(api, "filePreview")
      .mockRejectedValueOnce(new Error("Library is offline"))
      .mockResolvedValueOnce({ token: "t", libraryId: "a", kind: "recycle", items: [], entries: [] });
    render(wrap(<RecycleBinPage />));
    const button = await screen.findByRole("button", { name: "Preview" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    const failure = await screen.findByRole("alert");
    expect(within(failure).getByText("Library is offline")).toBeTruthy();
    fireEvent.click(within(failure).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("The recycle bin has no files.")).toBeTruthy();
    expect(preview).toHaveBeenLastCalledWith({ libraryId: "a", kind: "recycle" });
  });
});

const job = (jobKey: string, name: string): ScheduledJob => ({
  id: jobKey, jobKey, name, scope: "All", schedule: "every 6h", defaultSchedule: "every 6h", enabled: 1, protected: false, manualOnly: false,
  registered: true, state: "enabled", lastRunAt: null, nextRunAt: null, lockedAt: null, latestRun: null,
});

describe("Jobs", () => {
  it("asks the server to leave rename jobs out of Schedules and keeps the Recycle bin and Runs tabs", async () => {
    const jobs = vi.spyOn(api, "jobs").mockResolvedValue({ items: [job("core::library-scan", "Library scan")], total: 1 });
    render(wrap(<JobsPage />));
    await screen.findByText("Library scan");
    // The filter runs on the server before pagination, so the total and the pages stay correct.
    expect(jobs).toHaveBeenCalled();
    for (const [query] of jobs.mock.calls) expect(new URLSearchParams(query).get("excludeRename")).toBe("1");
    // Recycle-bin cleanup and run history stay here.
    expect(screen.getByRole("tab", { name: "Recycle bin" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Runs" })).toBeTruthy();
  });

  it("shows only the linked job, also a rename job, and returns to the full list", async () => {
    const jobs = vi.spyOn(api, "jobs").mockResolvedValue({ items: [job("core.library.a::auto-rename", "Automatic rename")], total: 1 });
    const close = vi.fn();
    render(wrap(<JobsPage selectedTab="schedules" onTabChange={vi.fn()} record={{ kind: "job", id: "core.library.a::auto-rename" }} onRecordClose={close} />));
    expect(await screen.findByRole("heading", { name: "Automatic rename · All" })).toBeTruthy();
    for (const [query] of jobs.mock.calls) {
      expect(new URLSearchParams(query).get("jobKey")).toBe("core.library.a::auto-rename");
      expect(new URLSearchParams(query).get("excludeRename")).toBeNull();
    }
    fireEvent.click(screen.getByRole("button", { name: "Show all jobs" }));
    expect(close).toHaveBeenCalledOnce();
  });

  it("opens the linked run and says when it is gone", async () => {
    const run = { id: "r1", jobKey: "core::backup", name: "Backup", scope: "System", state: "succeeded", trigger: "manual", startedAt: "2026-12-24T10:00:00Z", finishedAt: "2026-12-24T10:01:00Z", durationMs: 60_000, outcome: "Backup saved.", error: null, details: null, retryOf: null };
    const runs = vi.spyOn(api, "jobRuns").mockImplementation(async (query = "") => new URLSearchParams(query).get("runId") === "r1" ? { runs: [run], total: 1 } : { runs: [], total: 0 });
    vi.spyOn(api, "jobs").mockResolvedValue({ items: [], total: 0 });
    const close = vi.fn();
    const page = (id: string) => wrap(<JobsPage selectedTab="runs" onTabChange={vi.fn()} record={{ kind: "run", id }} onRecordClose={close} />);
    const view = render(page("r1"));
    const pane = await screen.findByRole("dialog", { name: "Backup" });
    expect(within(pane).getByText("Backup saved.")).toBeTruthy();
    expect(runs).toHaveBeenCalledWith("?runId=r1");
    fireEvent.click(within(pane).getByRole("button", { name: "Close" }));
    expect(close).toHaveBeenCalledOnce();
    view.unmount();
    render(page("gone"));
    expect(await screen.findByText("The linked run is no longer on record.")).toBeTruthy();
  });

  it("shows the run of the address after Back, not the run opened from the table", async () => {
    const run = (id: string, name: string) => ({ id, jobKey: `core::${id}`, name, scope: "System", state: "succeeded", trigger: "manual", startedAt: "2026-12-24T10:00:00Z", finishedAt: "2026-12-24T10:01:00Z", durationMs: 60_000, outcome: "Done.", error: null, details: null, retryOf: null });
    vi.spyOn(api, "jobRuns").mockImplementation(async (query = "") => ({ runs: [new URLSearchParams(query).get("runId") === "r1" ? run("r1", "Backup") : run("r2", "Cleanup")], total: 1 }));
    vi.spyOn(api, "jobs").mockResolvedValue({ items: [], total: 0 });
    const page = (tab: "runs" | "schedules", id?: string) => wrap(<JobsPage selectedTab={tab} onTabChange={vi.fn()} {...(id ? { record: { kind: "run" as const, id } } : {})} onRecordClose={vi.fn()} />);
    const view = render(page("runs"));
    fireEvent.click(await screen.findByRole("button", { name: "Details" }));
    expect(await screen.findByRole("dialog", { name: "Cleanup" })).toBeTruthy();
    view.rerender(page("runs", "r1"));
    expect(await screen.findByRole("dialog", { name: "Backup" })).toBeTruthy();
    view.rerender(page("runs"));
    fireEvent.click(await screen.findByRole("button", { name: "Details" }));
    view.rerender(page("schedules"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows only the linked download from the history and says when it is gone", async () => {
    const queue = vi.spyOn(api, "queue").mockResolvedValue({ jobs: [], total: 0 });
    const close = vi.fn();
    render(wrap(<QueueView adminId={null} downloadId="d1" onDownloadClose={close} />));
    expect(await screen.findByText("This download is no longer on record.")).toBeTruthy();
    expect(queue).toHaveBeenCalledWith(true, expect.anything(), "d1");
    expect(screen.queryByRole("switch", { name: "Show download history" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all downloads" }));
    expect(close).toHaveBeenCalledOnce();
  });

  it("links to quality rules only from the upgrade search", async () => {
    vi.spyOn(api, "jobs").mockResolvedValue({ items: [job("core::upgrade-search", "Quality upgrade search"), job("core::library-scan", "Library scan")], total: 2 });
    render(wrap(<JobsPage />));
    const link = await screen.findByRole("link", { name: "Quality rules for Quality upgrade search" });
    expect(link.getAttribute("href")).toBe("#/admin/acquisition/quality");
    expect(screen.getAllByRole("link", { name: /Quality rules/ })).toHaveLength(1);
  });

  it("explains fixed schedules, links to where they change and opens the recycle bin", async () => {
    const sync = { ...job("core::download-sync", "Download and import reconciliation"), schedule: "every 2s", protected: true };
    const flow = { ...job("dev.tantalar.plugin.flows::flow-1", "Flow: Nightly"), protected: true };
    vi.spyOn(api, "jobs").mockResolvedValue({ items: [sync, flow], total: 2 });
    vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [library("a"), library("b")] });
    render(wrap(<JobsPage />));

    expect(within((await screen.findByText("Download and import reconciliation")).closest("tr")!).getByText("Schedule set by Tantalar")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Change the schedule of Flow: Nightly in Flows" }).getAttribute("href")).toBe("#/admin/flows");

    fireEvent.click(screen.getByRole("tab", { name: "Recycle bin" }));
    expect(await screen.findByText("Choose a library to preview the cleanup.")).toBeTruthy();
  });
});

describe("Plugins", () => {
  it("shows compact rows and puts the full, copyable ID in the detail pane", async () => {
    const id = "dev.tantalar.plugin.metadata-tmdb-tvdb";
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [
      { manifest: { id, version: "0.1.0", provides: ["dev.tantalar.capability.metadata"] }, state: "healthy", restartCount: 2 },
      { manifest: { id: "dev.tantalar.plugin.vpn-manager", version: "0.1.0", provides: [] }, state: "failed", restartCount: 0 },
    ] });
    render(wrap(<PluginsView />));
    const row = await screen.findByTestId(`plugin-${id}`);
    expect(within(row).getByText("TMDB Metadata")).toBeTruthy();
    expect(within(row).getByText(id)).toBeTruthy();
    expect(within(row).getByText("Healthy").getAttribute("data-tone")).toBe("success");
    expect(within(screen.getByTestId("plugin-dev.tantalar.plugin.vpn-manager")).getByText("Failed").getAttribute("data-tone")).toBe("danger");
    expect(screen.getByText("2 plugins · 1 healthy")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Details for TMDB Metadata" }));
    const pane = await screen.findByTestId("plugin-details");
    expect(within(pane).getByText(id)).toBeTruthy();
    expect(within(pane).getByRole("button", { name: "Copy ID" })).toBeTruthy();
    expect(within(pane).getByText("2 since Tantalar started")).toBeTruthy();
    await waitFor(() => expect(within(pane).getByText("dev.tantalar.capability.metadata")).toBeTruthy());
  });
});
