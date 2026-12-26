import { choosePlayerSetting, openPlayerSetting } from "./player-settings";
import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";
import { BUILT_IN_THEMES } from "../apps/web/src/theme/tokens";

for (const [theme, width] of [["dark", 390], ["graphite", 1440]] as const) {
  test(`movie version switch keeps position: ${theme} ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript(() => {
      // Synthetic media state. Source changes reset the clock, like real media.
      const times = new WeakMap<HTMLMediaElement, number>();
      const sources = new WeakMap<HTMLMediaElement, string>();
      Object.defineProperties(HTMLMediaElement.prototype, {
        src: { configurable: true, get() { return sources.get(this) ?? ""; }, set(value: string) {
          sources.set(this, value); times.set(this, 0);
          queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
        } },
        currentTime: { configurable: true, get() { return times.get(this) ?? 0; }, set(value: number) {
          times.set(this, value); this.dispatchEvent(new Event("timeupdate")); this.dispatchEvent(new Event("seeked"));
        } },
        duration: { configurable: true, get: () => 600 },
        readyState: { configurable: true, get: () => 1 },
      });
      HTMLMediaElement.prototype.load = () => {};
      HTMLMediaElement.prototype.play = async () => {};
    });
    const versions = [
      { id: "hd", fileId: "movie-hd", profileName: "Standard HD", quality: "1080p", directPlay: true },
      { id: "uhd", fileId: "movie-uhd", profileName: "Ultra HD", quality: "2160p", directPlay: true },
    ];
    const progress: Array<{ fileId: string; positionMs: number }> = [];
    const closed: string[] = [];
    await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: {
      colorScheme: "dark",
      tokenOverrides: theme === "graphite" ? BUILT_IN_THEMES.find(preset => preset.id === "graphite")!.tokens : {},
    } } }));
    await page.route(url => url.pathname === "/api/v1/library", route => route.fulfill({ json: {
      items: versions.map(version => ({ ...version, fileId: version.fileId, itemKey: "movie", title: "The Last Observatory", kind: "movie", libraryId: "movies" })),
      total: 2, collections: [], continueWatching: [],
    } }));
    await page.route("**/api/v1/negotiate/**", route => {
      const id = new URL(route.request().url()).searchParams.get("versionId") ?? "hd";
      return route.fulfill({ json: { fileId: `movie-${id}`, versionId: id, versions,
        decision: { mode: "direct", sessionId: `session-${id}`, streamUrl: `/mock-stream/${id}`, reason: "Fixture direct play" },
        selectionReason: "Highest-quality direct-play version within the client capabilities.",
      } });
    });
    await page.route("**/api/v1/library/*/subtitles", route => route.fulfill({ json: { tracks: [] } }));
    await page.route("**/api/v1/library/*/resume", route => {
      if (route.request().method() === "POST") {
        progress.push({ fileId: new URL(route.request().url()).pathname.split("/")[4]!, ...route.request().postDataJSON() });
        return route.fulfill({ json: { accepted: true } });
      }
      return route.fulfill({ json: { resumePoint: { positionMs: 20_000, durationMs: 600_000 } } });
    });
    await page.route("**/api/v1/playback-session/**", route => {
      if (route.request().method() === "DELETE") closed.push(route.request().url());
      return route.fulfill({ json: { closed: true, touched: "session" } });
    });
    await signIn(page);
    await page.goto("/#/watch/movie-hd");
    const options = await openPlayerSetting(page, "Version");
    await expect(options.getByRole("menuitemradio", { checked: true })).toHaveAttribute("value", "hd");
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    await page.getByTestId("player-video").evaluate((video: HTMLVideoElement) => { video.currentTime = 123; });
    await expect(page.getByRole("timer")).toHaveText("2:03 / 10:00");
    await choosePlayerSetting(page, "Version", "uhd");
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeFocused();
    await expect(page.getByRole("status")).toHaveText("Version changed. Playback position kept.");
    await expect.poll(() => page.getByTestId("player-video").evaluate((video: HTMLVideoElement) => video.currentTime)).toBe(123);
    await expect.poll(() => progress.some(point => point.fileId === "movie-uhd" && point.positionMs === 123_000)).toBe(true);
    await expect.poll(() => closed.some(url => url.includes("session-hd"))).toBe(true);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath(`player-${theme}-${width}.png`), animations: "disabled", fullPage: true });
    await page.goto("/#/");
    await expect.poll(() => closed.some(url => url.includes("session-uhd"))).toBe(true);
  });
}
