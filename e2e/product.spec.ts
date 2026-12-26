/**
 * Product e2e: responsive layout at the required widths (320, 390, 768,
 * 1024, wide desktop), accessibility behaviour (keyboard navigation,
 * landmarks, labels), light/dark scheme switching, and visual evidence
 * screenshots for review.
 */
import { expect, test } from "@playwright/test";
import { chooseScheme, signIn } from "./helpers";
import { BUILT_IN_THEMES } from "../apps/web/src/theme/tokens";

const WIDTHS = [320, 390, 768, 1024, 1600] as const;

test("product shell renders and stays usable at every required viewport", async ({ page }) => {
  await signIn(page);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    if (width < 640) await page.getByLabel("Navigation menu").click();
    await page.getByTestId("nav-movies").click();
    await expect(page.getByTestId("movies-page")).toBeVisible();
    // No horizontal overflow: the layout adapts instead of scrolling sideways.
    await expect.poll(
      () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
      { message: `horizontal overflow at ${width}px` },
    ).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `../artifacts/product-movies-${width}.png`, animations: "disabled" });

    if (width < 640) {
      // Mobile: the burger toggle opens the nav drawer.
      await page.getByLabel("Navigation menu").click();
      await expect(page.getByTestId("nav-series")).toBeVisible();
      await page.getByTestId("nav-series").click();
    } else {
      await expect(page.getByTestId("nav-series")).toBeVisible();
      await page.getByTestId("nav-series").click();
    }
    await expect(page.getByTestId("series-page")).toBeVisible();
  }
});

test("home page states render across desktop and mobile", async ({ page }) => {
  await signIn(page);
  // A fresh account has no Continue watching shelf. Seed the second episode in the test server.
  const csrf = (await page.context().cookies()).find(cookie => cookie.name === "tantalar_csrf")!.value;
  const progress = await page.request.post("/api/v1/library/f-ep2/resume", {
    headers: { "x-csrf-token": csrf },
    data: { positionMs: 10_000, durationMs: 30_000, allowRewind: true },
  });
  expect(progress.ok()).toBe(true);
  await page.reload();
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByTestId("home-page")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Continue watching" })).toBeVisible();
    await expect(page.getByTestId("continue-f-ep2")).toBeVisible();
    await page.screenshot({ path: `../artifacts/product-home-${width}.png`, animations: "disabled" });
    await page.context().setOffline(true);
    const banner = page.getByTestId("offline-banner");
    await expect(banner).toBeVisible();
    const box = (await banner.boundingBox())!;
    expect((await page.locator(".tantalar-media-hero").boundingBox())!.y).toBeGreaterThanOrEqual(box.y + box.height);
    await page.context().setOffline(false);
    await expect(banner).toBeHidden();
  }
});

test("Control exposes its areas and switches theme by name", async ({ page }) => {
  await signIn(page);
  await page.goto("/#/admin/system/appearance");
  for (const area of ["overview", "media", "acquisition", "jobs", "integrations", "extensions", "people", "playback", "audit", "system"]) {
    await expect(page.getByTestId(`control-nav-${area}`)).toBeVisible();
  }

  // Theme switch uses human names only; no internal token names in the UI.
  const scheme = page.getByTestId("scheme-select");
  await expect(scheme).toBeVisible();
  await expect(scheme.locator("option")).toHaveCount(2);
  await expect(scheme).toContainText("Light");
  await expect(scheme).toContainText("Dark");

  await chooseScheme(page, "light");
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--tantalar-color-bg").trim(),
      ),
    )
    .toBe("#f5f6fa");
  await page.screenshot({ path: "../artifacts/product-settings-light.png" });
  await chooseScheme(page, "dark");
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--tantalar-color-bg").trim(),
      ),
    )
    .toBe("#10121a");
  await page.screenshot({ path: "../artifacts/product-settings-dark.png" });
});

