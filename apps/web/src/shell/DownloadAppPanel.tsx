/**
 * The choice between the built-in downloader and a download app, for example
 * SABnzbd, and the connection to each app. It stands above the built-in
 * settings, and takes their place while an app gets the new downloads.
 */
import { useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Group, PasswordInput, Stack, Text, TextInput } from "@mantine/core";
import { api, type DownloadApp, type DownloadAppDraft, type DownloadAppId } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ChoiceButton } from "../components/ChoiceButton";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { PaneResultLine, type PaneResult } from "../components/PaneResultLine";
import { PaneFooter, SidePane } from "../components/SidePane";
import { StatusIndicator } from "../components/StatusIndicator";

const KEY = ["admin", "download-apps"] as const;
const statusKey = (app: DownloadAppId) => [...KEY, app, "status"] as const;
const BUILT_IN = "built-in";

/** The port that each app uses after its installation, and where a person finds the sign-in. */
const HELP: Readonly<Record<DownloadAppId, { port: number; signIn: string }>> = {
  sabnzbd: { port: 8080, signIn: "In SABnzbd, open Config, then General. Use the API key, not the NZB key." },
  nzbget: { port: 6789, signIn: "In NZBGet, open Settings, then Security: ControlUsername and ControlPassword." },
  qbittorrent: { port: 8080, signIn: "Leave empty only if qBittorrent lets Tantalar in without a sign-in." },
  transmission: { port: 9091, signIn: "Leave empty only if Transmission lets Tantalar in without a sign-in." },
  deluge: { port: 8112, signIn: "The password of the Deluge web page." },
};

