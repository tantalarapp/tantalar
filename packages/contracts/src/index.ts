/**
 * Canonical contracts for Tantalar (locked by ADR-0004/0006/0007/0008).
 * Protobuf wire format is canonical for the plugin transport; the TypeScript
 * types below are the in-process canonical shapes and mirror
 * ./proto/tantalar/plugin/v1/plugin.proto (the IDL is normative; ADR-0004).
 */
export const PROTOCOL_VERSION = 1;

/** Event envelope per ADR-0007. Immutable after append. */
export interface EventEnvelope {
  readonly schemaVersion: 1;
  readonly eventId: string; // UUIDv7 (ADR-0008)
  readonly type: string; // reverse-DNS, e.g. dev.tantalar.event.plugin.mounted
  readonly occurredAt: string; // ISO-8601 UTC
  readonly producer: string; // e.g. "core" or plugin id
  readonly subject?: string;
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly payload: Record<string, unknown>;
  readonly metadata?: Record<string, unknown>;
}

/** Plugin manifest per ADR-0006 (mirrors proto Manifest). */
export interface PluginManifest {
  readonly id: string; // reverse-DNS, e.g. dev.tantalar.plugin.hello-world
  readonly version: string;
  readonly protocolVersion: number;
  readonly provides: readonly string[]; // capability names (reverse-DNS)
  readonly requires: readonly string[];
  readonly subscriptions: readonly string[]; // event type prefixes
  readonly entry: {
    readonly command: string;
    readonly args?: readonly string[];
  };
}

/** Canonical API key scopes accepted by Tantalar. Unknown scopes fail closed. */
export const API_KEY_SCOPES = [
  "events.read",
  "operations.read",
  "config.read",
  "plugins.read",
  "plugins.invoke",
  "library.read",
  "library.write",
  "acquisition.read",
  "acquisition.write",
  "queue.read",
  "queue.write",
  "serving.read",
  "serving.write",
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Core-owned capability and event names. */
export const CapabilityNames = {
  EventEmit: "dev.tantalar.capability.event.emit",
  SchedulerRegister: "dev.tantalar.capability.scheduler.register",
  Log: "dev.tantalar.capability.log",
  /** Narrow key validation for plugins (mcp-server §3). */
  AuthIntrospection: "dev.tantalar.capability.auth.introspection",
  /** MCP surfaces. Core re-verifies caller identity, scopes and mutation policy. */
  McpActivityRead: "dev.tantalar.capability.mcp.activity.read",
  McpOperationRead: "dev.tantalar.capability.mcp.operation.read",
  McpConfigRead: "dev.tantalar.capability.mcp.config.read",
  McpLibraryRead: "dev.tantalar.capability.mcp.library.read",
  McpLibraryWrite: "dev.tantalar.capability.mcp.library.write",
  McpAcquisitionRead: "dev.tantalar.capability.mcp.acquisition.read",
  McpAcquisitionWrite: "dev.tantalar.capability.mcp.acquisition.write",
  McpQueueRead: "dev.tantalar.capability.mcp.queue.read",
  McpQueueWrite: "dev.tantalar.capability.mcp.queue.write",
  McpServingRead: "dev.tantalar.capability.mcp.serving.read",
  McpServingWrite: "dev.tantalar.capability.mcp.serving.write",
  /**
   * Acquisition domain. The indexer and download-client
   * capabilities are provided by provider plugins (fixtures first-party);
   * the release-comparer is built-in-provided and replaceable;
   * tracker rules live ONLY in tracker plugins (ADR-0015) and the VPN
   * binding capability is provided by the vpn-manager plugin.
   */
  Indexer: "dev.tantalar.capability.indexer",
  DownloadClient: "dev.tantalar.capability.download-client",
  /**
   * Core counts each request for a release file at its indexer (operations:
   * begin, answered, paused). A download client reaches it through
   * `ctx.releaseRequest` of the SDK, directly before it asks for the file.
   */
  ReleaseRequests: "dev.tantalar.capability.release-requests",
  ReleaseComparer: "dev.tantalar.capability.release-comparer",
  TrackerRules: "dev.tantalar.capability.tracker.rules",
  VpnBinding: "dev.tantalar.capability.vpn-binding",
  /**
   * Library domain. The importer/post-processor and the
   * metadata-provider are plugin-provided capabilities; the built-in
   * TMDB/TVDB plugin supplies metadata and is replaceable.
   */
  Importer: "dev.tantalar.capability.importer",
  MetadataProvider: "dev.tantalar.capability.metadata-provider",
} as const;

export const EventTypes = {
  PluginMounted: "dev.tantalar.event.plugin.mounted",
  PluginUnmounted: "dev.tantalar.event.plugin.unmounted",
  PluginCrashed: "dev.tantalar.event.plugin.crashed",
  PluginRestarted: "dev.tantalar.event.plugin.restarted",
  PluginFailed: "dev.tantalar.event.plugin.failed",
  CapabilityRegistered: "dev.tantalar.event.capability.registered",
  CapabilityRevoked: "dev.tantalar.event.capability.revoked",
  SchedulerJobFired: "dev.tantalar.event.scheduler.job.fired",
  ServerBooted: "dev.tantalar.event.server.booted",
  SystemLoadChanged: "dev.tantalar.event.system.load.changed",
  /** MCP audit trail (mcp-server.md §8) — one immutable event per call. */
  McpCall: "dev.tantalar.event.mcp.call",
  WebhookDelivery: "dev.tantalar.event.webhook.delivery",
  /**
   * Acquisition domain.
   * Search and grab events; download progress/completed are emitted by
   * download-client plugins (downloader abstraction).
   */
  IndexerSearched: "dev.tantalar.event.indexer.searched",
  ReleaseGrabbed: "dev.tantalar.event.release.grabbed",
  /**
   * Acquisition intelligence.
   * Every step of the grab path is an event: candidate set → comparison
   * verdict → grab decision → client dispatch; plus download lifecycle and
   * VPN tunnel health.
   */
  ComparisonVerdict: "dev.tantalar.event.comparison.verdict",
  GrabDecision: "dev.tantalar.event.grab.decision",
  DispatchGateChecked: "dev.tantalar.event.dispatch.gate.checked",
  ClientDispatch: "dev.tantalar.event.client.dispatch",
  DownloadQueued: "dev.tantalar.event.download.queued",
  DownloadProgress: "dev.tantalar.event.download.progress",
  DownloadCompleted: "dev.tantalar.event.download.completed",
  DownloadFailed: "dev.tantalar.event.download.failed",
  BlacklistAdded: "dev.tantalar.event.blacklist.added",
  TunnelHealthChanged: "dev.tantalar.event.tunnel.health.changed",
  /**
   * Automation domain (series + movies plugins). Monitoring and
   * wanted-list lifecycle events; acquisition itself flows through the
   * existing grab-path events above.
   */
  SeriesAdded: "dev.tantalar.event.series.added",
  SeriesMonitoringChanged: "dev.tantalar.event.series.monitoring.changed",
  SeriesEpisodeSearched: "dev.tantalar.event.series.episode.searched",
  MovieAdded: "dev.tantalar.event.movie.added",
  MovieMonitoringChanged: "dev.tantalar.event.movie.monitoring.changed",
  MovieScanCompleted: "dev.tantalar.event.movie.scan.completed",
  MovieAcquired: "dev.tantalar.event.movie.acquired",
  /**
   * Library domain. Every
   * import/upgrade/metadata step is an event; `*.import.started` carries the
   * correlationId so a full import chain reconstructs from the log.
   */
  ImportStarted: "dev.tantalar.event.import.started",
  ImportCompleted: "dev.tantalar.event.import.completed",
  ImportFailed: "dev.tantalar.event.import.failed",
  UpgradeReplaced: "dev.tantalar.event.upgrade.replaced",
  MetadataRefreshed: "dev.tantalar.event.metadata.refreshed",
  /**
   * Serving domain. Playback and
   * transcode-session lifecycle; every access decision is traced.
   */
  PlaybackStarted: "dev.tantalar.event.playback.started",
  PlaybackProgress: "dev.tantalar.event.playback.progress",
  PlaybackEnded: "dev.tantalar.event.playback.ended",
  PlaybackPolicyUpdated: "dev.tantalar.event.playback.policy.updated",
  TranscodeSessionOpened: "dev.tantalar.event.transcode.session.opened",
  TranscodeSessionClosed: "dev.tantalar.event.transcode.session.closed",
  /**
   * Library management. Every library mutation and
   * catalog change emits a traceable event; `library.media.deleted` fires
   * ONLY on the explicit confirmDeleteMedia path — never on library removal.
   */
  LibraryCreated: "dev.tantalar.event.library.created",
  LibraryEdited: "dev.tantalar.event.library.edited",
  LibraryRemoved: "dev.tantalar.event.library.removed",
  LibraryEnabledChanged: "dev.tantalar.event.library.enabled.changed",
  LibraryValidated: "dev.tantalar.event.library.validated",
  LibraryRescanCompleted: "dev.tantalar.event.library.rescan.completed",
  MediaCataloged: "dev.tantalar.event.media.cataloged",
  MediaDeleted: "dev.tantalar.event.library.media.deleted",
  /**
   * Provider health, discovery, and decision
   * history. Provider failures and rate-limit states are events so operator
   * surfaces stay truthful; every accepted OR rejected release decision is
   * an immutable event with human-readable reasons.
   */
  IndexerProviderError: "dev.tantalar.event.indexer.provider.error",
  IndexerCapsRefreshed: "dev.tantalar.event.indexer.caps.refreshed",
  MetadataSearchCompleted: "dev.tantalar.event.metadata.search.completed",
  ReleaseDecisionRecorded: "dev.tantalar.event.release.decision.recorded",
  /**
   * Visual Flows. Definition lifecycle events carry
   * ids and names only, never definitions or secrets; run events are emitted
   * by the flow engine.
   */
  FlowCreated: "dev.tantalar.event.flow.created",
  FlowUpdated: "dev.tantalar.event.flow.updated",
  FlowDeleted: "dev.tantalar.event.flow.deleted",
  FlowRunStarted: "dev.tantalar.event.flow.run.started",
  FlowRunCompleted: "dev.tantalar.event.flow.run.completed",
  FlowRunFailed: "dev.tantalar.event.flow.run.failed",
  /** Structured note from the `action.tantalar.activity.note` block. */
  FlowActivityNote: "dev.tantalar.event.flow.activity.note",
  /** `action.tantalar.webhook.send`: delivered by the webhook plugin, which subscribes to all events. */
  FlowWebhookRequested: "dev.tantalar.event.flow.webhook.requested",
} as const;

// ---- Provider-neutral indexer schemas ------------------------------
//
// Canonical in-process shapes for `dev.tantalar.capability.indexer`
// operations (search, parse, limits). Plugins implement them via the public SDK.
// Provider-specific wire formats (Prowlarr definitions etc.) are adapted by
// adapter plugins only — core never parses tracker/indexer formats.

/** Which mode produced a query. Automatic = unattended wanted-list search. */
export type IndexerQueryMode = "automatic" | "interactive";

/** Category of content a release represents (mirrors common indexer caps). */
export type ReleaseKind = "nzb" | "torrent";

export interface IndexerLimits {
  /** Max automatic searches per rolling window; 0 = unlimited. */
  readonly maxSearchesPerWindow: number;
  readonly windowMs: number;
  /** Provider retention window in days: releases older than this have expired. */
  readonly retentionDays: number;
}

/**
 * Normalized search request. `query` is the free-text needle; `categories`
 * are indexer-agnostic numeric categories (2000 TV, 2030 anime, …) so no
 * provider vocabulary leaks into core.
 */
export interface IndexerQuery {
  readonly mode: IndexerQueryMode;
  readonly query: string;
  readonly categories?: readonly number[];
  /** Optional operator-defined indexer groups. */
  readonly tags?: readonly string[];
  readonly limit?: number;
  /** Correlation id propagated onto every emitted event for this search. */
  readonly correlationId?: string;
}

/** A single normalized search result (release). */
export interface IndexedRelease {
  readonly guid: string;
  readonly title: string;
  readonly kind: ReleaseKind;
  /** Direct download URL or magnet link, per `kind`. */
  readonly downloadUrl: string;
  readonly infoUrl?: string;
  readonly sizeBytes: number;
  readonly publishedAt: string; // ISO-8601 UTC
  readonly seeders?: number;
  readonly leechers?: number;
  /** Provider-reported language code or name when available. */
  readonly language?: string;
  readonly categories: readonly number[];
  readonly indexerId: string;
}

export interface IndexerSearchResult {
  readonly releases: readonly IndexedRelease[];
  /** True when the indexer reports more results exist beyond this page. */
  readonly hasMore: boolean;
  /** Rate/retention state after this query, for the caller's accounting. */
  readonly remainingInWindow: number | null;
}

/** Structured indexer failure codes — stable, non-provider strings. */
export type IndexerErrorCode =
  | "rate_limited"
  | "retention_blocked"
  | "auth_failed"
  | "unavailable"
  | "invalid_query"
  | "parse_error";

export class IndexerError extends Error {
  readonly code: IndexerErrorCode;
  constructor(code: IndexerErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "IndexerError";
  }
}

/** Validate + normalize an incoming query; throws IndexerError on bad input. */
export function validateIndexerQuery(input: unknown): IndexerQuery {
  const q = input as Partial<IndexerQuery>;
  if (!q || typeof q !== "object") throw new IndexerError("invalid_query", "query must be an object");
  if (q.mode !== "automatic" && q.mode !== "interactive")
    throw new IndexerError("invalid_query", "query.mode must be automatic or interactive");
  if (typeof q.query !== "string" || q.query.trim().length === 0)
    throw new IndexerError("invalid_query", "query.query must be a non-empty string");
  if (q.categories !== undefined && (!Array.isArray(q.categories) || !q.categories.every((c) => Number.isInteger(c))))
    throw new IndexerError("invalid_query", "query.categories must be integers");
  if (q.tags !== undefined && (!Array.isArray(q.tags) || !q.tags.every((tag) => typeof tag === "string" && tag.length <= 40)))
    throw new IndexerError("invalid_query", "query.tags must be short strings");
  if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1))
    throw new IndexerError("invalid_query", "query.limit must be a positive integer");
  return {
    mode: q.mode,
    query: q.query,
    ...(q.categories !== undefined ? { categories: q.categories } : {}),
    ...(q.tags !== undefined ? { tags: q.tags } : {}),
    ...(q.limit !== undefined ? { limit: q.limit } : {}),
    ...(q.correlationId !== undefined ? { correlationId: q.correlationId } : {}),
  };
}

