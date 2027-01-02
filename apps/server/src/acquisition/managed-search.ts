import { foldReleaseText } from "dev.tantalar.plugin.indexer-torznab-newznab/wire";
import {
  detectVideoCodec,
  isBlurayRemux,
  EventTypes,
  uuidv7,
  validateIndexedRelease,
  type CandidateAssessment,
  type CandidateRelease,
  type ComparisonReason,
  type IndexedRelease,
  type QualityProfile,
  type VideoCodecName,
} from "@tantalar/contracts";
import { humanReason, type ReleaseDecisionStore, type PluginDocumentStore } from "@tantalar/db";
import type { DownloadJobStore } from "@tantalar/db";
import type { ServiceContainer } from "../container.js";
import type { EventBus } from "../events.js";
import { compareReleases, queueBlockKey, releaseFingerprint, releaseSourceRef, toCandidate } from "./comparer.js";
import { GrabPipeline } from "./pipeline.js";
import { markTurn, SearchTurns } from "./search-turns.js";
import { CONFIGURED_INDEXERS } from "../indexer-settings.js";
import { isReleaseFault } from "../download-manager.js";
import type { QualitySettings } from "../quality-settings.js";
import { type VersionProfiles, wantedVersionProfileIds, versionWorkKey } from "../version-profiles.js";
import { createMovieMetadataService } from "../movie-metadata.js";
import { parseFileEpisodes } from "../episode-resolution.js";

/** Local numbers are administrator assignments, never release search targets. */
export function isLocalEpisode(series: Record<string, unknown>, key: string): boolean {
  return Array.isArray(series.episodes) && series.episodes.some(item => item?.episodeKey === key && item?.local === true);
}

/** Automatic searches leave out specials (season 0), unless an administrator chose them for the series. */
export function skipsSpecial(series: { readonly searchSpecials?: unknown }, episodeKey: string): boolean {
  return series.searchSpecials !== true && /^S0+E/i.test(episodeKey);
}

export function normalizeQualityProfile(value: unknown): QualityProfile {
  const profile = value as Partial<QualityProfile> | null;
  return profile && typeof profile === "object" && typeof profile.name === "string" && Array.isArray(profile.preferredQualities)
    ? {
        name: profile.name.slice(0, 80),
        preferredQualities: profile.preferredQualities.filter((quality): quality is string => typeof quality === "string").slice(0, 20),
        ...(profile.videoCodecOverride === "none" || profile.videoCodecOverride === "hevc" || profile.videoCodecOverride === "h264"
          ? { videoCodecOverride: profile.videoCodecOverride } : {}),
        ...(Array.isArray(profile.preferredLanguages)
          ? { preferredLanguages: profile.preferredLanguages.filter((language): language is string => typeof language === "string").slice(0, 20) }
          : {}),
        ...(typeof profile.minSeeders === "number" ? { minSeeders: profile.minSeeders } : {}),
        ...(typeof profile.maxSizeBytes === "number" ? { maxSizeBytes: profile.maxSizeBytes } : {}),
        ...(typeof profile.preferProperRepack === "boolean" ? { preferProperRepack: profile.preferProperRepack } : {}),
      }
    : { name: "hd", preferredQualities: ["1080p", "720p"] };
}

export interface ManagedWantedItem {
  kind: "movie" | "series";
  id: string;
  itemKey: string;
  query: string;
  episodeKey?: string;
  versionId?: string;
  versionName?: string;
  versionUnavailable?: boolean;
  /** The release date of a movie or the air date of an episode. */
  availableAt?: string;
  /** The minimum availability is not reached. Rows without this field get the check during their search. */
  waits?: boolean;
}

/** A row without a date field says nothing about the date. An episode without an air date has `null`. */
function wantedDate(minimum: unknown, date: unknown): Pick<ManagedWantedItem, "availableAt" | "waits"> {
  return {
    ...(typeof date === "string" ? { availableAt: date } : {}),
    ...(date !== undefined && !availabilityMet(minimum, date) ? { waits: true } : {}),
  };
}

/** Every wanted item, or with `automatic` only those that a search without a person may use. */
export async function listManagedWanted(container: ServiceContainer, versions?: VersionProfiles, automatic = false): Promise<ManagedWantedItem[]> {
  const items: ManagedWantedItem[] = [];
  const profiles = versions ? new Map((await versions.list()).map(profile => [profile.id, profile])) : null;
  if (container.hasProviders("dev.tantalar.capability.automation.movies")) {
    const scan = await container.resolve("dev.tantalar.capability.automation.movies").invoke("scan", {}) as {
      wanted?: Array<{ movieId?: unknown; query?: unknown; versionId?: unknown; availableAt?: unknown; minimumAvailability?: unknown }>;
    };
    for (const movie of scan.wanted ?? []) {
      if (typeof movie.movieId !== "string") continue;
      const query = typeof movie.query === "string" && movie.query.trim() ? movie.query.trim().slice(0, 300) : movie.movieId;
      const versionId = typeof movie.versionId === "string" ? movie.versionId : "default";
      const versionUnavailable = profiles !== null && !profiles.has(versionId);
      const versionName = profiles ? profiles.get(versionId)?.name ?? "Unavailable version" : versionId === "default" ? "Default" : versionId;
      if (versionUnavailable) console.warn("Wanted movie references an unavailable version profile", { itemKey: movie.movieId, versionId });
      items.push({ kind: "movie", id: movie.movieId, itemKey: movie.movieId, query, versionId, versionName,
        ...wantedDate(movie.minimumAvailability, movie.availableAt),
        ...(versionUnavailable ? { versionUnavailable: true } : {}) });
    }
  }
  if (container.hasProviders("dev.tantalar.capability.automation.series")) {
    const scan = await container.resolve("dev.tantalar.capability.automation.series").invoke("wanted", {}) as {
      wanted?: Array<{ seriesId?: unknown; episodeKey?: unknown; query?: unknown; airDate?: unknown; minimumAvailability?: unknown; searchSpecials?: unknown }>;
    };
    for (const episode of scan.wanted ?? []) {
      if (typeof episode.seriesId !== "string" || typeof episode.episodeKey !== "string") continue;
      if (automatic && skipsSpecial(episode, episode.episodeKey)) continue;
      const query = typeof episode.query === "string" && episode.query.trim()
        ? episode.query.trim().slice(0, 300)
        : `${episode.seriesId} ${episode.episodeKey}`;
      items.push({
        kind: "series",
        id: episode.seriesId,
        itemKey: `${episode.seriesId}:${episode.episodeKey}`,
        episodeKey: episode.episodeKey,
        query,
        ...wantedDate(episode.minimumAvailability, episode.airDate),
      });
    }
  }
  return items;
}

