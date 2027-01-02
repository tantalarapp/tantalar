import { downloadVpnState } from "./download-vpn";
import { ffmpegAdvice } from "../ffmpeg-status";
import { DenseGrid, initialExplorerQuery, TagList, type ExplorerQuery } from "../admin/DenseGrid";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useDebouncedValue } from "@mantine/hooks";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  CopyButton,
  FileInput,
  Group,
  NativeSelect,
  NumberInput,
  Paper,
  PasswordInput,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Tabs,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { show } from "../notifications";
import { indexerTestFailure, usenetTestFailure } from "../connection-test";
import { describeAllowance, describeConnection, REQUEST_TIMING, savedGrabLimit, savedTiming, timingToSave, type RequestTimingFields, type TimingKey } from "./indexer-limits";
import { api, type ApiError, type DestinationChoice, type IndexerRecord, type LibraryItem, type ManagedIdentity, type ManagedMediaItem, type ManagedMediaPolicy, type MediaSearchCandidate, type PlaybackPolicy, type SiteFileSummary, type SiteFileValues, type UsenetServerConfig, type UsenetServerWrite, type VpnStatus, type WantedLedgerItem } from "../api";
import { MovieVersionSelect } from "../components/MovieVersionSelect";
import { SegmentedSwitch } from "../components/SegmentedSwitch";
import { destinationHint } from "../components/LibraryDefaultsSetting";
import { QueueView, WantedView } from "../admin/views";
import { bulkSummary, nameRows, plural, runBulk } from "../admin/bulk-actions";
import { GpuMonitor } from "./GpuMonitor";
import { FileManagementPanel } from "./FileManagementPanel";
import { DownloadUsage } from "../admin/DownloadUsage";
import { DownloadSettings } from "../admin/DownloadSettings";
import { MediaArtwork, MovieDetails, mediaLabelColumns, mediaLabelFilters } from "../components/MovieMetadata";
import { ErrorBoundary } from "./ErrorBoundary";
import { MatchSummaryLink } from "./LocalCatalogFiles";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { CodecTag, codecColumn, codecFilter, titleCodecs, videoPlan } from "../components/CodecTag";
import { RemuxTag, remuxColumn, remuxFilter } from "../components/RemuxTag";
import { QualityTag } from "../components/QualityTag";
import { DiscoverShelves, type AddedSuggestion } from "./DiscoverShelves";
import { DiscoverResult, libraryStatus } from "./DiscoverResult";
import { useAutoSearch } from "./auto-search";
import type { ColumnDef } from "@tanstack/react-table";
import { metadataLabel } from "../state-label";
import { fileCount, lacksFiles, MissingMark, TitleAvailability } from "./TitleAvailability";
import { formatShortDate } from "../date";
import { trackQuickPanel, useManagedListPlace, useManagedListReturn } from "./managed-list-return";
import { managedState, managedTitleHref, releasesHref, RemovalEffects } from "./ManagedTitlePage";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { type Backlog, BACKLOG_EFFECT, backlogSentence, canHaveLargeBacklog, FUTURE_EFFECT, largeBacklog, LargeMonitoringDialog, wantsPastEpisodes } from "./large-monitoring";
import { Disclosure } from "../components/Disclosure";
import { IssuePanel } from "./IssuePanel";
import { PaneFooter, SidePane } from "../components/SidePane";
import { PaneResultLine, type PaneResult } from "../components/PaneResultLine";
import { DownloadAppPanel } from "./DownloadAppPanel";
import { AccountLimit } from "./AccountLimit";
import { IndexerHelp } from "./IndexerHelp";
import { IndexerActivityPane, IndexerPauses } from "./IndexerActivity";
import { pausedIndexers, useIndexers } from "./indexer-health";
import { ProviderEmpty } from "../components/ProviderEmpty";
import { StatusIndicator } from "../components/StatusIndicator";
import { VpnFilePreview, VpnSavedProfilePreview } from "./VpnProfilePreview";
import { IconCheckmarkCircle, IconXmarkCircle } from "symbols-react";
import "./operations.css";
import "./settings-panels.css";
import vpnCompose from "../../../../docker/compose.vpn.yml?raw";

function LoadState({ label }: { readonly label: string }) {
  return <Text role="status" aria-busy="true">{label}</Text>;
}

function ErrorState({ message, retry }: { readonly message: string; readonly retry: () => void }) {
  return (
    <Alert color="red" title="Could not load this section" role="alert">
      <Group justify="space-between" align="center">
        <Text size="sm">{message}</Text>
        <Button variant="default" onClick={retry}>Retry</Button>
      </Group>
    </Alert>
  );
}

type IndexerNotice = { readonly tone: "success" | "error"; readonly message: string };

interface IndexerForm {
  readonly name: string;
  readonly protocol: IndexerRecord["protocol"];
  readonly baseUrl: string;
  readonly documentationUrl: string;
  readonly apiKey: string;
  readonly priority: number;
  readonly enabled: boolean;
  readonly interactiveSearch: boolean;
  readonly automaticSearch: boolean;
  readonly categories: string;
  readonly tags: string;
  readonly maxSearchesPerWindow: number;
  readonly windowSeconds: number;
  readonly maxGrabsPerWindow: number;
  readonly grabWindowSeconds: number;
  readonly retentionDays: number;
  readonly checkNewUploads: boolean;
  /** Only an indexer with such a limit from an older version shows them. */
  readonly automaticPerHour: number;
  readonly automaticPerDay: number;
  readonly timing: RequestTimingFields;
  /** The text of a new site file. Empty keeps the saved one. */
  readonly siteFile: string;
  readonly siteValues: SiteFileValues;
}

/** The test result of settings that are not saved. A saved indexer has its own id. */
const DRAFT = "draft";

const PROTOCOL_LABELS: Readonly<Record<IndexerRecord["protocol"], string>> = {
  newznab: "Newznab (Usenet)",
  torznab: "Torznab (torrent)",
  site: "Site file (torrent)",
};

const NEW_INDEXER: IndexerForm = {
  name: "",
  protocol: "newznab",
  baseUrl: "",
  documentationUrl: "",
  apiKey: "",
  priority: 25,
  enabled: true,
  interactiveSearch: true,
  automaticSearch: true,
  categories: "",
  tags: "",
  maxSearchesPerWindow: 0,
  windowSeconds: 60,
  maxGrabsPerWindow: 0,
  grabWindowSeconds: 86_400,
  retentionDays: 0,
  checkNewUploads: true,
  automaticPerHour: 0,
  automaticPerDay: 0,
  timing: savedTiming(),
  siteFile: "",
  siteValues: {},
};

/** The choices of a site file. The server reads the file, and Tantalar brings no list of sites. */
function SiteFileFields({ site, form, onForm, onFile, reading, error }: {
  readonly site: SiteFileSummary | null;
  readonly form: IndexerForm;
  readonly onForm: (form: IndexerForm) => void;
  readonly onFile: (file: File) => void;
  readonly reading: boolean;
  readonly error: string | null;
}) {
  const setValue = (name: string, value: string | boolean) => onForm({ ...form, siteValues: { ...form.siteValues, [name]: value } });
  return <>
    <FileInput
      label={site ? "Replace the site file" : "Site file"}
      description="A public torrent site, described in a Cardigann .yml file. You supply the file."
      placeholder={site?.name ?? "Choose file"}
      accept=".yml,.yaml"
      value={null}
      disabled={reading}
      error={error}
      onChange={(file) => { if (file) onFile(file); }}
    />
    {site ? <>
      {site.browserCheck ? <Text size="sm" role="note">This site can ask for a browser check. Tantalar cannot pass that check, so searches can fail.</Text> : null}
      <NativeSelect
        label="Address"
        value={form.baseUrl}
        onChange={(event) => onForm({ ...form, baseUrl: event.currentTarget.value })}
        data={[...new Set([...site.links, form.baseUrl])].filter(Boolean)}
      />
      {site.settings.map((setting) => {
        const value = form.siteValues[setting.name] ?? setting.default;
        return setting.type === "checkbox"
          ? <Switch key={setting.name} label={setting.label} checked={value === true} onChange={(event) => setValue(setting.name, event.currentTarget.checked)} />
          : setting.type === "select"
            ? <NativeSelect key={setting.name} label={setting.label} value={String(value)} data={[...(setting.options ?? [])]} onChange={(event) => setValue(setting.name, event.currentTarget.value)} />
            : <TextInput key={setting.name} label={setting.label} value={String(value)} onChange={(event) => setValue(setting.name, event.currentTarget.value)} />;
      })}
    </> : null}
  </>;
}

