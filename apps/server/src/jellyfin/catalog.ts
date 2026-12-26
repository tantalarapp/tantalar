/**
 * Jellyfin catalog: the Tantalar media catalog shaped as the
 * Jellyfin item tree (views, movies, series, seasons, episodes).
 *
 * The structure is built from every enabled library, so IDs and image
 * revisions do not depend on who asks. A viewer catalog then keeps only the
 * files that the viewer's library grants AND the serving plugin's browse
 * visibility allow. Every reverse lookup goes through the viewer catalog,
 * so an ID from a hidden library resolves to nothing (404).
 */
import { extname } from "node:path";
import type { LibraryRecord, MediaCatalogRecord } from "@tantalar/db";
import { customArtworkVersion } from "../managed-artwork.js";
import { catalogIdentity } from "../catalog-identification.js";
import type { MediaProbeDetail } from "../media-probe.js";
import type { LibraryArtworkVariant, TaggedImage } from "../movie-metadata.js";
import { jellyfinItemId, naturalKeys } from "./ids.js";

export type ImageType = "Primary" | "Backdrop" | "Logo";

/** Serving support shared with the Control serving routes (kernel.ts). */
export interface JellyfinServing {
  invoke(operation: string, payload: Record<string, unknown>): Promise<unknown>;
  resolveLibraryAccess(userId: string, isAdmin: boolean): Promise<readonly string[]>;
  enrichItems?(
    items: Array<{ fileId: string; itemKey: string; kind?: string; versionId?: string }>,
    versionBadgeItemKeys?: ReadonlySet<string>,
    options?: { includeEpisodes?: boolean },
  ): Promise<unknown[]>;
  artwork?(fileId: string, variant: LibraryArtworkVariant): Promise<TaggedImage>;
  itemArtwork?(itemKey: string, variant: LibraryArtworkVariant): Promise<TaggedImage>;
}

export interface CatalogSnapshot {
  libraries: LibraryRecord[];
  catalogByLibrary: ReadonlyMap<string, MediaCatalogRecord[]>;
  artworkVersions: ReadonlyMap<string, string>;
  /** Revision token captured atomically with this snapshot (omit if uncommitted). */
  revision?: string;
}

export interface CatalogSource {
  libraries(): Promise<LibraryRecord[]>;
  artworkVersions?(): Promise<ReadonlyMap<string, string>>;
  catalog(libraryId: string): Promise<MediaCatalogRecord[]>;
  /** Optional lightweight revision token for caching the immutable CatalogStructure. */
  revision?(): Promise<string>;
  /** Optional atomic point-in-time snapshot of libraries, catalog rows, and artwork versions. */
  snapshot?(): Promise<CatalogSnapshot>;
  /** Null while no serving provider is mounted: then nothing is visible. */
  serving(): JellyfinServing | null;
  probe(fileId: string): MediaProbeDetail | undefined;
  prepareProbe?(fileId: string): Promise<unknown>;
}

export interface CatalogFile {
  fileId: string;
  libraryId: string;
  itemKey: string;
  versionId: string;
  quality: string;
  /** File extension without the dot, lower case. Never a path. */
  container: string;
  importedAt: string;
  viewId: string;
}

export interface ArtworkSource {
  /** Either a catalog file or a managed item key (series poster/backdrop). */
  fileId?: string;
  itemKey?: string;
  variant: LibraryArtworkVariant;
  revision: string;
  custom?: boolean;
}

interface BaseNode {
  id: string;
  name: string;
  files: CatalogFile[];
  dateCreated: string;
  artwork: Partial<Record<ImageType, ArtworkSource>>;
}
export interface ViewNode extends BaseNode {
  type: "CollectionFolder";
  libraryId: string;
  collectionType: "movies" | "tvshows";
}
export interface MovieNode extends BaseNode {
  type: "Movie";
  itemKey: string;
  year?: number;
}
export interface SeriesNode extends BaseNode {
  type: "Series";
  seriesId?: string;
  seasons: Map<number, SeasonNode>;
}
export interface SeasonNode extends BaseNode {
  type: "Season";
  number: number;
  series: SeriesNode;
  episodes: EpisodeNode[];
}
export interface EpisodeNode extends BaseNode {
  type: "Episode";
  itemKey: string;
  episodeNumber?: number;
  /** Last episode of a file that holds several, sent as IndexNumberEnd. */
  episodeNumberEnd?: number;
  season: SeasonNode;
}
export type CatalogNode = ViewNode | MovieNode | SeriesNode | SeasonNode | EpisodeNode;

