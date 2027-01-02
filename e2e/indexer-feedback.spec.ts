import { expect } from "@playwright/test";
import { chooseScheme, signIn, test } from "./helpers";

for (const width of [390, 1440]) {
  test(`indexer checks stay visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.route("**/api/v1/indexers", route => route.fulfill({ json: { indexers: [{
      id: "fixture", name: "Example Index", protocol: "newznab", baseUrl: "https://example.invalid",
      hasApiKey: true, priority: 1, enabled: true, limits: { maxSearchesPerWindow: 30, windowMs: 60000 },
      allowance: { reason: "provider", remainingWindow: null, recoverAt: null },
    }] } }));
    let editor = false;
    await page.route("**/api/v1/indexers/fixture/test", route => route.fulfill({
      json: editor ? { ok: false, code: "auth_failed", detail: "private-value" } : { ok: true },
    }));
    await signIn(page);
    await page.goto("/#/admin/acquisition/indexers");
    const row = page.getByTestId("indexer-fixture");
    await row.getByRole("button", { name: "Test" }).click();
    await expect(row.getByText(/Connection successful.*pause/)).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`indexers-${width}.png`), animations: "disabled" });
    editor = true;
    await row.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByRole("form").getByText(/did not accept the API key/)).toBeInViewport({ ratio: 1 });
    await expect(page.getByText(/private-value/)).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(`editor-${width}.png`), animations: "disabled" });
  });
}

for (const scheme of ["dark", "light"] as const) for (const width of [390, 1440]) {
  test(`a new indexer can be tested before it is saved at ${width}px (${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const sent: string[] = [];
    page.on("request", request => { if (request.method() !== "GET" && request.url().includes("/api/v1/indexers")) sent.push(new URL(request.url()).pathname); });
    let answer: () => void = () => undefined;
    let found = false;
    await page.route("**/api/v1/indexers", route => route.fulfill({ json: { indexers: [] } }));
    await page.route("**/api/v1/indexers/test", async route => {
      await new Promise<void>(resolve => { answer = resolve; });
      await route.fulfill({ json: found ? { ok: true } : { ok: false, code: "unavailable", detail: "provider returned HTTP 404" } });
    });
    await signIn(page);
    await page.goto("/#/admin/system/appearance");
    await chooseScheme(page, scheme);
    await page.goto("/#/admin/acquisition/indexers");
    await page.getByRole("button", { name: "Add indexer" }).first().click();
    const form = page.getByRole("form", { name: "Add indexer" });
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`draft-${name}-${width}-${scheme}.png`), animations: "disabled" });
    await form.getByLabel(/^Name/).fill("Example Index with a long name");
    await form.getByLabel(/^Base URL/).fill("https://index.example.invalid/wrong");
    await form.getByLabel("API key", { exact: true }).fill("fixture-key");
    await shot("idle");
    const button = form.getByRole("button", { name: "Test connection" });
    await button.click();
    await expect(form.getByText("Testing connection…")).toBeInViewport({ ratio: 1 });
    await shot("busy");
    answer();
    await expect(form.getByRole("alert")).toContainText("there is no indexer at this address (HTTP 404)");
    await expect(form.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await shot("missing");
    await form.getByLabel(/^Base URL/).fill("https://index.example.invalid/api");
    await expect(form.getByRole("alert")).toHaveCount(0);
    found = true;
    await button.click();
    await expect(form.getByText("Testing connection…")).toBeVisible();
    answer();
    await expect(form.getByText("Connection successful. Save the indexer to use it.")).toBeInViewport({ ratio: 1 });
    await shot("success");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(sent).toEqual(["/api/v1/indexers/test", "/api/v1/indexers/test"]);
  });
}

