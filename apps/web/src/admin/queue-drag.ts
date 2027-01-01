/**
 * Direct drag of a row in its list.
 *
 * The real row follows the pointer without easing, and its neighbours slide
 * to show the free place. All places come from the layout without transforms,
 * read again in each frame. So a row that slides never changes the target, and
 * a row that gets a new height during the drag does not make a jump.
 */
import { headerOffset, scroller } from "../media/continuous";

export interface RowBox { readonly top: number; readonly left: number; readonly width: number; readonly height: number }
interface Shift { readonly x: number; readonly y: number }

const START_PX = 4;
/** The pointer must go back this far before a neighbour returns, so a hand that shakes on a border changes nothing. */
const HOLD_PX = 6;
const SLIDE_MS = 220;
const SLIDE_EASE = "cubic-bezier(0.2, 0, 0, 1)";
const SLIDE_ID = "queue-slide";
const EDGE_PX = 72;
const EDGE_SPEED = 0.9; // px per ms at the edge itself
const EDGE_RAMP_MS = 140;

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
const inColumns = (rows: readonly RowBox[]) => rows.some((row, index) => index > 0 && (Math.abs(row.top - rows[index - 1]!.top) < 1 || Math.abs(row.left - rows[index - 1]!.left) > 1));

/** The place that a dragged row takes now. `current` is its place in the last frame. */
export function dragPlace(rows: readonly RowBox[], from: number, at: { top: number; left: number }, current: number): number {
  const own = rows[from]!;
  if (inColumns(rows)) {
    const x = at.left + own.width / 2, y = at.top + own.height / 2;
    const distance = (row: RowBox) => Math.hypot(row.left + row.width / 2 - x, row.top + row.height / 2 - y);
    let place = current;
    let best = distance(rows[current]!) - HOLD_PX;
    rows.forEach((row, index) => { const next = distance(row); if (next < best) { best = next; place = index; } });
    return place;
  }
  let place = from;
  const middle = (index: number) => rows[index]!.top + rows[index]!.height / 2;
  const hold = (index: number) => Math.min(HOLD_PX, rows[index]!.height / 4);
  // The edge that moves forward decides, so a short row and a tall row change places at the same feeling.
  for (let i = from + 1; i < rows.length && at.top + own.height > middle(i) + (current >= i ? -hold(i) : hold(i)); i++) place = i;
  for (let i = from - 1; i >= 0 && at.top < middle(i) + (current <= i ? hold(i) : -hold(i)); i--) place = i;
  return place;
}

/** How far each row is from its own place when the row `from` takes the place `to`. */
export function dragShifts(rows: readonly RowBox[], from: number, to: number): Shift[] {
  const columns = inColumns(rows);
  const own = rows[from]!;
  const target = rows[to]!;
  return rows.map((row, index) => {
    const step = index > from && index <= to ? -1 : index < from && index >= to ? 1 : 0;
    if (index === from) {
      if (columns) return { x: target.left - own.left, y: target.top - own.top };
      return { x: 0, y: to > from ? target.top + target.height - own.top - own.height : target.top - own.top };
    }
    if (!step) return { x: 0, y: 0 };
    if (columns) return { x: rows[index + step]!.left - row.left, y: rows[index + step]!.top - row.top };
    const gap = step < 0 ? rows[from + 1]!.top - own.top - own.height : own.top - rows[from - 1]!.top - rows[from - 1]!.height;
    return { x: 0, y: step * (own.height + gap) };
  });
}

/** Change the list, then let each row slide from the place where it was. */
export function slideChange(rows: () => readonly HTMLElement[], change: () => void): void {
  const before = new Map(rows().map(row => [row, row.getBoundingClientRect()]));
  change();
  if (reducedMotion()) return;
  for (const row of rows()) {
    const old = before.get(row);
    if (!old || typeof row.animate !== "function") continue;
    // The old place already includes a slide that still runs. The new slide continues from there.
    for (const running of row.getAnimations()) if (running.id === SLIDE_ID) running.cancel();
    const now = row.getBoundingClientRect();
    const x = old.left - now.left, y = old.top - now.top;
    if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) continue;
    row.animate([{ transform: `translate3d(${x}px, ${y}px, 0)` }, { transform: "none" }], { id: SLIDE_ID, duration: SLIDE_MS, easing: SLIDE_EASE });
  }
}

