import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const GB = 1024 ** 3;

/** Every kind of running work at once. All titles are invented. */
async function stubActivity(page: Page, scheme: () => string) {
  const session = (id: string, title: string, state: string, positionMs: number) => ({
    sessionId: id, fileId: id, title, viewer: "Ari", client: "Living room", network: "local", mode: "direct", state,
    positionMs, durationMs: 9_430_000, startedAt: ago(300_000), endedAt: null, closeReason: null, workerAlive: false, maxBitrateKbps: 8000,
  });
  await page.route("**/api/v1/playback?sessionsOnly=true", route => route.fulfill({ json: { sessions: [
    session("p1", "The Lantern Keepers: A Ballad of Harbours & Storms", "playing", 1_208_000),
    session("p2", "Northern Signal", "transcoding", 4_200_000),
    session("p3", "Glass Orchard", "paused", 6_100_000),
  ] } }));
  const run = (id: string, jobKey: string, name: string, scope: string, more: object = {}) =>
    ({ id, jobKey, name, scope, state: "running", trigger: "manual", startedAt: ago(190_000), ...more });
  await page.route("**/api/v1/jobs/runs?**", route => route.fulfill({ json: { total: 5, runs: [
    run("scan", "core.library.films::scan", "Library scan", "Films"),
    run("rename", "core.library.films::rename", "Rename files", "Films", { progress: { done: 18, total: 60 } }),
    run("search", "core::wanted-search", "Missing media search", "Monitored movies and episodes"),
    run("flow", "dev.tantalar.plugin.flows::tidy", "Flow: Tidy finished downloads", "Visual Flows"),
    run("other", "dev.example.plugin::sweep", "Cache sweep", "System"),
  ] } }));
  await page.route("**/api/v1/libraries/scans", route => route.fulfill({ json: { scans: [{ libraryId: "films", runId: "scan", startedAt: ago(190_000), progress: { phase: "cataloguing", found: 4200, checked: 1050, total: 4200 } }] } }));
  await page.route("**/api/v1/catalog/rematch?progress=1", route => route.fulfill({ json: { state: "running", total: 800, checked: 200, matched: 31, errors: 0, stage: "library" } }));
  const download = (jobId: string, title: string, progressPercent: number, more: object = {}) =>
    ({ jobId, title, progressPercent, sizeBytes: 14 * GB, receivedBytes: progressPercent * 14 * GB / 100, etaAt: null, ...more });
  await page.route("**/api/v1/queue/active", route => route.fulfill({ json: { total: 4, failed: 0, spaceWait: 0, issues: [],
    jobs: [
      download("d1", "Tidewater (2030)", 47, { etaAt: new Date(Date.now() + 960_000).toISOString() }),
      download("d2", "The.Last.Observatory.2024.2160p.WEB-DL.DDP5.1.Atmos.HEVC-SYNTHETIC", 100, { activity: { phase: "verifying", step: "checksums", elapsedMs: 42_000, percent: 63 } }),
      download("d3", "Paper Comets", 100, { activity: { phase: "repairing", step: "solving", elapsedMs: 125_000, percent: 12 } }),
      download("d4", "Quiet Engines", 100, { activity: { phase: "extracting", elapsedMs: 8_000 } }),
    ],
    imports: { total: 2, failed: 0, jobs: [
      { jobId: "i1", title: "Winter Atlas", status: "importing", importProgress: { phase: "copying", bytes: 4 * GB, totalBytes: 10 * GB, bytesPerSecond: 50_000_000 } },
      { jobId: "i2", title: "Copper Weather", status: "awaiting_import" },
    ] },
  } }));
  const current = { version: "0.10.2", label: "0.10.2 Alpha", channel: "alpha" };
  await page.route("**/api/v1/system/updates", route => route.fulfill({ json: {
    current, install: "docker", check: { enabled: true, lastCheckedAt: ago(60_000), error: null }, available: null, active: { streams: 0, downloads: 0 }, lastResult: null,
    progress: { state: "downloading", stage: "downloading", version: "0.10.3", percent: 50, detail: "4 of 8 layers", startedAt: ago(65_000) },
  } }));
  await page.route("**/api/v1/version", route => route.fulfill({ json: current }));
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET"
    ? route.fulfill({ json: { preferences: { colorScheme: scheme() } } })
    : route.fulfill({ json: { saved: true } }));
}

