/** The shared account screen: Control and Media entry points, own password and other sessions. */
import { expect, type Browser, type Page } from "@playwright/test";
import { signIn, test } from "./helpers.js";

const OLD = "password-account-1";
const NEW = "password-account-2";

async function signInAs(page: Page, username: string, password: string) {
  await page.goto("/#/profile");
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function newPage(browser: Browser) {
  const context = await browser.newContext();
  return { context, page: await context.newPage() };
}

test("Control opens the account screen in place and returns to the same page", async ({ page }) => {
  await signIn(page);
  await page.goto("/#/admin/jobs?tab=runs");
  await page.evaluate(() => { document.body.style.minHeight = "3000px"; window.scrollTo(0, 600); });
  await page.getByRole("button", { name: /^Edit profile for / }).click();
  await expect(page).toHaveURL(/#\/admin\/account$/);
  await expect(page.getByRole("heading", { level: 1, name: "Your account" })).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator("html")).toHaveAttribute("data-surface", "control");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(/#\/admin\/jobs\?tab=runs$/);
});

test("a viewer changes their password and signs out other sessions", async ({ page, browser }) => {
  await signIn(page);
  const username = `account-${Date.now()}`;
  const created = await page.evaluate(async ([name, password]) => {
    const csrf = /tantalar_csrf=([^;]+)/.exec(document.cookie)![1]!;
    return (await fetch("/api/v1/users", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": decodeURIComponent(csrf) },
      body: JSON.stringify({ username: name, password, role: "viewer" }),
    })).status;
  }, [username, OLD]);
  expect(created).toBeLessThan(300);

  const here = await newPage(browser);
  const other = await newPage(browser);
  try {
    for (const { page: target } of [here, other]) {
      await signInAs(target, username, OLD);
      await expect(target.getByTestId("profile-page")).toBeVisible();
    }
    await here.page.getByRole("button", { name: "Change password" }).click();
    const form = here.page.getByRole("form", { name: "Change password" });
    await expect(form.getByLabel("Current password")).toBeFocused();
    await form.getByLabel("Current password").fill("not-my-password");
    await form.getByLabel("New password", { exact: true }).fill(NEW);
    await form.getByLabel("Repeat new password").fill(NEW);
    await form.getByRole("button", { name: "Save password" }).click();
    await expect(form.getByText("That is not your current password")).toBeVisible();
    await expect(form.getByLabel("Current password")).toBeFocused();
    await form.getByLabel("Current password").fill(OLD);
    await form.getByLabel("Current password").press("Enter");
    await expect(here.page.getByText("Password changed. Your other devices were signed out")).toBeVisible();
    await expect(here.page.getByRole("button", { name: "Change password" })).toBeFocused();

    await other.page.reload();
    await expect(other.page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await signInAs(other.page, username, NEW);
    await expect(other.page.getByTestId("profile-page")).toBeVisible();

    await here.page.getByRole("button", { name: "Sign out others" }).click();
    await here.page.getByRole("dialog").getByRole("button", { name: "Sign out others" }).click();
    await expect(here.page.getByText("Your other devices were signed out", { exact: true })).toBeVisible();
    await other.page.reload();
    await expect(other.page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await here.page.reload();
    await expect(here.page.getByTestId("profile-page")).toBeVisible();
  } finally {
    await here.context.close();
    await other.context.close();
  }
});
