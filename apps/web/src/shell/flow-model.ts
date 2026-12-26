/**
 * Pure helpers for the Visual Flows editor: block factories,
 * tree edits, starter templates, sentence parts and template variables.
 * Nothing here talks to the server; the server validator stays the authority.
 */
import {
  EventTypes,
  FLOW_LIMITS,
  FLOW_SCHEMA_VERSION,
  flowBlocks,
  type FlowBlock,
  type FlowCatalog,
  type FlowConditionOperator,
  type FlowDefinition,
  type FlowDryRunSample,
  type FlowIfBlock,
  type FlowStepBlock,
  type FlowStepType,
  type FlowTriggerBlock,
} from "@tantalar/contracts";

export interface FlowDraft {
  name: string;
  description: string;
  enabled: boolean;
  definition: FlowDefinition;
}

/** Where a new block goes: the main stack, or one branch of an `If` block. */
export type BlockTarget = { list: "main" } | { list: "then" | "otherwise"; ifId: string };

export const OPERATOR_LABELS: Record<FlowConditionOperator, string> = {
  eq: "equals",
  neq: "does not equal",
  contains: "contains",
  gte: "is at least",
  lte: "is at most",
  exists: "exists",
};

export const BLOCK_LABELS: Record<FlowBlock["type"], string> = {
  "trigger.event": "Event trigger",
  "trigger.schedule": "Schedule trigger",
  "logic.if": "Condition",
  "logic.delay": "Wait",
  "action.tantalar.library.rescan": "Rescan library",
  "action.tantalar.metadata.refresh": "Refresh metadata",
  "action.tantalar.downloads.pause": "Pause downloads",
  "action.tantalar.downloads.resume": "Resume downloads",
  "action.tantalar.webhook.send": "Send webhook",
  "action.tantalar.activity.note": "Add activity note",
  "action.http": "Custom HTTP request",
  "action.script": "Custom script",
};

export type BlockKind = "trigger" | "logic" | "builtin" | "http" | "script";

export function blockKind(type: FlowBlock["type"]): BlockKind {
  if (type.startsWith("trigger.")) return "trigger";
  if (type.startsWith("logic.")) return "logic";
  if (type === "action.http") return "http";
  if (type === "action.script") return "script";
  return "builtin";
}

export const SAMPLE_OPTIONS: ReadonlyArray<{ value: FlowDryRunSample; label: string }> = [
  { value: "import-2160p", label: "2160p import" },
  { value: "import-1080p", label: "1080p import" },
  { value: "tunnel-down", label: "Tunnel down" },
  { value: "download-failed", label: "Download failed" },
  { value: "schedule-tick", label: "Schedule tick" },
];

/** The sample that matches a trigger, so a one-click test run takes a useful path. */
export function defaultSample(trigger: FlowTriggerBlock): FlowDryRunSample {
  if (trigger.type === "trigger.schedule") return "schedule-tick";
  if (trigger.params.eventType === EventTypes.TunnelHealthChanged) return "tunnel-down";
  if (trigger.params.eventType === EventTypes.DownloadFailed) return "download-failed";
  return "import-2160p";
}

/** `dev.tantalar.event.import.completed` → `import.completed`. */
export function shortEventType(type: string): string {
  return type.replace(/^dev\.tantalar\.event\./, "");
}

/** `{{event.payload.quality}}` → `event.payload.quality`; other text stays. */
export function tokenLabel(text: string): string {
  const match = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(text);
  return match ? match[1]! : text;
}

/** Split template text into literal and token parts for highlighted previews. */
export function templateParts(text: string): Array<{ token: boolean; text: string }> {
  const out: Array<{ token: boolean; text: string }> = [];
  const re = /\{\{[^{}]*\}\}/g;
  let index = 0;
  for (const match of text.matchAll(re)) {
    if (match.index > index) out.push({ token: false, text: text.slice(index, match.index) });
    out.push({ token: true, text: match[0] });
    index = match.index + match[0].length;
  }
  if (index < text.length) out.push({ token: false, text: text.slice(index) });
  return out;
}

// ---- Tree edits ----------------------------------------------------------

export function blockCount(definition: FlowDefinition): number {
  return flowBlocks(definition).length;
}

export function findBlock(definition: FlowDefinition, stepId: string): FlowBlock | undefined {
  return flowBlocks(definition).find(block => block.stepId === stepId);
}

