import { expect, test, type Page } from "@playwright/test";

/**
 * The A–Z strip of Movies: the wheel over it scrolls the catalogue, a held
 * mouse drag moves the catalogue live in both directions, and after a jump
 * the reader scrolls through the neighbouring pages without a gap. Every API
 * call is mocked, so the test needs no server data.
 */
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const PER_LETTER = 31; // 775 titles: 13 bounded pages of 60.
const titles = Array.from(LETTERS).filter(letter => letter !== "Q").flatMap(letter =>
  Array.from({ length: PER_LETTER }, (_, index) => `${letter} title ${String(index + 1).padStart(3, "0")}`));
const rows = titles.map((title, index) => ({ fileId: `f${index}`, itemKey: `i${index}`, libraryId: "l1", title, year: 2022, kind: "movie" }));
const initials: Record<string, number> = {};
rows.forEach((row, index) => { initials[row.title[0]!] ??= index; });
const steps = Object.fromEntries("administrator appearance experience libraries acquisition metadata first-title playback final-health".split(" ").map(step => [step, { status: "done" }]));

async function openMovies(page: Page, colorScheme: "dark" | "light", pages: number[]) {
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    if (/\/api\/v1\/library$/.test(url.pathname)) {
      const number = Number(url.searchParams.get("page") ?? 1), size = Number(url.searchParams.get("pageSize") ?? 60);
      pages.push(number);
      await new Promise(resolve => setTimeout(resolve, 80));
      await route.fulfill({ json: { items: rows.slice((number - 1) * size, number * size), total: rows.length, index: { initials }, facets: {}, collections: [], continueWatching: [] } });
      return;
    }
    // One body answers the session, onboarding, preference and empty list calls.
    await route.fulfill({ json: {
      user: { id: "u1", username: "Viewer", role: "viewer", avatar: null }, preferences: { colorScheme }, sessions: [], required: false,
      version: 2, steps, complete: true, mediaEnabled: true, currentStep: "final-health", items: [], playlists: [], favourites: [],
    } });
  });
  await page.goto("/#/movies");
  await expect(page.getByTestId("catalog-count")).toHaveText(`${rows.length} titles`);
}

