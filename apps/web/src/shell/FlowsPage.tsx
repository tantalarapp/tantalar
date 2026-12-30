/**
 * Visual Flows: operational list of flows and the entry point to the
 * editor. The list is server-backed: search, filters, sort
 * and paging all run in `GET /api/v1/flows`.
 */
import { useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ActionIcon, Alert, Button, Group, Menu, Select, Skeleton, Stack, Text } from "@mantine/core";
import type { ColumnDef } from "@tanstack/react-table";
import type { FlowCatalog, FlowKind, FlowSummary } from "@tantalar/contracts";
import { IconBolt, IconChevronDown, IconClock, IconFlask, IconSliderHorizontal3, IconPauseCircle, IconPlayCircle, IconPlus, IconTrash } from "symbols-react";
import { api, type FlowListParams } from "../api";
import { DenseGrid, initialExplorerQuery, type ExplorerQuery } from "../admin/DenseGrid";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { SegmentedSwitch } from "../components/SegmentedSwitch";
import { FlowEditor, StatusPill, runStatus } from "./FlowEditor";
import { STARTER_TEMPLATES, emptyDraft, shortEventType, type FlowDraft } from "./flow-model";
import "./flows.css";

type View =
  | { mode: "list" }
  | { mode: "edit"; id: string | null; draft?: FlowDraft; autoRun?: boolean; key: number };

const SORTS: Record<string, FlowListParams["sort"]> = { name: "name", updatedAt: "updatedAt", lastRunAt: "lastRunAt", runs7d: "runs7d" };

function formatMs(ms: number | null): string {
  if (ms === null) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** Compact date for narrow cells; the full date is in the cell title. */
function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
}

function fullDate(value: string | null): string | undefined {
  return value ? new Date(value).toLocaleString() : undefined;
}

/** Read-only summary of the host policy from YAML or the environment. */
function PolicyStrip({ catalog }: { catalog: FlowCatalog | undefined }) {
  if (!catalog) return <Skeleton height={36} />;
  const http = catalog.policy.http;
  const scripts = catalog.policy.scripts;
  return (
    <section className="flow-policy-strip" aria-label="Server flow policy" data-testid="flow-policy-strip">
      <Text size="xs" c="dimmed" title="Set flows.http.allowHosts and flows.scripts.enabled in the server configuration.">Server policy</Text>
      <StatusPill tone={http.enabled ? "success" : "neutral"}>HTTP allowlist: {http.enabled ? `${http.allowHosts.length} ${http.allowHosts.length === 1 ? "host" : "hosts"}` : "off"}</StatusPill>
      <StatusPill tone={scripts.enabled ? "success" : "neutral"}>Scripts: {scripts.enabled ? `on (${scripts.availableScripts.length} ${scripts.availableScripts.length === 1 ? "script" : "scripts"})` : "off"}</StatusPill>
    </section>
  );
}

function TemplateMenu({ onPick }: { onPick: (draft: FlowDraft) => void }) {
  return (
    <Menu position="bottom-end" shadow="sm">
      <Menu.Target>
        <Button variant="default" rightSection={<IconChevronDown width={10} height={10} fill="currentColor" aria-hidden="true" />}>From template</Button>
      </Menu.Target>
      <Menu.Dropdown>
        {STARTER_TEMPLATES.map(template => <Menu.Item key={template.id} onClick={() => onPick(template.draft())}>{template.name}</Menu.Item>)}
      </Menu.Dropdown>
    </Menu>
  );
}

function EmptyState({ onPick }: { onPick: (draft: FlowDraft) => void }) {
  return (
    <section className="flow-empty" aria-labelledby="flow-empty-title" data-testid="flows-empty">
      <Text id="flow-empty-title" fw={500}>No flows yet</Text>
      <Text size="sm" c="dimmed" maw="60ch">A flow runs steps when an event happens or on a schedule. Start from a template, test it with a sample event, then enable it.</Text>
      <div className="flow-templates">
        {STARTER_TEMPLATES.map(template => (
          <button key={template.id} type="button" className="flow-template" onClick={() => onPick(template.draft())} aria-label={`Start from template: ${template.name}`}>
            <span className="flow-template__name">{template.name}</span>
            <span className="flow-template__summary">{template.summary}</span>
          </button>
        ))}
      </div>
      <Button variant="subtle" size="compact-sm" className="flow-empty__blank" onClick={() => onPick(emptyDraft())}>Start with an empty flow</Button>
    </section>
  );
}

