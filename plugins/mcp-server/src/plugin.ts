/**
 * Dedicated MCP server plugin (ADR-0018, docs/mcp-server.md).
 * Generic + domain surfaces: health, capability discovery, activity query,
 * operation-status query, redacted effective-config inspection, library
 * browse/search/scan, managed acquisition read/write, download queue
 * read/action, and viewer watch-state/upcoming/history.
 *
 * Boundary: out-of-process plugin; speaks the public plugin contract only
 * (auth introspection + capability invocation). Transports: MCP Streamable
 * HTTP on loopback (default on). Mutating tools are globally disabled by
 * default and require explicit config plus operation-specific scopes. Every
 * call emits one immutable audit event (dev.tantalar.event.mcp.call).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { runPlugin, definePlugin, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import { CapabilityNames, PROTOCOL_VERSION, validateManifest, EventTypes, isReverseDns } from "@tantalar/contracts";

interface McpConfig {
  http?: { enabled?: boolean; bind?: string; port?: number; tlsViaProxy?: boolean; clientEndpoint?: string };
  mutatingToolsEnabled?: boolean;
  limits?: { timeoutMs?: number; maxResultBytes?: number; rateLimitPerMinute?: number };
}

const MCP_AUDIT_TYPE = EventTypes.McpCall;
const MAX_REQUEST_BYTES = 1_048_576;

function isLoopbackBind(bind: string): boolean {
  return bind === "127.0.0.1" || bind === "localhost" || bind === "::1";
}

function normalizeMcpConfig(value: unknown): McpConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("MCP configuration must be an object");
  }
  const input = value as McpConfig;
  const http = input.http ?? {};
  const limits = input.limits ?? {};
  const bind = String(http.bind ?? "127.0.0.1").trim();
  const port = Number(http.port ?? 8642);
  const timeoutMs = Number(limits.timeoutMs ?? 30_000);
  const maxResultBytes = Number(limits.maxResultBytes ?? 1_048_576);
  const rateLimitPerMinute = Number(limits.rateLimitPerMinute ?? 120);
  if (!bind || !/^[A-Za-z0-9.:-]+$/.test(bind)) throw new Error("MCP bind address is invalid");
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65_535))) throw new Error("MCP port must be between 1024 and 65535");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) throw new Error("MCP timeout is outside the server bounds");
  if (!Number.isInteger(maxResultBytes) || maxResultBytes < 4_096 || maxResultBytes > 8_388_608) throw new Error("MCP result limit is outside the server bounds");
  if (!Number.isInteger(rateLimitPerMinute) || rateLimitPerMinute < 1 || rateLimitPerMinute > 10_000) throw new Error("MCP rate limit is outside the server bounds");

  const loopback = isLoopbackBind(bind);
  const clientEndpoint = String(http.clientEndpoint ?? "").trim();
  if (!loopback && http.tlsViaProxy !== true) {
    throw new Error("non-loopback bind requires a trusted TLS reverse proxy");
  }
  if (!loopback && !clientEndpoint) throw new Error("non-loopback bind requires an HTTPS client endpoint");
  if (clientEndpoint) {
    let endpoint: URL;
    try {
      endpoint = new URL(clientEndpoint);
    } catch {
      throw new Error("MCP client endpoint must be an absolute URL");
    }
    if (endpoint.username || endpoint.password || endpoint.hash) {
      throw new Error("MCP client endpoint must not contain credentials or a fragment");
    }
    if (!loopback && endpoint.protocol !== "https:") throw new Error("non-loopback MCP client endpoint must use HTTPS");
    if (loopback && endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
      throw new Error("MCP client endpoint must use HTTP or HTTPS");
    }
  }
  return {
    http: {
      enabled: http.enabled !== false,
      bind,
      port,
      tlsViaProxy: http.tlsViaProxy === true,
      ...(clientEndpoint ? { clientEndpoint } : {}),
    },
    mutatingToolsEnabled: input.mutatingToolsEnabled === true,
    limits: { timeoutMs, maxResultBytes, rateLimitPerMinute },
  };
}

// ---- Tool registry ----------------------------------------------------------

type ToolResult = { content: Array<Record<string, unknown>>; isError?: boolean };

type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolCtx,
) => Promise<ToolResult> | ToolResult;

interface ToolCtx {
  plugin: PluginContext;
  scopes: string[];
  identity: string;
}

interface JsonSchemaProperty {
  readonly type: "string" | "integer" | "number" | "boolean" | "array";
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly items?: { readonly type: "string"; readonly maxLength?: number };
  readonly maxItems?: number;
  readonly description?: string;
}

interface ToolInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

interface ToolSpec {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  requiredScope?: string;
  mutates: boolean;
  handler: ToolHandler;
}

const NO_ARGUMENTS_SCHEMA: ToolInputSchema = { type: "object", properties: {}, additionalProperties: false };

interface BridgeEnvelope {
  ok?: boolean;
  status?: number;
  data?: unknown;
  error?: string;
}

async function callBridge(
  capability: string,
  operation: string,
  args: Record<string, unknown>,
  ctx: ToolCtx,
): Promise<ToolResult> {
  const result = (await invokeCore(capability, operation, {
    ...args,
    actorKeyId: ctx.identity,
  })) as BridgeEnvelope | undefined;
  if (result && typeof result === "object" && result.ok === false) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: result.error ?? "request rejected", status: result.status ?? 400 }) }],
    };
  }
  const data = result && typeof result === "object" && "data" in result ? result.data : result ?? {};
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

function validateArgs(schema: ToolInputSchema, rawArgs: unknown): string | null {
  if (rawArgs === undefined || rawArgs === null) {
    if (schema.required && schema.required.length > 0) return `missing required argument: ${schema.required[0]}`;
    return null;
  }
  if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) return "arguments must be an object";
  const args = rawArgs as Record<string, unknown>;
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null) return `missing required argument: ${key}`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties[key];
    if (!prop) return `unknown argument: ${key}`;
    if (value === undefined) continue;
    switch (prop.type) {
      case "string":
        if (typeof value !== "string") return `${key} must be a string`;
        if (prop.minLength !== undefined && value.length < prop.minLength) return `${key} is too short`;
        if (prop.maxLength !== undefined && value.length > prop.maxLength) return `${key} is too long`;
        if (prop.enum && !prop.enum.includes(value)) return `${key} must be one of: ${prop.enum.join(", ")}`;
        break;
      case "integer":
        if (typeof value !== "number" || !Number.isInteger(value)) return `${key} must be an integer`;
        if (prop.minimum !== undefined && value < prop.minimum) return `${key} is below minimum`;
        if (prop.maximum !== undefined && value > prop.maximum) return `${key} exceeds maximum`;
        break;
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) return `${key} must be a number`;
        if (prop.minimum !== undefined && value < prop.minimum) return `${key} is below minimum`;
        if (prop.maximum !== undefined && value > prop.maximum) return `${key} exceeds maximum`;
        break;
      case "boolean":
        if (typeof value !== "boolean") return `${key} must be a boolean`;
        break;
      case "array":
        if (!Array.isArray(value)) return `${key} must be an array`;
        if (prop.maxItems !== undefined && value.length > prop.maxItems) return `${key} has too many items`;
        if (prop.items?.type === "string") {
          for (const item of value) {
            if (typeof item !== "string") return `${key} items must be strings`;
            if (prop.items.maxLength !== undefined && item.length > prop.items.maxLength) return `${key} item is too long`;
          }
        }
        break;
    }
  }
  return null;
}

function validateToolSpecificArgs(toolName: string, args: Record<string, unknown>): string | null {
  if (toolName === "dev.tantalar.mcp.queue.action" && args.action === "prioritize" && typeof args.priority !== "number") {
    return "priority is required when action is prioritize";
  }
  if (toolName === "dev.tantalar.mcp.serving.watch-state" && args.watched === undefined && args.positionMs === undefined) {
    return "watched or positionMs is required";
  }
  if (toolName === "dev.tantalar.mcp.acquisition.managed.update") {
    const updatable = ["monitored", "qualityProfile", "destinationLibraryId", "monitorMode", "minimumAvailability", "languages"];
    if (!updatable.some((key) => args[key] !== undefined)) {
      return "at least one updatable field is required";
    }
  }
  return null;
}

const TOOLS: ToolSpec[] = [
  // ---- Generic read tools ---------------------------------------------------
  {
    name: "dev.tantalar.mcp.health",
    description: "Server health snapshot.",
    inputSchema: NO_ARGUMENTS_SCHEMA,
    mutates: false,
    handler: async (_args, ctx) => {
      const result = await ctx.plugin.invoke(
        CapabilityNames.McpOperationRead,
        "health",
        {},
      );
      return {
        content: [
          { type: "text", text: JSON.stringify({ ok: true, server: "dev.tantalar.plugin.mcp", protocolVersion: PROTOCOL_VERSION, core: result }) },
        ],
      };
    },
  },
  {
    name: "dev.tantalar.mcp.capability.discovery",
    description: "List capabilities this server may access through its grants.",
    inputSchema: NO_ARGUMENTS_SCHEMA,
    mutates: false,
    handler: async () => ({
      content: [{ type: "text", text: JSON.stringify({ capabilities: [...MCP_ACCESSIBLE_CAPABILITIES] }) }],
    }),
  },
  {
    name: "dev.tantalar.mcp.activity.query",
    description: "Query the append-only activity log.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200 },
        cursor: { type: "string" },
      },
      additionalProperties: false,
    },
    requiredScope: "events.read",
    mutates: false,
    handler: activityQuery,
  },
  {
    name: "dev.tantalar.mcp.operation.status",
    description: "Read current operation and plugin status.",
    inputSchema: NO_ARGUMENTS_SCHEMA,
    requiredScope: "operations.read",
    mutates: false,
    handler: operationStatusQuery,
  },
  {
    name: "dev.tantalar.mcp.config.inspect",
    description: "Inspect the redacted effective configuration.",
    inputSchema: NO_ARGUMENTS_SCHEMA,
    requiredScope: "config.read",
    mutates: false,
    handler: configInspect,
  },

  // ---- Library tools --------------------------------------------------------
  {
    name: "dev.tantalar.mcp.library.list",
    description: "List libraries and latest scan status without host folder paths.",
    inputSchema: NO_ARGUMENTS_SCHEMA,
    requiredScope: "library.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpLibraryRead, "list", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.library.browse",
    description: "Browse and search cataloged library items with pagination.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200 },
        libraryId: { type: "string", maxLength: 200 },
        match: { type: "string", enum: ["matched", "unmatched"] },
        quality: { type: "string", maxLength: 40 },
        page: { type: "integer", minimum: 1, maximum: 10_000 },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    requiredScope: "library.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpLibraryRead, "browse", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.library.scan",
    description: "Start a background scan of one library without removing missing titles.",
    inputSchema: {
      type: "object",
      properties: {
        libraryId: { type: "string", minLength: 1, maxLength: 200 },
      },
      required: ["libraryId"],
      additionalProperties: false,
    },
    requiredScope: "library.write",
    mutates: true,
    handler: (args, ctx) => callBridge(CapabilityNames.McpLibraryWrite, "scan", args, ctx),
  },

  // ---- Acquisition & managed media tools ------------------------------------
  {
    name: "dev.tantalar.mcp.acquisition.search",
    description: "Search metadata providers for movies or series to add.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200 },
        kind: { type: "string", enum: ["movie", "series"] },
      },
      required: ["query"],
      additionalProperties: false,
    },
    requiredScope: "acquisition.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionRead, "search", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.discover",
    description: "List popular and suggested movies and series not yet owned.",
    inputSchema: NO_ARGUMENTS_SCHEMA,
    requiredScope: "acquisition.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionRead, "discover", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.destinations",
    description: "List writable destination libraries for movies or series.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["movie", "series"] },
      },
      required: ["kind"],
      additionalProperties: false,
    },
    requiredScope: "acquisition.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionRead, "destinations", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.managed.list",
    description: "List and filter managed movies and series.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200 },
        kind: { type: "string", enum: ["movie", "series"] },
        state: { type: "string", maxLength: 40 },
        page: { type: "integer", minimum: 1, maximum: 10_000 },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    requiredScope: "acquisition.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionRead, "managed-list", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.managed.get",
    description: "Get details, episodes, and catalog files for one managed movie or series.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["movie", "series"] },
        id: { type: "string", minLength: 1, maxLength: 300 },
      },
      required: ["kind", "id"],
      additionalProperties: false,
    },
    requiredScope: "acquisition.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionRead, "managed-get", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.wanted.list",
    description: "List wanted and missing movies or episodes.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200 },
        kind: { type: "string", enum: ["movie", "series"] },
        state: { type: "string", maxLength: 40 },
        page: { type: "integer", minimum: 1, maximum: 10_000 },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    requiredScope: "acquisition.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionRead, "wanted-list", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.releases.search",
    description: "Search indexers for releases of a managed movie or series episode.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["movie", "series"] },
        id: { type: "string", minLength: 1, maxLength: 300 },
        episodeKey: { type: "string", maxLength: 40 },
        query: { type: "string", maxLength: 200 },
        versionId: { type: "string", maxLength: 120 },
      },
      required: ["kind", "id"],
      additionalProperties: false,
    },
    requiredScope: "acquisition.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionRead, "releases-search", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.managed.add",
    description: "Add and monitor a movie or series for acquisition.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["movie", "series"] },
        externalId: { type: "string", minLength: 1, maxLength: 200 },
        provider: { type: "string", minLength: 1, maxLength: 80 },
        title: { type: "string", minLength: 1, maxLength: 300 },
        year: { type: "integer", minimum: 1888, maximum: 2200 },
        qualityProfile: { type: "string", enum: ["any", "hd", "uhd"] },
        destinationLibraryId: { type: "string", maxLength: 200 },
        monitored: { type: "boolean" },
        monitorMode: { type: "string", enum: ["all", "future", "missing", "none"] },
        minimumAvailability: { type: "string", enum: ["announced", "in-cinemas", "released"] },
        languages: { type: "array", items: { type: "string", maxLength: 20 }, maxItems: 10 },
      },
      required: ["kind", "externalId", "provider", "title"],
      additionalProperties: false,
    },
    requiredScope: "acquisition.write",
    mutates: true,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionWrite, "managed-add", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.managed.update",
    description: "Update monitoring, quality profile, or destination library for a managed title.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["movie", "series"] },
        id: { type: "string", minLength: 1, maxLength: 300 },
        monitored: { type: "boolean" },
        qualityProfile: { type: "string", enum: ["any", "hd", "uhd"] },
        destinationLibraryId: { type: "string", maxLength: 200 },
        monitorMode: { type: "string", enum: ["all", "future", "missing", "none"] },
        minimumAvailability: { type: "string", enum: ["announced", "in-cinemas", "released"] },
        languages: { type: "array", items: { type: "string", maxLength: 20 }, maxItems: 10 },
      },
      required: ["kind", "id"],
      additionalProperties: false,
    },
    requiredScope: "acquisition.write",
    mutates: true,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionWrite, "managed-update", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.releases.auto-search",
    description: "Run an automatic release search and grab the best qualifying release.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["movie", "series"] },
        id: { type: "string", minLength: 1, maxLength: 300 },
        episodeKey: { type: "string", maxLength: 40 },
        versionId: { type: "string", maxLength: 120 },
      },
      required: ["kind", "id"],
      additionalProperties: false,
    },
    requiredScope: "acquisition.write",
    mutates: true,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionWrite, "releases-auto-search", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.acquisition.releases.grab",
    description: "Grab a qualifying release by releaseId for a managed movie or series episode.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["movie", "series"] },
        id: { type: "string", minLength: 1, maxLength: 300 },
        releaseId: { type: "string", minLength: 1, maxLength: 200 },
        episodeKey: { type: "string", maxLength: 40 },
        query: { type: "string", maxLength: 200 },
        versionId: { type: "string", maxLength: 120 },
      },
      required: ["kind", "id", "releaseId"],
      additionalProperties: false,
    },
    requiredScope: "acquisition.write",
    mutates: true,
    handler: (args, ctx) => callBridge(CapabilityNames.McpAcquisitionWrite, "releases-grab", args, ctx),
  },

  // ---- Download queue tools -------------------------------------------------
  {
    name: "dev.tantalar.mcp.queue.list",
    description: "List active and recent download queue jobs.",
    inputSchema: {
      type: "object",
      properties: {
        includeHistory: { type: "boolean" },
        page: { type: "integer", minimum: 1, maximum: 10_000 },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    requiredScope: "queue.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpQueueRead, "list", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.queue.action",
    description: "Pause, resume, retry, prioritize, or remove a download job without deleting data files.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", minLength: 1, maxLength: 200 },
        action: { type: "string", enum: ["pause", "resume", "retry", "prioritize", "remove"] },
        priority: { type: "integer", minimum: -100, maximum: 1000 },
        expectedState: { type: "string", maxLength: 40 },
        blockRelease: { type: "boolean" },
      },
      required: ["jobId", "action"],
      additionalProperties: false,
    },
    requiredScope: "queue.write",
    mutates: true,
    handler: (args, ctx) => callBridge(CapabilityNames.McpQueueWrite, "action", args, ctx),
  },

  // ---- Viewer watch state & upcoming tools (no stream URLs) -----------------
  {
    name: "dev.tantalar.mcp.serving.history",
    description: "Read watch history for a named viewer.",
    inputSchema: {
      type: "object",
      properties: {
        viewerId: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["viewerId"],
      additionalProperties: false,
    },
    requiredScope: "serving.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpServingRead, "history", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.serving.upcoming",
    description: "List upcoming releases visible to a named viewer.",
    inputSchema: {
      type: "object",
      properties: {
        viewerId: { type: "string", minLength: 1, maxLength: 128 },
        from: { type: "string", minLength: 10, maxLength: 10 },
      },
      required: ["viewerId"],
      additionalProperties: false,
    },
    requiredScope: "serving.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpServingRead, "upcoming", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.serving.resume.get",
    description: "Read resume position and watched state for one file and viewer.",
    inputSchema: {
      type: "object",
      properties: {
        viewerId: { type: "string", minLength: 1, maxLength: 128 },
        fileId: { type: "string", minLength: 1, maxLength: 200 },
      },
      required: ["viewerId", "fileId"],
      additionalProperties: false,
    },
    requiredScope: "serving.read",
    mutates: false,
    handler: (args, ctx) => callBridge(CapabilityNames.McpServingRead, "resume-get", args, ctx),
  },
  {
    name: "dev.tantalar.mcp.serving.watch-state",
    description: "Mark an item watched or unwatched, or update resume position for a named viewer.",
    inputSchema: {
      type: "object",
      properties: {
        viewerId: { type: "string", minLength: 1, maxLength: 128 },
        fileId: { type: "string", minLength: 1, maxLength: 200 },
        watched: { type: "boolean" },
        positionMs: { type: "integer", minimum: 0, maximum: 86_400_000 },
        durationMs: { type: "integer", minimum: 0, maximum: 86_400_000 },
        allowRewind: { type: "boolean" },
      },
      required: ["viewerId", "fileId"],
      additionalProperties: false,
    },
    requiredScope: "serving.write",
    mutates: true,
    handler: (args, ctx) => callBridge(CapabilityNames.McpServingWrite, "watch-state", args, ctx),
  },
];

/** Capabilities declared in the manifest — the only ones invocable. */
const MCP_ACCESSIBLE_CAPABILITIES = [
  CapabilityNames.McpActivityRead,
  CapabilityNames.McpOperationRead,
  CapabilityNames.McpConfigRead,
  CapabilityNames.McpLibraryRead,
  CapabilityNames.McpLibraryWrite,
  CapabilityNames.McpAcquisitionRead,
  CapabilityNames.McpAcquisitionWrite,
  CapabilityNames.McpQueueRead,
  CapabilityNames.McpQueueWrite,
  CapabilityNames.McpServingRead,
  CapabilityNames.McpServingWrite,
] as const;

