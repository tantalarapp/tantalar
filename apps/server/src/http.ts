/**
 * Fastify HTTP/WS server: REST /api/v1 + WS /api/v1/events feed,
 * runtime-generated OpenAPI, health endpoints (architecture §10, §12).
 * Handlers are typed loosely against FastifyRequest to keep the route table
 * readable; runtime validation is done by the schema objects and the auth
 * helpers below.
 */
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic, { type FastifyStaticOptions } from "@fastify/static";
import websocket from "@fastify/websocket";
import { constants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@sinclair/typebox";
import { userAvatar } from "./user-avatar.js";
import { AuthService, API_KEY_PREFIX } from "./auth.js";
import { getInternalApiKey, installInternalApiKeyBridge } from "./internal-api-key.js";
import { compressAnswers } from "./compress-answers.js";
import { routeSchemas } from "./route-schemas.js";
import type { EventBus } from "./events.js";
import type { Supervisor } from "./supervisor.js";
import type { ServiceContainer } from "./container.js";
import { registerServingRoutes, type ServingDeps } from "./serving.js";
import { savedFavourites } from "./saved-favourites.js";
import { catalogSeriesFiles } from "./series-groups.js";
import { catalogImportedAt } from "./home-discovery.js";
import { registerAdminRoutes, runStorageCheck, type AdminDeps, type StorageCheck } from "./admin.js";
import { registerLibraryRoutes, type LibraryDeps } from "./library-routes.js";
import { registerIndexerRoutes } from "./indexer-routes.js";
import { getLibraryAccess, registerOpsRoutes, type OpsDeps } from "./ops-routes.js";
import type { SystemLoadMonitor } from "./system-load.js";
import { createMovieMetadataService } from "./movie-metadata.js";
import { VersionProfiles } from "./version-profiles.js";
import { registerNamingRoutes } from "./naming-routes.js";
import { registerFlowRoutes } from "./flow-routes.js";
import { FlowStore, SECURE_FLOWS_POLICY } from "./flows.js";
import type { FlowEngine } from "./flow-engine.js";
import type { FlowsPolicy } from "@tantalar/config";
import type { IndexerSettingsService } from "./indexer-settings.js";
import { OnboardingService, OnboardingError, SETUP_FLOW } from "./onboarding.js";
import { uuidv7, canOpenSetupStep, setupBlockers, setupFrontier, SETUP_STEP_NAMES, type OnboardingState, type OnboardingStepState, type SetupFlowStepId } from "@tantalar/contracts";
import { getVersionMetadata, TANTALAR_RELEASE } from "./version.js";
import type { RemoteAccess } from "./remote-access.js";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";

export interface ServerDeps {
  auth: AuthService;
  db?: Kysely<Db>;
  bus: EventBus;
  supervisor: Supervisor;
  container: ServiceContainer;
  ready: () => boolean;
  /** Truthful readiness detail (missing capabilities etc.). Optional for direct buildServer callers. */
  readiness?: () => {
    ready: boolean;
    listening: boolean;
    missingCapabilities: string[];
  };
  /** Serving surface; absent until the serving plugin is configured. */
  serving?: (invoke: (operation: string, payload: Record<string, unknown>) => Promise<unknown>) => ServingDeps;
  /** Test hook: omit the guided-onboarding routes. */
  onboardingDisabled?: boolean;
  /** Library management surface; present with a DB handle. */
  library?: LibraryDeps["service"];
  /** Background library scans (scheduler-backed). */
  libraryScans?: LibraryDeps["scans"];
  /** Admin retry of automatic matching for unmatched catalog files. */
  catalogRematch?: LibraryDeps["rematch"];
  /** Indexer add/test/enable surface; present with a DB handle. */
  indexerSettings?: IndexerSettingsService;
  /** Operations surface deps; present with a DB handle. */
  ops?: OpsDeps;
  /** Visual Flows host policy from the `flows` config section; secure defaults when absent. */
  flowsPolicy?: FlowsPolicy;
  /** Visual Flows engine; the dry-run route answers 503 without it. */
  flowEngine?: FlowEngine;
  /**
   * Database storage check. Called only by an administrator's explicit check
   * and by the setup Review step, never by diagnostics polling. The result
   * holds no paths, secrets or raw errors.
   */
  storageCheck?: StorageCheck;
  /** Private remote access gate. Control refuses every registered proxy before any other handler. */
  remote?: RemoteAccess;
  /** Host system load monitor for diagnostics, player status and live alerts. */
  systemLoad?: Pick<SystemLoadMonitor, "snapshot" | "publicStatus">;
}

/** Fixed text: the setup draft never stores the storage check's own words. */
const STORAGE_BLOCKS_SETUP = "Database storage needs attention. Follow the steps under Database, then check again.";

interface AuthContext {
  kind: "session" | "apiKey";
  scopes: string[];
  userId?: string;
  role?: string;
  /** Set only for a session from the browser cookie: the key that AuthService.sessionByKey checks. */
  browserSession?: string;
}

const LoginBody = Type.Object({
  username: Type.String(),
  password: Type.String(),
  rememberMe: Type.Optional(Type.Boolean()),
});
const ChangeUsernameBody = Type.Object({
  currentUsername: Type.String(),
  newUsername: Type.String({ minLength: 1, maxLength: 64 }),
});
const ChangePasswordBody = Type.Object({
  currentPassword: Type.String({ minLength: 1 }),
  newPassword: Type.String({ minLength: 8, maxLength: 128 }),
}, { additionalProperties: false });
const StepActionBody = Type.Object({ action: Type.Union([Type.Literal("complete"), Type.Literal("skip")]) });
const SetupPreferencesBody = Type.Object({
  currentStep: Type.Optional(Type.Union(SETUP_FLOW.map(id => Type.Literal(id)))),
  mediaEnabled: Type.Optional(Type.Boolean()),
  acquisitionMode: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("usenet"), Type.Literal("torrent")])),
}, { additionalProperties: false });

