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
import { defaults, Deferred, inTurn, IndexerBudget, type Allowance, type SearchLimits } from "./indexer-budget.js";
import type { Kysely } from "kysely";
import { PluginDocumentStore } from "@tantalar/db";
import {
  IndexerError,
  uuidv7,
  validateIndexedRelease,
  validateIndexerQuery,
  type IndexedRelease,
  type IndexerSearchResult,
} from "@tantalar/contracts";
import type { Db } from "@tantalar/db";
import { MAX_SITE_FILE_LENGTH, siteValues, type SiteSummary, type SiteValues } from "dev.tantalar.plugin.indexer-torznab-newznab/site-settings";
import { runSiteJob, type SiteRunner, type SiteSearchResult } from "dev.tantalar.plugin.indexer-torznab-newznab/site-runner";
import { buildQueryUrl, parseCaps, parseResults, providerCategories, splitSignIn } from "dev.tantalar.plugin.indexer-torznab-newznab/wire";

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
  /** Stored but NEVER returned by list/get. */
  readonly apiKey: string;
  readonly priority: number;
  readonly enabled: boolean;
  readonly budget: SearchLimits;
  readonly maxSearchesPerWindow: number;
  readonly windowMs: number;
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
  limits: SearchLimits & { maxSearchesPerWindow: number; windowMs: number; retentionDays: number };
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

function redact(r: IndexerSettingsRecord, allowance: Allowance): RedactedIndexer {
  return {
    id: r.id,
    name: r.name,
    protocol: r.protocol,
    baseUrl: withoutSignIn(r.baseUrl),
    hasApiKey: r.apiKey.length > 0,
    priority: r.priority,
    enabled: r.enabled,
    searchModes: { interactive: r.interactiveSearch, automatic: r.automaticSearch },
    categories: r.categories,
    tags: r.tags,
    ...(r.capabilities ? { capabilities: r.capabilities } : {}),
    ...(r.site ? { site: { ...r.site.summary, values: r.site.values } } : {}),
    allowance,
    limits: {
      ...r.budget,
      maxSearchesPerWindow: r.maxSearchesPerWindow,
      windowMs: r.windowMs,
      retentionDays: r.retentionDays,
    },
  };
}

export interface AddIndexerInput {
  name: string;
  protocol: IndexerProtocol;
  baseUrl: string;
  apiKey?: string;
  /** The text of a site file. Necessary for a new "site" indexer. */
  siteFile?: string;
  siteValues?: SiteValues;
  priority?: number;
  enabled?: boolean;
  searchModes?: { interactive?: boolean; automatic?: boolean };
  categories?: readonly number[];
  tags?: readonly string[];
  limits?: Partial<SearchLimits> & { maxSearchesPerWindow?: number; windowMs?: number; retentionDays?: number };
}

export interface UpdateIndexerInput {
  name?: string;
  protocol?: IndexerProtocol;
  baseUrl?: string;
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
  limits?: Partial<SearchLimits> & { maxSearchesPerWindow?: number; windowMs?: number; retentionDays?: number };
}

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
  return splitSignIn(url).url.replace(/([?&])apikey=[^&]*/i, "$1apikey=[REDACTED]");
}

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

/** A site file builds its links from the full address, so the last "/" stays there. */
const savedAddress = ({ protocol, baseUrl }: Pick<AddIndexerInput, "protocol" | "baseUrl">): string =>
  protocol === "site" ? new URL(baseUrl).href : baseUrl.replace(/\/$/, "");

