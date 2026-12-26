import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";

const apiMock = vi.hoisted(() => ({ uiPreferences: vi.fn(), saveUiPreferences: vi.fn(), saveNotification: vi.fn(), notificationHistory: vi.fn() }));
vi.mock("../src/api", () => ({ api: apiMock }));

import { NotificationProvider, useNoticeFeed } from "../src/notifications";

class FakeSocket {
  static last: FakeSocket;
  onopen?: () => void; onmessage?: (message: { data: string }) => void; onclose?: () => void; onerror?: () => void;
  constructor() { FakeSocket.last = this; }
  close() {}
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  apiMock.uiPreferences.mockResolvedValue({ preferences: {} });
  apiMock.saveNotification.mockReset().mockResolvedValue({ saved: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Panel() {
  const feed = useNoticeFeed()!;
  return <><button onClick={feed.dismissAll}>Dismiss all</button><ul>{feed.entries.map(entry => <li key={entry.id}>{entry.notice.title}</li>)}</ul></>;
}

let sequence = 0;
/** Events that reach the browser before React renders once. */
async function receive(...types: string[]) {
  await act(async () => {
    for (const type of types) FakeSocket.last.onmessage?.({ data: JSON.stringify({
      eventId: `event-${++sequence}`, type: `dev.tantalar.event.${type}`, occurredAt: new Date(Date.now() - 3_600_000).toISOString(), producer: "test", payload: {},
    }) });
  });
}

it("does not bring back dismissed messages after a long session", async () => {
  render(<MantineProvider env="test"><NotificationProvider userId="admin" isAdmin navigate={() => {}}><Panel /></NotificationProvider></MantineProvider>);
  await waitFor(() => expect(FakeSocket.last).toBeDefined());
  // One finished download: two events arrive together.
  await receive("download.completed", "import.completed");
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss all" }));
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  const saved = apiMock.saveNotification.mock.calls.length;
  // Progress events of later downloads show no message.
  for (let index = 0; index < 1_000; index++) await receive("download.progress");
  expect.soft(screen.queryAllByRole("listitem").map(item => item.textContent)).toEqual([]);
  expect.soft(apiMock.saveNotification.mock.calls.length).toBe(saved);
}, 120_000);