export function IndexersPanel() {
  // A pause and what is left of a limit change while the page is open.
  const query = useIndexers(true);
  const queryClient = useQueryClient();
  // The table folds wide columns under the row. A phone has no room for the rest, so there it scrolls sideways.
  const wide = useMediaQuery("(min-width: 48em)", false, { getInitialValueInEffect: false });
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<IndexerRecord | null>(null);
  const [form, setForm] = useState<IndexerForm>(NEW_INDEXER);
  const [busy, setBusy] = useState(false);
  const [workingIndexer, setWorkingIndexer] = useState<string | null>(null);
  const [notice, setNotice] = useState<IndexerNotice | null>(null);
  const [testResult, setTestResult] = useState<{ id: string; editor: boolean; failure?: string; result?: Awaited<ReturnType<typeof api.testIndexer>> } | null>(null);
  const testAnswer = useRef<HTMLDivElement>(null);
  const baseUrlInput = useRef<HTMLInputElement>(null);
  // The answer opens under the buttons, which can be below the edge of a short screen.
  useEffect(() => { if (testResult) testAnswer.current?.scrollIntoView?.({ block: "nearest" }); }, [testResult]);
  const testRevision = useRef(0);
  const clearTest = () => {
    if (testResult) setNotice(null);
    testRevision.current++;
    setTestResult(null);
  };
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [openLimits, setOpenLimits] = useState(false);
  const [site, setSite] = useState<SiteFileSummary | null>(null);
  const [siteError, setSiteError] = useState<string | null>(null);
  const [readingSite, setReadingSite] = useState(false);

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
        baseUrl: next.links.includes(current.baseUrl) ? current.baseUrl : next.links[0]!,
      }));
    } catch (error) {
      setSiteError((error as Error).message);
    } finally {
      setReadingSite(false);
    }
  };

  const resetEditor = () => {
    setShowForm(false);
    setEditing(null);
    clearTest();
    setConfirmDelete(false);
  };

  const closeEditor = () => {
    if (!busy) resetEditor();
  };

  const openNew = () => {
    setActivity(null);
    setOpenLimits(false);
    setEditing(null);
    setForm(NEW_INDEXER);
    setSite(null);
    setSiteError(null);
    clearTest();
    setConfirmDelete(false);
    setShowForm(true);
  };

  const openEdit = (indexer: IndexerRecord, limits = false) => {
    setActivity(null);
    setOpenLimits(limits);
    setEditing(indexer);
    setForm({
      name: indexer.name,
      protocol: indexer.protocol,
      baseUrl: indexer.baseUrl,
      documentationUrl: indexer.documentationUrl ?? "",
      apiKey: "",
      priority: indexer.priority,
      enabled: indexer.enabled,
      interactiveSearch: indexer.searchModes?.interactive ?? true,
      automaticSearch: indexer.searchModes?.automatic ?? true,
      categories: (indexer.categories ?? []).join(", "),
      tags: (indexer.tags ?? []).join(", "),
      maxSearchesPerWindow: indexer.limits.maxSearchesPerWindow,
      windowSeconds: Math.round(indexer.limits.windowMs / 1_000),
      maxGrabsPerWindow: savedGrabLimit(indexer.limits).limit,
      grabWindowSeconds: Math.round(savedGrabLimit(indexer.limits).periodMs / 1_000),
      retentionDays: indexer.limits.retentionDays,
      checkNewUploads: indexer.limits.checkNewUploads ?? true,
      automaticPerHour: indexer.limits.automaticPerHour ?? 0,
      automaticPerDay: indexer.limits.automaticPerDay ?? 0,
      timing: savedTiming(indexer.limits),
      siteFile: "",
      siteValues: indexer.site?.values ?? {},
    });
    setSite(indexer.site ?? null);
    setSiteError(null);
    clearTest();
    setConfirmDelete(false);
    setShowForm(true);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || workingIndexer) return;
    clearTest();
    setBusy(true);
    setNotice(null);
    try {
      const input = {
        name: form.name.trim(),
        protocol: form.protocol,
        baseUrl: form.baseUrl.trim(),
        ...(editing || form.documentationUrl.trim() ? { documentationUrl: form.documentationUrl.trim() } : {}),
        ...(form.protocol === "site"
          ? { siteValues: form.siteValues, ...(form.siteFile ? { siteFile: form.siteFile } : {}) }
          : editing || form.apiKey ? { apiKey: form.apiKey } : {}),
        priority: form.priority,
        enabled: form.enabled,
        searchModes: { interactive: form.interactiveSearch, automatic: form.automaticSearch },
        categories: form.categories.split(",").map(Number).filter((value) => Number.isInteger(value) && value > 0),
        tags: form.tags.split(",").map((value) => value.trim()).filter(Boolean),
        limits: {
          maxSearchesPerWindow: form.maxSearchesPerWindow,
          // The form shows whole seconds. A saved window that nobody changed keeps its exact value.
          windowMs: editing && form.windowSeconds === Math.round(editing.limits.windowMs / 1_000) ? editing.limits.windowMs : Math.max(1, form.windowSeconds) * 1_000,
          maxGrabsPerWindow: form.maxGrabsPerWindow,
          grabWindowMs: editing?.limits.grabWindowMs && form.grabWindowSeconds === Math.round(editing.limits.grabWindowMs / 1_000) ? editing.limits.grabWindowMs : Math.max(1, form.grabWindowSeconds) * 1_000,
          retentionDays: form.protocol === "newznab" ? form.retentionDays : 0,
          checkNewUploads: form.checkNewUploads,
          ...(editing?.limits.automaticPerHour ? { automaticPerHour: form.automaticPerHour } : {}),
          ...(editing?.limits.automaticPerDay ? { automaticPerDay: form.automaticPerDay } : {}),
          ...timingToSave(form.timing),
        },
      };
      if (editing) await api.updateIndexer(editing.id, input);
      else await api.createIndexer(input);
      const action = editing ? "updated" : "added";
      resetEditor();
      setNotice({ tone: "success", message: `Indexer ${action}. Test it before relying on searches.` });
      await query.refetch();
    } catch (error) {
      setNotice({ tone: "error", message: `Could not save indexer: ${(error as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const runTest = async (indexer: IndexerRecord, editor = false) => {
    if (busy || workingIndexer) return;
    const revision = ++testRevision.current;
    setNotice(null);
    setTestResult({ id: indexer.id, editor });
    setWorkingIndexer(`test:${indexer.id}`);
    let result: Awaited<ReturnType<typeof api.testIndexer>>;
    let failure: string | undefined;
    try {
      result = await api.testIndexer(indexer.id);
      if (result?.ok !== true) {
        failure = indexerTestFailure(indexer.name, result);
        result = { ok: false };
      }
    } catch (error) {
      result = { ok: false };
      failure = indexerTestFailure(indexer.name, error);
    }
    setWorkingIndexer(null);
    // The test is a request too: it can change the connection, a pause and the activity.
    void queryClient.invalidateQueries({ queryKey: ["admin", "indexers"] });
    if (revision !== testRevision.current) return;
    setTestResult({ id: indexer.id, editor, result, failure });
    if (failure) show({ key: `indexer-test:${indexer.id}`, title: "Indexers", severity: "error", message: failure, inline: true });
    if (result.ok) setNotice({ tone: "success", message: `${indexer.name} is reachable.` });
  };

  const runDraftTest = async () => {
    if (busy || workingIndexer) return;
    if (baseUrlInput.current && !baseUrlInput.current.reportValidity()) return;
    const revision = ++testRevision.current;
    const name = form.name.trim() || "The indexer";
    setNotice(null);
    setTestResult({ id: DRAFT, editor: true });
    let result: Awaited<ReturnType<typeof api.testIndexer>> = { ok: false };
    let failure: string | undefined;
    try {
      const answer = await api.testIndexerDraft({
        ...(editing ? { id: editing.id } : {}),
        protocol: form.protocol,
        baseUrl: form.baseUrl.trim(),
        ...(form.protocol === "site"
          ? { siteValues: form.siteValues, ...(form.siteFile ? { siteFile: form.siteFile } : {}) }
          : form.apiKey ? { apiKey: form.apiKey } : {}),
      });
      if (answer?.ok === true) result = answer;
      else failure = indexerTestFailure(name, answer, true);
    } catch (error) {
      failure = indexerTestFailure(name, error, true);
    }
    // An edit, a save or a closed form makes this answer useless.
    if (revision === testRevision.current) setTestResult({ id: DRAFT, editor: true, result, failure });
  };
  const draftTesting = testResult?.id === DRAFT && !testResult.result;
  const connectionChanged = !editing || form.protocol !== editing.protocol || form.baseUrl.trim() !== editing.baseUrl
    || form.apiKey.trim() !== "" || form.siteFile !== "" || JSON.stringify(form.siteValues) !== JSON.stringify(editing.site?.values ?? {});

  const draftFeedback = () => {
    const result = testResult?.id === DRAFT ? testResult.result : undefined;
    const noKey = form.protocol !== "site" && !form.apiKey.trim() && !editing?.hasApiKey;
    return <PaneResultLine result={draftTesting ? { tone: "pending", text: "Testing connection…" }
      : !result ? null
      : result.ok ? { tone: "success", text: `Connection successful. ${noKey ? "Searches also need an API key." : editing ? "Save your changes to use them." : "Save the indexer to use it."}` }
      : { tone: "error", text: testResult?.failure ?? "" }} />;
  };

  const testFeedback = (indexer: IndexerRecord, editor = false) => {
    const current = testResult?.id === indexer.id && testResult.editor === editor ? testResult : null;
    // Closing the editor discards the reply. The saved probe still uses the provider's request budget.
    const finishing = !editor && !testResult && workingIndexer === `test:${indexer.id}`;
    const result = current?.result;
    const modes = Array.isArray(result?.searchModes)
      ? result.searchModes.filter(mode => ["search", "movie-search", "tv-search"].includes(mode)) : [];
    const message = finishing ? "Finishing the saved settings test…"
      : !current ? null
      : !result ? (editor ? "Testing saved settings…" : "Testing connection…")
      : result.ok ? (editor ? "Saved settings work." : "Connection successful.") : null;
    const Icon = !result ? null : result.ok ? IconCheckmarkCircle : IconXmarkCircle;
    const tone = !result ? (message ? "pending" : undefined) : result.ok ? "success" : "error";
    return (
      <div className="tantalar-pane-result" data-tone={tone} ref={tone ? testAnswer : undefined}
        style={{ position: tone ? undefined : "absolute", width: 0, minWidth: tone ? "100%" : 0, whiteSpace: "normal" }}>
        {Icon ? <Icon className="tantalar-pane-result__icon" aria-hidden="true" /> : null}
        <span role="status" aria-atomic="true">
          {message}
          {result?.ok && (!indexer.enabled || indexer.searchModes?.automatic === false)
            ? " Automatic searches are off."
            : result?.ok && pausedIndexers([indexer]).length ? " A test does not end a search pause." : null}
          {editor && result?.ok ? (
            <Text component="span" display="block" size="xs" c="dimmed">
              {modes.length ? `Search types: ${modes.join(", ")}. ` : null}
              {Number.isInteger(result.categoryCount) ? `Categories: ${result.categoryCount}` : null}
            </Text>
          ) : null}
        </span>
        {current?.failure ? <span role="alert">{current.failure}</span> : null}
      </div>
    );
  };

  const remove = async () => {
    if (!editing) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteIndexer(editing.id);
      const name = editing.name;
      resetEditor();
      setNotice({ tone: "success", message: `${name} was removed.` });
      await query.refetch();
    } catch (error) {
      setNotice({ tone: "error", message: `Could not remove ${editing.name}: ${(error as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const timing = (key: TimingKey) => (
    <NumberInput label={REQUEST_TIMING[key].label} description={REQUEST_TIMING[key].description} placeholder={String(REQUEST_TIMING[key].initial)}
      min={0} max={1_000_000} allowDecimal={false} allowNegative={false} value={form.timing[key]}
      onChange={(value) => setForm({ ...form, timing: { ...form.timing, [key]: value === "" ? "" : Number(value) } })} />
  );

  if (query.isPending) return <LoadState label="Loading indexers…" />;
  // One failed refresh must not remove the list and an open editor.
  if (query.isError && !query.data) return <ErrorState message={(query.error as Error).message} retry={() => void query.refetch()} />;

  const indexers = query.data.indexers ?? [];
  const shown = indexers.find((indexer) => indexer.id === activity);
  return (
    <>
    <IndexerPauses indexers={indexers} disabled={busy || workingIndexer !== null}
      onLimits={(indexer) => openEdit(indexer, true)}
      onActivity={(indexer) => { closeEditor(); setActivity(indexer.id); }} />
    <Stack gap="md" data-testid="indexers-setup">
      {query.isError ? <Text role="status" size="sm">Could not refresh indexers. Request counts and pause times may be out of date.</Text> : null}
      {indexers.length > 0 ? (
        <Group justify="space-between" align="center">
          <Text size="sm" c="dimmed">{indexers.length} {indexers.length === 1 ? "indexer" : "indexers"}</Text>
          <Button disabled={busy || workingIndexer !== null} onClick={openNew}>Add indexer</Button>
        </Group>
      ) : null}

      <SidePane
        opened={showForm}
        onClose={closeEditor}
        closeDisabled={busy}
        closeLabel="Close indexer editor"
        title={editing ? `Edit ${editing.name}` : "Add indexer"}
      >
        <form onChange={() => { if (testResult) clearTest(); }} aria-label={editing ? "Edit indexer" : "Add indexer"} onSubmit={(event) => void submit(event)}>
          <Stack gap="sm">
            <NativeSelect
              label="Protocol"
              value={form.protocol}
              disabled={editing?.protocol === "site"}
              onChange={(event) => setForm({ ...form, protocol: event.currentTarget.value as IndexerRecord["protocol"], baseUrl: site?.links[0] === form.baseUrl ? "" : form.baseUrl })}
              data={(["newznab", "torznab", "site"] as const).filter((value) => !editing || (value === "site") === (editing.protocol === "site")).map((value) => ({ value, label: PROTOCOL_LABELS[value] }))}
            />
            {form.protocol === "site" ? <SiteFileFields site={site} form={form} onForm={setForm} onFile={(file) => void chooseSiteFile(file)} reading={readingSite} error={siteError} /> : null}
            <TextInput label="Name" value={form.name} onChange={(event) => setForm({ ...form, name: event.currentTarget.value })} required />
            {form.protocol === "site" ? null : <>
            <TextInput ref={baseUrlInput} label="Base URL" type="url" value={form.baseUrl} onChange={(event) => setForm({ ...form, baseUrl: event.currentTarget.value })} required />
            <PasswordInput
              label="API key"
              description={editing && editing.hasApiKey ? "Leave blank to keep the saved key." : "Stored securely and never shown again."}
              placeholder={editing?.hasApiKey ? "Saved key" : undefined}
              value={form.apiKey}
              onChange={(event) => setForm({ ...form, apiKey: event.currentTarget.value })}
            />
            </>}
            <NumberInput label="Priority" min={0} allowDecimal={false} value={form.priority} onChange={(value) => setForm({ ...form, priority: Number(value) || 0 })} />
            <Switch label="Enabled" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.currentTarget.checked })} />
            <Switch label="Interactive search" checked={form.interactiveSearch} onChange={(event) => setForm({ ...form, interactiveSearch: event.currentTarget.checked })} />
            <Switch label="Automatic search" checked={form.automaticSearch} onChange={(event) => setForm({ ...form, automaticSearch: event.currentTarget.checked })} />

            <Disclosure key={`account-${editing?.id}-${openLimits}`} defaultOpen={openLimits} label="Account limits">
              <Stack gap="md">
                <AccountLimit name="Search" description="0 means no limit."
                  limit={form.maxSearchesPerWindow} seconds={form.windowSeconds}
                  onLimit={(maxSearchesPerWindow) => setForm({ ...form, maxSearchesPerWindow })} onSeconds={(windowSeconds) => setForm({ ...form, windowSeconds })} />
                <AccountLimit name="Grab" description="0 means no limit."
                  limit={form.maxGrabsPerWindow} seconds={form.grabWindowSeconds} maxSeconds={31 * 86_400}
                  onLimit={(maxGrabsPerWindow) => setForm({ ...form, maxGrabsPerWindow })} onSeconds={(grabWindowSeconds) => setForm({ ...form, grabWindowSeconds })} />
                {(["automaticPerHour", "automaticPerDay"] as const).map((key) => editing?.limits[key] ? (
                  <NumberInput key={key} label={`Automatic requests per ${key === "automaticPerHour" ? "hour" : "day"}`} description="Entered in an earlier version. 0 removes this limit."
                    min={0} max={1_000_000} allowDecimal={false} allowNegative={false} value={form[key]} onChange={(value) => setForm({ ...form, [key]: Number(value) || 0 })} />
                ) : null)}
                {timing("spacingSeconds")}
              </Stack>
            </Disclosure>

            <Disclosure key={`automatic-${editing?.id}`} label="Automatic search options">
              <Stack gap="sm">
                {form.protocol === "site" ? null : (
                  <Switch label="Check new uploads" description="Compares the newest uploads with all your titles at once, so Tantalar needs fewer searches."
                    checked={form.checkNewUploads} onChange={(event) => setForm({ ...form, checkNewUploads: event.currentTarget.checked })} />
                )}
                {timing("repeatHours")}
                {timing("recoveryMinutes")}
              </Stack>
            </Disclosure>

            <Disclosure key={`advanced-${editing?.id}`} label="Advanced settings">
              <Stack gap="sm">
                <TextInput
                  label="Documentation address"
                  description="Optional. A web page about this indexer and its limits, starting with https://. The help beside its status links to it."
                  inputMode="url"
                  maxLength={500}
                  value={form.documentationUrl}
                  onChange={(event) => setForm({ ...form, documentationUrl: event.currentTarget.value })}
                />
                <TextInput
                  label="Categories"
                  description="Comma-separated Newznab category IDs. Empty uses the media category."
                  value={form.categories}
                  onChange={(event) => setForm({ ...form, categories: event.currentTarget.value })}
                />
                <TextInput
                  label="Tags"
                  description="Comma-separated search groups."
                  value={form.tags}
                  onChange={(event) => setForm({ ...form, tags: event.currentTarget.value })}
                />
                {form.protocol === "newznab" ? (
                  <NumberInput
                    label="Retention (days)"
                    description="Ignore older releases during automatic searches. 0 disables the limit."
                    min={0}
                    allowDecimal={false}
                    value={form.retentionDays}
                    onChange={(value) => setForm({ ...form, retentionDays: Number(value) || 0 })}
                  />
                ) : null}
              </Stack>
            </Disclosure>

            <PaneFooter justify="space-between">
              {editing ? testFeedback(indexers.find(item => item.id === editing.id) ?? editing, true) : null}
              {draftFeedback()}
              <Group justify="space-between" gap="xs" w={editing ? "100%" : undefined}>
                <Button
                  variant="default"
                  loading={draftTesting || (editing !== null && workingIndexer === `test:${editing.id}`)}
                  disabled={busy || workingIndexer !== null || readingSite || (form.protocol === "site" && !site)}
                  onClick={() => void (editing && !connectionChanged ? runTest(editing, true) : runDraftTest())}
                >
                  Test connection
                </Button>
                {editing ? <Button color="red" variant="subtle" disabled={busy || workingIndexer !== null} onClick={() => setConfirmDelete(true)}>Remove</Button> : null}
              </Group>
              <Group gap="xs" justify="flex-end" ml="auto" w={editing ? "100%" : undefined}>
                <Button variant="default" disabled={busy} onClick={closeEditor}>Cancel</Button>
                <Button type="submit" loading={busy} disabled={workingIndexer !== null || readingSite || (form.protocol === "site" && !site)}>Save indexer</Button>
              </Group>
            </PaneFooter>
          </Stack>
        </form>
      </SidePane>
      {shown ? <IndexerActivityPane key={shown.id} indexer={shown} onClose={() => { clearTest(); setActivity(null); }}
        onEdit={() => openEdit(shown)} onTest={() => void runTest(shown)} testing={workingIndexer === `test:${shown.id}`}
        disabled={busy || workingIndexer !== null} feedback={testFeedback(shown)} /> : null}
      <ConfirmDialog
        opened={confirmDelete && editing !== null}
        title={`Remove ${editing?.name ?? "indexer"}?`}
        confirmLabel="Remove indexer"
        cancelLabel="Keep indexer"
        busy={busy}
        error={notice?.tone === "error" ? notice.message : undefined}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void remove()}
      >
        This removes the saved indexer and its {editing?.protocol === "site" ? "site file" : "API key"}. Downloaded media stays on disk.
      </ConfirmDialog>

      <ActionNotice message={notice?.message} title="Indexers" severity={notice?.tone} />

      {indexers.length === 0 ? <ProviderEmpty title="No indexers added" actionLabel="Add indexer" onAdd={openNew} testId="indexers-empty" /> : <DenseGrid testId="indexers-grid" ariaLabel="indexers" data={indexers} defaultView="list" rowTestId={item => `indexer-${item.id}`}
        filters={[{ id: "protocol", label: "Protocols", options: [{ value: "newznab", label: "Usenet" }, { value: "torznab", label: "Torrent" }, { value: "site", label: "Site file" }] }]}
        columns={[
          { id: "name", header: "Name", accessorKey: "name", size: 240 },
          { id: "protocol", header: "Protocol", accessorKey: "protocol", size: 170, meta: { compact: true, fold: 3 }, cell: ({ row }) => PROTOCOL_LABELS[row.original.protocol] },
          { id: "baseUrl", header: "Address", accessorKey: "baseUrl", size: 300, meta: { compact: true, fold: 2 } },
          { id: "priority", header: "Priority", accessorKey: "priority", size: 85, meta: { dataType: "number", fold: 4 } },
          ...(indexers.some((indexer) => indexer.allowance) ? [{
            id: "allowance", header: "Automatic searches", size: 330, meta: { rawCell: true, compact: true, fold: 1 },
            accessorFn: (indexer: IndexerRecord) => describeAllowance(indexer)?.text,
            cell: ({ row }: { row: { original: IndexerRecord } }) => { const state = describeAllowance(row.original); return state ? <span className="tantalar-indexer-status"><span className="tantalar-indexer-allowance" data-tone={state.tone}>{state.text}</span><IndexerHelp indexer={row.original} disabled={busy || workingIndexer !== null} onAction={(kind) => {
              if (kind === "activity") { closeEditor(); setActivity(row.original.id); }
              else openEdit(row.original, kind === "account");
            }} /></span> : null; },
          }] : []),
          ...(indexers.some((indexer) => indexer.contact !== undefined) ? [{
            id: "connection", header: "Connection", size: 230, meta: { rawCell: true, compact: true, fold: 1 },
            accessorFn: (indexer: IndexerRecord) => describeConnection(indexer)?.text,
            cell: ({ row }: { row: { original: IndexerRecord } }) => { const state = describeConnection(row.original); return state ? <span className="tantalar-indexer-allowance" data-tone={state.tone}>{state.text}</span> : null; },
          }] : []),
          { id: "actions", header: "Actions", enableHiding: false, size: 360, meta: { fold: 5 }, cell: ({ row }) => { const indexer = row.original; return (
                <Group gap="sm">
                  <Button
                    variant="default"
                    size="compact-sm" mih={wide ? undefined : 40}
                    loading={workingIndexer === `test:${indexer.id}`}
                    disabled={busy || workingIndexer !== null}
                    onClick={() => void runTest(indexer)}
                  >
                    Test
                  </Button>
                  <Button variant="default" size="compact-sm" mih={wide ? undefined : 40} disabled={busy || workingIndexer !== null} onClick={() => openEdit(indexer)}>
                    Edit
                  </Button>
                  <Button variant="default" size="compact-sm" mih={wide ? undefined : 40} aria-label={`Activity of ${indexer.name}`} onClick={() => { closeEditor(); setActivity(indexer.id); }}>
                    Activity
                  </Button>
                  <Switch
                    label="Enabled"
                    checked={indexer.enabled}
                    disabled={busy || workingIndexer !== null}
                    onChange={(event) => {
                      const enabled = event.currentTarget.checked;
                      clearTest();
                      setNotice(null);
                      setWorkingIndexer(`enabled:${indexer.id}`);
                      void api.setIndexerEnabled(indexer.id, event.currentTarget.checked)
                        .then(async () => {
                          await query.refetch();
                          setNotice({ tone: "success", message: `${indexer.name} is now ${enabled ? "enabled" : "disabled"}.` });
                        })
                        .catch((error: Error) => setNotice({ tone: "error", message: `Could not update ${indexer.name}: ${error.message}` }))
                        .finally(() => setWorkingIndexer(null));
                    }}
                  />
                  {activity === indexer.id ? null : testFeedback(indexer)}
                </Group>); } },
        ]}
      />}
    </Stack>
    </>
  );
}

const MODULES = {
  usenet: { id: "dev.tantalar.plugin.usenet-native", label: "Usenet downloader" },
  torrent: { id: "dev.tantalar.plugin.torrent-native", label: "Torrent downloader" },
  vpn: { id: "dev.tantalar.plugin.vpn-manager", label: "VPN manager" },
} as const;

/** Plugin states that change without user action; the panel polls only while one lasts. */
const TRANSIENT_PLUGIN_STATES = new Set(["registered", "starting", "restarting", "degraded"]);
const PLUGINS_HREF = "#/admin/extensions";

type ModuleNoticeCopy = {
  readonly tone: "neutral" | "warning" | "error";
  readonly title: string;
  readonly body: string;
  readonly openPlugins: boolean;
};

/** A short heading and the next step for each plugin state that is not running. */
function moduleNotice(module: keyof typeof MODULES, state: string | undefined): ModuleNoticeCopy {
  const label = MODULES[module].label;
  switch (state) {
    // Not in the plugin list: never configured, or disabled in Plugins. Only the configured set mounts it again.
    case undefined:
      return { tone: "neutral", title: `${label} is not loaded`, body: "List it under plugins in tantalar.yaml, then restart Tantalar.", openPlugins: false };
    case "registered":
    case "starting":
      return { tone: "warning", title: `${label} is starting`, body: "This page updates when it is ready.", openPlugins: false };
    case "restarting":
      return { tone: "warning", title: `${label} is restarting`, body: "This page updates when it is ready.", openPlugins: false };
    case "degraded":
      return { tone: "warning", title: `${label} missed a health check`, body: "Tantalar checks again automatically. If this notice stays, restart it in Plugins.", openPlugins: true };
    case "failed":
      return { tone: "error", title: `${label} failed`, body: "Tantalar does not restart it automatically. Restart it in Plugins.", openPlugins: true };
    default:
      return { tone: "neutral", title: `${label} is not running`, body: "Open Plugins to start it.", openPlugins: true };
  }
}

const VPN_SETTINGS_HREF = "#/admin/acquisition/vpn";
/** Plugin states in which a required VPN can be the reason the downloader does not run. */
const VPN_STOPPABLE_STATES = new Set([undefined, "failed", "stopped"]);

function vpnBlockedNotice(module: keyof typeof MODULES): ModuleNoticeCopy {
  return {
    tone: "error",
    title: `${module === "usenet" ? "Usenet" : "Torrent"} needs the VPN`,
    body: "The VPN did not connect. Tantalar stopped this downloader to keep it off the direct network. Retry restarts all protected downloaders.",
    openPlugins: false,
  };
}

/** A reconnect can complete without restoring the required tunnel or starting the downloader. */
function verifyVpnRetry(next: VpnStatus, clientIds: readonly string[], refreshed: {
  isError: boolean;
  data: Awaited<ReturnType<typeof api.plugins>> | undefined;
}) {
  for (const id of clientIds) {
    const label = id === MODULES.usenet.id ? MODULES.usenet.label : MODULES.torrent.label;
    const state = downloadVpnState(next, id);
    if (state === "blocked") throw new Error("The VPN is still down. Check the WireGuard file and the server network settings.");
    if (state !== "connected") throw new Error(`Could not confirm VPN protection. Check the VPN switch for the ${label}.`);
    if (refreshed.isError) throw new Error(`The VPN connected. Could not check the ${label}. Check again.`);
    const plugin = refreshed.data?.plugins.find(item => item.manifest.id === id);
    if (plugin?.state === "healthy" || plugin?.state === "running") continue;
    if (plugin && TRANSIENT_PLUGIN_STATES.has(plugin.state)) throw new Error(`The VPN connected. The ${label} is not ready yet. Check again.`);
    throw new Error(`The VPN connected, but the ${label} did not start. Open Plugins to check it.`);
  }
}

function ModuleNotice({ copy, checking, checkDisabled, refreshFailed, onCheck, detail, actions }: {
  readonly copy: ModuleNoticeCopy;
  readonly checking: boolean;
  readonly checkDisabled?: boolean;
  readonly refreshFailed: boolean;
  readonly onCheck: () => void;
  readonly detail?: ReactNode;
  readonly actions?: ReactNode;
}) {
  return (
    <section className="tantalar-module-notice" data-tone={copy.tone} role={copy.tone === "error" ? "alert" : "status"} aria-labelledby="module-notice-title">
      <div className="tantalar-module-notice__copy">
        <h2 id="module-notice-title" className="tantalar-module-notice__title">{copy.title}</h2>
        <p className="tantalar-module-notice__body">{copy.body}</p>
        {refreshFailed ? <p className="tantalar-module-notice__body">Could not check the plugin state. This is the last known state.</p> : null}
        {detail}
      </div>
      <Group gap="xs" wrap="wrap" className="tantalar-module-notice__actions">
        {actions}
        <Button variant="default" size="compact-sm" loading={checking} disabled={checkDisabled} onClick={onCheck}>Check again</Button>
        {copy.openPlugins ? <Button component="a" href={PLUGINS_HREF} variant="subtle" size="compact-sm">Open Plugins</Button> : null}
      </Group>
    </section>
  );
}

