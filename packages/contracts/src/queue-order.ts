/**
 * Moves inside the queue of one built-in download engine.
 *
 * The engine starts downloads by saved position, lowest first. A move changes
 * only the order of the downloads that wait. Started downloads go before all
 * waiting ones, so a move never takes the slot of a running transfer.
 */
export interface QueueEntry {
  readonly id: string;
  readonly position: number;
  /** `started` holds a slot. `waiting` can move. `other` keeps its place: paused, failed or finished. */
  readonly kind: "started" | "waiting" | "other";
}

export type QueueStep = "first" | "earlier" | "later" | "last";
export const QUEUE_STEPS: readonly QueueStep[] = ["first", "earlier", "later", "last"];

export interface QueueMove {
  readonly downloadId: string;
  readonly step?: QueueStep;
  readonly before?: string;
  readonly after?: string;
  /** The waiting downloads in the order that the person saw. The move is refused when their order changed. */
  readonly seen?: readonly string[];
}

export interface QueueOrder {
  /** Downloads that hold a slot, in queue order. */
  readonly started: readonly string[];
  /** Downloads that wait, in the order in which the engine starts them. */
  readonly waiting: readonly string[];
}

export type QueueMoveResult =
  | ({ readonly moved: true } & QueueOrder)
  | { readonly moved: false; readonly reason: "not_waiting" | "target_not_waiting" | "order_changed" };

/** The order in which an engine starts its downloads. Equal positions fall back to the ID, so a reload cannot change it. */
export function byQueuePosition(a: Pick<QueueEntry, "id" | "position">, b: Pick<QueueEntry, "id" | "position">): number {
  return a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function queueOrder(entries: readonly QueueEntry[]): QueueOrder {
  const ordered = [...entries].sort(byQueuePosition);
  const ids = (kind: QueueEntry["kind"]) => ordered.filter(entry => entry.kind === kind).map(entry => entry.id);
  return { started: ids("started"), waiting: ids("waiting") };
}

/** Reads a move from an untrusted payload. Exactly one destination is necessary. */
export function parseQueueMove(input: Record<string, unknown>): QueueMove | null {
  const { downloadId, step, before, after, seen } = input;
  const id = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  if (!id(downloadId) || [step, before, after].filter(value => value !== undefined).length !== 1) return null;
  if (step !== undefined && !QUEUE_STEPS.includes(step as QueueStep)) return null;
  if ((before !== undefined && !id(before)) || (after !== undefined && !id(after))) return null;
  if (seen !== undefined && !(Array.isArray(seen) && seen.length <= 1000 && seen.every(id))) return null;
  return {
    downloadId,
    ...(step !== undefined ? { step: step as QueueStep } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(seen !== undefined ? { seen } : {}),
  };
}

/** The new position of every download, or the reason why nothing moves. */
export function moveInQueue(
  entries: readonly QueueEntry[],
  move: QueueMove,
): { positions: ReadonlyMap<string, number>; result: QueueMoveResult } {
  const refuse = (reason: Extract<QueueMoveResult, { moved: false }>["reason"]) =>
    ({ positions: new Map<string, number>(), result: { moved: false as const, reason } });
  const { started, waiting } = queueOrder(entries);
  if (!waiting.includes(move.downloadId)) return refuse("not_waiting");
  const target = move.before ?? move.after;
  if (target !== undefined && !waiting.includes(target)) return refuse("target_not_waiting");
  if (move.seen) {
    // Downloads that started or left since then, and new ones, do not change the order of the others.
    const seen = move.seen.filter(id => waiting.includes(id));
    const now = waiting.filter(id => seen.includes(id));
    if (seen.some((id, index) => id !== now[index])) return refuse("order_changed");
  }

  const next = waiting.filter(id => id !== move.downloadId);
  const from = waiting.indexOf(move.downloadId);
  const to = move.step === "first" ? 0
    : move.step === "earlier" ? Math.max(0, from - 1)
    : move.step === "later" ? Math.min(next.length, from + 1)
    : move.step === "last" ? next.length
    // A download dropped on itself stays where it is.
    : target === move.downloadId ? from
    : next.indexOf(target!) + (move.after !== undefined ? 1 : 0);
  next.splice(to, 0, move.downloadId);

  // Paused, failed and finished downloads keep their place between the waiting ones.
  const places = next.values();
  const rest = [...entries].filter(entry => entry.kind !== "started").sort(byQueuePosition)
    .map(entry => entry.kind === "waiting" ? places.next().value! : entry.id);
  const positions = new Map([...started, ...rest].map((id, index) => [id, index + 1]));
  return { positions, result: { moved: true, started, waiting: next } };
}
