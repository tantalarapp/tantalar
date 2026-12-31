import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const current = { version: "0.1.0-alpha.20261201.100", label: "0.1.0 alpha.20261201.100", channel: "alpha" };
const newer = { version: "0.1.0-alpha.20261215.1200", label: "0.1.0 alpha.20261215.1200" };

/** The server's update status. `update.ready` switches between a newer version and up to date. */
async function stubUpdates(page: Page, update: { ready: boolean; scheme: "dark" | "light" }) {
  await page.route("**/api/v1/system/updates", route => route.fulfill({ json: {
    current, install: "docker", check: { enabled: true, lastCheckedAt: "2026-12-20T10:00:00Z", error: null },
    available: update.ready ? { ...newer, publishedAt: "2026-12-15T10:00:00Z", notesUrl: "https://example.test/notes", installBlocked: null,
      notes: [{ ...newer, changes: ["Overview: the update notice is in the page heading."] }] } : null,
    active: { streams: 0, downloads: 0 }, progress: null, lastResult: null,
  } }));
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET"
    ? route.fulfill({ json: { preferences: { colorScheme: update.scheme } } })
    : route.fulfill({ json: { saved: true } }));
}

test.describe.configure({ mode: "parallel" });

for (const scheme of ["dark", "light"] as const) test(`an available update shows in the Overview heading and in the navigation, and clears when up to date (${scheme})`, async ({ page }, info) => {
  const update = { ready: true, scheme };
  await stubUpdates(page, update);
  await signIn(page);
  await page.goto("/#/admin/overview");
  const notice = page.getByTestId("update-notice");
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), animations: "disabled" });
  const noOverflow = () => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

  for (const ready of [true, false]) {
    update.ready = ready;
    const state = `${ready ? "available" : "current"}-${scheme}`;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    const system = page.getByTestId("control-nav-system");
    const updates = page.getByTestId("control-nav-system-updates");
    const mark = (row: typeof system) => row.locator('[data-kind="update"]');
    await expect(page.getByTestId("overview-status")).toContainText("Updated");
    await expect(notice).toHaveCount(ready ? 1 : 0);
    await expect(page.locator(".tantalar-version--update")).toHaveCount(0);
    if (ready) await expect(notice).toContainText(newer.label);
    await expect(mark(system)).toHaveCount(ready ? 1 : 0);
    await shot(`closed-1440-${state}`);
    await system.click();
    await expect(mark(system)).toHaveCount(0);
    await expect(mark(updates)).toHaveCount(ready ? 1 : 0);
    await shot(`open-1440-${state}`);

    await page.getByRole("button", { name: "Collapse navigation" }).click();
    await expect(mark(system)).toHaveCount(ready ? 1 : 0);
    await system.click();
    await expect(mark(updates)).toHaveCount(ready ? 1 : 0);
    await shot(`rail-1440-${state}`);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Expand navigation" }).click();

    for (const width of [820, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await noOverflow();
      await shot(`page-${width}-${state}`);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Navigation menu" }).click();
    await expect(system).toBeInViewport();
    if (await system.getAttribute("aria-expanded") === "true") await system.click();
    await expect(mark(system)).toHaveCount(ready ? 1 : 0);
    await shot(`menu-closed-390-${state}`);
    await system.click();
    await updates.scrollIntoViewIfNeeded();
    await expect(mark(updates)).toHaveCount(ready ? 1 : 0);
    await shot(`menu-open-390-${state}`);
  }
});

test("the badge shows away from the Overview, and the notice opens the version and its notes", async ({ page }) => {
  await stubUpdates(page, { ready: true, scheme: "dark" });
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/admin/jobs");
  await expect(page.getByTestId("control-nav-system").locator('[data-kind="update"]')).toHaveCount(1);
  await page.goto("/#/admin/overview");
  await page.getByTestId("update-notice").click();
  await expect(page).toHaveURL(/#\/admin\/system\/updates$/);
  await expect(page.getByRole("heading", { name: `Tantalar ${newer.label} is available` })).toBeVisible();
  await expect(page.getByText("the update notice is in the page heading", { exact: false })).toBeVisible();
});
