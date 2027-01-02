import { expect, type Locator } from "@playwright/test";
import { chooseScheme, signIn, small, test } from "./helpers";

const INDEXER = { id: "example", name: "Example Index", protocol: "newznab", baseUrl: "https://api.index.example.invalid", hasApiKey: true, priority: 25, enabled: true, categories: [], tags: [],
  searchModes: { interactive: true, automatic: true }, manualFrom: null, contact: { state: "ok", at: "2026-12-20T18:00:00.000Z" },
  limits: { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0, checkNewUploads: true, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 },
  allowance: { reason: null, remainingWindow: null, recoverAt: null } };

/** The angle of the chevron: 0 points right, 90 points down. */
const angle = (row: Locator) => row.locator("svg").evaluate(node => {
  const { a, b } = new DOMMatrix(getComputedStyle(node).transform);
  return Math.round(Math.atan2(b, a) * 180 / Math.PI);
});
const labelBox = (row: Locator) => row.locator("span").evaluate(node => {
  const row = node.closest("button")!.getBoundingClientRect(), box = node.getBoundingClientRect();
  return { text: node.textContent, x: box.x, y: box.y - row.y, width: box.width };
});

for (const scheme of ["dark", "light"] as const) for (const width of [320, 390, 1440]) {
  test(`an expandable section is one plain row with a chevron: ${scheme} ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/v1/indexers", route => route.fulfill({ json: { indexers: [INDEXER] } }));
    await signIn(page);
    await page.goto("/#/admin/system/appearance");
    await chooseScheme(page, scheme);
    await page.goto("/#/admin/acquisition/indexers");
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    const form = page.getByRole("form", { name: "Edit indexer" });
    const limits = form.getByRole("button", { name: "Account limits", exact: true });
    const advanced = form.getByRole("button", { name: "Advanced settings", exact: true });
    await limits.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("closed.png"), animations: "disabled" });

    expect(await small(form.locator("button[aria-expanded]").filter({ hasText: /Account limits|Advanced settings/ }))).toEqual([]);
    for (const row of [limits, advanced]) {
      await expect(row).toHaveAttribute("aria-expanded", "false");
      expect(await angle(row)).toBe(0);
      // The row fills the form, and it has no box of its own.
      const box = await row.evaluate(node => ({ own: node.getBoundingClientRect().width, parent: node.parentElement!.parentElement!.clientWidth, border: getComputedStyle(node).borderTopWidth, back: getComputedStyle(node).backgroundColor }));
      expect(Math.abs(box.own - box.parent)).toBeLessThan(2);
      expect(box).toMatchObject({ border: "0px", back: "rgba(0, 0, 0, 0)" });
    }

    // A press on the empty end of the row opens it. The label does not change or move.
    const before = await labelBox(limits);
    const size = (await limits.boundingBox())!;
    await limits.click({ position: { x: size.width - 4, y: size.height / 2 } });
    await expect(limits).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => angle(limits)).toBe(90);
    expect(await labelBox(limits)).toEqual(before);
    await page.getByLabel("Search limit", { exact: true }).fill("35");
    await expect(form.getByText("0 means no limit.", { exact: true })).toHaveCount(2);
    await expect(form.getByText(/^Enter the limits that the indexer gives/)).toHaveCount(0);

    // The keyboard opens and closes the row, the focus is visible and a closed section keeps its values.
    await limits.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(limits).toBeFocused();
    expect(await limits.evaluate(node => getComputedStyle(node).outlineStyle)).toBe("solid");
    await page.screenshot({ path: test.info().outputPath("open.png"), animations: "disabled" });
    await page.keyboard.press("Enter");
    await expect(limits).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByLabel("Search limit", { exact: true })).toBeHidden();
    await page.keyboard.press("Space");
    await expect(page.getByLabel("Search limit", { exact: true })).toHaveValue("35");
    await expect(advanced).toHaveAttribute("aria-expanded", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    const motion = () => limits.locator("svg").evaluate(node => getComputedStyle(node).transitionProperty);
    expect(await motion()).toBe("transform");
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await motion()).toBe("none");
  });
}
