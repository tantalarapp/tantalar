/**
 * Typed client for the serving HTTP surface.
 * All calls use cookie-session auth (same-origin through the Vite dev proxy
 * or the server's static hosting in production).
 */

import { airplayPickerSupported } from "./player/engine";
import { formatUpcomingTime } from "./date";
import { recordServerClock } from "./server-clock";
import type {
  BrowserCapabilities as PlayerCapabilities,
  EpisodeMetadata,
  FlowCatalog,
  FlowDefinition,
  FlowDryRunSample,
  FlowKind,
  FlowListResponse,
  FlowRecord,
  FlowRunListResponse,
  FlowRunRecord,
  FlowValidationIssue,
  MediaMetadataSnapshot,
  WireguardProfilePreview,
} from "@tantalar/contracts";
import type { ActivityCategory, ActivityPage, ActivityTimeline, TitleHistory, UpdateHistory, UpdateStatus } from "@tantalar/contracts";

/** Visual Flows list query (`GET /api/v1/flows`). */
export interface FlowListParams {
  search?: string;
  status?: "enabled" | "paused";
  kind?: FlowKind;
  sort?: "name" | "updatedAt" | "lastRunAt" | "runs7d";
  dir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

/** Body of `POST /api/v1/flows` and `PUT /api/v1/flows/:id`. */
export interface FlowInput {
  name: string;
  description: string;
  enabled?: boolean;
  definition: FlowDefinition;
}

/** Error thrown by the client; flow writes carry validator or policy issues. */
export type ApiError = Error & { status?: number; code?: string; issues?: FlowValidationIssue[] };

function flowQuery(params: FlowListParams): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

export interface MetadataReview {
  readonly token: string;
  readonly changes: ReadonlyArray<{ label: string; before: string; after: string }>;
}

export type EpisodePresentation = Partial<EpisodeMetadata> & { readonly episodeKey: string; readonly title: string; readonly artworkUrl?: string;
  /** Added for one file. The provider does not list it, so nothing searches for it. */
  readonly local?: true };

function explorerParams(query: import("./admin/DenseGrid").ExplorerQuery) {
  return new URLSearchParams({ explorer: "1", search: query.search, sort: query.sort, desc: String(query.desc), page: String(query.page), pageSize: String(query.pageSize), ...Object.fromEntries(Object.entries(query.filters).map(([key, value]) => [`filter_${key}`, value])) });
}

export interface VersionPresentation {
  readonly versionId?: string;
  readonly versionName?: string;
  readonly showVersionBadge?: boolean;
}
export interface MoviePresentation extends VersionPresentation {
  readonly episode?: EpisodePresentation;
  readonly qualityProfile?: string;
  readonly year?: number | null;
  readonly overview?: string;
  readonly artworkUrl?: string;
  readonly backdropUrl?: string;
  readonly metadataSnapshot?: Omit<MediaMetadataSnapshot, "artworkUrl">;
}

export interface LibraryItem extends MoviePresentation {
  readonly fileId: string;
  readonly itemKey: string;
  readonly title: string;
  readonly kind: "series" | "movie";
  readonly libraryId: string;
  /** Video codec of the file, for example "hevc" or "h264". */
  readonly videoCodec?: string;
  /** Rows that stand for several files: their different video codecs. */
  readonly videoCodecs?: readonly string[];
  /** The name of the file, or of one of the files, says Blu-ray remux. */
  readonly bluRayRemux?: boolean;
  /** Series page rows: the number of visible files of the show. */
  readonly episodeCount?: number;
  /** Show rows: the visible file whose title metadata the row shows, when it is not the file that plays. */
  readonly metadataFileId?: string;
  /** Show rows with a `metadataFileId`: the episode and version of `fileId`. The other keys belong to the metadata file. */
  readonly plays?: { readonly itemKey: string; readonly versionId?: string };
  /**
   * The signed-in viewer's watched state: one movie with every version, or
   * one episode. A series row is watched when every visible file is.
   */
  readonly watched?: boolean;
  /** Show rows: the file IDs and title keys in the viewer's Favourites that the row stands for. */
  readonly savedAs?: readonly string[];
  /** Series page rows: visible files that are watched. */
  readonly watchedCount?: number;
  /** Last completion, ISO time. */
  readonly watchedAt?: string;
  /** Last manual unwatch, ISO time. */
  readonly unwatchedAt?: string;
}

/** One visible file of a show. Imported files carry the numbers and name from their file. */
export interface SeriesEpisode extends LibraryItem {
  readonly seasonNumber?: number;
  readonly episodeNumber?: number;
  /** The last episode of a file that holds several episodes. */
  readonly episodeNumberEnd?: number;
  readonly fileName?: string;
}

/** The Media search. `total` counts every title that matches; `items` holds the closest ones. */
export interface LibrarySearchResult {
  readonly items: readonly LibraryItem[];
  readonly total: number;
  readonly people: ReadonlyArray<{ readonly name: string; readonly fileId: string; readonly titles: number }>;
  /** The closest person is closer to the text than the closest title. */
  readonly peopleFirst: boolean;
}

export interface Collection {
  readonly name: string;
  readonly fileIds: readonly string[];
}

export interface ContinueWatchingEntry {
  readonly fileId: string;
  readonly positionMs: number;
  readonly durationMs: number;
  /** Episode number to play from the beginning, even without episode metadata. */
  readonly nextEpisode?: string;
}

/** One Home discovery shelf: the file that each title plays, in shelf order. */
export interface DiscoveryShelf {
  readonly id: string;
  readonly title: string;
  readonly fileIds: readonly string[];
}

export interface DiscoveryResult {
  readonly shelves: readonly DiscoveryShelf[];
  readonly items: readonly LibraryItem[];
  /** Distinct titles: shows grouped as on the Series page. */
  readonly totals?: { readonly movie: number; readonly series: number };
}

export interface UpcomingRelease {
  readonly itemKey: string;
  readonly kind: "series" | "movie";
  readonly title: string;
  /** A day, YYYY-MM-DD. */
  readonly date: string;
  readonly episodeKey?: string;
  readonly episodeTitle?: string;
}

export interface BrowseResult {
  readonly total?: number;
  readonly facets?: Record<string, string[]>;
  readonly items: readonly LibraryItem[];
  readonly collections: readonly Collection[];
  readonly continueWatching: readonly ContinueWatchingEntry[];
  /** Home only: the first file of each title on a shelf, in browse order. */
  readonly shelves?: { readonly library: readonly string[]; readonly movies: readonly string[]; readonly series: readonly string[] };
  /** Home only: this account may not see any library. */
  readonly noAccess?: boolean;
  /** Home only: distinct visible titles per kind. */
  readonly titleTotals?: { readonly movie: number; readonly series: number };
  /** Explorer pages: the offset of each title initial in the full sorted result (title order only). */
  readonly index?: { readonly initials: Readonly<Record<string, number>> };
}

/** A title like the open one, with what the two titles share. */
export interface RelatedItem extends LibraryItem {
  readonly relatedBy: { readonly genres: readonly string[]; readonly directors: readonly string[]; readonly cast: readonly string[] };
}

export interface WatchHistoryEntry {
  readonly fileId: string;
  readonly title: string;
  readonly kind: "series" | "movie";
  readonly positionMs: number;
  readonly durationMs: number;
  readonly completed: boolean;
  readonly lastWatchedAt: string;
  readonly artworkUrl: string | null;
}

export interface WatchHistoryResult {
  readonly history: readonly WatchHistoryEntry[];
}

export type { PlaybackDecision, PlaybackPreferences, BrowserCapabilities as PlayerCapabilities } from "@tantalar/contracts";

export interface PlaybackPolicy {
  readonly preferDirectPlay: boolean;
  readonly localBitrateKbps: number;
  readonly remoteBitrateKbps: number;
  readonly maxConcurrentTranscodes: number;
  readonly hardwareAcceleration: string;
  readonly defaultAudioLanguage: string;
  readonly defaultSubtitleLanguage: string;
  readonly subtitleMode: "manual" | "always" | "off";
  readonly transcodeCacheMaxBytes: number;
  readonly idleTimeoutMs: number;
}

export interface PlaybackAdminSession {
  readonly sessionId: string;
  readonly fileId: string;
  readonly title: string;
  readonly viewer: string;
  readonly client: string;
  readonly network: "local" | "remote";
  readonly mode: "direct" | "hls";
  readonly state: "playing" | "waiting" | "transcoding" | "ended";
  readonly positionMs: number;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly closeReason: string | null;
  readonly workerAlive: boolean;
  readonly videoEncoder?: string;
  readonly maxBitrateKbps: number;
}

export type FfmpegStatus = "available" | "missing" | "not-executable" | "probe-failed";

export interface PlaybackGpu {
  readonly index: number;
  readonly name: string;
  readonly utilization: number | null;
  readonly encoder: number | null;
  readonly decoder: number | null;
  readonly usedMiB: number | null;
  readonly totalMiB: number | null;
  readonly history: readonly { at: number; value: number | null }[];
}

export interface PlaybackAdminSnapshot {
  readonly gpu?: { readonly hardwareEncoder: string | null; readonly devices: readonly PlaybackGpu[] };
  readonly policy: PlaybackPolicy;
  readonly sessions: readonly PlaybackAdminSession[];
  readonly probe: {
    readonly available: boolean;
    readonly status?: FfmpegStatus;
    readonly version: string | null;
    readonly hardwareAcceleration: readonly string[];
    readonly encoders: readonly string[];
  };
  readonly storage: { readonly contained: boolean; readonly freeBytes: number | null; readonly totalBytes: number | null };
}

export interface PlaybackDecisionPreview {
  readonly fileId: string;
  readonly title: string;
  readonly mode: "direct" | "hls";
  readonly reason: string;
  readonly video: string;
  readonly audio: string;
  readonly subtitles: PlaybackPolicy["subtitleMode"];
  readonly maxBitrateKbps: number;
  readonly network: "local" | "remote";
}

export interface SubtitleTrack {
  readonly trackId: string;
  readonly lang: string;
  readonly format: "srt" | "vtt" | "ass" | "pgs";
  readonly source: "embedded" | "external";
  /** Disk tracks name themselves, for example "English SDH". */
  readonly label?: string;
  readonly default?: boolean;
  readonly forced?: boolean;
  readonly hearingImpaired?: boolean;
}

export interface ResumePoint {
  readonly userId: string;
  readonly fileId: string;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly updatedAt: string;
}

export interface ActivityFilters {
  /** Include security audit entries. */
  readonly audit?: boolean;
  readonly typePrefix?: string;
  readonly subject?: string;
  readonly correlationId?: string;
  readonly category?: ActivityCategory;
  readonly from?: string;
  /** Exclusive. */
  readonly to?: string;
  readonly asOf?: string;
  readonly search?: string;
  readonly sort?: string;
  readonly desc?: boolean;
  readonly page?: number;
  readonly pageSize?: number;
}

function activityParams(filters: ActivityFilters): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === false || value === "") continue;
    params.set(key, value === true ? "1" : String(value));
  }
  return params.toString();
}

/** Event envelope shape used by the Activity/Trajectory view. */
export interface TrajectoryEvent {
  readonly eventId: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly producer: string;
  readonly subject?: string;
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly payload: Record<string, unknown>;
}

/** Library definition row (core service). */
export interface LibraryRecord {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
  readonly kind: "series" | "movie" | "mixed";
  readonly enabled: boolean;
  readonly createdAt: string;
}

/** Result of GET /api/v1/libraries/validate. `access` is absent when the root folder is missing. */
export interface LibraryValidation {
  readonly library: LibraryRecord;
  readonly ok: boolean;
  readonly issues: ReadonlyArray<{ code: string; detail: string }>;
  readonly device?: number;
  readonly access?: {
    readonly read: boolean;
    readonly write: boolean;
    readonly writeBlockedBy?: "read_only_mount" | "permission";
  };
}

/** Latest background scan of one library (GET /api/v1/libraries/scans). */
export interface LibraryScanStatus {
  readonly libraryId: string;
  readonly state: "idle" | "running" | "succeeded" | "partial" | "failed" | "blocked" | "skipped" | "interrupted";
  readonly runId: string | null;
  readonly trigger: "manual" | "scheduled" | "retry" | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly outcome: string | null;
  readonly error: string | null;
  readonly counts: {
    readonly checked: number;
    readonly discovered: number;
    readonly existing: number;
    readonly missingRemoved: number;
    readonly skipped: number;
  } | null;
  /** The scan kept the records of missing files of this number of titles. `names` has a few of the titles, and `list` is the mark of all the files. */
  readonly missing?: { readonly titles: number; readonly names: ReadonlyArray<string>; readonly list: string } | null;
  /**
   * Live progress while `state` is "running", from server memory; null otherwise.
   * discovering: `found` grows, `total` is null. cataloguing: `checked` of `total`.
   */
  readonly progress: {
    readonly phase: "discovering" | "cataloguing";
    readonly found: number;
    readonly checked: number;
    readonly total: number | null;
  } | null;
}

/** One page of the admin folder browser for library roots (directories only). */
export interface LibraryFolderListing {
  /** Trusted media folders. `available: false` means the folder is not mounted. */
  readonly roots: ReadonlyArray<{ readonly path: string; readonly available: boolean }>;
  /** The listed folder; null when the listing shows the roots. */
  readonly path: string | null;
  /** The folder above `path` inside the roots; null at a root. */
  readonly parent: string | null;
  readonly folders: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  /** True when more matching folders exist than the server returned. */
  readonly truncated: boolean;
}

/** Imported media catalog row. */
export interface CatalogItem extends MoviePresentation {
  readonly title?: string;
  readonly fileId: string;
  readonly libraryId: string;
  readonly itemKey: string;
  readonly path: string;
  readonly quality: string;
  readonly videoCodec?: string;
  /** The name says that this is a Blu-ray remux. */
  readonly bluRayRemux?: boolean;
  readonly method: "hardlink" | "copy" | "existing";
  readonly importedAt: string;
  /** False while the file keeps the `existing:` key of an unidentified scan. */
  readonly matched?: boolean;
  /** Opaque id shared by every file of one suspected duplicate group, the same id as File issues. Sent only with `includeDuplicates` or `duplicate`, and only for a file with a suspected copy. */
  readonly duplicateGroup?: string;
  /** How close the file or folder name is to the search text, 0 first. Sent only with `titles`. */
  readonly searchRank?: number;
}

export interface SeriesBacklog {
  readonly seriesId: string;
  readonly name: string;
  readonly missing: number;
  readonly monitorMode: ManagedMediaPolicy["monitorMode"];
}

