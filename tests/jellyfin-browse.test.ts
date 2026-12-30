/**
 * Jellyfin browse through a booted kernel. Real libraries,
 * real serving plugin, real grants and ffprobe detail. Covers the second
 * listener lifecycle, grant isolation, DTO shapes without filesystem paths,
 * stable IDs across a restart, case-insensitive routing and image authorization.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSqliteDatabase, openDatabase } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { ManagedArtworkStore } from "../apps/server/src/managed-artwork.js";
import { mediaSources, type DtoContext } from "../apps/server/src/jellyfin/dto.js";
import { jellyfinItemId, naturalKeys } from "../apps/server/src/jellyfin/ids.js";
import * as probes from "../apps/server/src/media-probe.js";
import { availablePort } from "./support/local-port.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

vi.mock("../apps/server/src/jellyfin/ids.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../apps/server/src/jellyfin/ids.js")>();
  return { ...actual, jellyfinItemId: vi.fn(actual.jellyfinItemId) };
});

const SERVING = "dev.tantalar.capability.serving";
const MOVIES = "dev.tantalar.capability.automation.movies";
const DEVICE = (id: string) => `MediaBrowser Client="Vitest", Device="Runner", DeviceId="${id}", Version="1.0.0"`;
const POSTER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

const realFetch = globalThis.fetch.bind(globalThis);
vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://fixtures.tantalar.invalid/")) {
    return new Response(POSTER, { status: 200, headers: { "content-type": "image/jpeg", "content-length": String(POSTER.length) } });
  }
  return realFetch(input, init);
});

let dir: string;
let root: string;
let options: Parameters<typeof boot>[0];
let kernel: Kernel;
let control: string;
let jf: string;
let adminCookie: Record<string, string>;
const libraryIds: Record<string, string> = {};
let viewerId: string;
let strangerId: string;
let viewerToken: string;
let strangerToken: string;
let adminToken: string;

type Json = Record<string, any>;
const get = async (path: string, token?: string, headers: Record<string, string> = {}) => {
  const response = await fetch(`${jf}${path}`, { headers: { ...(token ? { "x-emby-token": token } : {}), ...headers } });
  const text = await response.text();
  return { status: response.status, text, get json() { return (text ? JSON.parse(text) : null) as any; }, headers: response.headers };
};
const login = async (base: string, username: string, password: string, deviceId: string) => {
  const response = await fetch(`${base}/Users/AuthenticateByName`, {
    method: "POST", headers: { authorization: DEVICE(deviceId), "content-type": "application/json" },
    body: JSON.stringify({ Username: username, Pw: password }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Json;
};

const ffmpeg = (path: string) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-metadata:s:a:0", "language=eng", path]);

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-jf-browse-")));
  root = join(dir, "media");
  for (const name of ["Movies", "Shows", "Private"]) mkdirSync(join(root, name), { recursive: true });
  ffmpeg(join(root, "Movies", "Probe Movie (2026).mkv"));
  writeFileSync(join(root, "Movies", "Second Feature (2019).mp4"), "not a real video");
  for (const episode of ["S01E01", "S01E02", "S02E01"]) writeFileSync(join(root, "Shows", `Fixture Show ${episode}.mkv`), "episode bytes");
  writeFileSync(join(root, "Private", "Secret Film (2001).mkv"), "private bytes");

  options = { env: {}, cliOverrides: {
    server: { port: 0 },
    jellyfin: { enabled: true, port: 0, host: "127.0.0.1", serverName: "Test Den" },
    database: { dialect: "sqlite", sqlite: { path: join(dir, "jf.db") } },
  } };
  kernel = await boot(options);
  vi.spyOn(kernel.container.resolve("dev.tantalar.capability.metadata-provider"), "invoke").mockImplementation(async (operation) =>
    operation === "search" ? { candidates: [] } : operation === "revision" ? { revision: "fixture" } : { found: false });
  control = await kernel.listen("127.0.0.1", 0);
  jf = kernel.jellyfinAddress!;
  expect(jf).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

  await kernel.auth.createUser("jf-admin", "password-jf-admin-1", "admin");
  viewerId = await kernel.auth.createUser("jf-viewer", "password-jf-viewer-1", "viewer");
  strangerId = await kernel.auth.createUser("jf-stranger", "password-jf-stranger-1", "viewer");
  const response = await fetch(`${control}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "jf-admin", password: "password-jf-admin-1" }) });
  const cookie = (response.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).find((value) => value!.startsWith("tantalar_session=")) ?? "";
  const csrf = ((await response.json()) as { csrfToken: string }).csrfToken;
  adminCookie = { "content-type": "application/json", cookie: `${cookie}; tantalar_csrf=${csrf}`, "x-csrf-token": csrf };
  for (const [name, folder, kind] of [["Films", "Movies", "movie"], ["Shows", "Shows", "series"], ["Private", "Private", "movie"]] as const) {
    const created = await fetch(`${control}/api/v1/libraries`, { method: "POST", headers: adminCookie,
      body: JSON.stringify({ name, rootPath: join(root, folder), kind }) });
    libraryIds[name] = ((await created.json()) as { library: { id: string } }).library.id;
  }
  // A managed movie so provider facts and artwork flow through the shared enrichment.
  const { movieId } = await kernel.container.resolve(MOVIES).invoke("add-movie", {
    title: "Second Feature", year: 2019, overview: "A managed fixture.", monitored: false,
    artworkUrl: "https://fixtures.tantalar.invalid/second.jpg", destinationLibraryId: libraryIds.Films,
  }) as { movieId: string };
  await rescanAll();
  await kernel.db.updateTable("media_catalog").set({ itemKey: movieId })
    .where("path", "=", join(root, "Movies", "Second Feature (2019).mp4")).execute();
  await rescanAll();

  const now = new Date().toISOString();
  await kernel.db.insertInto("ui_preferences").values({ userId: `libaccess:${viewerId}`,
    preferences: JSON.stringify({ libraryIds: [libraryIds.Films, libraryIds.Shows] }), updatedAt: now }).execute();

  viewerToken = (await login(jf, "jf-viewer", "password-jf-viewer-1", "viewer-device")).AccessToken;
  strangerToken = (await login(jf, "jf-stranger", "password-jf-stranger-1", "stranger-device")).AccessToken;
  adminToken = (await login(jf, "jf-admin", "password-jf-admin-1", "admin-device")).AccessToken;
}, 120_000);

async function rescanAll() {
  for (const id of Object.values(libraryIds)) {
    const result = await (await fetch(`${control}/api/v1/libraries/${id}/rescan`, { method: "POST", headers: adminCookie, body: "{}" })).json() as Json;
    expect(result.errors).toEqual([]);
  }
}

afterAll(async () => {
  await kernel?.shutdown();
  cleanupTempDirectories();
  vi.restoreAllMocks();
});

const items = (body: Json) => body.Items as Json[];
const byName = (list: Json[], name: string) => list.find((item) => item.Name === name)!;

describe("listener lifecycle", () => {
  it("opens no second port when disabled", async () => {
    const port = await availablePort();
    const off = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: {
      server: { port: 0 }, jellyfin: { enabled: false, port, host: "127.0.0.1" },
      database: { dialect: "sqlite", sqlite: { path: join(dir, "off.db") } },
    } });
    try {
      await off.listen("127.0.0.1", 0);
      expect(off.jellyfinAddress).toBeNull();
      const refused = await new Promise<boolean>((resolve) => {
        const socket = connect(port, "127.0.0.1");
        socket.once("connect", () => { socket.destroy(); resolve(false); });
        socket.once("error", () => resolve(true));
      });
      expect(refused).toBe(true);
    } finally {
      await off.shutdown();
    }
  }, 60_000);

  it("rejects a Jellyfin device token on the Control port", async () => {
    for (const headers of [{ authorization: `Bearer ${viewerToken}` }, { cookie: `tantalar_session=${viewerToken}` }]) {
      expect((await fetch(`${control}/api/v1/library`, { headers })).status).toBe(401);
    }
  });

  it("rejects a Control session cookie and a tantalar_ API key on the Jellyfin port", async () => {
    const session = await kernel.auth.createSession(viewerId);
    const apiKey = await kernel.auth.createApiKey("jf", ["serving.read"]);
    for (const headers of [{ cookie: `tantalar_session=${session.token}` }, { authorization: `Bearer ${session.token}` },
      { "x-emby-token": apiKey.key }, { authorization: `Bearer ${apiKey.key}` }]) {
      expect((await get("/UserViews", undefined, headers)).status).toBe(401);
    }
  });
});

describe("views and grants", () => {
  it("shows a viewer only granted views; a viewer with no grant sees none", async () => {
    const views = items((await get("/UserViews", viewerToken)).json);
    expect(views.map((view) => view.MediaType)).toEqual(["Unknown", "Unknown"]);
    expect(views.map((view) => [view.Name, view.CollectionType, view.Type])).toEqual([
      ["Films", "movies", "CollectionFolder"], ["Shows", "tvshows", "CollectionFolder"],
    ]);
    expect((await get("/UserViews", strangerToken)).json).toEqual({ Items: [], TotalRecordCount: 0, StartIndex: 0 });
    expect(items((await get(`/Users/${strangerId}/Items?Recursive=true`, strangerToken)).json)).toEqual([]);
    const me = (await get("/Users/Me", viewerToken)).json;
    expect(me.Policy.EnabledFolders).toEqual(views.map((view) => view.Id));
    expect((await get("/Users/Me", strangerToken)).json.Policy.EnabledFolders).toEqual([]);
    const adminViews = items((await get("/UserViews", adminToken)).json).map((view) => view.Name);
    expect(adminViews).toEqual(["Films", "Private", "Shows"]);
  });

  it("gives each folder the display ID that the Android TV app needs to open it", async () => {
    const views = items((await get("/UserViews", viewerToken)).json);
    expect(views.map((view) => view.DisplayPreferencesId)).toEqual(views.map((view) => view.Id));
    const series = items((await get("/Items?Recursive=true&IncludeItemTypes=Series", viewerToken)).json)[0]!;
    expect((await get(`/Items/${series.Id}`, viewerToken)).json.DisplayPreferencesId).toBe(series.Id);
    const movie = items((await get("/Items?Recursive=true&IncludeItemTypes=Movie", viewerToken)).json)[0]!;
    expect(movie.DisplayPreferencesId).toBeUndefined();
  });

  it("plays a show in a random order when an app asks for it", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const series = items((await get("/Items?Recursive=true&IncludeItemTypes=Series", viewerToken)).json)[0]!;
      const order = async (query: string) => items((await get(`/Shows/${series.Id}/Episodes?limit=150&${query}`, viewerToken)).json)
        .map((episode) => `S${episode.ParentIndexNumber}E${episode.IndexNumber}`);
      expect(await order("sortBy=SortName")).toEqual(["S1E1", "S1E2", "S2E1"]);
      expect(await order("sortBy=Random")).toEqual(["S1E2", "S2E1", "S1E1"]);
    } finally {
      random.mockRestore();
    }
  });

  it("returns 404 for IDs in a hidden library, for every lookup route", async () => {
    const privateMovie = items((await get("/Items?Recursive=true&IncludeItemTypes=Movie&SearchTerm=secret", adminToken)).json)[0]!;
    const privateView = byName(items((await get("/UserViews", adminToken)).json), "Private");
    expect(privateMovie.Name).toBe("Secret Film");
    for (const token of [viewerToken, strangerToken]) {
      expect((await get(`/Items/${privateMovie.Id}`, token)).status).toBe(404);
      expect((await get(`/Items?ParentId=${privateView.Id}`, token)).status).toBe(404);
      expect((await get(`/Items/${privateMovie.Id}/Images/Primary`, token)).status).toBe(404);
      expect(items((await get(`/Items?Ids=${privateMovie.Id}`, token)).json)).toEqual([]);
    }
    const shows = items((await get("/Items?Recursive=true&IncludeItemTypes=Series", viewerToken)).json)[0]!;
    expect((await get(`/Shows/${shows.Id}/Seasons`, strangerToken)).status).toBe(404);
    expect((await get(`/Items/${privateMovie.Id}`, adminToken)).status).toBe(200);
  });
});

describe("browse DTOs", () => {
  it("lists movies with provider facts, probe facts and image tags", async () => {
    const films = byName(items((await get("/UserViews", viewerToken)).json), "Films");
    const movies = items((await get(`/Users/${viewerId}/Items?ParentId=${films.Id}&SortBy=SortName&SortOrder=Ascending`, viewerToken)).json);
    expect(movies.map((movie) => movie.Name)).toEqual(["Probe Movie", "Second Feature"]);
    const probe = byName(movies, "Probe Movie");
    expect(probe).toMatchObject({
      Type: "Movie", IsFolder: false, MediaType: "Video", ParentId: films.Id, ServerId: expect.stringMatching(/^[0-9a-f]{32}$/),
      LocationType: "FileSystem", Container: "mkv", VideoType: "VideoFile", Width: 320, Height: 240, HasSubtitles: false,
      CanDownload: true, CanDelete: false, PlayAccess: "Full", ProductionYear: 2026,
      UserData: { PlaybackPositionTicks: 0, Played: false, PlayCount: 0, IsFavorite: false, Key: probe.Id, ItemId: probe.Id },
    });
    expect(probe.RunTimeTicks).toBeGreaterThan(9_000_000);
    expect(probe.RunTimeTicks).toBeLessThan(12_000_000);
    expect(probe.ImageTags).toEqual({});
    const managed = byName(movies, "Second Feature");
    expect(managed).toMatchObject({ Overview: "A managed fixture.", ProductionYear: 2019, Container: "mp4" });
    expect(managed.ImageTags.Primary).toMatch(/^[0-9a-f]{32}$/);
  });

  it("returns integer bitrates after the probe converts bits to kilobits", () => {
    const { detail } = probes.parseFfprobeOutput(JSON.stringify({
      format: { bit_rate: "2048001" },
      streams: [{ codec_type: "audio", index: 0, bit_rate: "128085" }],
    }));
    const catalog = { files: () => [{ fileId: "probe", container: "mkv" }], probe: () => detail, enrichment: new Map() };
    const ctx = { idKey: "test", catalog } as unknown as DtoContext;
    const [source] = mediaSources(ctx, { type: "Movie" } as Parameters<typeof mediaSources>[1], "Probe");
    expect(source).toMatchObject({ Bitrate: 2048001, MediaStreams: [{ BitRate: 128085 }] });
  });

  it("returns detail with MediaSources and MediaStreams from probe data and a synthetic path", async () => {
    const probe = items((await get("/Items?Recursive=true&SearchTerm=probe", viewerToken)).json)[0]!;
    const detail = (await get(`/Users/${viewerId}/Items/${probe.Id}`, viewerToken)).json;
    expect(detail.MediaSources).toHaveLength(1);
    const source = detail.MediaSources[0];
    expect(source).toMatchObject({ Protocol: "File", Container: "mkv", Type: "Default", SupportsDirectPlay: true, IsRemote: false });
    expect(source.Path).toBe(`${source.Id}.mkv`);
    expect(source.MediaStreams).toEqual([
      expect.objectContaining({ Type: "Video", Codec: "h264", Width: 320, Height: 240, VideoRangeType: "SDR", Index: 0 }),
      expect.objectContaining({ Type: "Audio", Codec: "aac", Language: "eng", Index: 1, VideoRange: "Unknown", VideoRangeType: "Unknown" }),
    ]);
    for (const stream of source.MediaStreams) {
      expect(stream).toMatchObject({ IsHearingImpaired: false, IsOriginal: false, IsTextSubtitleStream: false, SupportsExternalStream: false });
    }
    expect(source).toMatchObject({ TranscodingSubProtocol: "http", HasSegments: false });
    expect(detail.MediaStreams).toEqual(source.MediaStreams);
    expect(source.DefaultAudioStreamIndex).toBe(1);
  });

  it("builds series, seasons and episodes from existing files", async () => {
    const shows = byName(items((await get("/UserViews", viewerToken)).json), "Shows");
    const series = items((await get(`/Items?parentId=${shows.Id}`, viewerToken)).json);
    expect(series.map((item) => [item.Name, item.Type, item.ChildCount, item.RecursiveItemCount])).toEqual([["Fixture Show", "Series", 2, 3]]);
    const seasons = items((await get(`/Shows/${series[0]!.Id}/Seasons`, viewerToken)).json);
    expect(series[0]!.MediaType).toBe("Unknown");
    expect(seasons.map((season) => season.MediaType)).toEqual(["Unknown", "Unknown"]);
    expect(seasons.map((season) => [season.Name, season.IndexNumber, season.ChildCount, season.SeriesId])).toEqual([
      ["Season 1", 1, 2, series[0]!.Id], ["Season 2", 2, 1, series[0]!.Id],
    ]);
    const episodes = items((await get(`/Shows/${series[0]!.Id}/Episodes?seasonId=${seasons[0]!.Id}`, viewerToken)).json);
    expect(episodes.map((episode) => episode.MediaType)).toEqual(["Video", "Video"]);
    expect(episodes.map((episode) => [episode.IndexNumber, episode.ParentIndexNumber, episode.SeasonId, episode.SeriesName])).toEqual([
      [1, 1, seasons[0]!.Id, "Fixture Show"], [2, 1, seasons[0]!.Id, "Fixture Show"],
    ]);
    expect(items((await get(`/Shows/${series[0]!.Id}/Episodes?season=2`, viewerToken)).json)).toHaveLength(1);
    const paged = (await get(`/Shows/${series[0]!.Id}/Episodes?StartIndex=1&Limit=1`, viewerToken)).json;
    expect(paged).toMatchObject({ TotalRecordCount: 3, StartIndex: 1 });
    expect(items(paged).map((episode) => episode.IndexNumber)).toEqual([2]);
    // Android TV plays the first item of this answer: SdkPlaybackHelper.getItems of version 0.20.3 asks with startItemId = the chosen episode.
    const from = async (query: string) => {
      const { json } = await get(`/Shows/${series[0]!.Id}/Episodes?${query}`, viewerToken);
      return { total: json.TotalRecordCount, episodes: items(json).map((episode) => `S${episode.ParentIndexNumber}E${episode.IndexNumber}`) };
    };
    const second = episodes[1]!.Id;
    expect(await from(`startItemId=${second}&limit=150`)).toEqual({ total: 2, episodes: ["S1E2", "S2E1"] });
    expect(await from(`startItemId=${second}&StartIndex=1&Limit=1`)).toEqual({ total: 2, episodes: ["S2E1"] });
    expect(await from(`startItemId=${second}&seasonId=${seasons[0]!.Id}`)).toEqual({ total: 1, episodes: ["S1E2"] });
    expect((await from("startItemId=")).total).toBe(3);
    // As in Jellyfin: an item that is not in the list leaves nothing to play.
    expect(await from(`startItemId=${"0".repeat(31)}1`)).toEqual({ total: 0, episodes: [] });
    const seasonChildren = items((await get(`/Items?ParentId=${seasons[1]!.Id}`, viewerToken)).json);
    expect(seasonChildren.map((episode) => episode.Type)).toEqual(["Episode"]);
  });

  it("gives the episode before and after an episode to Swiftfin", async () => {
    const series = items((await get("/Items?Recursive=true&IncludeItemTypes=Series", viewerToken)).json)[0]!;
    const list = async (path: string) => items((await get(`/Shows/${series.Id}/${path}`, viewerToken)).json);
    const [first, second] = await list("Episodes");
    const seasons = await list("Seasons");
    const around = async (query: string) => (await list(`Episodes?${query}`)).map((episode) => `S${episode.ParentIndexNumber}E${episode.IndexNumber}`);
    // Swiftfin takes the first and the last item of this answer as the previous and the next episode.
    expect(await around(`adjacentTo=${first!.Id}&limit=3`)).toEqual(["S1E1", "S1E2"]);
    expect(await around(`adjacentTo=${second!.Id}&limit=3`)).toEqual(["S1E1", "S1E2", "S2E1"]);
    expect(await around(`adjacentTo=${second!.Id}&seasonId=${seasons[0]!.Id}`)).toEqual(["S1E1", "S1E2"]);
    expect(await around(`adjacentTo=${"0".repeat(31)}1`)).toEqual([]);
    expect(await around("adjacentTo=")).toHaveLength(3);
    expect((await list(`Seasons?adjacentTo=${seasons[1]!.Id}`)).map((season) => season.IndexNumber)).toEqual([1, 2]);
  });

  it("does not say that a show continues, because Tantalar does not know it", async () => {
    const series = items((await get("/Items?Recursive=true&IncludeItemTypes=Series", viewerToken)).json)[0]!;
    expect((await get(`/Items/${series.Id}`, viewerToken)).json).not.toHaveProperty("Status");
  });

  it("adds media streams and sources to lists only when Fields asks", async () => {
    const list = async (query: string) => (await get(`/Users/${viewerId}/Items?recursive=true&includeItemTypes=Movie,Series${query}`, viewerToken)).json.Items;
    for (const item of await list("&fields=Overview,Width")) expect(item).not.toHaveProperty("MediaStreams");
    const streams = await list("&fields=Genres,MediaStreams");
    for (const item of streams.filter((entry: any) => entry.Type === "Movie")) {
      const detail = (await get(`/Items/${item.Id}`, viewerToken)).json;
      expect(item.MediaStreams.length).toBe(detail.MediaStreams.length);
      expect(item).not.toHaveProperty("MediaSources");
    }
    expect(streams.some((entry: any) => entry.MediaStreams?.length > 0)).toBe(true);
    for (const item of streams.filter((entry: any) => entry.Type === "Series")) expect(item).not.toHaveProperty("MediaStreams");
    const latest = (await get("/Items/Latest?includeItemTypes=Movie&Fields=MediaSources", viewerToken)).json;
    expect(latest[0].MediaSources).toHaveLength(latest[0].MediaSourceCount);
  });

  it("serves Latest as a plain array, Search hints, filters and case-insensitive parameters", async () => {
    const latest = (await get(`/Users/${viewerId}/Items/Latest?Limit=10`, viewerToken)).json;
    expect(Array.isArray(latest)).toBe(true);
    expect(latest.map((item: Json) => item.Type).sort()).toEqual(["Episode", "Episode", "Episode", "Movie", "Movie"]);
    expect((await get("/Items/Latest?includeItemTypes=Movie&limit=1", viewerToken)).json).toHaveLength(1);
    const hints = (await get("/Search/Hints?searchTerm=fixture&limit=5", viewerToken)).json;
    expect(hints.SearchHints.map((hint: Json) => hint.Type).sort()).toEqual(["Series"]);
    // The model of the official apps has this list as required.
    expect(hints.SearchHints[0].Artists).toEqual([]);
    expect(hints.TotalRecordCount).toBe(1);
    // Accents and separators do not matter, as in the web app.
    const folded = (await get("/Search/Hints?searchTerm=s%C3%A9cond-feature", viewerToken)).json;
    expect(folded.SearchHints.map((hint: Json) => hint.Name)).toEqual(["Second Feature"]);
    const typo = (await get("/Search/Hints?searchTerm=secnod%20featur", viewerToken)).json;
    expect(typo.SearchHints.map((hint: Json) => hint.Name)).toEqual(["Second Feature"]);
    expect((await get("/search/hints?SEARCHTERM=secret", viewerToken)).json.SearchHints).toEqual([]);
    const upper = (await get(`/USERS/${viewerId.replace(/-/g, "").toUpperCase()}/ITEMS?RECURSIVE=true&INCLUDEITEMTYPES=movie&STARTINDEX=1&LIMIT=1`, viewerToken)).json;
    expect(upper).toMatchObject({ TotalRecordCount: 2, StartIndex: 1 });
    expect(items(upper)).toHaveLength(1);
    const years = items((await get("/Items?Recursive=true&Years=2019", viewerToken)).json);
    expect(years.map((item) => item.Name)).toEqual(["Second Feature"]);
    const startsWith = items((await get("/Items?Recursive=true&NameStartsWith=p&IncludeItemTypes=Movie", viewerToken)).json);
    expect(startsWith.map((item) => item.Name)).toEqual(["Probe Movie"]);
    const hyphenated = items((await get("/Items?Recursive=true&IncludeItemTypes=Movie", viewerToken)).json)[0]!;
    const id = hyphenated.Id as string;
    const guid = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`.toUpperCase();
    expect((await get(`/items/${guid}`, viewerToken)).json.Id).toBe(id);
  });

  it("reports resume, played state and next up from shared watch state", async () => {
    const serving = kernel.container.resolve(SERVING);
    const probe = items((await get("/Items?Recursive=true&SearchTerm=probe", viewerToken)).json)[0]!;
    const probeFile = await kernel.db.selectFrom("media_catalog").select("fileId").where("path", "like", "%Probe Movie%").executeTakeFirstOrThrow();
    const episodeFile = await kernel.db.selectFrom("media_catalog").select("fileId").where("path", "like", "%S01E01%").executeTakeFirstOrThrow();
    await serving.invoke("set-resume", { userId: viewerId, fileId: probeFile.fileId, positionMs: 400, durationMs: 1000 });
    await serving.invoke("set-resume", { userId: viewerId, fileId: episodeFile.fileId, positionMs: 1000, durationMs: 1000 });

    const resume = (await get(`/Users/${viewerId}/Items/Resume?MediaTypes=Video`, viewerToken)).json;
    expect(items(resume).map((item) => item.Id)).toEqual([probe.Id]);
    expect(items(resume)[0]!.UserData).toMatchObject({ PlaybackPositionTicks: 4_000_000, PlayedPercentage: 40, Played: false });
    expect((await get("/UserItems/Resume", viewerToken)).json.TotalRecordCount).toBe(1);
    expect((await get("/UserItems/Resume?MediaTypes=Audio", viewerToken)).json.TotalRecordCount).toBe(0);
    // The stranger shares no watch state and sees nothing.
    expect((await get("/UserItems/Resume", strangerToken)).json.TotalRecordCount).toBe(0);

    const nextUp = items((await get("/Shows/NextUp?Limit=5", viewerToken)).json);
    expect(nextUp.map((item) => [item.ParentIndexNumber, item.IndexNumber])).toEqual([[1, 2]]);
    const played = items((await get("/Items?Recursive=true&IncludeItemTypes=Episode&Filters=IsPlayed", viewerToken)).json);
    expect(played.map((item) => [item.IndexNumber, item.UserData.Played])).toEqual([[1, true]]);
    expect(items((await get("/Items?Recursive=true&Filters=IsResumable", viewerToken)).json).map((item) => item.Id)).toEqual([probe.Id]);
    const unplayedSeason = items((await get("/Items?Recursive=true&IncludeItemTypes=Season", viewerToken)).json)
      .map((season) => [season.IndexNumber, season.UserData.UnplayedItemCount]);
    expect(unplayedSeason).toEqual([[1, 1], [2, 1]]);
  });

  it("never exposes a filesystem path in any response", async () => {
    const recursive = (await get("/Items?Recursive=true", adminToken)).text;
    const ids = (JSON.parse(recursive).Items as Json[]).map((item) => item.Id as string);
    const bodies = [recursive, (await get("/UserViews", adminToken)).text, (await get("/Items/Latest", adminToken)).text,
      (await get("/Users/Me", adminToken)).text, (await get("/Search/Hints?searchTerm=e", adminToken)).text];
    for (const id of ids) bodies.push((await get(`/Items/${id}`, adminToken)).text);
    for (const body of bodies) {
      expect(body).not.toContain(dir);
      expect(body).not.toContain(root);
      expect(body).not.toMatch(/"Path":"[^"]*\//);
      expect(body).not.toContain("Probe Movie (2026).mkv");
    }
  });
});

describe("Authorized images through the kernel", () => {
  it("expires old image tags on custom poster upload, replacement and reset", async () => {
    const store = new ManagedArtworkStore(kernel.db);
    const { itemKey } = await kernel.db.selectFrom("media_catalog").select("itemKey")
      .where("path", "like", "%Second Feature%").executeTakeFirstOrThrow();
    const movie = async () => items((await get("/Items?Recursive=true&SearchTerm=second", viewerToken)).json)[0]!;
    const original = await movie();
    const image = (tag: string) => get(`/Items/${original.Id}/Images/Primary?tag=${tag}`);
    try {
      await store.write("movie", itemKey, "poster", POSTER);
      const first = (await movie()).ImageTags.Primary;
      expect(first).not.toBe(original.ImageTags.Primary);
      expect((await image(original.ImageTags.Primary)).status).toBe(401);
      expect((await image(first)).status).toBe(200);
      await store.write("movie", itemKey, "poster", Buffer.concat([POSTER, POSTER]));
      expect((await image(first)).status).toBe(401);
      expect((await movie()).ImageTags.Primary).not.toBe(first);
    } finally { await store.remove("movie", itemKey, "poster"); }
    expect((await movie()).ImageTags.Primary).toBe(original.ImageTags.Primary);
  });

  it("serves shared artwork by token or by DTO tag and refuses everything else", async () => {
    const managed = items((await get("/Items?Recursive=true&SearchTerm=second", viewerToken)).json)[0]!;
    const tag = managed.ImageTags.Primary as string;
    const byToken = await get(`/Items/${managed.Id}/Images/Primary?maxWidth=200`, viewerToken);
    expect(byToken.status).toBe(200);
    expect(byToken.headers.get("content-type")).toBe("image/jpeg");
    expect((await get(`/Items/${managed.Id}/Images/Primary`, strangerToken)).status).toBe(404);
    expect((await get(`/Items/${managed.Id}/Images/Primary`)).status).toBe(401);
    expect((await get(`/Items/${managed.Id}/Images/Primary?tag=${"a".repeat(32)}`)).status).toBe(401);
    expect((await get(`/Items/${managed.Id}/Images/Primary?tag=${encodeURIComponent("é".repeat(32))}`)).status).toBe(401);
    expect((await get(`/Items/${managed.Id}/Images/Primary?tag=${encodeURIComponent("İ".repeat(32))}`)).status).toBe(401);
    expect((await get(`/Items/${"b".repeat(32)}/Images/Primary?tag=${encodeURIComponent("é".repeat(32))}`)).status).toBe(401);
    expect(items((await get("/Items?Recursive=true&Filters=IsFavorite", viewerToken)).json)).toEqual([]);
    expect(items((await get("/Items?Recursive=true&IsFavorite=true", viewerToken)).json)).toEqual([]);
    const byTag = await fetch(`${jf}/Items/${managed.Id}/Images/Primary?tag=${tag}&quality=90`);
    expect(byTag.status).toBe(200);
    expect(Buffer.from(await byTag.arrayBuffer())).toEqual(POSTER);
  });
});

describe("item tree", () => {
  /** Times that the server built the tree: each build names the view of this library once. */
  const builds = () => vi.mocked(jellyfinItemId).mock.calls.filter(([, key]) => key === naturalKeys.view(libraryIds.Private!, "movies")).length;
  /** Builds that the next requests need after `write`. A second request never needs one. */
  const buildsAfter = async (write: () => unknown) => {
    await get("/UserViews", adminToken);
    const before = builds();
    await write();
    await get("/UserViews", adminToken);
    const after = builds() - before;
    await get("/UserViews", adminToken);
    expect(builds() - before).toBe(after);
    return after;
  };
  const secret = () => kernel.db.selectFrom("media_catalog").selectAll().where("path", "like", "%Secret Film%").executeTakeFirstOrThrow();

  it("stays for a write that no item uses", async () => {
    const file = await kernel.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryIds.Films!).executeTakeFirstOrThrow();
    const writes: Record<string, () => unknown> = {
      "saved position": () => kernel.container.resolve(SERVING).invoke("set-resume", { userId: viewerId, fileId: file.fileId, positionMs: 1, durationMs: 1000 }),
      "preferences": () => kernel.db.insertInto("ui_preferences").values({ userId: "tree-test", preferences: "{}", updatedAt: "now" }).execute(),
      "document of a plugin": () => kernel.db.insertInto("plugin_documents")
        .values({ pluginId: "dev.tantalar.plugin.tree-test", docKey: "state", doc: "{}", updatedAt: "now" }).execute(),
      "scan without a change": rescanAll,
    };
    for (const [name, write] of Object.entries(writes)) expect(await buildsAfter(write), name).toBe(0);
  });

  it("changes with each row that shapes it", async () => {
    const file = await secret(), store = new ManagedArtworkStore(kernel.db);
    const setFile = (values: Record<string, string>) => () => kernel.db.updateTable("media_catalog").set(values).where("fileId", "=", file.fileId).execute();
    const setLibrary = (values: Record<string, string | number>) => () => kernel.db.updateTable("libraries").set(values).where("id", "=", libraryIds.Private!).execute();
    const other = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "jf.db") });
    try {
      const changes: Array<[string, () => unknown, () => unknown]> = [
        ["item key", setFile({ itemKey: "movie-other" }), setFile({ itemKey: file.itemKey })],
        ["version", setFile({ versionId: "other" }), setFile({ versionId: file.versionId })],
        ["path", setFile({ path: file.path.replace("(2001)", "(2002)") }), setFile({ path: file.path })],
        ["quality", setFile({ quality: "480p" }), setFile({ quality: file.quality })],
        ["import date", setFile({ importedAt: "2001-01-01T00:00:00.000Z" }), setFile({ importedAt: file.importedAt })],
        ["library of a file", setFile({ libraryId: libraryIds.Films! }), setFile({ libraryId: file.libraryId })],
        ["file", () => kernel.db.deleteFrom("media_catalog").where("fileId", "=", file.fileId).execute(),
          () => kernel.db.insertInto("media_catalog").values(file).execute()],
        ["library name", setLibrary({ name: "Vault" }), setLibrary({ name: "Private" })],
        ["library kind", setLibrary({ kind: "mixed" }), setLibrary({ kind: "movie" })],
        ["custom picture", () => store.write("movie", file.itemKey, "poster", POSTER), () => store.remove("movie", file.itemKey, "poster")],
        ["another connection", () => other.updateTable("libraries").set({ name: "Vault" }).where("id", "=", libraryIds.Private!).execute(),
          () => other.updateTable("libraries").set({ name: "Private" }).where("id", "=", libraryIds.Private!).execute()],
      ];
      for (const [name, change, undo] of changes) {
        expect(await buildsAfter(change), name).toBe(1);
        expect(await buildsAfter(undo), `${name}, undone`).toBe(1);
      }
    } finally { await other.destroy(); }
  });

  it("shows a change at once and nothing of a transaction that failed", async () => {
    const rename = (name: string) => kernel.db.updateTable("libraries").set({ name }).where("id", "=", libraryIds.Private!).execute();
    const names = async () => items((await get("/UserViews", adminToken)).json).map((item) => item.Name);
    try {
      await rename("Open");
      expect(await names()).toContain("Open");
      const sqlite = getSqliteDatabase(kernel.db)!;
      sqlite.exec("BEGIN");
      await rename("Lost");
      await names();
      sqlite.exec("ROLLBACK");
      expect(await names()).toContain("Open");
      expect(await names()).not.toContain("Lost");
      await rename("Last");
      expect(await names()).toContain("Last");
    } finally { await rename("Private"); }
  });
});

