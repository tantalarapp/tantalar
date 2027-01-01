/**
 * App updates. The server reads one signed release file (see
 * apps/server/src/update-feed.ts), and Control → System → Updates shows this status.
 */

/** How this copy of Tantalar was installed. The launcher or the image sets TANTALAR_INSTALL. */
export const INSTALL_KINDS = ["docker", "unraid", "kubernetes", "mac", "windows", "linux", "source"] as const;
export type InstallKind = (typeof INSTALL_KINDS)[number];

/** The notes of one version. Plain text, one entry for each point. */
export interface ReleaseNotes {
  readonly version: string;
  readonly label: string;
  /** The short list: what a person notices first. */
  readonly changes: readonly string[];
  /** The full changelog, in groups. A version before this list existed has none. */
  readonly details?: readonly ReleaseNotesGroup[];
}

export interface ReleaseNotesGroup {
  readonly group: string;
  readonly changes: readonly string[];
}

export interface AvailableUpdate {
  readonly version: string;
  readonly label: string;
  /** ISO-8601. */
  readonly publishedAt: string;
  /** Each version after the installed one, newest first. A person can skip versions. */
  readonly notes: readonly ReleaseNotes[];
  readonly notesUrl: string;
  /** Null when "Update now" works here. Otherwise the reason, as a sentence for the person. */
  readonly installBlocked: string | null;
  /** A host service pins the image. A Compose pull alone cannot update it. */
  readonly dockerManaged?: boolean;
}

export const UPDATE_STAGES = ["verifying", "downloading", "backing_up", "installing", "restarting"] as const;
export type UpdateStage = (typeof UPDATE_STAGES)[number];

export type UpdateProgress =
  | {
      readonly state: "downloading";
      readonly version: string;
      readonly percent: number;
      readonly stage?: UpdateStage;
      readonly startedAt?: string;
      readonly detail?: string;
      /** Recent sanitized timestamped log lines for the live update console. */
      readonly log?: readonly string[];
    }
  | {
      /** The download is checked, or a host service runs the update steps. */
      readonly state: "installing";
      readonly version: string;
      readonly stage?: UpdateStage;
      readonly percent?: number;
      readonly startedAt?: string;
      readonly detail?: string;
      /** Recent sanitized timestamped log lines for the live update console. */
      readonly log?: readonly string[];
    };

/** How the last "Update now" ended. It stays until the next one starts. */
export interface UpdateResult {
  readonly version: string;
  readonly installed: boolean;
  /** Why the update did not install. The old version still runs. */
  readonly error: string | null;
  readonly at: string;
  /** Recent sanitized log lines captured during the last update attempt. */
  readonly log?: readonly string[];
}

export interface UpdateStatus {
  readonly current: { readonly version: string; readonly label: string; readonly channel: string };
  readonly install: InstallKind;
  readonly check: {
    /** The daily check. "Check now" works also when it is off. */
    readonly enabled: boolean;
    /** ISO-8601. The last check that worked. */
    readonly lastCheckedAt: string | null;
    /** Why the newest check failed. `available` then keeps the result of the last one that worked. */
    readonly error: string | null;
  };
  /** Null when the last check found nothing newer, or no check ran yet. */
  readonly available: AvailableUpdate | null;
  /** What a restart interrupts now. */
  readonly active: { readonly streams: number; readonly downloads: number };
  readonly progress: UpdateProgress | null;
  readonly lastResult: UpdateResult | null;
}

/** One version of the changelog. */
export interface ReleaseHistoryEntry extends ReleaseNotes {
  /** The day in the version number, as YYYY-MM-DD. Null when the number has none. */
  readonly day: string | null;
  readonly url: string;
}

/** One change of the program on this computer: a version that started for the first time, or an update that failed. */
export interface InstallHistoryEntry {
  /** ISO-8601. */
  readonly at: string;
  readonly version: string;
  readonly label: string;
  /** The version before it. Null when Tantalar does not know it. */
  readonly from: { readonly version: string; readonly label: string } | null;
  /** Null when the version was installed. Otherwise why the update failed. */
  readonly error: string | null;
}

export interface UpdateHistory {
  /** The installed version and the ones before it, newest first. Empty before the first check. */
  readonly releases: readonly ReleaseHistoryEntry[];
  /** Newest first. */
  readonly installs: readonly InstallHistoryEntry[];
}
