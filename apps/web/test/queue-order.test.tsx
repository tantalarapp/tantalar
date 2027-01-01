import React from "react";
import { MantineProvider } from "@mantine/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadJob } from "../src/api";
import { QueueOrderContext, QueuePlaceCell, queueValue, type QueueOrderControls } from "../src/admin/QueueOrder";

const job = (queue?: DownloadJob["queue"]) => ({ jobId: "a", title: "Example.2024", media: { title: "Example" }, source: "usenet", enginePluginId: "engine", state: "queued", queue }) as unknown as DownloadJob;
function show(queue: DownloadJob["queue"], sorted: QueueOrderControls["sorted"] = "asc") {
  const step = vi.fn(), setSorting = vi.fn();
  const Cell = QueuePlaceCell as unknown as (props: object) => React.ReactNode;
  render(<MantineProvider env="test"><QueueOrderContext.Provider value={{ sorted, step }}><Cell row={{ original: job(queue) }} table={{ setSorting }} /></QueueOrderContext.Provider></MantineProvider>);
  return { step, setSorting };
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the place of a download in the queue", () => {
  it("moves with the arrow keys in the direction of the screen", () => {
    const { step } = show({ position: 2, total: 3 }, "desc");
    const grip = screen.getByRole("button", { name: "Move Example, place 2 of 3 in the Usenet queue" });
    fireEvent.keyDown(grip, { key: "ArrowUp" });
    fireEvent.keyDown(grip, { key: "ArrowDown" });
    expect(step.mock.calls.map(call => call[1])).toEqual(["later", "earlier"]);
  });

  it("offers only moves that change something, and the queue order when another sort is active", async () => {
    const { step, setSorting } = show({ position: 1, total: 3 }, null);
    fireEvent.click(screen.getByRole("button", { name: /^Move Example/ }));
    expect((await screen.findByRole("menuitem", { name: "Start first" })).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: "Start last" }));
    expect(step.mock.calls[0]![1]).toBe("last");
    fireEvent.click(screen.getByRole("button", { name: /^Move Example/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Show queue order to drag" }));
    expect(setSorting).toHaveBeenCalledWith([{ id: "queueOrder", desc: false }]);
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
