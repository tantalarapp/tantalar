/**
 * The saved API keys, with their status, permissions and expiry, and the
 * actions on each key: test, rotate and revoke. A page puts this list before
 * its own form for a new key.
 *
 * Rotation makes a second key with the same name, permissions and expiry. The
 * original stays valid until a person confirms that the replacement is in use.
 * A key value stays in the memory of this component only.
 */
import { READ_PERMISSIONS, WRITE_PERMISSIONS } from "./api-key-permissions";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Checkbox, Pagination, PasswordInput, Text, TextInput } from "@mantine/core";
import { api, type ApiKeyRecord } from "../api";
import { formatShortDate } from "../date";
import { serverNow } from "../server-clock";
import { noAnswerReason } from "./action-failure";
import { ActionNotice, useActionFeedback } from "./ActionNotice";
import { ActionProgress } from "./ActionProgress";
import { ConfirmDialog } from "./ConfirmDialog";
import { Disclosure } from "./Disclosure";
import "./api-key-manager.css";

export interface ApiKeyTestOutcome {
  readonly ok: boolean;
  readonly message: string;
}

interface Rotation {
  readonly original: ApiKeyRecord;
  readonly replacementId: string;
  readonly secret: string;
}

const PAGE_SIZE = 8;
const SOON_MS = 14 * 24 * 60 * 60_000;
const QUERY_KEY = ["settings", "api-keys"] as const;

type KeyState = "active" | "soon" | "expired" | "revoked";
const STATE_LABELS: Readonly<Record<KeyState, string>> = { active: "Active", soon: "Expires soon", expired: "Expired", revoked: "Revoked" };

function stateOf(key: ApiKeyRecord): KeyState {
  if (key.revokedAt) return "revoked";
  if (!key.expiresAt) return "active";
  const left = Date.parse(key.expiresAt) - serverNow();
  return left <= 0 ? "expired" : left <= SOON_MS ? "soon" : "active";
}

const usable = (key: ApiKeyRecord) => ["active", "soon"].includes(stateOf(key));

function accessOf(scopes: readonly string[]): string {
  if (!scopes.length) return "No permissions";
  const groups = [READ_PERMISSIONS, WRITE_PERMISSIONS].map((permissions, index) => {
    const areas = permissions.filter(({ scope }) => scopes.includes(scope)).map(({ area }) => area);
    return areas.length ? `${index === 0 ? "Read" : "Write"}: ${areas.join(", ")}` : "";
  });
  return groups.filter(Boolean).join(" · ") || "Other permissions";
}

/** Revoke a key. A lost answer can hide a success, so an error counts only when the key is still valid. */
async function revokeKey(id: string): Promise<void> {
  try {
    await api.revokeApiKey(id);
  } catch (error) {
    const after = await api.apiKeys().catch(() => null);
    if (!after?.keys.some((key) => key.id === id && key.revokedAt)) throw error;
  }
}

