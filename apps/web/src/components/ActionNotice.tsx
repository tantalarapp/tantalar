import { useCallback, useEffect, useId, useRef, useState, type SetStateAction } from "react";
import { IconCheckmarkCircle, IconExclamationmarkTriangle, IconXmark, IconXmarkCircle } from "symbols-react";
import type { Route } from "../App";
import { show, type NoticeSeverity } from "../notifications";
import "./action-notice.css";

/** Keep severity explicit at the action's success or failure branch. */
export function useActionFeedback() {
  const [feedback, setFeedback] = useState<{ message: string | null; severity: NoticeSeverity; revision: number }>({ message: null, severity: "success", revision: 0 });
  const setMessage = useCallback((message: SetStateAction<string | null>, severity: NoticeSeverity = "success") => {
    setFeedback(previous => ({ message: typeof message === "function" ? message(previous.message) : message, severity, revision: previous.revision + 1 }));
  }, []);
  return [feedback.message, setMessage, feedback.severity, feedback.revision] as const;
}

/**
 * Action feedback. Errors and warnings show here, beside the action that
 * caused them. Every result also goes to the notification log, and in
 * Control the activity panel lists it, so a success never covers content.
 * `inline={false}` sends errors and warnings to the log only, for callers
 * outside the page flow. `inlineSuccess` also surfaces important success
 * caveats (such as single-episode playlist additions) inline.
 */
export function ActionNotice({ message, title, severity = "success", revision = 0, route, actionLabel, inline = true, inlineSuccess = false, className }: {
  message: string | null | undefined;
  title: string;
  severity?: NoticeSeverity;
  revision?: number;
  route?: Route;
  actionLabel?: string;
  inline?: boolean;
  inlineSuccess?: boolean;
  className?: string;
}) {
  const id = useId();
  const previous = useRef("");
  const [dismissed, setDismissed] = useState("");
  const inPlace = inline && (severity !== "success" || inlineSuccess);
  const signature = message ? `${revision}:${severity}:${title}:${message}` : "";
  useEffect(() => {
    if (signature && signature !== previous.current) {
      show({
        key: `action:${id}`,
        severity,
        title,
        message: message!,
        ...(inPlace ? { inline: true } : {}),
        ...(route ? { route } : {}),
        ...(actionLabel ? { actionLabel } : {}),
      });
    }
    previous.current = signature;
  }, [id, message, severity, title, revision, route, actionLabel, inPlace, signature]);

  if (!inPlace || !signature || dismissed === signature) return null;
  const Icon = severity === "error" ? IconXmarkCircle : severity === "warning" ? IconExclamationmarkTriangle : IconCheckmarkCircle;
  return <div className={className ? `tantalar-inline-notice ${className}` : "tantalar-inline-notice"} data-severity={severity} role={severity === "error" ? "alert" : "status"} data-testid="inline-notice">
    <Icon className="tantalar-inline-notice__icon" aria-hidden="true" />
    <p className="tantalar-inline-notice__text">
      <span className="tantalar-inline-notice__title">{title}</span>
      <span className="tantalar-inline-notice__message">{message}</span>
    </p>
    <button type="button" className="tantalar-inline-notice__dismiss" aria-label={`Dismiss ${title}`} onClick={() => setDismissed(signature)}>
      <IconXmark aria-hidden="true" />
    </button>
  </div>;
}
