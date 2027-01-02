/**
 * Core indexer-settings service — the operator surface to
 * ADD, EDIT, TEST, ENABLE, and DELETE Torznab/Newznab indexer configurations.
 *
 * Decisions implemented here:
 *  - API keys arrive through this API or TANTALAR_SECRET_* env secrets and
 *    are NEVER returned, logged, or echoed: every read returns a redacted
 *    record with only `hasApiKey`;
 *  - baseUrl must be a valid http(s) URL; unconfigured indexers fail closed
 *    at search time inside the provider plugin;
 *  - `test` performs a real caps probe through an injectable transport seam
 *    (tests inject responses; production uses fetch) and maps failures to
 *    structured codes instead of leaking provider error bodies;
 *  - a "site" record holds a site file that a person supplied. Its searches
 *    run in a worker and go only to public addresses;
 *  - records live in the durable `plugin_documents` table under the reserved
 *    owner `dev.tantalar.core.indexers`, so settings survive restarts.
 */
import { asksToWait, defaults, Deferred, feedOff, feedSource, inTurn, uploadKey, IndexerBudget, savedLimits, TitleWaits, withoutOldQuota, Unreachable, type Allowance, type ComparedUploads, type Contact, type IndexerActivity, type OlderLimits, type SearchLimits, type SearchSubject } from "./indexer-budget.js";
import { IndexerGrabs, MAX_GRAB_WINDOW_MS, type GrabUsage } from "./indexer-grabs.js";
import type { Kysely } from "kysely";
import { PluginDocumentStore } from "@tantalar/db";
import {
  IndexerError,
  readDocumentationLink,
  uuidv7,
  validateIndexedRelease,
  validateIndexerQuery,
  type IndexedRelease,
  type IndexerSearchResult,
} from "@tantalar/contracts";
import type { Db } from "@tantalar/db";
import { MAX_SITE_FILE_LENGTH, siteValues, type SiteSummary, type SiteValues } from "dev.tantalar.plugin.indexer-torznab-newznab/site-settings";
import { runSiteJob, type SiteRunner, type SiteSearchResult } from "dev.tantalar.plugin.indexer-torznab-newznab/site-runner";
import { apiAddress, buildQueryUrl, parseCaps, parseResults, providerCategories, splitSignIn, usedUpLimits } from "dev.tantalar.plugin.indexer-torznab-newznab/wire";

const OWNER = "dev.tantalar.core.indexers";
/** The provider that searches all configured indexers. */
export const CONFIGURED_INDEXERS = "dev.tantalar.core.configured-indexers";

export class IndexerSettingsError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
    this.name = "IndexerSettingsError";
  }
}

/** "site" searches one torrent site with a site file. The others are indexer APIs. */
export type IndexerProtocol = "torznab" | "newznab" | "site";

/** The site file of a "site" record, with the choices that a person made for it. */
interface SiteRecord {
  readonly source: string;
  readonly summary: SiteSummary;
  readonly values: SiteValues;
}

export interface IndexerSettingsRecord {
  readonly id: string;
  readonly name: string;
  readonly protocol: IndexerProtocol;
  readonly baseUrl: string;
  /** The guide of the indexer, for a person to open. Tantalar never contacts it. */
  readonly documentationUrl?: string;
  /** Stored but NEVER returned by list/get. */
  readonly apiKey: string;
  readonly priority: number;
  readonly enabled: boolean;
  readonly budget: SearchLimits;
  readonly maxSearchesPerWindow: number;
  readonly windowMs: number;
  /** Requests for an NZB or torrent file, separate from searches. 0 means no limit. */
  readonly maxGrabsPerWindow: number;
  readonly grabWindowMs: number;
  readonly retentionDays: number;
  readonly interactiveSearch: boolean;
  readonly automaticSearch: boolean;
  readonly categories: readonly number[];
  readonly tags: readonly string[];
  readonly capabilities?: {
    readonly searchModes: readonly ("search" | "tv-search" | "movie-search")[];
    readonly categories: ReadonlyArray<{ id: number; name: string }>;
    readonly testedAt: string;
  };
  readonly site?: SiteRecord;
}

/** Redacted public shape: safe to return over HTTP. */
export interface RedactedIndexer {
  id: string;
  name: string;
  protocol: IndexerProtocol;
  baseUrl: string;
  documentationUrl?: string;
  hasApiKey: boolean;
  priority: number;
  enabled: boolean;
  searchModes: { interactive: boolean; automatic: boolean };
  categories: readonly number[];
  tags: readonly string[];
  capabilities?: IndexerSettingsRecord["capabilities"];
  /** What the site file offers, and the chosen values. The text of the file is not returned. */
  site?: SiteSummary & { readonly values: SiteValues };
  allowance: Allowance;
  /** ISO time when a search by hand is possible again. Null when it is possible now. */
  manualFrom: string | null;
  /** How the indexer handled the last request. Null before the first one. */
  contact: { readonly state: Contact; readonly at: string } | null;
  /** Requests for NZB and torrent files. Searches never count here. */
  grabs: GrabUsage;
  limits: SearchLimits & { maxSearchesPerWindow: number; windowMs: number; maxGrabsPerWindow: number; grabWindowMs: number; retentionDays: number };
}

/** Older versions saved an address with a user name and password. It keeps working, but it is never shown. */
function withoutSignIn(baseUrl: string): string {
  try {
    const { url } = splitSignIn(baseUrl);
    return url === baseUrl ? baseUrl : url.replace(/\/$/, "");
  } catch {
    return baseUrl;
  }
}

function redact(r: IndexerSettingsRecord, usage: Pick<RedactedIndexer, "allowance" | "manualFrom" | "contact" | "grabs">): RedactedIndexer {
  return {
    id: r.id,
    name: r.name,
    protocol: r.protocol,
    baseUrl: withoutSignIn(r.baseUrl),
    ...(r.documentationUrl ? { documentationUrl: r.documentationUrl } : {}),
    hasApiKey: r.apiKey.length > 0,
    priority: r.priority,
    enabled: r.enabled,
    searchModes: { interactive: r.interactiveSearch, automatic: r.automaticSearch },
    categories: r.categories,
    tags: r.tags,
    ...(r.capabilities ? { capabilities: r.capabilities } : {}),
    ...(r.site ? { site: { ...r.site.summary, values: r.site.values } } : {}),
    ...usage,
    limits: {
      ...r.budget,
      maxSearchesPerWindow: r.maxSearchesPerWindow,
      windowMs: r.windowMs,
      maxGrabsPerWindow: r.maxGrabsPerWindow,
      grabWindowMs: r.grabWindowMs,
      retentionDays: r.retentionDays,
    },
  };
}

export interface AddIndexerInput {
  name: string;
  protocol: IndexerProtocol;
  baseUrl: string;
  /** Empty means none. */
  documentationUrl?: string;
  apiKey?: string;
  /** The text of a site file. Necessary for a new "site" indexer. */
  siteFile?: string;
  siteValues?: SiteValues;
  priority?: number;
  enabled?: boolean;
  searchModes?: { interactive?: boolean; automatic?: boolean };
  categories?: readonly number[];
  tags?: readonly string[];
  limits?: OlderLimits & { maxSearchesPerWindow?: number; windowMs?: number; maxGrabsPerWindow?: number; grabWindowMs?: number; retentionDays?: number };
}

