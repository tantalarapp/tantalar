import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type AutoSearchAttempt, type AutoSearchResult, type ManagedMediaItem } from "../api";
import { qualityText } from "../components/QualityTag";

type Severity = "success" | "warning" | "error";

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One notice that names the release Tantalar chose, or why it chose none. */
export function describeAutoSearch(title: string, kind: ManagedMediaItem["kind"], result: AutoSearchResult): { message: string; severity: Severity } {
  if (result.refused === "unmonitored") {
    return { severity: "warning", message: `${title} is unmonitored. Automatic search runs only for monitored titles. Use Search releases to choose a release.` };
  }
  if (result.refused === "no-indexer") {
    return { severity: "error", message: `No indexer can search for ${title}. Add an indexer in Acquisition → Indexers, or turn on automatic search for one.` };
  }
  if (result.refused === "nothing-wanted") {
    return { severity: "warning", message: kind === "series"
      ? `${title} has no wanted episodes. Use Search releases to choose a release.`
      : `${title} has a file for each wanted version. Automatic search does not replace files. Use Search releases to choose an upgrade.` };
  }
  const by = (outcome: AutoSearchAttempt["outcome"]) => result.attempts.filter(attempt => attempt.outcome === outcome);
  const grabbed = by("grabbed");
  const unit = kind === "series" ? "episode" : "version";
  const more = result.remaining ? ` ${count(result.remaining, "more wanted episode")} ${result.remaining === 1 ? "remains" : "remain"}. Run Auto search again.` : "";
  if (result.attempts.length === 1) {
    const [attempt] = result.attempts as [AutoSearchAttempt];
    const subject = attempt.episodeKey ? `${title} ${attempt.episodeKey}` : title;
    switch (attempt.outcome) {
      case "grabbed": return { severity: "success", message: `Queued ${attempt.release?.title ?? "a release"}${attempt.release ? ` (${qualityText(attempt.release.quality)})` : ""} for ${subject}.${more}` };
      case "active": return { severity: "warning", message: `A download for ${subject} is already active. Tantalar did not start another.${more}` };
      case "no-release": return { severity: "warning", message: `No eligible release for ${subject}. Use Search releases to see each reason.${more}` };
      case "not-available-yet": return { severity: "warning", message: `${subject} has not reached its minimum availability. Tantalar did not queue a release.${more}` };
      case "indexers-failed": return { severity: "error", message: `No indexer answered the automatic search for ${subject}. Check that an indexer is enabled for automatic search in Acquisition → Indexers.` };
      case "version-unavailable": return { severity: "warning", message: `The wanted version of ${subject} has no profile. Restore or deselect it in Managed titles.` };
      case "failed": return { severity: "error", message: `Automatic search for ${subject} failed. Check the indexers and download client in Acquisition, then retry.` };
      default: return { severity: "warning", message: `${subject}: ${attempt.reason ?? "Tantalar did not queue a release."}${more}` };
    }
  }
  const deferred = result.attempts.filter(attempt => attempt.deferred && attempt.outcome === "skipped");
  const parts = [
    grabbed.length ? `Queued ${count(grabbed.length, unit)}` : `Queued no ${unit}s`,
    deferred.length ? `${count(deferred.length, unit)} waiting for the next indexer search` : "",
    by("active").length ? `${count(by("active").length, unit)} already downloading` : "",
    by("no-release").length ? `${count(by("no-release").length, unit)} without an eligible release` : "",
    by("not-available-yet").length ? `${count(by("not-available-yet").length, unit)} not available yet` : "",
    by("indexers-failed").length + by("failed").length ? `${count(by("indexers-failed").length + by("failed").length, unit)} failed` : "",
  ].filter(Boolean);
  const failures = by("indexers-failed").length + by("failed").length;
  return {
    severity: failures && !grabbed.length ? "error" : grabbed.length ? "success" : "warning",
    message: `${title}: ${parts.join(", ")}.${deferred.length ? " " + (deferred[0]?.reason ?? "Tantalar will search again later.") : more}`,
  };
}

/** Runs one automatic search per title at a time and reports the outcome. */
export function useAutoSearch(report: (message: string, severity: Severity) => void) {
  const client = useQueryClient();
  const running = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const run = useCallback(async (item: Pick<ManagedMediaItem, "kind" | "id" | "title">, filter: { episodeKey?: string; versionId?: string } = {}) => {
    const key = `${item.kind}:${item.id}`;
    if (running.current.has(key)) return;
    running.current.add(key);
    setBusy(new Set(running.current));
    try {
      const result = await api.autoSearchManaged(item.kind, item.id, filter);
      const { message, severity } = describeAutoSearch(item.title, item.kind, result);
      report(message, severity);
      if (result.attempts.some(attempt => attempt.outcome === "grabbed")) {
        await client.invalidateQueries({ queryKey: ["admin", "media", "managed"] });
      }
    } catch (error) {
      report(error instanceof Error ? error.message : "Automatic search failed.", "error");
    } finally {
      running.current.delete(key);
      setBusy(new Set(running.current));
    }
  }, [client, report]);
  return { run, isRunning: (item: Pick<ManagedMediaItem, "kind" | "id">) => busy.has(`${item.kind}:${item.id}`) };
}
