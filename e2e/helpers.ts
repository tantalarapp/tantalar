/** Shared sign-in helper for e2e specs. */
import { expect, test } from "@playwright/test";

const USER = "admin";
const PASS = "password-admin-1";

/** Sign in through the UI and open Media Home explicitly. */
export async function signIn(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/#/home");
  await page.getByLabel("Username").fill(USER);
  await page.getByLabel("Password").fill(PASS);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByTestId("home-page")).toBeVisible();
}

/** Set Colour mode on the Appearance page in Control. An account with another theme gets a question first. */
export async function chooseScheme(page: import("@playwright/test").Page, scheme: "light" | "dark"): Promise<void> {
  await page.getByTestId("scheme-select").selectOption(scheme);
  const confirm = page.getByRole("button", { name: `Use ${scheme === "light" ? "Light" : "Dark"}`, exact: true });
  await expect(confirm.or(page.locator(`html[data-mantine-color-scheme="${scheme}"]`)).first()).toBeVisible();
  if (await confirm.isVisible()) await confirm.click();
}

export { test };

/**
 * Safely fill a text input rendered inside the admin page.
 *
 * Playwright's fill() and keyboard.type() hang (CDP insertText/keyDown
 * timeout) on Mantine inputs rendered inside the admin page — rawKeyDown
 * works but the compositor pipeline blocks text-insertion CDP calls.
 * Raw DOM inputs and the sign-in page are unaffected.
 *
 * This helper focuses the element, then sets the HTMLInputElement value
 * via the native setter and dispatches an `input` event so React controlled
 * inputs pick up the change.
 */
export async function fillSafely(
  locator: import("@playwright/test").Locator,
  value: string,
): Promise<void> {
  await locator.focus({ timeout: 10_000 });
  await locator.evaluate(
    (el, v) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    value,
  );
}

/**
 * The size of the area that a finger can hit. It probes the page at the edges of a square of 44 px around the
 * centre, so an area that another control covers does not count.
 */
export async function small(controls: import("@playwright/test").Locator): Promise<string[]> {
  await expect(controls.first()).toBeVisible();
  const found: string[] = [];
  for (const control of await controls.all()) {
    if (!await control.isVisible()) continue;
    const fault = await control.evaluate((node, target) => {
      node.scrollIntoView({ block: "center", inline: "center" });
      const box = node.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2, reach = target / 2 - 1;
      const missed = [[0, -reach], [0, reach], [-reach, 0], [reach, 0]].filter(([dx, dy]) => {
        const hit = document.elementFromPoint(x + dx!, y + dy!);
        return !hit || !(node === hit || node.contains(hit));
      });
      return missed.length ? `${node.getAttribute("aria-label") || node.textContent} (${Math.round(box.width)} x ${Math.round(box.height)}, missed ${missed.join(" / ")})` : null;
    }, 44);
    if (fault) found.push(fault);
  }
  return found;
}
