import { CONTROL_AREAS, childrenFor, type ControlArea, type ControlTab, type ControlChild } from "./ControlSurface";
import type { MatchingTarget } from "./control-routes";

export type ControlDestination = { name: "admin"; area: ControlArea; child?: ControlChild; tab?: ControlTab; matching?: MatchingTarget } | { name: "setup" };

const terms: Record<string, string> = {
  "media/managed": "files artwork posters edit monitor",
  "media/matching": "unmatched identify match files issues rename",
  "media/libraries": "library folders scan paths",
  "media/metadata": "tmdb provider language key",
  "acquisition/indexers": "providers newznab torznab torrent site file cardigann interactive automatic search categories account request grab limits new uploads pause",
  "acquisition/usenet": "nzb nntp news servers",
  "acquisition/vpn": "wireguard tunnel connection",
  "acquisition/downloads": "queue import history",
  wanted: "missing",
  rename: "preview naming scheme automatic daily",
  recycle: "cleanup trash deleted expired",
  runs: "history",
  "acquisition/quality": "resolution upgrades limits",
  "integrations/overview": "api keys tokens webhook",
  "system/appearance": "settings theme colour color dark light layout",
  "system/backups": "settings restore export configuration",
  "system/notifications": "settings alerts",
  "system/updates": "settings upgrade new version release notes changelog",
  "system/health": "settings diagnostics storage support bundle",
  jobs: "schedules",
  flows: "automation triggers",
  people: "users access accounts permissions password",
  extensions: "extensions",
  playback: "settings transcoding ffmpeg streams",
};

interface Page {
  id: string;
  label: string;
  section: string;
  destination: ControlDestination;
}

const pages: Page[] = [
  { id: "setup", label: "Setup", section: "Control", destination: { name: "setup" } },
  { id: "wanted", label: "Wanted", section: "Downloads", destination: { name: "admin", area: "acquisition", child: "downloads", tab: "wanted" } },
  { id: "rename", label: "Rename files", section: "Matching", destination: { name: "admin", area: "media", child: "matching", matching: { tab: "rename" } } },
  { id: "recycle", label: "Recycle bin", section: "Jobs", destination: { name: "admin", area: "jobs", tab: "recycle" } },
  { id: "runs", label: "Job runs", section: "Jobs", destination: { name: "admin", area: "jobs", tab: "runs" } },
];
for (const area of CONTROL_AREAS) {
  const children = childrenFor(area.value);
  if (!children.length) pages.push({ id: area.value, label: area.label, section: "Control", destination: { name: "admin", area: area.value } });
  for (const child of children) pages.push({
    id: `${area.value}/${child.value}`, label: child.label, section: area.label,
    destination: { name: "admin", area: area.value, child: child.value },
  });
}

/**
 * Settings that a page shows. `label` is the exact text on the page, so a
 * chosen result can move to the control. `terms` adds other words for it.
 */
