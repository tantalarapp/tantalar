import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type DownloadApp } from "../src/api";
import { DownloadAppPanel } from "../src/shell/DownloadAppPanel";

const base: DownloadApp = { app: "sabnzbd", name: "SABnzbd", kind: "usenet", signIn: "key", connected: false, source: null, baseUrl: "", username: "", hasSecret: false, folder: "", running: false, builtInRunning: true, inUse: false, downloads: 0 };
const connected: DownloadApp = { ...base, connected: true, source: "control", baseUrl: "http://nas.example:8080", hasSecret: true, folder: "/downloads/complete", running: true, inUse: true };
const qbit: DownloadApp = { ...base, app: "qbittorrent", name: "qBittorrent", kind: "torrent", signIn: "user" };
const deluge: DownloadApp = { ...qbit, app: "deluge", name: "Deluge", signIn: "password" };

function show(app: DownloadApp, ...more: DownloadApp[]) {
  vi.spyOn(api, "downloadApps").mockResolvedValue({ apps: [app, ...more] });
  render(<MantineProvider><QueryClientProvider client={new QueryClient()}>
    <DownloadAppPanel module={app.kind} addForm={<p>Add form</p>}><p>Built-in settings</p></DownloadAppPanel>
  </QueryClientProvider></MantineProvider>);
}

/** The button names the current choice, and opens the menu with all of them. */
async function pick(user: ReturnType<typeof userEvent.setup>, from: string, to: RegExp) {
  await user.click(await screen.findByRole("button", { name: new RegExp(`^Download .* with: ${from}$`) }));
  const menu = await screen.findByRole("menu", { hidden: true });
  expect((await within(menu).findAllByRole("menuitem", { hidden: true })).filter((item) => item.getAttribute("aria-current")).map((item) => item.textContent)).toEqual([expect.stringContaining(from)]);
  await user.click(within(menu).getByRole("menuitem", { name: to, hidden: true }));
}

