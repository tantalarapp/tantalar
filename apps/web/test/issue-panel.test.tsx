import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../src/shell/HealthViews", () => ({ OverviewDashboard: () => null, SystemHealthDashboard: () => null }));

import { useNavActivity } from "../src/shell/ActivityIndicator";
import { ControlNavigation } from "../src/shell/ControlSurface";
import { IssuePanel, type IssueArea } from "../src/shell/IssuePanel";
import { CollectionUserContext } from "../src/admin/DenseGrid";
import { api, type OpenIssue } from "../src/api";

const cleanupIssue: OpenIssue = {
  id: "run:r1", kind: "failed", source: "Recycle-bin cleanup", scope: "Movies", status: "Failed", detail: "request call timed out for the library plugin",
  occurredAt: "2026-12-24T04:30:00Z", acknowledged: false, retryable: true, runId: "r1",
};
const scanIssue: OpenIssue = { ...cleanupIssue, id: "run:s1", kind: "warning", source: "Library scan", status: "Interrupted", runId: "s1", libraryId: "lib1" };
const downloadIssue: OpenIssue = {
  id: "download:d1:t1", kind: "failed", source: "Avengers.1080p", status: "Download failed", detail: "Archive extraction failed.",
  occurredAt: "2026-12-24T04:30:00Z", acknowledged: false, retryable: true, downloadId: "d1",
};
let issues: OpenIssue[];
/** The server's rule: an acknowledged issue stays listed and leaves the counts. */
const attention = () => {
  const count = (kind: string, scan: boolean) => issues.filter(item => item.kind === kind && !item.acknowledged && (!scan || item.libraryId)).length;
  return { jobs: { failed: count("failed", false), warnings: count("warning", false) }, scans: { failed: count("failed", true), warnings: count("warning", true) }, issues };
};
beforeEach(() => {
  issues = [cleanupIssue, scanIssue];
  Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) });
  vi.spyOn(api, "catalogRematch").mockResolvedValue({ state: "idle", total: 0, checked: 0, matched: 0, errors: 0 });
  vi.spyOn(api, "jobAttention").mockImplementation(async () => attention());
  vi.spyOn(api, "activeDownloads").mockImplementation(async () => ({ jobs: [], total: 0, failed: downloadIssue.acknowledged ? 0 : 1, spaceWait: 0, issues: [downloadIssue] }));
  vi.spyOn(api, "saveUiPreferences").mockImplementation(async (_user, patch) => {
    const { ids } = patch.issueAcknowledgements as { ids: string[] };
    issues = issues.map(item => ids.includes(item.id) ? { ...item, acknowledged: true } : item);
    return { saved: true };
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const onNavigate = vi.fn();
function Navigation() { return <ControlNavigation area="overview" activity={useNavActivity()} onNavigate={onNavigate} />; }
function mount(area: IssueArea, props: Partial<React.ComponentProps<typeof IssuePanel>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (extra: typeof props) => <MantineProvider env="test"><QueryClientProvider client={client}><CollectionUserContext.Provider value="u1">
    <Navigation /><IssuePanel area={area} {...props} {...extra} />
  </CollectionUserContext.Provider></QueryClientProvider></MantineProvider>;
  const view = render(tree({}));
  return { client, update: (extra: typeof props) => view.rerender(tree(extra)) };
}

it("explains the badge on Jobs and opens the most urgent issue from it", async () => {
  mount("jobs", { issue: "run:r1" });
  const badge = await screen.findByRole("button", { name: "Jobs, 1 failed, 1 warning" });
  const panel = screen.getByRole("region", { name: "2 open issues" });
  const row = within(panel).getByRole("listitem", { name: "Recycle-bin cleanup, Movies" });
  expect(row.textContent).toContain("request call timed out for the library plugin");
  expect(within(row).getByRole("link", { name: "Open Trace: Recycle-bin cleanup, Movies" }).getAttribute("href")).toBe("#/admin/audit/trace?correlationId=r1");
  expect(document.activeElement).toBe(row);
  await userEvent.click(badge);
  expect(onNavigate).toHaveBeenCalledWith("jobs", undefined, "run:r1");
  expect(document.activeElement).toBe(row);
});

it("links the badge of a group heading to its issue without a change to the group", async () => {
  mount("jobs");
  const media = await screen.findByRole("link", { name: "Open the issue on Libraries: 1 warning" });
  expect(media.getAttribute("href")).toBe("#/admin/media/libraries?issue=run%3As1");
  // The app navigates, also for the same address, so the phone menu closes.
  await userEvent.click(media);
  expect(onNavigate).toHaveBeenLastCalledWith("media", "libraries", "run:s1");
  expect(screen.getByTestId("control-nav-media").getAttribute("aria-expanded")).toBe("false");
});

it("acknowledges one issue: the badge drops, the failure stays listed and a new run counts again", async () => {
  const user = userEvent.setup();
  const { client } = mount("jobs");
  await user.click(await screen.findByRole("button", { name: "Acknowledge: Recycle-bin cleanup, Movies" }));
  expect(api.saveUiPreferences).toHaveBeenCalledWith("u1", { issueAcknowledgements: { ids: ["run:r1"] } });
  expect(await screen.findByRole("button", { name: "Jobs, 1 warning" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Show 1 acknowledged, still unresolved" }));
  const kept = within(screen.getByRole("list", { name: "Acknowledged issues" })).getByRole("listitem", { name: /Recycle-bin cleanup/ });
  expect(within(kept).getByRole("button", { name: /^Retry/ })).toBeTruthy();
  expect(within(kept).queryByRole("button", { name: /^Acknowledge/ })).toBeNull();
  issues = [{ ...cleanupIssue, id: "run:r2", runId: "r2" }, scanIssue];
  await client.invalidateQueries({ queryKey: ["jobs", "attention"] });
  expect(await screen.findByRole("button", { name: "Jobs, 1 failed, 1 warning" })).toBeTruthy();
});

it("keeps the badge and shows the error when an acknowledgement is not saved", async () => {
  vi.mocked(api.saveUiPreferences).mockRejectedValue(new Error("Server unavailable"));
  mount("jobs");
  await userEvent.click(await screen.findByRole("button", { name: "Acknowledge all" }));
  expect((await screen.findByRole("alert")).textContent).toBe("The acknowledgement was not saved. Server unavailable");
  expect(screen.getByRole("button", { name: "Jobs, 1 failed, 1 warning" })).toBeTruthy();
});

it("retries the exact run, and Libraries lists only scans", async () => {
  const retry = vi.spyOn(api, "retryJob").mockResolvedValue({ runId: "s2" });
  mount("libraries");
  await userEvent.click(await screen.findByRole("button", { name: "Scan again: Library scan, Movies" }));
  expect(retry).toHaveBeenCalledWith("s1");
  expect(screen.queryByText("Recycle-bin cleanup")).toBeNull();
});

it("retries or shows the exact download", async () => {
  const action = vi.spyOn(api, "queueAction").mockResolvedValue({});
  const onShowDownload = vi.fn();
  mount("downloads", { onShowDownload });
  await userEvent.click(await screen.findByRole("button", { name: "Show in queue: Avengers.1080p" }));
  expect(onShowDownload).toHaveBeenCalledWith(downloadIssue);
  await userEvent.click(screen.getByRole("button", { name: "Retry: Avengers.1080p" }));
  expect(action).toHaveBeenCalledWith("d1", "retry", { expectedState: "failed" });
});

it("opens an acknowledged issue from its link and says when a linked issue is gone", async () => {
  issues = [{ ...cleanupIssue, acknowledged: true }];
  const { update } = mount("jobs", { issue: "run:r1" });
  await waitFor(() => expect(document.activeElement?.id).toBe("issue-run:r1"));
  expect(screen.getByRole("heading", { name: "No new issues" })).toBeTruthy();
  update({ issue: "run:old" });
  expect(await screen.findByText(/The linked issue is no longer open/)).toBeTruthy();
});