/** Redacted indexer record (apikey never leaves the server). */
export interface IndexerRecord {
  readonly searchModes: { readonly interactive: boolean; readonly automatic: boolean };
  readonly categories: readonly number[];
  readonly tags: readonly string[];
  readonly capabilities?: {
    readonly searchModes: readonly string[];
    readonly categories: ReadonlyArray<{ readonly id: number; readonly name: string }>;
    readonly testedAt: string;
  };
  readonly id: string;
  readonly name: string;
  /** "site" searches one torrent site with a site file. */
  readonly protocol: "torznab" | "newznab" | "site";
  readonly baseUrl: string;
  /** The guide that a person saved for this indexer. */
  readonly documentationUrl?: string;
  readonly hasApiKey: boolean;
  readonly site?: SiteFileSummary & { readonly values: SiteFileValues };
  readonly priority: number;
  readonly enabled: boolean;
  readonly limits: {
    /** The search limit of the account at the indexer, entered by a person. It counts all searches. 0 means that none is entered. */
    maxSearchesPerWindow: number;
    windowMs: number;
    /** Requests for an NZB or torrent file, separate from searches. 0 means no limit. An older server sends nothing. */
    maxGrabsPerWindow?: number;
    grabWindowMs?: number;
    retentionDays: number;
    /** Limits for automatic requests that a person entered in an older version. Absent or 0 means none. */
    automaticPerHour?: number;
    automaticPerDay?: number;
    /** The wait between requests. It also applies to a search by hand. 0 means no wait. */
    spacingSeconds: number;
    /** The wait before the same automatic search runs again. 0 means no wait. */
    repeatHours: number;
    /** The pause when the indexer refuses a request and gives no waiting time. 0 stops this batch without an extra pause. */
    recoveryMinutes: number;
    /** Compare the newest uploads with all titles at once. An older server sends nothing. */
    checkNewUploads?: boolean;
  };
  /** Requests for NZB and torrent files in the period of the grab limit. An older server sends nothing. */
  readonly grabs?: {
    readonly used: number;
    /** null when there is no limit. */
    readonly remaining: number | null;
    readonly recoverAt: string | null;
    /** "provider" when the indexer refused a grab. */
    readonly reason: "limit" | "provider" | null;
  };
  /** What is left of the search limit, and why searches wait. A server that does not count requests sends nothing. */
  readonly allowance?: {
    /** null when there is no limit. Automatic searches and searches by hand share it. */
    readonly remainingWindow?: number | null;
    /** What is left of the limits that a person entered in an older version. */
    readonly remainingHour?: number | null;
    readonly remainingDay?: number | null;
    /** ISO time when requests can start again. */
    readonly recoverAt: string | null;
    /** "window" is the saved search limit, and "provider" a refusal of the indexer. */
    readonly reason: "provider" | "window" | "hour" | "day" | null;
  };
  /** ISO time when a search by hand is possible again. null when it is possible now. */
  readonly manualFrom?: string | null;
  /** How the indexer handled the last request. null before the first one. */
  readonly contact?: { readonly state: "ok" | "limited" | "auth_failed" | "unreachable" | "failed"; readonly at: string } | null;
}

/** Requests and searches of one indexer. */
export interface IndexerActivity {
  /** Requests for NZB and torrent files in the last 24 hours. An older server sends nothing. */
  readonly grabs?: number;
  /** The last 24 hours: requests by cause, then searches by outcome. */
  readonly day: Readonly<Record<"automatic" | "manual" | "test" | "link" | "found" | "empty" | "failed", number>>
    /** Requests for new uploads, then what they gave. An older server sends nothing. */
    & Partial<Readonly<Record<"feed" | "uploads" | "matched" | "grabbed", number>>>;
  /** How Tantalar follows the new uploads. An older server sends nothing. */
  readonly feed?: {
    /** "unsupported": the indexer gives no list of new uploads. "waiting": a limit or a pause stops the check. */
    readonly state: "off" | "unsupported" | "pending" | "ok" | "waiting" | "failed";
    readonly checkedAt: string | null;
    readonly nextAt: string | null;
    /** More uploads came since the check before than Tantalar may read. */
    readonly gap: boolean;
  };
  /** Titles that automatic searches leave alone now, because the last search found nothing suitable. */
  readonly waitingTitles: number;
  readonly recent: ReadonlyArray<{
    readonly title: string;
    readonly kind?: "movie" | "series";
    readonly id?: string;
    readonly episodeKey?: string;
    readonly versionId?: string;
    readonly at: string;
    readonly automatic: boolean;
    readonly outcome: "found" | "empty" | "unsuitable" | "failed" | "limited";
    readonly requests: number;
    readonly retryAt: string | null;
  }>;
}

export type SiteFileValues = Readonly<Record<string, string | boolean>>;

/** What a site file offers. The server reads the file. */
export interface SiteFileSummary {
  readonly name: string;
  readonly description: string;
  readonly links: readonly string[];
  readonly settings: ReadonlyArray<{
    readonly name: string;
    readonly type: "text" | "checkbox" | "select";
    readonly label: string;
    readonly default: string | boolean;
    readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  }>;
  readonly browserCheck: boolean;
}

export interface IndexerWriteInput {
  readonly name: string;
  readonly protocol: IndexerRecord["protocol"];
  readonly baseUrl: string;
  /** Empty removes the saved address. */
  readonly documentationUrl?: string;
  readonly apiKey?: string;
  readonly siteFile?: string;
  readonly siteValues?: SiteFileValues;
  readonly priority?: number;
  readonly enabled?: boolean;
  readonly searchModes?: Partial<IndexerRecord["searchModes"]>;
  readonly categories?: readonly number[];
  readonly tags?: readonly string[];
  readonly limits?: Partial<IndexerRecord["limits"]>;
}

export type IndexerUpdateInput = Partial<IndexerWriteInput>;

export interface UsenetServerConfig {
  readonly id: string;
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly tls: "implicit" | "starttls";
  readonly username: string;
  readonly priority: number;
  readonly connections: number;
  readonly hasPassword: boolean;
  readonly passwordSource: "stored" | "environment";
}

export type UsenetServerWrite = Omit<UsenetServerConfig, "hasPassword" | "passwordSource"> & {
  readonly password?: string;
  readonly confirmPassword?: string;
  readonly passwordEnv?: string;
  readonly removePassword?: boolean;
};

export interface UsenetConfigurationStatus {
  readonly ready: boolean;
  readonly servers: ReadonlyArray<UsenetServerConfig>;
  readonly downloadRoots: readonly string[];
  readonly limitations: { readonly starttls: false; readonly par2: boolean; readonly archives: boolean };
}

export interface VpnPreflight {
  readonly platform: string;
  readonly tools: Readonly<Record<string, boolean>>;
  readonly tunDevice: boolean;
  readonly netAdmin: boolean;
  readonly sysAdmin?: boolean;
  readonly supported: boolean;
  readonly missing: readonly string[];
  readonly checkedAt: string;
  readonly lifecycleControlReady?: boolean;
  readonly enforcementReady?: boolean;
}

export interface VpnStatus {
  readonly host: VpnPreflight;
  readonly lifecycleControlReady: boolean;
  readonly enforcementReady: boolean;
  readonly openvpnApplySupported: false;
  readonly profiles: ReadonlyArray<{ readonly profileId: string; readonly protocol?: string; readonly endpointHost?: string }>;
  readonly bindings: ReadonlyArray<{ readonly clientId: string; readonly profileId: string; readonly blocked: boolean }>;
  readonly clients?: ReadonlyArray<{ readonly clientId: string; readonly profileId: string | null; readonly health: string | null; readonly allowDispatch: boolean }>;
  readonly busy?: boolean;
  readonly checkedAt: string;
}

export interface TorrentVpnBinding {
  readonly protected: boolean;
  readonly allowDispatch: boolean;
  readonly health: string | null;
  readonly profileId: string | null;
}

export interface DownloadLimits {
  readonly maxConcurrent: number;
  readonly minFreeBytes: number;
  readonly maxJobBytes: number;
}

export type DownloadSettingsEngineId = "usenet" | "torrent";

interface DownloadSettingsEngineBase {
  readonly engine: DownloadSettingsEngineId;
  readonly label: string;
  readonly limits: { readonly maxConcurrent: { readonly min: number; readonly max: number } };
}

export type DownloadSettingsEngine =
  | (DownloadSettingsEngineBase & { readonly status: "ready"; readonly settings: DownloadLimits })
  | (DownloadSettingsEngineBase & { readonly status: "unavailable"; readonly error: string });

/** The download speed limit of one Usenet server, or of all torrent peers together. 0 is no limit. */
export interface DownloadSpeedLimit {
  readonly engine: DownloadSettingsEngineId;
  readonly id: string;
  readonly name: string;
  readonly bytesPerSecond: number;
}

export interface TorrentRuntimeStatus {
  readonly ready: boolean;
  readonly engine: string;
  readonly trackerMode?: "disabled" | "loopback" | "public";
  readonly internetDownloadsEnabled?: boolean;
  readonly dhtEnabled: boolean;
  readonly pexEnabled?: boolean;
  readonly publicDiscoveryEnabled: boolean;
  readonly downloadRootsConfigured: number | boolean;
  readonly downloadRoots?: readonly string[];
  readonly activeJobs: number;
  readonly limitations: readonly string[];
  readonly vpn?: TorrentVpnBinding;
}

export interface MediaSearchCandidate extends MoviePresentation {
  readonly kind: "movie" | "series";
  readonly externalId: string;
  readonly provider: string;
  readonly title: string;
  readonly year: number | null;
  readonly overview: string;
  readonly artworkUrl?: string;
  readonly availableAt?: string;
}

/** A title from the provider's popular list. `popularRank` is its place in that list. */
export type DiscoverSuggestion = MediaSearchCandidate & { readonly genres: readonly string[]; readonly popularRank: number };

export interface DiscoverSuggestions {
  readonly candidates: readonly DiscoverSuggestion[];
  /** Titles from the same lists that this administrator dismissed. */
  readonly hidden: readonly DiscoverSuggestion[];
  /** Close genre matches for titles that the administrator watched or that were added recently, best first. */
  readonly similar: ReadonlyArray<{
    readonly title: string;
    readonly kind: "movie" | "series";
    readonly source: "watched" | "added";
    readonly items: ReadonlyArray<{ readonly provider: string; readonly externalId: string; readonly sharedGenres: readonly string[] }>;
  }>;
}

/** The managed title that a local title would have replaced. It was not changed. */
export interface LocalTitleConflict {
  readonly wantedVersionProfileIds?: readonly string[];
  readonly id: string;
  readonly kind: "movie" | "series";
  readonly title: string;
  readonly year?: number;
}

export interface MetadataProviderStatus {
  readonly provider: "tmdb";
  readonly state: "ready" | "rate-limited" | "unavailable";
  readonly mode: "hosted" | "direct" | "fixture";
  readonly configured: boolean;
  readonly directKeyConfigured: boolean;
  readonly locale?: string;
  readonly lastError?: { readonly code: string };
}

/** One file of a grouped show, as the server groups it for the Series page. */
export interface SeriesGroupFile {
  readonly fileId: string;
  readonly itemKey: string;
  readonly libraryId: string;
  readonly libraryName: string;
  /** Folder below the library root. */
  readonly folder: string;
  readonly fileName: string;
  /** SxxEyy from the current match or the file name. Absent for extras. */
  readonly episodeKey?: string;
  /** The file name names more than one episode, so the file is not changed. */
  readonly multiEpisode?: true;
}

export interface SeriesGroupOutcome {
  readonly fileId: string;
  readonly fileName: string;
  readonly episodeKey?: string;
  readonly status: "matched" | "unchanged" | "skipped" | "failed";
  readonly reason?: string;
}

/** Progress of "Retry automatic matching". Counts cover the unmatched files of enabled libraries only. */
export interface CatalogRematchStatus {
  readonly serverNow?: number;
  readonly stage?: "library" | "checking" | "metadata" | "finishing";
  readonly fileName?: string;
  readonly fileStartedAt?: number;
  readonly retryAt?: number;
  /** "budget": Tantalar's own request budget. Otherwise the limit that refused a request. */
  readonly waitReason?: "budget" | "gateway" | "tmdb" | "unknown";
  readonly state: "idle" | "running" | "completed" | "failed";
  readonly total: number;
  readonly checked: number;
  readonly matched: number;
  readonly errors: number;
  readonly message?: string;
}

export interface SeriesGroupResult {
  readonly title: string;
  readonly matched: number;
  readonly unchanged: number;
  readonly skipped: number;
  readonly failed: number;
  readonly outcomes: readonly SeriesGroupOutcome[];
  readonly warnings: readonly string[];
}

/** Aired episodes, and those of them without a file. Specials count apart. */
export interface MissingEpisodes {
  readonly aired: number;
  readonly episodes: number;
  readonly specials: number;
  /** Episodes of a season without a file and without an air date. They are not missing, because they can be future ones. */
  readonly undated: number;
}

export interface ManagedMediaItem extends MoviePresentation {
  readonly acquiredGuid?: string | null;
  readonly wantedVersionProfileIds?: readonly string[];
  readonly localFileCount?: number;
  /** Movies: no file, although the movie is released. Absent when the release date is unknown. */
  readonly missingFile?: boolean;
  /** Series: absent when the server cannot tell which episodes the files hold. */
  readonly missingEpisodes?: MissingEpisodes;
  /** Missing episodes and specials, or 1 for a missing film. Absent when it is unknown, as the next field. */
  readonly missingCount?: number;
  /** The part of the aired episodes that has a file. 100 only when nothing is missing. */
  readonly percentComplete?: number;
  /** When the title was added. Absent when no addition was recorded. */
  readonly addedAt?: string;
  readonly localLibraryIds?: readonly string[];
  /** Distinct qualities parsed from local file names. "unknown" means a file exists without a known quality. */
  readonly fileQualities?: readonly string[];
  /** Different video codecs of the local files, for example "hevc" and "h264". */
  readonly videoCodecs?: readonly string[];
  /** The name of one of the local files says Blu-ray remux. */
  readonly bluRayRemux?: boolean;
  readonly tags?: readonly string[];
  readonly id: string;
  readonly kind: "movie" | "series";
  readonly title: string;
  readonly year?: number;
  readonly monitored: boolean;
  readonly provider?: string;
  readonly externalId?: string;
  readonly overview?: string;
  readonly artworkUrl?: string;
  readonly acquisitionState?: string;
  readonly destinationLibraryId?: string;
  readonly qualityProfile?: string;
  /** The codec choice of this title. "none" is no preference. Absent follows the quality profile. */
  readonly videoCodecOverride?: "none" | "hevc" | "h264";
  readonly minimumAvailability?: string;
  readonly preferredLanguages?: readonly string[];
  readonly monitorMode?: string;
  /** Series only: automatic searches also look for specials (season 0). Absent from older servers and from lists. */
  readonly searchSpecials?: boolean;
  readonly manualFields?: readonly string[];
  readonly episodeCount?: number;
  readonly acquiredEpisodeCount?: number;
  /** True for each image that an administrator uploaded. Uploaded artwork wins in Control, Media and the Jellyfin and Emby apps. */
  readonly customArtwork?: { readonly poster: boolean; readonly backdrop: boolean };
}

export type ManagedArtworkVariant = "poster" | "backdrop";

/** Libraries that accept new titles of one media type, and the library a new title starts with. */
export interface DestinationChoice {
  readonly libraries: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** The saved default, also when it is no longer eligible. Absent from older servers. */
  readonly defaultLibraryId?: string | null;
  /** `null`: more than one library is eligible and no valid default exists, so the admin chooses. */
  readonly selectedLibraryId?: string | null;
  /** The saved default is disabled, removed, read-only or for another media type. */
  readonly unavailableDefault?: { readonly id: string; readonly name: string | null };
}
export interface LibraryDefaultsState { readonly movie: DestinationChoice; readonly series: DestinationChoice }

export interface ManagedMediaPolicy {
  readonly wantedVersionProfileIds?: readonly string[];
  readonly destinationLibraryId?: string;
  readonly qualityProfile: "any" | "hd" | "uhd";
  readonly minimumAvailability: "announced" | "in-cinemas" | "released";
  readonly monitorMode: "all" | "future" | "missing" | "none";
  readonly monitored: boolean;
  readonly languages: string;
}

export interface ManagedRelease {
  readonly releaseId: string;
  readonly title: string;
  readonly kind: "torrent" | "nzb";
  readonly sizeBytes: number;
  readonly publishedAt: string;
  readonly indexerId: string;
  readonly seeders?: number;
  readonly language?: string;
  readonly quality: string;
  /** Codec that the release name states. */
  readonly videoCodec?: string;
  /** The name says that this is a Blu-ray remux. */
  readonly bluRayRemux?: boolean;
  readonly accepted: boolean;
  /** The server accepts a confirmed manual override of every reason. */
  readonly overridable?: boolean;
  readonly reasons: ReadonlyArray<{ readonly code: string; readonly message: string }>;
  /** A person blocked this release for this title. The id undoes it. */
  readonly blocked?: { readonly id: string; readonly reason: string; readonly since: string };
  /** Tantalar downloaded this link for the title before, and that download ended. */
  readonly previousAttempt?: { readonly at: string; readonly outcome?: "failed" | "imported"; readonly reason?: string };
  readonly rank: number | null;
}

export interface ManagedIdentity extends Pick<MediaSearchCandidate, "kind" | "provider" | "externalId"> {
  readonly id?: string;
  readonly monitored?: boolean;
  readonly acquisitionState?: string;
  readonly qualityProfile?: string;
}

