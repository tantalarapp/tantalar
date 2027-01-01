/**
 * Jellyfin playback reporting and played state.
 *
 * Session reports open, touch and close serving sessions (`mode: "direct"`
 * for direct play), so Control Playback Administration lists Jellyfin
 * playback and importers keep files that are playing. Progress writes the
 * resume point with `allowRewind`, because a client report is the truth
 * after a seek back.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CatalogFile, CatalogNode } from "./catalog.js";
import { baseItemDto, itemName } from "./dto.js";
import { changeFavourite, favouriteCheck, favouriteTitle } from "./favourites.js";
import { normalizeJellyfinId, sameUserId } from "./ids.js";
import { resolvePlayable, validPlaySessionId, type PlayableTarget, type PlaySession } from "./playback.js";
import { inputBoolean, inputNumber, inputString } from "./routes-playback.js";
import { queryParam, routeParam, type JellyfinRouteContext, type JellyfinUser } from "./server.js";

const msFromTicks = (ticks: number) => Math.max(0, Math.floor(ticks / 10_000));

export function registerSessionRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  const { deps, playSessions } = context;
  const noContent = (reply: FastifyReply) => reply.code(204).send();

  /** Authenticated user plus the reported item inside live grants; null after a reply. */
  const reported = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return null;
    const bodyUser = inputString(request, "UserId");
    if (bodyUser && !sameUserId(bodyUser, user.userId)) {
      await reply.code(403).send({ error: "Forbidden" });
      return null;
    }
    const serving = deps.source.serving();
    const itemId = routeParam(request, "itemId") ?? inputString(request, "ItemId");
    const ctx = await context.viewer(user, { enrich: false, progress: false, targetId: normalizeJellyfinId(itemId) ?? undefined });
    const target = serving ? resolvePlayable(ctx, itemId, inputString(request, "MediaSourceId")) : null;
    if (!serving || !target) {
      await reply.code(404).send({ error: "Not Found" });
      return null;
    }
    return { user, serving, target };
  };

  /** Client PlaySessionId, or a stable key from the device and file. */
  const sessionKey = (request: FastifyRequest, user: JellyfinUser, target: PlayableTarget) => {
    const presented = inputString(request, "PlaySessionId");
    if (validPlaySessionId(presented)) return presented;
    return createHash("sha256").update(`${user.auth.deviceId ?? user.record.deviceId}\0${target.file.fileId}`).digest("hex").slice(0, 32);
  };

  /** The live serving session for this report, opened as direct play when needed. */
  const ensureSession = async (
    serving: NonNullable<ReturnType<typeof deps.source.serving>>,
    user: JellyfinUser,
    target: PlayableTarget,
    playSessionId: string,
    network: "local" | "remote",
  ): Promise<PlaySession | null> => {
    const existing = playSessions.get(user.userId, playSessionId);
    if (existing && existing.fileId === target.file.fileId) {
      const state = await serving.invoke("session-state", { sessionId: existing.servingSessionId }).catch(() => null) as
        { closed?: boolean; userId?: string } | null;
      if (state && !state.closed && state.userId === user.userId) return existing;
    }
    const opened = await serving.invoke("open-session", {
      userId: user.userId,
      fileId: target.file.fileId,
      mode: "direct",
      reason: `${context.emby ? "Emby" : "Jellyfin"} client direct play.`,
      client: user.auth.client ?? user.record.client,
      network,
    }).catch(() => null) as { sessionId?: string } | null;
    if (!opened?.sessionId) return null;
    const session: PlaySession = {
      userId: user.userId, playSessionId, itemId: target.node.id, fileId: target.file.fileId,
      servingSessionId: opened.sessionId, mode: "direct",
    };
    playSessions.set(session);
    return session;
  };

  const writeResume = async (serving: NonNullable<ReturnType<typeof deps.source.serving>>, user: JellyfinUser, fileId: string, positionMs: number) => {
    if (!deps.source.probe(fileId)?.durationMs) await deps.source.prepareProbe?.(fileId);
    const durationMs = deps.source.probe(fileId)?.durationMs;
    await serving.invoke("set-resume", { userId: user.userId, fileId, positionMs, durationMs, allowRewind: true });
  };

  const start = async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await reported(request, reply);
    if (!found) return reply;
    const session = await ensureSession(found.serving, found.user, found.target, sessionKey(request, found.user, found.target), context.network(request));
    if (session) await found.serving.invoke("session-touch", { sessionId: session.servingSessionId }).catch(() => undefined);
    return noContent(reply);
  };
  app.post("/Sessions/Playing", start);
  app.post("/PlayingItems/:itemId", start);

  const progress = async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await reported(request, reply);
    if (!found) return reply;
    const session = await ensureSession(found.serving, found.user, found.target, sessionKey(request, found.user, found.target), context.network(request));
    const offsetMs = session?.mode === "hls" ? (session.streamOffsetMs ?? 0) : 0;
    const ticks = inputNumber(request, "PositionTicks");
    const positionMs = ticks !== undefined && ticks >= 0 ? msFromTicks(ticks) + offsetMs : undefined;
    try {
      if (positionMs !== undefined) await writeResume(found.serving, found.user, found.target.file.fileId, positionMs);
    } catch {
      return reply.code(404).send({ error: "Not Found" });
    }
    if (session) {
      await found.serving.invoke("session-touch", {
        sessionId: session.servingSessionId,
        paused: inputBoolean(request, "IsPaused"),
        ...(positionMs !== undefined ? { positionMs } : {}),
      }).catch(() => undefined);
    }
    return noContent(reply);
  };
  app.post("/Sessions/Playing/Progress", progress);
  app.post("/PlayingItems/:itemId/Progress", progress);

  const stop = async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await reported(request, reply);
    if (!found) return reply;
    const key = sessionKey(request, found.user, found.target);
    const session = playSessions.get(found.user.userId, key);
    const offsetMs = session?.mode === "hls" ? (session.streamOffsetMs ?? 0) : 0;
    const ticks = inputNumber(request, "PositionTicks");
    try {
      if (ticks !== undefined && ticks >= 0) await writeResume(found.serving, found.user, found.target.file.fileId, msFromTicks(ticks) + offsetMs);
    } catch {
      return reply.code(404).send({ error: "Not Found" });
    }
    if (session) {
      await found.serving.invoke("close-session", { sessionId: session.servingSessionId, reason: "client_stopped" }).catch(() => undefined);
      playSessions.delete(found.user.userId, key);
    }
    return noContent(reply);
  };
  app.post("/Sessions/Playing/Stopped", stop);
  app.delete("/PlayingItems/:itemId", stop);

  // An app ends its conversion before it asks for another audio track or subtitle.
  const endEncoding = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const key = queryParam(request, "playSessionId");
    const session = playSessions.get(user.userId, key);
    if (session?.mode === "hls") {
      await deps.source.serving()?.invoke("close-session", { sessionId: session.servingSessionId, reason: "client_restart" }).catch(() => undefined);
      playSessions.delete(user.userId, session.playSessionId);
    }
    return noContent(reply);
  };
  app.delete("/Videos/ActiveEncodings", endEncoding);

  app.post("/Sessions/Playing/Ping", async (request, reply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const key = inputString(request, "PlaySessionId");
    const session = playSessions.get(user.userId, key);
    const serving = deps.source.serving();
    if (session && serving) {
      try {
        const libraries = await serving.resolveLibraryAccess(user.userId, user.role === "admin");
        await serving.invoke("set-viewer", { userId: user.userId, libraries: [...libraries] });
        await serving.invoke("authorize", { userId: user.userId, fileId: session.fileId });
      } catch {
        await serving.invoke("close-session", { sessionId: session.servingSessionId, reason: "grant_revoked" }).catch(() => undefined);
        if (key) playSessions.delete(user.userId, key);
        return reply.code(404).send({ error: "Not Found" });
      }
      await serving.invoke("session-touch", { sessionId: session.servingSessionId }).catch(() => undefined);
    }
    return noContent(reply);
  });

  // ---- Played state ----

  /** Leaf files that carry the played state of a node (primary version of each). */
  const playedFiles = (catalog: Awaited<ReturnType<typeof context.viewer>>["catalog"], node: CatalogNode, all: boolean): CatalogFile[] => {
    const leaves = node.type === "Movie" || node.type === "Episode" ? [node]
      : node.type === "Series" || node.type === "Season" ? catalog.descendants(node).filter((item) => item.type === "Episode")
        : [];
    return leaves.flatMap((leaf) => (all ? catalog.files(leaf) : catalog.files(leaf).slice(0, 1)));
  };

  /** The item of the path inside live grants, with the serving plugin; null after a reply. */
  const stateTarget = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return null;
    const serving = deps.source.serving();
    const id = normalizeJellyfinId(routeParam(request, "itemId"));
    const ctx = await context.viewer(user, { enrich: false, progress: false, targetId: id ?? undefined });
    const node = id ? ctx.catalog.get(id) : null;
    if (!serving || !node || playedFiles(ctx.catalog, node, false).length === 0) {
      await reply.code(404).send({ error: "Not Found" });
      return null;
    }
    return { user, serving, ctx, node };
  };
  type StateTarget = NonNullable<Awaited<ReturnType<typeof stateTarget>>>;

  /**
   * Watched state covers every version of a movie and every file of an
   * episode. Unplayed also clears the saved position, as Jellyfin does.
   */
  const writePlayed = async ({ user, serving, ctx, node }: StateTarget, played: boolean) => {
    for (const file of playedFiles(ctx.catalog, node, !played)) {
      await serving.invoke("set-watched", { userId: user.userId, fileId: file.fileId, watched: played });
      if (!played) await serving.invoke("set-resume", { userId: user.userId, fileId: file.fileId, positionMs: 0, allowRewind: true });
    }
  };

  const savedState = async (reply: FastifyReply, { user, node }: StateTarget) => {
    const after = await context.viewer(user, { enrich: false, targetId: node.id });
    const refreshed = after.catalog.get(node.id);
    return refreshed ? baseItemDto(after, refreshed).UserData : reply.code(404).send({ error: "Not Found" });
  };

  const setPlayed = (played: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await stateTarget(request, reply);
    if (!found) return reply;
    try {
      await writePlayed(found, played);
    } catch {
      return reply.code(404).send({ error: "Not Found" });
    }
    return savedState(reply, found);
  };

  // ---- Favourites ----
  /** Save the heart of a node; the answer is the saved state, or null for a node without a title. */
  const writeFavourite = async (user: JellyfinUser, ctx: Awaited<ReturnType<typeof context.viewer>>, node: CatalogNode, favourite: boolean) => {
    const title = favouriteTitle(node);
    const file = title ? ctx.catalog.files(title)[0] : undefined;
    if (!deps.preferences || !title || !file) return null;
    await ctx.catalog.ensureEnriched([title]);
    await deps.preferences.change(user.userId, changeFavourite(title, favourite ? { fileId: file.fileId, title: itemName(ctx, title) } : null));
    return favouriteCheck(await deps.preferences.read(user.userId));
  };

  const setFavourite = (favourite: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const id = normalizeJellyfinId(routeParam(request, "itemId"));
    const ctx = await context.viewer(user, { enrich: false });
    const node = id ? ctx.catalog.get(id) : null;
    // The answer is the saved state. The Android TV app stops when this call fails, also when the list is full.
    const isFavourite = node ? await writeFavourite(user, ctx, node, favourite) : null;
    if (!node || !isFavourite) return reply.code(404).send({ error: "Not Found" });
    return baseItemDto({ ...ctx, isFavourite }, node).UserData;
  };

  // ---- State of a download that an app played offline (Findroid) ----
  const readState = async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await stateTarget(request, reply);
    return found ? savedState(reply, found) : reply;
  };
  const saveState = async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await stateTarget(request, reply);
    if (!found) return reply;
    const { user, serving, ctx, node } = found;
    const played = inputBoolean(request, "Played");
    const ticks = inputNumber(request, "PlaybackPositionTicks");
    const favourite = inputBoolean(request, "IsFavorite");
    try {
      if (played !== undefined) await writePlayed(found, played);
      const leaf = node.type === "Movie" || node.type === "Episode" ? ctx.catalog.files(node)[0] : undefined;
      // "Played" with position 0 is a finished title, so its position stays as the played mark left it.
      if (leaf && ticks !== undefined && ticks >= 0 && !(played && ticks === 0)) await writeResume(serving, user, leaf.fileId, msFromTicks(ticks));
    } catch {
      return reply.code(404).send({ error: "Not Found" });
    }
    // A downloaded episode sends the heart that it had at the time of the download. Here that heart belongs to the show.
    if (favourite !== undefined && (node.type === "Movie" || node.type === "Series")) await writeFavourite(user, ctx, node, favourite);
    return savedState(reply, found);
  };
  for (const path of ["/UserItems/:itemId/UserData", "/Users/:userId/Items/:itemId/UserData"]) {
    app.get(path, readState);
    app.post(path, saveState);
  }

  for (const [method, on] of [["post", true], ["delete", false]] as const) {
    app[method]("/Users/:userId/PlayedItems/:itemId", setPlayed(on));
    app[method]("/UserPlayedItems/:itemId", setPlayed(on));
    app[method]("/Users/:userId/FavoriteItems/:itemId", setFavourite(on));
    app[method]("/UserFavoriteItems/:itemId", setFavourite(on));
  }

  if (context.emby) {
    app.post("/Videos/ActiveEncodings/Delete", endEncoding);
    app.post("/Users/:userId/PlayedItems/:itemId/Delete", setPlayed(false));
    app.post("/Users/:userId/FavoriteItems/:itemId/Delete", setFavourite(false));
    app.post("/PlayingItems/:itemId/Delete", stop);
    // "Remove from Continue watching" in an app.
    app.post("/Users/:userId/Items/:itemId/HideFromResume", async (request, reply) => {
      const found = await stateTarget(request, reply);
      if (!found) return reply;
      if (queryParam(request, "Hide")?.toLowerCase() !== "false") {
        try {
          for (const file of playedFiles(found.ctx.catalog, found.node, true)) {
            await found.serving.invoke("set-resume", { userId: found.user.userId, fileId: file.fileId, positionMs: 0, allowRewind: true });
          }
        } catch {
          return reply.code(404).send({ error: "Not Found" });
        }
      }
      return savedState(reply, found);
    });
  }
}
