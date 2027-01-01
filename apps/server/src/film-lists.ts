/**
 * Film list subscriptions engine: fetches public IMDb lists, Trakt charts/lists,
 * and RSS/Atom feeds over public-internet-only connections, filters and caps
 * candidates, deduplicates against the library and managed films, previews
 * results without side effects, and routes matches to review or auto-add.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { isPrivateLiteral, isPublicAddress, publicLookup } from "@tantalar/plugin-sdk";
import { PublicAgent } from "@tantalar/plugin-sdk/public-agent";
import type {
  CreateFilmListInput,
  FilmListCandidate,
  FilmListCaps,
  FilmListConfig,
  FilmListFilters,
  FilmListMode,
  FilmListPreviewItem,
  FilmListPreviewResult,
  FilmListReviewItem,
  FilmListReviewStatus,
  FilmListRunRecord,
  FilmListSource,
  TraktChartKind,
  UpdateFilmListInput,
} from "@tantalar/contracts";

export const FILM_LISTS_OWNER = "core.film-lists";

const KEY_LISTS = "lists";
const KEY_REVIEW_QUEUE = "review-queue";
const KEY_RUNS = "runs";
const KEY_SEEN = "seen";

const DEFAULT_INTERVAL_MINUTES = 720;
const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 43_200;
const DEFAULT_MAX_ADDITIONS_PER_RUN = 10;
const MAX_ADDITIONS_PER_RUN_LIMIT = 200;
const DEFAULT_TRAKT_LIMIT = 40;
const MAX_TRAKT_LIMIT = 100;
const MAX_RUN_HISTORY = 100;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

const TRAKT_CHARTS = new Set<TraktChartKind>(["trending", "popular", "anticipated", "boxoffice"]);
const ALLOWED_MODES = new Set<FilmListMode>(["review", "auto"]);
const IMDB_HOSTS = new Set(["www.imdb.com", "imdb.com"]);
const TRAKT_HOSTS = new Set(["api.trakt.tv", "trakt.tv"]);

export interface FilmListsDocumentStore {
  get(pluginId: string, docKey: string): Promise<{ doc: unknown; updatedAt: string } | null>;
  put(pluginId: string, docKey: string, doc: unknown): Promise<void>;
  delete(pluginId: string, docKey: string): Promise<boolean>;
}

export interface FilmListFetchRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface FilmListFetchResponse {
  readonly status: number;
  readonly url: string;
  readonly body: string;
  readonly contentType?: string;
}

export type FilmListFetcher = (request: FilmListFetchRequest) => Promise<FilmListFetchResponse>;

export interface FilmListCatalogLookup {
  isInLibrary(candidate: FilmListCandidate): Promise<boolean> | boolean;
  isManaged(candidate: FilmListCandidate): Promise<boolean> | boolean;
}

export interface FilmListAddMovieInput {
  readonly candidate: FilmListCandidate;
  readonly list: FilmListConfig;
  readonly qualityProfileId: string | null;
  readonly searchOnAdd: boolean;
}

export type FilmListMovieAdder = (input: FilmListAddMovieInput) => Promise<{ readonly id: string }>;

export interface FilmListServiceOptions {
  readonly store: FilmListsDocumentStore;
  readonly catalog: FilmListCatalogLookup;
  readonly addManagedMovie: FilmListMovieAdder;
  readonly fetcher?: FilmListFetcher;
  readonly lookup?: LookupFunction;
  readonly defaultTraktClientId?: string;
  readonly now?: () => Date;
}

interface SeenRecord {
  readonly status: "added" | "dismissed";
  readonly at: string;
  readonly listId: string;
  readonly managedMovieId: string | null;
}

type SeenMap = Record<string, SeenRecord>;

/** When a film list added this movie, and the name of the list while it exists. */
export async function filmListAdditions(store: Pick<FilmListsDocumentStore, "get">, movieId: string): Promise<Array<{ at: string; listName?: string }>> {
  const [seen, lists] = await Promise.all([store.get(FILM_LISTS_OWNER, KEY_SEEN), store.get(FILM_LISTS_OWNER, KEY_LISTS)]);
  // One film has a record for each of its identities.
  const added = new Map(Object.values((seen?.doc ?? {}) as SeenMap)
    .filter(record => record.status === "added" && record.managedMovieId === movieId).map(record => [record.at, record.listId]));
  return [...added].map(([at, listId]) => {
    const list = ((lists?.doc ?? []) as FilmListConfig[]).find(entry => entry.id === listId);
    return { at, ...(list ? { listName: list.name } : {}) };
  });
}

export class FilmListValidationError extends Error {
  readonly statusCode = 400;
}

export class FilmListNotFoundError extends Error {
  readonly statusCode = 404;
}

function failValidation(message: string): never {
  throw new FilmListValidationError(message);
}

/** Normalizes a film title for cross-source deduplication. */
export function normalizeFilmTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeImdbId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /\b(tt\d{6,10})\b/i.exec(value);
  return match ? match[1]!.toLowerCase() : null;
}

export function normalizeTmdbId(value: unknown): number | null {
  const num = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isInteger(num) && num > 0 ? num : null;
}

function normalizeYear(value: unknown): number | null {
  const num = typeof value === "number" ? value : typeof value === "string" && /^\d{4}$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isInteger(num) && num >= 1880 && num <= 2200 ? num : null;
}

function normalizeRating(value: unknown): number | null {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
  if (!Number.isFinite(num) || num < 0 || num > 10) return null;
  return Math.round(num * 10) / 10;
}

function normalizeVotes(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  if (typeof value === "string") {
    const cleaned = value.replace(/,/g, "").trim();
    const num = Number(cleaned);
    return Number.isFinite(num) && num >= 0 ? Math.round(num) : null;
  }
  return null;
}

function normalizeRuntimeMinutes(value: unknown): number | null {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
  return Number.isFinite(num) && num > 0 && num <= 1440 ? Math.round(num) : null;
}

function parseIsoDurationMinutes(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const total = hours * 60 + minutes + Math.round(seconds / 60);
  return normalizeRuntimeMinutes(total);
}

/** Builds all lookup keys (primary and secondary) for a candidate film. */
export function candidateKeys(candidate: Pick<FilmListCandidate, "tmdbId" | "imdbId" | "title" | "year">): string[] {
  const keys: string[] = [];
  if (candidate.tmdbId) keys.push(`tmdb:${candidate.tmdbId}`);
  if (candidate.imdbId) keys.push(`imdb:${candidate.imdbId}`);
  const norm = normalizeFilmTitle(candidate.title);
  if (norm) keys.push(`title:${norm}:${candidate.year ?? "unknown"}`);
  return keys;
}

