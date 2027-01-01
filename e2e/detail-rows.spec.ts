/**
 * Read-only details: a quiet fill on every second row, no lines, and long values that wrap inside the row.
 * Each test saves pictures in its output folder.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const VIEWS = [["dark", 1440], ["light", 1440], ["dark", 390], ["light", 390]] as const;
const AT = "2026-12-20T10:00:00.000Z";
const plugin = (id: string, provides: string[], more: object = {}) => ({ manifest: { id: `dev.tantalar.plugin.${id}`, version: "0.1.0", provides: provides.map(name => `dev.tantalar.capability.${name}`) }, state: "healthy", restartCount: 0, ...more });

async function prepare(page: Page, scheme: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  const serve = (path: string, json: unknown) => page.route(url => url.pathname === `/api/v1/${path}`, route => route.fulfill({ json }));
  await serve("playback", {
    policy: { preferDirectPlay: true, localBitrateKbps: 40_000, remoteBitrateKbps: 8_000, maxConcurrentTranscodes: 2, hardwareAcceleration: "auto", defaultAudioLanguage: "en", defaultSubtitleLanguage: "en", subtitleMode: "manual", transcodeCacheMaxBytes: 1024 ** 3, idleTimeoutMs: 300_000 },
    sessions: [], storage: { contained: true, freeBytes: 1024 ** 4, totalBytes: 2 * 1024 ** 4 },
    probe: { available: true, status: "available", version: "ffmpeg version 8.0.1-full_build-static https://ffmpeg.example Copyright (c) 2000-2026 the FFmpeg developers",
      hardwareAcceleration: ["vdpau", "cuda", "vaapi", "qsv", "drm", "opencl", "vulkan"],
      encoders: ["libx264", "libx264rgb", "h264_nvenc", "h264_qsv", "h264_v4l2m2m", "h264_vaapi", "h264_vulkan", "libx265", "hevc_nvenc", "an_encoder_with_a_very_long_name_and_no_place_for_a_line_break_at_all"] },
  });
  await serve("plugins", { plugins: [plugin("usenet-native", ["download-client", "usenet.engine"]), plugin("example-extension-with-a-long-name", ["notification"],
    { restartCount: 2, installed: { version: "0.1.0", digest: `sha256:${"4f1c2b0a9d8e4c7b".repeat(4)}` } })] });
  await serve("acquisition/usenet", { ready: false, servers: [], downloadRoots: ["/srv/downloads/a-long-folder-name-for-finished-downloads/usenet"], limitations: { starttls: false, par2: false, archives: true } });
  await serve("acquisition/metadata", { provider: "tmdb", state: "healthy", mode: "hosted", configured: true, directKeyConfigured: false, locale: "en-GB" });
  await serve("system/jellyfin", { enabled: true, listening: true, address: "http://0.0.0.0:8096", host: "0.0.0.0", port: 8096, serverName: "Tantalar", reportedVersion: "12.4.0", serverId: "4f1c2b0a9d8e4c7b8a6f5e4d3c2b1a09", devices: [],
    remote: { enabled: true, publicUrl: "https://watch.media.example", lastRequestAt: null } });
  await serve("indexers", { indexers: [{ id: "a", name: "Example Index", protocol: "newznab", baseUrl: "https://api.index.example.invalid", hasApiKey: true, priority: 25, enabled: true, categories: [], tags: [], searchModes: { interactive: true, automatic: true },
    limits: { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0, checkNewUploads: true, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 }, manualFrom: null, contact: { state: "ok", at: AT },
    allowance: { reason: null, remainingWindow: null, recoverAt: null } }] });
  await serve("indexers/a/activity", { day: { automatic: 212, manual: 9, test: 2, link: 1, found: 21, empty: 174, failed: 3 }, waitingTitles: 168, recent: [] });
  await signIn(page);
}

/** Saves a picture, then checks each visible row of the lists. */
async function expectDetails(page: Page, lists: Locator, count: number, name: string) {
  await expect(lists.filter({ visible: true })).toHaveCount(count);
  await lists.first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
  const seen = await lists.evaluateAll(all => all.filter(list => list.checkVisibility()).map(list => [...list.children].map(row => {
    const style = getComputedStyle(row), box = row.getBoundingClientRect(), text = document.createRange();
    text.selectNodeContents(row);
    return {
      fill: style.backgroundColor !== "rgba(0, 0, 0, 0)",
      line: parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth) > 0,
      // The text keeps a gap to both edges of the fill.
      inside: [...text.getClientRects()].every(rect => rect.left >= box.left + 7 && rect.right <= box.right - 7),
    };
  })));
  expect(seen.length, name).toBe(count);
  for (const rows of seen) expect.soft(rows, name).toEqual(rows.map((_, index) => ({ fill: index % 2 === 0, line: false, inside: true })));
  // No line around a list, and no sideways scroll in the page, the pane or the popover around it.
  expect.soft(await lists.evaluateAll(all => all.filter(list => parseFloat(getComputedStyle(list).borderTopWidth) + parseFloat(getComputedStyle(list).borderBottomWidth) > 0).length), name).toBe(0);
  expect.soft(await lists.first().evaluate(list => {
    const wide: string[] = [];
    for (let node = list.parentElement; node; node = node.parentElement) if (node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== "visible") wide.push(node.className);
    return wide;
  }), name).toEqual([]);
  expect.soft(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name).toBe(true);
}

