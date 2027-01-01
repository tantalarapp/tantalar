/** The History section of a title page, with long release names, a failure, a large scan and missing records. */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";
import { serveTitleLists } from "./managed-title";

const LONG = "The.Extraordinary.Voyages.of.the.Northern.Lighthouse.Keepers.S02E04.2160p.WEB-DL.DDP5.1.Atmos.HDR.H.265-EXAMPLE";
const series = {
  item: { id: "series-harbour", kind: "series", title: "Harbour Lights", year: 2010, monitored: true, monitorMode: "future", manualFields: [],
    overview: "The town prepares for the winter storm.", genres: ["Drama"], episodes: [{ episodeKey: "S01E01", title: "The keeper returns" }] },
  files: [],
};
const day = (date: number, time: string) => `2026-05-${String(date).padStart(2, "0")}T${time}:00`;
const entries = [
  { type: "file-imported", at: day(24, "21:47"), upgraded: true, previousQuality: "1080p", quality: "2160p", library: "Shows", episodes: ["S02E04"] },
  { type: "download-started", at: day(24, "21:12"), release: LONG, mode: "interactive", by: "robin", episodes: ["S02E04"] },
  { type: "download-failed", at: day(24, "20:55"), release: LONG, reason: "The download is not complete: 38 of 4,120 parts are missing.", episodes: ["S02E04"] },
  { type: "settings", at: day(18, "09:30"), by: "robin", changes: [{ field: "qualityProfile", from: "hd", to: "uhd" }, { field: "videoCodecOverride", from: null, to: "hevc" }, { field: "monitorMode", from: "none", to: "future" }] },
  { type: "settings", at: day(11, "17:05"), by: "a-person-with-a-very-long-account-name" },
  { type: "artwork", at: day(11, "17:02"), by: "robin", artwork: { variant: "backdrop", custom: true } },
  { type: "file-matched", at: day(9, "14:20"), count: 2, by: "robin", episodes: ["S01E07", "S01E09"] },
  { type: "file-found", at: day(2, "09:21"), from: day(2, "09:14"), count: 1284, library: "Shows", quality: "1080p", episodes: Array.from({ length: 24 }, (_, index) => `S01E${String(index + 1).padStart(2, "0")}`) },
].map((entry, index) => ({ id: String(index), count: 1, ...entry }));
const full = { added: { id: "add", type: "added", at: day(2, "09:14"), count: 1, source: "library-scan" }, entries, total: 73, oldestAt: day(2, "09:14") };
const empty = { added: null, entries: [], total: 0, oldestAt: null };

async function open(page: Page, scheme: string, answer: object) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  await serveTitleLists(page, () => series);
  await page.route(url => url.pathname.endsWith("/series/series-harbour/history"), route => route.fulfill({ json: answer }));
  await signIn(page);
  await page.goto("/#/admin/media/managed/series/series-harbour?section=history");
  await expect(page.getByRole("heading", { name: "History", level: 2 })).toBeVisible();
  // On a phone, the row of section links moves until the open section shows.
  await expect(page.getByRole("button", { name: "History", exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath("open-390.png"), animations: "disabled" });
}

for (const scheme of ["dark", "light"]) {
  test(`every entry stays readable at each width: ${scheme}`, async ({ page }) => {
    await open(page, scheme, full);
    const section = page.getByRole("region", { name: "History" });
    await expect(section.getByText(/^Added on .* by a library scan$/)).toBeVisible();
    await expect(section.getByRole("button", { name: "Show 50 older" })).toBeVisible();
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const faults = await section.evaluate(node => {
        const box = node.getBoundingClientRect();
        const found = [...node.querySelectorAll<HTMLElement>("*")].filter(part => part.getBoundingClientRect().right > box.right + 0.5).map(part => `outside: ${part.textContent}`);
        const starts = new Set([...node.querySelectorAll(".tantalar-history__what")].map(part => Math.round(part.getBoundingClientRect().left)));
        for (const entry of node.querySelectorAll(".tantalar-history__entry")) {
          const [time, words] = [".tantalar-history__time", ".tantalar-history__headline > span"].map(part => entry.querySelector(part)!.getBoundingClientRect().bottom);
          if (Math.abs(time! - words!) > 0.6) found.push(`the time and the words are not on one line: ${entry.textContent}`);
        }
        if (starts.size > 1) found.push("the entries do not share one edge");
        if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
        return found;
      });
      expect(faults, `at ${width}`).toEqual([]);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: test.info().outputPath(`history-${width}.png`), fullPage: true, animations: "disabled" });
    }
  });

  test(`a title without records says so: ${scheme}`, async ({ page }) => {
    await open(page, scheme, empty);
    await expect(page.getByText("Date added not recorded")).toBeVisible();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({ path: test.info().outputPath(`empty-${width}.png`), animations: "disabled" });
    }
  });
}
