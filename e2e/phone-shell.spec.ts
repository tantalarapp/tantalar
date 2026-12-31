import { expect } from "@playwright/test";
import { fillSafely, signIn, test } from "./helpers";

for (const scheme of ["dark", "light"]) {
  test(`Control navigation, tabs and Discover stay usable on phones in ${scheme} mode`, async ({ page }) => {
    const check = async (label: string) => {
      if (process.env.TANTALAR_E2E_SHOTS) {
        await page.screenshot({
          path: `${process.env.TANTALAR_E2E_SHOTS}/${scheme}-${label}.png`,
          animations: "disabled",
        });
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    };
    await page.route("**/api/v1/users/*/ui-preferences", (route) =>
      route.fulfill({ json: { preferences: { colorScheme: scheme } } }),
    );
    await page.route("**/api/v1/jobs/runs?**", (route) =>
      route.fulfill({
        json: {
          runs: [
            {
              id: "run",
              jobKey: "core::maintenance",
              name: "Maintenance",
              state: "running",
              trigger: "manual",
              startedAt: new Date().toISOString(),
            },
          ],
          total: 1,
        },
      }),
    );
    await page.route("**/api/v1/indexers", (route) =>
      route.fulfill({
        json: {
          indexers: [
            {
              id: "fixture",
              name: "Example",
              protocol: "newznab",
              baseUrl: "https://example.invalid",
              priority: 1,
              enabled: true,
            },
          ],
        },
      }),
    );
    let searches = 0;
    await page.route("**/api/v1/acquisition/search?**", (route) => {
      searches++;
      return route.fulfill({
        status: 503,
        json: { code: "rate_limited", retryAfterSeconds: 60, source: "gateway", error: "Please wait" },
      });
    });
    await page.setViewportSize({ width: 430, height: 900 });
    await signIn(page);
    for (const width of [320, 360, 430]) {
      await page.setViewportSize({ width, height: 900 });
      await check("home-" + width);
      await expect(page.getByTestId("open-control")).toBeInViewport({ ratio: 1 });
    }
    await page.goto("/#/admin");
    await expect(page.getByTestId("control-overview-dashboard")).toBeVisible();
    await expect(page.getByTestId("activity-indicator")).toBeVisible();
    for (const width of [1280, 320, 390, 430]) {
      await page.setViewportSize({ width, height: 900 });
      await check("overview-" + width);
      await expect(page.getByTestId("back-to-media")).toBeInViewport({ ratio: 1 });
    }
    await page.getByRole("button", { name: "Navigation menu" }).click();
    const group = page.getByTestId("control-nav-acquisition");
    await group.click();
    await expect(group).toHaveAttribute("aria-expanded", "true");
    await expect(page).toHaveURL(/#\/admin$/);
    await check("menu");
    await page.getByTestId("control-nav-acquisition-indexers").click();
    await expect(page.getByRole("tab", { name: "Indexers" })).toBeVisible();
    await expect(page.getByText("Example", { exact: true }).first()).toBeVisible();
    await check("indexers");
    const tabs = page.getByRole("tablist", { name: "Acquisition setup and operations" });
    expect(await tabs.getByRole("tab").evaluateAll((items) => new Set(items.map((item) => item.offsetTop)).size)).toBe(
      1,
    );
    await page.setViewportSize({ width: 320, height: 800 });
    await expect(page.getByRole("button", { name: "Large tiles layout" })).toBeInViewport({ ratio: 1 });
    await check("indexers-small");
    await page.setViewportSize({ width: 360, height: 800 });
    await fillSafely(page.getByLabel("Filter indexers", { exact: true }), "The Odyssey extended edition 2026");
    await expect(page.getByText(/No matching indexers/)).toBeVisible();
    await expect(page.getByText("No indexers added")).toHaveCount(0);
    await check("filtered");
    await page.getByRole("button", { name: "Details layout" }).click();
    await check("details");
    await expect(page.getByRole("status").getByRole("button", { name: "Clear search" })).toBeInViewport({ ratio: 1 });
    await page.goto("/#/admin/acquisition/downloads");
    const downloads = tabs.getByRole("tab", { name: "Downloads" });
    await expect(downloads).toHaveAttribute("aria-selected", "true");
    await expect(downloads).toBeInViewport({ ratio: 1 });
    await check("downloads");
    await page.goto("/#/admin/media/discover");
    const input = page.getByPlaceholder("Movie or series title");
    await fillSafely(input, "The Odyssey");
    expect(searches).toBe(0);
    const search = page.getByRole("button", { name: "Search", exact: true });
    await search.click();
    await expect(page.getByText(/Tantalar gateway request limit reached/)).toBeVisible();
    await expect(search).toBeDisabled();
    await expect(input).toHaveValue("The Odyssey");
    expect(searches).toBe(1);
    await check("discover");
    await page.setViewportSize({ width: 1280, height: 900 });
    await check("desktop-discover");
  });
}

test("Discover offers writable import destinations only", async ({ page }) => {
  await page.route("**/api/v1/users/*/ui-preferences", route =>
    route.fulfill({ json: { preferences: { colorScheme: "dark" } } }));
  await page.route("**/api/v1/acquisition/search?**", route => route.fulfill({
    json: { candidates: [{ kind: "movie", title: "Test Film", provider: "tmdb", externalId: "tmdb-1", year: 2026 }] },
  }));
  let checks = 0;
  await page.route("**/api/v1/acquisition/destinations?kind=movie", route =>
    route.fulfill({ json: { libraries: ++checks === 1 ? [{ id: "imports", name: "Movie imports" }] : [] } }));
  await signIn(page);
  await page.goto("/#/admin/media/discover");
  await fillSafely(page.getByPlaceholder("Movie or series title"), "Test Film");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const add = page.getByRole("button", { name: "Add", exact: true });
  await expect(add).toBeVisible();
  expect(checks).toBe(0);
  await add.click();
  const destination = page.getByLabel("Destination library", { exact: false }).first();
  await expect(destination).toHaveValue("imports");
  const submit = page.getByRole("button", { name: "Add & search manually", exact: true });
  await expect(submit).toBeEnabled();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(submit).toBeInViewport();
    if (process.env.TANTALAR_E2E_SHOTS) await page.screenshot({
      path: `${process.env.TANTALAR_E2E_SHOTS}/dark-destination-${width}.png`, animations: "disabled",
    });
  }
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await add.click();
  await expect(page.getByText(/Check the folder permissions/)).toBeVisible();
  await expect(submit).toBeDisabled();
});
