/**
 * Dedicated listener for Jellyfin apps, and with the protocol
 * "emby" the one for Emby apps. `emby.ts` holds what the two do differently.
 *
 * A second Fastify instance, separate from the Control API on 8790:
 *  - case-insensitive routes and query keys, as Jellyfin clients expect;
 *  - no cookie support: only Jellyfin device tokens authenticate here, so
 *    Control session cookies and `tantalar_*` API keys get 401;
 *  - the acting user is always the token's user, with the live role;
 *  - logs never contain a query string (tokens travel in `api_key` and `tag`).
 */
import type { IncomingMessage } from "node:http";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import type { ClientProtocol } from "@tantalar/config";
import { parseJellyfinAuth, type JellyfinAuthInfo } from "./auth-header.js";
import type { DeviceTokenRecord, DeviceTokenService, DeviceTokenUser } from "./device-tokens.js";
import { buildViewerCatalog, type CatalogSource, type ViewerCatalog } from "./catalog.js";
import type { DtoContext } from "./dto.js";
import { allowWebApps, embyServerId, registerEmbyRoutes, withoutEmbyPrefix } from "./emby.js";
import { favouriteCheck } from "./favourites.js";
import { sameUserId, type JellyfinIdentity } from "./ids.js";
import { registerSystemRoutes } from "./routes-system.js";
import { registerUserRoutes } from "./routes-users.js";
import { registerItemRoutes } from "./routes-items.js";
import { registerImageRoutes } from "./routes-images.js";
import { PlaySessionRegistry } from "./playback.js";
import { registerPlaybackRoutes } from "./routes-playback.js";
import { registerStreamRoutes } from "./routes-stream.js";
import { registerSubtitleRoutes } from "./subtitles.js";
import { registerSessionRoutes } from "./routes-sessions.js";
import { compressAnswers } from "../compress-answers.js";
import type { RemoteAccess } from "../remote-access.js";
import type { AccountPreferences } from "../ui-preferences.js";
import type { MediaSegmentStore } from "../media-segments.js";
import { viewerNetwork } from "../serving.js";

export interface JellyfinServerDeps {
  /** The API that the listener speaks. Default "jellyfin". */
  protocol?: ClientProtocol;
  settings: { serverName: string; reportedVersion: string; port?: number };
  identity: JellyfinIdentity;
  deviceTokens: DeviceTokenService;
  source: CatalogSource;
  /** Physical media access for streaming; absent in browse-only tests. */
  media?: JellyfinMedia;
  /** Saved preferences of the accounts: favourites and the display settings of apps; absent in browse-only tests. */
  preferences?: AccountPreferences;
  log?: { warn(details: Record<string, unknown>, message: string): void };
  /** Private remote access gate; absent means every request is direct. */
  remote?: RemoteAccess;
  /** Direct (non-proxied) sign-in rate limits; defaults protect local/LAN listeners. */
  directSignInLimits?: {
    peerAttempts?: number;
    peerWindowMs?: number;
    accountAttempts?: number;
    accountWindowMs?: number;
    now?: () => number;
  };
  /** Threshold in ms above which PlaybackInfo logs a slow-start warning. Default 5000. */
  slowPlaybackInfoMs?: number;
  /** Cached intro/recap/credits segments served to Jellyfin apps via GET /MediaSegments/:itemId. */
  mediaSegments?: MediaSegmentStore;
}

export interface JellyfinMedia {
  /** Registered fileId to its on-disk path (null when unknown or disabled). */
  resolvePath(fileId: string): Promise<string | null>;
  /** Roots of the enabled libraries. */
  mediaRoots(): Promise<readonly string[]>;
  hlsRoot?: string;
  resolveSegmentPath?(sessionId: string, segment: string): string | null;
}

export interface ViewerOptions {
  /** Metadata enrichment (titles, artwork facts). Default true. */
  enrich?: boolean;
  /** Watch progress and favourites. Default true. */
  progress?: boolean;
  /** Resolve only allowed views (no serving browse/history/enrichment). */
  viewsOnly?: boolean;
  /** Scope visibility lookup to a single normalized Jellyfin item ID when possible. */
  targetId?: string;
}

export interface JellyfinUser extends DeviceTokenUser {
  token: string;
  record: DeviceTokenRecord;
  auth: JellyfinAuthInfo;
}

