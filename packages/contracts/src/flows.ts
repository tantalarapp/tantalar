/**
 * Visual Flows: versioned Flow DSL, run/step trace shapes, admin
 * API response shapes, and the strict DSL validator.
 *
 * The validator is pure. It accepts untrusted JSON (API bodies, backup
 * files) and either returns a freshly built definition that holds only known
 * keys, or a list of path-addressed issues. It never evaluates templates.
 */
import { EventTypes } from "./index.js";

export const FLOW_SCHEMA_VERSION = 1 as const;

/** Hard structural limits. */
export const FLOW_LIMITS = {
  maxBlocks: 20,
  maxIfDepth: 1,
  delaySeconds: { min: 1, max: 300 },
  httpTimeoutMs: { min: 1000, max: 15000 },
  scriptTimeoutMs: { min: 1000, max: 30000 },
  maxNameLength: 120,
  maxDescriptionLength: 2000,
  maxStringLength: 2048,
  maxBodyTemplateBytes: 64 * 1024,
  maxHeaders: 32,
  maxScriptArgs: 32,
  maxFilters: 10,
} as const;

export const FLOW_CONDITION_OPERATORS = ["eq", "neq", "contains", "gte", "lte", "exists"] as const;
export type FlowConditionOperator = (typeof FLOW_CONDITION_OPERATORS)[number];

export const FLOW_HTTP_METHODS = ["GET", "POST", "PUT"] as const;
export type FlowHttpMethod = (typeof FLOW_HTTP_METHODS)[number];

export const FLOW_DOWNLOAD_CLIENTS = ["torrent-native", "usenet-native", "all"] as const;
export type FlowDownloadClients = (typeof FLOW_DOWNLOAD_CLIENTS)[number];

/** `left` is exactly one template token; `right` is a literal or template string. */
export interface FlowCondition {
  left: string;
  operator: FlowConditionOperator;
  right?: string;
}

interface BlockBase<T extends string, P> {
  stepId: string;
  type: T;
  params: P;
  /** Muted blocks stay in the definition but are skipped at run time. */
  muted?: boolean;
}

export type FlowEventTriggerBlock = BlockBase<"trigger.event", { eventType: string; filters?: FlowCondition[] }>;
export type FlowScheduleTriggerBlock = BlockBase<"trigger.schedule", { schedule: string }>;
export type FlowTriggerBlock = FlowEventTriggerBlock | FlowScheduleTriggerBlock;

export interface FlowIfBlock extends BlockBase<"logic.if", FlowCondition> {
  thenSteps: FlowStepBlock[];
  otherwiseSteps: FlowStepBlock[];
}
export type FlowDelayBlock = BlockBase<"logic.delay", { seconds: number }>;
export type FlowLibraryRescanBlock = BlockBase<"action.tantalar.library.rescan", { libraryId: string }>;
export type FlowMetadataRefreshBlock = BlockBase<"action.tantalar.metadata.refresh", { itemKey: string }>;
export type FlowDownloadsPauseBlock = BlockBase<"action.tantalar.downloads.pause", { clients: FlowDownloadClients }>;
export type FlowDownloadsResumeBlock = BlockBase<"action.tantalar.downloads.resume", { clients: FlowDownloadClients }>;
export type FlowWebhookSendBlock = BlockBase<"action.tantalar.webhook.send", { targetId: string; note?: string }>;
export type FlowActivityNoteBlock = BlockBase<"action.tantalar.activity.note", { message: string; severity: "info" | "warning" }>;
export type FlowHttpBlock = BlockBase<"action.http", {
  method: FlowHttpMethod;
  url: string;
  headers?: Record<string, string>;
  /** Header name → secret reference (`store:<name>` or `env:TANTALAR_FLOW_SECRET_<NAME>`). Never a value. */
  secretHeaderRefs?: Record<string, string>;
  bodyTemplate?: string;
  timeoutMs: number;
}>;
export type FlowScriptBlock = BlockBase<"action.script", { scriptName: string; args: string[]; timeoutMs: number }>;

export type FlowStepBlock =
  | FlowIfBlock
  | FlowDelayBlock
  | FlowLibraryRescanBlock
  | FlowMetadataRefreshBlock
  | FlowDownloadsPauseBlock
  | FlowDownloadsResumeBlock
  | FlowWebhookSendBlock
  | FlowActivityNoteBlock
  | FlowHttpBlock
  | FlowScriptBlock;

export type FlowBlock = FlowTriggerBlock | FlowStepBlock;
export type FlowTriggerType = FlowTriggerBlock["type"];
export type FlowStepType = FlowStepBlock["type"];
export type FlowBlockType = FlowBlock["type"];