function isSecureRequest(request: any): boolean {
  if (request.protocol === "https" || request.raw?.socket?.encrypted === true) return true;
  const xfp = request.headers?.["x-forwarded-proto"];
  const proto = Array.isArray(xfp) ? xfp[0] : xfp;
  if (typeof proto === "string" && proto.split(",")[0]?.trim().toLowerCase() === "https") return true;
  const forwarded = request.headers?.["forwarded"];
  const fwd = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof fwd === "string" && /(?:^|[;,\s])proto=https(?=$|[;,\s])/i.test(fwd)) return true;
  return false;
}

function bearerToken(header: unknown): string | undefined {
  if (typeof header !== "string") return undefined;
  const m = /^Bearer (.+)$/.exec(header);
  return m ? m[1] : undefined;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const app: FastifyInstance = Fastify({ logger: false, schemaController: { compilersFactory: { buildValidator: routeSchemas() } } });
  // First hook on the root instance: it runs before static files, bootstrap,
  // onboarding, authentication, every route module and WebSocket upgrades.
  deps.remote?.install(app, "control");
  installInternalApiKeyBridge(app, new Set(deps.remote?.policy.proxies.map((proxy) => proxy.address) ?? []));
  compressAnswers(app);
  const version = getVersionMetadata();
  const movieMetadata = createMovieMetadataService(deps.container, deps.db, deps.ops?.probeDetail, deps.ops?.importedSource);
  await app.register(cookie);
  await app.register(websocket);

  // Route scope requirements: API keys must hold the required scope (enforced
  // in verifyApiKey); sessions satisfy any scope, also those of a viewer
  // (ADR-0011: mutations authenticated under scope lists).
  // A route with data that a viewer must not see also checks the role.
  const authenticate = async (
    request: any,
    requiredScope?: string,
  ): Promise<AuthContext | "forbidden" | null> => {
    if (!request.cookies?.["tantalar_session"]) {
      const internalKey = getInternalApiKey(request);
      if (internalKey) {
        if (requiredScope && !internalKey.scopes.includes(requiredScope)) return "forbidden";
        return { kind: "apiKey", scopes: internalKey.scopes, userId: internalKey.id };
      }
    }
    const token = bearerToken(request.headers?.authorization);
    if (token && token.startsWith(API_KEY_PREFIX)) {
      const key = await deps.auth.verifyApiKey(token);
      if (!key) return null;
      // Valid key but missing the route's required scope → explicit 403.
      if (requiredScope && !key.scopes.includes(requiredScope)) return "forbidden";
      return { kind: "apiKey", scopes: key.scopes, userId: key.id };
    }
    const sessionToken: string | undefined = token ?? request.cookies?.["tantalar_session"];
    if (!sessionToken) return null;
    const session = await deps.auth.getSession(sessionToken);
    if (!session) return null;
    return {
      kind: "session", scopes: [], userId: session.userId, role: session.role,
      ...(token ? {} : { browserSession: AuthService.sessionKey(sessionToken) }),
    };
  };

  // Standard auth guard: null → 401, "forbidden" (scope mismatch) → 403.
  const requireAuth = async (
    reply: any,
    request: any,
    requiredScope?: string,
  ): Promise<AuthContext | null> => {
    const auth = await authenticate(request, requiredScope);
    if (auth === "forbidden") {
      await reply.code(403).send({ error: "insufficient scope" });
      return null;
    }
    if (!auth) await reply.code(401).send({ error: "unauthorized" });
    return auth;
  };

  // Server-wide data: an administrator session, or an API key with the scope.
  const requireAdminOrScope = async (reply: any, request: any, requiredScope: string): Promise<AuthContext | null> => {
    const auth = await requireAuth(reply, request, requiredScope);
    if (auth?.kind === "session" && auth.role !== "admin") {
      await reply.code(403).send({ error: "administrator required" });
      return null;
    }
    return auth;
  };

  // Cookie-authenticated mutations require CSRF double-submit (ADR-0011).
  const csrfOk = (request: any): boolean => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return true;
    if (request.headers?.authorization) return true;
    const headerToken = request.headers?.["x-csrf-token"];
    const header = Array.isArray(headerToken) ? String(headerToken[0]) : typeof headerToken === "string" ? headerToken : undefined;
    return AuthService.verifyCsrf(request.cookies?.["tantalar_csrf"], header);
  };

  app.setErrorHandler((err: any, _req: any, reply: any) => {
    const code = typeof err?.statusCode === "number" ? err.statusCode : 500;
    reply.code(code).send({ error: err.message });
  });

  app.get("/healthz", async () => ({ ok: true, version }));
  app.get("/api/v1/system/load", async (request: any, reply: any) => {
    const auth = await requireAuth(reply, request);
    if (!auth) return;
    if (auth.kind === "apiKey" && !auth.scopes.includes("operations.read") && !auth.scopes.includes("serving.read")) {
      return reply.code(403).send({ error: "insufficient scope" });
    }
    return deps.systemLoad?.publicStatus() ?? {
      level: "normal",
      overloaded: false,
      reasons: [],
      summary: "System load is normal.",
      updatedAt: new Date().toISOString(),
    };
  });
  app.get("/readyz", async (_req: any, reply: any) => {
    if (deps.ready()) return { ok: true, version };
    const detail = deps.readiness?.();
    return reply.code(503).send({
      ok: false,
      version,
      listening: detail?.listening ?? null,
      missingCapabilities: detail?.missingCapabilities ?? [],
    });
  });
  app.get("/api/v1/version", async () => version);

  // Secure one-time bootstrap: when no user exists yet,
  // exactly one administrator may be created without a session. The check
  // and insert share a database transaction (AuthService.createInitialAdmin),
  // so concurrent requests cannot create two bootstrap administrators. Once
  // any user exists the endpoint is permanently closed (403) — it can never
  // create a second account or overwrite an existing one.
  app.get("/api/v1/bootstrap/status", async () => ({
    required: await deps.auth.isBootstrapRequired(),
  }));

  app.post("/api/v1/bootstrap/admin", async (request: any, reply: any) => {
    if (!deps.db) return reply.code(503).send({ error: "storage unavailable" });
    const body = (request.body ?? {}) as { username?: string; password?: string };
    const result = await deps.auth.createInitialAdmin(
      String(body.username ?? ""),
      String(body.password ?? ""),
    );
    if (!result.ok) {
      return reply.code(result.reason === "closed" ? 403 : 400).send({
        error:
          result.reason === "closed"
            ? "Setup is already complete. Sign in with your administrator account."
            : "Choose a username and a password of at least 8 characters.",
      });
    }
    return { ok: true };
  });

  // ---- Guided onboarding: durable, resumable wizard ----
  if (deps.db && !deps.onboardingDisabled) {
    const onboarding = new OnboardingService(deps.db);

    app.put("/api/v1/onboarding/preferences", { schema: { body: SetupPreferencesBody } }, async (request: any, reply: any) => {
      const auth = await requireAuth(reply, request);
      if (!auth) return;
      if (auth.kind !== "session" || auth.role !== "admin") return reply.code(403).send({ error: "administrator access required" });
      if (!csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
      return onboarding.preferences(request.body);
    });

    // Reuse authenticated operations, including their validation and credential handling.
    // Only fixed summaries enter the draft; provider responses and credentials never do.
    const checkStep = async (id: string, request: any, state: OnboardingState): Promise<OnboardingStepState | undefined> => {
      if (id === "administrator" || id === "experience") return undefined;
      const call = async (url: string, method: "GET" | "POST" = "GET", payload?: object): Promise<any> => {
        const response = await app.inject({ method, url,
          headers: { cookie: request.headers.cookie ?? "", "x-csrf-token": request.headers["x-csrf-token"] ?? "" },
          ...(payload ? { payload } : {}),
        });
        if (response.statusCode >= 400) throw new Error("check failed");
        return response.json();
      };
      const fail = (detail: string): OnboardingStepState => ({ status: "failed", detail });
      try {
        if (id === "libraries") {
          // Root folders only: setup does not touch each media file.
          const { results } = await call("/api/v1/libraries/validate?scope=root");
          const enabled = results.filter((row: any) => row.library.enabled);
          if (!enabled.length) return fail("Add a library, or skip this step.");
          if (enabled.some((row: any) => !row.ok)) return fail("Tantalar cannot open a library folder. Check the folder paths.");
          const reachable = `${enabled.length} ${enabled.length === 1 ? "library folder is" : "library folders are"} reachable.`;
          // A read-only library is allowed: it still plays. Say that imports into it fail.
          const readOnly = enabled.filter((row: any) => row.access?.write !== true).length;
          if (!readOnly) return { status: "done", detail: reachable };
          const which = enabled.length === 1 ? "It is" : readOnly === enabled.length ? "All are" : `${readOnly} of ${enabled.length} ${readOnly === 1 ? "is" : "are"}`;
          return { status: "done", detail: `${reachable} ${which} read-only: playback works, but downloads cannot be imported there.` };
        }
        if (id === "acquisition") {
          if (state.acquisitionMode === "none") return { status: "skipped", detail: "Downloads left for later." };
          const usenet = state.acquisitionMode === "usenet";
          if (usenet) {
            const engine = await call("/api/v1/acquisition/usenet");
            if (!engine.downloadRoots?.length) return fail("No Usenet download folder is set. Add one to the server configuration, then restart Tantalar.");
            for (const root of engine.downloadRoots) {
              if (!(await stat(root)).isDirectory()) return fail("The Usenet download folder is not a folder. Correct the server configuration.");
              await access(root, constants.R_OK | constants.W_OK);
            }
            if (!engine.servers?.length) return fail("Add a news server.");
            for (const server of engine.servers) {
              const result = await call("/api/v1/acquisition/usenet/test", "POST", { server });
              if (!result.ok) return fail("The news server did not connect. Check the host, port and sign-in details.");
            }
            if (!engine.ready) return fail("Usenet is not ready. Check the news server settings.");
          } else {
            const engine = await call("/api/v1/acquisition/torrent");
            if (!engine.downloadRoots?.length) return fail("Set a torrent download folder.");
            for (const root of engine.downloadRoots) {
              try {
                if (!(await stat(root)).isDirectory()) return fail("Choose a folder for torrent downloads instead of a file.");
                await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
              } catch {
                return fail("Check that the torrent download folder exists and Tantalar can read and write to it.");
              }
            }
            if (!engine.ready) return fail("The torrent engine is not ready. Open Control, then Downloads, to check it.");
          }
          const { indexers } = await call("/api/v1/indexers");
          const selected = indexers.filter((row: any) => row.enabled && (row.protocol === "newznab") === usenet);
          if (!selected.length) return fail(`Add ${usenet ? "a Usenet" : "a torrent"} indexer.`);
          for (const indexer of selected) {
            if (!(await call(`/api/v1/indexers/${encodeURIComponent(indexer.id)}/test`, "POST")).ok) return fail("An indexer did not respond. Check its address and API key.");
          }
          const { results } = await call("/api/v1/libraries/validate?scope=root");
          const usable = results.filter((row: any) => row.library.enabled && row.ok);
          if (!usable.length) return fail("Add a library first. Downloads need a library to import into.");
          if (!usable.some((row: any) => row.access?.write === true)) {
            return fail("Every library folder is read-only, so downloads cannot be imported. Give Tantalar write access to a library folder, or choose “Not now”.");
          }
          return { status: "done", detail: `${usenet ? "News server" : "Torrent engine"} and indexer connections work. No download was started.` };
        }
        if (id === "metadata") {
          // Configuration only: this check contacts no provider and sends no search.
          const status = await call("/api/v1/acquisition/metadata");
          if (status.mode === "fixture") return { status: "configured", detail: "Test metadata is in use on this server." };
          if (status.mode === "direct") {
            if (status.state === "unavailable") return fail("TMDB did not accept the last request with your key. Save the key again, or use built-in metadata.");
            return { status: "configured", detail: "Your TMDB key is in use." };
          }
          return { status: "configured", detail: "Built-in metadata is selected." };
        }
        if (id === "final-health") {
          // Media capability readiness is separate from the Control backend.
          const missing = deps.readiness?.().missingCapabilities ?? [];
          const ready = deps.ready() || missing.length > 0 && missing.every(cap => cap === "dev.tantalar.capability.serving");
          const server = ready ? "Control is reachable. No missing backend capabilities reported." : "Control is reachable. Required backend capabilities have warnings; review System health.";
          if (!deps.storageCheck) return { status: "done", detail: server };
          // A check that cannot finish does not hold setup: only a reported error does.
          const storage = await runStorageCheck(deps.storageCheck).catch(() => null);
          if (storage?.status === "error") return fail(STORAGE_BLOCKS_SETUP);
          const note = !storage ? " The database storage check did not finish. Check it again in System health."
            : storage.status === "warning" ? " Database storage has warnings. Review them in System health." : "";
          return { status: "done", detail: server + note };
        }
        return undefined;
      } catch {
        return fail("The check could not finish. Review this step's settings and retry, or leave it for later.");
      }
    };

    app.get("/api/v1/onboarding", async (request: any, reply: any) => {
      // First-run probe: before the administrator exists there is no session
      // to authenticate, so the wizard could never appear. The read is
      // anonymous only while bootstrap is required (zero users); it exposes
      // nothing but step statuses. Mutations always require auth + CSRF.
      if (await deps.auth.isBootstrapRequired()) {
        return onboarding.getState();
      }
      const auth = await requireAuth(reply, request);
      if (!auth) return;
      return onboarding.getState();
    });

    app.post(
      "/api/v1/onboarding/steps/:stepId",
      { schema: { body: StepActionBody } },
      async (request: any, reply: any) => {
        const auth = await requireAuth(reply, request);
        if (!auth) return;
        if (auth.kind !== "session" || auth.role !== "admin") {
          return reply.code(403).send({ error: "administrator access required" });
        }
        if (!csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
        try {
          const snapshot = await onboarding.getState();
          const stepId = String(request.params?.stepId ?? "");
          // Refuse a locked step before its check contacts any server.
          if ((SETUP_FLOW as readonly string[]).includes(stepId) && !canOpenSetupStep(snapshot, stepId as SetupFlowStepId)) {
            return reply.code(409).send({ error: `Finish or skip ${SETUP_STEP_NAMES[setupFrontier(snapshot)]} first.` });
          }
          // Review with unfinished earlier steps fails on those steps: it runs no check first.
          const reviewBlocked = stepId === "final-health" && setupBlockers(snapshot).length > 0;
          const check = request.body.action === "complete" && !reviewBlocked ? await checkStep(stepId, request, snapshot) : undefined;
          // Say why Review cannot finish. Earlier unfinished steps keep their own message.
          if (stepId === "final-health" && check?.detail === STORAGE_BLOCKS_SETUP) {
            return reply.code(409).send({ error: STORAGE_BLOCKS_SETUP });
          }
          return await onboarding.setStep(stepId, request.body.action, check, snapshot);
        } catch (err) {
          const status = err instanceof OnboardingError ? err.statusCode : 500;
          return reply.code(status).send({ error: (err as Error).message });
        }
      },
    );
  }

  // Sign-in and sign-out audit. A failed attempt names the account only when it
  // exists, so a password typed into the username field is never stored.
  const auditSession = async (action: string, userId: string | null, username: string | null, ip: string) => {
    if (!deps.db) return;
    await deps.db
      .insertInto("audit_log")
      .values({
        id: uuidv7(),
        actorUserId: userId,
        actorUsername: username,
        action,
        targetType: "session",
        targetId: userId ?? "unknown",
        detail: JSON.stringify({ ip }),
        occurredAt: new Date().toISOString(),
      })
      .execute();
  };

  app.post(
    "/api/v1/auth/login",
    { schema: { body: LoginBody } },
    async (request: any, reply: any) => {
      const body = request.body as { username: string; password: string; rememberMe?: boolean } | undefined;
      const rememberMe = body?.rememberMe === true;
      const verified = await deps.auth.verifyPasswordWithHash(body?.username ?? "", body?.password ?? "");
      const session = verified ? await deps.auth.createVerifiedSession(verified, { rememberMe }) : null;
      if (!verified || !session) {
        const known = await deps.db
          ?.selectFrom("users")
          .select(["id", "username"])
          .where("username", "=", body?.username ?? "")
          .executeTakeFirst();
        await auditSession("auth.login.failed", known?.id ?? null, known?.username ?? null, request.ip);
        return reply.code(401).send({ error: "invalid credentials" });
      }
      await auditSession("auth.login.succeeded", verified.userId, body?.username ?? null, request.ip);
      const { token, csrfToken, expiresAt, ttlSeconds } = session;
      const secure = isSecureRequest(request);
      const persistence = rememberMe ? { maxAge: Math.max(0, Math.floor(ttlSeconds)), expires: expiresAt } : {};
      reply.setCookie("tantalar_session", token, {
        httpOnly: true,
        sameSite: "lax",
        secure,
        path: "/",
        ...persistence,
      });
      reply.setCookie("tantalar_csrf", csrfToken, {
        httpOnly: false,
        sameSite: "lax",
        secure,
        path: "/",
        ...persistence,
      });
      return { csrfToken, role: verified.role };
    },
  );

  // Session introspection: 401 without a session; user id + role with one.
  app.get("/api/v1/auth/me", async (request: any, reply: any) => {
    const token: string | undefined = request.cookies?.["tantalar_session"];
    if (!token) return reply.code(401).send({ error: "unauthorized" });
    const session = await deps.auth.getSession(token);
    if (!session) return reply.code(401).send({ error: "unauthorized" });
    const [user] = await deps.db!
      .selectFrom("users")
      .select(["id", "username", "role", "avatar"])
      .where("id", "=", session.userId)
      .execute();
    return { user: user ? { ...user, avatar: userAvatar(user.id, user.avatar) } : null };
  });

  app.post("/api/v1/auth/logout", async (request: any, reply: any) => {
    if (!csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    const token: string | undefined = request.cookies?.["tantalar_session"];
    if (token) {
      const session = await deps.auth.getSession(token);
      if (session) {
        const user = await deps.db?.selectFrom("users").select("username").where("id", "=", session.userId).executeTakeFirst();
        await auditSession("auth.logout", session.userId, user?.username ?? null, request.ip);
      }
      await deps.auth.destroySession(token);
    }
    const secure = isSecureRequest(request);
    reply.clearCookie("tantalar_session", { path: "/", httpOnly: true, sameSite: "lax", secure });
    reply.clearCookie("tantalar_csrf", { path: "/", httpOnly: false, sameSite: "lax", secure });
    return { ok: true };
  });

  // Self-service account security. These routes act only on the account of the
  // browser session, so there is no user ID to pass and no administrator bypass.
  const ownSession = async (request: any, reply: any): Promise<{ token: string; userId: string; username: string } | null> => {
    const token: string | undefined = request.cookies?.["tantalar_session"];
    const session = token ? await deps.auth.getSession(token) : null;
    if (!token || !session) { await reply.code(401).send({ error: "unauthorized" }); return null; }
    const header = request.headers?.["x-csrf-token"];
    if (!AuthService.verifyCsrf(request.cookies?.["tantalar_csrf"], typeof header === "string" ? header : undefined)) {
      await reply.code(403).send({ error: "csrf required" });
      return null;
    }
    const user = await deps.db!.selectFrom("users").select("username").where("id", "=", session.userId).executeTakeFirstOrThrow();
    return { token, userId: session.userId, username: user.username };
  };

  app.post("/api/v1/auth/username", async (request, reply) => {
    const own = await ownSession(request, reply);
    if (!own) return;
    // Check the raw values before any schema coercion can turn a non-string into a login name.
    const body = request.body as { currentUsername?: unknown; newUsername?: unknown } | null;
    const username = typeof body?.newUsername === "string" ? body.newUsername.trim() : "";
    if (typeof body?.currentUsername !== "string" || !username || username.length > 64
      || /[\p{Cc}\p{Cs}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u.test(username)) {
      return reply.code(400).send({ error: "Enter a username with 1 to 64 visible characters." });
    }
    if (username.normalize("NFKC").toLowerCase() === "system") return reply.code(400).send({ error: "That username is reserved." });
    if (body.currentUsername !== own.username) return reply.code(409).send({ error: "Your username changed. Reload the page and try again." });
    if (username === own.username) return reply.code(400).send({ error: "Choose a different username." });
    const result = await deps.auth.changeUsername(own, username, request.ip);
    if (result === "taken") return reply.code(409).send({ error: "That username is already in use.", code: "username_taken" });
    if (result === "conflict") return reply.code(409).send({ error: "Your account changed. Reload the page and try again." });
    return { username };
  });

  app.post("/api/v1/auth/password", { schema: { body: ChangePasswordBody } }, async (request: any, reply: any) => {
    const own = await ownSession(request, reply);
    if (!own) return;
    const { currentPassword, newPassword } = request.body as { currentPassword: string; newPassword: string };
    const result = await deps.auth.changePassword(own.userId, currentPassword, newPassword, own.token);
    if (result !== "changed") {
      await auditSession("auth.password.change.failed", own.userId, own.username, request.ip);
      return result === "wrong-password"
        ? reply.code(403).send({ error: "Your current password is not correct.", code: "current_password_incorrect" })
        : reply.code(409).send({ error: "Your password changed in another session. Sign in again." });
    }
    await auditSession("auth.password.changed", own.userId, own.username, request.ip);
    return { saved: true };
  });

  app.post("/api/v1/auth/sessions/revoke-others", async (request: any, reply: any) => {
    const own = await ownSession(request, reply);
    if (!own) return;
    const revoked = await deps.auth.revokeUserSessions(own.userId, own.token);
    await auditSession("auth.sessions.revoked", own.userId, own.username, request.ip);
    return { revoked };
  });

  app.get("/api/v1/events", async (request: any, reply: any) => {
    if (!(await requireAdminOrScope(reply, request, "events.read"))) return;
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const requestedLimit = q.limit === undefined ? 100 : Number(q.limit);
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      return reply.code(400).send({ error: "limit must be a positive integer" });
    }
    const limit = Math.min(requestedLimit, 500);
    const events = await deps.bus.read({
      ...(q.typePrefix ? { typePrefix: q.typePrefix } : {}),
      ...(q.correlationId ? { correlationId: q.correlationId } : {}),
      ...(q.subject ? { subject: q.subject } : {}),
      ...(q.afterEventId ? { afterEventId: q.afterEventId } : {}),
      limit,
      newestFirst: true,
    });
    return { events };
  });

  app.get("/api/v1/events/feed", { websocket: true } as any, (socket: any, request: any) => {
    void (async () => {
      const auth = await authenticate(request, "events.read");
      if (auth === "forbidden") {
        socket.close(4403, "insufficient scope");
        return;
      }
      if (!auth) {
        socket.close(4401, "unauthorized");
        return;
      }
      if (auth.kind === "session" && auth.role !== "admin") {
        socket.close(4403, "administrator required");
        return;
      }
      const query: Record<string, string | undefined> = request.query ?? {};
      const unsub = deps.bus.subscribe(query.typePrefix ?? "", (envelope) => {
        if (query.subject && envelope.subject !== query.subject) return;
        socket.send(JSON.stringify(envelope));
      });
      socket.on("close", unsub);
    })();
  });

  app.get("/api/v1/plugins", async (request: any, reply: any) => {
    if (!(await requireAdminOrScope(reply, request, "plugins.read"))) return;
    const running = deps.supervisor.list();
    const installed = deps.ops?.pluginInstallations?.list() ?? [];
    const disabled = await deps.ops?.pluginInstallations?.disabledModules() ?? [];
    return { plugins: [
      ...running.map(p => ({ ...p, installed: installed.find(i => i.manifest.id === p.manifest.id), builtIn: deps.ops?.pluginInstallations?.isShipped(p.manifest.id) ?? false })),
      ...installed.filter(i => !running.some(p => p.manifest.id === i.manifest.id)).map(i => ({ manifest: i.manifest, state: i.failure ? "failed" : i.enabled ? "stopped" : "disabled", restartCount: 0, installed: i, builtIn: false })),
      ...disabled.map(manifest => ({ manifest, state: "disabled", restartCount: 0, builtIn: true })),
    ] };
  });

  // ---- Serving routes ----
  // The serving capability provider is resolved lazily so routes exist only
  // when the plugin is mounted; every handler authorizes via the plugin.
  if (deps.serving) {
    let cached: ServingDeps | null = null;
    const servingDeps = (): ServingDeps => {
      if (!cached) {
        cached = deps.serving!((operation, payload) => {
          const provider = deps.container.resolve("dev.tantalar.capability.serving");
          return provider.invoke(operation, payload);
        });
        // The core guard's signature is (reply, request, scope); serving
        // routes call (request, reply, scope), so swap the first two args.
        cached.requireAuth = ((req: unknown, rep: unknown, scope?: string) => {
          // Cookie-authenticated MUTATIONS require the CSRF double-submit
          // token (ADR-0011) — enforced here so every serving route
          // (resume, negotiate, transcode-session, subtitles POST, DELETE)
          // is covered without relying on each handler remembering it.
          const method = (req as { method?: string }).method ?? "";
          const hasAuthHeader = typeof (req as { headers?: Record<string, unknown> }).headers?.authorization === "string";
          const hasSessionCookie = !!(req as { cookies?: Record<string, string | undefined> }).cookies?.["tantalar_session"];
          if (!hasAuthHeader && hasSessionCookie && ["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
            const headers = (req as { headers?: Record<string, unknown> }).headers ?? {};
            const raw = headers["x-csrf-token"];
            const headerToken = Array.isArray(raw) ? String(raw[0]) : typeof raw === "string" ? raw : undefined;
            const cookies = (req as { cookies?: Record<string, string | undefined> }).cookies;
            if (!AuthService.verifyCsrf(cookies?.["tantalar_csrf"], headerToken)) {
              void ((rep as { code: (n: number) => { send: (b: unknown) => unknown } }).code(403).send({ error: "csrf required" }));
              return Promise.resolve(null);
            }
          }
          return (requireAuth as unknown as (
            rep2: unknown,
            req2: unknown,
            sc?: string,
          ) => Promise<{ kind: "session" | "apiKey"; scopes: string[]; userId?: string; role?: string; browserSession?: string } | null>)(
            rep,
            req,
            scope,
          );
        }) as ServingDeps["requireAuth"];
      }
      return cached;
    };
    // The kernel supplies enrichment and artwork shared with the Jellyfin
    // listener; this local copy only serves callers that do not.
    const shared = servingDeps();
    registerServingRoutes(app, {
      ...shared,
      ...(deps.systemLoad ? { systemLoad: () => deps.systemLoad!.publicStatus() } : {}),
      browserSession: key => deps.auth.sessionByKey(key),
      versionNames: async () => deps.db
        ? Object.fromEntries((await new VersionProfiles(deps.db).list()).map(profile => [profile.id, profile.name]))
        : await servingDeps().versionNames?.() ?? {},
      enrichItems: shared.enrichItems ?? movieMetadata.enrichFiles,
      videoCodecs: shared.videoCodecs ?? movieMetadata.videoCodecs,
      bluRayRemuxes: shared.bluRayRemuxes ?? movieMetadata.bluRayRemuxes,
      seriesFiles: shared.seriesFiles ?? (async fileIds => deps.db ? catalogSeriesFiles(deps.db, fileIds) : new Map()),
      savedFavourites: async userId => deps.db ? savedFavourites(deps.db, userId) : new Set(),
      importedAt: shared.importedAt ?? (async fileIds => deps.db ? catalogImportedAt(deps.db, fileIds) : new Map()),
      headshot: shared.headshot ?? (async (fileId, name, held) => {
        const item = await deps.db?.selectFrom("media_catalog").select("itemKey").where("fileId", "=", fileId).executeTakeFirst();
        if (!item) throw new Error("headshot unavailable");
        return movieMetadata.personHeadshot(item.itemKey, name, held);
      }),
      artwork: shared.artwork ?? (async (fileId, variant, held) => {
        const item = await deps.db?.selectFrom("media_catalog").select("itemKey").where("fileId", "=", fileId).executeTakeFirst();
        if (!item) throw new Error("artwork unavailable");
        return movieMetadata.itemArtwork(item.itemKey, variant, held);
      }),
    });
  }

  app.post("/api/v1/plugins/:id/capabilities/:capability/:operation", async (request: any, reply: any) => {
    const auth = await requireAuth(reply, request, "plugins.invoke");
    if (!auth) return;
    if (auth.kind === "session" && auth.role !== "admin") {
      return reply.code(403).send({ error: "administrator required" });
    }
    if (!csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    const capability: string = request.params?.["capability"] ?? "";
    const pluginId: string = request.params?.["id"] ?? "";
    // Core-internal bridge and credential capabilities are never invocable via the generic HTTP route.
    if (
      capability.startsWith("dev.tantalar.capability.mcp.")
      || capability === "dev.tantalar.capability.auth.introspection"
      || capability === "dev.tantalar.capability.secret.resolve"
      || capability === "dev.tantalar.capability.vpn.network-control"
    ) {
      return reply.code(403).send({ error: "capability cannot be invoked directly" });
    }
    let provider;
    try {
      provider = deps.container.resolveProvider(capability, pluginId);
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
    const rawBody = (request.body && typeof request.body === "object" && !Array.isArray(request.body))
      ? { ...(request.body as Record<string, unknown>) }
      : {};
    delete rawBody.requesterPluginId;
    const result = await provider.invoke(
      request.params?.["operation"] ?? "",
      rawBody,
    );
    return { result };
  });

  // ---- Admin surface (users, ui-preferences, themes, health) ----
  // Routes exist when the caller supplies a DB handle; the guard chain is
  // the same requireAuth + CSRF discipline as every other route, plus an
  // admin-only role check inside registerAdminRoutes.
  if (deps.db) {
    const adminDeps: AdminDeps = {
      auth: deps.auth,
      db: deps.db,
      supervisorList: () =>
        deps.supervisor.list().map((p) => ({
          manifest: { id: p.manifest.id, version: p.manifest.version },
          state: p.state,
          restartCount: p.restartCount,
        })),
      ready: deps.ready,
      ...(deps.storageCheck ? { storageCheck: deps.storageCheck } : {}),
    };
    registerAdminRoutes(app, adminDeps);
    // Visual Flows: admin-only CRUD with CSRF, audit and events.
    registerFlowRoutes(app, {
      auth: deps.auth,
      db: deps.db,
      store: new FlowStore(deps.db, deps.bus, deps.flowsPolicy ?? SECURE_FLOWS_POLICY),
      ...(deps.flowEngine ? { engine: deps.flowEngine } : {}),
    });
  }

  // ---- Library management ----
  // Same guard chain as admin: authenticated, admin-only for mutations,
  // CSRF on cookie mutations. A viewer reads only the granted libraries.
  if (deps.library) {
    const requireLibraryScope = async (
      request: any,
      reply: any,
      scope: "library.read" | "library.write",
    ): Promise<{ userId: string; role: string; isApiKey: boolean } | null> => {
      // A browser session cookie decides first: a viewer cookie cannot escalate with an API key,
      // and cookie-authenticated mutations always require a valid CSRF token even if an Authorization header is sent.
      if (request.cookies?.["tantalar_session"]) {
        const session = await deps.auth.getSession(request.cookies["tantalar_session"]);
        if (!session) {
          await reply.code(401).send({ error: "unauthorized" });
          return null;
        }
        if (session.role !== "admin") {
          await reply.code(403).send({ error: "administrator access required" });
          return null;
        }
        if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method ?? "")) {
          const rawCsrf = request.headers?.["x-csrf-token"];
          const headerToken = Array.isArray(rawCsrf) ? String(rawCsrf[0]) : typeof rawCsrf === "string" ? rawCsrf : undefined;
          if (!AuthService.verifyCsrf(request.cookies?.["tantalar_csrf"], headerToken)) {
            await reply.code(403).send({ error: "csrf required" });
            return null;
          }
        }
        return { userId: session.userId, role: "admin", isApiKey: false };
      }
      const internalKey = getInternalApiKey(request);
      if (internalKey) {
        if (!internalKey.scopes.includes(scope)) {
          await reply.code(403).send({ error: "insufficient scope" });
          return null;
        }
        return { userId: internalKey.id, role: "apiKey", isApiKey: true };
      }
      const token = bearerToken(request.headers?.authorization);
      if (token && token.startsWith(API_KEY_PREFIX)) {
        const key = await deps.auth.verifyApiKey(token);
        if (!key) {
          await reply.code(401).send({ error: "unauthorized" });
          return null;
        }
        if (!key.scopes.includes(scope)) {
          await reply.code(403).send({ error: "insufficient scope" });
          return null;
        }
        return { userId: key.id, role: "apiKey", isApiKey: true };
      }
      const auth = await requireAuth(reply, request);
      if (!auth) return null;
      if (auth.kind !== "session" || auth.role !== "admin") {
        await reply.code(403).send({ error: "administrator access required" });
        return null;
      }
      return { userId: auth.userId ?? "", role: "admin", isApiKey: false };
    };
    registerLibraryRoutes(app, {
      service: deps.library,
      probeDetail: deps.ops?.probeDetail,
      importedSource: deps.ops?.importedSource,
      // Reads: signed-in users, or an API key with library.read (no folder paths).
      requireUser: async (request: any, reply: any) => {
        if (request.cookies?.["tantalar_session"]) {
          const session = await deps.auth.getSession(request.cookies["tantalar_session"]);
          if (!session) {
            await reply.code(401).send({ error: "unauthorized" });
            return null;
          }
          return { userId: session.userId, role: session.role };
        }
        const auth = await requireAuth(reply, request, "library.read");
        if (!auth) return null;
        if (auth.kind === "apiKey") return { userId: auth.userId ?? "", role: "apiKey", isApiKey: true };
        return { userId: auth.userId ?? "", role: auth.role ?? "viewer", isApiKey: false };
      },
      requireLibraryScope,
      grantedLibraries: async userId => deps.db ? getLibraryAccess(deps.db, userId) : [],
      requireAdmin: async (request: any, reply: any) => {
        const auth = await requireAuth(reply, request);
        if (!auth) return null;
        if (auth.kind !== "session" || auth.role !== "admin") {
          await reply.code(403).send({ error: "administrator access required" });
          return null;
        }
        return { userId: auth.userId ?? "", role: "admin" };
      },
      csrfOk,
      ...(deps.libraryScans ? { scans: deps.libraryScans } : {}),
      audit: async (userId, action, libraryId, detail) => {
        if (!deps.db) return;
        const user = await deps.db.selectFrom("users").select("username").where("id", "=", userId).executeTakeFirst();
        const key = user ? null : await deps.db.selectFrom("api_keys").select("name").where("id", "=", userId).executeTakeFirst();
        await deps.db.insertInto("audit_log").values({
          id: uuidv7(), actorUserId: userId, actorUsername: user?.username ?? (key ? `API key: ${key.name}` : null), action,
          targetType: "library", targetId: libraryId, detail: JSON.stringify(detail), occurredAt: new Date().toISOString(),
        }).execute();
      },
      ...(deps.catalogRematch ? { rematch: deps.catalogRematch } : {}),
    });
  }

  // ---- Indexer management ----
  // Same guard chain as libraries: authenticated reads, admin + CSRF
  // mutations. Indexer records are always redacted (no apikey leaves core).
  if (deps.indexerSettings) {
    registerIndexerRoutes(app, {
      service: deps.indexerSettings,
      requireAdmin: async (request: any, reply: any) => {
        const auth = await requireAuth(reply, request);
        if (!auth) return null;
        if (auth.kind !== "session" || auth.role !== "admin") {
          await reply.code(403).send({ error: "administrator access required" });
          return null;
        }
        return { userId: auth.userId ?? "", role: "admin" };
      },
      csrfOk,
    });
  }

  // ---- Naming/import settings ----
  // Reads for any signed-in user; mutations admin-only with CSRF. All work
  // flows through the library plugin's public importer capability.
  {
    const invokeImporter = async (operation: string, payload: Record<string, unknown>) => {
      const provider = deps.container.resolve("dev.tantalar.capability.importer");
      if (deps.db && (operation === "rename-plan" || operation === "preview-rename")) {
        const profiles = new VersionProfiles(deps.db);
        if (operation === "rename-plan") payload = { ...payload, versionNames: Object.fromEntries((await profiles.list()).map(profile => [profile.id, profile.name])) };
        else if (payload.versionId && payload.versionId !== "default") payload = { ...payload, versionName: (await profiles.get(String(payload.versionId))).name };
      }
      return provider.invoke(operation, payload);
    };
    const importerAvailable = deps.container.hasProviders("dev.tantalar.capability.importer");
    if (importerAvailable) {
    registerNamingRoutes(app, {
      invoke: invokeImporter,
      requireUser: async (request: any, reply: any) => {
        const auth = await requireAuth(reply, request);
        return auth ? { userId: auth.userId ?? "", role: auth.role ?? "viewer" } : null;
      },
      requireAdmin: async (request: any, reply: any) => {
        const auth = await requireAuth(reply, request);
        if (!auth) return null;
        if (auth.kind !== "session" || auth.role !== "admin") {
          await reply.code(403).send({ error: "administrator access required" });
          return null;
        }
        return { userId: auth.userId ?? "", role: "admin" };
      },
      csrfOk,
    });
    }
  }

  // ---- Operations surface ----
  // Same guard chain as admin: authenticated, admin-only mutations with CSRF.
  if (deps.ops) {
    registerOpsRoutes(app, {
      ...deps.ops,
      ...(deps.library ? { library: deps.library } : {}),
      ...(deps.systemLoad && !deps.ops.systemLoad ? { systemLoad: deps.systemLoad } : {}),
    }, movieMetadata);
  }

  // Web UI (architecture §4): in production the built SPA under apps/web/dist
  // is served by this process. Absent dist (dev: vite dev server on :5173
  // proxies /api here) means API-only — never a hard failure.
  const webRoot = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../web/dist",
  );
  if (existsSync(join(webRoot, "index.html"))) {
    const assetsDir = join(webRoot, "assets") + sep;
    await app.register(fastifyStatic, {
      root: webRoot,
      index: "index.html",
      // The build writes a compressed copy beside each script and style sheet (`apps/web/vite.config.ts`).
      preCompressed: true,
      setHeaders: (res, filePath) => {
        if (filePath.startsWith(assetsDir)) {
          res.header("Cache-Control", "public, max-age=31536000, immutable");
        } else if (filePath.endsWith("/index.html") || filePath.endsWith("\\index.html")) {
          res.header("Cache-Control", "no-cache");
        }
      },
    } satisfies FastifyStaticOptions);
    // SPA fallback: any non-API GET serves the app shell.
    app.setNotFoundHandler((request, reply) => {
      if (request.method === "GET" && !request.url.startsWith("/api/") &&
          !request.url.startsWith("/healthz") && !request.url.startsWith("/readyz")) {
        reply.header("Cache-Control", "no-cache");
        return (reply as unknown as { sendFile(f: string): unknown }).sendFile("index.html");
      }
      return reply.code(404).send({ message: `Route ${request.method}:${request.url} not found`, error: "Not Found", statusCode: 404 });
    });
  }

  // Runtime OpenAPI document (architecture §10: generated, not hand-written).
  app.get("/openapi.json", async () => ({
    openapi: "3.0.3",
    info: {
      title: "Tantalar API",
      version: TANTALAR_RELEASE.version,
      "x-tantalar-release-label": TANTALAR_RELEASE.label,
      "x-tantalar-release-channel": TANTALAR_RELEASE.channel,
    },
    paths: {
      "/healthz": { get: { responses: { "200": { description: "liveness" } } } },
      "/readyz": { get: { responses: { "200": { description: "readiness" }, "503": { description: "not ready" } } } },
      "/api/v1/version": { get: { responses: { "200": { description: "application and build version" } } } },
      "/api/v1/auth/login": {
        post: {
          requestBody: { content: { "application/json": { schema: LoginBody } } },
          responses: { "200": { description: "session established" }, "401": { description: "invalid credentials" } },
        },
      },
      "/api/v1/auth/logout": { post: { responses: { "200": { description: "logged out" }, "403": { description: "csrf required" } } } },
      "/api/v1/auth/username": {
        post: {
          requestBody: { content: { "application/json": { schema: ChangeUsernameBody } } },
          responses: {
            "200": { description: "own username changed; existing sessions stay signed in" },
            "400": { description: "invalid or unchanged username" },
            "401": { description: "unauthorized" },
            "403": { description: "csrf required" },
            "409": { description: "username taken or account changed" },
          },
        },
      },
      "/api/v1/auth/password": {
        post: {
          requestBody: { content: { "application/json": { schema: ChangePasswordBody } } },
          responses: {
            "200": { description: "own password changed; other sessions signed out" },
            "400": { description: "invalid new password" },
            "401": { description: "unauthorized" },
            "403": { description: "current password incorrect or csrf required" },
            "409": { description: "password changed by another request" },
          },
        },
      },
      "/api/v1/auth/sessions/revoke-others": {
        post: { responses: { "200": { description: "other sessions signed out" }, "401": { description: "unauthorized" }, "403": { description: "csrf required" } } },
      },
      "/api/v1/events": { get: { responses: { "200": { description: "event replay" }, "401": { description: "unauthorized" } } } },
      "/api/v1/events/feed": { get: { responses: { "101": { description: "websocket event feed" } } } },
      "/api/v1/plugins": { get: { responses: { "200": { description: "plugin list" } } } },
      "/api/v1/plugins/{id}/capabilities/{capability}/{operation}": {
        post: { responses: { "200": { description: "capability result" }, "503": { description: "capability unavailable" } } },
      },
      "/api/v1/bootstrap/admin": {
        post: {
          responses: {
            "200": { description: "initial administrator created" },
            "400": { description: "invalid credentials" },
            "403": { description: "bootstrap already completed" },
          },
        },
      },
      "/api/v1/onboarding": {
        get: { responses: { "200": { description: "guided-onboarding state" } } },
      },
      "/api/v1/onboarding/steps/{stepId}": {
        post: {
          requestBody: { content: { "application/json": { schema: StepActionBody } } },
          responses: {
            "200": { description: "step updated" },
            "400": { description: "step cannot be skipped" },
            "404": { description: "unknown step" },
            "409": { description: "earlier steps still pending" },
          },
        },
      },
    },
  }));

  return app;
}
