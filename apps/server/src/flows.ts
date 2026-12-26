/**
 * Visual Flows storage and admin service.
 *
 * Every write validates the Flow DSL with the strict contracts validator and
 * the host policy (HTTP allowlist, script opt-in), then commits the flow row,
 * one audit row and one event in a single transaction. Event fan-out runs
 * after the commit. Flow execution is not part of this file.
 */
import { BlockList, isIP } from "node:net";
import { sql, type Kysely } from "kysely";
import {
  EventTypes,
  FLOW_BUILTIN_ACTION_TYPES,
  FLOW_CONDITION_OPERATORS,
  FLOW_DOWNLOAD_CLIENTS,
  FLOW_HTTP_METHODS,
  FLOW_LIMITS,
  FLOW_SCHEMA_VERSION,
  flowBlocks,
  uuidv7,
  validateFlowDefinition,
  type EventEnvelope,
  type FlowBlock,
  type FlowCatalog,
  type FlowCatalogBlock,
  type FlowDefinition,
  type FlowKind,
  type FlowListResponse,
  type FlowRecord,
  type FlowRunListResponse,
  type FlowRunRecord,
  type FlowRunStatus,
  type FlowSummary,
  type FlowValidationIssue,
} from "@tantalar/contracts";
import type { FlowsPolicy } from "@tantalar/config";
import type { AutomationFlowsTable, Db } from "@tantalar/db";
import type { Selectable } from "kysely";
import type { EventBus } from "./events.js";
import { listFlowScripts } from "./flow-script.js";

export const SECURE_FLOWS_POLICY: FlowsPolicy = { http: { allowHosts: [] }, scripts: { enabled: false, dir: "/config/scripts" } };

export class FlowError extends Error {
  constructor(message: string, readonly statusCode: number, readonly issues?: FlowValidationIssue[]) {
    super(message);
    this.name = "FlowError";
  }
}

export interface FlowActor {
  userId: string;
  username: string;
}

export interface FlowInput {
  name: string;
  description: string;
  enabled?: boolean;
  definition: FlowDefinition;
}

export interface FlowListQuery {
  search?: string;
  status?: "enabled" | "paused";
  kind?: FlowKind;
  sort?: "name" | "createdAt" | "updatedAt" | "lastRunAt" | "runs7d";
  dir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

const PRODUCER = "core";
export const MAX_PAGE_SIZE = 100;
export const MAX_PAGE = 100_000;
const DAY_MS = 86_400_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse and strictly validate an admin flow body: `{ name, description?,
 * enabled?, definition }`. Unknown keys are refused.
 */
export function parseFlowInput(body: unknown): FlowInput {
  if (!isRecord(body)) throw new FlowError("Request body must be a JSON object.", 400);
  const issues: FlowValidationIssue[] = [];
  for (const key of Object.keys(body)) {
    if (!["name", "description", "enabled", "definition"].includes(key)) issues.push({ path: key, message: "unknown field" });
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > FLOW_LIMITS.maxNameLength || /[\0\r\n]/.test(name)) {
    issues.push({ path: "name", message: `must be 1 to ${FLOW_LIMITS.maxNameLength} characters on one line` });
  }
  let description = "";
  if (body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length > FLOW_LIMITS.maxDescriptionLength || body.description.includes("\0")) {
      issues.push({ path: "description", message: `must be a string of at most ${FLOW_LIMITS.maxDescriptionLength} characters` });
    } else description = body.description.trim();
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") issues.push({ path: "enabled", message: "must be a boolean" });
  const result = validateFlowDefinition(body.definition);
  if (!result.ok) issues.push(...result.issues.map(entry => ({ path: entry.path ? `definition.${entry.path}` : "definition", message: entry.message })));
  if (issues.length || !result.ok) throw new FlowError("Invalid flow.", 400, issues);
  return { name, description, ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}), definition: result.definition };
}

