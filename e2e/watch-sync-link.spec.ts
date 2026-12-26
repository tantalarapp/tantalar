/**
 * Link account for Trakt and Simkl in a real browser. The watch sync API and
 * the approval pages are mocked: no request reaches either service.
 */
import { expect, type Page } from "@playwright/test";
import { signIn, test } from "./helpers.js";

const LINKS = { trakt: "https://auth.trakt.tv/activate/AB12CD34", simkl: "https://simkl.com/pin?user_code=BDWP-HQPK" };
const shots = process.env.TANTALAR_LINK_SHOTS;

type Provider = Record<string, unknown> & { id: string };
const provider = (id: "trakt" | "simkl", patch: Record<string, unknown> = {}): Provider => ({
  id, name: id === "trakt" ? "Trakt" : "Simkl", configured: true, connected: false, account: null,
  connectedAt: null, needsReconnect: false, syncing: false, pairing: null, lastSync: null, ...patch,
});
const expiresAt = "2030-01-01T18:00:00.000Z";

async function openProfile(page: Page, state: { providers: Provider[]; approved?: boolean; codeOnly?: boolean }, scheme: "dark" | "light" = "dark") {
  await page.route("**/api/v1/users/*/ui-preferences", (route) => route.fulfill({ json: { preferences: { colorScheme: scheme } } }));
  await page.route("**/api/v1/watch-sync**", (route) => route.fulfill({ json: { providers: state.providers } }));
  await page.route("**/api/v1/watch-sync/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const [, id, action] = /watch-sync\/(\w+)\/?(.*)$/.exec(path)!;
    const set = (patch: Record<string, unknown>) => { state.providers = state.providers.map((item) => item.id === id ? { ...item, ...patch } : item); };
    if (action === "pair" && route.request().method() === "POST") {
      set({ pairing: id === "simkl"
        ? { userCode: "BDWP-HQPK", verificationUrl: "https://simkl.com/pin", verificationUrlComplete: LINKS.simkl, expiresAt, intervalSeconds: 2 }
        : { userCode: "AB12CD34", verificationUrl: "https://auth.trakt.tv/activate", ...(state.codeOnly ? {} : { verificationUrlComplete: LINKS.trakt }), expiresAt, intervalSeconds: 2 } });
    }
    if (action === "pair/check") {
      if (state.approved) set({ pairing: null, connected: true, account: "film-fan" });
      return route.fulfill({ json: { state: state.approved ? "connected" : "pending", providers: state.providers } });
    }
    return route.fulfill({ json: { providers: state.providers } });
  });
  await signIn(page);
  await page.getByRole("button", { name: /Edit profile for/ }).click();
  await expect(page.getByTestId("watch-sync-simkl")).toBeVisible();
}

test("one click opens the Trakt approval page and the panel finishes by itself", async ({ page, context }) => {
  const state = { providers: [provider("trakt"), provider("simkl")], approved: false };
  let referer: string | undefined;
  await context.route(`${new URL(LINKS.trakt).origin}/**`, (route) => {
    referer = route.request().headers().referer;
    return route.fulfill({ contentType: "text/html", body: "<title>Approval</title><h1>Approve Tantalar</h1>" });
  });
  await openProfile(page, state);
  const opened = context.waitForEvent("page");
  await page.getByRole("button", { name: "Link account: Trakt" }).click();
  const approval = await opened;
  await approval.waitForURL(LINKS.trakt);
  expect(await approval.evaluate(() => window.opener)).toBeNull();
  expect(referer).toBeUndefined();
  expect(await approval.evaluate(() => document.referrer)).toBe("");
  await expect(page.getByText("Approve Tantalar on Trakt. The page must show this code")).toBeVisible();
  state.approved = true;
  await approval.close();
  await expect(page.getByText("Linked as film-fan")).toBeVisible();
  expect(context.pages()).toHaveLength(1);
});

test("a code without a prefilled link stays in view, then copies on the way to the activation page", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await context.route("https://auth.trakt.tv/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>Trakt</title>" }));
  await openProfile(page, { providers: [provider("trakt"), provider("simkl")], codeOnly: true });
  await page.getByRole("button", { name: "Link account: Trakt" }).click();
  const approve = page.getByRole("link", { name: "Copy code and open Trakt" });
  await expect(approve).toBeFocused();
  await expect.poll(() => context.pages().length).toBe(1);
  const opened = context.waitForEvent("page");
  await page.keyboard.press("Enter");
  const activation = await opened;
  await activation.waitForURL("https://auth.trakt.tv/activate");
  await page.bringToFront();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("AB12CD34");
});

test("the panel fits in every state (dark, mobile)", async ({ page }) => {
  const state: { providers: Provider[] } = { providers: [] };
  const states: Record<string, Provider[]> = {
    ready: [provider("trakt"), provider("simkl")],
    approving: [
      provider("trakt", { pairing: { userCode: "AB12CD34", verificationUrl: "https://auth.trakt.tv/activate", verificationUrlComplete: LINKS.trakt, expiresAt, intervalSeconds: 600 } }),
      provider("simkl", { pairing: { userCode: "BDWP-HQPK", verificationUrl: "https://simkl.com/pin", verificationUrlComplete: LINKS.simkl, expiresAt, intervalSeconds: 600 } }),
    ],
    linked: [
      provider("trakt", { connected: true, account: "film-fan", lastSync: { finishedAt: "2026-12-24T17:00:00.000Z", outcome: "complete", imported: 12, exported: 3, inSync: 240, keptUnwatched: 1, skipped: 2, notFound: 0, notInLibrary: 31, failed: 0 } }),
      provider("simkl", { connected: true, needsReconnect: true }),
    ],
    unavailable: [provider("trakt", { configured: false }), provider("simkl", { configured: false, connected: true, account: "film-fan" })],
  };
  state.providers = states.ready!;
  await openProfile(page, state, "dark");
  await page.setViewportSize({ width: 375, height: 812 });
  for (const [name, providers] of Object.entries(states)) {
    state.providers = providers;
    await page.reload();
    const panel = page.locator(".tantalar-profile-section", { has: page.getByTestId("watch-sync-trakt") });
    await expect(panel).toBeVisible();
    expect(await panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    if (shots) await panel.screenshot({ path: `${shots}/watch-sync-${name}-dark-mobile.png`, animations: "disabled" });
  }
});
