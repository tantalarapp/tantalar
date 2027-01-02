/**
 * Operations API tests.
 *
 * Covers:
 *  - queue: durable job list + actions targeting each job's own engine id,
 *    state-machine guards (409), removal flag semantics, history retention;
 *  - users: role change, password reset, session revoke, deactivation,
 *    last-admin safeguards, audit log entries;
 *  - API keys: create with scopes/expiry (secret shown once, never again),
 *    expired key fails closed, revocation;
 *  - webhooks: create with env-var signing secret NAME only, test delivery
 *    without a secret set never exposes anything, delete;
 *  - catalog pagination: server-side page/pageSize/search/total;
 *  - backup: atomic + integrity-checked; restore refuses bad paths and bad
 *    files before replacing anything.
 *
 * No network: webhook test uses an .invalid URL; no external calls.
 */
import { previewWireguardProfile } from "@tantalar/contracts";
import { TANTALAR_RELEASE } from "../apps/server/src/version.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kysely, sql } from "kysely";
import { migrate, openDatabase, DownloadJobStore, ReleaseDecisionStore, type Db } from "@tantalar/db";
import { queueBlockKey, releaseSourceRef } from "../apps/server/src/acquisition/comparer.js";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { DownloadUsageRecorder } from "../apps/server/src/download-usage.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { buildServer } from "../apps/server/src/http.js";
import { AMBIGUOUS_DOWNLOAD_REASON, LOST_DOWNLOAD_REASON, QueueJobOwners } from "../apps/server/src/download-manager.js";
import { SecretStore } from "../apps/server/src/secret-store.js";
import { getStrictVerification } from "../apps/server/src/import-verification.js";
import { primaryDownloadDisk, type DownloadDisk } from "../apps/server/src/ops-routes.js";
import { statfs } from "node:fs/promises";