export const FLOW_TRIGGER_TYPES: readonly FlowTriggerType[] = ["trigger.event", "trigger.schedule"];
export const FLOW_BUILTIN_ACTION_TYPES = [
  "action.tantalar.library.rescan",
  "action.tantalar.metadata.refresh",
  "action.tantalar.downloads.pause",
  "action.tantalar.downloads.resume",
  "action.tantalar.webhook.send",
  "action.tantalar.activity.note",
] as const;
export const FLOW_STEP_TYPES: readonly FlowStepType[] = [
  "logic.if",
  "logic.delay",
  ...FLOW_BUILTIN_ACTION_TYPES,
  "action.http",
  "action.script",
];

export interface FlowDefinition {
  schemaVersion: typeof FLOW_SCHEMA_VERSION;
  trigger: FlowTriggerBlock;
  steps: FlowStepBlock[];
}

// ---- Run and step traces -------------------------------------------------

export type FlowRunMode = "live" | "dry_run";
export type FlowRunStatus = "running" | "succeeded" | "failed" | "skipped_loop" | "skipped_overloaded" | "skipped_no_match";
export type FlowStepStatus = "ok" | "failed" | "skipped" | "muted" | "dry_ok";

export interface FlowStepTrace {
  stepId: string;
  type: FlowBlockType;
  status: FlowStepStatus;
  startedAt: string;
  durationMs: number;
  /** Rendered, secret-free parameters (dry-run preview or live input). */
  rendered?: Record<string, unknown>;
  /** Secret-free step output for `{{step.<id>.*}}` references. */
  output?: Record<string, unknown>;
  /** Sanitized error summary; never contains secrets. */
  error?: string;
  /** Branch taken by a `logic.if` step. */
  branch?: "then" | "otherwise";
}

export interface FlowRunRecord {
  id: string;
  flowId: string;
  correlationId: string;
  causationId: string | null;
  triggerEventId: string | null;
  mode: FlowRunMode;
  status: FlowRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  steps: FlowStepTrace[];
  errorSummary: string | null;
}

/** One link of `metadata.flowChain` on events that a flow run emits (loop guard). */
export interface FlowChainEntry {
  flowId: string;
  /** 1 for the first flow in the chain. */
  depth: number;
}

/** Runtime bounds of the flow engine. */
export const FLOW_RUNTIME_LIMITS = {
  maxChainDepth: 3,
  maxConcurrentPerFlow: 2,
  maxConcurrentGlobal: 8,
  maxQueued: 32,
  runTimeoutMs: 60_000,
  runHistoryPerFlow: 200,
} as const;

/** Built-in fixture envelopes for `POST /api/v1/flows/:id/dry-run`. */
export const FLOW_DRY_RUN_SAMPLES = ["import-2160p", "import-1080p", "tunnel-down", "download-failed", "schedule-tick"] as const;
export type FlowDryRunSample = (typeof FLOW_DRY_RUN_SAMPLES)[number];

// ---- Admin API shapes ----------------------------------------------------

export type FlowKind = "builtin" | "http" | "script";

export interface FlowRunMetrics {
  /** Runs started in the last 7 days. */
  runs: number;
  failures: number;
  /** Mean duration of finished runs in the last 7 days, or null. */
  averageDurationMs: number | null;
}

export interface FlowSummary {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  schemaVersion: number;
  triggerType: FlowTriggerType;
  /** Event type for event triggers; schedule text for schedule triggers. */
  triggerDetail: string;
  blockCount: number;
  usesHttp: boolean;
  usesScript: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: FlowRunStatus | null;
  metrics7d: FlowRunMetrics;
}

export interface FlowRecord extends FlowSummary {
  definition: FlowDefinition;
}

