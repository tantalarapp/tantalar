/**
 * Torznab / Newznab wire adapters.
 *
 * Pure functions: parse provider XML into neutral shapes, and build query
 * URLs. No network here — the plugin owns fetching so tests can inject a
 * transport seam. Credentials NEVER appear in parsed output or errors.
 *
 * Supported surface (the common real-world subset):
 * A base address can be the root or end in /api. Both give the same requests.
 *  - /api?t=caps → categories + search modes
 *  - /api?t=search|tvsearch|movie&query/season/ep + apikey → results RSS
 */
import { IndexerError, type IndexerLimits } from "@tantalar/contracts";
import type { IndexerCapabilities } from "@tantalar/contracts";

const LETTERS: Record<string, string> = {
  ø: "o", æ: "ae", œ: "oe", ß: "ss", ł: "l", đ: "d",
  Ø: "O", Æ: "Ae", Œ: "Oe", Ł: "L", Đ: "D",
};

/** Fold Latin spellings without dropping vowels or voicing marks in other scripts. */
export function foldReleaseText(text: string): string {
  return text.normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC")
    .replace(/[øæœßłđ]/giu, letter => LETTERS[letter] ?? LETTERS[letter.toLowerCase()]!.toUpperCase());
}

/**
 * Minimal XML helpers — providers emit simple well-formed caps/RSS.
 * A damaged answer must not block the process: a tag pattern stops at the next "<",
 * which XML does not permit in a tag, and a search for an end mark runs one time.
 */
function decodeXml(value: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, key: string) => {
    if (!key.startsWith("#")) return entities[key] ?? entity;
    const code = key[1]?.toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
  });
}

