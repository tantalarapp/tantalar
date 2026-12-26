/**
 * Opt-in Trakt and Simkl watch history sync.
 *
 * Providers and the serving capability are mocked. No request leaves the
 * process. The tests cover device pairing, the signed-in-account guard, the
 * non-destructive merge, token refresh, partial failures and secret hygiene.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer, type ServerDeps } from "../apps/server/src/http.js";
import { AuthService } from "../apps/server/src/auth.js";
import { SecretStore } from "../apps/server/src/secret-store.js";
import { WATCH_SYNC_OWNER } from "../apps/server/src/watch-sync/routes.js";
import { watchSyncCredentials, type WatchSyncCredentials } from "../apps/server/src/watch-sync/providers.js";
import { localUnits, planSync } from "../apps/server/src/watch-sync/plan.js";

const CAP = "dev.tantalar.capability.serving";
const TRAKT_ACCESS = "trakt-access-secret-1";
const TRAKT_REFRESH = "trakt-refresh-secret-1";
const SIMKL_ACCESS = "simkl_at_secret";
const SIMKL_REFRESH = "simkl_rt_secret";
const DEVICE_CODE = "device-code-secret";

const dir = mkdtempSync(join(tmpdir(), "tantalar-watch-sync-"));
const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
const secretsPath = join(dir, ".secrets.json");
const secrets = new SecretStore(secretsPath);
const container = new ServiceContainer();
const bus = new EventBus(db);
const supervisor = new Supervisor({ bus, container, scheduler: new Scheduler(db, 100_000),
  restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10000, maxRestartsInWindow: 5 },
  healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [] }) });

// ---- Mock serving capability: browse with the shared watched contract ----
interface Entry { fileId: string; itemKey: string; kind: "movie" | "series"; watched: boolean; watchedAt?: string; unwatchedAt?: string; libraryId: string }
let entries: Entry[] = [];
const setWatchedCalls: Array<Record<string, unknown>> = [];
let failSetWatched = new Set<string>();
const viewerCalls: Array<Record<string, unknown>> = [];
container.register({ pluginId: "test.serving", capability: CAP, invoke: async (operation, payload) => {
  if (operation === "set-viewer") { viewerCalls.push(payload); return { userId: payload.userId }; }
  if (operation === "browse") {
    return { items: entries.filter((entry) => entry.libraryId === "main").map(({ libraryId: _l, ...entry }) => ({ ...entry, title: entry.itemKey, versionId: "default", libraryId: "main" })), collections: [], continueWatching: [] };
  }
  if (operation === "set-watched") {
    setWatchedCalls.push(payload);
    if (failSetWatched.has(String(payload.fileId))) throw new Error("not_found");
    const target = entries.find((entry) => entry.fileId === payload.fileId)!;
    for (const entry of entries) if (entry.itemKey === target.itemKey) { entry.watched = payload.watched === true; entry.watchedAt = String(payload.importedWatchTime ?? new Date().toISOString()); }
    return { watched: payload.watched === true };
  }
  throw new Error(`unexpected ${operation}`);
} });

/** Metadata IDs by item key, as enrichItems adds them. */
const snapshots: Record<string, { kind: string; provider: string; externalIds: Record<string, string> }> = {
  "movie-arrival": { kind: "movie", provider: "tmdb", externalIds: { tmdb: "329865", imdb: "tt2543164" } },
  "movie-dune": { kind: "movie", provider: "tmdb", externalIds: { tmdb: "438631", imdb: "tt1160419" } },
  "movie-heat": { kind: "movie", provider: "tmdb", externalIds: { tmdb: "949" } },
  "movie-fixture": { kind: "movie", provider: "tmdb-fixture", externalIds: { tmdb: "1" } },
  "series-severance": { kind: "series", provider: "tmdb", externalIds: { tmdb: "95396", tvdb: "371980" } },
};
const enrichItems = async (items: Array<{ fileId: string; itemKey: string; kind: string }>) => items.map((item) => {
  const bulk = /^movie-bulk-(\d+)$/.exec(item.itemKey);
  const snapshot = bulk ? { kind: "movie", provider: "tmdb", externalIds: { tmdb: String(10_000 + Number(bulk[1])) } } : snapshots[item.itemKey.split(":")[0]!];
  return snapshot ? { ...item, metadataSnapshot: snapshot } : item;
});

