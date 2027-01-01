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
async function openQueue(page: Page, { sorted = true, scheme = "dark", failures = [] as Array<{ status: number; error: string }>, waiting = TITLES.length, delay = 0 } = {}) {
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
    ? route.fulfill({ json: { preferences: { colorScheme: scheme, "collection:queue-grid": { hiddenColumns: [], density: "dense", sorting: sorted ? [{ id: "queueOrder", desc: false }] : [] } } } }) : route.fulfill({ json: {} }));
  await page.route(url => url.pathname === "/api/v1/queue", route => {
    state.polls += 1;
    // Each answer has new progress, and sometimes one more line, as in a real queue.
    state.run = { ...state.run, progressPercent: Math.min(99, 30 + state.polls), receivedBytes: 1_260_000_000 + state.polls * 9_000_000, updatedAt: new Date().toISOString() };
    const query = new URL(route.request().url()).searchParams;
    const search = (query.get("search") ?? "").toLowerCase();
    const all = [state.run, ...state.started, ...placed(state.usenet), ...placed(state.torrent), state.outside].filter(item => JSON.stringify(item.media).toLowerCase().includes(search));
    const rows = query.get("sort") === "queueOrder" ? all : [...all].sort((a, b) => a.title!.toString().localeCompare(b.title!.toString()));
    const size = Number(query.get("pageSize") ?? 25), from = (Number(query.get("page") ?? 1) - 1) * size;
    return route.fulfill({ json: { jobs: rows.slice(from, from + size), total: rows.length, facets: {} } });
  });
  await page.route("**/api/v1/queue/*/actions", async route => {
    const id = route.request().url().split("/").at(-2)!;
    const { action, ...move } = route.request().postDataJSON() as { action: string; step?: string; before?: string; after?: string };
    expect(action).toBe("move");
    state.moves.push({ id, ...move });
    if (delay) await new Promise(done => setTimeout(done, delay));
    const failure = failures.shift();
    if (failure) return route.fulfill({ status: failure.status, json: { error: failure.error } });
    const list = id.startsWith("t") ? state.torrent : state.usenet;
    const from = list.findIndex(item => item.jobId === id);
    const [item] = list.splice(from, 1);
    const anchor = list.findIndex(other => other.jobId === (move.before ?? move.after));
    const to = move.step === "first" ? 0 : move.step === "last" ? list.length : move.step === "earlier" ? from - 1 : move.step === "later" ? from + 1 : anchor + (move.after ? 1 : 0);
    list.splice(to, 0, item!);
    return route.fulfill({ json: { moved: true, position: to + 1, total: list.length } });
  });
  await signIn(page);
  await page.goto("/#/admin/acquisition/downloads");
  await expect(grip(page, "w1")).toBeVisible();
  if (sorted) await expect(grip(page, "w1")).toHaveAttribute("data-draggable", "asc");
  // The page has a chart above the list. Bring the list into view.
  await rowOf(page, "w1").evaluate(row => window.scrollBy({ top: row.getBoundingClientRect().top - 180, behavior: "instant" }));
  return state;
}

const grip = (page: Page, id: string) => page.locator(`[data-queue-grip="${id}"]`);
const order = (page: Page) => page.locator("[data-queue-grip^=w]").evaluateAll(grips => grips.map(each => (each as HTMLElement).dataset.queueGrip));
const box = async (locator: Locator) => (await locator.boundingBox())!;
const rowOf = (page: Page, id: string) => page.locator("tbody > tr, .tantalar-explorer__item").filter({ has: grip(page, id) });
const centre = async (locator: Locator) => { const at = await box(locator); return { x: at.x + at.width / 2, y: at.y + at.height / 2 }; };

/** Records the top of every waiting row and the pointer in each frame. */
async function record(page: Page) {
  await page.evaluate(() => {
    const log: Array<{ at: number; pointer: number; held: string | null; tops: Record<string, number>; heights: Record<string, number> }> = [];
    let pointer = 0;
    addEventListener("pointermove", event => { pointer = event.clientY; }, true);
    Object.assign(window, { motionLog: log });
    // The drag moves its row in a frame callback. A message comes after all callbacks of the frame, so it reads what is painted.
    const painted = new MessageChannel();
    let pointed = 0;
    const frame = () => { pointed = pointer; painted.port2.postMessage(0); requestAnimationFrame(frame); };
    painted.port1.onmessage = () => {
      const pointer = pointed;
      const tops: Record<string, number> = {}, heights: Record<string, number> = {};
      let held: string | null = null;
      for (const each of document.querySelectorAll<HTMLElement>("[data-queue-grip^=w]")) {
        const row = each.closest<HTMLElement>("tr, article")!;
        const rect = row.getBoundingClientRect();
        tops[each.dataset.queueGrip!] = rect.top;
        heights[each.dataset.queueGrip!] = rect.height;
        if (row.dataset.queueDrag === "held") held = each.dataset.queueGrip!;
      }
      log.push({ at: performance.now(), pointer, held, tops, heights });
    };
    requestAnimationFrame(frame);
  });
  return () => page.evaluate(() => (window as unknown as { motionLog: Array<{ at: number; pointer: number; held: string | null; tops: Record<string, number>; heights: Record<string, number> }> }).motionLog);
}

