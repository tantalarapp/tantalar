/** Jellyfin browse, detail, search and home-row routes. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CatalogNode, EpisodeNode, MovieNode } from "./catalog.js";
import { foldText, searchMatcher } from "../collection-page.js";
import { fuzzyMatch, prepareFuzzy } from "../fuzzy-search.js";
import { registerEmbyItemRoutes } from "./emby.js";
import { baseItemDto, imageTags, itemName, mediaSources, queryResult, sortName, titleSortKey, type DtoContext } from "./dto.js";
import { normalizeJellyfinId } from "./ids.js";
import { queryListParam, queryParam, routeParam, type JellyfinRouteContext, type ViewerOptions } from "./server.js";

type Dto = Record<string, unknown>;

const list = (value: string | undefined) =>
  (value ?? "").split(/[,|]/).map((part) => part.trim()).filter((part) => part.length > 0);
const lowerSet = (value: string | undefined) => new Set(list(value).map((part) => part.toLowerCase()));
const bool = (value: string | undefined) => value?.toLowerCase() === "true";
function int(value: string | undefined, fallback: number, max = 10_000): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? Math.min(parsed, max) : fallback;
}

const userData = (dto: Dto) => (dto.UserData ?? {}) as Record<string, unknown>;
const played = (dto: Dto) => userData(dto).Played === true;
const resumable = (dto: Dto) => Number(userData(dto).PlaybackPositionTicks ?? 0) > 0;
const lastPlayed = (dto: Dto) => String(userData(dto).LastPlayedDate ?? "");

function compareBy(key: string): (a: Dto, b: Dto) => number {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const num = (value: unknown) => (typeof value === "number" ? value : -Infinity);
  switch (key) {
    case "sortname": return (a, b) => text(a.SortName).localeCompare(text(b.SortName));
    case "name": return (a, b) => text(a.Name).toLowerCase().localeCompare(text(b.Name).toLowerCase());
    case "datecreated": return (a, b) => text(a.DateCreated).localeCompare(text(b.DateCreated));
    case "premieredate": return (a, b) => text(a.PremiereDate).localeCompare(text(b.PremiereDate));
    case "productionyear": return (a, b) => num(a.ProductionYear) - num(b.ProductionYear);
    case "communityrating": return (a, b) => num(a.CommunityRating) - num(b.CommunityRating);
    case "runtime": return (a, b) => num(a.RunTimeTicks) - num(b.RunTimeTicks);
    case "datelastcontentadded": return (a, b) => text(a.DateLastMediaAdded ?? a.DateCreated).localeCompare(text(b.DateLastMediaAdded ?? b.DateCreated));
    case "dateplayed": return (a, b) => lastPlayed(a).localeCompare(lastPlayed(b)) || text(a.DateCreated).localeCompare(text(b.DateCreated));
    case "indexnumber": return (a, b) => num(a.IndexNumber) - num(b.IndexNumber);
    case "parentindexnumber": return (a, b) => num(a.ParentIndexNumber) - num(b.ParentIndexNumber);
    case "playcount": return (a, b) => num(userData(a).PlayCount) - num(userData(b).PlayCount);
    default: return () => 0;
  }
}

function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** As in Jellyfin: the item before, the item and the item after. Apps find the previous and the next episode in this way. */
function neighbours<T>(items: T[], item: unknown): T[] {
  const index = items.findIndex((candidate) => candidate === item);
  return index < 0 ? [] : items.slice(Math.max(0, index - 1), index + 2);
}

