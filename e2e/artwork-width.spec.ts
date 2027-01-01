/**
 * Cards with artwork beside their title: a row that starts below the artwork, or below its placeholder,
 * uses the full inner width of the card. Each test saves pictures in its output folder.
 */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";
import { serveTitleLists } from "./managed-title";

const LONG = "The Extraordinary Voyages of the Northern Lighthouse Keepers and Their Distant Relations";
const OVERVIEW = "A keeper returns to a remote island to finish a survey that a storm stopped many years ago. ".repeat(4);
const USENET = "dev.tantalar.plugin.usenet-native";
const poster = (id: string, wide = false) => `/test-art/${id}${wide ? "-wide" : ""}.svg`;
const snapshot = { genres: ["Animation", "Comedy", "Family", "Mystery", "Documentary", "War & Politics"], runtimeMinutes: 124, actors: ["Sam Lee", "Ada Observer"], directors: ["Jo Park"], rating: 8.1, voteCount: 420, certification: "PG-13" };
const long = { year: 2024, qualityProfile: "uhd", videoCodecs: ["av1", "h264", "hevc", "vp9"], videoCodec: "hevc", bluRayRemux: true };

const job = (id: string, title: string, more: object) => ({
  jobId: id, itemKey: `movie:${id}`, versionId: "default", title: `${title.replaceAll(" ", ".")}.2024.1080p.WEB.x265-EXAMPLE`, videoCodec: "HEVC", source: "usenet", enginePluginId: USENET,
  state: "queued", status: "queued", progressPercent: 0, sizeBytes: 4_200_000_000, receivedBytes: 0, etaAt: null, warnings: [], retryCount: 0, priority: 0, failureReason: null, removed: false,
  importHandoffPath: null, createdAt: "2026-12-30T10:00:00.000Z", updatedAt: "2026-12-30T10:00:00.000Z", media: { title, year: 2024, kind: "movie" }, search: { kind: "movie", id }, ...more,
});
const JOBS = [
  job("run", "Night Ferry", { state: "downloading", status: "downloading", progressPercent: 30, receivedBytes: 1_260_000_000, media: { title: "Night Ferry", year: 2024, kind: "movie", artworkUrl: poster("ferry") } }),
  job("plain", "The Lighthouse Keepers", { queue: { position: 1, total: 2 } }),
  job("long", LONG, { media: { title: LONG, year: 2024, kind: "movie", artworkUrl: poster("long") }, queue: { position: 2, total: 2 }, spaceWait: "Waiting for free space to download. Needs 40 GB, 12 GB free. Continues automatically." }),
];
const WANTED = [["film", "Copper", undefined], ["long", LONG, poster("long")]].map(([id, title, artworkUrl]) => ({
  itemKey: `movie:${id}`, kind: "movie", id, title, state: "failed", source: "usenet", failureDetail: "The release has missing articles and its repair data is not complete. Another release is necessary.",
  media: { title, year: 2024, kind: "movie", artworkUrl }, recovery: { action: "search", label: "Search releases" },
}));
const MANAGED = [["plain", "Countryside", undefined], ["long", LONG, poster("long")]].map(([id, title, artworkUrl]) => ({
  id, kind: "series", title, ...long, artworkUrl, monitored: true, acquisitionState: "wanted", localFileCount: 1286, fileQualities: ["2160p", "1080p", "720p", "576p", "480p"],
  missingEpisodes: { aired: 300, episodes: 12, specials: 3, undated: 0 }, tags: ["family evening", "weekend", "kids", "a-very-long-tag-without-any-space-that-has-to-break"], manualFields: [], metadataSnapshot: { kind: "series", ...snapshot },
}));
const LIBRARY = [["plain", "Countryside", undefined], ["long", LONG, poster("long")]].map(([id, title, artworkUrl]) => ({
  fileId: id, itemKey: `movie-${id}`, kind: "movie", libraryId: "movies", title, ...long, artworkUrl, overview: OVERVIEW, metadataSnapshot: { kind: "movie", ...snapshot },
}));
const HISTORY = [["plain", "Countryside", null], ["long", LONG, poster("long")]].map(([fileId, title, artworkUrl]) => ({
  fileId, title, kind: "movie", positionMs: 1_200_000, durationMs: 5_400_000, completed: false, lastWatchedAt: "2026-12-30T20:15:00.000Z", artworkUrl,
}));
const FOUND = [["1", "Countryside", undefined], ["2", LONG, poster("long")]].map(([externalId, title, artworkUrl]) => ({
  kind: "movie", externalId, provider: "tmdb", title, year: 2024, overview: OVERVIEW, artworkUrl, metadataSnapshot: { kind: "movie", ...snapshot },
}));
const SERIES = {
  item: { id: "harbour", kind: "series", title: "Harbour Lights", year: 2010, monitored: true, monitorMode: "future", destinationLibraryId: "lib-tv", qualityProfile: "hd", manualFields: [],
    episodes: [1, 2, 3].map(number => ({ episodeKey: `S01E0${number}`, title: number === 2 ? "The one where the whole town waits for a ship that never had a captain and never left" : `The keeper returns ${number}`, airDate: "2010-01-01", runtimeMinutes: 42 })) },
  files: [1, 2].map(number => ({ fileId: `file-${number}`, libraryId: "lib-tv", itemKey: `series-harbour:S01E0${number}`, quality: "1080p", versionId: "default", videoCodec: "hevc",
    path: `/media/TV/Harbour Lights/Harbour.Lights.S01E0${number}.The.Keeper.Returns.1080p.WEB-DL.DDP5.1.H.265-INVENTED.mkv` })),
};
const FILM = { ...MANAGED[1]!, id: "film", kind: "movie", overview: OVERVIEW, episodes: [] };
const UNMATCHED = { fileId: "stray", libraryId: "movies", itemKey: "movie:stray", path: "/media/Movies/Countryside (2024).mkv", quality: "1080p", videoCodec: "hevc", matched: false, importedAt: "2026-12-30T10:00:00.000Z" };

