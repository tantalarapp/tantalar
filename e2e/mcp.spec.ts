import { expect, type Locator } from "@playwright/test";
import { fillSafely, signIn, test } from "./helpers";

async function clickButton(scope: Locator, name: string): Promise<void> {
  await scope.getByRole("button", { name, exact: true }).evaluate((button) => {
    (button as HTMLButtonElement).click();
  });
}

test("creates an MCP client key, verifies the protocol, and observes the audit call", async ({ page }) => {
  await signIn(page);
  await page.goto("/#/admin/integrations/mcp");
  const setup = page.getByTestId("mcp-settings");
  await expect(setup.getByRole("heading", { name: "MCP setup" })).toBeVisible({ timeout: 15_000 });
  await expect(setup.getByText("Server ready", { exact: false })).toBeVisible();
  await expect(setup.getByLabel("Port")).toBeHidden();

  await setup.getByRole("button", { name: "Show connection permissions", exact: true }).click();
  await expect(setup.getByLabel("events.read")).toBeChecked();
  await expect(setup.getByLabel("operations.read")).toBeChecked();
  await expect(setup.getByLabel("config.read")).toBeChecked();
  await fillSafely(setup.getByLabel("Key name"), `e2e-mcp-${Date.now()}`);

  const keyRequest = page.waitForRequest((request) =>
    request.method() === "POST" && new URL(request.url()).pathname === "/api/v1/api-keys",
  );
  await clickButton(setup, "Create read-only key");
  const requestBody = (await keyRequest).postDataJSON() as { scopes: string[] };
  expect(requestBody.scopes).toEqual(["events.read", "operations.read", "config.read"]);

  const secretBox = setup.getByTestId("apikey-secret-once");
  await expect(secretBox).toBeVisible({ timeout: 15_000 });
  const secret = (await secretBox.getByText(/^tantalar_/).textContent()) ?? "";
  expect(secret).toMatch(/^tantalar_/);
  await secretBox.getByRole("button", { name: "Done" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
  });
  await expect(secretBox).toHaveCount(0);

  await expect(setup.getByLabel("Client API key", { exact: true })).toHaveValue(secret);
  await clickButton(setup, "Run protocol test");
  const protocolResult = setup.getByTestId("mcp-test-result");
  await expect(protocolResult).toContainText("Protocol test passed", { timeout: 15_000 });
  await expect(protocolResult).toContainText("initialize: Passed");
  await expect(protocolResult).toContainText("ping: Passed");
  await expect(protocolResult).toContainText("tools/list: Passed");

  await page.setViewportSize({ width: 360, height: 800 });
  await expect.poll(() => page.locator("main").evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft))).toBeLessThan(48);
  await expect(setup.getByRole("button", { name: "Copy configuration with key" })).toBeEnabled();
  await page.screenshot({ path: "../artifacts/mcp-setup-narrow.png", fullPage: true });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: "../artifacts/mcp-setup-desktop.png", fullPage: true });

  await clickButton(setup, "Open MCP Audit");
  await expect(page).toHaveURL(/#\/admin\/audit\/mcp$/);
  const audit = page.getByTestId("audit-view");
  await expect(audit).toBeVisible({ timeout: 15_000 });
  await expect(audit).toContainText("dev.tantalar.event.mcp.call", { timeout: 15_000 });
  await expect(audit).toContainText("dev.tantalar.plugin.mcp");
});

test("rotates a saved key: both keys work until the original is revoked, and the history stays", async ({ page }) => {
  await signIn(page);
  await page.goto("/#/admin/integrations/mcp");
  const setup = page.getByTestId("mcp-settings");
  const name = `e2e-rotate-${Date.now()}`;
  const created = await page.evaluate(async (keyName) => {
    const csrf = /tantalar_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
    const response = await fetch("/api/v1/api-keys", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": decodeURIComponent(csrf) },
      body: JSON.stringify({ name: keyName, scopes: ["events.read", "queue.read"], expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString() }),
    });
    return await response.json() as { key: { id: string; expiresAt: string }; secret: string };
  }, name);
  const statusOf = async (secret: string) => (await page.request.fetch("/api/v1/events?limit=1", { headers: { authorization: `Bearer ${secret}`, cookie: "" } })).status();
  await page.reload();

  // The saved key shows without a click.
  await setup.getByRole("button", { name: `Rotate ${name}` }).click({ timeout: 15_000 });
  await setup.getByRole("button", { name: "Create replacement" }).click();
  const replacement = (await setup.getByTestId("replacement-secret").textContent()) ?? "";
  expect(replacement).toMatch(/^tantalar_/);
  await setup.getByRole("button", { name: "Test replacement" }).click();
  await expect(setup.getByText("This key connects to the MCP server.")).toBeVisible({ timeout: 15_000 });
  expect(await statusOf(created.secret)).toBe(200);
  expect(await statusOf(replacement)).toBe(200);

  await setup.getByLabel(/The replacement is installed/).check();
  await setup.getByRole("button", { name: "Revoke original key" }).click();
  await expect(setup.getByTestId("replacement-secret")).toHaveCount(0);
  expect(await statusOf(created.secret)).toBe(401);
  expect(await statusOf(replacement)).toBe(200);

  const { keys } = await (await page.request.get("/api/v1/api-keys")).json() as { keys: Array<{ id: string; name: string; scopes: string[]; expiresAt: string | null; revokedAt: string | null }> };
  const pair = keys.filter((key) => key.name === name);
  expect(pair).toHaveLength(2);
  expect(pair.find((key) => key.id === created.key.id)?.revokedAt).not.toBeNull();
  expect(pair.find((key) => key.id !== created.key.id)).toMatchObject({ scopes: ["events.read", "queue.read"], expiresAt: created.key.expiresAt, revokedAt: null });
  const { entries } = await (await page.request.get("/api/v1/system/audit")).json() as { entries: Array<{ action: string; targetId: string }> };
  const history = entries.filter((entry) => pair.some((key) => key.id === entry.targetId)).map((entry) => entry.action).sort();
  expect(history).toEqual(["apikey.created", "apikey.created", "apikey.revoked"]);

  // The page dropped the new value. A pasted value must belong to the selected key: the revoked one fails, and so does another active key.
  await expect(setup.getByLabel("Client API key", { exact: true })).toHaveValue("");
  await setup.getByRole("button", { name: `Test ${name}` }).click();
  await setup.getByLabel("Key value").fill(created.secret);
  await setup.getByRole("button", { name: "Run test" }).click();
  await expect(setup.getByText(/The server rejected the API key/)).toBeVisible({ timeout: 15_000 });
  const other = setup.getByRole("listitem").filter({ hasNotText: name }).getByRole("button", { name: /^Test / }).first();
  await other.click();
  await setup.getByLabel("Key value").fill(replacement);
  await setup.getByRole("button", { name: "Run test" }).click();
  await expect(setup.getByText(/This value belongs to a different API key/)).toBeVisible({ timeout: 15_000 });
});
