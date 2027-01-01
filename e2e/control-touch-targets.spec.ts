/** Control on a phone: the filters, title buttons, section links, Overview and Playback actions are easy to tap. */
import { expect, test, type Page } from "@playwright/test";
import { signIn, small } from "./helpers";
import { serveTitleLists } from "./managed-title";

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const art = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300"><rect width="100%" height="100%" fill="#23506a"/><circle cx="60%" cy="35%" r="22%" fill="#e8b04a"/></svg>`;

const MANY = ["family evening", "weekend", "kids", "restored", "festival winner", "black and white", "to watch with friends", "a-very-long-tag-without-any-space-that-has-to-break", "winter", "director's cut", "silent", "live score"];
const managed = (id: string, title: string, more: object) => ({
  id, kind: "series", title, year: 2005, monitored: true, monitorMode: "all", acquisitionState: "wanted", qualityProfile: "hd", tags: [], manualFields: [], artworkUrl: "/touch-art.svg",
  localFileCount: 208, fileQualities: ["1080p", "720p"], videoCodecs: ["h264", "hevc"], missingEpisodes: { aired: 300, episodes: 12, specials: 3, undated: 0 },
  metadataSnapshot: { kind: "series", rating: 8.1, voteCount: 420, actors: [], directors: [], genres: ["Comedy", "Drama"], runtimeMinutes: 24 }, ...more,
});
const TITLES = [
  managed("harbour", "Harbour Lights", {}),
  managed("long", "The Extraordinary Voyages of the Northern Lighthouse Keepers and Their Distant Relations", { tags: MANY, videoCodecs: ["av1", "h264", "hevc", "vp9"], bluRayRemux: true,
    metadataSnapshot: { kind: "series", rating: 7.4, voteCount: 90, actors: [], directors: [], genres: ["Animation", "Comedy", "Family", "Sci-Fi & Fantasy", "Mystery", "Documentary", "War & Politics"] } }),
  // Without a target, the filters of the files are next to the genres.
  managed("bare", "Night Signal", { qualityProfile: undefined, bluRayRemux: true }),
  managed("clock", "Clock House", { tags: ["weekend", "kids"], fileQualities: ["2160p"], videoCodecs: ["hevc"] }),
];

async function start(page: Page, scheme: string, width: number, view?: string) {
  await page.setViewportSize({ width, height: 844 });
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  await page.route("**/touch-art.svg", route => route.fulfill({ contentType: "image/svg+xml", body: art }));
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => route.fulfill({ json: { items: TITLES, total: TITLES.length, tags: MANY, facets: { genres: ["Comedy", "Drama"], videoCodec: ["h264", "hevc"], bluRayRemux: ["true"], year: ["2005"] } } }));
  await signIn(page);
  if (view) {
    await page.goto("/#/admin/media/managed");
    await page.getByRole("button", { name: `${view} layout` }).click();
  }
}

const fits = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
const picture = async (page: Page, name: string) => {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled", fullPage: true });
};