async function activityQuery(args: Record<string, unknown>, _ctx: ToolCtx): Promise<ToolResult> {
  // Activity reads flow through the event-log read scope gate enforced by core
  // HTTP surface; the MCP tool proxies with pagination + size limits.
  const limitRaw = Number(args.limit ?? 50);
  const limit = Math.min(Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 50), 200);
  const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
  const payload: Record<string, unknown> = { limit };
  if (cursor) payload["afterEventId"] = cursor;
  const result = (await invokeCore(CapabilityNames.McpActivityRead, "query", payload)) as
    | { events?: Array<Record<string, unknown>> }
    | undefined;
  const events = result?.events ?? [];
  const nextCursor =
    events.length === limit ? String(events[events.length - 1]?.["eventId"] ?? "") : null;
  return {
    content: [
      { type: "text", text: JSON.stringify({ events, nextCursor }) },
    ],
  };
}

async function operationStatusQuery(_args: Record<string, unknown>, _ctx: ToolCtx): Promise<ToolResult> {
  const result = (await invokeCore(CapabilityNames.McpOperationRead, "status", {})) as unknown;
  return { content: [{ type: "text", text: JSON.stringify(result ?? { operations: [] }) }] };
}

async function configInspect(_args: Record<string, unknown>, _ctx: ToolCtx): Promise<ToolResult> {
  const result = (await invokeCore(CapabilityNames.McpConfigRead, "inspect", {})) as unknown;
  return { content: [{ type: "text", text: JSON.stringify(result ?? {}) }] };
}

