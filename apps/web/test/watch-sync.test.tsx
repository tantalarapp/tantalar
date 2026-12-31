/**
 * Media profile watch history panel: setup guidance, device codes,
 * sync results and the CSRF header on every change. Fetch is mocked.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WatchSyncSection } from "../src/media/watch-sync/WatchSyncSection";
import type { WatchSyncProvider } from "../src/media/watch-sync/watch-sync-api";

const base = (id: "trakt" | "simkl", patch: Partial<WatchSyncProvider> = {}): WatchSyncProvider => ({
  id, name: id === "trakt" ? "Trakt" : "Simkl", configured: true, connected: false, account: null, connectedAt: null,
  needsReconnect: false, syncing: false, pairing: null, lastSync: null, ...patch,
});

let providers: WatchSyncProvider[];
const requests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
let checkState = "pending";
let simklFails = false;
let simklPrefilled = true;
const SIMKL_LINK = "https://simkl.com/pin?user_code=BDWP-HQPK";

function respond(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
  document.cookie = "tantalar_csrf=csrf-token-1";
  requests.length = 0;
  checkState = "pending";
  simklFails = false;
  simklPrefilled = true;
  vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push({ method, url, headers: (init?.headers ?? {}) as Record<string, string> });
    if (method === "POST" && url.endsWith("/trakt/pair")) {
      providers = [base("trakt", { pairing: { userCode: "AB12CD34", verificationUrl: "https://auth.trakt.tv/activate", expiresAt: "2026-12-16T18:00:00.000Z", intervalSeconds: 2 } }), providers[1]!];
    }
    if (method === "POST" && url.endsWith("/simkl/pair")) {
      if (simklFails) return respond({ error: "Simkl did not respond. Try again later." }, 502);
      providers = [providers[0]!, base("simkl", { pairing: { userCode: "BDWP-HQPK", verificationUrl: "https://simkl.com/pin", ...(simklPrefilled ? { verificationUrlComplete: SIMKL_LINK } : {}), expiresAt: "2026-12-16T18:00:00.000Z", intervalSeconds: 5 } })];
    }
    if (method === "DELETE" && url.endsWith("/simkl/pair")) providers = [providers[0]!, base("simkl")];
    if (method === "POST" && url.endsWith("/simkl/pair/check")) {
      if (checkState === "refused") {
        providers = [providers[0]!, base("simkl")];
        return respond({ error: "Simkl does not recognise this server's application ID." }, 502);
      }
      return respond({ state: "pending", providers });
    }
    if (method === "POST" && url.endsWith("/trakt/pair/check") && checkState === "connected") {
      providers = [base("trakt", { connected: true, account: "robin-test" }), providers[1]!];
      return respond({ state: "connected", providers });
    }
    if (method === "POST" && url.endsWith("/trakt/pair/check")) return respond({ state: checkState, providers });
    if (method === "POST" && url.endsWith("/trakt/sync")) providers = [{ ...providers[0]!, syncing: true }, providers[1]!];
    return respond({ providers });
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function renderPanel(isAdmin = false, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <MantineProvider>
      <QueryClientProvider client={client}><WatchSyncSection userId="viewer" isAdmin={isAdmin} /></QueryClientProvider>
    </MantineProvider>,
  );
}

describe("watch history panel", () => {
  it("tells administrators which server setting enables a provider", async () => {
    providers = [base("trakt", { configured: false }), base("simkl", { configured: false })];
    renderPanel(true);
    const trakt = await screen.findByTestId("watch-sync-trakt");
    expect(within(trakt).getByText("Not set up on this server")).toBeTruthy();
    expect(within(trakt).getByText("TANTALAR_SECRET_TRAKT_CLIENT_ID")).toBeTruthy();
    const guideLink = within(trakt).getByRole("link", { name: "watch history guide" });
    expect(guideLink.getAttribute("href")).toBe("https://docs.tantalar.app/use/watch-history/");
    expect(within(trakt).queryByRole("button")).toBeNull();
  });

  it("tells viewers a service is unavailable without setup steps, and lists what is shared", async () => {
    providers = [base("trakt", { configured: false }), base("simkl")];
    renderPanel(false);
    const trakt = await screen.findByTestId("watch-sync-trakt");
    expect(within(trakt).getByText("Not available on this server")).toBeTruthy();
    expect(within(trakt).queryByRole("button")).toBeNull();
    expect(screen.queryByText("TANTALAR_SECRET_TRAKT_CLIENT_ID")).toBeNull();
    expect(screen.getByText("What Tantalar shares")).toBeTruthy();
    expect(screen.getByText(/Never sent: files, playback progress/)).toBeTruthy();
    expect(within(screen.getByTestId("watch-sync-simkl")).getByRole("button", { name: "Link account: Simkl" })).toBeTruthy();
  });

  it("shows the device code as keys and finishes when the server reports approval", async () => {
    providers = [base("trakt"), base("simkl")];
    renderPanel();
    const user = userEvent.setup();
    const { tab } = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    await user.click(await within(await screen.findByTestId("watch-sync-trakt")).findByRole("button", { name: "Link account: Trakt" }));
    const code = await screen.findByLabelText("Code A B 1 2 C D 3 4");
    expect(code.querySelectorAll("kbd")).toHaveLength(8);
    expect(screen.getByText("Enter this code at auth.trakt.tv/activate and approve Tantalar")).toBeTruthy();
    // This reply has no prefilled link, so the code stays in view until the viewer opens Trakt.
    expect(tab.close).toHaveBeenCalledTimes(1);
    const approve = screen.getByRole("link", { name: "Copy code and open Trakt" });
    expect(approve.getAttribute("rel")).toBe("noopener noreferrer");
    expect(approve.getAttribute("href")).toBe("https://auth.trakt.tv/activate");
    expect(document.activeElement).toBe(approve);
    approve.addEventListener("click", (event) => event.preventDefault());
    await user.click(approve);
    expect(await navigator.clipboard.readText()).toBe("AB12CD34");
    expect(await screen.findByText(/Code copied/)).toBeTruthy();
    expect(requests.find((request) => request.method === "POST")!.headers["x-csrf-token"]).toBe("csrf-token-1");

    checkState = "connected";
    await waitFor(() => expect(screen.getByText("Linked as robin-test")).toBeTruthy(), { timeout: 4_000 });
    expect(requests.some((request) => request.url.endsWith("/trakt/pair/check"))).toBe(true);
    expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();
  });

  function fakeTab() {
    const doc = document.implementation.createHTMLDocument();
    const visited: string[] = [];
    doc.addEventListener("click", (event) => {
      event.preventDefault();
      const link = event.target as HTMLAnchorElement;
      visited.push(link.href);
      expect(link.rel).toBe("noreferrer");
    });
    return { tab: { opener: window as unknown, closed: false, document: doc, close: vi.fn() }, visited };
  }

  it("opens the Simkl approval page from one click", async () => {
    const { tab, visited } = fakeTab();
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    providers = [base("trakt"), base("simkl")];
    renderPanel();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Link account: Simkl" }));
    expect(open).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(visited).toEqual([SIMKL_LINK]));
    expect(tab.opener).toBeNull();
    expect(tab.close).not.toHaveBeenCalled();
    // The panel repeats the code and keeps a link for a blocked or closed tab.
    expect(screen.getByText("Approve Tantalar on Simkl. The page must show this code")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Simkl" }).getAttribute("href")).toBe(SIMKL_LINK);
  });

  it("cancels the request and returns focus to Link account", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    providers = [base("trakt"), base("simkl")];
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Link account: Simkl" }));
    await user.click(await screen.findByRole("button", { name: "Cancel linking Simkl" }));
    const link = await screen.findByRole("button", { name: "Link account: Simkl" });
    await waitFor(() => expect(document.activeElement).toBe(link));
    expect(requests.some((request) => request.method === "DELETE" && request.url === "/api/v1/watch-sync/simkl/pair")).toBe(true);
  });

  it("keeps a working link when the browser blocks the new tab", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    providers = [base("trakt"), base("simkl")];
    renderPanel();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Link account: Simkl" }));
    expect((await screen.findByRole("link", { name: "Open Simkl" })).getAttribute("href")).toBe(SIMKL_LINK);
  });

  it.each([["the request fails", true], ["the reply has no prefilled link", false]])("closes the new tab when %s", async (_case, fails) => {
    const { tab, visited } = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    simklFails = fails;
    simklPrefilled = false;
    providers = [base("trakt"), base("simkl")];
    renderPanel();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Link account: Simkl" }));
    await waitFor(() => expect(tab.close).toHaveBeenCalledTimes(1));
    expect(visited).toEqual([]);
    if (fails) expect(screen.getByRole("alert").textContent).toBe("Simkl did not respond. Try again later.");
    else expect(screen.getByText("Enter this code at simkl.com/pin and approve Tantalar")).toBeTruthy();
  });

  it("checks at once when the viewer returns, and ends a request the service refuses", async () => {
    checkState = "refused";
    providers = [base("trakt"), base("simkl", { pairing: { userCode: "BDWP-HQPK", verificationUrl: "https://simkl.com/pin", expiresAt: "2026-12-16T18:00:00.000Z", intervalSeconds: 600 } })];
    renderPanel();
    await screen.findByRole("link", { name: /Simkl/ });
    document.dispatchEvent(new Event("visibilitychange"));
    expect((await screen.findByRole("alert")).textContent).toBe("Simkl does not recognise this server's application ID.");
    expect(await screen.findByRole("button", { name: "Link account: Simkl" })).toBeTruthy();
  });

  it("lets a viewer unlink when the server no longer offers the service", async () => {
    providers = [base("trakt", { configured: false, connected: true, account: "robin-test" }), base("simkl")];
    renderPanel();
    const trakt = await screen.findByTestId("watch-sync-trakt");
    expect(within(trakt).getByText("Linked as robin-test. Syncing is not available on this server")).toBeTruthy();
    expect(within(trakt).getAllByRole("button").map((button) => button.textContent)).toEqual(["Unlink"]);
    await userEvent.setup().click(within(trakt).getByRole("button", { name: "Unlink Trakt" }));
    await waitFor(() => expect(requests.some((request) => request.method === "DELETE" && request.url === "/api/v1/watch-sync/trakt")).toBe(true));
  });

  it("summarises the last sync and reports partial failures", async () => {
    providers = [base("trakt", {
      connected: true, account: "robin-test",
      lastSync: { finishedAt: "2026-12-16T17:00:00.000Z", outcome: "partial", imported: 2, exported: 1, inSync: 4, keptUnwatched: 1, skipped: 3, notFound: 0, notInLibrary: 5, failed: 1, message: "Trakt could not add to your history (HTTP 500)." },
    }), base("simkl")];
    renderPanel();
    const trakt = await screen.findByTestId("watch-sync-trakt");
    expect(within(trakt).getByText(/2 titles marked watched here · 1 title added to Trakt · 4 already matched/)).toBeTruthy();
    expect(within(trakt).getByText("1 kept unwatched · 3 titles without metadata IDs skipped · 5 not in your libraries · 1 failed")).toBeTruthy();
    expect(within(trakt).getByText("Trakt could not add to your history (HTTP 500).")).toBeTruthy();
    await userEvent.setup().click(within(trakt).getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(within(trakt).getByText("Syncing")).toBeTruthy());
    expect(requests.at(-1)).toMatchObject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync" });
  });

  it("isolates accounts and refreshes the library, resume and activity queries after an import", async () => {
    const client = new QueryClient();
    const keys = [["library", "home", "discovery"], ["resume", "movie"], ["watch-history"]];
    for (const key of keys) client.setQueryData(key, {});
    providers = [base("trakt", { connected: true }), base("simkl")];
    renderPanel(false, client);
    await screen.findByTestId("watch-sync-trakt");
    expect(client.getQueryData(["watch-sync", "viewer"])).toEqual({ providers });
    providers = [base("trakt", { connected: true, lastSync: {
      finishedAt: "2026-12-16T17:00:00.000Z", outcome: "complete", imported: 1, exported: 0,
      inSync: 0, keptUnwatched: 0, skipped: 0, notFound: 0, notInLibrary: 0, failed: 0,
    } }), base("simkl")];
    await client.invalidateQueries({ queryKey: ["watch-sync"] });
    await waitFor(() => expect(keys.every(key => client.getQueryState(key)?.isInvalidated)).toBe(true));
  });

  it("offers a reconnect when the provider rejected the connection", async () => {
    providers = [base("trakt", { connected: true, needsReconnect: true }), base("simkl")];
    renderPanel();
    const trakt = await screen.findByTestId("watch-sync-trakt");
    expect(within(trakt).getByText("Link again to keep syncing")).toBeTruthy();
    expect(within(trakt).getByRole("button", { name: "Link again: Trakt" })).toBeTruthy();
    expect(within(trakt).queryByRole("button", { name: "Sync now" })).toBeNull();
  });
});
