/**
 * Jellyfin listener contract. Exercises the dedicated Fastify
 * instance with a real device-token store and a fake catalog source:
 * public discovery shapes, login/logout, auth separation from Control
 * credentials, user-ID checks, case-insensitive routing, the 404 handler and
 * image authorization.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, openDatabase, type Db, type LibraryRecord, type MediaCatalogRecord } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { FastifyInstance } from "fastify";
import { RemoteAccess } from "../apps/server/src/remote-access.js";
import { AuthService } from "../apps/server/src/auth.js";
import { DeviceTokenService } from "../apps/server/src/jellyfin/device-tokens.js";
import { buildJellyfinServer } from "../apps/server/src/jellyfin/server.js";
import { imageTag, jellyfinItemId, naturalKeys, type JellyfinIdentity } from "../apps/server/src/jellyfin/ids.js";
import { baseItemDto, imageTags, type DtoContext } from "../apps/server/src/jellyfin/dto.js";
import { buildViewerCatalog, type CatalogSource } from "../apps/server/src/jellyfin/catalog.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const identity: JellyfinIdentity = { serverId: "1".repeat(32), idKey: "2".repeat(64) };
const now = "2026-12-13T00:00:00.000Z";
const library = (id: string, name: string, kind: LibraryRecord["kind"]): LibraryRecord =>
  ({ id, name, kind, rootPath: `/srv/secret-root/${id}`, enabled: true, createdAt: now, updatedAt: now });
const row = (fileId: string, libraryId: string, itemKey: string, path: string): MediaCatalogRecord =>
  ({ fileId, libraryId, itemKey, versionId: "default", path, quality: "1080p", method: "existing", sourceHash: fileId, importedAt: now, updatedAt: now });

const libraries = [library("lib-open", "Films", "movie"), library("lib-hidden", "Private", "movie")];
const rows: Record<string, MediaCatalogRecord[]> = {
  "lib-open": [row("f-open", "lib-open", "movie-open-2024", "/srv/secret-root/lib-open/Open Film (2024).mkv")],
  "lib-hidden": [row("f-hidden", "lib-hidden", "movie-hidden-2020", "/srv/secret-root/lib-hidden/Hidden Film (2020).mp4")],
};
const grants = new Map<string, string[]>();
const viewers = new Map<string, string[]>();
const artworkCalls: string[] = [];
let logoPath: string | null = null;
const source: CatalogSource = {
  libraries: async () => libraries,
  catalog: async (libraryId) => rows[libraryId] ?? [],
  probe: () => undefined,
  serving: () => ({
    resolveLibraryAccess: async (userId, isAdmin) => (isAdmin ? libraries.map((lib) => lib.id) : grants.get(userId) ?? []),
    invoke: async (operation, payload) => {
      if (operation === "set-viewer") {
        viewers.set(String(payload.userId), payload.libraries as string[]);
        return {};
      }
      if (operation === "browse") {
        const allowed = new Set(viewers.get(String(payload.userId)) ?? []);
        return { items: Object.values(rows).flat().filter((item) => allowed.has(item.libraryId))
          .map((item) => ({ fileId: item.fileId, itemKey: item.itemKey, versionId: item.versionId, kind: "movie", libraryId: item.libraryId })) };
      }
      if (operation === "history") return { history: [] };
      throw new Error(`unexpected ${operation}`);
    },
    enrichItems: async (items) => items.map((item) => ({ ...item, title: item.fileId === "f-open" ? "Open Film" : "Hidden Film",
      artworkUrl: "/x", backdropUrl: "/y", metadataSnapshot: { logoPath } })),
    artwork: async (fileId, variant) => {
      artworkCalls.push(`${fileId}:${variant}`);
      if (variant === "logo" && !logoPath) throw new Error("artwork unavailable");
      return { body: Buffer.from(`image-${fileId}-${variant}`), contentType: "image/jpeg", etag: '"image"' };
    },
  }),
};

let db: Kysely<Db>;
let auth: AuthService;
let app: FastifyInstance;
let viewerId: string;
const warnings: Array<Record<string, unknown>> = [];
const DEVICE = 'MediaBrowser Client="Vitest", Device="Runner", DeviceId="device-1", Version="1.0.0"';

beforeAll(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-jf-contract-")), "c.db") });
  await migrate(db);
  auth = new AuthService(db);
  viewerId = await auth.createUser("viewer", "viewer-password-1", "viewer");
  grants.set(viewerId, ["lib-open"]);
  app = await buildJellyfinServer({
    settings: { serverName: "Tantalar", reportedVersion: "10.10.7" },
    identity,
    deviceTokens: new DeviceTokenService(db, auth),
    source,
    log: { warn: (details) => warnings.push(details) },
  });
});

afterAll(async () => {
  await app.close();
  await db.destroy();
  cleanupTempDirectories();
});

const login = async (username = "viewer", password = "viewer-password-1", deviceId = "device-1") => {
  const response = await app.inject({
    method: "POST", url: "/Users/AuthenticateByName",
    headers: { authorization: DEVICE.replace("device-1", deviceId), "content-type": "application/json" },
    payload: { Username: username, Pw: password },
  });
  return response;
};
const tokenFor = async (deviceId = "device-1") => (await login("viewer", "viewer-password-1", deviceId)).json().AccessToken as string;

describe("public discovery routes", () => {
  it("serve the Jellyfin discovery shapes without auth", async () => {
    const info = await app.inject({ url: "/System/Info/Public", headers: { host: "media.local:8096" } });
    expect(info.statusCode).toBe(200);
    expect(info.json()).toEqual({
      LocalAddress: "http://media.local:8096", ServerName: "Tantalar", Version: "10.10.7",
      ProductName: "Jellyfin Server", OperatingSystem: expect.any(String), Id: identity.serverId, StartupWizardCompleted: true,
    });
    for (const method of ["GET", "POST"] as const) {
      const ping = await app.inject({ method, url: "/System/Ping" });
      expect(ping.statusCode).toBe(200);
      expect(ping.json()).toBe("Jellyfin Server");
    }
    expect((await app.inject({ url: "/Branding/Configuration" })).json()).toEqual({ LoginDisclaimer: "", CustomCss: "", SplashscreenEnabled: false });
    expect((await app.inject({ url: "/Users/Public" })).json()).toEqual([]);
    expect((await app.inject({ url: "/QuickConnect/Enabled" })).json()).toBe(false);
  });

  it("routes paths case-insensitively", async () => {
    expect((await app.inject({ url: "/system/info/public" })).json().Id).toBe(identity.serverId);
    expect((await app.inject({ url: "/SYSTEM/PING" })).statusCode).toBe(200);
  });

  it("returns JSON 404 and logs the path without the query string", async () => {
    warnings.length = 0;
    const response = await app.inject({ url: "/Nope/Route?api_key=secret-token-value&x=1" });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Not Found" });
    expect(warnings).toEqual([{ method: "GET", path: "/Nope/Route" }]);
    expect(JSON.stringify(warnings)).not.toContain("secret-token-value");
  });
});

it("the guide lists the official Jellyfin app only where it does not need a web client from the server", async () => {
  // The official apps for phones and desktop, and a browser, show the web client that the server delivers.
  for (const url of ["/", "/web/", "/web/index.html"]) expect((await app.inject({ url })).statusCode, url).toBe(404);
  const guide = readFileSync(new URL("../docs/guides/jellyfin-clients.md", import.meta.url), "utf8");
  const official = guide.split("\n").filter((line) => line.startsWith("| Jellyfin")).map((line) => line.split("|")[2]!.trim());
  expect(official).toEqual(["Android TV"]);
});

describe("login and session", () => {
  it("issues a device token and a user without admin rights", async () => {
    const response = await login();
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.ServerId).toBe(identity.serverId);
    expect(body.AccessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.User).toMatchObject({ Name: "viewer", Id: viewerId.replace(/-/g, ""), ServerId: identity.serverId });
    expect(body.User.Policy).toMatchObject({
      IsAdministrator: false, EnableAllFolders: false, EnableMediaPlayback: true, EnableVideoPlaybackTranscoding: true,
      EnableAudioPlaybackTranscoding: true, EnablePlaybackRemuxing: false, EnableContentDownloading: true,
      EnableContentDeletion: false, EnableRemoteAccess: true, EnableLiveTvAccess: false,
      EnabledFolders: [jellyfinItemId(identity.idKey, naturalKeys.view("lib-open", "movies"))],
    });
    expect(body.SessionInfo).toMatchObject({ UserId: viewerId.replace(/-/g, ""), Client: "Vitest", DeviceId: "device-1", DeviceName: "Runner" });
    expect(body.SessionInfo.LastPlaybackCheckIn).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.SessionInfo.LastPlaybackCheckIn).toBe(body.User.LastLoginDate);
    expect(body.SessionInfo.SupportedCommands).toEqual([]);
  });

  it("accepts lower-case body fields and rejects bad credentials or a missing device", async () => {
    const lower = await app.inject({ method: "POST", url: "/users/authenticatebyname", headers: { "x-emby-authorization": DEVICE },
      payload: { username: "viewer", pw: "viewer-password-1" } });
    expect(lower.statusCode).toBe(200);
    expect((await login("viewer", "wrong")).statusCode).toBe(401);
    const noDevice = await app.inject({ method: "POST", url: "/Users/AuthenticateByName", payload: { Username: "viewer", Pw: "viewer-password-1" } });
    expect(noDevice.statusCode).toBe(401);
  });

  it("logout revokes the token", async () => {
    const token = await tokenFor("device-logout");
    expect((await app.inject({ url: "/Users/Me", headers: { "x-emby-token": token } })).statusCode).toBe(200);
    const out = await app.inject({ method: "POST", url: "/Sessions/Logout", headers: { "x-emby-token": token } });
    expect(out.statusCode).toBe(204);
    expect((await app.inject({ url: "/Users/Me", headers: { "x-emby-token": token } })).statusCode).toBe(401);
  });

  it("serves capabilities, display preferences and system info to a token holder", async () => {
    const token = await tokenFor();
    const headers = { "x-emby-token": token, "content-type": "application/json" };
    expect((await app.inject({ method: "POST", url: "/Sessions/Capabilities/Full", headers, payload: "" })).statusCode).toBe(204);
    expect((await app.inject({ method: "POST", url: "/Sessions/Capabilities?playableMediaTypes=Video", headers: { "x-emby-token": token } })).statusCode).toBe(204);
    const prefs = await app.inject({ url: "/DisplayPreferences/usersettings?client=emby", headers });
    expect(prefs.json()).toMatchObject({ Id: "usersettings", SortBy: "SortName", Client: "emby" });
    expect((await app.inject({ method: "POST", url: "/DisplayPreferences/usersettings", headers, payload: { a: 1 } })).statusCode).toBe(204);
    expect((await app.inject({ url: "/System/Info", headers })).json()).toMatchObject({
      Id: identity.serverId, HasPendingRestart: false, IsShuttingDown: false, CanSelfRestart: false,
      HasUpdateAvailable: false, SupportsLibraryMonitor: false,
      // The model of the official apps has this field as required.
      WebSocketPortNumber: 8096,
    });
  });
});

describe("authentication boundary", () => {
  it("rejects missing tokens, Control sessions and Tantalar API keys with 401", async () => {
    const session = await auth.createSession(viewerId);
    const apiKey = await auth.createApiKey("jf-test", ["serving.read"]);
    const attempts: Array<Record<string, string>> = [
      {},
      { cookie: `tantalar_session=${session.token}` },
      { authorization: `Bearer ${session.token}` },
      { "x-emby-token": session.token },
      { authorization: `Bearer ${apiKey.key}` },
      { "x-emby-token": apiKey.key },
      { authorization: `MediaBrowser Token="${apiKey.key}"` },
    ];
    for (const headers of attempts) {
      for (const url of ["/System/Info", "/Users/Me", "/UserViews", "/Items", "/Items/Latest"]) {
        expect((await app.inject({ url, headers })).statusCode, `${url} ${Object.keys(headers).join()}`).toBe(401);
      }
    }
    expect((await app.inject({ url: `/Items?api_key=${encodeURIComponent(apiKey.key)}` })).statusCode).toBe(401);
  });

  it("returns 403 when a path or query userId names another user, in any case or form", async () => {
    const token = await tokenFor();
    const headers = { "x-emby-token": token };
    const own = viewerId.replace(/-/g, "");
    const other = "f".repeat(32);
    expect((await app.inject({ url: `/Users/${own.toUpperCase()}`, headers })).statusCode).toBe(200);
    expect((await app.inject({ url: `/Users/${viewerId}/Views`, headers })).statusCode).toBe(200);
    expect((await app.inject({ url: `/Users/${other}`, headers })).statusCode).toBe(403);
    expect((await app.inject({ url: `/Users/${other}/Items`, headers })).statusCode).toBe(403);
    expect((await app.inject({ url: `/Items?userId=${other}`, headers })).statusCode).toBe(403);
    expect((await app.inject({ url: `/Items?USERID=${other}`, headers })).statusCode).toBe(403);
    expect((await app.inject({ url: `/Items?UserId=${own}`, headers })).statusCode).toBe(200);
  });
});

it("returns the authenticated HTTPS path only to Findroid direct play through the registered proxy", async () => {
  const proxy = "192.0.2.10";
  const host = "media.example.test:8443";
  const origin = `https://${host}`;
  const listener = await buildJellyfinServer({
    identity, source, deviceTokens: new DeviceTokenService(db, auth),
    settings: { serverName: "Tantalar", reportedVersion: "10.10.7" },
    remote: new RemoteAccess({
      proxies: [{ address: proxy, class: "remote", target: "jellyfin" }],
      jellyfin: { enabled: true, publicUrl: origin },
      emby: { enabled: false, publicUrl: null },
      control: { enabled: false, publicUrl: null },
    }),
  });
  try {
    const login = await listener.inject({
      method: "POST", url: "/Users/AuthenticateByName", remoteAddress: proxy,
      headers: { host, authorization: 'MediaBrowser Client="Findroid", Device="Android", DeviceId="findroid", Version="0.15.3"' },
      payload: { Username: "viewer", Pw: "viewer-password-1" },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().AccessToken;
    const id = jellyfinItemId(identity.idKey, naturalKeys.movie("movie-open-2024"));
    const url = `/Items/${id}/PlaybackInfo`;
    const playback = (deviceToken: string, enableDirectPlay = true) => listener.inject({
      method: "POST", url, remoteAddress: proxy, headers: { host, "x-emby-token": deviceToken },
      payload: { EnableDirectPlay: enableDirectPlay },
    });
    const response = await playback(token);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    const media = response.json().MediaSources[0];
    // Findroid uses Path verbatim for Http but rebuilds File URLs without the token.
    expect(media.Protocol).toBe("Http");
    expect(media.Path === origin + media.DirectStreamUrl).toBe(true);
    expect(new URL(media.Path).searchParams.get("api_key") === token).toBe(true);
    expect((await playback(token, false)).json().MediaSources[0].Protocol).toBe("File");
    expect((await playback(await tokenFor("other-client"))).json().MediaSources[0].Protocol).toBe("File");

    const direct = await listener.inject({
      method: "POST", url, remoteAddress: "192.0.2.11",
      headers: { host: "media.local:8096", "x-emby-token": token, "x-forwarded-host": host, "x-forwarded-proto": "https" },
    });
    expect(direct.json().MediaSources[0].Protocol).toBe("File");
    expect((await listener.inject({ url, remoteAddress: proxy, headers: { host: "wrong.example.test", "x-emby-token": token } })).statusCode).toBe(403);
  } finally {
    await listener.close();
  }
});

describe("the path that Findroid plays from the home address", () => {
  const signIn = async (client: string, deviceId: string) => (await app.inject({
    method: "POST", url: "/Users/AuthenticateByName",
    headers: { authorization: `MediaBrowser Client="${client}", Device="Android", DeviceId="${deviceId}", Version="1.2.1"` },
    payload: { Username: "viewer", Pw: "viewer-password-1" },
  })).json().AccessToken as string;
  const sourceOf = async (token: string, headers: Record<string, string>, remoteAddress = "192.168.1.30") => {
    const id = jellyfinItemId(identity.idKey, naturalKeys.movie("movie-open-2024"));
    const response = await app.inject({
      method: "POST", url: `/Items/${id}/PlaybackInfo`, remoteAddress, headers: { "x-emby-token": token, ...headers }, payload: {},
    });
    expect(response.statusCode).toBe(200);
    return response.json().MediaSources[0] as Record<string, string>;
  };

  it("has the sign-in for each address that a home app uses", async () => {
    const token = await signIn("Findroid", "findroid-home");
    for (const host of ["192.168.1.20:8096", "10.0.0.4:8096", "[fd12::4]:8096", "100.101.102.103:8096", "nas:8096", "nas.local:8096", "media.lan:8096", "media.home.arpa"]) {
      const media = await sourceOf(token, { host });
      expect(media.Protocol, host).toBe("Http");
      expect(media.Path, host).toBe(`http://${host}${media.DirectStreamUrl}`);
      expect(new URL(media.Path!).searchParams.get("api_key") === token, host).toBe(true);
    }
  });

  it("never names a public host or a request that came through another proxy, and changes no other app", async () => {
    const token = await signIn("Findroid", "findroid-away");
    for (const headers of [
      { host: "media.example.test" }, { host: "media.example.test:8096" }, { host: "203.0.113.9:8096" }, { host: "a b" }, { host: "user@nas:8096" },
      { host: "nas:8096", "x-forwarded-for": "192.168.1.30" }, { host: "nas:8096", "x-forwarded-proto": "https" },
      { host: "nas:8096", "x-forwarded-host": "nas" }, { host: "nas:8096", "x-real-ip": "192.168.1.30" }, { host: "nas:8096", forwarded: "for=192.168.1.30" },
      { host: "nas:8096", via: "1.1 proxy" },
      // nginx without header settings sends the address of its target as host, and closes each connection.
      { host: "192.168.1.20:8096", connection: "close" },
    ] as Array<Record<string, string>>) {
      expect((await sourceOf(token, headers)).Protocol, JSON.stringify(headers)).toBe("File");
    }
    expect((await sourceOf(await signIn("Swiftfin iOS", "other-home"), { host: "nas:8096" })).Protocol).toBe("File");
  });
});

describe("browse boundary and stubs", () => {
  it("lists only granted views and hides other libraries' items", async () => {
    const token = await tokenFor();
    const headers = { "x-emby-token": token };
    const views = (await app.inject({ url: "/UserViews", headers })).json();
    expect(views.Items.map((view: { Name: string }) => view.Name)).toEqual(["Films"]);
    const hiddenId = jellyfinItemId(identity.idKey, naturalKeys.movie("movie-hidden-2020"));
    const openId = jellyfinItemId(identity.idKey, naturalKeys.movie("movie-open-2024"));
    expect((await app.inject({ url: `/Items/${hiddenId}`, headers })).statusCode).toBe(404);
    expect((await app.inject({ url: `/Items/${openId}`, headers })).statusCode).toBe(200);
    const hiddenView = jellyfinItemId(identity.idKey, naturalKeys.view("lib-hidden", "movies"));
    expect((await app.inject({ url: `/Items?ParentId=${hiddenView}`, headers })).statusCode).toBe(404);
    const all = (await app.inject({ url: "/Items?Recursive=true&IncludeItemTypes=Movie", headers })).json();
    expect(all.Items.map((item: { Id: string }) => item.Id)).toEqual([openId]);
    expect(JSON.stringify(all)).not.toContain("secret-root");
  });

  it("answers the empty stubs only for a token holder", async () => {
    const token = await tokenFor();
    const id = jellyfinItemId(identity.idKey, naturalKeys.movie("movie-open-2024"));
    const own = viewerId.replace(/-/g, "");
    const expected: Array<[string, unknown]> = [
      [`/Items/${id}/Similar`, { Items: [], TotalRecordCount: 0, StartIndex: 0 }],
      [`/Items/${id}/SpecialFeatures`, []],
      [`/Items/${id}/LocalTrailers`, []],
      [`/Users/${own}/Items/${id}/LocalTrailers`, []],
      [`/Users/${own}/Items/${id}/Intros`, { Items: [], TotalRecordCount: 0, StartIndex: 0 }],
      [`/Items/Filters`, { Genres: [], Tags: [], OfficialRatings: [], Years: [] }],
      [`/Genres`, { Items: [], TotalRecordCount: 0, StartIndex: 0 }],
      [`/Persons`, { Items: [], TotalRecordCount: 0, StartIndex: 0 }],
      [`/Studios`, { Items: [], TotalRecordCount: 0, StartIndex: 0 }],
      [`/MediaSegments/${id}`, { Items: [], TotalRecordCount: 0, StartIndex: 0 }],
    ];
    for (const [url, body] of expected) {
      expect((await app.inject({ url })).statusCode, url).toBe(401);
      const response = await app.inject({ url, headers: { "x-emby-token": token } });
      expect(response.json(), url).toEqual(body);
    }
    const theme = (await app.inject({ url: `/Items/${id}/ThemeMedia`, headers: { "x-emby-token": token } })).json();
    expect(theme.ThemeVideosResult).toMatchObject({ Items: [], TotalRecordCount: 0 });
  });
});

describe("Image authorization", () => {
  const openId = () => jellyfinItemId(identity.idKey, naturalKeys.movie("movie-open-2024"));
  const hiddenId = () => jellyfinItemId(identity.idKey, naturalKeys.movie("movie-hidden-2020"));

  it("serves a visible item to a token holder and 404s a hidden one", async () => {
    const token = await tokenFor();
    const ok = await app.inject({ url: `/Items/${openId()}/Images/Primary?maxWidth=300&quality=90`, headers: { "x-emby-token": token } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toBe("image/jpeg");
    expect(ok.body).toBe("image-f-open-poster");
    const viaQuery = await app.inject({ url: `/items/${openId()}/images/backdrop/0?api_key=${token}` });
    expect(viaQuery.body).toBe("image-f-open-backdrop");
    expect((await app.inject({ url: `/Items/${hiddenId()}/Images/Primary`, headers: { "x-emby-token": token } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/Items/${openId()}/Images/Backdrop/1`, headers: { "x-emby-token": token } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/Items/${openId()}/Images/Logo`, headers: { "x-emby-token": token } })).statusCode).toBe(404);
    const head = await app.inject({ method: "HEAD", url: `/Items/${openId()}/Images/Primary`, headers: { "x-emby-token": token } });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe("");
  });

  it("gives a title logo only when the title has one, also for the episodes of a series", async () => {
    const token = await tokenFor();
    const headers = { "x-emby-token": token };
    const read = async () => (await app.inject({ url: `/Items/${openId()}`, headers })).json();
    expect((await read()).ImageTags).not.toHaveProperty("Logo");
    logoPath = "/logo.png";
    try {
      const tag = (await read()).ImageTags.Logo as string;
      expect(tag).toBe(imageTag(identity.idKey, openId(), "Logo", "f-open"));
      expect((await app.inject({ url: `/Items/${openId()}/Images/Logo`, headers })).body).toBe("image-f-open-logo");
      expect((await app.inject({ url: `/Items/${openId()}/Images/Logo/0?tag=${tag}` })).body).toBe("image-f-open-logo");
      expect((await app.inject({ url: `/Items/${openId()}/Images/Primary?tag=${tag}` })).statusCode).toBe(401);
      expect((await app.inject({ url: `/Items/${hiddenId()}/Images/Logo`, headers })).statusCode).toBe(404);

      const catalog = await buildViewerCatalog(identity.idKey, {
        ...source,
        libraries: async () => [library("lib-open", "TV", "series")],
        catalog: async () => [row("f-open", "lib-open", "series-show:S01E01", "/tv/Show S01E01.mkv")],
      }, { userId: viewerId, isAdmin: false });
      const ctx = { ...identity, catalog } as DtoContext;
      const id = jellyfinItemId(identity.idKey, naturalKeys.series("series-show"));
      const show = catalog.get(id)!;
      const showTag = imageTag(identity.idKey, id, "Logo", "f-open");
      expect(baseItemDto(ctx, show)).toMatchObject({ ImageTags: { Logo: showTag } });
      const season = catalog.seasons(show as never)[0]!;
      for (const node of [season, catalog.episodes(season)[0]!]) {
        const dto = baseItemDto(ctx, node);
        expect(dto).toMatchObject({ ParentLogoItemId: id, ParentLogoImageTag: showTag });
        expect(dto.ImageTags).not.toHaveProperty("Logo");
      }
    } finally { logoPath = null; }
  });

  it("advertises an uploaded series backdrop even without a provider image", async () => {
    const catalog = await buildViewerCatalog(identity.idKey, {
      ...source,
      libraries: async () => [library("lib-open", "TV", "series")],
      catalog: async () => [row("f-open", "lib-open", "series-show:S01E01", "/tv/Show S01E01.mkv")],
      artworkVersions: async () => new Map([["series:series-show:backdrop", "new-image"]]),
    }, { userId: viewerId, isAdmin: false });
    const id = jellyfinItemId(identity.idKey, naturalKeys.series("series-show"));
    const show = catalog.get(id)!;
    expect(imageTags({ ...identity, catalog }, show).Backdrop)
      .toBe(imageTag(identity.idKey, id, "Backdrop", "f-open:new-image"));
  });

  it("serves a tokenless request only with the tag from the browse DTO", async () => {
    const token = await tokenFor();
    const dto = (await app.inject({ url: `/Items/${openId()}`, headers: { "x-emby-token": token } })).json();
    const tag = dto.ImageTags.Primary as string;
    expect(tag).toBe(imageTag(identity.idKey, openId(), "Primary", "f-open"));
    expect(dto.BackdropImageTags).toEqual([imageTag(identity.idKey, openId(), "Backdrop", "f-open")]);

    artworkCalls.length = 0;
    expect((await app.inject({ url: `/Items/${openId()}/Images/Primary` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/Items/${openId()}/Images/Primary?tag=${"0".repeat(32)}` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/Items/${openId()}/Images/Backdrop?tag=${tag}` })).statusCode).toBe(401);
    // An unknown or hidden item answers 401 too, so existence does not leak.
    expect((await app.inject({ url: `/Items/${"9".repeat(32)}/Images/Primary?tag=${tag}` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/Items/${hiddenId()}/Images/Primary?tag=${tag}` })).statusCode).toBe(401);
    expect(artworkCalls).toEqual([]);

    const ok = await app.inject({ url: `/Items/${openId()}/Images/Primary?tag=${tag}&fillWidth=200&format=jpg` });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe("image-f-open-poster");
    const upper = await app.inject({ url: `/Items/${openId()}/Images/Primary?TAG=${tag.toUpperCase()}` });
    expect(upper.statusCode).toBe(200);
    // An invalid token is never downgraded to the tag path.
    expect((await app.inject({ url: `/Items/${openId()}/Images/Primary?tag=${tag}`, headers: { "x-emby-token": "revoked" } })).statusCode).toBe(401);
  });
});
