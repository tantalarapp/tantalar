import { expect, test, type Page } from "@playwright/test";
import { fillSafely, signIn } from "./helpers";

async function checkPageWidth(page: Page, selector: string) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await expect.poll(() => page.locator(selector).evaluate(element => {
    const container = element.closest(".tantalar-page-container")!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return Math.abs(box.left - container.left - (container.right - box.right));
  })).toBeLessThanOrEqual(1);
}

test("overview and release search remain usable across widths and themes", async ({ page }) => {
  let scheme = "dark";
  let tags: string[] = [];
  const item = { id: "movie-observatory", kind: "movie", title: "The Last Observatory", year: 2026, overview: "An astronomer returns to a remote observatory to complete an interrupted survey.", monitored: true, qualityProfile: "uhd", episodes: [] };
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme } } }));
  await page.route("**/api/v1/acquisition/managed/movie/movie-observatory", route => route.fulfill({ json: { item: { ...item, tags }, files: [] } }));
  await page.route("**/api/v1/acquisition/managed/movie/movie-observatory/tags", async route => { tags = route.request().postDataJSON().tags; await route.fulfill({ json: { tags } }); });
  const queries: string[] = [];
  await page.route("**/api/v1/acquisition/managed/movie/movie-observatory/releases?**", route => {
    queries.push(new URL(route.request().url()).searchParams.get("query") ?? "");
    return route.fulfill({ json: { item, failures: [], releases: [{ releaseId: "a".repeat(64), title: "The.Last.Observatory.2026.UHD.BluRay.2160p.DDP.5.1.Atmos.DV.HDR.x265-LongReleaseGroup", kind: "nzb", sizeBytes: 10 * 1024 ** 3, publishedAt: "2026-09-01T12:00:00Z", indexerId: "test", quality: "2160p", accepted: true, reasons: [{ code: "preferred_quality", message: "Quality matches the monitoring profile" }], rank: 0 }] } });
  });
  await page.route("**/api/v1/acquisition/managed/movie/movie-observatory/grab", route => route.fulfill({ status: 503, json: { error: "The download directory has insufficient free space." } }));
  await signIn(page);
  for (const theme of ["dark", "light"]) {
    scheme = theme;
    await page.goto("/#/admin");
    await page.reload();
    await expect(page.getByTestId("control-overview-dashboard")).toBeVisible();
    for (const width of [2000, 1440, 390]) {
      await page.setViewportSize({ width, height: 1050 });
      await expect(page.locator("main h1")).toHaveCount(1);
      await checkPageWidth(page, ".health-overview");
      await page.screenshot({ path: `../artifacts/overview-${theme}-${width}.png`, animations: "disabled", fullPage: true });
    }
    await page.goto("/#/admin/media/releases/movie/movie-observatory");
    await expect(page.getByRole("heading", { name: item.title, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Grab", exact: true })).toBeEnabled();
    for (const width of [2000, 1440, 390]) {
      await page.setViewportSize({ width, height: 1050 });
      await expect(page.locator("main h1")).toHaveCount(1);
      await checkPageWidth(page, ".release-page");
      await page.screenshot({ path: `../artifacts/releases-${theme}-${width}.png`, animations: "disabled", fullPage: true });
    }
  }
  await fillSafely(page.getByLabel("Search indexers"), "Observatory extended");
  await expect.poll(() => queries.at(-1)).toBe("Observatory extended");
  await page.getByRole("button", { name: "Grab", exact: true }).click();
  await expect(page.getByText("The download directory has insufficient free space.")).toBeVisible();
  await page.getByRole("button", { name: "Add tags", exact: true }).click();
  await fillSafely(page.getByLabel("New tag"), "weekend");
  await page.getByRole("button", { name: "Add tag", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove tag weekend" })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Edit tags", exact: true }).click();
  await expect(page.getByText("Tags (1)", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove tag weekend" })).toBeVisible();
});

test("Releases uses the recorded quality and server cutoff and keeps extra rejection reasons", async ({ page }) => {
  const item = { id: "film", kind: "movie", title: "Test Film", monitored: true, qualityProfile: "custom", episodes: [] };
  const shared = { code: "not_quality_upgrade", message: "Rejected: Not a quality upgrade." };
  const extra = { code: "size_exceeds_limit", message: "Rejected: Size exceeds the limit." };
  const releases = ["a", "b"].map((id, rank) => ({
    releaseId: id.repeat(64), title: `Test.Film.1080p.WEB-DL.${id}`, kind: "nzb", sizeBytes: 1024 ** 3,
    publishedAt: "2026-09-01T12:00:00Z", indexerId: "test", quality: "1080p", accepted: false, overridable: rank === 1,
    reasons: rank ? [shared, extra] : [shared], rank,
  }));
  let quality = "unknown";
  let met = false;
  await page.route("**/api/v1/acquisition/managed/movie/film", route => route.fulfill({ json: {
    item, files: [{ fileId: "copy", libraryId: "movies", path: "Test Film.mkv", quality }],
  } }));
  await page.route("**/api/v1/acquisition/managed/movie/film/releases?**", route => route.fulfill({ json: {
    item, failures: [], releases, qualityTarget: met ? { profile: "custom", installed: quality, cutoff: "720p", met } : undefined,
  } }));
  const overrides: string[][] = [];
  await page.route("**/api/v1/acquisition/managed/movie/film/grab", route => {
    overrides.push(route.request().postDataJSON().overrideReasons);
    return route.fulfill({ status: 202, json: { grabbed: true, download: { downloadId: "job", itemKey: "film", state: "queued" } } });
  });
  await signIn(page);
  await page.goto("/#/admin/media/releases/movie/film");
  await expect(page.getByText(/cannot confirm the quality/)).toBeHidden();
  await page.getByRole("button", { name: "Show file details" }).click();
  await expect(page.getByText(/cannot confirm the quality/)).toBeVisible();
  await expect(page.getByText(/Not a quality upgrade/)).toHaveCount(2);
  await expect(page.getByText("Size exceeds the limit.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Grab" })).toBeDisabled();
  await page.getByRole("button", { name: /^Override rejection of/ }).click();
  const dialog = page.getByRole("dialog", { name: "Download this rejected release?" });
  await expect(dialog.getByText("Size exceeds the limit.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await dialog.getByRole("button", { name: "Download anyway" }).click();
  await expect.poll(() => overrides).toEqual([["not_quality_upgrade", "size_exceeds_limit"]]);
  await expect(dialog).toHaveCount(0);
  quality = "1080p";
  await page.reload();
  await expect(page.getByText("Rejected", { exact: true })).toHaveCount(2);
  await expect(page.getByText(/Meets the .* target/)).toHaveCount(0);
  met = true;
  await page.reload();
  await expect(page.getByText("Meets the 720p target")).toBeVisible();
  const label = page.locator('.release-current > [data-role="file"][data-tier="fhd"]');
  await expect(label).toHaveText("1080p");
  await expect(label.locator("svg")).toHaveCount(0);
  await expect(page.getByText(/cannot confirm the quality/)).toHaveCount(0);
});