function limits(input?: AddIndexerInput["limits"], previous = defaults): SearchLimits {
  const values = { ...previous };
  for (const key of Object.keys(defaults) as (keyof SearchLimits)[]) {
    const value = input?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
      throw new IndexerSettingsError(`Invalid limit: ${key}`, 400);
    }
    values[key] = value;
  }
  return values;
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
  return { status: res.status, body: await res.text() };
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

  constructor(db: Kysely<Db>) {
    this.#db = db;
    this.#store = new PluginDocumentStore(db);
    this.#budget = new IndexerBudget(this.#store, OWNER);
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
    return {
      id: r.id,
      name: r.name,
      protocol: r.protocol,
      baseUrl: r.baseUrl,
      apiKey: typeof r.apiKey === "string" ? r.apiKey : "",
      priority: Number.isFinite(r.priority) ? (r.priority as number) : 25,
      enabled: r.enabled !== false,
      budget: { ...defaults, ...r.budget },
      maxSearchesPerWindow: Number.isFinite(r.maxSearchesPerWindow) ? (r.maxSearchesPerWindow as number) : 0,
      windowMs: Number.isFinite(r.windowMs) ? (r.windowMs as number) : 60_000,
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
      apiKey: opened ? "" : input.apiKey ?? "",
      ...(opened ? { site: { ...opened, values: siteValues(opened.summary.settings, input.siteValues ?? {}) } } : {}),
      priority: input.priority ?? 25,
      enabled: input.enabled ?? true,
      budget: limits(input.limits),
      maxSearchesPerWindow: input.limits?.maxSearchesPerWindow ?? 0,
      windowMs: input.limits?.windowMs ?? 60_000,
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
    return redact(record, await this.#budget.view(record));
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
    const updated: IndexerSettingsRecord = {
      ...rec,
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
    if (rec.site) return this.#testSite(rec, rec.site);
    IndexerSettingsService.validateBaseUrl(rec.baseUrl);
    const base = new URL(rec.baseUrl);
    base.pathname = base.pathname.replace(/\/$/, "") + "/api";
    base.searchParams.set("t", "caps");
    base.searchParams.set("apikey", rec.apiKey);
    const url = base.toString();
    try {
      const caps = await this.#budget.run(rec, "probe", "", async hooks => {
        const res = await this.#request(url, hooks);
        if (res.status === 401 || res.status === 403 || /invalid api key|authentication/i.test(res.body)) {
          throw new IndexerError("auth_failed", "provider rejected the configured api key");
        }
        if (res.status === 429) throw new Deferred("provider reported rate limiting (HTTP 429)");
        if (res.status >= 500) throw new IndexerError("unavailable", `provider unavailable (HTTP ${res.status})`);
        if (res.status !== 200) throw new IndexerError("unavailable", `provider returned HTTP ${res.status}`);
        try { return parseCaps(res.body); }
        catch (error) {
          if (error instanceof IndexerError && error.code === "rate_limited") await hooks.limited();
          throw error;
        }
      });
      // The answer can take seconds. Keep a change or a removal that came in that time.
      const stored = await this.#store.get(OWNER, id);
      const current = stored ? this.#parse(stored.doc) : null;
      if (!current || current.baseUrl !== rec.baseUrl || current.apiKey !== rec.apiKey || current.protocol !== rec.protocol) {
        return { ok: false, code: "unavailable", detail: "This indexer changed or was removed during the test. Test it again.", probedUrl: redactUrl(url) };
      }
      await this.#put({ ...current, capabilities: { ...caps, testedAt: new Date().toISOString() } });
      return { ok: true, detail: "caps fetched", categoryCount: caps.categories.length, searchModes: caps.searchModes, probedUrl: redactUrl(url) };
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
  async #testSite(rec: IndexerSettingsRecord, site: SiteRecord): Promise<TestOutcome> {
    const probedUrl = rec.baseUrl;
    try {
      let releases = 0;
      for (const query of ["", "the"]) {
        const result = await this.#budget.run(rec, "probe", "", hooks => this.#askSite(rec, () => this.#runSite({ kind: "search", source: site.source, baseUrl: rec.baseUrl, values: site.values, query: { query, categories: [] } }, undefined, hooks))) as SiteSearchResult;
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
  async #askSite<T>(rec: IndexerSettingsRecord, ask: () => Promise<T>): Promise<T> {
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
      return { url: await this.#budget.run(rec, "probe", "", hooks => this.#askSite(rec, () => this.#runSite({ kind: "resolve", source, baseUrl: rec.baseUrl, values, url, title }, undefined, hooks))) as string, publicOnly: true };
    } catch (error) {
      throw new IndexerSettingsError(`${rec.name}: ${error instanceof IndexerError ? error.message : "the site could not be read"}. Choose another release.`, 409);
    }
  }

  async hasEnabled(): Promise<boolean> {
    return (await this.#listRaw()).some((record) => record.enabled);
  }

  async search(input: unknown): Promise<IndexerSearchResult & { deferred?: true }> {
    const query = validateIndexerQuery(input);
    const requestedTags = new Set(query.tags ?? []);
    const requested = providerCategories(query.categories ?? []);
    const requestedGroups = new Set(requested.map((value) => Math.floor(value / 1000)));
    const matchesGroup = (id: number) => requestedGroups.size === 0 || requestedGroups.has(Math.floor(id / 1000));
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
    const settled = await Promise.allSettled(records.map(record => this.#budget.run(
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
        const response = await this.#request(url, hooks).catch((error: unknown) => {
          if (error instanceof Deferred) throw error;
          throw new IndexerError("unavailable", `${record.name} ${connectionProblem(error)}`);
        });
        if (response.status === 401 || response.status === 403) throw new IndexerError("auth_failed", `${record.name} rejected its API key`);
        if (response.status === 429) throw new IndexerError("rate_limited", `${record.name} is rate limited`);
        if (response.status >= 400) throw new IndexerError("unavailable", `${record.name} returned HTTP ${response.status}`);
        let results: ReturnType<typeof parseResults>;
        try {
          results = parseResults(response.body, record.protocol === "newznab" ? "nzb" : "torrent");
        } catch (error) {
          if (error instanceof IndexerError && error.code === "rate_limited") await hooks.limited();
          throw error instanceof IndexerError ? new IndexerError(error.code, `${record.name}: ${error.message}`) : error;
        }
        const releases = results
          .filter((release) => query.mode !== "automatic" || record.retentionDays === 0 || (Date.now() - Date.parse(release.publishedAt)) / 86_400_000 <= record.retentionDays)
          .map((release) => validateIndexedRelease({ ...release, indexerId: record.id }));
        return finish(releases, query.limit !== undefined && releases.length >= query.limit);
      },
      raw.refusedIndexers instanceof Set ? raw.refusedIndexers : undefined,
    )));
    const releases: IndexedRelease[] = [];
    let hasMore = false;
    let firstError: unknown;
    let deferred = false;
    for (const [index, result] of settled.entries()) {
      if (result.status === "fulfilled") {
        this.#reported.delete(records[index]!.id);
        releases.push(...result.value.releases);
        hasMore ||= result.value.hasMore;
      } else {
        if (query.mode === "automatic" && (result.reason instanceof Deferred || result.reason?.code === "rate_limited")) {
          deferred = true;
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
    if (!releases.length && deferred) return { releases, hasMore, remainingInWindow: null, deferred: true };
    if (releases.length === 0 && firstError) throw firstError;
    return { releases, hasMore, remainingInWindow: null };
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
        const record = await this.#store.get(OWNER, id);
        if (this.#parse(record?.doc)?.budget.repeatHours) await this.#budget.unsuccessful(id, key);
      });
    }
  }

  async #request(url: string, hooks: { beforeRequest(): Promise<void>; limited(value?: string): Promise<void> }) {
    for (let count = 0; count <= 20; count++) {
      await hooks.beforeRequest();
      const response = await this.#transport(url);
      if (response.status === 429) await hooks.limited(response.retryAfter);
      if (!response.location || ![301, 302, 303, 307, 308].includes(response.status)) return response;
      const next = new URL(response.location, url);
      if (!["http:", "https:"].includes(next.protocol) || (next.origin !== new URL(url).origin && (next.username || next.password))) break;
      url = next.href;
    }
    throw new IndexerError("unavailable", "The indexer redirect failed.");
  }
}
