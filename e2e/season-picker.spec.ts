import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

for (const scheme of ["dark", "light"]) {
  for (const count of [8, 48]) {
    test(`selecting from ${count} seasons in ${scheme} mode`, async ({ page }) => {
      const episodes = Array.from({ length: count }, (_, n) =>
        Array.from({ length: 10 }, (_, i) => ({
          fileId: `s${n + 1}e${i + 1}`, itemKey: `series/${n}/${i}`, kind: "series", libraryId: "lib-main",
          title: "North Harbour", year: 2020, seasonNumber: n + 1, episodeNumber: i + 1, watched: i < 2,
          episode: { episodeKey: `S${n + 1}E${i + 1}`, title: ["At first light", "The harbour master", "A change of tide"][i] ?? `Episode ${i + 1}`, runtimeMinutes: 45 },
        }))).flat();
      await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme } } }));
      await page.route(url => url.pathname === "/api/v1/library", route => {
        const query = new URL(route.request().url()).searchParams;
        const items = query.has("seriesOf") ? episodes : [episodes[0]];
        return route.fulfill({ json: { items, total: items.length, collections: [], continueWatching: [], shelves: [] } });
      });
      await signIn(page);
      await page.goto("/#/title/s1e1");
      const picker = page.getByRole("combobox", { name: "Season" });
      await expect(picker).toHaveValue("Season 1");
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 850 });
        await expect(page.locator("html")).toHaveAttribute("data-mantine-color-scheme", scheme);
        await picker.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top - 120));
        await picker.click();
        await expect(page.getByRole("option")).toHaveCount(count);
        await expect(picker).toHaveAttribute("aria-expanded", "true");
        const capture = async (label: string) => {
          expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
          if (process.env.SHOTS) await page.screenshot({path: test.info().outputPath(`${width}-${label}.png`),animations:"disabled"});
        };
        await capture("open");
        await picker.press("Escape");
        await expect(page.getByRole("listbox")).toBeHidden();
        await expect(picker).toHaveAttribute("aria-expanded", "false");
        await picker.click();
        const target = width === 1440 ? count : 1;
        await page.getByRole("option", { name: `Season ${target}`, exact: true }).click();
        await expect(picker).toHaveValue(`Season ${target}`);
        await expect(page.getByRole("button", { name: `Play S${target}E1 At first light` })).toBeVisible();
        await capture("selected");
      }
      await picker.press("ArrowDown");
      await picker.press("ArrowDown");
      await expect(picker).toHaveAttribute("aria-expanded", "true");
      const focus = page.getByRole("option", { name: "Season 2", exact: true });
      await expect(focus).toHaveAttribute("data-combobox-selected", "true");
      if (process.env.SHOTS) await page.screenshot({ path: test.info().outputPath("keyboard.png"), animations: "disabled" });
      const selected = page.getByRole("option", { name: "Season 1", exact: true });
      const fill = await selected.evaluate(el => getComputedStyle(el).backgroundColor);
      await expect(focus).not.toHaveCSS("background-color", fill);
      await expect(focus).toHaveCSS("outline-style", "solid");
      await picker.press("Enter");
      await expect(picker).toHaveValue("Season 2");
    });
  }
}