// ---- Mock providers ----
interface Call { method: string; url: URL; headers: Record<string, string>; body: any }
let calls: Call[] = [];
let traktWatchedMovies: any[] = [];
let traktWatchedShows: any[] = [];
let traktTokenStatus: number[] = [];
let traktHistoryStatus = 201;
/** Statuses for the next /sync/history calls; empty means traktHistoryStatus. */
let traktHistoryQueue: number[] = [];
let traktNoPageCount = false;
/** Run inside the next matching provider request, before it answers. */
const hooks: { refresh?: () => Promise<void>; watched?: () => Promise<void> } = {};
let secretFault = false;
/** Holds the next secret read after it has its value, so a test can end a sync in the middle of a status request. */
let holdRead: { reached: () => void; until: Promise<void> } | null = null;
let simklPoll: Array<{ status: number; body: unknown }> = [];
let simklShows: any[] = [];
let simklAnime: any[] = [];
let simklHistoryReplies: Array<{ status: number; body: unknown }> = [];
const sleeps: number[] = [];
let clock = Date.parse("2026-12-16T12:00:00.000Z");

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]));
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method: init?.method ?? "GET", url, headers, body });
  const path = `${init?.method ?? "GET"} ${url.host}${url.pathname}`;
  switch (path) {
    case "POST auth.trakt.tv/oauth/device/code":
      return json(200, { device_code: DEVICE_CODE, user_code: "AB12CD34", verification_url: "https://auth.trakt.tv/activate", expires_in: 600, interval: 5 });
    case "POST auth.trakt.tv/oauth/device/token": {
      const status = traktTokenStatus.shift() ?? 200;
      return status === 200
        ? json(200, { access_token: TRAKT_ACCESS, token_type: "bearer", expires_in: 604800, refresh_token: TRAKT_REFRESH, scope: "public", created_at: 1 })
        : json(status, undefined);
    }
    case "POST auth.trakt.tv/oauth/token":
      if (hooks.refresh) await hooks.refresh();
      return json(200, { access_token: "trakt-access-secret-2", token_type: "bearer", expires_in: 604800, refresh_token: "trakt-refresh-secret-2", scope: "public", created_at: 2 });
    case "POST auth.trakt.tv/oauth/revoke": return json(200, undefined);
    case "GET api.trakt.tv/users/settings": return json(200, { user: { username: "robin-test" } });
    case "GET api.trakt.tv/sync/watched/movies": {
      if (hooks.watched) await hooks.watched();
      const page = Number(url.searchParams.get("page"));
      const rows = traktWatchedMovies.slice((page - 1) * 1, page * 1);
      if (traktNoPageCount) return json(200, rows);
      return json(200, rows, { "x-pagination-page": String(page), "x-pagination-page-count": String(Math.max(1, traktWatchedMovies.length)) });
    }
    case "GET api.trakt.tv/sync/watched/shows": return json(200, traktWatchedShows, { "x-pagination-page-count": "1" });
    case "POST api.trakt.tv/sync/history":
    {
      const code = traktHistoryQueue.shift() ?? traktHistoryStatus;
      if (code !== 201) return json(code, { error: code === 401 ? "invalid_token" : "server" });
    }
      for (const movie of body.movies) traktWatchedMovies.push({ plays: 1, last_watched_at: clockIso(), movie: { ids: movie.ids } });
      return json(201, { added: { movies: body.movies.length, episodes: 0 }, updated: { movies: 0, episodes: 0 }, not_found: { movies: [], shows: [], seasons: [], episodes: [] } });
    case "POST api.simkl.com/oauth2/device":
      return json(200, { device_code: DEVICE_CODE, user_code: "BDWP-HQPK", verification_uri: "https://simkl.com/pin", verification_uri_complete: "https://simkl.com/pin?user_code=BDWP-HQPK", expires_in: 900, interval: 5 });
    case "POST api.simkl.com/oauth2/token": {
      if (body.grant_type === "refresh_token") return json(200, { access_token: "simkl_at_new", token_type: "Bearer", expires_in: 604800, scope: "media:read media:write" });
      const next = simklPoll.shift() ?? { status: 200, body: { access_token: SIMKL_ACCESS, refresh_token: SIMKL_REFRESH, token_type: "Bearer", expires_in: 604800, scope: "media:read media:write" } };
      return json(next.status, next.body);
    }
    case "POST api.simkl.com/oauth2/revoke": return json(200, {});
    case "GET api.simkl.com/users/settings": return json(200, { user: { name: "simkl_viewer" }, account: { id: 1 } });
    case "GET api.simkl.com/sync/all-items/movies/completed": return json(200, {});
    case "GET api.simkl.com/sync/all-items/shows": return json(200, { shows: simklShows });
    case "GET api.simkl.com/sync/all-items/anime": return json(200, { anime: simklAnime });
    case "POST api.simkl.com/sync/history": {
      const next = simklHistoryReplies.shift() ?? { status: 201, body: { added: { movies: 0, shows: 1, episodes: 1 }, not_found: { movies: [], shows: [], episodes: [] } } };
      return json(next.status, next.body);
    }
    default: return json(404, { error: "unexpected mock path" });
  }
};
const clockIso = () => new Date(clock).toISOString();
/** The server keeps the fetch it was built with. A test can swap the provider behaviour here. */
const swap: { fetch: typeof fetch | null } = { fetch: null };

let credentials: WatchSyncCredentials = { trakt: { clientId: "trakt-client-id" }, simkl: { clientId: "simkl-client-id" } };
const events: Array<{ type: string; payload: Record<string, unknown> }> = [];

let app: Awaited<ReturnType<typeof buildServer>>;
let viewer: { cookie: string; csrf: string };
let other: { cookie: string; csrf: string };
let apiKey: string;

