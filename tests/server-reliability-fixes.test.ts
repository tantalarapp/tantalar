/**
 * Targeted tests for server reliability, acquisition fallback, show trailer handling,
 * playback decision reporting, flow external downloaders, plugin disable impact,
 * MCP probe auditing, and activity actor disambiguation.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { Kysely } from "kysely";
import {
  DownloadClientError,
  EventTypes,
  type CandidateRelease,
  type DownloadStatus,
  type PlaybackPolicy,
  type QualityProfile,
} from "@tantalar/contracts";
import { DownloadJobStore, migrate, openDatabase, ReleaseDecisionStore, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { GrabPipeline } from "../apps/server/src/acquisition/pipeline.js";
import { autoSearchManaged } from "../apps/server/src/acquisition/managed-search.js";
import { CONFIGURED_INDEXERS } from "../apps/server/src/indexer-settings.js";
import { groupSeries, isShowTrailerPath, seriesRow } from "../apps/server/src/series-groups.js";
import { libraryTitles, titleCard } from "../apps/server/src/home-discovery.js";
import { releaseMissingTitles } from "../apps/server/src/catalog-identification.js";
import { registerServingRoutes } from "../apps/server/src/serving.js";
import { buildJellyfinServer } from "../apps/server/src/jellyfin/server.js";
import { createCoreFlowActions } from "../apps/server/src/flow-actions.js";
import type { FlowActionContext } from "../apps/server/src/flow-engine.js";
import { describePluginDisableImpact } from "../apps/server/src/plugin-installation.js";
import { readActivity } from "../apps/server/src/activity-log.js";
import { AuthService } from "../apps/server/src/auth.js";
import { registerOpsRoutes } from "../apps/server/src/ops-routes.js";
import { planTranscode } from "../plugins/serving/src/transcode-plan.js";
import { createMcpHttpHandler } from "../plugins/mcp-server/src/plugin.js";

const serverRequire = createRequire(new URL("../apps/server/package.json", import.meta.url));
const Fastify = serverRequire("fastify");
const fastifyCookie = serverRequire("@fastify/cookie");
const { WebSocket } = serverRequire("ws");

const PROFILE: QualityProfile = {
  name: "hd",
  preferredQualities: ["1080p", "720p"],
  minimumQuality: "720p",
  allowedLanguages: [],
  allowUnknownLanguage: true,
  preferProperRepack: true,
  minSeeders: 0,
};

const POLICY: PlaybackPolicy = {
  preferDirectPlay: true,
  localBitrateKbps: 20_000,
  remoteBitrateKbps: 8_000,
  maxConcurrentTranscodes: 2,
  hardwareAcceleration: "none",
  defaultAudioLanguage: "und",
  defaultSubtitleLanguage: "und",
  subtitleMode: "off",
  transcodeCacheMaxBytes: 4 * 1024 ** 3,
  idleTimeoutMs: 60_000,
};

function candidate(overrides: Partial<CandidateRelease["release"]> & { quality?: CandidateRelease["quality"] } = {}): CandidateRelease {
  const { quality = "1080p", ...rel } = overrides;
  return {
    release: {
      guid: rel.guid ?? "rel-1",
      title: rel.title ?? "Fixture.Film.2024.1080p.WEB-DL",
      indexerId: rel.indexerId ?? "idx-fixture",
      downloadUrl: rel.downloadUrl ?? "https://releases.example.test/item/1",
      kind: rel.kind ?? "nzb",
      sizeBytes: rel.sizeBytes ?? 2_000_000_000,
      categories: rel.categories ?? [2000],
      seeders: rel.seeders ?? 10,
      language: rel.language ?? "en",
      publishedAt: rel.publishedAt ?? "2026-01-01T00:00:00.000Z",
    },
    quality,
    properOrRepack: false,
  };
}

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("automatic grab dead-link fallback and manual Usenet 404 reporting", () => {
  let db: Kysely<Db>;
  let bus: EventBus;
  let container: ServiceContainer;

  beforeEach(async () => {
    const dir = await makeTempDir("tantalar-dead-link-");
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    bus = new EventBus(db);
    container = new ServiceContainer();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("skips a dead site-file release page and automatically grabs the next eligible candidate", async () => {
    const triedUrls: string[] = [];
    const addedUrls: string[] = [];
    container.register({
      pluginId: CONFIGURED_INDEXERS,
      capability: "dev.tantalar.capability.indexer",
      invoke: async (op, payload) => {
        if (op !== "resolve-download") throw new Error(`unexpected ${op}`);
        const url = String(payload.url);
        triedUrls.push(url);
        if (url.includes("/dead-page")) {
          throw Object.assign(new Error("FixtureSite: 404 not found. Choose another release."), { statusCode: 409 });
        }
        return { url: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", publicOnly: true };
      },
    });
    container.register({
      pluginId: "dev.tantalar.plugin.torrent-native",
      capability: "dev.tantalar.capability.download-client",
      invoke: async (op, payload) => {
        if (op !== "add") throw new Error(`unexpected ${op}`);
        addedUrls.push(String(payload.sourceUrl));
        return {
          downloadId: "dl-next-1",
          itemKey: String(payload.itemKey),
          state: "queued",
          progressPercent: 0,
          sizeBytes: 2_000_000_000,
        } satisfies DownloadStatus;
      },
    });

    const pipeline = new GrabPipeline({ bus, container });
    const result = await pipeline.decide({
      itemKey: "movie-sample-2024",
      mode: "automatic",
      profile: PROFILE,
      candidates: [
        candidate({ guid: "g-dead", title: "Sample.Film.2024.1080p", kind: "torrent", downloadUrl: "https://site.example.test/dead-page", quality: "1080p" }),
        candidate({ guid: "g-good", title: "Sample.Film.2024.720p", kind: "torrent", downloadUrl: "https://site.example.test/good-page", quality: "720p" }),
      ],
    });

    expect(result.grabbed).toBe(true);
    expect(result.download?.downloadId).toBe("dl-next-1");
    expect(triedUrls).toEqual(["https://site.example.test/dead-page", "https://site.example.test/good-page"]);
    expect(addedUrls).toEqual(["magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
    expect(result.skippedDeadReleases).toHaveLength(1);
    expect(result.skippedDeadReleases?.[0]).toMatchObject({ guid: "g-dead", reason: expect.stringMatching(/404/i) });
  });

  it("skips an NZB candidate returning HTTP 404 and records decisions when all links are dead", async () => {
    container.register({
      pluginId: "dev.tantalar.plugin.usenet-native",
      capability: "dev.tantalar.capability.download-client",
      invoke: async (op, payload) => {
        if (op !== "add") throw new Error(`unexpected ${op}`);
        if (String(payload.sourceUrl).includes("/missing.nzb")) {
          throw new DownloadClientError("unavailable", "Indexer release fetch failed (HTTP 404).");
        }
        return {
          downloadId: "un-ok",
          itemKey: String(payload.itemKey),
          state: "queued",
          progressPercent: 0,
          sizeBytes: 1_500_000_000,
        } satisfies DownloadStatus;
      },
    });

    const pipeline = new GrabPipeline({ bus, container });
    const recovered = await pipeline.decide({
      itemKey: "movie-nzb-2024",
      mode: "automatic",
      profile: PROFILE,
      candidates: [
        candidate({ guid: "n-1", kind: "nzb", downloadUrl: "https://nzb.example.test/missing.nzb", quality: "1080p" }),
        candidate({ guid: "n-2", kind: "nzb", downloadUrl: "https://nzb.example.test/valid.nzb", quality: "720p" }),
      ],
    });
    expect(recovered.grabbed).toBe(true);
    expect(recovered.download?.downloadId).toBe("un-ok");
    expect(recovered.skippedDeadReleases?.map((r) => r.guid)).toEqual(["n-1"]);

    // When every candidate has a dead link, autoSearchManaged records rejected rows with clear reason.
    container.register({
      pluginId: CONFIGURED_INDEXERS,
      capability: "dev.tantalar.capability.indexer",
      invoke: async (op) => {
        if (op === "status") return { enabled: true, automatic: true };
        if (op === "search") {
          return {
            indexerId: CONFIGURED_INDEXERS,
            releases: [
              candidate({ guid: "dead-only-1", kind: "nzb", downloadUrl: "https://nzb.example.test/missing.nzb", quality: "1080p" }).release,
            ],
          };
        }
        throw new Error(`unexpected ${op}`);
      },
    });
    container.register({
      pluginId: "dev.tantalar.plugin.movies",
      capability: "dev.tantalar.capability.automation.movies",
      invoke: async (op) => {
        if (op === "get-movie") {
          return {
            movieId: "movie-all-dead",
            title: "Fixture Film",
            year: 2024,
            monitored: true,
            qualityProfile: "hd",
            languages: [],
            minimumAvailability: "released",
            externalId: "999",
            provider: "tmdb",
          };
        }
        if (op === "scan") {
          return {
            wanted: [{
              movieId: "movie-all-dead",
              title: "Fixture Film",
              year: 2024,
              qualityProfile: "hd",
              languages: [],
              externalId: "999",
              provider: "tmdb",
            }],
          };
        }
        return { ok: true };
      },
    });

    const jobs = new DownloadJobStore(db);
    const decisions = new ReleaseDecisionStore(db);
    const auto = await autoSearchManaged(container, decisions, jobs, bus, undefined, "movie", "movie-all-dead");
    expect(auto.attempts).toHaveLength(1);
    expect(auto.attempts[0]?.outcome).not.toBe("grabbed");
    expect(auto.attempts[0]?.reason).toMatch(/404|could not be downloaded/i);
    const stored = await decisions.listForItem("movie-all-dead");
    expect(stored.some((row) => row.outcome === "rejected" && row.reasons.some((reason) => /404/i.test(reason)))).toBe(true);
  });

  it("returns HTTP 404 details on manual Usenet queue add when the release URL returns 404", async () => {
    const dir = await makeTempDir("tantalar-manual-404-");
    const auth = new AuthService(db);
    const adminId = await auth.createUser("admin", "fixture-password-123", "admin");
    const session = await auth.createSession(adminId);
    container.register({
      pluginId: "dev.tantalar.plugin.usenet-native",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => {
        throw new DownloadClientError("unavailable", "Indexer release fetch failed (HTTP 404).");
      },
    });
    const app = Fastify();
    await app.register(fastifyCookie);
    registerOpsRoutes(app, {
      auth,
      db,
      supervisor: { list: () => [], get: () => undefined } as never,
      container,
      bus,
      dataDir: dir,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/queue",
        headers: {
          cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`,
          "x-csrf-token": session.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          kind: "nzb",
          title: "Missing Release",
          sourceUrl: "https://nzb.example.test/gone.nzb",
        },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: expect.stringMatching(/HTTP 404.*Not Found/i) });
    } finally {
      await app.close();
    }
  });
});

describe("show folder trailers and confirmed missing-title removal", () => {
  it("excludes show folder trailers from episode counts, Play selection, Home cards, and seriesOf", async () => {
    expect(isShowTrailerPath("Harbour Watch/Harbour.Watch-trailer.mkv")).toBe(true);
    expect(isShowTrailerPath("Harbour Watch/Trailers/Official Promo.mkv")).toBe(true);
    expect(isShowTrailerPath("Harbour Watch/Season 01/Harbour Watch S01E01-trailer.mkv")).toBe(true);
    expect(isShowTrailerPath("Harbour Watch/Season 01/Harbour Watch S01E01 The Trailer.mkv")).toBe(false);
    expect(isShowTrailerPath("Harbour Watch/Harbour Watch Behind the scenes.mkv")).toBe(false);

    const items = [
      { fileId: "ep1", itemKey: "series-harbour:S01E01", kind: "series", title: "Harbour Watch", libraryId: "tv", watched: true },
      { fileId: "ep2", itemKey: "series-harbour:S01E02", kind: "series", title: "Harbour Watch", libraryId: "tv", watched: true },
      { fileId: "tr1", itemKey: "existing:tr1", kind: "series", title: "Harbour.Watch-trailer", libraryId: "tv", watched: false },
      { fileId: "tr2", itemKey: "existing:tr2", kind: "series", title: "Official Promo", libraryId: "tv", watched: false },
    ];
    const files = new Map([
      ["ep1", { libraryId: "tv", relativePath: "Harbour Watch/Season 01/Harbour Watch S01E01.mkv" }],
      ["ep2", { libraryId: "tv", relativePath: "Harbour Watch/Season 01/Harbour Watch S01E02.mkv" }],
      ["tr1", { libraryId: "tv", relativePath: "Harbour Watch/Harbour.Watch-trailer.mkv" }],
      ["tr2", { libraryId: "tv", relativePath: "Harbour Watch/Trailers/Official Promo.mkv" }],
    ]);

    const groups = groupSeries(items, files);
    expect(groups).toHaveLength(1);
    const row = seriesRow(groups[0]!);
    expect(row.episodeCount).toBe(2);
    expect(row.watched).toBe(true);
    expect(row.watchedCount).toBe(2);
    expect(row.fileId).toBe("ep1");

    const titles = await libraryTitles(items, async () => files);
    expect(titles).toHaveLength(1);
    const card = titleCard(titles[0]!, items[0]!);
    expect(card.episodeCount).toBe(2);
    expect(card.fileId).toBe("ep1");

    // Show page (?seriesOf=ep1) also omits trailers when real episodes exist.
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async (op: string) => {
        if (op === "browse") return { items, collections: [], continueWatching: [] };
        throw new Error(`unexpected ${op}`);
      },
      enrichItems: (async (rows: unknown[]) => rows) as never,
      seriesFiles: async () => files,
      resolvePath: () => null,
      mediaRoots: [],
    } as never);
    try {
      const res = await app.inject("/api/v1/library?seriesOf=ep1");
      expect(res.statusCode).toBe(200);
      expect((res.json() as { items: Array<{ fileId: string }> }).items.map((entry) => entry.fileId)).toEqual(["ep1", "ep2"]);
    } finally {
      await app.close();
    }
  });

  it("unmonitors and releases a monitored film when confirmed missing-title removal runs", async () => {
    const dir = await makeTempDir("tantalar-remove-missing-");
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const container = new ServiceContainer();
    container.register({
      pluginId: "dev.tantalar.plugin.movies",
      capability: "dev.tantalar.capability.automation.movies",
      invoke: async (op, payload) => {
        calls.push({ op, payload });
        if (op === "get-movie") {
          return { movieId: "movie-alpha-2024", title: "Alpha", year: 2024, monitored: true };
        }
        return { ok: true };
      },
    });
    try {
      await releaseMissingTitles(
        db,
        container,
        [{ itemKey: "movie-alpha-2024", versionId: "default", path: "/media/movies/Alpha (2024)/Alpha (2024).mkv" }],
        [],
        { unmonitor: true },
      );
      expect(calls).toContainEqual({ op: "set-monitoring", payload: { movieId: "movie-alpha-2024", monitored: false } });
      expect(calls).toContainEqual({ op: "release-acquired", payload: { movieId: "movie-alpha-2024", versionId: "default" } });
    } finally {
      await db.destroy();
    }
  });
});

describe("playback diagnostics, Jellyfin WebSocket, and serving decisions", () => {
  it("warns on slow PlaybackInfo and handles /socket and /embywebsocket without route-not-found warnings", async () => {
    const warnings: Array<{ data: Record<string, unknown>; msg: string }> = [];
    const fakeAuth = {
      authenticateToken: async (token: string) =>
        token === "valid-token"
          ? { user: { userId: "u1", username: "viewer", role: "viewer" as const }, record: { id: "tok-1", deviceId: "dev-1", deviceName: "TV", client: "Client", version: "1.0" } }
          : null,
    };
    const fakeServing = {
      resolveLibraryAccess: async () => ["lib-1"],
      invoke: async (op: string) => {
        if (op === "set-viewer") return { revision: "rev-1" };
        if (op === "browse") {
          await new Promise((r) => setTimeout(r, 30));
          return {
            items: [{
              fileId: "file-slow-1",
              itemKey: "movie-slow-1",
              kind: "movie",
              libraryId: "lib-1",
              title: "Slow Film",
              year: 2024,
              container: "mp4",
              videoCodec: "h264",
              audioCodec: "aac",
              durationMs: 120_000,
            }],
          };
        }
        if (op === "list-subtitles") return { tracks: [] };
        return {};
      },
      enrichItems: async (rows: unknown[]) => rows,
    };
    const fakeSource = {
      libraries: async () => [{ id: "lib-1", name: "Movies", rootPath: "/media/movies", kind: "movie" as const, enabled: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
      catalog: async () => [{
        fileId: "file-slow-1",
        libraryId: "lib-1",
        itemKey: "movie-slow-1",
        versionId: "default",
        path: "/media/movies/Slow Film (2024)/Slow Film (2024).mp4",
        quality: "1080p",
        method: "existing" as const,
        sourceHash: "h1",
        importedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      serving: () => fakeServing,
      probe: () => ({ durationMs: 120_000, sizeBytes: 1_000_000, streams: [{ index: 0, codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }] }),
    };

    const jfApp = await buildJellyfinServer({
      protocol: "jellyfin",
      identity: { serverId: "a".repeat(32), serverName: "Fixture", idKey: "k".repeat(32), reportedVersion: "10.9.0" },
      deviceTokens: fakeAuth as never,
      auth: {} as never,
      source: fakeSource as never,
      serving: fakeServing as never,
      log: { warn: (data, msg) => warnings.push({ data, msg }) },
      slowPlaybackInfoMs: 10,
    });
    const jfUrl = await jfApp.listen({ host: "127.0.0.1", port: 0 });
    try {
      const itemsRes = await jfApp.inject({
        method: "GET",
        url: "/Items?Recursive=true&IncludeItemTypes=Movie",
        headers: { "x-emby-token": "valid-token" },
      });
      expect(itemsRes.statusCode).toBe(200);
      const itemId = (itemsRes.json() as { Items: Array<{ Id: string }> }).Items[0]!.Id;
      const infoRes = await jfApp.inject({
        method: "POST",
        url: `/Items/${itemId}/PlaybackInfo`,
        headers: { "x-emby-token": "valid-token", "content-type": "application/json" },
        payload: {},
      });
      expect(infoRes.statusCode).toBe(200);
      expect(warnings.some((w) => /^PlaybackInfo took \d+ms$/.test(w.msg) && Number(w.data.elapsedMs) >= 10)).toBe(true);

      // Valid WebSocket connection receives ForceKeepAlive and echoes KeepAlive.
      const ws = new WebSocket(`${jfUrl.replace("http", "ws")}/socket?api_key=valid-token`);
      const messages = await new Promise<string[]>((resolvePromise, reject) => {
        const received: string[] = [];
        ws.on("error", reject);
        ws.on("message", (raw: Buffer) => {
          received.push(raw.toString());
          if (received.length === 1) ws.send(JSON.stringify({ MessageType: "KeepAlive" }));
          if (received.length === 2) { ws.close(); resolvePromise(received); }
        });
      });
      expect(JSON.parse(messages[0]!)).toEqual({ MessageType: "ForceKeepAlive", Data: 60 });
      expect(JSON.parse(messages[1]!)).toEqual({ MessageType: "KeepAlive" });

      // Invalid token closes with 4401.
      const badWs = new WebSocket(`${jfUrl.replace("http", "ws")}/socket?api_key=wrong`);
      const closeCode = await new Promise<number>((resolvePromise) => {
        badWs.on("close", (code: number) => resolvePromise(code));
      });
      expect(closeCode).toBe(4401);
      expect(warnings.some((w) => w.msg.includes("route not found"))).toBe(false);
    } finally {
      await jfApp.close();
    }

    // Emby listener also accepts /embywebsocket cleanly.
    const embyWarnings: string[] = [];
    const embyApp = await buildJellyfinServer({
      protocol: "emby",
      identity: { serverId: "b".repeat(32), serverName: "FixtureEmby", idKey: "k".repeat(32), reportedVersion: "4.8.0" },
      deviceTokens: fakeAuth as never,
      auth: {} as never,
      source: fakeSource as never,
      serving: fakeServing as never,
      log: { warn: (_data, msg) => embyWarnings.push(msg) },
    });
    const embyUrl = await embyApp.listen({ host: "127.0.0.1", port: 0 });
    try {
      const ws = new WebSocket(`${embyUrl.replace("http", "ws")}/embywebsocket?api_key=valid-token`);
      const first = await new Promise<string>((resolvePromise, reject) => {
        ws.on("error", reject);
        ws.on("message", (raw: Buffer) => { ws.close(); resolvePromise(raw.toString()); });
      });
      expect(JSON.parse(first)).toEqual({ MessageType: "ForceKeepAlive", Data: 60 });
      expect(embyWarnings.some((m) => m.includes("route not found"))).toBe(false);
    } finally {
      await embyApp.close();
    }
  });

  it("explains 720p remote bitrate ceiling and software HDR height cap, omits misleading qualities, and remuxes HEVC/AV1 in preview-decision", async () => {
    // 1. Remote 720p transcode bitrate ceiling explanation (4,000 kbps vs 8,000 kbps remote ceiling).
    const remotePlan = planTranscode({
      entry: { videoCodec: "mpeg2video", width: 1920, height: 1080, bitrateKbps: 12_000, durationMs: 3_600_000 },
      audioCodec: "ac3",
      preferences: {},
      policy: POLICY,
      network: "remote",
      hardwareEncoders: [],
    });
    expect(remotePlan.maxHeight).toBe(720);
    expect(remotePlan.maxBitrateKbps).toBe(4_000);
    expect(remotePlan.bitrateLimitReason).toMatch(/4,000 kbps.*720p remote resolution limit.*8,000 kbps/i);

    // 2. Software HDR 2160p tone-mapping height cap explanation.
    const hdrPlan = planTranscode({
      entry: { videoCodec: "hevc", videoPixelFormat: "yuv420p10le", hdr: true, hdrKind: "hdr10", width: 3840, height: 2160, bitrateKbps: 20_000, durationMs: 3_600_000 },
      audioCodec: "ac3",
      preferences: { height: 2160 },
      policy: POLICY,
      network: "local",
      hardwareEncoders: [],
      toneMap: true,
    });
    expect(hdrPlan.maxHeight).toBe(720);
    expect(hdrPlan.heightLimitReason).toMatch(/720p.*HDR-to-SDR software transcoding/i);

    // 3. Real serving plugin mounted via Supervisor for preview-decision, negotiate, and revision invalidation.
    const dir = await makeTempDir("tantalar-serving-preview-");
    const mediaDir = join(dir, "media");
    await mkdir(mediaDir, { recursive: true });
    await writeFile(join(mediaDir, "hdr4k.mkv"), Buffer.alloc(64));
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    const bus = new EventBus(db);
    const container = new ServiceContainer();
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.event.emit", invoke: async () => ({ ok: true }) });
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.log", invoke: async () => ({ ok: true }) });
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.storage", invoke: async () => ({ found: false }) });
    const scheduler = new Scheduler(db, bus);
    const supervisor = new Supervisor({
      db,
      bus,
      container,
      scheduler,
      restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 3 },
      resolveEntry: () => ({
        command: process.execPath,
        args: [resolve("plugins/serving/dist/plugin.js")],
        env: {},
      }),
      pluginConfig: {
        "dev.tantalar.plugin.serving": {
          segmentsDir: join(dir, "hls"),
          ffmpegCommand: process.execPath,
          ffmpegArgs: ["-e", "setInterval(() => {}, 1000)"],
        },
      },
    });
    await supervisor.mount({
      id: "dev.tantalar.plugin.serving",
      version: "0.1.0",
      protocolVersion: 1,
      provides: ["dev.tantalar.capability.serving"],
      requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log", "dev.tantalar.capability.storage"],
      subscriptions: [],
      entry: { command: "node " + resolve("plugins/serving/dist/plugin.js") },
    });
    const serving = container.resolve("dev.tantalar.capability.serving");
    const call = (op: string, payload: Record<string, unknown>) =>
      serving.invoke(op, payload) as Promise<Record<string, unknown>>;
    try {
      await call("configure", { hardwareEncoders: [], gpuPictures: [], toneMap: true });
      await call("set-playback-policy", POLICY as unknown as Record<string, unknown>);
      await call("register-entry", {
        fileId: "hevc-sdr",
        itemKey: "movie-hevc",
        kind: "movie",
        libraryId: "lib-1",
        title: "HEVC Clip",
        container: "mkv",
        videoCodec: "hevc",
        videoPixelFormat: "yuv420p10le",
        audioCodec: "aac",
        width: 1920,
        height: 1080,
        bitrateKbps: 5_000,
        durationMs: 3_600_000,
      });
      await call("register-entry", {
        fileId: "av1-sdr",
        itemKey: "movie-av1",
        kind: "movie",
        libraryId: "lib-1",
        title: "AV1 Clip",
        container: "mkv",
        videoCodec: "av1",
        videoPixelFormat: "yuv420p",
        audioCodec: "aac",
        width: 1920,
        height: 1080,
        bitrateKbps: 4_500,
        durationMs: 3_600_000,
      });
      await call("register-entry", {
        fileId: "hdr-4k",
        itemKey: "movie-hdr4k",
        kind: "movie",
        libraryId: "lib-1",
        title: "HDR 4K Clip",
        container: "mkv",
        videoCodec: "hevc",
        videoPixelFormat: "yuv420p10le",
        hdr: true,
        hdrKind: "hdr10",
        audioCodec: "ac3",
        width: 3840,
        height: 2160,
        bitrateKbps: 18_000,
        durationMs: 3_600_000,
      });
      await call("set-viewer", { userId: "u1", libraries: ["lib-1"] });

      // Preview HEVC & AV1 on a capable browser without explicit hlsHevcFormats/hlsAv1Formats.
      const hevcPreview = await call("preview-decision", {
        fileId: "hevc-sdr",
        network: "local",
        capabilities: { canPlayContainers: ["mp4"], canPlayVideo: ["h264", "hevc"], canPlayAudio: ["aac"] },
      });
      expect(hevcPreview.video).toBe("hevc remux");
      expect(hevcPreview.videoEncoder).toBe("copy");

      const av1Preview = await call("preview-decision", {
        fileId: "av1-sdr",
        network: "local",
        capabilities: { canPlayContainers: ["mp4"], canPlayVideo: ["h264", "av1"], canPlayAudio: ["aac"] },
      });
      expect(av1Preview.video).toBe("av1 remux");
      expect(av1Preview.videoEncoder).toBe("copy");

      // Remote 720p preview-decision explains the 4,000 kbps limit vs 8,000 kbps remote ceiling.
      const remotePreview = await call("preview-decision", {
        fileId: "hdr-4k",
        network: "remote",
        capabilities: { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"] },
      });
      expect(remotePreview.maxBitrateKbps).toBe(4_000);
      expect(String(remotePreview.reason)).toMatch(/4,000 kbps.*720p remote resolution limit.*8,000 kbps/i);

      // Software HDR 4K negotiate omits misleading 2160p/1080p quality choices and explains the 720p cap.
      const negotiated = await call("negotiate", {
        userId: "u1",
        fileId: "hdr-4k",
        inputPath: join(mediaDir, "hdr4k.mkv"),
        network: "local",
        capabilities: { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"], preferredQuality: "2160p" },
      }) as { decision: { sessionId: string; qualities?: string[]; maxHeight?: number; heightLimitReason?: string; reason: string } };
      expect(negotiated.decision.maxHeight).toBe(720);
      expect(negotiated.decision.qualities).toEqual(["1280x720"]);
      expect(negotiated.decision.heightLimitReason).toMatch(/720p.*HDR-to-SDR software transcoding/i);
      expect(negotiated.decision.reason).toMatch(/720p.*HDR-to-SDR software transcoding/i);
      await call("close-session", { sessionId: negotiated.decision.sessionId, reason: "test_done" });

      // Watch completion advances viewer revision immediately; mid-playback ticks do not.
      const rev0 = (await call("set-viewer", { userId: "u1", libraries: ["lib-1"] })).revision;
      await call("set-resume", { userId: "u1", fileId: "hevc-sdr", positionMs: 30_000, durationMs: 3_600_000 });
      const revMid = (await call("set-viewer", { userId: "u1", libraries: ["lib-1"] })).revision;
      expect(revMid).toBe(rev0);
      await call("set-resume", { userId: "u1", fileId: "hevc-sdr", positionMs: 3_550_000, durationMs: 3_600_000 });
      const revDone = (await call("set-viewer", { userId: "u1", libraries: ["lib-1"] })).revision;
      expect(revDone).not.toBe(rev0);
    } finally {
      await supervisor.unmount("dev.tantalar.plugin.serving").catch(() => undefined);
      await db.destroy();
    }
  }, 30_000);
});

describe("flow external downloaders, plugin disable impact, MCP probe audit, and activity history", () => {
  it("pauses and resumes qBittorrent and SABnzbd jobs, and fails clearly when a client is missing", async () => {
    const dir = await makeTempDir("tantalar-flow-ext-");
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const container = new ServiceContainer();
    const qbCalls: string[] = [];
    const sabCalls: string[] = [];
    container.register({
      pluginId: "dev.tantalar.plugin.qbittorrent",
      capability: "dev.tantalar.capability.download-client",
      invoke: async (op, payload) => {
        qbCalls.push(`${op}:${payload.downloadId}`);
        return { downloadId: String(payload.downloadId), state: op === "pause" ? "paused" : "downloading", progressPercent: 50, sizeBytes: 100 };
      },
    });
    container.register({
      pluginId: "dev.tantalar.plugin.sabnzbd",
      capability: "dev.tantalar.capability.download-client",
      invoke: async (op, payload) => {
        sabCalls.push(`${op}:${payload.downloadId}`);
        return { downloadId: String(payload.downloadId), state: op === "pause" ? "paused" : "downloading", progressPercent: 50, sizeBytes: 100 };
      },
    });
    try {
      const qb = (await jobs.create({
        itemKey: "movie-qb",
        title: "QB Film",
        source: "torrent",
        providerPluginId: "dev.tantalar.plugin.qbittorrent",
        providerJobId: "qb-1",
        sourceRef: `sha256:${createHash("sha256").update("qb").digest("hex")}`,
      })).record;
      await jobs.updateProgress(qb.jobId, { state: "downloading", progressPercent: 20 });
      const sab = (await jobs.create({
        itemKey: "movie-sab",
        title: "SAB Film",
        source: "usenet",
        providerPluginId: "dev.tantalar.plugin.sabnzbd",
        providerJobId: "sab-1",
        sourceRef: `sha256:${createHash("sha256").update("sab").digest("hex")}`,
      })).record;
      await jobs.updateProgress(sab.jobId, { state: "downloading", progressPercent: 40 });

      const actions = createCoreFlowActions({ db, container, library: { rescan: async () => ({}) } as never, downloadJobs: jobs });
      const fctx = { signal: new AbortController().signal } as FlowActionContext;

      const paused = await actions.downloads({ operation: "pause", clients: "all" }, fctx);
      expect(paused).toMatchObject({ changed: 2, failed: 0 });
      expect(qbCalls).toEqual(["pause:qb-1"]);
      expect(sabCalls).toEqual(["pause:sab-1"]);

      const resumed = await actions.downloads({ operation: "resume", clients: "all" }, fctx);
      expect(resumed).toMatchObject({ changed: 2, failed: 0 });
      expect(qbCalls).toEqual(["pause:qb-1", "resume:qb-1"]);
      expect(sabCalls).toEqual(["pause:sab-1", "resume:sab-1"]);

      // If no matching client is running while active jobs exist, throw instead of silently reporting Ran.
      const emptyContainer = new ServiceContainer();
      const emptyActions = createCoreFlowActions({ db, container: emptyContainer, library: { rescan: async () => ({}) } as never, downloadJobs: jobs });
      await expect(emptyActions.downloads({ operation: "pause", clients: "all" }, fctx)).rejects.toThrow(/no matching download client is running/i);
    } finally {
      await db.destroy();
    }
  });

  it("reports concrete core effects when disabling sole built-in providers", () => {
    const tmdb = describePluginDisableImpact(["dev.tantalar.capability.metadata-provider"], []);
    expect(tmdb.coreEffects).toEqual([expect.stringMatching(/metadata search, artwork lookup/i)]);
    expect(tmdb.serviceImpact).toMatch(/metadata search/i);

    const serving = describePluginDisableImpact(["dev.tantalar.capability.serving"], ["org.example.dep"]);
    expect(serving.coreEffects).toEqual([expect.stringMatching(/media playback, transcoding/i)]);
    expect(serving.serviceImpact).toMatch(/media playback.*org\.example\.dep/i);
  });

  it("suppresses MCP audit events only for valid internal self-test probes of initialize/ping/tools/list", async () => {
    const audits: Array<{ toolOrResourceName: string; outcome: string }> = [];
    const probeToken = "a".repeat(64);
    const coreServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", ready: true }));
    });
    await new Promise<void>((resolvePromise) => coreServer.listen(0, "127.0.0.1", () => resolvePromise()));
    const coreAddr = coreServer.address();
    const corePort = typeof coreAddr === "object" && coreAddr ? coreAddr.port : 0;
    const handler = createMcpHttpHandler({
      config: {
        transport: "http",
        host: "127.0.0.1",
        port: 0,
        coreBaseUrl: `http://127.0.0.1:${corePort}`,
        limits: { rateLimitPerMinute: 120, timeoutMs: 5_000, maxResultBytes: 1_048_576 },
      },
      probeToken,
      introspect: async (key) =>
        key === "test-key"
          ? { valid: true, identity: "key:k1", scopes: ["system.read"] }
          : { valid: false, identity: "anon", scopes: [] },
      audit: async (fields) => {
        audits.push({ toolOrResourceName: fields.toolOrResourceName, outcome: fields.outcome });
      },
    });
    const server = createServer(handler);
    await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const endpoint = `http://127.0.0.1:${port}/mcp`;
    try {
      const post = (method: string, extraHeaders: Record<string, string> = {}) =>
        fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", "x-tantalar-key": "test-key", ...extraHeaders },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: method === "tools/call" ? { name: "system_status", arguments: {} } : {} }),
        });

      // Valid probe token on initialize/ping/tools/list emits 0 MCP call audit events.
      for (const method of ["initialize", "ping", "tools/list"]) {
        const res = await post(method, { "x-tantalar-mcp-probe": probeToken });
        expect(res.status).toBe(200);
      }
      expect(audits).toHaveLength(0);

      // Forged probe token still audits normally.
      const forged = await post("ping", { "x-tantalar-mcp-probe": "b".repeat(64) });
      expect(forged.status).toBe(200);
      expect(audits).toHaveLength(1);

      // tools/call ALWAYS audits even with a valid probe token.
      const toolCall = await post("tools/call", { "x-tantalar-mcp-probe": probeToken });
      expect(toolCall.status).toBe(200);
      expect(audits).toHaveLength(2);
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => coreServer.close(() => resolvePromise()));
    }
  });

  it("disambiguates renamed accounts and recycled usernames in activity audit history", async () => {
    const dir = await makeTempDir("tantalar-actor-history-");
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    const now = Date.parse("2026-12-30T12:00:00.000Z");
    try {
      await db.insertInto("users").values([
        { id: "user-000111", username: "jordan", passwordHash: "x", role: "admin", active: 1, createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "user-000222", username: "alex", passwordHash: "x", role: "viewer", active: 1, createdAt: "2026-06-01T00:00:00.000Z" },
      ]).execute();
      await db.insertInto("audit_log").values([
        {
          id: "00000000-0000-7000-8000-000000000001",
          actorUserId: "user-000111",
          actorUsername: "alex",
          action: "user.role.changed",
          targetType: "user",
          targetId: "user-000222",
          detail: "{}",
          occurredAt: new Date(now - 3_000).toISOString(),
        },
        {
          id: "00000000-0000-7000-8000-000000000002",
          actorUserId: "user-000999",
          actorUsername: "alex",
          action: "user.login",
          targetType: "user",
          targetId: "user-000999",
          detail: "{}",
          occurredAt: new Date(now - 2_000).toISOString(),
        },
        {
          id: "00000000-0000-7000-8000-000000000003",
          actorUserId: "user-000222",
          actorUsername: "alex",
          action: "user.login",
          targetType: "user",
          targetId: "user-000222",
          detail: "{}",
          occurredAt: new Date(now - 1_000).toISOString(),
        },
      ]).execute();

      const page = await readActivity(db, { audit: "1", minutes: "60" }, now);
      const byId = new Map(page.entries.map((entry) => [entry.id, entry]));

      const renamed = byId.get("audit:00000000-0000-7000-8000-000000000001")!;
      expect(renamed.actor).toBe("alex (now jordan, #000111)");
      expect(renamed.detail).toMatchObject({ actorUserId: "user-000111", actorCurrentUsername: "jordan" });

      const former = byId.get("audit:00000000-0000-7000-8000-000000000002")!;
      expect(former.actor).toBe("alex (former account #000999)");
      expect(former.detail).toMatchObject({ actorUserId: "user-000999" });

      const current = byId.get("audit:00000000-0000-7000-8000-000000000003")!;
      expect(current.actor).toBe("alex");
      expect(current.detail).toMatchObject({ actorUserId: "user-000222" });
    } finally {
      await db.destroy();
    }
  });
});