type Pointer = { down: (x: number, y: number) => Promise<unknown>; move: (x: number, y: number) => Promise<unknown>; up: () => Promise<unknown> };
const mouse = (page: Page): Pointer => ({ down: async (x, y) => { await page.mouse.move(x, y); await page.mouse.down(); }, move: (x, y) => page.mouse.move(x, y), up: () => page.mouse.up() });
async function finger(page: Page): Promise<Pointer> {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", touchPoints: { x: number; y: number }[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  return { down: (x, y) => send("touchStart", [{ x, y }]), move: (x, y) => send("touchMove", [{ x, y }]), up: () => send("touchEnd", []) };
}
async function glide(page: Page, pointer: Pointer, from: { x: number; y: number }, to: { x: number; y: number }, steps = 24) {
  for (let i = 1; i <= steps; i++) {
    await pointer.move(from.x + (to.x - from.x) * i / steps, from.y + (to.y - from.y) * i / steps);
    await page.waitForTimeout(12);
  }
}

for (const input of ["mouse", "touch"] as const) {
  test.describe(input, () => {
    test.use(input === "touch" ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1540, height: 900 } });
    for (const scheme of ["light", "dark"] as const) test(`the left Queue button takes a ${input} drag near the edge in ${scheme}`, async ({ page }) => {
      const state = await openQueue(page, { scheme });
      const handle = grip(page, "w1");
      const row = rowOf(page, "w1");
      const at = await box(handle);
      if (input === "mouse") {
        const first = row.locator("td:not(.tantalar-grid-select, .tantalar-grid-leading)").first();
        await expect(first.locator("[data-queue-grip]")).toHaveCount(1, { timeout: 1000 });
        const cell = await box(first);
        for (const key of ["x", "y", "width", "height"] as const) expect(Math.abs(at[key] - cell[key])).toBeLessThan(1);
        await expect(row.locator(".tantalar-explorer__table-title")).toContainText("The Lighthouse Keepers");
        for (const [id, word] of [["w1", "Lighthouse"], ["w6", "Cartographer"]] as const) {
          const lines = await rowOf(page, id).locator(".tantalar-download-title").evaluate((title, word) => {
            const text = title.firstElementChild!.firstChild!;
            const start = text.textContent!.indexOf(word);
            const range = document.createRange();
            range.setStart(text, start);
            range.setEnd(text, start + word.length);
            return range.getClientRects().length;
          }, word);
          expect(lines, word).toBe(1);
        }
      } else {
        expect(at.width).toBeGreaterThanOrEqual(56);
        expect(at.height).toBeGreaterThanOrEqual(44);
        expect(at.x).toBeLessThan((await box(row.getByText("HEVC"))).x);
        expect(await row.evaluate(node => getComputedStyle(node).touchAction)).toBe("auto");
      }
      const clear = async () => {
        await expect(handle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(handle).toHaveCSS("border-top-width", "0px");
      };
      await clear();
      const right = at.x + at.width - 4, bottom = at.y + at.height - 5;
      if (input === "mouse") {
        await page.mouse.move(right, bottom);
        await clear();
        await page.mouse.down();
        await clear();
        await page.mouse.up();
      } else await page.touchscreen.tap(right, bottom);
      await clear();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath(`left-${input}-${scheme}.png`) });
      const pointer = input === "mouse" ? mouse(page) : await finger(page);
      const x = at.x + 3, y = at.y + 4;
      await pointer.down(x, y);
      await pointer.move(x, y + 15);
      await expect(row).toHaveAttribute("data-queue-drag", "held");
      await pointer.move(x, y + (await box(rowOf(page, "w2"))).height);
      await page.waitForTimeout(150);
      await pointer.up();
      await expect.poll(() => state.moves.length).toBe(1);
      expect(state.moves[0]).toMatchObject({ id: "w1", after: "w2" });
      const select = row.getByRole("checkbox");
      await select.check();
      await expect(select).toBeChecked();
      await select.uncheck();
      await page.getByRole("button", { name: "Pause Night Ferry" }).click({ trial: true });
    });

    if (input === "touch") test("a swipe outside Queue scrolls without moving a download", async ({ page }) => {
      const state = await openQueue(page);
      const pointer = await finger(page);
      const start = await centre(rowOf(page, "w1"));
      const before = await page.evaluate(() => scrollY);
      await pointer.down(start.x, start.y);
      await glide(page, pointer, start, { ...start, y: start.y - 120 });
      await pointer.up();
      await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(before + 40);
      expect(state.moves).toEqual([]);
    });

    test(`a ${input} drag follows the pointer, turns around, survives live progress and lands without a jump`, async ({ page }) => {
      const state = await openQueue(page, { delay: 400 });
      const pointer = input === "mouse" ? mouse(page) : await finger(page);
      const read = await record(page);
      const start = await centre(grip(page, "w2"));
      const size = await box(rowOf(page, "w2"));
      const polls = state.polls;
      const transform = (id: string) => rowOf(page, id).evaluate(row => row.style.transform);

      await pointer.down(start.x, start.y);
      // Down, until the fourth row made place. On a phone the list scrolls at the edge of the screen for this.
      let y = start.y;
      const step = async (by: number) => { y = Math.max(150, Math.min(page.viewportSize()!.height - 12, y + by)); await pointer.move(start.x, y); await page.waitForTimeout(12); };
      for (let i = 0; i < 400 && !await transform("w4"); i++) await step(9);
      expect(await transform("w4")).not.toBe("");
      await expect(rowOf(page, "w2")).toHaveAttribute("data-queue-drag", "held");
      // The drag waits here, away from the edge, while the list gets new progress.
      while (y > page.viewportSize()!.height - 90) await step(-9);
      await expect.poll(() => state.polls, { timeout: 12_000 }).toBeGreaterThan(polls + 1);
      expect(await order(page)).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);
      // Back, until the fourth row returned. The third one still makes place.
      for (let i = 0; i < 400 && await transform("w4"); i++) await step(-9);
      expect(await transform("w3")).not.toBe("");
      await page.waitForTimeout(260);
      await pointer.up();
      await expect.poll(() => state.moves.length).toBe(1);
      await expect.poll(() => order(page)).toEqual(["w1", "w3", "w2", "w4", "w5", "w6"]);
      expect(state.moves[0]).toEqual({ id: "w2", after: "w3", seen: ["w1", "w2", "w3", "w4", "w5", "w6"] });
      await expect(grip(page, "w2")).toHaveAccessibleName(/place 3 of 6/);
      await page.waitForTimeout(1200);

      const log = await read();
      const held = log.filter(entry => entry.held === "w2");
      expect(held.length).toBeGreaterThan(30);
      // Direct tracking: the distance between the pointer and the row stays the same, also after a turn.
      const distance = held.map(entry => entry.pointer - entry.tops.w2!);
      expect(Math.max(...distance) - Math.min(...distance)).toBeLessThanOrEqual(1.5);
      expect(Math.abs(distance[0]! - (start.y - size.y))).toBeLessThanOrEqual(5);
      for (const entry of held) expect(Math.abs(entry.heights.w2! - size.height)).toBeLessThanOrEqual(1);
      // After the pointer let go, each row makes one smooth slide to its last place: no frame takes a large part of the
      // way, and no row goes too far or back, also when the server confirms and the list loads again.
      const after = log.slice(log.indexOf(held.at(-1)!));
      for (const id of ["w1", "w2", "w3", "w4", "w5", "w6"]) {
        const distance = Math.abs(after.at(-1)!.tops[id]! - after[0]!.tops[id]!);
        let path = 0;
        for (let i = 1; i < after.length; i++) {
          const moved = Math.abs(after[i]!.tops[id]! - after[i - 1]!.tops[id]!);
          const elapsed = Math.max(17, after[i]!.at - after[i - 1]!.at);
          path += moved;
          // The fastest part of the 220 ms curve is four times its mean speed.
          expect(moved, `${id} at ${Math.round(after[i]!.at - after[0]!.at)} ms`).toBeLessThanOrEqual(Math.max(6, distance * 4.4 * elapsed / 220));
        }
        expect(path, `the path of ${id}`).toBeLessThanOrEqual(distance + 4);
      }
      // Reload reads the saved order again.
      await page.reload();
      await expect.poll(() => order(page)).toEqual(["w1", "w3", "w2", "w4", "w5", "w6"]);
    });

    test(`Escape or a lost ${input} pointer returns the row, and the page scrolls at its edge`, async ({ page }) => {
      const state = await openQueue(page);
      const pointer = input === "mouse" ? mouse(page) : await finger(page);
      await page.setViewportSize({ width: input === "mouse" ? 1540 : 390, height: 560 });
      const row = grip(page, "w1");
      await row.evaluate(each => each.scrollIntoView({ block: "center" }));
      const start = await centre(row);
      await pointer.down(start.x, start.y);
      await glide(page, pointer, start, { x: start.x, y: 550 });
      await expect.poll(async () => (await box(rowOf(page, "w6"))).y + (await box(rowOf(page, "w6"))).height, { timeout: 8000 }).toBeLessThanOrEqual(562);
      await page.keyboard.press("Escape");
      await pointer.up();
      await expect(page.locator("[data-queue-drag]")).toHaveCount(0);
      expect(await order(page)).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);
      await expect(page.getByRole("menu")).toHaveCount(0);
      expect(state.moves).toEqual([]);
    });
  });
}

