/**
 * Jellyfin DTOs. Builds `BaseItemDto`, `MediaSourceInfo` and
 * `MediaStream` shapes from the viewer catalog.
 *
 * No DTO carries a library root or a filesystem path: `Path` is omitted on
 * items, and a media source carries only a synthetic file name.
 */
import type { MediaProbeDetail, MediaProbeStream } from "../media-probe.js";
import {
  type CatalogFile,
  type CatalogNode,
  type EpisodeNode,
  type ImageType,
  type MovieNode,
  type SeasonNode,
  type SeriesNode,
  ViewerCatalog,
} from "./catalog.js";
import { embyStreamFields } from "./emby.js";
import { imageTag, jellyfinItemId, naturalKeys } from "./ids.js";

export interface DtoContext {
  /** The answers are for Emby apps. */
  emby?: boolean;
  serverId: string;
  idKey: string;
  catalog: ViewerCatalog;
  /** Is the title of this node in the viewer's Media favourites? */
  isFavourite?(node: CatalogNode): boolean;
}

/** 100-nanosecond ticks. */
export const ticks = (ms: number | undefined | null) =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.round(ms * 10_000) : undefined;

const isoDate = (value: string | null | undefined) => {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
};

export const sortName = (name: string) => name.toLowerCase().replace(/^(the|a|an)\s+/, "").trim();

/** Title for sorting. As in Jellyfin, numbers get leading zeros: 2 comes before 10. */
export const titleSortKey = (name: string) => sortName(name).replace(/\d+/g, (digits) => digits.padStart(10, "0"));

/** `SortName` as in Jellyfin: seasons and episodes sort by number, other items by title. */
function itemSortName(node: CatalogNode, name: string): string {
  if (node.type === "Season") return String(node.number).padStart(4, "0");
  if (node.type !== "Episode") return titleSortKey(name);
  const episode = node.episodeNumber === undefined ? "" : `${String(node.episodeNumber).padStart(4, "0")} - `;
  return `${String(node.season.number).padStart(3, "0")} - ${episode}${sortName(name)}`;
}

const PROVIDER_NAMES: Record<string, string> = { tmdb: "Tmdb", imdb: "Imdb", tvdb: "Tvdb" };
function providerIds(snapshot: { externalIds?: Record<string, string>; externalId?: string; provider?: string } | undefined) {
  const out: Record<string, string> = {};
  if (!snapshot) return out;
  const name = (key: string) => PROVIDER_NAMES[key.toLowerCase()] ?? key.charAt(0).toUpperCase() + key.slice(1);
  if (snapshot.provider && snapshot.externalId) out[name(snapshot.provider)] = snapshot.externalId;
  for (const [key, value] of Object.entries(snapshot.externalIds ?? {})) out[name(key)] = value;
  return out;
}

/** Image types this viewer may load for the node, with their HMAC tags. */
export function imageTags(ctx: DtoContext, node: CatalogNode): Partial<Record<ImageType, string>> {
  const out: Partial<Record<ImageType, string>> = {};
  const facts = ctx.catalog.enriched(node);
  const available: Record<ImageType, boolean> = node.type === "Movie"
    ? { Primary: Boolean(facts.artworkUrl), Backdrop: Boolean(facts.backdropUrl), Logo: Boolean(facts.metadataSnapshot?.logoPath) }
    : node.type === "Episode"
      ? { Primary: Boolean(facts.backdropUrl), Backdrop: false, Logo: false }
      : node.type === "Series" || node.type === "Season"
        ? {
            Primary: Boolean(facts.artworkUrl),
            Backdrop: node.type === "Series" && Boolean(node.artwork.Backdrop?.custom || facts.metadataSnapshot?.backdropPath),
            Logo: node.type === "Series" && Boolean(facts.metadataSnapshot?.logoPath),
          }
        : { Primary: false, Backdrop: false, Logo: false };
  for (const type of ["Primary", "Backdrop", "Logo"] as const) {
    const source = node.artwork[type];
    if (source && available[type]) out[type] = imageTag(ctx.idKey, node.id, type, source.revision);
  }
  return out;
}

function videoStream(probe: MediaProbeDetail | undefined) {
  return probe?.streams.find((stream) => stream.type === "video");
}