/** Ends a server message as a sentence, so more text can follow it. */
function sentence(text: string) {
  const trimmed = text.trim() || "No reason was given.";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Where the password of a news server comes from, for its list column and filter. */
const passwordState = (server: UsenetServerConfig) =>
  !server.hasPassword ? "Missing" : server.passwordSource === "environment" ? "Environment variable" : "Saved";

function UsenetSettingsPanel({ degraded = false }: { readonly degraded?: boolean }) {
  const query = useQuery({ queryKey: ["admin", "usenet-configuration"], queryFn: api.usenetConfiguration, retry: false });
  const wide = useMediaQuery("(min-width: 48em)", false, { getInitialValueInEffect: false });
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("Primary");
  const [host, setHost] = useState("");
  const [port, setPort] = useState(563);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [useEnv, setUseEnv] = useState(false);
  const [passwordEnv, setPasswordEnv] = useState("");
  const [removePassword, setRemovePassword] = useState(false);
  const [connections, setConnections] = useState(4);
  const [priority, setPriority] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [message, setMessage, messageSeverity, messageRevision] = useActionFeedback();
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  // The result of the last test or save, shown in the editor beside its buttons.
  const [paneResult, setPaneResult] = useState<PaneResult | null>(null);
  // The test of a saved server, shown in its row. A refresh that changes the server gives it a new record, so the old result hides.
  const [rowTest, setRowTest] = useState<{ readonly server: UsenetServerConfig; readonly result: PaneResult } | null>(null);
  // Each test or save takes a number. A reply for an older number is ignored,
  // so a field change, a close or a reopen never shows a stale result.
  const attempt = useRef(0);
  // When a missed health check clears, load the list again if the last request failed.
  const wasDegraded = useRef(degraded);
  const { isError: loadFailed, refetch } = query;
  useEffect(() => {
    const recovered = wasDegraded.current && !degraded;
    wasDegraded.current = degraded;
    if (recovered && loadFailed) void refetch();
  }, [degraded, loadFailed, refetch]);

  if (query.isPending) return <LoadState label="Loading Usenet configuration…" />;
  // Without a good list there is nothing to edit, so never show an empty list here.
  if (query.data === undefined) return <ErrorState message={(query.error as Error).message} retry={() => void query.refetch()} />;
  // A failed refresh keeps the last good list read-only, so a save cannot overwrite newer servers.
  const stale = query.isError;
  const current = query.data.servers;
  const withoutSecret = (item: UsenetServerConfig): UsenetServerWrite => ({
    id: item.id,
    name: item.name,
    host: item.host,
    port: item.port,
    tls: item.tls,
    username: item.username,
    priority: item.priority,
    connections: item.connections,
  });
  const openEditor = (item?: UsenetServerConfig) => {
    setEditingId(item?.id ?? null);
    setName(item?.name ?? "Primary");
    setHost(item?.host ?? "");
    setPort(item?.port ?? 563);
    setUsername(item?.username ?? "");
    setConnections(item?.connections ?? 4);
    setPriority(item?.priority ?? current.length);
    setPassword("");
    setConfirmPassword("");
    setUseEnv(item?.passwordSource === "environment");
    setPasswordEnv("");
    setRemovePassword(false);
    setMessage(null);
    resetResult();
    setShowForm(true);
  };
  const server = (): UsenetServerWrite => {
    const baseId = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";
    const taken = (candidate: string) => current.some((item) => item.id === candidate);
    // A removal can leave a later number in use, so count up to a free one.
    let next = current.length + 1;
    while (taken(`${baseId}-${next}`)) next += 1;
    const id = editingId ?? (taken(baseId) ? `${baseId}-${next}` : baseId);
    return {
      id,
      name: name.trim(),
      host: host.trim(),
      port,
      tls: "implicit",
      username: username.trim(),
      priority,
      connections,
      ...(useEnv && passwordEnv.trim() ? { passwordEnv: passwordEnv.trim() } : {}),
      ...(!useEnv && password ? { password, confirmPassword } : {}),
      ...(removePassword ? { removePassword: true } : {}),
    };
  };
  /** Sends one test. `done` gets the result, except when a later change made it stale. */
  const sendTest = (next: UsenetServerWrite, connected: string, done: (result: PaneResult) => void) => {
    const token = ++attempt.current;
    void api.testUsenetServer(next)
      .then((result): PaneResult => {
        // Only an explicit ok:true is a success. ok:false, or a reply without it, is a failure.
        const reply = (result ?? {}) as { ok?: unknown };
        if (reply.ok !== true) throw reply.ok === false ? reply : new Error("unexpected reply");
        return { tone: "success", text: connected };
      })
      .catch((error: unknown): PaneResult => ({ tone: "error", text: usenetTestFailure(error) }))
      .then((result) => { if (token === attempt.current) done(result); });
  };
  const testSaved = (item: UsenetServerConfig) => {
    const target = `${item.host}:${item.port}`;
    setMessage(null);
    setRowTest({ server: item, result: { tone: "pending", text: `Testing connection to ${target}…` } });
    sendTest(withoutSecret(item), `Connected to ${target}.`, (result) => setRowTest({ server: item, result }));
  };
  const test = (form: HTMLFormElement | null) => {
    if (form && !form.reportValidity()) {
      setPaneResult({ tone: "error", text: "Complete the required fields, then test again." });
      return;
    }
    const next = server();
    const target = `${next.host || "the server"}:${next.port}`;
    setTesting(true);
    setPaneResult({ tone: "pending", text: `Testing connection to ${target}…` });
    sendTest(next, `Connected to ${target}. Save the server to use it.`, (result) => {
      setPaneResult(result);
      setTesting(false);
    });
  };
  const save = () => {
    const token = ++attempt.current;
    const next = server();
    const saved = current.map(withoutSecret);
    const servers = editingId
      ? saved.map((item) => item.id === editingId ? next : item)
      : [...saved, next];
    setBusy(true);
    setTesting(false);
    setMessage(null);
    setPaneResult({ tone: "pending", text: "Saving server…" });
    void api.configureUsenet(servers)
      .then(() => {
        // The page keeps the success after the editor closes.
        setMessage("Usenet server saved.");
        void query.refetch();
        if (token !== attempt.current) return;
        resetResult();
        setShowForm(false);
        setEditingId(null);
      })
      .catch((error: Error) => {
        // Keep the editor open with the draft, and say why here, not on the page.
        if (token === attempt.current) setPaneResult({ tone: "error", text: `Could not save the server: ${sentence(error.message)} Your changes are still here.` });
      })
      .finally(() => setBusy(false));
  };
  /** Forget any test or save result, and ignore replies still on the way. */
  function resetResult() {
    attempt.current += 1;
    setTesting(false);
    setPaneResult(null);
    setRowTest(null);
  }
  /** A field change makes the last test or save result stale. */
  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    if (!busy) resetResult();
  };
  const remove = (id: string) => {
    setBusy(true);
    setMessage(null);
    void api.configureUsenet(current.filter((item) => item.id !== id).map(withoutSecret))
      .then(() => {
        setMessage("Usenet server removed.");
        setConfirmRemove(null);
        resetResult();
        setShowForm(false);
        setEditingId(null);
        void query.refetch();
      })
      .catch((error: Error) => setMessage(error.message, "error"))
      .finally(() => setBusy(false));
  };

  // Hidden password fields must not block an environment variable.
  const mismatch = Boolean(!useEnv && password && password !== confirmPassword);
  const editingServer = current.find((item) => item.id === editingId);
  const closeEditor = () => { if (!busy) { resetResult(); setShowForm(false); setEditingId(null); } };
  const limitations = query.data.limitations;
  const roots = query.data.downloadRoots;

  return (
    <Stack gap="md" data-testid="usenet-settings">
      <Stack component="section" gap="md" aria-label="News servers">
        <Group justify="space-between" align="center">
          <Group gap="md">
            {current.length > 0 ? <Text size="sm" c="dimmed">{plural(current.length, "news server")}</Text> : null}
            <StatusIndicator tone={query.data.ready ? "success" : "warning"}>
              {query.data.ready ? "Ready" : "Needs setup"}
            </StatusIndicator>
          </Group>
          {current.length > 0 ? <Button disabled={busy || stale} onClick={() => openEditor()}>Add server</Button> : null}
        </Group>
        {stale ? (
          <div className="tantalar-usenet-stale" role="status">
            <Text size="sm">Could not refresh the server list. Editing is paused until it loads.</Text>
            <Button variant="default" size="compact-sm" loading={query.isFetching} onClick={() => void query.refetch()}>Retry</Button>
          </div>
        ) : null}
        {roots.length === 0 ? (
          <Text role="alert" size="sm">No download root is configured. Add a download root to the Usenet host configuration, then restart Tantalar.</Text>
        ) : null}
        {current.length === 0 ? (
          <ProviderEmpty title="No news servers added" actionLabel="Add server" disabled={busy || stale} onAdd={() => openEditor()} testId="usenet-servers-empty" />
        ) : (
          // The server sends the list in the order that downloads use. Search and sort change only this view.
          <DenseGrid testId="usenet-servers-grid" ariaLabel="news servers" data={current} defaultView="list" rowKey={(item) => item.id} rowTestId={(item) => `usenet-server-${item.id}`}
            rowDetail={(item) => rowTest?.server === item ? <PaneResultLine result={rowTest.result} /> : null}
            filters={[{ id: "password", label: "Password", options: ["Saved", "Environment variable", "Missing"].map((value) => ({ value, label: value })) }]}
            columns={[
              { id: "name", header: "Name", accessorKey: "name", size: 240 },
              { id: "address", header: "Address", accessorFn: (item) => `${item.host}:${item.port}`, size: 300, meta: { compact: true, fold: 1 } },
              { id: "connections", header: "Connections", accessorKey: "connections", size: 120, meta: { dataType: "number", fold: 3 } },
              { id: "priority", header: "Priority", accessorKey: "priority", size: 85, meta: { dataType: "number", fold: 4 } },
              { id: "password", header: "Password", accessorFn: passwordState, size: 180, meta: { fold: 2 } },
              { id: "actions", header: "Actions", enableHiding: false, size: 180, meta: { fold: 5 }, cell: ({ row }) => {
                const item = row.original;
                const testingRow = rowTest?.result.tone === "pending";
                return (
                  <Group gap="sm">
                    <Button variant="default" size="compact-sm" mih={wide ? undefined : 40} aria-label={`Test ${item.name}`} loading={testingRow && rowTest.server === item}
                      disabled={busy || stale || showForm || testingRow} onClick={() => testSaved(item)}>Test</Button>
                    <Button variant="default" size="compact-sm" mih={wide ? undefined : 40} aria-label={`Edit ${item.name}`} disabled={busy || stale} onClick={() => openEditor(item)}>Edit</Button>
                  </Group>
                );
              } },
            ]}
          />
        )}
      </Stack>

      <section className="tantalar-settings-panel tantalar-usenet-downloader" aria-labelledby="usenet-downloader-heading">
        <div className="tantalar-settings-panel__head">
          <h2 id="usenet-downloader-heading">Downloader</h2>
          <StatusIndicator tone={degraded ? "warning" : "success"}>{degraded ? "Health check missed" : "Running"}</StatusIndicator>
        </div>
        <dl className="tantalar-settings-rows">
          <div className="tantalar-settings-row">
            <dt>Connection</dt>
            <dd>Implicit TLS only. STARTTLS is not supported.</dd>
          </div>
          <div className="tantalar-settings-row">
            <dt>Repair</dt>
            <dd>{limitations?.par2 ? "Available" : <>Not available<p className="tantalar-settings-help">Install par2cmdline on the server to repair damaged downloads.</p></>}</dd>
          </div>
          <div className="tantalar-settings-row">
            <dt>Archive extraction</dt>
            <dd>{limitations?.archives ? "Available" : <>Not available<p className="tantalar-settings-help">Install 7-Zip on the server to unpack archived downloads.</p></>}</dd>
          </div>
          <div className="tantalar-settings-row">
            <dt>Download root</dt>
            <dd className={roots.length ? "tantalar-settings-mono" : undefined}>{roots.length ? roots.join(", ") : "Not set"}</dd>
          </div>
        </dl>
      </section>

      <ActionNotice message={message} title="Usenet server" severity={messageSeverity} revision={messageRevision} />

      <ConfirmDialog
        opened={confirmRemove !== null}
        title={`Remove ${current.find((item) => item.id === confirmRemove)?.name ?? "server"}?`}
        confirmLabel="Remove server"
        busy={busy}
        confirmDisabled={stale}
        error={messageSeverity === "error" ? message : undefined}
        onCancel={() => setConfirmRemove(null)}
        onConfirm={() => { if (confirmRemove) remove(confirmRemove); }}
      >
        This removes the saved server settings and password. Downloaded files stay on disk.
      </ConfirmDialog>

      <SidePane
        opened={showForm}
        onClose={closeEditor}
        closeDisabled={busy}
        closeLabel="Close news server editor"
        title={editingServer ? `Edit ${editingServer.name}` : "Add news server"}
      >
        <form aria-label={editingServer ? "Edit news server" : "Add news server"} onSubmit={(event) => { event.preventDefault(); save(); }}>
          <Stack gap="sm">
            {/* A save in progress locks the draft, so its reply always matches what is on screen. */}
            <fieldset className="tantalar-pane-fieldset" disabled={busy}>
              <Stack gap="sm">
                <TextInput id="usenet-server-name" label="Name" value={name} onChange={(event) => edit(setName)(event.currentTarget.value)} required />
                <TextInput id="usenet-server-host" label="Host" placeholder="news.example.com" value={host} onChange={(event) => edit(setHost)(event.currentTarget.value)} required />
                <NumberInput id="usenet-server-port" label="TLS port" description="Usually 563." min={1} max={65535} value={port} onChange={(value) => edit(setPort)(Number(value) || 563)} />
                <TextInput id="usenet-server-username" label="Username" value={username} onChange={(event) => edit(setUsername)(event.currentTarget.value)} required />
                {!useEnv ? (
                  <>
                    <PasswordInput id="usenet-server-password" label="Password" description="Saved on the server. It never returns to the browser." placeholder={editingId ? "Leave blank to keep saved password" : undefined} value={password} onChange={(event) => edit(setPassword)(event.currentTarget.value)} required={!editingId} />
                    <PasswordInput id="usenet-server-password-confirm" label="Confirm password" value={confirmPassword} onChange={(event) => edit(setConfirmPassword)(event.currentTarget.value)} required={Boolean(password)} error={password && confirmPassword && password !== confirmPassword ? "Passwords do not match." : undefined} />
                  </>
                ) : null}
                <NumberInput id="usenet-server-connections" label="Connections" description="Use your provider's limit or less." min={1} max={32} value={connections} onChange={(value) => edit(setConnections)(Number(value) || 1)} />
                <Disclosure label="Advanced settings">
                  <Stack gap="sm">
                    <Switch label="Read the password from an environment variable" checked={useEnv} onChange={(event) => edit(setUseEnv)(event.currentTarget.checked)} />
                    {useEnv ? <TextInput id="usenet-server-secret" label="Environment variable" placeholder={editingId ? "Leave blank to keep current reference" : "TANTALAR_SECRET_USENET_PASSWORD1"} value={passwordEnv} onChange={(event) => edit(setPasswordEnv)(event.currentTarget.value)} required={!editingId} /> : null}
                    <NumberInput label="Priority" description="Lower numbers are tried first." min={0} allowDecimal={false} value={priority} onChange={(value) => edit(setPriority)(Number(value) || 0)} />
                    {editingId ? <Switch label="Remove saved password" checked={removePassword} onChange={(event) => edit(setRemovePassword)(event.currentTarget.checked)} /> : null}
                  </Stack>
                </Disclosure>
              </Stack>
            </fieldset>
            <PaneFooter justify="space-between">
              <PaneResultLine result={paneResult} />
              {stale ? (
                <div className="tantalar-pane-result" role="status">
                  <span>Test and save are off until the server list loads. Your changes are still here.</span>
                  <Button variant="default" size="compact-sm" loading={query.isFetching} onClick={() => void query.refetch()}>Load again</Button>
                </div>
              ) : null}
              <Group gap="xs" justify="space-between" w={editingId ? "100%" : undefined}>
                <Button variant="default" loading={testing} disabled={busy || mismatch || stale} onClick={(event) => test(event.currentTarget.form)}>Test connection</Button>
                {editingId ? <Button color="red" variant="subtle" disabled={busy || stale} onClick={() => setConfirmRemove(editingId)}>Remove</Button> : null}
              </Group>
              <Group gap="xs" justify="flex-end" flex="1 0 auto">
                <Button variant="default" disabled={busy} onClick={closeEditor}>Cancel</Button>
                <Button type="submit" loading={busy} disabled={mismatch || stale}>Save server</Button>
              </Group>
            </PaneFooter>
          </Stack>
        </form>
      </SidePane>
    </Stack>
  );
}

const VPN_CLIENTS = [
  { id: "dev.tantalar.plugin.torrent-native", name: "Native Torrent" },
  { id: "dev.tantalar.plugin.usenet-native", name: "Native Usenet" },
] as const;
const vpnClientName = (clientId: string) => VPN_CLIENTS.find(client => client.id === clientId)?.name ?? clientId;
const VPN_REQUIREMENTS: Readonly<Record<string, string>> = {
  "linux-host": "Linux runtime",
  wg: "wireguard-tools (wg)",
  ip: "iproute2 (ip)",
  nft: "nftables (nft)",
  setpriv: "util-linux (setpriv)",
  "/dev/net/tun": "Tunnel device (/dev/net/tun)",
  CAP_NET_ADMIN: "Network permission (NET_ADMIN)",
  CAP_SYS_ADMIN: "Namespace permission (SYS_ADMIN)",
};
// Each part keeps a flag with its value, so the command wraps only between parts.
const VPN_COMPOSE_PARTS = ["docker compose", "-f compose.yml", "-f compose.vpn.yml", "up -d"];
const VPN_COMPOSE_COMMAND = VPN_COMPOSE_PARTS.join(" ");

/** Reads a provider file in the browser only to catch the wrong file type early. The server validates the profile. */
async function readWireGuardFile(file: File) {
  if (file.size > 65_536) throw new Error("Choose a WireGuard file smaller than 64 KiB.");
  const text = await file.text();
  if (!/^\s*\[Interface\]/im.test(text)) {
    throw new Error(/\.ovpn$/i.test(file.name) || /^\s*remote\s/m.test(text)
      ? "This is an OpenVPN file. Download a WireGuard file from your VPN provider."
      : "This is not a WireGuard file. Choose the .conf file from your VPN provider.");
  }
  return text;
}

