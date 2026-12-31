/**
 * Built-in release-comparison engine.
 * A deep module: callers give candidates + a quality profile; it returns a
 * verdict. External behavior only — scoring internals are private and free
 * to change as long as the verdict contract holds.
 *
 * Provided through `dev.tantalar.capability.release-comparer` so a plugin may
 * replace it (capability is built-in-provided, replaceable).
 */
import {
  EventTypes,
  detectVideoCodec,
  isBlurayRemux,
  parseQualityLabel,
  isCinemaRecording,
  isProperOrRepack,
  type CandidateRelease,
  type ComparisonReason,
  type ComparisonVerdict,
  type QualityProfile,
} from "@tantalar/contracts";
import { createHash } from "node:crypto";
import { qualityLabels, qualityUpgradeReason } from "../quality-settings.js";

// Blocklist keys are globally unique, but a season pack can serve several episodes.
export function queueBlockKey(itemKey: string, sourceRef: string): string {
  return `queue:${createHash("sha256").update(itemKey).update("\0").update(sourceRef).digest("hex")}`;
}

/** Opaque browser identity of a block. A stored key can be a raw provider GUID. */
export function blockId(guid: string): string {
  return createHash("sha256").update(guid).digest("hex");
}

export interface CompareInput {
  readonly itemKey?: string;
  readonly candidates: ReadonlyArray<CandidateRelease>;
  readonly profile: QualityProfile;
  readonly blacklistedGuids?: readonly string[];
  readonly siblingSourceRefs?: readonly string[];
}

const QUALITY_ORDER = ["2160p", "1080p", "720p", "480p", "unknown"];

function qualityRank(q: string, preferred: readonly string[]): number {
  const idx = preferred.length > 0 ? preferred.indexOf(q) : QUALITY_ORDER.indexOf(q);
  return idx === -1 ? QUALITY_LENGTH : idx;
}
const QUALITY_LENGTH = QUALITY_ORDER.length;
const REJECTION_REASONS = new Set<ComparisonReason>([
  "blacklisted_release",
  "release_held_by_sibling_version",
  "size_exceeds_limit",
  "size_below_minimum",
  "runtime_unknown",
  "bluray_remux_required",
  "not_quality_upgrade",
  "seeders_below_minimum",
  "seeders_not_reported",
  "quality_below_profile",
  "cinema_recording_not_allowed",
  "language_not_allowed",
]);

