/**
 * Series automation plugin.
 *
 * Provides `dev.tantalar.capability.automation.series`: add a show by name,
 * automatic season/episode tracking, a monitored wanted-episode list with
 * per-show quality profiles, and search/scan operations the orchestrator
 * (or tests) drive. All state is in-process fixture state — no network, no
 * real metadata provider. Every accepted operation emits an event carrying
 * the caller's correlationId so the decision chain reconstructs from the log.
 */
import { createHash } from "node:crypto";
import { runPlugin, definePlugin, RecordSaves, withRevision, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import {
  PROTOCOL_VERSION,
  validateManifest,
  EventTypes,
  type QualityProfile,
} from "@tantalar/contracts";

const SERIES_CAPABILITY = "dev.tantalar.capability.automation.series";
const PLUGIN_ID = "dev.tantalar.plugin.series";

const manifest = validateManifest({
  id: PLUGIN_ID,
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: [SERIES_CAPABILITY],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
  subscriptions: [],
  entry: { command: "node dist/plugin.js" },
});

export interface EpisodeRecord {
  readonly seriesId: string;
  readonly season: number;
  readonly episode: number;
  /** The search text with the name at the time of the last add or refresh. `present` gives the text with the current name. */
  readonly query: string;
  readonly airDate?: string;
  readonly title?: string;
  readonly externalId?: string;
  readonly overview?: string;
  readonly runtimeMinutes?: number;
  readonly stillPath?: string;
  /**
   * An episode that an administrator matched to a local file, which the
   * provider does not list. It is never wanted, and a metadata refresh keeps it
   * until the provider lists the same key.
   */
  readonly local?: true;
  /**
   * An episode with a file that the provider listed before and no longer lists,
   * which an administrator accepted in a review. It is never wanted, and a
   * metadata refresh keeps it until the provider lists the same key.
   */
  readonly kept?: true;
}

const MAX_LOCAL_TITLE = 300;
/** The highest episode number that the shared key rules accept. */
const MAX_EPISODE = 9999;

/** A canonical single key, such as S00E08 or S09E01, inside the limits of `buildEpisodes`. */
function localEpisode(seriesId: string, name: string, value: unknown): [string, EpisodeRecord] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const match = /^S(\d{2,3})E(\d{2,4})$/.exec(String(input.episodeKey ?? ""));
  if (!match) return null;
  const season = Number(match[1]), episode = Number(match[2]);
  if (season > 200 || episode < 1 || episode > MAX_EPISODE || episodeKey(season, episode) !== input.episodeKey) return null;
  const title = typeof input.title === "string" ? input.title.trim().slice(0, MAX_LOCAL_TITLE) : "";
  return [input.episodeKey as string, {
    seriesId, season, episode, query: `${name} ${input.episodeKey as string}`, ...(title ? { title } : {}), local: true,
  }];
}

/**
 * A new local episode is reported only when the store saved it. When the save
 * fails, the call undoes its own additions: the episodes that are still the
 * records it created, and the acquired keys that it added. Changes that other
 * calls made meanwhile stay.
 */
async function saveLocal(seriesId: string, rec: SeriesState, local: ReadonlyMap<string, EpisodeRecord>,
  created: readonly string[], added: readonly string[]): Promise<void> {
  try {
    await persist(true, seriesId);
  } catch {
    const ours = new Set(created.filter((key) => rec.episodes.get(key) === local.get(key)));
    for (const key of ours) rec.episodes.delete(key);
    for (const key of added) if (ours.has(key) || !created.includes(key)) rec.acquiredEpisodeKeys.delete(key);
    throw new Error("series state could not be saved");
  }
}

/** Season counts come from the provider's episodes. Local episodes never add a season. */
function seasonCountsOf(episodes: Map<string, EpisodeRecord>): Map<number, number> {
  const counts = new Map<number, number>();
  for (const episode of episodes.values()) if (!episode.local) counts.set(episode.season, (counts.get(episode.season) ?? 0) + 1);
  return counts;
}

type SeriesMonitorMode = "all" | "future" | "missing" | "none";

interface SeriesState {
  name: string;
  monitored: boolean;
  profile: QualityProfile;
  seasons: number;
  episodesPerSeason: number;
  monitorMode: SeriesMonitorMode;
  /** The mode before monitoring was turned off. Turning it on again returns to it. */
  modeBeforeOff?: SeriesMonitorMode;
  /** The date on which "future" was chosen. Episodes that aired before it are never wanted. */
  futureFrom?: string;
  /** True after an administrator chose automatic searches for specials (season 0). They stay wanted without it. */
  searchSpecials?: true;
  destinationLibraryId?: string;
  minimumAvailability?: string;
  year?: number;
  /** ISO 3166-1 codes from the provider, such as US and GB. Releases of shows with the same name state one. */
  originCountry?: string[];
  externalId?: string;
  provider?: string;
  overview?: string;
  artworkUrl?: string;
  episodes: Map<string, EpisodeRecord>; // key `S<season>E<episode>`
  acquiredEpisodeKeys: Set<string>;
  manualFields?: string[];
}

