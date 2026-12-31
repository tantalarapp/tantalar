/** Guided setup. The server decides which steps are open; this page only shows that state. Drafts hold no secrets. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Group, Paper, PasswordInput, Progress, Stack, Text, TextInput, Title, VisuallyHidden } from "@mantine/core";
import {
  SETUP_FLOW, SETUP_STEP_NAMES, REQUIRED_SETUP_STEPS, canOpenSetupStep, isSettledStep, setupBlockers,
  type OnboardingState, type OnboardingStepState, type OnboardingPreferences, type SetupFlowStepId,
} from "@tantalar/contracts";
import { api } from "../api";
import { BrandLogo } from "../components/BrandLogo";
import { ActivityIndicator } from "../shell/ActivityIndicator";
import { ConfigurationImport } from "../components/ConfigurationBackup";
import { LibraryManager } from "../components/LibraryManager";
import { StorageIssues, storageSummary, useStorageCheck, type StorageCheckView } from "../components/DatabaseStorage";
import { PictureEditor, ProfilePicture } from "../components/ProfilePicture";
import { SetupChoice, SetupResult } from "./setup/SetupParts";
import { SetupDownloads } from "./setup/SetupDownloads";
import { SetupMetadata } from "./setup/SetupMetadata";
import { SetupAppearance, useActiveThemeName } from "./setup/SetupAppearance";
import "./setup.css";

const OPTIONAL = (id: SetupFlowStepId) => !REQUIRED_SETUP_STEPS.includes(id);
const STATUS_WORD: Record<OnboardingStepState["status"], string> = {
  done: "Checked", configured: "Saved", skipped: "Skipped", failed: "Check failed", pending: "Not set up",
};
const INTRO: Partial<Record<SetupFlowStepId, string>> = {
  appearance: "Select a theme to apply it now. Other accounts keep their own choice.",
  libraries: "Add the folders that hold your films and shows. Use paths as the Tantalar server sees them.",
  acquisition: "Connect a download service now, or later in Control.",
  metadata: "Titles, posters and descriptions come from TMDB.",
  "final-health": "Check your choices, then finish.",
};
const RESTORE_WARNING = "Restoring replaces all settings, accounts and saved passwords when Tantalar restarts. Media files do not change. Use a backup from this Tantalar version.";

export function SetupPage({ onFinished, onExit, onAccountLoaded, bootstrapRequired = true }: {
  onFinished: (state: OnboardingState) => void;
  onExit?: (state: OnboardingState) => void;
  /** Use the same signed-in identity for setup and the theme provider. */
  onAccountLoaded?: (id: string) => void;
  bootstrapRequired?: boolean;
}) {
  const [bootstrapped, setBootstrapped] = useState(!bootstrapRequired);
  const [restoring, setRestoring] = useState(false);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<OnboardingState | null>(null);
  const [lastStep, setLastStep] = useState<{ id: SetupFlowStepId; detail: string } | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [editingPicture, setEditingPicture] = useState(false);
  const [experienceChosen, setExperienceChosen] = useState(false);
  const current = state?.currentStep;
  const me = useQuery({ queryKey: ["setup", "me"], queryFn: api.me, enabled: bootstrapped, retry: false });
  useEffect(() => {
    if (me.data?.user) onAccountLoaded?.(me.data.user.id);
  }, [me.data?.user, onAccountLoaded]);
  const health = useQuery({ queryKey: ["setup", "health"], queryFn: () => api.diagnostics(), enabled: current === "final-health", retry: false });
  // One check when Review opens, and again only on "Check again".
  const storage = useStorageCheck({ auto: current === "final-health" });

  const refresh = useCallback(async () => {
    setError(null);
    try { setState(await api.onboarding()); }
    catch (cause) { setError(`Setup did not load: ${(cause as Error).message}`); }
  }, []);
  useEffect(() => { if (bootstrapped) void refresh(); }, [bootstrapped, refresh]);

  const run = async (action: () => Promise<OnboardingState>) => {
    setBusy(true); setError(null);
    try { const next = await action(); setState(next); return next; }
    catch (cause) { setError((cause as Error).message); return undefined; }
    finally { setBusy(false); }
  };
  const save = (preferences: OnboardingPreferences) => run(() => api.onboardPreferences(preferences));
  const open = (id: SetupFlowStepId) => { setLastStep(null); void save({ currentStep: id }); };
  const step = async (action: "complete" | "skip") => {
    const id = current!;
    const next = await run(() => api.onboardStep(id, action));
    if (next && next.currentStep !== id && isSettledStep(next.steps[id])) {
      setLastStep({ id, detail: next.steps[id].detail ?? (next.steps[id].status === "skipped" ? "Skipped" : "Done") });
    }
    return next;
  };
  const bootstrap = async () => {
    setBusy(true); setError(null);
    try {
      await api.bootstrapAdmin(username.trim(), password);
      await api.login(username.trim(), password);
      setPassword(""); setBootstrapped(true);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  };

  if (!bootstrapped) return <main className="tantalar-setup tantalar-setup--narrow">
    <BrandLogo />
    <Paper withBorder radius="md" className="tantalar-setup__card">
      <form onSubmit={event => { event.preventDefault(); void bootstrap(); }}><Stack gap="md">
        <div>
          <Title order={1} className="tantalar-setup__title">{restoring ? "Restore from a backup" : "Create your account"}</Title>
          <Text size="sm" c="dimmed">{restoring ? "First create a temporary account. The backup replaces it." : "This account manages Tantalar."}</Text>
        </div>
        <TextInput label="Username" name="username" autoComplete="username" required value={username} onChange={event => setUsername(event.currentTarget.value)} />
        <PasswordInput label="Password" name="password" autoComplete="new-password" description="At least 8 characters" minLength={8} required value={password} onChange={event => setPassword(event.currentTarget.value)} data-testid="setup-password" />
        {error ? <SetupResult tone="error">{error}</SetupResult> : null}
        <Button type="submit" loading={busy} fullWidth data-testid="setup-create-admin">{restoring ? "Create account and continue" : "Create account"}</Button>
        <Button type="button" variant="subtle" disabled={busy} onClick={() => setRestoring(!restoring)}>{restoring ? "Set up from scratch instead" : "Restore from a backup instead"}</Button>
      </Stack></form>
    </Paper>
  </main>;

  if (restoring) return <main className="tantalar-setup tantalar-setup--narrow">
    <BrandLogo />
    <Paper withBorder radius="md" className="tantalar-setup__card"><Stack gap="md">
      <div>
        <Title order={1} className="tantalar-setup__title">Restore from a backup</Title>
        <Text size="sm" c="dimmed">{RESTORE_WARNING}</Text>
      </div>
      <ConfigurationImport compact />
      <Button variant="subtle" onClick={() => setRestoring(false)}>Set up from scratch instead</Button>
    </Stack></Paper>
  </main>;

  if (!state) return <main className="tantalar-setup tantalar-setup--narrow"><BrandLogo />
    {error ? <Stack gap="sm" align="flex-start"><SetupResult tone="error">{error}</SetupResult><Button onClick={() => void refresh()}>Retry setup</Button></Stack>
      : <Text aria-busy="true">Loading setup…</Text>}
  </main>;

  const index = SETUP_FLOW.indexOf(state.currentStep);
  const currentState = state.steps[state.currentStep];
  const blockers = setupBlockers(state);
  const backendReady = health.data && (health.data.ready || health.data.missingCapabilities.length > 0
    && health.data.missingCapabilities.every(cap => cap === "dev.tantalar.capability.serving"));
  const user = me.data?.user;
  const accountReason = current === "appearance" && !user
    ? me.isPending ? "Loading account…" : "The account did not load. Reload the page or skip this step."
    : null;
  const experiencePending = current === "experience" && currentState.status === "pending" && !state.mediaEnabled && !experienceChosen;
  const experienceReason = experiencePending ? "Choose where you will watch to continue." : null;
  const downloadsOff = current === "acquisition" && state.acquisitionMode === "none";
  const primary = current === "final-health" ? "Finish setup"
    : current === "libraries" || (current === "acquisition" && !downloadsOff) ? "Check and continue" : "Continue";
  const finishReason = current !== "final-health" ? null
    : blockers.length ? "Finish or skip the steps above first."
      : health.isPending || health.isFetching ? "Checking the server…"
        : health.isError ? "Check the server again before you finish."
          : storage.view.state === "checking" ? "Checking the database…"
            : storage.view.state === "done" && storage.view.result.status === "error" ? "Fix the database storage problem, then check again." : null;

  return <main className="tantalar-setup">
    <div className="tantalar-setup__top"><BrandLogo /><ActivityIndicator links={false} /></div>
    <div className="tantalar-setup__layout">
      <nav aria-label="Setup steps" className="tantalar-setup__rail">
        <ol>
          {SETUP_FLOW.map(id => {
            const status = state.steps[id].status;
            const note = id === "final-health" ? null : status === "skipped" ? "Skipped" : status === "failed" ? "Check failed"
              : OPTIONAL(id) && !isSettledStep(state.steps[id]) ? "Optional" : null;
            return <li key={id}>
              <button type="button" aria-current={current === id ? "step" : undefined} disabled={busy || !canOpenSetupStep(state, id)}
                data-status={status} onClick={() => open(id)}>
                <span className="tantalar-setup__rail-label">{SETUP_STEP_NAMES[id]}
                  {note ? null : <VisuallyHidden>, {id === "final-health" ? "last step" : STATUS_WORD[status]}</VisuallyHidden>}
                </span>
                {note ? <span className="tantalar-setup__rail-note"><VisuallyHidden>, </VisuallyHidden>{note}</span> : null}
              </button>
            </li>;
          })}
        </ol>
      </nav>
      <div className="tantalar-setup__progress">
        <Text size="sm" c="dimmed">Step {index + 1} of {SETUP_FLOW.length}</Text>
        <Progress value={((index + 1) / SETUP_FLOW.length) * 100} size="sm" aria-hidden="true" />
      </div>
      <Paper withBorder radius="md" className="tantalar-setup__panel" data-step={current}>
        <Stack gap="lg">
          <header>
            <Title order={1} className="tantalar-setup__title">{SETUP_STEP_NAMES[state.currentStep]}</Title>
            {INTRO[state.currentStep] ? <Text size="sm" c="dimmed">{INTRO[state.currentStep]}</Text> : null}
          </header>
          {lastStep ? <SetupResult tone="success">{SETUP_STEP_NAMES[lastStep.id]}: {lastStep.detail}</SetupResult> : null}

          {current === "administrator" ? <Stack gap="md">
            {me.isPending ? <Text size="sm" aria-busy="true">Loading account…</Text> : null}
            {me.isError ? <SetupResult tone="error">The account did not load. Reload the page to retry.</SetupResult> : null}
            {user ? <>
              <Group gap="md" wrap="nowrap" className="tantalar-setup__account">
                <ProfilePicture avatar={user.avatar} name={user.username} />
                <div>
                  <Text fw={600}>{user.username}</Text>
                  <Text size="sm" c="dimmed">Administrator</Text>
                </div>
                <Button variant="subtle" size="compact-sm" ml="auto" aria-expanded={editingPicture} onClick={() => setEditingPicture(!editingPicture)}>
                  {editingPicture ? "Done" : "Change picture"}
                </Button>
              </Group>
              {editingPicture ? <PictureEditor userId={user.id} username={user.username} avatar={user.avatar} onSaved={() => void me.refetch()} /> : null}
            </> : null}
          </Stack> : null}

          {current === "appearance" && user ? <SetupAppearance userId={user.id} onBlocked={setBlocked} /> : null}

          {current === "experience" ? <Stack gap="sm">
            <SetupChoice label="Where will you watch?" value={experiencePending ? "" : state.mediaEnabled ? "media" : "control"} disabled={busy}
              onChange={value => { setExperienceChosen(true); void save({ mediaEnabled: value === "media" }); }} options={[
                { value: "control", label: "Another app", description: "Watch in a Jellyfin app, an Emby app or another player. This browser shows Control only." },
                { value: "media", label: "Tantalar in this browser", description: "Also browse and play your media here. Control stays available." },
              ]} />
            <Text size="sm" c="dimmed">You can change this later in Control, under Playback.</Text>
          </Stack> : null}

          {current === "libraries" ? <LibraryManager duringSetup checkOnOpen compact /> : null}

          {current === "acquisition" ? <SetupDownloads mode={state.acquisitionMode} disabled={busy}
            onModeChange={mode => void save({ acquisitionMode: mode })} /> : null}

          {current === "metadata" ? <SetupMetadata onBlocked={setBlocked} /> : null}

          {current === "final-health" ? <Review state={state} username={user?.username} busy={busy} onOpen={open} health={
            health.isPending || health.isFetching ? <Text size="sm" aria-busy="true">Checking the server…</Text>
              : health.isError ? <SetupResult tone="error">The server check did not finish.</SetupResult>
                : backendReady ? <SetupResult tone="success">The server is ready.</SetupResult>
                  : <SetupResult tone="error">Some server parts are not ready. See Control, then System, then Health.</SetupResult>
          } onRecheck={() => void health.refetch()} storage={storage.view} onRecheckStorage={storage.check} /> : null}

          {currentState.status === "failed" && currentState.detail && current !== "final-health"
            ? <SetupResult tone="error">{currentState.detail}</SetupResult> : null}
          {error ? <SetupResult tone="error">{error}</SetupResult> : null}

          <footer className="tantalar-setup__actions">
            {index > 0 ? <Button variant="default" disabled={busy} onClick={() => open(SETUP_FLOW[index - 1]!)}>Back</Button> : <span />}
            <Group gap="xs" justify="flex-end" className="tantalar-setup__actions-end">
              {onExit ? <Button variant="subtle" disabled={busy} onClick={() => { if (state) onExit(state); }}>Save and exit</Button> : null}
              {OPTIONAL(current!) && !downloadsOff ? <Button variant="default" disabled={busy} onClick={() => void step("skip")}>Skip for now</Button> : null}
              <Button loading={busy} disabled={Boolean(blocked || finishReason || accountReason || experienceReason)}
                onClick={() => void step("complete").then(next => { if (current === "final-health" && next?.complete) onFinished(next); })}>{primary}</Button>
            </Group>
            {blocked || finishReason || accountReason || experienceReason ? <Text size="sm" c="dimmed" className="tantalar-setup__hint" role="status">{blocked ?? finishReason ?? accountReason ?? experienceReason}</Text> : null}
          </footer>
        </Stack>
      </Paper>
    </div>
  </main>;
}

function Review({ state, username, busy, health, onOpen, onRecheck, storage, onRecheckStorage }: {
  readonly state: OnboardingState;
  readonly username: string | undefined;
  readonly busy: boolean;
  readonly health: ReactNode;
  readonly onOpen: (id: SetupFlowStepId) => void;
  readonly onRecheck: () => void;
  readonly storage: StorageCheckView;
  readonly onRecheckStorage: () => void;
}) {
  const blockers = setupBlockers(state);
  const themeName = useActiveThemeName();
  const value = (id: SetupFlowStepId): { text: string; detail?: string } => {
    if (id === "administrator") return { text: username ?? "Administrator" };
    if (id === "appearance") return { text: themeName };
    if (id === "experience") return { text: state.mediaEnabled ? "Tantalar in this browser" : "Another app" };
    const { status, detail } = state.steps[id];
    return { text: STATUS_WORD[status], ...(detail ? { detail } : {}) };
  };
  return <Stack gap="md">
    {blockers.length ? <div className="tantalar-setup__blockers" role="alert">
      <Text size="sm" fw={600}>Finish or skip these steps first</Text>
      <Group gap="xs">{blockers.map(id => <Button key={id} size="compact-sm" variant="default" disabled={busy} onClick={() => onOpen(id)}>Go to {SETUP_STEP_NAMES[id]}</Button>)}</Group>
    </div> : null}
    <dl className="tantalar-setup__summary">
      {SETUP_FLOW.filter(id => id !== "final-health").map(id => {
        const { text, detail } = value(id);
        const settled = isSettledStep(state.steps[id]);
        return <div key={id} className="tantalar-setup__summary-row" data-status={state.steps[id].status}>
          <dt>{SETUP_STEP_NAMES[id]}</dt>
          <dd>
            <span>{text}</span>
            {detail && detail !== text ? <Text component="span" size="sm" c="dimmed" display="block">{detail}</Text> : null}
          </dd>
          {id !== "administrator" ? <Button size="compact-sm" variant="subtle" disabled={busy} onClick={() => onOpen(id)}
            aria-label={`${settled ? "Change" : "Set up"} ${SETUP_STEP_NAMES[id]}`}>{settled ? "Change" : "Set up"}</Button> : <span />}
        </div>;
      })}
      <div className="tantalar-setup__summary-row">
        <dt>Server</dt>
        <dd>{health}</dd>
        <Button size="compact-sm" variant="subtle" onClick={onRecheck}>Check again</Button>
      </div>
      <div className={`tantalar-setup__summary-row${storage.state === "done" && storage.result.issues.length ? " tantalar-setup__summary-row--top" : ""}`} data-testid="setup-database"
        data-status={storage.state === "done" && storage.result.status === "error" ? "failed" : undefined}>
        <dt>Database</dt>
        <dd><DatabaseResult view={storage} /></dd>
        <Button size="compact-sm" variant="subtle" disabled={busy || storage.state === "checking"} onClick={onRecheckStorage}
          aria-label="Check database storage again">Check again</Button>
      </div>
    </dl>
  </Stack>;
}

/** The database storage line in Review. Only an error holds the Finish button. */
function DatabaseResult({ view }: { readonly view: StorageCheckView }) {
  if (view.state === "idle" || view.state === "checking") return <Text size="sm" aria-busy="true">Checking the database…</Text>;
  if (view.state === "unavailable") return <Text size="sm" c="dimmed">This server does not report database storage.</Text>;
  if (view.state === "failed") {
    return <SetupResult tone="error">The database check did not finish. You can finish setup, then check again in Control, under System.</SetupResult>;
  }
  const { result } = view;
  const summary = storageSummary(result);
  return <>
    <SetupResult tone={result.status === "ok" ? "success" : result.status === "error" ? "error" : "neutral"}>
      {result.status === "ok" ? summary : result.status === "error" ? `Needs action. ${summary}` : `Warning. ${summary}`}
    </SetupResult>
    <StorageIssues issues={result.issues} />
  </>;
}