async function signIn(username: string, password: string) {
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password } });
  return { cookie: login.cookies.map((c) => `${c.name}=${c.value}`).join("; "), csrf: login.json().csrfToken as string };
}
const as = (who: { cookie: string; csrf: string }) => ({ cookie: who.cookie, "x-csrf-token": who.csrf });
const status = async (who = viewer) => (await app.inject({ method: "GET", url: "/api/v1/watch-sync", headers: as(who) })).json();
const providerStatus = async (id: string, who = viewer) => (await status(who)).providers.find((p: { id: string }) => p.id === id);
async function settle(id: string) {
  for (let i = 0; i < 400; i++) {
    const current = await providerStatus(id);
    if (!current.syncing) return current;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("sync did not finish");
}
async function connect(id: "trakt" | "simkl", who = viewer) {
  const started = await app.inject({ method: "POST", url: `/api/v1/watch-sync/${id}/pair`, headers: as(who) });
  expect(started.statusCode).toBe(200);
  clock += 6_000;
  const checked = await app.inject({ method: "POST", url: `/api/v1/watch-sync/${id}/pair/check`, headers: as(who) });
  expect(checked.json().state).toBe("connected");
}

beforeAll(async () => {
  await migrate(db);
  const auth = new AuthService(db);
  await auth.createUser("viewer", "password-viewer-1", "viewer");
  await auth.createUser("other", "password-other-1", "viewer");
  apiKey = (await auth.createApiKey("automation", ["serving.read", "serving.write"])).key;
  app = await buildServer({ auth, db, bus, supervisor, container, ready: () => true,
    serving: (invoke) => ({ invoke, resolvePath: () => null, mediaRoots: [], resolveLibraryAccess: async () => ["main"],
      enrichItems: enrichItems as never,
      watchSync: {
        secrets: {
          get: async (owner, key) => {
            if (secretFault) throw new Error("disk unavailable");
            const hold = holdRead;
            holdRead = null;
            const value = await secrets.get(owner, key);
            if (hold) { hold.reached(); await hold.until; }
            return value;
          },
          set: (owner, key, value) => secrets.set(owner, key, value),
          delete: (owner, key) => secrets.delete(owner, key),
        },
        credentials: () => credentials,
        fetch: (input, init) => (swap.fetch ?? fakeFetch)(input, init),
        sleep: async (ms) => { sleeps.push(ms); },
        now: () => clock,
        publish: async (event) => { events.push(event); },
      } }) } as ServerDeps);
  viewer = await signIn("viewer", "password-viewer-1");
  other = await signIn("other", "password-other-1");
});
afterAll(async () => { await app?.close(); await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

beforeEach(async () => {
  calls = [];
  setWatchedCalls.length = 0;
  viewerCalls.length = 0;
  failSetWatched = new Set();
  events.length = 0;
  sleeps.length = 0;
  traktWatchedMovies = [];
  traktWatchedShows = [];
  traktTokenStatus = [];
  traktHistoryStatus = 201;
  traktHistoryQueue = [];
  traktNoPageCount = false;
  delete hooks.refresh;
  delete hooks.watched;
  secretFault = false;
  holdRead = null;
  simklPoll = [];
  simklShows = [];
  simklAnime = [];
  simklHistoryReplies = [];
  credentials = { trakt: { clientId: "trakt-client-id" }, simkl: { clientId: "simkl-client-id" } };
  for (const id of ["trakt", "simkl"]) for (const who of [viewer, other]) {
    await app.inject({ method: "DELETE", url: `/api/v1/watch-sync/${id}`, headers: as(who) });
  }
  calls = [];
  events.length = 0;
});

describe("watch sync configuration and access", () => {
  it("reads application IDs only from TANTALAR_SECRET variables", () => {
    expect(watchSyncCredentials({ TANTALAR_SECRET_TRAKT_CLIENT_ID: " t-id ", TANTALAR_SECRET_SIMKL_CLIENT_ID: "s-id", TANTALAR_SECRET_SIMKL_CLIENT_SECRET: "s-secret" }))
      .toEqual({ trakt: { clientId: "t-id" }, simkl: { clientId: "s-id", clientSecret: "s-secret" } });
    expect(watchSyncCredentials({})).toEqual({});
  });

  it("uses the release's public client ID and lets the operator replace it", () => {
    const release = { trakt: "release-trakt", simkl: "release-simkl" };
    expect(watchSyncCredentials({}, release)).toEqual({ trakt: { clientId: "release-trakt" }, simkl: { clientId: "release-simkl" } });
    expect(watchSyncCredentials({ TANTALAR_SECRET_TRAKT_CLIENT_ID: "own", TANTALAR_SECRET_TRAKT_CLIENT_SECRET: "own-secret" }, release).trakt)
      .toEqual({ clientId: "own", clientSecret: "own-secret" });
    // An operator's secret never travels with the release's client ID.
    expect(watchSyncCredentials({ TANTALAR_SECRET_SIMKL_CLIENT_SECRET: "own-secret" }, release).simkl).toEqual({ clientId: "release-simkl" });
  });

  it("reports unconfigured providers and refuses to pair them", async () => {
    credentials = {};
    const current = await status();
    expect(current.providers.map((p: { id: string; configured: boolean; connected: boolean }) => [p.id, p.configured, p.connected]))
      .toEqual([["trakt", false, false], ["simkl", false, false]]);
    const pair = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair", headers: as(viewer) });
    expect(pair.statusCode).toBe(409);
    expect(calls).toHaveLength(0);
  });

  it("acts only for the signed-in session account", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/watch-sync" })).statusCode).toBe(401);
    const key = await app.inject({ method: "GET", url: "/api/v1/watch-sync?viewerId=viewer", headers: { authorization: `Bearer ${apiKey}` } });
    expect(key.statusCode).toBe(403);
    const named = await app.inject({ method: "GET", url: "/api/v1/watch-sync?viewerId=other", headers: as(viewer) });
    expect(named.statusCode).toBe(400);
    const body = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair", headers: as(viewer), payload: { userId: "other" } });
    expect(body.statusCode).toBe(400);
    const noCsrf = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair", headers: { cookie: viewer.cookie } });
    expect(noCsrf.statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/letterboxd/pair", headers: as(viewer) })).statusCode).toBe(404);
  });
});

describe("device pairing", () => {
  it("pairs Trakt server-side, respects the poll interval and never exposes secrets", async () => {
    const started = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair", headers: as(viewer) });
    const pairing = started.json().providers[0].pairing;
    expect(pairing).toMatchObject({ userCode: "AB12CD34", verificationUrl: "https://auth.trakt.tv/activate", verificationUrlComplete: "https://auth.trakt.tv/activate/AB12CD34", intervalSeconds: 5 });
    expect(started.body).not.toContain(DEVICE_CODE);
    expect(calls[0]!.headers).toMatchObject({ "trakt-api-version": "2", "trakt-api-key": "trakt-client-id" });
    expect(calls[0]!.headers["user-agent"]).toMatch(/^Tantalar\//);

    // Too early: the server answers without asking Trakt.
    const early = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair/check", headers: as(viewer) });
    expect(early.json().state).toBe("pending");
    expect(calls).toHaveLength(1);

    traktTokenStatus = [400];
    clock += 6_000;
    expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair/check", headers: as(viewer) })).json().state).toBe("pending");
    clock += 6_000;
    const done = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair/check", headers: as(viewer) });
    expect(done.json().state).toBe("connected");
    const trakt = done.json().providers[0];
    expect(trakt).toMatchObject({ connected: true, account: "robin-test", pairing: null });
    for (const secret of [DEVICE_CODE, TRAKT_ACCESS, TRAKT_REFRESH]) expect(done.body).not.toContain(secret);
    expect(calls.find((call) => call.url.pathname === "/oauth/device/token")!.body).toEqual({ code: DEVICE_CODE, client_id: "trakt-client-id" });

    // Tokens live in the SecretStore under the viewer's own reference.
    const stored = JSON.parse(readFileSync(secretsPath, "utf8")).secrets[WATCH_SYNC_OWNER];
    const viewerRef = Object.keys(stored).find((key) => key.startsWith("trakt:"))!;
    expect(JSON.parse(stored[viewerRef]).tokens).toMatchObject({ accessToken: TRAKT_ACCESS, refreshToken: TRAKT_REFRESH });
    // Another account sees nothing of it.
    expect((await providerStatus("trakt", other)).connected).toBe(false);
    expect(events.map((event) => event.type)).toEqual(["dev.tantalar.event.watch-sync.connected"]);
    expect(JSON.stringify(events)).not.toContain(TRAKT_ACCESS);
  });

  it("fills in the Trakt code only on the known activation page", async () => {
    const start = async (verification_url: string) => {
      swap.fetch = async () => json(200, { device_code: DEVICE_CODE, user_code: "AB/1?2", verification_url, expires_in: 600, interval: 5 });
      try {
        return (await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair", headers: as(viewer) })).json().providers[0].pairing;
      } finally { swap.fetch = null; }
    };
    expect((await start("https://auth.trakt.tv/activate")).verificationUrlComplete).toBe("https://auth.trakt.tv/activate/AB%2F1%3F2");
    const other = await start("https://trakt.tv/link");
    expect(other.verificationUrl).toBe("https://trakt.tv/link");
    expect(other).not.toHaveProperty("verificationUrlComplete");
  });

  it.each([
    "http://auth.trakt.tv/activate", "https://trakt.tv.example.com/activate", "https://eviltrakt.tv/activate",
    "https://trakt.tv@example.com/", "javascript:alert(1)", undefined,
  ])("refuses the approval page %s", async (verification_url) => {
    swap.fetch = async () => json(200, { device_code: DEVICE_CODE, user_code: "AB12CD34", verification_url, expires_in: 600, interval: 5 });
    try {
      const started = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair", headers: as(viewer) });
      expect(started.statusCode).toBe(502);
      expect((await providerStatus("trakt")).pairing).toBeNull();
    } finally { swap.fetch = null; }
  });

  it("drops a prefilled Simkl link on another domain and keeps the code entry page", async () => {
    swap.fetch = async () => json(200, { device_code: DEVICE_CODE, user_code: "BDWP-HQPK", verification_uri: "https://simkl.com/pin", verification_uri_complete: "https://example.com/pin?user_code=BDWP-HQPK", expires_in: 900, interval: 5 });
    try {
      const started = await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair", headers: as(viewer) });
      expect(started.json().providers[1].pairing.verificationUrl).toBe("https://simkl.com/pin");
      expect(started.json().providers[1].pairing).not.toHaveProperty("verificationUrlComplete");
    } finally { swap.fetch = null; }
  });

  it("ends the request when the service refuses this server's application", async () => {
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair", headers: as(viewer) });
    clock += 6_000;
    simklPoll = [{ status: 401, body: { error: "invalid_client" } }];
    const checked = await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair/check", headers: as(viewer) });
    expect(checked.statusCode).toBe(502);
    expect(checked.json().error).toBe("Simkl does not recognise this server's application ID. Ask the administrator to check the server configuration.");
    expect((await providerStatus("simkl")).pairing).toBeNull();
  });

  it("keeps the request when the service is briefly unavailable", async () => {
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair", headers: as(viewer) });
    clock += 6_000;
    simklPoll = [{ status: 503, body: {} }];
    expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair/check", headers: as(viewer) })).statusCode).toBe(502);
    expect((await providerStatus("simkl")).pairing).not.toBeNull();
  });

  it("asks for a new link when the server's client ID changes, and still unlinks without one", async () => {
    await connect("trakt");
    credentials = { trakt: { clientId: "another-client-id" } };
    expect(await providerStatus("trakt")).toMatchObject({ connected: true, needsReconnect: true });
    calls = [];
    const sync = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    expect(sync.statusCode).toBe(409);
    expect(calls).toHaveLength(0);
    await connect("trakt");
    expect(await providerStatus("trakt")).toMatchObject({ connected: true, needsReconnect: false });

    credentials = {};
    expect(await providerStatus("trakt")).toMatchObject({ configured: false, connected: true });
    const unlinked = await app.inject({ method: "DELETE", url: "/api/v1/watch-sync/trakt", headers: as(viewer) });
    expect(unlinked.json().providers[0]).toMatchObject({ configured: false, connected: false });
    expect(readFileSync(secretsPath, "utf8")).not.toContain(TRAKT_ACCESS);
  });

  it("ends the Trakt flow when the viewer denies or the code expires", async () => {
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair", headers: as(viewer) });
    traktTokenStatus = [418];
    clock += 6_000;
    expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair/check", headers: as(viewer) })).json()).toMatchObject({ state: "denied" });
    expect((await providerStatus("trakt")).pairing).toBeNull();
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair", headers: as(viewer) });
    clock += 700_000;
    expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/pair/check", headers: as(viewer) })).json().state).toBe("expired");
  });

  it("pairs Simkl with AUTH V2, write scope and the required app parameters", async () => {
    simklPoll = [{ status: 400, body: { error: "authorization_pending" } }, { status: 400, body: { error: "slow_down" } }];
    const started = await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair", headers: as(viewer) });
    expect(started.json().providers[1].pairing).toMatchObject({ userCode: "BDWP-HQPK", verificationUrlComplete: "https://simkl.com/pin?user_code=BDWP-HQPK" });
    const device = calls[0]!;
    expect(device.body).toEqual({ client_id: "simkl-client-id", scope: "media:read media:write" });
    expect(Object.fromEntries(device.url.searchParams)).toMatchObject({ client_id: "simkl-client-id", "app-name": "tantalar" });
    expect(device.url.searchParams.get("app-version")).toBeTruthy();
    clock += 6_000;
    expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair/check", headers: as(viewer) })).json().state).toBe("pending");
    clock += 6_000;
    expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair/check", headers: as(viewer) })).json().state).toBe("pending");
    // slow_down adds 5 seconds: 6 seconds later is still too early.
    clock += 6_000;
    const pollsBefore = calls.length;
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair/check", headers: as(viewer) });
    expect(calls.length).toBe(pollsBefore);
    clock += 5_000;
    const done = await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/pair/check", headers: as(viewer) });
    expect(done.json().state).toBe("connected");
    expect(done.json().providers[1].account).toBe("simkl_viewer");
    expect(calls.find((call) => call.url.pathname === "/oauth2/token")!.body)
      .toEqual({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: DEVICE_CODE, client_id: "simkl-client-id" });
  });
});

describe("sync now", () => {
  beforeEach(() => {
    const unwatchedLater = new Date(Date.parse("2026-12-10T00:00:00Z")).toISOString();
    entries = [
      // Watched here, absent on the provider: export with the local date.
      { fileId: "arrival-hd", itemKey: "movie-arrival", kind: "movie", watched: true, watchedAt: "2026-12-01T20:00:00.000Z", libraryId: "main" },
      { fileId: "arrival-uhd", itemKey: "movie-arrival", kind: "movie", watched: true, watchedAt: "2026-12-02T20:00:00.000Z", libraryId: "main" },
      // Watched on the provider only: import once for the movie, not per version.
      { fileId: "dune-hd", itemKey: "movie-dune", kind: "movie", watched: false, libraryId: "main" },
      { fileId: "dune-uhd", itemKey: "movie-dune", kind: "movie", watched: false, libraryId: "main" },
      // Unwatched here after the provider's last play: the local unwatch wins.
      { fileId: "heat", itemKey: "movie-heat", kind: "movie", watched: false, unwatchedAt: unwatchedLater, libraryId: "main" },
      // No reliable IDs: never shared.
      { fileId: "fixture", itemKey: "movie-fixture", kind: "movie", watched: true, libraryId: "main" },
      { fileId: "home-video", itemKey: "existing:home-video", kind: "movie", watched: true, libraryId: "main" },
      // Episodes: one watched on both sides, one only on the provider.
      { fileId: "sev-1", itemKey: "series-severance:S01E01", kind: "series", watched: true, watchedAt: "2026-11-01T20:00:00.000Z", libraryId: "main" },
      { fileId: "sev-2", itemKey: "series-severance:S01E02", kind: "series", watched: false, libraryId: "main" },
      // Hidden library: never read, never shared.
      { fileId: "private", itemKey: "movie-private", kind: "movie", watched: true, libraryId: "private" },
    ];
    traktWatchedMovies = [
      { plays: 2, last_watched_at: "2026-11-20T20:00:00.000Z", movie: { title: "Dune", ids: { trakt: 1, tmdb: 438631, imdb: "tt1160419" } } },
      { plays: 1, last_watched_at: "2026-12-01T20:00:00.000Z", movie: { title: "Heat", ids: { trakt: 2, tmdb: 949 } } },
      { plays: 1, last_watched_at: "2026-10-01T20:00:00.000Z", movie: { title: "Not in library", ids: { trakt: 3, tmdb: 12 } } },
    ];
    traktWatchedShows = [{ plays: 2, show: { title: "Severance", ids: { trakt: 9, tvdb: 371980, tmdb: 95396, imdb: "tt11280740" } },
      seasons: [{ number: 1, episodes: [
        { number: 1, plays: 1, last_watched_at: "2026-11-01T20:00:00.000Z" },
        { number: 2, plays: 1, last_watched_at: "2026-11-02T20:00:00.000Z" },
      ] }] }];
  });

  it("exports the original date of a Trakt import to Simkl", async () => {
    await connect("trakt");
    await connect("simkl");
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    await settle("trakt");
    calls = [];
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/sync", headers: as(viewer) });
    await settle("simkl");
    const upload = calls.find(call => call.url.pathname === "/sync/history")!;
    expect(upload.body.movies.find((row: any) => row.ids.tmdb === 438631).watched_at).toBe("2026-11-20T20:00:00.000Z");
  });

  it("respects cancellation during a provider check", async () => {
    const url = "/api/v1/watch-sync/trakt/pair";
    await app.inject({ method: "POST", url, headers: as(viewer) });
    clock += 6_000;
    swap.fetch = async (input, init) => {
      if (String(input).endsWith("/users/settings")) await app.inject({ method: "DELETE", url, headers: as(viewer) });
      return fakeFetch(input, init);
    };
    try {
      await app.inject({ method: "POST", url: url + "/check", headers: as(viewer) });
      expect(await providerStatus("trakt")).toMatchObject({ connected: false, pairing: null });
    } finally { swap.fetch = null; }
  });

  it.each(["trakt", "simkl"] as const)("stops before uploading when %s repeats a page or returns invalid data", async id => {
    await connect(id);
    calls = [];
    let reads = 0;
    swap.fetch = async (input, init) => {
      if (String(input).includes("/sync/watched/movies") || String(input).includes("/sync/all-items/movies")) {
        reads++;
        return id === "trakt" ? json(200, traktWatchedMovies) : new Response("not JSON");
      }
      return fakeFetch(input, init);
    };
    try {
      await app.inject({ method: "POST", url: `/api/v1/watch-sync/${id}/sync`, headers: as(viewer) });
      const done = await settle(id);
      expect(done.lastSync.outcome).toBe("failed");
      expect(reads).toBeLessThanOrEqual(2);
      expect(calls.some(call => call.url.pathname === "/sync/history")).toBe(false);
    } finally { swap.fetch = null; }
  });

  it("imports and exports watched titles without deleting or duplicating remote history", async () => {
    await connect("trakt");
    calls = [];
    const started = await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    expect(started.statusCode).toBe(202);
    const done = await settle("trakt");
    expect(done.lastSync).toMatchObject({ outcome: "complete", imported: 2, exported: 1, inSync: 1, keptUnwatched: 1, skipped: 2, notFound: 0, notInLibrary: 1, failed: 0 });

    expect(viewerCalls).toEqual([{ userId: expect.any(String), libraries: ["main"] }]);
    expect(setWatchedCalls.map(call => [call.fileId, call.watched, call.importedWatchTime])).toEqual([
      ["dune-hd", true, "2026-11-20T20:00:00.000Z"],
      ["sev-2", true, "2026-11-02T20:00:00.000Z"],
    ]);
    const uploads = calls.filter((call) => call.url.pathname === "/sync/history");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.body).toEqual({ movies: [{ ids: { tmdb: 329865, imdb: "tt2543164" }, watched_at: "2026-12-02T20:00:00.000Z" }], shows: [] });
    expect(uploads[0]!.headers.authorization).toBe(`Bearer ${TRAKT_ACCESS}`);
    // Nothing removes remote history.
    expect(calls.some((call) => call.url.pathname.includes("remove"))).toBe(false);
    // Trakt pages are read until the page count ends.
    expect(calls.filter((call) => call.url.pathname === "/sync/watched/movies").map((call) => call.url.searchParams.get("page"))).toEqual(["1", "2", "3"]);

    // A second sync finds everything in step and uploads nothing.
    calls = [];
    setWatchedCalls.length = 0;
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    const again = await settle("trakt");
    expect(again.lastSync).toMatchObject({ outcome: "complete", imported: 0, exported: 0, inSync: 4, keptUnwatched: 1 });
    expect(calls.some((call) => call.url.pathname === "/sync/history")).toBe(false);
    expect(setWatchedCalls).toEqual([]);
    expect(events.filter((event) => event.type.endsWith(".synced"))).toHaveLength(2);
    expect(JSON.stringify(events)).not.toMatch(/secret/);
  });

  it("refuses a second sync while one runs and a sync before connecting", async () => {
    expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) })).statusCode).toBe(409);
    await connect("trakt");
    const first = app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    const second = app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    const codes = [(await first).statusCode, (await second).statusCode].sort();
    expect(codes).toEqual([202, 409]);
    await settle("trakt");
  });

  it("never reports a finished sync without its result", async () => {
    await connect("trakt");
    let finishSync!: () => void;
    const syncing = new Promise<void>((reached) => {
      hooks.watched = () => { reached(); return new Promise<void>((resolve) => { finishSync = resolve; }); };
    });
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    await syncing;
    // This status request reads the connection before the sync saves its result, and answers after the sync ends.
    let endRead!: () => void;
    const until = new Promise<void>((resolve) => { endRead = resolve; });
    const read = new Promise<void>((reached) => { holdRead = { reached, until }; });
    const answer = providerStatus("trakt");
    await read;
    delete hooks.watched;
    finishSync();
    expect((await settle("trakt")).lastSync).not.toBeNull();
    endRead();
    const { syncing: stillSyncing, lastSync } = await answer;
    // The page stops asking when `syncing` is false, so it must then have the result.
    expect(stillSyncing || lastSync !== null).toBe(true);
  });

  it("refreshes a token near expiry and stores the new single-use refresh token first", async () => {
    await connect("trakt");
    clock += 6.5 * 24 * 60 * 60 * 1000;
    calls = [];
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    await settle("trakt");
    expect(calls[0]!.url.pathname).toBe("/oauth/token");
    expect(calls[0]!.body).toEqual({ refresh_token: TRAKT_REFRESH, client_id: "trakt-client-id", redirect_uri: "urn:ietf:wg:oauth:2.0:oob", grant_type: "refresh_token" });
    expect(calls.filter((call) => call.url.pathname !== "/oauth/token").every((call) => call.headers.authorization === "Bearer trakt-access-secret-2")).toBe(true);
    const stored = JSON.parse(readFileSync(secretsPath, "utf8")).secrets[WATCH_SYNC_OWNER];
    const viewerRef = Object.keys(stored).find((key) => key.startsWith("trakt:"))!;
    expect(JSON.parse(stored[viewerRef]).tokens.refreshToken).toBe("trakt-refresh-secret-2");
  });

  it("reports partial results when imports and uploads fail", async () => {
    await connect("trakt");
    failSetWatched = new Set(["dune-hd"]);
    traktHistoryStatus = 500;
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    const done = await settle("trakt");
    expect(done.lastSync).toMatchObject({ outcome: "partial", imported: 1, exported: 0, failed: 2 });
    expect(done.lastSync.message).toBe("Trakt could not add to your history (HTTP 500).");
    expect(JSON.stringify(done)).not.toMatch(/secret/);
  });

  it("asks the viewer to reconnect when Trakt rejects the connection", async () => {
    await connect("trakt");
    // Revoked on Trakt: reads answer 401 and the refresh fails.
    const realFetch = fakeFetch;
    const failing: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith("/sync/watched")) return json(401, { error: "invalid_token" });
      if (url.pathname === "/oauth/token") return json(400, { error: "invalid_grant", error_description: "revoked" });
      return realFetch(input, init);
    };
    swap.fetch = failing;
    try {
      await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
      const done = await settle("trakt");
      expect(done).toMatchObject({ connected: true, needsReconnect: true });
      expect(done.lastSync).toMatchObject({ outcome: "failed", message: "Trakt needs you to link your account again." });
    } finally {
      swap.fetch = null;
    }
  });

  it("syncs Simkl episodes, keeps anime out of imports and waits out the write lock", async () => {
    await connect("simkl");
    traktWatchedMovies = [];
    simklShows = [{ status: "watching", last_watched_at: "2026-11-02T20:00:00Z", show: { title: "Severance", ids: { simkl: 1, tvdb: "371980", tmdb: "95396" } },
      seasons: [{ number: 1, episodes: [{ number: 2, watched_at: "2026-11-02T20:00:00Z" }] }] }];
    simklAnime = [{ status: "completed", show: { title: "Anime", ids: { simkl: 2, tmdb: "95396" } }, seasons: [{ number: 1, episodes: [{ number: 1, watched_at: "2026-11-03T20:00:00Z" }] }] }];
    simklHistoryReplies = [{ status: 400, body: { error: "RATE_LIMIT", code: 400 } }];
    calls = [];
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/simkl/sync", headers: as(viewer) });
    const done = await settle("simkl");
    // S01E02 imports; S01E01 matches the anime row, so it is not uploaded again.
    expect(setWatchedCalls.map((call) => call.fileId)).toEqual(["sev-2"]);
    const uploads = calls.filter((call) => call.url.pathname === "/sync/history");
    expect(uploads).toHaveLength(2);
    expect(sleeps).toContain(21_000);
    expect(uploads[1]!.body).toEqual({ movies: [{ ids: { tmdb: 329865, imdb: "tt2543164" }, watched_at: "2026-12-02T20:00:00.000Z" }], shows: [] });
    for (const call of calls) expect(call.url.searchParams.get("client_id")).toBe("simkl-client-id");
    expect(done.lastSync).toMatchObject({ outcome: "complete", imported: 1, exported: 1, inSync: 1 });
  });

  it("disconnects, revokes the grant and deletes the stored tokens", async () => {
    await connect("simkl");
    calls = [];
    const disconnected = await app.inject({ method: "DELETE", url: "/api/v1/watch-sync/simkl", headers: as(viewer) });
    expect(disconnected.json().providers[1]).toMatchObject({ connected: false, lastSync: null });
    expect(calls.map((call) => call.url.pathname)).toEqual(["/oauth2/revoke"]);
    expect(calls[0]!.body).toEqual({ client_id: "simkl-client-id", token: SIMKL_REFRESH });
    expect(readFileSync(secretsPath, "utf8")).not.toContain(SIMKL_ACCESS);
    expect(events.at(-1)?.type).toBe("dev.tantalar.event.watch-sync.disconnected");
  });
});

