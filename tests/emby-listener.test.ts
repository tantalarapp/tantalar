/**
 * The Emby listener on a real server: sign-in the way Emby apps do it, the home
 * page, playback, progress and settings, and the wall between the Jellyfin and
 * the Emby listener. The requests repeat what the official Emby web client
 * 4.10.3 sent to Tantalar.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { cleanupTempDirectories } from "./support/temp-directory.js";
import { SERVING, startJellyfinFixture, type JellyfinFixture, type Json } from "./support/jellyfin-fixture.js";

let fixture: JellyfinFixture;
let token: string;
let user: string;
let movie: Json;

const APP = "X-Emby-Client=Emby+Web&X-Emby-Device-Name=Chrome&X-Emby-Device-Id=emby-device&X-Emby-Client-Version=4.10.3.0";

async function call(path: string, init: RequestInit & { token?: string | null; base?: string } = {}) {
  const { token: own, base, ...rest } = init;
  const sent = own === undefined ? token : own;
  const response = await fetch(`${base ?? fixture.emby}${path}`, { ...rest, headers: { ...(sent ? { "x-emby-token": sent } : {}), ...(rest.headers as Record<string, string>) } });
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body, text: body.toString("utf8"), get json() { return JSON.parse(body.toString("utf8")) as Json; } };
}
/** Emby web clients send JSON as plain text, which a browser sends without a preflight request. */
const report = (path: string, body: unknown) => call(`${path}${path.includes("?") ? "&" : "?"}reqformat=json`,
  { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(body) });
const signIn = (username: string, password: string, app = APP) => call(`/emby/Users/authenticatebyname?${app}`, {
  method: "POST", token: null, headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" }, body: new URLSearchParams({ Username: username, Pw: password }).toString(),
});
const items = async (query: string) => (await call(`/emby/Users/${user}/Items?${query}`)).json;
const control = (path: string, init: RequestInit = {}) => fetch(`${fixture.control}${path}`, { ...init, headers: fixture.adminHeaders });

beforeAll(async () => {
  fixture = await startJellyfinFixture("tantalar-emby-");
  const login = await signIn("jf-viewer", "password-jf-viewer-1");
  expect(login.status, login.text).toBe(200);
  token = login.json.AccessToken;
  user = login.json.User.Id;
  movie = (await items("Recursive=true&IncludeItemTypes=Movie&Fields=MediaSources")).Items[0];
}, 120_000);

afterAll(async () => {
  await fixture?.kernel.shutdown();
  cleanupTempDirectories();
});

