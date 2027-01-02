/** News servers use the same list and editor as indexers. Each test saves pictures in its output folder. */
import { expect } from "@playwright/test";
import { chooseScheme, signIn, test } from "./helpers";

const server = (id: string, name: string, priority: number, more: object = {}) => ({
  id, name, host: `${id}.news.example.invalid`, port: 563, tls: "implicit", username: "reader", priority, connections: 8, hasPassword: true, passwordSource: "stored", ...more,
});

for (const scheme of ["dark", "light"] as const) for (const width of [390, 1440]) {
  test(`news servers list, row test and editor at ${width}px (${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/v1/plugins", route => route.fulfill({ json: { plugins: [{ manifest: { id: "dev.tantalar.plugin.usenet-native", version: "0.1.0", provides: [] }, state: "healthy", restartCount: 0 }] } }));
    await page.route(url => url.pathname === "/api/v1/acquisition/usenet", route => route.fulfill({ json: {
      ready: true, downloadRoots: ["/srv/downloads/usenet"], limitations: { starttls: false, par2: true, archives: true },
      servers: [server("primary", "Primary", 0), server("backup", "Backup server with a long name for a narrow page", 1, { connections: 20, passwordSource: "environment" }), server("fill", "Fill", 2, { hasPassword: false })],
    } }));
    let works = true;
    await page.route("**/api/v1/acquisition/usenet/test", route => works
      ? route.fulfill({ json: { ok: true, server: {} } })
      : route.fulfill({ status: 502, json: { error: "NNTP authentication failed (481): access rejected" } }));
    await signIn(page);
    await page.goto("/#/admin/system/appearance");
    await chooseScheme(page, scheme);
    await page.goto("/#/admin/acquisition/usenet");
    const shot = (name: string, fullPage = true) => page.screenshot({ path: test.info().outputPath(`${name}-${width}-${scheme}.png`), animations: "disabled", fullPage });
    const grid = page.getByTestId("usenet-servers-grid");
    await expect(grid.getByTestId(/^usenet-server-/)).toHaveCount(3);
    await shot("list");

    const row = page.getByTestId("usenet-server-primary");
    const before = (await row.boundingBox())!;
    await row.getByRole("button", { name: "Test Primary" }).click();
    await expect(row.getByText("Connected to primary.news.example.invalid:563.")).toBeInViewport({ ratio: 1 });
    expect((await row.boundingBox())!.width).toBe(before.width);
    works = false;
    await page.getByTestId("usenet-server-backup").getByRole("button", { name: /^Test/ }).click();
    await expect(grid.getByRole("alert")).toContainText("did not accept the sign-in");
    await expect(grid.getByText(/^Connected to/)).toHaveCount(0);
    await shot("tested");

    for (const layout of ["Details", "Two columns", "Small tiles"]) {
      await grid.getByRole("button", { name: `${layout} layout` }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), layout).toBe(true);
      await shot(layout.toLowerCase().replaceAll(" ", "-"));
    }
    await grid.getByRole("button", { name: "List layout" }).click();

    await page.getByRole("button", { name: "Edit Primary" }).click();
    const pane = page.getByRole("dialog", { name: "Edit Primary" });
    await pane.getByRole("button", { name: "Test connection" }).click();
    await expect(pane.getByText(/did not accept the sign-in/)).toBeInViewport({ ratio: 1 });
    await shot("edit", false);
    await pane.getByLabel("Username").fill("reader2");
    await expect(pane.getByText(/did not accept the sign-in/)).toHaveCount(0);
    await pane.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Add server" }).click();
    await expect(page.getByRole("dialog", { name: "Add news server" }).getByRole("button", { name: "Test connection" })).toBeVisible();
    await shot("add", false);
  });
}
