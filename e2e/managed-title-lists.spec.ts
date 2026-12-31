/**
 * Files and Episodes of a long series on the title page: what the browser asks for, and how the rows align.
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
const files = episodes.map(({ episodeKey }, index) => ({
  fileId: `file-${index}`, libraryId: "lib-tv", itemKey: `series-harbour:${episodeKey}`, quality: QUALITIES[index % 4], versionId: "default",
  path: `/media/TV/Harbour Lights/${index % 6 === 5 ? `Harbour.Lights.${episodeKey}.The.Keeper.Returns.${QUALITIES[index % 4]}.WEB-DL.DDP5.1.H.264-INVENTED` : `Harbour Lights - ${episodeKey} - The keeper returns`}.mkv`,
  ...(index % 3 ? { videoCodec: index % 3 === 1 ? "hevc" : "h264" } : {}),
}));
const series = { item: { id: "series-harbour", kind: "series", title: "Harbour Lights", year: 2010, monitored: true, monitorMode: "future", destinationLibraryId: "lib-tv",
  qualityProfile: "hd", manualFields: [], episodes }, files };

async function open(page: Page, scheme: string, width: number, section = "") {
  const asked: string[] = [];
  let bytes = 0;
  page.on("request", request => { const { pathname } = new URL(request.url()); if (/\/acquisition\/managed\/|\/catalog\/page$/.test(pathname)) asked.push(pathname.split("/").slice(-1)[0]!); });
  page.on("response", async response => { if (/\/managed\/series\/series-harbour/.test(response.url())) bytes += (await response.body().catch(() => Buffer.alloc(0))).length; });
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  await page.route(url => url.pathname === "/api/v1/libraries", route => route.fulfill({ json: { libraries: [{ id: "lib-tv", name: "TV Shows", rootPath: "/media/TV", kind: "series", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" }] } }));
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

    await go(page, "Files");
    const grid = page.getByTestId("managed-series-files-grid");
    const names = grid.getByRole("group", { name: /^File / });
    await expect(names).toHaveCount(25);
    expect(asked.filter(path => path === "files")).toHaveLength(1);
    expect(asked).not.toContain("episodes");
    // The resolution, the codec and the name each start on one line, also where a codec is missing.
    await expect(grid.locator("tbody tr").getByText("HEVC", { exact: true }).first()).toBeVisible();
    const edges = await grid.locator("tbody tr").evaluateAll(rows => {
      const lefts = (selector: string) => [...new Set(rows.flatMap(row => { const part = row.querySelector(selector); return part ? [Math.round(part.getBoundingClientRect().left)] : []; }))];
      return { quality: lefts(".tantalar-metadata-tag"), codec: [...new Set(rows.flatMap(row => { const tag = row.querySelectorAll(".tantalar-metadata-tag")[1]; return tag ? [Math.round(tag.getBoundingClientRect().left)] : []; }))], name: lefts(".manage-files__name") };
    });
    expect(edges.quality).toHaveLength(1);
    expect(edges.codec).toHaveLength(1);
    expect(edges.name).toHaveLength(1);
    await headingInView(page, "Files");
    await noSidewaysScroll(page);
    await picture(page, `files-${scheme}-${width}`);
    await grid.screenshot({ path: test.info().outputPath(`files-grid-${scheme}-${width}.png`), animations: "disabled" });

    await go(page, "Episodes");
    await expect(page.getByTestId("series-episodes-grid").getByText("Behind the harbour 1")).toBeVisible();
    expect(asked.filter(path => path === "episodes")).toHaveLength(1);
    await headingInView(page, "Episodes");
    await noSidewaysScroll(page);
    await picture(page, `episodes-${scheme}-${width}`);
    // The whole visit: a summary, one page of files and one page of episodes.
    console.log(`${scheme} ${width}: ${bytes()} bytes for the title, ${JSON.stringify(series).length} bytes for the full title`);
    expect(bytes()).toBeLessThan(40_000);
  });
}

test("a match finds an episode far down a long series", async ({ page }) => {
  const { asked } = await open(page, "dark", 390, "?section=files");
  const link = page.getByRole("navigation", { name: "Title sections" }).getByRole("button", { name: "Files", exact: true });
  await expect.poll(() => link.evaluate(node => { const box = node.getBoundingClientRect(), nav = node.parentElement!.getBoundingClientRect(); return box.left >= nav.left && box.right <= nav.right; })).toBe(true);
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
  await go(page, "Files");
  await expect(page.getByText("You have unsaved changes.")).toBeVisible();
  await picture(page, "unsaved-files");
  await go(page, "Details");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Harbour Nights");
});

test("a phone shows the active episode link when opening the section directly", async ({ page }) => {
  await open(page, "dark", 320, "?section=episodes");
  const link = page.getByRole("navigation", { name: "Title sections" }).getByRole("button", { name: "Episodes" });
  await expect(link).toHaveAttribute("aria-current", "location");
  await expect(link).toBeInViewport({ ratio: 0.99 });
  const line = page.locator(".tantalar-explorer__summary-line").filter({ hasText: "S01E02" });
  await expect(line).toBeVisible();
  expect(await line.evaluate(node => node.clientHeight <= Math.ceil(parseFloat(getComputedStyle(node).lineHeight)))).toBe(true);
  await headingInView(page, "Episodes");
});
