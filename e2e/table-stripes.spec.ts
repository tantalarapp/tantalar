/**
 * Rows of every table: a quiet fill on every second row, and no lines. Hover, selection and sticky cells stay clear.
 * Each test saves pictures in its output folder.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { signIn } from "./helpers";
import { serveTitleLists } from "./managed-title";

const VIEWS = [["dark", 1440], ["light", 1440], ["dark", 390], ["light", 390]] as const;
const GB = 1024 ** 3;
const LIBRARIES = [
  { id: "lib-movies", name: "Movies", rootPath: "/media/Movies", kind: "movie", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "lib-tv", name: "TV Shows", rootPath: "/media/TV", kind: "series", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" },
];
const episodes = Array.from({ length: 40 }, (_, index) => ({ episodeKey: `S01E${String(index + 1).padStart(2, "0")}`, title: `The keeper returns ${index + 1}`, airDate: "2020-01-01" }));
const series = {
  item: { id: "series-harbour", kind: "series", title: "Harbour Lights", year: 2010, monitored: true, monitorMode: "future", destinationLibraryId: "lib-tv", qualityProfile: "hd", manualFields: [], episodes },
  files: episodes.map(({ episodeKey }, index) => ({ fileId: `file-${index}`, libraryId: "lib-tv", itemKey: `series-harbour:${episodeKey}`, quality: ["578p", "1080p", "720p"][index % 3], versionId: "default",
    path: `/media/TV/Harbour Lights/Harbour Lights - ${episodeKey} - The keeper returns.mkv`, ...(index % 4 ? { videoCodec: index % 2 ? "hevc" : "h264" } : {}) })),
};
const loose = Array.from({ length: 12 }, (_, index) => ({ fileId: `loose-${index}`, libraryId: "lib-movies", itemKey: `local:${index}`, path: `/media/Movies/The Last Observatory ${index + 1} (2026).mkv`, quality: index % 2 ? "1080p" : "720p", videoCodec: "hevc", matched: false, importedAt: "2026-12-01T10:00:00.000Z" }));
const movies = Array.from({ length: 150 }, (_, index) => ({ id: `movie-${index}`, fileId: `movie-${index}`, itemKey: `movie-${index}`, libraryId: "lib-movies", title: `Observatory ${String(index + 1).padStart(3, "0")}`, kind: "movie", year: 2026, monitored: false, localFileCount: 1, tags: [], metadataSnapshot: { rating: 7.5, genres: ["Drama"] } }));
const profile = { name: "HD", preferredQualities: ["1080p", "720p"], upgradeAllowed: true, cutoff: "1080p", preferProperRepack: true };
const profiles = [["default", "Default"], ["p-4k", "4K copy"], ["p-small", "Small copy for travel"]].map(([id, name]) => ({ id, name, qualityProfile: profile, ...(id === "p-4k" ? { destinationLibraryId: "lib-movies" } : {}) }));
const usage = {
  today: "2026-12-16", timeZone: "Europe/London",
  days: Array.from({ length: 6 }, (_, index) => ({ date: `2026-12-${15 - index}`, totalBytes: (14 - index) * GB, providers: { "u|primary": (12 - index) * GB, "t|peers": 2 * GB } })),
  providers: [{ id: "u|primary", kind: "usenet", name: "Example News", totalBytes: 57 * GB }, { id: "t|peers", kind: "torrent", name: "Torrent peers", totalBytes: 12 * GB }], totalBytes: 69 * GB,
};

async function prepare(page: Page, scheme: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  const preferences: Record<string, unknown> = { colorScheme: scheme, tokenOverrides: {} };
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences } }));
  const serve = (path: string, json: unknown) => page.route(url => url.pathname === `/api/v1/${path}`, route => route.fulfill({ json }));
  await serve("libraries", { libraries: LIBRARIES });
  await serve("catalog/page", { items: loose, page: 1, pageSize: 25, total: loose.length, totalPages: 1 });
  await serve("version-profiles", { items: profiles, profiles, total: profiles.length, facets: {} });
  await serve("downloads/usage", usage);
  await page.route(/\/api\/v1\/library(\?|$)/, route => {
    const query = new URL(route.request().url()).searchParams, size = Number(query.get("pageSize") ?? 60), start = (Number(query.get("page") ?? 1) - 1) * size;
    return route.fulfill({ json: { items: movies.slice(start, start + size), total: movies.length, facets: {}, tags: [], collections: [], continueWatching: [] } });
  });
  await serveTitleLists(page, () => series);
  await signIn(page);
}

/** The fill of each row, and the count of lines on the rows and their cells. */
const look = (rows: Locator) => rows.evaluateAll(all => ({
  fills: all.map(row => getComputedStyle(row).backgroundColor),
  lines: all.flatMap(row => [row, ...row.querySelectorAll(":scope > :is(td, th)")]).filter(node => { const style = getComputedStyle(node); return parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth) > 0; }).length,
}));
const CLEAR = "rgba(0, 0, 0, 0)";
/** No lines, and each row has another fill than the row above it. `first` says if the first row has the stripe. */
async function expectStripes(page: Page, rows: Locator, first = true) {
  await expect(rows.nth(1)).toBeVisible();
  await page.mouse.move(0, 0);
  const { fills, lines } = await look(rows);
  expect(lines).toBe(0);
  expect(fills.map(fill => fill !== CLEAR)).toEqual(fills.map((_, index) => (index % 2 === 0) === first));
}
const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });

for (const [scheme, width] of VIEWS) {
  test(`file and quality tables have stripes and no lines: ${scheme} ${width}`, async ({ page }) => {
    await prepare(page, scheme, width);

    await page.goto("/#/admin/media/managed/series/series-harbour?section=files");
    const files = page.getByTestId("series-episodes-grid");
    await files.getByRole("button", { name: "Details layout" }).click();
    await expectStripes(page, files.locator("tbody > tr:not(.tantalar-grid-detail)"));
    await picture(page, "files");

    await page.goto("/#/admin/media/matching");
    const local = page.getByTestId("local-files-grid");
    await local.getByRole("button", { name: "Details layout" }).click();
    await expectStripes(page, local.locator("tbody > tr"));
    await local.locator("tbody > tr").nth(1).hover();
    await picture(page, "matching");

    await page.goto("/#/admin/acquisition/quality");
    await page.getByRole("tab", { name: "Profiles", exact: true }).click();
    await expectStripes(page, page.getByRole("table", { name: "Quality profiles" }).locator("tbody > tr"));
    await picture(page, "quality-profiles");
    await page.getByRole("tab", { name: "Quality definitions", exact: true }).click();
    await expectStripes(page, page.getByRole("table", { name: "Movie size preview" }).locator("tbody > tr"));
    await picture(page, "quality-sizes");
    await expectStripes(page, page.locator(".quality-size-definitions").first().locator(".quality-size-row"));
    await page.locator(".quality-size-definitions").first().scrollIntoViewIfNeeded();
    await picture(page, "quality-ranges");

  });

  test(`other tables have stripes and no lines: ${scheme} ${width}`, async ({ page }) => {
    await prepare(page, scheme, width);

    await page.goto("/#/admin/acquisition/versions");
    await expectStripes(page, page.getByTestId("version-profiles-table").locator("tbody > tr"));
    await picture(page, "versions");

    await page.goto("/#/admin/acquisition/downloads");
    await page.locator(".tantalar-download-usage__toggle").click();
    const days = page.getByRole("region", { name: "Usage by day and provider" });
    await expectStripes(page, days.locator("tbody > tr"));
    await days.scrollIntoViewIfNeeded();
    await picture(page, "usage");

    await page.goto("/#/admin/system/health");
    const health = page.getByTestId("system-health-dashboard");
    await health.getByRole("button", { name: "Advanced diagnostics", exact: true }).click();
    await expectStripes(page, health.getByRole("table", { name: "Advanced diagnostics" }).locator(".health-table__row"), false);
    await picture(page, "health");

    await page.goto("/#/movies");
    const media = page.getByTestId("catalog-movie-grid");
    await media.getByRole("button", { name: "List layout" }).click();
    await expectStripes(page, media.getByRole("listitem"));
    await picture(page, "media-list");
    await media.getByRole("button", { name: "Details layout" }).click();
    await expectStripes(page, media.locator("tbody > tr:not(.tantalar-grid-detail)"));
    await picture(page, "media-details");
  });
}

