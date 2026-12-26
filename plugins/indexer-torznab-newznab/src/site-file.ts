/**
 * Site files: search a torrent site from a definition that a person supplies.
 *
 * Tantalar ships no site file and no list of sites. A file describes the pages
 * of one site: how to ask for a search and where each value is in the answer.
 * Only public sites are supported. A file that needs a sign-in, or a feature
 * that is not here, is refused when a person adds it, with the reason.
 */
import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { parse as parseYaml } from "yaml";
import { IndexerError } from "@tantalar/contracts";
import type { WireRelease } from "./wire.js";
import {
  applyFilters, checkFilters, fill, parseAnyDate, parseCount, parseSize, parseTemplate, SiteFileError,
  type Filter, type Scope, type Value,
} from "./site-text.js";

export { SiteFileError } from "./site-text.js";

export const MAX_SITE_FILE_LENGTH = 256 * 1024;
const MAX_ROWS = 500;

// ---- The file -----------------------------------------------------------------------

export interface SiteSetting {
  readonly name: string;
  readonly type: "text" | "checkbox" | "select";
  readonly label: string;
  readonly default: string | boolean;
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string }>;
}

export type SiteValues = Readonly<Record<string, string | boolean>>;

/** What the settings page shows about a file. */
export interface SiteSummary {
  readonly name: string;
  readonly description: string;
  readonly links: readonly string[];
  readonly settings: readonly SiteSetting[];
  readonly categories: ReadonlyArray<{ readonly id: number; readonly name: string }>;
  /** The file says that the site asks visitors to pass a browser check. */
  readonly browserCheck: boolean;
  /** Seconds between two requests. */
  readonly requestDelay: number;
}

interface Block {
  readonly selector?: string;
  readonly attribute?: string;
  readonly text?: string;
  readonly remove?: string;
  readonly choices?: ReadonlyArray<readonly [string, string]>;
  readonly filters: readonly Filter[];
  readonly optional: boolean;
  readonly fallback?: string;
}

interface Field extends Block {
  readonly name: string;
  readonly append: boolean;
}

interface Path {
  readonly path: string;
  readonly post: boolean;
  readonly inputs: ReadonlyArray<readonly [string, string]>;
  readonly categories: readonly string[];
  readonly response: "html" | "xml" | "json";
  readonly noResults?: string;
}

export interface SiteFile extends SiteSummary {
  readonly encoding: string;
  readonly mappings: ReadonlyArray<{ readonly id: string; readonly category: number; readonly description: string }>;
  readonly paths: readonly Path[];
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly keepEmptyInputs: boolean;
  readonly keywordFilters: readonly Filter[];
  readonly pageFilters: readonly Filter[];
  readonly rows: {
    readonly selector: string;
    readonly after: number;
    readonly matchWords: boolean;
    readonly attribute?: string;
    readonly multiple: boolean;
    readonly missingIsEmpty: boolean;
    readonly count?: Block;
  };
  readonly fields: readonly Field[];
  readonly download?: {
    readonly selectors: readonly Block[];
    readonly hash?: Block;
    readonly title?: Block;
    readonly headers: ReadonlyArray<readonly [string, string]>;
  };
}

type Row = Record<string, unknown>;

const GROUPS: Readonly<Record<string, number>> = { Console: 1000, Movies: 2000, Audio: 3000, PC: 4000, TV: 5000, XXX: 6000, Books: 7000, Other: 8000 };
const SUBGROUPS: Readonly<Record<string, number>> = {
  "Movies/Foreign": 2010, "Movies/Other": 2020, "Movies/SD": 2030, "Movies/HD": 2040, "Movies/UHD": 2045, "Movies/BluRay": 2050, "Movies/3D": 2060, "Movies/DVD": 2070, "Movies/WEB-DL": 2080,
  "TV/WEB-DL": 5010, "TV/Foreign": 5020, "TV/SD": 5030, "TV/HD": 5040, "TV/UHD": 5045, "TV/Other": 5050, "TV/Sport": 5060, "TV/Anime": 5070, "TV/Documentary": 5080,
};

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const scalar = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : "");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
const pairs = (value: unknown): Array<readonly [string, string]> => (isRow(value) ? Object.entries(value).map(([key, item]) => [key, scalar(Array.isArray(item) ? item[0] : item)] as const) : []);

