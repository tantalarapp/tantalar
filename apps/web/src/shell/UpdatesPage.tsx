/**
 * Control → System → Updates. The page answers in this order: which version
 * runs here, if a newer one exists, how to install it, and what changes.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, CopyButton, Progress, Skeleton, Switch, Text } from "@mantine/core";
import type { AvailableUpdate, ReleaseNotes, UpdateStatus } from "@tantalar/contracts";
import { api } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Disclosure } from "../components/Disclosure";
import { formatDateTime, formatShortDate } from "../date";
import { GO_BACK_HREF, GUIDE_HREF, NO_ANSWER, UPDATE_COMMANDS, UPDATES_HREF, UPDATES_KEY, interruptions, splitPoint, useUpdates } from "./updates-model";
import "./settings-panels.css";
import "./updates.css";

const POLL_MS = 2_000;
const LATE_MS = 5 * 60_000;

export function UpdatesPage({ onUpdated = () => window.location.reload() }: { onUpdated?: () => void }) {
  const client = useQueryClient();
  const query = useUpdates();
  const status = query.data;
  const [busy, setBusy] = useState<"check" | "settings" | null>(null);
  const [notice, setNotice, severity, revision] = useActionFeedback();
  const late = useUpdateWatch(status, onUpdated);

  const { refetch } = query;
  // Streams, downloads and the last result change while the cached status is still fresh.
  useEffect(() => { void refetch(); }, [refetch]);

  const run = async (kind: "check" | "settings", action: () => Promise<UpdateStatus>, done: (next: UpdateStatus) => string | null) => {
    setBusy(kind);
    try {
      const next = await action();
      client.setQueryData(UPDATES_KEY, next);
      setNotice(done(next));
    } catch (error) { setNotice((error as Error).message, "error"); }
    finally { setBusy(null); }
  };
  const check = () => run("check", api.checkForUpdates, (next) =>
    next.check.error ? null : `${(next.available ?? next.current).label} is the newest version.`);

  if (!status) {
    return (
      <section className="tantalar-settings-panel" aria-label="Version" data-testid="updates-page">
        {query.isError ? (
          <div className="tantalar-settings-panel__head">
            <Text size="sm" role="alert">{(query.error as Error).message}</Text>
            <Button variant="default" size="xs" onClick={() => void refetch()}>Try again</Button>
          </div>
        ) : <div className="tantalar-settings-panel__body" role="status" aria-label="Loading"><Skeleton height={20} width={200} /><Skeleton height={14} width="60%" /></div>}
      </section>
    );
  }
  if (status.progress) return <div className="updates" data-testid="updates-page"><UpdateProgressPanel status={status} progress={status.progress} late={late} /></div>;

  const nightly = status.current.channel === "nightly";
  const { available } = status;
  return (
    <div className="updates" data-testid="updates-page">
      <ActionNotice message={notice} title="Updates" severity={severity} revision={revision} />
      <VersionPanel status={status} nightly={nightly} checking={busy === "check"} onCheck={() => void check()} />
      {available ? (
        <>
          <Install status={status} available={available} />
          <Changes notes={available.notes} />
        </>
      ) : null}
      {nightly ? null : (
        <section className="tantalar-settings-panel" aria-labelledby="updates-daily-heading">
          <div className="tantalar-settings-toggle">
            <div className="tantalar-settings-toggle__copy">
              <h2 id="updates-daily-heading">Check for updates every day</h2>
              <p className="tantalar-settings-help" id="updates-daily-help">
                Tantalar reads one public file from GitHub. It sends no information about you or your library. Nothing installs by itself.
              </p>
            </div>
            <Switch aria-label="Check for updates every day" aria-describedby="updates-daily-help" checked={status.check.enabled} disabled={busy === "settings"}
              onChange={(event) => {
                const enabled = event.currentTarget.checked;
                void run("settings", () => api.setUpdateCheck(enabled), () => enabled ? "Tantalar checks for updates every day." : "The daily check is off.");
              }} />
          </div>
        </section>
      )}
    </div>
  );
}

/**
 * Follow a running update. The server stops in the middle of it, so a failed
 * request is normal. A new version number means that the update is complete.
 * The answer is true after five minutes without progress.
 */
