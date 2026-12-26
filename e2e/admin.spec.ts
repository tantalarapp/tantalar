import { expect, test } from "@playwright/test";
import { fillSafely, signIn } from "./helpers";

test.beforeEach(async ({ page }) => { await signIn(page); });

test("watch history and wanted grids render, sort and filter", async ({ page }) => {
  const csrf = (await page.context().cookies()).find(cookie => cookie.name === "tantalar_csrf")!.value;
  const progress = await page.request.post("/api/v1/library/f-ep1/resume", { headers: { "x-csrf-token": csrf }, data: { positionMs: 30000, durationMs: 30000 } });
  expect(progress.ok()).toBe(true);
  await page.goto("/#/activity");
  await page.getByRole("tab", { name: "History", exact: true }).click();
  const history = page.getByTestId("watch-activity-grid");
  await fillSafely(history.getByRole("textbox", { name: "Filter watch activity" }), "no-such-item-xyz");
  // A search with no matches names the search instead of claiming the list is empty.
  await expect(history).toContainText("No matching watch activity for");
  await expect(history).not.toContainText("Nothing completed yet.");
  await page.goto("/#/admin/acquisition/downloads");
  await page.getByRole("tab", { name: "Wanted", exact: true }).click();
  const wanted = page.getByTestId("wanted-grid");
  await expect(wanted).toBeVisible();
  await wanted.getByRole("button", { name: "Details layout", exact: true }).click();
  const title = wanted.getByRole("columnheader", { name: /^Title\b/ });
  await title.click();
  await expect(title).toHaveAttribute("aria-sort", /ascending|descending/);
});