export interface FlowListResponse {
  flows: FlowSummary[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface FlowRunListResponse {
  runs: FlowRunRecord[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface FlowCatalogField {
  name: string;
  kind: "string" | "template" | "integer" | "boolean" | "enum" | "string[]" | "record" | "secret-ref-record" | "condition" | "condition[]" | "steps";
  required: boolean;
  options?: readonly string[];
  min?: number;
  max?: number;
}

export interface FlowCatalogBlock {
  type: FlowBlockType;
  category: "trigger" | "logic" | "builtin" | "http" | "script";
  label: string;
  /** Parameter fields with their type and limits; drives the editor form. */
  fields: FlowCatalogField[];
  /** False when host policy blocks the block (scripts disabled, empty HTTP allowlist). */
  available: boolean;
}

export interface FlowCatalog {
  schemaVersion: typeof FLOW_SCHEMA_VERSION;
  limits: typeof FLOW_LIMITS;
  eventTypes: string[];
  conditionOperators: readonly FlowConditionOperator[];
  blocks: FlowCatalogBlock[];
  policy: {
    http: { enabled: boolean; allowHosts: string[] };
    /** `availableScripts`: safe regular-file names in the scripts directory; empty when scripts are disabled. */
    scripts: { enabled: boolean; availableScripts: string[] };
  };
}

// ---- Validator -----------------------------------------------------------

export interface FlowValidationIssue {
  path: string;
  message: string;
}

export type FlowValidationResult =
  | { ok: true; definition: FlowDefinition }
  | { ok: false; issues: FlowValidationIssue[] };

export class FlowValidationError extends Error {
  readonly statusCode = 400;
  constructor(readonly issues: FlowValidationIssue[]) {
    super(`Invalid flow definition: ${issues.slice(0, 3).map(entry => `${entry.path || "definition"}: ${entry.message}`).join("; ")}`);
    this.name = "FlowValidationError";
  }
}

const STEP_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const SECRET_REF_RE = /^(store:[a-z0-9][a-z0-9._-]{0,63}|env:TANTALAR_FLOW_SECRET_[A-Z0-9_]{1,64})$/;
/** Headers that carry credentials must use secretHeaderRefs, never inline values. */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "x-emby-authorization", "key", "x-key", "auth", "x-auth"]);
/** Header name parts that mark a credential (`X-Plex-Token`, `Private-Token`, `X-Goog-Api-Key`, `X-Client-Secret`, ...). */
const CREDENTIAL_HEADER_RE = /token|secret|passw(?:or)?d|api-?key|auth-?key|access-?key|private-?key|credential|signature|session/i;
/** Connection and framing headers that the HTTP executor owns. */
const RESERVED_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "keep-alive", "proxy-connection", "te", "trailer", "upgrade", "expect"]);
/** Query parameter names that carry credentials and must never be inline in a URL. */
const CREDENTIAL_QUERY_PARAMS = new Set(["key", "auth", "sig", "pwd", "pass", "apikey", "api_key", "api-key"]);
const CREDENTIAL_QUERY_RE = /token|secret|passw(?:or)?d|api[-_]?key|auth[-_]?key|access[-_]?key|private[-_]?key|credential|signature/i;

/** True when a header name carries a credential and must use `secretHeaderRefs`. */
export function isCredentialHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return CREDENTIAL_HEADERS.has(lower) || CREDENTIAL_HEADER_RE.test(lower);
}

/** True for connection and framing headers that a flow must not set. */
export function isReservedHttpHeaderName(name: string): boolean {
  return RESERVED_HEADERS.has(name.toLowerCase());
}

/** True when a URL query parameter name carries a credential. */
export function isCredentialQueryParam(name: string): boolean {
  const lower = name.toLowerCase();
  return CREDENTIAL_QUERY_PARAMS.has(lower) || CREDENTIAL_QUERY_RE.test(lower);
}
const SCHEDULE_EVERY_RE = /^every (\d+)([smh])$/;
const SCHEDULE_DAILY_RE = /^daily (\d{2}):(\d{2})$/;

/**
 * Same grammar and bounds as `nextRunAt` in apps/server/src/scheduler.ts:
 * `every <N>(s|m|h)` (interval at most 365 days) or `daily HH:MM` UTC.
 */
export function isValidFlowSchedule(schedule: string): boolean {
  const every = SCHEDULE_EVERY_RE.exec(schedule);
  if (every) {
    const n = Number(every[1]);
    const ms = n * { s: 1000, m: 60_000, h: 3_600_000 }[every[2] as "s" | "m" | "h"];
    return Number.isSafeInteger(n) && n >= 1 && ms <= 365 * 86_400_000;
  }
  const daily = SCHEDULE_DAILY_RE.exec(schedule);
  return !!daily && Number(daily[1]) <= 23 && Number(daily[2]) <= 59;
}

/** A script name is a plain basename: no separators, no traversal, no NUL, no leading '.' or '-'. */
export function isSafeScriptName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= 128 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    !name.includes("..") &&
    !name.startsWith(".") &&
    !name.startsWith("-") &&
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}

export type FlowTemplateToken =
  | { source: "event"; path: string[] }
  | { source: "step"; stepId: string; path: string[] };

