/**
 * Episodes and files of a long series on the title page: what the browser asks for, and how the rows align.
 * Each test saves pictures in its output folder.
 */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";
import { serveTitleLists } from "./managed-title";

const pad = (value: number) => String(value).padStart(2, "0");
const SEASONS = 14, EPISODES = 24;
const episodes = [
  ...Array.from({ length: 3 }, (_, index) => ({ episodeKey: `S00E${pad(index + 1)}`, title: `Behind the harbour ${index + 1}`, airDate: "2009-12-01" })),
  ...Array.from({ length: SEASONS * EPISODES }, (_, index) => {
    const season = Math.floor(index / EPISODES) + 1, episode = index % EPISODES + 1;
    return { episodeKey: `S${pad(season)}E${pad(episode)}`, title: index % 7 ? `The keeper returns ${episode}` : "The one where the whole town waits for a ship that never had a captain",
      overview: "The town prepares for the winter storm. ".repeat(6), airDate: `20${pad(9 + season)}-${pad(index % 12 + 1)}-${pad(episode)}`, ...(index % 5 ? { runtimeMinutes: 42 } : {}) };
  }),
];
const QUALITIES = ["578p", "1080p", "2160p", "720p"];
const linked = episodes.map(({ episodeKey }, index) => ({
  fileId: `file-${index}`, libraryId: "lib-tv", itemKey: `series-harbour:${episodeKey}`, quality: QUALITIES[index % 4], versionId: "default",
  path: `/media/TV/Harbour Lights/${index % 6 === 5 ? `Harbour.Lights.${episodeKey}.The.Keeper.Returns.${QUALITIES[index % 4]}.WEB-DL.DDP5.1.H.264-INVENTED` : `Harbour Lights - ${episodeKey} - The keeper returns`}.mkv`,
  ...(index % 3 ? { videoCodec: index % 3 === 1 ? "hevc" : "h264" } : {}),
}));
const file = (fileId: string, key: string, name: string, more: object = {}) => ({ fileId, libraryId: "lib-tv", itemKey: `series-harbour:${key}`, quality: "1080p", versionId: "default", path: `/media/TV/Harbour Lights/${name}.mkv`, videoCodec: "hevc", ...more });
/** One special and every eighth episode have no file. One file holds two episodes, one episode has two files, and one file has an episode that is not listed. */
const files = [...linked.filter((_, index) => index !== 1 && index % 8 !== 7 && index !== 5 && index !== 6), file("double", "S01E03-E04", "Harbour Lights - S01E03-E04 - The long night"),
  file("second", "S01E01", "Harbour.Lights.S01E01.The.Keeper.Returns.2160p.BluRay.REMUX.DDP5.1.H.265-INVENTED", { quality: "2160p", bluRayRemux: true, libraryId: "lib-4k" }), file("stray", "S99E01", "Harbour Lights - Reunion")];
const series = { item: { id: "series-harbour", kind: "series", title: "Harbour Lights", year: 2010, monitored: true, monitorMode: "future", destinationLibraryId: "lib-tv",
  qualityProfile: "hd", manualFields: [], episodes }, files };

