/** "Pause downloads" with the real torrent client, more downloads than slots. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { DownloadJobStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { ServiceContainer } from "../apps/server/src/container.js";
import { syncDownloadJobs } from "../apps/server/src/download-manager.js";
import { createCoreFlowActions } from "../apps/server/src/flow-actions.js";
import type { FlowActionContext } from "../apps/server/src/flow-engine.js";
import plugin from "../plugins/torrent-native/src/plugin.js";
import { makeSyntheticTorrent } from "../plugins/torrent-native/src/synthetic.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const CLIENT = "dev.tantalar.capability.download-client";
const PLUGIN_ID = "dev.tantalar.plugin.torrent-native";

describe("Pause downloads", () => {
  let db: Kysely<Db>, jobs: DownloadJobStore, container: ServiceContainer, fixtures: string;
  let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
  const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload) as Promise<Record<string, unknown>>;

  beforeEach(async () => {
    const root = mkdtempSync(join(tmpdir(), "tantalar-flows-dl-"));
    fixtures = join(root, "fixtures");
    mkdirSync(fixtures);
    mkdirSync(join(root, "downloads"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(root, "t.db") });
    await migrate(db);
    jobs = new DownloadJobStore(db);
    // The default configuration: two download slots.
    process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [join(root, "downloads")], engineMode: "memory" });
    const docs = new Map<string, unknown>();
    ctx = {
      pluginId: PLUGIN_ID, config: {}, emit: async () => undefined, log: () => undefined,
      invoke: async () => ({ allowDispatch: true, health: "healthy" }),
      storage: {
        get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
        put: async (key: string, doc: unknown) => void docs.set(key, structuredClone(doc)),
        delete: async (key: string) => docs.delete(key),
      },
    } as unknown as typeof ctx;
    await plugin.mount!(ctx);
    container = new ServiceContainer();
    container.register({ pluginId: PLUGIN_ID, capability: CLIENT, invoke: (operation, payload) => client(operation, payload) });
  });
  afterEach(async () => {
    delete process.env.TANTALAR_PLUGIN_CONFIG;
    await plugin.unmount!(ctx);
    await db.destroy();
    cleanupTempDirectories();
  });

  it("leaves no download running when three downloads share two slots", async () => {
    for (const name of ["First", "Second", "Third"]) {
      const torrent = makeSyntheticTorrent(fixtures, name, { fileCount: 2, fileBytes: 256 * 1024, pieceLength: 32 * 1024 });
      const added = await client("add", { kind: "torrent", itemKey: `movie:${name}`, title: name, sourceUrl: torrent.torrentPath });
      await jobs.create({
        itemKey: `movie:${name}`, title: name, source: "torrent", providerPluginId: PLUGIN_ID, providerJobId: String(added.downloadId),
        sourceRef: `sha256:${createHash("sha256").update(name).digest("hex")}`,
      });
    }
    const states = async () => Object.fromEntries((await jobs.list()).map(job => [job.title, job.state]));
    await client("advance");
    await syncDownloadJobs(jobs, container);
    expect(await states()).toEqual({ First: "downloading", Second: "downloading", Third: "queued" });

    const actions = createCoreFlowActions({ db, container, library: { rescan: async () => ({}) } as never, downloadJobs: jobs });
    const ctx = { signal: new AbortController().signal } as FlowActionContext;
    const output = await actions.downloads({ operation: "pause", clients: "all" }, ctx);

    // The next poll of the client.
    await client("advance");
    await syncDownloadJobs(jobs, container);
    expect(Object.values(await states())).not.toContain("downloading");
    expect(output).toMatchObject({ changed: 3, failed: 0 });

    // Resume gives the slots back. The third download waits again.
    await actions.downloads({ operation: "resume", clients: "all" }, ctx);
    await client("advance");
    await syncDownloadJobs(jobs, container);
    expect(Object.values(await states()).sort()).toEqual(["downloading", "downloading", "queued"]);
  });
});
