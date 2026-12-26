/**
 * Jellyfin / Emby client authorization parsing.
 *
 * Pure: no I/O. Accepts raw request headers and query parameters and returns
 * the device token (if any) plus the client metadata Jellyfin clients send in
 * the `Authorization: MediaBrowser ...` header family.
 *
 * Token priority (first valid value wins):
 *   1. `Authorization: MediaBrowser|Emby ... Token=...`
 *   2. `X-Emby-Authorization: ... Token=...`
 *   3. `X-Emby-Token`
 *   4. `X-MediaBrowser-Token`
 *   5. query `api_key` / `ApiKey` (case-insensitive)
 *   6. query `X-Emby-Token` (Emby listener only)
 *
 * Emby apps also send each value on its own, as `X-Emby-Client`,
 * `X-Emby-Device-Id` and so on, in the headers or in the query.
 */

export const MAX_HEADER_LENGTH = 4096;
export const MAX_TOKEN_LENGTH = 512;
export const MAX_FIELD_LENGTH = 256;

export type HeaderBag = Record<string, string | string[] | undefined>;
export type QueryBag = Record<string, unknown> | undefined | null;

export type TokenSource =
  | "authorization"
  | "x-emby-authorization"
  | "x-emby-token"
  | "x-mediabrowser-token"
  | "query";

export interface JellyfinAuthInfo {
  token: string | null;
  tokenSource: TokenSource | null;
  client: string | null;
  device: string | null;
  deviceId: string | null;
  version: string | null;
}

// C0 controls, DEL and C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Metadata field: strip control characters, trim, bound length; empty → null. */
function cleanField(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const out = value.replace(CONTROL_CHARS, "").trim().slice(0, MAX_FIELD_LENGTH).trim();
  return out.length === 0 ? null : out;
}

/**
 * Token: never truncated or repaired. Empty, oversize, or values containing
 * whitespace or control characters are invalid (→ null).
 */
function cleanToken(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const out = value.trim();
  if (out.length === 0 || out.length > MAX_TOKEN_LENGTH) return null;
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(out)) return null;
  return out;
}

function headerValue(headers: HeaderBag, name: string): string | null {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== name) continue;
    const raw = headers[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string" || value.length > MAX_HEADER_LENGTH) return null;
    return value;
  }
  return null;
}

function queryValue(query: QueryBag, names: ReadonlySet<string>): string | null {
  if (!query || typeof query !== "object") return null;
  for (const key of Object.keys(query)) {
    if (!names.has(key.toLowerCase())) continue;
    const raw = (query as Record<string, unknown>)[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === "string" && value.length <= MAX_HEADER_LENGTH) return value;
  }
  return null;
}

/**
 * Parse the parameter list of a MediaBrowser-style header into a map with
 * lower-cased keys. Handles `Key="quoted, value"`, backslash escapes inside
 * quotes, unquoted values, and comma or whitespace separators. The first
 * occurrence of a key wins. An unterminated quote ends parsing.
 */
export function parseAuthorizationParams(input: string): Map<string, string> {
  const params = new Map<string, string>();
  if (input.length > MAX_HEADER_LENGTH) return params;
  const n = input.length;
  const isWs = (c: string) => c === " " || c === "\t";
  const isSep = (c: string) => c === "," || isWs(c);
  let i = 0;
  while (i < n) {
    while (i < n && isSep(input[i]!)) i++;
    const keyStart = i;
    while (i < n && input[i] !== "=" && !isSep(input[i]!)) i++;
    const key = input.slice(keyStart, i).toLowerCase();
    while (i < n && isWs(input[i]!)) i++;
    if (i >= n || input[i] !== "=") continue; // bare word without a value
    i++; // '='
    while (i < n && isWs(input[i]!)) i++;
    let value = "";
    if (input[i] === '"') {
      i++;
      let closed = false;
      while (i < n) {
        const c = input[i]!;
        if (c === "\\" && i + 1 < n) {
          value += input[i + 1];
          i += 2;
        } else if (c === '"') {
          closed = true;
          i++;
          break;
        } else {
          value += c;
          i++;
        }
      }
      if (!closed) break;
    } else {
      const valueStart = i;
      while (i < n && !isSep(input[i]!)) i++;
      value = input.slice(valueStart, i);
    }
    if (key.length > 0 && !params.has(key)) params.set(key, value);
  }
  return params;
}

const SCHEME = /^\s*(?:mediabrowser|emby)(?=\s|$)/i;

/**
 * Parameters of a MediaBrowser/Emby header. `Authorization` must carry the
 * scheme (so `Bearer`/`Basic` values are ignored); `X-Emby-Authorization`
 * may omit it.
 */
function schemeParams(value: string | null, requireScheme: boolean): Map<string, string> | null {
  if (value === null) return null;
  const match = SCHEME.exec(value);
  if (match) return parseAuthorizationParams(value.slice(match[0].length));
  return requireScheme ? null : parseAuthorizationParams(value);
}

const QUERY_TOKEN_NAMES: ReadonlySet<string> = new Set(["api_key", "apikey"]);
const EMBY_QUERY_TOKEN: ReadonlySet<string> = new Set(["x-emby-token"]);

export function parseJellyfinAuth(headers: HeaderBag, query?: QueryBag, emby = false): JellyfinAuthInfo {
  const authParams = schemeParams(headerValue(headers, "authorization"), true);
  const embyParams = schemeParams(headerValue(headers, "x-emby-authorization"), false);

  const candidates: Array<[TokenSource, string | null | undefined]> = [
    ["authorization", authParams?.get("token")],
    ["x-emby-authorization", embyParams?.get("token")],
    ["x-emby-token", headerValue(headers, "x-emby-token")],
    ["x-mediabrowser-token", headerValue(headers, "x-mediabrowser-token")],
    ["query", queryValue(query, QUERY_TOKEN_NAMES)],
    ["query", emby ? queryValue(query, EMBY_QUERY_TOKEN) : null],
  ];
  let token: string | null = null;
  let tokenSource: TokenSource | null = null;
  for (const [source, raw] of candidates) {
    const cleaned = cleanToken(raw);
    if (cleaned !== null) {
      token = cleaned;
      tokenSource = source;
      break;
    }
  }

  const single = (name: string) => cleanField(headerValue(headers, name)) ?? cleanField(queryValue(query, new Set([name])));
  const field = (key: string, embyName: string): string | null =>
    cleanField(authParams?.get(key)) ?? cleanField(embyParams?.get(key)) ?? (emby ? single(embyName) : null);

  return {
    token,
    tokenSource,
    client: field("client", "x-emby-client"),
    device: field("device", "x-emby-device-name"),
    deviceId: field("deviceid", "x-emby-device-id"),
    version: field("version", "x-emby-client-version"),
  };
}