test("Media glass follows the account across Appearance, the player and the profile", async ({ page }) => {
  let preferences: Record<string, unknown> = { colorScheme: "light" };
  await page.route("**/api/v1/users/*/ui-preferences", async route => {
    if (route.request().method() === "PUT") {
      preferences = { ...preferences, ...route.request().postDataJSON().preferences };
    }
    await route.fulfill({ json: { preferences, saved: true } });
  });
  await signIn(page);
  await page.goto("/#/admin/system/appearance");
  const glass = page.getByTestId("media-glass-control");
  await expect(glass.getByRole("radio", { name: "Frosted" })).toBeChecked();
  await glass.getByText("Solid", { exact: true }).click();
  await expect.poll(() => preferences.mediaGlass).toBe("solid");

  // Verify the account preference even without the device copy.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(glass.getByRole("radio", { name: "Solid" })).toBeChecked();
  await page.goto("/#/watch/f-ep1");
  const controls = page.getByRole("group", { name: "Playback controls" });
  const glassFilter = () => controls.evaluate(node => getComputedStyle(node, "::before").backdropFilter);
  await expect.poll(glassFilter).toBe("none");

  // The full-window player has no account footer. Back returns from the profile page to the same player.
  await expect(page.getByRole("button", { name: /^Edit profile for / })).toHaveCount(0);
  await page.goto("/#/profile");
  await expect(page).toHaveURL(/#\/profile$/);
  await expect(page.getByRole("heading", { level: 1, name: "Your account" })).toBeVisible();
  await glass.getByText("Clear", { exact: true }).click();
  await expect.poll(() => preferences.mediaGlass).toBe("clear");
  await page.goBack();
  await expect(page.getByTestId("player-page")).toBeVisible();
  await expect.poll(glassFilter).not.toBe("none");
  expect(preferences.colorScheme).toBe("light");
  // The operating system can temporarily suppress transparency without changing the saved choice.
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
  await expect.poll(glassFilter).toBe("none");
  await expect(page.locator("html")).toHaveAttribute("data-glass", "clear");
  await session.detach();
  await page.goto("/#/home");
});

test("keyboard-only operation: control playback in the player", async ({ page }) => {
  await signIn(page);
  // Player keyboard controls: space toggles play state.
  await page.goto("/#/watch/f-ep1");
  await expect(page.getByTestId("player-page")).toBeVisible();
  await page.waitForFunction(() => {
    const v = document.querySelector('[data-testid="player-video"]') as HTMLVideoElement | null;
    return !!v && v.readyState >= 1;
  });
  // Hash navigation keeps focus on the sidebar link, which owns Space. Move focus to the player first.
  await page.getByRole("button", { name: "Play", exact: true }).focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => {
    const v = document.querySelector('[data-testid="player-video"]') as HTMLVideoElement;
    return !v.paused;
  });
  await page.keyboard.press("k"); // pause via K
  await page.waitForFunction(() => {
    const v = document.querySelector('[data-testid="player-video"]') as HTMLVideoElement;
    return v.paused;
  });
  // Closing a Playwright page skips unload handlers. Leave the player to release its job.
  const closed = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes("/api/v1/playback-session/"));
  await page.goto("/#/home");
  expect((await closed).ok()).toBe(true);
});