/** Validate a normalized release shape coming back from any provider plugin. */
export function validateIndexedRelease(input: unknown): IndexedRelease {
  const r = input as Partial<IndexedRelease>;
  if (!r || typeof r !== "object") throw new IndexerError("parse_error", "release must be an object");
  if (typeof r.guid !== "string" || r.guid.length === 0)
    throw new IndexerError("parse_error", "release.guid required");
  if (typeof r.title !== "string" || r.title.length === 0)
    throw new IndexerError("parse_error", "release.title required");
  if (r.kind !== "nzb" && r.kind !== "torrent") throw new IndexerError("parse_error", "release.kind invalid");
  if (typeof r.downloadUrl !== "string" || r.downloadUrl.length === 0)
    throw new IndexerError("parse_error", "release.downloadUrl required");
  if (!Number.isFinite(r.sizeBytes) || (r.sizeBytes ?? -1) < 0)
    throw new IndexerError("parse_error", "release.sizeBytes invalid");
  if (typeof r.publishedAt !== "string" || Number.isNaN(Date.parse(r.publishedAt)))
    throw new IndexerError("parse_error", "release.publishedAt must be ISO-8601");
  if (!Array.isArray(r.categories)) throw new IndexerError("parse_error", "release.categories must be an array");
  if (typeof r.indexerId !== "string" || r.indexerId.length === 0)
    throw new IndexerError("parse_error", "release.indexerId required");
  if (r.language !== undefined && (typeof r.language !== "string" || r.language.length > 40))
    throw new IndexerError("parse_error", "release.language invalid");
  return r as IndexedRelease;
}

export function isReverseDns(name: string): boolean {
  return /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*){2,}$/.test(name);
}

// ---- Semver + contract compatibility (ADR-0004) -----------------------------

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