export interface JellyfinRouteContext {
  deps: JellyfinServerDeps;
  /** The listener speaks the API of Emby. */
  emby: boolean;
  serverId: string;
  /** Token and app facts of a request, without a check of the token. */
  readAuth(request: FastifyRequest): JellyfinAuthInfo;
  /**
   * Sends 401/403 itself and returns null when the request may not proceed.
   * `tokenInTag` also reads the device token from the query value `tag`.
   */
  requireUser(request: FastifyRequest, reply: FastifyReply, tokenInTag?: boolean): Promise<JellyfinUser | null>;
  /** Catalog and DTO context for the authenticated user, with live grants. */
  viewer(user: JellyfinUser, options?: ViewerOptions): Promise<DtoContext>;
  /** Playback limits for this request, by the same address rule as the web player. */
  network(request: FastifyRequest): "local" | "remote";
  /** Client play sessions, keyed by user and PlaySessionId. */
  playSessions: PlaySessionRegistry;
}

/** Raw query values by case-insensitive key, in the order of the request. */
function rawQueryParam(request: FastifyRequest, name: string): unknown[] {
  const query = request.query as Record<string, unknown> | undefined;
  if (!query || typeof query !== "object") return [];
  const wanted = name.toLowerCase();
  return Object.keys(query).filter((key) => key.toLowerCase() === wanted).flatMap((key) => query[key]);
}

/** Query value by case-insensitive key; the first value of a repeated key. */
export function queryParam(request: FastifyRequest, name: string): string | undefined {
  const [value] = rawQueryParam(request, name);
  return typeof value === "string" ? value : undefined;
}

/** Query list: Jellyfin reads `a=1&a=2` as `a=1,2`. */
export function queryListParam(request: FastifyRequest, name: string): string | undefined {
  const values = rawQueryParam(request, name);
  return values.length ? values.join(",") : undefined;
}

/** Route parameter by case-insensitive name. */
export function routeParam(request: FastifyRequest, name: string): string | undefined {
  const params = request.params as Record<string, unknown> | undefined;
  const value = params?.[name];
  return typeof value === "string" ? value : undefined;
}

const pathOnly = (url: string) => url.split("?")[0] ?? "";

