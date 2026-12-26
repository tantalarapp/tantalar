import { createHash } from "node:crypto";
import type { ServiceContainer } from "./container.js";
import { createMovieMetadataService } from "./movie-metadata.js";
import { paced } from "./metadata-pacing.js";

/** Same identity and manual-field safeguards for operator and scheduled refresh. */
export async function refreshManagedMetadata(container: ServiceContainer, kind: "movie" | "series", id: string, reviewToken?: string, background = false) {
  const { resolveMovieSnapshot, safeArtworkSource } = createMovieMetadataService(container);
  const moviesProvider = () => container.resolve("dev.tantalar.capability.automation.movies");
  const seriesProvider = () => container.resolve("dev.tantalar.capability.automation.series");
  const metadataProvider = () => container.resolve("dev.tantalar.capability.metadata-provider");
  const getManagedRecord = async (kind: "movie" | "series", id: string) => (kind === "movie" ? moviesProvider() : seriesProvider()).invoke(kind === "movie" ? "get-movie" : "get-series", kind === "movie" ? { movieId: id } : { seriesId: id }) as Promise<Record<string, unknown>>;
  const requested = await getManagedRecord(kind, id);
  const externalId = String(requested.externalId ?? "");
  const provider = String(requested.provider ?? "");
  const requestedName = String((kind === "movie" ? requested.title : requested.name) ?? "");
  if (!externalId || !provider || !requestedName) throw Object.assign(new Error(({ error: "This item has no provider identity." }).error), { statusCode: 409, ...{ error: "This item has no provider identity." } });
  const lookup = <T>(read: () => Promise<T>) => background ? paced(read) : read();
  const details = kind === "series"
    ? await lookup(() => metadataProvider().invoke("details", { kind, externalId, name: requestedName, refresh: true, ...(background ? { background: true } : {}) })) as { found?: boolean; metadata?: Record<string, unknown>; episodes?: unknown[] }
    : null;
  const snapshot = kind === "movie" ? await lookup(() => resolveMovieSnapshot(requested, true, background)) : null;
  if (kind === "movie" && !snapshot) throw Object.assign(new Error(({ error: "The provider no longer returns this title." }).error), { statusCode: 404, ...{ error: "The provider no longer returns this title." } });
  if (kind === "series" && (!details?.found || !details.metadata)) throw Object.assign(new Error(({ error: "The provider no longer returns this title." }).error), { statusCode: 404, ...{ error: "The provider no longer returns this title." } });
  const metadata = kind === "movie" ? snapshot! : details!.metadata!;
  if (metadata.kind !== kind || metadata.externalId !== externalId || metadata.provider !== provider) {
    throw Object.assign(new Error(({ error: "The provider returned a different identity. Existing matches were kept." }).error), { statusCode: 409, ...{ error: "The provider returned a different identity. Existing matches were kept." } });
  }
  // The provider can take long. An administrator can change or remove the title in that time, so read it again.
  const current = await getManagedRecord(kind, id).catch((error: Error) => {
    throw error.message.startsWith("unknown ") ? Object.assign(new Error("This title was removed during the refresh."), { statusCode: 404 }) : error;
  });
  if (current.externalId !== externalId || current.provider !== provider) {
    throw Object.assign(new Error("The identity of this title changed during the refresh. The title was not changed."), { statusCode: 409 });
  }
  const name = String((kind === "movie" ? current.title : current.name) ?? "");
  const manualFields = new Set(Array.isArray(current.manualFields) ? current.manualFields.map(String) : []);
  const refreshedName = manualFields.has("title") ? name : String(metadata.name ?? name);
  const refreshedYear = manualFields.has("year") ? current.year : metadata.year;
  const refreshedOverview = manualFields.has("overview") ? current.overview : metadata.overview;
  const refreshedArtwork = manualFields.has("artworkUrl") ? current.artworkUrl : safeArtworkSource(metadata.artworkUrl);
  const providerDate = kind === "movie" ? snapshot!.releaseDate : metadata.airDate;
  const refreshedAvailableAt = typeof providerDate === "string" && !Number.isNaN(Date.parse(providerDate))
    ? providerDate.slice(0, 32)
    : current.availableAt;
  if (kind === "series") {
    if (!Array.isArray(details!.episodes) || details!.episodes.length === 0) {
      throw Object.assign(new Error(({ error: "Series episode metadata is unavailable; existing metadata was kept." }).error), { statusCode: 409, ...{ error: "Series episode metadata is unavailable; existing metadata was kept." } });
    }
    const episodeKey = (episode: Record<string, unknown>) => String(episode.episodeKey ?? `S${String(episode.season).padStart(2, "0")}E${String(episode.episode).padStart(2, "0")}`);
    // The series plugin keeps its local episodes itself, so they are neither changes to review nor episodes to retain.
    const previous = (Array.isArray(current.episodes) ? current.episodes as Record<string, unknown>[] : []).filter(episode => episode.local !== true);
    const proposed = details!.episodes as Record<string, unknown>[];
    const acquired = new Set(Array.isArray(current.acquiredEpisodeKeys) ? current.acquiredEpisodeKeys.map(String) : []);
    const byKey = new Map(proposed.map(episode => [episodeKey(episode), episode]));
    // The mark keeps the accepted episode without a second review.
    const retained = previous.filter(episode => acquired.has(episodeKey(episode)) && !byKey.has(episodeKey(episode))).map(episode => ({ ...episode, kept: true }));
    const changes = previous.flatMap(episode => {
      const key = episodeKey(episode);
      const next = byKey.get(key);
      if (!next && acquired.has(key)) return episode.kept === true ? [] : [{ label: key, before: String(episode.title ?? episode.query ?? key), after: "Not returned by provider. Keep the local episode match." }];
      if (next && episode.externalId && next.externalId && episode.externalId !== next.externalId) {
        return [{ label: key, before: `${String(episode.title ?? key)} (${String(episode.airDate ?? "date unavailable")})`, after: `${String(next.title ?? key)} (${String(next.airDate ?? "date unavailable")}) — provider episode identity changed` }];
      }
      return [];
    });
    if (changes.length) {
      const token = createHash("sha256").update(JSON.stringify({ id, externalId, provider, previous, proposed })).digest("hex");
      if (reviewToken !== token) {
        throw Object.assign(new Error(({ error: "Review episode changes before refreshing metadata.", review: { token, changes } }).error), { statusCode: 409, ...{ error: "Review episode changes before refreshing metadata.", review: { token, changes } } });
      }
    }
    // Only provider fields: the settings of the administrator stay as they are.
    await seriesProvider().invoke("add-series", {
      refresh: true,
      externalId,
      provider,
      name: refreshedName,
      ...(typeof refreshedYear === "number" ? { year: refreshedYear } : {}),
      ...(typeof refreshedOverview === "string" ? { overview: refreshedOverview } : {}),
      ...(typeof refreshedArtwork === "string" ? { artworkUrl: refreshedArtwork } : {}),
      ...(Array.isArray(metadata.originCountry) ? { originCountry: metadata.originCountry } : {}),
      episodes: [...proposed, ...retained],
    });
  } else {
    await moviesProvider().invoke("update-movie", {
      movieId: id,
      title: refreshedName,
      ...(typeof refreshedYear === "number" ? { year: refreshedYear } : {}),
      ...(typeof refreshedOverview === "string" ? { overview: refreshedOverview } : { overview: null }),
      ...(typeof refreshedArtwork === "string" ? { artworkUrl: refreshedArtwork } : { artworkUrl: null }),
      ...(typeof refreshedAvailableAt === "string" ? { availableAt: refreshedAvailableAt } : {}),
    });
  }
  return { provider, externalId };
}

