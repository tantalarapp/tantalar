import "./action-progress.css";

/** The running step of an action, beside its button. The region stays on the page, so a screen reader reads each change. */
export function ActionProgress({ children }: { readonly children?: string | null | false }) {
  return <p className="tantalar-action-progress" role="status">{children || null}</p>;
}