function downloadDockerSettings() {
  const url = URL.createObjectURL(new Blob([vpnCompose], { type: "application/yaml" }));
  const link = document.createElement("a");
  link.href = url; link.download = "compose.vpn.yml"; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function VpnHostSetup({ missing }: { readonly missing: readonly string[] }) {
  const [runtime, setRuntime] = useState<"docker" | "linux">("docker");
  return (
    <Stack gap="md" className="tantalar-vpn__setup">
      {missing.length > 0 ? (
        <div>
          <Text size="sm" fw={600}>Missing on the server</Text>
          <ul className="tantalar-vpn__missing">
            {missing.map(item => <li key={item}>{VPN_REQUIREMENTS[item] ?? item}</li>)}
          </ul>
        </div>
      ) : null}
      <SegmentedSwitch
        aria-label="Installation type"
        w="fit-content"
        value={runtime}
        onChange={value => setRuntime(value as "docker" | "linux")}
        data={[{ value: "docker", label: "Docker Compose" }, { value: "linux", label: "Linux service" }]}
      />
      {runtime === "docker" ? (
        <ol className="tantalar-vpn__steps">
          <li>
            <Text size="sm">Save the VPN override in the folder that holds your Tantalar Compose file.</Text>
            <Button variant="default" size="xs" mt="xs" onClick={downloadDockerSettings}>Download compose.vpn.yml</Button>
          </li>
          <li>
            <Text size="sm">Run this command in that folder. If your Compose file has another name, use that name instead of <code>compose.yml</code>. Keep the other files that you use.</Text>
            <div className="tantalar-vpn__command">
              <code>{VPN_COMPOSE_PARTS.map((part, index) => <span key={part}>{index > 0 ? " " : null}<span className="tantalar-vpn__nowrap">{part}</span></span>)}</code>
              <CopyButton value={VPN_COMPOSE_COMMAND}>
                {({ copied, copy }) => <Button variant="subtle" size="compact-xs" onClick={copy}>{copied ? "Copied" : "Copy"}</Button>}
              </CopyButton>
            </div>
          </li>
        </ol>
      ) : (
        <ol className="tantalar-vpn__steps">
          <li><Text size="sm">Install wireguard-tools, iproute2, nftables and util-linux.</Text></li>
          <li><Text size="sm">Give the Tantalar service NET_ADMIN and SYS_ADMIN, and write access to /etc/netns.</Text></li>
        </ol>
      )}
      <Text size="sm" c="dimmed" className="tantalar-vpn__lead">Only the Tantalar server gets these permissions. Download processes run without them. Tantalar cannot grant them to itself.</Text>
    </Stack>
  );
}

function VpnStatusPanel() {
  const query = useQuery({ queryKey: ["admin", "vpn-status"], queryFn: api.vpnStatus, retry: false, refetchInterval: 5_000 });
  const plugins = useQuery({ queryKey: ["admin", "plugins"], queryFn: api.plugins, retry: false });
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [directClient, setDirectClient] = useState<string | null>(null);
  const [pending, setPending] = useState<{ clientId: string; on: boolean } | null>(null);
  const [message, setMessage, messageSeverity, messageRevision] = useActionFeedback();
  if (query.isPending || plugins.isPending) return <LoadState label="Checking VPN…" />;
  if (query.isError) return <ErrorState message={(query.error as Error).message} retry={() => void query.refetch()} />;
  const status = query.data;
  const clients = status.clients ?? VPN_CLIENTS.map(client => {
    const binding = status.bindings.find(item => item.clientId === client.id);
    return { clientId: client.id, profileId: binding?.profileId ?? null, health: null, allowDispatch: !binding?.blocked };
  });
  const protectedClients = clients.filter(client => client.profileId);
  // A module that an administrator disabled is listed, but it has no process to protect.
  const disabled = new Set((plugins.data?.plugins ?? []).filter(plugin => plugin.state === "disabled").map(plugin => plugin.manifest.id));
  const mounted = new Set((plugins.data?.plugins ?? []).map(plugin => plugin.manifest.id).filter(id => !disabled.has(id)));
  const available = VPN_CLIENTS.filter(client => mounted.has(client.id)).map(client => client.id);
  const chosen = selected?.filter(id => mounted.has(id)) ?? available;
  // Every client can be off while the last active profile stays saved for the next switch-on.
  const savedProfile = status.profiles.at(-1);
  const savedProfileKey = protectedClients[0]?.profileId ?? savedProfile?.profileId;
  const unsupportedHost = status.host.platform !== "linux";
  const isBlocked = (client: { clientId: string; allowDispatch: boolean }) => !client.allowDispatch && !disabled.has(client.clientId);
  const blocked = protectedClients.some(isBlocked);
  const working = busy || Boolean(status.busy);

  const run = async (action: () => Promise<unknown>, success: string, target?: { clientId: string; on: boolean }) => {
    setBusy(true);
    setPending(target ?? null);
    setMessage(null);
    try { await action(); setMessage(success); setDirectClient(null); }
    catch (error) { setMessage((error as Error).message, "error"); }
    finally { await query.refetch(); setPending(null); setBusy(false); }
  };
  const connect = (clientIds: readonly string[]) => run(async () => {
    if (!file) throw new Error("Choose a WireGuard file.");
    await api.configureVpn(clientIds, await readWireGuardFile(file));
    setFile(null);
    setReplacing(false);
  }, "Connected. Downloads start only after the tunnel and DNS checks pass.");
  // The server can return with the tunnel still down, or with a protected client that did not start.
  const retryConnection = async () => {
    const next = await api.reconnectVpn(protectedClients.find(isBlocked)!.clientId);
    verifyVpnRetry(next, protectedClients.map(client => client.clientId).filter(id => !disabled.has(id)), await plugins.refetch());
  };
  const replaceTargets = protectedClients.length ? protectedClients.map(client => client.clientId) : chosen;
  const checkHost = () => run(() => api.vpnPreflight(), "Host checked.");

  // Saved protection always shows, so a blocked client can still be managed on a host that lost its setup.
  const phase = protectedClients.length > 0 ? "manage"
    : unsupportedHost ? "unsupported"
      : !status.lifecycleControlReady ? "build"
        : !status.enforcementReady ? "prepare"
          : savedProfile ? "manage" : "connect";
  const canPrepareHost = !unsupportedHost && status.lifecycleControlReady;
  const heading = {
    unsupported: "VPN needs a Linux server",
    build: "VPN is not available in this build",
    prepare: "Prepare the server",
    connect: "Connect your VPN",
    manage: "Download protection",
  }[phase];
  const state = phase === "unsupported" || phase === "build" ? { label: "Unavailable", tone: "neutral" }
    : phase === "prepare" ? { label: "Host setup required", tone: "warning" }
      : phase === "connect" ? { label: "Ready to connect", tone: "neutral" }
        : working ? { label: "Applying", tone: "neutral" }
          : blocked ? { label: "Blocked", tone: "error" }
            : protectedClients.length === 0 ? { label: "Off", tone: "neutral" }
            : available.some(id => !protectedClients.some(client => client.clientId === id)) ? { label: "Partly protected", tone: "neutral" }
              : { label: "Protected", tone: "success" };

  const clientSelection = (
    <Checkbox.Group label="Protect" value={chosen} onChange={setSelected}>
      <Group gap="lg" mt="xs">
        {VPN_CLIENTS.map(client => (
          <Checkbox
            key={client.id}
            value={client.id}
            label={client.name}
            disabled={!mounted.has(client.id)}
            description={mounted.has(client.id) ? undefined : "Not enabled"}
          />
        ))}
      </Group>
    </Checkbox.Group>
  );
  const fileInput = (
    <FileInput
      label="WireGuard file"
      description="The .conf file from your VPN provider"
      placeholder="Choose file"
      accept=".conf,text/plain"
      value={file}
      onChange={setFile}
      clearable
      maw={420}
    />
  );

  return (
    <Paper withBorder p="md" radius="md" className="tantalar-vpn" aria-labelledby="tantalar-vpn-heading">
      <Group justify="space-between" align="center" wrap="wrap" gap="xs">
        <Title order={4} id="tantalar-vpn-heading">{heading}</Title>
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="tantalar-metadata-tag tantalar-status-pill"
          data-tone={state.tone}
        >
          {state.label}
        </span>
      </Group>

      {phase === "unsupported" ? (
        <Text size="sm" mt="xs" className="tantalar-vpn__lead">Run Tantalar in a Linux container or VM to protect downloads. Native macOS and Windows hosts are not supported.</Text>
      ) : null}
      {phase === "build" ? (
        <Text size="sm" mt="xs" className="tantalar-vpn__lead">This server build cannot route downloads through a VPN or block them when the tunnel fails. Installing packages alone will not enable VPN protection. Update Tantalar, then check again.</Text>
      ) : null}
      {phase === "prepare" ? (
        <>
          <Text size="sm" mt="xs" mb="md" className="tantalar-vpn__lead">The server needs WireGuard tools and network permissions. Apply them on the host, restart Tantalar, then check again.</Text>
          <VpnHostSetup missing={status.host.missing} />
          <Button mt="md" loading={busy} onClick={() => void checkHost()}>Check again</Button>
        </>
      ) : null}

      {phase === "connect" ? (
        available.length === 0 ? (
          <Text size="sm" mt="xs" className="tantalar-vpn__lead">Enable Native Torrent or Native Usenet in Plugins first. The VPN protects only these built-in download clients.</Text>
        ) : (
          <Stack gap="md" mt="xs">
            <Text size="sm" className="tantalar-vpn__lead">Choose your WireGuard file, then connect. Streaming, metadata and this page keep the normal network.</Text>
            {fileInput}
            <VpnFilePreview file={file} />
            {clientSelection}
            <div>
              <Button loading={busy} disabled={!file || chosen.length === 0 || status.busy} onClick={() => void connect(chosen)}>Connect</Button>
              <Text size="xs" c="dimmed" mt="xs" className="tantalar-vpn__lead">If the tunnel fails, protected downloads stop. They never use the direct network. Protected clients cannot reach LAN addresses.</Text>
            </div>
          </Stack>
        )
      ) : null}

      {phase === "manage" ? (
        <Stack gap="md" mt="xs">
          {!status.enforcementReady ? (
            <Alert color="red" variant="light" title={canPrepareHost ? "The server lost its VPN setup" : "This server cannot run the VPN"}>
              Protected downloads are stopped. {canPrepareHost ? "Restore the host setup below, then retry." : "Move Tantalar to a Linux server, or use a direct connection."}
            </Alert>
          ) : null}
          {savedProfileKey ? <VpnSavedProfilePreview key={savedProfileKey} profileKey={savedProfileKey} /> : null}
          <ul className="tantalar-vpn__clients">
            {clients.map(client => {
              const name = vpnClientName(client.clientId);
              const isProtected = Boolean(client.profileId);
              const enabled = mounted.has(client.clientId);
              const target = pending?.clientId === client.clientId ? pending : null;
              const confirming = directClient === client.clientId;
              const detailId = `tantalar-vpn-${client.clientId}-detail`;
              const detail = target ? (target.on ? "Connecting to the VPN…" : "Switching to the direct network…")
                : status.busy ? "Applying changes…"
                  : !isProtected ? (enabled ? "Off. Uses the server's direct network" : "Not enabled")
                    : disabled.has(client.clientId) ? "Not enabled"
                    : client.allowDispatch ? "Downloads go through the VPN"
                      : "Tunnel is down. Downloads are stopped";
              const toggle = () => {
                if (isProtected) setDirectClient(confirming ? null : client.clientId);
                else void run(() => api.protectVpnClient(client.clientId), `${name} now uses the VPN.`, { clientId: client.clientId, on: true });
              };
              return (
                <li key={client.clientId} className="tantalar-vpn__client" role="region" aria-label={`${name} connection`} aria-busy={target ? true : undefined}>
                  <Group justify="space-between" wrap="nowrap" gap="md" align="center">
                    <div className="tantalar-vpn__client-text">
                      <Text size="sm" fw={600}>{name}</Text>
                      <Text id={detailId} size="xs" c={isProtected && isBlocked(client) && !target && !status.busy ? "var(--tantalar-color-danger, #e5484d)" : "dimmed"}>{detail}</Text>
                    </div>
                    <Switch
                      aria-label={`${name} VPN`}
                      id={detailId + "-switch"}
                      aria-describedby={detailId}
                      aria-controls={confirming ? detailId + "-confirm" : undefined}
                      label="VPN"
                      labelPosition="left"
                      checked={target ? target.on : isProtected}
                      disabled={working || (!isProtected && (!enabled || !status.enforcementReady))}
                      onChange={toggle}
                    />
                  </Group>
                  {confirming ? (
                    <div className="tantalar-vpn__confirm" id={detailId + "-confirm"} role="group" aria-label={`Confirm direct connection for ${name}`}>
                      <Text size="sm" id={detailId + "-warning"}>{name} restarts without the VPN. Peers and servers can see this server's IP address.</Text>
                      <Group gap="sm" mt="sm">
                        <Button color="red" size="xs" loading={busy} onClick={() => void run(() => api.disconnectVpn(client.clientId), `${name} now uses the direct network.`, { clientId: client.clientId, on: false })}>Confirm direct connection</Button>
                        <Button variant="default" size="xs" autoFocus aria-describedby={detailId + "-warning"} disabled={busy}
                          onClick={() => { setDirectClient(null); document.getElementById(detailId + "-switch")?.focus(); }}>Cancel</Button>
                      </Group>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {blocked ? <Text size="sm" c="dimmed">Retry restarts all protected downloaders with the saved VPN profile.</Text> : null}
          <Group gap="sm">
            {blocked ? (
              <Button loading={busy} disabled={Boolean(status.busy)} onClick={() => void run(retryConnection, "Connection restarted. Protected downloads can start.")}>Retry connection</Button>
            ) : null}
            <Button variant="default" disabled={working} aria-expanded={replacing} onClick={() => { setReplacing(!replacing); setFile(null); }}>
              {replacing ? "Cancel" : "Replace WireGuard file"}
            </Button>
          </Group>
          {replacing ? (
            <Stack gap="sm" className="tantalar-vpn__replace">
              {fileInput}
              <VpnFilePreview file={file} />
              {!protectedClients.length && available.length ? clientSelection : null}
              <Text size="xs" c="dimmed">{protectedClients.length ? "Protected clients restart with the new file." : available.length ? "Choose which clients will use the new file." : "Enable Native Torrent or Native Usenet in Plugins first."} Failed downloads stay stopped. Check them in Downloads.</Text>
              <Button w="fit-content" loading={busy} disabled={!file || status.busy || replaceTargets.length === 0} onClick={() => void connect(replaceTargets)}>Connect</Button>
            </Stack>
          ) : null}
          {!status.enforcementReady && canPrepareHost ? <VpnHostSetup missing={status.host.missing} /> : null}
          {blocked && status.enforcementReady ? (
            <Disclosure label="Fix for Docker restarts">
              <Text size="sm">If an old VPN network file blocks startup, update your Compose VPN override. Keep your existing base file and custom settings. Recreate the Tantalar container, then retry the VPN.</Text>
              <Button variant="default" size="xs" mt="xs" onClick={downloadDockerSettings}>Download compose.vpn.yml</Button>
            </Disclosure>
          ) : null}
        </Stack>
      ) : null}

      <ActionNotice message={message} title="VPN" severity={messageSeverity} revision={messageRevision} />

      <Disclosure label="Advanced" className="tantalar-vpn__advanced">
        <Stack gap="sm">
          <dl className="tantalar-vpn__facts">
            <div><dt>Runtime</dt><dd>{status.host.platform}</dd></div>
            <div><dt>Network controller</dt><dd>{status.lifecycleControlReady ? "Available" : "Unavailable"}</dd></div>
            <div><dt>Host requirements</dt><dd>{status.host.missing.length === 0 ? "All present" : status.host.missing.map(item => VPN_REQUIREMENTS[item] ?? item).join(", ")}</dd></div>
            <div><dt>Last check</dt><dd>{new Date(status.checkedAt).toLocaleString()}</dd></div>
          </dl>
          <Text size="xs" c="dimmed">Supported: one WireGuard peer with a full tunnel (AllowedIPs 0.0.0.0/0) and the provider's DNS IP. OpenVPN is not supported.</Text>
          <Button variant="default" size="xs" w="fit-content" loading={busy} onClick={() => void checkHost()}>Check host again</Button>
        </Stack>
      </Disclosure>
    </Paper>
  );
}

function TorrentStatusPanel() {
  const query = useQuery({ queryKey: ["admin", "torrent-status"], queryFn: api.torrentStatus, retry: false });
  const [showRoot, setShowRoot] = useState(false);
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage, messageSeverity, messageRevision] = useActionFeedback();
  if (query.isPending) return <LoadState label="Checking Torrent engine…" />;
  if (query.isError) return <ErrorState message={(query.error as Error).message} retry={() => void query.refetch()} />;
  const status = query.data;
  const internetEnabled = status.internetDownloadsEnabled
    ?? (status.trackerMode ? status.trackerMode === "public" : status.publicDiscoveryEnabled);
  const vpnProtected = status.vpn?.protected === true;
  const vpnBlocked = vpnProtected && status.vpn?.allowDispatch === false;
  const rootsConfigured = typeof status.downloadRootsConfigured === "number"
    ? status.downloadRootsConfigured > 0
    : Boolean(status.downloadRootsConfigured);
  const discoveryLabel = status.publicDiscoveryEnabled
    ? "Public trackers, DHT and PEX"
    : status.trackerMode === "loopback"
      ? "Loopback tracker only"
      : "Disabled";
  const vpnLabel = !status.vpn
    ? "Unchecked"
    : vpnBlocked
      ? "Blocked by kill switch"
      : vpnProtected
        ? "WireGuard connected"
        : "Direct network";
  const rootsLabel = status.downloadRoots && status.downloadRoots.length > 0
    ? status.downloadRoots.join(", ")
    : rootsConfigured
      ? "Configured"
      : "Not configured";

  const toggleInternet = (nextEnabled: boolean) => {
    setBusy(true);
    setMessage(null);
    void api.configureTorrent({ internetDownloadsEnabled: nextEnabled })
      .then(async () => {
        await query.refetch();
        setMessage(nextEnabled ? "Internet torrent downloads enabled." : "Internet torrent downloads disabled.");
      })
      .catch(async (error: Error) => {
        await query.refetch();
        setMessage(error.message, "error");
      })
      .finally(() => setBusy(false));
  };

  return (
    <Paper withBorder p="md" radius="md" className="tantalar-torrent-panel">
      <Group justify="space-between" align="flex-start" wrap="wrap">
        <div>
          <Text fw={600}>Embedded engine</Text>
          <Text size="sm" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>
            {status.engine} · {plural(status.activeJobs, "active job")}
          </Text>
        </div>
        <StatusIndicator tone={status.ready ? "success" : "warning"}>
          {status.ready ? "Ready" : "Needs setup"}
        </StatusIndicator>
      </Group>

      <div className="tantalar-torrent-toggle">
        <Switch
          id="torrent-internet-downloads"
          label="Allow internet downloads"
          description="Connect to public trackers, DHT and PEX for public torrents. Private torrents stay tracker-only."
          checked={internetEnabled}
          disabled={busy}
          onChange={(event) => toggleInternet(event.currentTarget.checked)}
        />
      </div>

      {internetEnabled && !vpnProtected ? (
        <div className="tantalar-torrent-notice" data-tone="warning" role="status">
          <p className="tantalar-torrent-notice__title">Direct internet connection</p>
          <p className="tantalar-torrent-notice__body">
            Torrent traffic uses this server&apos;s direct network. Bind Native Torrent to WireGuard in Acquisition → VPN to route downloads through a tunnel.
          </p>
        </div>
      ) : null}

      {vpnBlocked ? (
        <div className="tantalar-torrent-notice" data-tone="danger" role="alert">
          <p className="tantalar-torrent-notice__title">VPN kill switch active</p>
          <p className="tantalar-torrent-notice__body">
            Torrent downloads are blocked until the WireGuard tunnel recovers in Acquisition → VPN.
          </p>
        </div>
      ) : null}

      <dl className="tantalar-torrent-facts">
        <div>
          <dt>Peer discovery</dt>
          <dd>{discoveryLabel}</dd>
        </div>
        <div>
          <dt>Private torrents</dt>
          <dd>DHT and PEX off for private .torrent files</dd>
        </div>
        <div>
          <dt>VPN protection</dt>
          <dd>{vpnLabel}</dd>
        </div>
        <div>
          <dt>Download roots</dt>
          <dd style={status.downloadRoots?.length ? { fontFamily: "var(--mantine-font-family-monospace)" } : undefined}>{rootsLabel}</dd>
        </div>
      </dl>

      <Button mt="md" variant="default" disabled={busy} onClick={() => setShowRoot((value) => !value)}>
        {showRoot ? "Cancel" : "Set download root"}
      </Button>
      {showRoot ? (
        <div className="tantalar-torrent-root-form">
          <TextInput
            id="torrent-download-root"
            label="Absolute download root"
            value={root}
            onChange={(event) => setRoot(event.currentTarget.value)}
            required
          />
          <Button loading={busy} disabled={!root.trim()} onClick={() => {
            setBusy(true);
            setMessage(null);
            void api.configureTorrent([root.trim()])
              .then(() => {
                setMessage("Torrent download root saved.");
                setShowRoot(false);
                void query.refetch();
              })
              .catch((error: Error) => setMessage(error.message, "error"))
              .finally(() => setBusy(false));
          }}>Save root</Button>
        </div>
      ) : null}
      <ActionNotice message={message} title="Torrent settings" severity={messageSeverity} revision={messageRevision} />
    </Paper>
  );
}

/** Check the source text without contacting a tracker, reading a file or starting a job. */
function validJobSource(kind: "usenet" | "torrent", source: string) {
  if (/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(source)) return source.endsWith(kind === "usenet" ? ".nzb" : ".torrent");
  if (kind === "torrent" && source.startsWith("magnet:?")) {
    return new URLSearchParams(source.slice(8)).getAll("xt").some(value => /^urn:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})$/i.test(value));
  }
  if (!/^https?:\/\//i.test(source)) return false;
  try {
    return Boolean(new URL(source).hostname);
  } catch {
    return false;
  }
}

/** Add one download by its link. The client that is chosen for this kind takes it. */
function AddDownloadForm({ module }: { readonly module: "usenet" | "torrent" }) {
  const [showAdd, setShowAdd] = useState(false);
  const [sourceCheck, setSourceCheck] = useState<boolean | null>(null);
  const [title, setTitle] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [message, setMessage, messageSeverity, messageRevision] = useActionFeedback();
  const [busy, setBusy] = useState(false);
  return (
    <Stack gap="sm" align="flex-start">
      <Button variant="default" onClick={() => { setSourceCheck(null); setShowAdd((value) => !value); }}>
        {showAdd ? "Cancel" : `Add ${module === "usenet" ? "Usenet" : "Torrent"} job`}
      </Button>
      {showAdd ? (
        <Paper
          component="form"
          withBorder
          p="md"
          w="100%"
          onChange={() => setSourceCheck(null)}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            setSourceCheck(null);
            setBusy(true);
            setMessage(null);
            void api.createDownload({ kind: module, title: title.trim(), sourceUrl: sourceUrl.trim() })
              .then((result) => {
                setMessage(result.created ? "Job added to Downloads." : "That job is already in Downloads.");
                setTitle("");
                setSourceUrl("");
              })
              .catch((error: Error) => setMessage(error.message, "error"))
              .finally(() => setBusy(false));
          }}
        >
          <Stack gap="sm">
            <TextInput id={`native-${module}-title`} label="Title" value={title} onChange={(event) => setTitle(event.currentTarget.value)} required />
            <TextInput
              id={`native-${module}-source`}
              label={module === "usenet" ? "NZB URL or server path" : "Magnet link, torrent URL or server path"}
              value={sourceUrl}
              onChange={(event) => setSourceUrl(event.currentTarget.value)}
              required
            />
            <Text size="xs" c="dimmed">
              Manual downloads are not automatically linked to a library title. To download for a specific title, search from Media or Managed titles.
            </Text>
            <Group gap="sm">
              <Button type="submit" loading={busy}>Add to Downloads</Button>
              <Button type="button" variant="default" disabled={busy || !sourceUrl.trim()} onClick={() => setSourceCheck(validJobSource(module, sourceUrl.trim()))}>Test source format</Button>
            </Group>
            {sourceCheck !== null ? <Text size="sm" role="status" c={sourceCheck ? undefined : "red"}>
              {sourceCheck ? "The source format looks valid. No file was opened or downloaded."
                : module === "usenet" ? "Enter an HTTP or HTTPS URL or an absolute .nzb path."
                : "Enter a magnet link, an HTTP or HTTPS URL or an absolute .torrent path."}
            </Text> : null}
          </Stack>
        </Paper>
      ) : null}
      <ActionNotice message={message} title="Downloads" severity={messageSeverity} revision={messageRevision} />
    </Stack>
  );
}

export function ModuleSetupPanel({ module, setupOnly = false }: { readonly module: keyof typeof MODULES; readonly setupOnly?: boolean }) {
  const definition = MODULES[module];
  const [checking, setChecking] = useState(false);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["admin", "plugins"],
    queryFn: api.plugins,
    retry: false,
    // Poll only while the state can change by itself, so a missed health check clears without a reload.
    refetchInterval: (current) => {
      const state = current.state.data?.plugins.find((candidate) => candidate.manifest.id === definition.id)?.state;
      return state && TRANSIENT_PLUGIN_STATES.has(state) ? 5_000 : false;
    },
  });
  const pluginState = query.data?.plugins.find((candidate) => candidate.manifest.id === definition.id)?.state;
  // A downloader that a required VPN stopped is absent or failed. Only then does the VPN status explain it.
  const vpnCanExplain = module !== "vpn" && query.data !== undefined && VPN_STOPPABLE_STATES.has(pluginState);
  const vpn = useQuery({
    queryKey: ["admin", "vpn-status"],
    queryFn: api.vpnStatus,
    retry: false,
    enabled: vpnCanExplain,
    refetchInterval: (current) => (current.state.data?.busy ? 5_000 : false),
  });
  const [retryingVpn, setRetryingVpn] = useState(false);
  const [vpnMessage, setVpnMessage, vpnSeverity, vpnRevision] = useActionFeedback();
  if (query.isPending) return <LoadState label={`Checking ${definition.label}…`} />;
  if (vpnCanExplain && vpn.isPending) return <LoadState label="Checking VPN…" />;
  // A failed refresh keeps the last known state; only a first failure has nothing to show.
  if (query.data === undefined) return <ErrorState message={module === "vpn" ? "Could not check which download clients are enabled." : (query.error as Error).message} retry={() => void query.refetch()} />;

  const plugin = query.data.plugins.find((candidate) => candidate.manifest.id === definition.id);
  const processRunning = plugin?.state === "healthy" || plugin?.state === "running";
  const degraded = plugin?.state === "degraded";
  // Without a readable VPN status, the plugin guidance stays as it is.
  const vpnBlocked = vpnCanExplain && vpn.isSuccess && downloadVpnState(vpn.data, definition.id) === "blocked";
  // Background polls stay quiet; only a click shows progress on the button.
  const checkAgain = () => {
    setChecking(true);
    setVpnMessage(null);
    void Promise.all([
      query.refetch(),
      module === "usenet" ? queryClient.invalidateQueries({ queryKey: ["admin", "usenet-configuration"] }) : null,
      vpnCanExplain ? vpn.refetch() : null,
    ]).finally(() => setChecking(false));
  };
  // Success needs both an open tunnel and a running downloader. The server can return either one without the other.
  const retryVpn = async () => {
    setRetryingVpn(true);
    setVpnMessage(null);
    try {
      const next = await api.reconnectVpn(definition.id);
      queryClient.setQueryData(["admin", "vpn-status"], next);
      verifyVpnRetry(next, [definition.id], await query.refetch());
      setVpnMessage(`VPN connected. The ${definition.label} is running.`);
    } catch (error) {
      setVpnMessage(sentence((error as Error).message), "error");
    } finally {
      // The response can still have busy=true until the server releases the operation.
      void queryClient.invalidateQueries({ queryKey: ["admin", "vpn-status"] });
      setRetryingVpn(false);
    }
  };
  const vpnBusy = Boolean(vpn.data?.busy);
  const vpnResult = vpnSeverity === "error" ? vpnMessage : null;
  return (
    <Stack gap="md" data-testid={`${module}-setup`}>
      {processRunning ? null : vpnBlocked ? (
        <ModuleNotice
          copy={vpnBlockedNotice(module)}
          checking={checking}
          checkDisabled={retryingVpn}
          refreshFailed={query.isError}
          onCheck={checkAgain}
          detail={vpnBusy || vpnResult ? (
            <p className="tantalar-module-notice__body tantalar-module-notice__result" role="status" data-tone={vpnResult && !vpnBusy ? "error" : undefined}>
              {vpnBusy ? "A VPN change is in progress. Retry when it ends." : vpnResult}
            </p>
          ) : null}
          actions={<>
            <Button size="compact-sm" loading={retryingVpn} disabled={vpnBusy || checking} onClick={() => void retryVpn()}>Retry VPN</Button>
            <Button component="a" href={VPN_SETTINGS_HREF} variant="subtle" size="compact-sm">Open VPN settings</Button>
          </>}
        />
      ) : (
        <ModuleNotice
          copy={moduleNotice(module, plugin?.state)}
          checking={checking}
          refreshFailed={query.isError}
          onCheck={checkAgain}
        />
      )}
      {module === "vpn" || vpnBlocked ? null : <ActionNotice message={vpnMessage} title="VPN" severity={vpnSeverity} revision={vpnRevision} />}
      {module === "usenet" && (processRunning || degraded) ? <UsenetSettingsPanel degraded={degraded} /> : null}
      {module === "torrent" && processRunning ? <TorrentStatusPanel /> : null}
      {module === "vpn" && processRunning ? <VpnStatusPanel /> : null}
      {module !== "vpn" && processRunning && !setupOnly ? <AddDownloadForm module={module} /> : null}
    </Stack>
  );
}

export type ManagedReleaseTarget = Pick<WantedLedgerItem, "kind" | "id" | "episodeKey" | "versionId">;

function CandidateDetails({ candidate }: { candidate: MediaSearchCandidate }) {
  const details = useQuery({
    queryKey: ["media", "details", candidate.kind, candidate.provider, candidate.externalId],
    queryFn: ({ signal }) => api.searchDetails(candidate, signal),
    enabled: !candidate.metadataSnapshot,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  if (candidate.metadataSnapshot) return <MovieDetails item={candidate} />;
  if (details.isPending) return <LoadState label="Loading details…" />;
  if (details.isError) return <Text size="sm" role="alert">{details.error.message}</Text>;
  return <MovieDetails item={details.data.candidate} />;
}

function useSearchWait(error: Error | null, updatedAt: number) {
  const failure = error as (Error & { code?: string; retryAfterSeconds?: number }) | null;
  const until = failure?.code === "rate_limited" ? updatedAt + (failure.retryAfterSeconds ?? 60) * 1000 : 0;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!until) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= until) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [until]);
  return Math.max(0, Math.ceil((until - Math.max(now, updatedAt)) / 1000));
}

