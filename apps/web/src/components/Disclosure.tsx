/**
 * Expandable section. The whole row is the button: a small chevron, then the
 * label. The chevron points right while closed and down while open. The label
 * stays the same, and aria-expanded reports the state. Content stays mounted
 * while hidden, like <details>, so forms keep their values.
 */
import { useId, useState, type ReactNode } from "react";
import { UnstyledButton } from "@mantine/core";
import { IconChevronRight } from "symbols-react";
import "./disclosure.css";

export function Disclosure({
  label,
  ariaLabel,
  headingLevel,
  children,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  className,
  testId,
}: {
  /** What the content is, for example "Advanced settings". */
  readonly label: string;
  /** Set it when several rows have the same label. It must start with the label. */
  readonly ariaLabel?: string;
  /** Set it when the row is also the heading of the section. */
  readonly headingLevel?: 2 | 3;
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
  const toggle = (
    <UnstyledButton
      type="button"
      className="tantalar-disclosure__toggle"
      aria-label={ariaLabel}
      aria-expanded={open}
      aria-controls={id}
      onClick={() => { setOpen(!open); onOpenChange?.(!open); }}
    >
      <IconChevronRight className="tantalar-disclosure__chevron" aria-hidden="true" />
      <span className="tantalar-disclosure__label">{label}</span>
    </UnstyledButton>
  );
  const Heading = headingLevel ? `h${headingLevel}` as const : null;
  return (
    <div className={className ? `tantalar-disclosure ${className}` : "tantalar-disclosure"} data-open={open || undefined} data-testid={testId}>
      {Heading ? <Heading className="tantalar-disclosure__heading">{toggle}</Heading> : toggle}
      <div id={id} className="tantalar-disclosure__content" hidden={!open}>{children}</div>
    </div>
  );
}
