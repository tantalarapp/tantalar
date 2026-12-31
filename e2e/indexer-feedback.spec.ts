import { expect } from "@playwright/test";
import { signIn, test } from "./helpers";

for (const width of [390, 1440]) {
  test(`indexer checks stay visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.route("**/api/v1/indexers", route => route.fulfill({ json: { indexers: [{
      id: "fixture", name: "Example Index", protocol: "newznab", baseUrl: "https://example.invalid",
      hasApiKey: true, priority: 1, enabled: true, limits: { maxSearchesPerWindow: 30, windowMs: 60000 },
      allowance: { reason: "hour", remainingHour: 0, remainingDay: 30, recoverAt: null },
    }] } }));
    let editor = false;
    await page.route("**/api/v1/indexers/fixture/test", route => route.fulfill({
      json: editor ? { ok: false, code: "auth_failed", detail: "private-value" } : { ok: true },
    }));
    await signIn(page);
    await page.goto("/#/admin/acquisition/indexers");
    const row = page.getByTestId("indexer-fixture");
    await row.getByRole("button", { name: "Test" }).click();
    await expect(row.getByText(/Connection successful.*pause/)).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`indexers-${width}.png`), animations: "disabled" });
    editor = true;
    await row.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: "Test saved settings" }).click();
    await expect(page.getByRole("form").getByText(/did not accept the API key/)).toBeInViewport({ ratio: 1 });
    await expect(page.getByText(/private-value/)).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(`editor-${width}.png`), animations: "disabled" });
  });
}