describe("sync failure paths", () => {
  const viewerRef = () => Object.keys(JSON.parse(readFileSync(secretsPath, "utf8")).secrets[WATCH_SYNC_OWNER] ?? {}).find((key) => key.startsWith("trakt:"));

  beforeEach(() => {
    entries = [{ fileId: "arrival", itemKey: "movie-arrival", kind: "movie", watched: true, watchedAt: "2026-12-01T20:00:00.000Z", libraryId: "main" }];
    traktWatchedMovies = [];
    traktWatchedShows = [];
  });

  it("never re-sends accepted batches after a 401 and a refresh", async () => {
    entries = Array.from({ length: 150 }, (_, i) => ({ fileId: `bulk-${i}`, itemKey: `movie-bulk-${i}`, kind: "movie" as const, watched: true, watchedAt: "2026-12-01T20:00:00.000Z", libraryId: "main" }));
    await connect("trakt");
    traktHistoryQueue = [201, 401];
    calls = [];
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    const done = await settle("trakt");
    const posts = calls.filter((call) => call.url.pathname === "/sync/history");
    const batches = posts.map((call) => call.body.movies.map((movie: { ids: { tmdb: number } }) => movie.ids.tmdb));
    expect(batches.map((batch) => batch.length)).toEqual([100, 50, 50]);
    // The rejected second batch is sent again with the new token; the accepted first batch is not.
    expect(batches[2]).toEqual(batches[1]);
    expect(new Set([...batches[0]!, ...batches[2]!]).size).toBe(150);
    expect(posts[2]!.headers.authorization).toBe("Bearer trakt-access-secret-2");
    expect(done.lastSync).toMatchObject({ outcome: "complete", exported: 150, failed: 0 });
  });

  it("counts only unsent titles as failed when the retry also fails", async () => {
    entries = Array.from({ length: 150 }, (_, i) => ({ fileId: `bulk-${i}`, itemKey: `movie-bulk-${i}`, kind: "movie" as const, watched: true, libraryId: "main" }));
    await connect("trakt");
    traktHistoryQueue = [201, 401, 401];
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    const done = await settle("trakt");
    expect(done.lastSync).toMatchObject({ outcome: "partial", exported: 100, failed: 50 });
    expect(done.needsReconnect).toBe(true);
  });

  it("refuses to disconnect during a sync and a late refresh never restores a removed connection", async () => {
    await connect("trakt");
    let release!: () => void;
    let reached!: () => void;
    const atGate = new Promise<void>((resolve) => { reached = resolve; });
    hooks.watched = () => { reached(); return new Promise<void>((resolve) => { release = resolve; }); };
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    await atGate;
    expect((await app.inject({ method: "DELETE", url: "/api/v1/watch-sync/trakt", headers: as(viewer) })).statusCode).toBe(409);
    delete hooks.watched;
    release();
    await settle("trakt");

    // The tokens are removed while a refresh is in flight (for example by an administrator).
    clock += 6.5 * 24 * 60 * 60 * 1000;
    const removed = viewerRef()!;
    hooks.refresh = async () => { await secrets.delete(WATCH_SYNC_OWNER, removed); };
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    const done = await settle("trakt");
    expect(done.connected).toBe(false);
    expect(viewerRef()).toBeUndefined();
    expect(readFileSync(secretsPath, "utf8")).not.toContain("trakt-access-secret-2");
  });

  it("survives a secret store failure while recording the result", async () => {
    await connect("trakt");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      hooks.watched = async () => { secretFault = true; };
      await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
      for (let i = 0; i < 400 && !events.some((event) => event.type.endsWith(".synced")); i++) await new Promise((resolve) => setTimeout(resolve, 5));
      secretFault = false;
      delete hooks.watched;
      const done = await settle("trakt");
      expect(done.syncing).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      // A new sync can start: the running flag was released.
      expect((await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) })).statusCode).toBe(202);
      await settle("trakt");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reads Trakt pages until an empty page when the page count header is missing", async () => {
    traktNoPageCount = true;
    traktWatchedMovies = [
      { plays: 1, last_watched_at: "2026-11-01T20:00:00.000Z", movie: { ids: { tmdb: 12 } } },
      { plays: 1, last_watched_at: "2026-11-01T20:00:00.000Z", movie: { ids: { tmdb: 13 } } },
      { plays: 1, last_watched_at: "2026-11-01T20:00:00.000Z", movie: { ids: { tmdb: 329865 } } },
    ];
    await connect("trakt");
    calls = [];
    await app.inject({ method: "POST", url: "/api/v1/watch-sync/trakt/sync", headers: as(viewer) });
    const done = await settle("trakt");
    expect(calls.filter((call) => call.url.pathname === "/sync/watched/movies").map((call) => call.url.searchParams.get("page"))).toEqual(["1", "2", "3", "4"]);
    // Arrival is on page 3, so it is not uploaded again.
    expect(calls.some((call) => call.url.pathname === "/sync/history")).toBe(false);
    expect(done.lastSync).toMatchObject({ outcome: "complete", inSync: 1, exported: 0 });
  });
});

