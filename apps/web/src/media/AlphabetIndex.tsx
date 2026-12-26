import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { scroller } from "./continuous";
import "./alphabet-index.css";

/** "#" holds every title that does not start with A–Z after accent folding. */
export const INITIALS = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"] as const;
const ENTRIES = INITIALS;

export function initialPhrase(initial: string): string {
  return initial === "#" ? "a number or symbol" : initial;
}

// The rail is the buttons' offset parent; it can scroll on short screens.
// The 48px bubble stays inside the rail's visible height.
const bubbleTop = (button?: HTMLElement | null, rail?: HTMLElement | null) => {
  if (!button || !rail) return 0;
  const centre = button.offsetTop + button.offsetHeight / 2 - rail.scrollTop;
  return Math.min(Math.max(centre, 24), Math.max(24, rail.clientHeight - 24));
};

const entryLabel = (entry: string) => `Titles starting with ${initialPhrase(entry)}`;

/** While a drag passes letters, the catalogue jumps at most this often; the last letter always lands. */
const SCRUB_INTERVAL = 120;

interface Scrub {
  pointerId: number;
  /** The entry under the pointer, usable or not. */
  index: number;
  /** The entry pressed; a release without a drag jumps to it. */
  start: number;
  /** A finger or pen shows the bubble on contact. */
  touch: boolean;
  /** The last usable entry passed; the catalogue shows it. */
  shown: number | null;
  startY: number;
  moved: boolean;
  /** Where the strip sat on screen at the start of the drag. */
  anchorTop: number;
  /** How far the strip is moved back to that place. */
  shift: number;
}

/**
 * Vertical A–Z index on the right of Movies and Series. It jumps
 * inside the full sorted result; it never filters it. The letter of the rows
 * at the top of the screen is marked as current. Letters with no titles are
 * disabled. One tab stop: arrow keys, Home, End and letter keys move the
 * focus; Enter or Space jumps. Holding a mouse button or a finger on the
 * strip and dragging along it moves the catalogue with the letter under it,
 * up and down, before release. Wheel and trackpad scrolling over the strip
 * scrolls the catalogue.
 */