export interface SettingEntry { readonly label: string; readonly terms?: string }
const SETTINGS: ReadonlyArray<{ section: string; destination: ControlDestination; items: readonly SettingEntry[] }> = [
  { section: "Playback", destination: { name: "admin", area: "playback" }, items: [
    { label: "Tantalar Media", terms: "frontend enable disable switch browsing" },
    { label: "Prefer direct play", terms: "original stream transcode" },
    { label: "Local bitrate ceiling (kbps)", terms: "limit maximum quality speed lan network" },
    { label: "Remote bitrate ceiling (kbps)", terms: "limit maximum quality speed internet network" },
    { label: "Maximum concurrent transcodes", terms: "simultaneous limit streams" },
    { label: "Hardware acceleration", terms: "gpu nvenc vaapi quick sync encoder" },
    { label: "Subtitle handling", terms: "subtitles captions" },
    { label: "Default audio language", terms: "track" },
    { label: "Default subtitle language", terms: "subtitles captions" },
    { label: "Idle session timeout (seconds)", terms: "stop inactive" },
    { label: "Transcode cache limit for each stream (GB)", terms: "disk storage size" },
  ] },
  { section: "VPN", destination: { name: "admin", area: "acquisition", child: "vpn" }, items: [
    { label: "WireGuard file", terms: "vpn profile conf tunnel replace upload" },
  ] },
  { section: "Torrents", destination: { name: "admin", area: "acquisition", child: "torrent" }, items: [
    { label: "Allow internet downloads", terms: "torrent dht pex trackers peers" },
    { label: "VPN protection", terms: "torrent vpn binding kill switch wireguard" },
    { label: "Download roots", terms: "torrent folder path directory" },
  ] },
  { section: "Usenet", destination: { name: "admin", area: "acquisition", child: "usenet" }, items: [
    { label: "News servers", terms: "usenet nntp host port username password connections" },
  ] },
  { section: "Downloads", destination: { name: "admin", area: "acquisition", child: "downloads", tab: "settings" }, items: [
    { label: "Speed limits", terms: "download bandwidth throttle maximum mbit provider usenet server torrent peers" },
    { label: "Simultaneous downloads", terms: "concurrent maximum limit" },
    { label: "Minimum free space", terms: "disk storage reserve" },
    { label: "Maximum download size", terms: "limit file" },
  ] },
  { section: "Quality management", destination: { name: "admin", area: "acquisition", child: "quality" }, items: [
    { label: "Upgrade until", terms: "allow upgrades cutoff profile resolution" },
    { label: "Proper / repack", terms: "prefer releases profile" },
  ] },
  { section: "Libraries", destination: { name: "admin", area: "media", child: "libraries" }, items: [
    { label: "Default libraries for new titles", terms: "destination movies series" },
    { label: "Read each copy back before the import finishes", terms: "copy verification strict checksum" },
  ] },
  { section: "Metadata", destination: { name: "admin", area: "media", child: "metadata" }, items: [
    { label: "Own TMDB key", terms: "api metadata provider" },
  ] },
  { section: "Rename files", destination: { name: "admin", area: "media", child: "matching", matching: { tab: "rename" } }, items: [
    { label: "Naming scheme", terms: "rename template" },
    { label: "Rename every day", terms: "daily automatic schedule" },
  ] },
  { section: "Configuration and backups", destination: { name: "admin", area: "system", child: "backups" }, items: [
    { label: "Enable automatic backups", terms: "schedule" },
    { label: "Schedule (UTC)", terms: "backup time daily" },
    { label: "Backup directory", terms: "folder path" },
    { label: "Automatic backups to retain", terms: "retention keep" },
  ] },
  { section: "Health", destination: { name: "admin", area: "system", child: "health" }, items: [
    { label: "Support bundle", terms: "download export diagnostics problem report bug help" },
  ] },
  { section: "Updates", destination: { name: "admin", area: "system", child: "updates" }, items: [
    { label: "Check for updates every day", terms: "automatic new version upgrade daily" },
    { label: "Release history", terms: "changelog release notes older versions what is new" },
    { label: "Install history", terms: "installed versions past updates failed update log" },
  ] },
  { section: "Appearance", destination: { name: "admin", area: "system", child: "appearance" }, items: [
    { label: "Comfortable density grids", terms: "compact rows spacing table" },
  ] },
  { section: "Notifications", destination: { name: "admin", area: "system", child: "notifications" }, items: [
    { label: "Show in-app notifications", terms: "alerts messages mute" },
    { label: "Minimum severity", terms: "notifications alerts level" },
    { label: "Display duration", terms: "notifications alerts seconds" },
    { label: "Operational events", terms: "notifications alerts" },
  ] },
  { section: "API and webhooks", destination: { name: "admin", area: "integrations", child: "overview" }, items: [
    { label: "API keys", terms: "token access scope" },
    { label: "Webhooks", terms: "url secret events" },
  ] },
  { section: "MCP", destination: { name: "admin", area: "integrations", child: "mcp" }, items: [
    { label: "Enable Streamable HTTP", terms: "mcp server port" },
  ] },
];
export const CONTROL_SETTINGS = SETTINGS.flatMap(({ section, destination, items }) => items.map(item => ({
  id: `setting:${section}:${item.label}`, label: item.label, section, destination, setting: item.label, terms: item.terms ?? "",
})));
const SETTING_LIMIT = 6;

const words = (value: string) => value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** The words to find. "settings" adds nothing to a longer query. */
function queryTokens(query: string) {
  const input = words(query);
  return query.length < 2 ? [] : input.length > 1 ? input.filter(word => word !== "settings" && word !== "setting") : input;
}

/** True when `a` and `b` differ by at most 1 edit (substitution, insertion, deletion or adjacent swap). */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 1) return false;
  let i = 0, j = 0;
  while (i < m && j < n && a[i] === b[j]) { i++; j++; }
  if (m === n) {
    if (i + 1 < m && a[i] === b[i + 1] && a[i + 1] === b[i]) return a.slice(i + 2) === b.slice(i + 2);
    return a.slice(i + 1) === b.slice(i + 1);
  }
  return m > n ? a.slice(i + 1) === b.slice(j) : a.slice(i) === b.slice(j + 1);
}

/**
 * Fallback typo match for Control pages and settings.
 * Handles 1-edit word typos (6+ letters when single-word so common 5-letter title words like
 * "flaws", "films" and "there" do not trigger pages) and missing/extra spaces ("web hooks", "directplay").
 */
function fuzzyTokensMatch(tokens: readonly string[], targetWords: readonly string[]): boolean {
  // Missing space in a compound query ("directplay" -> "direct play", "freespace" -> "free space").
  if (tokens.length === 1 && tokens[0]!.length >= 6) {
    const token = tokens[0]!;
    for (let i = 0; i + 1 < targetWords.length; i++) {
      const pair = `${targetWords[i]}${targetWords[i + 1]}`;
      if (pair.length >= 6 && withinOneEdit(token, pair)) return true;
    }
  }
  // Extra space splitting a single keyword ("web hooks" -> "webhooks", "back ups" -> "backups").
  if (tokens.length === 2) {
    const merged = `${tokens[0]}${tokens[1]}`;
    if (merged.length >= 6 && targetWords.some(word => word === merged || withinOneEdit(merged, word))) return true;
  }
  if (tokens.length === 1 && tokens[0]!.length < 6) return false;
  let editsUsed = 0;
  for (const token of tokens) {
    if (targetWords.some(word => word.startsWith(token))) continue;
    if (editsUsed >= 1 || token.length < 4) return false;
    if (!targetWords.some(word => withinOneEdit(token, word))) return false;
    editsUsed++;
  }
  return editsUsed > 0;
}