export function parseSemver(version: string): { major: number; minor: number; patch: number } | null {
  const m = SEMVER_RE.exec(version);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function isValidSemver(version: string): boolean {
  return parseSemver(version) !== null;
}

/**
 * Contract compatibility rule: same major required; a host may serve plugins
 * built against an older MINOR of the same major (host.minor >= plugin.minor).
 * Any major mismatch is incompatible and must be rejected at handshake.
 */
export function isContractCompatible(hostVersion: number, pluginVersion: number): boolean {
  if (!Number.isInteger(hostVersion) || !Number.isInteger(pluginVersion)) return false;
  if (hostVersion !== pluginVersion) return false;
  return true;
}

// ---- Envelope / manifest validation -----------------------------------------

export function validateEnvelope(input: unknown): EventEnvelope {
  const e = input as Partial<EventEnvelope>;
  if (!e || typeof e !== "object") throw new Error("envelope: not an object");
  if (e.schemaVersion !== 1) throw new Error("envelope: schemaVersion must be 1");
  if (typeof e.eventId !== "string" || !/^[0-9a-f-]{36}$/.test(e.eventId))
    throw new Error("envelope: eventId must be a UUID");
  if (typeof e.type !== "string" || !isReverseDns(e.type))
    throw new Error(`envelope: type must be reverse-DNS, got ${String(e.type)}`);
  if (typeof e.occurredAt !== "string" || Number.isNaN(Date.parse(e.occurredAt)))
    throw new Error("envelope: occurredAt must be ISO-8601");
  if (typeof e.producer !== "string" || e.producer.length === 0)
    throw new Error("envelope: producer required");
  if (typeof e.payload !== "object" || e.payload === null)
    throw new Error("envelope: payload must be an object");
  if (e.correlationId !== undefined && typeof e.correlationId !== "string")
    throw new Error("envelope: correlationId must be a string");
  if (e.causationId !== undefined && typeof e.causationId !== "string")
    throw new Error("envelope: causationId must be a string");
  return e as EventEnvelope;
}

const RESERVED_CAPABILITY_PREFIX = "dev.tantalar.capability.";

export function validateManifest(input: unknown): PluginManifest {
  const m = input as Partial<PluginManifest>;
  if (!m || typeof m !== "object") throw new Error("manifest: not an object");
  if (typeof m.id !== "string" || !isReverseDns(m.id))
    throw new Error(`manifest: id must be reverse-DNS, got ${String(m.id)}`);
  if (typeof m.version !== "string" || !isValidSemver(m.version))
    throw new Error("manifest: version must be valid semver (ADR-0004)");
  if (m.protocolVersion !== PROTOCOL_VERSION)
    throw new Error(`manifest: protocolVersion must be ${PROTOCOL_VERSION}`);
  if (!Array.isArray(m.provides) || m.provides.length === 0)
    throw new Error("manifest: provides must list at least one capability");
  if (!m.provides.every((c) => typeof c === "string" && isReverseDns(c)))
    throw new Error("manifest: provides must be reverse-DNS capability names");
  if (!Array.isArray(m.requires) || !m.requires.every((c) => typeof c === "string" && isReverseDns(c)))
    throw new Error("manifest: requires must be reverse-DNS capability names");
  if (!Array.isArray(m.subscriptions) || !m.subscriptions.every((s) => typeof s === "string"))
    throw new Error("manifest: subscriptions must be event type prefixes");
  // Identifier-collision guard: a plugin may not declare
  // the same capability twice, nor provide and require the same name.
  const provides: readonly string[] = m.provides ?? [];
  const requires: readonly string[] = m.requires ?? [];
  const dupProvide = provides.find((c, i) => provides.indexOf(c) !== i);
  if (dupProvide) throw new Error(`manifest: duplicate provided capability ${dupProvide}`);
  const overlap = provides.find((c) => requires.includes(c));
  if (overlap) throw new Error(`manifest: ${overlap} both provided and required`);
  if (!m.entry || typeof m.entry.command !== "string")
    throw new Error("manifest: entry.command required");
  // Path-traversal guard: the entry command resolves inside the package.
  if (
    m.entry.command.includes("..") ||
    (Array.isArray(m.entry.args) && m.entry.args.some((a) => typeof a === "string" && a.includes("..")))
  ) {
    throw new Error("manifest: entry must not contain path traversal");
  }
  void RESERVED_CAPABILITY_PREFIX;
  return m as unknown as PluginManifest;
}

/** UUIDv7 generator (ADR-0008): the time, then the random part of a version 4 UUID. Not for a page without HTTPS, which has no `randomUUID`. */
export function uuidv7(now: number = Date.now()): string {
  const time = now.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`;
}

// ---- Download-client schemas ---------------------------------------
//
// Provider-neutral shapes for `dev.tantalar.capability.download-client`
// (operations: add, status, pause, resume, remove). Plugins adapt qBittorrent,
// SABnzbd, or fixtures to this schema; core never speaks client wire formats.

/** Normalized download lifecycle states (fixture + real clients map onto these). */
export type DownloadState =
  | "queued"
  | "downloading"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export interface DownloadRequest {
  readonly versionId?: string;
  /** Stable id for the wanted item this download serves. */
  readonly itemKey: string;
  readonly title: string;
  readonly kind: ReleaseKind;
  /** Direct URL or magnet, per `kind`. Never contains credentials. */
  readonly sourceUrl: string;
  /** A site file gave the link, so it must not lead to a private address. */
  readonly publicOnly?: boolean;
  /** Optional tracker plugin id; enables announce-safety and seed-goal checks. */
  readonly trackerId?: string;
  /** Correlation id propagated through all emitted events. */
  readonly correlationId?: string;
}

export interface DownloadStatus {
  readonly downloadId: string;
  readonly itemKey: string;
  readonly state: DownloadState;
  /** 0..100 */
  readonly progressPercent: number;
  readonly sizeBytes: number;
  /** Exact transferred bytes, when supported by the provider. */
  readonly receivedBytes?: number;
  readonly error?: string;
  /**
   * Present while a queued download waits for free space. `requiredBytes` is
   * the free space that the stage needs now, with the reserve and the other
   * active downloads. The provider continues the download by itself.
   */
  readonly spaceWait?: DownloadSpaceWait;
  /**
   * What the provider does now with an active or waiting job, from the
   * provider's own tools. Absent when the provider does not report it. It
   * never changes `state`, so controls stay the same.
   */
  readonly activity?: DownloadActivity;
  /**
   * Article counts of an active Usenet job that missed articles: checked of
   * total, and how many no server delivered intact. Counts only, no names.
   */
  readonly articles?: DownloadArticles;
  /**
   * Result of the availability sample before a Usenet transfer. It says only
   * whether servers list the sampled articles, not whether the data is intact.
   */
  readonly availability?: DownloadAvailability;
}

export interface DownloadAvailability {
  readonly sampled: number;
  readonly missing: number;
}

function validAvailability(input: unknown): DownloadAvailability | undefined {
  const { sampled, missing } = (input ?? {}) as Partial<DownloadAvailability>;
  if (!Number.isSafeInteger(sampled) || !Number.isSafeInteger(missing) || missing! < 0 || sampled! < missing!) return undefined;
  return { sampled: sampled!, missing: missing! };
}

export interface DownloadArticles {
  readonly checked: number;
  readonly total: number;
  readonly missing: number;
}

function validArticles(input: unknown): DownloadArticles | undefined {
  const a = input as Partial<DownloadArticles> | null;
  if (!a || typeof a !== "object") return undefined;
  const { checked, total, missing } = a;
  if (![checked, total, missing].every(n => Number.isSafeInteger(n) && (n as number) >= 0)) return undefined;
  if (checked! > total! || missing! > checked!) return undefined;
  return { checked: checked!, total: total!, missing: missing! };
}

/**
 * Post-processing work of a download, and the time and progress of the
 * current phase. `percent` is present only when a tool reports a real
 * measure; it restarts at each step.
 */
export interface DownloadActivity {
  readonly phase: DownloadActivityPhase;
  readonly step?: DownloadActivityStep;
  /** Time since the phase started, in this provider process. */
  readonly elapsedMs: number;
  /** 0..100 of the current step, only from real tool output or byte counts. */
  readonly percent?: number;
}

export type DownloadActivityPhase = "verifying" | "repairing" | "extracting" | "waiting";
export type DownloadActivityStep = "checksums" | "preparing" | "loading" | "scanning" | "constructing" | "solving" | "rebuilding" | "rechecking" | "processing";

const ACTIVITY_PHASES = new Set<string>(["verifying", "repairing", "extracting", "waiting"]);
const ACTIVITY_STEPS = new Set<string>(["checksums", "preparing", "loading", "scanning", "constructing", "solving", "rebuilding", "rechecking", "processing"]);

function validActivity(input: unknown): DownloadActivity | undefined {
  const a = input as Partial<DownloadActivity> | null;
  // Activity is presentation only: drop an invalid value instead of failing the status.
  if (!a || typeof a !== "object" || !ACTIVITY_PHASES.has(a.phase as string)) return undefined;
  if (typeof a.elapsedMs !== "number" || !Number.isFinite(a.elapsedMs) || a.elapsedMs < 0) return undefined;
  const step = ACTIVITY_STEPS.has(a.step as string) ? a.step : undefined;
  const percent = typeof a.percent === "number" && Number.isFinite(a.percent) && a.percent >= 0 && a.percent <= 100
    ? Math.floor(a.percent * 10) / 10 : undefined;
  return {
    phase: a.phase!,
    ...(step ? { step } : {}),
    elapsedMs: Math.min(Math.round(a.elapsedMs), 365 * 86_400_000),
    ...(percent !== undefined ? { percent } : {}),
  };
}

export interface DownloadSpaceWait {
  readonly stage: "download" | "repair" | "extract";
  readonly requiredBytes: number;
  readonly availableBytes: number;
}

const SPACE_WAIT_STAGES = new Set(["download", "repair", "extract"]);

/** Queue warnings that start with this text describe the current space wait. Only the latest one applies. */
export const SPACE_WAIT_WARNING_PREFIX = "Waiting for free space";

const SPACE_WAIT_ACTIONS: Record<DownloadSpaceWait["stage"], string> = {
  download: "download",
  repair: "repair",
  extract: "extract",
};

/** Same units and rounding as the byte counts in Downloads, so the numbers in one row compare directly. */
function queueBytes(bytes: number): string {
  if (bytes < 1_024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = bytes;
  let unit = -1;
  do { amount /= 1_024; unit += 1; } while (amount >= 1_024 && unit < units.length - 1);
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`;
}

/**
 * Reviewed queue text for a space wait. It holds no provider text and no path.
 * "Needs" includes the reserve and the other active downloads; the plugin log gives each part.
 */
export function spaceWaitWarning(wait: DownloadSpaceWait): string {
  return `${SPACE_WAIT_WARNING_PREFIX} to ${SPACE_WAIT_ACTIONS[wait.stage]}. ` +
    `Needs ${queueBytes(wait.requiredBytes)}, ${queueBytes(wait.availableBytes)} free. Continues automatically.`;
}

function validSpaceWait(input: unknown): DownloadSpaceWait {
  const wait = input as Partial<DownloadSpaceWait> | null;
  if (!wait || typeof wait !== "object" || !SPACE_WAIT_STAGES.has(wait.stage as string)
    || !Number.isSafeInteger(wait.requiredBytes) || wait.requiredBytes! < 0
    || !Number.isSafeInteger(wait.availableBytes) || wait.availableBytes! < 0) {
    throw new DownloadClientError("invalid_request", "download status spaceWait is invalid");
  }
  return { stage: wait.stage!, requiredBytes: wait.requiredBytes!, availableBytes: wait.availableBytes! };
}

/**
 * Reviewed queue text for each cause of a failed archive extraction. Providers
 * send only the code, in the error `Archive extraction failed [code]: ...`.
 */
export const EXTRACTION_FAILURE_REASONS = {
  damaged: "The download finished, but the archive is damaged. Search for another release.",
  "damaged-verified": "The archive matches its PAR2 data but does not extract. Search for another release.",
  incomplete: "The archive set is missing a volume. Search for another release.",
  unsupported: "7-Zip does not support the compression method of this archive. Search for another release.",
  "no-rar": "The installed 7-Zip cannot extract this RAR archive. Install the official 7-Zip build, restart Tantalar, then retry.",
  password: "This archive requires a password. Search for an unencrypted release.",
  unsafe: "The archive has unsafe or invalid contents and was not extracted. Search for another release.",
  stalled: "Extraction made no progress for 30 minutes and was stopped. Check the download disk, then retry.",
  "list-timeout": "7-Zip could not list the archive in 60 seconds. Check the download disk, then retry.",
  stopped: "The system stopped 7-Zip before it finished. Check the server memory, then retry.",
  memory: "7-Zip needs more memory to extract this archive. Free server memory, then retry.",
  storage: "The extracted files could not be written. Check free space and folder permissions, then retry.",
  conflict: "An extracted file conflicts with a different file in the download folder. Search for another release.",
  unknown: "Extraction failed for an unknown reason. The plugin log has the 7-Zip exit code. Retry or search for another release.",
} as const;

export type ExtractionFailureCode = keyof typeof EXTRACTION_FAILURE_REASONS;

/** The queue text for a provider extraction error, or undefined for any other error. */
export function extractionFailureReason(error: string): string | undefined {
  const code = /^Archive extraction failed \[([a-z-]+)\]/.exec(error)?.[1];
  if (code === undefined) return undefined;
  return Object.hasOwn(EXTRACTION_FAILURE_REASONS, code)
    ? EXTRACTION_FAILURE_REASONS[code as ExtractionFailureCode] : EXTRACTION_FAILURE_REASONS.unknown;
}

/**
 * Optional `transfer-usage` operation of a download client. Counters are bytes
 * received from the network since `session` started. A new session id means
 * that the counters started again from zero (plugin restart). Keys and names
 * identify a configured provider or a torrent source; they never hold hosts
 * with credentials, user names or passwords.
 */
export interface TransferUsageCounter {
  readonly kind: "usenet" | "torrent";
  /** Stable per plugin, for example a Usenet server id or a tracker host. */
  readonly key: string;
  /** Display name, for example the Usenet server name. */
  readonly name: string;
  readonly bytes: number;
}

export interface TransferUsageReport {
  readonly session: string;
  readonly counters: readonly TransferUsageCounter[];
}

const TRANSFER_TEXT = /^[^\0\r\n]{1,200}$/;
/** Upper bound on counters in one report, so a faulty client cannot grow core memory. */
export const MAX_TRANSFER_COUNTERS = 64;
const OTHER_TRANSFER_KEY = "~other";

export function validateTransferUsageReport(input: unknown): TransferUsageReport {
  const r = input as Partial<TransferUsageReport>;
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("transfer usage must be an object");
  if (typeof r.session !== "string" || !TRANSFER_TEXT.test(r.session)) throw new Error("transfer usage session required");
  if (!Array.isArray(r.counters) || r.counters.length > MAX_TRANSFER_COUNTERS) throw new Error("transfer usage counters invalid");
  const keys = new Set<string>();
  const counters = r.counters.map((value): TransferUsageCounter => {
    const c = value as Partial<TransferUsageCounter>;
    if (!c || typeof c !== "object") throw new Error("transfer usage counter must be an object");
    if (c.kind !== "usenet" && c.kind !== "torrent") throw new Error("transfer usage kind invalid");
    if (typeof c.key !== "string" || !TRANSFER_TEXT.test(c.key)) throw new Error("transfer usage key invalid");
    if (typeof c.name !== "string" || !TRANSFER_TEXT.test(c.name)) throw new Error("transfer usage name invalid");
    if (!Number.isSafeInteger(c.bytes) || (c.bytes as number) < 0) throw new Error("transfer usage bytes invalid");
    if (keys.has(c.key)) throw new Error("transfer usage key duplicated");
    keys.add(c.key);
    return { kind: c.kind, key: c.key, name: c.name, bytes: c.bytes as number };
  });
  return { session: r.session, counters };
}

/**
 * In-process byte counter for a download client. `add` runs on the hot path,
 * so it only adds to a number. `report` gives the `transfer-usage` result.
 */
export class TransferMeter {
  readonly session: string;
  readonly #counters = new Map<string, { kind: TransferUsageCounter["kind"]; name: string; bytes: number }>();

  constructor(session: string = globalThis.crypto.randomUUID()) {
    this.session = session;
  }

  add(kind: TransferUsageCounter["kind"], key: string, name: string, bytes: number): void {
    if (!(bytes > 0) || !Number.isFinite(bytes)) return;
    const counter = this.#counters.get(key);
    if (counter) {
      counter.bytes += bytes;
      counter.name = name;
    } else if (this.#counters.size < MAX_TRANSFER_COUNTERS - 1) {
      this.#counters.set(key, { kind, name, bytes });
    } else {
      // Keep the bytes when the list is full: the last slot collects all other providers.
      const other = this.#counters.get(OTHER_TRANSFER_KEY) ?? { kind, name: "Other providers", bytes: 0 };
      other.bytes += bytes;
      this.#counters.set(OTHER_TRANSFER_KEY, other);
    }
  }

  report(): TransferUsageReport {
    return {
      session: this.session,
      counters: [...this.#counters].map(([key, c]) => ({ kind: c.kind, key, name: c.name, bytes: Math.floor(c.bytes) })),
    };
  }
}

/**
 * The download speed limit of one provider: a Usenet server, or the torrent peers together.
 * `id` and `name` are the same as in the transfer usage counters. 0 is no limit.
 */
export interface ProviderSpeedLimit {
  readonly id: string;
  readonly name: string;
  readonly bytesPerSecond: number;
}

/** 100 KB/s. With less, one article for each connection of a Usenet server takes minutes. */
export const MIN_SPEED_LIMIT = 100 * 1024;

export function validateSpeedLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || (value !== 0 && value < MIN_SPEED_LIMIT)) {
    throw new DownloadClientError("invalid_request", `bytesPerSecond must be 0 (no limit) or an integer from ${MIN_SPEED_LIMIT}`);
  }
  return value;
}