async function open(page: Page, scheme: string, width: number, section = "") {
  const asked: string[] = [];
  let bytes = 0;
  page.on("request", request => { const { pathname } = new URL(request.url()); if (/\/acquisition\/managed\/|\/catalog\/page$/.test(pathname)) asked.push(pathname.split("/").slice(-1)[0]!); });
  page.on("response", async response => { if (/\/managed\/series\/series-harbour/.test(response.url())) bytes += (await response.body().catch(() => Buffer.alloc(0))).length; });
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  await page.route(url => url.pathname === "/api/v1/libraries", route => route.fulfill({ json: { libraries: [["lib-tv", "TV Shows"], ["lib-4k", "TV in 4K"]].map(([id, name]) => ({ id, name, rootPath: `/media/${id}`, kind: "series", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" })) } }));
  await page.route("**/api/v1/catalog/page?**", route => route.fulfill({ json: { items: files.slice(0, 200), page: 1, pageSize: 200, total: files.length, totalPages: 2 } }));
  await serveTitleLists(page, () => series);
  await signIn(page);
  await page.goto(`/#/admin/media/managed/series/series-harbour${section}`);
  await expect(page.getByRole("heading", { name: "Harbour Lights", level: 1 })).toBeVisible();
  return { asked, bytes: () => bytes };
}
const go = (page: Page, name: string) => page.getByRole("navigation", { name: "Title sections" }).getByRole("button", { name, exact: true }).click();
/** The heading of the open section is on screen, and the header and the section links do not cover it. */
const headingInView = (page: Page, name: string) => expect.poll(() => page.getByRole("heading", { name, exact: true, level: 2 }).evaluate(heading => {
  const box = heading.getBoundingClientRect();
  return box.bottom <= window.innerHeight && heading.contains(document.elementFromPoint(box.left + 4, box.top + 4)) && heading.contains(document.elementFromPoint(box.left + 4, box.bottom - 4));
})).toBe(true);
const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
const noSidewaysScroll = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

for (const [scheme, width] of [["dark", 360], ["light", 390], ["dark", 768], ["dark", 1440], ["light", 1440]] as const) {
  test(`the lists of a long series: ${scheme} ${width}`, async ({ page }) => {
    const { asked, bytes } = await open(page, scheme, width);
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Harbour Lights");
    await page.waitForLoadState("networkidle");
    expect(asked).toEqual(["summary"]);
    expect(bytes()).toBeLessThan(2_000);
    await noSidewaysScroll(page);
    await picture(page, `details-${scheme}-${width}`);

    await go(page, "Episodes and files");
    const grid = page.getByTestId("series-episodes-grid");
    const rows = grid.getByRole("listitem").filter({ has: page.locator(".tantalar-explorer__summary") });
    await expect(rows).toHaveCount(25);
    expect(asked.filter(path => path === "episodes")).toHaveLength(1);
    // The library files are for the match, which is closed.
    expect(asked).not.toContain("files");
    expect(asked).not.toContain("page");
    await expect(rows.nth(0).getByRole("group", { name: "File Harbour Lights - S00E01 - The keeper returns.mkv" })).toBeVisible();
    await expect(rows.nth(1).getByText("Missing", { exact: true })).toBeVisible();
    await expect(rows.nth(3).getByRole("group", { name: /^File / })).toHaveCount(2);
    for (const [row, other] of [[5, "S01E04"], [6, "S01E03"]] as const) await expect(rows.nth(row).getByText(`Also holds ${other}`)).toBeVisible();
    // The titles start on one line beside the picture. The files are below it and start at the edge of the card.
    // The line of values is beside the picture, or at the edge of the card when a long title moves it below.
    const lefts = await rows.evaluateAll(all => ["[data-primary]", ".tantalar-explorer__summary-line", ".manage-episode__files .manage-files__name"].map(selector =>
      [...new Set(all.flatMap(row => { const part = row.querySelector(selector); return part ? [Math.round(part.getBoundingClientRect().left)] : []; }))]));
    expect([lefts[0]!.length, lefts[2]!.length]).toEqual([1, 1]);
    expect([...lefts[0]!, ...lefts[2]!]).toEqual(expect.arrayContaining(lefts[1]!));
    expect(lefts[2]![0]!).toBeLessThan(lefts[0]![0]!);
    await headingInView(page, "Episodes and files");
    await noSidewaysScroll(page);
    await picture(page, `episodes-${scheme}-${width}`);
    await grid.screenshot({ path: test.info().outputPath(`episodes-grid-${scheme}-${width}.png`), animations: "disabled" });
    await page.getByRole("button", { name: "Match a library file" }).click();
    await expect(page.getByLabel("Catalog file")).toBeVisible();
    await noSidewaysScroll(page);
    await picture(page, `match-${scheme}-${width}`);
    await page.getByRole("button", { name: "Match a library file" }).click();
    // The whole visit: a summary and one page of episodes with their files.
    console.log(`${scheme} ${width}: ${bytes()} bytes for the title, ${JSON.stringify(series).length} bytes for the full title`);
    expect(bytes()).toBeLessThan(40_000);
  });
}

test("a match finds an episode far down a long series", async ({ page }) => {
  const { asked } = await open(page, "dark", 390, "?section=files");
  // The old link to the files of a series opens the episodes.
  const link = page.getByRole("navigation", { name: "Title sections" }).getByRole("button", { name: "Episodes and files", exact: true });
  await expect(link).toHaveAttribute("aria-current", "location");
  await expect.poll(() => link.evaluate(node => { const box = node.getBoundingClientRect(), nav = node.parentElement!.getBoundingClientRect(); return box.left >= nav.left && box.right <= nav.right; })).toBe(true);
  await page.getByRole("button", { name: "Match a library file" }).click();
  await page.getByLabel("Catalog file").selectOption("file-0");
  const episode = page.getByRole("textbox", { name: "Episode", exact: true });
  await expect(episode).toHaveValue("S00E01 · Behind the harbour 1");
  await episode.click();
  await episode.fill("S14E23");
  await expect(page.getByRole("option", { name: /^S14E23/ })).toBeVisible();
  await picture(page, "match-search");
  await page.getByRole("option", { name: /^S14E23/ }).click();
  await expect(episode).toHaveValue(/^S14E23 · /);
  await expect(page.getByRole("button", { name: "Match file" })).toBeEnabled();
  expect(asked).not.toContain("series-harbour");
});

test("an unsaved edit stays in reach beside the files", async ({ page }) => {
  await open(page, "dark", 390);
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Harbour Nights");
  await go(page, "Episodes and files");
  await expect(page.getByText("You have unsaved changes.")).toBeVisible();
  await picture(page, "unsaved-files");
  await go(page, "Details");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Harbour Nights");
});

test("a phone shows the active episode link when opening the section directly", async ({ page }) => {
  await open(page, "dark", 320, "?section=episodes");
  const link = page.getByRole("navigation", { name: "Title sections" }).getByRole("button", { name: "Episodes and files" });
  await expect(link).toHaveAttribute("aria-current", "location");
  await expect(link).toBeInViewport({ ratio: 0.99 });
  const line = page.locator(".tantalar-explorer__summary-line").filter({ hasText: "S01E02" });
  await expect(line).toBeVisible();
  expect(await line.evaluate(node => node.clientHeight <= Math.ceil(parseFloat(getComputedStyle(node).lineHeight)))).toBe(true);
  await headingInView(page, "Episodes and files");
});

test("the filters show missing episodes and files without a listed episode", async ({ page }) => {
  await open(page, "dark", 1440, "?section=episodes");
  const grid = page.getByTestId("series-episodes-grid");
  await grid.getByRole("button", { name: "Filters" }).click();
  await grid.getByRole("textbox", { name: "File", exact: true }).click();
  await page.getByRole("option", { name: "Missing" }).click();
  await expect(grid.getByText("Missing", { exact: true }).first()).toBeVisible();
  await expect(grid.getByRole("group", { name: /^File / })).toHaveCount(0);
  await picture(page, "missing");
  await grid.getByRole("button", { name: /^Clear/ }).first().click();
  await grid.getByRole("textbox", { name: "Filter series episodes" }).fill("Reunion");
  await expect(grid.getByText("Episode not in the series list")).toBeVisible();
  await expect(grid.getByRole("group", { name: "File Harbour Lights - Reunion.mkv" })).toBeVisible();
  await picture(page, "not-listed");
  await grid.getByRole("button", { name: "Details layout" }).click();
  await grid.getByRole("button", { name: "Clear search" }).click();
  await expect(grid.getByRole("columnheader", { name: /^File/ })).toBeVisible();
  await expect(grid.getByText("Behind the harbour 1", { exact: true })).toBeVisible();
  await grid.getByRole("button", { name: "Close filters" }).click();
  await noSidewaysScroll(page);
  await picture(page, "details-layout");
});

for (const width of [390, 1440]) test(`episode progress updates without losing title edits at ${width}`, async ({ page }) => {
  await open(page, width === 390 ? "light" : "dark", width);
  await go(page, "Details");
  const title = page.locator('input[name="title"]');
  await title.fill("Edited harbour");
  let finished = false, failRefresh = false;
  await page.route(url => url.pathname.endsWith("/series-harbour/episodes") && url.searchParams.get("view") === "files", route => {
    if (failRefresh) return route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } });
    const transfer = { stage: "copying", percent: 60 };
    const installed = file("new", "S01E06", "The keeper returns");
    return route.fulfill({ json: { items: [
      { episodeKey: "S01E06", title: "The keeper returns", fileStatus: finished ? "available" : "missing",
        files: finished ? [installed] : [], ...(!finished && { transfer }) },
      { episodeKey: "S01E07", title: "The next day", fileStatus: "missing", files: [] },
    ], total: 2, facets: {} } });
  });
  await go(page, "Episodes and files");
  const grid = page.getByTestId("series-episodes-grid");
  await expect(grid.getByText("Importing · Copying 60%", { exact: true })).toBeVisible();
  await expect(grid.getByText("Missing", { exact: true })).toHaveCount(1);
  await noSidewaysScroll(page);
  await picture(page, `progress-${width}`);
  if (width === 1440) {
    failRefresh = true;
    await expect(page.getByText("Could not refresh episode progress")).toBeVisible();
    await expect(grid.getByText("Importing · Copying 60%", { exact: true })).toBeVisible();
    failRefresh = false;
  }
  finished = true;
  await expect(grid.getByRole("group", { name: "File The keeper returns.mkv" })).toBeVisible({ timeout: 8000 });
  await expect(grid.getByText(/Copying/)).toHaveCount(0);
  await go(page, "Details");
  await expect(title).toHaveValue("Edited harbour");
});