export interface AutoSearchAttempt {
  readonly deferred?: boolean;
  readonly itemKey: string;
  readonly versionId: string;
  readonly episodeKey?: string;
  readonly outcome: "grabbed" | "no-release" | "refused" | "active" | "version-unavailable" | "not-available-yet" | "skipped" | "indexers-failed" | "failed";
  readonly searched: boolean;
  readonly release?: { readonly title: string; readonly quality: string };
  readonly reason?: string;
}

export interface AutoSearchResult {
  readonly refusedIndexers?: string[];
  readonly refused?: "unmonitored" | "nothing-wanted" | "no-indexer";
  readonly attempts: ReadonlyArray<AutoSearchAttempt>;
  readonly remaining: number;
}

export interface ManagedReleaseSearch {
  readonly qualityTarget?: { profile: string; cutoff: string; installed?: string; met?: boolean };
  readonly item: Pick<ManagedMediaItem, "id" | "kind" | "title"> & { readonly itemKey: string };
  readonly releases: ReadonlyArray<ManagedRelease>;
  readonly failures: ReadonlyArray<{ readonly indexerId: string; readonly reason: string; readonly name?: string; readonly message?: string }>;
}

export interface WantedLedgerItem extends VersionPresentation {
  readonly media?: DownloadJob["media"];
  readonly source?: DownloadJob["source"];
  readonly itemKey: string;
  readonly kind: "movie" | "series";
  readonly id: string;
  readonly episodeKey?: string;
  readonly title: string;
  readonly state: "missing" | DownloadJob["state"];
  readonly failureDetail: string | null;
  readonly recovery: null | {
    readonly action: "search" | "resume" | "retry" | "remove";
    readonly label: string;
    readonly jobId?: string;
  };
}

export interface ManagedMediaDetail {
  readonly item: ManagedMediaItem & {
    /** Shows: the first wanted episode that aired. */
    readonly wantedEpisodeKey?: string;
    readonly episodes: ReadonlyArray<EpisodePresentation>;
  };
  readonly files: ReadonlyArray<Pick<CatalogItem, "fileId" | "libraryId" | "itemKey" | "path" | "quality" | "videoCodec" | "bluRayRemux" | "versionId" | "versionName" | "showVersionBadge">>;
}

export type ManagedFile = ManagedMediaDetail["files"][number];

/** One episode of a series and the files that hold it. */
export type EpisodeWithFiles = EpisodePresentation & {
  readonly transfer?: {
    readonly stage: "queued" | "downloading" | "paused" | "space" | "processing" | "awaiting_import" | DownloadActivity["phase"] | ImportProgress["phase"];
    readonly percent?: number;
  };
  /** `missing`: it aired and has no file. `none`: no file, and nobody knows that one is missing. */
  readonly fileStatus: "available" | "missing" | "upcoming" | "none";
  readonly files: readonly ManagedFile[];
  /** A row for files whose episode the series does not list. Its title is the number. */
  readonly notListed?: true;
};

/** The facts of a title page. Its files and episodes come in pages, when their section opens. */
export interface ManagedMediaSummary {
  readonly item: ManagedMediaItem;
  /** How many files each version has. */
  readonly fileVersions: Readonly<Record<string, number>>;
  /** Shows only. */
  readonly episodeBacklog?: import("@tantalar/contracts").EpisodeBacklog;
  /** Shows only: the first special number that no episode and no file uses. */
  readonly nextSpecial?: string;
}

export interface ManagedMediaUpdate {
  readonly wantedVersionProfileIds?: readonly string[];
  readonly title?: string;
  readonly year?: number;
  readonly overview?: string | null;
  readonly artworkUrl?: string | null;
  readonly monitored?: boolean;
  readonly destinationLibraryId?: string;
  readonly qualityProfile?: ManagedMediaPolicy["qualityProfile"];
  /** `null` removes the choice, so the title follows its quality profile again. */
  readonly videoCodecOverride?: ManagedMediaItem["videoCodecOverride"] | null;
  readonly languages?: readonly string[];
  readonly minimumAvailability?: ManagedMediaPolicy["minimumAvailability"];
  readonly monitorMode?: ManagedMediaPolicy["monitorMode"];
  readonly searchSpecials?: boolean;
}

/** ---- Operations types ---- */

/** Account-owned history of received in-app notices. */
export interface NotificationHistoryEntry {
  id: string;
  severity: "success" | "warning" | "error";
  title: string;
  message?: string;
  createdAt: string;
  count: number;
  /** Media and Control keep separate histories. The server reads a missing value as Control. */
  surface?: NotificationSurface;
}

export type NotificationSurface = "media" | "control";

/** One of the signed-in viewer's open playback sessions. */
export interface ViewerPlaybackSession {
  readonly sessionId: string;
  readonly fileId: string;
  readonly title: string;
  readonly mode: "direct" | "hls";
  readonly state: "playing" | "waiting" | "transcoding";
  readonly positionMs: number;
  readonly durationMs: number;
  readonly startedAt: string;
}

/** Live byte counts of a running import. The counts restart at 0 in each phase. */
export interface ImportProgress {
  /** `recycling` copies the old file to a recycle folder on another disk. */
  readonly phase: "hashing" | "copying" | "verifying" | "recycling";
  readonly bytes: number;
  readonly totalBytes: number;
  readonly bytesPerSecond: number;
}

/**
 * What the download engine does now with an active job. `percent` is the
 * current step only, and is present only when the engine's tool reports it.
 */
export interface DownloadActivity {
  readonly phase: "verifying" | "repairing" | "extracting" | "waiting";
  readonly step?: "checksums" | "preparing" | "loading" | "scanning" | "constructing" | "solving" | "rebuilding" | "rechecking" | "processing";
  readonly elapsedMs: number;
  readonly percent?: number;
}

interface DownloadCoverage {
  readonly measuring?: boolean;
  readonly excludedClients?: readonly string[];
}

/**
 * The disk of the main native download folder (Usenet, or Torrent when Usenet is off).
 * null: no native download client. Null sizes: the disk could not be read.
 */
type DownloadDiskReading = { readonly kind: "usenet" | "torrent"; readonly usedBytes: number | null; readonly totalBytes: number | null } | null;

/** One measurement that the server took, also while no page was open. */
export interface DownloadSpeedSample {
  readonly sampledAt: string;
  readonly bytesPerSecond: number | null;
  readonly downloadDisk: DownloadDiskReading;
}

/** Aggregate speed of all download clients that measure transfers; null when unknown. */
export interface DownloadSpeed extends DownloadCoverage {
  readonly bytesPerSecond: number | null;
  readonly sampledAt: string | null;
  /** Measured on this poll. */
  readonly downloadDisk?: DownloadDiskReading;
  /** The server clock when it answered. */
  readonly now: string;
  /** The last 5 minutes, or the part after the requested time, oldest first. */
  readonly samples: readonly DownloadSpeedSample[];
}

/** Received bytes per server-local day and provider, newest day first. Only days with measured bytes are listed. */
export interface DownloadUsage extends DownloadCoverage {
  /** The server's local date and time zone; null when the server does not record usage. */
  readonly today: string | null;
  readonly timeZone: string | null;
  readonly days: ReadonlyArray<{ readonly date: string; readonly totalBytes: number; readonly providers: Readonly<Record<string, number>> }>;
  readonly providers: ReadonlyArray<{ readonly id: string; readonly kind: "usenet" | "torrent"; readonly name: string; readonly totalBytes: number }>;
  readonly totalBytes: number;
}

/** Durable download job row (queue + history). */
/** One new place for a waiting download. `seen` is the order on the screen; the server refuses the move when it changed. */
export interface QueueMoveRequest {
  readonly step?: "first" | "earlier" | "later" | "last";
  readonly before?: string;
  readonly after?: string;
  readonly seen?: readonly string[];
}

export interface DownloadJob extends VersionPresentation {
  readonly jobId: string;
  readonly itemKey: string;
  readonly title: string;
  readonly videoCodec?: string;
  /** The name says that this is a Blu-ray remux. */
  readonly bluRayRemux?: boolean;
  readonly source: "torrent" | "usenet";
  readonly enginePluginId: string;
  readonly state: "queued" | "downloading" | "paused" | "completed" | "failed" | "cancelled";
  readonly status?: DownloadJob["state"] | "imported" | "awaiting_import" | "importing" | "removed";
  /** Present only while the server copies this download into a library. */
  readonly importProgress?: ImportProgress;
  readonly progressPercent: number;
  readonly sizeBytes: number;
  readonly receivedBytes: number;
  readonly etaAt: string | null;
  readonly warnings: readonly string[];
  readonly retryCount: number;
  readonly priority: number;
  /**
   * Present while the download waits for a slot: its place in the queue of its
   * engine, the external client that sets the order, or no answer of the engine.
   */
  readonly queue?: { readonly position: number; readonly total: number } | { readonly managedBy: string } | { readonly unavailable: true };
  readonly failureReason: string | null;
  /** Present while a queued download waits for free space. It continues automatically. */
  readonly spaceWait?: string;
  /** Present on a finished download that was added by hand: nothing was imported, and where the files are. */
  readonly notImported?: string;
  /** Present while the engine verifies, repairs, extracts or waits. The state and the controls do not change. */
  readonly activity?: DownloadActivity;
  /** Present when a Usenet job missed articles: checked of total, and how many no server delivered intact. */
  readonly articles?: { readonly checked: number; readonly total: number; readonly missing: number };
  /** The availability sample before a Usenet transfer: how many sampled articles no server listed. */
  readonly availability?: { readonly sampled: number; readonly missing: number };
  readonly removeOnly?: boolean;
  /** Remove can also block this exact release for the managed title. */
  readonly releaseBlockable?: boolean;
  /** The managed title, episode and version that Search opens. Absent for unmatched or manual downloads. */
  readonly search?: { readonly kind: "movie" | "series"; readonly id: string; readonly episodeKey?: string; readonly versionId?: string };
  readonly removed: boolean;
  readonly importHandoffPath: string | null;
  readonly correlationId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly media?: { title: string; kind: "movie" | "series"; year?: number; episode?: string; quality?: string; artworkUrl?: string };
}

export interface ActiveImport {
  readonly jobId: string;
  readonly title: string;
  readonly status: "importing" | "awaiting_import";
  readonly importProgress?: ImportProgress;
}

export type ActiveDownload = Pick<DownloadJob, "jobId" | "title" | "progressPercent" | "receivedBytes" | "sizeBytes" | "etaAt" | "activity" | "articles">;

/** API key as stored server-side — never contains the secret. */
/** The API that a client listener speaks: apps made for Jellyfin or for Emby. */
export type ClientProtocol = "jellyfin" | "emby";

/** One signed-in client device (never carries the token or its hash). */
export interface ClientDevice {
  readonly id: string;
  readonly userId: string;
  readonly username: string | null;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly client: string;
  readonly clientVersion: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly revokedAt: string | null;
  readonly active: boolean;
}

export interface ClientListenerStatus {
  readonly enabled: boolean;
  readonly listening: boolean;
  readonly address: string | null;
  /** Why the enabled listener did not start. Absent on servers older than this field. */
  readonly problem?: string | null;
  readonly host: string;
  readonly port: number;
  readonly serverName: string;
  readonly reportedVersion: string;
  readonly serverId: string | null;
  readonly devices: ReadonlyArray<ClientDevice>;
  /**
   * `address`: Docker owns the host port, so a change corrects only the shown address.
   * `listener`: the listener moves to the port at the next start. Absent on servers older than this field.
   */
  readonly portSetting?: { readonly scope: "address" | "listener"; readonly port: number; readonly restartRequired: boolean };
  /** Private remote playback through a registered HTTPS proxy. Absent on servers older than this field. */
  readonly remote?: ClientRemoteStatus;
}

/** Read-only remote playback policy from `tantalar.yaml`. Never carries proxy addresses, keys or tokens. */
export interface ClientRemoteStatus {
  readonly enabled: boolean;
  /** Configured HTTPS origin that invited people use in an app. */
  readonly publicUrl: string | null;
  /** Last valid request from the registered proxy. It proves that the proxy reached Tantalar, not that a remote device can. */
  readonly lastRequestAt: string | null;
}

export interface ApiKeyRecord {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly revokedAt: string | null;
  readonly expiresAt: string | null;
}

export interface WebhookRecord {
  readonly id: string;
  readonly url: string;
  readonly eventTypes: readonly string[];
  /** True when a signing env var NAME is configured (never the value). */
  readonly secretEnvVarConfigured: boolean;
  /** True when that env var is set in the server environment. */
  readonly secretEnvVarNameSetInEnv: boolean;
  readonly active: boolean;
  readonly createdAt: string;
  readonly lastStatus: string | null;
  readonly lastDeliveryAt: string | null;
  readonly lastDetail: string | null;
}

export interface McpLimits {
  readonly timeoutMs: number;
  readonly maxResultBytes: number;
  readonly rateLimitPerMinute: number;
}

export interface McpConfiguration {
  readonly http: {
    readonly enabled: boolean;
    readonly bind: string;
    readonly port: number;
    readonly tlsViaProxy: boolean;
    readonly clientEndpoint?: string;
  };
  readonly mutatingToolsEnabled: boolean;
  readonly limits: McpLimits;
}

export interface McpToolStatus {
  readonly name: string;
  readonly purpose: string;
  readonly mutates: boolean;
  readonly enabled: boolean;
  readonly requiredScopes: readonly string[];
}

export interface McpStatus {
  readonly mounted: boolean;
  readonly state: string | null;
  readonly healthy: boolean;
  readonly version: string | null;
  readonly capabilities: readonly string[];
  readonly auditedCalls: number | null;
  readonly defaultPolicy: string;
  readonly activeTransport: string | null;
  readonly endpoint: string | null;
  readonly mutatingToolsEnabled: boolean;
  readonly limits: McpLimits;
  readonly tools: readonly McpToolStatus[];
  readonly configuration: McpConfiguration;
  readonly configError: string | null;
  readonly recovery: { readonly code: string; readonly action: string } | null;
}

export interface McpConnectionTestResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly checks: ReadonlyArray<{
    readonly name: "initialize" | "ping" | "tools/list";
    readonly ok: boolean;
  }>;
  readonly tools: readonly unknown[];
}

/** Library file counts over the whole catalog, whatever the page filters. */
export interface ManagedMatchSummary {
  readonly libraryFiles: number;
  /** Files identified as a title. The rest keep their `existing:` key. */
  readonly matchedFiles: number;
}

export interface ManagedMediaPage {
  readonly items: ReadonlyArray<ManagedMediaItem>;
  readonly total: number;
  readonly tags: string[];
  readonly facets?: Record<string, string[]>;
  readonly summary?: ManagedMatchSummary;
  /** A search by relevance found only titles that are spelled almost the same. */
  readonly approximate?: boolean;
}

export interface CatalogPageResult {
  readonly items: ReadonlyArray<CatalogItem>;
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly totalPages: number;
  /** The search found only files with almost the same name. */
  readonly approximate?: boolean;
}

export interface VersionMetadata {
  readonly version: string;
  readonly label: string;
  readonly channel: string;
  readonly build: {
    readonly version: string | null;
    readonly commit: string | null;
    readonly builtAt: string | null;
  };
}

/** Database storage check (POST /api/v1/system/storage-check). Holds no paths or raw errors. */
export interface StorageCheckResult {
  dialect: "sqlite" | "postgres";
  status: "ok" | "warning" | "error";
  /** Free space for the SQLite file. Always null for PostgreSQL. */
  freeBytes: number | null;
  issues: ReadonlyArray<{ code: string; message: string; remedy: string }>;
}

export type SystemLoadLevel = "normal" | "high" | "critical";
export type SystemLoadSignal = "cpu_load" | "io_wait" | "memory" | "event_loop";

export interface SystemLoadSnapshot {
  readonly level: SystemLoadLevel;
  readonly reasons: readonly SystemLoadSignal[];
  readonly cpuUsagePercent?: number | null;
  readonly load1m: number | null;
  readonly load5m: number | null;
  readonly load15m: number | null;
  readonly cpuCount: number;
  readonly loadPerCpu: number | null;
  readonly ioWaitPercent: number | null;
  readonly memoryUsedPercent: number | null;
  readonly memoryAvailableBytes: number | null;
  readonly memoryTotalBytes: number;
  readonly eventLoopLagMs: number | null;
  readonly summary: string;
  readonly since: string | null;
  readonly updatedAt: string;
}

