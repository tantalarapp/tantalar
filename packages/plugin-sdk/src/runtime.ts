/**
 * Public plugin SDK. Plugins link this, never core.
 * The runtime transport is the canonical protobuf contract (ADR-0004) framed
 * over the supervisor's control channel; `runPlugin` implements that framing
 * so a plugin author never touches protocol code.
 */
import { randomUUID } from "node:crypto";
import {
  PROTOCOL_VERSION,
  type PluginManifest,
} from "@tantalar/contracts";
import type { ReleaseRequestReport } from "./release-source.js";

export interface PluginContext {
  readonly pluginId: string;
  readonly config: Record<string, unknown>;
  /** Emit an event into the bus (appended to the log by core). */
  emit(
    type: string,
    payload: Record<string, unknown>,
    opts?: { subject?: string; correlationId?: string; causationId?: string },
  ): Promise<void>;
  /** Invoke a required capability provided by another plugin or core. */
  invoke(capability: string, operation: string, payload: Record<string, unknown>): Promise<unknown>;
  /**
   * Auth introspection (mcp-server.md §3): validate a presented API
   * key and learn its identity + scopes. Raw keys are never returned or
   * logged by core; this call exists precisely to avoid DB access in plugins.
   */
  introspectApiKey(key: string): Promise<{ valid: boolean; identity: string; scopes: string[] }>;
  /**
   * For a download client: the report of one release file, for `cacheReleaseSource`.
   * Undefined when this version of core does not count them.
   */
  releaseRequest?(request: { readonly indexerId?: string; readonly url: string }): ReleaseRequestReport | undefined;
  log(level: "debug" | "info" | "warn" | "error", message: string): void;
  /**
   * Durable storage bridge. Documents live in core's
   * database under this plugin's id, so state survives restarts and crash
   * recovery. Plugins never receive a database handle — only these calls.
   */
  storage: {
    get(key: string): Promise<{ doc: unknown; updatedAt: string } | null>;
    put(key: string, doc: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
  };
}

export type ImportProgressPhase = "hashing" | "copying" | "verifying" | "recycling";

/** Absolute bytes done in the current phase; bytes restart when the phase changes. */
export interface ImportProgress {
  phase: ImportProgressPhase;
  bytes: number;
  totalBytes: number;
}

/**
 * Optional third handler argument. Reports are ephemeral control frames bound
 * to the running call: core keeps them in memory only and never persists them.
 */
export type ReportProgress = (progress: ImportProgress) => void;

const PROGRESS_PHASES: readonly ImportProgressPhase[] = ["hashing", "copying", "verifying", "recycling"];
/** Minimum gap between frames in one phase; phase starts and completion always send. */
const PROGRESS_FRAME_INTERVAL_MS = 1000;

export interface PluginDefinition {
  manifest: PluginManifest;
  /** A download client that uses `ctx.releaseRequest` for each release file. Core counts at the handover for the others. */
  reportsReleaseRequests?: true;
  /** Called once after handshake when the plugin mounts. */
  mount(ctx: PluginContext): Promise<void> | void;
  /** Called on unmount; must release everything mount acquired. */
  unmount(ctx: PluginContext): Promise<void> | void;
  /** Capability invocation handlers keyed by capability name. */
  handlers?: Record<
    string,
    (operation: string, payload: Record<string, unknown>, reportProgress?: ReportProgress) => Promise<unknown>
  >;
  /**
   * Event delivery callback for plugins that declare `subscriptions`.
   * Return value is ignored; throwing marks the delivery failed.
   */
  onEventDelivery?: (envelope: Record<string, unknown>) => Promise<void> | void;
}

type CapabilityHandler = NonNullable<PluginDefinition["handlers"]>[string];

let notifyRevision: () => void = () => undefined;
let revisionKept = false;

/**
 * Answer the `revision` operation of a capability. Core keeps the answer and does
 * not ask again before `revisionChanged`. It does not keep null, an unknown state.
 */
export function revisionAnswer(revision: string | null): { revision: string | null; kept: boolean } {
  if (revision !== null) revisionKept = true;
  return { revision, kept: revision !== null };
}

/** Call this in the same step as a change that moves a revision, before any answer or save. */
export function revisionChanged(): void {
  if (!revisionKept) return;
  revisionKept = false;
  notifyRevision();
}

/**
 * Add the `revision` operation to a handler that answers from its own memory.
 * While the revision is the same, the `reads` operations give the same answers.
 * Any other operation can change memory before it saves, emits or fails, so the
 * revision is null while one runs and new when it ends. A new process never
 * repeats a revision.
 */
export function withRevision(reads: readonly string[], handler: CapabilityHandler): CapabilityHandler {
  const epoch = randomUUID();
  let running = 0;
  let finished = 0;
  return async (operation, payload, reportProgress) => {
    if (operation === "revision") return revisionAnswer(running > 0 ? null : `${epoch}:${finished}`);
    if (reads.includes(operation)) return handler(operation, payload, reportProgress);
    running++;
    revisionChanged();
    try {
      return await handler(operation, payload, reportProgress);
    } finally {
      running--;
      finished++;
    }
  };
}

export function definePlugin(def: PluginDefinition): PluginDefinition {
  if (!def.manifest || def.manifest.protocolVersion !== PROTOCOL_VERSION) {
    throw new Error(`plugin protocol version mismatch: expected ${PROTOCOL_VERSION}`);
  }
  return def;
}

// ---- Runtime: control-channel server ----------------------------------------

interface IncomingMessage {
  id: string;
  op: string;
  payload?: Record<string, unknown>;
  result?: unknown;
}

/**
 * Serve the canonical control ops (handshake/mount/unmount/ping/call) for a
 * definition. Used by every Tantalar plugin process entrypoint.
 */
export function runPlugin(plugin: PluginDefinition): void {
  const pending = new Map<string, (v: unknown) => void>();
  let seq = 0;
  const nextId = () => `p${++seq}`;
  const send = (msg: Record<string, unknown>): void => {
    process.stdout.write(JSON.stringify(msg) + "\n");
  };
  notifyRevision = () => send({ op: "revision-changed" });
  const waitForResponse = (id: string, timeoutMs = 15000): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`core request timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      pending.set(id, (v) => {
        clearTimeout(t);
        resolve(v);
      });
    });

  let coreCounts = false;
  let ctx: PluginContext | null = null;
  const baseCtx: PluginContext = {
    pluginId: plugin.manifest.id,
    config: JSON.parse(process.env["TANTALAR_PLUGIN_CONFIG"] ?? "{}") as Record<string, unknown>,
    emit: async (type, payload, opts) => {
      const id = nextId();
      send({ id, op: "emit", payload: { type, payload, ...opts } });
      const raw = (await waitForResponse(id)) as { ok?: boolean; error?: string } | undefined;
      if (raw && typeof raw === "object" && "error" in raw && raw.error) {
        throw new Error(String(raw.error));
      }
    },
    invoke: async (capability, operation, payload) => {
      const id = nextId();
      send({ id, op: "invoke", payload: { capability, operation, payload } });
      const timeout = capability === "dev.tantalar.capability.vpn.network-control" && ["configure", "protect", "disconnect", "reconnect"].includes(operation) ? 120_000 : 15_000;
      const raw = (await waitForResponse(id, timeout)) as
        | { value?: unknown; error?: string }
        | undefined;
      if (raw && typeof raw === "object" && "error" in raw && raw.error) {
        throw new Error(String(raw.error));
      }
      return raw && typeof raw === "object" && "value" in raw ? raw.value : raw;
    },
    releaseRequest: ({ indexerId, url }) => {
      if (!coreCounts) return undefined;
      const tell = async (operation: "begin" | "answered", more: Record<string, unknown> = {}): Promise<void> => {
        const id = nextId();
        send({ id, op: "release-request", payload: { operation, url, ...(indexerId ? { indexerId } : {}), ...more } });
        const raw = (await waitForResponse(id)) as { error?: string } | undefined;
        if (raw?.error) throw new Error(raw.error);
      };
      return {
        begin: () => tell("begin"),
        answered: (status, retryAfter) => tell("answered", { status, ...(retryAfter ? { retryAfter } : {}) }),
      };
    },
    introspectApiKey: async (key) => {
      const id = nextId();
      send({ id, op: "introspect", payload: { api_key: key } });
      const raw = (await waitForResponse(id)) as
        | { value?: { valid?: boolean; identity?: string; scopes?: string[] }; error?: string }
        | undefined;
      const res: { valid?: boolean; identity?: string; scopes?: string[] } | undefined =
        raw && typeof raw === "object" && "value" in raw ? raw.value : (raw as typeof res);
      return {
        valid: Boolean(res?.valid),
        identity: String(res?.identity ?? ""),
        scopes: Array.isArray(res?.scopes) ? (res?.scopes as string[]) : [],
      };
    },
    log: (level, message) => {
      // Fire-and-forget diagnostics; omit id so core does not write a wasted reply.
      send({ op: "log", payload: { level, message } });
    },
    storage: {
      get: async (key) => {
        const id = nextId();
        send({ id, op: "storage", payload: { action: "get", key } });
        const raw = (await waitForResponse(id)) as
          | { value?: { doc?: unknown; updatedAt?: string } | null; error?: string }
          | undefined;
        if (raw && typeof raw === "object" && "error" in raw && raw.error)
          throw new Error(String(raw.error));
        const v = raw && typeof raw === "object" && "value" in raw ? raw.value : null;
        if (!v || typeof v !== "object") return null;
        return { doc: v.doc ?? null, updatedAt: String(v.updatedAt ?? "") };
      },
      put: async (key, doc) => {
        const id = nextId();
        send({ id, op: "storage", payload: { action: "put", key, doc } });
        const raw = (await waitForResponse(id)) as { error?: string } | undefined;
        if (raw && typeof raw === "object" && "error" in raw && raw.error)
          throw new Error(String(raw.error));
      },
      delete: async (key) => {
        const id = nextId();
        send({ id, op: "storage", payload: { action: "delete", key } });
        const raw = (await waitForResponse(id)) as { value?: unknown; error?: string } | undefined;
        if (raw && typeof raw === "object" && "error" in raw && raw.error)
          throw new Error(String(raw.error));
        return Boolean(raw && typeof raw === "object" && "value" in raw ? raw.value : false);
      },
    },
  };

  const handleLine = (line: string): void => {
    let msg: IncomingMessage & { result?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)?.(msg.result);
      pending.delete(msg.id);
      return;
    }
    if (msg.op === undefined) return;
    void (async () => {
      try {
        switch (msg.op) {
          case "handshake":
            // An older core does not offer this, and it would never answer the report.
            coreCounts = plugin.reportsReleaseRequests === true && msg.payload?.releaseRequests === true;
            send({ id: msg.id, result: { manifest: plugin.manifest, protocolVersion: PROTOCOL_VERSION, ...(coreCounts ? { reportsReleaseRequests: true } : {}) } });
            break;
          case "mount":
            ctx = baseCtx;
            await plugin.mount(ctx);
            send({ id: msg.id, result: { ok: true } });
            break;
          case "unmount":
            await plugin.unmount(ctx ?? baseCtx);
            send({ id: msg.id, result: { ok: true } });
            break;
          case "ping":
            send({ id: msg.id, result: { pong: msg.payload?.nonce ?? 0 } });
            break;
          case "subscribe-delivery": {
            const envelope = (msg.payload?.envelope ?? {}) as Record<string, unknown>;
            if (!plugin.onEventDelivery) {
              send({ id: msg.id, result: { error: "plugin does not handle event deliveries" } });
            } else {
              await plugin.onEventDelivery(envelope);
              send({ id: msg.id, result: { ok: true } });
            }
            break;
          }
          case "call": {
            const { capability, operation, payload } = msg.payload ?? {};
            const handler = plugin.handlers?.[String(capability)];
            if (!handler) {
              send({ id: msg.id, result: { error: `no handler for ${String(capability)}` } });
            } else {
              const progress = progressReporter(msg.id, send);
              try {
                const out = await handler(String(operation), (payload as Record<string, unknown>) ?? {}, progress.report);
                progress.close();
                send({ id: msg.id, result: { value: out } });
              } catch (err) {
                // Typed plugin errors keep their stable code across the
                // control channel so core can map them onto HTTP statuses;
                // plain errors pass through as before.
                progress.close();
                const e = err as Error & { code?: string };
                const text = e?.code ? `${e.code}: ${e?.message ?? String(err)}` : (e?.message ?? String(err));
                send({ id: msg.id, result: { error: text } });
              }
            }
            break;
          }
          default:
            send({ id: msg.id, result: { error: `unknown op ${msg.op}` } });
        }
      } catch (err) {
        send({ id: msg.id, result: { error: (err as Error).message } });
      }
    })();
  };

  let pendingChunks: Buffer[] = [];
  const emitSlice = (buf: Buffer, start: number, end: number): void => {
    const trimmedEnd = end > start && buf[end - 1] === 0x0d ? end - 1 : end;
    handleLine(buf.toString("utf8", start, trimmedEnd));
  };
  process.stdin.on("data", (raw: Buffer | string) => {
    const chunk = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    let newline = chunk.indexOf(0x0a);
    if (newline === -1) {
      if (chunk.length > 0) pendingChunks.push(chunk);
      return;
    }
    let start = 0;
    if (pendingChunks.length > 0) {
      pendingChunks.push(chunk.subarray(0, newline));
      const merged = Buffer.concat(pendingChunks);
      pendingChunks = [];
      emitSlice(merged, 0, merged.length);
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    while (newline !== -1) {
      emitSlice(chunk, start, newline);
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    if (start < chunk.length) pendingChunks.push(chunk.subarray(start));
  });
  // The owner is gone. Stop sockets immediately; the next owner restores durable checkpoints.
  const onStdinGone = (): void => {
    if (pendingChunks.length > 0) {
      const merged = Buffer.concat(pendingChunks);
      pendingChunks = [];
      if (merged.length > 0) emitSlice(merged, 0, merged.length);
    }
    process.exit(0);
  };
  process.stdin.on("end", onStdinGone);
  process.stdin.on("close", onStdinGone);
}

/** Throttled progress frames for one call; reports after `close` are dropped. */
function progressReporter(
  requestId: string,
  send: (msg: Record<string, unknown>) => void,
): { report: ReportProgress; close: () => void } {
  let open = true;
  let last: { phase: ImportProgressPhase; bytes: number; totalBytes: number; sentAt: number } | null = null;
  const report: ReportProgress = (progress) => {
    if (!open || !progress || typeof progress !== "object") return;
    const { phase, bytes, totalBytes } = progress;
    if (!PROGRESS_PHASES.includes(phase)) return;
    if (!Number.isFinite(bytes) || !Number.isFinite(totalBytes) || bytes < 0 || bytes > totalBytes) return;
    const now = performance.now();
    if (last && last.phase === phase) {
      if (totalBytes !== last.totalBytes || bytes <= last.bytes) return;
      if (bytes < totalBytes && now - last.sentAt < PROGRESS_FRAME_INTERVAL_MS) return;
    } else if (last && PROGRESS_PHASES.indexOf(phase) < PROGRESS_PHASES.indexOf(last.phase)) {
      return;
    }
    last = { phase, bytes, totalBytes, sentAt: now };
    // No top-level id: a frame is not a reply and needs no acknowledgement.
    send({ op: "progress", payload: { requestId, phase, bytes, totalBytes } });
  };
  return { report, close: () => { open = false; } };
}