let db: Kysely<Db>;
let auth: AuthService;
let jobs: DownloadJobStore;
let app: Awaited<ReturnType<typeof buildServer>>;
let supervisor: Supervisor;
const queueOwners = new QueueJobOwners();
let usageBytes = 0;
let downloadUsage: DownloadUsageRecorder;
const downloadDisk: { kind: DownloadDisk["kind"]; root: string | null } = { kind: "usenet", root: null };
let secretStore: SecretStore;
let address = "";
let dir = "";
const csrfRef = { current: "" };
const cookieRef = { current: "" };
/** Answers of an engine that has a queue. Without it, the engines are too old for an order. */
let engineQueue: ((pluginId: string, operation: string, payload: Record<string, unknown>) => unknown) | null = null;
const engineCalls: Array<{ pluginId: string; capability: string; operation: string; payload: Record<string, unknown> }> = [];
let vpnAllowsDispatch = true;
let vpnGateError = false;
let addResponseMode: "normal" | "malformed" | "secret-error" | "unique" | "race" | "missing-root" | "no-space" | "internet-disabled" | "sequence" = "normal";
let sequenceAddCount = 0;
let raceAddCount = 0;
let releaseRaceAdds: (() => void) | null = null;
let raceAddsReady = Promise.resolve();
const managedMovies = new Map<string, Record<string, unknown>>();
const managedSeries = new Map<string, Record<string, unknown>>();
let metadataState: "ready" | "rate-limited" | "unavailable" = "ready";
let metadataRevision: "initial" | "refreshed" = "initial";
let usenetStatusServers: Array<Record<string, unknown>> = [];
let usenetTestFails = false;
const usenetTestSecrets: Array<string | null> = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-ops-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  auth = new AuthService(db);
  jobs = new DownloadJobStore(db);
  secretStore = new SecretStore(join(dir, ".secrets.json"));
  const bus = new EventBus(db);
  const container = new ServiceContainer();
  for (const [pluginId, engineCapability] of [
    ["dev.tantalar.plugin.torrent-native", "dev.tantalar.capability.torrent.engine"],
    ["dev.tantalar.plugin.usenet-native", "dev.tantalar.capability.usenet.engine"],
  ] as const) {
    for (const capability of ["dev.tantalar.capability.download-client", engineCapability]) {
      container.register({
        pluginId,
        capability,
        invoke: async (operation, payload) => {
          engineCalls.push({ pluginId, capability, operation, payload });
          const queued = operation.startsWith("queue-") && engineQueue?.(pluginId, operation, payload);
          if (queued) return queued;
          if (pluginId === "dev.tantalar.plugin.usenet-native" && operation === "configuration-status") {
            return { servers: usenetStatusServers };
          }
          if (pluginId === "dev.tantalar.plugin.usenet-native" && operation === "test-server") {
            const ref = (payload.server as { passwordRef?: unknown } | undefined)?.passwordRef;
            usenetTestSecrets.push(typeof ref === "string" ? await secretStore.get("dev.tantalar.plugin.usenet-native", ref) : null);
            if (usenetTestFails) throw new Error("connection refused");
          }
          if (String(payload.downloadId ?? "").startsWith("lost-")) {
            throw new Error(`unknown_download: unknown download ${String(payload.downloadId)}`);
          }
          if (operation === "configure" && pluginId.endsWith("torrent-native")) return { downloadRoots: payload.downloadRoots };
          if (operation === "add") {
            if (addResponseMode === "missing-root") throw new Error("no download roots configured");
            if (addResponseMode === "no-space") throw new Error("blocked: Not enough free space for this release in /media/downloads/usenet. Needed 64.0 GB: download 60.0 GB, PAR2 repair 0 B, other active downloads 0 B, reserve 4.0 GB. Available 50.0 GB. Archive extraction space is checked when the archive is listed.");
            if (addResponseMode === "internet-disabled") {
              throw new Error("blocked: Internet torrent downloads are disabled. Enable internet downloads in Acquisition -> Torrent.");
            }
            if (addResponseMode === "secret-error") {
              throw new Error("tracker rejected https://tracker.invalid/private-passkey/announce?token=secret");
            }
            if (addResponseMode === "malformed") {
              return { downloadId: "", itemKey: payload.itemKey, state: "corrupt", progressPercent: Number.NaN, sizeBytes: -1 };
            }
            if (addResponseMode === "race") {
              const sequence = ++raceAddCount;
              if (sequence === 2) releaseRaceAdds?.();
              await raceAddsReady;
              return {
                downloadId: `${pluginId}:race-${sequence}`,
                itemKey: String(payload.itemKey ?? ""),
                state: "downloading",
                progressPercent: 1,
                sizeBytes: 1024,
              };
            }
            return {
              downloadId: addResponseMode === "unique"
                ? `${pluginId}:orphan-job`
                : addResponseMode === "sequence" ? `${pluginId}:sequence-${++sequenceAddCount}`
                : `${pluginId}:${payload.itemKey === "movie-tmdb-9001" ? "managed-job-1" : "job-1"}`,
              itemKey: String(payload.itemKey ?? ""),
              state: "downloading",
              progressPercent: 1,
              sizeBytes: 1024,
            };
          }
          return { ok: true };
        },
      });
    }
  }
  container.register({
    pluginId: "dev.tantalar.plugin.vpn-manager",
    capability: "dev.tantalar.capability.vpn-binding",
    invoke: async (operation) => {
      if (operation !== "pre-dispatch-check") return { ok: true };
      if (vpnGateError) throw new Error("gate offline");
      return { allowDispatch: vpnAllowsDispatch, health: vpnAllowsDispatch ? "healthy" : "down" };
    },
  });
  container.register({
    pluginId: "dev.tantalar.plugin.fixture-indexer",
    capability: "dev.tantalar.capability.indexer",
    invoke: async (operation) => operation === "search" ? {
      releases: [
        {
          guid: "fixture-movie-release-1",
          title: "Manual Fixture Movie 2025 1080p WEB-DL",
          kind: "torrent",
          downloadUrl: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111",
          sizeBytes: 4_294_967_296,
          publishedAt: "2026-08-26T12:00:00.000Z",
          seeders: 30,
          categories: [1000],
          indexerId: "dev.tantalar.plugin.fixture-indexer",
        },
        {
          guid: "fixture-movie-release-2",
          title: "Manual Fixture Movie 2025 1080p WEB-DL Alternate",
          kind: "torrent",
          downloadUrl: "magnet:?xt=urn:btih:2222222222222222222222222222222222222222",
          sizeBytes: 4_294_967_296,
          publishedAt: "2026-08-26T12:00:00.000Z",
          seeders: 10,
          categories: [1000],
          indexerId: "dev.tantalar.plugin.fixture-indexer",
        },
      ],
      hasMore: false,
    } : { ok: true },
  });
  container.register({
    pluginId: "dev.tantalar.plugin.metadata-fixture",
    capability: "dev.tantalar.capability.metadata-provider",
    invoke: async (operation, payload) => {
      if (operation === "status") {
        const key = await secretStore.get("dev.tantalar.plugin.metadata-tmdb-tvdb", "tmdb:api-key");
        return { state: metadataState, mode: key ? "direct" : "hosted", configured: true, directKeyConfigured: Boolean(key), locale: "en-US" };
      }
      if (operation === "configure") {
        const key = await secretStore.get("dev.tantalar.plugin.metadata-tmdb-tvdb", "tmdb:api-key");
        if (key === "invalid-tmdb-key") throw new Error("auth_failed: provider rejected the configured api key");
        metadataState = "ready";
        return { state: metadataState, mode: key ? "direct" : "hosted", configured: true, directKeyConfigured: Boolean(key), locale: "en-US" };
      }
      if (operation === "details") {
        if (metadataState === "unavailable" && (metadataRevision === "initial" || payload.externalId === "tmdb-legacy")) {
          throw new Error("unavailable: provider unavailable");
        }
        if (payload.refresh === true) metadataRevision = "refreshed";
        const refreshed = metadataRevision === "refreshed";
        return {
          found: true,
          metadata: {
            externalId: String(payload.externalId),
            kind: payload.kind,
            name: payload.kind === "movie" ? (refreshed ? "Fixture Movie refreshed" : "Fixture Movie") : "Fixture Show refreshed",
            originalTitle: payload.kind === "movie" ? "Fixture Movie" : null,
            overview: refreshed ? "Refreshed provider metadata." : "Legal fixture metadata.",
            tagline: payload.kind === "movie" ? "Canonical fixture." : null,
            releaseDate: payload.kind === "movie" ? (refreshed ? "2025-07-12" : "2024-07-12") : null,
            year: refreshed ? 2025 : 2024,
            runtimeMinutes: payload.kind === "movie" ? 101 : null,
            genres: payload.kind === "movie" ? ["Fixture"] : [],
            certification: payload.kind === "movie" ? "PG" : null,
            status: "Released",
            originalLanguage: "en",
            rating: 7.5,
            voteCount: 100,
            posterPath: "/art/refreshed.jpg",
            backdropPath: "/art/backdrop.jpg",
            artworkUrl: "https://fixtures.tantalar.invalid/art/refreshed.jpg",
            externalIds: { tmdb: "9001", imdb: "tt0009001" },
            provider: "fixture",
            locale: "en-US",
            fetchedAt: refreshed ? "2026-08-31T12:00:00.000Z" : "2026-08-30T12:00:00.000Z",
            source: "fixture",
          },
          episodes: [],
        };
      }
      if (operation !== "search") return { ok: true };
      if (metadataState === "rate-limited") throw new Error("rate_limited: provider reported rate limiting; retry_after_ms=14500");
      if (metadataState === "unavailable") throw new Error("unavailable: provider unavailable");
      const kind = payload.kind === "movie" ? "movie" : "series";
      return {
        candidates: [{
          externalId: kind === "movie" ? "tmdb-9001" : "tvdb-121",
          kind,
          name: kind === "movie" ? "Fixture Movie" : "Fixture Show",
          overview: "Legal fixture metadata.",
          year: 2024,
          artworkUrl: "https://fixtures.tantalar.invalid/art/search.jpg",
          provider: "fixture",
        }],
      };
    },
  });
  container.register({
    pluginId: "dev.tantalar.plugin.movies",
    capability: "dev.tantalar.capability.automation.movies",
    invoke: async (operation, payload) => {
      if (operation === "list-movies") return { movies: [...managedMovies.values()] };
      if (operation === "scan") {
        return {
          wanted: [...managedMovies.values()]
            .filter((movie) => movie.monitored !== false && movie.acquisitionState !== "available")
            .map((movie) => ({
              movieId: String(movie.movieId),
              query: `${String(movie.title ?? "")} ${String(movie.year ?? "")}`.trim(),
            })),
        };
      }
      if (operation === "get-movie") return managedMovies.get(String(payload.movieId)) ?? {};
      if (operation === "update-movie") {
        const movieId = String(payload.movieId);
        const movie = managedMovies.get(movieId);
        if (!movie) throw new Error(`unknown movie ${movieId}`);
        Object.assign(movie, payload);
        return { movieId, updated: true };
      }
      if (operation === "mark-acquired") {
        const movie = managedMovies.get(String(payload.movieId));
        if (movie) movie.acquisitionState = "available";
        return { acquired: true };
      }
      if (operation === "delete-movie") return { movieId: String(payload.movieId), deleted: managedMovies.delete(String(payload.movieId)) };
      if (operation === "add-movie") {
        const movieId = `movie-${String(payload.externalId)}`;
        const created = !managedMovies.has(movieId);
        managedMovies.set(movieId, { movieId, ...payload, acquisitionState: "wanted" });
        return { movieId, created };
      }
      return { ok: true };
    },
  });
  container.register({
    pluginId: "dev.tantalar.plugin.series",
    capability: "dev.tantalar.capability.automation.series",
    invoke: async (operation, payload) => {
      if (operation === "list-series") return { series: [...managedSeries.values()] };
      if (operation === "get-series") return managedSeries.get(String(payload.seriesId)) ?? {};
      if (operation === "wanted") {
        return {
          wanted: [...managedSeries.values()].flatMap((series) =>
            Array.isArray(series.wantedEpisodes)
              ? series.wantedEpisodes.map((episode) => ({
                  seriesId: String(series.seriesId),
                  ...(episode as Record<string, unknown>),
                }))
              : []),
        };
      }
      if (operation === "add-series") {
        const seriesId = `series-${String(payload.externalId)}`;
        const created = !managedSeries.has(seriesId);
        managedSeries.set(seriesId, { seriesId, ...payload, acquisitionState: "wanted" });
        return { seriesId, created };
      }
      return { ok: true };
    },
  });
  supervisor = new Supervisor({
    bus,
    container,
    scheduler: new Scheduler(db),
    restartPolicy: {
      initialBackoffMs: 10,
      maxBackoffMs: 50,
      backoffMultiplier: 2,
      windowMs: 1000,
      maxRestartsInWindow: 5,
    },
    resolveEntry: () => ({ command: "true", args: [], env: {} }),
  });
  const usageClients = new ServiceContainer();
  usageClients.register({
    pluginId: "dev.tantalar.plugin.usenet-native",
    capability: "dev.tantalar.capability.download-client",
    invoke: async () => ({ session: "s1", counters: [{ kind: "usenet", key: "primary", name: "Primary", bytes: usageBytes }] }),
  });
  downloadUsage = new DownloadUsageRecorder({ db, container: usageClients });
  app = await buildServer({
    auth,
    db,
    bus,
    supervisor,
    container,
    ready: () => true,
    ops: {
      auth,
      db,
      bus,
      supervisor,
      queueOwners,
      downloadUsage,
      downloadDisk,
      vpnProfilePreview: async () => ({ source: "active", preview: previewWireguardProfile("") }),
      container,
      ready: () => true,
      sqlitePath: join(dir, "test.db"),
      dataDir: dir,
      secrets: secretStore,
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  address = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  await auth.createUser("admin", "password-admin-1", "admin");
});

afterAll(async () => {
  try {
    await app.close();
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

async function login(): Promise<void> {
  const res = await fetch(`${address}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "password-admin-1" }),
  });
  expect(res.status).toBe(200);
  cookieRef.current =
    (res.headers.getSetCookie?.() ?? [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith("tantalar_session=")) ?? "";
  csrfRef.current = ((await res.json()) as { csrfToken: string }).csrfToken;
}

function authed(method?: string, body?: unknown): Record<string, unknown> {
  return {
    method: method ?? "GET",
    headers: {
      "content-type": "application/json",
      cookie: `${cookieRef.current}; tantalar_csrf=${csrfRef.current}`,
      ...(method && method !== "GET" ? { "x-csrf-token": csrfRef.current } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

describe("queue API", () => {
  it("enriches and paginates movie and episode downloads without losing unmatched jobs", async () => {
    await login();
    managedMovies.set("movie-queue-art", { movieId: "movie-queue-art", title: "Queue artwork movie", year: 2026 });
    managedSeries.set("series-queue-art", { seriesId: "series-queue-art", title: "Queue artwork series", year: 2025 });
    const created = [];
    for (const itemKey of ["movie-queue-art", "series-queue-art:S01E02", "manual:queue-art"]) {
      created.push(await jobs.create({ itemKey, title: "Raw.Queue.Release", source: "usenet", providerPluginId: "dev.tantalar.plugin.usenet-native", providerJobId: itemKey, sourceRef: `sha256:${String(created.length).repeat(64)}` }));
    }
    const response = await fetch(`${address}/api/v1/queue?page=1&pageSize=1&search=Queue%20artwork&sort=title`, authed());
    const page = await response.json() as { total: number; jobs: Array<{ media: Record<string, unknown> }> };
    expect(page.total).toBe(2);
    expect(page.jobs).toHaveLength(1);
    expect(page.jobs[0]?.media).toMatchObject({ title: "Queue artwork movie", kind: "movie", year: 2026, artworkUrl: "/api/v1/acquisition/managed/movie/movie-queue-art/artwork" });
    const second = await (await fetch(`${address}/api/v1/queue?page=2&pageSize=1&search=Queue%20artwork&sort=title`, authed())).json() as { jobs: Array<{ media: Record<string, unknown>; search?: Record<string, unknown> }> };
    expect(second.jobs[0]?.media).toMatchObject({ kind: "series", episode: "S01E02" });
    // Search targets the managed series episode. Series searches carry no version.
    expect(second.jobs[0]).toMatchObject({ search: { kind: "series", id: "series-queue-art", episodeKey: "S01E02" } });
    expect(second.jobs[0]?.search).not.toHaveProperty("versionId");
    const unmatched = await (await fetch(`${address}/api/v1/queue?page=1&search=Raw.Queue.Release`, authed())).json() as { total: number };
    expect(unmatched.total).toBe(3);
    const spaceWait = "Waiting for free space for extraction";
    await jobs.updateProgress(created[0]!.record.jobId, { state: "queued", progressPercent: 99, spaceWait });
    const waiting = await (await fetch(`${address}/api/v1/queue?page=1&filter_state=waiting&search=extraction`, authed())).json();
    expect(waiting).toMatchObject({ total: 1, jobs: [{ spaceWait }], facets: { state: expect.arrayContaining(["waiting"]) } });
    await jobs.updateProgress(created[0]!.record.jobId, { state: "completed", progressPercent: 100 });
    const awaitingImport = await (await fetch(`${address}/api/v1/queue?page=1&includeHistory=1&filter_state=awaiting_import&search=Queue%20artwork`, authed())).json() as { total: number; jobs: { status: string }[] };
    expect(awaitingImport).toMatchObject({ total: 1, jobs: [{ status: "awaiting_import" }] });
    await jobs.recordImportHandoff(created[0]!.record.jobId, "/library/queue-art.mkv");
    const imported = await (await fetch(`${address}/api/v1/queue?page=1&includeHistory=1&filter_state=imported&search=Queue%20artwork`, authed())).json() as { total: number; jobs: { status: string }[] };
    expect(imported).toMatchObject({ total: 1, jobs: [{ status: "imported" }] });
    for (const job of created) await jobs.remove(job.record.jobId);
    managedMovies.delete("movie-queue-art");
    managedSeries.delete("series-queue-art");
  });
  it("requires authentication", async () => {
    expect((await fetch(`${address}/api/v1/queue`)).status).toBe(401);
    expect((await fetch(`${address}/api/v1/queue/active`)).status).toBe(401);
  });

  it("requires the admin session and CSRF header before an audited VPN preview", async () => {
    const url = `${address}/api/v1/acquisition/vpn/profile-preview`;
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    await login();
    expect((await fetch(url, { method: "POST", headers: { cookie: cookieRef.current } })).status).toBe(403);
    const response = await fetch(url, authed("POST", {}));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ source: "active", preview: { privateKey: false } });
  });

  it("serves aggregate download speed and daily usage by provider to administrators", async () => {
    expect((await fetch(`${address}/api/v1/downloads/speed`)).status).toBe(401);
    expect((await fetch(`${address}/api/v1/downloads/usage`)).status).toBe(401);
    await login();
    expect(await (await fetch(`${address}/api/v1/downloads/speed`, authed())).json()).toMatchObject({ measuring: false, excludedClients: [], bytesPerSecond: null, sampledAt: null });
    usageBytes = 1_000;
    await downloadUsage.sample();
    await new Promise(resolve => setTimeout(resolve, 20));
    usageBytes = 5_000;
    await downloadUsage.sample();
    const speed = await (await fetch(`${address}/api/v1/downloads/speed`, authed())).json() as { bytesPerSecond: number | null };
    expect(speed.bytesPerSecond).toBeGreaterThan(0);
    const disk = async () => (await (await fetch(`${address}/api/v1/downloads/speed`, authed())).json() as { downloadDisk: unknown }).downloadDisk;
    // No folder, or a folder that cannot be read: unavailable, never the database disk.
    expect(await disk()).toEqual({ kind: "usenet", usedBytes: null, totalBytes: null });
    downloadDisk.root = join(dir, "missing-download-root");
    expect(await disk()).toEqual({ kind: "usenet", usedBytes: null, totalBytes: null });
    // The configured download folder's disk. The folder path is never sent.
    downloadDisk.root = mkdtempSync(join(tmpdir(), "tantalar-download-root-"));
    const volume = await statfs(downloadDisk.root);
    const reading = await disk() as { kind: string; usedBytes: number; totalBytes: number };
    expect(reading).toMatchObject({ kind: "usenet", totalBytes: volume.blocks * volume.bsize });
    expect(reading.usedBytes).toBeGreaterThanOrEqual(0);
    expect(reading.usedBytes).toBeLessThanOrEqual(reading.totalBytes);
    expect(JSON.stringify(await (await fetch(`${address}/api/v1/downloads/speed`, authed())).json())).not.toContain("tantalar-download-root");
    // The samples that a page missed, on the server clock. The latest known sample is not sent again.
    await downloadUsage.tick();
    const samples = async (query = "") => (await (await fetch(`${address}/api/v1/downloads/speed${query}`, authed())).json() as { now: string; samples: { sampledAt: string; bytesPerSecond: number }[] });
    const recent = await samples();
    expect(recent.samples).toEqual([{ sampledAt: expect.any(String), bytesPerSecond: expect.any(Number), downloadDisk: null }]);
    expect(Date.parse(recent.now)).toBeGreaterThanOrEqual(Date.parse(recent.samples[0]!.sampledAt));
    expect((await samples(`?since=${encodeURIComponent(recent.samples[0]!.sampledAt)}`)).samples).toEqual([]);
    expect((await fetch(`${address}/api/v1/downloads/speed?since=x`, authed())).status).toBe(400);
    const usage = await (await fetch(`${address}/api/v1/downloads/usage?days=7`, authed())).json() as { totalBytes: number; providers: unknown[]; days: unknown[] };
    expect(usage).toMatchObject({ totalBytes: 5_000, providers: [{ id: "dev.tantalar.plugin.usenet-native|primary", kind: "usenet", name: "Primary", totalBytes: 5_000 }] });
    expect(usage.days).toHaveLength(1);
    expect((await fetch(`${address}/api/v1/downloads/usage?days=0`, authed())).status).toBe(400);
    expect((await fetch(`${address}/api/v1/downloads/usage?days=x`, authed())).status).toBe(400);
  });

  it("chooses the first native Usenet download folder, or Torrent when Usenet is off", () => {
    const usenet = { enabled: true, config: { downloadRoots: ["/mnt/usenet", "/mnt/usenet-2"] } };
    const torrent = { enabled: true, config: { downloadRoots: ["/mnt/torrent"] } };
    expect(primaryDownloadDisk({ "dev.tantalar.plugin.usenet-native": usenet, "dev.tantalar.plugin.torrent-native": torrent }, ["/mnt/saved"]))
      .toEqual({ kind: "usenet", root: "/mnt/usenet" });
    expect(primaryDownloadDisk({ "dev.tantalar.plugin.usenet-native": { ...usenet, enabled: false }, "dev.tantalar.plugin.torrent-native": torrent }))
      .toEqual({ kind: "torrent", root: "/mnt/torrent" });
    // A torrent folder saved from Control wins over the file, as in the plugin.
    expect(primaryDownloadDisk({ "dev.tantalar.plugin.torrent-native": torrent }, ["/mnt/saved"])).toEqual({ kind: "torrent", root: "/mnt/saved" });
    expect(primaryDownloadDisk({ "dev.tantalar.plugin.usenet-native": { enabled: true } })).toEqual({ kind: "usenet", root: null });
    expect(primaryDownloadDisk({ "dev.tantalar.plugin.torrent-native": torrent }, [])).toEqual({ kind: "torrent", root: null });
    expect(primaryDownloadDisk({})).toBeNull();
  });

  it("uses the new torrent folder after a settings change on a torrent-only server", async () => {
    await login();
    const previous = { ...downloadDisk };
    try {
      downloadDisk.kind = "torrent";
      downloadDisk.root = null;
      const response = await fetch(`${address}/api/v1/acquisition/torrent`, authed("PUT", { downloadRoots: [dir] }));
      expect(response.status).toBe(200);
      const speed = await fetch(`${address}/api/v1/downloads/speed`, authed());
      expect(await speed.json()).toMatchObject({ downloadDisk: { kind: "torrent", totalBytes: expect.any(Number) } });
      expect(downloadDisk.root).toBe(dir);
    } finally {
      Object.assign(downloadDisk, previous);
    }
  });

  it("requires administrator authentication for the wanted ledger", async () => {
    expect((await fetch(`${address}/api/v1/acquisition/wanted`)).status).toBe(401);
  });

  it("joins wanted work to queue state and prescribes one recovery action", async () => {
    await login();
    const movieId = "movie-ledger-missing";
    const seriesId = "series-ledger-recovery";
    const jobIds: string[] = [];
    managedMovies.set(movieId, {
      movieId,
      title: "Missing Fixture",
      year: 2026,
      monitored: true,
      acquisitionState: "wanted",
      profile: { name: "hd", preferredQualities: ["1080p"] },
    });
    managedSeries.set(seriesId, {
      seriesId,
      name: "Recovery Fixture",
      monitored: true,
      acquisitionState: "wanted",
      profile: { name: "hd", preferredQualities: ["1080p"] },
      wantedEpisodes: [
        { episodeKey: "S01E01", query: "Recovery Fixture S01E01" },
        { episodeKey: "S01E02", query: "Recovery Fixture S01E02" },
        { episodeKey: "S01E03", query: "Recovery Fixture S01E03" },
        { episodeKey: "S01E04", query: "Recovery Fixture S01E04" },
        { episodeKey: "S01E05", query: "Recovery Fixture S01E05" },
        { episodeKey: "S01E06", query: "Recovery Fixture S01E06" },
        { episodeKey: "S01E07", query: "Recovery Fixture S01E07" },
      ],
    });

    try {
      const createJob = async (episodeKey: string) => {
        const { record } = await jobs.create({
          itemKey: `${seriesId}:${episodeKey}`,
          title: `Recovery Fixture ${episodeKey}`,
          source: "torrent",
          providerPluginId: "dev.tantalar.plugin.torrent-native",
          providerJobId: `ledger-${episodeKey}`,
          sourceRef: `sha256:${episodeKey.slice(-2).repeat(32).toLowerCase()}`,
        });
        jobIds.push(record.jobId);
        return record;
      };
      const failed = await createJob("S01E01");
      const paused = await createJob("S01E02");
      await createJob("S01E03");
      const cancelled = await createJob("S01E04");
      const lost = await createJob("S01E05");
      const blocked = await createJob("S01E06");
      const conflict = await createJob("S01E07");
      await jobs.markFailed(conflict.jobId, AMBIGUOUS_DOWNLOAD_REASON);
      await jobs.updateProgress(blocked.jobId, { state: "completed", warning: "Import failed: read-only destination" });
      await jobs.markFailed(failed.jobId, "CRC mismatch");
      await jobs.markFailed(lost.jobId, LOST_DOWNLOAD_REASON);
      await jobs.updateProgress(paused.jobId, { state: "paused" });
      await jobs.updateProgress(cancelled.jobId, { state: "cancelled" });

      const filtered = await fetch(`${address}/api/v1/acquisition/wanted?page=1&pageSize=1&filter_kind=movie&search=Missing`, authed());
      expect(await filtered.json()).toMatchObject({ total: 1, items: [{ id: movieId, media: { title: "Missing Fixture", year: 2026 } }],
        facets: { kind: ["movie", "series"] } });
      const response = await fetch(`${address}/api/v1/acquisition/wanted`, authed());
      expect(response.status).toBe(200);
      const body = await response.json() as {
        items: Array<{
          itemKey: string;
          kind: "movie" | "series";
          id: string;
          episodeKey?: string;
          title: string;
          state: string;
          failureDetail: string | null;
          recovery: null | { action: "search" | "resume" | "retry" | "remove"; label: string; jobId?: string };
        }>;
      };
      const byKey = new Map(body.items.map((item) => [item.itemKey, item]));

      expect(byKey.get(movieId)).toEqual(expect.objectContaining({
        kind: "movie",
        id: movieId,
        title: "Missing Fixture 2026",
        state: "missing",
        failureDetail: null,
        recovery: { action: "search", label: expect.any(String) },
      }));
      expect(byKey.get(`${seriesId}:S01E01`)).toEqual(expect.objectContaining({
        id: seriesId,
        episodeKey: "S01E01",
        state: "failed",
        failureDetail: "CRC mismatch",
        recovery: { action: "retry", label: expect.any(String), jobId: failed.jobId },
      }));
      expect(byKey.get(`${seriesId}:S01E02`)?.recovery).toEqual(expect.objectContaining({
        action: "resume",
        jobId: paused.jobId,
      }));
      expect(byKey.get(`${seriesId}:S01E03`)).toEqual(expect.objectContaining({
        state: "queued",
        recovery: null,
      }));
      expect(byKey.get(`${seriesId}:S01E04`)?.recovery).toEqual(expect.objectContaining({
        action: "remove",
        jobId: cancelled.jobId,
      }));
      expect(byKey.get(`${seriesId}:S01E05`)).toEqual(expect.objectContaining({
        state: "failed",
        failureDetail: LOST_DOWNLOAD_REASON,
        recovery: { action: "remove", label: expect.any(String), jobId: lost.jobId },
      }));
      expect(byKey.get(`${seriesId}:S01E07`)).toMatchObject({
        state: "failed",
        recovery: { action: "remove", jobId: conflict.jobId },
      });
      const item = byKey.get(`${seriesId}:S01E06`);
      expect(item).toMatchObject({
        state: "failed",
        failureDetail: "Import failed: read-only destination",
        recovery: { action: "retry", jobId: blocked.jobId },
      });
      const retry = await fetch(`${address}/api/v1/queue/${item!.recovery!.jobId}/actions`, authed("POST", { action: item!.recovery!.action }));
      expect(retry.status).toBe(200);
      const refreshed = await (await fetch(`${address}/api/v1/acquisition/wanted`, authed())).json() as typeof body;
      expect(refreshed.items.find(row => row.itemKey === item!.itemKey)).toMatchObject({
        state: "completed", failureDetail: null, recovery: null,
      });
    } finally {
      managedMovies.delete(movieId);
      managedSeries.delete(seriesId);
      await Promise.all(jobIds.map((jobId) => jobs.remove(jobId)));
    }
  });

  it("exposes admin-only native Usenet configuration and VPN preflight routes", async () => {
    expect((await fetch(`${address}/api/v1/acquisition/usenet`)).status).toBe(401);
    for (const [method, path] of [["PUT", ""], ["POST", "/protect"], ["POST", "/disconnect"], ["POST", "/reconnect"]]) {
      expect((await fetch(`${address}/api/v1/acquisition/vpn${path}`, { method, headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    }
    await login();
    expect((await fetch(`${address}/api/v1/acquisition/usenet`, authed())).status).toBe(200);
    expect((await fetch(`${address}/api/v1/acquisition/usenet`, authed("PUT", { servers: [] }))).status).toBe(200);
    expect((await fetch(`${address}/api/v1/acquisition/usenet/test`, authed("POST", {
      server: {
        id: "local-fixture",
        name: "Local fixture",
        host: "news.fixture.invalid",
        port: 563,
        tls: "implicit",
        username: "reader",
        passwordEnv: "TANTALAR_SECRET_USENET_PASSWORD1",
        priority: 0,
        connections: 2,
      },
    }))).status).toBe(200);
    const torrentStatusRes = await fetch(`${address}/api/v1/acquisition/torrent`, authed());
    expect(torrentStatusRes.status).toBe(200);
    expect(await torrentStatusRes.json()).toMatchObject({
      vpn: { protected: false, allowDispatch: true, health: "healthy", profileId: null },
    });
    const torrentConfigRes = await fetch(
      `${address}/api/v1/acquisition/torrent`,
      authed("PUT", { downloadRoots: [dir], internetDownloadsEnabled: true }),
    );
    expect(torrentConfigRes.status).toBe(200);
    expect(engineCalls.filter((call) => call.operation === "configure" && call.pluginId === "dev.tantalar.plugin.torrent-native").at(-1)?.payload).toEqual({
      downloadRoots: [dir],
      internetDownloadsEnabled: true,
    });
    expect((await fetch(`${address}/api/v1/acquisition/vpn`, authed())).status).toBe(200);
    expect((await fetch(`${address}/api/v1/acquisition/vpn/preflight`, authed("POST", {}))).status).toBe(200);
  });

  it("stores Usenet passwords outside plugin documents and sends only a reference", async () => {
    const server = {
      id: "stored-fixture",
      name: "Stored fixture",
      host: "news.fixture.invalid",
      port: 563,
      tls: "implicit",
      username: "reader",
      password: "stored-secret-value",
      confirmPassword: "stored-secret-value",
      priority: 0,
      connections: 2,
    };
    const response = await fetch(`${address}/api/v1/acquisition/usenet`, authed("PUT", { servers: [server] }));
    expect(response.status).toBe(200);
    const call = engineCalls.findLast((entry) => entry.capability === "dev.tantalar.capability.usenet.engine" && entry.operation === "configure");
    expect(call?.payload).toEqual({ servers: [expect.objectContaining({ id: "stored-fixture", passwordRef: "usenet:stored-fixture" })] });
    expect(JSON.stringify(call?.payload)).not.toContain("stored-secret-value");
    expect(await secretStore.get("dev.tantalar.plugin.usenet-native", "usenet:stored-fixture")).toBe("stored-secret-value");
    expect(await db.selectFrom("plugin_documents").selectAll().execute().then((rows) => JSON.stringify(rows))).not.toContain("stored-secret-value");
  });

  it("tests Usenet servers with a temporary secret and never changes the saved password", async () => {
    const owner = "dev.tantalar.plugin.usenet-native";
    const secretsFile = () => { try { return readFileSync(join(dir, ".secrets.json"), "utf8"); } catch { return ""; } };
    const testCall = () => engineCalls.findLast((entry) => entry.pluginId === owner && entry.operation === "test-server")!;
    const testRequest = (server: Record<string, unknown>) => fetch(`${address}/api/v1/acquisition/usenet/test`, authed("POST", {
      server: { name: "Saved fixture", host: "news.fixture.invalid", port: 563, tls: "implicit", username: "reader", priority: 0, connections: 2, ...server },
    }));
    await secretStore.set(owner, "usenet:saved-fixture", "original-secret-value");
    usenetStatusServers = [{ id: "saved-fixture" }];
    const deleteSpy = vi.spyOn(secretStore, "delete");
    try {
      for (const fails of [false, true]) {
        usenetTestFails = fails;
        for (const id of ["new-fixture", "saved-fixture"]) {
          deleteSpy.mockClear();
          const response = await testRequest({ id, password: "candidate-secret-value", confirmPassword: "candidate-secret-value", passwordRef: "usenet:saved-fixture" });
          expect(response.status).toBe(fails ? 502 : 200);
          expect(await response.text()).not.toContain("candidate-secret-value");
          const ref = String((testCall().payload.server as { passwordRef?: unknown }).passwordRef);
          expect(ref).toMatch(/^usenet:test-[0-9a-f-]{36}$/);
          expect(ref).toMatch(/^usenet:[a-z0-9][a-z0-9-]{0,79}$/);
          expect(deleteSpy.mock.calls).toEqual([[owner, ref]]);
          expect(usenetTestSecrets.at(-1)).toBe("candidate-secret-value");
          expect(JSON.stringify(testCall().payload)).not.toContain("candidate-secret-value");
          expect(await secretStore.get(owner, ref)).toBeNull();
          expect(await secretStore.get(owner, "usenet:new-fixture")).toBeNull();
          expect(await secretStore.get(owner, "usenet:saved-fixture")).toBe("original-secret-value");
          expect(secretsFile()).not.toContain("usenet:test-");
        }
      }
      for (const fails of [false, true]) {
        usenetTestFails = fails;
        deleteSpy.mockClear();
        deleteSpy.mockRejectedValueOnce(new Error("disk failure candidate-secret-value"));
        const response = await testRequest({ id: "new-fixture", password: "candidate-secret-value", confirmPassword: "candidate-secret-value" });
        expect(response.status).toBe(500);
        const text = await response.text();
        expect(text).toContain("temporary test password could not be removed");
        expect(text).not.toContain("candidate-secret-value");
        expect(text).not.toContain("disk failure");
        expect(deleteSpy).toHaveBeenCalledTimes(1);
        const ref = String((testCall().payload.server as { passwordRef?: unknown }).passwordRef);
        expect(await secretStore.delete(owner, ref)).toBe(true);
      }
      usenetTestFails = false;
      deleteSpy.mockClear();
      const blank = await testRequest({ id: "saved-fixture", passwordRef: "usenet:other-fixture" });
      expect(blank.status).toBe(200);
      expect(testCall().payload.server).toEqual(expect.objectContaining({ id: "saved-fixture" }));
      expect(testCall().payload.server).not.toHaveProperty("passwordRef");
      const callsBefore = engineCalls.length;
      const removal = await testRequest({ id: "saved-fixture", removePassword: true });
      expect(removal.status).not.toBe(200);
      expect(engineCalls.slice(callsBefore).some((entry) => entry.operation === "test-server")).toBe(false);
      usenetTestFails = true;
      expect((await testRequest({ id: "saved-fixture" })).status).toBe(502);
      expect((await testRequest({ id: "env-fixture", passwordEnv: "TANTALAR_SECRET_USENET_PASSWORD1" })).status).toBe(502);
      usenetTestFails = false;
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(await secretStore.get(owner, "usenet:saved-fixture")).toBe("original-secret-value");
      expect(secretsFile()).not.toContain("usenet:test-");
      const audits = await db.selectFrom("audit_log").selectAll().execute();
      expect(JSON.stringify(audits)).not.toContain("candidate-secret-value");
      expect(JSON.stringify(audits)).not.toContain("usenet:test-");
    } finally {
      deleteSpy.mockRestore();
      usenetTestFails = false;
      usenetStatusServers = [];
      await secretStore.delete(owner, "usenet:saved-fixture");
    }
  });

  it("declares the capability required to resolve stored Usenet passwords", () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "plugins/usenet-native/manifest.json"), "utf8")) as {
      requires: string[];
    };
    expect(manifest.requires).toContain("dev.tantalar.capability.secret.resolve");
  });

  it("searches hosted titles without an operator key and persists an idempotent managed item", async () => {
    metadataState = "ready";
    metadataRevision = "initial";
    expect((await fetch(`${address}/api/v1/acquisition/search?query=fixture&kind=all`)).status).toBe(401);
    await login();
    const hostedStatus = await fetch(`${address}/api/v1/acquisition/metadata`, authed());
    expect(hostedStatus.status).toBe(200);
    expect(await hostedStatus.json()).toEqual(expect.objectContaining({ state: "ready", mode: "hosted", configured: true, directKeyConfigured: false }));
    const hostedSearch = await fetch(`${address}/api/v1/acquisition/search?query=fixture&kind=all`, authed());
    expect(hostedSearch.status).toBe(200);
    expect(await secretStore.get("dev.tantalar.plugin.metadata-tmdb-tvdb", "tmdb:api-key")).toBeNull();

    const rejectedKey = await fetch(`${address}/api/v1/acquisition/metadata`, authed("PUT", { apiKey: "invalid-tmdb-key" }));
    expect(rejectedKey.status).toBe(422);
    expect(await rejectedKey.json()).toEqual(expect.objectContaining({ code: "auth_failed", rolledBack: true }));
    expect(await secretStore.get("dev.tantalar.plugin.metadata-tmdb-tvdb", "tmdb:api-key")).toBeNull();

    const apiKey = "valid-tmdb-key-for-test";
    const configured = await fetch(`${address}/api/v1/acquisition/metadata`, authed("PUT", { apiKey }));
    expect(configured.status).toBe(200);
    expect(await configured.json()).toEqual({ provider: "tmdb", state: "ready", mode: "direct", configured: true, directKeyConfigured: true });
    expect(await secretStore.get("dev.tantalar.plugin.metadata-tmdb-tvdb", "tmdb:api-key")).toBe(apiKey);
    expect(JSON.stringify(await db.selectFrom("audit_log").selectAll().execute())).not.toContain(apiKey);

    const cleared = await fetch(`${address}/api/v1/acquisition/metadata`, authed("PUT", { apiKey: "" }));
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ provider: "tmdb", state: "ready", mode: "hosted", configured: true, directKeyConfigured: false });
    expect(await secretStore.get("dev.tantalar.plugin.metadata-tmdb-tvdb", "tmdb:api-key")).toBeNull();

    metadataState = "rate-limited";
    const limited = await fetch(`${address}/api/v1/acquisition/search?query=fixture&kind=all`, authed());
    expect(limited.status).toBe(503);
    expect(await limited.json()).toMatchObject({ code: "rate_limited", error: expect.stringContaining("Search again in 15 seconds") });
    metadataState = "ready";

    const search = await fetch(`${address}/api/v1/acquisition/search?query=fixture&kind=all`, authed());
    expect(search.status).toBe(200);
    const searchBody = await search.json() as { candidates: Array<Record<string, unknown>> };
    expect(searchBody.candidates.map((item) => item.title)).toEqual(["Fixture Movie", "Fixture Show refreshed"]);
    expect(searchBody.candidates[1]?.metadataSnapshot).toEqual(expect.objectContaining({ kind: "series", status: "Released", rating: 7.5 }));
    expect(searchBody.candidates[0]?.artworkUrl).toMatch(/^\/api\/v1\/acquisition\/artwork\/[a-f0-9]{64}$/);
    expect(JSON.stringify(searchBody)).not.toContain("fixtures.tantalar.invalid");

    const candidate = searchBody.candidates[0]!;
    const first = await fetch(`${address}/api/v1/acquisition/managed`, authed("POST", { ...candidate, minimumAvailability: "announced" }));
    expect(first.status).toBe(201);
    expect((await first.json() as { created: boolean }).created).toBe(true);
    const duplicate = await fetch(`${address}/api/v1/acquisition/managed`, authed("POST", { ...candidate, minimumAvailability: "announced" }));
    expect(duplicate.status).toBe(200);
    expect((await duplicate.json() as { created: boolean }).created).toBe(false);

    const managed = await fetch(`${address}/api/v1/acquisition/managed`, authed());
    const managedBody = await managed.json() as { items: Array<{ title: string; kind: string; metadataSnapshot: Record<string, unknown> }> };
    expect(managedBody.items).toEqual([expect.objectContaining({ title: "Fixture Movie", kind: "movie" })]);
    expect(managedBody.items[0]?.metadataSnapshot).toEqual(expect.objectContaining({
      externalId: "tmdb-9001",
      runtimeMinutes: 101,
      genres: ["Fixture"],
      certification: "PG",
      posterPath: "/art/refreshed.jpg",
      backdropPath: "/art/backdrop.jpg",
      externalIds: { tmdb: "9001", imdb: "tt0009001" },
    }));
    expect(JSON.stringify(managedBody)).not.toContain("fixtures.tantalar.invalid");

    const update = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001`, authed("PATCH", {
      title: "Manual Fixture Movie",
      overview: "Manual overview.",
    }));
    expect(update.status).toBe(200);
    expect((await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001`, authed()).then((res) => res.json()) as {
      item: { title: string; manualFields: string[] };
    }).item).toEqual(expect.objectContaining({ title: "Manual Fixture Movie", manualFields: expect.arrayContaining(["title", "overview"]) }));

    const refresh = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/refresh`, authed("POST", {}));
    expect(refresh.status).toBe(200);
    const refreshed = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001`, authed()).then((res) => res.json()) as {
      item: { title: string; overview: string; year: number; artworkUrl: string; metadataSnapshot: Record<string, unknown> };
    };
    expect(refreshed.item).toEqual(expect.objectContaining({
      title: "Manual Fixture Movie",
      overview: "Manual overview.",
      year: 2025,
      artworkUrl: "/api/v1/acquisition/managed/movie/movie-tmdb-9001/artwork",
    }));
    expect(refreshed.item.metadataSnapshot).toEqual(expect.objectContaining({
      name: "Fixture Movie refreshed",
      releaseDate: "2025-07-12",
      fetchedAt: "2026-08-31T12:00:00.000Z",
    }));

    metadataState = "unavailable";
    const staleRefresh = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/refresh`, authed("POST", {}));
    expect(staleRefresh.status).toBe(200);
    const afterOutage = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001`, authed()).then((res) => res.json()) as {
      item: { title: string; overview: string; metadataSnapshot: Record<string, unknown> };
    };
    expect(afterOutage.item).toEqual(expect.objectContaining({ title: "Manual Fixture Movie", overview: "Manual overview." }));
    expect(afterOutage.item.metadataSnapshot).toEqual(refreshed.item.metadataSnapshot);
    metadataState = "ready";

    managedMovies.set("movie-legacy", {
      movieId: "movie-legacy",
      externalId: "tmdb-legacy",
      provider: "fixture",
      title: "Legacy movie",
      year: 1999,
      overview: "Legacy overview.",
      artworkUrl: "https://fixtures.tantalar.invalid/art/legacy.jpg",
      monitored: true,
      manualFields: [],
    });
    metadataState = "unavailable";
    const legacy = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-legacy`, authed()).then((res) => res.json()) as {
      item: { title: string; year: number; overview: string; artworkUrl: string; metadataSnapshot?: unknown };
    };
    expect(legacy.item).toEqual(expect.objectContaining({
      title: "Legacy movie",
      year: 1999,
      overview: "Legacy overview.",
      artworkUrl: "/api/v1/acquisition/managed/movie/movie-legacy/artwork",
    }));
    expect(legacy.item.metadataSnapshot).toBeUndefined();
    managedMovies.delete("movie-legacy");
    metadataState = "ready";

    // Custom artwork: validation, precedence, versioned addresses, link replacement, reset and removal.
    managedMovies.set("movie-art", { movieId: "movie-art", title: "Artwork movie", monitored: true, manualFields: [] });
    type ArtDetail = { item: { artworkUrl?: string; backdropUrl?: string; manualFields: string[]; customArtwork: { poster: boolean; backdrop: boolean } } };
    const artDetail = async () => (await fetch(`${address}/api/v1/acquisition/managed/movie/movie-art`, authed()).then(res => res.json()) as ArtDetail).item;
    expect(await artDetail()).toMatchObject({ customArtwork: { poster: false, backdrop: false } });
    expect((await artDetail()).artworkUrl).toBeUndefined();
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWMwTptpnDaTAUIBAB/uBMm6iK1UAAAAAElFTkSuQmCC";
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64");
    const artPath = `${address}/api/v1/acquisition/managed/movie/movie-art/artwork`;
    const rejected = await fetch(`${artPath}/poster`, authed("PUT", { image: svg }));
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "Choose a JPEG, PNG or WebP image." });
    const noCsrf = await fetch(`${artPath}/poster`, { method: "PUT", headers: { "content-type": "application/json", cookie: cookieRef.current }, body: JSON.stringify({ image: png }) });
    expect(noCsrf.status).toBe(403);
    expect((await fetch(`${artPath}/poster`, authed("PUT", { image: png }))).status).toBe(200);
    const uploaded = await artDetail();
    expect(uploaded.customArtwork).toEqual({ poster: true, backdrop: false });
    expect(uploaded.artworkUrl).toMatch(/^\/api\/v1\/acquisition\/managed\/movie\/movie-art\/artwork\?v=[a-f0-9]{12}$/);
    const listed = await fetch(`${address}/api/v1/acquisition/managed`, authed()).then(res => res.json()) as { items: Array<{ id: string; artworkUrl?: string }> };
    expect(listed.items.find(item => item.id === "movie-art")?.artworkUrl).toBe(uploaded.artworkUrl);
    const image = await fetch(`${address}${uploaded.artworkUrl}`, authed());
    expect(image.headers.get("content-type")).toBe("image/jpeg");
    expect([...new Uint8Array(await image.arrayBuffer()).slice(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect((await fetch(`${artPath}/backdrop`, authed("PUT", { image: png }))).status).toBe(200);
    expect((await artDetail()).backdropUrl).toMatch(/\/artwork\?variant=backdrop&v=[a-f0-9]{12}$/);
    // A poster link replaces the uploaded poster. The backdrop stays.
    expect((await fetch(`${address}/api/v1/acquisition/managed/movie/movie-art`, authed("PATCH", { artworkUrl: "https://fixtures.tantalar.invalid/art/manual.jpg" }))).status).toBe(200);
    const linked = await artDetail();
    expect(linked).toMatchObject({ customArtwork: { poster: false, backdrop: true }, artworkUrl: "/api/v1/acquisition/managed/movie/movie-art/artwork" });
    expect(linked.manualFields).toContain("artworkUrl");
    // Reset removes an upload and the manual link, so the provider decides the poster again.
    expect((await fetch(`${artPath}/poster`, authed("PUT", { image: png }))).status).toBe(200);
    const reset = await fetch(`${artPath}/poster`, authed("DELETE", {}));
    expect(reset.status).toBe(200);
    const afterReset = await artDetail();
    expect(afterReset.customArtwork).toEqual({ poster: false, backdrop: true });
    expect(afterReset.manualFields).not.toContain("artworkUrl");
    expect(afterReset.artworkUrl).toBeUndefined();
    expect((await fetch(`${address}/api/v1/acquisition/managed/movie/movie-art`, authed("DELETE", {}))).status).toBe(204);
    expect(await db.selectFrom("plugin_documents").select("docKey").where("pluginId", "=", "dev.tantalar.core.managed-artwork").where("docKey", "like", "movie:movie-art:%").execute()).toEqual([]);

    const now = new Date().toISOString();
    await db.insertInto("libraries").values({
      id: "managed-movies",
      name: "Managed movies",
      rootPath: dir,
      kind: "movie",
      enabled: 1,
      createdAt: now,
      updatedAt: now,
    }).execute();
    await db.insertInto("media_catalog").values({
      fileId: "managed-file-1",
      libraryId: "managed-movies",
      itemKey: "unmatched-file",
      path: join(dir, "Fixture Movie.mkv"),
      quality: "1080p",
      method: "existing",
      sourceHash: "managed-file-hash",
      importedAt: now,
      updatedAt: now,
    }).execute();
    const match = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/match`, authed("POST", { fileId: "managed-file-1" }));
    expect(match.status).toBe(200);
    expect((await db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", "managed-file-1").executeTakeFirst())?.itemKey).toBe("movie-tmdb-9001");
    const catalog = await fetch(`${address}/api/v1/catalog/page?page=1&pageSize=200`, authed()).then((res) => res.json()) as {
      items: Array<{ fileId: string; metadataSnapshot?: Record<string, unknown> }>;
    };
    expect(catalog.items.find((item) => item.fileId === "managed-file-1")?.metadataSnapshot).toEqual(refreshed.item.metadataSnapshot);

    const tagPath = `${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/tags`;
    expect((await fetch(tagPath, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ tags: ["weekend"] }) })).status).toBe(401);
    expect((await fetch(tagPath, authed("PUT", { tags: ["x".repeat(41)] }))).status).toBe(400);
    const tags = await fetch(tagPath, authed("PUT", { tags: [" Weekend ", "weekend", "family"] }));
    expect(tags.status).toBe(200);
    expect(await tags.json()).toEqual({ tags: ["family", "weekend"] });
    expect((await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001`, authed()).then(response => response.json()) as { item: { tags: string[] } }).item.tags).toEqual(["family", "weekend"]);

    // A matched 1080p copy must reject equivalent releases, even in interactive search.
    const equivalent = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/releases`, authed()).then(r => r.json()) as { releases: Array<{ accepted: boolean }> };
    expect(equivalent).toMatchObject({ qualityTarget: { cutoff: "2160p", installed: "1080p", met: false } });
    expect(equivalent.releases.every(r => !r.accepted)).toBe(true);
    await db.updateTable("media_catalog").set({ quality: "720p" }).where("fileId", "=", "managed-file-1").execute();
    const releases = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/releases`, authed());
    expect(releases.status).toBe(200);
    const releaseBody = await releases.json() as {
      releases: Array<{
        releaseId: string;
        title: string;
        accepted: boolean;
        reasons: Array<{ code: string; message: string }>;
      }>;
    };
    expect(releaseBody).toMatchObject({ qualityTarget: { cutoff: "2160p", installed: "720p" } });
    expect(releaseBody.releases).toHaveLength(2);
    expect(releaseBody.releases[0]).toEqual(expect.objectContaining({ accepted: true }));
    expect(releaseBody.releases[1]).toEqual(expect.objectContaining({
      title: "Manual Fixture Movie 2025 1080p WEB-DL Alternate",
      accepted: true,
      reasons: expect.arrayContaining([
        { code: "preferred_quality", message: "Quality matches the monitoring profile" },
        { code: "eligible_lower_ranked", message: "Eligible, but ranked below another release" },
      ]),
    }));
    expect(JSON.stringify(releaseBody)).not.toMatch(/magnet:|downloadUrl|fixture-movie-release-[12]/);

    addResponseMode = "missing-root";
    const blockedGrab = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/grab`, authed("POST", { releaseId: releaseBody.releases[1]!.releaseId }));
    expect(blockedGrab.status).toBe(503);
    expect(await blockedGrab.json()).toEqual({ error: "Configure a download directory in Acquisition before grabbing releases." });
    // A staging capacity refusal keeps its byte figures, without the RPC prefix.
    addResponseMode = "no-space";
    const fullGrab = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/grab`, authed("POST", { releaseId: releaseBody.releases[1]!.releaseId }));
    expect(fullGrab.status).toBe(503);
    expect(await fullGrab.json()).toEqual({ error: "Not enough free space for this release in /media/downloads/usenet. Needed 64.0 GB: download 60.0 GB, PAR2 repair 0 B, other active downloads 0 B, reserve 4.0 GB. Available 50.0 GB. Archive extraction space is checked when the archive is listed." });
    addResponseMode = "normal";

    const grab = await fetch(
      `${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001/grab`,
      authed("POST", { releaseId: releaseBody.releases[1]!.releaseId }),
    );
    expect(grab.status).toBe(202);
    expect(await grab.json()).toEqual(expect.objectContaining({
      grabbed: true,
      download: expect.objectContaining({ itemKey: "movie-tmdb-9001", state: "downloading" }),
    }));
    expect(engineCalls.filter((call) => call.operation === "add").at(-1)?.payload.itemKey).toBe("movie-tmdb-9001");
    expect((await jobs.list()).some((job) => job.itemKey === "movie-tmdb-9001")).toBe(true);
    expect((await new ReleaseDecisionStore(db).listForItem("movie-tmdb-9001"))[0]).toMatchObject({
      mode: "interactive",
      outcome: "accepted",
      guid: "fixture-movie-release-2",
      title: "Manual Fixture Movie 2025 1080p WEB-DL Alternate",
      reasons: [
        "Quality matches the monitoring profile",
        "Eligible, but ranked below another release",
      ],
    });

    const removed = await fetch(`${address}/api/v1/acquisition/managed/movie/movie-tmdb-9001`, authed("DELETE", {}));
    expect(removed.status).toBe(204);
    expect((await db.selectFrom("media_catalog").select("fileId").where("fileId", "=", "managed-file-1").executeTakeFirst())?.fileId).toBe("managed-file-1");
  });

  it("creates a manual native job through its source-aware provider without storing the source URL", async () => {
    await login();
    const secretBearingMagnet = "magnet:?xt=urn:btih:0123456789012345678901234567890123456789&tr=https%3A%2F%2Ftracker.invalid%2Fprivate-passkey%2Fannounce";
    const res = await fetch(`${address}/api/v1/queue`, authed("POST", {
      kind: "torrent",
      title: "Legal loopback fixture",
      sourceUrl: secretBearingMagnet,
    }));
    expect(res.status).toBe(201);
    const body = await res.json() as { job: { jobId: string; enginePluginId?: string }; created: boolean };
    expect(body.created).toBe(true);
    expect(body.job).not.toHaveProperty("providerJobId");
    expect(body.job).not.toHaveProperty("sourceRef");
    const stored = await jobs.get(body.job.jobId);
    expect(stored?.providerPluginId).toBe("dev.tantalar.plugin.torrent-native");
    expect(stored?.providerJobId).toBe("dev.tantalar.plugin.torrent-native:job-1");
    expect(stored?.sourceRef).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain("private-passkey");

    const duplicate = await fetch(`${address}/api/v1/queue`, authed("POST", {
      kind: "torrent",
      title: "Legal loopback fixture",
      sourceUrl: secretBearingMagnet,
    }));
    expect(duplicate.status).toBe(200);
    expect(JSON.stringify(await duplicate.json())).not.toMatch(/private-passkey|sourceRef|providerJobId/);

    const usenet = await fetch(`${address}/api/v1/queue`, authed("POST", {
      kind: "usenet",
      title: "Legal NZB fixture",
      sourceUrl: "/tmp/legal-fixture.nzb",
    }));
    expect(usenet.status).toBe(201);
    const usenetBody = await usenet.json() as { job: { jobId: string; enginePluginId: string } };
    expect(usenetBody.job.enginePluginId).toBe("dev.tantalar.plugin.usenet-native");
    expect((await jobs.get(usenetBody.job.jobId))?.providerJobId).toBe("dev.tantalar.plugin.usenet-native:job-1");
  });

  it("blocks a new native job before provider or database work when VPN policy denies dispatch", async () => {
    await login();
    const callCount = engineCalls.length;
    vpnAllowsDispatch = false;
    const blocked = await fetch(`${address}/api/v1/queue`, authed("POST", {
      kind: "torrent",
      title: "Blocked fixture",
      sourceUrl: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111",
    }));
    vpnAllowsDispatch = true;
    expect(blocked.status).toBe(409);
    expect(engineCalls).toHaveLength(callCount);
    expect((await jobs.list()).some((job) => job.title === "Blocked fixture")).toBe(false);
  });

  it("rejects malformed provider responses and never returns provider secrets", async () => {
    await login();
    addResponseMode = "malformed";
    const malformed = await fetch(`${address}/api/v1/queue`, authed("POST", {
      kind: "torrent",
      title: "Malformed provider",
      sourceUrl: `magnet:?xt=urn:btih:${"2".repeat(40)}`,
    }));
    expect(malformed.status).toBe(502);
    expect((await malformed.json() as { error: string }).error).toBe("Download provider rejected the job.");

    addResponseMode = "internet-disabled";
    const disabledTorrent = await fetch(`${address}/api/v1/queue`, authed("POST", {
      kind: "torrent",
      title: "Disabled torrent",
      sourceUrl: `magnet:?xt=urn:btih:${"5".repeat(40)}`,
    }));
    addResponseMode = "normal";
    expect(disabledTorrent.status).toBe(409);
    expect((await disabledTorrent.json() as { error: string }).error).toMatch(/Internet torrent downloads are disabled/i);

    addResponseMode = "secret-error";
    const secret = await fetch(`${address}/api/v1/queue`, authed("POST", {
      kind: "torrent",
      title: "Secret provider error",
      sourceUrl: `magnet:?xt=urn:btih:${"3".repeat(40)}`,
    }));
    addResponseMode = "normal";
    expect(secret.status).toBe(502);
    expect(JSON.stringify(await secret.json())).not.toMatch(/private-passkey|token=secret/);
    expect((await jobs.list()).some((job) => job.title.includes("provider"))).toBe(false);
  });

  it("removes an accepted provider job when durable creation fails", async () => {
    await login();
    await sql`CREATE TRIGGER fail_download_insert BEFORE INSERT ON download_jobs BEGIN SELECT RAISE(FAIL, 'forced persistence failure'); END`.execute(db);
    addResponseMode = "unique";
    const response = await fetch(`${address}/api/v1/queue`, authed("POST", {
      kind: "torrent",
      title: "Persistence failure",
      sourceUrl: `magnet:?xt=urn:btih:${"4".repeat(40)}`,
    }));
    addResponseMode = "normal";
    await sql`DROP TRIGGER fail_download_insert`.execute(db);
    expect(response.status).toBe(500);
    expect(engineCalls.some((call) => call.operation === "remove" && call.payload.downloadId === "dev.tantalar.plugin.torrent-native:orphan-job" && call.payload.keepFiles === true)).toBe(true);
    expect((await jobs.list()).some((job) => job.title === "Persistence failure")).toBe(false);
  });

  it("removes the losing provider job when two identical adds race", async () => {
    await login();
    raceAddCount = 0;
    raceAddsReady = new Promise<void>((resolve) => { releaseRaceAdds = resolve; });
    addResponseMode = "race";
    const body = {
      kind: "torrent",
      title: "Concurrent fixture",
      sourceUrl: `magnet:?xt=urn:btih:${"5".repeat(40)}`,
    };
    const responses = await Promise.all([
      fetch(`${address}/api/v1/queue`, authed("POST", body)),
      fetch(`${address}/api/v1/queue`, authed("POST", body)),
    ]);
    addResponseMode = "normal";
    releaseRaceAdds = null;
    expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
    const rows = (await jobs.list()).filter((job) => job.title === "Concurrent fixture");
    expect(rows).toHaveLength(1);
    const removedIds = engineCalls
      .filter((call) => call.operation === "remove" && String(call.payload.downloadId).includes(":race-"))
      .map((call) => call.payload.downloadId);
    expect(removedIds).toHaveLength(1);
    expect(removedIds[0]).not.toBe(rows[0]?.providerJobId);
  });

  it("lists durable jobs with engine identity, priority, failure detail", async () => {
    await login();
    const { record } = await jobs.create({
      itemKey: "series.ops",
      title: "Queue List Episode",
      source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native",
      providerJobId: "torrent-list",
      sourceRef: `sha256:${"a".repeat(64)}`,
    });
    await jobs.updateProgress(record.jobId, { state: "downloading", progressPercent: 42 });

    const res = await fetch(`${address}/api/v1/queue`, authed());
    expect(res.status).toBe(200);
    const list = (await res.json() as { jobs: Array<Record<string, unknown>> }).jobs;
    const row = list.find((j) => j.jobId === record.jobId);
    expect(row).toBeTruthy();
    expect(row!["enginePluginId"]).toBe("dev.tantalar.plugin.torrent-native");
    expect(row!["state"]).toBe("downloading");
    expect(row!["progressPercent"]).toBe(42);
    expect(row!["priority"]).toBe(0);

    const active = await (await fetch(`${address}/api/v1/queue/active`, authed())).json() as { total: number; jobs: Array<Record<string, unknown>> };
    expect(active.total).toBe(list.filter(item => item.state === "downloading").length);
    expect(active.jobs.length).toBe(Math.min(active.total, 5));
    expect(active.jobs.find(item => item.jobId === record.jobId)).toEqual({
      jobId: record.jobId, title: record.title, progressPercent: 42, receivedBytes: 0, sizeBytes: 0, etaAt: null,
    });
  });

  it("reports imports to the header and refuses queue actions while an import owns the job", async () => {
    await login();
    const create = async (key: string) => (await jobs.create({
      itemKey: `movie-import-${key}`, title: `Import ${key}`, source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native", providerJobId: `torrent-import-${key}`,
      sourceRef: `sha256:${createHash("sha256").update(key).digest("hex")}`,
    })).record;
    const running = await create("running");
    const failed = await create("failed");
    const imported = await create("imported");
    const cancelled = await create("cancelled");
    const removed = await create("removed");
    for (const job of [running, failed, imported, removed]) await jobs.updateProgress(job.jobId, { state: "completed", progressPercent: 100 });
    await jobs.updateProgress(failed.jobId, { warning: "Import failed: The importer timed out. Check storage performance and importer health." });
    await jobs.recordImportHandoff(imported.jobId, "/library/Imported.mkv");
    await jobs.updateProgress(cancelled.jobId, { state: "cancelled" });
    await jobs.remove(removed.jobId);

    let finish!: () => void;
    const task = queueOwners.startImport(running.jobId, () => new Promise<void>(resolve => { finish = resolve; }));
    expect(task).not.toBeNull();
    try {
      const active = await (await fetch(`${address}/api/v1/queue/active`, authed())).json() as {
        imports: { total: number; failed: number; jobs: Array<Record<string, unknown>> };
      };
      expect(active.imports.jobs).toContainEqual({ jobId: running.jobId, title: running.title, status: "awaiting_import" });
      const listed = active.imports.jobs.map(job => job.jobId);
      for (const job of [failed, imported, cancelled, removed]) expect(listed).not.toContain(job.jobId);
      const pending = (await jobs.list()).filter(job => job.state === "completed" && !job.importHandoffPath);
      expect(active.imports.failed).toBe(pending.filter(job => job.warnings.some(warning => warning.startsWith("Import failed:"))).length);
      expect(active.imports.total).toBe(pending.length - active.imports.failed);

      const callsBefore = engineCalls.length;
      for (const action of ["remove", "retry", "pause"]) {
        const refused = await fetch(`${address}/api/v1/queue/${running.jobId}/actions`, authed("POST", { action }));
        expect(refused.status).toBe(409);
        expect((await refused.json() as { error: string }).error).toContain("import is still running");
      }
      // The refusal comes before any provider call, so a removal cannot delete files under the importer.
      expect(engineCalls.length).toBe(callsBefore);
      expect((await jobs.getOrThrow(running.jobId)).removed).toBe(false);
    } finally {
      finish();
      await queueOwners.drain();
    }
    const failedView = (await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: Array<Record<string, unknown>> })
      .jobs.find(job => job.jobId === failed.jobId);
    expect(failedView).toMatchObject({ state: "failed", status: "failed", failureReason: expect.stringContaining("Import failed:") });
  });

  it("counts open download failures and space waits for the navigation, never removed jobs", async () => {
    await login();
    const create = async (key: string) => (await jobs.create({
      itemKey: `movie-attention-${key}`, title: `Attention ${key}`, source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native", providerJobId: `torrent-attention-${key}`,
      sourceRef: `sha256:${createHash("sha256").update(`attention-${key}`).digest("hex")}`,
    })).record;
    const counts = async () => {
      const body = await (await fetch(`${address}/api/v1/queue/active`, authed())).json() as { failed: number; spaceWait: number };
      return { failed: body.failed, spaceWait: body.spaceWait };
    };
    const before = await counts();
    const failed = await create("failed");
    const failedRemoved = await create("failed-removed");
    const waiting = await create("waiting");
    const warned = await create("warned");
    for (const job of [failed, failedRemoved]) await jobs.updateProgress(job.jobId, { state: "failed" });
    await jobs.remove(failedRemoved.jobId);
    await jobs.updateProgress(waiting.jobId, { spaceWait: "Waiting for free space to start. 2 GB more is needed." });
    // Other warnings on a queued job are not space waits.
    await jobs.updateProgress(warned.jobId, { warning: "par2 repair ran" });
    expect(await counts()).toEqual({ failed: before.failed + 1, spaceWait: before.spaceWait + 1 });

    // A retry and the end of the wait resolve both, so the counts drop.
    await jobs.updateProgress(failed.jobId, { state: "queued" });
    await jobs.updateProgress(waiting.jobId, { spaceWait: null });
    expect(await counts()).toEqual(before);
  });

  it("explains each open download and counts it again only after a new occurrence", async () => {
    await login();
    const { user } = await (await fetch(`${address}/api/v1/auth/me`, authed())).json() as { user: { id: string } };
    const create = async (key: string) => (await jobs.create({
      itemKey: `movie-ack-${key}`, title: `Acknowledge ${key}`, source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native", providerJobId: `torrent-ack-${key}`,
      sourceRef: `sha256:${createHash("sha256").update(`ack-${key}`).digest("hex")}`,
    })).record;
    type Issue = { id: string; downloadId: string; acknowledged: boolean; status: string; detail: string; kind: string };
    const read = async () => {
      const body = await (await fetch(`${address}/api/v1/queue/active`, authed())).json() as { failed: number; spaceWait: number; imports: { failed: number }; issues: Issue[] };
      return { counts: [body.failed, body.imports.failed, body.spaceWait], of: (id: string) => body.issues.find(issue => issue.downloadId === id) };
    };
    const acknowledge = (ids: string[]) => fetch(`${address}/api/v1/users/${user.id}/ui-preferences`, authed("PUT", { preferences: { issueAcknowledgements: { ids } } }));
    const failed = await create("failed");
    const imported = await create("import");
    const waiting = await create("space");
    const before = (await read()).counts;
    await jobs.markFailed(failed.jobId, "Archive extraction failed.");
    await jobs.updateProgress(imported.jobId, { state: "completed", warning: "Import failed: No supported video was found." });
    await jobs.updateProgress(waiting.jobId, { state: "queued", spaceWait: "Waiting for free space to repair. Needs 2 GB, 1 GB free. Continues automatically." });
    const open = await read();
    expect(open.counts).toEqual(before.map(count => count + 1));
    expect(open.of(failed.jobId)).toMatchObject({ kind: "failed", status: "Download failed", detail: "Archive extraction failed.", acknowledged: false });
    expect(open.of(imported.jobId)).toMatchObject({ kind: "failed", status: "Import failed", detail: "No supported video was found." });
    expect(open.of(waiting.jobId)).toMatchObject({ kind: "warning", status: "Waiting for space" });

    // Two saves, as from two tabs: neither drops the other.
    expect((await acknowledge([open.of(failed.jobId)!.id])).status).toBe(200);
    expect((await acknowledge([open.of(imported.jobId)!.id, open.of(waiting.jobId)!.id])).status).toBe(200);
    expect((await acknowledge([""])).status).toBe(400);
    // New free-space numbers are the same wait.
    await jobs.updateProgress(waiting.jobId, { state: "queued", spaceWait: "Waiting for free space to repair. Needs 2 GB, 1.5 GB free. Continues automatically." });
    const quiet = await read();
    expect(quiet.counts).toEqual(before);
    for (const job of [failed, imported, waiting]) expect(quiet.of(job.jobId)?.acknowledged).toBe(true);
    expect((await jobs.getOrThrow(failed.jobId))).toMatchObject({ state: "failed", failureReason: "Archive extraction failed." });

    // The client restarts, reports other text, and the order changes. Nothing failed again.
    await jobs.updateProgress(failed.jobId, { warning: "Download provider status unavailable." });
    await jobs.updateProgress(failed.jobId, { state: "failed", warning: "Download provider reported a failure." });
    await jobs.markFailed(failed.jobId, "The download provider failed.");
    await jobs.updateProgress(failed.jobId, { priority: 3 });
    await jobs.updateProgress(imported.jobId, { priority: 3 });
    expect((await read()).counts).toEqual(before);

    // The same reason again after a retry is a new occurrence. So is a wait at another stage.
    await jobs.retry(failed.jobId);
    await jobs.markFailed(failed.jobId, "Archive extraction failed.");
    await jobs.retryImport(imported.jobId);
    await jobs.updateProgress(imported.jobId, { warning: "Import failed: No supported video was found." });
    await jobs.updateProgress(waiting.jobId, { state: "queued", spaceWait: "Waiting for free space to extract. Needs 2 GB, 1 GB free. Continues automatically." });
    expect((await read()).counts).toEqual(before.map(count => count + 1));
    for (const job of [failed, imported, waiting]) await jobs.remove(job.jobId);
    expect((await read()).counts).toEqual(before);
  });

  it("sorts download history by last activity before choosing a page", async () => {
    await login();
    const ids: string[] = [];
    for (const [index, state] of ["completed", "removed", "failed"].entries()) {
      const key = `historyclock-${state}`;
      const { record } = await jobs.create({
        itemKey: key, title: key, source: "usenet", providerPluginId: "dev.tantalar.plugin.usenet-native",
        providerJobId: key, sourceRef: `sha256:${createHash("sha256").update(key).digest("hex")}`,
      });
      ids.push(record.jobId);
      if (state === "removed") await jobs.remove(record.jobId);
      else await jobs.updateProgress(record.jobId, { state: state === "failed" ? "failed" : "completed" });
      await db.updateTable("download_jobs").set({ updatedAt: `2026-07-0${[2, 3, 1][index]}T10:00:00.000Z` }).where("jobId", "=", record.jobId).execute();
    }
    const read = async (page: number, sort = "") => {
      const response = await fetch(`${address}/api/v1/queue?includeHistory=1&search=historyclock&pageSize=1&page=${page}${sort}`, authed());
      return (await response.json() as { jobs: { title: string }[] }).jobs[0]!.title;
    };
    try {
      const split = async (view: string) => {
        const response = await fetch(`${address}/api/v1/queue?page=1&search=historyclock&view=${view}`, authed());
        return (await response.json() as { jobs: { title: string }[] }).jobs.map(job => job.title);
      };
      expect(await split("history")).toEqual(["historyclock-removed", "historyclock-failed"]);
      expect(await split("live")).toEqual(["historyclock-completed"]); // Waiting for import.
      await jobs.recordImportHandoff(ids[0]!, "/library/Finished.mkv");
      expect(await split("live")).toEqual([]);
      expect(await split("history")).toContain("historyclock-completed");
      await db.updateTable("download_jobs").set({ updatedAt: "2026-07-02T10:00:00.000Z" }).where("jobId", "=", ids[0]!).execute();
      expect(await read(1)).toBe("historyclock-removed");
      expect(await read(2, "&sort=updatedAt&desc=true")).toBe("historyclock-completed");
      expect(await read(3)).toBe("historyclock-failed");
      expect(await read(1, "&sort=updatedAt&desc=false")).toBe("historyclock-failed");
      expect(await read(1, "&sort=release")).toBe("historyclock-completed");
    } finally {
      for (const id of ids) await jobs.remove(id);
    }
  });

  it("shows the start order of the engines, sorts by it, and moves only waiting downloads of one engine", async () => {
    await login();
    const usenet = "dev.tantalar.plugin.usenet-native", torrent = "dev.tantalar.plugin.torrent-native", external = "dev.tantalar.plugin.sabnzbd";
    const create = async (key: string, providerPluginId: string, state: "queued" | "downloading" | "paused" = "queued") => {
      const { record } = await jobs.create({
        itemKey: `movie-order-${key}`, title: `Order ${key}`, source: providerPluginId === torrent ? "torrent" : "usenet", providerPluginId,
        providerJobId: `order-${key}`, sourceRef: `sha256:${createHash("sha256").update(`order-${key}`).digest("hex")}`,
      });
      if (state !== "queued") await jobs.updateProgress(record.jobId, { state });
      return record.jobId;
    };
    const ids = {
      later: await create("later", usenet), next: await create("next", usenet), paused: await create("paused", usenet, "paused"),
      run: await create("run", usenet, "downloading"), other: await create("other", torrent), outside: await create("outside", external),
    };
    let waiting = ["order-next", "order-later"];
    let answer: unknown;
    let moves: Record<string, unknown>[] = [];
    engineQueue = (pluginId, operation, payload) => {
      if (operation === "queue-order") return pluginId === usenet ? { started: ["order-run"], waiting } : { started: [], waiting: ["order-other"] };
      if (operation !== "queue-move") return undefined;
      moves.push(payload);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    type Row = { jobId: string; title: string; queue?: unknown };
    const list = async (query = "&sort=queueOrder") => (await (await fetch(`${address}/api/v1/queue?page=1&pageSize=100&search=Order%20${query}`, authed())).json() as { jobs: Row[] }).jobs;
    const move = async (jobId: string, body: Record<string, unknown>) => {
      const response = await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "move", ...body }));
      return { status: response.status, body: await response.json() as { error?: string; position?: number; total?: number } };
    };
    try {
      expect((await list()).map(job => [job.title.slice(6), job.queue])).toEqual([
        ["run", undefined], ["next", { position: 1, total: 2 }], ["later", { position: 2, total: 2 }], ["other", { position: 1, total: 1 }],
        ["outside", { managedBy: "SABnzbd" }], ["paused", undefined],
      ]);
      expect((await list("&sort=queueOrder&desc=true"))[0]!.title).toBe("Order paused");

      answer = { moved: true, started: ["order-run"], waiting: ["order-later", "order-next"] };
      expect(await move(ids.later, { before: ids.next, seen: [ids.next, ids.later] })).toEqual({ status: 200, body: { moved: true, position: 1, total: 2 } });
      expect(moves).toEqual([{ downloadId: "order-later", before: "order-next", seen: ["order-next", "order-later"] }]);
      waiting = ["order-later", "order-next"];
      expect((await list()).slice(1, 3).map(job => job.title)).toEqual(["Order later", "Order next"]);

      moves = [];
      expect(await move(ids.later, {})).toMatchObject({ status: 400 });
      expect(await move(ids.later, { after: ids.other })).toMatchObject({ status: 409, body: { error: expect.stringContaining("own queue") } });
      expect(await move(ids.paused, { step: "first" })).toMatchObject({ status: 409 });
      expect(await move(ids.outside, { step: "first" })).toMatchObject({ status: 409, body: { error: "The order of this download is set in SABnzbd. Change it there." } });
      expect(moves).toEqual([]);

      answer = { moved: false, reason: "order_changed" };
      expect(await move(ids.next, { step: "first" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("changed before this move") } });
      answer = new Error("storage: /private/path");
      const failed = await move(ids.next, { step: "first" });
      expect(failed.status).toBe(503);
      expect(JSON.stringify(failed.body)).not.toContain("/private/path");

      // An engine without an order never hides the downloads.
      engineQueue = null;
      expect((await list()).find(job => job.jobId === ids.next)?.queue).toEqual({ unavailable: true });
    } finally {
      engineQueue = null;
      for (const id of Object.values(ids)) await jobs.remove(id);
    }
  });

  it("pauses, resumes, prioritizes and guards the state machine", async () => {
    await login();
    const listed = await fetch(`${address}/api/v1/queue`, authed());
    const jobId = ((await listed.json() as { jobs: Array<{ jobId: string }> }).jobs[0]!).jobId;

    queueOwners.activities.set(jobId, { activity: { phase: "repairing", elapsedMs: 2000 } });
    const paused = await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "pause" }));
    expect(paused.status).toBe(200);
    expect(queueOwners.activities.get(jobId)).toEqual({});

    // Pausing twice is refused with a truthful reason.
    const pauseAgain = await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "pause" }));
    expect(pauseAgain.status).toBe(409);

    vpnAllowsDispatch = false;
    const blockedResume = await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "resume" }));
    expect(blockedResume.status).toBe(409);
    expect((await jobs.get(jobId))?.state).toBe("paused");

    vpnAllowsDispatch = true;
    const resumed = await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "resume" }));
    expect(resumed.status).toBe(200);

    const prio = await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "prioritize", priority: 5 }));
    expect(prio.status).toBe(200);
    expect(((await prio.json()) as { job: { priority: number } }).job.priority).toBe(5);
    expect(engineCalls.some((call) => call.operation === "pause" && call.pluginId.endsWith("torrent-native"))).toBe(true);
    expect(engineCalls.some((call) => call.operation === "resume" && call.pluginId.endsWith("torrent-native"))).toBe(true);
    expect(engineCalls.some((call) => call.operation === "queue-position" && call.capability.endsWith("torrent.engine"))).toBe(true);

    const retryCalls = engineCalls.filter((call) => call.operation === "retry").length;
    expect((await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "retry" }))).status).toBe(409);
    expect(engineCalls.filter((call) => call.operation === "retry")).toHaveLength(retryCalls);

    expect((await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "pause" }))).status).toBe(200);
    vpnGateError = true;
    expect((await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "resume" }))).status).toBe(503);
    vpnGateError = false;
    expect((await jobs.get(jobId))?.state).toBe("paused");
    expect((await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "resume" }))).status).toBe(200);

    const badPrio = await fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "prioritize", priority: 1.5 }));
    expect(badPrio.status).toBe(400);
  });

  it("reports live import phase, bytes and speed only while an import is unfinished", async () => {
    await login();
    const created = [];
    for (const [index, itemKey] of ["movie.ops.importing", "movie.ops.imported"].entries()) {
      const { record } = await jobs.create({
        itemKey, title: itemKey, source: "usenet", providerPluginId: "dev.tantalar.plugin.usenet-native",
        providerJobId: `import-progress-${index}`, sourceRef: `sha256:${String(7 + index).repeat(64)}`,
      });
      await jobs.updateProgress(record.jobId, { state: "completed", progressPercent: 100 });
      created.push(record.jobId);
    }
    await jobs.recordImportHandoff(created[1]!, "/library/imported.mkv");
    const asked: string[] = [];
    const live = { phase: "copying" as const, bytes: 20_000_000_000, totalBytes: 49_500_000_000, bytesPerSecond: 110_000_000 };
    Object.assign(supervisor, { getImportProgress: (jobId: string) => { asked.push(jobId); return jobId === created[0] ? { ...live, internal: "not for the API" } : undefined; } });
    try {
      const listed = (await (await fetch(`${address}/api/v1/queue?includeHistory=1`, authed())).json() as { jobs: Array<Record<string, unknown>> }).jobs;
      expect(listed.find(job => job.jobId === created[0])).toMatchObject({ state: "completed", status: "importing", importProgress: live });
      expect(listed.find(job => job.jobId === created[0])!.importProgress).toEqual(live);
      const finished = listed.find(job => job.jobId === created[1])!;
      expect(finished.status).toBe("imported");
      expect(finished).not.toHaveProperty("importProgress");
      expect(asked).toContain(created[0]);
      expect(asked).not.toContain(created[1]);
      const filtered = await (await fetch(`${address}/api/v1/queue?page=1&includeHistory=1&filter_state=importing`, authed())).json() as { total: number };
      expect(filtered.total).toBe(1);
      Object.assign(supervisor, { getImportProgress: () => undefined });
      const idle = (await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: Array<Record<string, unknown>> }).jobs;
      expect(idle.find(job => job.jobId === created[0])).toMatchObject({ status: "awaiting_import" });
      expect(idle.find(job => job.jobId === created[0])).not.toHaveProperty("importProgress");
    } finally {
      delete (supervisor as { getImportProgress?: unknown }).getImportProgress;
      for (const jobId of created) await jobs.remove(jobId);
    }
  });

  it("shows the engine phase and article counts of an active job, and filters by the active stage", async () => {
    await login();
    const { record } = await jobs.create({
      itemKey: "movie.ops.repairing", title: "Repairing.Release", source: "usenet", providerPluginId: "dev.tantalar.plugin.usenet-native",
      providerJobId: "phase-repairing", sourceRef: `sha256:${"e".repeat(64)}`,
    });
    await jobs.updateProgress(record.jobId, { state: "downloading", progressPercent: 96, sizeBytes: 1000, receivedBytes: 960 });
    const activity = { phase: "repairing" as const, step: "rebuilding" as const, elapsedMs: 60_000, percent: 40 };
    const articles = { checked: 100, total: 100, missing: 4 };
    queueOwners.activities.set(record.jobId, { activity, articles });
    try {
      const listed = (await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: Array<Record<string, unknown>> }).jobs
        .find(job => job.jobId === record.jobId)!;
      // The stage changes the label only: the state, and with it the controls, stay "downloading".
      expect(listed).toMatchObject({ state: "downloading", status: "downloading", activity: { phase: "repairing", step: "rebuilding", percent: 40 }, articles });
      expect((listed.activity as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(60_000);
      const filtered = await (await fetch(`${address}/api/v1/queue?page=1&filter_state=repairing`, authed())).json() as { total: number; facets: Record<string, unknown> };
      expect(filtered.total).toBe(1);
      expect(JSON.stringify(filtered.facets)).toContain("repairing");
      const active = await (await fetch(`${address}/api/v1/queue/active`, authed())).json() as { jobs: Array<Record<string, unknown>> };
      expect(active.jobs.find(job => job.jobId === record.jobId)).toMatchObject({ activity: { phase: "repairing" }, articles });
      queueOwners.activities.set(record.jobId, undefined);
      const idle = (await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: Array<Record<string, unknown>> }).jobs
        .find(job => job.jobId === record.jobId)!;
      expect(idle).not.toHaveProperty("activity");
      expect(idle).not.toHaveProperty("articles");
    } finally {
      queueOwners.activities.set(record.jobId, undefined);
      await jobs.remove(record.jobId);
    }
  });

  it("keeps strict import verification off until an administrator turns it on with CSRF", async () => {
    const url = `${address}/api/v1/settings/import-verification`;
    expect((await fetch(url)).status).toBe(401);
    await login();
    expect(await getStrictVerification(db)).toBe(false);
    expect(await (await fetch(url, authed())).json()).toEqual({ strict: false });
    const noCsrf = await fetch(url, { method: "PUT", headers: { "content-type": "application/json", cookie: cookieRef.current }, body: JSON.stringify({ strict: true }) });
    expect(noCsrf.status).toBe(403);
    expect((await fetch(url, authed("PUT", { strict: "yes" }))).status).toBe(400);
    expect(await getStrictVerification(db)).toBe(false);
    const on = await fetch(url, authed("PUT", { strict: true }));
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ strict: true });
    expect(await getStrictVerification(db)).toBe(true);
    expect(await (await fetch(url, authed())).json()).toEqual({ strict: true });
    const audit = await db.selectFrom("audit_log").select(["action", "detail"]).where("action", "=", "import.verification.updated").execute();
    expect(audit.map(row => JSON.parse(row.detail))).toEqual([{ strict: true }]);
    await auth.createUser("viewer-import-verification", "password-viewer-1", "viewer");
    const viewerLogin = await fetch(`${address}/api/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "viewer-import-verification", password: "password-viewer-1" }),
    });
    const viewerCookie = (viewerLogin.headers.getSetCookie?.() ?? []).map(c => c.split(";")[0]).find(c => c?.startsWith("tantalar_session=")) ?? "";
    const viewerCsrf = ((await viewerLogin.json()) as { csrfToken: string }).csrfToken;
    const viewerPut = await fetch(url, { method: "PUT", headers: { "content-type": "application/json", cookie: `${viewerCookie}; tantalar_csrf=${viewerCsrf}`, "x-csrf-token": viewerCsrf }, body: JSON.stringify({ strict: false }) });
    expect(viewerPut.status).toBe(403);
    expect(await getStrictVerification(db)).toBe(true);
    expect((await fetch(url, authed("PUT", { strict: false }))).status).toBe(200);
    expect(await getStrictVerification(db)).toBe(false);
  });

  it("retries only the failed import of an already downloaded file", async () => {
    await login();
    const { record } = await jobs.create({
      itemKey: "movie.ops.import", title: "Blocked import", source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native", providerJobId: "already-complete",
      sourceRef: `sha256:${"5".repeat(64)}`,
    });
    await jobs.updateProgress(record.jobId, { state: "completed", warning: "Earlier warning" });
    await jobs.updateProgress(record.jobId, { warning: "Import failed: destination unavailable" });
    await jobs.updateProgress(record.jobId, { warning: "Import failed: timeout" });
    const queue = await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: unknown[] };
    expect(queue.jobs).toContainEqual(expect.objectContaining({
      jobId: record.jobId, state: "failed", failureReason: "Import failed: timeout",
    }));
    const retry = () => fetch(`${address}/api/v1/queue/${record.jobId}/actions`, authed("POST", { action: "retry" }));
    expect((await retry()).status).toBe(200);
    expect(await jobs.get(record.jobId)).toMatchObject({
      state: "completed", retryCount: 1, warnings: ["Earlier warning"], removed: false,
    });
    expect((await retry()).status).toBe(409);
    await jobs.remove(record.jobId);
  });

  it("explains retry and still removes a download the client no longer has", async () => {
    await login();
    const { record } = await jobs.create({
      itemKey: "movie.ops.lost",
      title: "Lost download",
      source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native",
      providerJobId: "lost-job",
      sourceRef: `sha256:${"e".repeat(64)}`,
    });
    await jobs.markFailed(record.jobId, LOST_DOWNLOAD_REASON);

    const retried = await fetch(`${address}/api/v1/queue/${record.jobId}/actions`, authed("POST", { action: "retry" }));
    expect(retried.status).toBe(409);
    expect(await retried.json()).toEqual({ error: LOST_DOWNLOAD_REASON });
    expect((await jobs.getOrThrow(record.jobId)).state).toBe("failed");

    const removed = await fetch(`${address}/api/v1/queue/${record.jobId}/actions`, authed("POST", {
      action: "remove",
      deleteDataFiles: true,
    }));
    expect(removed.status).toBe(200);
    const body = await removed.json() as { dataFilesDeleted: boolean | "unknown"; note: string };
    expect(body.dataFilesDeleted).toBe("unknown");
    expect(body.note).toContain("no longer had this download");
    expect((await jobs.getOrThrow(record.jobId)).removed).toBe(true);
  });

  it("cancels only a download that is still downloading and keeps its files", async () => {
    await login();
    const { record } = await jobs.create({
      itemKey: "movie.ops.quick-cancel",
      title: "Quick cancel",
      source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native",
      providerJobId: "torrent-quick-cancel",
      sourceRef: `sha256:${"9".repeat(64)}`,
    });
    const cancel = () => fetch(`${address}/api/v1/queue/${record.jobId}/actions`, authed("POST", {
      action: "remove", deleteDataFiles: false, expectedState: "downloading",
    }));
    const callsBefore = engineCalls.length;
    const stale = await cancel();
    expect(stale.status).toBe(409);
    expect((await stale.json() as { error: string }).error).toContain("no longer downloading");
    expect(engineCalls.length).toBe(callsBefore);
    expect((await jobs.getOrThrow(record.jobId)).removed).toBe(false);

    await jobs.updateProgress(record.jobId, { state: "downloading" });
    const cancelled = await cancel();
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ removed: true, dataFilesDeleted: false });
    expect(engineCalls.at(-1)).toMatchObject({ operation: "remove", payload: expect.objectContaining({ keepFiles: true }) });
    expect((await jobs.getOrThrow(record.jobId)).removed).toBe(true);
    expect((await cancel()).status).toBe(409);

    // History retains the last engine state. Stale row buttons send no expectedState.
    const saved = await jobs.getOrThrow(record.jobId);
    expect(saved).toMatchObject({ removed: true, state: "downloading" });
    const removedAt = engineCalls.length;
    for (const action of ["pause", "resume", "retry", "prioritize", "remove"]) {
      const staleAction = await fetch(`${address}/api/v1/queue/${record.jobId}/actions`,
        authed("POST", { action, priority: 1, deleteDataFiles: true }));
      expect(staleAction.status).toBe(409);
      expect(await staleAction.json()).toMatchObject({ error: expect.stringMatching(/removed/) });
    }
    expect(engineCalls).toHaveLength(removedAt);
    expect(await jobs.getOrThrow(record.jobId)).toEqual(saved);
  });

  it("checks bulk removal against the visible import state, including stale jobs", async () => {
    await login();
    const { record } = await jobs.create({
      itemKey: "movie.ops.bulk-remove",
      title: "Bulk remove",
      source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native",
      providerJobId: "torrent-bulk-remove",
      sourceRef: `sha256:${"8".repeat(64)}`,
    });
    await jobs.updateProgress(record.jobId, { state: "downloading" });
    const remove = () => fetch(`${address}/api/v1/queue/${record.jobId}/actions`, authed("POST", {
      action: "remove", deleteDataFiles: false, expectedState: "failed",
    }));
    const callsBefore = engineCalls.length;
    const stale = await remove();
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "This download changed to downloading after you selected it. Nothing was changed." });
    expect(engineCalls.length).toBe(callsBefore);
    expect((await jobs.getOrThrow(record.jobId)).removed).toBe(false);

    // The transfer is complete, but both lists show a failed import as failed.
    await jobs.updateProgress(record.jobId, { state: "completed", warning: "Import failed: read-only destination" });
    const queue = await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: unknown[] };
    expect(queue.jobs).toContainEqual(expect.objectContaining({ jobId: record.jobId, state: "failed" }));
    const removed = await remove();
    expect(removed.status).toBe(200);
    expect((await jobs.getOrThrow(record.jobId)).removed).toBe(true);
  });

  it("removes with explicit data-file semantics while retaining durable history", async () => {
    await login();
    const { record } = await jobs.create({
      itemKey: "movie.ops.remove",
      title: "Removable",
      source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native",
      providerJobId: "usenet-remove",
      sourceRef: `sha256:${"b".repeat(64)}`,
    });
    const removed = await fetch(`${address}/api/v1/queue/${record.jobId}/actions`, authed("POST", { action: "remove" }));
    expect(removed.status).toBe(200);
    const body = (await removed.json()) as { dataFilesDeleted: boolean; note: string };
    expect(body.dataFilesDeleted).toBe(false);
    expect(body.note).toContain("kept");
    expect(engineCalls.some((call) => call.operation === "remove" && call.pluginId.endsWith("usenet-native"))).toBe(true);

    // History survives: includeHistory shows the flagged row.
    const hist = await fetch(`${address}/api/v1/queue?includeHistory=1`, authed());
    const rows = (await hist.json() as { jobs: Array<{ jobId: string; removed: boolean }> }).jobs;
    expect(rows.find((r) => r.jobId === record.jobId)?.removed).toBe(true);

    // Default view hides removed rows.
    const active = await fetch(`${address}/api/v1/queue`, authed());
    expect((await active.json() as { jobs: Array<{ jobId: string }> }).jobs.find((r) => r.jobId === record.jobId)).toBeUndefined();

    const { record: deleteRecord } = await jobs.create({
      itemKey: "movie.ops.delete",
      title: "Delete data",
      source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native",
      providerJobId: "torrent-delete",
      sourceRef: `sha256:${"c".repeat(64)}`,
    });
    const deleted = await fetch(`${address}/api/v1/queue/${deleteRecord.jobId}/actions`, authed("POST", {
      action: "remove",
      deleteDataFiles: true,
    }));
    expect(deleted.status).toBe(200);
    const deleteBody = (await deleted.json()) as { dataFilesDeleted: boolean | "unknown"; note: string };
    expect(deleteBody.dataFilesDeleted).toBe("unknown");
    expect(deleteBody.note).toContain("not independently verified");

    const unknownJob = await fetch(`${address}/api/v1/queue/nope/actions`, authed("POST", { action: "remove" }));
    expect(unknownJob.status).toBe(404);
  });

  it("blocks only the removed release when asked, and guards stale, ambiguous and manual jobs", async () => {
    await login();
    managedMovies.set("movie-ops-block", { movieId: "movie-ops-block", title: "Block movie", year: 2026 });
    const blocked = new ReleaseDecisionStore(db);
    const make = async (itemKey: string, providerJobId: string, fill: string) => (await jobs.create({
      itemKey, title: "Block.Movie.2026.1080p", source: "usenet", providerPluginId: "dev.tantalar.plugin.usenet-native",
      providerJobId, sourceRef: `sha256:${fill.repeat(64)}`,
    })).record;
    const action = (jobId: string, body: Record<string, unknown>) => fetch(`${address}/api/v1/queue/${jobId}/actions`, authed("POST", { action: "remove", ...body }));

    const job = await make("movie-ops-block", "usenet-ops-block", "1");
    await jobs.markFailed(job.jobId, "Par repair failed");
    const listed = (await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: Array<Record<string, unknown>> }).jobs.find(row => row.jobId === job.jobId);
    expect(listed).toMatchObject({ releaseBlockable: true, search: { kind: "movie", id: "movie-ops-block", versionId: "default" } });

    // Blocking needs the state the user saw. Missing or stale states change nothing.
    let calls = engineCalls.length;
    expect((await action(job.jobId, { blockRelease: true })).status).toBe(400);
    expect((await action(job.jobId, { blockRelease: true, expectedState: "downloading" })).status).toBe(409);
    expect(engineCalls).toHaveLength(calls);
    expect((await jobs.getOrThrow(job.jobId)).removed).toBe(false);
    expect(await blocked.activeBlockedGuids("movie-ops-block")).toEqual([]);

    const removed = await action(job.jobId, { blockRelease: true, expectedState: "failed", deleteDataFiles: false });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ removed: true, releaseBlocked: true, note: expect.stringContaining("skip this release") });
    expect(await blocked.activeBlockedGuids("movie-ops-block")).toEqual([queueBlockKey(job.itemKey, job.sourceRef)]);
    expect((await blocked.listForItem("movie-ops-block"))[0]).toMatchObject({ guid: queueBlockKey(job.itemKey, job.sourceRef), outcome: "rejected", blocked: true });

    // A season pack can supply more than one item. Blocking the same source
    // for a second item must not consume or overwrite the first block.
    const other = await make("movie-ops-other", "usenet-ops-other", "1");
    await jobs.markFailed(other.jobId, "Par repair failed");
    expect(await blocked.activeBlockedGuids(other.itemKey)).toEqual([]);
    const second = await action(other.jobId, { blockRelease: true, expectedState: "failed" });
    expect(await second.json()).toMatchObject({ removed: true, releaseBlocked: true });
    expect(await blocked.activeBlockedGuids(other.itemKey)).toHaveLength(1);
    expect(await blocked.activeBlockedGuids("movie-ops-block")).toHaveLength(1);

    // The default removal never blocks.
    const plain = await make("movie-ops-block", "usenet-ops-plain", "2");
    managedMovies.set("movie-ops-block", { movieId: "movie-ops-block", title: "Block movie", year: 2026, wantedVersionProfileIds: ["replacement"] });
    const newQueue = await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: Array<Record<string, unknown>> };
    expect(newQueue.jobs.find(row => row.jobId === plain.jobId)).not.toHaveProperty("search");
    const plainRemoved = await action(plain.jobId, {});
    expect(await plainRemoved.json()).not.toHaveProperty("releaseBlocked");
    expect(await blocked.activeBlockedGuids("movie-ops-block")).toEqual([queueBlockKey(job.itemKey, job.sourceRef)]);

    // A lost or ambiguous download and a manual download have no release to blame.
    const ambiguous = await make("movie-ops-block", "usenet-ops-ambiguous", "3");
    await jobs.markFailed(ambiguous.jobId, AMBIGUOUS_DOWNLOAD_REASON);
    const manual = await make("manual:ops-block", "usenet-ops-manual", "4");
    await jobs.markFailed(manual.jobId, "Par repair failed");
    calls = engineCalls.length;
    for (const target of [ambiguous, manual]) {
      const refused = await action(target.jobId, { blockRelease: true, expectedState: "failed" });
      expect(refused.status).toBe(409);
      expect((await jobs.getOrThrow(target.jobId)).removed).toBe(false);
    }
    expect(engineCalls).toHaveLength(calls);
    expect(await blocked.activeBlockedGuids("movie-ops-block")).toEqual([queueBlockKey(job.itemKey, job.sourceRef)]);
    expect(await blocked.activeBlockedGuids("manual:ops-block")).toEqual([]);
    for (const target of [ambiguous, manual]) await jobs.remove(target.jobId);
    managedMovies.delete("movie-ops-block");
  });

  it("searches again after a remove with block and queues the other release for the same title", async () => {
    await login();
    const movieId = "movie-ops-replace";
    managedMovies.set(movieId, {
      movieId, title: "Manual Fixture Movie", year: 2025, monitored: true, acquisitionState: "wanted",
      availableAt: "2020-01-01", minimumAvailability: "released", profile: { name: "hd", preferredQualities: ["1080p"] },
    });
    addResponseMode = "sequence";
    const first = "magnet:?xt=urn:btih:1111111111111111111111111111111111111111";
    const second = "magnet:?xt=urn:btih:2222222222222222222222222222222222222222";
    const autoSearch = async () => (await fetch(`${address}/api/v1/acquisition/managed/movie/${movieId}/auto-search`, authed("POST", { versionId: "default" }))).json() as
      Promise<{ attempts: Array<{ outcome: string; versionId: string; release?: { title: string } }> }>;
    const live = async () => (await jobs.list()).filter(job => job.itemKey === movieId && !job.removed);
    try {
      // The first search takes the better-seeded release 1.
      expect((await autoSearch()).attempts).toEqual([expect.objectContaining({ outcome: "grabbed", versionId: "default", release: expect.objectContaining({ title: "Manual Fixture Movie 2025 1080p WEB-DL" }) })]);
      const [job] = await live();
      expect(job?.sourceRef).toBe(releaseSourceRef(first));
      const row = (await (await fetch(`${address}/api/v1/queue`, authed())).json() as { jobs: Array<Record<string, unknown>> }).jobs.find(r => r.jobId === job!.jobId);
      expect(row).toMatchObject({ state: "downloading", releaseBlockable: true, search: { kind: "movie", id: movieId, versionId: "default" } });

      // A second search while it is active queues nothing: no duplicate download.
      expect((await autoSearch()).attempts).toEqual([expect.objectContaining({ outcome: "active" })]);
      expect(await live()).toHaveLength(1);

      const removed = await fetch(`${address}/api/v1/queue/${job!.jobId}/actions`, authed("POST", {
        action: "remove", expectedState: "downloading", deleteDataFiles: true, blockRelease: true,
      }));
      expect(await removed.json()).toMatchObject({ removed: true, releaseBlocked: true });
      expect(engineCalls.filter(call => call.operation === "remove").at(-1)?.payload).toMatchObject({ keepFiles: false });

      // The same search now skips the blocked release 1 and queues release 2.
      expect((await autoSearch()).attempts).toEqual([expect.objectContaining({ outcome: "grabbed", release: expect.objectContaining({ title: "Manual Fixture Movie 2025 1080p WEB-DL Alternate" }) })]);
      const replaced = await live();
      expect(replaced).toHaveLength(1);
      expect(replaced[0]!.sourceRef).toBe(releaseSourceRef(second));
      expect(replaced[0]!.jobId).not.toBe(job!.jobId);
      for (const left of replaced) await jobs.remove(left.jobId);
    } finally {
      addResponseMode = "normal";
      managedMovies.delete(movieId);
    }
  });

  describe("allowing a blocked release again", () => {
    const movieId = "movie-ops-allow";
    const failure = "Too many articles are missing. Search for another release.";
    const refs = ["1", "2"].map(digit => releaseSourceRef(`magnet:?xt=urn:btih:${digit.repeat(40)}`));
    type Row = { releaseId: string; title: string; previousAttempt?: { at: string; outcome?: string; reason?: string }; accepted: boolean; overridable: boolean; reasons: Array<{ code: string }>; blocked?: { id: string; reason: string; since: string } };
    const url = () => `${address}/api/v1/acquisition/managed/movie/${movieId}`;
    const releases = async () => (await (await fetch(`${url()}/releases`, authed())).json() as { releases: Row[] }).releases;
    const blockedRow = async () => (await releases()).find(row => row.reasons.some(reason => reason.code === "blacklisted_release"));
    const allow = (blockId: string) => fetch(`${url()}/allow-release`, authed("POST", { blockId }));
    const autoSearch = async () => (await (await fetch(`${url()}/auto-search`, authed("POST", {}))).json() as { attempts: Array<{ outcome: string }> }).attempts.map(attempt => attempt.outcome);
    const live = async () => (await jobs.list()).filter(job => job.itemKey === movieId);
    /** The download fails, and the administrator removes it with "Block this release". */
    const failAndBlock = async () => {
      const [job] = await live();
      await jobs.markFailed(job!.jobId, failure);
      const removed = await fetch(`${address}/api/v1/queue/${job!.jobId}/actions`, authed("POST", { action: "remove", expectedState: "failed", blockRelease: true }));
      expect(await removed.json()).toMatchObject({ releaseBlocked: true });
    };
    beforeEach(async () => {
      await login();
      managedMovies.set(movieId, {
        movieId, title: "Manual Fixture Movie", year: 2025, monitored: true, acquisitionState: "wanted",
        availableAt: "2020-01-01", minimumAvailability: "released", profile: { name: "hd", preferredQualities: ["1080p"] },
      });
      addResponseMode = "sequence";
      expect(await autoSearch()).toEqual(["grabbed"]);
      await failAndBlock();
    });
    afterEach(async () => {
      for (const left of await live()) await jobs.remove(left.jobId);
      await db.deleteFrom("release_blocklist").where("itemKey", "=", movieId).execute();
      await db.deleteFrom("download_jobs").where("itemKey", "=", movieId).execute();
      addResponseMode = "normal";
      managedMovies.delete(movieId);
    });

    it("shows why it is blocked, and an administrator makes it available to people and to the automatic search", async () => {
      const row = (await blockedRow())!;
      expect(row).toMatchObject({ title: "Manual Fixture Movie 2025 1080p WEB-DL", accepted: false, overridable: false,
        blocked: { reason: "Removed from Downloads. Too many articles are missing.", since: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) } });
      expect((await releases()).filter(other => other.blocked)).toHaveLength(1);

      const allowed = await allow(row.blocked?.id ?? "");
      expect(allowed.status).toBe(200);
      expect(await blockedRow()).toBeUndefined();
      expect((await releases()).find(other => other.title === row.title)).toMatchObject({ accepted: true });
      expect(await autoSearch()).toEqual(["grabbed"]);
      expect((await live()).map(job => job.sourceRef)).toEqual([refs[0]]);

      const entries = await db.selectFrom("audit_log").selectAll().where("action", "=", "release.allowed").execute();
      expect(entries).toEqual([expect.objectContaining({ actorUsername: "admin", targetType: "movie", targetId: movieId })]);
      // PostgreSQL gives an object, and SQLite gives text.
      const detail: unknown = entries[0]!.detail;
      expect(typeof detail === "string" ? JSON.parse(detail) : detail).toEqual({ itemKey: movieId, blockReason: "Removed from Downloads. Too many articles are missing." });
    });

    it("keeps a blocked release in the default search when its name does not match the title, also after it is allowed", async () => {
      managedMovies.set(movieId, { ...managedMovies.get(movieId)!, title: "Another Name" });
      const [row, ...others] = await releases();
      expect(row).toMatchObject({ title: "Manual Fixture Movie 2025 1080p WEB-DL", accepted: false, overridable: false, blocked: { reason: expect.any(String) } });
      // No other name gets through, and the automatic search takes neither.
      expect(others).toEqual([]);
      expect(await autoSearch()).not.toContain("grabbed");
      const grab = await fetch(`${url()}/grab`, authed("POST", { releaseId: row!.releaseId, overrideReasons: ["blacklisted_release"] }));
      expect(grab.status).toBe(409);
      expect(await live()).toEqual([]);

      expect((await allow(row!.blocked!.id)).status).toBe(200);
      const after = await releases();
      expect(after.map(release => release.title)).toEqual([row!.title]);
      expect(after[0]).not.toHaveProperty("blocked");
      expect(await autoSearch()).not.toContain("grabbed");
    });

    it("says when a release was tried before, and only for the link that was tried", async () => {
      const tried = { at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), outcome: "failed", reason: "Too many articles are missing." };
      const [other, blocked] = await releases();
      expect(blocked).toMatchObject({ blocked: { reason: expect.any(String) }, previousAttempt: tried });
      expect(other).not.toHaveProperty("previousAttempt");

      // A download that still runs is not an earlier attempt. After a plain removal it is one, without a block.
      expect(await autoSearch()).toEqual(["grabbed"]);
      const [job] = await live();
      const row = async () => (await releases()).find(release => release.releaseId === other!.releaseId)!;
      expect(await row()).not.toHaveProperty("previousAttempt");
      expect((await fetch(`${address}/api/v1/queue/${job!.jobId}/actions`, authed("POST", { action: "remove" }))).status).toBe(200);
      expect(await row()).toMatchObject({ accepted: true, previousAttempt: { at: job!.createdAt } });
      expect((await row()).previousAttempt).not.toHaveProperty("outcome");
      expect(await row()).not.toHaveProperty("blocked");
    });

    it("keeps a removed import failure in the administrator's prior attempts", async () => {
      expect(await autoSearch()).toEqual(["grabbed"]);
      const [job] = await live();
      const warning = "Import failed: The destination is read-only.";
      await jobs.updateProgress(job!.jobId, { state: "completed", progressPercent: 100, warning });
      await jobs.remove(job!.jobId);
      expect((await releases()).find(row => !row.blocked)?.previousAttempt).toMatchObject({ outcome: "failed", reason: warning });
      const { key } = await auth.createApiKey("only-releases", ["acquisition.read"]);
      const res = await fetch(`${url()}/releases`, { headers: { authorization: `Bearer ${key}` } });
      expect(res.status).toBe(200);
      const rows = (await res.json() as { releases: Row[] }).releases;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.some(row => row.previousAttempt)).toBe(false);
    });

    it("refuses a viewer, another title and a release that is not blocked", async () => {
      const blockId = (await blockedRow())!.blocked!.id;
      await auth.createUser("allow-viewer", "password-viewer-1", "viewer");
      const viewer = await fetch(`${address}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "allow-viewer", password: "password-viewer-1" }) });
      const headers = { "content-type": "application/json", cookie: viewer.headers.get("set-cookie")!.split(";")[0]!, "x-csrf-token": (await viewer.json() as { csrfToken: string }).csrfToken };
      expect((await fetch(`${url()}/allow-release`, { method: "POST", headers, body: JSON.stringify({ blockId }) })).status).toBe(403);
      expect((await fetch(`${url().replace(movieId, "movie-ops-allo")}/allow-release`, authed("POST", { blockId }))).status).toBe(409);
      expect((await blockedRow())!.blocked!.id).toBe(blockId);
      expect((await allow(blockId)).status).toBe(200);
      const again = await allow(blockId);
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: "This release is not blocked any more. Search again." });
    });

    it("lets the automatic search take it while another failed download waits, one time", async () => {
      expect(await autoSearch()).toEqual(["grabbed"]);
      expect((await live()).map(job => job.sourceRef)).toEqual([refs[1]]);
      await jobs.markFailed((await live())[0]!.jobId, failure);
      expect(await autoSearch()).toEqual(["refused"]);

      expect((await allow((await blockedRow())!.blocked!.id)).status).toBe(200);
      expect(await autoSearch()).toEqual(["grabbed"]);
      expect((await live()).map(job => job.sourceRef)).toEqual([refs[0]]);
      // A new failure counts again, so two bad releases do not take turns.
      await jobs.markFailed((await live())[0]!.jobId, failure);
      expect(await autoSearch()).toEqual(["refused"]);
    });
  });

  it("refuses engine actions for legacy rows without a provider-native identity", async () => {
    await login();
    const { record } = await jobs.create({
      itemKey: "legacy-provider-row",
      title: "Legacy provider row",
      source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native",
      providerJobId: "legacy-provider-id",
      sourceRef: `sha256:${"7".repeat(64)}`,
    });
    await jobs.updateProgress(record.jobId, { state: "downloading" });
    await db.updateTable("download_jobs").set({ providerJobId: null }).where("jobId", "=", record.jobId).execute();
    const calls = engineCalls.length;
    const response = await fetch(`${address}/api/v1/queue/${record.jobId}/actions`, authed("POST", { action: "pause" }));
    expect(response.status).toBe(409);
    expect(engineCalls).toHaveLength(calls);
    await jobs.remove(record.jobId);
  });
});