function availabilityMet(minimum: unknown, availableAt: unknown): boolean {
  if (minimum === "announced") return true;
  if (typeof availableAt !== "string") return false;
  const timestamp = Date.parse(availableAt);
  return Number.isFinite(timestamp) && timestamp <= Date.now();
}

/**
 * The release date of a movie. Older versions saved no date for a movie that a library scan identified:
 * then the saved provider data counts, and without it a year before this one. No provider request is sent.
 */
async function movieAvailableAt(container: ServiceContainer, movie: Record<string, unknown>): Promise<unknown> {
  if (typeof movie.availableAt === "string") return movie.availableAt;
  const saved = (await createMovieMetadataService(container).savedSnapshot({ ...movie, kind: "movie" }))?.releaseDate;
  if (saved) return saved;
  return typeof movie.year === "number" && movie.year > 0 && movie.year < new Date().getUTCFullYear() ? `${movie.year}-12-31` : undefined;
}

export async function managedReleaseContext(
  container: ServiceContainer,
  kind: "movie" | "series",
  id: string,
  requestedEpisodeKey?: string,
  versionId = "default",
  versions?: VersionProfiles,
) {
  if (kind === "movie") {
    const movie = await container.resolve("dev.tantalar.capability.automation.movies").invoke("get-movie", { movieId: id }) as Record<string, unknown>;
    if (!wantedVersionProfileIds(movie).includes(versionId)) {
      throw Object.assign(new Error("This version is not wanted by the movie."), { statusCode: 400 });
    }
    const version = versions ? await versions.get(versionId) : null;
    if (versionId !== "default" && !version) throw Object.assign(new Error("Unknown version profile."), { statusCode: 400 });
    const titleProfile = normalizeQualityProfile(movie.profile);
    const title = String(movie.title ?? "").slice(0, 300);
    if (!title) throw new Error("Managed movie not found.");
    const year = typeof movie.year === "number" ? Math.trunc(movie.year) : 0;
    return {
      itemKey: id,
      versionId,
      versionName: version?.name ?? "Default",
      destinationLibraryId: version?.destinationLibraryId ?? movie.destinationLibraryId,
      title,
      year,
      query: title,
      categories: [1000],
      profile: version?.qualityProfile
        ? { ...version.qualityProfile, ...(titleProfile.videoCodecOverride ? { videoCodecOverride: titleProfile.videoCodecOverride } : {}) }
        : titleProfile,
      availabilityMet: availabilityMet(movie.minimumAvailability, await movieAvailableAt(container, movie)),
    };
  }

  if (versionId !== "default") throw Object.assign(new Error("Series support only the default version."), { statusCode: 400 });
  const provider = container.resolve("dev.tantalar.capability.automation.series");
  const series = await provider.invoke("get-series", { seriesId: id }) as Record<string, unknown>;
  const title = String(series.name ?? "").slice(0, 300);
  if (!title) throw new Error("Managed series not found.");
  if (requestedEpisodeKey && isLocalEpisode(series, requestedEpisodeKey)) {
    throw Object.assign(new Error("This local episode has no provider number. Choose a listed episode to search for releases."), { statusCode: 409 });
  }
  // The series answer already contains the current episode queries. Do not
  // request the entire library backlog again for each episode and dispatch.
  const episodes: Record<string, unknown>[] = Array.isArray(series.episodes) ? series.episodes : [];
  const selected = requestedEpisodeKey && episodes.find(item => item?.episodeKey === requestedEpisodeKey);
  const episode = selected || (await provider.invoke("wanted", {}) as {
    wanted?: Array<{ seriesId?: unknown; episodeKey?: unknown; query?: unknown }>;
  }).wanted?.find(item => item.seriesId === id && (!requestedEpisodeKey || item.episodeKey === requestedEpisodeKey));
  if (!episode) throw new Error("This series has no matching wanted episode.");
  const episodeKey = String(episode.episodeKey ?? "");
  const episodeRecord = selected || episodes.find(item => item?.episodeKey === episodeKey);
  const match = /^S(\d+)E(\d+)$/.exec(episodeKey);
  const query = String(episode.query ?? `${title} ${episodeKey}`).slice(0, 300);
  return {
    itemKey: `${id}:${episodeKey}`,
    versionId: "default",
    versionName: "Default",
    destinationLibraryId: series.destinationLibraryId,
    title: `${title} ${episodeKey}`,
    query,
    categories: [2000],
    ...seriesIdentity(series, episodeRecord?.providerQuery ?? query),
    ...(match ? { season: Number(match[1]), episode: Number(match[2]) } : {}),
    profile: normalizeQualityProfile(series.profile),
    availabilityMet: availabilityMet(series.minimumAvailability, episodeRecord?.airDate),
  };
}

/** The names, the year and the countries that a release of this series can have. */
export function seriesIdentity(series: Record<string, unknown>, query: unknown) {
  return {
    // `providerQuery` keeps the provider's name after an administrator corrects the title. Releases can use either name.
    seriesNames: [String(series.name ?? "").slice(0, 300), String(query).replace(/\s*S\d+E\d+$/i, "")],
    ...(typeof series.year === "number" ? { seriesYear: Math.trunc(series.year) } : {}),
    seriesOrigin: Array.isArray(series.originCountry) ? series.originCountry.flatMap(code => COUNTRIES[String(code).toLowerCase()] ?? []) : [],
  };
}

