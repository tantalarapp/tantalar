import { createHash } from "node:crypto";
import { parseEpisodeItemKey, type EpisodeItemKey, type EpisodeMetadata, type MediaCastMember, type MediaMetadataSnapshot, type FileVideoCodecName } from "@tantalar/contracts";
import type { ServiceContainer } from "./container.js";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { fileBluRayRemux, remuxField, type FileSource } from "./file-sources.js";
import { fileVideoCodec, type MediaProbeDetail } from "./media-probe.js";
import { createFileFacts, KeptAnswers, keptSetting } from "./kept-lists.js";
import { VersionProfiles } from "./version-profiles.js";
import { customArtworkVersion, ManagedArtworkStore, versionedArtworkUrl, type ArtworkVariant } from "./managed-artwork.js";

/** The images of a title. An administrator can replace the poster and the backdrop, not the logo. */
export type LibraryArtworkVariant = ArtworkVariant | "logo";

/** An image with its tag, or only the tag when the browser already holds that image. */
export type TaggedImage = { body: Buffer; contentType: string; etag: string } | { body?: undefined; etag: string };

/** A snapshot without its server-only fields. */
type PublicSnapshot = Omit<MediaMetadataSnapshot, "artworkUrl" | "cast">;

const objectOf = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const imageTag = (value: string | Buffer) => `"${createHash("sha256").update(value).digest("hex").slice(0, 32)}"`;

