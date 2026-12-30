import { expect, test } from "@playwright/test";
import { chooseScheme, signIn } from "./helpers";

test("a live plugin event waits in the activity panel and opens its Control route", async ({ page }) => {
  // The unread dot appears only when idle. Other tests can leave a playback session open.
  await page.route("**/api/v1/playback?sessionsOnly=true", route => route.fulfill({ json: { sessions: [] } }));
  await signIn(page);
  await expect(page.locator('[aria-label="Notifications"][data-live="live"]')).toBeAttached({ timeout: 15_000 });

  await page.evaluate(() => { window.location.hash = "/admin/extensions"; });
  const plugin = page.getByTestId("plugin-dev.tantalar.plugin.serving");
  await expect(plugin).toBeVisible({ timeout: 15_000 });
  await plugin.getByRole("button", { name: /^More actions for/ }).click();
  await page.getByRole("menuitem", { name: "Restart" }).click();

  // Control never covers content with a pop-up. A static mark shows the new message.
  const activity = page.getByTestId("activity-indicator");
  await expect(page.getByTestId("activity-unread")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("article.tantalar-notice")).toHaveCount(0);
  await expect(activity).toHaveAccessibleName(/new message/);
  await page.evaluate(() => { window.location.hash = "/admin"; });
  await page.setViewportSize({ width: 360, height: 740 });
  await activity.click();
  const panel = page.getByTestId("activity-panel");
  await expect(panel).toContainText("Plugin started");
  await expect(page.getByTestId("activity-unread")).toHaveCount(0);
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(360);
  await panel.getByRole("button", { name: "Open Plugins" }).first().click();

  await expect(page).toHaveURL(/#\/admin\/extensions$/);
  await expect(page.getByTestId("control-page-extensions")).toBeVisible();
  await expect(panel).toBeHidden();

  // Messages can be dismissed one at a time or all at once. Saved history keeps them.
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.getByTestId("control-nav-extensions")).toHaveAccessibleName("Plugins");
  await activity.click();
  const dismiss = panel.getByRole("button", { name: /^Dismiss message: / });
  await expect(panel.getByRole("button", { name: "Dismiss message: Plugin started" }).first()).toBeVisible();
  const before = await dismiss.count();
  expect(before).toBeGreaterThan(0);
  await dismiss.first().focus();
  await page.keyboard.press("Enter");
  await expect(dismiss).toHaveCount(before - 1);
  const heading = panel.getByRole("heading", { name: "Messages", exact: true });
  if (before > 1) {
    await expect(dismiss.first()).toBeFocused();
    await panel.getByRole("button", { name: "Dismiss all messages" }).click();
    await expect(dismiss).toHaveCount(0);
  }
  await expect(heading).toBeFocused();
  await expect(panel).toContainText("Dismissed messages stay in history.");
  await page.keyboard.press("Escape");
  await page.evaluate(() => { window.location.hash = "/admin/system/notifications"; });
  await expect(page.getByTestId("notification-history")).toContainText("Plugin started");
});

test("notification preferences remain usable in both themes at the narrow preset", async ({ page }) => {
  await signIn(page);
  await page.evaluate(() => { window.location.hash = "/admin/system/appearance"; });
  await expect(page.getByTestId("scheme-select")).toBeVisible();

  await chooseScheme(page, "light");
  const controlNavigation = page.getByRole("navigation", { name: "Control navigation" });
  const shortcut = page.getByTestId("nav-notifications");
  await expect(shortcut).toBeVisible();
  const [navigationBox, shortcutBox] = await Promise.all([controlNavigation.boundingBox(), shortcut.boundingBox()]);
  expect(navigationBox).not.toBeNull();
  expect(shortcutBox).not.toBeNull();
  expect(shortcutBox!.y + shortcutBox!.height).toBeGreaterThan(navigationBox!.y + navigationBox!.height - 64);
  await shortcut.click();
  await expect(page).toHaveURL(/#\/admin\/system\/notifications$/);
  await expect(controlNavigation).toBeVisible();
  await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
  await page.screenshot({ path: "../artifacts/notifications-control-desktop.png", fullPage: false });
  await page.setViewportSize({ width: 360, height: 740 });
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--tantalar-color-bg").trim())).toBe("#f5f6fa");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "../artifacts/notifications-preferences-light-360.png", fullPage: true });

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => { window.location.hash = "/admin/system/appearance"; });
  await expect(page.getByTestId("scheme-select")).toBeVisible();
  await chooseScheme(page, "dark");
  await page.getByTestId("nav-notifications").click();
  await expect(page).toHaveURL(/#\/admin\/system\/notifications$/);
  await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
  await page.setViewportSize({ width: 360, height: 740 });
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--tantalar-color-bg").trim())).toBe("#10121a");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "../artifacts/notifications-preferences-dark-360.png", fullPage: true });

  await page.evaluate(() => { window.location.hash = "/admin/integrations/mcp"; });
  await expect(page.getByTestId("mcp-settings")).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "../artifacts/mcp-settings-dark-360.png", fullPage: true });
});