function useUpdateWatch(status: UpdateStatus | undefined, onUpdated: () => void): boolean {
  const client = useQueryClient();
  const [late, setLate] = useState(false);
  const updated = useRef(onUpdated);
  updated.current = onUpdated;
  const running = Boolean(status?.progress);
  const from = status?.current.version;
  useEffect(() => {
    if (!running || !from) return;
    let stopped = false;
    let waitingSince: number | null = null;
    let timer = 0;
    const tick = async () => {
      const version = await api.version().then((answer) => answer.version, () => null);
      if (stopped) return;
      if (version && version !== from) { updated.current(); return; }
      const next = version ? await api.updates().catch(() => null) : null;
      if (stopped) return;
      if (next) client.setQueryData(UPDATES_KEY, next);
      // The server often stops before this page hears that the download is complete.
      else if (!version) client.setQueryData<UpdateStatus>(UPDATES_KEY, (last) => last?.progress ? { ...last, progress: { state: "installing", version: last.progress.version } } : last);
      if (next?.progress?.state === "downloading") waitingSince = null;
      else waitingSince ??= Date.now();
      setLate(waitingSince !== null && Date.now() - waitingSince >= (status?.install === "docker" ? 4 * LATE_MS : LATE_MS));
      timer = window.setTimeout(() => void tick(), POLL_MS);
    };
    timer = window.setTimeout(() => void tick(), POLL_MS);
    return () => { stopped = true; window.clearTimeout(timer); setLate(false); };
  }, [running, from, client, status?.install]);
  return late;
}

