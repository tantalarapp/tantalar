/**
 * Help beside the request status of one indexer.
 *
 * A mouse or keyboard focus shows it as a preview. A click, a tap, Enter or
 * Space keeps it open. Tab goes through its links and then on in the page,
 * although the panel is in a portal. Escape closes it from anywhere.
 */
import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent } from "react";
import { Button, Popover } from "@mantine/core";
import { useReducedMotion } from "@mantine/hooks";
import { IconArrowUpRight, IconQuestionmarkCircle } from "symbols-react";
import type { IndexerRecord } from "../api";
import { describeHelp, type HelpAction } from "./indexer-help";

const SHOW_MS = 150;
/** Time to move the mouse from the button to the panel. */
const HIDE_MS = 250;
/** Only one help panel is open at a time. */
let closeCurrent: (() => void) | null = null;

export function IndexerHelp({ indexer, disabled, onAction }: {
  readonly indexer: IndexerRecord;
  /** Another indexer action runs, so the settings cannot open. */
  readonly disabled: boolean;
  readonly onAction: (kind: HelpAction) => void;
}) {
  const [open, setOpen] = useState<"preview" | "kept" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** The next focus comes from a pointer or from this component, so it is not a request for help. */
  const quietFocus = useRef(false);
  const titleId = useId();
  const reduceMotion = useReducedMotion();
  const help = describeHelp(indexer);

  const later = (work: () => void, ms: number) => { clearTimeout(timer.current); timer.current = setTimeout(work, ms); };
  const close = () => { clearTimeout(timer.current); setOpen(null); };
  const focusTrigger = () => { quietFocus.current = true; trigger.current?.focus({ preventScroll: true }); quietFocus.current = false; };
  const controls = () => [...panel.current?.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)") ?? []];

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const own = () => { clearTimeout(timer.current); setOpen(null); };
    if (closeCurrent !== own) closeCurrent?.();
    closeCurrent = own;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (panel.current?.contains(document.activeElement)) focusTrigger();
      own();
    };
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("keydown", escape, true);
      if (closeCurrent === own) closeCurrent = null;
    };
  }, [open]);

  const enter = (event: PointerEvent) => { if (event.pointerType === "mouse") later(() => setOpen((now) => now ?? "preview"), open ? 0 : SHOW_MS); };
  const leave = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    quietFocus.current = false;
    if (open === "kept") clearTimeout(timer.current);
    else later(() => { if (!panel.current?.contains(document.activeElement) && !trigger.current?.matches(":focus-visible")) setOpen((now) => now === "preview" ? null : now); }, HIDE_MS);
  };
  const blur = (event: FocusEvent) => {
    const next = event.relatedTarget as Node | null;
    // Without a next element, the browser window lost the focus or a click went to plain text.
    if (next && !panel.current?.contains(next) && !trigger.current?.contains(next)) close();
  };
  const triggerKey = (event: KeyboardEvent) => {
    if (event.key !== "Tab" || event.shiftKey || !open) return;
    const [first] = controls();
    if (first) { event.preventDefault(); first.focus(); }
  };
  const panelKey = (event: KeyboardEvent) => {
    if (event.key !== "Tab") return;
    const all = controls();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (event.shiftKey && at <= 0) { event.preventDefault(); focusTrigger(); }
    // The panel is at the end of the document. From the button, Tab goes to the next control of the row.
    else if (!event.shiftKey && at === all.length - 1) { focusTrigger(); close(); }
  };

  return (
    <Popover opened={open !== null} onChange={(next) => { if (!next) close(); }} position="bottom-start" offset={6} width="min(21rem, calc(100vw - 1.5rem))"
      middlewares={{ flip: true, shift: { padding: 12 }, size: { padding: 12 } }} closeOnEscape={false} trapFocus={false} returnFocus={false} withinPortal withRoles={false} transitionProps={{ transition: "fade", duration: reduceMotion ? 0 : 120 }}>
      <Popover.Target>
        <button ref={trigger} type="button" className="tantalar-indexer-help__trigger" aria-label={`Help for ${indexer.name}`}
          aria-haspopup="dialog" aria-expanded={open !== null}
          onPointerEnter={enter} onPointerLeave={leave}
          onPointerDown={() => { quietFocus.current = true; }}
          // Without an earlier element, the focus came back from a closed pane or from another window.
          onFocus={(event) => { if (!quietFocus.current && event.relatedTarget) setOpen((now) => now ?? "preview"); quietFocus.current = false; }}
          onBlur={blur} onKeyDown={triggerKey}
          onClick={() => { quietFocus.current = false; clearTimeout(timer.current); setOpen(open === "kept" ? null : "kept"); }}>
          <IconQuestionmarkCircle aria-hidden="true" />
        </button>
      </Popover.Target>
      <Popover.Dropdown ref={panel} className="tantalar-indexer-help" role="dialog" aria-labelledby={titleId}
        onPointerEnter={enter} onPointerLeave={leave} onBlur={blur} onKeyDown={panelKey}
        // A React event also goes up to the table row, which is a parent in React only.
        onClick={(event) => event.stopPropagation()}>
        <h3 id={titleId}>{indexer.name}</h3>
        <p>{help.cause}</p>
        <dl className="tantalar-indexer-facts">
          {help.facts.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
        <p>{help.advice}</p>
        <Button variant="default" size="compact-sm" mih={40} disabled={disabled && help.action.kind !== "activity"}
          onClick={() => { focusTrigger(); close(); onAction(help.action.kind); }}>{help.action.label}</Button>
        <ul className="tantalar-indexer-help__links">
          {help.links.map(({ href, label, host }) => (
            <li key={href}>
              <a href={href} target="_blank" rel="noopener noreferrer">
                <span>{label}</span> <small>{host}</small>
                <IconArrowUpRight aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
        {indexer.documentationUrl ? null : <p className="tantalar-indexer-help__note">To add the guide of this indexer, save its address under Edit, Advanced settings.</p>}
      </Popover.Dropdown>
    </Popover>
  );
}
