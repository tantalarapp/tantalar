import { Button, Group, Modal, Stack, Text } from "@mantine/core";
import { countEpisodeBacklog, type EpisodeBacklog } from "@tantalar/contracts";
import type { ManagedMediaDetail, ManagedMediaItem, ManagedMediaPolicy } from "../api";
import { nameRows } from "../admin/bulk-actions";
import { serverNow } from "../server-clock";
import "./large-monitoring.css";

/** A series with this many past episodes without a file needs a confirmation before monitoring starts. */
export const LARGE_BACKLOG = 100;

type MonitorMode = ManagedMediaPolicy["monitorMode"];

/** Past episodes that monitoring would search for. A null count means that nobody knows it yet. */
export interface Backlog { readonly title: string; readonly count: number | null }

/** Both modes search for every past episode without a file. "future" and "none" never do. */
export const wantsPastEpisodes = (mode: string | undefined) => mode === "all" || mode === "missing";

/** The series already searches for its past episodes, so another save of its settings adds no requests. */
export const searchesPastEpisodes = (item: Pick<ManagedMediaItem, "monitored" | "monitorMode">) =>
  item.monitored && (item.monitorMode === undefined || wantsPastEpisodes(item.monitorMode));

const localDay = (time: number) => {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, "0")).join("-");
};

/**
 * The backlog that needs a warning, or undefined for a small one. An episode without an air date can be a past one,
 * so it makes the count unknown when it decides the result. A series without episodes has an unknown count too.
 */
export function largeBacklog(detail: ManagedMediaDetail, today = localDay(serverNow())): Backlog | undefined {
  return largeCount(detail.item.title, countEpisodeBacklog(detail.item.episodes, detail.files.map(file => file.itemKey), today));
}

/** The same decision from counts that the server made. No counts mean that nobody knows them. */
export function largeCount(title: string, counts: EpisodeBacklog | undefined): Backlog | undefined {
  if (!counts?.episodes) return { title, count: null };
  if (counts.past >= LARGE_BACKLOG) return { title, count: counts.past };
  return counts.past + counts.undated >= LARGE_BACKLOG ? { title, count: null } : undefined;
}

/** The list counts every episode, so a small total needs no request for the air dates. */
export const canHaveLargeBacklog = (item: ManagedMediaItem) => item.kind === "series"
  && (!item.episodeCount || item.episodeCount - (item.acquiredEpisodeCount ?? 0) >= LARGE_BACKLOG);

const pastEpisodes = (count: number) => `${count.toLocaleString()} past episodes without a file`;

/** One sentence that names each large series and its count. */
export function backlogSentence(backlogs: readonly Backlog[]): string {
  const [only] = backlogs;
  if (backlogs.length === 1 && only) {
    return only.count === null
      ? `The number of past episodes of “${only.title}” is not known yet, and it can be large.`
      : `“${only.title}” has ${pastEpisodes(only.count)}.`;
  }
  return `Past episodes without a file: ${nameRows(backlogs.map(({ title, count }) =>
    `“${title}” (${count === null ? "number not known yet" : count.toLocaleString()})`))}.`;
}

export const BACKLOG_EFFECT = "Tantalar searches your indexers for each episode. This can use up their request limits and stop other searches for a time.";
export const FUTURE_EFFECT = "Future episodes leaves out the episodes that already aired.";

/** Asks before a series starts to search for a large or unknown number of past episodes. */
export function LargeMonitoringDialog({ backlog, mode, verb, onChoose, onCancel }: {
  readonly backlog: Backlog | null;
  readonly mode: MonitorMode;
  /** The action that waits for the answer. */
  readonly verb: "Add" | "Save";
  readonly onChoose: (mode: MonitorMode) => void;
  readonly onCancel: () => void;
}) {
  return <Modal opened={backlog !== null} onClose={onCancel} zIndex={220} centered size={540}
    title={backlog?.count == null ? "Search for all past episodes?" : `Search for ${backlog.count.toLocaleString()} past episodes?`}
    closeButtonProps={{ "aria-label": "Close confirmation" }} classNames={{ title: "tantalar-confirm__title" }}>
    {backlog ? <Stack gap="md" data-testid="large-monitoring">
      <Text size="sm" style={{ overflowWrap: "anywhere" }}>{backlogSentence([backlog])} {BACKLOG_EFFECT}</Text>
      <Text size="sm">{FUTURE_EFFECT}</Text>
      <Group justify="flex-end" gap="xs" className="tantalar-large-monitoring__actions">
        <Button variant="default" data-autofocus onClick={onCancel}>Cancel</Button>
        <Button variant="default" onClick={() => onChoose(mode)}>{verb} with {mode === "missing" ? "missing" : "all"} episodes</Button>
        <Button onClick={() => onChoose("future")}>{verb} with future episodes</Button>
      </Group>
    </Stack> : null}
  </Modal>;
}
