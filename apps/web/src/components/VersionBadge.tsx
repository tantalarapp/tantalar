import type { VersionPresentation } from "../api";

/** Default-only movies retain their original single-version presentation. */
export function VersionBadge({ versionId = "default", versionName, showVersionBadge }: VersionPresentation) {
  if (showVersionBadge === false || (!showVersionBadge && versionId === "default") || !versionName) return null;
  return <span className="tantalar-metadata-tag" aria-label={`Version: ${versionName}`}>{versionName}</span>;
}