describe("discovery and sign-in", () => {
  it("answers as an Emby server, with and without the /emby prefix", async () => {
    for (const prefix of ["", "/emby", "/Emby"]) {
      const info = await call(`${prefix}/System/Info/Public`, { token: null });
      expect(info.json).toMatchObject({ ServerName: "Emby Den", Version: "4.10.3.0", LocalAddress: fixture.emby });
      expect(info.json).not.toHaveProperty("ProductName");
      expect((await call(`${prefix}/System/Ping`, { token: null })).text).toBe("Emby Server");
    }
    expect((await call("/embyx/System/Ping", { token: null })).status).toBe(404);
    const jellyfin = await call("/System/Info/Public", { token: null, base: fixture.jf });
    expect(jellyfin.json.Id).not.toBe((await call("/emby/System/Info/Public", { token: null })).json.Id);
    // The Jellyfin listener does not know the Emby prefix.
    expect((await call("/emby/System/Info/Public", { token: null, base: fixture.jf })).status).toBe(404);
  });

  it("answers the files that an app reads before it accepts an address, as Tantalar", async () => {
    for (const path of ["/", "/emby", "/web", "/web/", "/emby/web", "/emby/web/", "/emby/web/index.html"]) {
      const res = await call(path, { token: null });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toContain("text/html");
      expect(res.text, path).toContain("This address is for Emby apps");
    }
    expect((await call("/emby/web/manifest.json", { token: null })).json.name).toBe("Tantalar");
    expect((await call("/emby/web/strings/en-US.json", { token: null })).json).toEqual({});
    expect((await call("/emby/web/app.js", { token: null })).status).toBe(404);
  });

  it("lets a web app from another origin read the answers, also a refusal", async () => {
    const preflight = await call("/emby/Users/Me", { method: "OPTIONS", token: null, headers: { origin: "https://app.example.test", "access-control-request-headers": "x-emby-token" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("X-Emby-Token");
    const refused = await call("/emby/Users/Me", { token: null });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("access-control-allow-origin")).toBe("*");
    // No cookie sign-in exists, so credentials stay forbidden for other origins.
    expect(refused.headers.get("access-control-allow-credentials")).toBeNull();
    expect((await call("/System/Info/Public", { token: null, base: fixture.jf })).headers.get("access-control-allow-origin")).toBeNull();
  });

  it("takes the app and the token from the headers or the query", async () => {
    expect((await call(`/emby/Users/${user}?X-Emby-Token=${token}`, { token: null })).status).toBe(200);
    expect((await call(`/emby/Users/${user}?api_key=${token}`, { token: null })).status).toBe(200);
    const header = await call("/emby/Users/AuthenticateByName", {
      method: "POST", token: null,
      headers: { "content-type": "application/json", "x-emby-authorization": 'MediaBrowser Client="Emby for Android", Device="Phone", DeviceId="phone-1", Version="3.4"' },
      body: JSON.stringify({ Username: "jf-stranger", Pw: "password-jf-stranger-1" }),
    });
    expect(header.status).toBe(200);
    const listed = await (await control("/api/v1/system/emby")).json() as Json;
    expect(listed.devices.map((device: Json) => [device.username, device.client, device.deviceName, device.clientVersion]).sort()).toEqual([
      ["jf-stranger", "Emby for Android", "Phone", "3.4"], ["jf-viewer", "Emby Web", "Chrome", "4.10.3.0"],
    ]);
  });

  it("refuses a wrong password, a missing device ID and broken JSON", async () => {
    expect(await signIn("jf-viewer", "wrong")).toMatchObject({ status: 401, text: "Invalid username or password." });
    expect((await signIn("jf-viewer", "password-jf-viewer-1", "X-Emby-Client=x")).status).toBe(401);
    expect((await call("/emby/Sessions/Playing?reqformat=json", { method: "POST", headers: { "content-type": "text/plain" }, body: "{" })).status).toBe(400);
  });

  it("keeps the tokens of the two listeners apart", async () => {
    expect((await call("/Users/Me", { token, base: fixture.jf })).status).toBe(401);
    expect((await call("/emby/Users/Me", { token: fixture.tokens.viewer })).status).toBe(401);
    // A second sign-in with the same device ID on the other listener ends nothing here.
    const jellyfin = await fetch(`${fixture.jf}/Users/AuthenticateByName`, { method: "POST",
      headers: { "content-type": "application/json", authorization: 'MediaBrowser Client="Vitest", Device="Runner", DeviceId="emby-device", Version="1"' },
      body: JSON.stringify({ Username: "jf-viewer", Pw: "password-jf-viewer-1" }) });
    expect(jellyfin.status).toBe(200);
    expect((await call(`/emby/Users/${user}`)).status).toBe(200);
  });
});

describe("browsing", () => {
  it("gives the home sections and their items, only for granted libraries", async () => {
    const sections = (await call(`/emby/Users/${user}/HomeSections`)).json as unknown as Json[];
    expect(sections.map((section) => section.SectionType)).toEqual(["userviews", "resume", "nextup", "latestmedia", "latestmedia"]);
    expect(JSON.stringify(sections)).not.toContain("Private");
    const rows = Object.fromEntries(await Promise.all(sections.map(async (section) =>
      [section.Name, (await call(`/emby/Users/${user}/Sections/${section.Id}/Items`)).json])));
    expect(rows["My Media"].Items.map((item: Json) => item.Name).sort()).toEqual(["Films", "Shows"]);
    expect(rows["Latest Films"].Items.map((item: Json) => item.Name)).toEqual(["Probe Movie"]);
    expect(rows["Latest Films"].TotalRecordCount).toBe(1);
    expect((await call(`/emby/Users/${user}/Sections/unknown/Items`)).status).toBe(404);
    expect((await call(`/emby/Users/${user}/HomeSections`, { token: null })).status).toBe(401);
    expect((await call(`/emby/Users/${fixture.ids.admin.replaceAll("-", "")}/HomeSections`)).status).toBe(403);
  });

  it("names the tabs of a library, and applies the item filters that Emby apps send", async () => {
    const views = (await call(`/emby/Users/${user}/Views`)).json.Items as Json[];
    expect(Object.fromEntries(views.map((view) => [view.CollectionType, view.Subviews]))).toEqual({ movies: ["movies"], tvshows: ["series", "episodes"] });
    const shows = views.find((view) => view.CollectionType === "tvshows")!;
    expect((await items(`ParentId=${shows.Id}&Recursive=true&IsFolder=false`)).Items.map((item: Json) => item.Type)).toEqual(["Episode", "Episode"]);
    expect((await items(`ParentId=${shows.Id}&Recursive=true&IsFolder=false&IsSpecialEpisode=true`)).Items).toEqual([]);
    expect((await items("Recursive=true&WasSearched=true")).Items).toEqual([]);
    expect((await items("Recursive=true&SearchTerm=Fixture&IncludeItemTypes=Series")).Items.map((item: Json) => item.Name)).toEqual(["Fixture Show"]);
  });

  it("answers an empty list for what Tantalar does not keep, and only to a signed-in app", async () => {
    for (const path of ["/Artists", "/Tags", "/LiveTv/Programs", "/ItemTypes", `/Items/${movie.Id}/CriticReviews`]) {
      expect((await call(`/emby${path}`)).json, path).toMatchObject({ Items: [], TotalRecordCount: 0 });
      expect((await call(`/emby${path}`, { token: null })).status, path).toBe(401);
    }
    expect((await call("/emby/Items/Prefixes")).json).toEqual([]);
  });

  it("saves the settings of an app for the account", async () => {
    const path = `/emby/UserSettings/${user}`;
    expect((await call(path)).json).toEqual({});
    expect((await report(path, { homesection0: "resume", theme: "dark", bad: { nested: true } })).status).toBe(204);
    expect((await report(`${path}/Partial`, { theme: null, "movies-sortBy": "SortName" })).status).toBe(204);
    expect((await call(path)).json).toEqual({ homesection0: "resume", "movies-sortBy": "SortName" });
    expect((await call(`/emby/UserSettings/${fixture.ids.admin.replaceAll("-", "")}`)).status).toBe(403);
    // Settings that are too large are not saved.
    await report(path, Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`k${index}`, "v"])));
    expect((await call(path)).json).toHaveProperty("homesection0");
  });
});

