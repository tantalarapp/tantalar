import { expect, test } from "@playwright/test";
import { fillSafely, signIn } from "./helpers";

const current = { version: "0.10.2-alpha.20300102.1234", label: "0.10.2 alpha.20300102.1234", channel: "alpha" };
const newer = { version: "0.10.2-alpha.20300109.1250", label: "0.10.2 alpha.20300109.1250" };

test.setTimeout(120_000);

for (const scheme of ["dark", "light"] as const) test(`the header keeps search visible and hides the version on phones (${scheme})`, async ({ page }, info) => {
  await page.route("**/api/v1/version", route => route.fulfill({ json: current }));
  await page.route("**/api/v1/system/updates", route => route.fulfill({ json: {
    current, install: "docker", check: { enabled: true, lastCheckedAt: "2030-01-10T10:00:00Z", error: null },
    available: { ...newer, publishedAt: "2030-01-09T10:00:00Z", notesUrl: "https://example.test/notes", installBlocked: null, notes: [] },
    active: { streams: 0, downloads: 0 }, progress: null, lastResult: null,
  } }));
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET"
    ? route.fulfill({ json: { preferences: { colorScheme: scheme } } })
    : route.fulfill({ json: { saved: true } }));
  // A running job makes the activity button its widest.
  let running = false;
  await page.route("**/api/v1/jobs/runs?**", route => route.fulfill({ json: running ? { runs: [{
    id: "run", jobKey: "core::maintenance", name: "Maintenance", state: "running", trigger: "manual", startedAt: new Date().toISOString(),
  }], total: 1 } : { runs: [], total: 0 } }));
  await signIn(page);

  const header = page.locator(".tantalar-shell-header");
  const version = header.locator(".tantalar-version:not(a)");
  const update = header.getByRole("link", { name: "Update available" });
  const open = page.getByRole("button", { name: "Search titles and settings" });
  const field = page.getByRole("combobox", { name: "Search titles and settings" });
  for (running of [false, true]) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/admin/jobs");
    await page.reload();
    for (const width of [1440, 1024, 820, 768, 767, 600, 430, 390, 360, 320, 769]) {
      await page.setViewportSize({ width, height: 844 });
      const phone = width < 768;
      const control = phone ? open : field;
      await expect(control).toBeVisible();
      await page.screenshot({ path: info.outputPath(`${width}-${scheme}${running ? "-running" : ""}.png`), animations: "disabled" });
      await expect.soft(version, `version at ${width}`).toBeVisible({ visible: width > 768 });
      await expect.soft(header.locator(".tantalar-activity__trigger")).toHaveCSS("border-top-width", "0px");
      // The number at the end tells two alpha builds apart, so a narrow header keeps it.
      await expect.soft(version).toHaveText(width < 992 ? "0.10.2 · 1234" : current.label);
      await expect.soft(version).toHaveAttribute("data-version", current.version);
      await expect.soft(update).toBeVisible({ visible: width > 768 });
      if (phone) await expect.soft(control, `search text at ${width}`).toHaveText("Search");
      else expect.soft(await field.evaluate((input: HTMLInputElement) => {
        const style = getComputedStyle(input), text = document.createElement("canvas").getContext("2d")!;
        text.font = style.font;
        return input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - text.measureText(input.placeholder).width;
      }), `search text at ${width}`).toBeGreaterThanOrEqual(0);
      // Nothing is cut, and no two parts of the header share the same space.
      const faults = await header.evaluate(element => {
        const parts = [...element.querySelectorAll<HTMLElement>(".mantine-Burger-root, .tantalar-brand, .tantalar-control-search, .tantalar-activity__trigger, .tantalar-surface-switch")]
          .filter(part => part.checkVisibility()).map(part => ({ name: part.className, box: part.getBoundingClientRect() }));
        const cut = [...element.querySelectorAll<HTMLElement>(".tantalar-version, .tantalar-global-search__open span")]
          .filter(part => part.checkVisibility() && part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).display !== "inline").map(part => `cut ${part.className}`);
        return [...cut, ...parts.flatMap(({ name, box }, index) => [
          ...(box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > 64 ? [`outside ${name}`] : []),
          ...(index && box.left < parts[index - 1]!.box.right ? [`overlap ${name}`] : []),
        ])];
      });
      expect.soft(faults, `header at ${width}`).toEqual([]);
      const box = (await control.boundingBox())!;
      if (phone) {
        expect.soft(box.width, `field width at ${width}`).toBeGreaterThanOrEqual(80);
        expect.soft(box.height).toBeGreaterThanOrEqual(44);
      }
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    }
  }

  // The field has the focus before the tap ends, so a phone opens its keyboard.
  await page.setViewportSize({ width: 390, height: 844 });
  const top = (await open.boundingBox())!.y;
  expect(await open.evaluate((button: HTMLElement) => { button.click(); return document.activeElement?.getAttribute("role"); })).toBe("combobox");
  expect((await field.boundingBox())!.y).toBeCloseTo(top, 0);
  await fillSafely(field, "theme settings");
  await expect(page.getByRole("option", { name: /Appearance/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath(`results-390-${scheme}.png`), animations: "disabled" });
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(open).toBeVisible();
  await expect(version).toBeHidden();
});
