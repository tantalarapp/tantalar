import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { signIn } from "./helpers";

const recent = (page: Page) => page.getByRole("list", { name: "Recent downloads, imports and runs" });
const upcoming = (page: Page) => page.getByRole("list", { name: "Next scheduled jobs" });

async function shots(page: Page, info: TestInfo, name: string) {
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), animations: "disabled" });
  }
}

test("each Overview entry opens its own download, run or job", async ({ page }, info) => {
  await signIn(page);
  await page.goto("/#/admin/jobs");
  await page.getByRole("row").filter({ hasText: "Library scan" }).getByRole("button", { name: "Run now" }).click();
  await expect(page.getByRole("row").filter({ hasText: "Library scan" })).toContainText("3 files checked, 1 added.");
  await page.goto("/#/admin");

  // The run is newest. Four of the six seeded downloads fill the list.
  await expect(recent(page).getByRole("link")).toHaveCount(5);
  await expect(recent(page).getByRole("link").first()).toContainText("Library scan");

  // The download left the queue, so only its own address finds it.
  await recent(page).getByRole("link", { name: /Synthetic Film 5/ }).click();
  await expect(page).toHaveURL(/#\/admin\/acquisition\/downloads\?download=/);
  await expect(page.getByTestId("record-bar").getByRole("heading")).toBeFocused();
  await expect(page.getByTestId("queue-grid").getByText("Synthetic.Film.5.2024.1080p.WEB-DL").first()).toBeVisible();
  await expect(page.getByTestId("queue-grid")).not.toContainText("Synthetic.Film.4");
  await page.reload();
  await expect(page.getByTestId("record-bar")).toContainText("Synthetic.Film.5");
  await shots(page, info, "download");
  await page.getByRole("button", { name: "Show all downloads" }).click();
  await expect(page).toHaveURL(/#\/admin\/acquisition\/downloads$/);
  await expect(page.getByTestId("queue-grid")).not.toContainText("Synthetic.Film.5");

  // Back returns through the record to the Overview.
  await page.goBack();
  await expect(page.getByTestId("record-bar")).toContainText("Synthetic.Film.5");
  await page.goBack();
  await recent(page).getByRole("link", { name: /Library scan/ }).first().click();
  await expect(page).toHaveURL(/#\/admin\/jobs\?tab=runs&run=/);
  const pane = page.getByRole("dialog", { name: "Library scan" });
  await expect(pane).toContainText("3 files checked, 1 added.");
  await pane.getByRole("button", { name: "Close" }).click();
  await expect(page).toHaveURL(/#\/admin\/jobs\?tab=runs$/);
  await expect(pane).toBeHidden();

  await page.goto("/#/admin");
  // Other specs change schedules in the shared server, so any first job will do.
  await expect(upcoming(page).getByRole("link").nth(1)).toBeVisible();
  const next = upcoming(page).getByRole("link").first();
  const jobKey = decodeURIComponent((await next.getAttribute("href"))!.split("?job=")[1]!);
  const { items } = await (await page.request.get(`/api/v1/jobs?jobKey=${encodeURIComponent(jobKey)}`)).json() as { items: { jobKey: string; name: string }[] };
  expect(items.map(item => item.jobKey)).toEqual([jobKey]);
  await next.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/admin/jobs\\?job=${encodeURIComponent(jobKey)}$`));
  await expect(page.getByTestId("record-bar").getByRole("heading")).toBeFocused();
  await expect(page.getByTestId("record-bar")).toContainText(items[0]!.name);
  await expect(page.getByTestId("jobs-schedules").getByRole("button", { name: "Run now" })).toHaveCount(1);
  await shots(page, info, "job");
  await page.getByRole("button", { name: "Show all jobs" }).click();
  await expect(page).toHaveURL(/#\/admin\/jobs$/);
  await expect(page.getByTestId("jobs-schedules").getByRole("button", { name: "Run now" })).not.toHaveCount(1);
});

test("problems lead only when there are some, in both themes and widths", async ({ page }, info) => {
  test.slow();
  let scheme = "dark";
  let problems = false;
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET" ? route.fulfill({ json: { preferences: { colorScheme: scheme } } }) : route.fulfill({ json: { saved: true } }));
  await page.route("**/api/v1/system/diagnostics", async route => {
    const report = await (await route.fetch()).json();
    return route.fulfill({ json: { ...report, ready: true, missingCapabilities: [], unavailable: [], recentIncidents: [],
      plugins: report.plugins.map((plugin: object) => ({ ...plugin, state: "healthy" })),
      libraries: { ...report.libraries, configured: 2, catalog: { items: 7650, movies: 700, series: 6950, mixed: 0, files: 7700 }, lastScanAt: at(-125) },
      transcoder: { ...report.transcoder, ffmpegAvailable: true },
      capabilities: { indexerMounted: true, downloadClientMounted: true, usenetEngineMounted: true, torrentEngineMounted: true, vpnMounted: true },
      work: { ...report.work, queue: { queued: 0, downloading: 0, paused: 0, failed: 0 }, activeStreams: 0, activeTranscodes: 0 } } });
  });
  const titles = ["Nosferatu.1922.2160p", "Metropolis.1927.2160p", "The.Cabinet.of.Dr.Caligari.1920.Restored.Edition.1080p.WEB-DL", "Bonanza.S01E07.1080p", "Sintel.2010.2160p"];
  await page.route("**/api/v1/overview/recent-activity", route => route.fulfill({ json: {
    downloads: titles.map((title, i) => ({ id: `d${i}`, title, source: "usenet", status: problems && i === 1 ? "import_failed" : i === 0 ? "downloading" : "imported", progressPercent: 42, at: at(-20 - i * 190) })), runs: [],
  } }));
  await page.route("**/api/v1/overview/upcoming-jobs", route => route.fulfill({ json: { available: true, jobs: [
    ["Missing media search", "Monitored movies and episodes", 8], ["Quality upgrade search", "Installed, monitored movies and episodes", 290],
    ["Configuration backup", "System", 620], ["Metadata refresh", "Movies", 680], ["Metadata refresh", "TV Shows", 680],
  ].map(([name, scope, minutes], i) => ({ jobKey: `job-${i}`, name, scope, nextRunAt: at(minutes as number), running: false })) } }));
  await page.route("**/api/v1/jobs/attention", route => route.fulfill({ json: { jobs: { failed: problems ? 1 : 0, warnings: 0 }, scans: { failed: 0, warnings: 0 }, issues: problems ? [
    { id: "run:cleanup", runId: "cleanup", kind: "failed", source: "Recycle-bin cleanup", scope: "Movies", status: "Failed", detail: "The library plugin did not answer in 30 seconds.", occurredAt: at(-600), acknowledged: false, retryable: true },
  ] : [] } }));
  await page.route("**/api/v1/queue/active", route => route.fulfill({ json: { jobs: [], total: 0, failed: 0, spaceWait: 0, imports: { jobs: [], total: 0, failed: problems ? 1 : 0 }, issues: problems ? [
    { id: "download:d1", downloadId: "d1", kind: "failed", source: titles[1], status: "Import failed", detail: "No supported video was found in the completed folder.", occurredAt: at(-210), acknowledged: false, retryable: false },
  ] : [] } }));
  await page.route("**/api/v1/jobs?filter_name=Library**", route => route.fulfill({ json: { total: 2, items: ["Movies", "TV Shows"].map((scope, i) => ({
    id: `scan-${i}`, jobKey: `core.library.lib-${i}::scan`, name: "Library scan", scope, schedule: "every 168h", defaultSchedule: "every 168h", enabled: 1, protected: false, manualOnly: false, registered: true, state: "enabled",
    lastRunAt: at(-125), nextRunAt: at(4000), lockedAt: null, latestRun: { id: `scan-run-${i}`, state: "succeeded", trigger: "scheduled", startedAt: at(-130), finishedAt: at(-125) } })) } }));
  await signIn(page);
  for (problems of [false, true]) for (scheme of ["dark", "light"]) {
    await page.goto("/#/admin");
    await page.reload();
    await expect(page.getByTestId("overview-status")).toContainText(problems ? "Needs attention" : "Healthy");
    await expect(page.getByTestId("overview-attention")).toHaveCount(problems ? 1 : 0);
    await expect(recent(page).getByRole("link")).toHaveCount(5);
    await expect(upcoming(page).getByRole("link")).toHaveCount(5);
    if (problems) await page.getByRole("button", { name: "Show scans" }).click();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      const top = (id: string) => page.getByTestId(id).evaluate(element => element.getBoundingClientRect().top);
      const lists = [await top("overview-recent-activity"), await top("overview-upcoming-jobs")];
      if (width === 1440) expect(lists[0]).toBe(lists[1]); else expect(lists[0]).toBeLessThan(lists[1]!);
      expect(await top("overview-catalog")).toBeGreaterThan(lists[1]!);
      if (problems) expect(await top("overview-attention")).toBeLessThan(lists[0]!);
      await page.screenshot({ path: info.outputPath(`overview-${problems ? "problems" : "healthy"}-${scheme}-${width}.png`), animations: "disabled", fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
  await page.getByTestId("overview-attention").getByRole("link", { name: "Review job" }).click();
  await expect(page).toHaveURL(/#\/admin\/jobs\?issue=run%3Acleanup$/);
  await expect(page.getByRole("listitem", { name: "Recycle-bin cleanup, Movies" })).toBeFocused();
});

test("a paused indexer and large backlogs stay after a reload, lead to their settings and clear on recovery", async ({ page }, info) => {
  test.slow();
  let scheme = "dark";
  let affected = true;
  await page.route("**/api/v1/users/*/ui-preferences", route => route.request().method() === "GET" ? route.fulfill({ json: { preferences: { colorScheme: scheme } } }) : route.fulfill({ json: { saved: true } }));
  await page.route("**/api/v1/system/diagnostics", async route => {
    const report = await (await route.fetch()).json();
    return route.fulfill({ json: { ...report, ready: true, missingCapabilities: [], unavailable: [], recentIncidents: [],
      plugins: report.plugins.map((plugin: object) => ({ ...plugin, state: "healthy" })),
      transcoder: { ...report.transcoder, ffmpegAvailable: true },
      capabilities: { indexerMounted: true, downloadClientMounted: true, usenetEngineMounted: true, torrentEngineMounted: true, vpnMounted: true } } });
  });
  await page.route("**/api/v1/indexers", route => route.fulfill({ json: { indexers: ["Sample Index", "Second Index with a Much Longer Name"].map((name, i) => ({
    id: `ix-${i}`, name, protocol: "newznab", baseUrl: "http://indexer.test/api", hasApiKey: true, priority: 1, enabled: true, searchModes: { interactive: true, automatic: true }, categories: [], tags: [],
    limits: { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0 },
    allowance: { remainingHour: 0, remainingDay: 120, reason: affected ? ["hour", "provider"][i] : null, recoverAt: affected ? new Date(Date.now() + (i + 1) * 1_500_000).toISOString() : null },
  })) } }));
  await page.route("**/api/v1/acquisition/backlog", route => route.fulfill({ json: { series: affected ? [
    ["The Morning Desk", 1840], ["Late Harbour Conversations with an Unusually Long Programme Title", 612], ["Quiz of the Day", 305], ["Village Kitchen", 118],
  ].map(([name, missing], i) => ({ seriesId: `series-${i}`, name, missing, monitorMode: "all" })) : [] } }));
  await signIn(page);
  await page.goto("/#/admin");
  const attention = page.getByTestId("overview-attention");
  for (scheme of ["dark", "light"]) {
    await page.reload();
    await expect(attention).toContainText("Sample Index is paused until");
    await expect(attention).toContainText("4 series have a large backlog");
    await expect(page.getByRole("button", { name: /^Overview ?, 1 warning$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Acquisition ?, .*2 warnings/ })).toBeVisible();
    await shots(page, info, `indexer-health-${scheme}`);
  }
  await page.getByRole("button", { name: "Show 1 more" }).click();
  await expect(attention.getByRole("link", { name: "Village Kitchen" })).toHaveAttribute("href", "#/admin/media/managed/series/series-3?section=monitoring");
  await page.goto("/#/admin/system/health");
  await expect(page.getByRole("table", { name: "Problems" })).toContainText("4 series have a large backlog");
  await shots(page, info, "indexer-health-system");
  await page.goto("/#/admin");
  affected = false;
  await page.getByRole("button", { name: "Refresh overview" }).click();
  await expect(page.getByText("4 series have a large backlog")).toHaveCount(0);
  await expect(page.getByText(/is paused until/)).toHaveCount(0);
});