export function buildCandidate(input: {
  title: string;
  year?: unknown;
  imdbId?: unknown;
  tmdbId?: unknown;
  rating?: unknown;
  votes?: unknown;
  runtimeMinutes?: unknown;
  sourceUrl?: string | null;
}): FilmListCandidate | null {
  const title = input.title.replace(/\s+/g, " ").trim();
  const imdbId = normalizeImdbId(input.imdbId);
  const tmdbId = normalizeTmdbId(input.tmdbId);
  if (!title && !imdbId && !tmdbId) return null;
  const year = normalizeYear(input.year);
  const displayTitle = title || imdbId || `TMDB ${tmdbId}`;
  const keys = candidateKeys({ tmdbId, imdbId, title: displayTitle, year });
  if (!keys.length) return null;
  return {
    key: keys[0]!,
    title: displayTitle,
    year,
    imdbId,
    tmdbId,
    rating: normalizeRating(input.rating),
    votes: normalizeVotes(input.votes),
    runtimeMinutes: normalizeRuntimeMinutes(input.runtimeMinutes),
    sourceUrl: input.sourceUrl ?? null,
  };
}

/** Checks whether a candidate matches an existing movie record by TMDB ID, IMDb ID, or normalized title and year. */
export function candidateMatchesExisting(
  candidate: FilmListCandidate,
  existing: { readonly tmdbId?: number | null; readonly imdbId?: string | null; readonly title: string; readonly year?: number | null },
): boolean {
  if (candidate.tmdbId && existing.tmdbId && candidate.tmdbId === existing.tmdbId) return true;
  if (candidate.imdbId && existing.imdbId && candidate.imdbId === existing.imdbId.toLowerCase()) return true;
  const left = normalizeFilmTitle(candidate.title);
  const right = normalizeFilmTitle(existing.title);
  if (!left || left !== right) return false;
  if (candidate.year !== null && existing.year !== null && existing.year !== undefined) {
    return candidate.year === existing.year;
  }
  return candidate.year === null && (existing.year === null || existing.year === undefined);
}

// ---- SSRF-safe public HTTP fetching ------------------------------------------