/** The day where the server is (`TZ`). Air dates are calendar days, so the UTC day can be one day off in the evening or the morning. */
const today = () => {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
};

/** Choosing "future" again, as a metadata refresh or a settings change does, keeps the first date. */
function setMonitorMode(rec: SeriesState, mode: SeriesMonitorMode): void {
  // The date stays while monitoring is off, for the return to "future".
  if (mode === "all" || mode === "missing") delete rec.futureFrom;
  else if (mode === "future" && rec.monitorMode !== "future") rec.futureFrom = today();
  if (mode !== "none") delete rec.modeBeforeOff;
  else if (rec.monitorMode !== "none") rec.modeBeforeOff = rec.monitorMode;
  rec.monitorMode = mode;
  rec.monitored = mode !== "none";
}

/** Monitoring off and on. On returns to the earlier mode, and "future" returns with its first date. */
function setMonitored(rec: SeriesState, monitored: boolean): void {
  if (monitored === rec.monitored) return;
  const from = rec.futureFrom;
  setMonitorMode(rec, monitored ? rec.modeBeforeOff ?? "all" : "none");
  if (from && rec.monitorMode === "future") rec.futureFrom = from;
}

function defaultProfile(): QualityProfile {
  return { name: "hd", preferredQualities: ["1080p"] };
}

let emitFn:
  | ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>)
  | null = null;

/** Durable storage bridge; null when storage is unavailable. */
let saves: RecordSaves | null = null;

const shows = new Map<string, SeriesState>();
const byExternalId = new Map<string, string>(); // `${provider}\0${externalId}` -> seriesId
/**
 * Removed titles: id -> provider identity, empty for a local title. The files keep the id of a removed title,
 * so only the same title can get this id again.
 */
const removed = new Map<string, string>();
let seq = 0;

function externalKey(provider?: string, externalId?: string): string | null {
  return externalId ? `${provider ?? ""}\0${externalId}` : null;
}

/** The state of the whole show. The list and the title page show the same one. */
function acquisitionState(rec: SeriesState): string {
  if (!rec.monitored) return "unmonitored";
  return rec.episodes.size > 0 && rec.acquiredEpisodeKeys.size >= rec.episodes.size ? "available" : "wanted";
}

/** A monitored episode without a file or an acquired release. */
function isWanted(rec: SeriesState, key: string, ep: EpisodeRecord): boolean {
  // A local episode has its file. It is never wanted, so nothing searches for it.
  // The provider no longer lists a kept episode.
  if (!rec.monitored || ep.local || ep.kept) return false;
  if (rec.monitorMode === "future" && ep.airDate && rec.futureFrom && ep.airDate < rec.futureFrom) return false;
  return !rec.acquiredEpisodeKeys.has(key);
}

/** An episode as callers read it. Searches use the current title. Releases can still use the older name, so it stays readable. */
function present(rec: SeriesState, episodeKey: string, episode: EpisodeRecord) {
  const query = `${rec.name} ${episodeKey}`;
  return { episodeKey, ...episode, query, ...(episode.query !== query ? { providerQuery: episode.query } : {}) };
}

function formatSeries(seriesId: string, rec: SeriesState, episodeKeys?: readonly string[]) {
  let episodes: Array<ReturnType<typeof present>>;
  if (episodeKeys) {
    episodes = [];
    for (const key of episodeKeys) {
      const ep = rec.episodes.get(key);
      if (ep) episodes.push(present(rec, key, ep));
    }
  } else {
    episodes = [...rec.episodes.entries()].map(([episodeKey, episode]) => present(rec, episodeKey, episode));
  }
  return {
    seriesId,
    name: rec.name,
    ...(rec.year !== undefined ? { year: rec.year } : {}),
    ...(rec.originCountry ? { originCountry: rec.originCountry } : {}),
    monitored: rec.monitored,
    profile: rec.profile,
    seasons: rec.seasons,
    episodeCount: rec.episodes.size,
    monitorMode: rec.monitorMode,
    ...(rec.searchSpecials ? { searchSpecials: true } : {}),
    ...(rec.destinationLibraryId ? { destinationLibraryId: rec.destinationLibraryId } : {}),
    ...(rec.minimumAvailability ? { minimumAvailability: rec.minimumAvailability } : {}),
    ...(rec.externalId ? { externalId: rec.externalId } : {}),
    ...(rec.provider ? { provider: rec.provider } : {}),
    ...(rec.overview !== undefined ? { overview: rec.overview } : {}),
    ...(rec.artworkUrl ? { artworkUrl: rec.artworkUrl } : {}),
    acquiredEpisodeKeys: [...rec.acquiredEpisodeKeys],
    acquisitionState: acquisitionState(rec),
    manualFields: rec.manualFields ?? [],
    episodes,
  };
}

/**
 * Save the change of one show in the durable document store. Without its ID,
 * for example after a change of `removed`, save every show. Ordinary writes
 * keep the in-memory answer when the store fails. A `strict` write throws, so
 * its caller can undo a change that must be durable.
 */
