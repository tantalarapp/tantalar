/**
 * Display-safe summary of a WireGuard profile.
 *
 * The browser and the server use the same strict allowlist. A value reaches
 * the output only after it passes the validator for its field, so the output
 * can never contain key material, comments, unknown settings or raw lines.
 * Key fields report only whether a valid key is present. Issues use fixed
 * codes and allowlisted field names, never text from the file.
 */

export const WIREGUARD_PREVIEW_MAX_BYTES = 65_536;
const MAX_LIST = 16;

export type WireguardPreviewField =
  | "PrivateKey" | "Address" | "DNS" | "MTU"
  | "PublicKey" | "PresharedKey" | "Endpoint" | "AllowedIPs" | "PersistentKeepalive";

export type WireguardPreviewIssue =
  | { readonly code: "too-large" | "not-text" | "interface-count" | "peer-count" | "unsupported-setting" | "malformed-line" | "split-tunnel" | "no-ipv4-address" | "ipv6-dns" | "section-order" }
  | { readonly code: "invalid-value" | "duplicate-setting" | "missing-required"; readonly field: WireguardPreviewField };

export interface WireguardProfilePreview {
  readonly endpoint: { readonly host: string; readonly port: number } | null;
  readonly addresses: readonly string[];
  readonly dns: readonly string[];
  readonly allowedIps: readonly string[];
  readonly mtu: number | null;
  readonly persistentKeepalive: number | null;
  readonly privateKey: boolean;
  readonly publicKey: boolean;
  readonly presharedKey: boolean;
  readonly peers: number;
  /** Comments, unsupported settings and invalid lines. Only the count is kept. */
  readonly hiddenLines: number;
  readonly issues: readonly WireguardPreviewIssue[];
}

const SECTION_FIELDS: Readonly<Record<string, readonly WireguardPreviewField[]>> = {
  "[Interface]": ["PrivateKey", "Address", "DNS", "MTU"],
  "[Peer]": ["PublicKey", "PresharedKey", "Endpoint", "AllowedIPs", "PersistentKeepalive"],
};
const REQUIRED: readonly WireguardPreviewField[] = ["PrivateKey", "Address", "DNS", "PublicKey", "Endpoint", "AllowedIPs"];
const WG_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function isIPv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isIPv6(value: string): boolean {
  if (!/^[0-9A-Fa-f:]{2,39}$/.test(value)) return false;
  const halves = value.split("::");
  if (halves.length > 2) return false;
  const groups = (half: string) => (half === "" ? [] : half.split(":"));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if ([...head, ...tail].some(group => !/^[0-9A-Fa-f]{1,4}$/.test(group))) return false;
  const count = head.length + tail.length;
  return halves.length === 2 ? count <= 7 : count === 8;
}

/** "::0/0" and "0:0:0:0:0:0:0:0/0" are the same route as "::/0". All other text stays as it is. */
export function normalizeWireguardRoute(route: string): string {
  const [ip, prefix, extra] = route.split("/");
  return extra === undefined && prefix === "0" && /^[0:]+$/.test(ip!) && isIPv6(ip!) ? "::/0" : route;
}

const isIP = (value: string) => isIPv4(value) || isIPv6(value);

function cidr(value: string): string | null {
  const [ip, prefix, extra] = value.split("/");
  if (extra !== undefined || !ip || prefix === undefined || !/^(?:0|[1-9]\d{0,2})$/.test(prefix)) return null;
  const max = isIPv4(ip) ? 32 : isIPv6(ip) ? 128 : -1;
  return max >= 0 && Number(prefix) <= max ? `${ip}/${Number(prefix)}` : null;
}

function integer(value: string, min: number, max: number): number | null {
  if (!/^\d{1,5}$/.test(value)) return null;
  const number = Number(value);
  return number >= min && number <= max ? number : null;
}

function list(value: string, item: (entry: string) => string | null): string[] | null {
  const entries = value.split(",").map(entry => entry.trim());
  if (entries.length > MAX_LIST || entries.some(entry => !entry)) return null;
  const valid = entries.map(item);
  return valid.every((entry): entry is string => entry !== null) ? valid : null;
}

function endpoint(value: string): { host: string; port: number } | null {
  const match = /^(?:\[([0-9A-Fa-f:]+)\]|([^\[\]:]+)):(\d{1,5})$/.exec(value);
  if (!match) return null;
  const host = match[1] ?? match[2]!;
  const port = integer(match[3]!, 1, 65_535);
  if (port === null) return null;
  if (match[1] !== undefined ? !isIPv6(host) : !(isIPv4(host) || HOSTNAME.test(host))) return null;
  return { host, port };
}

