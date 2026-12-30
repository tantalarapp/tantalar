/**
 * Core schema and dual-dialect migration runner.
 * ADR-0009: Kysely; better-sqlite3 (WAL) + pg; per-dialect SQL pairs in one
 * numbered sequence. Migrations must pass on both engines.
 */
import {
  Kysely,
  PostgresDialect,
  SqliteDialect,
  Migrator,
  sql,
  CamelCasePlugin,
  type Migration,
  type MigrationProvider,
  type Generated,
  type PluginTransformResultArgs,
  type QueryResult,
  type UnknownRow,
} from "kysely";
import Database from "better-sqlite3";

export type Dialect = "sqlite" | "postgres";

const SQLITE_HANDLE = Symbol("tantalar.sqlite");

/** Return the underlying better-sqlite3 Database for top-level SQLite Kysely instances (null for Postgres or transactions). */
export function getSqliteDatabase(db: Kysely<Db>): Database.Database | null {
  return (db as unknown as { [SQLITE_HANDLE]?: Database.Database })[SQLITE_HANDLE] ?? null;
}

export interface UsersTable {
  id: string;
  username: string;
  passwordHash: string; // Argon2id
  role: "admin" | "viewer";
  createdAt: string;
  // Soft deactivation. Deactivated users cannot sign in;
  // their durable rows (history, preferences) stay intact.
  active: number; // 0/1
  avatar: Generated<string | null>;
}

/**
 * Immutable security audit log. One append-only row per
 * security-sensitive mutation (role change, password reset, session revoke,
 * deactivation, API-key create/revoke, webhook change, backup/restore).
 */
export interface AuditLogTable {
  id: string; // uuidv7
  actorUserId: string | null;
  actorUsername: string | null;
  action: string; // reverse-DNS-ish action code, e.g. "user.role.changed"
  targetType: string; // "user" | "api_key" | "webhook" | "plugin" | "system"
  targetId: string;
  detail: string; // JSON object, secret-free by construction
  occurredAt: string;
}

/**
 * Jellyfin-compatible device tokens. One row per issued
 * device token; only the SHA-256 of the opaque token is stored. A new login
 * from the same (user, device) and protocol revokes the earlier active row.
 */
