/** Downloads: the video codec has its own column and appears one time in each layout. */
import { expect, test, type Page } from "@playwright/test";
import { signIn, small } from "./helpers";

const art = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300"><rect width="100%" height="100%" fill="#23506a"/><circle cx="60%" cy="35%" r="22%" fill="#e8b04a"/></svg>`;
const job = (jobId: string, title: string, media: object, more: object = {}) => ({
  jobId, itemKey: jobId, title, source: "usenet", enginePluginId: "engine", state: "downloading", status: "downloading", progressPercent: 42, sizeBytes: 1_400_000_000, receivedBytes: 588_000_000,
  etaAt: null, warnings: [], retryCount: 0, priority: 0, failureReason: null, removed: false, importHandoffPath: null, correlationId: null, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  media: { artworkUrl: "/download-art.svg", quality: "1080p", ...media }, search: { kind: "series", id: jobId }, ...more,
});
const episode = (title: string, year: number, code: string) => ({ title, year, kind: "series", episode: code });
const JOBS = [
  job("lights", "Harbour.Lights.S04E12.1080p.WEB.x265-GRP", episode("Harbour Lights", 2013, "S04E12"), { videoCodec: "hevc" }),
  job("failed", "The.Extraordinary.Voyages.S01E04.1080p.WEB.x264-GRP", episode("The Extraordinary Voyages of the Northern Lighthouse Keepers", 2007, "S01E04"),
    { videoCodec: "h264", state: "failed", status: "failed", failureReason: "Articles are missing", retryCount: 3 }),
  job("unknown", "Clock.House.S01E06.1080p.WEB-GRP", episode("Clock House", 2019, "S01E06"), { state: "paused", status: "paused" }),
  job("film", "Night.Signal.2005.2160p.BluRay.REMUX.HEVC-GRP", { title: "Night Signal", year: 2005, kind: "movie", quality: "2160p" }, { videoCodec: "hevc", bluRayRemux: true, source: "torrent", state: "completed", status: "completed", progressPercent: 100, receivedBytes: 1_400_000_000, importHandoffPath: "/media/Movies/Night Signal" }),
];

async function open(page: Page, scheme: string, width: number, layout: object = {}) {
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences: { colorScheme: scheme, tokenOverrides: {}, ...layout } } }));
  await page.route("**/download-art.svg", route => route.fulfill({ contentType: "image/svg+xml", body: art }));
  await page.route(url => url.pathname === "/api/v1/queue", route => {
    const codec = new URL(route.request().url()).searchParams.get("filter_videoCodec");
    const jobs = JOBS.filter(row => !codec || (row as { videoCodec?: string }).videoCodec === codec);
    return route.fulfill({ json: { jobs, total: jobs.length, facets: { state: ["completed", "downloading", "failed", "paused"], source: ["torrent", "usenet"], videoCodec: ["h264", "hevc"], bluRayRemux: ["true"] } } });
  });
  await signIn(page);
  await page.goto("/#/admin/acquisition/downloads");
  const grid = page.getByTestId("queue-grid");
  await expect(grid.getByText("Clock House")).toBeVisible();
  return grid;
}

