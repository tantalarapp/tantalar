/** The Managed titles list: each title keeps its facts, its missing episodes and its actions together, with long names and many tags. */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const art = (hue: number, wide = false) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${wide ? "1600 900" : "200 300"}"><rect width="100%" height="100%" fill="hsl(${hue} 45% 24%)"/><circle cx="60%" cy="35%" r="22%" fill="hsl(${hue + 40} 70% 62%)"/><path d="M0 ${wide ? 700 : 230}Q${wide ? 500 : 70} ${wide ? 520 : 170} ${wide ? 1600 : 200} ${wide ? 760 : 250}V900H0Z" fill="hsl(${hue} 50% 14%)"/></svg>`;
const title = (id: string, name: string, more: object) => ({
  id, kind: "series", title: name, year: 2005, monitored: false, acquisitionState: "unmonitored", qualityProfile: "hd", tags: [], manualFields: [], artworkUrl: `/test-art/${id}.svg`, ...more,
  metadataSnapshot: { kind: "series", rating: 8.1, voteCount: 420, actors: ["Sam Lee"], directors: [], genres: ["Comedy"], runtimeMinutes: 24, ...("metadataSnapshot" in more ? more.metadataSnapshot as object : {}) },
});
const missing = (episodes: number, specials = 0, undated = 0) => ({ aired: 300, episodes, specials, undated });
const TITLES = [
  title("harbour", "Harbour Lights", { localFileCount: 208, fileQualities: ["1080p"], videoCodecs: ["h264", "hevc"], missingEpisodes: missing(0) }),
  title("clock", "Clock House", { year: 2001, monitored: true, acquisitionState: "wanted", localFileCount: 204, fileQualities: ["1080p", "578p", "582p", "584p", "588p", "592p"], videoCodecs: ["h264", "hevc"], missingEpisodes: missing(12, 3), metadataSnapshot: { genres: ["Action & Adventure", "Drama", "Crime"] } }),
  title("long", "The Extraordinary Voyages of the Northern Lighthouse Keepers and Their Distant Relations", { monitored: true, acquisitionState: "wanted", qualityProfile: "uhd", localFileCount: 1286, bluRayRemux: true,
    fileQualities: ["2160p", "1080p", "720p", "576p", "480p"], videoCodecs: ["av1", "h264", "hevc", "vp9"], missingEpisodes: missing(1104, 38),
    tags: ["family evening", "weekend", "kids", "a-very-long-tag-without-any-space-that-has-to-break"], metadataSnapshot: { genres: ["Animation", "Comedy", "Family", "Sci-Fi & Fantasy", "Mystery", "Documentary", "War & Politics"] } }),
  title("film", "Night Signal", { kind: "movie", year: 2024, monitored: true, acquisitionState: "wanted", localFileCount: 0, fileQualities: [], missingFile: true, metadataSnapshot: { kind: "movie", genres: ["Thriller"] } }),
  title("bare", "Countryside", { kind: "movie", year: undefined, localFileCount: 0, fileQualities: [], artworkUrl: undefined, metadataSnapshot: { kind: "movie", voteCount: 0, genres: [] } }),
];

async function prepare(page: Page, scheme: string) {
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  await page.route("**/test-art/*.svg", route => {
    const name = /([\w-]+)\.svg/.exec(route.request().url())![1]!;
    return route.fulfill({ contentType: "image/svg+xml", body: art(name.length * 47 % 360, name.endsWith("-wide")) });
  });
  await page.route(url => url.pathname === "/api/v1/acquisition/managed", route => route.fulfill({ json: { items: TITLES, total: TITLES.length, tags: [], facets: {} } }));
  await page.route(/\/api\/v1\/acquisition\/managed\/series\/clock\/summary$/, route => route.fulfill({ json: { item: { ...TITLES[1], backdropUrl: "/test-art/clock-wide.svg", episodeCount: 230 }, fileVersions: { default: 204 }, episodeBacklog: { episodes: 230, past: 15, undated: 0 } } }));
  await signIn(page);
}

for (const scheme of ["dark", "light"]) {
  test(`the list keeps every fact and action inside its card: ${scheme}`, async ({ page }) => {
    await prepare(page, scheme);
    await page.goto("/#/admin/media/managed");
    const grid = page.getByTestId("managed-titles-grid");
    const card = grid.getByRole("listitem", { name: /^The Extraordinary/ });
    await expect(card).toContainText("1,286 files · 1,104 episodes and 38 specials missing");
    await expect(card.getByRole("button", { name: /^Filter Genre/ })).toHaveCount(7);
    await expect(grid.getByRole("button", { name: /^Show/ })).toHaveCount(0);
    for (const width of [320, 360, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const faults = await grid.evaluate(node => {
        const found: string[] = [];
        const edits = new Set<number>();
        for (const item of node.querySelectorAll<HTMLElement>("[role=listitem]")) {
          const box = item.getBoundingClientRect();
          const inside = [...item.querySelectorAll<HTMLElement>(".tantalar-explorer__fields *, .tantalar-managed-actions > *")].filter(part => !part.closest("svg") && !part.matches(".tantalar-explorer__label"));
          for (const part of inside) {
            const inner = part.getBoundingClientRect();
            if (inner.width && (inner.right > box.right + 0.5 || inner.left < box.left - 0.5 || inner.bottom > box.bottom + 0.5)) found.push(`outside: ${part.textContent}`);
            if (part.matches(".mantine-Button-label") && part.scrollWidth > part.clientWidth + 1) found.push(`cut: ${part.textContent}`);
          }
          const actions = item.querySelector(".tantalar-managed-actions")!.getBoundingClientRect();
          const poster = item.querySelector(".tantalar-movie-artwork")!.getBoundingClientRect();
          if (actions.top < poster.bottom && actions.left < poster.right) found.push("the actions cover the poster");
          const buttons = [...item.querySelectorAll(".tantalar-managed-actions > *")].map(button => button.getBoundingClientRect());
          if (new Set(buttons.map(button => Math.round(button.top))).size > 1) found.push("the actions are on more than one line");
          edits.add(Math.round(buttons.at(-1)!.left));
        }
        if (edits.size > 1) found.push("Edit moves from card to card");
        if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
        return found;
      });
      expect(faults, `at ${width}`).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`list-${width}.png`), fullPage: true, animations: "disabled" });
    }
  });
}

test("the title page names the missing episodes beside the files", async ({ page }) => {
  await prepare(page, "dark");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/#/admin/media/managed/series/clock");
    await expect(page.locator(".manage-hero")).toContainText("204 files · 12 episodes and 3 specials missing");
    await page.screenshot({ path: test.info().outputPath(`hero-${width}.png`), animations: "disabled" });
  }
});