export interface UpdateIndexerInput {
  name?: string;
  protocol?: IndexerProtocol;
  baseUrl?: string;
  /** Empty removes the saved address. */
  documentationUrl?: string;
  /** Blank or omitted keeps the stored key. */
  apiKey?: string;
  /** A newer site file. Omitted keeps the saved one. */
  siteFile?: string;
  siteValues?: SiteValues;
  priority?: number;
  enabled?: boolean;
  searchModes?: { interactive?: boolean; automatic?: boolean };
  categories?: readonly number[];
  tags?: readonly string[];
  limits?: OlderLimits & { maxSearchesPerWindow?: number; windowMs?: number; maxGrabsPerWindow?: number; grabWindowMs?: number; retentionDays?: number };
}

/** A request for the NZB or torrent file of a release. */
export interface GrabRequest {
  /** Absent for a link that a person pasted. */
  readonly indexerId?: string;
  readonly url: string;
}

/** Connection settings of the form, before they are saved. */
export interface DraftIndexerInput extends Pick<AddIndexerInput, "protocol" | "baseUrl" | "apiKey" | "siteFile" | "siteValues"> {
  /** The saved indexer that the form changes. Its key and site file are used when the form has none. */
  readonly id?: string;
}

type ProbeHooks = { beforeRequest(): Promise<void>; limited(retryAfter?: string): Promise<void> };
/** Runs the requests of a connection test, with or without the request limits of a saved indexer. */
type ProbeRun = <T>(work: (hooks: ProbeHooks) => Promise<T>) => Promise<T>;
/** For an account that no saved indexer uses. */
const unmetered: ProbeRun = work => work({ beforeRequest: async () => undefined, limited: async () => undefined });

export interface TestOutcome {
  readonly ok: boolean;
  readonly code?: "auth_failed" | "unavailable" | "parse_error" | "invalid_query";
  readonly detail: string;
  readonly categoryCount?: number;
  readonly searchModes?: readonly string[];
  /** Never includes the apikey. */
  readonly probedUrl: string;
}

function redactUrl(url: string): string {
  return splitSignIn(url).url.replace(/([?&])apikey=[^&]*/gi, "$1apikey=[REDACTED]");
}

const DAY_MS = 86_400_000;

/** One indexer that does not answer must not hold back the results of the others. */
const REQUEST_TIMEOUT_MS = 10_000;

/** A fixed text: the message of fetch can quote the full request address with the API key. */
function connectionProblem(error: unknown): string {
  if ((error as Error | undefined)?.name === "TimeoutError") return `did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds`;
  const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return `could not be reached${typeof cause === "string" && /^[A-Z_]{1,40}$/.test(cause) ? ` (${cause})` : ""}`;
}

const SITE_READ_TIMEOUT_MS = 5_000;
/** A site can need more than one page. The other indexers of a search wait for it at most this long. */
const SITE_SEARCH_TIMEOUT_MS = 20_000;

/** The worker reads the file, because a damaged or hostile file can take very long. */
async function openSiteFile(source: unknown): Promise<{ source: string; summary: SiteSummary }> {
  if (typeof source !== "string" || !source.trim() || source.length > MAX_SITE_FILE_LENGTH) throw new IndexerSettingsError("Choose a site file of at most 256 KB.", 400);
  try {
    return { source, summary: await runSiteJob({ kind: "read", source }, SITE_READ_TIMEOUT_MS) as SiteSummary };
  } catch (error) {
    if (error instanceof IndexerError) throw new IndexerSettingsError(`${error.message}.`, 400);
    throw error;
  }
}

/** The text behind the escapes of an address, also when it was encoded twice or has a damaged escape. */
function plainText(address: string): string {
  let text = address;
  for (let round = 0; round < 3; round++) {
    text = text.replace(/(?:%[\da-f]{2})+/gi, (escapes) => { try { return decodeURIComponent(escapes); } catch { return escapes; } });
  }
  return text.toLowerCase();
}

/** The saved form of a guide address, or an error text. It must not hold the API key or name the API itself. */
function guideAddress(value: string, { baseUrl, apiKey }: { readonly baseUrl: string; readonly apiKey: string }): { href: string } | { problem: string } {
  const link = readDocumentationLink(value);
  if ("problem" in link) return link;
  const key = apiKey.trim().toLowerCase();
  if (key && [link.href.toLowerCase(), plainText(link.href)].some((text) => text.includes(key) || text.includes(plainText(key)))) {
    return { problem: "Remove the API key from the documentation address." };
  }
  const guide = new URL(link.href);
  const base = new URL(baseUrl);
  const path = (url: URL) => plainText(url.pathname).replace(/\/+/g, "/").replace(/\/$/, "");
  const host = (url: URL) => url.host.replace(/\.(?=:|$)/, "");
  if (host(guide) === host(base) && path(guide) && [path(base), `${path(base)}/api`].includes(path(guide))) {
    return { problem: "Enter the page of a guide, not the address of the indexer API." };
  }
  return { href: link.href };
}

/** What to save for a typed address. Empty removes it. */
function savedGuide(value: string | undefined, record: { readonly baseUrl: string; readonly apiKey: string }): { documentationUrl?: string } {
  if (!value?.trim()) return {};
  const guide = guideAddress(value, record);
  if ("problem" in guide) throw new IndexerSettingsError(guide.problem, 400);
  return { documentationUrl: guide.href };
}

/** A site file builds its links from the full address, so the last "/" stays there. */
const savedAddress = ({ protocol, baseUrl }: Pick<AddIndexerInput, "protocol" | "baseUrl">): string =>
  protocol === "site" ? new URL(baseUrl).href : baseUrl.replace(/\/$/, "");

function limits(input?: AddIndexerInput["limits"], previous = defaults): SearchLimits {
  const values = { ...previous };
  // An open page of an older version still sends the old quota.
  const given = input?.feedShare === undefined ? input : withoutOldQuota(input);
  for (const key of ["automaticPerHour", "automaticPerDay", "spacingSeconds", "repeatHours", "recoveryMinutes"] as const) {
    const value = given?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
      throw new IndexerSettingsError(`Invalid limit: ${key}`, 400);
    }
    values[key] = value;
  }
  if (typeof given?.checkNewUploads === "boolean") values.checkNewUploads = given.checkNewUploads;
  return values;
}

/** True for a category in one of the requested groups, for example 5040 when 5000 is requested. */
function categoryGroups(requested: readonly number[]): (id: number) => boolean {
  const groups = new Set(requested.map((value) => Math.floor(value / 1000)));
  return (id) => groups.size === 0 || groups.has(Math.floor(id / 1000));
}

/** The title of a search. Its repeat key names the managed item: `["<movie>","<version>"]` or `["<series>:S01E02","default"]`. */
function searchSubject(query: string, categories: readonly number[], repeatKey: unknown): SearchSubject {
  const kind = categories.includes(2000) ? "series" : categories.includes(1000) ? "movie" : undefined;
  const title = query.trim().slice(0, 300);
  if (!kind) return { title };
  let key: unknown;
  try { key = JSON.parse(String(repeatKey)); } catch { return { title, kind }; }
  if (!Array.isArray(key) || typeof key[0] !== "string" || typeof key[1] !== "string") return { title, kind };
  const episode = kind === "series" ? /^(.+):(S\d+E\d+)$/.exec(key[0]) : null;
  if (kind === "series" && !episode) return { title, kind };
  return { title, kind, id: episode?.[1] ?? key[0], ...(episode ? { episodeKey: episode[2] } : {}), ...(key[1] === "default" ? {} : { versionId: key[1] }) };
}

/** One failure of one indexer is reported one time in this period, not for each search. */
const FAILURE_REPORT_MS = 15 * 60_000;

