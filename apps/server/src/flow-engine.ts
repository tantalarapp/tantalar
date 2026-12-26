/**
 * Visual Flows execution engine.
 *
 * - Event triggers: subscribes to the event bus (post-commit fan-out), finds
 *   enabled `trigger.event` flows by the `(enabled, trigger_type,
 *   trigger_key)` index, and applies trigger filters before a run starts.
 * - Schedule triggers: one scheduler job per enabled `trigger.schedule`
 *   flow (`pluginId = dev.tantalar.plugin.flows`, `jobKey = flow id`), kept
 *   in step on boot and on every flow lifecycle event.
 * - Loop guard: every event a run emits carries `correlationId`,
 *   `causationId` (the trigger event id) and `metadata.flowChain`. A flow
 *   never starts when it is already in the chain or the chain is full.
 * - Bounds: concurrency per flow and in total, a bounded FIFO queue, a run
 *   time limit that excludes `logic.delay`, and cancellation on shutdown.
 * - Built-in actions run through typed handlers (`FlowBuiltinActions`),
 *   never loopback HTTP. Custom HTTP and script blocks run only through the
 *   injected `HttpActionExecutor` / `ScriptActionExecutor`, after
 *   the host policy is checked again at run time.
 * - Dry runs render and evaluate everything with zero live side effects.
 */
