import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiMock = vi.hoisted(() => ({ uiPreferences: vi.fn(), saveUiPreferences: vi.fn(), saveNotification: vi.fn(), notificationHistory: vi.fn() }));
const feedState = vi.hoisted(() => ({ events: [] as Array<Record<string, unknown>> }));
const feedMock = vi.hoisted(() => vi.fn((
  _filters: Record<string, unknown> = {},
  _options: { enabled?: boolean; limit?: number } = {},
) => ({ events: feedState.events, status: "live" })));
vi.mock("../src/api", () => ({ api: apiMock }));
vi.mock("../src/live-event-feed", () => ({ useLiveEventFeed: feedMock }));

import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NotificationPreferencesPage,
  NotificationsPage,
  NotificationProvider,
  normalizeNotificationPreferences,
  noticeForLiveEvent,
  useNoticeFeed,
  useNotifications,
} from "../src/notifications";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

beforeEach(() => {
  window.localStorage.clear();
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  feedState.events = [];
  feedMock.mockClear();
  apiMock.uiPreferences.mockReset().mockResolvedValue({ preferences: {} });
  apiMock.saveUiPreferences.mockReset().mockResolvedValue({ saved: true });
  apiMock.saveNotification.mockReset().mockResolvedValue({ saved: true });
  apiMock.notificationHistory.mockReset().mockResolvedValue({ items: [], total: 0 });
});

afterEach(() => cleanup());

function Harness() {
  const notices = useNotifications();
  return (
    <>
      <button onClick={() => notices.show({ key: "same", severity: "success", title: "Saved" })}>Show saved</button>
      <button onClick={() => notices.show({ key: "warning", severity: "warning", title: "Needs attention", durationMs: 1_000 })}>Show warning</button>
      <button onClick={() => notices.show({ key: "persistent", severity: "warning", title: "Persistent warning", durationMs: null })}>Show persistent</button>
      <button onClick={() => notices.show({ key: "local-result", severity: "success", title: "Local result", correlationId: "corr-shared" })}>Show correlated</button>
      <button onClick={() => notices.show({
        key: "route",
        severity: "error",
        title: "Download failed",
        route: { name: "admin", area: "acquisition", child: "downloads" },
        actionLabel: "Open Downloads",
      })}>Show route</button>
    </>
  );
}

function renderProvider(children: React.ReactNode, navigate = vi.fn(), isAdmin = true) {
  return {
    navigate,
    ...render(
      <MantineProvider>
        <NotificationProvider userId="user-1" isAdmin={isAdmin} navigate={navigate}>
          {children}
        </NotificationProvider>
      </MantineProvider>,
    ),
  };
}

