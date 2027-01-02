/**
 * "Delete and search again" for one download (Downloads queue row menu).
 *
 * The sequence is strict: remove the job with its files and block its exact
 * release, then search again for the same title, episode and version. The
 * search runs only when the server confirms the removal and the block, so a
 * failed block or removal never triggers an automatic replacement here.
 */
import { api, type DownloadJob } from "../api";

export type ReplaceSearchTarget = NonNullable<DownloadJob["search"]>;

/**
 * The exact search the replacement runs, or why the row cannot offer it.
 * A series job without an episode is a season pack: its search would cover the
 * whole series, so it is refused rather than widened.
 */
export function replaceScope(job: DownloadJob): { target: ReplaceSearchTarget } | { reason: string } {
  if (job.removed || job.state === "completed" || job.importProgress) return { reason: "This download can no longer be removed" };
  if (job.removeOnly || job.releaseBlockable !== true) return { reason: "This release cannot be blocked" };
  const search = job.search;
  if (!search) return { reason: "Not linked to a wanted title" };
  if (search.kind === "series" && !search.episodeKey) return { reason: "Covers several episodes. Use Search to choose" };
  if (search.kind === "movie" && !search.versionId) return { reason: "The wanted version is not known" };
  return { target: search };
}

/** The filter that keeps the search on this job's episode or version, and nothing wider. */
function exactFilter(target: ReplaceSearchTarget): { episodeKey?: string; versionId?: string } {
  return target.kind === "series" ? { episodeKey: target.episodeKey! } : { versionId: target.versionId! };
}

type AutoSearch = Awaited<ReturnType<typeof api.autoSearchManaged>>;

/** Why automatic search queued nothing for one title, in a few words. */
export function autoSearchMiss(result: AutoSearch): string {
  if (result.refused === "unmonitored") return "the title is unmonitored";
  if (result.refused === "nothing-wanted") return "nothing is wanted";
  if (result.refused === "no-indexer") return "no indexer allows automatic search";
  const outcome = result.attempts[0]?.outcome;
  switch (outcome) {
    case "active": return "a download is already active";
    case "no-release": return "no eligible release";
    case "not-available-yet": return "not available yet";
    case "indexers-failed": return "no indexer answered";
    case "version-unavailable": return "the wanted version has no profile";
    case "failed": return "the search failed";
    default: return result.attempts[0]?.reason ?? "no release was queued";
  }
}

export interface ReplaceOutcome {
  readonly message: string;
  readonly severity: "success" | "warning" | "error";
}

type Removal = Awaited<ReturnType<typeof api.queueAction>>;

export function removalMessage(result: Removal, block: boolean, deleteFiles: boolean, search?: string): string {
  if (!result.removed) return "Removal unconfirmed.";
  const status = !block ? "Removed." : result.releaseBlocked ? "Removed and blocked."
    : result.releaseBlocked === false ? "Removed. Could not block the release." : "Removed. Release block unconfirmed.";
  const files = !deleteFiles || result.dataFilesDeleted === false ? "Files kept."
    : result.dataFilesDeleted === true ? "" : "File deletion unconfirmed.";
  return [status, search, files].filter(Boolean).join(" ");
}

function replacementMiss(result: AutoSearch): string {
  if (result.refused === "unmonitored") return "Monitoring is off.";
  if (result.refused === "nothing-wanted") return "No replacement needed.";
  if (result.refused === "no-indexer") return "No indexer allows automatic searches.";
  switch (result.attempts[0]?.outcome) {
    case "no-release": return "No matching replacement found.";
    case "active": return "Another download is active.";
    case "not-available-yet": return "Replacement not available yet.";
    case "indexers-failed": return "No indexer responded.";
    case "version-unavailable": return "This version has no profile.";
    case "failed": return "Replacement search failed.";
    default: return "No replacement queued.";
  }
}

export async function deleteAndSearchAgain(job: DownloadJob, target: ReplaceSearchTarget): Promise<ReplaceOutcome> {
  const sentence = (error: unknown) => (error as Error).message.trim().replace(/([^.!?])$/, "$1.");
  let removal: Removal;
  try {
    // The state the user saw: the server leaves a job that changed since alone (409).
    removal = await api.queueAction(job.jobId, "remove", { expectedState: job.state, deleteDataFiles: true, blockRelease: true });
  } catch (error) {
    return { severity: "error", message: `${sentence(error)} No new search ran.` };
  }
  if (removal.removed !== true) return { severity: "error", message: "The download was not removed. No new search ran." };
  const message = (search: string) => removalMessage(removal, true, true, search);
  if (removal.releaseBlocked !== true) {
    return { severity: "warning", message: message("No new search ran.") };
  }
  let found: AutoSearch;
  try {
    found = await api.autoSearchManaged(target.kind, target.id, exactFilter(target));
  } catch (error) {
    return { severity: "warning", message: message(`Replacement search failed: ${sentence(error)}`) };
  }
  const grabbed = found.attempts.find(attempt => attempt.outcome === "grabbed");
  if (!grabbed) return { severity: "warning", message: message(replacementMiss(found)) };
  return { severity: "success", message: message("Replacement queued.") };
}