export function validateSpeedLimits(input: unknown): readonly ProviderSpeedLimit[] {
  if (!Array.isArray(input)) throw new Error("speed limits must be an array");
  return input.map((value) => {
    const limit = (value ?? {}) as Partial<ProviderSpeedLimit>;
    if (typeof limit.id !== "string" || !TRANSFER_TEXT.test(limit.id)) throw new Error("speed limit id invalid");
    if (typeof limit.name !== "string" || !TRANSFER_TEXT.test(limit.name)) throw new Error("speed limit name invalid");
    return { id: limit.id, name: limit.name, bytesPerSecond: validateSpeedLimit(limit.bytesPerSecond) };
  });
}

export const DOWNLOAD_JOB_STATES: ReadonlySet<DownloadState> = new Set([
  "queued",
  "downloading",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);

export class DownloadClientError extends Error {
  readonly code: "invalid_request" | "unknown_download" | "unavailable" | "blocked" | "duplicate_release";
  constructor(code: "invalid_request" | "unknown_download" | "unavailable" | "blocked" | "duplicate_release", message: string) {
    super(message);
    this.code = code;
    this.name = "DownloadClientError";
  }
}

/** Plugin RPC preserves client error codes as a `code: message` prefix. */
export function isDownloadClientError(error: unknown, code: DownloadClientError["code"]): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; message?: unknown };
  return value.code === code || typeof value.message === "string" && value.message.startsWith(`${code}:`);
}

const GRAB_PAUSE = /^(?:blocked: )*(.*) No grabs before ((?:\+\d{2})?\d{4}-\d{2}-\d{2}T[\d:.]+Z)\.$/s;

/** The text of an error for a release file that an indexer cannot give before `until` (ISO). Only the text crosses the plugin protocol. */
export const grabPauseMessage = (cause: string, until: string): string => `${cause} No grabs before ${until}.`;

/** The cause and the end of such a pause, or null for another error. */
export function grabPauseOf(error: unknown): { cause: string; until: string } | null {
  const found = GRAB_PAUSE.exec(String((error as { message?: unknown } | null | undefined)?.message ?? ""));
  return found ? { cause: found[1]!, until: found[2]! } : null;
}

export function validateDownloadRequest(input: unknown): DownloadRequest {
  const r = input as Partial<DownloadRequest>;
  if (!r || typeof r !== "object") throw new DownloadClientError("invalid_request", "request must be an object");
  if (typeof r.itemKey !== "string" || r.itemKey.length === 0)
    throw new DownloadClientError("invalid_request", "itemKey required");
  if (typeof r.title !== "string" || r.title.length === 0)
    throw new DownloadClientError("invalid_request", "title required");
  if (r.kind !== "nzb" && r.kind !== "torrent")
    throw new DownloadClientError("invalid_request", "kind must be nzb or torrent");
  if (typeof r.sourceUrl !== "string" || r.sourceUrl.length === 0)
    throw new DownloadClientError("invalid_request", "sourceUrl required");
  if (r.versionId !== undefined && (typeof r.versionId !== "string" || !r.versionId.trim() || r.versionId.length > 100))
    throw new DownloadClientError("invalid_request", "versionId must be a non-empty string of at most 100 characters");
  return {
    ...(r.versionId !== undefined ? { versionId: r.versionId } : {}),
    itemKey: r.itemKey,
    title: r.title,
    kind: r.kind,
    sourceUrl: r.sourceUrl,
    ...(r.publicOnly === true ? { publicOnly: true } : {}),
    ...(r.trackerId !== undefined ? { trackerId: r.trackerId } : {}),
    ...(r.correlationId !== undefined ? { correlationId: r.correlationId } : {}),
  };
}

/** Validate untrusted state returned by an out-of-process download provider. */
export function validateDownloadStatus(
  input: unknown,
  expected: { itemKey?: string; downloadId?: string } = {},
): DownloadStatus {
  const r = input as Partial<DownloadStatus>;
  if (!r || typeof r !== "object" || Array.isArray(r)) {
    throw new DownloadClientError("invalid_request", "download status must be an object");
  }
  if (typeof r.downloadId !== "string" || r.downloadId.length === 0) {
    throw new DownloadClientError("invalid_request", "download status downloadId required");
  }
  if (typeof r.itemKey !== "string" || r.itemKey.length === 0) {
    throw new DownloadClientError("invalid_request", "download status itemKey required");
  }
  if (expected.downloadId !== undefined && r.downloadId !== expected.downloadId) {
    throw new DownloadClientError("invalid_request", "download status id mismatch");
  }
  if (expected.itemKey !== undefined && r.itemKey !== expected.itemKey) {
    throw new DownloadClientError("invalid_request", "download status item mismatch");
  }
  if (!DOWNLOAD_JOB_STATES.has(r.state as DownloadState)) {
    throw new DownloadClientError("invalid_request", "download status state invalid");
  }
  if (typeof r.progressPercent !== "number" || !Number.isFinite(r.progressPercent) || r.progressPercent < 0 || r.progressPercent > 100) {
    throw new DownloadClientError("invalid_request", "download status progress must be between 0 and 100");
  }
  if (typeof r.sizeBytes !== "number" || !Number.isSafeInteger(r.sizeBytes) || r.sizeBytes < 0) {
    throw new DownloadClientError("invalid_request", "download status size must be a non-negative safe integer");
  }
  if (r.error !== undefined && typeof r.error !== "string") {
    throw new DownloadClientError("invalid_request", "download status error must be a string");
  }
  if (r.receivedBytes !== undefined && (!Number.isSafeInteger(r.receivedBytes) || r.receivedBytes < 0)) {
    throw new DownloadClientError("invalid_request", "download status received bytes must be a non-negative safe integer");
  }
  return {
    downloadId: r.downloadId,
    itemKey: r.itemKey,
    state: r.state as DownloadState,
    progressPercent: r.progressPercent,
    sizeBytes: r.sizeBytes,
    ...(r.receivedBytes !== undefined ? { receivedBytes: r.receivedBytes } : {}),
    ...(r.error !== undefined ? { error: r.error.slice(0, 512) } : {}),
    ...(r.spaceWait !== undefined ? { spaceWait: validSpaceWait(r.spaceWait) } : {}),
    ...(validActivity(r.activity) ? { activity: validActivity(r.activity)! } : {}),
    ...(validArticles(r.articles) ? { articles: validArticles(r.articles)! } : {}),
    ...(validAvailability(r.availability) ? { availability: validAvailability(r.availability)! } : {}),
  };
}

// ---- Tracker rules ---------------------------------------------------
//
// Private trackers impose per-tracker obligations: minimum share ratio,
// minimum seed time, tag/limit policy, and safe-removal rules. Tantalar
// NEVER removes payload data before every obligation of the tracker that
// served the download passes. Rules are matched by tracker id and by
// announce-URL host patterns, so two trackers with the same plugin still
// get independent rules.

/** Capability id for the torrent-native tracker-rules surface. */
export const TRACKER_RULES_CAPABILITY = "dev.tantalar.capability.torrent.tracker-rules";

export interface TrackerRule {
  /** Stable rule id (operator-chosen, unique). */
  readonly id: string;
  /** Human label shown in the UI. */
  readonly name: string;
  /**
   * Host substrings matched against a job's announce URLs. Empty = default
   * rule applied to jobs whose announce URLs match no other rule.
   */
  readonly announceHosts: readonly string[];
  /** Minimum upload/download ratio before removal is allowed. */
  readonly minRatio: number;
  /** Minimum seeding time in hours before removal is allowed. */
  readonly minSeedTimeHours: number;
  /** Tag applied to the job in the engine (per-tracker grouping). */
  readonly tag?: string;
  /** Max concurrent downloads through this tracker (0 = unlimited). */
  readonly maxConcurrent: number;
  /**
   * When true the operator explicitly allows removal of data after all
   * obligations pass. When false, removal ALWAYS keeps payload files.
   */
  readonly allowDataRemoval: boolean;
  readonly enabled: boolean;
}

export interface TrackerRuleInput {
  readonly name: string;
  readonly announceHosts?: readonly string[];
  readonly minRatio?: number;
  readonly minSeedTimeHours?: number;
  readonly tag?: string;
  readonly maxConcurrent?: number;
  readonly allowDataRemoval?: boolean;
  readonly enabled?: boolean;
}

/** Seeding counters reported by the engine for one job. */
export interface SeedingStats {
  readonly uploadedBytes: number;
  readonly downloadedBytes: number;
  readonly seedingSeconds: number;
  readonly ratio: number;
}

export type ObligationStatus = "satisfied" | "unsatisfied" | "no-rule";

export interface ObligationReport {
  readonly downloadId: string;
  readonly ruleId: string | null;
  readonly ruleName: string | null;
  readonly status: ObligationStatus;
  /** Unmet conditions in human-readable form; empty when satisfied. */
  readonly reasons: readonly string[];
  readonly stats: SeedingStats | null;
}

export class TrackerRuleError extends Error {
  readonly code: "invalid_rule" | "unknown_rule" | "duplicate_rule" | "obligations_unmet";
  constructor(code: TrackerRuleError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "TrackerRuleError";
  }
}

export function validateTrackerRule(input: unknown): TrackerRuleInput {
  const r = input as Partial<TrackerRuleInput>;
  if (!r || typeof r !== "object") throw new TrackerRuleError("invalid_rule", "rule must be an object");
  if (typeof r.name !== "string" || r.name.trim().length === 0 || r.name.length > 120)
    throw new TrackerRuleError("invalid_rule", "name must be 1-120 characters");
  if (r.announceHosts !== undefined) {
    if (!Array.isArray(r.announceHosts)) throw new TrackerRuleError("invalid_rule", "announceHosts must be an array");
    for (const h of r.announceHosts) {
      if (typeof h !== "string" || h.trim().length === 0)
        throw new TrackerRuleError("invalid_rule", "announceHosts entries must be non-empty strings");
    }
  }
  if (r.minRatio !== undefined && (!Number.isFinite(r.minRatio) || r.minRatio < 0))
    throw new TrackerRuleError("invalid_rule", "minRatio must be a non-negative number");
  if (r.minSeedTimeHours !== undefined && (!Number.isFinite(r.minSeedTimeHours) || r.minSeedTimeHours < 0))
    throw new TrackerRuleError("invalid_rule", "minSeedTimeHours must be a non-negative number");
  if (r.maxConcurrent !== undefined && (!Number.isInteger(r.maxConcurrent) || r.maxConcurrent < 0))
    throw new TrackerRuleError("invalid_rule", "maxConcurrent must be a non-negative integer");
  return r as TrackerRuleInput;
}

