import React, { StrictMode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ActionNotice, useActionFeedback } from "../src/components/ActionNotice";
import { show } from "../src/notifications";

vi.mock("../src/notifications", () => ({ show: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("notifies once per action, including identical repeated failures, with explicit severity", () => {
  function Feedback() {
    const [message, setMessage, severity, revision] = useActionFeedback();
    return <><button onClick={() => setMessage("Already saved, but dispatch failed.", "error")}>Retry</button>
      <ActionNotice message={message} title="Download failed" severity={severity} revision={revision} /></>;
  }
  const view = render(<StrictMode><Feedback /></StrictMode>);
  expect(show).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(show).toHaveBeenCalledTimes(1);
  expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ severity: "error", title: "Download failed" }));
  view.rerender(<StrictMode><Feedback /></StrictMode>);
  expect(show).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(show).toHaveBeenCalledTimes(2);
});

it("shows errors and warnings beside the action, and sends success to the log only", () => {
  const view = render(<ActionNotice message="The indexer did not answer." title="Indexer test" severity="error" />);
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("Indexer test");
  expect(alert.textContent).toContain("The indexer did not answer.");
  expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ severity: "error", inline: true }));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss Indexer test" }));
  expect(screen.queryByRole("alert")).toBeNull();
  view.rerender(<ActionNotice message="The indexer did not answer." title="Indexer test" severity="error" revision={1} />);
  expect(screen.getByRole("alert")).toBeTruthy();

  view.rerender(<ActionNotice message="Saved." title="Indexer test" severity="success" revision={2} />);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(show).toHaveBeenLastCalledWith(expect.not.objectContaining({ inline: true }));

  view.rerender(<ActionNotice message="Sign out failed." title="Account" severity="error" revision={3} inline={false} />);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(show).toHaveBeenLastCalledWith(expect.not.objectContaining({ inline: true }));
});
