/**
 * A blocked release in the release search of a title: it stays visible in every view, on a desktop and on a phone,
 * it does not look like a rejected one, and only Allow again makes it available. Each test saves pictures in its output folder.
 */
import { expect, test, type Page } from "@playwright/test";
import { signIn, small } from "./helpers";

const ITEM = { id: "film", kind: "movie", title: "The Lighthouse Keepers", year: 2024, monitored: true, qualityProfile: "hd", tags: [], manualFields: [], episodes: [] };
const AT = "2026-12-18T12:00:00.000Z";
const release = (id: string, name: string, more: object) => ({
  releaseId: id, title: `The.Lighthouse.Keepers.2024.${name}-EXAMPLE`, kind: "nzb", sizeBytes: 7.4 * 1024 ** 3, publishedAt: "2026-12-10T12:00:00.000Z", indexerId: "indexer-1",
  quality: "1080p", videoCodec: "hevc", accepted: false, overridable: false, rank: null, reasons: [], ...more,
});
const BLOCK = { code: "blacklisted_release", message: "Rejected: release is on the blocklist" };
const blocked = release("blocked", "1080p.BluRay.DDP5.1.x265", {
  reasons: [BLOCK], blocked: { id: "b".repeat(64), since: "2026-12-20T12:00:00.000Z", reason: "Removed from Downloads. Too many articles are missing." },
  previousAttempt: { at: AT, outcome: "failed", reason: "Too many articles are missing." },
});
const others = [
  ...Array.from({ length: 30 }, (_, rank) => release(`good-${rank}`, `1080p.WEB-DL.x265.v${rank + 1}`, { accepted: true, rank, reasons: [{ code: "preferred_quality", message: "Quality matches the monitoring profile" }],
    ...(rank === 1 ? { previousAttempt: { at: AT, outcome: "failed", reason: "The archive is damaged." } } : {}) })),
  release("rejected", "2160p.WEB-DL.x265", { quality: "2160p", overridable: true, reasons: [{ code: "quality_below_profile", message: "Rejected: quality below the profile minimum" }] }),
];

async function prepare(page: Page, scheme: string, width: number, view?: string) {
  await page.setViewportSize({ width, height: 900 });
  const state = { blocked: true, allowed: [] as unknown[], grabs: 0 };
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences: { colorScheme: scheme, tokenOverrides: {}, ...(view ? { "collection:releases-grid": { view, hiddenColumns: [], density: "dense" } } : {}) } } }));
  await page.route(url => url.pathname.startsWith("/api/v1/acquisition/managed/movie/film"), async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/releases")) return route.fulfill({ json: { item: ITEM, failures: [], releases: [...(view === "details" ? [others[0], others.at(-1)] : others), state.blocked ? blocked : { ...blocked, blocked: undefined, accepted: true, rank: 30, reasons: [] }] } });
    if (path.endsWith("/allow-release")) { state.allowed.push(route.request().postDataJSON()); state.blocked = false; return route.fulfill({ json: { allowed: true } }); }
    if (path.endsWith("/grab")) state.grabs += 1;
    return route.fulfill({ json: { item: ITEM, files: [] } });
  });
  await signIn(page);
  await page.goto("/#/admin/media/releases/movie/film");
  await expect(page.getByText("Blocked", { exact: true })).toBeVisible();
  return state;
}

for (const [scheme, width] of [["dark", 1440], ["light", 1440], ["dark", 390], ["light", 390]] as const) {
  for (const view of ["list", "details", "columns", "small", "medium", "large"]) {
    test(`shows a blocked release in the ${view} view, ${scheme} at ${width}`, async ({ page }) => {
      await prepare(page, scheme, width, view === "list" ? undefined : view);
      const tag = page.getByText("Blocked", { exact: true });
      await tag.scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`${view}-${scheme}-${width}.png`), animations: "disabled" });
      const hues = await page.locator(".release-eligibility__state").evaluateAll(tags => tags.map(node => getComputedStyle(node).color));
      expect(new Set(hues).size).toBe(view === "details" ? 3 : 2);
      // The name, the state and the action are on the screen together, without a scroll to the side.
      expect(await page.locator(".tantalar-explorer table").evaluateAll(tables => tables.map(table => table.parentElement!.scrollWidth - table.parentElement!.clientWidth).filter(hidden => hidden > 0))).toEqual([]);
      for (const part of [tag, page.getByText(blocked.title), page.getByRole("button", { name: /^Allow again:/ })]) {
        const box = (await part.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      if (width === 390) expect(await small(page.getByRole("button", { name: /^Allow again:/ }))).toEqual([]);
    });
  }
}

test("filters by Blocked and allows the release again without a download", async ({ page }) => {
  const state = await prepare(page, "dark", 1440);
  await page.getByRole("button", { name: /^Filters/ }).click();
  await page.getByLabel("Eligibility", { exact: true }).first().click();
  await page.getByRole("option", { name: "Blocked" }).click();
  await expect(page.getByText(/^The\.Lighthouse\.Keepers/)).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("filtered.png"), animations: "disabled" });
  await page.getByRole("button", { name: /^Allow again:/ }).click();
  await expect.poll(() => state.allowed.length).toBe(1);
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.locator(".release-eligibility__state[data-state=accepted]").first()).toBeVisible();
  await expect(page.locator(".release-eligibility__state[data-state=blocked]")).toHaveCount(0);
  expect(state).toEqual({ blocked: false, allowed: [{ blockId: "b".repeat(64) }], grabs: 0 });
});
