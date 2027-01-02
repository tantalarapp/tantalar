import { IconCheckmarkCircle, IconXmarkCircle } from "symbols-react";

export type PaneResult = { readonly tone: "pending" | "success" | "error"; readonly text: string };

/**
 * The editor's test or save result. It sits in the pinned footer beside the
 * buttons, so it stays in view while the form scrolls. The status region stays
 * mounted, so screen readers announce progress and success. A failure is an alert.
 */
export function PaneResultLine({ result }: { readonly result: PaneResult | null }) {
  const Icon = result?.tone === "success" ? IconCheckmarkCircle : result?.tone === "error" ? IconXmarkCircle : null;
  const failed = result?.tone === "error";
  return (
    <div className="tantalar-pane-result" data-testid="usenet-pane-result" data-tone={result?.tone}>
      {Icon ? <Icon className="tantalar-pane-result__icon" aria-hidden="true" /> : null}
      <span role="status" aria-atomic="true">{failed ? null : result?.text}</span>
      {failed ? <span role="alert">{result.text}</span> : null}
    </div>
  );
}
