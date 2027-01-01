/**
 * Control → System → Updates. Answers in one glance: what version runs here,
 * whether an update is ready, how to install it, and live stage-by-stage
 * progress while an update runs.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, CopyButton, Skeleton, Switch, Text } from "@mantine/core";
import { IconArrowUpCircleFill, IconCheckmark, IconCheckmarkCircle, IconExclamationmarkTriangle, IconSquareOnSquare, IconXmark, IconXmarkCircle } from "symbols-react";
import type { AvailableUpdate, InstallHistoryEntry, ReleaseHistoryEntry, ReleaseNotes, UpdateHistory, UpdateStatus } from "@tantalar/contracts";
import { api } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Disclosure } from "../components/Disclosure";
import { SegmentedButtonGroup } from "../components/SegmentedSwitch";
import { StatusMark } from "../components/StatusIndicator";
import { formatDateTime, formatShortDate } from "../date";
import { show } from "../notifications";
import {
  BACKUPS_HREF,
  GO_BACK_HREF,
  GUIDE_HREF,
  NO_ANSWER,
  RELEASES_HREF,
  UPDATE_COMMANDS,
  UPDATES_HREF,
  UPDATES_KEY,
  consumeCompletedUpdate,
  dockerUpdateSteps,
  formatUpdateElapsed,
  installMethodLabel,
  interruptions,
  kubernetesUpdateSteps,
  splitPoint,
  summarizeUpdateProgress,
  unraidUpdateSteps,
  updateGuideFor,
  updateTargetLabel,
  useUpdates,
  useUpdateWatch,
  type Command,
  type CompletedUpdateNotice,
  type DockerUpdateMode,
} from "./updates-model";
import "./settings-panels.css";
import "./updates.css";

export function UpdatesPage({ onUpdated = () => window.location.reload() }: { onUpdated?: () => void }) {
  const client = useQueryClient();
  const query = useUpdates();
  const status = query.data;
  const [busy, setBusy] = useState<"check" | "settings" | null>(null);
  const [notice, setNotice, severity, revision] = useActionFeedback();
  const [completed, setCompleted] = useState<CompletedUpdateNotice | null>(() => consumeCompletedUpdate());
  const { late, reconnecting } = useUpdateWatch(status, { onUpdated, primary: true });

  // A new version, a check and a failed update each add to the history.
  const history = useQuery({
    queryKey: [...UPDATES_KEY, "history", status?.current.version, status?.check.lastCheckedAt, status?.lastResult?.at],
    queryFn: ({ signal }) => api.updateHistory({ signal }),
    enabled: Boolean(status && !status.progress),
    retry: false,
    placeholderData: (previous: UpdateHistory | undefined) => previous,
  });

  const { refetch } = query;
  // Streams, downloads and the last result change while the cached status is still fresh.
  useEffect(() => { void refetch(); }, [refetch]);

  useEffect(() => {
    if (!completed) return;
    show({
      key: `system-update-complete:${completed.version}`,
      severity: "success",
      title: `Updated to ${completed.label}`,
      message: "Tantalar restarted and is running the new version.",
      inline: true,
    });
  }, [completed]);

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
      <section className="updates-card" aria-label="Version" data-testid="updates-page">
        {query.isError ? (
          <div className="updates-card__head">
            <Text size="sm" role="alert">{(query.error as Error).message}</Text>
            <Button variant="default" size="xs" onClick={() => void refetch()}>Try again</Button>
          </div>
        ) : (
          <div className="updates-card__body" role="status" aria-label="Loading">
            <Skeleton height={22} width={220} />
            <Skeleton height={14} width="65%" />
            <Skeleton height={14} width="40%" />
          </div>
        )}
      </section>
    );
  }

  if (status.progress) {
    return (
      <div className="updates updates--live" data-testid="updates-page">
        <UpdateProgressView status={status} progress={status.progress} late={late} reconnecting={reconnecting} />
      </div>
    );
  }

  const nightly = status.current.channel === "nightly";
  const { available } = status;

  return (
    <div className="updates" data-testid="updates-page">
      <ActionNotice message={notice} title="Updates" severity={severity} revision={revision} />
      {completed ? (
        <div className="updates-banner" role="status" data-testid="update-completed-banner">
          <IconCheckmarkCircle className="updates-banner__icon" aria-hidden="true" />
          <div className="updates-banner__copy">
            <strong>Updated to {completed.label}</strong>
            <span>Tantalar restarted and is running the new version.</span>
          </div>
          <button type="button" className="updates-banner__dismiss" aria-label="Dismiss update confirmation" onClick={() => setCompleted(null)}>
            <IconXmark aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <div className="updates-grid">
        <div className="updates-main">
          <StatusHero
            status={status}
            nightly={nightly}
            checking={busy === "check"}
            onCheck={() => void check()}
          />
          {nightly ? null : (
            <ReleaseHistory
              available={available}
              releases={history.data?.releases}
              installed={status.current.version}
              checked={status.check.lastCheckedAt !== null}
              error={history.error}
              onRetry={() => void history.refetch()}
            />
          )}
        </div>

        <aside className="updates-aside" aria-label="Update settings and history">
          <UpdateSettingsPanel
            status={status}
            nightly={nightly}
            disabled={busy === "settings"}
            onToggle={(enabled) => {
              void run("settings", () => api.setUpdateCheck(enabled), () => enabled ? "Tantalar checks for updates every day." : "The daily check is off.");
            }}
          />
          {history.data?.installs.length ? (
            <InstallHistory installs={history.data.installs} currentVersion={status.current.version} />
          ) : null}
        </aside>
      </div>
    </div>
  );
}

function StatusHero({
  status,
  nightly,
  checking,
  onCheck,
}: {
  status: UpdateStatus;
  nightly: boolean;
  checking: boolean;
  onCheck: () => void;
}) {
  const { current, available, check, lastResult } = status;
  const heading = nightly ? "Nightly build"
    : available ? `Tantalar ${available.label} is available`
      : check.error ? "Could not check for updates"
        : check.lastCheckedAt ? "Tantalar is up to date" : "Not checked for updates yet";
  const tone = nightly || available ? "info" : check.error ? "warning" : check.lastCheckedAt ? "success" : "unknown";
  const lastLabel = lastResult
    ? available?.notes.find((notes) => notes.version === lastResult.version)?.label
      ?? (lastResult.version === current.version ? current.label : lastResult.version)
    : null;

  return (
    <section className="updates-card updates-hero" data-available={available ? true : undefined} aria-labelledby="updates-version-heading">
      <div className="updates-card__head updates-head">
        <div className="updates-head__title">
          <StatusMark tone={tone} />
          <h2 id="updates-version-heading">{heading}</h2>
        </div>
        {nightly ? null : (
          <Button variant="default" size="xs" loading={checking} onClick={onCheck}>Check now</Button>
        )}
      </div>

      {nightly ? (
        <div className="updates-hero__section">
          <div className="updates-version-strip">
            <span className="updates-version-strip__label">Installed</span>
            <span className="updates-version-row">
              <strong className="updates-version-strip__value"><VersionName label={current.label} version={current.version} /></strong>
              <VersionTagCopy kind="installed" version={current.version} />
            </span>
          </div>
          <p className="updates-help">
            Tantalar does not check for newer nightly builds. To get one, download the nightly image again. The steps are in the <Link href={GUIDE_HREF}>update guide</Link>.
          </p>
        </div>
      ) : available ? (
        <>
          <div className="updates-hero__section">
            <div className="updates-transition" aria-label="Version change">
              <div className="updates-transition__item">
                <span className="updates-transition__label">Installed</span>
                <span className="updates-version-row">
                  <span className="updates-transition__value"><VersionName label={current.label} version={current.version} /></span>
                  <VersionTagCopy kind="installed" version={current.version} />
                </span>
              </div>
              <span className="updates-transition__arrow" aria-hidden="true">→</span>
              <div className="updates-transition__item">
                <span className="updates-transition__label">Available</span>
                <span className="updates-version-row">
                  <strong className="updates-transition__value updates-transition__value--next"><VersionName label={available.label} version={available.version} /></strong>
                  <VersionTagCopy kind="available" version={available.version} />
                </span>
              </div>
            </div>
            <p className="updates-meta-line">
              Released {formatShortDate(available.publishedAt)} · <Link href={available.notesUrl}>Release page</Link>
            </p>
            {check.error ? (
              <p className="updates-inline-note" role="status">
                <IconExclamationmarkTriangle className="updates-inline-note__icon" aria-hidden="true" />
                <span>The newest check failed. {check.error}</span>
              </p>
            ) : null}
          </div>
          {lastResult && !lastResult.installed ? (
            <LastFailureBanner label={lastLabel!} lastResult={lastResult} install={status.install} />
          ) : null}
          <InstallSection status={status} available={available} />
        </>
      ) : (
        <div className="updates-hero__section">
          <div className="updates-version-strip">
            <span className="updates-version-strip__label">Installed version</span>
            <span className="updates-version-row">
              <strong className="updates-version-strip__value"><VersionName label={current.label} version={current.version} /></strong>
              <VersionTagCopy kind="installed" version={current.version} />
            </span>
          </div>
          {check.error ? (
            <p className="updates-inline-note" role="status">
              <IconExclamationmarkTriangle className="updates-inline-note__icon" aria-hidden="true" />
              <span>{check.error}</span>
            </p>
          ) : !check.lastCheckedAt ? (
            <p className="updates-help">
              Select Check now to look for a newer signed release.
            </p>
          ) : null}
          {lastResult && !lastResult.installed ? (
            <LastFailureBanner label={lastLabel!} lastResult={lastResult} install={status.install} />
          ) : null}
        </div>
      )}
    </section>
  );
}

function LastFailureBanner({
  label,
  lastResult,
  install,
}: {
  label: string;
  lastResult: NonNullable<UpdateStatus["lastResult"]>;
  install: UpdateStatus["install"];
}) {
  return (
    <div className="updates-failure" role="status">
      <IconXmarkCircle className="updates-failure__icon" aria-hidden="true" />
      <div className="updates-failure__copy">
        <strong className="updates-failed">{label} did not install</strong>
        <span>
          {lastResult.error ? `${lastResult.error} ` : ""}
          {install === "docker" ? null : "The installed version still runs."}
        </span>
        <span className="updates-help updates-number">{formatDateTime(lastResult.at)}</span>
        {lastResult.log?.length ? (
          <div className="updates-failure__log">
            <Disclosure label="Update log">
              <UpdateConsole lines={lastResult.log} embedded />
            </Disclosure>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function VersionTagCopy({ kind, version }: { kind: "installed" | "available"; version: string }) {
  return (
    <CopyButton value={version}>
      {({ copied, copy }) => (
        <button
          type="button"
          className="updates-version-copy"
          data-copied={copied || undefined}
          aria-label={`Copy ${kind} version tag ${version}`}
          title={copied ? `Copied ${version}` : `Copy ${version}`}
          onClick={copy}
        >
          {copied ? <IconCheckmark aria-hidden="true" /> : <IconSquareOnSquare aria-hidden="true" />}
        </button>
      )}
    </CopyButton>
  );
}

function UpdateSettingsPanel({
  status,
  nightly,
  disabled,
  onToggle,
}: {
  status: UpdateStatus;
  nightly: boolean;
  disabled: boolean;
  onToggle: (enabled: boolean) => void;
}) {
  const { available, check } = status;
  const dockerManaged = available?.dockerManaged ?? (status.install === "docker" && available?.installBlocked === null);
  const method = installMethodLabel(status.install, dockerManaged);

  if (nightly) {
    return (
      <section className="updates-card" aria-label="Install method">
        <dl className="updates-meta-footer updates-meta-footer--solo">
          <div className="updates-meta-footer__row">
            <dt>Install method</dt>
            <dd>{method}</dd>
          </div>
        </dl>
      </section>
    );
  }

  return (
    <section className="updates-card" aria-labelledby="updates-daily-heading">
      <div className="updates-toggle">
        <div className="updates-toggle__copy">
          <h2 id="updates-daily-heading">Check for updates every day</h2>
          <p className="updates-help" id="updates-daily-help">
            Tantalar reads one public file from GitHub. It sends no information about you or your library. Nothing installs by itself.
          </p>
        </div>
        <Switch
          aria-label="Check for updates every day"
          aria-describedby="updates-daily-help"
          checked={check.enabled}
          disabled={disabled}
          onChange={(event) => onToggle(event.currentTarget.checked)}
        />
      </div>
      <dl className="updates-meta-footer">
        <div className="updates-meta-footer__row">
          <dt>Install method</dt>
          <dd>{method}</dd>
        </div>
        {check.lastCheckedAt ? (
          <div className="updates-meta-footer__row">
            <dt>{check.error ? "Last complete check" : "Last check"}</dt>
            <dd className="updates-number">{formatDateTime(check.lastCheckedAt)}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}

const DOCKER_MODE_OPTIONS: ReadonlyArray<{ readonly value: DockerUpdateMode; readonly label: string; readonly content: string }> = [
  { value: "compose", label: "Docker Compose", content: "Docker Compose" },
  { value: "run", label: "docker run", content: "docker run" },
];

function CommandSteps({ steps }: { steps: readonly Command[] }) {
  if (steps.length === 0) return null;
  return (
    <ol className="updates-steps" data-single={steps.length === 1 || undefined}>
      {steps.map(({ text, command }, index) => (
        <li key={command ?? `${index}-${text}`}>
          <span>{text}</span>
          {command ? (
            <span className="updates-command">
              <code tabIndex={0}>{command}</code>
              <CopyButton value={command}>
                {({ copied, copy }) => <Button variant="default" size="xs" className="updates-command__copy" onClick={copy}>{copied ? "Copied" : "Copy"}</Button>}
              </CopyButton>
            </span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function InstallSection({ status, available }: { status: UpdateStatus; available: AvailableUpdate }) {
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dockerMode, setDockerMode] = useState<DockerUpdateMode>("compose");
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
      <div className="updates-install-block">
        <div className="updates-install-block__copy">
          <p className="updates-help">
            Tantalar checks the signed image, backs up the database and restarts.
          </p>
          {interrupted ? (
            <p className="updates-interruption">
              <IconExclamationmarkTriangle className="updates-interruption__icon" aria-hidden="true" />
              <span><strong>{interrupted}</strong> The restart will interrupt this work.</span>
            </p>
          ) : null}
          {error ? <p role="alert" className="updates-failed">{error}</p> : null}
        </div>
        <Button className="updates-install-block__cta" loading={busy} onClick={() => void start()}>Update now</Button>
      </div>
    );
  }

  if (available.installBlocked === null) {
    return (
      <div className="updates-install-block">
        <div className="updates-install-block__copy">
          <p className="updates-help">
            Tantalar downloads the update, verifies it and restarts. If anything fails, this version stays. A database backup is saved first so you can <Link href={GO_BACK_HREF}>go back</Link>.
          </p>
          {interrupted ? (
            <p className="updates-interruption">
              <IconExclamationmarkTriangle className="updates-interruption__icon" aria-hidden="true" />
              <span><strong>{interrupted}</strong> The restart will interrupt this work.</span>
            </p>
          ) : null}
        </div>
        <Button
          className="updates-install-block__cta"
          onClick={() => {
            setError(null);
            setConfirming(true);
            void client.invalidateQueries({ queryKey: UPDATES_KEY });
          }}
        >
          Update now
        </Button>
        <ConfirmDialog
          opened={confirming}
          destructive={false}
          title={`Update to ${available.label}?`}
          confirmLabel="Update now"
          busy={busy}
          error={error}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void start()}
        >
          <Text size="sm">
            {interrupted ? <strong>{interrupted} </strong> : null}
            Tantalar stops for a short time during the update{interrupted ? ", so this work stops too." : "."}
          </Text>
        </ConfirmDialog>
      </div>
    );
  }

  const isContainer = status.install === "docker" || status.install === "unraid" || status.install === "kubernetes";
  const showDockerSwitch = status.install === "docker" && !available.dockerManaged;
  const steps: readonly Command[] = available.dockerManaged
    ? []
    : status.install === "unraid"
      ? unraidUpdateSteps(available.version)
      : status.install === "kubernetes"
        ? kubernetesUpdateSteps(available.version)
        : status.install === "docker"
          ? dockerUpdateSteps(dockerMode, available.version)
          : UPDATE_COMMANDS[status.install];
  const guide = updateGuideFor(status.install, dockerMode);

  return (
    <div className="updates-manual">
      <p className="updates-help">{available.installBlocked}</p>

      <div className="updates-backup-bar">
        <div className="updates-backup-bar__copy">
          <strong>Save a backup first</strong>
          <span>
            {isContainer
              ? "Export your configuration and database before replacing the container. With PostgreSQL, use pg_dump."
              : "Export your configuration and database before installing the update."}
          </span>
        </div>
        <Button component="a" href={BACKUPS_HREF} variant="default" size="xs" className="updates-backup-bar__cta">
          Open Configuration and backups
        </Button>
      </div>

      {showDockerSwitch ? (
        <div className="updates-mode-bar">
          <span className="updates-mode-bar__label">Deployment method</span>
          <SegmentedButtonGroup
            aria-label="Docker update method"
            value={dockerMode}
            onChange={setDockerMode}
            options={DOCKER_MODE_OPTIONS}
            className="updates-mode-bar__switch"
          />
        </div>
      ) : null}

      <CommandSteps steps={steps} />

      <p className="updates-help">
        Full instructions are in the <Link href={guide.href}>{guide.label}</Link>.
        {status.install === "linux" ? " If you installed Tantalar with sudo, use sudo sh at the end of the command." : null}
      </p>
    </div>
  );
}

function UpdateProgressView({
  status,
  progress,
  late,
  reconnecting,
}: {
  status: UpdateStatus;
  progress: NonNullable<UpdateStatus["progress"]>;
  late: boolean;
  reconnecting: boolean;
}) {
  const [fallbackStartedAt] = useState(() => new Date().toISOString());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const label = updateTargetLabel(status, progress);
  const summary = summarizeUpdateProgress(progress, status.install);
  const elapsed = formatUpdateElapsed(progress.startedAt ?? fallbackStartedAt, now);
  const isReconnecting = reconnecting || summary.reconnecting;
  const hasNotes = Boolean(status.available?.notes.some((entry) => entry.changes.length > 0));

  const guidance = isReconnecting
    ? "Tantalar stops briefly while switching versions. Temporary connection drops are expected. This page refreshes automatically once the new version responds."
    : summary.stage === "downloading"
      ? "You can keep using Control while the download finishes. The header activity panel tracks this update."
      : "Tantalar verifies the release and backs up the database before restarting. This page refreshes automatically when complete.";

  return (
    <div className={hasNotes ? "updates-grid updates-grid--live" : "updates-live-single"}>
      <section className="updates-card updates-live" aria-labelledby="updates-progress-heading">
        <div className="updates-card__head updates-live__head">
          <div className="updates-head__title">
            <StatusMark tone={late ? "warning" : "active"} />
            <h2 id="updates-progress-heading">
              {late ? "The update takes longer than normal" : `Updating to ${label}`}
            </h2>
          </div>
          <div className="updates-live__meta updates-number">
            {summary.stepNumber !== null ? <span>Step {summary.stepNumber} of {summary.totalSteps}</span> : null}
            {summary.stepNumber !== null && elapsed ? <span aria-hidden="true">·</span> : null}
            {elapsed ? <span aria-label="Elapsed time">{elapsed}</span> : null}
          </div>
        </div>

        <div className="updates-live__versions">
          <span>{status.current.label}</span>
          <span className="updates-transition__arrow" aria-hidden="true">→</span>
          <strong>{label}</strong>
        </div>

        {late ? (
          <div className="updates-late" role="alert">
            <IconExclamationmarkTriangle className="updates-late__icon" aria-hidden="true" />
            <div className="updates-late__copy">
              <p>{NO_ANSWER[status.install]}</p>
              <p className="updates-help">
                This page opens again when Tantalar answers. More help is in the <Link href={GUIDE_HREF}>update guide</Link>.
              </p>
            </div>
          </div>
        ) : (
          <div className="updates-meter-block">
            <div className="updates-meter-block__head">
              <strong role="status" className="updates-meter-block__stage">{summary.stageLabel}</strong>
              {summary.overallPercent !== null ? (
                <span className="updates-meter-block__percent updates-number">{summary.overallPercent}%</span>
              ) : null}
            </div>
            <div
              className="updates-meter"
              role="progressbar"
              aria-label={summary.stageLabel}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={summary.overallPercent ?? undefined}
              data-indeterminate={summary.overallPercent === null || undefined}
              data-reconnecting={isReconnecting || undefined}
            >
              <div
                className="updates-meter__fill"
                style={summary.overallPercent !== null ? { transform: `scaleX(${summary.overallPercent / 100})` } : undefined}
              />
            </div>
            {summary.detail ? (
              <p className="updates-meter-block__detail updates-number">{summary.detail}</p>
            ) : null}
            <p className="updates-help">{guidance}</p>
          </div>
        )}

        {summary.steps.length > 0 ? (
          <ol className="updates-timeline" aria-label="Update stages">
            {summary.steps.map((step, index) => (
              <li key={step.id} className="updates-timeline__item" data-status={step.status}>
                <span className="updates-timeline__marker" aria-hidden="true">
                  {step.status === "done" ? (
                    <IconCheckmarkCircle className="updates-timeline__check" />
                  ) : step.status === "active" ? (
                    <span className="updates-timeline__dot" />
                  ) : (
                    <span className="updates-timeline__num updates-number">{index + 1}</span>
                  )}
                </span>
                <div className="updates-timeline__body">
                  <span className="updates-timeline__label">{step.label}</span>
                  {step.detail ? <span className="updates-timeline__detail updates-number">{step.detail}</span> : null}
                </div>
              </li>
            ))}
          </ol>
        ) : null}

        {progress.log?.length ? <UpdateConsole lines={progress.log} /> : null}
      </section>

      {hasNotes && status.available ? (
        <aside className="updates-aside" aria-label="Changes in this update">
          <Changes notes={status.available.notes} heading="Included in this update" compact />
        </aside>
      ) : null}
    </div>
  );
}

function parseLogParts(line: string): { stamp: string | null; text: string } {
  const match = /^(\[\d{2}:\d{2}:\d{2}\])\s+(.+)$/.exec(line);
  return match ? { stamp: match[1]!, text: match[2]! } : { stamp: null, text: line };
}

function UpdateConsole({ lines, embedded = false }: { lines: readonly string[]; embedded?: boolean }) {
  const [open, setOpen] = useState(true);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const text = lines.join("\n");

  useEffect(() => {
    const node = bodyRef.current;
    if (!node || !open || !stickToBottom.current) return;
    node.scrollTop = node.scrollHeight;
  }, [text, open]);

  const handleScroll = () => {
    const node = bodyRef.current;
    if (!node) return;
    stickToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
  };

  if (embedded) {
    return (
      <div className="updates-console updates-console--embedded" data-testid="update-console">
        <div className="updates-console__body" role="log" aria-label="Update log" tabIndex={0}>
          {lines.map((line, index) => {
            const { stamp, text: message } = parseLogParts(line);
            return (
              <div key={index} className="updates-console__line">
                {stamp ? <span className="updates-console__stamp">{stamp}</span> : null}
                <span className="updates-console__text">{message}</span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="updates-console" data-testid="update-console">
      <div className="updates-console__head">
        <span className="updates-console__title">Live output (UTC)</span>
        <div className="updates-console__actions">
          <CopyButton value={text}>
            {({ copied, copy }) => (
              <button type="button" className="updates-console__btn" onClick={copy}>
                {copied ? "Copied" : "Copy"}
              </button>
            )}
          </CopyButton>
          <button
            type="button"
            className="updates-console__btn"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? "Hide" : "Show"}
          </button>
        </div>
      </div>
      {open ? (
        <div
          ref={bodyRef}
          className="updates-console__body"
          role="log"
          aria-label="Live update output"
          tabIndex={0}
          onScroll={handleScroll}
        >
          {lines.map((line, index) => {
            const { stamp, text: message } = parseLogParts(line);
            const latest = index === lines.length - 1;
            return (
              <div key={index} className="updates-console__line" data-latest={latest || undefined}>
                {stamp ? <span className="updates-console__stamp">{stamp}</span> : null}
                <span className="updates-console__text">{message}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** The label is the version with a space: "0.1.0 alpha.20261225.1307". Older versions have another label. */
