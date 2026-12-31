import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

const titles = {
  short: "Tide",
  long: "The Extraordinarily Long Voyage of the Northern Lighthouse Keeper and Their Daughter",
};
const art = (width: number, height: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#23506a"/><circle cx="70%" cy="40%" r="${height / 5}" fill="#e8b04a"/></svg>`;

for (const [length, title] of Object.entries(titles)) {
  for (const width of [320, 390, 640, 768, 1024, 1440]) {
    for (const scheme of ["dark", "light"] as const) {
      test(`header of a ${length} title: ${scheme} ${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 1000 });
        const item = { id: "voyage", kind: "series", title, year: 1994, monitored: true, destinationLibraryId: "main", qualityProfile: "hd", fileQualities: ["1080p"], videoCodecs: ["hevc"], artworkUrl: "/header-poster.svg", backdropUrl: "/header-backdrop.svg", episodeCount: 0 };
        await page.route("**/header-poster.svg", route => route.fulfill({ contentType: "image/svg+xml", body: art(400, 600) }));
        await page.route("**/header-backdrop.svg", route => route.fulfill({ contentType: "image/svg+xml", body: art(1600, 900) }));
        await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme } } }));
        await page.route(url => url.pathname === "/api/v1/libraries", route => route.fulfill({ json: { libraries: [{ id: "main", name: "Restored documentaries and concert recordings", kind: "series", enabled: true }] } }));
        await page.route("**/api/v1/acquisition/managed/series/voyage/summary", route => route.fulfill({ json: { item, fileVersions: {} } }));
        await signIn(page);
        await page.goto("/#/admin/media/managed/series/voyage");
        const header = page.locator(".manage-hero");
        await expect(header.getByText("Saves to Restored documentaries")).toBeVisible();
        await header.screenshot({ path: test.info().outputPath("header.png"), animations: "disabled" });
        await expect(header.getByText("unavailable")).toHaveCount(0);
        await expect(header.locator(".manage-hero__facts")).toHaveText("Series · 1994");

        const box = async (selector: string) => (await header.locator(selector).boundingBox())!;
        const poster = await box(".manage-hero__poster"), heading = await box(".manage-hero__title");
        const actions = await header.locator(".manage-hero__actions > *").evaluateAll(nodes => nodes.map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height }; }));
        expect(actions).toHaveLength(4);
        expect(heading.x).toBeGreaterThan(poster.x + poster.width);
        if (width <= 896) {
          const inner = await header.evaluate(node => { const style = getComputedStyle(node), { x, width } = node.getBoundingClientRect(); return { x: x + parseFloat(style.paddingLeft) + 1, width: width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 2 }; });
          expect(Math.abs(heading.y - poster.y)).toBeLessThan(2);
          const below = Math.max(poster.y + poster.height, heading.y + heading.height);
          for (const part of [await box(".manage-hero__facts"), await box(".manage-hero__tags"), (await header.getByText("Saves to").boundingBox())!, ...actions]) {
            expect(part.y).toBeGreaterThanOrEqual(below);
            expect(Math.abs(part.x - inner.x)).toBeLessThan(1);
            expect(Math.abs(part.width - inner.width)).toBeLessThan(1);
          }
          expect(new Set(actions.map(action => Math.round(action.height))).size).toBe(1);
        } else {
          for (const part of [await box(".manage-hero__facts"), actions[0]!]) expect(Math.abs(part.x - heading.x)).toBeLessThan(1);
          if (width === 1440) expect(actions[1]!.y).toBe(actions[0]!.y);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      });
    }
  }
}
