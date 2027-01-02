import { Fragment, useState } from "react";
import { useMediaQuery } from "@mantine/hooks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Checkbox, CopyButton, FileInput, Group, Stack, Text, Title } from "@mantine/core";
import { IconExclamationmarkTriangle } from "symbols-react";
import { api, type ExtensionPlugin, type PluginInstallPreview, type PluginTier } from "../api";
import { show } from "../notifications";
import { DenseGrid } from "./DenseGrid";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { RowActions, type RowMenuAction } from "../components/RowActions";
import { SidePane } from "../components/SidePane";
import { StatusIndicator, type StatusTone } from "../components/StatusIndicator";
import "./extensions.css";
import "../shell/settings-panels.css";

const TIER_LABELS: Record<PluginTier, string> = { official: "Official", community: "Community", unlisted: "Unlisted" };

export function PluginTierBadge({ tier }: { tier: PluginTier }) {
  return <Group gap="xs" wrap="wrap"><span className="tantalar-metadata-tag">{TIER_LABELS[tier]}</span>{tier === "community" && <Text size="xs">Reviewed by Tantalar</Text>}</Group>;
}

export function PluginPreview({ preview, acknowledged, onAcknowledge }: { preview: PluginInstallPreview; acknowledged: boolean; onAcknowledge(value: boolean): void }) {
  const facts = [
    ["Provided capabilities", preview.provides.join(", ") || "None"],
    ["Required capabilities", preview.requires.join(", ") || "None"],
    ["Native addon files", preview.facts.nativeAddonPaths.join(", ") || "None"],
    ["Executable files", preview.facts.executablePaths.join(", ") || "None"],
    ["Unpacked size", `${preview.unpackedSize.toLocaleString()} bytes`],
    ["File count", String(preview.fileCount)],
    ["Digest", preview.digest.slice(0, 16)],
  ];
  return <Stack gap="sm" className="tantalar-extension-preview">
    <div><Title order={5}>{preview.manifest.name ?? preview.manifest.id.split(".").pop()}</Title><Text size="sm">{preview.manifest.id}</Text><Text size="sm">Version {preview.manifest.version}</Text></div>
    <PluginTierBadge tier={preview.tier} />
    {preview.current && <><Text size="sm">Update: {preview.current.version} → {preview.manifest.version}</Text><Text size="sm">Current trust tier: {TIER_LABELS[preview.current.tier]}</Text></>}
    {preview.tierChanged && preview.current && <Text size="sm">Trust tier changes: {TIER_LABELS[preview.current.tier]} → {TIER_LABELS[preview.tier]}</Text>}
    <dl className="tantalar-extension-facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {preview.tier === "unlisted" && <><Alert className="tantalar-extension-warning" color="yellow" title="Unlisted plugin" icon={<IconExclamationmarkTriangle aria-hidden />}>This plugin gets the same access as Tantalar. Install it only if you trust its author.</Alert><Checkbox label="I trust this plugin's author and accept full access" checked={acknowledged} onChange={event => onAcknowledge(event.currentTarget.checked)} /></>}
  </Stack>;
}

