/**
 * Metadata provider plugin.
 *
 * Provides `dev.tantalar.capability.metadata-provider` backed by the real
 * TMDB REST provider for movies and series. Normal runtime uses Tantalar's
 * hosted metadata gateway; a stored TMDB key selects direct-provider mode.
 * Fixture catalogs are available only through explicit test configuration.
 *
 * Guarantees:
 *  - The hosted credential stays in the gateway. Optional direct credentials
 *    arrive through the server secret store or TANTALAR_SECRET_TMDB_API_KEY;
 *    neither is logged, echoed, or returned.
 *  - Successful lookups are cached durably (core DB document store) with a
 *    TTL; provider outages answer from cache and never corrupt records —
 *    a failed refresh leaves the previous record untouched.
 *  - Rate-limit state (HTTP 429) and outages surface as events + status.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { runPlugin, definePlugin, RecordSaves, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import { PROTOCOL_VERSION, validateManifest, EventTypes, type MediaMetadata, type MovieMetadataSnapshot, type MediaMetadataSnapshot } from "@tantalar/contracts";
import {
  episodeFromSeason,
  episodesFromSeason,
  firstMovieHit,
  firstShowHit,
  movieHits,
  popularUrls,
  movieDetailsUrl,
  movieSnapshot,
  seriesSnapshot,
  movieSearchUrl,
  seasonUrl,
  seriesSeasons,
  showDetailsUrl,
  showHits,
  showSearchUrl,
} from "./tmdb.js";
import { BACKGROUND_REQUESTS_PER_WINDOW, DIRECT_PACE, MAX_SERIES_SEASONS, RequestPressure, type RateLimiter, type RequestPriority } from "./pressure.js";
import { SharedRequests } from "./request-cache.js";

const METADATA_CAPABILITY = "dev.tantalar.capability.metadata-provider";
const PLUGIN_ID = "dev.tantalar.plugin.metadata-tmdb-tvdb";

const manifest = validateManifest({
  id: PLUGIN_ID,
  version: "0.2.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: [METADATA_CAPABILITY],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log", "dev.tantalar.capability.secret.resolve"],
  subscriptions: [],
  entry: { command: "node dist/plugin.js" },
});

// ---- Configuration ---------------------------------------------------------------

interface ProviderConfig {
  tmdbBaseUrl: string;
  gatewayBaseUrl: string;
  apiKey: string;
  locale: string;
  fixtureMode: boolean;
  /** Cache TTL ms (default 7 days). */
  cacheTtlMs: number;
}

function loadConfig(): ProviderConfig {
  const raw = JSON.parse(process.env["TANTALAR_PLUGIN_CONFIG"] ?? "{}") as Record<string, unknown>;
  return {
    tmdbBaseUrl: String(raw.tmdbBaseUrl ?? "https://api.themoviedb.org/3"),
    gatewayBaseUrl: String(raw.metadataGatewayUrl ?? "https://metadata.tantalar.app/v1/tmdb"),
    apiKey: String(process.env["TANTALAR_SECRET_TMDB_API_KEY"] ?? ""),
    locale: String(raw.locale ?? "en-US"),
    fixtureMode: raw.fixtureMode === true,
    cacheTtlMs: Number(raw.cacheTtlMs ?? 7 * 24 * 60 * 60 * 1000),
  };
}

// ---- Transport seam ------------------------------------------------------------------

export interface ProviderResponse {
  readonly status: number;
  readonly body: string;
  readonly retryAfter?: string | null;
}

export type ProviderTransport = (url: string) => Promise<ProviderResponse>;

let transport: ProviderTransport = async (url) => {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  return { status: res.status, body: await res.text(), retryAfter: res.headers.get("retry-after") };
};

/** Test hook: replace the HTTP transport. Returns the previous one. */
export function setTransport(next: ProviderTransport): ProviderTransport {
  const prev = transport;
  transport = next;
  return prev;
}

// ---- Fixture catalogs (explicit test mode only) -----------------------------------

interface FixtureSeries {
  tvdbId: string;
  name: string;
  overview: string;
  firstAired: string;
  artworkUrl: string;
  episodes: Record<string, { airDate: string; title: string }>;
}

interface FixtureMovie {
  tmdbId: string;
  title: string;
  overview: string;
  releaseDate: string;
  year: number;
  artworkUrl: string;
  posterPath: string;
}

const seriesFixtures: FixtureSeries[] = [
  {
    tvdbId: "tvdb-121",
    name: "Fixture Show",
    overview: "A fixture series used by the Tantalar test suites.",
    firstAired: "2024-01-05",
    artworkUrl: "https://fixtures.tantalar.invalid/art/tvdb-121.jpg",
    episodes: {
      "S01E01": { airDate: "2026-09-01", title: "Pilot" },
      "S01E02": { airDate: "2026-09-08", title: "Second" },
    },
  },
];

