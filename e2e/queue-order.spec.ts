import { expect, test, type Locator, type Page } from "@playwright/test";
import { signIn } from "./helpers";

type Job = Record<string, unknown> & { jobId: string; state: string; source: string };
const USENET = "dev.tantalar.plugin.usenet-native", TORRENT = "dev.tantalar.plugin.torrent-native";
const TITLES = ["The Lighthouse Keepers", "Paper Boats", "A Long Night Before the Harvest Festival", "Copper", "Seven Winters", "The Cartographer"];

function job(id: string, title: string, over: Record<string, unknown> = {}): Job {
  return {
    jobId: id, itemKey: `movie:${id}`, versionId: "default", title: `${title.replaceAll(" ", ".")}.2024.1080p.WEB.x265-EXAMPLE`, videoCodec: "HEVC", source: "usenet", enginePluginId: USENET,
    state: "queued", status: "queued", progressPercent: 0, sizeBytes: 4_200_000_000, receivedBytes: 0, etaAt: null, warnings: [], retryCount: 0, priority: 0, failureReason: null,
    removed: false, importHandoffPath: null, createdAt: "2026-12-30T10:00:00.000Z", updatedAt: "2026-12-30T10:00:00.000Z",
    media: { title, year: 2024, kind: "movie" }, search: { kind: "movie", id }, ...over,
  };
}

/** A queue in the browser that answers as the server does. No download client runs. */
async function openQueue(page: Page, { sorted = true, desc = false, scheme = "dark", failures = [] as Array<{ status: number; error: string }>, waiting = TITLES.length, delay = 0 } = {}) {
  const state = {
    run: job("run", "Night Ferry", { state: "downloading", status: "downloading", progressPercent: 30, receivedBytes: 1_260_000_000 }),
    started: [] as Job[],
    usenet: TITLES.slice(0, waiting).map((title, index) => job(`w${index + 1}`, title, index === 2 ? { spaceWait: "Waiting for free space to download. Needs 40 GB, 12 GB free. Continues automatically." } : {})),
    torrent: [job("t1", "Glass Harbour", { source: "torrent", enginePluginId: TORRENT })],
    outside: job("x1", "Low Tide", { enginePluginId: "dev.tantalar.plugin.sabnzbd", queue: { managedBy: "SABnzbd" } }),
    moves: [] as Array<Record<string, unknown>>,
    polls: 0,
  };
  const placed = (list: Job[]) => list.map((item, index): Job => ({ ...item, queue: { position: index + 1, total: list.length } }));
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET"
    ? route.fulfill({ json: { preferences: { colorScheme: scheme, "collection:queue-grid": { hiddenColumns: [], density: "dense", sorting: sorted ? [{ id: "queueOrder", desc }] : [] } } } }) : route.fulfill({ json: {} }));
  await page.route(url => url.pathname === "/api/v1/queue", route => {
    state.polls += 1;
    // Each answer has new progress, and sometimes one more line, as in a real queue.
    state.run = { ...state.run, progressPercent: Math.min(99, 30 + state.polls), receivedBytes: 1_260_000_000 + state.polls * 9_000_000, updatedAt: new Date().toISOString() };
    const query = new URL(route.request().url()).searchParams;
    const search = (query.get("search") ?? "").toLowerCase();
    const all = [state.run, ...state.started, ...placed(state.usenet), ...placed(state.torrent), state.outside].filter(item => JSON.stringify(item.media).toLowerCase().includes(search));
    const rows = query.get("sort") === "queueOrder" ? all : [...all].sort((a, b) => a.title!.toString().localeCompare(b.title!.toString()));
    if (query.get("desc") === "true") rows.reverse();
    const size = Number(query.get("pageSize") ?? 25), from = (Number(query.get("page") ?? 1) - 1) * size;
    return route.fulfill({ json: { jobs: rows.slice(from, from + size), total: rows.length, facets: {} } });
  });
  await page.route("**/api/v1/queue/*/actions", async route => {
    const id = route.request().url().split("/").at(-2)!;
    const { action, ...move } = route.request().postDataJSON() as { action: string; step?: string };
    expect(action).toBe("move");
    state.moves.push({ id, ...move });
    if (delay) await new Promise(done => setTimeout(done, delay));
    const failure = failures.shift();
    if (failure) return route.fulfill({ status: failure.status, json: { error: failure.error } });
    const list = id.startsWith("t") ? state.torrent : state.usenet;
    const from = list.findIndex(item => item.jobId === id);
    const [item] = list.splice(from, 1);
    const to = from + (move.step === "earlier" ? -1 : 1);
    list.splice(to, 0, item!);
    return route.fulfill({ json: { moved: true, position: to + 1, total: list.length } });
  });
  await signIn(page);
  await page.goto("/#/admin/acquisition/downloads");
  await expect(place(page, "w1")).toBeVisible();
  // The saved sort arrives after the first rows.
  if (sorted) await expect.poll(async () => (await order(page)).join()).toBe(state.usenet.map(item => item.jobId)[desc ? "reverse" : "slice"]().join());
  // The page has a chart above the list. Bring the list into view.
  await rowOf(page, "w1").evaluate(row => window.scrollBy({ top: row.getBoundingClientRect().top - 180, behavior: "instant" }));
  return state;
}

