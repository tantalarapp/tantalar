import { expect, test } from "@playwright/test";
import { fillSafely, signIn } from "./helpers";
import { serveTitleLists } from "./managed-title";
import { BUILT_IN_THEMES } from "../apps/web/src/theme/tokens";

for (const theme of ["dark", "light", "graphite"] as const) {
  for (const width of [390, 1440]) {
    test(`create a profile, assign a movie, and show file versions: ${theme} ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      const quality = { name: "uhd", preferredQualities: ["2160p", "1080p"], cutoff: "2160p", upgradeAllowed: true, preferProperRepack: true };
      const profiles: Array<{ id: string; name: string; qualityProfile: typeof quality | null }> = [{ id: "default", name: "Default", qualityProfile: null }];
      const movie = { id: "movie-observatory", kind: "movie", title: "The Last Observatory", year: 2026, monitored: true, destinationLibraryId: "movies", qualityProfile: "uhd", wantedVersionProfileIds: ["default"], overview: "An astronomer completes a survey.", metadataSnapshot: { runtimeMinutes: 101, genres: ["Drama"], certification: "PG", releaseDate: "2026-08-01", status: "Released", rating: 7.5, voteCount: 42 } };
      const files = () => movie.wantedVersionProfileIds.includes("four-k") ? [
        { fileId: "regular", itemKey: movie.id, libraryId: "movies", path: "/movies/Observatory 1080p.mkv", quality: "1080p", versionId: "default", versionName: "Default", showVersionBadge: true },
        { fileId: "custom", itemKey: movie.id, libraryId: "movies", path: "/movies/Observatory 2160p - 4K.mkv", quality: "2160p", versionId: "four-k", versionName: "4K", showVersionBadge: true },
      ] : [{ fileId: "regular", itemKey: movie.id, libraryId: "movies", path: "/movies/Observatory 1080p.mkv", quality: "1080p", versionId: "default", versionName: "Default", showVersionBadge: false }];
      await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: theme === "light" ? "light" : "dark", tokenOverrides: theme === "graphite" ? BUILT_IN_THEMES.find(preset => preset.id === "graphite")!.tokens : {} } } }));
      await page.route(url => url.pathname === "/api/v1/version-profiles", async route => {
        if (route.request().method() === "POST") {
          const body = route.request().postDataJSON();
          const profile = { ...body, id: "four-k" };
          profiles.push(profile);
          return route.fulfill({ status: 201, json: { profile } });
        }
        return route.fulfill({ json: new URL(route.request().url()).searchParams.has("explorer") ? { items: profiles, total: profiles.length, facets: { quality: ["Inherited", "uhd"] } } : { profiles } });
      });
      await page.route("**/api/v1/quality", route => route.fulfill({ json: { profiles: [quality], sizes: { movie: {}, series: {} }, recycleBinDays: 7 } }));
      await page.route(url => url.pathname === "/api/v1/libraries", route => route.fulfill({ json: { libraries: [{ id: "movies", name: "Movies", kind: "movie", enabled: true }] } }));
      await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => route.fulfill({ json: { items: [movie], total: 1, tags: [], facets: {} } }));
      await page.route("**/api/v1/acquisition/managed/movie/movie-observatory", async route => {
        if (route.request().method() === "PATCH") {
          Object.assign(movie, route.request().postDataJSON());
          return route.fulfill({ json: { updated: true } });
        }
        return route.fulfill({ json: { item: { ...movie, episodes: [] }, files: files() } });
      });
      await serveTitleLists(page, () => ({ item: { ...movie, episodes: [] }, files: files() }));
      await page.route("**/api/v1/catalog/page?**", route => route.fulfill({ json: { items: files(), page: 1, pageSize: 25, total: files().length, totalPages: 1 } }));
      await signIn(page);
      await page.goto("/#/admin/acquisition/versions");
      await expect(page.getByRole("table", { name: "Version profiles" }).getByRole("row", { name: /^Default/ }).getByText("Built in", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Create profile", exact: true }).click();
      const editor = page.getByRole("dialog", { name: "Create version profile" });
      await fillSafely(editor.getByRole("textbox", { name: /^Name/ }), "4K");
      await expect(editor.getByText(/new imports only/)).toBeVisible();
      await editor.getByRole("button", { name: "Save profile" }).click();
      await expect(editor).not.toBeVisible();
      await expect(page.getByRole("button", { name: "Edit 4K" })).toBeVisible();
      expect(profiles.map(profile => profile.name)).toEqual(["Default", "4K"]);
      await page.screenshot({ path: test.info().outputPath(`profiles-${theme}-${width}.png`), animations: "disabled" });
      await page.goto("/#/admin/media/managed");
      await page.getByRole("link", { name: "Edit The Last Observatory", exact: true }).click();
      const movieEditor = page.locator(".manage-page");
      await expect(movieEditor.getByLabel("Version: Default")).toHaveCount(0);
      const wanted = movieEditor.getByRole("textbox", { name: "Wanted versions", exact: true });
      await wanted.focus();
      await wanted.press("ArrowDown");
      await page.getByRole("option", { name: "4K", exact: true }).click();
      await wanted.press("Escape");
      await movieEditor.getByRole("button", { name: "Save changes" }).click();
      await expect(movieEditor.getByText("All changes saved.")).toBeVisible();
      expect(movie.wantedVersionProfileIds).toEqual(["default", "four-k"]);
      await page.reload();
      await movieEditor.getByRole("button", { name: "Files", exact: true }).click();
      await expect(movieEditor.getByLabel("Version: 4K", { exact: true })).toBeVisible();
      await movieEditor.getByRole("heading", { name: "Match a file from the library" }).scrollIntoViewIfNeeded();
      await expect(movieEditor.getByLabel("Version: Default", { exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: test.info().outputPath(`movie-${theme}-${width}.png`), animations: "disabled" });
      await movieEditor.getByRole("link", { name: "Managed titles", exact: true }).click();
      await expect(movieEditor).not.toBeVisible();
      await page.route(url => url.pathname === "/api/v1/library", route => route.fulfill({ json: { items: files().map(file => ({ ...movie, ...file })), total: 2, collections: [], continueWatching: [] } }));
      await page.goto("/#/movies");
      await expect(page.getByLabel("Version: 4K", { exact: true })).toBeVisible();
      await expect(page.getByLabel("Version: Default", { exact: true })).toBeVisible();
      await page.getByLabel("Version: 4K", { exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`catalog-${theme}-${width}.png`), animations: "disabled" });
    });
  }
}

for (const [theme, width] of [["dark", 390], ["graphite", 1440]] as const) {
  test(`confirm moving an identified Default file: ${theme} ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const movie = { id: "movie-observatory", kind: "movie", title: "The Last Observatory", year: 2026,
      monitored: true, destinationLibraryId: "movies", qualityProfile: "uhd", wantedVersionProfileIds: ["default", "four-k"] };
    const profiles = [{ id: "default", name: "Default", qualityProfile: null },
      { id: "four-k", name: "4K HDR", qualityProfile: null, destinationLibraryId: "movies-4k" }];
    const file = { fileId: "legacy-4k", itemKey: movie.id, libraryId: "movies-4k", path: "/movies-4k/Observatory 2160p.mkv",
      quality: "2160p", versionId: "default", versionName: "Default", showVersionBadge: true, videoCodec: "hevc" };
    const destination = "/movies-4k/The Last Observatory (2026)/The Last Observatory (2026) 2160p - 4K HDR.mkv";
    const moves: unknown[] = [];
    await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: {
      colorScheme: "dark", tokenOverrides: theme === "graphite" ? BUILT_IN_THEMES.find(preset => preset.id === "graphite")!.tokens : {},
    } } }));
    await page.route(url => url.pathname === "/api/v1/version-profiles", route => route.fulfill({ json: { profiles } }));
    await page.route(url => url.pathname === "/api/v1/libraries", route => route.fulfill({ json: { libraries: [
      { id: "movies", name: "Movies", kind: "movie", enabled: true }, { id: "movies-4k", name: "Movies 4K", kind: "movie", enabled: true },
    ] } }));
    await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => route.fulfill({ json: { items: [movie], total: 1, tags: [], facets: {} } }));
    await page.route("**/api/v1/acquisition/managed/movie/movie-observatory", route => route.fulfill({ json: { item: { ...movie, episodes: [] }, files: [file] } }));
    await serveTitleLists(page, () => ({ item: { ...movie, episodes: [] }, files: [file] }));
    await page.route("**/api/v1/catalog/page?**", route => route.fulfill({ json: { items: [file], page: 1, pageSize: 200, total: 1, totalPages: 1 } }));
    await page.route("**/api/v1/acquisition/managed/movie/movie-observatory/match", route => {
      const body = route.request().postDataJSON();
      if (body.previewMove) return route.fulfill({ json: { rename: { source: file.path, destination } } });
      moves.push(body);
      expect(body).toEqual({ fileId: file.fileId, versionId: "four-k", confirmMove: true, expectedPath: destination });
      file.versionId = "four-k"; file.versionName = "4K HDR"; file.path = destination;
      return route.fulfill({ json: { matched: true, itemKey: movie.id, versionId: "four-k", previousVersionId: "default" } });
    });
    await signIn(page);
    await page.goto("/#/admin/media/managed");
    await page.getByRole("link", { name: "Edit The Last Observatory", exact: true }).click();
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await page.getByRole("button", { name: "Move to version", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`movable-${theme}-${width}.png`), animations: "disabled" });
    await page.getByRole("button", { name: "Move to version", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Move file to version", exact: true });
    await expect(confirmation.getByText("Move Observatory 2160p.mkv from Default to 4K HDR?")).toBeVisible();
    await expect(confirmation.getByText("New file name: The Last Observatory (2026) 2160p - 4K HDR.mkv")).toBeVisible();
    expect(moves).toHaveLength(0);
    await page.keyboard.press("Escape");
    await expect(confirmation).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Move to version", exact: true })).toBeFocused();
    expect(moves).toHaveLength(0);
    await page.getByRole("button", { name: "Move to version", exact: true }).click();
    await expect(confirmation).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath(`confirm-${theme}-${width}.png`), animations: "disabled" });
    await confirmation.getByRole("button", { name: "Confirm move", exact: true }).click();
    await expect(confirmation).not.toBeVisible();
    await expect(page.locator(".manage-page").getByLabel("Version: 4K HDR", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Move to version", exact: true })).toHaveCount(0);
    expect(moves).toHaveLength(1);
    await expect(page.getByRole("group", { name: "File The Last Observatory (2026) 2160p - 4K HDR.mkv", exact: true })).toBeFocused();
    await page.screenshot({ path: test.info().outputPath(`moved-${theme}-${width}.png`), animations: "disabled" });
  });
}