export interface RowDrag {
  /** Stop without a move. The row returns from where it is. */
  cancel: () => void;
  /** End a running return or drop at once, for example because the next drag starts. */
  finish: () => void;
  readonly settling: boolean;
  /** False after a press without a drag, and when everything is at rest. */
  readonly active: boolean;
}

export function startRowDrag({ event, grip, onStart, onIdle, onDrop, onSettled, onOutside }: {
  event: PointerEvent;
  grip: HTMLElement;
  /**
   * The drag begins. The answer is the rows that can change places now, in the order on the screen. The list can
   * change between the press and the first movement: an answer of `null`, or without the row of the grip, stops the drag.
   */
  onStart: () => readonly HTMLElement[] | null;
  /** The press ended without a drag. */
  onIdle: () => void;
  /** The pointer let go. The row still moves to its place. */
  onDrop: (from: number, to: number) => void;
  /** The row is at its place. `clear` removes the transforms, after the list has the new order. */
  onSettled: (clear: () => void) => void;
  /** The pointer is over rows that cannot change places with this one, or `null` when it is back. */
  onOutside: (side: "above" | "below" | null, x: number, y: number) => void;
}): RowDrag {
  let rows: readonly HTMLElement[] = [];
  let from = -1;
  let row!: HTMLElement;
  const { pointerId, clientX, clientY } = event;
  let x = clientX, y = clientY;
  let grab = { x: 0, y: 0 };
  let phase: "ready" | "drag" | "settle" | "done" = "ready";
  let place = -1;
  let frame = 0, last = 0, speed = 0, timer = 0;
  let page: Element = document.documentElement;

  const parent = () => row.offsetParent as HTMLElement;
  const boxes = (): RowBox[] => rows.map(each => ({ top: each.offsetTop, left: each.offsetLeft, width: each.offsetWidth, height: each.offsetHeight }));
  const put = (each: HTMLElement, { x: dx, y: dy }: Shift) => {
    const value = dx || dy ? `translate3d(${dx}px, ${dy}px, 0)` : "";
    if (each.style.transform !== value) each.style.transform = value;
  };

  const scrollEdge = (elapsed: number, all: readonly RowBox[]) => {
    const view = page === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : page.getBoundingClientRect();
    const top = Math.max(view.top, headerOffset()), bottom = Math.min(view.bottom, window.innerHeight);
    const start = parent().getBoundingClientRect().top;
    const end = all.at(-1)!;
    // Deeper in the edge is faster. Scroll only while a place of this queue is out of view.
    const depth = (distance: number) => Math.max(0, Math.min(1, 1 - distance / EDGE_PX)) ** 2;
    const wanted = start + all[0]!.top < top ? -depth(y - top) : 0;
    const target = (wanted || (start + end.top + end.height > bottom ? depth(bottom - y) : 0)) * EDGE_SPEED;
    speed += (target - speed) * Math.min(1, elapsed / EDGE_RAMP_MS);
    if (Math.abs(speed) < 0.01) { if (!target) speed = 0; return; }
    page.scrollBy({ top: speed * elapsed, behavior: "instant" });
  };

  const update = (now: number) => {
    if (phase !== "drag") return;
    if (rows.some(each => !each.isConnected || !each.offsetParent)) { cancel(); return; }
    const all = boxes();
    scrollEdge(last ? Math.min(50, now - last) : 0, all);
    last = now;
    const own = all[from]!;
    const base = parent().getBoundingClientRect();
    const lows = all.map(each => each.top), highs = all.map(each => each.top + each.height);
    const wanted = y - grab.y - base.top;
    const top = Math.max(Math.min(...lows), Math.min(wanted, Math.max(...highs) - own.height));
    const left = inColumns(all)
      ? Math.max(Math.min(...all.map(each => each.left)), Math.min(x - grab.x - base.left, Math.max(...all.map(each => each.left + each.width)) - own.width))
      : own.left;
    place = dragPlace(all, from, { top, left }, place);
    dragShifts(all, from, place).forEach((shift, index) => { if (index !== from) put(rows[index]!, shift); });
    put(row, { x: left - own.left, y: top - own.top });
    const over = wanted - top;
    onOutside(Math.abs(over) < own.height / 2 ? null : over < 0 ? "above" : "below", x, y);
    frame = requestAnimationFrame(update);
  };

  const begin = () => {
    rows = onStart() ?? [];
    from = place = rows.findIndex(each => each.contains(grip));
    if (from < 0) { cancel(); return; }
    row = rows[from]!;
    phase = "drag";
    // The row moves from the point where the start distance ends. So it makes no jump at the start, and a fast
    // first movement does not leave it behind the pointer.
    const start = START_PX / Math.max(START_PX, Math.hypot(x - clientX, y - clientY));
    const seen = rows.map(each => each.getBoundingClientRect());
    grab = { x: clientX + (x - clientX) * start - seen[from]!.left, y: clientY + (y - clientY) * start - seen[from]!.top };
    // A row can still slide from the last move. Its animation would hide the drag, so the drag takes over at the same point.
    for (const each of rows) for (const slide of each.getAnimations?.() ?? []) if (slide.id === SLIDE_ID) slide.cancel();
    rows.forEach((each, index) => { const rest = each.getBoundingClientRect(); put(each, { x: seen[index]!.left - rest.left, y: seen[index]!.top - rest.top }); });
    row.getBoundingClientRect();
    page = scroller(row);
    grip.setPointerCapture(pointerId);
    row.dataset.queueDrag = "held";
    for (const each of rows) if (each !== row) each.dataset.queueDrag = "neighbour";
    document.documentElement.dataset.queueDragging = "";
    frame = requestAnimationFrame(update);
  };

  const unlisten = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", lost);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("blur", cancel);
    grip.removeEventListener("lostpointercapture", lost);
    if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
    delete document.documentElement.dataset.queueDragging;
  };

  const settle = (to: number) => {
    phase = "settle";
    onOutside(null, x, y);
    const shifts = dragShifts(boxes(), from, to);
    row.dataset.queueDrag = "settle";
    // The transition starts from the place on the screen, also when the pointer let go in the middle of a slide.
    row.getBoundingClientRect();
    shifts.forEach((shift, index) => put(rows[index]!, shift));
    if (reducedMotion()) finish();
    else timer = window.setTimeout(finish, SLIDE_MS + 20);
  };

  function finish() {
    if (phase !== "settle") return;
    phase = "done";
    clearTimeout(timer);
    onSettled(() => {
      for (const each of rows) { delete each.dataset.queueDrag; each.style.transform = ""; }
    });
  }

  function cancel() {
    if (phase === "drag") { unlisten(); settle(from); }
    else if (phase === "ready") { unlisten(); phase = "done"; onIdle(); }
  }
  function move(next: PointerEvent) {
    if (next.pointerId !== pointerId) return;
    x = next.clientX;
    y = next.clientY;
    if (phase === "ready" && Math.hypot(x - clientX, y - clientY) >= START_PX) begin();
  }
  function up(next: PointerEvent) {
    if (next.pointerId !== pointerId) return;
    if (phase !== "drag") { cancel(); return; }
    x = next.clientX;
    y = next.clientY;
    update(performance.now());
    if (phase !== "drag") return;
    unlisten();
    // The browser sends a click after the drag. It must not open the menu of the grip.
    const stop = (click: Event) => { click.stopPropagation(); click.preventDefault(); };
    window.addEventListener("click", stop, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", stop, true), 0);
    if (place !== from) onDrop(from, place);
    settle(place);
  }
  function lost(next: PointerEvent) { if (next.pointerId === pointerId) cancel(); }
  function key(next: KeyboardEvent) {
    if (next.key !== "Escape" || phase !== "drag") return;
    next.preventDefault();
    next.stopPropagation();
    // Escape can precede mouse-up by any length of time. Ignore the click from
    // this press only, even if the row has already returned to its place.
    const pending = new AbortController();
    grip.addEventListener("pointerdown", () => pending.abort(), { signal: pending.signal });
    grip.addEventListener("click", click => {
      if (!click.detail) return; // Keyboard activation.
      pending.abort();
      click.preventDefault();
      click.stopPropagation();
    }, { capture: true, signal: pending.signal });
    cancel();
  }

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", lost);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", cancel);
  grip.addEventListener("lostpointercapture", lost);
  return { cancel, finish, get settling() { return phase === "settle"; }, get active() { return phase !== "done"; } };
}
