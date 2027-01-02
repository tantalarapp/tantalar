/**
 * Kernel boot (architecture §4): config -> DB migrate -> event log ->
 * container -> supervisor -> HTTP. Owns graceful shutdown ordering.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, readFile, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, dirname, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadConfig, dumpConfig, CLIENT_PROTOCOLS, clientListenerSettings, unsecret, resolveFlowsPolicy, resolveRemotePolicy, redactRemoteNetwork, type ClientProtocol, type LoadedConfig } from "@tantalar/config";
import { DOWNLOAD_APPS } from "./download-route.js";
import { DownloadApps } from "./download-apps.js";
import { RemoteAccess, hostGatewayAddresses } from "./remote-access.js";
import { openDatabase, migrate, DownloadJobStore, getSqliteDatabase, type Db, type Dialect, type LibraryRecord, type MediaCatalogRecord } from "@tantalar/db";
import { PluginDocumentStore, LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { Kysely } from "kysely";
import pino, { type Logger } from "pino";
import { AuthService } from "./auth.js";
import { AccountPreferences, preferencesText } from "./ui-preferences.js";
import { EventBus } from "./events.js";
import { ServiceContainer, type CapabilityProvider } from "./container.js";
import { Scheduler } from "./scheduler.js";
import { FlowEngine } from "./flow-engine.js";
import { createCoreFlowActions } from "./flow-actions.js";
import { GuardedHttpExecutor } from "./flow-http.js";
import { SandboxedScriptExecutor } from "./flow-script.js";
import { registerLibraryJobs } from "./runtime-jobs.js";
import { Backups, HOST_POLICY_KEY, applyPendingConfiguration, readRuntimeConfiguration, withoutHostPolicy } from "./backups.js";
import { assertSqliteStorage, checkStorage } from "./storage-check.js";
import { createUpdateInstaller } from "./update-installer.js";
import { Updates, activeWork } from "./updates.js";
import { VersionProfiles } from "./version-profiles.js";
import { WebhookDeliveries } from "./webhook-delivery.js";
import { QualitySettings } from "./quality-settings.js";
import { releaseNameParts } from "./release-name.js";
import { runReleaseFeed } from "./acquisition/release-feed.js";
import { runUpgradeSearch } from "./acquisition/upgrade-search.js";
import { Supervisor } from "./supervisor.js";
import { PluginInstallationManager, installedPluginEntry } from "./plugin-installation.js";
import type { PluginPackageOptions } from "./plugin-package.js";
import { firstPartyPluginEnvironment } from "./plugin-environment.js";
import { buildServer } from "./http.js";
import { registerMcpBridge } from "./mcp-bridge.js";
import { configuredFfmpegCommand, verifyHardwareEncoders } from "./ffmpeg-command.js";
import { catalogPath, catalogProbes } from "./catalog-probes.js";
import { fileSources } from "./file-sources.js";
import { CatalogRematch, rematchFile, rematchFinish, rematchSettle, scanBatchFull, showOf, type RematchFileDeps } from "./catalog-rematch.js";
import { probeMedia, type MediaProbeDetail } from "./media-probe.js";
import { type ServingDeps } from "./serving.js";
import { upcomingReleases } from "./upcoming.js";
import { catalogSeriesFiles } from "./series-groups.js";
import { MANAGED_ARTWORK_OWNER, ManagedArtworkStore } from "./managed-artwork.js";
import { countChanges, createListRevision, createManagedRevision, createServingInvoke, keptSetting } from "./kept-lists.js";
import { createMovieMetadataService } from "./movie-metadata.js";
import { DeviceTokenService } from "./jellyfin/device-tokens.js";
import { embyServerId } from "./jellyfin/emby.js";
import { loadJellyfinIdentity } from "./jellyfin/ids.js";
import { buildJellyfinServer } from "./jellyfin/server.js";
import { ClientPortError, assertPortFree, clientListenProblem, getAppPort, getListenerPort, setAppPort, setListenerPort } from "./jellyfin/port-setting.js";
import { isContainerInstall } from "./update-installer.js";
import type { CatalogSource, JellyfinServing } from "./jellyfin/catalog.js";
import { PluginLifecycleManager, type PluginSet, type PluginSetEntry } from "./lifecycle.js";
import { LibraryService } from "./library.js";
import { LibraryScans } from "./library-scans.js";
import { catalogIdentificationWarning, catalogIdentity, identifyCatalogFile, prepareFilm, releaseMissingTitles, replaceRemovedDestination, acquireReturnedFiles, SeriesAcquisitions } from "./catalog-identification.js";
import { movieExtra } from "./movie-evidence.js";
import type { ComparedUploads } from "./indexer-budget.js";
import { CONFIGURED_INDEXERS, IndexerSettingsService, type GrabRequest } from "./indexer-settings.js";
import { SecretStore } from "./secret-store.js";
import { watchSyncCredentials } from "./watch-sync/providers.js";
import { DownloadVpn, lastSentTunnelHealth, VPN_CONTROL, VPN_PLUGIN } from "./download-vpn.js";
import { DownloadUsageRecorder } from "./download-usage.js";
import { GpuMonitor } from "./gpu-monitor.js";
import { SystemLoadMonitor, parseSystemLoadEvent } from "./system-load.js";
import { primaryDownloadDisk, readDownloadDisk } from "./ops-routes.js";
import { FAILED_RECHECK_MS, hasDownloadSyncWork, QueueJobOwners, reportLostDownload, syncDownloadJobs, type ImportHandoff } from "./download-manager.js";
import { getStrictVerification } from "./import-verification.js";
import { autoSearchManaged, DEFERRED_REASON, hasAutomaticIndexer, normalizeQualityProfile, runAutomaticAcquisition } from "./acquisition/managed-search.js";
import { candidateMatchesExisting, FilmListService } from "./film-lists.js";
import { MediaSegmentStore } from "./media-segments.js";
import { SeekPreviewService } from "./seek-previews.js";
import { ReleaseDecisionStore } from "@tantalar/db";
import { EventTypes, CapabilityNames, isVideoFile, mediaContainerOf, parseEpisodeItemKey, parseQualityLabel, uuidv7, type DownloadJobRecord, type ImportResult, type LibraryEntry } from "@tantalar/contracts";

const SERVING_CAPABILITY = "dev.tantalar.capability.serving";
const MCP_PLUGIN_ID = "dev.tantalar.plugin.mcp";
const MCP_MANIFEST_PATH = "plugins/mcp-server/manifest.json";
/** How often the server checks the download VPN tunnel. */
const TUNNEL_CHECK_MS = 30_000;
const MCP_DEFAULT_CONFIG = {
  http: { enabled: true, bind: "127.0.0.1", port: 8642, tlsViaProxy: false },
  mutatingToolsEnabled: false,
  limits: { timeoutMs: 30_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 120 },
} satisfies Record<string, unknown>;

/** Decode the SQLite TEXT or PostgreSQL JSONB representation. */
export function decodeMcpDesiredConfig(value: unknown): Record<string, unknown> {
  const decoded = typeof value === "string" ? JSON.parse(value) as unknown : value;
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new Error("stored MCP configuration must be an object");
  }
  return structuredClone(decoded as Record<string, unknown>);
}

/** Every value of `file` is the same in `saved`. */
const agrees = (file: unknown, saved: unknown): boolean => file && typeof file === "object"
  ? Object.entries(file).every(([key, value]) => agrees(value, (saved as Record<string, unknown> | null | undefined)?.[key]))
  : file === saved;

/**
 * Desired MCP entry at boot. Precedence: stored state, top-level `mcp`
 * config, plugin-set entry, then the contract default (loopback Streamable
 * HTTP, read-only tools). The default makes a stock install mount MCP without
 * an Apply. A plugin-set `enabled: false` or any stored `enabled = 0` stays
 * an opt-out.
 */
export function resolveMcpDesiredEntry(input: {
  readonly fileEntry?: PluginSetEntry;
  readonly configuredMcp?: unknown;
  readonly persisted?: { readonly enabled: number; readonly installedSource: string | null; readonly desiredConfig: unknown } | null;
  readonly onInvalidPersisted?: () => void;
  /** Settings saved in Control replace the file, and at least one setting of the file has another value there. */
  readonly onFileOverridden?: () => void;
}): PluginSetEntry {
  let entry: PluginSetEntry | undefined = input.fileEntry;
  if (input.configuredMcp !== undefined) {
    entry = {
      enabled: true,
      manifestPath: entry?.manifestPath ?? MCP_MANIFEST_PATH,
      config: structuredClone(input.configuredMcp as Record<string, unknown>),
    };
  }
  if (input.persisted?.desiredConfig != null) {
    try {
      const config = decodeMcpDesiredConfig(input.persisted.desiredConfig);
      if (entry?.config && !agrees(entry.config, config)) input.onFileOverridden?.();
      entry = {
        enabled: input.persisted.enabled === 1,
        manifestPath: input.persisted.installedSource ?? entry?.manifestPath ?? MCP_MANIFEST_PATH,
        config,
      };
    } catch {
      input.onInvalidPersisted?.();
    }
  }
  entry ??= { enabled: true, manifestPath: MCP_MANIFEST_PATH, config: structuredClone(MCP_DEFAULT_CONFIG) };
  if (entry.enabled && !entry.manifestPath) entry = { ...entry, manifestPath: MCP_MANIFEST_PATH };
  // A stored opt-out never opens a listener, even without a readable config.
  return input.persisted?.enabled === 0 ? { ...entry, enabled: false } : entry;
}

export const DEFAULT_HLS_FFMPEG_ARGS = [
  "-hide_banner", "-loglevel", "error", "-y",
  "-re", "-threads", "2", "-filter_threads", "2", "-filter_complex_threads", "2",
  "-i", "{{inputPath}}",
  "-map", "0:v:0", "-map", "0:a:0?", "-sn",
  "-vf", "scale=-2:min(720\\,ih)",
  "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-crf", "24",
  "-maxrate", "2500k", "-bufsize", "5000k",
  "-c:a", "aac", "-ac", "2", "-ar", "48000",
  "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
  "-hls_flags", "independent_segments+temp_file",
  "-hls_segment_filename", "{{sessionIdPlaceholder}}/seg%05d.ts",
  "{{sessionIdPlaceholder}}/playlist.m3u8",
] as const;

export interface BootOptions {
  profileFile?: string;
  hostFile?: string;
  cliOverrides?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  /** Test hook: skip mounting plugins declared in config. */
  skipConfigPlugins?: boolean;
  /** Test hook: override plugin entry resolution root. */
  pluginRoot?: string;
  /** Host-only test trust injection. */
  pluginPackageOptions?: PluginPackageOptions;
}

export interface ReadinessReport {
  /** True only when listening AND every required capability has a live provider. */
  ready: boolean;
  listening: boolean;
  /** Required capabilities with no provider right now (empty when ready). */
  missingCapabilities: string[];
}

export interface Kernel {
  config: LoadedConfig;
  db: Kysely<Db>;
  bus: EventBus;
  container: ServiceContainer;
  scheduler: Scheduler;
  updates: Updates;
  supervisor: Supervisor;
  systemLoad: SystemLoadMonitor;
  /** One owner for each queue job across sync, background imports and queue controls. */
  queueOwners: QueueJobOwners;
  auth: AuthService;
  pluginInstallations: PluginInstallationManager;
  filmLists: FilmListService;
  mediaSegments: MediaSegmentStore;
  seekPreviews: SeekPreviewService;
  ready(): boolean;
  /** Truthful readiness: mount completion alone is NOT capability readiness. */
  readiness(): ReadinessReport;
  listen(host?: string, port?: number): Promise<string>;
  shutdown(): Promise<void>;
  /** Rich ffprobe stream detail for a registered catalog file (last scan or playback). */
  getProbeDetail(fileId: string): MediaProbeDetail | undefined;
  /** Address of the Jellyfin-compatible listener; null when it is disabled or not listening. */
  readonly jellyfinAddress: string | null;
  /** Address of the Emby-compatible listener; null when it is disabled or not listening. */
  readonly embyAddress: string | null;
}