export interface DeviceTokensTable {
  id: string; // uuidv7
  userId: string;
  protocol: Generated<"jellyfin" | "emby">; // the listener that issued the token and accepts it
  tokenHash: string; // SHA-256 hex of the opaque token
  deviceId: string;
  deviceName: string;
  client: string;
  clientVersion: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

export interface SessionsTable {
  tokenHash: string; // SHA-256 of opaque token
  userId: string;
  csrfToken: string;
  createdAt: string;
  expiresAt: string;
}

export interface ApiKeysTable {
  id: string;
  name: string;
  keyHash: string; // SHA-256 of "tantalar_..." key
  scopes: string; // JSON array of scope strings
  createdAt: string;
  revokedAt: string | null;
  // Explicit optional expiry; null = no expiry.
  expiresAt: string | null;
}

export interface EventsTable {
  eventId: string; // UUIDv7, primary key — append-only
  schemaVersion: number;
  type: string;
  occurredAt: string;
  producer: string;
  subject: string | null;
  correlationId: string | null;
  causationId: string | null;
  payload: string; // canonical JSON
  metadata: string | null; // canonical JSON or null
}

export interface SchedulerJobsTable {
  id: string;
  pluginId: string;
  jobKey: string; // idempotency key (pluginId + declared key)
  schedule: string;
  defaultSchedule: string | null;
  enabled: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lockedAt: string | null;
}

export interface SchedulerRunsTable {
  id: string;
  pluginId: string;
  jobKey: string;
  startedAt: string;
  finishedAt: string | null;
  state: "running" | "succeeded" | "failed" | "blocked" | "skipped" | "partial" | "interrupted";
  trigger: import("kysely").Generated<string>;
  retryOf: import("kysely").Generated<string | null>;
  details: import("kysely").Generated<string | null>;
  outcome: string | null;
  error: string | null;
  durationMs: number | null;
}

export interface PluginStateTable {
  pluginId: string;
  state: string;
  restartCount: number;
  updatedAt: string;
  installedSource: string | null; // local path or tpk://<sha256>
  enabled: number; // 0/1 — config-declared desired state
  capabilitiesSnapshot: string | null; // JSON array from the manifest at mount
  // SQLite returns TEXT. PostgreSQL parses JSONB into an object.
  desiredConfig: string | Record<string, unknown> | null;
}

export interface OutboundWebhooksTable {
  id: string;
  pluginId: string; // owning plugin (dev.tantalar.plugin.webhook)
  url: string;
  eventTypes: string; // JSON array of subscribed type prefixes
  secretEnvVar: string; // env var NAME only — secrets are env-only
  active: number; // 0/1
  createdAt: string;
  // Delivery observability. lastStatus is a truthful
  // outcome code ("delivered" | "failed" | "skipped_no_secret"); the secret
  // itself is NEVER stored here.
  lastStatus: string | null;
  lastDeliveryAt: string | null;
  lastDetail: string | null;
}

export interface SchemaMigrationsTable {
  name: string;
  appliedAt: string;
}

/**
 * Guided-onboarding state. Exactly one row (id "global"):
 * a JSON map of step id → { status: pending|done|skipped }, durable across
 * restarts so the wizard can resume where it left off.
 */
export interface OnboardingStateTable {
  id: string; // always "global"
  steps: string; // canonical JSON: { [stepId]: { status: "pending"|"done"|"skipped" } }
  updatedAt: string;
}

/** A singleton mutex row. Bootstrap completion still derives only from users. */
export interface BootstrapLockTable {
  id: string;
  touchedAt: string;
}

export interface UiPreferencesTable {
  userId: string; // PK — one row per user
  preferences: string; // JSON object (grid layout, density, active theme id)
  updatedAt: string;
}

export interface ThemesTable {
  id: string;
  name: string;
  tokens: string; // JSON map of `--tantalar-*` token name → value
  updatedAt: string;
}

/**
 * Durable plugin-owned state. One JSON document per
 * (pluginId, key). Plugins reach this ONLY through the storage bridge the
 * supervisor exposes on their context — they never get a DB handle.
 */
export interface PluginDocumentsTable {
  pluginId: string;
  docKey: string;
  doc: string; // canonical JSON document
  updatedAt: string;
}

/**
 * Core-owned library definitions. Removal of a
 * library row never deletes media files; deletion of media requires the
 * separate explicit confirmDelete flag on the remove call.
 */
export interface LibrariesTable {
  id: string; // uuidv7
  name: string;
  rootPath: string; // absolute, realpath'd at create/edit time
  kind: "series" | "movie" | "mixed";
  enabled: number; // 0/1 desired state
  createdAt: string;
  updatedAt: string;
}

/**
 * Durable media catalog. fileId → library + path +
 * import identity. Imports are idempotent by (sourceHash, destinationPath);
 * every mutation is mirrored into the event log by the service layer.
 */
export interface MediaCatalogTable {
  fileId: string;
  libraryId: string;
  itemKey: string;
  versionId: Generated<string>;
  path: string; // absolute path inside the library root
  quality: string;
  method: "hardlink" | "copy" | "existing";
  sourceHash: string; // sha256 content hash, inode identity of a hardlink, or stable path identity for existing media
  importedAt: string;
  updatedAt: string;
}

/**
 * Unified durable download_jobs. One provider-neutral row
 * per acquisition job (torrent or usenet). Terminal jobs are never deleted —
 * `removed` flags queue removal while history stays durable.
 */
export interface DownloadJobsTable {
  jobId: string;
  itemKey: string;
  versionId: Generated<string>;
  title: string;
  source: "torrent" | "usenet";
  providerPluginId: string;
  providerJobId: string | null;
  state: string; // DownloadState
  progressPercent: number; // 0..100 integer
  sizeBytes: number;
  receivedBytes: number;
  etaAt: string | null; // ISO-8601, null when unknown
  warnings: string; // JSON array of strings
  retryCount: number;
  sourceRef: string;
  failureReason: string | null;
  removed: number; // 0/1
  /** Queue priority; higher runs first. */
  priority: number;
  importHandoffPath: string | null;
  correlationId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Db {
  users: UsersTable;
  sessions: SessionsTable;
  api_keys: ApiKeysTable;
  events: EventsTable;
  scheduler_jobs: SchedulerJobsTable;
  scheduler_runs: SchedulerRunsTable;
  plugin_state: PluginStateTable;
  outbound_webhooks: OutboundWebhooksTable;
  audit_log: AuditLogTable;
  device_tokens: DeviceTokensTable;
  ui_preferences: UiPreferencesTable;
  themes: ThemesTable;
  onboarding_state: OnboardingStateTable;
  bootstrap_lock: BootstrapLockTable;
  schema_migrations: SchemaMigrationsTable;
  plugin_documents: PluginDocumentsTable;
  libraries: LibrariesTable;
  media_catalog: MediaCatalogTable;
  download_jobs: DownloadJobsTable;
  release_decisions: ReleaseDecisionsTable;
  release_blocklist: ReleaseBlocklistTable;
  automation_flows: AutomationFlowsTable;
  automation_flow_runs: AutomationFlowRunsTable;
}

/**
 * Visual Flows (0020): one row per admin-defined flow. `definitionJson` is a
 * Flow DSL document that passed the strict contracts validator; it never
 * holds secrets. `triggerType` is the trigger block type
 * ("trigger.event" | "trigger.schedule"); `triggerKey` is the event type or
 * schedule text, so the engine can find enabled flows for an event by index.
 */
export interface AutomationFlowsTable {
  id: string; // uuidv7
  name: string;
  description: Generated<string>;
  enabled: Generated<number>; // 0/1
  schemaVersion: Generated<number>;
  triggerType: string;
  triggerKey: Generated<string>;
  definitionJson: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: string | null;
}

/** Visual Flows (0020): run history with secret-free step traces. Cascades with its flow. */
export interface AutomationFlowRunsTable {
  id: string; // uuidv7
  flowId: string;
  correlationId: string;
  causationId: string | null;
  triggerEventId: string | null;
  mode: string; // "live" | "dry_run"
  status: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  stepsJson: string;
  errorSummary: string | null;
}

/**
 * Immutable release-decision history. One row per
 * accepted OR rejected candidate with human-readable reasons.
 */
export interface ReleaseDecisionsTable {
  versionId: Generated<string>;
  decisionId: string; // uuidv7
  itemKey: string;
  mode: "automatic" | "interactive";
  outcome: "accepted" | "rejected";
  guid: string;
  title: string;
  reasons: string; // JSON array of human-readable strings
  overridden: number; // 0/1 — operator manual override of the automatic verdict
  blocked: number; // 0/1 — also added to the durable blocklist
  decidedAt: string;
}

/**
 * Durable blocklist. Expired entries stop blocking but
 * remain listed until explicitly removed.
 */
export interface ReleaseBlocklistTable {
  guid: string; // primary key
  itemKey: string;
  reason: string;
  expiresAt: string | null; // null = permanent
  createdAt: string;
}

const MIGRATIONS: Array<{ name: string; sqlite: string[]; postgres: string[] }> = [
  {
    name: "0001_initial_schema",
    sqlite: [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','viewer')),
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        csrf_token TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        producer TEXT NOT NULL,
        subject TEXT,
        correlation_id TEXT,
        causation_id TEXT,
        payload TEXT NOT NULL,
        metadata TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_events_type ON events(type)`,
      `CREATE INDEX IF NOT EXISTS idx_events_occurred ON events(occurred_at)`,
      `CREATE INDEX IF NOT EXISTS idx_events_correlation ON events(correlation_id)`,
      `CREATE TABLE IF NOT EXISTS scheduler_jobs (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        job_key TEXT NOT NULL UNIQUE,
        schedule TEXT NOT NULL,
        last_run_at TEXT,
        next_run_at TEXT,
        locked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS plugin_state (
        plugin_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        restart_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`,
    ],
    postgres: [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','viewer')),
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        csrf_token TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        producer TEXT NOT NULL,
        subject TEXT,
        correlation_id TEXT,
        causation_id TEXT,
        payload JSONB NOT NULL,
        metadata JSONB
      )`,
      `CREATE INDEX IF NOT EXISTS idx_events_type ON events(type)`,
      `CREATE INDEX IF NOT EXISTS idx_events_occurred ON events(occurred_at)`,
      `CREATE INDEX IF NOT EXISTS idx_events_correlation ON events(correlation_id)`,
      `CREATE TABLE IF NOT EXISTS scheduler_jobs (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        job_key TEXT NOT NULL UNIQUE,
        schedule TEXT NOT NULL,
        last_run_at TEXT,
        next_run_at TEXT,
        locked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS plugin_state (
        plugin_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        restart_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`,
    ],
  },
  {
    name: "0002_phase2_plugin_state_and_webhooks",
    sqlite: [
      `ALTER TABLE plugin_state ADD COLUMN installed_source TEXT`,
      `ALTER TABLE plugin_state ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE plugin_state ADD COLUMN capabilities_snapshot TEXT`,
      `CREATE TABLE IF NOT EXISTS outbound_webhooks (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        url TEXT NOT NULL,
        event_types TEXT NOT NULL,
        secret_env_var TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      )`,
    ],
    postgres: [
      `ALTER TABLE plugin_state ADD COLUMN IF NOT EXISTS installed_source TEXT`,
      `ALTER TABLE plugin_state ADD COLUMN IF NOT EXISTS enabled INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE plugin_state ADD COLUMN IF NOT EXISTS capabilities_snapshot TEXT`,
      `CREATE TABLE IF NOT EXISTS outbound_webhooks (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        url TEXT NOT NULL,
        event_types TEXT NOT NULL,
        secret_env_var TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      )`,
    ],
  },
  {
    name: "0004_phase6_ui_preferences_and_themes",
    sqlite: [
      `CREATE TABLE IF NOT EXISTS ui_preferences (
        user_id TEXT PRIMARY KEY,
        preferences TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS themes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        tokens TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
    postgres: [
      `CREATE TABLE IF NOT EXISTS ui_preferences (
        user_id TEXT PRIMARY KEY,
        preferences JSONB NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS themes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        tokens JSONB NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    name: "0005_wave2_onboarding_state",
    sqlite: [
      `CREATE TABLE IF NOT EXISTS bootstrap_lock (
        id TEXT PRIMARY KEY,
        touched_at TEXT NOT NULL
      )`,
      `INSERT OR IGNORE INTO bootstrap_lock (id, touched_at) VALUES ('global', '1970-01-01T00:00:00.000Z')`,
      `CREATE TABLE IF NOT EXISTS onboarding_state (
        id TEXT PRIMARY KEY,
        steps TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
    postgres: [
      `CREATE TABLE IF NOT EXISTS bootstrap_lock (
        id TEXT PRIMARY KEY,
        touched_at TEXT NOT NULL
      )`,
      `INSERT INTO bootstrap_lock (id, touched_at) VALUES ('global', '1970-01-01T00:00:00.000Z') ON CONFLICT (id) DO NOTHING`,
      `CREATE TABLE IF NOT EXISTS onboarding_state (
        id TEXT PRIMARY KEY,
        steps TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    name: "0006_wave3_media_state",
    sqlite: [
      `CREATE TABLE IF NOT EXISTS plugin_documents (
        plugin_id TEXT NOT NULL,
        doc_key TEXT NOT NULL,
        doc TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (plugin_id, doc_key)
      )`,
      `CREATE TABLE IF NOT EXISTS libraries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        root_path TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('series','movie','mixed')),
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS media_catalog (
        file_id TEXT PRIMARY KEY,
        library_id TEXT NOT NULL REFERENCES libraries(id),
        item_key TEXT NOT NULL,
        path TEXT NOT NULL,
        quality TEXT NOT NULL,
        method TEXT NOT NULL CHECK (method IN ('hardlink','copy')),
        source_hash TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_media_import_identity ON media_catalog(source_hash, path)`,
      `CREATE INDEX IF NOT EXISTS idx_media_library ON media_catalog(library_id)`,
      `CREATE INDEX IF NOT EXISTS idx_media_item ON media_catalog(item_key)`,
    ],
    postgres: [
      `CREATE TABLE IF NOT EXISTS plugin_documents (
        plugin_id TEXT NOT NULL,
        doc_key TEXT NOT NULL,
        doc JSONB NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (plugin_id, doc_key)
      )`,
      `CREATE TABLE IF NOT EXISTS libraries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        root_path TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('series','movie','mixed')),
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS media_catalog (
        file_id TEXT PRIMARY KEY,
        library_id TEXT NOT NULL REFERENCES libraries(id),
        item_key TEXT NOT NULL,
        path TEXT NOT NULL,
        quality TEXT NOT NULL,
        method TEXT NOT NULL CHECK (method IN ('hardlink','copy')),
        source_hash TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_media_import_identity ON media_catalog(source_hash, path)`,
      `CREATE INDEX IF NOT EXISTS idx_media_library ON media_catalog(library_id)`,
      `CREATE INDEX IF NOT EXISTS idx_media_item ON media_catalog(item_key)`,
    ],
  },
  {
    name: "0007_wave5_download_jobs",
    sqlite: [
      `CREATE TABLE IF NOT EXISTS download_jobs (
        job_id TEXT PRIMARY KEY,
        item_key TEXT NOT NULL,
        title TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('torrent','usenet')),
        provider_plugin_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued','downloading','paused','completed','failed','cancelled')),
        progress_percent INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        received_bytes INTEGER NOT NULL DEFAULT 0,
        eta_at TEXT,
        warnings TEXT NOT NULL DEFAULT '[]',
        retry_count INTEGER NOT NULL DEFAULT 0,
        source_ref TEXT NOT NULL,
        failure_reason TEXT,
        removed INTEGER NOT NULL DEFAULT 0,
        import_handoff_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // Idempotency: one active job per (itemKey, source). Partial unique
      // index keeps durable history rows (removed=1) out of the constraint.
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_download_jobs_active ON download_jobs(item_key, source) WHERE removed = 0`,
      `CREATE INDEX IF NOT EXISTS idx_download_jobs_state ON download_jobs(state)`,
    ],
    postgres: [
      `CREATE TABLE IF NOT EXISTS download_jobs (
        job_id TEXT PRIMARY KEY,
        item_key TEXT NOT NULL,
        title TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('torrent','usenet')),
        provider_plugin_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued','downloading','paused','completed','failed','cancelled')),
        progress_percent INTEGER NOT NULL DEFAULT 0,
        size_bytes BIGINT NOT NULL DEFAULT 0,
        received_bytes BIGINT NOT NULL DEFAULT 0,
        eta_at TEXT,
        warnings JSONB NOT NULL DEFAULT '[]',
        retry_count INTEGER NOT NULL DEFAULT 0,
        source_ref TEXT NOT NULL,
        failure_reason TEXT,
        removed SMALLINT NOT NULL DEFAULT 0,
        import_handoff_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_download_jobs_active ON download_jobs(item_key, source) WHERE removed = 0`,
      `CREATE INDEX IF NOT EXISTS idx_download_jobs_state ON download_jobs(state)`,
    ],
  },
  {
    name: "0008_wave7_decisions_blocklist",
    sqlite: [
      `CREATE TABLE IF NOT EXISTS release_decisions (
        decision_id TEXT PRIMARY KEY,
        item_key TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('automatic','interactive')),
        outcome TEXT NOT NULL CHECK (outcome IN ('accepted','rejected')),
        guid TEXT NOT NULL,
        title TEXT NOT NULL,
        reasons TEXT NOT NULL DEFAULT '[]',
        overridden INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0,
        decided_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_decisions_item ON release_decisions(item_key, decided_at)`,
      `CREATE TABLE IF NOT EXISTS release_blocklist (
        guid TEXT PRIMARY KEY,
        item_key TEXT NOT NULL,
        reason TEXT NOT NULL,
        expires_at TEXT,
        created_at TEXT NOT NULL
      )`,
    ],
    postgres: [
      `CREATE TABLE IF NOT EXISTS release_decisions (
        decision_id TEXT PRIMARY KEY,
        item_key TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('automatic','interactive')),
        outcome TEXT NOT NULL CHECK (outcome IN ('accepted','rejected')),
        guid TEXT NOT NULL,
        title TEXT NOT NULL,
        reasons JSONB NOT NULL DEFAULT '[]',
        overridden SMALLINT NOT NULL DEFAULT 0,
        blocked SMALLINT NOT NULL DEFAULT 0,
        decided_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_decisions_item ON release_decisions(item_key, decided_at)`,
      `CREATE TABLE IF NOT EXISTS release_blocklist (
        guid TEXT PRIMARY KEY,
        item_key TEXT NOT NULL,
        reason TEXT NOT NULL,
        expires_at TEXT,
        created_at TEXT NOT NULL
      )`,
    ],
  },
  {
    name: "0009_wave9_operations",
    sqlite: [
      `ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1`,
      `CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        actor_user_id TEXT,
        actor_username TEXT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        occurred_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_audit_occurred ON audit_log(occurred_at)`,
      `ALTER TABLE api_keys ADD COLUMN expires_at TEXT`,
      `ALTER TABLE outbound_webhooks ADD COLUMN last_status TEXT`,
      `ALTER TABLE outbound_webhooks ADD COLUMN last_delivery_at TEXT`,
      `ALTER TABLE outbound_webhooks ADD COLUMN last_detail TEXT`,
      `ALTER TABLE download_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS idx_download_jobs_priority ON download_jobs(priority)`,
    ],
    postgres: [
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS active SMALLINT NOT NULL DEFAULT 1`,
      `CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        actor_user_id TEXT,
        actor_username TEXT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        detail JSONB NOT NULL DEFAULT '{}',
        occurred_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_audit_occurred ON audit_log(occurred_at)`,
      `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS expires_at TEXT`,
      `ALTER TABLE outbound_webhooks ADD COLUMN IF NOT EXISTS last_status TEXT`,
      `ALTER TABLE outbound_webhooks ADD COLUMN IF NOT EXISTS last_delivery_at TEXT`,
      `ALTER TABLE outbound_webhooks ADD COLUMN IF NOT EXISTS last_detail TEXT`,
      `ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS idx_download_jobs_priority ON download_jobs(priority)`,
    ],
  },
  {
    name: "0010_existing_media_origin",
    sqlite: [
      `ALTER TABLE media_catalog RENAME TO media_catalog_before_existing_origin`,
      `CREATE TABLE media_catalog (
        file_id TEXT PRIMARY KEY,
        library_id TEXT NOT NULL REFERENCES libraries(id),
        item_key TEXT NOT NULL,
        path TEXT NOT NULL,
        quality TEXT NOT NULL,
        method TEXT NOT NULL CHECK (method IN ('hardlink','copy','existing')),
        source_hash TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `INSERT INTO media_catalog (file_id, library_id, item_key, path, quality, method, source_hash, imported_at, updated_at)
       SELECT file_id, library_id, item_key, path, quality, method, source_hash, imported_at, updated_at
       FROM media_catalog_before_existing_origin`,
      `DROP TABLE media_catalog_before_existing_origin`,
      `CREATE UNIQUE INDEX idx_media_import_identity ON media_catalog(source_hash, path)`,
      `CREATE INDEX idx_media_library ON media_catalog(library_id)`,
      `CREATE INDEX idx_media_item ON media_catalog(item_key)`,
    ],
    postgres: [
      `ALTER TABLE media_catalog DROP CONSTRAINT IF EXISTS media_catalog_method_check`,
      `ALTER TABLE media_catalog ADD CONSTRAINT media_catalog_method_check CHECK (method IN ('hardlink','copy','existing'))`,
    ],
  },
  {
    name: "0011_download_provider_job_identity",
    sqlite: [
      `ALTER TABLE download_jobs ADD COLUMN provider_job_id TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_download_jobs_provider_job ON download_jobs(provider_plugin_id, provider_job_id)`,
    ],
    postgres: [
      `ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS provider_job_id TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_download_jobs_provider_job ON download_jobs(provider_plugin_id, provider_job_id)`,
    ],
  },
  {
    name: "0012_download_provider_job_integrity",
    sqlite: [
      `DROP INDEX IF EXISTS idx_download_jobs_provider_job`,
      `CREATE UNIQUE INDEX idx_download_jobs_provider_job ON download_jobs(provider_plugin_id, provider_job_id) WHERE provider_job_id IS NOT NULL`,
    ],
    postgres: [
      `DROP INDEX IF EXISTS idx_download_jobs_provider_job`,
      `CREATE UNIQUE INDEX idx_download_jobs_provider_job ON download_jobs(provider_plugin_id, provider_job_id) WHERE provider_job_id IS NOT NULL`,
    ],
  },
  {
    name: "0013_scheduler_management",
    sqlite: [
      `ALTER TABLE scheduler_jobs ADD COLUMN default_schedule TEXT`,
      `ALTER TABLE scheduler_jobs ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`,
      `CREATE TABLE scheduler_runs (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        job_key TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        state TEXT NOT NULL,
        outcome TEXT,
        error TEXT,
        duration_ms INTEGER
      )`,
      `CREATE INDEX idx_scheduler_runs_job_started ON scheduler_runs(job_key, started_at DESC)`,
    ],
    postgres: [
      `ALTER TABLE scheduler_jobs ADD COLUMN IF NOT EXISTS default_schedule TEXT`,
      `ALTER TABLE scheduler_jobs ADD COLUMN IF NOT EXISTS enabled INTEGER NOT NULL DEFAULT 1`,
      `CREATE TABLE IF NOT EXISTS scheduler_runs (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        job_key TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        state TEXT NOT NULL,
        outcome TEXT,
        error TEXT,
        duration_ms INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_scheduler_runs_job_started ON scheduler_runs(job_key, started_at DESC)`,
    ],
  },
  {
    name: "0014_download_job_correlation",
    sqlite: [`ALTER TABLE download_jobs ADD COLUMN correlation_id TEXT`],
    postgres: [`ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS correlation_id TEXT`],
  },
  {
    name: "0015_mcp_desired_configuration",
    sqlite: [
      `ALTER TABLE plugin_state ADD COLUMN desired_config TEXT`,
    ],
    postgres: [
      `ALTER TABLE plugin_state ADD COLUMN IF NOT EXISTS desired_config JSONB`,
    ],
  },
  {
    name: "0016_user_avatars",
    sqlite: [`ALTER TABLE users ADD COLUMN avatar TEXT`],
    postgres: [`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar TEXT`],
  },
  {
    name: "0017_job_run_context",
    sqlite: [
      `ALTER TABLE scheduler_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'scheduled'`,
      `ALTER TABLE scheduler_runs ADD COLUMN retry_of TEXT`,
      `ALTER TABLE scheduler_runs ADD COLUMN details TEXT`,
      `CREATE INDEX idx_scheduler_runs_started ON scheduler_runs(started_at DESC, id)`,
    ],
    postgres: [
      `ALTER TABLE scheduler_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'scheduled'`,
      `ALTER TABLE scheduler_runs ADD COLUMN retry_of TEXT`,
      `ALTER TABLE scheduler_runs ADD COLUMN details TEXT`,
      `CREATE INDEX idx_scheduler_runs_started ON scheduler_runs(started_at DESC, id)`,
    ],
  },
  {
    name: "0018_multi_version_media",
    sqlite: [
      `ALTER TABLE media_catalog ADD COLUMN version_id TEXT NOT NULL DEFAULT 'default'`,
      `ALTER TABLE download_jobs ADD COLUMN version_id TEXT NOT NULL DEFAULT 'default'`,
      `DROP INDEX IF EXISTS idx_download_jobs_active`,
      `CREATE UNIQUE INDEX idx_download_jobs_active ON download_jobs(item_key, version_id, source) WHERE removed = 0`,
    ],
    postgres: [
      `ALTER TABLE media_catalog ADD COLUMN IF NOT EXISTS version_id TEXT NOT NULL DEFAULT 'default'`,
      `ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS version_id TEXT NOT NULL DEFAULT 'default'`,
      `DROP INDEX IF EXISTS idx_download_jobs_active`,
      `CREATE UNIQUE INDEX idx_download_jobs_active ON download_jobs(item_key, version_id, source) WHERE removed = 0`,
    ],
  },
  {
    name: "0019_version_release_decisions",
    sqlite: [`ALTER TABLE release_decisions ADD COLUMN version_id TEXT NOT NULL DEFAULT 'default'`],
    postgres: [`ALTER TABLE release_decisions ADD COLUMN IF NOT EXISTS version_id TEXT NOT NULL DEFAULT 'default'`],
  },
  {
    // Visual Flows. Additive only: new tables and
    // indexes; no existing table changes. Both dialects store the definition
    // and step traces as validated TEXT JSON, so reads are identical.
    name: "0020_visual_flows",
    sqlite: [
      `CREATE TABLE IF NOT EXISTS automation_flows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 1,
        trigger_type TEXT NOT NULL,
        trigger_key TEXT NOT NULL DEFAULT '',
        definition_json TEXT NOT NULL,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_run_at TEXT,
        last_status TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_automation_flows_enabled_trigger ON automation_flows(enabled, trigger_type, trigger_key)`,
      `CREATE TABLE IF NOT EXISTS automation_flow_runs (
        id TEXT PRIMARY KEY,
        flow_id TEXT NOT NULL REFERENCES automation_flows(id) ON DELETE CASCADE,
        correlation_id TEXT NOT NULL,
        causation_id TEXT,
        trigger_event_id TEXT,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        steps_json TEXT NOT NULL,
        error_summary TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_automation_flow_runs_flow_started ON automation_flow_runs(flow_id, started_at DESC)`,
    ],
    postgres: [
      `CREATE TABLE IF NOT EXISTS automation_flows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 1,
        trigger_type TEXT NOT NULL,
        trigger_key TEXT NOT NULL DEFAULT '',
        definition_json TEXT NOT NULL,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_run_at TEXT,
        last_status TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_automation_flows_enabled_trigger ON automation_flows(enabled, trigger_type, trigger_key)`,
      `CREATE TABLE IF NOT EXISTS automation_flow_runs (
        id TEXT PRIMARY KEY,
        flow_id TEXT NOT NULL REFERENCES automation_flows(id) ON DELETE CASCADE,
        correlation_id TEXT NOT NULL,
        causation_id TEXT,
        trigger_event_id TEXT,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        steps_json TEXT NOT NULL,
        error_summary TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_automation_flow_runs_flow_started ON automation_flow_runs(flow_id, started_at DESC)`,
    ],
  },
  {
    name: "0021_device_tokens",
    sqlite: [
      `CREATE TABLE IF NOT EXISTS device_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        client TEXT NOT NULL,
        client_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        revoked_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_device_tokens_user_device ON device_tokens(user_id, device_id)`,
      `CREATE INDEX IF NOT EXISTS idx_device_tokens_user_revoked ON device_tokens(user_id, revoked_at)`,
    ],
    postgres: [
      `CREATE TABLE IF NOT EXISTS device_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        client TEXT NOT NULL,
        client_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        revoked_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_device_tokens_user_device ON device_tokens(user_id, device_id)`,
      `CREATE INDEX IF NOT EXISTS idx_device_tokens_user_revoked ON device_tokens(user_id, revoked_at)`,
    ],
  },
  {
    name: "0022_device_token_protocol",
    sqlite: [`ALTER TABLE device_tokens ADD COLUMN protocol TEXT NOT NULL DEFAULT 'jellyfin'`],
    postgres: [`ALTER TABLE device_tokens ADD COLUMN IF NOT EXISTS protocol TEXT NOT NULL DEFAULT 'jellyfin'`],
  },
];

class InlineMigrationProvider implements MigrationProvider {
  constructor(private readonly dialect: Dialect) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    const dialect = this.dialect;
    const out: Record<string, Migration> = {};
    for (const m of MIGRATIONS) {
      out[m.name] = {
        async up(db: Kysely<unknown>) {
          // Use the dialect captured from the outer connection, not the
          // transaction wrapper: the wrapper does not carry the dialect tag.
          const statements = dialect === "postgres" ? m.postgres : m.sqlite;
          for (const sql of statements) {
            await (db as unknown as { executeQuery(q: unknown): Promise<unknown> }).executeQuery({
              sql,
              parameters: [],
              query: { kind: "RawNode", sqlFragments: [sql], parameters: [] },
            } as never);
          }
        },
      };
    }
    return out;
  }
}

export async function openDatabase(opts: {
  dialect: Dialect;
  sqlitePath?: string;
  postgresUrl?: string;
  /** Receives the error of a PostgreSQL connection that ended outside a query. */
  onConnectionError?: (error: Error) => void;
}): Promise<Kysely<Db>> {
  if (opts.dialect === "postgres") {
    if (!opts.postgresUrl) throw new Error("postgresUrl required for postgres dialect");
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: opts.postgresUrl });
    // A database restart ends idle connections. Without a listener, that 'error'
    // event stops the server. The pool drops the connection and opens a new one
    // for the next query. The pool repeats the error of an idle connection, and
    // has no listener for a connection that a transaction holds.
    const onConnectionError = opts.onConnectionError ?? ((error: Error) => console.error("PostgreSQL connection ended:", error.message));
    pool.on("connect", (client) => { client.on("error", onConnectionError); });
    pool.on("error", () => undefined);
    // Eagerly verify connectivity so boot fails loudly on a bad URL.
    await pool.query("SELECT 1");
    const db = new Kysely<Db>({
      dialect: new PostgresDialect({ pool }),
      plugins: [new CamelCasePlugin()],
    });
    (db as unknown as { __tantalarDialect: Dialect }).__tantalarDialect = "postgres";
    return db;
  }
  const path = opts.sqlitePath ?? "./data/tantalar.db";
  const sqlite = new Database(path);
  // Verify that WAL is really active: some network and FUSE storage refuses it
  // and SQLite then stays in rollback mode without an error.
  const journalMode = String(sqlite.pragma("journal_mode = WAL", { simple: true })).toLowerCase();
  if (journalMode !== "wal" && journalMode !== "memory" && path !== "") {
    sqlite.close();
    throw new Error(`SQLite could not enable write-ahead logging (journal mode is ${journalMode}). Move the database to a local disk.`);
  }
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  // WAL mode is verified above; NORMAL sync avoids an fsync per autocommit
  // transaction while remaining crash-safe against process exit.
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("temp_store = MEMORY");
  sqlite.pragma("cache_size = -64000");
  if (path !== ":memory:" && path !== "") {
    sqlite.pragma("mmap_size = 268435456");
  }
  const db = new Kysely<Db>({
    dialect: new SqliteDialect({ database: { prepare: keptStatements(sqlite), close: () => { sqlite.close(); } } }),
    plugins: [new ColumnNames()],
  });
  (db as unknown as { __tantalarDialect: Dialect }).__tantalarDialect = "sqlite";
  (db as unknown as { [SQLITE_HANDLE]?: Database.Database })[SQLITE_HANDLE] = sqlite;
  return db;
}

/** The rows of one result have the same columns, so each name is converted one time and not for each row. SQLite has no nested values. */
class ColumnNames extends CamelCasePlugin {
  override async transformResult({ result }: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    const columns = Object.keys(result.rows[0] ?? {}).map(column => [column, this.camelCase(column)] as const);
    if (columns.every(([column, name]) => column === name)) return result;
    return { ...result, rows: result.rows.map(row => {
      const named: UnknownRow = {};
      for (const [column, name] of columns) named[name] = row[column];
      return named;
    }) };
  }
}

/** Prepared statements that stay for the next query with the same text. */
const KEPT_STATEMENTS = 200;

/** To prepare a small query takes longer than to run it, and each request sends the same few queries. */
function keptStatements(sqlite: Database.Database): (sql: string) => Database.Statement {
  const statements = new Map<string, Database.Statement>();
  return (sql) => {
    let statement = statements.get(sql);
    // A statement that still gives rows to one reader cannot serve another.
    if (statement?.busy) return sqlite.prepare(sql);
    statements.delete(sql);
    statement ??= sqlite.prepare(sql);
    if (/^(?:select|insert|update|delete|begin|commit|rollback)\b/i.test(sql)) statements.set(sql, statement);
    if (statements.size > KEPT_STATEMENTS) statements.delete(statements.keys().next().value!);
    return statement;
  };
}

/** Run all pending migrations; returns applied migration names this run. */
export async function migrate(db: Kysely<Db>): Promise<string[]> {
  const dialect =
    (db as unknown as { __tantalarDialect?: Dialect }).__tantalarDialect ?? "sqlite";
  const exec = db as unknown as { executeQuery(q: unknown): Promise<unknown> };
  await exec.executeQuery({
    sql: "SELECT 1",
    parameters: [],
    query: { kind: "RawNode", sqlFragments: ["SELECT 1"], parameters: [] },
  } as never);
  // Ensure tracking table exists before the Kysely migrator touches it.
  await exec.executeQuery({
    sql: "CREATE TABLE IF NOT EXISTS kysely_migrations (name TEXT PRIMARY KEY, timestamp TEXT NOT NULL)",
    parameters: [],
    query: {
      kind: "RawNode",
      sqlFragments: ["CREATE TABLE IF NOT EXISTS kysely_migrations (name TEXT PRIMARY KEY, timestamp TEXT NOT NULL)"],
      parameters: [],
    },
  } as never);
  const options = {
    db: db as unknown as Kysely<any>,
    provider: new InlineMigrationProvider(dialect),
  };
  let { error, results } = await new Migrator(options).migrateToLatest();
  // An earlier version had migration 0021 without 0020, so a database can hold 0021 alone.
  // Permit only that specific history. Keep strict ordering for all other databases.
  if (error instanceof Error && error.message.startsWith("corrupted migrations: expected previously executed migration 0021_device_tokens ")) {
    const { rows } = await sql<{ name: string }>`SELECT name FROM kysely_migration ORDER BY timestamp, name`.execute(db);
    const expected = MIGRATIONS.map(m => m.name).sort();
    const flows = expected.indexOf("0020_visual_flows");
    expected.splice(flows, 2, "0021_device_tokens", "0020_visual_flows");
    if (rows.some((row, i) => row.name !== expected[i])) throw error;
    ({ error, results } = await new Migrator({ ...options, allowUnorderedMigrations: true }).migrateToLatest());
  }
  if (error) throw error;
  return (results ?? []).filter((r) => r.status === "Success").map((r) => r.migrationName);
}
export * from "./repositories.js";
export * from "./download-jobs.js";
export * from "./decisions.js";
