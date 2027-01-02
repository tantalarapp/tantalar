import type { FastifyInstance } from "fastify";
import { validateSpeedLimit, validateSpeedLimits, type ProviderSpeedLimit } from "@tantalar/contracts";
import type { ServiceContainer } from "./container.js";
import { appInUse } from "./download-route.js";

type Admin = { userId: string; username: string };

export interface DownloadSettings {
  readonly maxConcurrent: number;
  readonly minFreeBytes: number;
  readonly maxJobBytes: number;
}

export type DownloadSettingsEngineId = "usenet" | "torrent";

/**
 * The two native engines. The bounds match each engine's own configuration
 * check, so the server refuses a value before the engine sees it.
 */
export const DOWNLOAD_SETTINGS_ENGINES: Readonly<Record<DownloadSettingsEngineId, {
  readonly label: string;
  readonly pluginId: string;
  readonly maxConcurrent: { readonly min: number; readonly max: number };
}>> = {
  usenet: {
    label: "Usenet",
    pluginId: "dev.tantalar.plugin.usenet-native",
    maxConcurrent: { min: 1, max: 128 },
  },
  torrent: {
    label: "Torrents",
    pluginId: "dev.tantalar.plugin.torrent-native",
    maxConcurrent: { min: 1, max: 1000 },
  },
};

const FIELDS = ["maxConcurrent", "minFreeBytes", "maxJobBytes"] as const;

class SettingsInputError extends Error {}

/** Strict check: a JSON number that is a safe integer in range. No coercion, no rounding. */
function readSettings(value: unknown, engine: DownloadSettingsEngineId, what: string): DownloadSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SettingsInputError(`${what} must be an object`);
  const record = value as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (extra.length > 0) throw new SettingsInputError(`${what} has an unknown field: ${extra[0]!.slice(0, 40)}`);
  const bounds = DOWNLOAD_SETTINGS_ENGINES[engine].maxConcurrent;
  const integer = (field: (typeof FIELDS)[number], min: number, max: number): number => {
    const raw = record[field];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw)) throw new SettingsInputError(`${what}.${field} must be a whole number`);
    if (raw < min || raw > max) throw new SettingsInputError(`${what}.${field} must be from ${min} to ${max}`);
    return raw;
  };
  return {
    maxConcurrent: integer("maxConcurrent", bounds.min, bounds.max),
    minFreeBytes: integer("minFreeBytes", 0, Number.MAX_SAFE_INTEGER),
    maxJobBytes: integer("maxJobBytes", 0, Number.MAX_SAFE_INTEGER),
  };
}

const same = (a: DownloadSettings, b: DownloadSettings) => FIELDS.every((field) => a[field] === b[field]);

interface Deps {
  readonly container: ServiceContainer;
  requireAdmin(request: any, reply: any): Promise<Admin | null>;
  audit(actor: Admin, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): Promise<void>;
}

const isEngine = (value: string): value is DownloadSettingsEngineId => value === "usenet" || value === "torrent";

/**
 * Admin-only download limits for the native Usenet and torrent engines. Each
 * engine loads and saves on its own, so one stopped engine does not hide the
 * other. Errors never repeat engine text, which can hold paths.
 */
