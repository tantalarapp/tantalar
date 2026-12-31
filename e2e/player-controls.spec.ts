import { expect, test, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { choosePlayerSetting, openPlayerSetting } from "./player-settings";
import { signIn } from "./helpers";
import { BUILT_IN_THEMES } from "../apps/web/src/theme/tokens";

test("narrow player keeps controls inside the picture with a long title", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({
    json: { preferences: { tokenOverrides: { "space-unit": "5px", "font-size-base": "17px" } } },
  }));
  const item = { fileId: "f-ep1", itemKey: "episode", kind: "series", title: "Observatory".repeat(12), libraryId: "shows" };
  await page.route(url => url.pathname === "/api/v1/library", route => route.fulfill({
    json: { items: [item], collections: [], continueWatching: [] },
  }));
  await signIn(page);
  await page.goto("/#/watch/f-ep1");
  await expect(page.getByRole("heading", { name: item.title })).toBeVisible();
  await expect(page.getByRole("button", { name: "Enter fullscreen" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const video = (await page.getByTestId("player-video").boundingBox())!;
  const controls = page.getByRole("group", { name: "Playback controls" });
  for (const control of await controls.locator("button, input").all()) {
    const box = (await control.boundingBox())!;
    expect(box.width).toBeGreaterThan(0);
    expect(box.x).toBeGreaterThanOrEqual(video.x);
    expect(box.x + box.width).toBeLessThanOrEqual(video.x + video.width);
  }
  await page.goto("/#/home");
});

for (const [theme, width, height] of [
  ["dark", 1440, 900], ["dark", 390, 844],
  ["light", 1440, 900], ["graphite", 1440, 900], ["dark", 844, 390],
] as const) {
  test(`overlay controls and track switching: ${theme} ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => {
      const times = new WeakMap<HTMLMediaElement, number>();
      const sources = new WeakMap<HTMLMediaElement, string>();
      const playing = new WeakSet<HTMLMediaElement>();
      Object.defineProperties(HTMLMediaElement.prototype, {
        src: { configurable: true, get() { return sources.get(this) ?? ""; }, set(value: string) {
          sources.set(this, value); times.set(this, 0); playing.delete(this);
          queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
        } },
        currentTime: { configurable: true, get() { return times.get(this) ?? 0; }, set(value: number) {
          times.set(this, value); this.dispatchEvent(new Event("timeupdate")); this.dispatchEvent(new Event("seeked"));
        } },
        duration: { configurable: true, get: () => 600 },
        readyState: { configurable: true, get: () => 1 },
        paused: { configurable: true, get() { return !playing.has(this); } },
      });
      HTMLMediaElement.prototype.load = () => {};
      HTMLMediaElement.prototype.play = async function () { playing.add(this); this.dispatchEvent(new Event("play")); this.dispatchEvent(new Event("playing")); };
      HTMLMediaElement.prototype.pause = function () { playing.delete(this); this.dispatchEvent(new Event("pause")); };
    });
    const versions = [
      { id: "hd", fileId: "movie-hd", profileName: "Standard HD", quality: "1080p", directPlay: true },
      { id: "uhd", fileId: "movie-uhd", profileName: "Ultra HD", quality: "2160p", directPlay: true },
    ];
    const progress: Array<{ positionMs: number; allowRewind?: boolean }> = [];
    const requests: Array<{ audio?: { lang: string; codec: string; streamIndex?: number } }> = [];
    let session = 0;
    await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: {
      colorScheme: theme === "light" ? "light" : "dark",
      tokenOverrides: theme === "graphite" ? BUILT_IN_THEMES.find(preset => preset.id === "graphite")!.tokens : {},
    } } }));
    await page.route(url => url.pathname === "/api/v1/library", route => route.fulfill({ json: {
      items: versions.map(version => ({ ...version, itemKey: "movie", title: "The Last Observatory", kind: "movie", libraryId: "movies" })),
      total: 2, collections: [], continueWatching: [],
    } }));
    await page.route("**/api/v1/negotiate/**", route => {
      const id = new URL(route.request().url()).searchParams.get("versionId") ?? "hd";
      const preferences = route.request().postDataJSON().trackPreferences;
      if (preferences) requests.push(preferences);
      const index = id === "hd" ? 1 : 7;
      const audioTracks = [
        { streamIndex: index, lang: "eng", codec: "aac", default: true },
        { streamIndex: index + 2, lang: "eng", codec: "aac" },
      ];
      return route.fulfill({ json: { fileId: `movie-${id}`, versionId: id, versions, audioTracks,
        mediaInfo: { videoCodec: "h264", audioCodec: "aac", height: 1080 },
        selectedAudioTrack: audioTracks.find(track => track.streamIndex === preferences?.audio?.streamIndex) ?? audioTracks[0],
        decision: { mode: "direct", sessionId: `session-${++session}`, streamUrl: `/mock-stream/${session}`, reason: "Fixture direct play",
          ...(preferences?.subtitle ? { subtitleTrackId: `${id}-srt` } : {}) },
      } });
    });
    await page.route("**/api/v1/library/*/subtitles", route => {
      const id = route.request().url().includes("movie-uhd") ? "uhd" : "hd";
      return route.fulfill({ json: { tracks: [
        { trackId: `${id}-srt`, lang: "eng", format: "srt", source: "external" },
        { trackId: `${id}-pgs`, lang: "eng", format: "pgs", source: "embedded" },
      ] } });
    });
    await page.route("**/api/v1/library/subtitles/*", route => route.fulfill({ body: "1\n00:00:01,000 --> 00:00:02,000\nFixture subtitle\n" }));
    await page.route("**/api/v1/library/*/resume", route => {
      if (route.request().method() === "POST") {
        progress.push(route.request().postDataJSON());
        return route.fulfill({ json: { accepted: true } });
      }
      return route.fulfill({ json: { resumePoint: null } });
    });
    await page.route("**/api/v1/playback-session/**", route => route.fulfill({ json: { closed: true, touched: "session" } }));
    await signIn(page);
    await page.goto("/#/watch/movie-hd");
    const video = page.getByTestId("player-video");
    const seek = page.getByRole("slider", { name: "Seek", exact: true });
    const controls = page.getByRole("group", { name: "Playback controls" });
    if (height < 500) await video.evaluate(element => element.scrollIntoView({ block: "center" }));
    await expect(seek).toHaveCount(1);
    await expect(video).not.toHaveAttribute("controls");
    await expect(controls.getByRole("button", { name: "Settings", exact: true })).toBeEnabled();
    await expect(controls.getByRole("button", { name: "Subtitles", exact: true })).toBeVisible();
    await page.keyboard.press("Tab");
    await seek.focus();
    await expect(seek).toBeFocused();
    expect(await seek.evaluate(element => getComputedStyle(element).outlineStyle)).toBe("solid");
    await seek.press("End");
    await seek.press("ArrowLeft");
    await expect.poll(() => progress.some(point => point.allowRewind && point.positionMs < 600000 && point.positionMs > 0)).toBe(true);
    await seek.press("Home");
    await seek.press("ArrowRight");
    await choosePlayerSetting(page, "Subtitles", "hd-srt");
    await choosePlayerSetting(page, "Audio", "3");
    await expect(page.getByRole("status")).toHaveText("Audio track changed. Playback position kept.");
    expect(requests.at(-1)?.audio?.streamIndex).toBe(3);
    await expect(video.locator("track")).toHaveCount(1);
    await page.getByRole("button", { name: "Play", exact: true }).click();
    if (theme === "dark" && width === 1440) {
      await expect(controls).toHaveCSS("opacity", "0");
      await seek.focus();
      await expect(controls).toHaveCSS("opacity", "1");
    }
    const beforeSwitch = await video.evaluate((element: HTMLVideoElement) => element.currentTime);
    await choosePlayerSetting(page, "Version", "uhd");
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeFocused();
    await expect(page.getByRole("status")).toHaveText("Version changed. Playback position kept.");
    expect(requests.at(-1)?.audio).toEqual({ lang: "eng", codec: "aac" });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBe(beforeSwitch);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    await expect(controls.getByRole("button", { name: "Subtitles", exact: true })).toHaveAttribute("data-active", "true");
    const captions = await openPlayerSetting(page, "Subtitles");
    const unsupported = captions.getByRole("menuitemradio", { name: /PGS/ });
    await expect(unsupported).toHaveAttribute("aria-disabled", "true");
    await unsupported.press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alert")).toContainText("not browser-renderable");
    const toast = page.locator(".tantalar-player__status");
    await expect(toast).toBeVisible();
    const toastBox = await toast.boundingBox();
    const errorBox = await page.getByRole("alert").boundingBox();
    expect(errorBox!.y).toBeGreaterThanOrEqual(toastBox!.y + toastBox!.height);
    // Unsupported formats leave the working subtitles in place.
    await expect(controls.getByRole("button", { name: "Subtitles", exact: true })).toHaveAttribute("data-active", "true");
    await expect(video.locator("track")).toHaveCount(1);
    await choosePlayerSetting(page, "Subtitles", "uhd-srt");
    if (theme === "dark" && width === 1440) {
      await expect(page.locator(".tantalar-player__status")).toHaveCount(0);
      await expect(page.getByRole("status")).toHaveCount(1);
      await video.hover();
      await page.getByRole("button", { name: "Enter fullscreen" }).click();
      await expect.poll(() => page.evaluate(() => document.fullscreenElement?.className)).toBe("tantalar-player-stage");
      await expect(controls).toBeVisible();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      expect(await page.getByRole("menu").evaluate(element => document.fullscreenElement!.contains(element))).toBe(true);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Info", exact: true }).click();
      expect(await page.getByRole("dialog").evaluate(element => document.fullscreenElement!.contains(element))).toBe(true);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Exit fullscreen" }).click();
      await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
    }
    await video.hover();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.mouse.move(0, 0);
    expect(await video.locator("..").evaluate(element => getComputedStyle(element).backgroundColor)).toBe("rgb(0, 0, 0)");
    if (height < 500) await video.evaluate(element => element.scrollIntoView({ block: "center" }));
    for (const control of await controls.locator("button, input").all()) {
      const bounds = await control.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(height);
    }
    expect(await controls.locator("button svg").first().evaluate(element => getComputedStyle(element).fill))
      .toBe(await controls.locator("button").first().evaluate(element => getComputedStyle(element).color));
    const cc = page.getByRole("button", { name: "Subtitles", exact: true });
    await expect(cc).toHaveAttribute("data-active", "true");
    // The default dark player uses Tantalar. Light and Graphite use Midnight blue player colours.
    const palette = theme === "dark"
      ? { text: "rgb(242, 244, 238)", accent: "rgb(196, 240, 0)", panel: "rgb(31, 34, 43)" }
      : { text: "rgb(238, 240, 246)", accent: "rgb(128, 180, 255)", panel: "rgb(34, 38, 52)" };
    await expect(cc).toHaveCSS("color", palette.text);
    expect(await cc.evaluate(element => getComputedStyle(element, "::after").height)).toBe("2px");
    expect(await cc.evaluate(element => getComputedStyle(element, "::after").backgroundColor)).toBe(palette.accent);
    await expect(seek).toHaveCSS("accent-color", palette.accent);
    await page.keyboard.press("Tab");
    await seek.focus();
    expect(await seek.evaluate(element => element.matches(":focus-visible"))).toBe(true);
    await expect(seek).toHaveCSS("outline-color", palette.accent);
    const contrast = await page.getByRole("timer").evaluate(element => {
      const style = getComputedStyle(element);
      // The controls are transparent. Their ::before layer paints the glass behind the timer.
      const bar = getComputedStyle(element.closest(".tantalar-player__controls")!, "::before");
      // Composite the actual translucent layers over both extremes of video brightness.
      const ctx = document.createElement("canvas").getContext("2d")!;
      const luminance = (...colors: string[]) => {
        for (const color of colors) {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
        }
        const channels = Array.from(ctx.getImageData(0, 0, 1, 1).data).map(value => {
          const channel = value / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
      };
      const text = luminance(style.color);
      return Math.min(...["black", "white"].map(frame => {
        const background = luminance(frame, bar.backgroundColor, style.backgroundColor);
        return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
      }));
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
    if (height < 500) await video.evaluate(element => element.scrollIntoView({ block: "center" }));
    const box = await controls.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath(`player-${theme}-${width}x${height}.png`), animations: "disabled" });
    {
      const gear = page.getByRole("button", { name: "Settings", exact: true });
      await gear.focus(); await gear.press("Enter");
      const versionRow = page.getByRole("menuitem", { name: /^Version:/ });
      await expect(versionRow).toBeFocused();
      await expect(versionRow).toHaveCSS("outline-color", palette.accent);
      const menu = page.getByRole("menu", { name: "Playback settings" });
      await expect(menu).toHaveCSS("background-color", palette.panel);
      const menuBox = (await menu.boundingBox())!;
      const surfaceBox = (await video.boundingBox())!;
      expect(menuBox.x).toBeGreaterThanOrEqual(surfaceBox.x);
      expect(menuBox.y).toBeGreaterThanOrEqual(surfaceBox.y);
      expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(surfaceBox.x + surfaceBox.width);
      expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(surfaceBox.y + surfaceBox.height);
      expect(menuBox.height).toBeLessThanOrEqual(Number.parseFloat(await menu.evaluate(element => getComputedStyle(element).maxHeight)));
      if (height < 500) {
        // Use enough options to require scrolling on a short landscape surface.
        await page.getByRole("menuitem", { name: /^Speed:/ }).press("ArrowRight");
        const shortMenu = page.getByRole("menu", { name: "Speed options" });
        expect(await shortMenu.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
        const shortBox = (await shortMenu.boundingBox())!;
        expect(shortBox.y).toBeGreaterThanOrEqual(surfaceBox.y);
        expect(shortBox.y + shortBox.height).toBeLessThanOrEqual(surfaceBox.y + surfaceBox.height);
        await page.screenshot({ path: test.info().outputPath(`player-settings-landscape-844x390.png`) });
        await page.keyboard.press("ArrowLeft");
        await page.getByRole("menuitem", { name: /^Version:/ }).focus();
      }


      await page.screenshot({ path: test.info().outputPath(`player-settings-first-${theme}-${width}.png`) });
      await versionRow.press("ArrowDown");
      const audioRow = page.getByRole("menuitem", { name: /^Audio:/ });
      await expect(audioRow).toBeFocused(); await audioRow.press("ArrowRight");
      await expect(page.getByRole("menuitem", { name: "Back to settings" })).toBeFocused();
      await page.screenshot({ path: test.info().outputPath(`player-settings-second-${theme}-${width}.png`) });
      await page.keyboard.press("ArrowLeft"); await expect(audioRow).toBeFocused();
      await page.keyboard.press("Tab"); await expect(gear).toBeFocused();
      await expect(page.getByRole("menu")).toHaveCount(0);
      await page.getByRole("button", { name: "Info", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Stats for nerds" })).toContainText("H.264");
      await page.screenshot({ path: test.info().outputPath(`player-info-${theme}-${width}.png`) });
      await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" }).locator("kbd")).toHaveCount(14);
      await page.screenshot({ path: test.info().outputPath(`player-shortcuts-${theme}-${width}.png`) });
      await expect(page.getByRole("button", { name: "Close panel" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const info = page.getByRole("button", { name: "Info", exact: true });
      await expect(info).toBeFocused();
      await info.press("Enter");
      await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).focus();
      await page.keyboard.press("?");
      await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Close panel" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(info).toBeFocused();
      await gear.press("Enter");
      await page.getByRole("menuitem", { name: /^Audio:/ }).press("ArrowRight");
      await page.keyboard.press("?");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await gear.press("Enter");
      await expect(page.getByRole("menu", { name: "Playback settings" })).toBeVisible();
      await page.keyboard.press("Tab");
      await expect(page.getByText("Playback details", { exact: true })).toHaveCount(0);
    }
    await page.goto("/#/");
  });
}


const artifactRoot = `/tmp/tantalar-hls-offset-player-${process.pid}`;
test.beforeAll(() => {
  mkdirSync(artifactRoot, { recursive: true });
  for (const [name, size] of [["normal", "320x240"], ["letterboxed", "640x268"]]) {
    execFileSync(process.env.TANTALAR_E2E_FFMPEG ?? "ffmpeg", ["-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", `color=c=0x202020:s=${size}:d=6:r=10`, "-c:v", "libx264", "-preset", "ultrafast",
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", `${artifactRoot}/cue-${name}.mp4`]);
  }
});

test.afterAll(() => { rmSync(artifactRoot, { recursive: true, force: true }); });

async function nativeCueBounds(page: Page, video: Locator) {
  const box = (await video.boundingBox())!;
  const screenshot = await page.screenshot({ clip: box, animations: "disabled" });
  const pixels = await page.evaluate(async data => {
    const picture = new Image();
    picture.src = `data:image/png;base64,${data}`;
    await picture.decode();
    const canvas = document.createElement("canvas");
    canvas.width = picture.width; canvas.height = picture.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(picture, 0, 0);
    const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let top = canvas.height, bottom = -1, count = 0;
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const index = (y * canvas.width + x) * 4;
        if (rgba[index]! < 40 && rgba[index + 1]! > 225 && rgba[index + 2]! < 40) {
          top = Math.min(top, y); bottom = Math.max(bottom, y); count++;
        }
      }
    }
    return { top, bottom: bottom + 1, count, width: canvas.width };
  }, screenshot.toString("base64"));
  expect(pixels.count).toBeGreaterThan(100);
  const scale = pixels.width / box.width;
  return { top: box.y + pixels.top / scale, bottom: box.y + pixels.bottom / scale, video: box };
}

for (const [source, width, height, fullscreen] of [
  ["normal", 1440, 900, false], ["letterboxed", 1440, 900, false],
  ["letterboxed", 1440, 900, true], ["letterboxed", 390, 844, false],
] as const) {
  test(`native two-line cue clearance: ${source} ${width}x${height} fullscreen=${fullscreen}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: "dark", tokenOverrides: {} } } }));
    await page.route("**/api/v1/negotiate/f-ep1", route => route.fulfill({ json: { decision: {
      mode: "direct", sessionId: "cue-session", streamUrl: "/fixture-cue.mp4", reason: "Synthetic cue fixture",
    } } }));
    await page.route("**/fixture-cue.mp4", route => route.fulfill({ path: `${artifactRoot}/cue-${source}.mp4`, contentType: "video/mp4" }));
    await page.route("**/api/v1/playback-session/cue-session", route => route.fulfill({ json: { closed: true, touched: "cue-session" } }));
    await page.route("**/api/v1/library/f-ep1/resume", route => route.fulfill({ json: route.request().method() === "POST" ? { accepted: true } : { resumePoint: null } }));
    await signIn(page);
    await page.goto("/#/watch/f-ep1");
    const video = page.getByTestId("player-video");
    const controls = page.getByRole("group", { name: "Playback controls" });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
    await video.evaluate(async (element: HTMLVideoElement) => {
      const track = element.addTextTrack("subtitles", "English", "eng");
      track.addCue(new VTTCue(0, 6, "The observatory waits for the next signal.\nThe northern sky remains clear."));
      track.mode = "showing";
      element.muted = true;
      await element.play();
    });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0.5);
    await video.hover();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    if (fullscreen) await page.getByRole("button", { name: "Enter fullscreen" }).click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.textTracks[0]?.activeCues?.length)).toBe(1);
    if (source === "normal") {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const autoplay = page.getByRole("menuitemcheckbox", { name: "Autoplay next" });
      const checked = await autoplay.getAttribute("aria-checked");
      await page.getByRole("menu", { name: "Playback settings" }).press("End");
      await expect(autoplay).toBeFocused();
      await autoplay.press("Enter");
      await expect(autoplay).toHaveAttribute("aria-checked", checked === "true" ? "false" : "true");
      await autoplay.press("Enter"); await page.keyboard.press("Escape");
    }
    const marker = await page.addStyleTag({ content: "video::cue { background-color: rgb(0, 255, 0); color: white; }" });
    if (source === "letterboxed") {
      await video.evaluate(async (element: HTMLVideoElement) => {
        const probe = document.createElement("video");
        probe.setAttribute("data-cue-probe", "true");
        probe.setAttribute("aria-hidden", "true");
        Object.assign(probe.style, { position: "absolute", inset: "0", width: "100%", height: "100%", objectFit: "contain" });
        // Measure the browser's native cue origin above the title gradient.
        // Remove this reference video before checking the real player and controls together.
        probe.style.zIndex = "2";
        probe.src = element.currentSrc; probe.muted = true;
        element.after(probe);
        const track = probe.addTextTrack("subtitles");
        const cue = new VTTCue(0, 6, (element.textTracks[0]!.activeCues![0] as VTTCue).text);
        element.textTracks[0]!.mode = "hidden";
        // Chrome 156 removed the legacy percentage-height translation (crrev.com/c/8253934).
        // The zero-percent origin has the same meaning in both models and still detects letterboxing.
        cue.snapToLines = false; cue.line = 0;
        track.addCue(cue); track.mode = "showing";
        await probe.play();
        await new Promise<void>(resolve => probe.addEventListener("timeupdate", () => resolve(), { once: true }));
        probe.pause();
      });
      const probeVideo = page.locator("video[data-cue-probe]");
      const probe = await nativeCueBounds(page, probeVideo);
      const expectedTop = probe.video.y;
      const sourceSize = await probeVideo.evaluate((element: HTMLVideoElement) => ({ width: element.videoWidth, height: element.videoHeight }));
      const pictureHeight = Math.min(probe.video.height, probe.video.width * sourceSize.height / sourceSize.width);
      const pictureExpectedTop = probe.video.y + (probe.video.height - pictureHeight) / 2;
      const line = await probeVideo.evaluate((element: HTMLVideoElement) => (element.textTracks[0]!.activeCues![0] as VTTCue).line);
      writeFileSync(test.info().outputPath(`cue-reference-${width}-${fullscreen}.json`), JSON.stringify({ ...probe, expectedTop, pictureExpectedTop, line }, null, 2));
      expect(Math.abs(probe.top - expectedTop)).toBeLessThan(Math.min(probe.video.width, probe.video.height) * 0.025 + 3);
      expect(Math.abs(probe.top - expectedTop)).toBeLessThan(Math.abs(probe.top - pictureExpectedTop));
      await probeVideo.evaluate(async (element: HTMLVideoElement) => {
        const track = element.textTracks[0]!;
        const previous = track.activeCues![0] as VTTCue;
        const cue = new VTTCue(previous.startTime, previous.endTime, previous.text);
        cue.snapToLines = false; cue.line = 25;
        track.removeCue(previous);
        track.addCue(cue);
        await element.play();
        await new Promise<void>(resolve => element.addEventListener("timeupdate", () => resolve(), { once: true }));
        element.pause();
      });
      const quarter = await nativeCueBounds(page, probeVideo);
      const cueHeight = quarter.bottom - quarter.top;
      const elementTops = [quarter.video.y + (quarter.video.height - cueHeight) * 0.25,
        quarter.video.y + quarter.video.height * 0.25];
      const pictureTops = [quarter.video.y + (quarter.video.height - pictureHeight) / 2 + (pictureHeight - cueHeight) * 0.25,
        quarter.video.y + (quarter.video.height - pictureHeight) / 2 + pictureHeight * 0.25];
      const elementError = Math.min(...elementTops.map(top => Math.abs(quarter.top - top)));
      const pictureError = Math.min(...pictureTops.map(top => Math.abs(quarter.top - top)));
      writeFileSync(test.info().outputPath(`cue-reference-${width}-${fullscreen}-line25.json`),
        JSON.stringify({ ...quarter, line: 25, elementTops, pictureTops, elementError, pictureError }, null, 2));
      // Accept Chromium's old or new translation, but never scaling against the picture height.
      expect(elementError).toBeLessThan(Math.min(quarter.video.width, quarter.video.height) * 0.025 + 3);
      expect(elementError).toBeLessThan(pictureError);
      await probeVideo.evaluate((element: HTMLVideoElement) => {
        element.pause(); element.removeAttribute("src"); element.load(); element.remove();
      });
      await video.evaluate((element: HTMLVideoElement) => { element.textTracks[0]!.mode = "showing"; element.dispatchEvent(new Event("timeupdate")); });
    }
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => (element.textTracks[0]!.activeCues![0] as VTTCue).snapToLines)).toBe(false);
    const bounds = await nativeCueBounds(page, video);
    const controlBox = (await controls.boundingBox())!;
    expect(bounds.bottom).toBeLessThan(controlBox.y);
    expect(bounds.top).toBeGreaterThanOrEqual(bounds.video.y);
    writeFileSync(test.info().outputPath(`cue-clearance-${source}-${width}-${fullscreen}.json`), JSON.stringify({ cue: bounds, controls: controlBox }, null, 2));
    await marker.evaluate(element => element.remove());
    const name = source === "normal" ? "player-native-cue-dark-1440x900" : `player-letterboxed-dark-${width}x${height}${fullscreen ? "-fullscreen" : ""}`;
    await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
    if (fullscreen) await page.getByRole("button", { name: "Exit fullscreen" }).click();
    await page.goto("/#/");
  });
}