describe("playback", () => {
  const PROFILE = { DirectPlayProfiles: [{ Type: "Video", Container: "mkv,mp4", VideoCodec: "h264", AudioCodec: "aac" }],
    TranscodingProfiles: [{ Type: "Video", Container: "ts", Protocol: "hls" }] };
  const info = async (query = "", profile: unknown = PROFILE) =>
    (await report(`/emby/Items/${movie.Id}/PlaybackInfo?UserId=${user}&IsPlayback=true${query}`, { DeviceProfile: profile })).json;

  it("plays the original file in ranges, and lists no version that the account may not see", async () => {
    const answer = await info();
    expect(answer.MediaSources).toHaveLength(2);
    const source = answer.MediaSources.find((item: Json) => item.Container === "mkv");
    expect(source).toMatchObject({ SupportsDirectPlay: true, ItemId: movie.Id });
    expect(source).not.toHaveProperty("ETag");
    expect(source.DirectStreamUrl).toMatch(/^\/Videos\/[0-9a-f]{32}\/original\.mkv\?/);
    const part = await call(`/emby${source.DirectStreamUrl}`, { token: null, headers: { range: "bytes=100-199" } });
    expect(part.status).toBe(206);
    expect(part.body.equals(readFileSync(fixture.paths.mkv).subarray(100, 200))).toBe(true);
    expect(part.headers.get("access-control-allow-origin")).toBe("*");
    expect((await call(`/emby/Videos/${movie.Id}/original.mkv?MediaSourceId=${source.Id}`, { token: null })).status).toBe(401);
  });

  it("names the subtitle that the viewer chose, because an app shows only that one", async () => {
    const { fileId } = await fixture.kernel.db.selectFrom("media_catalog").select("fileId").where("path", "=", fixture.paths.mkv).executeTakeFirstOrThrow();
    await fixture.kernel.container.resolve(SERVING).invoke("add-external-subtitle", { userId: fixture.ids.viewer, fileId, lang: "eng", format: "srt",
      content: "1\n00:00:01,000 --> 00:00:02,500\nHello there\n" });
    const source = async (query: string) => (await info(query)).MediaSources.find((item: Json) => item.Container === "mkv");
    const track = (await source("")).MediaStreams.find((stream: Json) => stream.Type === "Subtitle");
    expect(await source("")).not.toHaveProperty("DefaultSubtitleStreamIndex");
    expect(await source("&SubtitleStreamIndex=-1")).not.toHaveProperty("DefaultSubtitleStreamIndex");
    expect((await source(`&SubtitleStreamIndex=${track.Index}`)).DefaultSubtitleStreamIndex).toBe(track.Index);
    expect((await call(`/emby${track.DeliveryUrl}`, { token: null })).text).toContain("Hello there");
  });

  it("converts the file when the app cannot play it", async () => {
    const answer = await info("", { DirectPlayProfiles: [{ Type: "Video", Container: "webm", VideoCodec: "vp9" }], TranscodingProfiles: PROFILE.TranscodingProfiles });
    const source = answer.MediaSources[0];
    expect(source.SupportsDirectPlay).toBe(false);
    const list = await call(`/emby${source.TranscodingUrl}`, { token: null });
    expect(list.status, list.text).toBe(200);
    const variant = list.text.split("\n").find((line) => line && !line.startsWith("#"))!;
    const media = await call(new URL(variant, `${fixture.emby}/emby${source.TranscodingUrl}`).href.slice(fixture.emby.length), { token: null });
    const segment = media.text.split("\n").find((line) => line && !line.startsWith("#"))!;
    const bytes = await call(new URL(segment, `${fixture.emby}/emby/Videos/${movie.Id}/main.m3u8`).pathname + new URL(segment, "http://x/").search, { token });
    expect(bytes.status).toBe(200);
    expect(bytes.body[0]).toBe(0x47);
    expect((await call(`/emby/Videos/ActiveEncodings/Delete?PlaySessionId=${answer.PlaySessionId}`, { method: "POST" })).status).toBe(204);
  });

  it("shares progress, played marks and favourites with the account, and removes them with POST .../Delete", async () => {
    const answer = await info();
    const source = answer.MediaSources.find((item: Json) => item.Container === "mkv");
    const base = { ItemId: movie.Id, MediaSourceId: source.Id, PlaySessionId: answer.PlaySessionId, PlayMethod: "DirectStream" };
    expect((await report("/emby/Sessions/Playing", { ...base, PositionTicks: 0 })).status).toBe(204);
    expect((await report("/emby/Sessions/Playing/Progress", { ...base, PositionTicks: 15_000_000 })).status).toBe(204);
    expect((await report("/emby/Sessions/Playing/Stopped", { ...base, PositionTicks: 20_000_000 })).status).toBe(204);
    const state = async () => (await call(`/emby/Users/${user}/Items/${movie.Id}`)).json.UserData;
    expect((await state()).PlaybackPositionTicks).toBe(20_000_000);
    // The same account sees the position in a Jellyfin app.
    const jellyfin = await fixture.request(`/Items?Recursive=true&IncludeItemTypes=Movie&Ids=${movie.Id}`, fixture.tokens.viewer);
    expect(jellyfin.json.Items[0].UserData.PlaybackPositionTicks).toBe(20_000_000);

    expect((await call(`/emby/Users/${user}/Items/Resume`)).json.Items.map((item: Json) => item.Id)).toEqual([movie.Id]);
    expect((await call(`/emby/Users/${user}/Items/${movie.Id}/HideFromResume?Hide=true`, { method: "POST" })).status).toBe(200);
    expect((await call(`/emby/Users/${user}/Items/Resume`)).json.Items).toEqual([]);

    for (const [route, field] of [["PlayedItems", "Played"], ["FavoriteItems", "IsFavorite"]] as const) {
      expect((await call(`/emby/Users/${user}/${route}/${movie.Id}?reqformat=json`, { method: "POST", headers: { "content-type": "text/plain" }, body: "" })).status).toBe(200);
      expect((await state())[field]).toBe(true);
      expect((await call(`/emby/Users/${user}/${route}/${movie.Id}/Delete`, { method: "POST" })).status).toBe(200);
      expect((await state())[field]).toBe(false);
    }
  });
});

