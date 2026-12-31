import { test, expect, type Page } from "@playwright/test";
import { chooseScheme } from "./helpers";

/** Setup opens again from System, Configuration and backups. */
async function openSetup(page: import("@playwright/test").Page) {
  await page.goto("/#/admin/system/backups");
  await page.getByRole("link", { name: "Open setup", exact: true }).click();
}

const SHOTS = process.env.TANTALAR_E2E_SHOTS ?? "test-results/onboarding";
const noOverflow = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
const heading = (page: Page, name: string) => expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();

/** Screenshot at desktop and phone widths, and check that nothing scrolls sideways. */
async function shots(page: Page, name: string) {
  // Let hover and colour transitions settle so the images show the resting state.
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await noOverflow(page);
    if (name === "default-appearance") {
      if (width === 1280) expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(900);
      const cards = page.locator(".tantalar-preset-grid").first().getByRole("button");
      const sizes = await cards.evaluateAll(items => items.map(item => [item.clientWidth, item.clientHeight]));
      expect(sizes.length).toBeGreaterThan(1);
      for (const axis of [0, 1]) {
        const values = sizes.map(size => size[axis]!);
        // Fractional grid tracks can round to adjacent CSS pixels.
        expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
      }
    }
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function setScheme(page: Page, scheme: "light" | "dark") {
  await page.goto("/#/admin/system/appearance");
  await chooseScheme(page, scheme);
}

test("guided setup: required steps first, optional steps skippable, resumable, and finishable", async ({ page }) => {
  test.skip(process.env.TANTALAR_E2E_ONBOARDING !== "1", "Run with TANTALAR_E2E_ONBOARDING=1 for a fresh setup fixture.");
  await page.goto("/");
  await heading(page, "Create your account");
  await expect(page.getByTestId("setup-create-admin")).toHaveCSS("background-color", "rgb(196, 240, 0)");
  await shots(page, "default-create");
  await page.getByLabel(/^Password/).fill("password-admin-1");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await heading(page, "Account");
  // Later steps stay locked until the earlier ones are decided.
  await expect(page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: /^Review/ })).toBeDisabled();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await heading(page, "Appearance");
  const selected = page.getByRole("button", { name: "Use Tantalar theme" });
  await expect(selected).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Use Midnight blue theme" })).toHaveAttribute("aria-pressed", "false");
  await shots(page, "default-appearance");
  // A theme applies to this account at once and survives a reload.
  await page.getByRole("button", { name: "Use Graphite theme" }).click();
  await expect(page.getByRole("button", { name: "Use Graphite theme" })).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await heading(page, "Appearance");
  await expect(page.getByRole("button", { name: "Use Graphite theme" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await heading(page, "How you watch");
  const anotherApp = page.getByRole("radio", { name: /^Another app/ });
  await expect(anotherApp).not.toBeChecked();
  await expect(page.getByRole("radio", { name: /^Tantalar in this browser/ })).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
  await anotherApp.click();
  await expect(anotherApp).toBeChecked();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Continue", exact: true }).focus();
  await page.keyboard.press("Enter");
  await heading(page, "Libraries");
  await expect(page.getByText("How you watch: Done")).toBeVisible();

  // Save and exit, then reload: setup resumes at the same step.
  await page.getByRole("button", { name: "Save and exit" }).click();
  await expect(page.getByTestId("control-page-overview")).toBeVisible();
  await page.reload();
  await heading(page, "Libraries");
  await page.getByRole("button", { name: "Skip for now" }).click();
  await heading(page, "Downloads");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await heading(page, "Metadata");
  // This fixture has no metadata provider. The step stays optional.
  await page.getByRole("button", { name: "Skip for now" }).click();
  await heading(page, "Review");
  await expect(page.getByText("The server is ready.")).toBeVisible();
  await page.getByRole("button", { name: "Finish setup" }).click();
  await expect(page.getByTestId("control-page-overview")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("control-page-overview")).toBeVisible();

  // Re-entry: a finished setup opens every step. Capture each step in both schemes and both widths.
  await page.route("**/api/v1/acquisition/metadata", route => route.request().method() === "GET"
    ? route.fulfill({ json: { provider: "tmdb", state: "ready", mode: "hosted", configured: true, directKeyConfigured: false, locale: "en-US" } }) : route.continue());
  await page.route("**/api/v1/acquisition/usenet", route => route.request().method() === "GET"
    ? route.fulfill({ json: { ready: true, servers: [{
      id: "provider", name: "Example", host: "news.example.com", port: 563, tls: "implicit",
      username: "example", priority: 0, connections: 8, hasPassword: true, passwordSource: "stored",
    }], downloadRoots: ["/media/downloads/usenet"], limitations: { starttls: false, par2: true, archives: true } } }) : route.continue());
  await page.route("**/api/v1/indexers", route => route.request().method() === "GET" ? route.fulfill({ json: { indexers: [] } }) : route.continue());
  for (const scheme of ["dark", "light"] as const) {
    await setScheme(page, scheme);
    await openSetup(page);
    const rail = page.getByRole("navigation", { name: "Setup steps" });
    for (const [label, name] of [["Account", "account"], ["Appearance", "appearance"], ["How you watch", "experience"], ["Libraries", "libraries"], ["Downloads", "downloads"], ["Metadata", "metadata"], ["Review", "review"]] as const) {
      await rail.getByRole("button", { name: new RegExp(`^${label}`) }).click();
      await heading(page, label);
      if (name === "libraries") {
        await page.getByRole("button", { name: "Add library", exact: true }).click();
        const folder = page.getByLabel(/^Folder/);
        await folder.click();
        await expect(page.getByRole("option", { name: "TV_Shows" })).toBeVisible();
        await expect(page.getByText("Library connection failed")).toHaveCount(0);
        await shots(page, `setup-${scheme}-picker`);
        await folder.fill("mov");
        await expect(page.getByRole("option", { name: "TV_Shows" })).toHaveCount(0);
        await expect(page.getByLabel("Server folders").getByRole("option", { name: "Movies" })).toBeVisible();
        await folder.press("ArrowDown");
        await folder.press("Enter");
        await expect(folder).toHaveValue(/\/media\/Movies\/$/);
        await page.getByRole("option", { name: "Use this folder" }).click();
        await expect(folder).toHaveValue(/\/media\/Movies$/);
        await expect(page.getByLabel(/^Library name/)).toHaveValue("Movies");
      }
      if (name === "downloads") {
        await page.getByRole("radio", { name: /^Usenet/ }).click();
        const provider = page.getByRole("region", { name: "Download files" });
        const indexer = page.getByRole("region", { name: "Search for releases" });
        await provider.getByRole("button", { name: "Edit" }).click();
        await expect(provider.getByLabel(/^News server/)).toHaveValue("news.example.com");
        await expect(indexer.getByLabel(/^Indexer URL/)).toHaveValue("");
        await expect(indexer.getByRole("button", { name: "Save and test indexer" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Check and continue" })).toBeInViewport({ ratio: 1 });
      }
      if (name === "metadata") await expect(page.getByRole("radio", { name: /^Built-in/ })).toBeChecked();
      if (name === "review") await expect(page.getByText("The server is ready.")).toBeVisible();
      await shots(page, `setup-${scheme}-${name}`);
      if (name === "appearance") {
        await page.getByRole("button", { name: "Make your own" }).click();
        await page.getByRole("button", { name: "Edit Accent" }).click();
        await shots(page, `setup-${scheme}-appearance-editor`);
        await page.getByRole("button", { name: "Hide colour editor" }).click();
      }
      if (name === "downloads") {
        await page.getByRole("radio", { name: /^Not now/ }).click();
        await expect(page.getByLabel(/^News server/)).toHaveCount(0);
      }
    }
    await page.getByRole("button", { name: "Save and exit" }).click();
    await expect(page.getByTestId("control-page-overview")).toBeVisible();
  }

  // Media stays optional and can be turned on later in Control.
  await setScheme(page, "dark");
  await page.goto("/#/admin/system/frontend");
  await heading(page, "Playback");
  const mediaSetting = page.getByTestId("media-frontend-setting");
  const track = mediaSetting.locator(".mantine-Switch-track");
  await track.click();
  await expect(mediaSetting.getByRole("switch", { name: "Enable Tantalar Media" })).toBeChecked();
  await expect(track).toHaveCSS("background-color", "rgb(196, 240, 0)");
  await expect(track.locator(".mantine-Switch-thumb")).toHaveCSS("background-color", "rgb(16, 18, 26)");

  // Create from Setup, leave the page, and watch the same run in Control.
  await openSetup(page);
  await page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: /^Libraries/ }).click();
  await page.getByRole("button", { name: "Add library", exact: true }).click();
  await page.getByLabel(/^Folder/).click();
  await page.getByLabel("Server folders").getByRole("option", { name: "Movies", exact: true }).click();
  await page.getByRole("option", { name: "Use this folder" }).click();
  await page.getByRole("button", { name: "Save library", exact: true }).click();
  await expect(page.getByTestId("library-scan-status")).toContainText("Scanning");
  await expect(page.getByRole("button", { name: "Add library", exact: true })).toBeEnabled();
  const scan = async () => (await (await page.request.get("/api/v1/libraries/scans")).json()).scans[0];
  const started = await scan();
  expect(started.state).toBe("running");
  const activity = page.getByTestId("activity-indicator");
  const panel = page.getByTestId("activity-panel");
  await expect(activity).toHaveAccessibleName(/1 running/);
  await activity.click();
  await expect(panel).toContainText("Movies");
  await expect(panel).toContainText("1 of 2 files checked");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await page.getByRole("button", { name: "Save and exit" }).click();
  await expect(page.getByTestId("control-page-overview")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("control-page-overview")).toBeVisible();
  expect(await scan()).toMatchObject({ runId: started.runId, state: "running" });
  await expect(page.getByTestId("overview-scans")).toContainText("of 2 files");
  await expect(activity).toHaveAccessibleName(/1 running/);
  for (const scheme of ["dark", "light"] as const) {
    await setScheme(page, scheme);
    await page.goto("/#/admin");
    await expect(page.getByTestId("overview-scans")).toContainText("of 2 files");
    await shots(page, `overview-${scheme}`);
    await activity.click();
    await expect(panel).toContainText("1 of 2 files checked");
    await shots(page, `activity-${scheme}`);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
  await page.getByRole("button", { name: "Back to Media" }).click();
  await expect(page.getByTestId("home-page")).toBeVisible();
  // Media shows personal playback, even while the Control scan is running.
  await expect(activity).toHaveAccessibleName(/nothing running/);
  await activity.click();
  await expect(panel).toContainText("Nothing is playing.");
  await expect(panel).not.toContainText("1 of 2 files checked");
  await expect(scan()).resolves.toMatchObject({ runId: started.runId, state: "running" });
  expect((await page.request.post("/api/e2e/finish-scan")).ok()).toBe(true);
  await expect.poll(scan).toMatchObject({ runId: started.runId, state: "succeeded", counts: { checked: 2, discovered: 2 } });
});

test("first-run account and restore screens", async ({ page }) => {
  test.skip(process.env.TANTALAR_E2E_ONBOARDING !== "1", "Run with TANTALAR_E2E_ONBOARDING=1 for a fresh setup fixture.");
  await page.route("**/api/v1/bootstrap/status", route => route.fulfill({ json: { required: true } }));
  // Before sign-in the app reads the anonymous saved theme.
  await page.addInitScript(value => localStorage.setItem("tantalar-theme:anonymous", value),
    JSON.stringify({ version: 1, source: "e2e", colorScheme: "dark", themeId: null, tokenOverrides: {} }));
  await page.goto("/");
  await heading(page, "Create your account");
  await shots(page, "setup-dark-create-account");
  await page.getByRole("button", { name: "Restore from a backup instead" }).click();
  await heading(page, "Restore from a backup");
  await shots(page, "setup-dark-restore-account");
});

test("imports and edits a theme in setup and keeps the selected theme after a fresh sign-in", async ({ page }) => {
  test.skip(process.env.TANTALAR_E2E_ONBOARDING !== "1", "Run with TANTALAR_E2E_ONBOARDING=1 for a fresh setup fixture.");
  const openAppearance = async () => {
    await page.goto("/#/setup");
    await page.getByLabel(/^Username/).fill("admin");
    await page.getByLabel(/^Password/).fill("password-admin-1");
    await page.getByRole("button", { name: /^(Sign in|Create account)$/ }).click();
    const rail = page.getByRole("navigation", { name: "Setup steps" });
    await expect(rail).toBeVisible();
    const appearance = rail.getByRole("button", { name: /^Appearance/ });
    if (await appearance.isDisabled()) await page.getByRole("button", { name: "Continue", exact: true }).click();
    else await appearance.click();
    await heading(page, "Appearance");
  };
  await openAppearance();
  await page.getByRole("button", { name: "Use Graphite theme" }).click();
  await expect(page.getByRole("button", { name: "Use Graphite theme" })).toHaveAttribute("aria-pressed", "true");
  const importFile = async (accent: string) => {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Import a theme file" }).click();
    const file = await chooser;
    await file.setFiles({
      name: "sea.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ name: "Sea", tokens: { "--tantalar-color-primary": accent } })),
    });
    await expect.poll(() => file.element().inputValue()).toBe("");
  };
  await importFile("url(https://example.invalid)");
  await expect(page.getByTestId("theme-errors")).toBeVisible();
  await importFile("#71d6a3");
  await expect(page.getByLabel("Theme name")).toHaveValue("Sea");
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Edit Accent" }).click();
  await expect(page.getByLabel("Accent hex value")).toHaveValue("#71d6a3");
  await page.getByLabel("Accent hex value").fill("#82dfb4");
  await page.getByTestId("save-theme").click();
  await expect(page.getByText("Sea saved and activated.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();

  // The account must supply the theme even in a browser with no local preference.
  await page.evaluate(() => localStorage.clear());
  await page.context().clearCookies();
  await page.goto("about:blank");
  await openAppearance();
  await expect(page.getByRole("button", { name: "Use Sea theme" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--tantalar-color-primary").trim().toLowerCase())).toBe("#82dfb4");
});
