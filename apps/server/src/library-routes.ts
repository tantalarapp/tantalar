/**
 * HTTP surface: /api/v1/libraries.
 *
 * Guard chain (wired by http.ts, same discipline as admin routes):
 *  - every route requires authentication;
 *  - ALL mutations are admin-only and CSRF-checked for cookie sessions;
 *  - a viewer reads only the granted libraries, without folder paths;
 *  - the files of the libraries are admin-only.
 *
 * Removal semantics mirror the service: DELETE /libraries/:id removes only
 * the definition; media deletion is a separate POST .../media/delete with
 * explicit { confirmDelete: true }.
 */
import type { FastifyInstance } from "fastify";
import { Type } from "@sinclair/typebox";
import { fileBluRayRemux, remuxField, type FileSource } from "./file-sources.js";
import { fileVideoCodec, type MediaProbeDetail } from "./media-probe.js";
import { LibraryError, type LibraryService } from "./library.js";
import { browseFolders, FolderBrowseError, mediaRootsFromEnv } from "./library-folders.js";
import type { LibraryScans } from "./library-scans.js";
import type { CatalogRematch, RematchStatus } from "./catalog-rematch.js";

export interface LibraryDeps {
  service: LibraryService;
  /** Cached ffprobe streams of a catalog file. */
  probeDetail?: (fileId: string) => MediaProbeDetail | undefined;
  /** What the release name of the import said about this file. */
  importedSource?: (fileId: string) => FileSource | undefined;
  requireUser: (
    request: unknown,
    reply: unknown,
  ) => Promise<{ userId: string; role: string; isApiKey?: boolean } | null>;
  requireAdmin: (
    request: unknown,
    reply: unknown,
  ) => Promise<{ userId: string; role: string } | null>;
  /** Admin session, or an API key holding the named library scope. */
  requireLibraryScope?: (
    request: unknown,
    reply: unknown,
    scope: "library.read" | "library.write",
  ) => Promise<{ userId: string; role: string; isApiKey: boolean } | null>;
  /** Library IDs that an administrator granted to this user. */
  grantedLibraries: (userId: string) => Promise<readonly string[]>;
  csrfOk: (request: { method?: string; headers?: Record<string, unknown> }) => boolean;
  /** Trusted folders the admin folder browser may list. Default: TANTALAR_MEDIA_ROOTS or /media. */
  mediaRoots?: () => readonly string[];
  /** Background scans. Absent when the server runs without a scheduler. */
  scans?: LibraryScans;
  /** Writes an entry about a library to the audit log. */
  audit?: (userId: string, action: string, libraryId: string, detail: Record<string, unknown>) => Promise<void>;
  /** Admin retry of automatic matching. Absent without a kernel. */
  rematch?: Pick<CatalogRematch, "status" | "start">;
}

const LibraryFields = {
  name: Type.String({ minLength: 1, maxLength: 120 }),
  rootPath: Type.String({ minLength: 1 }),
  kind: Type.Union([Type.Literal("series"), Type.Literal("movie"), Type.Literal("mixed")]),
};
/** `scan: true` starts a background scan after the library is saved. */
const CreateBody = Type.Object({ ...LibraryFields, scan: Type.Optional(Type.Boolean()) });
const EditBody = Type.Partial(Type.Object(LibraryFields));
const EnabledBody = Type.Object({ enabled: Type.Boolean() });
const MediaDeleteBody = Type.Object({ confirmDelete: Type.Boolean() });

interface Req {
  body?: unknown;
  params?: unknown;
  query?: Record<string, string | undefined>;
}

function statusOf(err: unknown): number {
  if (err instanceof LibraryError) return err.statusCode;
  const code = (err as { statusCode?: number }).statusCode;
  return typeof code === "number" ? code : 500;
}

const SCAN_RUNNING = "A scan of this library is running. Wait for it to finish, then try again.";

