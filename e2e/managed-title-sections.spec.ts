/**
 * The section links of the title page follow the page: the marked link names the section whose heading is on screen,
 * and on a narrow screen the row of links moves until that link shows.
 */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";
import { serveTitleLists } from "./managed-title";

const series = {
  item: { id: "series-harbour", kind: "series", title: "Harbour Lights", year: 2010, monitored: true, monitorMode: "future", manualFields: [],
    overview: "The town prepares for the winter storm. ".repeat(6), genres: ["Drama"],
    episodes: Array.from({ length: 30 }, (_, index) => ({ episodeKey: `S01E${String(index + 1).padStart(2, "0")}`, title: `The keeper returns ${index + 1}` })) },
  files: [],
};

async function open(page: Page, width: number, height: number, section = "", scheme = "dark") {
  await page.setViewportSize({ width, height });
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  await serveTitleLists(page, () => series);
  await signIn(page);
  await page.goto(`/#/admin/media/managed/series/series-harbour${section}`);
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Harbour Lights");
  await page.waitForLoadState("networkidle");
}

const links = (page: Page) => page.getByRole("navigation", { name: "Title sections" });
const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });

/** One link is marked, it is the right one, and the row of links shows all of it. */
async function marked(page: Page, name: string) {
  await expect(links(page).locator("[aria-current]")).toHaveText([name]);
  await expect.poll(() => links(page).locator("[aria-current]").evaluate(link => {
    const box = link.getBoundingClientRect(), row = link.parentElement!.getBoundingClientRect();
    return box.left >= row.left - 1 && box.right <= row.right + 1;
  })).toBe(true);
}

/** Scroll by hand until the heading is a little below the header and the links, or until the page ends. */
async function scrollToHeading(page: Page, name: string) {
  const heading = page.getByRole("heading", { name, exact: true, level: 2 });
  await expect.poll(async () => {
    const { away, stuck } = await heading.evaluate(node => {
      const distance = Math.round(node.getBoundingClientRect().top - 180), room = document.documentElement.scrollHeight - window.innerHeight - window.scrollY;
      return { away: distance, stuck: distance > 0 ? room <= 1 : window.scrollY === 0 };
    });
    if (Math.abs(away) <= 60 || stuck) return true;
    await page.mouse.wheel(0, away);
    return false;
  }, { intervals: [250] }).toBe(true);
  await expect(heading).toBeInViewport();
}

for (const [scheme, width, height] of [["dark", 390, 760], ["light", 390, 760], ["dark", 768, 900], ["dark", 1440, 800], ["light", 1440, 800]] as const) {
  test(`the marked section follows a scroll by hand: ${scheme} ${width}`, async ({ page }) => {
    await open(page, width, height, "", scheme);
    await marked(page, "Details");
    await page.mouse.move(width / 2, height / 2);
    for (const name of ["Artwork", "Monitoring and quality", "Artwork", "Details"]) {
      await scrollToHeading(page, name);
      await marked(page, name);
      await picture(page, `${name.split(" ")[0]!.toLowerCase()}-${scheme}-${width}`);
    }
  });
}

test("a tap marks its section at once and keeps it while the page moves", async ({ page }) => {
  await open(page, 390, 760);
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    new MutationObserver(() => {
      const name = document.querySelector(".manage-nav__link[aria-current]")?.textContent ?? "";
      if (seen.at(-1) !== name) seen.push(name);
    }).observe(document.querySelector(".manage-nav")!, { subtree: true, attributes: true });
  });
  const seen = () => page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  await links(page).getByRole("button", { name: "Monitoring and quality" }).click();
  await expect(page.getByRole("heading", { name: "Monitoring and quality", level: 2 })).toBeInViewport();
  await page.waitForTimeout(800);
  await marked(page, "Monitoring and quality");
  expect(await seen()).toEqual(["Monitoring and quality"]);
  // Back to the first section by hand: the case where the old mark stayed.
  await page.mouse.move(195, 500);
  await scrollToHeading(page, "Details");
  await marked(page, "Details");
  await expect(page).toHaveURL(/section=details$/);
});