/* Core invocation bridge: set at mount by the runtime wrapper. The plugin
 * process reaches core capabilities strictly via the control channel using
 * names declared in `requires`. */
let coreInvoke:
  ((capability: string, operation: string, payload: Record<string, unknown>) => Promise<unknown>) | null = null;
let coreStorage: PluginContext["storage"] | null = null;

function invokeCore(capability: string, operation: string, payload: Record<string, unknown>): Promise<unknown> {
  if (!coreInvoke) throw new Error("mcp server not mounted");
  return coreInvoke(capability, operation, payload);
}

const manifest = validateManifest({
  id: "dev.tantalar.plugin.mcp",
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: ["dev.tantalar.capability.mcp.status"],
  requires: [
    CapabilityNames.AuthIntrospection,
    CapabilityNames.EventEmit,
    ...MCP_ACCESSIBLE_CAPABILITIES,
  ],
  subscriptions: [],
  entry: { command: "mcp-plugin" },
});

// ---- Audit ------------------------------------------------------------------

interface AuditFields {
  clientIdentity: string;
  toolOrResourceName: string;
  redactedArguments: Record<string, unknown>;
  outcome: string;
  correlationId: string;
  causationId?: string;
}

const SECRET_ARG_RE = /secret|password|token|apikey|api_key|authorization/i;