describe("merge plan", () => {
  it("uploads a movie once across records with a shared ID and different metadata coverage", () => {
    const { units } = localUnits([
      { fileId: "a", itemKey: "movie-a", kind: "movie", watched: true, metadataSnapshot: { kind: "movie", provider: "tmdb", externalIds: { tmdb: "10", imdb: "tt0000010" } } },
      { fileId: "b", itemKey: "movie-b", kind: "movie", watched: true, metadataSnapshot: { kind: "movie", provider: "tmdb", externalIds: { tmdb: "10" } } },
    ]);
    expect(planSync(units, { movies: [], episodes: [] }).exports).toHaveLength(1);
  });

  it("matches only when IDs agree and imports a remote watch newer than a local unwatch", () => {
    const { units } = localUnits([
      { fileId: "a", itemKey: "movie-a", kind: "movie", watched: false, unwatchedAt: "2026-12-01T00:00:00Z", metadataSnapshot: { kind: "movie", provider: "tmdb", externalIds: { tmdb: "10", imdb: "tt0000010" } } },
      { fileId: "b", itemKey: "movie-b", kind: "movie", watched: false, metadataSnapshot: { kind: "movie", provider: "tmdb", externalIds: { tmdb: "20", imdb: "tt0000020" } } },
    ]);
    const plan = planSync(units, {
      movies: [
        { ids: { tmdb: "10" }, watchedAt: "2026-12-05T00:00:00.000Z" },
        // Same TMDB ID, different IMDb ID: not the same title.
        { ids: { tmdb: "20", imdb: "tt9999999" }, watchedAt: "2026-12-05T00:00:00.000Z" },
      ],
      episodes: [],
    });
    expect(plan.imports.map((unit) => unit.fileId)).toEqual(["a"]);
    expect(plan.notInLibrary).toBe(1);
  });
});