test("the keyboard opens a section, and a scroll with the keys moves the mark", async ({ page }) => {
  await open(page, 1440, 800);
  await links(page).getByRole("button", { name: "Artwork" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Artwork", level: 2 })).toBeInViewport();
  await page.waitForTimeout(800);
  await marked(page, "Artwork");
  await page.keyboard.press("End");
  await marked(page, "Monitoring and quality");
  await page.keyboard.press("Home");
  await marked(page, "Details");
});

test("on a tall screen the last sections cannot reach the top, and a tap still marks them", async ({ page }) => {
  await open(page, 1440, 1700);
  for (const name of ["Monitoring and quality", "Artwork", "Details"]) {
    await links(page).getByRole("button", { name }).click();
    await page.waitForTimeout(800);
    await marked(page, name);
  }
});

test("a direct link and the view of the episodes keep their mark", async ({ page }) => {
  await open(page, 390, 760, "?section=monitoring");
  // The heading is directly below the links, also after the form fields above it are drawn.
  await expect.poll(() => page.getByRole("heading", { name: "Monitoring and quality", level: 2 }).evaluate(node =>
    node.getBoundingClientRect().top - document.querySelector(".manage-nav")!.getBoundingClientRect().bottom)).toBeLessThan(80);
  await page.waitForTimeout(400);
  await marked(page, "Monitoring and quality");
  await links(page).getByRole("button", { name: "Episodes and files" }).click();
  await expect(page.getByTestId("series-episodes-grid")).toBeVisible();
  await page.mouse.move(195, 500);
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(400);
  await marked(page, "Episodes and files");
  await links(page).getByRole("button", { name: "Artwork" }).click();
  await expect(page.getByRole("heading", { name: "Artwork", level: 2 })).toBeInViewport();
  await marked(page, "Artwork");
});

test("a new mark does not move the other links", async ({ page }) => {
  await open(page, 1440, 800);
  const widths = () => links(page).getByRole("button").evaluateAll(all => all.map(link => (link as HTMLElement).scrollWidth));
  await page.setViewportSize({ width: 390, height: 760 });
  const before = await widths();
  await links(page).getByRole("button", { name: "Monitoring and quality" }).click();
  await marked(page, "Monitoring and quality");
  expect(await widths()).toEqual(before);
});

test("tapping the active tab goes to its heading and leaves the next manual scroll alone", async ({ page }) => {
  await open(page, 390, 760);
  await marked(page, "Details");
  await links(page).getByRole("button", { name: "Details" }).click();
  await expect.poll(() => page.locator("#manage-details").evaluate(node =>
    Math.abs(node.getBoundingClientRect().top - parseFloat(getComputedStyle(node).scrollMarginTop)))).toBeLessThan(3);
  await page.mouse.move(195, 380);
  await scrollToHeading(page, "Artwork");
  await marked(page, "Artwork");
  await expect(page).toHaveURL(/section=artwork/);
});

test("a chosen tab stays marked when the entire page fits", async ({ page }) => {
  await open(page, 1440, 3000);
  await links(page).getByRole("button", { name: "Artwork" }).click();
  await page.waitForTimeout(400);
  await marked(page, "Artwork");
});

for (const [scheme, width, height] of [["dark", 390, 760], ["light", 390, 760], ["dark", 844, 390], ["dark", 768, 900], ["dark", 1440, 800], ["light", 1440, 800]] as const) {
  test(`the way back stays on screen, clear of the links and the headings: ${scheme} ${width}`, async ({ page }) => {
    await open(page, width, height, "", scheme);
    const back = page.getByRole("link", { name: "Back to list", exact: true });
    /** The one way back is whole, and nothing covers it. */
    const reachable = async () => {
      await expect(back).toHaveCount(1);
      expect(await back.evaluate(link => {
        const box = link.getBoundingClientRect();
        return [[box.left + 4, box.top + 4], [box.right - 4, box.bottom - 4]].every(([x, y]) => link.contains(document.elementFromPoint(x!, y!)));
      })).toBe(true);
      expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(width < 768 ? 44 : 36);
    };
    const top = (await back.boundingBox())!;
    await reachable();
    await picture(page, `back-top-${scheme}-${width}`);
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, 180);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(100);
    await reachable();
    // The title card scrolls away under the row, and does not show around the button.
    expect(await back.evaluate(link => {
      const box = link.getBoundingClientRect();
      return Boolean(document.elementFromPoint(box.right + 40, box.top + box.height / 2)?.closest(".manage-hero"));
    })).toBe(false);
    await picture(page, `back-hero-${scheme}-${width}`);
    for (const name of ["Artwork", "Monitoring and quality", "Details", "Episodes and files", "History"]) {
      await links(page).getByRole("button", { name }).click();
      await page.waitForTimeout(800);
      await marked(page, name);
      await reachable();
      const box = (await back.boundingBox())!, row = (await links(page).boundingBox())!;
      expect(box.x).toBeCloseTo(top.x, 0);
      expect(row.y, `links below the way back at ${name}`).toBeGreaterThanOrEqual(box.y + box.height);
      if (width <= 1024) expect(row.y).toBeGreaterThanOrEqual(await back.evaluate(button => button.closest(".manage-back")!.getBoundingClientRect().bottom));
      if (name === "Artwork") {
        const heading = (await page.getByRole("heading", { name, exact: true, level: 2 }).boundingBox())!;
        const covered = width > 1024 ? 64 : row.y + row.height;
        expect(heading.y).toBeGreaterThanOrEqual(covered);
        expect(heading.y - covered).toBeLessThan(80);
      }
      await picture(page, `back-${name.split(" ")[0]!.toLowerCase()}-${scheme}-${width}`);
    }
    await links(page).getByRole("button", { name: "Details" }).click();
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Harbour Lights, restored");
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, 4000);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY)).toBeLessThanOrEqual(1);
    await reachable();
    await picture(page, `back-unsaved-${scheme}-${width}`);
    await back.click();
    const question = page.getByRole("dialog", { name: "Discard unsaved changes?" });
    await question.getByRole("button", { name: "Keep editing" }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Harbour Lights, restored");
  });
}
