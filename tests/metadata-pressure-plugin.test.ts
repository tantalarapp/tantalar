/**
 * The real metadata plugin against a local fake gateway: library scan calls use only part of
 * the provider budget and stop during a 429 cooldown, while operator searches still reach it.
 * No external network: the gateway is a loopback HTTP server.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Kysely } from "kysely";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const METADATA_ID = "dev.tantalar.plugin.metadata-tmdb-tvdb";
const METADATA_CAP = "dev.tantalar.capability.metadata-provider";

let db: Kysely<Db>;
let supervisor: Supervisor;
let container: ServiceContainer;
let gateway: Server;
/** A 429 from the fake gateway: its own limiter or an upstream TMDB limit, with an optional Retry-After. */
let limited: null | { message: string; retryAfter?: string } = null;
const requests: string[] = [];
const failing = new Set(["/v1/tmdb/movie/55", "/v1/tmdb/tv/56"]);
let cacheDocumentReads = 0;
const OLD = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
const snapshot = (kind: "movie" | "series", id: number, name: string) => ({
  externalId: `tmdb-${id}`, kind, name, overview: "", year: 2020, provider: "tmdb", locale: "en-US",
  fetchedAt: OLD, source: "hosted", actors: [], directors: [], genres: [],
});

beforeAll(async () => {
  gateway = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (limited) {
      response.writeHead(429, { "content-type": "application/json", ...(limited.retryAfter ? { "retry-after": limited.retryAfter } : {}) })
        .end(JSON.stringify({ error: { code: "rate_limited", message: limited.message } }));
      return;
    }
    if (failing.has(new URL(request.url ?? "/", "http://gateway").pathname)) {
      response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unavailable", message: "Metadata service unavailable" } }));
      return;
    }
    const url = new URL(request.url ?? "/", "http://gateway");
    // tv/60 emulates a gateway deployed before series credits: it rejects the appended credits.
    // movie/63 is a title that the gateway refuses with and without logos.
    if (url.pathname === "/v1/tmdb/movie/63" || url.pathname === "/v1/tmdb/tv/60" && url.searchParams.has("append_to_response")) {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "invalid_query", message: "Unsupported appended response" } }));
      return;
    }
    if (url.pathname === "/v1/tmdb/tv/60" || url.pathname === "/v1/tmdb/tv/62") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: Number(url.pathname.split("/").at(-1)), name: "Old Gateway Show", first_air_date: "2020-01-01" }));
      return;
    }
    if (url.pathname === "/v1/tmdb/tv/61") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id: 61, name: "Credited Show", first_air_date: "2021-09-23",
        ...(url.searchParams.get("append_to_response")?.startsWith("credits") ? { credits: { cast: [{ name: "Lee Pace", character: "Brother Day", profile_path: "/pace.jpg" }] } } : {}),
      }));
      return;
    }
    const slow = request.url?.includes("Slow") ? 100 : 0;
    const body = request.url?.includes("/genre/movie/list")
      ? { genres: [{ id: 12, name: "Adventure" }] }
      : request.url?.includes("/movie/popular")
      ? { results: [{ id: 9, title: "Journey", genre_ids: [12] }, { id: 10, title: "Hidden", adult: true }] }
      : request.url?.includes("/season/")
      ? { episodes: [{ season_number: 1, episode_number: 1, name: "Pilot" }] }
      : request.url?.includes("/tv/8")
        ? { id: 8, name: "Sample", seasons: [{ season_number: 1, episode_count: 1 }] }
        : { results: [{ id: 7, title: "Arrival", release_date: "2016-11-11" }] };
    setTimeout(() => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body)), slow);
  });
  await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("Missing test gateway address");
  const gatewayUrl = `http://127.0.0.1:${address.port}/v1/tmdb`;
  const dir = mkdtempSync(join(tmpdir(), "tantalar-metadata-pressure-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
  await migrate(db);
  container = new ServiceContainer();
  for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"]) {
    container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  }
  container.register({ pluginId: "core", capability: "dev.tantalar.capability.secret.resolve", invoke: async () => ({ value: "" }) });
  const documents = new PluginDocumentStore(db);
  await documents.put(METADATA_ID, "metadata-cache", {
    "snapshot:tmdb:series:tmdb-7": { meta: { kind: "series", name: "Example" }, cachedAt: new Date().toISOString() },
    "snapshot:tmdb:movie:tmdb-55": { meta: snapshot("movie", 55, "Saved Movie"), cachedAt: OLD },
    "snapshot:tmdb:series:tmdb-56": { meta: snapshot("series", 56, "Saved Show"), cachedAt: OLD },
  });
  const read = documents.get.bind(documents);
  documents.get = async (pluginId, key) => {
    if (pluginId === METADATA_ID && key === "metadata-cache") cacheDocumentReads += 1;
    return read(pluginId, key);
  };
  supervisor = new Supervisor({
    bus: new EventBus(db),
    container,
    scheduler: new Scheduler(db, 100_000),
    documents,
    restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
    healthIntervalMs: 500,
    resolveEntry: () => ({
      command: process.execPath,
      args: [resolve("plugins/metadata-tmdb-tvdb/dist/plugin.js")],
      env: {},
    }),
  });
  const runtime = await supervisor.mount({
    id: METADATA_ID, version: "0.2.0", protocolVersion: 1, provides: [METADATA_CAP],
    requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log", "dev.tantalar.capability.secret.resolve"],
    subscriptions: [], entry: { command: "node dist/plugin.js" },
  }, { metadataGatewayUrl: gatewayUrl, tmdbBaseUrl: gatewayUrl });
  expect(runtime.state).toBe("healthy");
  // Prove the plugin talks to the fake gateway before any assertion depends on it.
  await container.resolve(METADATA_CAP).invoke("search", { kind: "movie", query: "Arrival" });
  expect(requests).toHaveLength(1);
  requests.length = 0;
});