function RowActions({ flow, busy, onTest, onToggle, onAskDelete }: {
  flow: FlowSummary;
  busy: boolean;
  onTest: () => void;
  onToggle: () => void;
  onAskDelete: () => void;
}) {
  return (
    <Group gap={4} wrap="nowrap" className="flow-row-actions">
      <ActionIcon variant="subtle" color="gray" onClick={onTest} aria-label={`Test run ${flow.name}`} title="Test run"><IconFlask width={14} height={14} fill="currentColor" aria-hidden="true" /></ActionIcon>
      <ActionIcon variant="subtle" color="gray" disabled={busy} onClick={onToggle} aria-label={`${flow.enabled ? "Pause" : "Enable"} ${flow.name}`} title={flow.enabled ? "Pause" : "Enable"}>
        {flow.enabled ? <IconPauseCircle width={14} height={14} fill="currentColor" aria-hidden="true" /> : <IconPlayCircle width={14} height={14} fill="currentColor" aria-hidden="true" />}
      </ActionIcon>
      <ActionIcon variant="subtle" color="red" disabled={busy} onClick={onAskDelete} aria-label={`Delete ${flow.name}`} title="Delete"><IconTrash width={14} height={14} fill="currentColor" aria-hidden="true" /></ActionIcon>
    </Group>
  );
}

