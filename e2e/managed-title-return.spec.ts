/** The way back from a managed title to its place in the Managed titles list. */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const NAMES = ["Harbour Lights", "Clock House", "Night Signal", "The Extraordinary Voyages of the Northern Lighthouse Keepers", "Countryside", "Paper Boats"];
const TITLES = Array.from({ length: 180 }, (_, index) => {
  const kind = index % 3 ? "series" : "movie";
  const place = String(index + 1).padStart(3, "0");
  return {
    id: `title-${place}`, kind, title: `${NAMES[index % NAMES.length]} ${place}`, year: 1960 + (index * 7) % 60, monitored: true, acquisitionState: "wanted",
    qualityProfile: "hd", localFileCount: index % 5, fileQualities: index % 5 ? ["1080p"] : [], tags: index % 2 ? ["weekend"] : [], manualFields: [], artworkUrl: `/test-art/${index}.svg`,
    overview: "Two keepers find a radio that answers from the wrong year.",
    metadataSnapshot: { kind, rating: 7.4, voteCount: 420, actors: [], directors: [], genres: ["Drama"], runtimeMinutes: 48, releaseDate: "2019-04-02" },
  };
});
const svg = (hue: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300"><rect width="100%" height="100%" fill="hsl(${hue} 45% 26%)"/><circle cx="120" cy="105" r="48" fill="hsl(${hue + 30} 60% 58%)"/></svg>`;

async function prepare(page: Page, scheme = "dark") {
  let preferences: Record<string, unknown> = { colorScheme: scheme, tokenOverrides: {} };
  await page.route("**/api/v1/users/*/ui-preferences", route => {
    if (route.request().method() !== "GET") preferences = { ...preferences, ...(route.request().postDataJSON() as { preferences?: object }).preferences };
    return route.fulfill({ json: { saved: true, preferences } });
  });
  await page.route("**/test-art/*.svg", route => route.fulfill({ contentType: "image/svg+xml", body: svg(Number(/(\d+)\.svg/.exec(route.request().url())![1]) * 37 % 360) }));
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => {
    const query = new URL(route.request().url()).searchParams;
    const search = (query.get("search") ?? "").toLowerCase();
    const sort = query.get("sort") as "title" | "year" | "";
    const size = Number(query.get("pageSize") ?? 25);
    const from = (Number(query.get("page") ?? 1) - 1) * size;
    const found = TITLES.filter(item => item.title.toLowerCase().includes(search)
      && (!query.get("filter_kind") || item.kind === query.get("filter_kind")) && (!query.get("filter_tags") || item.tags.includes(query.get("filter_tags")!)));
    if (sort) found.sort((a, b) => (a[sort] < b[sort] ? -1 : a[sort] > b[sort] ? 1 : 0) * (query.get("desc") === "true" ? -1 : 1));
    return route.fulfill({ json: { items: found.slice(from, from + size), total: found.length, tags: ["weekend"], facets: {} } });
  });
  await page.route(/\/api\/v1\/acquisition\/managed\/(movie|series)\/title-\d+\/summary$/, route => {
    const id = /title-\d+/.exec(route.request().url())![0];
    return route.fulfill({ json: { item: TITLES.find(item => item.id === id), fileVersions: { default: 1 }, episodeBacklog: { aired: 0, missing: 0 } } });
  });
  await signIn(page);
}

const grid = (page: Page) => page.getByTestId("managed-titles-grid");
const back = (page: Page) => page.getByRole("link", { name: "Back to list" });
/** The numbers of the titles on the page, in order. */
const shown = (page: Page) => grid(page).getByRole("listitem").evaluateAll(cards => cards.map(card => /\d{3}/.exec(card.getAttribute("aria-label")!)![0]));

/** Search, two filters, a sort, a layout, a page size and the second page. Returns the card that the person opens. */
async function arrange(page: Page) {
  await page.goto("/#/admin/media/managed");
  await expect(grid(page).getByRole("listitem")).toHaveCount(25);
  await grid(page).getByRole("button", { name: "Two columns layout" }).click();
  await grid(page).getByRole("button", { name: "Sort", exact: true }).click();
  await page.getByRole("menuitem", { name: "Year" }).click();
  await grid(page).getByRole("button", { name: /^Sort by Year/ }).click();
  await page.getByRole("menuitem", { name: "Descending" }).click();
  await grid(page).getByRole("button", { name: /Filters/ }).click();
  await grid(page).getByRole("textbox", { name: "Types" }).click();
  await page.getByRole("option", { name: "Series" }).click();
  await grid(page).getByRole("textbox", { name: "Filter managed titles" }).fill("e");
  await grid(page).getByRole("combobox", { name: "Rows per page" }).selectOption("50");
  await grid(page).getByRole("button", { name: "Next", exact: true }).click();
  await expect(grid(page).getByText("51–90 of 90")).toBeVisible();
  await expect(grid(page).getByRole("listitem")).toHaveCount(40);
  const card = grid(page).getByRole("listitem").nth(26);
  await card.evaluate(node => window.scrollTo(0, node.getBoundingClientRect().top + scrollY - 300));
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(500);
  return { card, name: (await card.getAttribute("aria-label"))!, order: await shown(page), top: (await card.boundingBox())!.y };
}

