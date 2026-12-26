/**
 * Jellyfin media bytes through a booted kernel. Direct-play
 * ranges with real MIME types, downloads, live grant re-checks on every
 * request, media-root containment and the HLS fallback with real FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { postJson, SERVING, startJellyfinFixture, type JellyfinFixture, type Json } from "./support/jellyfin-fixture.js";
import { cleanupTempDirectories } from "./support/temp-directory.js";

let f: JellyfinFixture;
let movieId: string;
let sources: Json[];
const source = (container: string) => sources.find((item) => item.Container === container)!;

beforeAll(async () => {
  f = await startJellyfinFixture("tantalar-jf-stream-");
  const movies = (await f.request("/Items?Recursive=true&IncludeItemTypes=Movie", f.tokens.viewer)).json.Items as Json[];
  movieId = movies.find((movie) => movie.Name === "Probe Movie")!.Id;
  sources = (await postJson(f, `/Items/${movieId}/PlaybackInfo`, f.tokens.viewer, {})).json.MediaSources;
}, 120_000);

afterAll(async () => {
  await f?.kernel.shutdown();
  cleanupTempDirectories();
});

describe("direct-play bytes", () => {
  it("serves the original file with its real MIME type", async () => {
    const bytes = readFileSync(f.paths.mkv);
    const full = await f.request(`/Videos/${movieId}/stream.mkv?Static=true&MediaSourceId=${source("mkv").Id}`, f.tokens.viewer);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/x-matroska");
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.body.equals(bytes)).toBe(true);
    const mp4 = await f.request(`/Videos/${movieId}/stream?MediaSourceId=${source("mp4").Id}`, f.tokens.viewer);
    expect(mp4.headers.get("content-type")).toBe("video/mp4");
    expect(mp4.body.equals(readFileSync(f.paths.mp4))).toBe(true);
    // The media source ID works as the path ID.
    expect((await f.request(`/Videos/${source("mp4").Id}/stream`, f.tokens.viewer)).body.equals(readFileSync(f.paths.mp4))).toBe(true);
  });

  it("rechecks the device token for each range of the issued direct stream URL", async () => {
    const login = await f.request("/Users/AuthenticateByName", undefined, {
      method: "POST",
      headers: {
        authorization: 'MediaBrowser Client="Findroid", Device="Android", DeviceId="findroid", Version="0.15.3"',
        "content-type": "application/json",
      },
      body: JSON.stringify({ Username: "jf-viewer", Pw: "password-jf-viewer-1" }),
    });
    const token = login.json.AccessToken;
    const info = await postJson(f, `/Items/${movieId}/PlaybackInfo`, token, { MediaSourceId: source("mp4").Id });
    const { Id, DirectStreamUrl } = info.json.MediaSources[0];
    const range = () => f.request(DirectStreamUrl, undefined, { headers: { range: "bytes=10-99" } });
    expect((await range()).status).toBe(206);
    const bare = `/Videos/${movieId}/stream?static=true&mediaSourceId=${Id}&streamOptions=%7B%7D`;
    expect((await f.request(bare)).status).toBe(401);
    expect((await f.request(bare + "&api_key=invalid")).status).toBe(401);
    expect((await f.request("/Sessions/Logout", token, { method: "POST" })).status).toBe(204);
    expect((await range()).status).toBe(401);
  });

  it("plays the original in the Android TV app, which sends only the ETag of the source", async () => {
    const login = await f.request("/Users/AuthenticateByName", undefined, {
      method: "POST",
      headers: {
        authorization: 'MediaBrowser Client="Android TV", Device="TV", DeviceId="android-tv", Version="0.20.3"',
        "content-type": "application/json",
      },
      body: JSON.stringify({ Username: "jf-viewer", Pw: "password-jf-viewer-1" }),
    });
    const token = login.json.AccessToken;
    const { Id, ETag, Container } = (await postJson(f, `/Items/${movieId}/PlaybackInfo`, token, { MediaSourceId: source("mkv").Id })).json.MediaSources[0];
    const address = (tag: string) => `/Videos/${movieId}/stream?container=${Container}&static=true&tag=${encodeURIComponent(tag)}`
      + `&mediaSourceId=${Id}&streamOptions=%7B%7D&enableAudioVbrEncoding=true`;
    const range = (path: string) => f.request(path, undefined, { headers: { range: "bytes=10-99" } });
    expect((await range(address(String(ETag)))).status).toBe(206);
    // Another value is no sign-in, and no other route reads this one.
    expect((await range(address("0123456789abcdef"))).status).toBe(401);
    expect((await f.request(`/Items/${movieId}?tag=${encodeURIComponent(String(ETag))}`)).status).toBe(401);
    expect((await f.request(`/Items/${movieId}/Download?tag=${encodeURIComponent(String(ETag))}`)).status).toBe(401);
    expect((await f.request("/Sessions/Logout", token, { method: "POST" })).status).toBe(204);
    expect((await range(address(String(ETag)))).status).toBe(401);
  });

  it("answers ranges with 206 and HEAD with headers only", async () => {
    const bytes = readFileSync(f.paths.mkv);
    const path = `/Videos/${movieId}/stream.mkv?MediaSourceId=${source("mkv").Id}&api_key=${f.tokens.viewer}`;
    const range = await f.request(path, undefined, { headers: { range: "bytes=100-199" } });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe(`bytes 100-199/${bytes.length}`);
    expect(range.body.equals(bytes.subarray(100, 200))).toBe(true);
    expect((await f.request(path, undefined, { headers: { range: `bytes=${bytes.length + 5}-` } })).status).toBe(416);
    const head = await f.request(path, undefined, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
    expect(head.headers.get("content-type")).toBe("video/x-matroska");
    expect(head.body.length).toBe(0);
  });

  it("refuses missing tokens, other viewers and unknown sources", async () => {
    expect((await f.request(`/Videos/${movieId}/stream`)).status).toBe(401);
    expect((await f.request(`/Videos/${movieId}/stream`, f.tokens.stranger)).status).toBe(404);
    expect((await f.request(`/Videos/${movieId}/stream?MediaSourceId=${"1".repeat(32)}`, f.tokens.viewer)).status).toBe(404);
  });

  it("serves downloads as attachments with a safe synthetic name", async () => {
    const download = await f.request(`/Items/${movieId}/Download?MediaSourceId=${source("mp4").Id}`, f.tokens.viewer);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="Probe Movie.mp4"');
    expect(download.body.equals(readFileSync(f.paths.mp4))).toBe(true);
    expect((await f.request(`/Items/${movieId}/Download`, f.tokens.stranger)).status).toBe(404);
  });

  it("stops the very next range request after a grant is revoked", async () => {
    const path = `/Videos/${movieId}/stream.mkv?MediaSourceId=${source("mkv").Id}`;
    expect((await f.request(path, f.tokens.viewer, { headers: { range: "bytes=0-9" } })).status).toBe(206);
    await f.grant(["Shows"]);
    try {
      expect((await f.request(path, f.tokens.viewer, { headers: { range: "bytes=10-19" } })).status).toBe(404);
      expect((await f.request(`/Items/${movieId}/Download`, f.tokens.viewer)).status).toBe(404);
    } finally {
      await f.grant(["Films", "Shows"]);
    }
    expect((await f.request(path, f.tokens.viewer, { headers: { range: "bytes=10-19" } })).status).toBe(206);
  });

  it("returns 403 when a cataloged file becomes a symlink out of the media roots", async () => {
    const outside = join(f.dir, "outside.mp4");
    writeFileSync(outside, "outside bytes");
    renameSync(f.paths.mp4, `${f.paths.mp4}.moved`);
    symlinkSync(outside, f.paths.mp4);
    try {
      const response = await f.request(`/Videos/${movieId}/stream?MediaSourceId=${source("mp4").Id}`, f.tokens.viewer);
      expect(response.status).toBe(403);
      expect(response.text).not.toContain("outside bytes");
    } finally {
      renameSync(`${f.paths.mp4}.moved`, f.paths.mp4);
    }
  });
});

describe("HLS fallback", () => {
  it("transcodes through a session owned by the token user, with contained segments", async () => {
    const info = await postJson(f, `/Items/${movieId}/PlaybackInfo`, f.tokens.viewer, { EnableDirectPlay: false, PlaySessionId: "hls-1" });
    const mkv = (info.json.MediaSources as Json[]).find((item) => item.Container === "mkv")!;
    const master = await f.request(mkv.TranscodingUrl);
    expect(master.status, master.text).toBe(200);
    expect(master.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    const variant = master.text.split("\n").find((line) => line.startsWith("/Videos/"))!;
    expect(variant).toBe(`/Videos/${movieId}/hls/hls-1/playlist.m3u8?api_key=${f.tokens.viewer}`);

    const media = await f.request(variant);
    expect(media.status).toBe(200);
    const segments = media.text.split("\n").filter((line) => line && !line.startsWith("#"));
    expect(segments.length).toBeGreaterThan(0);
    for (const segment of segments) expect(segment).toMatch(new RegExp(`^/Videos/${movieId}/hls/hls-1/seg\\d{5}\\.ts\\?api_key=`));
    const first = await f.request(segments[0]!);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("video/mp2t");
    expect(first.body[0]).toBe(0x47); // MPEG-TS sync byte

    const live = ((await f.kernel.container.resolve(SERVING).invoke("playback-sessions", {})) as { sessions: Json[] }).sessions
      .filter((session) => session.endedAt === null && session.mode === "hls");
    expect(live).toEqual([expect.objectContaining({ userId: f.ids.viewer })]);

    // Same master again reuses the running session.
    expect((await f.request(mkv.TranscodingUrl)).status).toBe(200);
    expect(((await f.kernel.container.resolve(SERVING).invoke("playback-sessions", {})) as { sessions: Json[] }).sessions
      .filter((session) => session.endedAt === null && session.mode === "hls")).toHaveLength(1);

    // Another user, a header-less request, traversal and a foreign item all fail.
    const segmentPath = segments[0]!.split("?")[0]!;
    expect((await f.request(segmentPath, f.tokens.admin)).status).toBe(404);
    expect((await f.request(segmentPath)).status).toBe(401);
    expect((await f.request(`/Videos/${movieId}/hls/hls-1/..%2F..%2Fjf.db`, f.tokens.viewer)).status).toBe(404);
    expect((await f.request(`/Videos/${"2".repeat(32)}/hls/hls-1/playlist.m3u8`, f.tokens.viewer)).status).toBe(404);

    // Revoking the grant stops the next segment.
    await f.grant(["Shows"]);
    try {
      expect((await f.request(segments[0]!)).status).toBe(404);
    } finally {
      await f.grant(["Films", "Shows"]);
    }

    // main.m3u8 returns the media playlist directly; Stopped closes the session.
    const main = await f.request(`/Videos/${movieId}/main.m3u8?MediaSourceId=${mkv.Id}&PlaySessionId=hls-1`, f.tokens.viewer);
    expect(main.status).toBe(200);
    expect(main.text).toContain(`/Videos/${movieId}/hls/hls-1/seg00000.ts\n`);
    expect((await postJson(f, "/Sessions/Playing/Stopped", f.tokens.viewer, { ItemId: movieId, MediaSourceId: mkv.Id, PlaySessionId: "hls-1" })).status).toBe(204);
    expect((await f.request(segments[0]!)).status).toBe(404);
  }, 60_000);

  it("gives a resumed title its full timeline, starts at the wanted segment and keeps the clock of the app", async () => {
    const playing = async () => ((await f.kernel.container.resolve(SERVING).invoke("playback-sessions", {})) as { sessions: Json[] }).sessions
      .filter((session) => session.endedAt === null);
    const before = (await playing()).length;
    const info = await postJson(f, `/Items/${movieId}/PlaybackInfo`, f.tokens.viewer, {
      EnableDirectPlay: false,
      PlaySessionId: "hls-resume",
      StartTimeTicks: 20_000_000, // 2000 ms
    });
    const mkv = (info.json.MediaSources as Json[]).find((item) => item.Container === "mkv")!;
    // HEAD checks authorization and content type without a session.
    const head = await fetch(`${f.jf}${mkv.TranscodingUrl}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(await playing()).toHaveLength(before);

    // The Android TV app reports the start before it reads the playlist. That must not leave a second session.
    const report = (path: string, positionTicks: number) => postJson(f, path, f.tokens.viewer, {
      ItemId: movieId, MediaSourceId: mkv.Id, PlaySessionId: "hls-resume", PlayMethod: "Transcode", PositionTicks: positionTicks,
    });
    expect((await report("/Sessions/Playing", 20_000_000)).status).toBe(204);
    const master = await f.request(mkv.TranscodingUrl);
    expect(master.status, master.text).toBe(200);
    const playlist = await f.request(master.text.split("\n").find((line) => line.startsWith("/Videos/"))!);
    const segments = playlist.text.split("\n").filter((line) => line.startsWith("/Videos/"));
    // The app shows the length of the playlist and counts its position from the start of it.
    const length = [...playlist.text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, [, seconds]) => sum + Number(seconds), 0);
    expect(length).toBeCloseTo(Number(mkv.RunTimeTicks) / 10_000_000, 1);
    expect(playlist.text).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
    expect(playlist.text).toContain("#EXT-X-ENDLIST");
    expect(segments).toHaveLength(2);

    // The app asks for the resume point first and then jumps back to the start.
    const firstPicture = async (path: string) => {
      const segment = await f.request(path);
      expect(segment.status, segment.text.slice(0, 200)).toBe(200);
      expect(segment.headers.get("content-type")).toBe("video/mp2t");
      const file = join(f.dir, "segment.ts");
      writeFileSync(file, segment.body);
      return Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=start_time", "-of", "csv=p=0", file], { encoding: "utf8" }).split(/[,\n]/)[0]);
    };
    const atResume = await firstPicture(segments[1]!);
    const atStart = await firstPicture(segments[0]!);
    expect(atResume - atStart).toBeCloseTo(2, 1);
    // FFmpeg can leave an empty file where the picture ends. That is the end of the title, not a segment without data.
    expect((await f.request(segments[1]!)).status).toBe(200);
    const last = (readdirSync(f.dir, { recursive: true }) as string[]).filter((name) => name.endsWith("seg00001.ts"));
    expect(last).toHaveLength(1);
    truncateSync(join(f.dir, last[0]!));
    const end = await f.request(segments[1]!);
    expect(end.status).toBe(200);
    expect(end.body.length).toBeGreaterThan(0);
    const [session, ...others] = (await playing()).slice(before);
    expect(session).toMatchObject({ mode: "hls" });
    expect(others).toEqual([]);

    // The clock of the app is the position in the title.
    expect((await report("/Sessions/Playing/Progress", 25_000_000)).status).toBe(204);
    expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.PlaybackPositionTicks).toBe(25_000_000);
    expect((await report("/Sessions/Playing/Stopped", 30_000_000)).status).toBe(204);
    expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.PlaybackPositionTicks).toBe(30_000_000);
    expect(await playing()).toHaveLength(before);
    expect((await f.request(segments[0]!)).status).toBe(404);
  }, 60_000);

  it("shows one session for one converted title when the app reports the start first", async () => {
    const playing = async () => ((await f.kernel.container.resolve(SERVING).invoke("playback-sessions", {})) as { sessions: Json[] }).sessions
      .filter((session) => session.endedAt === null);
    const before = (await playing()).length;
    const info = await postJson(f, `/Items/${movieId}/PlaybackInfo`, f.tokens.viewer, { EnableDirectPlay: false, PlaySessionId: "hls-first-report" });
    const mkv = (info.json.MediaSources as Json[]).find((item) => item.Container === "mkv")!;
    const body = { ItemId: movieId, MediaSourceId: mkv.Id, PlaySessionId: "hls-first-report", PlayMethod: "Transcode", PositionTicks: 0 };
    expect((await postJson(f, "/Sessions/Playing", f.tokens.viewer, body)).status).toBe(204);
    expect((await f.request(mkv.TranscodingUrl)).status).toBe(200);
    expect((await playing()).slice(before).map((session) => session.mode)).toEqual(["hls"]);
    expect((await postJson(f, "/Sessions/Playing/Stopped", f.tokens.viewer, body)).status).toBe(204);
    expect(await playing()).toHaveLength(before);
  }, 60_000);

  it("ends the conversion when an app changes the sound track", async () => {
    const playing = async () => ((await f.kernel.container.resolve(SERVING).invoke("playback-sessions", {})) as { sessions: Json[] }).sessions
      .filter((session) => session.endedAt === null);
    const before = (await playing()).length;
    const info = await postJson(f, `/Items/${movieId}/PlaybackInfo`, f.tokens.viewer, { EnableDirectPlay: false, PlaySessionId: "hls-track" });
    const mkv = (info.json.MediaSources as Json[]).find((item) => item.Container === "mkv")!;
    const master = await f.request(mkv.TranscodingUrl);
    expect(master.status, master.text).toBe(200);
    expect(await playing()).toHaveLength(before + 1);

    const end = (token: string | undefined) => fetch(`${f.jf}/Videos/ActiveEncodings?deviceId=tv&playSessionId=hls-track`, {
      method: "DELETE", headers: token ? { "x-emby-token": token } : {},
    });
    expect((await end(undefined)).status).toBe(401);
    // Another account cannot end it.
    expect((await end(f.tokens.admin)).status).toBe(204);
    expect(await playing()).toHaveLength(before + 1);
    expect((await end(f.tokens.viewer)).status).toBe(204);
    expect(await playing()).toHaveLength(before);
    // A repeated call must not fail: the Android TV app closes when it does.
    expect((await end(f.tokens.viewer)).status).toBe(204);
  }, 60_000);

  it("converts with the sound track that the person chose in the app", async () => {
    // The first track is silent. The second one, in French, has a tone.
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-map", "0:v", "-map", "1:a", "-map", "2:a", "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
      "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=fra", "-disposition:a:0", "default", "-disposition:a:1", "0",
      join(f.root, "Movies", "Two Sounds (2020).mkv")]);
    await f.rescan();
    const movies = (await f.request("/Items?Recursive=true&IncludeItemTypes=Movie", f.tokens.viewer)).json.Items as Json[];
    const id = movies.find((movie) => movie.Name === "Two Sounds")!.Id as string;
    const volume = async (body: Json) => {
      const info = (await postJson(f, `/Items/${id}/PlaybackInfo`, f.tokens.viewer, { EnableDirectPlay: false, ...body })).json;
      const [source] = info.MediaSources as Json[];
      const master = await f.request(source!.TranscodingUrl);
      expect(master.status, master.text).toBe(200);
      const playlist = await f.request(master.text.split("\n").find((line) => line.startsWith("/Videos/"))!);
      const segment = await f.request(playlist.text.split("\n").find((line) => line.startsWith("/Videos/"))!);
      expect(segment.status).toBe(200);
      const file = join(f.dir, "sound.ts");
      writeFileSync(file, segment.body);
      const report = spawnSync("ffmpeg", ["-hide_banner", "-i", file, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr;
      await postJson(f, "/Sessions/Playing/Stopped", f.tokens.viewer, { ItemId: id, MediaSourceId: source!.Id, PlaySessionId: info.PlaySessionId });
      return { track: source!.DefaultAudioStreamIndex, decibels: Number(/mean_volume: (-?[\d.]+) dB/.exec(report)?.[1]) };
    };
    const standard = await volume({});
    expect(standard).toMatchObject({ track: 1 });
    expect(standard.decibels).toBeLessThan(-80);
    const french = await volume({ AudioStreamIndex: 2 });
    expect(french).toMatchObject({ track: 2 });
    expect(french.decibels).toBeGreaterThan(-40);
    // A track that the file does not have keeps the standard one.
    expect(await volume({ AudioStreamIndex: 9 })).toMatchObject({ track: 1 });
  }, 60_000);
});
