/**
 * Jellyfin artwork routes, with this rule:
 *  - a request with a device token is served only when the item is inside
 *    that viewer's grants (else 404);
 *  - a request without a token must carry the HMAC `tag` that browse DTOs
 *    give to authorized viewers (else 401). Image bytes never leave without
 *    one of the two.
 * Resize parameters (`maxWidth`, `fillHeight`, `quality`, `format`, ...)
 * are accepted and ignored.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getStructure, type ArtworkSource, type ImageType } from "./catalog.js";
import { imageTag, imageTagMatches, normalizeJellyfinId } from "./ids.js";
import { queryParam, routeParam, type JellyfinRouteContext } from "./server.js";

export function registerImageRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  const { deps } = context;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "Not Found" });

  const sendArtwork = async (reply: FastifyReply, source: ArtworkSource) => {
    const serving = deps.source.serving();
    try {
      const image = source.fileId
        ? await serving?.artwork?.(source.fileId, source.variant)
        : await serving?.itemArtwork?.(source.itemKey ?? "", source.variant);
      if (!image?.body) return notFound(reply);
      return reply
        .header("content-type", image.contentType)
        .header("cache-control", "private, max-age=3600")
        .send(image.body);
    } catch {
      return notFound(reply);
    }
  };

  const handler = (type: ImageType) => async (request: FastifyRequest, reply: FastifyReply) => {
    const index = routeParam(request, "index");
    if (index !== undefined && index !== "0") return notFound(reply);
    const auth = context.readAuth(request);

    if (auth.token) {
      // Path 1: token. The item must resolve inside the viewer's grants.
      const user = await context.requireUser(request, reply);
      if (!user) return reply;
      const id = normalizeJellyfinId(routeParam(request, "itemId"));
      if (!id) return notFound(reply);
      const ctx = await context.viewer(user, { enrich: false, progress: false, targetId: id });
      const node = ctx.catalog.get(id);
      const source = node?.artwork[type];
      if (!node || !source) return notFound(reply);
      return sendArtwork(reply, source);
    }

    // Path 2: no token. Only a valid HMAC tag authorizes; every failure is
    // 401 so the response does not reveal whether an item exists.
    const presented = queryParam(request, "tag");
    const id = normalizeJellyfinId(routeParam(request, "itemId"));
    if (!presented || !/^[0-9a-f]{32}$/i.test(presented) || !id) return reply.code(401).send({ error: "Unauthorized" });
    const structure = await getStructure(deps.identity.idKey, deps.source);
    const source = structure.byId.get(id)?.artwork[type];
    const expected = source ? imageTag(deps.identity.idKey, id, type, source.revision) : null;
    if (!source || !expected || !imageTagMatches(expected, presented)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    return sendArtwork(reply, source);
  };

  // Fastify adds the matching HEAD route for each GET route.
  for (const type of ["Primary", "Backdrop", "Logo"] as const) {
    app.get(`/Items/:itemId/Images/${type}`, handler(type));
    app.get(`/Items/:itemId/Images/${type}/:index`, handler(type));
  }
  app.get("/Items/:itemId/Images/:imageType", async (_request, reply) => notFound(reply));
  app.get("/Items/:itemId/Images/:imageType/:index", async (_request, reply) => notFound(reply));
}