export function ApiKeyManager({ onTest, testTarget, testBlocked, onReplacement }: {
  /** Tests one key value against the saved key with this ID. Leave it out where no test exists. */
  readonly onTest?: (secret: string, keyId: string) => Promise<ApiKeyTestOutcome>;
  /** The endpoint that a test uses. A result of another endpoint goes away. */
  readonly testTarget?: string | null;
  /** Why a test cannot run now. */
  readonly testBlocked?: string | null;
  /** Reports the value of a replacement key while its panel is open, and again with `shown: false` when the page must drop it. */
  readonly onReplacement?: (secret: string, shown: boolean) => void;
}) {
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: QUERY_KEY, queryFn: () => api.apiKeys(), retry: false });
  const [panel, setPanel] = useState<{ readonly kind: "test" | "rotate"; readonly id: string } | null>(null);
  const [rotation, setRotation] = useState<Rotation | null>(null);
  const [revoking, setRevoking] = useState<ApiKeyRecord | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [note, setNote, noteSeverity, noteRevision] = useActionFeedback();
  const root = useRef<HTMLDivElement>(null);
  const focusKey = useRef<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: QUERY_KEY });

  // A closed panel returns the focus to its key. A key without actions passes it to the list.
  useEffect(() => {
    const id = focusKey.current;
    if (id === null) return;
    focusKey.current = null;
    const actions = [...root.current?.querySelectorAll<HTMLElement>("[data-key-actions]") ?? []].find((element) => element.dataset.keyActions === id);
    (actions?.querySelector<HTMLElement>("button:not(:disabled)") ?? root.current)?.focus();
  });
  const closePanel = (id: string) => {
    focusKey.current = id;
    setPanel(null);
  };

  if (keys.isPending) return <div aria-busy="true">Loading keys…</div>;
  const all = [...keys.data?.keys ?? []].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  // The key in rotation keeps its place, so its panel and the new value stay on the page.
  const current = all.filter((key) => usable(key) || key.id === rotation?.original.id);
  const past = all.filter((key) => !current.includes(key));

  const revoke = async () => {
    if (!revoking || busy) return;
    const { id, name } = revoking;
    setBusy(true);
    setRevokeError(null);
    try {
      await revokeKey(id);
      if (panel?.id === id) setPanel(null);
      // The original button goes away. Unmount the dialog before it can return focus to that button.
      setRevoking(null);
      setConfirming(false);
      setBusy(false);
      root.current?.focus();
      await refresh();
      setNote(`${name} is revoked.`);
    } catch (error) {
      setRevokeError(`Could not revoke the key: ${(error as Error).message}`);
      setBusy(false);
      void refresh();
    }
  };

  const row = (key: ApiKeyRecord): ReactNode => {
    const rotating = rotation?.original.id === key.id;
    const isReplacement = rotation?.replacementId === key.id;
    const open = panel?.id === key.id ? panel.kind : null;
    const toggle = (kind: "test" | "rotate") => {
      setNote(null);
      if (open === kind) closePanel(key.id);
      else setPanel({ kind, id: key.id });
    };
    return (
      <li key={key.id} className="tantalar-key">
        <KeyFacts record={key} sameName={all.some((other) => other.id !== key.id && other.name === key.name)} replacement={isReplacement} />
        {usable(key) && !rotating && !isReplacement ? (
          <div className="tantalar-key__actions" data-key-actions={key.id}>
            {onTest ? <Button size="compact-sm" variant="default" aria-label={`Test ${key.name}`} aria-expanded={open === "test"} disabled={Boolean(testBlocked) || creating} onClick={() => toggle("test")}>Test</Button> : null}
            <Button size="compact-sm" variant="default" aria-label={`Rotate ${key.name}`} aria-expanded={open === "rotate"} disabled={rotation !== null || creating} onClick={() => toggle("rotate")}>Rotate</Button>
            <Button size="compact-sm" variant="light" color="red" className="tantalar-key__revoke" aria-label={`Revoke ${key.name}`} disabled={creating} onClick={() => { setRevokeError(null); setRevoking(key); setConfirming(true); }}>Revoke</Button>
          </div>
        ) : null}
        {rotating ? (
          <ReplacementPanel
            rotation={rotation}
            onTest={testBlocked ? undefined : onTest}
            testTarget={testTarget}
            onClose={(finished) => {
              setNote(finished ? `The original ${key.name} key is revoked. The replacement stays active.` : null);
              focusKey.current = finished ? rotation.replacementId : key.id;
              setRotation(null);
              onReplacement?.(rotation.secret, false);
              void refresh();
            }}
          />
        ) : open === "rotate" ? (
          <RotatePanel
            record={key}
            creating={creating}
            setCreating={setCreating}
            onCancel={() => closePanel(key.id)}
            onCreated={(next) => {
              setPanel(null);
              setRotation(next);
              onReplacement?.(next.secret, true);
            }}
            onSettled={() => void refresh()}
          />
        ) : open === "test" && onTest ? (
          <TestPanel record={key} onTest={onTest} testTarget={testTarget} onClose={() => closePanel(key.id)} />
        ) : null}
      </li>
    );
  };

  return (
    <div className="tantalar-keys" ref={root} tabIndex={-1}>
      {keys.isError ? <Alert role="alert" color="red">Could not load the API keys: {(keys.error as Error).message}</Alert> : null}
      {keys.data && all.length === 0 ? <p className="tantalar-keys__empty">No API keys. Create one below.</p> : null}
      {all.length > 0 && current.length === 0 ? <p className="tantalar-keys__empty">No active API keys. Create one below.</p> : null}
      {onTest && testBlocked && current.length > 0 ? <p className="tantalar-keys__empty">{testBlocked}</p> : null}
      <KeyList label="API keys" keys={current} pinned={rotation?.original.id ?? panel?.id} row={row} />
      <ActionNotice message={note} title="API keys" severity={noteSeverity} revision={noteRevision} />
      {past.length > 0 ? (
        <Disclosure label={`${past.length} revoked or expired ${past.length === 1 ? "key" : "keys"}`}>
          <KeyList label="Revoked or expired API keys" keys={past} row={row} />
        </Disclosure>
      ) : null}
      {revoking ? <ConfirmDialog
        opened={confirming}
        title={`Revoke ${revoking.name}?`}
        confirmLabel="Revoke key"
        busy={busy}
        error={revokeError}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void revoke()}
      >
        <Text size="sm">Every client that uses this key loses access on its next request. An event feed that is already open stays connected until it closes.</Text>
        <Text size="sm">You cannot restore a revoked key. To change a key without an interruption, rotate it instead. The audit history stays.</Text>
      </ConfirmDialog> : null}
    </div>
  );
}

