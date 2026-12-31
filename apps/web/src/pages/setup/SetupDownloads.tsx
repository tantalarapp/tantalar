/** Downloads step: one news server or torrent folder and one indexer. Full controls stay in Control. */
import { useState, type FormEvent } from "react";
import { IconMagnifyingglass, IconTrayAndArrowDown } from "symbols-react";
import { useQuery } from "@tanstack/react-query";
import { Button, FileInput, Group, NativeSelect, NumberInput, PasswordInput, Stack, Switch, Text, TextInput } from "@mantine/core";
import { api, type IndexerRecord, type SiteFileSummary, type SiteFileValues, type UsenetServerConfig, type UsenetServerWrite } from "../../api";
import { SegmentedButtonGroup } from "../../components/SegmentedSwitch";
import { SetupChoice, SetupResult, SetupSection } from "./SetupParts";

export type DownloadMode = "none" | "usenet" | "torrent";
type Outcome = { readonly tone: "success" | "error"; readonly text: string } | null;
const failure = (error: unknown): Outcome => ({ tone: "error", text: (error as Error).message });

export function SetupDownloads({ mode, onModeChange, disabled }: {
  readonly mode: DownloadMode;
  readonly onModeChange: (mode: DownloadMode) => void;
  readonly disabled: boolean;
}) {
  return <Stack gap="lg">
    <SetupChoice label="Download with" value={mode} onChange={onModeChange} disabled={disabled} options={[
      { value: "none", label: "Not now", description: "Use Tantalar with the media you already have." },
      { value: "usenet", label: "Usenet", description: "Use a provider for downloads and an indexer for search." },
      { value: "torrent", label: "Torrents", description: "Download with the built-in torrent engine." },
    ]} />
    {mode !== "none" ? <div className="tantalar-setup__downloads">
      {mode === "usenet" ? <UsenetServer /> : <TorrentFolder />}
      <SetupIndexer protocol={mode === "usenet" ? "newznab" : "torznab"} />
    </div> : null}
  </Stack>;
}

function LoadError({ error, retry }: { readonly error: Error; readonly retry: () => void }) {
  return <Group gap="sm" wrap="nowrap" align="flex-start">
    <SetupResult tone="error">{error.message}</SetupResult>
    <Button size="compact-sm" variant="default" onClick={retry}>Retry</Button>
  </Group>;
}

const blankServer = { host: "", port: 563, username: "", password: "", connections: 4 };