if (process.env.TANTALAR_E2E_FFMPEG) {
  test("converted resume and audio switch keep the title timeline", async ({ page }) => {
    const requests: number[] = [];
    await page.route("**/api/v1/library/f-mkv-hevc-dts/resume", route => route.fulfill({ json:
      route.request().method() === "POST" ? { accepted: true } : { resumePoint: { positionMs: 12_000, durationMs: 30_000 } },
    }));
    page.on("request", request => {
      if (request.url().includes("/api/v1/negotiate/")) requests.push(request.postDataJSON().startPositionMs);
    });
    await signIn(page);
    await page.goto("/#/watch/f-mkv-hevc-dts");
    const video = page.getByTestId("player-video");
    const seek = page.getByRole("slider", { name: "Seek", exact: true });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
    await expect(seek).toHaveAttribute("max", "30");
    expect(requests[0]).toBe(12_000);
    await expect.poll(async () => Number(await seek.inputValue())).toBeGreaterThanOrEqual(12);
    await expect.poll(async () => Number(await seek.inputValue())).toBeLessThan(14);
    await video.evaluate((element: HTMLVideoElement) => { element.currentTime = 2; });
    await expect.poll(async () => Number(await seek.inputValue())).toBeGreaterThanOrEqual(14);
    const closed = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes("/playback-session/"));
    await choosePlayerSetting(page, "Audio", "2");
    await closed;
    await expect(page.getByRole("status")).toContainText("Playback position kept.");
    expect(requests.at(-1)).toBeGreaterThanOrEqual(14_000);
    await expect(seek).toHaveAttribute("max", "30");
    await expect.poll(async () => Number(await seek.inputValue())).toBeGreaterThanOrEqual(14);
    // Commit the last drag value, rather than restarting at its first step.
    await seek.scrollIntoViewIfNeeded();
    const box = (await seek.boundingBox())!;
    const current = Number(await seek.inputValue());
    await page.mouse.move(box.x + box.width * current / 30, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2, { steps: 3 });
    await page.mouse.move(box.x, box.y + box.height / 2, { steps: 3 });
    await page.mouse.up();
    await expect.poll(() => requests.at(-1)).toBe(0);
    await expect(page.getByRole("status")).toContainText("Playback position kept.");
    await page.goto("/#/");
  });
}