import {
  EventTypes,
  FLOW_RUNTIME_LIMITS,
  uuidv7,
  validateFlowDefinition,
  type EventEnvelope,
  type FlowBlock,
  type FlowChainEntry,
  type FlowDefinition,
  type FlowDownloadClients,
  type FlowDryRunSample,
  type FlowRunMode,
  type FlowRunRecord,
  type FlowRunStatus,
  type FlowStepBlock,
  type FlowStepTrace,
} from "@tantalar/contracts";
import type { FlowsPolicy } from "@tantalar/config";
import type { Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { rowToEnvelope, selectEvents, type EventBus } from "./events.js";
import { checkBlockPolicy, FlowError } from "./flows.js";
import { evaluateFlowCondition, evaluateFlowFilters, renderFlowJsonTemplate, renderFlowTemplate, type FlowTemplateScope } from "./flow-template.js";
import { safeJobError, type Scheduler } from "./scheduler.js";

export const FLOWS_PLUGIN_ID = "dev.tantalar.plugin.flows";
const PRODUCER = FLOWS_PLUGIN_ID;
/** Synthetic trigger type for schedule runs; never published to the bus. */
export const FLOW_SCHEDULE_TICK_TYPE = "dev.tantalar.event.flow.schedule.tick";

// ---- Pluggable handler interfaces ---------------------------------------

export interface FlowActionContext {
  flowId: string;
  runId: string;
  stepId: string;
  correlationId: string;
  causationId: string | null;
  flowChain: FlowChainEntry[];
  /** Aborted on run timeout or server shutdown. */
  signal: AbortSignal;
  /** Publish an event that carries this run's correlation, causation and flowChain. */
  emit(type: string, payload: Record<string, unknown>): Promise<EventEnvelope>;
  /**
   * The same correlation, causation and metadata, for services that publish
   * their own events (for example a library rescan). Every event caused by a
   * run must carry it, or the loop guard cannot see the chain.
   */
  eventContext: { correlationId: string; causationId?: string; metadata: Record<string, unknown> };
}

/** Typed core handlers for the built-in `action.tantalar.*` blocks. */
export interface FlowBuiltinActions {
  libraryRescan(input: { libraryId: string }, ctx: FlowActionContext): Promise<Record<string, unknown>>;
  metadataRefresh(input: { itemKey: string }, ctx: FlowActionContext): Promise<Record<string, unknown>>;
  downloads(input: { operation: "pause" | "resume"; clients: FlowDownloadClients }, ctx: FlowActionContext): Promise<Record<string, unknown>>;
  webhookSend(input: { targetId: string; note?: string }, ctx: FlowActionContext): Promise<Record<string, unknown>>;
  activityNote(input: { message: string; severity: "info" | "warning" }, ctx: FlowActionContext): Promise<Record<string, unknown>>;
}

/** Rendered, secret-free `action.http` request. Secret header values are resolved by the executor. */
export interface FlowHttpRequest {
  method: "GET" | "POST" | "PUT";
  url: string;
  headers: Record<string, string>;
  /** Header name → secret reference (never a value). */
  secretHeaderRefs: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface FlowScriptRequest {
  scriptName: string;
  args: string[];
  timeoutMs: number;
}

/** Guarded HTTP executor. Returns a secret-free step output. */
export interface HttpActionExecutor {
  execute(request: FlowHttpRequest, ctx: FlowActionContext): Promise<Record<string, unknown>>;
}

/** Guarded script executor. Returns a secret-free step output. */
export interface ScriptActionExecutor {
  execute(request: FlowScriptRequest, ctx: FlowActionContext): Promise<Record<string, unknown>>;
}

export interface FlowEngineLog {
  warn(detail: Record<string, unknown>, message: string): void;
}

export interface FlowEngineOptions {
  db: Kysely<Db>;
  bus: EventBus;
  policy: FlowsPolicy;
  actions: FlowBuiltinActions;
  scheduler?: Scheduler;
  http?: HttpActionExecutor;
  script?: ScriptActionExecutor;
  limits?: Partial<typeof FLOW_RUNTIME_LIMITS>;
  /** Cancellable wait for `logic.delay`; tests inject a fast clock. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: FlowEngineLog;
}

// ---- Internal shapes -----------------------------------------------------

interface TriggerContext {
  /** Template view of the trigger event (`{{event.*}}`). */
  event: Record<string, unknown>;
  /** Real event id; null for schedule ticks and dry-run samples. */
  eventId: string | null;
  correlationId: string;
  /** `metadata.flowChain` of the trigger event. */
  chain: FlowChainEntry[];
}

interface FlowRow {
  id: string;
  name: string;
  enabled: boolean;
  definition: FlowDefinition;
}

interface QueueItem {
  flowId: string;
  trigger: TriggerContext;
}

class FlowAbort extends Error {}

const defaultSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason);
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
});

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** Run time budget that can pause while a `logic.delay` step waits. */
class RunBudget {
  #remaining: number;
  #since = 0;
  #timer: NodeJS.Timeout | null = null;
  constructor(ms: number, private readonly expire: () => void) {
    this.#remaining = ms;
    this.resume();
  }
  resume(): void {
    if (this.#timer) return;
    this.#since = Date.now();
    this.#timer = setTimeout(this.expire, Math.max(0, this.#remaining));
    this.#timer.unref?.();
  }
  pause(): void {
    if (!this.#timer) return;
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#remaining -= Date.now() - this.#since;
  }
  dispose(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read `metadata.flowChain` defensively; malformed entries are dropped. */
export function readFlowChain(metadata: unknown): FlowChainEntry[] {
  if (!isRecord(metadata) || !Array.isArray(metadata["flowChain"])) return [];
  const out: FlowChainEntry[] = [];
  for (const entry of metadata["flowChain"].slice(0, 16)) {
    if (isRecord(entry) && typeof entry["flowId"] === "string" && Number.isInteger(entry["depth"])) {
      out.push({ flowId: entry["flowId"], depth: entry["depth"] as number });
    }
  }
  return out;
}

/** Template view of an envelope. */
export function eventView(envelope: EventEnvelope): Record<string, unknown> {
  return JSON.parse(JSON.stringify({
    eventId: envelope.eventId,
    type: envelope.type,
    occurredAt: envelope.occurredAt,
    producer: envelope.producer,
    subject: envelope.subject,
    correlationId: envelope.correlationId,
    causationId: envelope.causationId,
    payload: envelope.payload,
    metadata: envelope.metadata,
  })) as Record<string, unknown>;
}

/** Built-in fixture events for dry runs. */
export function flowSampleEvent(sample: FlowDryRunSample, flowId: string, schedule = ""): Record<string, unknown> {
  const occurredAt = new Date().toISOString();
  const base = { eventId: "00000000-0000-7000-8000-000000000000", occurredAt, producer: "sample" };
  switch (sample) {
    case "import-2160p":
    case "import-1080p": {
      const quality = sample === "import-2160p" ? "2160p" : "1080p";
      const library = sample === "import-2160p" ? "Movies (4K HDR)" : "Movies";
      return {
        ...base,
        type: EventTypes.ImportCompleted,
        payload: {
          itemKey: `movie:sample-${quality}`,
          libraryId: `sample-${quality}-library`,
          libraryName: library,
          title: "Sample \"Quoted\" Movie\nDirector's Cut",
          quality,
          destinationPath: `/media/${library}/Sample Movie (2024)/Sample Movie (2024) - ${quality}.mkv`,
          method: "hardlink",
          upgraded: false,
        },
      };
    }
    case "tunnel-down":
      return { ...base, type: EventTypes.TunnelHealthChanged, payload: { clientId: "dev.tantalar.plugin.torrent-native", profileId: null, health: "down", dispatchBlocked: true } };
    case "download-failed":
      return { ...base, type: EventTypes.DownloadFailed, payload: { downloadId: "sample-download", itemKey: "movie:sample-1080p", versionId: "default", state: "failed", error: "Sample failure: the download stopped" } };
    case "schedule-tick":
      return { ...base, type: FLOW_SCHEDULE_TICK_TYPE, payload: { flowId, schedule } };
  }
}

// ---- Engine --------------------------------------------------------------

export class FlowEngine {
  readonly #db: Kysely<Db>;
  readonly #bus: EventBus;
  readonly #policy: FlowsPolicy;
  readonly #actions: FlowBuiltinActions;
  readonly #scheduler: Scheduler | undefined;
  readonly #http: HttpActionExecutor | undefined;
  readonly #script: ScriptActionExecutor | undefined;
  readonly #limits: typeof FLOW_RUNTIME_LIMITS;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #log: FlowEngineLog;

  readonly #queue: QueueItem[] = [];
  readonly #perFlow = new Map<string, number>();
  #running = 0;
  readonly #tasks = new Set<Promise<unknown>>();
  readonly #controllers = new Set<AbortController>();
  #syncChain: Promise<void> = Promise.resolve();
  #unsubscribe: (() => void) | null = null;
  #stopping = false;

  constructor(options: FlowEngineOptions) {
    this.#db = options.db;
    this.#bus = options.bus;
    this.#policy = options.policy;
    this.#actions = options.actions;
    this.#scheduler = options.scheduler;
    this.#http = options.http;
    this.#script = options.script;
    this.#limits = { ...FLOW_RUNTIME_LIMITS, ...options.limits };
    this.#sleep = options.sleep ?? defaultSleep;
    this.#log = options.log ?? { warn: (detail, message) => process.stderr.write(`flows: ${message} ${JSON.stringify(detail)}\n`) };
  }

  /** Recover interrupted runs, subscribe to the bus, and declare schedule jobs. */
  async start(): Promise<void> {
    this.#stopping = false;
    await this.#db.updateTable("automation_flow_runs")
      .set({ status: "failed", finishedAt: new Date().toISOString(), errorSummary: "Server stopped before the run completed." })
      .where("status", "=", "running").execute();
    this.#unsubscribe ??= this.#bus.subscribe("dev.tantalar.event.", envelope => {
      // Never block the producer: matching and runs continue in the background.
      this.#track(this.#onEvent(envelope));
    });
    await this.#syncAllSchedules();
  }

  /** Cancel runs and drop the queue. The schedule rows stay, so the next start keeps their times. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#queue.length = 0;
    for (const controller of this.#controllers) controller.abort(new FlowAbort("cancelled: the server is shutting down"));
    await this.idle();
    await this.#syncChain.catch(() => undefined);
    this.#scheduler?.releaseJobsFor(FLOWS_PLUGIN_ID);
  }

  /** Resolve when no trigger is being matched, queued or run. */
  async idle(): Promise<void> {
    for (;;) {
      if (this.#stopping) this.#queue.length = 0;
      // Queued work with no running task would never drain: start it.
      if (!this.#tasks.size && this.#queue.length) this.#pump();
      if (!this.#tasks.size) break;
      await Promise.allSettled([...this.#tasks]);
    }
    await this.#syncChain.catch(() => undefined);
  }

  /** Current load, for diagnostics and tests. */
  load(): { running: number; queued: number } {
    return { running: this.#running, queued: this.#queue.length };
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.catch(error => {
      this.#log.warn({ error: safeJobError(error) }, "flow task failed");
    }) as Promise<unknown>;
    this.#tasks.add(tracked);
    void tracked.finally(() => this.#tasks.delete(tracked));
    return work;
  }

  // ---- Triggers ----------------------------------------------------------

  async #onEvent(envelope: EventEnvelope): Promise<void> {
    if (this.#stopping) return;
    if ([EventTypes.FlowCreated, EventTypes.FlowUpdated, EventTypes.FlowDeleted].includes(envelope.type as never)) {
      const flowId = envelope.payload["flowId"];
      if (typeof flowId === "string") await this.#queueSync(() => this.#syncSchedule(flowId));
    }
    const rows = await this.#db.selectFrom("automation_flows")
      .select(["id", "name", "enabled", "definitionJson"])
      .where("enabled", "=", 1).where("triggerType", "=", "trigger.event").where("triggerKey", "=", envelope.type)
      .orderBy("id").execute();
    if (!rows.length || this.#stopping) return;
    const trigger: TriggerContext = {
      event: eventView(envelope),
      eventId: envelope.eventId,
      correlationId: envelope.correlationId ?? uuidv7(),
      chain: readFlowChain(envelope.metadata),
    };
    for (const row of rows) {
      if (this.#stopping) return;
      const flow = this.#parse(row);
      if (!flow || flow.definition.trigger.type !== "trigger.event") continue;
      const filters = evaluateFlowFilters(flow.definition.trigger.params.filters, { event: trigger.event, step: {} });
      if (!filters.matched) continue;
      if (trigger.chain.some(entry => entry.flowId === flow.id)) {
        await this.#recordSkipped(flow.id, trigger, "skipped_loop", "Loop guard: this flow is already in the trigger chain.");
        continue;
      }
      if (trigger.chain.length >= this.#limits.maxChainDepth) {
        await this.#recordSkipped(flow.id, trigger, "skipped_loop", `Loop guard: the trigger chain already has ${trigger.chain.length} flows (limit ${this.#limits.maxChainDepth}).`);
        continue;
      }
      await this.#submit({ flowId: flow.id, trigger });
    }
  }

  /** Scheduler handler body: queue one run and return at once. */
  async triggerSchedule(flowId: string): Promise<"started" | "queued" | "skipped_overloaded" | "inactive"> {
    if (this.#stopping) return "inactive";
    const row = await this.#load(flowId);
    if (this.#stopping || !row || !row.enabled || row.definition.trigger.type !== "trigger.schedule") return "inactive";
    const event = { type: FLOW_SCHEDULE_TICK_TYPE, occurredAt: new Date().toISOString(), payload: { flowId, schedule: row.definition.trigger.params.schedule } };
    return this.#submit({ flowId, trigger: { event, eventId: null, correlationId: uuidv7(), chain: [] } });
  }

  async #submit(item: QueueItem): Promise<"started" | "queued" | "skipped_overloaded" | "inactive"> {
    // A trigger that resumes after stop() began must not queue work.
    if (this.#stopping) return "inactive";
    if (this.#running < this.#limits.maxConcurrentGlobal && (this.#perFlow.get(item.flowId) ?? 0) < this.#limits.maxConcurrentPerFlow) {
      this.#launch(item);
      return "started";
    }
    if (this.#queue.length < this.#limits.maxQueued) {
      this.#queue.push(item);
      return "queued";
    }
    await this.#recordSkipped(item.flowId, item.trigger, "skipped_overloaded",
      `Overloaded: ${this.#running} runs active and ${this.#queue.length} triggers queued (limit ${this.#limits.maxQueued}).`);
    return "skipped_overloaded";
  }

  #launch(item: QueueItem): void {
    this.#running += 1;
    this.#perFlow.set(item.flowId, (this.#perFlow.get(item.flowId) ?? 0) + 1);
    const work = this.#executeLive(item).finally(() => {
      this.#running -= 1;
      const left = (this.#perFlow.get(item.flowId) ?? 1) - 1;
      if (left > 0) this.#perFlow.set(item.flowId, left);
      else this.#perFlow.delete(item.flowId);
      this.#pump();
    });
    this.#track(work);
  }

  #pump(): void {
    if (this.#stopping) return;
    for (let index = 0; index < this.#queue.length && this.#running < this.#limits.maxConcurrentGlobal;) {
      const item = this.#queue[index]!;
      if ((this.#perFlow.get(item.flowId) ?? 0) < this.#limits.maxConcurrentPerFlow) {
        this.#queue.splice(index, 1);
        this.#launch(item);
      } else {
        index += 1;
      }
    }
  }

  async #executeLive(item: QueueItem): Promise<void> {
    if (this.#stopping) return;
    // Re-read: the flow may have been edited, paused or deleted while queued.
    const flow = await this.#load(item.flowId);
    if (!flow || !flow.enabled) return;
    await this.#run(flow, item.trigger, "live");
  }

  // ---- Dry run -----------------------------------------------------------

  /** Evaluate a flow against a sample or a stored event. Zero live side effects. */
  async dryRun(flowId: string, input: { sample: FlowDryRunSample } | { eventId: string }): Promise<FlowRunRecord> {
    const flow = await this.#load(flowId);
    if (!flow) throw new FlowError("Flow not found.", 404);
    let trigger: TriggerContext;
    if ("eventId" in input) {
      const row = await selectEvents(this.#db).where("eventId", "=", input.eventId).executeTakeFirst();
      if (!row) throw new FlowError("Event not found.", 404);
      const envelope = rowToEnvelope(row);
      trigger = { event: eventView(envelope), eventId: envelope.eventId, correlationId: uuidv7(), chain: [] };
    } else {
      const schedule = flow.definition.trigger.type === "trigger.schedule" ? flow.definition.trigger.params.schedule : "";
      trigger = { event: flowSampleEvent(input.sample, flowId, schedule), eventId: null, correlationId: uuidv7(), chain: [] };
    }
    return this.#run(flow, trigger, "dry_run");
  }

  // ---- Run ---------------------------------------------------------------

  async #run(flow: FlowRow, trigger: TriggerContext, mode: FlowRunMode): Promise<FlowRunRecord> {
    const runId = uuidv7();
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const chain: FlowChainEntry[] = [...trigger.chain, { flowId: flow.id, depth: trigger.chain.length + 1 }];
    const causationId = trigger.eventId;
    const live = mode === "live";
    const controller = new AbortController();
    this.#controllers.add(controller);
    const budget = new RunBudget(this.#limits.runTimeoutMs, () =>
      controller.abort(new FlowAbort(`timeout: the run exceeded the ${Math.round(this.#limits.runTimeoutMs / 1000)} s run time limit`)));
    const eventContext = { correlationId: trigger.correlationId, ...(causationId ? { causationId } : {}), metadata: { flowChain: chain, flowRunId: runId } };
    const emit = (type: string, payload: Record<string, unknown>) => this.#bus.publish({
      type,
      producer: PRODUCER,
      subject: `flow:${flow.id}`,
      ...eventContext,
      payload,
    });

    if (live) {
      try {
        await this.#db.insertInto("automation_flow_runs").values({
          id: runId, flowId: flow.id, correlationId: trigger.correlationId, causationId, triggerEventId: trigger.eventId,
          mode, status: "running", startedAt, finishedAt: null, durationMs: null, stepsJson: "[]", errorSummary: null,
        }).execute();
      } catch (error) {
        // The flow was deleted between load and start.
        budget.dispose();
        this.#controllers.delete(controller);
        throw error;
      }
      await emit(EventTypes.FlowRunStarted, { flowId: flow.id, runId, flowName: flow.name, mode });
    }

    const trace: FlowStepTrace[] = [];
    const scope: FlowTemplateScope = { event: trigger.event, step: Object.create(null) as FlowTemplateScope["step"] };
    let failure: string | null = null;
    let matched = true;
    try {
      matched = this.#traceTrigger(flow.definition, trigger, mode, trace, scope);
      if (matched) {
        failure = await this.#steps(flow.definition.steps, {
          flow, runId, mode, trace, scope, budget, signal: controller.signal,
          base: { flowId: flow.id, runId, correlationId: trigger.correlationId, causationId, flowChain: chain, emit, eventContext },
        });
      } else {
        this.#skipAll(flow.definition.steps, trace, "trigger did not match");
      }
    } catch (error) {
      failure = safeJobError(error);
    } finally {
      budget.dispose();
      this.#controllers.delete(controller);
    }

    const finished = Date.now();
    const status: FlowRunStatus = failure ? "failed" : matched ? "succeeded" : "skipped_no_match";
    const record: FlowRunRecord = {
      id: runId, flowId: flow.id, correlationId: trigger.correlationId, causationId, triggerEventId: trigger.eventId,
      mode, status, startedAt, finishedAt: new Date(finished).toISOString(), durationMs: Math.max(0, finished - started),
      steps: trace, errorSummary: failure,
    };
    if (live) {
      await this.#db.updateTable("automation_flow_runs").set({
        status, finishedAt: record.finishedAt, durationMs: record.durationMs, stepsJson: JSON.stringify(trace), errorSummary: failure,
      }).where("id", "=", runId).execute();
      // Only live runs change the flow's last run columns. A newer run can end before this one.
      await this.#db.updateTable("automation_flows").set({ lastRunAt: startedAt, lastStatus: status }).where("id", "=", flow.id)
        .where(eb => eb.or([eb("lastRunAt", "is", null), eb("lastRunAt", "<=", startedAt)])).execute();
      await this.#prune(flow.id);
      await emit(failure ? EventTypes.FlowRunFailed : EventTypes.FlowRunCompleted, {
        flowId: flow.id, runId, flowName: flow.name, mode, status, durationMs: record.durationMs, ...(failure ? { error: failure } : {}),
      });
    } else {
      await this.#db.insertInto("automation_flow_runs").values({
        id: runId, flowId: flow.id, correlationId: record.correlationId, causationId, triggerEventId: trigger.eventId,
        mode, status, startedAt, finishedAt: record.finishedAt, durationMs: record.durationMs, stepsJson: JSON.stringify(trace), errorSummary: failure,
      }).execute();
      await this.#prune(flow.id);
    }
    return record;
  }

  /** Trace the trigger block. Live runs were matched before they started. */
  #traceTrigger(definition: FlowDefinition, trigger: TriggerContext, mode: FlowRunMode, trace: FlowStepTrace[], scope: FlowTemplateScope): boolean {
    const block = definition.trigger;
    const startedAt = new Date().toISOString();
    const ok = mode === "live" ? "ok" : "dry_ok";
    if (block.type === "trigger.schedule") {
      const output = { schedule: block.params.schedule, firedAt: String(trigger.event["occurredAt"] ?? startedAt) };
      // The validator lets later steps read {{step.<triggerStepId>.*}}.
      scope.step[block.stepId] = output;
      trace.push({ stepId: block.stepId, type: block.type, status: ok, startedAt, durationMs: 0, rendered: { schedule: block.params.schedule }, output });
      return true;
    }
    const typeMatched = trigger.event["type"] === block.params.eventType;
    const filters = evaluateFlowFilters(block.params.filters, { event: trigger.event, step: {} });
    const matched = typeMatched && filters.matched;
    const output = { matched, typeMatched, filtersMatched: filters.matched, eventType: block.params.eventType };
    scope.step[block.stepId] = output;
    trace.push({
      stepId: block.stepId, type: block.type, status: matched ? ok : "skipped", startedAt, durationMs: 0,
      rendered: { eventType: block.params.eventType, receivedType: trigger.event["type"] ?? null, filters: filters.results },
      output,
      ...(matched ? {} : { error: typeMatched ? "trigger filters did not match" : "event type does not match the trigger" }),
    });
    return matched;
  }