test("a new installation offers editable presets that no movie uses", async ({ page }) => {
  await signIn(page);
  await page.goto("/#/admin/acquisition/versions");
  const table = page.getByRole("table", { name: "Version profiles" });
  await expect(table.getByRole("rowheader")).toHaveText(["Default", "1080p", "4K"]);
  await table.getByRole("button", { name: "Edit 1080p" }).click();
  const editor = page.getByRole("dialog", { name: "Edit version profile" });
  await fillSafely(editor.getByRole("textbox", { name: /^Name/ }), "Living room");
  await editor.getByRole("button", { name: "Save profile" }).click();
  await expect(editor).not.toBeVisible();
  await expect(table.getByRole("rowheader")).toHaveText(["Default", "Living room", "4K"]);
  await page.reload();
  await expect(table.getByRole("rowheader")).toHaveText(["Default", "Living room", "4K"]);
  await table.getByRole("button", { name: "More actions for Living room" }).click();
  await expect(page.getByRole("menuitem", { name: "Delete" })).toBeVisible();
  await page.keyboard.press("Escape");
  // The specs share one database, so put the preset name back.
  await table.getByRole("button", { name: "Edit Living room" }).click();
  await fillSafely(editor.getByRole("textbox", { name: /^Name/ }), "1080p");
  await editor.getByRole("button", { name: "Save profile" }).click();
  await expect(table.getByRole("rowheader")).toHaveText(["Default", "1080p", "4K"]);
});