test("grid layout preference persists across navigation", async ({ page }) => {
  await page.goto("/#/admin/people");
  const grid = page.getByTestId("users-grid");
  const saved = page.waitForResponse(response => response.url().includes("/ui-preferences") && response.request().method() === "PUT" && response.ok());
  await grid.getByRole("button", { name: "List layout", exact: true }).click();
  await saved;
  await expect(grid.getByRole("button", { name: "List layout", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.goto("/#/home");
  await expect(page.getByTestId("home-page")).toBeVisible();
  await page.goto("/#/admin/people");
  await expect(grid.getByRole("button", { name: "List layout", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("theme editor previews, saves and reverts, and rejects malicious CSS", async ({ page }) => {
  await page.goto("/#/admin/system/appearance");
  await page.getByRole("button", { name: "Edit Accent", exact: true }).click();
  await fillSafely(page.getByLabel("Accent hex value", { exact: true }), "#ff00ff");
  const preview = page.getByRole("region", { name: "Tantalar preview" });
  await expect(preview).toHaveCSS("--tantalar-color-primary", "#ff00ff");
  await page.getByRole("button", { name: "Edit Background", exact: true }).click();
  const background = page.getByLabel("Background hex value", { exact: true });
  await fillSafely(background, "url(javascript:alert(1))");
  await expect(page.getByTestId("theme-errors")).toBeVisible();
  await expect(page.getByTestId("save-theme")).toBeDisabled();
  await fillSafely(background, "#10121a");
  await fillSafely(page.getByLabel("Theme name", { exact: true }), "e2e-magenta");
  await page.getByRole("button", { name: "Advanced appearance", exact: true }).click();
  const playerAccent = page.getByLabel("Player accent and focus", { exact: true });
  await fillSafely(playerAccent, "#404040");
  await page.getByRole("button", { name: "Hide advanced", exact: true }).click();
  await expect(playerAccent).toHaveCount(0);
  await page.getByTestId("save-theme").click();
  await expect(playerAccent).toBeVisible();
  await expect(playerAccent).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByTestId("theme-errors")).toContainText("Player accent needs more contrast");
  await expect(page.getByRole("button", { name: "Use e2e-magenta theme", exact: true })).toHaveCount(0);
  await fillSafely(playerAccent, "#80b4ff");
  await page.getByTestId("save-theme").click();
  await expect(page.getByRole("button", { name: "Use e2e-magenta theme", exact: true })).toBeVisible();
  await page.reload();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--tantalar-color-primary").trim())).toBe("#ff00ff");
  await page.getByRole("button", { name: "Edit Accent", exact: true }).click();
  await fillSafely(page.getByLabel("Accent hex value", { exact: true }), "#00ff00");
  await page.getByTestId("revert-theme").click();
  await expect(preview).toHaveCSS("--tantalar-color-primary", "#ff00ff");
});

test("trace inspector reconstructs the grab to import chain", async ({ page }) => {
  await page.goto("/#/admin/audit/trace");
  await page.getByRole("button", { name: "Show trace filters", exact: true }).click();
  // The filter is debounced and clears the selection when it applies, so wait
  // for the filtered list before selecting a row.
  const filtered = page.waitForResponse(r => r.url().includes("/api/v1/system/activity?") && r.url().includes("correlationId=corr-e2e-activity"));
  await fillSafely(page.getByLabel("Filter by operation id"), "corr-e2e-activity");
  await filtered;
  const grid = page.getByTestId("trace-grid");
  await expect(grid).toContainText("dev.tantalar.event.import.completed");
  await grid.getByRole("row", { name: "Inspect dev.tantalar.event.import.completed", exact: true }).click();
  const inspector = page.getByTestId("operations-log-inspector");
  await inspector.getByRole("tab", { name: "Trace", exact: true }).click();
  await expect(inspector).toContainText('Grabbed "good-rel"');
  await expect(inspector).toContainText("Searched indexers");
  await expect(inspector).toContainText("imported successfully");
});

test("people creates a user and lists them", async ({ page }) => {
  await page.goto("/#/admin/people");
  const username = `e2e-user-${Date.now()}`;
  await page.getByRole("button", { name: "Add person", exact: true }).click();
  const drawer = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Add person", exact: true }) });
  await fillSafely(drawer.getByRole("textbox", { name: "Username", exact: true }), username);
  await fillSafely(drawer.getByLabel("Temporary password"), "password-e2e-123");
  await drawer.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByTestId("users-grid")).toContainText(username);
  await expect(page.getByRole("dialog").getByRole("heading", { name: `Manage ${username}`, exact: true })).toBeVisible();
});

test("system health reports plugin states", async ({ page }) => {
  await page.goto("/#/admin/system/health");
  const health = page.getByTestId("system-health-dashboard");
  await expect(health.getByRole("table", { name: "Plugins", exact: true })).toContainText(/Running|Healthy/i);
  await expect(health).toContainText("FFmpeg transcoding");
});

test("Control navigation is keyboard operable", async ({ page }) => {
  await page.goto("/#/admin");
  const people = page.getByTestId("control-nav-people");
  await people.focus();
  await page.keyboard.press("Enter");
  await expect(people).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("users-grid")).toBeVisible();
});

test("Control is usable on a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 800 });
  await page.goto("/#/admin");
  await page.getByRole("button", { name: "Navigation menu", exact: true }).click();
  await page.getByTestId("control-nav-extensions").click();
  await expect(page.getByTestId("control-page-extensions")).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("Shift-click selects a range of failed downloads and removes them with one confirmation", async ({ page }) => {
  let jobs = ["First", "Second", "Third"].map(title => ({
    jobId: title, itemKey: title, title, source: "usenet", state: "failed", warnings: [], retryCount: 0,
    failureReason: "Saved progress belongs to more than one download.", priority: 0, removed: false, updatedAt: "2026-12-16T00:00:00Z",
  }));
  const actions: unknown[] = [];
  await page.route("**/api/v1/queue?*", route => route.fulfill({ json: { jobs, total: jobs.length } }));
  await page.route("**/api/v1/queue/*/actions", route => {
    const id = route.request().url().split("/").at(-2);
    actions.push({ id, ...route.request().postDataJSON() });
    jobs = jobs.filter(job => job.jobId !== id);
    return route.fulfill({ json: { removed: true, dataFilesDeleted: false } });
  });
  await page.goto("/#/admin/acquisition/downloads");
  const first = page.getByRole("checkbox", { name: "Select First" });
  await expect(first).toBeVisible();
  const top = (await first.boundingBox())!.y;
  await first.click();
  expect((await first.boundingBox())!.y).toBeCloseTo(top, 0);
  await page.getByRole("checkbox", { name: "Select Third" }).click({ modifiers: ["Shift"] });
  await expect(page.getByRole("checkbox", { name: "Select Second" })).toBeChecked();
  const bar = page.getByRole("group", { name: "Selection" });
  await bar.getByRole("button", { name: "Remove" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  expect(actions).toEqual([]);
  await dialog.getByRole("button", { name: "Remove and keep files" }).click();
  await expect(bar).toHaveCount(0);
  expect(actions).toEqual(["First", "Second", "Third"].map(id => ({
    id, action: "remove", deleteDataFiles: false, expectedState: "failed",
  })));
});
