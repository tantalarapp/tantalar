import { expect, type Browser } from "@playwright/test";
import { chooseScheme, signIn, test } from "./helpers";
// @ts-expect-error The script has no types.
import { parseNotes } from "../scripts/update-feed.mjs";

// Invented notes: the real ones change with each release, and so does the number of their full changelogs.
const full = (...groups: string[]) => `### Full changelog\n\n${groups.map(group => `#### ${group}\n\n${["Filters", "Sort orders", "Back to list"].map(topic => `- ${topic}: ${group} now keep the ${topic.toLowerCase()} that you chose, also after a restart and on a phone.\n`).join("")}`).join("\n")}`;
const section = (version: string, details = "") => `## ${version} · ${version.replace("-", " ")}\n\n### Changes\n\n- Managed titles: Filter by missing files, and return to your place in the list.\n- Phones: Search has larger touch targets.\n\n${details}\n`;
const [next, installed, ...older] = parseNotes(`# Release notes\n\n${section("9.9.9-alpha.20300102.2000", full("Managed titles", "Automatic searches", "Downloads"))}${section("9.9.9-alpha.20300101.1990", full("Playback"))}${section("9.9.9-alpha.20291231.1980")}`);
const url = (version: string) => `https://example.test/${version}`;

async function openUpdates(browser: Browser, width: number, scheme: "dark" | "light") {
  const phone = width === 390;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, baseURL: test.info().project.use.baseURL });
  const page = await context.newPage();
  const current = { version: installed.version, label: installed.label };
  await page.route("**/api/v1/system/updates", route => route.fulfill({ json: {
    current: { ...current, channel: "alpha" }, install: "docker", check: { enabled: true, lastCheckedAt: "2030-01-02T10:00:00Z", error: null },
    available: { version: next.version, label: next.label, publishedAt: "2030-01-02T09:00:00Z", notesUrl: url(next.version), installBlocked: null, notes: [next] },
    active: { streams: 0, downloads: 0 }, progress: null, lastResult: null,
  } }));
  await page.route("**/api/v1/system/updates/history", route => route.fulfill({ json: {
    releases: [installed, ...older].map(entry => ({ ...entry, day: null, url: url(entry.version) })), installs: [],
  } }));
  await signIn(page);
  await page.goto("/#/admin/system/appearance");
  await chooseScheme(page, scheme);
  await page.goto("/#/admin/system/updates");
  return { context, page, phone, history: page.getByRole("region", { name: "Release history" }) };
}

for (const scheme of ["dark", "light"] as const) for (const width of [390, 1440]) {
  test(`the full changelog stays closed below the short notes until a person opens it at ${width}px (${scheme})`, async ({ browser }) => {
    const { context, page, phone, history } = await openUpdates(browser, width, scheme);
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`changelog-${name}-${width}-${scheme}.png`), animations: "disabled", fullPage: true });
    const entry = history.getByRole("listitem").filter({ has: page.getByRole("heading", { level: 3, name: next.label }) });
    // The oldest version has no full changelog, and looks as before.
    await expect(history.getByRole("button", { name: /full changelog/i })).toHaveCount(2);
    await expect(history.getByRole("heading", { level: 4 })).toHaveCount(0);
    const settings = (await page.locator(".updates-hero").boundingBox())!;
    const releases = (await history.boundingBox())!;
    if (phone) {
      expect(releases.y).toBeGreaterThanOrEqual(settings.y + settings.height);
    } else {
      expect(releases.x).toBeGreaterThan(settings.x + settings.width);
      expect(releases.y).toBeCloseTo(settings.y, 0);
    }
    const toggle = entry.getByRole("button", { name: `Full changelog for ${next.label}`, exact: true });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const { group, changes } = next.details.at(-1);
    await expect(entry.getByRole("heading", { level: 4 })).toHaveCount(0);
    await shot("closed");

    if (phone) {
      expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      await toggle.tap();
    } else {
      await toggle.focus();
      await page.keyboard.press("Enter");
    }
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(entry.getByRole("heading", { level: 4 })).toHaveText(next.details.map((part: { group: string }) => part.group));
    await expect(entry.getByRole("heading", { level: 4, name: group })).toBeVisible();
    await expect(entry.getByText(changes[0].split(": ")[1])).toBeVisible();
    // The other version stays closed.
    await expect(history.getByRole("heading", { level: 4 })).toHaveCount(next.details.length);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await shot("open");
    await toggle.click();
    await expect(entry.getByRole("heading", { level: 4 })).toHaveCount(0);
    await context.close();
  });
}