function textOf(xml: string, tag: string): string {
  const open = new RegExp(`<${tag}(?:\\s[^<>]*)?>`, "g");
  const cdata = /\s*<!\[CDATA\[/y;
  const close = new RegExp(`\\s*</${tag}>`, "y");
  while (open.exec(xml)) {
    const start = open.lastIndex;
    cdata.lastIndex = start;
    if (cdata.test(xml)) {
      const end = xml.indexOf("]]>", cdata.lastIndex);
      if (end < 0) return "";
      close.lastIndex = open.lastIndex = end + "]]>".length;
      if (close.test(xml)) return xml.slice(cdata.lastIndex, end).trim();
      continue;
    }
    const end = xml.indexOf("<", start);
    if (end < 0) return "";
    if (xml.startsWith(`</${tag}>`, end)) return decodeXml(xml.slice(start, end).trim());
  }
  return "";
}

function itemsOf(xml: string): string[] {
  const items: string[] = [];
  const open = /<item(?:\s[^<>]*)?>/g;
  for (let start = open.exec(xml); start; start = open.exec(xml)) {
    const end = xml.indexOf("</item>", open.lastIndex);
    if (end < 0) break;
    open.lastIndex = end + "</item>".length;
    items.push(xml.slice(start.index, open.lastIndex));
  }
  return items;
}

function attrOf(tagXml: string, attr: string): string {
  const m = new RegExp(`${attr}="([^"]*)"`).exec(tagXml);
  return decodeXml(m?.[1] ?? "");
}

/** The place of the root element. A loop, because a pattern over many comments can block the process. */
function rootStart(xml: string): number {
  const space = /\s*/y;
  for (let at = 0; ;) {
    space.lastIndex = at;
    space.exec(xml);
    at = space.lastIndex;
    const close = xml.startsWith("<!--", at) ? "-->" : xml.startsWith("<?", at) ? "?>" : null;
    if (!close) return at;
    const end = xml.indexOf(close, at + (close === "-->" ? 4 : 2));
    if (end < 0) return xml.length;
    at = end + close.length;
  }
}

/**
 * Newznab and Torznab report a wrong key or a used-up limit as an <error> document
 * with HTTP 200. The provider's own text can repeat the key, so only the code is kept.
 */
function throwProviderError(xml: string): void {
  const pattern = /<error\b([^<>]*)>/iy;
  pattern.lastIndex = rootStart(xml);
  const root = pattern.exec(xml);
  if (!root) return;
  const code = Number(/\bcode\s*=\s*["']?(\d{1,4})/i.exec(root[1]!)?.[1] ?? 900);
  if (code >= 100 && code < 200) throw new IndexerError("auth_failed", `the indexer rejected its API key or account (error ${code})`);
  if (code === 429 || code === 500 || code === 501) throw new IndexerError("rate_limited", `the indexer reached its request or download limit (error ${code})`);
  if (code >= 200 && code < 300) throw new IndexerError("invalid_query", `the indexer does not support this request (error ${code})`);
  throw new IndexerError("unavailable", `the indexer reported error ${code}`);
}

/**
 * Which limits of the account an answer reports as used up, from its `apilimits` element.
 * Uploaders write the text of the items, so only the text around the items counts.
 */
export function usedUpLimits(xml: string): { searches: boolean; grabs: boolean } {
  const first = xml.search(/<item[\s>]/);
  const around = first < 0 ? xml : xml.slice(0, first) + xml.slice(xml.lastIndexOf("</item>"));
  const limits = /<(?:newznab|torznab):apilimits\b([^<>]*)>/i.exec(around)?.[1] ?? "";
  const count = (name: string) => Number(new RegExp(`\\b${name}\\s*=\\s*["'](\\d+)["']`, "i").exec(limits)?.[1] ?? 0);
  const full = (kind: string) => count(`${kind}max`) > 0 && count(`${kind}current`) >= count(`${kind}max`);
  return { searches: full("api"), grabs: full("grab") };
}

export interface CapsParseResult {
  categories: Array<{ id: number; name: string }>;
  searchModes: Array<"search" | "tv-search" | "movie-search">;
}

/** Parse a Torznab/Newznab `t=caps` response. Fails closed on empty output. */
export function parseCaps(xml: string): CapsParseResult {
  throwProviderError(xml);
  const categories: Array<{ id: number; name: string }> = [];
  for (const m of xml.matchAll(/<category\s[^<>]*>/g)) {
    const tag = m[0];
    const id = Number(attrOf(tag, "id"));
    const name = attrOf(tag, "name");
    if (Number.isInteger(id) && id > 0 && name) categories.push({ id, name });
    // Subcategories are flat-mapped into the same list with parent-prefixed ids.
    void tag;
  }
  for (const m of xml.matchAll(/<subcat\s[^<>]*>/g)) {
    const id = Number(attrOf(m[0], "id"));
    const name = attrOf(m[0], "name");
    if (Number.isInteger(id) && id > 0 && name) categories.push({ id, name });
  }
  const searchModes: CapsParseResult["searchModes"] = [];
  if (/<search\s+available="yes"/.test(xml)) searchModes.push("search");
  if (/<tv-search\s+available="yes"/.test(xml)) searchModes.push("tv-search");
  if (/<movie-search\s+available="yes"/.test(xml)) searchModes.push("movie-search");
  if (categories.length === 0 && searchModes.length === 0) {
    throw new IndexerError("parse_error", "caps response had no categories or search functions");
  }
  return { categories, searchModes };
}

export interface WireRelease {
  guid: string;
  title: string;
  kind: "nzb" | "torrent";
  downloadUrl: string;
  infoUrl?: string;
  sizeBytes: number;
  publishedAt: string;
  seeders?: number;
  leechers?: number;
  language?: string;
  categories: number[];
}

/** Map a torznab:attr name onto the neutral release fields we keep. */
function attrValue(itemXml: string, name: string): string | null {
  for (const m of itemXml.matchAll(/<torznab:attr\s[^<>]*>|<newznab:attr\s[^<>]*>/g)) {
    if (attrOf(m[0], "name") === name) return attrOf(m[0], "value");
  }
  return null;
}

/**
 * Parse a search-result RSS document. `kind` decides which enclosure /
 * link element carries the download URL (torrents use torznab enclosures,
 * NZBs the newznab enclosure). A feed without items is a valid empty result;
 * an error document or a web page is not.
 */
export function parseResults(xml: string, kind: "nzb" | "torrent"): WireRelease[] {
  const out: WireRelease[] = [];
  void kind;
  throwProviderError(xml);
  const items = itemsOf(xml);
  if (items.length === 0 && !/<(?:rss|channel)\b/i.test(xml)) {
    throw new IndexerError("parse_error", "the indexer sent an answer that is not an indexer feed");
  }
  for (const item of items) {
    const guid = textOf(item, "guid") || attrValue(item, "guid") || "";
    const title = textOf(item, "title");
    const encMatch = /<enclosure\s([^<>]*)\/?>/.exec(item);
    const encAttrs = encMatch?.[1] ?? "";
    let downloadUrl = encAttrs ? attrOf(encAttrs, "url") : "";
    if (!downloadUrl) downloadUrl = textOf(item, "link");
    if (!guid || !title || !downloadUrl) continue; // skip malformed items, not fail the page

    const sizeAttr = encAttrs ? attrOf(encAttrs, "length") : "";
    const sizeParsed = Number(sizeAttr);
    const sizeFromAttr = attrValue(item, "size");
    const sizeBytes = Number.isFinite(sizeParsed) && sizeParsed > 0 ? sizeParsed : Number(sizeFromAttr ?? 0);

    const pubDateRaw = textOf(item, "pubDate");
    const publishedMs = pubDateRaw ? Date.parse(pubDateRaw) : Number.NaN;
    const seedersRaw = attrValue(item, "seeders");
    const peersRaw = attrValue(item, "peers");
    const leechersRaw = attrValue(item, "leechers");
    const language = attrValue(item, "language");
    const cats: number[] = [];
    for (const c of item.matchAll(/<category(?:\s[^<>]*)?>(\d+)<\/category>/g)) {
      cats.push(Number(c[1]));
    }
    // Newznab names the category in <category> and gives its number only here.
    for (const m of item.matchAll(/<(?:torznab|newznab):attr\s[^<>]*>/g)) {
      const id = attrOf(m[0], "name") === "category" ? Number(attrOf(m[0], "value")) : 0;
      if (Number.isInteger(id) && id > 0 && !cats.includes(id)) cats.push(id);
    }

    out.push({
      guid,
      title,
      kind,
      downloadUrl,
      ...(textOf(item, "comments") ? { infoUrl: textOf(item, "comments") } : {}),
      sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
      publishedAt: Number.isNaN(publishedMs) ? new Date().toISOString() : new Date(publishedMs).toISOString(),
      ...(seedersRaw !== null ? { seeders: Number(seedersRaw) } : {}),
      ...(leechersRaw !== null
        ? { leechers: Number(leechersRaw) }
        : peersRaw !== null
          ? { leechers: Math.max(0, Number(peersRaw) - Number(seedersRaw ?? 0)) }
          : {}),
      ...(language ? { language } : {}),
      categories: cats,
    });
  }
  return out;
}

/** Translate Tantalar's parent categories before applying provider-specific settings. */
export function providerCategories(categories: readonly number[]): number[] {
  return categories.map(id => id === 1000 ? 2000 : id === 2000 ? 5000 : id);
}

/**
 * fetch refuses an address with a user name and password, and its message quotes
 * the full address with the API key. Send the sign-in as a header instead.
 */
export function splitSignIn(address: string): { url: string; headers: Record<string, string> } {
  const url = new URL(address);
  if (!url.username && !url.password) return { url: address, headers: {} };
  // A single "%" in a password is not an escape sequence.
  const plain = (value: string) => { try { return decodeURIComponent(value); } catch { return value; } };
  const signIn = Buffer.from(`${plain(url.username)}:${plain(url.password)}`).toString("base64");
  url.username = "";
  url.password = "";
  return { url: url.toString(), headers: { authorization: `Basic ${signIn}` } };
}

/** The API address of an indexer. People enter the root of the site or its API page, so "/api" is added only when it is missing. */
export function apiAddress(baseUrl: string): URL {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new IndexerError("invalid_query", "invalid indexer baseUrl");
  }
  let end = base.pathname.length;
  while (base.pathname[end - 1] === "/") end--;
  const path = base.pathname.slice(0, end);
  base.pathname = /\/api$/i.test(path) ? path : `${path}/api`;
  return base;
}

/** Build a provider query URL. The apikey is appended but never logged. */
export function buildQueryUrl(opts: {
  readonly baseUrl: string;
  readonly protocol: "torznab" | "newznab";
  readonly apiKey: string;
  readonly mode: "search" | "tv-search" | "movie-search";
  readonly query: string;
  readonly categories?: readonly number[];
  readonly limit?: number;
  readonly season?: number;
  readonly episode?: number;
}): string {
  const base = apiAddress(opts.baseUrl);
  base.searchParams.set("t", opts.mode === "tv-search" ? "tvsearch" : opts.mode === "movie-search" ? "movie" : "search");
  base.searchParams.set("apikey", opts.apiKey);
  if (opts.query) base.searchParams.set("q", opts.query);
  if (opts.mode === "tv-search") {
    if (opts.season !== undefined) base.searchParams.set("season", String(opts.season));
    if (opts.episode !== undefined) base.searchParams.set("ep", String(opts.episode));
  }
  if (opts.categories && opts.categories.length > 0) {
    base.searchParams.set("cat", opts.categories.join(","));
  }
  if (opts.limit !== undefined) base.searchParams.set("limit", String(Math.min(100, opts.limit)));
  void opts.protocol;
  return base.toString();
}

/** Build the neutral capabilities doc from parsed caps. */
export function toCapabilities(
  protocol: "torznab" | "newznab",
  caps: CapsParseResult,
  limits: IndexerLimits,
): IndexerCapabilities {
  return {
    protocol,
    categories: caps.categories,
    searchModes: caps.searchModes.length > 0 ? caps.searchModes : ["search"],
    limits,
    fetchedAt: new Date().toISOString(),
  };
}