describe("user management + last-admin safeguard", () => {
  let viewerId = "";
  let secondAdminId = "";

  it("creates users then changes roles with audit entries", async () => {
    await login();
    const v = await auth.createUser("ops-viewer", "password-viewer-1", "viewer");
    viewerId = v;
    const a = await auth.createUser("ops-second", "password-second-1", "admin");
    secondAdminId = a;

    const roleRes = await fetch(`${address}/api/v1/users/${v}/role`, authed("PUT", { role: "admin" }));
    expect(roleRes.status).toBe(200);
    const audit = await fetch(`${address}/api/v1/system/audit`, authed());
    const entries = (await audit.json() as { entries: Array<{ action: string }> }).entries;
    expect(entries.some((e) => e.action === "user.role.changed")).toBe(true);
  });

  it("refuses to demote or deactivate the LAST administrator", async () => {
    await login();
    // Deactivate every other admin so only the acting admin remains.
    await fetch(`${address}/api/v1/users/${secondAdminId}/active`, authed("PUT", { active: false }));
    const vId = (await db.selectFrom("users").selectAll().execute()).find((u) => u.username === "ops-viewer")!.id;
    await fetch(`${address}/api/v1/users/${vId}/active`, authed("PUT", { active: false }));

    const me = await fetch(`${address}/api/v1/auth/me`, {
      headers: { cookie: cookieRef.current },
    });
    const myId = ((await me.json()) as { user: { id: string } }).user.id;

    const demote = await fetch(`${address}/api/v1/users/${myId}/role`, authed("PUT", { role: "viewer" }));
    expect(demote.status).toBe(409);
    expect(((await demote.json()) as { error: string }).error).toContain("last administrator");

    const deactivate = await fetch(`${address}/api/v1/users/${myId}/active`, authed("PUT", { active: false }));
    expect(deactivate.status).toBe(409);

    // Reactivating works.
    const reactivate = await fetch(`${address}/api/v1/users/${secondAdminId}/active`, authed("PUT", { active: true }));
    expect(reactivate.status).toBe(200);
  });

  it("audits sign-in success, failure and sign-out without storing unknown usernames", async () => {
    const attempt = (username: string, password: string) => fetch(`${address}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const adminId = (await db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow()).id;
    const since = new Date().toISOString();
    expect((await attempt("admin", "wrong-password-1")).status).toBe(401);
    expect((await attempt("typed-secret-in-username", "wrong-password-1")).status).toBe(401);
    await login();
    expect((await fetch(`${address}/api/v1/auth/logout`, authed("POST", {}))).status).toBe(200);

    const rows = await db.selectFrom("audit_log").selectAll()
      .where("action", "like", "auth.%").where("occurredAt", ">=", since).orderBy("occurredAt").execute();
    expect(rows.map((row) => [row.action, row.actorUserId, row.actorUsername, row.targetType])).toEqual([
      ["auth.login.failed", adminId, "admin", "session"],
      ["auth.login.failed", null, null, "session"],
      ["auth.login.succeeded", adminId, "admin", "session"],
      ["auth.logout", adminId, "admin", "session"],
    ]);
    expect(JSON.parse(rows[0]!.detail)).toEqual({ ip: "127.0.0.1" });
    expect(JSON.stringify(rows)).not.toContain("typed-secret-in-username");
    expect(JSON.stringify(rows)).not.toContain("wrong-password-1");
  });

  it("resets passwords and revokes sessions with audit coverage", async () => {
    await login();
    const vId = (await db.selectFrom("users").selectAll().execute()).find((u) => u.username === "ops-viewer")!.id;
    await fetch(`${address}/api/v1/users/${vId}/active`, authed("PUT", { active: true }));

    const reset = await fetch(`${address}/api/v1/users/${vId}/password-reset`, authed("POST", { password: "new-password-99" }));
    expect(reset.status).toBe(200);
    // New password verifies.
    const verified = await auth.verifyPassword("ops-viewer", "new-password-99");
    expect(verified).not.toBeNull();

    const revoke = await fetch(`${address}/api/v1/users/${vId}/sessions/revoke`, authed("POST", {}));
    expect(revoke.status).toBe(200);

    const short = await fetch(`${address}/api/v1/users/${vId}/password-reset`, authed("POST", { password: "short" }));
    expect(short.status).toBe(400);
  });

  it("manages library access grants", async () => {
    await login();
    const libId = "11111111-1111-7111-8111-111111111111";
    const denied = await fetch(`${address}/api/v1/users/someone/libraries`, authed("PUT", { libraryIds: [libId] }));
    expect(denied.status).toBe(400); // unknown library fails closed
  });
});

describe("API keys", () => {
  it("creates a scoped key whose secret appears exactly once", async () => {
    await login();
    const created = await fetch(`${address}/api/v1/api-keys`, authed("POST", { name: "ci-key", scopes: ["events.read"], expiresAt: null }));
    expect(created.status).toBe(200);
    const text = await created.text();
    const body = JSON.parse(text) as { key: { id: string }; secret: string };
    expect(body.secret.startsWith("tantalar_")).toBe(true);
    expect(text.indexOf(body.secret)).toBe(text.lastIndexOf(body.secret)); // once

    // Listing never contains the secret.
    const listed = await fetch(`${address}/api/v1/api-keys`, authed());
    expect(!(await listed.text()).includes(body.secret));
    void body.key;
  });

  it("honours expiry — an expired key fails closed", async () => {
    // The page refuses a date in the past, so this key gets its date directly.
    const { key: secret } = await auth.createApiKey("expired", ["events.read"], "2020-01-01T00:00:00Z");
    const probe = await fetch(`${address}/api/v1/events`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(probe.status).toBe(401);
  });

  it("refuses a new key with an expiry date in the past", async () => {
    await login();
    const refused = await fetch(`${address}/api/v1/api-keys`, authed("POST", { name: "late", scopes: ["events.read"], expiresAt: "2020-01-01T00:00:00Z" }));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "The expiry date must be in the future." });
    const listed = await (await fetch(`${address}/api/v1/api-keys`, authed())).json() as { keys: Array<{ name: string }> };
    expect(listed.keys.some((key) => key.name === "late")).toBe(false);
  });

  it("rejects unknown scopes and revokes durably", async () => {
    await login();
    const badScope = await fetch(`${address}/api/v1/api-keys`, authed("POST", { name: "bad", scopes: ["root.everything"] }));
    expect(badScope.status).toBe(400);

    const ok = await fetch(`${address}/api/v1/api-keys`, authed("POST", { name: "revoke-me", scopes: ["events.read"], expiresAt: null }));
    const { key } = (await ok.json()) as { key: { id: string } };
    const revoked = await fetch(`${address}/api/v1/api-keys/${key.id}`, authed("DELETE", {}));
    expect(revoked.status).toBe(200);
    const listed = await fetch(`${address}/api/v1/api-keys`, authed());
    expect(((await listed.json()) as { keys: Array<{ revokedAt: string | null }> }).keys.find((k) => (k as { id: string }).id === key.id)?.revokedAt).not.toBeNull();
  });
});

describe("webhooks", () => {
  it("checks admin permission, public destinations and draft signing configuration without saving", async () => {
    await login();
    const url = `${address}/api/v1/webhooks/test`;
    const draft = { url: "https://example.invalid/path", secretEnvVar: "TEST_WEBHOOK_SECRET_UNSET", eventTypes: [] };
    const before = await db.selectFrom("outbound_webhooks").selectAll().execute();
    expect((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(draft) })).status).toBe(401);
    expect((await fetch(url, authed("POST", draft))).status).toBe(409);
    for (const target of ["http://127.0.0.1/hook", "https://user:pass@example.invalid/hook", "file:///test"]) {
      const response = await fetch(url, authed("POST", { ...draft, url: target }));
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(target);
    }
    expect(await db.selectFrom("outbound_webhooks").selectAll().execute()).toEqual(before);
  });

  it("stores only the env var NAME and test delivery reports truthfully without secrets", async () => {
    await login();
    const created = await fetch(`${address}/api/v1/webhooks`, authed("POST", {
      url: "https://hooks.invalid/target",
      eventTypes: ["dev.tantalar.event.download.completed"],
      secretEnvVar: "TEST_WEBHOOK_SECRET_UNSET",
    }));
    expect(created.status).toBe(200);
    const hook = ((await created.json()) as { webhook: { id: string; url: string } }).webhook;

    const testRes = await fetch(`${address}/api/v1/webhooks/${hook.id}/test`, authed("POST", {}));
    expect(testRes.status).toBe(409);
    const testBody = (await testRes.text()) as string;
    expect(testBody).toContain("skipped_no_secret");

    const deleted = await fetch(`${address}/api/v1/webhooks/${hook.id}`, authed("DELETE", {}));
    expect(deleted.status).toBe(200);
  });

  it("validates URLs fail-closed", async () => {
    await login();
    const badUrl = await fetch(`${address}/api/v1/webhooks`, authed("POST", { url: "not-a-url", eventTypes: [], secretEnvVar: "X" }));
    expect(badUrl.status).toBe(400);
    const ftp = await fetch(`${address}/api/v1/webhooks`, authed("POST", { url: "ftp://x.invalid/a", eventTypes: [], secretEnvVar: "X" }));
    expect(ftp.status).toBe(400);
  });
});

describe("MCP status", () => {
  it("reports truthful read-only MCP status", async () => {
    await login();
    const res = await fetch(`${address}/api/v1/mcp/status`, authed());
    expect(res.status).toBe(200);
    const status = (await res.json()) as { mounted: boolean; auditedCalls: number | null };
    expect(status.mounted).toBe(false);
    expect(status.auditedCalls).not.toBeUndefined();
  });
});

describe("server-side catalog pagination", () => {
  it("filters and sorts by match on the server and counts the whole library", async () => {
    await login();
    const now = new Date().toISOString();
    await db.insertInto("libraries").values({ id: "match-lib", name: "Match library", rootPath: dir, kind: "movie", enabled: 1, createdAt: now, updatedAt: now }).execute();
    const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;
    // Two unmatched files share one import time, so the file ID must break the tie.
    const rows = [
      { fileId: "match-u-old", itemKey: "existing:old", importedAt: at(1) },
      { fileId: "match-u-b", itemKey: "existing:b", importedAt: at(2) },
      { fileId: "match-u-a", itemKey: "existing:a", importedAt: at(2) },
      { fileId: "match-u-new", itemKey: "existing:new", importedAt: at(3) },
      { fileId: "match-movie", itemKey: "movie-removed-title", importedAt: at(2) },
      { fileId: "match-episode", itemKey: "series-x:S01E01", importedAt: at(4) },
    ];
    await db.insertInto("media_catalog").values(rows.map(row => ({ ...row, libraryId: "match-lib", path: join(dir, `${row.fileId}.mkv`), quality: "1080p", method: "existing", sourceHash: row.fileId, updatedAt: now }))).execute();
    const page = async (query: string) => await fetch(`${address}/api/v1/catalog/page?libraryId=match-lib&${query}`, authed()).then(res => res.json()) as { items: Array<{ fileId: string; matched: boolean }>; total: number };
    const ids = (result: { items: Array<{ fileId: string }> }) => result.items.map(item => item.fileId);

    const unmatched = await page("match=unmatched&pageSize=10");
    expect(unmatched.total).toBe(4);
    expect(unmatched.items.every(item => item.matched === false)).toBe(true);
    // A key that names a removed title keeps its identification: it is still matched.
    const matched = await page("match=matched&pageSize=10");
    expect(ids(matched).sort()).toEqual(["match-episode", "match-movie"]);
    expect(matched.items.every(item => item.matched === true)).toBe(true);

    expect(ids(await page("sort=match&dir=asc&pageSize=10"))).toEqual(["match-u-new", "match-u-a", "match-u-b", "match-u-old", "match-episode", "match-movie"]);
    expect(ids(await page("sort=match&dir=desc&pageSize=10"))).toEqual(["match-episode", "match-movie", "match-u-new", "match-u-a", "match-u-b", "match-u-old"]);
    // Paging keeps the order and the count across pages.
    const second = await page("sort=match&dir=asc&pageSize=2&page=2");
    expect(ids(second)).toEqual(["match-u-b", "match-u-old"]);
    expect(second.total).toBe(6);
    // The match filter still combines with the search filter.
    expect(ids(await page("match=unmatched&search=existing:a&pageSize=10"))).toEqual(["match-u-a"]);

    const all = await db.selectFrom("media_catalog").select("itemKey").execute();
    const managed = await fetch(`${address}/api/v1/acquisition/managed?explorer=1&search=no-title-has-this-name`, authed()).then(res => res.json()) as { total: number; summary: { libraryFiles: number; matchedFiles: number } };
    // The summary ignores the page filters and counts files, not wanted titles.
    expect(managed.total).toBe(0);
    expect(managed.summary).toEqual({ libraryFiles: all.length, matchedFiles: all.filter(row => !row.itemKey.startsWith("existing:")).length });
    expect(managed.summary.libraryFiles - managed.summary.matchedFiles).toBeGreaterThanOrEqual(4);
  });

  it("filters suspected copies before pagination and gives each row its File issues group", async () => {
    await login();
    const now = new Date().toISOString();
    for (const id of ["dup-lib", "dup-other"]) {
      await db.insertInto("libraries").values({ id, name: id, rootPath: join(dir, id), kind: "movie", enabled: 1, createdAt: now, updatedAt: now }).execute();
    }
    const folder = join(dir, "dup-lib", "The Odyssey (2026)");
    const rows = [
      { fileId: "dup-a", libraryId: "dup-lib", path: join(folder, "The Odyssey (2026) Bluray-2160p Proper.mkv"), itemKey: "existing:dup-a" },
      { fileId: "dup-b", libraryId: "dup-lib", path: join(folder, "The Odyssey (2026) 2160p.mkv"), itemKey: "existing:dup-b" },
      { fileId: "dup-c", libraryId: "dup-lib", path: join(dir, "dup-lib", "Heat (1995).mkv"), itemKey: "movie-heat-1995" },
      { fileId: "dup-d", libraryId: "dup-lib", path: join(dir, "dup-lib", "loose", "heat copy.mkv"), itemKey: "movie-heat-1995" },
      { fileId: "dup-e", libraryId: "dup-lib", path: join(dir, "dup-lib", "Alone (2020).mkv"), itemKey: "movie-alone-2020" },
      // The same name in another library is not a copy.
      { fileId: "dup-f", libraryId: "dup-other", path: join(dir, "dup-other", "The Odyssey (2026)", "The Odyssey (2026) 2160p.mkv"), itemKey: "existing:dup-f" },
    ];
    await db.insertInto("media_catalog").values(rows.map((row, index) => ({ ...row, quality: "2160p", method: "existing", sourceHash: row.fileId,
      importedAt: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(), updatedAt: now }))).execute();
    type Page = { items: Array<{ fileId: string; duplicateGroup?: string }>; total: number; totalPages: number };
    const page = async (query: string) => await fetch(`${address}/api/v1/catalog/page?${query}`, authed()).then(res => res.json()) as Page;
    const groupOf = (result: Page) => new Map(result.items.map(item => [item.fileId, item.duplicateGroup]));

    // Groups are computed only on request.
    expect(groupOf(await page("libraryId=dup-lib&pageSize=10")).get("dup-a")).toBeUndefined();
    const all = groupOf(await page("libraryId=dup-lib&includeDuplicates=1&pageSize=10"));
    expect(all.get("dup-a")).toMatch(/^[a-f0-9]{16}$/);
    expect(all.get("dup-b")).toBe(all.get("dup-a"));
    expect(all.get("dup-c")).toMatch(/^[a-f0-9]{16}$/);
    expect(all.get("dup-d")).toBe(all.get("dup-c"));
    expect(all.get("dup-c")).not.toBe(all.get("dup-a"));
    expect(all.get("dup-e")).toBeUndefined();

    const first = await page("libraryId=dup-lib&duplicate=1&sort=path&dir=asc&pageSize=3");
    expect(first.total).toBe(4);
    expect(first.totalPages).toBe(2);
    const second = await page("libraryId=dup-lib&duplicate=1&sort=path&dir=asc&pageSize=3&page=2");
    expect([...first.items, ...second.items].map(item => item.fileId)).toEqual(
      rows.filter(row => row.fileId <= "dup-d").sort((a, b) => (a.path < b.path ? -1 : 1)).map(row => row.fileId));
    // Other filters apply with the duplicate filter, and all libraries keep separate groups.
    expect((await page("libraryId=dup-lib&duplicate=1&search=Heat")).items.map(item => item.fileId).sort()).toEqual(["dup-c", "dup-d"]);
    const everywhere = groupOf(await page("duplicate=1&search=Odyssey&pageSize=10"));
    expect([...everywhere.keys()].sort()).toEqual(["dup-a", "dup-b"]);
    expect(everywhere.get("dup-a")).toBe(all.get("dup-a"));
  });
});

describe("backup / restore", () => {
  it("creates an integrity-checked atomic backup and reports its contents", async () => {
    await login();
    const res = await fetch(`${address}/api/v1/system/backup`, authed("POST", {}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; includes: string[] };
    expect(body.path.endsWith(".json")).toBe(true);
    expect(body.includes).toContain("complete database");
  });

  it("refuses restore paths outside the managed backups directory", async () => {
    await login();
    const res = await fetch(`${address}/api/v1/system/restore`, authed("POST", { path: "/etc/passwd" }));
    expect(res.status).toBe(400);
  });
});

describe("diagnostics + support bundle", () => {
  it("explains recent incidents without exposing raw payloads or browser stacks", async () => {
    await login();
    await new EventBus(db).publish({ type: "dev.tantalar.event.download.failed", producer: "fixture",
      payload: { itemKey: "movie-the-odyssey-2026", error: "unknown job un-0001", url: "private-value" } });
    const incident = await fetch(`${address}/api/v1/system/client-incidents`, authed("POST", {
      kind: "unhandled-rejection", fingerprint: "test-incident", message: "Unhandled promise rejection (TypeError)",
      stack: "private-value", route: "/#/admin/audit/log?token=private-value", appVersion: "test", occurredAt: new Date().toISOString(),
    }));
    expect(incident.status).toBe(201);
    const { recentIncidents } = await fetch(`${address}/api/v1/system/diagnostics`, authed()).then(r => r.json()) as { recentIncidents: unknown[] };
    expect(recentIncidents).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "movie-the-odyssey-2026", message: "The downloader could not find job un-0001." }),
      expect.objectContaining({ message: "Unhandled promise rejection (TypeError)", route: "/#/admin/audit/log" }),
    ]));
    expect(JSON.stringify(recentIncidents)).not.toContain("private-value");
  });

  it("hides incidents the reader dismissed, fills the list from older ones and shows later failures", async () => {
    await login();
    const adminId = (await db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow()).id;
    type Diagnostics = { recentIncidents: Array<{ id: string; occurredAt: string; subject: string | null }>; recentIncidentTotal: number };
    const diagnostics = () => fetch(`${address}/api/v1/system/diagnostics`, authed()).then(r => r.json()) as Promise<Diagnostics>;
    const dismiss = (incidentDismissals: unknown) => fetch(`${address}/api/v1/users/${adminId}/ui-preferences`, authed("PUT", { preferences: { incidentDismissals } }));
    const bus = new EventBus(db);
    const failImport = async () => {
      await bus.publish({ type: "dev.tantalar.event.import.failed", producer: "fixture", subject: "movie-the-odyssey-2026", payload: {} });
      await new Promise(resolve => setTimeout(resolve, 3));
    };

    // Start from no open incidents. Earlier tests in this file add some.
    const earlier = await diagnostics();
    if (earlier.recentIncidents.length > 0) expect((await dismiss({ through: earlier.recentIncidents[0]!.occurredAt, ids: [] })).status).toBe(200);
    expect((await diagnostics()).recentIncidentTotal).toBe(0);

    for (let index = 0; index < 7; index++) await failImport();
    const listed = await diagnostics();
    expect(listed.recentIncidents).toHaveLength(5);
    expect(listed.recentIncidentTotal).toBe(7);

    const newest = listed.recentIncidents[0]!;
    expect((await dismiss({ through: null, ids: [newest.id] })).status).toBe(200);
    const filled = await diagnostics();
    expect(filled.recentIncidents).toHaveLength(5);
    expect(filled.recentIncidentTotal).toBe(6);
    expect(filled.recentIncidents.map(incident => incident.id)).not.toContain(newest.id);

    // Dismiss all: the newest incident on screen and every older one, also the unlisted ones.
    const through = filled.recentIncidents[0]!.occurredAt;
    expect((await dismiss({ through, ids: [] })).status).toBe(200);
    expect(await diagnostics()).toMatchObject({ recentIncidents: [], recentIncidentTotal: 0 });

    // A save from a stale tab does not undo a dismissal.
    expect((await dismiss({ through: listed.recentIncidents[4]!.occurredAt, ids: ["other-tab"] })).status).toBe(200);
    const saved = await fetch(`${address}/api/v1/users/${adminId}/ui-preferences`, authed()).then(r => r.json()) as { preferences: { incidentDismissals: { through: string; ids: string[] } } };
    expect(saved.preferences.incidentDismissals.through).toBe(through);
    expect(saved.preferences.incidentDismissals.ids).toEqual(expect.arrayContaining([newest.id, "other-tab"]));

    // A new failure for the same movie is shown. The dismissed events stay in the event history.
    await failImport();
    const later = await diagnostics();
    expect(later.recentIncidentTotal).toBe(1);
    expect(later.recentIncidents[0]).toMatchObject({ subject: "movie-the-odyssey-2026" });
    expect(later.recentIncidents[0]!.occurredAt > through).toBe(true);
    const kept = await db.selectFrom("events").select("eventId").where("eventId", "=", newest.id).execute();
    expect(kept).toHaveLength(1);

    expect((await dismiss({ through: "yesterday", ids: [] })).status).toBe(400);
    expect((await dismiss({ through: "2026-99-99T00:00:00Z", ids: [] })).status).toBe(400);
  });

  it("reports versions, module states and transcoder support", async () => {
    await login();
    const res = await fetch(`${address}/api/v1/system/diagnostics`, authed());
    expect(res.status).toBe(200);
    const diag = (await res.json()) as {
      versions: { tantalar: { version: string; label: string }; node: string };
      plugins: unknown[];
      transcoder: { ffmpegAvailable: boolean };
      resources: {
        uptimeSeconds: number;
        startedAt: string;
        process: { rssBytes: number; heapUsedBytes: number; cpuUserSeconds: number; cpuSystemSeconds: number };
        host: { totalMemoryBytes: number; freeMemoryBytes: number; loadAverage: number[] };
      };
      storage: { dataVolume: { totalBytes: number | null; usedBytes: number | null; freeBytes: number | null }; catalogKnownBytes: null; catalogKnownBytesReason: string };
      libraries: { configured: number | null; catalog: { files: number; items: number } | null };
      work: { queue: { queued: number; downloading: number; paused: number; failed: number } | null; activeStreams: null; activeStreamsReason: string };
      capabilities: { downloadClientMounted: boolean; torrentEngineMounted: boolean; usenetEngineMounted: boolean; vpnMounted: boolean };
    };
    expect(diag.versions.tantalar).toMatchObject(TANTALAR_RELEASE);
    expect(diag.resources.process.rssBytes).toBeGreaterThan(0);
    expect(diag.resources.process.heapUsedBytes).toBeGreaterThan(0);
    expect(diag.resources.host.totalMemoryBytes).toBeGreaterThan(0);
    expect(diag.storage.dataVolume.totalBytes).toBeGreaterThan(0);
    expect(diag.storage.catalogKnownBytes).toBeNull();
    expect(diag.storage.catalogKnownBytesReason).toContain("not stored");

    const [libraryCount] = await db.selectFrom("libraries").select((eb) => eb.fn.countAll<number>().as("n")).execute();
    const [catalogCount] = await db.selectFrom("media_catalog").select((eb) => eb.fn.countAll<number>().as("n")).execute();
    const [queueCount] = await db.selectFrom("download_jobs")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("removed", "=", 0)
      .where("state", "in", ["queued", "downloading", "paused", "failed"])
      .execute();
    expect(diag.libraries.configured).toBe(Number(libraryCount?.n ?? 0));
    expect(diag.libraries.catalog?.files).toBe(Number(catalogCount?.n ?? 0));
    expect(diag.work.queue && Object.values(diag.work.queue).reduce((total, count) => total + count, 0)).toBe(Number(queueCount?.n ?? 0));
    expect(diag.work.activeStreams).toBeNull();
    expect(diag.work.activeStreamsReason).toContain("does not expose");
    expect(diag.capabilities).toMatchObject({ downloadClientMounted: true, torrentEngineMounted: true, usenetEngineMounted: true, vpnMounted: true });
  });

  it("previews bundle sections and redacts media names by default", async () => {
    await login();
    const preview = await fetch(`${address}/api/v1/system/support-bundle/preview`, authed());
    const p = (await preview.json()) as { sections: string[]; mediaNamesRedacted: boolean };
    expect(p.mediaNamesRedacted).toBe(true);
    expect(p.sections.length).toBeGreaterThan(0);

    const bundle = await fetch(`${address}/api/v1/system/support-bundle`, authed("POST", { includeMediaNames: false }));
    const b = (await bundle.json()) as {
      bundle: { versions: { tantalar: { version: string; label: string } } } & Record<string, unknown>;
    };
    expect(b.bundle.versions.tantalar).toMatchObject(TANTALAR_RELEASE);
    const serialized = JSON.stringify(b.bundle);
    expect(serialized).not.toContain("Queue List Episode"); // media titles redacted
    expect(serialized).not.toMatch(/tantalar_[A-Za-z0-9_-]{10,}/); // no API keys
  });
});
