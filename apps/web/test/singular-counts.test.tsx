import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NotificationProvider } from "../src/notifications";
import { api } from "../src/api";
import { UsersView } from "../src/admin/PeoplePage";
import { SystemHealthView } from "../src/admin/views";
import { describeAutoSearch } from "../src/shell/auto-search";
import { SystemHealthDashboard } from "../src/shell/HealthViews";
import { ModuleSetupPanel } from "../src/shell/OperationsViews";
import { ReleaseSearchPage } from "../src/shell/ReleaseSearchPage";
import { diagnosticsFixture as report } from "./diagnostics-fixture";

beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
beforeEach(() => {
  // Requests without an answer here stay open: each test reads one text.
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const mount = (node: React.ReactNode) => render(<MantineProvider env="test"><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider></NotificationProvider></MantineProvider>);

describe("counts of one", () => {
  it("says 1 account", async () => {
    vi.spyOn(api, "users").mockResolvedValue({ users: [{ id: "u1", username: "Alex", role: "admin", active: true, avatar: { preset: "smile" }, createdAt: "2026-09-07T00:00:00Z" }], total: 1 } as never);
    mount(<UsersView />);
    expect((await screen.findByText(/^1 account/)).textContent).toBe("1 account");
  });

  it("says 1 active job", async () => {
    vi.spyOn(api, "plugins").mockResolvedValue({ plugins: [{ manifest: { id: "dev.tantalar.plugin.torrent-native", version: "0.1.0", provides: [] }, state: "healthy", restartCount: 0 }] } as never);
    vi.spyOn(api, "vpnStatus").mockRejectedValue(new Error("not configured"));
    vi.spyOn(api, "torrentStatus").mockResolvedValue({ ready: true, engine: "WebTorrent", dhtEnabled: false, publicDiscoveryEnabled: false, downloadRootsConfigured: true, activeJobs: 1, limitations: [] } as never);
    mount(<ModuleSetupPanel module="torrent" setupOnly />);
    expect((await screen.findByText(/1 active job/)).textContent).toBe("WebTorrent · 1 active job");
  });

  it("says 1 indexer connection failed", async () => {
    const item = { id: "movie-1", kind: "movie", title: "Film", monitored: true, episodes: [] };
    vi.spyOn(api, "managedMediaDetail").mockResolvedValue({ item, files: [] } as never);
    vi.spyOn(api, "managedReleases").mockResolvedValue({ item: { ...item, itemKey: item.id }, releases: [], failures: [{ indexer: "One", error: "timeout" }] } as never);
    mount(<ReleaseSearchPage target={{ kind: "movie", id: "movie-1" } as never} />);
    expect((await screen.findByText(/^1 indexer connection/)).textContent).toContain("1 indexer connection failed.");
  });

  it("says 1 restart", async () => {
    vi.spyOn(api, "systemHealth").mockResolvedValue({ ...report, plugins: [{ id: "one", state: "healthy", version: "1", restarts: 1, provides: [] }], network: { vpnCapabilityMounted: true } } as never);
    mount(<SystemHealthView />);
    expect((await screen.findByText(/· 1 restart/)).textContent).toBe("healthy · 1 restart");
  });

  it("says 1 title and 1 file", async () => {
    vi.spyOn(api, "diagnostics").mockResolvedValue(report as never);
    mount(<SystemHealthDashboard onNavigate={() => {}} />);
    const row = (await screen.findByText("Catalog")).closest('[role="row"]')!.textContent;
    expect(row).toMatch(/1 title(?!s)/);
    expect(row).toMatch(/1 file(?!s)/);
  });

  it("says 1 more wanted episode remains", () => {
    const result = { attempts: [{ itemKey: "series-x:S01E01", versionId: "default", searched: true, outcome: "active" }] };
    expect(describeAutoSearch("Lost", "series", { ...result, remaining: 1 } as never).message).toContain("1 more wanted episode remains.");
    expect(describeAutoSearch("Lost", "series", { ...result, remaining: 2 } as never).message).toContain("2 more wanted episodes remain.");
  });
});