const movieFixtures: FixtureMovie[] = [
  {
    tmdbId: "tmdb-9001",
    title: "Fixture Movie",
    overview: "A fixture movie used by the Tantalar test suites.",
    releaseDate: "2024-07-12",
    year: 2024,
    artworkUrl: "https://fixtures.tantalar.invalid/art/tmdb-9001.jpg",
    posterPath: "/art/tmdb-9001.jpg",
  },
];

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

// ---- Plugin state ----------------------------------------------------------------------

let emitFn:
  | ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>)
  | null = null;
let logFn: PluginContext["log"] | null = null;
let invokeCtx: PluginContext | null = null;
let cacheSaves: RecordSaves | null = null;

let cfg = loadConfig();
let lastProviderError: { code: string; message: string; at: string } | null = null;
const API_KEY_REF = "tmdb:api-key";

type CacheShape = Record<string, { meta: MediaMetadata; cachedAt: string }>;

function cacheEntry(value: unknown): CacheShape[string] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Partial<CacheShape[string]>;
  return entry.meta && typeof entry.meta === "object" && typeof entry.cachedAt === "string" && !Number.isNaN(Date.parse(entry.cachedAt))
    ? entry as CacheShape[string]
    : null;
}

// This plugin is the only writer of its cache document. One read serves all later calls,
// so a burst of details calls does not read the full document once for each title.
// Writers change this shared object, then save it.
let cacheDocument: Promise<CacheShape> | null = null;
let loadedCache: CacheShape | null = null;
// `revision` names the state of the snapshots by provider ID. A `lookup` result has its own keys
// and is in no snapshot. A new process never repeats a revision.
const revisionEpoch = randomUUID();
let cacheRevision = 0;

async function loadCache(): Promise<CacheShape> {
  const saves = cacheSaves;
  if (!saves) return {};
  if (!cacheDocument) {
    const read = (async () => loadedCache = (await saves.load() ?? {}) as CacheShape)();
    cacheDocument = read;
    // A failed read is not kept. The next call reads again.
    read.catch(() => { if (cacheDocument === read) cacheDocument = null; });
  }
  try {
    return await cacheDocument;
  } catch {
    return {};
  }
}

/**
 * Save one entry before its answer, so a title that the library saves next has
 * its details after a stop. Without a complete cache in memory, nothing is
 * saved: the next complete save would replace the entries that did not load.
 */
async function saveCache(cache: CacheShape, key: string): Promise<void> {
  if (cache !== loadedCache) return;
  // Best effort: the entry stays in memory, and a failed save is tried again later.
  await cacheSaves?.save(key).catch(() => undefined);
}

/** A saved snapshot for exactly this title and the current locale. */
function savedSnapshot(value: unknown, kind: "series" | "movie", externalId: string): CacheShape[string] | null {
  const entry = cacheEntry(value);
  const meta = entry?.meta as Partial<MediaMetadataSnapshot> | undefined;
  return entry && meta?.kind === kind && meta.externalId === externalId && meta.locale === cfg.locale ? entry : null;
}

function freshSnapshot(entry: CacheShape[string]): boolean {
  return Date.now() - Date.parse(entry.cachedAt) < cfg.cacheTtlMs;
}

function cacheKey(kind: "series" | "movie", name: string, season?: number, episode?: number): string {
  return `${kind}:${slug(name)}${season !== undefined ? `:s${season}` : ""}${episode !== undefined ? `e${episode}` : ""}`;
}

function snapshotCacheKey(kind: "series" | "movie", externalId: string): string {
  const provider = cfg.fixtureMode ? (kind === "movie" ? "tmdb-fixture" : "tvdb-fixture") : "tmdb";
  return `snapshot:${provider}:${kind}:${externalId}`;
}

// Library scans mark their calls as background. Every other call is an operator request.
const requestPriority = new AsyncLocalStorage<RequestPriority>();
// One budget for each provider endpoint: the hosted gateway and direct TMDB have separate limits.
const pressures = new Map<string, RequestPressure>();
function pressure(): RequestPressure {
  const base = liveBaseUrl();
  let current = pressures.get(base);
  if (!current) pressures.set(base, current = cfg.apiKey ? new RequestPressure(Date.now, BACKGROUND_REQUESTS_PER_WINDOW, DIRECT_PACE) : new RequestPressure());
  return current;
}
// Same URL at the same time: one request. Successful searches: kept for a short time.
const sharedRequests = new SharedRequests<unknown>();

/** An error for a request that this plugin did not send. It is not a provider error. */
function localRefusal(message: string): Error {
  return Object.assign(new Error(message), { local: true });
}

function isLocalRefusal(err: unknown): boolean {
  return (err as { local?: unknown } | null)?.local === true;
}

