/**
 * Labelled show/hide button. It replaces <details> and its
 * small disclosure triangle. No arrow: the words say what happens ("Show
 * episodes", "Hide episodes"), the pressed style shows the open state and
 * aria-expanded reports it. Content stays mounted while hidden, like
 * <details>, so forms keep their values.
 */
import { useId, useState, type ReactNode } from "react";
import { Button } from "@mantine/core";
import "./disclosure.css";

export function Disclosure({
  label,
  children,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  className,
  testId,
}: {
  /** What the content is, for example "Episodes". The button adds Show or Hide. */
  readonly label: string;
  readonly children: ReactNode;
  readonly defaultOpen?: boolean;
  /** Set it to control the state from outside. Then onOpenChange must update it. */
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly className?: string;
  readonly testId?: string;
}) {
  const [localOpen, setOpen] = useState(defaultOpen);
  const open = controlledOpen ?? localOpen;
  const id = useId();
  return (
    <div className={className ? `tantalar-disclosure ${className}` : "tantalar-disclosure"} data-open={open || undefined} data-testid={testId}>
      <Button
        type="button"
        variant="default"
        size="compact-sm"
        className="tantalar-disclosure__toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => { setOpen(!open); onOpenChange?.(!open); }}
      >
        {`${open ? "Hide" : "Show"} ${sentenceCase(label)}`}
      </Button>
      <div id={id} className="tantalar-disclosure__content" hidden={!open}>{children}</div>
    </div>
  );
}

/** "Advanced settings" → "advanced settings"; keeps names such as "FFmpeg" or "MCP". */
function sentenceCase(label: string) {
  return /^[A-Z][a-z]/.test(label) ? label[0]!.toLowerCase() + label.slice(1) : label;
}
