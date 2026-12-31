/**
 * Control → System → Jellyfin clients and Emby clients. Both
 * pages use one view. The e2e server has no listener for apps, so the settings API is fulfilled by the test; the card,
 * its states, the revoke flow and the layout at both widths are real.
 */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const SCREENSHOTS = process.env.TANTALAR_SCREENSHOT_DIR ?? "test-results/jellyfin-settings";

const device = (id: string, username: string, deviceName: string, client: string, version: string, lastSeenAt: string, revokedAt: string | null = null) => ({
  id, userId: `${username}-id`, username, deviceId: `${id}-device`, deviceName, client, clientVersion: version,
  createdAt: "2026-12-01T18:00:00.000Z", lastSeenAt, revokedAt, active: revokedAt === null,
});

const state = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  listening: true,
  address: "http://0.0.0.0:8096",
  host: "0.0.0.0",
  port: 8096,
  serverName: "Tantalar",
  reportedVersion: "12.4.0",
  serverId: "4f1c2b0a9d8e4c7b8a6f5e4d3c2b1a09",
  devices: [
    device("d1", "robin", "Living Room Apple TV", "Zuno", "2.4.1", "2026-12-13T19:42:00.000Z"),
    device("d2", "robin", "iPhone 16", "Infuse", "8.1", "2026-12-12T08:15:00.000Z"),
    device("d3", "sam", "Pixel 9", "Jellyfin Android", "2.6.2", "2026-12-11T21:03:00.000Z"),
    device("d4", "sam", "Old iPad", "Swiftfin", "1.3", "2026-10-02T10:00:00.000Z", "2026-11-20T09:00:00.000Z"),
  ],
  ...overrides,
});

const remote = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  publicUrl: "https://watch.media.example",
  lastRequestAt: null,
  ...overrides,
});

async function openJellyfin(page: Page) {
  await page.goto("/#/admin/system/jellyfin");
  await expect(page.getByRole("heading", { name: "Jellyfin clients", exact: true })).toBeVisible();
}

test("shows listener status and signs out a device", async ({ page }) => {
  let current = state();
  let revokeCalls = 0;
  await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ json: current }));
  await page.route("**/api/v1/system/jellyfin/devices/*/revoke", async (route) => {
    revokeCalls++;
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["x-csrf-token"]).toBeTruthy();
    current = { ...current, devices: current.devices.map((item) => item.id === "d1" ? { ...item, active: false, revokedAt: "2026-12-13T20:00:00.000Z" } : item) };
    await route.fulfill({ json: current });
  });
  await signIn(page);
  await openJellyfin(page);

  await expect(page.getByRole("heading", { name: "Connect a Jellyfin app" })).toBeVisible();
  await expect(page.getByTestId("jellyfin-state")).toHaveText("Listening on port 8096");
  // A wildcard bind shows the page host, or a placeholder when Control runs on this computer.
  await expect(page.getByTestId("jellyfin-address")).toHaveText(/^http:\/\/.+:8096$/);
  await expect(page.getByText("3 active · 1 revoked")).toBeVisible();
  await expect(page.getByTestId("jellyfin-device-d1")).toContainText("Living Room Apple TV");
  await expect(page.getByTestId("jellyfin-device-d4")).toContainText("Revoked");

  await page.getByRole("button", { name: "Revoke Living Room Apple TV for robin" }).click();
  await page.getByRole("dialog", { name: "Sign out Living Room Apple TV?" }).getByRole("button", { name: "Sign out app" }).click();
  await expect(page.getByText("2 active · 2 revoked")).toBeVisible();
  await expect(page.getByRole("button", { name: "Revoke Living Room Apple TV for robin" })).toHaveCount(0);
  expect(revokeCalls).toBe(1);

  // Cancelling the confirmation sends nothing.
  await page.getByRole("button", { name: "Revoke iPhone 16 for robin" }).click();
  await page.getByRole("dialog", { name: "Sign out iPhone 16?" }).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(revokeCalls).toBe(1);
});

test("reports a failed revoke and keeps the device active", async ({ page }) => {
  await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ json: state() }));
  await page.route("**/api/v1/system/jellyfin/devices/*/revoke", (route) => route.fulfill({ status: 500, json: { error: "database is locked" } }));
  await signIn(page);
  await openJellyfin(page);
  await page.getByRole("button", { name: "Revoke Pixel 9 for sam" }).click();
  const confirm = page.getByRole("dialog", { name: "Sign out Pixel 9?" });
  await confirm.getByRole("button", { name: "Sign out app" }).click();
  await expect(confirm.getByText(/Could not sign out Pixel 9/)).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Revoke Pixel 9 for sam" })).toBeEnabled();
});