function MediaManagementPanel({
  mode,
  releaseTarget,
  onReleaseTargetOpened,
  onOpenManagedReleases,
  interactiveOnly = false,
  discoverRequest,
}: {
  readonly mode: "discover" | "managed";
  readonly releaseTarget?: ManagedReleaseTarget | null;
  readonly onReleaseTargetOpened?: () => void;
  readonly onOpenManagedReleases?: (item: ManagedMediaItem) => void;
  readonly interactiveOnly?: boolean;
  readonly discoverRequest?: { readonly query?: string; readonly kind?: "movie" | "series" };
}) {
  const [input, setInput] = useState(() => mode === "discover" ? discoverRequest?.query?.trim() ?? "" : "");
  const [kind, setKind] = useState<"movie" | "series" | "all">(discoverRequest?.kind ?? "all");
  const place = useManagedListPlace();
  const [managedQuery, setManagedQuery] = useState<ExplorerQuery>(place?.query ?? initialExplorerQuery);
  const [search, setSearch] = useState<{ query: string; kind: "movie" | "series" | "all" } | null>(() => {
    const query = mode === "discover" ? discoverRequest?.query?.trim() ?? "" : "";
    return query.length >= 2 ? { query, kind } : null;
  });
  // A new header request can repeat the same URL after a manual search.
  useEffect(() => {
    const query = mode === "discover" ? discoverRequest?.query?.trim() ?? "" : "";
    if (query.length < 2) return;
    setInput(query);
    setKind(discoverRequest?.kind ?? "all");
    setSearch({ query, kind: discoverRequest?.kind ?? "all" });
  }, [mode, discoverRequest]);
  const [saving, setSaving] = useState<string | null>(null);
  const [addedTitles, setAddedTitles] = useState<Readonly<Record<string, AddedSuggestion>>>({});
  const addedTitlesRef = useRef(addedTitles);
  addedTitlesRef.current = addedTitles;
  const searchRef = useRef(search);
  searchRef.current = search;
  const undoingRef = useRef(new Set<string>());
  const [undoing, setUndoing] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice, noticeSeverity, noticeRevision] = useActionFeedback();
  const [selected, setSelected] = useState<MediaSearchCandidate | null>(null);
  // "details" shows the pane without the add form; the add form waits for an explicit Add.
  const [paneIntent, setPaneIntent] = useState<"details" | "add" | "auto">("details");
  const [opening, setOpening] = useState<{ key: string; intent: "add" | "auto" } | null>(null);
  const autoSearch = useAutoSearch(setNotice);
  // The quick panel for one managed title. Edit opens the full page instead.
  const [quick, setQuick] = useState<ManagedMediaItem | null>(null);
  useEffect(() => { if (!quick) trackQuickPanel(null); }, [quick]);
  const [policy, setPolicy] = useState<ManagedMediaPolicy>({
    qualityProfile: "hd",
    minimumAvailability: "released",
    monitorMode: interactiveOnly ? "none" : "all",
    monitored: !interactiveOnly,
    languages: "",
  });
  const results = useQuery({
    queryKey: ["media", "discover", search?.query, search?.kind],
    queryFn: ({ signal }) => api.searchMedia(search!.query, search!.kind, signal),
    enabled: search !== null,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const waitSeconds = useSearchWait(results.error, results.errorUpdatedAt);
  const limiter = (results.error as { source?: string } | null)?.source;
  const service = limiter === "gateway" ? "Tantalar gateway" : limiter === "tmdb" ? "TMDB" : "Metadata";
  const identities = useQuery({
    queryKey: ["admin", "media", "managed", "identities"],
    queryFn: ({ signal }) => api.managedIdentities(signal),
    enabled: mode === "discover" && (!!selected || !!results.data?.candidates.length),
    retry: false,
  });
  const managed = useQuery({
    queryKey: ["admin", "media", "managed", mode, managedQuery],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => api.managedMediaPage(managedQuery, signal),
    enabled: mode === "managed",
    retry: (failures, error) => failures === 0 && (error as ApiError).code === "timeout",
    refetchOnWindowFocus: query => query.state.status === "error",
  });
  // The details table on a phone shows the title and the column after it without a sideways scroll.
  const narrowPhone = useMediaQuery("(max-width: 23em)", false, { getInitialValueInEffect: false });
  const phone = useMediaQuery("(max-width: 47.99em)", false, { getInitialValueInEffect: false });
  useManagedListReturn(place, managedQuery, mode === "managed", managed.data !== undefined);
  // Bulk actions for the selected managed titles. Only rows on the current page can be selected.
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [monitorBatch, setMonitorBatch] = useState<{ readonly monitor: boolean; readonly items: readonly ManagedMediaItem[] } | null>(null);
  const [monitorBusy, setMonitorBusy] = useState(false);
  // Series monitoring is a mode. A series that starts monitoring needs one; "all" is the default of a new series.
  const [seriesMode, setSeriesMode] = useState<"all" | "future" | "missing">("all");
  const seriesModeRef = useRef<HTMLSelectElement>(null);
  // The list has no air dates, so the confirmation reads the episodes of each series that can have a large backlog.
  const countedSeries = monitorBatch?.monitor && wantsPastEpisodes(seriesMode) ? monitorBatch.items.filter(canHaveLargeBacklog) : [];
  const batchBacklogs = useQuery({
    queryKey: ["admin", "media", "backlogs", countedSeries.map(item => item.id)],
    queryFn: async ({ signal }) => (await Promise.all(countedSeries.map(item => api.managedMediaDetail(item.kind, item.id, signal)
      .then(detail => largeBacklog(detail), (): Backlog => ({ title: item.title, count: null }))))).filter(backlog => backlog !== undefined),
    enabled: countedSeries.length > 0,
    // The browser can report no internet connection while the server on the home network answers.
    networkMode: "always",
    retry: false,
  });
  const countingBacklogs = countedSeries.length > 0 && (batchBacklogs.isPending || batchBacklogs.isFetching);
  const largeSeries = countedSeries.length > 0 && !countingBacklogs ? batchBacklogs.data ?? [] : [];
  const [rename, setRename] = useState<{ readonly titles: readonly ManagedMediaItem[]; readonly excluded: readonly ManagedMediaItem[] } | null>(null);
  const pickedItems = (managed.data?.items ?? []).filter(item => picked.has(titleKey(item)));
  // The rename preview needs at least one file of each title. A known zero leaves the batch.
  const renameable = pickedItems.filter(item => item.localFileCount !== 0);
  const withoutFiles = pickedItems.length - renameable.length;
  const runMonitor = async () => {
    if (!monitorBatch || monitorBusy || countingBacklogs) return;
    const { monitor, items } = monitorBatch;
    setMonitorBusy(true);
    setNotice(null);
    // Each title gets only its monitoring field, so quality, library, versions and languages stay.
    const result = await runBulk(items, item => api.updateManagedMedia(item.kind, item.id,
      item.kind === "series" ? { monitorMode: monitor ? seriesMode : "none" } : { monitored: monitor }));
    const { message, severity } = bulkSummary(monitor ? "Monitored" : "Unmonitored", "title", result, item => item.title,
      monitor ? "No search started." : "");
    setNotice(message, severity);
    // Titles that changed leave the selection. Failed titles stay selected for another try.
    setPicked(new Set(result.failed.map(({ item }) => titleKey(item))));
    setMonitorBatch(null);
    setMonitorBusy(false);
    void queryClient.invalidateQueries({ queryKey: ["admin", "media", "managed"] });
  };
  // The titles that the person confirms. A title that could not be removed stays here with its reason.
  const [removeBatch, setRemoveBatch] = useState<readonly RemovalRow[]>([]);
  // Separate from the batch, so the dialog keeps its titles while it closes.
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const runRemove = async () => {
    if (!removeOpen || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError("");
    setNotice(null);
    const result = await runBulk(removeBatch.map(row => row.item), async item => {
      try {
        await api.deleteManagedMedia(item.kind, item.id);
      } catch (error) {
        // The title is already gone, for example after a request that timed out.
        if ((error as ApiError)?.status !== 404) throw error;
      }
    });
    const { message, severity } = bulkSummary("Removed", "title", result, item => item.title, "Files in your libraries stay on disk.");
    setNotice(message, severity);
    setPicked(new Set(result.failed.map(({ item }) => titleKey(item))));
    setQuick(open => open && result.done.some(item => titleKey(item) === titleKey(open)) ? null : open);
    // An open rename preview can hold a title that is gone now.
    if (result.done.length) setRename(null);
    // Failed titles stay in the dialog, so the person can try exactly those again.
    if (result.failed.length) {
      setRemoveBatch(result.failed.map(({ item, message: reason }) => ({ item, reason })));
      setRemoveError(`Removed ${result.done.length} of ${plural(removeBatch.length, "title")}. Try again, or cancel to keep the rest.`);
    } else setRemoveOpen(false);
    setRemoveBusy(false);
    void queryClient.invalidateQueries({ queryKey: ["admin", "media", "managed"] });
  };
  const bulkBusy = monitorBusy || removeBusy;
  const [destinationChoice, setDestinationChoice] = useState<DestinationChoice>({ libraries: [] });
  const destinations = destinationChoice.libraries;
  // An add that waits for the answer to the warning about past episodes.
  const [pendingAdd, setPendingAdd] = useState<"none" | "manual" | "auto" | null>(null);
  const openAdd = async (candidate: MediaSearchCandidate, intent: "add" | "auto" = "add") => {
    setOpening({ key: `${candidate.kind}:${candidate.provider}:${candidate.externalId}`, intent });
    setNotice(null);
    let choice: DestinationChoice;
    try {
      choice = await api.importDestinations(candidate.kind);
    } catch {
      setNotice("Could not check destination libraries. Try again.", "error");
      return;
    } finally { setOpening(null); }
    setDestinationChoice(choice);
    setPendingAdd(null);
    setSelected(candidate);
    setPaneIntent(intent);
    setPolicy({
      ...(candidate.kind === "movie" ? { wantedVersionProfileIds: ["default"] } : {}),
      // Never fall back to the first library by name: more than one library needs a default or a choice.
      destinationLibraryId: (choice.selectedLibraryId === undefined
        ? (choice.libraries.length === 1 ? choice.libraries[0]!.id : null)
        : choice.selectedLibraryId) ?? undefined,
      qualityProfile: candidate.kind === "movie" ? "uhd" : "hd",
      minimumAvailability: "released",
      monitorMode: "all",
      monitored: true,
      languages: "",
    });
  };

  const openReleases = (item: Pick<ManagedMediaItem, "kind" | "id">, episodeKey?: string, versionId?: string) => {
    window.location.hash = releasesHref(item.kind, item.id, episodeKey, versionId).slice(1);
  };

  useEffect(() => {
    if (mode !== "managed" || !releaseTarget) return;
    openReleases(releaseTarget, releaseTarget.episodeKey, releaseTarget.versionId);
    onReleaseTargetOpened?.();
  }, [mode, releaseTarget, onReleaseTargetOpened]);

  const policyMonitored = selected?.kind === "series" ? policy.monitorMode !== "none" : policy.monitored;
  const add = async (next: "none" | "manual" | "auto" = "none", confirmedMode?: ManagedMediaPolicy["monitorMode"]) => {
    if (!selected || saving) return;
    const candidate = selected;
    const key = `${candidate.kind}:${candidate.provider}:${candidate.externalId}`;
    if (next === "auto" && (interactiveOnly || !policyMonitored)) return;
    // Search results have no episode count, so each series that starts with its past episodes asks first.
    if (candidate.kind === "series" && !interactiveOnly && !confirmedMode && wantsPastEpisodes(policy.monitorMode)) {
      setPendingAdd(next);
      return;
    }
    const chosen = confirmedMode ? { ...policy, monitorMode: confirmedMode } : policy;
    setPolicy(chosen);
    setSaving(key);
    setNotice(null);
    try {
      const result = await api.addManagedMedia(candidate, interactiveOnly ? { ...chosen, monitored: false, monitorMode: "none" } : chosen);
      if (result.created) {
        setAddedTitles(previous => ({
          ...previous,
          [key]: { id: result.item.id, kind: result.item.kind, title: candidate.title, ...(next === "auto" ? { autoSearched: true } : {}) },
        }));
      }
      setNotice(result.created ? `${candidate.title} added.` : `${candidate.title} is already managed.`);
      void identities.refetch();
      setSelected(null);
      if (next === "manual") onOpenManagedReleases?.(result.item);
      // The notice for the search replaces the add notice and names the chosen release.
      if (next === "auto") await autoSearch.run({ kind: result.item.kind, id: result.item.id, title: candidate.title });
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The title could not be added.", "error");
    } finally {
      setSaving(null);
    }
  };

  const undoAdded = async (item: Pick<MediaSearchCandidate, "kind" | "provider" | "externalId">, entry: AddedSuggestion, onBeforeRestore?: () => void): Promise<boolean> => {
    const key = `${item.kind}:${item.provider}:${item.externalId}`;
    if (undoingRef.current.has(key) || autoSearch.isRunning(entry)) return false;
    undoingRef.current.add(key);
    setUndoing(new Set(undoingRef.current));
    try {
      await api.deleteManagedMedia(entry.kind, entry.id);
    } catch (error) {
      if ((error as ApiError)?.status !== 404) {
        if (searchRef.current !== null || !addedTitlesRef.current[key]) {
          setNotice(error instanceof Error ? error.message : `Could not remove ${entry.title}. Try again.`, "error");
        }
        return false;
      }
    } finally {
      undoingRef.current.delete(key);
      setUndoing(new Set(undoingRef.current));
    }
    await queryClient.cancelQueries({ queryKey: ["admin", "media", "managed", "identities"] });
    queryClient.setQueryData<{ items: ManagedIdentity[] }>(["admin", "media", "managed", "identities"], data => data && {
      items: data.items.filter(other => !(other.kind === item.kind && other.provider === item.provider && other.externalId === item.externalId)),
    });
    onBeforeRestore?.();
    setAddedTitles(previous => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
    setNotice(entry.autoSearched
      ? `${entry.title} removed. Any queued download continues in Downloads.`
      : `${entry.title} removed.`);
    void identities.refetch();
    void queryClient.invalidateQueries({
      queryKey: ["admin", "media", "managed"],
      predicate: query => query.queryKey[3] !== "identities",
    });
    return true;
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const query = input.trim();
    if (query.length >= 2 && !waitSeconds) {
      setNotice(null);
      if (search?.query === query && search.kind === kind) void results.refetch();
      else setSearch({ query, kind });
      // Keep the address shareable and reload-safe without adding a history entry per search.
      if (/^#\/?admin\/media\/discover(\?|$)/.test(window.location.hash)) {
        window.history.replaceState(window.history.state, "", `#/admin/media/discover?${new URLSearchParams({ q: query, ...(kind === "all" ? {} : { type: kind }) })}`);
      }
    }
  };

  const managedActions = (item: ManagedMediaItem, card = false) => {
    const auto = item.monitored && item.acquisitionState !== "available"
      ? <Button variant="default" size="xs" loading={autoSearch.isRunning(item)} onClick={() => void autoSearch.run(item)}>Auto search</Button>
      : null;
    // Only some titles have Auto search. On a card it goes first, so the last lines are the same on every card.
    return <div className="tantalar-managed-actions" data-card={card || undefined}>
      {card ? auto : null}
      <Button variant="default" size="xs" onClick={() => openReleases(item)}>Search releases</Button>
      {card ? null : auto}
      <Button component="a" href={managedTitleHref(item.kind, item.id)} variant="default" size="xs" aria-label={`Edit ${item.title}`}>Edit</Button>
    </div>;
  };

  const identityOf = (candidate: MediaSearchCandidate): ManagedIdentity | undefined => identities.data?.items
    .find(item => item.kind === candidate.kind && item.provider === candidate.provider && item.externalId === candidate.externalId);
  const openManagedReleases = (identity: ManagedIdentity, title: string) => {
    if (identity.id) onOpenManagedReleases?.({ kind: identity.kind, id: identity.id, title, monitored: identity.monitored ?? false });
  };

  return (
    <Stack gap="xl" className="tantalar-media-search">
      <ActionNotice message={notice} title="Managed media" severity={noticeSeverity} revision={noticeRevision} />
      {mode === "discover" ? <Box component="section">
        <Box component="form" onSubmit={submit}>
          <Group align="end" wrap="wrap" className="tantalar-discover-form">
            <TextInput
              label="Title"
              placeholder="Movie or series title"
              enterKeyHint="search"
              value={input}
              onChange={(event) => setInput(event.currentTarget.value)}
              minLength={2}
              required
              flex="1 1 360px"
            />
            <NativeSelect
              label="Type"
              value={kind}
              onChange={(event) => setKind(event.currentTarget.value as "movie" | "series" | "all")}
              data={[
                { value: "all", label: "Movies and series" },
                { value: "movie", label: "Movies" },
                { value: "series", label: "Series" },
              ]}
            />
            <Button type="submit" loading={results.isFetching} disabled={waitSeconds > 0}>Search</Button>
          </Group>
        </Box>

        {!search ? <DiscoverShelves
          kind={kind}
          managed={identities.data?.items ?? []}
          added={addedTitles}
          undoing={undoing}
          isAutoSearching={item => autoSearch.isRunning(item)}
          onOpen={candidate => { setSelected(candidate); setPaneIntent("details"); }}
          onUndoAdded={undoAdded}
          onRefresh={() => setAddedTitles({})}
        />
          : <Button mt="sm" size="compact-sm" variant="default" onClick={() => {
            setSearch(null);
            setInput("");
            if (window.location.hash.startsWith("#/admin/media/discover?")) {
              window.history.replaceState(window.history.state, "", "#/admin/media/discover");
            }
          }}>Back to suggestions</Button>}
        {results.isError ? <Box mt="md" maw={780}>
          {waitSeconds ? <Text size="sm" c="dimmed">{service} request limit reached. Try again in {waitSeconds} {waitSeconds === 1 ? "second" : "seconds"}.</Text>
            : "code" in results.error && results.error.code === "rate_limited"
              ? <Text size="sm" role="status">You can search again now.</Text>
              : <ErrorState message={results.error.message} retry={() => void results.refetch()} />}
        </Box> : null}
        {results.data ? (
          <Box mt="lg">
            {results.data.candidates.length === 0 ? <Text c="dimmed">No matching titles. Check the spelling or search by original title.</Text> : null}
            <ul className="tantalar-discover-results" aria-label="Search results">
              {results.data.candidates.map((candidate) => {
                const key = `${candidate.kind}:${candidate.provider}:${candidate.externalId}`;
                const identity = identityOf(candidate);
                return (
                  <li key={key}>
                    <DiscoverResult
                      candidate={candidate}
                      identity={identity}
                      identitiesKnown={identities.isSuccess || identities.isError}
                      statusKnown={identities.isSuccess}
                      interactiveOnly={interactiveOnly}
                      opening={opening?.key === key ? opening.intent : null}
                      autoRunning={identity?.id ? autoSearch.isRunning({ kind: candidate.kind, id: identity.id }) : false}
                      onDetails={() => { setSelected(candidate); setPaneIntent("details"); }}
                      onAdd={intent => void openAdd(candidate, intent)}
                      onManualSearch={() => identity && openManagedReleases(identity, candidate.title)}
                      onAutoSearch={() => identity?.id && void autoSearch.run({ kind: candidate.kind, id: identity.id, title: candidate.title })}
                    />
                  </li>
                );
              })}
            </ul>
          </Box>
        ) : null}
      </Box> : null}

      {mode === "managed" ? <MatchSummaryLink summary={managed.data?.summary} /> : null}
      {mode === "managed" ? <Box component="section">
        {managed.isRefetchError ? (
          <Group role="status" justify="space-between" gap="xs" mb="sm">
            <Text size="sm" flex="1">Could not refresh managed titles. Showing the last results.</Text>
            <Button size="sm" variant="default" loading={managed.isFetching} onClick={() => void managed.refetch()}>Retry</Button>
          </Group>
        ) : managed.isLoadingError ? <ErrorState message={managed.error.message} retry={() => void managed.refetch()} /> : null}
        <DenseGrid<ManagedMediaItem>
          testId="managed-titles-grid" ariaLabel="managed titles" defaultView="list" listLayout="compact"
          data={managed.data?.items ?? []} total={managed.data?.total ?? 0}
          loading={managed.isFetching} initialQuery={place?.query} onQueryChange={setManagedQuery}
          emptyMessage="No matching managed titles."
          onRowActivate={item => { trackQuickPanel(item); setQuick(item); }} cardActivation="card"
          selection={{
            rowId: titleKey,
            selected: picked,
            onChange: setPicked,
            rowLabel: item => item.title,
            busy: bulkBusy || monitorBatch !== null || removeOpen,
            actions: <>
              <BulkButton label="Monitor" count={pickedItems.filter(item => !item.monitored).length} total={pickedItems.length}
                busy={monitorBusy && monitorBatch?.monitor === true} disabled={bulkBusy}
                onClick={() => setMonitorBatch({ monitor: true, items: pickedItems.filter(item => !item.monitored) })} />
              <BulkButton label="Unmonitor" count={pickedItems.filter(item => item.monitored).length} total={pickedItems.length}
                busy={monitorBusy && monitorBatch?.monitor === false} disabled={bulkBusy}
                onClick={() => setMonitorBatch({ monitor: false, items: pickedItems.filter(item => item.monitored) })} />
              <Button size="compact-sm" variant="default" disabled={bulkBusy || renameable.length === 0}
                onClick={() => setRename({ titles: renameable, excluded: pickedItems.filter(item => item.localFileCount === 0) })}>
                {renameable.length === pickedItems.length || renameable.length === 0 ? "Rename files" : `Rename files ${renameable.length} of ${pickedItems.length}`}
              </Button>
              <Button size="compact-sm" variant="default" className="managed-remove" loading={removeBusy} disabled={bulkBusy}
                onClick={() => { setRemoveError(""); setRemoveBatch(pickedItems.map(item => ({ item }))); setRemoveOpen(true); }}>Remove</Button>
              {withoutFiles ? <Text span size="xs" c="dimmed" className="tantalar-managed-bulk__note">{plural(withoutFiles, "title")} without local files</Text> : null}
            </>,
          }}
          isRowSelected={item => quick?.kind === item.kind && quick.id === item.id}
          rowAriaLabel={item => `${item.title}, show details`}
          artwork={item => <MediaArtwork src={item.artworkUrl} title={item.title} />}
          filters={[
            { id: "coverage", label: "Files and episodes", options: [
              { value: "missing", label: "Missing files or episodes" }, { value: "missing-specials", label: "Missing specials" }, { value: "complete", label: "Complete" }] },
            ...mediaLabelFilters(managed.data?.facets),
            ...codecFilter(managed.data?.facets?.videoCodec),
            ...remuxFilter(managed.data?.facets?.bluRayRemux),
            { id: "kind", label: "Types", options: [{ value: "movie", label: "Movies" }, { value: "series", label: "Series" }] },
            { id: "tags", label: "Tags", options: (managed.data?.tags ?? []).map(value => ({ value, label: value })) },
            { id: "acquisitionState", label: "States", options: (managed.data?.facets?.acquisitionState ?? []).map(value => ({ value, label: value })) },
          ]}
          columns={[
            { id: "title", header: "Title", accessorKey: "title", size: narrowPhone ? 150 : phone ? 200 : 280 },
            // Yes or No, but the server sorts by the number of missing files. The page of the title gives the numbers.
            { id: "missingCount", header: "Missing", accessorFn: lacksFiles, size: 90, sortDescFirst: true,
              cell: ({ row }) => { const missing = lacksFiles(row.original); return missing === undefined ? "—" : <MissingMark missing={missing} />; },
              meta: { sortNames: { asc: "Fewest first", desc: "Most first" }, compactPlace: "status",
                compactCell: item => <span className="tantalar-missing"><Text span inherit c="dimmed">Missing</Text> <MissingMark missing={lacksFiles(item)} /></span> } },
            { id: "kind", header: "Type", accessorKey: "kind", size: 90, meta: { compact: true, compactText: true, compactList: true, compactCell: item => metadataLabel("kind", item.kind) } },
            ...mediaLabelColumns<ManagedMediaItem>().filter(column => column.id !== "qualityProfile").map((column): ColumnDef<ManagedMediaItem, unknown> =>
              column.id === "year" ? { ...column, meta: { ...column.meta, compactText: true } }
                : column.id === "rating" ? { ...column, meta: { ...column.meta, compact: true, compactText: true, compactList: true, compactCell: item => `${item.metadataSnapshot!.rating!.toFixed(1)}/10` } }
                  : column.id === "genres" ? { ...column, meta: { ...column.meta, compactPlace: "labels", compactLabel: "Genres" } } : column),
            { id: "acquisitionState", header: "State", accessorFn: item => item.acquisitionState ?? (item.monitored ? "wanted" : "unmonitored"), size: 115, meta: { compact: true, compactText: true, compactCell: managedState } },
            { id: "fileQualities", header: "File quality", accessorFn: item => item.fileQualities?.join(", ") || (item.localFileCount ? "unknown" : ""), size: 130, meta: { compact: true, compactLabel: "Files" },
              cell: ({ row }) => row.original.fileQualities?.length || row.original.localFileCount
                ? <span className="tantalar-file-tags">{(row.original.fileQualities?.length ? row.original.fileQualities : ["unknown"]).map(quality => <QualityTag key={quality} value={quality} />)}</span>
                : <Text span size="sm" c="dimmed">No file</Text> },
            ...[codecColumn<ManagedMediaItem>(titleCodecs), ...remuxColumn<ManagedMediaItem>(managed.data?.facets?.bluRayRemux?.includes("true"))]
              .map(column => ({ ...column, meta: { ...column.meta, compactLabel: "Files" } })),
            // The profile is a target. It says nothing about the file on disk, so it gets its own label after the file quality.
            { id: "qualityProfile", header: "Target", accessorFn: item => item.qualityProfile, size: 110, meta: { compact: true, compactLabel: "Target", rawCell: true },
              cell: ({ row }) => row.original.qualityProfile ? <QualityTag value={row.original.qualityProfile} role="target" labelled /> : "—" },
            { id: "localFileCount", header: "Local files", accessorFn: item => item.localFileCount ?? 0, size: 95, meta: { dataType: "number", compactPlace: "status", compactCell: item => fileCount(item.localFileCount ?? 0) } },
            // A card shows these two values only while they give the order.
            { id: "percentComplete", header: "% complete", accessorFn: item => item.percentComplete, size: 110, sortDescFirst: true, cell: ({ row }) => row.original.percentComplete === undefined ? "—" : `${row.original.percentComplete}%`,
              meta: { dataType: "number", sortNames: { asc: "Lowest first", desc: "Highest first" }, compact: managedQuery.sort === "percentComplete", compactText: true, compactCell: item => `${item.percentComplete}% complete` } },
            { id: "addedAt", header: "Date added", accessorFn: item => item.addedAt, size: 120, sortDescFirst: true, cell: ({ row }) => formatShortDate(row.original.addedAt),
              meta: { dataType: "time", sortNames: { asc: "Oldest first", desc: "Newest first" }, compact: managedQuery.sort === "addedAt", compactText: true, compactCell: item => `Added ${formatShortDate(item.addedAt)}` } },
            { id: "tags", header: "Tags", accessorFn: item => item.tags?.join(", ") ?? "", size: 140, meta: { compactPlace: "labels",
              compactCell: item => <TagList name="tags" label="Tags">{item.tags?.map(tag => <span key={tag} className="tantalar-metadata-tag">{tag}</span>)}</TagList> } },
            { id: "actions", header: "Actions", enableHiding: false, size: 300, cell: ({ row }) => managedActions(row.original), meta: { compactCell: item => managedActions(item, true) } },
          ]}
        />
      </Box> : null}

      <SidePane
        opened={selected !== null}
        onClose={() => { setPendingAdd(null); setSelected(null); }}
        title={selected ? (paneIntent === "details" ? selected.title : `Add ${selected.title}`) : "Add title"}
        closeDisabled={saving !== null}
        closeLabel={paneIntent === "details" ? "Close details" : "Close add title"}
      >
        {selected && paneIntent === "details" ? (() => {
          const identity = identityOf(selected);
          const key = `${selected.kind}:${selected.provider}:${selected.externalId}`;
          return (
            <Stack>
              <CandidateDetails candidate={selected} />
              {identities.isSuccess ? <div className="tantalar-discover-pane__summary">
                <span className="tantalar-metadata-tag" data-kind="state">{libraryStatus(selected, identity)}</span>
                {identity?.qualityProfile ? <QualityTag value={identity.qualityProfile} role="target" /> : null}
              </div> : null}
              <div className="tantalar-discover-pane__actions">
                {identity?.id ? <>
                  <Button variant="default" onClick={() => { setSelected(null); openManagedReleases(identity, selected.title); }}>Search releases</Button>
                  {!interactiveOnly && identity.monitored && identity.acquisitionState !== "available"
                    ? <Button loading={autoSearch.isRunning({ kind: selected.kind, id: identity.id })} onClick={() => void autoSearch.run({ kind: selected.kind, id: identity.id!, title: selected.title })}>Auto search</Button>
                    : null}
                </> : <>
                  <Button variant="default" loading={opening?.key === key && opening.intent === "add"} disabled={opening !== null} onClick={() => void openAdd(selected, "add")}>Add</Button>
                  {interactiveOnly ? null : <Button loading={opening?.key === key && opening.intent === "auto"} disabled={opening !== null} onClick={() => void openAdd(selected, "auto")}>Add &amp; auto search</Button>}
                </>}
              </div>
            </Stack>
          );
        })() : null}
        {selected && paneIntent !== "details" ? (
          <Stack component="form" onSubmit={(event) => { event.preventDefault(); void add(paneIntent === "auto" ? "auto" : "none"); }}>
            <CandidateDetails candidate={selected} />
            <NativeSelect
              label="Destination library"
              value={policy.destinationLibraryId ?? ""}
              onChange={(event) => setPolicy({ ...policy, destinationLibraryId: event.currentTarget.value || undefined })}
              description={destinationHint(destinationChoice, selected.kind, policy.destinationLibraryId)}
              data={destinations.length > 0
                ? [
                  ...(policy.destinationLibraryId ? [] : [{ value: "", label: "Choose a library", disabled: true }]),
                  ...destinations.map((library) => ({ value: library.id, label: library.id === destinationChoice.defaultLibraryId ? `${library.name} (default)` : library.name })),
                ]
                : [{ value: "", label: "No writable library" }]}
              required
            />
            {selected?.kind === "movie" ? <MovieVersionSelect value={policy.wantedVersionProfileIds ?? ["default"]} disabled={!!saving} change={wantedVersionProfileIds => setPolicy({ ...policy, wantedVersionProfileIds })} /> : null}
            <NativeSelect
              label="Quality profile"
              value={policy.qualityProfile}
              onChange={(event) => setPolicy({ ...policy, qualityProfile: event.currentTarget.value as ManagedMediaPolicy["qualityProfile"] })}
              data={[
                { value: "any", label: "Any quality" },
                { value: "hd", label: "HD — prefer 1080p" },
                { value: "uhd", label: "UHD — prefer 2160p" },
              ]}
            />
            <NativeSelect
              label="Minimum availability"
              value={policy.minimumAvailability}
              onChange={(event) => setPolicy({ ...policy, minimumAvailability: event.currentTarget.value as ManagedMediaPolicy["minimumAvailability"] })}
              data={[
                { value: "announced", label: "Announced" },
                { value: "in-cinemas", label: "In cinemas" },
                { value: "released", label: "Released" },
              ]}
            />
            <TextInput
              label="Languages"
              description="Comma-separated provider language names or codes. Empty accepts all."
              value={policy.languages}
              onChange={(event) => setPolicy({ ...policy, languages: event.currentTarget.value })}
            />
            {selected.kind === "series" ? (
              <NativeSelect
                label="Monitor"
                value={policy.monitorMode}
                disabled={interactiveOnly}
                onChange={(event) => setPolicy({ ...policy, monitorMode: event.currentTarget.value as ManagedMediaPolicy["monitorMode"] })}
                data={[
                  { value: "all", label: "All episodes" },
                  { value: "future", label: "Future episodes" },
                  { value: "missing", label: "Missing episodes" },
                  { value: "none", label: "None" },
                ]}
              />
            ) : (
              <NativeSelect
                label="Monitor"
                value={policy.monitored ? "yes" : "no"}
                disabled={interactiveOnly}
                onChange={(event) => setPolicy({ ...policy, monitored: event.currentTarget.value === "yes" })}
                data={[{ value: "yes", label: "Monitored" }, { value: "no", label: "Unmonitored" }]}
              />
            )}
            {destinations.length === 0 ? (
              <Alert color="red">Choose a library that Tantalar can write to. Check the folder permissions and Docker mounts in your server settings.</Alert>
            ) : null}
            {(() => {
              const blocked = !policy.destinationLibraryId || (selected.kind === "movie" && policy.wantedVersionProfileIds?.length === 0);
              const destination = destinations.find(library => library.id === policy.destinationLibraryId)?.name;
              const autoAllowed = !interactiveOnly && policyMonitored;
              const primary = (intent: "add" | "auto") => paneIntent === intent ? undefined : "default";
              return <>
                {destination ? <p className="tantalar-discover-pane__plan">
                  {autoAllowed
                    ? `Auto search adds the title to ${destination}, then queues the best eligible release for the ${policy.qualityProfile === "any" ? "any quality" : policy.qualityProfile.toUpperCase()} target. Manual search adds the title, then opens its release list.`
                    : interactiveOnly
                      ? `Adds the title to ${destination}. Releases are chosen manually.`
                      : `Auto search needs a monitored title. Manual search adds the title, then opens its release list.`}
                </p> : null}
                <div className="tantalar-discover-pane__actions">
                  <Button variant="default" onClick={() => setSelected(null)}>Cancel</Button>
                  <Button type={paneIntent === "add" ? "submit" : "button"} variant={primary("add")} loading={saving !== null} disabled={blocked} onClick={paneIntent === "add" ? undefined : () => void add("none")}>Add only</Button>
                  <Button type="button" variant="default" loading={saving !== null} disabled={blocked} onClick={() => void add("manual")}>Add &amp; search manually</Button>
                  {interactiveOnly ? null : <Button type={paneIntent === "auto" ? "submit" : "button"} variant={primary("auto")} loading={saving !== null} disabled={blocked || !autoAllowed} onClick={paneIntent === "auto" ? undefined : () => void add("auto")}>Add &amp; auto search</Button>}
                </div>
              </>;
            })()}
          </Stack>
        ) : null}
      </SidePane>

      <LargeMonitoringDialog backlog={selected?.kind === "series" && pendingAdd ? { title: selected.title, count: null } : null} mode={policy.monitorMode} verb="Add"
        onCancel={() => setPendingAdd(null)}
        onChoose={mode => {
          const next = pendingAdd ?? "none";
          setPendingAdd(null);
          void add(next, mode);
        }} />

      <SidePane
        opened={quick !== null}
        onClose={() => setQuick(null)}
        closeLabel="Close title"
        title={quick?.title ?? "Title"}
        testId="managed-quick-pane"
      >
        {quick ? <Stack gap="md" className="managed-quick">
          <MovieDetails item={quick} />
          <div className="managed-quick__tags" aria-label="Status and quality">
            <span className="tantalar-metadata-tag" data-kind="state">{managedState(quick)}</span>
            {quick.fileQualities?.length || quick.localFileCount
              ? (quick.fileQualities?.length ? quick.fileQualities : ["unknown"]).map(quality => <QualityTag key={quality} value={quality} />)
              : null}
            {titleCodecs(quick).map(codec => <CodecTag key={codec} value={codec} />)}
            <RemuxTag value={quick.bluRayRemux} />
            {quick.qualityProfile ? <QualityTag value={quick.qualityProfile} role="target" /> : null}
          </div>
          <dl className="managed-quick__facts">
            <dt>Files</dt><dd><TitleAvailability item={quick} /></dd>
            {quick.kind === "series" && quick.episodeCount && !quick.missingEpisodes ? <><dt>Episodes</dt><dd>{quick.acquiredEpisodeCount ?? 0} of {quick.episodeCount}</dd></> : null}
            <dt>Monitoring</dt><dd>{quick.monitored ? "Monitored" : "Unmonitored"}</dd>
            {quick.tags?.length ? <><dt>Tags</dt><dd>{quick.tags.join(", ")}</dd></> : null}
          </dl>
          <PaneFooter justify="space-between">
            <Button component="a" href={managedTitleHref(quick.kind, quick.id, "artwork")} variant="subtle" size="sm">Change artwork</Button>
            <Group gap="xs">
              <Button variant="default" size="sm" onClick={() => openReleases(quick)}>Search releases</Button>
              {!interactiveOnly && quick.monitored && quick.acquisitionState !== "available"
                ? <Button variant="default" size="sm" loading={autoSearch.isRunning(quick)} onClick={() => void autoSearch.run(quick)}>Auto search</Button>
                : null}
              <Button component="a" href={managedTitleHref(quick.kind, quick.id)} size="sm">Edit title</Button>
            </Group>
          </PaneFooter>
        </Stack> : null}
      </SidePane>

      <ConfirmDialog
        opened={monitorBatch !== null}
        title={monitorBatch?.monitor ? `Monitor ${plural(monitorBatch.items.length, "title")}` : `Unmonitor ${plural(monitorBatch?.items.length ?? 0, "title")}`}
        confirmLabel={!monitorBatch?.monitor ? "Unmonitor" : largeSeries.length ? `Monitor ${seriesMode === "missing" ? "missing" : "all"} episodes` : "Monitor"}
        destructive={false}
        busy={monitorBusy}
        confirmDisabled={countingBacklogs}
        onConfirm={() => void runMonitor()}
        onCancel={() => setMonitorBatch(null)}
      >
        {monitorBatch ? <Stack gap="sm" data-testid="managed-monitor-confirm">
          <Text size="sm" style={{ overflowWrap: "anywhere" }}>
            {monitorBatch.monitor ? "Start monitoring" : "Stop monitoring"} {nameRows(monitorBatch.items.map(item => `“${item.title}”`))}?
          </Text>
          {monitorBatch.monitor && monitorBatch.items.some(item => item.kind === "series") ? <NativeSelect
            ref={seriesModeRef} label="Series episodes to monitor" disabled={monitorBusy}
            value={seriesMode} onChange={event => setSeriesMode(event.currentTarget.value as typeof seriesMode)}
            data={[{ value: "all", label: "All episodes" }, { value: "future", label: "Future episodes" }, { value: "missing", label: "Missing episodes" }]} /> : null}
          {countingBacklogs ? <Text size="sm" role="status">Counting past episodes…</Text> : null}
          {largeSeries.length ? <Alert color="yellow" role="alert" data-testid="large-monitoring">
            <Stack gap="sm" align="flex-start">
              <Text size="sm" style={{ overflowWrap: "anywhere" }}>{backlogSentence(largeSeries)} {BACKLOG_EFFECT} {FUTURE_EFFECT}</Text>
              <Button size="sm" variant="default" disabled={monitorBusy} onClick={() => { setSeriesMode("future"); seriesModeRef.current?.focus(); }}>Use future episodes</Button>
            </Stack>
          </Alert> : null}
          <Text size="sm" c="dimmed">
            {monitorBatch.monitor
              ? "No search starts now. Scheduled searches include these titles from their next run."
              : "Scheduled searches skip these titles. Files and active downloads stay."}
            {" "}Quality, library, version and language settings do not change.
            {!monitorBatch.monitor && monitorBatch.items.some(item => item.kind === "series") ? " Series change to Monitor: None." : ""}
          </Text>
        </Stack> : null}
      </ConfirmDialog>

      <ConfirmDialog
        opened={removeOpen}
        title={`Remove ${plural(removeBatch.length, "title")} from managed titles?`}
        confirmLabel={`Remove ${plural(removeBatch.length, "title")}`}
        busy={removeBusy}
        error={removeError || undefined}
        onConfirm={() => void runRemove()}
        onCancel={() => setRemoveOpen(false)}
      >
        <ul className="tantalar-removal-list" aria-label="Titles to remove" tabIndex={removeBatch.length > 5 ? 0 : undefined}>
          {removeBatch.map(({ item, reason }) => <li key={titleKey(item)}>
            <span>{item.title}</span>
            <span className="tantalar-removal-list__facts">{[item.kind === "movie" ? "Movie" : "Series", item.year].filter(Boolean).join(" · ")}</span>
            {reason ? <span className="tantalar-removal-list__reason">{reason}</span> : null}
          </li>)}
        </ul>
        <RemovalEffects count={removeBatch.length} />
      </ConfirmDialog>

      <SidePane opened={rename !== null} onClose={() => setRename(null)} size="lg"
        title={rename ? `Rename files of ${plural(rename.titles.length, "title")}` : "Rename files"} closeLabel="Close rename" testId="managed-rename-pane">
        {rename ? <Stack gap="md">
          {rename.excluded.length ? <Text size="sm" c="dimmed" data-testid="managed-rename-excluded">
            Not included because they have no local files: {nameRows(rename.excluded.map(item => item.title))}.
          </Text> : null}
          <FileManagementPanel tab="rename" titles={rename.titles} />
        </Stack> : null}
      </SidePane>

    </Stack>
  );
}

interface RemovalRow { readonly item: ManagedMediaItem; readonly reason?: string }

const titleKey = (item: Pick<ManagedMediaItem, "kind" | "id">) => `${item.kind}:${item.id}`;

/** A bulk action for the selected titles it applies to, like the queue's: "Monitor" or "Monitor 2 of 3". */
function BulkButton({ label, count, total, busy, disabled, onClick }: {
  label: string; count: number; total: number; busy: boolean; disabled: boolean; onClick: () => void;
}) {
  if (!count) return null;
  return <Button size="compact-sm" variant="default" loading={busy} disabled={disabled} onClick={onClick}>
    {count === total ? label : `${label} ${count} of ${total}`}
  </Button>;
}

export function DiscoveryView({
  onOpenManagedReleases,
  interactiveOnly = false,
  discoverRequest,
}: {
  readonly onOpenManagedReleases?: (item: ManagedMediaItem) => void;
  readonly interactiveOnly?: boolean;
  /** Fills the title field and searches once, for example from `#/admin/media/discover?q=`. */
  readonly discoverRequest?: { readonly query?: string; readonly kind?: "movie" | "series" };
}) {
  return (
    <Stack gap="lg">
      <MediaManagementPanel mode="discover" onOpenManagedReleases={onOpenManagedReleases} interactiveOnly={interactiveOnly} discoverRequest={discoverRequest} />
    </Stack>
  );
}

export function ManagedTitlesControl({
  releaseTarget,
  onReleaseTargetOpened,
}: {
  readonly releaseTarget?: ManagedReleaseTarget | null;
  readonly onReleaseTargetOpened?: () => void;
}) {
  return (
    <MediaManagementPanel
      mode="managed"
      releaseTarget={releaseTarget}
      onReleaseTargetOpened={onReleaseTargetOpened}
    />
  );
}

const METADATA_MODES = {
  hosted: {
    label: "Hosted by Tantalar",
    // The gateway sees the caller's IP for rate limits; it does not forward that IP to TMDB.
    // Artwork and images are fetched directly from image.tmdb.org.
    help: "Tantalar sends your searches to TMDB, so only Tantalar sees your server’s IP address for searches. Artwork and images load directly from TMDB.",
  },
  direct: {
    label: "Your TMDB key",
    help: "This server sends metadata requests directly to TMDB with your key. Tantalar's metadata service receives nothing.",
  },
  fixture: {
    label: "Test data",
    help: "Metadata comes from built-in test data. Nothing leaves this server.",
  },
} as const;

const METADATA_STATES = {
  ready: { label: "Connected", tone: "success" },
  "rate-limited": { label: "Rate limited", tone: "warning" },
  unavailable: { label: "Unavailable", tone: "danger" },
} as const;

function languageName(locale: string): string {
  try {
    const name = new Intl.DisplayNames([locale], { type: "language" }).of(locale);
    return name && name !== locale ? `${name} · ${locale}` : locale;
  } catch {
    return locale;
  }
}

export function MetadataControl() {
  const status = useQuery({ queryKey: ["admin", "media", "metadata"], queryFn: api.metadataStatus, retry: false });
  const [apiKey, setApiKey] = useState("");
  const [keyFormOpen, setKeyFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice, noticeSeverity, noticeRevision] = useActionFeedback();

  const configure = async (credential: string) => {
    setSaving(true);
    setNotice(null);
    try {
      const next = await api.configureMetadata(credential);
      setApiKey("");
      setKeyFormOpen(false);
      status.refetch();
      setNotice(next.mode === "direct" ? "Direct TMDB access enabled." : "Hosted metadata access enabled.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Metadata access could not be changed.", "error");
    } finally {
      setSaving(false);
    }
  };

  const data = status.data;
  const mode = data ? METADATA_MODES[data.mode] : null;
  const state = data ? METADATA_STATES[data.state] : null;
  const ownKey = data?.directKeyConfigured ?? false;

  return (
    <Stack gap="md" className="tantalar-metadata-settings" data-testid="metadata-settings">
      <section className="tantalar-settings-panel" aria-labelledby="metadata-provider-heading">
        <div className="tantalar-settings-panel__head">
          <h2 id="metadata-provider-heading">TMDB</h2>
          {state ? <StatusIndicator tone={state.tone} data-testid="metadata-state">{state.label}</StatusIndicator> : null}
        </div>
        {status.isLoading ? <div className="tantalar-settings-panel__body"><LoadState label="Loading metadata status" /></div> : null}
        {status.isError ? <div className="tantalar-settings-panel__body"><ErrorState message={(status.error as Error).message} retry={() => void status.refetch()} /></div> : null}
        {data && mode ? (
          <dl className="tantalar-settings-rows">
            <div className="tantalar-settings-row">
              <dt>Mode</dt>
              <dd><span data-testid="metadata-mode">{mode.label}</span><p className="tantalar-settings-help">{mode.help}</p></dd>
            </div>
            <div className="tantalar-settings-row">
              <dt>Language</dt>
              <dd>{data.locale ? languageName(data.locale) : "Provider default"}</dd>
            </div>
            <div className="tantalar-settings-row">
              <dt>Own TMDB key</dt>
              <dd>
                <span data-testid="metadata-key">{ownKey ? "In use" : "Not set"}</span>
                <p className="tantalar-settings-help">
                  {ownKey
                    ? "The server stores your key and never returns it to the browser."
                    : "Optional. Use it if this installation needs its own TMDB quota or must not use Tantalar's metadata service."}
                </p>
                {keyFormOpen ? (
                  <Stack component="form" gap="sm" mt={4} onSubmit={(event) => { event.preventDefault(); void configure(apiKey.trim()); }}>
                    <PasswordInput
                      label="TMDB API key"
                      description="Use the v3 API key from your TMDB account settings."
                      value={apiKey}
                      onChange={(event) => setApiKey(event.currentTarget.value)}
                      autoComplete="off"
                      maw={420}
                      autoFocus
                    />
                    <Group gap="xs">
                      <Button type="submit" size="compact-sm" loading={saving} disabled={!apiKey.trim()}>Save key</Button>
                      <Button type="button" size="compact-sm" variant="default" disabled={saving} onClick={() => { setKeyFormOpen(false); setApiKey(""); }}>Cancel</Button>
                    </Group>
                  </Stack>
                ) : (
                  <Group gap="xs" mt={4}>
                    <Button variant="default" size="compact-sm" onClick={() => setKeyFormOpen(true)}>
                      {ownKey ? "Replace key" : "Use my own TMDB key"}
                    </Button>
                    {ownKey ? (
                      <Button type="button" variant="default" size="compact-sm" loading={saving} onClick={() => void configure("")}>Use hosted access</Button>
                    ) : null}
                  </Group>
                )}
                <ActionNotice message={notice} title="Metadata settings" severity={noticeSeverity} revision={noticeRevision} />
              </dd>
            </div>
          </dl>
        ) : null}
        <div className="tantalar-settings-panel__foot">
          <p className="tantalar-settings-attribution">
            Metadata provided by <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">TMDB</a>. Tantalar is not endorsed or certified by TMDB.
          </p>
        </div>
      </section>
    </Stack>
  );
}

export type AcquisitionSection = "indexers" | "usenet" | "torrent" | "vpn" | "downloads";
export type DownloadTab = "queue" | "history" | "wanted" | "settings";

export function AcquisitionControl({
  adminId,
  issue,
  downloadId,
  onDownloadClose,
  activeSection = "indexers",
  downloadTab = "queue",
  onDownloadTabChange,
  onSearchManagedReleases,
  onSectionChange,
}: {
  readonly adminId: string | null;
  /** Open issue that the sidebar badge names. */
  readonly issue?: string;
  /** Download that the address names. The queue then shows only that one. */
  readonly downloadId?: string;
  readonly onDownloadClose?: () => void;
  readonly activeSection?: AcquisitionSection;
  readonly downloadTab?: DownloadTab;
  readonly onDownloadTabChange?: (tab?: Exclude<DownloadTab, "queue">) => void;
  readonly onSearchManagedReleases?: (target: ManagedReleaseTarget) => void;
  readonly onSectionChange?: (section: AcquisitionSection) => void;
}) {
  const [active, setActive] = useState<AcquisitionSection>(activeSection);
  useEffect(() => setActive(activeSection), [activeSection]);
  // Without a route callback the Downloads tabs keep their own state.
  const [localDownloadTab, setLocalDownloadTab] = useState<DownloadTab>("queue");
  const currentDownloadTab = onDownloadTabChange ? downloadTab : localDownloadTab;
  // Opening an issue fills the search with the release name, so a row on a later page shows too.
  const [shownDownload, setShownDownload] = useState<{ tab: DownloadTab; title: string; revision: number } | null>(null);
  useEffect(() => {
    setShownDownload(current => active === "downloads" && !downloadId && current?.tab === currentDownloadTab ? current : null);
  }, [active, currentDownloadTab, downloadId]);
  const openDownloadTab = (next: DownloadTab) => {
    setLocalDownloadTab(next);
    onDownloadTabChange?.(next === "queue" ? undefined : next);
  };
  const openSection = (next: AcquisitionSection) => {
    setActive(next);
    onSectionChange?.(next);
  };
  const tabs = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = tabs.current;
    const tab = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (list && tab && list.scrollWidth > list.clientWidth) {
      list.scrollLeft = tab.offsetLeft - (list.clientWidth - tab.offsetWidth) / 2;
    }
  }, [active]);

  const searchReleases = (target: ManagedReleaseTarget) => {
    onSearchManagedReleases?.(target);
  };

  return (
    <Tabs
      value={active}
      onChange={(value) => {
        openSection(value === "usenet" || value === "torrent" || value === "vpn" || value === "downloads"
          ? value
          : "indexers");
      }}
      keepMounted={false}
      data-testid="acquisition-control"
    >
      <Tabs.List ref={tabs} className="tantalar-acquisition-tabs" aria-label="Acquisition setup and operations">
        <Tabs.Tab value="indexers">Indexers</Tabs.Tab>
        <Tabs.Tab value="usenet">Usenet</Tabs.Tab>
        <Tabs.Tab value="torrent">Torrents</Tabs.Tab>
        <Tabs.Tab value="vpn">VPN</Tabs.Tab>
        <Tabs.Tab value="downloads">Downloads</Tabs.Tab>
      </Tabs.List>
      <ErrorBoundary resetKey={active ?? ""} title="This acquisition section could not be displayed">
        {/* Setup tabs keep a form-width column. The page column stays the same for every tab, so the title and tabs never move. */}
        <Tabs.Panel value="indexers" pt="md" className="tantalar-acquisition-setup"><IndexersPanel /></Tabs.Panel>
        <Tabs.Panel value="usenet" pt="md" className="tantalar-acquisition-setup"><DownloadAppPanel module="usenet" addForm={<AddDownloadForm module="usenet" />}><ModuleSetupPanel module="usenet" /></DownloadAppPanel></Tabs.Panel>
        <Tabs.Panel value="torrent" pt="md" className="tantalar-acquisition-setup"><DownloadAppPanel module="torrent" addForm={<AddDownloadForm module="torrent" />}><ModuleSetupPanel module="torrent" /></DownloadAppPanel></Tabs.Panel>
        <Tabs.Panel value="vpn" pt="md" className="tantalar-acquisition-setup"><ModuleSetupPanel module="vpn" /></Tabs.Panel>
        <Tabs.Panel value="downloads" pt="md">
          <IssuePanel area="downloads" issue={issue} onShowDownload={(item) => {
            const tab = item.kind === "failed" ? "history" : "queue";
            setShownDownload((current) => ({ tab, title: item.source, revision: (current?.revision ?? 0) + 1 }));
            openDownloadTab(tab);
          }} />
          {/* Speed and usage history belong to the queue views, not to the limits form or to one download. */}
          {currentDownloadTab === "settings" || downloadId ? null : <DownloadUsage />}
          <Tabs keepMounted={false} value={currentDownloadTab}
            onChange={value => {
              setShownDownload(null);
              openDownloadTab(value === "history" || value === "wanted" || value === "settings" ? value : "queue");
            }}>
            <Tabs.List aria-label="Download operations">
              <Tabs.Tab value="queue">Queue</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
              <Tabs.Tab value="wanted">Wanted</Tabs.Tab>
              <Tabs.Tab value="settings">Settings</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="queue" pt="md"><QueueView key={downloadId ?? "all"} adminId={adminId} downloadId={downloadId} onDownloadClose={onDownloadClose} show={!downloadId && shownDownload?.tab === currentDownloadTab ? shownDownload : null} onSearchReleases={onSearchManagedReleases ? searchReleases : undefined} /></Tabs.Panel>
            <Tabs.Panel value="history" pt="md"><QueueView history adminId={adminId} show={!downloadId && shownDownload?.tab === currentDownloadTab ? shownDownload : null} onSearchReleases={onSearchManagedReleases ? searchReleases : undefined} /></Tabs.Panel>
            <Tabs.Panel value="wanted" pt="md"><WantedView adminId={adminId} onSearchReleases={searchReleases} /></Tabs.Panel>
            <Tabs.Panel value="settings" pt="md"><DownloadSettings onOpenSetup={openSection} /></Tabs.Panel>
          </Tabs>
        </Tabs.Panel>
      </ErrorBoundary>
    </Tabs>
  );
}

function formatPlaybackTime(value: number): string {
  const total = Math.max(0, Math.floor(value / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function formatPlaybackBytes(value: number | null): string {
  if (value === null) return "Unavailable";
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** The FFmpeg methods for which Tantalar has an H.264 encoder. FFmpeg also reports methods that only decode or filter. */
const hasGpuEncoder = (method: string) => ["cuda", "nvenc", "nvidia", "qsv", "vaapi", "videotoolbox"].includes(method.toLowerCase());

/** Library items that the compatibility check offers for one search. */
const PLAYBACK_CHECK_ITEMS = 50;
const playbackItemName = (item: LibraryItem) => [
  item.title,
  item.episode ? `${item.episode.episodeKey} · ${item.episode.title}` : item.year ? `(${item.year})` : "",
].filter(Boolean).join(item.episode ? " · " : " ");

export function PlaybackControl({ onOpenTrace }: { readonly onOpenTrace?: () => void } = {}) {
  const query = useQuery({
    queryKey: ["admin", "playback"],
    queryFn: ({ signal }) => api.playbackAdmin({ signal }),
    retry: false,
    refetchInterval: 2_000,
    refetchIntervalInBackground: false,
  });
  const [draft, setDraft] = useState<PlaybackPolicy | null>(null);
  const [checked, setChecked] = useState<{ value: string; label: string } | null>(null);
  const [itemSearch, setItemSearch] = useState("");
  // The name of the selected item is not a search: the list then shows the first titles again.
  const [search] = useDebouncedValue(itemSearch === checked?.label ? "" : itemSearch.trim(), 250);
  const catalog = useQuery({
    queryKey: ["library", "playback-check", search],
    queryFn: ({ signal }) => api.browsePage({ ...initialExplorerQuery, search, pageSize: PLAYBACK_CHECK_ITEMS }, signal),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const items = (catalog.data?.items ?? []).map(item => ({ value: item.fileId, label: playbackItemName(item) }));
  const [previewNetwork, setPreviewNetwork] = useState<"local" | "remote">("local");
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.previewPlaybackDecision>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshStale, setRefreshStale] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [stopRequest, setStopRequest] = useState<{ sessionId: string; transcodeOnly: boolean } | null>(null);

  useEffect(() => { setRefreshStale(false); }, [query.dataUpdatedAt]);
  useEffect(() => {
    if (query.data?.policy) setDraft((current) => current ?? query.data.policy);
  }, [query.data?.policy]);
  useEffect(() => {
    const first = catalog.data?.items[0];
    if (first) setChecked((current) => current ?? { value: first.fileId, label: playbackItemName(first) });
  }, [catalog.data?.items]);

  if (query.isError) return <ErrorState message={(query.error as Error).message} retry={() => void query.refetch()} />;
  // Each poll after a failed first load starts as pending again. Keep the error, so it does not blink.
  if (query.isPending && query.errorUpdateCount > 0) return <ErrorState message="Playback administration did not answer." retry={() => void query.refetch()} />;
  if (query.isPending || !draft) return <LoadState label="Loading playback administration…" />;

  const snapshot = query.data;
  const active = snapshot.sessions.filter((session) => session.state !== "ended");
  const accelerations = snapshot.probe.hardwareAcceleration.filter(hasGpuEncoder);
  // An older saved value stays visible until the administrator chooses another one.
  const savedAcceleration = ["auto", "software", ...accelerations].includes(snapshot.policy.hardwareAcceleration) ? null : snapshot.policy.hardwareAcceleration;
  const updateDraft = <K extends keyof PlaybackPolicy>(key: K, value: PlaybackPolicy[K]) => {
    setDraft((current) => current ? { ...current, [key]: value } : current);
  };
  const refreshAfterAction = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const refreshed = await Promise.race([
        query.refetch().then(result => !result.isError),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 3000); }),
      ]);
      setRefreshStale(!refreshed);
    } finally { clearTimeout(timer); }
  };
  const applyPolicy = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await api.updatePlaybackPolicy(draft);
      setDraft(result.policy);
      setNotice({ tone: "success", text: "Playback policy saved. New sessions use it immediately." });
      await refreshAfterAction();
    } catch (error) {
      setNotice({ tone: "error", text: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    if (!stopRequest) return;
    const { sessionId, transcodeOnly } = stopRequest;
    setBusy(true);
    setNotice(null);
    try {
      await api.stopPlaybackSession(sessionId, transcodeOnly);
      setStopRequest(null);
      setNotice({ tone: "success", text: transcodeOnly ? "Transcode stopped." : "Playback session stopped." });
      await refreshAfterAction();
    } catch (error) {
      setNotice({ tone: "error", text: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack gap="lg" className="playback-control" data-testid="playback-control">
      <div className="playback-toolbar">
        <Group gap="xs" align="baseline"><Title order={2}>{active.length} active {active.length === 1 ? "session" : "sessions"}</Title><Text component="span" size="sm" c="dimmed">{active.filter((session) => session.workerAlive).length} transcoding</Text></Group>
        <Group gap="xs">
          {snapshot.probe.available ? null : <StatusIndicator tone="danger">FFmpeg check failed</StatusIndicator>}
          <Button variant="default" size="compact-sm" onClick={() => void query.refetch()}>Refresh</Button>
        </Group>
      </div>

      <ActionNotice message={notice?.text} title="Playback" severity={notice?.tone} />
      <Text role="status" size="sm" c="dimmed" className="playback-stale">{refreshStale ? "Playback data may be stale. The latest data will appear when the refresh completes." : ""}</Text>

      <GpuMonitor snapshot={snapshot} />

      <section className="playback-section" aria-labelledby="playback-sessions-heading">
        <Group justify="space-between" align="end">
          <Title order={3} id="playback-sessions-heading">Sessions</Title>
          {onOpenTrace ? <Button variant="subtle" size="compact-sm" onClick={onOpenTrace}>Open Trace</Button> : null}
        </Group>
        <DenseGrid testId="playback-sessions-grid" ariaLabel="Playback sessions" data={snapshot.sessions} rowTestId={session => `playback-session-${session.sessionId}`} emptyMessage="No playback sessions."
          filters={[{ id: "state", label: "States", options: [...new Set(snapshot.sessions.map(session => session.state))].map(value => ({ value, label: value })) }]}
          columns={[
            { id: "title", header: "Title", accessorKey: "title", size: 250 },
            { id: "viewer", header: "Viewer", accessorKey: "viewer", size: 120 },
            { id: "client", header: "Client", accessorKey: "client", size: 180 },
            { id: "mode", header: "Mode", accessorKey: "mode", size: 80 },
            { id: "positionMs", header: "Position", accessorKey: "positionMs", size: 160, cell: ({ row }) => `${formatPlaybackTime(row.original.positionMs)} / ${formatPlaybackTime(row.original.durationMs)}`, meta: { dataType: "number" } },
            { id: "state", header: "State", accessorKey: "state", size: 100 },
            { id: "actions", header: "Actions", enableHiding: false, size: 280, cell: ({ row }) => { const session = row.original; return <>                    {session.state === "ended" ? <Text size="xs" c="dimmed">Ended {session.endedAt ? new Date(session.endedAt).toLocaleTimeString() : "recently"}</Text> : (
                      <Group gap={4} wrap="nowrap">
                        {session.workerAlive ? <Button color="red" variant="subtle" size="compact-xs" disabled={busy} onClick={() => setStopRequest({ sessionId: session.sessionId, transcodeOnly: true })}>Stop transcode</Button> : null}
                        <Button color="red" variant="subtle" size="compact-xs" disabled={busy} onClick={() => setStopRequest({ sessionId: session.sessionId, transcodeOnly: false })}>Stop session</Button>
                      </Group>
                    )}</>; } },
          ]}
        />
      </section>

      <section className="playback-section playback-policy" aria-labelledby="playback-policy-heading">
        <Title order={3} id="playback-policy-heading">Playback policy</Title>
        <Text size="sm" c="dimmed">Changes apply to new sessions. Current streams keep their existing settings.</Text>
        <div className="playback-policy__toggle">
          <Switch label="Prefer direct play" checked={draft.preferDirectPlay} onChange={(event) => updateDraft("preferDirectPlay", event.currentTarget.checked)} />
        </div>
        <SimpleGrid cols={{ base: 1, sm: 2 }} mt="md">
          <NumberInput label="Local bitrate ceiling (kbps)" description="Converted video stays below this limit. After you change it, larger files are converted too." min={500} max={200_000} step={500} value={draft.localBitrateKbps} onChange={(value) => updateDraft("localBitrateKbps", Number(value))} />
          <NumberInput label="Remote bitrate ceiling (kbps)" description="Converted video stays below this limit. After you change it, larger files are converted too." min={500} max={200_000} step={500} value={draft.remoteBitrateKbps} onChange={(value) => updateDraft("remoteBitrateKbps", Number(value))} />
          <NumberInput label="Maximum concurrent transcodes" min={1} max={32} value={draft.maxConcurrentTranscodes} onChange={(value) => updateDraft("maxConcurrentTranscodes", Number(value))} />
          <NativeSelect label="Hardware acceleration" value={draft.hardwareAcceleration} data={[
            { value: "auto", label: "Automatic safe default" },
            { value: "software", label: "Software only" },
            ...accelerations.map((value) => ({ value, label: value })),
            ...(savedAcceleration ? [{ value: savedAcceleration, label: hasGpuEncoder(savedAcceleration) ? savedAcceleration : `${savedAcceleration} (no encoder)` }] : []),
          ]} description={draft.hardwareAcceleration === savedAcceleration && !hasGpuEncoder(savedAcceleration)
            ? `Tantalar has no encoder for ${savedAcceleration}, so it does not encode video with the GPU. Choose another option.` : undefined}
            onChange={(event) => updateDraft("hardwareAcceleration", event.currentTarget.value)} />
          <NativeSelect label="Subtitle handling" value={draft.subtitleMode} data={[
            { value: "manual", label: "Viewer chooses" },
            { value: "always", label: "Prefer saved language" },
            { value: "off", label: "Off by default" },
          ]} onChange={(event) => updateDraft("subtitleMode", event.currentTarget.value as PlaybackPolicy["subtitleMode"])} />
          <TextInput label="Default audio language" value={draft.defaultAudioLanguage} onChange={(event) => updateDraft("defaultAudioLanguage", event.currentTarget.value)} />
          <TextInput label="Default subtitle language" value={draft.defaultSubtitleLanguage} onChange={(event) => updateDraft("defaultSubtitleLanguage", event.currentTarget.value)} />
          <NumberInput label="Idle session timeout (seconds)" min={10} max={86_400} value={draft.idleTimeoutMs / 1000} onChange={(value) => updateDraft("idleTimeoutMs", Number(value) * 1000)} />
          <NumberInput label="Transcode cache limit for each stream (GB)" description="Each stream can use this much disk space. For a larger film, the web player keeps only the part around the viewer. In Jellyfin and Emby apps, AirPlay, and older iPhones, the stream stops." min={0.25} max={1024} decimalScale={2} value={draft.transcodeCacheMaxBytes / 1024 / 1024 / 1024} onChange={(value) => updateDraft("transcodeCacheMaxBytes", Math.round(Number(value) * 1024 * 1024 * 1024))} />
        </SimpleGrid>
        <Group className="playback-policy__actions" mt="md" justify="space-between">
          <Text size="xs" c="dimmed">{formatPlaybackBytes(snapshot.storage.freeBytes)} free on the contained Tantalar data volume.</Text>
          <Button disabled={busy || !snapshot.probe.available} loading={busy} onClick={() => void applyPolicy()}>Apply policy</Button>
        </Group>
        {!snapshot.probe.available ? <Text role="alert" size="sm" c="red" mt="xs">{ffmpegAdvice(snapshot.probe.status)}</Text> : null}
      </section>

      <section className="playback-section playback-check" aria-labelledby="playback-preview-heading">
        <Title order={3} id="playback-preview-heading">Playback compatibility check</Title>
        <Text size="sm" c="dimmed">Check whether Tantalar will direct play or transcode a title. This does not start playback.</Text>
        <Group className="playback-check__controls" mt="md" align="end" grow>
          <Select label="Catalog item" placeholder="Search your library" searchable allowDeselect={false} value={checked?.value ?? null}
            data={checked && !items.some(item => item.value === checked.value) ? [checked, ...items] : items} filter={({ options }) => options}
            searchValue={itemSearch} onSearchChange={setItemSearch} onFocus={event => event.currentTarget.select()} onChange={(value, option) => { if (value) setChecked({ value, label: option.label }); }}
            nothingFoundMessage={catalog.isError ? "The titles did not load." : catalog.isFetching ? "Searching…" : "No matching titles."} />
          <NativeSelect label="Client network" value={previewNetwork} data={[{ value: "local", label: "Local" }, { value: "remote", label: "Remote" }]} onChange={(event) => setPreviewNetwork(event.currentTarget.value as "local" | "remote")} />
          <Button variant="default" disabled={!checked || busy} onClick={() => void api.previewPlaybackDecision(checked!.value, previewNetwork).then(setPreview).catch((error: Error) => setNotice({ tone: "error", text: error.message }))}>Check playback</Button>
        </Group>
        {preview ? (
          <dl className="playback-preview" aria-live="polite">
            <div><dt>Decision</dt><dd>{preview.mode === "direct" ? "Direct play" : "HLS transcode"}</dd></div>
            <div><dt>Reason</dt><dd>{preview.reason}</dd></div>
            <div><dt>Video</dt><dd>{videoPlan(preview.video)}</dd></div>
            <div><dt>Audio</dt><dd>{preview.audio}</dd></div>
            <div><dt>Applied ceiling</dt><dd className="playback-number">{preview.maxBitrateKbps.toLocaleString()} kbps</dd></div>
          </dl>
        ) : null}
      </section>

      <section className="playback-advanced" aria-label="FFmpeg details">
        <Disclosure label="FFmpeg details">
          <dl className="tantalar-settings-rows playback-advanced__details">
            <div className="tantalar-settings-row"><dt>Version</dt><dd className="tantalar-settings-mono">{snapshot.probe.version ?? "FFmpeg is unavailable."}</dd></div>
            <div className="tantalar-settings-row"><dt>Hardware acceleration</dt><dd>{snapshot.probe.hardwareAcceleration.join(", ") || "None reported"}</dd></div>
            <div className="tantalar-settings-row"><dt>Encoders</dt><dd>{snapshot.probe.encoders.join(", ") || "None reported"}</dd></div>
          </dl>
        </Disclosure>
      </section>
    <ConfirmDialog
        opened={stopRequest !== null}
        title={stopRequest?.transcodeOnly ? "Stop this transcode?" : "Stop this playback session?"}
        confirmLabel={stopRequest?.transcodeOnly ? "Stop transcode" : "Stop session"}
        cancelLabel="Keep playing"
        busy={busy}
        error={stopRequest && notice?.tone === "error" ? notice.text : undefined}
        onCancel={() => setStopRequest(null)}
        onConfirm={() => void stop()}
      >
        {stopRequest?.transcodeOnly ? "This stops the transcode and ends its playback session. The viewer must start playback again." : "This ends the playback session. The viewer must start playback again."}
      </ConfirmDialog>
    </Stack>
  );
}

const AUTOMATION_NAMES: Record<string, string> = {
  "dev.tantalar.plugin.series": "Series monitoring",
  "dev.tantalar.plugin.movies": "Movie monitoring",
};

export function AutomationControl() {
  const query = useQuery({ queryKey: ["admin", "plugins"], queryFn: api.plugins, retry: false });
  if (query.isPending) return <LoadState label="Checking automation modules…" />;
  if (query.isError) return <ErrorState message={(query.error as Error).message} retry={() => void query.refetch()} />;

  const providers = query.data.plugins.filter((plugin) =>
    plugin.manifest.provides.some((capability) => capability.startsWith("dev.tantalar.capability.automation.")),
  );
  return (
    <Stack gap="md" data-testid="automation-control">
      <Alert color="blue" title="Automation means rules and scheduled work">
        Activity and audit records belong in their own logs. This area will control what Tantalar monitors, when it searches and how it reacts.
      </Alert>
      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        <Paper withBorder p="lg" radius="md">
          <Group justify="space-between"><Title order={3}>Rule providers</Title><Text size="sm" c="dimmed">{providers.length}</Text></Group>
          {providers.length === 0 ? (
            <Text c="dimmed" mt="sm">No movie or series automation provider is mounted.</Text>
          ) : (
            <Stack gap="xs" mt="sm">
              {providers.map((plugin) => (
                <Group key={plugin.manifest.id} justify="space-between">
                  <Text>{AUTOMATION_NAMES[plugin.manifest.id] ?? plugin.manifest.id}</Text>
                  <StatusIndicator tone={plugin.state === "healthy" || plugin.state === "running" ? "success" : "warning"}>{plugin.state}</StatusIndicator>
                </Group>
              ))}
            </Stack>
          )}
        </Paper>
        <Paper withBorder p="lg" radius="md">
          <Title order={3}>Scheduled work</Title>
          <Text component="div" mt="sm"><StatusIndicator tone="neutral">Not configurable</StatusIndicator></Text>
          <Text c="dimmed" mt="sm">The runtime scheduler runs internally, but this alpha has no API for viewing or editing schedules.</Text>
        </Paper>
      </SimpleGrid>
      <Paper className="tantalar-honest-state" withBorder p="lg" radius="md">
        <Title order={4}>Rule editor not available yet</Title>
        <Text c="dimmed" mt={6}>Monitoring rules, search intervals, retries and upgrade policies need a dedicated runtime contract before the interface can edit them safely.</Text>
      </Paper>
    </Stack>
  );
}