function KeyList({ label, keys, pinned, row }: {
  readonly label: string;
  readonly keys: readonly ApiKeyRecord[];
  /** This key shows whatever the search and the page are. */
  readonly pinned?: string;
  readonly row: (key: ApiKeyRecord) => ReactNode;
}) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  if (keys.length === 0) return null;
  const long = keys.length > PAGE_SIZE;
  const words = long ? search.trim().toLowerCase() : "";
  const found = keys.filter((key) => `${key.name} ${accessOf(key.scopes)} ${key.scopes.join(" ")}`.toLowerCase().includes(words));
  const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
  const shownPage = Math.min(page, pages);
  const onPage = found.slice((shownPage - 1) * PAGE_SIZE, shownPage * PAGE_SIZE);
  const pinnedKey = keys.find((key) => key.id === pinned);
  const shown = pinnedKey && !onPage.includes(pinnedKey) ? [pinnedKey, ...onPage] : onPage;
  return (
    <div className="tantalar-keys__list">
      {long ? (
        <TextInput
          type="search"
          aria-label={`Search ${label}`}
          placeholder="Search name or permission"
          value={search}
          onChange={(event) => { setSearch(event.currentTarget.value); setPage(1); }}
        />
      ) : null}
      {found.length === 0 ? <p className="tantalar-keys__empty">No key matches this search.</p> : null}
      <ul aria-label={label}>{shown.map(row)}</ul>
      {long ? (
        <div className="tantalar-keys__foot">
          <span>{found.length} {found.length === 1 ? "key" : "keys"}</span>
          {pages > 1 ? <Pagination size="sm" total={pages} value={shownPage} onChange={setPage} getControlProps={(control) => ({ "aria-label": `${control === "next" ? "Next" : "Previous"} page` })} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function KeyFacts({ record, sameName, replacement }: { readonly record: ApiKeyRecord; readonly sameName: boolean; readonly replacement: boolean }) {
  const state = stateOf(record);
  // Two keys can share a name after a rotation. The time then tells them apart.
  const created = formatShortDate(record.createdAt) + (sameName ? `, ${new Date(record.createdAt).toLocaleTimeString()}` : "");
  const end = record.revokedAt
    ? `Revoked ${formatShortDate(record.revokedAt)}`
    : !record.expiresAt ? "Does not expire" : `${state === "expired" ? "Expired" : "Expires"} ${formatShortDate(record.expiresAt)}`;
  return (
    <div className="tantalar-key__facts">
      <p className="tantalar-key__name">
        <span>{record.name}</span>
        <span className="tantalar-metadata-tag" data-state={state}>{STATE_LABELS[state]}</span>
        {replacement ? <span className="tantalar-metadata-tag">Replacement</span> : null}
      </p>
      <p className="tantalar-key__dates"><span>Created {created} ·</span> <span>{end}</span></p>
      <p className="tantalar-key__scopes">{accessOf(record.scopes)}{record.scopes.length ? <> <code>{record.scopes.join(", ")}</code></> : null}</p>
    </div>
  );
}

/** An area below its key. It takes the focus when it opens. */
function KeyPanel({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => panel.current?.focus(), []);
  return (
    <div ref={panel} className="tantalar-key__panel" role="group" aria-labelledby={id} tabIndex={-1}>
      <h4 id={id}>{label}</h4>
      {children}
    </div>
  );
}

function TestResult({ outcome, testing }: { readonly outcome: ApiKeyTestOutcome | null; readonly testing: boolean }) {
  return (
    <>
      <ActionProgress>{testing && "Testing key…"}</ActionProgress>
      {outcome ? <p className="tantalar-key__result" role={outcome.ok ? "status" : "alert"} data-ok={outcome.ok}>{outcome.message}</p> : null}
    </>
  );
}

function useKeyTest(onTest: ((secret: string, keyId: string) => Promise<ApiKeyTestOutcome>) | undefined, target: string | null | undefined) {
  const [outcome, setOutcome] = useState<ApiKeyTestOutcome | null>(null);
  const [testing, setTesting] = useState(false);
  // A result belongs to the value that was tested. An edit in the meantime makes it stale.
  const latest = useRef(0);
  const clear = () => { latest.current += 1; setOutcome(null); };
  useEffect(clear, [target]);
  const run = async (secret: string, keyId: string) => {
    if (!onTest || testing) return;
    const ticket = ++latest.current;
    const report = (next: ApiKeyTestOutcome) => { if (ticket === latest.current) setOutcome(next); };
    setTesting(true);
    setOutcome(null);
    try {
      report(await onTest(secret, keyId));
    } catch (error) {
      report({ ok: false, message: `The test did not finish. ${noAnswerReason(error) ?? "Try again."}` });
    } finally {
      setTesting(false);
    }
  };
  return { outcome, testing, run, clear };
}

function TestPanel({ record, onTest, testTarget, onClose }: {
  readonly record: ApiKeyRecord;
  readonly onTest: (secret: string, keyId: string) => Promise<ApiKeyTestOutcome>;
  readonly testTarget?: string | null;
  readonly onClose: () => void;
}) {
  const [secret, setSecret] = useState("");
  const test = useKeyTest(onTest, testTarget);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (secret.trim()) void test.run(secret.trim(), record.id);
  };
  return (
    <KeyPanel label={`Test ${record.name}`}>
      <form onSubmit={submit}>
        <PasswordInput
          label="Key value"
          description="Tantalar stores only a hash. Paste the value from your client."
          autoComplete="off"
          value={secret}
          onChange={(event) => { setSecret(event.currentTarget.value); test.clear(); }}
        />
        <TestResult outcome={test.outcome} testing={test.testing} />
        <div className="tantalar-key__buttons">
          <Button type="submit" size="sm" loading={test.testing} disabled={!secret.trim()}>Run test</Button>
          <Button size="sm" variant="default" onClick={onClose}>Close</Button>
        </div>
      </form>
    </KeyPanel>
  );
}

function RotatePanel({ record, creating, setCreating, onCancel, onCreated, onSettled }: {
  readonly record: ApiKeyRecord;
  readonly creating: boolean;
  readonly setCreating: (creating: boolean) => void;
  readonly onCancel: () => void;
  readonly onCreated: (rotation: Rotation) => void;
  readonly onSettled: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  const create = async () => {
    if (started.current) return;
    started.current = true;
    setCreating(true);
    setError(null);
    let asked = false;
    try {
      // Read the key again, so a key that is already revoked elsewhere gets no working replacement.
      const original = (await api.apiKeys()).keys.find((key) => key.id === record.id);
      if (!original || !usable(original)) throw Object.assign(new Error("This key is no longer active, so it cannot be rotated."), { status: 409 });
      asked = true;
      const result = await api.createApiKey(original.name, original.scopes, original.expiresAt);
      onCreated({ original, replacementId: result.key.id, secret: result.secret });
    } catch (cause) {
      const status = (cause as { status?: number }).status;
      // After a lost answer (408 is the time limit of this page), the server can still have made the key.
      const refused = status !== undefined && status >= 400 && status < 500 && status !== 408;
      setError(`${(cause as Error).message}${refused || !asked ? "" : ` If a second ${record.name} key appears in the list, revoke it: its value is lost.`}`);
      started.current = false;
    } finally {
      setCreating(false);
      onSettled();
    }
  };

  return (
    <KeyPanel label={`Rotate ${record.name}`}>
      <p>
        This creates a second key with the same name and permissions. {record.expiresAt ? `It also expires ${formatShortDate(record.expiresAt)}.` : "It does not expire either."}
      </p>
      <p>The original key keeps working until you revoke it in the next step.</p>
      {error ? <p className="tantalar-key__result" role="alert" data-ok={false}>{error}</p> : null}
      <div className="tantalar-key__buttons">
        <Button size="sm" loading={creating} onClick={() => void create()}>Create replacement</Button>
        <Button size="sm" variant="default" disabled={creating} onClick={onCancel}>Cancel</Button>
      </div>
    </KeyPanel>
  );
}

function ReplacementPanel({ rotation, onTest, testTarget, onClose }: {
  readonly rotation: Rotation;
  readonly onTest?: (secret: string, keyId: string) => Promise<ApiKeyTestOutcome>;
  readonly testTarget?: string | null;
  readonly onClose: (finished: boolean) => void;
}) {
  const { original, replacementId, secret } = rotation;
  const [copied, setCopied] = useState<string | null>(null);
  const [installed, setInstalled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const test = useKeyTest(onTest, testTarget);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied("Copied");
    } catch {
      setCopied("Could not copy. Select the value and copy it.");
    }
  };

  const finish = async () => {
    if (busy || !installed) return;
    setBusy(true);
    setError(null);
    try {
      // Without a working replacement, the original is the only access that is left.
      const replacement = (await api.apiKeys()).keys.find((key) => key.id === replacementId);
      if (!replacement || !usable(replacement)) throw new Error("The replacement is no longer active.");
      await revokeKey(original.id);
      onClose(true);
    } catch (cause) {
      setError(`The original key was not revoked: ${(cause as Error).message}`);
      setBusy(false);
    }
  };

  return (
    <KeyPanel label={`Replacement for ${original.name}`}>
      <p>Copy this value now. You cannot see it again after you close this panel or leave the page. Both keys work until you revoke the original.</p>
      <code className="tantalar-key__secret" data-testid="replacement-secret">{secret}</code>
      <div className="tantalar-key__buttons">
        <Button size="sm" variant="default" onClick={() => void copy()}>Copy replacement</Button>
        {onTest ? <Button size="sm" variant="default" loading={test.testing} onClick={() => void test.run(secret, replacementId)}>Test replacement</Button> : null}
        <span role="status" className="tantalar-key__copied">{copied}</span>
      </div>
      <TestResult outcome={test.outcome} testing={test.testing} />
      <Checkbox
        checked={installed}
        disabled={busy}
        onChange={(event) => setInstalled(event.currentTarget.checked)}
        label="The replacement is installed in every client that used the original key"
      />
      <p>A client that still uses the original loses access on its next request. You cannot restore a revoked key.</p>
      {error ? <p className="tantalar-key__result" role="alert" data-ok={false}>{error}</p> : null}
      <div className="tantalar-key__buttons">
        <Button size="sm" color="red.9" className="tantalar-confirm__danger" loading={busy} disabled={!installed} onClick={() => void finish()}>Revoke original key</Button>
        <Button size="sm" variant="default" disabled={busy} onClick={() => onClose(false)}>Keep both and close</Button>
      </div>
    </KeyPanel>
  );
}