function template(value: unknown): string {
  const text = scalar(value);
  parseTemplate(text);
  return text;
}

/** A fixed selector is tried now, so that a file with an unknown selector is refused when it is added. */
function selector(value: unknown, json: boolean): string {
  const text = template(value);
  if (!json && text && !text.includes("{{")) {
    try { cheerio.load("")(text); } catch { throw new SiteFileError(`it uses the selector "${text.slice(0, 80)}", which Tantalar cannot read`); }
  }
  return text;
}

function readFilters(value: unknown): Filter[] {
  const filters = list(value).filter(isRow).map((row) => ({ name: scalar(row.name), args: list(row.args).map(scalar) }));
  checkFilters(filters);
  return filters;
}

function readBlock(value: unknown, json: boolean): Block {
  const row = isRow(value) ? value : {};
  return {
    ...(row.selector !== undefined ? { selector: selector(row.selector, json) } : {}),
    ...(row.attribute !== undefined ? { attribute: scalar(row.attribute) } : {}),
    ...(row.text !== undefined ? { text: template(row.text) } : {}),
    ...(row.remove !== undefined ? { remove: selector(row.remove, json) } : {}),
    ...(isRow(row.case) ? { choices: Object.entries(row.case).map(([key, item]) => [key === "*" ? key : selector(key, json), template(item)] as const) } : {}),
    filters: readFilters(row.filters),
    optional: row.optional === true,
    ...(row.default !== undefined ? { fallback: template(row.default) } : {}),
  };
}

function readSettings(value: unknown): SiteSetting[] {
  // The format gives a file without this block a user name and a password.
  if (value === undefined) throw new SiteFileError("it asks for a user name and a password. Tantalar supports only public sites");
  return list(value).filter(isRow).flatMap((row): SiteSetting[] => {
    const [name, type] = [scalar(row.name), scalar(row.type)];
    if (type === "info" || type.startsWith("info_")) return [];
    if (type === "password") throw new SiteFileError("it asks for a password. Tantalar supports only public sites");
    if (!name || !["text", "checkbox", "select"].includes(type)) throw new SiteFileError(`it has a setting of the type "${type.slice(0, 40)}", which Tantalar does not support`);
    const options = type === "select" ? pairs(row.options).map(([key, label]) => ({ value: key, label })) : undefined;
    return [{
      name,
      type: type as SiteSetting["type"],
      label: scalar(row.label) || name,
      default: type === "checkbox" ? row.default === true || row.default === "true" : scalar(row.default) || (options?.[0]?.value ?? ""),
      ...(options ? { options } : {}),
    }];
  });
}