/** Rank candidates best-first; returns rejection reasons for the losers. */
export function compareReleases(input: CompareInput): ComparisonVerdict & { events: typeof EventTypes[keyof typeof EventTypes][] } {
  const blacklisted = new Set(input.blacklistedGuids ?? []);
  const siblingSources = new Set(input.siblingSourceRefs ?? []);
  const preferred = [...new Set(input.profile.preferredQualities.map(parseQualityLabel))];
  // Allowed resolutions say nothing about the source, so only an unrestricted "any" profile accepts a cinema recording.
  const anyCopy = input.profile.name === "any" && (preferred.length === 0 || qualityLabels.every(quality => preferred.includes(quality)));
  const languages = [...new Set((input.profile.preferredLanguages ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean))];
  const remuxes = new Set(input.profile.remuxOnly || input.profile.remuxSizeDefinitions
    ? input.candidates.filter(({ release }) => isBlurayRemux(release.title)) : []);
  const sizeRuleFor = (candidate: CandidateRelease) => {
    if (remuxes.has(candidate)) {
      const rule = input.profile.remuxSizeDefinitions?.[candidate.quality];
      if (rule) return rule;
      if (input.profile.remuxOnly) return { min: 0, preferred: null, max: null };
    }
    return input.profile.sizeDefinitions?.[candidate.quality];
  };
  const assessed = input.candidates.map((candidate) => {
    const reasons: ComparisonReason[] = [];
    const cinema = isCinemaRecording(candidate.release.title);
    if (input.profile.installedQuality && (cinema || qualityUpgradeReason(input.profile, input.profile.installedQuality, candidate.quality))) reasons.push("not_quality_upgrade");
    if (input.profile.remuxOnly && !remuxes.has(candidate)) reasons.push("bluray_remux_required");
    const sizeRule = sizeRuleFor(candidate);
    const separateRemux = remuxes.has(candidate) && (input.profile.remuxOnly || input.profile.remuxSizeDefinitions?.[candidate.quality]);
    if (sizeRule && !(separateRemux && sizeRule.min === 0 && sizeRule.max === null)) {
      const runtime = input.profile.runtimeMinutes;
      if (!runtime || !Number.isFinite(runtime) || runtime <= 0) reasons.push("runtime_unknown");
      else {
        const mbPerMinute = candidate.release.sizeBytes / (1024 * 1024 * runtime);
        if (mbPerMinute < sizeRule.min) reasons.push("size_below_minimum");
        if (sizeRule.max !== null && mbPerMinute > sizeRule.max) reasons.push("size_exceeds_limit");
      }
    }
    const sourceRef = releaseSourceRef(candidate.release.downloadUrl);
    if (blacklisted.has(candidate.release.guid) || (input.itemKey && blacklisted.size && blacklisted.has(queueBlockKey(input.itemKey, sourceRef)))) {
      reasons.push("blacklisted_release");
    }
    if (siblingSources.has(sourceRef)) reasons.push("release_held_by_sibling_version");
    if (input.profile.maxSizeBytes !== undefined) {
      reasons.push(candidate.release.sizeBytes > input.profile.maxSizeBytes ? "size_exceeds_limit" : "size_within_limits");
    }
    if (input.profile.minSeeders !== undefined) {
      reasons.push(
        candidate.release.seeders === undefined
          ? "seeders_not_reported"
          : candidate.release.seeders < input.profile.minSeeders
            ? "seeders_below_minimum"
            : "seeders_sufficient",
      );
    }
    if (preferred.length > 0) {
      reasons.push(preferred.includes(candidate.quality) ? "preferred_quality" : "quality_below_profile");
    }
    if (cinema && !anyCopy) reasons.push("cinema_recording_not_allowed");
    if (languages.length > 0) {
      reasons.push(
        candidate.release.language === undefined
          ? "language_not_reported"
          : languages.includes(candidate.release.language.trim().toLowerCase())
            ? "language_allowed"
            : "language_not_allowed",
      );
    }
    return {
      candidate,
      accepted: !reasons.some((reason) => REJECTION_REASONS.has(reason)),
      reasons,
    };
  });
  const eligible = assessed.filter((assessment) => assessment.accepted).map((assessment) => assessment.candidate);

  const codec = input.profile.preferredVideoCodec;
  const matchesCodec = codec && new Set(eligible.filter(({ release }) => detectVideoCodec(release.title) === codec));
  const byQuality = (a: CandidateRelease, b: CandidateRelease): number => {
    const cinema = Number(isCinemaRecording(a.release.title)) - Number(isCinemaRecording(b.release.title));
    if (cinema !== 0) return cinema;
    const q = qualityRank(a.quality, preferred) - qualityRank(b.quality, preferred);
    if (q !== 0) return q;
    const proper = Number(b.properOrRepack) - Number(a.properOrRepack);
    if (proper && input.profile.preferProperRepack !== false) return proper;
    return matchesCodec ? Number(matchesCodec.has(b)) - Number(matchesCodec.has(a)) : 0;
  };
  // Compare each release with its own target. A comparison that uses the first release's
  // rule for both would reverse the order when a remux and an encode change places.
  const sizeScore = (candidate: CandidateRelease) => {
    const rule = sizeRuleFor(candidate);
    const bytes = candidate.release.sizeBytes;
    if (rule?.preferred === null) return Infinity;
    if (!rule || !input.profile.runtimeMinutes) return bytes;
    return Math.abs(bytes - rule.preferred * 1024 * 1024 * input.profile.runtimeMinutes);
  };
  const bySize = (a: CandidateRelease, b: CandidateRelease) => {
    const left = sizeScore(a), right = sizeScore(b);
    // With no target on either release, keep the existing largest-first order.
    return left === Infinity && right === Infinity ? b.release.sizeBytes - a.release.sizeBytes : left - right;
  };
  // Seeders say something only between two torrents. One comparison that skips them for Usenet is not
  // transitive, so each kind has its own order and the two lists are then merged by quality and size.
  const seeders = ({ release }: CandidateRelease) => release.seeders ?? 0;
  const torrents = eligible.filter(({ release }) => release.kind === "torrent")
    .sort((a, b) => byQuality(a, b) || seeders(b) - seeders(a) || bySize(a, b));
  const usenet = eligible.filter(({ release }) => release.kind !== "torrent")
    .sort((a, b) => byQuality(a, b) || bySize(a, b));
  const ranked: CandidateRelease[] = [];
  while (torrents.length && usenet.length) {
    const next = byQuality(torrents[0]!, usenet[0]!) || bySize(torrents[0]!, usenet[0]!);
    ranked.push((next < 0 ? torrents : usenet).shift()!);
  }
  ranked.push(...torrents, ...usenet);

  const winner = ranked[0] ?? null;
  const properDecidedRank = winner?.properOrRepack === true
    && input.profile.preferProperRepack !== false
    && ranked.some((candidate) => candidate.release.guid !== winner.release.guid
      && candidate.quality === winner.quality
      && !candidate.properOrRepack
      && isCinemaRecording(candidate.release.title) === isCinemaRecording(winner.release.title));
  const rankReason: ComparisonReason | null = winner
    ? properDecidedRank
      ? "proper_repack_upgrade"
      : "best_quality_available"
    : null;
  const assessments = assessed.map(({ candidate, accepted, reasons }) => ({
    guid: candidate.release.guid,
    accepted,
    reasons: [
      ...reasons.filter((reason) => accepted || REJECTION_REASONS.has(reason)),
      ...(accepted ? [candidate.release.guid === winner?.release.guid ? rankReason! : "eligible_lower_ranked" as const] : []),
    ],
  }));
  const winnerAssessment = assessments.find((assessment) => assessment.guid === winner?.release.guid);
  const reasons: ComparisonReason[] = winnerAssessment ? [...winnerAssessment.reasons] : ["no_qualifying_release"];
  const rejected = assessments.flatMap((assessment) => {
    const reason = assessment.reasons.find((candidate) => REJECTION_REASONS.has(candidate));
    return reason ? [{ guid: assessment.guid, reason }] : [];
  });

  return {
    winnerGuid: winner ? winner.release.guid : null,
    rankedGuids: ranked.map((c) => c.release.guid),
    reasons,
    rejected,
    assessments,
    events: [EventTypes.ComparisonVerdict],
  };
}

export function toCandidate(release: import("@tantalar/contracts").IndexedRelease): CandidateRelease {
  return {
    release,
    quality: parseQualityLabel(release.title),
    properOrRepack: isProperOrRepack(release.title),
  };
}

/** Opaque browser/event identity. Raw provider GUIDs can contain private URLs. */
export function releaseFingerprint(candidate: CandidateRelease): string {
  return createHash("sha256")
    .update(`${candidate.release.indexerId}\0${candidate.release.guid}`)
    .digest("hex");
}

/** The same source identity is stored on durable download jobs. */
export function releaseSourceRef(sourceUrl: string): string {
  return `sha256:${createHash("sha256").update(sourceUrl).digest("hex")}`;
}