test("releasing over the grip after Escape does not open its menu or block the next click", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page);
  const handle = grip(page, "w1");
  const start = await centre(handle);
  const pointer = mouse(page);
  await pointer.down(start.x, start.y);
  await pointer.move(start.x, start.y + 110);
  await expect(rowOf(page, "w1")).toHaveAttribute("data-queue-drag", "held");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-queue-drag]")).toHaveCount(0);
  await pointer.move(start.x, start.y);
  await pointer.up();
  await expect(handle).toHaveAttribute("aria-expanded", "false");
  expect(state.moves).toEqual([]);
  await handle.click();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("a refused move returns the row and says why", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  await openQueue(page, { failures: [{ status: 409, error: "The queue order changed before this move. Nothing was moved. Check the order, then try again." }] });
  const start = await centre(grip(page, "w4")), end = await centre(grip(page, "w1"));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await glide(page, mouse(page), start, { x: end.x, y: end.y - 8 });
  await page.mouse.up();
  // The notice is above the list, off the screen. The reason also shows at the row.
  const reason = page.locator(".tantalar-queue-hint");
  await expect(reason).toContainText("The queue order changed before this move.");
  await expect(reason).toBeInViewport({ ratio: 1 });
  await expect(page.getByText("The queue order changed before this move.")).toHaveCount(2);
  await expect.poll(() => order(page)).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);
});