for (const scheme of ["dark", "light"]) {
  test(`the table has a Codec column and keeps its buttons in view: ${scheme}`, async ({ page }) => {
    const grid = await open(page, scheme, 1540, { gridDensity: scheme === "light" ? "comfortable" : "dense" });
    await expect(grid.getByRole("columnheader")).toHaveText(["", "", "Queue", "Title", "Codec", "Status", "Engine", "Progress", "Release", "Retries", "Detail", "Import", "Actions"]);
    await expect(grid.getByRole("cell", { name: "Filter Codec: HEVC" })).toHaveCount(2);
    await expect(grid.getByText("2013 · Series · S04E12", { exact: true })).toBeVisible();
    await expect(grid.getByRole("cell", { name: "Torrent", exact: true })).toBeVisible();
    await expect(grid.getByRole("cell", { name: "Imported", exact: true })).toBeVisible();
    // Each header, tag and button is whole. Only a long release name is cut.
    const faults = await grid.evaluate(node => {
      const right = (part: Node) => { const range = document.createRange(); range.selectNodeContents(part); return Math.max(...[...range.getClientRects()].map(box => box.right)); };
      const headers = [...node.querySelectorAll("th[aria-sort]")].filter(th => right(th.firstChild!) > th.getBoundingClientRect().right - 7);
      const parts = [...node.querySelectorAll("td :is([data-codec], [data-kind]), td[data-action] button")].filter(part => part.getBoundingClientRect().right > part.closest("td")!.getBoundingClientRect().right + 0.5);
      const words = [...node.querySelectorAll("td")].filter(td => /^(Usenet|Torrent|Imported)$/.test(td.textContent!) && right(td) > td.getBoundingClientRect().right - 7);
      const wide = node.querySelector("table")!.getBoundingClientRect().right > node.getBoundingClientRect().right + 1;
      return [...headers, ...parts, ...words].map(part => part.textContent).concat(wide ? "table" : []);
    });
    await page.screenshot({ path: test.info().outputPath(`table-${scheme}-1540.png`), animations: "disabled", fullPage: true });
    expect(faults).toEqual([]);
  });

  for (const width of [320, 390, 1440]) {
    test(`each layout names the codec one time: ${scheme} ${width}`, async ({ page }) => {
      const grid = await open(page, scheme, width);
      for (const layout of ["List", "Two columns", "Small tiles", "Medium tiles", "Large tiles"]) {
        await grid.getByRole("button", { name: `${layout} layout` }).click();
        const card = (name: string) => grid.getByRole("listitem").filter({ hasText: name });
        await expect(card("Harbour Lights").getByText("HEVC", { exact: true })).toHaveCount(1);
        const facts = card("Harbour Lights").getByText("2013 · Series · S04E12", { exact: true });
        await expect(facts).toBeVisible();
        expect.soft(await facts.evaluate(el => el.scrollWidth - el.clientWidth), layout).toBeLessThanOrEqual(1);
        expect.soft(await facts.evaluate(el => {
          const code = document.createRange();
          const text = el.firstChild!;
          code.setStart(text, text.textContent!.indexOf("S04E12"));
          code.setEnd(text, text.textContent!.length);
          const box = code.getBoundingClientRect();
          const field = el.closest("[data-primary]")!.getBoundingClientRect();
          return box.bottom <= field.bottom + 1 && box.right <= field.right + 1;
        }), layout).toBe(true);
        await expect(card("Clock House").locator("[data-codec]")).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        await page.screenshot({ path: test.info().outputPath(`${layout.replace(" ", "-")}-${scheme}-${width}.png`), animations: "disabled", fullPage: true });
        if (width < 400) expect.soft(await small(grid.getByRole("listitem").getByRole("button", { name: /^Filter Codec/ })), layout).toEqual([]);
      }
    });
  }
}

test("a saved layout keeps its order and gets the Codec column after the title", async ({ page }) => {
  const saved = { density: "dense", view: "details", hiddenColumns: ["priority"], columnOrder: ["state", "title", "source", "progressPercent", "release", "priority", "retryCount", "failure", "handoff", "actions"], columnWidths: { state: 140 }, sorting: [] };
  const grid = await open(page, "dark", 1540, { "collection:queue-grid": saved });
  await expect(grid.getByRole("columnheader")).toHaveText(["", "", "Queue", "Status", "Title", "Codec", "Engine", "Progress", "Release", "Retries", "Detail", "Import", "Actions"]);
  await grid.getByRole("button", { name: "Filter Codec: H.264" }).click();
  await expect(grid.locator("tbody tr")).toHaveCount(1);
  await expect(grid.getByRole("button", { name: "Remove Codec: H.264 filter" })).toBeVisible();
});