export async function buildJellyfinServer(deps: JellyfinServerDeps): Promise<FastifyInstance> {
  const protocol = deps.protocol ?? "jellyfin";
  const emby = protocol === "emby";
  const app = Fastify({
    logger: false, routerOptions: { caseSensitive: false, ignoreTrailingSlash: true },
    rewriteUrl: (request: IncomingMessage) => (emby ? withoutEmbyPrefix(request.url ?? "/") : request.url ?? "/"),
  });
  // First hook: classify the immediate peer before any parser, route or 404 handler.
  deps.remote?.install(app, protocol);
  if (emby) allowWebApps(app);
  compressAnswers(app);
  await app.register(websocket);

  // Clients often send `Content-Type: application/json` with an empty body.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    const text = String(body ?? "").trim();
    if (text === "") return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(Object.assign(new Error("invalid JSON body"), { statusCode: 400 }), undefined);
    }
  });
  // The Emby web and Android clients send the sign-in and other small bodies as a form.
  if (emby) {
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) =>
      done(null, Object.fromEntries(new URLSearchParams(String(body ?? "")))));
    // With `reqformat=json` they send JSON as plain text, so that a browser needs no preflight request.
    app.removeContentTypeParser("text/plain");
    app.addContentTypeParser("text/plain", { parseAs: "string" }, (request, body, done) => {
      if (queryParam(request, "reqformat") !== "json") return done(null, undefined);
      try { done(null, JSON.parse(String(body ?? "").trim() || "{}")); }
      catch { done(Object.assign(new Error("invalid JSON body"), { statusCode: 400 }), undefined); }
    });
  }
  // Other bodies (capability reports and so on) are not read.
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, _body, done) => done(null, undefined));

  app.setNotFoundHandler((request, reply) => {
    deps.log?.warn({ method: request.method, path: pathOnly(request.url) }, `${protocol} route not found`);
    return reply.code(404).send({ error: "Not Found" });
  });
  app.setErrorHandler((error: { statusCode?: number; message?: string }, request, reply) => {
    const status = typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) deps.log?.warn({ method: request.method, path: pathOnly(request.url) }, `${protocol} route failed`);
    return reply.code(status).send({ error: status >= 500 ? "Internal Server Error" : error.message ?? "Bad Request" });
  });

  const serverId = emby ? embyServerId(deps.identity.idKey) : deps.identity.serverId;
  const readAuth = (request: FastifyRequest) => parseJellyfinAuth(request.headers, request.query as Record<string, unknown>, emby);

  const requireUser = async (request: FastifyRequest, reply: FastifyReply, tokenInTag = false): Promise<JellyfinUser | null> => {
    let auth = readAuth(request);
    if (!auth.token && tokenInTag) auth = parseJellyfinAuth(request.headers, { api_key: queryParam(request, "tag") });
    const result = auth.token ? await deps.deviceTokens.authenticateToken(auth.token) : null;
    if (!auth.token || !result) {
      await reply.code(401).send({ error: "Unauthorized" });
      return null;
    }
    const pathUser = routeParam(request, "userId");
    const queryUser = queryParam(request, "userId");
    for (const presented of [pathUser, queryUser]) {
      if (presented !== undefined && presented !== "" && !sameUserId(presented, result.user.userId)) {
        await reply.code(403).send({ error: "Forbidden" });
        return null;
      }
    }
    return { ...result.user, token: auth.token, record: result.record, auth };
  };

  const viewer = async (user: JellyfinUser, options: ViewerOptions = {}): Promise<DtoContext> => ({
    serverId,
    ...(emby ? { emby } : {}),
    idKey: deps.identity.idKey,
    catalog: await buildViewerCatalog(deps.identity.idKey, deps.source, { userId: user.userId, isAdmin: user.role === "admin" }, options) as ViewerCatalog,
    ...(deps.preferences && options.progress !== false && !options.viewsOnly
      ? { isFavourite: favouriteCheck(await deps.preferences.read(user.userId)) } : {}),
  });

  // The configured class of a registered proxy counts. For all others, a header can only take the home limits away.
  const network = (request: FastifyRequest) => {
    const proxied = deps.remote?.proxied(request);
    if (proxied) return proxied.proxy.class === "lan" ? "local" as const : "remote" as const;
    return viewerNetwork(request);
  };

  const context: JellyfinRouteContext = { deps, emby, serverId, readAuth, requireUser, viewer, network, playSessions: new PlaySessionRegistry() };
  registerSystemRoutes(app, context);
  registerUserRoutes(app, context);
  registerItemRoutes(app, context);
  registerImageRoutes(app, context);
  registerPlaybackRoutes(app, context);
  registerStreamRoutes(app, context);
  registerSubtitleRoutes(app, context);
  registerSessionRoutes(app, context);
  if (emby) registerEmbyRoutes(app, context);

  // Jellyfin and Emby clients open a WebSocket on `/socket` (and `/embywebsocket`) for
  // optional keepalive / push notifications. Handle upgrades cleanly with device-token auth
  // so clients do not spam route-not-found warnings.
  const socketPaths = emby ? ["/socket", "/embywebsocket"] : ["/socket"];
  for (const socketPath of socketPaths) {
    app.get(socketPath, { websocket: true } as never, ((socket: {
      send(data: string): void;
      close(code?: number, reason?: string): void;
      on(event: string, listener: (...args: unknown[]) => void): void;
      readyState?: number;
    }, request: FastifyRequest) => {
      void (async () => {
        const auth = readAuth(request);
        const result = auth.token ? await deps.deviceTokens.authenticateToken(auth.token) : null;
        if (!auth.token || !result) {
          socket.close(4401, "Unauthorized");
          return;
        }
        try {
          socket.send(JSON.stringify({ MessageType: "ForceKeepAlive", Data: 60 }));
        } catch {
          return;
        }
        socket.on("message", (raw: unknown) => {
          try {
            const parsed = JSON.parse(String(raw ?? "")) as { MessageType?: string };
            if (parsed.MessageType === "KeepAlive") {
              socket.send(JSON.stringify({ MessageType: "KeepAlive" }));
            }
          } catch {
            // Ignore malformed keepalive frames.
          }
        });
      })();
    }) as never);
  }
  return app;
}
