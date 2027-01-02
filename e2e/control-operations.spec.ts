import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

test.beforeEach(async ({ page }) => { await signIn(page); });

test("skip link appears on focus and targets main content", async ({ page }) => {
  await page.goto("/#/admin");
  const skip = page.getByTestId("skip-link");
  await skip.focus();
  await expect(skip).toBeVisible();
  await expect(skip).toHaveAttribute("href", "#main-content");
});

test("Audit timeline zooms into a bar and lists its events", async ({ page }) => {
  await page.goto("/#/admin/audit/log");
  const timeline = page.getByRole("region", { name: "Activity timeline" });
  // Signing in stores an audit entry, so Access always has a bar.
  await timeline.getByRole("button", { name: /^Access: \d/ }).last().click();
  await expect(page.getByTestId("audit-grid").getByRole("row", { name: /Inspect auth\.login/ }).first()).toBeVisible();
  await timeline.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect(timeline.getByRole("button", { name: /^Access: \d/ }).last()).toBeVisible();
  await timeline.getByRole("button", { name: "Zoom out", exact: true }).click();
  await expect(timeline.getByRole("combobox", { name: "Activity window" })).toHaveValue("1440");
});

test("system diagnostics and authenticated backup remain available", async ({ page }) => {
  await page.goto("/#/admin/system/health");
  const health = page.getByTestId("system-health-dashboard");
  await expect(health).toContainText("FFmpeg transcoding");
  await health.getByRole("button", { name: "Check database storage" }).click();
  await expect(health).toContainText(/SQLite\. .+ free\./);
  await health.getByRole("button", { name: "Advanced diagnostics", exact: true }).click();
  await expect(health.getByRole("table", { name: "Advanced diagnostics", exact: true })).toContainText(/v\d+\./);
  const csrf = (await page.context().cookies()).find(cookie => cookie.name === "tantalar_csrf")!.value;
  const backup = await page.request.post("/api/v1/system/backup", { headers: { "x-csrf-token": csrf }, data: {} });
  expect(backup.status()).toBe(200);
  expect((await backup.json()).path).toMatch(/tantalar-config-[^/]+\.json$/);
  const preview = await page.request.get("/api/v1/system/support-bundle/preview");
  expect(preview.status()).toBe(200);
  expect((await preview.json()).sections.length).toBeGreaterThan(0);
});

test("integrations creates an API key whose secret is shown once", async ({ page }) => {
  await page.goto("/#/admin/integrations/overview");
  await expect(page.getByTestId("create-apikey")).toHaveCount(0);
  await page.getByRole("button", { name: "New API key", exact: true }).click();
  await expect(page.getByLabel("events.read")).toBeChecked();
  const name = `e2e-key-${Date.now()}`;
  await page.getByTestId("apikey-name").fill(name);
  await page.getByTestId("create-apikey").click();
  const secret = page.getByTestId("apikey-secret-once");
  await expect(secret).toContainText("tantalar_");
  await expect(secret).toContainText("Copy this key before you leave this tab. You cannot see it again.");
  await secret.getByRole("button", { name: "Done", exact: true }).click();
  await expect(secret).toHaveCount(0);
  const revoke = page.getByRole("button", { name: `Revoke ${name}`, exact: true });
  await revoke.click();
  const dialog = page.getByRole("dialog", { name: `Revoke ${name}?` });
  await dialog.getByRole("button", { name: "Revoke key" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(revoke).toHaveCount(0);
  await expect(page.locator(".tantalar-keys")).toBeFocused();
});

test("Control remains usable at 320 pixels with compact navigation", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/#/admin");
  await page.getByRole("button", { name: "Navigation menu", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "Control navigation" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("test delivery checks an unsaved webhook and clears stale feedback", async ({ page }) => {
  const calls: string[] = [];
  await page.route("**/api/v1/webhooks**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "GET") return route.fulfill({ json: { webhooks: [] } });
    calls.push(path);
    return route.fulfill({ json: { ok: false, status: 404 } });
  });
  await page.goto("/#/admin/integrations/overview");
  await page.getByRole("button", { name: "New webhook" }).click();
  const form = page.getByRole("form", { name: "New webhook" });
  await form.getByLabel("Destination URL").fill("https://receiver.example.invalid/hidden-path");
  await form.getByLabel("Signing secret variable name").fill("HOOK_SECRET");
  await form.getByRole("button", { name: "Test delivery" }).click();
  await expect(form.getByRole("status").filter({ hasText: "404" })).toBeVisible();
  await expect(form).not.toContainText("hidden-path");
  expect(calls).toEqual(["/api/v1/webhooks/test"]);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await form.screenshot({ path: test.info().outputPath(`webhook-${width}.png`), animations: "disabled" });
    expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await form.getByLabel("Destination URL").fill("https://receiver.example.invalid/other");
  await expect(form).not.toContainText("404");
});
