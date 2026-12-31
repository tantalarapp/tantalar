/**
 * What the Emby listener does differently from the Jellyfin listener.
 *
 * Jellyfin started from Emby, so both listeners share the routes, the item
 * tree, the grants and the playback of this folder. An Emby app differs in
 * these points, all checked against Emby Server 4.10.3.0:
 *  - it puts `/emby` before each path, and its sign-in values also in the query;
 *  - most of the apps are web apps, so their requests need CORS answers;
 *  - Home comes as a list of sections, and settings as one map for each account;
 *  - a deletion can come as `POST .../Delete`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { MediaProbeStream, VideoRangeType } from "../media-probe.js";
import type { Preferences } from "../ui-preferences.js";
import { baseItemDto, queryResult } from "./dto.js";
import { jellyfinItemId } from "./ids.js";
import { routeParam, type JellyfinRouteContext } from "./server.js";

/** An app can know this server as a Jellyfin and as an Emby server, so each one has its own ID. */
export const embyServerId = (idKey: string) => jellyfinItemId(idKey, "server:emby");

/** The path without the `/emby` that Emby apps put before it. */
export function withoutEmbyPrefix(url: string): string {
  const path = url.replace(/^\/emby(?=[/?]|$)/i, "");
  // A full address stays as it is, because the remote access gate reads its host.
  return path === "" || path.startsWith("?") ? `/${path}` : path;
}

const ALLOWED_HEADERS = ["Accept", "Accept-Language", "Authorization", "Cache-Control", "Content-Type", "If-Modified-Since", "If-None-Match", "Range",
  "X-MediaBrowser-Token", "X-Emby-Token", "X-Emby-Authorization", "X-Emby-Client", "X-Emby-Client-Version", "X-Emby-Device-Id", "X-Emby-Device-Name", "X-Emby-Language"].join(", ");

/**
 * Emby apps are web apps with an origin of their own, so each origin may read
 * the answers. This opens nothing: the listener has no cookies, and a page
 * without a device token gets the same refusal as any other client.
 */
export function allowWebApps(app: FastifyInstance): void {
  app.addHook("onRequest", async (request, reply) => {
    reply.header("access-control-allow-origin", "*");
    reply.header("cross-origin-resource-policy", "cross-origin");
    if (request.method !== "OPTIONS") {
      reply.header("access-control-expose-headers", "Accept-Ranges, Content-Length, Content-Range, Retry-After");
      return;
    }
    return reply
      .header("access-control-allow-methods", "GET, HEAD, POST, DELETE, OPTIONS")
      .header("access-control-allow-headers", ALLOWED_HEADERS)
      .header("access-control-max-age", "600")
      .code(204).send();
  });
}

const VIDEO_RANGES: Partial<Record<VideoRangeType, readonly [range: string, type: string, subType: string]>> = {
  HDR10: ["HDR 10", "Hdr10", "Hdr10"],
  HDR10Plus: ["HDR 10+", "Hdr10Plus", "Hdr10Plus0"],
  HLG: ["HLG", "HyperLogGamma", "HyperLogGamma"],
  DOVI: ["Dolby Vision", "DolbyVision", "DoviProfile50"],
  DOVIWithHDR10: ["Dolby Vision", "DolbyVision", "DoviProfile81"],
  DOVIWithHDR10Plus: ["Dolby Vision", "DolbyVision", "DoviProfile81"],
  DOVIWithSDR: ["Dolby Vision", "DolbyVision", "DoviProfile82"],
  DOVIWithHLG: ["Dolby Vision", "DolbyVision", "DoviProfile84"],
};

/** The fields that Emby names differently in a media stream. */
export function embyStreamFields(stream: MediaProbeStream): Record<string, unknown> {
  const [range, type, subType] = VIDEO_RANGES[stream.videoRangeType ?? "SDR"] ?? ["SDR", "None", "None"];
  return {
    VideoRange: stream.type === "video" ? range : undefined,
    VideoRangeType: undefined,
    ExtendedVideoType: type,
    ExtendedVideoSubType: subType,
    ExtendedVideoSubTypeDescription: subType,
    Protocol: "File",
    AttachmentSize: 0,
    // Tracks inside a file are not delivered as separate files.
    SupportsExternalStream: false,
    ...(stream.type === "subtitle" ? { SubtitleLocationType: "InternalStream" } : {}),
  };
}

// ---- Settings that an app saves for the account ----

const SETTINGS_KEY = "embySettings";
const MAX_SETTINGS = 500;
const MAX_NAME = 256;
const MAX_VALUE = 4_000;
/** The preferences are read for each page of an app, so all settings together stay small. */
const MAX_SIZE = 128 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The text settings of a saved or sent map. All other values are dropped. */
function textSettings(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(isRecord(value) ? value : {})
    .filter((entry): entry is [string, string] => entry[0].length <= MAX_NAME && typeof entry[1] === "string" && entry[1].length <= MAX_VALUE));
}

