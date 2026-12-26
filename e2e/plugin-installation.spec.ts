import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

test("imports, previews, installs and uninstalls a local plugin across widths", async ({ page }) => {
  const id = "org.example.plugin.demo";
  const manifest = { id, name: "Demo plugin", version: "1.0.0", provides: ["org.example.capability.demo"] };
  let installed = false;
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: "dark", tokenOverrides: {} } } }));
  await page.route(url => url.pathname === "/api/v1/plugins", route => route.fulfill({ json: { plugins: installed ? [{ manifest, state: "healthy", restartCount: 0, builtIn: false, installed: { tier: "unlisted", digest: "a".repeat(64), enabled: true } }] : [] } }));
  await page.route("**/api/v1/plugins/uploads", route => {
    expect(route.request().headers()["content-type"]).toBe("application/octet-stream");
    return route.fulfill({ json: { manifest, tier: "unlisted", digest: "a".repeat(64), fileCount: 2, unpackedSize: 200, provides: manifest.provides, requires: [], facts: { nativeAddonPaths: [], executablePaths: [] }, token: "b".repeat(64), expiresAt: "2099-01-01T00:00:00.000Z", current: null, tierChanged: false } });
  });
  await page.route("**/api/v1/plugins/install", route => {
    expect(route.request().postDataJSON()).toEqual({ token: "b".repeat(64), acknowledgeUnlisted: true }); installed = true;
    return route.fulfill({ json: { plugin: { version: "1.0.0", tier: "unlisted", enabled: true } } });
  });
  await page.route(`**/api/v1/plugins/${id}/detail`, route => route.fulfill({ json: { manifest, state: "healthy", restartCount: 0, requiredBy: [], serviceImpact: null } }));
  await page.route(`**/api/v1/plugins/${id}/actions`, route => {
    expect(route.request().postDataJSON()).toEqual({ action: "uninstall", confirmed: true }); installed = false;
    return route.fulfill({ json: { removed: true } });
  });
  await signIn(page);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/#/admin/extensions"); await page.reload();
    await page.getByRole("button", { name: "Import plugin", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Import plugin" });
    await dialog.locator('input[type="file"]').setInputFiles({ name: "demo.tpk", mimeType: "application/gzip", buffer: Buffer.from("mock local archive") });
    await dialog.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(dialog.getByText("Unlisted", { exact: true })).toBeVisible();
    await expect(dialog.getByText("This plugin gets the same access as Tantalar. Install it only if you trust its author.")).toBeVisible();
    const install = dialog.getByRole("button", { name: "Install", exact: true }); await expect(install).toBeDisabled();
    await dialog.getByRole("checkbox").focus(); await expect(dialog.getByRole("checkbox")).toBeFocused(); await page.keyboard.press("Space"); await expect(install).toBeEnabled();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath(`import-${width}.png`), animations: "disabled" });
    await install.click(); await expect(dialog).not.toBeVisible();
    await page.getByRole("button", { name: "More actions for Demo plugin" }).click();
    await page.getByRole("menuitem", { name: "Uninstall" }).click();
    await page.getByRole("button", { name: "Confirm uninstall", exact: true }).click();
    await expect(page.getByTestId(`plugin-${id}`)).toHaveCount(0);
  }
});
