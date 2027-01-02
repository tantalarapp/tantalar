import React from "react";
import { MantineProvider } from "@mantine/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadJob, QueueMoveRequest } from "../src/api";
import { QueueOrderContext, QueuePlaceCell, queueValue, useQueueOrder } from "../src/admin/QueueOrder";

const job = (queue?: DownloadJob["queue"], jobId = "a", title = "Example") => ({ jobId, title: `${title}.2024`, media: { title }, source: "usenet", enginePluginId: "engine", state: "queued", queue }) as unknown as DownloadJob;
const Cell = QueuePlaceCell as unknown as (props: object) => React.ReactNode;
const arrow = (direction: "up" | "down", title = "Example") => screen.getByRole("button", { name: `Move ${direction}: ${title}` });
const off = (button: HTMLElement) => button.getAttribute("aria-disabled") === "true";

function show(queue: DownloadJob["queue"], { reversed = false, pending = false } = {}) {
  const move = vi.fn();
  render(<MantineProvider env="test"><QueueOrderContext.Provider value={{ reversed, pending, refused: null, move }}><Cell row={{ original: job(queue) }} /></QueueOrderContext.Provider></MantineProvider>);
  return move;
}

type Send = (jobId: string, move: QueueMoveRequest) => Promise<{ position: number; total: number }>;
function List({ jobs, send, refresh = async () => undefined, report = () => undefined, reversed = false, loading = false }: { jobs: readonly DownloadJob[]; send: Send; refresh?: () => Promise<unknown>; report?: (error: string | null) => void; reversed?: boolean; loading?: boolean }) {
  const root = React.useRef<HTMLDivElement>(null);
  const { announcement, ...order } = useQueueOrder({ jobs, loading, reversed, root, send, refresh, report });
  return <MantineProvider env="test"><QueueOrderContext.Provider value={{ reversed, ...order }}>
    <p role="status">{announcement}</p>
    <div ref={root}>{jobs.map(each => <Cell key={each.jobId} row={{ original: each }} />)}</div>
  </QueueOrderContext.Provider></MantineProvider>;
}
const three = () => [job({ position: 1, total: 3 }, "a", "One"), job({ position: 2, total: 3 }, "b", "Two"), job({ position: 3, total: 3 }, "c", "Three")];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the place of a download in the queue", () => {
  it("has one button for each direction and says the place", () => {
    const move = show({ position: 2, total: 3 });
    expect(screen.getByRole("group", { name: "Example, place 2 of 3 in the Usenet queue" })).toBeTruthy();
    fireEvent.click(arrow("up"));
    fireEvent.click(arrow("down"));
    expect(move.mock.calls.map(call => call[1])).toEqual(["up", "down"]);
  });

  it("turns off the button that has no place to go to", () => {
    show({ position: 1, total: 3 });
    expect([off(arrow("up")), off(arrow("down"))]).toEqual([true, false]);
    cleanup();
    show({ position: 3, total: 3 });
    expect([off(arrow("up")), off(arrow("down"))]).toEqual([false, true]);
    cleanup();
    show({ position: 1, total: 1 });
    expect([off(arrow("up")), off(arrow("down"))]).toEqual([true, true]);
    cleanup();
    show({ position: 1, total: 3 }, { reversed: true });
    expect([off(arrow("up")), off(arrow("down"))]).toEqual([false, true]);
  });

  it("turns off both buttons while a move is pending", () => {
    show({ position: 2, total: 3 }, { pending: true });
    expect([off(arrow("up")), off(arrow("down"))]).toEqual([true, true]);
  });

  it("says who sets the order when Tantalar cannot, and has no control for it", () => {
    show({ managedBy: "SABnzbd" });
    show({ unavailable: true });
    expect(screen.getByText("Set in SABnzbd")).toBeTruthy();
    expect(screen.getByText("Order not available")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(queueValue(job())).toBe("");
  });
});

describe("a move in the queue", () => {
  it("sends one place for each press, and nothing more until the new order is loaded", async () => {
    let loaded!: () => void;
    const send = vi.fn<Send>(async () => ({ position: 1, total: 3 }));
    render(<List jobs={three()} send={send} refresh={() => new Promise<void>(done => { loaded = done; })} />);
    await act(async () => { fireEvent.click(arrow("up", "Two")); fireEvent.click(arrow("up", "Two")); });
    expect(send.mock.calls).toEqual([["b", { step: "earlier", seen: ["a", "b", "c"] }]]);
    expect(screen.getByRole("status").textContent).toBe("Two is now at place 1 of 3 in the Usenet queue.");
    expect(off(arrow("up", "Three"))).toBe(true);
    fireEvent.click(arrow("up", "Three"));
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => loaded());
    expect(off(arrow("up", "Three"))).toBe(false);
  });

  it("ignores the ends of the queue and rows that still load", async () => {
    const send = vi.fn<Send>();
    const { rerender } = render(<List jobs={three()} send={send} />);
    fireEvent.click(arrow("up", "One"));
    fireEvent.click(arrow("down", "Three"));
    rerender(<List jobs={three()} send={send} loading />);
    fireEvent.click(arrow("up", "Two"));
    expect(send).not.toHaveBeenCalled();
  });

  it("follows the screen when the last download to start is at the top", async () => {
    const send = vi.fn<Send>(async () => ({ position: 3, total: 3 }));
    render(<List jobs={three().reverse()} send={send} reversed />);
    await act(async () => { fireEvent.click(arrow("up", "Two")); });
    expect(send).toHaveBeenCalledWith("b", { step: "later", seen: ["a", "b", "c"] });
  });

  it("reports a refused move and accepts the next one", async () => {
    const report = vi.fn();
    const send = vi.fn<Send>().mockRejectedValueOnce(new Error("The order changed.")).mockResolvedValue({ position: 3, total: 3 });
    render(<List jobs={three()} send={send} report={report} />);
    await act(async () => { fireEvent.click(arrow("down", "Two")); });
    expect(report).toHaveBeenLastCalledWith("The order changed.");
    await act(async () => { fireEvent.click(arrow("down", "Two")); });
    expect(report).toHaveBeenLastCalledWith(null);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