/** Builds a display-safe summary. It never throws and never copies text that fails validation. */
export function previewWireguardProfile(text: unknown): WireguardProfilePreview {
  const issues: WireguardPreviewIssue[] = [];
  const preview = {
    endpoint: null as WireguardProfilePreview["endpoint"],
    addresses: [] as string[], dns: [] as string[], allowedIps: [] as string[],
    mtu: null as number | null, persistentKeepalive: null as number | null,
    privateKey: false, publicKey: false, presharedKey: false,
    peers: 0, hiddenLines: 0, issues,
  };
  if (typeof text !== "string") { issues.push({ code: "not-text" }); return preview; }
  if (text.length > WIREGUARD_PREVIEW_MAX_BYTES) { issues.push({ code: "too-large" }); return preview; }
  // Control characters other than tab and line breaks mean a binary or hostile file.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) { issues.push({ code: "not-text" }); return preview; }

  const seen = new Set<WireguardPreviewField>();
  const flag = (issue: WireguardPreviewIssue) => {
    if (!issues.some(item => item.code === issue.code && ("field" in item ? item.field : undefined) === ("field" in issue ? issue.field : undefined))) issues.push(issue);
  };
  let section = "";
  let interfaces = 0;
  if (/\r(?!\n)/.test(text)) flag({ code: "malformed-line" });
  for (const raw of text.split(/\r?\n|\r/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) { preview.hiddenLines++; continue; }
    if (line.startsWith("[")) {
      section = Object.hasOwn(SECTION_FIELDS, line) ? line : "";
      if (line === "[Interface]") interfaces++;
      else if (line === "[Peer]") {
        if (!interfaces) flag({ code: "section-order" });
        preview.peers++;
      }
      else { preview.hiddenLines++; flag({ code: "unsupported-setting" }); }
      continue;
    }
    const equal = line.indexOf("=");
    if (equal <= 0) { preview.hiddenLines++; flag({ code: "malformed-line" }); continue; }
    const name = line.slice(0, equal).trim();
    const value = line.slice(equal + 1).trim();
    const field = (SECTION_FIELDS[section] ?? []).find(candidate => candidate === name);
    if (!field) { preview.hiddenLines++; flag({ code: "unsupported-setting" }); continue; }
    if (seen.has(field)) { preview.hiddenLines++; flag({ code: "duplicate-setting", field }); continue; }
    seen.add(field);
    let valid = true;
    switch (field) {
      case "PrivateKey": valid = preview.privateKey = WG_KEY.test(value); break;
      case "PublicKey": valid = preview.publicKey = WG_KEY.test(value); break;
      case "PresharedKey": valid = preview.presharedKey = WG_KEY.test(value); break;
      case "Address": { const items = list(value, cidr); valid = items !== null; if (items) preview.addresses = items; break; }
      case "AllowedIPs": { const items = list(value, cidr); valid = items !== null; if (items) preview.allowedIps = items.map(normalizeWireguardRoute); break; }
      case "DNS": { const items = list(value, entry => (isIP(entry) ? entry : null)); valid = items !== null; if (items) preview.dns = items; break; }
      case "MTU": preview.mtu = integer(value, 576, 9_200); valid = preview.mtu !== null; break;
      case "PersistentKeepalive": preview.persistentKeepalive = integer(value, 0, 65_535); valid = preview.persistentKeepalive !== null; break;
      case "Endpoint": preview.endpoint = endpoint(value); valid = preview.endpoint !== null; break;
    }
    if (!valid) { preview.hiddenLines++; flag({ code: "invalid-value", field }); }
  }
  if (interfaces !== 1) flag({ code: "interface-count" });
  if (preview.peers !== 1) flag({ code: "peer-count" });
  for (const field of REQUIRED) if (!seen.has(field)) flag({ code: "missing-required", field });
  // The same route and address rules that the server enforces when it connects.
  if (preview.allowedIps.length && (!preview.allowedIps.includes("0.0.0.0/0") || preview.allowedIps.some(route => route !== "0.0.0.0/0" && route !== "::/0"))) flag({ code: "split-tunnel" });
  if (preview.addresses.length && !preview.addresses.some(address => isIPv4(address.split("/")[0]!))) flag({ code: "no-ipv4-address" });
  if (preview.dns.some(isIPv6) && (!preview.allowedIps.includes("::/0") || !preview.addresses.some(address => isIPv6(address.split("/")[0]!)))) {
    flag({ code: "ipv6-dns" });
  }
  return preview;
}
