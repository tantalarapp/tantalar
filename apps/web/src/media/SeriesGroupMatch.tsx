/**
 * Correct match for a Series card. The card stands for a group of files, so
 * the person chooses only the series. The server rebuilds the same group,
 * and each file keeps its own episode number from its current match or its
 * file name. Files without an episode number, such as extras, stay as they are.
 *
 * The scope (files, library and folder) shows before the change, and the
 * outcome of each file shows after it. One file is still corrected in
 * Control, Media > Matching, with its own episode number.
 *
 * The match runs as a background job (`series-match.ts`). The dialog shows it
 * from the click on, and it can close while the job runs: Activity keeps the
 * job and its result. A second start of the same files waits for the first.
 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Anchor, Button, Group, Loader, Stack, Text } from "@mantine/core";
import { api, type LibraryItem, type SeriesGroupFile, type SeriesGroupOutcome, type SeriesGroupResult } from "../api";
import { Disclosure } from "../components/Disclosure";
import { matchingHref } from "../shell/control-routes";
import { IdentifyFileForm } from "../shell/IdentifyFile";
import { failureMessage, latestFor, matchingLabel, outcomeSummary, useSeriesMatches, useStartSeriesMatch, type SeriesMatchState } from "./series-match";
import "./title-page.css";

const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

/** The deepest folder that holds every file, so a nested show never reads as its parent folder. */
export function sharedFolder(list: readonly Pick<SeriesGroupFile, "folder">[]): string {
  const [first, ...rest] = list.map(file => file.folder.split("/").filter(Boolean));
  if (!first) return "";
  let length = first.length;
  for (const parts of rest) {
    let index = 0;
    while (index < length && parts[index] === first[index]) index += 1;
    length = index;
  }
  return first.slice(0, length).join("/");
}

/** "TV / Show A / Show B", or the library count when the files span libraries. */
export function scopeLocation(list: readonly SeriesGroupFile[]): string {
  const libraries = [...new Set(list.map(file => file.libraryName || file.libraryId))];
  if (libraries.length !== 1) return `${libraries.length} libraries`;
  const folder = sharedFolder(list);
  return [libraries[0], ...folder.split("/").filter(Boolean)].join(" / ");
}

export function SeriesGroupMatch({ item, onDone }: { item: LibraryItem; onDone: () => void }) {
  return <SeriesGroupScope fileId={item.fileId} query={item.title} onDone={onDone} />;
}

/** Why a Control group cannot be matched in one action, or null when it can. */
export function unmatchedGroupBlock(list: readonly SeriesGroupFile[]): string | null {
  const matched = list.filter(file => !file.itemKey.startsWith("existing:")).length;
  if (matched) return `${files(matched)} in this group ${matched === 1 ? "is" : "are"} already matched. Match the files one at a time.`;
  if (new Set(list.map(file => file.libraryId)).size > 1) return "These files are in more than one library. Match the files one at a time.";
  if (!list.some(file => file.episodeKey)) return "No file in this group has a single episode number. Match the files one at a time.";
  return null;
}

/**
 * The group scope, the series search and the outcome. Media uses the full
 * group. Control passes `unmatchedOnly`: the server then returns and changes
 * only files without a title, and the form refuses a group that still holds
 * a matched file, more than one library or no episode number.
 */
export function SeriesGroupScope({ fileId, query, onDone, unmatchedOnly = false, scope: loaded }: {
  fileId: string;
  query: string;
  onDone: () => void;
  unmatchedOnly?: boolean;
  /** A group that the caller already loaded with the same options. */
  scope?: ReturnType<typeof useSeriesGroup>;
}) {
  const own = useSeriesGroup(fileId, unmatchedOnly, loaded === undefined);
  const scope = loaded ?? own;
  const [error, setError] = useState("");
  const job = latestFor(useSeriesMatches(), fileId, scope.data?.files);
  const start = useStartSeriesMatch();

  if (job?.status === "pending" && job.variables) return <MatchRunning state={job} onDone={onDone} />;
  if (job?.status === "success" && job.data) return <GroupOutcome result={job.data} onDone={onDone} />;
  if (scope.isPending) return <Text size="sm" role="status">Loading the files of this series…</Text>;
  if (scope.isError) {
    return <Stack gap="md">
      <Text size="sm" role="alert">{scope.error.message} No files were changed.</Text>
      <Group justify="flex-end">
        <Button variant="default" onClick={onDone}>Cancel</Button>
        <Button onClick={() => void scope.refetch()}>Try again</Button>
      </Group>
    </Stack>;
  }
  const list = scope.data.files;
  const numbered = list.filter(file => file.episodeKey).length;
  const blocked = unmatchedOnly ? unmatchedGroupBlock(list) : null;
  const action = numbered === list.length ? `Match ${files(numbered)}` : `Match ${numbered} of ${list.length} files`;
  return <Stack gap="md">
    <Text size="sm" c="dimmed">{unmatchedOnly
      ? "Choose a series for the unmatched files of this show. Each file keeps its episode number and location. Matched files do not change. This does not start downloads."
      : "Choose a series for these files. Each file keeps its episode number and location. This does not start downloads."}
      {" Numbers that the series does not list are saved as local episodes."}</Text>
    <dl className="tantalar-series-scope" aria-label="Files to correct">
      <div><dt>Files</dt><dd>{files(list.length)}{unmatchedOnly ? " without a match" : ""}</dd></div>
      {numbered < list.length ? <div><dt>Not changed</dt><dd>{files(list.length - numbered)} with no single episode number</dd></div> : null}
      <div><dt>Folder</dt><dd translate="no">{scopeLocation(list)}</dd></div>
    </dl>
    <Disclosure label="File list" className="tantalar-series-scope__files">
      <ul>
        {list.map(file => <li key={file.fileId}>
          <span className="tantalar-series-scope__name" translate="no">{file.fileName}</span>
          <span className="tantalar-series-scope__episode">{file.episodeKey ?? (file.multiEpisode ? "Several episodes" : "No episode number")}</span>
        </li>)}
      </ul>
    </Disclosure>
    {blocked ? <Text size="sm" role="alert" c="var(--tantalar-color-warning)">{blocked}</Text> : <IdentifyFileForm key={fileId}
      target={{ fileId, kind: "series", query, episode: "" }}
      onError={setError}
      actionLabel={action}
      autoFocus={!unmatchedOnly}
      onChoose={(candidate, managed) => start({ fileId, files: list, candidate, managed, count: numbered, unmatchedOnly })}
      onMatched={() => undefined} />}
    {error ? <Text size="sm" role="alert" c="var(--tantalar-color-danger)">{error}</Text> : null}
    {!error && job?.status === "error" ? <Text size="sm" role="alert" c={job.error && (job.error as { code?: string }).code === "timeout" ? "var(--tantalar-color-warning)" : "var(--tantalar-color-danger)"}>{failureMessage(job.error)}</Text> : null}
    {unmatchedOnly ? null : <Group justify="space-between" align="center" wrap="wrap" gap="sm">
      <Text size="sm" c="dimmed" className="tantalar-series-scope__hint">
        To correct one file, use <Anchor href={matchingHref({ fileId })} size="sm" onClick={onDone}>Matching in Control</Anchor>.
      </Text>
      <Button variant="default" onClick={onDone}>Cancel</Button>
    </Group>}
  </Stack>;
}