test("a press that the window interrupts, or whose download starts, leaves the list usable", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page);
  const press = await centre(grip(page, "w1"));
  await page.mouse.move(press.x, press.y);
  await page.mouse.down();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await grip(page, "w2").focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => order(page)).toEqual(["w1", "w3", "w2", "w4", "w5", "w6"]);
  await page.mouse.up();
  await page.keyboard.press("Escape");

  // The pressed download starts before the pointer moves.
  const next = await centre(grip(page, "w1"));
  await page.mouse.move(next.x, next.y);
  await page.mouse.down();
  state.started.push({ ...state.usenet.shift()!, state: "downloading", status: "downloading" });
  await expect(grip(page, "w1")).toHaveCount(0, { timeout: 8000 });
  await glide(page, mouse(page), next, { x: next.x, y: next.y + 160 }, 8);
  await expect(page.locator("[data-queue-drag]")).toHaveCount(0);
  await page.mouse.up();

  // A neighbour starts before the pointer moves. The drag uses the rows that wait now.
  const third = await centre(grip(page, "w4"));
  await page.mouse.move(third.x, third.y);
  await page.mouse.down();
  state.started.push({ ...state.usenet.shift()!, state: "downloading", status: "downloading" });
  await expect(grip(page, "w3")).toHaveCount(0, { timeout: 8000 });
  const top = await box(rowOf(page, "w2"));
  await glide(page, mouse(page), third, { x: third.x, y: top.y + 10 }, 10);
  await page.mouse.up();
  await expect.poll(() => state.moves.at(-1)).toEqual({ id: "w4", before: "w2", seen: ["w2", "w4", "w5", "w6"] });
  await expect.poll(() => order(page)).toEqual(["w4", "w2", "w5", "w6"]);
  expect(errors).toEqual([]);
});

