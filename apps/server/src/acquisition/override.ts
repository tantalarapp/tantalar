/**
 * Manual override of a rejected release. An administrator names one release and
 * confirms each rejection. Automatic search never uses this module.
 */
import type { CandidateAssessment, CandidateRelease, QualityProfile } from "@tantalar/contracts";

/**
 * Preferences of the quality profile. Every other rejection stays final: the blocklist, a release that
 * another version holds, the availability date, and any reason added later without a decision here.
 */
const OVERRIDABLE_REASONS: ReadonlySet<string> = new Set([
  "quality_below_profile",
  "cinema_recording_not_allowed",
  "not_quality_upgrade",
  "size_exceeds_limit",
  "size_below_minimum",
  "runtime_unknown",
  "seeders_below_minimum",
  "seeders_not_reported",
  "language_not_allowed",
  "release_is_from_another_country",
]);

/** The importer replaces a file only with a higher known resolution, so any other download could not finish. */
function canReplaceInstalled(installed: string | undefined, candidate: string): boolean {
  return !installed || Number.parseInt(candidate, 10) > Number.parseInt(installed, 10);
}

export function isOverridable(profile: QualityProfile, candidate: CandidateRelease, assessment: CandidateAssessment | undefined): boolean {
  return assessment !== undefined && !assessment.accepted && assessment.reasons.length > 0
    && assessment.reasons.every(reason => OVERRIDABLE_REASONS.has(reason))
    && canReplaceInstalled(profile.installedQuality, candidate.quality);
}

/** True only when the administrator saw every reason that applies now. */
export function isConfirmedOverride(
  profile: QualityProfile, candidate: CandidateRelease, assessment: CandidateAssessment | undefined, confirmed: readonly string[] | undefined,
): boolean {
  return Boolean(confirmed?.length) && isOverridable(profile, candidate, assessment)
    && assessment!.reasons.every(reason => confirmed!.includes(reason));
}
