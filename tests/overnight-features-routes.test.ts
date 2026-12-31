/**
 * End-to-end server route and integration tests for Film Lists, Media Segments
 * (including Jellyfin /MediaSegments/:itemId), and Seek Previews.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import {
  DEFAULT_SEEK_PREVIEW_CONFIG,
  FILM_LIST_SOURCE_KINDS,
  MEDIA_SEGMENT_KINDS,
  SEEK_PREVIEW_STATUSES,
} from "@tantalar/contracts";
import { migrate, openDatabase, PluginDocumentStore } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { AuthService } from "../apps/server/src/auth.js";
import { registerOpsRoutes } from "../apps/server/src/ops-routes.js";
import { registerServingRoutes } from "../apps/server/src/serving.js";
import { buildJellyfinServer } from "../apps/server/src/jellyfin/server.js";
import { FilmListService, resolveSourceRequest } from "../apps/server/src/film-lists.js";
import { MediaSegmentStore } from "../apps/server/src/media-segments.js";
import { SeekPreviewService, spriteFileName } from "../apps/server/src/seek-previews.js";
import { boot } from "../apps/server/src/kernel.js";

const serverRequire = createRequire(new URL("../apps/server/package.json", import.meta.url));
const Fastify = serverRequire("fastify");
const fastifyCookie = serverRequire("@fastify/cookie");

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

describe("contracts re-exports and core engine hardening", () => {
  it("re-exports film list, media segment, and seek preview contracts and accepts apex imdb.com", () => {
    expect(FILM_LIST_SOURCE_KINDS).toEqual(["imdb", "trakt", "rss"]);
    expect(MEDIA_SEGMENT_KINDS).toEqual(["intro", "recap", "credits"]);
    expect(SEEK_PREVIEW_STATUSES).toEqual(["ready", "generating", "unavailable"]);
    expect(DEFAULT_SEEK_PREVIEW_CONFIG.tileWidth).toBe(160);

    const apex = resolveSourceRequest({ kind: "imdb", url: "https://imdb.com/list/ls012345678/" });
    expect(apex.url).toBe("https://imdb.com/list/ls012345678/");
    const www = resolveSourceRequest({ kind: "imdb", url: "https://www.imdb.com/list/ls012345678/" });
    expect(www.url).toBe("https://www.imdb.com/list/ls012345678/");
  });

  it("keeps shared single-flight seek preview generation running even if one caller signal aborts", async () => {
    const dir = await makeTempDir("tantalar-seek-shared-");
    const mediaPath = join(dir, "sample.mkv");
    await writeFile(mediaPath, Buffer.alloc(64));
    let runnerCalls = 0;
    let releaseRunner!: () => void;
    const service = new SeekPreviewService({
      cacheDir: join(dir, "cache"),
      ffmpegRunner: async ({ outputDir, signal }) => {
        runnerCalls += 1;
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          releaseRunner = async () => {
            await writeFile(join(outputDir, spriteFileName(0)), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
            resolve();
          };
        });
      },
    });
    try {
      const callerAbort = new AbortController();
      const first = service.ensureGenerated({
        mediaItemId: "item-shared-1",
        filePath: mediaPath,
        durationSeconds: 120,
        signal: callerAbort.signal,
      });
      await new Promise((r) => setTimeout(r, 10));
      callerAbort.abort();
      releaseRunner();
      const manifest = await first;
      expect(manifest.status).toBe("ready");
      expect(runnerCalls).toBe(1);
    } finally {
      service.shutdown();
    }
  });
});

describe("Film Lists admin REST routes", () => {
  it("supports CRUD, preview, run, review approve/dismiss, and enforces admin auth", async () => {
    const dir = await makeTempDir("tantalar-film-lists-routes-");
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    const auth = new AuthService(db);
    const adminId = await auth.createUser("admin", "fixture-admin-password", "admin");
    const viewerId = await auth.createUser("viewer", "fixture-viewer-password", "viewer");
    const adminSession = await auth.createSession(adminId);
    const viewerSession = await auth.createSession(viewerId);
    const bus = new EventBus(db);
    const container = new ServiceContainer();
    const addedMovies: Array<{ title: string; year: number | null; qualityProfileId: string | null }> = [];

    const rssBody = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Fixture Picks</title>
        <item><title>Harbour Lantern (2024) - 8.2/10</title><link>https://www.imdb.com/title/tt8100001/</link><description>Runtime 112 min, 15,000 votes</description></item>
        <item><title>Copper Horizon (2025) - 7.9/10</title><link>https://www.imdb.com/title/tt8100002/</link><description>Runtime 104 min, 8,000 votes</description></item>
      </channel></rss>`;

    const filmLists = new FilmListService({
      store: new PluginDocumentStore(db),
      catalog: { isInLibrary: () => false, isManaged: () => false },
      addManagedMovie: async ({ candidate, qualityProfileId }) => {
        addedMovies.push({ title: candidate.title, year: candidate.year, qualityProfileId });
        return { id: `movie-${addedMovies.length}` };
      },
      fetcher: async (req) => ({ status: 200, url: req.url, body: rssBody, contentType: "application/rss+xml" }),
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
      filmLists,
    });

    const adminHeaders = {
      cookie: `tantalar_session=${adminSession.token}; tantalar_csrf=${adminSession.csrfToken}`,
      "x-csrf-token": adminSession.csrfToken,
      "content-type": "application/json",
    };
    const viewerHeaders = {
      cookie: `tantalar_session=${viewerSession.token}; tantalar_csrf=${viewerSession.csrfToken}`,
      "x-csrf-token": viewerSession.csrfToken,
      "content-type": "application/json",
    };

    try {
      // Auth checks.
      expect((await app.inject({ method: "GET", url: "/api/v1/film-lists" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/api/v1/film-lists", headers: viewerHeaders })).statusCode).toBe(403);

      // Preview without mutating anything.
      const previewRes = await app.inject({
        method: "POST",
        url: "/api/v1/film-lists/preview",
        headers: adminHeaders,
        payload: {
          source: { kind: "rss", url: "https://feeds.example.test/picks.xml" },
          filters: { minRating: 8.0 },
        },
      });
      expect(previewRes.statusCode).toBe(200);
      expect(previewRes.json().preview.matched).toHaveLength(1);
      expect(previewRes.json().preview.filtered).toHaveLength(1);

      // Create list in review mode.
      const createRes = await app.inject({
        method: "POST",
        url: "/api/v1/film-lists",
        headers: adminHeaders,
        payload: {
          name: "Evening Picks",
          mode: "review",
          source: { kind: "rss", url: "https://feeds.example.test/picks.xml" },
          qualityProfileId: "uhd",
        },
      });
      expect(createRes.statusCode).toBe(201);
      const listId = createRes.json().list.id as string;

      // Update list.
      const updateRes = await app.inject({
        method: "PUT",
        url: `/api/v1/film-lists/${listId}`,
        headers: adminHeaders,
        payload: { name: "Weekend Picks" },
      });
      expect(updateRes.statusCode).toBe(200);
      expect(updateRes.json().list.name).toBe("Weekend Picks");

      // Run list -> populates review queue.
      const runRes = await app.inject({
        method: "POST",
        url: `/api/v1/film-lists/${listId}/run`,
        headers: adminHeaders,
        payload: {},
      });
      expect(runRes.statusCode).toBe(200);
      expect(runRes.json().run).toMatchObject({ status: "ok", queuedCount: 2, addedCount: 0 });

      // List state returns lists, reviewQueue, and runs.
      const stateRes = await app.inject({ method: "GET", url: "/api/v1/film-lists", headers: adminHeaders });
      expect(stateRes.statusCode).toBe(200);
      const state = stateRes.json() as { lists: unknown[]; reviewQueue: Array<{ id: string; candidate: { title: string } }>; runs: unknown[] };
      expect(state.lists).toHaveLength(1);
      expect(state.reviewQueue).toHaveLength(2);
      expect(state.runs).toHaveLength(1);

      // Approve first item -> calls addManagedMovie.
      const approveRes = await app.inject({
        method: "POST",
        url: `/api/v1/film-lists/review/${state.reviewQueue[0]!.id}/approve`,
        headers: adminHeaders,
        payload: {},
      });
      expect(approveRes.statusCode).toBe(200);
      expect(approveRes.json().item).toMatchObject({ status: "approved", managedMovieId: "movie-1" });
      expect(addedMovies).toHaveLength(1);
      expect(addedMovies[0]!.qualityProfileId).toBe("uhd");

      // Dismiss second item.
      const dismissRes = await app.inject({
        method: "POST",
        url: `/api/v1/film-lists/review/${state.reviewQueue[1]!.id}/dismiss`,
        headers: adminHeaders,
        payload: {},
      });
      expect(dismissRes.statusCode).toBe(200);
      expect(dismissRes.json().item.status).toBe("dismissed");

      // Delete list, then confirm 404.
      const deleteHeaders = {
        cookie: adminHeaders.cookie,
        "x-csrf-token": adminHeaders["x-csrf-token"],
      };
      expect((await app.inject({ method: "DELETE", url: `/api/v1/film-lists/${listId}`, headers: deleteHeaders })).statusCode).toBe(200);
      expect((await app.inject({ method: "DELETE", url: `/api/v1/film-lists/${listId}`, headers: deleteHeaders })).statusCode).toBe(404);
    } finally {
      await app.close();
      await db.destroy();
    }
  });
});

describe("Media Segments routes and Jellyfin /MediaSegments/:itemId", () => {
  it("serves cached/probed segments, runs admin season analysis, and formats Jellyfin MediaSegments ticks", async () => {
    const dir = await makeTempDir("tantalar-segments-routes-");
    const mediaDir = join(dir, "media");
    await mkdir(mediaDir, { recursive: true });
    const ep1Path = join(mediaDir, "Show S01E01.mkv");
    const ep2Path = join(mediaDir, "Show S01E02.mkv");
    await writeFile(ep1Path, Buffer.alloc(1024));
    await writeFile(ep2Path, Buffer.alloc(2048));

    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);

    let chapterProbeCalls = 0;
    const mediaSegments = new MediaSegmentStore(db, {
      probeChapters: async (filePath) => {
        chapterProbeCalls += 1;
        return {
          durationSec: 1800,
          chapters: [
            { title: "Previously On", startSec: 0, endSec: 25 },
            { title: "Opening Credits", startSec: 25, endSec: 85 },
            { title: "End Credits", startSec: filePath.endsWith("E01.mkv") ? 1710 : 1720, endSec: 1800 },
          ],
        };
      },
    });

    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async (req: any, reply: any) => {
        const role = req.headers?.["x-test-role"];
        if (!role) { void reply.code(401).send({ error: "unauthorized" }); return null; }
        return { kind: "session", scopes: [], userId: role === "admin" ? "u-admin" : "u-viewer", role };
      },
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "authorize") {
          if (payload.fileId === "ep-hidden") throw Object.assign(new Error("forbidden"), { code: "forbidden" });
          return { allowed: true };
        }
        return {};
      },
      resolvePath: (fileId: string) => fileId === "ep-1" ? ep1Path : fileId === "ep-2" ? ep2Path : null,
      resolveSeasonEpisodes: async () => [
        { fileId: "ep-1", filePath: ep1Path, durationSec: 1800 },
        { fileId: "ep-2", filePath: ep2Path, durationSec: 1800 },
      ],
      mediaRoots: [mediaDir],
      mediaSegments,
    });

    try {
      // Unauthenticated and unauthorized checks.
      expect((await app.inject({ method: "GET", url: "/api/v1/media/ep-1/segments" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/api/v1/media/ep-hidden/segments", headers: { "x-test-role": "viewer" } })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/api/v1/media/ep-1/segments/analyze", headers: { "x-test-role": "viewer" } })).statusCode).toBe(403);

      // Cache-only GET never triggers disk probe.
      const coldRes = await app.inject({ method: "GET", url: "/api/v1/media/ep-1/segments", headers: { "x-test-role": "viewer" } });
      expect(coldRes.statusCode).toBe(200);
      expect(coldRes.json().segments).toEqual([]);
      expect(chapterProbeCalls).toBe(0);

      // Active player ?probe=1 runs fast chapter probe and caches result.
      const probeRes = await app.inject({ method: "GET", url: "/api/v1/media/ep-1/segments?probe=1", headers: { "x-test-role": "viewer" } });
      expect(probeRes.statusCode).toBe(200);
      expect(probeRes.json().segments).toMatchObject([
        { kind: "recap", startSec: 0, endSec: 25, source: "chapter" },
        { kind: "intro", startSec: 25, endSec: 85, source: "chapter" },
        { kind: "credits", startSec: 1710, endSec: 1800, source: "chapter" },
      ]);
      expect(chapterProbeCalls).toBe(1);

      // Cached GET returns segments with 0 additional probes.
      const warmRes = await app.inject({ method: "GET", url: "/api/v1/media/ep-1/segments", headers: { "x-test-role": "viewer" } });
      expect(warmRes.statusCode).toBe(200);
      expect(warmRes.json().segments).toHaveLength(3);
      expect(chapterProbeCalls).toBe(1);

      // Admin POST analyze analyzes the full season (ep-1 cached, ep-2 probed).
      const analyzeRes = await app.inject({
        method: "POST",
        url: "/api/v1/media/ep-1/segments/analyze",
        headers: { "x-test-role": "admin", "content-type": "application/json" },
        payload: {},
      });
      expect(analyzeRes.statusCode).toBe(200);
      expect(analyzeRes.json().analyzedCount).toBe(2);
      expect(chapterProbeCalls).toBe(2);

      // Jellyfin GET /MediaSegments/:itemId returns ticks in 100ns units and maps Outro.
      const fakeServing = {
        resolveLibraryAccess: async () => ["lib-tv"],
        invoke: async (op: string) => {
          if (op === "set-viewer") return { revision: "r1" };
          if (op === "browse") {
            return {
              items: [{
                fileId: "ep-1",
                itemKey: "series-show:S01E01",
                kind: "series",
                libraryId: "lib-tv",
                title: "Show",
                container: "mkv",
                videoCodec: "h264",
                audioCodec: "aac",
                durationMs: 1_800_000,
              }],
            };
          }
          return {};
        },
        enrichItems: async (rows: unknown[]) => rows,
      };
      const jfApp = await buildJellyfinServer({
        protocol: "jellyfin",
        settings: { serverName: "Fixture", reportedVersion: "10.10.0" },
        identity: { serverId: "a".repeat(32), serverName: "Fixture", idKey: "k".repeat(32), reportedVersion: "10.10.0" },
        deviceTokens: {
          authenticateToken: async (token: string) =>
            token === "jf-tok"
              ? { user: { userId: "u-viewer", username: "viewer", role: "viewer" as const }, record: { id: "d1", deviceId: "d1", deviceName: "TV", client: "Jellyfin", version: "1.0" } }
              : null,
        } as never,
        source: {
          libraries: async () => [{ id: "lib-tv", name: "TV", rootPath: mediaDir, kind: "series" as const, enabled: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
          catalog: async () => [{
            fileId: "ep-1",
            libraryId: "lib-tv",
            itemKey: "series-show:S01E01",
            versionId: "default",
            path: ep1Path,
            quality: "1080p",
            method: "existing" as const,
            sourceHash: "h1",
            importedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }],
          serving: () => fakeServing,
          probe: () => ({ durationMs: 1_800_000, sizeBytes: 1024, streams: [] }),
        },
        mediaSegments,
      });
      try {
        expect((await jfApp.inject({ method: "GET", url: "/MediaSegments/00000000000000000000000000000000" })).statusCode).toBe(401);
        const listRes = await jfApp.inject({
          method: "GET",
          url: "/Items?Recursive=true&IncludeItemTypes=Episode",
          headers: { "x-emby-token": "jf-tok" },
        });
        const epItemId = (listRes.json() as { Items: Array<{ Id: string }> }).Items[0]!.Id;

        const segRes = await jfApp.inject({
          method: "GET",
          url: `/MediaSegments/${epItemId}`,
          headers: { "x-emby-token": "jf-tok" },
        });
        expect(segRes.statusCode).toBe(200);
        expect(segRes.json()).toEqual({
          Items: [
            { Id: `${epItemId}-recap-0`, ItemId: epItemId, Type: "Recap", StartTicks: 0, EndTicks: 250_000_000 },
            { Id: `${epItemId}-intro-1`, ItemId: epItemId, Type: "Intro", StartTicks: 250_000_000, EndTicks: 850_000_000 },
            { Id: `${epItemId}-credits-2`, ItemId: epItemId, Type: "Outro", StartTicks: 17_100_000_000, EndTicks: 18_000_000_000 },
          ],
          TotalRecordCount: 3,
          StartIndex: 0,
        });

        // Filtered by includeSegmentTypes.
        const introOnly = await jfApp.inject({
          method: "GET",
          url: `/MediaSegments/${epItemId}?includeSegmentTypes=Intro`,
          headers: { "x-emby-token": "jf-tok" },
        });
        expect(introOnly.json().Items).toHaveLength(1);
        expect(introOnly.json().Items[0].Type).toBe("Intro");
      } finally {
        await jfApp.close();
      }
    } finally {
      await app.close();
      await db.destroy();
    }
  });
});

describe("Seek Previews REST routes", () => {
  it("stays idle until ?prepare=1, serves VTT and JPEG sprites, and rejects invalid/unauthorized requests", async () => {
    const dir = await makeTempDir("tantalar-seek-routes-");
    const mediaDir = join(dir, "media");
    await mkdir(mediaDir, { recursive: true });
    const filmPath = join(mediaDir, "Harbour.mkv");
    await writeFile(filmPath, Buffer.alloc(512));

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    let ffmpegCalls = 0;
    const seekPreviews = new SeekPreviewService({
      cacheDir: join(dir, "cache"),
      ffmpegRunner: async ({ outputDir }) => {
        ffmpegCalls += 1;
        await writeFile(join(outputDir, spriteFileName(0)), fakeJpeg);
      },
    });

    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async (req: any, reply: any) => {
        const user = req.headers?.["x-test-user"];
        if (!user) { void reply.code(401).send({ error: "unauthorized" }); return null; }
        return { kind: "session", scopes: [], userId: String(user), role: "viewer" };
      },
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "authorize") {
          if (payload.userId === "blocked") throw Object.assign(new Error("forbidden"), { code: "forbidden" });
          return { allowed: true };
        }
        return {};
      },
      resolvePath: (fileId: string) => fileId === "existing:film-1" ? filmPath : null,
      probeDetail: () => ({ durationMs: 90_000, sizeBytes: 512, streams: [] }),
      mediaRoots: [mediaDir],
      seekPreviews,
    });

    try {
      // Auth checks.
      expect((await app.inject({ method: "GET", url: "/api/v1/media/existing:film-1/seek-previews" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/api/v1/media/existing:film-1/seek-previews", headers: { "x-test-user": "blocked" } })).statusCode).toBe(403);

      // Without ?prepare=1: stays idle and never runs FFmpeg.
      const idleRes = await app.inject({
        method: "GET",
        url: "/api/v1/media/existing:film-1/seek-previews",
        headers: { "x-test-user": "viewer" },
      });
      expect(idleRes.statusCode).toBe(200);
      expect(idleRes.json()).toEqual({ status: "idle", mediaItemId: "existing:film-1", manifest: null });
      expect(ffmpegCalls).toBe(0);

      // With ?prepare=1: starts background single-flight generation.
      const prepRes = await app.inject({
        method: "GET",
        url: "/api/v1/media/existing:film-1/seek-previews?prepare=1",
        headers: { "x-test-user": "viewer" },
      });
      expect(prepRes.statusCode).toBe(200);
      expect(["generating", "ready"]).toContain(prepRes.json().status);

      // Wait briefly for the mock FFmpeg runner to write sprite-0000.jpg and manifest.
      let readyBody: Record<string, unknown> = {};
      for (let i = 0; i < 30; i += 1) {
        const check = await app.inject({
          method: "GET",
          url: "/api/v1/media/existing:film-1/seek-previews",
          headers: { "x-test-user": "viewer" },
        });
        readyBody = check.json();
        if (readyBody.status === "ready") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(readyBody.status).toBe("ready");
      expect(ffmpegCalls).toBe(1);
      expect(readyBody.vttUrl).toBe("/api/v1/media/existing%3Afilm-1/seek-previews/thumbnails.vtt");

      // WebVTT points to authenticated sprite endpoint.
      const vttRes = await app.inject({
        method: "GET",
        url: "/api/v1/media/existing%3Afilm-1/seek-previews/thumbnails.vtt",
        headers: { "x-test-user": "viewer" },
      });
      expect(vttRes.statusCode).toBe(200);
      expect(vttRes.headers["content-type"]).toContain("text/vtt");
      expect(vttRes.body).toContain("WEBVTT");
      expect(vttRes.body).toContain("/api/v1/media/existing%3Afilm-1/seek-previews/sprite/0#xywh=");

      // Sprite 0 returns exact JPEG bytes with private cache headers.
      const spriteRes = await app.inject({
        method: "GET",
        url: "/api/v1/media/existing%3Afilm-1/seek-previews/sprite/0",
        headers: { "x-test-user": "viewer" },
      });
      expect(spriteRes.statusCode).toBe(200);
      expect(spriteRes.headers["content-type"]).toBe("image/jpeg");
      expect(spriteRes.headers["cache-control"]).toContain("private");
      expect(Buffer.from(spriteRes.rawPayload)).toEqual(fakeJpeg);

      // Invalid / traversal indices return 400; out-of-range index returns 404.
      expect((await app.inject({ method: "GET", url: "/api/v1/media/existing%3Afilm-1/seek-previews/sprite/abc", headers: { "x-test-user": "viewer" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/api/v1/media/existing%3Afilm-1/seek-previews/sprite/-1", headers: { "x-test-user": "viewer" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/api/v1/media/existing%3Afilm-1/seek-previews/sprite/99", headers: { "x-test-user": "viewer" } })).statusCode).toBe(404);
    } finally {
      seekPreviews.shutdown();
      await app.close();
    }
  });
});

describe("Kernel wiring for scheduled film lists, media segments, and seek previews", () => {
  it("registers core::film-lists-sync and exposes wired services on booted kernel", async () => {
    const dir = await makeTempDir("tantalar-kernel-features-");
    const kernel = await boot({
      env: {},
      cliOverrides: {
        server: { port: 0 },
        jellyfin: { enabled: false },
        database: { dialect: "sqlite", sqlite: { path: join(dir, "t.db") } },
        plugins: { set: {}, requiredCapabilities: [] },
      },
    });
    try {
      const jobs = await kernel.scheduler.listJobs();
      expect(jobs.some((job) => job.jobKey === "core::film-lists-sync")).toBe(true);
      expect(await kernel.filmLists.listConfigs()).toEqual([]);
      expect(await kernel.mediaSegments.get("missing-item")).toBeNull();
      expect(await kernel.seekPreviews.getStatus("missing-item")).toBe("unavailable");
    } finally {
      await kernel.shutdown();
    }
  }, 30_000);
});