test("explains the disabled listener and the empty device list", async ({ page }) => {
  await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ json: state({ enabled: false, listening: false, address: null, serverId: null, devices: [] }) }));
  await signIn(page);
  await openJellyfin(page);
  await expect(page.getByTestId("jellyfin-state")).toHaveText("Off");
  await expect(page.getByText(/set jellyfin\.enabled to true in tantalar\.yaml and restart Tantalar/)).toBeVisible();
  await expect(page.getByText("No devices have signed in yet.", { exact: false })).toBeVisible();
});

test("shows an error with retry when the API fails", async ({ page }) => {
  let fail = true;
  await page.route("**/api/v1/system/jellyfin", (route) => fail ? route.fulfill({ status: 500, json: { error: "listener status unavailable" } }) : route.fulfill({ json: state() }));
  await signIn(page);
  await page.goto("/#/admin/system/jellyfin");
  await expect(page.getByText("listener status unavailable")).toBeVisible();
  fail = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("jellyfin-state")).toBeVisible();
});

test("guides remote playback without claiming that remote devices can connect", async ({ page }) => {
  let current = state({ remote: remote() });
  await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ json: current }));
  await signIn(page);
  await openJellyfin(page);

  const panel = page.getByRole("region", { name: "Remote playback" });
  await expect(panel.getByTestId("jellyfin-remote-state")).toHaveText("No proxy requests");
  await expect(panel.getByTestId("jellyfin-remote-address")).toHaveText("https://watch.media.example");
  await expect(panel.getByTestId("jellyfin-remote-last-request")).toHaveText("None received");
  await expect(page.getByText("Local address", { exact: true })).toBeVisible();

  // Troubleshooting opens from the keyboard.
  const help = panel.getByRole("button", { name: "Show troubleshooting" });
  await help.focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("button", { name: "Hide troubleshooting" })).toHaveAttribute("aria-expanded", "true");
  for (const problem of ["Listener off", "No proxy requests", "Certificate error", "Network access denied"]) {
    await expect(panel.getByRole("term").filter({ hasText: problem })).toBeVisible();
  }
  await expect(panel).toContainText("Tantalar never asks for a Tailscale key.");

  // A received proxy request is reported, with what it does not prove.
  current = state({ remote: remote({ lastRequestAt: "2026-12-20T18:00:00.000Z" }) });
  await page.reload();
  await expect(panel.getByTestId("jellyfin-remote-state")).toHaveText("Proxy requests received");
  await expect(panel.getByTestId("jellyfin-remote-last-request")).toHaveText(/^Last request /);
  await expect(panel).toContainText("does not prove that a device outside your network can connect");
  await expect(panel).toContainText("can sign in again");
});

test("keeps local setup unchanged when remote playback is off or not reported", async ({ page }) => {
  let current: Record<string, unknown> = state({ remote: remote({ enabled: false, publicUrl: null }) });
  await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ json: current }));
  await signIn(page);
  await openJellyfin(page);
  const panel = page.getByRole("region", { name: "Remote playback" });
  await expect(panel.getByTestId("jellyfin-remote-state")).toHaveText("Off");
  await expect(panel).toContainText("with remote playback still off");
  await expect(panel).toContainText("docs/guides/private-playback.md");
  await expect(panel.getByRole("link", { name: "Tantalar repository on GitHub" })).toHaveAttribute("href", "https://github.com/tantalarapp/tantalar");
  await expect(panel.getByRole("button", { name: "Copy HTTPS address" })).toHaveCount(0);
  await expect(page.getByText("Server address", { exact: true })).toBeVisible();
  await expect(page.getByTestId("jellyfin-address")).toHaveText(/^http:\/\/.+:8096$/);

  // An older server sends no remote field: the panel stays away.
  current = state();
  await page.reload();
  await expect(page.getByTestId("jellyfin-state")).toHaveText("Listening on port 8096");
  await expect(page.getByRole("heading", { name: "Remote playback" })).toHaveCount(0);
});

test("never shows fields that the page does not need", async ({ page }) => {
  const secret = "tt-synthetic-device-token-7f3a";
  const json = state({
    remote: { ...remote({ lastRequestAt: "2026-12-20T18:00:00.000Z" }), proxies: [{ address: "172.30.9.41" }], authKey: secret },
    devices: [{ ...device("d1", "alex", "Living Room Apple TV", "Zuno", "2.4.1", "2026-12-13T19:42:00.000Z"), accessToken: secret }],
  });
  await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ json }));
  await signIn(page);
  await openJellyfin(page);
  await page.getByRole("button", { name: "Show troubleshooting" }).click();
  await page.getByRole("button", { name: "View technical details" }).click();
  const text = await page.locator("body").innerText();
  expect(text).not.toContain(secret);
  expect(text).not.toContain("172.30.9.41");
});