export interface CatalogStructure {
  views: ViewNode[];
  byId: Map<string, CatalogNode>;
  /** O(1) lookup from Jellyfin MediaSourceId to its leaf node and file. */
  byMediaSourceId: Map<string, { node: MovieNode | EpisodeNode; file: CatalogFile }>;
  /** Pre-indexed Movie/Series children per viewId (in byId insertion order). */
  viewChildren: Map<string, CatalogNode[]>;
  /** Pre-indexed non-view descendants per viewId (in byId insertion order). */
  viewDescendants: Map<string, CatalogNode[]>;
  /** Pre-indexed list of all non-view nodes. */
  allDescendants: CatalogNode[];
  /** Pre-indexed list of all Movie and Series nodes. */
  allLeavesAndSeries: CatalogNode[];
}

const normalizeTitle = (value: string) =>
  value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const viewTypes = (kind: LibraryRecord["kind"]): Array<"movies" | "tvshows"> =>
  kind === "mixed" ? ["movies", "tvshows"] : kind === "series" ? ["tvshows"] : ["movies"];

const byFileId = (a: CatalogFile, b: CatalogFile) => a.fileId.localeCompare(b.fileId);

/** Build the full tree from every enabled library. */
export async function buildStructure(
  idKey: string,
  source: CatalogSource,
  snapshot?: CatalogSnapshot,
): Promise<CatalogStructure> {
  const id = (naturalKey: string) => jellyfinItemId(idKey, naturalKey);
  const libraries = (snapshot ? snapshot.libraries : await source.libraries()).filter((library) => library.enabled)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const views: ViewNode[] = [];
  const byId = new Map<string, CatalogNode>();
  const viewIdFor = new Map<string, string>();

  for (const library of libraries) {
    const types = viewTypes(library.kind);
    for (const collectionType of types) {
      const view: ViewNode = {
        type: "CollectionFolder",
        id: id(naturalKeys.view(library.id, collectionType)),
        name: types.length > 1 ? `${library.name} ${collectionType === "movies" ? "Movies" : "Shows"}` : library.name,
        libraryId: library.id,
        collectionType,
        files: [],
        dateCreated: library.createdAt,
        artwork: {},
      };
      views.push(view);
      byId.set(view.id, view);
      viewIdFor.set(`${library.id}:${collectionType}`, view.id);
    }
  }

  const leaf = (node: MovieNode | EpisodeNode, file: CatalogFile) => {
    node.files.push(file);
    if (file.importedAt < node.dateCreated) node.dateCreated = file.importedAt;
  };

  for (const library of libraries) {
    const types = viewTypes(library.kind);
    const records = snapshot ? (snapshot.catalogByLibrary.get(library.id) ?? []) : await source.catalog(library.id);
    for (const record of records) {
      const identity = catalogIdentity(record.path, record.itemKey, library.kind);
      const collectionType = identity.kind === "series" && types.includes("tvshows") ? "tvshows"
        : identity.kind === "movie" && types.includes("movies") ? "movies" : types[0]!;
      const file: CatalogFile = {
        fileId: record.fileId,
        libraryId: library.id,
        itemKey: record.itemKey,
        versionId: record.versionId,
        quality: record.quality,
        container: extname(record.path).slice(1).toLowerCase().replace(/[^a-z0-9]/g, "") || "unknown",
        importedAt: record.importedAt,
        viewId: viewIdFor.get(`${library.id}:${collectionType}`)!,
      };
      byId.get(file.viewId)!.files.push(file);

      if (identity.kind === "movie") {
        const movieId = id(naturalKeys.movie(record.itemKey));
        let movie = byId.get(movieId) as MovieNode | undefined;
        if (!movie) {
          movie = {
            type: "Movie", id: movieId, name: identity.title || "Untitled", itemKey: record.itemKey,
            files: [], dateCreated: record.importedAt, artwork: {},
            ...(identity.year !== undefined ? { year: identity.year } : {}),
          };
          byId.set(movieId, movie);
        }
        leaf(movie, file);
        continue;
      }

      const managed = /^(series-[^:]*):S(\d{2,3})E(\d{2,4})(?:-E(\d{2,4}))?$/.exec(record.itemKey);
      const episodeMarker = /^S(\d{2,3})E(\d{2,4})$/.exec(identity.episodeKey ?? "");
      const seasonNumber = Number(managed?.[2] ?? episodeMarker?.[1] ?? 0);
      const episodeNumber = managed?.[3] ?? episodeMarker?.[2];
      const seriesKey = managed
        ? naturalKeys.series(managed[1]!)
        : naturalKeys.existingSeries(library.id, normalizeTitle(identity.title) || "untitled");
      const seriesId = id(seriesKey);
      let series = byId.get(seriesId) as SeriesNode | undefined;
      if (!series) {
        series = {
          type: "Series", id: seriesId, name: identity.title || "Untitled", seasons: new Map(),
          files: [], dateCreated: record.importedAt, artwork: {},
          ...(managed ? { seriesId: managed[1]! } : {}),
        };
        byId.set(seriesId, series);
      }
      let season = series.seasons.get(seasonNumber);
      if (!season) {
        season = {
          type: "Season", id: id(naturalKeys.season(seriesKey, seasonNumber)),
          name: seasonNumber === 0 ? "Specials" : `Season ${seasonNumber}`,
          number: seasonNumber, series, episodes: [], files: [], dateCreated: record.importedAt, artwork: {},
        };
        series.seasons.set(seasonNumber, season);
        byId.set(season.id, season);
      }
      const episodeId = id(naturalKeys.episode(record.itemKey));
      let episode = byId.get(episodeId) as EpisodeNode | undefined;
      if (!episode) {
        episode = {
          type: "Episode", id: episodeId, itemKey: record.itemKey, season,
          name: episodeNumber !== undefined ? `Episode ${Number(episodeNumber)}` : identity.title || "Untitled",
          files: [], dateCreated: record.importedAt, artwork: {},
          ...(episodeNumber !== undefined ? { episodeNumber: Number(episodeNumber) } : {}),
          ...(managed?.[4] !== undefined ? { episodeNumberEnd: Number(managed[4]) } : {}),
        };
        season.episodes.push(episode);
        byId.set(episodeId, episode);
      }
      leaf(episode, file);
      for (const parent of [season, series]) {
        parent.files.push(file);
        if (file.importedAt < parent.dateCreated) parent.dateCreated = file.importedAt;
      }
    }
  }

  const versions = snapshot ? snapshot.artworkVersions : await source.artworkVersions?.();
  // Image sources and revisions come from the full tree, so a tag does not
  // depend on the viewer who received it.
  for (const node of byId.values()) {
    node.files.sort(byFileId);
    const revision = node.files[0]?.fileId;
    if (!revision) continue;
    if (node.type === "Movie") {
      node.artwork = {
        Primary: { fileId: revision, variant: "poster", revision },
        Backdrop: { fileId: revision, variant: "backdrop", revision },
        Logo: { fileId: revision, variant: "logo", revision },
      };
    } else if (node.type === "Episode") {
      node.artwork = { Primary: { fileId: revision, variant: "backdrop", revision } };
    } else if (node.type === "Series" && node.seriesId) {
      node.artwork = {
        Primary: { itemKey: node.seriesId, variant: "poster", revision },
        Backdrop: { itemKey: node.seriesId, variant: "backdrop", revision },
        Logo: { itemKey: node.seriesId, variant: "logo", revision },
      };
    } else if (node.type === "Season" && node.series.seriesId) {
      node.artwork = { Primary: { itemKey: node.series.seriesId, variant: "poster", revision } };
    }
    // Use the same revision for browse and tag-only image requests. An
    // earlier poster tag must not grant access to a replacement image.
    if (versions?.size) {
      const key = node.type === "Movie" ? node.itemKey : node.type === "Episode" ? node.season.series.seriesId
        : node.type === "Series" ? node.seriesId : node.type === "Season" ? node.series.seriesId : undefined;
      if (key) for (const image of Object.values(node.artwork)) {
        if (image.variant === "logo") continue;
        const version = customArtworkVersion(versions, node.type === "Movie" ? "movie" : "series", key, image.variant);
        if (version) {
          image.revision = `${revision}:${version}`;
          image.custom = true;
        }
      }
    }
    if (node.type === "Season") node.episodes.sort((a, b) => (a.episodeNumber ?? 1e9) - (b.episodeNumber ?? 1e9) || a.name.localeCompare(b.name));
  }

  const byMediaSourceId = new Map<string, { node: MovieNode | EpisodeNode; file: CatalogFile }>();
  const viewChildren = new Map<string, CatalogNode[]>();
  const viewDescendants = new Map<string, CatalogNode[]>();
  const allDescendants: CatalogNode[] = [];
  const allLeavesAndSeries: CatalogNode[] = [];
  for (const view of views) {
    viewChildren.set(view.id, []);
    viewDescendants.set(view.id, []);
  }
  for (const node of byId.values()) {
    if (node.type === "CollectionFolder") continue;
    allDescendants.push(node);
    const isChild = node.type === "Movie" || node.type === "Series";
    if (isChild) allLeavesAndSeries.push(node);
    const isLeafNode = node.type === "Movie" || node.type === "Episode";
    const seenViews = new Set<string>();
    for (let i = 0; i < node.files.length; i++) {
      const file = node.files[i]!;
      if (isLeafNode) byMediaSourceId.set(id(naturalKeys.mediaSource(file.fileId)), { node, file });
      const vid = file.viewId;
      if (seenViews.has(vid)) continue;
      seenViews.add(vid);
      viewDescendants.get(vid)?.push(node);
      if (isChild) viewChildren.get(vid)?.push(node);
    }
  }
  return { views, byId, byMediaSourceId, viewChildren, viewDescendants, allDescendants, allLeavesAndSeries };
}

