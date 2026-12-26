/**
 * Visual Flows template and condition evaluation. Pure functions: no I/O,
 * no `eval`, no arithmetic, no shell expansion.
 *
 * Tokens are `{{event.<path>}}` and `{{step.<stepId>.<path>}}`. Lookup walks
 * own properties of plain JSON objects (and numeric indexes of arrays) only.
 * `__proto__`, `constructor` and `prototype` never resolve.
 */
import { parseFlowTemplateToken, type FlowCondition, type FlowTemplateToken } from "@tantalar/contracts";

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/** Data that templates can read. `step` maps a step id to its output. */
export interface FlowTemplateScope {
  event: Record<string, unknown>;
  step: Record<string, Record<string, unknown> | undefined>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Strict dot-path lookup. Returns `undefined` for a missing path, a
 * forbidden segment, or traversal through anything that is not a plain
 * object or an array (class instances, functions, primitives).
 */
export function resolveFlowPath(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (FORBIDDEN.has(segment)) return undefined;
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d{0,8})$/.test(segment)) return undefined;
      const index = Number(segment);
      if (index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

/** Resolve one parsed token against the scope. */
export function resolveFlowToken(token: FlowTemplateToken, scope: FlowTemplateScope): unknown {
  if (token.source === "event") return resolveFlowPath(scope.event, token.path);
  if (!Object.hasOwn(scope.step, token.stepId)) return undefined;
  return resolveFlowPath(scope.step[token.stepId], token.path);
}

/** Text form of a resolved value: strings as-is, scalars via String, structures as JSON, missing as "". */
export function flowValueText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

export interface RenderResult {
  text: string;
  /** Token texts (for example `event.payload.title`) that resolved to nothing. */
  missing: string[];
}

/**
 * Walk a template: `onText` gets literal text, `onToken` gets each token.
 * The scan follows `scanFlowTemplate`: only `{{` opens a token, a literal
 * `}}` is text.
 */
function walk(template: string, onText: (text: string) => void, onToken: (token: FlowTemplateToken | null, raw: string) => void): void {
  let index = 0;
  while (index < template.length) {
    const open = template.indexOf("{{", index);
    if (open < 0) break;
    const close = template.indexOf("}}", open + 2);
    if (close < 0) break;
    onText(template.slice(index, open));
    const inner = template.slice(open + 2, close);
    onToken(inner.includes("{") ? null : parseFlowTemplateToken(inner), inner.trim());
    index = close + 2;
  }
  onText(template.slice(index));
}

/**
 * Render a plain-text template. Invalid tokens render as "" and are reported
 * as missing. `encode` transforms each token value (for example
 * `encodeURIComponent` for URLs); literal template text is never changed.
 */
export function renderFlowTemplate(template: string, scope: FlowTemplateScope, encode: (text: string) => string = text => text): RenderResult {
  let text = "";
  const missing: string[] = [];
  walk(template, part => { text += part; }, (token, raw) => {
    const value = token ? resolveFlowToken(token, scope) : undefined;
    if (value === undefined || value === null) missing.push(raw);
    text += encode(flowValueText(value));
  });
  return { text, missing };
}

/** JSON string-literal content for any text (no surrounding quotes). */
export function jsonStringContent(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

/**
 * Render a JSON body template. A token inside a JSON string literal is
 * inserted as escaped string content. A token outside a string literal is
 * inserted as exactly one JSON value (`JSON.stringify` of the value, `null`
 * when missing). Untrusted text (quotes, backslashes, newlines) therefore
 * can never close a string or add JSON structure.
 */
export function renderFlowJsonTemplate(template: string, scope: FlowTemplateScope): RenderResult {
  let text = "";
  const missing: string[] = [];
  let inString = false;
  let escaped = false;
  const track = (part: string) => {
    for (const char of part) {
      if (escaped) escaped = false;
      else if (inString && char === "\\") escaped = true;
      else if (char === "\"") inString = !inString;
    }
    text += part;
  };
  walk(template, track, (token, raw) => {
    const value = token ? resolveFlowToken(token, scope) : undefined;
    if (value === undefined || value === null) missing.push(raw);
    if (inString) {
      text += jsonStringContent(flowValueText(value));
      // The inserted content is complete; a "\" before the token does not
      // escape the template text after it.
      escaped = false;
      return;
    }
    let json = "null";
    try {
      if (value !== undefined) json = JSON.stringify(value) ?? "null";
    } catch {
      json = "null";
    }
    text += json;
  });
  return { text, missing };
}

/** The raw value of a condition's `left` side (exactly one token). */
function leftValue(left: string, scope: FlowTemplateScope): unknown {
  const match = /^\{\{([^{}]+)\}\}$/.exec(left);
  const token = match ? parseFlowTemplateToken(match[1]!) : null;
  return token ? resolveFlowToken(token, scope) : undefined;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export interface ConditionResult {
  matched: boolean;
  /** Rendered sides, for the run trace. */
  left: string;
  right?: string;
}

/**
 * Evaluate one condition. `eq`/`neq` compare text forms, `contains` checks a
 * substring (or an equal element of an array), `gte`/`lte` compare finite
 * numbers only, and `exists` is true for any value except missing or null.
 */
export function evaluateFlowCondition(condition: FlowCondition, scope: FlowTemplateScope): ConditionResult {
  const value = leftValue(condition.left, scope);
  const left = flowValueText(value);
  if (condition.operator === "exists") return { matched: value !== undefined && value !== null, left };
  const right = renderFlowTemplate(condition.right ?? "", scope).text;
  const present = value !== undefined && value !== null;
  let matched = false;
  switch (condition.operator) {
    case "eq":
      matched = present && left === right;
      break;
    case "neq":
      matched = !present || left !== right;
      break;
    case "contains":
      matched = Array.isArray(value) ? value.some(entry => flowValueText(entry) === right) : present && left.includes(right);
      break;
    case "gte":
    case "lte": {
      const a = toNumber(value);
      const b = toNumber(right);
      matched = a !== null && b !== null && (condition.operator === "gte" ? a >= b : a <= b);
      break;
    }
  }
  return { matched, left, right };
}

/** True when every filter matches (an empty list matches). */
export function evaluateFlowFilters(filters: readonly FlowCondition[] | undefined, scope: FlowTemplateScope): { matched: boolean; results: ConditionResult[] } {
  const results: ConditionResult[] = [];
  for (const filter of filters ?? []) {
    const result = evaluateFlowCondition(filter, scope);
    results.push(result);
    if (!result.matched) return { matched: false, results };
  }
  return { matched: true, results };
}
