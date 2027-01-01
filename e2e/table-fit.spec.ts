import { expect, test, type Locator, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const PLUGINS = ["library", "metadata-tmdb-tvdb", "movies", "series", "serving", "vpn-manager", "mcp", "usenet-native", "torrent-native"].map(slug => ({
  manifest: { id: `dev.tantalar.plugin.${slug}`, version: "0.1.0", provides: [] }, state: "healthy", restartCount: 0, builtIn: true,
}));
const LIBRARIES = [
  { id: "lib-movies", name: "Movies", rootPath: "/media/Movies", kind: "movie", enabled: true, createdAt: "2026-12-01T00:00:00.000Z" },
  { id: "lib-tv", name: "TV Shows", rootPath: "/media/TV_Shows", kind: "series", enabled: true, createdAt: "2026-12-01T00:00:00.000Z" },
];
const SCANS = LIBRARIES.map((library, index) => ({
  libraryId: library.id, state: "succeeded", runId: `run-${index}`, trigger: "manual", startedAt: "2026-12-23T19:00:00.000Z", finishedAt: "2026-12-23T19:20:00.000Z",
  outcome: null, error: null, progress: null, counts: { checked: index ? 7000 : 700, discovered: index ? 7 : 1, existing: 0, missingRemoved: 0 },
}));
const title = (id: string, name: string, year: number, fileQualities: string[]) => ({
  id, kind: "series", title: name, year, monitored: false, acquisitionState: "unmonitored", qualityProfile: "hd", localFileCount: fileQualities.length, fileQualities, manualFields: [],
});
const TITLES = [title("simpsons", "The Simpsons", 1989, ["1080p", "720p"]), title("tbbt", "The Big Bang Theory", 2007, ["1080p", "576p", "578p"]), title("none", "Modern Family", 2009, [])];

const WIDTHS = [360, 390, 768, 1024, 1280, 1440, 1920];

async function prepare(page: Page, state: { scheme: string }) {
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET"
    ? route.fulfill({ json: { preferences: { colorScheme: state.scheme, tokenOverrides: {} } } }) : route.fulfill({ json: {} }));
  await page.route(url => url.pathname === "/api/v1/plugins", route => route.fulfill({ json: { plugins: PLUGINS } }));
  await page.route(url => url.pathname === "/api/v1/libraries", route => route.fulfill({ json: { libraries: LIBRARIES } }));
  await page.route(url => url.pathname === "/api/v1/libraries/scans", route => route.fulfill({ json: { scans: SCANS } }));
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => route.fulfill({ json: { items: TITLES, total: TITLES.length, tags: [] } }));
  await signIn(page);
}

/** No sideways scroll in the table, and each row action inside the table's visible box. */
async function expectFit(grid: Locator, rows: number) {
  await expect.poll(() => grid.locator("table").evaluate(table => {
    let node: HTMLElement | null = table.parentElement;
    let extra = 0;
    while (node && !node.matches("[data-testid]")) { extra = Math.max(extra, node.scrollWidth - node.clientWidth); node = node.parentElement; }
    return Math.max(extra, table.getBoundingClientRect().right - node!.getBoundingClientRect().right);
  })).toBeLessThanOrEqual(1);
  const outside = await grid.evaluate(node => {
    const right = node.getBoundingClientRect().right;
    return [...node.querySelectorAll("tbody td[data-action] button")].filter(button => button.getBoundingClientRect().right > right + 0.5
      || button.getBoundingClientRect().right > button.closest("td")!.getBoundingClientRect().right + 0.5).length;
  });
  expect(outside).toBe(0);
  await expect(grid.getByRole("button", { name: /^More actions for/ })).toHaveCount(rows);
}