const structureCache = new WeakMap<CatalogSource, { idKey: string; revision: string; structure: CatalogStructure }>();

/** Revision-validated structure lookup. Never caches when `source.revision` is absent. */
export async function getStructure(idKey: string, source: CatalogSource): Promise<CatalogStructure> {
  if (!source.revision) {
    return source.snapshot ? buildStructure(idKey, source, await source.snapshot()) : buildStructure(idKey, source);
  }
  if (source.snapshot) {
    const rev = await source.revision();
    const cached = structureCache.get(source);
    if (cached && cached.idKey === idKey && cached.revision === rev) return cached.structure;
    const snap = await source.snapshot();
    const structure = await buildStructure(idKey, source, snap);
    if (snap.revision) {
      structureCache.set(source, { idKey, revision: snap.revision, structure });
    }
    return structure;
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const revBefore = await source.revision();
    const cached = structureCache.get(source);
    if (cached && cached.idKey === idKey && cached.revision === revBefore) return cached.structure;
    const structure = await buildStructure(idKey, source);
    const revAfter = await source.revision();
    if (revBefore === revAfter) {
      structureCache.set(source, { idKey, revision: revAfter, structure });
      return structure;
    }
  }
  throw new Error("Jellyfin catalog revision did not stabilize after concurrent updates");
}