describe("files of a viewer", () => {
  it("are read again only after a change, and each change shows at once", async () => {
    const provider = kernel.container.resolve(SERVING), invoke = vi.spyOn(provider, "invoke");
    const browses = () => invoke.mock.calls.filter(([operation]) => operation === "browse").length;
    const names = async (token = viewerToken, query = "") => items((await get(`/Items?Recursive=true&IncludeItemTypes=Movie${query}`, token)).json).map((item) => item.Name);
    const grant = (libraryIds: string[]) => kernel.db.updateTable("ui_preferences").set({ preferences: JSON.stringify({ libraryIds }) }).where("userId", "=", `libaccess:${viewerId}`).execute();
    const file = await kernel.db.selectFrom("media_catalog").selectAll().where("path", "like", "%Probe Movie%").executeTakeFirstOrThrow();
    try {
      const before = await names();
      expect(before).toEqual(["Probe Movie", "Second Feature"]);
      const count = browses();
      expect(await names()).toEqual(before);
      expect(await names(strangerToken)).toEqual([]);
      expect(await names(viewerToken, "&IsPlayed=true")).not.toContain("Probe Movie");
      expect(browses()).toBeLessThanOrEqual(count + 1); // The other viewer has a list too.

      await provider.invoke("set-watched", { userId: viewerId, fileId: file.fileId, watched: true });
      expect(await names(viewerToken, "&IsPlayed=true")).toContain("Probe Movie");
      await provider.invoke("set-watched", { userId: viewerId, fileId: file.fileId, watched: false });
      expect(await names(viewerToken, "&IsPlayed=true")).not.toContain("Probe Movie");

      await grant([libraryIds.Shows!]);
      expect(await names()).toEqual([]);
      await grant([libraryIds.Films!, libraryIds.Shows!, libraryIds.Private!]);
      expect(await names()).toEqual(["Probe Movie", "Second Feature", "Secret Film"]);
      await grant([libraryIds.Films!, libraryIds.Shows!]);
      expect(await names()).toEqual(before);

      const { movies } = await kernel.container.resolve(MOVIES).invoke("list-movies", {}) as { movies: Json[] };
      const { movieId } = movies.find((movie) => movie.title === "Second Feature")!;
      await kernel.container.resolve(MOVIES).invoke("update-movie", { movieId, title: "Third Feature" });
      expect(await names()).toEqual(["Probe Movie", "Third Feature"]);
      await kernel.container.resolve(MOVIES).invoke("update-movie", { movieId, title: "Second Feature" });
      expect(await names()).toEqual(before);
    } finally {
      invoke.mockRestore();
      await grant([libraryIds.Films!, libraryIds.Shows!]);
    }
  });
});

