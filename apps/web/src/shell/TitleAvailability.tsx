import { Fragment } from "react";
import type { ManagedMediaItem } from "../api";
import "./managed-cards.css";

const count = (value: number, one: string) => `${value.toLocaleString()} ${value === 1 ? one : `${one}s`}`;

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
    ...(files ? [count(files, "file")] : files === 0 && !item.missingFile ? ["No files"] : []),
    ...(item.missingFile ? ["File missing"] : lacking ? [`${lacking} missing`] : complete ? ["No episodes missing"] : []),
  ];
  // Many shows never get all their specials, so those alone are no warning.
  const warns = (fact: string) => fact.endsWith("missing") && Boolean(item.missingFile || missing?.episodes);
  return facts.length ? <span className="tantalar-availability">
    {facts.map((fact, index) => <Fragment key={fact}>{index ? " · " : null}<span data-missing={warns(fact) || undefined}>{fact}</span></Fragment>)}
  </span> : null;
}