function UsenetServer() {
  const query = useQuery({ queryKey: ["admin", "usenet-configuration"], queryFn: api.usenetConfiguration, retry: false });
  const [editing, setEditing] = useState<UsenetServerConfig | "new" | null>(null);
  const [form, setForm] = useState(blankServer);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  if (query.isPending) return <Text size="sm" aria-busy="true">Loading Usenet settings…</Text>;
  if (query.isError) return <LoadError error={query.error as Error} retry={() => void query.refetch()} />;
  const servers = query.data.servers;
  const open = editing ?? (servers.length ? null : "new");
  const edit = (server: UsenetServerConfig | "new") => {
    setEditing(server); setOutcome(null);
    setForm(server === "new" ? blankServer : { host: server.host, port: server.port, username: server.username, password: "", connections: server.connections });
  };
  const write = (): UsenetServerWrite => {
    const current = open !== "new" && open ? open : null;
    const base = form.host.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";
    return {
      id: current?.id ?? (servers.some(item => item.id === base) ? `${base}-${servers.length + 1}` : base),
      name: current?.name ?? form.host.trim(), host: form.host.trim(), port: form.port, tls: "implicit",
      username: form.username.trim(), priority: current?.priority ?? servers.length, connections: form.connections,
      ...(form.password ? { password: form.password, confirmPassword: form.password } : {}),
    };
  };
  const run = async (action: "test" | "save") => {
    setBusy(true); setOutcome(null);
    try {
      const next = write();
      if (action === "test") {
        await api.testUsenetServer(next);
        setOutcome({ tone: "success", text: "Connected to your Usenet provider." });
      } else {
        const kept = servers.filter(item => item.id !== next.id).map(({ hasPassword: _h, passwordSource: _s, ...item }) => item);
        await api.configureUsenet([...kept, next].sort((a, b) => a.priority - b.priority));
        setOutcome({ tone: "success", text: "Usenet provider saved." });
        setEditing(null);
        await query.refetch();
      }
    } catch (error) { setOutcome(failure(error)); }
    finally { setBusy(false); }
  };
  const roots = query.data.downloadRoots;
  return <>
    <div className="tantalar-setup__destination">
      {roots.length ? <Text size="sm">Downloads go to <code>{roots.join(", ")}</code>.</Text>
        : <SetupResult tone="error">No download folder is set. Add one to the server configuration file, then restart Tantalar.</SetupResult>}
    </div>
    <SetupSection title="Download files" icon={<IconTrayAndArrowDown aria-hidden="true" />}
      description="Use the login details from your Usenet provider."
      aside={servers.length && !open ? <Button size="compact-sm" variant="subtle" onClick={() => edit("new")}>Add another</Button> : null}>
      {!open ? servers.map(server => <Group key={server.id} justify="space-between" wrap="nowrap" className="tantalar-setup__row">
        <Text size="sm" truncate>{server.host}:{server.port}</Text>
        <Button size="compact-sm" variant="subtle" onClick={() => edit(server)}>Edit</Button>
      </Group>) : <form onSubmit={(event: FormEvent) => { event.preventDefault(); void run("save"); }}>
        <div className="tantalar-setup__fields">
          <TextInput label="News server" placeholder="news.example.com" spellCheck={false} required value={form.host} onChange={event => setForm({ ...form, host: event.currentTarget.value })} autoComplete="off" />
          <NumberInput label="Port" min={1} max={65535} allowDecimal={false} value={form.port} onChange={value => setForm({ ...form, port: Number(value) || 563 })} />
          <TextInput label="Username" required value={form.username} onChange={event => setForm({ ...form, username: event.currentTarget.value })} autoComplete="off" />
          <PasswordInput label="Password" required={open === "new"} placeholder={open === "new" ? undefined : "Keep current"} value={form.password} onChange={event => setForm({ ...form, password: event.currentTarget.value })} autoComplete="new-password" />
          <NumberInput label="Connections" min={1} max={32} allowDecimal={false} value={form.connections} onChange={value => setForm({ ...form, connections: Number(value) || 1 })} />
        </div>
        <Group gap="sm" mt="sm">
          <Button type="submit" variant="default" loading={busy}>Save provider</Button>
          <Button variant="subtle" disabled={busy} onClick={event => { if (event.currentTarget.form?.reportValidity() !== false) void run("test"); }}>Test connection</Button>
          {servers.length ? <Button variant="subtle" disabled={busy} onClick={() => { setEditing(null); setOutcome(null); }}>Cancel</Button> : null}
        </Group>
      </form>}
      {outcome ? <SetupResult tone={outcome.tone}>{outcome.text}</SetupResult> : null}
    </SetupSection>
  </>;
}

function TorrentFolder() {
  const query = useQuery({ queryKey: ["admin", "torrent-status"], queryFn: api.torrentStatus, retry: false });
  const [root, setRoot] = useState("");
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  if (query.isPending) return <Text size="sm" aria-busy="true">Loading torrent settings…</Text>;
  if (query.isError) return <LoadError error={query.error as Error} retry={() => void query.refetch()} />;
  const save = async () => {
    setBusy(true); setOutcome(null);
    try {
      await api.configureTorrent([root.trim()]);
      setOutcome({ tone: "success", text: "Download folder saved." });
      setChanging(false); setRoot("");
      await query.refetch();
    } catch (error) { setOutcome(failure(error)); }
    finally { setBusy(false); }
  };
  const showForm = changing || !query.data.downloadRootsConfigured;
  return <SetupSection title="Download folder" icon={<IconTrayAndArrowDown aria-hidden="true" />}
    description="Tantalar saves torrent downloads here."
    aside={!showForm ? <Button size="compact-sm" variant="subtle" onClick={() => setChanging(true)}>Change</Button> : null}>
    {showForm ? <form onSubmit={(event: FormEvent) => { event.preventDefault(); void save(); }}>
      <Group align="flex-end" gap="sm" wrap="nowrap">
        <TextInput label="Folder on the server" placeholder="/media/downloads/torrents" required value={root} onChange={event => setRoot(event.currentTarget.value)} style={{ flex: 1 }} />
        <Button type="submit" variant="default" loading={busy}>Save</Button>
      </Group>
    </form> : <Text size="sm">A download folder is set.</Text>}
    {outcome ? <SetupResult tone={outcome.tone}>{outcome.text}</SetupResult> : null}
  </SetupSection>;
}

