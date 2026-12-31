/** Connected flow diagram, block settings and run inspector. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Button,
  Group,
  Menu,
  NumberInput,
  Select,
  Skeleton,
  Stack,
  Switch,
  Tabs,
  Text,
  TextInput,
  Textarea,
} from "@mantine/core";
import {
  FLOW_CONDITION_OPERATORS,
  FLOW_DOWNLOAD_CLIENTS,
  FLOW_HTTP_METHODS,
  FLOW_LIMITS,
  FLOW_RUNTIME_LIMITS,
  isCredentialHeaderName,
  isValidFlowSchedule,
  validateFlowDefinition,
  type FlowBlock,
  type FlowCatalog,
  type FlowCondition,
  type FlowConditionOperator,
  type FlowDefinition,
  type FlowDryRunSample,
  type FlowRecord,
  type FlowRunRecord,
  type FlowStepBlock,
  type FlowStepTrace,
  type FlowStepType,
  type FlowValidationIssue,
} from "@tantalar/contracts";
import { SegmentedSwitch } from "../components/SegmentedSwitch";
import { StatusIndicator } from "../components/StatusIndicator";
import {
  IconAppleTerminal,
  IconArrowClockwise,
  IconArrowLeft,
  IconArrowTriangleheadBranch,
  IconBolt,
  IconCheckmark,
  IconFlask,
  IconPencil,
  IconCheckmarkShield,
  IconChevronDown,
  IconChevronUp,
  IconClock,
  IconGlobe,
  IconHourglass,
  IconLink,
  IconPauseFill,
  IconPlayFill,
  IconPlus,
  IconTextBubble,
  IconTextDocument,
  IconTrash,
  type IconComponent,
} from "symbols-react";
import { FlowGrip, useFlowDrag, type PlaceBlock } from "./FlowDrag";
import { api, type ApiError } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { Disclosure } from "../components/Disclosure";
import {
  BLOCK_LABELS,
  OPERATOR_LABELS,
  SAMPLE_OPTIONS,
  appendBlock,
  appendBlocked,
  availableVariables,
  blockCount,
  blockIdForIssuePath,
  blockKind,
  createBlock,
  defaultSample,
  draftsEqual,
  findBlock,
  insertToken,
  moveBlock,
  moveBlockTo,
  nextStepId,
  parentIf,
  removeBlock,
  shortEventType,
  siblingPosition,
  templateParts,
  tokenLabel,
  updateBlock,
  type BlockTarget,
  type FlowDraft,
} from "./flow-model";

// ---- Small shared pieces -------------------------------------------------

export type Tone = "neutral" | "success" | "warning" | "danger" | "primary";

/** The shared tag in the colour of its tone. */
export function StatusPill({ tone, children, testId }: { tone: Tone; children: ReactNode; testId?: string }) {
  return <span className="tantalar-metadata-tag" data-tone={tone} data-testid={testId}>{children}</span>;
}

const BLOCK_ICONS: Record<FlowBlock["type"], IconComponent> = {
  "trigger.event": IconBolt,
  "trigger.schedule": IconClock,
  "logic.if": IconArrowTriangleheadBranch,
  "logic.delay": IconHourglass,
  "action.tantalar.library.rescan": IconArrowClockwise,
  "action.tantalar.metadata.refresh": IconTextDocument,
  "action.tantalar.downloads.pause": IconPauseFill,
  "action.tantalar.downloads.resume": IconPlayFill,
  "action.tantalar.webhook.send": IconLink,
  "action.tantalar.activity.note": IconTextBubble,
  "action.http": IconGlobe,
  "action.script": IconAppleTerminal,
};

function BlockIcon({ type }: { type: FlowBlock["type"] }) {
  const Icon = BLOCK_ICONS[type];
  return <span className="flow-block__icon" data-kind={blockKind(type)} aria-hidden="true"><Icon width={18} height={18} fill="currentColor" /></span>;
}

const CLIENT_LABELS: Record<string, string> = { all: "All clients", "torrent-native": "Torrent", "usenet-native": "Usenet" };

function fieldId(stepId: string, field: string) {
  return `flow-field-${stepId}-${field}`;
}

function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

function formatDate(value: string | null | undefined): string {
  return value ? new Date(value).toLocaleString() : "—";
}

function hostOf(url: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#:]+)/i.exec(url);
  return match ? match[1]!.toLowerCase() : null;
}

function hostAllowed(url: string, catalog: FlowCatalog | undefined): boolean {
  const host = hostOf(url);
  if (!host || !catalog) return false;
  // Exact names only here; the server also matches IPs and CIDR entries.
  return catalog.policy.http.allowHosts.some(entry => entry.toLowerCase() === host || entry.includes("/"));
}

function Chip({ children, field, token, onPick }: { children: ReactNode; field?: string; token?: boolean; onPick?: (field: string) => void }) {
  return (
    <span
      className="flow-chip"
      data-token={token || undefined}
      onClick={field && onPick ? (event) => { event.stopPropagation(); onPick(field); } : undefined}
    >
      {children}
    </span>
  );
}

function TokenText({ text, field, onPick }: { text: string; field: string; onPick: (field: string) => void }) {
  if (!text) return <Chip field={field} onPick={onPick}>empty</Chip>;
  const parts = templateParts(text);
  if (parts.length === 1 && parts[0]!.token) return <Chip token field={field} onPick={onPick}>{tokenLabel(text)}</Chip>;
  return <Chip field={field} onPick={onPick}>{text.length > 72 ? `${text.slice(0, 72)}…` : text}</Chip>;
}

/** The inline sentence of one block. Chips open their field in the inspector. */
function Sentence({ block, onPick }: { block: FlowBlock; onPick: (field: string) => void }) {
  switch (block.type) {
    case "trigger.event":
      return <>When <Chip field="eventType" onPick={onPick}>{shortEventType(block.params.eventType)}</Chip> happens
        {(block.params.filters ?? []).map((filter, index) => <span key={index}> and <TokenText text={filter.left} field={`filter${index}-left`} onPick={onPick} /> <Chip field={`filter${index}-operator`} onPick={onPick}>{OPERATOR_LABELS[filter.operator]}</Chip>{filter.operator === "exists" ? null : <> <TokenText text={filter.right ?? ""} field={`filter${index}-right`} onPick={onPick} /></>}</span>)}</>;
    case "trigger.schedule":
      return <>On schedule <Chip field="schedule" onPick={onPick}>{block.params.schedule.replace(/^daily (.*)$/, "daily $1 UTC")}</Chip></>;
    case "logic.if":
      return <>If <TokenText text={block.params.left} field="left" onPick={onPick} /> <Chip field="operator" onPick={onPick}>{OPERATOR_LABELS[block.params.operator]}</Chip>{block.params.operator === "exists" ? null : <> <TokenText text={block.params.right ?? ""} field="right" onPick={onPick} /></>}</>;
    case "logic.delay":
      return <>Wait <Chip field="seconds" onPick={onPick}>{block.params.seconds} s</Chip></>;
    case "action.tantalar.library.rescan":
      return <>Rescan library <TokenText text={block.params.libraryId} field="libraryId" onPick={onPick} /></>;
    case "action.tantalar.metadata.refresh":
      return <>Refresh metadata for <TokenText text={block.params.itemKey} field="itemKey" onPick={onPick} /></>;
    case "action.tantalar.downloads.pause":
      return <>Pause downloads on <Chip field="clients" onPick={onPick}>{CLIENT_LABELS[block.params.clients]}</Chip></>;
    case "action.tantalar.downloads.resume":
      return <>Resume downloads on <Chip field="clients" onPick={onPick}>{CLIENT_LABELS[block.params.clients]}</Chip></>;
    case "action.tantalar.webhook.send":
      return <>Send webhook to <TokenText text={block.params.targetId} field="targetId" onPick={onPick} /></>;
    case "action.tantalar.activity.note":
      return <>Add <Chip field="severity" onPick={onPick}>{block.params.severity}</Chip> note <TokenText text={block.params.message} field="message" onPick={onPick} /></>;
    case "action.http":
      return <>Send <Chip field="method" onPick={onPick}>{block.params.method}</Chip> to <Chip field="url" onPick={onPick}>{block.params.url || "empty"}</Chip></>;
    case "action.script":
      return <>Run <Chip field="scriptName" onPick={onPick}>{block.params.scriptName || "no script"}</Chip> with <Chip field="args" onPick={onPick}>{block.params.args.length} {block.params.args.length === 1 ? "argument" : "arguments"}</Chip></>;
  }
}

function BodyPreview({ text }: { text: string }) {
  return <pre className="flow-code" aria-label="Request body preview">{templateParts(text).map((part, index) => part.token ? <mark key={index} className="flow-code__token">{part.text}</mark> : <span key={index}>{part.text}</span>)}</pre>;
}

// ---- Trace helpers -------------------------------------------------------