export interface PublicSystemLoadStatus {
  readonly level: SystemLoadLevel;
  readonly overloaded: boolean;
  readonly reasons: readonly SystemLoadSignal[];
  readonly summary: string;
  readonly updatedAt: string;
}

export interface DiagnosticsReport {
  readonly versions: {
    tantalar: VersionMetadata;
    node: string;
    platform: string;
    arch: string;
  };
  readonly ready: boolean | null;
  readonly plugins: ReadonlyArray<{ id: string; version: string; state: string; restarts: number; provides: readonly string[] }>;
  readonly eventCount: number | null;
  readonly missingCapabilities: readonly string[];
  readonly resources: {
    uptimeSeconds: number;
    startedAt: string;
    process: { rssBytes: number; heapUsedBytes: number; cpuUserSeconds: number; cpuSystemSeconds: number };
    host: {
      totalMemoryBytes: number;
      freeMemoryBytes: number;
      usedMemoryBytes: number;
      loadAverage: readonly number[];
      load?: SystemLoadSnapshot;
    };
  };
  readonly storage: {
    dataVolume: {
      totalBytes: number | null;
      usedBytes: number | null;
      freeBytes: number | null;
      unavailableReason: string | null;
    };
    catalogKnownBytes: null;
    catalogKnownBytesReason: string;
  };
  readonly libraries: {
    configured: number | null;
    enabled: number | null;
    byKind: { movie: number; series: number; mixed: number } | null;
    catalog: { files: number; items: number; movies: number; series: number; mixed: number } | null;
    unavailableReason: string | null;
    lastScanAt: string | null;
  };
  readonly work: {
    queue: { queued: number; downloading: number; paused: number; failed: number } | null;
    queueUnavailableReason: string | null;
    playbackStarts: number | null;
    activeStreams: number | null;
    activeStreamsReason: string | null;
    activeTranscodes: number | null;
    activeTranscodesReason: string | null;
  };
  readonly capabilities: {
    indexerMounted: boolean;
    downloadClientMounted: boolean;
    torrentEngineMounted: boolean;
    usenetEngineMounted: boolean;
    /** The app that takes new downloads in place of the built-in downloader. Older servers omit it. */
    downloadApps?: Record<"usenet" | "torrent", { name: string; running: boolean } | null>;
    vpnMounted: boolean;
  };
  readonly recentIncidents: ReadonlyArray<{ id: string; type: string; occurredAt: string; subject: string | null; message?: string; route?: string }>;
  /** Undismissed incidents from the past seven days, also those past the listed five. Older servers omit it. */
  readonly recentIncidentTotal?: number;
  readonly incidentsUnavailableReason: string | null;
  readonly unavailable: readonly string[];
  readonly transcoder: { ffmpegAvailable: boolean; ffmpegStatus?: FfmpegStatus };
  readonly network: { vpnCapabilityMounted: boolean };
}

export type ClientIncidentKind = "window-error" | "unhandled-rejection" | "main-thread-stall";

export interface ClientIncidentReport {
  readonly kind: ClientIncidentKind;
  readonly fingerprint: string;
  readonly message: string;
  readonly stack?: string;
  readonly route: string;
  readonly appVersion: string;
  readonly occurredAt: string;
  readonly durationMs?: number;
}

/** Browser capabilities the web player declares during negotiation. */
export const WEB_CAPABILITIES = {
  canPlayContainers: ["mp4"],
  canPlayVideo: ["h264"],
  canPlayAudio: ["aac", "mp3"],
  canDirectSubtitles: ["srt", "vtt"],
} as const;

/** CSRF double-submit token for cookie-authenticated mutations. */
export type PluginTier = "official" | "community" | "unlisted";
export interface InstalledPluginInfo {
  version: string;
  tier: PluginTier;
  digest: string;
  enabled: boolean;
  previous?: { version: string; tier: PluginTier; digest: string };
  failure?: string;
}
/** Why a plugin is degraded: fixed codes, counts and times only. */
export interface PluginHealthIssue {
  reason: "no-reply" | "not-reachable";
  since: string;
  missedChecks: number;
  timeoutMs: number;
  intervalMs: number;
}
export interface ExtensionPlugin {
  manifest: { id: string; name?: string; version: string; provides: readonly string[] };
  state: string;
  restartCount: number;
  healthIssue?: PluginHealthIssue;
  installed?: InstalledPluginInfo;
  builtIn?: boolean;
}
export interface PluginInstallPreview {
  manifest: { id: string; name?: string; version: string };
  tier: PluginTier;
  digest: string;
  fileCount: number;
  unpackedSize: number;
  provides: readonly string[];
  requires: readonly string[];
  facts: { nativeAddonPaths: readonly string[]; executablePaths: readonly string[] };
  token: string;
  expiresAt: string;
  current: { version: string; tier: PluginTier; digest: string } | null;
  tierChanged: boolean;
}

/**
 * The two files of a `movie_copy_conflict` answer: the installed Default
 * file and the unmatched file. Send them back unchanged to keep both.
 */
/** One file of a duplicate comparison. */
export interface DuplicateFile { readonly fileId: string; readonly path: string; readonly quality: string; readonly videoCodec?: string; readonly bluRayRemux?: boolean; readonly sizeBytes: number }
/** Why the server counts two files as copies of each other. */
export type DuplicateReason = "item" | "content" | "name";
/** The comparison that a removal needs. `token` binds the recycle request to exactly these two files. */
export interface DuplicatePreview {
  readonly remove: DuplicateFile;
  readonly keep: DuplicateFile;
  readonly reason: DuplicateReason;
  readonly token: string;
  readonly recycleBinDays: number;
  /** False when the server would refuse the opposite choice, for example to remove a matched primary file. Absent means the swap may be tried. */
  readonly canSwap?: boolean;
  /** True when the kept file takes the movie's title or primary role from the removed file. The removal must confirm it. */
  readonly transfer?: boolean;
}

export interface MovieCopyConflict {
  readonly installedFileId: string;
  readonly installedPath: string;
  readonly sourcePath: string;
}

function csrfHeader(): Record<string, string> {
  const m = /(?:^|;\s*)tantalar_csrf=([^;]+)/.exec(document.cookie);
  return m?.[1] ? { "x-csrf-token": decodeURIComponent(m[1]) } : {};
}

const DEFAULT_API_TIMEOUT_MS = 15_000;
/** Includes time to copy and check the database and transfer up to 256 MiB. */
const CONFIGURATION_FILE_TIMEOUT_MS = 5 * 60_000;
/** The server waits up to 20 seconds for a sleeping disk, and then up to 12 seconds for FFmpeg. */
const PLAYBACK_START_TIMEOUT_MS = 45_000;
/** The server permits 120 seconds for a VPN change, and its answer names the cause. */
const VPN_CHANGE_TIMEOUT_MS = 130_000;

interface TantalarRequestInit extends RequestInit {
  timeoutMs?: number;
}

const MACHINE_ERROR_PREFIX = /^(?:(invalid_request|bad_request|conflict|not_found|forbidden|unauthorized|internal_error|service_unavailable|rate_limited|validation_error|precondition_failed|timeout|unprocessable_entity)|([a-z][a-z0-9]*(?:_[a-z0-9]+)+)):\s+(.+)$/;

/** Strip raw server error-code prefixes (e.g. "invalid_request: ...") and sentence-case the human text. */
export function humanizeApiError(raw: string): { readonly message: string; readonly code?: string } {
  const match = MACHINE_ERROR_PREFIX.exec(raw.trim());
  if (!match) return { message: raw };
  const code = match[1] ?? match[2];
  const rest = match[3]!.trim();
  if (!rest) return { message: raw, code };
  const message = /^[a-z]/.test(rest) ? `${rest[0]!.toUpperCase()}${rest.slice(1)}` : rest;
  return { message, code };
}

async function request<T>(path: string, init?: TantalarRequestInit): Promise<T> {
  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, signal: callerSignal, ...fetchInit } = init ?? {};
  const controller = new AbortController();
  let timedOut = false;
  const timeout = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const abortFromCaller = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) abortFromCaller();
  else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });

  try {
    const sentAt = Date.now();
    const res = await fetch(path, {
      ...fetchInit,
      signal: controller.signal,
      headers: {
        ...(fetchInit.body === undefined ? {} : { "content-type": "application/json" }),
        ...csrfHeader(),
        ...(fetchInit.headers ?? {}),
      },
    });
    recordServerClock(res.headers?.get?.("date"), Math.round((sentAt + Date.now()) / 2));
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        source?: string;
        retryAt?: string;
        retryAfterSeconds?: number;
        rolledBack?: boolean;
        review?: MetadataReview;
        inUseCount?: number;
        jobCount?: number;
        fileCount?: number;
        issues?: unknown;
        current?: unknown;
        copy?: unknown;
        item?: unknown;
      };
      const rawMessage = body.error ?? `request failed: ${res.status}`;
      const humanized = humanizeApiError(rawMessage);
      // The server does not know the clock of the reader, so a time comes apart from the text.
      const retryTime = formatUpcomingTime(body.retryAt);
      const effectiveCode = typeof body.code === "string" && body.code ? body.code : humanized.code;
      throw Object.assign(new Error(retryTime ? `${humanized.message} You can try again from ${retryTime}.` : humanized.message), {
        status: res.status,
        ...(effectiveCode ? { code: effectiveCode } : {}),
        ...(Array.isArray(body.issues) ? { issues: body.issues as FlowValidationIssue[] } : {}),
        ...(body.source === "tmdb" || body.source === "gateway" ? { source: body.source } : {}),
        ...(typeof body.retryAfterSeconds === "number" ? { retryAfterSeconds: body.retryAfterSeconds } : {}),
        ...(body.inUseCount === undefined ? {} : { inUseCount: body.inUseCount, jobCount: body.jobCount ?? 0, fileCount: body.fileCount ?? 0 }),
        ...(body.code === undefined ? {} : { code: body.code }),
        ...(body.rolledBack === undefined ? {} : { rolledBack: body.rolledBack }),
        ...(body.review === undefined ? {} : { review: body.review }),
        ...(body.current && typeof body.current === "object" ? { current: body.current } : {}),
        ...(body.code === "movie_copy_conflict" && body.copy && typeof body.copy === "object" ? { copy: body.copy as MovieCopyConflict } : {}),
        ...(body.code === "local_title_exists" && body.item && typeof body.item === "object" ? { item: body.item as LocalTitleConflict } : {}),
      });
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  } catch (error) {
    if (timedOut) {
      throw Object.assign(new Error("Tantalar took too long to respond. Please try again."), {
        status: 408,
        code: "timeout",
      });
    }
    if (callerSignal?.aborted) throw error;
    if (error instanceof Error && "status" in error) throw error;
    throw Object.assign(new Error("Could not reach Tantalar. Check that the server is running and try again."), {
      code: "network",
      cause: error,
    });
  } finally {
    window.clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  }
}

export interface UserAvatar { preset: string | null; url?: string }
export interface AlbumPicture { id: string; name: string; url: string }
/** One open issue behind a sidebar count. The ID names one occurrence, so a later failure has a new ID. */
export interface OpenIssue {
  readonly id: string; readonly kind: "failed" | "warning"; readonly source: string; readonly scope?: string;
  readonly status: string; readonly detail: string; readonly reasons?: readonly string[]; readonly occurredAt: string;
  readonly acknowledged: boolean; readonly retryable: boolean;
  readonly runId?: string; readonly libraryId?: string; readonly downloadId?: string;
}
export interface JobRun {
  traceAvailable?: boolean;
  id: string; jobKey: string; name: string; scope: string; state: string; trigger: string;
  startedAt: string; finishedAt: string | null; durationMs: number | null;
  outcome: string | null; error: string | null; details: string | null; retryOf: string | null;
  /** Only while the job runs, and only for jobs that report it. */
  progress?: { done: number; total: number };
}
export interface VersionProfile {
  id: string;
  name: string;
  qualityProfile: QualityConfiguration["profiles"][number] | null;
  destinationLibraryId?: string;
}
export type VersionProfileInput = Omit<VersionProfile, "id" | "qualityProfile"> & { qualityProfile: NonNullable<VersionProfile["qualityProfile"]> };
export type VideoCodecPreference = "hevc" | "h264";
/** An older document has one codec for all profiles. It becomes the choice of each profile without its own. */
const codecPerProfile = ({ preferredVideoCodec, ...quality }: QualityConfiguration & { preferredVideoCodec?: VideoCodecPreference }): QualityConfiguration =>
  preferredVideoCodec ? { ...quality, profiles: quality.profiles.map(profile => ({ preferredVideoCodec, ...profile })) } : quality;
export interface QualityConfiguration {
  profiles: Array<{ name: string; preferredQualities: readonly string[]; upgradeAllowed: boolean; cutoff: string; preferProperRepack: boolean; /** Accepts only releases named as a Blu-ray Remux. Absent means off. */ remuxOnly?: boolean; /** Ranks releases of the same quality. Absent means no preference. */ preferredVideoCodec?: VideoCodecPreference }>;
  sizes: Record<"movie" | "series", Record<string, { min: number; preferred: number | null; max: number | null }>>;
  recycleBinDays: number;
  /** Sizes for Blu-ray Remux releases in every profile. Absent means the normal sizes, or no limit in a profile with `remuxOnly`. */
  remuxSizes?: Record<"movie" | "series", Record<"1080p" | "2160p", { min: number; preferred: number | null; max: number | null }>>;
}
export interface FileMaintenancePreview {
  token: string; libraryId: string; kind: "rename" | "recycle";
  items: Array<{ fileId: string; source: string; destination: string; error?: string }>;
  entries: Array<{ id: string; name: string; recycledAt: string; size: number; expired: boolean }>;
  /** Rename only: files in the whole scope. Each preview page holds up to 100 of them. Absent on older servers. */
  total?: number;
}
/** A rename preview covers a library, chosen files (up to 100) or chosen titles with all their episodes (up to 500). */
export type FilePreviewScope =
  | { readonly fileIds: readonly string[]; readonly titles?: never }
  | { readonly titles: readonly { readonly kind: "movie" | "series"; readonly id: string }[]; readonly fileIds?: never }
  | { readonly fileIds?: never; readonly titles?: never };
export type FilePreviewInput = { libraryId: string; kind: "rename" | "recycle"; scheme?: string; page?: number } & FilePreviewScope;
/** The daily automatic rename of one library. `time` is HH:mm in UTC. */
export interface RenameSettings { libraryId: string; enabled: boolean; scheme: string; time: string }
export type FileIssueKind = "duplicate" | "misplaced" | "name";
export interface FileIssue {
  fileId: string; source: string; destination: string; issues: FileIssueKind[]; error?: string;
  /** Opaque id shared by every file of one suspected duplicate group. */
  duplicateGroup?: string;
}
export interface FileIssuesQuery {
  libraryId: string; scheme: string; page: number; pageSize: number; search?: string;
  sort?: "source" | "destination"; dir?: "asc" | "desc"; issue?: FileIssueKind;
  /** Only the files of one suspected duplicate group. */
  duplicateGroup?: string;
}
/** Counts cover the whole library before the search and issue filter. `fixable` counts the files of the filtered list, on all pages, that a rename can fix. */
export interface FileIssuesPage { items: FileIssue[]; total: number; fixable: number; counts: Record<FileIssueKind, number> }
/** The files of the issue list to review, over all its pages. */
export interface FixReviewScope { libraryId: string; scheme: string; issue?: FileIssueKind; search?: string; duplicateGroup?: string }
/** Each file counts once in `total`, `ready` and `skipped`. A file with a new name and a new folder counts in `names`, `folders` and `both`. */
export interface FixReview {
  token: string; libraryId: string; scheme: string; total: number; ready: number; names: number; folders: number; both: number; skipped: number;
  /** The most frequent reasons of the skipped files. */
  reasons: Array<{ reason: string; count: number }>;
}
export interface FixReviewItem { fileId: string; source: string; destination?: string; reason?: string }
export interface FixReviewQuery { view: "ready" | "skipped"; page: number; pageSize: number; search?: string; sort?: "source" | "destination" | "reason"; dir?: "asc" | "desc" }
export interface ScheduledJob {
  id: string; jobKey: string; name: string; scope: string; schedule: string; defaultSchedule: string | null;
  enabled: number; protected: boolean; manualOnly: boolean; registered: boolean; state: string;
  lastRunAt: string | null; nextRunAt: string | null; lockedAt: string | null; latestRun: JobRun | null;
}
export interface UserAccount { id: string; username: string; role: string; createdAt: string; active: boolean; avatar: UserAvatar }