/** Parse the inside of one `{{...}}` token. Returns null when it is not a valid token. */
export function parseFlowTemplateToken(inner: string): FlowTemplateToken | null {
  const segments = inner.trim().split(".");
  if (segments.some(segment => !PATH_SEGMENT_RE.test(segment) || FORBIDDEN_SEGMENTS.has(segment))) return null;
  if (segments[0] === "event" && segments.length >= 2) return { source: "event", path: segments.slice(1) };
  if (segments[0] === "step" && segments.length >= 3 && STEP_ID_RE.test(segments[1]!)) {
    return { source: "step", stepId: segments[1]!, path: segments.slice(2) };
  }
  return null;
}

/** Return every token in a template string, or an error for the first malformed or unclosed one. */
export function scanFlowTemplate(text: string): { tokens: FlowTemplateToken[] } | { error: string } {
  const tokens: FlowTemplateToken[] = [];
  let index = 0;
  while (index < text.length) {
    // A literal "}}" outside a token is plain text (for example nested JSON
    // such as {"a":{"b":1}}). Only "{{" opens a token.
    const open = text.indexOf("{{", index);
    if (open < 0) break;
    const close = text.indexOf("}}", open + 2);
    if (close < 0) return { error: "unterminated '{{' in template" };
    const inner = text.slice(open + 2, close);
    if (inner.includes("{")) return { error: "nested '{{' in template" };
    const token = parseFlowTemplateToken(inner);
    if (!token) return { error: `invalid template token '{{${inner.slice(0, 80)}}}'` };
    tokens.push(token);
    index = close + 2;
  }
  return { tokens };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

interface Context {
  issues: FlowValidationIssue[];
  blockCount: number;
  stepIds: Set<string>;
}

function issue(ctx: Context, path: string, message: string): void {
  if (ctx.issues.length < 100) ctx.issues.push({ path, message });
}

function onlyKeys(ctx: Context, path: string, value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issue(ctx, path ? `${path}.${key}` : key, "unknown field");
  }
}

/**
 * Validate a string. With `templated` set, it may hold template tokens whose
 * step references must name an upstream step; without it, tokens are refused.
 */
function str(
  ctx: Context,
  path: string,
  value: unknown,
  opts: { required?: boolean; max?: number; templated?: Set<string>; allowEmpty?: boolean } = {},
): string | undefined {
  if (value === undefined && !opts.required) return undefined;
  if (typeof value !== "string") {
    issue(ctx, path, "must be a string");
    return undefined;
  }
  const max = opts.max ?? FLOW_LIMITS.maxStringLength;
  if (value.length > max) issue(ctx, path, `must be at most ${max} characters`);
  if (!opts.allowEmpty && value.trim() === "") issue(ctx, path, "must not be empty");
  if (value.includes("\0")) issue(ctx, path, "must not contain NUL");
  if (opts.templated === undefined) {
    if (value.includes("{{") || value.includes("}}")) issue(ctx, path, "template tokens are not allowed here");
  } else {
    checkTemplate(ctx, path, value, opts.templated);
  }
  return value;
}

function checkTemplate(ctx: Context, path: string, value: string, available: Set<string>): void {
  const scanned = scanFlowTemplate(value);
  if ("error" in scanned) {
    issue(ctx, path, scanned.error);
    return;
  }
  for (const token of scanned.tokens) {
    if (token.source === "step" && !available.has(token.stepId)) {
      issue(ctx, path, `unknown or downstream step reference '${token.stepId}'`);
    }
  }
}

function int(ctx: Context, path: string, value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    issue(ctx, path, "must be an integer");
    return undefined;
  }
  if (value < min || value > max) issue(ctx, path, `must be between ${min} and ${max}`);
  return value;
}

function oneOf<T extends string>(ctx: Context, path: string, value: unknown, options: readonly T[]): T | undefined {
  if (typeof value !== "string" || !options.includes(value as T)) {
    issue(ctx, path, `must be one of ${options.join(", ")}`);
    return undefined;
  }
  return value as T;
}

function condition(ctx: Context, path: string, value: unknown, available: Set<string>): FlowCondition {
  if (!isRecord(value)) {
    issue(ctx, path, "must be an object");
    return { left: "", operator: "exists" };
  }
  onlyKeys(ctx, path, value, ["left", "operator", "right"]);
  const left = str(ctx, `${path}.left`, value.left, { required: true, templated: available }) ?? "";
  if (left && !/^\{\{[^{}]+\}\}$/.test(left)) issue(ctx, `${path}.left`, "must be exactly one template token");
  const operator = oneOf(ctx, `${path}.operator`, value.operator, FLOW_CONDITION_OPERATORS) ?? "exists";
  const out: FlowCondition = { left, operator };
  if (operator === "exists") {
    if (value.right !== undefined) issue(ctx, `${path}.right`, "must be omitted for the exists operator");
  } else {
    const right = str(ctx, `${path}.right`, value.right, { required: true, templated: available, allowEmpty: true });
    if (right !== undefined) out.right = right;
  }
  return out;
}