/** True when `host` (a URL host name or IP literal) matches the allowlist. */
export function hostAllowed(host: string, allowHosts: readonly string[]): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const family = isIP(normalized);
  for (const entry of allowHosts) {
    const [address, prefix] = entry.replace(/^\[|\]$/g, "").split("/");
    if (!address) continue;
    const entryFamily = isIP(address);
    if (!entryFamily) {
      if (prefix === undefined && address.replace(/\.$/, "") === normalized) return true;
      continue;
    }
    if (!family || family !== entryFamily) continue;
    const type = family === 6 ? "ipv6" : "ipv4";
    const list = new BlockList();
    try {
      if (prefix === undefined) list.addAddress(address, type);
      else list.addSubnet(address, Number(prefix), type);
    } catch {
      continue;
    }
    if (list.check(normalized, type)) return true;
  }
  return false;
}

/** Host-policy issues of one block. Empty when the block is allowed. */
export function checkBlockPolicy(block: FlowBlock, policy: FlowsPolicy): FlowValidationIssue[] {
  const issues: FlowValidationIssue[] = [];
  if (block.type === "action.http") {
    let host = "";
    try {
      host = new URL(block.params.url.replace(/\{\{[^{}]*\}\}/g, "x")).hostname;
    } catch {
      // The structural validator already rejected malformed URLs.
    }
    if (!policy.http.allowHosts.length) {
      issues.push({ path: `definition.${block.stepId}`, message: "custom HTTP is disabled: flows.http.allowHosts is empty on this server" });
    } else if (!hostAllowed(host, policy.http.allowHosts)) {
      issues.push({ path: `definition.${block.stepId}`, message: `host '${host}' is not in flows.http.allowHosts` });
    }
  }
  if (block.type === "action.script" && !policy.scripts.enabled) {
    issues.push({ path: `definition.${block.stepId}`, message: "custom scripts are disabled: set flows.scripts.enabled on the server" });
  }
  return issues;
}

/** Host-policy checks that the structural validator cannot know. */
export function checkFlowPolicy(definition: FlowDefinition, policy: FlowsPolicy): FlowValidationIssue[] {
  return flowBlocks(definition).flatMap(block => checkBlockPolicy(block, policy));
}

function summaryOf(row: Selectable<AutomationFlowsTable>, metrics: FlowSummary["metrics7d"]): FlowRecord {
  const definition = JSON.parse(row.definitionJson) as FlowDefinition;
  const blocks = flowBlocks(definition);
  const trigger = definition.trigger;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: Number(row.enabled) === 1,
    schemaVersion: Number(row.schemaVersion),
    triggerType: trigger.type,
    triggerDetail: trigger.type === "trigger.event" ? trigger.params.eventType : trigger.params.schedule,
    blockCount: blocks.length,
    usesHttp: blocks.some(block => block.type === "action.http"),
    usesScript: blocks.some(block => block.type === "action.script"),
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastRunAt: row.lastRunAt,
    lastStatus: (row.lastStatus as FlowRunStatus | null) ?? null,
    metrics7d: metrics,
    definition,
  };
}

function withoutDefinition(record: FlowRecord): FlowSummary {
  const { definition: _definition, ...summary } = record;
  return summary;
}

/**
 * Event types of the contract that no code publishes. A flow with one of them
 * never runs, so the catalog does not offer them. Saved flows still load.
 */
const UNPUBLISHED_EVENTS: ReadonlySet<string> = new Set([
  EventTypes.CapabilityRegistered, EventTypes.CapabilityRevoked, EventTypes.SchedulerJobFired,
  EventTypes.WebhookDelivery, EventTypes.ReleaseGrabbed,
]);

const EMPTY_METRICS: FlowSummary["metrics7d"] = { runs: 0, failures: 0, averageDurationMs: null };

/** LIKE pattern with `\` as the escape character for both dialects. */
function likePattern(text: string): string {
  return `%${text.toLowerCase().replace(/[\\%_]/g, match => `\\${match}`)}%`;
}