  #skipAll(blocks: FlowStepBlock[], trace: FlowStepTrace[], reason: string): void {
    for (const block of blocks) {
      trace.push({ stepId: block.stepId, type: block.type, status: "skipped", startedAt: new Date().toISOString(), durationMs: 0, error: reason });
    }
  }

  /**
   * Run a step list. Live runs stop at the first failure. Dry runs continue,
   * so the trace previews every step. Returns the first failure, or null.
   */
  async #steps(blocks: FlowStepBlock[], state: StepState): Promise<string | null> {
    let failure: string | null = null;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]!;
      if (failure && state.mode === "live") {
        this.#skipAll(blocks.slice(index), state.trace, "an earlier step failed");
        break;
      }
      const startedAt = new Date().toISOString();
      const t0 = Date.now();
      if (block.muted) {
        state.trace.push({ stepId: block.stepId, type: block.type, status: "muted", startedAt, durationMs: 0 });
        continue;
      }
      if (block.type === "logic.if") {
        const result = evaluateFlowCondition(block.params, state.scope);
        const branch = result.matched ? "then" : "otherwise";
        const output = { matched: result.matched, branch };
        state.scope.step[block.stepId] = output;
        state.trace.push({
          stepId: block.stepId, type: block.type, status: state.mode === "live" ? "ok" : "dry_ok", startedAt, durationMs: Date.now() - t0,
          branch, rendered: { left: result.left, operator: block.params.operator, ...(result.right !== undefined ? { right: result.right } : {}) }, output,
        });
        const taken = result.matched ? block.thenSteps : block.otherwiseSteps;
        const other = result.matched ? block.otherwiseSteps : block.thenSteps;
        const nested = await this.#steps(taken, state);
        this.#skipAll(other, state.trace, `branch not taken (${branch === "then" ? "otherwise" : "then"})`);
        failure ??= nested;
        continue;
      }
      const entry = await this.#step(block, state);
      entry.startedAt = startedAt;
      entry.durationMs = Date.now() - t0;
      state.trace.push(entry);
      if (entry.status === "failed") failure ??= `${block.stepId}: ${entry.error ?? "failed"}`;
    }
    return failure;
  }

  /** One non-branch step. Never throws; a failure is a `failed` trace entry. */
  async #step(block: Exclude<FlowStepBlock, { type: "logic.if" }>, state: StepState): Promise<FlowStepTrace> {
    const live = state.mode === "live";
    const entry: FlowStepTrace = { stepId: block.stepId, type: block.type, status: live ? "ok" : "dry_ok", startedAt: "", durationMs: 0 };
    const missing: string[] = [];
    const text = (template: string, encode?: (value: string) => string) => {
      const result = renderFlowTemplate(template, state.scope, encode);
      missing.push(...result.missing);
      return result.text;
    };
    const ctx: FlowActionContext = { ...state.base, stepId: block.stepId, signal: state.signal };
    try {
      if (state.signal.aborted) throw state.signal.reason;
      let output: Record<string, unknown> | undefined;
      switch (block.type) {
        case "logic.delay": {
          entry.rendered = { seconds: block.params.seconds };
          if (!live) {
            entry.rendered["note"] = "dry run: the delay was not waited";
            break;
          }
          // Delay time does not count against the run time limit.
          state.budget.pause();
          try {
            await this.#sleep(block.params.seconds * 1000, state.signal);
          } finally {
            state.budget.resume();
          }
          break;
        }
        case "action.tantalar.library.rescan": {
          const input = { libraryId: text(block.params.libraryId) };
          entry.rendered = { ...input };
          if (live) output = await raceAbort(this.#actions.libraryRescan(input, ctx), state.signal);
          break;
        }
        case "action.tantalar.metadata.refresh": {
          const input = { itemKey: text(block.params.itemKey) };
          entry.rendered = { ...input };
          if (live) output = await raceAbort(this.#actions.metadataRefresh(input, ctx), state.signal);
          break;
        }
        case "action.tantalar.downloads.pause":
        case "action.tantalar.downloads.resume": {
          const input = { operation: block.type === "action.tantalar.downloads.pause" ? "pause" as const : "resume" as const, clients: block.params.clients };
          entry.rendered = { ...input };
          if (live) output = await raceAbort(this.#actions.downloads(input, ctx), state.signal);
          break;
        }
        case "action.tantalar.webhook.send": {
          const input = { targetId: block.params.targetId, ...(block.params.note !== undefined ? { note: text(block.params.note) } : {}) };
          entry.rendered = { ...input };
          if (live) output = await raceAbort(this.#actions.webhookSend(input, ctx), state.signal);
          break;
        }
        case "action.tantalar.activity.note": {
          const input = { message: text(block.params.message), severity: block.params.severity };
          entry.rendered = { ...input };
          if (live) output = await raceAbort(this.#actions.activityNote(input, ctx), state.signal);
          break;
        }
        case "action.http": {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(block.params.headers ?? {})) {
            // Token values must never split a header line.
            headers[name] = text(value).replace(/[\r\n]+/g, " ");
          }
          const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
          let body: string | undefined;
          if (block.params.bodyTemplate !== undefined) {
            const rendered = contentType === undefined || /json/i.test(contentType)
              ? renderFlowJsonTemplate(block.params.bodyTemplate, state.scope)
              : renderFlowTemplate(block.params.bodyTemplate, state.scope);
            missing.push(...rendered.missing);
            body = rendered.text;
          }
          const request: FlowHttpRequest = {
            method: block.params.method,
            url: text(block.params.url, encodeURIComponent),
            headers,
            secretHeaderRefs: { ...(block.params.secretHeaderRefs ?? {}) },
            ...(body !== undefined ? { body } : {}),
            timeoutMs: block.params.timeoutMs,
          };
          entry.rendered = { ...request, headers: { ...headers } };
          this.#assertPolicy(block);
          if (live) {
            if (!this.#http) throw new Error("executor_unavailable: custom HTTP execution is not available on this server yet");
            output = await raceAbort(this.#http.execute(request, ctx), state.signal);
          }
          break;
        }
        case "action.script": {
          const request: FlowScriptRequest = { scriptName: block.params.scriptName, args: block.params.args.map(arg => text(arg)), timeoutMs: block.params.timeoutMs };
          entry.rendered = { ...request, args: [...request.args] };
          this.#assertPolicy(block);
          if (live) {
            if (!this.#script) throw new Error("executor_unavailable: custom script execution is not available on this server yet");
            output = await raceAbort(this.#script.execute(request, ctx), state.signal);
          }
          break;
        }
      }
      if (output) {
        entry.output = output;
        state.scope.step[block.stepId] = output;
      }
    } catch (error) {
      entry.status = "failed";
      entry.error = safeJobError(error);
    }
    if (missing.length && entry.rendered) entry.rendered["missingTokens"] = [...new Set(missing)];
    return entry;
  }

  /** Run-time host policy check: imported flows cannot bypass it. */
  #assertPolicy(block: FlowBlock): void {
    const issues = checkBlockPolicy(block, this.#policy);
    if (issues.length) throw new Error(`policy_denied: ${issues.map(entry => entry.message).join("; ")}`);
  }

  // ---- Persistence helpers ----------------------------------------------

  #parse(row: { id: string; name: string; enabled: number; definitionJson: string }): FlowRow | null {
    let raw: unknown;
    try {
      raw = JSON.parse(row.definitionJson);
    } catch {
      raw = null;
    }
    const result = validateFlowDefinition(raw);
    if (!result.ok) {
      this.#log.warn({ flowId: row.id }, "stored flow definition is invalid; the flow does not run");
      return null;
    }
    return { id: row.id, name: row.name, enabled: Number(row.enabled) === 1, definition: result.definition };
  }

  async #load(flowId: string): Promise<FlowRow | null> {
    const row = await this.#db.selectFrom("automation_flows").select(["id", "name", "enabled", "definitionJson"]).where("id", "=", flowId).executeTakeFirst();
    return row ? this.#parse(row) : null;
  }

  async #recordSkipped(flowId: string, trigger: TriggerContext, status: "skipped_loop" | "skipped_overloaded", reason: string): Promise<void> {
    const now = new Date().toISOString();
    try {
      await this.#db.insertInto("automation_flow_runs").values({
        id: uuidv7(), flowId, correlationId: trigger.correlationId, causationId: trigger.eventId, triggerEventId: trigger.eventId,
        mode: "live", status, startedAt: now, finishedAt: now, durationMs: 0, stepsJson: "[]", errorSummary: reason,
      }).execute();
      await this.#prune(flowId);
    } catch (error) {
      this.#log.warn({ flowId, status, error: safeJobError(error) }, "could not record a skipped flow trigger");
    }
  }

  /** Keep the newest `runHistoryPerFlow` finished rows of one flow. */
  async #prune(flowId: string): Promise<void> {
    const boundary = await this.#db.selectFrom("automation_flow_runs").select(["startedAt", "id"])
      .where("flowId", "=", flowId)
      .orderBy("startedAt", "desc").orderBy("id", "desc")
      .offset(this.#limits.runHistoryPerFlow - 1).limit(1).executeTakeFirst();
    if (!boundary) return;
    await this.#db.deleteFrom("automation_flow_runs")
      .where("flowId", "=", flowId)
      .where("status", "!=", "running")
      .where(eb => eb.or([
        eb("startedAt", "<", boundary.startedAt),
        eb.and([eb("startedAt", "=", boundary.startedAt), eb("id", "<", boundary.id)]),
      ]))
      .execute();
  }

  // ---- Schedule sync -----------------------------------------------------

  #queueSync(work: () => Promise<void>): Promise<void> {
    const next = this.#syncChain.catch(() => undefined).then(work);
    this.#syncChain = next.catch(error => this.#log.warn({ error: safeJobError(error) }, "flow schedule sync failed"));
    return this.#syncChain;
  }

  async #syncAllSchedules(): Promise<void> {
    if (!this.#scheduler) return;
    const declared = await this.#scheduler.jobsFor(FLOWS_PLUGIN_ID);
    const scheduled = await this.#db.selectFrom("automation_flows").select("id").where("triggerType", "=", "trigger.schedule").execute();
    const ids = new Set([...declared.map(job => job.jobKey), ...scheduled.map(row => row.id)]);
    await this.#queueSync(async () => {
      for (const id of ids) await this.#syncSchedule(id);
    });
  }

  /** Make the scheduler job of one flow match its stored state. */
  async #syncSchedule(flowId: string): Promise<void> {
    const scheduler = this.#scheduler;
    if (!scheduler || this.#stopping) return;
    const flow = await this.#load(flowId);
    const wanted = flow && flow.enabled && flow.definition.trigger.type === "trigger.schedule" ? flow.definition.trigger.params.schedule : null;
    const existing = (await scheduler.jobsFor(FLOWS_PLUGIN_ID)).find(job => job.jobKey === flowId);
    if (!wanted || !flow) {
      if (existing) await scheduler.removeJob(FLOWS_PLUGIN_ID, flowId);
      return;
    }
    if (existing && existing.schedule !== wanted) await scheduler.removeJob(FLOWS_PLUGIN_ID, flowId);
    await scheduler.declareJob(FLOWS_PLUGIN_ID, flowId, wanted, async () => {
      const result = await this.triggerSchedule(flowId);
      if (result === "inactive") return { state: "skipped", outcome: "The flow is paused, deleted or no longer scheduled." };
      if (result === "skipped_overloaded") return { state: "skipped", outcome: "Flow engine is overloaded; this tick was skipped." };
      return { state: "succeeded", outcome: result === "started" ? "Flow run started." : "Flow run queued." };
    }, { name: `Flow: ${flow.name}`, scope: "Visual Flows", protected: true });
  }
}

interface StepState {
  flow: FlowRow;
  runId: string;
  mode: FlowRunMode;
  trace: FlowStepTrace[];
  scope: FlowTemplateScope;
  budget: RunBudget;
  signal: AbortSignal;
  base: Omit<FlowActionContext, "stepId" | "signal">;
}