export function redactArguments(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (SECRET_ARG_RE.test(k)) out[k] = "[REDACTED]";
    else if (v !== null && typeof v === "object") out[k] = redactArguments(v as Record<string, unknown>);
    else out[k] = v;
  }
  return out;
}

// ---- Rate limiting per client key -------------------------------------------

class RateLimiter {
  readonly #hits = new Map<string, number[]>();
  constructor(readonly perMinute: number) {}
  allow(key: string): boolean {
    const now = Date.now();
    const arr = (this.#hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (arr.length >= this.perMinute) {
      this.#hits.set(key, arr);
      return false;
    }
    arr.push(now);
    this.#hits.set(key, arr);
    return true;
  }
}

// ---- JSON-RPC / MCP Streamable HTTP -----------------------------------------

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown>; requestId?: string | number; reason?: string };
}

const ERROR_CODES = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603, cancelled: -32800 } as const;

export function createMcpHttpHandler(deps: {
  config: McpConfig;
  audit: (fields: AuditFields) => Promise<void>;
  introspect: (key: string) => Promise<{ valid: boolean; identity: string; scopes: string[] }>;
  /** Per-process secret shared with core so `/api/v1/mcp/test` probes do not write audit noise. */
  probeToken?: string;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limiter = new RateLimiter(Number(deps.config.limits?.rateLimitPerMinute ?? 120));
  const timeoutMs = Number(deps.config.limits?.timeoutMs ?? 30_000);
  const maxResultBytes = Number(deps.config.limits?.maxResultBytes ?? 1_048_576);
  const mutationsEnabled = deps.config.mutatingToolsEnabled === true;
  const probeSecret = deps.probeToken || process.env["TANTALAR_MCP_PROBE_TOKEN"] || "";
  const isInternalProbe = (req: IncomingMessage, method: string): boolean => {
    if (!probeSecret || (method !== "initialize" && method !== "ping" && method !== "tools/list")) return false;
    const raw = req.headers["x-tantalar-mcp-probe"];
    const presented = Array.isArray(raw) ? raw[0] : raw;
    if (typeof presented !== "string") return false;
    const a = Buffer.from(presented, "utf8");
    const b = Buffer.from(probeSecret, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const inFlight = new Map<string, AbortController>();
  const requestKey = (identity: string, id: string | number) => `${identity}\0${typeof id}:${String(id)}`;

  return async (req, res) => {
    const started = async (identity: string, name: string, outcome: string, args: Record<string, unknown>, causationId?: string) => {
      await deps.audit({
        clientIdentity: identity,
        toolOrResourceName: name,
        redactedArguments: redactArguments(args),
        outcome,
        correlationId: randomUUID(),
        ...(causationId ? { causationId } : {}),
      });
    };

    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: ERROR_CODES.invalidRequest, message: "method not allowed" } }));
      return;
    }

    const chunks: Buffer[] = [];
    let requestBytes = 0;
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      requestBytes += bytes.length;
      if (requestBytes > MAX_REQUEST_BYTES) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: ERROR_CODES.invalidRequest, message: "request too large" } }));
        return;
      }
      chunks.push(bytes);
    }
    const body = Buffer.concat(chunks).toString("utf8");

    let rpc: JsonRpcRequest;
    try {
      rpc = JSON.parse(body) as JsonRpcRequest;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: ERROR_CODES.parse, message: "parse error" } }));
      return;
    }
    if (rpc === null || typeof rpc !== "object" || Array.isArray(rpc)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: ERROR_CODES.invalidRequest, message: "invalid request" } }));
      return;
    }

    const respond = (payload: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      let text = JSON.stringify(payload);
      if (Buffer.byteLength(text) > maxResultBytes) {
        text = JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: ERROR_CODES.internal, message: "result too large" } });
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": `s-${randomUUID()}`,
      });
      res.end(text);
    };

    const acceptNotification = (): void => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(202, { "mcp-session-id": `s-${randomUUID()}` });
      res.end();
    };

    const method = String(rpc.method ?? "");
    const toolName = String(rpc.params?.name ?? "");
    const rawToolArgs = rpc.params?.arguments;
    const toolArgs = rawToolArgs && typeof rawToolArgs === "object" && !Array.isArray(rawToolArgs) ? rawToolArgs : {};

    // Authentication: scoped Tantalar API keys via auth introspection only.
    const presented = String(req.headers["x-tantalar-key"] ?? "");
    const authz = presented ? await deps.introspect(presented) : { valid: false, identity: "", scopes: [] };
    if (!authz.valid) {
      // Share one audit budget across missing and invalid credentials. Never
      // persist caller-supplied names or arguments before authentication.
      if (limiter.allow("anonymous")) {
        const operation = ["initialize", "ping", "tools/list", "tools/call"].includes(method) ? method : "unknown";
        await started("anonymous", operation, "unauthorized", {});
      }
      respond({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32001, message: "unauthorized" } });
      return;
    }
    if (!limiter.allow(authz.identity)) {
      await started(authz.identity, toolName || method, "rate-limited", toolArgs);
      respond({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32002, message: "rate limit exceeded" } });
      return;
    }

    try {
      const suppressAudit = isInternalProbe(req, method);
      switch (method) {
        case "initialize":
          if (!suppressAudit) await started(authz.identity, "initialize", "ok", {});
          respond({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "dev.tantalar.plugin.mcp", version: manifest.version },
            },
          });
          return;
        case "tools/list":
          if (!suppressAudit) await started(authz.identity, "tools/list", "ok", {});
          respond({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: TOOLS
                .filter((t) => !t.mutates || mutationsEnabled)
                .map((t) => ({
                  name: t.name,
                  description: t.description,
                  inputSchema: t.inputSchema,
                  annotations: { readOnlyHint: !t.mutates, destructiveHint: false },
                })),
            },
          });
          return;
        case "ping":
          if (!suppressAudit) await started(authz.identity, "ping", "ok", {});
          respond({ jsonrpc: "2.0", id: rpc.id, result: {} });
          return;
        case "notifications/cancelled": {
          const targetId = rpc.params?.requestId;
          if (typeof targetId === "string" || typeof targetId === "number") {
            const active = inFlight.get(requestKey(authz.identity, targetId));
            active?.abort(new Error("cancelled"));
          }
          await started(authz.identity, "notifications/cancelled", "ok", {});
          acceptNotification();
          return;
        }
        case "notifications/initialized":
          acceptNotification();
          return;
        case "tools/call":
          break; // handled below
        default:
          if (rpc.id === undefined && method.startsWith("notifications/")) {
            acceptNotification();
            return;
          }
          await started(authz.identity, method || "unknown-method", "unknown-method", toolArgs);
          respond({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: ERROR_CODES.methodNotFound, message: "method not found" } });
          return;
      }

      const spec = TOOLS.find((t) => t.name === toolName);
      if (!spec) {
        await started(authz.identity, toolName, "unknown-tool", toolArgs);
        respond({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: ERROR_CODES.invalidParams, message: "unknown tool" } });
        return;
      }
      if (spec.mutates && !mutationsEnabled) {
        // Mutation gate: off by default, opt-in + scoped.
        await started(authz.identity, toolName, "mutation-disabled", toolArgs);
        respond({
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          error: { code: -32003, message: "mutating tools are disabled" },
        });
        return;
      }
      if (spec.requiredScope && !authz.scopes.includes(spec.requiredScope)) {
        await started(authz.identity, toolName, "forbidden", toolArgs);
        respond({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32001, message: "insufficient scope" } });
        return;
      }
      const paramError = validateArgs(spec.inputSchema, rawToolArgs);
      if (paramError) {
        await started(authz.identity, toolName, "invalid-params", toolArgs);
        respond({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: ERROR_CODES.invalidParams, message: paramError } });
        return;
      }
      const extraParamError = validateToolSpecificArgs(toolName, toolArgs);
      if (extraParamError) {
        await started(authz.identity, toolName, "invalid-params", toolArgs);
        respond({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: ERROR_CODES.invalidParams, message: extraParamError } });
        return;
      }
      if (!isReverseDns(toolName.replace(/\.mcp\./, ".capability."))) {
        // naming sanity only; never leaks internals
        void toolName;
      }
      const controller = new AbortController();
      const flightKey = (typeof rpc.id === "string" || typeof rpc.id === "number")
        ? requestKey(authz.identity, rpc.id)
        : null;
      if (flightKey) inFlight.set(flightKey, controller);
      const onDisconnect = (): void => {
        if (!res.writableEnded) controller.abort(new Error("cancelled"));
      };
      req.once("aborted", onDisconnect);
      res.once("close", onDisconnect);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const abortPromise = new Promise<never>((_, rej) => {
          if (controller.signal.aborted) {
            rej(new Error("cancelled"));
            return;
          }
          controller.signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true });
        });
        const timeoutPromise = new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error("timeout")), timeoutMs);
        });
        const result = await Promise.race([
          spec.handler(toolArgs, { plugin: makeToolPlugin(), scopes: authz.scopes, identity: authz.identity }),
          abortPromise,
          timeoutPromise,
        ]);
        if (controller.signal.aborted) {
          await started(authz.identity, toolName, "cancelled", toolArgs);
          respond({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: ERROR_CODES.cancelled, message: "request cancelled" } });
          return;
        }
        await started(authz.identity, toolName, result.isError ? "tool-rejected" : "ok", toolArgs);
        respond({ jsonrpc: "2.0", id: rpc.id, result });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (flightKey && inFlight.get(flightKey) === controller) inFlight.delete(flightKey);
        req.off("aborted", onDisconnect);
        res.off("close", onDisconnect);
      }
    } catch (err) {
      const errMsg = (err as Error).message;
      const msg = errMsg === "timeout" ? "timeout" : errMsg === "cancelled" ? "cancelled" : "tool-error";
      await started(authz.identity, toolName, msg, toolArgs);
      // Stable error mapping: internal details are never leaked (§7).
      respond({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: {
          code: msg === "cancelled" ? ERROR_CODES.cancelled : ERROR_CODES.internal,
          message: msg === "cancelled" ? "request cancelled" : msg,
        },
      });
    }
  };
}