for (const [name, route, rows] of [["plugins", "extensions", PLUGINS.length], ["libraries", "media/libraries", LIBRARIES.length]] as const) {
  test(`the ${name} table fits each width and keeps every value and action`, async ({ page }) => {
    await prepare(page, { scheme: "dark" });
    await page.goto(`/#/admin/${route}`);
    const grid = page.getByTestId(`${name}-grid`);
    await grid.getByRole("button", { name: "Details layout" }).click();
    const body = grid.locator("tbody");
    // Resize in place: the columns fold and return without a reload.
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await expectFit(grid, rows);
      // A value is in its own column or folded under the row, never lost.
      for (const value of name === "plugins" ? ["Healthy", "0.1.0", "Official", "Built-in"] : ["/media/Movies", "Enabled", "700 files"]) await expect(body).toContainText(value);
      await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`), animations: "disabled" });
    }
  });
}

test("an access result takes its own line under the row in each layout", async ({ page }) => {
  await prepare(page, { scheme: "dark" });
  await page.route(url => url.pathname === "/api/v1/libraries/validate", route => route.fulfill({ json: { results: [
    { library: LIBRARIES[0], ok: true, issues: [], access: { read: true, write: true } },
    { library: LIBRARIES[1], ok: true, issues: [], access: { read: true, write: false, writeBlockedBy: "read_only_mount" } },
  ] } }));
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto("/#/admin/media/libraries");
  await page.getByRole("button", { name: "Check all" }).click();
  const result = page.getByTestId("library-access-ok");
  const more = page.getByRole("button", { name: "More actions for Movies" });
  for (const layout of ["List", "Details"]) {
    await page.getByRole("button", { name: `${layout} layout` }).click();
    await expect(result).toBeVisible();
    const [text, button] = [await result.boundingBox(), await more.boundingBox()];
    expect(text!.y).toBeGreaterThanOrEqual(button!.y + button!.height);
    await page.screenshot({ path: test.info().outputPath(`access-${layout}.png`), animations: "disabled" });
  }
});

test("the Libraries More menu works from the keyboard and returns focus", async ({ page }) => {
  await prepare(page, { scheme: "dark" });
  await page.goto("/#/admin/media/libraries");
  const more = page.getByRole("button", { name: "More actions for Movies" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem")).toHaveText(["Edit", "Check access", "Remove"]);
  await page.screenshot({ path: test.info().outputPath("menu.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await more.click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await expect(page.getByRole("dialog", { name: "Edit Movies" })).toBeVisible();
});

test("managed title cards name the file resolutions apart from the target", async ({ page }) => {
  await prepare(page, { scheme: "dark" });
  await page.goto("/#/admin/media/managed");
  const grid = page.getByTestId("managed-titles-grid");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const layout of ["Small tiles", "Medium tiles", "List"]) {
      await grid.getByRole("button", { name: `${layout} layout` }).click();
      const card = grid.getByRole("listitem", { name: /^The Big Bang Theory/ });
      const label = (text: string) => card.getByText(text, { exact: true }).locator("..");
      await expect(label("Files")).toContainText("1080p576p578p");
      await expect(label("Target")).toHaveText("TargetHD");
      await page.screenshot({ path: test.info().outputPath(`managed-${layout.split(" ")[0]}-${width}.png`), animations: "disabled" });
    }
  }
});

const MIXED = [
  { ...title("tbbt", "The Big Bang Theory", 2007, ["1080p", "576p", "578p"]), videoCodecs: ["hevc"] },
  { ...title("long", "The Extraordinary Voyages of the Northern Lighthouse Keepers and Their Distant Relations", 2019, ["2160p", "1080p", "720p", "576p", "480p"]), videoCodecs: ["av1", "h264", "hevc", "vp9"], bluRayRemux: true, qualityProfile: "uhd" },
  { ...title("wanted", "Harbour Lights", 2024, []), monitored: true, acquisitionState: "wanted", qualityProfile: "any" },
  { ...title("plain", "Modern Family", 2009, ["1080p"]), videoCodecs: ["h264"], monitored: true, acquisitionState: "available" },
  { ...title("unknown", "Countryside", 1998, ["unknown"]), year: undefined },
];

test("managed title cards group their files and keep the actions on the same lines", async ({ page }) => {
  await prepare(page, { scheme: "dark" });
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => route.fulfill({ json: { items: MIXED, total: MIXED.length, tags: [], facets: { videoCodec: ["av1", "h264", "hevc", "vp9"], bluRayRemux: ["true"] } } }));
  await page.goto("/#/admin/media/managed");
  const grid = page.getByTestId("managed-titles-grid");
  for (const width of [360, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const layout of ["Small tiles", "Medium tiles", "Large tiles", "Two columns"]) {
      await grid.getByRole("button", { name: `${layout} layout` }).click();
      const card = grid.getByRole("listitem", { name: /^The Extraordinary/ });
      await expect(card).toContainText("2019Unmonitored");
      const files = card.getByText("Files", { exact: true }).locator("..");
      // The qualities and the codecs are separate lines under one label, so no codec reads as part of one quality.
      await expect(files.locator(".tantalar-explorer__group > div")).toHaveText(["2160p1080p720p576p480p", "AV1H.264HEVCVP9", "Blu-ray Remux"]);
      await expect(files.getByRole("button", { name: "Filter Codec: VP9" })).toBeVisible();
      await expect(files.getByRole("button", { name: "Filter Release type: Blu-ray Remux" })).toBeVisible();
      await expect(card.getByText("Target", { exact: true }).locator("..")).toHaveText("TargetUHD");
      const faults = await grid.evaluate(node => {
        const found: string[] = [];
        const rows = new Map<number, { search: DOMRect; edit: DOMRect }[]>();
        for (const item of node.querySelectorAll<HTMLElement>("[role=listitem]")) {
          const box = item.getBoundingClientRect();
          const buttons = [...item.querySelectorAll<HTMLElement>(".tantalar-managed-actions > *")];
          const [search, edit] = buttons.slice(-2).map(button => button.getBoundingClientRect());
          rows.set(Math.round(box.top), [...rows.get(Math.round(box.top)) ?? [], { search: search!, edit: edit! }]);
          if (item.querySelector(".tantalar-explorer__facts")!.getBoundingClientRect().height > 24) found.push("the year and the status take more than one line");
          for (const part of item.querySelectorAll<HTMLElement>(".tantalar-managed-actions > *, .tantalar-explorer__facts, .tantalar-explorer__basics *")) {
            // A wrapper without a box of its own has no size. The values in it are checked.
            if (getComputedStyle(part).display === "contents") continue;
            const inner = part.getBoundingClientRect();
            if (inner.right > box.right + 0.5 || inner.left < box.left - 0.5 || part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).display !== "inline") found.push(`outside or cut: ${part.textContent}`);
          }
        }
        for (const row of rows.values()) for (const key of ["search", "edit"] as const) {
          if (new Set(row.map(card => Math.round(card[key].top))).size > 1) found.push(`${key} is not on one line`);
        }
        if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
        return found;
      });
      expect(faults, `${layout} at ${width}`).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`cards-${layout.replace(" ", "-").toLowerCase()}-${width}.png`), fullPage: true, animations: "disabled" });
    }
  }
});