/** The `If` block that holds a step, or undefined for main-stack steps. */
export function parentIf(definition: FlowDefinition, stepId: string): FlowIfBlock | undefined {
  for (const step of definition.steps) {
    if (step.type === "logic.if" && [...step.thenSteps, ...step.otherwiseSteps].some(child => child.stepId === stepId)) return step;
  }
  return undefined;
}

export function nextStepId(definition: FlowDefinition): string {
  const used = new Set(flowBlocks(definition).map(block => block.stepId));
  let n = 1;
  while (used.has(`step${n}`)) n += 1;
  return `step${n}`;
}

function mapSteps(steps: FlowStepBlock[], fn: (list: FlowStepBlock[], owner: string | null) => FlowStepBlock[], owner: string | null = null): FlowStepBlock[] {
  const mapped = fn(steps, owner).map(step => step.type === "logic.if"
    ? { ...step, thenSteps: mapSteps(step.thenSteps, fn, `${step.stepId}:then`), otherwiseSteps: mapSteps(step.otherwiseSteps, fn, `${step.stepId}:otherwise`) }
    : step);
  return mapped;
}

export function updateBlock(definition: FlowDefinition, stepId: string, update: (block: FlowBlock) => FlowBlock): FlowDefinition {
  if (definition.trigger.stepId === stepId) return { ...definition, trigger: update(definition.trigger) as FlowTriggerBlock };
  return { ...definition, steps: mapSteps(definition.steps, list => list.map(step => step.stepId === stepId ? update(step) as FlowStepBlock : step)) };
}

export function removeBlock(definition: FlowDefinition, stepId: string): FlowDefinition {
  return { ...definition, steps: mapSteps(definition.steps, list => list.filter(step => step.stepId !== stepId)) };
}

/** Insert at a gap in the original diagram. Removing a preceding sibling shifts the gap left. */
export function moveBlockTo(definition: FlowDefinition, stepId: string, target: BlockTarget, gap: number): FlowDefinition {
  const block = findBlock(definition, stepId);
  if (!block || block.type === "trigger.event" || block.type === "trigger.schedule") return definition;
  if (block.type === "logic.if" && target.list !== "main") return definition;
  const destination = target.list === "main" ? null : `${target.ifId}:${target.list}`;
  let inserted = false;
  const steps = mapSteps(definition.steps, (list, owner) => {
    const from = list.findIndex(step => step.stepId === stepId);
    const next = from < 0 ? list : list.filter(step => step.stepId !== stepId);
    if (owner !== destination || gap < 0 || gap > list.length) return next;
    const index = from >= 0 && from < gap ? gap - 1 : gap;
    if (index === from) return list;
    inserted = true;
    return [...next.slice(0, index), block, ...next.slice(index)];
  });
  return inserted ? { ...definition, steps } : definition;
}

/** Move a step one place up (-1) or down (+1) inside its own list. */
export function moveBlock(definition: FlowDefinition, stepId: string, direction: -1 | 1): FlowDefinition {
  return {
    ...definition,
    steps: mapSteps(definition.steps, list => {
      const index = list.findIndex(step => step.stepId === stepId);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= list.length) return list;
      const next = [...list];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    }),
  };
}

/** Index and length of a step's own list, for disabling move buttons. */
export function siblingPosition(definition: FlowDefinition, stepId: string): { index: number; length: number } {
  const lists: FlowStepBlock[][] = [definition.steps];
  for (const step of definition.steps) if (step.type === "logic.if") lists.push(step.thenSteps, step.otherwiseSteps);
  for (const list of lists) {
    const index = list.findIndex(step => step.stepId === stepId);
    if (index >= 0) return { index, length: list.length };
  }
  return { index: -1, length: 0 };
}

/** Reasons a block type cannot be added at a target, or null when it can. */
export function appendBlocked(definition: FlowDefinition, type: FlowStepType, target: BlockTarget, catalog?: FlowCatalog): string | null {
  if (blockCount(definition) >= FLOW_LIMITS.maxBlocks) return `A flow can have at most ${FLOW_LIMITS.maxBlocks} blocks`;
  if (type === "logic.if" && target.list !== "main") return "Conditions cannot be nested";
  if (type === "action.http" && catalog && !catalog.policy.http.enabled) return "No allowlisted hosts on this server";
  if (type === "action.script" && catalog && !catalog.policy.scripts.enabled) return "Scripts are off on this server";
  return null;
}

