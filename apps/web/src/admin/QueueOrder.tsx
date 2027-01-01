import { createContext, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Menu, Text } from "@mantine/core";
import { IconCircleGrid3x3Fill } from "symbols-react";
import type { CellContext } from "@tanstack/react-table";
import type { DownloadJob, QueueMoveRequest } from "../api";
import { stateLabel } from "../state-label";
import { headerOffset } from "../media/continuous";
import { slideChange, startRowDrag, type RowDrag } from "./queue-drag";

export const QUEUE_SORT = "queueOrder";
export const queuePosition = (job: DownloadJob) => job.queue && "position" in job.queue ? job.queue.position : undefined;
/** The value of the column. Rows without a place in a queue have none, so cards leave the field out. */
export const queueValue = (job: DownloadJob) => !job.queue ? "" : "position" in job.queue ? job.queue.position : "managedBy" in job.queue ? job.queue.managedBy : "unavailable";
const nameOf = (job: DownloadJob) => [job.media?.title ?? job.title, job.media?.episode].filter(Boolean).join(" ");

type Step = NonNullable<QueueMoveRequest["step"]>;
const STEPS: ReadonlyArray<{ step: Step; label: string; toFront: boolean }> = [
  { step: "first", label: "Start first", toFront: true },
  { step: "earlier", label: "Start earlier", toFront: true },
  { step: "later", label: "Start later", toFront: false },
  { step: "last", label: "Start last", toFront: false },
];

export interface QueueOrderControls {
  /** The rows are in queue order, so a drag shows the real result. */
  readonly sorted: "asc" | "desc" | null;
  readonly step: (job: DownloadJob, step: Step) => void;
}
export const QueueOrderContext = createContext<QueueOrderControls | null>(null);
export const QUEUE_HELP_ID = "tantalar-queue-order-help";

