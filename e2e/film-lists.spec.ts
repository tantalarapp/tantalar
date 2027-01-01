/**
 * Film lists in Control: one button in the page heading adds a list, with and without followed lists.
 * Every film list reply is a fixture. Each test saves pictures in its output folder.
 */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const VIEWS = [["dark", 1440], ["light", 1440], ["dark", 390], ["light", 390]] as const;
const GUIDANCE = "Follow IMDb or Trakt lists and RSS feeds. Preview films before adding them automatically.";

async function prepare(page: Page, scheme: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  const preferences = { colorScheme: scheme, tokenOverrides: {} };
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { saved: true, preferences } }));
  const lists: Record<string, unknown>[] = [];
  // A film list request that this fixture does not know fails, so no test reaches a real list.
  await page.route(url => url.pathname.startsWith("/api/v1/film-lists"), route => {
    const request = route.request();
    if (new URL(request.url()).pathname !== "/api/v1/film-lists") return route.abort();
    if (request.method() === "GET") return route.fulfill({ json: { lists, reviewQueue: [], runs: [] } });
    if (request.method() !== "POST") return route.abort();
    const at = "2026-12-01T10:00:00.000Z";
    const list = { ...request.postDataJSON(), id: `list-${lists.length + 1}`, createdAt: at, updatedAt: at, lastRunAt: null, nextRunAt: null, totalAdded: 0, lastError: null };
    lists.push(list);
    return route.fulfill({ json: { list } });
  });
  await signIn(page);
  await page.goto("/#/admin/acquisition/lists");
}

const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });

for (const [scheme, width] of VIEWS) {
  test(`one button adds the first film list: ${scheme} ${width}`, async ({ page }) => {
    await prepare(page, scheme, width);
    const add = page.getByRole("button", { name: "Add film list" });
    const guidance = page.getByText(GUIDANCE);
    await expect(page.getByTestId("film-lists-view")).toBeVisible();
    await picture(page, "empty");
    await expect(add).toHaveCount(1);
    await expect(guidance).toBeVisible();
    await expect(page.getByRole("heading", { name: "Followed lists" })).toHaveCount(0);
    const heading = (await page.getByRole("heading", { level: 1, name: "Film lists" }).boundingBox())!;
    expect(Math.abs((await guidance.boundingBox())!.x - heading.x)).toBeLessThan(1);
    const before = await add.boundingBox();

    await add.focus();
    await page.keyboard.press("Enter");
    const pane = page.getByTestId("film-list-pane");
    await pane.getByLabel("List name").fill("Weekend films");
    await pane.getByLabel("IMDb list ID or URL").fill("ls000000001");
    await picture(page, "editor");
    await pane.getByRole("button", { name: "Add film list" }).click();

    await expect(pane).toBeHidden();
    await expect(page.getByRole("list", { name: "Followed film lists" }).getByRole("heading", { name: "Weekend films" })).toBeVisible();
    await expect(guidance).toHaveCount(0);
    await expect(add).toHaveCount(1);
    // The page takes back the room of the closed editor with a short transition.
    await expect.poll(() => add.boundingBox()).toEqual(before);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await picture(page, "populated");
  });
}