describe("server version", () => {
  // An app compares the version with the minimum of its Jellyfin SDK (Jellyfin.minimumVersion) and refuses to connect below it.
  it.each([
    ["Jellyfin for Android TV 0.20.3, with SDK 1.8.12", [10, 11, 0]],
    ["Findroid 1.2.1, with SDK 1.9.4", [12, 0, 0]],
  ])("reports a version that %s accepts", async (_app, minimum) => {
    const reported = String((await get("/System/Info/Public")).json.Version).split(".").map(Number);
    const order = minimum.map((part, at) => Math.sign(reported[at]! - part)).find(Boolean) ?? 0;
    expect({ reported: reported.join("."), accepted: order >= 0 }).toEqual({ reported: reported.join("."), accepted: true });
  });
});

describe("restart", () => {
  it("keeps the server ID, item IDs and device tokens across a restart", async () => {
    const before = {
      info: (await get("/System/Info/Public")).json,
      views: items((await get("/UserViews", viewerToken)).json).map((view) => view.Id),
      all: items((await get("/Items?Recursive=true", viewerToken)).json).map((item) => `${item.Type}:${item.Name}:${item.Id}`).sort(),
    };
    expect(before.info).toMatchObject({ ServerName: "Test Den", Version: "12.4.0", ProductName: "Jellyfin Server" });
    // Simulate an upgrade. No saved probe data, and an obsolete serving entry.
    await kernel.db.deleteFrom("plugin_documents").where("pluginId", "=", "dev.tantalar.core.probes.v1").execute();
    await kernel.container.resolve(SERVING).invoke("register-entry", {
      fileId: "obsolete", libraryId: libraryIds.Films, itemKey: "gone", title: "Removed", kind: "movie",
    });
    await kernel.shutdown();
    const calls = vi.spyOn(probes, "probeMedia");
    kernel = await boot(options);
    control = await kernel.listen("127.0.0.1", 0);
    jf = kernel.jellyfinAddress!;
    expect((await get("/System/Info/Public")).json.Id).toBe(before.info.Id);
    expect(items((await get("/UserViews", viewerToken)).json).map((view) => view.Id)).toEqual(before.views);
    expect(items((await get("/Items?Recursive=true", viewerToken)).json).map((item) => `${item.Type}:${item.Name}:${item.Id}`).sort())
      .toEqual(before.all);
    expect((await fetch(`${control}/readyz`)).status).toBe(200);
    const result = await fetch(`${control}/api/v1/library`, { headers: adminCookie });
    const library = (await result.json() as Json).items as Json[];
    expect(library.some(item => item.fileId === "obsolete")).toBe(false);
    const movie = items((await get("/Items?Recursive=true&SearchTerm=probe", viewerToken)).json)[0]!;
    expect(movie.RunTimeTicks).toBeGreaterThan(9_000_000);
    const playback = `/Items/${movie.Id}/PlaybackInfo`;
    expect((await get(playback, strangerToken)).status).toBe(404);
    expect(calls).not.toHaveBeenCalled();
    const info = await get(playback, viewerToken);
    expect(info.json.MediaSources[0].MediaStreams[0]).toMatchObject({ Codec: "h264", Height: 240 });
    const stopped = await fetch(`${jf}/Sessions/Playing/Stopped`, {
      method: "POST", headers: { "content-type": "application/json", "x-emby-token": adminToken },
      body: JSON.stringify({ ItemId: movie.Id, PositionTicks: info.json.MediaSources[0].RunTimeTicks }),
    });
    expect(stopped.status).toBe(204);
    expect.soft((await get(`/Items/${movie.Id}`, adminToken)).json.UserData.Played).toBe(true);
    const file = library.find(item => item.title === "Probe Movie")!;
    const negotiated = await fetch(`${control}/api/v1/negotiate/${file.fileId}`, {
      method: "POST", headers: adminCookie,
      body: JSON.stringify({ canPlayContainers: [], canPlayVideo: ["h264"], canPlayAudio: ["aac"], canDirectSubtitles: [], startPositionMs: 400 }),
    });
    expect(await negotiated.json()).toMatchObject({
      mediaInfo: { videoCodec: "h264", height: 240 }, decision: { streamOffsetMs: 400 },
    });
    expect(calls).toHaveBeenCalledTimes(1);
    calls.mockRestore();
  }, 120_000);
});
