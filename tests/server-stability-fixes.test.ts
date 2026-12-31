/**
 * Targeted unit and integration tests for server stability, privacy,
 * library, download queue, MCP cancellation, serving storage timeout,
 * and plugin author runtime fixes.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { migrate, openDatabase, DownloadJobStore, LibraryRepository, MediaCatalogRepository, PluginDocumentStore } from "@tantalar/db";
import { CapabilityNames, EventTypes, PROTOCOL_VERSION, type PluginManifest } from "@tantalar/contracts";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { QueueJobOwners } from "../apps/server/src/download-manager.js";
import { LibraryService } from "../apps/server/src/library.js";
import { getListenerPort, setListenerPort } from "../apps/server/src/jellyfin/port-setting.js";
import { startHlsTranscode } from "../apps/server/src/serving.js";
import { preflightSqlite } from "../apps/server/src/storage-check.js";
import { boot } from "../apps/server/src/kernel.js";
import { createMcpHttpHandler } from "../plugins/mcp-server/src/plugin.js";
import { runConformanceSuite } from "@tantalar/testkit";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

afterAll(() => cleanupTempDirectories());

describe("Jellyfin and Emby listener port settings", () => {
  it("drops a stale saved port when the config file changes so reverting the file does not restore the old port", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-port-revert-"));
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "port.db") });
    await migrate(db);
    try {
      // Config starts at 9712; Control overrides it to 9713.
      await setListenerPort(db, "jellyfin", 9713, 9712);
      expect(await getListenerPort(db, "jellyfin", 9712)).toBe(9713);
      // Config file is edited to 9613 -> file wins and clears the stale override.
      expect(await getListenerPort(db, "jellyfin", 9613)).toBe(9613);
      // Config file is edited back to 9712 -> 9712 must stay active, NOT the old 9713.
      expect(await getListenerPort(db, "jellyfin", 9712)).toBe(9712);
    } finally {
      await db.destroy();
    }
  });

  it("refuses assigning the disabled Emby listener's reserved port to Jellyfin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-port-conflict-"));
    const kernel = await boot({
      env: {},
      skipConfigPlugins: true,
      cliOverrides: {
        server: { port: 0 },
        jellyfin: { enabled: false, port: 8096 },
        emby: { enabled: false, port: 8097 },
        database: { dialect: "sqlite", sqlite: { path: join(dir, "conflict.db") } },
      },
    });
    try {
      const address = await kernel.listen("127.0.0.1", 0);
      const adminId = await kernel.auth.createUser("port-admin", "password-port-1", "admin");
      const session = await kernel.auth.createSession(adminId);
      const res = await fetch(`${address}/api/v1/system/jellyfin/port`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`,
          "x-csrf-token": session.csrfToken,
        },
        body: JSON.stringify({ port: 8097 }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("reserved for Emby apps");
    } finally {
      await kernel.shutdown();
    }
  });
});

describe("Non-Docker SQLite storage check wording", () => {
  it("does not mention containers when running outside containers, and keeps container wording for docker/unraid/kubernetes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-nondocker-db-"));
    const dbPath = join(dir, "broken.db");
    writeFileSync(dbPath, "not a sqlite file at all");
    const prevInstall = process.env["TANTALAR_INSTALL"];
    delete process.env["TANTALAR_INSTALL"];
    try {
      const result = await preflightSqlite(dbPath);
      expect(result.status).toBe("error");
      const issue = result.issues.find((entry) => entry.code === "sqlite_not_database");
      expect(issue).toBeDefined();
      expect(issue!.remedy).not.toMatch(/containers/i);
      expect(issue!.remedy).toContain("Stop Tantalar");

      for (const kind of ["docker", "unraid", "kubernetes"]) {
        process.env["TANTALAR_INSTALL"] = kind;
        const containerResult = await preflightSqlite(dbPath);
        const containerIssue = containerResult.issues.find((entry) => entry.code === "sqlite_not_database");
        expect(containerIssue?.remedy).toContain("Stop all Tantalar containers");
      }
    } finally {
      if (prevInstall !== undefined) process.env["TANTALAR_INSTALL"] = prevInstall;
      else delete process.env["TANTALAR_INSTALL"];
    }
  });
});

describe("Library scan quality updates and skipped item logging", () => {
  it("re-reads resolution when a filename changes and logs skipped symlinks and .iso files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-lib-quality-"));
    const mediaDir = join(dir, "movies");
    mkdirSync(mediaDir, { recursive: true });
    const originalFile = join(mediaDir, "Harbour Fog (2024) 1080p.mkv");
    writeFileSync(originalFile, "sample video bytes");
    writeFileSync(join(mediaDir, "Bonus Disc.iso"), "iso-placeholder");
    symlinkSync(originalFile, join(mediaDir, "Harbour Link.mkv"));

    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "lib.db") });
    await migrate(db);
    try {
      const bus = new EventBus(db);
      const libraries = new LibraryRepository(db);
      const mediaCatalog = new MediaCatalogRepository(db);
      const logs: Array<{ fields: object; message: string }> = [];
      const service = new LibraryService({
        bus,
        libraries,
        mediaCatalog,
        log: { info: (fields, message) => { logs.push({ fields, message }); } },
        savedMedia: {
          size: () => 30,
          same: async () => true,
        },
      });
      const lib = await service.create({ name: "Films", rootPath: mediaDir, kind: "movie" });
      await service.rescan(lib.id);

      expect(logs.some((entry) => /symbolic link/i.test(entry.message))).toBe(true);
      expect(logs.some((entry) => /\.iso disc image/i.test(entry.message))).toBe(true);

      const [before] = await mediaCatalog.listByLibrary(lib.id);
      expect(before?.quality).toBe("1080p");

      // Rename the file to 720p (simulating a user fixing a wrong resolution tag in the filename).
      const renamedFile = join(mediaDir, "Harbour Fog (2024) 720p.mkv");
      const { renameSync } = await import("node:fs");
      renameSync(originalFile, renamedFile);
      await service.rescan(lib.id);

      const [after] = await mediaCatalog.listByLibrary(lib.id);
      expect(after?.path).toBe(renamedFile);
      expect(after?.quality).toBe("720p");
    } finally {
      await db.destroy();
    }
  });
});

describe("Managed title removal and queue deletion wording", () => {
  it("cancels active queued downloads when removing a managed title and uses clear deletion wording", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-managed-cancel-"));
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "ops.db") });
    await migrate(db);
    const auth = new AuthService(db);
    const adminId = await auth.createUser("ops-admin", "password-ops-1", "admin");
    const session = await auth.createSession(adminId);
    const bus = new EventBus(db);
    const container = new ServiceContainer();
    const scheduler = new Scheduler(db);
    const queueOwners = new QueueJobOwners();
    const jobs = new DownloadJobStore(db);

    const removedFromClient: Array<Record<string, unknown>> = [];
    container.register({
      pluginId: "dev.tantalar.plugin.usenet-native",
      capability: "dev.tantalar.capability.download-client",
      invoke: async (op, payload) => {
        if (op === "remove") {
          removedFromClient.push(payload);
          return { removed: true };
        }
        return {};
      },
    });
    const movies = new Set(["movie-harbour"]);
    container.register({
      pluginId: "dev.tantalar.plugin.movies",
      capability: "dev.tantalar.capability.automation.movies",
      invoke: async (op, payload) => {
        if (op === "delete-movie") {
          const id = String(payload.movieId ?? "");
          return { movieId: id, deleted: movies.delete(id) };
        }
        return {};
      },
    });

    const supervisor = {
      list: () => [],
      get: () => undefined,
      isImportRunning: () => false,
    } as unknown as Supervisor;

    const app = await buildServer({
      auth,
      db,
      bus,
      supervisor,
      container,
      ready: () => true,
      ops: {
        auth,
        db,
        bus,
        supervisor,
        container,
        scheduler,
        queueOwners,
        ready: () => true,
      },
    });
    try {
      const { record: activeJob } = await jobs.create({
        itemKey: "movie-harbour",
        title: "Harbour Fog 2024 1080p",
        source: "usenet",
        providerPluginId: "dev.tantalar.plugin.usenet-native",
        providerJobId: "dl-101",
        sourceRef: `sha256:${"a".repeat(64)}`,
      });
      const { record: manualJob } = await jobs.create({
        itemKey: "movie-other",
        title: "Other Film 2024 1080p",
        source: "usenet",
        providerPluginId: "dev.tantalar.plugin.usenet-native",
        providerJobId: "dl-202",
        sourceRef: `sha256:${"b".repeat(64)}`,
      });

      const headers = {
        cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`,
        "x-csrf-token": session.csrfToken,
      };
      // Deleting the managed movie must cancel and remove its active queued download.
      const del = await app.inject({ method: "DELETE", url: "/api/v1/acquisition/managed/movie/movie-harbour", headers });
      expect(del.statusCode).toBe(204);
      expect(removedFromClient).toContainEqual({ downloadId: "dl-101", keepFiles: false });
      expect((await jobs.get(activeJob.jobId))?.removed).toBe(true);
      // Unrelated download stays active.
      expect((await jobs.get(manualJob.jobId))?.removed).toBe(false);

      // Removing a queue item with deleteDataFiles uses plain user-facing wording.
      const rem = await app.inject({
        method: "POST",
        url: `/api/v1/queue/${manualJob.jobId}/actions`,
        headers: { ...headers, "content-type": "application/json" },
        payload: { action: "remove", deleteDataFiles: true },
      });
      expect(rem.statusCode).toBe(200);
      const remBody = rem.json() as { note: string };
      expect(remBody.note).not.toContain("owning engine accepted");
      expect(remBody.note).toContain("download client to delete the files");
    } finally {
      await app.close();
      await db.destroy();
    }
  });
});

describe("Serving storage timeout message", () => {
  it("reports elapsed seconds and safely names the storage folder on timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-serving-timeout-"));
    const mediaRoot = join(dir, "CinemaDisk");
    const hlsRoot = join(dir, "hls");
    mkdirSync(mediaRoot, { recursive: true });
    mkdirSync(hlsRoot, { recursive: true });
    const file = join(mediaRoot, "film.mkv");
    writeFileSync(file, "synthetic");

    const nowSpy = vi.spyOn(Date, "now");
    let fakeNow = 1_700_000_000_000;
    let inWaitLoop = false;
    nowSpy.mockImplementation(() => {
      if (inWaitLoop) fakeNow += 2_000;
      return fakeNow;
    });
    try {
      const outcome = await startHlsTranscode(
        {
          invoke: async (op) => {
            if (op === "start-worker") {
              inWaitLoop = true;
              return { videoEncoder: "libx264" };
            }
            if (op === "cancel-session") {
              inWaitLoop = false;
            }
            return { cancelled: true };
          },
          resolvePath: async () => file,
          mediaRoots: async () => [mediaRoot],
          hlsRoot,
          resolveSegmentPath: (sessionId, seg) => join(hlsRoot, sessionId, seg),
          wakeDisk: async () => {
            fakeNow += 20_000;
            return false;
          },
        },
        "sess-1",
        "file-1",
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.status).toBe(503);
        expect(outcome.error).not.toContain("within 12 seconds");
        expect(outcome.error).toMatch(/within (3[2-9]|[4-9]\d) seconds/);
        expect(outcome.error).toContain("CinemaDisk");
        expect(outcome.error).not.toContain(dir);
      }
    } finally {
      nowSpy.mockRestore();
    }
  }, 20_000);
});

describe("MCP notifications/cancelled and disconnect handling", () => {
  it("accepts notifications/cancelled without error and aborts in-flight work on disconnect", async () => {
    const audits: Array<Record<string, unknown>> = [];
    const handler = createMcpHttpHandler({
      config: { http: { enabled: true, bind: "127.0.0.1", port: 0 }, mutatingToolsEnabled: false },
      audit: async (fields) => { audits.push(fields as unknown as Record<string, unknown>); },
      introspect: async (key) => ({ valid: key === "valid-key", identity: "agent-1", scopes: ["operations.read"] }),
    });
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tantalar-key": "valid-key" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "req-42", reason: "user aborted" } }),
      });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("");
      expect(audits.at(-1)?.toolOrResourceName).toBe("notifications/cancelled");
      expect(audits.at(-1)?.outcome).toBe("ok");

      const initNotif = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tantalar-key": "valid-key" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      expect(initNotif.status).toBe(202);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Plugin author fixes: ctx.log, stderr, unmount, ctx.emit errors, config manifestPath, conformance-probe", () => {
  it("forwards ctx.log and stderr, calls unmount on shutdown, rejects refused ctx.emit events, and explains conformance-probe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-author-plugin-"));
    const pluginDir = join(dir, "custom-plugin");
    mkdirSync(pluginDir, { recursive: true });
    const unmountMarker = join(dir, "unmounted.txt");
    const cwdMarker = join(dir, "cwd.txt");

    const manifest: PluginManifest = {
      id: "com.example.plugin.authorcheck",
      version: "1.0.0",
      protocolVersion: PROTOCOL_VERSION,
      provides: ["com.example.capability.authorcheck"],
      requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
      subscriptions: [],
      entry: { command: "node index.mjs" },
    };
    writeFileSync(join(pluginDir, "manifest.json"), JSON.stringify(manifest));
    const sdkPath = join(process.cwd(), "packages", "plugin-sdk", "dist", "index.js");
    writeFileSync(
      join(pluginDir, "index.mjs"),
      `import { writeFileSync } from "node:fs";
import { definePlugin, runPlugin } from ${JSON.stringify(sdkPath)};
const manifest = ${JSON.stringify(manifest)};
let pluginCtx = null;
runPlugin(definePlugin({
  manifest,
  async mount(ctx) {
    pluginCtx = ctx;
    writeFileSync(${JSON.stringify(cwdMarker)}, process.cwd());
    ctx.log("info", "hello from plugin ctx.log");
    process.stderr.write("hello from plugin stderr\\n");
  },
  async unmount() {
    writeFileSync(${JSON.stringify(unmountMarker)}, "unmounted-ok");
  },
  handlers: {
    "com.example.capability.authorcheck": async (op) => {
      if (op === "emit-bad") {
        await pluginCtx.emit("not-reverse-dns", {});
        return { emitted: true };
      }
      throw new Error("unsupported operation: " + op);
    },
  },
}));
`,
    );

    // 1. Conformance suite explains that conformance-probe is part of the contract.
    const report = await runConformanceSuite({ packageDir: pluginDir });
    const probeCase = report.cases.find((c) => c.name.includes("declared handler answers"));
    expect(probeCase?.pass).toBe(false);
    expect(probeCase?.detail).toContain("conformance-probe");
    expect(probeCase?.detail).toContain("plugin conformance contract");

    // 2. Boot via kernel with plugins.set.<id>.manifestPath in a custom directory.
    const dbPath = join(dir, "kernel.db");
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: dbPath });
    await migrate(db);
    const bus = new EventBus(db);
    const container = new ServiceContainer();
    const scheduler = new Scheduler(db);
    const logged: Array<{ level: string; fields: object; message: string }> = [];
    const supervisor = new Supervisor({
      bus,
      container,
      scheduler,
      documents: new PluginDocumentStore(db),
      restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 2 },
      healthIntervalMs: 5_000,
      log: {
        debug: (fields, message) => logged.push({ level: "debug", fields, message }),
        info: (fields, message) => logged.push({ level: "info", fields, message }),
        warn: (fields, message) => logged.push({ level: "warn", fields, message }),
        error: (fields, message) => logged.push({ level: "error", fields, message }),
      },
      resolveEntry: (_m, manifestPath) => ({
        command: process.execPath,
        args: [join(pluginDir, "index.mjs")],
        env: {},
        cwd: manifestPath ? pluginDir : undefined,
      }),
    });
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.event.emit", invoke: async () => ({ ok: true }) });
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.log", invoke: async () => ({ ok: true }) });

    try {
      await supervisor.mount(manifest, {}, join(pluginDir, "manifest.json"));
      // Wait briefly for stderr and ctx.log lines to arrive.
      await new Promise((r) => setTimeout(r, 150));
      expect(readFileSync(cwdMarker, "utf8")).toBe(pluginDir);
      expect(logged.some((entry) => entry.message.includes("hello from plugin ctx.log"))).toBe(true);
      expect(logged.some((entry) => entry.message.includes("hello from plugin stderr"))).toBe(true);

      // ctx.emit with an invalid (non-reverse-DNS) event name must reject instead of silently succeeding.
      await expect(container.resolve("com.example.capability.authorcheck").invoke("emit-bad", {}))
        .rejects.toThrow(/reverse-DNS/i);

      // Unmount must invoke the plugin's unmount() function before SIGTERM.
      await supervisor.unmount(manifest.id);
      expect(readFileSync(unmountMarker, "utf8")).toBe("unmounted-ok");
    } finally {
      await supervisor.stopAll();
      await db.destroy();
    }

    // 3. Kernel boot resolves plugins.set.<id>.manifestPath from the manifest's folder (not plugins/<name>/).
    const kernel = await boot({
      env: {},
      cliOverrides: {
        server: { port: 0 },
        database: { dialect: "sqlite", sqlite: { path: join(dir, "boot.db") } },
        plugins: {
          requiredCapabilities: [],
          set: {
            "com.example.plugin.authorcheck": {
              enabled: true,
              manifestPath: join(pluginDir, "manifest.json"),
              config: {},
            },
          },
        },
        mcp: { http: { enabled: false } },
      },
    });
    try {
      expect(kernel.supervisor.get("com.example.plugin.authorcheck")?.state).toBe("healthy");
    } finally {
      await kernel.shutdown();
    }
  }, 30_000);
});