for (const scheme of ["dark", "light"] as const) for (const width of [390, 1440]) {
  test(`paused indexers show their cause in each view at ${width}px (${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const base = { protocol: "newznab", hasApiKey: true, priority: 25, enabled: true, categories: [], tags: [], searchModes: { interactive: true, automatic: true },
      limits: { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0, checkNewUploads: true, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 }, manualFrom: null };
    let paused = true;
    await page.route("**/api/v1/indexers", route => route.fulfill({ json: { indexers: [
      { ...base, id: "a", name: "Example Index", baseUrl: "https://api.index.example.invalid", contact: { state: "ok", at: at(-4) }, limits: { ...base.limits, maxSearchesPerWindow: 20, windowMs: 3_600_000 },
        allowance: { reason: paused ? "window" : null, remainingWindow: paused ? 0 : 14, recoverAt: paused ? at(37) : null }, manualFrom: paused ? at(37) : null },
      { ...base, id: "b", name: "Second Index with a long name for a narrow page", protocol: "torznab", baseUrl: "https://second.example.invalid/api/v2/indexers/all", contact: { state: paused ? "limited" : "ok", at: at(-9) },
        allowance: { reason: paused ? "provider" : null, remainingWindow: null, recoverAt: paused ? at(26 * 60) : null }, manualFrom: paused ? at(26 * 60) : null },
      { ...base, id: "c", name: "Third Index", baseUrl: "https://third.example.invalid", contact: { state: "unreachable", at: at(-2) }, allowance: { reason: null, remainingWindow: null, recoverAt: null } },
    ] } }));
    await page.route("**/api/v1/indexers/a/activity", route => route.fulfill({ json: {
      day: { automatic: 212, manual: 9, test: 2, link: 1, found: 21, empty: 174, failed: 3 }, waitingTitles: 168,
      recent: [
        { title: "The Example Show S02E05", kind: "series", id: "show", episodeKey: "S02E05", at: at(-4), automatic: true, outcome: "empty", requests: 1, retryAt: at(48 * 60) },
        { title: "A Film with a Very Long Name That Needs More Than One Line", kind: "movie", id: "film", at: at(-6), automatic: true, outcome: "unsuitable", requests: 2, retryAt: at(24 * 60) },
        { title: "Another Film", kind: "movie", id: "other", at: at(-12), automatic: true, outcome: "failed", requests: 1, retryAt: null },
        { title: "Typed search", at: at(-31), automatic: false, outcome: "found", requests: 1, retryAt: null },
      ],
    } }));
    await signIn(page);
    await page.goto("/#/admin/system/appearance");
    await chooseScheme(page, scheme);
    await page.goto("/#/admin/acquisition/indexers");
    const warning = page.getByRole("status", { name: "Paused indexers" });
    await expect(warning.getByRole("listitem")).toHaveCount(2);
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}-${width}-${scheme}.png`), animations: "disabled", fullPage: true });
    for (const view of await page.getByRole("button", { name: / layout$/ }).all()) {
      await view.click();
      const cause = page.getByTestId("indexers-grid").getByText(/^Account search limit · Until (?:[^,]+, )?\d{2}:\d{2}/).first();
      await expect(cause).toBeVisible();
      // Visible without a sideways scroll, inside the page and its own table.
      const box = (await cause.boundingBox())!;
      const grid = (await page.getByTestId("indexers-grid").boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(grid.x);
      expect(box.x + box.width).toBeLessThanOrEqual(grid.x + grid.width + 1);
      expect(await cause.evaluate(node => node.scrollWidth <= node.clientWidth + 1 || getComputedStyle(node).display === "inline")).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      // A long address stays inside its card.
      expect(await page.getByTestId("indexers-grid").evaluate(grid => [...grid.querySelectorAll(".tantalar-explorer__basics > div")]
        .filter(value => value.scrollWidth > value.clientWidth + 1).length)).toBe(0);
      await shot(`view-${await view.getAttribute("aria-label")}`);
    }
    await page.getByRole("button", { name: "Activity of Example Index" }).click();
    const pane = page.getByRole("dialog", { name: "Example Index activity" });
    await expect(pane.getByText("Another Film")).toBeVisible();
    await shot("activity");
    await pane.getByText("Typed search").scrollIntoViewIfNeeded();
    await shot("activity-end");
    await pane.getByRole("button", { name: "Close indexer activity" }).click();
    await page.getByRole("button", { name: "Change limits of Example Index" }).click();
    await expect(page.getByLabel("Search limit", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    paused = false;
    await page.reload();
    await expect(page.getByTestId("indexers-grid").getByText("14 of 20 searches left in 1 hour").first()).toBeVisible();
    await expect(warning.getByRole("listitem")).toHaveCount(0);
  });
}

