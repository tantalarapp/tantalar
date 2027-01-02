import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

/** Real player files from the fixture server, shown as two seasons of one series. */
const episode = (season: number, number: number) => ({
  fileId: number === 1 && season === 2 ? "f-ep1" : number === 2 && season === 2 ? "f-ep2" : `s${season}e${number}`,
  itemKey: `clock/s${season}e${number}`, kind: "series", libraryId: "lib-main", title: "The Long Clock", year: 2001,
  seasonNumber: season, episodeNumber: number,
  episode: { episodeKey: `S0${season}E${String(number).padStart(2, "0")}`, title: `Hour ${number}`, runtimeMinutes: 43 },
});
const episodes = [1, 2].flatMap(season => Array.from({ length: 12 }, (_, index) => episode(season, index + 1)));
const first = episodes[0]!;

async function series(page: Page) {
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: {
    mediaFavourites: { version: 1, items: [{ key: "series:clock", fileId: first.fileId, title: first.title }] },
  } } }));
  await page.route(url => url.pathname === "/api/v1/library", route => {
    const query = new URL(route.request().url()).searchParams;
    // A lookup returns the files that it names. A grid shows one card for the series. The full library and the episode list hold each file.
    const files = query.getAll("file");
    const all = query.has("seriesOf") || query.size === 0;
    const items = all ? episodes : files.length ? episodes.filter(item => files.includes(item.fileId)) : [first];
    return route.fulfill({ json: { items, total: 1, collections: [], continueWatching: [], shelves: [] } });
  });
}
/** Hold the matching requests until the returned function runs. */
async function hold(page: Page, url: string | RegExp) {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url, async route => { await held; await route.continue().catch(() => undefined); });
  return release;
}
const playing = (page: Page) => expect.poll(() => page.getByTestId("player-video").evaluate((video: HTMLVideoElement) => video.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.2);

test("a slow stream start shows its progress and then plays", async ({ page }) => {
  await signIn(page);
  await page.clock.install();
  const release = await hold(page, "**/api/v1/hls/*/start");
  await page.goto("/#/watch/f-mkv-hevc-dts");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Preparing the stream…");
  await expect(page.locator(".tantalar-player__spinner")).toBeVisible();
  await page.clock.fastForward(4_000);
  await expect(page.getByText("If the hard disk was asleep")).toBeVisible();
  await page.clock.fastForward(6_000);
  await expect(page.getByText("This is taking longer than usual.")).toBeVisible();
  if (process.env.SHOTS) for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 720 }]) {
    await page.setViewportSize(viewport);
    await page.screenshot({ path: `${process.env.SHOTS}/slow-start-${viewport.width}.png` });
  }
  // The controls stay, because there is no picture to uncover.
  await expect(page.getByRole("button", { name: "Back to Home" })).toBeVisible();
  release();
  await playing(page);
  await expect(page.getByTestId("player-waiting")).toHaveCount(0);
});

const conversionLimit = "The server is already converting as many videos as it can. Try again when another video stops.";
for (const [scenario, error, message] of [
  ["hides technical details", "FFmpeg did not produce a playable HLS stream within 12 seconds",
    "Tantalar could not prepare this video. Try again, or choose another mode in Settings."],
  ["explains the conversion limit", conversionLimit, conversionLimit],
] as const) {
  test(`a failed stream start ${scenario} and starts again`, async ({ page }) => {
    await signIn(page);
    let refuse = true;
    await page.route("**/api/v1/hls/*/start", route => refuse
      ? route.fulfill({ status: 503, json: { error } }) : route.continue());
    await page.goto("/#/watch/f-mkv-hevc-dts");
    const alert = page.locator(".tantalar-player-stage").getByRole("alert");
    await expect(alert).toHaveCount(1);
    await expect(alert).toBeVisible();
    await expect(alert).toHaveText("Playback could not start" + message);
    await expect(page.getByText(message, { exact: true })).toHaveCount(1);
    await expect(page.locator("body")).not.toContainText(/FFmpeg|within 12 seconds/);
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toHaveCount(1);
    refuse = false;
    await retry.click();
    await playing(page);
    await expect(alert).toHaveCount(0);
  });
}