/** The pages with details. The number is the count of lists that each one shows. */
const LISTS: Record<string, [number, (page: Page) => Promise<Locator>]> = {
  ffmpeg: [1, async page => {
    await page.goto("/#/admin/playback");
    await page.getByRole("button", { name: /FFmpeg details/i }).click();
    return page.locator(".tantalar-settings-rows");
  }],
  usenet: [1, async page => {
    await page.goto("/#/admin/acquisition/usenet");
    return page.getByTestId("usenet-settings").locator(".tantalar-settings-rows");
  }],
  metadata: [1, async page => {
    await page.goto("/#/admin/media/metadata");
    return page.getByTestId("metadata-settings").locator(".tantalar-settings-rows");
  }],
  "client-connect": [2, async page => {
    await page.goto("/#/admin/system/jellyfin");
    await page.getByRole("button", { name: /technical details/i }).click();
    return page.locator(".client-apps__connect .tantalar-settings-rows");
  }],
  "client-remote": [2, async page => {
    await page.goto("/#/admin/system/jellyfin");
    await page.getByRole("button", { name: /troubleshooting/i }).click();
    return page.locator(".client-apps__remote .tantalar-settings-rows");
  }],
  "indexer-help": [1, async page => {
    await page.goto("/#/admin/acquisition/indexers");
    await page.getByTestId("indexers-grid").getByRole("button", { name: "Help for Example Index" }).click();
    return page.getByRole("dialog", { name: "Example Index", exact: true }).locator(".tantalar-indexer-facts");
  }],
  "indexer-activity": [3, async page => {
    await page.goto("/#/admin/acquisition/indexers");
    await page.getByRole("button", { name: "Activity of Example Index" }).click();
    return page.getByRole("dialog", { name: "Example Index activity" }).locator(".tantalar-indexer-facts");
  }],
  plugin: [1, async page => {
    await page.goto("/#/admin/extensions");
    await page.getByRole("button", { name: /^Details for .*long/i }).click();
    return page.getByTestId("plugin-details").locator(".tantalar-settings-rows");
  }],
};

for (const [scheme, width] of VIEWS) for (const [name, [count, open]] of Object.entries(LISTS)) {
  test(`${name} details have stripes, no lines and wrapped values: ${scheme} ${width}`, async ({ page }) => {
    await prepare(page, scheme, width);
    await expectDetails(page, await open(page), count, `${name}-${width}-${scheme}`);
  });
}