for (const scheme of ["dark", "light"] as const) for (const width of [390, 1440]) {
  test(`the check of new uploads is clear at ${width}px (${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const base = { protocol: "newznab", hasApiKey: true, priority: 25, enabled: true, categories: [], tags: [], searchModes: { interactive: true, automatic: true }, contact: { state: "ok", at: at(-4) }, manualFrom: null,
      limits: { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0, checkNewUploads: true, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 } };
    await page.route("**/api/v1/indexers", route => route.fulfill({ json: { indexers: [
      { ...base, id: "a", name: "Example Index with a long name", baseUrl: "https://api.index.example.invalid", allowance: { reason: null, remainingWindow: null, recoverAt: null } },
      { ...base, id: "b", name: "Second Index", protocol: "torznab", baseUrl: "https://second.example.invalid", allowance: { reason: null, remainingWindow: null, recoverAt: null } },
    ] } }));
    const day = { automatic: 112, manual: 9, test: 2, link: 0, found: 21, empty: 88, failed: 3, feed: 96, uploads: 12_480, matched: 7, grabbed: 4 };
    await page.route("**/api/v1/indexers/a/activity", route => route.fulfill({ json: { day, waitingTitles: 0, recent: [], feed: { state: "ok", checkedAt: at(-4), nextAt: at(11), gap: true } } }));
    await page.route("**/api/v1/indexers/b/activity", route => route.fulfill({ json: { day: { ...day, feed: 1, uploads: 0, matched: 0, grabbed: 0 }, waitingTitles: 0, recent: [], feed: { state: "unsupported", checkedAt: at(-4), nextAt: at(1_200), gap: false } } }));
    await signIn(page);
    await page.goto("/#/admin/system/appearance");
    await chooseScheme(page, scheme);
    await page.goto("/#/admin/acquisition/indexers");
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`uploads-${name}-${width}-${scheme}.png`), animations: "disabled" });
    await expect(page.getByRole("status", { name: "Paused indexers" })).toBeEmpty();
    await expect(page.getByTestId("indexers-grid").getByText("Ready").first()).toBeVisible();
    await shot("list");
    for (const [name, text] of [["Example Index with a long name", "12,480"], ["Second Index", /searches it for each title instead/]] as const) {
      await page.getByRole("button", { name: `Activity of ${name}` }).click();
      const pane = page.getByRole("dialog", { name: `${name} activity` });
      await pane.getByRole("heading", { name: "New uploads" }).scrollIntoViewIfNeeded();
      await expect(pane.getByText(text)).toBeVisible();
      expect(await pane.locator("dt, dd, p").evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).length)).toBe(0);
      await shot(`activity-${name.split(" ")[0]}`);
      await pane.getByRole("button", { name: "Close indexer activity" }).click();
    }
    await page.getByTestId("indexer-a").getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: "Automatic search options" }).click();
    const check = page.getByRole("switch", { name: /^Check new uploads/ });
    await expect(check).toBeChecked();
    await check.scrollIntoViewIfNeeded();
    await shot("options");
    let saved: { limits?: unknown } = {};
    await page.route("**/api/v1/indexers/a", route => { saved = route.request().postDataJSON(); return route.fulfill({ json: { ok: true } }); });
    await check.click();
    await expect(check).not.toBeChecked();
    await page.getByRole("button", { name: "Save indexer" }).click();
    await expect.poll(() => saved.limits).toEqual({ maxSearchesPerWindow: 0, windowMs: 60_000, maxGrabsPerWindow: 0, grabWindowMs: 86_400_000, retentionDays: 0, checkNewUploads: false, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 });
  });
}