export class FlowStore {
  constructor(
    private readonly db: Kysely<Db>,
    private readonly bus: EventBus,
    private readonly policy: FlowsPolicy = SECURE_FLOWS_POLICY,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async catalog(): Promise<FlowCatalog> {
    const httpEnabled = this.policy.http.allowHosts.length > 0;
    const eventTypes = Object.values(EventTypes).filter(type => !UNPUBLISHED_EVENTS.has(type));
    const text = (name: string, required = true, max: number = FLOW_LIMITS.maxStringLength) => ({ name, kind: "template" as const, required, max });
    const blocks: FlowCatalogBlock[] = [
      { type: "trigger.event", category: "trigger", label: "When an event happens", available: true,
        fields: [{ name: "eventType", kind: "enum", required: true, options: eventTypes }, { name: "filters", kind: "condition[]", required: false, max: FLOW_LIMITS.maxFilters }] },
      { type: "trigger.schedule", category: "trigger", label: "On a schedule", available: true,
        fields: [{ name: "schedule", kind: "string", required: true }] },
      { type: "logic.if", category: "logic", label: "If / Then / Otherwise", available: true,
        fields: [{ name: "condition", kind: "condition", required: true, options: FLOW_CONDITION_OPERATORS }, { name: "thenSteps", kind: "steps", required: true }, { name: "otherwiseSteps", kind: "steps", required: true }] },
      { type: "logic.delay", category: "logic", label: "Wait", available: true,
        fields: [{ name: "seconds", kind: "integer", required: true, min: FLOW_LIMITS.delaySeconds.min, max: FLOW_LIMITS.delaySeconds.max }] },
      { type: "action.tantalar.library.rescan", category: "builtin", label: "Rescan library", available: true, fields: [text("libraryId", true, 256)] },
      { type: "action.tantalar.metadata.refresh", category: "builtin", label: "Refresh metadata", available: true, fields: [text("itemKey", true, 512)] },
      { type: "action.tantalar.downloads.pause", category: "builtin", label: "Pause downloads", available: true,
        fields: [{ name: "clients", kind: "enum", required: true, options: FLOW_DOWNLOAD_CLIENTS }] },
      { type: "action.tantalar.downloads.resume", category: "builtin", label: "Resume downloads", available: true,
        fields: [{ name: "clients", kind: "enum", required: true, options: FLOW_DOWNLOAD_CLIENTS }] },
      { type: "action.tantalar.webhook.send", category: "builtin", label: "Send webhook", available: true,
        fields: [{ name: "targetId", kind: "string", required: true, max: 256 }, text("note", false)] },
      { type: "action.tantalar.activity.note", category: "builtin", label: "Add activity note", available: true,
        fields: [text("message"), { name: "severity", kind: "enum", required: true, options: ["info", "warning"] }] },
      { type: "action.http", category: "http", label: "Send HTTP request", available: httpEnabled,
        fields: [
          { name: "method", kind: "enum", required: true, options: FLOW_HTTP_METHODS },
          text("url"),
          { name: "headers", kind: "record", required: false, max: FLOW_LIMITS.maxHeaders },
          { name: "secretHeaderRefs", kind: "secret-ref-record", required: false, max: FLOW_LIMITS.maxHeaders },
          text("bodyTemplate", false, FLOW_LIMITS.maxBodyTemplateBytes),
          { name: "timeoutMs", kind: "integer", required: true, min: FLOW_LIMITS.httpTimeoutMs.min, max: FLOW_LIMITS.httpTimeoutMs.max },
        ] },
      { type: "action.script", category: "script", label: "Run script", available: this.policy.scripts.enabled,
        fields: [
          { name: "scriptName", kind: "string", required: true, max: 128 },
          { name: "args", kind: "string[]", required: true, max: FLOW_LIMITS.maxScriptArgs },
          { name: "timeoutMs", kind: "integer", required: true, min: FLOW_LIMITS.scriptTimeoutMs.min, max: FLOW_LIMITS.scriptTimeoutMs.max },
        ] },
    ];
    // Built-in action list must stay in step with the contracts.
    for (const type of FLOW_BUILTIN_ACTION_TYPES) if (!blocks.some(block => block.type === type)) throw new Error(`catalog misses ${type}`);
    return {
      schemaVersion: FLOW_SCHEMA_VERSION,
      limits: FLOW_LIMITS,
      eventTypes,
      conditionOperators: FLOW_CONDITION_OPERATORS,
      blocks,
      // Read-only policy view. The scripts directory path stays server-side.
      policy: {
        http: { enabled: httpEnabled, allowHosts: [...this.policy.http.allowHosts] },
        // Script names only (regular files); the filesystem is not read when scripts are off.
        scripts: { enabled: this.policy.scripts.enabled, availableScripts: await listFlowScripts(this.policy) },
      },
    };
  }

  async #metrics(ids: string[]): Promise<Map<string, FlowSummary["metrics7d"]>> {
    const out = new Map<string, FlowSummary["metrics7d"]>();
    if (!ids.length) return out;
    const since = new Date(this.now().getTime() - 7 * DAY_MS).toISOString();
    const rows = await this.db
      .selectFrom("automation_flow_runs")
      .select(eb => [
        "flowId",
        eb.fn.countAll<number>().as("runs"),
        eb.fn.sum<number>(eb.case().when("status", "=", "failed").then(1).else(0).end()).as("failures"),
        eb.fn.avg<number>("durationMs").as("averageDurationMs"),
      ])
      .where("flowId", "in", ids)
      // Dry runs are previews, not runs: they stay out of the metrics.
      .where("mode", "=", "live")
      // Skipped triggers are not runs: they would inflate the count and pull the average toward 0.
      .where("status", "not in", ["skipped_loop", "skipped_overloaded", "skipped_no_match"])
      .where("startedAt", ">=", since)
      .groupBy("flowId")
      .execute();
    for (const row of rows) {
      const average = row.averageDurationMs === null || row.averageDurationMs === undefined ? null : Math.round(Number(row.averageDurationMs));
      out.set(row.flowId, { runs: Number(row.runs), failures: Number(row.failures ?? 0), averageDurationMs: average });
    }
    return out;
  }