export function appendBlock(definition: FlowDefinition, block: FlowStepBlock, target: BlockTarget): FlowDefinition {
  if (target.list === "main") return { ...definition, steps: [...definition.steps, block] };
  return {
    ...definition,
    steps: definition.steps.map(step => step.stepId === target.ifId && step.type === "logic.if"
      ? { ...step, [target.list === "then" ? "thenSteps" : "otherwiseSteps"]: [...(target.list === "then" ? step.thenSteps : step.otherwiseSteps), block] }
      : step),
  };
}

export function createBlock(type: FlowStepType, stepId: string, catalog?: FlowCatalog): FlowStepBlock {
  switch (type) {
    case "logic.if": return { stepId, type, params: { left: "{{event.type}}", operator: "eq", right: "" }, thenSteps: [], otherwiseSteps: [] };
    case "logic.delay": return { stepId, type, params: { seconds: 30 } };
    case "action.tantalar.library.rescan": return { stepId, type, params: { libraryId: "{{event.payload.libraryId}}" } };
    case "action.tantalar.metadata.refresh": return { stepId, type, params: { itemKey: "{{event.payload.itemKey}}" } };
    case "action.tantalar.downloads.pause": return { stepId, type, params: { clients: "all" } };
    case "action.tantalar.downloads.resume": return { stepId, type, params: { clients: "all" } };
    case "action.tantalar.webhook.send": return { stepId, type, params: { targetId: "" } };
    case "action.tantalar.activity.note": return { stepId, type, params: { message: "Flow ran for {{event.type}}", severity: "info" } };
    case "action.http": {
      const host = catalog?.policy.http.allowHosts.find(entry => /^[a-z0-9.-]+$/i.test(entry) && !/^[\d.]+$/.test(entry)) ?? catalog?.policy.http.allowHosts[0] ?? "example.invalid";
      return { stepId, type, params: { method: "POST", url: `https://${host}/`, bodyTemplate: "{\"event\": \"{{event.type}}\"}", timeoutMs: 5000 } };
    }
    case "action.script": return { stepId, type, params: { scriptName: catalog?.policy.scripts.availableScripts[0] ?? "", args: [], timeoutMs: 15000 } };
  }
}

// ---- Starter templates ---------------------------------------------------

export interface StarterTemplate {
  id: string;
  name: string;
  summary: string;
  draft: () => FlowDraft;
}

const definition = (trigger: FlowTriggerBlock, steps: FlowStepBlock[]): FlowDefinition => ({ schemaVersion: FLOW_SCHEMA_VERSION, trigger, steps });

export const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  {
    id: "4k-import-alert",
    name: "4K import alert",
    summary: "Note each 2160p import and refresh its metadata",
    draft: () => ({
      name: "4K import alert",
      description: "Notes each 2160p import and refreshes its metadata. Other imports get a short note.",
      enabled: false,
      definition: definition({ stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } }, [
        {
          stepId: "step1", type: "logic.if", params: { left: "{{event.payload.quality}}", operator: "eq", right: "2160p" },
          thenSteps: [
            { stepId: "step2", type: "action.tantalar.activity.note", params: { message: "4K import: {{event.payload.title}}", severity: "info" } },
            { stepId: "step3", type: "action.tantalar.metadata.refresh", params: { itemKey: "{{event.payload.itemKey}}" } },
          ],
          otherwiseSteps: [
            { stepId: "step4", type: "action.tantalar.activity.note", params: { message: "Import at {{event.payload.quality}}: {{event.payload.title}}", severity: "info" } },
          ],
        },
      ]),
    }),
  },
  {
    id: "vpn-drop-guard",
    name: "VPN drop guard",
    summary: "Pause downloads when the tunnel goes down",
    draft: () => ({
      name: "VPN drop guard",
      description: "Pauses all downloads when the VPN tunnel goes down, and resumes them when it recovers.",
      enabled: false,
      definition: definition({ stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.TunnelHealthChanged } }, [
        {
          stepId: "step1", type: "logic.if", params: { left: "{{event.payload.health}}", operator: "eq", right: "down" },
          thenSteps: [
            { stepId: "step2", type: "action.tantalar.downloads.pause", params: { clients: "all" } },
            { stepId: "step3", type: "action.tantalar.activity.note", params: { message: "VPN tunnel down. Downloads paused.", severity: "warning" } },
          ],
          otherwiseSteps: [
            { stepId: "step4", type: "action.tantalar.downloads.resume", params: { clients: "all" } },
          ],
        },
      ]),
    }),
  },
  {
    id: "failed-download-triage",
    name: "Failed download triage",
    summary: "Record why a download failed",
    draft: () => ({
      name: "Failed download triage",
      description: "Records each failed download with its error.",
      enabled: false,
      definition: definition({ stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.DownloadFailed } }, [
        { stepId: "step1", type: "action.tantalar.activity.note", params: { message: "Download failed for {{event.payload.itemKey}}: {{event.payload.error}}", severity: "warning" } },
      ]),
    }),
  },
];