const place = (page: Page, id: string) => page.locator(`[data-queue-place="${id}"]`);
const arrow = (page: Page, id: string, direction: "up" | "down") => place(page, id).getByRole("button", { name: `Move ${direction}: ` });
/** The width and height that take a press, and not only the part that shows. */
const target = (button: Locator) => button.evaluate(node => {
  const { left, top, width, height } = node.getBoundingClientRect();
  const x = left + width / 2, y = top + height / 2;
  const reach = (dx: number, dy: number) => { let steps = 0; while (steps < 60 && node.contains(document.elementFromPoint(x + dx * (steps + 0.5), y + dy * (steps + 0.5)))) steps += 1; return steps; };
  return Math.min(reach(1, 0) + reach(-1, 0), reach(0, 1) + reach(0, -1));
});
const order = (page: Page) => page.locator("[data-queue-place^=w]").evaluateAll(places => places.map(each => (each as HTMLElement).dataset.queuePlace));
const box = async (locator: Locator) => (await locator.boundingBox())!;
const rowOf = (page: Page, id: string) => page.locator("tbody > tr, .tantalar-explorer__item").filter({ has: place(page, id) });
const LAYOUTS = ["List", "Small tiles", "Medium tiles", "Large tiles", "Two columns"];

for (const input of ["mouse", "touch"] as const) {
  test.describe(input, () => {
    test.use(input === "touch" ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1540, height: 900 } });
    for (const scheme of ["light", "dark"] as const) test(`the arrows move a download one place by ${input} in ${scheme}, and the other controls still work`, async ({ page }) => {
      const state = await openQueue(page, { scheme });
      const press = (locator: Locator) => input === "touch" ? locator.tap() : locator.click();
      const row = rowOf(page, "w2");
      if (input === "mouse") {
        await expect(row.locator("td:not(.tantalar-grid-select, .tantalar-grid-leading)").first().locator("[data-queue-place]")).toHaveCount(1);
        const cell = await box(row.locator("td").filter({ has: place(page, "w2") }));
        for (const direction of ["up", "down"] as const) {
          const at = await box(arrow(page, "w2", direction));
          expect(at.x).toBeGreaterThanOrEqual(cell.x);
          expect(at.x + at.width).toBeLessThanOrEqual(cell.x + cell.width);
          expect(at.y).toBeGreaterThanOrEqual(cell.y);
          expect(at.y + at.height).toBeLessThanOrEqual(cell.y + cell.height);
        }
      }
      for (const direction of ["up", "down"] as const) {
        expect(await target(arrow(page, "w2", direction))).toBeGreaterThanOrEqual(input === "touch" ? 44 : 28);
      }
      if (input === "touch") {
        const reach = await arrow(page, "w2", "up").evaluate(node => {
          const style = getComputedStyle(node);
          const outer = -parseFloat(getComputedStyle(node, "::after").left) - parseFloat(style.borderLeftWidth);
          return 2 * outer - parseFloat(getComputedStyle(node.parentElement!).gap);
        });
        expect(reach).toBe(0);
      }
      await page.screenshot({ path: test.info().outputPath(`queue-${input}-${scheme}.png`), animations: "disabled" });
      await press(arrow(page, "w2", "down"));
      await expect.poll(() => order(page)).toEqual(["w1", "w3", "w2", "w4", "w5", "w6"]);
      await expect(place(page, "w2")).toHaveAccessibleName("Paper Boats, place 3 of 6 in the Usenet queue");
      await press(arrow(page, "w2", "up"));
      await expect.poll(() => order(page)).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);
      await press(arrow(page, "w2", "up"));
      await expect.poll(() => order(page)).toEqual(["w2", "w1", "w3", "w4", "w5", "w6"]);
      expect(state.moves).toEqual([
        { id: "w2", step: "later", seen: ["w1", "w2", "w3", "w4", "w5", "w6"] },
        { id: "w2", step: "earlier", seen: ["w1", "w3", "w2", "w4", "w5", "w6"] },
        { id: "w2", step: "earlier", seen: ["w1", "w2", "w3", "w4", "w5", "w6"] },
      ]);
      await expect(page.getByRole("menu")).toHaveCount(0);
      const select = row.getByRole("checkbox");
      await select.check();
      await expect(select).toBeChecked();
      await select.uncheck();
      await page.getByRole("button", { name: "Pause Night Ferry" }).click({ trial: true });
      await page.getByTestId("remove-w2").click({ trial: true });
      // Reload reads the saved order again.
      await page.reload();
      await expect.poll(() => order(page)).toEqual(["w2", "w1", "w3", "w4", "w5", "w6"]);
    });

    test(`the arrows work in every layout by ${input}`, async ({ page }) => {
      await openQueue(page);
      const grid = page.getByTestId("queue-grid");
      let down = true;
      for (const layout of [...LAYOUTS, "Details"]) {
        await grid.getByRole("button", { name: `${layout} layout` }).click();
        const button = arrow(page, "w2", down ? "down" : "up");
        await button.evaluate(each => each.scrollIntoView({ block: "center", inline: "center" }));
        for (const direction of ["up", "down"] as const) {
          expect(await target(arrow(page, "w2", direction)), layout).toBeGreaterThanOrEqual(input === "touch" ? 44 : 28);
        }
        await grid.screenshot({ path: test.info().outputPath(`${layout}.png`), animations: "disabled" });
        await (input === "touch" ? button.tap() : button.click());
        await expect.poll(() => order(page), { message: layout }).toEqual(down ? ["w1", "w3", "w2", "w4", "w5", "w6"] : ["w1", "w2", "w3", "w4", "w5", "w6"]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), layout).toBeLessThanOrEqual(0);
        down = !down;
      }
    });
  });
}