/** The letter marked current, the titles of the top line on screen, and whether the rows on the page are consecutive. */
const state = (page: Page) => page.evaluate(() => {
  const all = [...document.querySelectorAll<HTMLElement>("[data-index]")];
  const header = document.querySelector(".mantine-AppShell-header")?.getBoundingClientRect().bottom ?? 0;
  const first = all.find(row => row.getBoundingClientRect().bottom > header + 20);
  // In a grid a jump can land partway across a line, so the whole top line counts.
  const line = all.filter(row => first && row.getBoundingClientRect().bottom === first.getBoundingClientRect().bottom);
  const offsets = all.map(row => Number(row.dataset.index));
  return {
    current: document.querySelector(".tantalar-alphabet [aria-current]")?.textContent ?? null,
    top: line.map(row => row.textContent?.match(/[A-Z] title \d{3}/)?.[0] ?? "").join(" | "),
    first: offsets[0] ?? -1, last: offsets.at(-1) ?? -1,
    consecutive: offsets.every((offset, index) => index === 0 || offset === offsets[index - 1]! + 1),
    scrollY: Math.round(window.scrollY),
  };
});
const letter = (page: Page, initial: string) => page.getByRole("button", { name: `Titles starting with ${initial}`, exact: true });
const centre = async (page: Page, initial: string) => {
  const box = (await letter(page, initial).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test("A–Z strip: the wheel and a live mouse drag both ways move the catalogue", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMovies(page, "dark", []);
  await expect.poll(async () => (await state(page)).current).toBe("A");

  // The wheel over the letters scrolls the catalogue; the strip used to trap it.
  const rail = page.getByRole("toolbar", { name: "Movies by first letter" });
  const railBox = (await rail.boundingBox())!;
  await page.mouse.move(railBox.x + railBox.width / 2, railBox.y + 120);
  await page.mouse.wheel(0, 600);
  await expect.poll(async () => (await state(page)).scrollY).toBeGreaterThan(400);
  await page.evaluate(() => window.scrollTo(0, 0));

  // Hold the primary button and drag down: the catalogue follows before release.
  let point = await centre(page, "B");
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  point = await centre(page, "C");
  await page.mouse.move(point.x, point.y, { steps: 4 });
  await expect.poll(async () => (await state(page)).current).toBe("C");
  // The strip now sticks under the header; aim at the letters where they are.
  // A small sideways drift does not matter.
  for (const [initial, drift] of [["K", 6], ["T", -8]] as const) {
    point = await centre(page, initial);
    await page.mouse.move(point.x + drift, point.y, { steps: 6 });
    await expect.poll(async () => (await state(page)).current).toBe(initial);
    await expect.poll(async () => (await state(page)).top).toContain(`${initial} title 001`);
  }
  await expect(page.locator(".tantalar-alphabet__bubble")).toHaveText("T");
  await page.screenshot({ path: "../artifacts/alphabet-drag-1440.png", animations: "disabled" });
  // Back up past the empty Q, which is never shown, to E, still before release.
  point = await centre(page, "E");
  await page.mouse.move(point.x, point.y, { steps: 10 });
  await expect.poll(async () => (await state(page)).current).toBe("E");
  await expect.poll(async () => (await state(page)).top).toContain("E title 001");
  // The release keeps the place and adds no click or jump.
  const held = await state(page);
  await page.mouse.up();
  await page.waitForTimeout(400);
  expect(await state(page)).toMatchObject({ current: "E", top: held.top, scrollY: held.scrollY });
  await expect(page.locator(".tantalar-alphabet__bubble")).toHaveCount(0);
  // Hover after the release does not move the catalogue.
  point = await centre(page, "W");
  await page.mouse.move(point.x, point.y, { steps: 5 });
  await page.waitForTimeout(300);
  expect((await state(page)).current).toBe("E");
});

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`A–Z strip: scrolling stays continuous after a jump (motion: ${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await page.setViewportSize({ width: 1440, height: 900 });
    const pages: number[] = [];
    await openMovies(page, "dark", pages);

    // A click still jumps. Then the reader scrolls down and up through the
    // neighbouring pages: the rows stay consecutive and the window stays bounded.
    await letter(page, "M").click();
    await expect.poll(async () => (await state(page)).top).toContain("M title 001");
    // A second jump to the same place does not scroll; the letter must still follow the scrolling after it.
    await letter(page, "M").click();
    await page.mouse.move(400, 500);
    for (const expected of [/N title/, /O title/]) {
      await expect.poll(async () => { await page.mouse.wheel(0, 900); return (await state(page)).top; }, { timeout: 15_000 }).toMatch(expected);
      const now = await state(page);
      expect(now.consecutive).toBe(true);
      await expect.poll(async () => { const at = await state(page); return at.current === at.top[0]; }).toBe(true);
    }
    for (const expected of [/M title/, /L title/, /K title/]) {
      await expect.poll(async () => { await page.mouse.wheel(0, -900); return (await state(page)).top; }, { timeout: 15_000 }).toMatch(expected);
      const now = await state(page);
      expect(now.consecutive).toBe(true);
      await expect.poll(async () => { const at = await state(page); return at.current === at.top[0]; }).toBe(true);
      expect(now.last - now.first).toBeLessThan(6 * 60);
    }
    // Every request asked for one page that exists.
    expect(pages.every(number => number >= 1 && number <= Math.ceil(rows.length / 60))).toBe(true);
  });
}

test("A–Z strip on a short screen: the wheel scrolls the catalogue, not the strip", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 420 });
  await openMovies(page, "dark", []);
  const rail = page.getByRole("toolbar", { name: "Movies by first letter" });
  // The strip is taller than its room here, so it can scroll by itself.
  expect(await rail.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  const box = (await rail.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 60);
  await page.mouse.wheel(0, 500);
  await expect.poll(async () => (await state(page)).scrollY).toBeGreaterThan(300);
  expect(await rail.evaluate(node => node.scrollTop)).toBe(0);
  // Even with a clipped rail a straight mouse drag reaches both ends.
  const start = await centre(page, "C");
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  const bounds = (await rail.boundingBox())!;
  await page.mouse.move(start.x, bounds.y + bounds.height - 1, { steps: 6 });
  await expect(page.locator(".tantalar-alphabet__bubble")).toHaveText("Z");
  await expect.poll(async () => (await state(page)).top).toContain("Z title 001");
  await page.mouse.move(start.x, bounds.y + bounds.height / 18, { steps: 6 });
  await expect(page.locator(".tantalar-alphabet__bubble")).toHaveText("A");
  await page.mouse.up();
  await expect.poll(async () => (await state(page)).top).toContain("A title 001");
});

test("holding a letter disables easing before the first movement and keeps the strip fixed", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openMovies(page, "dark", []);
  const anchor = await centre(page, "B");
  await page.mouse.move(anchor.x, anchor.y);
  await page.mouse.down();
  const holder = page.locator(".tantalar-alphabet");
  await expect(holder).toHaveCSS("transition-duration", "0s");
  await page.mouse.wheel(0, 650);
  await expect.poll(async () => (await state(page)).scrollY).toBeGreaterThan(400);
  expect(Math.abs((await centre(page, "B")).y - anchor.y)).toBeLessThan(1);
  await page.mouse.move(anchor.x, anchor.y + 48, { steps: 4 });
  await expect(page.locator(".tantalar-alphabet__bubble")).toHaveText("D");
  await page.mouse.up();
});