interface UiPreferences { preferences: Record<string, unknown>; lists?: Record<string, string> }

/**
 * Reads of the preferences that still run, by user. Some parts of a page ask at the same moment, and share one answer.
 * A read after a save must see the save, so a save removes the read from before it, and one that started during it.
 */
const preferenceReads = new Map<string, Promise<UiPreferences>>();

export type DownloadAppId = "sabnzbd" | "nzbget" | "qbittorrent" | "transmission" | "deluge";
/** A download app. The server never sends the key or the password. */
export interface DownloadApp {
  readonly app: DownloadAppId;
  readonly name: string;
  readonly kind: "usenet" | "torrent";
  /** "user": the user name and the password can both stay empty when the app lets Tantalar in without a sign-in. */
  readonly signIn: "key" | "user" | "password";
  readonly connected: boolean;
  /** "file": tantalar.yaml sets this connection. */
  readonly source: "control" | "file" | null;
  readonly baseUrl: string;
  readonly username: string;
  readonly hasSecret: boolean;
  readonly folder: string;
  readonly running: boolean;
  readonly builtInRunning: boolean;
  /** New downloads go to the app. */
  readonly inUse: boolean;
  /** Its downloads that are still in the queue. */
  readonly downloads: number;
}
/** An empty secret keeps the saved one. An empty folder uses the one that the app reports. */
export interface DownloadAppDraft { readonly baseUrl: string; readonly username?: string; readonly secret?: string; readonly folder?: string }