export function registerDownloadSettingsRoutes(app: FastifyInstance, deps: Deps): void {
  const provider = (engine: DownloadSettingsEngineId) => {
    const definition = DOWNLOAD_SETTINGS_ENGINES[engine];
    try {
      return deps.container.resolveProvider("dev.tantalar.capability.download-client", definition.pluginId);
    } catch {
      return null;
    }
  };

  const describe = (engine: DownloadSettingsEngineId) => {
    const definition = DOWNLOAD_SETTINGS_ENGINES[engine];
    return { engine, label: definition.label, limits: { maxConcurrent: definition.maxConcurrent } };
  };

  const load = async (engine: DownloadSettingsEngineId) => {
    const label = DOWNLOAD_SETTINGS_ENGINES[engine].label;
    const client = provider(engine);
    if (!client) {
      const app = await appInUse(deps.container, engine === "usenet" ? "nzb" : "torrent");
      return { ...describe(engine), status: "unavailable" as const, error: app ? `New downloads go to ${app.name}. Set their limits there.` : `The ${label} engine is not running.` };
    }
    let raw: unknown;
    try {
      raw = await client.invoke("download-settings", {});
    } catch {
      return { ...describe(engine), status: "unavailable" as const, error: `The ${label} engine did not return its settings.` };
    }
    try {
      return { ...describe(engine), status: "ready" as const, settings: readSettings(raw, engine, "settings") };
    } catch {
      return { ...describe(engine), status: "unavailable" as const, error: `The ${label} engine returned settings that Tantalar cannot read.` };
    }
  };

  app.get("/api/v1/downloads/settings", async (request: any, reply: any) => {
    reply.header("cache-control", "no-store");
    if (!(await deps.requireAdmin(request, reply))) return;
    const engines = await Promise.all((Object.keys(DOWNLOAD_SETTINGS_ENGINES) as DownloadSettingsEngineId[]).map(load));
    return { engines };
  });

  app.put("/api/v1/downloads/settings/:engine", async (request: any, reply: any) => {
    reply.header("cache-control", "no-store");
    const admin = await deps.requireAdmin(request, reply);
    if (!admin) return;
    const engine = String(request.params?.engine ?? "");
    if (!isEngine(engine)) return reply.code(404).send({ error: "Unknown download engine." });
    const label = DOWNLOAD_SETTINGS_ENGINES[engine].label;
    const body = (request.body ?? {}) as Record<string, unknown>;
    let next: DownloadSettings;
    let expected: DownloadSettings;
    try {
      const extra = Object.keys(body).filter((key) => key !== "settings" && key !== "expected");
      if (extra.length > 0) throw new SettingsInputError(`unknown field: ${extra[0]!.slice(0, 40)}`);
      next = readSettings(body.settings, engine, "settings");
      // The form sends the values it loaded. A change made elsewhere since then is not overwritten.
      expected = readSettings(body.expected, engine, "expected");
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }

    const loaded = await load(engine);
    if (loaded.status !== "ready") return reply.code(503).send({ error: loaded.error });
    const stale = (current: DownloadSettings) => reply.code(409).send({
      error: `The ${label} settings changed after this page loaded them.`,
      code: "stale",
      current,
    });
    if (!same(loaded.settings, expected)) return stale(loaded.settings);
    if (same(loaded.settings, next)) return { ...describe(engine), status: "ready", settings: loaded.settings, changed: false };

    const client = provider(engine);
    if (!client) return reply.code(503).send({ error: `The ${label} engine is not running.` });
    let raw: unknown;
    try {
      raw = await client.invoke("set-download-settings", { ...next, expected });
    } catch {
      return reply.code(502).send({ error: `The ${label} engine did not save the settings.` });
    }
    let saved: DownloadSettings;
    try {
      // Only the engine can compare atomically with a simultaneous write.
      if (raw && typeof raw === "object" && "stale" in raw && raw.stale === true && "current" in raw) {
        return stale(readSettings(raw.current, engine, "current"));
      }
      saved = readSettings(raw, engine, "settings");
    } catch {
      await deps.audit(admin, "downloads.settings.updated", "plugin", DOWNLOAD_SETTINGS_ENGINES[engine].pluginId, {
        engine, before: loaded.settings, requested: next, result: "unreadable",
      });
      return reply.code(502).send({ error: `The ${label} engine returned settings that Tantalar cannot read. Reload to see the current values.` });
    }
    await deps.audit(admin, "downloads.settings.updated", "plugin", DOWNLOAD_SETTINGS_ENGINES[engine].pluginId, {
      engine,
      before: loaded.settings,
      after: saved,
    });
    if (!same(saved, next)) {
      return reply.code(502).send({
        error: `The ${label} engine saved different values from the ones you entered. Review the current values.`,
        code: "mismatch",
        current: saved,
      });
    }
    return { ...describe(engine), status: "ready", settings: saved, changed: true };
  });

  /** Null: the engine does not run, or its answer cannot be read. */
  const speedLimits = async (engine: DownloadSettingsEngineId, operation: string, payload: Record<string, unknown>): Promise<readonly ProviderSpeedLimit[] | null> => {
    try {
      const answer = await provider(engine)?.invoke(operation, payload) as { providers?: unknown } | undefined;
      return validateSpeedLimits(answer?.providers);
    } catch {
      return null;
    }
  };

  // One limit for each Usenet server, and one for all torrent peers together. An engine that
  // does not answer is left out. Its settings above already say that it is unavailable.
  app.get("/api/v1/downloads/speed-limits", async (request: any, reply: any) => {
    reply.header("cache-control", "no-store");
    if (!(await deps.requireAdmin(request, reply))) return;
    const engines = Object.keys(DOWNLOAD_SETTINGS_ENGINES) as DownloadSettingsEngineId[];
    const limits = await Promise.all(engines.map(async (engine) =>
      ((await speedLimits(engine, "speed-limits", {})) ?? []).map((limit) => ({ engine, ...limit }))));
    return { providers: limits.flat() };
  });

  app.put("/api/v1/downloads/speed-limits/:engine", async (request: any, reply: any) => {
    reply.header("cache-control", "no-store");
    const admin = await deps.requireAdmin(request, reply);
    if (!admin) return;
    const engine = String(request.params?.engine ?? "");
    if (!isEngine(engine)) return reply.code(404).send({ error: "Unknown download engine." });
    const label = DOWNLOAD_SETTINGS_ENGINES[engine].label;
    const { id, ...body } = (request.body ?? {}) as Record<string, unknown>;
    let bytesPerSecond: number;
    try {
      const extra = Object.keys(body).filter((key) => key !== "bytesPerSecond");
      if (extra.length > 0) throw new SettingsInputError(`unknown field: ${extra[0]!.slice(0, 40)}`);
      bytesPerSecond = validateSpeedLimit(body.bytesPerSecond);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
    const current = await speedLimits(engine, "speed-limits", {});
    if (!current) return reply.code(503).send({ error: `The ${label} engine did not return its speed limits.` });
    const before = current.find((limit) => limit.id === id);
    if (!before) return reply.code(404).send({ error: "This provider is not set up any more. Reload the page." });
    const saved = (await speedLimits(engine, "set-speed-limit", { id, bytesPerSecond }))?.find((limit) => limit.id === id);
    if (saved?.bytesPerSecond !== bytesPerSecond) return reply.code(502).send({ error: `The ${label} engine did not save the speed limit.` });
    await deps.audit(admin, "downloads.speed_limit.updated", "plugin", DOWNLOAD_SETTINGS_ENGINES[engine].pluginId, {
      engine, provider: { id: saved.id, name: saved.name }, before: before.bytesPerSecond, after: saved.bytesPerSecond,
    });
    return { engine, ...saved };
  });
}
