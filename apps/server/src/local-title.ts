/**
 * A local title: the last resort for one file when metadata search has no
 * right title, is offline, or cannot add it. The title is added unmonitored,
 * with no provider identity and no provider data. A series gets only the one
 * episode that the administrator states. Nothing is searched or downloaded,
 * and the metadata refresh refuses a title without a provider identity.
 *
 * The add is create-only: when the name gives the id of a managed title, that
 * title is not changed and the answer names it, so the person can match the
 * file to it instead. The route only adds the title; the existing match route
 * assigns the file.
 */
import type { FastifyInstance } from "fastify";
import { Type } from "@sinclair/typebox";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import type { ServiceContainer } from "./container.js";
import { acquireReturnedFiles } from "./catalog-identification.js";
import { wantedVersionProfileIds, type VersionProfiles } from "./version-profiles.js";

const SERIES = "dev.tantalar.capability.automation.series";
const MOVIES = "dev.tantalar.capability.automation.movies";
/** Only the first-party plugins support `createOnly`. Another provider could change a managed title. */
const PLUGINS = { series: "dev.tantalar.plugin.series", movie: "dev.tantalar.plugin.movies" } as const;

export const LocalTitleBody = Type.Object({
  kind: Type.Union([Type.Literal("movie"), Type.Literal("series")]),
  title: Type.String({ minLength: 1, maxLength: 300 }),
  year: Type.Optional(Type.Union([Type.Integer({ minimum: 1800, maximum: 3000 }), Type.Null()])),
  /** Required for a series, refused for a movie. */
  episodeKey: Type.Optional(Type.String({ pattern: "^S\\d{2,3}E\\d{2,4}$" })),
}, { additionalProperties: false });

type Body = { kind: "movie" | "series"; title: string; year?: number | null; episodeKey?: string };
type Admin = { userId: string; username: string };
const refuse = (message: string, statusCode = 400): never => { throw Object.assign(new Error(message), { statusCode }); };

/** Season and episode of a key in the form that the series plugin saves, such as S00E01. */
export function localEpisode(key: string): { season: number; episode: number } {
  const [, season = "", episode = ""] = /^S(\d{2,3})E(\d{2,4})$/.exec(key) ?? [];
  const numbers = { season: Number(season), episode: Number(episode) };
  const saved = `S${String(numbers.season).padStart(2, "0")}E${String(numbers.episode).padStart(2, "0")}`;
  if (saved !== key || numbers.season > 200 || numbers.episode < 1 || numbers.episode > 9999) refuse("Enter an episode such as S01E01 or S00E01.");
  return numbers;
}

export function registerLocalTitleRoute(app: FastifyInstance, deps: {
  container: ServiceContainer;
  db: Kysely<Db>;
  versions: VersionProfiles;
  requireAdmin: (request: any, reply: any) => Promise<Admin | null>;
  audit: (actor: Admin, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>) => Promise<void>;
}): void {
  app.post("/api/v1/acquisition/managed/local", { schema: { body: LocalTitleBody } }, async (request: any, reply: any) => {
    const admin = await deps.requireAdmin(request, reply);
    if (!admin) return;
    const body = request.body as Body;
    try {
      const title = body.title.trim().replace(/\s+/g, " ");
      if (!title) refuse("Enter a title.");
      if (body.kind === "movie" && body.episodeKey) refuse("A movie has no episode.");
      if (body.kind === "series" && !body.episodeKey) refuse("Enter the episode of this file, for example S01E01.");
      const episode = body.kind === "series" ? localEpisode(body.episodeKey!) : null;
      const capability = body.kind === "movie" ? MOVIES : SERIES;
      if (!deps.container.hasProviders(capability)) refuse("The title service is unavailable. Try again later.", 503);
      const provider = deps.container.resolve(capability);
      if (provider.pluginId !== PLUGINS[body.kind]) refuse("Local titles require the Tantalar title plugins.", 409);
      const year = typeof body.year === "number" ? { year: body.year } : {};
      // The same lock as an add and a manual match, so they do not interleave.
      return await deps.versions.exclusive(async () => {
        const result = await provider.invoke(body.kind === "movie" ? "add-movie" : "add-series", body.kind === "movie"
          ? { title, ...year, monitored: false, wantedVersionProfileIds: ["default"], profile: { name: "any", preferredQualities: [] },
            minimumAvailability: "released", createOnly: true }
          : { name: title, ...year, monitored: false, monitorMode: "none", profile: { name: "any", preferredQualities: [] },
            minimumAvailability: "released", episodes: [episode], createOnly: true }) as Record<string, unknown> | null;
        const id = String((body.kind === "movie" ? result?.movieId : result?.seriesId) ?? "");
        if (!id) throw new Error("title provider returned no id");
        if (result?.created !== true) {
          const current = await provider.invoke(body.kind === "movie" ? "get-movie" : "get-series", body.kind === "movie" ? { movieId: id } : { seriesId: id }) as Record<string, unknown>;
          const name = String((body.kind === "movie" ? current.title : current.name) ?? title);
          const known = typeof current.year === "number" && current.year > 0 ? current.year : undefined;
          return reply.code(409).send({
            error: `${name}${known ? ` (${known})` : ""} is already managed. It was not changed.`,
            code: "local_title_exists",
            item: { id, kind: body.kind, title: name, ...(known ? { year: known } : {}),
              ...(body.kind === "movie" ? { wantedVersionProfileIds: wantedVersionProfileIds(current) } : {}) },
          });
        }
        await acquireReturnedFiles(deps.db, deps.container, body.kind, id, result);
        await deps.audit(admin, "managed-media.local-added", body.kind, id, { title, ...year, ...(body.episodeKey ? { episodeKey: body.episodeKey } : {}) });
        reply.code(201);
        return {
          item: {
            id, kind: body.kind, title, ...year, monitored: false, qualityProfile: "any", preferredLanguages: [], minimumAvailability: "released",
            ...(body.kind === "movie" ? { wantedVersionProfileIds: ["default"] } : { monitorMode: "none" }),
          },
          created: true,
        };
      });
    } catch (error) {
      const failure = error as Error & { statusCode?: number };
      return reply.code(failure.statusCode ?? 503).send({ error: failure.statusCode ? failure.message : "The local title could not be saved." });
    }
  });
}
