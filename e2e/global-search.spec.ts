import { expect } from "@playwright/test";
import { fillSafely, signIn, test } from "./helpers";

const managed = {
  id: "movie-tmdb-1000", kind: "movie", title: "The Last Observatory", year: 2026, monitored: true,
  provider: "tmdb", externalId: "1000", localFileCount: 0,
};
const scanned = {
  fileId: "existing:e2e", libraryId: "movies", itemKey: "existing:e2e",
  path: "/media/Movies/Observatory Nights (1999)/Observatory Nights (1999).mkv",
  quality: "unknown", method: "existing", importedAt: "2026-12-15T10:00:00.000Z",
};

test("header search combines library and provider titles and opens Discover", async ({ page }) => {
  await page.route("**/api/v1/users/*/ui-preferences", (route) =>
    route.fulfill({ json: { preferences: { colorScheme: "dark" } } }));
  // One running job keeps the activity indicator in the header, beside the search.
  await page.route("**/api/v1/jobs/runs?**", (route) => route.fulfill({ json: { runs: [{
    id: "run", jobKey: "core::maintenance", name: "Maintenance", state: "running", trigger: "manual", startedAt: new Date().toISOString(),
  }], total: 1 } }));
  await page.route("**/api/v1/acquisition/managed?**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("view") === "identities") return route.fulfill({ json: { items: [] } });
    return route.fulfill({ json: { items: [managed], total: 1, tags: [] } });
  });
  await page.route("**/api/v1/catalog/page?**", (route) =>
    route.fulfill({ json: { items: [scanned], page: 1, pageSize: 40, total: 1, totalPages: 1 } }));
  const providerQueries: string[] = [];
  let providerDown = true;
  await page.route("**/api/v1/acquisition/search?**", (route) => {
    providerQueries.push(new URL(route.request().url()).searchParams.get("query") ?? "");
    if (providerDown) return route.fulfill({ status: 503, json: { error: "Metadata is unavailable." } });
    return route.fulfill({ json: { candidates: [
      { kind: "movie", provider: "tmdb", externalId: "1000", title: "The Last Observatory", year: 2026, overview: "" },
      { kind: "series", provider: "tmdb", externalId: "77", title: "Observatory Park", year: 2025, overview: "" },
    ] } });
  });
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && /\/api\/v1\/(acquisition|queue|downloads)/.test(request.url())) writes.push(request.url());
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  await page.goto("/#/admin");
  await expect(page.getByTestId("activity-indicator")).toBeVisible();
  const search = page.getByRole("combobox", { name: "Search titles and settings" });
  // The search loads after the header, and it owns the "/" shortcut.
  await expect(search).toBeVisible();
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await fillSafely(search, "Observatory");
  const panel = page.getByTestId("global-search-panel");
  await expect(panel.getByText("The Last Observatory")).toBeVisible();
  await expect(panel.getByText("Observatory Nights (1999)")).toBeVisible();
  await expect(panel.getByText("Managed, no file")).toBeVisible();
  await expect(panel.getByTestId("global-search-provider-error")).toBeVisible();
  await expect(panel.getByText("The Last Observatory")).toBeVisible();

  providerDown = false;
  await panel.getByRole("button", { name: "Try again" }).click();
  await expect(panel.getByText("Observatory Park")).toBeVisible();
  // The provider copy of a library title appears once.
  await expect(panel.getByText("The Last Observatory")).toHaveCount(1);
  await expect(panel.getByTestId("global-search-privacy")).toContainText("Typing never adds or downloads a title.");
  expect(providerQueries.every((query) => query.length >= 3)).toBe(true);
  expect(writes).toEqual([]);

  await search.press("Enter");
  await expect(page).toHaveURL(/#\/admin\/media\/discover\?q=Observatory$/);
  await expect(page.getByPlaceholder("Movie or series title")).toHaveValue("Observatory");
  expect(writes).toEqual([]);

  // The header can repeat a query after a manual search in Discover.
  const title = page.getByPlaceholder("Movie or series title");
  await fillSafely(title, "Forest");
  await title.press("Enter");
  await expect.poll(() => providerQueries.includes("Forest")).toBe(true);
  await fillSafely(search, "Observatory");
  await search.press("Enter");
  await expect(title).toHaveValue("Observatory");

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator("header").getByText("Setup", { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("activity-indicator")).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "Search titles and settings" }).click();
    await fillSafely(page.getByRole("combobox", { name: "Search titles and settings" }), "Observatory");
    await expect(page.getByTestId("global-search-panel").getByText("Observatory Park")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("combobox", { name: "Search titles and settings" })).toHaveCount(0);
  }
});

test("Control search opens specific tabs without searching TMDB", async ({ page }) => {
  const providerQueries: string[] = [];
  await page.route("**/api/v1/acquisition/search?**", route => {
    providerQueries.push(route.request().url());
    return route.fulfill({ json: { candidates: [] } });
  });
  await signIn(page);
  await page.goto("/#/admin");
  const input = page.getByRole("combobox", { name: "Search titles and settings" });
  for (const [query, tab] of [["wanted", "Wanted"], ["queue", "Queue"], ["rename files", "Rename"], ["recycle", "Recycle bin"], ["job runs", "Runs"]] as const) {
    await fillSafely(input, query);
    await input.press("Enter");
    await expect(page.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
  }
  await fillSafely(input, "theme settings");
  await page.getByRole("option", { name: /Appearance/ }).click();
  await expect(page).toHaveURL(/#\/admin\/system\/appearance$/);
  expect(providerQueries).toEqual([]);
});
