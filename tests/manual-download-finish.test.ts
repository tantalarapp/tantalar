/** A download that a person adds by hand has no title to import to. Real kernel and movies plugin, fake client. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DownloadJobStore } from "@tantalar/db";
import { DownloadClientError } from "@tantalar/contracts";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";

const usenet = "dev.tantalar.plugin.usenet-native";
let kernel: Kernel, app: Awaited<ReturnType<typeof buildServer>>, root: string, headers: Record<string, string>, jobs: DownloadJobStore;
let itemKey: string, files: string[], known: boolean, calls: string[];
const request = (method: "GET" | "POST", url: string, payload?: unknown) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-manual-download-"));
  kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount({ id: "dev.tantalar.plugin.movies", version: "0.1.0", protocolVersion: 1,
    provides: ["dev.tantalar.capability.automation.movies"], requires: [], subscriptions: [],
    entry: { command: `node ${resolve("plugins/movies/dist/plugin.js")}` } }, {});
  jobs = new DownloadJobStore(kernel.db);
  files = ["/downloads/holiday/holiday.mkv"]; known = true; calls = [];
  kernel.container.register({ pluginId: usenet, capability: "dev.tantalar.capability.download-client", invoke: async (operation, payload) => {
    calls.push(operation);
    if (operation === "add") {
      itemKey = String(payload.itemKey);
      return { downloadId: "nzb-1", itemKey, state: "queued", progressPercent: 0, sizeBytes: 1024 };
    }
    if (operation === "status") {
      if (!known) throw new DownloadClientError("unknown_download", "unknown download");
      return { downloadId: "nzb-1", itemKey, state: "completed", progressPercent: 100, sizeBytes: 1024 };
    }
    if (operation === "completed-files") return { files: files.map(path => ({ path, sizeBytes: 1024 })) };
    return { removed: true };
  } });
  const user = await kernel.auth.createUser("admin", "fixture-password", "admin");
  const session = await kernel.auth.createSession(user);
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  const shared = { auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor, container: kernel.container, ready: () => true };
  app = await buildServer({ ...shared, ops: { ...shared, dataDir: root } });
});
afterEach(async () => { await app?.close(); await kernel?.shutdown(); if (root) await rm(root, { recursive: true, force: true }); });

async function add(): Promise<string> {
  const added = await request("POST", "/api/v1/queue", { kind: "usenet", title: "Holiday video", sourceUrl: "https://fixture.invalid/holiday.nzb" });
  expect(added.statusCode, added.body).toBe(201);
  return added.json().job.jobId;
}
async function sync() {
  for (let pass = 0; pass < 3; pass++) { await kernel.scheduler.runNow("core::download-sync").catch(() => undefined); await kernel.queueOwners.drain(); }
}
const queued = async () => (await request("GET", "/api/v1/queue")).json().jobs[0];

describe("a download that was added by hand", () => {
  it("finishes without an import failure and says where its file is", async () => {
    const jobId = await add();
    await sync();
    expect(await queued()).toMatchObject({ jobId, state: "completed", status: "completed", failureReason: null, importHandoffPath: null,
      notImported: "Nothing was imported. This download was added by hand and has no title in Tantalar. The files stay in /downloads/holiday/holiday.mkv" });
    expect((await request("GET", "/api/v1/queue/active")).json()).toMatchObject({ failed: 0, issues: [], imports: { total: 0, failed: 0, jobs: [] } });
    // The job is finished: the client is not asked again, and nothing deleted the files.
    calls = [];
    await sync();
    expect(calls).toEqual([]);
    expect((await request("POST", `/api/v1/queue/${jobId}/actions`, { action: "remove", expectedState: "completed" })).statusCode).toBe(200);
    expect(await queued()).toBeUndefined();
  });

  it("names the folder that holds all files, also without a video", async () => {
    files = ["/downloads/holiday/part1/a.jpg", "/downloads/holiday/part2/b.jpg"];
    await add();
    await sync();
    expect(await queued()).toMatchObject({ status: "completed", failureReason: null, notImported: expect.stringMatching(/ The files stay in \/downloads\/holiday$/) });
  });

  it("clears the import failure that an earlier version stored", async () => {
    const jobId = await add();
    await jobs.updateProgress(jobId, { state: "completed", progressPercent: 100, warning: "Import failed: The library importer failed. Check importer health and destination settings." });
    await sync();
    expect(await queued()).toMatchObject({ state: "completed", status: "completed", failureReason: null, notImported: expect.stringContaining("/downloads/holiday/holiday.mkv") });
  });

  it("does not wait for an import when the client lost it", async () => {
    const jobId = await add();
    await jobs.updateProgress(jobId, { state: "completed", progressPercent: 100 });
    known = false;
    await sync();
    expect(await queued()).toMatchObject({ status: "completed", failureReason: null, notImported: expect.stringContaining("no longer reports it") });
  });
});
