/**
 * Press and hold highlights a Media card on touch screens. The highlighted
 * card shows its Edit menu (title-page.css hides it on touch otherwise). The
 * press that highlights does not open or play the card, and a tap outside the
 * card clears the highlight. Movement or a scroll cancels the press, so a
 * scroll through a shelf never highlights. Mouse and pen keep hover.
 */
import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";

export const HOLD_MS = 450;
const MOVE_TOLERANCE_PX = 10;

export function useCardHighlight() {
  const ref = useRef<HTMLElement>(null);
  const [highlighted, setHighlighted] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const origin = useRef<{ x: number; y: number } | null>(null);
  // The click that ends a long press must not open or play the card.
  const held = useRef(false);

  const cancel = () => { window.clearTimeout(timer.current); origin.current = null; };
  useEffect(() => cancel, []);

  useEffect(() => {
    if (!highlighted) return;
    const clear = (event: globalThis.PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setHighlighted(false);
    };
    document.addEventListener("pointerdown", clear, true);
    return () => document.removeEventListener("pointerdown", clear, true);
  }, [highlighted]);

  return {
    ref,
    "data-highlighted": highlighted || undefined,
    onPointerDown(event: PointerEvent) {
      held.current = false;
      if (event.pointerType !== "touch") return;
      cancel();
      origin.current = { x: event.clientX, y: event.clientY };
      timer.current = window.setTimeout(() => { held.current = true; setHighlighted(true); }, HOLD_MS);
    },
    onPointerMove(event: PointerEvent) {
      const start = origin.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_TOLERANCE_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel() { held.current = false; cancel(); },
    onClickCapture(event: MouseEvent) {
      if (!held.current) return;
      held.current = false;
      // A hold can end without a click. Keep later keyboard and assistive activation.
      if (event.detail === 0) return;
      event.preventDefault();
      event.stopPropagation();
    },
    // Android opens the link menu on a long press. The highlight replaces it.
    onContextMenu(event: MouseEvent) {
      if (origin.current) event.preventDefault();
    },
  };
}
