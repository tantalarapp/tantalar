import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

interface ThemeFrame {
  scheme: string | undefined;
  tokens: Record<string, string>;
}

function sampleThemeFrames() {
  const samples: ThemeFrame[] = [];
  Object.assign(window, { themeSamples: samples, sampleTheme: true });
  const sample = () => {
    if (!(window as unknown as { sampleTheme: boolean }).sampleTheme) return;
    const root = document.documentElement;
    if (root) {
      const tokens = Object.fromEntries(Array.from(root.style)
        .filter((key) => key.startsWith("--tantalar-"))
        .map((key) => [key, root.style.getPropertyValue(key)]));
      if (Object.keys(tokens).length) samples.push({ scheme: root.dataset.mantineColorScheme, tokens });
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}

async function readFrame(page: Page): Promise<ThemeFrame> {
  return page.evaluate(() => {
    const root = document.documentElement;
    return {
      scheme: root.dataset.mantineColorScheme,
      tokens: Object.fromEntries(Array.from(root.style)
        .filter((key) => key.startsWith("--tantalar-"))
        .map((key) => [key, root.style.getPropertyValue(key)])),
    };
  });
}

async function frames(page: Page): Promise<ThemeFrame[]> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  return page.evaluate(() => (window as unknown as { themeSamples: ThemeFrame[] }).themeSamples);
}

async function expectCompleteFrames(page: Page, before: ThemeFrame, after: ThemeFrame) {
  const samples = await frames(page);
  expect(samples).toContainEqual(before);
  expect(samples).toContainEqual(after);
  expect(samples.filter((sample) => JSON.stringify(sample) !== JSON.stringify(before)
    && JSON.stringify(sample) !== JSON.stringify(after))).toEqual([]);
}

async function expectLastServerWriteWins(control: Page, other: Page) {
  await other.goto("/#/admin/system/appearance");
  await expect(other.getByRole("button", { name: "Use Sage light theme" })).toBeVisible();
  let release!: () => void;
  let arrived!: () => void;
  let endpoint = "";
  const held = new Promise<void>((resolve) => { release = resolve; });
  const intercepted = new Promise<void>((resolve) => { arrived = resolve; });
  const pattern = "**/api/v1/users/*/ui-preferences";
  await control.route(pattern, async (route) => {
    if (route.request().method() === "PUT"
      && route.request().postDataJSON()?.preferences?.colorScheme === "dark") {
      endpoint = route.request().url();
      arrived();
      await held;
    }
    await route.continue();
  });
  try {
    await control.getByRole("button", { name: "Use Graphite theme" }).click();
    await intercepted;
    await other.getByRole("button", { name: "Use Sage light theme" }).click();
    await expect(other.locator("html")).toHaveAttribute("data-mantine-color-scheme", "light");
    await expect(control.locator("html")).toHaveAttribute("data-mantine-color-scheme", "light");

    // The older action now reaches the server last. Both pages must converge
    // on that committed value without another navigation or visibility event.
    const response = control.waitForResponse((result) => result.url() === endpoint
      && result.request().method() === "PUT");
    release();
    expect((await response).ok()).toBe(true);
    const saved = await control.request.get(endpoint);
    expect(saved.ok()).toBe(true);
    const { preferences } = await saved.json();
    const expected: ThemeFrame = {
      scheme: preferences.colorScheme,
      tokens: Object.fromEntries(Object.entries(preferences.tokenOverrides as Record<string, string>)
        .map(([key, value]) => [`--tantalar-${key}`, value])),
    };
    expect(expected.scheme).toBe("dark");
    await expect.poll(() => readFrame(control)).toEqual(expected);
    await expect.poll(() => readFrame(other)).toEqual(expected);
    await expect(control.getByRole("button", { name: "Use Graphite theme" })).toHaveAttribute("aria-pressed", "true");
    await control.getByTestId("activity-indicator").click();
    await expect(control.getByTestId("activity-panel").getByText("Graphite applied.", { exact: true })).toBeVisible();
  } finally {
    release();
    await control.unroute(pattern);
  }
}

test("Control changes the full theme in an already-open Media tab", async ({ page, context, request }) => {
  // Other specs change the fixture administrator's preferences concurrently.
  // Each repetition needs its own server preferences and browser storage key.
  const admin = await request.post("/api/v1/auth/login", { data: { username: "admin", password: "password-admin-1" } });
  expect(admin.ok()).toBe(true);
  const { csrfToken } = await admin.json();
  const credentials = { username: `theme-sync-${randomUUID()}`, password: "password-theme-sync-1" };
  const created = await request.post("/api/v1/users", {
    headers: { "x-csrf-token": csrfToken }, data: { ...credentials, role: "admin" },
  });
  expect(created.ok()).toBe(true);
  const login = await page.request.post("/api/v1/auth/login", { data: credentials });
  expect(login.ok()).toBe(true);
  await page.goto("/#/home");
  await expect(page.getByTestId("home-page")).toBeVisible();
  const media = await context.newPage();
  await media.addInitScript(sampleThemeFrames);
  await media.goto("/#/home");
  await expect(media.getByTestId("home-page")).toBeVisible();
  await page.goto("/#/admin/system/appearance");
  await expect(page.getByRole("button", { name: "Use Sage light theme" })).toBeVisible();

  await media.bringToFront();
  const dark = await readFrame(media);
  expect(dark.scheme).toBe("dark");
  await frames(media);
  try {
    await page.getByRole("button", { name: "Use Sage light theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-mantine-color-scheme", "light");
    const selected = await readFrame(page);
    expect(selected.scheme).toBe("light");
    await expect.poll(() => readFrame(media)).toEqual(selected);
    await expectCompleteFrames(media, dark, selected);
    await expect(media.getByTestId("home-page")).toBeVisible();
    const logo = media.getByRole("img", { name: "Tantalar", exact: true });
    await expect(logo.locator('img[src="/brand/logo-light.svg"]')).toBeVisible();
    await expect(logo.locator('img[src="/brand/logo-dark.svg"]')).toBeHidden();

    // Cached light preferences must already match on the first initialized frame.
    await media.reload();
    await expect(media.getByTestId("home-page")).toBeVisible();
    const startup = await frames(media);
    expect(startup.length).toBeGreaterThan(0);
    expect(startup.every((sample) => JSON.stringify(sample) === JSON.stringify(selected))).toBe(true);

    // Reverse the switch too; the receiver must reset all old preset overrides.
    await media.evaluate(() => { (window as unknown as { themeSamples: ThemeFrame[] }).themeSamples.length = 0; });
    await frames(media);
    await page.getByTestId("scheme-select").selectOption("dark");
    await page.getByRole("button", { name: "Use Dark", exact: true }).click();
    await expect.poll(() => readFrame(media)).toEqual(dark);
    await expectCompleteFrames(media, selected, dark);
    await expect(logo.locator('img[src="/brand/logo-dark.svg"]')).toBeVisible();
    await media.evaluate(() => Object.assign(window, { sampleTheme: false }));
    await expectLastServerWriteWins(page, media);
  } finally {
    await media.evaluate(() => Object.assign(window, { sampleTheme: false }));
    await media.close();
  }
});