function traceLabel(step: FlowStepTrace): { text: string; tone: Exclude<Tone, "primary"> } {
  const ms = ` · ${formatMs(step.durationMs)}`;
  if (step.status === "failed") return { text: `Failed${ms}`, tone: "danger" };
  if (step.status === "skipped") return { text: "Skipped", tone: "neutral" };
  if (step.status === "muted") return { text: "Muted", tone: "neutral" };
  if (step.type.startsWith("trigger.")) return { text: `Matched${ms}`, tone: "success" };
  if (step.branch) return { text: `${step.branch === "then" ? "Then" : "Otherwise"}${ms}`, tone: "success" };
  const output = step.output as { ok?: unknown } | undefined;
  if (output && output.ok === false) return { text: `ok: false${ms}`, tone: "warning" };
  return { text: `${step.status === "dry_ok" ? "Dry run ok" : "Ran"}${ms}`, tone: "success" };
}

function traceState(step: FlowStepTrace | undefined): "ran" | "skipped" | "failed" | undefined {
  if (!step) return undefined;
  if (step.status === "failed") return "failed";
  if (step.status === "skipped" || step.status === "muted") return "skipped";
  return "ran";
}

const RUN_STATUS: Record<FlowRunRecord["status"], { label: string; tone: Tone }> = {
  running: { label: "Running", tone: "primary" },
  succeeded: { label: "Succeeded", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  skipped_loop: { label: "Skipped: loop guard", tone: "warning" },
  skipped_overloaded: { label: "Skipped: overloaded", tone: "warning" },
  skipped_no_match: { label: "Skipped: trigger did not match", tone: "warning" },
};

export function runStatus(run: Pick<FlowRunRecord, "status">) {
  return RUN_STATUS[run.status] ?? { label: run.status, tone: "neutral" as Tone };
}

// ---- Block canvas --------------------------------------------------------

interface CanvasContext {
  numbers: Map<string, number>;
  definition: FlowDefinition;
  catalog: FlowCatalog | undefined;
  selectedId: string;
  trace: Map<string, FlowStepTrace>;
  issues: Map<string, string[]>;
  select: (stepId: string, field?: string) => void;
  place: PlaceBlock;
  busy: boolean;
  move: (stepId: string, direction: -1 | 1) => void;
  remove: (stepId: string) => void;
  append: (type: FlowStepType, target: BlockTarget) => void;
}

function TrustPill({ block, catalog }: { block: FlowBlock; catalog: FlowCatalog | undefined }) {
  if (block.type === "action.http") {
    return hostAllowed(block.params.url, catalog)
      ? <StatusIndicator tone="success">Allowlisted host · {formatMs(block.params.timeoutMs)}</StatusIndicator>
      : <StatusIndicator tone="warning">Host not allowlisted</StatusIndicator>;
  }
  if (block.type === "action.script") {
    return catalog?.policy.scripts.enabled
      ? <StatusIndicator tone="success">Sandboxed script · {formatMs(block.params.timeoutMs)}</StatusIndicator>
      : <StatusIndicator tone="warning">Scripts off</StatusIndicator>;
  }
  return null;
}

function BlockCard({ block, index, ctx }: { block: FlowBlock; index: number; ctx: CanvasContext }) {
  const isTrigger = block.type.startsWith("trigger.");
  const position = isTrigger ? { index: 0, length: 1 } : siblingPosition(ctx.definition, block.stepId);
  const step = ctx.trace.get(block.stepId);
  const label = step ? traceLabel(step) : null;
  const issues = ctx.issues.get(block.stepId) ?? [];
  const title = BLOCK_LABELS[block.type];
  const selected = ctx.selectedId === block.stepId;
  return (
    <>
      <article
        className="flow-block"
        data-testid={`flow-block-${block.stepId}`}
        data-step={isTrigger ? undefined : block.stepId}
        data-trigger={isTrigger || undefined}
        data-kind={block.type}
        data-selected={selected || undefined}
        data-trace={traceState(step)}
        data-muted={block.muted || undefined}
        data-invalid={issues.length ? true : undefined}
        aria-label={`${title}, step ${index}`}
      >
        {!isTrigger && <FlowGrip block={block} definition={ctx.definition} place={ctx.place}
          disabled={ctx.busy || (ctx.definition.steps.length === 1 && ctx.definition.steps[0] === block)} />}
        <button type="button" className="flow-block__sentence" aria-pressed={selected} aria-label={`Edit ${title}`} aria-describedby={`flow-summary-${block.stepId}`} onClick={() => ctx.select(block.stepId)}>
          <BlockIcon type={block.type} />
          <span className="flow-block__title">{title}</span>
          <span className="flow-block__summary" id={`flow-summary-${block.stepId}`}>
            <Sentence block={block} onPick={field => ctx.select(block.stepId, field)} />
          </span>
        </button>
        {!isTrigger && (
          <span className="flow-block__actions">
            {position.length > 1 && <>
              <button type="button" className="flow-icon-button" aria-label={`Move ${title} up`} disabled={position.index <= 0} onClick={() => ctx.move(block.stepId, -1)}><IconChevronUp width={12} height={12} fill="currentColor" aria-hidden="true" /></button>
              <button type="button" className="flow-icon-button" aria-label={`Move ${title} down`} disabled={position.index >= position.length - 1} onClick={() => ctx.move(block.stepId, 1)}><IconChevronDown width={12} height={12} fill="currentColor" aria-hidden="true" /></button>
            </>}
            <button type="button" className="flow-icon-button" data-danger aria-label={`Delete ${title}`} onClick={() => ctx.remove(block.stepId)}><IconTrash width={13} height={13} fill="currentColor" aria-hidden="true" /></button>
          </span>
        )}
        <div className="flow-block__meta">
          {label ? <StatusIndicator tone={label.tone} data-testid={`flow-trace-${block.stepId}`}>{label.text}</StatusIndicator> : block.muted ? <StatusIndicator tone="neutral">Muted</StatusIndicator> : null}
          <TrustPill block={block} catalog={ctx.catalog} />
        </div>
        {step?.error && step.status === "failed" ? <Text size="xs" className="flow-block__error" role="alert">{step.error}</Text> : null}
        {issues.length ? <Text size="xs" className="flow-block__error">{issues[0]}{issues.length > 1 ? ` (+${issues.length - 1} more)` : ""}</Text> : null}
      </article>
      {block.type === "logic.if" ? (
        <div className="flow-branches">
          {(["then", "otherwise"] as const).map(branch => {
            const list = branch === "then" ? block.thenSteps : block.otherwiseSteps;
            const taken = step?.branch ? step.branch === branch : undefined;
            return (
              <section key={branch} className="flow-branch" data-branch={branch} data-condition={block.stepId} data-taken={taken === undefined ? undefined : String(taken)} aria-label={`${branch === "then" ? "Then" : "Otherwise"} branch`} data-testid={`flow-branch-${block.stepId}-${branch}`}>
                <span className="flow-branch__label">{taken && <IconCheckmark width={12} height={12} fill="currentColor" aria-hidden="true" />}{branch === "then" ? "Then" : "Otherwise"}</span>
                <StepList steps={list} ctx={ctx} target={{ list: branch, ifId: block.stepId }} />
              </section>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

function stepNumbering(definition: FlowDefinition): Map<string, number> {
  const out = new Map<string, number>();
  let n = 1;
  const walk = (list: FlowStepBlock[]) => {
    for (const step of list) {
      out.set(step.stepId, n++);
      if (step.type === "logic.if") { walk(step.thenSteps); walk(step.otherwiseSteps); }
    }
  };
  walk(definition.steps);
  return out;
}

function StepList({ steps, ctx, target }: { steps: FlowStepBlock[]; ctx: CanvasContext; target: BlockTarget }) {
  return (
    <div className="flow-stack">
      {steps.map(step => <BlockCard key={step.stepId} block={step} index={ctx.numbers.get(step.stepId) ?? 0} ctx={ctx} />)}
      <AppendBar ctx={ctx} target={target} />
    </div>
  );
}

const APPEND_GROUPS: ReadonlyArray<{ label: string; types: FlowStepType[] }> = [
  { label: "Tantalar actions", types: ["action.tantalar.library.rescan", "action.tantalar.metadata.refresh", "action.tantalar.downloads.pause", "action.tantalar.downloads.resume", "action.tantalar.webhook.send", "action.tantalar.activity.note"] },
  { label: "Flow control", types: ["logic.if", "logic.delay"] },
  { label: "Custom HTTP and scripts", types: ["action.http", "action.script"] },
];

function AppendBar({ ctx, target }: { ctx: CanvasContext; target: BlockTarget }) {
  const full = blockCount(ctx.definition) >= FLOW_LIMITS.maxBlocks;
  const where = target.list === "main" ? "flow" : target.list === "then" ? "Then branch" : "Otherwise branch";
  return (
    <div className="flow-append">
      <Menu position="bottom-start" shadow="sm" withinPortal>
        <Menu.Target>
          <Button
            variant="default"
            size="sm"
            className="flow-append__button"
            leftSection={<IconPlus width={12} height={12} fill="currentColor" aria-hidden="true" />}
            disabled={full}
            aria-label={`Add block to ${where}`}
          >
            Add block
          </Button>
        </Menu.Target>
        <Menu.Dropdown aria-label={`Blocks for the ${where}`}>
          {APPEND_GROUPS.map((group, groupIndex) => (
            <div key={group.label}>
              {groupIndex ? <Menu.Divider /> : null}
              <Menu.Label>{group.label}</Menu.Label>
              {group.types.map(type => {
                const reason = appendBlocked(ctx.definition, type, target, ctx.catalog);
                const Icon = BLOCK_ICONS[type];
                return (
                  <Menu.Item
                    key={type}
                    disabled={Boolean(reason)}
                    leftSection={<Icon width={14} height={14} fill="currentColor" aria-hidden="true" />}
                    onClick={() => ctx.append(type, target)}
                  >
                    {BLOCK_LABELS[type]}
                    {reason ? <Text component="span" size="xs" c="dimmed" display="block">{reason}</Text> : null}
                  </Menu.Item>
                );
              })}
            </div>
          ))}
        </Menu.Dropdown>
      </Menu>
      {full && target.list === "main" ? <Text size="xs" c="dimmed">{FLOW_LIMITS.maxBlocks} of {FLOW_LIMITS.maxBlocks} blocks used. Remove a block to add another.</Text> : null}
    </div>
  );
}

// ---- Inspector fields ----------------------------------------------------

interface ActiveField {
  id: string;
  label: string;
  insert: (path: string) => void;
}

interface FieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onActivate: (field: ActiveField | null) => void;
  multiline?: boolean;
  mono?: boolean;
  description?: string;
  error?: string | null;
  placeholder?: string;
}

/** Text field that accepts `{{...}}` tokens from the variable chips. */
function TemplateField({ id, label, value, onChange, onActivate, multiline, mono, description, error, placeholder }: FieldProps) {
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const activate = () => onActivate({
    id,
    label,
    insert: (path) => {
      const element = ref.current;
      const start = element?.selectionStart ?? valueRef.current.length;
      const end = element?.selectionEnd ?? start;
      const next = insertToken(valueRef.current, path, start, end);
      onChange(next.value);
      requestAnimationFrame(() => {
        element?.focus();
        element?.setSelectionRange(next.caret, next.caret);
      });
    },
  });
  const common = {
    id,
    label,
    value,
    description,
    error: error || undefined,
    placeholder,
    onFocus: activate,
    onChange: (event: { currentTarget: { value: string } }) => onChange(event.currentTarget.value),
    classNames: mono ? { input: "flow-mono" } : undefined,
  };
  return multiline
    ? <Textarea ref={ref} autosize minRows={3} maxRows={10} {...common} />
    : <TextInput ref={ref} {...common} />;
}

function ConditionFields({ prefix, condition, onChange, onActivate, labels }: {
  prefix: string;
  condition: FlowCondition;
  onChange: (next: FlowCondition) => void;
  onActivate: (field: ActiveField | null) => void;
  labels?: { left: string; right: string };
}) {
  const leftError = condition.left && !/^\{\{[^{}]+\}\}$/.test(condition.left.trim()) ? "Use exactly one variable, for example {{event.payload.quality}}" : null;
  return (
    <Stack gap="xs">
      <TemplateField id={`${prefix}-left`} label={labels?.left ?? "Value to check"} mono value={condition.left} error={leftError} onActivate={onActivate} onChange={left => onChange({ ...condition, left })} />
      <Select
        id={`${prefix}-operator`}
        label="Comparison"
        allowDeselect={false}
        value={condition.operator}
        data={FLOW_CONDITION_OPERATORS.map(op => ({ value: op, label: OPERATOR_LABELS[op] }))}
        onChange={value => {
          const operator = (value ?? "eq") as FlowConditionOperator;
          const { right, ...rest } = condition;
          onChange(operator === "exists" ? { ...rest, operator } : { ...rest, operator, right: right ?? "" });
        }}
      />
      {condition.operator === "exists" ? null : (
        <TemplateField id={`${prefix}-right`} label={labels?.right ?? "Compare with"} value={condition.right ?? ""} onActivate={onActivate} onChange={right => onChange({ ...condition, right })} />
      )}
    </Stack>
  );
}

interface RecordRow {
  id: number;
  name: string;
  value: string;
}

let recordRowId = 0;
const toRows = (record: Record<string, string> | undefined): RecordRow[] => Object.entries(record ?? {}).map(([name, value]) => ({ id: ++recordRowId, name, value }));

/**
 * Rows for a header record. The rows live here, so an empty or duplicate name
 * while typing never collapses into the record. Only named rows
 * go upward, and the first row with a name wins; later duplicates are flagged.
 */
function RecordRows({ idPrefix, label, record, onChange, max, valueLabel, validate }: {
  idPrefix: string;
  label: string;
  record: Record<string, string> | undefined;
  onChange: (record: Record<string, string> | undefined) => void;
  max: number;
  valueLabel: string;
  validate?: (name: string, value: string) => string | null;
}) {
  const [rows, setRows] = useState<RecordRow[]>(() => toRows(record));
  const emitted = useRef(JSON.stringify(record ?? {}));
  // Adopt an outside change (not one this component sent).
  useEffect(() => {
    const incoming = JSON.stringify(record ?? {});
    if (incoming !== emitted.current) {
      emitted.current = incoming;
      setRows(toRows(record));
    }
  }, [record]);
  const update = (next: RecordRow[]) => {
    setRows(next);
    const out: Record<string, string> = {};
    for (const row of next) {
      const name = row.name.trim();
      if (name && !Object.prototype.hasOwnProperty.call(out, name)) out[name] = row.value;
    }
    const result = Object.keys(out).length ? out : undefined;
    emitted.current = JSON.stringify(result ?? {});
    onChange(result);
  };
  const firstIndex = new Map<string, number>();
  rows.forEach((row, index) => { const name = row.name.trim(); if (name && !firstIndex.has(name)) firstIndex.set(name, index); });
  const singular = label.toLowerCase().replace(/s$/, "");
  return (
    <fieldset className="flow-fieldset">
      <legend>{label}</legend>
      <Stack gap="xs">
        {rows.length === 0 ? <Text size="xs" c="dimmed">None</Text> : null}
        {rows.map((row, index) => {
          const name = row.name.trim();
          const nameProblem = name && firstIndex.get(name) !== index ? "Duplicate name; this row is not saved"
            : !name && row.value ? "Add a name; this row is not saved" : null;
          const problem = validate?.(row.name, row.value) ?? null;
          return (
            <div key={row.id} className="flow-record-row">
              <TextInput id={`${idPrefix}-${index}-name`} aria-label={`${label} ${index + 1} name`} placeholder="Name" value={row.name} error={nameProblem || undefined}
                onChange={event => { const value = event.currentTarget.value; update(rows.map(entry => entry.id === row.id ? { ...entry, name: value } : entry)); }} />
              <TextInput id={`${idPrefix}-${index}-value`} aria-label={`${label} ${index + 1} ${valueLabel}`} placeholder={valueLabel} classNames={{ input: "flow-mono" }} value={row.value} error={problem || undefined}
                onChange={event => { const value = event.currentTarget.value; update(rows.map(entry => entry.id === row.id ? { ...entry, value } : entry)); }} />
              <button type="button" className="flow-icon-button" data-danger aria-label={`Remove ${label} ${index + 1}`} onClick={() => update(rows.filter(entry => entry.id !== row.id))}><IconTrash width={12} height={12} fill="currentColor" aria-hidden="true" /></button>
            </div>
          );
        })}
        <Button variant="subtle" size="compact-xs" className="flow-inline-add" disabled={rows.length >= max} leftSection={<IconPlus width={10} height={10} fill="currentColor" aria-hidden="true" />} onClick={() => setRows([...rows, { id: ++recordRowId, name: "", value: "" }])}>Add {singular}</Button>
      </Stack>
    </fieldset>
  );
}

function SafetyPolicy({ block, catalog }: { block: FlowBlock; catalog: FlowCatalog | undefined }) {
  const kind = blockKind(block.type);
  const items: string[] = [];
  if (kind === "trigger") {
    items.push(`Events from a flow run carry its flow chain. A flow never starts again for its own events, and chains stop at depth ${FLOW_RUNTIME_LIMITS.maxChainDepth}.`);
    items.push(`At most ${FLOW_RUNTIME_LIMITS.maxConcurrentPerFlow} runs of this flow and ${FLOW_RUNTIME_LIMITS.maxConcurrentGlobal} runs in total at one time. ${FLOW_RUNTIME_LIMITS.maxQueued} more wait in a queue; later triggers are skipped.`);
    items.push(`A run stops after ${FLOW_RUNTIME_LIMITS.runTimeoutMs / 1000} s, not counting Wait blocks.`);
  } else if (block.type === "logic.if") {
    items.push("Compares values only. It has no side effects.");
    items.push(`Conditions can be ${FLOW_LIMITS.maxIfDepth} level deep. A branch cannot hold another condition.`);
    items.push("Steps inside a branch are not visible to steps after the condition.");
  } else if (block.type === "logic.delay") {
    items.push(`Wait ${FLOW_LIMITS.delaySeconds.min} to ${FLOW_LIMITS.delaySeconds.max} s. Wait time does not count toward the ${FLOW_RUNTIME_LIMITS.runTimeoutMs / 1000} s run limit.`);
    items.push("Test runs do not wait.");
  } else if (kind === "builtin") {
    items.push("Runs a typed Tantalar action with the permissions of the server.");
    items.push("Test runs show the values only. They never run the action.");
  } else if (kind === "http") {
    const hosts = catalog?.policy.http.allowHosts ?? [];
    items.push(hosts.length ? `Host must be on the server allowlist: ${hosts.join(", ")}.` : "The server allowlist is empty, so HTTP requests are refused.");
    items.push("Redirects are refused. Link-local, metadata and multicast addresses are refused. Loopback needs an explicit allowlist entry.");
    items.push(`Timeout ${FLOW_LIMITS.httpTimeoutMs.min / 1000} to ${FLOW_LIMITS.httpTimeoutMs.max / 1000} s. Request body and response read are capped at 64 KB.`);
    items.push("Secrets go in secret headers as store: or env:TANTALAR_FLOW_SECRET_ references. Values never appear in traces.");
    items.push("Test runs render the request. They never send it.");
  } else {
    items.push(catalog?.policy.scripts.enabled ? "Scripts must be regular files in the server scripts folder. Symbolic links and paths are refused." : "Scripts are off on this server.");
    items.push("Arguments pass as an argument list without a shell, so shell characters stay literal.");
    items.push(`Timeout ${FLOW_LIMITS.scriptTimeoutMs.min / 1000} to ${FLOW_LIMITS.scriptTimeoutMs.max / 1000} s, then SIGTERM and SIGKILL. Output is capped at 8 KB and redacted.`);
    items.push("Environment: PATH, LANG, TANTALAR_FLOW_ID, TANTALAR_RUN_ID and TANTALAR_CORRELATION_ID only.");
  }
  return (
    <Disclosure label="Safety policy" className="flow-policy" testId="flow-safety-policy">
      <ul>{items.map(item => <li key={item}>{item}</li>)}</ul>
    </Disclosure>
  );
}

/** The field can be empty or below the minimum while the user types. The limits apply when the user leaves it. */
function TimeoutInput({ id, limits, step, fallback, value, onChange }: {
  id: string;
  limits: { min: number; max: number };
  step: number;
  fallback: number;
  value: number;
  onChange: (value: number) => void;
}) {
  const [empty, setEmpty] = useState(false);
  return <NumberInput id={id} label="Timeout (ms)" min={limits.min} max={limits.max} step={step} allowDecimal={false}
    value={empty ? "" : value}
    onChange={next => { setEmpty(next === ""); onChange(Number(next) || fallback); }}
    onBlur={() => setEmpty(false)} />;
}

function BlockSettings({ block, definition, catalog, onChange, onReplaceTrigger, onActivate, active }: {
  active: ActiveField | null;
  block: FlowBlock;
  definition: FlowDefinition;
  catalog: FlowCatalog | undefined;
  onChange: (block: FlowBlock) => void;
  onReplaceTrigger: (type: "trigger.event" | "trigger.schedule") => void;
  onActivate: (field: ActiveField | null) => void;
}) {
  const pendingArgFocus = useRef<number | null>(null);
  const argCount = block.type === "action.script" ? block.params.args.length : 0;
  useEffect(() => {
    const index = pendingArgFocus.current;
    if (index === null || block.type !== "action.script") return;
    pendingArgFocus.current = null;
    document.getElementById(fieldId(block.stepId, `arg${index}`))?.focus();
  }, [block.type, block.stepId, argCount]);
  const id = (field: string) => fieldId(block.stepId, field);
  const params = <P extends object>(patch: Partial<P>) => onChange({ ...block, params: { ...block.params, ...patch } } as FlowBlock);
  let fields: ReactNode = null;
  switch (block.type) {
    case "trigger.event":
    case "trigger.schedule": {
      fields = (
        <Stack gap="sm">
          <SegmentedSwitch
            aria-label="Trigger type"
            fullWidth
            value={block.type}
            data={[{ value: "trigger.event", label: "Event" }, { value: "trigger.schedule", label: "Schedule" }]}
            onChange={value => onReplaceTrigger(value as "trigger.event" | "trigger.schedule")}
          />
          {block.type === "trigger.event" ? <>
            <Select
              id={id("eventType")}
              label="Event"
              searchable
              allowDeselect={false}
              value={block.params.eventType}
              data={[...new Set([...(catalog?.eventTypes ?? []), block.params.eventType])].map(value => ({ value, label: shortEventType(value) }))}
              onChange={value => value && params({ eventType: value })}
            />
            <fieldset className="flow-fieldset">
              <legend>Filters</legend>
              <Text size="xs" c="dimmed" mb="xs">Start only when all event filters match.</Text>
              <Stack gap="md">
                {(block.params.filters ?? []).map((filter, index) => (
                  <div key={index} className="flow-filter">
                    <ConditionFields
                      prefix={id(`filter${index}`)}
                      condition={filter}
                      onActivate={onActivate}
                      onChange={next => params({ filters: (block.params.filters ?? []).map((entry, i) => i === index ? next : entry) })}
                    />
                    <Button variant="subtle" size="compact-xs" color="red" onClick={() => {
                      onActivate(null);
                      const filters = (block.params.filters ?? []).filter((_, i) => i !== index);
                      onChange({ ...block, params: filters.length ? { ...block.params, filters } : { eventType: block.params.eventType } });
                    }}>Remove filter {index + 1}</Button>
                  </div>
                ))}
                <Button variant="subtle" size="compact-xs" className="flow-inline-add" disabled={(block.params.filters?.length ?? 0) >= FLOW_LIMITS.maxFilters} leftSection={<IconPlus width={10} height={10} fill="currentColor" aria-hidden="true" />}
                  onClick={() => params({ filters: [...(block.params.filters ?? []), { left: "{{event.payload.libraryName}}", operator: "eq", right: "" }] })}>Add filter</Button>
              </Stack>
            </fieldset>
          </> : <>
            <TextInput
              id={id("schedule")}
              label="Schedule"
              description="every <N>s, every <N>m, every <N>h, or daily HH:MM in UTC"
              classNames={{ input: "flow-mono" }}
              value={block.params.schedule}
              error={isValidFlowSchedule(block.params.schedule) ? undefined : "Use every 15m, every 1h or daily 03:00"}
              onChange={event => params({ schedule: event.currentTarget.value })}
            />
            <Group gap={6}>
              {["every 15m", "every 1h", "daily 03:00"].map(preset => <Button key={preset} size="compact-xs" variant="default" onClick={() => params({ schedule: preset })}>{preset}</Button>)}
            </Group>
          </>}
        </Stack>
      );
      break;
    }
    case "logic.if":
      fields = <ConditionFields prefix={id("cond")} condition={block.params} onActivate={onActivate} onChange={next => onChange({ ...block, params: next })} />;
      break;
    case "logic.delay":
      fields = <NumberInput id={id("seconds")} label="Seconds" min={FLOW_LIMITS.delaySeconds.min} max={FLOW_LIMITS.delaySeconds.max} allowDecimal={false} clampBehavior="strict" value={block.params.seconds} onChange={value => params({ seconds: Number(value) || FLOW_LIMITS.delaySeconds.min })} />;
      break;
    case "action.tantalar.library.rescan":
      fields = <TemplateField id={id("libraryId")} label="Library ID" mono value={block.params.libraryId} onActivate={onActivate} onChange={libraryId => params({ libraryId })} />;
      break;
    case "action.tantalar.metadata.refresh":
      fields = <TemplateField id={id("itemKey")} label="Item key" mono description="A movie or series key. Use <id>:SxxEyy for an episode." value={block.params.itemKey} onActivate={onActivate} onChange={itemKey => params({ itemKey })} />;
      break;
    case "action.tantalar.downloads.pause":
    case "action.tantalar.downloads.resume":
      fields = (
        <Stack gap={4}>
          <Text size="sm" fw={500} id={id("clients-label")}>Download clients</Text>
          <SegmentedSwitch id={id("clients")} aria-labelledby={id("clients-label")} fullWidth value={block.params.clients} data={FLOW_DOWNLOAD_CLIENTS.map(value => ({ value, label: CLIENT_LABELS[value]! }))} onChange={clients => params({ clients })} />
        </Stack>
      );
      break;
    case "action.tantalar.webhook.send":
      fields = <Stack gap="sm">
        <TextInput id={id("targetId")} label="Webhook target ID" description="The ID of an active webhook in Integrations" classNames={{ input: "flow-mono" }} value={block.params.targetId} onChange={event => params({ targetId: event.currentTarget.value })} />
        <TemplateField id={id("note")} label="Note" value={block.params.note ?? ""} onActivate={onActivate} onChange={note => onChange({ ...block, params: note ? { ...block.params, note } : { targetId: block.params.targetId } })} />
      </Stack>;
      break;
    case "action.tantalar.activity.note":
      fields = <Stack gap="sm">
        <TemplateField id={id("message")} label="Message" multiline value={block.params.message} onActivate={onActivate} onChange={message => params({ message })} />
        <Stack gap={4}>
          <Text size="sm" fw={500} id={id("severity-label")}>Severity</Text>
          <SegmentedSwitch id={id("severity")} aria-labelledby={id("severity-label")} fullWidth value={block.params.severity} data={[{ value: "info", label: "Info" }, { value: "warning", label: "Warning" }]} onChange={severity => params({ severity: severity as "info" | "warning" })} />
        </Stack>
      </Stack>;
      break;
    case "action.http": {
      const p = block.params;
      fields = <Stack gap="sm">
        <Stack gap={4}>
          <Text size="sm" fw={500} id={id("method-label")}>Method</Text>
          <SegmentedSwitch id={id("method")} aria-labelledby={id("method-label")} fullWidth value={p.method} data={[...FLOW_HTTP_METHODS]} onChange={method => {
            // GET sends no body: drop the template so the server does not refuse it.
            const { bodyTemplate: _body, ...rest } = p;
            onChange({ ...block, params: method === "GET" ? { ...rest, method } : { ...p, method } } as FlowBlock);
          }} />
        </Stack>
        <TemplateField id={id("url")} label="URL" mono value={p.url} onActivate={onActivate} onChange={url => params({ url })}
          error={p.url && !hostAllowed(p.url, catalog) ? "This host is not on the server allowlist" : null} />
        <RecordRows idPrefix={id("headers")} label="Headers" valueLabel="value" max={FLOW_LIMITS.maxHeaders}
          record={p.headers}
          validate={(name) => name && isCredentialHeaderName(name) ? "Use a secret header for credentials" : null}
          onChange={headers => onChange({ ...block, params: { ...p, headers } } as FlowBlock)} />
        <RecordRows idPrefix={id("secrets")} label="Secret headers" valueLabel="reference" max={FLOW_LIMITS.maxHeaders}
          record={p.secretHeaderRefs}
          validate={(_, value) => value && !/^(store:[a-z0-9][a-z0-9._-]{0,63}|env:TANTALAR_FLOW_SECRET_[A-Z0-9_]{1,64})$/.test(value) ? "Use store:<name> or env:TANTALAR_FLOW_SECRET_<NAME>" : null}
          onChange={secretHeaderRefs => onChange({ ...block, params: { ...p, secretHeaderRefs } } as FlowBlock)} />
        {p.method === "GET" ? null : <TemplateField id={id("bodyTemplate")} label="Body" multiline mono value={p.bodyTemplate ?? ""} onActivate={onActivate}
          description="Values from variables are JSON-escaped inside a JSON body"
          onChange={bodyTemplate => onChange({ ...block, params: { ...p, bodyTemplate: bodyTemplate || undefined } } as FlowBlock)} />}
        <TimeoutInput id={id("timeoutMs")} limits={FLOW_LIMITS.httpTimeoutMs} step={500} fallback={5000} value={p.timeoutMs} onChange={timeoutMs => params({ timeoutMs })} />
      </Stack>;
      break;
    }
    case "action.script": {
      const p = block.params;
      const scripts = catalog?.policy.scripts;
      fields = <Stack gap="sm">
        {scripts?.enabled ? (
          <Select id={id("scriptName")} label="Script" allowDeselect={false} placeholder={scripts.availableScripts.length ? "Choose a script" : "No scripts found"}
            value={p.scriptName || null}
            data={[...new Set([...scripts.availableScripts, ...(p.scriptName ? [p.scriptName] : [])])]}
            onChange={value => value && params({ scriptName: value })} />
        ) : (
          <div className="flow-guidance" data-testid="flow-script-disabled">
            <Text size="sm" fw={500}>Scripts are off on this server</Text>
            <Text size="xs" c="dimmed">An administrator turns them on in the server configuration: set flows.scripts.enabled to true in the YAML file, or TANTALAR_FLOWS_SCRIPTS_ENABLED=true. This page cannot change it.</Text>
            {p.scriptName ? <Text size="xs">Current script: <span className="flow-mono">{p.scriptName}</span></Text> : null}
          </div>
        )}
        <fieldset className="flow-fieldset">
          <legend>Arguments</legend>
          <Stack gap="xs">
            {p.args.length === 0 ? <Text size="xs" c="dimmed">None</Text> : null}
            {p.args.map((arg, index) => (
              <div key={index} className="flow-record-row flow-record-row--single">
                <TemplateField id={id(`arg${index}`)} label={`Argument ${index + 1}`} mono value={arg} onActivate={onActivate} onChange={value => params({ args: p.args.map((entry, i) => i === index ? value : entry) })} />
                <button type="button" className="flow-icon-button" data-danger aria-label={`Remove argument ${index + 1}`} onClick={() => params({ args: p.args.filter((_, i) => i !== index) })}><IconTrash width={12} height={12} fill="currentColor" aria-hidden="true" /></button>
              </div>
            ))}
            <Button variant="subtle" size="compact-xs" className="flow-inline-add" id={id("args")} disabled={p.args.length >= FLOW_LIMITS.maxScriptArgs} leftSection={<IconPlus width={10} height={10} fill="currentColor" aria-hidden="true" />} onClick={() => { pendingArgFocus.current = p.args.length; params({ args: [...p.args, ""] }); }}>Add argument</Button>
          </Stack>
        </fieldset>
        <TimeoutInput id={id("timeoutMs")} limits={FLOW_LIMITS.scriptTimeoutMs} step={1000} fallback={15000} value={p.timeoutMs} onChange={timeoutMs => params({ timeoutMs })} />
      </Stack>;
      break;
    }
  }
  return (
    <Stack gap="md">
      <Group gap="sm" wrap="nowrap">
        <BlockIcon type={block.type} />
        <Text fw={600}>{BLOCK_LABELS[block.type]}</Text>
        <Text size="xs" c="dimmed" ml="auto" className="flow-mono">{block.stepId}</Text>
      </Group>
      {fields}
      {block.type === "action.http" && block.params.bodyTemplate ? (
        <Disclosure label="Request body preview" className="flow-body-preview"><BodyPreview text={block.params.bodyTemplate} /></Disclosure>
      ) : null}
      {block.type.startsWith("trigger.") ? null : (
        <Switch label="Mute this block" description="A muted block is skipped when the flow runs" checked={Boolean(block.muted)}
          onChange={event => { const muted = event.currentTarget.checked; const { muted: _old, ...rest } = block; onChange((muted ? { ...rest, muted: true } : rest) as FlowBlock); }} />
      )}
      <VariableChips
        definition={definition}
        stepId={block.stepId}
        active={active}
        hasTemplateFields={block.type === "action.script" || block.type === "action.http" || block.type === "action.tantalar.activity.note" || block.type === "action.tantalar.webhook.send"}
      />
      <SafetyPolicy block={block} catalog={catalog} />
    </Stack>
  );
}

function VariableChips({ definition, stepId, active, hasTemplateFields }: { definition: FlowDefinition; stepId: string; active: ActiveField | null; hasTemplateFields: boolean }) {
  if (!active) {
    if (!hasTemplateFields) return null;
    return (
      <section className="flow-variables" aria-label="Variables">
        <Text size="sm" fw={500}>Variables</Text>
        <Text size="xs" c="dimmed">Select a text field above to insert a variable.</Text>
      </section>
    );
  }
  const variables = availableVariables(definition, stepId);
  const chip = (path: string) => (
    <button key={path} type="button" className="tantalar-explorer__label-button flow-variable"
      onMouseDown={event => event.preventDefault()}
      onClick={() => active.insert(path)}
      aria-label={`Insert ${path}`}>{path}</button>
  );
  return (
    <section className="flow-variables" aria-label="Variables">
      <Text size="sm" fw={500}>Variables</Text>
      <Text size="xs" c="dimmed">Inserts into {active.label}</Text>
      <div className="flow-variables__list">{variables.event.map(chip)}</div>
      {variables.steps.length ? <div className="flow-variables__list">{variables.steps.map(chip)}</div> : null}
    </section>
  );
}

// ---- Trace and history panels --------------------------------------------

function JsonPreview({ value, missing }: { value: unknown; missing?: string[] }) {
  return <>
    <pre className="flow-code">{JSON.stringify(value, null, 2)}</pre>
    {missing?.length ? <Text size="xs" className="flow-block__warning">Missing values: {missing.join(", ")}</Text> : null}
  </>;
}

function RunTrace({ run, definition }: { run: FlowRunRecord; definition: FlowDefinition }) {
  const status = runStatus(run);
  return (
    <Stack gap="md" data-testid="flow-run-trace">
      <dl className="flow-facts">
        <div><dt>Result</dt><dd><StatusPill tone={status.tone}>{status.label}</StatusPill></dd></div>
        <div><dt>Mode</dt><dd>{run.mode === "dry_run" ? "Test run" : "Live"}</dd></div>
        <div><dt>Duration</dt><dd className="tantalar-tabular">{formatMs(run.durationMs)}</dd></div>
        <div><dt>Started</dt><dd className="tantalar-tabular">{formatDate(run.startedAt)}</dd></div>
        <div className="flow-facts__wide"><dt>Correlation ID</dt><dd className="flow-mono" data-testid="flow-correlation-id">{run.correlationId}</dd></div>
      </dl>
      <div className="flow-guidance" data-tone={run.status === "skipped_loop" ? "warning" : undefined}>
        <Group gap={8} wrap="nowrap"><IconCheckmarkShield width={14} height={14} fill="currentColor" aria-hidden="true" /><Text size="sm" fw={500}>{run.status === "skipped_loop" ? "Loop protection stopped this run" : "Loop protection active"}</Text></Group>
        <Text size="xs" c="dimmed">Events from this run carry its correlation ID and flow chain, so this flow cannot start itself again.{run.mode === "dry_run" ? " Test runs emit no events and do not change live metrics." : ""}</Text>
      </div>
      {run.errorSummary ? <Text size="sm" className="flow-block__error">{run.errorSummary}</Text> : null}
      {run.status === "skipped_no_match" ? <Text size="sm">No step ran, because the {run.mode === "dry_run" ? "sample" : "event"} does not match the trigger of this flow.{run.mode === "dry_run" ? " Choose another sample, then select Test run again." : ""}</Text> : null}
      <ol className="flow-trace">
        {run.steps.map((step, index) => {
          const label = traceLabel(step);
          const block = findBlock(definition, step.stepId);
          const rendered = step.rendered as (Record<string, unknown> & { missingTokens?: string[] }) | undefined;
          const output = step.output as Record<string, unknown> | undefined;
          return (
            <li key={`${step.stepId}-${index}`} className="flow-trace__step" data-trace={traceState(step)}>
              <Group justify="space-between" gap={8} wrap="nowrap">
                <Text size="sm" fw={500} truncate>{index + 1}. {BLOCK_LABELS[step.type] ?? step.type}{block ? null : " (removed)"}</Text>
                <StatusPill tone={label.tone}>{label.text}</StatusPill>
              </Group>
              {step.error ? <Text size="xs" className={step.status === "failed" ? "flow-block__error" : "flow-block__note"}>{step.error}</Text> : null}
              {rendered && Object.keys(rendered).length ? (
                <Disclosure label="Rendered values">
                  <JsonPreview value={Object.fromEntries(Object.entries(rendered).filter(([key]) => key !== "missingTokens"))} missing={rendered.missingTokens} />
                </Disclosure>
              ) : null}
              {output && Object.keys(output).length ? (
                <Disclosure label="Output">
                  <JsonPreview value={output} />
                </Disclosure>
              ) : null}
            </li>
          );
        })}
      </ol>
    </Stack>
  );
}

function RunHistory({ flowId, testing, onOpen }: { flowId: string; testing: boolean; onOpen: (run: FlowRunRecord) => void }) {
  const [page, setPage] = useState(1);
  const runs = useQuery({ queryKey: ["flows", "runs", flowId, page], queryFn: () => api.flowRuns(flowId, { page, pageSize: 10 }) });
  if (runs.isPending) return <Stack gap="xs">{[0, 1, 2].map(n => <Skeleton key={n} height={44} />)}</Stack>;
  if (runs.isError) return <Alert color="red" title="Run history unavailable">{(runs.error as Error).message} <Button variant="subtle" size="compact-xs" onClick={() => void runs.refetch()}>Retry</Button></Alert>;
  if (!runs.data.runs.length) return <Text size="sm" c="dimmed">No runs yet. Live runs, test runs and skipped triggers appear here.</Text>;
  return (
    <Stack gap="xs" data-testid="flow-run-history">
      <ul className="flow-history">
        {runs.data.runs.map(run => {
          const status = runStatus(run);
          return (
            <li key={run.id}>
              <button type="button" className="flow-history__row" disabled={testing} onClick={() => onOpen(run)} aria-label={`Show trace for ${run.mode === "dry_run" ? "test run" : "live run"} at ${formatDate(run.startedAt)}`}>
                <span className="flow-history__main">
                  <StatusPill tone={status.tone}>{status.label}</StatusPill>
                  <Text size="xs" c="dimmed">{run.mode === "dry_run" ? "Test run" : "Live"}</Text>
                </span>
                <span className="flow-history__meta tantalar-tabular">{formatDate(run.startedAt)} · {formatMs(run.durationMs)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <Group justify="space-between">
        <Text size="xs" c="dimmed" className="tantalar-tabular">{runs.data.total} {runs.data.total === 1 ? "run" : "runs"}</Text>
        <Group gap={4}>
          <Button size="compact-xs" variant="default" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>Previous</Button>
          <Button size="compact-xs" variant="default" disabled={page >= runs.data.totalPages} onClick={() => setPage(p => p + 1)}>Next</Button>
        </Group>
      </Group>
    </Stack>
  );
}

// ---- Editor --------------------------------------------------------------

export function toDraft(flow: FlowRecord): FlowDraft {
  return { name: flow.name, description: flow.description, enabled: flow.enabled, definition: flow.definition };
}

type SampleChoice = FlowDryRunSample | "event";

// ---- Test run feedback ---------------------------------------------------

/** The latest test run. `from` is the button that started it, so the result shows beside that button. */
interface TestFeedback {
  from: "topbar" | "trace";
  tone: "active" | "success" | "warning" | "danger";
  text: string;
}

const OPENING_TEST: TestFeedback = { from: "topbar", tone: "active", text: "Opening the flow for the test run…" };

/** What to do next after a failed request. The server's own error text never shows. */
function testAdvice(error: unknown, byEvent = false): string {
  switch ((error as Partial<ApiError> | null)?.status) {
    case 401: return "Your session ended. Sign in, then try again.";
    case 403: return "Reload the page, sign in as an administrator, then try again.";
    case 404: return byEvent ? "Check the event ID. If it is correct, the flow no longer exists." : "The flow no longer exists. Go back to flows.";
    case 408: return "Tantalar took too long to answer. Try again.";
    case 503: return "Tantalar is not ready. Wait a moment, then try again.";
    case undefined: return "Could not reach Tantalar. Check that the server is running, then try again.";
    default: return "Try again. If it fails again, check the server log.";
  }
}

/** The outcome of a finished test run, or null for a reply that is not one. */
function testOutcome(run: FlowRunRecord | null | undefined, sample: SampleChoice): Pick<TestFeedback, "tone" | "text"> | null {
  if (!run || !Array.isArray(run.steps)) return null;
  const source = sample === "event" ? "the event" : SAMPLE_OPTIONS.find(option => option.value === sample)?.label ?? "the sample";
  if (run.status === "succeeded") return { tone: "success", text: `Test run succeeded with ${source}. No actions ran.` };
  if (run.status === "skipped_no_match") return { tone: "warning", text: `No step ran. The ${sample === "event" ? "event" : "sample"} does not match the trigger.` };
  if (run.status !== "failed") return null;
  const step = run.steps.find(entry => entry.status === "failed");
  return { tone: "danger", text: `Test run failed${step ? ` at ${BLOCK_LABELS[step.type] ?? step.type}` : ""}. Run trace shows the cause.` };
}

/** The status region stays mounted, so screen readers announce progress and success. An error is an alert. */
function TestRunFeedback({ feedback, from }: { feedback: TestFeedback | null; from: TestFeedback["from"] }) {
  const shown = feedback?.from === from ? feedback : null;
  const line = shown && <StatusIndicator tone={shown.tone}>{shown.text}</StatusIndicator>;
  const failed = shown?.tone === "danger";
  return <>
    <div className="flow-test-result" role="status">{failed ? null : line}</div>
    {failed ? <div className="flow-test-result" role="alert">{line}</div> : null}
  </>;
}

export function FlowEditor({ flowId, initialDraft, catalog, autoRun = false, onBack }: {
  flowId: string | null;
  initialDraft?: FlowDraft;
  catalog: FlowCatalog | undefined;
  autoRun?: boolean;
  onBack: () => void;
}) {
  const client = useQueryClient();
  const [id, setId] = useState(flowId);
  const loaded = useQuery({ queryKey: ["flows", "detail", flowId], queryFn: () => api.flow(flowId!), enabled: Boolean(flowId), staleTime: 0, refetchOnWindowFocus: false });
  const [record, setRecord] = useState<FlowRecord | null>(null);
  const [draft, setDraft] = useState<FlowDraft | null>(flowId ? null : initialDraft ?? null);
  const [saved, setSaved] = useState<FlowDraft | null>(null);
  const [selectedId, setSelectedId] = useState("trigger");
  const [tab, setTab] = useState<string | null>("settings");
  const [sample, setSample] = useState<SampleChoice | null>(null);
  const [eventId, setEventId] = useState("");
  const [run, setRun] = useState<FlowRunRecord | null>(null);
  const [busy, setBusy] = useState<"save" | "run" | null>(null);
  const [serverIssues, setServerIssues] = useState<FlowValidationIssue[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [notice, setNotice, severity, revision] = useActionFeedback();
  const [activeField, setActiveField] = useState<ActiveField | null>(null);
  const inspector = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLElement>(null);
  const startDrag = useFlowDrag(draft?.definition, busy !== null);
  const [moveMessage, setMoveMessage] = useState("");
  // A block selection opens the inspector, a parameter selection also focuses its field.
  const pendingFocus = useRef<{ field?: string } | null>(null);
  const autoRan = useRef(false);
  const testRunRef = useRef<(() => Promise<void>) | null>(null);
  const [testFeedback, setTestFeedback] = useState<TestFeedback | null>(null);
  const testing = useRef(false);
  // Counts edits to what a test checks. A reply for an older count is stale.
  const testInput = useRef(0);

  useEffect(() => {
    if (autoRun) setTestFeedback(OPENING_TEST);
  }, [autoRun]);

  // Start from a fresh server read, never from an older cached copy.
  // A later read replaces the draft only while it has no local edits.
  useEffect(() => {
    if (!loaded.data || !loaded.isFetchedAfterMount) return;
    const fresh = toDraft(loaded.data.flow);
    if (!draft || (saved && draftsEqual(draft, saved))) {
      setRecord(loaded.data.flow);
      setDraft(fresh);
      setSaved(fresh);
    }
  }, [loaded.data, loaded.isFetchedAfterMount]);

  useEffect(() => {
    // Row action "Test run" opens a saved flow and runs it once.
    if (autoRun && !autoRan.current && id && draft && saved && draftsEqual(draft, saved)) {
      autoRan.current = true;
      void testRunRef.current?.();
    }
  });

  useEffect(() => {
    if (!pendingFocus.current) return;
    const panel = inspector.current;
    const { field } = pendingFocus.current;
    pendingFocus.current = null;
    if (!panel) return;
    panel.scrollTop = 0;
    if (panel.querySelector<HTMLElement>(".flow-return")?.offsetWidth) {
      panel.scrollIntoView?.({ block: "start" });
      panel.focus({ preventScroll: true });
    }
    if (field) document.getElementById(field)?.focus();
  });

  const definition = draft?.definition;
  const clientIssues = useMemo(() => {
    if (!definition) return new Map<string, string[]>();
    const result = validateFlowDefinition(definition);
    const map = new Map<string, string[]>();
    const add = (issue: FlowValidationIssue) => {
      const blockId = blockIdForIssuePath(definition, issue.path);
      if (!blockId) return;
      map.set(blockId, [...(map.get(blockId) ?? []), `${issue.path.replace(/^.*?params\.?/, "") || "block"}: ${issue.message}`]);
    };
    if (!result.ok) result.issues.forEach(add);
    serverIssues.forEach(add);
    return map;
  }, [definition, serverIssues]);
  const trace = useMemo(() => new Map((run?.steps ?? []).map(step => [step.stepId, step])), [run]);

  const reopening = autoRun && !draft && loaded.isFetching;
  if (flowId && loaded.isError && !reopening) {
    return <Stack gap="md">{autoRun ? <TestRunFeedback feedback={null} from="topbar" /> : null}<Alert color="red" title="Flow unavailable">{autoRun && !draft ? `The flow did not open, so the test did not run. ${testAdvice(loaded.error)}` : (loaded.error as Error).message}<Group mt="sm" gap="xs"><Button variant="default" size="compact-sm" onClick={() => void loaded.refetch()}>Retry</Button><Button variant="subtle" size="compact-sm" onClick={onBack}>Back to flows</Button></Group></Alert></Stack>;
  }
  if (!draft || !definition) {
    return <Stack gap="md">
      {autoRun ? <TestRunFeedback feedback={testFeedback} from="topbar" /> : null}
      <Stack gap="md" aria-busy="true" data-testid="flow-editor-loading"><Skeleton height={56} /><div className="flow-editor"><Stack gap="sm">{[0, 1, 2].map(n => <Skeleton key={n} height={96} />)}</Stack><Skeleton height={320} /></div></Stack>
    </Stack>;
  }

  // `changed`: edits since the last save, or since the template for a new flow.
  const baseline = saved ?? initialDraft ?? null;
  const changed = !baseline || !draftsEqual(draft, baseline);
  const dirty = !id || changed;
  const selected = findBlock(definition, selectedId) ?? definition.trigger;
  const sampleChoice: SampleChoice = sample ?? defaultSample(definition.trigger);
  const count = blockCount(definition);

  /** An edit makes the last result stale. Progress stays until the request ends. */
  const clearTestResult = () => {
    testInput.current += 1;
    setRun(null);
    setTestFeedback(current => current?.tone === "active" ? current : null);
  };
  const setDefinition = (update: (definition: FlowDefinition) => FlowDefinition) => {
    setDraft(current => current ? { ...current, definition: update(current.definition) } : current);
    clearTestResult();
    // Server issue paths use list indexes; they are wrong after any edit.
    setServerIssues([]);
  };
  const ctx: CanvasContext = {
    numbers: stepNumbering(definition),
    definition,
    catalog,
    selectedId: selected.stepId,
    trace,
    issues: clientIssues,
    select: (stepId, field) => {
      if (stepId !== selected.stepId) setActiveField(null);
      setSelectedId(stepId);
      setTab("settings");
      const key = field === "left" || field === "right" || field === "operator" ? `cond-${field}` : field;
      pendingFocus.current = key ? { field: fieldId(stepId, key) } : {};
    },
    busy: busy !== null,
    place: (stepId, target, gap) => {
      const next = moveBlockTo(definition, stepId, target, gap);
      if (next === definition) return;
      setDefinition(() => next);
      setActiveField(null);
      setSelectedId(stepId);
      setTab("settings");
      const location = target.list === "main" ? "the main flow" : target.list === "then" ? "Then" : "Otherwise";
      const position = siblingPosition(next, stepId);
      setMoveMessage(`Moved ${BLOCK_LABELS[findBlock(next, stepId)!.type]} to ${location}, position ${position.index + 1} of ${position.length}.`);
    },
    move: (stepId, direction) => setDefinition(current => moveBlock(current, stepId, direction)),
    remove: (stepId) => {
      setDefinition(current => removeBlock(current, stepId));
      if (selectedId === stepId || parentIf(definition, selectedId)?.stepId === stepId) {
        setSelectedId("trigger");
        setActiveField(null);
      }
      setNotice(`${BLOCK_LABELS[findBlock(definition, stepId)?.type ?? "logic.delay"]} deleted.`);
    },
    append: (type, target) => {
      const stepId = nextStepId(definition);
      setDefinition(current => appendBlock(current, createBlock(type, stepId, catalog), target));
      setActiveField(null);
      setSelectedId(stepId);
      setTab("settings");
      pendingFocus.current = {};
    },
  };

  /** `onTestBlocked` reports the failure beside the test button instead of as raw server text. */
  async function save(onTestBlocked?: (failure: ApiError) => void): Promise<string | null> {
    if (!draft) return null;
    setBusy("save");
    setServerError(null);
    setServerIssues([]);
    try {
      const input = { name: draft.name, description: draft.description, enabled: draft.enabled, definition: draft.definition };
      const { flow } = id ? await api.updateFlow(id, input) : await api.createFlow(input);
      setId(flow.id);
      setRecord(flow);
      // Keep the text that was typed while the save ran. It stays unsaved.
      setDraft(current => current && !draftsEqual(current, draft) ? current : toDraft(flow));
      setSaved(toDraft(flow));
      client.setQueryData(["flows", "detail", flow.id], { flow });
      await client.invalidateQueries({ queryKey: ["flows", "list"] });
      setNotice("Flow saved.");
      return flow.id;
    } catch (error) {
      const failure = error as ApiError;
      if (!onTestBlocked || failure.issues?.length) setServerError(failure.message);
      setServerIssues(failure.issues ?? []);
      onTestBlocked?.(failure);
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function testRun(from: TestFeedback["from"] = "topbar") {
    if (testing.current) return;
    const report = (tone: TestFeedback["tone"], text: string) => setTestFeedback({ from, tone, text });
    // Check the event ID first, so a bad ID never saves the flow.
    if (sampleChoice === "event" && !/^[0-9a-f-]{36}$/.test(eventId.trim())) {
      report("danger", "Enter the 36-character ID of an event from the event log.");
      return;
    }
    testing.current = true;
    const input = testInput.current;
    setRun(null);
    setServerError(null);
    try {
      let target = id;
      if (dirty || !target) {
        report("active", "Saving the flow before the test…");
        target = await save(failure => report("danger", failure.issues?.length
          ? "The test did not run. Correct the problems under “Flow not saved”, then test again."
          : `The flow was not saved, so the test did not run. ${testAdvice(failure)}`));
      }
      if (!target) return;
      if (input !== testInput.current) {
        report("warning", "The flow or the sample changed before the test. Test again for a current result.");
        return;
      }
      setBusy("run");
      report("active", `Testing with ${sampleChoice === "event" ? "the event" : SAMPLE_OPTIONS.find(option => option.value === sampleChoice)?.label ?? "the sample"}…`);
      let result: Awaited<ReturnType<typeof api.dryRunFlow>> | null = null;
      let failure: unknown = null;
      try {
        result = await api.dryRunFlow(target, sampleChoice === "event" ? { eventId: eventId.trim() } : { sample: sampleChoice });
      } catch (error) {
        failure = error;
      }
      if (result) void client.invalidateQueries({ queryKey: ["flows", "runs", target] });
      if (input !== testInput.current) {
        report("warning", "The flow or the sample changed during the test. Test again for a current result.");
        return;
      }
      const outcome = testOutcome(result?.run, sampleChoice);
      if (!result || !outcome) {
        report("danger", `The test did not finish. ${failure ? testAdvice(failure, sampleChoice === "event") : "Try again. If it fails again, check the server log."}`);
        return;
      }
      pendingFocus.current = {};
      setRun(result.run);
      setTab("trace");
      report(outcome.tone, outcome.text);
    } finally {
      testing.current = false;
      setBusy(null);
    }
  }

  testRunRef.current = testRun;

  const metrics = record?.metrics7d;
  const blockName = (path: string) => {
    const blockId = blockIdForIssuePath(definition, path);
    const block = blockId ? findBlock(definition, blockId) : undefined;
    return block ? BLOCK_LABELS[block.type] : "Flow";
  };

  return (
    <Stack gap="md" data-testid="flow-editor">
      <ActionNotice message={notice} title="Flows" severity={severity} revision={revision} />
      <section className="flow-topbar" aria-label="Flow details">
        <h1 className="visually-hidden-live">{draft.name || "New flow"}</h1>
        {confirmLeave ? (
          <Group gap={6} role="group" aria-label="Discard unsaved changes">
            <Text size="sm">Discard unsaved changes?</Text>
            <Button size="compact-sm" color="red" variant="light" onClick={onBack}>Discard</Button>
            <Button size="compact-sm" variant="default" onClick={() => setConfirmLeave(false)} data-autofocus>Keep editing</Button>
          </Group>
        ) : (
          <button type="button" className="flow-back" aria-label="Back to flows" title="Back to flows" onClick={() => changed ? setConfirmLeave(true) : onBack()}><IconArrowLeft width={18} height={18} fill="currentColor" aria-hidden="true" /></button>
        )}
        <div className="flow-topbar__identity">
          <TextInput rightSection={<IconPencil width={14} height={14} fill="currentColor" aria-hidden="true" />} rightSectionPointerEvents="none" aria-label="Flow name" className="flow-name" variant="unstyled" maxLength={FLOW_LIMITS.maxNameLength} value={draft.name} onChange={event => { const name = event.currentTarget.value; setDraft(current => current && { ...current, name }); }} />
          <Textarea aria-label="Flow description" className="flow-description" variant="unstyled" autosize minRows={1} maxRows={4} placeholder="Describe what this flow does" maxLength={FLOW_LIMITS.maxDescriptionLength} value={draft.description} onChange={event => { const description = event.currentTarget.value; setDraft(current => current && { ...current, description }); }} />
        </div>
        <div className="flow-topbar__actions">
          <Switch label="Enabled" checked={draft.enabled} onChange={event => { const enabled = event.currentTarget.checked; setDraft(current => current && { ...current, enabled }); }} />
          <Button variant="default" onClick={() => { setTestFeedback(current => current?.tone === "danger" ? null : current); void save(); }} loading={busy === "save"} disabled={busy !== null || (!dirty && Boolean(id))} data-dirty={dirty || undefined} leftSection={dirty ? <span className="flow-dirty-dot" aria-hidden="true" /> : undefined}>
            {dirty ? "Save" : "Saved"}
          </Button>
          <Button onClick={() => void testRun()} loading={busy === "run"} disabled={busy !== null} leftSection={<IconPlayFill width={12} height={12} fill="currentColor" aria-hidden="true" />}>
            {dirty || !id ? "Save and test run" : "Test run"}
          </Button>
        </div>
        <TestRunFeedback feedback={testFeedback} from={tab === "trace" ? "topbar" : testFeedback?.from ?? "topbar"} />
      </section>
      {dirty ? <Text size="xs" c="dimmed" role="status">Unsaved changes. A test run saves the flow first.</Text> : null}
      {serverError ? (
        <Alert color="red" title={serverIssues.length ? "Flow not saved" : "Action failed"} data-testid="flow-server-error">
          <Text size="sm">{serverError}</Text>
          {serverIssues.length ? <ul className="flow-issues">{serverIssues.slice(0, 8).map((issue, index) => <li key={index}><strong>{blockName(issue.path)}</strong> · <span className="flow-mono">{issue.path || "definition"}</span>: {issue.message}</li>)}</ul> : null}
        </Alert>
      ) : null}
      <div className="flow-editor">
        <span className="visually-hidden-live" role="status">{moveMessage}</span>
        <section className="flow-canvas" aria-label="Flow blocks" ref={canvas} tabIndex={-1} onPointerDown={event => startDrag(event, ctx.place)}>
          <div className="flow-canvas__toolbar">
            <div className="flow-count">
              <Text size="xs" c="dimmed" className="tantalar-tabular" data-testid="flow-block-count">{count} of {FLOW_LIMITS.maxBlocks} blocks</Text>
              {count > 2 && <Text size="xs" c="dimmed">Drag to reorder</Text>}
            </div>
            <div className="flow-sample-field">
              <label className="flow-sample-label" htmlFor="flow-test-sample">Test sample</label>
              <Select
                id="flow-test-sample"
                aria-label="Test sample"
                leftSection={<IconFlask width={16} height={16} fill="currentColor" aria-hidden="true" />}
                className="flow-sample"
                allowDeselect={false}
                value={sampleChoice}
                data={[...SAMPLE_OPTIONS, { value: "event", label: "Event from the log" }]}
                onChange={value => { setSample((value ?? null) as SampleChoice | null); clearTestResult(); }}
              />
            </div>
            {sampleChoice === "event" ? <TextInput aria-label="Event ID" placeholder="Event ID" className="flow-event-id flow-mono-input" value={eventId} onChange={event => { setEventId(event.currentTarget.value); clearTestResult(); }} /> : null}
          </div>
          <div className="flow-stack flow-stack--main">
            <BlockCard block={definition.trigger} index={0} ctx={ctx} />
            {definition.steps.map(step => <BlockCard key={step.stepId} block={step} index={ctx.numbers.get(step.stepId) ?? 0} ctx={ctx} />)}
            <AppendBar ctx={ctx} target={{ list: "main" }} />
          </div>
        </section>
        <aside className="flow-inspector" aria-label="Inspector" ref={inspector} tabIndex={-1}>
          <button type="button" className="flow-return" onClick={() => {
            const node = canvas.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
            node?.focus({ preventScroll: true });
            node?.scrollIntoView?.({ block: "center" });
          }}><IconArrowLeft width={14} height={14} fill="currentColor" aria-hidden="true" />Back to diagram</button>
          <Tabs value={tab} onChange={setTab} keepMounted={false}>
            <Tabs.List grow aria-label="Inspector views">
              <Tabs.Tab value="settings">Block settings</Tabs.Tab>
              <Tabs.Tab value="trace">Run trace</Tabs.Tab>
              <Tabs.Tab value="history" disabled={!id}>History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="settings" pt="md">
              <BlockSettings
                key={selected.stepId}
                block={selected}
                definition={definition}
                catalog={catalog}
                onActivate={setActiveField}
                active={activeField}
                onChange={next => setDefinition(current => updateBlock(current, selected.stepId, () => next))}
                onReplaceTrigger={type => { setActiveField(null); setDefinition(current => ({
                  ...current,
                  trigger: type === current.trigger.type ? current.trigger
                    : type === "trigger.schedule" ? { stepId: current.trigger.stepId, type, params: { schedule: "every 15m" } }
                    : { stepId: current.trigger.stepId, type, params: { eventType: catalog?.eventTypes.find(e => e.endsWith(".import.completed")) ?? "dev.tantalar.event.import.completed" } },
                })); }}
              />
            </Tabs.Panel>
            <Tabs.Panel value="trace" pt="md">
              <TestRunFeedback feedback={testFeedback} from="trace" />
              {run ? <RunTrace run={run} definition={definition} /> : (
                <Stack gap="xs" className="flow-empty-trace">
                  <Text size="sm" fw={500}>{testFeedback?.tone === "active" ? "Test run in progress" : testFeedback ? "No test result" : "No test run yet"}</Text>
                  <Text size="xs" c="dimmed">Choose a sample and select Test run. A test run checks conditions and renders values. It does not run actions, send requests or start scripts.</Text>
                  <Button size="compact-sm" variant="default" onClick={() => void testRun("trace")} disabled={busy !== null} leftSection={<IconPlayFill width={10} height={10} fill="currentColor" aria-hidden="true" />}>{dirty || !id ? "Save and test run" : "Test run"}</Button>
                </Stack>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <Text size="xs" c="dimmed" className="tantalar-tabular" data-testid="flow-metrics">
                {metrics ? `Last 7 days: ${metrics.runs} ${metrics.runs === 1 ? "run" : "runs"} · ${metrics.failures} failed · average ${formatMs(metrics.averageDurationMs)}` : "Not saved yet"} · Test runs are not counted
              </Text>
              {id ? <RunHistory flowId={id} testing={testFeedback?.tone === "active"} onOpen={(entry) => { setTestFeedback(null); setRun(entry); setTab("trace"); }} /> : null}
            </Tabs.Panel>
          </Tabs>
        </aside>
      </div>
    </Stack>
  );
}