test("the Settings menu stays above the failure notice", async ({ page }) => {
  await signIn(page);
  await page.route("**/api/v1/hls/*/start", route => route.fulfill({ status: 503, json: { error: "No worker" } }));
  for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await page.goto("about:blank");
    await page.goto("/#/watch/f-mkv-hevc-dts");
    await expect(page.getByRole("alert")).toBeVisible();
    // The notice does not hide behind the controls when no menu is open.
    await page.getByRole("button", { name: "Try again" }).click({ trial: true });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const menu = page.getByRole("menu", { name: "Playback settings" });
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: /^Mode:/ }).click({ trial: true });
    // Each point of the menu belongs to the menu, not to the notice.
    expect(await menu.evaluate(element => {
      const box = element.getBoundingClientRect();
      const points = Array.from({ length: 81 }, (_, index) => [box.left + box.width * (index % 9 + 0.5) / 9, box.top + box.height * (Math.floor(index / 9) + 0.5) / 9]);
      return points.filter(([x, y]) => document.elementFromPoint(x!, y!)?.closest(".tantalar-player__notice")).length;
    })).toBe(0);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/failure-menu-${viewport.width}.png` });
  }
});

test("a direct file that does not arrive can start again", async ({ page }) => {
  await signIn(page);
  // e2e/admin.spec.ts saves the end of this file as its position, and a retry at the end stays paused.
  await page.route("**/api/v1/library/f-ep1/resume", route => route.fulfill({ json: { resumePoint: null } }));
  await page.clock.install();
  await page.route("**/api/v1/stream/**", () => undefined, { times: 1 });
  await page.goto("/#/watch/f-ep1");
  await expect(page.getByRole("status")).toHaveText("Loading the video…");
  await page.clock.fastForward(10_000);
  await expect(page.getByText("If the hard disk was asleep")).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await playing(page);
});

test("Back returns to the series details with the season, position and focus", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await series(page);
  await signIn(page);
  await page.goto("/#/favourites");
  await page.getByRole("link", { name: "Details for The Long Clock" }).click();
  await page.getByRole("combobox", { name: "Season" }).click();
  await page.getByRole("option", { name: "Season 2" }).click();
  const play = page.getByRole("button", { name: "Play S02E01 Hour 1" });
  await play.scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 200));
  const scroll = await page.evaluate(() => window.scrollY);
  expect(scroll).toBeGreaterThan(100);
  await play.click();
  await playing(page);
  await page.mouse.move(300, 300);
  await page.getByRole("button", { name: "Back to details" }).click();
  await expect(page.getByTestId("title-page")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Season" })).toHaveValue("Season 2");
  await expect(play).toBeFocused();
  expect(Math.abs(await page.evaluate(() => window.scrollY) - scroll)).toBeLessThanOrEqual(2);
  // The details keep their own way back.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByTestId("favourites-page")).toBeVisible();
});

test("Back leaves the player after the next episode started by itself", async ({ page }) => {
  await series(page);
  await signIn(page);
  await page.goto("/#/title/f-ep1");
  await page.getByRole("button", { name: "Play S02E01 Hour 1" }).click();
  await playing(page);
  await page.getByTestId("player-video").evaluate((video: HTMLVideoElement) => { video.currentTime = video.duration - 0.3; });
  await expect(page).toHaveURL(/#\/watch\/f-ep2$/, { timeout: 15_000 });
  await playing(page);
  await page.goBack();
  await expect(page.getByTestId("title-page")).toBeVisible();
});

test("Back returns to Favourites, and a direct link still opens Home", async ({ page }) => {
  await series(page);
  await signIn(page);
  await page.goto("/#/favourites");
  await page.getByRole("link", { name: "Details for The Long Clock" }).hover();
  await page.getByRole("button", { name: "Edit The Long Clock" }).click();
  await page.getByRole("menuitem", { name: "Play", exact: true }).click();
  await page.getByRole("button", { name: "Back to Favourites" }).click();
  await expect(page.getByTestId("favourites-page")).toBeVisible();
  await page.goto("about:blank");
  await page.goto("/#/watch/f-ep1");
  await page.getByRole("button", { name: "Back to Media" }).click();
  await expect(page).toHaveURL(/#\/home$/);
});
