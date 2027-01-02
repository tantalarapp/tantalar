/**
 * Operations surface.
 *
 * One route module for the operational admin surface:
 *  - /api/v1/queue        durable download jobs (list + per-job actions);
 *  - /api/v1/plugins/:id  enable/disable/restart plugin management;
 *  - /api/v1/users/:id    role change, password reset, session revoke,
 *                         deactivation (last-admin safeguard enforced in
 *                         AuthService), library access grants;
 *  - /api/v1/api-keys     create (secret shown once) / list / revoke;
 *  - /api/v1/webhooks     destinations + signing env var + delivery status;
 *  - /api/v1/mcp/status   read-only MCP module status;
 *  - /api/v1/catalog      server-side pagination/sort/filter;
 *  - /api/v1/system/audit security audit log;
 *  - /api/v1/system/activity audit and event log pages, with timeline counts;
 *  - /api/v1/system/backup|restore   validated backup/restore;
 *  - /api/v1/system/diagnostics|support-bundle  redacted diagnostics.
 *
 * Security: every route requires an authenticated session; mutations are
 * admin-only and CSRF-protected. API keys open only the queue list
 * (queue.read) and the queue job actions (queue.write). Secrets appear exactly once at creation
 * and are never persisted or echoed. Audit-log writes cover every
 * security-sensitive mutation; audit rows never contain secrets.
 */
import { CLIENT_PROTOCOLS, type ClientProtocol } from "@tantalar/config";
import type { DeviceTokenService } from "./jellyfin/device-tokens.js";
import { ClientPortBody, ClientPortError, type ClientPortSetting } from "./jellyfin/port-setting.js";
import { moveQueuedDownload, queuePlaces } from "./download-queue-order.js";
import { collectionPage, collectionFacets, mediaCollectionFields, searchMatcher } from "./collection-page.js";
import { episodesWithFiles } from "./episode-files.js";
import { fuzzyMatcher } from "./fuzzy-search.js";
import { libraryNames, nameRanker, titleNamesOf } from "./name-rank.js";
import { Type, type Static } from "@sinclair/typebox";
import { createHash, randomUUID } from "node:crypto";
import { deliverWebhook, testPublicWebhook } from "dev.tantalar.plugin.webhook/delivery";
import { createMovieMetadataService } from "./movie-metadata.js";
import { KeptLists, MEDIA_TAGS_OWNER } from "./kept-lists.js";
import { titleAddedDates, titleCoverage, type MissingEpisodes } from "./title-coverage.js";
import { ArtworkUploadError, customArtworkVersion, MANAGED_ARTWORK_BASE64_LENGTH, ManagedArtworkStore, normalizeManagedArtwork, versionedArtworkUrl } from "./managed-artwork.js";
import { readFile, statfs } from "node:fs/promises";
import { freemem, loadavg, totalmem } from "node:os";
import { getVersionMetadata } from "./version.js";
import type { GpuMonitor } from "./gpu-monitor.js";
import { polledFfmpegProbe, probeFfmpeg } from "./ffmpeg-command.js";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely } from "kysely";
import { DownloadJobStore, LibraryRepository, currentSpaceWait, importFailure, isReplaceable, ReleaseDecisionStore, PluginDocumentStore, humanReason, jsonText, type Db } from "@tantalar/db";
import { API_KEY_SCOPES, detectVideoCodec, isBlurayRemux, type ApiKeyScope, type FileVideoCodecName, uuidv7, EventTypes, SPACE_WAIT_WARNING_PREFIX, parseEpisodeItemKey, countEpisodeBacklog, nextFreeSpecial, isDownloadClientError, grabPauseOf, validateDownloadRequest, type BrowserCapabilities, type MediaMetadataSnapshot, type DownloadJobRecord, type DownloadStatus, type PlaybackPolicy, type QualityProfile, type ReleaseKind } from "@tantalar/contracts";
import { API_KEY_PREFIX, AuthService, type Role } from "./auth.js";
import { getInternalApiKey } from "./internal-api-key.js";
import type { Supervisor } from "./supervisor.js";
import type { ServiceContainer } from "./container.js";
import type { EventBus } from "./events.js";
import { addToClient, dropReplaced, GrabPipeline, heldDownload } from "./acquisition/pipeline.js";
import { isConfirmedOverride, isOverridable } from "./acquisition/override.js";
import { autoSearchManaged, listManagedWanted, refreshManagedDispatchContext, normalizeQualityProfile, searchManagedReleases } from "./acquisition/managed-search.js";
import { blockId, queueBlockKey, releaseFingerprint, releaseSourceRef } from "./acquisition/comparer.js";
import { CONFIGURED_INDEXERS, type IndexerSettingsService } from "./indexer-settings.js";
import type { SecretStore } from "./secret-store.js";
import type { Scheduler } from "./scheduler.js";
import { registerUpdateRoutes, type Updates } from "./updates.js";
import { registerJobRoutes } from "./job-routes.js";
import { registerVpnProfilePreviewRoute } from "./vpn-profile-preview-route.js";
import type { SavedVpnProfilePreview } from "./download-vpn.js";
import { registerActivityLogRoutes } from "./activity-log.js";
import { registerOverviewTimelineRoutes } from "./overview-timeline.js";
import { refreshManagedMetadata } from "./managed-metadata-refresh.js";
import { VersionProfiles, VersionProfileBody, WantedVersionProfileIds, wantedVersionProfileIds, type VersionProfileInput } from "./version-profiles.js";
import { QualitySettings, QualitySettingsBody, releaseQualityTarget, type QualityConfiguration } from "./quality-settings.js";
import { ImportVerificationBody, getStrictVerification, setStrictVerification } from "./import-verification.js";
import { acquireReturnedFiles, assignCatalogFile, assignSeriesFiles, localEpisodeTitle, presentDestination, type MovieCopy, type SeriesFileAssignment } from "./catalog-identification.js";

import { catalogSeriesFiles, catalogTitleCounts } from "./series-groups.js";
import { planSeriesCorrection, scopeChanged, seriesScopeOf, type SeriesOutcome } from "./series-correction.js";
import { registerFileIssueRoutes } from "./file-issues.js";
import { registerDuplicateRecycleRoutes } from "./duplicate-recycle.js";
import { registerLocalTitleRoute } from "./local-title.js";
import { registerTitleHistoryRoute, settingChanges } from "./title-history.js";
import { FileMaintenance } from "./file-maintenance.js";
import { Backups, CONFIGURATION_LIMIT } from "./backups.js";
import { describePluginDisableImpact, type PluginInstallationManager } from "./plugin-installation.js";
import { DEFAULT_PLUGIN_PACKAGE_LIMITS } from "./plugin-package.js";
import { DEFAULT_CONFIG } from "@tantalar/config";
import { AMBIGUOUS_DOWNLOAD_REASON, isUnknownDownload, LOST_COMPLETED_WARNING, LOST_DOWNLOAD_REASON, notImportedNote, QueueJobOwners } from "./download-manager.js";
import { usageDay, type DiskReading, type DownloadUsageRecorder } from "./download-usage.js";
import type { SystemLoadMonitor } from "./system-load.js";
import { registerDownloadAppRoutes, type DownloadApps } from "./download-apps.js";
import { appInUse, clientsOf, downloadAppMessage, downloadClientFor } from "./download-route.js";
import { registerDownloadSettingsRoutes } from "./download-settings-routes.js";
import { fileBluRayRemux, remuxField, type FileSource } from "./file-sources.js";
import { fileVideoCodec, videoCodecsOf, videoQuality, type MediaProbeDetail } from "./media-probe.js";
import { acknowledgedIssues, listIssues, type OpenIssue } from "./issue-acknowledgements.js";
import { INCIDENT_DISMISSALS_KEY, readIncidentDismissals, type IncidentDismissals } from "./incident-dismissals.js";
import { preferencesText } from "./ui-preferences.js";
import { duplicateGroups } from "./duplicate-evidence.js";
import { SEEDS_PER_SOURCE, suggestionGroups, titleIds, watchedTitleIds, type SeedSource } from "./discover-suggestions.js";
import { validatePublicUrl, FilmListNotFoundError, FilmListValidationError, type FilmListService } from "./film-lists.js";

/** Scanned files keep this key prefix until they are identified. */
const UNMATCHED_PREFIX = "existing:";

export interface DownloadDisk {
  readonly kind: "usenet" | "torrent";
  root: string | null;
}

const firstDownloadRoot = (roots: unknown) => Array.isArray(roots) ? roots.find((root): root is string => typeof root === "string" && root.trim().length > 0) ?? null : null;

type PluginEntries = Readonly<Record<string, { enabled?: boolean; config?: Record<string, unknown> } | undefined>>;

/**
 * The first download folder of native Usenet, or of native Torrent when Usenet is off.
 * `storedTorrentRoots` is the torrent override saved from Control; it wins over the file, as in the plugin.
 */
export function primaryDownloadDisk(plugins: PluginEntries, storedTorrentRoots?: unknown): DownloadDisk | null {
  if (plugins["dev.tantalar.plugin.usenet-native"]?.enabled) {
    return { kind: "usenet", root: firstDownloadRoot(plugins["dev.tantalar.plugin.usenet-native"]?.config?.downloadRoots) };
  }
  const torrent = plugins["dev.tantalar.plugin.torrent-native"];
  if (!torrent?.enabled) return null;
  return { kind: "torrent", root: firstDownloadRoot(Array.isArray(storedTorrentRoots) ? storedTorrentRoots : torrent.config?.downloadRoots) };
}

/**
 * One statfs call on the known folder, so a 2-second sample stays light.
 * A failed reading stays unavailable: it never falls back to the database disk.
 */
export async function readDownloadDisk(disk: DownloadDisk | null): Promise<DiskReading | null> {
  if (!disk) return null;
  const { kind, root } = disk;
  const volume = root ? await statfs(root).catch(() => null) : null;
  const totalBytes = volume ? volume.blocks * volume.bsize : 0;
  return volume && totalBytes > 0
    ? { kind, usedBytes: totalBytes - volume.bavail * volume.bsize, totalBytes }
    : { kind, usedBytes: null, totalBytes: null };
}

export interface OpsDeps {
  probeDetail?: (fileId: string) => MediaProbeDetail | undefined;
  /** What the release name of the import said about this catalog file. */
  importedSource?: (fileId: string) => FileSource | undefined;
  /** Names the state of every input of the list of managed titles. Null: unknown, so no list is kept. */
  managedRevision?: () => Promise<string | null>;
  pluginInstallations?: PluginInstallationManager;
  /** The connections to the download apps. */
  downloadApps?: DownloadApps;
  backups?: Backups;
  library?: import("./library.js").LibraryService;
  indexerSettings?: IndexerSettingsService;
  auth: AuthService;
  db: Kysely<Db>;
  supervisor: Supervisor;
  /** Shared with the download sync job; a test server without one gets its own. */
  queueOwners?: QueueJobOwners;
  /** Transfer usage by provider; absent in test servers that do not sample clients. */
  downloadUsage?: DownloadUsageRecorder;
  /** GPU readings of the last minute; absent in test servers that do not sample. */
  gpus?: Pick<GpuMonitor, "snapshot">;
  /** Host system load monitor; absent in isolated unit servers. */
  systemLoad?: Pick<SystemLoadMonitor, "snapshot" | "publicStatus">;
  container: ServiceContainer;
  bus: EventBus;
  ready?: () => boolean;
  readiness?: () => {
    ready: boolean;
    listening: boolean;
    missingCapabilities: string[];
  };
  /** SQLite database file path (backup/restore); absent on postgres. */
  sqlitePath?: string;
  /** Data directory used for backups and support bundles. */
  dataDir: string;
  /**
   * Main native download disk for the Downloads chart. Never sent to the browser:
   * only its kind and its measured size are. A torrent root change updates it.
   */
  downloadDisk?: DownloadDisk | null;
  secrets?: SecretStore;
  /** Display-safe summary of the current shared VPN profile. Not exposed to plugins. */
  vpnProfilePreview?: () => Promise<SavedVpnProfilePreview | null>;
  scheduler?: Scheduler;
  /** Optional Film Lists subscription & review service. */
  filmLists?: FilmListService;
  /** Release check and "Update now"; absent in test servers without them. */
  updates?: Updates;
  /** Status, port and device tokens of the listeners for Jellyfin and Emby apps. */
  clientListeners?: ReadonlyArray<{
    protocol: ClientProtocol;
    portSetting(): Promise<ClientPortSetting>;
    /** Throws ClientPortError when this server cannot use the port. */
    setPort(port: number): Promise<void>;
    deviceTokens: Pick<DeviceTokenService, "listAll" | "revokeById">;
    status(): {
      enabled: boolean;
      listening: boolean;
      address: string | null;
      host: string;
      port: number;
      serverName: string;
      reportedVersion: string;
      serverId: string | null;
      /** Private remote playback route; no proxy addresses or secrets. */
      remote: {
        enabled: boolean;
        publicUrl: string | null;
        lastRequestAt: string | null;
        throttle?: { activeLockouts: number; lastThrottledAt: string | null; lastScope: "proxy" | "account" | null };
      };
    };
  }>;
  mcp?: {
    /** Per-process token sent only by internal key self-tests to avoid MCP audit noise. */
    probeToken?: string;
    getDesiredConfig(): Record<string, unknown>;
    applyDesiredConfig(config: Record<string, unknown>): Promise<{
      state: string;
      restartCount: number;
      manifest: { id: string; version: string; provides: readonly string[] };
    }>;
  };
}

interface Req {
  method?: string;
  body?: unknown;
  params?: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query?: any;
  cookies?: Record<string, string | undefined>;
  headers?: Record<string, unknown>;
  raw?: object;
}

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

const RoleBody = Type.Object({ role: Type.Union([Type.Literal("admin"), Type.Literal("viewer")]) });
const PasswordBody = Type.Object({ password: Type.String({ minLength: 8, maxLength: 128 }) });
const ActiveBody = Type.Object({ active: Type.Boolean() });
const MediaSearchQuery = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 120 }),
  kind: Type.Optional(Type.Union([Type.Literal("movie"), Type.Literal("series"), Type.Literal("all")])),
});
const SearchDetailsQuery = Type.Object({
  kind: Type.Union([Type.Literal("movie"), Type.Literal("series")]),
  externalId: Type.String({ minLength: 1, maxLength: 200 }),
  provider: Type.String({ minLength: 1, maxLength: 80 }),
  title: Type.String({ minLength: 1, maxLength: 300 }),
});
const DiscoverDismissalBody = Type.Object({
  kind: Type.Union([Type.Literal("movie"), Type.Literal("series")]),
  externalId: Type.String({ minLength: 1, maxLength: 200 }),
  provider: Type.String({ minLength: 1, maxLength: 80 }),
  dismissed: Type.Boolean(),
}, { additionalProperties: false });
const MetadataSettingsBody = Type.Object({
  apiKey: Type.String({ maxLength: 512, pattern: "^[^\\r\\n\\u0000]*$" }),
});
const ManagedMediaBody = Type.Object({
  kind: Type.Union([Type.Literal("movie"), Type.Literal("series")]),
  externalId: Type.String({ minLength: 1, maxLength: 200 }),
  provider: Type.String({ minLength: 1, maxLength: 80 }),
  title: Type.String({ minLength: 1, maxLength: 300 }),
  year: Type.Optional(Type.Union([Type.Integer({ minimum: 1800, maximum: 3000 }), Type.Null()])),
  overview: Type.Optional(Type.String({ maxLength: 5000 })),
  artworkUrl: Type.Optional(Type.String({ maxLength: 1000 })),
  availableAt: Type.Optional(Type.String({ maxLength: 32 })),
  monitored: Type.Optional(Type.Boolean()),
  destinationLibraryId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  wantedVersionProfileIds: Type.Optional(WantedVersionProfileIds),
  qualityProfile: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("hd"), Type.Literal("uhd")])),
  languages: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { maxItems: 20 })),
  minimumAvailability: Type.Optional(Type.Union([Type.Literal("announced"), Type.Literal("in-cinemas"), Type.Literal("released")])),
  monitorMode: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("future"), Type.Literal("missing"), Type.Literal("none")])),
});
const LibraryDefaultId = Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()]));
const LibraryDefaultsBody = Type.Object({ movie: LibraryDefaultId, series: LibraryDefaultId }, { additionalProperties: false, minProperties: 1 });
const ManagedMediaParams = Type.Object({
  kind: Type.Union([Type.Literal("movie"), Type.Literal("series")]),
  id: Type.String({ minLength: 1, maxLength: 300 }),
});
const ManagedMediaUpdateBody = Type.Object({
  videoCodecOverride: Type.Optional(Type.Union([Type.Literal("hevc"), Type.Literal("h264"), Type.Literal("none"), Type.Null()])),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
  year: Type.Optional(Type.Integer({ minimum: 1800, maximum: 3000 })),
  overview: Type.Optional(Type.Union([Type.String({ maxLength: 5000 }), Type.Null()])),
  artworkUrl: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
  monitored: Type.Optional(Type.Boolean()),
  destinationLibraryId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  wantedVersionProfileIds: Type.Optional(WantedVersionProfileIds),
  qualityProfile: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("hd"), Type.Literal("uhd")])),
  languages: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { maxItems: 20 })),
  minimumAvailability: Type.Optional(Type.Union([Type.Literal("announced"), Type.Literal("in-cinemas"), Type.Literal("released")])),
  monitorMode: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("future"), Type.Literal("missing"), Type.Literal("none")])),
  searchSpecials: Type.Optional(Type.Boolean()),
});
const ManagedMediaMatchBody = Type.Object({
  fileId: Type.String({ minLength: 1, maxLength: 300 }),
  confirmMove: Type.Optional(Type.Boolean()),
  previewMove: Type.Optional(Type.Boolean()),
  expectedPath: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  versionId: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  episodeKey: Type.Optional(Type.String({ pattern: "^S\\d{2,3}E\\d{2,4}$" })),
  // Series only: keep a valid episode that the provider does not list as a local episode of the series.
  allowLocalEpisodes: Type.Optional(Type.Boolean()),
  // The exact values of a movie_copy_conflict response. They link an unmatched file as another Default copy.
  confirmCopy: Type.Optional(Type.Object({
    installedFileId: Type.String({ minLength: 1, maxLength: 300 }),
    installedPath: Type.String({ minLength: 1, maxLength: 4096 }),
    sourcePath: Type.String({ minLength: 1, maxLength: 4096 }),
  }, { additionalProperties: false })),
});
const GrabReleaseBody = Type.Object({
  versionId: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  query: Type.Optional(Type.String({ maxLength: 300 })),
  releaseId: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  episodeKey: Type.Optional(Type.String({ pattern: "^S\\d{2,3}E\\d{2,4}$" })),
  /** Manual override: every rejection reason that the administrator confirmed for this release. */
  overrideReasons: Type.Optional(Type.Array(Type.String({ pattern: "^[a-z_]{1,64}$" }), { minItems: 1, maxItems: 20 })),
});
const AllowReleaseBody = Type.Object({ blockId: Type.String({ pattern: "^[a-f0-9]{64}$" }) });
const AutoSearchBody = Type.Object({
  refusedIndexers: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { maxItems: 1000 })),
  versionId: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  episodeKey: Type.Optional(Type.String({ pattern: "^S\\d{2,3}E\\d{2,4}$" })),
});
const ManagedReleaseQuery = Type.Object({
  versionId: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  query: Type.Optional(Type.String({ maxLength: 300 })),
  episodeKey: Type.Optional(Type.String({ pattern: "^S\\d{2,3}E\\d{2,4}$" })),
});

function managedQualityProfile(value: unknown, languages: readonly string[] = []): QualityProfile {
  const profile = value === "any"
    ? { name: "any", preferredQualities: [] }
    : value === "uhd"
      ? { name: "uhd", preferredQualities: ["2160p", "1080p"] }
      : { name: "hd", preferredQualities: ["1080p", "720p"] };
  const preferredLanguages = [...new Set(languages.map((language) => language.trim().toLowerCase()).filter(Boolean))];
  return { ...profile, ...(preferredLanguages.length > 0 ? { preferredLanguages } : {}) };
}
const LibraryAccessBody = Type.Object({
  libraryIds: Type.Array(Type.String(), { maxItems: 500 }),
});


// Manual jobs, lost jobs and ambiguous jobs cannot identify a release to block.
function releaseBlockable(j: DownloadJobRecord, removeOnly: boolean): boolean {
  return !removeOnly && !j.itemKey.startsWith("manual:") && /^sha256:[0-9a-f]{64}$/.test(j.sourceRef);
}

/** The video format and the source that a release name states. */
const releaseLabels = (title: string) => {
  const videoCodec = detectVideoCodec(title);
  return { ...(videoCodec ? { videoCodec } : {}), ...remuxField(isBlurayRemux(title)) };
};

function queueJobJson(j: DownloadJobRecord) {
  // Queue actions address the failed import. The stored transfer remains complete.
  const state = importFailure(j) ? "failed" : j.state;
  const notImported = state === "completed" ? notImportedNote(j.warnings) : undefined;
  const removeOnly = state === "failed" && (j.failureReason === LOST_DOWNLOAD_REASON || j.failureReason === AMBIGUOUS_DOWNLOAD_REASON);
  return {
    jobId: j.jobId,
    itemKey: j.itemKey,
    versionId: j.versionId,
    title: j.title,
    // From the release name. A download that is not in a library has no measured file.
    ...releaseLabels(j.title),
    source: j.source,
    enginePluginId: j.providerPluginId,
    state,
    status: j.removed ? "removed" : state === "completed" ? j.importHandoffPath ? "imported" : notImported ? "completed" : "awaiting_import" : state,
    progressPercent: j.progressPercent,
    sizeBytes: j.sizeBytes,
    receivedBytes: j.receivedBytes,
    etaAt: j.etaAt,
    warnings: j.warnings,
    retryCount: j.retryCount,
    ...(removeOnly ? { removeOnly: true } : {}),
    releaseBlockable: releaseBlockable(j, removeOnly),
    priority: j.priority,
    failureReason: j.failureReason ?? (!j.importHandoffPath ? j.warnings.findLast(warning => warning.startsWith("Import failed:")) ?? null : null),
    ...(currentSpaceWait(j) ? { spaceWait: currentSpaceWait(j) } : {}),
    ...(notImported ? { notImported } : {}),
    removed: j.removed,
    importHandoffPath: j.importHandoffPath,
    correlationId: j.correlationId,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
  };
}
/** Why a download failed, without the advice to search for another release. */
const failureCause = (j: DownloadJobRecord) => queueJobJson(j).failureReason?.replace(/\s*Search for (?:another|an unencrypted) release\.$/, "");

/** The newest download of each link of an item that ended or left the queue. A download that still runs is no earlier attempt. */
function previousAttempts(downloads: readonly DownloadJobRecord[]) {
  return new Map(downloads.flatMap(j => {
    const { state, failureReason } = queueJobJson(j);
    // Removal ends the queue action but keeps the import warning on the completed transfer.
    const failed = state === "failed" || (state === "completed" && !j.importHandoffPath && failureReason);
    const outcome = failed ? "failed" as const : j.importHandoffPath ? "imported" as const : undefined;
    if (!outcome && !j.removed && state !== "cancelled") return [];
    const reason = outcome === "failed" ? failureCause(j) : undefined;
    return [[j.sourceRef, { at: j.createdAt, ...(outcome ? { outcome } : {}), ...(reason ? { reason } : {}) }] as const];
  }));
}
const DOWNLOAD_ISSUE = { failed: "Download failed", import: "Import failed", space: "Waiting for space" } as const;

/**
 * One open download issue. The ID follows the occurrence. A failed job keeps
 * the time of its failure until a retry, so a failure uses the attempt and that time. A space wait writes new free-space numbers all the time, so its
 * ID uses the attempt, the stage and the progress instead.
 */
function downloadIssue(j: DownloadJobRecord, acknowledged: ReadonlySet<string>): OpenIssue {
  const view = queueJobJson(j);
  const space = currentSpaceWait(j);
  const id = space
    ? `space:${j.jobId}:${j.retryCount}:${space.split(".")[0]!.slice(SPACE_WAIT_WARNING_PREFIX.length).trim().replace(/\s+/g, "-")}:${j.receivedBytes}`
    : `download:${j.jobId}:${j.retryCount}:${j.updatedAt}`;
  return {
    id, kind: space ? "warning" : "failed", source: j.title,
    status: space ? DOWNLOAD_ISSUE.space : j.state === "completed" ? DOWNLOAD_ISSUE.import : DOWNLOAD_ISSUE.failed,
    detail: (space ?? view.failureReason ?? "The download provider gave no reason.").replace(/^Import failed:\s*/, ""),
    occurredAt: j.updatedAt, acknowledged: acknowledged.has(id), downloadId: j.jobId,
    retryable: !space && !view.removeOnly,
  };
}
const ApiKeyBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 80 }),
  scopes: Type.Array(Type.String(), { maxItems: 32 }),
  expiresAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
const WebhookBody = Type.Object({
  url: Type.String({ minLength: 8, maxLength: 400 }),
  eventTypes: Type.Array(Type.String(), { maxItems: 64 }),
  secretEnvVar: Type.String({ minLength: 1, maxLength: 120 }),
  active: Type.Optional(Type.Boolean()),
});
const McpConfigBody = Type.Object({
  http: Type.Object({
    enabled: Type.Boolean(),
    bind: Type.String({ minLength: 1, maxLength: 255 }),
    port: Type.Integer({ minimum: 1024, maximum: 65_535 }),
    tlsViaProxy: Type.Boolean(),
    clientEndpoint: Type.Optional(Type.String({ maxLength: 500 })),
  }, { additionalProperties: false }),
  mutatingToolsEnabled: Type.Boolean(),
  limits: Type.Object({
    timeoutMs: Type.Integer({ minimum: 1_000, maximum: 120_000 }),
    maxResultBytes: Type.Integer({ minimum: 4_096, maximum: 8_388_608 }),
    rateLimitPerMinute: Type.Integer({ minimum: 1, maximum: 10_000 }),
  }, { additionalProperties: false }),
}, { additionalProperties: false });
const McpTestBody = Type.Object({
  apiKey: Type.String({ minLength: 1, maxLength: 512 }),
  keyId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
const ClientIncidentBody = Type.Object({
  kind: Type.Union([
    Type.Literal("window-error"),
    Type.Literal("unhandled-rejection"),
    Type.Literal("main-thread-stall"),
  ]),
  fingerprint: Type.String({ minLength: 1, maxLength: 128 }),
  message: Type.String({ minLength: 1, maxLength: 500 }),
  stack: Type.Optional(Type.String({ maxLength: 4_000 })),
  route: Type.String({ maxLength: 240 }),
  appVersion: Type.String({ maxLength: 80 }),
  occurredAt: Type.String({ maxLength: 48 }),
  durationMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 120_000 })),
});
const PlaybackPolicyBody = Type.Object({
  preferDirectPlay: Type.Boolean(),
  localBitrateKbps: Type.Integer({ minimum: 500, maximum: 200_000 }),
  remoteBitrateKbps: Type.Integer({ minimum: 500, maximum: 200_000 }),
  maxConcurrentTranscodes: Type.Integer({ minimum: 1, maximum: 32 }),
  hardwareAcceleration: Type.String({ minLength: 2, maxLength: 32, pattern: "^[A-Za-z0-9_-]+$" }),
  defaultAudioLanguage: Type.String({ minLength: 2, maxLength: 8 }),
  defaultSubtitleLanguage: Type.String({ minLength: 2, maxLength: 8 }),
  subtitleMode: Type.Union([Type.Literal("manual"), Type.Literal("always"), Type.Literal("off")]),
  transcodeCacheMaxBytes: Type.Integer({ minimum: 268_435_456, maximum: 1_099_511_627_776 }),
  idleTimeoutMs: Type.Integer({ minimum: 10_000, maximum: 86_400_000 }),
});
const PlaybackPreviewBody = Type.Object({
  fileId: Type.String({ minLength: 1, maxLength: 200 }),
  network: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("remote")])),
  capabilities: Type.Object({
    canPlayContainers: Type.Array(Type.String(), { maxItems: 32 }),
    canPlayVideo: Type.Array(Type.String(), { maxItems: 32 }),
    canPlayAudio: Type.Array(Type.String(), { maxItems: 32 }),
    canDirectSubtitles: Type.Array(Type.String(), { maxItems: 32 }),
    playback: Type.Optional(Type.Object({
      mode: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("direct"), Type.Literal("transcode")])),
      height: Type.Optional(Type.Union([360, 480, 720, 1080, 2160].map((height) => Type.Literal(height)))),
      encoder: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("software"), Type.Literal("gpu")])),
    }, { additionalProperties: false })),
  }),
});

