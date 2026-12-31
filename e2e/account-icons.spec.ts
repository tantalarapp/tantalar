import { expect } from "@playwright/test";
import { signIn, test } from "./helpers";

for (const scheme of ["dark", "light"]) {
  test(`Media account buttons align in ${scheme} mode`, async ({ page }) => {
    await page.route("**/api/v1/users/*/ui-preferences", route =>
      route.fulfill({ json: { preferences: { colorScheme: scheme } } }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page);
    const card = page.locator(".tantalar-media .tantalar-account-footer");
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      if (width === 390) await page.getByRole("button", { name: "Navigation menu" }).click();
      await expect(card).toBeInViewport({ ratio: 1 });
      await expect(card.locator(".tantalar-mode-toggle")).toHaveAttribute("data-scheme", scheme);
      await card.screenshot({path: test.info().outputPath(`account-${width}.png`), animations: "disabled"});
      const metrics = await card.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const buttons = Array.from(element.querySelectorAll<HTMLButtonElement>(":scope > button")).slice(1);
        const [theme, bell, exit] = buttons.map(button => button.querySelector(".tantalar-mode-toggle__icons, svg")!.getBoundingClientRect());
        return {
          left: theme!.left - bounds.left, right: bounds.right - exit!.right,
          offset: (bell!.left + bell!.right - bounds.left - bounds.right) / 2,
          minWidth: Math.min(...buttons.map(button => button.offsetWidth)),
          minHeight: Math.min(...buttons.map(button => button.offsetHeight)),
        };
      });
      expect.soft(metrics.minHeight).toBeGreaterThanOrEqual(40);
      expect.soft(metrics.minWidth).toBeGreaterThanOrEqual(width >= 768 ? 36 : 44);
      if (width !== 390) {
        expect.soft(Math.abs(metrics.left - metrics.right)).toBeLessThan(1);
        expect.soft(Math.abs(metrics.offset)).toBeLessThan(1);
      }
    }
  });
}
