import { Type } from "@sinclair/typebox";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { preferencesText } from "./ui-preferences.js";

/**
 * Open issues behind the Control navigation counts, and the per-user
 * acknowledgements stored in the ui-preferences document under
 * `issueAcknowledgements`.
 *
 * An issue ID names one occurrence, never a job or a download: a later failure
 * of the same job has another ID, so it always counts again. An acknowledgement
 * only leaves the count. The issue, its run and its download do not change.
 */
export interface OpenIssue {
  /** One occurrence. A new failure of the same source gives a new ID. */
  id: string;
  kind: "failed" | "warning";
  /** What failed: the job name or the download title. */
  source: string;
  scope?: string;
  /** Short state in words, for example "Interrupted". */
  status: string;
  detail: string;
  reasons?: string[];
  occurredAt: string;
  acknowledged: boolean;
  /** Set for a job run. */
  runId?: string;
  /** Set for a library scan, which also shows on Libraries. */
  libraryId?: string;
  /** Set for a download. */
  downloadId?: string;
  /** True when the same retry as on the source page can run now. */
  retryable: boolean;
}

export const ISSUE_ACKNOWLEDGEMENTS_KEY = "issueAcknowledgements";
/** The oldest leave first. An open issue whose acknowledgement left counts again, which is the safe direction. */
export const MAX_ACKNOWLEDGED_ISSUES = 500;
/** Listed for each page. Libraries shows only the scans, so scans have their own limit. Issues that are not acknowledged come first, so the rest follow as these are handled. */
export const MAX_LISTED_ISSUES = 50;

export const IssueAcknowledgementsSchema = Type.Object({
  ids: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: MAX_ACKNOWLEDGED_ISSUES }),
}, { additionalProperties: false });

export function readIssueAcknowledgements(value: unknown): string[] {
  const ids = value && typeof value === "object" ? (value as { ids?: unknown }).ids : undefined;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.length > 0).slice(-MAX_ACKNOWLEDGED_ISSUES) : [];
}

/** A save adds to the stored IDs, so a tab with an older list drops nothing. */
export function mergeIssueAcknowledgements(current: unknown, incoming: unknown): { ids: string[] } {
  const added = [...new Set(readIssueAcknowledgements(incoming))];
  const kept = readIssueAcknowledgements(current).filter(id => !added.includes(id));
  return { ids: [...kept, ...added].slice(-MAX_ACKNOWLEDGED_ISSUES) };
}

/** A missing or unreadable document acknowledges nothing. */
export async function acknowledgedIssues(db: Kysely<Db>, userId: string): Promise<ReadonlySet<string>> {
  const row = await db.selectFrom("ui_preferences").select(preferencesText).where("userId", "=", userId).executeTakeFirst();
  try {
    return new Set(readIssueAcknowledgements(row ? (JSON.parse(row.preferences) as Record<string, unknown>)[ISSUE_ACKNOWLEDGEMENTS_KEY] : undefined));
  } catch {
    return new Set();
  }
}

/** Not acknowledged first, then failures before warnings, then the newest. */
export function listIssues(issues: readonly OpenIssue[]): OpenIssue[] {
  let scans = 0;
  return [...issues].sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged)
    || Number(a.kind === "warning") - Number(b.kind === "warning")
    || b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id))
    .filter((issue, index) => index < MAX_LISTED_ISSUES || (issue.libraryId !== undefined && ++scans <= MAX_LISTED_ISSUES));
}
