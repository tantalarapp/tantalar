import type { ComponentPropsWithoutRef } from "react";
import { IconCheckmark, IconEllipsis, IconExclamationmark, IconInfo, IconMinus, IconQuestionmark, IconXmark } from "symbols-react";
import "./status-indicator.css";

/**
 * What a status means:
 * `success` works, `warning` needs attention, `danger` failed or is blocked, `active` runs now,
 * `info` is news that is not a problem, `neutral` is off, past or not started, `unknown` could not be read.
 */
export type StatusTone = "success" | "warning" | "danger" | "active" | "info" | "neutral" | "unknown";

const GLYPHS = {
  success: IconCheckmark,
  warning: IconExclamationmark,
  danger: IconXmark,
  active: IconEllipsis,
  info: IconInfo,
  neutral: IconMinus,
  unknown: IconQuestionmark,
} as const satisfies Record<StatusTone, unknown>;

/** The filled circle on its own, for a row or a heading that already has its text. Each tone has its own glyph, so colour is never the only cue. */
export function StatusMark({ tone }: { readonly tone: StatusTone }) {
  const Glyph = GLYPHS[tone];
  return <span className="tantalar-status__mark" data-tone={tone} aria-hidden="true"><Glyph /></span>;
}

/** The one look for a state that stands on its own: a filled circle and a neutral label. A fact about an item is a tag instead. */
export function StatusIndicator({ tone, className, children, ...rest }: { readonly tone: StatusTone } & ComponentPropsWithoutRef<"span">) {
  return <span {...rest} className={className ? `tantalar-status ${className}` : "tantalar-status"} data-tone={tone}><StatusMark tone={tone} />{children}</span>;
}