/** The group of one file. Control asks with `unmatchedOnly`; Media keeps the full group. */
export function useSeriesGroup(fileId: string, unmatchedOnly: boolean, enabled = true) {
  return useQuery({
    queryKey: ["admin", "series-group", fileId, unmatchedOnly ? "unmatched" : "all"],
    queryFn: ({ signal }) => unmatchedOnly ? api.seriesGroup(fileId, signal, { unmatchedOnly: true }) : api.seriesGroup(fileId, signal),
    retry: false,
    enabled,
  });
}

/** m:ss from the click, from a real clock. The server sends no progress, so no bar shows. */
function useElapsed(since: number): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1_000); return () => window.clearInterval(timer); }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function MatchRunning({ state, onDone }: { state: SeriesMatchState; onDone: () => void }) {
  const label = matchingLabel(state.variables!);
  const elapsed = useElapsed(state.submittedAt);
  return <Stack gap="md">
    <div className="tantalar-series-running">
      <Loader size="sm" aria-hidden="true" className="tantalar-series-running__loader" />
      <div className="tantalar-series-running__text">
        {/* Announced once. The clock below stays out of the live region. */}
        <Text fw={600} role="status" aria-label={label} aria-busy="true">{label}</Text>
        <Text size="sm" c="dimmed" className="tantalar-series-running__elapsed">Running for <time>{elapsed}</time></Text>
      </div>
    </div>
    <Text size="sm" c="dimmed">You can keep browsing Tantalar. Check Activity for updates.</Text>
    <Group justify="flex-end"><Button onClick={onDone} data-autofocus>Continue in background</Button></Group>
  </Stack>;
}

const STATUS: Record<SeriesGroupOutcome["status"], string> = { matched: "Matched", unchanged: "Already matched", skipped: "Not changed", failed: "Failed" };

function GroupOutcome({ result, onDone }: { result: SeriesGroupResult; onDone: () => void }) {
  const notes = result.outcomes.filter(outcome => outcome.status === "skipped" || outcome.status === "failed" || outcome.reason && outcome.status === "matched");
  const summary = outcomeSummary(result);
  return <Stack gap="md">
    <div role="status">
      <Text fw={600}>{summary.head}</Text>
      {summary.counts ? <Text size="sm" c="dimmed">{summary.counts}</Text> : null}
    </div>
    {notes.length ? <ul className="tantalar-series-outcomes" aria-label="Files that need attention">
      {notes.map(outcome => <li key={outcome.fileId} data-status={outcome.status}>
        <span className="tantalar-series-scope__name" translate="no">{outcome.fileName}</span>
        <span className="tantalar-series-outcomes__status">{STATUS[outcome.status]}{outcome.episodeKey ? `, ${outcome.episodeKey}` : ""}</span>
        {outcome.reason ? <span className="tantalar-series-outcomes__reason">{outcome.reason}</span> : null}
        {/* A file that the group could not change is matched on its own, with its own episode number. */}
        {outcome.status === "skipped" || outcome.status === "failed" ? <Anchor href={matchingHref({ fileId: outcome.fileId })} size="sm" onClick={onDone}
          aria-label={`Match ${outcome.fileName} on its own`} className="tantalar-series-outcomes__action">Match this file</Anchor> : null}
      </li>)}
    </ul> : null}
    {result.warnings.map(warning => <Text key={warning} size="sm" c="var(--tantalar-color-warning)">{warning}</Text>)}
    <Group justify="flex-end"><Button onClick={onDone} data-autofocus>Done</Button></Group>
  </Stack>;
}