async function expectPlace(page: Page, { name, order, top }: { name: string; order: string[]; top: number }) {
  await expect(grid(page).getByText("51–90 of 90")).toBeVisible();
  await expect(grid(page).getByRole("textbox", { name: "Filter managed titles" })).toHaveValue("e");
  await expect(grid(page).getByRole("group", { name: "Active filters" }).or(grid(page).locator("[aria-label='Active filters']")).first()).toContainText("Series");
  await expect(grid(page).getByRole("button", { name: "Sort by Year, descending" })).toBeVisible();
  await expect(grid(page)).toHaveAttribute("data-view", "columns");
  expect(await shown(page)).toEqual(order);
  await expect(grid(page).getByRole("listitem", { name, exact: true })).toBeFocused();
  await expect.poll(async () => Math.abs((await grid(page).getByRole("listitem", { name, exact: true }).boundingBox())!.y - top)).toBeLessThan(3);
}

for (const width of [390, 1440]) {
  test(`Back to list returns to the same place: ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await prepare(page);
    const place = await arrange(page);
    await place.card.getByRole("link", { name: /^Edit/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: place.name.replace(", show details", "") })).toBeVisible();
    // The page of the title starts at its top, where the way back is.
    await expect(back(page)).toBeInViewport();
    await back(page).click();
    await expectPlace(page, place);

    // The Back button of the browser returns to the same place, also after a reload of the title.
    await place.card.getByRole("link", { name: /^Edit/ }).click();
    await expect(back(page)).toBeVisible();
    await page.reload();
    await expect(back(page)).toBeVisible();
    await page.goBack();
    await expectPlace(page, place);

    // The quick panel and the release search lead back too. The open panel makes the list narrower and moves the title.
    await place.card.click({ position: { x: 4, y: 4 } });
    await page.getByRole("link", { name: "Edit title" }).click();
    await page.getByRole("link", { name: "Search releases" }).click();
    await expect(page).toHaveURL(/media\/releases/);
    await back(page).click();
    await expectPlace(page, place);

    // The list is fresh when the person opens it in another way.
    await page.goto("/#/admin/media/discover");
    await expect(grid(page)).toHaveCount(0);
    await page.goto("/#/admin/media/managed");
    await expect(grid(page).getByRole("listitem")).toHaveCount(25);
    await expect(grid(page).getByRole("textbox", { name: "Filter managed titles" })).toHaveValue("");
  });
}

test("a direct link leads to the start of the list", async ({ page }) => {
  await prepare(page);
  await page.goto("/#/admin/media/managed/series/title-080?section=monitoring");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("080");
  await back(page).click();
  await expect(grid(page).getByRole("listitem")).toHaveCount(25);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
});

for (const scheme of ["dark", "light"]) {
  test(`unsaved edits stay until the person discards them: ${scheme}`, async ({ page }) => {
    await prepare(page, scheme);
    await page.setViewportSize({ width: 390, height: 844 });
    const place = await arrange(page);
    await place.card.getByRole("link", { name: /^Edit/ }).click();
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      const box = (await back(page).boundingBox())!;
      expect(box.height, `at ${width}`).toBeGreaterThanOrEqual(36);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: test.info().outputPath(`title-${scheme}-${width}.png`), animations: "disabled" });
    }
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Harbour Lights, restored");
    await back(page).click();
    const dialog = page.getByRole("dialog", { name: "Discard unsaved changes?" });
    await expect(dialog.getByRole("button", { name: "Keep editing" })).toBeFocused();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.screenshot({ path: test.info().outputPath(`question-${scheme}-${width}.png`), animations: "disabled" });
    }
    await dialog.getByRole("button", { name: "Keep editing" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Harbour Lights, restored");
    await page.setViewportSize({ width: 390, height: 844 });
    await back(page).click();
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect(grid(page).getByRole("listitem", { name: place.name, exact: true })).toBeFocused();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.screenshot({ path: test.info().outputPath(`list-${scheme}-${width}.png`), animations: "disabled" });
    }
  });
}