async function prepare(page: Page, scheme: string, preferences: object = {}) {
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences: { colorScheme: scheme, tokenOverrides: {}, ...preferences } } }));
  await page.route("**/test-art/*.svg", route => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300" preserveAspectRatio="xMidYMid slice"><rect width="200" height="300" fill="#24566b"/><circle cx="120" cy="100" r="46" fill="#f0b35a"/><path d="M0 220Q70 160 200 240V300H0Z" fill="#12303d"/></svg>` }));
  const answer = (path: string, json: (url: URL) => object) => page.route(url => url.pathname === path, route => route.fulfill({ json: json(new URL(route.request().url())) }));
  await answer("/api/v1/queue", () => ({ jobs: JOBS, total: JOBS.length, facets: {} }));
  await answer("/api/v1/acquisition/wanted", () => ({ items: WANTED, total: WANTED.length, facets: {} }));
  await answer("/api/v1/acquisition/managed", () => ({ items: MANAGED, total: MANAGED.length, tags: [], facets: {} }));
  await answer("/api/v1/acquisition/search", () => ({ candidates: FOUND }));
  await answer("/api/v1/acquisition/discover", () => ({ candidates: [], dismissed: [] }));
  await answer("/api/v1/acquisition/managed/movie/film", () => ({ item: FILM, files: [] }));
  await answer("/api/v1/acquisition/managed/movie/film/releases", () => ({ item: FILM, failures: [], releases: [] }));
  await answer("/api/v1/catalog/page", () => ({ items: [UNMATCHED], page: 1, pageSize: 25, total: 1, totalPages: 1 }));
  await serveTitleLists(page, () => SERIES);
  await signIn(page);
  // After the sign-in, because Home reads the library too.
  await answer("/api/v1/library", url => url.searchParams.has("relatedTo") ? { items: [] } : url.searchParams.has("letters") ? { letters: [] } : { items: LIBRARY, total: LIBRARY.length, facets: {} });
  await answer("/api/v1/history", () => ({ history: HISTORY }));
}

test.use({ actionTimeout: 10_000 });

/**
 * The faults of each card in `cards`. `own` names the parts
 * that always have a row of their own in a narrow card.
 */
const faults = (page: Page, cards: string, own: string) => page.locator(cards).evaluateAll((all, own) => all.flatMap(card => {
  const found: string[] = [];
  const style = getComputedStyle(card), outer = card.getBoundingClientRect();
  const left = outer.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft), right = outer.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
  const art = [...card.querySelectorAll(".tantalar-movie-artwork, .tantalar-activity-poster, .tantalar-profile-picture")].find(node => node.getClientRects().length)!.getBoundingClientRect();
  const name = card.querySelector("h1, h2, h3, [data-primary], .mantine-Text-root")!, title = name.getBoundingClientRect();
  if (title.left < art.right || title.top > art.bottom) found.push("the title is not beside the artwork");
  const groups = ".tantalar-artwork-flow, .tantalar-artwork-flow__copy, .tantalar-explorer__body, .tantalar-explorer__fields, .tantalar-explorer__below, .tantalar-explorer__basics, .tantalar-explorer__tags, .tantalar-explorer__tags > span, .tantalar-explorer__summary, .tantalar-title__titles, .tantalar-discover-result__body, .tantalar-explorer__basics > [data-labelled], .tantalar-explorer__group, .tantalar-explorer__group > div, .tantalar-file-tags, .release-heading__copy, .local-file-identify__details";
  const rows = new Map<Element, DOMRect>();
  const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const host = node instanceof Element ? node : node.parentElement!;
    if (!(node instanceof Element ? node.matches("button, a, select, input, [role=progressbar]") : node.textContent!.trim())) continue;
    if (host.closest(".tantalar-movie-artwork, .tantalar-activity-poster, .tantalar-profile-picture, .tantalar-explorer__select, .tantalar-explorer__leading, .mantine-VisuallyHidden-root, [hidden]")) continue;
    const box = host.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) continue;
    if (box.right > right + 1 || box.left < left - 7) found.push(`outside the card: ${host.textContent}`);
    // A wide list has the actions in their own column.
    const action = host.closest("[data-action], .tantalar-discover-result__actions")?.getBoundingClientRect();
    if (action && action.width < (right - left) / 2) continue;
    // The row is the largest box around the value that is not a group of rows. A label that stays with its one value is not a group.
    let row: Element = host;
    for (let part: Element = host; part !== card && !part.matches(groups); part = part.parentElement!) if (part.getBoundingClientRect().width) row = part;
    const labelled = host.closest("[data-labelled]");
    if (labelled && !["block", "contents"].includes(getComputedStyle(labelled).display)) row = labelled;
    rows.set(row, row.getBoundingClientRect());
  }
  for (const [row, box] of rows) {
    const text = (row.textContent || row.className).trim().slice(0, 40);
    // The artwork has an edge of 4px. A row that starts in it is still beside the artwork.
    if (box.top >= art.bottom + 4) {
      const start = Math.min(...[...rows.values()].filter(other => other.top < box.bottom - 1 && other.bottom > box.top + 1 && other.top >= art.bottom + 4).map(other => other.left));
      if (start > left + 2) found.push(`${Math.round(start - left)}px of empty space before: ${text}`);
    } else if (!row.contains(name) && box.left >= art.right && box.bottom > art.bottom + 52) found.push(`${Math.round(box.bottom - art.bottom)}px of a row hangs below the artwork: ${text}`);
  }
  if (own) for (const part of card.querySelectorAll(own)) {
    const box = part.getBoundingClientRect();
    if (box.width && box.top >= art.bottom && Math.abs(box.width - (right - left)) > 2) found.push(`${Math.round(box.width)}px of ${Math.round(right - left)}px: ${part.className}`);
  }
  if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
  return found;
}), own);