/** Settings on a page, by label first. A match in the other words ranks after a match in the label. */
export function matchingSettings(query: string) {
  const tokens = queryTokens(query);
  if (!tokens.length) return [];
  const found = (text: string) => { const list = words(text); return tokens.every(token => list.some(word => word.startsWith(token))); };
  const exact = CONTROL_SETTINGS.flatMap(({ terms: extra, ...entry }) => {
    const inLabel = found(entry.label);
    if (!inLabel && !found(`${entry.label} ${entry.section} ${extra}`)) return [];
    const rank = entry.label.toLowerCase() === query.toLowerCase() ? 0 : inLabel ? 1 : 2;
    return [{ ...entry, rank, fuzzy: false, type: "setting" as const }];
  }).sort((a, b) => a.rank - b.rank).slice(0, SETTING_LIMIT);
  if (exact.length) return exact;
  return CONTROL_SETTINGS.flatMap(({ terms: extra, ...entry }) => {
    const inLabel = fuzzyTokensMatch(tokens, words(entry.label));
    if (!inLabel && !fuzzyTokensMatch(tokens, words(`${entry.label} ${entry.section} ${extra}`))) return [];
    return [{ ...entry, rank: inLabel ? 1 : 2, fuzzy: true, type: "setting" as const }];
  }).sort((a, b) => a.rank - b.rank).slice(0, SETTING_LIMIT);
}

/**
 * Move to a setting after its page opens. Pages load their form later, so this
 * waits for the text for a short time. If the page does not show it, for
 * example because a module is off, the page itself stays the result.
 */
export function revealSetting(label: string, timeoutMs = 5_000): () => void {
  // A switch keeps its help text in the same label, after the name.
  const names = (node: HTMLElement) => [node.textContent, document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()?.textContent];
  const find = () => [...document.querySelectorAll<HTMLElement>("#main-content :is(label, h2, h3, h4, h5, dt, th)")]
    .find(node => names(node).some(text => text?.replace(/\s*\*$/, "").trim() === label));
  const show = () => {
    const text = find();
    if (!text) return false;
    // A page can keep its other tabs mounted and hidden.
    const tab = document.getElementById(text.closest('[role="tabpanel"]')?.getAttribute("aria-labelledby") ?? "");
    if (tab?.getAttribute("aria-selected") === "false") tab.click();
    // Hidden groups keep their fields mounted behind a Show button.
    for (let group = text.closest<HTMLElement>(".tantalar-disclosure__content[hidden]"); group; group = group.parentElement?.closest<HTMLElement>(".tantalar-disclosure__content[hidden]") ?? null) {
      document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(group.id)}"]`)?.click();
    }
    window.requestAnimationFrame(() => {
      const control = text instanceof HTMLLabelElement ? text.control as HTMLElement | null : null;
      const target = control && !(control as HTMLInputElement).disabled ? control : text;
      if (target === text) text.tabIndex = -1;
      text.scrollIntoView?.({ block: "center" });
      target.focus({ preventScroll: true });
      text.dataset.settingFound = "true";
      target.addEventListener("blur", () => { delete text.dataset.settingFound; }, { once: true });
    });
    return true;
  };
  const stop = () => { observer.disconnect(); window.clearTimeout(timer); };
  const observer = new MutationObserver(() => { if (show()) stop(); });
  const timer = window.setTimeout(stop, timeoutMs);
  // The previous page can hold the same text until the new one renders.
  window.requestAnimationFrame(() => { if (show()) stop(); else observer.observe(document.body, { childList: true, subtree: true }); });
  return stop;
}

export function matchingPages(query: string) {
  const tokens = queryTokens(query);
  if (!tokens.length) return [];
  const exact = pages.flatMap(page => {
    const label = page.label.toLowerCase();
    const keywords = words(`${label} ${page.section} ${terms[page.id] ?? ""}`);
    if (!tokens.every(token => keywords.some(word => word.startsWith(token)))) return [];
    const rank = label === query.toLowerCase() ? 0 : label.startsWith(query.toLowerCase()) ? 1 : 2;
    return [{ ...page, rank, fuzzy: false, type: "page" as const }];
  }).sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
  if (exact.length) return exact;
  return pages.flatMap(page => {
    const label = page.label.toLowerCase();
    const inLabel = fuzzyTokensMatch(tokens, words(label));
    if (!inLabel && !fuzzyTokensMatch(tokens, words(`${label} ${page.section} ${terms[page.id] ?? ""}`))) return [];
    return [{ ...page, rank: inLabel ? 1 : 2, fuzzy: true, type: "page" as const }];
  }).sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
}
