/**
 * Pinned right pane. It replaces full-height drawers.
 *
 * - No dim overlay: the list behind it stays visible and usable.
 * - It floats with a margin below the top bar and stays in place while the
 *   page scrolls. Its body has its own scroll area.
 * - On wide screens the page reserves room for it, so nothing hides behind it.
 *   On phones it fills the screen.
 * - Focus moves into the pane when it opens and returns to the trigger when it
 *   closes. Escape closes it while focus is inside.
 * - Use `PaneFooter` as the last child of a form to keep Save and Cancel
 *   visible while the form scrolls.
 */
import { useCallback, useEffect, useId, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { CloseButton, Group, Portal, Title } from "@mantine/core";
import "./side-pane.css";

export type SidePaneSize = "sm" | "md" | "lg";

const WIDTHS: Record<SidePaneSize, string> = { sm: "24rem", md: "29rem", lg: "40rem" };
const openPanes = new Map<symbol, SidePaneSize>();

/** Publish the widest open pane on the root, so the page can make room for it. */
function syncRoot() {
  const root = document.documentElement;
  const sizes = [...openPanes.values()];
  if (!sizes.length) {
    root.removeAttribute("data-tantalar-pane");
    root.style.removeProperty("--tantalar-pane-width");
    return;
  }
  const widest: SidePaneSize = sizes.includes("lg") ? "lg" : sizes.includes("md") ? "md" : "sm";
  root.setAttribute("data-tantalar-pane", widest);
  root.style.setProperty("--tantalar-pane-width", WIDTHS[widest]);
}

export function SidePane({
  opened,
  onClose,
  title,
  children,
  size = "md",
  closeLabel = "Close",
  closeDisabled = false,
  closeOnEscape = true,
  testId,
}: {
  readonly opened: boolean;
  readonly onClose: () => void;
  readonly title: ReactNode;
  readonly children?: ReactNode;
  readonly size?: SidePaneSize;
  readonly closeLabel?: string;
  readonly closeDisabled?: boolean;
  readonly closeOnEscape?: boolean;
  readonly testId?: string;
}) {
  const titleId = useId();
  const pane = useRef<HTMLElement | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  // Move focus into the pane once, when it mounts in the portal.
  const wasOpen = useRef(false);
  // Remember the element that opened the pane, before anything inside takes focus.
  if (opened && !wasOpen.current && typeof document !== "undefined") {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasOpen.current = opened;
  const attach = useCallback((node: HTMLElement | null) => {
    pane.current = node;
    if (node && !node.contains(document.activeElement)) node.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!opened) return;
    const key = Symbol("pane");
    openPanes.set(key, size);
    syncRoot();
    return () => {
      openPanes.delete(key);
      syncRoot();
      const focus = document.activeElement;
      const lost = !focus || focus === document.body || !focus.isConnected || pane.current?.contains(focus);
      const back = trigger.current;
      if (lost && back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [opened, size]);

  if (!opened) return null;

  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || !closeOnEscape || closeDisabled) return;
    const target = event.target as HTMLElement;
    // React only to keys pressed in the pane itself, not in a dialog portalled from it.
    if (!pane.current?.contains(target) || target.closest("[data-mantine-stop-propagation='true']")) return;
    event.stopPropagation();
    onClose();
  };

  return (
    <Portal>
      <section
        ref={attach}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="tantalar-pane"
        data-size={size}
        data-testid={testId}
        style={{ "--tantalar-pane-size": WIDTHS[size] } as CSSProperties}
        onKeyDown={keyDown}
      >
        <Group className="tantalar-pane__header" justify="space-between" wrap="nowrap" gap="sm">
          <Title order={2} id={titleId} className="tantalar-pane__title">{title}</Title>
          <CloseButton aria-label={closeLabel} disabled={closeDisabled} onClick={onClose} />
        </Group>
        <div className="tantalar-pane__body">{children}</div>
      </section>
    </Portal>
  );
}

/** Action row that stays visible at the bottom of a long pane form. */
export function PaneFooter({ children, justify = "flex-end" }: { readonly children: ReactNode; readonly justify?: "flex-end" | "space-between" }) {
  return <Group className="tantalar-pane__footer" justify={justify} gap="xs">{children}</Group>;
}
