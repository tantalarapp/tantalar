import { expect, type Browser } from "@playwright/test";
import { chooseScheme, signIn, test } from "./helpers";

const LIMITS_GUIDE = "https://docs.tantalar.app/use/acquisition/#limit-requests-to-an-indexer";

async function openIndexers(browser: Browser, width: number, scheme: "dark" | "light") {
  const phone = width === 390;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, baseURL: test.info().project.use.baseURL });
  const page = await context.newPage();
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const base = { protocol: "newznab", hasApiKey: true, priority: 25, enabled: true, categories: [], tags: [], searchModes: { interactive: true, automatic: true },
    limits: { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0, checkNewUploads: true, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 }, manualFrom: null, contact: { state: "ok", at: at(-4) } };
  const free = { reason: null, remainingWindow: null, recoverAt: null };
  await page.route("**/api/v1/indexers", route => route.fulfill({ json: { indexers: [
    { ...base, id: "searches", name: "Example Index", baseUrl: "https://api.index.example.invalid", documentationUrl: "https://help.index.example/account/limits", limits: { ...base.limits, maxSearchesPerWindow: 20, windowMs: 3_600_000 },
      allowance: { ...free, reason: "window", remainingWindow: 0, recoverAt: at(37) }, manualFrom: at(37) },
    { ...base, id: "provider", name: "Second Index with a long name for a narrow page", protocol: "torznab", baseUrl: "http://127.0.0.1:9117/api/v2.0/indexers/all/results/torznab", contact: { state: "limited", at: at(-9) },
      allowance: { ...free, reason: "provider", recoverAt: at(26 * 60) }, manualFrom: at(26 * 60) },
    { ...base, id: "window", name: "Third Index", baseUrl: "https://third.example.invalid", documentationUrl: "javascript:document.title='bad'", limits: { ...base.limits, maxSearchesPerWindow: 5 },
      allowance: { ...free, reason: "window", remainingWindow: 0, recoverAt: at(2) }, manualFrom: at(2) },
    { ...base, id: "grabs", name: "Fourth Index", baseUrl: "https://fourth.example.invalid", allowance: free,
      limits: { ...base.limits, maxSearchesPerWindow: 1_000, windowMs: 86_400_000, maxGrabsPerWindow: 100, grabWindowMs: 86_400_000 }, grabs: { used: 100, remaining: 0, recoverAt: at(190), reason: "limit" } },
    { ...base, id: "free", name: "Renamed site", protocol: "site", hasApiKey: false, baseUrl: "https://site.example.invalid/", allowance: free },
  ] } }));
  await page.route("**/api/v1/indexers/grabs/activity", route => route.fulfill({ json: {
    day: { automatic: 212, manual: 14, test: 1, link: 0, found: 96, empty: 128, failed: 3 }, grabs: 100, waitingTitles: 0, recent: [] } }));
  await signIn(page);
  await page.goto("/#/admin/system/appearance");
  await chooseScheme(page, scheme);
  await page.goto("/#/admin/acquisition/indexers");
  const grid = page.getByTestId("indexers-grid");
  const help = (name: string) => grid.getByRole("button", { name: `Help for ${name}` });
  const panel = (name: string) => page.getByRole("dialog", { name, exact: true });
  const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`help-${name}-${width}-${scheme}.png`), animations: "disabled" });
  return { context, page, phone, grid, help, panel, shot };
}