function streamDto(stream: MediaProbeStream, emby: boolean): Record<string, unknown> | null {
  const type = stream.type === "video" ? "Video" : stream.type === "audio" ? "Audio" : stream.type === "subtitle" ? "Subtitle" : null;
  if (!type) return null;
  const codec = (type === "Audio" ? stream.rawCodec ?? stream.codec : stream.codec) ?? "unknown";
  const language = stream.language;
  const display = type === "Video"
    ? [stream.height ? `${stream.height}p` : null, codec.toUpperCase(), stream.videoRangeType ?? stream.videoRange].filter(Boolean).join(" ")
    : [stream.title ?? language ?? "Unknown", codec.toUpperCase(), type === "Audio" && stream.channelLayout ? stream.channelLayout : null,
        stream.isDefault ? "Default" : null, stream.isForced ? "Forced" : null].filter(Boolean).join(" - ");
  return {
    Index: stream.index,
    Type: type,
    Codec: codec,
    ...(stream.codecTag ? { CodecTag: stream.codecTag } : {}),
    ...(language ? { Language: language } : {}),
    ...(stream.title ? { Title: stream.title } : {}),
    DisplayTitle: display,
    IsDefault: stream.isDefault,
    IsForced: stream.isForced,
    IsHearingImpaired: stream.isHearingImpaired ?? false,
    IsOriginal: stream.isOriginal ?? false,
    IsExternal: false,
    IsInterlaced: stream.isInterlaced ?? false,
    ...(stream.profile ? { Profile: stream.profile } : {}),
    ...(stream.level !== undefined ? { Level: stream.level } : {}),
    ...(stream.bitrateKbps ? { BitRate: Math.round(stream.bitrateKbps * 1000) } : {}),
    ...(type === "Video" ? {
      ...(stream.width ? { Width: stream.width } : {}),
      ...(stream.height ? { Height: stream.height } : {}),
      ...(stream.aspectRatio ? { AspectRatio: stream.aspectRatio } : {}),
      ...(stream.avgFrameRate ? { AverageFrameRate: stream.avgFrameRate } : {}),
      ...(stream.realFrameRate ? { RealFrameRate: stream.realFrameRate } : {}),
      ...(stream.bitDepth ? { BitDepth: stream.bitDepth } : {}),
      ...(stream.pixelFormat ? { PixelFormat: stream.pixelFormat } : {}),
      ...(stream.colorTransfer ? { ColorTransfer: stream.colorTransfer } : {}),
      ...(stream.colorPrimaries ? { ColorPrimaries: stream.colorPrimaries } : {}),
      ...(stream.colorSpace ? { ColorSpace: stream.colorSpace } : {}),
      VideoRange: stream.videoRange ?? "SDR",
      VideoRangeType: stream.videoRangeType ?? "SDR",
    } : { VideoRange: "Unknown", VideoRangeType: "Unknown" }),
    ...(type === "Audio" ? {
      ...(stream.channels ? { Channels: stream.channels } : {}),
      ...(stream.channelLayout ? { ChannelLayout: stream.channelLayout } : {}),
      ...(stream.sampleRate ? { SampleRate: stream.sampleRate } : {}),
    } : {}),
    IsTextSubtitleStream: type === "Subtitle" && stream.isText === true,
    SupportsExternalStream: type === "Subtitle" && stream.isText === true,
    ...(emby ? embyStreamFields(stream) : {}),
  };
}

/** One `MediaSourceInfo` per visible file of a movie or episode. */
export function mediaSources(ctx: DtoContext, node: MovieNode | EpisodeNode, name: string): Array<Record<string, unknown>> {
  return ctx.catalog.files(node).map((file: CatalogFile) => {
    const probe = ctx.catalog.probe(file.fileId);
    const streams = (probe?.streams ?? []).map((stream) => streamDto(stream, ctx.emby === true)).filter((stream): stream is Record<string, unknown> => stream !== null);
    const id = jellyfinItemId(ctx.idKey, naturalKeys.mediaSource(file.fileId));
    const audio = streams.filter((stream) => stream.Type === "Audio");
    const defaultAudio = audio.find((stream) => stream.IsDefault) ?? audio[0];
    const facts = ctx.catalog.enrichment.get(file.fileId);
    return {
      Protocol: "File",
      Id: id,
      Path: `${id}.${file.container}`,
      Type: "Default",
      Container: file.container,
      ...(probe?.sizeBytes ? { Size: probe.sizeBytes } : {}),
      Name: facts?.versionName && facts.versionName !== "Unavailable version" ? facts.versionName
        : file.quality && file.quality !== "unknown" ? file.quality : name,
      IsRemote: false,
      ...(ticks(probe?.durationMs) ? { RunTimeTicks: ticks(probe?.durationMs) } : {}),
      ...(probe?.bitrateKbps ? { Bitrate: Math.round(probe.bitrateKbps * 1000) } : {}),
      ReadAtNativeFramerate: false,
      IgnoreDts: false,
      IgnoreIndex: false,
      GenPtsInput: false,
      SupportsTranscoding: true,
      SupportsDirectStream: true,
      SupportsDirectPlay: true,
      IsInfiniteStream: false,
      RequiresOpening: false,
      RequiresClosing: false,
      RequiresLooping: false,
      SupportsProbing: true,
      TranscodingSubProtocol: "http",
      HasSegments: false,
      VideoType: "VideoFile",
      MediaStreams: streams,
      MediaAttachments: [],
      Formats: [],
      ...(defaultAudio ? { DefaultAudioStreamIndex: defaultAudio.Index } : {}),
      ...(ctx.emby ? {
        ItemId: node.id,
        Chapters: [],
        HasMixedProtocols: false,
        RequiredHttpHeaders: {},
        AddApiKeyToDirectStreamUrl: false,
        TranscodingSubProtocol: undefined,
      } : {}),
    };
  });
}