export function registerLibraryRoutes(app: FastifyInstance, deps: LibraryDeps): void {
  const id = (request: Req): string => String((request.params as { id?: string } | undefined)?.["id"] ?? "");
  /** Removing a library or changing its root or type is unsafe while a scan runs. */
  const scanRunning = async (libraryId: string): Promise<boolean> =>
    deps.scans ? deps.scans.isRunning(libraryId) : deps.service.isBusy(libraryId);

  const mediaLabels = (file: { fileId: string; path: string }) => {
    const videoCodec = fileVideoCodec(deps.probeDetail?.(file.fileId), file.path, deps.importedSource?.(file.fileId)?.videoCodec);
    return { ...(videoCodec ? { videoCodec } : {}), ...remuxField(fileBluRayRemux(deps.importedSource?.(file.fileId), file.path)) };
  };

  const requireScope = (request: unknown, reply: unknown, scope: "library.read" | "library.write") =>
    deps.requireLibraryScope
      ? deps.requireLibraryScope(request, reply, scope)
      : deps.requireAdmin(request, reply).then((auth) => (auth ? { ...auth, isApiKey: false } : null));

  /** An administrator sees each library. An API key with library.read sees all libraries without folder paths. A viewer sees granted, enabled ones without folder paths. */
  const visibleLibraries = async (auth: { userId: string; role: string; isApiKey?: boolean }) => {
    const libraries = await deps.service.list();
    if (auth.role === "admin") return libraries;
    if (auth.isApiKey) return libraries.map(({ rootPath: _rootPath, ...library }) => library);
    const granted = new Set(await deps.grantedLibraries(auth.userId));
    return libraries.filter(library => library.enabled && granted.has(library.id)).map(({ rootPath: _rootPath, ...library }) => library);
  };
  /** A library that the user may not see answers like one that does not exist. */
  const visibleLibrary = async (auth: { userId: string; role: string; isApiKey?: boolean }, libraryId: string) => {
    const library = (await visibleLibraries(auth)).find(entry => entry.id === libraryId);
    if (!library) throw Object.assign(new Error("unknown library"), { statusCode: 404 });
    return library;
  };

  app.get("/api/v1/libraries", async (request: any, reply: any) => {
    const auth = await deps.requireUser(request, reply);
    if (!auth) return;
    return { libraries: await visibleLibraries(auth) };
  });

  app.post("/api/v1/libraries", { schema: { body: CreateBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    const { scan, ...body } = request.body as { name: string; rootPath: string; kind: "series" | "movie" | "mixed"; scan?: boolean };
    let record;
    try {
      record = await deps.service.create(body);
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
    if (!scan || !deps.scans) return reply.code(201).send({ library: record });
    // The library is saved. A scan that cannot start is reported, not an error.
    try {
      return reply.code(201).send({ library: record, scan: (await deps.scans.start(record.id)).scan });
    } catch (err) {
      request.log?.warn?.({ err, libraryId: record.id }, "library scan did not start after create");
      return reply.code(201).send({ library: record, scanError: "Tantalar saved the library but could not start its scan. Start the scan again." });
    }
  });

  app.get("/api/v1/libraries/:id", async (request: any, reply: any) => {
    const auth = await deps.requireUser(request, reply);
    if (!auth) return;
    try {
      return { library: await visibleLibrary(auth, id(request)) };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  app.patch("/api/v1/libraries/:id", { schema: { body: EditBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    const patch = request.body as { rootPath?: string; kind?: string };
    if ((patch.rootPath !== undefined || patch.kind !== undefined) && (await scanRunning(id(request)))) {
      return reply.code(409).send({ error: SCAN_RUNNING, code: "scan_running" });
    }
    try {
      const library = await deps.service.edit(id(request), request.body as Record<string, never>);
      return { library };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  app.put("/api/v1/libraries/:id/enabled", { schema: { body: EnabledBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    const body = request.body as { enabled: boolean };
    try {
      return { library: await deps.service.setEnabled(id(request), body.enabled) };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Removal NEVER deletes media; the response states that explicitly.
  app.delete("/api/v1/libraries/:id", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    if (await scanRunning(id(request))) return reply.code(409).send({ error: SCAN_RUNNING, code: "scan_running" });
    try {
      return await deps.service.remove(id(request));
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Explicit media deletion — the ONLY path that touches files on disk.
  app.post("/api/v1/libraries/:id/media/delete", { schema: { body: MediaDeleteBody } }, async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    const body = request.body as { confirmDelete: boolean };
    if (await scanRunning(id(request))) return reply.code(409).send({ error: SCAN_RUNNING, code: "scan_running" });
    try {
      return await deps.service.removeMedia(id(request), body.confirmDelete);
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Admin folder browser for choosing a library root. Lists directories only,
  // and only below the trusted media roots (see library-folders.ts).
  app.get("/api/v1/libraries/folders", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    const path = request.query?.["path"];
    const search = request.query?.["q"];
    if ((path !== undefined && typeof path !== "string") || (search !== undefined && typeof search !== "string")) {
      return reply.code(400).send({ error: "Send one path and one search.", code: "invalid_path" });
    }
    const roots = deps.mediaRoots?.() ?? mediaRootsFromEnv(process.env["TANTALAR_MEDIA_ROOTS"]);
    try {
      return await browseFolders(roots, path, search);
    } catch (err) {
      if (err instanceof FolderBrowseError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code });
      }
      request.log?.error?.({ err }, "library folder browse failed");
      return reply.code(500).send({ error: "Tantalar could not list folders.", code: "unavailable" });
    }
  });

  app.get("/api/v1/libraries/validate", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    try {
      // `scope=root`: check the root folders only, without a check of each catalogued file.
      const rootOnly = request.query?.["scope"] === "root";
      return { results: await deps.service.validate(request.query?.["libraryId"], undefined, { rootOnly }) };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  app.post("/api/v1/libraries/:id/rescan", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    try {
      const { missing: _missing, ...result } = await deps.service.rescan(id(request));
      return result;
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Background scan: returns after the run record exists, never after the scan.
  // `removeMissingTitles` is the `list` of missing files that the administrator saw and confirmed as deleted.
  app.post("/api/v1/libraries/:id/scan", async (request: any, reply: any) => {
    const auth = await requireScope(request, reply, "library.write");
    if (!auth) return;
    if (!auth.isApiKey && !deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    if (!deps.scans) return reply.code(503).send({ error: "Background scans are not available on this server." });
    const list: unknown = request.body?.removeMissingTitles;
    if (auth.isApiKey && list !== undefined) {
      return reply.code(403).send({ error: "administrator access required to remove missing titles" });
    }
    if (list !== undefined && (typeof list !== "string" || !list)) return reply.code(400).send({ error: "removeMissingTitles must be the list of a scan." });
    try {
      const last = list === undefined ? undefined : await deps.scans.status(id(request));
      if (last && last.state !== "running" && last.missing?.list !== list) return reply.code(409).send({ error: "The list of missing titles changed. Look at the new list." });
      const result = await deps.scans.start(id(request), list);
      if (last && result.started) await deps.audit?.(auth.userId, "library.missing-titles.removed", id(request), { titles: last.missing?.titles });
      else if (auth.isApiKey && result.started) await deps.audit?.(auth.userId, "library.scan.started", id(request), {});
      return reply.code(202).send(result);
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  /** Latest scan of each library. Admin or library.read key; error details are omitted for API keys. */
  app.get("/api/v1/libraries/scans", async (request: any, reply: any) => {
    const auth = await requireScope(request, reply, "library.read");
    if (!auth) return;
    if (!deps.scans) return { scans: [] };
    const scans = await deps.scans.list();
    if (!auth.isApiKey) return { scans };
    return {
      scans: scans.map(({ error: _error, ...scan }) => ({
        ...scan,
        error: _error ? "Scan failed. Check Library settings for details." : null,
      })),
    };
  });

  app.get("/api/v1/libraries/:id/free-space", async (request: any, reply: any) => {
    const auth = await deps.requireUser(request, reply);
    if (!auth) return;
    try {
      await visibleLibrary(auth, id(request)); // 404 when unknown
      return deps.service.freeSpace(id(request));
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Retry automatic matching of unmatched files in enabled libraries. Administrators only.
  // Anchor the browser countdown to the same clock as the retry deadline.
  const progress = (status: RematchStatus) => status.state === "running" ? { ...status, serverNow: Date.now() } : status;
  app.get("/api/v1/catalog/rematch", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.rematch) return reply.code(503).send({ error: "Matching retry is unavailable." });
    return progress(await deps.rematch.status(request.query.progress !== "1"));
  });

  app.post("/api/v1/catalog/rematch", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    if (!deps.csrfOk(request)) return reply.code(403).send({ error: "csrf required" });
    if (!deps.rematch) return reply.code(503).send({ error: "Matching retry is unavailable." });
    const { started, status } = await deps.rematch.start();
    return reply.code(started ? 202 : 200).send(progress(status));
  });

  // One catalog file, so a file issue can open the same match pane as the file grid.
  // API keys with library.read receive metadata without raw host file paths.
  app.get("/api/v1/catalog/items/:fileId", async (request: any, reply: any) => {
    const auth = await requireScope(request, reply, "library.read");
    if (!auth) return;
    try {
      const record = await deps.service.catalogFile((request.params as { fileId: string }).fileId);
      const { sourceHash: _sourceHash, path: rawPath, ...rest } = record;
      return { item: { ...rest, ...(auth.isApiKey ? {} : { path: rawPath }), ...mediaLabels(record), matched: !record.itemKey.startsWith("existing:") } };
    } catch (err) {
      return reply.code(statusOf(err)).send({ error: (err as Error).message });
    }
  });

  // Each row has a file name and a folder path. Administrators only.
  app.get("/api/v1/catalog", async (request: any, reply: any) => {
    const auth = await deps.requireAdmin(request, reply);
    if (!auth) return;
    return { items: (await deps.service.catalogList(request.query?.["libraryId"])).map(record => ({ ...record, ...mediaLabels(record) })) };
  });
}