function redactClientIncidentText(value: string, maxLength: number): string {
  return value
    .replace(/tantalar_[A-Za-z0-9_-]{10,}/g, "[REDACTED_API_KEY]")
    .replace(/([?&](?:api[_-]?key|authorization|cookie|password|secret|token)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/(password|token|cookie|authorization|secret)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1$2"[REDACTED]"')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .slice(0, maxLength);
}

// Diagnostics must never return the underlying event payload or browser stack.
function incidentSummary(row: { id: string; type: string; occurredAt: string; subject: string | null; data: unknown }) {
  const { data, ...incident } = row;
  let fields: Record<string, unknown> = {};
  try {
    const parsed = typeof data === "string" ? JSON.parse(data) : data;
    if (parsed && typeof parsed === "object") fields = parsed;
  } catch { /* Older records can lack structured details. */ }
  if (row.type === "client.incident.reported") {
    const route = typeof fields.route === "string" ? fields.route.split(/[?&]/, 1)[0] : undefined;
    return {
      ...incident,
      subject: null,
      ...(route && /^\/#\/admin\/[a-z-]+(?:\/[a-z-]+)?$/.test(route) ? { route } : {}),
      message: typeof fields.message === "string" ? redactClientIncidentText(fields.message, 500) : "The browser reported an error.",
    };
  }
  const subject = row.subject ?? (typeof fields.itemKey === "string" ? redactClientIncidentText(fields.itemKey, 200) : null);
  const missing = typeof fields.error === "string" && /^unknown job ([\w-]{1,80})$/i.exec(fields.error);
  if (row.type === EventTypes.DownloadFailed && missing) {
    return { ...incident, subject, message: `The downloader could not find job ${missing[1]}.` };
  }
  if (row.type === EventTypes.PluginFailed) {
    return { ...incident, subject, message: "The plugin reached its restart limit." };
  }
  return { ...incident, subject, message: "Check Downloads for the current status and any retry options." };
}

/** Known scope names the key UI offers; unknown scopes fail closed. */
export const KNOWN_API_KEY_SCOPES = API_KEY_SCOPES;

const MCP_PLUGIN_ID = "dev.tantalar.plugin.mcp";
const MCP_DEFAULT_CONFIG = {
  http: { enabled: true, bind: "127.0.0.1", port: 8642, tlsViaProxy: false },
  mutatingToolsEnabled: false,
  limits: { timeoutMs: 30_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 120 },
};

interface McpConfig {
  http: {
    enabled: boolean;
    bind: string;
    port: number;
    tlsViaProxy: boolean;
    clientEndpoint?: string;
  };
  mutatingToolsEnabled: boolean;
  limits: { timeoutMs: number; maxResultBytes: number; rateLimitPerMinute: number };
}

function normalizeMcpConfig(value: unknown, options: { allowEphemeralPort?: boolean } = {}): McpConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError("MCP configuration must be an object", 400);
  const input = value as Partial<McpConfig>;
  // tantalar.yaml can leave out each key. The module then uses the same defaults.
  const http = { ...MCP_DEFAULT_CONFIG.http, ...input.http };
  const limits = { ...MCP_DEFAULT_CONFIG.limits, ...input.limits };
  const bind = String(http.bind ?? "").trim();
  if (!bind || !/^[A-Za-z0-9.:-]+$/.test(bind)) throw httpError("MCP bind address is invalid", 400);
  const port = Number(http.port);
  const ephemeralAllowed = options.allowEphemeralPort === true && port === 0;
  if (!Number.isInteger(port) || (!ephemeralAllowed && (port < 1024 || port > 65_535))) {
    throw httpError("MCP port must be between 1024 and 65535", 400);
  }
  const timeoutMs = Number(limits.timeoutMs);
  const maxResultBytes = Number(limits.maxResultBytes);
  const rateLimitPerMinute = Number(limits.rateLimitPerMinute);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) throw httpError("MCP timeout is outside the server bounds", 400);
  if (!Number.isInteger(maxResultBytes) || maxResultBytes < 4_096 || maxResultBytes > 8_388_608) throw httpError("MCP result limit is outside the server bounds", 400);
  if (!Number.isInteger(rateLimitPerMinute) || rateLimitPerMinute < 1 || rateLimitPerMinute > 10_000) throw httpError("MCP rate limit is outside the server bounds", 400);
  const loopback = bind === "127.0.0.1" || bind === "localhost" || bind === "::1";
  const clientEndpoint = String(http.clientEndpoint ?? "").trim();
  if (!loopback && http.tlsViaProxy !== true) throw httpError("Non-loopback MCP requires a trusted TLS reverse proxy", 400);
  if (!loopback && !clientEndpoint) throw httpError("Non-loopback MCP requires an HTTPS client endpoint", 400);
  if (clientEndpoint) {
    let endpoint: URL;
    try {
      endpoint = new URL(clientEndpoint);
    } catch {
      throw httpError("MCP client endpoint must be an absolute URL", 400);
    }
    if (!loopback && endpoint.protocol !== "https:") throw httpError("Non-loopback MCP client endpoint must use HTTPS", 400);
    if (loopback && endpoint.protocol !== "http:" && endpoint.protocol !== "https:") throw httpError("MCP client endpoint must use HTTP or HTTPS", 400);
  }
  return {
    http: {
      enabled: http.enabled !== false,
      bind,
      port,
      tlsViaProxy: http.tlsViaProxy === true,
      ...(clientEndpoint ? { clientEndpoint } : {}),
    },
    mutatingToolsEnabled: input.mutatingToolsEnabled === true,
    limits: { timeoutMs, maxResultBytes, rateLimitPerMinute },
  };
}

function mcpEndpoint(config: McpConfig): string | null {
  if (!config.http.enabled) return null;
  return config.http.clientEndpoint || `http://${config.http.bind === "::1" ? "[::1]" : config.http.bind}:${config.http.port}/`;
}

/** Library access grants persist as a ui-preferences document keyed by user. */
export async function getLibraryAccess(db: Kysely<Db>, userId: string): Promise<string[]> {
  const [row] = await db
    .selectFrom("ui_preferences")
    .select(preferencesText)
    .where("userId", "=", `libaccess:${userId}`)
    .execute();
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.preferences) as { libraryIds?: unknown };
    return Array.isArray(parsed.libraryIds) && parsed.libraryIds.every((id) => typeof id === "string") ? parsed.libraryIds : [];
  } catch {
    return [];
  }
}

/** A series with this many missing episodes that aired needs attention: automatic searches take turns, so it delays other titles. */
const LARGE_BACKLOG = 100;

/** Sorts of managed titles in which some titles have no value. */
const COVERAGE_SORTS = ["missingCount", "percentComplete", "addedAt"];

