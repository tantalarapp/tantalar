import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const AREAS = ["Overview", "Media", "Acquisition", "Jobs", "Flows", "Integrations", "Plugins", "People", "Playback", "Audit", "System"];

const link = (page: Page, area: string) => page.getByTestId(`control-nav-${area}`);
/** Distance between the header and the first link. A link behind the header counts too. */
const space = async (page: Page) => {
  const header = (await page.locator(".tantalar-shell-header").boundingBox())!;
  return Math.abs((await link(page, "overview").boundingBox())!.y - header.y - header.height);
};

for (const scheme of ["dark", "light"] as const) test(`the Control links start directly below the logo (${scheme})`, async ({ page }, info) => {
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET"
    ? route.fulfill({ json: { preferences: { colorScheme: scheme } } })
    : route.fulfill({ json: { saved: true } }));
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}-${scheme}.png`), animations: "disabled" });
  const navigation = page.getByRole("navigation", { name: "Control navigation" });
  const links = navigation.locator(".tantalar-nav-link:not(.tantalar-nav-link--child)");
  const version = page.locator(".tantalar-shell-header .tantalar-version:not(a)");

  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.goto("/#/admin");
  await expect(page.getByTestId("control-overview-dashboard")).toBeVisible();
  await shot("expanded");
  expect.soft(await space(page), "space above Overview, expanded").toBeLessThanOrEqual(12);
  await expect(links).toHaveText(AREAS.map(area => new RegExp(`^${area}`)));
  await expect(link(page, "overview")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("combobox", { name: "Search titles and settings" })).toBeVisible();
  await expect(version).toBeVisible();

  // The keyboard reaches the collapse button after the last link, and it keeps the focus and its place.
  await link(page, "system").focus();
  await page.keyboard.press("Tab");
  const collapse = page.getByRole("button", { name: "Collapse navigation" });
  await expect(collapse).toBeFocused();
  const before = (await collapse.boundingBox())!;
  await shot("focus");
  await page.keyboard.press("Enter");
  const expand = page.getByRole("button", { name: "Expand navigation" });
  await expect(expand).toBeFocused();
  await expect.poll(async () => (await navigation.boundingBox())!.width).toBe(68);
  const after = (await expand.boundingBox())!;
  expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(4);
  await shot("collapsed");
  expect.soft(await space(page), "space above Overview, collapsed").toBeLessThanOrEqual(12);
  await expect(links).toHaveCount(AREAS.length);
  await expect(link(page, "overview")).toHaveAttribute("aria-current", "page");
  await expect(version).toBeVisible();
  await link(page, "jobs").click();
  await expect(page).toHaveURL(/#\/admin\/jobs/);
  await expect(link(page, "jobs")).toHaveAttribute("aria-current", "page");

  // On a low window the links scroll, and the button and the account row stay in view.
  await expand.click();
  await page.setViewportSize({ width: 1024, height: 480 });
  await link(page, "acquisition").click();
  await expect(collapse).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Sign out" })).toBeInViewport({ ratio: 1 });
  await link(page, "system").scrollIntoViewIfNeeded();
  await expect(link(page, "system")).toBeInViewport({ ratio: 1 });
  await shot("low");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("button", { name: "Navigation menu" }).click();
  await expect(link(page, "overview")).toBeInViewport({ ratio: 1 });
  await expect(collapse).toHaveCount(0);
  await shot("phone");
  expect.soft(await space(page), "space above Overview, phone").toBeLessThanOrEqual(12);
  await expect(links).toHaveCount(AREAS.length);
  await expect(page.getByRole("button", { name: "Search titles and settings" })).toBeVisible();
  await expect(version).toBeVisible();
  await link(page, "overview").click();
  await expect(page.getByTestId("control-overview-dashboard")).toBeVisible();
  await expect(link(page, "overview")).not.toBeInViewport();
});

for (const scheme of ["dark", "light"] as const) test(`branches join each group to its pages and stop at the last page (${scheme})`, async ({ page }, info) => {
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET"
    ? route.fulfill({ json: { preferences: { colorScheme: scheme } } })
    : route.fulfill({ json: { saved: true } }));
  await page.route("**/api/v1/jobs/attention", route => route.fulfill({ json: {
    jobs: { failed: 2, warnings: 1 }, scans: { failed: 120, warnings: 120 },
  } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.goto("/#/admin/media/managed");

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 390) {
      await page.reload();
      await page.getByRole("button", { name: "Navigation menu" }).click();
    }
    const group = link(page, "media");
    const pages = page.locator("#control-nav-media-children");
    await expect(group).toHaveAttribute("aria-expanded", "true");
    await expect(link(page, "media-managed")).toHaveAttribute("aria-current", "page");
    await expect(link(page, "media-libraries").getByTestId("nav-activity")).toBeVisible();
    await expect(link(page, "media-managed")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath(`tree-${scheme}-${width}.png`), animations: "disabled" });

    // The current page has a fill of its own, also where raised rows are as white as the menu.
    const fill = (area: string) => link(page, area).evaluate(row => getComputedStyle(row).backgroundColor);
    const menu = await page.locator(".tantalar-shell-navbar").evaluate(element => getComputedStyle(element).backgroundColor);
    expect(await fill("media-managed")).not.toBe(menu);
    expect(await fill("media-managed")).not.toBe(await fill("media-discover"));
    if (width === 1440) {
      await link(page, "media-discover").hover();
      await expect.poll(() => fill("media-discover")).not.toBe("rgba(0, 0, 0, 0)");
      expect(await fill("media-discover")).not.toBe(menu);
      await page.screenshot({ path: info.outputPath(`tree-${scheme}-hover.png`), animations: "disabled" });
    }

    // A name on more than one line keeps the line whole.
    const before = (await link(page, "media-matching").boundingBox())!.height;
    await link(page, "media-matching").locator(".mantine-NavLink-label").evaluate(label => { label.textContent = "Matching of files with very long names in every library of this server"; });
    expect((await link(page, "media-matching").boundingBox())!.height).toBeGreaterThan(before);
    await page.screenshot({ path: info.outputPath(`tree-${scheme}-${width}-long.png`), animations: "disabled" });

    const lines = await pages.evaluate(list => [...list.children].map(branch => {
      const box = branch.getBoundingClientRect();
      const row = branch.querySelector("button")!.getBoundingClientRect();
      const part = (name: string) => {
        const style = getComputedStyle(branch, name);
        const top = box.top + parseFloat(style.top);
        const left = box.left + parseFloat(style.left);
        return { shown: style.content !== "none" && style.borderLeftWidth === "1px", top, left, bottom: top + parseFloat(style.height), right: left + parseFloat(style.width) };
      };
      return { row: { top: row.top, left: row.left, middle: row.top + row.height / 2 }, turn: part("::before"), trunk: part("::after") };
    }));
    expect(lines.length).toBeGreaterThan(2);
    const icon = (await group.locator(".tantalar-nav-icon").boundingBox())!;
    const heading = (await group.boundingBox())!;
    // The line starts at the heading, below the middle of its icon.
    expect(Math.abs(lines[0]!.turn.top - heading.y - heading.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(lines[0]!.turn.left + 0.5 - icon.x - icon.width / 2)).toBeLessThanOrEqual(1);
    for (const [index, { row, turn, trunk }] of lines.entries()) {
      expect(turn.shown).toBe(true);
      expect(Math.abs(turn.bottom - row.middle)).toBeLessThanOrEqual(1);
      expect(row.left - turn.right).toBeGreaterThanOrEqual(2);
      expect(row.left - turn.right).toBeLessThanOrEqual(6);
      const next = lines[index + 1];
      expect(trunk.shown).toBe(next !== undefined);
      if (next) expect(trunk.bottom).toBeGreaterThanOrEqual(next.turn.top);
    }
    // Page names start to the right of the group name, and nothing is wider than the menu.
    const text = (area: string) => link(page, area).locator(".mantine-NavLink-label").evaluate(label => label.getBoundingClientRect().left);
    expect(await text("media-managed")).toBeGreaterThan(await text("media"));
    expect(await text("media")).toBe(await text("overview"));
    expect(await page.locator(".tantalar-navigation").evaluate(menu => menu.scrollWidth - menu.clientWidth)).toBeLessThanOrEqual(0);

    // The heading still opens and closes its pages from the keyboard.
    await group.focus();
    await page.keyboard.press("Enter");
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await expect(pages).toBeHidden();
    await page.keyboard.press("Enter");
    await expect(pages).toBeVisible();
  }

  // The collapsed rail keeps its menu of pages without lines.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await page.getByRole("button", { name: "Collapse navigation" }).click();
  await link(page, "media").click();
  await expect(link(page, "media-managed")).toBeVisible();
  await expect(page.locator(".tantalar-nav-branch")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath(`tree-${scheme}-rail.png`), animations: "disabled" });
});
