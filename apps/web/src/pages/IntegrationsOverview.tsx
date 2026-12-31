/**
 * Control → Integrations → API and webhooks. Each panel lists what exists
 * first. The form to add a key or a webhook opens in place, on request.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Checkbox, TextInput } from "@mantine/core";
import { api, type McpStatus, type WebhookRecord } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { SecretOnce } from "../components/SecretOnce";
import { StatusIndicator, type StatusTone } from "../components/StatusIndicator";
import { formatDateTime } from "../date";

import { ApiKeyManager } from "../components/ApiKeyManager";
import { type Permission, READ_PERMISSIONS, WRITE_PERMISSIONS } from "../components/api-key-permissions";
import "../shell/settings-panels.css";
import "./integrations.css";

const DEFAULT_SCOPES = ["events.read"];
/** Prefix of every Tantalar event. */
const ALL_EVENTS = "dev.tantalar.event.";

export function IntegrationsSection({ onOpenMcp }: { readonly onOpenMcp?: () => void }) {
  return (
    <div className="tantalar-integrations" data-testid="settings-integrations">
      <ApiKeysPanel />
      <WebhooksPanel />
      <McpPanel onOpen={onOpenMcp} />
    </div>
  );
}

function Panel({ title, state, lead, testId, children }: {
  readonly title: string;
  readonly state?: ReactNode;
  readonly lead?: string;
  readonly testId: string;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="tantalar-settings-panel" aria-labelledby={id} data-testid={testId}>
      <div className="tantalar-settings-panel__head">
        <h2 id={id}>{title}</h2>
        {state}
      </div>
      {lead ? <p className="tantalar-settings-panel__lead">{lead}</p> : null}
      {children}
    </section>
  );
}

/** Focus goes to the first field when a form opens, and back to its button when it closes. */
function useFormFocus(open: boolean): { readonly field: RefObject<HTMLInputElement | null>; readonly opener: RefObject<HTMLButtonElement | null> } {
  const field = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    (open ? field : opener).current?.focus();
  }, [open]);
  return { field, opener };
}

// ---- API keys ------------------------------------------------------------------

function ApiKeysPanel() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState("");
  const [scopes, setScopes] = useState<string[]>(DEFAULT_SCOPES);
  const [secretOnce, setSecretOnce] = useState<string | null>(null);
  const [note, setNote, noteSeverity, noteRevision] = useActionFeedback();
  const focus = useFormFocus(adding || secretOnce !== null);
  const secretBox = useRef<HTMLDivElement>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["settings", "api-keys"] });
  // The form that held the focus is gone, so the new key takes it.
  useEffect(() => { if (secretOnce) secretBox.current?.focus(); }, [secretOnce]);

  const close = () => {
    setAdding(false);
    setName("");
    setExpiry("");
    setScopes(DEFAULT_SCOPES);
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (creating || !name.trim() || scopes.length === 0) return;
    setNote(null);
    setCreating(true);
    try {
      const res = await api.createApiKey(name.trim(), scopes, expiry ? new Date(expiry).toISOString() : null);
      // The plaintext secret is shown ONCE and never stored client-side.
      setSecretOnce(res.secret);
      close();
      void refresh();
    } catch (err) {
      setNote(err instanceof RangeError ? "Enter the expiry date as YYYY-MM-DD." : (err as Error).message, "error");
    } finally {
      setCreating(false);
    }
  };

  return (
    <Panel title="API keys" testId="apikeys-block" lead="Other tools use a key to sign in to the Tantalar API.">
      <div className="tantalar-settings-panel__body"><ApiKeyManager /></div>
      <ActionNotice className="tantalar-integrations__notice" message={note} title="API keys" severity={noteSeverity} revision={noteRevision} />
      {secretOnce ? (
        <div ref={secretBox} tabIndex={-1} className="tantalar-settings-panel__body tantalar-integrations__secret">
          <SecretOnce
            secret={secretOnce}
            onCopied={() => setNote("API key copied.")}
            onCopyError={(error) => setNote(`Could not copy the API key: ${error.message}`, "error")}
            onDone={() => setSecretOnce(null)}
          />
        </div>
      ) : adding ? (
        <form className="tantalar-settings-panel__body tantalar-integrations__form" aria-label="New API key" onSubmit={(event) => void create(event)}>
          <div className="tantalar-integrations__fields">
            <TextInput ref={focus.field} label="Key name" autoComplete="off" data-testid="apikey-name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
            <TextInput label="Expires (optional)" autoComplete="off" placeholder="2027-12-31" value={expiry} onChange={(e) => setExpiry(e.currentTarget.value)} />
          </div>
          <Checkbox.Group value={scopes} onChange={setScopes} aria-label="Permissions">
            <div className="tantalar-integrations__permissions">
              <PermissionGroup title="Read access" permissions={READ_PERMISSIONS} />
              <PermissionGroup title="Write access" permissions={WRITE_PERMISSIONS} />
            </div>
          </Checkbox.Group>
          <div className="tantalar-integrations__actions">
            <Button type="submit" data-testid="create-apikey" loading={creating} disabled={!name.trim() || scopes.length === 0}>Create key</Button>
            <Button variant="default" disabled={creating} onClick={() => { setNote(null); close(); }}>Cancel</Button>
          </div>
        </form>
      ) : (
        <div className="tantalar-settings-panel__foot">
          <Button ref={focus.opener} variant="default" onClick={() => { setNote(null); setAdding(true); }}>New API key</Button>
        </div>
      )}
    </Panel>
  );
}