function headerRecord(
  ctx: Context,
  path: string,
  value: unknown,
  check: (name: string, entry: unknown, entryPath: string) => string | undefined,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    issue(ctx, path, "must be an object");
    return undefined;
  }
  const names = Object.keys(value);
  if (names.length > FLOW_LIMITS.maxHeaders) issue(ctx, path, `must have at most ${FLOW_LIMITS.maxHeaders} entries`);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  const seen = new Set<string>();
  for (const name of names) {
    const entryPath = `${path}.${name}`;
    if (!HEADER_NAME_RE.test(name) || FORBIDDEN_SEGMENTS.has(name)) {
      issue(ctx, entryPath, "invalid header name");
      continue;
    }
    if (seen.has(name.toLowerCase())) issue(ctx, entryPath, "duplicate header name");
    seen.add(name.toLowerCase());
    const checked = check(name, value[name], entryPath);
    if (checked !== undefined) out[name] = checked;
  }
  return { ...out };
}

function checkUrl(ctx: Context, path: string, url: string): void {
  // The authority must follow "scheme://" directly and be non-empty. This
  // refuses "http:///host" and "https:////host", which WHATWG URL parsing
  // would otherwise repair into a host built from later text.
  const head = /^(https?):\/\/([^/?#\\]+)/i.exec(url);
  if (!head) {
    issue(ctx, path, "must be an absolute http:// or https:// URL with a host");
    return;
  }
  if (url.includes("\\")) issue(ctx, path, "must not contain backslashes");
  if (/\s/.test(url)) issue(ctx, path, "must not contain whitespace");
  const authority = head[2]!;
  if (/[{}]/.test(authority)) {
    issue(ctx, path, "host must not contain template tokens");
    return;
  }
  if (authority.includes("@")) {
    issue(ctx, path, "must not contain credentials; use secretHeaderRefs");
    return;
  }
  // Replace tokens with a neutral placeholder to check the remaining syntax.
  let parsed: URL;
  try {
    parsed = new URL(url.replace(/\{\{[^{}]*\}\}/g, "x"));
  } catch {
    issue(ctx, path, "must be a valid URL");
    return;
  }
  // The parsed host must be exactly the literal host text. This refuses
  // hosts that the parser rewrites (numeric IPv4 forms, Unicode names, ...).
  const literalHost = (authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.replace(/:\d*$/, "")).toLowerCase();
  if (!parsed.hostname || parsed.hostname !== literalHost) issue(ctx, path, "host must be a plain host name or IP address");
  if (parsed.username || parsed.password) issue(ctx, path, "must not contain credentials; use secretHeaderRefs");
  // Query parameter names are literal text, and none may name a credential.
  const query = /\?([^#]*)/.exec(url)?.[1] ?? "";
  for (const pair of query.split("&")) {
    if (!pair) continue;
    const rawName = pair.split("=", 1)[0]!;
    if (/[{}]/.test(rawName)) {
      issue(ctx, path, "query parameter names must not contain template tokens");
      continue;
    }
    let name = rawName;
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, " "));
    } catch {
      // Keep the raw name; URL parsing already accepted it.
    }
    if (isCredentialQueryParam(name)) issue(ctx, path, `must not carry the credential query parameter '${name}'; use secretHeaderRefs`);
  }
}

function block(
  ctx: Context,
  path: string,
  value: unknown,
  available: Set<string>,
  depth: number,
  role: "trigger" | "step",
): FlowBlock | null {
  ctx.blockCount += 1;
  if (!isRecord(value)) {
    issue(ctx, path, "must be an object");
    return null;
  }
  const type = value.type;
  const allowedTypes: readonly string[] = role === "trigger" ? FLOW_TRIGGER_TYPES : FLOW_STEP_TYPES;
  if (typeof type !== "string" || !allowedTypes.includes(type)) {
    issue(ctx, `${path}.type`, role === "trigger" ? "must be a trigger block type" : `unknown or misplaced block type '${String(type).slice(0, 80)}'`);
    return null;
  }
  onlyKeys(ctx, path, value, type === "logic.if" ? ["stepId", "type", "params", "muted", "thenSteps", "otherwiseSteps"] : ["stepId", "type", "params", "muted"]);

  const stepId = typeof value.stepId === "string" ? value.stepId : "";
  if (!STEP_ID_RE.test(stepId)) issue(ctx, `${path}.stepId`, "must be a non-empty identifier (a letter, then letters, digits, '_' or '-'; max 64)");
  else if (ctx.stepIds.has(stepId)) issue(ctx, `${path}.stepId`, `duplicate stepId '${stepId}'`);
  else ctx.stepIds.add(stepId);
  if (value.muted !== undefined && typeof value.muted !== "boolean") issue(ctx, `${path}.muted`, "must be a boolean");
  if (role === "trigger" && value.muted !== undefined) issue(ctx, `${path}.muted`, "a trigger cannot be muted");

  const p = `${path}.params`;
  let params: Record<string, unknown> = {};
  if (isRecord(value.params)) params = value.params;
  else issue(ctx, p, "must be an object");
  const base = { stepId, type, ...(value.muted === true ? { muted: true } : {}) };
  // Templates in a step may reference the trigger and earlier steps only.
  const templated = new Set(available);

  switch (type) {
    case "trigger.event": {
      onlyKeys(ctx, p, params, ["eventType", "filters"]);
      const eventType = typeof params.eventType === "string" ? params.eventType : "";
      if (!(Object.values(EventTypes) as string[]).includes(eventType)) issue(ctx, `${p}.eventType`, "must be a known event type");
      const out: FlowEventTriggerBlock["params"] = { eventType };
      if (params.filters !== undefined) {
        if (!Array.isArray(params.filters)) issue(ctx, `${p}.filters`, "must be an array");
        else {
          if (params.filters.length > FLOW_LIMITS.maxFilters) issue(ctx, `${p}.filters`, `must have at most ${FLOW_LIMITS.maxFilters} entries`);
          // Filters run before any step: only {{event.*}} tokens are valid.
          out.filters = params.filters.map((filter, index) => condition(ctx, `${p}.filters[${index}]`, filter, new Set()));
        }
      }
      return { ...base, type, params: out } as FlowEventTriggerBlock;
    }
    case "trigger.schedule": {
      onlyKeys(ctx, p, params, ["schedule"]);
      const schedule = typeof params.schedule === "string" ? params.schedule : "";
      if (!isValidFlowSchedule(schedule)) issue(ctx, `${p}.schedule`, "must be 'every <N>(s|m|h)' or 'daily HH:MM' (UTC)");
      return { ...base, type, params: { schedule } } as FlowScheduleTriggerBlock;
    }
    case "logic.if": {
      const cond = condition(ctx, p, params, templated);
      if (depth >= FLOW_LIMITS.maxIfDepth) {
        // Do not descend: deep payloads must fail validation, not the stack.
        issue(ctx, path, `If blocks may be nested at most ${FLOW_LIMITS.maxIfDepth} level deep`);
        return { ...base, type, params: cond, thenSteps: [], otherwiseSteps: [] } as FlowIfBlock;
      }
      const branch = (key: "thenSteps" | "otherwiseSteps"): FlowStepBlock[] => {
        const steps = value[key];
        if (!Array.isArray(steps)) {
          issue(ctx, `${path}.${key}`, "must be an array");
          return [];
        }
        if (steps.length > FLOW_LIMITS.maxBlocks) {
          issue(ctx, `${path}.${key}`, `a flow may have at most ${FLOW_LIMITS.maxBlocks} blocks`);
          return [];
        }
        return stepList(ctx, `${path}.${key}`, steps, new Set([...templated, stepId]), depth + 1);
      };
      return { ...base, type, params: cond, thenSteps: branch("thenSteps"), otherwiseSteps: branch("otherwiseSteps") } as FlowIfBlock;
    }
    case "logic.delay": {
      onlyKeys(ctx, p, params, ["seconds"]);
      const seconds = int(ctx, `${p}.seconds`, params.seconds, FLOW_LIMITS.delaySeconds.min, FLOW_LIMITS.delaySeconds.max) ?? 0;
      return { ...base, type, params: { seconds } } as FlowDelayBlock;
    }
    case "action.tantalar.library.rescan": {
      onlyKeys(ctx, p, params, ["libraryId"]);
      return { ...base, type, params: { libraryId: str(ctx, `${p}.libraryId`, params.libraryId, { required: true, max: 256, templated }) ?? "" } } as FlowLibraryRescanBlock;
    }
    case "action.tantalar.metadata.refresh": {
      onlyKeys(ctx, p, params, ["itemKey"]);
      return { ...base, type, params: { itemKey: str(ctx, `${p}.itemKey`, params.itemKey, { required: true, max: 512, templated }) ?? "" } } as FlowMetadataRefreshBlock;
    }
    case "action.tantalar.downloads.pause":
    case "action.tantalar.downloads.resume": {
      onlyKeys(ctx, p, params, ["clients"]);
      return { ...base, type, params: { clients: oneOf(ctx, `${p}.clients`, params.clients, FLOW_DOWNLOAD_CLIENTS) ?? "all" } } as FlowDownloadsPauseBlock;
    }
    case "action.tantalar.webhook.send": {
      onlyKeys(ctx, p, params, ["targetId", "note"]);
      const out: FlowWebhookSendBlock["params"] = { targetId: str(ctx, `${p}.targetId`, params.targetId, { required: true, max: 256 }) ?? "" };
      const note = str(ctx, `${p}.note`, params.note, { templated, allowEmpty: true });
      if (note !== undefined) out.note = note;
      return { ...base, type, params: out } as FlowWebhookSendBlock;
    }
    case "action.tantalar.activity.note": {
      onlyKeys(ctx, p, params, ["message", "severity"]);
      return {
        ...base,
        type,
        params: {
          message: str(ctx, `${p}.message`, params.message, { required: true, templated }) ?? "",
          severity: oneOf(ctx, `${p}.severity`, params.severity, ["info", "warning"] as const) ?? "info",
        },
      } as FlowActivityNoteBlock;
    }
    case "action.http": {
      onlyKeys(ctx, p, params, ["method", "url", "headers", "secretHeaderRefs", "bodyTemplate", "timeoutMs"]);
      const method = oneOf(ctx, `${p}.method`, params.method, FLOW_HTTP_METHODS) ?? "GET";
      const url = str(ctx, `${p}.url`, params.url, { required: true, templated }) ?? "";
      if (url) checkUrl(ctx, `${p}.url`, url);
      const headers = headerRecord(ctx, `${p}.headers`, params.headers, (name, entry, entryPath) => {
        if (isReservedHttpHeaderName(name)) {
          issue(ctx, entryPath, "connection and framing headers cannot be set");
          return undefined;
        }
        if (isCredentialHeaderName(name)) {
          issue(ctx, entryPath, "credential headers must use secretHeaderRefs");
          return undefined;
        }
        const header = str(ctx, entryPath, entry, { required: true, max: 1024, templated, allowEmpty: true });
        if (header !== undefined && /[\r\n]/.test(header)) issue(ctx, entryPath, "must not contain line breaks");
        return header;
      });
      const secretHeaderRefs = headerRecord(ctx, `${p}.secretHeaderRefs`, params.secretHeaderRefs, (name, entry, entryPath) => {
        if (isReservedHttpHeaderName(name)) {
          issue(ctx, entryPath, "connection and framing headers cannot be set");
          return undefined;
        }
        if (typeof entry !== "string" || !SECRET_REF_RE.test(entry) || FORBIDDEN_SEGMENTS.has(entry.slice(entry.indexOf(":") + 1))) {
          issue(ctx, entryPath, "must be a secret reference ('store:<name>' or 'env:TANTALAR_FLOW_SECRET_<NAME>'), never a value");
          return undefined;
        }
        return entry;
      });
      if (headers && secretHeaderRefs) {
        const inline = new Set(Object.keys(headers).map(name => name.toLowerCase()));
        for (const name of Object.keys(secretHeaderRefs)) {
          if (inline.has(name.toLowerCase())) issue(ctx, `${p}.secretHeaderRefs.${name}`, "header is also set inline");
        }
      }
      const bodyTemplate = str(ctx, `${p}.bodyTemplate`, params.bodyTemplate, { max: FLOW_LIMITS.maxBodyTemplateBytes, templated, allowEmpty: true });
      if (bodyTemplate !== undefined && new TextEncoder().encode(bodyTemplate).length > FLOW_LIMITS.maxBodyTemplateBytes) {
        issue(ctx, `${p}.bodyTemplate`, `must be at most ${FLOW_LIMITS.maxBodyTemplateBytes} bytes`);
      }
      if (bodyTemplate !== undefined && method === "GET") issue(ctx, `${p}.bodyTemplate`, "GET requests cannot have a body");
      const timeoutMs = int(ctx, `${p}.timeoutMs`, params.timeoutMs, FLOW_LIMITS.httpTimeoutMs.min, FLOW_LIMITS.httpTimeoutMs.max) ?? 0;
      return {
        ...base,
        type,
        params: {
          method,
          url,
          ...(headers ? { headers } : {}),
          ...(secretHeaderRefs ? { secretHeaderRefs } : {}),
          ...(bodyTemplate !== undefined ? { bodyTemplate } : {}),
          timeoutMs,
        },
      } as FlowHttpBlock;
    }
    case "action.script": {
      onlyKeys(ctx, p, params, ["scriptName", "args", "timeoutMs"]);
      const scriptName = typeof params.scriptName === "string" ? params.scriptName : "";
      if (!isSafeScriptName(scriptName)) issue(ctx, `${p}.scriptName`, "must be a plain file name inside the scripts directory (no '/', '\\', '..', NUL, or leading '.' or '-')");
      let args: string[] = [];
      if (!Array.isArray(params.args)) issue(ctx, `${p}.args`, "must be an array of strings");
      else if (params.args.length > FLOW_LIMITS.maxScriptArgs) issue(ctx, `${p}.args`, `must have at most ${FLOW_LIMITS.maxScriptArgs} entries`);
      else args = params.args.map((arg, index) => str(ctx, `${p}.args[${index}]`, arg, { required: true, templated, allowEmpty: true }) ?? "");
      const timeoutMs = int(ctx, `${p}.timeoutMs`, params.timeoutMs, FLOW_LIMITS.scriptTimeoutMs.min, FLOW_LIMITS.scriptTimeoutMs.max) ?? 0;
      return { ...base, type, params: { scriptName, args, timeoutMs } } as FlowScriptBlock;
    }
  }
  return null;
}

function stepList(ctx: Context, path: string, steps: unknown[], available: Set<string>, depth: number): FlowStepBlock[] {
  const out: FlowStepBlock[] = [];
  const upstream = new Set(available);
  steps.forEach((step, index) => {
    const parsed = block(ctx, `${path}[${index}]`, step, upstream, depth, "step") as FlowStepBlock | null;
    if (parsed) {
      out.push(parsed);
      // Later siblings may reference this step. Steps inside an If branch
      // are not visible after the If, because they may not have run.
      if (STEP_ID_RE.test(parsed.stepId)) upstream.add(parsed.stepId);
    }
  });
  return out;
}

/** Strictly validate an untrusted Flow DSL document. */
export function validateFlowDefinition(input: unknown): FlowValidationResult {
  const ctx: Context = { issues: [], blockCount: 0, stepIds: new Set() };
  if (!isRecord(input)) return { ok: false, issues: [{ path: "", message: "definition must be an object" }] };
  onlyKeys(ctx, "", input, ["schemaVersion", "trigger", "steps"]);
  if (input.schemaVersion !== FLOW_SCHEMA_VERSION) issue(ctx, "schemaVersion", `must be ${FLOW_SCHEMA_VERSION}`);
  let trigger: FlowTriggerBlock | null = null;
  if (input.trigger === undefined) issue(ctx, "trigger", "is required");
  else trigger = block(ctx, "trigger", input.trigger, new Set(), 0, "trigger") as FlowTriggerBlock | null;
  let steps: FlowStepBlock[] = [];
  if (!Array.isArray(input.steps)) issue(ctx, "steps", "must be an array");
  else if (input.steps.length > FLOW_LIMITS.maxBlocks) issue(ctx, "steps", `a flow may have at most ${FLOW_LIMITS.maxBlocks} blocks`);
  else steps = stepList(ctx, "steps", input.steps, new Set(trigger?.stepId ? [trigger.stepId] : []), 0);
  if (ctx.blockCount > FLOW_LIMITS.maxBlocks) issue(ctx, "", `a flow may have at most ${FLOW_LIMITS.maxBlocks} blocks (found ${ctx.blockCount})`);
  if (ctx.issues.length || !trigger) return { ok: false, issues: ctx.issues.length ? ctx.issues : [{ path: "trigger", message: "is invalid" }] };
  return { ok: true, definition: { schemaVersion: FLOW_SCHEMA_VERSION, trigger, steps } };
}

/** Throwing form for service code. */
export function assertFlowDefinition(input: unknown): FlowDefinition {
  const result = validateFlowDefinition(input);
  if (!result.ok) throw new FlowValidationError(result.issues);
  return result.definition;
}

/** Every block (trigger, steps, nested branch steps) in definition order. */
export function flowBlocks(definition: FlowDefinition): FlowBlock[] {
  const out: FlowBlock[] = [definition.trigger];
  const walk = (steps: FlowStepBlock[]) => {
    for (const step of steps) {
      out.push(step);
      if (step.type === "logic.if") {
        walk(step.thenSteps);
        walk(step.otherwiseSteps);
      }
    }
  };
  walk(definition.steps);
  return out;
}
