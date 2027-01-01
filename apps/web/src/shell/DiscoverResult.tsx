import { Button } from "@mantine/core";
import type { ManagedIdentity, MediaSearchCandidate } from "../api";
import { MediaArtwork } from "../components/MovieMetadata";
import { QualityTag } from "../components/QualityTag";
import "./discover.css";

/** Library status in the words the header search also uses. */
export function libraryStatus(candidate: Pick<MediaSearchCandidate, "kind">, identity: ManagedIdentity | undefined): string {
  if (!identity) return "Available to add";
  if (identity.acquisitionState === "available") return "In library";
  return candidate.kind === "series" ? "Managed, episodes missing" : "Managed, no file";
}

/** Facts that are known before the details request. Unknown values are left out, not guessed. */
export function resultFacts(candidate: MediaSearchCandidate): string[] {
  const snapshot = candidate.metadataSnapshot;
  const runtime = snapshot?.runtimeMinutes;
  return [
    candidate.kind === "movie" ? "Movie" : "Series",
    candidate.year ?? snapshot?.year ?? null,
    runtime ? `${runtime} min${candidate.kind === "series" ? " per episode" : ""}` : null,
    snapshot?.certification ?? null,
    snapshot?.rating != null && snapshot.voteCount > 0 ? `${snapshot.rating.toFixed(1)}/10` : null,
  ].filter((value): value is string | number => value !== null && value !== "").map(String);
}

export function DiscoverResult({
  candidate, identity, identitiesKnown, statusKnown, interactiveOnly, opening, autoRunning,
  onDetails, onAdd, onManualSearch, onAutoSearch,
}: {
  readonly candidate: MediaSearchCandidate;
  readonly identity: ManagedIdentity | undefined;
  /** False until the library check settles, so no action is offered on a guess. */
  readonly identitiesKnown: boolean;
  /** False when the library check failed: Add stays available, but no status is claimed. */
  readonly statusKnown: boolean;
  readonly interactiveOnly: boolean;
  readonly opening: "add" | "auto" | null;
  readonly autoRunning: boolean;
  readonly onDetails: () => void;
  readonly onAdd: (intent: "add" | "auto") => void;
  readonly onManualSearch: () => void;
  readonly onAutoSearch: () => void;
}) {
  const facts = resultFacts(candidate);
  const genres = candidate.metadataSnapshot?.genres ?? [];
  const managed = identity?.id ? identity : undefined;
  const canAutoSearch = !interactiveOnly && managed?.monitored === true && managed.acquisitionState !== "available";
  const headingId = `discover-${candidate.kind}-${candidate.provider}-${candidate.externalId}`.replace(/[^\w-]/g, "-");
  return (
    <article className="tantalar-discover-result" aria-labelledby={headingId}>
      <div className="tantalar-artwork-flow">
      <button type="button" className="tantalar-discover-result__poster" onClick={onDetails} tabIndex={-1} aria-hidden="true">
        <MediaArtwork src={candidate.artworkUrl} title={candidate.title} />
      </button>
      <div className="tantalar-artwork-flow__copy tantalar-discover-result__body">
        <h3 id={headingId} className="tantalar-discover-result__title">
          <button type="button" onClick={onDetails} aria-label={`${candidate.title}: view details`}>{candidate.title}</button>
        </h3>
        <p className="tantalar-discover-result__facts">{facts.join(" · ")}</p>
        {genres.length ? <p className="tantalar-discover-result__genres">{genres.slice(0, 4).join(", ")}</p> : null}
        {statusKnown ? (
          <div className="tantalar-discover-result__tags">
            <span className="tantalar-metadata-tag" data-kind="state">{libraryStatus(candidate, identity)}</span>
            {managed?.qualityProfile ? <QualityTag value={managed.qualityProfile} role="target" /> : null}
          </div>
        ) : null}
        {candidate.overview ? <p className="tantalar-discover-result__overview" data-below>{candidate.overview}</p> : null}
      </div>
      </div>
      {identitiesKnown ? (
        <div className="tantalar-discover-result__actions">
          {managed ? <>
            <Button size="sm" variant="default" onClick={onManualSearch}>Search releases</Button>
            {canAutoSearch ? <Button size="sm" variant="default" loading={autoRunning} onClick={onAutoSearch}>Auto search</Button> : null}
          </> : <>
            <Button size="sm" variant="default" loading={opening === "add"} disabled={opening !== null} onClick={() => onAdd("add")}>Add</Button>
            {interactiveOnly ? null : <Button size="sm" variant="default" loading={opening === "auto"} disabled={opening !== null} onClick={() => onAdd("auto")}>Add &amp; auto search</Button>}
          </>}
        </div>
      ) : null}
    </article>
  );
}