test("a hovered row is stronger than its stripe, and its sticky cell and folded line follow it", async ({ page }) => {
  await prepare(page, "light", 390);
  await page.goto("/#/admin/media/matching");
  const local = page.getByTestId("local-files-grid");
  await local.getByRole("button", { name: "Details layout" }).click();
  const row = local.locator("tbody > tr").first();
  const [fill, sticky] = [() => row.evaluate(node => getComputedStyle(node).backgroundColor), () => row.locator("[data-action]").evaluate(node => getComputedStyle(node).backgroundImage)];
  await expectStripes(page, local.locator("tbody > tr"));
  const [quiet, quietSticky] = [await fill(), await sticky()];
  expect(quietSticky).toContain(quiet);
  await row.hover();
  await expect.poll(fill).not.toBe(quiet);
  expect(await sticky()).toContain(await fill());

  await page.goto("/#/admin/media/libraries");
  const libraries = page.getByTestId("libraries-grid");
  await libraries.getByRole("button", { name: "Details layout" }).click();
  const [main, detail] = [libraries.locator("tbody > tr[data-has-detail]").first(), libraries.locator(".tantalar-grid-detail").first()];
  const pair = async () => (await look(libraries.locator("tbody > tr"))).fills.slice(0, 2);
  await expect(detail).toBeVisible();
  expect(new Set(await pair()).size).toBe(1);
  const before = (await pair())[0];
  for (const part of [main, detail]) {
    await part.hover({ position: { x: 4, y: 4 } });
    await expect.poll(async () => { const [a, b] = await pair(); return a === b && a !== before; }).toBe(true);
  }
  await picture(page, "folded-hover");
});

test("a movie keeps its stripe while rows load and leave above it", async ({ page }) => {
  await prepare(page, "dark", 1440);
  await page.goto("/#/movies");
  const media = page.getByTestId("catalog-movie-grid");
  for (const [layout, rows] of [["Details", "tbody > tr[data-index]"], ["List", "article[data-index]"]] as const) {
    await media.getByRole("button", { name: `${layout} layout` }).click();
    await expect.poll(async () => {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      return media.locator(rows).last().getAttribute("data-index");
    }, { timeout: 15_000 }).toBe("149");
    const wrong = await media.locator(rows).evaluateAll(all => all.filter(row => row.hasAttribute("data-stripe") !== (Number(row.getAttribute("data-index")) % 2 === 0)).length);
    expect(wrong).toBe(0);
    await page.evaluate(() => window.scrollTo(0, 0));
  }
});

for (const scheme of ["dark", "light"]) {
  test(`selected and ticked rows keep their own colour on both stripes: ${scheme}`, async ({ page }) => {
    await prepare(page, scheme, 1440);
    await page.route("**/api/v1/system/activity?*", route => route.fulfill({ json: { total: 6, asOf: "2026-12-01T10:10:00.000Z", entries: Array.from({ length: 6 }, (_, index) => ({
      id: `event:${index}`, category: "Other", source: "Event", occurredAt: `2026-12-01T10:0${index}:00.000Z`, actor: "core", action: "dev.tantalar.event.library.scanned", target: `Movies ${index}`, correlationId: `operation-${index}`, causationId: null, detail: {} })) } }));
    await page.goto("/#/admin/audit/log");
    const rows = page.getByTestId("audit-grid").locator("tbody > tr:not(.tantalar-grid-detail)");
    await expectStripes(page, rows);
    const tint = (index: number) => rows.nth(index).evaluate(node => getComputedStyle(node).backgroundImage);
    const plain = await tint(3);
    for (const index of [0, 1]) {
      await rows.nth(index).click();
      await expect(rows.nth(index)).toHaveAttribute("data-selected", "true");
      expect(await tint(index)).not.toBe(plain);
      await page.mouse.move(0, 0);
      await picture(page, `selected-${index}`);
    }
    // The audit list has no tick boxes, so the state is set by hand to read its colour.
    await rows.nth(4).evaluate(node => node.setAttribute("data-checked", "true"));
    expect(await tint(4)).not.toBe(plain);
    // The keyboard moves the focus to the next row, so the browser shows the outline.
    await rows.nth(2).focus();
    await page.keyboard.press("Tab");
    await expect(rows.nth(3)).toBeFocused();
    expect(await rows.nth(3).evaluate(node => getComputedStyle(node).outlineStyle)).toBe("solid");
    await picture(page, "ticked-and-focused");
  });
}
