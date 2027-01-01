/** Why an indexer waits, what it was asked, and what a person can do about it. */
import { type ReactNode } from "react";
import { Button, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { IconExclamationmarkTriangle } from "symbols-react";
import { api, type IndexerActivity, type IndexerRecord } from "../api";
import { SidePane } from "../components/SidePane";
import { formatUpcomingTime } from "../date";
import { releasesHref } from "./control-routes";
import { pausesOf, pausedIndexers, type PausedIndexer } from "./indexer-health";
import { describeConnection, describeGrabs, describeNextGrab, describeManual, describePause, pauseCause, searchesLeft } from "./indexer-limits";

const counted = (count: number, one: string, more = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : more}`;

function pauseAdvice(indexer: IndexerRecord, reason: PausedIndexer["reason"]): string {
  return `${pauseCause(indexer, reason)} ${describeManual(indexer).text}${indexer.searchModes?.automatic === false ? "" : " Automatic searches start again after the pause."}`;
}

/** The paused indexers of the sidebar badge, above the list and independent of its search and filters. */
export function IndexerPauses({ indexers, disabled, onLimits, onActivity }: {
  readonly indexers: readonly IndexerRecord[];
  readonly disabled: boolean;
  readonly onLimits: (indexer: IndexerRecord) => void;
  readonly onActivity: (indexer: IndexerRecord) => void;
}) {
  const paused = pausedIndexers(indexers);
  // The empty status stays on the page, so a screen reader announces a new pause.
  return (
    <div role="status" aria-label="Paused indexers">
      {paused.length ? (
        <ul className="tantalar-indexer-pauses__box">
          {paused.map((pause) => {
            const indexer = indexers.find(({ id }) => id === pause.id)!;
            const time = formatUpcomingTime(pause.recoverAt);
            return (
              <li key={pause.id} className="tantalar-indexer-pauses__item">
                <IconExclamationmarkTriangle aria-hidden="true" />
                <div className="tantalar-indexer-pauses__text">
                  <strong>{pause.name} is paused{time ? ` until ${time}` : ""}</strong>
                  <p>{pauseAdvice(indexer, pause.reason)}</p>
                </div>
                {pause.reason === "provider"
                  ? <Button variant="default" size="compact-sm" aria-label={`View activity of ${pause.name}`} onClick={() => onActivity(indexer)}>View activity</Button>
                  : <Button variant="default" size="compact-sm" aria-label={`Change limits of ${pause.name}`} disabled={disabled} onClick={() => onLimits(indexer)}>Change limits</Button>}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

type Search = IndexerActivity["recent"][number];
type Feed = NonNullable<IndexerActivity["feed"]>;

const UPLOAD_CHECKS: Record<Feed["state"], string> = {
  ok: "On",
  pending: "On, first check in the next run",
  waiting: "Waits for the pause to end",
  failed: "Last check failed",
  unsupported: "Not possible with this indexer",
  off: "Off",
};

/** The regular check of the newest uploads. It serves all titles with one request. */
function NewUploads({ feed, day }: { readonly feed: Feed; readonly day: IndexerActivity["day"] }) {
  const checked = formatUpcomingTime(feed.checkedAt);
  const next = feed.state === "waiting" || feed.state === "off" || feed.state === "unsupported" ? null : formatUpcomingTime(feed.nextAt);
  const note = feed.state === "unsupported" ? "This indexer gives no list of new uploads. Tantalar searches it for each title instead."
    : feed.gap ? "The last check did not read every new upload. The search for missing media covers the rest." : null;
  const active = feed.state !== "off" && feed.state !== "unsupported";
  return (
    <section>
      <h3>New uploads</h3>
      <Facts rows={[
        { label: "Regular check", value: UPLOAD_CHECKS[feed.state], tone: feed.state === "waiting" || feed.state === "failed" ? "warning" : undefined },
        active && checked ? { label: "Last check", value: checked } : null,
        next ? { label: "Next check", value: `From ${next}` } : null,
        active && checked ? { label: "Compared in 24 hours", value: (day.uploads ?? 0).toLocaleString() } : null,
        active && checked ? { label: "Matched your titles", value: (day.matched ?? 0).toLocaleString() } : null,
        active && checked ? { label: "Downloads started", value: (day.grabbed ?? 0).toLocaleString() } : null,
      ]} />
      {note ? <Text size="sm" c="var(--tantalar-color-text-dimmed)" mt="xs">{note}</Text> : null}
    </section>
  );
}

const OUTCOMES: Record<Search["outcome"], string> = {
  found: "Releases found",
  empty: "Nothing found",
  unsuitable: "No suitable release",
  failed: "Search failed",
  limited: "Refused by the indexer",
};

/** When an automatic search can ask for the title again. Null when that is not known or not planned. */
function nextSearch(search: Search, indexer: IndexerRecord, pause: PausedIndexer | undefined): string | null {
  if (!search.automatic || search.outcome === "found" || !indexer.enabled || indexer.searchModes?.automatic === false) return null;
  const end = Math.max(...[search.retryAt, pause?.recoverAt].map((time) => Date.parse(time ?? "") || 0));
  const time = formatUpcomingTime(end || null);
  return time ? `Automatic search possible from ${time}` : "Automatic search possible in the next run";
}

function Facts({ rows }: { readonly rows: ReadonlyArray<{ readonly label: string; readonly value: ReactNode; readonly tone?: string } | null> }) {
  return <dl className="tantalar-indexer-facts">
    {rows.filter((row) => row !== null).map(({ label, value, tone }) => <div key={label}><dt>{label}</dt><dd data-tone={tone}>{value}</dd></div>)}
  </dl>;
}

export function IndexerActivityPane({ indexer, onClose, onEdit, onTest, testing, disabled, feedback }: {
  readonly indexer: IndexerRecord;
  readonly onClose: () => void;
  readonly onEdit: () => void;
  readonly onTest: () => void;
  readonly testing: boolean;
  readonly disabled: boolean;
  readonly feedback: ReactNode;
}) {
  const query = useQuery({ queryKey: ["admin", "indexers", indexer.id, "activity"], queryFn: () => api.indexerActivity(indexer.id), retry: false, refetchInterval: 30_000 });
  const pauses = pausesOf(indexer);
  const connection = describeConnection(indexer);
  const manual = describeManual(indexer);
  const left = searchesLeft(indexer);
  const refused = (pause: PausedIndexer) => pause.reason === "provider" || pause.reason === "grabs-refused";
  const provider = pauses.find(refused);
  const own = pauses.find((pause) => !refused(pause));
  const automatic = indexer.enabled && indexer.searchModes?.automatic !== false;
  const { data } = query;
  return (
    <SidePane opened onClose={onClose} title={`${indexer.name} activity`} closeLabel="Close indexer activity">
      <div className="tantalar-indexer-activity">
        <section>
          <h3>Status</h3>
          <Facts rows={[
            connection ? { label: "Connection", value: connection.text, tone: connection.tone } : null,
            provider ? { label: "Pause by the indexer", value: describePause(provider), tone: "warning" } : null,
            own ? { label: "Pause by Tantalar", value: describePause(own), tone: "warning" } : null,
            left && !(own && own.reason !== "grabs") ? { label: "Search limit", value: left } : null,
            describeGrabs(indexer),
            describeNextGrab(indexer),
            { label: "Automatic searches", value: !automatic ? "Off" : pauses.length ? "Paused" : "On" },
            { label: "Searches by hand", value: manual.possible ? "Available" : manual.text },
          ]} />
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", marginTop: "0.75rem" }}>
            <Button variant="default" size="compact-sm" mih={40} loading={testing} disabled={disabled} onClick={onTest}>Test connection</Button>
            <Button variant="default" size="compact-sm" mih={40} disabled={disabled} onClick={onEdit}>Edit settings</Button>
          </div>
          <div style={{ position: "relative", marginTop: "0.5rem" }}>{feedback}</div>
        </section>
        {query.isError ? (
          <div role="alert">
            <p>Could not load the activity. {data ? "The numbers below may be out of date." : null}</p>
            <Button variant="default" size="compact-sm" mih={40} mt="xs" onClick={() => void query.refetch()}>Try again</Button>
          </div>
        ) : null}
        {query.isPending ? <Text size="sm" role="status">Loading activity…</Text> : null}
        {data ? <>
          {data.feed ? <NewUploads feed={data.feed} day={data.day} /> : null}
          <section>
            <h3>Requests in the last 24 hours</h3>
            <Facts rows={[
              { label: "Automatic searches", value: data.day.automatic.toLocaleString() },
              data.feed && (data.feed.state !== "off" || data.day.feed) ? { label: "Checks of new uploads", value: (data.day.feed ?? 0).toLocaleString() } : null,
              { label: "Searches by hand", value: data.day.manual.toLocaleString() },
              { label: "Connection tests", value: data.day.test.toLocaleString() },
              data.day.link ? { label: "Download links", value: data.day.link.toLocaleString() } : null,
              data.grabs === undefined ? null : { label: "Download requests (grabs)", value: data.grabs.toLocaleString() },
            ]} />
            <Text size="sm" mt="xs" c="var(--tantalar-color-text-dimmed)">Only requests from Tantalar. It cannot see other apps that use the same account.</Text>
          </section>
          <section>
            <h3>Results in the last 24 hours</h3>
            <Facts rows={[
              { label: "Releases found", value: data.day.found.toLocaleString() },
              { label: "Nothing found", value: data.day.empty.toLocaleString() },
              { label: "Failed", value: data.day.failed.toLocaleString() },
            ]} />
          </section>
          <section>
            <h3>Recent searches</h3>
            {data.waitingTitles ? <Text size="sm" c="var(--tantalar-color-text-dimmed)">{data.waitingTitles === 1 ? "1 title waits" : `${data.waitingTitles.toLocaleString()} titles wait`} before the next automatic search, because nothing suitable was found.</Text> : null}
            {data.recent.length ? (
              <ul className="tantalar-indexer-searches">
                {data.recent.map((search) => {
                  const next = nextSearch(search, indexer, pauses[0]);
                  return (
                    <li key={`${search.title}:${search.versionId ?? ""}:${search.at}`}>
                      <div>
                        <strong>{search.title || "Newest releases"}</strong>
                        <span>{OUTCOMES[search.outcome]} at {formatUpcomingTime(search.at)}</span>
                        <span>{search.automatic ? "Automatic" : "By hand"} · {counted(search.requests, "request")}</span>
                        {next ? <span>{next}</span> : null}
                      </div>
                      {search.kind && search.id ? (
                        <Button component="a" variant="default" size="compact-sm" mih={40} href={releasesHref(search.kind, search.id, search.episodeKey, search.versionId)}
                          aria-label={`Find releases for ${search.title}`}>Find releases</Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : <Text size="sm" c="var(--tantalar-color-text-dimmed)">Tantalar did not search this indexer yet.</Text>}
          </section>
        </> : null}
      </div>
    </SidePane>
  );
}