for (const scheme of ["dark", "light"] as const) for (const width of [390, 1440]) {
  test(`the help is beside the status in each view at ${width}px (${scheme})`, async ({ browser }) => {
    const { context, page, phone, grid, help, panel, shot } = await openIndexers(browser, width, scheme);
    for (const view of await page.getByRole("button", { name: / layout$/ }).all()) {
      await view.click();
      const button = help("Example Index");
      await button.scrollIntoViewIfNeeded();
      const [status, place] = [await grid.getByText(/^Account search limit · Until (?:[^,]+, )?\d{2}:\d{2}/).first().boundingBox(), await button.boundingBox()];
      expect(Math.abs(status!.y + status!.height / 2 - place!.y - place!.height / 2)).toBeLessThan(status!.height);
      if (phone) await button.tap(); else await button.hover();
      const open = panel("Example Index");
      await expect(open.getByText("Limit of 20 reached")).toBeVisible();
      await expect(open.getByRole("link", { name: /Guide for this indexer/ })).toHaveAttribute("href", "https://help.index.example/account/limits");
      const box = (await open.boundingBox())!;
      expect(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= (phone ? 844 : 900)).toBe(true);
      await shot(`view-${await view.getAttribute("aria-label")}`);
      await page.keyboard.press("Escape");
      await expect(open).toHaveCount(0);
      if (!phone) await page.mouse.move(0, 0);
    }
    await context.close();
  });

  test(`each indexer explains its own status at ${width}px (${scheme})`, async ({ browser }) => {
    const { context, page, phone, grid, help, panel, shot } = await openIndexers(browser, width, scheme);
    for (const [id, name, links] of [
      ["provider", "Second Index with a long name for a narrow page", ["https://github.com/Jackett/Jackett#readme", LIMITS_GUIDE]],
      ["window", "Third Index", [LIMITS_GUIDE]],
      ["grabs", "Fourth Index", [LIMITS_GUIDE]],
      ["free", "Renamed site", [LIMITS_GUIDE]],
    ] as const) {
      const button = help(name);
      if (phone) await button.tap(); else await button.click();
      const open = panel(name);
      await expect(open).toBeVisible();
      // The action of this one is visible without scrolling, also with the row for grabs.
      if (id === "grabs") await expect(open.getByRole("button").first()).toBeInViewport({ ratio: 1 });
      expect(await open.getByRole("link").evaluateAll(nodes => nodes.map(node => node.getAttribute("href")))).toEqual(links);
      await shot(id);
      await page.keyboard.press("Escape");
      await expect(open).toHaveCount(0);
    }

    // The keyboard goes from the button through the panel and then on in the row.
    const button = help("Example Index");
    await button.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
    const open = panel("Example Index");
    await expect(open).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(open.getByRole("button", { name: "Change limits" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(open.getByRole("link").first()).toBeFocused();
    await shot("keyboard");
    await page.keyboard.press("Tab");
    await expect(open.getByRole("link").last()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(open).toHaveCount(0);
    await expect(button).not.toBeFocused();
    expect(await grid.evaluate(node => node.contains(document.activeElement))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await button.click();
    await open.getByRole("button", { name: "Change limits" }).click();
    await expect(page.getByLabel("Search limit", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Advanced settings" }).click();
    await page.getByLabel("Documentation address").evaluate(node => node.scrollIntoView({ block: "center" }));
    await shot("editor");
    await context.close();
  });

  test(`searches and grabs have their own limits at ${width}px (${scheme})`, async ({ browser }) => {
    const { context, page, shot } = await openIndexers(browser, width, scheme);
    const row = page.getByRole("status", { name: "Paused indexers" }).getByRole("listitem").filter({ hasText: "Fourth Index" });
    await expect(row).toContainText("Tantalar paused download requests (grabs). Account grab limit reached (100/100 in 24 hours).");
    await row.scrollIntoViewIfNeeded();
    await shot("grabs-list");
    await page.getByRole("button", { name: "Activity of Fourth Index" }).first().click();
    const pane = page.getByRole("dialog", { name: "Fourth Index activity" });
    await expect(pane.getByText("Limit of 100 reached")).toBeVisible();
    await expect(pane.getByText("Download requests (grabs)", { exact: true })).toBeVisible();
    await shot("grabs-activity");
    await pane.getByRole("button", { name: "Close indexer activity" }).click();

    await row.getByRole("button", { name: "Change limits of Fourth Index" }).click();
    const [limit, period] = [page.getByLabel("Grab limit", { exact: true }), page.getByLabel("Grab period", { exact: true })];
    await expect(limit).toHaveValue("100");
    await period.selectOption({ label: "Other period" });
    const seconds = page.getByLabel("Grab period in seconds");
    await expect(seconds).toHaveValue("86400");
    await seconds.evaluate(node => node.scrollIntoView({ block: "center" }));
    // Measured at the same moment, because the pane can still move.
    const fields = await Promise.all([limit, period, seconds].map(field => field.elementHandle()));
    const [a, b, c] = await page.evaluate(nodes => nodes.map(node => (node as Element).getBoundingClientRect().toJSON() as DOMRect), fields) as [DOMRect, DOMRect, DOMRect];
    expect(Math.abs(a.y - b.y)).toBeLessThan(2);
    expect(Math.abs(a.height - b.height)).toBeLessThan(2);
    expect(c.y).toBeGreaterThan(a.y + a.height);
    expect(c.x).toBeCloseTo(a.x, 0);
    await shot("account-limits");
    let saved: { limits?: unknown } = {};
    await page.route("**/api/v1/indexers/grabs", route => { saved = route.request().postDataJSON(); return route.fulfill({ json: { ok: true } }); });
    await limit.fill("80");
    await page.getByRole("button", { name: "Save indexer" }).click();
    await expect.poll(() => saved.limits).toMatchObject({ maxSearchesPerWindow: 1_000, windowMs: 86_400_000, maxGrabsPerWindow: 80, grabWindowMs: 86_400_000 });
    await context.close();
  });
}