export function emptyDraft(): FlowDraft {
  return {
    name: "Untitled flow",
    description: "",
    enabled: false,
    definition: definition({ stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } }, []),
  };
}

// ---- Template variables --------------------------------------------------

const EVENT_COMMON = ["event.type", "event.occurredAt", "event.subject", "event.correlationId"];
const EVENT_PAYLOAD: Record<string, string[]> = {
  [EventTypes.ImportCompleted]: ["itemKey", "title", "quality", "libraryId", "libraryName", "destinationPath", "upgraded"],
  [EventTypes.TunnelHealthChanged]: ["health", "clientId", "dispatchBlocked"],
  [EventTypes.DownloadFailed]: ["downloadId", "itemKey", "error"],
};

const STEP_OUTPUTS: Partial<Record<FlowBlock["type"], string[]>> = {
  "trigger.event": ["matched", "eventType"],
  "trigger.schedule": ["schedule", "firedAt"],
  "action.http": ["status", "ok", "bodyPreview"],
  "action.script": ["exitCode", "stdout", "stderr"],
};

/**
 * Variables a block may use: event fields, plus outputs of steps that run
 * before it. Steps inside an `If` branch are not visible after the `If`.
 */
export function availableVariables(definition: FlowDefinition, stepId: string): { event: string[]; steps: string[] } {
  const trigger = definition.trigger;
  const payload = trigger.type === "trigger.event" ? EVENT_PAYLOAD[trigger.params.eventType] ?? [] : ["flowId", "schedule"];
  const event = [...EVENT_COMMON, ...payload.map(key => `event.payload.${key}`)];
  if (stepId === trigger.stepId) return { event, steps: [] };
  const upstream: FlowBlock[] = [trigger];
  const walk = (list: FlowStepBlock[]): boolean => {
    for (const step of list) {
      if (step.stepId === stepId) return true;
      if (step.type === "logic.if") {
        const seen = upstream.length;
        if (walk(step.thenSteps)) return true;
        // Then-branch outputs are not visible in the Otherwise branch.
        upstream.length = seen;
        if (walk(step.otherwiseSteps)) return true;
        upstream.length = seen;
      }
      upstream.push(step);
    }
    return false;
  };
  walk(definition.steps);
  const steps = upstream.flatMap(block => (STEP_OUTPUTS[block.type] ?? []).map(key => `step.${block.stepId}.${key}`));
  return { event, steps };
}

/** Insert `{{path}}` at a caret position. */
export function insertToken(value: string, path: string, start = value.length, end = start): { value: string; caret: number } {
  const token = `{{${path}}}`;
  return { value: value.slice(0, start) + token + value.slice(end), caret: start + token.length };
}

/** Map a validator path such as `steps[0].thenSteps[1].params.url` to a block id. */
export function blockIdForIssuePath(definition: FlowDefinition, path: string): string | null {
  if (path === "trigger" || path.startsWith("trigger.")) return definition.trigger.stepId;
  const main = /^steps\[(\d+)\](?:\.(thenSteps|otherwiseSteps)\[(\d+)\])?/.exec(path);
  if (!main) return null;
  const step = definition.steps[Number(main[1])];
  if (!step) return null;
  if (main[2] && step.type === "logic.if") return (main[2] === "thenSteps" ? step.thenSteps : step.otherwiseSteps)[Number(main[3])]?.stepId ?? step.stepId;
  return step.stepId;
}

export function draftsEqual(a: FlowDraft, b: FlowDraft): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
