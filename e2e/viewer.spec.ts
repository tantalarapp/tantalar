import { choosePlayerSetting, openPlayerSetting } from "./player-settings";
import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

const USER = "admin";
const PASS = "password-admin-1";

// Playwright closes pages without unload handlers, so open sessions would hold
// transcode slots until the idle timeout. Leave the player to release them.
test.afterEach(async ({ page }) => {
  if (!(await page.getByTestId("player-page").isVisible())) return;
  const closed = page.waitForResponse(r => r.request().method() === "DELETE" && r.url().includes("/api/v1/playback-session/"), { timeout: 10_000 });
  await page.goto("/#/");
  await closed.catch(() => undefined);
});

test("administrator sign-in opens Control by default", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Username").fill(USER);
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toBeVisible();

  await page.getByLabel("Password").fill(PASS);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByTestId("control-overview-dashboard")).toBeVisible();
});

test("product navigation exposes the full information architecture", async ({ page }) => {
  await signIn(page);
  await expect(page.getByTestId("nav-library")).toHaveCount(0);
  for (const name of ["Movies", "Series", "Calendar", "Activity", "Home"]) {
    await page.getByTestId(`nav-${name.toLowerCase()}`).click();
    await expect(page.getByTestId(`${name.toLowerCase()}-page`)).toBeVisible();
  }
  await expect(page.getByTestId("nav-admin")).toHaveCount(0);
  await page.getByRole("button", { name: /Edit profile for/ }).click();
  await page.getByRole("button", { name: "Go to Control", exact: true }).click();
  await expect(page.getByTestId("control-overview-dashboard")).toBeVisible();
});

test("library browsing shows visible items only (visibility boundaries)", async ({ page }) => {
  await signIn(page);
  await page.getByTestId("nav-movies").click();
  await expect(page.getByTestId("movies-page")).toBeVisible();
  // Admin sees all libraries: both a main item and the restricted one.
  await expect(page.getByTestId("catalog-f-restricted")).toBeVisible();

  // A viewer mapped to no libraries is filtered server-side, fail-closed.
  const res = await page.request.get("/api/v1/library?viewerId=u-none");
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { items: unknown[] };
  expect(body.items).toHaveLength(0);
});

test("direct play: mp4 item negotiates direct mode and streams bytes", async ({ page }) => {
  await signIn(page);
  await page.getByTestId("nav-series").click();
  await page.getByTestId("catalog-f-ep1").click();
  await expect(page.getByTestId("player-page")).toBeVisible();
  await expect(page.getByTestId("player-page")).toHaveAttribute("data-mode", "direct");
  // The video element has a real stream source and media loads.
  await page.waitForFunction(() => {
    const v = document.querySelector('[data-testid="player-video"]') as HTMLVideoElement | null;
    return !!v && v.readyState >= 1;
  });
});

test("HLS fallback: mkv/hevc item negotiates HLS with quality options", async ({ page }) => {
  await signIn(page);
  await page.getByTestId("nav-movies").click();
  await page.getByTestId("catalog-f-mkv-hevc-dts").click();
  await expect(page.getByTestId("player-page")).toBeVisible();
  await expect(page.getByTestId("player-page")).toHaveAttribute("data-mode", "hls");
  const quality = await openPlayerSetting(page, "Quality");
  await expect(quality).toBeVisible();
  await expect(quality.getByRole("menuitemradio")).toHaveText(["Auto", "2160p", "1080p", "720p", "480p", "360p"]);
});

test("subtitle selection lists embedded tracks; PGS is marked not renderable", async ({ page }) => {
  await signIn(page);
  await page.getByTestId("nav-movies").click();
  await page.getByTestId("catalog-f-mkv-hevc-dts").click();
  const subs = await openPlayerSetting(page, "Subtitles");
  await expect(subs.getByRole("menuitemradio")).toHaveCount(3, { timeout: 10_000 });
  await expect(subs).toContainText("PGS");
  await expect(subs.getByRole("menuitemradio", { name: /PGS/ })).toHaveAttribute("aria-disabled", "true");
  await expect(subs).toContainText("Not supported");
});

test("selecting the SRT track serves subtitle content end-to-end", async ({ page }) => {
  await signIn(page);
  await page.getByTestId("nav-movies").click();
  await page.getByTestId("catalog-f-mkv-hevc-dts").click();
  const subs = await openPlayerSetting(page, "Subtitles");
  await expect(subs.getByRole("menuitemradio")).toHaveCount(3, { timeout: 10_000 });
  // The content route must serve the registered SRT payload for this track.
  const res = await page.request.get("/api/v1/library/subtitles/sub-srt-en");
  expect(res.status()).toBe(200);
  expect(await res.text()).toContain("Hello from the synthetic embedded track.");
});

test("resume: progress reported while playing restores on replay", async ({ page }) => {
  await signIn(page);
  await page.getByTestId("nav-series").click();
  await page.getByTestId("catalog-f-ep1").click();
  await expect(page.getByTestId("player-page")).toBeVisible();
  // Seek near the end via the slider's keyboard interface (accessible seek).
  await page.waitForFunction(() => {
    const v = document.querySelector('[data-testid="player-video"]') as HTMLVideoElement | null;
    return !!v && Number.isFinite(v.duration) && v.duration > 0;
  });
  await page.getByRole("slider", { name: "Seek" }).press("End");
  await expect.poll(async () => {
    const res = await page.request.get("/api/v1/library/f-ep1/resume");
    const body = (await res.json()) as { resumePoint: { positionMs: number } | null };
    return body.resumePoint?.positionMs ?? 0;
  }).toBeGreaterThan(0);

  // Reload the player: resume point applies (currentTime > 0).
  await page.goto("/#/watch/f-ep1");
  await expect(page.getByTestId("player-page")).toBeVisible();
  await page.waitForFunction(() => {
    const v = document.querySelector('[data-testid="player-video"]') as HTMLVideoElement | null;
    return !!v && v.readyState >= 1 && v.currentTime > 0;
  });
});

