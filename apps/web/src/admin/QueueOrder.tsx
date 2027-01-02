import { createContext, useContext, useEffect, useRef, useState, type RefObject } from "react";
import { ActionIcon, Text, Tooltip } from "@mantine/core";
import { IconArrowDown, IconArrowUp } from "symbols-react";
import type { CellContext } from "@tanstack/react-table";
import type { DownloadJob, QueueMoveRequest } from "../api";
import { stateLabel } from "../state-label";
import { headerOffset } from "../media/continuous";

export const QUEUE_SORT = "queueOrder";
export const queuePosition = (job: DownloadJob) => job.queue && "position" in job.queue ? job.queue.position : undefined;
/** The value of the column. Rows without a place in a queue have none, so cards leave the field out. */
export const queueValue = (job: DownloadJob) => !job.queue ? "" : "position" in job.queue ? job.queue.position : "managedBy" in job.queue ? job.queue.managedBy : "unavailable";
const nameOf = (job: DownloadJob) => [job.media?.title ?? job.title, job.media?.episode].filter(Boolean).join(" ");

type Direction = "up" | "down";
const ARROWS = [
  { direction: "up", label: "Move up", Icon: IconArrowUp },
  { direction: "down", label: "Move down", Icon: IconArrowDown },
] as const;

export interface QueueOrderControls {
  /** The list shows the last download to start at the top, so up on the screen is later in the queue. */
  readonly reversed: boolean;
  /** A move is not confirmed yet, or new rows load. Each move starts from the order on the screen. */
  readonly pending: boolean;
  /** The reason of a refused move, when the notice above the list is off the screen. */
  readonly refused: { readonly jobId: string; readonly message: string } | null;
  readonly move: (job: DownloadJob, direction: Direction) => void;
}
export const QueueOrderContext = createContext<QueueOrderControls | null>(null);

/** The place that one press gives, or `undefined` at the end of the queue. */
function nextStep(job: DownloadJob, direction: Direction, reversed: boolean): "earlier" | "later" | undefined {
  if (!job.queue || !("position" in job.queue)) return undefined;
  const earlier = (direction === "up") !== reversed;
  if (job.queue.position === (earlier ? 1 : job.queue.total)) return undefined;
  return earlier ? "earlier" : "later";
}

/** The place in the queue, with one button for each direction. */
export function QueuePlaceCell({ row }: CellContext<DownloadJob, unknown>) {
  const { reversed, pending, refused, move } = useContext(QueueOrderContext)!;
  const job = row.original;
  if (!job.queue) return null;
  if (!("position" in job.queue)) {
    return <Text size="xs" c="dimmed" className="tantalar-queue-place__note">{"managedBy" in job.queue ? `Set in ${job.queue.managedBy}` : "Order not available"}</Text>;
  }
  const { position, total } = job.queue;
  const reason = refused?.jobId === job.jobId ? refused.message : null;
  return <Tooltip label={reason} opened={reason !== null} multiline maw={280} position="top-start" withinPortal>
    <div role="group" className="tantalar-queue-place" data-queue-place={job.jobId} aria-label={`${nameOf(job)}, place ${position} of ${total} in the ${stateLabel(job.source)} queue`}>
      <span className="tantalar-queue-place__number">{position}</span>
      <span className="tantalar-queue-place__arrows">
        {ARROWS.map(({ direction, label, Icon }) => {
          const end = !nextStep(job, direction, reversed);
          // `aria-disabled` keeps the focus on the button at the end of the queue and during a move.
          return <Tooltip key={direction} label={label} position={direction === "up" ? "top" : "bottom"} openDelay={400} disabled={end || reason !== null} withinPortal>
            <ActionIcon variant="default" radius="sm" className="tantalar-queue-move" data-direction={direction} data-end={end || undefined} data-pending={pending || undefined}
              aria-label={`${label}: ${nameOf(job)}`} aria-disabled={end || pending} onClick={() => move(job, direction)}>
              <Icon aria-hidden="true" fill="currentColor" width={12} height={12} />
            </ActionIcon>
          </Tooltip>;
        })}
      </span>
    </div>
  </Tooltip>;
}

/** Moves of waiting downloads, one place for each press. The engine saves the order, and the list loads it again. */
export function useQueueOrder({ jobs, loading, reversed, root, send, refresh, report }: {
  jobs: readonly DownloadJob[];
  /** The rows are still those of the last sort, search or page. */
  loading: boolean;
  reversed: boolean;
  root: RefObject<HTMLElement | null>;
  send: (jobId: string, move: QueueMoveRequest) => Promise<{ position: number; total: number }>;
  refresh: () => Promise<unknown>;
  report: (error: string | null) => void;
}) {
  const [pending, setPending] = useState(false);
  const [refused, setRefused] = useState<QueueOrderControls["refused"]>(null);
  const [announcement, setAnnouncement] = useState("");
  // A second press can come before the buttons render as pending.
  const sending = useRef(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    if (!refused) return;
    const timer = setTimeout(() => setRefused(null), 7000);
    return () => clearTimeout(timer);
  }, [refused]);

  /** The waiting downloads of one engine on this page, first to start first. */
  const seenOf = (job: DownloadJob) => jobs.filter(other => other.enginePluginId === job.enginePluginId && queuePosition(other) !== undefined)
    .sort((a, b) => queuePosition(a)! - queuePosition(b)!).map(other => other.jobId);

  /** The row can lose the focus when it changes places, or go to another page. Keep the keyboard in the list. */
  const keepFocus = (job: DownloadJob, direction: Direction) => {
    if (!live.current) return;
    const button = root.current?.querySelector<HTMLElement>(`[data-queue-place="${CSS.escape(job.jobId)}"] [data-direction="${direction}"]`);
    const active = document.activeElement;
    if (!active || active === document.body) (button ?? root.current)?.focus({ preventScroll: true });
    // The row can move off the screen while it keeps the focus.
    if (button && document.activeElement === button) button.scrollIntoView?.({ block: "nearest" });
  };

  const move = async (job: DownloadJob, direction: Direction) => {
    const step = nextStep(job, direction, reversed);
    if (!step || loading || sending.current) return;
    sending.current = true;
    setPending(true);
    setRefused(null);
    report(null);
    try {
      const { position, total } = await send(job.jobId, { step, seen: seenOf(job) });
      if (live.current) setAnnouncement(`${nameOf(job)} is now at place ${position} of ${total} in the ${stateLabel(job.source)} queue.`);
    } catch (error) {
      if (live.current) {
        const { message } = error as Error;
        report(message);
        if (root.current && root.current.getBoundingClientRect().top <= headerOffset() + 60) setRefused({ jobId: job.jobId, message });
      }
    }
    if (live.current) await refresh().catch(() => undefined);
    sending.current = false;
    if (!live.current) return;
    setPending(false);
    requestAnimationFrame(() => keepFocus(job, direction));
  };

  return { pending: pending || loading, refused, announcement, move: (job: DownloadJob, direction: Direction) => void move(job, direction) };
}
