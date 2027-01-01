/**
 * Movies automation plugin.
 *
 * Provides `dev.tantalar.capability.automation.movies`: monitored movies
 * with per-movie quality profiles and a minimum quality-upgrade bar.
 * The orchestrator (or tests) drive `scan`: for every monitored, unacquired
 * movie the plugin reports the query to run; when a qualifying release was
 * grabbed the caller records it via `mark-acquired`, which emits
 * `movie.acquired`. All state is in-process fixture state. Every accepted
 * operation is event-traced with the caller's correlationId.
 */
import { createHash } from "node:crypto";
import { runPlugin, definePlugin, RecordSaves, withRevision, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import {
  PROTOCOL_VERSION,
  validateManifest,
  EventTypes,
  type QualityProfile,
} from "@tantalar/contracts";

const MOVIES_CAPABILITY = "dev.tantalar.capability.automation.movies";
const PLUGIN_ID = "dev.tantalar.plugin.movies";

const manifest = validateManifest({
  id: PLUGIN_ID,
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: [MOVIES_CAPABILITY],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
  subscriptions: [],
  entry: { command: "node dist/plugin.js" },
});

interface MovieState {
  title: string;
  year?: number;
  monitored: boolean;
  profile: QualityProfile;
  wantedVersionProfileIds?: string[];
  externalId?: string;
  provider?: string;
  overview?: string;
  artworkUrl?: string;
  availableAt?: string;
  destinationLibraryId?: string;
  minimumAvailability?: string;
  manualFields?: string[];
  /** Release guid of the currently held copy, if any. */
  acquiredGuid: string | null;
  versionAcquisitions?: Record<string, { acquiredGuid: string | null }>;
}

let emitFn:
  | ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>)
  | null = null;

const movies = new Map<string, MovieState>(); // movieId -> state
const byExternalId = new Map<string, string>(); // `${provider}\0${externalId}` -> movieId
/**
 * Removed titles: id -> provider identity, empty for a local title. The files keep the id of a removed title,
 * so only the same title can get this id again.
 */
const removed = new Map<string, string>();

function externalKey(provider?: string, externalId?: string): string | null {
  return externalId ? `${provider ?? ""}\0${externalId}` : null;
}

function formatMovie(movieId: string, rec: MovieState) {
  return {
    movieId,
    title: rec.title,
    year: rec.year,
    monitored: rec.monitored,
    profile: rec.profile,
    wantedVersionProfileIds: rec.wantedVersionProfileIds ?? ["default"],
    ...(rec.externalId ? { externalId: rec.externalId } : {}),
    ...(rec.provider ? { provider: rec.provider } : {}),
    ...(rec.overview !== undefined ? { overview: rec.overview } : {}),
    ...(rec.artworkUrl ? { artworkUrl: rec.artworkUrl } : {}),
    ...(rec.availableAt ? { availableAt: rec.availableAt } : {}),
    ...(rec.destinationLibraryId ? { destinationLibraryId: rec.destinationLibraryId } : {}),
    ...(rec.minimumAvailability ? { minimumAvailability: rec.minimumAvailability } : {}),
    manualFields: rec.manualFields ?? [],
    acquiredGuid: rec.acquiredGuid,
    versionAcquisitions: versionAcquisitions(rec),
    acquisitionState: acquisitionState(rec),
    // The default version has or had a file: a release keeps its entry without a guid.
    ...(rec.acquiredGuid || rec.versionAcquisitions?.default ? { hadFile: true } : {}),
  };
}

/** Durable storage bridge; null when storage is unavailable. */
let saves: RecordSaves | null = null;

