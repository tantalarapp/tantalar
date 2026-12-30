import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Component, type ComponentType, type ReactNode } from "react";
import { lazyPage } from "../src/shell/lazy-page";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

class Boundary extends Component<{ children: ReactNode }, { failed: string }> {
  override state = { failed: "" };
  static getDerivedStateFromError(error: Error) { return { failed: error.message }; }
  override render() { return this.state.failed || this.props.children; }
}

const Title = ({ name }: { name: string }) => <h1>{name}</h1>;

describe("lazyPage", () => {
  it("shows the page when its file arrives, without a minimum time for the loading text", async () => {
    let arrive!: (page: ComponentType<{ name: string }>) => void;
    const Page = lazyPage(() => new Promise<ComponentType<{ name: string }>>(resolve => { arrive = resolve; }), "Loading…");
    const { container, rerender } = render(<Page name="Heat" />);
    expect(container.textContent).toBe("Loading…");
    await act(async () => { arrive(Title); });
    expect(container.textContent).toBe("Heat");
    rerender(<Page name="Ronin" />);
    expect(container.textContent).toBe("Ronin");
  });

  it("shows a page that was loaded before at once", async () => {
    const load = vi.fn(async () => Title);
    const Page = lazyPage(load, "Loading…");
    await act(async () => { Page.preload(); Page.preload(); });
    const { container } = render(<Page name="Heat" />);
    expect(container.textContent).toBe("Heat");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("gives a file that does not arrive to the error boundary, and asks for it again the next time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const load = vi.fn<() => Promise<ComponentType<{ name: string }>>>().mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(Title);
    const Page = lazyPage(load, "Loading…");
    await act(async () => Page.preload());
    const { container, unmount } = render(<Boundary><Page name="Heat" /></Boundary>);
    await waitFor(() => expect(container.textContent).toBe("offline"));
    unmount();
    render(<Page name="Heat" />);
    expect(await screen.findByText("Heat")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(3);
  });
});