test("refuses the page to a non-administrator", async ({ page }) => {
  await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ status: 403, json: { error: "admin only" } }));
  await signIn(page);
  await page.goto("/#/admin/system/jellyfin");
  await expect(page.getByRole("alert").filter({ hasText: "Admin access required" })).toBeVisible();
  await expect(page.getByTestId("jellyfin-remote")).toHaveCount(0);
});

for (const [name, portSetting] of [
  ["docker", { scope: "address", port: 8097, restartRequired: false }],
  ["restart", { scope: "listener", port: 8200, restartRequired: true }],
] as const) {
  test(`fits the port field at both widths (${name})`, async ({ page }) => {
    await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ json: state({ host: "192.168.1.20", portSetting }) }));
    await page.route("**/api/v1/system/jellyfin/port", (route) => route.fulfill({ status: 409, json: { error: "Port 8300 is already in use on this server." } }));
    await signIn(page);
    await openJellyfin(page);
    await expect(page.getByTestId("jellyfin-address")).toHaveText(name === "docker" ? "http://192.168.1.20:8097" : "http://192.168.1.20:8096");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: `${SCREENSHOTS}/jellyfin-port-${name}-${width}.png`, animations: "disabled" });
    }
    await page.getByLabel("Port for apps").fill("8300");
    await page.getByRole("button", { name: "Save port" }).click();
    await expect(page.getByText("Port 8300 is already in use on this server.")).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOTS}/jellyfin-port-${name}-error-390.png`, animations: "disabled" });
  });
}

test("fits desktop and mobile in dark theme", async ({ page }) => {
  await page.route("**/api/v1/users/*/ui-preferences", (route) => route.fulfill({ json: { preferences: { colorScheme: "dark", tokenOverrides: {} } } }));
  await page.route("**/api/v1/system/jellyfin", (route) => route.fulfill({ json: state({ remote: remote({ lastRequestAt: "2026-12-20T18:00:00.000Z" }) }) }));
  await signIn(page);
  await openJellyfin(page);
  await page.getByRole("button", { name: "Show troubleshooting" }).click();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `${SCREENSHOTS}/jellyfin-settings-dark-${width}.png`, fullPage: true, animations: "disabled" });
  }
});

test("has a page of its own for Emby apps, at both widths", async ({ page }) => {
  const revoked: string[] = [];
  let current = state({ port: 8097, address: "http://0.0.0.0:8097", reportedVersion: "4.10.3.0",
    portSetting: { scope: "listener", port: 8097, restartRequired: false },
    devices: [device("e1", "robin", "Pixel 9", "Emby for Android", "3.5.29", "2026-12-24T19:42:00.000Z")] });
  await page.route("**/api/v1/system/emby", (route) => route.fulfill({ json: current }));
  await page.route("**/api/v1/system/emby/port", async (route) => {
    current = { ...current, portSetting: { scope: "listener", port: route.request().postDataJSON().port, restartRequired: true } };
    await route.fulfill({ json: current });
  });
  await page.route("**/api/v1/system/emby/devices/*/revoke", async (route) => {
    revoked.push(new URL(route.request().url()).pathname);
    current = { ...current, devices: [{ ...current.devices[0]!, active: false, revokedAt: "2026-12-24T20:00:00.000Z" }] };
    await route.fulfill({ json: current });
  });
  await signIn(page);
  await page.goto("/#/admin/system/emby");
  await expect(page.getByRole("heading", { name: "Emby clients", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Connect an Emby app" })).toBeVisible();
  await expect(page.getByTestId("emby-state")).toHaveText("Listening on port 8097");
  await expect(page.getByTestId("emby-app-note")).toContainText("Emby sells both");

  await page.getByLabel("Port for apps").fill("8196");
  await page.getByRole("button", { name: "Save port" }).click();
  await expect(page.getByText(/Port 8196 is saved\. Restart Tantalar/)).toBeVisible();

  await page.getByRole("button", { name: "Revoke Pixel 9 for robin" }).click();
  await page.getByRole("dialog", { name: "Sign out Pixel 9?" }).getByRole("button", { name: "Sign out app" }).click();
  await expect(page.getByText("0 active · 1 revoked")).toBeVisible();
  expect(revoked).toEqual(["/api/v1/system/emby/devices/e1/revoke"]);

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `${SCREENSHOTS}/emby-settings-${width}.png`, fullPage: true, animations: "disabled" });
  }
});
