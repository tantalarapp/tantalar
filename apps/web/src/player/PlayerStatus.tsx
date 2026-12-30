/** The centre of the picture while playback waits, and after it fails. */

export interface PlaybackFailure {
  /** What happened and what the viewer can do. */
  message: string;
  /** The technical cause, for a report. */
  detail?: string;
}

export function PlayerWaiting({ label, slow, diskHint, loadHint, onRetry, announce }: {
  label: string;
  slow: boolean;
  /** Name a sleeping hard disk as a possible cause of the wait. */
  diskHint: boolean;
  /** Name high host load as the likely cause of slow buffering. */
  loadHint?: boolean;
  onRetry?: () => void;
  /** Set outside the player surface, which has its own live region. */
  announce?: boolean;
}) {
  return <div className="tantalar-player__notice" data-testid="player-waiting" role={announce ? "status" : undefined}>
    <span className="tantalar-player__spinner" aria-hidden="true" />
    {label ? <p className="tantalar-player__notice-title">{label}</p> : null}
    {loadHint ? <p className="tantalar-player__notice-text tantalar-player__notice-warning">The server is under heavy load, which can pause or slow playback.</p> : null}
    {diskHint ? <p className="tantalar-player__notice-text">If the hard disk was asleep, it needs some seconds to start.</p> : null}
    {slow && !loadHint ? <p className="tantalar-player__notice-text">This is taking longer than usual.</p> : null}
    {slow && onRetry ? <button type="button" className="tantalar-player__action" onClick={onRetry}>Try again</button> : null}
  </div>;
}

export function PlayerFailure({ title, message, detail, onRetry }: PlaybackFailure & { title: string; onRetry: () => void }) {
  return <div className="tantalar-player__notice" data-failed="true">
    <div role="alert">
      <p className="tantalar-player__notice-title">{title}</p>
      <p className="tantalar-player__notice-text">{message}</p>
      {detail ? <p className="tantalar-player__notice-detail">{detail}</p> : null}
    </div>
    <button type="button" className="tantalar-player__action" onClick={onRetry}>Try again</button>
  </div>;
}