async function persist(strict = false, seriesId?: string): Promise<void> {
  if (!saves) {
    if (strict) throw new Error("series storage unavailable");
    return;
  }
  try {
    await saves.save(seriesId);
  } catch (error) {
    if (strict) throw error;
    // Storage failures never lose the in-memory answer; durability resumes
    // on the next mutation once the bridge is healthy again.
  }
}

/** Apply each saved record. A damaged one is left out and logged, so that the next save keeps the others. */
function restoreEach<T>(kind: string, records: readonly T[] | undefined, apply: (record: T) => void, log: PluginContext["log"]): void {
  let damaged = 0;
  for (const record of records ?? []) {
    try { apply(record); } catch { damaged++; }
  }
  if (damaged) log("error", `${damaged} damaged saved ${kind} left out`);
}

function savedShow(id: string, s: SeriesState) {
  return {
    id,
    name: s.name,
    monitored: s.monitored,
    profile: s.profile,
    seasons: s.seasons,
    episodesPerSeason: s.episodesPerSeason,
    monitorMode: s.monitorMode,
    ...(s.modeBeforeOff ? { modeBeforeOff: s.modeBeforeOff } : {}),
    ...(s.futureFrom ? { futureFrom: s.futureFrom } : {}),
    ...(s.searchSpecials ? { searchSpecials: true } : {}),
    ...(s.destinationLibraryId ? { destinationLibraryId: s.destinationLibraryId } : {}),
    ...(s.minimumAvailability ? { minimumAvailability: s.minimumAvailability } : {}),
    ...(s.year !== undefined ? { year: s.year } : {}),
    ...(s.originCountry ? { originCountry: s.originCountry } : {}),
    ...(s.externalId ? { externalId: s.externalId } : {}),
    ...(s.provider ? { provider: s.provider } : {}),
    ...(s.overview !== undefined ? { overview: s.overview } : {}),
    ...(s.artworkUrl ? { artworkUrl: s.artworkUrl } : {}),
    episodes: [...s.episodes.values()],
    acquiredEpisodeKeys: [...s.acquiredEpisodeKeys],
    manualFields: s.manualFields ?? [],
  };
}

/** The nightly refresh seldom changes a show, so compare it with its text from before. */
async function persistChanged(id: string, show: SeriesState, before: string): Promise<void> {
  if (saves?.unsaved || JSON.stringify(savedShow(id, show)) !== before) await persist(false, id);
}

/** Restore from the durable document store at mount (crash/restart recovery). */
async function restore(log: PluginContext["log"]): Promise<void> {
  // A failed read must stop the start: an empty start would replace the saved document at the next save.
  const saved = await saves?.load();
  let undated = false;
  const doc = saved as
    | { shows?: Array<{ id: string; name: string; monitored: boolean; profile: QualityProfile; seasons: number; episodesPerSeason: number; monitorMode?: SeriesMonitorMode; modeBeforeOff?: SeriesMonitorMode; futureFrom?: string; searchSpecials?: true; destinationLibraryId?: string; minimumAvailability?: string; year?: number; originCountry?: string[]; externalId?: string; provider?: string; overview?: string; artworkUrl?: string; episodes?: EpisodeRecord[]; acquiredEpisodeKeys?: string[]; manualFields?: string[] }>; removed?: Array<{ id: string; identity: string }> }
    | undefined;
  restoreEach("removed series", doc?.removed, (item) => removed.set(item.id, item.identity), log);
  restoreEach("series", doc?.shows, (s) => {
    // Older versions saved no date. Start today: an earlier date could download episodes that nobody chose.
    const noDate = s.monitorMode === "future" && !s.futureFrom;
    undated ||= noDate;
    const episodes = new Map<string, EpisodeRecord>();
    if (Array.isArray(s.episodes)) {
      for (const episode of s.episodes) {
        const { local, ...rest } = episode;
        episodes.set(episodeKey(episode.season, episode.episode), local === true ? { ...rest, local: true } : rest);
      }
    } else {
      for (let se = 1; se <= s.seasons; se++) {
        for (let e = 1; e <= s.episodesPerSeason; e++) {
          episodes.set(episodeKey(se, e), {
            seriesId: s.id,
            season: se,
            episode: e,
            query: `${s.name} S${String(se).padStart(2, "0")}E${String(e).padStart(2, "0")}`,
          });
        }
      }
    }
    shows.set(s.id, {
      ...s,
      monitorMode: s.monitorMode ?? (s.monitored ? "all" : "none"),
      ...(noDate ? { futureFrom: today() } : {}),
      episodes,
      acquiredEpisodeKeys: new Set(s.acquiredEpisodeKeys ?? []),
      manualFields: s.manualFields ?? [],
    });
    const extKey = externalKey(s.provider, s.externalId);
    if (extKey) byExternalId.set(extKey, s.id);
  }, log);
  // Save the date now, so a later restart does not move it.
  if (undated) await persist();
}