export function AlphabetIndex({ current, available, onJump, label, unavailableReason }: {
  /** The initial of the rows at the top of the screen. */
  current: string | null;
  /** Initials that have titles; null when the sort has no letter order. */
  available: ReadonlySet<string> | null;
  onJump: (initial: string) => void;
  label: string;
  /** Why no letter can be used, for example a sort by year. */
  unavailableReason?: string;
}) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const rail = useRef<HTMLDivElement>(null);
  const reasonId = useId();
  const selected = Math.max(0, ENTRIES.indexOf(current as (typeof ENTRIES)[number]));
  const usable = (entry: string | undefined) => Boolean(entry && available?.has(entry));
  const pick = (entry: string | undefined) => { if (entry && usable(entry)) onJump(entry); };
  const [focus, setFocus] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const scrub = useRef<Scrub | null>(null);
  const skipClickUntil = useRef(0);
  const tabStop = focus ?? selected;
  // Jumps during a drag: the newest wins, and they leave at most every SCRUB_INTERVAL.
  const jumpRef = useRef(onJump);
  jumpRef.current = onJump;
  const pacing = useRef<{ last: number; sent: string | null; timer: number }>({ last: 0, sent: null, timer: 0 });
  useEffect(() => () => window.clearTimeout(pacing.current.timer), []);
  const holder = useRef<HTMLDivElement>(null);

  /**
   * Keep the strip still on screen during a drag. A jump scrolls the page,
   * and before the strip sticks under the header it would slide up under the
   * pointer and pick a later letter. It settles in its place at release.
   */
  const pin = () => {
    const state = scrub.current;
    const element = holder.current;
    if (!state || !element) return;
    const natural = element.getBoundingClientRect().top - state.shift;
    state.shift = state.anchorTop - natural;
    element.style.transform = Math.abs(state.shift) < 0.5 ? "" : `translateY(${state.shift}px)`;
  };
  useEffect(() => {
    // Scroll events run before the frame is painted, so the strip never shows in its moved place.
    const onScroll = () => pin();
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, []);

  // The wheel over the strip scrolls the catalogue, also when the strip itself
  // can scroll on a short screen. Pinch and ctrl-wheel zoom stay with the browser.
  useEffect(() => {
    const box = rail.current;
    if (!box) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaY === 0) return;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? window.innerHeight : 1;
      event.preventDefault();
      scroller(box).scrollBy({ top: event.deltaY * unit, left: 0, behavior: "instant" as ScrollBehavior });
    };
    box.addEventListener("wheel", onWheel, { passive: false });
    return () => box.removeEventListener("wheel", onWheel);
  }, []);

  // On a short screen the strip scrolls: keep the current letter in view as the catalogue moves.
  useEffect(() => {
    const box = rail.current;
    const button = buttons.current[selected];
    if (!box || !button || scrub.current || box.scrollHeight <= box.clientHeight + 1) return;
    if (button.offsetTop < box.scrollTop) box.scrollTop = button.offsetTop;
    else if (button.offsetTop + button.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = button.offsetTop + button.offsetHeight - box.clientHeight;
  }, [selected]);

  const move = (index: number) => {
    const next = Math.min(ENTRIES.length - 1, Math.max(0, index));
    setFocus(next);
    buttons.current[next]?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    skipClickUntil.current = 0;
    const current = tabStop;
    const key = event.key;
    if (key === "ArrowDown" || key === "ArrowRight") move(current + 1);
    else if (key === "ArrowUp" || key === "ArrowLeft") move(current - 1);
    else if (key === "Home") move(0);
    else if (key === "End") move(ENTRIES.length - 1);
    else if (/^[a-z#]$/i.test(key) && !event.altKey && !event.ctrlKey && !event.metaKey) move(ENTRIES.indexOf(key.toUpperCase() as (typeof ENTRIES)[number]));
    else return;
    event.preventDefault();
  };

  /** Send the newest letter of a drag, no more often than SCRUB_INTERVAL; `now` sends it at once. */
  const sendJump = (entry: string, now = false) => {
    const pace = pacing.current;
    window.clearTimeout(pace.timer);
    if (entry === pace.sent) return;
    const wait = now ? 0 : pace.last + SCRUB_INTERVAL - performance.now();
    const send = () => { pace.last = performance.now(); pace.sent = entry; jumpRef.current(entry); };
    if (wait <= 0) send();
    else pace.timer = window.setTimeout(send, wait);
  };

  /** Scroll the strip, not the page, so that a button is in view. */
  const reveal = (box: HTMLElement, index: number) => {
    const button = buttons.current[index];
    if (button) box.scrollTop = Math.min(Math.max(box.scrollTop, button.offsetTop + button.offsetHeight - box.clientHeight), button.offsetTop);
  };

  /**
   * The entry at the pointer's height. Only the height counts, so the pointer
   * can drift sideways off the strip. The strip is measured at each move: a
   * jump scrolls the page, and the strip moves up when it starts to stick
   * under the header.
   */
  const entryAt = (state: Scrub, event: PointerEvent) => {
    const box = rail.current;
    if (!box) return state.index;
    const { top, bottom, left, width } = box.getBoundingClientRect();
    // Before the page scrolls, part of the sticky strip can sit below the fold.
    const visibleBottom = Math.min(bottom, window.innerHeight);
    const scrolls = box.scrollHeight > box.clientHeight + 1;
    if (scrolls) {
      // On a short screen the strip scrolls, so a drag spreads # to Z
      // over its visible height and scrolls the shown letter into view.
      const height = Math.max(1, visibleBottom - top);
      const index = Math.min(ENTRIES.length - 1, Math.max(0, Math.floor((event.clientY - top) / height * ENTRIES.length)));
      reveal(box, index);
      return index;
    }
    // Otherwise the drag takes the letter beside the pointer, read at the strip's centre line.
    if (event.clientY >= top && event.clientY < visibleBottom) {
      const hit = document.elementFromPoint(left + width / 2, event.clientY)?.closest<HTMLElement>("[data-index-entry]");
      if (hit && box.contains(hit)) return Number(hit.dataset.indexEntry);
    }
    // Past either end the nearest letter is taken.
    const y = event.clientY - top + box.scrollTop;
    const found = buttons.current.findIndex(button => button && y < button.offsetTop + button.offsetHeight);
    const index = found < 0 ? ENTRIES.length - 1 : found;
    return index;
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (scrub.current) return;
    skipClickUntil.current = 0;
    // Only the primary mouse button drags; other buttons keep their browser meaning.
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const hit = (event.target as Element).closest<HTMLElement>("[data-index-entry]");
    if (!hit) return;
    const index = Number(hit.dataset.indexEntry);
    const touch = event.pointerType !== "mouse";
    // The strip keeps the pointer until release, also when it drifts off the
    // strip, so a release anywhere ends the drag.
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Synthetic pointers cannot be captured. */ }
    // Capture the position the viewer pressed, even during release easing.
    // Disable the transition before measuring the untransformed position.
    const anchorTop = holder.current?.getBoundingClientRect().top ?? 0;
    if (holder.current) {
      holder.current.dataset.scrubbing = "true";
      holder.current.style.transform = "";
    }
    scrub.current = { pointerId: event.pointerId, index, start: index, shown: null, startY: event.clientY, moved: false, touch, anchorTop, shift: 0 };
    pin();
    pacing.current.sent = null;
    // A finger hides the letter, so the bubble shows it at once; a mouse click needs no bubble.
    if (touch && usable(ENTRIES[index])) setPreview(index);
  };
  const cancelScrub = () => {
    scrub.current = null;
    if (holder.current) delete holder.current.dataset.scrubbing;
    // The next frame, without data-scrubbing, lets the strip ease into its place.
    requestAnimationFrame(() => { if (!scrub.current && holder.current) holder.current.style.transform = ""; });
    window.clearTimeout(pacing.current.timer);
    setPreview(null);
  };
  /** A cancelled pointer, or one the strip lost, ends its drag without a jump. */
  const dropScrub = (event: PointerEvent<HTMLDivElement>) => { if (scrub.current?.pointerId === event.pointerId) cancelScrub(); };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = scrub.current;
    if (!state || state.pointerId !== event.pointerId) return;
    // A missed release (for example outside the window) must not leave a drag that follows hover.
    if (!state.touch && (event.buttons & 1) === 0) { cancelScrub(); return; }
    pin();
    // Allow small movements during a tap or click before the drag starts.
    if (!state.moved) {
      if (Math.abs(event.clientY - state.startY) < 5) return;
      state.moved = true;
      state.index = -1; // The drag shows the letter it starts on.
    }
    const index = entryAt(state, event);
    if (index === state.index) return;
    state.index = index;
    // Letters without titles are passed over: the last usable letter stays shown.
    if (!usable(ENTRIES[index])) return;
    state.shown = index;
    setPreview(index);
    sendJump(ENTRIES[index]!);
  };
  const endScrub = (event: PointerEvent<HTMLDivElement>) => {
    const state = scrub.current;
    if (!state || state.pointerId !== event.pointerId) return;
    cancelScrub();
    // The strip holds the pointer, so the click would reach the strip, not the
    // button: the release jumps here and the click that follows is dropped.
    skipClickUntil.current = performance.now() + 500;
    if (!state.moved) pick(ENTRIES[state.start]);
    else if (state.shown !== null) sendJump(ENTRIES[state.shown]!, true);
  };

  return (
    <div ref={holder} className="tantalar-alphabet" data-unavailable={available ? undefined : true}>
      {available ? null : <span id={reasonId} className="tantalar-visually-hidden">{unavailableReason}</span>}
      <div ref={rail} role="toolbar" aria-orientation="vertical" aria-label={label} className="tantalar-alphabet__rail"
        aria-describedby={available ? undefined : reasonId} title={available ? undefined : unavailableReason}
        onKeyDown={onKeyDown} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(null); }}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={endScrub} onPointerCancel={dropScrub} onLostPointerCapture={dropScrub}
        onClickCapture={event => { if (performance.now() < skipClickUntil.current) { skipClickUntil.current = 0; event.stopPropagation(); } }}>
        {ENTRIES.map((entry, index) => (
          <button key={entry} type="button" ref={node => { buttons.current[index] = node; }}
            className="tantalar-alphabet__entry" data-index-entry={index}
            data-preview={preview === index || undefined}
            tabIndex={index === tabStop ? 0 : -1} aria-current={current === entry ? "true" : undefined}
            aria-disabled={usable(entry) ? undefined : true} aria-label={entryLabel(entry)}
            onFocus={() => setFocus(index)} onClick={() => pick(entry)}>
            <span className="tantalar-alphabet__glyph" aria-hidden="true">{entry}</span>
          </button>
        ))}
      </div>
      {preview !== null ? (
        <span className="tantalar-alphabet__bubble" aria-hidden="true" style={{ top: `${bubbleTop(buttons.current[preview], rail.current)}px` }}>
          {ENTRIES[preview]}
        </span>
      ) : null}
    </div>
  );
}
