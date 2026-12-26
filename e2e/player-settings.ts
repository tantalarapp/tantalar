import { expect, type Page } from "@playwright/test";

export async function openPlayerSetting(page: Page, label: string) {
  const options = page.getByRole("menu", { name: `${label} options` });
  if (await options.count()) return options;
  // Subtitles have their own menu on the captions button.
  if (label === "Subtitles") {
    if (await page.getByRole("menu").count()) await page.keyboard.press("Escape");
    const button = page.getByRole("button", { name: "Subtitles", exact: true });
    await expect(button).toBeEnabled();
    await button.click();
    return options;
  }
  const back = page.getByRole("menuitem", { name: "Back to settings" });
  if (await back.count()) await back.click();
  else if (!await page.getByRole("menu", { name: "Playback settings" }).count())
    await page.getByRole("button", { name: "Settings", exact: true }).click();
  const row = page.getByRole("menuitem", { name: new RegExp(`^${label}:`) });
  await expect(row).not.toHaveAttribute("aria-disabled", "true");
  await row.click();
  return options;
}
export async function choosePlayerSetting(page: Page, label: string, value: string) {
  const menu = await openPlayerSetting(page, label);
  await menu.locator(`button[role="menuitemradio"][value="${value}"]`).click();
}