/** One configured indexer that did not answer a search correctly. */
export interface IndexerSearchFailure {
  readonly indexerId: string;
  readonly name: string;
  readonly code: string;
  readonly message: string;
}

/** The releases of one read are at most this many pages. The first read of an indexer is one page. */
const FEED_PAGES = 5;
const FEED_PAGE_SIZE = 100;

/** What one indexer gave when its new uploads were due. */
export interface NewUploads {
  readonly indexerId: string;
  readonly name: string;
  /** "waiting": a limit or a pause stopped the read. "early": the last read is too recent. */
  readonly state: "read" | "waiting" | "early" | "failed" | "unsupported";
  /** Uploads that were not compared before, the newest first. */
  readonly releases: readonly IndexedRelease[];
  /** All new uploads of the read, also those that are too old for the retention. */
  readonly guids: readonly string[];
  /** The saved address, key and categories of the read, as a digest. */
  readonly source: string;
  /** More uploads came since the last read than Tantalar may read. */
  readonly gap: boolean;
}

/** How Tantalar follows the new uploads of one indexer, for the page of its activity. */
export interface FeedView {
  readonly state: "off" | "unsupported" | "pending" | "ok" | "waiting" | "failed";
  readonly checkedAt: string | null;
  readonly nextAt: string | null;
  readonly gap: boolean;
}

/** Transport seam: tests inject canned caps responses; production uses fetch. */
export type CapsTransport = (url: string) => Promise<{ status: number; body: string; retryAfter?: string; location?: string }>;

