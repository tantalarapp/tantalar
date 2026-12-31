/**
 * A state that stands on its own: a filled circle with a glyph, then a neutral label. Each page keeps one shape,
 * in both themes and on a phone. Each test saves pictures in its output folder.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { fillSafely, signIn } from "./helpers";

const VIEWS = [["dark", 1440], ["light", 1440], ["dark", 390], ["light", 390]] as const;
const WEBHOOKS = [["delivered", "200 OK"], ["failed", "The receiver did not answer in 10 seconds."], ["skipped_no_secret", "The signing variable is not set."], [null, null]].map(([lastStatus, lastDetail], index) => ({
  id: `hook-${index}`, url: `https://receiver.example/${["dashboard", "team-chat", "archive", "new"][index]}`, eventTypes: ["*"], secretEnvVarConfigured: true, secretEnvVarNameSetInEnv: index !== 2, active: true,
  lastStatus, lastDetail, lastDeliveryAt: lastStatus ? "2026-12-20T10:00:00.000Z" : null, createdAt: "2026-12-01T10:00:00.000Z",
}));

async function prepare(page: Page, scheme: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  const preferences = { colorScheme: scheme, tokenOverrides: {} };
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences } }));
  await page.route("**/api/v1/system/diagnostics", async route => {
    const report = await (await route.fetch()).json();
    const states = ["healthy", "degraded", "failed", "starting"];
    return route.fulfill({ json: { ...report, plugins: report.plugins.map((plugin: object, index: number) => ({ ...plugin, state: states[index % states.length] })) } });
  });
  await signIn(page);
}

const ISSUES = (["failed", "warning"] as const).map((kind, index) => ({
  id: `job-${index}`, kind, source: ["Refresh metadata", "Check free space"][index], status: ["Failed", "Finished with warnings"][index], detail: ["The provider did not answer in 30 seconds.", "One folder could not be read."][index],
  occurredAt: "2026-12-20T10:00:00.000Z", acknowledged: false, retryable: index === 0,
}));
const UPDATES = { current: { version: "0.0.1", label: "0.0.1 Alpha", channel: "alpha" }, install: "mac", check: { enabled: true, lastCheckedAt: "2026-12-20T10:00:00Z", error: null }, available: null, active: { streams: 0, downloads: 0 }, progress: null, lastResult: null };
const engine = (id: string, provides: string[]) => ({ manifest: { id: `dev.tantalar.plugin.${id}`, version: "0.1.0", provides: provides.map(name => `dev.tantalar.capability.${name}`) }, state: "healthy", restartCount: 0 });

/** Webhooks, downloaders and metadata with a different state each. */
async function connections(page: Page) {
  const serve = (path: string, json: unknown) => page.route(url => url.pathname === `/api/v1/${path}`, route => route.fulfill({ json }));
  await serve("acquisition/search", { candidates: [] });
  await serve("webhooks", { webhooks: WEBHOOKS });
  await serve("plugins", { plugins: [engine("usenet-native", ["download-client", "usenet.engine"]), engine("torrent-native", ["download-client", "torrent.engine"])] });
  await serve("acquisition/usenet", { ready: false, servers: [], downloadRoots: ["/srv/usenet"], limitations: { starttls: false, par2: true, archives: true } });
  await serve("acquisition/torrent", { ready: true, engine: "webtorrent", trackerMode: "public", internetDownloadsEnabled: true, dhtEnabled: true, pexEnabled: true, publicDiscoveryEnabled: true, downloadRootsConfigured: 1, downloadRoots: ["/srv/torrent"], activeJobs: 2, limitations: [] });
  await serve("acquisition/metadata", { provider: "tmdb", state: "unavailable", mode: "hosted", configured: true, directKeyConfigured: false });
  await serve("acquisition/managed", { items: [{ id: "movie-observatory", kind: "movie", title: "The Last Observatory", year: 2026, monitored: true, localFileCount: 0, manualFields: [] }], total: 1, tags: [] });
  await serve("catalog/page", { items: [{ fileId: "existing:sample", libraryId: "movies", itemKey: "existing:sample", path: "/media/Movies/Observatory Nights (1999)/Observatory Nights (1999).mkv", quality: "unknown", method: "existing", importedAt: "2026-12-15T10:00:00.000Z" }], page: 1, pageSize: 40, total: 1, totalPages: 1 });
}

