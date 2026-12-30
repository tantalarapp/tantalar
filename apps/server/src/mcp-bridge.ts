/**
 * Core capability bridge for the dedicated MCP server plugin (ADR-0018).
 *
 * Defense-in-depth: every capability registered here independently verifies:
 *  1. `requesterPluginId === "dev.tantalar.plugin.mcp"` (injected by Supervisor),
 *  2. an active, unrevoked, unexpired API key matching `actorKeyId` with the
 *     exact required scope, and
 *  3. for mutating capabilities, `mutatingToolsEnabled === true` in the active
 *     MCP configuration.
 *
 * Operations delegate in-process to the canonical Fastify REST routes via
 * `invokeServerAsApiKey` so validation, locking, policy checks, and audit_log
 * writes remain single-source-of-truth without exposing raw API keys, host
 * filesystem paths, or playback stream URLs.
 */
import type { FastifyInstance, InjectOptions } from "fastify";
import { CapabilityNames, type ApiKeyScope } from "@tantalar/contracts";
import type { AuthService, ApiKeyRecord } from "./auth.js";
import type { ServiceContainer } from "./container.js";
import { invokeServerAsApiKey } from "./internal-api-key.js";

const MCP_PLUGIN_ID = "dev.tantalar.plugin.mcp";

export interface McpBridgeDeps {
  readonly container: ServiceContainer;
  readonly auth: AuthService;
  readonly getApp: () => FastifyInstance | null;
  readonly isMutatingEnabled: () => boolean;
}

export interface McpBridgeResult {
  readonly ok: boolean;
  readonly status: number;
  readonly data?: unknown;
  readonly error?: string;
}

function asString(value: unknown, maxLen = 300): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined;
}

function asBoundedInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function asKind(value: unknown): "movie" | "series" | undefined {
  return value === "movie" || value === "series" ? value : undefined;
}

function encodeSegment(value: unknown, name: string): string {
  const raw = asString(value, 300);
  if (!raw || raw.includes("/") || raw.includes("\\") || raw.includes("..")) {
    throw new Error(`invalid ${name}`);
  }
  return encodeURIComponent(raw);
}

function stripKeysDeep(value: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => stripKeysDeep(item, keys));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (keys.has(k)) continue;
      out[k] = stripKeysDeep(v, keys);
    }
    return out;
  }
  return value;
}

const SENSITIVE_PATH_AND_MEDIA_KEYS = new Set([
  "rootPath",
  "importHandoffPath",
  "streamUrl",
  "hlsUrl",
  "artworkUrl",
  "backdropUrl",
  "posterUrl",
]);