test("a swipe that starts on an arrow scrolls and moves nothing", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const state = await openQueue(page);
  const at = await box(arrow(page, "w2", "down"));
  const before = await page.evaluate(() => scrollY);
  const cdp = await context.newCDPSession(page);
  const x = at.x + at.width / 2, y = at.y + at.height / 2;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let i = 1; i <= 12; i++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - i * 10 }] }); await page.waitForTimeout(12); }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(before + 40);
  expect(state.moves).toEqual([]);
  await context.close();
});

test("the keyboard moves a download to the end of the queue and keeps the focus", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page);
  await expect(arrow(page, "w1", "up")).toBeDisabled();
  await expect(arrow(page, "w1", "down")).toBeEnabled();
  await expect(arrow(page, "w6", "up")).toBeEnabled();
  await expect(arrow(page, "w6", "down")).toBeDisabled();
  // One waiting download alone in its queue has no other place.
  await expect(arrow(page, "t1", "up")).toBeDisabled();
  await expect(arrow(page, "t1", "down")).toBeDisabled();
  const up = arrow(page, "w3", "up");
  await up.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => order(page)).toEqual(["w1", "w3", "w2", "w4", "w5", "w6"]);
  await expect(up).toBeEnabled();
  await expect(up).toBeFocused();
  await expect(page.getByText("A Long Night Before the Harvest Festival is now at place 2 of 6 in the Usenet queue.")).toBeAttached();
  await page.keyboard.press("Space");
  await expect.poll(() => order(page)).toEqual(["w3", "w1", "w2", "w4", "w5", "w6"]);
  await expect(arrow(page, "w3", "down")).toBeEnabled();
  await expect(up).toBeDisabled();
  await expect(up).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(arrow(page, "w3", "down")).toBeFocused();
  expect(state.moves.map(move => move.step)).toEqual(["earlier", "earlier"]);
});

test("a second press waits for the first move", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page, { delay: 900 });
  await arrow(page, "w2", "down").dblclick();
  await expect(arrow(page, "w4", "up")).toBeDisabled();
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("pending.png") });
  const tip = await box(page.getByRole("tooltip", { name: "Move down" })), up = await box(arrow(page, "w2", "up"));
  expect(tip.y, "the tip does not cover the other arrow").toBeGreaterThanOrEqual(up.y + up.height);
  await arrow(page, "w4", "up").click({ force: true });
  await expect.poll(() => order(page)).toEqual(["w1", "w3", "w2", "w4", "w5", "w6"]);
  await expect(arrow(page, "w4", "up")).toBeEnabled();
  expect(state.moves).toHaveLength(1);
});

