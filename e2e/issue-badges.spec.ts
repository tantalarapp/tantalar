import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

/** Open issues with the server's rule: an acknowledged issue stays listed and leaves the counts. */
async function stubIssues(page: Page, scheme: () => string) {
  const at = "2026-12-24T04:30:00Z";
  const run = (id: string, more: object) => ({ id: `run:${id}`, runId: id, kind: "failed", status: "Failed", occurredAt: at, retryable: true, acknowledged: false, ...more });
  const jobs = [
    run("cleanup", { source: "Recycle-bin cleanup", scope: "Movies", detail: "request call timed out for dev.tantalar.plugin.library-manager after 30000 ms. The plugin did not answer." }),
    run("scan", { kind: "warning", source: "Library scan", scope: "Series", status: "Partly completed", detail: "214 files checked, 3 require attention.", reasons: ["Folder /srv/media/series/Severance is not readable", "2 files have no match"], libraryId: "lib1" }),
  ];
  const downloads = [
    { id: "download:d1:1", downloadId: "d1", kind: "failed", source: "The.Last.Observatory.2024.2160p.WEB-DL.DDP5.1.Atmos.HEVC-SYNTHETIC", status: "Import failed", detail: "No supported video was found in the completed folder.", occurredAt: at, retryable: false, acknowledged: false },
  ];
  const count = (kind: string, scans = false) => jobs.filter(item => item.kind === kind && !item.acknowledged && (!scans || "libraryId" in item)).length;
  await page.route("**/api/v1/jobs/attention", route => route.fulfill({ json: {
    jobs: { failed: count("failed"), warnings: count("warning") }, scans: { failed: count("failed", true), warnings: count("warning", true) }, issues: jobs,
  } }));
  await page.route("**/api/v1/queue/active", route => route.fulfill({ json: {
    jobs: [], total: 0, failed: 0, spaceWait: 0, imports: { jobs: [], total: 0, failed: downloads.filter(item => !item.acknowledged).length }, issues: downloads,
  } }));
  await page.route("**/api/v1/users/*/ui-preferences", async route => {
    const ids = route.request().method() === "PUT" ? (route.request().postDataJSON() as { preferences: { issueAcknowledgements?: { ids: string[] } } }).preferences.issueAcknowledgements?.ids : undefined;
    if (!ids) return route.request().method() === "GET" ? route.fulfill({ json: { preferences: { colorScheme: scheme() } } }) : route.fulfill({ json: { saved: true } });
    for (const item of [...jobs, ...downloads]) if (ids.includes(item.id)) item.acknowledged = true;
    return route.fulfill({ json: { saved: true } });
  });
}

test("each issue badge opens its issue, and an acknowledgement keeps the failure visible", async ({ page }, info) => {
  test.slow();
  let scheme = "dark";
  await stubIssues(page, () => scheme);
  await signIn(page);
  await page.goto("/#/admin/overview");

  // The badge of a closed group goes to the issue and the group stays closed.
  await page.getByRole("link", { name: "Open the issue on Libraries: 1 warning" }).click();
  await expect(page).toHaveURL(/#\/admin\/media\/libraries\?issue=run%3Ascan$/);
  await expect(page.getByRole("listitem", { name: "Library scan, Series" })).toBeFocused();
  await expect(page.getByTestId("issues-libraries")).not.toContainText("Recycle-bin cleanup");

  await page.getByRole("link", { name: /^Open the issue on Downloads/ }).click();
  await expect(page.getByTestId("issues-downloads").getByRole("listitem")).toBeFocused();
  await page.getByRole("button", { name: /^Show in history/ }).click();
  await expect(page.getByRole("tab", { name: "History", exact: true })).toHaveAttribute("aria-selected", "true");

  await expect(page.getByTestId("download-history-grid").locator("input[type=search], .tantalar-explorer__search input").first()).toHaveValue(/^The.Last.Observatory/);
  await page.goBack();
  await expect(page.getByTestId("queue-grid").locator(".tantalar-explorer__search input")).toHaveValue("");

  await page.getByRole("button", { name: /^Jobs ?, 1 failed, 1 warning$/ }).click();
  const panel = page.getByTestId("issues-jobs");
  await expect(panel.getByRole("listitem", { name: "Recycle-bin cleanup, Movies" })).toBeFocused();
  await expect(panel).toContainText("The plugin did not answer.");
  for (scheme of ["dark", "light"]) {
    await page.reload();
    await expect(panel.getByRole("listitem", { name: "Recycle-bin cleanup, Movies" })).toBeFocused();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: info.outputPath(`jobs-${scheme}-${width}.png`), animations: "disabled" });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await panel.getByRole("button", { name: "Acknowledge: Recycle-bin cleanup, Movies" }).click();
  await expect(page.getByRole("button", { name: /^Jobs ?, 1 warning$/ })).toBeVisible();
  await panel.getByRole("button", { name: "1 acknowledged, still unresolved" }).click();
  await expect(panel.getByRole("list", { name: "Acknowledged issues" })).toContainText("The plugin did not answer.");
});

test("search opens the exact setting", async ({ page }) => {
  await signIn(page);
  await page.goto("/#/admin/overview");
  const search = page.getByRole("combobox", { name: /search/i }).first();
  for (const [query, name, url] of [
    ["direct play", "Prefer direct play", /#\/admin\/playback$/],
    ["bitrate", "Local bitrate ceiling (kbps)", /#\/admin\/playback$/],
    ["backup directory", "Backup directory", /#\/admin\/system\/backups$/],
  ] as const) {
    await search.fill(query);
    await page.getByRole("option", { name: new RegExp(`^${name.replace(/[()]/g, "\\$&")}`) }).click();
    await expect(page).toHaveURL(url);
    await expect(page.locator("[data-setting-found]")).toHaveText(new RegExp(name.replace(/[()]/g, "\\$&")));
    await expect(page.getByLabel(name).first()).toBeFocused();
  }
});
