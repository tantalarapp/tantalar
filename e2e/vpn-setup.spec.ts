import { expect } from "@playwright/test";
import { signIn, test } from "./helpers";

test("connects a WireGuard profile in two actions, reports protection, and confirms direct access", async ({ page }) => {
  const ids = ["dev.tantalar.plugin.torrent-native", "dev.tantalar.plugin.usenet-native"];
  let configured = false;
  let disconnected = false;
  const state = () => ({
    host: { platform: "linux", tools: { wg: true, ip: true, nft: true, setpriv: true }, tunDevice: false, netAdmin: true, sysAdmin: true, supported: true, missing: [], checkedAt: new Date().toISOString() },
    lifecycleControlReady: true, enforcementReady: true, openvpnApplySupported: false,
    profiles: configured ? [{ profileId: "fixture", protocol: "wireguard", endpointHost: "nl-ams.vpn.example" }] : [],
    bindings: [],
    clients: ids.map((clientId, index) => ({ clientId, profileId: configured && !(disconnected && index === 0) ? "fixture" : null, health: configured ? "healthy" : null, allowDispatch: true })),
    checkedAt: new Date().toISOString(),
  });
  await page.route("**/api/v1/plugins", route => route.fulfill({ json: { plugins: ["vpn-manager", "torrent-native", "usenet-native"].map(name => ({ manifest: { id: `dev.tantalar.plugin.${name}`, version: "0.1.0", provides: [], requires: [], subscriptions: [] }, state: "healthy" })) } }));
  await page.route("**/api/v1/acquisition/vpn", async route => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      expect(body.clientIds).toEqual(ids);
      expect(body.configText).toContain("[Interface]");
      configured = true;
    }
    await route.fulfill({ json: state() });
  });
  await page.route("**/api/v1/acquisition/vpn/protect", async route => {
    expect(route.request().postDataJSON()).toEqual({ clientId: ids[0] });
    disconnected = false;
    await route.fulfill({ json: state() });
  });
  await page.route("**/api/v1/acquisition/vpn/disconnect", async route => {
    expect(route.request().postDataJSON()).toEqual({ clientId: ids[0], confirmDirect: true });
    disconnected = true;
    await route.fulfill({ json: state() });
  });
  await signIn(page);
  await page.goto("/#/admin/acquisition/vpn");
  await expect(page.getByRole("heading", { name: "Connect your VPN" })).toBeVisible();
  // Action 1: choose the provider file. Action 2: connect. Both enabled clients are selected by default.
  await page.locator('input[type="file"]').setInputFiles({ name: "provider.conf", mimeType: "text/plain", buffer: Buffer.from("[Interface]\n# UI fixture; the Linux proof uses a real generated WireGuard profile.\n") });
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Download protection" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Preview saved profile" })).toBeVisible();
  // The state is a tag, so product text styles must not change its weight.
  await expect(page.locator(".tantalar-vpn .tantalar-metadata-tag")).toHaveCSS("font-weight", "600");
  await page.locator(".tantalar-vpn").screenshot({ path: test.info().outputPath("vpn-state.png") });
  const torrent = page.getByRole("region", { name: "Native Torrent connection" });
  const usenet = page.getByRole("region", { name: "Native Usenet connection" });
  const torrentSwitch = torrent.getByRole("switch", { name: "Native Torrent VPN" });
  await expect(torrentSwitch).toBeChecked();
  await expect(usenet.getByRole("switch", { name: "Native Usenet VPN" })).toBeChecked();
  await torrentSwitch.click({ force: true });
  expect(disconnected).toBe(false);
  await torrent.getByRole("button", { name: "Confirm direct connection" }).click();
  await expect(torrentSwitch).not.toBeChecked();
  await expect(torrent.getByText("Off. Uses the server's direct network", { exact: true })).toBeVisible();
  await expect(usenet.getByRole("switch", { name: "Native Usenet VPN" })).toBeChecked();
  await torrentSwitch.click({ force: true });
  await expect(torrentSwitch).toBeChecked();
  await expect(torrent.getByText("Downloads go through the VPN", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect.poll(() => page.locator("main").evaluate(element => parseFloat(getComputedStyle(element).paddingLeft))).toBeLessThan(48);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
