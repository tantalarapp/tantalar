import { expect, test } from "@playwright/test";
import { fillSafely, signIn } from "./helpers";
import { serveTitleLists } from "./managed-title";
import { BUILT_IN_THEMES } from "../apps/web/src/theme/tokens";

test("movie cards, details and playback retain metadata across widths and themes", async ({ page }) => {
  const item = {
    fileId: "f-mkv-hevc-dts", itemKey: "mkv-item", title: "The Last Observatory", kind: "movie", libraryId: "lib-main",
    year: 2026, overview: "An astronomer returns to a remote observatory to complete an interrupted survey.",
    metadataSnapshot: {
      kind: "movie", provider: "tmdb", externalId: "tmdb-1", name: "The Last Observatory", year: 2026,
      runtimeMinutes: 101, releaseDate: "2026-08-01", genres: ["Drama", "Mystery"], certification: "PG",
      rating: 7.5, voteCount: 42, status: "Released",
    },
  };
  let scheme = "dark";
  let tokens: Record<string, string> = {};
  await page.route("**/api/v1/users/*/ui-preferences", (route) => route.fulfill({ json: { preferences: { colorScheme: scheme, tokenOverrides: tokens } } }));
  const credited = { ...item, watched: true, metadataSnapshot: { ...item.metadataSnapshot,
    actors: ["Sam Lee"], directors: ["Alex Brown"], externalIds: { imdb: "tt1234567" } } };
  await page.route(url => url.pathname === "/api/v1/library", (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("view") === "discover") return route.fulfill({ json: {
      items: [credited], shelves: [{ id: "new", title: "New in your library", fileIds: [item.fileId] }],
    } });
    if (query.get("person") === "Sam Lee") return route.fulfill({ json: { items: [credited], total: 1, pageSize: 60 } });
    return route.fulfill({ json: { items: [item], total: 1, collections: [], continueWatching: [] } });
  });
  await signIn(page);
  // A click on a shelf seeds the title query. Keep the credits, links and viewer state.
  await page.getByTestId("home-new-" + item.fileId).click();
  await expect(page.getByRole("button", { name: "Watched: The Last Observatory" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("link", { name: "IMDb" })).toHaveAttribute("href", "https://www.imdb.com/title/tt1234567/");
  await page.getByRole("link", { name: "Sam Lee", exact: true }).click();
  await expect(page.getByTestId("person-count")).toHaveText("1 title in your library");
  await expect(page.getByTestId("person-item-" + item.fileId)).toBeVisible();
  for (const theme of ["dark", "light", "preset"]) {
    scheme = theme === "light" ? "light" : "dark";
    tokens = theme === "preset" ? { ...BUILT_IN_THEMES.find((preset) => preset.id === "graphite")!.tokens } : {};
    await page.goto("/#/movies");
    await page.reload();
    await expect(page.getByRole("button", { name: "Play The Last Observatory", exact: true })).toBeVisible();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      const details = page.getByRole("link", { name: "Details for The Last Observatory" });
      await details.focus();
      await details.press("Enter");
      await expect(page).toHaveURL(/#\/title\/f-mkv-hevc-dts$/);
      const title = page.getByTestId("title-page");
      await expect(title.getByRole("heading", { level: 1, name: "The Last Observatory" })).toBeFocused();
      await expect(title.getByText("2026 · 101 min · PG")).toBeVisible();
      await expect(title.getByText("Drama, Mystery")).toBeVisible();
      await expect(title.getByRole("img", { name: "The Last Observatory backdrop unavailable" })).toBeVisible();
      await expect(title.getByRole("button", { name: "Play The Last Observatory", exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: `../artifacts/movie-metadata-${theme}-${width}.png`, animations: "disabled" });
      await title.getByRole("button", { name: "Back", exact: true }).press("Enter");
      await expect(page).toHaveURL(/#\/movies$/);
      await expect(page.getByRole("link", { name: "Details for The Last Observatory" })).toBeFocused();
    }
  }
  await page.getByRole("button", { name: "Play The Last Observatory", exact: true }).click();
  await expect(page.getByTestId("player-page")).toBeVisible();
  await expect(page.getByRole("heading", { name: "The Last Observatory" })).toBeVisible();
  await expect(page.getByText("2026 · 101 min", { exact: true })).toBeVisible();
  // Leave the player before Playwright closes the page and strands its transcode worker.
  await expect(page.getByTestId("player-page")).toHaveAttribute("data-mode", /^(direct|hls)$/);
  const closed = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes("/api/v1/playback-session/"));
  await page.goto("/#/home");
  await closed;
});

test("Control uses the same movie facts in discovery and managed details", async ({ page }) => {
  const item = {
    id: "movie-1", kind: "movie", externalId: "tmdb-1", provider: "tmdb", title: "The Last Observatory",
    year: 2026, overview: "An astronomer completes a survey.", monitored: true, acquisitionState: "wanted",
    metadataSnapshot: { runtimeMinutes: 101, genres: ["Drama"], certification: "PG", releaseDate: "2026-08-01", status: "Released", rating: 7.5, voteCount: 42 },
  };
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", (route) => route.fulfill({ json: { items: [item], total: 1, tags: [], facets: {} } }));
  await page.route("**/api/v1/acquisition/managed/movie/movie-1", (route) => route.fulfill({ json: { item, files: [] } }));
  await serveTitleLists(page, () => ({ item: { ...item, episodes: [] }, files: [] }));
  await page.route("**/api/v1/acquisition/search?**", (route) => route.fulfill({ json: { candidates: [item] } }));
  await signIn(page);
  await page.goto("/#/admin/media/discover");
  await fillSafely(page.getByRole("textbox", { name: "Title", exact: true }), "Observatory");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByText("Movie · 2026 · 101 min · PG · 7.5/10", { exact: true })).toBeVisible();
  await expect(page.getByText("Managed, no file", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "The Last Observatory: view details" }).click();
  const pane = page.getByRole("dialog", { name: "The Last Observatory" });
  await expect(pane.getByText("2026 · 101 min · PG")).toBeVisible();
  await expect(pane.getByRole("button", { name: "Search releases", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goto("/#/admin/media/managed");
  await page.setViewportSize({ width: 390, height: 1000 });
  await expect(page.getByRole("button", { name: "Filter Year: 2026", exact: true })).toBeVisible();
  await page.getByRole("listitem", { name: "The Last Observatory, show details" }).press("Enter");
  await expect(pane.getByText("2026 · 101 min · PG")).toBeVisible();
  await pane.getByRole("link", { name: "Edit title" }).click();
  await expect(page).toHaveURL(/#\/admin\/media\/managed\/movie\/movie-1$/);
  await expect(page.getByText("Movie · 2026 · 101 min · PG", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("The Last Observatory");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
});

test("Media lets an administrator match an imported movie and edit just its title", async ({ page }) => {
  const file = { fileId: "f-mkv-hevc-dts", itemKey: "existing:4be1c0de", title: "Imported file", kind: "movie", libraryId: "lib-main" };
  const candidate = { provider: "tmdb", externalId: "429", title: "The Last Observatory", kind: "movie", year: 2025 };
  const item = { ...candidate, id: "movie-tmdb-429", monitored: false, episodes: [], manualFields: [], wantedVersionProfileIds: ["default"] };
  let match: unknown;
  let edit: unknown;
  await page.route(url => url.pathname === "/api/v1/library", route =>
    route.fulfill({ json: { items: [file], total: 1, collections: [], continueWatching: [] } }));
  await page.route("**/api/v1/acquisition/managed/movie/existing%3A4be1c0de", route =>
    route.fulfill({ status: 404, json: { error: "Managed item not found." } }));
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => route.fulfill({ json: { items: [item] } }));
  await page.route("**/api/v1/acquisition/search?**", route => route.fulfill({ json: { candidates: [candidate] } }));
  await page.route("**/api/v1/acquisition/managed/movie/movie-tmdb-429/match", route => {
    match = route.request().postDataJSON();
    file.itemKey = item.id;
    file.title = item.title;
    return route.fulfill({ json: { matched: true, itemKey: item.id } });
  });
  await page.route("**/api/v1/acquisition/managed/movie/movie-tmdb-429", route => {
    if (route.request().method() === "PATCH") {
      const fields = route.request().postDataJSON();
      edit = fields;
      file.title = fields.title;
      return route.fulfill({ json: { updated: true } });
    }
    return route.fulfill({ json: { item, files: [file] } });
  });

  await signIn(page);
  await page.goto("/#/movies");
  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "Edit Imported file" }).click();
  await page.getByRole("menuitem", { name: "Edit metadata…" }).click();
  await dialog.getByRole("button", { name: "Correct match" }).click();
  await dialog.getByRole("button", { name: "Use this movie" }).click();
  await expect(dialog).toHaveCount(0);
  expect(match).toEqual({ fileId: file.fileId, versionId: "default" });

  await page.getByRole("button", { name: "Edit The Last Observatory" }).click();
  await page.getByRole("menuitem", { name: "Edit metadata…" }).click();
  await fillSafely(dialog.getByRole("textbox", { name: "Title", exact: true }), "Observatory Extended");
  await dialog.getByRole("button", { name: "Save metadata" }).click();
  await expect(dialog).toHaveCount(0);
  expect(edit).toEqual({ title: "Observatory Extended" });
  await expect(page.getByRole("link", { name: "Details for Observatory Extended" })).toBeVisible();
});