/** Apply `SortBy`/`SortOrder`; an empty `SortBy` keeps the natural order. */
function sortDtos(request: FastifyRequest, dtos: Dto[]): Dto[] {
  const keys = list(queryListParam(request, "SortBy")).map((key) => key.toLowerCase());
  if (keys.length === 0) return dtos;
  if (keys.includes("random")) return shuffled(dtos);
  const orders = list(queryListParam(request, "SortOrder")).map((order) => order.toLowerCase());
  const comparators = keys.map((key, index) => {
    const compare = compareBy(key);
    const descending = (orders[index] ?? orders[0]) === "descending";
    return (a: Dto, b: Dto) => (descending ? -compare(a, b) : compare(a, b));
  });
  return [...dtos].sort((a, b) => {
    for (const compare of comparators) {
      const result = compare(a, b);
      if (result !== 0) return result;
    }
    return String(a.SortName ?? "").localeCompare(String(b.SortName ?? ""));
  });
}

function page<T>(request: FastifyRequest, items: T[]) {
  const start = int(queryParam(request, "StartIndex"), 0, Number.MAX_SAFE_INTEGER);
  const limitRaw = queryParam(request, "Limit");
  const limit = limitRaw === undefined ? items.length : int(limitRaw, items.length);
  return { start, items: items.slice(start, start + limit) };
}

const isLeaf = (node: CatalogNode): node is MovieNode | EpisodeNode => node.type === "Movie" || node.type === "Episode";
const empty = () => queryResult([], 0, 0);

const ENRICHED_SORT_KEYS = new Set(["sortname", "name", "premieredate", "productionyear", "communityrating", "runtime"]);