/** The `logging.level` setting. An unknown level gives a warning and "info", as other wrong settings do. */
function applyLogLevel(log: Logger, config: Record<string, unknown>): void {
  const setting = (config["logging"] as { level?: unknown } | null | undefined)?.level ?? "info";
  const level = String(setting).toLowerCase();
  const known = level === "silent" || Object.hasOwn(log.levels.values, level);
  log.level = known ? level : "info";
  if (!known) log.warn(`unknown logging.level "${String(setting)}"; using info. Use ${Object.keys(log.levels.values).join(", ")} or silent`);
}

/** The data folder that holds an imported configuration. */
function configurationLocation(initial: LoadedConfig) {
  const initialDb = unsecret(initial.config.database as never) as { dialect: string; sqlite?: { path: string } };
  const initialPath = initialDb.dialect === "sqlite" ? resolve(initialDb.sqlite?.path ?? "./data/tantalar.db") : undefined;
  const configurationDir = initialPath ? dirname(initialPath) : resolve("./data");
  return { initialPath, configurationDir };
}

/** The configuration that the server uses: the host layers, on top of an imported configuration. */
export async function loadServerConfig(options: BootOptions = {}, initial = loadConfig(options), configurationDir = configurationLocation(initial).configurationDir): Promise<LoadedConfig> {
  const imported = await readRuntimeConfiguration(configurationDir);
  for (const [key, value] of Object.entries(imported?.environment ?? {})) process.env[key] ??= value;
  const loaded = loadConfig({
    // Database location and the flows host policy come only from host
    // layers (defaults, YAML, CLI, env), never from an imported file.
    ...(imported ? { baseConfig: { ...withoutHostPolicy(imported.config), database: initial.config.database } } : {}),
    ...(options.profileFile ? { profileFile: options.profileFile } : {}),
    ...(options.hostFile ? { hostFile: options.hostFile } : {}),
    ...(options.cliOverrides ? { cliOverrides: options.cliOverrides as never } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  // The flows host policy is taken only from host layers (`initial` has no
  // imported base), whatever key survived in the imported configuration.
  {
    const effective = loaded.config as Record<string, unknown>;
    for (const key of Object.keys(effective)) if (HOST_POLICY_KEY.test(key)) delete effective[key];
    effective["flows"] = structuredClone(initial.config["flows"]);
    // Private remote access policy is host-managed in the same way.
    if (initial.config["remote"] !== undefined) effective["remote"] = structuredClone(initial.config["remote"]);
  }
  return loaded;
}

export async function boot(options: BootOptions = {}): Promise<Kernel> {
  const log = pino({ level: "info" });

  // 1. Config
  const initial = loadConfig(options);
  const { initialPath, configurationDir } = configurationLocation(initial);
  // Mandatory storage preflight: before a pending import, mkdir, migrations
  // or any writable open. It never changes the database or its journal files.
  if (initialPath) await assertSqliteStorage(initialPath, log);
  if (initialPath) await applyPendingConfiguration(configurationDir, initialPath);
  const loaded = await loadServerConfig(options, initial, configurationDir);
  applyLogLevel(log, loaded.config);
  for (const w of loaded.warnings) log.warn({ layer: w.layer }, w.message);
  // Validate remote access before the database or any listener opens. Any
  // problem stops boot: a dropped entry would turn proxy traffic into local traffic.
  const remoteEnv = (options.env ?? process.env)["TANTALAR_PLAYBACK_PROXY_IP"];
  const remotePolicy = resolveRemotePolicy(loaded.config as Record<string, unknown>, {
    gateways: hostGatewayAddresses(),
    ...(remoteEnv !== undefined ? { expectedPlaybackProxy: remoteEnv } : {}),
  });
  const remoteAccess = new RemoteAccess(remotePolicy, { log });
  const configuredMcp = (loaded.config as Record<string, unknown>)["mcp"];
  if (configuredMcp !== undefined && (!configuredMcp || typeof configuredMcp !== "object" || Array.isArray(configuredMcp))) {
    throw new Error("top-level MCP configuration must be an object");
  }

  // 2. DB open + migrate (env secrets arrive as {value, secret:true} wrappers;
  //    unsecret() resolves them for runtime use).
  const dbCfg = unsecret(loaded.config.database as never) as {
    dialect: string;
    sqlite?: { path: string };
    postgres?: { url?: string };
  };
  const dialect: Dialect = dbCfg.dialect === "postgres" ? "postgres" : "sqlite";
  let sqlitePath: string | undefined;
  if (dialect === "sqlite") {
    sqlitePath = resolve(dbCfg.sqlite?.path ?? "./data/tantalar.db");
    // Host layers set the path, so it equals initialPath; check again if not.
    if (sqlitePath !== initialPath) await assertSqliteStorage(sqlitePath, log);
    await mkdir(dirname(sqlitePath), { recursive: true });
  }
  const runtimeDataDir = sqlitePath ? dirname(sqlitePath) : resolve("./data");
  const hlsRoot = join(runtimeDataDir, "hls");
  await mkdir(hlsRoot, { recursive: true });
  const db = await openDatabase({
    dialect,
    ...(sqlitePath !== undefined ? { sqlitePath } : {}),
    postgresUrl: dbCfg.postgres?.url ?? process.env["TANTALAR_SECRET_DATABASE_POSTGRES_URL"],
    onConnectionError: (error) => log.error({ err: error }, "PostgreSQL connection ended; the next query opens a new one"),
  });
  await migrate(db);
  log.info({ dialect }, "migrations applied");

  // 3. Event log / bus
  const bus = new EventBus(db);

  // 4. Service container
  const container = new ServiceContainer();
  const secrets = new SecretStore(join(runtimeDataDir, ".secrets.json"));
  const indexerSettings = new IndexerSettingsService(db);
  let unregisterConfiguredIndexer: (() => void) | null = null;
  const syncConfiguredIndexer = async (): Promise<void> => {
    const enabled = await indexerSettings.hasEnabled();
    if (enabled && !unregisterConfiguredIndexer) {
      unregisterConfiguredIndexer = container.register({
        pluginId: CONFIGURED_INDEXERS,
        capability: "dev.tantalar.capability.indexer",
        invoke: async (operation, payload) => {
          if (operation === "search") return indexerSettings.search(payload);
          if (operation === "resolve-download") {
            const { indexerId, url, title } = payload as { indexerId: string; url: string; title: string };
            return indexerSettings.resolveDownload(indexerId, url, title);
          }
          if (operation === "unsuccessful") {
            const { repeatKey, indexerIds } = payload as { repeatKey: string; indexerIds: string[] };
            await indexerSettings.unsuccessful(repeatKey, indexerIds);
            return {};
          }
          if (operation === "new-uploads") return indexerSettings.newUploads(payload.correlationId as string | undefined);
          if (operation === "compared-uploads") {
            const { indexerId, source, ...result } = payload as unknown as { indexerId: string; source: string } & ComparedUploads;
            await indexerSettings.comparedUploads(indexerId, source, result);
            return {};
          }
          if (operation === "waiting") {
            return { repeatKeys: await indexerSettings.waiting((payload as { items: Array<{ repeatKey: string; categories: number[] }> }).items) };
          }
          if (operation === "status") {
            const indexers = (await indexerSettings.list()).filter(indexer => indexer.enabled);
            return { enabled: indexers.length > 0, automatic: indexers.some(indexer => indexer.searchModes.automatic) };
          }
          throw new Error(`unknown configured-indexer operation ${operation}`);
        },
      });
    } else if (!enabled && unregisterConfiguredIndexer) {
      unregisterConfiguredIndexer();
      unregisterConfiguredIndexer = null;
    }
  };
  indexerSettings.setOnChanged(syncConfiguredIndexer);
  // The search itself returns the releases of the other indexers. This event names a new failure.
  indexerSettings.setOnSearchFailure(({ indexerId, name, code, message }, correlationId) => bus.publish({
    type: EventTypes.IndexerProviderError,
    producer: "core",
    ...(correlationId ? { correlationId } : {}),
    payload: { indexerId, name, code, message, op: "search" },
  }));
  await syncConfiguredIndexer();

  // 5. Supervisor
  const auth = new AuthService(
    db,
    (loaded.config.auth as { sessionTtlSeconds?: number }).sessionTtlSeconds,
  );
  const scheduler = new Scheduler(db, (loaded.config.scheduler as { tickMs?: number }).tickMs, bus);
  // Control connections already travel in the database and secret store. Exporting them
  // again as file entries would revive a disconnected app after the next restart.
  const filePlugins = (loaded.config.plugins as { set?: PluginSet }).set;
  const backups = new Backups(db, runtimeDataDir, sqlitePath, {
    ...loaded.config,
    get plugins() {
      const plugins = loaded.config.plugins as { set?: PluginSet };
      const set = { ...plugins.set };
      for (const { pluginId } of Object.values(DOWNLOAD_APPS)) {
        const original = filePlugins?.[pluginId];
        if (original) set[pluginId] = original;
        else delete set[pluginId];
      }
      return { ...plugins, set };
    },
  }, scheduler);
  await backups.register();
  const updates = new Updates(db, scheduler, { installer: createUpdateInstaller({ sqlitePath }), active: () => activeWork(db, container) });
  await updates.register();
  await scheduler.recoverInterrupted();
  const restartPolicyCfg = (loaded.config.plugins as { restart?: Record<string, number> }).restart ?? {};

  // Durable plugin document storage — the supervisor
  // bridges plugin storage calls onto this store, namespaced by plugin id.
  const documents = new PluginDocumentStore(db);
  // Core library + media catalog repositories.
  const libraries = new LibraryRepository(db);
  const mediaCatalog = new MediaCatalogRepository(db);

  // Serving support shared by the Control serving routes (8790) and the
  // Jellyfin listener: one fail-closed grant resolver, one metadata service.
  const movieMetadata = createMovieMetadataService(container, db, fileId => probes.detail(fileId), fileId => sources.get(fileId));
  const enabledLibraries = keptSetting(db, async () => (await libraries.list()).filter((library) => library.enabled).map((library) => library.id));
  const keptAccess = keptSetting(db, async () => new Map<string, readonly string[]>());
  const readLibraryAccess = async (userId: string): Promise<readonly string[]> => {
    const allowed = new Set(await enabledLibraries());
    const row = await db
      .selectFrom("ui_preferences")
      .select(preferencesText)
      .where("userId", "=", `libaccess:${userId}`)
      .executeTakeFirst();
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.preferences) as { libraryIds?: unknown };
      return Array.isArray(parsed.libraryIds) && parsed.libraryIds.every((id) => typeof id === "string")
        ? parsed.libraryIds.filter((libraryId) => allowed.has(libraryId))
        : [];
    } catch {
      return [];
    }
  };
  const resolveLibraryAccess = async (userId: string, isAdmin: boolean): Promise<readonly string[]> => {
    if (isAdmin) return enabledLibraries();
    const kept = await keptAccess();
    let access = kept.get(userId);
    if (!access) kept.set(userId, access = await readLibraryAccess(userId));
    return access;
  };
  const artwork: NonNullable<ServingDeps["artwork"]> = async (fileId, variant, held) => {
    const item = await db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", fileId).executeTakeFirst();
    if (!item) throw new Error("artwork unavailable");
    return movieMetadata.itemArtwork(item.itemKey, variant, held);
  };
  const listRevision = createListRevision(db, container, () => probes.changes() + sources.changes());
  const invokeServing = createServingInvoke(container);
  const sharedServing = (): JellyfinServing | null => container.hasProviders(SERVING_CAPABILITY)
    ? {
        invoke: invokeServing,
        resolveLibraryAccess,
        enrichItems: movieMetadata.enrichFiles,
        listRevision,
        artwork,
        itemArtwork: (itemKey, variant) => movieMetadata.itemArtwork(itemKey, variant),
      }
    : null;

  const probes = catalogProbes(db, documents);
  const holdsImport = async (path: string, sourceHash: string): Promise<boolean> => {
    // Another importer can lack this operation. Then nothing proves the file.
    try { return (await container.resolve(CapabilityNames.Importer).invoke("holds-import", { path, sourceHash }) as { holds?: unknown } | null)?.holds === true; }
    catch { return false; }
  };
  const sources = fileSources(db, documents, holdsImport);
  await sources.restore();
  let batchRestore = false;
  let scanSnapshots = false;
  const catalogEntry = (record: MediaCatalogRecord, library: LibraryRecord, saved = probes.get(record.fileId)): LibraryEntry => {
    const path = record.path;
    const identity = catalogIdentity(path, record.itemKey, library.kind);
    const extension = extname(path).slice(1).toLowerCase();
    const probe = saved?.summary;
    return {
      fileId: record.fileId,
      itemKey: record.itemKey,
      versionId: record.versionId,
      quality: record.quality,
      height: probe?.height,
      hdr: probe?.hdr,
      ...(probe?.hdrKind ? { hdrKind: probe.hdrKind } : {}),
      bitrateKbps: probe?.bitrateKbps,
      durationMs: probe?.durationMs,
      title: identity.title || basename(path),
      kind: identity.kind,
      libraryId: library.id,
      container: mediaContainerOf(extension),
      ...(probe?.width ? { width: probe.width } : {}),
      ...(probe?.videoPixelFormat ? { videoPixelFormat: probe.videoPixelFormat } : {}),
      videoCodec: probe?.videoCodec ?? "unknown",
      audioCodec: probe?.audioCodec ?? "unknown",
      audioTracks: probe?.audioTracks ?? [],
      sizeBytes: saved?.sizeBytes ?? 0,
      subtitles: [],
    };
  };

  // Only called for visible files. Do not register an entry from an asynchronous
  // playback read, since a scan can rename or remove it while ffprobe runs.
  const prepareProbe = async (fileId: string) => {
    const record = await mediaCatalog.get(fileId);
    if (!record) return;
    const library = await libraries.get(record.libraryId);
    if (!library?.enabled) return;
    try {
      const value = await probes.read(fileId, await catalogPath(library, record), false);
      if (!value) return false;
      if (!batchRestore) return true;
      const entry = catalogEntry(record, library, value);
      const result = await container.resolve(SERVING_CAPABILITY).invoke("update-media-facts", { ...entry });
      return (result as { updated: boolean }).updated;
    } catch { /* Missing and inaccessible sources do not provide playback facts. */ }
  };

  type LibraryEntryProbe = Awaited<ReturnType<typeof probes.read>>;
  /** Episodes of a running scan. The series saves its complete list each time, so a show folder is recorded in batches. */
  interface ScanBatch { library: LibraryRecord; episodes: SeriesAcquisitions; files: Map<string, LibraryEntryProbe>; show: string; began: number; errors: string[] }
  const scanBatches = new Map<string, ScanBatch>();

  const serveCatalogRecord = async (record: MediaCatalogRecord, library: LibraryRecord, saved: LibraryEntryProbe, scanning: boolean): Promise<void> => {
    const operation = scanning && scanSnapshots ? "register-scan-entry" : "register-entry";
    await container.resolve(SERVING_CAPABILITY).invoke(operation, catalogEntry(record, library, saved) as unknown as Record<string, unknown>);
  };

  /** Record the waiting episodes in the series, then list each waiting file, also one that was refused. */
  const settleScan = async ({ library, episodes, files, errors }: ScanBatch): Promise<void> => {
    if (!files.size) return;
    let results: Map<string, unknown>;
    // A file without a saved match keeps its key, so the next scan tries it again.
    try { results = await episodes.flush(db, container); }
    catch (error) { results = new Map([...files.keys()].map(fileId => [fileId, error])); }
    for (const [fileId, saved] of files) {
      const error = results.get(fileId);
      if (error) log.warn({ fileId }, catalogIdentificationWarning(error));
      const record = await mediaCatalog.get(fileId);
      if (!record) continue;
      try { await serveCatalogRecord(record, library, saved, true); }
      catch (err) { errors.push(`${relative(library.rootPath, record.path)}: ${(err as Error).message}`); }
    }
    files.clear();
  };

  const registerCatalogRecord = async (
    record: MediaCatalogRecord,
    library: LibraryRecord,
    mode: "register" | "identify" | "scan" = "register",
    scanFiles?: readonly string[],
    replaces?: string,
  ): Promise<void> => {
    if (!container.hasProviders(SERVING_CAPABILITY)) return;
    // Only a scan of the library ends with `onFilesScanned`.
    const open = mode === "scan" && scanFiles ? scanBatches.get(library.id) : undefined;
    // A renamed file must have its answer before the scan compares its two rows, so it never waits in a batch.
    if (open && (replaces || open.show !== showOf(library, record.path))) await settleScan(open);
    let batch = replaces ? undefined : open;
    const path = await catalogPath(library, record);
    const saved = await probes.read(record.fileId, path, true);
    if (!saved) return;
    await sources.check(record.fileId, path, replaces);
    if (mode === "scan") await sources.recover(record, path);
    // The film file can have taken the match of this extra since the scan read its row.
    if (mode === "scan" && !record.itemKey.startsWith("existing:") && movieExtra(path, library.rootPath)) {
      record = await mediaCatalog.get(record.fileId) ?? record;
    }
    const releasedExtras: string[] = [];
    let unchecked: Error | undefined;
    // Metadata matching belongs to scans; provider outages must not delay startup hydration.
    if (mode !== "register" && record.itemKey.startsWith("existing:")) {
      if (mode === "scan" && scanFiles && !replaces && !batch?.files.size) {
        // A new batch reads the saved series again.
        scanBatches.set(library.id, batch = { library, episodes: new SeriesAcquisitions(), files: new Map(),
          show: showOf(library, record.path), began: Date.now(), errors: batch?.errors ?? [] });
      }
      try {
        // Identification saves a match only while the row still has this key.
        await identifyCatalogFile(container, path, library.id, library.kind, { db, fileId: record.fileId, versionId: record.versionId,
          itemKey: record.itemKey, root: library.rootPath, durationMs: saved.summary?.durationMs, scanFiles, releasedExtras,
          ...(replaces ? { replaces } : {}), ...(batch ? { acquisitions: batch.episodes } : {}) });
      } catch (error) {
        log.warn({ fileId: record.fileId }, catalogIdentificationWarning(error));
        if (replaces && ![400, 409].includes((error as { statusCode?: number }).statusCode ?? 0)) {
          unchecked = new Error("The film database did not answer, so the new name was not checked and the old match stays. If the file is another title now, match it in Matching.");
        }
      }
      if (batch?.episodes.has(record.fileId)) {
        batch.files.set(record.fileId, saved);
        if (scanBatchFull(batch.episodes, batch.began)) await settleScan(batch);
        return;
      }
      // A manual match can finish while the provider answers. Register the saved row, never the scan's copy.
      const current = await mediaCatalog.get(record.fileId);
      if (!current) return;
      record = current;
    }
    await serveCatalogRecord(record, library, saved, mode === "scan");
    // The film is registered first, so watched marks stay with the title when its extras leave it.
    for (const fileId of releasedExtras) {
      const extra = await mediaCatalog.get(fileId);
      if (extra) await registerCatalogRecord(extra, library);
    }
    // The next scan finds the file under its new name, so only this scan can tell it.
    if (unchecked) throw unchecked;
  };

  const removeCatalogRecord = async (fileId: string): Promise<void> => {
    await probes.remove(fileId);
    await sources.remove(fileId);
    if (!container.hasProviders(SERVING_CAPABILITY)) return;
    try {
      await container.resolve(SERVING_CAPABILITY).invoke("remove-entry", { fileId });
    } catch (err) {
      if (!/not_found|unknown fileId/.test((err as Error).message)) throw err;
    }
  };

  const libraryService = new LibraryService({
    bus,
    libraries,
    mediaCatalog,
    log,
    onCatalogUpsert: (record, library, scanning, scanFiles, replaces) => registerCatalogRecord(record, library, scanning ? "scan" : "identify", scanFiles, replaces),
    onScanAhead: (record, library) => {
      if (!container.hasProviders("dev.tantalar.capability.metadata-provider")) return;
      // The scan repeats a failed lookup and reports it.
      prepareFilm(container, db, record, library.id, library.kind, library.rootPath).catch(() => undefined);
    },
    onFilesScanned: async (libraryId) => {
      const batch = scanBatches.get(libraryId);
      if (!batch) return [];
      scanBatches.delete(libraryId);
      await settleScan(batch);
      return batch.errors;
    },
    onScanEnd: async () => {
      sources.scanEnded();
      if (scanSnapshots && container.hasProviders(SERVING_CAPABILITY)) {
        // The catalog and probes are already durable. A provider restart
        // during the final snapshot must not mask a file or validation error.
        try { await container.resolve(SERVING_CAPABILITY).invoke("flush-scan", {}); }
        catch (err) { log.warn({ err }, "serving scan snapshot unavailable"); }
      }
    },
    onCatalogRemove: removeCatalogRecord,
    onFilesDeleted: (deleted, elsewhere, confirmed) => releaseMissingTitles(db, container, deleted, elsewhere, confirmed ? { unmonitor: true } : undefined)
      .catch(err => { log.warn({ err }, "deleted files could not be marked as missing"); }),
    savedMedia: {
      size: fileId => probes.get(fileId)?.sizeBytes,
      same: async (fileId, path) => {
        const saved = probes.get(fileId)?.detail;
        // A file that ffprobe could not read has no streams, which proves nothing. The saved facts went through JSON.
        return !!saved?.streams.length && isDeepStrictEqual(JSON.parse(JSON.stringify((await probeMedia(path)).detail)), JSON.parse(JSON.stringify(saved)));
      },
    },
    documents,
    // Only files named as samples are probed during discovery.
    mediaDurationMs: async path => { const { summary, detail } = await probeMedia(path); return detail.durationMs ?? summary.durationMs; },
  });

  // Admin retry of automatic matching. Saved probe data only: a retry never probes or walks a folder.
  const rematchDuration = (fileId: string) => probes.get(fileId)?.summary?.durationMs ?? probes.detail(fileId)?.durationMs;
  const rematchFileDeps: RematchFileDeps = {
    container, db, path: catalogPath, durationMs: rematchDuration,
    // Serving negotiates snapshot support after the kernel creates these dependencies.
    get scanSnapshots() { return scanSnapshots; },
    // A file that serving never listed stays out of it.
    entry: (current, lib) => batchRestore || probes.get(current.fileId) ? catalogEntry(current, lib) : null,
    warn: (context, message) => log.warn(context, message),
  };
  const catalogRematch = new CatalogRematch({
    db,
    libraries,
    exclusive: (libraryId, work) => libraryService.exclusive(libraryId, work),
    busy: async libraryId => libraryService.isBusy(libraryId) || (await new LibraryScans(scheduler, libraryService).status(libraryId)).state === "running",
    container,
    durationMs: rematchDuration,
    identify: (record, library, libraryPaths, acquisitions) => rematchFile(rematchFileDeps, record, library, libraryPaths, acquisitions),
    settle: (acquisitions, library) => rematchSettle(rematchFileDeps, acquisitions, library),
    finish: () => rematchFinish(container, scanSnapshots),
    warn: (context, message) => log.warn(context, message),
  });

  // Register core capability providers so plugins' requires can resolve.
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.event.emit",
    invoke: async () => ({ ok: true }), // emit flows through the control channel instead
  });
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.secret.resolve",
    invoke: async (operation, payload) => {
      if (operation !== "resolve") throw new Error("unknown secret operation");
      const requester = String(payload.requesterPluginId ?? "");
      if (requester !== "dev.tantalar.plugin.usenet-native" && requester !== "dev.tantalar.plugin.metadata-tmdb-tvdb") {
        throw new Error("secret access denied");
      }
      const value = await secrets.get(requester, String(payload.ref ?? ""));
      if (value === null) throw new Error("secret is unavailable");
      return { value };
    },
  });
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.log",
    invoke: async () => ({ ok: true }),
  });
  // Not in the `requires` of a plugin: the supervisor passes on the requests of download clients.
  container.register({
    pluginId: "core",
    capability: CapabilityNames.ReleaseRequests,
    invoke: async (operation, payload) => {
      if (operation === "begin") await indexerSettings.beginGrab(payload as unknown as GrabRequest);
      else if (operation === "answered") await indexerSettings.grabAnswered(payload as unknown as GrabRequest & { status: number });
      else if (operation === "paused") return { indexerIds: await indexerSettings.pausedGrabs((payload as { indexerIds: string[] }).indexerIds) };
      else throw new Error(`unknown release request operation ${operation}`);
      return {};
    },
  });
  // Auth introspection (mcp-server.md §3). Narrow surface: validity,
  // owning identity, scopes. Raw keys are never returned, logged, or stored.
  container.register({
    pluginId: "core",
    capability: CapabilityNames.AuthIntrospection,
    invoke: async (_operation, payload) => {
      const key = String(payload.api_key ?? payload.apiKey ?? "");
      const rec = key ? await auth.verifyApiKey(key) : null;
      return {
        valid: rec !== null,
        identity: rec?.id ?? "",
        scopes: rec?.scopes ?? [],
      };
    },
  });

  // Deliver every published event to subscribed plugins.
  bus.subscribe("", (envelope) => {
    void supervisor.deliverEventToPlugins(envelope);
  });
  // The webhook destinations in Integrations need no plugin.
  const webhooks = new WebhookDeliveries({ db, bus, log: { warn: (detail, message) => log.warn(detail, message) } });
  webhooks.start();

  const downloadVpn: DownloadVpn = new DownloadVpn({
    stateDir: join(runtimeDataDir, "vpn"), documents, secrets,
    publishHealth: payload => bus.publish({ type: EventTypes.TunnelHealthChanged, producer: "core", payload }),
    restartClient: async (clientId) => {
      if (supervisor.get(clientId)) return supervisor.restart(clientId);
      // The saved VPN choice applies when the administrator enables the module again.
      if (pluginInstallations.isDisabled(clientId)) return;
      const desired = desiredPlugins[clientId];
      if (!desired?.enabled) throw new Error("Enable the native download module in Plugins before configuring its VPN.");
      const manifestPath = resolve(options.pluginRoot ?? process.cwd(), desired.manifestPath ?? `plugins/${clientId.split(".").pop()}/manifest.json`);
      return supervisor.mount(JSON.parse(await readFile(manifestPath, "utf8")), desired.config ?? {}, manifestPath);
    },
  });
  const vpnConfiguration = ((loaded.config.plugins as { set?: PluginSet }).set?.[VPN_PLUGIN]?.config ?? {});
  await downloadVpn.initialize(vpnConfiguration);
  container.register({
    pluginId: "core", capability: VPN_CONTROL,
    invoke: (operation, payload) => {
      if (payload.requesterPluginId !== VPN_PLUGIN) throw new Error("VPN network control access denied");
      return downloadVpn.invoke(operation, payload);
    },
  });
  const mcpProbeToken = randomBytes(32).toString("hex");
  const supervisor: Supervisor = new Supervisor({
    bus,
    container,
    scheduler,
    documents,
    restartPolicy: {
      initialBackoffMs: Number(restartPolicyCfg.initialBackoffMs ?? 500),
      maxBackoffMs: Number(restartPolicyCfg.maxBackoffMs ?? 30000),
      backoffMultiplier: Number(restartPolicyCfg.backoffMultiplier ?? 2),
      windowMs: Number(restartPolicyCfg.windowMs ?? 60000),
      maxRestartsInWindow: Number(restartPolicyCfg.maxRestartsInWindow ?? 5),
    },
    healthIntervalMs: 5000,
    log,
    prepareEntry: async (manifest, entry, context) => {
      const configuredPlugins = { ...desiredPlugins, [manifest.id]: { config: context.config } };
      // Usenet restores this server list instead of its original mount config.
      const storedUsenet = await documents.get("dev.tantalar.plugin.usenet-native", "server-configuration");
      const storedServers = (storedUsenet?.doc as { servers?: unknown } | undefined)?.servers;
      if (Array.isArray(storedServers)) {
        const id = "dev.tantalar.plugin.usenet-native";
        configuredPlugins[id] = { ...configuredPlugins[id], config: { ...configuredPlugins[id]?.config, servers: storedServers } };
      }
      const credentials = await firstPartyPluginEnvironment(manifest, context.manifestPath, options.pluginRoot ?? process.cwd(), configuredPlugins);
      return downloadVpn.prepareEntry(manifest.id, { ...entry, env: { ...entry.env, ...credentials } });
    },
    resolveEntry: (manifest, manifestPath) => {
      if (manifestPath && resolve(manifestPath).startsWith(resolve(runtimeDataDir, "installed-plugins") + sep)) {
        return installedPluginEntry(manifest, manifestPath);
      }
      if (!manifest.entry.command.startsWith("node ")) throw new Error(`unsupported entry: ${manifest.entry.command}`);
      const [cmd, script] = manifest.entry.command.split(" ");
      let resolved = script ?? "";
      const baseRoot = options.pluginRoot ?? process.cwd();
      const packageDirectory = manifest.id === MCP_PLUGIN_ID
        ? "mcp-server"
        : (manifest.id.split(".").pop() ?? "");
      // Resolve relative entries against the directory holding manifestPath when supplied
      // (e.g. a plugin added via plugins.set.<id>.manifestPath), falling back to plugins/<name>
      // when a relocated manifest sits outside the package directory without a sibling script.
      const manifestDir = manifestPath ? dirname(resolve(baseRoot, manifestPath)) : null;
      const shippedDir = resolve(baseRoot, "plugins", packageDirectory);
      let pkgRoot = manifestDir ?? shippedDir;
      if (resolved && !isAbsolute(resolved)) {
        if (manifestDir && !existsSync(join(manifestDir, resolved)) && existsSync(join(shippedDir, resolved))) {
          pkgRoot = shippedDir;
        }
        resolved = join(pkgRoot, resolved);
      }
      return {
        command: cmd ?? "node",
        args: [...(manifest.entry.args ?? []), resolved],
        env: {
          ...(manifest.id === VPN_PLUGIN ? { TANTALAR_MANAGED_VPN: "1" } : {}),
          ...(manifest.id === MCP_PLUGIN_ID ? { TANTALAR_MCP_PROBE_TOKEN: mcpProbeToken } : {}),
        } as Record<string, string>,
        cwd: pkgRoot,
      };
    },
  });

  container.register({
    pluginId: "core",
    capability: CapabilityNames.McpActivityRead,
    invoke: async (operation, payload) => {
      if (operation !== "query") throw new Error("unknown MCP activity operation");
      const limit = Math.min(200, Math.max(1, Number(payload.limit ?? 50)));
      return {
        events: await bus.read({
          limit,
          ...(typeof payload.afterEventId === "string" ? { afterEventId: payload.afterEventId } : {}),
        }),
      };
    },
  });
  container.register({
    pluginId: "core",
    capability: CapabilityNames.McpOperationRead,
    invoke: async (operation) => {
      if (operation !== "health" && operation !== "status") throw new Error("unknown MCP operation status request");
      return {
        plugins: supervisor.list().map((runtime) => ({
          id: runtime.manifest.id,
          state: runtime.state,
          restartCount: runtime.restartCount,
        })),
      };
    },
  });
  container.register({
    pluginId: "core",
    capability: CapabilityNames.McpConfigRead,
    invoke: async (operation) => {
      if (operation !== "inspect") throw new Error("unknown MCP config inspection request");
      return { yaml: dumpConfig(redactRemoteNetwork(loaded.config as Record<string, unknown>)) };
    },
  });

  let listening = false;
  let serverApp: Awaited<ReturnType<typeof buildServer>> | null = null;
  // Container runtimes own the host port. A saved port changes only the shown address there.
  const inDocker = isContainerInstall(options.env);
  let controlPort: number | null = null;
  // One listener for Jellyfin apps and one for Emby apps, each with its own settings, port and device tokens.
  const clientListeners = await Promise.all(CLIENT_PROTOCOLS.map(async (protocol) => {
    const configured = clientListenerSettings(loaded.config as Record<string, unknown>, protocol);
    return {
      protocol,
      configPort: configured.port,
      settings: inDocker ? configured : { ...configured, port: await getListenerPort(db, protocol, configured.port) },
      deviceTokens: new DeviceTokenService(db, auth, { protocol }),
      app: null as Awaited<ReturnType<typeof buildJellyfinServer>> | null,
      address: null as string | null,
      problem: null as string | null,
      serverId: null as string | null,
    };
  }));
  const clientListener = (protocol: ClientProtocol) => clientListeners.find((listener) => listener.protocol === protocol)!;
  // Physical media access shared by port 8790 serving and the client listeners.
  const resolveMediaPath = async (fileId: string): Promise<string | null> => {
    const record = await mediaCatalog.get(fileId);
    if (!record) return null;
    const library = await libraries.get(record.libraryId);
    if (!library?.enabled) return null;
    try { return await catalogPath(library, record); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 403) throw error;
      return null;
    }
  };
  const enabledMediaRoots = async (): Promise<string[]> =>
    (await libraries.list()).filter((library) => library.enabled).map((library) => library.rootPath);
  const resolveSegmentPath = (sessionId: string, fileName: string): string | null => {
    if (!/^[A-Za-z0-9-]+$/.test(sessionId) || !/^[A-Za-z0-9._-]+$/.test(fileName)) return null;
    const sessionRoot = resolve(hlsRoot, sessionId);
    const candidate = resolve(sessionRoot, fileName);
    return candidate.startsWith(sessionRoot + sep) ? candidate : null;
  };
  const pluginsCfg = loaded.config.plugins as {
    set?: Record<string, { enabled?: boolean; manifestPath?: string; config?: Record<string, unknown> }>;
    requiredCapabilities?: string[];
  };
  const desiredPlugins: PluginSet = structuredClone(pluginsCfg.set ?? {});
  for (const name of ["usenet-native", "torrent-native"]) {
    const plugin = desiredPlugins[`dev.tantalar.plugin.${name}`];
    if (!plugin?.enabled) continue;
    const config = plugin.config ?? {};
    if (!Array.isArray(config.downloadRoots) || config.downloadRoots.length === 0) {
      const root = join(runtimeDataDir, "downloads", name === "usenet-native" ? "usenet" : "torrent");
      await mkdir(root, { recursive: true });
      desiredPlugins[`dev.tantalar.plugin.${name}`] = { ...plugin, config: { ...config, downloadRoots: [root] } };
    }
  }
  const persistedMcp = await db
    .selectFrom("plugin_state")
    .selectAll()
    .where("pluginId", "=", MCP_PLUGIN_ID)
    .executeTakeFirst();
  desiredPlugins[MCP_PLUGIN_ID] = resolveMcpDesiredEntry({
    ...(desiredPlugins[MCP_PLUGIN_ID] ? { fileEntry: desiredPlugins[MCP_PLUGIN_ID] } : {}),
    configuredMcp,
    persisted: persistedMcp ?? null,
    onInvalidPersisted: () => log.warn({ pluginId: MCP_PLUGIN_ID }, "stored MCP configuration is invalid; using file configuration"),
    onFileOverridden: () => log.warn({ pluginId: MCP_PLUGIN_ID }, "the MCP settings saved in Control replace the mcp settings in tantalar.yaml. Change them in Control, under MCP"),
  });
  const downloadApps = new DownloadApps({ db, documents, secrets, container, supervisor, desired: desiredPlugins, log: (message) => log.warn(message) });
  await downloadApps.load();
  pluginsCfg.set = desiredPlugins;
  const lifecycle = new PluginLifecycleManager({
    supervisor,
    basePath: options.pluginRoot ?? process.cwd(),
  });

  const pluginInstallations = new PluginInstallationManager({
    dataDir: runtimeDataDir, pluginRoot: options.pluginRoot ?? process.cwd(),
    db, documents, desired: desiredPlugins, lifecycle, supervisor,
    onEnabled: async id => { if (supervisor.get(id)?.manifest.provides.includes(SERVING_CAPABILITY)) await prepareServing(); },
    packageOptions: options.pluginPackageOptions,
    audit: async (actor, action, plugin, detail = {}) => {
      await db.insertInto("audit_log").values({
        id: uuidv7(), actorUserId: actor.userId, actorUsername: actor.username,
        action, targetType: "plugin", targetId: plugin.manifest.id,
        detail: JSON.stringify({ id: plugin.manifest.id, version: plugin.version, tier: plugin.tier, digest: plugin.digest, ...detail }),
        occurredAt: new Date().toISOString(),
      }).execute();
    },
  });
  await pluginInstallations.initialize();
  downloadApps.attach(pluginInstallations);

  const getMcpDesiredConfig = (): Record<string, unknown> =>
    structuredClone(desiredPlugins[MCP_PLUGIN_ID]?.config ?? MCP_DEFAULT_CONFIG);

  registerMcpBridge({
    container,
    auth,
    getApp: () => serverApp,
    isMutatingEnabled: () => getMcpDesiredConfig().mutatingToolsEnabled === true,
  });

  const applyMcpDesiredConfig = async (config: Record<string, unknown>) => {
    const previousEntry = desiredPlugins[MCP_PLUGIN_ID];
    const wasMounted = Boolean(supervisor.get(MCP_PLUGIN_ID));
    const nextEntry: PluginSetEntry = {
      enabled: true,
      manifestPath: previousEntry?.manifestPath ?? MCP_MANIFEST_PATH,
      config: structuredClone(config),
    };
    let runtime;
    let runtimeChanged = false;
    try {
      if (wasMounted) {
        runtime = await supervisor.reconfigure(MCP_PLUGIN_ID, nextEntry.config ?? {});
        runtimeChanged = true;
      } else {
        const result = await lifecycle.apply({ ...desiredPlugins, [MCP_PLUGIN_ID]: nextEntry });
        const failed = result.failed.find((entry) => entry.pluginId === MCP_PLUGIN_ID);
        if (failed) throw new Error(failed.error);
        runtime = supervisor.get(MCP_PLUGIN_ID);
        if (!runtime || runtime.state !== "healthy") throw new Error("MCP plugin did not reach healthy state");
        runtimeChanged = true;
      }

      await db
        .insertInto("plugin_state")
        .values({
          pluginId: MCP_PLUGIN_ID,
          state: runtime.state,
          restartCount: runtime.restartCount,
          updatedAt: new Date().toISOString(),
          installedSource: nextEntry.manifestPath ?? MCP_MANIFEST_PATH,
          enabled: 1,
          capabilitiesSnapshot: JSON.stringify(runtime.manifest.provides),
          desiredConfig: JSON.stringify(nextEntry.config ?? {}),
        })
        .onConflict((conflict) => conflict.column("pluginId").doUpdateSet({
          state: runtime!.state,
          restartCount: runtime!.restartCount,
          updatedAt: new Date().toISOString(),
          installedSource: nextEntry.manifestPath ?? MCP_MANIFEST_PATH,
          enabled: 1,
          capabilitiesSnapshot: JSON.stringify(runtime!.manifest.provides),
          desiredConfig: JSON.stringify(nextEntry.config ?? {}),
        }))
        .execute();
      desiredPlugins[MCP_PLUGIN_ID] = nextEntry;
      return runtime;
    } catch (error) {
      if (!runtimeChanged) throw error;
      let rolledBack = false;
      try {
        if (!wasMounted) {
          if (supervisor.get(MCP_PLUGIN_ID)) await supervisor.unmount(MCP_PLUGIN_ID);
          rolledBack = supervisor.get(MCP_PLUGIN_ID) === undefined;
        } else if (supervisor.get(MCP_PLUGIN_ID)) {
          const restored = await supervisor.reconfigure(
            MCP_PLUGIN_ID,
            previousEntry?.config ?? MCP_DEFAULT_CONFIG,
          );
          rolledBack = restored.state === "healthy";
        }
      } catch {
        rolledBack = false;
      }
      const failure = error instanceof Error ? error : new Error(String(error));
      throw Object.assign(failure, { rolledBack });
    }
  };
  const requiredCapabilities = pluginsCfg.requiredCapabilities ?? [];

  /** Capability readiness: every required capability must have a provider. */
  const missingCapabilities = (): string[] =>
    requiredCapabilities.filter((cap) => !container.hasProviders(cap));

  const readiness = (): ReadinessReport => {
    const missing = missingCapabilities();
    return {
      ready: listening && missing.length === 0,
      listening,
      missingCapabilities: missing,
    };
  };

  let stopLibraryJobs: (() => Promise<void>) | undefined;
  let flowEngine: FlowEngine | undefined;
  // Visual Flows host policy (YAML/env only; never changed from the UI).
  const flowsPolicy = resolveFlowsPolicy(loaded.config as Record<string, unknown>);
  const queueOwners = new QueueJobOwners();
  // Read once: Usenet roots change only with a restart; a torrent root change in Control updates this object.
  const storedTorrentRoots = desiredPlugins["dev.tantalar.plugin.torrent-native"]?.enabled
    ? ((await documents.get("dev.tantalar.plugin.torrent-native", "configured-download-roots").catch(() => null))?.doc as { downloadRoots?: unknown } | null | undefined)?.downloadRoots
    : undefined;
  const downloadDisk = primaryDownloadDisk(desiredPlugins, storedTorrentRoots);
  const downloadUsage = new DownloadUsageRecorder({ db, container, log: (message) => log.warn(message), disk: () => readDownloadDisk(downloadDisk) });
  const gpus = new GpuMonitor();
  const lastLoadEvent = (await bus.read({ typePrefix: EventTypes.SystemLoadChanged, limit: 1, newestFirst: true }).catch(() => []))[0];
  const initialLoadState = lastLoadEvent ? parseSystemLoadEvent(lastLoadEvent.payload, lastLoadEvent.occurredAt) : undefined;
  const systemLoad = new SystemLoadMonitor({
    publish: (payload) => bus.publish({ type: EventTypes.SystemLoadChanged, producer: "core", payload: { ...payload } }),
    log: (message) => log.warn(message),
    ...(initialLoadState ? { initialState: initialLoadState } : {}),
  });
  const releaseDecisions = new ReleaseDecisionStore(db);
  const qualitySettings = new QualitySettings(db);
  const mediaSegments = new MediaSegmentStore(db);
  const seekPreviews = new SeekPreviewService({ cacheDir: join(runtimeDataDir, "cache") });

  const resolveSeasonEpisodes = async (fileId: string): Promise<Array<{ fileId: string; filePath: string; durationSec: number | null }>> => {
    const row = await mediaCatalog.get(fileId);
    if (!row) return [];
    const parsed = parseEpisodeItemKey(row.itemKey);
    const candidates = parsed
      ? (await db.selectFrom("media_catalog").select(["fileId", "itemKey"]).where("itemKey", "like", `${parsed.seriesId}:%`).execute())
        .filter((entry) => parseEpisodeItemKey(entry.itemKey)?.season === parsed.season)
      : [{ fileId: row.fileId, itemKey: row.itemKey }];
    const out: Array<{ fileId: string; filePath: string; durationSec: number | null }> = [];
    for (const item of candidates) {
      const resolved = await resolveMediaPath(item.fileId).catch(() => null);
      if (!resolved) continue;
      const durationMs = probes.detail(item.fileId)?.durationMs;
      out.push({
        fileId: item.fileId,
        filePath: resolved,
        durationSec: typeof durationMs === "number" && durationMs > 0 ? durationMs / 1000 : null,
      });
    }
    return out;
  };

  const listManagedMovies = async (): Promise<Array<{ movieId: string; title: string; year?: number; provider?: string; externalId?: string; imdbId?: string }>> => {
    if (!container.hasProviders("dev.tantalar.capability.automation.movies")) return [];
    try {
      const result = await container.resolve("dev.tantalar.capability.automation.movies").invoke("list-movies", {}) as { movies?: unknown[] };
      return Array.isArray(result?.movies)
        ? result.movies.filter((item): item is { movieId: string; title: string; year?: number; provider?: string; externalId?: string; imdbId?: string } =>
          Boolean(item && typeof item === "object" && typeof (item as { movieId?: unknown }).movieId === "string"))
        : [];
    } catch {
      return [];
    }
  };

  const filmLists = new FilmListService({
    store: documents,
    catalog: {
      isManaged: async (candidate) => {
        const managed = await listManagedMovies();
        return managed.some((movie) => candidateMatchesExisting(candidate, {
          title: movie.title,
          year: typeof movie.year === "number" ? movie.year : null,
          tmdbId: movie.provider === "tmdb" && movie.externalId ? Number(movie.externalId) || null : null,
          imdbId: movie.imdbId ?? (movie.provider === "imdb" ? movie.externalId ?? null : null),
        }));
      },
      isInLibrary: async (candidate) => {
        const managed = await listManagedMovies();
        const managedById = new Map(managed.map((movie) => [movie.movieId, movie]));
        const rows = await db.selectFrom("media_catalog")
          .innerJoin("libraries", "libraries.id", "media_catalog.libraryId")
          .select(["media_catalog.itemKey", "media_catalog.path", "libraries.kind"])
          .where("libraries.enabled", "=", 1)
          .execute();
        for (const row of rows) {
          if (row.itemKey.startsWith("series-")) continue;
          const movie = managedById.get(row.itemKey);
          if (movie) {
            if (candidateMatchesExisting(candidate, {
              title: movie.title,
              year: typeof movie.year === "number" ? movie.year : null,
              tmdbId: movie.provider === "tmdb" && movie.externalId ? Number(movie.externalId) || null : null,
              imdbId: movie.imdbId ?? (movie.provider === "imdb" ? movie.externalId ?? null : null),
            })) return true;
            continue;
          }
          if (row.kind === "series") continue;
          const identity = catalogIdentity(row.path, row.itemKey, row.kind);
          if (identity.kind === "movie" && identity.title && candidateMatchesExisting(candidate, {
            title: identity.title,
            year: identity.year ?? null,
          })) {
            return true;
          }
        }
        return false;
      },
    },
    addManagedMovie: async ({ candidate, qualityProfileId, searchOnAdd }) => {
      const moviesProvider = container.resolve("dev.tantalar.capability.automation.movies");
      let externalId = candidate.tmdbId ? String(candidate.tmdbId) : (candidate.imdbId ?? "");
      let provider = candidate.tmdbId ? "tmdb" : (candidate.imdbId ? "imdb" : "tmdb");
      let title = candidate.title;
      let year = candidate.year ?? undefined;
      let overview: string | undefined;
      let artworkUrl: string | undefined;
      let availableAt: string | undefined;

      if (container.hasProviders(CapabilityNames.MetadataProvider)) {
        const meta = container.resolve(CapabilityNames.MetadataProvider);
        if (candidate.tmdbId) {
          const detail = await meta.invoke("details", { kind: "movie", externalId: String(candidate.tmdbId), name: candidate.title }).catch(() => null) as {
            found?: boolean;
            metadata?: { name?: string; year?: number; overview?: string; artworkUrl?: string; releaseDate?: string };
          } | null;
          if (detail?.found && detail.metadata) {
            title = detail.metadata.name ?? title;
            year = typeof detail.metadata.year === "number" ? detail.metadata.year : year;
            overview = detail.metadata.overview;
            artworkUrl = detail.metadata.artworkUrl;
            availableAt = detail.metadata.releaseDate;
          }
        } else {
          const search = await meta.invoke("search", { kind: "movie", query: candidate.title }).catch(() => null) as {
            candidates?: Array<{ externalId: string; provider: string; name: string; year?: number; overview?: string; artworkUrl?: string }>;
          } | null;
          const hit = (search?.candidates ?? []).find((entry) =>
            candidateMatchesExisting(candidate, { title: entry.name, year: entry.year ?? null }),
          ) ?? search?.candidates?.[0];
          if (hit) {
            externalId = hit.externalId;
            provider = hit.provider;
            title = hit.name;
            year = typeof hit.year === "number" ? hit.year : year;
            overview = hit.overview;
            artworkUrl = hit.artworkUrl;
          }
        }
      }
      if (!externalId) {
        externalId = candidate.key;
        provider = "film-list";
      }
      const profileName = qualityProfileId === "uhd" || qualityProfileId === "any" || qualityProfileId === "hd"
        ? qualityProfileId
        : "hd";
      const profile = normalizeQualityProfile({
        name: profileName,
        preferredQualities: profileName === "uhd" ? ["2160p", "1080p", "720p"] : profileName === "any" ? ["2160p", "1080p", "720p", "480p"] : ["1080p", "720p"],
      });
      const result = await moviesProvider.invoke("add-movie", {
        externalId,
        provider,
        title,
        ...(year !== undefined ? { year } : {}),
        ...(overview !== undefined ? { overview } : {}),
        ...(artworkUrl ? { artworkUrl } : {}),
        ...(availableAt ? { availableAt } : {}),
        minimumAvailability: "released",
        profile,
        monitored: true,
      }) as { movieId?: unknown };
      const movieId = String(result?.movieId ?? "");
      if (!movieId) throw new Error("managed movies provider returned no movieId");
      await acquireReturnedFiles(db, container, "movie", movieId, result);
      if (searchOnAdd && await hasAutomaticIndexer(container)) {
        await autoSearchManaged(container, releaseDecisions, downloadJobs, bus, qualitySettings, "movie", movieId, {}, { progress: documents }).catch(() => undefined);
      }
      return { id: movieId };
    },
  });

  const kernel: Kernel = {
    config: loaded,
    db,
    bus,
    container,
    scheduler,
    updates,
    supervisor,
    systemLoad,
    queueOwners,
    pluginInstallations,
    filmLists,
    mediaSegments,
    seekPreviews,
    auth,
    ready: () => readiness().ready,
    readiness,
    getProbeDetail: (fileId) => probes.detail(fileId),
    get jellyfinAddress() {
      return clientListener("jellyfin").address;
    },
    get embyAddress() {
      return clientListener("emby").address;
    },
    async listen(host?: string, port?: number) {
      const app = await buildServer({
        remote: remoteAccess,
        storageCheck: () => checkStorage(sqlitePath),
        systemLoad,
        auth,
        db,
        bus,
        supervisor,
        container,
        ready: () => readiness().ready,
        readiness,
        flowsPolicy,
        ...(flowEngine ? { flowEngine } : {}),
        // Library management surface.
        library: libraryService,
        libraryScans: new LibraryScans(scheduler, libraryService),
        catalogRematch,
        indexerSettings,
        // Operations surface — queue, plugin
        // management, users, API keys, webhooks, backup/restore,
        // diagnostics. sqlitePath present only on the SQLite dialect.
        ops: {
          indexerSettings,
          probeDetail: probes.detail,
          importedSource: sources.get,
          managedRevision: createManagedRevision(db, container, () => probes.changes() + sources.changes()),
          backups,
          pluginInstallations,
          downloadApps,
          filmLists,
          scheduler,
          updates,
          auth,
          db,
          bus,
          supervisor,
          queueOwners,
          downloadUsage,
          gpus,
          container,
          ready: () => readiness().ready,
          readiness,
          ...(dialect === "sqlite" && typeof sqlitePath === "string" ? { sqlitePath } : {}),
          dataDir: resolve(sqlitePath ?? "./data", ".."),
          downloadDisk,
          secrets,
          vpnProfilePreview: () => downloadVpn.previewSavedProfile(),
          mcp: {
            getDesiredConfig: getMcpDesiredConfig,
            applyDesiredConfig: applyMcpDesiredConfig,
            probeToken: mcpProbeToken,
          },
          clientListeners: clientListeners.map((listener) => ({
            protocol: listener.protocol,
            deviceTokens: listener.deviceTokens,
            status: () => ({
              enabled: listener.settings.enabled,
              listening: listener.address !== null,
              address: listener.address,
              problem: listener.problem,
              host: listener.settings.host,
              port: listener.address ? Number(new URL(listener.address).port) || listener.settings.port : listener.settings.port,
              serverName: listener.settings.serverName,
              reportedVersion: listener.settings.reportedVersion,
              serverId: listener.serverId,
              remote: remoteAccess.status(listener.protocol),
            }),
            portSetting: async () => {
              const { protocol, settings, configPort } = listener;
              if (inDocker) return { scope: "address" as const, port: await getAppPort(db, protocol) ?? settings.port, restartRequired: false };
              const saved = await getListenerPort(db, protocol, configPort);
              return { scope: "listener" as const, port: saved, restartRequired: settings.enabled && saved !== settings.port };
            },
            setPort: async (port: number) => {
              const { protocol, settings, configPort } = listener;
              if (inDocker) return setAppPort(db, protocol, port);
              if (port === controlPort) throw new ClientPortError(`Port ${port} is in use by Tantalar Control.`);
              for (const other of clientListeners) {
                if (other === listener) continue;
                // Check disabled listeners too so a port configured for Emby/Jellyfin cannot be taken before that listener is enabled.
                if (port === await getListenerPort(db, other.protocol, other.configPort)) {
                  const otherName = other.protocol === "emby" ? "Emby" : "Jellyfin";
                  throw new ClientPortError(
                    other.settings.enabled
                      ? `Port ${port} is in use for ${otherName} apps.`
                      : `Port ${port} is reserved for ${otherName} apps. Choose another port, or change ${other.protocol}.port in tantalar.yaml first.`,
                  );
                }
              }
              // The running listener holds its own port.
              if (!listener.address || port !== settings.port) await assertPortFree({ host: settings.host, port });
              await setListenerPort(db, protocol, port, configPort);
            },
          })),
        },
        // Serving surface: routes exist whenever the serving
        // capability has a provider (standard install mounts it). Core
        // re-checks path containment; fileId→path resolution comes from the
        // durable media catalog so unresolvable ids return 404.
        ...(container.hasProviders(SERVING_CAPABILITY) || pluginInstallations.isDisabled("dev.tantalar.plugin.serving")
          ? {
              serving: (): ServingDeps => ({
                // The same kept answers as the Jellyfin server.
                invoke: invokeServing,
                requireAuth: null as never, // filled in by buildServer (see http.ts)
                prepareProbe: batchRestore ? prepareProbe : undefined,
                probeDetail: (fileId) => probes.detail(fileId),
                resolvePath: resolveMediaPath,
                mediaRoots: enabledMediaRoots,
                hlsRoot,
                resolveSegmentPath,
                resolveLibraryAccess,
                enrichItems: movieMetadata.enrichFiles,
                videoCodecs: movieMetadata.videoCodecs,
                bluRayRemuxes: movieMetadata.bluRayRemuxes,
                artwork,
                seriesFiles: (fileIds) => catalogSeriesFiles(db, fileIds),
                upcoming: (viewer, from) => upcomingReleases(db, container, viewer, from),
                listRevision,
                watchSync: { secrets, credentials: () => watchSyncCredentials(), publish: (event) => bus.publish(event) },
                mediaSegments,
                resolveSeasonEpisodes,
                seekPreviews,
              }),
            }
          : {}),
      });
      const serverCfg = loaded.config.server as { host: string; port: number };
      const addr = await app.listen({ port: port ?? serverCfg.port, host: host ?? serverCfg.host });
      serverApp = app;
      controlPort = Number(new URL(addr).port) || null;
      // Each client listener opens a port of its own only when enabled.
      const enabledListeners = clientListeners.filter((listener) => listener.settings.enabled);
      if (enabledListeners.length) {
        try {
          const identity = await loadJellyfinIdentity(db);
          const artwork = new ManagedArtworkStore(db);
          const sqliteDb = getSqliteDatabase(db);
          // Only these rows shape the item tree, so another write does not build it again. A rescan changes `updated_at` of each file.
          const sqliteChangesStmt = sqliteDb ? countChanges(sqliteDb, "tree_changes", [
            { table: "libraries" },
            { table: "plugin_documents", owners: [MANAGED_ARTWORK_OWNER] },
            { table: "media_catalog", columns: ["file_id", "library_id", "item_key", "version_id", "path", "quality", "method", "source_hash", "imported_at"] },
          ]) : null;
          const sqliteLibrariesStmt = sqliteDb
            ? sqliteDb.prepare(
                `SELECT id, name, root_path, kind, enabled, created_at, updated_at
                   FROM libraries ORDER BY created_at ASC`,
              ).raw()
            : null;
          const sqliteCatalogStmt = sqliteDb
            ? sqliteDb.prepare(
                `SELECT file_id, library_id, item_key, version_id, path, quality, method, source_hash, imported_at, updated_at
                   FROM media_catalog ORDER BY imported_at ASC, file_id ASC`,
              ).raw()
            : null;
          const sqliteArtworkStmt = sqliteDb
            ? sqliteDb.prepare(
                `SELECT doc_key, updated_at FROM plugin_documents WHERE plugin_id = ? ORDER BY doc_key ASC`,
              ).raw()
            : null;
          let lastSqliteStamp = "";
          let lastExactRevision = "";
          const readSqliteSnapshotTx = sqliteDb && sqliteChangesStmt && sqliteLibrariesStmt && sqliteCatalogStmt && sqliteArtworkStmt
            ? () => {
              const readOnce = () => {
                const stamp = `${String(sqliteChangesStmt.get())}:${String(sqliteDb.pragma("data_version", { simple: true }))}`;
                const hash = createHash("sha256");
                const libs: Array<{
                  id: string;
                  name: string;
                  rootPath: string;
                  kind: "series" | "movie" | "mixed";
                  enabled: boolean;
                  createdAt: string;
                  updatedAt: string;
                }> = [];
                for (const r of sqliteLibrariesStmt.iterate() as Iterable<unknown[]>) {
                  const lib = {
                    id: String(r[0]),
                    name: String(r[1]),
                    rootPath: String(r[2]),
                    kind: String(r[3]) as "series" | "movie" | "mixed",
                    enabled: Number(r[4]) === 1,
                    createdAt: String(r[5]),
                    updatedAt: String(r[6]),
                  };
                  libs.push(lib);
                  hash.update(`L\0${lib.id}\0${lib.name}\0${lib.rootPath}\0${lib.kind}\0${lib.enabled}\0${lib.createdAt}\0${lib.updatedAt}\n`);
                }
                const catalogByLibrary = new Map<string, Array<{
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
                }>>();
                for (const r of sqliteCatalogStmt.iterate() as Iterable<unknown[]>) {
                  const rec = {
                    fileId: String(r[0]),
                    libraryId: String(r[1]),
                    itemKey: String(r[2]),
                    versionId: String(r[3]),
                    path: String(r[4]),
                    quality: String(r[5]),
                    method: String(r[6]) as "hardlink" | "copy" | "existing",
                    sourceHash: String(r[7]),
                    importedAt: String(r[8]),
                    updatedAt: String(r[9]),
                  };
                  let list = catalogByLibrary.get(rec.libraryId);
                  if (!list) {
                    list = [];
                    catalogByLibrary.set(rec.libraryId, list);
                  }
                  list.push(rec);
                  hash.update(`C\0${rec.fileId}\0${rec.libraryId}\0${rec.itemKey}\0${rec.versionId}\0${rec.path}\0${rec.quality}\0${rec.importedAt}\n`);
                }
                const artworkVersions = new Map<string, string>();
                for (const r of sqliteArtworkStmt.iterate(MANAGED_ARTWORK_OWNER) as Iterable<unknown[]>) {
                  const docKey = String(r[0]);
                  const updatedAt = String(r[1]);
                  const ver = createHash("sha256").update(updatedAt).digest("hex").slice(0, 12);
                  artworkVersions.set(docKey, ver);
                  hash.update(`A\0${docKey}\0${ver}\n`);
                }
                const revision = `${stamp}:${hash.digest("hex")}`;
                return { libraries: libs, catalogByLibrary, artworkVersions, revision, stamp };
              };
              const snap = sqliteDb.inTransaction ? readOnce() : sqliteDb.transaction(readOnce)();
              if (!sqliteDb.inTransaction) {
                lastSqliteStamp = snap.stamp;
                lastExactRevision = snap.revision;
              }
              return snap;
            }
            : null;
          // Both listeners read one item tree, so it is built one time.
          const source: CatalogSource = {
            libraries: () => libraries.list(),
            catalog: (libraryId) => mediaCatalog.listByLibrary(libraryId),
            revision: sqliteDb && sqliteChangesStmt && readSqliteSnapshotTx
              ? async () => {
                if (!sqliteDb.open) return `closed:${Date.now()}`;
                const stamp = `${String(sqliteChangesStmt.get())}:${String(sqliteDb.pragma("data_version", { simple: true }))}`;
                if (!sqliteDb.inTransaction && stamp === lastSqliteStamp && lastExactRevision) {
                  return lastExactRevision;
                }
                return readSqliteSnapshotTx().revision;
              }
              : undefined,
            snapshot: sqliteDb && readSqliteSnapshotTx
              ? async () => {
                const snap = readSqliteSnapshotTx();
                return {
                  libraries: snap.libraries,
                  catalogByLibrary: snap.catalogByLibrary,
                  artworkVersions: snap.artworkVersions,
                  ...(sqliteDb.inTransaction ? {} : { revision: snap.revision }),
                };
              }
              : undefined,
            serving: sharedServing,
            artworkVersions: () => artwork.versions(),
            prepareProbe,
            probe: (fileId) => probes.detail(fileId),
          };
          for (const listener of enabledListeners) {
            const { protocol, settings, deviceTokens } = listener;
            const server = await buildJellyfinServer({
              protocol,
              settings,
              identity,
              deviceTokens,
              preferences: new AccountPreferences(db),
              media: { resolvePath: resolveMediaPath, mediaRoots: enabledMediaRoots, hlsRoot, resolveSegmentPath },
              source,
              log,
              remote: remoteAccess,
              mediaSegments,
            });
            listener.serverId = protocol === "emby" ? embyServerId(identity.idKey) : identity.serverId;
            // An address that cannot open must not stop the main server. Control shows the reason.
            try {
              listener.address = await server.listen({ port: settings.port, host: settings.host });
              listener.app = server;
              log.info({ address: listener.address }, `${protocol} listener started`);
            } catch (error) {
              const code = (error as NodeJS.ErrnoException | null)?.code;
              const conflictingListener = code === "EADDRINUSE"
                ? enabledListeners.find((other) => other !== listener && other.address !== null && other.settings.port === settings.port)
                : undefined;
              listener.problem = conflictingListener
                ? `Port ${settings.port} is already in use for ${conflictingListener.protocol === "emby" ? "Emby" : "Jellyfin"} apps.`
                : code === "EADDRINUSE" && controlPort === settings.port
                  ? `Port ${settings.port} is already in use by Tantalar Control.`
                  : clientListenProblem(error, settings);
              log.error({ err: error, host: settings.host, port: settings.port }, `${protocol} listener did not start`);
              await server.close().catch(() => {});
            }
          }
        } catch (error) {
          for (const listener of enabledListeners) {
            await listener.app?.close().catch(() => {});
            listener.app = null;
            listener.address = null;
          }
          await app.close();
          serverApp = null;
          throw error;
        }
      }
      listening = true;
      await bus.publish({ type: EventTypes.ServerBooted, producer: "core", payload: { addr } });
      return addr;
    },
    async shutdown() {
      listening = false;
      // Leave the watch data in one document, which an older version can read. Ask at once: the waits below can
      // take longer than the 10 seconds that Docker gives a container. This version also reads the journal, so a
      // plugin that does not answer loses nothing and must not hold the stop.
      const flushWatch = async () => {
        if (!container.hasProviders(SERVING_CAPABILITY)) return;
        await Promise.race([
          container.resolve(SERVING_CAPABILITY).invoke("flush-watch", {}).catch(() => undefined),
          new Promise(done => setTimeout(done, 5_000).unref()),
        ]);
      };
      void flushWatch();
      await Promise.all(clientListeners.map(async (listener) => {
        const { app } = listener;
        if (!app) return;
        const forceClose = setTimeout(() => app.server.closeAllConnections(), 5_000);
        forceClose.unref();
        try { await app.close(); } finally { clearTimeout(forceClose); }
        listener.app = null;
        listener.address = null;
      }));
      if (serverApp) {
        const app = serverApp;
        // Allow active replies to drain, then close unused or stalled sockets.
        // A connected client that sends no request must not block shutdown.
        const forceClose = setTimeout(() => app.server.closeAllConnections(), 5_000);
        forceClose.unref();
        try { await app.close(); } finally { clearTimeout(forceClose); }
      }
      serverApp = null;
      // Finish the file in progress before plugins and the database close.
      await catalogRematch.stop();
      scheduler.stop();
      downloadVpn.stopWatching();
      await flowEngine?.stop();
      await stopLibraryJobs?.();
      await scheduler.drain();
      // The scheduler has stopped, so no new import starts. Let the running one finish, as before.
      await queueOwners.drain();
      // Save the last minute of transfer usage while the clients still answer.
      await downloadUsage.stop();
      await systemLoad.stop();
      await gpus.stop();
      seekPreviews.shutdown();
      await pluginInstallations.close();
      // The positions that arrived after the first request.
      await flushWatch();
      await supervisor.stopAll();
      await downloadVpn.shutdown();
      await webhooks.stop();
      await db.destroy();
    },
  };

  // Mount config-declared enabled plugins through the documented lifecycle
  // manager (manifest loader + validation), never a raw dynamic import.
  // Mount completion is NOT capability readiness — /readyz checks the
  // required capabilities via kernel.readiness().
  if (!options.skipConfigPlugins) {
    const result = await lifecycle.apply(desiredPlugins);
    for (const f of result.failed) {
      log.error({ pluginId: f.pluginId, err: f.error }, "plugin mount failed");
    }
  }

  let servingSetup = 0;
  async function prepareServing() {
    if (!container.hasProviders(SERVING_CAPABILITY)) return;
    // A restart during the setup starts it again. The earlier setup must not add its list to the new process.
    const setup = ++servingSetup;
    const serving = container.resolve(SERVING_CAPABILITY);
    // No ffmpegArgs: serving builds each session's arguments from its plan.
    // Operator arguments in the plugin configuration stay a verbatim template.
    const configured = await serving.invoke("configure", {
      segmentsDir: hlsRoot,
      ffmpegCommand: configuredFfmpegCommand(),
      qualityLadder: ["1280x720"],
    });
    // Test the GPU encoders, the HDR filters and the read burst in the background; software encoding works until then.
    void verifyHardwareEncoders().then(async (verified) => {
      if (!(verified.hardwareEncoders.length || verified.toneMap || verified.readBurst) || !container.hasProviders(SERVING_CAPABILITY)) return;
      await container.resolve(SERVING_CAPABILITY).invoke("configure", verified);
      log.info(verified, "hardware video encoders verified");
    }).catch(() => undefined);
    // The catalog owns membership. Replace the plugin snapshot in bounded
    // batches without probing files or writing the entire snapshot per row.
    batchRestore = (configured as { batchRestore?: boolean } | null)?.batchRestore === true;
    scanSnapshots = (configured as { scanSnapshots?: boolean } | null)?.scanSnapshots === true;
    await probes.restore();
    let reset = true;
    const batch: LibraryEntry[] = [];
    const flush = async (final: boolean) => {
      if (setup !== servingSetup) return;
      const result = await serving.invoke("restore-entries", { reset, final, entries: batch }) as {
        durations: Array<[string, number]>;
      };
      for (const [fileId, duration] of result.durations) probes.restoreDuration(fileId, duration);
      reset = false;
      batch.length = 0;
    };
    for (const library of await libraries.list()) {
      for (const record of await mediaCatalog.listByLibrary(library.id)) {
        if (setup !== servingSetup) return;
        if (!batchRestore) {
          // Third-party providers can still require the original complete entry.
          try { await registerCatalogRecord(record, library); }
          catch (err) { log.warn({ fileId: record.fileId, err }, "catalog entry not restored into serving"); }
          continue;
        }
        if (!resolve(record.path).startsWith(resolve(library.rootPath) + sep)) continue;
        if (batch.length === 250) await flush(false);
        batch.push(catalogEntry(record, library));
      }
    }
    if (batchRestore) await flush(true);
  }
  await prepareServing();
  // A new process of media serving knows nothing of this setup. Without it, no converted film plays.
  // An enabled module gets the setup from onEnabled, which can report a failure.
  bus.subscribe("dev.tantalar.event.plugin.", async ({ type, subject }) => {
    if (!subject || (type !== EventTypes.PluginMounted && type !== EventTypes.PluginRestarted) || pluginInstallations.isDisabled(subject)
      || !supervisor.get(subject)?.manifest.provides.includes(SERVING_CAPABILITY)) return;
    await prepareServing().catch((err: unknown) => log.error({ err }, "media serving setup failed after a restart"));
  });

  const downloadJobs = new DownloadJobStore(db);
  const importCompletedDownload = async (job: DownloadJobRecord, provider: CapabilityProvider): Promise<ImportHandoff | null> => {
    const response = await provider.invoke("completed-files", { downloadId: job.providerJobId });
    const rows = (response as { files?: unknown[] } | null)?.files ?? [];
    const videos = rows.flatMap((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const row = value as Record<string, unknown>;
      return typeof row.path === "string" && row.path.length > 0 && typeof row.sizeBytes === "number" && Number.isFinite(row.sizeBytes)
        ? [{ path: row.path, sizeBytes: Math.max(0, row.sizeBytes) }]
        : [];
    }).filter((file) => isVideoFile(file.path));
    // The files of a disc copy are parts of menus and films, so the largest one is not the film.
    const files = videos.filter((file) => !/(?:^|[\\/])(?:VIDEO_TS|BDMV)[\\/]|(?:^|[\\/])(?:VTS_\d+_\d+|VIDEO_TS)\.VOB$/i.test(file.path));
    // Limit: one job maps to its largest video file; add batch mapping when multi-episode releases are supported.
    const source = files.sort((a, b) => b.sizeBytes - a.sizeBytes)[0];
    if (!source) throw new Error(videos.length ? "completed download is a disc copy" : "completed download has no supported video file");

    const seriesMatch = /^(.*):(S(\d{2,3})E(\d{2,4}))$/.exec(job.itemKey);
    const kind = seriesMatch ? "series" : "movie";
    const managedId = seriesMatch?.[1] ?? job.itemKey;
    const managed = await container.resolve(kind === "movie"
      ? "dev.tantalar.capability.automation.movies"
      : "dev.tantalar.capability.automation.series").invoke(kind === "movie" ? "get-movie" : "get-series", kind === "movie"
      ? { movieId: managedId }
      : { seriesId: managedId }) as Record<string, unknown>;
    const versionProfiles = new VersionProfiles(db);
    const version = await versionProfiles.get(job.versionId);
    const destinationLibraryId = String(version.destinationLibraryId ?? managed.destinationLibraryId ?? "");
    const library = destinationLibraryId ? await libraries.get(await versionProfiles.importLibrary(kind, destinationLibraryId)) : null;
    if (!library?.enabled || (library.kind !== "mixed" && library.kind !== kind)) {
      throw new Error("managed item has no enabled destination library");
    }
    if (!version.destinationLibraryId) await replaceRemovedDestination(db, container, kind, managedId, managed.destinationLibraryId, library.id);
    return libraryService.exclusive(library.id, async () => {
    const title = String(kind === "movie" ? managed.title ?? "" : managed.name ?? "");
    if (!title) throw new Error("managed item has no title");
    const episodeKey = seriesMatch?.[2];
    const episodeTitle = episodeKey
      ? String(((managed.episodes as Array<Record<string, unknown>> | undefined)?.find((episode) => episode.episodeKey === episodeKey)?.title) ?? episodeKey)
      : title;
    const importer = container.resolve(CapabilityNames.Importer);
    if (importer.pluginId === "dev.tantalar.plugin.library") {
      const configuredSources = desiredPlugins[importer.pluginId]?.config?.sourceRoots;
      const sourceRoots: string[] = Array.isArray(configuredSources) ? configuredSources.filter((value): value is string => typeof value === "string") : [];
      // Each built-in client reports its download folders through its own operation.
      const engine = provider.pluginId === "dev.tantalar.plugin.usenet-native"
        ? { capability: "dev.tantalar.capability.usenet.engine", operation: "configuration-status" }
        : provider.pluginId === "dev.tantalar.plugin.torrent-native"
          ? { capability: "dev.tantalar.capability.torrent.engine", operation: "runtime-status" } : null;
      if (engine) {
        const config = await container.resolveProvider(engine.capability, provider.pluginId).invoke(engine.operation, {}) as { downloadRoots?: string[] };
        sourceRoots.push(...(config.downloadRoots ?? []));
      }
      const appFolder = downloadApps.folderOf(provider.pluginId);
      if (appFolder) {
        await access(appFolder).catch(() => { throw new Error(`Tantalar cannot read the folder ${appFolder}. The download app and Tantalar must see it at the same path.`); });
        sourceRoots.push(appFolder);
      }
      await importer.invoke("configure-roots", {
        importRoots: (await libraries.list()).filter(item => item.enabled).map(item => item.rootPath),
        sourceRoots,
      });
    }
    const previous = await mediaCatalog.listByLibrary(library.id);
    const copies = previous.filter(file => file.itemKey === job.itemKey && file.versionId === job.versionId);
    // Matching an extra copy or rescanning it can make it newer than the acquired file.
    const multipleDefaults = kind === "movie" && job.versionId === "default" && copies.length > 1;
    const installed = multipleDefaults
      ? copies.find(file => managed.acquiredGuid === `file:${file.fileId}`)
      : copies.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (multipleDefaults && !installed) throw new Error("Cannot identify the primary movie file. Review the copies in Matching before retrying.");
    if (installed && container.hasProviders(SERVING_CAPABILITY)) {
      const { sessions } = await container.resolve(SERVING_CAPABILITY).invoke("playback-sessions", {}) as { sessions: Array<{ fileId: string; endedAt?: unknown }> };
      if (sessions.some(session => session.fileId === installed.fileId && !session.endedAt)) return null;
    }
    // Queue removal can finish while this job waits for the library lock.
    // Check ownership again before either operation reads media.
    const builtIn = importer.pluginId === "dev.tantalar.plugin.library";
    const strictVerification = builtIn && await getStrictVerification(db);
    if (installed && builtIn) {
      if ((await downloadJobs.getOrThrow(job.jobId)).removed) return null;
      await importer.invoke("register-existing", { jobId: job.jobId, itemKey: job.itemKey, versionId: job.versionId, path: installed.path, quality: installed.quality });
    }
    if ((await downloadJobs.getOrThrow(job.jobId)).removed) return null;
    const result = await importer.invoke("import", {
      itemKey: job.itemKey,
      versionId: job.versionId,
      ...(builtIn ? {
        jobId: job.jobId,
        existingPath: installed?.path ?? null,
        strictVerification,
        // For the import event only.
        libraryId: library.id,
        libraryName: library.name,
      } : {}),
      versionName: version.name,
      sourcePath: source.path,
      destinationRoot: library.rootPath,
      quality: parseQualityLabel(job.title),
      title: episodeTitle,
      kind,
      ...(kind === "series" ? {
        series: title,
        season: Number(seriesMatch![3]),
        episode: Number(seriesMatch![4]),
      } : {}),
      ...(typeof managed.year === "number" ? { year: Math.trunc(managed.year) } : {}),
      ...releaseNameParts(job.title),
      ...(job.correlationId ? { correlationId: job.correlationId } : {}),
    }) as ImportResult & { deduplicated?: boolean };
    if (
      result?.itemKey !== job.itemKey ||
      (result.versionId ?? "default") !== job.versionId ||
      !result.destinationPath ||
      !result.sourceHash ||
      !/^[a-f0-9]{64}$/.test(result.sourceHash) ||
      !["hardlink", "copy", "existing"].includes(result.method)
    ) {
      throw new Error("importer returned an invalid result");
    }
    const libraryRoot = await realpath(library.rootPath);
    const destinationPath = await realpath(result.destinationPath);
    if (destinationPath !== libraryRoot && !destinationPath.startsWith(libraryRoot + sep)) {
      throw new Error("importer destination escapes its library root");
    }
    const other = previous.find(file => file.path === destinationPath && (file.itemKey !== job.itemKey || file.versionId !== job.versionId));
    if (other) {
      // The built-in importer puts a new file only at a free path, so the recorded file of the other title was deleted.
      if (!builtIn || result.deduplicated !== false) throw new Error("importer destination collision with another media version");
      await removeCatalogRecord(other.fileId);
      await db.deleteFrom("media_catalog").where("fileId", "=", other.fileId).execute();
    }
    const catalog = await mediaCatalog.put({
      libraryId: library.id,
      itemKey: job.itemKey,
      versionId: job.versionId,
      path: destinationPath,
      quality: parseQualityLabel(job.title),
      method: result.method,
      sourceHash: result.sourceHash,
    });
    // The new file name can lack the source that the release name states. An earlier import proves the file only when it
    // did not change since then. The import is complete without this record, and the next scan tries again.
    try {
      if (result.deduplicated !== true || await holdsImport(destinationPath, result.sourceHash)) await sources.imported(catalog.record, job.title);
    } catch (err) { log.warn({ fileId: catalog.record.fileId, err }, "the source of an imported file was not recorded"); }
    await registerCatalogRecord(catalog.record, library);
    await container.resolve(kind === "movie"
      ? "dev.tantalar.capability.automation.movies"
      : "dev.tantalar.capability.automation.series").invoke("mark-acquired", kind === "movie"
      ? { movieId: managedId, versionId: job.versionId, guid: `file:${catalog.record.fileId}` }
      : { seriesId: managedId, episodeKey });
    if (installed && installed.fileId !== catalog.record.fileId) {
      await removeCatalogRecord(installed.fileId);
      await db.deleteFrom("media_catalog").where("fileId", "=", installed.fileId).execute();
    }
    // A prior ledger hit does not prove that the current destination still matches.
    // Batch releases can contain videos that were never imported.
    const cleanupVerified = builtIn && files.length === 1 && result.deduplicated === false
      && (result.method === "copy" || result.method === "hardlink");
    return { destinationPath, cleanupSource: cleanupVerified ? source.path : null };
    });
  };
  let lastDownloadSync = -Infinity;
  await scheduler.declareJob("core", "download-sync", "every 2s", async () => {
    lastDownloadSync = performance.now();
    await syncDownloadJobs(downloadJobs, container, importCompletedDownload, (job) => reportLostDownload(db, bus, job), queueOwners);
  }, { name: "Download and import reconciliation", scope: "All downloads", protected: true, successRetention: 30,
    idle: async () => !queueOwners.hasImportFailure && !queueOwners.mustForgetImported(container) && !await hasDownloadSyncWork(downloadJobs, performance.now() - lastDownloadSync < FAILED_RECHECK_MS) });
  await scheduler.declareJob("core", "release-feed", "every 15m",
    ({ runId }) => runReleaseFeed({ db, container, decisions: releaseDecisions, jobs: downloadJobs, bus, quality: qualitySettings, runId }),
    { name: "New uploads check", scope: "Newest uploads of each indexer", resource: "acquisition-search" });
  await scheduler.declareJob("core", "wanted-search", "every 15m", async ({ runId }) => {
    if (!await hasAutomaticIndexer(container)) return { state: "skipped", outcome: "No indexer allows automatic search." };
    const { deferred, ...result } = await runAutomaticAcquisition(container, releaseDecisions, downloadJobs, bus, 100, runId, qualitySettings, documents);
    return { state: result.failed ? "partial" : result.eligible ? "succeeded" : "skipped", outcome: `${result.searched} searched, ${result.grabbed} grabbed, ${result.skipped} skipped, ${result.failed} failed.`, counts: result,
      ...(deferred ? { reasons: [DEFERRED_REASON] } : {}) };
  }, { name: "Missing media search", scope: "Monitored movies and episodes", resource: "acquisition-search" });
  await scheduler.declareJob("core", "upgrade-search", "every 6h", ({ runId }) => runUpgradeSearch(db, container, downloadJobs, releaseDecisions, bus, qualitySettings, runId),
    { name: "Quality upgrade search", scope: "Installed, monitored movies and episodes", resource: "acquisition-search" });
  await scheduler.declareJob("core", "film-lists-sync", "every 30m", async () => {
    const result = await filmLists.runDueLists();
    if (result.checked === 0) return { state: "skipped", outcome: "No film lists due." };
    const failed = result.runs.filter((run) => run.status === "error").length;
    return {
      state: failed > 0 ? "partial" : "succeeded",
      outcome: `Checked ${result.checked} film list(s).`,
    };
  }, { name: "Film lists sync", scope: "Enabled film lists", resource: "film-lists" });

  stopLibraryJobs = await registerLibraryJobs(scheduler, libraryService, container, bus, db);
  // Visual Flows engine: event and schedule triggers, built-in actions.
  flowEngine = new FlowEngine({
    db, bus, scheduler, policy: flowsPolicy,
    actions: createCoreFlowActions({ db, container, library: libraryService, downloadJobs }),
    // Guarded custom HTTP and opt-in sandboxed scripts.
    http: new GuardedHttpExecutor({ policy: flowsPolicy, secrets }),
    script: new SandboxedScriptExecutor({ policy: flowsPolicy }),
    log: { warn: (detail, message) => log.warn(detail, message) },
  });
  await flowEngine.start();
  downloadVpn.watchHealth(TUNNEL_CHECK_MS, await lastSentTunnelHealth(db));
  scheduler.start((err) => log.error({ err }, "scheduler tick failed"));
  downloadUsage.start();
  systemLoad.start();
  gpus.start();
  return kernel;
}

export { dumpConfig };