/** Find the rule governing a job's announce URLs; first match wins. */
export function matchTrackerRule(
  rules: readonly TrackerRule[],
  announceUrls: readonly string[],
): TrackerRule | null {
  for (const rule of rules) {
    if (!rule.enabled) continue;
    for (const host of rule.announceHosts) {
      if (announceUrls.some((u) => u.includes(host))) return rule;
    }
  }
  // Default rule: enabled rule with no hosts.
  return rules.find((r) => r.enabled && r.announceHosts.length === 0) ?? null;
}

/**
 * Evaluate a job's tracker obligations. Returns a report; removal of data
 * is allowed only when status is "satisfied" (or "no-rule" with an explicit
 * operator override at the call site — never silently).
 */
export function evaluateObligations(
  downloadId: string,
  rule: TrackerRule | null,
  stats: SeedingStats | null,
): ObligationReport {
  if (!rule) {
    return { downloadId, ruleId: null, ruleName: null, status: "no-rule", reasons: [], stats };
  }
  const reasons: string[] = [];
  const s = stats ?? { uploadedBytes: 0, downloadedBytes: 0, seedingSeconds: 0, ratio: 0 };
  if (s.ratio < rule.minRatio) {
    reasons.push(`ratio ${s.ratio.toFixed(2)} below required ${rule.minRatio}`);
  }
  const seededHours = s.seedingSeconds / 3600;
  if (seededHours < rule.minSeedTimeHours) {
    reasons.push(`seed time ${seededHours.toFixed(1)}h below required ${rule.minSeedTimeHours}h`);
  }
  return {
    downloadId,
    ruleId: rule.id,
    ruleName: rule.name,
    status: reasons.length === 0 ? "satisfied" : "unsatisfied",
    reasons,
    stats: s,
  };
}

// ---- Release-comparison schemas ------------------------------------
//
// The comparer is a replaceable capability (built-in default provider).
// It scores candidate releases against a quality profile and returns a
// verdict BEFORE any grab decision is made.

export interface QualityProfile {
  readonly name: string;
  /** Preferred qualities in rank order, best first (free-form labels). */
  readonly preferredQualities: readonly string[];
  readonly preferredLanguages?: readonly string[];
  readonly minSeeders?: number;
  /** Reject releases larger than this. */
  readonly maxSizeBytes?: number;
  /** Prefer proper/repack re-releases over the original. */
  readonly preferProperRepack?: boolean;
  readonly upgradeAllowed?: boolean;
  readonly cutoff?: string;
  /** The managed title can override the profile or explicitly remove its preference. */
  readonly videoCodecOverride?: VideoCodecName | "none";
  /** Tie-breaker for otherwise comparable releases. */
  readonly preferredVideoCodec?: VideoCodecName;
  /** Require explicit Blu-ray remux evidence in the release name. */
  readonly remuxOnly?: boolean;
  readonly remuxSizeDefinitions?: QualityProfile["sizeDefinitions"];
  readonly sizeDefinitions?: Readonly<Record<string, { min: number; preferred: number | null; max: number | null }>>;
  /** Effective runtime supplied by the managed-media context, not by a release. */
  readonly runtimeMinutes?: number;
  readonly installedQuality?: string;
}

/** A reusable quality version. Null quality means inherit the title settings. */
export interface VersionProfile {
  readonly id: string;
  readonly name: string;
  readonly qualityProfile: QualityProfile | null;
  readonly destinationLibraryId?: string;
}

export interface MediaCatalogRecord {
  fileId: string;
  libraryId: string;
  itemKey: string;
  versionId: string;
  path: string;
  quality: string;
  method: "hardlink" | "copy" | "existing";
  sourceHash: string;
  importedAt: string;
  updatedAt: string;
}

/** A release enriched with parsed comparison attributes (quality label etc.). */
export interface CandidateRelease {
  readonly release: IndexedRelease;
  /** Parsed quality label, e.g. "1080p", "720p", "2160p". */
  readonly quality: string;
  readonly properOrRepack: boolean;
}

export type ComparisonReason =
  | "best_quality_available"
  | "preferred_quality"
  | "proper_repack_upgrade"
  | "size_within_limits"
  | "seeders_sufficient"
  | "no_qualifying_release"
  | "size_exceeds_limit"
  | "size_below_minimum"
  | "runtime_unknown"
  | "bluray_remux_required"
  | "not_quality_upgrade"
  | "seeders_below_minimum"
  | "seeders_not_reported"
  | "blacklisted_release"
  | "release_held_by_sibling_version"
  | "quality_below_profile"
  | "cinema_recording_not_allowed"
  | "availability_not_met"
  | "language_not_allowed"
  | "language_allowed"
  | "language_not_reported"
  | "eligible_lower_ranked";

export interface CandidateAssessment {
  readonly guid: string;
  readonly accepted: boolean;
  readonly reasons: readonly ComparisonReason[];
}

export interface ComparisonVerdict {
  /** guid of the winning candidate, or null when nothing qualifies. */
  readonly winnerGuid: string | null;
  readonly rankedGuids: readonly string[];
  readonly reasons: readonly ComparisonReason[];
  readonly rejected: ReadonlyArray<{ guid: string; reason: ComparisonReason }>;
  readonly assessments?: readonly CandidateAssessment[];
}

export function parseQualityLabel(title: string): string {
  const t = title.toLowerCase();
  const qualities = ["2160p", "1080p", "720p", "480p"];
  for (const q of qualities) if (t.includes(q)) return q;
  return "unknown";
}

/** The video formats that Tantalar names. x265 and x264 are encoders of these formats, not formats of their own. */
export type VideoCodecName = "hevc" | "h264";
/** The video formats that Tantalar names for a file. A release or a preference has only those of `VideoCodecName`. */
export type FileVideoCodecName = VideoCodecName | "av1" | "vp9" | "vp8";

// Audio channels can come directly before, as in 5.1x264. A number of bits can follow directly, as in HEVC10.
const HEVC_NAME = /(?:(?<![\p{L}\p{N}])|(?<=\d\.\d))(?:hevc|h[ ._-]?265|x[ ._-]?265|hvc1|hev1)(?:(?:8|10|12)(?:bits?)?)?(?![\p{L}\p{N}])/iu;
const H264_NAME = /(?:(?<![\p{L}\p{N}])|(?<=\d\.\d))(?:avc1?|h[ ._-]?264|x[ ._-]?264)(?:(?:8|10)(?:bits?)?)?(?![\p{L}\p{N}])/iu;
const OTHER_CODEC_NAME = /(?<![\p{L}\p{N}])(?:av1|vp[89]|vc[ ._-]?1|h[ ._-]?26[36]|vvc|x[ ._-]?266|mpeg[ ._-]?2|xvid|divx)(?![\p{L}\p{N}])/iu;

/**
 * The video format that a release name or a file name states: HEVC, H.265 and x265 give "hevc"; AVC, H.264 and x264
 * give "h264". A name without a format, or with more than one, gives undefined. A resolution or a source proves no format.
 */
export function detectVideoCodec(name: string): VideoCodecName | undefined {
  const hevc = HEVC_NAME.test(name), h264 = H264_NAME.test(name);
  if (hevc === h264 || OTHER_CODEC_NAME.test(name)) return undefined;
  return hevc ? "hevc" : "h264";
}

/** Also true when a conflicting label prevents a reliable choice for a file name. */
export function hasAvcOrHevcLabel(name: string): boolean {
  return HEVC_NAME.test(name) || H264_NAME.test(name);
}

const FILE_CODEC_NAMES: ReadonlyArray<readonly [FileVideoCodecName, RegExp]> = [
  ["hevc", HEVC_NAME],
  ["h264", H264_NAME],
  ["av1", /(?:(?<![\p{L}\p{N}])|(?<=\d\.\d))av0?1(?![\p{L}\p{N}])/iu],
  ["vp9", /(?:(?<![\p{L}\p{N}])|(?<=\d\.\d))vp0?9(?![\p{L}\p{N}])/iu],
  ["vp8", /(?:(?<![\p{L}\p{N}])|(?<=\d\.\d))vp0?8(?![\p{L}\p{N}])/iu],
];
/** Formats that Tantalar does not name for a file either. */
const UNNAMED_CODEC_NAME = /(?<![\p{L}\p{N}])(?:vc[ ._-]?1|h[ ._-]?26[36]|vvc|x[ ._-]?266|mpeg[ ._-]?2|xvid|divx)(?![\p{L}\p{N}])/iu;

/** The video format that a library file name states, only to show it. Use `detectVideoCodec` for a release. More than one format gives undefined. */
export function detectFileVideoCodec(name: string): FileVideoCodecName | undefined {
  const named = FILE_CODEC_NAMES.filter(([, pattern]) => pattern.test(name));
  return named.length === 1 && !UNNAMED_CODEC_NAME.test(name) ? named[0]![0] : undefined;
}

/** Any explicit video format in a file name prevents a fallback to an older release name. */
export function hasVideoCodecLabel(name: string): boolean {
  return UNNAMED_CODEC_NAME.test(name) || FILE_CODEC_NAMES.some(([, pattern]) => pattern.test(name));
}

/** A source label, not a measurement. Neither a codec nor a resolution proves disc origin. */
export function isBlurayRemux(name: string): boolean {
  const clean = name.replace(/[._\s-]+/g, " ");
  // Ignore a title before its year or episode number, but keep a later reissue year.
  const start = clean.search(/\b(?:(?:19|20)\d\d|S\d{1,3}E\d{1,4}|\d{3,4}p)\b/i);
  const words = start < 0 || /^\d{3,4}p\b/i.test(clean.slice(start)) ? clean : clean.slice(start);
  if (/\b(?:web ?(?:dl|rip|remux)|(?:blu ?ray|bd|br|dvd) ?rip|hdtv|dvd|(?:re ?|b[dr] ?)?encoded?|cam|hdcam|telesync|hdts)\b/i.test(words)) return false;
  // A standalone "Web" before the resolution can be an episode title.
  if (/\bweb\b/i.test(words.slice(Math.max(0, words.search(/\b\d{3,4}p\b/i))))) return false;
  return /\b(?:blu ?ray|(?:uhd ?)?bd) ?remux\b/i.test(words)
    || (/\bblu ?ray\b/i.test(words) && /\bremux\b/i.test(words));
}

const FILE_RESOLUTION = /(?<![a-z0-9])(2160|1080|720|480)p(?![a-z0-9])/g;
// Prefix match: UHDRip, UHDBD, 4KRip, 4K60 and Ultra.HD also mark a name as UHD.
const FILE_UHD = /(?<![a-z0-9])(?:4k|uhd|ultra[ ._-]?hd)/;

/**
 * Quality of a file that Tantalar did not import, from its name only.
 * `relativePath` is relative to the library root, so root folder names never
 * count. Returns a label only when the file name has exactly one resolution
 * token and its parent folder does not contradict it. "4K" or "UHD" alone is
 * not enough, and either next to a lower label makes the name ambiguous.
 */