/** Re-read assignment and policy at dispatch without repeating the indexer or metadata search. */
export async function refreshManagedDispatchContext(
  container: ServiceContainer, kind: "movie" | "series", id: string, episodeKey: string | undefined,
  versionId: string, versions: VersionProfiles | undefined, qualitySettings: QualitySettings | undefined,
  searchedProfile: QualityProfile,
) {
  const context = await managedReleaseContext(container, kind, id, episodeKey, versionId, versions);
  if (!context.availabilityMet) throw Object.assign(new Error("Availability threshold has not been reached."), { statusCode: 400 });
  if (qualitySettings) {
    context.profile = await qualitySettings.effective(context.profile, kind, searchedProfile.runtimeMinutes, versionId === "default");
    const installed = await qualitySettings.installed(context.itemKey, versionId);
    if (installed) context.profile = { ...context.profile, installedQuality: installed.quality };
  }
  const destination = context.destinationLibraryId;
  return {
    ...context,
    checkDestination: async () => {
      if (versions && typeof destination === "string" && destination && !await versions.validDestination(kind, await versions.importLibrary(kind, destination))) {
        throw Object.assign(new Error("Choose an enabled, writable library for imports before downloading."), { statusCode: 409 });
      }
    },
  };
}

// Default searches use common release spellings. Explicit queries go to the provider unchanged.
const releaseQuery = (text: string) => foldReleaseText(text)
  .replace(/(?<=\s)&(?=\s)/g, "and").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐‑‒–—]/g, "-").replace(/·/g, " ");