export function DownloadAppPanel({ module, addForm, children }: {
  readonly module: "usenet" | "torrent";
  /** "Add … job". The built-in settings have their own. */
  readonly addForm: ReactNode;
  /** The settings of the built-in downloader. */
  readonly children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: KEY, queryFn: api.downloadApps, retry: false });
  const apps = query.data?.apps.filter((candidate) => candidate.kind === module) ?? [];
  const [editingId, setEditing] = useState<DownloadAppId | null>(null);
  const [confirmingId, setConfirming] = useState<DownloadAppId | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage, severity, revision] = useActionFeedback();

  if (query.isPending) return <Text role="status" aria-busy="true">Checking download apps…</Text>;
  // An older server has no app settings. The built-in downloader still works.
  if (!apps.length) return <>{children}</>;

  const current = apps.find((app) => app.inUse);
  const connected = apps.filter((app) => app.connected).sort((a, b) => Number(b.inUse) - Number(a.inUse));
  const editing = apps.find((app) => app.app === editingId);
  const confirming = apps.find((app) => app.app === confirmingId);

  const changed = (app: DownloadAppId, next: DownloadApp[]) => {
    queryClient.setQueryData(KEY, { apps: next });
    void queryClient.invalidateQueries({ queryKey: statusKey(app) });
    void queryClient.invalidateQueries({ queryKey: ["admin", "plugins"] });
    void queryClient.invalidateQueries({ queryKey: ["admin", "diagnostics"] });
  };
  const act = async (app: DownloadAppId, run: () => Promise<{ apps: DownloadApp[] }>, done: string) => {
    setBusy(true);
    setMessage(null);
    try {
      changed(app, (await run()).apps);
      setMessage(done);
      setConfirming(null);
    } catch (error) {
      setMessage((error as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const choose = (value: string) => {
    const app = apps.find((candidate) => candidate.app === value);
    if (!app) return void act(apps[0]!.app, () => api.chooseDownloadClient(apps[0]!.app, "built-in"), "New downloads go to Tantalar.");
    if (!app.connected) return setEditing(app.app);
    void act(app.app, () => api.chooseDownloadClient(app.app, "app"), `New downloads go to ${app.name}.`);
  };

  return (
    <Stack gap="md" data-testid={`${module}-download-app`}>
      <section className="tantalar-settings-panel" aria-labelledby={`${module}-app-heading`}>
        <div className="tantalar-settings-panel__head">
          <h2 id={`${module}-app-heading`}>Download with</h2>
          <ChoiceButton
            label={module === "usenet" ? "Download Usenet releases with" : "Download torrents with"}
            value={current?.app ?? BUILT_IN}
            disabled={busy}
            onChange={choose}
            choices={[{ value: BUILT_IN, label: "Tantalar", note: "Built in" }, ...apps.map((app) => ({ value: app.app, label: app.name, note: app.connected ? "Set up" : "Not set up" }))]}
          />
        </div>
        {connected.map((app) => (
          <AppConnection key={app.app} app={app} busy={busy} onEdit={() => setEditing(app.app)} onDisconnect={() => { setMessage(null); setConfirming(app.app); }} />
        ))}
        {connected.length ? null : (
          <div className="tantalar-settings-panel__body">
            <Text size="sm" c="dimmed">Already have {new Intl.ListFormat("en", { type: "disjunction" }).format(apps.map((app) => app.name))}? Choose it in the menu to connect it. Tantalar then sends new downloads there and imports the finished files.</Text>
          </div>
        )}
      </section>
      <ActionNotice message={confirming ? null : message} title="Download app" severity={severity} revision={revision} />
      {current ? addForm : children}

      {confirming ? (
        <ConfirmDialog
          opened
          title={`Disconnect ${confirming.name}?`}
          confirmLabel="Disconnect"
          busy={busy}
          error={severity === "error" ? message : undefined}
          onCancel={() => { setMessage(null); setConfirming(null); }}
          onConfirm={() => void act(confirming.app, () => api.disconnectDownloadApp(confirming.app), `${confirming.name} disconnected.`)}
        >
          Tantalar forgets the address and the {confirming.signIn === "key" ? "API key" : "password"}.{confirming.inUse ? " New downloads go to the built-in downloader." : ""} {confirming.name} and its files do not change.
        </ConfirmDialog>
      ) : null}

      {editing ? (
        <AppEditor key={editing.app} app={editing} onClose={() => setEditing(null)} onSaved={(next) => {
          changed(editing.app, next);
          setEditing(null);
          setMessage(editing.connected ? `${editing.name} settings saved.` : `${editing.name} connected. New downloads go there.`);
        }} />
      ) : null}
    </Stack>
  );
}

/** The state of one connected app. */
function AppConnection({ app, busy, onEdit, onDisconnect }: { readonly app: DownloadApp; readonly busy: boolean; readonly onEdit: () => void; readonly onDisconnect: () => void }) {
  const status = useQuery({
    queryKey: statusKey(app.app),
    queryFn: () => api.downloadAppStatus(app.app),
    retry: false,
    refetchInterval: 30_000,
  });
  const failure = status.isError ? "Could not check the connection." : status.data?.ok === false ? status.data.error ?? `${app.name} did not answer.` : null;
  return (
    <>
      <dl className="tantalar-settings-rows">
        <div className="tantalar-settings-row">
          <dt>Connection</dt>
          <dd>
            {status.isPending ? `Checking ${app.name}…` : (
              <StatusIndicator tone={failure ? "danger" : "success"}>{failure ? `${app.name} is not connected` : `Connected to ${app.name} ${status.data?.version ?? ""}`.trim()}</StatusIndicator>
            )}
            {failure ? <p className="tantalar-settings-help" role="alert">{failure}</p> : null}
          </dd>
        </div>
        <div className="tantalar-settings-row">
          <dt>Address</dt>
          <dd className="tantalar-settings-mono">{app.baseUrl}</dd>
        </div>
        {app.folder ? (
          <div className="tantalar-settings-row">
            <dt>Finished downloads</dt>
            <dd className="tantalar-settings-mono">{app.folder}</dd>
          </div>
        ) : null}
        {app.inUse ? (
          <div className="tantalar-settings-row">
            <dt>Network</dt>
            <dd>{app.name} uses its own connection. The VPN in Tantalar does not protect it.</dd>
          </div>
        ) : (
          <div className="tantalar-settings-row">
            <dt>New downloads</dt>
            <dd>
              {app.name} gets none now. Choose it above to send them there.
              {app.downloads > 0 ? ` ${app.downloads === 1 ? "1 download" : `${app.downloads} downloads`} in the queue ${app.downloads === 1 ? "continues" : "continue"} in ${app.name}.` : null}
            </dd>
          </div>
        )}
      </dl>
      <div className="tantalar-settings-panel__body">
        <Group gap="xs">
          <Button size="compact-sm" variant="default" disabled={busy} aria-label={`Edit ${app.name} connection`} onClick={onEdit}>Edit</Button>
          <Button size="compact-sm" variant="subtle" color="red" disabled={busy} aria-label={`Disconnect ${app.name}`} onClick={onDisconnect}>Disconnect</Button>
        </Group>
      </div>
    </>
  );
}

function AppEditor({ app, onClose, onSaved }: { readonly app: DownloadApp; readonly onClose: () => void; readonly onSaved: (apps: DownloadApp[]) => void }) {
  const [baseUrl, setBaseUrl] = useState(app.baseUrl);
  const [username, setUsername] = useState(app.username);
  const [secret, setSecret] = useState("");
  const [folder, setFolder] = useState(app.folder);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<PaneResult | null>(null);
  // A reply for an older number is ignored, so a field change never shows a stale result.
  const attempt = useRef(0);
  const help = HELP[app.app];
  const moved = app.downloads > 0 && baseUrl.trim().replace(/\/+$/, "") !== app.baseUrl;
  const edit = (set: (value: string) => void) => (event: { currentTarget: { value: string } }) => {
    set(event.currentTarget.value);
    attempt.current += 1;
    setTesting(false);
    setResult(null);
  };
  const draft = (): DownloadAppDraft => ({
    baseUrl: baseUrl.trim(),
    ...(app.signIn === "user" ? { username: username.trim() } : {}),
    ...(secret ? { secret } : {}),
    ...(folder.trim() ? { folder: folder.trim() } : {}),
  });
  const close = () => { if (!busy) { attempt.current += 1; onClose(); } };
  const test = async (form: HTMLFormElement | null) => {
    if (form && !form.reportValidity()) return setResult({ tone: "error", text: "Complete the required fields, then test again." });
    const token = ++attempt.current;
    setTesting(true);
    setResult({ tone: "pending", text: `Testing the connection to ${app.name}…` });
    let next: PaneResult;
    try {
      const { version, folder: found } = await api.testDownloadApp(app.app, draft());
      next = { tone: "success", text: `Connected to ${app.name} ${version}. Tantalar can read ${found}.` };
    } catch (error) {
      next = { tone: "error", text: (error as Error).message };
    }
    if (token !== attempt.current) return;
    setResult(next);
    setTesting(false);
  };
  const save = async () => {
    attempt.current += 1;
    setTesting(false);
    setBusy(true);
    setResult({ tone: "pending", text: `Connecting to ${app.name}…` });
    try {
      // The first connection also takes the new downloads, because the person chose the app.
      onSaved((await api.saveDownloadApp(app.app, draft(), !app.connected)).apps);
    } catch (error) {
      setResult({ tone: "error", text: `Not saved. ${(error as Error).message}` });
      setBusy(false);
    }
  };
  const keep = app.hasSecret ? "Leave empty to keep the saved one" : undefined;

  return (
    <SidePane opened onClose={close} closeDisabled={busy} closeLabel={`Close ${app.name} settings`} title={app.connected ? `Edit ${app.name}` : `Connect ${app.name}`}>
      <form aria-label={`${app.name} connection`} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <Stack gap="sm">
          <fieldset className="tantalar-pane-fieldset" disabled={busy}>
            <Stack gap="sm">
              <TextInput id="download-app-address" label="Address" description={`The address where you open ${app.name} in a browser.`} placeholder={`http://192.168.1.20:${help.port}`} inputMode="url" autoComplete="off" value={baseUrl} onChange={edit(setBaseUrl)} required
                error={moved ? `${app.name} still has ${app.downloads === 1 ? "1 download" : `${app.downloads} downloads`} for Tantalar. At another ${app.name}, Tantalar loses ${app.downloads === 1 ? "it" : "them"}.` : undefined} />
              {app.signIn === "user" ? (
                <TextInput id="download-app-username" label="Username" description={help.signIn} autoComplete="off" value={username} onChange={edit(setUsername)} />
              ) : null}
              <PasswordInput id="download-app-secret" label={app.signIn === "key" ? "API key" : "Password"} description={app.signIn === "user" ? undefined : help.signIn} placeholder={keep}
                autoComplete={app.signIn === "key" ? "off" : "new-password"} value={secret} onChange={edit(setSecret)} required={!app.hasSecret && (app.signIn !== "user" || Boolean(username.trim()))} />
              <TextInput id="download-app-folder" label="Finished downloads folder" description={`Leave empty to use the folder that ${app.name} reports. Both programs must see it at the same path.`} placeholder="/downloads/complete" autoComplete="off" value={folder} onChange={edit(setFolder)} />
            </Stack>
          </fieldset>
          <PaneFooter justify="space-between">
            <PaneResultLine result={result} />
            <Button variant="default" loading={testing} disabled={busy} onClick={(event) => void test(event.currentTarget.form)}>Test connection</Button>
            <Group gap="xs">
              <Button variant="default" disabled={busy} onClick={close}>Cancel</Button>
              <Button type="submit" loading={busy}>{app.connected ? "Save" : "Connect"}</Button>
            </Group>
          </PaneFooter>
        </Stack>
      </form>
    </SidePane>
  );
}