function pluginDisplayName(id: string): string {
  const slug = id.split(".plugin.").at(-1) ?? id;
  const names: Record<string, string> = {
    "indexer-torznab-newznab": "Torznab & Newznab Indexers",
    "metadata-tmdb-tvdb": "TMDB Metadata",
    "torrent-native": "Native Torrent",
    "usenet-native": "Native Usenet",
    serving: "Media Serving",
    // Apps of other makers. Native Torrent and Native Usenet are the supported clients.
    qbittorrent: "qBittorrent (experimental)",
    transmission: "Transmission (experimental)",
    deluge: "Deluge (experimental)",
    sabnzbd: "SABnzbd (experimental)",
    nzbget: "NZBGet (experimental)",
  };
  if (names[slug]) return names[slug];
  const acronyms: Record<string, string> = { mcp: "MCP", nntp: "NNTP", sabnzbd: "SABnzbd", tmdb: "TMDB", tvdb: "TVDB", vpn: "VPN" };
  return slug
    .split("-")
    .map((word) => acronyms[word] ?? `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ");
}

/** Lets a long ID wrap after a dot instead of inside a word. */
const breakAtDots = (id: string) => id.split(".").map((part, index) => <Fragment key={index}>{index ? <>.<wbr /></> : null}{part}</Fragment>);

/** Plain health words; the mark repeats the word and never replaces it. */
function pluginHealth(plugin: ExtensionPlugin): { label: string; tone: StatusTone } {
  if (plugin.installed && !plugin.installed.enabled) return { label: "Disabled", tone: "neutral" };
  const state = plugin.state.toLowerCase();
  const label = state ? `${state.charAt(0).toUpperCase()}${state.slice(1)}` : "Unknown";
  if (state === "healthy") return { label, tone: "success" };
  if (state === "failed" || state === "crashed") return { label, tone: "danger" };
  if (state === "degraded" || state === "starting" || state === "restarting") return { label, tone: "warning" };
  return { label, tone: "neutral" };
}

function seconds(ms: number): string {
  const value = Math.max(1, Math.round(ms / 1000));
  return `${value} ${value === 1 ? "second" : "seconds"}`;
}

function clockTime(iso: string): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const sameDay = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(undefined, sameDay ? { hour: "numeric", minute: "2-digit" } : { dateStyle: "medium", timeStyle: "short" });
}

interface HealthNote {
  /** A few words for the table cell. */
  summary: string;
  cause: string;
  next: string;
  /** Show a Restart button next to the advice. */
  restart: boolean;
}

/** How often Plugins refreshes while a plugin is degraded, so recovery shows without a reload. */
const DEGRADED_REFRESH_MS = 5_000;

/**
 * Cause and next step for a degraded plugin. Built only from the supervisor's
 * fixed health codes, never from a raw error.
 */
function pluginHealthNote(plugin: ExtensionPlugin): HealthNote | null {
  if (plugin.state.toLowerCase() !== "degraded" || (plugin.installed && !plugin.installed.enabled)) return null;
  const canRestart = !plugin.installed;
  const restart = canRestart ? "restart the plugin" : "disable the plugin, then enable it";
  const interrupts = "A restart stops work in progress, such as downloads.";
  const issue = plugin.healthIssue;
  const since = issue ? clockTime(issue.since) : null;
  if (issue?.reason === "no-reply") return {
    summary: "No reply to health checks",
    cause: `${issue.missedChecks === 1 ? "The last health check" : `The last ${issue.missedChecks} health checks`} got no reply within ${seconds(issue.timeoutMs)}${since ? `, since ${since}` : ""}. The reason is not known.`,
    next: `Tantalar still sends it work, and the status clears when a check gets a reply. Wait a few minutes. If it stays Degraded, ${restart}. ${interrupts}`,
    restart: canRestart,
  };
  if (issue?.reason === "not-reachable") return {
    summary: "Not taking messages",
    cause: `Its process stopped taking messages${since ? ` at ${since}` : ""}.`,
    next: `${restart.charAt(0).toUpperCase()}${restart.slice(1)}. Work sent to it can fail until then.`,
    restart: canRestart,
  };
  return {
    summary: "Cause not recorded",
    cause: "Tantalar did not record why this plugin is degraded.",
    next: `Wait a few minutes. If it stays Degraded, ${restart}. ${interrupts}`,
    restart: canRestart,
  };
}

function pluginTier(plugin: ExtensionPlugin): PluginTier {
  return plugin.installed?.tier ?? (plugin.builtIn !== false ? "official" : "unlisted");
}

function pluginSource(plugin: ExtensionPlugin): string {
  return plugin.builtIn !== false && !plugin.installed ? "Built-in" : "Installed";
}

function PluginDetails({ plugin, onClose, onRestart, restarting, error }: { plugin: ExtensionPlugin | null; onClose(): void; onRestart(id: string): void; restarting: boolean; error?: string }) {
  const health = plugin ? pluginHealth(plugin) : null;
  const note = plugin ? pluginHealthNote(plugin) : null;
  return <SidePane opened={!!plugin} onClose={onClose} size="md" title={plugin ? (plugin.manifest.name ?? pluginDisplayName(plugin.manifest.id)) : "Plugin"}>
    {plugin && health ? <Stack gap="md" data-testid="plugin-details">
      <dl className="tantalar-settings-rows tantalar-extension-details">
        <div className="tantalar-settings-row"><dt>ID</dt><dd>
          <span className="tantalar-settings-mono">{plugin.manifest.id}</span>
          <CopyButton value={plugin.manifest.id}>{({ copied, copy }) => <Button variant="default" size="compact-xs" w="fit-content" onClick={copy}>{copied ? "Copied" : "Copy ID"}</Button>}</CopyButton>
        </dd></div>
        <div className="tantalar-settings-row"><dt>Health</dt><dd><StatusIndicator tone={health.tone}>{health.label}</StatusIndicator></dd></div>
        {note ? <div className="tantalar-settings-row" data-testid="plugin-health-note"><dt>Why</dt><dd>
          <span>{note.cause}</span>
          <p className="tantalar-settings-help">{note.next}</p>
          {note.restart ? <Button variant="default" size="compact-xs" w="fit-content" mt={4} loading={restarting} onClick={() => onRestart(plugin.manifest.id)}>Restart plugin</Button> : null}
          {error ? <Text role="alert" size="sm" className="tantalar-extension-error">{error}</Text> : null}
        </dd></div> : null}
        <div className="tantalar-settings-row"><dt>Version</dt><dd className="tantalar-settings-mono">{plugin.installed?.version ?? plugin.manifest.version}{plugin.installed?.previous ? ` (previous ${plugin.installed.previous.version})` : ""}</dd></div>
        <div className="tantalar-settings-row"><dt>Trust</dt><dd>{TIER_LABELS[pluginTier(plugin)]} · {pluginSource(plugin)}</dd></div>
        <div className="tantalar-settings-row"><dt>Restarts</dt><dd className="tantalar-settings-mono">{plugin.restartCount === 0 ? "None since Tantalar started" : `${plugin.restartCount} since Tantalar started`}</dd></div>
        <div className="tantalar-settings-row"><dt>Provides</dt><dd>{plugin.manifest.provides.length ? plugin.manifest.provides.map(capability => <span key={capability} className="tantalar-settings-mono">{capability}</span>) : "No capabilities"}</dd></div>
        {plugin.installed?.digest ? <div className="tantalar-settings-row"><dt>Digest</dt><dd className="tantalar-settings-mono">{plugin.installed.digest}</dd></div> : null}
        {plugin.installed?.failure ? <div className="tantalar-settings-row"><dt>Last failure</dt><dd className="tantalar-extension-error">{plugin.installed.failure}</dd></div> : null}
      </dl>
    </Stack> : null}
  </SidePane>;
}

export function PluginsView() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["admin", "plugins"], queryFn: () => api.plugins(), retry: false,
    // A degraded plugin returns to Healthy when a health check replies; poll only while one is degraded.
    refetchInterval: query => query.state.data?.plugins.some(p => p.state.toLowerCase() === "degraded") ? DEGRADED_REFRESH_MS : false,
  });
  const [importing, setImporting] = useState(false);
  const [expectedId, setExpectedId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<PluginInstallPreview | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  const [acting, setActing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{ id: string; impact: string | null } | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  // Phones cannot show the table's columns side by side, so they start with the list.
  const narrow = useMediaQuery("(max-width: 48em)", undefined, { getInitialValueInEffect: false });
  const [disabling, setDisabling] = useState<{ id: string; impact: string | null } | null>(null);
  const [rollingBack, setRollingBack] = useState<{ id: string; name: string; version: string; previous: string; impact: string | null } | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["admin", "plugins"] });
  const openImport = (id: string | null = null) => {
    setExpectedId(id); setFile(null); setPreview(null); setAcknowledged(false); setImportError(null); setImporting(true);
  };
  const inspect = async () => {
    if (!file) return;
    setBusy(true); setImportError(null);
    try {
      const next = await api.previewPlugin(file);
      if (expectedId && next.manifest.id !== expectedId) throw new Error("Choose a package with the same plugin id to update this plugin.");
      setPreview(next); setAcknowledged(false);
    } catch (e) { setImportError((e as Error).message); }
    finally { setBusy(false); }
  };
  const install = async () => {
    if (!preview) return;
    setBusy(true); setImportError(null);
    try { await api.installPlugin(preview.token, acknowledged); setImporting(false); show({ key: `plugin-installed:${preview.manifest.id}`, title: "Plugins", message: "Plugin installed.", severity: "success" }); await refresh(); }
    catch (e) { setImportError((e as Error).message); setPreview(null); }
    finally { setBusy(false); }
  };
  const act = async (id: string, action: "restart" | "disable" | "enable" | "rollback" | "uninstall", confirmed = false) => {
    setActionError(null); setActing(id);
    try {
      if (action === "uninstall" && !confirmed) {
        const detail = await api.pluginDetail(id);
        setRemoving({ id, impact: detail.serviceImpact }); return;
      }
      if (action === "disable" && !confirmed) {
        const detail = await api.pluginDetail(id);
        setDisabling({ id, impact: detail.serviceImpact ?? null }); return;
      }
      if (action === "rollback" && !confirmed) {
        const plugin = q.data?.plugins.find((entry) => entry.manifest.id === id);
        const detail = await api.pluginDetail(id);
        setRollingBack({
          id,
          name: plugin ? nameOf(plugin) : pluginDisplayName(id),
          version: plugin?.installed?.version ?? plugin?.manifest.version ?? "",
          previous: plugin?.installed?.previous?.version ?? "the previous version",
          impact: detail.serviceImpact ?? null,
        });
        return;
      }
      // Disable and rollback keep their earlier request shape; only uninstall sends explicit confirmation.
      await api.pluginAction(id, action, action === "uninstall" && confirmed); setRemoving(null); setDisabling(null); setRollingBack(null); show({ key: `plugin-action:${id}:${action}`, title: "Plugins", message: "Plugin action completed.", severity: "success" }); await refresh();
    } catch (e) { setActionError({ id, message: (e as Error).message }); }
    finally { setActing(null); }
  };
  const nameOf = (p: ExtensionPlugin) => p.manifest.name ?? pluginDisplayName(p.manifest.id);
  const actions = (p: ExtensionPlugin) => {
    const { id } = p.manifest;
    const busyRow = acting === id;
    const more: RowMenuAction[] = p.installed ? [
      { label: "Update", disabled: busyRow, onClick: () => openImport(id) },
      ...(p.installed.previous ? [{ label: "Roll back", disabled: busyRow, onClick: () => void act(id, "rollback") }] : []),
      { label: p.installed.enabled ? "Disable" : "Enable", disabled: busyRow, onClick: () => void act(id, p.installed!.enabled ? "disable" : "enable") },
      { label: "Uninstall", danger: true, disabled: busyRow, onClick: () => void act(id, "uninstall") },
    ] : p.state === "disabled" ? [
      { label: "Enable", disabled: busyRow, testId: `enable-${id}`, onClick: () => void act(id, "enable") },
    ] : [
      { label: "Restart", disabled: busyRow, testId: `restart-${id}`, onClick: () => void act(id, "restart") },
      { label: "Disable", disabled: busyRow, testId: `disable-${id}`, onClick: () => void act(id, "disable") },
    ];
    return <RowActions name={nameOf(p)} busy={busyRow} more={more}
      primary={<Button size="compact-sm" variant="default" aria-label={`Details for ${nameOf(p)}`} onClick={() => setDetailsId(id)}>Details</Button>} />;
  };
  const rowErrors = (p: ExtensionPlugin) => {
    const failed = actionError?.id === p.manifest.id ? actionError.message : null;
    return failed || p.installed?.failure ? <Stack gap={4}>
      {failed ? <Text role="alert" size="sm" className="tantalar-extension-error">{failed}</Text> : null}
      {p.installed?.failure ? <Text size="sm" className="tantalar-extension-error">{p.installed.failure}</Text> : null}
    </Stack> : null;
  };

  if (q.isPending) return <Text role="status">Loading…</Text>;
  if (q.isError) return <Stack><Text role="alert">{(q.error as Error & { status?: number }).status === 403 ? "Administrator access required" : q.error.message}</Text><Button onClick={() => void q.refetch()}>Retry</Button></Stack>;
  const plugins = q.data.plugins;
  const healthy = plugins.filter(p => pluginHealth(p).tone === "success").length;
  const details = plugins.find(p => p.manifest.id === detailsId) ?? null;
  return <Stack gap="sm" className="tantalar-extensions">
    <Group justify="space-between" wrap="wrap" gap="sm">
      <Text size="sm" c="dimmed" className="tantalar-extensions__count">{plugins.length} {plugins.length === 1 ? "plugin" : "plugins"} · {healthy} healthy</Text>
      <Button variant="default" size="compact-sm" onClick={() => openImport()}>Import plugin</Button>
    </Group>
    <DenseGrid testId="plugins-grid" ariaLabel="plugins" data={plugins} defaultView={narrow ? "list" : "details"} rowTestId={p => `plugin-${p.manifest.id}`} rowDetail={rowErrors}
      filters={[
        { id: "health", label: "Health", options: [...new Set(plugins.map(p => pluginHealth(p).label))].map(value => ({ value, label: value })) },
        { id: "tier", label: "Trust", options: [...new Set(plugins.map(pluginTier))].map(value => ({ value, label: TIER_LABELS[value] })) },
      ]}
      columns={[
        // The ID sits under the name and stays searchable, so long IDs wrap instead of being cut.
        { id: "name", header: "Plugin", enableHiding: false, accessorFn: p => `${p.manifest.name ?? pluginDisplayName(p.manifest.id)} ${p.manifest.id}`, size: 248,
          cell: ({ row: { original: p } }) => <span className="tantalar-extension-name"><span>{p.manifest.name ?? pluginDisplayName(p.manifest.id)}</span><span className="tantalar-extension-id">{breakAtDots(p.manifest.id)}</span></span> },
        { id: "health", header: "Health", accessorFn: p => pluginHealth(p).label, size: 140, meta: { compact: true, fold: 4 },
          cell: ({ row: { original: p } }) => {
            const health = pluginHealth(p); const note = pluginHealthNote(p);
            return <span className="tantalar-extension-health"><StatusIndicator tone={health.tone}>{health.label}</StatusIndicator>{note ? <span className="tantalar-extension-health-note">{note.summary}</span> : null}</span>;
          } },
        { id: "version", header: "Version", accessorFn: p => p.installed?.version ?? p.manifest.version, size: 84, meta: { compact: true, fold: 2 },
          cell: ({ row: { original: p } }) => <span className="tantalar-settings-mono">{p.installed?.version ?? p.manifest.version}</span> },
        { id: "tier", header: "Trust", accessorFn: pluginTier, size: 152, meta: { compact: true, fold: 3 },
          cell: ({ row: { original: p } }) => <span className="tantalar-extension-trust">{TIER_LABELS[pluginTier(p)]}<span>{pluginSource(p)}</span></span> },
        { id: "restartCount", header: "Restarts", accessorKey: "restartCount", size: 84, meta: { dataType: "number", fold: 1 } },
        { id: "actions", header: "Actions", enableHiding: false, enableSorting: false, enableResizing: false, size: 168, cell: ({ row }) => actions(row.original) },
      ]} />
    <PluginDetails plugin={details} onClose={() => setDetailsId(null)} restarting={!!details && acting === details.manifest.id} error={details && actionError?.id === details.manifest.id ? actionError.message : undefined} onRestart={id => void act(id, "restart")} />
    <SidePane opened={importing} onClose={() => { if (!busy) setImporting(false); }} title={expectedId ? "Update plugin" : "Import plugin"} closeDisabled={busy} size="sm">
      <Stack gap="sm">
        <FileInput label="Plugin package" accept=".tpk,application/gzip" value={file} disabled={busy} onChange={next => { setFile(next); setPreview(null); setAcknowledged(false); setImportError(null); }} />
        {preview ? <><PluginPreview preview={preview} acknowledged={acknowledged} onAcknowledge={setAcknowledged} /><Button loading={busy} disabled={preview.tier === "unlisted" && !acknowledged} onClick={() => void install()}>Install</Button></> : <Button disabled={!file} loading={busy} onClick={() => void inspect()}>Preview</Button>}
        {importError && <Text role="alert" className="tantalar-extension-error">{importError}</Text>}
      </Stack>
    </SidePane>
    <ConfirmDialog opened={!!removing} title={`Uninstall ${removing?.id ?? "plugin"}?`} confirmLabel="Confirm uninstall" busy={!!acting}
      error={removing && actionError?.id === removing.id ? actionError.message : undefined}
      onCancel={() => setRemoving(null)} onConfirm={() => { if (removing) void act(removing.id, "uninstall", true); }}>
      <Stack gap="xs">
        <Text size="sm">This removes its installed files. Stored plugin settings and data remain in the database.</Text>
        {removing?.impact && <Text size="sm">{removing.impact}</Text>}
      </Stack>
    </ConfirmDialog>
    <ConfirmDialog opened={!!rollingBack} title={`Roll back ${rollingBack?.name ?? "plugin"}?`} confirmLabel="Roll back plugin" busy={!!acting}
      error={rollingBack && actionError?.id === rollingBack.id ? actionError.message : undefined}
      onCancel={() => setRollingBack(null)} onConfirm={() => { if (rollingBack) void act(rollingBack.id, "rollback", true); }}>
      <Stack gap="xs">
        <Text size="sm">
          {rollingBack?.version
            ? `This replaces version ${rollingBack.version} with ${rollingBack.previous} and restarts the plugin.`
            : `This replaces the running version with ${rollingBack?.previous ?? "the previous version"} and restarts the plugin.`}
        </Text>
        {rollingBack?.impact && <Text size="sm">{rollingBack.impact}</Text>}
      </Stack>
    </ConfirmDialog>
    <ConfirmDialog opened={!!disabling} title={`Disable ${disabling?.id ?? "plugin"}?`} confirmLabel="Disable plugin" busy={!!acting}
      error={disabling && actionError?.id === disabling.id ? actionError.message : undefined}
      onCancel={() => setDisabling(null)} onConfirm={() => { if (disabling) void act(disabling.id, "disable", true); }}>
      {disabling?.impact || "Its capabilities stay unavailable until you enable it again."}
    </ConfirmDialog>
  </Stack>;
}