for (const scheme of ["dark", "light"] as const) test(`Activity names each kind of running work above its title (${scheme})`, async ({ page }, info) => {
  test.slow();
  await stubActivity(page, () => scheme);
  await signIn(page);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/#/admin/jobs");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-mantine-color-scheme", scheme);
    await page.getByTestId("activity-indicator").click();
    const panel = page.getByTestId("activity-panel");
    const items = panel.locator(".tantalar-activity__item");
    await expect(panel.locator(".tantalar-activity__kind")).toHaveText([
      "Playing", "Playing", "Paused", "Updating", "Automatic matching",
      "Scanning library", "Renaming files", "Searching", "Running flow", "Running job",
      "Importing", "Waiting to import", "Downloading", "Verifying", "Repairing", "Extracting",
    ]);
    // Work without a measure has no bar.
    for (const title of ["Missing media", "Cache sweep", "Copper Weather", "Quiet Engines"]) {
      await expect(items.filter({ hasText: title }).getByRole("progressbar")).toHaveCount(0);
    }
    await expect(panel.getByRole("progressbar", { name: "Paper Comets: repairing progress" })).toHaveAttribute("aria-valuenow", "12");
    // The panel scales while it opens.
    await panel.evaluate(element => Promise.all(element.getAnimations({ subtree: false }).map(animation => animation.finished)));
    const faults = await items.evaluateAll(rows => rows.flatMap(row => {
      const part = (name: string) => row.querySelector<HTMLElement>(`.tantalar-activity__${name}`);
      const kind = part("kind")!, title = part("row-title")!, cancel = part("cancel"), bar = part("bar");
      const line = document.createRange(); line.selectNodeContents(title);
      const first = line.getClientRects()[0]!, name = title.textContent!;
      const fill = bar?.querySelector<HTMLElement>("[role=progressbar]");
      return [
        ...(kind.getBoundingClientRect().bottom > title.getBoundingClientRect().top + 0.5 ? [`label not above title: ${name}`] : []),
        ...([kind, title].some(text => text.scrollWidth > text.clientWidth + 1) ? [`cut text: ${name}`] : []),
        ...(fill && getComputedStyle(fill).backgroundColor !== getComputedStyle(kind).color ? [`bar colour differs: ${name}`] : []),
        ...(cancel && Math.abs(cancel.getBoundingClientRect().top + cancel.offsetHeight / 2 - first.top - first.height / 2) > 2 ? [`Cancel is ${cancel.getBoundingClientRect().top + cancel.offsetHeight / 2 - first.top - first.height / 2}px off the title line: ${name}`] : []),
      ];
    }));
    expect(faults, `${width}px`).toEqual([]);
    expect(await panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
    await page.screenshot({ path: info.outputPath(`${width}-${scheme}-top.png`), animations: "disabled" });
    await panel.evaluate(element => { element.style.maxHeight = "none"; });
    await page.setViewportSize({ width, height: 1700 });
    await panel.screenshot({ path: info.outputPath(`${width}-${scheme}-panel.png`), animations: "disabled" });
  }

  // Keyboard: a row's link and its Cancel button follow each other, and Enter opens the destination.
  const link = page.getByRole("link", { name: /^Downloading Tidewater \(2030\) 47%/ });
  await link.focus();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("quick-cancel-d1")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(link).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/admin\/acquisition\/downloads/);
  await expect(page.getByTestId("activity-panel")).toHaveCount(0);
});
