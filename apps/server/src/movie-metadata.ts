import { createHash } from "node:crypto";
import { parseEpisodeItemKey, type EpisodeMetadata, type MediaCastMember, type MediaMetadataSnapshot } from "@tantalar/contracts";
import type { ServiceContainer } from "./container.js";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { VersionProfiles } from "./version-profiles.js";
import { customArtworkVersion, ManagedArtworkStore, versionedArtworkUrl, type ArtworkVariant } from "./managed-artwork.js";

/**
 * Catalog quality for the given files. A small page reads only its own rows;
 * a full browse keeps one table read instead of thousands of bound values.
 */
export async function catalogQuality(db: Kysely<Db>, fileIds: readonly string[]): Promise<Array<{ fileId: string; quality: string }>> {
  if (fileIds.length === 0) return [];
  const query = db.selectFrom("media_catalog").select(["fileId", "quality"]);
  return fileIds.length <= 500 ? query.where("fileId", "in", [...fileIds]).execute() : query.execute();
}

/** The images of a title. An administrator can replace the poster and the backdrop, not the logo. */
export type LibraryArtworkVariant = ArtworkVariant | "logo";

/** An image with its tag, or only the tag when the browser already holds that image. */
export type TaggedImage = { body: Buffer; contentType: string; etag: string } | { body?: undefined; etag: string };

const imageTag = (value: string | Buffer) => `"${createHash("sha256").update(value).digest("hex").slice(0, 32)}"`;

