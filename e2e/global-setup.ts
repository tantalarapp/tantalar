/**
 * Playwright global setup: boot a real Tantalar server with the serving
 * and MCP plugins mounted with synthetic media fixtures (no copyrighted
 * content), then expose the fixture to the tests.
 *
 * The web app is built and served by the Playwright webServer (vite preview), which proxies
 * /api to this server.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Kysely } from "kysely";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "../packages/db/dist/index.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { AuthService } from "../apps/server/src/auth.js";
import { DEFAULT_HLS_FFMPEG_ARGS } from "../apps/server/src/kernel.js";
import { LibraryService } from "../apps/server/src/library.js";
import { LibraryScans } from "../apps/server/src/library-scans.js";
import { registerLibraryJobs } from "../apps/server/src/runtime-jobs.js";
import { buildServer } from "../apps/server/src/http.js";
import { checkStorage } from "../apps/server/src/storage-check.js";
import { OnboardingService, SETUP_FLOW } from "../apps/server/src/onboarding.js";
import { Backups } from "../apps/server/src/backups.js";
import { DEFAULT_CONFIG, type FlowsPolicy } from "../packages/config/src/index.js";
import { FlowEngine, type FlowBuiltinActions } from "../apps/server/src/flow-engine.js";

const SERVING_ID = "dev.tantalar.plugin.serving";
const SERVING_CAP = "dev.tantalar.capability.serving";
const SERVING_ENTRY = "node " + resolve("plugins/serving/dist/plugin.js");
const MCP_ID = "dev.tantalar.plugin.mcp";
const MCP_ENTRY = "node " + resolve("plugins/mcp-server/dist/plugin.js");
const MCP_PORT = Number(process.env.TANTALAR_E2E_MCP_PORT ?? 18_672);

export const E2E_USER = "admin";
export const E2E_PASS = "password-admin-1";

async function start(dir: string, cleanups: Array<() => Promise<unknown>>) {
  const realTranscode = Boolean(process.env.TANTALAR_E2E_FFMPEG);
  const hlsRoot = join(dir, "hls");
  const mediaRoot = join(dir, "media");
  mkdirSync(mediaRoot, { recursive: true });

  const db: Kysely<Db> = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
  cleanups.push(() => db.destroy());
  await migrate(db);
  const bus = new EventBus(db);
  const auth = new AuthService(db);
  const onboarding = new OnboardingService(db);
  if (process.env.TANTALAR_E2E_ONBOARDING !== "1") {
    await onboarding.preferences({ mediaEnabled: true });
    for (const step of SETUP_FLOW) await onboarding.setStep(step, "complete", { status: "done", detail: "E2E fixture." });
  }
  const container = new ServiceContainer();
  container.register({ pluginId: "core", capability: "dev.tantalar.capability.event.emit", invoke: async () => ({ ok: true }) });
  container.register({ pluginId: "core", capability: "dev.tantalar.capability.log", invoke: async () => ({ ok: true }) });
  const supervisor = new Supervisor({
    bus,
    container,
    scheduler: new Scheduler(db, 100_000),
    restartPolicy: {
      initialBackoffMs: 100,
      maxBackoffMs: 500,
      backoffMultiplier: 2,
      windowMs: 10_000,
      maxRestartsInWindow: 5,
    },
    healthIntervalMs: 500,
    resolveEntry: (m) => {
      const [cmd, ...rest] = m.entry.command.split(" ");
      const configJson = (m as unknown as { __config?: Record<string, unknown> }).__config;
      return {
        command: cmd ?? "node",
        args: rest.filter(Boolean),
        env: (configJson ? { TANTALAR_PLUGIN_CONFIG: JSON.stringify(configJson) } : {}) as Record<string, string>,
      };
    },
  });

  cleanups.push(() => supervisor.stopAll());

  let mcpConfig: Record<string, unknown> = {
    http: { enabled: true, bind: "127.0.0.1", port: MCP_PORT, tlsViaProxy: false },
    mutatingToolsEnabled: false,
    limits: { timeoutMs: 5_000, maxResultBytes: 65_536, rateLimitPerMinute: 1_000 },
  };
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.auth.introspection",
    invoke: async (_operation, payload) => {
      const key = String(payload.api_key ?? payload.apiKey ?? "");
      const record = key ? await auth.verifyApiKey(key) : null;
      return { valid: record !== null, identity: record?.id ?? "", scopes: record?.scopes ?? [] };
    },
  });
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.mcp.activity.read",
    invoke: async (_operation, payload) => ({
      events: await bus.read({
        limit: Number(payload.limit ?? 50),
        ...(typeof payload.afterEventId === "string" ? { afterEventId: payload.afterEventId } : {}),
      }),
    }),
  });
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.mcp.operation.read",
    invoke: async () => ({ plugins: supervisor.list() }),
  });
  container.register({
    pluginId: "core",
    capability: "dev.tantalar.capability.mcp.config.read",
    invoke: async () => ({ configuration: structuredClone(mcpConfig) }),
  });

  const manifest = {
    id: SERVING_ID,
    version: "0.1.0",
    protocolVersion: 1,
    provides: [SERVING_CAP],
    requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
    subscriptions: [],
    entry: { command: SERVING_ENTRY },
  };
  await supervisor.mount(manifest, {
    ffmpegCommand: realTranscode ? process.env.TANTALAR_E2E_FFMPEG : process.execPath,
    ffmpegArgs: realTranscode
      ? [...DEFAULT_HLS_FFMPEG_ARGS.slice(0, -1).filter(arg => arg !== "-re"), "-force_key_frames", "expr:gte(t,n_forced*2)", DEFAULT_HLS_FFMPEG_ARGS.at(-1)!]
      : ["-e", "setInterval(()=>{},1000)"],
    ...(realTranscode ? { segmentsDir: hlsRoot } : {}),
    maxWorkers: 2,
    idleTimeoutMs: 120_000,
    hangTimeoutMs: 120_000,
    stateFile: join(dir, "serving-state.json"),
  });
  if (realTranscode) {
    const { policy } = await (container.resolve(SERVING_CAP) as any).invoke("playback-policy", {});
    await (container.resolve(SERVING_CAP) as any).invoke("set-playback-policy", { ...policy, hardwareAcceleration: "software" });
  }
  await supervisor.mount({
    id: MCP_ID,
    version: "0.1.0",
    protocolVersion: 1,
    provides: ["dev.tantalar.capability.mcp.status"],
    requires: [
      "dev.tantalar.capability.auth.introspection",
      "dev.tantalar.capability.event.emit",
      "dev.tantalar.capability.mcp.activity.read",
      "dev.tantalar.capability.mcp.operation.read",
      "dev.tantalar.capability.mcp.config.read",
    ],
    subscriptions: [],
    entry: { command: MCP_ENTRY },
  }, mcpConfig);
  const serving = (): { invoke(op: string, p?: Record<string, unknown>): Promise<unknown> } =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    container.resolve(SERVING_CAP) as any;

  // Synthetic fixture media — generated locally with ffmpeg (testsrc/sine),
  // so no copyrighted material is ever used. The two direct-play items are
  // real mp4/h264/aac files the browser can actually decode; the mkv and avi
  // items only back the HLS/negotiation paths, so byte blobs suffice.
  const ffmpegBin = process.env.TANTALAR_E2E_FFMPEG ?? "ffmpeg";
  const genFixture = (name: string, real: boolean): string => {
    const p = join(mediaRoot, `${name}.bin`);
    if (real) {
      execFileSync(ffmpegBin, [
        "-f", "lavfi", "-i", "testsrc=duration=30:size=320x240:rate=10",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        ...(realTranscode && name === "mkv-hevc-dts" ? ["-map", "0:v:0", "-map", "1:a:0", "-map", "1:a:0"] : []),
        "-c:a", "aac", "-shortest", "-f", "mp4", "-y", p,
      ], { stdio: "ignore" });
    } else {
      writeFileSync(p, Buffer.alloc(4096, name.charCodeAt(0)));
    }
    return p;
  };
  const files: Record<string, string> = {
    "mp4-h264-aac": genFixture("mp4-h264-aac", true),
    "mp4-h264-aac-ep2": genFixture("mp4-h264-aac-ep2", true),
    "mkv-hevc-dts": genFixture("mkv-hevc-dts", realTranscode),
    "avi-av1-truehd": genFixture("avi-av1-truehd", false),
  };

  // A real (locally generated) MPEG-TS payload so hls.js can parse the
  // synthetic HLS segments the server hands out during e2e runs.
  const tsSegment = join(dir, "segment.ts");
  execFileSync(ffmpegBin, [
    "-f", "lavfi", "-i", "testsrc=duration=8:size=320x240:rate=10",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=8",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", "-f", "mpegts", "-y", tsSegment,
  ], { stdio: "ignore" });
  const tsBytes = readFileSync(tsSegment);
  mkdirSync(hlsRoot);
  writeFileSync(join(hlsRoot, "seg0.ts"), tsBytes);
  writeFileSync(join(hlsRoot, "playlist.m3u8"), "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:8\n#EXTINF:8.0,\nseg0.ts\n#EXT-X-ENDLIST\n");

  // fileId → fixture key
  const fixtureOf: Record<string, string> = {
    "f-ep1": "mp4-h264-aac",
    "f-ep2": "mp4-h264-aac-ep2",
    "f-clock-1": "mp4-h264-aac",
    "f-clock-2": "mp4-h264-aac-ep2",
    "f-mkv-hevc-dts": "mkv-hevc-dts",
    "f-restricted": "avi-av1-truehd",
  };

  const entry = (
    fileId: string,
    itemKey: string,
    kind: "movie" | "series",
    container_: string,
    v: string,
    a: string,
    lib: string,
    subs: unknown[] = [],
  ) =>
    serving().invoke("register-entry", {
      fileId,
      itemKey,
      title: fileId,
      kind,
      libraryId: lib,
      container: container_,
      videoCodec: v,
      audioCodec: a,
      sizeBytes: statSync(files[fixtureOf[fileId] ?? fileId.replace(/^f-/, "")]!).size,
      subtitles: subs,
      ...(realTranscode && fileId === "f-mkv-hevc-dts" ? { durationMs: 30_000, audioTracks: [
        { streamIndex: 1, lang: "eng", codec: "aac", default: true }, { streamIndex: 2, lang: "eng", codec: "aac" },
      ] } : {}),
    });

  // Two single episodes without a show + an HLS item + subtitle item.
  await entry("f-ep1", "series-show/s01e01", "series", "mp4", "h264", "aac", "lib-main");
  await entry("f-ep2", "series-show/s01e02", "series", "mp4", "h264", "aac", "lib-main");
  // A managed show with two episodes, with the keys that the server gives them (autoplay-next flow).
  await entry("f-clock-1", "series-clock:S01E01", "series", "mp4", "h264", "aac", "lib-main");
  await entry("f-clock-2", "series-clock:S01E02", "series", "mp4", "h264", "aac", "lib-main");
  await entry("f-mkv-hevc-dts", "mkv-item", "movie", "mkv", "hevc", "dts", "lib-main", [
    {
      trackId: "sub-srt-en",
      lang: "en",
      format: "srt",
      source: "embedded",
      content:
        "1\n00:00:01,000 --> 00:00:04,000\nHello from the synthetic embedded track.\n" +
        "2\n00:00:05,000 --> 00:00:08,000\nLocally generated fixture content.\n",
    },
    { trackId: "sub-pgs-en", lang: "en", format: "pgs", source: "embedded" },
  ]);
  await entry("f-restricted", "restricted-item", "movie", "avi", "av1", "truehd", "lib-restricted");

  await serving().invoke("set-viewer", { userId: "u-kids", libraries: ["lib-main"] });
  await serving().invoke("set-viewer", { userId: "u-none", libraries: [] });

  const jobScheduler = new Scheduler(db, 100_000, bus);
  const backups = new Backups(db, dir, join(dir, "t.db"), DEFAULT_CONFIG, jobScheduler);
  await backups.register();
  await jobScheduler.declareJob("fixture", "library-scan", "every 168h", () => ({ outcome: "3 files checked, 1 added.", counts: { checked: 3, added: 1 } }), { name: "Library scan", scope: "Movies" });
  await jobScheduler.declareJob("fixture", "download-sync", "every 2s", () => ({ outcome: "Downloads reconciled." }), { name: "Download reconciliation", scope: "All downloads", protected: true });
  // Visual Flows: one allowlisted host, scripts off. Dry runs need
  // the engine; live actions never run in the browser tests.
  const flowsPolicy: FlowsPolicy = { http: { allowHosts: ["hooks.example.test"] }, scripts: { enabled: false, dir: join(dir, "scripts") } };
  const refuse = async (): Promise<Record<string, unknown>> => { throw new Error("Live flow actions are off in E2E."); };
  const flowActions: FlowBuiltinActions = { libraryRescan: refuse, metadataRefresh: refuse, downloads: refuse, webhookSend: refuse, activityNote: refuse };
  const flowEngine = new FlowEngine({ db, bus, policy: flowsPolicy, actions: flowActions });
  let library: LibraryService | undefined;
  let releaseScan: () => void;
  if (process.env.TANTALAR_E2E_ONBOARDING === "1") {
    const previousRoots = process.env.TANTALAR_MEDIA_ROOTS;
    process.env.TANTALAR_MEDIA_ROOTS = mediaRoot;
    cleanups.push(async () => {
      if (previousRoots === undefined) delete process.env.TANTALAR_MEDIA_ROOTS;
      else process.env.TANTALAR_MEDIA_ROOTS = previousRoots;
    });
    for (const name of ["Movies", "TV_Shows"]) mkdirSync(join(mediaRoot, name), { recursive: true });
    // Keep a real scan open across page changes without relying on scan speed.
    for (const name of ["First", "Second"]) writeFileSync(join(mediaRoot, "Movies", name + ".mkv"), "fixture");
    let checked = 0;
    const pending = new Promise<void>(resolve => { releaseScan = resolve; });
    library = new LibraryService({
      bus, libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db),
      onCatalogUpsert: async () => { if (++checked === 2) await pending; },
    });
    const stopJobs = await registerLibraryJobs(jobScheduler, library, container, bus, db);
    cleanups.push(async () => { releaseScan(); await jobScheduler.drain(); await stopJobs(); });
  }
  const app = await buildServer({
    storageCheck: () => checkStorage(join(dir, "t.db")),
    flowsPolicy,
    flowEngine,
    ...(library ? { library, libraryScans: new LibraryScans(jobScheduler, library) } : {}),
    auth,
    db,
    bus,
    supervisor,
    container,
    ready: () => true,
    ops: {
      backups,
      scheduler: jobScheduler,
      auth,
      db,
      bus,
      supervisor,
      container,
      ready: () => true,
      sqlitePath: join(dir, "t.db"),
      dataDir: dir,
      mcp: {
        getDesiredConfig: () => structuredClone(mcpConfig),
        applyDesiredConfig: async (config) => {
          const runtime = await supervisor.reconfigure(MCP_ID, config);
          mcpConfig = structuredClone(config);
          return runtime;
        },
      },
    },
    serving: (invoke) => ({
      invoke,
      resolvePath: (fileId: string) => files[fixtureOf[fileId] ?? fileId.replace(/^f-/, "")] ?? null,
      mediaRoots: [mediaRoot],
      hlsRoot,
      resolveSegmentPath: (sessionId, name) => realTranscode ? join(hlsRoot, sessionId, name) : join(hlsRoot, name),
      segmentPayload: () => tsBytes,
    }),
  });
  if (library) app.post("/api/e2e/finish-scan", async () => { releaseScan(); return { ok: true }; });
  cleanups.push(() => app.close());
  await app.listen({ port: Number(process.env.TANTALAR_API_PORT ?? 3199), host: "127.0.0.1" });
  // Exercise the real first-account flow before testing personal preferences.
  if (process.env.TANTALAR_E2E_ONBOARDING === "1") return { db, app, supervisor, bus, serving, dir };
  await auth.createUser(E2E_USER, E2E_PASS, "admin");

  const [adminRow] = await db.selectFrom("users").select("id").where("username", "=", E2E_USER).execute();
  await serving().invoke("set-viewer", { userId: adminRow!.id, libraries: ["*"] });

  return { db, app, supervisor, bus, adminId: adminRow!.id, serving, dir };
}

export default async function globalSetup() {
  const dir = mkdtempSync(join(tmpdir(), "tantalar-e2e-"));
  const cleanups: Array<() => Promise<unknown>> = [];
  const cleanup = async () => {
    try {
      for (const close of cleanups.splice(0).reverse()) await close().catch(() => undefined);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  try {
    const started = await start(dir, cleanups);
    // Seed a grab→import correlation chain so the Activity/Trajectory view has
    // a full decision story to reconstruct in the e2e suite.
    const corr = "corr-e2e-activity";
    for (const [type, payload] of [
      ["dev.tantalar.event.indexer.searched", { query: "Show S01E01" }],
      ["dev.tantalar.event.comparison.verdict", { itemKey: "series-show:s01e01", winnerGuid: "good-rel", rankedGuids: ["good-rel"] }],
      ["dev.tantalar.event.grab.decision", { itemKey: "series-show:s01e01", decided: true, guid: "good-rel", mode: "automatic" }],
      ["dev.tantalar.event.client.dispatch", { itemKey: "good-rel", downloadId: "d-e2e" }],
      ["dev.tantalar.event.download.completed", { downloadId: "d-e2e" }],
      ["dev.tantalar.event.import.started", { itemKey: "series-show:s01e01" }],
      ["dev.tantalar.event.import.completed", { path: "/library/series-show/s01e01.mkv" }],
    ] as const) {
      await started.bus
        .publish({ type, producer: "core", payload, correlationId: corr })
        .catch(() => undefined);
    }
    // Imported downloads that left the queue: the Overview lists them, and only the history has them.
    const downloads = new DownloadJobStore(started.db);
    for (let i = 1; i <= 6; i++) {
      const { record } = await downloads.create({ itemKey: `movie-history-${i}`, title: `Synthetic.Film.${i}.2024.1080p.WEB-DL`, source: "usenet",
        providerPluginId: "fixture", providerJobId: `history-${i}`, sourceRef: `sha256:${String(i).padStart(64, "0")}` });
      await started.db.updateTable("download_jobs").set({ state: "completed", removed: 1, progressPercent: 100,
        importHandoffPath: `/library/film-${i}.mkv`, updatedAt: `2024-01-0${i}T12:00:00.000Z` }).where("jobId", "=", record.jobId).execute();
    }
    // Setup can fail before Playwright receives the teardown callback.
    const onExit = () => rmSync(dir, { recursive: true, force: true });
    const onSignal = () => { void teardown().then(() => process.exit(0)); };
    const teardown = async () => {
      process.off("exit", onExit);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await cleanup();
    };
    process.on("exit", onExit);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    return teardown;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
