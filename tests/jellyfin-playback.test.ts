/**
 * Jellyfin PlaybackInfo, subtitles, playback reports, played
 * state and the Control Jellyfin settings API, through a booted kernel.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { profileAllowsDirectPlay } from "../apps/server/src/jellyfin/playback.js";
import { srtToVtt, vttToSrt } from "../apps/server/src/jellyfin/subtitles.js";
import { postJson, SERVING, startJellyfinFixture, type JellyfinFixture, type Json } from "./support/jellyfin-fixture.js";
import { cleanupTempDirectories } from "./support/temp-directory.js";

const SRT = "1\r\n00:00:01,000 --> 00:00:02,500\r\nHello there\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nSecond line\r\n";

let f: JellyfinFixture;
let movieId: string;
let seriesId: string;
let episodeIds: string[];
let mkvFileId: string;

beforeAll(async () => {
  f = await startJellyfinFixture("tantalar-jf-playback-");
  const movies = (await f.request("/Items?Recursive=true&IncludeItemTypes=Movie", f.tokens.viewer)).json.Items as Json[];
  movieId = movies.find((movie) => movie.Name === "Probe Movie")!.Id;
  const series = (await f.request("/Items?Recursive=true&IncludeItemTypes=Series", f.tokens.viewer)).json.Items as Json[];
  seriesId = series[0]!.Id;
  episodeIds = ((await f.request(`/Shows/${seriesId}/Episodes`, f.tokens.viewer)).json.Items as Json[]).map((episode) => episode.Id);
  mkvFileId = (await f.kernel.db.selectFrom("media_catalog").select("fileId").where("path", "=", f.paths.mkv).executeTakeFirstOrThrow()).fileId;
  await f.kernel.container.resolve(SERVING).invoke("add-external-subtitle", { userId: f.ids.viewer, fileId: mkvFileId, lang: "eng", format: "srt", content: SRT });
}, 120_000);

afterAll(async () => {
  await f?.kernel.shutdown();
  cleanupTempDirectories();
});

const playbackInfo = (token: string | undefined, body: unknown, itemId = movieId) =>
  postJson(f, `/Items/${itemId}/PlaybackInfo`, token, body);
const sourceFor = (sources: Json[], container: string) => sources.find((source) => source.Container === container)!;

describe("PlaybackInfo", () => {
  it("direct-plays every visible version by default, with synthetic paths only", async () => {
    const response = await playbackInfo(f.tokens.viewer, {});
    expect(response.status).toBe(200);
    const { MediaSources: sources, PlaySessionId } = response.json;
    expect(PlaySessionId).toMatch(/^[0-9a-f]{32}$/);
    expect(sources.map((source: Json) => source.Container).sort()).toEqual(["mkv", "mp4"]);
    for (const source of sources as Json[]) {
      expect(source).toMatchObject({ SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false, Protocol: "File" });
      expect(source.Path).toBe(`${source.Id}.${source.Container}`);
      expect(source.TranscodingUrl).toBeUndefined();
      expect(source.DirectStreamUrl).toContain(`/Videos/${movieId}/stream.${source.Container}?Static=true&MediaSourceId=${source.Id}`);
    }
    expect(response.text).not.toContain(f.root);
    expect(response.text).not.toContain("Private");
    // GET works too, and the admin also sees the version in the Private library.
    const admin = await f.request(`/Items/${movieId}/PlaybackInfo`, f.tokens.admin);
    expect(admin.json.MediaSources).toHaveLength(3);
    expect(admin.text).not.toContain(f.root);
  });

  it("transcodes a source that the DeviceProfile cannot direct-play", async () => {
    const DeviceProfile = { DirectPlayProfiles: [{ Container: "mp4,m4v", Type: "Video", VideoCodec: "h264", AudioCodec: "aac,mp3" }] };
    const response = await playbackInfo(f.tokens.viewer, { DeviceProfile, PlaySessionId: "abc123", StartTimeTicks: 20_000_000 });
    const sources = response.json.MediaSources as Json[];
    expect(response.json.PlaySessionId).toBe("abc123");
    expect(sourceFor(sources, "mp4")).toMatchObject({ SupportsDirectPlay: true });
    const mkv = sourceFor(sources, "mkv");
    expect(mkv).toMatchObject({ SupportsDirectPlay: false, SupportsDirectStream: false, SupportsTranscoding: true,
      TranscodingSubProtocol: "hls", TranscodingContainer: "ts" });
    expect(mkv.TranscodingUrl).toBe(`/Videos/${movieId}/master.m3u8?MediaSourceId=${mkv.Id}&PlaySessionId=abc123`
      + `&StartTimeTicks=20000000&api_key=${f.tokens.viewer}`);
  });

  it("honours EnableDirectPlay=false, MaxStreamingBitrate and MediaSourceId", async () => {
    const all = (await playbackInfo(f.tokens.viewer, { EnableDirectPlay: false })).json.MediaSources as Json[];
    expect(all.every((source) => source.SupportsDirectPlay === false && typeof source.TranscodingUrl === "string")).toBe(true);
    const slow = (await playbackInfo(f.tokens.viewer, { MaxStreamingBitrate: 1_000 })).json.MediaSources as Json[];
    expect(slow.every((source) => source.SupportsDirectPlay === false)).toBe(true);
    const mp4 = sourceFor(all, "mp4");
    const one = await playbackInfo(f.tokens.viewer, { MediaSourceId: mp4.Id });
    expect(one.json.MediaSources.map((source: Json) => source.Id)).toEqual([mp4.Id]);
    // The media source ID also works as the item ID.
    expect((await playbackInfo(f.tokens.viewer, {}, mp4.Id)).json.MediaSources).toHaveLength(2);
  });

  it("refuses other users, hidden items and missing tokens", async () => {
    expect((await playbackInfo(f.tokens.viewer, { UserId: f.ids.stranger })).status).toBe(403);
    expect((await f.request(`/Items/${movieId}/PlaybackInfo?UserId=${f.ids.admin}`, f.tokens.viewer)).status).toBe(403);
    expect((await playbackInfo(f.tokens.viewer, { UserId: f.ids.viewer })).status).toBe(200);
    expect((await playbackInfo(f.tokens.stranger, {})).status).toBe(404);
    expect((await playbackInfo(undefined, {})).status).toBe(401);
    expect((await playbackInfo(f.tokens.viewer, {}, "0".repeat(32))).status).toBe(404);
    const adminIds = ((await f.request(`/Items/${movieId}/PlaybackInfo`, f.tokens.admin)).json.MediaSources as Json[]).map((source) => source.Id);
    const viewerIds = ((await playbackInfo(f.tokens.viewer, {})).json.MediaSources as Json[]).map((source) => source.Id);
    const hiddenId = adminIds.find((id) => !viewerIds.includes(id))!;
    expect(hiddenId).toMatch(/^[0-9a-f]{32}$/);
    expect((await playbackInfo(f.tokens.viewer, { MediaSourceId: hiddenId })).status).toBe(404);
  });
});

describe("subtitles", () => {
  it("lists embedded-free streams plus the uploaded SRT as an external track", async () => {
    const mkv = sourceFor((await playbackInfo(f.tokens.viewer, {})).json.MediaSources, "mkv");
    const external = (mkv.MediaStreams as Json[]).filter((stream) => stream.IsExternal);
    expect(external).toEqual([expect.objectContaining({
      IsHearingImpaired: false, IsOriginal: false, SupportsExternalStream: true,
      VideoRange: "Unknown", VideoRangeType: "Unknown",
      Type: "Subtitle", Index: 2, Language: "eng", Codec: "subrip", DeliveryMethod: "External", IsTextSubtitleStream: true,
      DeliveryUrl: `/Videos/${movieId}/${mkv.Id}/Subtitles/2/Stream.vtt?api_key=${f.tokens.viewer}`,
    })]);
    const vtt = await f.request(external[0]!.DeliveryUrl);
    expect(vtt.status).toBe(200);
    expect(vtt.headers.get("content-type")).toContain("text/vtt");
    expect(vtt.text).toBe("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nHello there\n\n2\n00:00:03.000 --> 00:00:04.000\nSecond line\n");
    const srt = await f.request(`/Videos/${movieId}/${mkv.Id}/Subtitles/2/0/Stream.srt`, f.tokens.viewer);
    expect(srt.status).toBe(200);
    expect(srt.text).toContain("00:00:01,000 --> 00:00:02,500");
  });

  it("offers the uploaded SRT in the format that the app asks for", async () => {
    const track = async (SubtitleProfiles: Json[]) => {
      const { json } = await playbackInfo(f.tokens.viewer, { DeviceProfile: { SubtitleProfiles } });
      const stream = (sourceFor(json.MediaSources, "mkv").MediaStreams as Json[]).find((item) => item.IsExternal)!;
      return { codec: stream.Codec, body: (await f.request(stream.DeliveryUrl)).text };
    };
    const external = (...formats: string[]) => formats.map((Format) => ({ Format, Method: "External" }));
    // Findroid. Its PlaylistManager knows only "subrip", "webvtt" and "ass", and its player reads SubRip times only with a comma.
    expect(await track(external("srt", "ass"))).toEqual({ codec: "subrip", body: expect.stringContaining("00:00:01,000 --> 00:00:02,500") });
    // Android TV lists WebVTT first. As in Jellyfin, the format of the file wins over a conversion.
    expect((await track([{ Format: "vtt", Method: "Embed" }, ...external("vtt", "webvtt", "srt", "subrip", "ttml")])).body).toContain("00:00:01,000 -->");
    // Only WebVTT as a separate file.
    expect((await track([{ Format: "srt", Method: "Embed" }, ...external("vtt")])).body).toMatch(/^WEBVTT/);
  });

  it("returns 404 for embedded, unknown and hidden tracks", async () => {
    const mkv = sourceFor((await playbackInfo(f.tokens.viewer, {})).json.MediaSources, "mkv");
    for (const path of [`/Videos/${movieId}/${mkv.Id}/Subtitles/1/Stream.vtt`, `/Videos/${movieId}/${mkv.Id}/Subtitles/9/Stream.vtt`,
      `/Videos/${movieId}/${mkv.Id}/Subtitles/2/Stream.ass`]) {
      expect((await f.request(path, f.tokens.viewer)).status).toBe(404);
    }
    expect((await f.request(`/Videos/${movieId}/${mkv.Id}/Subtitles/2/Stream.vtt`, f.tokens.stranger)).status).toBe(404);
    expect((await f.request(`/Videos/${movieId}/${mkv.Id}/Subtitles/2/Stream.vtt`)).status).toBe(401);
  });

  it("converts between SRT and WebVTT", () => {
    expect(vttToSrt("WEBVTT\n\nNOTE hi\n\n00:01.000 --> 00:02.000 align:start\nA\n")).toBe("1\n00:00:01,000 --> 00:00:02,000\nA\n");
    expect(srtToVtt("WEBVTT\n\n00:01.000 --> 00:02.000\nA\n")).toBe("WEBVTT\n\n00:01.000 --> 00:02.000\nA\n");
  });
});

describe("direct-play profile matching", () => {
  const probe = { streams: [
    { index: 0, type: "video" as const, codec: "hevc", isDefault: true, isForced: false },
    { index: 1, type: "audio" as const, codec: "ac3", rawCodec: "eac3", isDefault: true, isForced: false },
  ] };
  it("matches container, video codec and the raw audio codec", () => {
    expect(profileAllowsDirectPlay([{ Container: "matroska,mkv", VideoCodec: "h265", AudioCodec: "eac3" }], "mkv", probe)).toBe(true);
    expect(profileAllowsDirectPlay([{ Container: "mkv", VideoCodec: "h264" }], "mkv", probe)).toBe(false);
    expect(profileAllowsDirectPlay([{ Container: "mkv", VideoCodec: "hevc", AudioCodec: "ac3" }], "mkv", probe)).toBe(false);
    expect(profileAllowsDirectPlay([{ Container: "mkv", Type: "Audio" }], "mkv", probe)).toBe(false);
    expect(profileAllowsDirectPlay([{ Type: "Video" }], "mkv", probe)).toBe(true);
  });
});

describe("playback reports", () => {
  const sessions = async () => ((await f.kernel.container.resolve(SERVING).invoke("playback-sessions", {})) as { sessions: Json[] }).sessions;

  it("accepts Findroid playing-item reports with the same grants and resume handling", async () => {
    const path = `/PlayingItems/${movieId}`;
    const progress = path + "/Progress?positionTicks=4000000&isPaused=false";
    expect((await f.request(path, undefined, { method: "POST" })).status).toBe(401);
    expect((await f.request(progress, f.tokens.stranger, { method: "POST" })).status).toBe(404);
    expect((await f.request(path, f.tokens.viewer, { method: "POST" })).status).toBe(204);
    expect((await f.request(progress, f.tokens.viewer, { method: "POST" })).status).toBe(204);
    const position = async () => (await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.PlaybackPositionTicks;
    expect(await position()).toBe(4_000_000);
    expect((await f.request(path + "?positionTicks=6000000", f.tokens.viewer, { method: "DELETE" })).status).toBe(204);
    expect(await position()).toBe(6_000_000);
    expect((await sessions()).filter((session) => session.userId === f.ids.viewer && session.endedAt === null)).toEqual([]);
  });

  it("opens a direct session, stores progress and closes on stop", async () => {
    const mkv = sourceFor((await playbackInfo(f.tokens.viewer, {})).json.MediaSources, "mkv");
    const report = { ItemId: movieId, MediaSourceId: mkv.Id, PlaySessionId: "report-1", PlayMethod: "DirectPlay" };
    expect((await postJson(f, "/Sessions/Playing", f.tokens.viewer, { ...report, PositionTicks: 0 })).status).toBe(204);
    const open = (await sessions()).filter((session) => session.userId === f.ids.viewer && session.endedAt === null);
    expect(open).toEqual([expect.objectContaining({ mode: "direct", fileId: mkvFileId, state: "playing" })]);

    expect((await postJson(f, "/Sessions/Playing/Progress", f.tokens.viewer, { ...report, PositionTicks: 15_000_000 })).status).toBe(204);
    const resume = await f.kernel.container.resolve(SERVING).invoke("resume-point", { userId: f.ids.viewer, fileId: mkvFileId }) as Json;
    expect(resume.resumePoint.positionMs).toBe(1_500);
    expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.PlaybackPositionTicks).toBe(15_000_000);
    // A seek back is the truth.
    await postJson(f, "/Sessions/Playing/Progress", f.tokens.viewer, { ...report, PositionTicks: 5_000_000 });
    expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.PlaybackPositionTicks).toBe(5_000_000);
    expect((await postJson(f, "/Sessions/Playing/Ping?PlaySessionId=report-1", f.tokens.viewer, {})).status).toBe(204);

    expect((await postJson(f, "/Sessions/Playing/Stopped", f.tokens.viewer, { ...report, PositionTicks: 25_000_000 })).status).toBe(204);
    expect((await sessions()).filter((session) => session.userId === f.ids.viewer && session.endedAt === null)).toEqual([]);
    expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.PlaybackPositionTicks).toBe(25_000_000);
  });

  it("asks only for the reported title, never for the complete library", async () => {
    const { container } = f.kernel, calls: string[] = [];
    const resolve = container.resolve.bind(container);
    container.resolve = (capability) => {
      const provider = resolve(capability);
      return { pluginId: provider.pluginId, capability, invoke: (operation, payload) => { calls.push(operation); return provider.invoke(operation, payload); } };
    };
    const mp4 = sourceFor((await playbackInfo(f.tokens.viewer, {})).json.MediaSources, "mp4");
    try {
      const report = { ItemId: movieId, MediaSourceId: mp4.Id, PlaySessionId: "report-2" };
      expect((await postJson(f, "/Sessions/Playing", f.tokens.viewer, report)).status).toBe(204);
      expect((await postJson(f, "/Sessions/Playing/Progress", f.tokens.viewer, { ...report, PositionTicks: 7_000_000 })).status).toBe(204);
      expect((await postJson(f, "/Sessions/Playing/Stopped", f.tokens.viewer, { ...report, PositionTicks: 7_000_000 })).status).toBe(204);
      expect((await f.request(`/UserPlayedItems/${episodeIds[0]}`, f.tokens.viewer, { method: "POST" })).json).toMatchObject({ Played: true });
      expect((await f.request(`/UserPlayedItems/${episodeIds[0]}`, f.tokens.viewer, { method: "DELETE" })).json).toMatchObject({ Played: false });
      expect(calls).toContain("set-resume");
      expect(calls).toContain("set-watched");
      expect(calls).not.toContain("browse");
      // A media source of a hidden library, and an item with the source of another item.
      expect((await postJson(f, "/Sessions/Playing/Progress", f.tokens.stranger, { ...report, ItemId: mp4.Id, PositionTicks: 1 })).status).toBe(404);
      expect((await postJson(f, "/Sessions/Playing/Progress", f.tokens.viewer, { ...report, ItemId: episodeIds[0], PositionTicks: 1 })).status).toBe(404);
      // Old clients send the media source as the item.
      expect((await postJson(f, "/Sessions/Playing/Progress", f.tokens.viewer, { ItemId: mp4.Id, PlaySessionId: "report-3", PositionTicks: 7_000_000 })).status).toBe(204);
      await postJson(f, "/Sessions/Playing/Stopped", f.tokens.viewer, { ItemId: mp4.Id, PlaySessionId: "report-3" });
    } finally { container.resolve = resolve; }
  });

  it("refuses reports for hidden items or another user", async () => {
    expect((await postJson(f, "/Sessions/Playing", f.tokens.stranger, { ItemId: movieId })).status).toBe(404);
    expect((await postJson(f, "/Sessions/Playing/Progress", f.tokens.viewer, { ItemId: movieId, UserId: f.ids.admin, PositionTicks: 1 })).status).toBe(403);
    expect((await postJson(f, "/Sessions/Playing", undefined, { ItemId: movieId })).status).toBe(401);
  });

  it("closes and rejects Ping when the viewer's library grant is revoked", async () => {
    expect((await postJson(f, "/Sessions/Playing", f.tokens.viewer, { ItemId: movieId, PlaySessionId: "ping-revoke" })).status).toBe(204);
    await f.grant(["Shows"]);
    try {
      expect((await postJson(f, "/Sessions/Playing/Ping", f.tokens.viewer, { PlaySessionId: "ping-revoke" })).status).toBe(404);
      const live = ((await f.kernel.container.resolve(SERVING).invoke("playback-sessions", {})) as { sessions: Json[] }).sessions
        .filter((session) => session.endedAt === null && session.userId === f.ids.viewer && session.mode === "direct");
      expect(live).toHaveLength(0);
    } finally {
      await f.grant(["Films", "Shows"]);
    }
  });
});

describe("played items", () => {
  it("marks a movie played and unplayed", async () => {
    const played = await postJson(f, `/Users/${f.ids.viewer}/PlayedItems/${movieId}`, f.tokens.viewer, {});
    expect(played.status).toBe(200);
    expect(played.json).toMatchObject({ Played: true, PlayCount: 1, PlaybackPositionTicks: 0, ItemId: movieId });
    expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.Played).toBe(true);
    const unplayed = await postJson(f, `/UserPlayedItems/${movieId}`, f.tokens.viewer, {}, "DELETE");
    expect(unplayed.json).toMatchObject({ Played: false, PlayCount: 0, PlaybackPositionTicks: 0 });
  });

  it("shares Tantalar watched state across versions, keeps a rewatch resumable and clears on unplayed", async () => {
    const serving = f.kernel.container.resolve(SERVING);
    const userData = async () => (await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData as Json;
    const { itemKey } = await f.kernel.db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", mkvFileId).executeTakeFirstOrThrow();
    // Every visible version of the movie reports the same state.
    const watchedFiles = async () => ((await serving.invoke("browse", { userId: f.ids.viewer })) as { items: Json[] }).items
      .filter((item) => item.itemKey === itemKey).map((item) => item.watched);
    await serving.invoke("set-watched", { userId: f.ids.viewer, fileId: mkvFileId, watched: true });
    expect(await userData()).toMatchObject({ Played: true, PlayCount: 1, PlaybackPositionTicks: 0 });
    // A rewatch keeps Played and resumes in Jellyfin clients.
    await serving.invoke("set-resume", { userId: f.ids.viewer, fileId: mkvFileId, positionMs: 1000, durationMs: 4000 });
    expect(await userData()).toMatchObject({ Played: true, PlaybackPositionTicks: 10_000_000 });
    await postJson(f, `/UserPlayedItems/${movieId}`, f.tokens.viewer, {}, "DELETE");
    expect(await userData()).toMatchObject({ Played: false, PlaybackPositionTicks: 0 });
    expect((await watchedFiles()).every((watched) => watched === false)).toBe(true);
    await postJson(f, `/Users/${f.ids.viewer}/PlayedItems/${movieId}`, f.tokens.viewer, {});
    const files = await watchedFiles();
    expect(files.length).toBeGreaterThan(1);
    expect(files.every((watched) => watched === true)).toBe(true);
    await postJson(f, `/UserPlayedItems/${movieId}`, f.tokens.viewer, {}, "DELETE");
  });

  it("marks every visible episode of a series", async () => {
    const played = await postJson(f, `/UserPlayedItems/${seriesId}?userId=${f.ids.viewer}`, f.tokens.viewer, {});
    expect(played.json).toMatchObject({ Played: true, UnplayedItemCount: 0 });
    for (const id of episodeIds) expect((await f.request(`/Items/${id}`, f.tokens.viewer)).json.UserData.Played).toBe(true);
    const unplayed = await postJson(f, `/Users/${f.ids.viewer}/PlayedItems/${seriesId}`, f.tokens.viewer, {}, "DELETE");
    expect(unplayed.json).toMatchObject({ Played: false, UnplayedItemCount: 2 });
  });

  it("refuses another user's path and hidden items", async () => {
    expect((await postJson(f, `/Users/${f.ids.admin}/PlayedItems/${movieId}`, f.tokens.viewer, {})).status).toBe(403);
    expect((await postJson(f, `/UserPlayedItems/${movieId}`, f.tokens.stranger, {})).status).toBe(404);
  });
});

describe("saved state from an app that was offline", () => {
  const state = async (itemId: string, token = f.tokens.viewer) => (await f.request(`/UserItems/${itemId}/UserData`, token)).json as Json;
  const save = (itemId: string, body: Json) => postJson(f, `/UserItems/${itemId}/UserData?userId=${f.ids.viewer}`, f.tokens.viewer, body);

  it("saves the position, the played mark and the heart of a download", async () => {
    // Findroid sends these three values for each download when it is online again.
    const position = await save(movieId, { PlaybackPositionTicks: 4_000_000, IsFavorite: true, Played: false });
    expect(position.status).toBe(200);
    expect(position.json).toMatchObject({ ItemId: movieId, PlaybackPositionTicks: 4_000_000, IsFavorite: true, Played: false });
    expect(await state(movieId)).toEqual(position.json);
    expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData).toMatchObject({ PlaybackPositionTicks: 4_000_000, IsFavorite: true });
    // Only this account has the change.
    expect(await state(movieId, f.tokens.admin)).toMatchObject({ PlaybackPositionTicks: 0, IsFavorite: false });

    // A value that is not in the message stays.
    expect((await save(movieId, { Played: true })).json).toMatchObject({ Played: true, IsFavorite: true });
    const again = await postJson(f, `/Users/${f.ids.viewer}/Items/${movieId}/UserData`, f.tokens.viewer, { PlaybackPositionTicks: 0, IsFavorite: false, Played: false });
    expect(again.json).toMatchObject({ PlaybackPositionTicks: 0, IsFavorite: false, Played: false });
    const episode = await save(episodeIds[0]!, { PlaybackPositionTicks: 0, IsFavorite: false, Played: true });
    expect(episode.json).toMatchObject({ Played: true, ItemId: episodeIds[0] });
    await save(episodeIds[0]!, { Played: false });
  });

  it("leaves the heart of a show alone when an offline episode reports its own", async () => {
    // Findroid sends the heart that the episode had at the time of the download, not a choice of the person.
    expect((await postJson(f, `/UserFavoriteItems/${seriesId}`, f.tokens.viewer, {})).json.IsFavorite).toBe(true);
    const played = await save(episodeIds[0]!, { PlaybackPositionTicks: 4_000_000, IsFavorite: false, Played: false });
    expect(played.json).toMatchObject({ PlaybackPositionTicks: 4_000_000 });
    expect(await state(seriesId)).toMatchObject({ IsFavorite: true });
    await postJson(f, `/UserFavoriteItems/${seriesId}`, f.tokens.viewer, {}, "DELETE");
    await save(episodeIds[0]!, { PlaybackPositionTicks: 0, IsFavorite: true, Played: false });
    expect(await state(seriesId)).toMatchObject({ IsFavorite: false });
  });

  it("refuses another user's path and hidden items", async () => {
    expect((await postJson(f, `/UserItems/${movieId}/UserData?userId=${f.ids.admin}`, f.tokens.viewer, { Played: true })).status).toBe(403);
    expect((await postJson(f, `/Users/${f.ids.admin}/Items/${movieId}/UserData`, f.tokens.viewer, { Played: true })).status).toBe(403);
    expect((await postJson(f, `/UserItems/${movieId}/UserData`, f.tokens.stranger, { Played: true })).status).toBe(404);
    expect((await f.request(`/UserItems/${movieId}/UserData`, f.tokens.stranger)).status).toBe(404);
    expect((await postJson(f, `/UserItems/${movieId}/UserData`, undefined, { Played: true })).status).toBe(401);
  });
});

describe("favourites", () => {
  const preferences = async () => {
    const row = await f.kernel.db.selectFrom("ui_preferences").select("preferences").where("userId", "=", f.ids.viewer).executeTakeFirst();
    return row ? (typeof row.preferences === "string" ? JSON.parse(row.preferences) : row.preferences) as Json : {};
  };
  const save = async (value: Json) => {
    const row = { preferences: JSON.stringify(value), updatedAt: new Date().toISOString() };
    await f.kernel.db.insertInto("ui_preferences").values({ userId: f.ids.viewer, ...row }).onConflict((oc) => oc.column("userId").doUpdateSet(row)).execute();
  };
  const favourites = async (query = "Filters=IsFavorite") =>
    (await f.request(`/Items?Recursive=true&IncludeItemTypes=Movie,Series,Episode&${query}`, f.tokens.viewer)).json as Json;

  it("saves the heart button of an app in the Favourites of Media", async () => {
    await save({ density: "compact" });
    const liked = await postJson(f, `/UserFavoriteItems/${movieId}`, f.tokens.viewer, {});
    expect(liked.status).toBe(200);
    expect(liked.json).toMatchObject({ IsFavorite: true, ItemId: movieId, Played: false });
    const { itemKey } = await f.kernel.db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", mkvFileId).executeTakeFirstOrThrow();
    expect(await preferences()).toEqual({ density: "compact", mediaFavourites: { version: 1, items: [
      { key: `movie:${itemKey}`, fileId: expect.any(String), title: "Probe Movie" },
    ] } });
    expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.IsFavorite).toBe(true);
    // Only this account has the favourite.
    expect((await f.request(`/Items/${movieId}`, f.tokens.admin)).json.UserData.IsFavorite).toBe(false);
    // A second press saves no second entry.
    expect((await postJson(f, `/Users/${f.ids.viewer}/FavoriteItems/${movieId}`, f.tokens.viewer, {})).json.IsFavorite).toBe(true);
    expect((await preferences()).mediaFavourites.items).toHaveLength(1);

    const removed = await postJson(f, `/UserFavoriteItems/${movieId}`, f.tokens.viewer, {}, "DELETE");
    expect(removed.json).toMatchObject({ IsFavorite: false });
    expect((await preferences()).mediaFavourites.items).toEqual([]);
  });

  it("lists the Favourites of Media in an app, with a show as one title", async () => {
    const catalog = await f.kernel.db.selectFrom("media_catalog").select(["fileId", "itemKey", "path"]).execute();
    const episode = catalog.find((file) => file.path.includes("S01E01"))!;
    await save({ mediaFavourites: { version: 1, items: [
      { key: "movie:earlier-key", fileId: mkvFileId, title: "Probe Movie" },
      { key: "series:earlier-key", fileId: episode.fileId, title: "Fixture Show" },
    ] } });
    const list = await favourites();
    expect((list.Items as Json[]).map((item) => item.Id).sort()).toEqual([movieId, seriesId].sort());
    expect((list.Items as Json[]).every((item) => item.UserData.IsFavorite)).toBe(true);
    expect((await favourites("IsFavorite=true")).TotalRecordCount).toBe(2);
    expect((await favourites("IsFavorite=false")).Items).toEqual([]);

    // The heart of an episode is the heart of its show.
    expect((await f.request(`/Items/${episodeIds[1]}`, f.tokens.viewer)).json.UserData.IsFavorite).toBe(true);
    const removed = await postJson(f, `/UserFavoriteItems/${episodeIds[1]}`, f.tokens.viewer, {}, "DELETE");
    expect(removed.json.IsFavorite).toBe(false);
    expect((await preferences()).mediaFavourites.items.map((item: Json) => item.title)).toEqual(["Probe Movie"]);
    expect(((await favourites("IsFavorite=false")).Items as Json[]).map((item) => item.Id).sort()).toEqual([seriesId, ...episodeIds].sort());
  });

  it("answers with the saved state when the list is full or damaged, and does not change it", async () => {
    const full = { version: 1, items: Array.from({ length: 500 }, (_, index) => ({ key: `movie:other-${index}`, fileId: `other-${index}`, title: `Other ${index}` })) };
    const damaged = { version: 2, items: [{ later: "format" }] };
    for (const mediaFavourites of [full, damaged]) {
      await save({ mediaFavourites });
      const answer = await postJson(f, `/UserFavoriteItems/${movieId}`, f.tokens.viewer, {});
      expect(answer.status).toBe(200);
      expect(answer.json.IsFavorite).toBe(false);
      expect((await preferences()).mediaFavourites).toEqual(mediaFavourites);
    }
    await save({});
  });

  it("refuses another user's path and hidden items", async () => {
    expect((await postJson(f, `/Users/${f.ids.admin}/FavoriteItems/${movieId}`, f.tokens.viewer, {})).status).toBe(403);
    expect((await postJson(f, `/UserFavoriteItems/${movieId}`, f.tokens.stranger, {})).status).toBe(404);
    expect((await postJson(f, `/UserFavoriteItems/${movieId}`, undefined, {})).status).toBe(401);
  });
});

it("keeps the display settings of an app for each account", async () => {
  const path = "/DisplayPreferences/usersettings?client=emby";
  const first = (await f.request(path, f.tokens.viewer)).json as Json;
  expect(first).toMatchObject({ Id: "usersettings", Client: "emby", SortOrder: "Ascending", CustomPrefs: {} });
  const saved = await postJson(f, path, f.tokens.viewer, { ...first, SortOrder: "Descending", ScrollDirection: "Sideways", PrimaryImageHeight: "big",
    CustomPrefs: { homesection0: "RESUME", skipBackLength: "5000", empty: null, wrong: { a: 1 } } });
  expect(saved.status).toBe(204);
  expect((await f.request(path, f.tokens.viewer)).json).toEqual({ ...first, SortOrder: "Descending",
    CustomPrefs: { homesection0: "RESUME", skipBackLength: "5000", empty: null } });
  // Another view, another app and another account have their own settings.
  for (const other of ["/DisplayPreferences/library?client=emby", "/DisplayPreferences/usersettings?client=jellyfin-androidtv"]) {
    expect((await f.request(other, f.tokens.viewer)).json).toMatchObject({ SortOrder: "Ascending", CustomPrefs: {} });
  }
  expect((await f.request(path, f.tokens.admin)).json.CustomPrefs).toEqual({});
  // The settings of the web app stay.
  await postJson(f, `/UserFavoriteItems/${movieId}`, f.tokens.viewer, {});
  await postJson(f, "/DisplayPreferences/library?client=emby", f.tokens.viewer, { CustomPrefs: { PosterSize: "LARGE" } });
  expect((await f.request(`/Items/${movieId}`, f.tokens.viewer)).json.UserData.IsFavorite).toBe(true);
  expect((await f.request(path, f.tokens.viewer)).json.CustomPrefs.homesection0).toBe("RESUME");
  await postJson(f, `/UserFavoriteItems/${movieId}`, f.tokens.viewer, {}, "DELETE");
});

it("keeps the saved display settings of an account small", async () => {
  const view = (name: string) => `/DisplayPreferences/${name}?client=size-test`;
  const prefs = (entries: number) => ({ CustomPrefs: Object.fromEntries(Array.from({ length: entries }, (_, index) => [`p${index}`, "x".repeat(1_000)])) });
  await postJson(f, view("first"), f.tokens.viewer, { CustomPrefs: { mark: "first" } });
  for (let index = 0; index < 8; index++) expect((await postJson(f, view(`big-${index}`), f.tokens.viewer, prefs(50))).status).toBe(204);
  const custom = async (name: string) => Object.keys((await f.request(view(name), f.tokens.viewer)).json.CustomPrefs).length;
  // The oldest views go first.
  expect(await custom("first")).toBe(0);
  expect(await custom("big-7")).toBe(50);
  const row = await f.kernel.db.selectFrom("ui_preferences").select("preferences").where("userId", "=", f.ids.viewer).executeTakeFirstOrThrow();
  expect((typeof row.preferences === "string" ? row.preferences : JSON.stringify(row.preferences)).length).toBeLessThan(300_000);
  // One view that is too large changes nothing.
  expect((await postJson(f, view("huge"), f.tokens.viewer, { CustomPrefs: Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`p${index}`, "\u0001".repeat(1_000)])) })).status).toBe(204);
  expect(await custom("huge")).toBe(0);
  expect(await custom("big-7")).toBe(50);
});

it("sends the test data for the automatic quality of Swiftfin", async () => {
  const size = async (query: string, token: string | undefined = f.tokens.viewer) => {
    const response = await fetch(`${f.jf}/Playback/BitrateTest${query}`, { headers: token ? { "x-emby-token": token } : {} });
    return { status: response.status, bytes: (await response.arrayBuffer()).byteLength, type: response.headers.get("content-type") };
  };
  expect(await size("?size=1000000")).toEqual({ status: 200, bytes: 1_000_000, type: "application/octet-stream" });
  expect((await size("")).bytes).toBe(102_400);
  for (const wrong of ["0", "100000001", "-1", "1.5", "x"]) expect((await size(`?size=${wrong}`)).status).toBe(400);
  expect((await size("?size=1000", "")).status).toBe(401);
});

it("gives suggestions for the first page of Findroid", async () => {
  const get = async (path: string) => (await f.request(path, f.tokens.viewer)).json as Json;
  // Findroid shows an error on its first page when it gets no suggestions.
  const all = await get("/Items/Suggestions?limit=10&type=Movie&type=Series");
  expect((all.Items as Json[]).map((item) => item.Type).sort()).toEqual(["Movie", "Series"]);
  expect((await get(`/Users/${f.ids.viewer}/Suggestions?limit=10&type=Series`)).Items.map((item: Json) => item.Id)).toEqual([seriesId]);
  expect((await get("/Items/Suggestions?limit=1&type=Movie&type=Series")).Items).toHaveLength(1);
});

it("answers the lists that Swiftfin asks for on a page", async () => {
  const get = async (path: string) => (await f.request(path, f.tokens.viewer)).json as Json;
  expect((await get(`/Items/Filters2?IncludeItemTypes=Movie`))).toEqual({ Genres: [], Tags: [], AudioLanguages: [], SubtitleLanguages: [] });
  expect((await get(`/Videos/${movieId}/AdditionalParts`)).Items).toEqual([]);
  expect((await get(`/Items/${movieId}/Collections`)).Items).toEqual([]);
});

it("answers the Android TV app that a title has no intros", async () => {
  const intros = await f.request(`/Items/${movieId}/Intros`, f.tokens.viewer);
  expect(intros.status).toBe(200);
  expect(intros.json).toEqual({ Items: [], TotalRecordCount: 0, StartIndex: 0 });
});

describe("Control Jellyfin settings API", () => {
  const api = (path: string, init: RequestInit = {}) => fetch(`${f.control}${path}`, init);

  it("reports listener status and devices without token hashes", async () => {
    const response = await api("/api/v1/system/jellyfin", { headers: f.adminHeaders });
    expect(response.status).toBe(200);
    const body = await response.json() as Json;
    expect(body).toMatchObject({ enabled: true, listening: true, serverName: "Playback Den", serverId: expect.stringMatching(/^[0-9a-f]{32}$/),
      port: Number(new URL(f.jf).port), address: f.jf, remote: { enabled: false, publicUrl: null, lastRequestAt: null } });
    expect(body.devices.map((device: Json) => device.username).sort()).toEqual(["jf-admin", "jf-stranger", "jf-viewer"]);
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/tokenHash|token_hash/);
    for (const token of Object.values(f.tokens)) expect(text).not.toContain(token);
    expect(body.devices[0]).toMatchObject({ active: true, client: "Vitest", deviceName: "Runner" });
  });

  it("needs an admin session and CSRF, then revokes the device on the next request", async () => {
    expect((await api("/api/v1/system/jellyfin")).status).toBe(401);
    const session = await f.kernel.auth.createSession(f.ids.viewer);
    expect((await api("/api/v1/system/jellyfin", { headers: { cookie: `tantalar_session=${session.token}` } })).status).toBe(403);
    const state = await (await api("/api/v1/system/jellyfin", { headers: f.adminHeaders })).json() as Json;
    const stranger = state.devices.find((device: Json) => device.username === "jf-stranger");
    const noCsrf = { cookie: f.adminHeaders.cookie!.split(";")[0]! };
    expect((await api(`/api/v1/system/jellyfin/devices/${stranger.id}/revoke`, { method: "POST", headers: noCsrf })).status).toBe(403);
    expect((await api("/api/v1/system/jellyfin/devices/missing/revoke", { method: "POST", headers: f.adminHeaders, body: "{}" })).status).toBe(404);
    expect((await f.request("/UserViews", f.tokens.stranger)).status).toBe(200);
    const revoked = await api(`/api/v1/system/jellyfin/devices/${stranger.id}/revoke`, { method: "POST", headers: f.adminHeaders, body: "{}" });
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as Json).devices.find((device: Json) => device.id === stranger.id)).toMatchObject({ active: false });
    expect((await f.request("/UserViews", f.tokens.stranger)).status).toBe(401);
    const audit = await f.kernel.db.selectFrom("audit_log").selectAll().where("targetId", "=", stranger.id).where("action", "=", "jellyfin.device_token.revoked").execute();
    expect(audit).toEqual([expect.objectContaining({ action: "jellyfin.device_token.revoked", actorUsername: "jf-admin" })]);
  });
});
