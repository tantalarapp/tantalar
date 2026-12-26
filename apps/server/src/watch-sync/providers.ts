/**
 * Trakt and Simkl clients for opt-in watch history sync.
 *
 * Both use the device flow, so the server never handles the viewer's provider
 * password and the browser never sees a device code or a token. Requests carry
 * only watched movies and episodes with their TMDB, IMDb or TVDB IDs.
 *
 * Checked against the provider documentation on 2026-12-24:
 *  - Trakt: github.com/trakt/trakt-api (projects/api/src/contracts: oauth, sync;
 *    projects/developer/src/lib/guides: authentication-oauth, api-url) and
 *    github.com/trakt/trakt-api/discussions 495, 655, 775 and 1031. Every OAuth
 *    route is on auth.trakt.tv, enforced from 2027-02-01; other calls stay on
 *    api.trakt.tv. `client_secret` optional and deprecated, access tokens last
 *    7 days, refresh tokens are single-use, /sync/watched pages hold at most
 *    250 items, and apps must not send duplicate plays to /sync/history.
 *  - Simkl: api.simkl.org (authentication, oauth2-device, oauth2-token,
 *    oauth2-tokens, oauth2-revoke, conventions/headers, get-all-items,
 *    add-to-history, rate-limits). AUTH V2 device flow with the
 *    `media:read media:write` scopes; every request names `client_id`,
 *    `app-name` and `app-version` and sends a User-Agent; POST is limited to
 *    one per second and /sync/history holds a short write lock per user. The
 *    client ID is public and safe to commit; a client secret never is.
 *
 * Errors never include tokens, device codes or provider response bodies.
 */
import { TANTALAR_RELEASE } from "../version.js";

export type ProviderId = "trakt" | "simkl";
export const PROVIDER_IDS: readonly ProviderId[] = ["trakt", "simkl"];
export const PROVIDER_NAMES: Readonly<Record<ProviderId, string>> = { trakt: "Trakt", simkl: "Simkl" };

export interface ProviderCredentials {
  clientId: string;
  /** Optional. Trakt deprecated it; Simkl needs it only for "Server apps & services" registrations. */
  clientSecret?: string;
}

export type WatchSyncCredentials = Partial<Record<ProviderId, ProviderCredentials>>;

/**
 * Public client IDs of the applications registered for Tantalar itself. An ID
 * here makes "Link account" work on every server without any setup. Client IDs
 * are public identifiers. Never add a client secret: a release cannot keep one.
 *
 * Empty until the project registers its applications. The watch history guide
 * lists the steps.
 */
export const RELEASE_CLIENT_IDS: Readonly<Partial<Record<ProviderId, string>>> = {};

/**
 * The application IDs of this server: the operator's TANTALAR_SECRET_* variables,
 * or else the release's own public client ID. Nothing comes from the browser.
 */
export function watchSyncCredentials(
  env: NodeJS.ProcessEnv = process.env,
  release: Readonly<Partial<Record<ProviderId, string>>> = RELEASE_CLIENT_IDS,
): WatchSyncCredentials {
  const read = (name: string) => env[name]?.trim() || undefined;
  const credentials: WatchSyncCredentials = {};
  for (const id of PROVIDER_IDS) {
    const clientId = read(`TANTALAR_SECRET_${id.toUpperCase()}_CLIENT_ID`);
    const clientSecret = read(`TANTALAR_SECRET_${id.toUpperCase()}_CLIENT_SECRET`);
    // An operator's secret belongs to the operator's own client ID, never to the release's.
    if (clientId) credentials[id] = { clientId, ...(clientSecret ? { clientSecret } : {}) };
    else if (release[id]) credentials[id] = { clientId: release[id] };
  }
  return credentials;
}

export interface Tokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
  scope?: string;
}

/** Only these IDs identify a title reliably on both providers. */
export interface MediaIds {
  tmdb?: string;
  imdb?: string;
  tvdb?: string;
}