export function registerOpsRoutes(app: FastifyInstance, deps: OpsDeps, metadata = createMovieMetadataService(deps.container, deps.db)): void {
  const db = deps.db;
  const backups = deps.backups ?? new Backups(db, deps.dataDir, deps.sqlitePath, DEFAULT_CONFIG, deps.scheduler);
  const qualitySettings = new QualitySettings(db);
  const versionProfiles = new VersionProfiles(db);
  const titleTags = new PluginDocumentStore(db);
  const tagOwner = MEDIA_TAGS_OWNER;
  const managedArtwork = new ManagedArtworkStore(db);
  /** Artwork address and custom state for one managed title. A custom image is shown even without provider artwork. */
  const managedArtworkFields = (kind: "movie" | "series", id: string, record: Record<string, unknown>, snapshot: MediaMetadataSnapshot | null, custom: ReadonlyMap<string, string>) => {
    const base = `/api/v1/acquisition/managed/${kind}/${encodeURIComponent(id)}/artwork`;
    const poster = customArtworkVersion(custom, kind, id, "poster");
    const backdrop = customArtworkVersion(custom, kind, id, "backdrop");
    return {
      ...(poster || artworkSource(record, snapshot, "poster") ? { artworkUrl: versionedArtworkUrl(base, poster) } : {}),
      ...(backdrop || artworkSource(record, snapshot, "backdrop") ? { backdropUrl: versionedArtworkUrl(`${base}?variant=backdrop`, backdrop) } : {}),
      customArtwork: { poster: Boolean(poster), backdrop: Boolean(backdrop) },
    };
  };
  const tagsOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === "string") : [];
  const readTags = async (kind: string, id: string): Promise<string[]> => tagsOf((await titleTags.get(tagOwner, `${kind}:${id}`))?.doc);
  /** The tags of every title, by `<kind>:<id>`, in one read. */
  const allTags = async (): Promise<Map<string, string[]>> => new Map((await db.selectFrom("plugin_documents")
    .select(["docKey", jsonText("doc")]).where("pluginId", "=", tagOwner).execute()).map(row => [row.docKey, tagsOf(JSON.parse(row.doc))]));
  const recentClientIncidents = new Map<string, number>();

  const audit = async (
    actor: { userId: string; username: string },
    action: string,
    targetType: string,
    targetId: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> => {
    await db
      .insertInto("audit_log")
      .values({
        id: uuidv7(),
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action,
        targetType,
        targetId,
        detail: JSON.stringify(detail),
        occurredAt: new Date().toISOString(),
      })
      .execute();
  };

  app.post(
    "/api/v1/system/client-incidents",
    { schema: { body: ClientIncidentBody } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const body = request.body as {
        kind: "window-error" | "unhandled-rejection" | "main-thread-stall";
        fingerprint: string;
        message: string;
        stack?: string;
        route: string;
        appVersion: string;
        occurredAt: string;
        durationMs?: number;
      };

      const now = Date.now();
      for (const [key, seenAt] of recentClientIncidents) {
        if (now - seenAt > 60_000) recentClientIncidents.delete(key);
      }
      const dedupeKey = `${admin.userId}:${body.kind}:${body.fingerprint}`;
      if (recentClientIncidents.has(dedupeKey)) {
        return { recorded: false, duplicate: true };
      }
      while (recentClientIncidents.size >= 200) {
        const oldest = recentClientIncidents.keys().next().value as string | undefined;
        if (!oldest) break;
        recentClientIncidents.delete(oldest);
      }
      recentClientIncidents.set(dedupeKey, now);

      const incidentId = uuidv7();
      await audit(admin, "client.incident.reported", "client-incident", incidentId, {
        kind: body.kind,
        fingerprint: redactClientIncidentText(body.fingerprint, 128),
        message: redactClientIncidentText(body.message, 500),
        ...(body.stack ? { stack: redactClientIncidentText(body.stack, 4_000) } : {}),
        route: redactClientIncidentText(body.route, 240),
        appVersion: redactClientIncidentText(body.appVersion, 80),
        clientOccurredAt: redactClientIncidentText(body.occurredAt, 48),
        ...(body.durationMs !== undefined ? { durationMs: body.durationMs } : {}),
      });
      return reply.code(201).send({ recorded: true, duplicate: false, incidentId });
    },
  );

  /** Session-auth guard with admin gate for mutations + CSRF enforcement. */
  const requireAdmin = async (
    request: Req,
    reply: { code(n: number): { send(b: unknown): unknown } },
  ): Promise<{ userId: string; username: string } | null> => {
    const token = request.cookies?.["tantalar_session"];
    if (!token) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method ?? "")) {
      const raw = request.headers?.["x-csrf-token"];
      const headerToken = Array.isArray(raw) ? String(raw[0]) : typeof raw === "string" ? raw : undefined;
      if (!AuthService.verifyCsrf(request.cookies?.["tantalar_csrf"], headerToken)) {
        void reply.code(403).send({ error: "csrf required" });
        return null;
      }
    }
    const session = await deps.auth.getSession(token);
    if (!session) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (session.role !== "admin") {
      void reply.code(403).send({ error: "admin only" });
      return null;
    }
    const [user] = await db.selectFrom("users").select(["username"]).where("id", "=", session.userId).execute();
    return { userId: session.userId, username: user?.username ?? session.userId };
  };

  /** An admin session, or an API key with the required scope. A session cookie decides first. */
  const requireScopedAccess = async (
    request: Req,
    reply: { code(n: number): { send(b: unknown): unknown } },
    scope: ApiKeyScope,
  ): Promise<{ userId: string; username: string; isApiKey: boolean } | null> => {
    if (request.cookies?.["tantalar_session"]) {
      const admin = await requireAdmin(request, reply);
      return admin ? { ...admin, isApiKey: false } : null;
    }
    const internalKey = getInternalApiKey(request);
    if (internalKey) {
      if (!internalKey.scopes.includes(scope)) {
        void reply.code(403).send({ error: "insufficient scope" });
        return null;
      }
      return { userId: internalKey.id, username: `API key: ${internalKey.name}`, isApiKey: true };
    }
    const token = /^Bearer (.+)$/.exec(String(request.headers?.["authorization"] ?? ""))?.[1];
    if (!token?.startsWith(API_KEY_PREFIX)) {
      const admin = await requireAdmin(request, reply);
      return admin ? { ...admin, isApiKey: false } : null;
    }
    const key = await deps.auth.verifyApiKey(token);
    if (!key) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (!key.scopes.includes(scope)) {
      void reply.code(403).send({ error: "insufficient scope" });
      return null;
    }
    return { userId: key.id, username: `API key: ${key.name}`, isApiKey: true };
  };

  /** An admin session, or an API key with the queue scope. A session cookie decides first. */
  const requireQueueAccess = (
    request: Req,
    reply: { code(n: number): { send(b: unknown): unknown } },
    scope: "queue.read" | "queue.write",
  ) => requireScopedAccess(request, reply, scope);

  registerFileIssueRoutes(app, { db, container: deps.container, requireAdmin });

  if (deps.pluginInstallations) {
    // Encapsulated: only the upload route accepts raw package bytes.
    void app.register(async (uploads) => {
      uploads.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: DEFAULT_PLUGIN_PACKAGE_LIMITS.maxCompressedBytes }, (_request, body, done) => done(null, body));
      uploads.post("/api/v1/plugins/uploads", {
        bodyLimit: DEFAULT_PLUGIN_PACKAGE_LIMITS.maxCompressedBytes,
        // Reject before Fastify reads the body.
        onRequest: async (request, reply) => { if (!(await requireAdmin(request, reply))) return reply; },
      }, async (request, reply) => {
        const admin = await requireAdmin(request, reply);
        if (!admin) return;
        if (!Buffer.isBuffer(request.body)) return reply.code(400).send({ error: "Upload package bytes as application/octet-stream" });
        try { return await deps.pluginInstallations!.preview(request.body, admin); }
        catch (e) { return reply.code((e as { statusCode?: number }).statusCode ?? 400).send({ error: (e as Error).message }); }
      });
    });
    app.post("/api/v1/plugins/install", { schema: { body: Type.Object({ token: Type.String({ pattern: "^[a-f0-9]{64}$" }), acknowledgeUnlisted: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } }, async (request, reply) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const body = request.body as { token: string; acknowledgeUnlisted?: boolean };
      try { return { plugin: await deps.pluginInstallations!.confirm(body.token, body.acknowledgeUnlisted === true, admin) }; }
      catch (e) { return reply.code((e as { statusCode?: number }).statusCode ?? 400).send({ error: (e as Error).message }); }
    });
  }

  // ---- Durable queue + history ---------------------------------------

  if (deps.scheduler) registerJobRoutes(app, deps.scheduler, requireAdmin, audit, userId => acknowledgedIssues(db, userId));
  registerActivityLogRoutes(app, db, requireAdmin);
  if (deps.updates) registerUpdateRoutes(app, deps.updates, { requireAdmin, audit });
  registerOverviewTimelineRoutes(app, { db, scheduler: deps.scheduler }, requireAdmin);

  // ---- Jellyfin and Emby apps -----------------------------------------------

  for (const protocol of CLIENT_PROTOCOLS) {
    const listener = deps.clientListeners?.find((entry) => entry.protocol === protocol);
    const listenerState = async () => {
      const status = listener?.status() ?? {
        enabled: false, listening: false, address: null, problem: null, host: "", port: protocol === "emby" ? 8097 : 8096,
        serverName: "Tantalar", reportedVersion: "", serverId: null,
        remote: { enabled: false, publicUrl: null, lastRequestAt: null },
      };
      const allRecords = listener ? await listener.deviceTokens.listAll() : [];
      const activeRecords = allRecords.filter((record) => record.revokedAt === null);
      const revokedRecords = allRecords.filter((record) => record.revokedAt !== null).slice(0, 100);
      const records = [...activeRecords, ...revokedRecords].slice(0, 200);
      const users = records.length
        ? await db.selectFrom("users").select(["id", "username"]).where("id", "in", [...new Set(records.map((record) => record.userId))]).execute()
        : [];
      const names = new Map(users.map((user) => [user.id, user.username]));
      // Explicit fields only: the token hash never leaves the service.
      const devices = records.map((record) => ({
        id: record.id,
        userId: record.userId,
        username: names.get(record.userId) ?? null,
        deviceId: record.deviceId,
        deviceName: record.deviceName,
        client: record.client,
        clientVersion: record.clientVersion,
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
        revokedAt: record.revokedAt,
        active: record.revokedAt === null,
      }));
      return { ...status, ...(listener ? { portSetting: await listener.portSetting() } : {}), devices };
    };

    app.get(`/api/v1/system/${protocol}`, async (request: Req, reply) => {
      if (!await requireAdmin(request, reply)) return;
      return listenerState();
    });

    app.put(`/api/v1/system/${protocol}/port`, { schema: { body: ClientPortBody } }, async (request: Req, reply) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      if (!listener) return reply.code(404).send({ error: "The listener is not available." });
      const { port } = request.body as { port: number };
      try { await listener.setPort(port); }
      catch (error) {
        if (error instanceof ClientPortError) return reply.code(error.statusCode).send({ error: error.message });
        throw error;
      }
      await audit(admin, `${protocol}.port.updated`, "settings", `${protocol}-port`, { port });
      return listenerState();
    });

    const revokeDevice = async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      if (!listener) return reply.code(404).send({ error: "device not found" });
      const { id } = request.params as { id: string };
      const records = await listener.deviceTokens.listAll();
      if (!records.some((record) => record.id === id)) return reply.code(404).send({ error: "device not found" });
      // DeviceTokenService writes the `<protocol>.device_token.revoked` audit entry.
      await listener.deviceTokens.revokeById(id, { userId: admin.userId, username: admin.username });
      return listenerState();
    };
    app.post(`/api/v1/system/${protocol}/devices/:id/revoke`, revokeDevice);
    app.delete(`/api/v1/system/${protocol}/devices/:id`, revokeDevice);
  }

  app.get("/api/v1/system/configuration", async (request: Req, reply) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    reply.header("Cache-Control", "no-store").header("Content-Disposition", 'attachment; filename="tantalar-configuration.json"');
    const { bytes, stream } = await backups.export();
    try { await audit(admin, "system.configuration.exported", "system", "configuration", {}); }
    catch (error) { stream.destroy(); throw error; }
    return reply.type("application/json; charset=utf-8").header("Content-Length", bytes).send(stream);
  });
  app.post("/api/v1/system/configuration/import", { bodyLimit: CONFIGURATION_LIMIT }, async (request: Req, reply) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const result = await backups.stage(request.body);
    await audit(admin, "system.configuration.import-staged", "system", "configuration", {});
    return result;
  });
  app.delete("/api/v1/system/configuration/import", async (request: Req, reply) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const result = await backups.cancel();
    await audit(admin, "system.configuration.import-cancelled", "system", "configuration", {});
    return result;
  });
  app.get("/api/v1/system/backup/settings", async (request: Req, reply) => {
    if (!await requireAdmin(request, reply)) return;
    return backups.settings();
  });
  app.put("/api/v1/system/backup/settings", { schema: { body: Type.Object({
    directory: Type.String({ minLength: 1, maxLength: 4096 }), retention: Type.Integer({ minimum: 0, maximum: 3650 }),
    enabled: Type.Boolean(), schedule: Type.String({ minLength: 1, maxLength: 40 }),
  }, { additionalProperties: false }) } }, async (request: Req, reply) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const result = await backups.update(request.body as Parameters<Backups["update"]>[0]);
    await audit(admin, "system.backup.settings-updated", "system", "configuration", {});
    return result;
  });
  if (deps.scheduler && deps.library) {
    const maintenance = new FileMaintenance(db, deps.library, deps.container, deps.scheduler, deps.bus);
    registerDuplicateRecycleRoutes(app, { db, library: deps.library, container: deps.container, versions: versionProfiles, probeDetail: deps.probeDetail, importedSource: deps.importedSource, requireAdmin, audit });
    const failure = (reply: any, error: unknown) => reply.code((error as { statusCode?: number }).statusCode ?? 409).send({ error: (error as Error).message });
    const libraryQuery = Type.Object({ libraryId: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false });
    const renameSettingsBody = Type.Object({ libraryId: Type.String({ minLength: 1, maxLength: 200 }), enabled: Type.Boolean(),
      templates: Type.Optional(Type.Object({ movieTemplate: Type.String({ minLength: 1 }), episodeTemplate: Type.String({ minLength: 1 }) }, { additionalProperties: false })),
      scheme: Type.String({ minLength: 1, maxLength: 120 }), time: Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }) }, { additionalProperties: false });
    app.get("/api/v1/jobs/rename-settings", { schema: { querystring: libraryQuery } }, async (request, reply) => {
      if (!await requireAdmin(request, reply)) return;
      try { return await maintenance.renameSettings((request.query as { libraryId: string }).libraryId); }
      catch (error) { return failure(reply, error); }
    });
    app.put("/api/v1/jobs/rename-settings", { schema: { body: renameSettingsBody } }, async (request, reply) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      try {
        const settings = await maintenance.saveRenameSettings(request.body as Static<typeof renameSettingsBody>);
        await audit(admin, "file-maintenance.rename-settings-updated", "library", settings.libraryId, { enabled: settings.enabled, scheme: settings.scheme, time: settings.time });
        return settings;
      } catch (error) { return failure(reply, error); }
    });
    const title = Type.Object({ kind: Type.Union([Type.Literal("movie"), Type.Literal("series")]), id: Type.String({ minLength: 1, maxLength: 300 }) }, { additionalProperties: false });
    const fileIds = (max: number) => Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: max });
    app.post("/api/v1/jobs/file-preview", { schema: { body: Type.Object({ libraryId: Type.String({ minLength: 1 }), kind: Type.Union([Type.Literal("rename"), Type.Literal("recycle")]), scheme: Type.Optional(Type.String({ maxLength: 120 })), page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
      fileIds: Type.Optional(fileIds(100)), titles: Type.Optional(Type.Array(title, { minItems: 1, maxItems: 500 })) }, { additionalProperties: false }) } }, async (request, reply) => {
      if (!await requireAdmin(request, reply)) return;
      const body = request.body as { libraryId: string; kind: "rename" | "recycle"; scheme?: string; page?: number; fileIds?: string[]; titles?: Array<{ kind: "movie" | "series"; id: string }> };
      if (body.fileIds && body.titles) return reply.code(400).send({ error: "Select files or titles, not both." });
      try { return await maintenance.preview(body.libraryId, body.kind, body.scheme, body.page, body.fileIds ? { fileIds: body.fileIds } : body.titles ? { titles: body.titles } : undefined); }
      catch (error) { return failure(reply, error); }
    });
    const reviewBody = Type.Object({ libraryId: Type.String({ minLength: 1, maxLength: 200 }), scheme: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })), search: Type.Optional(Type.String({ maxLength: 200 })),
      issue: Type.Optional(Type.Union([Type.Literal("duplicate"), Type.Literal("misplaced"), Type.Literal("name")])), duplicateGroup: Type.Optional(Type.String({ pattern: "^[a-f0-9]{16}$" })) }, { additionalProperties: false });
    app.post("/api/v1/jobs/file-review", { schema: { body: reviewBody } }, async (request, reply) => {
      if (!await requireAdmin(request, reply)) return;
      const { libraryId, scheme, ...filter } = request.body as Static<typeof reviewBody>;
      try { return await maintenance.reviewFixes(libraryId, scheme ?? "default", filter); }
      catch (error) { return failure(reply, error); }
    });
    const reviewQuery = Type.Object({ view: Type.Union([Type.Literal("ready"), Type.Literal("skipped")]), page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })), pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      search: Type.Optional(Type.String({ maxLength: 200 })), sort: Type.Optional(Type.Union([Type.Literal("source"), Type.Literal("destination"), Type.Literal("reason")])), dir: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])) }, { additionalProperties: false });
    app.get("/api/v1/jobs/file-review/:token", { schema: { params: Type.Object({ token: Type.String({ pattern: "^[a-f0-9-]{36}$" }) }), querystring: reviewQuery } }, async (request, reply) => {
      if (!await requireAdmin(request, reply)) return;
      try { return await maintenance.reviewPage((request.params as { token: string }).token, request.query as Static<typeof reviewQuery>); }
      catch (error) { return failure(reply, error); }
    });
    app.post("/api/v1/jobs/file-apply", { schema: { body: Type.Object({ token: Type.String({ pattern: "^[a-f0-9-]{36}$" }), fileIds: Type.Optional(fileIds(100)) }, { additionalProperties: false }) } }, async (request, reply) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      try {
        const body = request.body as { token: string; fileIds?: string[] };
        const runId = await maintenance.apply(body.token, body.fileIds);
        await audit(admin, "file-maintenance.approved", "job-run", runId, body.fileIds ? { selectedFiles: body.fileIds.length } : undefined);
        return reply.code(202).send({ runId });
      } catch (error) { return failure(reply, error); }
    });
  }
  app.get("/api/v1/settings/import-verification", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    return { strict: await getStrictVerification(db) };
  });
  app.put("/api/v1/settings/import-verification", { schema: { body: ImportVerificationBody } }, async (request, reply) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const { strict } = request.body as { strict: boolean };
    await setStrictVerification(db, strict);
    await audit(admin, "import.verification.updated", "settings", "import-verification", { strict });
    return { strict };
  });
  app.get("/api/v1/quality", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    return qualitySettings.read();
  });
  app.put("/api/v1/quality", { schema: { body: QualitySettingsBody } }, async (request, reply) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    try {
      await qualitySettings.save(request.body as QualityConfiguration);
      await audit(admin, "quality.updated", "quality", "settings");
      return { saved: true };
    } catch (error) { return reply.code((error as { statusCode?: number }).statusCode ?? 500).send({ error: (error as Error).message }); }
  });

  const versionParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 100 }) });
  const versionFailure = (reply: any, error: unknown) => {
    const failure = error as Error & { statusCode?: number; inUseCount?: number; jobCount?: number; fileCount?: number };
    return reply.code(failure.statusCode ?? 503).send({
      error: failure.statusCode ? failure.message : "Version profiles are unavailable.",
      ...(failure.inUseCount !== undefined ? { inUseCount: failure.inUseCount } : {}),
      ...(failure.jobCount !== undefined ? { jobCount: failure.jobCount } : {}),
      ...(failure.fileCount !== undefined ? { fileCount: failure.fileCount } : {}),
    });
  };
  app.get("/api/v1/version-profiles", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const profiles = await versionProfiles.list();
    const query = request.query as Record<string, unknown>;
    if (query.explorer !== "1") return { profiles };
    const fields = { name: (profile: typeof profiles[number]) => profile.name, quality: (profile: typeof profiles[number]) => profile.qualityProfile?.name ?? "Inherited", destination: (profile: typeof profiles[number]) => profile.destinationLibraryId ?? "Inherited" };
    return { ...collectionPage(profiles, query, fields), facets: collectionFacets(profiles, { quality: fields.quality }) };
  });
  app.get("/api/v1/version-profiles/:id", { schema: { params: versionParams } }, async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    try { return { profile: await versionProfiles.get((request.params as { id: string }).id) }; }
    catch (error) { return versionFailure(reply, error); }
  });
  for (const method of ["POST", "PUT"] as const) {
    app.route({
      method, url: method === "POST" ? "/api/v1/version-profiles" : "/api/v1/version-profiles/:id",
      schema: { body: VersionProfileBody, ...(method === "PUT" ? { params: versionParams } : {}) },
      handler: async (request, reply) => {
        const admin = await requireAdmin(request, reply);
        if (!admin) return;
        return versionProfiles.exclusive(async () => {
          const body = request.body as VersionProfileInput;
          try {
            const id = method === "PUT" ? (request.params as { id: string }).id : undefined;
            if (id !== undefined) await versionProfiles.get(id);
            if (body.destinationLibraryId && !await versionProfiles.validDestination("movie", body.destinationLibraryId)) {
              return reply.code(400).send({ error: "Choose an enabled, writable library that accepts movies." });
            }
            const profile = await versionProfiles.save(body, id);
            await audit(admin, method === "POST" ? "version-profile.created" : "version-profile.updated", "version-profile", profile.id);
            return reply.code(method === "POST" ? 201 : 200).send({ profile });
          } catch (error) { return versionFailure(reply, error); }
        });
      },
    });
  }
  app.delete("/api/v1/version-profiles/:id", { schema: { params: versionParams } }, async (request, reply) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    return versionProfiles.exclusive(async () => {
      const { id } = request.params as { id: string };
      try {
        await versionProfiles.get(id);
        // Fail closed if the movie provider cannot report current assignments.
        const response = id === "default" ? { movies: [] } : await moviesProvider().invoke("list-movies", {}) as { movies: Array<Record<string, unknown>> };
        const count = response.movies.filter(movie => wantedVersionProfileIds(movie).includes(id)).length;
        await versionProfiles.delete(id, count);
        await audit(admin, "version-profile.deleted", "version-profile", id);
        return { deleted: true };
      } catch (error) { return versionFailure(reply, error); }
    });
  });

  const jobs = new DownloadJobStore(db);
  const queueOwners = deps.queueOwners ?? new QueueJobOwners();
  const decisions = new ReleaseDecisionStore(db);
  const grabPipeline = new GrabPipeline({ bus: deps.bus, container: deps.container, jobs });
  const serving = () => deps.container.resolve("dev.tantalar.capability.serving");
  const metadataProvider = () => deps.container.resolve("dev.tantalar.capability.metadata-provider");
  const metadataSecretOwner = "dev.tantalar.plugin.metadata-tmdb-tvdb";
  const metadataSecretRef = "tmdb:api-key";
  const metadataFailure = (error: unknown) => {
    const code = error instanceof Error ? error.message.split(":")[0] : "unavailable";
    if (code === "unconfigured") return { status: 409, code, error: "Configure TMDB before searching titles." };
    if (code === "auth_failed") return { status: 422, code, error: "TMDB rejected the API key. Update it and retry." };
    if (code === "rate_limited") {
      const waitMs = Number(/retry_after_ms=(\d+)/.exec(error instanceof Error ? error.message : "")?.[1] ?? 60_000);
      const seconds = Math.min(900, Math.max(1, Math.ceil(waitMs / 1000)));
      const source = /limiter=(gateway|tmdb)\b/.exec(error instanceof Error ? error.message : "")?.[1];
      const service = source === "gateway" ? "Tantalar gateway" : source === "tmdb" ? "TMDB" : "Metadata";
      return { status: 503, code, ...(source ? { source } : {}), retryAfterSeconds: seconds, error: `${service} request limit reached. Search again in ${seconds} seconds. Library scans continue more slowly until the limit clears.` };
    }
    return { status: 503, code: "unavailable", error: "TMDB is unavailable. Retry the connection." };
  };
  /** Sends a metadata failure. A request limit also sets Retry-After in seconds. */
  const sendMetadataFailure = (reply: any, error: unknown, extra: Record<string, unknown> = {}) => {
    const { status, ...body } = metadataFailure(error);
    if ("retryAfterSeconds" in body) reply.header("retry-after", String(body.retryAfterSeconds));
    return reply.code(status).send({ ...body, ...extra });
  };
  const moviesProvider = () => deps.container.resolve("dev.tantalar.capability.automation.movies");
  const seriesProvider = () => deps.container.resolve("dev.tantalar.capability.automation.series");
  const getManagedRecord = (kind: "movie" | "series", id: string) => kind === "movie"
    ? moviesProvider().invoke("get-movie", { movieId: id }) as Promise<Record<string, unknown>>
    : seriesProvider().invoke("get-series", { seriesId: id }) as Promise<Record<string, unknown>>;
  const { safeArtworkSource, artworkSources, artworkPath, fetchArtwork, normalizeCandidate, publicMovieSnapshot, publicEpisode, episodeArtwork, resolveMovieSnapshot, savedSnapshot, savedSnapshots, artworkSource } = metadata;
  const presentCandidate = <T extends Record<string, unknown>>(candidate: T, snapshot: MediaMetadataSnapshot | null) => {
    if (!snapshot) return candidate;
    const poster = artworkSource({}, snapshot, "poster");
    const backdrop = artworkSource({}, snapshot, "backdrop");
    return {
      ...candidate,
      title: snapshot.name,
      year: snapshot.year,
      overview: snapshot.overview,
      ...(poster ? { artworkUrl: artworkPath(poster) } : {}),
      ...(backdrop ? { backdropUrl: artworkPath(backdrop) } : {}),
      metadataSnapshot: publicMovieSnapshot(snapshot),
    };
  };
  const managedEpisodes = (record: Record<string, unknown>) => Array.isArray(record.episodes) ? record.episodes.flatMap(value => {
    const episode = publicEpisode(value);
    const source = episode ? episodeArtwork(record, value as Record<string, unknown>) : null;
    return episode ? [{ ...episode, ...(source ? { artworkUrl: artworkPath(source) } : {}) }] : [];
  }) : [];
  app.get(
    "/api/v1/acquisition/artwork/:key",
    { schema: { params: Type.Object({ key: Type.String({ pattern: "^[a-f0-9]{64}$" }) }) } },
    async (request: Req, reply: any) => {
      if (!(await requireAdmin(request, reply))) return;
      const source = artworkSources.get(String((request.params as { key: string }).key));
      if (!source) return reply.code(404).send({ error: "artwork not found" });
      try {
        const image = await fetchArtwork(source);
        return reply.header("content-type", image.contentType).header("cache-control", "private, max-age=3600").send(image.body);
      } catch {
        return reply.code(404).send({ error: "artwork unavailable" });
      }
    },
  );

  app.get(
    "/api/v1/acquisition/metadata",
    async (request: Req, reply: any) => {
      if (!(await requireAdmin(request, reply))) return;
      try {
        const status = await metadataProvider().invoke("status", {}) as Record<string, unknown>;
        return {
          provider: "tmdb",
          state: status.state,
          configured: status.configured === true,
          mode: status.mode === "direct" || status.mode === "fixture" ? status.mode : "hosted",
          directKeyConfigured: status.directKeyConfigured === true,
          locale: typeof status.locale === "string" ? status.locale : "en-US",
          ...(status.lastError && typeof status.lastError === "object"
            ? { lastError: { code: String((status.lastError as Record<string, unknown>).code ?? "unavailable") } }
            : {}),
        };
      } catch {
        return reply.code(503).send({ code: "unavailable", error: "TMDB provider is unavailable." });
      }
    },
  );

  app.put(
    "/api/v1/acquisition/metadata",
    { schema: { body: MetadataSettingsBody } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      if (!deps.secrets) return reply.code(503).send({ code: "unavailable", error: "The server secret store is unavailable." });
      const apiKey = String((request.body as { apiKey: string }).apiKey).trim();
      const previous = await deps.secrets.get(metadataSecretOwner, metadataSecretRef);
      if (apiKey) await deps.secrets.set(metadataSecretOwner, metadataSecretRef, apiKey);
      else await deps.secrets.delete(metadataSecretOwner, metadataSecretRef);
      try {
        const status = await metadataProvider().invoke("configure", {}) as Record<string, unknown>;
        await audit(admin, apiKey ? "metadata.tmdb.configured" : "metadata.tmdb.direct-key-cleared", "plugin", metadataSecretOwner, {
          state: String(status.state ?? "ready"),
        });
        return {
          provider: "tmdb",
          state: status.state,
          mode: status.mode === "direct" || status.mode === "fixture" ? status.mode : "hosted",
          configured: true,
          directKeyConfigured: status.directKeyConfigured === true,
        };
      } catch (error) {
        if (previous === null) await deps.secrets.delete(metadataSecretOwner, metadataSecretRef);
        else await deps.secrets.set(metadataSecretOwner, metadataSecretRef, previous);
        await metadataProvider().invoke("configure", {}).catch(() => undefined);
        return sendMetadataFailure(reply, error, { rolledBack: true });
      }
    },
  );

  app.get(
    "/api/v1/acquisition/search",
    { schema: { querystring: MediaSearchQuery } },
    async (request: Req, reply: any) => {
      if (!(await requireScopedAccess(request, reply, "acquisition.read"))) return;
      const query = String(request.query?.query ?? "").trim();
      const kinds = request.query?.kind === "movie" || request.query?.kind === "series"
        ? [request.query.kind] as const
        : ["movie", "series"] as const;
      try {
        const responses = await Promise.all(kinds.map((kind) => metadataProvider().invoke("search", { kind, query, limit: 10 })));
        const candidates = responses
          .flatMap((response) => {
            const rows = (response as { candidates?: unknown[] } | null)?.candidates;
            return Array.isArray(rows) ? rows : [];
          })
          .map(normalizeCandidate)
          .filter((candidate): candidate is NonNullable<ReturnType<typeof normalizeCandidate>> => candidate !== null);
        // Search sends one provider request for each kind. Result cards show details only from the
        // provider cache. The details route loads full details for one result on request.
        return { candidates: await Promise.all(candidates.map(async (candidate) =>
          presentCandidate(candidate, await savedSnapshot(candidate)))) };
      } catch (error) {
        return sendMetadataFailure(reply, error);
      }
    },
  );

  app.get(
    "/api/v1/acquisition/search/details",
    { schema: { querystring: SearchDetailsQuery } },
    async (request: Req, reply: any) => {
      if (!(await requireScopedAccess(request, reply, "acquisition.read"))) return;
      const input = request.query as { kind: "movie" | "series"; externalId: string; provider: string; title: string };
      const kind = input.kind;
      const externalId = input.externalId.trim();
      const provider = input.provider.trim();
      const title = input.title.trim();
      if (!title || !externalId || !provider) return reply.code(400).send({ error: "Title, provider and ID are required." });
      try {
        // One provider request at most. A series preview needs its summary, not its season pages.
        const snapshot = await resolveMovieSnapshot({ kind, externalId, provider, title });
        if (!snapshot) return reply.code(404).send({ code: "not_found", error: "The provider did not return this title." });
        const candidate = normalizeCandidate({ kind, externalId, provider, name: title, airDate: snapshot.releaseDate, artworkUrl: snapshot.artworkUrl });
        return { candidate: presentCandidate(candidate!, snapshot) };
      } catch (error) {
        return sendMetadataFailure(reply, error);
      }
    },
  );

  const displayQuality = (file: { fileId: string; quality: string }) =>
    videoQuality(deps.probeDetail?.(file.fileId)) ?? (file.quality || "unknown");

  const codecOf = (file: { fileId: string; path: string }) => fileVideoCodec(deps.probeDetail?.(file.fileId), file.path, deps.importedSource?.(file.fileId)?.videoCodec);

  const isRemux = (file: { fileId: string; path: string }) => fileBluRayRemux(deps.importedSource?.(file.fileId), file.path);

  const fileLabels = (file: { fileId: string; path: string }) => {
    const videoCodec = codecOf(file);
    return { ...(videoCodec ? { videoCodec } : {}), ...remuxField(isRemux(file)) };
  };

  const managedRecords = async () => {
    const [movieResponse, seriesResponse] = await Promise.all([
      moviesProvider().invoke("list-movies", {}),
      seriesProvider().invoke("list-series", {}),
    ]);
    const movies = (movieResponse as { movies?: Array<Record<string, unknown>> } | null)?.movies ?? [];
    const series = (seriesResponse as { series?: Array<Record<string, unknown>> } | null)?.series ?? [];
    return { movies, series };
  };
  const managedIdentities = async () => {
    const { movies, series } = await managedRecords();
    const identities = (rows: Record<string, unknown>[], kind: string) => rows.flatMap((row) =>
      typeof row.provider === "string" && typeof row.externalId === "string" ? [{
        kind, provider: row.provider, externalId: row.externalId,
        id: String((kind === "movie" ? row.movieId : row.seriesId) ?? ""),
        monitored: row.monitored === true,
        ...(typeof row.acquisitionState === "string" ? { acquisitionState: row.acquisitionState.slice(0, 40) } : {}),
        ...(row.profile && typeof row.profile === "object" && typeof (row.profile as Record<string, unknown>).name === "string"
          ? { qualityProfile: String((row.profile as Record<string, unknown>).name).slice(0, 40) } : {}),
      }] : []);
    return [...identities(movies, "movie"), ...identities(series, "series")];
  };
  /**
   * What each series lacks, from the keys of its files. Copies of one episode count once and a file can hold several episodes.
   * A series with a file whose episodes are not readable has no counts: its missing episodes are unknown.
   */
  const missingEpisodesOf = async (seriesIds: readonly string[], itemKeys: Iterable<string>, incomplete?: () => void): Promise<ReadonlyMap<string, MissingEpisodes>> => {
    const held = new Map(seriesIds.map(id => [id, new Set<string>()]));
    for (const itemKey of itemKeys) {
      const id = itemKey.split(":")[0]!;
      const episodes = held.get(id);
      if (!episodes) continue;
      const file = parseEpisodeItemKey(itemKey);
      if (file) for (const key of file.episodeKeys) episodes.add(key);
      else held.delete(id);
    }
    if (!held.size) return new Map();
    try {
      const answer = await seriesProvider().invoke("missing-episodes", { held: Object.fromEntries([...held].map(([id, keys]) => [id, [...keys]])) }) as { series?: Record<string, MissingEpisodes> } | null;
      if (!answer?.series) incomplete?.();
      return new Map(Object.entries(answer?.series ?? {}));
    } catch { incomplete?.(); return new Map(); }
  };
  /** A movie without a file is missing only when its release date is known and not in the future. An older movie can have only its year. */
  const missingFile = (record: Record<string, unknown>, releaseDate: string | null | undefined, files: number): { missingFile?: true } => {
    if (files > 0) return {};
    const today = usageDay(Date.now());
    const date = ((typeof record.availableAt === "string" && record.availableAt.trim()) || releaseDate)?.slice(0, 10);
    if (date && (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) return {};
    const released = date ? date <= today : typeof record.year === "number" && record.year > 0 && record.year < Number(today.slice(0, 4));
    return released ? { missingFile: true } : {};
  };
  const managedTitles = async (incomplete: () => void) => {
    const { movies, series } = await managedRecords();
    // One read for all titles. A call for each title took seconds with a large library.
    const records = [...movies.map(record => ({ kind: "movie" as const, record })), ...series.map(record => ({ kind: "series" as const, record }))];
    const [tags, snapshotOf] = await Promise.all([allTags(), savedSnapshots(records, incomplete)]);
    const movieItems = movies.map(item => ({ item, tags: tags.get(`movie:${String(item.movieId)}`) ?? [], snapshot: snapshotOf("movie", item) }));
    const seriesItems = series.map(item => ({ item, tags: tags.get(`series:${String(item.seriesId)}`) ?? [], snapshot: snapshotOf("series", item) }));
    const localFiles = await db.selectFrom("media_catalog").select(["fileId", "itemKey", "quality", "libraryId", "path"]).execute();
    const custom = await managedArtwork.versions();
    const added = await titleAddedDates(db);
    const fileCounts = new Map<string, number>();
    const fileLibraries = new Map<string, Set<string>>();
    const fileQualities = new Map<string, Set<string>>();
    const fileCodecs = new Map<string, Set<FileVideoCodecName | undefined>>();
    const remuxTitles = new Set<string>();
    for (const file of localFiles) {
      const key = file.itemKey.split(":")[0]!;
      fileCounts.set(key, (fileCounts.get(key) ?? 0) + 1);
      fileLibraries.set(key, (fileLibraries.get(key) ?? new Set()).add(file.libraryId));
      fileQualities.set(key, (fileQualities.get(key) ?? new Set()).add(displayQuality(file)));
      fileCodecs.set(key, (fileCodecs.get(key) ?? new Set()).add(codecOf(file)));
      if (isRemux(file)) remuxTitles.add(key);
    }
    const qualitiesOf = (id: string) => [...fileQualities.get(id) ?? []].sort();
    const missing = await missingEpisodesOf(series.map(item => String(item.seriesId)), localFiles.map(file => file.itemKey), incomplete);
    const items = [
      ...movieItems.map(({ item, snapshot, tags }) => ({
        tags,
        id: String(item.movieId ?? ""),
        localFileCount: fileCounts.get(String(item.movieId)) ?? 0,
        ...missingFile(item, snapshot?.releaseDate, fileCounts.get(String(item.movieId)) ?? 0),
        localLibraryIds: [...fileLibraries.get(String(item.movieId)) ?? []].sort(),
        fileQualities: qualitiesOf(String(item.movieId)),
        ...videoCodecsOf(fileCodecs.get(String(item.movieId)) ?? []),
        ...remuxField(remuxTitles.has(String(item.movieId))),
        title: String(item.title ?? "").slice(0, 300),
        kind: "movie" as const,
        wantedVersionProfileIds: wantedVersionProfileIds(item),
        monitored: item.monitored === true,
        ...(typeof item.year === "number" ? { year: Math.trunc(item.year) } : {}),
        ...(typeof item.provider === "string" ? { provider: item.provider.slice(0, 80) } : {}),
        ...(typeof item.externalId === "string" ? { externalId: item.externalId.slice(0, 200) } : {}),
        ...(typeof item.overview === "string" ? { overview: item.overview.slice(0, 5000) } : {}),
        ...managedArtworkFields("movie", String(item.movieId ?? ""), item, snapshot, custom),
        manualFields: Array.isArray(item.manualFields) ? item.manualFields.map(String) : [],
        ...(typeof item.acquisitionState === "string" ? { acquisitionState: item.acquisitionState.slice(0, 40) } : {}),
        ...(typeof item.destinationLibraryId === "string" ? { destinationLibraryId: item.destinationLibraryId.slice(0, 200) } : {}),
        ...(typeof item.minimumAvailability === "string" ? { minimumAvailability: item.minimumAvailability.slice(0, 40) } : {}),
        ...(typeof item.availableAt === "string" ? { availableAt: item.availableAt.slice(0, 32) } : {}),
        videoCodecOverride: normalizeQualityProfile(item.profile).videoCodecOverride,
        preferredLanguages: normalizeQualityProfile(item.profile).preferredLanguages ?? [],
        ...(item.profile && typeof item.profile === "object" && typeof (item.profile as Record<string, unknown>).name === "string"
          ? { qualityProfile: String((item.profile as Record<string, unknown>).name).slice(0, 40) }
          : {}),
        ...(snapshot ? { metadataSnapshot: publicMovieSnapshot(snapshot) } : {}),
      })),
      ...seriesItems.map(({ item, snapshot, tags }) => ({
        tags,
        id: String(item.seriesId ?? ""),
        localFileCount: fileCounts.get(String(item.seriesId)) ?? 0,
        ...(missing.has(String(item.seriesId)) ? { missingEpisodes: missing.get(String(item.seriesId)) } : {}),
        localLibraryIds: [...fileLibraries.get(String(item.seriesId)) ?? []].sort(),
        fileQualities: qualitiesOf(String(item.seriesId)),
        ...videoCodecsOf(fileCodecs.get(String(item.seriesId)) ?? []),
        ...remuxField(remuxTitles.has(String(item.seriesId))),
        title: String(item.name ?? "").slice(0, 300),
        kind: "series" as const,
        monitored: item.monitored === true,
        ...(typeof item.year === "number" ? { year: Math.trunc(item.year) } : {}),
        ...(typeof item.provider === "string" ? { provider: item.provider.slice(0, 80) } : {}),
        ...(typeof item.externalId === "string" ? { externalId: item.externalId.slice(0, 200) } : {}),
        ...(typeof item.overview === "string" ? { overview: item.overview.slice(0, 5000) } : {}),
        ...managedArtworkFields("series", String(item.seriesId ?? ""), item, snapshot, custom),
        ...(snapshot ? { metadataSnapshot: publicMovieSnapshot(snapshot) } : {}),
        manualFields: Array.isArray(item.manualFields) ? item.manualFields.map(String) : [],
        ...(typeof item.acquiredEpisodeCount === "number" ? { acquiredEpisodeCount: Math.max(0, Math.trunc(item.acquiredEpisodeCount)) } : {}),
        ...(typeof item.episodeCount === "number" ? { episodeCount: Math.max(0, Math.trunc(item.episodeCount)) } : {}),
        ...(typeof item.acquisitionState === "string" ? { acquisitionState: item.acquisitionState.slice(0, 40) } : {}),
        ...(typeof item.destinationLibraryId === "string" ? { destinationLibraryId: item.destinationLibraryId.slice(0, 200) } : {}),
        ...(typeof item.minimumAvailability === "string" ? { minimumAvailability: item.minimumAvailability.slice(0, 40) } : {}),
        ...(typeof item.monitorMode === "string" ? { monitorMode: item.monitorMode.slice(0, 40) } : {}),
        videoCodecOverride: normalizeQualityProfile(item.profile).videoCodecOverride,
        preferredLanguages: normalizeQualityProfile(item.profile).preferredLanguages ?? [],
        ...(item.profile && typeof item.profile === "object" && typeof (item.profile as Record<string, unknown>).name === "string"
          ? { qualityProfile: String((item.profile as Record<string, unknown>).name).slice(0, 40) }
          : {}),
      })),
    ].filter((item) => item.id && item.title).map(item => {
      const addedAt = added.get(`${item.kind}:${item.id}`);
      return { ...item, ...titleCoverage(item), ...(addedAt ? { addedAt } : {}) };
    });
    // The choices of the filters stay with their titles, so a list that is not complete leaves with its choices.
    const choicesOf = () => ({
      facets: collectionFacets(items, { ...mediaCollectionFields, acquisitionState: managedState }),
      tags: [...new Set(items.flatMap(item => item.tags))].sort(),
    });
    let choices: ReturnType<typeof choicesOf> | undefined;
    // Whole library, whatever the page filters. A file stays unmatched until it is identified.
    return { items, choices: () => choices ??= choicesOf(), summary: { libraryFiles: localFiles.length, matchedFiles: localFiles.filter(file => !file.itemKey.startsWith(UNMATCHED_PREFIX)).length } };
  };
  const managedState = (item: { acquisitionState?: string; monitored: boolean }) => item.acquisitionState ?? (item.monitored ? "wanted" : "unmonitored");
  // Each typed search and each page needs every title. The list stays until one of its inputs changes.
  const managedLists = new KeptLists();

  app.get("/api/v1/acquisition/managed", async (request: Req, reply: any) => {
    if (!(await requireScopedAccess(request, reply, "acquisition.read"))) return;
    try {
      // Read the revision before the first input. A later change then has another revision.
      const revision = await deps.managedRevision?.() ?? null;
      const kept = <T>(name: string, compute: (incomplete: () => void) => Promise<T>) => managedLists.get("managed", revision, name, compute);
      // Discover only needs to mark results already in the library.
      if (request.query?.view === "identities") return { items: await kept("identities", managedIdentities) };
      const titles = await kept("titles", managedTitles);
      const query = (request.query ?? {}) as Record<string, unknown>;
      if (query.explorer !== "1") return { items: titles.items };
      return {
        summary: titles.summary,
        ...collectionPage(titles.items, query, {
          ...mediaCollectionFields,
          tags: item => item.tags, qualityProfile: item => item.qualityProfile,
          localFileCount: item => item.localFileCount,
          acquisitionState: managedState,
          coverage: item => item.coverage, missingCount: item => item.missingCount,
          percentComplete: item => item.percentComplete, addedAt: item => item.addedAt,
        }, { filterOnly: ["videoCodec", "bluRayRemux", "coverage", ...COVERAGE_SORTS], unknownLast: COVERAGE_SORTS, fuzzy: true }),
        ...titles.choices(),
      };
    } catch {
      return reply.code(503).send({ error: "Managed media is unavailable." });
    }
  });

  const fileOrder = new Intl.Collator("en", { numeric: true });
  /** The files of one managed title, in episode and then path order, so each page of them is stable. An answer without paths also has no path order. */
  const managedFiles = async (kind: "movie" | "series", id: string, byPath: boolean) => {
    const rows = await (kind === "movie"
      ? db.selectFrom("media_catalog").selectAll().where("itemKey", "=", id)
      : db.selectFrom("media_catalog").selectAll().where("itemKey", "like", `${id}:%`)
    ).execute();
    // LIKE reads "_" in an id as any character.
    return rows.filter(file => kind === "movie" || file.itemKey.startsWith(`${id}:`))
      .sort((a, b) => fileOrder.compare(a.itemKey, b.itemKey) || (byPath ? fileOrder.compare(a.path, b.path) : 0) || a.fileId.localeCompare(b.fileId));
  };
  type CatalogRow = Awaited<ReturnType<typeof managedFiles>>[number];
  const labelledFiles = (kind: "movie" | "series", id: string, rows: readonly CatalogRow[]) => rows.map(file => ({
    ...file, versionId: file.versionId ?? "default", quality: displayQuality(file), ...fileLabels(file), episodeKey: kind === "series" ? file.itemKey.slice(id.length + 1) : "" }));
  type LabelledFile = ReturnType<typeof labelledFiles>[number];
  const fileFilters = {
    quality: (file: LabelledFile) => file.quality,
    videoCodec: (file: LabelledFile) => file.videoCodec,
    bluRayRemux: (file: LabelledFile) => file.bluRayRemux,
    libraryId: (file: LabelledFile) => file.libraryId,
    versionId: (file: LabelledFile) => file.versionId,
  };
  const fileNameOf = (file: { path: string }) => file.path.split(/[\\/]/).pop();
  const seasonOf = (episodeKey: string) => { const season = /^S(\d+)E/i.exec(episodeKey)?.[1]; return season === undefined ? undefined : String(Number(season)); };
  /** One file of a title page. An API key does not see the path. */
  const publicFile = (file: LabelledFile, isApiKey: boolean) => ({
    fileId: file.fileId,
    libraryId: file.libraryId,
    itemKey: file.itemKey,
    versionId: file.versionId,
    ...(isApiKey ? {} : { path: file.path }),
    quality: file.quality,
    ...(file.videoCodec ? { videoCodec: file.videoCodec } : {}),
    ...remuxField(file.bluRayRemux),
  });
  /** The facts of one managed title without its episodes and files. */
  const managedFacts = async (kind: "movie" | "series", id: string, record: Record<string, unknown>) => {
    const snapshot = await savedSnapshot({ ...record, kind });
    const custom = await managedArtwork.versions();
    return {
      id,
      kind,
      ...(kind === "movie" ? { wantedVersionProfileIds: wantedVersionProfileIds(record), acquiredGuid: record.acquiredGuid ?? null } : {}),
      title: String((kind === "movie" ? record.title : record.name) ?? "").slice(0, 300),
      tags: await readTags(kind, id),
      ...(typeof record.year === "number" ? { year: Math.trunc(record.year) } : {}),
      monitored: record.monitored === true,
      ...(typeof record.acquisitionState === "string" ? { acquisitionState: record.acquisitionState.slice(0, 40) } : {}),
      ...(typeof record.overview === "string" ? { overview: record.overview.slice(0, 5000) } : {}),
      ...managedArtworkFields(kind, id, record, snapshot, custom),
      ...(typeof record.provider === "string" ? { provider: record.provider.slice(0, 80) } : {}),
      ...(typeof record.externalId === "string" ? { externalId: record.externalId.slice(0, 200) } : {}),
      ...(typeof record.destinationLibraryId === "string" ? { destinationLibraryId: record.destinationLibraryId.slice(0, 200) } : {}),
      ...(typeof record.minimumAvailability === "string" ? { minimumAvailability: record.minimumAvailability.slice(0, 40) } : {}),
      ...(typeof record.availableAt === "string" ? { availableAt: record.availableAt.slice(0, 32) } : {}),
      videoCodecOverride: normalizeQualityProfile(record.profile).videoCodecOverride,
      preferredLanguages: normalizeQualityProfile(record.profile).preferredLanguages ?? [],
      ...(typeof record.monitorMode === "string" ? { monitorMode: record.monitorMode.slice(0, 40) } : {}),
      ...(kind === "series" ? { searchSpecials: record.searchSpecials === true } : {}),
      qualityProfile: normalizeQualityProfile(record.profile).name,
      manualFields: Array.isArray(record.manualFields) ? record.manualFields.map(String) : [],
      ...(snapshot ? { metadataSnapshot: publicMovieSnapshot(snapshot) } : {}),
    };
  };

  app.get(
    "/api/v1/acquisition/managed/:kind/:id",
    { schema: { params: ManagedMediaParams } },
    async (request: Req, reply: any) => {
      const actor = await requireScopedAccess(request, reply, "acquisition.read");
      if (!actor) return;
      const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
      try {
        const [record, files] = await Promise.all([getManagedRecord(kind, id), managedFiles(kind, id, !actor.isApiKey)]);
        const facts = await managedFacts(kind, id, record);
        const episodes = managedEpisodes(record);
        // The release search opens on the first wanted episode that aired. Specials come after the seasons.
        const wanted = kind === "series" ? await seriesProvider().invoke("wanted", {}).catch(() => null) as { wanted?: Array<{ seriesId?: string; episodeKey?: string }> } | null : null;
        const wantedKeys = new Set(wanted?.wanted?.flatMap(entry => entry.seriesId === id ? [entry.episodeKey] : []));
        // Air dates are calendar days, so the day is the one of the server (`TZ`), as in the series plugin.
        const today = usageDay(Date.now());
        const open = episodes.filter(episode => wantedKeys.has(episode.episodeKey) && !(episode.airDate && episode.airDate > today));
        const wantedEpisodeKey = (open.find(episode => !episode.episodeKey.startsWith("S00")) ?? open[0])?.episodeKey;
        return {
          item: {
            ...facts,
            ...(wantedEpisodeKey ? { wantedEpisodeKey } : {}),
            ...(kind === "movie" ? { versionAcquisitions: record.versionAcquisitions } : {}),
            episodes,
          },
          files: await Promise.all(files.map(async (file) => ({
            fileId: file.fileId,
            libraryId: file.libraryId,
            itemKey: file.itemKey,
            versionId: file.versionId,
            ...(kind === "movie" ? await versionProfiles.presentation(id, file.versionId, wantedVersionProfileIds(record)) : {}),
            ...(actor.isApiKey ? {} : { path: file.path }),
            quality: displayQuality(file),
            ...fileLabels(file),
          }))),
        };
      } catch {
        return reply.code(404).send({ error: "Managed item not found." });
      }
    },
  );

  // The title page starts with this answer. Its size does not grow with the files or episodes of the title.
  app.get(
    "/api/v1/acquisition/managed/:kind/:id/summary",
    { schema: { params: ManagedMediaParams } },
    async (request: Req, reply: any) => {
      if (!(await requireScopedAccess(request, reply, "acquisition.read"))) return;
      const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
      try {
        const [record, files] = await Promise.all([getManagedRecord(kind, id), managedFiles(kind, id, false)]);
        const versions = new Map<string, number>();
        for (const file of files) versions.set(file.versionId ?? "default", (versions.get(file.versionId ?? "default") ?? 0) + 1);
        const episodes = managedEpisodes(record);
        const facts = await managedFacts(kind, id, record);
        const missing = kind === "series" ? (await missingEpisodesOf([id], files.map(file => file.itemKey))).get(id) : undefined;
        return {
          item: {
            ...facts,
            localFileCount: files.length,
            ...(kind === "movie" ? missingFile(record, facts.metadataSnapshot?.releaseDate, files.length) : {}),
            ...(missing ? { missingEpisodes: missing } : {}),
            fileQualities: [...new Set(files.map(displayQuality))].sort(),
            ...videoCodecsOf(files.map(codecOf)),
            ...remuxField(files.some(isRemux)),
            ...(kind === "series" ? { episodeCount: episodes.length } : {}),
          },
          fileVersions: Object.fromEntries(versions),
          ...(kind === "series" ? {
            episodeBacklog: countEpisodeBacklog(episodes, files.map(file => file.itemKey), usageDay(Date.now())),
            nextSpecial: nextFreeSpecial([...episodes.map(episode => episode.episodeKey), ...files.map(file => file.itemKey.slice(id.length + 1))]),
          } : {}),
        };
      } catch {
        return reply.code(404).send({ error: "Managed item not found." });
      }
    },
  );

  app.get(
    "/api/v1/acquisition/managed/:kind/:id/files",
    { schema: { params: ManagedMediaParams } },
    async (request: Req, reply: any) => {
      const actor = await requireScopedAccess(request, reply, "acquisition.read");
      if (!actor) return;
      const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
      try {
        const [record, rows] = await Promise.all([getManagedRecord(kind, id), managedFiles(kind, id, !actor.isApiKey)]);
        const files = labelledFiles(kind, id, rows);
        type File = typeof files[number];
        const filters = { season: (file: File) => seasonOf(file.episodeKey), ...fileFilters };
        const page = collectionPage(files, (request.query ?? {}) as Record<string, unknown>, {
          // An API key does not see names, so its search and sort must not tell them either.
          ...(actor.isApiKey ? {} : { name: fileNameOf }),
          episodeKey: (file: File) => file.episodeKey,
          ...filters,
        }, { filterOnly: Object.keys(filters) });
        const wanted = kind === "movie" ? wantedVersionProfileIds(record) : [];
        return {
          items: await Promise.all(page.items.map(async file => ({
            ...publicFile(file, actor.isApiKey),
            ...(kind === "movie" ? await versionProfiles.presentation(id, file.versionId, wanted) : {}),
          }))),
          total: page.total,
          facets: collectionFacets(files, filters),
        };
      } catch {
        return reply.code(404).send({ error: "The files of this title are unavailable." });
      }
    },
  );

  app.get(
    "/api/v1/acquisition/managed/:kind/:id/artwork",
    { schema: { params: ManagedMediaParams, querystring: Type.Object({ variant: Type.Optional(Type.Union([Type.Literal("poster"), Type.Literal("backdrop")])) }) } },
    async (request: Req, reply: any) => {
      if (!(await requireAdmin(request, reply))) return;
      const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
      const variant = request.query?.variant === "backdrop" ? "backdrop" : "poster";
      try {
        const record = await getManagedRecord(kind, id);
        const custom = await managedArtwork.read(kind, id, variant);
        // Versioned addresses change when the image changes, so the browser may keep each version.
        if (custom) return reply.header("content-type", custom.contentType).header("cache-control", "private, max-age=3600").header("x-content-type-options", "nosniff").send(custom.body);
        const snapshot = await savedSnapshot({ ...record, kind });
        const source = artworkSource(record, snapshot, variant);
        if (!source) return reply.code(404).send({ error: "artwork not found" });
        const image = await fetchArtwork(source);
        return reply.header("content-type", image.contentType).header("cache-control", "private, max-age=3600").send(image.body);
      } catch {
        return reply.code(404).send({ error: "artwork unavailable" });
      }
    },
  );

  const ManagedArtworkParams = Type.Object({
    kind: Type.Union([Type.Literal("movie"), Type.Literal("series")]),
    id: Type.String({ minLength: 1, maxLength: 300 }),
    variant: Type.Union([Type.Literal("poster"), Type.Literal("backdrop")]),
  });

  app.put(
    "/api/v1/acquisition/managed/:kind/:id/artwork/:variant",
    {
      bodyLimit: MANAGED_ARTWORK_BASE64_LENGTH + 1024,
      schema: { params: ManagedArtworkParams, body: Type.Object({ image: Type.String({ minLength: 4, maxLength: MANAGED_ARTWORK_BASE64_LENGTH }) }, { additionalProperties: false }) },
    },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const { kind, id, variant } = request.params as { kind: "movie" | "series"; id: string; variant: "poster" | "backdrop" };
      try { await getManagedRecord(kind, id); } catch { return reply.code(404).send({ error: "Managed title not found." }); }
      let jpeg: Buffer;
      try { jpeg = await normalizeManagedArtwork((request.body as { image: string }).image, variant); }
      catch (error) { return reply.code(400).send({ error: error instanceof ArtworkUploadError ? error.message : "The image could not be read." }); }
      // Encoding runs outside the existing title lock. Recheck after a concurrent removal.
      return versionProfiles.exclusive(async () => {
        try { await getManagedRecord(kind, id); } catch { return reply.code(404).send({ error: "Managed title not found." }); }
        await managedArtwork.write(kind, id, variant, jpeg);
        await audit(admin, "managed-media.artwork.updated", kind, id, { variant, bytes: jpeg.byteLength });
        return { variant, custom: true };
      });
    },
  );

  app.delete(
    "/api/v1/acquisition/managed/:kind/:id/artwork/:variant",
    { schema: { params: ManagedArtworkParams } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const { kind, id, variant } = request.params as { kind: "movie" | "series"; id: string; variant: "poster" | "backdrop" };
      return versionProfiles.exclusive(async () => {
        let record: Record<string, unknown>;
        try { record = await getManagedRecord(kind, id); } catch { return reply.code(404).send({ error: "Managed title not found." }); }
        await managedArtwork.remove(kind, id, variant);
        // A manual poster link is also custom artwork. Reset returns the poster to the provider.
        const manualFields = Array.isArray(record.manualFields) ? record.manualFields.map(String) : [];
        if (variant === "poster" && manualFields.includes("artworkUrl")) {
          const snapshot = await savedSnapshot({ ...record, kind });
          const providerArtwork = safeArtworkSource(snapshot?.artworkUrl);
          try {
            await (kind === "movie" ? moviesProvider() : seriesProvider()).invoke(kind === "movie" ? "update-movie" : "update-series", {
              ...(kind === "movie" ? { movieId: id } : { seriesId: id }),
              // Without a saved provider snapshot the next metadata refresh sets the provider poster.
              artworkUrl: providerArtwork,
              manualFields: manualFields.filter(field => field !== "artworkUrl"),
            });
          } catch {
            return reply.code(503).send({ error: "The uploaded image was removed, but the poster link could not be reset. Try again." });
          }
        }
        await audit(admin, "managed-media.artwork.reset", kind, id, { variant });
        return { variant, custom: false };
      });
    },
  );

  app.post(
    "/api/v1/acquisition/managed",
    { schema: { body: ManagedMediaBody } },
    async (request: Req, reply: any) => {
      const admin = await requireScopedAccess(request, reply, "acquisition.write");
      if (!admin) return;
      return versionProfiles.exclusive(async () => {
        const body = request.body as {
          kind: "movie" | "series";
          externalId: string;
          provider: string;
          title: string;
          year?: number | null;
          overview?: string;
          artworkUrl?: string;
          availableAt?: string;
          monitored?: boolean;
          destinationLibraryId?: string;
          wantedVersionProfileIds?: string[];
          qualityProfile?: "any" | "hd" | "uhd";
          languages?: string[];
          minimumAvailability?: "announced" | "in-cinemas" | "released";
          monitorMode?: "all" | "future" | "missing" | "none";
        };
        try {
          if (body.destinationLibraryId && !(await versionProfiles.validDestination(body.kind, body.destinationLibraryId))) {
            return reply.code(400).send({ error: "Choose an enabled, writable library that accepts this media type." });
          }
          if (body.wantedVersionProfileIds !== undefined) {
            if (body.kind !== "movie") return reply.code(400).send({ error: "Version profiles are supported for movies only." });
            await versionProfiles.validateIds(body.wantedVersionProfileIds);
          }
          const quality = managedQualityProfile(body.qualityProfile ?? (body.kind === "movie" ? "uhd" : "hd"), body.languages);
          const snapshot = body.kind === "movie"
            ? await resolveMovieSnapshot({ externalId: body.externalId, provider: body.provider, title: body.title })
            : null;
          if (body.kind === "movie" && !snapshot) {
            return reply.code(409).send({ error: "Canonical movie metadata is unavailable; the title was not added." });
          }
          const artworkKey = /^\/api\/v1\/acquisition\/artwork\/([a-f0-9]{64})$/.exec(body.artworkUrl ?? "")?.[1];
          const artworkSource = snapshot?.artworkUrl ?? (artworkKey ? artworkSources.get(artworkKey) : safeArtworkSource(body.artworkUrl));
          const payload = {
            externalId: body.externalId,
            provider: body.provider,
            ...(typeof (snapshot?.year ?? body.year) === "number" ? { year: snapshot?.year ?? body.year } : {}),
            ...((snapshot?.overview ?? body.overview) !== undefined ? { overview: snapshot?.overview ?? body.overview } : {}),
            ...(artworkSource ? { artworkUrl: artworkSource } : {}),
            ...((snapshot?.releaseDate ?? body.availableAt) ? { availableAt: snapshot?.releaseDate ?? body.availableAt } : {}),
            ...(body.destinationLibraryId ? { destinationLibraryId: body.destinationLibraryId } : {}),
            minimumAvailability: body.minimumAvailability ?? "released",
            profile: quality,
            ...(body.kind === "movie" && body.wantedVersionProfileIds !== undefined ? { wantedVersionProfileIds: body.wantedVersionProfileIds } : {}),
            monitored: body.kind === "series" ? body.monitorMode !== "none" : body.monitored !== false,
            ...(body.kind === "series" ? { monitorMode: body.monitorMode ?? "all" } : {}),
          };
          let result: unknown;
          if (body.kind === "movie") {
            result = await moviesProvider().invoke("add-movie", { ...payload, title: snapshot!.name });
          } else {
            const details = await metadataProvider().invoke("details", {
              kind: "series",
              externalId: body.externalId,
              name: body.title,
            });
            const episodes = (details as { episodes?: unknown[] } | null)?.episodes;
            if (!Array.isArray(episodes) || episodes.length === 0) {
              return reply.code(409).send({ error: "Series episode metadata is unavailable; the title was not added." });
            }
            const { originCountry } = (details as { metadata?: { originCountry?: unknown } }).metadata ?? {};
            result = await seriesProvider().invoke("add-series", { ...payload, name: body.title, episodes, ...(Array.isArray(originCountry) ? { originCountry } : {}) });
          }
          const created = (result as { created?: unknown } | null)?.created === true;
          const id = String(
            body.kind === "movie"
              ? (result as { movieId?: unknown } | null)?.movieId ?? ""
              : (result as { seriesId?: unknown } | null)?.seriesId ?? "",
          );
          if (!id) throw new Error("managed media provider returned no id");
          await acquireReturnedFiles(db, deps.container, body.kind, id, result);
          // Older versions kept the tags of a removed title.
          if (created) await titleTags.delete(tagOwner, `${body.kind}:${id}`);
          await audit(admin, created ? "managed-media.added" : "managed-media.existing", body.kind, id, {
            provider: body.provider,
            externalId: body.externalId,
          });
          reply.code(created ? 201 : 200);
          return {
            item: {
              id,
              kind: body.kind,
              ...(body.kind === "movie" ? { wantedVersionProfileIds: wantedVersionProfileIds(await getManagedRecord("movie", id)) } : {}),
              title: snapshot?.name ?? body.title,
              monitored: body.kind === "series" ? body.monitorMode !== "none" : body.monitored !== false,
              ...(body.destinationLibraryId ? { destinationLibraryId: body.destinationLibraryId } : {}),
              qualityProfile: quality.name,
              preferredLanguages: quality.preferredLanguages ?? [],
              minimumAvailability: body.minimumAvailability ?? "released",
              ...(body.kind === "series" ? { monitorMode: body.monitorMode ?? "all" } : {}),
            },
            created,
          };
        } catch (error) {
          if ((error as { statusCode?: number }).statusCode === 400) return reply.code(400).send({ error: (error as Error).message });
          if (error instanceof Error && error.message.startsWith("rate_limited:")) return sendMetadataFailure(reply, error);
          return reply.code(503).send({ error: "Managed media could not be saved." });
        }
      });
    },
  );

  registerLocalTitleRoute(app, { container: deps.container, db, versions: versionProfiles, requireAdmin, audit });
  registerTitleHistoryRoute(app, { db, versions: versionProfiles, record: getManagedRecord, requireAdmin });

  app.patch(
    "/api/v1/acquisition/managed/:kind/:id",
    { schema: { params: ManagedMediaParams, body: ManagedMediaUpdateBody } },
    async (request: Req, reply: any) => {
      const admin = await requireScopedAccess(request, reply, "acquisition.write");
      if (!admin) return;
      return versionProfiles.exclusive(async () => {
        const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
        const body = request.body as {
          title?: string;
          year?: number;
          overview?: string | null;
          artworkUrl?: string | null;
          monitored?: boolean;
          destinationLibraryId?: string;
          wantedVersionProfileIds?: string[];
          videoCodecOverride?: QualityProfile["videoCodecOverride"] | null;
          qualityProfile?: "any" | "hd" | "uhd";
          languages?: string[];
          minimumAvailability?: "announced" | "in-cinemas" | "released";
          monitorMode?: "all" | "future" | "missing" | "none";
          searchSpecials?: boolean;
        };
        try {
          const current = await getManagedRecord(kind, id);
          if (body.destinationLibraryId && !(await versionProfiles.validDestination(kind, body.destinationLibraryId, current.destinationLibraryId))) {
            return reply.code(400).send({ error: "Choose an enabled, writable library that accepts this media type." });
          }
          if (body.wantedVersionProfileIds !== undefined) {
            if (kind !== "movie") return reply.code(400).send({ error: "Version profiles are supported for movies only." });
            await versionProfiles.validateIds(body.wantedVersionProfileIds);
          }
          if (body.searchSpecials !== undefined && kind !== "series") return reply.code(400).send({ error: "Only series have specials." });
          const { videoCodecOverride: currentCodec, ...currentProfile } = normalizeQualityProfile(current.profile);
          const codec = body.videoCodecOverride === undefined ? currentCodec : body.videoCodecOverride;
          const manualFields = new Set(Array.isArray(current.manualFields) ? current.manualFields.map(String) : []);
          for (const field of ["title", "year", "overview", "artworkUrl"] as const) {
            if (Object.prototype.hasOwnProperty.call(body, field)) manualFields.add(field);
          }
          let artworkUrl: string | null | undefined;
          if (body.artworkUrl === null) artworkUrl = null;
          else if (body.artworkUrl !== undefined) {
            artworkUrl = safeArtworkSource(body.artworkUrl);
            if (!artworkUrl) return reply.code(400).send({ error: "Artwork must use the supported HTTPS image host." });
          }
          const payload = {
            ...(kind === "movie" ? { movieId: id } : { seriesId: id }),
            ...(body.title !== undefined ? (kind === "movie" ? { title: body.title } : { name: body.title }) : {}),
            ...(body.year !== undefined ? { year: body.year } : {}),
            ...(body.overview !== undefined ? { overview: body.overview } : {}),
            ...(artworkUrl !== undefined ? { artworkUrl } : {}),
            ...(body.monitored !== undefined ? { monitored: body.monitored } : {}),
            ...(kind === "movie" && body.wantedVersionProfileIds !== undefined ? { wantedVersionProfileIds: body.wantedVersionProfileIds } : {}),
            ...(body.destinationLibraryId !== undefined ? { destinationLibraryId: body.destinationLibraryId } : {}),
            ...(body.qualityProfile !== undefined || body.languages !== undefined || body.videoCodecOverride !== undefined
              ? { profile: {
                ...(body.qualityProfile === undefined && body.languages === undefined ? currentProfile
                  : managedQualityProfile(body.qualityProfile ?? currentProfile.name, body.languages ?? currentProfile.preferredLanguages)),
                ...(codec ? { videoCodecOverride: codec } : {}),
              } } : {}),
            ...(body.minimumAvailability !== undefined ? { minimumAvailability: body.minimumAvailability } : {}),
            ...(body.monitorMode !== undefined ? { monitorMode: body.monitorMode } : {}),
            ...(body.searchSpecials !== undefined ? { searchSpecials: body.searchSpecials } : {}),
            manualFields: [...manualFields],
          };
          await (kind === "movie" ? moviesProvider() : seriesProvider()).invoke(kind === "movie" ? "update-movie" : "update-series", payload);
          // A new poster link replaces an uploaded poster. Otherwise the upload would hide the link.
          if (artworkUrl !== undefined) await managedArtwork.remove(kind, id, "poster");
          // The save is complete. Without the new record, the history says that the values were not recorded.
          const saved = await getManagedRecord(kind, id).catch(() => null);
          await audit(admin, "managed-media.updated", kind, id, { fields: Object.keys(body), ...(saved ? { changes: settingChanges(kind, current, saved) } : {}) });
          return { updated: true };
        } catch (error) {
          if ((error as { statusCode?: number }).statusCode === 400) return reply.code(400).send({ error: (error as Error).message });
          return reply.code(String((error as Error).message).startsWith("unknown ") ? 404 : 503).send({ error: "Managed media could not be updated." });
        }
      });
    },
  );

  // Only the admin session sees queue activity. Never infer an episode from a release title.
  const episodeTransfers = async (id: string) => {
    const transfers = new Map<string, { stage: string; percent?: number; rank: number }>();
    for (const job of await jobs.seriesTransfers(id)) {
      const match = parseEpisodeItemKey(job.itemKey);
      if (match?.seriesId !== id) continue;
      const progress = job.state === "completed" ? deps.supervisor.getImportProgress(job.jobId) : undefined;
      if (job.state === "completed" && !progress && (importFailure(job) || notImportedNote(job.warnings) || job.warnings.includes(LOST_COMPLETED_WARNING))) continue;
      const activity = job.state === "downloading" || job.state === "queued" ? queueOwners.activities.get(job.jobId).activity : undefined;
      const stage = progress?.phase ?? (job.state === "completed" ? "awaiting_import" : currentSpaceWait(job) ? "space" :
        activity?.phase === "waiting" && activity.step === "processing" ? "processing" : activity?.phase ?? job.state);
      const percent = progress ? (progress.totalBytes > 0 ? 100 * progress.bytes / progress.totalBytes : undefined)
        : activity ? activity.percent : job.state === "downloading" || job.state === "paused" ? job.progressPercent : undefined;
      const rank = progress ? 5 : job.state === "completed" ? 4 : job.state === "downloading" ? 3 : job.state === "queued" ? 2 : 1;
      for (const key of match.episodeKeys) {
        if ((transfers.get(key)?.rank ?? 0) >= rank) continue;
        transfers.set(key, { stage, rank, ...(percent === undefined ? {} : { percent: Math.min(100, Math.max(0, Math.floor(percent))) }) });
      }
    }
    return transfers;
  };

  // `view=files` adds the files and the file status of each episode, and a row for each file whose episode is not listed.
  app.get("/api/v1/acquisition/managed/series/:id/episodes", async (request: Req, reply: any) => {
    const actor = await requireScopedAccess(request, reply, "acquisition.read");
    if (!actor) return;
    try {
      const id = String((request.params as { id: string }).id);
      const query = (request.query ?? {}) as Record<string, unknown>;
      const record = await getManagedRecord("series", id);
      const episodes = managedEpisodes(record);
      type Episode = { title: string; episodeKey: string; airDate?: string; runtimeMinutes?: number };
      const fields = { title: (episode: Episode) => episode.title, episodeKey: (episode: Episode) => episode.episodeKey, airDate: (episode: Episode) => episode.airDate, runtimeMinutes: (episode: Episode) => episode.runtimeMinutes, season: (episode: Episode) => seasonOf(episode.episodeKey) };
      if (query.view !== "files") return { ...collectionPage(episodes, query, fields), facets: collectionFacets(episodes, { season: fields.season }) };
      const files = labelledFiles("series", id, await managedFiles("series", id, !actor.isApiKey));
      const kept = new Set((record.episodes as Array<Record<string, unknown>> | undefined)?.flatMap(episode => episode.kept === true ? [String(episode.episodeKey)] : []));
      const rows = episodesWithFiles(episodes, files, usageDay(Date.now()), kept);
      type Row = typeof rows[number];
      // One file must match all filters of files. Two files of an episode do not match together.
      const wanted = Object.entries(fileFilters).flatMap(([field, get]) => query[`filter_${field}`] ? [(file: LabelledFile) => String(get(file) ?? "").toLowerCase() === String(query[`filter_${field}`]).toLowerCase()] : []);
      const found = wanted.length ? rows.filter(row => row.files.some(file => wanted.every(matches => matches(file)))) : rows;
      const status = (row: Row) => row.fileStatus;
      const page = collectionPage(found, query, {
        ...fields, fileStatus: status,
        // An API key does not see names, so its search must not tell them either.
        ...(actor.isApiKey ? {} : { name: (row: Row) => row.files.map(fileNameOf) }),
      }, { filterOnly: ["season", "fileStatus"] });
      const transfers = actor.isApiKey ? undefined : await episodeTransfers(id);
      return {
        items: page.items.map(row => {
          const live = transfers?.get(row.episodeKey);
          return { ...row, files: row.files.map(file => publicFile(file, actor.isApiKey)),
            ...(live ? { transfer: { stage: live.stage, percent: live.percent } } : {}) };
        }),
        total: page.total,
        facets: { ...collectionFacets(rows, { season: fields.season, fileStatus: status }), ...collectionFacets(files, fileFilters) },
      };
    } catch { return reply.code(404).send({ error: "Series episodes are unavailable." }); }
  });

  app.post(
    "/api/v1/acquisition/managed/:kind/:id/refresh",
    { schema: { params: ManagedMediaParams, body: Type.Object({ reviewToken: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })) }, { additionalProperties: false }) } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
      try {
        const { provider, externalId } = await refreshManagedMetadata(deps.container, kind, id, (request.body as { reviewToken?: string } | undefined)?.reviewToken);
        await audit(admin, "managed-media.refreshed", kind, id, { provider, externalId });
        return { refreshed: true };
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("rate_limited:")) return sendMetadataFailure(reply, error);
        const known = error as { statusCode?: number; message?: string; review?: unknown };
        return reply.code(known.statusCode ?? 503).send({ error: known.statusCode ? known.message : "Metadata refresh is unavailable; existing metadata was kept.", ...(known.review ? { review: known.review } : {}) });
      }
    },
  );

  app.post(
    "/api/v1/acquisition/managed/:kind/:id/match",
    { schema: { params: ManagedMediaParams, body: ManagedMediaMatchBody } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      return versionProfiles.exclusive(async () => {
        const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
        const { fileId, episodeKey, versionId = "default", confirmMove = false, previewMove = false, expectedPath, confirmCopy, allowLocalEpisodes } = request.body as { fileId: string; episodeKey?: string; versionId?: string; confirmMove?: boolean; previewMove?: boolean; expectedPath?: string; confirmCopy?: MovieCopy; allowLocalEpisodes?: boolean };
        if (confirmCopy && kind !== "movie") return reply.code(400).send({ error: "Only a movie file can be kept as another copy." });
        if (allowLocalEpisodes && kind !== "series") return reply.code(400).send({ error: "Only a series can keep a local episode." });
        try {
          const file = await db.selectFrom("media_catalog").select("libraryId").where("fileId", "=", fileId).executeTakeFirst();
          const assign = async () => {
            const result = await assignCatalogFile(db, deps.container, kind, id, fileId, episodeKey, versionId, versionProfiles, confirmMove,
              { maintenance: deps.library ? new FileMaintenance(db, deps.library, deps.container, deps.scheduler, deps.bus) : undefined, previewOnly: previewMove, expectedPath,
                ...(kind === "movie" ? { manualCopy: { confirm: confirmCopy } } : { allowLocalEpisodes: allowLocalEpisodes === true }) });
            if (!result.matched) return result;
            const { localEpisode, ...matched } = result;
            await audit(admin, result.previousVersionId ? "managed-media.file.moved" : result.additionalCopy ? "managed-media.file.copy-matched" : "managed-media.file.matched", kind, id,
              { fileId, versionId, ...(result.additionalCopy ? { additionalCopy: true, ...confirmCopy } : {}), ...(result.previousVersionId ? { oldVersionId: result.previousVersionId, newVersionId: versionId,
                oldPath: result.rename!.source, newPath: result.rename!.destination } : {}), ...(episodeKey ? { episodeKey } : {}), ...(localEpisode ? { localEpisode: true } : {}) });
            try { await deps.library?.refreshCatalogEntry(fileId); }
            catch { matched.warnings.push("The file assignment was saved, but the playback catalog could not refresh. Restart the server before playback."); }
            return matched;
          };
          return await (deps.library && file ? deps.library.exclusive(file.libraryId, assign) : assign());
        } catch (error) {
          const failure = error as Error & { statusCode?: number; code?: string; copy?: MovieCopy };
          return reply.code(failure.statusCode ?? (failure.message.startsWith("unknown ") ? 404 : 503))
            .send({ error: failure.statusCode ? failure.message : "The catalog file could not be matched.",
              ...(failure.statusCode && failure.code === "movie_copy_conflict" ? { code: failure.code, copy: failure.copy } : {}) });
        }
      });
    },
  );

  // ---- Series group correction ----
  // The Series card shows a group of files. These routes rebuild that group
  // from the administrator's own serving scope with `groupSeries`, so the
  // correction changes exactly the files that the card shows.
  const SERVING = "dev.tantalar.capability.serving";
  // `unmatchedOnly` drops matched files before grouping, so a correction of a
  // partly matched series leaves its matched files as they are.
  const seriesScope = async (userId: string, fileId: string, unmatchedOnly = false) => {
    if (!deps.container.hasProviders(SERVING)) throw Object.assign(new Error("The media catalog is unavailable."), { statusCode: 503 });
    const serving = deps.container.resolve(SERVING);
    // Administrators see every enabled library, the same rule as the Series page.
    const libraries = (await new LibraryRepository(db).list()).filter(library => library.enabled).map(library => library.id);
    await serving.invoke("set-viewer", { userId, libraries });
    const { items } = await serving.invoke("browse", { userId }) as { items: Array<Record<string, unknown> & { fileId: string; itemKey: string; kind: string }> };
    const series = items.filter(item => item.kind === "series" && (!unmatchedOnly || item.itemKey.startsWith(UNMATCHED_PREFIX)));
    const scope = seriesScopeOf(series, await catalogSeriesFiles(db, series.map(item => item.fileId)), fileId);
    if (!scope) {
      throw Object.assign(new Error(unmatchedOnly ? "This file is not an unmatched file of a series in the library." : "This series is not in the library."), { statusCode: 404 });
    }
    return scope;
  };
  const seriesFailure = (reply: any, error: unknown, fallback: string) => {
    const failure = error as Error & { statusCode?: number };
    return reply.code(failure.statusCode ?? 503).send({ error: failure.statusCode ? failure.message : fallback });
  };

  app.get("/api/v1/acquisition/series-groups/:fileId", {
    schema: { params: Type.Object({ fileId: Type.String({ minLength: 1, maxLength: 300 }) }) },
  }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    try {
      const unmatchedOnly = (request.query as Record<string, unknown> | undefined)?.["unmatchedOnly"] === "1";
      const files = await seriesScope(admin.userId, (request.params as { fileId: string }).fileId, unmatchedOnly);
      const names = new Map((await new LibraryRepository(db).list()).map(library => [library.id, library.name]));
      return { files: files.map(file => ({ ...file, libraryName: names.get(file.libraryId) ?? "" })) };
    } catch (error) { return seriesFailure(reply, error, "The series files could not be read."); }
  });

  app.post("/api/v1/acquisition/managed/series/:id/match-group", {
    schema: {
      params: Type.Object({ id: Type.String({ minLength: 1, maxLength: 300 }) }),
      body: Type.Object({
        fileId: Type.String({ minLength: 1, maxLength: 300 }),
        // The files that the person reviewed, with their matches at that time.
        files: Type.Array(Type.Object({
          fileId: Type.String({ minLength: 1, maxLength: 300 }),
          itemKey: Type.String({ minLength: 1, maxLength: 600 }),
        }, { additionalProperties: false }), { minItems: 1, maxItems: 5000 }),
        // Review and match only the unmatched files of the group.
        unmatchedOnly: Type.Optional(Type.Boolean()),
        // Keep valid episodes that the provider does not list as local episodes of the series.
        allowLocalEpisodes: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
    },
  }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const { id } = request.params as { id: string };
    const { fileId, files: reviewed, unmatchedOnly, allowLocalEpisodes } = request.body as { fileId: string; files: Array<{ fileId: string; itemKey: string }>; unmatchedOnly?: boolean; allowLocalEpisodes?: boolean };
    return versionProfiles.exclusive(async () => {
      try {
        let record: Record<string, unknown>;
        try { record = await getManagedRecord("series", id); }
        catch { return reply.code(404).send({ error: "Managed series not found." }); }
        const files = await seriesScope(admin.userId, fileId, unmatchedOnly === true);
        if (scopeChanged(files, reviewed)) {
          return reply.code(409).send({ error: "The files of this series changed. Review the series again. Nothing was changed." });
        }
        const name = typeof record.name === "string" ? record.name : "This series";
        const destination = await presentDestination(db, record.destinationLibraryId);
        // One read of the series gives the episode list for every file.
        const plan = planSeriesCorrection(files, {
          id, name,
          episodeKeys: new Set(managedEpisodes(record).map(episode => episode.episodeKey)),
          ...(destination ? { destinationLibraryId: destination } : {}),
          allowLocalEpisodes: allowLocalEpisodes === true,
        });
        const outcomes: SeriesOutcome[] = [];
        const warnings = new Set<string>();
        const pending = new Map<string, typeof files[number][]>();
        const local = new Set<string>();
        for (const { file, outcome, local: isLocal } of plan) {
          if (outcome) outcomes.push(outcome);
          else pending.set(file.libraryId, [...pending.get(file.libraryId) ?? [], file]);
          if (isLocal) local.add(file.fileId);
        }
        const destinationLibraryId = typeof record.destinationLibraryId === "string" ? record.destinationLibraryId : undefined;
        // One library lock for each library, so a running scan stops the whole batch of that library.
        for (const [libraryId, batch] of pending) {
          const run = async () => {
            // Each row keeps its own compare-and-set. The series records the batch in one call.
            const results = await assignSeriesFiles(db, deps.container, id, destinationLibraryId,
              batch.map(file => {
                const title = local.has(file.fileId) ? localEpisodeTitle(file.fileName, name) : undefined;
                return { fileId: file.fileId, expectedItemKey: file.itemKey, episodeKey: file.episodeKey!,
                  ...(local.has(file.fileId) ? { local: title ? { title } : {} } : {}) };
              }))
              .catch(() => new Map<string, SeriesFileAssignment>());
            const done: SeriesOutcome[] = [];
            for (const file of batch) {
              const base = { fileId: file.fileId, fileName: file.fileName, episodeKey: file.episodeKey! };
              const result = results.get(file.fileId) ?? { status: "failed" as const, reason: "The file state could not be read. Check its match in Control." };
              if (result.status !== "matched") { done.push({ ...base, ...result }); continue; }
              if (result.unrecorded) {
                warnings.add("Some matches were saved, but the series did not record those episodes as present. Refresh the series to update its episode state.");
              }
              try {
                await audit(admin, "managed-media.file.matched", "series", id, { fileId: file.fileId, versionId: "default", episodeKey: file.episodeKey!, group: true,
                  ...(result.local ? { localEpisode: true } : {}) });
              } catch {
                warnings.add("Tantalar saved the matches but could not write every entry to the audit log.");
              }
              done.push({ ...base, status: "matched", ...(result.unrecorded ? { reason: `Matched. The series did not record the episode: ${result.unrecorded}` } : {}) });
            }
            const matched = done.filter(outcome => outcome.status === "matched").map(outcome => outcome.fileId);
            // One serving snapshot for the batch. The scan path moves each viewer's watched mark to the new key.
            try { if (matched.length) await deps.library?.refreshCatalogEntries(matched); }
            catch { warnings.add("The matches were saved, but the playback catalog could not refresh. Restart the server before playback."); }
            return done;
          };
          try { outcomes.push(...await (deps.library ? deps.library.exclusive(libraryId, run) : run())); }
          catch (error) {
            const reason = (error as { statusCode?: number }).statusCode ? (error as Error).message : "The library is busy.";
            outcomes.push(...batch.map(file => ({ fileId: file.fileId, fileName: file.fileName, episodeKey: file.episodeKey!, status: "failed" as const, reason })));
          }
        }
        const count = (status: SeriesOutcome["status"]) => outcomes.filter(outcome => outcome.status === status).length;
        return { title: name, matched: count("matched"), unchanged: count("unchanged"), skipped: count("skipped"), failed: count("failed"),
          outcomes, warnings: [...warnings] };
      } catch (error) { return seriesFailure(reply, error, "The series could not be matched."); }
    });
  });

  app.put("/api/v1/acquisition/managed/:kind/:id/tags", {
    schema: { params: ManagedMediaParams, body: Type.Object({ tags: Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { maxItems: 30 }) }, { additionalProperties: false }) },
  }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
    try { await getManagedRecord(kind, id); } catch { return reply.code(404).send({ error: "Managed title not found." }); }
    const tags = [...new Set((request.body as { tags: string[] }).tags.map(tag => tag.trim().toLowerCase()).filter(Boolean))].sort();
    await titleTags.put(tagOwner, `${kind}:${id}`, tags);
    await audit(admin, "managed-media.tags.updated", kind, id, { tags });
    return { tags };
  });

  app.delete(
    "/api/v1/acquisition/managed/:kind/:id",
    { schema: { params: ManagedMediaParams } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
      return versionProfiles.exclusive(async () => {
        const provider = kind === "movie" ? moviesProvider() : seriesProvider();
        const result = await provider.invoke(kind === "movie" ? "delete-movie" : "delete-series", kind === "movie" ? { movieId: id } : { seriesId: id }) as { deleted?: boolean };
        if (!result.deleted) return reply.code(404).send({ error: "Managed item not found." });
        // Cancel and remove any active/unimported queued downloads for this title
        // so download sync does not later fail to import into a deleted title.
        let cancelledDownloads = 0;
        const activeJobs = await jobs.list();
        for (const job of activeJobs) {
          const matchesTitle = kind === "movie"
            ? job.itemKey === id
            : job.itemKey === id || job.itemKey.startsWith(`${id}:`);
          if (!matchesTitle) continue;
          if (job.state === "completed" && job.importHandoffPath !== null) continue;
          if (job.providerJobId) {
            try {
              const owner = deps.container.resolveProvider("dev.tantalar.capability.download-client", job.providerPluginId);
              await owner.invoke("remove", { downloadId: job.providerJobId, keepFiles: false });
            } catch {
              // The download client may be stopped or already dropped this download; still remove the queue entry.
            }
          }
          await jobs.remove(job.jobId).catch(() => undefined);
          queueOwners.activities.set(job.jobId, undefined);
          queueOwners.eta.clear(job.jobId);
          cancelledDownloads += 1;
        }
        await managedArtwork.remove(kind, id);
        await titleTags.delete(tagOwner, `${kind}:${id}`);
        await audit(admin, "managed-media.deleted", kind, id, { filesDeleted: false, ...(cancelledDownloads > 0 ? { cancelledDownloads } : {}) });
        return reply.code(204).send();
      });
    },
  );

  app.get("/api/v1/acquisition/destinations", async (request: Req, reply: any) => {
    if (!await requireScopedAccess(request, reply, "acquisition.read")) return;
    const kind = request.query?.kind;
    if (kind !== "movie" && kind !== "series") return reply.code(400).send({ error: "Choose movies or series." });
    return versionProfiles.destinationChoice(kind);
  });

  // Default libraries for new titles. Existing titles and version profiles keep their own libraries.
  app.get("/api/v1/acquisition/library-defaults", async (request: Req, reply: any) => {
    if (!await requireAdmin(request, reply)) return;
    const [movie, series] = await Promise.all([versionProfiles.destinationChoice("movie"), versionProfiles.destinationChoice("series")]);
    return { movie, series };
  });

  app.put("/api/v1/acquisition/library-defaults", { schema: { body: LibraryDefaultsBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = request.body as { movie?: string | null; series?: string | null };
    // One save reads and writes both media types. Serialize saves, so that a movie save and a series save cannot lose each other.
    return versionProfiles.exclusive(async () => {
      try {
        const saved = await versionProfiles.saveLibraryDefaults(body);
        await audit(admin, "library-defaults.updated", "settings", "library-defaults", { ...body });
        const [movie, series] = await Promise.all([versionProfiles.destinationChoice("movie"), versionProfiles.destinationChoice("series")]);
        return { saved, movie, series };
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 400) return reply.code(400).send({ error: (error as Error).message });
        throw error;
      }
    });
  });

  // Queue and Wanted rows show the same poster, title, year and type.
  // Metadata is optional; a missing manager must not hide queue or wanted rows.
  const managedMediaIndex = async () => {
    const [movieResult, seriesResult] = await Promise.allSettled([
      Promise.resolve().then(() => moviesProvider().invoke("list-movies", {})),
      Promise.resolve().then(() => seriesProvider().invoke("list-series", {})),
    ]);
    const movies = movieResult.status === "fulfilled" ? (movieResult.value as { movies?: Record<string, unknown>[] })?.movies ?? [] : [];
    const series = seriesResult.status === "fulfilled" ? (seriesResult.value as { series?: Record<string, unknown>[] })?.series ?? [] : [];
    return new Map<string, { item: Record<string, unknown>; kind: "movie" | "series" }>([
      ...movies.map(item => [String(item.movieId), { item, kind: "movie" as const }] as const),
      ...series.map(item => [String(item.seriesId), { item, kind: "series" as const }] as const),
    ]);
  };
  const managedMediaId = (itemKey: string) => parseEpisodeItemKey(itemKey)?.seriesId ?? itemKey.replace(/:S\d+E\d+$/i, "");
  /** The same index for the titles behind these item keys only. The Downloads page polls, so it must not move the whole catalogue. */
  const managedMediaForKeys = async (itemKeys: readonly string[]): ReturnType<typeof managedMediaIndex> => {
    const ids = [...new Set(itemKeys.map(managedMediaId))];
    if (ids.length === 0) return new Map();
    try {
      const [{ movies }, { series }] = await Promise.all([
        Promise.resolve().then(() => moviesProvider().invoke("get-movies", { movieIds: ids })),
        Promise.resolve().then(() => seriesProvider().invoke("get-series-batch", { seriesIds: ids, includeEpisodes: false })),
      ]) as [{ movies?: Record<string, Record<string, unknown>> }, { series?: Record<string, Record<string, unknown>> }];
      if (movies && series) return new Map<string, { item: Record<string, unknown>; kind: "movie" | "series" }>([
        ...Object.entries(movies).map(([id, item]) => [id, { item, kind: "movie" as const }] as const),
        ...Object.entries(series).map(([id, item]) => [id, { item, kind: "series" as const }] as const),
      ]);
    } catch { /* A manager is missing, or it has no batch call. */ }
    return managedMediaIndex();
  };
  const managedMediaFor = (managed: Awaited<ReturnType<typeof managedMediaIndex>>, custom: ReadonlyMap<string, string>, itemKey: string, fallbackTitle: string) => {
    const parsed = parseEpisodeItemKey(itemKey);
    const legacy = parsed ? null : /:(S\d+E\d+)$/i.exec(itemKey);
    const id = managedMediaId(itemKey);
    const episode = parsed ? [parsed.episodeKey, parsed.episodeKey] : legacy;
    const match = managed.get(id);
    const media = match ? {
      title: String(match.item.title ?? match.item.name ?? fallbackTitle),
      kind: match.kind,
      ...(typeof match.item.year === "number" ? { year: match.item.year } : {}),
      ...(episode ? { episode: episode[1]!.toUpperCase() } : {}),
      artworkUrl: versionedArtworkUrl(`/api/v1/acquisition/managed/${match.kind}/${encodeURIComponent(id)}/artwork`, customArtworkVersion(custom, match.kind, id, "poster")),
    } : undefined;
    return { match, media };
  };

  // One document per administrator and title, so two quick changes cannot overwrite each other.
  const dismissalOwner = "dev.tantalar.core.discover-dismissed";
  const dismissalKey = (userId: string, item: { kind: string; provider: string; externalId: string }) =>
    JSON.stringify([userId, item.kind, item.provider, item.externalId]);

  app.put("/api/v1/acquisition/discover/dismissed", { schema: { body: DiscoverDismissalBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const { dismissed, ...item } = request.body as Static<typeof DiscoverDismissalBody>;
    const key = dismissalKey(admin.userId, item);
    if (dismissed) await titleTags.put(dismissalOwner, key, item);
    else await titleTags.delete(dismissalOwner, key);
    return { dismissed };
  });

  app.get("/api/v1/acquisition/discover", async (request: Req, reply: any) => {
    const admin = await requireScopedAccess(request, reply, "acquisition.read");
    if (!admin) return;
    try {
      const [managed, recent, browse, feeds] = await Promise.all([
        managedMediaIndex(),
        // One row per item: a long series that was just added must not hide every other recent title.
        db.selectFrom("media_catalog").select(["itemKey", sql<string>`max(imported_at)`.as("addedAt")])
          .where("itemKey", "not like", "existing:%").groupBy("itemKey").orderBy("addedAt", "desc").limit(5_000).execute(),
        // Watch history improves the suggestions. Without it, recently added titles are used.
        Promise.resolve().then(() => deps.container.resolve("dev.tantalar.capability.serving").invoke("browse", { userId: admin.userId })).catch(() => null),
        Promise.allSettled((["movie", "series"] as const).map(kind =>
          metadataProvider().invoke("popular", { kind, background: true }))),
      ]);
      if (feeds[0]?.status === "rejected" && feeds[1]?.status === "rejected") throw feeds[0].reason;
      const owned = new Set([...managed.values()].map(({ item, kind }) => `${kind}:${item.provider}:${item.externalId}`));
      const found = feeds.flatMap(feed => {
        if (feed.status === "rejected") return [];
        const rows = (feed.value as { candidates?: Record<string, unknown>[] })?.candidates ?? [];
        return rows.slice(0, 20).flatMap((row, index) => {
          const candidate = normalizeCandidate(row);
          if (!candidate || owned.has(`${candidate.kind}:${candidate.provider}:${candidate.externalId}`)) return [];
          const genres = Array.isArray(row.genres) ? row.genres.filter((g): g is string => typeof g === "string").slice(0, 10) : [];
          return [{ ...candidate, kind: candidate.kind as "movie" | "series", genres, popularRank: index + 1 }];
        });
      });
      const dismissalKeys = found.map(item => dismissalKey(admin.userId, item));
      const dismissed = new Set(dismissalKeys.length ? (await db.selectFrom("plugin_documents").select("docKey")
        .where("pluginId", "=", dismissalOwner).where("docKey", "in", dismissalKeys).execute()).map(row => row.docKey) : []);
      const isDismissed = (item: typeof found[number]) => dismissed.has(dismissalKey(admin.userId, item));
      const candidates = found.filter(item => !isDismissed(item));
      // Match genres locally against a bounded set of the administrator's own titles.
      const watchedIds = watchedTitleIds(browse).filter(id => managed.has(id)).slice(0, SEEDS_PER_SOURCE);
      const addedIds = titleIds(recent.map(file => file.itemKey)).filter(id => managed.has(id) && !watchedIds.includes(id)).slice(0, SEEDS_PER_SOURCE);
      const seedsFrom = async (ids: string[], source: SeedSource) => (await Promise.all(ids.map(async id => {
        const { item, kind } = managed.get(id)!;
        const snapshot = await savedSnapshot({ ...item, kind });
        return snapshot ? [{ title: snapshot.name, kind, genres: snapshot.genres, source }] : [];
      }))).flat();
      const seeds = [...await seedsFrom(watchedIds, "watched"), ...await seedsFrom(addedIds, "added")];
      return { candidates, hidden: found.filter(isDismissed), similar: suggestionGroups(seeds, candidates) };
    } catch (error) {
      return sendMetadataFailure(reply, error);
    }
  });

  // Polled by Control: the monitored series whose missing episodes use many automatic searches.
  app.get("/api/v1/acquisition/backlog", async (request: Req, reply: any) => {
    if (!(await requireScopedAccess(request, reply, "acquisition.read"))) return;
    const capability = "dev.tantalar.capability.automation.series";
    if (!deps.container.hasProviders(capability)) return { series: [] };
    try {
      return await deps.container.resolve(capability).invoke("backlog", { minimum: LARGE_BACKLOG });
    } catch {
      return reply.code(503).send({ error: "The series backlog is not available now." });
    }
  });

  app.get("/api/v1/acquisition/wanted", async (request: Req, reply: any) => {
    if (!(await requireScopedAccess(request, reply, "acquisition.read"))) return;
    try {
      const [wanted, queue, managed, custom] = await Promise.all([listManagedWanted(deps.container, versionProfiles), jobs.list(), managedMediaIndex(), managedArtwork.versions()]);
      const jobByItemKey = new Map<string, DownloadJobRecord>();
      for (const job of queue) if (!job.removed) jobByItemKey.set(JSON.stringify([job.itemKey, job.versionId]), job);
      const movieVersions = await versionProfiles.presentations(wanted.flatMap(item =>
        item.kind === "movie" ? [{ itemKey: item.itemKey, versionId: item.versionId ?? "default" }] : []));
      const items = wanted.map((item) => {
        const record = jobByItemKey.get(JSON.stringify([item.itemKey, item.versionId ?? "default"]));
        const job = record && queueJobJson(record);
        const { media } = managedMediaFor(managed, custom, item.itemKey, item.query);
        const recovery = item.versionUnavailable ? null : !job
          ? { action: "search" as const, label: "Search releases" }
          : job.state === "paused"
            ? { action: "resume" as const, label: "Resume", jobId: job.jobId }
            : job.state === "failed" && !job.removeOnly
              ? { action: "retry" as const, label: "Retry", jobId: job.jobId }
              : job.state === "cancelled" || job.state === "failed"
                ? { action: "remove" as const, label: "Remove", jobId: job.jobId }
                : null;
        return {
          itemKey: item.itemKey,
          ...(item.kind === "movie" ? { versionId: item.versionId, ...movieVersions(item.itemKey, item.versionId ?? "default") } : {}),
          kind: item.kind,
          id: item.id,
          ...(item.episodeKey ? { episodeKey: item.episodeKey } : {}),
          title: item.query,
          state: job?.state ?? "missing",
          ...(item.versionUnavailable ? { versionUnavailable: true } : {}),
          failureDetail: item.versionUnavailable ? "Restore or deselect the unavailable version profile." : job?.failureReason ?? null,
          recovery,
          ...(job ? { source: job.source } : {}),
          ...(media ? { media } : {}),
        };
      });
      if (!request.query?.page) return { items };
      const fields = {
        title: (item: typeof items[number]) => item.media?.title ?? item.title,
        kind: (item: typeof items[number]) => item.kind,
        source: (item: typeof items[number]) => item.source,
        query: (item: typeof items[number]) => item.title,
        state: (item: typeof items[number]) => item.state,
        failureDetail: (item: typeof items[number]) => item.failureDetail,
      };
      const page = collectionPage(items, request.query, fields);
      return { items: page.items, total: page.total, facets: collectionFacets(items, { state: fields.state, kind: fields.kind, source: fields.source }) };
    } catch {
      return reply.code(503).send({ error: "Wanted ledger is unavailable." });
    }
  });

  const runManagedReleaseSearch = (kind: "movie" | "series", id: string, episodeKey?: string, query?: string, versionId = "default") =>
    searchManagedReleases(deps.container, decisions, kind, id, "interactive", episodeKey, deps.bus, query, undefined, qualitySettings, versionId, versionProfiles, jobs);

  app.get(
    "/api/v1/acquisition/managed/:kind/:id/releases",
    { schema: { params: ManagedMediaParams, querystring: ManagedReleaseQuery } },
    async (request: Req, reply: any) => {
      const actor = await requireScopedAccess(request, reply, "acquisition.read");
      if (!actor) return;
      const params = request.params as { kind: "movie" | "series"; id: string };
      const query = request.query as { episodeKey?: string; query?: string; versionId?: string };
      // One provider serves all configured indexers, so the search result cannot name a single one that failed.
      const failed: Array<{ correlationId?: string; indexerId: string; name: string; reason: string; message: string }> = [];
      const unsubscribe = deps.indexerSettings?.watchSearchFailures(({ code, ...failure }, correlationId) => {
        failed.push({ ...(correlationId ? { correlationId } : {}), ...failure, reason: code });
      });
      try {
        const result = await runManagedReleaseSearch(params.kind, params.id, query.episodeKey, query.query, query.versionId);
        const named = failed.filter((failure) => failure.correlationId === result.correlationId).map(({ correlationId: _, ...failure }) => failure);
        const assessments = new Map((result.verdict.assessments ?? []).map((assessment) => [assessment.guid, assessment]));
        const rank = new Map(result.verdict.rankedGuids.map((guid, index) => [guid, index]));
        const attempts = actor.isApiKey ? undefined : previousAttempts(await jobs.listForItem(result.context.itemKey));
        const attemptOf = ({ release }: (typeof result.candidates)[number]) => {
          const previousAttempt = attempts?.get(releaseSourceRef(release.downloadUrl));
          return previousAttempt ? { previousAttempt } : {};
        };
        const blockOf = ({ release }: (typeof result.candidates)[number]) => {
          const block = result.blocks.find(({ guid }) => guid === release.guid || guid === queueBlockKey(result.context.itemKey, releaseSourceRef(release.downloadUrl)));
          return block ? { blocked: { id: blockId(block.guid), reason: block.reason, since: block.createdAt } } : {};
        };
        return {
          item: { id: params.id, kind: params.kind, title: result.context.title, itemKey: result.context.itemKey, versionId: result.context.versionId, versionName: result.context.versionName },
          qualityTarget: releaseQualityTarget(result.context.profile),
          releases: result.candidates
            .map((candidate) => ({
              releaseId: releaseFingerprint(candidate),
              title: candidate.release.title,
              kind: candidate.release.kind,
              sizeBytes: candidate.release.sizeBytes,
              publishedAt: candidate.release.publishedAt,
              indexerId: candidate.release.indexerId,
              ...(candidate.release.seeders !== undefined ? { seeders: candidate.release.seeders } : {}),
              ...(candidate.release.language ? { language: candidate.release.language } : {}),
              quality: candidate.quality,
              ...releaseLabels(candidate.release.title),
              accepted: assessments.get(candidate.release.guid)?.accepted ?? false,
              overridable: isOverridable(result.context.profile, candidate, assessments.get(candidate.release.guid)),
              reasons: (assessments.get(candidate.release.guid)?.reasons ?? []).map((code) => ({
                code,
                message: humanReason(code, { quality: candidate.quality }),
              })),
              ...blockOf(candidate),
              ...attemptOf(candidate),
              rank: rank.get(candidate.release.guid) ?? null,
            }))
            .sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER)),
          failures: [...named, ...result.failures.filter((failure) => !named.length || failure.indexerId !== CONFIGURED_INDEXERS)],
        };
      } catch (error) {
        const statusCode = typeof (error as { statusCode?: unknown }).statusCode === "number"
          ? Number((error as { statusCode: number }).statusCode)
          : 503;
        return reply.code(statusCode).send({ error: statusCode < 500 ? (error as Error).message : "Release search is unavailable." });
      } finally {
        unsubscribe?.();
      }
    },
  );

  // Undo of "Block this release" in Downloads, for one release of one title.
  app.post(
    "/api/v1/acquisition/managed/:kind/:id/allow-release",
    { schema: { params: ManagedMediaParams, body: AllowReleaseBody } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const { kind, id } = request.params as { kind: "movie" | "series"; id: string };
      const body = request.body as { blockId: string };
      const block = (await decisions.activeBlocks()).find(entry => blockId(entry.guid) === body.blockId
        && (kind === "movie" ? entry.itemKey === id : entry.itemKey.startsWith(`${id}:`)));
      if (!block || !(await decisions.allowAgain(block))) {
        return reply.code(409).send({ error: "This release is not blocked any more. Search again." });
      }
      await audit(admin, "release.allowed", kind, id, { itemKey: block.itemKey, blockReason: block.reason });
      return { allowed: true };
    },
  );

  const autoSearchRunning = new Set<string>();
  app.post(
    "/api/v1/acquisition/managed/:kind/:id/auto-search",
    { schema: { params: ManagedMediaParams, body: AutoSearchBody } },
    async (request: Req, reply: any) => {
      const admin = await requireScopedAccess(request, reply, "acquisition.write");
      if (!admin) return;
      const params = request.params as { kind: "movie" | "series"; id: string };
      const body = (request.body ?? {}) as { episodeKey?: string; versionId?: string; refusedIndexers?: string[] };
      const refusedIndexers = new Set(body.refusedIndexers);
      const runKey = `${params.kind}:${params.id}`;
      // A second click while a search runs gets a clear answer instead of a second indexer round.
      if (autoSearchRunning.has(runKey)) return reply.code(409).send({ error: "An automatic search for this title is already running." });
      autoSearchRunning.add(runKey);
      try {
        const result = await autoSearchManaged(deps.container, decisions, jobs, deps.bus, qualitySettings, params.kind, params.id, body,
          { manual: true, progress: new PluginDocumentStore(deps.db), refusedIndexers });
        await audit(admin, "release.auto-search", params.kind, params.id, {
          ...(body.versionId ? { versionId: body.versionId } : {}),
          ...(body.episodeKey ? { episodeKey: body.episodeKey } : {}),
          ...(result.refused ? { refused: result.refused } : {}),
          grabbed: result.attempts.filter(attempt => attempt.outcome === "grabbed").length,
        });
        return refusedIndexers.size ? { ...result, refusedIndexers: [...refusedIndexers] } : result;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (/unknown (movie|series)|not found/i.test(message)) return reply.code(404).send({ error: "Managed item not found." });
        return reply.code(503).send({ error: "Automatic search is unavailable. Check Acquisition, then retry." });
      } finally {
        autoSearchRunning.delete(runKey);
      }
    },
  );

  app.post(
    "/api/v1/acquisition/managed/:kind/:id/grab",
    { schema: { params: ManagedMediaParams, body: GrabReleaseBody } },
    async (request: Req, reply: any) => {
      const admin = await requireScopedAccess(request, reply, "acquisition.write");
      if (!admin) return;
      const params = request.params as { kind: "movie" | "series"; id: string };
      const body = request.body as { releaseId: string; episodeKey?: string; query?: string; versionId?: string; overrideReasons?: string[] };
      const reasonsChanged = "The rejection reasons changed. Search again, then review them before you override.";
      try {
        const result = await runManagedReleaseSearch(params.kind, params.id, body.episodeKey, body.query, body.versionId);
        const chosen = result.candidates.find((candidate) =>
          releaseFingerprint(candidate) === body.releaseId,
        );
        if (!chosen) {
          return reply.code(409).send({ error: result.deferred
            ? "Tantalar could not finish this search. Check Indexers for the cause of each pause. Search again later."
            : "That release is no longer available. Search again." });
        }
        const assessment = result.verdict.assessments?.find((item) => item.guid === chosen.release.guid);
        if (!result.verdict.rankedGuids.includes(chosen.release.guid)
          && !isConfirmedOverride(result.context.profile, chosen, assessment, body.overrideReasons)) {
          const reasons = assessment?.reasons ?? ["no_qualifying_release"];
          await decisions.record({
            itemKey: result.context.itemKey,
            versionId: result.context.versionId,
            mode: "interactive",
            outcome: "rejected",
            guid: chosen.release.guid,
            title: chosen.release.title,
            reasons: reasons.map((reason) => humanReason(reason, { quality: chosen.quality })),
          });
          return reply.code(409).send({
            error: !body.overrideReasons ? "The release is rejected by the managed policy."
              : isOverridable(result.context.profile, chosen, assessment) ? reasonsChanged
              : "This rejection cannot be overridden. Search again, then choose another release.",
            blockedReason: reasons[0],
            blockedReasons: reasons,
          });
        }
        return await versionProfiles.exclusive(async () => {
          // Search runs outside the profile lock. Re-check the current assignment.
          const dispatched = await grabPipeline.decide({
            itemKey: result.context.itemKey,
            versionId: result.context.versionId,
            candidates: result.candidates,
            profile: result.context.profile,
            blacklistedGuids: result.blacklistedGuids,
            mode: "interactive",
            chosenGuid: chosen.release.guid,
            overrideReasons: body.overrideReasons,
            correlationId: result.correlationId,
            refreshContext: () => refreshManagedDispatchContext(deps.container, params.kind, params.id, body.episodeKey,
              body.versionId ?? "default", versionProfiles, qualitySettings, result.context.profile),
          });
          const chosenReasons = dispatched.verdict.assessments?.find((item) => item.guid === chosen.release.guid)?.reasons;
          await decisions.record({
            itemKey: result.context.itemKey,
            versionId: result.context.versionId,
            mode: "interactive",
            outcome: dispatched.grabbed ? "accepted" : "rejected",
            guid: chosen.release.guid,
            title: chosen.release.title,
            reasons: (dispatched.grabbed ? chosenReasons ?? dispatched.verdict.reasons : [dispatched.blockedReason ?? "dispatch_failed"])
              .map((reason) => {
                const message = humanReason(reason, { quality: chosen.quality });
                return dispatched.overriddenReasons ? message.replace(/^Rejected:/, "Manual override:") : message;
              }),
            overridden: Boolean(dispatched.overriddenReasons),
          });
          await audit(admin, "release.grabbed", params.kind, params.id, {
            releaseId: body.releaseId,
            versionId: result.context.versionId,
            indexerId: chosen.release.indexerId,
            grabbed: dispatched.grabbed,
            ...(dispatched.overriddenReasons ? { overriddenReasons: dispatched.overriddenReasons } : {}),
          });
          reply.code(dispatched.grabbed ? 202 : 409);
          return {
            grabbed: dispatched.grabbed,
            ...(dispatched.blockedReason ? { blockedReason: dispatched.blockedReason } : {}),
            ...(body.overrideReasons && dispatched.blockedReason === "no_qualifying_release" ? { error: reasonsChanged } : {}),
            ...(dispatched.download ? {
              download: {
                downloadId: dispatched.download.downloadId,
                itemKey: dispatched.download.itemKey,
                state: dispatched.download.state,
                progressPercent: dispatched.download.progressPercent,
                sizeBytes: dispatched.download.sizeBytes,
              },
            } : {}),
          };
        });
      } catch (error) {
        if (isDownloadClientError(error, "duplicate_release")) {
          return reply.code(409).send({ error: "Another version already holds this release.", blockedReason: "duplicate_release" });
        }
        const pause = grabPauseOf(error);
        if (pause) return reply.code(409).send({ error: pause.cause, blockedReason: "grab_limit", retryAt: pause.until });
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode && statusCode < 500) return reply.code(statusCode).send({ error: (error as Error).message });
        const message = error instanceof Error ? error.message : "";
        const reason = downloadAppMessage(error) ? downloadAppMessage(error)
          : /no download roots configured/i.test(message) ? "Configure a download directory in Acquisition before grabbing releases."
          : /internet torrent downloads are disabled/i.test(message) ? "Internet torrent downloads are disabled. Enable them in Acquisition → Torrent."
          : /kill switch|tunnel.*health/i.test(message) ? "The VPN dispatch check blocked this release. Check Acquisition → VPN."
          : /no servers|credentials|authentication/i.test(message) ? "Check the Usenet server credentials in Acquisition."
          : /Not enough free space for this release in /.test(message) ? message.slice(message.indexOf("Not enough free space for this release in "))
          : /free.space|quota|disk space/i.test(message) ? "The download directory has insufficient free space or the release exceeds its quota."
          : /Indexer release fetch failed/i.test(message) ? "The indexer could not provide the release file. Test the indexer connection, then retry."
          : /metadata size limit/i.test(message) ? "The indexer release file exceeds the download client's metadata size limit."
          : "Dispatch failed. Check the download client and indexer connection in Acquisition, then retry.";
        return reply.code(503).send({ error: reason });
      }
    },
  );

  const usenetEngine = () => deps.container.resolveProvider(
    "dev.tantalar.capability.usenet.engine",
    "dev.tantalar.plugin.usenet-native",
  );
  const torrentEngine = () => deps.container.resolveProvider(
    "dev.tantalar.capability.torrent.engine",
    "dev.tantalar.plugin.torrent-native",
  );
  const vpnManager = () => deps.container.resolveProvider(
    "dev.tantalar.capability.vpn-binding",
    "dev.tantalar.plugin.vpn-manager",
  );

  const playbackSessions = async (activeOnly: boolean) => {
    const snapshot = await serving().invoke("playback-sessions", {}) as { sessions: Array<Record<string, unknown>> };
    const sessions = activeOnly ? snapshot.sessions.filter(session => session.state !== "ended") : snapshot.sessions;
    const userIds = [...new Set(sessions.map((session) => String(session.userId ?? "")).filter(Boolean))];
    const users = userIds.length === 0
      ? []
      : await db.selectFrom("users").select(["id", "username"]).where("id", "in", userIds).execute();
    const usernames = new Map(users.map((user) => [user.id, user.username]));
    return sessions.map((session) => ({
      ...session,
      viewer: usernames.get(String(session.userId ?? "")) ?? "Unknown viewer",
      userId: undefined,
    }));
  };
  app.get("/api/v1/playback", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    try {
      if (request.query?.sessionsOnly === "true") return { sessions: await playbackSessions(true) };
      const [{ policy, hardwareEncoder }, sessions, probe, volume] = await Promise.all([
        serving().invoke("playback-policy", {}) as Promise<{ policy: PlaybackPolicy; hardwareEncoder: string | null }>,
        playbackSessions(false),
        polledFfmpegProbe(),
        statfs(deps.dataDir).catch(() => null),
      ]);
      return {
        policy,
        gpu: { hardwareEncoder: hardwareEncoder ?? null, devices: deps.gpus?.snapshot() ?? [] },
        sessions,
        probe,
        storage: volume ? {
          contained: true,
          freeBytes: volume.bavail * volume.bsize,
          totalBytes: volume.blocks * volume.bsize,
        } : { contained: true, freeBytes: null, totalBytes: null },
      };
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
  });

  app.put(
    "/api/v1/playback/policy",
    { schema: { body: PlaybackPolicyBody } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const body = request.body as PlaybackPolicy;
      const probe = await probeFfmpeg();
      if (!probe.available) {
        const reason = probe.status === "missing"
          ? "FFmpeg was not found at the configured command"
          : probe.status === "not-executable"
            ? "The configured FFmpeg command cannot be run by the Tantalar service account"
            : "The FFmpeg check did not complete";
        return reply.code(503).send({ error: `${reason}. Playback policy was not applied.`, ffmpegStatus: probe.status });
      }
      if (!["auto", "software"].includes(body.hardwareAcceleration)
        && !probe.hardwareAcceleration.includes(body.hardwareAcceleration)) {
        return reply.code(400).send({ error: `hardware acceleration ${body.hardwareAcceleration} is not supported by this FFmpeg build` });
      }
      const volume = await statfs(deps.dataDir).catch(() => null);
      if (!volume || volume.bavail * volume.bsize < 256 * 1024 * 1024) {
        return reply.code(409).send({ error: "The Tantalar data volume has less than 256 MB free for transcode output" });
      }
      try {
        const result = await serving().invoke("set-playback-policy", body as unknown as Record<string, unknown>);
        await audit(admin, "playback.policy.updated", "playback-policy", "global", {
          preferDirectPlay: body.preferDirectPlay,
          maxConcurrentTranscodes: body.maxConcurrentTranscodes,
          hardwareAcceleration: body.hardwareAcceleration,
        });
        return result;
      } catch (err) {
        return reply.code(Number((err as { statusCode?: number }).statusCode ?? 400)).send({ error: (err as Error).message });
      }
    },
  );

  app.post(
    "/api/v1/playback/preview",
    { schema: { body: PlaybackPreviewBody } },
    async (request: Req, reply: any) => {
      if (!(await requireAdmin(request, reply))) return;
      const body = request.body as { fileId: string; network?: "local" | "remote"; capabilities: BrowserCapabilities };
      try {
        return await serving().invoke("preview-decision", {
          fileId: body.fileId,
          network: body.network ?? "local",
          capabilities: body.capabilities,
        });
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  const stopPlayback = (transcodeOnly: boolean) => async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const sessionId = String((request.params as { sessionId?: string } | undefined)?.sessionId ?? "");
    try {
      const result = await serving().invoke("close-session", {
        sessionId,
        reason: transcodeOnly ? "admin_stop_transcode" : "admin_stop_session",
      });
      await audit(
        admin,
        transcodeOnly ? "playback.transcode.stopped" : "playback.session.stopped",
        "playback-session",
        sessionId,
      );
      return result;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  };

  app.post("/api/v1/playback/sessions/:sessionId/stop", stopPlayback(false));
  app.post("/api/v1/playback/sessions/:sessionId/stop-transcode", stopPlayback(true));

  const usenetSecretOwner = "dev.tantalar.plugin.usenet-native";
  const prepareUsenetServers = async (value: unknown, test?: { readonly ref: string; written: boolean }) => {
    if (!Array.isArray(value)) throw httpError("servers must be an array", 400);
    const current = await usenetEngine().invoke("configuration-status", {}) as { servers?: Array<{ id?: unknown }> };
    const existingIds = new Set((current.servers ?? []).map((server) => String(server.id ?? "")).filter(Boolean));
    const rollbacks: Array<() => Promise<void>> = [];
    // Check each server before the first write, so a refused save changes no password.
    const writes: Array<() => Promise<unknown>> = [];
    const servers = [] as Record<string, unknown>[];
    for (const serverValue of value) {
      if (!serverValue || typeof serverValue !== "object" || Array.isArray(serverValue)) throw httpError("server must be an object", 400);
      const raw = serverValue as Record<string, unknown>;
      const id = String(raw.id ?? "").trim();
      if (!id) throw httpError("server.id is required", 400);
      const password = typeof raw.password === "string" ? raw.password : "";
      const confirmPassword = typeof raw.confirmPassword === "string" ? raw.confirmPassword : "";
      const passwordEnv = typeof raw.passwordEnv === "string" ? raw.passwordEnv.trim() : "";
      const removePassword = raw.removePassword === true;
      if (password && password !== confirmPassword) throw httpError("Password confirmation does not match.", 400);
      if ([Boolean(password), Boolean(passwordEnv), removePassword].filter(Boolean).length > 1) {
        throw httpError("Choose one password source.", 400);
      }
      const ref = test?.ref ?? `usenet:${id}`;
      const { password: _password, confirmPassword: _confirm, removePassword: _remove, hasPassword: _has, passwordSource: _source, ...fields } = raw;
      // A test never takes a caller reference: it uses the saved credential or its own temporary one.
      const { passwordRef: _callerRef, ...testFields } = fields;
      const safe = test ? testFields : fields;
      if (password && test) {
        if (!deps.secrets) throw httpError("The server secret store is unavailable.", 503);
        test.written = true;
        await deps.secrets.set(usenetSecretOwner, ref, password);
        servers.push({ ...safe, passwordRef: ref });
      } else if (removePassword && test) {
        throw httpError("Save the server to remove its password.", 400);
      } else if (password) {
        if (!deps.secrets) throw httpError("The server secret store is unavailable.", 503);
        const previous = await deps.secrets.get(usenetSecretOwner, ref);
        writes.push(() => deps.secrets!.set(usenetSecretOwner, ref, password));
        rollbacks.push(() => previous === null
          ? deps.secrets!.delete(usenetSecretOwner, ref).then(() => undefined)
          : deps.secrets!.set(usenetSecretOwner, ref, previous));
        servers.push({ ...safe, passwordRef: ref });
      } else if (removePassword) {
        if (!deps.secrets) throw httpError("The server secret store is unavailable.", 503);
        const previous = await deps.secrets.get(usenetSecretOwner, ref);
        writes.push(() => deps.secrets!.delete(usenetSecretOwner, ref));
        if (previous !== null) rollbacks.push(() => deps.secrets!.set(usenetSecretOwner, ref, previous));
        servers.push(safe);
      } else if (passwordEnv) {
        servers.push({ ...safe, passwordEnv });
      } else if (existingIds.has(id)) {
        servers.push(safe);
      } else {
        throw httpError("Password or deployment secret reference is required.", 400);
      }
    }
    try { for (const write of writes) await write(); }
    catch (error) {
      await Promise.allSettled(rollbacks.reverse().map((rollback) => rollback()));
      throw error;
    }
    return { servers, rollbacks, existingIds };
  };

  app.get("/api/v1/acquisition/usenet", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    try {
      return await usenetEngine().invoke("configuration-status", {});
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
  });

  app.put("/api/v1/acquisition/usenet", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as { servers?: unknown };
    let prepared: Awaited<ReturnType<typeof prepareUsenetServers>> | null = null;
    try {
      prepared = await prepareUsenetServers(body.servers);
      const result = await usenetEngine().invoke("configure", { servers: prepared.servers });
      if (deps.secrets) {
        const keptIds = new Set(prepared.servers.map((server) => String(server.id ?? "")));
        for (const id of prepared.existingIds) {
          const server = prepared.servers.find((value) => value.id === id);
          if (!keptIds.has(id) || typeof server?.passwordEnv === "string") {
            await deps.secrets.delete(usenetSecretOwner, `usenet:${id}`);
          }
        }
      }
      await audit(admin, "acquisition.usenet.configured", "plugin", "dev.tantalar.plugin.usenet-native", {
        serverCount: Array.isArray(body.servers) ? body.servers.length : 0,
      });
      return result;
    } catch (err) {
      if (prepared) await Promise.allSettled(prepared.rollbacks.reverse().map((rollback) => rollback()));
      const status = typeof (err as { statusCode?: unknown }).statusCode === "number" ? Number((err as { statusCode: number }).statusCode) : 400;
      return reply.code(status).send({ error: (err as Error).message });
    }
  });

  app.post("/api/v1/acquisition/usenet/test", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as { server?: unknown };
    const test = { ref: `usenet:test-${randomUUID()}`, written: false };
    let result: unknown;
    let failure: Error | null = null;
    let cleanupFailed = false;
    try {
      const prepared = await prepareUsenetServers([body.server], test);
      result = await usenetEngine().invoke("test-server", { server: prepared.servers[0] });
      const server = body.server && typeof body.server === "object" ? body.server as Record<string, unknown> : {};
      await audit(admin, "acquisition.usenet.server.tested", "plugin", "dev.tantalar.plugin.usenet-native", {
        serverId: String(server["id"] ?? "unknown").slice(0, 80),
      });
    } catch (err) {
      failure = err as Error;
    } finally {
      // Remove the temporary credential before the reply, only when this test tried to write it.
      if (test.written) cleanupFailed = !(await deps.secrets!.delete(usenetSecretOwner, test.ref).then(() => true, () => false));
    }
    if (cleanupFailed) return reply.code(500).send({ error: "The temporary test password could not be removed. Check the server secret store." });
    if (failure) return reply.code(502).send({ error: failure.message });
    return result;
  });

  const torrentVpnSummary = async () => {
    if (!deps.container.hasProviders("dev.tantalar.capability.vpn-binding")) {
      return { protected: false, allowDispatch: true, health: null, profileId: null };
    }
    try {
      const vpn = deps.container.resolve("dev.tantalar.capability.vpn-binding");
      const check = await vpn.invoke("pre-dispatch-check", {
        clientId: "dev.tantalar.plugin.torrent-native",
      }) as { allowDispatch?: boolean; health?: string | null; profileId?: string | null };
      const profileId = typeof check?.profileId === "string" && check.profileId.length > 0 ? check.profileId : null;
      return {
        protected: profileId !== null,
        allowDispatch: check?.allowDispatch === true,
        health: typeof check?.health === "string" ? check.health : null,
        profileId,
      };
    } catch {
      return { protected: true, allowDispatch: false, health: "down", profileId: null };
    }
  };

  app.get("/api/v1/acquisition/torrent", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    try {
      const [status, vpn] = await Promise.all([
        torrentEngine().invoke("runtime-status", {}) as Promise<Record<string, unknown>>,
        torrentVpnSummary(),
      ]);
      return { ...status, vpn };
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
  });

  app.put("/api/v1/acquisition/torrent", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as {
      downloadRoots?: unknown;
      internetDownloadsEnabled?: unknown;
      trackerMode?: unknown;
    };
    const payload: Record<string, unknown> = {};
    if (body.downloadRoots !== undefined) payload.downloadRoots = body.downloadRoots;
    if (body.internetDownloadsEnabled !== undefined) payload.internetDownloadsEnabled = body.internetDownloadsEnabled;
    if (body.trackerMode !== undefined) payload.trackerMode = body.trackerMode;
    try {
      const [result, vpn] = await Promise.all([
        torrentEngine().invoke("configure", payload) as Promise<Record<string, unknown>>,
        torrentVpnSummary(),
      ]);
      if (deps.downloadDisk?.kind === "torrent" && Array.isArray(result.downloadRoots)) {
        deps.downloadDisk.root = firstDownloadRoot(result.downloadRoots);
      }
      await audit(admin, "acquisition.torrent.configured", "plugin", "dev.tantalar.plugin.torrent-native", {
        ...(Array.isArray(body.downloadRoots) ? { rootCount: body.downloadRoots.length } : {}),
        ...(typeof result.trackerMode === "string" ? { trackerMode: result.trackerMode } : {}),
      });
      return { ...result, vpn };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.get("/api/v1/acquisition/vpn", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    try {
      return await vpnManager().invoke("status", {});
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
  });

  registerVpnProfilePreviewRoute(app, { requireAdmin, audit, ...(deps.vpnProfilePreview ? { preview: deps.vpnProfilePreview } : {}) });

  app.post("/api/v1/acquisition/vpn/preflight", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    try {
      const result = await vpnManager().invoke("preflight", {});
      await audit(admin, "acquisition.vpn.preflight", "plugin", "dev.tantalar.plugin.vpn-manager");
      return result;
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
  });

  app.put("/api/v1/acquisition/vpn", { bodyLimit: 70_000 }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await vpnManager().invoke("configure", { clientIds: body.clientIds, configText: body.configText });
      await audit(admin, "acquisition.vpn.configured", "plugin", "dev.tantalar.plugin.vpn-manager");
      return result;
    } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });

  app.post("/api/v1/acquisition/vpn/protect", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await vpnManager().invoke("protect", { clientId: body.clientId });
      await audit(admin, "acquisition.vpn.protected", "plugin", "dev.tantalar.plugin.vpn-manager");
      return result;
    } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });

  app.post("/api/v1/acquisition/vpn/disconnect", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await vpnManager().invoke("disconnect", { clientId: body.clientId, confirmDirect: body.confirmDirect });
      await audit(admin, "acquisition.vpn.disconnected", "plugin", "dev.tantalar.plugin.vpn-manager");
      return result;
    } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });

  app.post("/api/v1/acquisition/vpn/reconnect", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    try {
      const result = await vpnManager().invoke("reconnect", { clientId: (request.body as Record<string, unknown> | undefined)?.clientId });
      await audit(admin, "acquisition.vpn.reconnected", "plugin", "dev.tantalar.plugin.vpn-manager");
      return result;
    } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });

  registerDownloadSettingsRoutes(app, { container: deps.container, requireAdmin, audit });
  if (deps.downloadApps) registerDownloadAppRoutes(app, { apps: deps.downloadApps, requireAdmin, audit });

  // Aggregate speed of reporting clients, independent of queue filters and pages. Memory only.
  // `samples` holds the last 5 minutes, or only the samples after `since`, so a page that
  // stopped its polls can fill its chart. `now` is the server clock for those times.
  app.get("/api/v1/downloads/speed", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const since = (request.query as { since?: string } | undefined)?.since;
    const from = since === undefined ? 0 : Date.parse(since);
    if (!Number.isFinite(from)) return reply.code(400).send({ error: "since must be a date and time" });
    const downloadDisk = await readDownloadDisk(deps.downloadDisk ?? null);
    return {
      ...(deps.downloadUsage?.speed() ?? { bytesPerSecond: null, sampledAt: null }), downloadDisk,
      now: new Date().toISOString(), samples: deps.downloadUsage?.recent(from) ?? [],
    };
  });

  app.get("/api/v1/downloads/usage", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const days = Number((request.query as { days?: string } | undefined)?.days ?? 14);
    if (!Number.isInteger(days) || days < 1 || days > 400) return reply.code(400).send({ error: "days must be an integer from 1 to 400" });
    return deps.downloadUsage ? deps.downloadUsage.history(days) : { today: null, timeZone: null, days: [], providers: [], totalBytes: 0 };
  });

  // The header polls while Control is open. Do not load history or ask both
  // media managers for the entire catalogue on every poll.
  app.get("/api/v1/queue/active", async (request: Req, reply: any) => {
    const admin = await requireQueueAccess(request, reply, "queue.read");
    if (!admin) return;
    const rows = await db.selectFrom("download_jobs")
      .select(["jobId", "title", "progressPercent", "receivedBytes", "sizeBytes", "etaAt"])
      .select(eb => eb.fn.countAll<number>().over().as("total"))
      .where("removed", "=", 0).where("state", "=", "downloading")
      .orderBy("progressPercent", "desc").orderBy("jobId").limit(5).execute();
    // Failed downloads and imports stay in the queue until a retry or a removal, and a space wait
    // until space is free. Each one is an open issue. The other unresolved jobs wait for their import.
    const unresolved = (await jobs.listUnresolved()).filter(job => job.state !== "completed" || !notImportedNote(job.warnings));
    const waiting = unresolved.filter(job => job.state === "completed" && !importFailure(job));
    const acknowledged = await acknowledgedIssues(db, admin.userId);
    const issues = unresolved.filter(job => !waiting.includes(job)).map(job => downloadIssue(job, acknowledged));
    // The counts leave out acknowledged issues. A new failure has a new issue ID, so it counts again.
    const count = (status: string) => issues.filter(issue => issue.status === status && !issue.acknowledged).length;
    return {
      total: Number(rows[0]?.total ?? 0),
      failed: count(DOWNLOAD_ISSUE.failed),
      spaceWait: count(DOWNLOAD_ISSUE.space),
      issues: listIssues(issues),
      jobs: rows.map(({ total, receivedBytes, sizeBytes, ...job }) => {
        return { ...job, receivedBytes: Number(receivedBytes), sizeBytes: Number(sizeBytes), ...queueOwners.activities.get(job.jobId) };
      }),
      imports: {
        total: waiting.length,
        failed: count(DOWNLOAD_ISSUE.import),
        jobs: waiting.slice(0, 5).map(({ jobId, title }) => {
          const progress = deps.supervisor.getImportProgress(jobId);
          return progress
            ? { jobId, title, status: "importing" as const, importProgress: { phase: progress.phase, bytes: progress.bytes, totalBytes: progress.totalBytes, bytesPerSecond: progress.bytesPerSecond } }
            : { jobId, title, status: "awaiting_import" as const };
        }),
      },
    };
  });

  app.get("/api/v1/queue", async (request: Req, reply: any) => {
    if (!(await requireQueueAccess(request, reply, "queue.read"))) return;
    const view = request.query?.["view"];
    const includeHistory = view === "history" || (view !== "live" && (request.query?.["includeHistory"] === "1" || request.query?.["includeHistory"] === "true"));
    const jobId = request.query?.["jobId"];
    const records = (await jobs.list({ includeHistory })).filter(job => typeof jobId !== "string" || job.jobId === jobId);
    const [managed, custom, places] = await Promise.all([managedMediaForKeys(records.map(job => job.itemKey)), managedArtwork.versions(), queuePlaces(deps.container, records)]);
    const enriched = records.map(job => {
      const { match, media } = managedMediaFor(managed, custom, job.itemKey, job.title);
      const base = queueJobJson(job);
      // Only an unfinished import can have live progress; a stale entry never relabels finished work.
      const progress = base.status === "awaiting_import" || importFailure(job) ? deps.supervisor.getImportProgress(job.jobId) : undefined;
      const importProgress = progress && {
        phase: progress.phase, bytes: progress.bytes, totalBytes: progress.totalBytes, bytesPerSecond: progress.bytesPerSecond,
      };
      // The provider's own work on an active job: verification, repair, extraction or a space wait.
      const { activity, articles, availability } = !job.removed && (base.state === "queued" || base.state === "downloading") ? queueOwners.activities.get(job.jobId) : {};
      // Search opens the managed release search for this title, episode and version. It never grabs.
      const episode = /:(S\d+E\d+)$/i.exec(job.itemKey);
      const search = match && (match.kind !== "movie" || wantedVersionProfileIds(match.item).includes(job.versionId)) ? {
        kind: match.kind,
        id: episode ? job.itemKey.slice(0, episode.index) : job.itemKey,
        ...(episode ? { episodeKey: episode[1]! } : {}),
        ...(match.kind === "movie" ? { versionId: job.versionId } : {}),
      } : undefined;
      const queue = places.get(job.jobId)?.queue;
      return { ...base, ...(queue ? { queue } : {}), ...(search ? { search } : {}), ...(activity ? { activity } : {}), ...(articles ? { articles } : {}), ...(availability ? { availability } : {}), ...(importProgress ? { status: "importing", importProgress } : {}), ...(media ? { media } : {}) };
    }).filter(job => {
      // Older clients and direct record links keep the combined collection.
      if (view !== "live" && view !== "history") return true;
      const finished = job.removed || job.state === "failed" || job.state === "cancelled"
        || (job.state === "completed" && job.status !== "awaiting_import" && job.status !== "importing");
      return view === "history" ? finished : !finished;
    });
    // Each row needs up to two badge queries, so only the returned rows get them.
    const withVersion = async (job: typeof enriched[number]) => {
      const match = managed.get(managedMediaId(job.itemKey));
      return { ...job, ...(match?.kind === "movie" ? await versionProfiles.presentation(job.itemKey, job.versionId, wantedVersionProfileIds(match.item)) : job.versionId !== "default" ? await versionProfiles.presentation(job.itemKey, job.versionId) : {}) };
    };
    if (!request.query?.page) return { jobs: await Promise.all(enriched.map(withVersion)) };
    const fields = {
      title: (job: typeof enriched[number]) => job.media?.title ?? job.title,
      release: (job: typeof enriched[number]) => job.title,
      state: (job: typeof enriched[number]) => job.spaceWait ? "waiting" : job.activity?.phase ?? job.status,
      source: (job: typeof enriched[number]) => job.source,
      progressPercent: (job: typeof enriched[number]) => job.progressPercent,
      retryCount: (job: typeof enriched[number]) => job.retryCount,
      priority: (job: typeof enriched[number]) => job.priority,
      updatedAt: (job: typeof enriched[number]) => Date.parse(job.updatedAt),
      queueOrder: (job: typeof enriched[number]) => places.get(job.jobId)?.rank ?? Number.MAX_SAFE_INTEGER,
      failure: (job: typeof enriched[number]) => job.failureReason ?? job.spaceWait,
      handoff: (job: typeof enriched[number]) => job.importHandoffPath,
      videoCodec: (job: typeof enriched[number]) => job.videoCodec,
      bluRayRemux: (job: typeof enriched[number]) => job.bluRayRemux,
    };
    const query = includeHistory && !request.query.sort ? { ...request.query, sort: "updatedAt", desc: "true" } : request.query;
    const page = collectionPage(enriched, query, fields, { filterOnly: ["videoCodec", "bluRayRemux", "queueOrder", "updatedAt"] });
    return { jobs: await Promise.all(page.items.map(withVersion)), total: page.total, facets: collectionFacets(enriched, { state: fields.state, source: fields.source, videoCodec: fields.videoCodec, bluRayRemux: fields.bluRayRemux }) };
  });

  app.post("/api/v1/queue", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as { kind?: unknown; title?: unknown; sourceUrl?: unknown };
    const fingerprint = createHash("sha256").update(String(body.sourceUrl ?? "")).digest("hex");
    const correlationId = uuidv7();
    let download;
    try {
      download = validateDownloadRequest({
        itemKey: `manual:${fingerprint}`,
        title: body.title,
        kind: body.kind === "usenet" ? "nzb" : body.kind,
        sourceUrl: body.sourceUrl,
        correlationId,
      });
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const source = download.kind === "nzb" ? "usenet" : "torrent";
    const existing = await jobs.findActive(download.itemKey, source);
    if (existing && importFailure(existing)) return reply.code(409).send({ error: heldDownload(existing, download.sourceUrl) });
    if (existing && !isReplaceable(existing)) return reply.code(200).send({ job: queueJobJson(existing), created: false });
    let provider;
    let providerId: string;
    try {
      provider = await downloadClientFor(deps.container, download.kind);
      providerId = provider.pluginId;
      if (!clientsOf(download.kind).includes(providerId)) throw new Error(`The ${download.kind === "nzb" ? "Usenet" : "torrent"} downloader is not running.`);
      if (deps.container.hasProviders("dev.tantalar.capability.vpn-binding")) {
        const vpn = deps.container.resolve("dev.tantalar.capability.vpn-binding");
        const gate = await vpn.invoke("pre-dispatch-check", { clientId: providerId }) as { allowDispatch?: boolean; health?: string };
        await deps.bus.publish({
          type: EventTypes.DispatchGateChecked,
          producer: "core",
          correlationId,
          payload: { clientId: providerId, health: gate.health ?? "down", allowed: gate.allowDispatch === true },
        });
        if (!gate.allowDispatch) {
          return reply.code(409).send({ error: `VPN binding blocks dispatch (${String(gate.health ?? "down")})` });
        }
      } else {
        await deps.bus.publish({
          type: EventTypes.DispatchGateChecked,
          producer: "core",
          correlationId,
          payload: { clientId: providerId, health: "not_configured", allowed: true },
        });
      }
    } catch (err) {
      return reply.code(503).send({ error: downloadAppMessage(err) ?? (err as Error).message });
    }
    let status: DownloadStatus;
    let droppedJobId: string | undefined;
    try {
      ({ status, droppedJobId } = await addToClient(deps.container, provider, download, jobs));
      await deps.bus.publish({
        type: EventTypes.ClientDispatch,
        producer: "core",
        correlationId,
        payload: { itemKey: download.itemKey, clientId: providerId, downloadId: status.downloadId },
      });
    } catch (err) {
      const pause = grabPauseOf(err);
      if (pause) return reply.code(409).send({ error: pause.cause, retryAt: pause.until });
      const message = err instanceof Error ? err.message : "";
      const app = downloadAppMessage(err);
      if (app) return reply.code(502).send({ error: app });
      if (/internet torrent downloads are disabled/i.test(message)) {
        return reply.code(409).send({ error: "Internet torrent downloads are disabled. Enable them in Acquisition → Torrent." });
      }
      const fetchStatus = /Indexer release fetch failed \(HTTP (\d{3})\)/i.exec(message);
      if (fetchStatus) {
        const httpCode = Number(fetchStatus[1]);
        if (httpCode === 404 || httpCode === 410) {
          return reply.code(404).send({
            error: `The release link returned HTTP ${httpCode} (${httpCode === 404 ? "Not Found" : "Gone"}). Check the URL or choose another release.`,
          });
        }
        if (httpCode === 401 || httpCode === 403) {
          return reply.code(502).send({
            error: `The release server denied access (HTTP ${httpCode}). Check your credentials or API key.`,
          });
        }
        if (httpCode === 429) {
          return reply.code(429).send({
            error: "The release server rate-limited the download (HTTP 429). Try again later.",
          });
        }
        return reply.code(502).send({
          error: `Could not download the release file (HTTP ${httpCode}).`,
        });
      }
      if (/Indexer release fetch failed/i.test(message)) {
        return reply.code(502).send({ error: "Could not download the release file. Check the link and network connection, then try again." });
      }
      if (/nzb contains no files|has no segments|invalid segment|malformed nzb|not a valid nzb/i.test(message)) {
        return reply.code(422).send({ error: "The downloaded file is not a valid NZB release." });
      }
      if (/no usenet servers configured|no news servers configured|news server.*not configured/i.test(message)) {
        return reply.code(409).send({ error: "No Usenet news server is configured. Add one in Acquisition → Usenet." });
      }
      if (/insufficient.*space|not enough.*space|disk full/i.test(message)) {
        return reply.code(507).send({ error: "Not enough free disk space in the download folder." });
      }
      if (/sourceUrl must be an absolute \.nzb path/i.test(message)) {
        return reply.code(400).send({ error: "Provide a valid NZB URL or absolute .nzb file path." });
      }
      if (/usenet-native accepts NZB releases only|torrent-native accepts torrent releases only/i.test(message)) {
        return reply.code(400).send({ error: "The selected download client does not accept this release type." });
      }
      return reply.code(502).send({ error: "Download provider rejected the job." });
    }
    let createdRecordId: string | null = null;
    let record: DownloadJobRecord;
    let created: boolean;
    let replaced: DownloadJobRecord | undefined;
    try {
      ({ record, created, replaced } = await jobs.create({
        itemKey: download.itemKey,
        versionId: "default",
        title: download.title,
        source,
        providerPluginId: providerId,
        providerJobId: status.downloadId,
        sourceRef: `sha256:${fingerprint}`,
        sizeBytes: status.sizeBytes,
        correlationId,
      }));
      if (!created) {
        if (record.providerJobId !== status.downloadId) {
          await provider.invoke("remove", { downloadId: status.downloadId, keepFiles: true }).catch(() => undefined);
        }
        return reply.code(200).send({ job: queueJobJson(record), created: false });
      }
      createdRecordId = record.jobId;
    } catch {
      const existingProvider = await jobs.findByProvider(providerId, status.downloadId).catch(() => null);
      if (!existingProvider) {
        await provider.invoke("remove", { downloadId: status.downloadId, keepFiles: true }).catch(() => undefined);
      }
      return reply.code(500).send({ error: "Could not persist the accepted download job." });
    }
    let next: DownloadJobRecord;
    try {
      next = await jobs.updateProgress(record.jobId, {
        state: status.state,
        progressPercent: status.progressPercent,
        sizeBytes: status.sizeBytes,
      });
    } catch {
      if (createdRecordId) await jobs.remove(createdRecordId).catch(() => undefined);
      await provider.invoke("remove", { downloadId: status.downloadId, keepFiles: true }).catch(() => undefined);
      return reply.code(500).send({ error: "Could not persist the accepted download job." });
    }
    if (replaced && replaced.jobId !== droppedJobId) await dropReplaced(deps.container, replaced);
    await audit(admin, "queue.job.created", "download_job", next.jobId, { source, providerPluginId: providerId });
    return reply.code(created ? 201 : 200).send({ job: queueJobJson(next), created });
  });

  app.get("/api/v1/queue/:jobId/files", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    try {
      const job = await jobs.getOrThrow(String(request.params && ((request.params as Record<string, string>)["jobId"] ?? "")));
      return {
        jobId: job.jobId,
        sourceRefPresent: job.sourceRef.length > 0,
        importHandoffPath: job.importHandoffPath,
      };
    } catch {
      return reply.code(404).send({ error: "unknown job" });
    }
  });

  /** Every action targets the job's OWN engine via its stored provider id. */
  app.post("/api/v1/queue/:jobId/actions", async (request: Req, reply: any) => {
    const admin = await requireQueueAccess(request, reply, "queue.write");
    if (!admin) return;
    const jobId = String(request.params && ((request.params as Record<string, string>)["jobId"] ?? ""));
    const body = (request.body ?? {}) as QueueActionBody;
    // Own the job for the whole action: the sync pass and a background import
    // cannot write it meanwhile, and the record read below stays current.
    const release = await queueOwners.claimForControl(jobId);
    if (!release) {
      return reply.code(409).send({ error: "The import is still running. Wait for it to finish before changing the download." });
    }
    try {
      return await queueAction(admin, jobId, body, reply);
    } finally {
      release();
    }
  });

  type QueueActionBody = { action?: string; deleteDataFiles?: boolean; priority?: number; expectedState?: string; blockRelease?: boolean; step?: unknown; before?: unknown; after?: unknown; seen?: unknown };
  async function queueAction(admin: { userId: string; username: string; isApiKey?: boolean }, jobId: string, body: QueueActionBody, reply: any) {
    if (admin.isApiKey && body.action === "remove" && body.deleteDataFiles === true) {
      return reply.code(403).send({ error: "API keys cannot delete downloaded data files." });
    }
    let record;
    try {
      record = await jobs.get(jobId);
    } catch {
      return reply.code(400).send({ error: "invalid request" });
    }
    if (!record) return reply.code(404).send({ error: "unknown job" });
    if (record.removed) return reply.code(409).send({ error: "This download was removed. Its history is read-only." });
    // Quick cancel and bulk actions act on what the list showed. A download
    // whose state changed since then is left alone.
    const visibleState = queueJobJson(record).state;
    if (body.expectedState !== undefined && visibleState !== body.expectedState) {
      return reply.code(409).send({ error: body.expectedState === "downloading"
        ? "This download is no longer downloading. Open Downloads to see its state."
        : `This download changed to ${visibleState} after you selected it. Nothing was changed.` });
    }
    // Blocking is opt-in and exact. It needs the state the user saw, so a job that changed is left alone.
    const blocksRelease = body.action === "remove" && body.blockRelease === true;
    if (blocksRelease) {
      if (body.expectedState === undefined) {
        return reply.code(400).send({ error: "Blocking a release needs the download state you saw. Nothing was changed." });
      }
      if (!queueJobJson(record).releaseBlockable) {
        return reply.code(409).send({ error: "This download has no release that can be blocked. Remove it without blocking. Nothing was changed." });
      }
    }
    if ((body.action === "retry" || body.action === "remove") && deps.supervisor.isImportRunning(jobId)) {
      return reply.code(409).send({ error: "The import is still running. Wait for it to finish before retrying or removing the download." });
    }
    if (!record.providerJobId) {
      return reply.code(409).send({ error: "This legacy job has no provider identity and cannot be controlled." });
    }
    if (body.action === "move") {
      const { reply: answer, status } = await moveQueuedDownload(deps.container, await jobs.list(), record, body);
      if (status === 200) await audit(admin, "queue.job.move", "download_job", jobId, {});
      return reply.code(status).send(answer);
    }
    let owner;
    try {
      owner = deps.container.resolveProvider("dev.tantalar.capability.download-client", record.providerPluginId);
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
    const ownerPayload = { downloadId: record.providerJobId };
    const requireNetworkAllowed = async (): Promise<{ status: 409 | 503; error: string } | null> => {
      if (!deps.container.hasProviders("dev.tantalar.capability.vpn-binding")) return null;
      try {
        const vpn = deps.container.resolve("dev.tantalar.capability.vpn-binding");
        const gate = await vpn.invoke("pre-dispatch-check", { clientId: record.providerPluginId }) as { allowDispatch?: boolean; health?: string };
        return gate.allowDispatch ? null : { status: 409, error: `VPN binding blocks network activity (${String(gate.health ?? "down")})` };
      } catch (err) {
        return { status: 503, error: `VPN binding check unavailable: ${(err as Error).message}` };
      }
    };

    try {
      switch (body.action) {
      case "pause":
        if (record.state !== "downloading" && !currentSpaceWait(record)) return reply.code(409).send({ error: `cannot pause a ${record.state} job` });
        await owner.invoke("pause", ownerPayload);
        queueOwners.eta.clear(jobId);
        await jobs.updateProgress(jobId, { state: "paused", spaceWait: null });
        break;
      case "resume":
        if (record.state !== "paused") return reply.code(409).send({ error: `cannot resume a ${record.state} job` });
        {
          const blocked = await requireNetworkAllowed();
          if (blocked) return reply.code(blocked.status).send({ error: blocked.error });
        }
        await owner.invoke("resume", ownerPayload);
        queueOwners.eta.clear(jobId);
        await jobs.updateProgress(jobId, { state: "downloading" });
        break;
      case "retry": {
        if (record.state === "completed") {
          if (!await jobs.retryImport(jobId)) return reply.code(409).send({ error: "No failed import to retry." });
          break;
        }
        if (!(record.state === "failed" || record.state === "paused")) {
          return reply.code(409).send({ error: `only failed or paused jobs can be retried (state=${record.state})` });
        }
        try {
          const blocked = await requireNetworkAllowed();
          if (blocked) return reply.code(blocked.status).send({ error: blocked.error });
          await owner.invoke("retry", ownerPayload);
          queueOwners.eta.clear(jobId);
          await jobs.retry(jobId);
        } catch (err) {
          if (isUnknownDownload(err)) return reply.code(409).send({ error: LOST_DOWNLOAD_REASON });
          return reply.code(409).send({ error: downloadAppMessage(err) ?? (err as Error).message });
        }
        break;
      }
      case "prioritize": {
        if (!Number.isInteger(body.priority)) return reply.code(400).send({ error: "priority must be an integer" });
        const engineCapability = record.source === "torrent"
          ? "dev.tantalar.capability.torrent.engine"
          : "dev.tantalar.capability.usenet.engine";
        await jobs.updateProgress(jobId, { priority: body.priority });
        try {
          const engine = deps.container.resolveProvider(engineCapability, record.providerPluginId);
          await engine.invoke("queue-position", { ...ownerPayload, queuePosition: body.priority });
        } catch {
          await jobs.updateProgress(jobId, { priority: record.priority }).catch(() => undefined);
          return reply.code(503).send({ error: "Download provider priority update failed." });
        }
        break;
      }
      case "remove": {
        // Destructive intent is explicit: data deletion only happens when the
        // caller asked for it AND the engine confirms; the durable history
        // row always survives.
        const deletesData = body.deleteDataFiles === true;
        let clientHadDownload = true;
        try {
          await owner.invoke("remove", { ...ownerPayload, keepFiles: !deletesData });
        } catch (err) {
          // The client already dropped this download; only the queue entry remains.
          if (!isUnknownDownload(err)) throw err;
          clientHadDownload = false;
        }
        await jobs.remove(jobId);
        queueOwners.activities.set(jobId, undefined);
        queueOwners.eta.clear(jobId);
        // Block only this release for this title. The title, its other releases and the provider stay available.
        let releaseBlocked = false;
        if (blocksRelease) {
          try {
            const guid = queueBlockKey(record.itemKey, record.sourceRef);
            const failure = failureCause(record);
            const entry = await decisions.block({ guid, itemKey: record.itemKey, reason: `Removed from Downloads${failure ? `. ${failure}` : ""}` });
            releaseBlocked = entry.itemKey === record.itemKey && (entry.expiresAt === null || entry.expiresAt > new Date().toISOString());
            if (releaseBlocked) {
              await decisions.record({
                itemKey: record.itemKey, versionId: record.versionId, mode: "interactive", outcome: "rejected",
                guid, title: record.title, reasons: ["Blocked when removed from Downloads"], blocked: true,
              }).catch(() => undefined); // The block holds; only its history line is lost.
            }
          } catch {
            releaseBlocked = false;
          }
        }
        await audit(admin, "queue.job.removed", "download_job", jobId, { deletesData, ...(blocksRelease ? { releaseBlocked } : {}) });
        const removedNote = deletesData && !clientHadDownload
          ? "Removed from the queue. The download client no longer had this download, so file deletion could not be confirmed."
          : deletesData
          ? "Removed from the queue. Tantalar asked the download client to delete the files; file deletion was not independently verified."
          : "Removed from the queue; downloaded files were kept.";
        return {
          removed: true,
          dataFilesDeleted: deletesData ? "unknown" : false,
          ...(blocksRelease ? { releaseBlocked } : {}),
          note: !blocksRelease ? removedNote
            : releaseBlocked ? `${removedNote} Searches for this title now skip this release. You can allow it again in the release search of the title.`
            : `${removedNote} The release could not be blocked. Search results can still offer it.`,
        };
      }
      default:
        return reply.code(400).send({ error: "unknown action" });
      }
    } catch (err) {
      return reply.code(502).send({ error: downloadAppMessage(err) ?? "Download provider action failed." });
    }
    if (body.action !== "prioritize") queueOwners.activities.set(jobId, undefined);
    const next = await jobs.get(jobId);
    await audit(admin, `queue.job.${body.action}`, "download_job", jobId, {});
    return { job: next ? queueJobJson(next) : null };
  }

  // ---- Plugin management ------------------------------------------------

  app.get("/api/v1/plugins/:id/detail", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    const installed = deps.pluginInstallations?.get(id);
    const rt = deps.supervisor.get(id) ?? (installed ? { manifest: installed.manifest, state: installed.failure ? "failed" : "disabled", restartCount: 0 } : undefined);
    if (!rt) return reply.code(404).send({ error: "plugin not mounted" });
    const provides = new Set(rt.manifest.provides);
    const running = deps.supervisor.list();
    const requiredBy = running
      .filter((p) => p.manifest.id !== id && p.manifest.requires.some(cap => provides.has(cap)))
      .map((p) => p.manifest.id);
    const soleProvides = [...provides].filter(cap => !running.some(p => p.manifest.id !== id && p.manifest.provides.includes(cap)));
    const impact = describePluginDisableImpact(soleProvides, requiredBy);
    return {
      manifest: {
        id: rt.manifest.id,
        version: rt.manifest.version,
        provides: [...rt.manifest.provides],
        requires: [...rt.manifest.requires],
        subscriptions: [...rt.manifest.subscriptions],
      },
      state: rt.state,
      restartCount: rt.restartCount,
      installed,
      requiredBy: impact.requiredBy,
      coreEffects: impact.coreEffects,
      serviceImpact: impact.serviceImpact,
    };
  });

  app.post("/api/v1/plugins/:id/actions", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    const body = (request.body ?? {}) as { action?: string; confirmed?: boolean };
    if (deps.pluginInstallations?.get(id)) {
      try { return await deps.pluginInstallations.action(id, body.action ?? "", body.confirmed === true, admin); }
      catch (e) { return reply.code((e as { statusCode?: number }).statusCode ?? 503).send({ error: (e as Error).message }); }
    }
    const rt = deps.supervisor.get(id);
    if (!rt && !(body.action === "enable" && deps.pluginInstallations?.isDisabled(id))) return reply.code(404).send({ error: "plugin not mounted" });

    try {
      switch (body.action) {
        case "restart": {
          const next = await deps.supervisor.restart(id);
          await audit(admin, "plugin.restarted", "plugin", id, { state: next.state });
          return { plugin: { id, state: next.state, restartCount: next.restartCount } };
        }
        case "disable": {
          const running = deps.supervisor.list();
          const provides = new Set(rt?.manifest.provides ?? []);
          const requiredBy = running
            .filter((p) => p.manifest.id !== id && p.manifest.requires.some(cap => provides.has(cap)))
            .map((p) => p.manifest.id);
          const soleProvides = [...provides].filter(cap => !running.some(p => p.manifest.id !== id && p.manifest.provides.includes(cap)));
          const disableImpact = describePluginDisableImpact(soleProvides, requiredBy);
          if (deps.pluginInstallations) await deps.pluginInstallations.disableModule(id);
          else await deps.supervisor.unmount(id);
          await audit(admin, "plugin.disabled", "plugin", id, {});
          return {
            plugin: { id, state: "unmounted" },
            impact: disableImpact.serviceImpact ?? "The module and its capabilities are now unavailable.",
            coreEffects: disableImpact.coreEffects,
          };
        }
        case "enable": {
          if (!deps.pluginInstallations) return reply.code(503).send({ error: "Plugin management is unavailable." });
          const next = await deps.pluginInstallations.enableModule(id);
          await audit(admin, "plugin.enabled", "plugin", id, { state: next.state });
          return { plugin: { id, state: next.state, restartCount: next.restartCount } };
        }
        default:
          return reply.code(400).send({ error: "unknown action" });
      }
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 503).send({ error: (err as Error).message });
    }
  });

  // ---- User management + permissions ------------------------------------

  const userExists = async (id: string) => Boolean(await db.selectFrom("users").select("id").where("id", "=", id).executeTakeFirst());

  app.put("/api/v1/users/:id/role", { schema: { body: RoleBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    const { role } = request.body as { role: Role };
    try {
      await deps.auth.setUserRole(id, role, { userId: admin.userId });
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }
    await audit(admin, "user.role.changed", "user", id, { to: role });
    return { saved: true };
  });

  app.post("/api/v1/users/:id/password-reset", { schema: { body: PasswordBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    try {
      await deps.auth.resetPassword(id, (request.body as { password: string }).password);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    await audit(admin, "user.password.reset", "user", id, {});
    return { saved: true, sessionsRevoked: true };
  });

  app.post("/api/v1/users/:id/sessions/revoke", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    if (!(await userExists(id))) return reply.code(404).send({ error: "unknown user" });
    const count = await deps.auth.revokeUserSessions(id);
    await audit(admin, "user.sessions.revoked", "user", id, { count });
    return { revoked: count };
  });

  app.put("/api/v1/users/:id/active", { schema: { body: ActiveBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    const { active } = request.body as { active: boolean };
    if (id === admin.userId && !active) {
      return reply.code(409).send({ error: "you cannot deactivate your own account" });
    }
    try {
      await deps.auth.setUserActive(id, active);
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }
    await audit(admin, active ? "user.reactivated" : "user.deactivated", "user", id, {});
    return { saved: true };
  });

  const libraryIdSet = async () => new Set((await db.selectFrom("libraries").select("id").execute()).map((library) => library.id));

  app.get("/api/v1/users/:id/libraries", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    // Removing a library leaves its ID in the saved access. The page cannot show or clear it.
    const known = await libraryIdSet();
    return { libraryIds: (await getLibraryAccess(db, id)).filter((libId) => known.has(libId)) };
  });

  app.put(
    "/api/v1/users/:id/libraries",
    { schema: { body: LibraryAccessBody } },
    async (request: Req, reply: any) => {
      const admin = await requireAdmin(request, reply);
      if (!admin) return;
      const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
      const requested = (request.body as { libraryIds: string[] }).libraryIds;
      // Validate that referenced libraries exist — fail closed otherwise. Drop
      // a removed library that this person had: a page can still send its ID.
      const known = await libraryIdSet();
      const saved = new Set(await getLibraryAccess(db, id));
      for (const libId of requested) {
        if (!known.has(libId) && !saved.has(libId)) return reply.code(400).send({ error: `unknown library ${libId}` });
      }
      if (!(await userExists(id))) return reply.code(404).send({ error: "unknown user" });
      const libraryIds = requested.filter((libId) => known.has(libId));
      const now = new Date().toISOString();
      const prefs = JSON.stringify({ libraryIds });
      await db
        .insertInto("ui_preferences")
        .values({ userId: `libaccess:${id}`, preferences: prefs, updatedAt: now })
        .onConflict((oc) => oc.column("userId").doUpdateSet({ preferences: prefs, updatedAt: now }))
        .execute();
      await audit(admin, "user.libraries.changed", "user", id, { count: libraryIds.length });
      return { saved: true };
    },
  );

  app.get("/api/v1/system/audit", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const limitRaw = Number(request.query?.["limit"] ?? 100);
    const limit = Math.max(1, Math.min(500, Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 100));
    const rows = await db.selectFrom("audit_log").selectAll().select(jsonText("detail")).orderBy("occurredAt desc").limit(limit).execute();
    return {
      entries: rows.map((r) => ({
        id: r.id,
        actorUserId: r.actorUserId,
        actorUsername: r.actorUsername,
        action: r.action,
        targetType: r.targetType,
        targetId: r.targetId,
        detail: JSON.parse(r.detail || "{}") as Record<string, unknown>,
        occurredAt: r.occurredAt,
      })),
    };
  });

  // ---- API keys ----------------------------------------------------------

  app.get("/api/v1/api-keys", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const rows = await db.selectFrom("api_keys").selectAll().orderBy("createdAt asc").execute();
    return {
      keys: rows.map((r) => ({
        id: r.id,
        name: r.name,
        scopes: JSON.parse(r.scopes) as string[],
        createdAt: r.createdAt,
        revokedAt: r.revokedAt,
        expiresAt: r.expiresAt ?? null,
      })),
    };
  });

  app.post("/api/v1/api-keys", { schema: { body: ApiKeyBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = request.body as { name: string; scopes: string[]; expiresAt?: string | null };
    for (const s of body.scopes) {
      if (!(KNOWN_API_KEY_SCOPES as readonly string[]).includes(s)) {
        return reply.code(400).send({ error: `unknown scope ${s}` });
      }
    }
    if (body.expiresAt && Number.isNaN(Date.parse(body.expiresAt))) {
      return reply.code(400).send({ error: "expiresAt must be ISO-8601 or null" });
    }
    if (body.expiresAt && Date.parse(body.expiresAt) <= Date.now()) {
      return reply.code(400).send({ error: "The expiry date must be in the future." });
    }
    const { id, key } = await deps.auth.createApiKey(body.name, body.scopes, body.expiresAt ?? null);
    await audit(admin, "apikey.created", "api_key", id, { name: body.name, scopes: body.scopes.length });
    // The plaintext key appears EXACTLY once, in this response.
    return { key: { id, name: body.name, scopes: body.scopes, expiresAt: body.expiresAt ?? null }, secret: key };
  });

  app.delete("/api/v1/api-keys/:id", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    if (!(await deps.auth.revokeApiKey(id))) return reply.code(404).send({ error: "This API key does not exist or is already revoked." });
    await audit(admin, "apikey.revoked", "api_key", id, {});
    return { revoked: true };
  });

  // ---- Webhooks -----------------------------------------------------------

  const webhookRow = (r: {
    id: string;
    url: string;
    eventTypes: string;
    secretEnvVar: string;
    active: number;
    createdAt: string;
    lastStatus: string | null;
    lastDeliveryAt: string | null;
    lastDetail: string | null;
  }) => ({
    id: r.id,
    url: r.url,
    eventTypes: JSON.parse(r.eventTypes) as string[],
    secretEnvVarConfigured: r.secretEnvVar.length > 0,
    secretEnvVarNameSetInEnv: Boolean(process.env[r.secretEnvVar]),
    active: r.active === 1,
    createdAt: r.createdAt,
    lastStatus: r.lastStatus,
    lastDeliveryAt: r.lastDeliveryAt,
    lastDetail: r.lastDetail,
  });

  app.get("/api/v1/webhooks", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const rows = await db.selectFrom("outbound_webhooks").selectAll().orderBy("createdAt asc").execute();
    return { webhooks: rows.map(webhookRow) };
  });

  app.post("/api/v1/webhooks/test", { schema: { body: WebhookBody } }, async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const { url, secretEnvVar } = request.body as { url: string; secretEnvVar: string };
    let destination: URL;
    try {
      destination = validatePublicUrl(url);
    } catch {
      return reply.code(400).send({ error: "Use a public HTTP or HTTPS address without embedded credentials." });
    }
    const secret = Object.hasOwn(process.env, secretEnvVar) && process.env[secretEnvVar];
    if (!secret) return reply.code(409).send({ ok: false, code: "skipped_no_secret" });
    return testPublicWebhook(destination, secret);
  });

  app.post("/api/v1/webhooks", { schema: { body: WebhookBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = request.body as { url: string; eventTypes: string[]; secretEnvVar: string; active?: boolean };
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(body.url);
    } catch {
      return reply.code(400).send({ error: "url must be absolute" });
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      return reply.code(400).send({ error: "url must be http(s)" });
    }
    const id = uuidv7();
    const row = {
      id,
      pluginId: "dev.tantalar.plugin.webhook",
      url: parsedUrl.toString(),
      eventTypes: JSON.stringify(body.eventTypes),
      secretEnvVar: body.secretEnvVar.trim(),
      active: body.active === false ? 0 : 1,
      createdAt: new Date().toISOString(),
      lastStatus: null,
      lastDeliveryAt: null,
      lastDetail: null,
    };
    await db.insertInto("outbound_webhooks").values(row).execute();
    await audit(admin, "webhook.created", "webhook", id, { url: parsedUrl.host, events: body.eventTypes.length });
    return { webhook: webhookRow(row) };
  });

  app.delete("/api/v1/webhooks/:id", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    const result = await db.deleteFrom("outbound_webhooks").where("id", "=", id).executeTakeFirst();
    if (Number(result?.numDeletedRows ?? 0n) === 0) return reply.code(404).send({ error: "unknown webhook" });
    await audit(admin, "webhook.deleted", "webhook", id, {});
    return { deleted: true };
  });

  /**
   * Test delivery. The HMAC secret comes only from the configured env var;
   * the response reports the outcome without ever echoing secret material.
   */
  app.post("/api/v1/webhooks/:id/test", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const id = String(request.params && ((request.params as Record<string, string>)["id"] ?? ""));
    const [row] = await db.selectFrom("outbound_webhooks").selectAll().where("id", "=", id).execute();
    if (!row) return reply.code(404).send({ error: "unknown webhook" });
    const secret = process.env[row.secretEnvVar];
    if (!secret) {
      await db
        .updateTable("outbound_webhooks")
        .set({ lastStatus: "skipped_no_secret", lastDeliveryAt: new Date().toISOString(), lastDetail: `env var ${row.secretEnvVar} not set` })
        .where("id", "=", id)
        .execute();
      return reply.code(409).send({ ok: false, code: "skipped_no_secret", detail: `environment variable ${row.secretEnvVar} is not set` });
    }
    const bodyText = JSON.stringify({ test: true, sentAt: new Date().toISOString() });
    const { ok, status, detail } = await deliverWebhook({ url: row.url, body: bodyText, secret, maxRetries: 0, timeoutMs: 8000 });
    await db
      .updateTable("outbound_webhooks")
      .set({ lastStatus: ok ? "delivered" : "failed", lastDeliveryAt: new Date().toISOString(), lastDetail: detail?.slice(0, 200) ?? `status ${status}` })
      .where("id", "=", id)
      .execute();
    if (detail !== undefined) return { ok, status, detail };
    await audit(admin, "webhook.tested", "webhook", id, { ok });
    return { ok, status };
  });

  // ---- MCP setup, desired state, protocol checks --------------------------

  const readMcpStatus = async () => {
    const mounted = deps.supervisor.get(MCP_PLUGIN_ID);
    let configError: string | null = null;
    let configuration: McpConfig;
    try {
      configuration = normalizeMcpConfig(deps.mcp?.getDesiredConfig() ?? MCP_DEFAULT_CONFIG, { allowEphemeralPort: true });
    } catch (error) {
      configuration = normalizeMcpConfig(MCP_DEFAULT_CONFIG);
      configError = (error as Error).message;
    }
    let callCount: number | null = null;
    try {
      const [row] = await db
        .selectFrom("events")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("type", "=", EventTypes.McpCall)
        .execute();
      callCount = Number(row?.n ?? 0);
    } catch {
      callCount = null;
    }
    type McpRuntimeStatus = {
      activeTransport?: string;
      endpoint?: string | null;
      mutatingToolsEnabled?: boolean;
      limits?: McpConfig["limits"];
      tools?: ReadonlyArray<{
        name: string;
        purpose: string;
        mutates: boolean;
        enabled: boolean;
        requiredScopes: readonly string[];
      }>;
    };
    let pluginStatus: McpRuntimeStatus | null = null;
    if (mounted) {
      try {
        pluginStatus = await deps.container
          .resolveProvider("dev.tantalar.capability.mcp.status", MCP_PLUGIN_ID)
          .invoke("status", {}) as McpRuntimeStatus;
      } catch {
        pluginStatus = null;
      }
    }
    return {
      mounted: Boolean(mounted),
      state: mounted?.state ?? null,
      healthy: mounted?.state === "healthy",
      version: mounted?.manifest.version ?? null,
      capabilities: mounted ? [...mounted.manifest.provides] : [],
      auditedCalls: callCount,
      defaultPolicy: "loopback bind, read-only tools, per-call immutable audit",
      activeTransport: mounted?.state === "healthy" ? (pluginStatus?.activeTransport ?? (configuration.http.enabled ? "Streamable HTTP" : "Disabled")) : null,
      endpoint: pluginStatus?.endpoint ?? mcpEndpoint(configuration),
      mutatingToolsEnabled: pluginStatus?.mutatingToolsEnabled ?? configuration.mutatingToolsEnabled,
      limits: pluginStatus?.limits ?? configuration.limits,
      tools: pluginStatus?.tools ?? [],
      configuration,
      configError,
      recovery: !mounted
        ? { code: "module_absent", action: "Check that the MCP port is free, then apply the configuration to start the module." }
        : mounted.state !== "healthy"
          ? { code: "module_unhealthy", action: "Review the plugin state, then apply the last working configuration." }
          : configError
            ? { code: "invalid_configuration", action: "Correct the stored MCP configuration and apply it again." }
            : null,
    };
  };

  app.get("/api/v1/mcp/status", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    return readMcpStatus();
  });

  app.put("/api/v1/mcp/config", { schema: { body: McpConfigBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    if (!deps.mcp) return reply.code(503).send({ error: "MCP configuration service is unavailable", code: "configuration_unavailable" });
    let configuration: McpConfig;
    try {
      configuration = normalizeMcpConfig(request.body);
    } catch (error) {
      const message = (error as Error).message;
      const code = /non-loopback|TLS|HTTPS/i.test(message) ? "unsafe_bind" : "invalid_configuration";
      await audit(admin, "mcp.configuration.rejected", "plugin", MCP_PLUGIN_ID, { code });
      return reply
        .code((error as Error & { statusCode?: number }).statusCode ?? 400)
        .send({ error: message, code });
    }
    try {
      await deps.mcp.applyDesiredConfig(configuration as unknown as Record<string, unknown>);
      await audit(admin, "mcp.configuration.applied", "plugin", MCP_PLUGIN_ID, {
        transportEnabled: configuration.http.enabled,
        loopback: ["127.0.0.1", "localhost", "::1"].includes(configuration.http.bind),
        mutatingToolsEnabled: configuration.mutatingToolsEnabled,
      });
      return { saved: true, status: await readMcpStatus() };
    } catch (error) {
      const message = (error as Error).message;
      const code = /EADDRINUSE|address already in use/i.test(message)
        ? "port_conflict"
        : /manifest not readable|not mounted/i.test(message)
          ? "module_absent"
          : /non-loopback|TLS|HTTPS/i.test(message)
            ? "unsafe_bind"
            : "restart_failed";
      const rolledBack = (error as Error & { rolledBack?: boolean }).rolledBack === true;
      await audit(admin, "mcp.configuration.failed", "plugin", MCP_PLUGIN_ID, { code, rolledBack });
      return reply.code(409).send({
        error: rolledBack
          ? "MCP could not start with the new configuration. The last working configuration was restored."
          : "MCP could not start, and automatic recovery did not complete.",
        code,
        rolledBack,
      });
    }
  });

  app.post("/api/v1/mcp/test", { schema: { body: McpTestBody } }, async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const status = await readMcpStatus();
    const endpoint = status.endpoint;
    if (!status.mounted) {
      await audit(admin, "mcp.connection.tested", "plugin", MCP_PLUGIN_ID, { ok: false, code: "module_absent" });
      return { ok: false, code: "module_absent", checks: [] };
    }
    if (!endpoint) {
      await audit(admin, "mcp.connection.tested", "plugin", MCP_PLUGIN_ID, { ok: false, code: "transport_disabled" });
      return { ok: false, code: "transport_disabled", checks: [] };
    }
    const { apiKey: presented, keyId } = request.body as { apiKey: string; keyId?: string };
    // A request header drops outer spaces, so the owner check must read the same value as the test.
    const apiKey = presented.trim();
    // A passed test for another key would say that the selected key works. An invalid value fails the test itself.
    const owner = keyId ? await deps.auth.verifyApiKey(apiKey) : null;
    if (owner && owner.id !== keyId) {
      await audit(admin, "mcp.connection.tested", "plugin", MCP_PLUGIN_ID, { ok: false, code: "key_mismatch" });
      return { ok: false, code: "key_mismatch", checks: [], tools: [] };
    }
    const checks: Array<{ name: "initialize" | "ping" | "tools/list"; ok: boolean }> = [];
    let code: string | null = null;
    let tools: unknown[] = [];
    try {
      const rpc = async (method: "initialize" | "ping" | "tools/list") => {
        let response: Response;
        try {
          response = await fetch(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-tantalar-key": apiKey,
              ...(deps.mcp?.probeToken ? { "x-tantalar-mcp-probe": deps.mcp.probeToken } : {}),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params: {} }),
            signal: AbortSignal.timeout(10_000),
          });
        } catch {
          throw Object.assign(new Error("transport request failed"), { code: "transport" });
        }
        if (!response.ok) throw Object.assign(new Error("transport request failed"), { code: "transport" });
        let body: { result?: Record<string, unknown>; error?: { message?: string } };
        try {
          body = await response.json() as typeof body;
        } catch {
          throw Object.assign(new Error("invalid JSON-RPC response"), { code: "protocol" });
        }
        if (body.error) {
          const message = String(body.error.message ?? "protocol error");
          const failureCode = /unauthorized/i.test(message)
            ? "authentication"
            : /scope|forbidden/i.test(message)
              ? "missing_scope"
              : "protocol";
          throw Object.assign(new Error(message), { code: failureCode });
        }
        if (!body.result || typeof body.result !== "object") throw Object.assign(new Error("invalid JSON-RPC result"), { code: "protocol" });
        return body.result;
      };
      const initialized = await rpc("initialize");
      if (typeof initialized.protocolVersion !== "string") throw Object.assign(new Error("initialize response is invalid"), { code: "protocol" });
      checks.push({ name: "initialize", ok: true });
      await rpc("ping");
      checks.push({ name: "ping", ok: true });
      const listed = await rpc("tools/list");
      if (!Array.isArray(listed.tools)) throw Object.assign(new Error("tools/list response is invalid"), { code: "protocol" });
      tools = listed.tools;
      checks.push({ name: "tools/list", ok: true });
    } catch (error) {
      code = String((error as Error & { code?: string }).code ?? "plugin_failure");
    }
    const ok = code === null;
    await audit(admin, "mcp.connection.tested", "plugin", MCP_PLUGIN_ID, { ok, ...(code ? { code } : {}), checks: checks.length });
    return { ok, code, checks, tools: ok ? tools : [] };
  });

  // ---- Server-side paginated catalog --------------------------------------

  app.get("/api/v1/catalog/page", async (request: Req, reply: any) => {
    const actor = await requireScopedAccess(request, reply, "library.read");
    if (!actor) return;
    const q = request.query ?? {};
    const page = Math.max(1, Math.trunc(Number(q["page"] ?? 1)) || 1);
    const pageSizeRaw = Math.trunc(Number(q["pageSize"] ?? 25)) || 25;
    const pageSize = Math.max(1, Math.min(200, pageSizeRaw));
    const search = (q["search"] ?? "").trim();
    const sortKey = q["sort"] === "title" ? "itemKey" : q["sort"] === "path" ? "path" : q["sort"] === "quality" ? "quality" : q["sort"] === "match" ? "match" : "importedAt";
    const sortDir = q["dir"] === "asc" ? "asc" : "desc";
    const libraryId = q["libraryId"];

    let base = db.selectFrom("media_catalog").selectAll();
    if (libraryId) base = base.where("libraryId", "=", libraryId);
    if (q["match"] === "unmatched") base = base.where("itemKey", "like", `${UNMATCHED_PREFIX}%`);
    if (q["match"] === "matched") base = base.where("itemKey", "not like", `${UNMATCHED_PREFIX}%`);
    // Suspected duplicate groups, as File issues shows them, only when the request filters or annotates them.
    // One narrow query, grouped in linear time.
    const duplicateOnly = q["duplicate"] === "1";
    let groups = new Map<string, string>();
    if (duplicateOnly || q["includeDuplicates"] === "1") {
      let scope = db.selectFrom("media_catalog").select(["libraryId", "fileId", "path", "itemKey", "versionId", "method", "sourceHash"]);
      if (libraryId) scope = scope.where("libraryId", "=", libraryId);
      groups = duplicateGroups(await scope.execute());
    }
    // Ascending match order puts unmatched files first. The newest file, then the file ID, breaks ties.
    // The quality that the page shows is the measured one, which is not in the table.
    const byQuality = sortKey === "quality";
    const ordered = (sortKey === "match"
      ? base.orderBy(sql`case when ${sql.ref("itemKey")} like ${`${UNMATCHED_PREFIX}%`} then 0 else 1 end`, sortDir).orderBy("importedAt", "desc")
      : byQuality ? base : base.orderBy(`${sortKey} ${sortDir}` as never)).orderBy("fileId");
    let total: number, items: Awaited<ReturnType<typeof ordered.execute>>;
    // `titles=1` with a search gives one file for each title, closest name first, with its `searchRank`.
    const ranks = new Map<string, number>();
    let approximate = false;
    const videoCodec = q["videoCodec"], remuxOnly = q["bluRayRemux"] === "true";
    if (duplicateOnly || search || q["quality"] || videoCodec || remuxOnly || byQuality) {
      // These filters apply before pagination: filter the ordered IDs, then read one page of rows.
      // SQL cannot compare text without accents and separators, so the search runs here.
      const found = searchMatcher(search), code = search.toLowerCase();
      const baseRows = (await ordered.clearSelect().select(["fileId", "itemKey", "path", "quality", "libraryId"]).execute())
        .map(row => ({ ...row, quality: displayQuality(row) }))
        .filter(row => (!duplicateOnly || groups.has(row.fileId)) && (!q["quality"] || row.quality === q["quality"]) && (!videoCodec || codecOf(row) === videoCodec) && (!remuxOnly || isRemux(row)));
      const perTitle = q["titles"] === "1";
      const roots = search && perTitle ? new Map((await db.selectFrom("libraries").select(["id", "rootPath"]).execute()).map(library => [library.id, library.rootPath])) : undefined;
      let rowsFound = search ? baseRows.filter(row => row.itemKey.toLowerCase().includes(code) ||
        (roots ? libraryNames(row.path, roots.get(row.libraryId)).some(found) : found(row.path))) : baseRows;
      if (search && rowsFound.length === 0) {
        const fuzzy = fuzzyMatcher(search);
        // Match only the file name (not parent folders such as /media/ or Season 01).
        const fileName = (path: string) => (path.split(/[\\/]/).pop() ?? path).replace(/\.[A-Za-z0-9]{2,4}$/, "");
        if (fuzzy) rowsFound = baseRows.filter(row => fuzzy(fileName(row.path)));
        approximate = rowsFound.length > 0;
      }
      if (roots) {
        const rank = nameRanker(search);
        const closest = new Map<string, { row: typeof rowsFound[number]; rank: number }>();
        for (const row of rowsFound) {
          const key = row.itemKey.startsWith("series-") ? row.itemKey.split(":")[0]! : row.itemKey;
          const value = Math.min(...titleNamesOf(row.path, roots.get(row.libraryId)).map(rank), rank(""));
          const current = closest.get(key);
          if (!current || value < current.rank) closest.set(key, { row, rank: value });
        }
        // Files without a title come last in each rank, so a large unmatched folder does not hide titles.
        const unmatched = (row: { itemKey: string }) => Number(row.itemKey.startsWith(UNMATCHED_PREFIX));
        rowsFound = [...closest.values()].sort((a, b) => a.rank - b.rank || unmatched(a.row) - unmatched(b.row)).map(entry => entry.row);
        for (const entry of closest.values()) ranks.set(entry.row.fileId, entry.rank);
      }
      if (byQuality) rowsFound.sort((a, b) => (a.quality < b.quality ? -1 : a.quality > b.quality ? 1 : 0) * (sortDir === "asc" ? 1 : -1));
      const matches = rowsFound.map(row => row.fileId);
      total = matches.length;
      const pageIds = matches.slice((page - 1) * pageSize, page * pageSize);
      const rows = pageIds.length ? await db.selectFrom("media_catalog").selectAll().where("fileId", "in", pageIds).execute() : [];
      const byId = new Map(rows.map(row => [row.fileId, row]));
      items = pageIds.flatMap(fileId => byId.get(fileId) ?? []);
    } else {
      const [countRow] = await base.clearSelect().select((eb) => eb.fn.countAll<number>().as("n")).execute();
      total = Number(countRow?.n ?? 0);
      items = await ordered.limit(pageSize).offset((page - 1) * pageSize).execute();
    }
    // Administrator badges include sibling files outside this page and its filters.
    const itemKeys = [...new Set(items.map(item => item.itemKey))];
    const badgeRows = itemKeys.length ? await db.selectFrom("media_catalog").select("itemKey").distinct()
      .where("itemKey", "in", itemKeys).where("versionId", "!=", "default").execute() : [];
    const resolvedItems = await metadata.enrichItems(items, new Set(badgeRows.map(row => row.itemKey)));
    return {
      items: resolvedItems.map(item => {
        const duplicateGroup = groups.get(item.fileId);
        const { path: rawPath, ...rest } = item;
        return { ...rest, ...(actor.isApiKey ? {} : { path: rawPath }), quality: displayQuality(item), ...fileLabels(item), matched: !item.itemKey.startsWith(UNMATCHED_PREFIX), ...(duplicateGroup ? { duplicateGroup } : {}), ...(ranks.has(item.fileId) ? { searchRank: ranks.get(item.fileId) } : {}) };
      }),
      page,
      pageSize,
      total,
      ...(ranks.size && approximate ? { approximate } : {}),
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  });

  // ---- Backup / restore ---------------------------------------------------

  /**
   * Save the same complete configuration file used by exports and scheduled backups.
   */
  app.post("/api/v1/system/backup", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const result = await backups.save();
    await audit(admin, "system.backup.created", "system", result.path, {});
    return result;
  });

  /**
   * Validate and stage restoration. The kernel applies it before opening storage.
   */
  app.post("/api/v1/system/restore", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as { path?: string };
    const result = await backups.stagePath(body.path ?? "");
    await audit(admin, "system.restore.staged", "system", "configuration", {});
    return { restored: false, ...result };
  });

  // ---- Diagnostics + support bundle ---------------------------------------

  const SUPPORT_BUNDLE_REDACTIONS = [
    { re: /tantalar_[A-Za-z0-9_-]{10,}/g, label: "[REDACTED_API_KEY]" },
    { re: /(password|token|cookie|authorization|secret)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi, label: "$1$2\"[REDACTED]\"" },
  ];

  function redactSupportText(text: string): string {
    let out = text;
    for (const { re, label } of SUPPORT_BUNDLE_REDACTIONS) out = out.replace(re, label);
    return out;
  }

  /**
   * The only event fields that the support bundle shows without media names.
   * Event payloads and subjects hold titles, file names and folder paths, so a
   * new field stays out until it is listed here. A value with a space or a
   * slash is not a code or an ID, and stays out too.
   */
  const SUPPORT_EVENT_FIELDS = ["pluginId", "version", "state", "health", "code", "signal", "restarts", "restartCount", "allowed"];
  const supportEventFields = (payload: string): string => {
    const fields = JSON.parse(payload) as Record<string, unknown>;
    return JSON.stringify(Object.fromEntries(SUPPORT_EVENT_FIELDS.flatMap((key) => {
      const value = fields[key];
      return typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && /^[\w.:-]{1,80}$/.test(value)) ? [[key, value]] : [];
    })));
  };

  /** The reader's dismissed incidents. A missing or unreadable document dismisses nothing. */
  const incidentDismissals = async (userId: string): Promise<IncidentDismissals> => {
    const row = await db.selectFrom("ui_preferences").select(preferencesText).where("userId", "=", userId).executeTakeFirst();
    try { return readIncidentDismissals(row ? (JSON.parse(row.preferences) as Record<string, unknown>)[INCIDENT_DISMISSALS_KEY] : undefined); }
    catch { return { through: null, ids: [] }; }
  };

  app.get("/api/v1/system/diagnostics", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const ffmpeg = polledFfmpegProbe("availability");
    const plugins = deps.supervisor.list().map((p) => ({
      id: p.manifest.id,
      version: p.manifest.version,
      state: p.state,
      restarts: p.restartCount,
      provides: [...p.manifest.provides],
    }));
    const unavailable: string[] = [];
    let eventCount: number | null = null;
    let recentIncidents: ReturnType<typeof incidentSummary>[] = [];
    let recentIncidentTotal = 0;
    let lastLibraryScanAt: string | null = null;
    let playbackStarts: number | null = null;
    try {
      const dismissed = await incidentDismissals(admin.userId);
      // Dismissed incidents are filtered before the limit, so older ones fill the list.
      const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const dismissedThrough = dismissed.through ? new Date(dismissed.through).toISOString() : null;
      const incidentCutoff = dismissedThrough && dismissedThrough > sevenDaysAgo ? dismissedThrough : sevenDaysAgo;
      const failureIncidents = () => {
        let query = db.selectFrom("events")
          .where("type", "in", [EventTypes.PluginFailed, EventTypes.DownloadFailed, EventTypes.ImportFailed])
          .where("occurredAt", dismissedThrough ? ">" : ">=", incidentCutoff);
        if (dismissed.ids.length > 0) query = query.where("eventId", "not in", dismissed.ids);
        return query;
      };
      const clientIncidents = () => {
        let query = db.selectFrom("audit_log")
          .where("action", "=", "client.incident.reported")
          .where("occurredAt", dismissedThrough ? ">" : ">=", incidentCutoff);
        if (dismissed.ids.length > 0) query = query.where("id", "not in", dismissed.ids);
        return query;
      };
      const [eventRows, scanRows, playbackRows, failureRows, clientIncidentRows, failureCount, clientIncidentCount] = await Promise.all([
        db.selectFrom("events").select((eb) => eb.fn.countAll<number>().as("n")).execute(),
        db.selectFrom("events")
          .select("occurredAt")
          .where("type", "=", EventTypes.LibraryRescanCompleted)
          .orderBy("occurredAt", "desc")
          .limit(1)
          .execute(),
        db.selectFrom("events")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .where("type", "=", EventTypes.PlaybackStarted)
          .execute(),
        failureIncidents()
          .select(["eventId as id", "type", "occurredAt", "subject", "payload as data"])
          .orderBy("occurredAt", "desc")
          .limit(5)
          .execute(),
        clientIncidents()
          .select(["id", "action as type", "occurredAt", "targetId as subject", "detail as data"])
          .orderBy("occurredAt", "desc")
          .limit(5)
          .execute(),
        failureIncidents().select((eb) => eb.fn.countAll<number>().as("n")).execute(),
        clientIncidents().select((eb) => eb.fn.countAll<number>().as("n")).execute(),
      ]);
      recentIncidentTotal = Number(failureCount[0]?.n ?? 0) + Number(clientIncidentCount[0]?.n ?? 0);
      eventCount = Number(eventRows[0]?.n ?? 0);
      lastLibraryScanAt = scanRows[0]?.occurredAt ?? null;
      playbackStarts = Number(playbackRows[0]?.n ?? 0);
      recentIncidents = [...failureRows, ...clientIncidentRows]
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
        .slice(0, 5)
        .map(incidentSummary);
    } catch {
      unavailable.push("Event history is unavailable.");
    }

    let libraries: {
      configured: number | null;
      enabled: number | null;
      byKind: { movie: number; series: number; mixed: number } | null;
      catalog: { files: number; items: number; movies: number; series: number; mixed: number } | null;
      unavailableReason: string | null;
    } = { configured: null, enabled: null, byKind: null, catalog: null, unavailableReason: "Library data is unavailable." };
    try {
      const [libraryRows, catalog] = await Promise.all([
        db.selectFrom("libraries").select(["kind", "enabled"]).execute(),
        catalogTitleCounts(db),
      ]);
      const byKind = { movie: 0, series: 0, mixed: 0 };
      for (const library of libraryRows) byKind[library.kind] += 1;
      libraries = {
        configured: libraryRows.length,
        enabled: libraryRows.filter((library) => library.enabled === 1).length,
        byKind,
        catalog,
        unavailableReason: null,
      };
    } catch {
      unavailable.push("Library data is unavailable.");
    }

    let queue: { queued: number; downloading: number; paused: number; failed: number } | null = null;
    try {
      const queueRows = await db.selectFrom("download_jobs")
        .select("state")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("removed", "=", 0)
        .where("state", "in", ["queued", "downloading", "paused", "failed"])
        .groupBy("state")
        .execute();
      queue = { queued: 0, downloading: 0, paused: 0, failed: 0 };
      for (const row of queueRows) {
        if (row.state in queue) queue[row.state as keyof typeof queue] = Number(row.n);
      }
    } catch {
      unavailable.push("Acquisition queue data is unavailable.");
    }

    let dataVolume: { totalBytes: number; usedBytes: number; freeBytes: number; unavailableReason: null } | {
      totalBytes: null; usedBytes: null; freeBytes: null; unavailableReason: string;
    };
    try {
      const volume = await statfs(deps.dataDir);
      const totalBytes = volume.blocks * volume.bsize;
      const freeBytes = volume.bavail * volume.bsize;
      dataVolume = { totalBytes, usedBytes: totalBytes - freeBytes, freeBytes, unavailableReason: null };
    } catch {
      dataVolume = { totalBytes: null, usedBytes: null, freeBytes: null, unavailableReason: "Data volume usage is unavailable." };
      unavailable.push(dataVolume.unavailableReason);
    }

    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const hostTotalMemory = totalmem();
    const hostFreeMemory = freemem();
    const hostLoad = deps.systemLoad?.snapshot();
    const readiness = deps.readiness?.();
    const ffmpegProbe = await ffmpeg;
    let activeStreams: number | null = null;
    let activeTranscodes: number | null = null;
    let activePlaybackReason: string | null = null;
    try {
      const snapshot = await serving().invoke("playback-sessions", {}) as { sessions: Array<{ state: string; mode: string; workerAlive: boolean }> };
      const active = snapshot.sessions.filter((session) => session.state !== "ended");
      activeStreams = active.length;
      activeTranscodes = active.filter((session) => session.mode === "hls" && session.workerAlive).length;
    } catch {
      activePlaybackReason = "The serving runtime does not expose a playback session snapshot.";
    }
    return {
      versions: {
        tantalar: getVersionMetadata(),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      ready: readiness?.ready ?? deps.ready?.() ?? null,
      plugins,
      eventCount,
      missingCapabilities: readiness?.missingCapabilities ?? [],
      resources: {
        uptimeSeconds: Math.floor(process.uptime()),
        startedAt: new Date(Date.now() - process.uptime() * 1_000).toISOString(),
        process: {
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          cpuUserSeconds: cpu.user / 1_000_000,
          cpuSystemSeconds: cpu.system / 1_000_000,
        },
        host: {
          totalMemoryBytes: hostLoad?.memoryTotalBytes ?? hostTotalMemory,
          freeMemoryBytes: hostLoad?.memoryAvailableBytes ?? hostFreeMemory,
          usedMemoryBytes: (hostLoad?.memoryTotalBytes ?? hostTotalMemory) - (hostLoad?.memoryAvailableBytes ?? hostFreeMemory),
          loadAverage: loadavg(),
          ...(hostLoad ? { load: hostLoad } : {}),
        },
      },
      storage: {
        dataVolume,
        catalogKnownBytes: null,
        catalogKnownBytesReason: "Catalog file sizes are not stored yet.",
      },
      libraries: { ...libraries, lastScanAt: lastLibraryScanAt },
      work: {
        queue,
        queueUnavailableReason: queue ? null : "Acquisition queue data is unavailable.",
        playbackStarts,
        activeStreams,
        activeStreamsReason: activePlaybackReason,
        activeTranscodes,
        activeTranscodesReason: activePlaybackReason,
      },
      capabilities: {
        indexerMounted: deps.container.hasProviders("dev.tantalar.capability.indexer"),
        downloadClientMounted: deps.container.hasProviders("dev.tantalar.capability.download-client"),
        torrentEngineMounted: deps.container.hasProviders("dev.tantalar.capability.torrent.engine"),
        usenetEngineMounted: deps.container.hasProviders("dev.tantalar.capability.usenet.engine"),
        vpnMounted: deps.container.hasProviders("dev.tantalar.capability.vpn-binding"),
        downloadApps: { usenet: await appInUse(deps.container, "nzb"), torrent: await appInUse(deps.container, "torrent") },
      },
      recentIncidents,
      recentIncidentTotal,
      incidentsUnavailableReason: eventCount === null ? "Recent incidents are unavailable." : null,
      unavailable,
      transcoder: {
        ffmpegAvailable: ffmpegProbe.available,
        ffmpegStatus: ffmpegProbe.status,
      },
      network: {
        vpnCapabilityMounted: deps.container.hasProviders("dev.tantalar.capability.vpn-binding"),
      },
    };
  });

  /**
   * Support bundle: preview sections then export. Media titles, file names
   * and folder paths are left out unless includeMediaNames is explicitly
   * requested.
   */
  app.get("/api/v1/system/support-bundle/preview", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const sections = [
      "versions",
      "module-states",
      "configuration-shape",
      "recent-events-redacted",
      "storage",
      "transcoder",
    ];
    return { sections, mediaNamesRedacted: true, secretsRedacted: true };
  });

  app.post("/api/v1/system/support-bundle", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const body = (request.body ?? {}) as { includeMediaNames?: boolean };
    let recentEvents = "";
    try {
      const rows = await db.selectFrom("events").selectAll().select(jsonText("payload")).orderBy("occurredAt desc").limit(100).execute();
      recentEvents = rows
        .map((r) => `${r.occurredAt} ${r.type} producer=${r.producer} payload=${body.includeMediaNames ? redactSupportText(r.payload) : supportEventFields(r.payload)}`)
        .join("\n");
    } catch {
      recentEvents = "(event log unavailable)";
    }
    // Config shape: keys only — values may hold hostnames/secrets.
    let configShape: string[] = [];
    try {
      const raw = await readFile(join(deps.dataDir, "..", "config", "tantalar.yaml"), "utf8").catch(() =>
        readFile("/config/tantalar.yaml", "utf8").catch(() => ""),
      );
      // Key names only: values can hold addresses, host names and proxy policy.
      configShape = raw
        .split("\n")
        .filter((l) => /^\s*[a-z_]+:/.test(l))
        .map((l) => `${l.trim().split(":")[0]}:`);
    } catch {
      configShape = ["(config unreadable)"];
    }
    let mediaNames = "(redacted)";
    if (body.includeMediaNames) {
      const rows = await db.selectFrom("media_catalog").select(["itemKey"]).limit(20).execute();
      mediaNames = rows.map((r) => r.itemKey).join(", ");
    }
    const ffmpegProbe = await probeFfmpeg("availability");
    const bundle = {
      generatedAt: new Date().toISOString(),
      versions: {
        tantalar: getVersionMetadata(),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      moduleStates: deps.supervisor.list().map((p) => ({ id: p.manifest.id, state: p.state, restarts: p.restartCount })),
      configurationShape: configShape,
      recentEventsRedacted: redactSupportText(recentEvents),
      storage: {
        dataDir: body.includeMediaNames ? deps.dataDir : "(redacted)",
        dialect: deps.sqlitePath ? "sqlite" : "postgres-or-unavailable",
      },
      transcoder: { ffmpegAvailable: ffmpegProbe.available, ffmpegStatus: ffmpegProbe.status },
      mediaNames,
    };
    await audit(admin, "system.support-bundle.exported", "system", "support-bundle", {
      includeMediaNames: body.includeMediaNames === true,
    });
    return { bundle };
  });

  // ---- Film lists (IMDb, Trakt, RSS subscriptions) ----------------------

  const filmListFailure = (reply: any, err: unknown) => {
    if (err instanceof FilmListValidationError) return reply.code(400).send({ error: err.message });
    if (err instanceof FilmListNotFoundError) return reply.code(404).send({ error: err.message });
    return reply.code(502).send({ error: err instanceof Error ? err.message : "Film list request failed." });
  };

  const requireFilmLists = (reply: any): FilmListService | null => {
    if (!deps.filmLists) {
      void reply.code(503).send({ error: "Film lists are unavailable." });
      return null;
    }
    return deps.filmLists;
  };

  app.get("/api/v1/film-lists", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const service = requireFilmLists(reply);
    if (!service) return;
    const statusParam = typeof request.query?.status === "string" ? request.query.status : undefined;
    const status = statusParam === "pending_review" || statusParam === "approved" || statusParam === "dismissed"
      ? statusParam
      : undefined;
    const listId = typeof request.query?.listId === "string" && request.query.listId.trim()
      ? request.query.listId.trim()
      : undefined;
    const [lists, reviewQueue, runs] = await Promise.all([
      service.listConfigs(),
      service.listReviewQueue(status),
      service.listRuns(listId),
    ]);
    return { lists, reviewQueue, runs };
  });

  app.post("/api/v1/film-lists", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const service = requireFilmLists(reply);
    if (!service) return;
    try {
      const list = await service.createList((request.body ?? {}) as never);
      await audit(admin, "film-lists.created", "film_list", list.id, { name: list.name, mode: list.mode, kind: list.source.kind });
      return reply.code(201).send({ list });
    } catch (err) {
      return filmListFailure(reply, err);
    }
  });

  app.put("/api/v1/film-lists/:id", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const service = requireFilmLists(reply);
    if (!service) return;
    const id = String((request.params as Record<string, string> | undefined)?.["id"] ?? "");
    try {
      const list = await service.updateList(id, (request.body ?? {}) as never);
      await audit(admin, "film-lists.updated", "film_list", list.id, { name: list.name, enabled: list.enabled, mode: list.mode });
      return { list };
    } catch (err) {
      return filmListFailure(reply, err);
    }
  });

  app.delete("/api/v1/film-lists/:id", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const service = requireFilmLists(reply);
    if (!service) return;
    const id = String((request.params as Record<string, string> | undefined)?.["id"] ?? "");
    const deleted = await service.deleteList(id);
    if (!deleted) return reply.code(404).send({ error: `Film list "${id}" not found` });
    await audit(admin, "film-lists.deleted", "film_list", id, {});
    return { deleted: true };
  });

  app.post("/api/v1/film-lists/preview", async (request: Req, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const service = requireFilmLists(reply);
    if (!service) return;
    try {
      const preview = await service.preview((request.body ?? {}) as never);
      return { preview };
    } catch (err) {
      return filmListFailure(reply, err);
    }
  });

  app.post("/api/v1/film-lists/:id/run", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const service = requireFilmLists(reply);
    if (!service) return;
    const id = String((request.params as Record<string, string> | undefined)?.["id"] ?? "");
    try {
      const run = await service.runList(id);
      await audit(admin, "film-lists.run", "film_list", id, {
        status: run.status,
        matchedCount: run.matchedCount,
        addedCount: run.addedCount,
        queuedCount: run.queuedCount,
      });
      return { run };
    } catch (err) {
      return filmListFailure(reply, err);
    }
  });

  app.post("/api/v1/film-lists/review/:id/approve", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const service = requireFilmLists(reply);
    if (!service) return;
    const id = String((request.params as Record<string, string> | undefined)?.["id"] ?? "");
    try {
      const item = await service.approveReviewItem(id);
      await audit(admin, "film-lists.review.approved", "film_list_review", id, {
        title: item.candidate.title,
        managedMovieId: item.managedMovieId,
      });
      return { item };
    } catch (err) {
      return filmListFailure(reply, err);
    }
  });

  app.post("/api/v1/film-lists/review/:id/dismiss", async (request: Req, reply: any) => {
    const admin = await requireAdmin(request, reply);
    if (!admin) return;
    const service = requireFilmLists(reply);
    if (!service) return;
    const id = String((request.params as Record<string, string> | undefined)?.["id"] ?? "");
    try {
      const item = await service.dismissReviewItem(id);
      await audit(admin, "film-lists.review.dismissed", "film_list_review", id, {
        title: item.candidate.title,
      });
      return { item };
    } catch (err) {
      return filmListFailure(reply, err);
    }
  });

}