export function detectFileQuality(relativePath: string): string {
  const parts = relativePath.toLowerCase().split(/[\\/]+/).filter(Boolean);
  const file = (parts.at(-1) ?? "").replace(/\.[a-z0-9]{2,4}$/, "");
  const labels = (name: string) => new Set([...name.matchAll(FILE_RESOLUTION)].map(m => `${m[1]}p`));
  const found = [...labels(file)];
  if (found.length !== 1) return "unknown";
  const label = found[0]!;
  const parent = parts.length > 1 ? parts.at(-2)! : "";
  if ([...labels(parent)].some(other => other !== label)) return "unknown";
  if (label !== "2160p" && (FILE_UHD.test(file) || FILE_UHD.test(parent))) return "unknown";
  return label;
}

export function isProperOrRepack(title: string): boolean {
  const t = title.toLowerCase();
  return /\bproper\b/.test(t) || /\brepack\b/.test(t);
}

const CINEMA_SOURCE = / (?:(?:hd|hq) ?(?:cam|ts|tc)(?: ?rip)?|(?:cam|ts|tc)rip|(?:hd ?)?tele ?(?:synch?|cine)|(?:pre ?|p)dvd(?: ?rip)?)(?:v?\d)? /;
// These short tags can also be title words, so they count only after the year or resolution of a movie name.
const SHORT_CINEMA_SOURCE = / (?:cam|ts|tc)(?:v?\d)? /;
// After a codec or a retail source, a last "-TS" is the release group and a last ".ts" is the file extension.
const GROUP_OR_EXTENSION = /((?:[xh][ ._-]?26[45]|hevc|avc|av1|blu-?ray|hdtv|web-?dl|webrip)(?:[^a-z0-9].*)?)(?:-(?:cam|ts|tc)|\.ts)$/;