function PermissionGroup({ title, permissions }: { readonly title: string; readonly permissions: readonly Permission[] }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      <div className="tantalar-integrations__checks">
        {permissions.map(({ scope, label }) => (
          <Checkbox key={scope} value={scope} label={<>{label} <code>{scope}</code></>} />
        ))}
      </div>
    </div>
  );
}

// ---- Webhooks ------------------------------------------------------------------

function WebhooksPanel() {
  const qc = useQueryClient();
  const hooks = useQuery({ queryKey: ["settings", "webhooks"], queryFn: () => api.webhooks(), retry: false });
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [envVar, setEnvVar] = useState("");
  const [note, setNote, noteSeverity, noteRevision] = useActionFeedback();
  const focus = useFormFocus(adding);
  const refresh = () => qc.invalidateQueries({ queryKey: ["settings", "webhooks"] });

  const close = () => {
    setAdding(false);
    setUrl("");
    setEnvVar("");
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (creating || !url.trim() || !envVar.trim()) return;
    setNote(null);
    setCreating(true);
    try {
      await api.createWebhook(url.trim(), [ALL_EVENTS], envVar.trim());
      setNote("Webhook destination saved.");
      close();
      void refresh();
    } catch (err) {
      setNote((err as Error).message, "error");
    } finally {
      setCreating(false);
    }
  };

  const test = async (id: string) => {
    setNote(null);
    setTesting(id);
    try {
      const r = await api.testWebhook(id);
      setNote(r.ok ? `Test delivery succeeded (status ${r.status}).` : `Test delivery failed: ${r.detail ?? r.code ?? `status ${r.status}`}`, r.ok ? "success" : "error");
    } catch (err) {
      setNote(`Test delivery failed: ${(err as Error).message}`, "error");
    } finally {
      setTesting(null);
      void refresh();
    }
  };

  const remove = (id: string) => {
    setNote(null);
    void api.deleteWebhook(id).then(refresh).catch((err: Error) => setNote(`Could not delete the webhook: ${err.message}`, "error"));
  };

  return (
    <Panel title="Webhooks" testId="webhooks-block" lead="Tantalar signs each delivery with a secret from an environment variable. Only the variable name is stored.">
      {hooks.isPending ? <div className="tantalar-settings-panel__body" aria-busy="true">Loading webhooks…</div> : null}
      {hooks.isError ? <div className="tantalar-settings-panel__body"><Alert role="alert" color="red">{(hooks.error as Error).message}</Alert></div> : null}
      {hooks.data?.webhooks.length === 0 ? <p className="tantalar-settings-panel__body tantalar-integrations__empty">No webhooks.</p> : null}
      {hooks.data?.webhooks.length ? (
        <ul className="tantalar-integrations__list" aria-label="Webhooks">
          {hooks.data.webhooks.map((hook) => (
            <li key={hook.id} className="tantalar-integrations__hook">
              <div>
                <p className="tantalar-integrations__name">{hook.url}</p>
                <Delivery hook={hook} />
                <p className="tantalar-settings-help">
                  {hook.secretEnvVarNameSetInEnv ? "Signing variable is set" : "Signing variable is missing on the server"}
                  {" · "}
                  {hook.eventTypes.includes(ALL_EVENTS) ? "All events" : hook.eventTypes.join(", ") || "No events"}
                  {hook.active ? "" : " · Inactive"}
                </p>
                <p className="tantalar-integrations__scopes">ID {hook.id}</p>
              </div>
              <div className="tantalar-integrations__actions">
                <Button size="compact-sm" variant="default" aria-label={`Test delivery to ${hook.url}`} loading={testing === hook.id} disabled={testing !== null && testing !== hook.id} onClick={() => void test(hook.id)}>Test delivery</Button>
                <Button size="compact-sm" variant="light" color="red" aria-label={`Delete ${hook.url}`} onClick={() => remove(hook.id)}>Delete</Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <ActionNotice className="tantalar-integrations__notice" message={note} title="Webhooks" severity={noteSeverity} revision={noteRevision} />
      {adding ? (
        <form className="tantalar-settings-panel__body tantalar-integrations__form" aria-label="New webhook" onSubmit={(event) => void create(event)}>
          <div className="tantalar-integrations__fields">
            <TextInput ref={focus.field} label="Destination URL" inputMode="url" autoComplete="off" placeholder="https://example.invalid/hook" value={url} onChange={(e) => setUrl(e.currentTarget.value)} />
            <TextInput label="Signing secret variable name" autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder="TANTALAR_WEBHOOK_SECRET" value={envVar} onChange={(e) => setEnvVar(e.currentTarget.value)} />
          </div>
          <div className="tantalar-integrations__actions">
            <Button type="submit" loading={creating} disabled={!url.trim() || !envVar.trim()}>Add webhook</Button>
            <Button variant="default" disabled={creating} onClick={() => { setNote(null); close(); }}>Cancel</Button>
          </div>
        </form>
      ) : (
        <div className="tantalar-settings-panel__foot">
          <Button ref={focus.opener} variant="default" onClick={() => { setNote(null); setAdding(true); }}>New webhook</Button>
        </div>
      )}
    </Panel>
  );
}

const DELIVERY_STATES: Readonly<Record<string, { readonly label: string; readonly tone: StatusTone }>> = {
  delivered: { label: "Delivered", tone: "success" },
  failed: { label: "Delivery failed", tone: "danger" },
  skipped_no_secret: { label: "Not sent", tone: "warning" },
};

function Delivery({ hook }: { readonly hook: WebhookRecord }) {
  if (!hook.lastStatus) return <StatusIndicator tone="neutral">No deliveries yet</StatusIndicator>;
  const state = DELIVERY_STATES[hook.lastStatus] ?? { label: hook.lastStatus, tone: "neutral" as const };
  return (
    <p className="tantalar-integrations__delivery">
      <StatusIndicator tone={state.tone}>{state.label}</StatusIndicator>
      <span>{[hook.lastDeliveryAt ? formatDateTime(hook.lastDeliveryAt) : null, hook.lastDetail].filter(Boolean).join(" · ")}</span>
    </p>
  );
}

// ---- MCP -----------------------------------------------------------------------

function mcpState(mcp: McpStatus): { readonly label: string; readonly tone: StatusTone } {
  if (!mcp.mounted) return { label: "Not mounted", tone: "warning" };
  if (mcp.healthy) return { label: "Healthy", tone: "success" };
  return { label: mcp.state ? mcp.state[0]!.toUpperCase() + mcp.state.slice(1) : "State not reported", tone: "warning" };
}

/** The switch for write tools has no effect on a server that has none. */
function writeTools({ tools, mutatingToolsEnabled }: McpStatus): string {
  if (tools.length > 0 && !tools.some((tool) => tool.mutates)) return "None";
  return mutatingToolsEnabled ? "On" : "Off";
}

function McpPanel({ onOpen }: { readonly onOpen?: () => void }) {
  const mcp = useQuery({ queryKey: ["settings", "mcp"], queryFn: () => api.mcpStatus(), retry: false });
  const state = mcp.data ? mcpState(mcp.data) : null;
  return (
    <Panel
      title="Model Context Protocol (MCP)"
      testId="mcp-status"
      state={state ? <StatusIndicator tone={state.tone}>{state.label}</StatusIndicator> : null}
      lead="AI clients connect to Tantalar through this server."
    >
      {mcp.isPending ? <div className="tantalar-settings-panel__body" aria-busy="true">Loading MCP status…</div> : null}
      {mcp.isError ? <div className="tantalar-settings-panel__body"><Alert role="alert" color="red">{(mcp.error as Error).message}</Alert></div> : null}
      {mcp.data ? (
        <dl className="tantalar-settings-panel__body tantalar-integrations__facts">
          {mcp.data.mounted ? (
            <>
              <div><dt>Endpoint</dt><dd>{mcp.data.endpoint ? <span className="tantalar-settings-mono">{mcp.data.endpoint}</span> : "No active endpoint"}</dd></div>
              <div><dt>Write tools</dt><dd>{writeTools(mcp.data)}</dd></div>
              {mcp.data.auditedCalls === null ? null : <div><dt>Audited calls</dt><dd>{mcp.data.auditedCalls.toLocaleString()}</dd></div>}
              {mcp.data.version ? <div><dt>Version</dt><dd>{mcp.data.version}</dd></div> : null}
            </>
          ) : null}
          <div className="tantalar-integrations__policy"><dt>Default policy</dt><dd>{mcp.data.defaultPolicy}</dd></div>
        </dl>
      ) : null}
      {mcp.data && onOpen ? (
        <div className="tantalar-settings-panel__foot"><Button variant="default" onClick={onOpen}>Open MCP setup</Button></div>
      ) : null}
    </Panel>
  );
}
