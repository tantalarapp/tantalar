/**
 * The account screen for the signed-in person. Media and Control open the same
 * page, each inside its own shell. It changes only the caller's own account:
 * administrators manage other people in Control → People. Viewers choose a
 * built-in theme here; administrators edit themes in Control → Appearance.
 */
import { type FormEvent, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, PasswordInput, Text, TextInput, Title, UnstyledButton } from "@mantine/core";
import { api, type UserAvatar } from "../api";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { IconChevronLeft } from "symbols-react";
import { PictureEditor, ProfilePicture } from "../components/ProfilePicture";
import { formatShortDate } from "../date";
import { GlassPreferenceControl } from "../media/glass";
import { ColourModeSwitch, usesCustomTheme } from "../theme/ColourModeSwitch";
import { useTheme } from "../theme/engine";
import { ThemePalettePreview } from "../theme/ThemePalettePreview";
import { WatchSyncSection } from "../media/watch-sync/WatchSyncSection";
import { BUILT_IN_THEMES, DEFAULT_TOKENS, SCHEME_LABELS, resolveThemeTokens, type BuiltInTheme } from "../theme/tokens";
import "../media/media.css";
import "./appearance.css";
import "./profile.css";

/** Built-in themes for the viewer's own account, through the theme engine. */
function ThemeChoice() {
  const theme = useTheme();
  const labelId = useId();
  const [failed, setFailed] = useState(false);
  // Compare complete palettes, so the untouched default shows as active too.
  const current = resolveThemeTokens(theme.scheme, theme.saved);
  const choose = (preset: BuiltInTheme) => {
    setFailed(false);
    void Promise.resolve(theme.activatePreset(preset.scheme, preset.tokens)).catch(() => setFailed(true));
  };
  return (
    <div className="tantalar-profile-themes">
      <Text component="span" size="sm" fw={600} id={labelId}>Theme</Text>
      <div className="tantalar-preset-grid tantalar-profile-themes__grid" role="group" aria-labelledby={labelId}>
        {BUILT_IN_THEMES.map((preset) => {
          const palette = resolveThemeTokens(preset.scheme, preset.tokens);
          const active = !theme.activeThemeId && theme.scheme === preset.scheme
            && Object.keys(DEFAULT_TOKENS).every((key) => current[key] === palette[key]);
          return (
            <UnstyledButton
              key={preset.id}
              className="tantalar-preset"
              data-active={active || undefined}
              aria-label={`Use ${preset.name} theme`}
              aria-pressed={active}
              title={preset.description}
              onClick={() => choose(preset)}
            >
              <ThemePalettePreview tokens={preset.tokens} active={active} brand={preset.id === "tantalar"} />
              <span className="tantalar-preset__meta">
                <Text component="span" size="sm" fw={600} className="tantalar-preset__name">{preset.name}</Text>
                <Text component="span" size="xs" c="dimmed">{SCHEME_LABELS[preset.scheme]}</Text>
              </span>
            </UnstyledButton>
          );
        })}
      </div>
      {failed ? <Text component="p" size="xs" role="alert" className="tantalar-profile-error">Could not save your theme. Try again.</Text> : null}
    </div>
  );
}

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="tantalar-profile-section" aria-labelledby={id}>
      <header className="tantalar-profile-section__header">
        <Title order={2} id={id} className="tantalar-profile-section__title">{title}</Title>
        {description ? <Text component="p" className="tantalar-profile-section__description">{description}</Text> : null}
      </header>
      <div className="tantalar-profile-panel">{children}</div>
    </section>
  );
}

/**
 * Label and hint on the left, one control on the right. The control names the
 * hint and the last result through `describedBy`, so focus reads them out.
 */
function Row({ label, hint, result, children }: { label: string; hint: ReactNode; result?: string | null; children: (describedBy: string) => ReactNode }) {
  const id = useId();
  const resultId = useId();
  return (
    <div className="tantalar-profile-row">
      <span className="tantalar-profile-row__copy">
        <Text component="span" size="sm" fw={600}>{label}</Text>
        <Text component="span" size="xs" className="tantalar-profile-row__hint" id={id}>{hint}</Text>
        {result !== undefined ? <Text component="span" size="xs" role="status" className="tantalar-profile-row__result" id={resultId}>{result}</Text> : null}
      </span>
      {children(result ? `${id} ${resultId}` : id)}
    </div>
  );
}

/** The server's plain "unauthorized" tells nobody what to do next. */
function failureText(cause: unknown): string {
  const { status, message } = cause as Error & { status?: number };
  return status === 401 ? "This device was signed out. Reload the page and sign in again" : message;
}

