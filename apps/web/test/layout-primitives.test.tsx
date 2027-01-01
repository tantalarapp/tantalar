import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Button, MantineProvider } from "@mantine/core";
import { SidePane, PaneFooter } from "../src/components/SidePane";
import { ConfirmDialog } from "../src/components/ConfirmDialog";
import { Disclosure } from "../src/components/Disclosure";
import { PageActions, PageActionsTarget } from "../src/components/PageActions";

const wrap = (node: React.ReactNode) => render(<MantineProvider env="test">{node}</MantineProvider>);
beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
});
afterEach(() => cleanup());

function PaneHarness() {
  const [open, setOpen] = useState(false);
  const [clicks, setClicks] = useState(0);
  return <>
    <Button onClick={() => setOpen(true)}>Edit Movies</Button>
    <Button onClick={() => setClicks(clicks + 1)}>List action {clicks}</Button>
    <SidePane opened={open} onClose={() => setOpen(false)} title="Edit Movies" closeLabel="Close library editor">
      <form><input aria-label="Name" /><PaneFooter><Button>Save changes</Button></PaneFooter></form>
    </SidePane>
  </>;
}

describe("SidePane", () => {
  it("opens beside the list without blocking it, then returns focus to the trigger", async () => {
    wrap(<PaneHarness />);
    const trigger = screen.getByRole("button", { name: "Edit Movies" });
    trigger.focus();
    fireEvent.click(trigger);
    const pane = await screen.findByRole("dialog", { name: "Edit Movies" });
    expect(pane.getAttribute("aria-modal")).toBe("false");
    expect(document.activeElement).toBe(pane);
    expect(document.documentElement.getAttribute("data-tantalar-pane")).toBe("md");
    // The list stays usable while the pane is open.
    fireEvent.click(screen.getByRole("button", { name: "List action 0" }));
    expect(screen.getByRole("button", { name: "List action 1" })).toBeTruthy();
    expect(within(pane).getByRole("button", { name: "Save changes" }).closest(".tantalar-pane__footer")).toBeTruthy();

    fireEvent.keyDown(within(pane).getByLabelText("Name"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.documentElement.hasAttribute("data-tantalar-pane")).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps the pane open on Escape while closing is disabled", async () => {
    const close = vi.fn();
    wrap(<SidePane opened onClose={close} title="Saving" closeDisabled>busy</SidePane>);
    fireEvent.keyDown(await screen.findByRole("dialog", { name: "Saving" }), { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
  });
});

describe("ConfirmDialog", () => {
  it("names the item, explains the result and focuses Cancel first", async () => {
    const confirm = vi.fn();
    const cancel = vi.fn();
    wrap(<ConfirmDialog opened title="Remove Movie imports from Tantalar?" confirmLabel="Remove library" onConfirm={confirm} onCancel={cancel}>
      Your media files stay on disk.
    </ConfirmDialog>);
    const dialog = await screen.findByRole("dialog", { name: "Remove Movie imports from Tantalar?" });
    expect(within(dialog).getByText("Your media files stay on disk.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove library" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe("Disclosure", () => {
  it("keeps its label and reports the state with aria-expanded", () => {
    const change = vi.fn();
    wrap(<Disclosure label="Advanced diagnostics" onOpenChange={change}><p>Runtime: linux</p></Disclosure>);
    const toggle = screen.getByRole("button", { name: "Advanced diagnostics" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Runtime: linux").closest("[hidden]")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe("Advanced diagnostics");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const content = screen.getByText("Runtime: linux").parentElement!;
    expect(content.hidden).toBe(false);
    expect(toggle.getAttribute("aria-controls")).toBe(content.id);
    expect(change).toHaveBeenCalledWith(true);
  });

  it("follows the state from outside", () => {
    const change = vi.fn();
    wrap(<Disclosure label="Saved profile" open={false} onOpenChange={change}><p>Endpoint</p></Disclosure>);
    const toggle = screen.getByRole("button", { name: "Saved profile" });
    fireEvent.click(toggle);
    expect(change).toHaveBeenCalledWith(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("can be the heading of its section and have a longer name", () => {
    wrap(<Disclosure label="Technical details" ariaLabel="Technical details for Usenet" headingLevel={3}><p>ID</p></Disclosure>);
    const heading = screen.getByRole("heading", { level: 3 });
    expect(within(heading).getByRole("button", { name: "Technical details for Usenet" })).toBeTruthy();
  });
});

describe("PageActions", () => {
  it("moves the page action into the heading row when a target exists", () => {
    const target = document.createElement("div");
    document.body.append(target);
    wrap(<PageActionsTarget.Provider value={target}><PageActions><Button>Create profile</Button></PageActions></PageActionsTarget.Provider>);
    expect(target.textContent).toBe("Create profile");
    target.remove();
  });

  it("renders in place without a heading", () => {
    wrap(<PageActions><Button>Add person</Button></PageActions>);
    expect(screen.getByRole("button", { name: "Add person" }).closest(".tantalar-page-actions--inline")).toBeTruthy();
  });
});