test("a row that still slides to its place follows the pointer at once when it is taken again", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  await openQueue(page, { delay: 300, failures: [{ status: 503, error: "The download engine did not confirm the move." }] });
  const start = await centre(grip(page, "w1")), end = await centre(grip(page, "w3"));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await glide(page, mouse(page), start, { x: end.x, y: end.y + 30 }, 10);
  await page.mouse.up();
  // The server refuses, and the row slides back. The test makes this slide slow, to take the row in the middle of it.
  await page.waitForFunction(() => {
    const slides = document.getAnimations().filter(each => each.id === "queue-slide");
    for (const slide of slides) slide.updatePlaybackRate(0.02);
    return slides.length > 0;
  }, undefined, { polling: "raf" });
  const read = await record(page);
  const again = await centre(grip(page, "w1"));
  await page.mouse.move(again.x, again.y);
  await page.mouse.down();
  await glide(page, mouse(page), again, { x: again.x, y: again.y + 90 }, 20);
    // Rows pass over each other here, so the pointer takes the one on top.
  const held = (await read()).filter(entry => entry.held);
  expect(held.length).toBeGreaterThan(8);
  const distance = held.map(entry => entry.pointer - entry.tops[entry.held!]!);
  expect(Math.max(...distance) - Math.min(...distance)).toBeLessThanOrEqual(1.5);
  await page.mouse.up();
});

test("tiles change places over the columns", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page, { waiting: 4 });
  await page.getByTestId("queue-grid").getByRole("button", { name: "Columns layout" }).click();
  // Two columns: the download that runs is beside the first one that waits, and the second one is below.
  await expect.poll(async () => (await box(rowOf(page, "w1"))).x > (await box(rowOf(page, "w2"))).x).toBe(true);
  await grip(page, "w1").evaluate(each => each.scrollIntoView({ block: "center" }));
  const start = await centre(grip(page, "w1"));
  const own = await box(rowOf(page, "w1")), place = await box(rowOf(page, "w2"));
  const end = { x: start.x + place.x - own.x, y: start.y + place.y - own.y };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await glide(page, mouse(page), start, end);
  await page.waitForTimeout(260);
  const held = await box(rowOf(page, "w1"));
  expect(Math.hypot(held.x - place.x, held.y - place.y)).toBeLessThanOrEqual(5);
  await page.mouse.up();
  await expect.poll(() => state.moves.length).toBe(1);
  expect(state.moves[0]).toMatchObject({ id: "w1", after: "w2" });
  await expect.poll(() => order(page)).toEqual(["w2", "w1", "w3", "w4"]);
});

test("a second drag starts before the first one is saved", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page, { delay: 700 });
  for (const [id, target] of [["w1", "w2"], ["w4", "w3"]] as const) {
    const start = await centre(grip(page, id)), end = await centre(grip(page, target));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await glide(page, mouse(page), start, end, 8);
    await page.mouse.up();
    await page.waitForTimeout(60);
  }
  await expect.poll(() => state.moves.length, { timeout: 5000 }).toBe(2);
  expect(state.moves[1]).toEqual({ id: "w4", before: "w3", seen: ["w2", "w1", "w3", "w4", "w5", "w6"] });
  await expect.poll(() => state.usenet.map(item => item.jobId)).toEqual(["w2", "w1", "w4", "w3", "w5", "w6"]);
  await expect.poll(() => order(page)).toEqual(["w2", "w1", "w4", "w3", "w5", "w6"]);
});

test("the keyboard and the menu move a download and keep the focus", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page);
  await grip(page, "w2").focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => order(page)).toEqual(["w1", "w3", "w2", "w4", "w5", "w6"]);
  await expect(grip(page, "w2")).toBeFocused();
  await expect(page.getByText("Paper Boats is now at place 3 of 6 in the Usenet queue.")).toBeAttached();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Start first" }).click();
  await expect.poll(() => order(page)).toEqual(["w2", "w1", "w3", "w4", "w5", "w6"]);
  await expect(grip(page, "w2")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Start first" })).toBeDisabled();
  expect(state.moves.map(move => move.step)).toEqual(["later", "first"]);
});