test("a refused move keeps the order and says why at the row", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const message = "The queue order changed before this move. Nothing was moved. Check the order, then try again.";
  await openQueue(page, { failures: [{ status: 409, error: message }] });
  await arrow(page, "w4", "up").click();
  // The notice is above the list, off the screen.
  const reason = page.getByRole("tooltip").filter({ hasText: message });
  await expect(reason).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath("refused.png") });
  await expect(page.getByTestId("inline-notice")).toContainText(message);
  expect(await order(page)).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);
  await arrow(page, "w4", "up").click();
  await expect.poll(() => order(page)).toEqual(["w1", "w2", "w4", "w3", "w5", "w6"]);
  await expect(reason).toHaveCount(0);
});

test("up is up on the screen when the last download to start is at the top", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page, { desc: true });
  expect(await order(page)).toEqual(["w6", "w5", "w4", "w3", "w2", "w1"]);
  await expect(arrow(page, "w6", "up")).toBeDisabled();
  await expect(arrow(page, "w1", "down")).toBeDisabled();
  await arrow(page, "w3", "up").click();
  await expect.poll(() => order(page)).toEqual(["w6", "w5", "w3", "w4", "w2", "w1"]);
  expect(state.moves).toEqual([expect.objectContaining({ id: "w3", step: "later" })]);
});

test("only waiting downloads of the built-in engines have arrows", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 1000 });
  const state = await openQueue(page);
  await expect(page.getByText("Set in SABnzbd")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Move (up|down): (Low Tide|Night Ferry)/ })).toHaveCount(0);
  // The download starts while the list is open.
  state.started.push({ ...state.usenet.shift()!, state: "downloading", status: "downloading" });
  await expect(place(page, "w1")).toHaveCount(0, { timeout: 8000 });
  await expect(arrow(page, "w2", "up")).toBeDisabled();
  await arrow(page, "w2", "down").click();
  await expect.poll(() => order(page)).toEqual(["w3", "w2", "w4", "w5", "w6"]);
});

test("the arrows change the queue while another sort stays", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  await openQueue(page, { sorted: false });
  await page.getByRole("columnheader", { name: "Release" }).click();
  await expect(page.getByRole("columnheader", { name: "Release" })).toHaveAttribute("aria-sort", "ascending");
  const before = await order(page);
  await arrow(page, "w3", "up").click();
  await expect(place(page, "w3")).toHaveAccessibleName(/place 2 of 6/);
  await expect(place(page, "w2")).toHaveAccessibleName(/place 3 of 6/);
  expect(await order(page)).toEqual(before);
  await expect(page.getByRole("columnheader", { name: "Release" })).toHaveAttribute("aria-sort", "ascending");
});

test("hiding Title keeps artwork out of the Queue cell", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  await openQueue(page);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.getByTestId("queue-grid").getByRole("button", { name: "Customize" }).click();
  await page.getByRole("menuitem", { name: "Title Selected", exact: true }).click();
  await page.keyboard.press("Escape");
  const row = rowOf(page, "w1");
  await expect(row.locator(".tantalar-explorer__table-title")).toHaveCount(0);
  await expect(row.locator("td > [data-queue-place]")).toBeVisible();
});

for (const scheme of ["light", "dark"] as const) test(`the Queue label lines up with the number and arrows in ${scheme}`, async ({ page }) => {
  await openQueue(page, { scheme });
  const grid = page.getByTestId("queue-grid");
  for (const width of [390, 1540]) {
    await page.setViewportSize({ width, height: 900 });
    for (const layout of LAYOUTS) {
      await grid.getByRole("button", { name: `${layout} layout` }).click();
      const card = rowOf(page, "w2");
      // Finish the sidebar transition after a resize before comparing positions
      // from separate browser calls. Measure the same layout as the screenshot.
      await card.screenshot({ path: test.info().outputPath(`${layout}-${width}.png`), animations: "disabled" });
      const label = await box(card.getByText("Queue", { exact: true }));
      const control = await box(place(page, "w2"));
      const middle = (at: { y: number; height: number }) => at.y + at.height / 2;
      const up = await box(arrow(page, "w2", "up")), down = await box(arrow(page, "w2", "down"));
      expect(Math.abs(middle(up) - middle(down)), `${layout} at ${width}`).toBeLessThan(1);
      expect(Math.abs(middle(up) - middle(await box(place(page, "w2").getByText("2", { exact: true })))), `${layout} at ${width}`).toBeLessThan(1);
      const inside = await box(card);
      expect(control.x + control.width, `${layout} at ${width}`).toBeLessThanOrEqual(inside.x + inside.width);
      if (layout === "List") {
        const codec = await box(card.getByText("HEVC", { exact: true }));
        const status = await box(card.getByText("Queued", { exact: true }));
        for (const [name, tag] of [["Codec", codec], ["Status", status]] as const) {
          const heading = await box(card.getByText(name, { exact: true }));
          const offset = heading.x + heading.width / 2 - (tag.x + tag.width / 2);
          expect.soft(Math.abs(offset), `${name} at ${width}`).toBeLessThan(1);
        }
        for (const part of [control, status]) expect(Math.abs(middle(part) - middle(codec)), `List at ${width}`).toBeLessThan(1);
        expect(Math.abs(label.x + label.width / 2 - control.x - control.width / 2), `List at ${width}`).toBeLessThan(1);
      }
      // The label is above the arrows, or beside them on their middle line.
      if (label.y + label.height > up.y) {
        expect(label.x + label.width, `${layout} at ${width}`).toBeLessThanOrEqual(control.x);
        expect(Math.abs(middle(label) - middle(control)), `${layout} at ${width}`).toBeLessThan(2);
      }
    }
  }
});