/** Save the settings of an app. `partial` keeps the settings that it does not name; null removes one. */
export const saveEmbySettings = (body: unknown, partial: boolean) => (preferences: Preferences): Preferences | null => {
  const sent = isRecord(body) ? body : {};
  const kept = Object.entries(partial ? textSettings(preferences[SETTINGS_KEY]) : {}).filter(([name]) => !Object.hasOwn(sent, name));
  const next = Object.fromEntries([...kept, ...Object.entries(textSettings(sent))]);
  return Object.keys(next).length > MAX_SETTINGS || JSON.stringify(next).length > MAX_SIZE ? null : { [SETTINGS_KEY]: next };
};

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** Item routes that only Emby has. `rows` are the shared handlers of the home rows. */
export function registerEmbyItemRoutes(app: FastifyInstance, context: JellyfinRouteContext, rows: Record<"views" | "resume" | "nextUp" | "latest", Handler>): void {
  const section = (name: string, id: string, sectionType: string, monitor: string[], extra: Record<string, unknown> = {}) => ({
    Name: name, Id: id, SectionType: sectionType, Monitor: monitor, ItemTypes: [], ExcludedFolders: [], CardSizeOffset: 0,
    IncludeNextUpInResume: false, Query: { StudioIds: [], TagIds: [], GenreIds: [], CollectionTypes: [] }, ...extra,
  });
  const watched = ["videoplayback", "markplayed"];

  app.get("/Users/:userId/HomeSections", async (request, reply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const ctx = await context.viewer(user, { enrich: false });
    return [
      section("My Media", "smalllibrarytiles", "userviews", [], { CardSizeOffset: -1 }),
      section("Continue Watching", "resume", "resume", watched),
      section("Next Up", "nextup", "nextup", watched),
      ...ctx.catalog.views.map((view) => section(`Latest ${view.name}`, `latestmedia_${view.id}`, "latestmedia", watched,
        { CollectionType: view.collectionType, ParentId: view.id, ParentItem: baseItemDto(ctx, view) })),
    ];
  });

  app.get("/Users/:userId/Sections/:sectionId/Items", async (request, reply) => {
    const id = routeParam(request, "sectionId") ?? "";
    if (id === "smalllibrarytiles") return rows.views(request, reply);
    if (id === "resume") return rows.resume(request, reply);
    if (id === "nextup") return rows.nextUp(request, reply);
    const latest = /^latestmedia_([0-9a-f]{32})$/i.exec(id);
    if (!latest) {
      return await context.requireUser(request, reply) ? reply.code(404).send({ error: "Not Found" }) : reply;
    }
    (request.query as Record<string, unknown>).ParentId = latest[1];
    const items = await rows.latest(request, reply);
    return Array.isArray(items) ? queryResult(items, items.length, 0) : items;
  });

  const answer = (body: unknown) => async (request: FastifyRequest, reply: FastifyReply) =>
    await context.requireUser(request, reply) ? body : reply;
  // Live TV is not a part of Tantalar. A page of a show asks for its next broadcasts.
  app.get("/LiveTv/Info", answer({ IsEnabled: false, EnabledUsers: [] }));
  // Lists that Tantalar does not keep. An app hides the tab or the filter of an empty list, and reports an error for a missing one.
  for (const path of ["/LiveTv/Programs", "/Artists", "/Artists/AlbumArtists", "/Trailers", "/Tags", "/Years", "/OfficialRatings", "/Containers",
    "/VideoCodecs", "/AudioCodecs", "/SubtitleCodecs", "/StreamLanguages", "/ExtendedVideoTypes", "/ItemTypes", "/Channels",
    "/Items/:itemId/InstantMix", "/Items/:itemId/CriticReviews"]) app.get(path, answer(queryResult([], 0, 0)));
  for (const path of ["/Items/Prefixes", "/Artists/Prefixes", "/Movies/Recommendations", "/Features", "/web/ConfigurationPages"]) app.get(path, answer([]));
  app.get("/Users/:userId/Items/:itemId/SpecialFeatures", answer([]));
  app.get("/Users/:userId/Items/:itemId/LocalTrailers", answer([]));
  app.post("/Users/:userId/SearchedItems", async (request, reply) =>
    // Tantalar keeps no list of earlier searches.
    await context.requireUser(request, reply) ? reply.code(204).send() : reply);
}

/** What a person sees who opens the address for apps in a browser. */
const WEB_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Tantalar</title></head>
<body><h1>Tantalar</h1><p>This address is for Emby apps. To watch in a browser, open the main address of your Tantalar server.</p></body>
</html>
`;

/** System and account routes that only Emby has. */
export function registerEmbyRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  const { deps } = context;
  // An app reads these files of the web client before it accepts an address. Tantalar has no Emby web client, so it says what it is.
  // Also answer `/`, `/web`, `/web/` (and `/emby`, `/emby/web`, `/emby/web/` via withoutEmbyPrefix) so a browser sees the info page instead of 404 JSON.
  const sendWebPage = async (_request: FastifyRequest, reply: FastifyReply) => reply.type("text/html; charset=utf-8").send(WEB_PAGE);
  app.get("/", sendWebPage);
  app.get("/web", sendWebPage);
  app.get("/web/index.html", sendWebPage);
  app.get("/web/manifest.json", async () => ({ name: "Tantalar", short_name: "Tantalar", start_url: "index.html" }));
  app.get("/web/strings/en-US.json", async () => ({}));
  app.get("/Branding/Css.css", async (_request, reply) => reply.type("text/css").send(""));
  app.get("/System/Endpoint", async (request, reply) => {
    if (!(await context.requireUser(request, reply))) return reply;
    return { IsLocal: false, IsInNetwork: context.network(request) === "local" };
  });

  app.get("/UserSettings/:userId", async (request, reply) => {
    const user = await context.requireUser(request, reply);
    return user ? textSettings((await deps.preferences?.read(user.userId))?.[SETTINGS_KEY]) : reply;
  });
  for (const [path, partial] of [["/UserSettings/:userId", false], ["/UserSettings/:userId/Partial", true]] as const) {
    app.post(path, async (request, reply) => {
      const user = await context.requireUser(request, reply);
      if (!user) return reply;
      await deps.preferences?.change(user.userId, saveEmbySettings(request.body, partial));
      return reply.code(204).send();
    });
  }
}