function SetupIndexer({ protocol }: { readonly protocol: IndexerRecord["protocol"] }) {
  const query = useQuery({ queryKey: ["admin", "indexers"], queryFn: api.indexers, retry: false });
  const [adding, setAdding] = useState(false);
  const [torrentKind, setTorrentKind] = useState<"torznab" | "site">("torznab");
  const [form, setForm] = useState({ name: "", baseUrl: "", apiKey: "", siteFile: "", siteValues: {} as SiteFileValues });
  const [site, setSite] = useState<SiteFileSummary | null>(null);
  const [siteError, setSiteError] = useState<string | null>(null);
  const [readingSite, setReadingSite] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);
  if (query.isPending) return <Text size="sm" aria-busy="true">Loading indexers…</Text>;
  if (query.isError) return <LoadError error={query.error as Error} retry={() => void query.refetch()} />;
  const isTorrent = protocol === "torznab";
  const activeProtocol: IndexerRecord["protocol"] = isTorrent ? torrentKind : protocol;
  const indexers = query.data.indexers.filter(row => isTorrent ? (row.protocol === "torznab" || row.protocol === "site") : row.protocol === protocol);
  const test = async (indexer: Pick<IndexerRecord, "id" | "name">, saved = false) => {
    const result = await api.testIndexer(indexer.id);
    const prefix = saved ? `${indexer.name} saved. ` : "";
    setOutcome(result.ok ? { tone: "success", text: `${prefix}${indexer.name} responded.` }
      : { tone: "error", text: `${prefix}${indexer.name} did not respond: ${result.detail ?? result.code ?? "the test failed"}.` });
  };
  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key); setOutcome(null);
    try { await action(); } catch (error) { setOutcome(failure(error)); } finally { setBusy(null); }
  };
  const chooseSiteFile = async (file: File) => {
    setReadingSite(true);
    setSiteError(null);
    try {
      const siteFile = await file.text();
      const { site: next } = await api.readSiteFile(siteFile);
      setSite(next);
      setForm((current) => ({
        ...current,
        siteFile,
        name: current.name.trim() && current.name !== site?.name ? current.name : next.name,
        baseUrl: next.links.includes(current.baseUrl) ? current.baseUrl : (next.links[0] ?? ""),
        siteValues: {},
      }));
    } catch (error) {
      setSiteError((error as Error).message);
    } finally {
      setReadingSite(false);
    }
  };
  const resetForm = () => {
    setForm({ name: "", baseUrl: "", apiKey: "", siteFile: "", siteValues: {} });
    setSite(null);
    setSiteError(null);
  };
  const add = () => run("add", async () => {
    if (activeProtocol === "site" && !form.siteFile) {
      setSiteError("Choose a Cardigann .yml site file first.");
      return;
    }
    const { indexer } = activeProtocol === "site"
      ? await api.createIndexer({ name: form.name.trim(), protocol: "site", baseUrl: form.baseUrl.trim(), siteFile: form.siteFile, siteValues: form.siteValues, enabled: true })
      : await api.createIndexer({ name: form.name.trim(), protocol: activeProtocol, baseUrl: form.baseUrl.trim(), apiKey: form.apiKey, enabled: true });
    setAdding(false);
    resetForm();
    await query.refetch();
    await test(indexer, true);
  });
  const setSiteValue = (name: string, value: string | boolean) =>
    setForm((current) => ({ ...current, siteValues: { ...current.siteValues, [name]: value } }));
  const showForm = adding || indexers.length === 0;
  return <SetupSection title="Search for releases" icon={<IconMagnifyingglass aria-hidden="true" />}
    description={protocol === "newznab" ? "Use a separate indexer to find films and shows." : "Use a Torznab indexer or a Cardigann site file to find films and shows."}
    aside={!showForm ? <Button size="compact-sm" variant="subtle" onClick={() => { setAdding(true); setOutcome(null); }}>Add another</Button> : null}>
    {!showForm ? indexers.map(indexer => <Group key={indexer.id} justify="space-between" wrap="nowrap" className="tantalar-setup__row">
      <Text size="sm" truncate>{indexer.name}{indexer.protocol === "site" ? " (site file)" : ""}{indexer.enabled ? "" : " (turned off)"}</Text>
      <Button size="compact-sm" variant="subtle" loading={busy === indexer.id} disabled={busy !== null} onClick={() => void run(indexer.id, () => test(indexer))}>Test</Button>
    </Group>) : <form onSubmit={(event: FormEvent) => { event.preventDefault(); void add(); }}>
      <Stack gap="sm">
        {isTorrent ? <SegmentedButtonGroup
          className="tantalar-setup__indexer-kind"
          aria-label="Torrent indexer type"
          value={torrentKind}
          onChange={(next) => { setTorrentKind(next); setSiteError(null); setOutcome(null); }}
          options={[
            { value: "torznab", label: "Torznab URL", content: "Torznab URL" },
            { value: "site", label: "Site file (.yml)", content: "Site file (.yml)" },
          ]}
        /> : null}
        {activeProtocol === "site" ? <>
          <FileInput
            label={site ? "Replace the site file" : "Site file"}
            description="A public torrent site, described in a Cardigann .yml file. You supply the file."
            placeholder={site?.name ?? "Choose file"}
            accept=".yml,.yaml"
            value={null}
            disabled={readingSite}
            error={siteError}
            onChange={(file) => { if (file) void chooseSiteFile(file); }}
          />
          {site ? <>
            {site.browserCheck ? <Text size="sm" role="note">This site can ask for a browser check. Tantalar cannot pass that check, so searches can fail.</Text> : null}
            <div className="tantalar-setup__fields">
              <TextInput label="Indexer name" placeholder={site.name} required value={form.name} onChange={event => setForm({ ...form, name: event.currentTarget.value })} autoComplete="off" />
              <NativeSelect
                label="Address"
                value={form.baseUrl}
                onChange={event => setForm({ ...form, baseUrl: event.currentTarget.value })}
                data={[...new Set([...site.links, form.baseUrl])].filter(Boolean)}
              />
              {site.settings.map((setting) => {
                const value = form.siteValues[setting.name] ?? setting.default;
                return setting.type === "checkbox"
                  ? <Switch key={setting.name} label={setting.label} checked={value === true} onChange={(event) => setSiteValue(setting.name, event.currentTarget.checked)} />
                  : setting.type === "select"
                    ? <NativeSelect key={setting.name} label={setting.label} value={String(value)} data={[...(setting.options ?? [])]} onChange={(event) => setSiteValue(setting.name, event.currentTarget.value)} />
                    : <TextInput key={setting.name} label={setting.label} value={String(value)} onChange={(event) => setSiteValue(setting.name, event.currentTarget.value)} />;
              })}
            </div>
          </> : null}
        </> : <div className="tantalar-setup__fields tantalar-setup__indexer">
          <TextInput label="Indexer name" placeholder="My indexer" required value={form.name} onChange={event => setForm({ ...form, name: event.currentTarget.value })} autoComplete="off" />
          <TextInput label="Indexer URL (without /api)" spellCheck={false} placeholder="https://indexer.example.com" type="url" required value={form.baseUrl} onChange={event => setForm({ ...form, baseUrl: event.currentTarget.value })} autoComplete="off" />
          <PasswordInput label="Indexer API key" value={form.apiKey} onChange={event => setForm({ ...form, apiKey: event.currentTarget.value })} autoComplete="off" />
        </div>}
      </Stack>
      <Group gap="sm" mt="sm">
        <Button type="submit" variant="default" loading={busy === "add"} disabled={(busy !== null && busy !== "add") || readingSite || (activeProtocol === "site" && !form.siteFile)}>Save and test indexer</Button>
        {indexers.length ? <Button variant="subtle" disabled={busy !== null} onClick={() => { setAdding(false); resetForm(); }}>Cancel</Button> : null}
      </Group>
    </form>}
    {outcome ? <SetupResult tone={outcome.tone}>{outcome.text}</SetupResult> : null}
  </SetupSection>;
}