test.describe("download history", () => {
  test.use({ timezoneId: "America/New_York", locale: "en-US" });
  test("activity is local in every layout and independent of the live Release sort", async ({ page }) => {
    await page.setViewportSize({ width: 1540, height: 900 });
    await openQueue(page);
    const live = page.getByTestId("queue-grid");
    await live.getByRole("columnheader", { name: "Release" }).click();
    await expect(live.getByRole("columnheader", { name: "Release" })).toHaveAttribute("aria-sort", "ascending");
    const grid = page.getByTestId("download-history-grid");
    const rows = ["removed", "failed", "completed"].map((status, index) => job(String(index), TITLES[index]!, {
      status, state: status === "removed" ? "paused" : status, removed: status === "removed",
      progressPercent: status === "completed" ? 100 : 55, updatedAt: `2026-07-04T0${3 - index}:15:00Z`,
    }));
    await page.route(url => url.pathname === "/api/v1/queue" && url.searchParams.get("view") === "history", route => {
      const query = new URL(route.request().url()).searchParams;
      const newest = query.get("sort") === "updatedAt" && query.get("desc") === "true";
      return route.fulfill({ json: { jobs: newest ? rows : [...rows].reverse(), total: rows.length, facets: {} } });
    });
    const tab = page.getByRole("tab", { name: "History", exact: true });
    await expect(page.getByRole("switch", { name: "Show download history" })).toHaveCount(0);
    await tab.click();
    await expect(page).toHaveURL(/downloads\?tab=history$/);
    await page.reload();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    const activity = grid.getByRole("columnheader", { name: "Activity" });
    await expect(activity).toHaveAttribute("aria-sort", "descending");
    const first = grid.locator("tbody tr").first();
    await expect(first).toContainText("Jul 3, 2026");
    await expect(first).toContainText("11:15:00 PM");
    await expect(grid.locator("[data-queue-place]")).toHaveCount(0);
    await expect(grid.getByRole("columnheader", { name: "Queue" })).toHaveCount(0);
    await expect(grid.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    const panel = page.getByRole("tablist", { name: "Download operations" }).locator("..");
    await panel.screenshot({ path: test.info().outputPath("desktop.png"), animations: "disabled" });
    await activity.click();
    await expect(grid.locator("tbody tr").first()).toContainText("9:15:00 PM");
    await grid.getByRole("columnheader", { name: "Release" }).click();
    await expect(grid.getByRole("columnheader", { name: "Release" })).toHaveAttribute("aria-sort", "ascending");
    const search = grid.locator(".tantalar-explorer__search input");
    const searched = page.waitForRequest(request => request.url().includes("/api/v1/queue?") && new URL(request.url()).searchParams.get("search") === "Lighthouse");
    await search.fill("Lighthouse");
    await searched;
    await page.getByRole("tab", { name: "Queue", exact: true }).click();
    await expect(live.locator(".tantalar-explorer__search input")).toHaveValue("");
    await expect(place(page, "w2")).toBeVisible();
    await tab.click();
    await page.setViewportSize({ width: 390, height: 900 });
    for (const layout of LAYOUTS) {
      await grid.getByRole("button", { name: `${layout} layout` }).click();
      const item = grid.locator(".tantalar-explorer__item").first();
      await expect(item).toContainText("Jul 3, 2026");
      await expect(item).toContainText("11:15:00 PM");
      if (layout === "List") {
        await tab.evaluate(el => window.scrollBy({ top: el.getBoundingClientRect().top - 100, behavior: "instant" }));
        await expect(tab).toBeInViewport();
        await page.screenshot({ path: test.info().outputPath("phone.png"), animations: "disabled" });
      }
      await grid.screenshot({ path: test.info().outputPath(layout + ".png"), animations: "disabled" });
    }
  });
});