  async list(query: FlowListQuery = {}): Promise<FlowListResponse> {
    const page = Math.max(1, Math.min(MAX_PAGE, Math.trunc(query.page ?? 1) || 1));
    const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(query.pageSize ?? 25) || 25));
    let base = this.db.selectFrom("automation_flows");
    const search = query.search?.trim();
    if (search && /[^\x00-\x7f]/.test(search)) {
      // lower() of SQLite changes only A to Z, so other letters are compared here.
      const needle = search.toLowerCase();
      const rows = await this.db.selectFrom("automation_flows").select(["id", "name", "description", "triggerKey"]).execute();
      const ids = rows.filter(row => [row.name, row.description, row.triggerKey].some(text => text.toLowerCase().includes(needle))).map(row => row.id);
      base = ids.length ? base.where("id", "in", ids) : base.where(sql<boolean>`1 = 0`);
    } else if (search) {
      const pattern = likePattern(search);
      base = base.where(sql<boolean>`(lower(name) LIKE ${pattern} ESCAPE '\\' OR lower(description) LIKE ${pattern} ESCAPE '\\' OR lower(trigger_key) LIKE ${pattern} ESCAPE '\\')`);
    }
    if (query.status) base = base.where("enabled", "=", query.status === "enabled" ? 1 : 0);
    // Definitions are serialized by this module, so a block type appears as
    // the exact JSON fragment "type":"<blockType>".
    const http = '%"type":"action.http"%';
    const script = '%"type":"action.script"%';
    if (query.kind === "http") base = base.where("definitionJson", "like", http);
    if (query.kind === "script") base = base.where("definitionJson", "like", script);
    if (query.kind === "builtin") base = base.where("definitionJson", "not like", http).where("definitionJson", "not like", script);
    const countRow = await base.select(eb => eb.fn.countAll<number>().as("n")).executeTakeFirst();
    const total = Number(countRow?.n ?? 0);
    const column = query.sort ?? "updatedAt";
    const dir = query.dir ?? (column === "name" ? "asc" : "desc");
    // Never-run flows (NULL last_run_at) sort last in both directions and
    // both dialects (SQLite puts NULL first on ASC, PostgreSQL on DESC).
    const ordered = column === "lastRunAt" ? base.orderBy(sql`CASE WHEN last_run_at IS NULL THEN 1 ELSE 0 END`, "asc") : base;
    // `runs7d` counts the same rows as `metrics7d.runs`: live, not skipped, started in the last 7 days.
    const since = new Date(this.now().getTime() - 7 * DAY_MS).toISOString();
    const runs7d = sql`(SELECT COUNT(*) FROM automation_flow_runs r WHERE r.flow_id = automation_flows.id AND r.mode = 'live' AND r.status NOT IN ('skipped_loop', 'skipped_overloaded', 'skipped_no_match') AND r.started_at >= ${since})`;
    const rows = await ordered
      .selectAll()
      .orderBy(column === "name" ? sql`lower(name)` : column === "runs7d" ? runs7d : column, dir)
      .orderBy("id", dir)
      .limit(pageSize)
      .offset((page - 1) * pageSize)
      .execute();
    const metrics = await this.#metrics(rows.map(row => row.id));
    return {
      flows: rows.map(row => withoutDefinition(summaryOf(row, metrics.get(row.id) ?? EMPTY_METRICS))),
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  async get(id: string): Promise<FlowRecord> {
    const row = await this.db.selectFrom("automation_flows").selectAll().where("id", "=", id).executeTakeFirst();
    if (!row) throw new FlowError("Flow not found.", 404);
    const metrics = await this.#metrics([id]);
    return summaryOf(row, metrics.get(id) ?? EMPTY_METRICS);
  }

  #assertPolicy(definition: FlowDefinition): void {
    const issues = checkFlowPolicy(definition, this.policy);
    if (issues.length) throw new FlowError("Flow is not allowed by the server flow policy.", 422, issues);
  }

  async #commit(
    actor: FlowActor,
    action: string,
    eventType: string,
    flowId: string,
    detail: Record<string, unknown>,
    write: (trx: Kysely<Db>) => Promise<void>,
  ): Promise<void> {
    const occurredAt = this.now().toISOString();
    let envelope: EventEnvelope | undefined;
    await this.db.transaction().execute(async trx => {
      await write(trx);
      await trx.insertInto("audit_log").values({
        id: uuidv7(),
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action,
        targetType: "flow",
        targetId: flowId,
        detail: JSON.stringify(detail),
        occurredAt,
      }).execute();
      envelope = await this.bus.append({ type: eventType, producer: PRODUCER, subject: `flow:${flowId}`, payload: { flowId, ...detail } }, trx);
    });
    if (envelope) await this.bus.fanout(envelope);
  }

  async create(input: FlowInput, actor: FlowActor): Promise<FlowRecord> {
    this.#assertPolicy(input.definition);
    const id = uuidv7();
    const now = this.now().toISOString();
    const enabled = input.enabled === true;
    const trigger = input.definition.trigger;
    await this.#commit(actor, "flow.created", EventTypes.FlowCreated, id,
      { name: input.name, enabled, triggerType: trigger.type, blockCount: flowBlocks(input.definition).length },
      trx => trx.insertInto("automation_flows").values({
        id,
        name: input.name,
        description: input.description,
        enabled: enabled ? 1 : 0,
        schemaVersion: input.definition.schemaVersion,
        triggerType: trigger.type,
        triggerKey: trigger.type === "trigger.event" ? trigger.params.eventType : trigger.params.schedule,
        definitionJson: JSON.stringify(input.definition),
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        lastRunAt: null,
        lastStatus: null,
      }).execute().then(() => undefined));
    return this.get(id);
  }

  async update(id: string, input: FlowInput, actor: FlowActor): Promise<FlowRecord> {
    const existing = await this.get(id);
    this.#assertPolicy(input.definition);
    const enabled = input.enabled ?? existing.enabled;
    const trigger = input.definition.trigger;
    await this.#commit(actor, "flow.updated", EventTypes.FlowUpdated, id,
      { name: input.name, enabled, triggerType: trigger.type, blockCount: flowBlocks(input.definition).length },
      async trx => {
        const result = await trx.updateTable("automation_flows").set({
          name: input.name,
          description: input.description,
          enabled: enabled ? 1 : 0,
          schemaVersion: input.definition.schemaVersion,
          triggerType: trigger.type,
          triggerKey: trigger.type === "trigger.event" ? trigger.params.eventType : trigger.params.schedule,
          definitionJson: JSON.stringify(input.definition),
          updatedAt: this.now().toISOString(),
        }).where("id", "=", id).executeTakeFirst();
        if (!Number(result.numUpdatedRows)) throw new FlowError("Flow not found.", 404);
      });
    return this.get(id);
  }

  async setEnabled(id: string, enabled: boolean, actor: FlowActor): Promise<FlowRecord> {
    const existing = await this.get(id);
    // A flow saved under an older, wider policy cannot be switched on now.
    if (enabled) this.#assertPolicy(existing.definition);
    await this.#commit(actor, "flow.toggled", EventTypes.FlowUpdated, id,
      { name: existing.name, enabled, previous: existing.enabled },
      async trx => {
        const result = await trx.updateTable("automation_flows")
          .set({ enabled: enabled ? 1 : 0, updatedAt: this.now().toISOString() })
          .where("id", "=", id).executeTakeFirst();
        if (!Number(result.numUpdatedRows)) throw new FlowError("Flow not found.", 404);
      });
    return this.get(id);
  }

  async remove(id: string, actor: FlowActor): Promise<{ deleted: true; id: string }> {
    const existing = await this.get(id);
    await this.#commit(actor, "flow.deleted", EventTypes.FlowDeleted, id, { name: existing.name },
      async trx => {
        // Explicit delete keeps both dialects equal even if a SQLite
        // connection was opened without foreign_keys = ON.
        await trx.deleteFrom("automation_flow_runs").where("flowId", "=", id).execute();
        const result = await trx.deleteFrom("automation_flows").where("id", "=", id).executeTakeFirst();
        if (!Number(result.numDeletedRows)) throw new FlowError("Flow not found.", 404);
      });
    return { deleted: true, id };
  }

  async runs(id: string, options: { page?: number; pageSize?: number } = {}): Promise<FlowRunListResponse> {
    await this.get(id);
    const page = Math.max(1, Math.min(MAX_PAGE, Math.trunc(options.page ?? 1) || 1));
    const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(options.pageSize ?? 25) || 25));
    const base = this.db.selectFrom("automation_flow_runs").where("flowId", "=", id);
    const countRow = await base.select(eb => eb.fn.countAll<number>().as("n")).executeTakeFirst();
    const total = Number(countRow?.n ?? 0);
    const rows = await base.selectAll().orderBy("startedAt", "desc").orderBy("id", "desc")
      .limit(pageSize).offset((page - 1) * pageSize).execute();
    const runs: FlowRunRecord[] = rows.map(row => ({
      id: row.id,
      flowId: row.flowId,
      correlationId: row.correlationId,
      causationId: row.causationId,
      triggerEventId: row.triggerEventId,
      mode: row.mode as FlowRunRecord["mode"],
      status: row.status as FlowRunStatus,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      durationMs: row.durationMs === null ? null : Number(row.durationMs),
      steps: JSON.parse(row.stepsJson) as FlowRunRecord["steps"],
      errorSummary: row.errorSummary,
    }));
    return { runs, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
  }
}
