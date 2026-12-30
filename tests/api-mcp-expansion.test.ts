/**
 * End-to-end tests for expanded REST API key scopes and MCP domain tools:
 *  - library.read / library.write (browse, scans, no host paths, no missing-title pruning)
 *  - acquisition.read / acquisition.write (search, managed add/update, releases, no deletion/settings)
 *  - queue.read / queue.write (no deleteDataFiles for API keys or MCP)
 *  - serving.read / serving.write (history, upcoming, resume, watch-state; no stream URLs)
 *  - defense-in-depth: core re-verifies plugin identity, active key scopes, and mutation gate
 *  - fail-closed boundaries: admin routes, viewer cookie precedence, network ticket spoofing
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_KEY_SCOPES, CapabilityNames } from "@tantalar/contracts";
import { DownloadJobStore } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { availablePort } from "./support/local-port.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const CLIENT = "dev.tantalar.plugin.torrent-native";

async function mcpRpc(
  endpoint: string,
  method: string,
  params: Record<string, unknown> = {},
  key?: string,
): Promise<{ status: number; body: any }> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "x-tantalar-key": key } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe("Expanded REST API key scopes and MCP domain tools", () => {
  let kernel: Kernel;
  let address: string;
  let mcpPort: number;
  let mcpEndpoint: string;
  let dir: string;
  let mediaRoot: string;
  let adminHeaders: Record<string, string>;
  let viewerHeaders: Record<string, string>;
  let viewerId: string;
  let libraryId: string;
  let fileId: string;
  let jobId: string;
  const clientCalls: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const managedMovies = new Map<string, Record<string, unknown>>();
  const watchUpdates: Array<{ op: string; payload: Record<string, unknown> }> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tantalar-api-mcp-"));
    mediaRoot = join(dir, "movies");
    mkdirSync(mediaRoot, { recursive: true });
    mcpPort = await availablePort();
    mcpEndpoint = `http://127.0.0.1:${mcpPort}/`;

    kernel = await boot({
      env: {},
      skipConfigPlugins: true,
      cliOverrides: {
        server: { port: 0 },
        database: { dialect: "sqlite", sqlite: { path: join(dir, "app.db") } },
        mcp: {
          http: { enabled: true, bind: "127.0.0.1", port: mcpPort, tlsViaProxy: false },
          mutatingToolsEnabled: false,
          limits: { timeoutMs: 10_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 1000 },
        },
      },
    });

    // Fixture domain providers (no live external services).
    kernel.container.register({
      pluginId: "dev.tantalar.plugin.metadata-tmdb-tvdb",
      capability: CapabilityNames.MetadataProvider,
      invoke: async (op, payload) => {
        if (op === "search") {
          return {
            candidates: [{
              kind: "movie",
              externalId: "tmdb-9001",
              provider: "tmdb",
              name: "Sample Orbit",
              year: 2024,
              overview: "A fixture science-fiction film.",
              releaseDate: "2024-05-01",
            }],
          };
        }
        if (op === "details") {
          return {
            found: true,
            metadata: {
              kind: "movie",
              externalId: String(payload.externalId ?? "tmdb-9001"),
              provider: "tmdb",
              locale: "en-US",
              fetchedAt: "2026-12-29T00:00:00.000Z",
              source: "fixture",
              name: String(payload.name ?? "Sample Orbit"),
              year: 2024,
              overview: "A fixture science-fiction film.",
              releaseDate: "2024-05-01",
              genres: ["Science Fiction"],
            },
          };
        }
        if (op === "popular") return { candidates: [] };
        return {};
      },
    });

    kernel.container.register({
      pluginId: "dev.tantalar.plugin.movies",
      capability: "dev.tantalar.capability.automation.movies",
      invoke: async (op, payload) => {
        if (op === "list-movies") return { movies: [...managedMovies.values()] };
        if (op === "get-movie") {
          const item = managedMovies.get(String(payload.movieId));
          if (!item) throw new Error("unknown movie");
          return item;
        }
        if (op === "add-movie") {
          const movieId = `movie-${String(payload.externalId ?? "1")}`;
          const created = !managedMovies.has(movieId);
          if (created) {
            managedMovies.set(movieId, {
              movieId,
              title: payload.title,
              year: payload.year ?? 2024,
              provider: payload.provider,
              externalId: payload.externalId,
              monitored: payload.monitored !== false,
              acquisitionState: "wanted",
              profile: payload.profile,
              destinationLibraryId: payload.destinationLibraryId,
              minimumAvailability: payload.minimumAvailability ?? "released",
            });
          }
          return { movieId, created };
        }
        if (op === "update-movie") {
          const movieId = String(payload.movieId);
          const item = managedMovies.get(movieId);
          if (!item) throw new Error("unknown movie");
          Object.assign(item, payload);
          return { updated: true };
        }
        if (op === "wanted") return { wanted: [] };
        return {};
      },
    });

    kernel.container.register({
      pluginId: "dev.tantalar.plugin.series",
      capability: "dev.tantalar.capability.automation.series",
      invoke: async (op) => {
        if (op === "list-series") return { series: [] };
        if (op === "wanted") return { wanted: [] };
        throw new Error("unknown series");
      },
    });

    kernel.container.register({
      pluginId: CLIENT,
      capability: CapabilityNames.DownloadClient,
      invoke: async (op, payload) => {
        clientCalls.push({ op, payload });
        return {};
      },
    });

    kernel.container.register({
      pluginId: "dev.tantalar.plugin.serving",
      capability: "dev.tantalar.capability.serving",
      invoke: async (op, payload) => {
        if (op === "set-viewer") return { revision: "rev-1" };
        if (op === "history") {
          return {
            history: [{
              fileId,
              title: "Sample Film",
              watched: false,
              positionMs: 12_000,
              durationMs: 6_000_000,
            }],
          };
        }
        if (op === "resume-point") {
          return { fileId, positionMs: 12_000, durationMs: 6_000_000, watched: false };
        }
        if (op === "set-watched" || op === "set-resume") {
          watchUpdates.push({ op, payload });
          return { ok: true, ...payload };
        }
        if (op === "browse") return { items: [] };
        return {};
      },
    });

    // Mount the real MCP plugin via supervisor using its manifest.
    const manifest = JSON.parse(
      await (await import("node:fs/promises")).readFile("plugins/mcp-server/manifest.json", "utf8"),
    );
    await kernel.supervisor.mount(manifest, {
      http: { enabled: true, bind: "127.0.0.1", port: mcpPort, tlsViaProxy: false },
      mutatingToolsEnabled: false,
      limits: { timeoutMs: 10_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 1000 },
    }, "plugins/mcp-server/manifest.json");

    address = await kernel.listen("127.0.0.1", 0);

    await kernel.auth.createUser("admin", "password-admin-1", "admin");
    viewerId = await kernel.auth.createUser("viewer", "password-viewer-1", "viewer");

    const signIn = async (username: string, password: string) => {
      const login = await fetch(`${address}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const cookies = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
      const data = (await login.json()) as { csrfToken: string };
      return { cookie: cookies.join("; "), "x-csrf-token": data.csrfToken };
    };
    adminHeaders = await signIn("admin", "password-admin-1");
    viewerHeaders = await signIn("viewer", "password-viewer-1");

    // Seed one library, one catalog file, and one download job.
    const libRes = await fetch(`${address}/api/v1/libraries`, {
      method: "POST",
      headers: { "content-type": "application/json", ...adminHeaders },
      body: JSON.stringify({ name: "Fixture Movies", rootPath: mediaRoot, kind: "movie" }),
    });
    expect(libRes.status).toBe(201);
    libraryId = ((await libRes.json()) as { library: { id: string } }).library.id;

    fileId = "file-fixture-1";
    await kernel.db.insertInto("media_catalog").values({
      fileId,
      libraryId,
      itemKey: "movie-fixture-1",
      versionId: "default",
      path: join(mediaRoot, "Sample Film (2024).mkv"),
      quality: "1080p",
      method: "existing",
      sourceHash: "hash-fixture-1",
      importedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).execute();

    // Grant viewer access to the seeded library.
    await kernel.db.insertInto("ui_preferences").values({
      userId: `libaccess:${viewerId}`,
      preferences: JSON.stringify({ libraryIds: [libraryId] }),
      updatedAt: new Date().toISOString(),
    }).execute();

    const jobStore = new DownloadJobStore(kernel.db);
    const createdJob = await jobStore.create({
      itemKey: "movie-fixture-1",
      title: "Sample Film 1080p",
      source: "torrent",
      providerPluginId: CLIENT,
      providerJobId: "dl-1",
      sourceRef: `sha256:${"b".repeat(64)}`,
    });
    await jobStore.updateProgress(createdJob.record.jobId, { state: "downloading" });
    jobId = createdJob.record.jobId;
  }, 30_000);

  afterAll(async () => {
    try {
      await kernel?.shutdown();
    } finally {
      cleanupTempDirectories();
    }
  });

  const createKey = async (name: string, scopes: readonly string[]) => {
    const res = await fetch(`${address}/api/v1/api-keys`, {
      method: "POST",
      headers: { "content-type": "application/json", ...adminHeaders },
      body: JSON.stringify({ name, scopes, expiresAt: null }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as { key: { id: string; scopes: string[] }; secret: string };
  };

  it("allows creating keys with every canonical scope and enforces REST boundaries", async () => {
    const allKey = await createKey("all-scopes", API_KEY_SCOPES);
    expect(allKey.key.scopes).toEqual([...API_KEY_SCOPES]);
    const auth = { authorization: `Bearer ${allKey.secret}` };

    // Library reads omit host paths.
    const libs = await fetch(`${address}/api/v1/libraries`, { headers: auth });
    expect(libs.status).toBe(200);
    const libsJson = (await libs.json()) as { libraries: Array<Record<string, unknown>> };
    expect(libsJson.libraries).toHaveLength(1);
    expect(libsJson.libraries[0]).not.toHaveProperty("rootPath");

    const page = await fetch(`${address}/api/v1/catalog/page?page=1&pageSize=10`, { headers: auth });
    expect(page.status).toBe(200);
    const pageJson = (await page.json()) as { items: Array<Record<string, unknown>> };
    expect(pageJson.items).toHaveLength(1);
    expect(pageJson.items[0]).not.toHaveProperty("path");

    // Library scan allowed without removeMissingTitles, refused with it.
    const prune = await fetch(`${address}/api/v1/libraries/${libraryId}/scan`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ removeMissingTitles: "some-list" }),
    });
    expect(prune.status).toBe(403);

    const scan = await fetch(`${address}/api/v1/libraries/${libraryId}/scan`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({}),
    });
    expect(scan.status).toBe(202);

    // Queue write refuses deleteDataFiles: true for API keys.
    const delFiles = await fetch(`${address}/api/v1/queue/${jobId}/actions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ action: "remove", deleteDataFiles: true }),
    });
    expect(delFiles.status).toBe(403);

    // Forbidden admin and destructive routes remain closed even with all scopes.
    for (const [method, path, body] of [
      ["GET", "/api/v1/users"],
      ["GET", "/api/v1/api-keys"],
      ["GET", "/api/v1/system/configuration"],
      ["DELETE", `/api/v1/libraries/${libraryId}`],
      ["POST", `/api/v1/libraries/${libraryId}/media/delete`, { confirmDelete: true }],
      ["PUT", "/api/v1/mcp/config", {
        http: { enabled: true, bind: "127.0.0.1", port: mcpPort, tlsViaProxy: false },
        mutatingToolsEnabled: true,
        limits: { timeoutMs: 10_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 1000 },
      }],
    ] as const) {
      const res = await fetch(`${address}${path}`, {
        method,
        headers: { ...(body ? { "content-type": "application/json" } : {}), ...auth },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect([401, 403], `${method} ${path}`).toContain(res.status);
    }

    // Viewer session cookie decides first: adding an API key header never elevates a viewer.
    const viewerEscalation = await fetch(`${address}/api/v1/acquisition/managed`, {
      headers: { ...viewerHeaders, ...auth },
    });
    expect(viewerEscalation.status).toBe(403);

    // Spoofing the internal ticket header over a real TCP socket is rejected.
    const spoofed = await fetch(`${address}/api/v1/libraries`, {
      headers: { "x-tantalar-internal-ticket": "0".repeat(64) },
    });
    expect(spoofed.status).toBe(401);

    // B1 regression: a plugins.invoke key cannot invoke core MCP bridge capabilities or spoof actorKeyId.
    const invokerKey = await createKey("plugins-invoker-only", ["plugins.invoke"]);
    const mcpBridgeSpoof = await fetch(
      `${address}/api/v1/plugins/core/capabilities/${CapabilityNames.McpLibraryRead}/list`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${invokerKey.secret}` },
        body: JSON.stringify({ requesterPluginId: "dev.tantalar.plugin.mcp", actorKeyId: allKey.key.id }),
      },
    );
    expect(mcpBridgeSpoof.status).toBe(403);

    const mcpActivitySpoof = await fetch(
      `${address}/api/v1/plugins/core/capabilities/${CapabilityNames.McpActivityRead}/query`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${invokerKey.secret}` },
        body: JSON.stringify({ limit: 10 }),
      },
    );
    expect(mcpActivitySpoof.status).toBe(403);

    // N1 regression: an admin cookie request without x-csrf-token cannot bypass CSRF with a dummy Authorization header.
    const csrfBypass = await fetch(`${address}/api/v1/libraries/${libraryId}/scan`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: adminHeaders.cookie,
        authorization: "Bearer not-a-key",
      },
      body: JSON.stringify({}),
    });
    expect(csrfBypass.status).toBe(403);
  });

  it("enforces read-only defaults and scopes over MCP, then allows scoped writes when the mutation gate is enabled", async () => {
    const readOnly = await createKey("mcp-reader", ["library.read", "acquisition.read", "queue.read", "serving.read"]);
    const limited = await createKey("mcp-events-only", ["events.read"]);
    const writer = await createKey("mcp-writer", [
      "library.read",
      "library.write",
      "acquisition.read",
      "acquisition.write",
      "queue.read",
      "queue.write",
      "serving.read",
      "serving.write",
    ]);

    // 1. Default posture: mutatingToolsEnabled = false -> tools/list hides write tools.
    const listOff = await mcpRpc(mcpEndpoint, "tools/list", {}, readOnly.secret);
    const namesOff = (listOff.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(namesOff).toContain("dev.tantalar.mcp.library.list");
    expect(namesOff).toContain("dev.tantalar.mcp.acquisition.search");
    expect(namesOff).toContain("dev.tantalar.mcp.queue.list");
    expect(namesOff).toContain("dev.tantalar.mcp.serving.history");
    expect(namesOff).not.toContain("dev.tantalar.mcp.library.scan");
    expect(namesOff).not.toContain("dev.tantalar.mcp.queue.action");
    expect(namesOff).not.toContain("dev.tantalar.mcp.acquisition.managed.add");
    expect(namesOff).not.toContain("dev.tantalar.mcp.serving.watch-state");

    // 2. Read tools succeed with matching scope and strip host paths / stream URLs.
    const libList = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.library.list", arguments: {} }, readOnly.secret);
    const libData = JSON.parse(libList.body.result.content[0].text);
    expect(libData.libraries).toHaveLength(1);
    expect(libData.libraries[0].name).toBe("Fixture Movies");
    expect(libList.body.result.content[0].text).not.toContain(mediaRoot);

    const browse = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.library.browse", arguments: { page: 1, pageSize: 10 } }, readOnly.secret);
    expect(JSON.parse(browse.body.result.content[0].text).items).toHaveLength(1);
    expect(browse.body.result.content[0].text).not.toContain(mediaRoot);

    const search = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.acquisition.search", arguments: { query: "Orbit", kind: "movie" } }, readOnly.secret);
    expect(JSON.parse(search.body.result.content[0].text).candidates[0].externalId).toBe("tmdb-9001");

    const queueList = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.queue.list", arguments: {} }, readOnly.secret);
    expect(JSON.parse(queueList.body.result.content[0].text).jobs).toHaveLength(1);

    const history = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.serving.history", arguments: { viewerId } }, readOnly.secret);
    expect(JSON.parse(history.body.result.content[0].text).history[0].fileId).toBe(fileId);
    expect(history.body.result.content[0].text).not.toContain("/api/v1/stream");

    // 3. Out-of-scope read is refused.
    const forbiddenRead = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.library.list", arguments: {} }, limited.secret);
    expect(forbiddenRead.body.error?.message).toBe("insufficient scope");

    // 4. Write tool call is refused while mutation gate is off, even with write scopes.
    const blockedWrite = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.library.scan", arguments: { libraryId } }, writer.secret);
    expect(blockedWrite.body.error?.code).toBe(-32003);
    expect(blockedWrite.body.error?.message).toBe("mutating tools are disabled");

    // 5. Core bridge defense-in-depth rejects non-MCP plugin callers.
    await expect(
      kernel.container.resolve(CapabilityNames.McpLibraryRead).invoke("list", {
        requesterPluginId: "dev.tantalar.plugin.other",
        actorKeyId: readOnly.key.id,
      }),
    ).rejects.toThrow(/access denied/i);

    // 6. Enable the global mutation gate via Control API (admin session).
    const enableRes = await fetch(`${address}/api/v1/mcp/config`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...adminHeaders },
      body: JSON.stringify({
        http: { enabled: true, bind: "127.0.0.1", port: mcpPort, tlsViaProxy: false },
        mutatingToolsEnabled: true,
        limits: { timeoutMs: 10_000, maxResultBytes: 1_048_576, rateLimitPerMinute: 1000 },
      }),
    });
    expect(enableRes.status, await enableRes.clone().text()).toBe(200);

    // tools/list now advertises mutating tools.
    const listOn = await mcpRpc(mcpEndpoint, "tools/list", {}, writer.secret);
    const namesOn = (listOn.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(namesOn).toContain("dev.tantalar.mcp.library.scan");
    expect(namesOn).toContain("dev.tantalar.mcp.acquisition.managed.add");
    expect(namesOn).toContain("dev.tantalar.mcp.queue.action");
    expect(namesOn).toContain("dev.tantalar.mcp.serving.watch-state");

    // Read-only key still cannot invoke mutating tools.
    const readOnlyMutate = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.library.scan", arguments: { libraryId } }, readOnly.secret);
    expect(readOnlyMutate.body.error?.message).toBe("insufficient scope");

    // Invalid params return -32602.
    const badWatch = await mcpRpc(mcpEndpoint, "tools/call", { name: "dev.tantalar.mcp.serving.watch-state", arguments: { viewerId, fileId } }, writer.secret);
    expect(badWatch.body.error?.code).toBe(-32602);

    // Scoped write key can add & update a managed movie, pause a download, scan a library, and set watch state.
    const addMovie = await mcpRpc(mcpEndpoint, "tools/call", {
      name: "dev.tantalar.mcp.acquisition.managed.add",
      arguments: { kind: "movie", externalId: "tmdb-9001", provider: "tmdb", title: "Sample Orbit", destinationLibraryId: libraryId },
    }, writer.secret);
    expect(addMovie.body.result.isError).toBeUndefined();
    const added = JSON.parse(addMovie.body.result.content[0].text);
    expect(added.created).toBe(true);
    expect(added.item.id).toBe("movie-tmdb-9001");

    const updateMovie = await mcpRpc(mcpEndpoint, "tools/call", {
      name: "dev.tantalar.mcp.acquisition.managed.update",
      arguments: { kind: "movie", id: "movie-tmdb-9001", monitored: false },
    }, writer.secret);
    expect(JSON.parse(updateMovie.body.result.content[0].text)).toEqual({ updated: true });

    const pauseJob = await mcpRpc(mcpEndpoint, "tools/call", {
      name: "dev.tantalar.mcp.queue.action",
      arguments: { jobId, action: "pause" },
    }, writer.secret);
    expect(pauseJob.body.result.isError).toBeUndefined();
    expect(clientCalls.some((call) => call.op === "pause")).toBe(true);

    const watchRes = await mcpRpc(mcpEndpoint, "tools/call", {
      name: "dev.tantalar.mcp.serving.watch-state",
      arguments: { viewerId, fileId, watched: true },
    }, writer.secret);
    expect(watchRes.body.result.isError).toBeUndefined();
    expect(watchUpdates.some((call) => call.op === "set-watched" && call.payload.watched === true)).toBe(true);

    // Audit log records the API key name for domain mutations, and MCP audit events record every call.
    const auditRows = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "managed-media.added").execute();
    expect(auditRows.some((row) => row.actorUsername === "API key: mcp-writer")).toBe(true);

    const mcpEvents = await kernel.bus.read({ typePrefix: "dev.tantalar.event.mcp.call", limit: 100 });
    const outcomes = mcpEvents.map((e) => (e.payload as Record<string, unknown>).outcome);
    expect(outcomes).toContain("mutation-disabled");
    expect(outcomes).toContain("invalid-params");
    expect(outcomes).toContain("ok");
  }, 30_000);
});