const EXPLORER = ".tantalar-explorer__field[data-action], .tantalar-explorer__more, .tantalar-explorer__detail, .mantine-Progress-root";
type Screen = { name: string; path: string; cards: string; own: string; grid?: string; columns?: boolean; ready?: (page: Page) => Promise<unknown> };
const item = (grid: string) => `[data-testid=${grid}] .tantalar-explorer__item`;
const SCREENS: Screen[] = [
  { name: "downloads", path: "admin/acquisition/downloads", grid: "queue-grid", cards: item("queue-grid"), own: EXPLORER, columns: true },
  { name: "wanted", path: "admin/acquisition/downloads?tab=wanted", grid: "wanted-grid", cards: item("wanted-grid"), own: EXPLORER, columns: true },
  { name: "managed titles", path: "admin/media/managed", grid: "managed-titles-grid", cards: item("managed-titles-grid"), own: EXPLORER, columns: true },
  { name: "people", path: "admin/people", grid: "users-grid", cards: item("users-grid"), own: EXPLORER },
  { name: "episodes", path: "admin/media/managed/series/harbour?section=episodes", cards: item("series-episodes-grid"), own: EXPLORER },
  { name: "add titles", path: "admin/media/discover?q=Lighthouse", cards: ".tantalar-discover-result", own: ".tantalar-discover-result__overview, .tantalar-discover-result__actions" },
  { name: "releases", path: "admin/media/releases/movie/film", cards: ".release-heading", own: "" },
  { name: "match a file", path: "admin/media/matching", cards: ".local-file-identify__candidate", own: "", ready: page => page.getByRole("button", { name: /^Match Countryside/ }).first().click() },
  { name: "watch library", path: "movies", grid: "catalog-movie-grid", cards: item("catalog-movie-grid"), own: EXPLORER, columns: true },
  { name: "watch activity", path: "activity", grid: "watch-activity-grid", cards: item("watch-activity-grid"), own: EXPLORER, columns: true },
  { name: "watch title", path: "title/long", cards: ".tantalar-title__heading", own: ".tantalar-title__overview" },
];

for (const screen of SCREENS) for (const scheme of ["dark", "light"]) {
  test(`${screen.name}: rows below the artwork use the full width, ${scheme}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await prepare(page, scheme);
    await page.goto(`/#/${screen.path}`);
    await screen.ready?.(page);
    for (const layout of screen.grid ? screen.columns ? ["List", "Columns"] : ["List"] : [""]) {
      if (layout) await page.getByTestId(screen.grid!).getByRole("button", { name: `${layout} layout` }).click();
      for (const width of scheme === "dark" ? [320, 390, 768, 1024, 1440] : [390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(page.locator(screen.cards).first()).toBeVisible();
        const more = page.locator(screen.cards).getByRole("button", { name: "More details", expanded: false });
        while (await more.count()) await more.first().click();
        await page.waitForTimeout(50);
        if (width === 390 || width === 1440) await page.screenshot({ path: test.info().outputPath(`${layout}-${width}.png`), fullPage: true, animations: "disabled" });
        // The title page of Watch keeps one column of text beside the poster on a wide screen.
        if (screen.name === "watch title" && width >= 1200) continue;
        expect.soft(await faults(page, screen.cards, width < 1024 ? screen.own : ""), `${layout} at ${width}`).toEqual([]);
      }
    }
  });
}