test("next-episode autoplay advances to ep2 when ep1 ends", async ({ page }) => {
  await signIn(page);
  await page.goto("/#/watch/f-clock-1");
  await expect(page.getByTestId("player-page")).toBeVisible();
  // Seek near the end, then play at high rate so the ended event fires
  // (a paused seek to the tail does not emit `ended`) → hash navigates to ep2.
  await page.evaluate(() => {
    const v = document.querySelector('[data-testid="player-video"]') as HTMLVideoElement;
    const apply = () => {
      v.muted = true;
      v.playbackRate = 16;
      v.currentTime = Math.max(0, v.duration - 1);
      void v.play();
    };
    if (v.readyState >= 1) apply();
    else v.addEventListener("loadedmetadata", apply, { once: true });
  });
  await page.waitForURL(/watch\/f-clock-2/, { timeout: 20_000 });
  await expect(page.getByTestId("player-page")).toBeVisible();
});

if (process.env.TANTALAR_E2E_FFMPEG) {
  test("converted resume reports title progress and completion to history", async ({ page }) => {
    await signIn(page);
    await page.evaluate(async () => {
      const token = decodeURIComponent(document.cookie.match(/(?:^|;\s*)tantalar_csrf=([^;]+)/)![1]!);
      const result = await fetch("/api/v1/library/f-mkv-hevc-dts/resume", { method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": token },
        body: JSON.stringify({ positionMs: 12_000, durationMs: 30_000, allowRewind: true }),
      });
      if (!result.ok) throw new Error(`Could not seed resume: ${result.status}`);
    });
    await page.route("**/api/v1/library/f-mkv-hevc-dts/subtitles", route => route.fulfill({ json: { tracks: [
      { trackId: "offset-vtt", lang: "eng", format: "srt", source: "external" },
    ] } }));
    await page.route("**/api/v1/library/subtitles/offset-vtt", route => route.fulfill({
      body: "WEBVTT\n\n00:00:13.000 --> 00:00:16.000\nOffset subtitle\n", contentType: "text/vtt",
    }));
    const negotiated = page.waitForResponse(response => response.url().includes("/negotiate/f-mkv-hevc-dts"));
    await page.goto("/#/watch/f-mkv-hevc-dts");
    const decision = (await (await negotiated).json()).decision;
    expect(decision).toMatchObject({ mode: "hls", streamOffsetMs: 12_000, durationMs: 30_000 });
    const video = page.getByTestId("player-video");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
    const seek = page.getByRole("slider", { name: "Seek", exact: true });
    await expect(seek).toHaveAttribute("max", "30");
    await expect.poll(async () => Number(await seek.inputValue())).toBeGreaterThanOrEqual(12);
    await expect.poll(async () => Number(await seek.inputValue())).toBeLessThan(14);
    await choosePlayerSetting(page, "Subtitles", "offset-vtt");
    await video.evaluate((element: HTMLVideoElement) => { element.currentTime = 1.5; });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => {
      const cue = element.textTracks[0]?.activeCues?.[0] as VTTCue | undefined;
      return cue ? { start: cue.startTime, end: cue.endTime, text: cue.text } : null;
    })).toEqual({ start: 1, end: 4, text: "Offset subtitle" });
    const progress = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/f-mkv-hevc-dts/resume"));
    await seek.press("End");
    await progress;
    await expect.poll(async () => {
      const response = await page.request.get("/api/v1/history");
      return (await response.json()).history.find((entry: { fileId: string }) => entry.fileId === "f-mkv-hevc-dts");
    }).toMatchObject({ durationMs: 30_000, completed: true });
  });
}

test("Media shows playback from another tab as a job and the account gear opens Control", async ({ page }) => {
  await signIn(page);
  // The autoplay test can leave its own session of this file open until it expires.
  const csrf = (await page.context().cookies()).find(cookie => cookie.name === "tantalar_csrf")!.value;
  const { sessions } = await (await page.request.get("/api/v1/playback-sessions")).json() as { sessions: Array<{ sessionId: string }> };
  for (const { sessionId } of sessions) {
    expect((await page.request.delete(`/api/v1/playback-session/${sessionId}`, { headers: { "x-csrf-token": csrf } })).ok()).toBe(true);
  }
  await page.goto("/#/watch/f-ep2");
  await expect(page.getByTestId("player-page")).toHaveAttribute("data-mode", "direct");

  const media = await page.context().newPage();
  try {
    await media.goto("/#/home");
    await media.getByTestId("activity-indicator").click();
    const playback = media.getByTestId("activity-panel").getByRole("list", { name: "Playback" });
    const job = playback.locator('a[href="#/title/f-ep2"]');
    await expect(job).toBeVisible();
    const closed = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes("/api/v1/playback-session/"));
    await page.goto("/#/home");
    expect((await closed).ok()).toBe(true);
    // Wait for the open panel to refresh. Other tabs can still have jobs.
    await media.waitForResponse(response => response.url().endsWith("/api/v1/playback-sessions") && response.ok());
    await expect(job).toHaveCount(0);
    await expect(media.getByTestId("activity-panel")).toBeVisible();
    await media.keyboard.press("Escape");
    await media.getByTestId("nav-open-control").click();
    await expect(media.getByTestId("control-overview-dashboard")).toBeVisible();
  } finally {
    await media.close();
  }
});