/** Shared provider snapshots and artwork for Control and authorized library items. */
export function createMovieMetadataService(container: ServiceContainer, db?: Kysely<Db>) {
  const versions = db ? new VersionProfiles(db) : null;
  const customArtwork = db ? new ManagedArtworkStore(db) : null;
  const metadataProvider = () => container.resolve("dev.tantalar.capability.metadata-provider");
  const artworkSources = new Map<string, string>();
  const artworkCache = new Map<string, { body: Buffer; contentType: string; expiresAt: number }>();

  const safeArtworkSource = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && ["image.tmdb.org", "fixtures.tantalar.invalid"].includes(url.hostname)
        ? url.toString()
        : null;
    } catch {
      return null;
    }
  };

  const artworkPath = (source: string): string => {
    const key = createHash("sha256").update(source).digest("hex");
    artworkSources.set(key, source);
    return `/api/v1/acquisition/artwork/${key}`;
  };

  const fetchArtwork = async (source: string) => {
    const key = createHash("sha256").update(source).digest("hex");
    const cached = artworkCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached;
    const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (!response.ok || !["image/jpeg", "image/png", "image/webp"].includes(contentType) || contentLength > 5_000_000) {
      throw new Error("artwork unavailable");
    }
    const body = Buffer.from(await response.arrayBuffer());
    if (body.byteLength > 5_000_000) throw new Error("artwork unavailable");
    while (artworkCache.size >= 100) artworkCache.delete(artworkCache.keys().next().value!);
    const entry = { body, contentType, expiresAt: Date.now() + 60 * 60 * 1_000 };
    artworkCache.set(key, entry);
    return entry;
  };

  /** The hosts of `safeArtworkSource` give each image its own address, so the tag needs no download. */
  const taggedArtwork = async (source: string, held?: string): Promise<TaggedImage> => {
    const etag = imageTag(source);
    if (held?.includes(etag)) return { etag };
    const { body, contentType } = await fetchArtwork(source);
    return { body, contentType, etag };
  };

  const normalizeCandidate = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const input = value as Record<string, unknown>;
    const kind = input.kind === "movie" ? "movie" : input.kind === "series" ? "series" : null;
    const externalId = typeof input.externalId === "string" ? input.externalId.slice(0, 200) : "";
    const title = typeof input.name === "string" ? input.name.slice(0, 300) : "";
    const provider = typeof input.provider === "string" ? input.provider.slice(0, 80) : "";
    if (!kind || !externalId || !title || !provider) return null;
    const artworkSource = safeArtworkSource(input.artworkUrl);
    const availableAt = typeof input.airDate === "string" && !Number.isNaN(Date.parse(input.airDate))
      ? input.airDate.slice(0, 10)
      : undefined;
    return {
      kind,
      externalId,
      title,
      provider,
      year: typeof input.year === "number" && Number.isFinite(input.year) ? Math.trunc(input.year) : null,
      overview: typeof input.overview === "string" ? input.overview.slice(0, 5000) : "",
      ...(artworkSource ? { artworkUrl: artworkPath(artworkSource) } : {}),
      ...(availableAt ? { availableAt } : {}),
    };
  };

  const snapshotText = (value: unknown, max: number): string | null =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
  const snapshotPath = (value: unknown): string | null => {
    const path = snapshotText(value, 500);
    return path && /^\/[A-Za-z0-9_./-]+$/.test(path) ? path : null;
  };
  const normalizeCast = (values: unknown[]): MediaCastMember[] => {
    const seen = new Set<string>();
    return values.flatMap((value) => {
      const entry = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
      const name = snapshotText(entry?.name, 160);
      if (!name || seen.has(name)) return [];
      seen.add(name);
      return [{ name, profilePath: snapshotPath(entry?.profilePath) }];
    }).slice(0, 100);
  };
  const normalizeMovieSnapshot = (value: unknown): MediaMetadataSnapshot | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const input = value as Record<string, unknown>;
    const externalId = snapshotText(input.externalId, 200);
    const name = snapshotText(input.name, 300);
    const provider = snapshotText(input.provider, 80);
    const locale = snapshotText(input.locale, 20);
    const fetchedAt = snapshotText(input.fetchedAt, 48);
    const source = input.source === "direct" || input.source === "fixture" ? input.source : input.source === "hosted" ? "hosted" : null;
    if ((input.kind !== "movie" && input.kind !== "series") || !externalId || !name || !provider || !locale || !fetchedAt || !source || Number.isNaN(Date.parse(fetchedAt))) return null;
    const externalIds = input.externalIds && typeof input.externalIds === "object" && !Array.isArray(input.externalIds)
      ? Object.fromEntries(Object.entries(input.externalIds as Record<string, unknown>)
          .slice(0, 20)
          .flatMap(([key, value]) => {
            const id = snapshotText(value, 200);
            return id ? [[key.slice(0, 40), id]] : [];
          }))
      : {};
    const releaseDate = typeof input.releaseDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.releaseDate) ? input.releaseDate : null;
    const year = typeof input.year === "number" && Number.isInteger(input.year) && input.year >= 1800 && input.year <= 3000 ? input.year : null;
    const runtimeMinutes = typeof input.runtimeMinutes === "number" && Number.isInteger(input.runtimeMinutes) && input.runtimeMinutes > 0 && input.runtimeMinutes <= 10_000 ? input.runtimeMinutes : null;
    const rating = typeof input.rating === "number" && Number.isFinite(input.rating) && input.rating >= 0 && input.rating <= 10 ? input.rating : null;
    const voteCount = typeof input.voteCount === "number" && Number.isFinite(input.voteCount) && input.voteCount > 0 ? Math.trunc(input.voteCount) : 0;
    const artworkUrl = safeArtworkSource(input.artworkUrl);
    return {
      externalId,
      kind: input.kind,
      name,
      originalTitle: snapshotText(input.originalTitle, 300),
      overview: typeof input.overview === "string" ? input.overview.slice(0, 5000) : "",
      tagline: snapshotText(input.tagline, 1000),
      releaseDate,
      ...(input.kind === "series" ? { lastAirDate: typeof input.lastAirDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.lastAirDate) ? input.lastAirDate : null } : {}),
      year,
      ...(releaseDate ? { airDate: releaseDate } : {}),
      runtimeMinutes,
      genres: Array.isArray(input.genres)
        ? [...new Set(input.genres.map((genre) => snapshotText(genre, 80)).filter((genre): genre is string => genre !== null))].slice(0, 40)
        : [],
      actors: Array.isArray(input.actors) ? [...new Set(input.actors.map(value => snapshotText(value, 160)).filter((value): value is string => value !== null))].slice(0, 100) : [],
      // A snapshot saved before cast headshots has no cast list. Keep it absent, so a refresh can fill it.
      ...(Array.isArray(input.cast) ? { cast: normalizeCast(input.cast) } : {}),
      directors: Array.isArray(input.directors) ? [...new Set(input.directors.map(value => snapshotText(value, 160)).filter((value): value is string => value !== null))].slice(0, 20) : [],
      certification: snapshotText(input.certification, 40),
      status: snapshotText(input.status, 80),
      originalLanguage: snapshotText(input.originalLanguage, 20),
      rating,
      voteCount,
      posterPath: snapshotPath(input.posterPath),
      backdropPath: snapshotPath(input.backdropPath),
      ...(input.logoPath !== undefined ? { logoPath: snapshotPath(input.logoPath) } : {}),
      ...(artworkUrl ? { artworkUrl } : {}),
      externalIds,
      provider,
      locale,
      fetchedAt,
      source,
    };
  };
  // Headshot paths stay on the server. Browsers load headshots through the authorized proxy.
  const publicMovieSnapshot = ({ artworkUrl: _artworkUrl, cast: _cast, ...snapshot }: MediaMetadataSnapshot) => snapshot;
  /** `cacheOnly` reads only the provider cache and never sends a provider request. */
  const resolveMovieSnapshot = async (record: Record<string, unknown>, refresh = false, background = false, cacheOnly = false): Promise<MediaMetadataSnapshot | null> => {
    const externalId = snapshotText(record.externalId, 200);
    const provider = snapshotText(record.provider, 80);
    if (!externalId || !provider) return null;
    const kind = record.kind === "series" || record.seriesId ? "series" : "movie";
    const response = await metadataProvider().invoke("details", {
      kind,
      externalId,
      name: snapshotText(record.title ?? record.name, 300) ?? "",
      ...(kind === "series" ? { metadataOnly: true } : {}),
      ...(refresh ? { refresh: true } : {}),
      ...(background ? { background: true } : {}),
      ...(cacheOnly ? { cacheOnly: true } : {}),
    }) as { found?: boolean; metadata?: unknown };
    const snapshot = response.found ? normalizeMovieSnapshot(response.metadata) : null;
    return snapshot?.kind === kind && snapshot.externalId === externalId && snapshot.provider === provider ? snapshot : null;
  };

  const savedSnapshot = (record: Record<string, unknown>) => resolveMovieSnapshot(record, false, false, true).catch(() => null);

  const getManagedRecord = async (kind: "movie" | "series", id: string) => container
    .resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`)
    .invoke(kind === "movie" ? "get-movie" : "get-series", kind === "movie" ? { movieId: id } : { seriesId: id }) as Promise<Record<string, unknown>>;

  const artworkSource = (record: Record<string, unknown>, snapshot: MediaMetadataSnapshot | null, variant: LibraryArtworkVariant) => {
    // Manual poster changes (including removal) take precedence over provider artwork.
    if (variant === "poster" && Array.isArray(record.manualFields) && record.manualFields.includes("artworkUrl")) {
      return safeArtworkSource(record.artworkUrl);
    }
    const path = variant === "poster" ? snapshot?.posterPath : variant === "logo" ? snapshot?.logoPath : snapshot?.backdropPath;
    if (snapshot?.provider === "tmdb" && path) {
      return `https://image.tmdb.org/t/p/${{ poster: "w342", backdrop: "w780", logo: "w500" }[variant]}${path}`;
    }
    return variant === "poster" ? safeArtworkSource(record.artworkUrl) : null;
  };

  const publicEpisode = (value: unknown): (Partial<EpisodeMetadata> & { episodeKey: string; title: string; local?: true }) | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const episode = value as Record<string, unknown>;
    if (typeof episode.episodeKey !== "string" || !/^S\d{2,3}E\d{2,4}(?:-E\d{2,4})?$/.test(episode.episodeKey)) return null;
    return {
      episodeKey: episode.episodeKey,
      title: snapshotText(episode.title, 300) ?? snapshotText(episode.query, 300) ?? episode.episodeKey,
      ...(typeof episode.airDate === "string" ? { airDate: episode.airDate.slice(0, 10) } : {}),
      ...(typeof episode.runtimeMinutes === "number" && episode.runtimeMinutes > 0 ? { runtimeMinutes: episode.runtimeMinutes } : {}),
      ...(typeof episode.overview === "string" ? { overview: episode.overview.slice(0, 5000) } : {}),
      ...(typeof episode.externalId === "string" ? { externalId: episode.externalId.slice(0, 200) } : {}),
      ...(episode.local === true ? { local: true as const } : {}),
    };
  };

  /** The saved episode of a file. A file with several episodes shows all their titles and its total runtime. */
  const episodeFor = (
    record: Record<string, unknown>,
    itemKey: string,
    episodeIndex?: ReadonlyMap<string, Record<string, unknown>>,
  ): Record<string, unknown> | undefined => {
    const parsed = parseEpisodeItemKey(itemKey);
    if (!parsed || (!episodeIndex && !Array.isArray(record.episodes))) return undefined;
    const saved = parsed.episodeKeys.map(key => episodeIndex
      ? episodeIndex.get(key)
      : (record.episodes as Array<Record<string, unknown>>).find(episode => episode?.episodeKey === key));
    if (saved.length === 1) return saved[0];
    if (saved.some(episode => !episode)) return undefined;
    const runtimes = saved.map(episode => episode!.runtimeMinutes);
    return {
      ...saved[0],
      episodeKey: parsed.episodeKey,
      title: saved.map(episode => String(episode!.title ?? episode!.episodeKey)).join(" / "),
      runtimeMinutes: runtimes.every(value => typeof value === "number" && value > 0) ? (runtimes as number[]).reduce((sum, value) => sum + value, 0) : undefined,
      overview: undefined,
    };
  };
  const episodeArtwork = (record: Record<string, unknown>, episode: Record<string, unknown> | undefined) => {
    const path = snapshotPath(episode?.stillPath);
    return record.provider === "tmdb" && path ? `https://image.tmdb.org/t/p/w780${path}` : null;
  };

  const fetchManagedBatch = async (
    kind: "movie" | "series",
    ids: readonly string[],
    episodeKeysBySeries?: Record<string, string[]>,
    includeEpisodes = true,
    incomplete: () => void = () => undefined,
  ): Promise<Map<string, Record<string, unknown>>> => {
    const out = new Map<string, Record<string, unknown>>();
    if (ids.length === 0) return out;
    let provider: ReturnType<ServiceContainer["resolve"]>;
    try {
      provider = container.resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`);
    } catch {
      incomplete();
      return out;
    }
    if (ids.length > 1) {
      const batchOp = kind === "movie" ? "get-movies" : "get-series-batch";
      const batchKey = kind === "movie" ? "movies" : "series";
      try {
        const response = await provider.invoke(
          batchOp,
          kind === "movie"
            ? { movieIds: [...ids], enrichOnly: true }
            : { seriesIds: [...ids], enrichOnly: true, includeEpisodes, ...(episodeKeysBySeries ? { episodeKeys: episodeKeysBySeries } : {}) },
        ) as Record<string, unknown> | null;
        const map = response && typeof response === "object" && !Array.isArray(response) ? response[batchKey] : undefined;
        if (map && typeof map === "object" && !Array.isArray(map)) {
          const idField = kind === "movie" ? "movieId" : "seriesId";
          for (const [id, rec] of Object.entries(map as Record<string, unknown>)) {
            if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
            const record = rec as Record<string, unknown>;
            if (record[idField] !== undefined && record[idField] !== id) continue;
            out.set(id, record);
          }
          return out;
        }
      } catch {
        // Fall back to single-item lookups for custom/mock providers without batch ops.
      }
    }
    await Promise.all(ids.map(async (id) => {
      try {
        const rec = await provider.invoke(
          kind === "movie" ? "get-movie" : "get-series",
          kind === "movie" ? { movieId: id } : { seriesId: id },
        ) as Record<string, unknown> | null;
        if (rec && typeof rec === "object" && !Array.isArray(rec)) out.set(id, rec);
      } catch (error) {
        // Unknown or unavailable record stays unenriched.
        if (!/^unknown (movie|series) /.test((error as Error).message)) incomplete();
      }
    }));
    return out;
  };

  const fetchSnapshotsBatch = async (
    records: ReadonlyMap<string, { kind: "movie" | "series"; record: Record<string, unknown> }>,
    incomplete: () => void = () => undefined,
  ): Promise<Map<string, MediaMetadataSnapshot>> => {
    const out = new Map<string, MediaMetadataSnapshot>();
    const requests = new Map<string, { kind: "movie" | "series"; externalId: string; provider: string; record: Record<string, unknown> }>();
    const uniqueBatchItems = new Map<string, { kind: "movie" | "series"; externalId: string }>();
    for (const { kind, record } of records.values()) {
      const externalId = snapshotText(record.externalId, 200);
      const provider = snapshotText(record.provider, 80);
      if (!externalId || !provider) continue;
      const reqKey = JSON.stringify([kind, provider, externalId]);
      if (!requests.has(reqKey)) requests.set(reqKey, { kind, externalId, provider, record });
      const batchKey = `${kind}:${externalId}`;
      if (!uniqueBatchItems.has(batchKey)) uniqueBatchItems.set(batchKey, { kind, externalId });
    }
    if (requests.size === 0) return out;
    let provider: ReturnType<ServiceContainer["resolve"]>;
    try {
      provider = metadataProvider();
    } catch {
      incomplete();
      return out;
    }
    if (uniqueBatchItems.size > 1) {
      try {
        const response = await provider.invoke("details-batch", {
          items: [...uniqueBatchItems.values()],
          publicOnly: true,
        }) as Record<string, unknown> | null;
        const snapshots = response && typeof response === "object" && !Array.isArray(response) ? response.snapshots : undefined;
        if (snapshots && typeof snapshots === "object" && !Array.isArray(snapshots)) {
          for (const [reqKey, req] of requests) {
            const hit = (snapshots as Record<string, unknown>)[`${req.kind}:${req.externalId}`] as { found?: boolean; metadata?: unknown } | undefined;
            const snapshot = hit?.found ? normalizeMovieSnapshot(hit.metadata) : null;
            if (snapshot && snapshot.kind === req.kind && snapshot.externalId === req.externalId && snapshot.provider === req.provider) {
              out.set(reqKey, snapshot);
            }
          }
          return out;
        }
      } catch {
        // Fall back to single-item cacheOnly lookups for custom/mock providers.
      }
    }
    await Promise.all([...requests.entries()].map(async ([reqKey, req]) => {
      const snapshot = await resolveMovieSnapshot({ ...req.record, kind: req.kind }, false, false, true)
        .catch(() => { incomplete(); return null; });
      if (snapshot) out.set(reqKey, snapshot);
    }));
    return out;
  };

  /** The saved snapshots of many records of one kind, from one provider call. Without a snapshot, the answer for a record is null. */
  const savedSnapshots = async (kind: "movie" | "series", records: readonly Record<string, unknown>[], incomplete?: () => void) => {
    const snapshots = await fetchSnapshotsBatch(new Map(records.map((record, index) => [String(index), { kind, record }])), incomplete);
    return (record: Record<string, unknown>): MediaMetadataSnapshot | null =>
      snapshots.get(JSON.stringify([kind, snapshotText(record.provider, 80), snapshotText(record.externalId, 200)])) ?? null;
  };

  const enrichItems = async <T extends { fileId: string; itemKey: string; kind?: string; versionId?: string }>(
    items: T[],
    versionBadgeItemKeys?: ReadonlySet<string>,
    /** `incomplete` is called when a failed read left facts out of the result. */
    options?: { includeEpisodes?: boolean; incomplete?: () => void },
  ) => {
    if (items.length === 0) return [];
    const includeEpisodes = options?.includeEpisodes !== false;
    const movieIds = new Set<string>();
    const seriesIds = new Set<string>();
    const episodeKeysBySeries = new Map<string, Set<string>>();
    for (const item of items) {
      if (item.itemKey.startsWith("existing:")) continue;
      if (item.itemKey.startsWith("series-")) {
        const id = item.itemKey.split(":")[0]!;
        seriesIds.add(id);
        const parsed = parseEpisodeItemKey(item.itemKey);
        if (parsed) {
          let set = episodeKeysBySeries.get(id);
          if (!set) episodeKeysBySeries.set(id, set = new Set());
          for (const key of parsed.episodeKeys) set.add(key);
        }
      } else {
        movieIds.add(item.itemKey);
      }
    }
    if (movieIds.size === 0 && seriesIds.size === 0) return [...items];

    // The input comes from authorized browse results. Hidden files and jobs
    // must not affect a viewer's badge, even for a managed movie.
    const episodeKeysObj: Record<string, string[]> = {};
    for (const [seriesId, keys] of episodeKeysBySeries) episodeKeysObj[seriesId] = [...keys];
    const [versionRows, customMap, movieRecords, seriesRecords] = await Promise.all([
      versions?.list() ?? Promise.resolve([]),
      customArtwork?.versions().catch(() => { options?.incomplete?.(); return null; }) ?? Promise.resolve(null),
      fetchManagedBatch("movie", [...movieIds], undefined, true, options?.incomplete),
      fetchManagedBatch("series", [...seriesIds], episodeKeysObj, includeEpisodes, options?.incomplete),
    ]);
    const names = new Map(versionRows.map(profile => [profile.id, profile.name]));
    const multiVersionItems = versionBadgeItemKeys ?? new Set(items.filter(item => (item.versionId ?? "default") !== "default").map(item => item.itemKey));
    const presentation = (item: T) => versions ? {
      versionName: names.get(item.versionId ?? "default") ?? "Unavailable version",
      showVersionBadge: multiVersionItems.has(item.itemKey),
    } : {};
    // One key read for all items. A failed read keeps provider artwork.
    const custom = customMap ?? new Map<string, string>();

    const allRecords = new Map<string, { kind: "movie" | "series"; record: Record<string, unknown> }>();
    for (const [id, record] of movieRecords) allRecords.set(`movie:${id}`, { kind: "movie", record });
    for (const [id, record] of seriesRecords) allRecords.set(`series:${id}`, { kind: "series", record });
    const snapshots = await fetchSnapshotsBatch(allRecords, options?.incomplete);

    // Precompute public snapshots once per unique title instead of cloning per episode.
    const publicSnapshots = new Map<string, ReturnType<typeof publicMovieSnapshot>>();
    for (const [key, snap] of snapshots) publicSnapshots.set(key, publicMovieSnapshot(snap));

    // Prebuild O(1) episode lookup maps per series record (includes still-only entries when includeEpisodes is false).
    const seriesEpisodeIndexes = new Map<string, Map<string, Record<string, unknown>>>();
    for (const [id, record] of seriesRecords) {
      if (!Array.isArray(record.episodes)) continue;
      const idx = new Map<string, Record<string, unknown>>();
      for (const ep of record.episodes as Array<Record<string, unknown>>) {
        if (ep && typeof ep.episodeKey === "string" && !idx.has(ep.episodeKey)) idx.set(ep.episodeKey, ep);
      }
      seriesEpisodeIndexes.set(id, idx);
    }

    return items.map((item) => {
      if (item.itemKey.startsWith("existing:")) return item;
      const kind = item.itemKey.startsWith("series-") ? "series" : "movie";
      const id = kind === "series" ? item.itemKey.split(":")[0]! : item.itemKey;
      const record = kind === "movie" ? movieRecords.get(id) : seriesRecords.get(id);
      if (!record) return { ...item, ...(kind === "movie" && versions ? presentation(item) : {}) };
      const externalId = snapshotText(record.externalId, 200);
      const provider = snapshotText(record.provider, 80);
      const snapKey = externalId && provider ? JSON.stringify([kind, provider, externalId]) : null;
      const snapshot = snapKey ? (snapshots.get(snapKey) ?? null) : null;
      const publicSnap = snapKey ? publicSnapshots.get(snapKey) : undefined;
      const episode = kind === "series" ? episodeFor(record, item.itemKey, seriesEpisodeIndexes.get(id)) : undefined;
      const episodeDetails = includeEpisodes ? publicEpisode(episode) : null;
      const posterVersion = customArtworkVersion(custom, kind, id, "poster");
      const backdropVersion = customArtworkVersion(custom, kind, id, "backdrop");
      const libraryArtwork = (variant: "poster" | "backdrop", version: string | undefined) =>
        versionedArtworkUrl(`/api/v1/library/${encodeURIComponent(item.fileId)}/artwork/${variant}`, version);
      return {
        ...item,
        kind,
        ...(kind === "movie" && versions ? presentation(item) : {}),
        ...(typeof (record.title ?? record.name) === "string" ? { title: String(record.title ?? record.name).slice(0, 300) } : {}),
        ...(typeof record.year === "number" ? { year: record.year } : {}),
        ...(typeof record.overview === "string" ? { overview: record.overview.slice(0, 5000) } : {}),
        ...(posterVersion || artworkSource(record, snapshot, "poster") ? { artworkUrl: libraryArtwork("poster", posterVersion) } : {}),
        ...(backdropVersion || artworkSource(record, snapshot, "backdrop") ? { backdropUrl: libraryArtwork("backdrop", backdropVersion) } : {}),
        ...(publicSnap ? { metadataSnapshot: publicSnap } : {}),
        ...(episodeDetails ? { episode: episodeDetails } : {}),
        ...(episodeArtwork(record, episode) ? { backdropUrl: `/api/v1/library/${encodeURIComponent(item.fileId)}/artwork/backdrop` } : {}),
      };
    });
  };

  const itemArtwork = async (itemKey: string, variant: LibraryArtworkVariant, held?: string): Promise<TaggedImage> => {
    const kind = itemKey.startsWith("series-") ? "series" : "movie";
    const id = kind === "series" ? itemKey.split(":")[0]! : itemKey;
    const record = await getManagedRecord(kind, id);
    const still = variant === "backdrop" ? episodeArtwork(record, episodeFor(record, itemKey)) : null;
    // An episode still stays the episode image. Custom artwork replaces the title's own poster and backdrop.
    if (!still && variant !== "logo") {
      const custom = await customArtwork?.read(kind, id, variant);
      if (custom) {
        const etag = imageTag(custom.body);
        return held?.includes(etag) ? { etag } : { ...custom, etag };
      }
    }
    const snapshot = await savedSnapshot({ ...record, kind });
    const source = still ?? artworkSource(record, snapshot, variant);
    if (!source) throw new Error("artwork unavailable");
    return taggedArtwork(source, held);
  };

  /**
   * The provider headshot of one billed cast member of the title that `itemKey`
   * names. Only the saved snapshot is read; the person's name never leaves the
   * server, and the image request carries only the provider's opaque path.
   */
  // A title saved before cast headshots gets one provider refresh when a viewer
  // first opens its cast. All headshots of that title wait for the same request.
  const castRefreshes = new Map<string, Promise<MediaMetadataSnapshot | null>>();
  const refreshCast = (id: string, record: Record<string, unknown>) => {
    let pending = castRefreshes.get(id);
    if (!pending) {
      pending = resolveMovieSnapshot(record, true).catch(() => null);
      castRefreshes.set(id, pending);
      void pending.finally(() => setTimeout(() => castRefreshes.delete(id), 60_000).unref?.());
    }
    return pending;
  };
  const personHeadshot = async (itemKey: string, name: string, held?: string): Promise<TaggedImage> => {
    if (itemKey.startsWith("existing:")) throw new Error("headshot unavailable");
    const kind = itemKey.startsWith("series-") ? "series" : "movie";
    const id = kind === "series" ? itemKey.split(":")[0]! : itemKey;
    const record = { ...await getManagedRecord(kind, id), kind };
    let snapshot = await savedSnapshot(record);
    if (snapshot?.provider === "tmdb" && !snapshot.cast) snapshot = await refreshCast(id, record) ?? snapshot;
    const path = snapshot?.provider === "tmdb" ? snapshot.cast?.find(member => member.name === name)?.profilePath : null;
    if (!path) throw new Error("headshot unavailable");
    return taggedArtwork(`https://image.tmdb.org/t/p/w185${path}`, held);
  };

  return { safeArtworkSource, artworkSources, artworkPath, fetchArtwork, normalizeCandidate, publicMovieSnapshot, publicEpisode, episodeArtwork, resolveMovieSnapshot, savedSnapshot, savedSnapshots, artworkSource, enrichItems, itemArtwork, personHeadshot };
}