export const api = {
  filePreview: (input: FilePreviewInput) => request<FileMaintenancePreview>("/api/v1/jobs/file-preview", { method: "POST", body: JSON.stringify(input), timeoutMs: 120000 }),
  /** `fileIds` applies only those files of a rename preview. Without it the whole preview applies. */
  applyFilePreview: (token: string, fileIds?: readonly string[]) => request<{ runId: string }>("/api/v1/jobs/file-apply", { method: "POST", body: JSON.stringify(fileIds ? { token, fileIds } : { token }) }),
  renameSettings: (libraryId: string, signal?: AbortSignal) => request<RenameSettings>(`/api/v1/jobs/rename-settings?${new URLSearchParams({ libraryId })}`, { signal }),
  saveRenameSettings: (settings: RenameSettings & { templates?: { episodeTemplate: string; movieTemplate: string } }) => request<RenameSettings>("/api/v1/jobs/rename-settings", { method: "PUT", body: JSON.stringify(settings) }),
  fileIssues: (query: FileIssuesQuery, signal?: AbortSignal) => {
    const params = new URLSearchParams({ libraryId: query.libraryId, scheme: query.scheme, page: String(query.page), pageSize: String(query.pageSize) });
    if (query.search) params.set("search", query.search);
    if (query.sort) params.set("sort", query.sort);
    if (query.dir) params.set("dir", query.dir);
    if (query.issue) params.set("issue", query.issue);
    if (query.duplicateGroup) params.set("duplicateGroup", query.duplicateGroup);
    return request<FileIssuesPage>(`/api/v1/jobs/file-issues?${params}`, { signal });
  },
  /** Checks each file on the disk, so a large library can take minutes. */
  reviewFixes: (scope: FixReviewScope) => request<FixReview>("/api/v1/jobs/file-review", { method: "POST", body: JSON.stringify(scope), timeoutMs: 600000 }),
  fixReviewPage: (token: string, query: FixReviewQuery, signal?: AbortSignal) => request<{ items: FixReviewItem[]; total: number }>(
    `/api/v1/jobs/file-review/${token}?${new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined && value !== "").map(([key, value]) => [key, String(value)]))}`, { signal }),
  versionProfiles: (signal?: AbortSignal) => request<{ profiles: VersionProfile[] }>("/api/v1/version-profiles", { signal }),
  versionProfilesPage: (query: import("./admin/DenseGrid").ExplorerQuery, signal?: AbortSignal) => request<{ items: VersionProfile[]; total: number; facets: Record<string, string[]> }>(`/api/v1/version-profiles?${explorerParams(query)}`, { signal }),
  createVersionProfile: (value: VersionProfileInput) => request<{ profile: VersionProfile }>("/api/v1/version-profiles", { method: "POST", body: JSON.stringify(value) }),
  updateVersionProfile: (id: string, value: VersionProfileInput) => request<{ profile: VersionProfile }>(`/api/v1/version-profiles/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(value) }),
  deleteVersionProfile: (id: string) => request<{ deleted: true }>(`/api/v1/version-profiles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  quality: () => request<QualityConfiguration>("/api/v1/quality").then(codecPerProfile),
  saveQuality: (value: QualityConfiguration) => request("/api/v1/quality", { method: "PUT", body: JSON.stringify(value) }),
  importVerification: () => request<{ strict: boolean }>("/api/v1/settings/import-verification"),
  saveImportVerification: (strict: boolean) => request<{ strict: boolean }>("/api/v1/settings/import-verification", { method: "PUT", body: JSON.stringify({ strict }) }),
  flows: (params: FlowListParams = {}) => request<FlowListResponse>(`/api/v1/flows${flowQuery(params)}`),
  flowCatalog: () => request<FlowCatalog>("/api/v1/flows/catalog"),
  flow: (id: string) => request<{ flow: FlowRecord }>(`/api/v1/flows/${encodeURIComponent(id)}`),
  createFlow: (input: FlowInput) => request<{ flow: FlowRecord }>("/api/v1/flows", { method: "POST", body: JSON.stringify(input) }),
  updateFlow: (id: string, input: FlowInput) => request<{ flow: FlowRecord }>(`/api/v1/flows/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) }),
  setFlowEnabled: (id: string, enabled: boolean) => request<{ flow: FlowRecord }>(`/api/v1/flows/${encodeURIComponent(id)}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
  deleteFlow: (id: string) => request<unknown>(`/api/v1/flows/${encodeURIComponent(id)}`, { method: "DELETE" }),
  dryRunFlow: (id: string, input: { sample: FlowDryRunSample } | { eventId: string }) =>
    request<{ run: FlowRunRecord }>(`/api/v1/flows/${encodeURIComponent(id)}/dry-run`, { method: "POST", body: JSON.stringify(input), timeoutMs: 70_000 }),
  flowRuns: (id: string, params: { page?: number; pageSize?: number } = {}) =>
    request<FlowRunListResponse>(`/api/v1/flows/${encodeURIComponent(id)}/runs${flowQuery(params)}`),
  jobs: (query = "") => request<{ items: ScheduledJob[]; total: number }>(`/api/v1/jobs${query}`),
  /** Failures and warnings from the latest run of every enabled job. Library scans also count apart. Acknowledged issues stay in `issues` but not in the counts. */
  jobAttention: () => request<{ jobs: { failed: number; warnings: number }; scans: { failed: number; warnings: number }; issues?: OpenIssue[] }>("/api/v1/jobs/attention"),
  jobRuns: (query = "") => request<{ runs: JobRun[]; total: number }>(`/api/v1/jobs/runs${query}`),
  updateJob: (key: string, input: { schedule?: string; enabled?: boolean; restoreDefault?: boolean }) => request(`/api/v1/jobs/${encodeURIComponent(key)}`, { method: "PATCH", body: JSON.stringify(input) }),
  runJob: (key: string) => request<{ runId: string }>(`/api/v1/jobs/${encodeURIComponent(key)}/run`, { method: "POST" }),
  retryJob: (id: string) => request<{ runId: string }>(`/api/v1/jobs/runs/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  overviewUpcomingJobs: ({ signal }: { signal?: AbortSignal } = {}) =>
    request<import("./shell/overview-timeline-model").UpcomingJobsResponse>("/api/v1/overview/upcoming-jobs", { signal }),
  overviewRecentActivity: ({ signal }: { signal?: AbortSignal } = {}) =>
    request<import("./shell/overview-timeline-model").RecentActivityResponse>("/api/v1/overview/recent-activity", { signal }),
  version: () => request<VersionMetadata>("/api/v1/version"),
  login: (username: string, password: string, rememberMe = false) =>
    request<{ ok: boolean }>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password, rememberMe }),
    }),
  logout: () => request<{ ok: boolean }>("/api/v1/auth/logout", { method: "POST" }),
  changeOwnUsername: (currentUsername: string, newUsername: string) =>
    request<{ username: string }>("/api/v1/auth/username", { method: "POST", body: JSON.stringify({ currentUsername, newUsername }) }),
  changeOwnPassword: (currentPassword: string, newPassword: string) =>
    request<{ saved: boolean }>("/api/v1/auth/password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword }) }),
  signOutOtherSessions: () => request<{ revoked: number }>("/api/v1/auth/sessions/revoke-others", { method: "POST" }),
  me: () => request<{ user: { id: string; username: string; role: string; avatar?: UserAvatar } | null }>("/api/v1/auth/me"),
  profileAlbum: () => request<{ canManage: boolean; pictures: AlbumPicture[]; hiddenDefaults: string[] }>("/api/v1/profile-album"),
  importAlbumPicture: (name: string, image: string) => request<{ picture: AlbumPicture }>("/api/v1/profile-album", { method: "POST", body: JSON.stringify({ name, image }) }),
  deleteAlbumPicture: (id: string) => request<void>(`/api/v1/profile-album/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // ---- Bootstrap + guided onboarding ----
  bootstrapStatus: () => request<{ required: boolean }>("/api/v1/bootstrap/status"),
  bootstrapAdmin: (username: string, password: string) =>
    request<{ ok: boolean }>("/api/v1/bootstrap/admin", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  onboarding: () =>
    request<OnboardingState>("/api/v1/onboarding").then(checkOnboardingResponse),
  onboardPreferences: (preferences: OnboardingPreferences) =>
    request<OnboardingState>("/api/v1/onboarding/preferences", { method: "PUT", body: JSON.stringify(preferences) }).then(checkOnboardingResponse),
  onboardStep: (stepId: string, action: "complete" | "skip") =>
    request<OnboardingState>(
      `/api/v1/onboarding/steps/${encodeURIComponent(stepId)}`,
      { method: "POST", body: JSON.stringify({ action }) },
    ).then(checkOnboardingResponse),
  /** Bounded Home data: the first library items, Continue watching, and the items it names. */
  home: (signal?: AbortSignal) => request<BrowseResult>("/api/v1/library?view=home", { signal }),
  /** Home shelves after the hero: one card per title, chosen by the server from the viewer's library. */
  homeDiscovery: (signal?: AbortSignal) => request<DiscoveryResult>("/api/v1/library?view=discover", { signal }),
  /** Upcoming releases of the monitored titles in this account's libraries from the day `from` on, by date. */
  upcoming: (from: string, signal?: AbortSignal) => request<{ readonly upcoming: readonly UpcomingRelease[] }>(`/api/v1/upcoming?from=${from}`, { signal }),
  /** Every film and show in this account's library that credits the person, newest first. */
  person: (name: string, page = 1, signal?: AbortSignal) => request<BrowseResult & { readonly pageSize: number }>(`/api/v1/library?person=${encodeURIComponent(name)}&page=${page}`, { signal }),
  /** Films and shows in this account's library by title, and the people whom they credit, closest name first. */
  findInLibrary: (text: string, signal?: AbortSignal) => request<LibrarySearchResult>(`/api/v1/library?${new URLSearchParams({ find: text })}`, { signal }),
  /** Titles in this account's library that are close to the title of this file, closest first. */
  related: (fileId: string, signal?: AbortSignal) =>
    request<{ readonly items: readonly RelatedItem[] }>(`/api/v1/library?${new URLSearchParams({ relatedTo: fileId })}`, { signal }),
  /** Up to 100 each of files, items (every file of the item) and saved titles (kind:show) that this account may see. */
  lookupLibrary: (lookup: { files?: readonly string[]; items?: readonly string[]; keys?: readonly string[] }, signal?: AbortSignal) => {
    const params = new URLSearchParams({ lookup: "1" });
    for (const fileId of lookup.files ?? []) params.append("file", fileId);
    for (const itemKey of lookup.items ?? []) params.append("item", itemKey);
    for (const key of lookup.keys ?? []) params.append("key", key);
    return request<BrowseResult>(`/api/v1/library?${params}`, { signal });
  },
  /** `series` groups episodes into shows. */
  browsePage: (query: import("./admin/DenseGrid").ExplorerQuery, signal?: AbortSignal, group?: "series") => {
    const params = explorerParams(query);
    if (group) params.set("group", group);
    return request<BrowseResult>(`/api/v1/library?${params}`, { signal });
  },
  /** Every visible file of the show that contains this file, in season and episode order. */
  seriesEpisodes: (fileId: string, signal?: AbortSignal) =>
    request<{ items: SeriesEpisode[] }>(`/api/v1/library?${new URLSearchParams({ seriesOf: fileId })}`, { signal }),
  /** Mark one movie (every version) or one episode watched or unwatched for the signed-in viewer. */
  setWatched: (fileId: string, watched: boolean) =>
    request<{ watched: boolean }>(`/api/v1/library/${encodeURIComponent(fileId)}/watched`, {
      method: "POST",
      body: JSON.stringify({ watched }),
    }),
  resumePoint: (fileId: string) =>
    request<{ resumePoint: ResumePoint | null }>(`/api/v1/library/${encodeURIComponent(fileId)}/resume`),
  setResume: (fileId: string, positionMs: number, durationMs?: number, allowRewind?: boolean) =>
    request<{ accepted: boolean; resumePoint: ResumePoint }>(`/api/v1/library/${encodeURIComponent(fileId)}/resume`, {
      method: "POST",
      body: JSON.stringify({ positionMs, ...(durationMs !== undefined ? { durationMs } : {}), allowRewind }),
    }),
  /** The files that can play this film. */
  versions: (fileId: string, signal?: AbortSignal) =>
    request<{ versions: readonly Omit<import("@tantalar/contracts").PlaybackVersion, "directPlay">[] }>(`/api/v1/library/${encodeURIComponent(fileId)}/versions`, { signal }),
  /** Wake the disk of the file that Play would start in this browser. The answer does not wait for the disk. */
  wakeTitle: (fileId: string, capabilities: PlayerCapabilities) =>
    request<void>(`/api/v1/library/${encodeURIComponent(fileId)}/wake`, { method: "POST", body: JSON.stringify(capabilities) }),
  history: () => request<WatchHistoryResult>("/api/v1/history"),
  negotiate: (fileId: string, capabilities: PlayerCapabilities = WEB_CAPABILITIES,
    versionId?: string, trackPreferences?: import("@tantalar/contracts").PlaybackTrackPreferences, startPositionMs?: number, anyVersion?: boolean) =>
    request<import("@tantalar/contracts").PlaybackNegotiation>(`/api/v1/negotiate/${encodeURIComponent(fileId)}${versionId === undefined ? "" : `?versionId=${encodeURIComponent(versionId)}`}`, {
      method: "POST",
      // Safari with the AirPlay picker asks for a receiver URL that works without the sign-in cookie.
      ...(airplayPickerSupported() ? { headers: { "x-tantalar-airplay": "1" } } : {}),
      body: JSON.stringify({ ...capabilities, ...(trackPreferences ? { trackPreferences } : {}), ...(startPositionMs !== undefined ? { startPositionMs } : {}), ...(anyVersion ? { anyVersion } : {}) }),
      timeoutMs: PLAYBACK_START_TIMEOUT_MS,
    }),
  subtitles: (fileId: string) =>
    request<{ tracks: readonly SubtitleTrack[] }>(`/api/v1/library/${encodeURIComponent(fileId)}/subtitles`),
  openTranscodeSession: (fileId: string, qualities?: readonly string[], startPositionMs?: number) =>
    request<{ sessionId: string; manifestUrl: string; qualities: readonly string[]; streamOffsetMs?: number; durationMs?: number }>(
      "/api/v1/transcode-session",
      { method: "POST", body: JSON.stringify({ fileId, ...(qualities ? { qualities } : {}), ...(startPositionMs !== undefined ? { startPositionMs } : {}) }) },
    ),
  startTranscodeSession: (sessionId: string) =>
    request<{ ready: boolean; started?: string; videoEncoder?: string }>(`/api/v1/hls/${encodeURIComponent(sessionId)}/start`, {
      method: "POST",
      timeoutMs: PLAYBACK_START_TIMEOUT_MS,
    }),
  closePlaybackSession: (sessionId: string, keepalive = false) =>
    request<{ closed: boolean }>(`/api/v1/playback-session/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      keepalive,
    }),
  cancelTranscodeSession: (sessionId: string) =>
    request<{ closed: boolean }>(`/api/v1/playback-session/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  touchPlaybackSession: (sessionId: string, positionMs: number, durationMs: number, paused?: boolean) =>
    request<{ touched: string; serverLoad?: PublicSystemLoadStatus }>(`/api/v1/playback-session/${encodeURIComponent(sessionId)}/touch`, {
      method: "POST",
      body: JSON.stringify({ positionMs, durationMs, paused }),
    }),
  systemLoad: ({ signal }: { signal?: AbortSignal } = {}) =>
    request<PublicSystemLoadStatus>("/api/v1/system/load", { signal }),
  // ---- Admin surface ----
  events: (
    filters: { typePrefix?: string; subject?: string; correlationId?: string; limit?: number } = {},
    options: { signal?: AbortSignal } = {},
  ) => {
    const q = new URLSearchParams();
    if (filters.typePrefix) q.set("typePrefix", filters.typePrefix);
    if (filters.subject) q.set("subject", filters.subject);
    if (filters.correlationId) q.set("correlationId", filters.correlationId);
    if (filters.limit) q.set("limit", String(filters.limit));
    const qs = q.toString();
    return request<{ events: TrajectoryEvent[] }>(`/api/v1/events${qs ? `?${qs}` : ""}`, {
      signal: options.signal,
    });
  },
  activePlayback: (signal: AbortSignal) =>
    request<Pick<PlaybackAdminSnapshot, "sessions">>("/api/v1/playback?sessionsOnly=true", { signal }),
  playbackAdmin: (options: { signal?: AbortSignal } = {}) =>
    request<PlaybackAdminSnapshot>("/api/v1/playback", { signal: options.signal }),
  updatePlaybackPolicy: (policy: PlaybackPolicy) =>
    request<{ policy: PlaybackPolicy }>("/api/v1/playback/policy", {
      method: "PUT",
      body: JSON.stringify(policy),
    }),
  previewPlaybackDecision: (fileId: string, network: "local" | "remote" = "local", capabilities = WEB_CAPABILITIES) =>
    request<PlaybackDecisionPreview>("/api/v1/playback/preview", {
      method: "POST",
      body: JSON.stringify({ fileId, network, capabilities }),
    }),
  viewerPlaybackSessions: () => request<{ sessions: ViewerPlaybackSession[] }>("/api/v1/playback-sessions"),
  stopPlaybackSession: (sessionId: string, transcodeOnly = false) =>
    request<{ closed: boolean }>(`/api/v1/playback/sessions/${encodeURIComponent(sessionId)}/${transcodeOnly ? "stop-transcode" : "stop"}`, {
      method: "POST",
    }),
  plugins: () =>
    request<{ plugins: ReadonlyArray<ExtensionPlugin> }>(
      "/api/v1/plugins",
    ),
  users: (query?: import("./admin/DenseGrid").ExplorerQuery) => request<{ users: UserAccount[]; total: number }>(`/api/v1/users${query ? `?${explorerParams(query)}` : ""}`),
  userProfile: (id: string) => request<{ user: UserAccount }>(`/api/v1/users/${encodeURIComponent(id)}/profile`),
  saveUserAvatar: (id: string, avatar: { preset: string } | { image: string }) => request<{ avatar: UserAvatar }>(`/api/v1/users/${encodeURIComponent(id)}/avatar`, { method: "PUT", body: JSON.stringify(avatar) }),
  createUser: (username: string, password: string, role: "admin" | "viewer") =>
    request<{ user: { id: string; username: string; role: string } }>("/api/v1/users", {
      method: "POST",
      body: JSON.stringify({ username, password, role }),
    }),
  uiPreferences: (userId: string) => {
    let read = preferenceReads.get(userId);
    if (!read) {
      read = request<UiPreferences>(`/api/v1/users/${encodeURIComponent(userId)}/ui-preferences`)
        .finally(() => { if (preferenceReads.get(userId) === read) preferenceReads.delete(userId); });
      preferenceReads.set(userId, read);
    }
    return read;
  },
  notificationHistory: (query: import("./admin/DenseGrid").ExplorerQuery, surface: NotificationSurface = "control") =>
    request<{ items: NotificationHistoryEntry[]; total: number }>(`/api/v1/notifications?${explorerParams(query)}&surface=${surface}`),
  saveNotification: (notice: NotificationHistoryEntry) => request<{ saved: boolean }>("/api/v1/notifications", { method: "POST", body: JSON.stringify(notice) }),
  /** `expected` has the marks (`lists`) of the lists that this page read. The server refuses the save (409) when one changed. */
  saveUiPreferences: (userId: string, preferences: Record<string, unknown>, expected?: Record<string, string>) => {
    preferenceReads.delete(userId);
    return request<{ saved: boolean; preferences?: Record<string, unknown> }>(`/api/v1/users/${encodeURIComponent(userId)}/ui-preferences`, {
      method: "PUT",
      body: JSON.stringify({ preferences, expected }),
    }).finally(() => preferenceReads.delete(userId));
  },
  themes: () =>
    request<{ themes: ReadonlyArray<{ id: string; name: string; tokens: Record<string, string> }> }>("/api/v1/themes"),
  saveTheme: (id: string | null, name: string, tokens: Record<string, string>) =>
    (id === null
      ? request<{ theme: { id: string; name: string } }>("/api/v1/themes", {
          method: "POST",
          body: JSON.stringify({ name, tokens }),
        })
      : request<{ saved: boolean }>(`/api/v1/themes/${encodeURIComponent(id)}`, {
          method: "PUT",
          body: JSON.stringify({ name, tokens }),
        })),
  deleteTheme: (id: string) =>
    request<{ deleted: boolean }>(`/api/v1/themes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** Explicit check only: never poll it. Answers 503 with code storage-check-unavailable when the server has no check. */
  storageCheck: ({ signal }: { signal?: AbortSignal } = {}) =>
    request<StorageCheckResult>("/api/v1/system/storage-check", { method: "POST", signal }),
  systemHealth: ({ signal }: { signal?: AbortSignal } = {}) =>
    request<DiagnosticsReport>("/api/v1/system/diagnostics", { signal }),
  // ---- Naming/import settings ----
  namingSchemes: () =>
    request<{ schemes: ReadonlyArray<{ name: string; episodeTemplate: string; movieTemplate: string }>; roots: readonly string[] }>(
      "/api/v1/naming/schemes",
    ),
  saveNamingScheme: (name: string, episodeTemplate: string, movieTemplate: string) =>
    request<{ set: string }>("/api/v1/naming/schemes", {
      method: "POST",
      body: JSON.stringify({ name, episodeTemplate, movieTemplate }),
    }),
  previewNaming: (input: Record<string, unknown>) =>
    request<{ path: string; relativePath: string; scheme: string; kind: string }>("/api/v1/naming/preview", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  renamePlan: (scheme: string) =>
    request<{
      scheme: string;
      total: number;
      changed: number;
      plan: ReadonlyArray<{ itemKey: string; currentPath: string; newPath: string; changes: boolean }>;
    }>(`/api/v1/naming/rename-plan?scheme=${encodeURIComponent(scheme)}`),
  namingRecoveryGuidance: () =>
    request<{ guidance: readonly string[] }>("/api/v1/naming/recovery-guidance"),
  // ---- Product surface ----
  /** Library definitions (admin management; reads for any signed-in user). */
  importDestinations: (kind: "movie" | "series") =>
    request<DestinationChoice>(`/api/v1/acquisition/destinations?kind=${kind}`),
  libraryDefaults: (signal?: AbortSignal) =>
    request<LibraryDefaultsState>("/api/v1/acquisition/library-defaults", { signal }),
  saveLibraryDefaults: (value: Partial<Record<"movie" | "series", string | null>>) =>
    request<LibraryDefaultsState>("/api/v1/acquisition/library-defaults", { method: "PUT", body: JSON.stringify(value) }),
  libraries: () =>
    request<{ libraries: ReadonlyArray<LibraryRecord> }>("/api/v1/libraries"),
  /** `scan: true` starts a background scan after the save. */
  createLibrary: (input: Pick<LibraryRecord, "name" | "rootPath" | "kind"> & { scan?: boolean }) =>
    request<{ library: LibraryRecord; scan?: LibraryScanStatus; scanError?: string }>("/api/v1/libraries", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateLibrary: (id: string, input: Partial<Pick<LibraryRecord, "name" | "rootPath" | "kind">>) =>
    request<{ library: LibraryRecord }>(`/api/v1/libraries/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  setLibraryEnabled: (id: string, enabled: boolean) =>
    request<{ library: LibraryRecord }>(`/api/v1/libraries/${encodeURIComponent(id)}/enabled`, {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  removeLibrary: (id: string) =>
    request<{ removed: true; mediaFilesDeleted: false }>(`/api/v1/libraries/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /** Root-folder check of one library, or of all when `id` is absent. It does not touch each media file. */
  validateLibrary: (id?: string) =>
    request<{ results: ReadonlyArray<LibraryValidation> }>(
      `/api/v1/libraries/validate?scope=root${id ? `&libraryId=${encodeURIComponent(id)}` : ""}`,
    ),
  rescanLibrary: (id: string) =>
    request<{
      checked: number;
      discovered: number;
      existing: number;
      missingRemoved: number;
      skipped: number;
      errors: string[];
    }>(`/api/v1/libraries/${encodeURIComponent(id)}/rescan`, { method: "POST" }),
  /** Admin only: latest background scan of each library. Use `useLibraryScans` for shared polling. */
  libraryScans: ({ signal }: { signal?: AbortSignal } = {}) =>
    request<{ scans: ReadonlyArray<LibraryScanStatus> }>("/api/v1/libraries/scans", { signal }),
  /**
   * Admin only: start a background scan. Returns at once; `started: false` means one was already running.
   * `removeMissingTitles` is the `list` of missing files that the person confirmed as deleted.
   */
  startLibraryScan: (id: string, removeMissingTitles?: string) =>
    request<{ scan: LibraryScanStatus; started: boolean }>(`/api/v1/libraries/${encodeURIComponent(id)}/scan`, {
      method: "POST",
      ...(removeMissingTitles === undefined ? {} : { body: JSON.stringify({ removeMissingTitles }) }),
    }),
  /** Admin only: list folders under the trusted media roots. Errors carry `code`. */
  libraryFolders: (input: { path?: string; q?: string } = {}, { signal }: { signal?: AbortSignal } = {}) => {
    const params = new URLSearchParams();
    if (input.path) params.set("path", input.path);
    if (input.q) params.set("q", input.q);
    const query = params.toString();
    return request<LibraryFolderListing>(`/api/v1/libraries/folders${query ? `?${query}` : ""}`, { signal });
  },
  freeSpace: (id: string) =>
    request<{ availableBytes: number | null }>(`/api/v1/libraries/${encodeURIComponent(id)}/free-space`),
  /** Imported media catalog rows (per library or all). */
  catalog: (libraryId?: string) =>
    request<{ items: ReadonlyArray<CatalogItem> }>(
      `/api/v1/catalog${libraryId ? `?libraryId=${encodeURIComponent(libraryId)}` : ""}`,
    ),
  /** Indexer management (admin). */
  indexers: () => request<{ indexers: ReadonlyArray<IndexerRecord> }>("/api/v1/indexers"),
  indexerActivity: (id: string) => request<IndexerActivity>(`/api/v1/indexers/${encodeURIComponent(id)}/activity`),
  createIndexer: (input: IndexerWriteInput) =>
    request<{ indexer: IndexerRecord }>("/api/v1/indexers", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  readSiteFile: (siteFile: string) =>
    request<{ site: SiteFileSummary }>("/api/v1/indexers/site-file", {
      method: "POST",
      body: JSON.stringify({ siteFile }),
    }),
  updateIndexer: (id: string, input: IndexerUpdateInput) =>
    request<{ indexer: IndexerRecord }>(`/api/v1/indexers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteIndexer: (id: string) =>
    request<void>(`/api/v1/indexers/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: "{}",
    }),
  testIndexer: (id: string) =>
    request<{ ok: boolean; code?: string; detail?: string; categoryCount?: number; searchModes?: readonly string[]; probedUrl?: string }>(
      `/api/v1/indexers/${encodeURIComponent(id)}/test`,
      // A site file can need two searches of its site, and one search can need more than one page.
      { method: "POST", timeoutMs: 70_000 },
    ),
  /** Tests the settings of an open form. Nothing of the form is saved. */
  testIndexerDraft: (input: Pick<IndexerWriteInput, "protocol" | "baseUrl" | "apiKey" | "siteFile" | "siteValues"> & { readonly id?: string }) =>
    request<{ ok: boolean; code?: string; detail?: string; categoryCount?: number; searchModes?: readonly string[]; probedUrl?: string }>(
      "/api/v1/indexers/test",
      { method: "POST", body: JSON.stringify(input), timeoutMs: 70_000 },
    ),
  setIndexerEnabled: (id: string, enabled: boolean) =>
    request<{ indexer: IndexerRecord }>(`/api/v1/indexers/${encodeURIComponent(id)}/enabled`, {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  metadataStatus: () => request<MetadataProviderStatus>("/api/v1/acquisition/metadata"),
  configureMetadata: (apiKey: string) =>
    request<MetadataProviderStatus>("/api/v1/acquisition/metadata", {
      method: "PUT",
      body: JSON.stringify({ apiKey }),
    }),
  discovery: (signal?: AbortSignal) => request<DiscoverSuggestions>("/api/v1/acquisition/discover", { signal }),
  dismissSuggestion: ({ kind, externalId, provider }: MediaSearchCandidate, dismissed: boolean) =>
    request<{ dismissed: boolean }>("/api/v1/acquisition/discover/dismissed", {
      method: "PUT",
      body: JSON.stringify({ kind, externalId, provider, dismissed }),
    }),
  searchMedia: (query: string, kind: "movie" | "series" | "all", signal?: AbortSignal) =>
    request<{ candidates: ReadonlyArray<MediaSearchCandidate> }>(
      `/api/v1/acquisition/search?query=${encodeURIComponent(query)}&kind=${encodeURIComponent(kind)}`,
      { signal },
    ),
  searchDetails: ({ kind, externalId, provider, title }: MediaSearchCandidate, signal?: AbortSignal) =>
    request<{ candidate: MediaSearchCandidate }>(
      `/api/v1/acquisition/search/details?${new URLSearchParams({ kind, externalId, provider, title })}`, { signal }),
  managedIdentities: (signal?: AbortSignal) =>
    request<{ items: ManagedIdentity[] }>("/api/v1/acquisition/managed?view=identities", { signal }),
  managedMediaPage: (query: import("./admin/DenseGrid").ExplorerQuery, signal?: AbortSignal) => request<ManagedMediaPage>(`/api/v1/acquisition/managed?${explorerParams(query)}`, { signal }),
  managedMedia: (signal?: AbortSignal) =>
    request<{ items: ReadonlyArray<ManagedMediaItem> }>("/api/v1/acquisition/managed", { signal }),
  managedMediaDetail: (kind: ManagedMediaItem["kind"], id: string, signal?: AbortSignal) =>
    request<ManagedMediaDetail>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, { signal }),
  managedMediaSummary: (kind: ManagedMediaItem["kind"], id: string, signal?: AbortSignal) =>
    request<ManagedMediaSummary>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/summary`, { signal }),
  managedFiles: (kind: ManagedMediaItem["kind"], id: string, query: import("./admin/DenseGrid").ExplorerQuery, signal?: AbortSignal) =>
    request<{ items: ManagedFile[]; total: number; facets: Record<string, string[]> }>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/files?${explorerParams(query)}`, { signal }),
  managedHistory: (kind: ManagedMediaItem["kind"], id: string, limit: number, signal?: AbortSignal) =>
    request<TitleHistory>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/history?limit=${limit}`, { signal }),
  /** `unmatchedOnly` limits the group to files that still have no title, so matched episodes never change. */
  seriesGroup: (fileId: string, signal?: AbortSignal, options: { unmatchedOnly?: boolean } = {}) =>
    request<{ files: readonly SeriesGroupFile[] }>(`/api/v1/acquisition/series-groups/${encodeURIComponent(fileId)}${options.unmatchedOnly ? "?unmatchedOnly=1" : ""}`, { signal }),
  /**
   * Match every reviewed file of a grouped show. Each file keeps its own episode.
   * `allowLocalEpisodes` saves a number that the series does not list as a local episode.
   */
  matchSeriesGroup: (id: string, fileId: string, files: ReadonlyArray<Pick<SeriesGroupFile, "fileId" | "itemKey">>, options: { unmatchedOnly?: boolean; allowLocalEpisodes?: boolean } = {}) =>
    request<SeriesGroupResult>(`/api/v1/acquisition/managed/series/${encodeURIComponent(id)}/match-group`, {
      method: "POST",
      timeoutMs: 120_000,
      body: JSON.stringify({ fileId, files: files.map(({ fileId: id, itemKey }) => ({ fileId: id, itemKey })),
        ...(options.unmatchedOnly ? { unmatchedOnly: true } : {}), ...(options.allowLocalEpisodes ? { allowLocalEpisodes: true } : {}) }),
    }),
  /** Automatic matching again for the unmatched files of enabled libraries. */
  catalogRematch: (signal?: AbortSignal) => request<CatalogRematchStatus>("/api/v1/catalog/rematch?progress=1", { signal }),
  /** Starts a retry, or returns the retry that already runs. */
  startCatalogRematch: () => request<CatalogRematchStatus>("/api/v1/catalog/rematch", { method: "POST" }),
  addManagedMedia: (candidate: MediaSearchCandidate, policy: ManagedMediaPolicy) =>
    request<{ item: ManagedMediaItem; created: boolean }>("/api/v1/acquisition/managed", {
      method: "POST",
      body: JSON.stringify({
        kind: candidate.kind,
        externalId: candidate.externalId,
        provider: candidate.provider,
        title: candidate.title,
        year: candidate.year,
        overview: candidate.overview,
        artworkUrl: candidate.artworkUrl,
        availableAt: candidate.availableAt,
        ...policy,
        languages: policy.languages.split(",").map((value) => value.trim()).filter(Boolean),
      }),
    }),
  /**
   * Adds an unmonitored title with no provider identity, for one file that metadata search cannot place.
   * Create-only: when the name gives the id of a managed title, the server changes nothing and the error has
   * `code: "local_title_exists"` and `item`. A series gets only `episodeKey`.
   */
  addLocalTitle: (input: { kind: "movie" | "series"; title: string; year?: number; episodeKey?: string }) =>
    request<{ item: ManagedMediaItem; created: true }>("/api/v1/acquisition/managed/local", { method: "POST", body: JSON.stringify(input) }),
  updateManagedMedia: (kind: ManagedMediaItem["kind"], id: string, update: ManagedMediaUpdate) =>
    request<{ updated: true }>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(update),
    }),
  managedEpisodes: (id: string, query: import("./admin/DenseGrid").ExplorerQuery, signal?: AbortSignal) =>
    request<{ items: EpisodePresentation[]; total: number; facets: Record<string, string[]> }>(`/api/v1/acquisition/managed/series/${encodeURIComponent(id)}/episodes?${explorerParams(query)}`, { signal }),
  managedEpisodeFiles: (id: string, query: import("./admin/DenseGrid").ExplorerQuery, signal?: AbortSignal) =>
    request<{ items: EpisodeWithFiles[]; total: number; facets: Record<string, string[]> }>(`/api/v1/acquisition/managed/series/${encodeURIComponent(id)}/episodes?view=files&${explorerParams(query)}`, { signal }),
  refreshManagedMedia: (kind: ManagedMediaItem["kind"], id: string, reviewToken?: string) =>
    request<{ refreshed: true }>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/refresh`, {
      method: "POST",
      body: JSON.stringify({ ...(reviewToken ? { reviewToken } : {}) }),
    }),
  previewManagedMediaMove: (kind: ManagedMediaItem["kind"], id: string, fileId: string, versionId: string) =>
    request<{ rename: { source: string; destination: string } }>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/match`, {
      method: "POST", body: JSON.stringify({ fileId, versionId, previewMove: true }),
    }),
  matchManagedMedia: (kind: ManagedMediaItem["kind"], id: string, fileId: string, episodeKey?: string, versionId?: string, confirmMove?: boolean, expectedPath?: string, confirmCopy?: MovieCopyConflict) =>
    request<{ matched: true; itemKey: string; warnings?: string[]; additionalCopy?: true }>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/match`, {
      method: "POST",
      body: JSON.stringify({ fileId, ...(episodeKey ? { episodeKey } : {}), ...(versionId ? { versionId } : {}), ...(confirmMove ? { confirmMove: true } : {}), ...(expectedPath ? { expectedPath } : {}),
        ...(confirmCopy ? { confirmCopy: { installedFileId: confirmCopy.installedFileId, installedPath: confirmCopy.installedPath, sourcePath: confirmCopy.sourcePath } } : {}) }),
    }),
  /** A manual episode match. The person chose the number, so one that the series does not list is saved as a local episode. */
  matchManagedEpisode: (id: string, fileId: string, episodeKey: string) =>
    request<{ matched: true; itemKey: string; warnings?: string[] }>(`/api/v1/acquisition/managed/series/${encodeURIComponent(id)}/match`, {
      method: "POST", body: JSON.stringify({ fileId, episodeKey, allowLocalEpisodes: true }),
    }),
  deleteManagedMedia: (kind: ManagedMediaItem["kind"], id: string) =>
    request<void>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: "{}",
    }),
  uploadManagedArtwork: (kind: ManagedMediaItem["kind"], id: string, variant: ManagedArtworkVariant, image: string) =>
    request<{ variant: ManagedArtworkVariant; custom: true }>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/artwork/${variant}`, {
      method: "PUT", body: JSON.stringify({ image }),
    }),
  resetManagedArtwork: (kind: ManagedMediaItem["kind"], id: string, variant: ManagedArtworkVariant) =>
    request<{ variant: ManagedArtworkVariant; custom: false }>(`/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/artwork/${variant}`, {
      method: "DELETE", body: "{}",
    }),
  setManagedTags: (kind: ManagedMediaItem["kind"], id: string, tags: string[]) =>
    request<{ tags: string[] }>(`/api/v1/acquisition/managed/${kind}/${encodeURIComponent(id)}/tags`, { method: "PUT", body: JSON.stringify({ tags }) }),
  managedReleases: (kind: ManagedMediaItem["kind"], id: string, signal?: AbortSignal, episodeKey?: string, query?: string, versionId?: string) =>
    request<ManagedReleaseSearch>(
      `/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/releases?${new URLSearchParams({ ...(episodeKey ? { episodeKey } : {}), ...(query ? { query } : {}), ...(versionId ? { versionId } : {}) })}`,
      // The server waits up to 20 seconds for each torrent site, and a search before it can hold the site.
      { signal, timeoutMs: 45_000 },
    ),
  grabManagedRelease: (kind: ManagedMediaItem["kind"], id: string, releaseId: string, episodeKey?: string, query?: string, versionId?: string, overrideReasons?: readonly string[]) =>
    request<{ download: { readonly downloadId: string; readonly itemKey: string; readonly state: string } }>(
      `/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/grab`,
      { method: "POST", body: JSON.stringify({ releaseId, ...(episodeKey ? { episodeKey } : {}), ...(query ? { query } : {}), ...(versionId ? { versionId } : {}), ...(overrideReasons ? { overrideReasons } : {}) }),
        // The server gives a download client a minute to take the release.
        timeoutMs: 70_000 },
    ),
  allowManagedRelease: (kind: ManagedMediaItem["kind"], id: string, blockId: string) =>
    request<{ allowed: true }>(
      `/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/allow-release`,
      { method: "POST", body: JSON.stringify({ blockId }) },
    ),
  autoSearchManaged: (kind: ManagedMediaItem["kind"], id: string, filter: { episodeKey?: string; versionId?: string; refusedIndexers?: string[] } = {}) =>
    request<AutoSearchResult>(
      `/api/v1/acquisition/managed/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/auto-search`,
      // A series can search up to ten episodes in one request.
      { method: "POST", body: JSON.stringify(filter), timeoutMs: 120_000 },
    ),
  usenetConfiguration: () =>
    request<UsenetConfigurationStatus>("/api/v1/acquisition/usenet"),
  configureUsenet: (servers: ReadonlyArray<UsenetServerWrite>) =>
    request<UsenetConfigurationStatus>("/api/v1/acquisition/usenet", {
      method: "PUT",
      body: JSON.stringify({ servers }),
    }),
  testUsenetServer: (server: UsenetServerWrite) =>
    request<{ ok: true; server: UsenetServerConfig }>("/api/v1/acquisition/usenet/test", {
      method: "POST",
      body: JSON.stringify({ server }),
    }),
  downloadApps: () => request<{ apps: DownloadApp[] }>("/api/v1/downloads/apps", { cache: "no-store" }),
  downloadAppStatus: (app: DownloadAppId) =>
    request<{ ok: boolean; version?: string; error?: string }>(`/api/v1/downloads/apps/${app}/status`, { cache: "no-store" }),
  testDownloadApp: (app: DownloadAppId, draft: DownloadAppDraft) =>
    request<{ ok: true; version: string; folder: string }>(`/api/v1/downloads/apps/${app}/test`, { method: "POST", body: JSON.stringify(draft), timeoutMs: 45_000 }),
  /** `use` also sends new downloads to the app. */
  saveDownloadApp: (app: DownloadAppId, draft: DownloadAppDraft, use: boolean) =>
    request<{ apps: DownloadApp[]; version: string; folder: string }>(`/api/v1/downloads/apps/${app}`, { method: "PUT", body: JSON.stringify({ ...draft, use }), timeoutMs: 70_000 }),
  chooseDownloadClient: (app: DownloadAppId, client: "app" | "built-in") =>
    request<{ apps: DownloadApp[] }>(`/api/v1/downloads/apps/${app}/client`, { method: "PUT", body: JSON.stringify({ client }) }),
  disconnectDownloadApp: (app: DownloadAppId) =>
    request<{ apps: DownloadApp[] }>(`/api/v1/downloads/apps/${app}`, { method: "DELETE" }),
  torrentStatus: () => request<TorrentRuntimeStatus>("/api/v1/acquisition/torrent"),
  configureTorrent: (
    config: readonly string[] | { readonly downloadRoots?: readonly string[]; readonly internetDownloadsEnabled?: boolean },
  ) => request<TorrentRuntimeStatus>("/api/v1/acquisition/torrent", {
    method: "PUT",
    body: JSON.stringify(Array.isArray(config) ? { downloadRoots: config } : config),
  }),
  vpnStatus: () => request<VpnStatus>("/api/v1/acquisition/vpn"),
  vpnPreflight: () => request<VpnPreflight>("/api/v1/acquisition/vpn/preflight", { method: "POST" }),
  vpnProfilePreview: (signal?: AbortSignal) => request<{ source: "active" | "latest"; preview: WireguardProfilePreview }>("/api/v1/acquisition/vpn/profile-preview", { method: "POST", cache: "no-store", ...(signal ? { signal } : {}) }),
  configureVpn: (clientIds: readonly string[], configText: string) => request<VpnStatus>("/api/v1/acquisition/vpn", { method: "PUT", body: JSON.stringify({ clientIds, configText }), timeoutMs: VPN_CHANGE_TIMEOUT_MS }),
  protectVpnClient: (clientId: string) => request<VpnStatus>("/api/v1/acquisition/vpn/protect", { method: "POST", body: JSON.stringify({ clientId }), timeoutMs: VPN_CHANGE_TIMEOUT_MS }),
  reconnectVpn: (clientId: string) => request<VpnStatus>("/api/v1/acquisition/vpn/reconnect", { method: "POST", body: JSON.stringify({ clientId }), timeoutMs: VPN_CHANGE_TIMEOUT_MS }),
  disconnectVpn: (clientId: string) => request<VpnStatus>("/api/v1/acquisition/vpn/disconnect", { method: "POST", body: JSON.stringify({ clientId, confirmDirect: true }), timeoutMs: VPN_CHANGE_TIMEOUT_MS }),
  // ---- Operations surface ----
  downloadSpeed: (since?: string) => request<DownloadSpeed>(`/api/v1/downloads/speed${since ? `?since=${encodeURIComponent(since)}` : ""}`),
  downloadSettings: () => request<{ engines: DownloadSettingsEngine[] }>("/api/v1/downloads/settings", { cache: "no-store" }),
  saveDownloadSettings: (engine: DownloadSettingsEngineId, settings: DownloadLimits, expected: DownloadLimits) =>
    request<Extract<DownloadSettingsEngine, { status: "ready" }> & { changed: boolean }>(`/api/v1/downloads/settings/${engine}`, {
      method: "PUT",
      body: JSON.stringify({ settings, expected }),
    }),
  downloadSpeedLimits: () => request<{ providers: DownloadSpeedLimit[] }>("/api/v1/downloads/speed-limits", { cache: "no-store" }),
  saveDownloadSpeedLimit: ({ engine, id, bytesPerSecond }: DownloadSpeedLimit) =>
    request<DownloadSpeedLimit>(`/api/v1/downloads/speed-limits/${engine}`, { method: "PUT", body: JSON.stringify({ id, bytesPerSecond }) }),
  downloadUsage: (days: number) => request<DownloadUsage>(`/api/v1/downloads/usage?days=${days}`),
  /** `failed` counts failed downloads still in the queue, `spaceWait` queued downloads that wait for free space. Older servers omit both. */
  activeDownloads: () => request<{ jobs: ActiveDownload[]; total: number; failed?: number; spaceWait?: number; issues?: OpenIssue[]; imports?: { jobs: ActiveImport[]; total: number; failed: number } }>("/api/v1/queue/active"),
  /** `jobId` returns only that download. */
  queue: (includeHistory = false, query?: import("./admin/DenseGrid").ExplorerQuery, jobId?: string, view?: "live" | "history") =>
    request<{ jobs: ReadonlyArray<DownloadJob>; total?: number; facets?: Record<string, string[]> }>(
      `/api/v1/queue?includeHistory=${includeHistory ? "1" : "0"}${view ? `&view=${view}` : ""}${query ? `&${explorerParams(query)}` : ""}${jobId ? `&${new URLSearchParams({ jobId })}` : ""}`,
    ),
  /** Monitored series with many missing episodes that aired, largest first. */
  seriesBacklogs: () => request<{ series: ReadonlyArray<SeriesBacklog> }>("/api/v1/acquisition/backlog"),
  wanted: (query: import("./admin/DenseGrid").ExplorerQuery) =>
    request<{ items: ReadonlyArray<WantedLedgerItem>; total: number; facets: Record<string, string[]> }>(
      `/api/v1/acquisition/wanted?${explorerParams(query)}`,
    ),
  createDownload: (input: { kind: "torrent" | "usenet"; title: string; sourceUrl: string }) =>
    request<{ job: DownloadJob; created: boolean }>("/api/v1/queue", {
      method: "POST",
      body: JSON.stringify(input),
      timeoutMs: 70_000,
    }),
  queueAction: (
    jobId: string,
    action: "pause" | "resume" | "retry" | "remove",
    opts: { priority?: number; deleteDataFiles?: boolean; expectedState?: DownloadJob["state"]; blockRelease?: boolean } = {},
  ) =>
    request<{ job?: DownloadJob; removed?: boolean; dataFilesDeleted?: boolean | "unknown"; releaseBlocked?: boolean; note?: string }>(
      `/api/v1/queue/${encodeURIComponent(jobId)}/actions`,
      { method: "POST", body: JSON.stringify({ action, ...opts }) },
    ),
  moveQueued: (jobId: string, move: QueueMoveRequest) =>
    request<{ moved: true; position: number; total: number }>(
      `/api/v1/queue/${encodeURIComponent(jobId)}/actions`, { method: "POST", body: JSON.stringify({ action: "move", ...move }) }),
  pluginDetail: (id: string) =>
    request<{
      manifest: { id: string; version: string; provides: readonly string[]; requires: readonly string[] };
      state: string;
      restartCount: number;
      requiredBy: readonly string[];
      serviceImpact: string | null;
    }>(`/api/v1/plugins/${encodeURIComponent(id)}/detail`),
  previewPlugin: (file: File) => request<PluginInstallPreview>("/api/v1/plugins/uploads", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file, timeoutMs: 120_000 }),
  installPlugin: (token: string, acknowledgeUnlisted: boolean) => request<{ plugin: InstalledPluginInfo }>("/api/v1/plugins/install", { method: "POST", body: JSON.stringify({ token, acknowledgeUnlisted }), timeoutMs: 120_000 }),
  pluginAction: (id: string, action: "restart" | "disable" | "enable" | "rollback" | "uninstall", confirmed = false) =>
    request<{ plugin?: { id: string; state: string }; impact?: string; error?: string }>(
      `/api/v1/plugins/${encodeURIComponent(id)}/actions`,
      { method: "POST", body: JSON.stringify({ action, confirmed }) },
    ),
  setUserRole: (id: string, role: "admin" | "viewer") =>
    request<{ saved: boolean }>(`/api/v1/users/${encodeURIComponent(id)}/role`, {
      method: "PUT",
      body: JSON.stringify({ role }),
    }),
  resetUserPassword: (id: string, password: string) =>
    request<{ saved: boolean }>(`/api/v1/users/${encodeURIComponent(id)}/password-reset`, {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  revokeUserSessions: (id: string) =>
    request<{ revoked: number }>(`/api/v1/users/${encodeURIComponent(id)}/sessions/revoke`, { method: "POST" }),
  setUserActive: (id: string, active: boolean) =>
    request<{ saved: boolean }>(`/api/v1/users/${encodeURIComponent(id)}/active`, {
      method: "PUT",
      body: JSON.stringify({ active }),
    }),
  userLibraries: (id: string) =>
    request<{ libraryIds: readonly string[] }>(`/api/v1/users/${encodeURIComponent(id)}/libraries`),
  setUserLibraries: (id: string, libraryIds: readonly string[]) =>
    request<{ saved: boolean }>(`/api/v1/users/${encodeURIComponent(id)}/libraries`, {
      method: "PUT",
      body: JSON.stringify({ libraryIds }),
    }),
  activity: (filters: ActivityFilters, options: { signal?: AbortSignal } = {}) =>
    request<ActivityPage>(`/api/v1/system/activity?${activityParams(filters)}`, { signal: options.signal }),
  activityTimeline: (filters: ActivityFilters & { readonly minutes?: number; readonly buckets: number }, options: { signal?: AbortSignal } = {}) =>
    request<ActivityTimeline>(`/api/v1/system/activity/timeline?${activityParams(filters)}`, { signal: options.signal }),
  apiKeys: () => request<{ keys: ReadonlyArray<ApiKeyRecord> }>("/api/v1/api-keys"),
  createApiKey: (name: string, scopes: readonly string[], expiresAt?: string | null) =>
    request<{ key: ApiKeyRecord; secret: string }>("/api/v1/api-keys", {
      method: "POST",
      body: JSON.stringify({ name, scopes, ...(expiresAt !== undefined ? { expiresAt } : {}) }),
    }),
  revokeApiKey: (id: string) =>
    request<{ revoked: boolean }>(`/api/v1/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
  webhooks: () => request<{ webhooks: ReadonlyArray<WebhookRecord> }>("/api/v1/webhooks"),
  createWebhook: (url: string, eventTypes: readonly string[], secretEnvVar: string) =>
    request<{ webhook: WebhookRecord }>("/api/v1/webhooks", {
      method: "POST",
      body: JSON.stringify({ url, eventTypes, secretEnvVar }),
    }),
  deleteWebhook: (id: string) =>
    request<{ deleted: boolean }>(`/api/v1/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  testWebhookDraft: (url: string, secretEnvVar: string) =>
    request<{ ok: boolean; status: number }>("/api/v1/webhooks/test", {
      method: "POST", body: JSON.stringify({ url, secretEnvVar, eventTypes: [] }),
    }),
  testWebhook: (id: string) =>
    request<{ ok: boolean; status?: number; code?: string; detail?: string }>(
      `/api/v1/webhooks/${encodeURIComponent(id)}/test`,
      { method: "POST", body: "{}" },
    ),
  mcpStatus: () => request<McpStatus>("/api/v1/mcp/status"),
  clientListener: (protocol: ClientProtocol) => request<ClientListenerStatus>(`/api/v1/system/${protocol}`),
  revokeClientDevice: (protocol: ClientProtocol, id: string) =>
    request<ClientListenerStatus>(`/api/v1/system/${protocol}/devices/${encodeURIComponent(id)}/revoke`, { method: "POST", body: "{}" }),
  setClientPort: (protocol: ClientProtocol, port: number) =>
    request<ClientListenerStatus>(`/api/v1/system/${protocol}/port`, { method: "PUT", body: JSON.stringify({ port }) }),
  updateMcpConfig: (configuration: McpConfiguration) =>
    request<{ saved: boolean; status: McpStatus }>("/api/v1/mcp/config", {
      method: "PUT",
      body: JSON.stringify(configuration),
      timeoutMs: 30_000,
    }),
  /** With `keyId`, the test also confirms that the value belongs to this saved key. */
  testMcpConnection: (apiKey: string, keyId?: string) =>
    request<McpConnectionTestResult>("/api/v1/mcp/test", {
      method: "POST",
      body: JSON.stringify({ apiKey, ...(keyId ? { keyId } : {}) }),
      timeoutMs: 40_000,
    }),
  /**
   * `duplicate` lists only files with a suspected copy, matched or not.
   * `includeDuplicates` adds `duplicateGroup` to each row without filtering;
   * only the Matching Files grid asks for it, so other lists stay fast.
   */
  catalogPage: (opts: { page?: number; pageSize?: number; search?: string; sort?: string; dir?: string; libraryId?: string; quality?: string; videoCodec?: string; bluRayRemux?: boolean; match?: string; duplicate?: boolean; includeDuplicates?: boolean; titles?: boolean; signal?: AbortSignal } = {}) => {
    const q = new URLSearchParams();
    if (opts.page) q.set("page", String(opts.page));
    if (opts.pageSize) q.set("pageSize", String(opts.pageSize));
    if (opts.search) q.set("search", opts.search);
    if (opts.sort) q.set("sort", opts.sort);
    if (opts.quality) q.set("quality", opts.quality);
    if (opts.videoCodec) q.set("videoCodec", opts.videoCodec);
    if (opts.bluRayRemux) q.set("bluRayRemux", "true");
    if (opts.match) q.set("match", opts.match);
    if (opts.duplicate) q.set("duplicate", "1");
    if (opts.includeDuplicates) q.set("includeDuplicates", "1");
    // One file for each title, closest name first.
    if (opts.titles) q.set("titles", "1");
    if (opts.dir) q.set("dir", opts.dir);
    if (opts.libraryId) q.set("libraryId", opts.libraryId);
    const qs = q.toString();
    return request<CatalogPageResult>(`/api/v1/catalog/page${qs ? `?${qs}` : ""}`, { signal: opts.signal });
  },
  /**
   * Compares a suspected duplicate with the file that stays. `fileId` is the
   * file to remove; without `keepFileId` the server chooses the file to keep.
   * A 409 refuses an unsafe pair, for example the primary file of a title.
   * `transfer` lets an explicit pair keep a copy in place of a movie's matched or primary file.
   */
  previewDuplicateRemoval: (input: { fileId: string; keepFileId?: string }) =>
    request<DuplicatePreview>("/api/v1/catalog/duplicates/preview", { method: "POST", body: JSON.stringify(input.keepFileId ? { fileId: input.fileId, keepFileId: input.keepFileId, transfer: true } : { fileId: input.fileId, compare: true, transfer: true }) }),
  /** Moves one compared file to the recycle bin. Only a token from the preview of the same pair is accepted. `transfer` repeats the preview's.
   *  A recycle bin on another disk needs a copy of the file, so the wait is as long as the limit of the server. */
  recycleDuplicate: (input: { fileId: string; keepFileId: string; token: string; transfer?: boolean }) =>
    request<{ recycled: true; warnings: string[] }>("/api/v1/catalog/duplicates/recycle", { method: "POST", body: JSON.stringify({ fileId: input.fileId, keepFileId: input.keepFileId, token: input.token, ...(input.transfer ? { transfer: true } : {}) }), timeoutMs: 30 * 60_000 }),
  /** One catalog file by ID, so a file issue opens the same match pane as the file grid. Administrators only. */
  catalogItem: (fileId: string, signal?: AbortSignal) =>
    request<{ item: CatalogItem }>(`/api/v1/catalog/items/${encodeURIComponent(fileId)}`, { signal }),
  exportConfiguration: () => request<Record<string, unknown>>("/api/v1/system/configuration", { timeoutMs: CONFIGURATION_FILE_TIMEOUT_MS }),
  importConfiguration: (file: unknown) => request<{ note: string }>("/api/v1/system/configuration/import", {
    method: "POST", body: JSON.stringify(file), timeoutMs: CONFIGURATION_FILE_TIMEOUT_MS,
  }),
  cancelConfigurationImport: () => request<{ cancelled: boolean }>("/api/v1/system/configuration/import", { method: "DELETE" }),
  backupSettings: () => request<{ directory: string; retention: number; enabled: boolean; schedule: string; supported: boolean; pendingImport: boolean; nextRunAt: string | null; latestRun: { state: string; outcome: string | null; error: string | null } | null }>("/api/v1/system/backup/settings"),
  updateBackupSettings: (settings: { directory: string; retention: number; enabled: boolean; schedule: string }) => request<unknown>("/api/v1/system/backup/settings", { method: "PUT", body: JSON.stringify(settings) }),
  backup: () => request<{ path: string; includes: readonly string[] }>("/api/v1/system/backup", {
    method: "POST", body: "{}", timeoutMs: CONFIGURATION_FILE_TIMEOUT_MS,
  }),
  restore: (path: string) =>
    request<{ restored: boolean; note: string }>("/api/v1/system/restore", {
      method: "POST",
      body: JSON.stringify({ path }),
      timeoutMs: CONFIGURATION_FILE_TIMEOUT_MS,
    }),
  updates: ({ signal }: { signal?: AbortSignal } = {}) => request<UpdateStatus>("/api/v1/system/updates", { signal }),
  updateHistory: ({ signal }: { signal?: AbortSignal } = {}) => request<UpdateHistory>("/api/v1/system/updates/history", { signal }),
  /** The server reads the release file from the internet, so this can take longer than other requests. */
  checkForUpdates: () => request<UpdateStatus>("/api/v1/system/updates/check", { method: "POST", timeoutMs: 60_000 }),
  setUpdateCheck: (checkEnabled: boolean) => request<UpdateStatus>("/api/v1/system/updates/settings", { method: "PUT", body: JSON.stringify({ checkEnabled }) }),
  installUpdate: (version: string) => request<UpdateStatus>("/api/v1/system/updates/install", { method: "POST", body: JSON.stringify({ version }), timeoutMs: 60_000 }),
  diagnostics: ({ signal }: { signal?: AbortSignal } = {}) => request<DiagnosticsReport>("/api/v1/system/diagnostics", { signal }),
  reportClientIncident: (incident: ClientIncidentReport) =>
    request<{ recorded: boolean; duplicate: boolean; incidentId?: string }>("/api/v1/system/client-incidents", {
      method: "POST",
      body: JSON.stringify(incident),
      timeoutMs: 5_000,
    }),
  supportBundlePreview: () =>
    request<{ sections: readonly string[]; mediaNamesRedacted: boolean; secretsRedacted: boolean }>(
      "/api/v1/system/support-bundle/preview",
    ),
  supportBundle: (includeMediaNames: boolean) =>
    request<{ bundle: Record<string, unknown> }>("/api/v1/system/support-bundle", {
      method: "POST",
      body: JSON.stringify({ includeMediaNames }),
    }),
  filmLists: ({ signal }: { signal?: AbortSignal } = {}) =>
    request<FilmListsOverview>("/api/v1/film-lists", { signal }),
  createFilmList: (input: CreateFilmListInput) =>
    request<{ list: FilmListConfig }>("/api/v1/film-lists", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateFilmList: (id: string, input: UpdateFilmListInput) =>
    request<{ list: FilmListConfig }>(`/api/v1/film-lists/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteFilmList: (id: string) =>
    request<{ deleted: boolean }>(`/api/v1/film-lists/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  previewFilmList: (input: {
    readonly source: CreateFilmListInput["source"];
    readonly filters?: CreateFilmListInput["filters"];
    readonly caps?: CreateFilmListInput["caps"];
    readonly totalAdded?: number;
  }) =>
    request<{ preview: FilmListPreviewResult }>("/api/v1/film-lists/preview", {
      method: "POST",
      body: JSON.stringify(input),
      timeoutMs: 30_000,
    }),
  runFilmList: (id: string) =>
    request<{ run: FilmListRunRecord }>(`/api/v1/film-lists/${encodeURIComponent(id)}/run`, {
      method: "POST",
      timeoutMs: 30_000,
    }),
  approveFilmListReview: (id: string) =>
    request<{ item: FilmListReviewItem }>(`/api/v1/film-lists/review/${encodeURIComponent(id)}/approve`, {
      method: "POST",
    }),
  dismissFilmListReview: (id: string) =>
    request<{ item: FilmListReviewItem }>(`/api/v1/film-lists/review/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
    }),
};
import { ONBOARDING_STEPS, SETUP_FLOW, type OnboardingState, type OnboardingPreferences } from "@tantalar/contracts";
import type {
  CreateFilmListInput,
  FilmListConfig,
  FilmListPreviewResult,
  FilmListReviewItem,
  FilmListRunRecord,
  UpdateFilmListInput,
} from "@tantalar/contracts";
export type {
  CreateFilmListInput,
  FilmListCandidate,
  FilmListCaps,
  FilmListConfig,
  FilmListDecisionKind,
  FilmListFilters,
  FilmListMode,
  FilmListPreviewItem,
  FilmListPreviewResult,
  FilmListReviewItem,
  FilmListReviewStatus,
  FilmListRunRecord,
  FilmListSource,
  FilmListSourceKind,
  TraktChartKind,
  UpdateFilmListInput,
} from "@tantalar/contracts";

export interface FilmListsOverview {
  readonly lists: readonly FilmListConfig[];
  readonly reviewQueue: readonly FilmListReviewItem[];
  readonly runs: readonly FilmListRunRecord[];
}

function checkOnboardingResponse(state: OnboardingState): OnboardingState {
  if (state?.version !== 2 || !(SETUP_FLOW as readonly string[]).includes(state.currentStep)
    || ONBOARDING_STEPS.some(id => !["pending", "configured", "done", "skipped", "failed"].includes(state.steps?.[id]?.status))) {
    throw new Error("Setup received an incompatible server response. Restart the Tantalar server, reload this page, and retry setup.");
  }
  return state;
}