function makeToolPlugin(): PluginContext {
  if (!coreInvoke || !coreStorage) throw new Error("mcp server not mounted");
  return {
    pluginId: manifest.id,
    config: {},
    emit: async () => undefined,
    invoke: (cap, op, payload) => coreInvoke!(cap, op, payload),
    introspectApiKey: async () => ({ valid: true, identity: "", scopes: [] }),
    log: () => undefined,
    storage: coreStorage,
  };
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  async mount(ctx: PluginContext) {
    coreInvoke = (cap, op, payload) => ctx.invoke(cap, op, payload);
    coreStorage = ctx.storage;
    const cfg = normalizeMcpConfig(ctx.config ?? {});
    const httpCfg = cfg.http ?? {};
    const bind = String(httpCfg.bind ?? "127.0.0.1");
    const port = Number(httpCfg.port ?? 8642);
    if (httpCfg.enabled === false) {
      activeConfig = cfg;
      return;
    }
    const handler = createMcpHttpHandler({
      config: cfg,
      audit: async (fields) => {
        const { correlationId, causationId, ...payload } = fields as unknown as Record<string, unknown>;
        await ctx.emit(MCP_AUDIT_TYPE, payload as Record<string, unknown>, {
          ...(typeof correlationId === "string" ? { correlationId } : {}),
          ...(typeof causationId === "string" ? { causationId } : {}),
        });
      },
      introspect: (key) => ctx.introspectApiKey(key),
    });
    const server = createServer((req, res) => {
      // One request must never stop the process, for example when the client disconnects.
      handler(req, res).catch(() => {
        if (res.headersSent) { res.destroy(); return; }
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: ERROR_CODES.internal, message: "internal error" } }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      server.once("error", failed);
      server.listen(port, bind, () => {
        server.off("error", failed);
        resolve();
      });
    });
    httpServer = server;
    activeConfig = cfg;
    ctx.log("info", `mcp http listening on ${bind}:${port}`);
    process.once("exit", () => server.close());
  },
  unmount(ctx: PluginContext) {
    httpServer?.close();
    httpServer = null;
    activeConfig = null;
    coreInvoke = null;
    coreStorage = null;
    ctx.log("info", "mcp server unmounted");
  },
  handlers: {
    "dev.tantalar.capability.mcp.status": async () => {
      const cfg = activeConfig ?? normalizeMcpConfig(JSON.parse(process.env["TANTALAR_PLUGIN_CONFIG"] ?? "{}"));
      const http = cfg.http ?? {};
      const bind = String(http.bind ?? "127.0.0.1");
      const port = Number(http.port ?? 8642);
      const httpEnabled = http.enabled !== false;
      const transportActive = httpEnabled && httpServer?.listening === true;
      const boundAddress = httpServer?.address();
      const actualPort = boundAddress && typeof boundAddress === "object" ? boundAddress.port : port;
      return {
        server: manifest.id,
        httpEnabled,
        activeTransport: transportActive ? "Streamable HTTP" : "Disabled",
        endpoint: transportActive ? (http.clientEndpoint || `http://${bind === "::1" ? "[::1]" : bind}:${actualPort}/`) : null,
        mutatingToolsEnabled: cfg.mutatingToolsEnabled === true,
        limits: {
          timeoutMs: Number(cfg.limits?.timeoutMs ?? 30_000),
          maxResultBytes: Number(cfg.limits?.maxResultBytes ?? 1_048_576),
          rateLimitPerMinute: Number(cfg.limits?.rateLimitPerMinute ?? 120),
        },
        tools: TOOLS.map((tool) => ({
          name: tool.name,
          purpose: tool.description,
          mutates: tool.mutates,
          enabled: !tool.mutates || cfg.mutatingToolsEnabled === true,
          requiredScopes: tool.requiredScope ? [tool.requiredScope] : [],
        })),
      };
    },
  },
});

let httpServer: Server | null = null;
let activeConfig: McpConfig | null = null;

export { plugin, manifest as mcpManifest };

runPlugin(plugin);
