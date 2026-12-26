import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@mantine/core";
import { api } from "../api";
import type { ControlArea, ControlChild } from "./ControlSurface";
import { fullTime, OVERVIEW_ROWS, recentRows, upcomingRows, type TimelineRow } from "./overview-timeline-model";
import "./overview-timeline.css";

type Navigate = (area: ControlArea, child?: ControlChild) => void;

/*
 * Two lists side by side. Each row opens its own download, run or job. Each list loads, fails and retries on its own,
 * so a slow source never holds back the dashboard. Neither list polls: data refreshes
 * when the Overview opens again or the window regains focus.
 */

function useUpcomingJobs() {
  return useQuery({
    queryKey: ["admin", "overview", "upcoming-jobs"],
    queryFn: ({ signal }) => api.overviewUpcomingJobs({ signal }),
    retry: false,
  });
}

function useRecentActivity() {
  return useQuery({
    queryKey: ["admin", "overview", "recent-activity"],
    queryFn: ({ signal }) => api.overviewRecentActivity({ signal }),
    retry: false,
  });
}

function Rows({ rows, label }: { rows: readonly TimelineRow[]; label: string }) {
  return (
    <ol className="timeline-rows" aria-label={label}>
      {rows.map(row => (
        <li key={row.key} data-testid={`timeline-row-${row.key}`}>
          <a className="timeline-row" href={row.href}>
            <span className="timeline-row__name" title={row.name}>{row.name}</span>
            <time className="timeline-row__time" dateTime={row.at} title={fullTime(row.at)}>{row.time}</time>
            {row.status || row.meta ? (
              <span className="timeline-row__detail">
                {row.status ? <span className={`timeline-row__status timeline-row__status--${row.tone}`}>{row.status}</span> : null}
                {row.meta ? <span className="timeline-row__meta">{row.meta}</span> : null}
              </span>
            ) : null}
          </a>
        </li>
      ))}
    </ol>
  );
}

function Loading({ label }: { label: string }) {
  return (
    <div className="timeline-loading" role="status" aria-label={label}>
      {Array.from({ length: OVERVIEW_ROWS }, (_, index) => <Skeleton key={index} height={36} radius="sm" />)}
    </div>
  );
}

function Failure({ message, retry, retryLabel }: { message: string; retry: () => void; retryLabel: string }) {
  return (
    <div className="timeline-note timeline-note--error" role="alert">
      <p>{message}</p>
      <button type="button" className="timeline-link" aria-label={retryLabel} onClick={retry}>Try again</button>
    </div>
  );
}

function Empty({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="timeline-note">
      <p className="timeline-note__title">{title}</p>
      <p>{hint}</p>
    </div>
  );
}

function RecentActivity({ onNavigate }: { onNavigate: Navigate }) {
  const query = useRecentActivity();
  const rows = query.data ? recentRows(query.data) : [];
  return (
    <section className="overview-panel timeline-panel" aria-labelledby="overview-recent-heading" data-testid="overview-recent-activity">
      <div className="timeline-panel__head">
        <h2 id="overview-recent-heading">Recent activity</h2>
        <button type="button" className="timeline-link" onClick={() => onNavigate("acquisition", "downloads")}>View downloads</button>
      </div>
      {query.isPending ? <Loading label="Loading recent activity" />
        : query.isError ? <Failure message="Recent activity could not be loaded." retry={() => void query.refetch()} retryLabel="Try loading recent activity again" />
          : rows.length === 0 ? <Empty title="No downloads yet" hint="Grabbed releases, finished downloads and imports appear here." />
            : <Rows rows={rows} label="Recent downloads, imports and runs" />}
    </section>
  );
}

function UpcomingJobs({ onNavigate }: { onNavigate: Navigate }) {
  const query = useUpcomingJobs();
  const rows = query.data ? upcomingRows(query.data.jobs) : [];
  return (
    <section className="overview-panel timeline-panel" aria-labelledby="overview-upcoming-heading" data-testid="overview-upcoming-jobs">
      <div className="timeline-panel__head">
        <h2 id="overview-upcoming-heading">Upcoming jobs</h2>
        <button type="button" className="timeline-link" onClick={() => onNavigate("jobs")}>View jobs</button>
      </div>
      {query.isPending ? <Loading label="Loading upcoming jobs" />
        : query.isError ? <Failure message="Upcoming jobs could not be loaded." retry={() => void query.refetch()} retryLabel="Try loading upcoming jobs again" />
          : !query.data.available ? <Empty title="Schedule unavailable" hint="This server does not run scheduled jobs." />
            : rows.length === 0 ? <Empty title="Nothing scheduled" hint="Turn on a job schedule in Jobs to run it automatically." />
              : <Rows rows={rows} label="Next scheduled jobs" />}
    </section>
  );
}

export function OverviewTimeline({ onNavigate }: { onNavigate: Navigate }) {
  return (
    <div className="overview-timeline" data-testid="overview-timeline">
      <RecentActivity onNavigate={onNavigate} />
      <UpcomingJobs onNavigate={onNavigate} />
    </div>
  );
}