function admitRequest() {
  const current = pressure();
  const background = (requestPriority.getStore() ?? "interactive") === "background";
  // A provider 429 holds every caller until Retry-After ends, also operator requests.
  const cooldown = current.cooldownMs();
  if (cooldown > 0) {
    throw localRefusal(background
      ? `deferred: provider cooldown; retry_after_ms=${cooldown}; limiter=${current.limiter()}`
      : `rate_limited: provider rate limit cooldown, no request sent; retry_after_ms=${cooldown}; limiter=${current.limiter()}`);
  }
  const waitMs = current.admit(background ? "background" : "interactive");
  if (waitMs > 0) throw localRefusal(`deferred: background metadata budget in use; retry_after_ms=${waitMs}`);
}

/** Classifies a 429 from stable fields of the response body. Never returns body text. */
function rateLimiter(body: string): RateLimiter {
  if (cfg.apiKey) return "tmdb";
  try {
    const error = (JSON.parse(body) as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    if (error?.code !== "rate_limited") return "unknown";
    // The hosted metadata gateway: its own limiter and an upstream TMDB 429 use these two messages.
    if (error.message === "Metadata request rate limit reached") return "gateway";
    if (error.message === "Metadata provider rate limit reached") return "tmdb";
  } catch { /* not JSON */ }
  return "unknown";
}

function requestKey(url: string): string {
  const key = new URL(url);
  key.searchParams.delete("api_key");
  return key.toString();
}

/** Search and public lists only. Details have the durable snapshot cache; season pages must be current. */
function keepResponse(url: string): boolean {
  return /\/(?:search\/(?:movie|tv)|(?:movie|tv)\/popular|genre\/(?:movie|tv)\/list)$/.test(new URL(url).pathname);
}

async function fetchJson(url: string, send = admitRequest): Promise<unknown> {
  const key = requestKey(url);
  const keep = keepResponse(url);
  if (keep) {
    const hit = sharedRequests.cached(key);
    if (hit !== undefined) return hit;
  }
  const pending = sharedRequests.pending(key);
  if (pending) return pending;
  send();
  return sharedRequests.start(key, () => requestJson(url, pressure()), keep);
}

async function requestJson(url: string, sentWith: RequestPressure): Promise<unknown> {
  if (requestPriority.getStore() === "background") {
    const wait = sentWith.spacing();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  }
  let res: ProviderResponse;
  try {
    res = await transport(url);
  } catch {
    throw new Error("unavailable: provider request failed");
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(cfg.apiKey ? "auth_failed: provider rejected the configured api key" : "unavailable: hosted metadata service rejected the request");
  }
  if (res.status === 429) {
    const limiter = rateLimiter(res.body);
    throw new Error(`rate_limited: provider reported rate limiting (HTTP 429); retry_after_ms=${sentWith.limited(res.retryAfter, limiter)}; limiter=${limiter}`);
  }
  if (res.status >= 500) throw new Error(`unavailable: provider unavailable (HTTP ${res.status})`);
  if (res.status >= 400) throw new Error(`unavailable: provider request failed (HTTP ${res.status})`);
  try {
    const parsed = JSON.parse(res.body) as unknown;
    if (sentWith === pressure() && !sentWith.cooldownMs()) lastProviderError = null;
    return parsed;
  } catch {
    throw new Error("parse_error: provider returned malformed JSON");
  }
}

async function hydrateApiKey(): Promise<void> {
  const previous = cfg.apiKey;
  const environmentKey = process.env["TANTALAR_SECRET_TMDB_API_KEY"] ?? "";
  if (environmentKey) {
    cfg.apiKey = environmentKey;
  } else {
    try {
      const result = await invokeCtx?.invoke("dev.tantalar.capability.secret.resolve", "resolve", { ref: API_KEY_REF });
      cfg.apiKey = String((result as { value?: unknown } | null)?.value ?? "");
    } catch {
      cfg.apiKey = "";
    }
  }
  // Responses for one credential never answer requests made with another one.
  if (cfg.apiKey !== previous) sharedRequests.clear();
}

function providerMode(): "hosted" | "direct" | "fixture" {
  return cfg.fixtureMode ? "fixture" : cfg.apiKey ? "direct" : "hosted";
}

function liveBaseUrl(): string {
  return cfg.apiKey ? cfg.tmdbBaseUrl : cfg.gatewayBaseUrl;
}

function providerState(): "ready" | "rate-limited" | "unavailable" {
  if (!cfg.fixtureMode && pressure().cooldownMs() > 0) return "rate-limited";
  // A rate limit with no active cooldown does not hold requests.
  return lastProviderError && lastProviderError.code !== "rate_limited" ? "unavailable" : "ready";
}

function rateLimitStatus(): { retryAfterMs: number; limiter: RateLimiter } | null {
  if (cfg.fixtureMode) return null;
  const current = pressure();
  const retryAfterMs = current.cooldownMs();
  return retryAfterMs > 0 ? { retryAfterMs, limiter: current.limiter() } : null;
}

async function validateConnection(): Promise<void> {
  if (cfg.fixtureMode) return;
  const url = new URL(`${liveBaseUrl().replace(/\/$/, "")}/configuration`);
  if (cfg.apiKey) url.searchParams.set("api_key", cfg.apiKey);
  await fetchJson(url.toString());
  lastProviderError = null;
}

async function searchLive(kind: "series" | "movie", query: string, limit: number, year?: number): Promise<MediaMetadata[]> {
  const payload = await fetchJson(
    kind === "movie"
      ? movieSearchUrl(liveBaseUrl(), cfg.apiKey, query, year, cfg.locale)
      : showSearchUrl(liveBaseUrl(), cfg.apiKey, query, cfg.locale, year),
  );
  if (query.length > 1) return candidatesFromHits(kind, payload, limit);
  // Many titles contain one character, such as "M". The titles with exactly this name come first.
  const candidates = candidatesFromHits(kind, payload, 20);
  const exact = (item: MediaMetadata) => item.name.trim().toLowerCase() === query.toLowerCase();
  return [...candidates.filter(exact), ...candidates.filter(item => !exact(item))].slice(0, limit);
}

function candidatesFromHits(kind: "series" | "movie", payload: unknown, limit: number): MediaMetadata[] {
  const hits = kind === "movie" ? movieHits(payload) : showHits(payload);
  return hits.slice(0, limit).map((hit) => ({
    externalId: `tmdb-${String(hit.id)}`,
    kind,
    name: hit.title,
    overview: hit.overview,
    year: hit.year,
    ...(hit.airDate !== undefined ? { airDate: hit.airDate } : {}),
    ...(hit.artworkUrl !== undefined ? { artworkUrl: hit.artworkUrl } : {}),
    ...(hit.originCountry !== undefined ? { originCountry: hit.originCountry } : {}),
    provider: "tmdb",
  }));
}

function searchFixtures(kind: "series" | "movie", query: string | null, limit: number): MediaMetadata[] {
  const term = query === null ? "" : slug(query);
  if (query !== null && !term) return [];
  if (kind === "series") {
    return seriesFixtures
      .filter((item) => slug(item.name).includes(term))
      .slice(0, limit)
      .map((item) => ({
        externalId: item.tvdbId,
        kind,
        name: item.name,
        overview: item.overview,
        year: Number(item.firstAired.slice(0, 4)),
        airDate: item.firstAired,
        artworkUrl: item.artworkUrl,
        provider: "tvdb-fixture",
      }));
  }
  return movieFixtures
    .filter((item) => slug(item.title).includes(term))
    .slice(0, limit)
    .map((item) => ({
      externalId: item.tmdbId,
      kind,
      name: item.title,
      overview: item.overview,
      year: item.year,
      airDate: item.releaseDate,
      artworkUrl: item.artworkUrl,
      provider: "tmdb-fixture",
    }));
}

function fixtureDetails(kind: "series" | "movie", externalId: string): MediaMetadataSnapshot | null {
  if (kind === "movie") {
    const item = movieFixtures.find((fixture) => fixture.tmdbId === externalId);
    return item ? {
      externalId: item.tmdbId,
      kind,
      name: item.title,
      overview: item.overview,
      year: item.year,
      airDate: item.releaseDate,
      artworkUrl: item.artworkUrl,
      provider: "tmdb-fixture",
      originalTitle: item.title,
      tagline: null,
      releaseDate: item.releaseDate,
      runtimeMinutes: 100,
      genres: ["Fixture"],
      actors: [],
      cast: [],
      directors: [],
      certification: "PG",
      status: "Released",
      originalLanguage: "en",
      rating: 7.5,
      voteCount: 100,
      posterPath: item.posterPath,
      backdropPath: null,
      externalIds: { tmdb: item.tmdbId.replace(/^tmdb-/, "") },
      locale: cfg.locale,
      fetchedAt: new Date().toISOString(),
      source: "fixture",
    } satisfies MovieMetadataSnapshot : null;
  }
  const item = seriesFixtures.find((fixture) => fixture.tvdbId === externalId);
  return item ? {
    externalId: item.tvdbId,
    kind,
    name: item.name,
    overview: item.overview,
    year: Number(item.firstAired.slice(0, 4)),
    airDate: item.firstAired,
    artworkUrl: item.artworkUrl,
    provider: "tvdb-fixture",
    originalTitle: item.name, tagline: null, releaseDate: item.firstAired, lastAirDate: null,
    runtimeMinutes: 45, genres: ["Fixture"], actors: [], cast: [], directors: [], certification: null,
    status: "Returning Series", originalLanguage: "en", rating: null, voteCount: 0,
    posterPath: null, backdropPath: null, externalIds: { tvdb: item.tvdbId },
    locale: cfg.locale, fetchedAt: new Date().toISOString(), source: "fixture",
  } : null;

}

function fixtureEpisodes(externalId: string, name: string) {
  const fixture = seriesFixtures.find((item) => item.tvdbId === externalId)
    ?? seriesFixtures.find((item) => slug(item.name) === slug(name));
  if (!fixture) return [];
  return Object.entries(fixture.episodes).flatMap(([key, episode]) => {
    const match = /^S(\d+)E(\d+)$/.exec(key);
    return match
      ? [{ season: Number(match[1]), episode: Number(match[2]), title: episode.title, airDate: episode.airDate }]
      : [];
  });

}

/**
 * A hosted gateway deployed before series credits answers HTTP 400 to the
 * credits request. Then this process asks for plain details, as before, and
 * stops asking that gateway for series credits until the next restart.
 */
let hostedSeriesCredits = true;
async function showDetails(id: number, send: () => void): Promise<unknown> {
  const credits = Boolean(cfg.apiKey) || hostedSeriesCredits;
  try {
    return await fetchJson(showDetailsUrl(liveBaseUrl(), cfg.apiKey, id, cfg.locale, credits), send);
  } catch (err) {
    if (!credits || cfg.apiKey || !(err instanceof Error) || !err.message.includes("(HTTP 400)")) throw err;
    hostedSeriesCredits = false;
    return fetchJson(showDetailsUrl(liveBaseUrl(), cfg.apiKey, id, cfg.locale), send);
  }
}

/**
 * Details with title logos. A hosted gateway deployed before logos answers
 * HTTP 400. Then this process asks without logos until the next restart.
 */
let hostedLogos = true;
async function titleDetails(kind: "series" | "movie", id: number, send: () => void): Promise<unknown> {
  const logos = Boolean(cfg.apiKey) || hostedLogos;
  if (logos) {
    const url = kind === "movie"
      ? movieDetailsUrl(liveBaseUrl(), cfg.apiKey, id, cfg.locale, true)
      : showDetailsUrl(liveBaseUrl(), cfg.apiKey, id, cfg.locale, true, true);
    try {
      return await fetchJson(url, send);
    } catch (err) {
      if (cfg.apiKey || !(err instanceof Error) || !err.message.includes("(HTTP 400)")) throw err;
    }
  }
  const payload = kind === "movie" ? await fetchJson(movieDetailsUrl(liveBaseUrl(), cfg.apiKey, id, cfg.locale), send) : await showDetails(id, send);
  // Only now it is known that the logos caused the refusal, not the title.
  if (logos) hostedLogos = false;
  return payload;
}

async function metadataDetails(kind: "series" | "movie", externalId: string, name: string, metadataOnly: boolean) {
  const fullSeries = kind === "series" && !metadataOnly;
  if (cfg.fixtureMode) {
    return { metadata: fixtureDetails(kind, externalId), episodes: fullSeries ? fixtureEpisodes(externalId, name) : [] };
  }
  const match = /^tmdb-(\d+)$/.exec(externalId);
  if (!match) return { metadata: null, episodes: [] };
  const id = Number(match[1]);
  const read = async (send: () => void, reserve: (count: number) => void = () => {}) => {
    const payload = await titleDetails(kind, id, send);
    const snapshot = kind === "movie" ? movieSnapshot : seriesSnapshot;
    const metadata = snapshot(payload, {
      externalId, locale: cfg.locale, fetchedAt: new Date().toISOString(),
      source: providerMode() === "direct" ? "direct" : "hosted",
    });
    const episodes = fullSeries ? await seriesTopology(id, payload, send, reserve) : [];
    return { metadata, episodes };
  };
  return fullSeries && requestPriority.getStore() === "background" ? pressure().withSeries(externalId, read) : read(admitRequest);
}

async function seriesTopology(id: number, show: unknown, send: () => void, reserve: (count: number) => void): Promise<import("@tantalar/contracts").EpisodeMetadata[]> {
  if ((show as { id?: number } | null)?.id !== id) throw new Error("Series provider identity changed");
  // A show over a limit keeps its newest seasons and episodes.
  const seasons = seriesSeasons(show).sort((a, b) => a.season - b.season).slice(-MAX_SERIES_SEASONS);
  // Background lookups hold the actual season pages before the first one is sent.
  reserve(seasons.length);
  const episodes: import("@tantalar/contracts").EpisodeMetadata[] = [];
  for (let offset = 0; offset < seasons.length; offset += 4) {
    const batch = seasons.slice(offset, offset + 4);
    const pages = await Promise.all(batch.map((season) => fetchJson(seasonUrl(liveBaseUrl(), cfg.apiKey, id, season.season, cfg.locale), send)));
    for (const [index, page] of pages.entries()) {
      const parsed = episodesFromSeason(page);
      if (parsed.some(episode => episode.season !== batch[index]!.season)) throw new Error("Season provider identity changed");
      if (parsed.length > 0) episodes.push(...parsed);
      else {
        const season = batch[index]!;
        for (let episode = 1; episode <= season.episodeCount; episode += 1) {
          episodes.push({ season: season.season, episode, title: `Episode ${episode}` });
        }
      }
    }
  }
  return episodes.slice(-5000);
}

async function lookupLive(
  kind: "series" | "movie",
  name: string,
  year: number | undefined,
  season: number,
  episode: number,
): Promise<MediaMetadata | null> {
  let hit: ReturnType<typeof firstMovieHit> | ReturnType<typeof firstShowHit>;
  if (kind === "movie") {
    hit = firstMovieHit(await fetchJson(movieSearchUrl(liveBaseUrl(), cfg.apiKey, name, year, cfg.locale)));
  } else {
    hit = firstShowHit(await fetchJson(showSearchUrl(liveBaseUrl(), cfg.apiKey, name, cfg.locale)));
  }
  if (!hit || typeof hit.id !== "number") return null;
  let epTitle: string | undefined;
  let airDate: string | undefined;
  if (kind === "series" && typeof hit.id === "number") {
    const seasonPayload = await fetchJson(seasonUrl(liveBaseUrl(), cfg.apiKey, hit.id as number, season, cfg.locale));
    const ep = episodeFromSeason(seasonPayload, episode);
    if (ep) {
      epTitle = ep.title;
      airDate = ep.airDate;
    }
  }
  return {
    externalId: `tmdb-${String(hit.id)}`,
    kind,
    name: hit.title,
    overview: epTitle ? `${epTitle} — ${hit.overview}` : hit.overview,
    year: hit.year,
    ...(airDate !== undefined ? { airDate } : hit.airDate !== undefined ? { airDate: hit.airDate } : {}),
    ...(hit.artworkUrl !== undefined ? { artworkUrl: hit.artworkUrl } : {}),
    provider: "tmdb",
  };
}

async function lookupFixture(kind: "series" | "movie", name: string, year: number | undefined, season: number, episode: number): Promise<MediaMetadata | null> {
  if (kind === "series") {
    const fx =
      seriesFixtures.find((s) => s.name.toLowerCase() === name.toLowerCase()) ??
      seriesFixtures.find((s) => slug(s.name) === slug(name));
    if (!fx) return null;
    const epKey = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
    const ep = fx.episodes[epKey];
    return {
      externalId: fx.tvdbId,
      kind,
      name: fx.name,
      overview: ep ? `${ep.title} — ${fx.overview}` : fx.overview,
      year: Number(fx.firstAired.slice(0, 4)),
      ...(ep ? { airDate: ep.airDate } : {}),
      artworkUrl: fx.artworkUrl,
      provider: "tvdb-fixture",
    };
  }
  const fx =
    movieFixtures.find((m) => m.title.toLowerCase() === name.toLowerCase() && (!year || m.year === year)) ??
    movieFixtures.find((m) => slug(m.title) === slug(name));
  if (!fx) return null;
  return {
    externalId: fx.tmdbId,
    kind,
    name: fx.title,
    overview: fx.overview,
    year: fx.year,
    airDate: fx.releaseDate,
    artworkUrl: fx.artworkUrl,
    provider: "tmdb-fixture",
  };
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  async mount(ctx) {
    emitFn = async (type, payload, opts) => ctx.emit(type, payload, opts);
    logFn = (level, message) => ctx.log(level, message);
    invokeCtx = ctx;
    cacheSaves = new RecordSaves({
      storage: ctx.storage, key: "metadata-cache", size: () => Object.keys(loadedCache ?? {}).length,
      record: key => loadedCache?.[key] ?? null, document: () => ({ ...loadedCache }),
    });
    cacheDocument = loadedCache = null;
    cfg = loadConfig();
    await hydrateApiKey();
    ctx.log("info", `metadata provider mounted (${providerMode()})`);
  },
  async unmount(ctx) {
    cacheSaves?.stop();
    emitFn = null;
    logFn = null;
    invokeCtx = null;
    cacheSaves = null;
    cacheDocument = loadedCache = null;
    ctx.log("info", "metadata provider unmounted");
  },
  handlers: {
    [METADATA_CAPABILITY]: (operation, payload) =>
      requestPriority.run(payload.background === true ? "background" : "interactive", () => handleMetadata(operation, payload)),
  },
});

