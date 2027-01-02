import type { ManagedMediaItem } from "../api";

export const CONTROL_AREA_VALUES = [
  "overview",
  "media",
  "acquisition",
  "jobs",
  "flows",
  "integrations",
  "extensions",
  "people",
  "playback",
  "audit",
  "system",
] as const;

export type ControlArea = (typeof CONTROL_AREA_VALUES)[number];

export const CONTROL_CHILDREN = {
  media: [
    { value: "discover", label: "Discover" },
    { value: "managed", label: "Managed titles" },
    { value: "matching", label: "Matching" },
    { value: "libraries", label: "Libraries" },
    { value: "metadata", label: "Metadata" },
  ],
  acquisition: [
    { value: "indexers", label: "Indexers" },
    { value: "usenet", label: "Usenet" },
    { value: "torrent", label: "Torrents" },
    { value: "vpn", label: "VPN" },
    { value: "downloads", label: "Downloads" },
    { value: "lists", label: "Film lists" },
    { value: "quality", label: "Quality management" },
    { value: "versions", label: "Version profiles" },
  ],
  integrations: [
    { value: "overview", label: "API and webhooks" },
    { value: "mcp", label: "MCP" },
  ],
  audit: [
    { value: "log", label: "Audit log" },
    { value: "trace", label: "Trace" },
    { value: "mcp", label: "MCP calls" },
  ],
  system: [
    { value: "health", label: "Health" },
    { value: "updates", label: "Updates" },
    { value: "backups", label: "Configuration and backups" },
    { value: "appearance", label: "Appearance" },
    { value: "jellyfin", label: "Jellyfin clients" },
    { value: "emby", label: "Emby clients" },
    { value: "notifications", label: "Notifications" },
  ],
} as const;

export type ControlTab = "history" | "wanted" | "settings" | "runs" | "recycle" | "issues" | "rename";

/** Tabs of the Matching page. Files is the default and has no `tab` in the address. */
export type MatchingTab = "files" | "issues" | "rename";
export function isMatchingTab(value: unknown): value is MatchingTab {
  return value === "files" || value === "issues" || value === "rename";
}

/**
 * Files shown on Matching → Files. Unmatched is the default queue and has no
 * `match` in the address; `unmatched` stays valid for older links.
 */
export type MatchingView = "unmatched" | "all" | "matched";
export function isMatchingView(value: unknown): value is MatchingView {
  return value === "unmatched" || value === "all" || value === "matched";
}

/**
 * What the Matching page opens with: a tab, the files that Files shows, the
 * match pane of one file, or the library that Rename starts with.
 */
export interface MatchingTarget {
  readonly tab?: MatchingTab;
  readonly match?: MatchingView;
  readonly fileId?: string;
  readonly libraryId?: string;
}

/** Deep link to the Matching page, for example `#/admin/media/matching?match=unmatched`. */
export function matchingHref(target: MatchingTarget = {}): string {
  const params = new URLSearchParams();
  if (target.tab && target.tab !== "files") params.set("tab", target.tab);
  if (target.match) params.set("match", target.match);
  if (target.fileId) params.set("file", target.fileId);
  if (target.libraryId) params.set("libraryId", target.libraryId);
  const query = params.toString();
  return `#/admin/media/matching${query ? `?${query}` : ""}`;
}

/** Deep link to one open issue on the page that lists it. */
export function issueHref(area: ControlArea, child: ControlChild | undefined, issue: string): string {
  return `#/admin/${area}${child ? `/${child}` : ""}?${new URLSearchParams({ issue })}`;
}

/** One download, scheduled job or job run that a page opens at. */
export interface ControlRecord {
  readonly kind: "download" | "job" | "run";
  readonly id: string;
}

/** Deep link to one record on Downloads or Jobs. */
export function recordHref({ kind, id }: ControlRecord): string {
  if (kind === "download") return `#/admin/acquisition/downloads?${new URLSearchParams({ download: id })}`;
  if (kind === "run") return `#/admin/jobs?${new URLSearchParams({ tab: "runs", run: id })}`;
  return `#/admin/jobs?${new URLSearchParams({ job: id })}`;
}

/** The record that an address names, when its page can show that kind. */
export function recordFrom(area: ControlArea, child: ControlChild | undefined, params: URLSearchParams): ControlRecord | null {
  const kinds = area === "jobs" ? ["run", "job"] as const : area === "acquisition" && child === "downloads" ? ["download"] as const : [];
  for (const kind of kinds) {
    const id = params.get(kind);
    if (id) return { kind, id };
  }
  return null;
}

export type ControlChild =
  (typeof CONTROL_CHILDREN)[keyof typeof CONTROL_CHILDREN][number]["value"];

type ControlChildItem = { readonly value: ControlChild; readonly label: string };

export function isControlArea(value: string | undefined): value is ControlArea {
  return value !== undefined && (CONTROL_AREA_VALUES as readonly string[]).includes(value);
}

export function childrenFor(area: ControlArea): readonly ControlChildItem[] {
  if (area === "media" || area === "acquisition" || area === "integrations" || area === "audit" || area === "system") {
    return CONTROL_CHILDREN[area] as readonly ControlChildItem[];
  }
  return [];
}

export function defaultControlChild(area: ControlArea): ControlChild | undefined {
  return childrenFor(area)[0]?.value;
}

export function isControlChild(area: ControlArea, value: string | undefined): value is ControlChild {
  return value !== undefined && childrenFor(area).some((item) => item.value === value);
}

export type ManageSection = "details" | "artwork" | "monitoring" | "files" | "episodes" | "history";
export interface ManagedTitleTarget {
  readonly kind: ManagedMediaItem["kind"];
  readonly id: string;
  readonly section?: ManageSection;
}

export function isManageSection(value: unknown): value is ManageSection {
  return value === "details" || value === "artwork" || value === "monitoring" || value === "files" || value === "episodes" || value === "history";
}

/** Deep link to the management page of one managed title. */
export function managedTitleHref(kind: ManagedMediaItem["kind"], id: string, section?: ManageSection): string {
  return `#/admin/media/managed/${kind}/${encodeURIComponent(id)}${section ? `?section=${section}` : ""}`;
}

export function releasesHref(kind: ManagedMediaItem["kind"], id: string, episodeKey?: string, versionId?: string): string {
  return `#/admin/media/releases/${kind}/${encodeURIComponent(id)}${episodeKey ? `/${episodeKey}` : ""}${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`;
}