const defaultTransport: CapsTransport = async (address) => {
  const { url, headers } = splitSignIn(address);
  const res = await fetch(url, { redirect: "manual", headers: { accept: "application/xml,text/xml", ...headers }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const location = res.headers.get("location");
  const retryAfter = res.headers.get("retry-after");
  if (res.status === 429 || (location && [301, 302, 303, 307, 308].includes(res.status))) {
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status, body: "", ...(location ? { location } : {}), ...(retryAfter ? { retryAfter } : {}) };
  }
  return { status: res.status, body: await res.text(), ...(retryAfter ? { retryAfter } : {}) };
};

export class IndexerSettingsService {
  readonly #db: Kysely<Db>;
  readonly #store: PluginDocumentStore;
  #transport: CapsTransport = defaultTransport;
  #runSite: SiteRunner = runSiteJob;
  /** The end of the last request to each site, so that its request delay is kept between searches. */
  readonly #siteTurns = new Map<string, Promise<void>>();
  #onChanged: () => Promise<void> = async () => undefined;
  readonly #searchFailureWatchers = new Set<(failure: IndexerSearchFailure, correlationId?: string) => void>();
  /** Time of the last report for each indexer and code. */
  readonly #reported = new Map<string, Map<string, number>>();
  #onSearchFailure: (failure: IndexerSearchFailure, correlationId?: string) => Promise<unknown> = async () => undefined;
  readonly #budget: IndexerBudget;
  readonly #grabs: IndexerGrabs;

  constructor(db: Kysely<Db>) {
    this.#db = db;
    this.#store = new PluginDocumentStore(db);
    this.#budget = new IndexerBudget(this.#store, OWNER);
    this.#grabs = new IndexerGrabs(this.#store, async id => this.#parse((await this.#store.get(OWNER, id))?.doc));
  }

  /** Test hook: replace the caps transport. Returns the previous one. */
  setTransport(next: CapsTransport): CapsTransport {
    const prev = this.#transport;
    this.#transport = next;
    return prev;
  }

  /** Test hook: replace the worker that reads sites. */
  setSiteRunner(next: SiteRunner): void {
    this.#runSite = next;
  }

  /** Read a site file for the settings page. Nothing is saved. */
  async inspectSiteFile(source: unknown): Promise<SiteSummary> {
    return (await openSiteFile(source)).summary;
  }

  setOnChanged(callback: () => Promise<void>): void {
    this.#onChanged = callback;
  }

  /** Every failure of every search, for the page that shows that search. Returns the stop function. */
  watchSearchFailures(watcher: (failure: IndexerSearchFailure, correlationId?: string) => void): () => void {
    this.#searchFailureWatchers.add(watcher);
    return () => { this.#searchFailureWatchers.delete(watcher); };
  }

  /** New failures only: not the own search limit, and not a repeat within 15 minutes. */
  setOnSearchFailure(callback: (failure: IndexerSearchFailure, correlationId?: string) => Promise<unknown>): void {
    this.#onSearchFailure = callback;
  }

  async #put(record: IndexerSettingsRecord): Promise<void> {
    await this.#store.put(OWNER, record.id, record);
    await this.#onChanged();
  }

  #parse(doc: unknown): IndexerSettingsRecord | null {
    if (!doc || typeof doc !== "object") return null;
    const r = doc as Partial<IndexerSettingsRecord>;
    if (
      typeof r.id !== "string" ||
      typeof r.name !== "string" ||
      (r.protocol !== "torznab" && r.protocol !== "newznab" && !(r.protocol === "site" && typeof r.site?.source === "string" && Array.isArray(r.site.summary?.links))) ||
      typeof r.baseUrl !== "string"
    ) {
      return null;
    }
    const apiKey = typeof r.apiKey === "string" ? r.apiKey : "";
    // A restored backup can hold an address that this version refuses. The indexer keeps working without it.
    const guide = typeof r.documentationUrl === "string" && URL.canParse(r.baseUrl) ? guideAddress(r.documentationUrl, { baseUrl: r.baseUrl, apiKey }) : undefined;
    return {
      id: r.id,
      name: r.name,
      protocol: r.protocol,
      baseUrl: r.baseUrl,
      ...(guide && "href" in guide ? { documentationUrl: guide.href } : {}),
      apiKey,
      priority: Number.isFinite(r.priority) ? (r.priority as number) : 25,
      enabled: r.enabled !== false,
      budget: savedLimits(r.budget),
      maxSearchesPerWindow: Number.isFinite(r.maxSearchesPerWindow) ? (r.maxSearchesPerWindow as number) : 0,
      windowMs: Number.isFinite(r.windowMs) ? (r.windowMs as number) : 60_000,
      maxGrabsPerWindow: Number.isFinite(r.maxGrabsPerWindow) ? (r.maxGrabsPerWindow as number) : 0,
      grabWindowMs: Number.isFinite(r.grabWindowMs) ? (r.grabWindowMs as number) : DAY_MS,
      retentionDays: Number.isFinite(r.retentionDays) ? (r.retentionDays as number) : 0,
      interactiveSearch: r.interactiveSearch !== false,
      automaticSearch: r.automaticSearch !== false,
      categories: Array.isArray(r.categories) ? r.categories.filter((value): value is number => Number.isInteger(value) && value > 0) : [],
      tags: Array.isArray(r.tags) ? r.tags.filter((value): value is string => typeof value === "string").slice(0, 20) : [],
      ...(r.capabilities && typeof r.capabilities === "object" ? { capabilities: r.capabilities } : {}),
      ...(r.protocol === "site" && r.site ? { site: { source: r.site.source, summary: r.site.summary, values: r.site.values ?? {} } } : {}),
    };
  }

  static validateBaseUrl(baseUrl: string): void {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new IndexerSettingsError("invalid indexer baseUrl", 400);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new IndexerSettingsError("indexer baseUrl must be http(s)", 400);
    }
  }

  /** For a new or changed address only. A saved indexer with a sign-in in its address keeps working. */
  static #refuseSignIn(baseUrl: string): void {
    const { username, password } = new URL(baseUrl);
    if (username || password) {
      throw new IndexerSettingsError("Remove the user name and password from the indexer address.", 400);
    }
  }

  validate(input: AddIndexerInput): void {
    if (typeof input.name !== "string" || input.name.trim().length === 0 || input.name.length > 120) {
      throw new IndexerSettingsError("indexer name must be 1-120 characters", 400);
    }
    if (!["torznab", "newznab", "site"].includes(input.protocol)) {
      throw new IndexerSettingsError('protocol must be "torznab", "newznab" or "site"', 400);
    }
    IndexerSettingsService.validateBaseUrl(input.baseUrl);
    if (input.priority !== undefined && (!Number.isFinite(input.priority) || input.priority < 0)) {
      throw new IndexerSettingsError("priority must be a non-negative number", 400);
    }
    if (input.categories !== undefined && (!Array.isArray(input.categories) || !input.categories.every((value) => Number.isInteger(value) && value > 0))) {
      throw new IndexerSettingsError("categories must contain positive integers", 400);
    }
    if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.length > 20 || !input.tags.every((value) => typeof value === "string" && value.trim().length > 0 && value.length <= 40))) {
      throw new IndexerSettingsError("tags must contain at most 20 short names", 400);
    }
    if (
      input.limits?.maxSearchesPerWindow !== undefined &&
      (!Number.isInteger(input.limits.maxSearchesPerWindow) || input.limits.maxSearchesPerWindow < 0)
    ) {
      throw new IndexerSettingsError("limits.maxSearchesPerWindow must be a non-negative integer", 400);
    }
    if (input.limits?.windowMs !== undefined && (!Number.isInteger(input.limits.windowMs) || input.limits.windowMs < 0)) {
      throw new IndexerSettingsError("limits.windowMs must be a non-negative integer", 400);
    }
    const { maxGrabsPerWindow, grabWindowMs } = input.limits ?? {};
    if (maxGrabsPerWindow !== undefined && (!Number.isInteger(maxGrabsPerWindow) || maxGrabsPerWindow < 0 || maxGrabsPerWindow > 1_000_000)) {
      throw new IndexerSettingsError("limits.maxGrabsPerWindow must be an integer from 0 to 1000000", 400);
    }
    if (grabWindowMs !== undefined && (!Number.isInteger(grabWindowMs) || grabWindowMs < 1_000 || grabWindowMs > MAX_GRAB_WINDOW_MS)) {
      throw new IndexerSettingsError("The period of the grab limit must be between 1 second and 31 days.", 400);
    }
    if (input.limits?.retentionDays !== undefined && (!Number.isInteger(input.limits.retentionDays) || input.limits.retentionDays < 0)) {
      throw new IndexerSettingsError("limits.retentionDays must be a non-negative integer", 400);
    }
  }

  /** Add a new indexer definition. Duplicate names are rejected. */
  async add(input: AddIndexerInput): Promise<RedactedIndexer> {
    this.validate(input);
    IndexerSettingsService.#refuseSignIn(input.baseUrl);
    const opened = input.protocol === "site" ? await openSiteFile(input.siteFile) : undefined;
    const name = input.name.trim();
    for (const existing of await this.list()) {
      if (existing.name.toLowerCase() === name.toLowerCase()) {
        throw new IndexerSettingsError(`an indexer named "${name}" already exists`, 409);
      }
    }
    const record: IndexerSettingsRecord = {
      id: uuidv7(),
      name,
      protocol: input.protocol,
      baseUrl: savedAddress(input),
      ...savedGuide(input.documentationUrl, { baseUrl: input.baseUrl, apiKey: input.apiKey ?? "" }),
      apiKey: opened ? "" : input.apiKey ?? "",
      ...(opened ? { site: { ...opened, values: siteValues(opened.summary.settings, input.siteValues ?? {}) } } : {}),
      priority: input.priority ?? 25,
      enabled: input.enabled ?? true,
      budget: limits(input.limits),
      maxSearchesPerWindow: input.limits?.maxSearchesPerWindow ?? 0,
      windowMs: input.limits?.windowMs ?? 60_000,
      maxGrabsPerWindow: input.limits?.maxGrabsPerWindow ?? 0,
      grabWindowMs: input.limits?.grabWindowMs ?? DAY_MS,
      retentionDays: input.limits?.retentionDays ?? 0,
      interactiveSearch: input.searchModes?.interactive ?? true,
      automaticSearch: input.searchModes?.automatic ?? true,
      categories: [...new Set(input.categories ?? [])],
      tags: [...new Set((input.tags ?? []).map((tag) => tag.trim().toLowerCase()))],
    };
    await this.#put(record);
    return this.#view(record);
  }

  async #view(record: IndexerSettingsRecord) {
    const [usage, grabs] = await Promise.all([this.#budget.view(record), this.#grabs.view(record)]);
    return redact(record, { ...usage, grabs });
  }

  async list(): Promise<RedactedIndexer[]> {
    const out = await Promise.all((await this.#listRaw()).map(record => this.#view(record)));
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async #getRaw(id: string): Promise<IndexerSettingsRecord> {
    const hit = await this.#store.get(OWNER, id);
    const rec = hit ? this.#parse(hit.doc) : null;
    if (!rec) throw new IndexerSettingsError("unknown indexer", 404);
    return rec;
  }

  async get(id: string): Promise<RedactedIndexer> {
    return this.#view(await this.#getRaw(id));
  }

  /** What Tantalar asked one indexer in the last day, and what came back. */
  async activity(id: string): Promise<IndexerActivity & { readonly feed: FeedView; readonly grabs: number }> {
    const record = await this.#getRaw(id);
    const activity = await this.#budget.activity(record);
    const feed = await this.#budget.feed(record);
    const { recoverAt } = await this.#grabs.view(record);
    const off = feedOff(record);
    const time = (at: number | undefined) => at ? new Date(at).toISOString() : null;
    return { ...activity, grabs: await this.#grabs.day(id), feed: {
      state: off === "off" ? "off" : off || feed.state === "unsupported" ? "unsupported" : feed.waiting || recoverAt ? "waiting" : feed.state ?? "pending",
      checkedAt: time(feed.at), nextAt: off || !feed.at ? null : time(Math.max(feed.due, recoverAt ? Date.parse(recoverAt) : 0)), gap: feed.gap === true,
    } };
  }

  /**
   * The indexer of a request for a release file. A pasted link names none, so the host decides,
   * but only when one indexer uses it: a program such as Jackett serves many on one host.
   */
  async #grabbedFrom({ indexerId, url }: GrabRequest): Promise<string | undefined> {
    if (indexerId) return indexerId;
    const host = (address: string) => URL.canParse(address) ? new URL(address).host : "";
    const wanted = host(url);
    if (!wanted) return undefined;
    const found = (await this.#listRaw()).filter(record => host(record.baseUrl) === wanted);
    return found.length === 1 ? found[0]!.id : undefined;
  }

  /** Count one request for a release file before it leaves, or refuse it at the limit. */
  async beginGrab(request: GrabRequest): Promise<void> {
    const id = await this.#grabbedFrom(request);
    if (id) await this.#grabs.begin(id);
  }

  async grabAnswered(request: GrabRequest & { readonly status: number; readonly retryAfter?: string }): Promise<void> {
    const id = await this.#grabbedFrom(request);
    if (id) await this.#grabs.answered(id, request.status, request.retryAfter);
  }

  /** Which of these indexers cannot give a release file now. */
  async pausedGrabs(ids: readonly string[]): Promise<string[]> {
    const wanted = new Set(ids);
    const views = await Promise.all((await this.#listRaw()).filter(record => wanted.has(record.id))
      .map(async record => ({ id: record.id, usage: await this.#grabs.view(record) })));
    return views.filter(({ usage }) => usage.recoverAt).map(({ id }) => id);
  }

  /** Update one definition. A blank API key deliberately preserves the stored secret. */
  async update(id: string, input: UpdateIndexerInput): Promise<RedactedIndexer> {
    const rec = await this.#getRaw(id);
    // The settings page sends back the address that it shows, without a saved sign-in.
    const changedUrl = input.baseUrl !== undefined
      && ![rec.baseUrl, withoutSignIn(rec.baseUrl)].includes(rec.site ? input.baseUrl : input.baseUrl.replace(/\/$/, "")) ? input.baseUrl : undefined;
    const merged: AddIndexerInput = {
      name: input.name ?? rec.name,
      protocol: input.protocol ?? rec.protocol,
      baseUrl: changedUrl ?? rec.baseUrl,
      priority: input.priority ?? rec.priority,
      enabled: input.enabled ?? rec.enabled,
      searchModes: {
        interactive: input.searchModes?.interactive ?? rec.interactiveSearch,
        automatic: input.searchModes?.automatic ?? rec.automaticSearch,
      },
      categories: input.categories ?? rec.categories,
      tags: input.tags ?? rec.tags,
      limits: {
        maxSearchesPerWindow: input.limits?.maxSearchesPerWindow ?? rec.maxSearchesPerWindow,
        windowMs: input.limits?.windowMs ?? rec.windowMs,
        maxGrabsPerWindow: input.limits?.maxGrabsPerWindow ?? rec.maxGrabsPerWindow,
        grabWindowMs: input.limits?.grabWindowMs ?? rec.grabWindowMs,
        retentionDays: input.limits?.retentionDays ?? rec.retentionDays,
      },
    };
    this.validate(merged);
    if ((merged.protocol === "site") !== (rec.protocol === "site")) {
      throw new IndexerSettingsError("A site file and an indexer API cannot replace each other. Add a new indexer.", 400);
    }
    const opened = rec.site && input.siteFile !== undefined ? await openSiteFile(input.siteFile) : rec.site;
    if (changedUrl !== undefined) IndexerSettingsService.#refuseSignIn(changedUrl);
    const name = merged.name.trim();
    for (const existing of await this.list()) {
      if (existing.id !== id && existing.name.toLowerCase() === name.toLowerCase()) {
        throw new IndexerSettingsError(`an indexer named "${name}" already exists`, 409);
      }
    }
    const apiKey = typeof input.apiKey === "string" && input.apiKey.trim().length > 0
      ? input.apiKey
      : rec.apiKey;
    const { documentationUrl, ...kept } = rec;
    const updated: IndexerSettingsRecord = {
      ...kept,
      ...savedGuide(input.documentationUrl ?? documentationUrl, { baseUrl: merged.baseUrl, apiKey }),
      ...(opened ? { site: { source: opened.source, summary: opened.summary, values: siteValues(opened.summary.settings, input.siteValues ?? rec.site!.values) } } : {}),
      name,
      protocol: merged.protocol,
      baseUrl: savedAddress(merged),
      apiKey,
      priority: merged.priority ?? rec.priority,
      enabled: merged.enabled ?? rec.enabled,
      budget: limits(input.limits, rec.budget),
      maxSearchesPerWindow: merged.limits?.maxSearchesPerWindow ?? rec.maxSearchesPerWindow,
      windowMs: merged.limits?.windowMs ?? rec.windowMs,
      maxGrabsPerWindow: merged.limits?.maxGrabsPerWindow ?? rec.maxGrabsPerWindow,
      grabWindowMs: merged.limits?.grabWindowMs ?? rec.grabWindowMs,
      retentionDays: merged.limits?.retentionDays ?? rec.retentionDays,
      interactiveSearch: merged.searchModes?.interactive ?? rec.interactiveSearch,
      automaticSearch: merged.searchModes?.automatic ?? rec.automaticSearch,
      categories: [...new Set(merged.categories ?? rec.categories)],
      tags: [...new Set((merged.tags ?? rec.tags).map((tag) => tag.trim().toLowerCase()))],
    };
    await this.#put(updated);
    return this.#view(updated);
  }

  async delete(id: string): Promise<void> {
    await this.#getRaw(id);
    await this.#store.delete(OWNER, id);
    await this.#budget.remove(id);
    await this.#grabs.remove(id);
    this.#siteTurns.delete(id);
    await this.#onChanged();
  }

  /** Enable or disable one indexer. Disabled indexers stop being searched. */
  async setEnabled(id: string, enabled: boolean): Promise<RedactedIndexer> {
    if (typeof enabled !== "boolean") {
      throw new IndexerSettingsError("enabled must be a boolean", 400);
    }
    const rec = await this.#getRaw(id);
    const updated: IndexerSettingsRecord = { ...rec, enabled };
    await this.#put(updated);
    return this.#view(updated);
  }

  /**
   * Probe the provider's caps endpoint through the transport seam. Auth
   * failures map to auth_failed, server errors to unavailable, and bodies
   * without parsable caps to parse_error. The apikey never appears in the
   * outcome.
   */
  async test(id: string): Promise<TestOutcome> {
    const rec = await this.#getRaw(id);
    if (rec.site) return this.#testSite(rec, rec.site, work => this.#budget.run(rec, "probe", "", work));
    IndexerSettingsService.validateBaseUrl(rec.baseUrl);
    const { caps, ...outcome } = await this.#probe(rec, work => this.#budget.run(rec, "probe", "", work));
    if (!caps) return outcome;
    // The answer can take seconds. Keep a change or a removal that came in that time.
    const stored = await this.#store.get(OWNER, id);
    const current = stored ? this.#parse(stored.doc) : null;
    if (!current || current.baseUrl !== rec.baseUrl || current.apiKey !== rec.apiKey || current.protocol !== rec.protocol) {
      return { ok: false, code: "unavailable", detail: "This indexer changed or was removed during the test. Test it again.", probedUrl: outcome.probedUrl };
    }
    await this.#put({ ...current, capabilities: { ...caps, testedAt: new Date().toISOString() } });
    return outcome;
  }

  /**
   * Test the settings of an open form. Nothing of the form is saved. Only the request limits of a saved
   * indexer with the same account are kept, so that a test cannot go around a pause.
   */
  async testDraft(input: DraftIndexerInput): Promise<TestOutcome> {
    this.validate({ name: "draft", protocol: input.protocol, baseUrl: input.baseUrl });
    const rec = input.id === undefined ? undefined : await this.#getRaw(input.id);
    if (rec && (input.protocol === "site") !== (rec.protocol === "site")) {
      throw new IndexerSettingsError("A site file and an indexer API cannot replace each other. Add a new indexer.", 400);
    }
    // The form shows the saved address without its sign-in.
    const unchanged = rec && [rec.baseUrl, withoutSignIn(rec.baseUrl)].includes(savedAddress(input));
    if (!unchanged) IndexerSettingsService.#refuseSignIn(input.baseUrl);
    const baseUrl = unchanged ? rec.baseUrl : savedAddress(input);
    const sameOrigin = rec !== undefined && new URL(rec.baseUrl).origin === new URL(baseUrl).origin;
    const typed = input.protocol !== "site" && input.apiKey?.trim() ? input.apiKey : "";
    // A saved key goes only to the server that it was saved for.
    if (rec?.apiKey && !typed && !sameOrigin) throw new IndexerSettingsError("Enter the API key to test a different server.", 400);
    const apiKey = typed || (rec?.apiKey ?? "");
    const opened = input.protocol !== "site" ? undefined
      : rec?.site && input.siteFile === undefined ? rec.site : await openSiteFile(input.siteFile);

    const address = (from: Pick<IndexerSettingsRecord, "protocol" | "baseUrl">) => from.protocol === "site" ? from.baseUrl : withoutSignIn(apiAddress(from.baseUrl).href);
    const wanted = address({ protocol: input.protocol, baseUrl });
    const account = rec && sameOrigin && rec.apiKey === apiKey ? rec
      : (await this.#listRaw()).find(saved => saved.apiKey === apiKey && (saved.protocol === "site") === (input.protocol === "site") && address(saved) === wanted);
    const run: ProbeRun = account ? work => this.#budget.run(account, "draft", "", work) : unmetered;
    if (!opened) {
      const { caps: _caps, ...outcome } = await this.#probe({ baseUrl, apiKey }, run);
      return outcome;
    }
    const site = { source: opened.source, summary: opened.summary, values: siteValues(opened.summary.settings, input.siteValues ?? rec?.site?.values ?? {}) };
    return this.#testSite({ id: account?.id ?? `draft:${wanted}`, baseUrl, site }, site, run);
  }

  async #probe({ baseUrl, apiKey }: Pick<IndexerSettingsRecord, "baseUrl" | "apiKey">, run: ProbeRun): Promise<TestOutcome & { caps?: ReturnType<typeof parseCaps> }> {
    const base = apiAddress(baseUrl);
    base.searchParams.set("t", "caps");
    base.searchParams.set("apikey", apiKey);
    const url = base.toString();
    try {
      const caps = await run(async hooks => {
        const res = await this.#request(url, hooks).catch((error: unknown) => {
          throw error instanceof IndexerError ? error : new Unreachable(`The indexer ${connectionProblem(error)}.`);
        });
        // The page of a missing address can contain any text, also about a sign-in.
        if (res.status === 404) throw new IndexerError("unavailable", "provider returned HTTP 404");
        if (res.status === 401 || res.status === 403 || /invalid api key|authentication/i.test(res.body)) {
          throw new IndexerError("auth_failed", "provider rejected the configured api key");
        }
        if (asksToWait(res)) throw new Deferred(`provider reported rate limiting (HTTP ${res.status})`);
        if (res.status >= 500) throw new IndexerError("unavailable", `provider unavailable (HTTP ${res.status})`);
        if (res.status !== 200) throw new IndexerError("unavailable", `provider returned HTTP ${res.status}`);
        try { return parseCaps(res.body); }
        catch (error) {
          if (error instanceof IndexerError && error.code === "rate_limited") await hooks.limited();
          throw error;
        }
      });
      return { ok: true, detail: "caps fetched", categoryCount: caps.categories.length, searchModes: caps.searchModes, probedUrl: redactUrl(url), caps };
    } catch (err) {
      const provider = err instanceof IndexerError ? err : null;
      return {
        ok: false,
        code: provider?.code === "parse_error" || provider?.code === "auth_failed" ? provider.code : "unavailable",
        detail: err instanceof IndexerError ? err.message : `The indexer ${connectionProblem(err)}.`,
        probedUrl: redactUrl(url),
      };
    }
  }

  /** Ask the site for its newest releases, or for a common word when it lists nothing without a search. */
  async #testSite(rec: Pick<IndexerSettingsRecord, "id" | "baseUrl" | "site">, site: SiteRecord, run: ProbeRun): Promise<TestOutcome> {
    const probedUrl = rec.baseUrl;
    try {
      let releases = 0;
      for (const query of ["", "the"]) {
        const result = await run(hooks => this.#askSite(rec, () => this.#runSite({ kind: "search", source: site.source, baseUrl: rec.baseUrl, values: site.values, query: { query, categories: [] } }, undefined, hooks))) as SiteSearchResult;
        releases = result.releases.length;
        if (releases > 0) break;
      }
      if (releases === 0) return { ok: false, code: "parse_error", detail: "the site answered, but Tantalar found no releases on its pages. The site file can be too old", probedUrl };
      const { categories } = site.summary;
      return { ok: true, detail: `found ${releases} ${releases === 1 ? "release" : "releases"}`, categoryCount: categories.length, searchModes: ["search"], probedUrl };
    } catch (error) {
      const code = error instanceof IndexerError && error.code === "parse_error" ? "parse_error" : "unavailable";
      return { ok: false, code, detail: error instanceof IndexerError ? error.message : "the site could not be read", probedUrl };
    }
  }

  /** One request at a time for each site, with the delay that its file asks for. */
  async #askSite<T>(rec: Pick<IndexerSettingsRecord, "id" | "site">, ask: () => Promise<T>): Promise<T> {
    const delay = (rec.site?.summary.requestDelay ?? 0) * 1_000;
    const before = this.#siteTurns.get(rec.id) ?? Promise.resolve();
    const answer = before.then(ask);
    const turn = answer.then(() => undefined, () => undefined).then(() => new Promise<void>((done) => { setTimeout(done, delay).unref(); }));
    this.#siteTurns.set(rec.id, turn);
    return answer;
  }

  /**
   * The link that a download client can open. Some sites show the magnet link or the
   * torrent file only on the page of the release, so that page is read here.
   */
  async resolveDownload(indexerId: string, url: string, title: string): Promise<{ url: string; publicOnly?: boolean }> {
    const hit = await this.#store.get(OWNER, indexerId);
    const rec = hit ? this.#parse(hit.doc) : null;
    if (!rec?.site || !/^https?:/i.test(url)) return { url };
    const { source, values } = rec.site;
    try {
      return { url: await this.#budget.run(rec, "link", "", hooks => this.#askSite(rec, () => this.#runSite({ kind: "resolve", source, baseUrl: rec.baseUrl, values, url, title }, undefined, hooks))) as string, publicOnly: true };
    } catch (error) {
      throw new IndexerSettingsError(`${rec.name}: ${error instanceof IndexerError ? error.message : "the site could not be read"}. Choose another release.`, 409);
    }
  }

  async hasEnabled(): Promise<boolean> {
    return (await this.#listRaw()).some((record) => record.enabled);
  }

  async search(input: unknown): Promise<IndexerSearchResult & { deferred?: true; answered?: boolean }> {
    const query = validateIndexerQuery(input);
    const requestedTags = new Set(query.tags ?? []);
    const requested = providerCategories(query.categories ?? []);
    const matchesGroup = categoryGroups(requested);
    const records = (await this.#listRaw())
      .filter((record) => record.enabled)
      .filter((record) => query.mode === "interactive" ? record.interactiveSearch : record.automaticSearch)
      .filter((record) => requestedTags.size === 0 || record.tags.some((tag) => requestedTags.has(tag)))
      .filter((record) => record.categories.length === 0 || record.categories.some(matchesGroup))
      .sort((a, b) => a.priority - b.priority);
    if (records.length === 0) throw new IndexerSettingsError("No enabled indexer accepts this search.", 409);

    const raw = input as Record<string, unknown>;
    const automatic = query.mode === "automatic" && raw.manual !== true;
    const key = typeof raw.repeatKey === "string" ? raw.repeatKey
      : JSON.stringify([query.query.trim().toLowerCase(), query.categories, raw.season, raw.episode]);
    // An automatic search needs the file of its result, so it waits for the next grab. A person can still look at the results.
    const noGrabs = new Set(query.mode === "automatic" ? await this.pausedGrabs(records.map(record => record.id)) : []);
    const settled = await Promise.allSettled(records.map(async record => noGrabs.has(record.id)
      ? Promise.reject(new Deferred(`${record.name} cannot give a release file now`)) : this.#budget.run(
      record, automatic ? "automatic" : "interactive", key, async hooks => {
        const finish = (releases: IndexedRelease[], hasMore: boolean) => {
          if (!releases.length) hooks.empty();
          return { releases, hasMore };
        };
        if (record.site) {
          const { source, values } = record.site;
          const chosen = record.categories.length > 0 ? record.categories.filter(matchesGroup) : requested;
          let found: SiteSearchResult;
          try {
            found = await this.#askSite(record, () => this.#runSite({
              kind: "search", source, baseUrl: record.baseUrl, values,
              query: {
                query: query.query, categories: chosen,
                ...(query.limit ? { limit: query.limit } : {}),
                ...(typeof raw.season === "number" ? { season: Math.trunc(raw.season) } : {}),
                ...(typeof raw.episode === "number" ? { episode: Math.trunc(raw.episode) } : {}),
              },
            }, SITE_SEARCH_TIMEOUT_MS, hooks)) as SiteSearchResult;
          } catch (error) {
            if (error instanceof Deferred) throw error;
            throw error instanceof IndexerError ? new IndexerError(error.code, `${record.name}: ${error.message}`) : error;
          }
          return finish(found.releases.map((release) => validateIndexedRelease({ ...release, indexerId: record.id })), false);
        }
        if (!record.apiKey) throw new IndexerError("auth_failed", `${record.name} has no API key`);
        let mode: "search" | "tv-search" | "movie-search" = query.categories?.includes(2000)
          ? "tv-search"
          : query.categories?.includes(1000)
            ? "movie-search"
            : "search";
        if (mode !== "search" && record.capabilities && !record.capabilities.searchModes.includes(mode)) mode = "search";
        const categories = record.categories.length > 0 ? record.categories.filter(matchesGroup) : requested;
        const url = buildQueryUrl({
          baseUrl: record.baseUrl,
          protocol: record.protocol === "newznab" ? "newznab" : "torznab",
          apiKey: record.apiKey,
          mode,
          query: query.query,
          categories,
          ...(query.limit ? { limit: query.limit } : {}),
          ...(typeof raw.season === "number" ? { season: Math.trunc(raw.season) } : {}),
          ...(typeof raw.episode === "number" ? { episode: Math.trunc(raw.episode) } : {}),
        });
        const page = (address: string) => this.#page(record, address, hooks, query.mode === "automatic");
        const first = await page(url);
        let releases = first.releases;
        // Allow one more metered request only for a full, unrelated page
        // when this feed explicitly reports more results.
        const match = raw.matchesTitle;
        if (typeof match === "function" && query.limit && first.results.length === query.limit && !first.results.some(row => match(row.title))) {
          const info = /<(?:newznab|torznab):response\b([^<>]*)>/i.exec(first.xml)?.[1] ?? "";
          const total = Number(/\btotal=["'](\d+)["']/i.exec(info)?.[1]);
          if (total > first.results.length && /\boffset=["']0["']/i.test(info)) {
            const next = new URL(url);
            next.searchParams.set("offset", String(first.results.length));
            try {
              releases = (await page(next.href)).releases;
            } catch (error) {
              // The first page used a turn even if no local allowance remains
              // for a second. A provider failure must still be reported.
              if (!(error instanceof Deferred)) throw error;
            }
          }
        }
        return finish(releases, query.limit !== undefined && releases.length >= query.limit);
      },
      raw.refusedIndexers instanceof Set ? raw.refusedIndexers : undefined,
      searchSubject(query.query, query.categories ?? [], raw.repeatKey),
    )));
    const releases: IndexedRelease[] = [];
    let hasMore = false;
    let firstError: unknown;
    let deferred = false;
    let waiting = false;
    for (const [index, result] of settled.entries()) {
      if (result.status === "fulfilled") {
        this.#reported.delete(records[index]!.id);
        releases.push(...result.value.releases);
        hasMore ||= result.value.hasMore;
      } else {
        if (query.mode === "automatic" && (result.reason instanceof Deferred || result.reason?.code === "rate_limited")) {
          // The recent answer of this indexer still counts when another one answers now.
          if (result.reason instanceof TitleWaits) waiting = true;
          else deferred = true;
          continue;
        }
        firstError ??= result.reason;
        const error = result.reason as Error;
        const failure = {
          indexerId: records[index]!.id,
          name: records[index]!.name,
          code: error instanceof IndexerError ? error.code : "unavailable",
          message: error instanceof IndexerError ? error.message : `${records[index]!.name} sent an answer that Tantalar cannot use`,
        };
        for (const watcher of this.#searchFailureWatchers) watcher(failure, query.correlationId);
        if (!(error instanceof Deferred)) await this.#reportFailure(failure, query.correlationId);
      }
    }
    const answered = settled.some(result => result.status === "fulfilled");
    if (!releases.length && (deferred || (waiting && !answered))) {
      return { releases, hasMore, remainingInWindow: null, deferred: true, answered };
    }
    if (releases.length === 0 && firstError) throw firstError;
    return { releases, hasMore, remainingInWindow: null };
  }

  /** One page of an indexer API. */
  async #page(record: IndexerSettingsRecord, address: string, hooks: { beforeRequest(): Promise<void>; limited(value?: string): Promise<void>; usedUp(): void }, automatic: boolean) {
    const response = await this.#request(address, hooks).catch((error: unknown) => {
      if (error instanceof Deferred) throw error;
      if (error instanceof IndexerError) throw new IndexerError(error.code, `${record.name}: ${error.message}`);
      throw new Unreachable(`${record.name} ${connectionProblem(error)}`);
    });
    if (response.status === 401 || response.status === 403) throw new IndexerError("auth_failed", `${record.name} rejected its API key`);
    if (asksToWait(response)) throw new IndexerError("rate_limited", `${record.name} is rate limited`);
    if (response.status >= 400) throw new IndexerError("unavailable", `${record.name} returned HTTP ${response.status}`);
    let results: ReturnType<typeof parseResults>;
    try {
      results = parseResults(response.body, record.protocol === "newznab" ? "nzb" : "torrent");
    } catch (error) {
      if (error instanceof IndexerError && error.code === "rate_limited") await hooks.limited();
      throw error instanceof IndexerError ? new IndexerError(error.code, `${record.name}: ${error.message}`) : error;
    }
    const used = usedUpLimits(response.body);
    if (used.searches) hooks.usedUp();
    if (used.grabs) await this.#grabs.usedUp(record.id);
    const releases = results
      .filter((release) => !automatic || record.retentionDays === 0 || (Date.now() - Date.parse(release.publishedAt)) / 86_400_000 <= record.retentionDays)
      .map((release) => validateIndexedRelease({ ...release, indexerId: record.id }));
    return { releases, xml: response.body, results };
  }

  /**
   * Read the newest uploads of each indexer that is due. One request gives films and episodes together, so it does
   * not grow with the library. The read continues with older pages only until it finds an upload that was compared before.
   * It goes past that upload only for uploads whose download could not start the last time.
   */
  async newUploads(correlationId?: string): Promise<NewUploads[]> {
    const records = (await this.#listRaw()).filter(record => feedOff(record) !== "off").sort((a, b) => a.priority - b.priority);
    return Promise.all(records.map(async record => {
      const answer = (state: NewUploads["state"], releases: IndexedRelease[] = [], guids: string[] = [], gap = false): NewUploads => ({ indexerId: record.id, name: record.name, state, releases, guids, source: feedSource(record), gap });
      if (feedOff(record)) return answer("unsupported");
      if ((await this.#grabs.view(record)).recoverAt) return answer("waiting");
      const before = await this.#budget.feed(record);
      // The job can start a little early.
      if (before.due > Date.now() + 60_000) return answer(before.state === "unsupported" ? "unsupported" : "early");
      const saved = await this.#budget.seen(record);
      const again = new Set(saved?.again);
      const read = new Set<string>();
      const found = new Map<string, IndexedRelease>();
      const fresh = new Set<string>();
      let gap = false;
      let uploads = 0;
      const store = (result: Parameters<IndexerBudget["feedRead"]>[1]) => inTurn(record.id, true, () => this.#budget.feedRead(record, result));
      try {
        if (!record.apiKey) throw new IndexerError("auth_failed", `${record.name} has no API key`);
        await this.#budget.run(record, "feed", "", async hooks => {
          const url = new URL(buildQueryUrl({
            baseUrl: record.baseUrl, protocol: record.protocol === "newznab" ? "newznab" : "torznab", apiKey: record.apiKey,
            mode: "search", query: "", limit: FEED_PAGE_SIZE,
            categories: record.categories.length ? record.categories.filter(categoryGroups([2000, 5000])) : [2000, 5000],
          }));
          const known = (guid: string) => saved?.seen.has(uploadKey(guid)) ?? false;
          let reached = false;
          for (let offset = 0, count = 1; ; count++) {
            if (offset) url.searchParams.set("offset", String(offset));
            let page: { releases: Array<ReturnType<typeof validateIndexedRelease>>; xml: string; results: ReturnType<typeof parseResults> };
            try {
              page = await this.#page(record, url.href, hooks, true);
            } catch (error) {
              // The uploads of the pages before this one stay useful.
              if (!offset) throw error;
              gap = !reached;
              return;
            }
            const rows = page.results.map(({ guid }) => guid);
            uploads += rows.length;
            const repeated = offset > 0 && rows.every(guid => read.has(guid));
            const wanted = new Set(rows.filter(guid => reached ? again.has(uploadKey(guid)) : !known(guid)));
            for (const release of page.releases) if (wanted.has(release.guid) && !found.has(release.guid)) found.set(release.guid, release);
            for (const guid of rows) { if (wanted.has(guid)) fresh.add(guid); read.add(guid); again.delete(uploadKey(guid)); }
            gap = false;
            // A page with only uploads that are older than the retention has no newer ones after it.
            reached ||= rows.some(known) || !page.releases.length;
            if (!rows.length || !saved || (reached && !again.size)) return;
            const info = /<(?:newznab|torznab):response\b([^<>]*)>/i.exec(page.xml)?.[1] ?? "";
            const total = Number(/\btotal=["'](\d+)["']/i.exec(info)?.[1]);
            const at = Number(/\boffset=["'](\d+)["']/i.exec(info)?.[1]);
            // Every upload is new, so older ones can be missing. Ask for more only if the indexer says that it has more.
            const more = at === offset && total > offset + rows.length;
            gap = !reached && !(at === offset && total <= offset + rows.length);
            if (!more || repeated || count >= FEED_PAGES) return;
            offset += rows.length;
          }
        });
      } catch (error) {
        if (error instanceof Deferred || (error instanceof IndexerError && error.code === "rate_limited")) {
          await store("deferred");
          return answer("waiting");
        }
        if (error instanceof IndexerError && error.code === "invalid_query") {
          await store({ state: "unsupported", uploads: 0 });
          return answer("unsupported");
        }
        await store({ state: "failed", uploads: 0 });
        await this.#reportFailure({
          indexerId: record.id, name: record.name, code: error instanceof IndexerError ? error.code : "unavailable",
          message: error instanceof IndexerError ? error.message : `${record.name} sent an answer that Tantalar cannot use`,
        }, correlationId);
        return answer("failed");
      }
      this.#reported.delete(record.id);
      // An empty list before the first upload means that this indexer needs a title.
      const state = uploads || saved ? "ok" : "unsupported";
      await store({ state, uploads: found.size, gap });
      return answer(state === "ok" ? "read" : state, [...found.values()], [...fresh], gap);
    }));
  }

  /** Remember the result of a check, also after a restart. A change of the address during the check makes it useless. */
  async comparedUploads(id: string, source: string, result: ComparedUploads): Promise<void> {
    await inTurn(id, true, async () => {
      const record = this.#parse((await this.#store.get(OWNER, id))?.doc);
      if (record && feedSource(record) === source) await this.#budget.compared(record, result);
    });
  }

  async #reportFailure(failure: IndexerSearchFailure, correlationId?: string): Promise<void> {
    const reported = this.#reported.get(failure.indexerId) ?? new Map<string, number>();
    if (Date.now() - (reported.get(failure.code) ?? -Infinity) < FAILURE_REPORT_MS) return;
    this.#reported.set(failure.indexerId, reported.set(failure.code, Date.now()));
    await this.#onSearchFailure(failure, correlationId).catch(() => reported.delete(failure.code));
  }

  async #listRaw(): Promise<IndexerSettingsRecord[]> {
    const rows = await this.#db.selectFrom("plugin_documents").select(["docKey", "doc"]).where("pluginId", "=", OWNER).execute();
    return rows.flatMap((row) => {
      const doc = typeof row.doc === "string" ? JSON.parse(row.doc) as unknown : row.doc;
      const record = this.#parse(doc);
      return record && record.id === row.docKey ? [record] : [];
    });
  }

  async unsuccessful(key: string, ids: string[]) {
    for (const id of new Set(ids)) {
      await inTurn(id, true, async () => {
        const record = this.#parse((await this.#store.get(OWNER, id))?.doc);
        if (record) await this.#budget.unsuccessful(record, key);
      });
    }
  }

  /**
   * The titles that no indexer would search now, because each one had nothing suitable a short time ago.
   * A scheduled run can leave them out, so that they do not hold back the titles behind them.
   */
  async waiting(items: ReadonlyArray<{ repeatKey: string; categories: readonly number[] }>): Promise<string[]> {
    const indexers = await Promise.all((await this.#listRaw()).filter(record => record.enabled && record.automaticSearch)
      .map(async record => ({ record, waitsUntil: await this.#budget.waitsUntil(record) })));
    const now = Date.now();
    return items.flatMap(({ repeatKey, categories }) => {
      const matchesGroup = categoryGroups(providerCategories(categories));
      const asked = indexers.filter(({ record }) => record.categories.length === 0 || record.categories.some(matchesGroup));
      return asked.length > 0 && asked.every(({ waitsUntil }) => waitsUntil(repeatKey) > now) ? [repeatKey] : [];
    });
  }

  async #request(url: string, hooks: { beforeRequest(): Promise<void>; limited(value?: string): Promise<void> }) {
    for (let count = 0; count <= 20; count++) {
      await hooks.beforeRequest();
      const response = await this.#transport(url);
      if (asksToWait(response)) await hooks.limited(response.retryAfter);
      if (!response.location || ![301, 302, 303, 307, 308].includes(response.status)) return response;
      const next = new URL(response.location, url);
      if (!["http:", "https:"].includes(next.protocol) || (next.origin !== new URL(url).origin && (next.username || next.password))) break;
      url = next.href;
    }
    throw new IndexerError("unavailable", "The indexer redirect failed.");
  }
}