export function registerItemRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  const contexts = new WeakMap<FastifyRequest, DtoContext>();
  /** Authenticate, build the viewer catalog; null after a reply was sent. */
  const viewerFor = async (request: FastifyRequest, reply: FastifyReply, options?: ViewerOptions): Promise<DtoContext | null> => {
    const user = await context.requireUser(request, reply);
    const ctx = user ? await context.viewer(user, options) : null;
    if (ctx) contexts.set(request, ctx);
    return ctx;
  };

  /** Lists carry `MediaStreams` and `MediaSources` only when `Fields` asks, and only for the items of the page. Zuno reads its 4K labels from them. */
  const withMediaFields = (handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await handler(request, reply);
    const fields = lowerSet(queryListParam(request, "Fields"));
    const ctx = contexts.get(request);
    if (!ctx || result === reply || (!fields.has("mediastreams") && !fields.has("mediasources"))) return result;
    const dtos = Array.isArray(result) ? result as Dto[] : (result as { Items?: Dto[] }).Items ?? [];
    const leaves = dtos.flatMap((dto) => {
      const node = ctx.catalog.get(String(dto.Id));
      return node && isLeaf(node) ? [{ dto, node }] : [];
    });
    // The names of the other versions of a title come from their own files.
    const versions = fields.has("mediasources") ? leaves.map((leaf) => leaf.node).filter((node) => ctx.catalog.files(node).length > 1) : [];
    if (versions.length > 0) await ctx.catalog.ensureEnriched(versions, { allFiles: true, includeEpisodes: versions.some((node) => node.type === "Episode") });
    for (const { dto, node } of leaves) {
      const sources = mediaSources(ctx, node, String(dto.Name));
      if (fields.has("mediasources")) dto.MediaSources = sources;
      if (fields.has("mediastreams")) dto.MediaStreams = sources[0]?.MediaStreams ?? [];
    }
    return result;
  };

  /** Resolve a client ID inside the viewer's grants; undefined for an absent value, null for 404. */
  const lookup = (ctx: DtoContext, raw: string | undefined): CatalogNode | null | undefined => {
    if (raw === undefined || raw === "") return undefined;
    const id = normalizeJellyfinId(raw);
    return id ? ctx.catalog.get(id) : null;
  };

  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "Not Found" });

  // ---- Views ----
  const views = async (request: FastifyRequest, reply: FastifyReply) => {
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const dtos = ctx.catalog.views.map((view) => baseItemDto(ctx, view));
    return queryResult(dtos, dtos.length, 0);
  };
  app.get("/UserViews", views);
  app.get("/Users/:userId/Views", views);

  // ---- Items query ----
  const items = withMediaFields(async (request: FastifyRequest, reply: FastifyReply) => {
    const include = lowerSet(queryListParam(request, "IncludeItemTypes"));
    const exclude = lowerSet(queryListParam(request, "ExcludeItemTypes"));
    const ids = list(queryListParam(request, "Ids"));
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const { catalog } = ctx;
    const parent = lookup(ctx, queryParam(request, "ParentId"));
    if (parent === null) return notFound(reply);
    const recursive = bool(queryParam(request, "Recursive"));
    let nodes: CatalogNode[];
    if (ids.length > 0) {
      nodes = ids.map((raw) => lookup(ctx, raw)).filter((node): node is CatalogNode => Boolean(node));
    } else if (parent) {
      nodes = recursive ? catalog.descendants(parent) : catalog.children(parent);
    } else {
      nodes = recursive ? catalog.descendants(null) : catalog.views;
    }
    nodes = nodes.filter((node) => (include.size === 0 || include.has(node.type.toLowerCase())) && !exclude.has(node.type.toLowerCase()));
    const mediaTypes = lowerSet(queryListParam(request, "MediaTypes"));
    if (mediaTypes.size > 0) nodes = nodes.filter((node) => isLeaf(node) && mediaTypes.has("video"));

    const filters = lowerSet(queryListParam(request, "Filters"));
    const isFavorite = queryParam(request, "IsFavorite");
    if (filters.has("isfavorite") || (isFavorite !== undefined && bool(isFavorite))) {
      // A show is one favourite: do not list each of its seasons and episodes too.
      nodes = nodes.filter((node) => (node.type === "Movie" || node.type === "Series") && ctx.isFavourite?.(node));
    } else if (isFavorite !== undefined) {
      nodes = nodes.filter((node) => !ctx.isFavourite?.(node));
    }
    const isFolder = (node: CatalogNode) => node.type === "CollectionFolder" || node.type === "Series" || node.type === "Season";
    if (filters.has("isfolder")) nodes = nodes.filter(isFolder);
    if (filters.has("isnotfolder")) nodes = nodes.filter((node) => !isFolder(node));
    if (context.emby) {
      const flag = (name: string) => queryParam(request, name);
      const folder = flag("IsFolder");
      if (folder !== undefined) nodes = nodes.filter((node) => isFolder(node) === bool(folder));
      // Specials are season 0. They are in their own season only, never between the other episodes.
      const special = flag("IsSpecialEpisode") ?? flag("IsStandaloneSpecial");
      if (special !== undefined) nodes = nodes.filter((node) => (node.type === "Episode" && node.season.number === 0) === bool(special));
      // Tantalar has no playlists that hold a title, and keeps no list of earlier searches.
      if (flag("ListItemIds") || bool(flag("WasSearched"))) nodes = [];
    }

    const term = (queryParam(request, "SearchTerm") ?? "").trim().toLowerCase();
    const startsWith = (queryParam(request, "NameStartsWith") ?? "").toLowerCase();
    const isPlayed = queryParam(request, "IsPlayed");
    const genres = lowerSet(queryListParam(request, "Genres"));
    const years = new Set(list(queryListParam(request, "Years")).map(Number));
    const sortKeys = list(queryListParam(request, "SortBy")).map((key) => key.toLowerCase());
    const defaultSort = sortKeys.length === 0 && !parent?.type.startsWith("Se") && ids.length === 0;
    const needsEnrichBeforePage = Boolean(
      term || startsWith || genres.size > 0 || years.size > 0
      || defaultSort || sortKeys.some((key) => ENRICHED_SORT_KEYS.has(key)),
    );
    const includeEpisodes = nodes.some((node) => node.type === "Episode");

    if (!needsEnrichBeforePage) {
      let pairs = nodes.map((node) => ({ node, dto: baseItemDto(ctx, node) }));
      if (filters.has("isplayed")) pairs = pairs.filter((pair) => played(pair.dto));
      if (filters.has("isunplayed")) pairs = pairs.filter((pair) => !played(pair.dto));
      if (filters.has("isresumable")) pairs = pairs.filter((pair) => resumable(pair.dto));
      if (isPlayed !== undefined) pairs = pairs.filter((pair) => played(pair.dto) === bool(isPlayed));
      if (sortKeys.length > 0 && !sortKeys.includes("random")) {
        // Primary sort uses non-enriched fields; expand the page window across any primary-key
        // ties so SortName tie-breaking uses authoritative provider titles.
        const orders = list(queryListParam(request, "SortOrder")).map((order) => order.toLowerCase());
        const primaryComparators = sortKeys.map((key, index) => {
          const compare = compareBy(key);
          const descending = (orders[index] ?? orders[0]) === "descending";
          return (a: Dto, b: Dto) => (descending ? -compare(a, b) : compare(a, b));
        });
        const comparePrimary = (a: Dto, b: Dto) => {
          for (const compare of primaryComparators) {
            const cmp = compare(a, b);
            if (cmp !== 0) return cmp;
          }
          return 0;
        };
        pairs.sort((a, b) => comparePrimary(a.dto, b.dto));
        const start = int(queryParam(request, "StartIndex"), 0, Number.MAX_SAFE_INTEGER);
        const limitRaw = queryParam(request, "Limit");
        const limit = limitRaw === undefined ? pairs.length : int(limitRaw, pairs.length);
        const end = Math.min(pairs.length, start + limit);
        if (start >= pairs.length || limit === 0) return queryResult([], pairs.length, start);
        let lo = start;
        while (lo > 0 && comparePrimary(pairs[lo - 1]!.dto, pairs[start]!.dto) === 0) lo--;
        let hi = end;
        while (hi < pairs.length && comparePrimary(pairs[hi]!.dto, pairs[end - 1]!.dto) === 0) hi++;
        const windowPairs = pairs.slice(lo, hi);
        await catalog.ensureEnriched(windowPairs.map((pair) => pair.node), { includeEpisodes });
        const enrichedWindow = windowPairs.map((pair) => baseItemDto(ctx, pair.node));
        const sortedWindow = sortDtos(request, enrichedWindow);
        return queryResult(sortedWindow.slice(start - lo, end - lo), pairs.length, start);
      }
      if (sortKeys.length > 0) {
        const nodeByDto = new Map(pairs.map((pair) => [pair.dto, pair.node]));
        const sortedDtos = sortDtos(request, pairs.map((pair) => pair.dto));
        pairs = sortedDtos.map((dto) => ({ node: nodeByDto.get(dto)!, dto }));
      }
      const paged = page(request, pairs);
      await catalog.ensureEnriched(paged.items.map((pair) => pair.node), { includeEpisodes });
      return queryResult(paged.items.map((pair) => baseItemDto(ctx, pair.node)), pairs.length, paged.start);
    }

    await catalog.ensureEnriched(nodes, { includeEpisodes });
    if (term) nodes = nodes.filter((node) => itemName(ctx, node).toLowerCase().includes(term));
    if (startsWith) nodes = nodes.filter((node) => sortName(itemName(ctx, node)).startsWith(startsWith));

    const hasDtoFilters = filters.has("isplayed") || filters.has("isunplayed") || filters.has("isresumable")
      || isPlayed !== undefined || genres.size > 0 || years.size > 0;
    if (!hasDtoFilters && sortKeys.length === 0) {
      let orderedNodes = nodes;
      if (defaultSort) {
        orderedNodes = nodes
          .map((node) => ({ node, key: titleSortKey(itemName(ctx, node)) }))
          .sort((a, b) => a.key.localeCompare(b.key))
          .map((entry) => entry.node);
      }
      const paged = page(request, orderedNodes);
      return queryResult(paged.items.map((node) => baseItemDto(ctx, node)), orderedNodes.length, paged.start);
    }

    let dtos = nodes.map((node) => baseItemDto(ctx, node));
    if (filters.has("isplayed")) dtos = dtos.filter(played);
    if (filters.has("isunplayed")) dtos = dtos.filter((dto) => !played(dto));
    if (filters.has("isresumable")) dtos = dtos.filter(resumable);
    if (isPlayed !== undefined) dtos = dtos.filter((dto) => played(dto) === bool(isPlayed));
    if (genres.size > 0) {
      dtos = dtos.filter((dto) => ((dto.Genres as string[] | undefined) ?? []).some((genre) => genres.has(genre.toLowerCase())));
    }
    if (years.size > 0) dtos = dtos.filter((dto) => years.has(Number(dto.ProductionYear)));

    if (defaultSort) {
      dtos = dtos.sort((a, b) => titleSortKey(String(a.Name)).localeCompare(titleSortKey(String(b.Name))));
    }
    dtos = sortDtos(request, dtos);
    const paged = page(request, dtos);
    return queryResult(paged.items, dtos.length, paged.start);
  });
  app.get("/Items", items);
  app.get("/Users/:userId/Items", items);

  // ---- Home rows ----
  const latest = withMediaFields(async (request: FastifyRequest, reply: FastifyReply) => {
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const parent = lookup(ctx, queryParam(request, "ParentId"));
    if (parent === null) return notFound(reply);
    const include = lowerSet(queryListParam(request, "IncludeItemTypes"));
    const limit = int(queryParam(request, "Limit"), 20, 200);
    const top = ctx.catalog.descendants(parent ?? null)
      .filter(isLeaf)
      .filter((node) => include.size === 0 || include.has(node.type.toLowerCase()))
      .filter((node) => ctx.catalog.progressOf(node)?.completed !== true)
      .map((node) => {
        const parsed = Date.parse(node.dateCreated);
        return { node, date: Number.isNaN(parsed) ? "" : new Date(parsed).toISOString() };
      })
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, limit)
      .map((entry) => entry.node);
    await ctx.catalog.ensureEnriched(top, { includeEpisodes: top.some((node) => node.type === "Episode") });
    // Jellyfin returns a plain array here, not a query result.
    return top.map((node) => baseItemDto(ctx, node));
  });
  app.get("/Items/Latest", latest);

  /** Findroid shows these titles at the top of its first page. As in Jellyfin, the order is random. */
  const suggestions = async (request: FastifyRequest, reply: FastifyReply) => {
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const include = lowerSet(queryListParam(request, "type"));
    const found = shuffled(ctx.catalog.descendants(null).filter((node) =>
      include.size === 0 ? node.type === "Movie" || node.type === "Series" : include.has(node.type.toLowerCase())))
      .slice(0, int(queryParam(request, "Limit"), 20, 200));
    await ctx.catalog.ensureEnriched(found, { includeEpisodes: found.some((node) => node.type === "Episode") });
    return queryResult(found.map((node) => baseItemDto(ctx, node)), found.length, 0);
  };
  app.get("/Items/Suggestions", suggestions);
  app.get("/Users/:userId/Suggestions", suggestions);
  app.get("/Users/:userId/Items/Latest", latest);

  const resume = withMediaFields(async (request: FastifyRequest, reply: FastifyReply) => {
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const parent = lookup(ctx, queryParam(request, "ParentId"));
    if (parent === null) return notFound(reply);
    const mediaTypes = lowerSet(queryListParam(request, "MediaTypes"));
    if (mediaTypes.size > 0 && !mediaTypes.has("video")) return empty();
    const include = lowerSet(queryListParam(request, "IncludeItemTypes"));
    const candidates = ctx.catalog.descendants(parent ?? null)
      .filter(isLeaf)
      .filter((node) => include.size === 0 || include.has(node.type.toLowerCase()))
      .flatMap((node) => {
        const point = ctx.catalog.progressOf(node);
        const isResumable = point && point.positionMs > 0 && !(point.durationMs > 0 && point.positionMs >= point.durationMs * 0.95);
        if (!isResumable) return [];
        const parsed = point.lastWatchedAt ? Date.parse(point.lastWatchedAt) : NaN;
        return [{ node, lastPlayedAt: Number.isNaN(parsed) ? "" : new Date(parsed).toISOString() }];
      })
      .sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt));
    const paged = page(request, candidates);
    const pagedNodes = paged.items.map((entry) => entry.node);
    await ctx.catalog.ensureEnriched(pagedNodes, { includeEpisodes: pagedNodes.some((node) => node.type === "Episode") });
    return queryResult(pagedNodes.map((node) => baseItemDto(ctx, node)), candidates.length, paged.start);
  });
  app.get("/UserItems/Resume", resume);
  app.get("/Users/:userId/Items/Resume", resume);

  const nextUp = withMediaFields(async (request: FastifyRequest, reply: FastifyReply) => {
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const { catalog } = ctx;
    const seriesFilter = lookup(ctx, queryParam(request, "seriesId"));
    const parent = lookup(ctx, queryParam(request, "ParentId"));
    if (seriesFilter === null || parent === null) return notFound(reply);
    if (seriesFilter && seriesFilter.type !== "Series") return empty();
    const candidates = seriesFilter ? [seriesFilter] : catalog.descendants(parent ?? null).filter((node) => node.type === "Series");
    // Findroid sends false: a started episode is already in its "Continue watching" row.
    const withStarted = queryParam(request, "enableResumable")?.toLowerCase() !== "false";
    const rows: Array<{ episode: EpisodeNode; at: string }> = [];
    for (const series of candidates) {
      if (series.type !== "Series") continue;
      const episodes = catalog.seasons(series).filter((season) => season.number > 0).flatMap((season) => catalog.episodes(season));
      let lastIndex = -1;
      let lastAt = "";
      episodes.forEach((episode, index) => {
        const point = catalog.progressOf(episode);
        if (point?.completed && point.lastWatchedAt >= lastAt) {
          lastAt = point.lastWatchedAt;
          lastIndex = index;
        }
      });
      // The page of one show always asks what to play, also before a first episode is finished.
      if (lastIndex < 0 && !seriesFilter) continue;
      const started = lastIndex < 0 && withStarted
        ? episodes.filter((episode) => (catalog.progressOf(episode)?.positionMs ?? 0) > 0)
          .sort((a, b) => catalog.progressOf(b)!.lastWatchedAt.localeCompare(catalog.progressOf(a)!.lastWatchedAt))[0]
        : undefined;
      const next = started ?? episodes.slice(lastIndex + 1).find((episode) => catalog.progressOf(episode)?.completed !== true);
      if (next && (withStarted || !resumable(baseItemDto(ctx, next)))) rows.push({ episode: next, at: lastAt });
    }
    rows.sort((a, b) => b.at.localeCompare(a.at));
    const paged = page(request, rows);
    const pagedEpisodes = paged.items.map((row) => row.episode);
    await catalog.ensureEnriched(pagedEpisodes, { includeEpisodes: true });
    return queryResult(pagedEpisodes.map((episode) => baseItemDto(ctx, episode)), rows.length, paged.start);
  });
  app.get("/Shows/NextUp", nextUp);
  if (context.emby) registerEmbyItemRoutes(app, context, { views, resume, nextUp, latest });

  // ---- Detail ----
  const detail = async (request: FastifyRequest, reply: FastifyReply) => {
    const rawId = routeParam(request, "itemId");
    const targetId = normalizeJellyfinId(rawId) ?? undefined;
    const ctx = await viewerFor(request, reply, { enrich: false, targetId });
    if (!ctx) return reply;
    const node = lookup(ctx, rawId);
    if (!node) return notFound(reply);
    await ctx.catalog.ensureEnriched([node], { allFiles: true });
    if (node.type === "Movie" || node.type === "Episode") {
      for (const file of ctx.catalog.files(node)) await context.deps.source.prepareProbe?.(file.fileId);
    }
    return baseItemDto(ctx, node, true);
  };
  app.get("/Items/:itemId", detail);
  app.get("/Users/:userId/Items/:itemId", detail);

  // ---- Shows ----
  app.get("/Shows/:seriesId/Seasons", async (request, reply) => {
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const series = lookup(ctx, routeParam(request, "seriesId"));
    if (!series || series.type !== "Series") return notFound(reply);
    const adjacent = lookup(ctx, queryParam(request, "adjacentTo"));
    const special = context.emby ? queryParam(request, "IsSpecialSeason") : undefined;
    const all = ctx.catalog.seasons(series).filter((season) => special === undefined || (season.number === 0) === bool(special));
    const seasons = adjacent === undefined ? all : neighbours(all, adjacent);
    await ctx.catalog.ensureEnriched([series, ...seasons], { includeEpisodes: false });
    const dtos = seasons.map((season) => baseItemDto(ctx, season));
    return queryResult(dtos, dtos.length, 0);
  });

  app.get("/Shows/:seriesId/Episodes", withMediaFields(async (request, reply) => {
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const series = lookup(ctx, routeParam(request, "seriesId"));
    if (!series || series.type !== "Series") return notFound(reply);
    const seasonRef = lookup(ctx, queryParam(request, "seasonId"));
    if (seasonRef === null) return notFound(reply);
    const seasonNumber = queryParam(request, "season");
    const seasons = ctx.catalog.seasons(series).filter((season) =>
      (seasonRef === undefined || season === seasonRef)
      && (seasonNumber === undefined || season.number === Number(seasonNumber)));
    // Every catalog episode has a file, so all listed episodes are playable.
    let episodes = seasons.flatMap((season) => ctx.catalog.episodes(season));
    // As in Jellyfin: drop the episodes before the item. An item that is not in the list leaves an empty list.
    const startItem = lookup(ctx, queryParam(request, "startItemId"));
    if (startItem !== undefined) {
      const index = episodes.findIndex((episode) => episode === startItem);
      episodes = index < 0 ? [] : episodes.slice(index);
    }
    const adjacent = lookup(ctx, queryParam(request, "adjacentTo"));
    if (adjacent !== undefined) episodes = neighbours(episodes, adjacent);
    // Shuffle in an app: the order is the order of playback.
    if (lowerSet(queryListParam(request, "sortBy")).has("random")) episodes = shuffled(episodes);
    const paged = page(request, episodes);
    await ctx.catalog.ensureEnriched(paged.items, { includeEpisodes: true });
    return queryResult(paged.items.map((episode) => baseItemDto(ctx, episode)), episodes.length, paged.start);
  }));

  // ---- Search ----
  app.get("/Search/Hints", async (request, reply) => {
    const ctx = await viewerFor(request, reply, { enrich: false });
    if (!ctx) return reply;
    const term = (queryParam(request, "searchTerm") ?? "").trim().toLowerCase();
    if (!term) return { SearchHints: [], TotalRecordCount: 0 };
    const found = searchMatcher(term);
    const include = lowerSet(queryListParam(request, "includeItemTypes"));
    const candidates = ctx.catalog.descendants(null)
      .filter((node) => node.type === "Movie" || node.type === "Series" || node.type === "Episode")
      .filter((node) => include.size === 0 || include.has(node.type.toLowerCase()));
    await ctx.catalog.ensureEnriched(candidates, { includeEpisodes: candidates.some((node) => node.type === "Episode") });
    let matches = candidates
      .filter((node) => found(itemName(ctx, node)))
      .map((node) => ({ node, sort: titleSortKey(itemName(ctx, node)), rank: 0 }))
      .sort((a, b) => a.sort.localeCompare(b.sort));
    if (matches.length === 0) {
      const fuzzy = prepareFuzzy(term);
      if (fuzzy) {
        matches = candidates
          .flatMap((node) => {
            const name = itemName(ctx, node);
            const hit = fuzzyMatch(fuzzy, foldText(name.toLocaleLowerCase()));
            return hit ? [{ node, sort: titleSortKey(name), rank: hit.distance * 4 + hit.position }] : [];
          })
          .sort((a, b) => a.rank - b.rank || a.sort.localeCompare(b.sort));
      }
    }
    const start = int(queryParam(request, "startIndex"), 0, Number.MAX_SAFE_INTEGER);
    const limit = int(queryParam(request, "limit"), 20, 200);
    const hints = matches.slice(start, start + limit).map(({ node }) => {
      const dto = baseItemDto(ctx, node);
      const tags = imageTags(ctx, node);
      return {
        ItemId: dto.Id,
        Id: dto.Id,
        Name: dto.Name,
        Type: dto.Type,
        IsFolder: dto.IsFolder,
        Artists: [],
        ...(dto.MediaType ? { MediaType: dto.MediaType } : {}),
        ...(dto.ProductionYear ? { ProductionYear: dto.ProductionYear } : {}),
        ...(dto.RunTimeTicks ? { RunTimeTicks: dto.RunTimeTicks } : {}),
        ...(dto.IndexNumber !== undefined ? { IndexNumber: dto.IndexNumber } : {}),
        ...(dto.ParentIndexNumber !== undefined ? { ParentIndexNumber: dto.ParentIndexNumber } : {}),
        ...(dto.SeriesName ? { Series: dto.SeriesName, SeriesId: dto.SeriesId } : {}),
        ...(tags.Primary ? { PrimaryImageTag: tags.Primary } : {}),
        ...(tags.Backdrop ? { BackdropImageTag: tags.Backdrop, BackdropImageItemId: dto.Id } : {}),
      };
    });
    return { SearchHints: hints, TotalRecordCount: matches.length };
  });

  // ---- Empty stubs (authenticated) ----
  const stub = (body: (request: FastifyRequest) => unknown) => async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    return body(request);
  };
  const emptyTheme = (request: FastifyRequest) => ({ OwnerId: routeParam(request, "itemId") ?? "", Items: [], TotalRecordCount: 0, StartIndex: 0 });
  app.get("/Items/:itemId/Similar", stub(empty));
  app.get("/Items/:itemId/SpecialFeatures", stub(() => []));
  app.get("/Items/:itemId/LocalTrailers", stub(() => []));
  // Zuno asks with the user in the path. The Emby routes have this address already.
  if (!context.emby) app.get("/Users/:userId/Items/:itemId/LocalTrailers", stub(() => []));
  app.get("/Users/:userId/Items/:itemId/Intros", stub(empty));
  app.get("/Items/:itemId/Intros", stub(empty));
  app.get("/Shows/Upcoming", stub(empty));
  app.get("/Items/:itemId/ThemeMedia", stub((request) => ({
    ThemeVideosResult: emptyTheme(request),
    ThemeSongsResult: emptyTheme(request),
    SoundtrackSongsResult: emptyTheme(request),
  })));
  app.get("/Items/Filters", stub(() => ({ Genres: [], Tags: [], OfficialRatings: [], Years: [] })));
  app.get("/Items/Filters2", stub(() => ({ Genres: [], Tags: [], AudioLanguages: [], SubtitleLanguages: [] })));
  app.get("/Items/:itemId/Collections", stub(empty));
  app.get("/Videos/:itemId/AdditionalParts", stub(empty));
  app.get("/Genres", stub(empty));
  app.get("/Persons", stub(empty));
  app.get("/Studios", stub(empty));
  app.get("/MediaSegments/:id", stub(empty));
}