async function handleMetadata(operation: string, payload: Record<string, unknown>): Promise<unknown> {
      switch (operation) {
        case "revision":
          // A cache that did not load answers without snapshots, so its state is unknown.
          await loadCache();
          return { revision: cacheDocument ? `${revisionEpoch}:${cacheRevision}` : null };
        case "details-batch": {
          // Cache-only batch snapshot read; never sends provider requests.
          const rawItems = Array.isArray(payload.items) ? payload.items : [];
          const publicOnly = payload.publicOnly === true;
          const cache = await loadCache();
          const snapshots: Record<string, { found: true; metadata: Record<string, unknown>; source: "cache" | "stale-cache"; cachedAt: string }> = {};
          for (const raw of rawItems) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
            const entry = raw as Record<string, unknown>;
            const kind = entry.kind === "movie" ? "movie" : entry.kind === "series" ? "series" : null;
            const externalId = String(entry.externalId ?? "").trim();
            if (!kind || !externalId) continue;
            const outKey = `${kind}:${externalId}`;
            if (outKey in snapshots) continue;
            const saved = savedSnapshot(cache[snapshotCacheKey(kind, externalId)], kind, externalId);
            if (saved) {
              let metadata = saved.meta as unknown as Record<string, unknown>;
              if (publicOnly && "cast" in metadata) {
                const { cast: _cast, ...rest } = metadata;
                metadata = rest;
              }
              snapshots[outKey] = {
                found: true,
                metadata,
                source: freshSnapshot(saved) ? "cache" : "stale-cache",
                cachedAt: saved.cachedAt,
              };
            }
          }
          return { snapshots };
        }
        case "details": {
          const kind = payload.kind === "movie" ? "movie" : "series";
          const externalId = String(payload.externalId ?? "").trim();
          const name = String(payload.name ?? "").trim();
          if (!externalId || (kind === "series" && !name)) throw new Error("externalId required; series name required");
          // A snapshot has no episode list. Only movie and metadata-only series requests can use one.
          const snapshotOnly = kind === "movie" || payload.metadataOnly === true;
          const refresh = payload.refresh === true;
          const key = snapshotCacheKey(kind, externalId);
          if (payload.cacheOnly === true) {
            // Reads the saved snapshot only, also when it is older than the TTL. Never sends a request.
            if (!snapshotOnly) throw new Error("invalid_request: cacheOnly series details require metadataOnly");
            if (refresh) throw new Error("invalid_request: cacheOnly cannot be combined with refresh");
            const saved = savedSnapshot((await loadCache())[key], kind, externalId);
            return saved
              ? { found: true, metadata: saved.meta, episodes: [], source: freshSnapshot(saved) ? "cache" : "stale-cache", cachedAt: saved.cachedAt }
              : { found: false, episodes: [], source: "cache" };
          }
          const cache = await loadCache();
          const hit = savedSnapshot(cache[key], kind, externalId);
          if (hit && snapshotOnly && !refresh && Array.isArray((hit.meta as MovieMetadataSnapshot).actors) && Array.isArray((hit.meta as MovieMetadataSnapshot).directors) && freshSnapshot(hit)) {
            return { found: true, metadata: hit.meta, episodes: [], source: "cache" };
          }
          // An add or a refresh must not report an old snapshot as a provider result.
          const stale = hit && snapshotOnly && !refresh ? hit : null;
          try {
            const { metadata, episodes } = await metadataDetails(kind, externalId, name, payload.metadataOnly === true);
            if (!metadata && stale) return { found: true, metadata: stale.meta, episodes: [], source: "stale-cache" };
            if (metadata) {
              cacheRevision++;
              cache[key] = { meta: metadata, cachedAt: new Date().toISOString() };
              await saveCache(cache, key);
            }
            return {
              found: metadata !== null && (snapshotOnly || episodes.length > 0),
              ...(metadata ? { metadata } : {}),
              episodes,
              source: cfg.fixtureMode ? "fixture" : "provider",
            };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const code = message.split(":")[0] ?? "unavailable";
            if (code !== "deferred" && !isLocalRefusal(err)) {
              lastProviderError = { code, message, at: new Date().toISOString() };
              await emitFn?.("dev.tantalar.event.provider.error", {
                provider: "tmdb",
                code,
                message,
                op: "details",
              }).catch(() => undefined);
            }
            // Background work waits and retries; it gets the error, not an old snapshot.
            if (code === "deferred" || (code === "rate_limited" && payload.background === true)) throw err;
            if (stale) return { found: true, metadata: stale.meta, episodes: [], source: "stale-cache" };
            throw err;
          }
        }
        case "popular": {
          const kind = payload.kind === "movie" ? "movie" : "series";
          if (cfg.fixtureMode) {
            return { candidates: searchFixtures(kind, null, 20).map(item => ({
              ...item, genres: fixtureDetails(kind, item.externalId)?.genres ?? [],
            })) };
          }
          // No title, library identifier or user preference leaves the server.
          const [listUrl, genreUrl] = popularUrls(liveBaseUrl(), cfg.apiKey, kind, cfg.locale);
          const [list, genres] = await Promise.all([fetchJson(listUrl), fetchJson(genreUrl).catch(() => null)]);
          const labels = new Map((genres as { genres?: { id: number; name: string }[] } | null)?.genres?.map(g => [g.id, g.name]));
          const rows = (list as { results?: { id: number; genre_ids?: number[]; adult?: boolean }[] })?.results ?? [];
          const titles = rows.filter(row => row.adult !== true);
          return { candidates: candidatesFromHits(kind, { results: titles }, 20).map(item => ({
            ...item, genres: (titles.find(row => `tmdb-${row.id}` === item.externalId)?.genre_ids ?? []).map(id => labels.get(id)).filter(Boolean),
          })) };
        }
        case "search": {
          const kind = payload.kind === "movie" ? "movie" : "series";
          const query = String(payload.query ?? "").trim();
          if (!query) throw new Error("query must contain at least 1 character");
          const year = typeof payload.year === "number" ? Math.trunc(payload.year) : undefined;
          const limit = Math.min(20, Math.max(1, Math.trunc(typeof payload.limit === "number" ? payload.limit : 10)));
          let candidates: MediaMetadata[];
          if (!cfg.fixtureMode) {
            try {
              candidates = await searchLive(kind, query, limit, year);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              // A hosted gateway deployed before one-character searches refuses them. The provider itself is available.
              if (query.length < 2 && !cfg.apiKey && message.includes("(HTTP 400)")) throw new Error("query must contain at least 2 characters");
              const code = message.split(":")[0] ?? "unavailable";
              if (code !== "deferred" && !isLocalRefusal(err)) {
                lastProviderError = { code, message, at: new Date().toISOString() };
                await emitFn?.("dev.tantalar.event.provider.error", {
                  provider: "tmdb",
                  code,
                  message,
                  op: "search",
                }).catch(() => undefined);
              }
              throw err;
            }
          } else {
            candidates = searchFixtures(kind, query, limit);
          }
          await emitFn?.(
            EventTypes.MetadataSearchCompleted,
            { provider: cfg.fixtureMode ? "fixture" : "tmdb", kind, query, count: candidates.length },
            typeof payload.correlationId === "string" ? { correlationId: payload.correlationId } : undefined,
          );
          return { candidates, source: cfg.fixtureMode ? "fixture" : "provider" };
        }
        case "lookup": {
          const kind = payload.kind === "movie" ? "movie" : "series";
          const name = String(payload.name ?? "");
          if (!name) throw new Error("name required");
          const season = typeof payload.season === "number" ? Math.trunc(payload.season) : 1;
          const episode = typeof payload.episode === "number" ? Math.trunc(payload.episode) : 1;
          const year = typeof payload.year === "number" ? Math.trunc(payload.year) : undefined;
          const key = cacheKey(kind, name, kind === "series" ? season : undefined, kind === "series" ? episode : undefined);

          const cache = await loadCache();
          const hit = cacheEntry(cache[key]);
          if (hit && Date.now() - Date.parse(hit.cachedAt) < cfg.cacheTtlMs) {
            return { found: true, metadata: hit.meta, source: "cache" };
          }

          let meta: MediaMetadata | null = null;
          if (!cfg.fixtureMode) {
            try {
              meta = await lookupLive(kind, name, year, season, episode);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              const code = message.split(":")[0] ?? "unavailable";
              if (code !== "deferred" && !isLocalRefusal(err)) {
                lastProviderError = { code, message, at: new Date().toISOString() };
                await emitFn?.("dev.tantalar.event.provider.error", {
                  provider: "tmdb",
                  code,
                  message,
                  op: "lookup",
                }).catch(() => undefined);
              }
              // Outage safety: fall back to the last good cached record even
              // when stale; never corrupt or remove it because of an outage.
              if (hit) return { found: true, metadata: hit.meta, source: "stale-cache" };
              throw err;
            }
          }
          if (!meta && cfg.fixtureMode) meta = await lookupFixture(kind, name, year, season, episode);
          if (!meta) {
            await emitFn?.(
              EventTypes.MetadataSearchCompleted,
              { provider: cfg.fixtureMode ? "fixture" : "tmdb", kind, name, found: false },
              typeof payload.correlationId === "string" ? { correlationId: payload.correlationId } : undefined,
            );
            return { found: false };
          }

          cache[key] = { meta, cachedAt: new Date().toISOString() };
          await saveCache(cache, key);
          await emitFn?.(
            EventTypes.MetadataRefreshed,
            { externalId: meta.externalId, kind: meta.kind, name: meta.name, provider: meta.provider },
            typeof payload.correlationId === "string" ? { correlationId: payload.correlationId } : undefined,
          );
          return { found: true, metadata: meta, source: cfg.fixtureMode ? "fixture" : "provider" };
        }
        case "status": {
          const rateLimit = rateLimitStatus();
          return {
            state: providerState(),
            ...(rateLimit ? { rateLimit } : {}),
            mode: providerMode(),
            configured: true,
            directKeyConfigured: Boolean(cfg.apiKey),
            locale: cfg.locale,
            ...(lastProviderError ? { lastError: lastProviderError } : {}),
          };
        }
        case "configure": {
          await hydrateApiKey();
          try {
            await validateConnection();
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const code = message.split(":")[0] ?? "unavailable";
            if (!isLocalRefusal(err)) lastProviderError = { code, message, at: new Date().toISOString() };
            throw err;
          }
          return { state: providerState(), mode: providerMode(), configured: true, directKeyConfigured: Boolean(cfg.apiKey), locale: cfg.locale };
        }
        case "conformance-probe":
          return { ok: true };
        default:
          throw new Error(`unknown operation ${operation}`);
      }
}

runPlugin(plugin);
