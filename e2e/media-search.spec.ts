import { expect } from "@playwright/test";
import { fillSafely, signIn, test } from "./helpers";

const film = { fileId: "find-1", itemKey: "movie-tmdb-1000", kind: "movie", libraryId: "movies", title: "The Last Observatory", year: 2026 };

test("Media header search finds titles and people on a desktop and a phone", async ({ page }) => {
  const asked: string[] = [];
  await page.route(url => url.pathname === "/api/v1/library" && url.searchParams.has("find"), (route) => {
    const text = new URL(route.request().url()).searchParams.get("find")!;
    asked.push(text);
    return route.fulfill({ json: text === "nothing" ? { items: [], total: 0, people: [], peopleFirst: false }
      : { items: [film], total: 1, people: [{ name: "Ada Observer", fileId: film.fileId, titles: 1 }], peopleFirst: false } });
  });
  await signIn(page);
  await page.goto("/#/home");
  const search = page.getByRole("combobox", { name: "Search movies, series and people" });
  await expect(search).toBeVisible();
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await fillSafely(search, "nothing");
  await expect(page.getByText("Nothing in your library matches “nothing”.")).toBeVisible();
  await fillSafely(search, "obs");
  await expect(page.getByRole("option")).toHaveCount(2);
  await search.press("Enter");
  await expect(page).toHaveURL(/#\/title\/find-1$/);
  expect(asked).toContain("obs");

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await page.goto("/#/home");
    const button = page.getByRole("button", { name: "Search movies, series and people" });
    await expect(button).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("activity-indicator")).toBeInViewport({ ratio: 1 });
    await button.click();
    await expect(search).toBeFocused();
    await fillSafely(search, "obs");
    // The panel fills the screen below the header, also inside the header's backdrop filter.
    expect(await page.getByTestId("media-search-panel").boundingBox()).toEqual({ x: 0, y: 64, width, height: 636 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await page.getByRole("option", { name: /Ada Observer/ }).click();
    await expect(page).toHaveURL(/#\/people\/Ada%20Observer$/);
    await expect(button).toBeVisible();
  }
});