describe("administration", () => {
  it("lists and signs out the devices of its own listener only", async () => {
    const status = async (protocol: string) => await (await control(`/api/v1/system/${protocol}`)).json() as Json;
    const emby = await status("emby");
    expect(emby).toMatchObject({ enabled: true, listening: true, address: fixture.emby, serverName: "Emby Den", reportedVersion: "4.10.3.0" });
    const jellyfin = await status("jellyfin");
    expect(jellyfin.devices.some((device: Json) => device.client.startsWith("Emby"))).toBe(false);

    const extra = (await signIn("jf-viewer", "password-jf-viewer-1", APP.replace("emby-device", "second"))).json.AccessToken as string;
    const target = (await status("emby")).devices.find((device: Json) => device.deviceId === "second");
    const other = jellyfin.devices[0].id as string;
    expect((await control(`/api/v1/system/emby/devices/${other}/revoke`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await control(`/api/v1/system/emby/devices/${target.id}/revoke`, { method: "POST", body: "{}" })).status).toBe(200);
    expect((await call(`/emby/Users/${user}`, { token: extra })).status).toBe(401);
    expect((await call(`/emby/Users/${user}`)).status).toBe(200);
  });

  it("applies a changed library grant to the next request", async () => {
    await fixture.grant(["Shows"]);
    try {
      expect((await items("Recursive=true&IncludeItemTypes=Movie")).Items).toEqual([]);
      expect((await call(`/emby/Videos/${movie.Id}/original.mkv`)).status).toBe(404);
    } finally {
      await fixture.grant(["Films", "Shows"]);
    }
  });
});
