import { useEffect } from "react";

/** Scroll a tab into view inside its own list only, never the page. */
function reveal(tab: Element | null) {
  const list = tab?.closest<HTMLElement>("[role='tablist']");
  if (!(tab instanceof HTMLElement) || !list || list.scrollWidth <= list.clientWidth) return;
  const box = tab.getBoundingClientRect();
  const track = list.getBoundingClientRect();
  const start = box.left - track.left + list.scrollLeft;
  const end = start + box.width;
  if (start < list.scrollLeft) list.scrollLeft = start - 8;
  else if (end > list.scrollLeft + list.clientWidth) list.scrollLeft = end - list.clientWidth + 8;
}

/**
 * On narrow screens a tab row scrolls sideways. Keep the
 * selected or focused tab visible after a route change, a click or arrow keys.
 */
export function useSelectedTabInView(routeKey: string) {
  useEffect(() => {
    const onFocus = (event: Event) => reveal((event.target as Element | null)?.closest?.("[role='tab']") ?? null);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("click", onFocus);
    return () => {
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("click", onFocus);
    };
  }, []);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      document.querySelectorAll("[role='tab'][aria-selected='true']").forEach(reveal);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [routeKey]);
}