/** Save the change of one movie. Without its ID, for example after a change of `removed`, save every movie. */
async function persist(required = false, movieId?: string): Promise<void> {
  try {
    await saves?.save(movieId);
  } catch (error) {
    if (required) throw error;
    /* durability resumes on the next mutation */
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

async function restore(log: PluginContext["log"]): Promise<void> {
  // A failed read must stop the start: an empty start would replace the saved document at the next save.
  const saved = await saves?.load();
  const doc = saved as { movies?: Array<{ id: string } & MovieState>; removed?: Array<{ id: string; identity: string }> } | undefined;
  restoreEach("removed films", doc?.removed, (item) => removed.set(item.id, item.identity), log);
  restoreEach("films", doc?.movies, (m) => {
    const extKey = externalKey(m.provider, m.externalId);
    movies.set(m.id, { ...m });
    if (extKey) byExternalId.set(extKey, m.id);
  }, log);
}

function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function acquiredGuid(rec: MovieState, versionId: string): string | null {
  return rec.versionAcquisitions?.[versionId]?.acquiredGuid ?? (versionId === "default" ? rec.acquiredGuid : null);
}
function versionAcquisitions(rec: MovieState) {
  return Object.fromEntries((rec.wantedVersionProfileIds ?? ["default"]).map(versionId => [versionId, {
    acquiredGuid: acquiredGuid(rec, versionId),
    acquisitionState: acquiredGuid(rec, versionId) ? "available" : rec.monitored ? "wanted" : "unmonitored",
  }]));
}

/** The state of the whole title. The list and the title page show the same one. */
function acquisitionState(rec: MovieState): string {
  return Object.values(versionAcquisitions(rec)).every(state => state.acquiredGuid) ? "available" : rec.monitored ? "wanted" : "unmonitored";
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  async mount(ctx) {
    emitFn = async (type, payload, opts) => {
      await ctx.emit(type, payload, opts);
    };
    saves = ctx.storage ? new RecordSaves({
      storage: ctx.storage, key: "state", list: "movies", size: () => movies.size,
      record: id => { const movie = movies.get(id); return movie ? { id, ...movie } : null; },
      document: () => ({ movies: [...movies.entries()].map(([id, m]) => ({ id, ...m })),
        removed: [...removed].map(([id, identity]) => ({ id, identity })) }),
    }) : null;
    await restore(ctx.log);
    ctx.log("info", "movies mounted");
  },
  unmount(ctx) {
    emitFn = null;
    saves?.stop();
    saves = null;
    ctx.log("info", "movies unmounted");
  },
  handlers: {
    [MOVIES_CAPABILITY]: withRevision(["list-movies", "get-movie", "get-movies", "scan", "publish-acquired", "conformance-probe"], async (operation, payload) => {
      switch (operation) {
        case "add-movie": {
          const title = String(payload.title ?? "").trim();
          if (!title) throw new Error("title required");
          const externalId = String(payload.externalId ?? "").trim();
          const provider = String(payload.provider ?? "").trim();
          const extKey = externalKey(provider, externalId);
          const duplicate = extKey ? byExternalId.get(extKey) : undefined;
          // A manual search can return several different films with the same title and year.
          // A local title has no provider ID to distinguish names that have no Latin slug.
          const stem = slug(title) || (payload.createOnly === true
            ? `local-${createHash("sha256").update(title.normalize("NFC").toLowerCase()).digest("hex").slice(0, 24)}` : "");
          const namedId = `movie-${stem}-${String(payload.year ?? 0)}`;
          const identity = extKey ?? "";
          const returned = extKey ? [...removed].find(([, value]) => value === extKey)?.[0] : undefined;
          const taken = movies.has(namedId) ? extKey : removed.has(namedId) && removed.get(namedId) !== identity;
          const id = duplicate ?? returned ?? (taken
            ? extKey ? `${namedId}-${slug(provider)}-${slug(externalId)}` : `${namedId}-local` : namedId);
          const existing = movies.get(id);
          // `createOnly` adds a new title or changes nothing, so a local title never changes a managed movie.
          if (existing && payload.createOnly === true) return { movieId: id, created: false, exists: true };
          if (existing) {
            const prevExtKey = externalKey(existing.provider, existing.externalId);
            if (extKey && extKey !== prevExtKey) throw new Error("movie provider identity conflicts with an existing title");
            Object.assign(existing, {
              monitored: payload.monitored !== false,
              ...(Array.isArray(payload.wantedVersionProfileIds) ? { wantedVersionProfileIds: payload.wantedVersionProfileIds.map(String) } : {}),
              ...(payload.profile && typeof payload.profile === "object" ? { profile: payload.profile as QualityProfile } : {}),
              ...(typeof payload.destinationLibraryId === "string" ? { destinationLibraryId: payload.destinationLibraryId } : {}),
              ...(typeof payload.minimumAvailability === "string" ? { minimumAvailability: payload.minimumAvailability } : {}),
              ...(externalId ? { externalId } : {}),
              ...(provider ? { provider } : {}),
              ...(typeof payload.overview === "string" ? { overview: payload.overview } : {}),
              ...(typeof payload.artworkUrl === "string" ? { artworkUrl: payload.artworkUrl } : {}),
              ...(typeof payload.availableAt === "string" ? { availableAt: payload.availableAt } : {}),
            });
            const nextExtKey = externalKey(existing.provider, existing.externalId);
            if (prevExtKey && prevExtKey !== nextExtKey) byExternalId.delete(prevExtKey);
            if (nextExtKey) byExternalId.set(nextExtKey, id);
            await persist(false, id);
            return { movieId: id, created: false };
          }
          const monitored = payload.monitored !== false;
          const created: MovieState = {
            title,
            ...(typeof payload.year === "number" ? { year: payload.year } : {}),
            monitored,
            wantedVersionProfileIds: Array.isArray(payload.wantedVersionProfileIds) ? payload.wantedVersionProfileIds.map(String) : ["default"],
            profile:
              (payload.profile as QualityProfile | undefined) ?? { name: "uhd", preferredQualities: ["2160p", "1080p"] },
            ...(externalId ? { externalId } : {}),
            ...(provider ? { provider } : {}),
            ...(typeof payload.overview === "string" ? { overview: payload.overview } : {}),
            ...(typeof payload.artworkUrl === "string" ? { artworkUrl: payload.artworkUrl } : {}),
            ...(typeof payload.availableAt === "string" ? { availableAt: payload.availableAt } : {}),
            ...(typeof payload.destinationLibraryId === "string" ? { destinationLibraryId: payload.destinationLibraryId } : {}),
            ...(typeof payload.minimumAvailability === "string" ? { minimumAvailability: payload.minimumAvailability } : {}),
            manualFields: [],
            acquiredGuid: null,
          };
          movies.set(id, created);
          if (extKey) byExternalId.set(extKey, id);
          // The files of a removed title belong to it again when the same title returns.
          const again = removed.get(id) === identity;
          const changed = removed.delete(id) ? undefined : id;
          if (payload.createOnly === true) {
            // A create-only add reports success only for a saved title.
            try { await persist(true, changed); }
            catch (error) {
              movies.delete(id);
              if (extKey && byExternalId.get(extKey) === id) byExternalId.delete(extKey);
              if (again) removed.set(id, identity);
              throw error;
            }
          }
          await emitFn?.(EventTypes.MovieAdded, { movieId: id, title, monitored, ...(payload.source === "library-scan" ? { source: payload.source } : {}) });
          if (payload.createOnly !== true) await persist(false, changed);
          return { movieId: id, created: true, ...(again ? { returned: true } : {}) };
        }
        case "list-movies": {
          // A scan asks for the title of one provider record. It gets only that title, not the complete list.
          const only = payload.only as { provider?: unknown; externalId?: unknown } | undefined;
          // The upcoming releases use only monitored titles with a date from this day on.
          const from = typeof payload.availableFrom === "string" ? payload.availableFrom : "";
          return {
            movies: [...movies.entries()]
              .filter(([, rec]) => !only || (rec.provider === only.provider && rec.externalId === only.externalId))
              .filter(([, rec]) => !from || (rec.monitored && (rec.availableAt ?? "") >= from))
              .map(([movieId, rec]) => ({
                movieId,
                ...rec,
                wantedVersionProfileIds: rec.wantedVersionProfileIds ?? ["default"],
                versionAcquisitions: versionAcquisitions(rec),
                acquisitionState: acquisitionState(rec),
              }))
              .sort((a, b) => a.title.localeCompare(b.title)),
          };
        }
        case "get-movie": {
          const movieId = String(payload.movieId ?? "");
          const rec = movies.get(movieId);
          if (!rec) throw new Error(`unknown movie ${String(payload.movieId)}`);
          return formatMovie(movieId, rec);
        }
        case "get-movies": {
          const ids = Array.isArray(payload.movieIds) ? payload.movieIds : [];
          const enrichOnly = payload.enrichOnly === true;
          const out: Record<string, Record<string, unknown>> = {};
          for (const rawId of ids) {
            const id = String(rawId ?? "");
            const rec = movies.get(id);
            if (!rec) continue;
            out[id] = enrichOnly
              ? {
                  movieId: id,
                  title: rec.title,
                  year: rec.year,
                  ...(rec.externalId ? { externalId: rec.externalId } : {}),
                  ...(rec.provider ? { provider: rec.provider } : {}),
                  ...(rec.overview !== undefined ? { overview: rec.overview } : {}),
                  ...(rec.artworkUrl ? { artworkUrl: rec.artworkUrl } : {}),
                  manualFields: rec.manualFields ?? [],
                }
              : formatMovie(id, rec);
          }
          return { movies: out };
        }
        case "set-monitoring": {
          const rec = movies.get(String(payload.movieId ?? ""));
          if (!rec) throw new Error(`unknown movie ${String(payload.movieId)}`);
          rec.monitored = Boolean(payload.monitored);
          await emitFn?.(EventTypes.MovieMonitoringChanged, {
            movieId: String(payload.movieId),
            monitored: rec.monitored,
          });
          await persist(false, String(payload.movieId));
          return { movieId: String(payload.movieId), monitored: rec.monitored };
        }
        case "update-movie": {
          const movieId = String(payload.movieId ?? "");
          const rec = movies.get(movieId);
          if (!rec) throw new Error(`unknown movie ${movieId}`);
          const before = JSON.stringify(rec);
          if (payload.title !== undefined) {
            const title = String(payload.title).trim();
            if (!title) throw new Error("title required");
            rec.title = title;
          }
          if (typeof payload.year === "number") rec.year = Math.trunc(payload.year);
          if (payload.overview === null) delete rec.overview;
          else if (typeof payload.overview === "string") rec.overview = payload.overview;
          if (payload.artworkUrl === null) delete rec.artworkUrl;
          else if (typeof payload.artworkUrl === "string") rec.artworkUrl = payload.artworkUrl;
          if (payload.availableAt === null) delete rec.availableAt;
          else if (typeof payload.availableAt === "string") rec.availableAt = payload.availableAt;
          if (typeof payload.destinationLibraryId === "string") rec.destinationLibraryId = payload.destinationLibraryId;
          if (typeof payload.minimumAvailability === "string") rec.minimumAvailability = payload.minimumAvailability;
          if (payload.profile && typeof payload.profile === "object") rec.profile = payload.profile as QualityProfile;
          if (Array.isArray(payload.wantedVersionProfileIds)) rec.wantedVersionProfileIds = payload.wantedVersionProfileIds.map(String);
          if (typeof payload.monitored === "boolean") rec.monitored = payload.monitored;
          if (Array.isArray(payload.manualFields)) {
            rec.manualFields = [...new Set(payload.manualFields.map(String).filter((field) => ["title", "year", "overview", "artworkUrl"].includes(field)))];
          }
          // The nightly refresh seldom changes a movie.
          if (saves?.unsaved || JSON.stringify(rec) !== before) await persist(false, movieId);
          return { movieId, updated: true };
        }
        case "delete-movie": {
          const movieId = String(payload.movieId ?? "");
          const existing = movies.get(movieId);
          const deleted = movies.delete(movieId);
          if (deleted) {
            const extKey = existing ? externalKey(existing.provider, existing.externalId) : null;
            if (extKey && byExternalId.get(extKey) === movieId) byExternalId.delete(extKey);
            removed.set(movieId, extKey ?? "");
            await persist();
          }
          return { movieId, deleted };
        }
        case "scan": {
          // One scan pass over all monitored movies without a copy.
          const out: Array<{ movieId: string; versionId: string; query: string; profile: QualityProfile; availableAt?: string; minimumAvailability?: string }> = [];
          for (const [movieId, rec] of movies) {
            for (const versionId of rec.wantedVersionProfileIds ?? ["default"]) {
              if (rec.monitored && !acquiredGuid(rec, versionId)) {
                out.push({ movieId, versionId, query: `${rec.title} ${rec.year ?? ""}`.trim(), profile: rec.profile,
                  ...(rec.availableAt ? { availableAt: rec.availableAt } : {}),
                  ...(rec.minimumAvailability ? { minimumAvailability: rec.minimumAvailability } : {}) });
              }
            }
          }
          await emitFn?.(
            EventTypes.MovieScanCompleted,
            { scannedMovies: out.length },
            typeof payload.correlationId === "string" ? { correlationId: payload.correlationId } : undefined,
          );
          return { wanted: out };
        }
        case "restore-acquisitions": {
          const movieId = String(payload.movieId ?? "");
          const rec = movies.get(movieId);
          if (!rec) throw new Error(`unknown movie ${movieId}`);
          const versionId = String(payload.versionId ?? "");
          if (!versionId || versionId === "default") throw new Error("A move requires a named target version");
          const restored = { ...rec, versionAcquisitions: { ...rec.versionAcquisitions } };
          if (acquiredGuid(rec, "default") === payload.expectedDefaultGuid) {
            restored.acquiredGuid = typeof payload.defaultGuid === "string" ? payload.defaultGuid : null;
            restored.versionAcquisitions.default = { acquiredGuid: restored.acquiredGuid };
          }
          if (acquiredGuid(rec, versionId) === payload.expectedTargetGuid) {
            restored.versionAcquisitions[versionId] = { acquiredGuid: typeof payload.targetGuid === "string" ? payload.targetGuid : null };
          }
          movies.set(movieId, restored);
          try { await persist(true, movieId); }
          catch (error) { movies.set(movieId, rec); throw error; }
          return { restored: true };
        }
        case "replace-acquired": {
          // A reviewed duplicate choice names a new primary file. Compare-and-set, durable, and no acquisition event:
          // nothing new was acquired. Other versions stay as they are.
          const movieId = String(payload.movieId ?? ""), versionId = String(payload.versionId ?? "default"), guid = String(payload.guid ?? "");
          const rec = movies.get(movieId);
          if (!rec) throw new Error(`unknown movie ${movieId}`);
          if (!guid.startsWith("file:")) throw new Error("A primary file requires a file guid.");
          if (acquiredGuid(rec, versionId) !== payload.expectedGuid) throw new Error("The primary file changed before the replacement.");
          const next = { ...rec, versionAcquisitions: { ...rec.versionAcquisitions, [versionId]: { acquiredGuid: guid } } };
          if (versionId === "default") next.acquiredGuid = guid;
          movies.set(movieId, next);
          try { await persist(true, movieId); }
          catch (error) { movies.set(movieId, rec); throw error; }
          return { replaced: true };
        }
        case "publish-acquired": {
          const movieId = String(payload.movieId ?? ""), versionId = String(payload.versionId ?? ""), guid = String(payload.guid ?? "");
          const rec = movies.get(movieId);
          if (!rec || acquiredGuid(rec, versionId) !== guid) throw new Error("The acquired marker changed before publication.");
          await emitFn?.(EventTypes.MovieAcquired, { movieId, versionId, guid, upgrade: payload.upgrade === true });
          return { published: true };
        }
        case "move-acquired":
        case "mark-acquired": {
          const movieId = String(payload.movieId ?? "");
          const guid = String(payload.guid ?? "");
          const rec = movies.get(movieId);
          if (!rec) throw new Error(`unknown movie ${movieId}`);
          const versionId = String(payload.versionId ?? "default");
          const moving = operation === "move-acquired";
          if (moving && versionId === "default") throw new Error("A move requires a named target version");
          if (!moving && acquiredGuid(rec, versionId) === guid) return { acquired: false };
          const upgrade = acquiredGuid(rec, versionId) !== null;
          const previous = moving ? { ...rec, versionAcquisitions: rec.versionAcquisitions ? { ...rec.versionAcquisitions } : undefined } : undefined;
          rec.versionAcquisitions ??= {};
          if (moving && acquiredGuid(rec, "default") === payload.expectedDefaultGuid) {
            rec.acquiredGuid = typeof payload.remainingDefaultGuid === "string" ? payload.remainingDefaultGuid : null;
            rec.versionAcquisitions.default = { acquiredGuid: rec.acquiredGuid };
          }
          rec.versionAcquisitions[versionId] = { acquiredGuid: guid };
          if (versionId === "default") rec.acquiredGuid = guid;
          try {
            if (!moving) await emitFn?.(EventTypes.MovieAcquired, { movieId, versionId, guid, upgrade });
            await persist(moving, movieId);
          } catch (error) {
            if (previous) movies.set(movieId, previous);
            throw error;
          }
          return { acquired: true, upgrade };
        }
        case "release-acquired": {
          // The last file of this version is gone, so a monitored movie is wanted again.
          const rec = movies.get(String(payload.movieId ?? "")), versionId = String(payload.versionId ?? "default");
          if (!rec || acquiredGuid(rec, versionId) === null) return { released: false };
          rec.versionAcquisitions = { ...rec.versionAcquisitions, [versionId]: { acquiredGuid: null } };
          if (versionId === "default") rec.acquiredGuid = null;
          await persist(false, String(payload.movieId));
          return { released: true };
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