export interface UserProgress {
  positionMs: number;
  durationMs: number;
  /** The viewer's watched state of the title (Jellyfin Played), not only of this position. */
  completed: boolean;
  lastWatchedAt: string;
}

/** Provider facts from the shared metadata enrichment (subset used by DTOs). */
export interface Enrichment {
  title?: string;
  year?: number;
  overview?: string;
  artworkUrl?: string;
  backdropUrl?: string;
  versionName?: string;
  qualityProfile?: string;
  metadataSnapshot?: {
    originalTitle?: string | null;
    tagline?: string | null;
    releaseDate?: string | null;
    runtimeMinutes?: number | null;
    genres?: readonly string[];
    certification?: string | null;
    rating?: number | null;
    externalIds?: Record<string, string>;
    externalId?: string;
    provider?: string;
    backdropPath?: string | null;
    logoPath?: string | null;
  };
  episode?: { title?: string; airDate?: string; overview?: string; runtimeMinutes?: number };
}

export type ServingBrowseItem = {
  fileId: string;
  itemKey: string;
  title?: string;
  kind?: string;
  versionId?: string;
  libraryId?: string;
  watched?: boolean;
  watchedAt?: string;
};

export type LazyEnricher = (
  items: ServingBrowseItem[],
  options?: { includeEpisodes?: boolean },
) => Promise<void>;

