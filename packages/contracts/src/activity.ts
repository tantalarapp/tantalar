/**
 * Activity log taxonomy. The server groups and filters by these categories and
 * Control labels them, so both sides must classify an action in the same way.
 */

export const ACTIVITY_CATEGORIES = [
  "Access",
  "Plugins",
  "Acquisition",
  "Media",
  "Playback",
  "Automation",
  "System",
  "Other",
] as const;

export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

const CATEGORY_PREFIXES: ReadonlyArray<readonly [ActivityCategory, readonly string[]]> = [
  ["Access", ["user", "apikey", "auth"]],
  ["Plugins", ["plugin", "capability"]],
  ["Acquisition", ["acquisition", "queue", "download", "grab", "release", "indexer", "blacklist", "comparison", "tunnel", "client.dispatch"]],
  ["Media", ["library", "import", "media", "metadata", "movie", "series"]],
  ["Playback", ["playback", "transcode"]],
  ["Automation", ["scheduler", "webhook", "mcp"]],
  ["System", ["system", "server", "client.incident", "upgrade"]],
];

export function classifyActivity(action: string): ActivityCategory {
  const normalized = action.replace(/^dev\.tantalar\.event\./, "").toLowerCase();
  for (const [category, prefixes] of CATEGORY_PREFIXES) {
    if (prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}.`))) return category;
  }
  return "Other";
}

/** One stored audit entry or event. `id` carries the source, for example `event:<uuid>`. */
export interface ActivityEntry {
  readonly id: string;
  readonly category: ActivityCategory;
  readonly source: "Audit" | "Event";
  readonly occurredAt: string;
  readonly actor: string;
  readonly action: string;
  readonly target: string;
  readonly detail: Record<string, unknown>;
  readonly correlationId?: string;
  readonly causationId?: string;
}

/** Counts for every stored entry in [from, to). `to` is never later than the time of the count. Buckets start at `from` and repeat each `bucketMs`; the last one can be shorter. */
export interface ActivityTimeline {
  readonly from: string;
  readonly to: string;
  readonly bucketMs: number;
  readonly buckets: ReadonlyArray<{ readonly at: string; readonly category: ActivityCategory; readonly count: number }>;
}

export interface ActivityPage {
  readonly entries: readonly ActivityEntry[];
  readonly total: number;
  /** Send this back with later pages, so new entries do not move rows between pages. */
  readonly asOf: string;
}