test("screen-reader semantics: navigation landmarks, current page, live regions", async ({ page }) => {
  await signIn(page);
  // Navbar is a labelled landmark with aria-current on the active item.
  await expect(page.getByRole("navigation", { name: "Media navigation" })).toBeVisible();
  await page.getByTestId("nav-movies").click();
  await expect(page.getByTestId("movies-page")).toBeVisible();
  await expect(page.getByTestId("nav-movies")).toHaveAttribute("aria-current", "page");

  // Player exposes an accessible seek slider and a polite live region.
  await page.goto("/#/watch/f-ep1");
  await expect(page.getByTestId("player-page")).toBeVisible();
  await expect(page.getByRole("slider", { name: "Seek" })).toBeVisible();
  await expect(page.getByTestId("player-page").locator('[role="status"][aria-live="polite"]')).toHaveCount(1);

  // Search inputs are labelled.
  await page.goto("/#/movies");
  await expect(page.getByTestId("movies-page")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Filter Movies" })).toBeVisible();
});

test("Media uses every preset and saved theme without changing the glass preference", async ({ page }) => {
  const tokens = {
    ...BUILT_IN_THEMES[0]!.tokens, "color-bg": "#17141e", "color-text": "#f8f2ff",
    "color-surface": "#292336", "color-surface-raised": "#312940", "color-primary": "#edbcff",
    "color-media-overlay": "#201629", "color-media-surface": "#372444", "color-media-text": "#fcedff",
    "color-media-accent": "#e9abff", "radius-md": "12px", "font-size-base": "17px", "space-unit": "5px",
  };
  const saved = { id: "custom", name: "Custom cinema", tokens };
  let preferences: Record<string, unknown> = { mediaGlass: "solid" };
  await page.route("**/api/v1/themes", route => route.fulfill({ json: { themes: [saved] } }));
  await page.route("**/api/v1/users/*/ui-preferences", async route => {
    if (route.request().method() === "PUT") {
      preferences = { ...preferences, ...route.request().postDataJSON().preferences };
    }
    await route.fulfill({ json: { preferences, saved: true } });
  });
  const rgb = (hex: string) => `rgb(${hex.slice(1).match(/../g)!.map(value => parseInt(value, 16)).join(", ")})`;
  await signIn(page);
  for (const theme of [...BUILT_IN_THEMES, saved]) {
    await page.goto("/#/admin/system/appearance");
    const button = page.getByRole("button", { name: `Use ${theme.name} theme`, exact: true });
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await page.goto("/#/library");
    await expect(page).toHaveURL(/#\/movies$/);
    await expect(page.getByTestId("movies-page")).toBeVisible();
    await expect(page.locator("body")).toHaveCSS("background-color", rgb(theme.tokens["color-bg"]!));
    await expect(page.getByRole("heading", { name: "Movies", exact: true })).toHaveCSS("color", rgb(theme.tokens["color-text"]!));
    await expect(page.locator(".tantalar-shell-header")).toHaveCSS("backdrop-filter", "none");
    // Play is the one action that takes the accent, with its own readable text colour.
    await expect(page.locator(".tantalar-media-play").first()).toHaveCSS("background-color", rgb(theme.tokens["color-primary"]!));
    await expect(page.locator(".tantalar-media-play").first()).toHaveCSS("color", rgb(theme.tokens["color-primary-contrast"]!));
    expect(preferences.mediaGlass).toBe("solid");
  }
  await page.reload();
  // Activating a dark custom palette after a light preset must also update the wordmark.
  await expect(page.locator(".tantalar-brand img:visible")).toHaveAttribute("src", "/brand/logo-dark.svg");
  await expect(page.locator(".tantalar-movie-artwork").first()).toHaveCSS("border-radius", "15px");
  await expect(page.locator(".tantalar-page-container")).toHaveCSS("padding-left", "30px");
  await expect(page.locator(".tantalar-explorer__field[data-primary]").first()).toHaveCSS("font-size", "17px");
  await page.getByRole("link", { name: /^Details for / }).first().click();
  const title = page.getByTestId("title-page");
  await expect(title.getByRole("button", { name: "Back", exact: true })).toHaveCSS("color", rgb(tokens["color-media-text"]));
  await expect(title.getByRole("button", { name: /^Edit / })).toHaveCSS("color", rgb(tokens["color-media-text"]));
  await expect(title.getByRole("button", { name: /^Favourite / })).toHaveCSS("color", rgb(tokens["color-media-text"]));
  // Play and Resume use the accent with its contrast colour.
  await expect(title.getByRole("button", { name: /^(Play|Resume) / }).first()).toHaveCSS("color", rgb(tokens["color-primary-contrast"]!));
  await expect(title.locator(".tantalar-media-button--light svg")).toHaveCSS("fill", rgb(tokens["color-primary-contrast"]!));
  await title.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByTestId("movies-page")).toBeVisible();
  await page.goto("/#/watch/f-ep1");
  await expect(page.getByRole("slider", { name: "Seek" })).toHaveCSS("accent-color", rgb(tokens["color-media-accent"]));
  await expect(page.getByRole("timer")).toHaveCSS("color", rgb(tokens["color-media-text"]));
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCSS("background-color", rgb(tokens["color-media-surface"]));
  await page.goto("/#/home");
});