/** Shared provider snapshots and artwork for Control and authorized library items. */
export function createMovieMetadataService(container: ServiceContainer, db?: Kysely<Db>, probeDetail?: (fileId: string) => MediaProbeDetail | undefined,
  importedSource?: (fileId: string) => FileSource | undefined) {
  const customArtwork = db ? new ManagedArtworkStore(db) : null;
  const versionProfiles = db && keptSetting(db, () => new VersionProfiles(db).list());
  const artworkVersions = db && keptSetting(db, () => customArtwork!.versions());
  const fileFacts = db && createFileFacts(db);
  const metadataProvider = () => container.resolve("dev.tantalar.capability.metadata-provider");
  const artworkSources = new Map<string, string>();
  /** The newest images, for one hour: provider images by address, custom images by title and version. */
  const artworkCache = new Map<string, { body: Buffer; contentType: string; expiresAt: number }>();
  const keptImage = async <T extends { body: Buffer; contentType: string } | null>(key: string, read: () => Promise<T>) => {
    const cached = artworkCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached;
    const image = await read();
    if (!image) return image;
    while (artworkCache.size >= 100) artworkCache.delete(artworkCache.keys().next().value!);
    artworkCache.set(key, { ...image, expiresAt: Date.now() + 60 * 60 * 1_000 });
    return image;
  };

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

  const fetchArtwork = (source: string) => keptImage(source, async () => {
    const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (!response.ok || !["image/jpeg", "image/png", "image/webp"].includes(contentType) || contentLength > 5_000_000) {
      throw new Error("artwork unavailable");
    }
    const body = Buffer.from(await response.arrayBuffer());
    if (body.byteLength > 5_000_000) throw new Error("artwork unavailable");
    return { body, contentType };
  });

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
  const publicMovieSnapshot = ({ artworkUrl: _artworkUrl, cast: _cast, ...snapshot }: MediaMetadataSnapshot): PublicSnapshot => snapshot;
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

  const artworkSource = (record: Record<string, unknown>, snapshot: PublicSnapshot | null, variant: LibraryArtworkVariant) => {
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
  const episodeFor = ({ episodeKey, episodeKeys }: EpisodeItemKey, saved: (key: string) => Record<string, unknown> | null | undefined): Record<string, unknown> | undefined => {
    const episodes = episodeKeys.map(saved).filter(episode => episode !== null && episode !== undefined);
    if (episodes.length < episodeKeys.length) return undefined;
    if (episodes.length === 1) return episodes[0];
    const runtimes = episodes.map(episode => episode.runtimeMinutes);
    return {
      ...episodes[0],
      episodeKey,
      title: episodes.map(episode => String(episode.title ?? episode.episodeKey)).join(" / "),
      runtimeMinutes: runtimes.every(value => typeof value === "number" && value > 0) ? (runtimes as number[]).reduce((sum, value) => sum + value, 0) : undefined,
      overview: undefined,
    };
  };
  const episodeArtwork = (record: Record<string, unknown>, episode: Record<string, unknown> | undefined) => {
    const path = snapshotPath(episode?.stillPath);
    return record.provider === "tmdb" && path ? `https://image.tmdb.org/t/p/w780${path}` : null;
  };

  /** A saved record without its episodes, and each episode that was asked for. An episode that is not saved has the value null. */
  interface ManagedTitle { readonly record: Record<string, unknown>; readonly episodes: Map<string, Record<string, unknown> | null> }
  const keptTitles = {
    movie: new KeptAnswers<ManagedTitle>(container, "dev.tantalar.capability.automation.movies"),
    series: new KeptAnswers<ManagedTitle>(container, "dev.tantalar.capability.automation.series"),
    // Without episode details, an episode has only its image.
    seriesCard: new KeptAnswers<ManagedTitle>(container, "dev.tantalar.capability.automation.series"),
  };

  /** Read records from their plugin. A title that it does not know has the value null. A failed read leaves the title out. */
  const readRecords = async (
    kind: "movie" | "series",
    ids: readonly string[],
    options: { episodeKeys?: Record<string, string[]>; includeEpisodes?: boolean },
    incomplete: () => void,
  ): Promise<Map<string, Record<string, unknown> | null>> => {
    const [single, batch, idField, idsField, answerField] = kind === "movie"
      ? ["get-movie", "get-movies", "movieId", "movieIds", "movies"] as const
      : ["get-series", "get-series-batch", "seriesId", "seriesIds", "series"] as const;
    let provider: ReturnType<ServiceContainer["resolve"]>;
    try {
      provider = container.resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`);
    } catch {
      incomplete();
      return new Map();
    }
    // Custom and mock providers can have no batch operation. They get one call for each title.
    const answer = ids.length > 1 ? objectOf(await provider.invoke(batch, { [idsField]: ids, enrichOnly: true, ...options }).catch(() => null)) : null;
    const records = objectOf(answer?.[answerField]);
    if (records) return new Map(ids.map(id => {
      const record = objectOf(records[id]);
      return [id, record && (record[idField] ?? id) === id ? record : null];
    }));
    const out = new Map<string, Record<string, unknown> | null>();
    await Promise.all(ids.map(async (id) => {
      try {
        out.set(id, objectOf(await provider.invoke(single, { [idField]: id })));
      } catch (error) {
        if (/^unknown (movie|series) /.test((error as Error).message)) out.set(id, null);
        else incomplete();
      }
    }));
    return out;
  };

  /** The saved titles with the wanted episodes. Only a title or an episode that is not kept is read. */
  const managedTitles = async (
    kind: "movie" | "series",
    wanted: ReadonlyMap<string, ReadonlySet<string>>,
    includeEpisodes: boolean,
    incomplete: () => void,
  ): Promise<ReadonlyMap<string, ManagedTitle | null>> => {
    if (wanted.size === 0) return new Map();
    const kept = await keptTitles[kind === "series" && !includeEpisodes ? "seriesCard" : kind].current();
    const missing = [...wanted].filter(([id, keys]) => {
      const title = kept.get(id);
      return title === undefined || (title !== null && [...keys].some(key => !title.episodes.has(key)));
    });
    if (missing.length === 0) return kept;
    const options = kind === "series" ? { includeEpisodes, episodeKeys: Object.fromEntries(missing.map(([id, keys]) => [id, [...keys]])) } : {};
    for (const [id, answer] of await readRecords(kind, missing.map(([id]) => id), options, incomplete)) {
      if (!answer) {
        kept.set(id, null);
        continue;
      }
      const { episodes: saved, ...record } = answer;
      const episodes = kept.get(id)?.episodes ?? new Map<string, Record<string, unknown> | null>();
      for (const key of wanted.get(id)!) episodes.set(key, null);
      if (Array.isArray(saved)) for (const episode of saved as Array<Record<string, unknown> | null>) {
        if (typeof episode?.episodeKey === "string" && !episodes.get(episode.episodeKey)) episodes.set(episode.episodeKey, episode);
      }
      kept.set(id, { record, episodes });
    }
    return kept;
  };

  /** The saved snapshots without their server-only fields. */
  const keptSnapshots = new KeptAnswers<PublicSnapshot>(container, "dev.tantalar.capability.metadata-provider");

  /** The saved snapshots of many records, from one provider call. Without a snapshot, the answer for a record is null. */
  const savedSnapshots = async (
    records: ReadonlyArray<{ kind: "movie" | "series"; record: Record<string, unknown> }>,
    incomplete: () => void = () => undefined,
  ): Promise<(kind: "movie" | "series", record: Record<string, unknown>) => PublicSnapshot | null> => {
    const identity = (kind: "movie" | "series", record: Record<string, unknown>) => {
      const externalId = snapshotText(record.externalId, 200);
      const provider = snapshotText(record.provider, 80);
      return externalId && provider ? { key: JSON.stringify([kind, provider, externalId]), kind, provider, externalId, record } : null;
    };
    const wanted = new Map(records.flatMap(({ kind, record }) => {
      const title = identity(kind, record);
      return title ? [[title.key, title] as const] : [];
    }));
    if (wanted.size === 0) return () => null;
    const kept = await keptSnapshots.current();
    const missing = [...wanted.values()].filter(({ key }) => !kept.has(key));
    let batch: Record<string, unknown> | null = null;
    if (missing.length > 1) {
      const items = [...new Map(missing.map(({ kind, externalId }) => [`${kind}:${externalId}`, { kind, externalId }])).values()];
      // Custom and mock providers can have no batch operation. They get one call for each title.
      const answer = await Promise.resolve().then(() => metadataProvider().invoke("details-batch", { items, publicOnly: true })).catch(() => null);
      batch = objectOf(objectOf(answer)?.snapshots);
    }
    await Promise.all(missing.map(async ({ key, kind, provider, externalId, record }) => {
      try {
        const saved = batch?.[`${kind}:${externalId}`] as { found?: boolean; metadata?: unknown } | undefined;
        const snapshot = batch ? (saved?.found ? normalizeMovieSnapshot(saved.metadata) : null) : await resolveMovieSnapshot({ ...record, kind }, false, false, true);
        const own = snapshot?.kind === kind && snapshot.externalId === externalId && snapshot.provider === provider;
        kept.set(key, own ? publicMovieSnapshot(snapshot) : null);
      } catch {
        incomplete();
      }
    }));
    return (kind, record) => kept.get(identity(kind, record)?.key ?? "") ?? null;
  };

  const enrichItems = async <T extends { fileId: string; itemKey: string; kind?: string; versionId?: string }>(
    items: T[],
    versionBadgeItemKeys?: ReadonlySet<string>,
    /** `incomplete` is called when a failed read left facts out of the result. */
    options?: { includeEpisodes?: boolean; incomplete?: () => void },
  ) => {
    const includeEpisodes = options?.includeEpisodes !== false;
    const incomplete = options?.incomplete ?? (() => undefined);
    const wanted = { movie: new Map<string, Set<string>>(), series: new Map<string, Set<string>>() };
    const keys = items.map((item) => {
      if (item.itemKey.startsWith("existing:")) return null;
      const kind = item.itemKey.startsWith("series-") ? "series" as const : "movie" as const;
      const id = kind === "series" ? item.itemKey.split(":")[0]! : item.itemKey;
      const span = kind === "series" ? parseEpisodeItemKey(item.itemKey) : null;
      let episodes = wanted[kind].get(id);
      if (!episodes) wanted[kind].set(id, episodes = new Set());
      for (const key of span?.episodeKeys ?? []) episodes.add(key);
      return { kind, id, span };
    });
    if (wanted.movie.size === 0 && wanted.series.size === 0) return [...items];

    const [versionRows, custom, movies, series] = await Promise.all([
      versionProfiles?.() ?? [],
      // One key read for all items. A failed read keeps provider artwork.
      artworkVersions?.().catch(() => { incomplete(); return new Map<string, string>(); }) ?? new Map<string, string>(),
      managedTitles("movie", wanted.movie, true, incomplete),
      managedTitles("series", wanted.series, includeEpisodes, incomplete),
    ]);
    const known = { movie: movies, series };
    const snapshotOf = await savedSnapshots((["movie", "series"] as const).flatMap(kind => [...wanted[kind].keys()].flatMap((id) => {
      const title = known[kind].get(id);
      return title ? [{ kind, record: title.record }] : [];
    })), incomplete);

    const names = new Map(versionRows.map(profile => [profile.id, profile.name]));
    // The input comes from authorized browse results. Hidden files and jobs
    // must not affect a viewer's badge, even for a managed movie.
    const multiVersionItems = versionBadgeItemKeys ?? new Set(items.filter(item => (item.versionId ?? "default") !== "default").map(item => item.itemKey));

    /** What all files of a title share. */
    const factsOf = (kind: "movie" | "series", id: string) => {
      const title = known[kind].get(id);
      if (!title) return null;
      const { record, episodes } = title;
      const snapshot = snapshotOf(kind, record);
      const image = (variant: ArtworkVariant) => {
        const version = customArtworkVersion(custom, kind, id, variant);
        return version || artworkSource(record, snapshot, variant) ? { version } : null;
      };
      const name = record.title ?? record.name;
      return {
        record, episodes, poster: image("poster"), backdrop: image("backdrop"),
        shown: {
          ...(typeof name === "string" ? { title: name.slice(0, 300) } : {}),
          ...(typeof record.year === "number" ? { year: record.year } : {}),
          ...(typeof record.overview === "string" ? { overview: record.overview.slice(0, 5000) } : {}),
        },
        ...(snapshot ? { metadataSnapshot: snapshot } : {}),
      };
    };
    const facts = {
      movie: new Map([...wanted.movie.keys()].map(id => [id, factsOf("movie", id)])),
      series: new Map([...wanted.series.keys()].map(id => [id, factsOf("series", id)])),
    };

    return items.map((item, index) => {
      const key = keys[index];
      if (!key) return item;
      const { kind, id, span } = key;
      const presentation = kind === "movie" && versionProfiles ? {
        versionName: names.get(item.versionId ?? "default") ?? "Unavailable version",
        showVersionBadge: multiVersionItems.has(item.itemKey),
      } : null;
      const title = facts[kind].get(id);
      if (!title) return { ...item, ...presentation };
      const episode = span ? episodeFor(span, episodeKey => title.episodes.get(episodeKey)) : undefined;
      const episodeDetails = includeEpisodes ? publicEpisode(episode) : null;
      const artwork = `/api/v1/library/${encodeURIComponent(item.fileId)}/artwork/`;
      return {
        ...item,
        kind,
        ...presentation,
        ...title.shown,
        ...(title.poster ? { artworkUrl: versionedArtworkUrl(`${artwork}poster`, title.poster.version) } : {}),
        ...(title.backdrop ? { backdropUrl: versionedArtworkUrl(`${artwork}backdrop`, title.backdrop.version) } : {}),
        ...(title.metadataSnapshot ? { metadataSnapshot: title.metadataSnapshot } : {}),
        ...(episodeDetails ? { episode: episodeDetails } : {}),
        ...(episodeArtwork(title.record, episode) ? { backdropUrl: `${artwork}backdrop` } : {}),
      };
    });
  };

  const codecOf = (fileId: string, facts?: { path: string }) => facts && fileVideoCodec(probeDetail?.(fileId), facts.path, importedSource?.(fileId)?.videoCodec);
  /** The known video formats of catalog files. A file without a known one is left out. */
  const videoCodecs = async (fileIds: readonly string[]): Promise<ReadonlyMap<string, FileVideoCodecName>> => {
    const files = await fileFacts?.(fileIds);
    return new Map(fileIds.flatMap(fileId => {
      const codec = codecOf(fileId, files?.get(fileId));
      return codec ? [[fileId, codec] as const] : [];
    }));
  };

  const isRemux = (fileId: string, facts?: { path: string }) => facts !== undefined && fileBluRayRemux(importedSource?.(fileId), facts.path);
  /** The catalog files that come from a Blu-ray remux. */
  const bluRayRemuxes = async (fileIds: readonly string[]): Promise<ReadonlySet<string>> => {
    const files = await fileFacts?.(fileIds);
    return new Set(fileIds.filter(fileId => isRemux(fileId, files?.get(fileId))));
  };

  /** `enrichItems`, and the catalog quality, the video format and the Blu-ray remux source of each file. */
  const enrichFiles: typeof enrichItems = async (items, versionBadgeItemKeys, options) => {
    const [enriched, files] = await Promise.all([
      enrichItems(items, versionBadgeItemKeys, options),
      fileFacts?.(items.map(item => item.fileId)),
    ]);
    return enriched.map(item => {
      const file = files?.get(item.fileId);
      const videoCodec = codecOf(item.fileId, file);
      return { ...item, ...(file && file.quality !== "unknown" ? { qualityProfile: file.quality } : {}), ...(videoCodec ? { videoCodec } : {}), ...remuxField(isRemux(item.fileId, file)) };
    });
  };

  const itemArtwork = async (itemKey: string, variant: LibraryArtworkVariant, held?: string): Promise<TaggedImage> => {
    const kind = itemKey.startsWith("series-") ? "series" : "movie";
    const id = kind === "series" ? itemKey.split(":")[0]! : itemKey;
    const span = variant === "backdrop" ? parseEpisodeItemKey(itemKey) : null;
    const title = (await managedTitles(kind, new Map([[id, new Set(span?.episodeKeys)]]), true, () => undefined)).get(id);
    if (!title) throw new Error("artwork unavailable");
    const { record } = title;
    const still = span ? episodeArtwork(record, episodeFor(span, key => title.episodes.get(key))) : null;
    // An episode still stays the episode image. Custom artwork replaces the title's own poster and backdrop.
    if (!still && variant !== "logo" && artworkVersions) {
      const version = customArtworkVersion(await artworkVersions(), kind, id, variant);
      const custom = version ? await keptImage(`${kind}:${id}:${variant}:${version}`, () => customArtwork!.read(kind, id, variant)) : null;
      if (custom) {
        const etag = imageTag(custom.body);
        return held?.includes(etag) ? { etag } : { body: custom.body, contentType: custom.contentType, etag };
      }
    }
    const source = still ?? artworkSource(record, (await savedSnapshots([{ kind, record }]))(kind, record), variant);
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

  return { safeArtworkSource, artworkSources, artworkPath, fetchArtwork, normalizeCandidate, publicMovieSnapshot, publicEpisode, episodeArtwork, resolveMovieSnapshot, savedSnapshot, savedSnapshots, artworkSource, enrichItems, enrichFiles, videoCodecs, bluRayRemuxes, itemArtwork, personHeadshot };
}