function userData(ctx: DtoContext, node: CatalogNode, id: string): Record<string, unknown> {
  const base = { IsFavorite: ctx.isFavourite?.(node) ?? false, Key: id, ItemId: id };
  if (node.type === "Movie" || node.type === "Episode") {
    const point = ctx.catalog.progressOf(node);
    const played = point?.completed === true;
    // A rewatch keeps Played and still resumes; a position at the end does not resume.
    const resumable = point && point.positionMs > 0 && !(point.durationMs > 0 && point.positionMs >= point.durationMs * 0.95);
    return {
      PlaybackPositionTicks: resumable ? ticks(point.positionMs) ?? 0 : 0,
      ...(resumable && point.durationMs > 0 ? { PlayedPercentage: Math.min(100, (point.positionMs / point.durationMs) * 100) } : {}),
      PlayCount: played ? 1 : 0,
      Played: played,
      ...(point?.lastWatchedAt ? { LastPlayedDate: isoDate(point.lastWatchedAt) } : {}),
      ...base,
    };
  }
  const episodes = node.type === "Series" ? ctx.catalog.seasons(node).flatMap((season) => ctx.catalog.episodes(season))
    : node.type === "Season" ? ctx.catalog.episodes(node) : ctx.catalog.descendants(node).filter((item): item is EpisodeNode | MovieNode =>
      item.type === "Episode" || item.type === "Movie");
  const unplayed = episodes.filter((episode) => ctx.catalog.progressOf(episode)?.completed !== true).length;
  return {
    PlaybackPositionTicks: 0,
    PlayCount: 0,
    Played: episodes.length > 0 && unplayed === 0,
    UnplayedItemCount: unplayed,
    ...base,
  };
}

function seriesOf(node: CatalogNode): SeriesNode | null {
  return node.type === "Series" ? node : node.type === "Season" ? node.series : node.type === "Episode" ? node.season.series : null;
}

/** Display name for a series: provider name when known, else the catalog title. */
export function seriesName(ctx: DtoContext, series: SeriesNode): string {
  return ctx.catalog.enriched(series).title ?? series.name;
}

export function itemName(ctx: DtoContext, node: CatalogNode): string {
  const facts = ctx.catalog.enriched(node);
  if (node.type === "Movie") return facts.title ?? node.name;
  if (node.type === "Series") return seriesName(ctx, node);
  if (node.type === "Episode") return facts.episode?.title ?? node.name;
  return node.name;
}

