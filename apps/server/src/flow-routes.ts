/**
 * Visual Flows admin REST surface.
 *
 * Guard chain for every route: a signed-in session (401 otherwise, also
 * for API keys), the admin role (403 for viewers), and the CSRF
 * double-submit token on every cookie mutation (403). Reads expose definitions to admins only.
 * `POST /api/v1/flows/:id/dry-run` uses the same guards.
 */
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { AuthService } from "./auth.js";
import { FLOW_DRY_RUN_SAMPLES, type FlowDryRunSample } from "@tantalar/contracts";
import type { FlowEngine } from "./flow-engine.js";
import { FlowError, MAX_PAGE, MAX_PAGE_SIZE, parseFlowInput, type FlowActor, type FlowListQuery, type FlowStore } from "./flows.js";

export interface FlowRouteDeps {
  auth: AuthService;
  db: Kysely<Db>;
  store: FlowStore;
  engine?: FlowEngine;
}

interface Req {
  method?: string;
  headers?: Record<string, unknown>;
  cookies?: Record<string, string | undefined>;
  params?: Record<string, string | undefined>;
  query?: Record<string, string | undefined>;
  body?: unknown;
}

interface Reply {
  code(n: number): { send(body: unknown): unknown };
}

const MUTATIONS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function bearer(header: unknown): string | undefined {
  return typeof header === "string" ? /^Bearer (.+)$/.exec(header)?.[1] : undefined;
}

function fail(reply: Reply, error: unknown) {
  if (error instanceof FlowError) {
    return reply.code(error.statusCode).send({ error: error.message, ...(error.issues ? { issues: error.issues } : {}) });
  }
  throw error;
}

function oneOf<T extends string>(value: string | undefined, options: readonly T[]): T | undefined {
  return options.includes(value as T) ? (value as T) : undefined;
}

export function registerFlowRoutes(app: FastifyInstance, deps: FlowRouteDeps): void {
  const requireAdmin = async (request: Req, reply: Reply): Promise<FlowActor | null> => {
    const token = bearer(request.headers?.["authorization"]) ?? request.cookies?.["tantalar_session"];
    // API keys never manage flows; only an administrator session can.
    const session = token ? await deps.auth.getSession(token) : null;
    if (!session) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (session.role !== "admin") {
      void reply.code(403).send({ error: "administrator access required" });
      return null;
    }
    const cookieAuthenticated = bearer(request.headers?.["authorization"]) === undefined;
    if (cookieAuthenticated && MUTATIONS.has(request.method ?? "")) {
      const raw = request.headers?.["x-csrf-token"];
      const header = Array.isArray(raw) ? String(raw[0]) : typeof raw === "string" ? raw : undefined;
      if (!AuthService.verifyCsrf(request.cookies?.["tantalar_csrf"], header)) {
        void reply.code(403).send({ error: "csrf required" });
        return null;
      }
    }
    const user = await deps.db.selectFrom("users").select("username").where("id", "=", session.userId).executeTakeFirst();
    return { userId: session.userId, username: user?.username ?? session.userId };
  };

  const id = (request: Req) => String(request.params?.["id"] ?? "");
  /** Strict paging input: absent, or a decimal integer inside [1, max]. */
  const paging = (q: Record<string, string | undefined>): { page?: number; pageSize?: number } | null => {
    const out: { page?: number; pageSize?: number } = {};
    for (const [key, max] of [["page", MAX_PAGE], ["pageSize", MAX_PAGE_SIZE]] as const) {
      const raw = q[key];
      if (raw === undefined) continue;
      if (!/^\d{1,9}$/.test(raw) || Number(raw) < 1 || Number(raw) > max) return null;
      out[key] = Number(raw);
    }
    return out;
  };
  const badPaging = (reply: any) => reply.code(400).send({ error: `page must be 1 to ${MAX_PAGE} and pageSize 1 to ${MAX_PAGE_SIZE}.` });

  app.get("/api/v1/flows", async (request: any, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const query: FlowListQuery = {};
    if (q["search"]) query.search = q["search"].slice(0, 200);
    const status = oneOf(q["status"], ["enabled", "paused"] as const);
    if (status) query.status = status;
    const kind = oneOf(q["kind"], ["builtin", "http", "script"] as const);
    if (kind) query.kind = kind;
    const sort = oneOf(q["sort"], ["name", "createdAt", "updatedAt", "lastRunAt", "runs7d"] as const);
    if (sort) query.sort = sort;
    const dir = oneOf(q["dir"], ["asc", "desc"] as const);
    if (dir) query.dir = dir;
    const pages = paging(q);
    if (!pages) return badPaging(reply);
    return deps.store.list({ ...query, ...pages });
  });

  // Registered before "/:id" so the literal path wins.
  app.get("/api/v1/flows/catalog", async (request: any, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    return await deps.store.catalog();
  });

  app.get("/api/v1/flows/:id", async (request: any, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    try {
      return { flow: await deps.store.get(id(request)) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get("/api/v1/flows/:id/runs", async (request: any, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const pages = paging(q);
    if (!pages) return badPaging(reply);
    try {
      return await deps.store.runs(id(request), pages);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post("/api/v1/flows", async (request: any, reply: any) => {
    const actor = await requireAdmin(request, reply);
    if (!actor) return;
    try {
      const flow = await deps.store.create(parseFlowInput(request.body), actor);
      return reply.code(201).send({ flow });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put("/api/v1/flows/:id", async (request: any, reply: any) => {
    const actor = await requireAdmin(request, reply);
    if (!actor) return;
    try {
      return { flow: await deps.store.update(id(request), parseFlowInput(request.body), actor) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch("/api/v1/flows/:id/enabled", async (request: any, reply: any) => {
    const actor = await requireAdmin(request, reply);
    if (!actor) return;
    const body = request.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Object.keys(body).some(key => key !== "enabled") || typeof body["enabled"] !== "boolean") {
      return reply.code(400).send({ error: "Body must be { \"enabled\": true | false }." });
    }
    try {
      return { flow: await deps.store.setEnabled(id(request), body["enabled"], actor) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post("/api/v1/flows/:id/dry-run", async (request: any, reply: any) => {
    if (!(await requireAdmin(request, reply))) return;
    const body = request.body as Record<string, unknown> | undefined;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : null;
    let input: { sample: FlowDryRunSample } | { eventId: string } | null = null;
    if (keys?.length === 1 && keys[0] === "sample" && FLOW_DRY_RUN_SAMPLES.includes(body!["sample"] as FlowDryRunSample)) {
      input = { sample: body!["sample"] as FlowDryRunSample };
    } else if (keys?.length === 1 && keys[0] === "eventId" && typeof body!["eventId"] === "string" && /^[0-9a-f-]{36}$/.test(body!["eventId"])) {
      input = { eventId: body!["eventId"] };
    }
    if (!input) {
      return reply.code(400).send({ error: `Body must be { "sample": ${FLOW_DRY_RUN_SAMPLES.map(name => `"${name}"`).join(" | ")} } or { "eventId": "<event id>" }.` });
    }
    if (!deps.engine) return reply.code(503).send({ error: "The flow engine is not running." });
    try {
      return { run: await deps.engine.dryRun(id(request), input) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete("/api/v1/flows/:id", async (request: any, reply: any) => {
    const actor = await requireAdmin(request, reply);
    if (!actor) return;
    try {
      return await deps.store.remove(id(request), actor);
    } catch (error) {
      return fail(reply, error);
    }
  });
}