function FlowsList({ catalog, onOpen }: { catalog: FlowCatalog | undefined; onOpen: (view: Omit<Extract<View, { mode: "edit" }>, "key" | "mode">) => void }) {
  const client = useQueryClient();
  const [showOptions, setShowOptions] = useState(false);
  const [query, setQuery] = useState<ExplorerQuery>(initialExplorerQuery);
  const [status, setStatus] = useState<"" | "enabled" | "paused">("");
  const [kind, setKind] = useState<"" | FlowKind>("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [message, setMessage, severity, revision] = useActionFeedback();
  const params: FlowListParams = {
    search: query.search.trim() || undefined,
    status: status || undefined,
    kind: kind || undefined,
    sort: SORTS[query.sort],
    dir: query.sort ? (query.desc ? "desc" : "asc") : undefined,
    page: query.page,
    pageSize: query.pageSize,
  };
  const flows = useQuery({ queryKey: ["flows", "list", params], queryFn: () => api.flows(params), placeholderData: keepPreviousData });
  const filtered = Boolean(params.search || status || kind);
  // Phones start in the List layout: one card per flow, no sideways table.
  const [narrow] = useState(() => typeof window.matchMedia === "function" && window.matchMedia("(max-width: 599px)").matches);

  // Cells are components to the grid: keep them stable so rows do not remount on every render.
  const handlers = useRef({ onOpen, act });
  handlers.current = { onOpen, act };

  async function act(flow: FlowSummary, work: () => Promise<unknown>, success: string) {
    setBusyId(flow.id);
    try {
      await work();
      setMessage(success);
      // The editor must not open an older copy of this flow.
      await client.invalidateQueries({ queryKey: ["flows", "detail", flow.id] });
      await client.invalidateQueries({ queryKey: ["flows", "list"] });
    } catch (error) {
      setMessage((error as Error).message, "error");
    } finally {
      setBusyId(null);
    }
  }

  const columns = useMemo<ColumnDef<FlowSummary, unknown>[]>(() => {
    const onOpen: typeof handlers.current.onOpen = view => handlers.current.onOpen(view);
    const act: typeof handlers.current.act = (...args) => handlers.current.act(...args);
    return [
    {
      id: "name", header: "Name", accessorKey: "name", size: 236, enableHiding: false,
      cell: ({ row: { original: flow } }) => <button type="button" className="flow-name-cell flow-open" aria-label={`Edit ${flow.name}`} title={`Edit ${flow.name}`} onClick={() => onOpen({ id: flow.id })}>
        <Text component="span" size="sm" fw={600} truncate>{flow.name}</Text>
        {flow.description ? <Text component="span" size="xs" c="dimmed" truncate>{flow.description}</Text> : null}
      </button>,
    },
    {
      id: "trigger", header: "Trigger", enableSorting: false, size: 168,
      accessorFn: flow => flow.triggerType === "trigger.event" ? shortEventType(flow.triggerDetail) : flow.triggerDetail,
      cell: ({ row: { original: flow } }) => {
        const Icon = flow.triggerType === "trigger.event" ? IconBolt : IconClock;
        return <span className="flow-trigger-cell"><Icon width={12} height={12} fill="currentColor" aria-hidden="true" /><span className="flow-mono flow-trigger-cell__text" title={flow.triggerDetail}>{flow.triggerType === "trigger.event" ? shortEventType(flow.triggerDetail) : flow.triggerDetail}</span></span>;
      },
    },
    {
      // A boolean accessor keeps the grid from applying its generic state labels.
      id: "enabled", header: "Status", accessorFn: flow => flow.enabled, enableSorting: false, size: 96,
      cell: ({ row: { original: flow } }) => <StatusPill tone={flow.enabled ? "success" : "neutral"} testId={`flow-status-${flow.id}`}>{flow.enabled ? "Enabled" : "Paused"}</StatusPill>,
    },
    { id: "updatedAt", header: "Updated", accessorKey: "updatedAt", size: 128, meta: { dataType: "time" }, cell: c => <span title={fullDate(c.getValue() as string)}>{formatDate(c.getValue() as string)}</span> },
    {
      id: "lastRunAt", header: "Last run", accessorKey: "lastRunAt", size: 128, meta: { dataType: "time" },
      cell: ({ row: { original: flow } }) => flow.lastRunAt
        ? <div className="flow-name-cell"><Text size="sm" truncate title={fullDate(flow.lastRunAt)}>{formatDate(flow.lastRunAt)}</Text>{flow.lastStatus ? <Text size="xs" c="dimmed" truncate>{runStatus({ status: flow.lastStatus }).label}</Text> : null}</div>
        : <Text size="sm" c="dimmed">Never</Text>,
    },
    {
      // The 7-day average duration shares this cell so the row actions stay on screen at 1280 px.
      id: "runs7d", header: "7d runs", accessorFn: flow => flow.metrics7d.runs, size: 88, meta: { dataType: "number" },
      cell: ({ row: { original: flow } }) => <div className="flow-name-cell"><Text size="sm">{flow.metrics7d.runs}{flow.metrics7d.failures ? ` · ${flow.metrics7d.failures} failed` : ""}</Text>{flow.metrics7d.averageDurationMs != null && <Text size="xs" c="dimmed">avg {formatMs(flow.metrics7d.averageDurationMs)}</Text>}</div>,
    },
    {
      id: "actions", header: "Actions", enableSorting: false, size: 116,
      cell: ({ row: { original: flow } }) => (
        <RowActions
          flow={flow}
          busy={busyId === flow.id}
          onTest={() => onOpen({ id: flow.id, autoRun: true })}
          onToggle={() => void act(flow, () => api.setFlowEnabled(flow.id, !flow.enabled), flow.enabled ? `${flow.name} paused.` : `${flow.name} enabled.`)}
          onAskDelete={() => setConfirmId(flow.id)}
        />
      ),
    },
  ];
  }, [busyId, setMessage]);
  const confirming = flows.data?.flows.find(flow => flow.id === confirmId) ?? null;

  // Placeholder data is the previous query's result, so it cannot prove the list is empty.
  const showEmpty = !filtered && !flows.isPlaceholderData && flows.data?.total === 0 && !flows.isError;
  return (
    <Stack gap="lg" className="flows-list" data-testid="flows-list" data-options={showOptions || undefined}>
      <ActionNotice message={message} title="Flows" severity={severity} revision={revision} />
      <Group justify="space-between" align="center" gap="sm">
        <header className="tantalar-page-heading"><h1>Flows</h1></header>
        <Group gap="xs">
          <TemplateMenu onPick={draft => onOpen({ id: null, draft })} />
          <Button leftSection={<IconPlus width={12} height={12} fill="currentColor" aria-hidden="true" />} onClick={() => onOpen({ id: null, draft: emptyDraft() })}>New flow</Button>
        </Group>
      </Group>
      {flows.isError ? (
        <Alert color="red" title="Flows unavailable" data-testid="flows-error">
          <Text size="sm">{(flows.error as Error).message}</Text>
          <Button mt="xs" size="compact-sm" variant="default" onClick={() => void flows.refetch()}>Retry</Button>
        </Alert>
      ) : showEmpty ? <EmptyState onPick={draft => onOpen({ id: null, draft })} /> : (
        <DenseGrid
          columns={columns}
          data={flows.data?.flows ?? []}
          total={flows.data?.total ?? 0}
          loading={flows.isPending}
          testId="flows-table"
          defaultView={narrow ? "list" : "details"}
          ariaLabel="Flows"
          onQueryChange={setQuery}
          paginationResetKey={`${status}:${kind}`}
          rowTestId={flow => `flow-row-${flow.id}`}
          emptyMessage="No flows match this search or these filters."
          toolbarStart={<>
            <SegmentedSwitch
              aria-label="Status filter"
              value={status || "all"}
              data={[{ value: "all", label: "All" }, { value: "enabled", label: "Enabled" }, { value: "paused", label: "Paused" }]}
              onChange={value => setStatus(value === "all" ? "" : value as "enabled" | "paused")}
            />
            <Select
              aria-label="Block kind filter"
              className="flow-kind-filter"
              allowDeselect={false}
              value={kind || "all"}
              data={[{ value: "all", label: "All block kinds" }, { value: "builtin", label: "Built-in only" }, { value: "http", label: "Uses HTTP" }, { value: "script", label: "Uses script" }]}
              onChange={value => setKind(!value || value === "all" ? "" : value as FlowKind)}
            />
            <Button className="flow-view-options" variant="default" aria-expanded={showOptions} leftSection={<IconSliderHorizontal3 width={16} height={16} fill="currentColor" aria-hidden="true" />} onClick={() => setShowOptions(open => !open)}>View options</Button>
          </>}
        />
      )}
      <PolicyStrip catalog={catalog} />
      <ConfirmDialog
        opened={confirming !== null}
        title={`Delete ${confirming?.name ?? "flow"}?`}
        confirmLabel="Delete flow"
        busy={confirming !== null && busyId === confirming.id}
        onCancel={() => setConfirmId(null)}
        onConfirm={() => { if (confirming) void act(confirming, () => api.deleteFlow(confirming.id), `${confirming.name} deleted.`).then(() => setConfirmId(null)); }}
      >
        This deletes the flow and its run history.
      </ConfirmDialog>
    </Stack>
  );
}

export function FlowsPage() {
  const [view, setView] = useState<View>({ mode: "list" });
  const catalog = useQuery({ queryKey: ["flows", "catalog"], queryFn: () => api.flowCatalog(), staleTime: 60_000 });
  if (view.mode === "edit") {
    return (
      <FlowEditor
        key={view.key}
        flowId={view.id}
        initialDraft={view.draft}
        catalog={catalog.data}
        autoRun={view.autoRun}
        onBack={() => setView({ mode: "list" })}
      />
    );
  }
  return (
    <>
      {catalog.isError ? <Alert color="yellow" title="Block catalog unavailable" mb="md">{(catalog.error as Error).message} <Button variant="subtle" size="compact-xs" onClick={() => void catalog.refetch()}>Retry</Button></Alert> : null}
      <FlowsList catalog={catalog.data} onOpen={next => setView({ mode: "edit", key: Date.now(), ...next })} />
    </>
  );
}