/** The place in the queue. It is also the handle: drag it, press it for a menu, or use the arrow keys. */
export function QueuePlaceCell({ row, table }: CellContext<DownloadJob, unknown>) {
  const { sorted, step } = useContext(QueueOrderContext)!;
  const [opened, setOpened] = useState(false);
  const job = row.original;
  if (!job.queue) return null;
  if (!("position" in job.queue)) {
    return <Text size="xs" c="dimmed" className="tantalar-queue-place__note">{"managedBy" in job.queue ? `Set in ${job.queue.managedBy}` : "Order not available"}</Text>;
  }
  const { position, total } = job.queue;
  const onKeyDown = (event: KeyboardEvent) => {
    if (opened || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    const up = event.key === "ArrowUp";
    // Up on the screen is later in a list that shows the last download first.
    step(job, up === (sorted !== "desc") ? "earlier" : "later");
  };
  return <Menu opened={opened} onChange={setOpened} position="bottom-start" withinPortal shadow="sm">
    <Menu.Target>
      <button type="button" className="tantalar-queue-place" data-queue-grip={job.jobId} data-engine={job.enginePluginId} data-draggable={sorted ?? undefined}
        aria-label={`Move ${nameOf(job)}, place ${position} of ${total} in the ${stateLabel(job.source)} queue`} aria-describedby={QUEUE_HELP_ID}
        title={sorted ? "Drag to move, or press for more" : "Press to move"} onKeyDown={onKeyDown}>
        <IconCircleGrid3x3Fill width={14} height={14} fill="currentColor" aria-hidden="true" />
        <span className="tantalar-queue-place__number">{position}</span>
      </button>
    </Menu.Target>
    <Menu.Dropdown>
      <Menu.Label>Place {position} of {total} in the {stateLabel(job.source)} queue</Menu.Label>
      {STEPS.map(({ step: next, label, toFront }) => <Menu.Item key={next} disabled={position === (toFront ? 1 : total)} onClick={() => step(job, next)}>{label}</Menu.Item>)}
      {!sorted ? <><Menu.Divider /><Menu.Item onClick={() => table.setSorting([{ id: QUEUE_SORT, desc: false }])}>Show queue order to drag</Menu.Item></> : null}
    </Menu.Dropdown>
  </Menu>;
}

interface Held {
  readonly ids: readonly string[];
  readonly jobs: ReadonlyMap<string, DownloadJob>;
}

/**
 * Moves of waiting downloads, by drag, menu and keyboard.
 *
 * During a drag, and until the server shows the new order, the rows keep the
 * order on the screen. Their progress still updates.
 */
export function useQueueOrder({ jobs, sorted, root, send, refresh, report }: {
  jobs: readonly DownloadJob[];
  sorted: "asc" | "desc" | null;
  root: RefObject<HTMLElement | null>;
  send: (jobId: string, move: QueueMoveRequest) => Promise<{ position: number; total: number }>;
  refresh: () => Promise<unknown>;
  report: (error: string | null) => void;
}) {
  const [held, setHeld] = useState<Held | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const drag = useRef<RowDrag | null>(null);
  const hint = useRef<HTMLElement | null>(null);
  const pending = useRef(0);
  const sends = useRef<Promise<unknown>>(Promise.resolve());
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; drag.current?.cancel(); hint.current?.remove(); }; }, []);

  const shown = useMemo(() => {
    if (!held) return jobs;
    const latest = new Map(jobs.map(job => [job.jobId, job]));
    return held.ids.map(id => ({ ...(latest.get(id) ?? held.jobs.get(id)!), queue: held.jobs.get(id)!.queue }));
  }, [held, jobs]);
  const shownRef = useRef(shown);
  shownRef.current = shown;

  /** A press, a drag or a drop is open now. */
  const busy = () => drag.current?.active === true;
  const rows = () => [...root.current?.querySelectorAll<HTMLElement>("tbody > tr, .tantalar-explorer__item") ?? []];
  const hold = (list: readonly DownloadJob[]) => setHeld({ ids: list.map(job => job.jobId), jobs: new Map(list.map(job => [job.jobId, job])) });
  /** Show the server's order again when no move is open. A row whose place differs slides there. */
  const release = () => {
    if (!live.current || busy() || pending.current) return;
    slideChange(rows, () => flushSync(() => setHeld(null)));
  };

  /** The waiting downloads of one engine on this page, first to start first. */
  const seenOf = (job: DownloadJob) => shownRef.current.filter(other => other.enginePluginId === job.enginePluginId && queuePosition(other) !== undefined)
    .sort((a, b) => queuePosition(a)! - queuePosition(b)!).map(other => other.jobId);

  const request = async (job: DownloadJob, move: QueueMoveRequest) => {
    pending.current += 1;
    report(null);
    const sent = sends.current.then(() => send(job.jobId, move));
    sends.current = sent.catch(() => undefined);
    try {
      const { position, total } = await sent;
      if (live.current) setAnnouncement(`${nameOf(job)} is now at place ${position} of ${total} in the ${stateLabel(job.source)} queue.`);
    } catch (error) {
      if (live.current) { report((error as Error).message); explainAt(job, (error as Error).message); }
    }
    if (live.current) await refresh().catch(() => undefined);
    pending.current -= 1;
  };

  const step = (job: DownloadJob, next: Step) => {
    const position = queuePosition(job);
    if (position === undefined || pending.current || busy()) return;
    const total = job.queue && "total" in job.queue ? job.queue.total : position;
    if (position === (next === "first" || next === "earlier" ? 1 : total)) return;
    void request(job, { step: next, seen: seenOf(job) }).then(() => {
      // The download can go to another page. Keep the keyboard in the list.
      requestAnimationFrame(() => {
        if (!live.current) return;
        const grip = root.current?.querySelector<HTMLElement>(`[data-queue-grip="${CSS.escape(job.jobId)}"]`);
        const active = document.activeElement;
        if (!active || active === document.body) (grip ?? root.current)?.focus({ preventScroll: !grip });
        // The row can move off the screen while it keeps the focus.
        if (grip && document.activeElement === grip) grip.scrollIntoView?.({ block: "nearest" });
      });
    });
  };

  const showHint = (text: string | null, x = 0, y = 0) => {
    if (!text) { hint.current?.remove(); hint.current = null; return; }
    if (!hint.current) {
      hint.current = document.createElement("div");
      hint.current.className = "tantalar-queue-hint";
      hint.current.setAttribute("role", "status");
      document.body.append(hint.current);
    }
    const box = hint.current;
    if (box.textContent !== text) box.textContent = text;
    box.style.transform = `translate3d(${Math.max(8, Math.min(x + 16, window.innerWidth - box.offsetWidth - 8))}px, ${Math.max(8, y - 22 - box.offsetHeight)}px, 0)`;
  };
  /** The notice is above the list. When it is off the screen, the reason also shows at the row for a short time. */
  const explainAt = (job: DownloadJob, text: string) => {
    const grip = root.current?.querySelector<HTMLElement>(`[data-queue-grip="${CSS.escape(job.jobId)}"]`);
    if (!grip || busy() && !drag.current!.settling || root.current!.getBoundingClientRect().top > headerOffset() + 60) return;
    const { left, top } = grip.getBoundingClientRect();
    showHint(text, left, top + 14);
    const shownHint = hint.current;
    setTimeout(() => { if (hint.current === shownHint) showHint(null); }, 7000);
  };

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    const grip = (event.target as HTMLElement).closest<HTMLElement>("[data-queue-grip]");
    if (!grip || !root.current?.contains(grip)) return;
    if (busy() && !drag.current!.settling) return;
    // A new drag does not wait for the last row to come to rest.
    drag.current?.finish();
    const jobId = grip.dataset.queueGrip;
    showHint(null);
    if (!sorted) {
      const { clientX, clientY, pointerId } = event;
      const stop = () => { window.removeEventListener("pointermove", pull); window.removeEventListener("pointerup", stop); window.removeEventListener("pointercancel", stop); };
      const pull = (next: globalThis.PointerEvent) => {
        if (!next.buttons) { stop(); return; }
        if (next.pointerId !== pointerId || Math.hypot(next.clientX - clientX, next.clientY - clientY) < 8) return;
        stop();
        // Rows in another order cannot show a place in the queue, so the pull opens the menu.
        if (grip.getAttribute("aria-expanded") !== "true") grip.click();
      };
      window.addEventListener("pointermove", pull);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
      return;
    }
    let job!: DownloadJob;
    let ids: string[] = [];
    let beside: { above?: HTMLElement; below?: HTMLElement } = {};
    let dropped: DownloadJob[] | null = null;
    drag.current = startRowDrag({
      event: event.nativeEvent, grip,
      onStart: () => {
        const current = shownRef.current.find(each => each.jobId === jobId);
        if (!current || queuePosition(current) === undefined) return null;
        job = current;
        const all = rows();
        const group = all.filter(row => row.querySelector<HTMLElement>("[data-queue-grip]")?.dataset.engine === job.enginePluginId);
        ids = group.map(row => row.querySelector<HTMLElement>("[data-queue-grip]")!.dataset.queueGrip!);
        beside = { above: all[all.indexOf(group[0]!) - 1], below: all[all.indexOf(group.at(-1)!) + 1] };
        hold(shownRef.current);
        return group;
      },
      onIdle: release,
      onOutside: (side, x, y) => {
        const next = side && beside[side];
        showHint(!next ? null : next.querySelector("[data-queue-grip]") ? "Each engine has its own queue" : (side === "above") === (sorted === "asc") ? "Started downloads stay first" : "Only waiting downloads can move", x, y);
      },
      onDrop: (from, to) => {
        const seen = seenOf(job);
        const order = [...ids];
        order.splice(to, 0, ...order.splice(from, 1));
        // Beside the last row that it passed: other pages and filtered rows keep their places.
        const later = (to > from) === (sorted === "asc");
        const target = ids[to]!;
        const byId = new Map(shownRef.current.map(each => [each.jobId, each]));
        const places = ids.map(id => byId.get(id)!.queue);
        const moved = order.map((id, index) => ({ ...byId.get(id)!, queue: places[index]! }));
        const slots = moved.values();
        dropped = shownRef.current.map(each => ids.includes(each.jobId) ? slots.next().value! : each);
        void request(job, { ...(later ? { after: target } : { before: target }), seen }).then(release);
      },
      onSettled: (clear) => {
        if (!live.current) { clear(); return; }
        const list = dropped;
        slideChange(rows, () => { if (list) flushSync(() => hold(list)); clear(); });
        release();
      },
    });
  };

  return { jobs: shown, step, onPointerDown, announcement };
}