function VersionName({ label, version }: { label: string; version: string }) {
  return (
    <span>
      {label}
      {label === version.replace("-", " ") ? null : (
        <> <span className="tantalar-settings-mono updates-quiet">{version}</span></>
      )}
    </span>
  );
}

function Link({ href, children }: { href: string; children: ReactNode }) {
  return <a className="updates-link" href={href} target="_blank" rel="noreferrer">{children}</a>;
}

/** The notes are plain text. Only a complete https address becomes a link. */
function NoteText({ children }: { children: string }) {
  return children.split(/(https:\/\/[^\s<>"]+[^\s<>".,;:!?)])/).map((part, index) =>
    index % 2 ? <Link key={index} href={part}>{part.replace(/^https:\/\//, "")}</Link> : part);
}

function Points({ points, compact = false }: { points: readonly string[]; compact?: boolean }) {
  return (
    <ul className="updates-list" data-compact={compact || undefined}>
      {points.map((point, index) => {
        const { topic, text } = splitPoint(point);
        return (
          <li key={index} data-topic={topic ? true : undefined}>
            {topic ? <span className="updates-topic">{topic}</span> : null}
            <span className="updates-point__text"><NoteText>{text}</NoteText></span>
          </li>
        );
      })}
    </ul>
  );
}

/** Every change of one version, below its short list. Closed until the person opens it. */
function FullChangelog({ label, details, compact = false }: { label: string; details: ReleaseNotes["details"]; compact?: boolean }) {
  if (!details?.length) return null;
  return (
    <Disclosure label="Full changelog" ariaLabel={`Full changelog for ${label}`} className="updates-full">
      {details.map(({ group, changes }) => (
        <section key={group} className="updates-full__group">
          <h4>{group}</h4>
          <Points points={changes} compact={compact} />
        </section>
      ))}
    </Disclosure>
  );
}

function Changes({
  notes,
  heading,
  compact = false,
}: {
  notes: readonly ReleaseNotes[];
  heading: string;
  compact?: boolean;
}) {
  const [newest, ...older] = notes.filter((version) => version.changes.length > 0);
  if (!newest) return null;
  const headingId = compact ? "updates-included-heading" : "updates-changes-heading";
  return (
    <section className="updates-card" aria-labelledby={headingId}>
      <div className="updates-card__head">
        <h2 id={headingId}>{heading}</h2>
      </div>
      {older.length > 0 ? <h3 className="updates-version">{newest.label}</h3> : null}
      <Points points={newest.changes} compact={compact} />
      <FullChangelog label={newest.label} details={newest.details} compact={compact} />
      {older.length > 0 ? (
        <div className="updates-older">
          <Disclosure label={older.length === 1 ? `Changes of ${older[0]!.label}` : `Changes of ${older.length} older versions`}>
            {older.map((version) => (
              <div key={version.version}>
                <h3 className="updates-version">{version.label}</h3>
                <Points points={version.changes} compact={compact} />
                <FullChangelog label={version.label} details={version.details} compact={compact} />
              </div>
            ))}
          </Disclosure>
        </div>
      ) : null}
    </section>
  );
}

/** Versions with their changes on the page. The older ones are behind one button. */
const OPEN_RELEASES = 3;
const OPEN_INSTALLS = 5;

interface TimelineReleaseEntry {
  readonly version: string;
  readonly label: string;
  readonly changes: readonly string[];
  readonly details: ReleaseNotes["details"];
  readonly day: string | null;
  readonly url: string | null;
  readonly isAvailable: boolean;
}

function isoDay(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match ? match[1]! : null;
}

function buildReleaseTimeline(
  available: AvailableUpdate | null,
  releases: readonly ReleaseHistoryEntry[] | undefined,
  installed: string,
): readonly TimelineReleaseEntry[] {
  const byVersion = new Map((releases ?? []).map((entry) => [entry.version, entry]));
  const seen = new Set<string>();
  const combined: TimelineReleaseEntry[] = [];

  if (available) {
    for (const note of available.notes) {
      if (note.changes.length === 0 || seen.has(note.version)) continue;
      seen.add(note.version);
      const historyMatch = byVersion.get(note.version);
      combined.push({
        version: note.version,
        label: note.label,
        changes: note.changes,
        details: note.details,
        day: historyMatch?.day ?? (note.version === available.version ? isoDay(available.publishedAt) : null),
        url: historyMatch?.url ?? (note.version === available.version ? available.notesUrl : null),
        isAvailable: note.version !== installed,
      });
    }
  }

  for (const entry of releases ?? []) {
    if (seen.has(entry.version)) continue;
    seen.add(entry.version);
    combined.push({
      version: entry.version,
      label: entry.label,
      changes: entry.changes,
      details: entry.details,
      day: entry.day,
      url: entry.url,
      isAvailable: false,
    });
  }

  return combined;
}

function ReleaseHistory({
  available,
  releases,
  installed,
  checked,
  error,
  onRetry,
}: {
  available: AvailableUpdate | null;
  releases: readonly ReleaseHistoryEntry[] | undefined;
  installed: string;
  checked: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  const [showOlder, setShowOlder] = useState(false);
  const timeline = buildReleaseTimeline(available, releases, installed);
  const olderCount = Math.max(0, timeline.length - OPEN_RELEASES);
  const visible = showOlder ? timeline : timeline.slice(0, OPEN_RELEASES);
  const olderLabel = olderCount === 1 ? "1 older version" : `${olderCount} older versions`;

  return (
    <section className="updates-card" aria-labelledby="updates-releases-heading">
      <div className="updates-card__head">
        <h2 id="updates-releases-heading">Release history</h2>
        <span className="updates-meta-line"><Link href={RELEASES_HREF}>All releases on GitHub</Link></span>
      </div>
      {timeline.length === 0 && error && !releases ? (
        <div className="updates-history__state">
          <Text size="sm" role="alert">{error.message}</Text>
          <Button variant="default" size="xs" onClick={onRetry}>Try again</Button>
        </div>
      ) : timeline.length === 0 && !releases ? (
        <div className="updates-history__state" role="status" aria-label="Loading the release history"><Skeleton height={14} width="65%" /></div>
      ) : timeline.length === 0 ? (
        <p className="updates-help updates-history__state">
          {checked ? "The list has no changes for this version or older ones." : "Select Check now to load the changes of this version and older ones."}
        </p>
      ) : (
        <ol className="updates-changelog">
          {visible.map((release) => {
            const isInstalled = release.version === installed;
            const isAvailable = release.isAvailable && !isInstalled;
            return (
              <li
                key={release.version}
                className="updates-changelog__entry"
                data-installed={isInstalled || undefined}
                data-available={isAvailable || undefined}
              >
                <span className="updates-changelog__rail" aria-hidden="true">
                  <span
                    className="updates-changelog__node"
                    data-installed={isInstalled || undefined}
                    data-available={isAvailable || undefined}
                  />
                </span>
                <div className="updates-changelog__content">
                  <div className="updates-release__head">
                    <div className="updates-release__identity">
                      <h3>{release.url ? <Link href={release.url}>{release.label}</Link> : release.label}</h3>
                      {isAvailable ? <span className="tantalar-metadata-tag updates-available">Available</span> : null}
                      {isInstalled ? <span className="tantalar-metadata-tag" data-tone="primary">Installed</span> : null}
                      {release.version !== release.label && release.label !== release.version.replace("-", " ") ? (
                        <span className="tantalar-metadata-tag">{release.version}</span>
                      ) : null}
                    </div>
                    {release.day ? (
                      <time className="updates-release__date updates-number" dateTime={release.day}>
                        {formatShortDate(`${release.day}T12:00`)}
                      </time>
                    ) : null}
                  </div>
                  {release.changes.length > 0 ? <Points points={release.changes} /> : null}
                  <FullChangelog label={release.label} details={release.details} />
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {olderCount > 0 ? (
        <div className="updates-older updates-older--toggle">
          <Button
            variant="default"
            size="xs"
            aria-expanded={showOlder}
            onClick={() => setShowOlder((open) => !open)}
          >
            {showOlder ? `Hide ${olderLabel}` : `Show ${olderLabel}`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function InstallHistory({ installs, currentVersion }: { installs: readonly InstallHistoryEntry[]; currentVersion: string }) {
  const [showOlder, setShowOlder] = useState(false);
  const olderCount = Math.max(0, installs.length - OPEN_INSTALLS);
  const visible = showOlder ? installs : installs.slice(0, OPEN_INSTALLS);
  const currentIndex = installs.findIndex((item) => !item.error && item.version === currentVersion);
  const olderLabel = olderCount === 1 ? "1 older entry" : `${olderCount} older entries`;

  return (
    <section className="updates-card" aria-labelledby="updates-installs-heading">
      <div className="updates-card__head"><h2 id="updates-installs-heading">Install history</h2></div>
      <ol className="updates-installs">
        {visible.map((install, index) => {
          const isCurrent = index === currentIndex;
          const tone = install.error ? "failed" : isCurrent ? "current" : "installed";
          return (
            <li key={`${install.at} ${install.version}`} className="updates-install" data-tone={tone}>
              <span className="updates-install__rail" aria-hidden="true">
                <span className="updates-install__node" data-tone={tone} />
              </span>
              <div className="updates-install__body">
                <div className="updates-install__head">
                  <strong className={install.error ? "updates-failed" : undefined}>
                    {install.label}{install.error ? " did not install" : null}
                  </strong>
                  {isCurrent ? <span className="tantalar-metadata-tag" data-tone="primary">Current</span> : null}
                  {install.error ? <span className="tantalar-metadata-tag" data-tone="danger">Failed</span> : null}
                </div>
                {install.error ? <span className="updates-install__detail">{install.error}</span>
                  : install.from ? <span className="updates-install__transition">Replaced {install.from.label}</span> : null}
                <time className="updates-install__time updates-number" dateTime={install.at}>{formatDateTime(install.at)}</time>
              </div>
            </li>
          );
        })}
      </ol>
      {olderCount > 0 ? (
        <div className="updates-older updates-older--toggle">
          <Button
            variant="default"
            size="xs"
            aria-expanded={showOlder}
            onClick={() => setShowOlder((open) => !open)}
          >
            {showOlder ? `Hide ${olderLabel}` : `Show ${olderLabel}`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

/** The action in the Overview heading. An update is not a fault, so it stays out of the health status. */
export function UpdateNotice() {
  const available = useUpdates().data?.available;
  if (!available) return null;
  return (
    <a className="update-notice" data-testid="update-notice" href={UPDATES_HREF} title={`See what changes in Tantalar ${available.label}`}>
      <IconArrowUpCircleFill className="update-notice__icon" aria-hidden="true" />
      <span className="update-notice__copy">
        <span className="update-notice__title">Update available</span>{" "}
        <span className="update-notice__detail"><span>{available.label}</span> <span className="update-notice__notes">Release notes</span></span>
      </span>
    </a>
  );
}
