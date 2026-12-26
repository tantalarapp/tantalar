import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

test("Torrent settings enable internet downloads by default, allow toggling off, and fit a mobile viewport", async ({ page }) => {
  let internetEnabled = true;

  await page.route("**/api/v1/users/*/ui-preferences", async (route) => {
    await route.fulfill({ json: { preferences: { colorScheme: "dark" }, saved: true } });
  });

  await page.route("**/api/v1/plugins", async (route) => {
    await route.fulfill({
      json: {
        plugins: [{
          manifest: {
            id: "dev.tantalar.plugin.torrent-native",
            version: "0.1.0",
            provides: ["dev.tantalar.capability.download-client", "dev.tantalar.capability.torrent.engine"],
          },
          state: "healthy",
          restartCount: 0,
        }],
      },
    });
  });

  await page.route("**/api/v1/acquisition/torrent", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { internetDownloadsEnabled?: boolean };
      if (typeof body.internetDownloadsEnabled === "boolean") {
        internetEnabled = body.internetDownloadsEnabled;
      }
    }
    await route.fulfill({
      json: {
        ready: internetEnabled,
        engine: "webtorrent",
        trackerMode: internetEnabled ? "public" : "disabled",
        internetDownloadsEnabled: internetEnabled,
        dhtEnabled: internetEnabled,
        pexEnabled: internetEnabled,
        publicDiscoveryEnabled: internetEnabled,
        downloadRootsConfigured: 1,
        downloadRoots: ["/srv/tantalar/downloads/torrent"],
        activeJobs: 0,
        limitations: [],
        vpn: { protected: false, allowDispatch: true, health: null, profileId: null },
      },
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.goto("/#/admin/acquisition/torrent");

  const toggle = page.getByRole("switch", { name: "Allow internet downloads" });
  await expect(toggle).toBeVisible();
  await expect(toggle).toBeChecked();
  await expect(page.getByText("Direct internet connection")).toBeVisible();

  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByText("Direct internet connection")).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(page.getByText("Direct internet connection")).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("Direct internet connection")).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