export interface RemoteMovie { ids: MediaIds; watchedAt: string | null }
export interface RemoteEpisode {
  show: MediaIds;
  season: number;
  episode: number;
  watchedAt: string | null;
  /** False when the provider's episode numbers may differ from TVDB/TMDB numbers (Simkl anime). */
  importable: boolean;
}
export interface RemoteHistory { movies: RemoteMovie[]; episodes: RemoteEpisode[] }

export type HistoryUpload =
  | { kind: "movie"; ids: MediaIds; watchedAt?: string }
  | { kind: "episode"; show: MediaIds; season: number; episode: number; watchedAt?: string };

export interface UploadResult { sent: number; notFound: number }

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  /** Pre-filled approval link, when the provider gives one. */
  verificationUrlComplete?: string;
  expiresIn: number;
  interval: number;
}

export type DevicePoll =
  | { state: "pending" }
  | { state: "slow_down" }
  | { state: "expired" }
  | { state: "denied" }
  | { state: "connected"; tokens: Tokens };

/** A provider failure with a short message that is safe to show and store. */
export class ProviderError extends Error {
  /** Items accepted by earlier upload batches when a later batch failed. */
  sentBeforeFailure = 0;
  notFoundBeforeFailure = 0;
  constructor(
    message: string,
    readonly kind: "auth" | "rate_limit" | "client" | "unavailable" | "scope",
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface ProviderOptions {
  credentials: ProviderCredentials;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Clock for token expiry. It must be the clock that later compares the expiry. */
  now?: () => number;
  /** Per-request timeout. */
  timeoutMs?: number;
}

export interface WatchProvider {
  readonly id: ProviderId;
  readonly name: string;
  startDevice(): Promise<DeviceStart>;
  pollDevice(deviceCode: string): Promise<DevicePoll>;
  refresh(tokens: Tokens): Promise<Tokens>;
  revoke(tokens: Tokens): Promise<void>;
  account(tokens: Tokens): Promise<string | null>;
  readHistory(tokens: Tokens): Promise<RemoteHistory>;
  addHistory(tokens: Tokens, items: readonly HistoryUpload[]): Promise<UploadResult>;
}

const USER_AGENT = `Tantalar/${TANTALAR_RELEASE.version}`;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Keep only well-formed IDs. A malformed value never reaches a match or an upload. */
export function cleanIds(value: unknown): MediaIds {
  if (!value || typeof value !== "object") return {};
  const ids = value as Record<string, unknown>;
  const text = (input: unknown) => typeof input === "number" && Number.isInteger(input) ? String(input) : typeof input === "string" ? input.trim() : "";
  const tmdb = text(ids.tmdb);
  const imdb = text(ids.imdb);
  const tvdb = text(ids.tvdb);
  return {
    ...(/^[1-9]\d{0,9}$/.test(tmdb) ? { tmdb } : {}),
    ...(/^tt\d{5,10}$/.test(imdb) ? { imdb } : {}),
    ...(/^[1-9]\d{0,9}$/.test(tvdb) ? { tvdb } : {}),
  };
}

export const hasIds = (ids: MediaIds) => Boolean(ids.tmdb || ids.imdb || ids.tvdb);

/** Provider IDs as the request bodies expect them: TMDB and TVDB as integers. */
function requestIds(ids: MediaIds): Record<string, string | number> {
  return {
    ...(ids.tmdb ? { tmdb: Number(ids.tmdb) } : {}),
    ...(ids.imdb ? { imdb: ids.imdb } : {}),
    ...(ids.tvdb ? { tvdb: Number(ids.tvdb) } : {}),
  };
}

const isoOrNull = (value: unknown): string | null =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;

const positiveInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000 ? value : null;

/** Group uploads as `{movies, shows}` with each show's seasons and episodes. */
function historyBody(items: readonly HistoryUpload[], watchedAt: (value: string | undefined) => Record<string, string>) {
  const movies = items.flatMap((item) => item.kind === "movie" ? [{ ids: requestIds(item.ids), ...watchedAt(item.watchedAt) }] : []);
  const shows = new Map<string, { ids: Record<string, string | number>; seasons: Map<number, Array<Record<string, unknown>>> }>();
  for (const item of items) {
    if (item.kind !== "episode") continue;
    const key = JSON.stringify(requestIds(item.show));
    const show = shows.get(key) ?? { ids: requestIds(item.show), seasons: new Map() };
    shows.set(key, show);
    const episodes = show.seasons.get(item.season) ?? [];
    show.seasons.set(item.season, episodes);
    episodes.push({ number: item.episode, ...watchedAt(item.watchedAt) });
  }
  return {
    movies,
    shows: [...shows.values()].map((show) => ({
      ids: show.ids,
      seasons: [...show.seasons].map(([number, episodes]) => ({ number, episodes })),
    })),
  };
}

const countNotFound = (value: unknown): number => {
  if (!value || typeof value !== "object") return 0;
  let total = 0;
  for (const list of Object.values(value as Record<string, unknown>)) if (Array.isArray(list)) total += list.length;
  return total;
};

/** The browser opens this link, so accept only an HTTPS page on the service's own domain. */
function approvalUrl(value: unknown, domain: string): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const ownDomain = url.hostname === domain || url.hostname.endsWith(`.${domain}`);
    return url.protocol === "https:" && ownDomain && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

interface JsonResponse { status: number; body: unknown; headers: Headers }

const errorCode = (response: JsonResponse): string =>
  response.body && typeof response.body === "object" ? String((response.body as Record<string, unknown>).error ?? "") : "";

abstract class BaseProvider implements WatchProvider {
  abstract readonly id: ProviderId;
  abstract readonly name: string;
  protected readonly credentials: ProviderCredentials;
  protected readonly fetchImpl: typeof fetch;
  protected readonly sleep: (ms: number) => Promise<void>;
  protected readonly now: () => number;
  readonly #timeoutMs: number;

  constructor(options: ProviderOptions) {
    this.credentials = options.credentials;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
  }

  abstract startDevice(): Promise<DeviceStart>;
  abstract pollDevice(deviceCode: string): Promise<DevicePoll>;
  abstract refresh(tokens: Tokens): Promise<Tokens>;
  abstract revoke(tokens: Tokens): Promise<void>;
  abstract account(tokens: Tokens): Promise<string | null>;
  abstract readHistory(tokens: Tokens): Promise<RemoteHistory>;
  abstract addHistory(tokens: Tokens, items: readonly HistoryUpload[]): Promise<UploadResult>;

  protected async send(url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: unknown }): Promise<JsonResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method,
        headers: { "User-Agent": USER_AGENT, ...(init.body === undefined ? {} : { "Content-Type": "application/json" }), ...init.headers },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ProviderError(`${this.name} did not respond. Try again later.`, "unavailable");
    }
    const text = await response.text().catch(() => "");
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body, headers: response.headers };
  }

  /** Map a failed response to a safe error. */
  protected failure(response: JsonResponse, action: string): ProviderError {
    const code = errorCode(response);
    if (response.status === 401 && code === "invalid_client") {
      return new ProviderError(`${this.name} does not recognise this server's application ID. Ask the administrator to check the server configuration.`, "client", 401);
    }
    if (response.status === 401) return new ProviderError(`${this.name} no longer accepts this connection. Link your account again.`, "auth", 401);
    if (response.status === 403 && code === "insufficient_scope") {
      return new ProviderError(`${this.name} allowed read access only. Link your account again and allow changes to your history.`, "scope", 403);
    }
    if (response.status === 429 || (response.status === 400 && /^rate_limit$/i.test(code))) {
      return new ProviderError(`${this.name} asked Tantalar to slow down. Try again in a few minutes.`, "rate_limit", response.status);
    }
    if (response.status === 412) return new ProviderError(`${this.name} paused requests from this server for a short time. Try again in a few minutes.`, "rate_limit", 412);
    return new ProviderError(`${this.name} could not ${action} (HTTP ${response.status}).`, response.status >= 500 ? "unavailable" : "client", response.status);
  }

  /** Retry at most twice on a rate limit or a write lock, then return the last response. */
  protected async withRetry(run: () => Promise<JsonResponse>, retryDelayMs: (response: JsonResponse) => number | null): Promise<JsonResponse> {
    for (let attempt = 0; ; attempt++) {
      const response = await run();
      const delay = retryDelayMs(response);
      if (delay === null || attempt >= 2) return response;
      await this.sleep(delay);
    }
  }

  protected uploadFailure(response: JsonResponse, sent: number, notFound: number): ProviderError {
    const error = this.failure(response, "add to your history");
    error.sentBeforeFailure = sent;
    error.notFoundBeforeFailure = notFound;
    return error;
  }
}

