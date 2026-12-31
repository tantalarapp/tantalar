/**
 * The checkbox on a poster: quiet until the card has the mouse or the keyboard, and always there on touch.
 * Each test saves pictures in its output folder.
 */
import { devices, expect, test, type Locator, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const POSTERS = {
  white: '<rect width="200" height="300" fill="#fff"/>',
  black: '<rect width="200" height="300" fill="#050505"/>',
  busy: '<rect width="200" height="300" fill="#29b6f6"/><g fill="#ffd90f" stroke="#111" stroke-width="3"><circle cx="24" cy="22" r="17"/><circle cx="70" cy="60" r="26"/><circle cx="150" cy="120" r="50"/></g><path d="M0 40L60 0" stroke="#e53935" stroke-width="9"/>',
  lime: '<rect width="200" height="300" fill="#c4f000"/>',
};
const TITLES = ["White Harbour", "Night Signal", "The Bright Street", "Green Field"];
const items = Object.keys(POSTERS).map((name, index) => ({
  id: name, kind: "movie", title: TITLES[index], year: 2020 + index, artworkUrl: `/test-posters/${name}.svg`, monitored: index % 2 === 0, monitorMode: "all",
  destinationLibraryId: "lib-movies", qualityProfile: "hd", tags: [], localFileCount: 1, qualities: ["1080p"], videoCodecs: ["h264"],
}));

async function prepare(page: Page, scheme = "dark") {
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  await page.route("**/test-posters/*.svg", route => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300">${POSTERS[/(\w+)\.svg/.exec(route.request().url())![1] as keyof typeof POSTERS]}</svg>` }));
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => route.fulfill({ json: { items, total: items.length, tags: [], facets: {} } }));
  await signIn(page);
  await page.goto("/#/admin/media/managed");
  return page.getByTestId("managed-titles-grid");
}
const card = (grid: Locator, index: number) => grid.getByRole("listitem").nth(index);
const area = (grid: Locator, index: number) => card(grid, index).locator(".tantalar-explorer__select");
const box = (grid: Locator, index: number) => card(grid, index).getByRole("checkbox");
const shown = (grid: Locator) => grid.locator(".tantalar-explorer__artwork > .tantalar-explorer__select").evaluateAll(all => all.map(node => Number(getComputedStyle(node).opacity)));
const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
/** Where the first poster is inside the grid, so a scroll of the page does not count as a shift. */
const place = (grid: Locator) => grid.evaluate(node => {
  const [outer, art] = [node, node.querySelector(".tantalar-movie-artwork")!].map(part => part.getBoundingClientRect());
  return [art!.left - outer!.left, art!.top - outer!.top, art!.width, art!.height].map(Math.round);
});
const drawer = (page: Page) => page.getByRole("dialog");

for (const scheme of ["dark", "light"]) {
  test(`with a mouse the box waits for hover, the keyboard or a selection: ${scheme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const grid = await prepare(page, scheme);
    for (const layout of ["List", "Small tiles", "Large tiles"]) {
      await grid.getByRole("button", { name: `${layout} layout` }).click();
      await page.mouse.move(0, 0);
      await expect.poll(() => shown(grid)).toEqual([0, 0, 0, 0]);
      const before = await place(grid);
      await picture(page, `${layout}-rest`);

      await card(grid, 0).hover();
      await expect.poll(() => shown(grid)).toEqual([1, 0, 0, 0]);
      await picture(page, `${layout}-hover`);

      // The corner around the box ticks it and does not open the card.
      await area(grid, 0).click({ position: { x: 2, y: 2 } });
      await expect(box(grid, 0)).toBeChecked();
      await expect(drawer(page)).toHaveCount(0);
      await page.mouse.move(0, 0);
      await expect.poll(() => shown(grid)).toEqual([1, 1, 1, 1]);
      expect(await place(grid)).toEqual(before);

      // Shift and a click on the corner still select the range.
      await area(grid, 3).click({ position: { x: 3, y: 3 }, modifiers: ["Shift"] });
      for (const index of [0, 1, 2, 3]) await expect(box(grid, index)).toBeChecked();
      await page.mouse.move(0, 0);
      await picture(page, `${layout}-checked`);
      await grid.getByRole("button", { name: "Clear selection" }).click();
      await page.mouse.move(0, 0);
      await expect.poll(() => shown(grid)).toEqual([0, 0, 0, 0]);
    }

    // The keyboard: the card, then its box.
    await grid.getByRole("button", { name: "List layout" }).click();
    await grid.getByRole("checkbox", { name: "Select all rows on this page" }).focus();
    await page.keyboard.press("Tab");
    await expect(card(grid, 0)).toBeFocused();
    await expect.poll(() => shown(grid)).toEqual([1, 0, 0, 0]);
    await page.keyboard.press("Tab");
    await expect(box(grid, 0)).toBeFocused();
    expect(await box(grid, 0).evaluate(node => getComputedStyle(node).outlineStyle)).toBe("solid");
    await picture(page, "focus");
    await page.keyboard.press("Space");
    await expect(box(grid, 0)).toBeChecked();
    await picture(page, "focus-checked");
    await page.keyboard.press("Space");

    // The rest of the poster still opens the title.
    await card(grid, 1).locator(".tantalar-explorer__artwork").click();
    await expect(drawer(page)).toBeVisible();
  });
}

test("a mouse device that also has touch always shows the box", async ({ playwright, baseURL }) => {
  // The mouse is the main pointer (fine, hover) and a touch screen is available too.
  const browser = await playwright.chromium.launch({ args: ["--blink-settings=availablePointerTypes=6,primaryPointerType=4,availableHoverTypes=3,primaryHoverType=2"] });
  try {
    const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
    const grid = await prepare(page);
    await expect(card(grid, 3)).toBeVisible();
    expect(await page.evaluate(() => ["(hover: hover) and (pointer: fine)", "(any-pointer: coarse)"].map(query => matchMedia(query).matches))).toEqual([true, true]);
    expect(await shown(grid)).toEqual([1, 1, 1, 1]);
    expect(await area(grid, 0).boundingBox()).toMatchObject({ width: 44, height: 44 });
    await picture(page, "hybrid");
  } finally {
    await browser.close();
  }
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
  test.use({ ...phone, viewport: { width: 390, height: 844 } });
  test("the box is always there, with a large tap area", async ({ page }) => {
    const grid = await prepare(page);
    for (const layout of ["List", "Small tiles", "Medium tiles", "Two columns"]) {
      await grid.getByRole("button", { name: `${layout} layout` }).tap();
      await expect(card(grid, 3)).toBeVisible();
      expect(await shown(grid)).toEqual([1, 1, 1, 1]);
      expect(await area(grid, 0).boundingBox()).toMatchObject({ width: 44, height: 44 });
      await grid.scrollIntoViewIfNeeded();
      await picture(page, `phone-${layout}-rest`);
      await area(grid, 2).tap({ position: { x: 41, y: 41 } });
      await expect(box(grid, 2)).toBeChecked();
      await expect(drawer(page)).toHaveCount(0);
      // The browser's own tap flash fades first, so the picture shows the real colours.
      await page.waitForTimeout(500);
      await picture(page, `phone-${layout}-checked`);
      await area(grid, 2).tap({ position: { x: 3, y: 3 } });
      await expect(box(grid, 2)).not.toBeChecked();
    }
    await card(grid, 1).locator(".tantalar-explorer__artwork").tap({ position: { x: 60, y: 80 } });
    await expect(drawer(page)).toBeVisible();
  });
});

test("table rows keep their checkbox", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const grid = await prepare(page);
  await grid.getByRole("button", { name: "Details layout" }).click();
  await page.mouse.move(0, 0);
  const inTable = grid.locator("tbody .tantalar-explorer__check");
  await expect(inTable).toHaveCount(4);
  await expect(inTable.first()).toBeVisible();
  await expect(grid.locator(".tantalar-explorer__select")).toHaveCount(0);
  await picture(page, "table");
});