/** `BaseItemDto` for a node. `detail` adds media sources and streams. */
export function baseItemDto(ctx: DtoContext, node: CatalogNode, detail = false): Record<string, unknown> {
  const { catalog } = ctx;
  const id = node.id;
  const name = itemName(ctx, node);
  const facts = catalog.enriched(node);
  const snapshot = facts.metadataSnapshot;
  const tags = imageTags(ctx, node);
  const dto: Record<string, unknown> = {
    Name: name,
    ServerId: ctx.serverId,
    Id: id,
    Type: node.type,
    MediaType: node.type === "Movie" || node.type === "Episode" ? "Video" : ctx.emby ? undefined : "Unknown",
    IsFolder: node.type === "CollectionFolder" || node.type === "Series" || node.type === "Season",
    SortName: itemSortName(node, name),
    DateCreated: isoDate(node.dateCreated),
    LocationType: "FileSystem",
    ImageTags: { ...(tags.Primary ? { Primary: tags.Primary } : {}), ...(tags.Logo ? { Logo: tags.Logo } : {}) },
    BackdropImageTags: tags.Backdrop ? [tags.Backdrop] : [],
    CanDownload: node.type === "Movie" || node.type === "Episode",
    CanDelete: false,
    UserData: userData(ctx, node, id),
  };

  // The Android TV app stops when it opens a library without this ID.
  if (dto.IsFolder) dto.DisplayPreferencesId = id;

  if (node.type === "CollectionFolder") {
    dto.CollectionType = node.collectionType;
    dto.ChildCount = catalog.children(node).length;
    // The tabs that an Emby app shows for a library. Its library page does not open without them.
    if (ctx.emby) dto.Subviews = node.collectionType === "tvshows" ? ["series", "episodes"] : ["movies"];
    return dto;
  }

  const view = catalog.viewOf(node);
  const series = seriesOf(node);
  if (node.type === "Movie" || node.type === "Series") {
    if (view) dto.ParentId = view.id;
    const year = facts.year ?? (node.type === "Movie" ? node.year : undefined);
    if (year) dto.ProductionYear = year;
    const premiere = isoDate(snapshot?.releaseDate);
    if (premiere) dto.PremiereDate = premiere;
    if (facts.overview) {
      dto.Overview = facts.overview;
    } else if (node.type === "Movie" && node.unmatched) {
      dto.Overview = "Unmatched library file. Match this file in Tantalar Control for metadata and artwork.";
    }
    if (node.type === "Movie" && node.unmatched) {
      dto.Tags = ["Unmatched"];
    }
    dto.Taglines = snapshot?.tagline ? [snapshot.tagline] : [];
    dto.Genres = [...(snapshot?.genres ?? [])];
    if (typeof snapshot?.rating === "number") dto.CommunityRating = snapshot.rating;
    if (snapshot?.certification) dto.OfficialRating = snapshot.certification;
    if (snapshot?.originalTitle) dto.OriginalTitle = snapshot.originalTitle;
    dto.ProviderIds = node.type === "Movie" && node.unmatched ? {} : providerIds(snapshot);
  }

  if (node.type === "Movie" || node.type === "Episode") {
    const files = catalog.files(node);
    const primary = files[0]!;
    const probe = catalog.probe(primary.fileId);
    const video = videoStream(probe);
    dto.VideoType = "VideoFile";
    dto.Container = primary.container;
    dto.PlayAccess = "Full";
    const minutes = node.type === "Episode" ? facts.episode?.runtimeMinutes : snapshot?.runtimeMinutes;
    const runtime = ticks(probe?.durationMs) ?? ticks(minutes ? minutes * 60_000 : undefined);
    if (runtime) dto.RunTimeTicks = runtime;
    if (video?.width) dto.Width = video.width;
    if (video?.height) dto.Height = video.height;
    dto.HasSubtitles = (probe?.streams ?? []).some((stream) => stream.type === "subtitle");
    dto.MediaSourceCount = files.length;
    if (detail) {
      const sources = mediaSources(ctx, node, name);
      dto.MediaSources = sources;
      dto.MediaStreams = sources[0]?.MediaStreams ?? [];
    }
  }

  if (series) {
    const seriesDisplay = seriesName(ctx, series);
    const seriesTags = imageTags(ctx, series);
    if (node.type !== "Series") {
      dto.SeriesId = series.id;
      dto.SeriesName = seriesDisplay;
      if (seriesTags.Primary) dto.SeriesPrimaryImageTag = seriesTags.Primary;
      if (seriesTags.Logo) {
        dto.ParentLogoItemId = series.id;
        dto.ParentLogoImageTag = seriesTags.Logo;
      }
    }
    if (node.type === "Series") {
      const seasons = catalog.seasons(node);
      dto.ChildCount = seasons.length;
      dto.RecursiveItemCount = seasons.reduce((sum, season) => sum + catalog.episodes(season).length, 0);
      dto.DateLastMediaAdded = isoDate(seasons.flatMap((season) => catalog.episodes(season))
        .reduce((newest, episode) => (episode.dateCreated > newest ? episode.dateCreated : newest), node.dateCreated));
    } else if (node.type === "Season") {
      dto.ParentId = series.id;
      dto.IndexNumber = node.number;
      dto.ChildCount = catalog.episodes(node).length;
      dto.RecursiveItemCount = dto.ChildCount;
      dto.ProductionYear = facts.year;
      if (!dto.ProductionYear) delete dto.ProductionYear;
    } else if (node.type === "Episode") {
      const season: SeasonNode = node.season;
      dto.ParentId = season.id;
      dto.SeasonId = season.id;
      dto.SeasonName = season.name;
      dto.ParentIndexNumber = season.number;
      if (node.episodeNumber !== undefined) dto.IndexNumber = node.episodeNumber;
      if (node.episodeNumberEnd !== undefined) dto.IndexNumberEnd = node.episodeNumberEnd;
      const premiere = isoDate(facts.episode?.airDate);
      if (premiere) {
        dto.PremiereDate = premiere;
        dto.ProductionYear = new Date(premiere).getUTCFullYear();
      }
      if (facts.episode?.overview) dto.Overview = facts.episode.overview;
      dto.ProviderIds = {};
    }
  }
  return dto;
}

/** Jellyfin list envelope. */
export function queryResult(items: unknown[], total: number, startIndex: number) {
  return { Items: items, TotalRecordCount: total, StartIndex: startIndex };
}
