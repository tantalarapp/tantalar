import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const NOW = Date.now();
const LONG = "The.Long.Winter.Journey.Through.The.Northern.Forest.Complete.Collection.2160p";
const ROWS = Array.from({ length: 60 }, (_, index) => ({
  id: `event:row-${index}`,
  category: index % 3 ? "Acquisition" : "Other",
  source: "Event",
  occurredAt: new Date(NOW - index * 600_000).toISOString(),
  actor: index % 2 ? "core" : "dev.tantalar.plugin.usenet-native",
  action: index % 2 ? "dev.tantalar.event.release.comparison.completed" : "dev.tantalar.event.mcp.call",
  target: index % 4 ? `${LONG}.${index}` : "—",
  correlationId: `operation-${index}`,
  causationId: null,
  detail: { title: LONG, attempt: index },
}));

const VIEWS = [
  { name: "log", grid: "audit-grid", panel: "Audit inspector panel", dialog: "Inspect operation" },
  { name: "trace", grid: "trace-grid", panel: "Trace inspector panel", dialog: "Inspect event" },
  { name: "mcp", grid: "audit-grid", panel: "Audit inspector panel", dialog: "Inspect operation" },
] as const;

async function open(page: Page, view: (typeof VIEWS)[number], width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.route("**/api/v1/system/activity?*", route => {
    const query = new URL(route.request().url()).searchParams;
    const found = ROWS.filter(row => row.action.startsWith(query.get("typePrefix") ?? "")
      && (!query.get("correlationId") || row.correlationId === query.get("correlationId")));
    const size = Number(query.get("pageSize") ?? 25);
    const start = (Number(query.get("page") ?? 1) - 1) * size;
    return route.fulfill({ json: { entries: found.slice(start, start + size), total: found.length, asOf: new Date(NOW).toISOString() } });
  });
  await signIn(page);
  await page.goto(`/#/admin/audit/${view.name}`);
  await expect(page.getByTestId(view.grid).getByRole("row", { name: /^Inspect / })).toHaveCount(25);
}

/** Left and right edges of the timeline above, the toolbar, the table's visible box, and the open panel. */
const edges = (page: Page, grid: string) => page.getByTestId(grid).evaluate(node => {
  const edge = (element: Element | null | undefined) => {
    const box = element?.getBoundingClientRect();
    return box ? { left: Math.round(box.left), right: Math.round(box.right) } : null;
  };
  const table = node.querySelector("table")!;
  let clip: HTMLElement = table.parentElement!;
  while (clip !== node && getComputedStyle(clip).overflowX === "visible") clip = clip.parentElement!;
  return {
    content: edge(node.closest("[data-testid$='-view']"))!,
    toolbar: edge(node.querySelector(".tantalar-dense-grid__toolbar"))!,
    table: edge(clip)!,
    hidden: Math.max(0, clip.scrollWidth - clip.clientWidth, Math.round(table.getBoundingClientRect().right - clip.getBoundingClientRect().right)),
    panel: edge(document.querySelector(".tantalar-audit-workspace__inspector")),
    page: document.documentElement.scrollWidth - window.innerWidth,
  };
});

for (const view of VIEWS) {
  for (const width of [1280, 1440, 1920]) {
    test(`${view.name} gives the table the full width until a record is open at ${width}px`, async ({ page }) => {
      await open(page, view, width, 1000);
      const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${view.name}-${width}-${name}.png`), animations: "disabled" });
      const closed = await edges(page, view.grid);
      await shot("closed");
      expect(closed.panel).toBeNull();
      expect(closed.toolbar).toEqual(closed.content);
      expect(closed.table).toEqual(closed.content);
      expect(closed.hidden).toBe(0);
      expect(closed.page).toBeLessThanOrEqual(0);

      const row = page.getByTestId(view.grid).getByRole("row", { name: /^Inspect / }).nth(1);
      await row.click();
      const panel = page.getByRole("complementary", { name: view.panel });
      await expect(panel).toBeVisible();
      const opened = await edges(page, view.grid);
      await shot("open");
      const line = row.locator("xpath=following-sibling::tr[1][contains(@class, 'tantalar-grid-detail')]");
      if (await line.count()) expect(await line.evaluate(node => getComputedStyle(node).backgroundColor)).toBe(await row.evaluate(node => getComputedStyle(node).backgroundColor));
      expect(opened.table.right).toBeLessThan(opened.panel!.left);
      expect(opened.toolbar.right).toBeLessThan(opened.panel!.left);
      expect(opened.panel!.right).toBe(opened.content.right);
      expect(opened.hidden).toBe(0);
      expect(opened.page).toBeLessThanOrEqual(0);

      await panel.getByRole("button", { name: "Close", exact: true }).click();
      await expect(panel).toHaveCount(0);
      expect(await edges(page, view.grid)).toEqual(closed);
    });
  }

  for (const width of [390, 768]) {
    test(`${view.name} opens a record over the table at ${width}px`, async ({ page }) => {
      await open(page, view, width, 844);
      const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${view.name}-${width}-${name}.png`), animations: "disabled" });
      const closed = await edges(page, view.grid);
      await page.getByTestId(view.grid).scrollIntoViewIfNeeded();
      await shot("closed");
      expect(closed.toolbar).toEqual(closed.content);
      expect(closed.table).toEqual(closed.content);
      expect(closed.hidden).toBe(0);
      expect(closed.page).toBeLessThanOrEqual(0);

      // The values under the row open the record too.
      await page.getByTestId(view.grid).locator(".tantalar-grid-folded").nth(1).click();
      const pane = page.getByRole("dialog", { name: view.dialog });
      await expect(pane).toBeVisible();
      await expect(page.locator(".tantalar-audit-workspace__inspector")).toHaveCount(0);
      // The pane slides in, so wait for its final place.
      await expect.poll(async () => { const box = (await pane.boundingBox())!; return box.x + box.width; }).toBeLessThanOrEqual(width);
      expect((await pane.boundingBox())!.x).toBeGreaterThanOrEqual(0);
      await shot("open");
      expect(await pane.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);

      await pane.getByRole("button", { name: "Close", exact: true }).click();
      await expect(pane).toBeHidden();
      expect(await edges(page, view.grid)).toEqual(closed);
    });
  }
}
