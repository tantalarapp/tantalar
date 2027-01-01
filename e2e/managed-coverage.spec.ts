/** Managed titles: the Missing mark in each view, the filter for what a title lacks and the sorts by it and by the added date, on a phone and a desktop. */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const poster = (hue: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300"><rect width="100%" height="100%" fill="hsl(${hue} 45% 24%)"/><circle cx="60%" cy="35%" r="22%" fill="hsl(${hue + 40} 70% 62%)"/><path d="M0 230Q100 170 200 230V300H0Z" fill="hsl(${hue + 90} 40% 40%)"/></svg>`;
const title = (id: string, name: string, more: object) => ({ id, kind: "series", title: name, year: 2005, monitored: false, acquisitionState: "unmonitored", qualityProfile: "hd", tags: [], manualFields: [],
  fileQualities: ["1080p"], videoCodecs: ["hevc"], artworkUrl: `/test-art/${id}.svg`, metadataSnapshot: { rating: 8.1, voteCount: 420, actors: ["Sam Lee"], directors: [], genres: ["Drama"] }, ...more });
const series = (aired: number, episodes: number, specials: number, files: number) => ({ localFileCount: files, missingEpisodes: { aired, episodes, specials, undated: 0 }, missingCount: episodes + specials,
  percentComplete: Math.floor((aired - episodes - specials) * 100 / aired), coverage: episodes + specials ? [...episodes ? ["missing"] : [], ...specials ? ["missing-specials"] : []] : ["complete"] });
const TITLES = [
  title("film", "Night Signal", { kind: "movie", year: 2024, monitored: true, acquisitionState: "wanted", localFileCount: 0, fileQualities: [], videoCodecs: [], missingFile: true, missingCount: 1, percentComplete: 0, coverage: ["missing"], addedAt: "2026-11-30T12:00:00.000Z" }),
  title("held", "Countryside", { kind: "movie", year: 1998, acquisitionState: "available", localFileCount: 1, missingCount: 0, percentComplete: 100, coverage: ["complete"], addedAt: "2026-09-02T12:00:00.000Z" }),
  title("soon", "The Tide Comes Back", { kind: "movie", year: 2999, monitored: true, acquisitionState: "wanted", localFileCount: 0, fileQualities: [], videoCodecs: [], addedAt: "2026-12-24T12:00:00.000Z" }),
  title("harbour", "Harbour Lights", { ...series(208, 0, 0, 208), addedAt: "2026-10-12T12:00:00.000Z" }),
  title("long", "The Extraordinary Voyages of the Northern Lighthouse Keepers and Their Distant Relations", { ...series(2400, 1104, 38, 1286), monitored: true, acquisitionState: "wanted", qualityProfile: "uhd", fileQualities: ["2160p", "1080p", "720p"], tags: ["family evening"], addedAt: "2026-12-05T12:00:00.000Z" }),
  title("extras", "Clock House", { ...series(60, 0, 3, 57) }),
];

async function open(page: Page, scheme: string, view: string) {
  const asked: URLSearchParams[] = [];
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences: { colorScheme: scheme, tokenOverrides: {}, "collection:managed-titles-grid": { view, hiddenColumns: [], density: "dense" } } } }));
  await page.route("**/test-art/*.svg", route => route.fulfill({ contentType: "image/svg+xml", body: poster(route.request().url().length * 47 % 360) }));
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => {
    const query = new URL(route.request().url()).searchParams, sort = query.get("sort") ?? "", wanted = query.get("filter_coverage");
    asked.push(query);
    const value = (item: object) => (item as Record<string, string | number | undefined>)[sort];
    const items = TITLES.filter(item => !wanted || (item as { coverage?: string[] }).coverage?.includes(wanted));
    if (sort) items.sort((a, b) => {
      const x = value(a), y = value(b);
      if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
      return (x < y ? -1 : x > y ? 1 : 0) * (query.get("desc") === "true" ? -1 : 1);
    });
    return route.fulfill({ json: { items, total: items.length, tags: [], facets: { genres: ["Drama"], acquisitionState: ["available", "unmonitored", "wanted"] } } });
  });
  await signIn(page);
  await page.goto("/#/admin/media/managed");
  const grid = page.getByTestId("managed-titles-grid");
  await expect(grid.getByText("Night Signal")).toBeVisible();
  return { grid, asked };
}