function parseBody(raw: string): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function registerMcpBridge(deps: McpBridgeDeps): void {
  const authorize = async (
    payload: Record<string, unknown>,
    scope: ApiKeyScope,
    mutates: boolean,
  ): Promise<{ app: FastifyInstance; key: ApiKeyRecord }> => {
    if (payload.requesterPluginId !== MCP_PLUGIN_ID) {
      throw new Error("MCP capability access denied");
    }
    if (mutates && !deps.isMutatingEnabled()) {
      throw new Error("mutating tools are disabled");
    }
    const actorKeyId = asString(payload.actorKeyId, 128);
    if (!actorKeyId) throw new Error("unauthorized");
    const key = await deps.auth.getApiKeyById(actorKeyId, scope);
    if (!key) throw new Error("insufficient scope");
    const app = deps.getApp();
    if (!app) throw new Error("server is not listening");
    return { app, key };
  };

  const dispatch = async (
    app: FastifyInstance,
    key: ApiKeyRecord,
    options: InjectOptions,
    extraStripKeys?: ReadonlySet<string>,
  ): Promise<McpBridgeResult> => {
    const res = await invokeServerAsApiKey(app, key, options);
    const body = parseBody(res.body);
    if (res.statusCode >= 400) {
      const message =
        body && typeof body === "object" && typeof (body as Record<string, unknown>).error === "string"
          ? String((body as Record<string, unknown>).error)
          : "request rejected";
      return { ok: false, status: res.statusCode, error: message };
    }
    const keysToStrip = extraStripKeys
      ? new Set([...SENSITIVE_PATH_AND_MEDIA_KEYS, ...extraStripKeys])
      : SENSITIVE_PATH_AND_MEDIA_KEYS;
    return {
      ok: true,
      status: res.statusCode,
      data: stripKeysDeep(body, keysToStrip),
    };
  };

  // ---- Library read ---------------------------------------------------------
  deps.container.register({
    pluginId: "core",
    capability: CapabilityNames.McpLibraryRead,
    invoke: async (operation, payload) => {
      const { app, key } = await authorize(payload, "library.read", false);
      if (operation === "list") {
        const [libs, scans] = await Promise.all([
          dispatch(app, key, { method: "GET", url: "/api/v1/libraries" }),
          dispatch(app, key, { method: "GET", url: "/api/v1/libraries/scans" }),
        ]);
        if (!libs.ok) return libs;
        return {
          ok: true,
          status: 200,
          data: {
            libraries: (libs.data as { libraries?: unknown[] } | undefined)?.libraries ?? [],
            scans: scans.ok ? ((scans.data as { scans?: unknown[] } | undefined)?.scans ?? []) : [],
          },
        };
      }
      if (operation === "browse") {
        const params = new URLSearchParams();
        params.set("page", String(asBoundedInt(payload.page, 1, 10_000, 1)));
        params.set("pageSize", String(asBoundedInt(payload.pageSize, 1, 100, 25)));
        const query = asString(payload.query, 200);
        if (query) params.set("search", query);
        const libraryId = asString(payload.libraryId, 200);
        if (libraryId) params.set("libraryId", libraryId);
        if (payload.match === "matched" || payload.match === "unmatched") params.set("match", payload.match);
        const quality = asString(payload.quality, 40);
        if (quality) params.set("quality", quality);
        return dispatch(app, key, { method: "GET", url: `/api/v1/catalog/page?${params.toString()}` }, new Set(["path"]));
      }
      throw new Error("unknown MCP library read operation");
    },
  });

  // ---- Library write --------------------------------------------------------
  deps.container.register({
    pluginId: "core",
    capability: CapabilityNames.McpLibraryWrite,
    invoke: async (operation, payload) => {
      const { app, key } = await authorize(payload, "library.write", true);
      if (operation === "scan") {
        const libraryId = encodeSegment(payload.libraryId, "libraryId");
        // Never forward removeMissingTitles from MCP.
        return dispatch(app, key, {
          method: "POST",
          url: `/api/v1/libraries/${libraryId}/scan`,
          payload: {},
        });
      }
      throw new Error("unknown MCP library write operation");
    },
  });

  // ---- Acquisition read -----------------------------------------------------
  deps.container.register({
    pluginId: "core",
    capability: CapabilityNames.McpAcquisitionRead,
    invoke: async (operation, payload) => {
      const { app, key } = await authorize(payload, "acquisition.read", false);
      if (operation === "search") {
        const query = asString(payload.query, 200);
        if (!query) throw new Error("query is required");
        const params = new URLSearchParams({ query });
        const kind = asKind(payload.kind);
        if (kind) params.set("kind", kind);
        return dispatch(app, key, { method: "GET", url: `/api/v1/acquisition/search?${params.toString()}` });
      }
      if (operation === "discover") {
        return dispatch(app, key, { method: "GET", url: "/api/v1/acquisition/discover" });
      }
      if (operation === "destinations") {
        const kind = asKind(payload.kind);
        if (!kind) throw new Error("kind must be movie or series");
        return dispatch(app, key, { method: "GET", url: `/api/v1/acquisition/destinations?kind=${kind}` });
      }
      if (operation === "managed-list") {
        const params = new URLSearchParams({
          explorer: "1",
          page: String(asBoundedInt(payload.page, 1, 10_000, 1)),
          pageSize: String(asBoundedInt(payload.pageSize, 1, 100, 25)),
        });
        const query = asString(payload.query, 200);
        if (query) params.set("q", query);
        const kind = asKind(payload.kind);
        if (kind) params.set("kind", kind);
        const state = asString(payload.state, 40);
        if (state) params.set("acquisitionState", state);
        return dispatch(app, key, { method: "GET", url: `/api/v1/acquisition/managed?${params.toString()}` });
      }
      if (operation === "managed-get") {
        const kind = asKind(payload.kind);
        if (!kind) throw new Error("kind must be movie or series");
        const id = encodeSegment(payload.id, "id");
        return dispatch(app, key, { method: "GET", url: `/api/v1/acquisition/managed/${kind}/${id}` }, new Set(["path"]));
      }
      if (operation === "wanted-list") {
        const params = new URLSearchParams({
          page: String(asBoundedInt(payload.page, 1, 10_000, 1)),
          pageSize: String(asBoundedInt(payload.pageSize, 1, 100, 25)),
        });
        const query = asString(payload.query, 200);
        if (query) params.set("q", query);
        const kind = asKind(payload.kind);
        if (kind) params.set("kind", kind);
        const state = asString(payload.state, 40);
        if (state) params.set("state", state);
        return dispatch(app, key, { method: "GET", url: `/api/v1/acquisition/wanted?${params.toString()}` });
      }
      if (operation === "releases-search") {
        const kind = asKind(payload.kind);
        if (!kind) throw new Error("kind must be movie or series");
        const id = encodeSegment(payload.id, "id");
        const params = new URLSearchParams();
        const episodeKey = asString(payload.episodeKey, 40);
        if (episodeKey) params.set("episodeKey", episodeKey);
        const query = asString(payload.query, 200);
        if (query) params.set("query", query);
        const versionId = asString(payload.versionId, 120);
        if (versionId) params.set("versionId", versionId);
        const qs = params.toString();
        return dispatch(app, key, { method: "GET", url: `/api/v1/acquisition/managed/${kind}/${id}/releases${qs ? `?${qs}` : ""}` });
      }
      throw new Error("unknown MCP acquisition read operation");
    },
  });

  // ---- Acquisition write ----------------------------------------------------
  deps.container.register({
    pluginId: "core",
    capability: CapabilityNames.McpAcquisitionWrite,
    invoke: async (operation, payload) => {
      const { app, key } = await authorize(payload, "acquisition.write", true);
      if (operation === "managed-add") {
        const kind = asKind(payload.kind);
        const externalId = asString(payload.externalId, 200);
        const provider = asString(payload.provider, 80);
        const title = asString(payload.title, 300);
        if (!kind || !externalId || !provider || !title) {
          throw new Error("kind, externalId, provider, and title are required");
        }
        const body: Record<string, unknown> = { kind, externalId, provider, title };
        if (typeof payload.year === "number" && Number.isInteger(payload.year)) body.year = payload.year;
        if (typeof payload.monitored === "boolean") body.monitored = payload.monitored;
        const destinationLibraryId = asString(payload.destinationLibraryId, 200);
        if (destinationLibraryId) body.destinationLibraryId = destinationLibraryId;
        if (payload.qualityProfile === "any" || payload.qualityProfile === "hd" || payload.qualityProfile === "uhd") {
          body.qualityProfile = payload.qualityProfile;
        }
        if (payload.minimumAvailability === "announced" || payload.minimumAvailability === "in-cinemas" || payload.minimumAvailability === "released") {
          body.minimumAvailability = payload.minimumAvailability;
        }
        if (payload.monitorMode === "all" || payload.monitorMode === "future" || payload.monitorMode === "missing" || payload.monitorMode === "none") {
          body.monitorMode = payload.monitorMode;
        }
        if (Array.isArray(payload.languages)) {
          body.languages = payload.languages.filter((lang): lang is string => typeof lang === "string").slice(0, 10);
        }
        return dispatch(app, key, { method: "POST", url: "/api/v1/acquisition/managed", payload: body });
      }
      if (operation === "managed-update") {
        const kind = asKind(payload.kind);
        if (!kind) throw new Error("kind must be movie or series");
        const id = encodeSegment(payload.id, "id");
        const body: Record<string, unknown> = {};
        if (typeof payload.monitored === "boolean") body.monitored = payload.monitored;
        const destinationLibraryId = asString(payload.destinationLibraryId, 200);
        if (destinationLibraryId) body.destinationLibraryId = destinationLibraryId;
        if (payload.qualityProfile === "any" || payload.qualityProfile === "hd" || payload.qualityProfile === "uhd") {
          body.qualityProfile = payload.qualityProfile;
        }
        if (payload.minimumAvailability === "announced" || payload.minimumAvailability === "in-cinemas" || payload.minimumAvailability === "released") {
          body.minimumAvailability = payload.minimumAvailability;
        }
        if (payload.monitorMode === "all" || payload.monitorMode === "future" || payload.monitorMode === "missing" || payload.monitorMode === "none") {
          body.monitorMode = payload.monitorMode;
        }
        if (Array.isArray(payload.languages)) {
          body.languages = payload.languages.filter((lang): lang is string => typeof lang === "string").slice(0, 10);
        }
        if (Object.keys(body).length === 0) throw new Error("at least one updatable field is required");
        return dispatch(app, key, { method: "PATCH", url: `/api/v1/acquisition/managed/${kind}/${id}`, payload: body });
      }
      if (operation === "releases-auto-search") {
        const kind = asKind(payload.kind);
        if (!kind) throw new Error("kind must be movie or series");
        const id = encodeSegment(payload.id, "id");
        const body: Record<string, unknown> = {};
        const episodeKey = asString(payload.episodeKey, 40);
        if (episodeKey) body.episodeKey = episodeKey;
        const versionId = asString(payload.versionId, 120);
        if (versionId) body.versionId = versionId;
        return dispatch(app, key, { method: "POST", url: `/api/v1/acquisition/managed/${kind}/${id}/auto-search`, payload: body });
      }
      if (operation === "releases-grab") {
        const kind = asKind(payload.kind);
        if (!kind) throw new Error("kind must be movie or series");
        const id = encodeSegment(payload.id, "id");
        const releaseId = asString(payload.releaseId, 200);
        if (!releaseId) throw new Error("releaseId is required");
        const body: Record<string, unknown> = { releaseId };
        const episodeKey = asString(payload.episodeKey, 40);
        if (episodeKey) body.episodeKey = episodeKey;
        const query = asString(payload.query, 200);
        if (query) body.query = query;
        const versionId = asString(payload.versionId, 120);
        if (versionId) body.versionId = versionId;
        // Policy overrides are intentionally not exposed through MCP.
        return dispatch(app, key, { method: "POST", url: `/api/v1/acquisition/managed/${kind}/${id}/grab`, payload: body });
      }
      throw new Error("unknown MCP acquisition write operation");
    },
  });

  // ---- Queue read -----------------------------------------------------------
  deps.container.register({
    pluginId: "core",
    capability: CapabilityNames.McpQueueRead,
    invoke: async (operation, payload) => {
      const { app, key } = await authorize(payload, "queue.read", false);
      if (operation === "list") {
        const params = new URLSearchParams({
          page: String(asBoundedInt(payload.page, 1, 10_000, 1)),
          pageSize: String(asBoundedInt(payload.pageSize, 1, 100, 25)),
        });
        if (payload.includeHistory === true) params.set("includeHistory", "1");
        return dispatch(app, key, { method: "GET", url: `/api/v1/queue?${params.toString()}` });
      }
      throw new Error("unknown MCP queue read operation");
    },
  });

  // ---- Queue write ----------------------------------------------------------
  deps.container.register({
    pluginId: "core",
    capability: CapabilityNames.McpQueueWrite,
    invoke: async (operation, payload) => {
      const { app, key } = await authorize(payload, "queue.write", true);
      if (operation === "action") {
        const jobId = encodeSegment(payload.jobId, "jobId");
        const action = payload.action;
        if (action !== "pause" && action !== "resume" && action !== "retry" && action !== "prioritize" && action !== "remove") {
          throw new Error("unsupported queue action");
        }
        const body: Record<string, unknown> = { action };
        if (action === "prioritize") {
          if (typeof payload.priority !== "number" || !Number.isInteger(payload.priority)) {
            throw new Error("priority must be an integer");
          }
          body.priority = payload.priority;
        }
        if (action === "remove") {
          // V1 forbids direct file deletion through MCP.
          body.deleteDataFiles = false;
          if (payload.blockRelease === true) body.blockRelease = true;
        }
        const expectedState = asString(payload.expectedState, 40);
        if (expectedState) body.expectedState = expectedState;
        return dispatch(app, key, { method: "POST", url: `/api/v1/queue/${jobId}/actions`, payload: body });
      }
      throw new Error("unknown MCP queue write operation");
    },
  });

  // ---- Serving read (no stream URLs) ----------------------------------------
  deps.container.register({
    pluginId: "core",
    capability: CapabilityNames.McpServingRead,
    invoke: async (operation, payload) => {
      const { app, key } = await authorize(payload, "serving.read", false);
      const viewerId = asString(payload.viewerId, 128);
      if (!viewerId) throw new Error("viewerId is required");
      if (operation === "history") {
        const params = new URLSearchParams({ viewerId });
        return dispatch(app, key, { method: "GET", url: `/api/v1/history?${params.toString()}` });
      }
      if (operation === "upcoming") {
        const params = new URLSearchParams({ viewerId });
        const from = asString(payload.from, 20);
        if (from) params.set("from", from);
        return dispatch(app, key, { method: "GET", url: `/api/v1/upcoming?${params.toString()}` });
      }
      if (operation === "resume-get") {
        const fileId = encodeSegment(payload.fileId, "fileId");
        const params = new URLSearchParams({ viewerId });
        return dispatch(app, key, { method: "GET", url: `/api/v1/library/${fileId}/resume?${params.toString()}` });
      }
      throw new Error("unknown MCP serving read operation");
    },
  });

  // ---- Serving write (watch state & resume only) ----------------------------
  deps.container.register({
    pluginId: "core",
    capability: CapabilityNames.McpServingWrite,
    invoke: async (operation, payload) => {
      const { app, key } = await authorize(payload, "serving.write", true);
      if (operation === "watch-state") {
        const viewerId = asString(payload.viewerId, 128);
        if (!viewerId) throw new Error("viewerId is required");
        const fileId = encodeSegment(payload.fileId, "fileId");
        const hasWatched = typeof payload.watched === "boolean";
        const hasPosition = typeof payload.positionMs === "number" && Number.isFinite(payload.positionMs) && payload.positionMs >= 0;
        if (!hasWatched && !hasPosition) {
          throw new Error("watched or positionMs is required");
        }
        const results: Record<string, unknown> = {};
        if (hasWatched) {
          const watchedRes = await dispatch(app, key, {
            method: "POST",
            url: `/api/v1/library/${fileId}/watched`,
            payload: { userId: viewerId, watched: payload.watched },
          });
          if (!watchedRes.ok) return watchedRes;
          results.watched = watchedRes.data;
        }
        if (hasPosition) {
          const resumeBody: Record<string, unknown> = {
            userId: viewerId,
            positionMs: Math.trunc(payload.positionMs as number),
          };
          if (typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs) && payload.durationMs >= 0) {
            resumeBody.durationMs = Math.trunc(payload.durationMs);
          }
          if (typeof payload.allowRewind === "boolean") resumeBody.allowRewind = payload.allowRewind;
          const resumeRes = await dispatch(app, key, {
            method: "POST",
            url: `/api/v1/library/${fileId}/resume`,
            payload: resumeBody,
          });
          if (!resumeRes.ok) return resumeRes;
          results.resume = resumeRes.data;
        }
        return { ok: true, status: 200, data: results };
      }
      throw new Error("unknown MCP serving write operation");
    },
  });
}
