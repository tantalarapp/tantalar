import { Fragment } from "react";
import type { ManagedMediaItem } from "../api";
import "../components/quality-tag.css";
import "./managed-cards.css";

const count = (value: number, one: string) => `${value.toLocaleString()} ${value === 1 ? one : `${one}s`}`;

export const fileCount = (files: number) => files ? count(files, "file") : "No files";

/**
 * Whether an aired episode or the film has no file, as the filter "Missing files or episodes" finds it.
 * Specials do not count. Undefined when nobody knows: the film has no file and no known release, a file has no readable episode, or an episode has no air date.
 */
export function lacksFiles(item: Pick<ManagedMediaItem, "kind" | "localFileCount" | "missingFile" | "missingEpisodes">): boolean | undefined {
  const episodes = item.missingEpisodes;
  if (item.missingFile || episodes?.episodes) return true;
  const known = item.kind === "movie" ? item.localFileCount : episodes && episodes.aired > 0 && !episodes.undated;
  return known ? false : undefined;
}

/** A Yes or No tag, and nothing when it is unknown. */
export function MissingMark({ missing }: { readonly missing: boolean | undefined }) {
  return missing === undefined ? null : <span className="tantalar-metadata-tag" data-tone={missing ? "warning" : undefined}>{missing ? "Yes" : "No"}</span>;
}

/** How many files a title has and what it lacks, monitored or not. An unknown count is left out and never shown as zero. */
export function TitleAvailability({ item }: { readonly item: Pick<ManagedMediaItem, "localFileCount" | "missingFile" | "missingEpisodes"> }) {
  const files = item.localFileCount;
  const missing = item.missingEpisodes;
  const lacking = [
    ...(missing?.episodes ? [count(missing.episodes, "episode")] : []),
    ...(missing?.specials ? [count(missing.specials, "special")] : []),
  ].join(" and ");
  // Without episodes that aired, or with undated ones, nobody knows that the series is complete.
  const complete = missing && missing.aired > 0 && !lacking && !missing.undated;
  const facts = [
    ...(files ? [fileCount(files)] : files === 0 && !item.missingFile ? [fileCount(files)] : []),
    ...(item.missingFile ? ["File missing"] : lacking ? [`${lacking} missing`] : complete ? ["No episodes missing"] : []),
  ];
  // Many shows never get all their specials, so those alone are no warning.
  const warns = (fact: string) => fact.endsWith("missing") && Boolean(item.missingFile || missing?.episodes);
  return facts.length ? <span className="tantalar-availability">
    {facts.map((fact, index) => <Fragment key={fact}>{index ? " · " : null}<span data-missing={warns(fact) || undefined}>{fact}</span></Fragment>)}
  </span> : null;
}
