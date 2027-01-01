/** The history of one managed title, read from records that Tantalar already keeps. */

export type TitleHistoryType =
  | "added" | "added-again" | "removed"
  | "settings" | "monitoring" | "metadata" | "artwork" | "tags"
  | "download-started" | "download-failed" | "download-removed" | "release-allowed"
  | "file-found" | "file-imported" | "file-matched" | "file-moved" | "file-renamed" | "file-recycled" | "import-failed";

export const TITLE_SETTINGS = [
  "title", "year", "overview", "artworkUrl", "monitored", "monitorMode", "searchSpecials", "qualityProfile", "videoCodecOverride",
  "languages", "minimumAvailability", "destinationLibraryId", "wantedVersionProfileIds",
] as const;
export type TitleSetting = (typeof TITLE_SETTINGS)[number];

/** One changed setting. A long text has no values, and an empty value is null. */
export interface TitleSettingChange {
  readonly field: TitleSetting;
  readonly from?: string | null;
  readonly to?: string | null;
}

/** How a title came to be managed. Without a value, no record tells. */
export type TitleSource = "person" | "film-list" | "library-scan";

export interface TitleHistoryEntry {
  readonly id: string;
  readonly type: TitleHistoryType;
  /** The time of the record, or of the newest one when `count` is more than 1. */
  readonly at: string;
  /** The time of the oldest record of a group. */
  readonly from?: string;
  readonly count: number;
  /** The person or API key that did it. */
  readonly by?: string;
  readonly source?: TitleSource;
  readonly listName?: string;
  readonly episodes?: readonly string[];
  /** The release name of a download. */
  readonly release?: string;
  readonly mode?: "automatic" | "interactive";
  readonly quality?: string;
  readonly previousQuality?: string;
  readonly library?: string;
  /** A file that took the place of an earlier one. */
  readonly upgraded?: true;
  readonly version?: string;
  /** Absent for a save from before the values were recorded. */
  readonly changes?: readonly TitleSettingChange[];
  readonly tags?: readonly string[];
  readonly artwork?: { readonly variant: "poster" | "backdrop"; readonly custom: boolean };
  readonly monitored?: boolean;
  readonly reason?: string;
}

export interface TitleHistory {
  /** The record of the last time that the title was added. Null when there is none. */
  readonly added: TitleHistoryEntry | null;
  /** Everything else, newest first. */
  readonly entries: readonly TitleHistoryEntry[];
  readonly total: number;
  /** The time of the oldest record of this title. */
  readonly oldestAt: string | null;
}