function UsernameRow({ username, onSaved }: { username: string; onSaved: (name: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const close = () => {
    setDraft(null);
    setError(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  if (draft === null) return (
    <Row label="Username" hint={<bdi translate="no">{username}</bdi>} result={result}>
      {hint => <Button ref={trigger} variant="default" aria-describedby={hint} onClick={() => { setResult(null); setDraft(username); }}>Change username</Button>}
    </Row>
  );
  const next = draft.trim();
  const changed = next.length > 0 && next !== username;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !changed) return;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await api.changeOwnUsername(username, next);
      onSaved(saved.username);
      setResult("Username changed. Use it next time you sign in");
      close();
    } catch (cause) {
      setError(failureText(cause));
      input.current?.focus();
    } finally { setBusy(false); }
  };
  return (
    <form className="tantalar-profile-row tantalar-profile-username" aria-label="Change username" onSubmit={submit}
      onKeyDown={event => { if (event.key === "Escape" && !busy) close(); }}>
      <TextInput ref={input} label="New username" description={error ? undefined : "Use this name next time you sign in. Your devices stay signed in."}
        inputWrapperOrder={["label", "description", "error", "input"]}
        autoFocus autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={64} readOnly={busy}
        value={draft} onFocus={event => event.currentTarget.select()} error={error && <span role="alert">{error}</span>}
        onChange={event => { setDraft(event.currentTarget.value); setError(undefined); }} />
      <div className="tantalar-profile-form-actions">
        <Button type="button" variant="default" disabled={busy} onClick={close}>Cancel</Button>
        <Button type="submit" disabled={!changed} loading={busy}>Save username</Button>
      </div>
    </form>
  );
}

type PasswordField = "current" | "next" | "repeat";

function PasswordRow({ username, result, onResult }: { username: string; result: string | null; onResult: (message: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field?: PasswordField; message: string }>();
  const form = useRef<HTMLFormElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const close = () => {
    setOpen(false);
    setError(undefined);
    // The trigger is only rendered while the form is closed.
    requestAnimationFrame(() => trigger.current?.focus());
  };
  const fail = (message: string, field?: PasswordField) => {
    setError({ message, field });
    if (field) (form.current?.elements.namedItem(field) as HTMLInputElement | null)?.focus();
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const values = new FormData(event.currentTarget);
    const [current, next, repeat] = (["current", "next", "repeat"] as const).map((name) => String(values.get(name) ?? ""));
    if (!current) return fail("Enter your current password", "current");
    if (next!.length < 8) return fail("Use at least 8 characters", "next");
    if (next !== repeat) return fail("The passwords do not match", "repeat");
    setBusy(true);
    setError(undefined);
    try {
      await api.changeOwnPassword(current, next!);
      close();
      onResult("Password changed. Your other devices were signed out");
    } catch (cause) {
      const { code } = cause as Error & { code?: string };
      if (code === "current_password_incorrect") fail("That is not your current password", "current");
      else fail(failureText(cause));
    } finally {
      setBusy(false);
    }
  };
  const field = (name: PasswordField) => ({ name, error: error?.field === name ? error.message : undefined, readOnly: busy });
  if (!open) return (
    <Row label="Password" hint="Changing it signs out your other devices and apps" result={result}>
      {(hint) => <Button ref={trigger} variant="default" aria-describedby={hint} onClick={() => { onResult(null); setOpen(true); }}>Change password</Button>}
    </Row>
  );
  return (
    <form ref={form} className="tantalar-profile-password" aria-labelledby={formId} noValidate onSubmit={(event) => void submit(event)}>
      <span className="tantalar-profile-row__copy">
        <Text component="span" size="sm" fw={600} id={formId}>Change password</Text>
        <Text component="span" size="xs" className="tantalar-profile-row__hint">Your other devices and apps are signed out. You stay signed in here</Text>
      </span>
      {/* Password managers match the saved login by this name. */}
      <input className="tantalar-visually-hidden" type="text" name="username" autoComplete="username" value={username} readOnly tabIndex={-1} aria-hidden="true" />
      <div className="tantalar-profile-password__fields">
        <PasswordInput {...field("current")} label="Current password" autoComplete="current-password" autoFocus />
        <PasswordInput {...field("next")} label="New password" description={error?.field === "next" ? undefined : "At least 8 characters"} inputWrapperOrder={["label", "input", "error", "description"]} autoComplete="new-password" maxLength={128} />
        <PasswordInput {...field("repeat")} label="Repeat new password" autoComplete="new-password" maxLength={128} />
      </div>
      {error && !error.field ? <Text component="p" size="sm" role="alert" className="tantalar-profile-error">{error.message}</Text> : null}
      <div className="tantalar-profile-form-actions">
        <Button variant="default" disabled={busy} onClick={close}>Cancel</Button>
        <Button type="submit" loading={busy}>Save password</Button>
      </div>
    </form>
  );
}

function OtherSessionsRow({ result, onResult }: { result: string | null; onResult: (message: string | null) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const signOutOthers = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.signOutOtherSessions();
      setConfirming(false);
      onResult("Your other devices were signed out");
    } catch (cause) {
      setError(failureText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Row label="Other devices" hint="Ends every other browser session and connected app" result={result}>
        {(hint) => <Button variant="default" aria-describedby={hint} onClick={() => { setError(undefined); onResult(null); setConfirming(true); }}>Sign out others</Button>}
      </Row>
      <ConfirmDialog
        opened={confirming}
        title="Sign out your other devices?"
        confirmLabel="Sign out others"
        busy={busy}
        error={error}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void signOutOthers()}
      >
        Other browsers and connected apps, for example Jellyfin and Emby apps, must sign in again. You stay signed in here.
      </ConfirmDialog>
    </>
  );
}

export function ProfilePage({ userId, username, role, avatar, joined, onAvatarSaved, onUsernameSaved, startPage, mediaEnabled, onBack, onControl, onThemes, onNotifications, onSignOut }: {
  userId: string;
  username: string;
  role: string;
  avatar?: UserAvatar;
  /** When the account was created. */
  joined?: string;
  onAvatarSaved: (avatar: UserAvatar) => void;
  onUsernameSaved: (name: string) => void;
  /** The administrator start page control, when Media is enabled. */
  startPage?: (describedBy: string) => ReactNode;
  mediaEnabled: boolean;
  /** Returns to the page that opened the account screen. Absent after a direct link. */
  onBack?: () => void;
  /** Opens Control from Media, for administrators. */
  onControl?: () => void;
  /** Opens the theme editor, for administrators. */
  onThemes?: () => void;
  onNotifications: () => void;
  onSignOut: () => void;
}) {
  const theme = useTheme();
  const custom = usesCustomTheme(theme);
  // The footer opens this screen from any scroll position. Start at the top.
  useLayoutEffect(() => { document.documentElement.scrollTop = 0; }, []);
  const [draftPicture, setDraftPicture] = useState<UserAvatar>();
  const [passwordResult, setPasswordResult] = useState<string | null>(null);
  const [sessionsResult, setSessionsResult] = useState<string | null>(null);
  return (
    <div className="tantalar-media-page tantalar-profile-page" data-testid="profile-page">
      <header className="tantalar-profile-heading">
        {onBack ? (
          <button type="button" className="tantalar-media-link tantalar-profile-back" onClick={onBack}>
            <IconChevronLeft aria-hidden="true" />Back
          </button>
        ) : null}
        <div className="tantalar-profile-identity">
          <span className="tantalar-profile-identity__avatar"><ProfilePicture avatar={draftPicture ?? avatar} name={username} decorative /></span>
          <div className="tantalar-profile-identity__copy">
            <Title order={1} className="tantalar-media-page__title">Your account</Title>
            <p className="tantalar-profile-identity__facts">
              <span className="tantalar-profile-identity__name" translate="no">{username}</span>
              <span>{role === "admin" ? "Administrator" : "Viewer"}</span>
              {joined ? <span>Joined {formatShortDate(joined)}</span> : null}
              {draftPicture ? <span className="tantalar-profile-identity__status">Unsaved picture</span> : null}
            </p>
          </div>
        </div>
      </header>

      <Section title="Picture">
        <PictureEditor key={userId} userId={userId} username={username} avatar={avatar} onSaved={onAvatarSaved} onPreview={setDraftPicture} />
      </Section>

      <Section title="Sign-in">
        <UsernameRow username={username} onSaved={onUsernameSaved} />
        <PasswordRow username={username} result={passwordResult} onResult={setPasswordResult} />
        <OtherSessionsRow result={sessionsResult} onResult={setSessionsResult} />
        <Row label="This device" hint="You need your password to sign in again">
          {(hint) => <Button variant="default" aria-describedby={hint} onClick={onSignOut}>Sign out</Button>}
        </Row>
      </Section>

      <Section title="Preferences">
        <Row label="Colour mode" hint={custom ? "Changing mode replaces your current theme with the default colours" : "Use Light in a bright room and Dark for watching"}>
          {(hint) => <ColourModeSwitch describedBy={hint} />}
        </Row>
        {role === "admin" ? null : (
          <div className="tantalar-profile-row tantalar-profile-row--themes"><ThemeChoice /></div>
        )}
        {onThemes ? (
          <Row label="Theme" hint="Pick a theme or edit its colours in Control">
            {(hint) => <Button variant="default" aria-describedby={hint} onClick={onThemes}>Open themes</Button>}
          </Row>
        ) : null}
        {mediaEnabled ? (
          <div className="tantalar-profile-row tantalar-profile-row--glass"><GlassPreferenceControl layout="row" /></div>
        ) : null}
        {startPage ? <Row label="Start page" hint="Where Tantalar opens when you sign in">{startPage}</Row> : null}
        <Row label="Notifications" hint="Past alerts, and which ones you see">
          {(hint) => <Button variant="default" aria-describedby={hint} onClick={onNotifications}>Open notifications</Button>}
        </Row>
      </Section>

      <Section title="Watch history" description="Keep Trakt or Simkl in step with what you finish here. Off until you link an account">
        <WatchSyncSection userId={userId} isAdmin={role === "admin"} />
      </Section>

      {onControl ? (
        <Section title="Administration">
          <Row label="Control" hint="Manage libraries, downloads and users">
            {(hint) => <Button variant="default" data-testid="nav-admin" aria-describedby={hint} onClick={onControl}>Go to Control</Button>}
          </Row>
        </Section>
      ) : null}
    </div>
  );
}