for (const scheme of ["dark", "light"]) for (const width of [390, 1440]) {
  test(`filters and sorts by what is missing and by the added date: ${scheme}, ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { grid, asked } = await open(page, scheme, "list");
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
    const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const cards = grid.getByRole("listitem");

    await grid.getByRole("button", { name: "Sort", exact: true }).click();
    await page.getByRole("menuitem", { name: "Date added" }).click();
    await expect(cards.first()).toContainText(/Added .*2026/);
    await expect(cards.first()).toContainText("The Tide Comes Back");
    // No date was recorded for the last title, so its card names none.
    await expect(cards.last()).toContainText("Clock House");
    await expect(cards.last()).not.toContainText("Added");
    await fits();
    await shot("added");
    await grid.getByRole("button", { name: "Sort by Date added, newest first" }).click();
    await expect(page.getByRole("menuitem", { name: "Oldest first" })).toBeVisible();
    await page.getByRole("menuitem", { name: "Oldest first" }).scrollIntoViewIfNeeded();
    await shot("menu");
    await page.getByRole("menuitem", { name: "% complete" }).click();
    await expect(cards.first()).toContainText("100% complete");
    await shot("percent");

    await grid.getByRole("button", { name: "Filters", exact: true }).click();
    const field = grid.getByRole("combobox", { name: "Files and episodes" }).or(grid.getByRole("textbox", { name: "Files and episodes" }));
    await field.click();
    await expect(page.getByRole("option")).toHaveText(["Missing files or episodes", "Missing specials", "Complete"]);
    await shot("filter");
    await page.getByRole("option", { name: "Missing files or episodes" }).click();
    await expect(cards).toHaveCount(2);
    expect(asked.at(-1)!.get("filter_coverage")).toBe("missing");
    await fits();
    await shot("missing");
  });
}

for (const scheme of ["dark", "light"]) for (const width of [320, 390, 1440]) {
  test(`every view says which titles lack files: ${scheme}, ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { grid } = await open(page, scheme, "list");
    // The specials of the last series do not count, and nobody knows the release of the third film.
    const marks: Record<string, string> = { "Night Signal": "Missing Yes", Countryside: "Missing No", "The Tide Comes Back": "", "Harbour Lights": "Missing No", "The Extraordinary": "Missing Yes", "Clock House": "Missing No" };
    for (const layout of ["List", "Two columns", "Small tiles", "Medium tiles", "Large tiles"]) {
      await grid.getByRole("button", { name: `${layout} layout` }).click();
      for (const [name, mark] of Object.entries(marks)) {
        const status = grid.getByRole("listitem", { name: new RegExp(`^${name}`) }).locator(".tantalar-explorer__status");
        await expect(status, `${name} in ${layout}`).toHaveText(new RegExp(`^${mark}(No|[\\d,]+) files?$`));
        // A small tile has the file count under the tag. Every other view has one line.
        expect((await status.boundingBox())!.height, `${name} in ${layout}`).toBe(layout === "Small tiles" ? 44 : 22);
        const tag = status.locator(".tantalar-metadata-tag");
        await expect(tag).toHaveCount(mark ? 1 : 0);
        if (mark) expect(await tag.getAttribute("data-tone"), `${name} in ${layout}`).toBe(mark.endsWith("Yes") ? "warning" : null);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath(`${layout.replace(" ", "-").toLowerCase()}.png`), fullPage: true, animations: "disabled" });
    }
    await grid.getByRole("button", { name: "Details layout" }).click();
    const header = grid.getByRole("columnheader", { name: /^Missing/ });
    await expect(header.locator("xpath=preceding-sibling::th[1]")).toContainText("Title");
    // The full heading fits inside the page margins before any sideways scroll.
    const box = (await header.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width - 20);
    for (const [name, mark] of Object.entries(marks)) await expect(grid.getByRole("row", { name: new RegExp(`^${name}`) }).getByRole("cell").nth(2)).toHaveText(mark.replace("Missing ", "") || "—");
    await page.screenshot({ path: test.info().outputPath("details.png"), animations: "disabled" });
  });
}

for (const scheme of ["dark", "light"]) {
  test(`the details table says what is missing, and its headers sort by the numbers: ${scheme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { grid, asked } = await open(page, scheme, "details");
    const header = grid.getByRole("columnheader", { name: /^Missing/ });
    await header.click();
    await expect(header).toHaveAttribute("aria-sort", "descending");
    await expect.poll(() => `${asked.at(-1)!.get("sort")} ${asked.at(-1)!.get("desc")}`).toBe("missingCount true");
    await expect(grid.getByRole("row").nth(1)).toContainText("RelationsYesSeries");
    await expect(grid.getByRole("row").nth(1)).toContainText("52%");
    await page.screenshot({ path: test.info().outputPath("details-start.png"), animations: "disabled" });
    await grid.getByRole("columnheader", { name: /^Date added/ }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("details.png"), animations: "disabled" });
  });
}