const retryAfter = (response: JsonResponse, fallbackMs: number): number => {
  const seconds = Number(response.headers.get("retry-after"));
  return Math.min(60_000, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallbackMs);
};

// ---- Trakt ------------------------------------------------------------------

const TRAKT_API = "https://api.trakt.tv";
const TRAKT_AUTH = "https://auth.trakt.tv";
/**
 * The activation page takes the code as a path segment and keeps it through sign-in
 * (projects/playground/src/createDeviceTokenPoller.ts; redirect checked 2026-12-24).
 * Any other page from Trakt gets no prefilled link, so the viewer types the code.
 */
const TRAKT_ACTIVATE = `${TRAKT_AUTH}/activate`;
/** Device apps register this redirect URI; the refresh grant must repeat it. */
export const TRAKT_REDIRECT_URI = "urn:ietf:wg:oauth:2.0:oob";
const TRAKT_PAGE_LIMIT = 250;
const TRAKT_MAX_PAGES = 400;
const TRAKT_UPLOAD_BATCH = 100;

export class TraktProvider extends BaseProvider {
  readonly id = "trakt" as const;
  readonly name = "Trakt";

  #headers(tokens?: Tokens): Record<string, string> {
    return {
      "trakt-api-version": "2",
      "trakt-api-key": this.credentials.clientId,
      ...(tokens ? { Authorization: `Bearer ${tokens.accessToken}` } : {}),
    };
  }

  #secret(): Record<string, string> {
    return this.credentials.clientSecret ? { client_secret: this.credentials.clientSecret } : {};
  }

  #tokens(body: unknown): Tokens {
    const value = (body ?? {}) as Record<string, unknown>;
    if (typeof value.access_token !== "string" || !value.access_token) throw new ProviderError("Trakt sent an incomplete sign-in reply. Try again.", "unavailable");
    const expiresIn = Number(value.expires_in);
    return {
      accessToken: value.access_token,
      ...(typeof value.refresh_token === "string" && value.refresh_token ? { refreshToken: value.refresh_token } : {}),
      ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: this.now() + expiresIn * 1000 } : {}),
      ...(typeof value.scope === "string" ? { scope: value.scope } : {}),
    };
  }

  async startDevice(): Promise<DeviceStart> {
    const response = await this.send(`${TRAKT_AUTH}/oauth/device/code`, { method: "POST", headers: this.#headers(), body: { client_id: this.credentials.clientId } });
    if (response.status !== 200) throw this.failure(response, "start the connection");
    const body = (response.body ?? {}) as Record<string, unknown>;
    const verificationUrl = approvalUrl(body.verification_url, "trakt.tv");
    if (typeof body.device_code !== "string" || typeof body.user_code !== "string" || !verificationUrl) {
      throw new ProviderError("Trakt sent an incomplete connection code. Try again.", "unavailable");
    }
    return {
      deviceCode: body.device_code,
      userCode: body.user_code,
      verificationUrl,
      ...(verificationUrl === TRAKT_ACTIVATE ? { verificationUrlComplete: `${TRAKT_ACTIVATE}/${encodeURIComponent(body.user_code)}` } : {}),
      expiresIn: Math.max(60, Number(body.expires_in) || 600),
      interval: Math.max(1, Number(body.interval) || 5),
    };
  }

  async pollDevice(deviceCode: string): Promise<DevicePoll> {
    const response = await this.send(`${TRAKT_AUTH}/oauth/device/token`, {
      method: "POST",
      headers: this.#headers(),
      body: { code: deviceCode, client_id: this.credentials.clientId, ...this.#secret() },
    });
    switch (response.status) {
      case 200: return { state: "connected", tokens: this.#tokens(response.body) };
      case 400: return { state: "pending" };
      case 429: return { state: "slow_down" };
      case 404:
      case 409:
      case 410: return { state: "expired" };
      case 418: return { state: "denied" };
      default: throw this.failure(response, "finish the connection");
    }
  }

  async refresh(tokens: Tokens): Promise<Tokens> {
    if (!tokens.refreshToken) throw new ProviderError("Trakt needs you to link your account again.", "auth");
    const response = await this.send(`${TRAKT_AUTH}/oauth/token`, {
      method: "POST",
      headers: this.#headers(),
      body: {
        refresh_token: tokens.refreshToken,
        client_id: this.credentials.clientId,
        ...this.#secret(),
        redirect_uri: TRAKT_REDIRECT_URI,
        grant_type: "refresh_token",
      },
    });
    if (response.status === 401 && errorCode(response) === "invalid_client") throw this.failure(response, "renew the connection");
    if (response.status === 400 || response.status === 401) throw new ProviderError("Trakt needs you to link your account again.", "auth", response.status);
    if (response.status !== 200) throw this.failure(response, "renew the connection");
    return this.#tokens(response.body);
  }

  async revoke(tokens: Tokens): Promise<void> {
    await this.send(`${TRAKT_AUTH}/oauth/revoke`, {
      method: "POST",
      headers: this.#headers(),
      body: { token: tokens.accessToken, client_id: this.credentials.clientId, ...this.#secret() },
    });
  }

  async account(tokens: Tokens): Promise<string | null> {
    const response = await this.send(`${TRAKT_API}/users/settings`, { method: "GET", headers: this.#headers(tokens) });
    if (response.status !== 200) return null;
    const user = ((response.body ?? {}) as { user?: { username?: unknown } }).user;
    return typeof user?.username === "string" ? user.username.slice(0, 80) : null;
  }

  async #pages(tokens: Tokens, path: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    let previousPage: string | undefined;
    for (let page = 1; page <= TRAKT_MAX_PAGES; page++) {
      const response = await this.withRetry(
        () => this.send(`${TRAKT_API}${path}?page=${page}&limit=${TRAKT_PAGE_LIMIT}`, { method: "GET", headers: this.#headers(tokens) }),
        (result) => result.status === 429 ? retryAfter(result, 2_000) : null,
      );
      if (response.status !== 200) throw this.failure(response, "read your watched history");
      if (!Array.isArray(response.body)) throw new ProviderError("Trakt sent watched history in an unknown format.", "unavailable");
      if (response.body.length === 0) return rows;
      const currentPage = JSON.stringify(response.body);
      if (currentPage === previousPage) throw new ProviderError("Trakt repeated a history page. No titles were sent.", "unavailable");
      previousPage = currentPage;
      rows.push(...response.body);
      // An incomplete read would upload titles Trakt already has. Without a page count,
      // read on until an empty page instead of trusting the page size.
      const pageCount = Number(response.headers.get("x-pagination-page-count") ?? Number.NaN);
      if (Number.isInteger(pageCount) && pageCount > 0 && page >= pageCount) return rows;
    }
    throw new ProviderError("Trakt history has too many pages to read in one sync.", "unavailable");
  }

  async readHistory(tokens: Tokens): Promise<RemoteHistory> {
    const movies: RemoteMovie[] = [];
    for (const row of await this.#pages(tokens, "/sync/watched/movies")) {
      const entry = row as { movie?: { ids?: unknown }; last_watched_at?: unknown };
      const ids = cleanIds(entry.movie?.ids);
      if (hasIds(ids)) movies.push({ ids, watchedAt: isoOrNull(entry.last_watched_at) });
    }
    const episodes: RemoteEpisode[] = [];
    for (const row of await this.#pages(tokens, "/sync/watched/shows")) {
      const entry = row as { show?: { ids?: unknown }; seasons?: unknown };
      const show = cleanIds(entry.show?.ids);
      if (!hasIds(show) || !Array.isArray(entry.seasons)) continue;
      for (const season of entry.seasons as Array<{ number?: unknown; episodes?: unknown }>) {
        const seasonNumber = positiveInt(season?.number);
        if (seasonNumber === null || !Array.isArray(season.episodes)) continue;
        for (const episode of season.episodes as Array<{ number?: unknown; last_watched_at?: unknown }>) {
          const episodeNumber = positiveInt(episode?.number);
          if (episodeNumber !== null) episodes.push({ show, season: seasonNumber, episode: episodeNumber, watchedAt: isoOrNull(episode.last_watched_at), importable: true });
        }
      }
    }
    return { movies, episodes };
  }

  async addHistory(tokens: Tokens, items: readonly HistoryUpload[]): Promise<UploadResult> {
    let notFound = 0;
    for (let start = 0; start < items.length; start += TRAKT_UPLOAD_BATCH) {
      // Trakt limits authenticated POST requests to about one per second.
      if (start > 0) await this.sleep(1_100);
      const batch = items.slice(start, start + TRAKT_UPLOAD_BATCH);
      // Trakt does not deduplicate plays. A missing local date is sent as `unknown`, never as now.
      const body = historyBody(batch, (watchedAt) => ({ watched_at: watchedAt ?? "unknown" }));
      const response = await this.withRetry(
        () => this.send(`${TRAKT_API}/sync/history`, { method: "POST", headers: this.#headers(tokens), body }),
        (result) => result.status === 429 ? retryAfter(result, 2_000) : null,
      );
      if (response.status !== 200 && response.status !== 201) throw this.uploadFailure(response, start, notFound);
      notFound += countNotFound((response.body as { not_found?: unknown } | null)?.not_found);
    }
    return { sent: items.length, notFound };
  }
}

// ---- Simkl ------------------------------------------------------------------

const SIMKL_API = "https://api.simkl.com";
const SIMKL_SCOPE = "media:read media:write";
const SIMKL_UPLOAD_BATCH = 500;
/** /sync/history holds a write lock of about 20 seconds per user. */
const SIMKL_WRITE_LOCK_MS = 21_000;

export class SimklProvider extends BaseProvider {
  readonly id = "simkl" as const;
  readonly name = "Simkl";

  #url(path: string, query: Record<string, string> = {}): string {
    const url = new URL(path, SIMKL_API);
    url.searchParams.set("client_id", this.credentials.clientId);
    url.searchParams.set("app-name", "tantalar");
    url.searchParams.set("app-version", TANTALAR_RELEASE.version);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url.toString();
  }

  #headers(tokens?: Tokens): Record<string, string> {
    return tokens ? { Authorization: `Bearer ${tokens.accessToken}` } : {};
  }

  #client(): Record<string, string> {
    return { client_id: this.credentials.clientId, ...(this.credentials.clientSecret ? { client_secret: this.credentials.clientSecret } : {}) };
  }

  #tokens(body: unknown, previous?: Tokens): Tokens {
    const value = (body ?? {}) as Record<string, unknown>;
    if (typeof value.access_token !== "string" || !value.access_token) throw new ProviderError("Simkl sent an incomplete sign-in reply. Try again.", "unavailable");
    const expiresIn = Number(value.expires_in);
    const refreshToken = typeof value.refresh_token === "string" && value.refresh_token ? value.refresh_token : previous?.refreshToken;
    return {
      accessToken: value.access_token,
      ...(refreshToken ? { refreshToken } : {}),
      ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: this.now() + expiresIn * 1000 } : {}),
      ...(typeof value.scope === "string" ? { scope: value.scope } : {}),
    };
  }

  async startDevice(): Promise<DeviceStart> {
    const response = await this.send(this.#url("/oauth2/device"), { method: "POST", headers: {}, body: { client_id: this.credentials.clientId, scope: SIMKL_SCOPE } });
    if (response.status !== 200) throw this.failure(response, "start the connection");
    const body = (response.body ?? {}) as Record<string, unknown>;
    const verificationUrl = approvalUrl(body.verification_uri, "simkl.com");
    const verificationUrlComplete = approvalUrl(body.verification_uri_complete, "simkl.com");
    if (typeof body.device_code !== "string" || typeof body.user_code !== "string" || !verificationUrl) {
      throw new ProviderError("Simkl sent an incomplete connection code. Try again.", "unavailable");
    }
    return {
      deviceCode: body.device_code,
      userCode: body.user_code,
      verificationUrl,
      ...(verificationUrlComplete ? { verificationUrlComplete } : {}),
      expiresIn: Math.max(60, Number(body.expires_in) || 900),
      interval: Math.max(1, Number(body.interval) || 5),
    };
  }

  async pollDevice(deviceCode: string): Promise<DevicePoll> {
    const response = await this.send(this.#url("/oauth2/token"), {
      method: "POST",
      headers: {},
      body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, ...this.#client() },
    });
    if (response.status === 200) return { state: "connected", tokens: this.#tokens(response.body) };
    const code = errorCode(response);
    if (code === "authorization_pending") return { state: "pending" };
    if (code === "slow_down") return { state: "slow_down" };
    if (code === "expired_token" || code === "invalid_grant") return { state: "expired" };
    if (code === "access_denied") return { state: "denied" };
    throw this.failure(response, "finish the connection");
  }

  async refresh(tokens: Tokens): Promise<Tokens> {
    if (!tokens.refreshToken) throw new ProviderError("Simkl needs you to link your account again.", "auth");
    const response = await this.send(this.#url("/oauth2/token"), {
      method: "POST",
      headers: {},
      body: { grant_type: "refresh_token", refresh_token: tokens.refreshToken, ...this.#client() },
    });
    if (response.status === 401 && errorCode(response) === "invalid_client") throw this.failure(response, "renew the connection");
    if (response.status === 400 || response.status === 401) throw new ProviderError("Simkl needs you to link your account again.", "auth", response.status);
    if (response.status !== 200) throw this.failure(response, "renew the connection");
    return this.#tokens(response.body, tokens);
  }

  async revoke(tokens: Tokens): Promise<void> {
    // Revoking either half ends the whole grant. The endpoint always answers 200.
    await this.send(this.#url("/oauth2/revoke"), { method: "POST", headers: {}, body: { ...this.#client(), token: tokens.refreshToken ?? tokens.accessToken } });
  }

  async account(tokens: Tokens): Promise<string | null> {
    const response = await this.send(this.#url("/users/settings"), { method: "GET", headers: this.#headers(tokens) });
    if (response.status !== 200) return null;
    const user = ((response.body ?? {}) as { user?: { name?: unknown } }).user;
    return typeof user?.name === "string" ? user.name.slice(0, 80) : null;
  }

  async #items(tokens: Tokens, path: string, query: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await this.withRetry(
      () => this.send(this.#url(path, query), { method: "GET", headers: this.#headers(tokens) }),
      (result) => result.status === 429 ? retryAfter(result, 2_000) : null,
    );
    if (response.status !== 200) throw this.failure(response, "read your watched history");
    if (!response.body || typeof response.body !== "object" || Array.isArray(response.body)) {
      throw new ProviderError("Simkl sent watched history in an unknown format.", "unavailable");
    }
    const items = response.body as Record<string, unknown>;
    for (const field of ["movies", "shows", "anime"]) {
      if (field in items && !Array.isArray(items[field])) throw new ProviderError("Simkl sent watched history in an unknown format.", "unavailable");
    }
    return items;
  }

  #episodes(rows: unknown, importable: boolean): RemoteEpisode[] {
    if (!Array.isArray(rows)) return [];
    const episodes: RemoteEpisode[] = [];
    for (const row of rows as Array<{ show?: { ids?: unknown }; seasons?: unknown }>) {
      const show = cleanIds(row?.show?.ids);
      if (!hasIds(show) || !Array.isArray(row.seasons)) continue;
      for (const season of row.seasons as Array<{ number?: unknown; episodes?: unknown }>) {
        const seasonNumber = positiveInt(season?.number);
        if (seasonNumber === null || !Array.isArray(season.episodes)) continue;
        for (const episode of season.episodes as Array<{ number?: unknown; watched_at?: unknown }>) {
          const episodeNumber = positiveInt(episode?.number);
          if (episodeNumber !== null) episodes.push({ show, season: seasonNumber, episode: episodeNumber, watchedAt: isoOrNull(episode.watched_at), importable });
        }
      }
    }
    return episodes;
  }

  async readHistory(tokens: Tokens): Promise<RemoteHistory> {
    // One full read per explicit "Sync now". Tantalar never polls on a timer.
    const episodeQuery = { extended: "full", episode_watched_at: "yes", include_all_episodes: "original" };
    const movieRows = (await this.#items(tokens, "/sync/all-items/movies/completed", { extended: "full" })).movies;
    const movies: RemoteMovie[] = [];
    for (const row of Array.isArray(movieRows) ? movieRows as Array<{ movie?: { ids?: unknown }; last_watched_at?: unknown }> : []) {
      const ids = cleanIds(row?.movie?.ids);
      if (hasIds(ids)) movies.push({ ids, watchedAt: isoOrNull(row.last_watched_at) });
    }
    const shows = (await this.#items(tokens, "/sync/all-items/shows", episodeQuery)).shows;
    // Anime episode numbers can follow Simkl's own order, so anime only stops duplicate uploads.
    const anime = (await this.#items(tokens, "/sync/all-items/anime", episodeQuery)).anime;
    return { movies, episodes: [...this.#episodes(shows, true), ...this.#episodes(anime, false)] };
  }

  async addHistory(tokens: Tokens, items: readonly HistoryUpload[]): Promise<UploadResult> {
    let notFound = 0;
    for (let start = 0; start < items.length; start += SIMKL_UPLOAD_BATCH) {
      if (start > 0) await this.sleep(SIMKL_WRITE_LOCK_MS);
      const batch = items.slice(start, start + SIMKL_UPLOAD_BATCH);
      // Simkl uses the request time when `watched_at` is missing.
      const body = historyBody(batch, (watchedAt): Record<string, string> => watchedAt ? { watched_at: watchedAt } : {});
      const response = await this.withRetry(
        () => this.send(this.#url("/sync/history"), { method: "POST", headers: this.#headers(tokens), body }),
        (result) => {
          if (result.status === 400 && /^rate_limit$/i.test(errorCode(result))) return SIMKL_WRITE_LOCK_MS;
          return result.status === 429 ? retryAfter(result, 2_000) : null;
        },
      );
      if (response.status !== 200 && response.status !== 201) throw this.uploadFailure(response, start, notFound);
      notFound += countNotFound((response.body as { not_found?: unknown } | null)?.not_found);
    }
    return { sent: items.length, notFound };
  }
}

export function createProvider(id: ProviderId, options: ProviderOptions): WatchProvider {
  return id === "trakt" ? new TraktProvider(options) : new SimklProvider(options);
}
