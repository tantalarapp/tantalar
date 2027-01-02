/**
 * Open issues behind a sidebar badge, on the page that the badge opens. Each
 * row says what failed, why and when, with one next step. Acknowledge takes
 * the issue out of the badge for the signed-in user. It never retries, clears
 * or hides the failure, and a later failure has a new ID, so it counts again.
 */
import { useContext, useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@mantine/core";
import { api, type OpenIssue } from "../api";
import { CollectionUserContext } from "../admin/DenseGrid";
import { Disclosure } from "../components/Disclosure";
import { StatusMark } from "../components/StatusIndicator";
import { formatDateTime } from "../date";
import "./issue-panel.css";

export type IssueArea = "jobs" | "libraries" | "downloads";

const EMPTY: readonly OpenIssue[] = [];
export const issueElementId = (id: string) => `issue-${id}`;

/** Move to one issue. False when the page does not show it yet. */
export function focusIssue(id: string): boolean {
  const row = document.getElementById(issueElementId(id));
  if (!row) return false;
  row.scrollIntoView?.({ block: "center" });
  row.focus({ preventScroll: true });
  return true;
}

function IssueRow({ issue, area, busy, current, onRetry, onAcknowledge, onShowDownload }: {
  issue: OpenIssue; area: IssueArea; busy: boolean; current: boolean;
  onRetry: () => void; onAcknowledge: (() => void) | undefined; onShowDownload: ((issue: OpenIssue) => void) | undefined;
}) {
  const destination = issue.kind === "failed" ? "Show in history" : "Show in queue";
  const name = issue.scope ? `${issue.source}, ${issue.scope}` : issue.source;
  return <li id={issueElementId(issue.id)} tabIndex={-1} className="tantalar-issue" data-kind={issue.kind} data-current={current || undefined} aria-label={name}>
    <StatusMark tone={issue.kind === "warning" ? "warning" : "danger"} />
    <div className="tantalar-issue__body">
      <p className="tantalar-issue__title">{issue.source}{issue.scope ? <span className="tantalar-issue__scope"> · {issue.scope}</span> : null}</p>
      <p className="tantalar-issue__detail">{issue.detail}</p>
      {issue.reasons?.length ? <ul className="tantalar-issue__reasons">{issue.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul> : null}
      <p className="tantalar-issue__meta">{issue.status} · <time dateTime={issue.occurredAt}>{formatDateTime(issue.occurredAt)}</time></p>
    </div>
    <div className="tantalar-issue__actions">
      {issue.retryable ? <Button size="compact-sm" variant="default" disabled={busy} aria-label={`${area === "libraries" ? "Scan again" : "Retry"}: ${name}`} onClick={onRetry}>{area === "libraries" ? "Scan again" : "Retry"}</Button> : null}
      {issue.runId ? <Button component="a" size="compact-sm" variant="subtle" href={`#/admin/audit/trace?correlationId=${encodeURIComponent(issue.runId)}`} aria-label={`Open Trace: ${name}`}>Open Trace</Button> : null}
      {issue.downloadId && onShowDownload ? <Button size="compact-sm" variant={issue.retryable ? "subtle" : "default"} aria-label={`${destination}: ${name}`} onClick={() => onShowDownload(issue)}>{destination}</Button> : null}
      {onAcknowledge ? <Button size="compact-sm" variant="subtle" className="tantalar-issue__quiet" disabled={busy} aria-label={`Acknowledge: ${name}`} onClick={onAcknowledge}>Acknowledge</Button> : null}
    </div>
  </li>;
}

export function IssuePanel({ area, issue: requested, onShowDownload }: {
  readonly area: IssueArea;
  /** The issue that the badge or the address names. */
  readonly issue?: string;
  readonly onShowDownload?: (issue: OpenIssue) => void;
}) {
  const client = useQueryClient();
  const userId = useContext(CollectionUserContext);
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState("");
  const [showAcknowledged, setShowAcknowledged] = useState(false);
  // The same two requests as the badge counts, so the badge and this list never disagree.
  const jobs = useQuery({ queryKey: ["jobs", "attention"], queryFn: () => api.jobAttention(), enabled: area !== "downloads", retry: false });
  const queue = useQuery({ queryKey: ["admin", "queue", "activity"], queryFn: () => api.activeDownloads(), enabled: area === "downloads", retry: false });
  const source = area === "downloads" ? queue : jobs;
  const listed = source.data?.issues ?? EMPTY;
  const issues = area === "libraries" ? listed.filter(item => item.libraryId) : listed;
  const open = issues.filter(item => !item.acknowledged);
  const acknowledged = issues.filter(item => item.acknowledged);
  const counts = area === "downloads"
    ? (queue.data?.failed ?? 0) + (queue.data?.imports?.failed ?? 0) + (queue.data?.spaceWait ?? 0)
    : area === "libraries" ? (jobs.data?.scans.failed ?? 0) + (jobs.data?.scans.warnings ?? 0)
      : (jobs.data?.jobs.failed ?? 0) + (jobs.data?.jobs.warnings ?? 0);
  const requestedIssue = issues.find(item => item.id === requested);

  // Move to the named issue once. A poll or an action must not take the focus again.
  const moved = useRef<string | undefined>(undefined);
  useEffect(() => { moved.current = undefined; }, [requested]);
  useEffect(() => {
    if (!requestedIssue || moved.current === requestedIssue.id) return;
    if (requestedIssue.acknowledged && !showAcknowledged) { setShowAcknowledged(true); return; }
    if (focusIssue(requestedIssue.id)) moved.current = requestedIssue.id;
  }, [requestedIssue, showAcknowledged]);

  const act = async (work: () => Promise<unknown>, message: string, failure: string) => {
    setBusy(true);
    setError(null);
    setDone("");
    try {
      await work();
      setDone(message);
      // The row can leave with its button. Keep the keyboard position in this section.
      headingRef.current?.focus({ preventScroll: true });
    } catch (cause) {
      setError(`${failure} ${cause instanceof Error ? cause.message : ""}`.trim());
    } finally {
      await client.invalidateQueries({ queryKey: area === "downloads" ? ["admin", "queue"] : ["jobs"] });
      setBusy(false);
    }
  };
  const retry = (item: OpenIssue) => act(
    () => item.runId ? api.retryJob(item.runId) : api.queueAction(item.downloadId!, "retry", { expectedState: "failed" }),
    `${item.source}: retry started.`, `${item.source} did not start again.`);
  const acknowledge = (items: readonly OpenIssue[]) => act(
    () => api.saveUiPreferences(userId!, { issueAcknowledgements: { ids: items.map(item => item.id) } }),
    `${items.length === 1 ? items[0]!.source : `${items.length} issues`} acknowledged. The sidebar counts only new issues.`, "The acknowledgement was not saved.");

  const stale = Boolean(requested) && source.isSuccess && !requestedIssue;
  if (!issues.length && !stale && !error && !done) return null;
  const row = (item: OpenIssue) => <IssueRow key={item.id} issue={item} area={area} busy={busy} current={item.id === requested}
    onRetry={() => void retry(item)} onShowDownload={onShowDownload}
    onAcknowledge={item.acknowledged || !userId ? undefined : () => void acknowledge([item])} />;
  return <section className="tantalar-issues" aria-labelledby={headingId} aria-busy={busy || undefined} data-testid={`issues-${area}`}>
    <header className="tantalar-issues__head">
      <h2 id={headingId} ref={headingRef} tabIndex={-1}>{counts ? `${counts.toLocaleString()} open ${counts === 1 ? "issue" : "issues"}` : "No new issues"}</h2>
      {open.length > 1 && userId ? <Button size="compact-sm" variant="subtle" className="tantalar-issue__quiet" disabled={busy} onClick={() => void acknowledge(open)}>
        {counts > open.length ? `Acknowledge these ${open.length}` : "Acknowledge all"}
      </Button> : null}
    </header>
    {error ? <p className="tantalar-issues__error" role="alert">{error}</p> : null}
    {stale && !done ? <p className="tantalar-issues__note">The linked issue is no longer open. It was retried, removed or replaced by a newer result.</p> : null}
    <p className="tantalar-issues__status" role="status">{done}</p>
    {open.length ? <ul className="tantalar-issues__list" aria-label="Open issues">{open.map(row)}</ul> : null}
    {counts > open.length ? <p className="tantalar-issues__note">{(counts - open.length).toLocaleString()} more not shown. They appear here as you handle these.</p> : null}
    {acknowledged.length ? <Disclosure label={`${acknowledged.length} acknowledged, still unresolved`} open={showAcknowledged} onOpenChange={setShowAcknowledged}>
      <ul className="tantalar-issues__list" aria-label="Acknowledged issues">{acknowledged.map(row)}</ul>
    </Disclosure> : null}
  </section>;
}