afterAll(async () => {
  try {
    await supervisor.stopAll();
    await db.destroy();
    await new Promise(done => gateway.close(done));
  } finally { cleanupTempDirectories(); }
});

const metadata = (operation: string, payload: Record<string, unknown>) => container.resolve(METADATA_CAP).invoke(operation, payload);

describe("metadata provider pressure", () => {
  it("caches public lists and requests only the locale", async () => {
    const first = await metadata("popular", { kind: "movie", background: true });
    expect(first).toMatchObject({ candidates: [{ name: "Journey", genres: ["Adventure"] }] });
    expect(await metadata("popular", { kind: "movie", background: true })).toEqual(first);
    expect(requests.splice(0).sort()).toEqual(["/v1/tmdb/genre/movie/list?language=en-US", "/v1/tmdb/movie/popular?language=en-US"]);
  });

  it("fetches a show once for both the snapshot and the season list", async () => {
    const result = await metadata("details", { kind: "series", externalId: "tmdb-8", name: "Sample", background: true });
    expect(result).toMatchObject({ found: true, episodes: [{ title: "Pilot" }] });
    expect(requests.splice(0).map(path => path.split("?")[0])).toEqual(["/v1/tmdb/tv/8", "/v1/tmdb/tv/8/season/1"]);
  });

  it("keeps asking for logos after the gateway refuses only one title", async () => {
    await expect(metadata("details", { kind: "movie", externalId: "tmdb-63", name: "Refused" })).rejects.toThrow("HTTP 400");
    expect(requests.splice(0)).toHaveLength(2);
    await metadata("details", { kind: "series", externalId: "tmdb-8", name: "Sample", metadataOnly: true, refresh: true });
    expect(requests.splice(0)).toEqual(["/v1/tmdb/tv/8?append_to_response=credits%2Cimages&include_image_language=en&language=en-US"]);
  });

  it("asks the hosted gateway for series credits and logos, and falls back to plain details after a 400", async () => {
    const credited = await metadata("details", { kind: "series", externalId: "tmdb-61", name: "Credited Show", metadataOnly: true }) as { metadata: { actors: string[]; cast: unknown[] } };
    expect(credited.metadata.actors).toEqual(["Lee Pace"]);
    expect(credited.metadata.cast).toEqual([{ name: "Lee Pace", profilePath: "/pace.jpg" }]);
    expect(requests.splice(0)).toEqual(["/v1/tmdb/tv/61?append_to_response=credits%2Cimages&include_image_language=en&language=en-US"]);

    // An old gateway rejects the logos and the credits. Series metadata still loads, with an empty cast.
    const old = await metadata("details", { kind: "series", externalId: "tmdb-60", name: "Old Gateway Show", metadataOnly: true }) as { found: boolean; metadata: { name: string; cast: unknown[] } };
    expect(old).toMatchObject({ found: true, metadata: { name: "Old Gateway Show", cast: [] } });
    expect(requests.splice(0)).toEqual(["/v1/tmdb/tv/60?append_to_response=credits%2Cimages&include_image_language=en&language=en-US", "/v1/tmdb/tv/60?append_to_response=credits&language=en-US", "/v1/tmdb/tv/60?language=en-US"]);
    // This process does not send the rejected request again.
    await metadata("details", { kind: "series", externalId: "tmdb-62", name: "Old Gateway Show", metadataOnly: true });
    expect(requests.splice(0)).toEqual(["/v1/tmdb/tv/62?language=en-US"]);
    // A saved snapshot with a cast list is fresh: no second request.
    await metadata("details", { kind: "series", externalId: "tmdb-61", name: "Credited Show", metadataOnly: true });
    expect(requests).toEqual([]);
  });

  it("shares one search request across concurrent callers, operators and scans", async () => {
    const [first, second] = await Promise.all([
      metadata("search", { kind: "movie", query: "Slow Title" }),
      metadata("search", { kind: "movie", query: "Slow Title", background: true }),
    ]);
    expect(first).toEqual(second);
    expect(requests).toHaveLength(1);
    // Kept after success: a later operator or scan search sends nothing.
    await metadata("search", { kind: "movie", query: "Slow Title", limit: 1 });
    await metadata("search", { kind: "movie", query: "Slow Title", background: true });
    expect(requests).toHaveLength(1);
    // A different query or kind is a cache miss.
    await metadata("search", { kind: "series", query: "Slow Title" });
    await metadata("search", { kind: "movie", query: "Other Title" });
    expect(requests.splice(0).map(path => path.split("?")[0])).toEqual(["/v1/tmdb/search/movie", "/v1/tmdb/search/tv", "/v1/tmdb/search/movie"]);
  });

  it("reads saved snapshots with cacheOnly and never sends a request", async () => {
    const before = cacheDocumentReads;
    const burst = await Promise.all(Array.from({ length: 20 }, () =>
      metadata("details", { kind: "movie", externalId: "tmdb-55", name: "Saved Movie", cacheOnly: true })));
    expect(burst[0]).toMatchObject({ found: true, source: "stale-cache", episodes: [], metadata: { name: "Saved Movie" }, cachedAt: OLD });
    expect(await metadata("details", { kind: "series", externalId: "tmdb-56", name: "Saved Show", metadataOnly: true, cacheOnly: true }))
      .toMatchObject({ found: true, source: "stale-cache", episodes: [] });
    expect(await metadata("details", { kind: "movie", externalId: "tmdb-999", name: "Missing", cacheOnly: true }))
      .toEqual({ found: false, episodes: [], source: "cache" });
    // A snapshot has no episode list, so a full series request cannot use cacheOnly.
    await expect(metadata("details", { kind: "series", externalId: "tmdb-56", name: "Saved Show", cacheOnly: true })).rejects.toThrow(/^invalid_request:/);
    await expect(metadata("details", { kind: "movie", externalId: "tmdb-55", name: "Saved Movie", cacheOnly: true, refresh: true })).rejects.toThrow(/^invalid_request:/);
    expect(requests).toEqual([]);
    expect(cacheDocumentReads - before).toBeLessThanOrEqual(1);
  });

  it("never reports a saved snapshot as a successful refresh or a full series", async () => {
    // A list read may use the old snapshot when the provider fails.
    expect(await metadata("details", { kind: "movie", externalId: "tmdb-55", name: "Saved Movie" })).toMatchObject({ found: true, source: "stale-cache" });
    await expect(metadata("details", { kind: "movie", externalId: "tmdb-55", name: "Saved Movie", refresh: true })).rejects.toThrow(/^unavailable:/);
    await expect(metadata("details", { kind: "series", externalId: "tmdb-56", name: "Saved Show" })).rejects.toThrow(/^unavailable:/);
    await expect(metadata("details", { kind: "series", externalId: "tmdb-56", name: "Saved Show", metadataOnly: true, refresh: true })).rejects.toThrow(/^unavailable:/);
    expect(requests.splice(0).map(path => path.split("?")[0])).toEqual(["/v1/tmdb/movie/55", "/v1/tmdb/movie/55", "/v1/tmdb/tv/56", "/v1/tmdb/tv/56"]);
  });

  it("names TMDB as the limit when the gateway passes on an upstream 429", async () => {
    limited = { message: "Metadata provider rate limit reached", retryAfter: "1" };
    await expect(metadata("search", { kind: "movie", query: "Upstream Limit" })).rejects.toThrow(/^rate_limited: .*retry_after_ms=1000; limiter=tmdb$/);
    expect(await metadata("status", {})).toMatchObject({ state: "rate-limited", rateLimit: { limiter: "tmdb" } });
    limited = null;
    await new Promise(done => setTimeout(done, 1_100));
    expect(await metadata("status", {})).toMatchObject({ state: "ready" });
    expect(await metadata("status", {})).not.toHaveProperty("rateLimit");
    await metadata("search", { kind: "movie", query: "Upstream Limit" });
    expect(requests.splice(0)).toHaveLength(2);
  });

  it("holds every uncached request during a gateway 429 and still answers from cache", async () => {
    limited = { message: "Metadata request rate limit reached", retryAfter: "40" };
    await expect(metadata("search", { kind: "movie", query: "Cold Title", background: true })).rejects.toThrow(/^rate_limited: .*retry_after_ms=40000; limiter=gateway$/);
    expect(requests).toHaveLength(1);
    await expect(metadata("search", { kind: "movie", query: "Cold Title", background: true })).rejects.toThrow(/^deferred: .*retry_after_ms=\d+; limiter=gateway$/);
    // A cached show summary has no episodes. It cannot replace a deferred season lookup.
    await expect(metadata("details", { kind: "series", externalId: "tmdb-7", name: "Example", background: true })).rejects.toThrow(/^deferred: .*limiter=gateway$/);
    limited = null;
    // Operator work without a cached answer also waits for Retry-After, and gets the time left.
    const refused = await metadata("search", { kind: "series", query: "Cold Title" }).catch((error: Error) => error.message);
    const left = Number(/retry_after_ms=(\d+)/.exec(String(refused))?.[1]);
    expect(refused).toMatch(/^rate_limited: .*no request sent; retry_after_ms=\d+; limiter=gateway$/);
    expect(left).toBeGreaterThan(30_000);
    expect(left).toBeLessThanOrEqual(40_000);
    expect(requests).toHaveLength(1);
    // The local refusal did not replace the provider error.
    expect(await metadata("status", {})).toMatchObject({ lastError: { code: "rate_limited", message: expect.stringMatching(/HTTP 429/) } });
    // Cached data is still usable during the cooldown.
    const cached = await metadata("search", { kind: "movie", query: "Slow Title" }) as { candidates: Array<{ name: string }> };
    expect(cached.candidates[0]?.name).toBe("Arrival");
    expect(await metadata("details", { kind: "movie", externalId: "tmdb-55", name: "Saved Movie" })).toMatchObject({ found: true, source: "stale-cache" });
    expect(requests).toHaveLength(1);
    const status = await metadata("status", {}) as { state: string; rateLimit: { retryAfterMs: number; limiter: string } };
    expect(status).toMatchObject({ state: "rate-limited", lastError: { code: "rate_limited" }, rateLimit: { limiter: "gateway" } });
    expect(status.rateLimit.retryAfterMs).toBeLessThanOrEqual(left);
  });
});
