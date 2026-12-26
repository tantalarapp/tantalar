/**
 * A series group match runs as a React Query mutation, so it keeps running
 * when the dialog closes or the page changes. The dialog and the header
 * Activity panel read the same mutation state. The server can take minutes
 * for a large show, and it sends no progress, so the state shows the target,
 * the file count and the elapsed time, never a percentage.
 */
import { useMutation, useMutationState, useQueryClient, type Mutation, type MutationState, type QueryClient } from "@tanstack/react-query";
import { api, type ManagedMediaItem, type MediaSearchCandidate, type SeriesGroupFile, type SeriesGroupResult } from "../api";
import { show } from "../notifications";
import { refreshMatches } from "../shell/catalog-rematch";
import { addUnmonitored } from "../shell/IdentifyFile";

export const SERIES_MATCH_KEY = ["media", "series-group-match"] as const;

export interface SeriesMatchJob {
  /** The card's file. The server rebuilds the group from it. */
  readonly fileId: string;
  readonly unmatchedOnly?: boolean;
  readonly files: readonly SeriesGroupFile[];
  readonly candidate: MediaSearchCandidate;
  /** The managed series, or undefined: the job adds it unmonitored first. */
  readonly managed: ManagedMediaItem | undefined;
  /** Files with one episode number: the files that the server can change. */
  readonly count: number;
}

export type SeriesMatchState = MutationState<SeriesGroupResult, Error, SeriesMatchJob> & { readonly mutationId: number };

export const fileCount = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
export const matchingLabel = (job: SeriesMatchJob) => `Matching ${fileCount(job.count)} to ${job.candidate.title}`;

/** The client stopped waiting after its request timeout. The server can still finish the match. */
export const isTimeout = (error: unknown) => (error as { code?: string } | null)?.code === "timeout";

export function failureMessage(error: unknown): string {
  if (isTimeout(error)) return "Tantalar stopped waiting for an answer. The server can still be matching these files. Wait a few minutes, then open Correct match again to see the current files.";
  return error instanceof Error && error.message ? error.message : "The files could not be matched.";
}

/** The finished counts in sentences, for the dialog and for Activity. */
export function outcomeSummary(result: SeriesGroupResult): { head: string; counts: string } {
  const counts = [
    result.unchanged ? `${fileCount(result.unchanged)} already matched` : "",
    result.skipped ? `${fileCount(result.skipped)} not changed` : "",
    result.failed ? `${fileCount(result.failed)} failed` : "",
  ].filter(Boolean).join(", ");
  return {
    head: result.matched ? `${fileCount(result.matched)} now ${result.matched === 1 ? "plays" : "play"} as ${result.title}` : "No files were changed",
    counts,
  };
}

const select = (mutation: Mutation<unknown, Error, unknown, unknown>) =>
  ({ ...(mutation.state as MutationState<SeriesGroupResult, Error, SeriesMatchJob>), mutationId: mutation.mutationId }) as SeriesMatchState;

/** Every series match that is still in the cache, oldest first. */
export function useSeriesMatches(): readonly SeriesMatchState[] {
  return useMutationState({ filters: { mutationKey: SERIES_MATCH_KEY }, select });
}

const covers = (job: SeriesMatchJob | undefined, fileIds: ReadonlySet<string>) =>
  !!job && (fileIds.has(job.fileId) || job.files.some(file => fileIds.has(file.fileId)));

/** The latest match that includes this file: pending, finished or failed. */
export function latestFor(states: readonly SeriesMatchState[], fileId: string, group?: readonly SeriesGroupFile[]): SeriesMatchState | undefined {
  const ids = new Set([fileId]);
  if (group) {
    const members = new Set(group.map(file => file.fileId));
    const pending = states.find(state => state.status === "pending" && covers(state.variables, members));
    if (pending) return pending;
  }
  return states.filter(state => covers(state.variables, ids)).at(-1);
}

/** Start a group match. A second start is ignored while a match of the same files runs. */
export function useStartSeriesMatch() {
  const client = useQueryClient();
  // Account changes remove these mutations. A late response belongs to the old account.
  const active = (job: SeriesMatchJob) => client.getMutationCache().find({ mutationKey: SERIES_MATCH_KEY, predicate: entry => entry.state.variables === job });
  const mutation = useMutation<SeriesGroupResult, Error, SeriesMatchJob>({
    mutationKey: SERIES_MATCH_KEY,
    mutationFn: async job => {
      const managed = job.managed ?? (await addUnmonitored(job.candidate)).item;
      if (!active(job)) throw new Error("The account changed before the match started.");
      // The person chose the series, so file numbers that it does not list become local episodes.
      return job.unmatchedOnly
        ? api.matchSeriesGroup(managed.id, job.fileId, job.files, { unmatchedOnly: true, allowLocalEpisodes: true })
        : api.matchSeriesGroup(managed.id, job.fileId, job.files, { allowLocalEpisodes: true });
    },
    // These callbacks belong to the mutation, so they also run after the dialog closed.
    onSuccess: (result, job) => {
      if (!active(job)) return;
      const summary = outcomeSummary(result);
      show({
        key: `series-match:${job.fileId}`,
        severity: result.failed || result.warnings.length ? "warning" : "success",
        title: `Match to ${result.title} finished`,
        message: [summary.head, summary.counts.replace(/^./, first => first.toUpperCase())].filter(Boolean).map(sentence => /[.!?]$/.test(sentence) ? sentence : `${sentence}.`).join(" "),
      });
    },
    onError: (error, job) => {
      if (!active(job)) return;
      show(isTimeout(error)
        ? { key: `series-match:${job.fileId}`, severity: "warning", title: `${matchingLabel(job)} took too long`, message: failureMessage(error) }
        : { key: `series-match:${job.fileId}`, severity: "error", title: `${matchingLabel(job)} failed`, message: failureMessage(error) });
    },
    // A failed match can still have added the series, and a 409 means the group changed: reload both.
    onSettled: async (result, _error, job) => {
      if (!active(job)) return;
      await refreshMatches(client, result?.outcomes.filter(file => file.status === "matched").map(file => file.fileId) ?? []);
    },
  });
  return (job: SeriesMatchJob) => {
    const ids = new Set(job.files.map(file => file.fileId).concat(job.fileId));
    const running = client.isMutating({ mutationKey: SERIES_MATCH_KEY, predicate: other => covers(other.state.variables as SeriesMatchJob | undefined, ids) });
    if (!running) mutation.mutate(job);
  };
}

/** On dialog close, dismiss completed attempts for this file. On account change, detach all series matches. */
export function clearSeriesMatches(client: QueryClient, fileId?: string) {
  const cache = client.getMutationCache();
  const ids = fileId === undefined ? null : new Set([fileId]);
  for (const match of cache.findAll({ mutationKey: SERIES_MATCH_KEY })) {
    if (!ids || (match.state.status !== "pending" && covers(match.state.variables as SeriesMatchJob | undefined, ids))) {
      cache.remove(match);
    }
  }
}
