/**
 * The one look of a tag: a soft tint of its own colour without a border, in Control and in Media.
 * Each test saves pictures in its output folder.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { signIn, small } from "./helpers";
import { serveTitleLists } from "./managed-title";

const VIEWS = [["dark", 1440], ["light", 1440], ["dark", 390], ["light", 390]] as const;
const LIBRARIES = [{ id: "lib-movies", name: "Movies", rootPath: "/media/Movies", kind: "movie", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "lib-tv", name: "TV Shows", rootPath: "/media/TV", kind: "series", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" }];
const QUALITIES = ["1080p", "2160p", "720p", "480p", "unknown"], CODECS = ["h264", "hevc", "av1", "vp9", undefined];
const episodes = Array.from({ length: 10 }, (_, index) => ({ episodeKey: `S01E${String(index + 1).padStart(2, "0")}`, title: `The keeper returns ${index + 1}`, airDate: "2020-01-01" }));
const series = {
  item: { id: "series-harbour", kind: "series", title: "Harbour Lights", year: 2010, monitored: true, monitorMode: "future", destinationLibraryId: "lib-tv", qualityProfile: "hd", manualFields: [], episodes },
  files: episodes.map(({ episodeKey }, index) => ({ fileId: `file-${index}`, libraryId: "lib-tv", itemKey: `series-harbour:${episodeKey}`, quality: QUALITIES[index % 5], versionId: "default", bluRayRemux: index % 5 === 1,
    path: `/media/TV/Harbour Lights/Harbour Lights - ${episodeKey} - The keeper returns.mkv`, videoCodec: CODECS[index % 5] })),
};
const loose = CODECS.map((videoCodec, index) => ({ fileId: `loose-${index}`, libraryId: "lib-movies", itemKey: `local:${index}`, path: `/media/Movies/The Last Observatory ${index + 1} (2026).mkv`, quality: QUALITIES[index], videoCodec, matched: false, importedAt: "2026-12-01T10:00:00.000Z", ...(index < 2 ? { duplicateGroup: "group-1" } : {}) }));
const movie = { fileId: "movie-0", itemKey: "movie-0", libraryId: "lib-movies", title: "The Last Observatory", kind: "movie", year: 2026, quality: "2160p", videoCodec: "hevc", bluRayRemux: true, metadataSnapshot: { kind: "movie", name: "The Last Observatory", year: 2026, runtimeMinutes: 101, rating: 7.5, voteCount: 42, genres: ["Drama"] } };
const movies = [movie, ...CODECS.slice(0, 4).map((videoCodec, index) => ({ ...movie, fileId: `movie-${index + 1}`, itemKey: `movie-${index + 1}`, title: `Observatory ${index + 1}`, quality: QUALITIES[index], videoCodec, bluRayRemux: false }))];
const versions = [{ id: "uhd", fileId: "movie-0", profileName: "Ultra HD", quality: "2160p", videoCodec: "hevc", hdr: true, bluRayRemux: true, directPlay: true }, { id: "hd", fileId: "movie-0b", profileName: "Standard", quality: "1080p", videoCodec: "h264", directPlay: true }];
const listOf = (id: string, name: string, mode: string, enabled: boolean) => ({ id, name, enabled, mode, source: { kind: "trakt", chart: "trending" }, filters: {}, caps: {}, intervalMinutes: 720, qualityProfileId: "uhd", searchOnAdd: true, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", lastRunAt: null, nextRunAt: null, totalAdded: 3, lastError: null });
const releases = [["2160p", "x265"], ["1080p", "x264"]].map(([quality, codec], index) => ({ releaseId: String(index).repeat(64), title: `The.Last.Observatory.2026.${quality}.BluRay.${codec}-GROUP`, kind: "nzb", sizeBytes: 10 * 1024 ** 3, publishedAt: "2026-09-01T12:00:00Z", indexerId: "test", quality, accepted: index === 0, reasons: [{ code: "preferred_quality", message: "Quality matches the monitoring profile" }], rank: index }));

async function prepare(page: Page, scheme: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  const preferences: Record<string, unknown> = { colorScheme: scheme, tokenOverrides: {} };
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences } }));
  const serve = (path: string, json: unknown) => page.route(url => url.pathname === `/api/v1/${path}`, route => route.fulfill({ json }));
  await serve("libraries", { libraries: LIBRARIES });
  await serve("catalog/page", { items: loose, page: 1, pageSize: 25, total: loose.length, totalPages: 1, facets: { videoCodec: ["h264", "hevc", "av1", "vp9"] } });
  await serve("library", { items: movies, total: movies.length, facets: { videoCodec: ["h264", "hevc", "av1", "vp9"], bluRayRemux: ["true"] }, tags: [], collections: [], continueWatching: [] });
  await serve("library/movie-0/versions", { versions });
  await serve("film-lists", { lists: [listOf("list-1", "Weekend films", "auto", true), listOf("list-2", "Festival films", "review", false)], reviewQueue: [], runs: [] });
  await serve("system/updates", { current: { version: "0.0.2", label: "0.0.2 Alpha", channel: "alpha" }, install: "docker", check: { enabled: true, lastCheckedAt: "2026-12-25T10:00:00Z", error: null }, active: { streams: 0, downloads: 0 }, progress: null, lastResult: null,
    available: { version: "0.0.3", label: "0.0.3 Alpha", publishedAt: "2026-12-20T10:00:00Z", notesUrl: "https://example.test/v0.0.3", installBlocked: null, notes: [{ version: "0.0.3", label: "0.0.3 Alpha", changes: ["Build your own automations."] }] } });
  await serve("system/updates/history", { releases: ["0.0.3", "0.0.2", "0.0.1"].map(version => ({ version, label: `${version} Alpha`, publishedAt: "2026-12-20T10:00:00Z", day: "2026-12-20", url: "https://example.test", changes: ["Build your own automations."] })),
    installs: [{ version: "0.0.2", label: "0.0.2 Alpha", at: "2026-12-21T10:00:00Z", from: null, error: null }, { version: "0.0.1", label: "0.0.1 Alpha", at: "2026-12-20T10:00:00Z", from: null, error: "The download stopped." }] });
  const item = { id: "movie-observatory", kind: "movie", title: "The Last Observatory", year: 2026, monitored: true, qualityProfile: "uhd", tags: ["weekend"], episodes: [] };
  await serve("acquisition/managed/movie/movie-observatory", { item, files: [{ fileId: "movie-0", libraryId: "lib-movies", itemKey: "movie-0", path: "/media/Movies/The Last Observatory.mkv", quality: "1080p", videoCodec: "h264" }] });
  await serve("acquisition/managed/movie/movie-observatory/releases", { item, failures: [], releases });
  await serveTitleLists(page, () => series);
  await signIn(page);
}

const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
const styleOf = (tag: Locator) => tag.evaluate(node => {
  const style = getComputedStyle(node);
  const [r, g, b] = (/^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/.exec(style.backgroundColor) ?? []).slice(1).map(part => Math.round(Number(part) * 255));
  return { fill: `${r} ${g} ${b}`, color: style.color, border: style.borderTopWidth, radius: style.borderRadius, size: style.fontSize, weight: style.fontWeight, line: style.lineHeight, pad: style.paddingLeft };
});
/** Every tag on the page has the one shape, stays inside its cell or the page and keeps a contrast of 4.5 on its own fill. */
async function expectSoft(page: Page, width: number) {
  const tags = page.locator(".tantalar-metadata-tag:visible, .tantalar-explorer__label-button:visible");
  await expect(tags.first()).toBeVisible();
  const wrong = await tags.evaluateAll((all, pad) => {
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const rgb = (value: string) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = value; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data]; };
    const light = (value: number[]) => { const [r, g, b] = value.map(part => { const x = part / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    return all.filter(node => !node.closest(".tantalar-explorer__facts")).flatMap(node => {
      const style = getComputedStyle(node), box = node.getBoundingClientRect(), cell = node.closest("td"), fill = rgb(style.backgroundColor);
      const [low, high] = [light(fill), light(rgb(style.color))].sort((a, b) => a - b);
      const target = node.getAttribute("data-role") === "target";
      const good = style.borderTopWidth === "0px" && style.borderRadius === "5px" && style.fontSize === "12px" && style.fontWeight === "600" && style.lineHeight === "22px" && style.paddingLeft === pad
        // A wide table scrolls, so a tag in a table stays inside its cell.
        && box.right <= (cell ? cell.getBoundingClientRect().right : innerWidth) + 1 && node.scrollWidth <= node.clientWidth && (target ? fill[3] === 0 : fill[3] === 255 && (high! + 0.05) / (low! + 0.05) >= 4.5);
      return good ? [] : [`${node.textContent}: ${style.color} on ${style.backgroundColor}, ${style.font}, ${style.padding}, ${box.left} to ${box.right}`];
    });
  }, width < 576 ? "6px" : "8px");
  expect.soft(wrong).toEqual([]);
}

for (const [scheme, width] of VIEWS) {
  test(`tags in Control: ${scheme} ${width}`, async ({ page }) => {
    await prepare(page, scheme, width);
    await page.goto("/#/admin/media/managed/series/series-harbour?section=files");
    const files = page.getByTestId("series-episodes-grid");
    await expect(files.getByText("H.264").first()).toBeVisible();
    await expectSoft(page, width);
    if (scheme === "dark") {
      const shape = { border: "0px", radius: "5px", size: "12px", weight: "600", line: "22px", pad: width < 576 ? "6px" : "8px" };
      expect(await styleOf(files.getByText("1080p").first())).toEqual({ ...shape, fill: "29 44 53", color: "rgb(116, 221, 237)" });
      expect(await styleOf(files.getByText("H.264").first())).toEqual({ ...shape, fill: "47 38 37", color: "rgb(255, 173, 120)" });
    }
    await picture(page, "files");
    await files.screenshot({ path: test.info().outputPath("files-grid.png"), animations: "disabled" });

    await page.goto("/#/admin/media/matching");
    const local = page.getByTestId("local-files-grid");
    for (const layout of ["Details", "List", "Small tiles"]) {
      const button = local.getByRole("button", { name: `${layout} layout` });
      if (!await button.count()) continue;
      await button.click();
      await expectSoft(page, width);
      await picture(page, `matching-${layout.split(" ")[0]!.toLowerCase()}`);
      if (width < 576) expect.soft(await small(local.getByRole("button", { name: /^Filter / })), layout).toEqual([]);
    }

    const pages = [["releases", "media/releases/movie/movie-observatory"], ["quality", "acquisition/quality"], ["versions", "acquisition/versions"], ["film-lists", "acquisition/lists"], ["flows", "flows"], ["updates", "system/updates"]] as const;
    for (const [name, route] of pages) {
      await page.goto(`/#/admin/${route}`);
      await page.waitForLoadState("networkidle");
      if (name === "quality") await page.getByRole("tab", { name: "Profiles", exact: true }).click();
      await expectSoft(page, width);
      if (name === "releases") {
        const tops = await page.locator(".tantalar-explorer__item").first().evaluate(item => ["Usenet", "HEVC"].map(text => [...item.querySelectorAll(".tantalar-metadata-tag, .tantalar-explorer__label-button")].find(tag => tag.textContent === text)!.getBoundingClientRect().top));
        expect(Math.abs(tops[0]! - tops[1]!)).toBeLessThan(1);
      }
      await picture(page, name);
    }
  });

  test(`tags in Media: ${scheme} ${width}`, async ({ page }) => {
    await prepare(page, scheme, width);
    await page.goto("/#/movies");
    const grid = page.getByTestId("catalog-movie-grid");
    await expect(grid.getByRole("button", { name: "Filter Codec: HEVC" }).first()).toBeVisible();
    await expectSoft(page, width);
    await picture(page, "movies");
    if (width < 576) expect(await small(grid.getByRole("button", { name: /^Filter / }))).toEqual([]);
    await grid.getByRole("button", { name: "Details layout" }).click();
    await expectSoft(page, width);
    await picture(page, "movies-details");

    await page.goto("/#/title/movie-0");
    await expect(page.locator(".tantalar-title__meta").getByText("HDR")).toBeVisible();
    await expectSoft(page, width);
    // Artwork is dark in every theme, so its tags keep the dark colours.
    expect((await styleOf(page.locator(".tantalar-title__meta [data-codec=hevc]"))).color).toBe("rgb(255, 145, 189)");
    await picture(page, "title");
    await page.getByRole("button", { name: /^Versions of/ }).click();
    await expect(page.getByRole("menuitem").first()).toBeVisible();
    await expectSoft(page, width);
    await picture(page, "title-versions");
  });
}

test("a tag that filters answers the pointer and shows the keyboard focus", async ({ page }) => {
  await prepare(page, "dark", 1440);
  await page.goto("/#/movies");
  const tag = page.getByTestId("catalog-movie-grid").getByRole("button", { name: "Filter Codec: HEVC" }).first();
  await expect(tag).toBeVisible();
  await page.mouse.move(0, 0);
  const rest = (await styleOf(tag)).fill;
  await tag.hover();
  await expect.poll(async () => (await styleOf(tag)).fill).not.toBe(rest);
  await page.keyboard.press("Tab");
  await tag.focus();
  expect(await tag.evaluate(node => getComputedStyle(node).outlineStyle)).toBe("solid");
  await picture(page, "focus");
});

test("a standalone status keeps its icon outside a tag", async ({ page }) => {
  await prepare(page, "dark", 1440);
  await page.goto("/#/admin/extensions");
  const state = page.locator(".tantalar-extension-health .tantalar-status").first();
  await expect(state).toBeVisible();
  expect(await state.evaluate(node => ({ fill: getComputedStyle(node).backgroundColor, dot: getComputedStyle(node.querySelector(".tantalar-status__mark")!).borderRadius }))).toEqual({ fill: "rgba(0, 0, 0, 0)", dot: "50%" });
  await picture(page, "icon-state");
});
