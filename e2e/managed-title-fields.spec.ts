import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

for (const kind of ["movie", "series"] as const) {
  for (const width of [390, 1440]) {
    for (const scheme of ["dark", "light"] as const) {
      test(`monitoring fields line up and save a codec choice: ${kind} ${scheme} ${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 1000 });
        const profile = (name: string, preferredVideoCodec?: string) => ({ name, preferredQualities: ["1080p"], cutoff: "1080p", upgradeAllowed: true, preferProperRepack: true, preferredVideoCodec });
        let item: Record<string, unknown> = { id: "observatory", kind, title: "The Last Observatory", year: 2026, monitored: true, monitorMode: "all", destinationLibraryId: "main", qualityProfile: "hd", minimumAvailability: "released" };
        const updates: Array<Record<string, unknown>> = [];
        await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme } } }));
        await page.route("**/api/v1/quality", route => route.fulfill({ json: { profiles: [profile("any"), profile("hd", "hevc"), profile("uhd", "h264")], sizes: { movie: {}, series: {} }, recycleBinDays: 7 } }));
        await page.route(url => url.pathname === "/api/v1/libraries", route => route.fulfill({ json: { libraries: [{ id: "main", name: "Restored documentaries and concert recordings", kind, enabled: true }] } }));
        await page.route(`**/api/v1/acquisition/managed/${kind}/observatory/summary`, route => route.fulfill({ json: { item: { ...item, localFileCount: 0, fileQualities: [] }, fileVersions: {} } }));
        await page.route(`**/api/v1/acquisition/managed/${kind}/observatory`, async route => {
          if (route.request().method() !== "PATCH") return route.fulfill({ json: { item, files: [] } });
          const update = route.request().postDataJSON();
          updates.push(update);
          item = { ...item, ...update };
          if (item.videoCodecOverride === null) delete item.videoCodecOverride;
          return route.fulfill({ json: { updated: true } });
        });
        await signIn(page);
        await page.goto(`/#/admin/media/managed/${kind}/observatory?section=monitoring`);
        const section = page.getByRole("region", { name: "Monitoring and quality" });
        const field = (name: string) => section.getByLabel(name, { exact: true });
        const codec = field("Preferred video codec");
        await expect(codec.locator("option:checked")).toHaveText("Use profile default: HEVC (H.265)");

        const boxOf = async (name: string) => (await field(name).boundingBox())!;
        const rows = kind === "series"
          ? [["Monitor", "Specials"], ["Quality profile", "Minimum availability"], ["Preferred video codec", "Languages"]] as const
          : [["Monitor", "Quality profile"], ["Minimum availability", "Preferred video codec"], ["Languages", "Destination library"]] as const;
        for (const [first, second] of rows) {
          const [left, right] = [await boxOf(first), await boxOf(second)];
          expect(Math.abs(left.width - right.width)).toBeLessThan(1);
          if (width === 390) expect(Math.abs(left.x - right.x)).toBeLessThan(1);
          else expect(Math.abs(left.y - right.y)).toBeLessThan(1);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

        await codec.selectOption("h264");
        await page.getByRole("button", { name: "Discard" }).click();
        await expect(codec).toHaveValue("inherit");
        await codec.selectOption("none");
        if (kind === "series") {
          await expect(field("Specials")).toHaveValue("no");
          await field("Specials").selectOption("yes");
        }
        await section.scrollIntoViewIfNeeded();
        await page.screenshot({ path: test.info().outputPath("changed.png"), animations: "disabled" });
        await page.getByRole("button", { name: "Save changes" }).click();
        await expect(page.getByText("All changes saved.")).toBeVisible();
        await expect(codec).toHaveValue("none");
        expect(updates.map(update => update.videoCodecOverride)).toEqual(["none"]);
        expect(updates.map(update => update.searchSpecials)).toEqual([kind === "series" ? true : undefined]);
        if (kind === "series") await expect(field("Specials")).toHaveValue("yes");
        await section.screenshot({ path: test.info().outputPath("section.png"), animations: "disabled" });
      });
    }
  }
}