describe("watch sync with a file that holds two episodes", () => {
  const metadataSnapshot = { kind: "series", provider: "tmdb", externalIds: { tmdb: "2316" } };
  const item = (itemKey: string, watched: boolean, extra: object = {}) => ({ fileId: `file-${itemKey}`, itemKey, kind: "series", watched,
    ...(watched ? { watchedAt: "2026-12-20T20:00:00.000Z" } : {}), metadataSnapshot, ...extra });
  const remote = (episodes: Record<number, string>, importable = true) => ({ movies: [], episodes: Object.entries(episodes).map(([episode, day]) =>
    ({ show: { tmdb: "2316" }, season: 6, episode: Number(episode), watchedAt: `2026-12-${day}T20:00:00.000Z`, importable })) });

  it("sends every finished episode of the file", () => {
    const { units, skipped } = localUnits([item("series-office:S06E03", true), item("series-office:S06E04-E05", true)]);
    const plan = planSync(units, { movies: [], episodes: [] });
    expect({ skipped, sent: plan.exports.map(unit => `S${unit.season}E${unit.episode}`) }).toEqual({ skipped: 0, sent: ["S6E3", "S6E4", "S6E5"] });
  });

  it("marks the file watched when the service has both episodes", () => {
    const { units } = localUnits([item("series-office:S06E04-E05", false)]);
    const plan = planSync(units, { movies: [], episodes: [4, 5].map(episode => ({ show: { tmdb: "2316" }, season: 6, episode, watchedAt: "2026-12-21T20:00:00.000Z", importable: true })) });
    expect(plan.notInLibrary).toBe(0);
    expect(plan.imports.map(entry => entry.fileId)).toEqual(["file-series-office:S06E04-E05"]);
  });

  it("imports one watched mark with the last date, and none while an episode is missing", () => {
    const { units } = localUnits([item("series-office:S06E04-E05", false)]);
    expect(planSync(units, remote({ 4: "21", 5: "22" })).imports).toEqual([{ fileId: "file-series-office:S06E04-E05", importedWatchTime: "2026-12-22T20:00:00.000Z" }]);
    expect(planSync(units, remote({ 4: "21" }))).toMatchObject({ imports: [], notInLibrary: 0, keptUnwatched: 0 });
    expect(planSync(units, remote({ 4: "21", 5: "22" }, false)).imports).toEqual([]);
  });

  it("keeps the file unwatched when one episode was completed before the viewer unwatched it", () => {
    const { units } = localUnits([item("series-office:S06E04-E05", false, { unwatchedAt: "2026-12-21T22:00:00.000Z" })]);
    expect(planSync(units, remote({ 4: "21", 5: "22" }))).toMatchObject({ imports: [], keptUnwatched: 1 });
    expect(planSync(units, remote({ 4: "22", 5: "23" })).imports).toHaveLength(1);
  });

  it("sends only the episode that the service does not have, and counts a file without IDs once", () => {
    const { units } = localUnits([item("series-office:S06E04-E05", true)]);
    expect(planSync(units, remote({ 4: "20" }))).toMatchObject({ inSync: 1, exports: [{ season: 6, episode: 5 }] });
    expect(localUnits([item("series-other:S01E01-E03", true, { metadataSnapshot: null })])).toEqual({ units: [], skipped: 1 });
  });
});