export function validatePublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    failValidation(`Invalid URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    failValidation(`Only http and https URLs are allowed (got "${parsed.protocol}")`);
  }
  if (parsed.username || parsed.password) {
    failValidation("URLs must not include embedded credentials");
  }
  if (!parsed.hostname) {
    failValidation("URL must include a hostname");
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    failValidation("URL must point to the public internet");
  }
  if (isPrivateLiteral(host)) {
    failValidation("URL must point to the public internet");
  }
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      failValidation(`Invalid URL port: "${parsed.port}"`);
    }
  }
  return parsed;
}

function checkedLookup(baseLookup?: LookupFunction): LookupFunction {
  if (!baseLookup) return publicLookup();
  return (hostname, options, done) => {
    baseLookup(hostname, { ...options, all: true }, (error, addressOrList, family) => {
      if (error) return done(error, "", 0);
      const entries = Array.isArray(addressOrList)
        ? addressOrList
        : [{ address: String(addressOrList), family: family ?? 4 }];
      if (entries.length === 0 || !entries.every(({ address }) => isPublicAddress(address))) {
        return done(new Error("the address is not on the public internet"), "", 0);
      }
      if (options.all) return done(null, entries);
      return done(null, entries[0]!.address, entries[0]!.family);
    });
  };
}

export async function fetchPublicText(
  request: FilmListFetchRequest,
  options: { readonly lookup?: LookupFunction; readonly timeoutMs?: number; readonly maxBytes?: number } = {},
): Promise<FilmListFetchResponse> {
  const agent = new PublicAgent(checkedLookup(options.lookup));
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  let currentUrl = validatePublicUrl(request.url);
  let currentHeaders: Record<string, string> = {
    "user-agent": "Tantalar/1.0 (+https://tantalar.app)",
    "accept-encoding": "gzip, deflate, br",
    ...request.headers,
  };

  try {
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
      const response = await requestOnce(currentUrl, currentHeaders, agent, timeoutMs, maxBytes);
      if (response.redirectLocation) {
        if (redirectCount === MAX_REDIRECTS) {
          throw new Error("Too many redirects while fetching film list");
        }
        const nextUrl = validatePublicUrl(new URL(response.redirectLocation, currentUrl).toString());
        if (nextUrl.origin !== currentUrl.origin) {
          const stripped: Record<string, string> = {};
          for (const [key, value] of Object.entries(currentHeaders)) {
            const lower = key.toLowerCase();
            if (lower === "authorization" || lower === "cookie" || lower === "trakt-api-key") continue;
            stripped[key] = value;
          }
          currentHeaders = stripped;
        }
        currentUrl = nextUrl;
        continue;
      }
      return {
        status: response.status,
        url: currentUrl.toString(),
        body: response.body,
        contentType: response.contentType,
      };
    }
    throw new Error("Too many redirects while fetching film list");
  } finally {
    agent.destroy();
  }
}

interface RawHttpResult {
  readonly status: number;
  readonly redirectLocation?: string;
  readonly contentType?: string;
  readonly body: string;
}

function requestOnce(
  url: URL,
  headers: Record<string, string>,
  agent: PublicAgent,
  timeoutMs: number,
  maxBytes: number,
): Promise<RawHttpResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const transport = url.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (err: Error | null, result?: RawHttpResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise(result!);
    };

    const req = transport.request(
      url,
      { method: "GET", headers, agent },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
        if (status >= 300 && status < 400 && location) {
          res.on("error", () => undefined);
          res.resume();
          finish(null, { status, redirectLocation: location, body: "" });
          return;
        }

        const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase().trim();
        let stream: NodeJS.ReadableStream = res;
        if (encoding === "gzip" || encoding === "x-gzip") {
          const gunzip = createGunzip();
          res.on("error", (err) => gunzip.destroy(err));
          stream = res.pipe(gunzip);
        } else if (encoding === "deflate") {
          const inflate = createInflate();
          res.on("error", (err) => inflate.destroy(err));
          stream = res.pipe(inflate);
        } else if (encoding === "br") {
          const brotli = createBrotliDecompress();
          res.on("error", (err) => brotli.destroy(err));
          stream = res.pipe(brotli);
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        stream.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            req.destroy();
            res.destroy();
            finish(new Error(`Film list response exceeded ${maxBytes} bytes`));
            return;
          }
          chunks.push(buf);
        });
        stream.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
        stream.on("end", () => {
          finish(null, {
            status,
            contentType: typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : undefined,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`Timed out after ${timeoutMs} ms fetching film list`));
    }, timeoutMs);

    req.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.end();
  });
}

// ---- Source resolution & parsers ---------------------------------------------

export function resolveSourceRequest(source: FilmListSource, defaultTraktClientId?: string): FilmListFetchRequest {
  if (source.kind === "imdb") {
    let url: string;
    if (source.url?.trim()) {
      const parsed = validatePublicUrl(source.url.trim());
      if (!IMDB_HOSTS.has(parsed.hostname.toLowerCase())) {
        failValidation("IMDb list URL must use imdb.com or www.imdb.com");
      }
      url = parsed.toString();
    } else if (source.listId?.trim()) {
      const id = source.listId.trim();
      if (!/^ls\d{5,15}$/.test(id)) {
        failValidation(`Invalid IMDb list ID: "${id}" (expected format ls012345678)`);
      }
      url = `https://www.imdb.com/list/${id}/`;
    } else {
      failValidation("IMDb source requires either listId or url");
    }
    return {
      url,
      headers: {
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en-US,en;q=0.9",
      },
    };
  }

  if (source.kind === "trakt") {
    const rawLimit = source.limit ?? DEFAULT_TRAKT_LIMIT;
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= MAX_TRAKT_LIMIT ? rawLimit : DEFAULT_TRAKT_LIMIT;
    let url: string;
    if (source.chart) {
      if (!TRAKT_CHARTS.has(source.chart)) {
        failValidation(`Unsupported Trakt chart: "${String(source.chart)}"`);
      }
      url = `https://api.trakt.tv/movies/${source.chart}?extended=full&limit=${limit}`;
    } else if (source.user?.trim() && source.listSlug?.trim()) {
      const user = source.user.trim();
      const slug = source.listSlug.trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(user) || !/^[a-zA-Z0-9._-]+$/.test(slug)) {
        failValidation("Trakt user and listSlug may only contain letters, digits, dots, hyphens, and underscores");
      }
      url = `https://api.trakt.tv/users/${encodeURIComponent(user)}/lists/${encodeURIComponent(slug)}/items/movies?extended=full&limit=${limit}`;
    } else if (source.url?.trim()) {
      const parsed = validatePublicUrl(source.url.trim());
      const host = parsed.hostname.toLowerCase();
      if (!TRAKT_HOSTS.has(host)) {
        failValidation("Trakt URL must use trakt.tv or api.trakt.tv");
      }
      if (host === "trakt.tv") {
        const listMatch = /^\/users\/([^/]+)\/lists\/([^/]+)\/?$/.exec(parsed.pathname);
        if (!listMatch) {
          failValidation("Trakt web URL must point to /users/<user>/lists/<slug>");
        }
        url = `https://api.trakt.tv/users/${encodeURIComponent(listMatch[1]!)}/lists/${encodeURIComponent(listMatch[2]!)}/items/movies?extended=full&limit=${limit}`;
      } else {
        url = parsed.toString();
      }
    } else {
      failValidation("Trakt source requires chart, user+listSlug, or url");
    }

    const clientId = source.clientId?.trim() || defaultTraktClientId?.trim() || "";
    const headers: Record<string, string> = {
      accept: "application/json",
      "trakt-api-version": "2",
    };
    if (clientId) headers["trakt-api-key"] = clientId;
    return { url, headers };
  }

  if (source.kind === "rss") {
    if (!source.url?.trim()) failValidation("RSS source requires a url");
    const parsed = validatePublicUrl(source.url.trim());
    return {
      url: parsed.toString(),
      headers: {
        accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5",
      },
    };
  }

  failValidation("Unsupported film list source kind");
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function stripHtmlTags(text: string): string {
  return decodeXmlEntities(text.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function collectImdbNextDataTitles(node: unknown, out: Map<string, FilmListCandidate>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectImdbNextDataTitles(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  const imdbId = normalizeImdbId(obj["id"]);
  const titleObj = (obj["titleText"] ?? obj["originalTitleText"]) as Record<string, unknown> | undefined;
  const titleText = typeof titleObj?.["text"] === "string" ? titleObj["text"] : undefined;
  if (imdbId && titleText) {
    const titleType = (obj["titleType"] as Record<string, unknown> | undefined)?.["id"];
    if (typeof titleType !== "string" || titleType === "movie" || titleType === "tvMovie" || titleType === "video") {
      const releaseYear = (obj["releaseYear"] as Record<string, unknown> | undefined)?.["year"];
      const ratings = obj["ratingsSummary"] as Record<string, unknown> | undefined;
      const runtimeSeconds = (obj["runtime"] as Record<string, unknown> | undefined)?.["seconds"];
      const runtimeMinutes = typeof runtimeSeconds === "number" && runtimeSeconds > 0 ? Math.round(runtimeSeconds / 60) : null;
      const candidate = buildCandidate({
        title: titleText,
        year: releaseYear,
        imdbId,
        rating: ratings?.["aggregateRating"],
        votes: ratings?.["voteCount"],
        runtimeMinutes,
        sourceUrl: `https://www.imdb.com/title/${imdbId}/`,
      });
      if (candidate && !out.has(imdbId)) out.set(imdbId, candidate);
    }
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") collectImdbNextDataTitles(value, out);
  }
}

function collectImdbJsonLd(payload: unknown, out: Map<string, FilmListCandidate>): void {
  if (!payload || typeof payload !== "object") return;
  if (Array.isArray(payload)) {
    for (const entry of payload) collectImdbJsonLd(entry, out);
    return;
  }
  const obj = payload as Record<string, unknown>;
  const items = Array.isArray(obj["itemListElement"]) ? obj["itemListElement"] : [];
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const movie = (record["item"] && typeof record["item"] === "object" ? record["item"] : record) as Record<string, unknown>;
    const itemType = String(movie["@type"] ?? "");
    if (itemType && itemType !== "Movie" && itemType !== "ListItem") continue;
    const urlStr = typeof movie["url"] === "string" ? movie["url"] : "";
    const imdbId = normalizeImdbId(urlStr) ?? normalizeImdbId(movie["id"]);
    const name = typeof movie["name"] === "string" ? decodeXmlEntities(movie["name"]) : "";
    const agg = movie["aggregateRating"] as Record<string, unknown> | undefined;
    const datePublished = typeof movie["datePublished"] === "string" ? movie["datePublished"].slice(0, 4) : null;
    const candidate = buildCandidate({
      title: name,
      year: datePublished ?? movie["year"],
      imdbId,
      rating: agg?.["ratingValue"],
      votes: agg?.["ratingCount"] ?? agg?.["reviewCount"],
      runtimeMinutes: parseIsoDurationMinutes(movie["duration"]),
      sourceUrl: imdbId ? `https://www.imdb.com/title/${imdbId}/` : null,
    });
    if (candidate) {
      const key = candidate.imdbId ?? candidate.key;
      const existing = out.get(key);
      if (!existing) {
        out.set(key, candidate);
      } else {
        out.set(key, {
          ...existing,
          year: existing.year ?? candidate.year,
          rating: existing.rating ?? candidate.rating,
          votes: existing.votes ?? candidate.votes,
          runtimeMinutes: existing.runtimeMinutes ?? candidate.runtimeMinutes,
        });
      }
    }
  }
}

/** Parses public IMDb list HTML (`__NEXT_DATA__`, JSON-LD, or `/title/tt...` links). */
export function parseImdbList(html: string): FilmListCandidate[] {
  const byKey = new Map<string, FilmListCandidate>();

  const nextDataMatch = /<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (nextDataMatch?.[1]) {
    try {
      collectImdbNextDataTitles(JSON.parse(nextDataMatch[1]), byKey);
    } catch {
      // Fall through to JSON-LD and link parsing.
    }
  }

  for (const match of html.matchAll(/<script[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    if (!match[1]) continue;
    try {
      collectImdbJsonLd(JSON.parse(match[1]), byKey);
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }

  if (byKey.size === 0) {
    for (const match of html.matchAll(/<a[^>]+href=["'][^"']*\/title\/(tt\d{6,10})\/?[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const imdbId = match[1]!.toLowerCase();
      const rawLabel = stripHtmlTags(match[2] ?? "");
      if (!rawLabel || byKey.has(imdbId)) continue;
      const yearMatch = /\((\d{4})\)\s*$/.exec(rawLabel);
      const title = yearMatch ? rawLabel.slice(0, yearMatch.index).trim() : rawLabel;
      const candidate = buildCandidate({
        title,
        year: yearMatch?.[1],
        imdbId,
        sourceUrl: `https://www.imdb.com/title/${imdbId}/`,
      });
      if (candidate) byKey.set(imdbId, candidate);
    }
  }

  return [...byKey.values()];
}

/** Parses Trakt JSON chart or public list movie arrays. */
export function parseTraktResponse(jsonText: string): FilmListCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Trakt response is not valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Trakt response must be a JSON array");
  }

  const results: FilmListCandidate[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record["type"] === "string" && record["type"] !== "movie") continue;
    const movie = (record["movie"] && typeof record["movie"] === "object" ? record["movie"] : record) as Record<string, unknown>;
    if (typeof movie["title"] !== "string" && !movie["ids"]) continue;
    const ids = (movie["ids"] && typeof movie["ids"] === "object" ? movie["ids"] : {}) as Record<string, unknown>;
    const slug = typeof ids["slug"] === "string" ? ids["slug"] : null;
    const candidate = buildCandidate({
      title: typeof movie["title"] === "string" ? movie["title"] : "",
      year: movie["year"],
      imdbId: ids["imdb"],
      tmdbId: ids["tmdb"],
      rating: movie["rating"],
      votes: movie["votes"],
      runtimeMinutes: movie["runtime"],
      sourceUrl: slug ? `https://trakt.tv/movies/${slug}` : null,
    });
    if (candidate) results.push(candidate);
  }
  return results;
}

function extractXmlTag(block: string, tagNames: readonly string[]): string | null {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i").exec(block);
    if (match?.[1] !== undefined) return decodeXmlEntities(match[1]).trim();
  }
  return null;
}

function extractAtomLink(block: string): string | null {
  const attrLink = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (attrLink?.[1]) return decodeXmlEntities(attrLink[1]).trim();
  return extractXmlTag(block, ["link", "guid"]);
}

function parseTitleAndYear(rawTitle: string): { title: string; year: number | null; rating: number | null } {
  let cleaned = stripHtmlTags(rawTitle);
  let rating: number | null = null;
  const ratingSuffix = /\s*[-–|]\s*(\d(?:\.\d)?)\s*\/\s*10\s*$/.exec(cleaned);
  if (ratingSuffix) {
    rating = normalizeRating(ratingSuffix[1]);
    cleaned = cleaned.slice(0, ratingSuffix.index).trim();
  }
  let year: number | null = null;
  const yearSuffix = /\s*[([]((?:18|19|20|21)\d{2})[)\]]\s*$/.exec(cleaned);
  if (yearSuffix) {
    year = normalizeYear(yearSuffix[1]);
    cleaned = cleaned.slice(0, yearSuffix.index).trim();
  }
  return { title: cleaned, year, rating };
}

/** Parses RSS 2.0 (`<item>`) or Atom (`<entry>`) feeds into film candidates. */
export function parseRssFeed(xml: string): FilmListCandidate[] {
  const blocks = [...xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)];
  const results: FilmListCandidate[] = [];

  for (const match of blocks) {
    const block = match[2] ?? "";
    const rawTitle = extractXmlTag(block, ["title"]) ?? "";
    const link = extractAtomLink(block);
    const guid = extractXmlTag(block, ["guid", "id"]);
    const description = extractXmlTag(block, ["description", "summary", "content:encoded", "content"]) ?? "";
    const combined = `${rawTitle} ${link ?? ""} ${guid ?? ""} ${description}`;

    const imdbId =
      normalizeImdbId(extractXmlTag(block, ["imdb_id", "imdbId", "imdb:id"]))
      ?? normalizeImdbId(combined);

    const tmdbTag = extractXmlTag(block, ["tmdb_id", "tmdbId", "tmdb:id"]);
    const tmdbUrlMatch = /themoviedb\.org\/movie\/(\d+)/i.exec(combined);
    const tmdbId = normalizeTmdbId(tmdbTag) ?? normalizeTmdbId(tmdbUrlMatch?.[1]);

    const parsedTitle = parseTitleAndYear(rawTitle);
    const ratingTag = extractXmlTag(block, ["rating", "imdb:rating", "tmdb:rating"]);
    const descRating = /(?:rating|score)\s*[:=]\s*(\d(?:\.\d)?)(?:\s*\/\s*10)?/i.exec(stripHtmlTags(description));
    const rating = normalizeRating(ratingTag) ?? parsedTitle.rating ?? normalizeRating(descRating?.[1]);

    const votesTag = extractXmlTag(block, ["votes", "imdb:votes"]);
    const descVotes = /(\d[\d,]*)\s+votes\b/i.exec(stripHtmlTags(description));
    const votes = normalizeVotes(votesTag) ?? normalizeVotes(descVotes?.[1]);

    const runtimeTag = extractXmlTag(block, ["runtime", "runtimeMinutes"]);
    const descRuntime = /\b(\d{2,3})\s*(?:min|mins|minutes)\b/i.exec(stripHtmlTags(description));
    const runtimeMinutes = normalizeRuntimeMinutes(runtimeTag) ?? normalizeRuntimeMinutes(descRuntime?.[1]);

    const yearTag = extractXmlTag(block, ["year", "releaseYear"]);
    const candidate = buildCandidate({
      title: parsedTitle.title,
      year: parsedTitle.year ?? yearTag,
      imdbId,
      tmdbId,
      rating,
      votes,
      runtimeMinutes,
      sourceUrl: link && /^https?:\/\//i.test(link) ? link : null,
    });
    if (candidate) results.push(candidate);
  }

  return results;
}

export function parseSourceBody(kind: FilmListSource["kind"], body: string): FilmListCandidate[] {
  if (kind === "imdb") return parseImdbList(body);
  if (kind === "trakt") return parseTraktResponse(body);
  return parseRssFeed(body);
}

// ---- Validation & filtering --------------------------------------------------

function sanitizeFilters(input: FilmListFilters | undefined): FilmListFilters {
  const filters: FilmListFilters = {
    minRating: input?.minRating ?? null,
    minVotes: input?.minVotes ?? null,
    minYear: input?.minYear ?? null,
    maxYear: input?.maxYear ?? null,
    minRuntimeMinutes: input?.minRuntimeMinutes ?? null,
    maxRuntimeMinutes: input?.maxRuntimeMinutes ?? null,
  };
  if (filters.minRating !== null && filters.minRating !== undefined && (!Number.isFinite(filters.minRating) || filters.minRating < 0 || filters.minRating > 10)) {
    failValidation("minRating must be between 0 and 10");
  }
  if (filters.minVotes !== null && filters.minVotes !== undefined && (!Number.isInteger(filters.minVotes) || filters.minVotes < 0)) {
    failValidation("minVotes must be a non-negative integer");
  }
  if (filters.minYear !== null && filters.minYear !== undefined && (!Number.isInteger(filters.minYear) || filters.minYear < 1880 || filters.minYear > 2200)) {
    failValidation("minYear must be a valid year");
  }
  if (filters.maxYear !== null && filters.maxYear !== undefined && (!Number.isInteger(filters.maxYear) || filters.maxYear < 1880 || filters.maxYear > 2200)) {
    failValidation("maxYear must be a valid year");
  }
  if (filters.minYear && filters.maxYear && filters.minYear > filters.maxYear) {
    failValidation("minYear cannot be greater than maxYear");
  }
  if (filters.minRuntimeMinutes !== null && filters.minRuntimeMinutes !== undefined && (!Number.isInteger(filters.minRuntimeMinutes) || filters.minRuntimeMinutes < 1)) {
    failValidation("minRuntimeMinutes must be a positive integer");
  }
  if (filters.maxRuntimeMinutes !== null && filters.maxRuntimeMinutes !== undefined && (!Number.isInteger(filters.maxRuntimeMinutes) || filters.maxRuntimeMinutes < 1)) {
    failValidation("maxRuntimeMinutes must be a positive integer");
  }
  if (filters.minRuntimeMinutes && filters.maxRuntimeMinutes && filters.minRuntimeMinutes > filters.maxRuntimeMinutes) {
    failValidation("minRuntimeMinutes cannot be greater than maxRuntimeMinutes");
  }
  return filters;
}

function sanitizeCaps(input: FilmListCaps | undefined): FilmListCaps {
  const maxAdditionsPerRun = input?.maxAdditionsPerRun === undefined ? DEFAULT_MAX_ADDITIONS_PER_RUN : input.maxAdditionsPerRun;
  const maxTotalAdditions = input?.maxTotalAdditions ?? null;
  if (maxAdditionsPerRun !== null && (!Number.isInteger(maxAdditionsPerRun) || maxAdditionsPerRun < 1 || maxAdditionsPerRun > MAX_ADDITIONS_PER_RUN_LIMIT)) {
    failValidation(`maxAdditionsPerRun must be an integer between 1 and ${MAX_ADDITIONS_PER_RUN_LIMIT}`);
  }
  if (maxTotalAdditions !== null && (!Number.isInteger(maxTotalAdditions) || maxTotalAdditions < 1)) {
    failValidation("maxTotalAdditions must be a positive integer");
  }
  return { maxAdditionsPerRun, maxTotalAdditions };
}

function sanitizeIntervalMinutes(value: number | undefined): number {
  const minutes = value ?? DEFAULT_INTERVAL_MINUTES;
  if (!Number.isInteger(minutes) || minutes < MIN_INTERVAL_MINUTES || minutes > MAX_INTERVAL_MINUTES) {
    failValidation(`intervalMinutes must be between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}`);
  }
  return minutes;
}

export function evaluateFilters(candidate: FilmListCandidate, filters: FilmListFilters): string[] {
  const reasons: string[] = [];
  if (filters.minRating !== null && filters.minRating !== undefined) {
    if (candidate.rating === null) reasons.push(`Rating is missing (minimum ${filters.minRating} required)`);
    else if (candidate.rating < filters.minRating) reasons.push(`Rating ${candidate.rating} is below minimum ${filters.minRating}`);
  }
  if (filters.minVotes !== null && filters.minVotes !== undefined) {
    if (candidate.votes === null) reasons.push(`Vote count is missing (minimum ${filters.minVotes} required)`);
    else if (candidate.votes < filters.minVotes) reasons.push(`Votes ${candidate.votes} is below minimum ${filters.minVotes}`);
  }
  if (filters.minYear !== null && filters.minYear !== undefined) {
    if (candidate.year === null) reasons.push(`Release year is missing (minimum ${filters.minYear} required)`);
    else if (candidate.year < filters.minYear) reasons.push(`Year ${candidate.year} is below minimum ${filters.minYear}`);
  }
  if (filters.maxYear !== null && filters.maxYear !== undefined) {
    if (candidate.year === null) reasons.push(`Release year is missing (maximum ${filters.maxYear} allowed)`);
    else if (candidate.year > filters.maxYear) reasons.push(`Year ${candidate.year} is above maximum ${filters.maxYear}`);
  }
  if (filters.minRuntimeMinutes !== null && filters.minRuntimeMinutes !== undefined) {
    if (candidate.runtimeMinutes === null) reasons.push(`Runtime is missing (minimum ${filters.minRuntimeMinutes} min required)`);
    else if (candidate.runtimeMinutes < filters.minRuntimeMinutes) {
      reasons.push(`Runtime ${candidate.runtimeMinutes} min is below minimum ${filters.minRuntimeMinutes} min`);
    }
  }
  if (filters.maxRuntimeMinutes !== null && filters.maxRuntimeMinutes !== undefined) {
    if (candidate.runtimeMinutes === null) reasons.push(`Runtime is missing (maximum ${filters.maxRuntimeMinutes} min allowed)`);
    else if (candidate.runtimeMinutes > filters.maxRuntimeMinutes) {
      reasons.push(`Runtime ${candidate.runtimeMinutes} min is above maximum ${filters.maxRuntimeMinutes} min`);
    }
  }
  return reasons;
}

// ---- FilmListService ---------------------------------------------------------

export class FilmListService {
  readonly #store: FilmListsDocumentStore;
  readonly #catalog: FilmListCatalogLookup;
  readonly #addManagedMovie: FilmListMovieAdder;
  readonly #fetcher: FilmListFetcher;
  readonly #defaultTraktClientId?: string;
  readonly #now: () => Date;

  constructor(options: FilmListServiceOptions) {
    this.#store = options.store;
    this.#catalog = options.catalog;
    this.#addManagedMovie = options.addManagedMovie;
    this.#defaultTraktClientId = options.defaultTraktClientId;
    this.#now = options.now ?? (() => new Date());
    this.#fetcher = options.fetcher ?? ((request) => fetchPublicText(request, { lookup: options.lookup }));
  }

  async #readDoc<T>(key: string, fallback: T): Promise<T> {
    const saved = await this.#store.get(FILM_LISTS_OWNER, key);
    return saved ? (saved.doc as T) : fallback;
  }

  async #writeDoc(key: string, value: unknown): Promise<void> {
    await this.#store.put(FILM_LISTS_OWNER, key, value);
  }

  async listConfigs(): Promise<FilmListConfig[]> {
    return this.#readDoc<FilmListConfig[]>(KEY_LISTS, []);
  }

  async getConfig(id: string): Promise<FilmListConfig | null> {
    const lists = await this.listConfigs();
    return lists.find((item) => item.id === id) ?? null;
  }

  async createList(input: CreateFilmListInput): Promise<FilmListConfig> {
    const name = input.name?.trim();
    if (!name) failValidation("List name is required");
    const mode = input.mode ?? "review";
    if (!ALLOWED_MODES.has(mode)) failValidation(`Unsupported mode: "${String(mode)}"`);
    resolveSourceRequest(input.source, this.#defaultTraktClientId);
    const filters = sanitizeFilters(input.filters);
    const caps = sanitizeCaps(input.caps);
    const intervalMinutes = sanitizeIntervalMinutes(input.intervalMinutes);

    const nowIso = this.#now().toISOString();
    const enabled = input.enabled ?? true;
    const config: FilmListConfig = {
      id: randomUUID(),
      name,
      enabled,
      mode,
      source: input.source,
      filters,
      caps,
      intervalMinutes,
      qualityProfileId: input.qualityProfileId ?? null,
      searchOnAdd: input.searchOnAdd ?? true,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastRunAt: null,
      nextRunAt: enabled ? nowIso : null,
      totalAdded: 0,
      lastError: null,
    };

    const lists = await this.listConfigs();
    if (lists.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      failValidation(`A film list named "${name}" already exists`);
    }
    await this.#writeDoc(KEY_LISTS, [...lists, config]);
    return config;
  }

  async updateList(id: string, patch: UpdateFilmListInput): Promise<FilmListConfig> {
    const lists = await this.listConfigs();
    const index = lists.findIndex((item) => item.id === id);
    if (index < 0) throw new FilmListNotFoundError(`Film list "${id}" not found`);
    const current = lists[index]!;

    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!name) failValidation("List name is required");
    if (lists.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
      failValidation(`A film list named "${name}" already exists`);
    }
    const mode = patch.mode ?? current.mode;
    if (!ALLOWED_MODES.has(mode)) failValidation(`Unsupported mode: "${String(mode)}"`);
    const source = patch.source ?? current.source;
    resolveSourceRequest(source, this.#defaultTraktClientId);
    const filters = patch.filters ? sanitizeFilters({ ...current.filters, ...patch.filters }) : current.filters;
    const caps = patch.caps ? sanitizeCaps({ ...current.caps, ...patch.caps }) : current.caps;
    const intervalMinutes = patch.intervalMinutes !== undefined ? sanitizeIntervalMinutes(patch.intervalMinutes) : current.intervalMinutes;
    const enabled = patch.enabled ?? current.enabled;
    const now = this.#now();
    const nextRunAt = enabled
      ? (current.nextRunAt ?? now.toISOString())
      : null;

    const updated: FilmListConfig = {
      ...current,
      name,
      enabled,
      mode,
      source,
      filters,
      caps,
      intervalMinutes,
      qualityProfileId: patch.qualityProfileId !== undefined ? patch.qualityProfileId : current.qualityProfileId,
      searchOnAdd: patch.searchOnAdd ?? current.searchOnAdd,
      updatedAt: now.toISOString(),
      nextRunAt,
    };
    const next = [...lists];
    next[index] = updated;
    await this.#writeDoc(KEY_LISTS, next);
    return updated;
  }

  async deleteList(id: string): Promise<boolean> {
    const lists = await this.listConfigs();
    const remaining = lists.filter((item) => item.id !== id);
    if (remaining.length === lists.length) return false;
    await this.#writeDoc(KEY_LISTS, remaining);
    return true;
  }

  async listReviewQueue(status?: FilmListReviewStatus): Promise<FilmListReviewItem[]> {
    const queue = await this.#readDoc<FilmListReviewItem[]>(KEY_REVIEW_QUEUE, []);
    return status ? queue.filter((item) => item.status === status) : queue;
  }

  async listRuns(listId?: string): Promise<FilmListRunRecord[]> {
    const runs = await this.#readDoc<FilmListRunRecord[]>(KEY_RUNS, []);
    return listId ? runs.filter((run) => run.listId === listId) : runs;
  }

  /** Fetches and evaluates a saved or unsaved list configuration without adding or mutating anything. */
  async preview(input: {
    readonly source: FilmListSource;
    readonly filters?: FilmListFilters;
    readonly caps?: FilmListCaps;
    readonly totalAdded?: number;
  }): Promise<FilmListPreviewResult> {
    const request = resolveSourceRequest(input.source, this.#defaultTraktClientId);
    const filters = sanitizeFilters(input.filters);
    const caps = sanitizeCaps(input.caps);
    const response = await this.#fetcher(request);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Film list request failed with HTTP ${response.status}`);
    }
    const candidates = parseSourceBody(input.source.kind, response.body);
    return this.#evaluateCandidates({
      sourceUrl: response.url,
      candidates,
      filters,
      caps,
      totalAdded: input.totalAdded ?? 0,
    });
  }

  async #evaluateCandidates(params: {
    readonly sourceUrl: string;
    readonly candidates: readonly FilmListCandidate[];
    readonly filters: FilmListFilters;
    readonly caps: FilmListCaps;
    readonly totalAdded: number;
  }): Promise<FilmListPreviewResult> {
    const seen = await this.#readDoc<SeenMap>(KEY_SEEN, {});
    const queue = await this.#readDoc<FilmListReviewItem[]>(KEY_REVIEW_QUEUE, []);
    const pendingKeys = new Set<string>();
    for (const item of queue) {
      if (item.status === "pending_review") {
        for (const key of candidateKeys(item.candidate)) pendingKeys.add(key);
      }
    }

    const matched: FilmListPreviewItem[] = [];
    const filtered: FilmListPreviewItem[] = [];
    const alreadyInLibrary: FilmListPreviewItem[] = [];
    const alreadyManaged: FilmListPreviewItem[] = [];
    const duplicates: FilmListPreviewItem[] = [];
    const dismissed: FilmListPreviewItem[] = [];
    const alreadyAdded: FilmListPreviewItem[] = [];
    const capped: FilmListPreviewItem[] = [];

    const batchKeys = new Set<string>();
    const perRunCap = params.caps.maxAdditionsPerRun ?? Infinity;
    const totalRemaining = params.caps.maxTotalAdditions !== null && params.caps.maxTotalAdditions !== undefined
      ? Math.max(0, params.caps.maxTotalAdditions - params.totalAdded)
      : Infinity;

    for (const candidate of params.candidates) {
      const keys = candidateKeys(candidate);

      if (keys.some((key) => batchKeys.has(key))) {
        duplicates.push({ candidate, decision: "duplicate", reasons: ["Duplicate entry in this list"] });
        continue;
      }
      for (const key of keys) batchKeys.add(key);

      if (await this.#catalog.isInLibrary(candidate)) {
        alreadyInLibrary.push({ candidate, decision: "already_in_library", reasons: ["Already in your library"] });
        continue;
      }
      if (await this.#catalog.isManaged(candidate)) {
        alreadyManaged.push({ candidate, decision: "already_managed", reasons: ["Already under management"] });
        continue;
      }

      const prior = keys.map((key) => seen[key]).find(Boolean);
      if (prior?.status === "dismissed") {
        dismissed.push({ candidate, decision: "dismissed", reasons: ["Previously dismissed in review"] });
        continue;
      }
      if (prior?.status === "added") {
        alreadyAdded.push({ candidate, decision: "already_added", reasons: ["Already added by a film list"] });
        continue;
      }
      if (keys.some((key) => pendingKeys.has(key))) {
        duplicates.push({ candidate, decision: "duplicate", reasons: ["Already waiting in the review queue"] });
        continue;
      }

      const filterReasons = evaluateFilters(candidate, params.filters);
      if (filterReasons.length > 0) {
        filtered.push({ candidate, decision: "filtered", reasons: filterReasons });
        continue;
      }

      if (matched.length >= totalRemaining) {
        capped.push({
          candidate,
          decision: "capped",
          reasons: [`List has reached its total cap of ${params.caps.maxTotalAdditions} additions`],
        });
        continue;
      }
      if (matched.length >= perRunCap) {
        capped.push({
          candidate,
          decision: "capped",
          reasons: [`Exceeds per-run cap of ${params.caps.maxAdditionsPerRun}`],
        });
        continue;
      }

      matched.push({ candidate, decision: "matched", reasons: [] });
    }

    return {
      fetchedAt: this.#now().toISOString(),
      sourceUrl: params.sourceUrl,
      totalFetched: params.candidates.length,
      matched,
      filtered,
      alreadyInLibrary,
      alreadyManaged,
      duplicates,
      dismissed,
      alreadyAdded,
      capped,
    };
  }

  async runList(id: string): Promise<FilmListRunRecord> {
    const lists = await this.listConfigs();
    const index = lists.findIndex((item) => item.id === id);
    if (index < 0) throw new FilmListNotFoundError(`Film list "${id}" not found`);
    const list = lists[index]!;

    const started = this.#now();
    const startedAt = started.toISOString();
    const nextRunAt = list.enabled ? new Date(started.getTime() + list.intervalMinutes * 60_000).toISOString() : null;

    let addedCount = 0;
    let queuedCount = 0;
    let fetchedCount = 0;
    let matchedCount = 0;
    let skippedCount = 0;
    let cappedCount = 0;
    let runError: string | null = null;
    let totalAdded = list.totalAdded;

    try {
      const result = await this.preview({
        source: list.source,
        filters: list.filters,
        caps: list.caps,
        totalAdded: list.totalAdded,
      });
      fetchedCount = result.totalFetched;
      matchedCount = result.matched.length;
      cappedCount = result.capped.length;
      skippedCount =
        result.filtered.length
        + result.alreadyInLibrary.length
        + result.alreadyManaged.length
        + result.duplicates.length
        + result.dismissed.length
        + result.alreadyAdded.length;

      if (list.mode === "review" && result.matched.length > 0) {
        const queue = await this.#readDoc<FilmListReviewItem[]>(KEY_REVIEW_QUEUE, []);
        const nowIso = this.#now().toISOString();
        const additions: FilmListReviewItem[] = result.matched.map(({ candidate }) => ({
          id: randomUUID(),
          listId: list.id,
          listName: list.name,
          candidate,
          status: "pending_review",
          queuedAt: nowIso,
          decidedAt: null,
          managedMovieId: null,
          error: null,
        }));
        await this.#writeDoc(KEY_REVIEW_QUEUE, [...additions, ...queue]);
        queuedCount = additions.length;
      } else if (list.mode === "auto" && result.matched.length > 0) {
        const seen = await this.#readDoc<SeenMap>(KEY_SEEN, {});
        const errors: string[] = [];
        for (const { candidate } of result.matched) {
          try {
            const added = await this.#addManagedMovie({
              candidate,
              list,
              qualityProfileId: list.qualityProfileId,
              searchOnAdd: list.searchOnAdd,
            });
            const record: SeenRecord = {
              status: "added",
              at: this.#now().toISOString(),
              listId: list.id,
              managedMovieId: added.id,
            };
            for (const key of candidateKeys(candidate)) seen[key] = record;
            addedCount += 1;
            totalAdded += 1;
          } catch (error) {
            errors.push(`${candidate.title}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        await this.#writeDoc(KEY_SEEN, seen);
        if (errors.length > 0) runError = errors.join("; ");
      }
    } catch (error) {
      runError = error instanceof Error ? error.message : String(error);
    }

    const finishedAt = this.#now().toISOString();
    const updatedList: FilmListConfig = {
      ...list,
      lastRunAt: finishedAt,
      nextRunAt,
      totalAdded,
      lastError: runError,
      updatedAt: finishedAt,
    };
    const nextLists = [...lists];
    nextLists[index] = updatedList;
    await this.#writeDoc(KEY_LISTS, nextLists);

    const runRecord: FilmListRunRecord = {
      id: randomUUID(),
      listId: list.id,
      startedAt,
      finishedAt,
      status: runError ? "error" : "ok",
      mode: list.mode,
      fetchedCount,
      matchedCount,
      addedCount,
      queuedCount,
      skippedCount,
      cappedCount,
      error: runError,
    };
    const runs = await this.#readDoc<FilmListRunRecord[]>(KEY_RUNS, []);
    await this.#writeDoc(KEY_RUNS, [runRecord, ...runs].slice(0, MAX_RUN_HISTORY));
    return runRecord;
  }

  /** Runs every enabled list whose `nextRunAt` is due, ready to be invoked from `Scheduler.declareJob`. */
  async runDueLists(at: Date = this.#now()): Promise<{ readonly checked: number; readonly runs: readonly FilmListRunRecord[] }> {
    const lists = await this.listConfigs();
    const nowMs = at.getTime();
    const due = lists.filter((list) => list.enabled && (list.nextRunAt === null || Date.parse(list.nextRunAt) <= nowMs));
    const runs: FilmListRunRecord[] = [];
    for (const list of due) {
      runs.push(await this.runList(list.id));
    }
    return { checked: due.length, runs };
  }

  async approveReviewItem(itemId: string): Promise<FilmListReviewItem> {
    const queue = await this.#readDoc<FilmListReviewItem[]>(KEY_REVIEW_QUEUE, []);
    const index = queue.findIndex((item) => item.id === itemId);
    if (index < 0) throw new FilmListNotFoundError(`Review item "${itemId}" not found`);
    const item = queue[index]!;
    if (item.status !== "pending_review") {
      failValidation(`Review item "${itemId}" is already ${item.status}`);
    }

    const lists = await this.listConfigs();
    const listIndex = lists.findIndex((entry) => entry.id === item.listId);
    const list = listIndex >= 0 ? lists[listIndex]! : null;

    let managedMovieId: string | null = null;
    const alreadyExists = (await this.#catalog.isInLibrary(item.candidate)) || (await this.#catalog.isManaged(item.candidate));
    if (!alreadyExists) {
      const added = await this.#addManagedMovie({
        candidate: item.candidate,
        list: list ?? {
          id: item.listId,
          name: item.listName,
          enabled: false,
          mode: "review",
          source: { kind: "rss", url: "https://lists.example.test/deleted" },
          filters: {},
          caps: {},
          intervalMinutes: DEFAULT_INTERVAL_MINUTES,
          qualityProfileId: null,
          searchOnAdd: true,
          createdAt: item.queuedAt,
          updatedAt: item.queuedAt,
          lastRunAt: null,
          nextRunAt: null,
          totalAdded: 0,
          lastError: null,
        },
        qualityProfileId: list?.qualityProfileId ?? null,
        searchOnAdd: list?.searchOnAdd ?? true,
      });
      managedMovieId = added.id;
    }

    const decidedAt = this.#now().toISOString();
    const updatedItem: FilmListReviewItem = {
      ...item,
      status: "approved",
      decidedAt,
      managedMovieId,
      error: null,
    };
    const nextQueue = [...queue];
    nextQueue[index] = updatedItem;
    await this.#writeDoc(KEY_REVIEW_QUEUE, nextQueue);

    const seen = await this.#readDoc<SeenMap>(KEY_SEEN, {});
    const record: SeenRecord = { status: "added", at: decidedAt, listId: item.listId, managedMovieId };
    for (const key of candidateKeys(item.candidate)) seen[key] = record;
    await this.#writeDoc(KEY_SEEN, seen);

    if (list && listIndex >= 0 && !alreadyExists) {
      const nextLists = [...lists];
      nextLists[listIndex] = { ...list, totalAdded: list.totalAdded + 1, updatedAt: decidedAt };
      await this.#writeDoc(KEY_LISTS, nextLists);
    }

    return updatedItem;
  }

  async dismissReviewItem(itemId: string): Promise<FilmListReviewItem> {
    const queue = await this.#readDoc<FilmListReviewItem[]>(KEY_REVIEW_QUEUE, []);
    const index = queue.findIndex((item) => item.id === itemId);
    if (index < 0) throw new FilmListNotFoundError(`Review item "${itemId}" not found`);
    const item = queue[index]!;
    if (item.status !== "pending_review") {
      failValidation(`Review item "${itemId}" is already ${item.status}`);
    }

    const decidedAt = this.#now().toISOString();
    const updatedItem: FilmListReviewItem = {
      ...item,
      status: "dismissed",
      decidedAt,
      error: null,
    };
    const nextQueue = [...queue];
    nextQueue[index] = updatedItem;
    await this.#writeDoc(KEY_REVIEW_QUEUE, nextQueue);

    const seen = await this.#readDoc<SeenMap>(KEY_SEEN, {});
    const record: SeenRecord = { status: "dismissed", at: decidedAt, listId: item.listId, managedMovieId: null };
    for (const key of candidateKeys(item.candidate)) seen[key] = record;
    await this.#writeDoc(KEY_SEEN, seen);

    return updatedItem;
  }
}