export const normalize = (text: string) => foldReleaseText(text.normalize("NFKC").toLowerCase())
  .replace(/&/g, " and ").replace(/['‘’]/g, "").replace(/[^\p{L}\p{M}\p{N}+#]+/gu, " ").trim();

export function matchesMovie(release: string, title: string, year: number): boolean {
  const name = normalize(title);
  const label = normalize(release);
  if (!name || !(label + " ").startsWith(name + " ")) return false;
  const suffix = label.slice(name.length).trim();
  if (year && suffix.split(" ", 1)[0] !== String(year)) return false;
  return !/\b(?:special ?features?|extras?|bonus|featurettes?|trailers?|samples?|behind the scenes|deleted scenes|making of)\b/.test(suffix);
}

const COUNTRIES: Record<string, string> = { us: "us", usa: "us", uk: "uk", gb: "uk", au: "au", aus: "au", nz: "nz", ca: "ca", ie: "ie" };
/** Words without separators, so "S.W.A.T." equals "SWAT". Releases can also leave out "and". */
export const joined = (words: readonly string[]) => words.filter(word => word !== "and").join("");

/** The name of a release with spaces for separators, and the episodes that it names. */
export function episodeLabel(release: string) {
  // Some releases start with the address of a site.
  let label = release.replace(/^\s*www\.[^\s-]+\s*-+\s*/i, "").replace(/[._]/g, " ").replace(/\b(S\d{1,3})[\s-]+(E\d)/gi, "$1$2");
  // Give "Season 1 Episode 5" the marker that the shared parser reads.
  if (!/\bS\d{1,3}E\d/i.test(label)) {
    label = label.replace(/\bSeason\s*(\d{1,3})[\s,-]*Episode\s*(\d{1,4})\b/i, "S$1E$2");
  }
  return { label, marker: parseFileEpisodes(label) };
}

/**
 * The text before the episode marker must be the show name, with at most a year and a country after it,
 * and the marker must include the wanted episode. A season pack never matches: the import files its largest
 * video as the wanted episode.
 * `origin` are the countries of the show for an automatic search. A release that names another country, or any
 * country when none is saved, can be another show of the same name. A person sees such a release and can choose it.
 */
export function matchesEpisode(release: string, names: readonly string[], year: number | undefined, season: number, episode: number, origin?: readonly string[]): boolean {
  const { label, marker } = episodeLabel(release);
  if (!marker || marker.season !== season || !marker.episodes.includes(episode)) return false;
  const prefix = label.slice(0, marker.start);
  const shows = names.map(name => {
    const tag = /\s*\((?:((?:19|20)\d{2})|(\p{L}{2,3}))\)\s*$/u.exec(name);
    const country = COUNTRIES[tag?.[2]?.toLowerCase() ?? ""];
    const plain = tag && (tag[1] || country) ? name.slice(0, tag.index) : name;
    return { forms: [name, plain].map(form => joined(normalize(form).split(" "))).filter(Boolean),
      year: year ?? (tag?.[1] ? Number(tag[1]) : undefined), country };
  });
  // Some releases start with the name of their group in brackets.
  return [prefix, prefix.replace(/^\s*\[[^\]]*\]/, "")].some(text => shows.some(show => {
    const words = normalize(text).split(" ");
    for (; words.length; words.pop()) {
      if (show.forms.includes(joined(words))) return true;
      const last = words.at(-1)!;
      if (/^(?:19|20)\d{2}$/.test(last)) {
        // Sources can differ by one year for the same show. A larger difference is a remake.
        if (show.year && Math.abs(show.year - Number(last)) > 1) return false;
      } else if (!COUNTRIES[last] || (show.country ? show.country !== COUNTRIES[last] : origin && !origin.includes(COUNTRIES[last]))) return false;
    }
    return false;
  }));
}

/** The indexers sent no request now, because of a limit, a pause, or a recent search for the same item. */
export const DEFERRED_REASON = "Tantalar will try again later. An indexer asked it to wait, a saved limit applies, or it searched for this title recently.";

export async function searchManagedReleases(
  container: ServiceContainer,
  decisions: ReleaseDecisionStore,
  kind: "movie" | "series",
  id: string,
  mode: "automatic" | "interactive",
  episodeKey?: string,
  bus?: EventBus,
  query?: string,
  parentRunId?: string,
  qualitySettings?: QualitySettings,
  versionId = "default",
  versions = qualitySettings?.versions,
  jobs?: DownloadJobStore,
  /** A person started this automatic search. */
  manual = false,
  refusedIndexers?: Set<string>,
  /** Uploads that were read before. Then no indexer is asked. */
  offered?: readonly IndexedRelease[],
) {
  const context = await managedReleaseContext(container, kind, id, episodeKey, versionId, versions);
  if (qualitySettings) {
    const record = await container.resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`)
      .invoke(kind === "movie" ? "get-movie" : "get-series", kind === "movie" ? { movieId: id } : { seriesId: id }) as Record<string, unknown>;
    const snapshot = await createMovieMetadataService(container).resolveMovieSnapshot({ ...record, kind }).catch(() => null);
    const episode = Array.isArray(record.episodes) ? record.episodes.find(e => e.episodeKey === episodeKey) : undefined;
    // Radarr uses 110 minutes when movie runtime is unavailable; episodes require a known runtime.
    const runtime = kind === "movie" ? snapshot?.runtimeMinutes ?? 110 : episode?.runtimeMinutes ?? snapshot?.runtimeMinutes;
    context.profile = await qualitySettings.effective(context.profile, kind, runtime, versionId === "default");
    const installed = await qualitySettings.installed(context.itemKey, versionId);
    if (installed) context.profile = { ...context.profile, installedQuality: installed.quality };
  }
  const providers = offered ? [] : container.providers("dev.tantalar.capability.indexer");
  if (providers.length === 0 && !offered) throw new Error("No indexer provider is mounted.");
  const correlationId = parentRunId ?? uuidv7();
  const repeatKey = versionWorkKey(context.itemKey, versionId);
  const matchesTitle = (title: string) => {
    if (context.year !== undefined && !matchesMovie(title, context.title, context.year)) return false;
    if ("seriesNames" in context && context.season !== undefined && context.episode !== undefined) {
      return matchesEpisode(title, context.seriesNames, context.seriesYear, context.season, context.episode,
        mode === "automatic" ? context.seriesOrigin : undefined);
    }
    return true;
  };
  // An indexer of another plugin that refused one title is not asked for the next titles of this run.
  const refuses = (provider: { readonly pluginId: string }) => provider.pluginId !== CONFIGURED_INDEXERS && refusedIndexers?.has(provider.pluginId);
  const settled: PromiseSettledResult<unknown>[] = offered ? [{ status: "fulfilled", value: { releases: offered } }] : await Promise.allSettled(providers.map((provider) => refuses(provider) ? Promise.resolve({ releases: [], deferred: true }) : provider.invoke("search", {
    mode,
    query: query?.trim() || releaseQuery(context.query),
    categories: context.categories,
    limit: 50,
    correlationId,
    ...(provider.pluginId === CONFIGURED_INDEXERS && mode === "automatic" ? { matchesTitle } : {}),
    ...(provider.pluginId === CONFIGURED_INDEXERS && refusedIndexers ? { refusedIndexers } : {}),
    ...(mode === "automatic" ? { repeatKey, ...(manual ? { manual: true } : {}) } : {}),
    ...("season" in context && context.season !== undefined ? { season: context.season } : {}),
    ...("episode" in context && context.episode !== undefined ? { episode: context.episode } : {}),
  })));
  const allowedAgain = await decisions.allowedAgain(context.itemKey);
  const blocks = await decisions.activeBlocks(context.itemKey);
  const blacklistedGuids = blocks.map(block => block.guid);
  const failedSources = new Set(mode === "automatic" ? await jobs?.failedSourceRefs(context.itemKey, versionId,
    sourceRef => allowedAgain.get(queueBlockKey(context.itemKey, sourceRef))) : []);
  // A person blocked this release of this item, or allowed it again. It can have a name that only a typed search accepts,
  // so the release search shows it whatever its name is. The automatic search still needs the name.
  const decided = new Set(mode === "interactive" ? [...blacklistedGuids, ...allowedAgain.keys()] : []);
  const isDecided = ({ guid, downloadUrl }: IndexedRelease) => decided.size > 0
    && (decided.has(guid) || decided.has(queueBlockKey(context.itemKey, releaseSourceRef(downloadUrl))));
  // An explicit interactive search can use a localized title or a full release name.
  const manualOverride = mode === "interactive" && Boolean(query?.trim());
  let failedBefore = 0;
  const byGuid = new Map<string, CandidateRelease>();
  const foreignCountryGuids = new Set<string>();
  const failures: Array<{ indexerId: string; reason: string; message?: string }> = [];
  const deferredBy: string[] = [];
  let partialAnswer = false;
  const answeredIndexers = new Set<string>();
  for (const [index, result] of settled.entries()) {
    const provider = providers[index];
    if (result.status === "rejected") {
      if (mode === "automatic" && isRateLimited(result.reason)) {
        refusedIndexers?.add(provider!.pluginId);
        deferredBy.push(provider!.pluginId);
        continue;
      }
      failures.push({ indexerId: provider!.pluginId, reason: "unavailable" });
      continue;
    }
    const answer = result.value as { releases?: unknown[]; deferred?: unknown; answered?: boolean } | null;
    if (answer?.deferred === true) {
      deferredBy.push(provider!.pluginId);
      if (answer.answered === true) partialAnswer = true;
    } else if (!offered && Array.isArray(answer?.releases)) partialAnswer = true;
    const releases = answer?.releases;
    if (!Array.isArray(releases)) continue;
    for (const release of releases) {
      try {
        const validated = validateIndexedRelease(release);
        if (provider?.pluginId === CONFIGURED_INDEXERS) answeredIndexers.add(validated.indexerId);
        const named = manualOverride || matchesTitle(validated.title);
        if (!named && !isDecided(validated)) continue;
        if (named && !manualOverride && "seriesNames" in context && context.season !== undefined && context.episode !== undefined) {
          if (mode === "interactive"
            && !matchesEpisode(validated.title, context.seriesNames, context.seriesYear, context.season, context.episode, context.seriesOrigin)) {
            foreignCountryGuids.add(validated.guid);
          }
        }
        // A release that failed waits for a person: Retry, or a choice in the release search.
        if (failedSources.has(releaseSourceRef(validated.downloadUrl))) { failedBefore++; continue; }
        if (!byGuid.has(validated.guid)) byGuid.set(validated.guid, toCandidate(validated));
      } catch {
        // One malformed row does not discard valid results from the same provider.
      }
    }
  }
  const candidates = [...byGuid.values()];
  // A deferred search has no answer yet, so it says nothing about the releases of this item.
  const deferred = deferredBy.length > 0 && !candidates.length && !failedBefore;
  if (deferred && mode === "interactive") {
    failures.push(...deferredBy.map(indexerId => ({ indexerId, reason: "rate_limited", message: "Tantalar could not finish this search. Check Indexers for the cause of each pause. Search again later" })));
  }
  const siblingSourceRefs = await jobs?.siblingSourceRefs(context.itemKey, versionId);
  const rawCompared = compareReleases({ itemKey: context.itemKey, candidates, profile: context.profile, blacklistedGuids, siblingSourceRefs });
  // Interactive search keeps foreign-country releases visible for manual inspection,
  // but marks them rejected so a release from another country is never shown as "Accepted".
  const foreignCountryReason = "release_is_from_another_country" as ComparisonReason;
  const compared = foreignCountryGuids.size === 0
    ? rawCompared
    : (() => {
        const rankedGuids = rawCompared.rankedGuids.filter((guid) => !foreignCountryGuids.has(guid));
        const assessments: CandidateAssessment[] = (rawCompared.assessments ?? []).map((assessment) => {
          if (!foreignCountryGuids.has(assessment.guid)) return assessment;
          const prior: readonly ComparisonReason[] = assessment.accepted ? [] : assessment.reasons;
          return {
            guid: assessment.guid,
            accepted: false,
            reasons: prior.includes(foreignCountryReason) ? prior : [...prior, foreignCountryReason],
          };
        });
        const rejected = assessments
          .filter((assessment) => !assessment.accepted)
          .map((assessment) => ({ guid: assessment.guid, reason: assessment.reasons[0] ?? foreignCountryReason }));
        return {
          ...rawCompared,
          winnerGuid: rankedGuids[0] ?? null,
          rankedGuids,
          reasons: rankedGuids.length > 0 ? rawCompared.reasons : ["no_qualifying_release" as const],
          rejected,
          assessments,
        };
      })();
  const unavailableAssessments = (compared.assessments ?? []).map((assessment) => ({
    guid: assessment.guid,
    accepted: false,
    reasons: [
      ...(assessment.accepted ? [] : assessment.reasons),
      "availability_not_met" as const,
    ],
  }));
  const verdict = context.availabilityMet
    ? compared
    : {
        winnerGuid: null,
        rankedGuids: [],
        reasons: ["no_qualifying_release" as const],
        rejected: unavailableAssessments.map((assessment) => ({
          guid: assessment.guid,
          reason: assessment.reasons[0] ?? "availability_not_met" as const,
        })),
        assessments: unavailableAssessments,
        events: compared.events,
      };
  if (mode === "automatic" && answeredIndexers.size && !verdict.winnerGuid && context.availabilityMet) {
    // Only delays the next automatic request for this item. The search result stays valid without it.
    await providers.find(provider => provider.pluginId === CONFIGURED_INDEXERS)!
      .invoke("unsuccessful", { repeatKey, indexerIds: [...answeredIndexers] })
      .catch((error: unknown) => console.warn("The delay before the next search was not recorded", { itemKey: context.itemKey, error }));
  }
  if (bus && !deferred) {
    const candidateByGuid = new Map(candidates.map((candidate) => [candidate.release.guid, candidate]));
    await bus.publish({
      type: EventTypes.ReleaseDecisionRecorded,
      producer: "core",
      subject: context.itemKey,
      correlationId,
      payload: {
        itemKey: context.itemKey,
        versionId,
        mode,
        winnerCandidateId: verdict.winnerGuid
          ? releaseFingerprint(candidateByGuid.get(verdict.winnerGuid)!)
          : null,
        assessments: (verdict.assessments ?? []).map((assessment) => {
          const candidate = candidateByGuid.get(assessment.guid)!;
          return {
            candidateId: releaseFingerprint(candidate),
            title: candidate.release.title,
            kind: candidate.release.kind,
            indexerId: candidate.release.indexerId,
            quality: candidate.quality,
            accepted: assessment.accepted,
            reasons: assessment.reasons.map((code) => ({
              code,
              message: humanReason(code, { quality: candidate.quality }),
            })),
          };
        }),
        failures,
      },
    });
  }
  return { context, candidates, verdict, failures, deferred, partialAnswer, failedBefore, blocks, blacklistedGuids, correlationId };
}

/** Only the text of an error crosses the plugin protocol. */
const isRateLimited = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === "rate_limited" || /^rate_limited:/.test(String(message));
};

type WantedOutcome =
  | "grabbed" | "no-release" | "refused" | "active" | "version-unavailable" | "not-available-yet" | "skipped"
  | "indexers-failed" | "failed";

export interface WantedAttempt {
  readonly itemKey: string;
  readonly versionId: string;
  readonly episodeKey?: string;
  readonly outcome: WantedOutcome;
  /** True after the indexer search returned an answer. */
  readonly searched: boolean;
  /** True when the indexers deferred the search. The item keeps its turn. */
  readonly deferred?: true;
  readonly release?: { readonly title: string; readonly quality: string; readonly videoCodec?: VideoCodecName; readonly bluRayRemux?: true };
  readonly reason?: string;
}

interface WantedDeps {
  readonly refusedIndexers: Set<string>;
  readonly container: ServiceContainer;
  readonly decisions: ReleaseDecisionStore;
  readonly jobs: DownloadJobStore;
  readonly bus: EventBus;
  readonly pipeline: GrabPipeline;
  readonly qualitySettings?: QualitySettings;
  readonly parentRunId?: string;
  readonly manual?: boolean;
  readonly offered?: OfferedUploads;
}

/** Uploads for one title, from the lists of new uploads. */
export interface OfferedUploads {
  readonly releases: readonly IndexedRelease[];
  /** Called with the release that was sent to the download client. */
  readonly grabbed: (release: IndexedRelease) => void;
}

export const FAILED_BEFORE_REASON = "Each suitable release failed before. Retry or remove the failed download in Downloads, or choose a release yourself.";
export const WAITS_FOR_RETRY_REASON = "The last download failed for a reason that another release does not solve. Retry it in Downloads, or choose a release yourself.";

/** Items that automatic search leaves alone, because of an active download or a failed one that waits for Retry. */
export async function activeWorkKeys(jobs: DownloadJobStore): Promise<Map<string, "active" | "waits-for-retry">> {
  const keys = new Map<string, "active" | "waits-for-retry">();
  for (const job of await jobs.list()) {
    const key = versionWorkKey(job.itemKey, job.versionId);
    if (job.state === "failed") {
      if (!isReleaseFault(job) && !keys.has(key)) keys.set(key, "waits-for-retry");
    } else if (job.state === "completed" ? !job.importHandoffPath : job.state !== "cancelled") keys.set(key, "active");
  }
  return keys;
}

// Both entry points search for the same version under the same automatic
// selection rules. Share the request as well as serialising the final dispatch.
const pendingWanted = new WeakMap<ServiceContainer, Map<string, { manual: boolean; attempt: Promise<WantedAttempt> }>>();
async function acquireWanted(task: ManagedWantedItem, deps: WantedDeps, activeKeys: Awaited<ReturnType<typeof activeWorkKeys>>): Promise<WantedAttempt> {
  const key = versionWorkKey(task.itemKey, task.versionId);
  let pending = pendingWanted.get(deps.container);
  if (!pending) pendingWanted.set(deps.container, pending = new Map());
  const current = pending.get(key);
  if (current) {
    const result = await current.attempt;
    // A local automatic pause does not use a person's request allowance.
    if (!deps.manual || current.manual || !result.deferred) return result;
    const retry = pending.get(key);
    if (retry && retry !== current) return retry.attempt;
  }
  const attempt = searchAndDispatch(task, deps, activeKeys);
  pending.set(key, { manual: Boolean(deps.manual), attempt });
  try { return await attempt; }
  finally { if (pending.get(key)?.attempt === attempt) pending.delete(key); }
}

async function searchAndDispatch(task: ManagedWantedItem, deps: WantedDeps, activeKeys: Awaited<ReturnType<typeof activeWorkKeys>>): Promise<WantedAttempt> {
  const base = { itemKey: task.itemKey, versionId: task.versionId ?? "default", ...(task.episodeKey ? { episodeKey: task.episodeKey } : {}) };
  const key = versionWorkKey(task.itemKey, task.versionId);
  if (task.versionUnavailable) return { ...base, outcome: "version-unavailable", searched: false };
  if (activeKeys.get(key) === "waits-for-retry") return { ...base, outcome: "skipped", searched: false, reason: WAITS_FOR_RETRY_REASON };
  if (activeKeys.has(key)) return { ...base, outcome: "active", searched: false };
  const { container, decisions, jobs, bus, pipeline, qualitySettings } = deps;
  let searched = false;
  try {
    // An item that cannot be downloaded yet must not use a request of the indexers.
    if (task.waits || (task.kind === "movie" && task.availableAt === undefined
      && !(await managedReleaseContext(container, "movie", task.id, undefined, task.versionId, qualitySettings?.versions)).availabilityMet)) {
      return { ...base, outcome: "not-available-yet", searched };
    }
    const result = await searchManagedReleases(container, decisions, task.kind, task.id, "automatic", task.episodeKey, bus, undefined,
      deps.parentRunId, qualitySettings, task.versionId, qualitySettings?.versions, jobs, deps.manual, deps.refusedIndexers, deps.offered?.releases);
    if (result.failures.length && !result.candidates.length && !result.failedBefore) {
      return { ...base, outcome: "indexers-failed", searched, ...(result.deferred ? { deferred: true as const } : {}) };
    }
    if (result.deferred) return { ...base, outcome: "skipped", searched: result.partialAnswer, deferred: true, reason: DEFERRED_REASON };
    searched = true;
    if (!result.context.availabilityMet) {
      const candidate = result.candidates[0];
      if (candidate) {
        await decisions.record({
          itemKey: result.context.itemKey,
          versionId: result.context.versionId,
          mode: "automatic",
          outcome: "rejected",
          guid: candidate.release.guid,
          title: candidate.release.title,
          reasons: [humanReason("availability_not_met", { quality: candidate.quality })],
        });
      }
      return { ...base, outcome: "not-available-yet", searched };
    }
    const dispatch = await pipeline.decide({
      itemKey: result.context.itemKey,
      versionId: result.context.versionId,
      candidates: result.candidates,
      profile: result.context.profile,
      blacklistedGuids: result.blacklistedGuids,
      mode: "automatic",
      correlationId: result.correlationId,
      refreshContext: async () => {
        // This runs in the pipeline's per-item queue, so a concurrent request sees the job of the first request.
        if ((await activeWorkKeys(jobs)).has(key)) {
          throw Object.assign(new Error("A download for this item is already active."), { statusCode: 409, activeDownload: true });
        }
        return refreshManagedDispatchContext(container, task.kind, task.id, task.episodeKey,
          result.context.versionId, qualitySettings?.versions, qualitySettings, result.context.profile);
      },
    });
    const skippedDead = dispatch.skippedDeadReleases ?? [];
    for (const dead of skippedDead) {
      await decisions.record({
        itemKey: result.context.itemKey,
        versionId: result.context.versionId,
        mode: "automatic",
        outcome: "rejected",
        guid: dead.guid,
        title: dead.title,
        reasons: [`Release link unavailable (${dead.reason}).`],
      });
    }
    const chosen = result.candidates.find((candidate) => candidate.release.guid === (dispatch.verdict.winnerGuid ?? dispatch.refusedGuid))
      ?? result.candidates[0];
    if (chosen && !(dispatch.blockedReason === "dead_release_link" && skippedDead.some((dead) => dead.guid === chosen.release.guid))) {
      await decisions.record({
        itemKey: result.context.itemKey,
        versionId: result.context.versionId,
        mode: "automatic",
        outcome: dispatch.grabbed ? "accepted" : "rejected",
        guid: chosen.release.guid,
        title: chosen.release.title,
        reasons: (dispatch.grabbed ? dispatch.verdict.reasons : [dispatch.blockedReason ?? "no_qualifying_release"])
          .map((reason) => humanReason(reason, { quality: chosen.quality })),
      });
    }
    if (dispatch.grabbed) {
      const videoCodec = chosen && detectVideoCodec(chosen.release.title);
      activeKeys.set(versionWorkKey(result.context.itemKey, result.context.versionId), "active");
      if (chosen) deps.offered?.grabbed(chosen.release);
      return { ...base, outcome: "grabbed", searched, ...(chosen ? { release: { title: chosen.release.title, quality: chosen.quality, ...(videoCodec ? { videoCodec } : {}), ...(isBlurayRemux(chosen.release.title) ? { bluRayRemux: true as const } : {}) } } : {}) };
    }
    const blocked = dispatch.blockedReason ?? "no_qualifying_release";
    // The release stays available, so this is no answer about the title. A later run searches again.
    if (blocked === "grab_limit") return { ...base, outcome: "skipped", searched, deferred: true, reason: humanReason(blocked) };
    if (blocked === "dead_release_link") {
      return {
        ...base,
        outcome: "refused",
        searched,
        reason: dispatch.deadLinkReason
          ? `The release link could not be downloaded (${dispatch.deadLinkReason}).`
          : "The release link could not be downloaded.",
      };
    }
    if (blocked === "no_qualifying_release" && result.failedBefore) return { ...base, outcome: "refused", searched, reason: FAILED_BEFORE_REASON };
    return {
      ...base,
      outcome: blocked === "no_qualifying_release" ? "no-release" : "refused",
      searched,
      reason: humanReason(blocked, { quality: chosen?.quality ?? "unknown" }),
    };
  } catch (error) {
    if ((error as { activeDownload?: boolean }).activeDownload) return { ...base, outcome: "active", searched };
    if ([400, 404, 409].includes(Number((error as { statusCode?: number }).statusCode))) {
      return { ...base, outcome: "skipped", searched, reason: (error as Error).message };
    }
    return { ...base, outcome: "failed", searched };
  }
}

/**
 * Compare new uploads with one wanted title under the rules of the scheduled search. It does not share the attempt of a
 * search that runs now, because that search did not see these uploads. The queue of the title keeps one download.
 */
export async function acquireOffered(task: ManagedWantedItem, deps: Omit<WantedDeps, "refusedIndexers"> & { readonly offered: OfferedUploads }): Promise<WantedAttempt> {
  return searchAndDispatch(task, { ...deps, refusedIndexers: new Set() }, await activeWorkKeys(deps.jobs));
}

/** A saved wait applies only if every available provider would skip that search. */
export async function waitingSearches<T>(container: ServiceContainer, entries: readonly T[], key: (entry: T) => string, kind: (entry: T) => string): Promise<Set<string>> {
  const providers = container.providers("dev.tantalar.capability.indexer");
  if (!entries.length || providers.length !== 1 || providers[0]!.pluginId !== CONFIGURED_INDEXERS) return new Set();
  const items = entries.map(entry => ({ repeatKey: key(entry), categories: [kind(entry) === "movie" ? 1000 : 2000] }));
  const response = await providers[0]!.invoke("waiting", { items }) as { repeatKeys?: string[] };
  return new Set(response.repeatKeys);
}

/** False without an indexer, and when each configured indexer has automatic search turned off. */
export async function hasAutomaticIndexer(container: ServiceContainer): Promise<boolean> {
  const providers = container.providers("dev.tantalar.capability.indexer");
  return providers.length > 1 || (providers.length === 1 && (providers[0]!.pluginId !== CONFIGURED_INDEXERS
    || (await providers[0]!.invoke("status", {}) as { automatic?: boolean }).automatic !== false));
}

/** Releases of a new title usually appear in the first days, so each run searches these titles first. */
const NEW_TITLE_MS = 7 * 86_400_000;
const TURNS = "wanted-turns";

/**
 * One run of the scheduled search. Titles that cannot be downloaded now take no place in the run.
 * New titles get at most half of the places while others wait, and both groups take turns.
 * A search that the indexers defer uses no place, and its title keeps its turn.
 */
export async function runAutomaticAcquisition(
  container: ServiceContainer,
  decisions: ReleaseDecisionStore,
  jobs: DownloadJobStore,
  bus: EventBus,
  limit = 100,
  parentRunId?: string,
  qualitySettings?: QualitySettings,
  progress?: PluginDocumentStore,
) {
  const tasks = await listManagedWanted(container, qualitySettings?.versions, true);
  const key = (task: ManagedWantedItem) => versionWorkKey(task.itemKey, task.versionId);
  tasks.sort((a, b) => key(a).localeCompare(key(b)));
  const activeKeys = await activeWorkKeys(jobs);
  const available = tasks.filter(task => !task.waits && !task.versionUnavailable && !activeKeys.has(key(task)));
  // Read the saved repeat delays once. Do not let a run of empty answers at
  // the head of the list hide eligible titles further down the backlog.
  const waiting = await waitingSearches(container, available, key, task => task.kind);
  const eligible = available.filter(task => !waiting.has(key(task)));
  const special = (task: ManagedWantedItem) => /^S0+E/i.test(task.episodeKey ?? "");
  const ready = eligible.filter(task => !special(task));
  const group = (task: ManagedWantedItem) => `${task.kind}:${task.id}`;
  // A newly monitored film can have an old release date. Keep its first turn
  // through a pause or restart. The initial scan establishes the baseline.
  const owner = "dev.tantalar.core.jobs";
  const previous = (await progress?.get(owner, "wanted-ready"))?.doc;
  const titles = new Set(available.filter(task => !special(task)).map(group));
  const seen = new Set<string>(Array.isArray(previous) ? previous.filter(id => titles.has(id)) : titles);
  const arrivals = new Map<string, ManagedWantedItem>();
  for (const task of ready) {
    const id = group(task);
    if (!seen.has(id) && !arrivals.has(id)) arrivals.set(id, task);
  }
  const isNew = (task: ManagedWantedItem) => {
    const age = Date.now() - Date.parse(task.availableAt ?? "");
    return age >= 0 && age < NEW_TITLE_MS;
  };
  const known = new Set(tasks.map(key));
  const size = Math.max(1, Math.min(100, limit));
  const continuing = ready.filter(task => arrivals.get(group(task)) !== task);
  const others = continuing.filter(task => !isNew(task));
  const deps: WantedDeps = { refusedIndexers: new Set(), container, decisions, jobs, bus, pipeline: new GrabPipeline({ bus, container, jobs }), qualitySettings, parentRunId };
  let places = 0;
  let searched = 0;
  let grabbed = 0;
  let failed = 0;
  let deferred = waiting.size;
  let answered = 0;
  const run = async (items: readonly ManagedWantedItem[], end: number, cursor?: string) => {
    if (!items.length || places >= end) return;
    const turns = await SearchTurns.open({ store: progress, name: TURNS, items, key, group, groupItems: tasks, kind: task => task.kind, known, cursor });
    for (const task of turns.items()) {
      const attempt = await acquireWanted(task, deps, activeKeys);
      const broken = attempt.outcome === "indexers-failed" || attempt.outcome === "failed";
      if (broken) failed++;
      if (attempt.deferred) {
        deferred++;
        // A healthy indexer answered. Advance so its next request can reach
        // another title, even when a second indexer is still paused.
        if (!attempt.searched) { turns.deferred(task); continue; }
      }
      // Many failures in a row end the run too, so that it does not repeat them for each title.
      if (broken) turns.deferred(task);
      if (!special(task)) seen.add(group(task));
      places++;
      if (attempt.searched) searched++;
      if (attempt.outcome === "grabbed") grabbed++;
      else if (attempt.outcome === "no-release" || attempt.outcome === "refused") answered++;
      turns.done(task, attempt.searched && !broken);
      await turns.save();
      if (places >= end) return;
    }
  };
  const priorityPlaces = Math.max(arrivals.size ? 1 : 0, Math.floor(size / 2), size - others.length);
  await run([...arrivals.values()], priorityPlaces);
  await run(continuing.filter(isNew), priorityPlaces);
  await run(others, size, "wanted-cursor");
  await run(eligible.filter(special), size);
  if (progress && (!Array.isArray(previous) || previous.length !== seen.size || previous.some(id => !seen.has(id)))) {
    await progress.put(owner, "wanted-ready", [...seen]);
  }
  return { eligible: tasks.length, searched, grabbed, skipped: tasks.length - grabbed - answered - failed, failed, deferred };
}

/** Upper bound for one request, so a large series cannot start an unbounded run. */
export const AUTO_SEARCH_ITEM_LIMIT = 10;

export type AutoSearchRefusal = "unmonitored" | "nothing-wanted" | "no-indexer";

/**
 * Automatic search for one managed title. It uses the scheduled search rules:
 * only monitored, missing items with a wanted version are searched, so it never replaces an installed file.
 * Indexers that do not allow automatic search are not asked. A search that a person starts includes specials.
 */
export async function autoSearchManaged(
  container: ServiceContainer,
  decisions: ReleaseDecisionStore,
  jobs: DownloadJobStore,
  bus: EventBus,
  qualitySettings: QualitySettings | undefined,
  kind: "movie" | "series",
  id: string,
  filter: { readonly episodeKey?: string; readonly versionId?: string } = {},
  options: { readonly manual?: boolean; readonly progress?: PluginDocumentStore; readonly refusedIndexers?: Set<string> } = {},
): Promise<{ refused?: AutoSearchRefusal; attempts: WantedAttempt[]; remaining: number }> {
  const record = await container.resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`)
    .invoke(kind === "movie" ? "get-movie" : "get-series", kind === "movie" ? { movieId: id } : { seriesId: id }) as Record<string, unknown>;
  if (record.monitored !== true) return { refused: "unmonitored", attempts: [], remaining: 0 };
  const tasks = (await listManagedWanted(container, qualitySettings?.versions, !options.manual))
    .filter(task => task.kind === kind && task.id === id
      && (!filter.episodeKey || task.episodeKey === filter.episodeKey)
      && (!filter.versionId || (task.versionId ?? "default") === filter.versionId));
  if (!tasks.length) return { refused: "nothing-wanted", attempts: [], remaining: 0 };
  if (!await hasAutomaticIndexer(container)) return { refused: "no-indexer", attempts: [], remaining: 0 };
  const batch = tasks.slice(0, AUTO_SEARCH_ITEM_LIMIT);
  const activeKeys = await activeWorkKeys(jobs);
  const deps: WantedDeps = { refusedIndexers: options.refusedIndexers ?? new Set(), container, decisions, jobs, bus, pipeline: new GrabPipeline({ bus, container, jobs }), qualitySettings, manual: options.manual };
  const attempts: WantedAttempt[] = [];
  for (const task of batch) {
    const attempt = await acquireWanted(task, deps, activeKeys);
    attempts.push(attempt);
    // The scheduled search continues with other titles.
    if (attempt.searched) await markTurn(options.progress, TURNS, versionWorkKey(task.itemKey, task.versionId));
  }
  return { attempts, remaining: tasks.length - batch.length };
}