/** What one authenticated viewer may see. */
export class ViewerCatalog {
  readonly #filesCache = new Map<CatalogNode, CatalogFile[]>();
  readonly #enricher?: LazyEnricher;
  readonly #browseItems?: ReadonlyMap<string, ServingBrowseItem>;

  constructor(
    readonly structure: CatalogStructure,
    readonly visibleFiles: ReadonlySet<string>,
    readonly allowedLibraries: ReadonlySet<string>,
    readonly enrichment: Map<string, Enrichment>,
    readonly progress: ReadonlyMap<string, UserProgress>,
    readonly probe: (fileId: string) => MediaProbeDetail | undefined,
    enricher?: LazyEnricher,
    browseItems?: ReadonlyMap<string, ServingBrowseItem>,
  ) {
    this.#enricher = enricher;
    this.#browseItems = browseItems;
  }

  /** Lazily enrich only the files needed to render the given nodes. */
  async ensureEnriched(
    nodes: readonly CatalogNode[],
    options: { allFiles?: boolean; includeEpisodes?: boolean } = {},
  ): Promise<void> {
    if (!this.#enricher || nodes.length === 0) return;
    const needed = new Map<string, ServingBrowseItem>();
    const addFile = (file: CatalogFile | undefined, kind: "movie" | "series") => {
      if (!file || this.enrichment.has(file.fileId) || needed.has(file.fileId)) return;
      const original = this.#browseItems?.get(file.fileId);
      needed.set(file.fileId, original ?? { fileId: file.fileId, itemKey: file.itemKey, kind, versionId: file.versionId });
    };
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (node.type === "CollectionFolder") continue;
      const kind = node.type === "Movie" ? "movie" : "series";
      const nodeFiles = this.files(node);
      if (options.allFiles) {
        for (let f = 0; f < nodeFiles.length; f++) addFile(nodeFiles[f], kind);
      } else {
        addFile(nodeFiles[0], kind);
      }
      if (node.type === "Episode") addFile(this.files(node.season.series)[0], "series");
      else if (node.type === "Season") addFile(this.files(node.series)[0], "series");
    }
    if (needed.size === 0) return;
    await this.#enricher([...needed.values()], { includeEpisodes: options.includeEpisodes });
  }

  get views(): ViewNode[] {
    return this.structure.views.filter((view) => this.allowedLibraries.has(view.libraryId));
  }

  /** Visible files of a node, primary (lowest fileId) first. */
  files(node: CatalogNode): CatalogFile[] {
    let cached = this.#filesCache.get(node);
    if (!cached) {
      cached = [];
      for (let i = 0; i < node.files.length; i++) {
        const file = node.files[i]!;
        if (this.visibleFiles.has(file.fileId) && this.allowedLibraries.has(file.libraryId)) cached.push(file);
      }
      this.#filesCache.set(node, cached);
    }
    return cached;
  }

  visible(node: CatalogNode): boolean {
    return node.type === "CollectionFolder" ? this.allowedLibraries.has(node.libraryId) : this.files(node).length > 0;
  }

  /** Reverse lookup inside the viewer's grants only. */
  get(id: string): CatalogNode | null {
    const node = this.structure.byId.get(id);
    return node && this.visible(node) ? node : null;
  }