describe("notification system", () => {
  it("gives changed action feedback its full display duration", async () => {
    vi.useFakeTimers();
    function AppearanceFeedback() {
      const notices = useNotifications();
      return <>
        <button onClick={() => notices.show({ key: "appearance", severity: "success", title: "Appearance", message: "Sage light applied." })}>Apply Sage</button>
        <button onClick={() => notices.show({ key: "appearance", severity: "success", title: "Appearance", message: "Graphite applied." })}>Apply Graphite</button>
      </>;
    }
    renderProvider(<AppearanceFeedback />);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Apply Sage" }));
    act(() => vi.advanceTimersByTime(4_800));
    fireEvent.click(screen.getByRole("button", { name: "Apply Graphite" }));
    expect(screen.getByText("Graphite applied.")).toBeTruthy();
    act(() => vi.advanceTimersByTime(381));
    expect(screen.getByText("Graphite applied.")).toBeTruthy();
    act(() => vi.advanceTimersByTime(4_618));
    expect(screen.getByText("Graphite applied.")).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    act(() => vi.advanceTimersByTime(181));
    expect(screen.queryByText("Graphite applied.")).toBeNull();
  });

  it("honors the saved timeout despite repeats", async () => {
    vi.useFakeTimers();
    apiMock.uiPreferences.mockResolvedValue({ preferences: { notifications: { durations: { success: 1_000 } } } });
    renderProvider(<Harness />);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    act(() => vi.advanceTimersByTime(700));
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    act(() => vi.advanceTimersByTime(301));
    act(() => vi.advanceTimersByTime(181));
    expect(screen.queryByText("Saved (2)")).toBeNull();
  });
  it("normalizes preferences and maps only reviewed safe event copy", () => {
    expect(normalizeNotificationPreferences({ corner: "elsewhere", maxVisible: 99 })).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    const notice = noticeForLiveEvent({
      eventId: "event-1",
      correlationId: "corr-1",
      type: "dev.tantalar.event.download.failed",
      occurredAt: "2026-01-01T00:00:00.000Z",
      producer: "test",
      payload: { path: "/private/media/title.mkv", error: "secret provider detail" },
    }, DEFAULT_NOTIFICATION_PREFERENCES);
    expect(notice).toMatchObject({
      key: "event:event-1",
      severity: "error",
      title: "Download failed",
      route: { name: "admin", area: "acquisition", child: "downloads" },
    });
    expect(JSON.stringify(notice)).not.toContain("/private/media");
    expect(JSON.stringify(notice)).not.toContain("secret provider detail");
    expect(noticeForLiveEvent({
      eventId: "event-vpn",
      type: "dev.tantalar.event.tunnel.health.changed",
      occurredAt: "2026-01-01T00:00:00.000Z",
      producer: "test",
      payload: { health: "down", providerError: "secret provider detail" },
    }, DEFAULT_NOTIFICATION_PREFERENCES)).toMatchObject({
      severity: "error",
      title: "VPN tunnel unavailable",
      route: { name: "admin", area: "acquisition", child: "vpn" },
    });
    expect(noticeForLiveEvent({
      eventId: "event-2",
      type: "dev.tantalar.event.download.progress",
      occurredAt: "2026-01-01T00:00:00.000Z",
      producer: "test",
      payload: {},
    }, DEFAULT_NOTIFICATION_PREFERENCES)).toBeNull();
  });

  it("coalesces repeated keys and keeps activation separate from dismissal", async () => {
    const { navigate } = renderProvider(<Harness />);
    await waitFor(() => expect(apiMock.uiPreferences).toHaveBeenCalled());
    await act(async () => { await apiMock.uiPreferences.mock.results[0]!.value; });
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    expect(screen.getByRole("region", { name: "Notifications" })).toBeTruthy();
    expect(screen.getByText("Saved (2)")).toBeTruthy();
    expect(screen.getByText("Success")).toBeTruthy();
    expect(screen.getByRole("status").getAttribute("aria-live")).toBe("polite");

    fireEvent.click(screen.getByRole("button", { name: "Show route" }));
    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("aria-live")).toBe("assertive");
    fireEvent.click(screen.getByRole("button", { name: "Open Downloads" }));
    expect(navigate).toHaveBeenCalledWith({ name: "admin", area: "acquisition", child: "downloads" });
    expect(screen.getByRole("button", { name: "Dismiss Saved" })).toBeTruthy();
  });

  it("pauses expiry while hovered", async () => {
    vi.useFakeTimers();
    renderProvider(<Harness />);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show warning" }));
    const notice = screen.getByRole("status");
    fireEvent.pointerMove(notice);
    act(() => vi.advanceTimersByTime(2_000));
    expect(screen.getByText("Needs attention")).toBeTruthy();
    fireEvent.pointerLeave(notice);
    act(() => vi.advanceTimersByTime(1_181));
    expect(screen.queryByText("Needs attention")).toBeNull();
  });

  it("pauses expiry while focused and continues in hidden tabs", async () => {
    vi.useFakeTimers();
    renderProvider(<Harness />);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show warning" }));
    const dismiss = screen.getByRole("button", { name: "Dismiss Needs attention" });

    fireEvent.focus(dismiss);
    act(() => vi.advanceTimersByTime(2_000));
    expect(screen.getByText("Needs attention")).toBeTruthy();
    fireEvent.blur(dismiss);
    act(() => vi.advanceTimersByTime(400));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    act(() => vi.advanceTimersByTime(2_000));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    act(() => vi.advanceTimersByTime(781));
    expect(screen.queryByText("Needs attention")).toBeNull();
  });

  it("keeps a stable bounded viewport and supports persistent notices", async () => {
    vi.useFakeTimers();
    apiMock.uiPreferences.mockResolvedValue({ preferences: { notifications: { maxVisible: 2 } } });
    renderProvider(<Harness />);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    fireEvent.click(screen.getByRole("button", { name: "Show warning" }));
    fireEvent.click(screen.getByRole("button", { name: "Show route" }));
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(screen.getByText("Needs attention")).toBeTruthy();
    expect(screen.queryByText("Download failed")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss Saved" }));
    act(() => vi.advanceTimersByTime(181));
    expect(screen.getByText("Download failed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss Needs attention" }));
    act(() => vi.advanceTimersByTime(181));
    fireEvent.click(screen.getByRole("button", { name: "Show persistent" }));
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("Persistent warning")).toBeTruthy();
  });

  it("suppresses direct and event double-delivery by correlation ID", async () => {
    const rendered = renderProvider(<Harness />);
    await waitFor(() => expect(apiMock.uiPreferences).toHaveBeenCalled());
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show correlated" }));
    feedState.events = [{
      eventId: "event-correlated",
      correlationId: "corr-shared",
      type: "dev.tantalar.event.download.failed",
      occurredAt: "2026-01-01T00:00:00.000Z",
      producer: "test",
      payload: {},
    }];
    rendered.rerender(
      <MantineProvider>
        <NotificationProvider userId="user-1" isAdmin navigate={rendered.navigate}>
          <Harness />
        </NotificationProvider>
      </MantineProvider>,
    );
    await act(async () => Promise.resolve());
    expect(screen.getByText("Local result")).toBeTruthy();
    expect(screen.queryByText("Download failed")).toBeNull();
  });

  it("persists the notification namespace and keeps event controls administrator-only", async () => {
    const { rerender } = renderProvider(<NotificationPreferencesPage isAdmin={false} />, vi.fn(), false);
    expect(await screen.findByText("Operational event notices require an administrator account.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(apiMock.saveUiPreferences).toHaveBeenCalledWith(
      "user-1",
      { notifications: DEFAULT_NOTIFICATION_PREFERENCES },
    ));

    rerender(
      <MantineProvider>
        <NotificationProvider userId="user-1" isAdmin navigate={vi.fn()}>
          <NotificationPreferencesPage isAdmin />
        </NotificationProvider>
      </MantineProvider>,
    );
    expect(await screen.findByLabelText("Downloads")).toBeTruthy();
  });

  it("loads saved preferences before subscribing to operational events", async () => {
    let resolvePreferences!: (value: { preferences: Record<string, unknown> }) => void;
    apiMock.uiPreferences.mockReturnValue(new Promise((resolve) => {
      resolvePreferences = resolve;
    }));
    renderProvider(<NotificationPreferencesPage isAdmin />);

    expect(screen.getByRole("status").textContent).toBe("Loading notification preferences…");
    expect(screen.queryByRole("button", { name: "Save preferences" })).toBeNull();
    expect(feedMock.mock.calls.every((call) => call[1]?.enabled === false)).toBe(true);

    await act(async () => resolvePreferences({
      preferences: { notifications: { enabled: false } },
    }));
    expect(await screen.findByRole("button", { name: "Save preferences" })).toBeTruthy();
    expect(feedMock.mock.calls.at(-1)?.[1]?.enabled).toBe(true);
  });

  it("keeps history when popups are disabled and opens history before settings", async () => {
    apiMock.uiPreferences.mockResolvedValue({ preferences: { notifications: { enabled: false } } });
    apiMock.notificationHistory.mockResolvedValue({ items: [{ id: "earlier", title: "Earlier download", severity: "success", createdAt: "2026-09-06T12:00:00Z", count: 1 }], total: 1 });
    renderProvider(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Harness /><NotificationsPage isAdmin /></QueryClientProvider>);
    expect(await screen.findByText("Earlier download")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "History" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    await waitFor(() => expect(apiMock.saveNotification).toHaveBeenCalledWith(expect.objectContaining({ title: "Saved", count: 1 })));
    expect(screen.queryByRole("button", { name: "Dismiss Saved" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    fireEvent.change(screen.getByLabelText("Position"), { target: { value: "top-left" } });
    fireEvent.click(screen.getByLabelText("Show in-app notifications"));
    fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(apiMock.saveUiPreferences).toHaveBeenCalledWith("user-1", expect.objectContaining({ notifications: expect.objectContaining({ enabled: true, corner: "top-left" }) })));
  });

  it("sends notices to the activity feed instead of pop-ups while an inbox is mounted", async () => {
    function Inbox() {
      const feed = useNoticeFeed()!;
      const register = feed.registerInbox;
      React.useEffect(() => register(), [register]);
      return <output data-testid="feed">{`${feed.unread.count}:${feed.unread.severity}:${feed.entries.map(entry => `${entry.notice.title}${entry.read ? "" : "*"}${entry.count > 1 ? `x${entry.count}` : ""}`).join(",")}`}
        <button onClick={feed.markRead}>Mark read</button></output>;
    }
    function Inline() {
      const notices = useNotifications();
      return <button onClick={() => notices.show({ key: "inline", severity: "error", title: "Shown in place", inline: true })}>Show inline</button>;
    }
    renderProvider(<><Harness /><Inline /><Inbox /></>);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    fireEvent.click(screen.getByRole("button", { name: "Show route" }));
    fireEvent.click(screen.getByRole("button", { name: "Show inline" }));
    expect(screen.queryByRole("button", { name: "Dismiss Saved" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("feed").textContent).toContain("2:error:Shown in place,Download failed*,Saved*x2");
    fireEvent.click(screen.getByRole("button", { name: "Mark read" }));
    expect(screen.getByTestId("feed").textContent).toContain("0:null:Shown in place,Download failed,Saved");
    await waitFor(() => expect(apiMock.saveNotification).toHaveBeenCalledWith(expect.objectContaining({ title: "Shown in place" })));
  });

  it("records Media messages without pop-ups when the player hides the activity panel", async () => {
    render(<MantineProvider>
      <NotificationProvider userId="user-1" isAdmin navigate={vi.fn()} surface="media">
        <Harness />
      </NotificationProvider>
    </MantineProvider>);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    await waitFor(() => expect(apiMock.saveNotification).toHaveBeenCalledWith(expect.objectContaining({ title: "Saved", surface: "media" })));
    expect(screen.queryByRole("button", { name: "Dismiss Saved" })).toBeNull();
  });

  it("keeps Media and Control feeds and histories apart, and keeps operational events out of Media", async () => {
    function Feed() {
      const feed = useNoticeFeed()!;
      const register = feed.registerInbox;
      React.useEffect(() => register(), [register]);
      return <output data-testid="feed">{feed.entries.map(entry => entry.notice.title).join(",")}</output>;
    }
    const tree = (surface: "media" | "control") => (
      <MantineProvider>
        <NotificationProvider userId="user-1" isAdmin navigate={vi.fn()} surface={surface}>
          <Harness /><Feed />
        </NotificationProvider>
      </MantineProvider>
    );
    const view = render(tree("media"));
    await waitFor(() => expect(apiMock.uiPreferences).toHaveBeenCalled());
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    feedState.events = [{
      eventId: "event-download", type: "dev.tantalar.event.download.failed",
      occurredAt: new Date().toISOString(), producer: "test", payload: {},
    }];
    view.rerender(tree("media"));
    await act(async () => Promise.resolve());
    // Media shows only its own message, and no pop-up appears.
    expect(screen.getByTestId("feed").textContent).toBe("Saved");
    expect(screen.queryByRole("button", { name: "Dismiss Download failed" })).toBeNull();

    view.rerender(tree("control"));
    expect(screen.getByTestId("feed").textContent).toBe("Download failed");
    fireEvent.click(screen.getByRole("button", { name: "Show warning" }));
    expect(screen.getByTestId("feed").textContent).toBe("Needs attention,Download failed");
    view.rerender(tree("media"));
    expect(screen.getByTestId("feed").textContent).toBe("Saved");

    await waitFor(() => expect(apiMock.saveNotification).toHaveBeenCalledTimes(3));
    const saved = apiMock.saveNotification.mock.calls.map(([entry]) => [entry.title, entry.surface]);
    expect(saved).toEqual(expect.arrayContaining([["Saved", "media"], ["Download failed", "control"], ["Needs attention", "control"]]));
  });

  it("dismisses panel messages for one surface only and keeps saved history and seen events", async () => {
    function Feed() {
      const feed = useNoticeFeed()!;
      const register = feed.registerInbox;
      React.useEffect(() => register(), [register]);
      return <>
        <output data-testid="feed">{feed.entries.map(entry => entry.notice.title).join(",")}</output>
        {feed.entries.map(entry => <button key={entry.id} onClick={() => feed.dismiss(entry.id)}>{`Remove ${entry.notice.title}`}</button>)}
        <button onClick={feed.dismissAll}>Remove all</button>
      </>;
    }
    const tree = (surface: "media" | "control", userId = "user-1") => (
      <MantineProvider>
        <NotificationProvider userId={userId} isAdmin navigate={vi.fn()} surface={surface}>
          <Harness /><Feed />
        </NotificationProvider>
      </MantineProvider>
    );
    const view = render(tree("media"));
    await waitFor(() => expect(apiMock.uiPreferences).toHaveBeenCalled());
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    view.rerender(tree("control"));
    feedState.events = [{
      eventId: "event-download", type: "dev.tantalar.event.download.failed",
      occurredAt: new Date().toISOString(), producer: "test", payload: {},
    }];
    view.rerender(tree("control"));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show warning" }));
    fireEvent.click(screen.getByRole("button", { name: "Show persistent" }));
    expect(screen.getByTestId("feed").textContent).toBe("Persistent warning,Needs attention,Download failed");

    fireEvent.click(screen.getByRole("button", { name: "Remove Needs attention" }));
    expect(screen.getByTestId("feed").textContent).toBe("Persistent warning,Download failed");
    fireEvent.click(screen.getByRole("button", { name: "Remove all" }));
    expect(screen.getByTestId("feed").textContent).toBe("");
    // The same live event is not added again after it was dismissed.
    view.rerender(tree("control"));
    await act(async () => Promise.resolve());
    expect(screen.getByTestId("feed").textContent).toBe("");
    // Media keeps its own message.
    view.rerender(tree("media"));
    expect(screen.getByTestId("feed").textContent).toBe("Saved");

    // Saved history keeps every message: dismissal writes nothing and deletes nothing.
    await waitFor(() => expect(apiMock.saveNotification).toHaveBeenCalledTimes(4));
    const saved = apiMock.saveNotification.mock.calls.map(([entry]) => [entry.title, entry.surface]);
    expect(saved).toEqual(expect.arrayContaining([["Saved", "media"], ["Download failed", "control"], ["Needs attention", "control"], ["Persistent warning", "control"]]));

    // Another account starts with an empty panel.
    view.rerender(tree("media", "user-2"));
    expect(screen.getByTestId("feed").textContent).toBe("");
  });

  it("reads the history of the surface it belongs to", async () => {
    renderProvider(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><NotificationsPage isAdmin={false} surface="media" /></QueryClientProvider>, vi.fn(), false);
    await waitFor(() => expect(apiMock.notificationHistory).toHaveBeenCalledWith(expect.objectContaining({ page: 1 }), "media"));
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    // Viewers never see pop-ups, so the pop-up settings stay with administrators.
    expect(await screen.findByLabelText("Minimum severity")).toBeTruthy();
    expect(screen.queryByLabelText("Position")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Display duration" })).toBeNull();
  });

  it("does not pop up a notice that its action already shows in place", async () => {
    function Inline() {
      const notices = useNotifications();
      return <button onClick={() => notices.show({ key: "inline", severity: "error", title: "Shown in place", inline: true })}>Show inline</button>;
    }
    renderProvider(<Inline />);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show inline" }));
    expect(screen.queryByText("Shown in place")).toBeNull();
  });

  it("drops pending history writes when the account provider unmounts", async () => {
    let finish!: (value: { saved: boolean }) => void;
    apiMock.saveNotification.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderProvider(<Harness />);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Show saved" }));
    fireEvent.click(screen.getByRole("button", { name: "Show warning" }));
    await waitFor(() => expect(apiMock.saveNotification).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => finish({ saved: true }));
    expect(apiMock.saveNotification).toHaveBeenCalledTimes(1);
  });

  it("maps system load transitions with safe allowlisted copy and respects the system toggle", () => {
    const high = noticeForLiveEvent({
      eventId: "event-load-high",
      type: "dev.tantalar.event.system.load.changed",
      occurredAt: "2026-01-01T00:00:00.000Z",
      producer: "core",
      payload: { level: "high", previous: "normal", reasons: ["cpu_load", "io_wait", "unknown_raw"], summary: "never leaked" },
    }, DEFAULT_NOTIFICATION_PREFERENCES);
    expect(high).toMatchObject({
      severity: "warning",
      title: "High system load",
      message: "High CPU load and disk wait. Playback and downloads may slow down.",
      route: { name: "admin", area: "system", child: "health" },
      actionLabel: "Open Diagnostics",
    });
    expect(JSON.stringify(high)).not.toContain("never leaked");

    const critical = noticeForLiveEvent({
      eventId: "event-load-critical",
      type: "dev.tantalar.event.system.load.changed",
      occurredAt: "2026-01-01T00:01:00.000Z",
      producer: "core",
      payload: { level: "critical", previous: "high", reasons: ["event_loop"] },
    }, DEFAULT_NOTIFICATION_PREFERENCES);
    expect(critical).toMatchObject({
      severity: "error",
      title: "Server overloaded",
      message: "Severe server pause. Playback may stall until load drops.",
    });

    const recovered = noticeForLiveEvent({
      eventId: "event-load-normal",
      type: "dev.tantalar.event.system.load.changed",
      occurredAt: "2026-01-01T00:05:00.000Z",
      producer: "core",
      payload: { level: "normal", previous: "critical", reasons: [] },
    }, DEFAULT_NOTIFICATION_PREFERENCES);
    expect(recovered).toMatchObject({
      severity: "success",
      title: "System load recovered",
      message: "Server load is back to normal.",
    });

    const disabled = noticeForLiveEvent({
      eventId: "event-load-off",
      type: "dev.tantalar.event.system.load.changed",
      occurredAt: "2026-01-01T00:06:00.000Z",
      producer: "core",
      payload: { level: "high", previous: "normal", reasons: ["cpu_load"] },
    }, { ...DEFAULT_NOTIFICATION_PREFERENCES, events: { ...DEFAULT_NOTIFICATION_PREFERENCES.events, system: false } });
    expect(disabled).toBeNull();
  });

  it("persists recent notification feed entries across reloads in localStorage", async () => {
    function FeedHarness() {
      const notices = useNotifications();
      const feed = useNoticeFeed();
      return (
        <div>
          <button type="button" onClick={() => notices.show({ key: "persist-1", severity: "warning", title: "Backup reminder", message: "Check your backup folder." })}>
            Emit notice
          </button>
          <span data-testid="feed-count">{feed?.entries.length ?? 0}</span>
          <span data-testid="feed-titles">{feed?.entries.map((entry) => entry.notice.title).join("|") ?? ""}</span>
        </div>
      );
    }

    const first = renderProvider(<FeedHarness />);
    await waitFor(() => expect(apiMock.uiPreferences).toHaveBeenCalled());
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Emit notice" }));
    expect(screen.getByTestId("feed-titles").textContent).toBe("Backup reminder");
    first.unmount();

    // Remounting with the same user simulates a browser reload.
    renderProvider(<FeedHarness />);
    expect(screen.getByTestId("feed-count").textContent).toBe("1");
    expect(screen.getByTestId("feed-titles").textContent).toBe("Backup reminder");
  });

  it("never overwrites another account's saved notifications when userId changes in place", async () => {
    window.localStorage.setItem(
      "tantalar.notifications.feed.v1.user-b",
      JSON.stringify({
        media: [],
        control: [{
          id: "b-1",
          createdAt: "2026-01-01T00:00:00.000Z",
          count: 1,
          read: false,
          notice: { key: "b-saved", severity: "warning", title: "User B saved notice" },
        }],
      }),
    );

    function FeedHarness() {
      const notices = useNotifications();
      const feed = useNoticeFeed();
      return (
        <div>
          <button type="button" onClick={() => notices.show({ key: "a-only", severity: "warning", title: "User A private notice" })}>
            Emit A
          </button>
          <span data-testid="feed-titles">{feed?.entries.map((entry) => entry.notice.title).join("|") ?? ""}</span>
        </div>
      );
    }

    const navigate = vi.fn();
    const rendered = render(
      <MantineProvider>
        <NotificationProvider userId="user-a" isAdmin navigate={navigate}>
          <FeedHarness />
        </NotificationProvider>
      </MantineProvider>,
    );
    await waitFor(() => expect(apiMock.uiPreferences).toHaveBeenCalledWith("user-a"));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Emit A" }));
    expect(screen.getByTestId("feed-titles").textContent).toBe("User A private notice");

    // Switch directly from user-a to user-b in place.
    rendered.rerender(
      <MantineProvider>
        <NotificationProvider userId="user-b" isAdmin navigate={navigate}>
          <FeedHarness />
        </NotificationProvider>
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("feed-titles").textContent).toBe("User B saved notice"));
    const storedB = window.localStorage.getItem("tantalar.notifications.feed.v1.user-b") ?? "";
    expect(storedB).toContain("User B saved notice");
    expect(storedB).not.toContain("User A private notice");

    // Also verify signing out (null) and signing back in as user-b preserves user-b's saved notice.
    rendered.rerender(
      <MantineProvider>
        <NotificationProvider userId={null} isAdmin={false} navigate={navigate}>
          <FeedHarness />
        </NotificationProvider>
      </MantineProvider>,
    );
    expect(screen.getByTestId("feed-titles").textContent).toBe("");
    rendered.rerender(
      <MantineProvider>
        <NotificationProvider userId="user-b" isAdmin navigate={navigate}>
          <FeedHarness />
        </NotificationProvider>
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("feed-titles").textContent).toBe("User B saved notice"));
    expect(window.localStorage.getItem("tantalar.notifications.feed.v1.user-b")).toContain("User B saved notice");
  });
});
