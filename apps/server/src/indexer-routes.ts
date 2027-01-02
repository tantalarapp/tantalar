/**
 * HTTP surface: /api/v1/indexers — add, list/get, edit,
 * test, enable, and delete. Administrator sessions only;
 * mutations also check CSRF.
 * Indexer records are redacted — an apikey is never returned by any route.
 */
import type { FastifyInstance } from "fastify";
import { Type } from "@sinclair/typebox";
import { MAX_GRAB_WINDOW_MS } from "./indexer-grabs.js";
import { IndexerSettingsService } from "./indexer-settings.js";

export interface IndexerDeps {
  service: IndexerSettingsService;
  requireAdmin: (
    request: unknown,
    reply: unknown,
  ) => Promise<{ userId: string; role: string } | null>;
  csrfOk: (request: { method?: string; headers?: Record<string, unknown> }) => boolean;
}

const LimitsBody = Type.Object({
  automaticPerHour: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
  automaticPerDay: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
  spacingSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
  repeatHours: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
  recoveryMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
  checkNewUploads: Type.Optional(Type.Boolean()),
  // Only an open page of an older version sends this.
  feedShare: Type.Optional(Type.Integer({ minimum: 0, maximum: 90 })),
  maxSearchesPerWindow: Type.Optional(Type.Integer({ minimum: 0 })),
  windowMs: Type.Optional(Type.Integer({ minimum: 0 })),
  maxGrabsPerWindow: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
  grabWindowMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: MAX_GRAB_WINDOW_MS })),
  retentionDays: Type.Optional(Type.Integer({ minimum: 0 })),
});
const SearchModesBody = Type.Object({
  interactive: Type.Optional(Type.Boolean()),
  automatic: Type.Optional(Type.Boolean()),
});
const CategoriesBody = Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 100 });
const TagsBody = Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { maxItems: 20 });

const ProtocolBody = Type.Union([Type.Literal("torznab"), Type.Literal("newznab"), Type.Literal("site")]);
const SiteFileBody = Type.String({ minLength: 1, maxLength: 256 * 1024 });
const SiteValuesBody = Type.Record(Type.String({ maxLength: 100 }), Type.Union([Type.String({ maxLength: 500 }), Type.Boolean()]));

const AddBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  protocol: ProtocolBody,
  baseUrl: Type.String({ minLength: 1 }),
  documentationUrl: Type.Optional(Type.String({ maxLength: 2_000 })),
  apiKey: Type.Optional(Type.String()),
  siteFile: Type.Optional(SiteFileBody),
  siteValues: Type.Optional(SiteValuesBody),
  priority: Type.Optional(Type.Number()),
  enabled: Type.Optional(Type.Boolean()),
  searchModes: Type.Optional(SearchModesBody),
  categories: Type.Optional(CategoriesBody),
  tags: Type.Optional(TagsBody),
  limits: Type.Optional(LimitsBody),
});
const UpdateBody = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  protocol: Type.Optional(ProtocolBody),
  baseUrl: Type.Optional(Type.String({ minLength: 1 })),
  documentationUrl: Type.Optional(Type.String({ maxLength: 2_000 })),
  apiKey: Type.Optional(Type.String()),
  siteFile: Type.Optional(SiteFileBody),
  siteValues: Type.Optional(SiteValuesBody),
  priority: Type.Optional(Type.Number()),
  enabled: Type.Optional(Type.Boolean()),
  searchModes: Type.Optional(SearchModesBody),
  categories: Type.Optional(CategoriesBody),
  tags: Type.Optional(TagsBody),
  limits: Type.Optional(LimitsBody),
});
const DraftBody = Type.Object({
  id: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  protocol: ProtocolBody,
  baseUrl: Type.String({ minLength: 1 }),
  apiKey: Type.Optional(Type.String()),
  siteFile: Type.Optional(SiteFileBody),
  siteValues: Type.Optional(SiteValuesBody),
});
const InspectBody = Type.Object({ siteFile: SiteFileBody });
const EnabledBody = Type.Object({ enabled: Type.Boolean() });

interface Req {
  body?: unknown;
  params?: unknown;
}

function statusOf(err: unknown): number {
  if (err && typeof err === "object" && "statusCode" in err) {
    const code = (err as { statusCode?: number }).statusCode;
    if (typeof code === "number") return code;
  }
  return 500;
}

const idOf = (request: Req): string =>
  String((request.params as { id?: string } | undefined)?.["id"] ?? "");

export function registerIndexerRoutes(app: FastifyInstance, deps: IndexerDeps): void {
  app.get("/api/v1/indexers", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    return { indexers: await deps.service.list() };
  });

  app.post("/api/v1/indexers", { schema: { body: AddBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    try {
      const indexer = await deps.service.add(request.body as never);
      return reply.code(201).send({ indexer });
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Read a site file for the form. Nothing is saved, and no request goes to the site.
  app.post("/api/v1/indexers/site-file", { schema: { body: InspectBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    try {
      return { site: await deps.service.inspectSiteFile((request.body as { siteFile: string }).siteFile) };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Test the settings of an open form. Nothing of the form is saved.
  app.post("/api/v1/indexers/test", { schema: { body: DraftBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    try {
      return await deps.service.testDraft(request.body as never);
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  app.get("/api/v1/indexers/:id", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    try {
      return { indexer: await deps.service.get(idOf(request)) };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Requests, outcomes and the next search of recent titles for one indexer.
  app.get("/api/v1/indexers/:id/activity", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    try {
      return await deps.service.activity(idOf(request));
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  app.patch("/api/v1/indexers/:id", { schema: { body: UpdateBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    try {
      return { indexer: await deps.service.update(idOf(request), request.body as never) };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  app.delete("/api/v1/indexers/:id", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    try {
      await deps.service.delete(idOf(request));
      return reply.code(204).send();
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Test connection: real caps probe against the provider.
  app.post("/api/v1/indexers/:id/test", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    try {
      return await deps.service.test(idOf(request));
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Enable / disable one indexer.
  app.put("/api/v1/indexers/:id/enabled", { schema: { body: EnabledBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    const body = request.body as { enabled: boolean };
    try {
      return { indexer: await deps.service.setEnabled(idOf(request), body.enabled) };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });
}