/** True for a copy recorded in a cinema (CAM, telesync, telecine). Its resolution label does not describe its picture quality. */
export function isCinemaRecording(title: string): boolean {
  const normalize = (text: string) => ` ${text.replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const raw = title.toLowerCase().trim();
  if (CINEMA_SOURCE.test(normalize(raw))) return true;
  const name = normalize(raw.replace(GROUP_OR_EXTENSION, "$1"));
  if (/ s\d{1,3}(?: ?e\d{1,4})* /.test(name)) return false;
  const resolution = name.search(/ \d{3,4}[pi] /);
  const year = (resolution < 0 ? name : name.slice(0, resolution + 1)).search(/ (?:19|20)\d{2} (?!.* (?:19|20)\d{2} )/);
  const start = year < 0 ? resolution : year;
  return start >= 0 && SHORT_CINEMA_SOURCE.test(name.slice(start + 1));
}

// ---- Tracker rules (plugin-side only, ADR-0015) --------------------
//
// Core NEVER stores or evaluates tracker-specific rules. A tracker plugin
// exposes `dev.tantalar.capability.tracker.rules` and answers these neutral
// queries; the announce-URL guard and seed/ratio goals are enforced inside
// the plugin against its own declared host patterns.

/** Neutral query the grab pipeline asks before dispatching a torrent. */
export interface TrackerAnnounceQuery {
  readonly downloadUrl: string;
  /** Tracker plugin id being asked (must match the provider). */
  readonly trackerId: string;
}

export interface TrackerAnnounceVerdict {
  /** True only when the announce host matches the plugin's declared patterns. */
  readonly allowed: boolean;
  /** Redacted reason code; never echoes passkeys or full URLs. */
  readonly reason: "host_allowed" | "host_not_declared" | "url_missing_announce" | "malformed_url";
}

export interface SeedGoal {
  readonly seedMinutes: number | null; // null = no time goal
  readonly ratio: number | null; // null = no ratio goal
}

// ---- VPN binding schemas -------------------------------------------
//
// `dev.tantalar.capability.vpn-binding`, provided by the vpn-manager plugin.
// Fail-closed: a client bound to a tunnel may transfer ONLY while the tunnel
// is explicitly healthy.

export type TunnelProtocol = "openvpn" | "wireguard";

export type TunnelHealth = "healthy" | "degraded" | "down";

export interface VpnProfile {
  readonly profileId: string;
  readonly protocol: TunnelProtocol;
  /** Remote endpoint host — safe to log; secrets live in config redaction. */
  readonly endpointHost: string;
}

// ---- Library / import schemas ----------------------------------------
//
// The importer/post-processor is a plugin-provided capability
// (`dev.tantalar.capability.importer`). It renames, hardlinks/copies,
// upgrades, and records media files under configured library roots.
// Metadata comes from `dev.tantalar.capability.metadata-provider` plugins
// (built-in TMDB/TVDB fixture plugin; replaceable).

/** How a file physically landed in the library. */
export type ImportMethod = "hardlink" | "copy" | "existing";

export interface RenameScheme {
  readonly name: string;
  /**
   * Template with placeholders. Episode templates accept {series},{season},
   * {episode},{seasonPad2},{episodePad2},{title},{year},{quality},{codec},
   * {language},{group},{edition}; movie templates the same minus the episode/season
   * placeholders. Validated to reject path traversal and absolute escapes.
   */
  readonly episodeTemplate: string;
  readonly movieTemplate: string;
}

export class ImportError extends Error {
  readonly code: "invalid_template" | "path_escape" | "outside_root" | "symlink_rejected" | "collision" | "io_error" | "invalid_mode" | "review_stale";
  constructor(code: ImportError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "ImportError";
  }
}

/** Validate a rename template: placeholders only, no traversal segments. */
export function validateRenameTemplate(template: string): string {
  if (typeof template !== "string" || template.trim().length === 0)
    throw new ImportError("invalid_template", "template must be a non-empty string");
  if (template.includes("..") || template.startsWith("/") || /^[a-zA-Z]:/.test(template))
    throw new ImportError("path_escape", "template must not traverse outside the library root");
  const known = ["series", "season", "episode", "title", "year", "quality", "seasonPad2", "episodePad2", "codec", "language", "group", "edition"];
  for (const ph of template.match(/\{([^}]*)\}/g) ?? []) {
    if (!known.includes(ph.slice(1, -1)))
      throw new ImportError("invalid_template", `unknown placeholder ${ph}`);
  }
  return template;
}

/** Automatic prefers a hardlink and falls back to a copy. Copy never links. */
export type ImportMode = "automatic" | "copy";

export interface ImportRequest {
  /** Queue job owning this import, when initiated by download reconciliation. */
  readonly jobId?: string;
  /** Read back a new copy before publication. Replacements always require verification. */
  readonly strictVerification?: boolean;
  readonly versionName?: string;
  readonly versionId?: string;
  /** Stable key of the wanted item this file serves (e.g. series:S01E01). */
  readonly itemKey: string;
  /** Absolute source path inside a configured import root. */
  readonly sourcePath: string;
  /** Exact configured import root selected by the managed item's destination library. */
  readonly destinationRoot?: string;
  /** Parsed quality label of the release (drives upgrade decisions). */
  readonly quality: string;
  readonly title: string;
  /** "series" or "movie" naming scheme selection. */
  readonly kind: "series" | "movie";
  /** Series/movie display name used by the rename template. */
  readonly series?: string;
  readonly season?: number;
  readonly episode?: number;
  readonly year?: number;
  readonly scheme?: string;
  readonly codec?: string;
  readonly language?: string;
  readonly releaseGroup?: string;
  readonly edition?: string;
  readonly mode?: ImportMode;
  /** Optional fingerprint returned by `review-import`; execution revalidates it before mutation. */
  readonly reviewFingerprint?: string;
  /** Correlation id propagated onto every emitted event. */
  readonly correlationId?: string;
}

export interface ImportPlan {
  readonly versionId: string;
  readonly itemKey: string;
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly sourceHash: string;
  readonly quality: string;
  readonly title: string;
  readonly kind: "series" | "movie";
  readonly series?: string;
  readonly season?: number;
  readonly episode?: number;
  readonly year?: number;
  readonly scheme: string;
  readonly codec?: string;
  readonly language?: string;
  readonly releaseGroup?: string;
  readonly edition?: string;
  readonly mode: ImportMode;
  readonly action: "import" | "upgrade" | "deduplicate";
  /** SHA-256 of the normalized plan and current source/destination state. */
  readonly fingerprint: string;
}

export interface ImportResult {
  readonly versionId: string;
  readonly itemKey: string;
  readonly destinationPath: string;
  readonly method: ImportMethod;
  /** SHA-256 of the imported source, used by the durable media catalog. */
  readonly sourceHash?: string;
  /** True when an existing file was replaced by a quality upgrade. */
  readonly upgraded: boolean;
  /** Previous destination path when upgraded, for history/rollback. */
  readonly replacedPath?: string;
}

export interface MetadataQuery {
  readonly kind: "series" | "movie";
  readonly name: string;
  readonly year?: number;
  readonly season?: number;
  readonly episode?: number;
}

/** Neutral metadata shape returned by any metadata-provider plugin. */
export interface MediaMetadata {
  readonly externalId: string;
  readonly kind: "series" | "movie";
  readonly name: string;
  readonly overview: string;
  readonly year: number | null;
  /** Air/release dates per season/episode when known (ISO dates). */
  readonly airDate?: string;
  readonly artworkUrl?: string;
  /** ISO 3166-1 origin codes of a series, when the provider gives them. */
  readonly originCountry?: readonly string[];
  readonly provider: string;
}

/** One billed cast member. `profilePath` is a provider image path such as `/abc.jpg`. */
export interface MediaCastMember {
  readonly name: string;
  readonly profilePath: string | null;
}

/** Current normalized provider facts for one movie or series identity. */
export interface MediaMetadataSnapshot extends MediaMetadata {
  readonly originalTitle: string | null;
  readonly tagline: string | null;
  readonly releaseDate: string | null;
  readonly lastAirDate?: string | null;
  readonly runtimeMinutes: number | null;
  readonly genres: readonly string[];
  readonly actors?: readonly string[];
  /**
   * Billed cast with the provider's opaque headshot path. Server-only: the
   * server serves headshots through an authorized proxy and strips this
   * field before a snapshot reaches a browser.
   */
  readonly cast?: readonly MediaCastMember[];
  readonly directors?: readonly string[];
  readonly certification: string | null;
  readonly status: string | null;
  readonly originalLanguage: string | null;
  readonly rating: number | null;
  readonly voteCount: number;
  readonly posterPath: string | null;
  readonly backdropPath: string | null;
  /** The drawn title on a transparent background. Absent when the provider was not asked for it. */
  readonly logoPath?: string | null;
  readonly externalIds: Readonly<Record<string, string>>;
  readonly locale: string;
  readonly fetchedAt: string;
  readonly source: "hosted" | "direct" | "fixture";
}

export interface MovieMetadataSnapshot extends MediaMetadataSnapshot {
  readonly kind: "movie";
}

export interface SeriesMetadataSnapshot extends MediaMetadataSnapshot {
  readonly kind: "series";
  readonly lastAirDate: string | null;
}

/** Provider facts for one numbered episode; unknown values remain absent. */
export interface EpisodeMetadata {
  readonly season: number;
  readonly episode: number;
  readonly title: string;
  readonly externalId?: string;
  readonly airDate?: string;
  readonly overview?: string;
  readonly runtimeMinutes?: number;
  readonly stillPath?: string;
}


export interface ClientBinding {
  /** Download-client plugin id, e.g. dev.tantalar.plugin.qbittorrent. */
  readonly clientId: string;
  readonly profileId: string | null; // null = direct (no tunnel)
}

export interface TunnelState {
  readonly profileId: string;
  readonly health: TunnelHealth;
  readonly protocol: TunnelProtocol;
}

// ---- Serving / playback schemas --------------------------------------
//
// The serving plugin owns library browsing, watch state, viewer visibility,
// capability negotiation, and transcode-session orchestration. Core HTTP
// serves bytes; the plugin decides WHAT is served and WHO may see it.

/** Containers that serving names. Other scanned extensions are "unknown" and always transcode. */
export type MediaContainer = "mkv" | "mp4" | "m4v" | "mov" | "webm" | "avi" | "ts" | "unknown";

/** The serving container of a file extension (lower or upper case, with or without the dot). */
export function mediaContainerOf(extension: string): MediaContainer {
  const ext = extension.replace(/^\./, "").toLowerCase();
  if (ext === "mkv" || ext === "mk3d") return "mkv";
  if (ext === "mp4" || ext === "m4v" || ext === "mov" || ext === "webm" || ext === "avi") return ext;
  if (ext === "ts" || ext === "m2ts" || ext === "mts") return "ts";
  return "unknown";
}

/** A media file known to the serving layer, as reported by the importer. */
export interface LibraryEntry {
  readonly versionName?: string;
  readonly quality?: string;
  readonly height?: number;
  readonly bitrateKbps?: number;
  readonly hdr?: boolean;
  /**
   * The HDR format that a player without Dolby Vision or HDR10+ shows, when the stream data proves it. Absent for an
   * HDR file with only Dolby Vision (profile 5) or with missing colour facts.
   */
  readonly hdrKind?: "hdr10" | "hlg";
  readonly durationMs?: number;
  /** Coded width of the primary video stream, when probed. */
  readonly width?: number;
  /** FFmpeg pixel format of the primary video stream, when probed (e.g. yuv420p). */
  readonly videoPixelFormat?: string;
  readonly versionId: string;
  readonly fileId: string;
  readonly itemKey: string;
  readonly title: string;
  readonly kind: "series" | "movie";
  readonly libraryId: string;
  /** Synthetic probe metadata — never parsed from real copyrighted media. */
  readonly container: MediaContainer;
  readonly videoCodec: "h264" | "hevc" | "av1" | "vp8" | "vp9" | "unknown";
  readonly audioCodec: "aac" | "ac3" | "dts" | "truehd" | "atmos" | "mp3" | "opus" | "vorbis" | "flac" | "unknown";
  readonly audioTracks?: readonly AudioTrack[];
  readonly sizeBytes: number;
  readonly subtitles: readonly SubtitleTrack[];
}

export interface AudioTrack {
  /** Absolute FFmpeg stream index reported by ffprobe. */
  readonly streamIndex: number;
  readonly lang: string;
  readonly codec: LibraryEntry["audioCodec"];
  readonly default?: boolean;
}

export type SubtitleSource = "embedded" | "external";

export interface SubtitleTrack {
  readonly trackId: string;
  readonly lang: string;
  readonly format: "srt" | "ass" | "pgs";
  readonly source: SubtitleSource;
  /** Absolute FFmpeg stream index for embedded tracks. */
  readonly streamIndex?: number;
  readonly default?: boolean;
  readonly forced?: boolean;
  /**
   * Optional inline content for browser-renderable tracks (SRT text).
   * Declared at registration so /api/v1/library/subtitles/:trackId can serve
   * the payload.
   */
  readonly content?: string;
}

/** Viewer account with per-library visibility rules. */
export interface ViewerPermissions {
  readonly userId: string;
  /** Empty array = no libraries visible; "*" = all libraries. */
  readonly libraries: readonly string[];
}

export interface ResumePoint {
  /** Movie identity for title-wide progress; absent in legacy file records. */
  readonly itemKey?: string;
  readonly userId: string;
  readonly fileId: string;
  /** Position in milliseconds. */
  readonly positionMs: number;
  readonly durationMs: number;
  readonly updatedAt: string;
}

export interface WatchHistoryEntry {
  readonly userId: string;
  readonly fileId: string;
  readonly startedAt: string;
  readonly positionMs: number;
  readonly completed: boolean;
}

/**
 * Browser capabilities a client declares during negotiation. Direct play is
 * eligible only when every track is in `canPlay` and the container itself
 * is supported.
 */
export interface BrowserCapabilities {
  /** Viewer playback choices. Every field is optional; absent means "auto". */
  readonly playback?: PlaybackPreferences;
  readonly maxVideoHeight?: number;
  readonly maxBitrateKbps?: number;
  readonly supportsHdr?: boolean;
  readonly canPlayContainers: readonly string[];
  readonly canPlayVideo: readonly string[];
  readonly canPlayAudio: readonly string[];
  readonly canDirectSubtitles: readonly string[]; // e.g. ["srt","vtt"]
  /**
   * The player seeks inside the stream to the asked `startPositionMs`. The
   * stream may then start a few seconds earlier, at a keyframe, without an
   * encode. Absent means that the stream must start at the asked position.
   */
  readonly seeksToStart?: boolean;
  /**
   * Pixel formats of the HEVC video that the player takes from an HLS stream:
   * "yuv420p" and "yuv420p10le". The stream may then carry the HEVC video of
   * the file. Absent means that no HLS stream may carry HEVC.
   *
   * These names mean SDR. "yuv420p10le/hdr10" and "yuv420p10le/hlg" name the
   * HDR video that the player decodes and that its screen shows. They need
   * `hlsFmp4`. An HDR film without its name in the list is converted to SDR.
   */
  readonly hlsHevcFormats?: readonly string[];
  /**
   * The player takes HLS streams with fMP4 (CMAF) segments. Absent means that
   * each HLS stream has MPEG-TS segments.
   */
  readonly hlsFmp4?: boolean;
  /** Pixel formats of AV1 video, as in `hlsHevcFormats`. AV1 needs `hlsFmp4`. */
  readonly hlsAv1Formats?: readonly string[];
  /** "ac3" and "eac3": surround sound that the player decodes from an HLS stream with `hlsFmp4`. Other sound becomes AAC. */
  readonly hlsAudioCodecs?: readonly string[];
  /**
   * The player takes an HLS playlist whose first parts go away while it plays,
   * and asks for a new stream when the viewer goes back before them. Absent
   * means that a stream keeps each part until it ends.
   */
  readonly slidingHls?: boolean;
}

export type PlaybackModePreference = "auto" | "direct" | "transcode";
export type PlaybackHeight = 360 | 480 | 720 | 1080 | 2160;
export type PlaybackEncoderPreference = "auto" | "software" | "gpu";
export const PLAYBACK_HEIGHTS: readonly PlaybackHeight[] = [360, 480, 720, 1080, 2160];

/**
 * Viewer choices sent inside BrowserCapabilities. `direct` asks for the
 * original file when the browser can play it; `transcode` always uses HLS.
 * `height` caps the HLS output; `encoder` asks for the software or GPU
 * H.264 encoder. The server playback policy still applies.
 */
export interface PlaybackPreferences {
  readonly mode?: PlaybackModePreference;
  readonly height?: PlaybackHeight;
  readonly encoder?: PlaybackEncoderPreference;
}

/** Validate the optional `playback` member of BrowserCapabilities. */
export function parsePlaybackPreferences(input: unknown): PlaybackPreferences {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input))
    throw new ServingError("invalid_request", "playback must be an object");
  const raw = input as Record<string, unknown>;
  const out: { mode?: PlaybackModePreference; height?: PlaybackHeight; encoder?: PlaybackEncoderPreference } = {};
  if (raw.mode !== undefined) {
    if (raw.mode !== "auto" && raw.mode !== "direct" && raw.mode !== "transcode")
      throw new ServingError("invalid_request", "playback.mode must be auto|direct|transcode");
    out.mode = raw.mode;
  }
  if (raw.height !== undefined) {
    if (!PLAYBACK_HEIGHTS.includes(raw.height as PlaybackHeight))
      throw new ServingError("invalid_request", "playback.height must be 360|480|720|1080|2160");
    out.height = raw.height as PlaybackHeight;
  }
  if (raw.encoder !== undefined) {
    if (raw.encoder !== "auto" && raw.encoder !== "software" && raw.encoder !== "gpu")
      throw new ServingError("invalid_request", "playback.encoder must be auto|software|gpu");
    out.encoder = raw.encoder;
  }
  return out;
}

export interface PlaybackVersion {
  /** The ID of the version, or of the file when a version has more than one file. */
  readonly id: string;
  readonly fileId: string;
  readonly profileName: string;
  readonly quality: string;
  /** The format, folder or file name. Set only when the name and quality are the same as those of another file. */
  readonly detail?: string;
  /** The file has an HDR picture. */
  readonly hdr?: boolean;
  /** Measured in the file, or else from its name or the release name of its import. Absent for another format and when it is not known. */
  readonly videoCodec?: FileVideoCodecName;
  /** The release or the file name says Blu-ray remux. Absent when nothing says so. */
  readonly bluRayRemux?: boolean;
  readonly directPlay: boolean;
}

/**
 * One code for each language: "en", "eng" and "en-US" give "en", "ger" and
 * "deu" give "de". Files, sidecar names and settings use different forms.
 * Norwegian Bokmål ("nb", "nob") is what files and people call Norwegian.
 */
export function languageCode(tag: string): string {
  const text = tag.trim().toLowerCase().replaceAll("_", "-");
  try {
    const { language } = new Intl.Locale(text);
    return language === "nb" ? "no" : language || "und";
  } catch { return text; }
}

/** The track with exactly this language tag, or else the first one in the same language. */
export function trackInLanguage<T extends { readonly lang: string }>(tracks: readonly T[], lang: string): T | undefined {
  const exact = lang.toLowerCase(), code = languageCode(lang);
  return tracks.find(track => track.lang.toLowerCase() === exact) ?? tracks.find(track => languageCode(track.lang) === code);
}

export interface PlaybackTrackPreferences {
  /** streamIndex selects within one file; omit it when changing versions. */
  readonly audio?: { readonly lang: string; readonly codec: string; readonly streamIndex?: number };
  /** null means that the viewer selected Off. */
  readonly subtitle?: { readonly lang: string; readonly format: string; readonly source: string } | null;
}

export interface PlaybackNegotiation {
  readonly decision: PlaybackDecision;
  /** These fields are absent for existing single-version and series responses. */
  readonly fileId?: string;
  /** The `id` of the current entry of `versions`. */
  readonly versionId?: string;
  readonly versions?: readonly PlaybackVersion[];
  readonly selectionReason?: string;
  readonly selectedAudioTrack?: AudioTrack;
  readonly audioTracks?: readonly AudioTrack[];
  readonly mediaInfo?: Pick<LibraryEntry, "videoCodec" | "audioCodec" | "height" | "hdr" | "hdrKind">;
  readonly trackFallbacks?: readonly ("audio" | "subtitle")[];
}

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

export type PlaybackDecision =
  | {
      readonly mode: "direct";
      readonly sessionId: string;
      readonly streamUrl: string;
      readonly reason: string;
      readonly audioLanguage?: string;
      readonly subtitleTrackId?: string;
      /** Relative URL that an AirPlay receiver can fetch without the browser sign-in. Only for an eligible Safari page. */
      readonly airplayUrl?: string;
    }
  | {
      readonly mode: "hls";
      /** Title milliseconds corresponding to stream time zero. */
      readonly streamOffsetMs?: number;
      /** Full title duration, independent of the produced HLS range. */
      readonly durationMs?: number;
      /** Length of each segment. Present only when the caller lists the segments of the full title. */
      readonly segmentMs?: number;
      readonly sessionId: string;
      readonly manifestUrl: string;
      readonly qualities: readonly string[];
      readonly reason: string;
      readonly audioLanguage?: string;
      readonly subtitleTrackId?: string;
      /** FFmpeg video encoder of the rendition, e.g. copy, libx264 or h264_nvenc. */
      readonly videoEncoder?: string;
      /** Output height limit of the rendition, in lines. */
      readonly maxHeight?: number;
      /** Output video bitrate limit of the rendition. */
      readonly maxBitrateKbps?: number;
      /**
       * The stream relies on what this browser said that it decodes: fMP4 segments, or video above the normal limits.
       * For an AirPlay receiver, the player asks again without `hlsFmp4` and `slidingHls`.
       */
      readonly browserOnly?: boolean;
      /** Relative URL of an HLS master that an AirPlay receiver can fetch without the browser sign-in. */
      readonly airplayUrl?: string;
    };

/** Stable failure codes for negotiation and session lifecycle. */
export class ServingError extends Error {
  readonly code:
    | "not_found"
    | "forbidden"
    | "invalid_request"
    | "unsupported_format"
    | "session_limit"
    | "no_worker"
    | "io_error";

  constructor(
    code: ServingError["code"],
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = "ServingError";
  }
}

export const DIRECT_PLAY_CONTAINERS = new Set(["mp4", "m4v", "webm"]);
/** Codecs that each direct-play container can carry. WebM carries VP8, VP9 or AV1 with Opus or Vorbis only. */
const DIRECT_PLAY_CODECS: Readonly<Record<string, { video: ReadonlySet<string>; audio: ReadonlySet<string> }>> = {
  mp4: { video: new Set(["h264", "hevc", "av1", "vp9"]), audio: new Set(["aac", "mp3", "ac3", "opus", "flac"]) },
  m4v: { video: new Set(["h264", "hevc", "av1", "vp9"]), audio: new Set(["aac", "mp3", "ac3", "opus", "flac"]) },
  webm: { video: new Set(["vp8", "vp9", "av1"]), audio: new Set(["opus", "vorbis"]) },
};
/**
 * Direct play needs a container the browser declares, codecs the browser
 * declares, and codecs that the container can legally carry. A file without
 * audio has audio codec "unknown" and no audio tracks; it still plays.
 */
export function isDirectPlayable(
  entry: Pick<LibraryEntry, "container" | "videoCodec" | "audioCodec"> & { readonly audioTracks?: readonly AudioTrack[] },
  caps: BrowserCapabilities,
): boolean {
  const allowed = DIRECT_PLAY_CODECS[entry.container];
  const silent = entry.audioCodec === "unknown" && entry.audioTracks !== undefined && entry.audioTracks.length === 0;
  return (
    allowed !== undefined &&
    caps.canPlayContainers.includes(entry.container) &&
    DIRECT_PLAY_CONTAINERS.has(entry.container) &&
    allowed.video.has(entry.videoCodec) &&
    caps.canPlayVideo.includes(entry.videoCodec) &&
    (silent || (allowed.audio.has(entry.audioCodec) && caps.canPlayAudio.includes(entry.audioCodec)))
  );
}

/** Validate a resume position update (guards races and bogus values). */
export function validateResumeUpdate(input: unknown): { fileId: string; positionMs: number; durationMs?: number } {
  const r = input as Partial<{ fileId: string; positionMs: number; durationMs: number }>;
  if (!r || typeof r !== "object") throw new ServingError("invalid_request", "body must be an object");
  if (typeof r.fileId !== "string" || r.fileId.length === 0)
    throw new ServingError("invalid_request", "fileId required");
  if (typeof r.positionMs !== "number" || !Number.isFinite(r.positionMs) || r.positionMs < 0)
    throw new ServingError("invalid_request", "positionMs must be >= 0");
  if (
    r.durationMs !== undefined &&
    (typeof r.durationMs !== "number" || !Number.isFinite(r.durationMs) || r.durationMs < 0)
  )
    throw new ServingError("invalid_request", "durationMs must be >= 0");
  if (r.durationMs !== undefined && r.positionMs > r.durationMs + 1000)
    throw new ServingError("invalid_request", "positionMs beyond duration");
  return {
    fileId: r.fileId,
    positionMs: Math.trunc(r.positionMs),
    ...(r.durationMs !== undefined ? { durationMs: Math.trunc(r.durationMs) } : {}),
  };
}

// ---- Unified durable download_jobs contract ------------------
//
// One stable, provider-neutral job record for every acquisition source
// (torrent + usenet). Core owns the durable state; download-client plugins
// mirror their engine progress into it through the DownloadJobStore. The
// record carries the full transactional lifecycle: progress, ETA, warnings,
// retry bookkeeping, source identity, failure reason, removal flag, and the
// import handoff pointer. Durable history is append-shaped: terminal jobs are
// never deleted, only flagged removed.

export type DownloadJobSource = "torrent" | "usenet";

export interface DownloadJobRecord {
  readonly versionId: string;
  readonly jobId: string;
  /** Stable wanted-item id this job serves; idempotency key per version and source. */
  readonly itemKey: string;
  readonly title: string;
  readonly source: DownloadJobSource;
  /** Plugin id that executes the job (e.g. dev.tantalar.plugin.usenet-native). */
  readonly providerPluginId: string;
  /** Provider-native job id used to route later engine actions. */
  /** Null only for rows created before provider identities were persisted. */
  readonly providerJobId: string | null;
  readonly state: DownloadState;
  /** 0..100 */
  readonly progressPercent: number;
  readonly sizeBytes: number;
  /** Bytes on disk so far. */
  readonly receivedBytes: number;
  /** ISO-8601 timestamp or null when unknown. */
  readonly etaAt: string | null;
  /** Non-fatal notes (repair ran, CRC mismatch retried, …). */
  readonly warnings: readonly string[];
  readonly retryCount: number;
  /** Redacted provider-neutral source fingerprint; never a credential-bearing URL. */
  readonly sourceRef: string;
  readonly failureReason: string | null;
  /** True once the user removed the job from the queue (history retained). */
  readonly removed: boolean;
  /** Queue priority; higher runs first. */
  readonly priority: number;
  /** Import handoff: set when the completed payload was handed to the importer. */
  readonly importHandoffPath: string | null;
  /** Operation shared by search, transfer, verification, recovery, and import events. */
  readonly correlationId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class DownloadJobError extends Error {
  readonly code: "invalid_request" | "unknown_job";
  constructor(code: "invalid_request" | "unknown_job", message: string) {
    super(message);
    this.code = code;
    this.name = "DownloadJobError";
  }
}

// ---- Discovery + decision schemas ---------------
//
// Provider-neutral shapes for the real Torznab/Newznab indexer plugins, the
// metadata discovery surface, and the release decision record. Core never
// parses provider wire formats — the plugins adapt them into these shapes.

/**
 * Indexer capabilities discovered from a provider (Torznab caps / Newznab
 * function list). Cached by the plugin; `fetchedAt` records cache age.
 */
export interface IndexerCapabilities {
  readonly protocol: "torznab" | "newznab";
  readonly categories: ReadonlyArray<{ id: number; name: string }>;
  readonly searchModes: readonly ("search" | "tv-search" | "movie-search")[];
  readonly limits: IndexerLimits;
  /** ISO-8601 timestamp of when the caps were last fetched from the provider. */
  readonly fetchedAt: string | null;
}

/**
 * A durable release decision. One record per accepted OR rejected
 * candidate; `reasons` are human-readable sentences suitable for direct
 * display. `overridden` marks an operator manual override of the automatic
 * verdict; `blocked` marks releases added to the durable blocklist.
 */
export interface ReleaseDecisionRecord {
  readonly decisionId: string;
  readonly itemKey: string;
  readonly mode: "automatic" | "interactive";
  readonly outcome: "accepted" | "rejected";
  readonly guid: string;
  readonly title: string;
  readonly reasons: readonly string[];
  readonly overridden: boolean;
  readonly blocked: boolean;
  readonly decidedAt: string;
}

/** Validate + normalize an interactive/automatic blocklist entry. */
export interface BlocklistEntry {
  readonly guid: string;
  readonly itemKey: string;
  readonly reason: string;
  /** ISO-8601 expiry; null = permanent. Expired entries stop blocking. */
  readonly expiresAt: string | null;
  readonly createdAt: string;
}
export * from "./onboarding.js";
export * from "./flows.js";
export * from "./episode-keys.js";
export * from "./favourites.js";
export * from "./wireguard-preview.js";
export * from "./updates.js";

/** Recognized video files for downloads, imports, scanning and subtitle ownership. */
export const VIDEO_EXTENSIONS = new Set([
  ".3g2", ".3gp", ".asf", ".avi", ".divx", ".f4v", ".flv", ".m2ts", ".m2v", ".m4v", ".mk3d", ".mkv", ".mov", ".mp4",
  ".mpeg", ".mpg", ".mts", ".mxf", ".ogm", ".ogv", ".rm", ".rmvb", ".ts", ".vob", ".webm", ".wmv", ".wtv",
]);

/** True when the file name has a recognized video extension. */
export function isVideoFile(name: string): boolean {
  return VIDEO_EXTENSIONS.has(/\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase() ?? "");
}

/** Shared filename component rules for imports and version-profile names. */
export function sanitizeMediaName(value: string): string {
  return value.replace(/[\\/:*?"<>|.]/g, " ").trim() || "unknown";
}

const OPTIONAL_NAME_FIELDS = new Set(["year", "codec", "language", "group", "edition"]);

/**
 * Fill one folder or file name of a rename template. An optional field without a value leaves no text,
 * no empty brackets and no loose separator. An unknown quality is left out only between brackets.
 */
export function renderMediaName(segment: string, values: Readonly<Record<string, string>>): string {
  let blank = false;
  const fill = (text: string, inBrackets: boolean) => text.replace(/\{([A-Za-z0-9]+)\}/g, (_match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new ImportError("invalid_template", `missing value for {${key}}`);
    if ((OPTIONAL_NAME_FIELDS.has(key) && !value.trim()) || (inBrackets && key === "quality" && value === "unknown")) { blank = true; return "\0"; }
    return sanitizeMediaName(value);
  });
  const filled = segment.split(/([([][^()[\]]*[)\]])/).map((text, index) => fill(text, index % 2 === 1)).join("");
  if (!blank) return filled;
  return filled
    .replace(/[([][\s._-]*\0[\s\0._-]*[)\]]/g, "\0")
    .replace(/([\s._-]*)\0[\s\0._-]*/g, (match, before: string, offset: number, text: string) => {
      const left = text[offset - 1], right = text[offset + match.length];
      if (left === undefined || right === undefined || "([".includes(left) || ")]".includes(right)) return "";
      const after = /[\s._-]*$/.exec(match)![0];
      return after.trim() && !before.trim() ? after : before || after;
    })
    .trim() || "unknown";
}
export * from "./activity.js";
export * from "./title-history.js";
export * from "./film-lists.js";
export * from "./media-segments.js";
export * from "./queue-order.js";
export * from "./seek-previews.js";
export * from "./documentation-link.js";
