import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

/**
 * Watched and Unwatched in Media against the real serving plugin: manual
 * toggles on the title page, the Edit menu and episode rows, the poster mark,
 * the Movies filter, Series rows and a reload. Screenshots go to
 * TANTALAR_WATCHED_SHOTS when it is set.
 */
const shots = process.env.TANTALAR_WATCHED_SHOTS;
const MOVIE = "f-mkv-hevc-dts";

/** Other specs share the e2e server and can finish playing these files, so set a known start. */
async function ensure(page: Page, name: string, pressed: boolean) {
  const toggle = page.getByRole("button", { name: `Watched: ${name}`, exact: true });
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-pressed")) !== String(pressed)) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", String(pressed));
  // The state shows before it is saved, and the control ignores a click until then.
  await expect(toggle).not.toHaveAttribute("data-pending");
  return toggle;
}

async function shoot(page: Page, name: string) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, animations: "disabled" });
}

test("viewers mark movies and episodes watched by hand, filter by it and keep it after a reload", async ({ page }) => {
  let preferences: Record<string, unknown> = { colorScheme: "dark" };
  await page.route("**/api/v1/users/*/ui-preferences", async route => {
    if (route.request().method() === "PUT") preferences = { ...preferences, ...route.request().postDataJSON().preferences };
    await route.fulfill({ json: { saved: true, preferences } });
  });
  await signIn(page);

  // Title page toggle.
  await page.goto(`/#/title/${MOVIE}`);
  const toggle = await ensure(page, MOVIE, false);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".tantalar-title__meta")).toContainText("Watched");
  await shoot(page, "title-movie-desktop-dark");

  // The poster mark and the filter on Movies.
  await page.goto("/#/movies");
  const grid = page.getByTestId("catalog-movie-grid");
  const tile = grid.locator(".tantalar-explorer__item", { hasText: MOVIE });
  await expect(tile.locator(".tantalar-watched-mark")).toBeVisible();
  await page.reload();
  await expect(tile.locator(".tantalar-watched-mark")).toBeVisible();
  await shoot(page, "movies-desktop-dark");
  await grid.getByRole("button", { name: /^Filters/ }).click();
  await grid.getByRole("textbox", { name: "Watch status" }).click();
  await page.getByRole("option", { name: "Unwatched", exact: true }).click();
  await expect(grid.getByRole("button", { name: "Remove Watch status: Unwatched filter" })).toBeVisible();
  await expect(tile).toHaveCount(0);
  await grid.getByRole("button", { name: "Remove Watch status: Unwatched filter" }).click();
  await expect(tile).toHaveCount(1);

  // The Edit menu turns it back.
  await tile.hover();
  await tile.getByRole("button", { name: `Edit ${MOVIE}` }).click();
  await page.getByRole("menuitem", { name: "Mark as unwatched" }).click();
  await expect(tile.locator(".tantalar-watched-mark")).toHaveCount(0);

  // One episode only. These fixture files have no show folder, so each one is
  // its own Series row; tests/watched-state.test.ts covers grouped shows.
  await page.goto("/#/title/f-ep2");
  await ensure(page, "f-ep2", false);
  await page.goto("/#/title/f-ep1");
  const first = await ensure(page, "f-ep1", false);
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".tantalar-media-season__count")).toContainText("1 watched");
  await shoot(page, "title-episodes-desktop-dark");
  await page.goto("/#/series");
  const series = page.getByTestId("catalog-series-grid");
  await expect(series.locator(".tantalar-explorer__item", { hasText: "f-ep1" }).locator(".tantalar-watched-mark")).toBeVisible();
  await expect(series.locator(".tantalar-explorer__item", { hasText: "f-ep2" }).locator(".tantalar-watched-mark")).toHaveCount(0);
  await shoot(page, "series-desktop-dark");
});