function webAddress(value: unknown): string | null {
  try {
    const url = new URL(scalar(value));
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** Read and check a site file. Throws SiteFileError with the reason when Tantalar cannot use it. */
export function readSiteFile(text: string): SiteFile {
  if (text.length > MAX_SITE_FILE_LENGTH) throw new SiteFileError("it is larger than 256 KB");
  let root: unknown;
  try {
    root = parseYaml(text.replace(/^\uFEFF/, ""), { maxAliasCount: 20, logLevel: "error" });
  } catch {
    throw new SiteFileError("it is not a valid YAML file");
  }
  const search = isRow(root) ? root.search : undefined;
  if (!isRow(root) || !isRow(search) || !scalar(root.name)) throw new SiteFileError("it does not describe a torrent site");
  if (root.type !== "public" || root.login) throw new SiteFileError("the site needs an account. Tantalar supports only public sites");
  const links = [...new Set(list(root.links).map(webAddress).filter((link) => link !== null))];
  if (links.length === 0) throw new SiteFileError("it has no web address");

  const encoding = scalar(root.encoding) || "UTF-8";
  try { new TextDecoder(encoding); } catch { throw new SiteFileError(`it uses the text encoding "${encoding.slice(0, 40)}", which Tantalar does not support`); }

  const caps = isRow(root.caps) ? root.caps : {};
  const mappings = [
    ...list(caps.categorymappings).filter(isRow),
    ...pairs(caps.categories).map(([id, cat]): Row => ({ id, cat })),
  ].flatMap((row) => {
    const cat = scalar(row.cat);
    const main = cat.split("/")[0]!;
    const category = Object.hasOwn(SUBGROUPS, cat) ? SUBGROUPS[cat] : Object.hasOwn(GROUPS, main) ? GROUPS[main] : undefined;
    return category ? [{ id: scalar(row.id), category, description: scalar(row.desc) }] : [];
  });

  const inputs = pairs(search.inputs);
  const found = [...(search.path !== undefined ? [{ path: search.path }] : []), ...list(search.paths)].filter(isRow);
  const paths = found.map((row): Path => {
    const response = isRow(row.response) ? scalar(row.response.type) : "html";
    if (!["html", "xml", "json"].includes(response)) throw new SiteFileError(`it reads answers of the type "${response.slice(0, 40)}", which Tantalar does not support`);
    const method = scalar(row.method).toLowerCase();
    const all = [...(row.inheritinputs === false ? [] : inputs), ...pairs(row.inputs)];
    for (const [, value] of all) parseTemplate(value);
    return {
      path: template(row.path),
      post: method === "post",
      inputs: all,
      categories: list(row.categories).map(scalar),
      response: response as Path["response"],
      ...(isRow(row.response) && row.response.noResultsMessage !== undefined ? { noResults: scalar(row.response.noResultsMessage) } : {}),
    };
  });
  if (paths.length === 0) throw new SiteFileError("it has no search page");
  const json = paths[0]!.response === "json";
  if (paths.some((path) => (path.response === "json") !== json)) throw new SiteFileError("it mixes two types of answers");

  const rows = isRow(search.rows) ? search.rows : {};
  if (rows.dateheaders) throw new SiteFileError("it reads dates from separate rows, which Tantalar does not support");
  const rowFilters = list(rows.filters).filter(isRow).map((row) => scalar(row.name));
  const unknown = rowFilters.find((name) => name !== "andmatch" && name !== "strdump");
  if (unknown !== undefined) throw new SiteFileError(`it uses the row filter "${unknown.slice(0, 40)}", which Tantalar does not support`);

  const fields = Object.entries(isRow(search.fields) ? search.fields : {}).map(([key, value]): Field => {
    const [name = "", ...marks] = key.split("|");
    const block = readBlock(value, json);
    return { ...block, name, append: marks.includes("append"), optional: block.optional || marks.includes("optional") };
  });
  for (const need of [["title"], ["download", "magnet", "infohash"]]) {
    if (!fields.some((field) => need.includes(field.name))) throw new SiteFileError(`it does not say where the ${need[0]} is`);
  }

  const headers = pairs(search.headers);
  const download = isRow(root.download) ? root.download : undefined;
  if (download?.before) throw new SiteFileError("it needs an extra request before each download, which Tantalar does not support");
  if (download && scalar(download.method).toLowerCase() === "post") throw new SiteFileError("it sends a form for each download, which Tantalar does not support");
  const hash = download && isRow(download.infohash) ? download.infohash : undefined;

  const settings = list(root.settings).filter(isRow);
  return {
    name: scalar(root.name).slice(0, 120),
    description: scalar(root.description).slice(0, 500),
    links,
    settings: readSettings(root.settings),
    categories: [...new Map(mappings.map(({ category, description }) => [category, { id: category, name: description || String(category) }])).values()],
    browserCheck: settings.some((row) => row.type === "info_flaresolverr"),
    requestDelay: Math.min(30, Math.max(0, Number(scalar(root.requestDelay)) || 0)),
    encoding,
    mappings,
    paths,
    headers: headers.map(([name, value]) => [name, template(value)] as const),
    keepEmptyInputs: search.allowEmptyInputs === true,
    keywordFilters: readFilters(search.keywordsfilters),
    pageFilters: readFilters(search.preprocessingfilters),
    rows: {
      selector: selector(rows.selector, json),
      after: Math.min(10, Math.max(0, Number(scalar(rows.after)) || 0)),
      matchWords: rowFilters.includes("andmatch"),
      ...(rows.attribute !== undefined ? { attribute: scalar(rows.attribute) } : {}),
      multiple: rows.multiple === true,
      missingIsEmpty: rows.missingAttributeEqualsNoResults === true,
      ...(rows.count !== undefined ? { count: readBlock(rows.count, json) } : {}),
    },
    fields,
    ...(download ? {
      download: {
        selectors: hash ? [] : list(download.selectors).map((block) => readBlock(block, false)),
        ...(hash ? { hash: readBlock(hash.hash, false), title: readBlock(hash.title, false) } : {}),
        headers: (download.headers ? pairs(download.headers) : headers).map(([name, value]) => [name, template(value)] as const),
      },
    } : {}),
  };
}

export function summarize(file: SiteFile): SiteSummary {
  const { name, description, links, settings, categories, browserCheck, requestDelay } = file;
  return { name, description, links, settings, categories, browserCheck, requestDelay };
}

/** Keep the values that the file knows. Missing values get the default of the file. */
export function siteValues(settings: readonly SiteSetting[], given: Readonly<Record<string, unknown>>): Record<string, string | boolean> {
  return Object.fromEntries(settings.map((setting) => {
    const value = Object.hasOwn(given, setting.name) ? given[setting.name] : undefined;
    const usable = setting.type === "checkbox" ? typeof value === "boolean"
      : typeof value === "string" && value.length <= 500 && (setting.type !== "select" || setting.options!.some((option) => option.value === value));
    return [setting.name, usable ? value as string | boolean : setting.default];
  }));
}

// ---- Requests -----------------------------------------------------------------------

export interface SiteRequest {
  readonly url: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  /** A form to post. Without it the request is a GET. */
  readonly form?: string;
}
export interface SiteAnswer {
  readonly status: number;
  /** The address after redirects. */
  readonly url: string;
  readonly body: Uint8Array;
}
export type SiteFetch = (request: SiteRequest) => Promise<SiteAnswer>;

export interface SiteQuery {
  /** Empty asks for the newest releases. */
  readonly query: string;
  /** Newznab numbers. Empty means all. */
  readonly categories: readonly number[];
  readonly season?: number;
  readonly episode?: number;
  readonly limit?: number;
}

export interface SiteTarget {
  readonly file: SiteFile;
  readonly baseUrl: string;
  readonly values: SiteValues;
}

/** encodeURIComponent refuses half of a character pair. */
const escapeText = (value: string): string => encodeURIComponent(value.replace(/\p{Surrogate}/gu, "\uFFFD"));
const group = (id: number): number => Math.floor(id / 1000);

/** Write a value for an address in the text encoding of the site. */
function encoder(encoding: string): (value: string) => string {
  const name = new TextDecoder(encoding).encoding;
  if (name === "utf-8") return (value) => escapeText(value).replace(/%20/g, "+");
  // One byte for each letter. Other encodings are not in use by public site files.
  const decoder = new TextDecoder(name);
  const bytes = new Map(Array.from({ length: 256 }, (_, byte) => [decoder.decode(Uint8Array.of(byte)), byte]));
  return (value) => [...value].map((letter) => (/[\w.~-]/.test(letter) ? letter : letter === " " ? "+" : `%${(bytes.get(letter) ?? 63).toString(16).toUpperCase().padStart(2, "0")}`)).join("");
}

function baseScope(target: SiteTarget): Map<string, Value> {
  const now = new Date();
  const scope = new Map<string, Value>([
    [".Config.sitelink", target.baseUrl],
    [".Today.Year", String(now.getUTCFullYear())],
    [".Today.Month", String(now.getUTCMonth() + 1)],
    [".Today.Day", String(now.getUTCDate())],
  ]);
  for (const [name, value] of Object.entries(siteValues(target.file.settings, target.values))) {
    scope.set(`.Config.${name}`, typeof value === "boolean" ? (value ? "True" : null) : value);
  }
  return scope;
}

const fillHeaders = (headers: SiteFile["headers"], scope: Scope): Array<readonly [string, string]> => headers.map(([name, value]) => [name, fill(value, scope)] as const);

function searchRequests(target: SiteTarget, query: SiteQuery, scope: Map<string, Value>): Array<SiteRequest & { readonly path: Path }> {
  const { file } = target;
  const wanted = new Set(query.categories.map(group));
  const mapped = file.mappings.filter(({ category }) => wanted.size === 0 || wanted.has(group(category)));
  const ids = [...new Set(mapped.map(({ id }) => id))];
  // The site has nothing of this kind.
  if (ids.length === 0 && wanted.size > 0 && file.mappings.length > 0) return [];

  const two = (value: number) => String(value).padStart(2, "0");
  const numbered = query.season === undefined ? "" : `S${two(query.season)}${query.episode === undefined ? "" : `E${two(query.episode)}`}`;
  const words = numbered && !/\bS\d{1,3}(?:E\d+)?\b/i.test(query.query) ? `${query.query} ${numbered}`.trim() : query.query.trim();
  scope.set(".Query.Type", wanted.size === 1 ? (wanted.has(5) ? "tvsearch" : wanted.has(2) ? "movie" : "search") : "search");
  scope.set(".Query.Q", query.query.trim());
  scope.set(".Query.Keywords", words);
  scope.set(".Query.Season", query.season === undefined ? null : String(query.season));
  scope.set(".Query.Ep", query.episode === undefined ? null : String(query.episode));
  scope.set(".Query.Episode", numbered || null);
  scope.set(".Query.Limit", query.limit === undefined ? null : String(query.limit));
  scope.set(".Query.Categories", query.categories.map(String));
  scope.set(".Keywords", applyFilters(words, file.keywordFilters, scope));

  const escape = encoder(file.encoding);
  const seen = new Set<string>();
  return file.paths.flatMap((path) => {
    const inverted = path.categories[0] === "!";
    const listed = inverted ? path.categories.slice(1) : path.categories;
    const own = listed.length === 0 ? ids : ids.filter((id) => listed.includes(id) !== inverted);
    if (listed.length > 0 && ids.length > 0 && own.length === 0) return [];
    const variables = new Map([...scope, [".Categories", own] as const]);
    let url: URL;
    try { url = new URL(fill(path.path, variables, escape), target.baseUrl); } catch { throw new IndexerError("invalid_query", "the site file makes an address that is not valid"); }
    const form = path.inputs.flatMap(([name, value]) => {
      if (name === "$raw") return [fill(value, variables, escape).replace(/^&+|&+$/g, "")].filter(Boolean);
      const text = fill(value, variables);
      return text || file.keepEmptyInputs ? [`${escape(name)}=${escape(text)}`] : [];
    }).join("&");
    // "url.search" would encode the bytes of another text encoding again only if they were not escaped yet.
    if (!path.post && form) url.search = url.search ? `${url.search}&${form}` : form;
    if (seen.has(`${url.href} ${path.post ? form : ""}`)) return [];
    seen.add(`${url.href} ${path.post ? form : ""}`);
    return [{ url: url.href, headers: fillHeaders(file.headers, scope), ...(path.post ? { form } : {}), path }];
  });
}

// ---- Answers ------------------------------------------------------------------------

/** One place in an answer: an element of a page, or a value of a JSON answer. */
interface Reader {
  /** The text at a selector, or null when nothing matches. */
  value(selector: string, block: Block): string | null;
  has(selector: string, block: Block): boolean;
}

const words = (text: string): string => text.replace(/\u00a0/g, " ").trim();

function pageReader($: cheerio.CheerioAPI, row: cheerio.Cheerio<AnyNode>): Reader {
  const find = (query: string) => {
    if (!query) return row;
    if (query.startsWith(":root")) return $(query).first();
    return row.is(query) ? row.filter(query).first() : row.find(query).first();
  };
  return {
    value(query, block) {
      const found = find(query);
      if (found.length === 0) return null;
      if (block.remove) found.find(block.remove).remove();
      const text = block.attribute ? found.attr(block.attribute) : found.text();
      return text === undefined ? null : words(text);
    },
    has(query, block) {
      const place = block.selector ? find(block.selector) : row;
      return query.startsWith(":root") ? $(query).length > 0 : place.is(query) || place.find(query).length > 0;
    },
  };
}

/** Split "data.items:has(size):not(fake)" into its path and its conditions. */
function jsonSelector(source: string): { path: string[]; conditions: Array<{ kind: string; argument: string }> } {
  const conditions: Array<{ kind: string; argument: string }> = [];
  let rest = source.trim();
  const start = rest.search(/:(?:has|not|contains)\(/);
  const path = (start < 0 ? rest : rest.slice(0, start)).replace(/^\$\.?/, "").split(/[.[\]]+/).filter(Boolean);
  for (rest = start < 0 ? "" : rest.slice(start); rest;) {
    const head = /^:(has|not|contains)\(/.exec(rest);
    if (!head) break;
    let end = head[0].length;
    for (let depth = 1; end < rest.length && depth > 0; end++) {
      if (rest[end] === "(") depth++;
      else if (rest[end] === ")") depth--;
    }
    conditions.push({ kind: head[1]!, argument: rest.slice(head[0].length, end - 1) });
    rest = rest.slice(end);
  }
  return { path, conditions };
}

function jsonAt(value: unknown, source: string): unknown {
  const { path, conditions } = jsonSelector(source);
  const found = path.reduce<unknown>((at, key) => (typeof at === "object" && at !== null && Object.hasOwn(at, key) ? (at as Row)[key] : undefined), value);
  const passes = (item: unknown) => conditions.every(({ kind, argument }) => {
    if (kind === "contains") return jsonText(item)?.includes(argument.replace(/^["']|["']$/g, "")) ?? false;
    return (jsonAt(item, argument) !== undefined) === (kind === "has");
  });
  if (conditions.length === 0 || found === undefined) return found;
  return Array.isArray(found) ? found.filter(passes) : passes(found) ? found : undefined;
}

function jsonText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? "True" : "False";
  return Array.isArray(value) ? value.map((item) => jsonText(item) ?? "").join(",") : typeof value === "object" ? JSON.stringify(value) : String(value);
}

function jsonReader(item: unknown, parent: unknown): Reader {
  const at = (query: string) => jsonText(query.startsWith("..") ? jsonAt(parent, query.slice(2)) : jsonAt(item, query));
  return {
    value: (query) => at(query),
    has: (query, block) => (at(block.selector ?? "") ?? "").toLowerCase() === query.toLowerCase(),
  };
}

/** The value of a block, or null when nothing matches. */
function readValue(reader: Reader, block: Block, scope: Scope): string | null {
  let value: string | null;
  if (block.text !== undefined) value = fill(block.text, scope);
  else if (block.choices) {
    const choice = block.choices.find(([query]) => query === "*" || reader.has(fill(query, scope), block));
    value = choice ? fill(choice[1], scope) : null;
  } else value = reader.value(fill(block.selector ?? "", scope), block);
  return value === null ? null : applyFilters(value, block.filters, scope);
}

function readRows(file: SiteFile, path: Path, text: string, scope: Scope): Reader[] {
  if (path.noResults !== undefined && (path.noResults ? text.includes(path.noResults) : text.trim() === "")) return [];
  const query = fill(file.rows.selector, scope);
  if (path.response === "json") {
    let root: unknown;
    try { root = JSON.parse(text); } catch { throw new IndexerError("parse_error", "the site did not send the answer that the site file describes"); }
    if (file.rows.count) {
      const count = readValue(jsonReader(root, root), file.rows.count, scope);
      if (count !== null && Number(count) < 1) return [];
    }
    const found = jsonAt(root, query);
    if (found === undefined || found === null) {
      if (file.rows.missingIsEmpty) return [];
      throw new IndexerError("parse_error", "the site did not send the answer that the site file describes");
    }
    return list(found).flatMap((row) => {
      if (file.rows.attribute === undefined) return [jsonReader(row, row)];
      const inner = jsonAt(row, file.rows.attribute);
      if (inner === undefined || inner === null) return [];
      return (file.rows.multiple ? list(inner) : [inner]).map((item) => jsonReader(item, row));
    }).slice(0, MAX_ROWS);
  }
  const $ = cheerio.load(applyFilters(text, file.pageFilters, scope), path.response === "xml" ? { xml: true } : {});
  const elements = $(query).toArray();
  const step = file.rows.after + 1;
  const readers: Reader[] = [];
  for (let at = 0; at < elements.length && readers.length < MAX_ROWS; at += step) {
    const row = $(elements[at]!);
    for (const next of elements.slice(at + 1, at + step)) row.append($(next).contents());
    readers.push(pageReader($, row));
  }
  return readers;
}

const infoHash = (value: string): string | null => /^(?:[a-f\d]{40}|[a-z2-7]{32})$/i.exec(value.trim())?.[0] ?? null;
const magnetOf = (hash: string, title: string): string => `magnet:?xt=urn:btih:${hash}&dn=${escapeText(title)}`;

/** Only a magnet link or a web address leaves this reader. */
function linkOf(value: string | undefined, base: string): string | null {
  if (!value) return null;
  if (/^magnet:\?/i.test(value)) return value.replace(/^magnet/i, "magnet");
  try {
    return webAddress(new URL(value, base).href);
  } catch {
    return null;
  }
}

/** At least one word of a short search, and two words of a longer one, are in the title. */
function matchesWords(title: string, search: string): boolean {
  const wanted = search.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1 && !["and", "the", "an", "of"].includes(word));
  const text = title.toLowerCase();
  return wanted.filter((word) => text.includes(word)).length >= Math.min(2, wanted.length);
}

function readRelease(target: SiteTarget, reader: Reader, scope: Scope, pageUrl: string): WireRelease | null {
  const { file } = target;
  const variables = new Map(scope);
  const result = new Map<string, string>();
  const categories: string[] = [];
  for (const field of file.fields) {
    let value = readValue(reader, field, variables);
    if (value === null || (value === "" && field.fallback !== undefined)) {
      if (field.fallback === undefined) continue;
      value = fill(field.fallback, variables);
    }
    if (field.append) value = (result.get(field.name) ?? "") + value;
    if (field.name === "category" || field.name === "categorydesc") categories.push(...value.split(",").map((part) => `${field.name} ${part.trim()}`));
    result.set(field.name, value);
    variables.set(`.Result.${field.name}`, value);
  }
  const title = (result.get("title") ?? "").replace(/\s+/g, " ").trim();
  const hash = infoHash(result.get("infohash") ?? "");
  const download = linkOf(result.get("download"), pageUrl);
  const magnet = [linkOf(result.get("magnet"), pageUrl), download].find((link) => link?.startsWith("magnet:"));
  const direct = file.download ? null : download;
  const downloadUrl = magnet ?? direct ?? (hash ? magnetOf(hash, title) : download);
  if (!title || !downloadUrl) return null;
  const infoUrl = linkOf(result.get("details") ?? result.get("comments"), pageUrl);
  const mapped = [...new Set(file.mappings.filter(({ id, description }) => categories.includes(`category ${id}`) || (description && categories.includes(`categorydesc ${description}`))).map(({ category }) => category))];
  const seeders = parseCount(result.get("seeders") ?? "");
  const leechers = parseCount(result.get("leechers") ?? "");
  const key = hash ?? /[?&]xt=urn:btih:([a-z\d]+)/i.exec(downloadUrl)?.[1];
  return {
    guid: key ? `btih:${key.toLowerCase()}` : downloadUrl,
    title: title.slice(0, 1_000),
    kind: "torrent",
    downloadUrl,
    ...(infoUrl && !infoUrl.startsWith("magnet:") ? { infoUrl } : {}),
    sizeBytes: parseSize(result.get("size") ?? ""),
    publishedAt: new Date(parseAnyDate(result.get("date") ?? "") ?? Date.now()).toISOString(),
    ...(seeders !== null ? { seeders } : {}),
    ...(leechers !== null ? { leechers } : {}),
    categories: mapped,
  };
}

function checkAnswer(answer: SiteAnswer): void {
  if (answer.status === 429) throw new IndexerError("rate_limited", "the site is rate limited");
  if (answer.status >= 400) throw new IndexerError("unavailable", `the site returned HTTP ${answer.status}`);
}

/** Search the site. A page that fails does not discard the results of the other pages. */
export async function searchSite(target: SiteTarget, query: SiteQuery, fetchPage: SiteFetch): Promise<{ releases: WireRelease[]; requests: number }> {
  const { file } = target;
  const scope = baseScope(target);
  const requests = searchRequests(target, query, scope);
  const decoder = new TextDecoder(file.encoding);
  const releases = new Map<string, WireRelease>();
  let failure: unknown;
  let answered = 0;
  for (const [index, { path, ...request }] of requests.entries()) {
    if (index > 0 && file.requestDelay > 0) await new Promise((done) => setTimeout(done, file.requestDelay * 1_000));
    try {
      const answer = await fetchPage(request);
      checkAnswer(answer);
      const readers = readRows(file, path, decoder.decode(answer.body), scope);
      const found = readers.map((reader) => readRelease(target, reader, scope, answer.url)).filter((release) => release !== null);
      if (readers.length > 0 && found.length === 0) throw new IndexerError("parse_error", "the site file does not match the pages of the site. Get a newer file");
      answered++;
      for (const release of found) if (!releases.has(release.guid)) releases.set(release.guid, release);
    } catch (error) {
      failure ??= error;
    }
  }
  if (answered === 0 && failure) throw failure;
  const wanted = new Set(query.categories.map(group));
  return {
    requests: requests.length,
    releases: [...releases.values()]
      // A site without a category search also answers with music and games.
      .filter(({ categories }) => wanted.size === 0 || categories.length === 0 || categories.some((id) => wanted.has(group(id)) || group(id) === 8))
      .filter(({ title }) => !file.rows.matchWords || matchesWords(title, query.query)),
  };
}

/** Find the magnet link or the torrent file of a release whose search result gives only a page. */
export async function resolveSiteDownload(target: SiteTarget, url: string, title: string, fetchPage: SiteFetch): Promise<string> {
  const { download, encoding } = target.file;
  if (!download || !/^https?:/i.test(url)) return url;
  const scope = baseScope(target);
  const page = new URL(url);
  for (const [name, value] of [["AbsoluteUri", page.href], ["AbsolutePath", page.pathname], ["Scheme", page.protocol.slice(0, -1)], ["Host", page.hostname], ["PathAndQuery", page.pathname + page.search], ["Query", page.search], ...[...page.searchParams].map(([key, item]) => [`Query.${key}`, item])]) {
    scope.set(`.DownloadUri.${name}`, value);
  }
  scope.set(".Result.title", title);
  const answer = await fetchPage({ url, headers: fillHeaders(download.headers, scope) });
  checkAnswer(answer);
  const $ = cheerio.load(new TextDecoder(encoding).decode(answer.body));
  const reader = pageReader($, $.root());
  if (download.hash) {
    const hash = infoHash(readValue(reader, download.hash, scope) ?? "");
    if (hash) return magnetOf(hash, (download.title && readValue(reader, download.title, scope)) || title);
  }
  for (const block of download.selectors) {
    const link = linkOf(readValue(reader, block, scope) ?? undefined, answer.url);
    if (link) return link;
  }
  throw new IndexerError("parse_error", "the page of this release has no download link");
}