describe("download app settings", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(api, "downloadAppStatus").mockResolvedValue({ ok: true, version: "5.2.1" });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("tests a draft, and then connects the app and sends new downloads to it", async () => {
    const user = userEvent.setup();
    const test = vi.spyOn(api, "testDownloadApp").mockResolvedValue({ ok: true, version: "5.2.1", folder: "/downloads/complete" });
    const save = vi.spyOn(api, "saveDownloadApp").mockResolvedValue({ apps: [connected], version: "5.2.1", folder: "/downloads/complete" });
    show(base);
    expect(await screen.findByText("Built-in settings")).toBeTruthy();
    await pick(user, "Tantalar", /^SABnzbd/);
    const pane = await screen.findByRole("dialog", { name: "Connect SABnzbd" });
    await user.type(within(pane).getByLabelText(/^Address/), "http://nas.example:8080");
    await user.type(within(pane).getByLabelText(/^API key/), "example-key");
    await user.click(within(pane).getByRole("button", { name: "Test connection" }));
    expect(await within(pane).findByText("Connected to SABnzbd 5.2.1. Tantalar can read /downloads/complete.")).toBeTruthy();
    expect(test).toHaveBeenCalledWith("sabnzbd", { baseUrl: "http://nas.example:8080", secret: "example-key" });
    expect(save).not.toHaveBeenCalled();
    // A change makes the result old.
    await user.type(within(pane).getByLabelText(/^Address/), "1");
    expect(within(pane).queryByText(/Connected to/)).toBeNull();
    await user.click(within(pane).getByRole("button", { name: "Connect" }));
    expect(save).toHaveBeenCalledWith("sabnzbd", { baseUrl: "http://nas.example:80801", secret: "example-key" }, true);
    expect(await screen.findByText("Add form")).toBeTruthy();
    expect(screen.queryByText("Built-in settings")).toBeNull();
    expect(screen.getByText(/The VPN in Tantalar does not protect it/)).toBeTruthy();
  });

  it("keeps the draft and shows the reason when the connection is refused", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "saveDownloadApp").mockRejectedValue(new Error("qBittorrent refused the sign-in. Check the address, user name and password, then save the settings again."));
    show(qbit);
    await pick(user, "Tantalar", /^qBittorrent/);
    const pane = await screen.findByRole("dialog", { name: "Connect qBittorrent" });
    await user.type(within(pane).getByLabelText(/^Address/), "http://nas.example:8080");
    await user.type(within(pane).getByLabelText(/^Username/), "admin");
    await user.type(within(pane).getByLabelText(/^Password/), "wrong");
    await user.click(within(pane).getByRole("button", { name: "Connect" }));
    expect((await within(pane).findByRole("alert")).textContent).toContain("Not saved. qBittorrent refused the sign-in.");
    expect((within(pane).getByLabelText(/^Username/) as HTMLInputElement).value).toBe("admin");
  });

  it("goes back to the built-in downloader, and shows that started downloads stay in the app", async () => {
    const user = userEvent.setup();
    const choose = vi.spyOn(api, "chooseDownloadClient").mockResolvedValue({ apps: [{ ...connected, inUse: false, downloads: 2 }] });
    show(connected);
    expect(await screen.findByText("Connected to SABnzbd 5.2.1")).toBeTruthy();
    await pick(user, "SABnzbd", /^Tantalar/);
    expect(choose).toHaveBeenCalledWith("sabnzbd", "built-in");
    expect(await screen.findByText("Built-in settings")).toBeTruthy();
    expect(screen.getByText("SABnzbd gets none now. Choose it above to send them there. 2 downloads in the queue continue in SABnzbd.")).toBeTruthy();
  });

  it("warns before an address change loses downloads, and does not ask for the saved key", async () => {
    const user = userEvent.setup();
    show({ ...connected, downloads: 1 });
    await user.click(await screen.findByRole("button", { name: "Edit SABnzbd connection" }));
    const pane = await screen.findByRole("dialog", { name: "Edit SABnzbd" });
    expect((within(pane).getByLabelText(/^API key/) as HTMLInputElement).required).toBe(false);
    expect(within(pane).queryByText(/Tantalar loses it/)).toBeNull();
    await user.type(within(pane).getByLabelText(/^Address/), "9");
    expect(within(pane).getByText(/Tantalar loses it/)).toBeTruthy();
  });

  it("shows why a connection fails, and why a disconnect is refused", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "downloadAppStatus").mockResolvedValue({ ok: false, error: "SABnzbd did not answer. Check its address." });
    vi.spyOn(api, "disconnectDownloadApp").mockRejectedValue(new Error("SABnzbd still has 1 download in the queue."));
    show(connected);
    expect(await screen.findByText("SABnzbd did not answer. Check its address.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Disconnect SABnzbd" }));
    const dialog = await screen.findByRole("dialog", { name: "Disconnect SABnzbd?" });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(within(dialog).getByText(/still has 1 download/)).toBeTruthy());
  });

  it("asks Deluge for a password only, and switches between two connected apps", async () => {
    const user = userEvent.setup();
    const ready: DownloadApp = { ...deluge, connected: true, source: "control", baseUrl: "http://nas.example:8112", hasSecret: true, running: true };
    const other: DownloadApp = { ...qbit, connected: true, source: "control", baseUrl: "http://nas.example:8080", running: true, inUse: true };
    vi.spyOn(api, "saveDownloadApp").mockResolvedValue({ apps: [other, ready], version: "2.2.0", folder: "/downloads" });
    const choose = vi.spyOn(api, "chooseDownloadClient").mockResolvedValue({ apps: [{ ...other, inUse: false }, { ...ready, inUse: true }] });
    show(other, deluge);
    await pick(user, "qBittorrent", /^Deluge.*Not set up/);
    const pane = await screen.findByRole("dialog", { name: "Connect Deluge" });
    expect(within(pane).queryByLabelText(/^Username/)).toBeNull();
    await user.type(within(pane).getByLabelText(/^Address/), "http://nas.example:8112");
    await user.type(within(pane).getByLabelText(/^Password/), "example");
    await user.click(within(pane).getByRole("button", { name: "Connect" }));
    expect(api.saveDownloadApp).toHaveBeenCalledWith("deluge", { baseUrl: "http://nas.example:8112", secret: "example" }, true);
    await screen.findByRole("button", { name: "Edit Deluge connection" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await pick(user, "qBittorrent", /^Deluge/);
    expect(choose).toHaveBeenCalledWith("deluge", "app");
    await screen.findByRole("button", { name: "Download torrents with: Deluge" });
    expect(screen.getByText("qBittorrent gets none now. Choose it above to send them there.")).toBeTruthy();
  });

  it("shows the built-in settings when the server has no app settings", async () => {
    vi.spyOn(api, "downloadApps").mockRejectedValue(new Error("not found"));
    render(<MantineProvider><QueryClientProvider client={new QueryClient()}>
      <DownloadAppPanel module="usenet" addForm={null}><p>Built-in settings</p></DownloadAppPanel>
    </QueryClientProvider></MantineProvider>);
    expect(await screen.findByText("Built-in settings")).toBeTruthy();
    expect(screen.queryByText("Download with")).toBeNull();
  });
});