for (const scheme of ["dark", "light"]) for (const width of [320, 390]) {
  test(`filters of the managed titles: ${scheme} ${width}`, async ({ page }) => {
    await start(page, scheme, width);
    await page.goto("/#/admin/media/managed");
    const grid = page.getByTestId("managed-titles-grid");
    await expect(grid.getByRole("listitem")).toHaveCount(TITLES.length);
    await picture(page, `cards-${scheme}-${width}`);
    expect.soft(await small(grid.getByRole("listitem").getByRole("button", { name: /^Filter / })), "tags").toEqual([]);
    expect.soft(await small(grid.locator(".tantalar-managed-actions > *")), "card actions").toEqual([]);
    // The year is a filter in a line of text and stays on that line.
    const drift = await grid.locator(".tantalar-explorer__facts").first().evaluate(node => {
      const text = node.lastElementChild!.getBoundingClientRect();
      if (node.querySelector("button")!.closest(".tantalar-explorer__facts > *")!.getBoundingClientRect().height > text.height + 4) return 99;
      const middle = (part: Element) => { const box = part.getBoundingClientRect(); return box.y + box.height / 2; };
      const year = node.querySelector("button")!;
      return Math.abs(middle(year) - middle([...node.children].find(part => part.contains(year))!));
    });
    expect(drift).toBeLessThanOrEqual(1);
    await fits(page);

    await grid.getByRole("button", { name: "Filter Genre: Comedy" }).first().click();
    await grid.getByRole("button", { name: /^Filters/ }).click();
    await expect(grid.getByRole("region", { name: "Collection filters" })).toBeVisible();
    await picture(page, `filters-${scheme}-${width}`);
    expect.soft(await small(grid.getByRole("region", { name: "Collection filters" }).locator("button:visible, input:visible")), "filter panel").toEqual([]);
    expect.soft(await small(grid.getByLabel("Active filters").getByRole("button")), "active filters").toEqual([]);
    await fits(page);

    await grid.getByRole("button", { name: "Details layout" }).click();
    await expect(grid.getByRole("table")).toBeVisible();
    await picture(page, `table-${scheme}-${width}`);
    expect.soft(await small(grid.getByRole("table").getByRole("button", { name: /^Filter / })), "table").toEqual([]);
  });

  test(`the title page: ${scheme} ${width}`, async ({ page }) => {
    await start(page, scheme, width);
    const item = { ...TITLES.at(-1)!, overview: "The town prepares for the winter storm.", episodes: [{ episodeKey: "S01E01", title: "The keeper returns", airDate: "2020-01-01" }], metadataSnapshot: { genres: [], releaseDate: "2005-03-14", voteCount: 0 } };
    await serveTitleLists(page, () => ({ item, files: [{ fileId: "file-1", libraryId: "main", itemKey: "clock:S01E01", quality: "1080p", versionId: "default", path: "/media/TV/Clock House/Clock House - S01E01.mkv", videoCodec: "h264" }] }));
    await page.goto("/#/admin/media/managed/series/clock");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Clock House");
    await picture(page, `title-${scheme}-${width}`);
    expect.soft(await small(page.locator(".manage-hero__actions > *")), "title buttons").toEqual([]);
    expect.soft(await small(page.getByRole("link", { name: "Back to list", exact: true })), "back").toEqual([]);
    expect.soft(await small(page.locator(".manage-content button:visible")), "section buttons").toEqual([]);
    expect.soft(await small(page.getByRole("navigation", { name: "Title sections" }).getByRole("button")), "section links").toEqual([]);
    await fits(page);
    await expect.soft(page.locator("#manage-details")).not.toContainText("Unknown");
    const nav = page.getByRole("navigation", { name: "Title sections" });
    await nav.getByRole("button", { name: "Episodes and files", exact: true }).click();
    const episodes = page.locator("#manage-episodes");
    await expect(episodes.getByText("The keeper returns").first()).toBeVisible();
    await expect(episodes.getByRole("group", { name: /S01E01\.mkv/ })).toBeVisible();
    await picture(page, `title-episodes-${scheme}-${width}`);
    expect.soft(await small(episodes.locator(".mantine-Button-root:visible:not(.tantalar-explorer__layout)")), "Episodes and files").toEqual([]);
    await fits(page);
    await nav.getByRole("button", { name: "Details", exact: true }).click();
    await expect.soft(page.locator(".manage-facts dt")).toHaveText(["First aired"]);
  });

  test(`Overview: ${scheme} ${width}`, async ({ page }) => {
    await start(page, scheme, width);
    await page.route("**/api/v1/system/diagnostics", async route => {
      const report = await (await route.fetch()).json();
      return route.fulfill({ json: { ...report, ready: true, missingCapabilities: [], unavailable: [],
        libraries: { ...report.libraries, configured: 2, catalog: { items: 7650, movies: 700, series: 6950, mixed: 0, files: 7700 } },
        transcoder: { ...report.transcoder, ffmpegAvailable: false },
        capabilities: { ...report.capabilities, indexerMounted: false },
        recentIncidents: [{ id: "incident", type: "plugin.failed", category: "plugin", severity: "warning", occurredAt: at(-40), message: "The sample plugin restarted.", summary: "The sample plugin restarted." }] } });
    });
    await page.route("**/api/v1/acquisition/backlog", route => route.fulfill({ json: { series: ["Oz", "Late Harbour Conversations with an Unusually Long Programme Title", "Quiz of the Day", "Village Kitchen"].map((name, i) => ({ seriesId: `series-${i}`, name, missing: 1840 - i, monitorMode: "all" })) } }));
    await page.goto("/#/admin");
    const overview = page.getByTestId("control-overview-dashboard");
    await page.getByTestId("overview-attention").getByRole("button", { name: /^Show all/ }).click();
    await expect(page.getByTestId("overview-attention").getByRole("link", { name: "Oz" })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await picture(page, `overview-${scheme}-${width}`);
    expect.soft(await small(overview.locator("button:visible, a:visible")), "Overview").toEqual([]);
    await fits(page);
  });

  test(`Playback: ${scheme} ${width}`, async ({ page }) => {
    await start(page, scheme, width);
    await page.route(url => url.pathname === "/api/v1/playback", async route => {
      const snapshot = await (await route.fetch()).json();
      const session = { fileId: "f", viewer: "Sam", client: "Living room television", network: "local", mode: "hls", state: "transcoding", positionMs: 620_000, durationMs: 5_400_000, startedAt: at(-11), endedAt: null, closeReason: null, workerAlive: true, maxBitrateKbps: 8000 };
      return route.fulfill({ json: { ...snapshot, sessions: [{ ...session, sessionId: "one", title: "The Extraordinary Voyages of the Northern Lighthouse Keepers" }, { ...session, sessionId: "two", title: "Harbour Lights", mode: "direct", state: "playing", workerAlive: false }] } });
    });
    await page.goto("/#/admin/playback");
    const playback = page.getByTestId("playback-control");
    await expect(playback.getByRole("button", { name: "Stop session" })).toHaveCount(2);
    await picture(page, `playback-${scheme}-${width}`);
    expect.soft(await small(playback.locator("button:visible:not(.tantalar-explorer__layout):not(.mantine-NumberInput-control):not(.tantalar-grid-resizer)")), "Playback").toEqual([]);
    await playback.getByRole("button", { name: "Stop session" }).first().click();
    const question = page.getByRole("dialog", { name: "Stop this playback session?" });
    expect.soft(await small(question.getByRole("button", { name: /Stop session|Keep playing/ })), "confirmation").toEqual([]);
    await question.getByRole("button", { name: "Keep playing" }).click();
    await fits(page);
  });
}

for (const scheme of ["dark", "light"]) for (const width of [320, 390, 1440]) {
  test(`a long list of tags does not stretch the tiles beside it: ${scheme} ${width}`, async ({ page }) => {
    await start(page, scheme, width, "Medium tiles");
    const grid = page.getByTestId("managed-titles-grid");
    const tile = (name: RegExp) => grid.getByRole("listitem", { name });
    const long = tile(/^The Extraordinary/);
    await expect(long.getByRole("button", { name: "Show 8 more tags" })).toBeVisible();
    await picture(page, `tiles-${scheme}-${width}`);
    // The empty part of a tile is the space between its last fact and its actions.
    const empty = await tile(/^Harbour Lights/).evaluate(node =>
      node.querySelector(".tantalar-managed-actions")!.getBoundingClientRect().top - node.querySelector(".tantalar-explorer__tags")!.getBoundingClientRect().bottom);
    expect(empty).toBeLessThan(180);
    // Short lists show everything.
    await expect(tile(/^Clock House/).getByRole("button", { name: /^Show/ })).toHaveCount(0);
    if (width < 1440) expect.soft(await small(grid.locator(".tantalar-explorer__label-button, .tantalar-managed-actions > *"))).toEqual([]);
    await fits(page);

    await long.getByRole("button", { name: "Show 8 more tags" }).click();
    await expect(long).toContainText("live score");
    const fewer = long.getByRole("button", { name: "Show fewer tags" });
    await expect(fewer).toBeFocused();
    await picture(page, `tiles-open-${scheme}-${width}`);
    // The button does not open the title.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await fewer.click();
    await expect(long).not.toContainText("live score");
  });
}