function episodeKey(season: number, episode: number): string {
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

function buildEpisodes(
  seriesId: string,
  name: string,
  payload: Record<string, unknown>,
  fallbackSeasons: number,
  fallbackEpisodesPerSeason: number,
): Map<string, EpisodeRecord> {
  const episodes = new Map<string, EpisodeRecord>();
  if (Array.isArray(payload.episodes)) {
    for (const value of payload.episodes) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const input = value as Record<string, unknown>;
      const season = Number(input.season);
      const episode = Number(input.episode);
      if (!Number.isInteger(season) || season < 0 || season > 200 || !Number.isInteger(episode) || episode < 1 || episode > MAX_EPISODE) continue;
      episodes.set(episodeKey(season, episode), {
        ...(payload.createOnly === true ? { local: true as const } : {}),
        ...(input.kept === true ? { kept: true as const } : {}),
        seriesId,
        season,
        episode,
        query: `${name} S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`,
        ...(typeof input.title === "string" ? { title: input.title.trim().slice(0, 300) } : {}),
        ...(typeof input.externalId === "string" ? { externalId: input.externalId.slice(0, 200) } : {}),
        ...(typeof input.overview === "string" ? { overview: input.overview.slice(0, 5000) } : {}),
        ...(typeof input.runtimeMinutes === "number" && Number.isInteger(input.runtimeMinutes) && input.runtimeMinutes > 0 && input.runtimeMinutes <= 10_000 ? { runtimeMinutes: input.runtimeMinutes } : {}),
        ...(typeof input.stillPath === "string" && /^\/[A-Za-z0-9_./-]+$/.test(input.stillPath) ? { stillPath: input.stillPath.slice(0, 500) } : {}),
        ...(typeof input.airDate === "string" ? { airDate: input.airDate.slice(0, 10) } : {}),
      });
    }
  }
  if (episodes.size > 0) return episodes;
  for (let season = 1; season <= fallbackSeasons; season += 1) {
    for (let episode = 1; episode <= fallbackEpisodesPerSeason; episode += 1) {
      episodes.set(episodeKey(season, episode), {
        ...(payload.createOnly === true ? { local: true as const } : {}),
        seriesId,
        season,
        episode,
        query: `${name} S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`,
      });
    }
  }
  return episodes;
}