  /** The visible view that holds the node (first by file order). */
  viewOf(node: CatalogNode): ViewNode | null {
    if (node.type === "CollectionFolder") return node;
    const file = this.files(node)[0];
    return file ? (this.structure.byId.get(file.viewId) as ViewNode) : null;
  }

  enriched(node: CatalogNode): Enrichment {
    const file = this.files(node)[0];
    return (file && this.enrichment.get(file.fileId)) ?? {};
  }

  /** Latest progress over the node's visible files. */
  progressOf(node: MovieNode | EpisodeNode): UserProgress | null {
    let best: UserProgress | null = null;
    for (const file of this.files(node)) {
      const point = this.progress.get(file.fileId);
      if (point && (!best || point.lastWatchedAt > best.lastWatchedAt)) best = point;
    }
    return best;
  }

  seasons(series: SeriesNode): SeasonNode[] {
    return [...series.seasons.values()].filter((season) => this.visible(season)).sort((a, b) => a.number - b.number);
  }

  episodes(season: SeasonNode): EpisodeNode[] {
    return season.episodes.filter((episode) => this.visible(episode));
  }

  /** Direct children, in Jellyfin's default order. */
  children(node: CatalogNode): CatalogNode[] {
    if (node.type === "CollectionFolder") {
      const candidates = this.structure.viewChildren.get(node.id) ?? [];
      return candidates.filter((child) => this.files(child).some((file) => file.viewId === node.id));
    }
    if (node.type === "Series") return this.seasons(node);
    if (node.type === "Season") return this.episodes(node);
    return [];
  }

  /** Every visible item below a node (or below all views). */
  descendants(node: CatalogNode | null): CatalogNode[] {
    if (!node) return this.structure.allDescendants.filter((item) => this.visible(item));
    if (node.type === "CollectionFolder") {
      const candidates = this.structure.viewDescendants.get(node.id) ?? [];
      return candidates.filter((item) => this.files(item).some((file) => file.viewId === node.id));
    }
    if (node.type === "Series") {
      const seasons = this.seasons(node);
      return [...seasons, ...seasons.flatMap((season) => this.episodes(season))];
    }
    if (node.type === "Season") return this.episodes(node);
    return [];
  }
}

export interface ViewerCatalogOptions {
  enrich?: boolean;
  progress?: boolean;
  /** When true, resolves only allowed views (no serving browse/history/enrichment). */
  viewsOnly?: boolean;
  /** Optional normalized Jellyfin itemId to scope visibility to one target node. */
  targetId?: string;
}

/**
 * Build the catalog for one viewer. Grants come from the shared fail-closed
 * resolver; the serving plugin's browse result must also list each file.
 */