/** The size, the fill, the glyph and the label of each status on the screen. */
const look = (area: Locator) => area.locator(".tantalar-status:visible").evaluateAll(all => all.map(status => {
  const mark = status.querySelector(".tantalar-status__mark")!, box = mark.getBoundingClientRect(), style = getComputedStyle(status);
  const text = document.createRange();
  text.selectNodeContents(status.lastChild!);
  const label = text.getClientRects()[0]!;
  return { tone: mark.getAttribute("data-tone"), size: [box.width, box.height], font: [style.fontSize, style.fontWeight], color: style.color, border: style.borderTopWidth, background: style.backgroundColor,
    gap: Math.round(label.left - box.left - box.width), level: Math.abs(label.top + label.height / 2 - box.top - box.height / 2), fill: (getComputedStyle(mark).backgroundColor.match(/[\d.]+/g) ?? []).map(value => Math.round(Number(value) * (getComputedStyle(mark).backgroundColor.startsWith("color(") ? 255 : 1))) };
}));

async function check(page: Page, area: Locator, name: string) {
  await expect(area.locator(".tantalar-status:visible").first(), name).toBeVisible();
  const text = await page.evaluate(() => { const probe = document.body.appendChild(document.createElement("i")); probe.style.color = "var(--tantalar-color-text)"; const { color } = getComputedStyle(probe); probe.remove(); return color; });
  for (const status of await look(area)) {
    expect(status).toMatchObject({ size: [16, 16], font: ["13px", "500"], color: text, border: "0px", background: "rgba(0, 0, 0, 0)", gap: 6 });
    expect(status.level).toBeLessThanOrEqual(1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

for (const [scheme, width] of VIEWS) {
  test(`system states have one shape: ${scheme} ${width}`, async ({ page }) => {
    await prepare(page, scheme, width);

    await page.goto("/#/admin/system/health");
    const health = page.getByTestId("system-health-dashboard");
    await check(page, health, "health");
    const plugins = health.getByRole("table", { name: "Plugins" });
    await plugins.scrollIntoViewIfNeeded();
    await check(page, plugins, "health-plugins");
    if (scheme === "dark") {
      const fills = Object.fromEntries((await look(health)).map(status => [status.tone, status.fill]));
      expect(fills).toMatchObject({ success: [98, 223, 170], warning: [255, 202, 120], danger: [255, 141, 147] });
    }

    await page.goto("/#/admin/overview");
    await expect(page.getByTestId("overview-status")).toBeVisible();
    await page.getByTestId("overview-status").evaluate(() => window.scrollTo(0, 0));
    await check(page, page.getByTestId("overview-status"), "overview");
    await page.goto("/#/admin/extensions");
    await check(page, page.getByTestId("plugins-grid"), "extensions");

    await page.route("**/api/v1/jobs/attention", route => route.fulfill({ json: { jobs: { failed: 1, warnings: 1 }, scans: { failed: 0, warnings: 0 }, issues: ISSUES } }));
    await page.goto("/#/admin/jobs");
    const marks = page.getByTestId("issues-jobs").locator(".tantalar-status__mark");
    await expect(marks).toHaveCount(2);
    expect(await marks.evaluateAll(all => all.map(mark => [mark.getAttribute("data-tone"), mark.getBoundingClientRect().width]))).toEqual([["danger", 16], ["warning", 16]]);
    await page.screenshot({ path: test.info().outputPath("issues.png"), animations: "disabled" });

    await page.route("**/api/v1/system/updates", route => route.fulfill({ json: UPDATES }));
    await page.goto("/#/admin/system/updates");
    await expect(page.getByRole("heading", { name: "Tantalar is up to date" })).toBeVisible();
    await expect(page.locator(".updates-head__title .tantalar-status__mark")).toHaveAttribute("data-tone", "success");
    await page.screenshot({ path: test.info().outputPath("updates.png"), animations: "disabled" });

    await page.goto("/#/admin/system/appearance");
    const preview = page.getByLabel("Preview statuses");
    await preview.scrollIntoViewIfNeeded();
    await check(page, preview, "appearance-preview");
    await expect(preview).toHaveText("HealthyAttentionFailed");
  });

  test(`connection states have one shape: ${scheme} ${width}`, async ({ page }) => {
    await prepare(page, scheme, width);
    await connections(page);

    await page.goto("/#/admin/integrations/overview");
    const hooks = page.locator(".tantalar-integrations__hook");
    await expect(hooks).toHaveCount(4);
    await hooks.last().scrollIntoViewIfNeeded();
    await check(page, page.locator(".tantalar-integrations"), "integrations");
    for (const [name, path] of [["usenet", "acquisition/usenet"], ["torrent", "acquisition/torrent"], ["metadata", "media/metadata"], ["playback", "playback"], ["jellyfin", "system/jellyfin"]] as const) {
      await page.goto(`/#/admin/${path}`);
      await check(page, page.locator("main"), name);
    }

    await page.goto("/#/admin");
    if (width < 700) await page.getByRole("button", { name: "Search titles and settings" }).click();
    await fillSafely(page.getByRole("combobox", { name: "Search titles and settings" }), "Observatory");
    const panel = page.getByTestId("global-search-panel");
    await expect(panel.getByText("In library", { exact: true })).toBeVisible();
    await check(page, panel, "search");
  });
}