/** Deterministic id from the show name so adds are idempotent by name. */
function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  async mount(ctx) {
    emitFn = async (type, payload, opts) => {
      await ctx.emit(type, payload, opts);
    };
    saves = ctx.storage ? new RecordSaves({
      storage: ctx.storage, key: "state", list: "shows", size: () => shows.size,
      record: id => { const show = shows.get(id); return show ? savedShow(id, show) : null; },
      document: () => ({
        shows: [...shows.entries()].map(([id, show]) => savedShow(id, show)),
        removed: [...removed].map(([id, identity]) => ({ id, identity })),
      }),
    }) : null;
    await restore(ctx.log);
    ctx.log("info", "series mounted");
  },
  unmount(ctx) {
    emitFn = null;
    saves?.stop();
    saves = null;
    ctx.log("info", "series unmounted");
  },
  handlers: {
    [SERIES_CAPABILITY]: withRevision(["list-series", "get-series", "get-series-batch", "wanted", "backlog", "missing-episodes", "upcoming", "search-episode", "conformance-probe"], async (operation, payload) => {
      switch (operation) {
        case "add-series": {
          const name = String(payload.name ?? "").trim();
          if (!name) throw new Error("name required");
          const externalId = String(payload.externalId ?? "").trim();
          const provider = String(payload.provider ?? "").trim();
          const extKey = externalKey(provider, externalId);
          const duplicate = extKey ? byExternalId.get(extKey) : undefined;
          // A name without a Latin letter gives no slug. Such a title gets the provider ID, and a local title gets a hash.
          const stem = slug(name) || (payload.createOnly === true
            ? `local-${createHash("sha256").update(name.normalize("NFC").toLowerCase()).digest("hex").slice(0, 24)}`
            : externalId ? `${slug(provider)}-${slug(externalId)}` : "");
          const namedId = `series-${stem}`;
          const named = shows.get(namedId);
          const identity = extKey ?? "";
          const returned = extKey ? [...removed].find(([, value]) => value === extKey)?.[0] : undefined;
          const taken = named ? externalId && (named.externalId !== externalId || named.provider !== provider)
            : removed.has(namedId) && removed.get(namedId) !== identity;
          const id = duplicate ?? returned ?? (taken
            ? externalId ? `${namedId}-${slug(provider)}-${slug(externalId)}` : `${namedId}-local` : namedId);
          const monitorMode: SeriesMonitorMode = payload.monitorMode === "future" || payload.monitorMode === "missing" || payload.monitorMode === "none"
            ? payload.monitorMode
            : payload.monitored === false
              ? "none"
              : "all";
          const existing = shows.get(id);
          // `createOnly` adds a new title or changes nothing. A local title uses it, so a
          // managed show of the same name keeps its identity, episodes and settings.
          if (existing && payload.createOnly === true) return { seriesId: id, created: false, exists: true };
          // `refresh` changes only provider fields. It never adds a title that was removed, and it keeps the monitoring choice.
          if (!existing && payload.refresh === true) throw new Error(`unknown series ${id}`);
          if (existing) {
            if (externalId && (existing.externalId !== externalId || existing.provider !== provider)) throw new Error("series provider identity conflicts with an existing title");
            const before = JSON.stringify(savedShow(id, existing));
            const prevExtKey = externalKey(existing.provider, existing.externalId);
            const episodes = buildEpisodes(id, name, payload, existing.seasons, existing.episodesPerSeason);
            const seasonCounts = seasonCountsOf(episodes);
            // A local episode stays until the provider lists the same key. Provider metadata always wins.
            // A kept episode stays too, for as long as it has a file.
            for (const [key, episode] of existing.episodes) {
              if ((episode.local || (episode.kept && existing.acquiredEpisodeKeys.has(key))) && !episodes.has(key)) episodes.set(key, episode);
            }
            if (payload.refresh !== true) setMonitorMode(existing, monitorMode);
            Object.assign(existing, {
              name,
              ...(payload.profile && typeof payload.profile === "object" ? { profile: payload.profile as QualityProfile } : {}),
              ...(Array.isArray(payload.episodes) ? {
                episodes,
                seasons: seasonCounts.size,
                episodesPerSeason: Math.max(0, ...seasonCounts.values()),
                acquiredEpisodeKeys: new Set([...existing.acquiredEpisodeKeys].filter((key) => episodes.has(key))),
              } : {}),
              ...(typeof payload.destinationLibraryId === "string" ? { destinationLibraryId: payload.destinationLibraryId } : {}),
              ...(typeof payload.minimumAvailability === "string" ? { minimumAvailability: payload.minimumAvailability } : {}),
              ...(typeof payload.year === "number" ? { year: Math.trunc(payload.year) } : {}),
              ...(Array.isArray(payload.originCountry) ? { originCountry: payload.originCountry.map(String) } : {}),
              ...(externalId ? { externalId } : {}),
              ...(provider ? { provider } : {}),
              ...(typeof payload.overview === "string" ? { overview: payload.overview } : {}),
              ...(typeof payload.artworkUrl === "string" ? { artworkUrl: payload.artworkUrl } : {}),
            });
            const nextExtKey = externalKey(existing.provider, existing.externalId);
            if (prevExtKey && prevExtKey !== nextExtKey) byExternalId.delete(prevExtKey);
            if (nextExtKey) byExternalId.set(nextExtKey, id);
            await persistChanged(id, existing, before);
            return { seriesId: id, created: false };
          }
          seq += 1;
          void seq;
          const seasons = typeof payload.seasons === "number" && payload.seasons > 0 ? Math.floor(payload.seasons) : 1;
          const episodesPerSeason =
            typeof payload.episodesPerSeason === "number" && payload.episodesPerSeason > 0
              ? Math.floor(payload.episodesPerSeason)
              : 1;
          const profile = (payload.profile as QualityProfile | undefined) ?? defaultProfile();
          const monitored = monitorMode !== "none";
          const episodes = buildEpisodes(id, name, payload, seasons, episodesPerSeason);
          const seasonCounts = seasonCountsOf(episodes);
          shows.set(id, {
            name,
            monitored,
            profile,
            seasons: seasonCounts.size,
            episodesPerSeason: Math.max(0, ...seasonCounts.values()),
            monitorMode,
            ...(monitorMode === "future" ? { futureFrom: today() } : {}),
            ...(typeof payload.destinationLibraryId === "string" ? { destinationLibraryId: payload.destinationLibraryId } : {}),
            ...(typeof payload.minimumAvailability === "string" ? { minimumAvailability: payload.minimumAvailability } : {}),
            ...(typeof payload.year === "number" ? { year: Math.trunc(payload.year) } : {}),
            ...(Array.isArray(payload.originCountry) ? { originCountry: payload.originCountry.map(String) } : {}),
            ...(externalId ? { externalId } : {}),
            ...(provider ? { provider } : {}),
            ...(typeof payload.overview === "string" ? { overview: payload.overview } : {}),
            ...(typeof payload.artworkUrl === "string" ? { artworkUrl: payload.artworkUrl } : {}),
            episodes,
            acquiredEpisodeKeys: new Set(),
            manualFields: [],
          });
          if (extKey) byExternalId.set(extKey, id);
          // The files of a removed title belong to it again when the same title returns.
          const again = removed.get(id) === identity;
          const changed = removed.delete(id) ? undefined : id;
          if (payload.createOnly === true) {
            // A create-only add reports success only for a saved title.
            try { await persist(true, changed); }
            catch (error) {
              shows.delete(id);
              if (extKey && byExternalId.get(extKey) === id) byExternalId.delete(extKey);
              if (again) removed.set(id, identity);
              throw error;
            }
          }
          await emitFn?.(EventTypes.SeriesAdded, { seriesId: id, name, seasons: seasonCounts.size, episodeCount: episodes.size, monitored, monitorMode,
            ...(payload.source === "library-scan" ? { source: payload.source } : {}) });
          if (payload.createOnly !== true) await persist(false, changed);
          return { seriesId: id, created: true, ...(again ? { returned: true } : {}) };
        }
        case "list-series": {
          // A scan asks for the show of one provider record. It gets only that show, not the complete list.
          const only = payload.only as { provider?: unknown; externalId?: unknown } | undefined;
          return {
            series: [...shows.entries()]
              .filter(([, rec]) => !only || (rec.provider === only.provider && rec.externalId === only.externalId))
              .map(([seriesId, rec]) => ({
                seriesId,
                name: rec.name,
                monitored: rec.monitored,
                profile: rec.profile,
                seasons: rec.seasons,
                episodeCount: rec.episodes.size,
                monitorMode: rec.monitorMode,
                ...(rec.destinationLibraryId ? { destinationLibraryId: rec.destinationLibraryId } : {}),
                ...(rec.minimumAvailability ? { minimumAvailability: rec.minimumAvailability } : {}),
                ...(rec.year !== undefined ? { year: rec.year } : {}),
                ...(rec.externalId ? { externalId: rec.externalId } : {}),
                ...(rec.provider ? { provider: rec.provider } : {}),
                ...(rec.overview !== undefined ? { overview: rec.overview } : {}),
                ...(rec.artworkUrl ? { artworkUrl: rec.artworkUrl } : {}),
                acquiredEpisodeCount: rec.acquiredEpisodeKeys.size,
                acquisitionState: acquisitionState(rec),
              }))
              .sort((a, b) => a.name.localeCompare(b.name)),
          };
        }
        case "get-series": {
          const seriesId = String(payload.seriesId ?? "");
          const rec = shows.get(seriesId);
          if (!rec) throw new Error(`unknown series ${String(payload.seriesId)}`);
          return formatSeries(seriesId, rec);
        }
        case "get-series-batch": {
          const ids = Array.isArray(payload.seriesIds) ? payload.seriesIds : [];
          const enrichOnly = payload.enrichOnly === true;
          const includeEpisodes = payload.includeEpisodes !== false;
          const episodeKeysMap = payload.episodeKeys && typeof payload.episodeKeys === "object" && !Array.isArray(payload.episodeKeys)
            ? payload.episodeKeys as Record<string, unknown>
            : null;
          const out: Record<string, Record<string, unknown>> = {};
          for (const rawId of ids) {
            const id = String(rawId ?? "");
            const rec = shows.get(id);
            if (!rec) continue;
            const rawKeys = episodeKeysMap ? episodeKeysMap[id] : undefined;
            const keys = Array.isArray(rawKeys) ? rawKeys.map(String) : undefined;
            if (enrichOnly) {
              let episodes: Array<Record<string, unknown>> = [];
              if (includeEpisodes) {
                if (keys) {
                  for (const key of keys) {
                    const ep = rec.episodes.get(key);
                    if (ep) episodes.push(present(rec, key, ep));
                  }
                } else {
                  episodes = [...rec.episodes.entries()].map(([episodeKey, episode]) => present(rec, episodeKey, episode));
                }
              } else {
                // Keep stillPath-only stubs when episode details are omitted so series cards retain episode-still backdrops.
                const sourceKeys = keys ?? [...rec.episodes.keys()];
                for (const key of sourceKeys) {
                  const ep = rec.episodes.get(key);
                  if (ep?.stillPath) episodes.push({ episodeKey: key, stillPath: ep.stillPath });
                }
              }
              out[id] = {
                seriesId: id,
                name: rec.name,
                ...(rec.year !== undefined ? { year: rec.year } : {}),
                ...(rec.externalId ? { externalId: rec.externalId } : {}),
                ...(rec.provider ? { provider: rec.provider } : {}),
                ...(rec.overview !== undefined ? { overview: rec.overview } : {}),
                ...(rec.artworkUrl ? { artworkUrl: rec.artworkUrl } : {}),
                manualFields: rec.manualFields ?? [],
                ...(episodes.length > 0 ? { episodes } : {}),
              };
            } else {
              out[id] = formatSeries(id, rec, includeEpisodes ? keys : []);
            }
          }
          return { series: out };
        }
        case "set-monitoring": {
          const rec = shows.get(String(payload.seriesId ?? ""));
          if (!rec) throw new Error(`unknown series ${String(payload.seriesId)}`);
          setMonitored(rec, Boolean(payload.monitored));
          await emitFn?.(EventTypes.SeriesMonitoringChanged, {
            seriesId: String(payload.seriesId),
            monitored: rec.monitored,
          });
          await persist(false, String(payload.seriesId));
          return { seriesId: String(payload.seriesId), monitored: rec.monitored };
        }
        case "set-monitor-mode": {
          const seriesId = String(payload.seriesId ?? "");
          const rec = shows.get(seriesId);
          if (!rec) throw new Error(`unknown series ${seriesId}`);
          const mode = payload.monitorMode;
          if (mode !== "all" && mode !== "future" && mode !== "missing" && mode !== "none") throw new Error("invalid monitorMode");
          setMonitorMode(rec, mode);
          await emitFn?.(EventTypes.SeriesMonitoringChanged, { seriesId, monitored: rec.monitored, monitorMode: mode });
          await persist(false, seriesId);
          return { seriesId, monitored: rec.monitored, monitorMode: mode };
        }
        case "update-series": {
          const seriesId = String(payload.seriesId ?? "");
          const rec = shows.get(seriesId);
          if (!rec) throw new Error(`unknown series ${seriesId}`);
          const before = JSON.stringify(savedShow(seriesId, rec));
          if (payload.name !== undefined) {
            const name = String(payload.name).trim();
            if (!name) throw new Error("name required");
            rec.name = name;
          }
          if (typeof payload.year === "number") rec.year = Math.trunc(payload.year);
          if (payload.overview === null) delete rec.overview;
          else if (typeof payload.overview === "string") rec.overview = payload.overview;
          if (payload.artworkUrl === null) delete rec.artworkUrl;
          else if (typeof payload.artworkUrl === "string") rec.artworkUrl = payload.artworkUrl;
          if (typeof payload.destinationLibraryId === "string") rec.destinationLibraryId = payload.destinationLibraryId;
          if (typeof payload.minimumAvailability === "string") rec.minimumAvailability = payload.minimumAvailability;
          if (payload.profile && typeof payload.profile === "object") rec.profile = payload.profile as QualityProfile;
          const mode = payload.monitorMode;
          if (mode === "all" || mode === "future" || mode === "missing" || mode === "none") setMonitorMode(rec, mode);
          // Without a mode, `monitored` works as in `set-monitoring`. A series that is monitored already keeps its mode.
          else if (typeof payload.monitored === "boolean") setMonitored(rec, payload.monitored);
          if (payload.searchSpecials === true) rec.searchSpecials = true;
          else if (payload.searchSpecials === false) delete rec.searchSpecials;
          if (Array.isArray(payload.manualFields)) {
            rec.manualFields = [...new Set(payload.manualFields.map(String).filter((field) => ["title", "year", "overview", "artworkUrl"].includes(field)))];
          }
          await persistChanged(seriesId, rec, before);
          return { seriesId, updated: true };
        }
        case "delete-series": {
          const seriesId = String(payload.seriesId ?? "");
          const existing = shows.get(seriesId);
          const deleted = shows.delete(seriesId);
          if (deleted) {
            const extKey = existing ? externalKey(existing.provider, existing.externalId) : null;
            if (extKey && byExternalId.get(extKey) === seriesId) byExternalId.delete(extKey);
            removed.set(seriesId, extKey ?? "");
            await persist();
          }
          return { seriesId, deleted };
        }
        case "wanted": {
          // Monitored episodes without an acquired release; the caller may
          // pass `acquiredKeys` (episode keys already grabbed/imported).
          const acquired = new Set(Array.isArray(payload.acquiredKeys) ? (payload.acquiredKeys as unknown[]).map(String) : []);
          const out: Array<{ seriesId: string; episodeKey: string; query: string; airDate: string | null; minimumAvailability?: string; searchSpecials?: true }> = [];
          for (const [seriesId, rec] of shows) {
            for (const [key, ep] of rec.episodes) {
              if (isWanted(rec, key, ep) && !acquired.has(`${seriesId}:${key}`)) {
                out.push({ seriesId, episodeKey: key, query: `${rec.name} ${key}`, airDate: ep.airDate ?? null,
                  ...(rec.minimumAvailability ? { minimumAvailability: rec.minimumAvailability } : {}),
                  ...(rec.searchSpecials ? { searchSpecials: true } : {}) });
              }
            }
          }
          return { wanted: out };
        }
        case "backlog": {
          // Series with at least `minimum` wanted episodes that aired. Only the counts leave this process.
          const minimum = Math.max(1, Number(payload.minimum) || 1);
          const day = today();
          const out: Array<{ seriesId: string; name: string; missing: number; monitorMode: SeriesMonitorMode }> = [];
          for (const [seriesId, rec] of shows) {
            let missing = 0;
            for (const [key, ep] of rec.episodes) if (ep.airDate && ep.airDate.slice(0, 10) <= day && isWanted(rec, key, ep)) missing++;
            if (missing >= minimum) out.push({ seriesId, name: rec.name, missing, monitorMode: rec.monitorMode });
          }
          return { series: out.sort((a, b) => b.missing - a.missing || a.name.localeCompare(b.name)) };
        }
        case "missing-episodes": {
          // Which episodes of each asked series have no file, monitored or not. The caller names the episodes that its files hold.
          const held = payload.held && typeof payload.held === "object" && !Array.isArray(payload.held) ? payload.held as Record<string, unknown> : {};
          const day = today();
          const out: Record<string, { aired: number; episodes: number; specials: number; undated: number }> = {};
          for (const [seriesId, keys] of Object.entries(held)) {
            const rec = shows.get(seriesId);
            if (!rec) continue;
            const files = new Set(Array.isArray(keys) ? keys : []);
            const counts = { aired: 0, episodes: 0, specials: 0, undated: 0 };
            for (const [key, ep] of rec.episodes) {
              // A local episode is its own file, and the provider no longer lists a kept one.
              if (ep.local || ep.kept) continue;
              const date = ep.airDate;
              const dated = date && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
              const aired = dated && date <= day;
              if (aired) counts.aired++;
              if (files.has(key)) continue;
              // Without an air date, nobody knows if the episode can have a file yet. Many specials never get a date.
              if (!dated) { if (ep.season !== 0) counts.undated++; }
              else if (aired) counts[ep.season === 0 ? "specials" : "episodes"]++;
            }
            out[seriesId] = counts;
          }
          return { series: out };
        }
        case "upcoming": {
          // Dated episodes of monitored shows from the day `from` on.
          const from = String(payload.from ?? today());
          const out: Array<{ seriesId: string; name: string; episodeKey: string; title?: string; airDate: string; destinationLibraryId?: string }> = [];
          for (const [seriesId, rec] of shows) {
            if (!rec.monitored) continue;
            for (const [key, ep] of rec.episodes) {
              if (ep.local || !ep.airDate || !/^\d{4}-\d{2}-\d{2}$/.test(ep.airDate) || ep.airDate < from) continue;
              out.push({ seriesId, name: rec.name, episodeKey: key, airDate: ep.airDate, ...(ep.title ? { title: ep.title } : {}),
                ...(rec.destinationLibraryId ? { destinationLibraryId: rec.destinationLibraryId } : {}) });
            }
          }
          return { episodes: out };
        }
        case "search-episode": {
          // Record that a search fired for one episode (event-traced scan).
          const seriesId = String(payload.seriesId ?? "");
          const key = String(payload.episodeKey ?? "");
          const rec = shows.get(seriesId);
          if (!rec) throw new Error(`unknown series ${seriesId}`);
          if (!rec.episodes.has(key)) throw new Error(`unknown episode ${key}`);
          const query = `${rec.name} ${key}`;
          await emitFn?.(
            EventTypes.SeriesEpisodeSearched,
            { seriesId, episodeKey: key, query },
            typeof payload.correlationId === "string" ? { correlationId: payload.correlationId } : undefined,
          );
          return { searched: true, query };
        }
        case "mark-acquired": {
          const seriesId = String(payload.seriesId ?? "");
          const key = String(payload.episodeKey ?? "");
          const rec = shows.get(seriesId);
          if (!rec) throw new Error(`unknown series ${seriesId}`);
          // An administrator's manual match can name episodes that the provider does not list.
          // Each one becomes a local episode, unless the series already has the key.
          const local = new Map<string, EpisodeRecord>();
          for (const value of Array.isArray(payload.localEpisodes) ? payload.localEpisodes : []) {
            const entry = localEpisode(seriesId, rec.name, value);
            if (entry && !rec.episodes.has(entry[0])) local.set(entry[0], entry[1]);
          }
          const known = (episode: string) => rec.episodes.has(episode) || local.has(episode);
          // A file with several episodes marks all of them or, when one is unknown, none.
          if (Array.isArray(payload.episodeKeys)) {
            const keys = [...new Set(payload.episodeKeys.map(String))];
            if (keys.length === 0) throw new Error("episodeKeys required");
            const unknown = keys.find((episode) => !known(episode));
            if (unknown !== undefined) throw new Error(`unknown episode ${unknown}`);
            const created = keys.filter((episode) => local.has(episode));
            for (const episode of created) rec.episodes.set(episode, local.get(episode)!);
            const added = keys.filter((episode) => !rec.acquiredEpisodeKeys.has(episode));
            for (const episode of added) rec.acquiredEpisodeKeys.add(episode);
            if (created.length) await saveLocal(seriesId, rec, local, created, added);
            // `durable`: the caller writes the matches of these files only after they are saved here.
            else if (added.length || (payload.durable === true && saves?.unsaved)) await persist(payload.durable === true, seriesId);
            return { marked: added.length > 0, seriesId, episodeKeys: keys };
          }
          if (!known(key)) throw new Error(`unknown episode ${key}`);
          const created = local.has(key);
          if (created) rec.episodes.set(key, local.get(key)!);
          const marked = !rec.acquiredEpisodeKeys.has(key);
          rec.acquiredEpisodeKeys.add(key);
          if (created) await saveLocal(seriesId, rec, local, [key], marked ? [key] : []);
          else if (marked) await persist(false, seriesId);
          return { marked, seriesId, episodeKey: key };
        }
        case "release-acquired": {
          // The last files of these episodes are gone, so the episodes of a monitored series are wanted again.
          const rec = shows.get(String(payload.seriesId ?? ""));
          const keys = Array.isArray(payload.episodeKeys) ? payload.episodeKeys.map(String) : [];
          const released = rec ? keys.filter((key) => rec.acquiredEpisodeKeys.delete(key)) : [];
          if (released.length) await persist(false, String(payload.seriesId));
          return { released: released.length > 0 };
        }
        case "conformance-probe":
          return { ok: true };
        default:
          throw new Error(`unknown operation ${operation}`);
      }
    }),
  },
});

runPlugin(plugin);