export async function buildViewerCatalog(
  idKey: string,
  source: CatalogSource,
  viewer: { userId: string; isAdmin: boolean },
  options: ViewerCatalogOptions = {},
): Promise<ViewerCatalog> {
  const structure = await getStructure(idKey, source);
  const serving = source.serving();
  if (!serving) return new ViewerCatalog(structure, new Set(), new Set(), new Map(), new Map(), source.probe);
  const libraryIds = [...await serving.resolveLibraryAccess(viewer.userId, viewer.isAdmin)];
  const allowed = new Set(libraryIds);
  if (options.viewsOnly) {
    return new ViewerCatalog(structure, new Set(), allowed, new Map(), new Map(), source.probe);
  }
  await serving.invoke("set-viewer", { userId: viewer.userId, libraries: libraryIds });

  const enrichment = new Map<string, Enrichment>();
  const lazyEnricher: LazyEnricher | undefined = serving.enrichItems
    ? async (toEnrich, enrichOpts) => {
        if (toEnrich.length === 0) return;
        try {
          const enriched = await serving.enrichItems!(toEnrich, undefined, enrichOpts);
          for (const value of enriched) {
            const item = value as Enrichment & { fileId?: string };
            if (typeof item.fileId === "string") enrichment.set(item.fileId, item);
          }
        } catch {
          // Metadata outages leave items browsable with catalog facts only.
        }
      }
    : undefined;

  // Fast targeted path when looking up a single leaf item (or any item without progress).
  const targetNode = options.targetId
    ? (structure.byId.get(options.targetId) ?? structure.byMediaSourceId.get(options.targetId)?.node)
    : undefined;
  const canTarget = targetNode !== undefined && (
    targetNode.type === "Movie"
    || targetNode.type === "Episode"
    || options.progress === false
  );
  if (options.targetId && !targetNode) {
    return new ViewerCatalog(structure, new Set(), allowed, enrichment, new Map(), source.probe, lazyEnricher);
  }

  let items: ServingBrowseItem[] | null = null;
  if (canTarget && targetNode && targetNode.type !== "CollectionFolder") {
    const candidateFiles = new Set<string>();
    for (const file of targetNode.files) {
      if (allowed.has(file.libraryId)) candidateFiles.add(file.fileId);
    }
    if (candidateFiles.size === 0) {
      return new ViewerCatalog(structure, new Set(), allowed, enrichment, new Map(), source.probe, lazyEnricher);
    }
    // Include one sibling file of the series for unmanaged episodes in a managed series so SeriesName enriches.
    if (targetNode.type === "Episode" && targetNode.season.series.files.length > 0) {
      const primary = targetNode.season.series.files.find((f) => allowed.has(f.libraryId));
      if (primary) candidateFiles.add(primary.fileId);
    }
    try {
      const lookupRes = await serving.invoke("lookup", { userId: viewer.userId, fileIds: [...candidateFiles] }) as {
        items?: ServingBrowseItem[];
      } | null;
      if (lookupRes && Array.isArray(lookupRes.items)) {
        items = lookupRes.items.filter((item) => typeof item.libraryId === "string" && allowed.has(item.libraryId));
      }
    } catch {
      // Custom/mock serving providers without `lookup` fall back to full `browse`.
    }
  }

  if (items === null) {
    const browse = await serving.invoke("browse", { userId: viewer.userId }) as {
      items?: ServingBrowseItem[];
    };
    items = (browse.items ?? []).filter((item) => typeof item.libraryId === "string" && allowed.has(item.libraryId));
  }
  const visible = new Set<string>();
  const browseItemsByFileId = new Map<string, ServingBrowseItem>();
  for (const item of items) {
    visible.add(item.fileId);
    browseItemsByFileId.set(item.fileId, item);
  }

  if (options.enrich !== false && lazyEnricher && items.length > 0) {
    await lazyEnricher(items);
  }

  const progress = new Map<string, UserProgress>();
  if (options.progress === false) {
    return new ViewerCatalog(structure, visible, allowed, enrichment, progress, source.probe, lazyEnricher, browseItemsByFileId);
  }

  // Always use viewer-wide history so reassigned movie files keep progress strictly on their owning title.
  const history = await serving.invoke("history", { userId: viewer.userId }).catch(() => ({ history: [] })) as {
    history?: Array<Partial<UserProgress> & { fileId?: string }>;
  };
  for (const point of history.history ?? []) {
    if (typeof point.fileId !== "string" || !visible.has(point.fileId)) continue;
    progress.set(point.fileId, {
      positionMs: Number(point.positionMs) || 0,
      durationMs: Number(point.durationMs) || 0,
      completed: point.completed === true,
      lastWatchedAt: typeof point.lastWatchedAt === "string" ? point.lastWatchedAt : "",
    });
  }
  // Watched state from serving wins over the position, so a manual mark, a
  // manual unwatch and a rewatch in progress all report the viewer's choice.
  const withProgress = new Set(items.filter((item) => progress.has(item.fileId)).map((item) => item.itemKey));
  for (const item of items) {
    if (typeof item.watched !== "boolean") continue;
    const point = progress.get(item.fileId);
    if (point) point.completed = item.watched;
    // Another version's saved position already carries the title's state.
    else if (item.watched && !withProgress.has(item.itemKey)) {
      progress.set(item.fileId, { positionMs: 0, durationMs: 0, completed: true, lastWatchedAt: typeof item.watchedAt === "string" ? item.watchedAt : "" });
    }
  }
  return new ViewerCatalog(structure, visible, allowed, enrichment, progress, source.probe, lazyEnricher, browseItemsByFileId);
}
