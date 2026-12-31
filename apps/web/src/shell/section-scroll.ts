import { useEffect, useRef } from "react";

/** The part of the free height, from its top, in which a heading marks its section. */
const READING_PART = 0.4;
/** A page that sends no scroll event for this long has stopped. */
const SETTLED_MS = 200;

/** The height at the top that the header and the section links cover. The styles own it, as the scroll margin of the section. */
const covered = (section: Element) => parseFloat(getComputedStyle(section).scrollMarginTop) || 0;

/** The page is at its end, so the sections that are left cannot go higher. */
const atEnd = () => Math.ceil(window.scrollY + window.innerHeight) >= document.documentElement.scrollHeight - 1;

/**
 * The section that the person sees, from sections in page order. It is the first one with its heading in the reading
 * part, or else the one that fills the top. At its end, the page shows the last one.
 */
function visibleSection<T extends string>(ids: readonly T[], prefix: string): T | undefined {
  if (window.scrollY > 0 && atEnd()) return ids.at(-1);
  let passed = ids[0];
  for (const id of ids) {
    const section = document.getElementById(prefix + id);
    if (!section) continue;
    const top = covered(section);
    const heading = (section.querySelector("h2") ?? section).getBoundingClientRect();
    if (heading.top > top + (window.innerHeight - top) * READING_PART) break;
    passed = id;
    if (heading.bottom > top) break;
  }
  return passed;
}

/**
 * Tells which section of a long page the person sees while the page scrolls. The element of a section has the ID
 * `prefix + id`. Call the returned function when a link sends the page to a section: that section then keeps the
 * mark until the person scrolls, also when the page is too short to bring it to the top.
 */
export function useSectionScroll<T extends string>({ ids, prefix, active, onSection }: {
  /** A constant list, in page order. */
  ids: readonly T[]; prefix: string; active: boolean; onSection: (id: T) => void;
}): (id: T) => void {
  const tell = useRef(onSection);
  useEffect(() => { tell.current = onSection; });
  /** The section that a link opened. `at` is the scroll position where the page stopped, and is missing while it moves. */
  const aim = useRef<{ id: T; at?: number } | null>(null);
  const timer = useRef(0);
  const settle = useRef(() => {});
  const wait = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => settle.current(), SETTLED_MS);
  };

  useEffect(() => {
    if (!active) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      if (aim.current && (aim.current.at === undefined || Math.abs(window.scrollY - aim.current.at) <= 2)) return;
      aim.current = null;
      const seen = visibleSection(ids, prefix);
      if (seen) tell.current(seen);
    };
    const plan = () => {
      if (aim.current && aim.current.at === undefined) wait();
      frame ||= requestAnimationFrame(read);
    };
    settle.current = () => {
      const section = aim.current && document.getElementById(prefix + aim.current.id);
      if (section) {
        const below = section.getBoundingClientRect().top - covered(section);
        // The page arrived, or it ended first. Otherwise the person stopped it on the way.
        aim.current = Math.abs(below) <= 2 || (below > 0 && atEnd()) ? { id: aim.current!.id, at: window.scrollY } : null;
      }
      read();
    };
    // The person takes over while the page still moves to a section.
    const takeOver = () => { if (aim.current?.at === undefined) aim.current = null; };
    const keyScroll = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
      if (["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key)) takeOver();
    };
    window.addEventListener("keydown", keyScroll);
    window.addEventListener("scroll", plan, { passive: true });
    window.addEventListener("resize", plan);
    window.addEventListener("wheel", takeOver, { passive: true });
    window.addEventListener("touchmove", takeOver, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer.current);
      window.removeEventListener("keydown", keyScroll);
      window.removeEventListener("scroll", plan);
      window.removeEventListener("resize", plan);
      window.removeEventListener("wheel", takeOver);
      window.removeEventListener("touchmove", takeOver);
    };
  }, [active, ids, prefix]);

  return id => { aim.current = { id }; wait(); };
}