function VersionPanel({ status, nightly, checking, onCheck }: { status: UpdateStatus; nightly: boolean; checking: boolean; onCheck: () => void }) {
  const { current, available, check, lastResult } = status;
  const heading = nightly ? "Nightly build"
    : available ? `Tantalar ${available.label} is available`
      : check.error ? "Could not check for updates"
        : check.lastCheckedAt ? "Tantalar is up to date" : "Not checked for updates yet";
  const lastLabel = lastResult ? available?.notes.find((notes) => notes.version === lastResult.version)?.label
    ?? (lastResult.version === current.version ? current.label : lastResult.version) : null;
  return (
    <section className="tantalar-settings-panel" aria-labelledby="updates-version-heading">
      <div className="tantalar-settings-panel__head updates-head">
        <h2 id="updates-version-heading">{heading}</h2>
        {nightly ? null : <Button variant="default" size="xs" loading={checking} onClick={onCheck}>Check now</Button>}
      </div>
      {nightly ? (
        <p className="tantalar-settings-panel__lead">
          Tantalar does not check for newer nightly builds. To get one, download the nightly image again. The steps are in the <Link href={GUIDE_HREF}>install guide</Link>.
        </p>
      ) : check.error ? (
        <p className="tantalar-settings-panel__lead" role="status">{available ? "The newest check failed. " : ""}{check.error}</p>
      ) : null}
      <dl className="tantalar-settings-rows">
        <Row label="Installed version"><VersionName label={current.label} version={current.version} /></Row>
        {available ? (
          <Row label="Newest version">
            <VersionName label={available.label} version={available.version} />
            <span className="tantalar-settings-help">Released {formatShortDate(available.publishedAt)}. <Link href={available.notesUrl}>Release page</Link></span>
          </Row>
        ) : null}
        {check.lastCheckedAt ? <Row label={check.error ? "Last complete check" : "Last check"}><span className="updates-number">{formatDateTime(check.lastCheckedAt)}</span></Row> : null}
        {lastResult ? (
          <Row label="Last update">
            {lastResult.installed
              ? <span className="updates-number">{lastLabel} installed, {formatDateTime(lastResult.at)}</span>
              : <>
                <strong className="updates-failed">{lastLabel} did not install</strong>
                <span>{lastResult.error ? `${lastResult.error} ` : ""}{status.install === "docker" ? null : "The installed version still runs."}</span>
                <span className="tantalar-settings-help updates-number">{formatDateTime(lastResult.at)}</span>
              </>}
          </Row>
        ) : null}
      </dl>
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div className="tantalar-settings-row"><dt>{label}</dt><dd>{children}</dd></div>;
}

/** The label is the version with a space: "0.1.0 alpha.20261225.1307". Older versions have another label. */
function VersionName({ label, version }: { label: string; version: string }) {
  return <span>{label} {label === version.replace("-", " ") ? null : <span className="tantalar-settings-mono updates-quiet">{version}</span>}</span>;
}

function Link({ href, children }: { href: string; children: ReactNode }) {
  return <a className="updates-link" href={href} target="_blank" rel="noreferrer">{children}</a>;
}

/** The notes are plain text. Only a complete https address becomes a link. */
function NoteText({ children }: { children: string }) {
  return children.split(/(https:\/\/[^\s<>"]+[^\s<>".,;:!?)])/).map((part, index) =>
    index % 2 ? <Link key={index} href={part}>{part.replace(/^https:\/\//, "")}</Link> : part);
}

function Points({ points }: { points: readonly string[] }) {
  return (
    <ul className="updates-list">
      {points.map((point, index) => {
        const { topic, text } = splitPoint(point);
        return (
          <li key={index} data-topic={topic ? true : undefined}>
            {topic ? <strong>{topic}</strong> : null}
            <span><NoteText>{text}</NoteText></span>
          </li>
        );
      })}
    </ul>
  );
}

function Changes({ notes }: { notes: readonly ReleaseNotes[] }) {
  const [newest, ...older] = notes.filter((version) => version.changes.length > 0);
  if (!newest) return null;
  return (
    <section className="tantalar-settings-panel" aria-labelledby="updates-changes-heading">
      <div className="tantalar-settings-panel__head"><h2 id="updates-changes-heading">What changes</h2></div>
      {older.length > 0 ? <h3 className="updates-version">{newest.label}</h3> : null}
      <Points points={newest.changes} />
      {older.length > 0 ? (
        <div className="updates-older">
          <Disclosure label={older.length === 1 ? `Changes of ${older[0]!.label}` : `Changes of ${older.length} older versions`}>
            {older.map((version) => (
              <div key={version.version}>
                <h3 className="updates-version">{version.label}</h3>
                <Points points={version.changes} />
              </div>
            ))}
          </Disclosure>
        </div>
      ) : null}
    </section>
  );
}

function Install({ status, available }: { status: UpdateStatus; available: AvailableUpdate }) {
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const commands = available.dockerManaged ? [] : UPDATE_COMMANDS[status.install];
  const interrupted = interruptions(status.active);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      client.setQueryData(UPDATES_KEY, await api.installUpdate(available.version));
      setConfirming(false);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  };
  if (status.install === "docker" && available.installBlocked === null) {
    return (
      <section className="tantalar-settings-panel" aria-label="Install update">
        <div className="tantalar-settings-panel__head updates-install">
          <div>
            <h2>Update Tantalar</h2>
            <p className="tantalar-settings-help">
              Tantalar checks the download, backs up the database and restarts.
              {interrupted ? <strong> {interrupted} The restart will interrupt this work.</strong> : null}
            </p>
            {error ? <p role="alert" className="updates-failed">{error}</p> : null}
          </div>
          <Button loading={busy} onClick={() => void start()}>Update now</Button>
        </div>
      </section>
    );
  }
  return (
    <section className="tantalar-settings-panel" aria-labelledby="updates-install-heading">
      <div className="tantalar-settings-panel__head"><h2 id="updates-install-heading">Install {available.label}</h2></div>
      {available.installBlocked === null ? (
        <>
          <p className="tantalar-settings-panel__lead">
            Tantalar downloads the new version, checks it and restarts. If the download or the installation fails, this version stays.
            Tantalar copies the database before the new version starts, so you can <Link href={GO_BACK_HREF}>go back</Link>.
          </p>
          <div className="tantalar-settings-panel__foot">
            <Button onClick={() => { setError(null); setConfirming(true); void client.invalidateQueries({ queryKey: UPDATES_KEY }); }}>Update now</Button>
          </div>
          <ConfirmDialog opened={confirming} destructive={false} title={`Update to ${available.label}?`} confirmLabel="Update now" busy={busy} error={error}
            onCancel={() => setConfirming(false)} onConfirm={() => void start()}>
            <Text size="sm">
              {interrupted ? <strong>{interrupted} </strong> : null}
              Tantalar stops for a short time during the update{interrupted ? ", so this work stops too." : "."}
            </Text>
          </ConfirmDialog>
        </>
      ) : (
        <>
          <p className="tantalar-settings-panel__lead">{available.installBlocked}</p>
          {commands.length > 0 ? (
            <ol className="updates-steps" data-single={commands.length === 1 || undefined}>
              {commands.map(({ text, command }) => (
                <li key={command}>
                  <span>{text}</span>
                  <span className="updates-command">
                    <code tabIndex={0}>{command}</code>
                    <CopyButton value={command}>
                      {({ copied, copy }) => <Button variant="default" size="xs" w={76} onClick={copy}>{copied ? "Copied" : "Copy"}</Button>}
                    </CopyButton>
                  </span>
                </li>
              ))}
            </ol>
          ) : null}
          <p className="updates-more tantalar-settings-help">
            {available.dockerManaged ? "See the " : status.install === "docker" ? "For docker run or Unraid, see the " : "All steps are in the "}
            <Link href={GUIDE_HREF}>install guide</Link>.
            {status.install === "linux" ? " If you installed Tantalar with sudo, use sudo sh at the end of the command." : null}
          </p>
        </>
      )}
    </section>
  );
}

function UpdateProgressPanel({ status, progress, late }: { status: UpdateStatus; progress: NonNullable<UpdateStatus["progress"]>; late: boolean }) {
  const label = status.available?.version === progress.version ? status.available.label : progress.version;
  const downloading = progress.state === "downloading";
  return (
    <section className="tantalar-settings-panel" aria-labelledby="updates-progress-heading">
      <div className="tantalar-settings-panel__head"><h2 id="updates-progress-heading">{late ? "The update takes longer than normal" : `Updating to ${label}`}</h2></div>
      <div className="updates-progress">
        {late ? (
          <div role="alert">
            <p>{NO_ANSWER[status.install]}</p>
            <p className="tantalar-settings-help">This page opens again when Tantalar answers. More help is in the <Link href={GUIDE_HREF}>install guide</Link>.</p>
          </div>
        ) : (
          <>
            <Progress value={downloading ? progress.percent : 100} animated={!downloading} size="sm" aria-label={downloading ? "Download" : "Installing"} transitionDuration={180} />
            <p className="updates-progress__state">
              <strong role="status">{downloading ? "Downloading" : "Installing"}</strong>
              {downloading ? <span className="updates-number">{progress.percent}%</span> : null}
            </p>
            <p className="tantalar-settings-help">
              {status.install === "docker" ? "Tantalar checks the download and backs up the database before it restarts. This page will refresh automatically." : downloading ? "You can use Tantalar until the download is complete." : "Tantalar restarts now. This page opens again when the new version runs."}
            </p>
          </>
        )}
      </div>
    </section>
  );
}

/** One quiet line on the Overview. An update is not a fault, so it stays out of the health status. */
export function UpdateLine() {
  const available = useUpdates().data?.available;
  if (!available) return null;
  return (
    <p className="updates-line" data-testid="update-line">
      Tantalar {available.label} is available. <a className="updates-link" href={UPDATES_HREF}>See what changes</a>
    </p>
  );
}