test("a drag stays in the queue of its engine", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 1000 });
  const state = await openQueue(page);
  await expect(page.getByText("Set in SABnzbd")).toBeVisible();
  await expect(rowOf(page, "run").locator("[data-queue-grip]")).toHaveCount(0);
  const start = await centre(grip(page, "w5")), other = await centre(grip(page, "t1"));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await glide(page, mouse(page), start, { x: start.x, y: other.y + 20 });
  await expect(page.getByText("Each engine has its own queue")).toBeVisible();
  await page.mouse.up();
  await expect(page.getByText("Each engine has its own queue")).toHaveCount(0);
  await expect.poll(() => state.moves).toEqual([expect.objectContaining({ id: "w5", after: "w6" })]);
});

test("another sort offers the queue order instead of a drag, and Release sorting stays", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  const state = await openQueue(page, { sorted: false });
  await page.getByRole("columnheader", { name: "Release" }).click();
  await expect(page.getByRole("columnheader", { name: "Release" })).toHaveAttribute("aria-sort", "ascending");
  await expect(page.getByText("HEVC").first()).toBeVisible();
  const start = await centre(grip(page, "w3"));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await glide(page, mouse(page), start, { x: start.x, y: start.y + 90 }, 6);
  await page.mouse.up();
  await page.getByRole("menuitem", { name: "Show queue order to drag" }).click();
  await expect(grip(page, "w3")).toHaveAttribute("data-draggable", "asc");
  await expect(page.getByRole("button", { name: "Sort by Queue order, first to start" })).toBeVisible();
  expect(state.moves).toEqual([]);
});

test("reduced motion changes places without slides", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1540, height: 900 });
  await openQueue(page);
  const start = await centre(grip(page, "w1")), end = await centre(grip(page, "w2"));
  const top = (await box(rowOf(page, "w1"))).y;
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await glide(page, mouse(page), start, end, 6);
  expect(await rowOf(page, "w2").evaluate(row => getComputedStyle(row).transitionDuration)).toBe("0s");
  expect(Math.abs((await box(rowOf(page, "w2"))).y - top)).toBeLessThanOrEqual(1);
  await page.mouse.up();
  await expect.poll(() => order(page)).toEqual(["w2", "w1", "w3", "w4", "w5", "w6"]);
});

test("hiding Title keeps artwork out of the Queue button", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 900 });
  await openQueue(page);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.getByTestId("queue-grid").getByRole("button", { name: "Customize" }).click();
  await page.getByRole("menuitem", { name: "Title Selected", exact: true }).click();
  await page.keyboard.press("Escape");
  const row = rowOf(page, "w1");
  await expect(row.locator(".tantalar-explorer__table-title")).toHaveCount(0);
  await expect(row.locator("td > [data-queue-grip]")).toBeVisible();
});

for (const scheme of ["light", "dark"] as const) test(`the Queue label is centred over the grip and number in ${scheme}`, async ({ page }) => {
  await openQueue(page, { scheme });
  const grid = page.getByTestId("queue-grid");
  for (const width of [390, 1540]) {
    await page.setViewportSize({ width, height: 900 });
    for (const layout of ["List", "Small tiles", "Medium tiles", "Large tiles", "Two columns"]) {
      await grid.getByRole("button", { name: `${layout} layout` }).click();
      const card = rowOf(page, "w2");
      // Finish the sidebar transition after a resize before comparing positions
      // from separate browser calls. Measure the same layout as the screenshot.
      await card.screenshot({ path: test.info().outputPath(`${layout}-${width}.png`), animations: "disabled" });
      const label = await box(card.getByText("Queue", { exact: true }));
      const handle = grip(page, "w2");
      const icon = await box(handle.locator("svg"));
      const number = await box(handle.getByText("2", { exact: true }));
      if (layout === "List") {
        const codec = await box(card.getByText("HEVC", { exact: true }));
        const status = await box(card.getByText("Queued", { exact: true }));
        for (const [name, tag] of [["Codec", codec], ["Status", status]] as const) {
          const heading = await box(card.getByText(name, { exact: true }));
          const offset = heading.x + heading.width / 2 - (tag.x + tag.width / 2);
          expect.soft(Math.abs(offset), `${name} at ${width}`).toBeLessThan(1);
        }
        for (const part of [icon, number, status]) {
          expect(Math.abs(part.y + part.height / 2 - codec.y - codec.height / 2), `List at ${width}`).toBeLessThan(1);
        }
      }
      if (label.y + label.height <= icon.y) {
        const offset = label.x + label.width / 2 - (icon.x + number.x + number.width) / 2;
        expect(Math.abs(offset), `${layout} at ${width}`).toBeLessThan(1);
      } else {
        expect(label.x + label.width).toBeLessThanOrEqual(icon.x);
      }
    }
  }
});
