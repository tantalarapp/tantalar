import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DownloadJobStore, migrate, openDatabase, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { ServiceContainer } from "../apps/server/src/container.js";
import { DownloadEtaTracker, QueueJobOwners, isReleaseFault, LOST_DOWNLOAD_REASON, reportLostDownload, syncDownloadJobs } from "../apps/server/src/download-manager.js";
import { EventBus, type PublishInput } from "../apps/server/src/events.js";
import { DownloadClientError, EventTypes, type EventEnvelope } from "@tantalar/contracts";

describe("source-aware download synchronization", () => {
  let db: Kysely<Db> | null = null;
  afterEach(async () => db?.destroy());

  it("keeps polling another download and protects the active import until cleanup finishes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-owner-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const container = new ServiceContainer();
    const owners = new QueueJobOwners();
    const pluginId = "dev.tantalar.plugin.usenet-native";
    const create = async (id: string) => (await jobs.create({
      itemKey: id, title: id, source: "usenet", providerPluginId: pluginId, providerJobId: id,
      sourceRef: `sha256:${id.repeat(64)}`,
    })).record;
    const importing = await create("a");
    const downloading = await create("b");
    let percent = 10;
    const cleaned: unknown[] = [];
    container.register({
      pluginId, capability: "dev.tantalar.capability.download-client",
      invoke: async (operation, payload) => {
        if (operation === "cleanup-imported") {
          const saved = await jobs.getOrThrow(importing.jobId);
          cleaned.push([payload.downloadId, payload.destinationPath, payload.sourcePath, saved.removed, saved.importHandoffPath]);
          return { cleaned: true };
        }
        const id = String(payload.downloadId);
        return { downloadId: id, itemKey: id, state: id === "a" ? "completed" : "downloading",
          progressPercent: id === "a" ? 100 : percent, sizeBytes: 1000 };
      },
    });
    let finish!: (value: string) => void;
    const destination = new Promise<string>(resolve => { finish = resolve; });
    const tick = () => syncDownloadJobs(jobs, container, async () => ({ destinationPath: await destination, cleanupSource: "/staging/a.mkv" }), undefined, owners);
    try {
      await tick();
      expect(owners.owner(importing.jobId)).toBe("import");
      expect(await owners.claimForControl(importing.jobId)).toBeNull();
      percent = 60;
      await tick();
      expect((await jobs.getOrThrow(downloading.jobId)).progressPercent).toBe(60);
      expect(cleaned).toEqual([]);
    } finally {
      finish("/library/a.mkv");
      await owners.drain();
    }
    expect(cleaned).toEqual([["a", "/library/a.mkv", "/staging/a.mkv", true, "/library/a.mkv"]]);
    await tick();
    expect(cleaned).toHaveLength(1);
  });

  it.each([
    ["unverified", "usenet", false, 0],
    ["seeding", "torrent", true, 0],
    ["refused", "usenet", true, 1],
    ["thrown", "usenet", true, 1],
  ] as const)("preserves the import on %s cleanup", async (scenario, source, cleanupVerified, expectedCalls) => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-cleanup-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const container = new ServiceContainer();
    const pluginId = `dev.tantalar.plugin.${source}-native`;
    const { record } = await jobs.create({
      itemKey: "a", title: "a", source, providerPluginId: pluginId, providerJobId: "a",
      sourceRef: `sha256:${"a".repeat(64)}`,
    });
    let calls = 0;
    const forgotten: unknown[] = [];
    container.register({
      pluginId, capability: "dev.tantalar.capability.download-client",
      invoke: async (operation, payload) => {
        if (operation === "list") return { downloads: [] };
        if (operation === "remove") { forgotten.push(payload); return { removed: true }; }
        if (operation === "cleanup-imported") {
          calls++;
          if (scenario === "thrown") throw new Error("private provider error");
          return { cleaned: false, reason: "private provider detail" };
        }
        return { downloadId: "a", itemKey: "a", state: "completed", progressPercent: 100, sizeBytes: 1000 };
      },
    });
    const tick = () => syncDownloadJobs(jobs, container, async () => ({ destinationPath: "/library/a.mkv", cleanupSource: cleanupVerified ? "/staging/a.mkv" : null }));
    await tick();
    expect(await tick()).toBe(0);
    expect(calls).toBe(expectedCalls);
    expect(forgotten).toEqual(source === "usenet" ? [{ downloadId: "a", keepFiles: true }] : []);
    expect(await jobs.getOrThrow(record.jobId)).toMatchObject({
      removed: true, importHandoffPath: "/library/a.mkv",
      warnings: expectedCalls ? ["Import complete. Usenet staging cleanup was not confirmed."] : [],
    });
  });

  it("drops downloads of earlier imports from the Usenet client once, and keeps every other download", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-forget-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const container = new ServiceContainer();
    const owners = new QueueJobOwners();
    const pluginId = "dev.tantalar.plugin.usenet-native";
    expect(owners.mustForgetImported(container)).toBe(false); // No client: the idle server stays idle.
    for (const id of ["imported", "importing", "removed", "active", "stopped"]) {
      const { record } = await jobs.create({
        itemKey: id, title: id, source: "usenet", providerPluginId: pluginId, providerJobId: id, sourceRef: `sha256:${"a".repeat(64)}`,
      });
      if (id.startsWith("import") || id === "stopped") {
        await jobs.updateProgress(record.jobId, { state: "completed", progressPercent: 100 });
        await jobs.recordImportHandoff(record.jobId, `/library/${id}.mkv`);
      }
      // "stopped": the server stopped between the import and the end of the job.
      if (id !== "active" && id !== "stopped") await jobs.remove(record.jobId);
      if (id === "importing") owners.claimForSync(record.jobId);
    }
    const calls: string[] = [];
    container.register({
      pluginId, capability: "dev.tantalar.capability.download-client",
      invoke: async (operation, payload) => {
        if (operation === "list") {
          calls.push("list");
          return { downloads: ["imported", "importing", "removed", "active", "stopped", "unknown"].map(downloadId => ({ downloadId })) };
        }
        if (operation === "remove") {
          calls.push(`remove ${String(payload.downloadId)} ${String(payload.keepFiles)}`);
          throw new Error("provider error"); // It must not stop the queue.
        }
        return { downloadId: "active", itemKey: "active", state: "downloading", progressPercent: 10, sizeBytes: 1000 };
      },
    });
    expect(owners.mustForgetImported(container)).toBe(true);
    const tick = () => syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect(await tick()).toBe(2);
    expect(await tick()).toBe(1);
    expect(calls).toEqual(["list", "remove imported true", "remove stopped true"]);
    expect(owners.mustForgetImported(container)).toBe(false);
  });

  it("polls each durable job through its recorded provider identity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-sync-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const torrent = await jobs.create({
      itemKey: "torrent.item",
      title: "Torrent item",
      source: "torrent",
      providerPluginId: "dev.tantalar.plugin.torrent-native",
      providerJobId: "torrent-provider-job",
      sourceRef: `sha256:${"a".repeat(64)}`,
    });
    const usenet = await jobs.create({
      itemKey: "usenet.item",
      title: "Usenet item",
      source: "usenet",
      providerPluginId: "dev.tantalar.plugin.usenet-native",
      providerJobId: "usenet-provider-job",
      sourceRef: `sha256:${"b".repeat(64)}`,
    });
    const seen: string[] = [];
    const container = new ServiceContainer();
    for (const [pluginId, expectedId, percent] of [
      ["dev.tantalar.plugin.torrent-native", "torrent-provider-job", 25],
      ["dev.tantalar.plugin.usenet-native", "usenet-provider-job", 60],
    ] as const) {
      container.register({
        pluginId,
        capability: "dev.tantalar.capability.download-client",
        invoke: async (operation, payload) => {
          if (operation === "list") return { downloads: [] };
          seen.push(String(payload.downloadId));
          return {
            downloadId: expectedId,
            itemKey: pluginId.includes("torrent") ? "torrent.item" : "usenet.item",
            state: "downloading",
            progressPercent: percent,
            sizeBytes: 1000,
            ...(pluginId.includes("usenet") ? { receivedBytes: 604 } : {}),
          };
        },
      });
    }

    expect(await syncDownloadJobs(jobs, container)).toBe(2);
    expect(seen.sort()).toEqual(["torrent-provider-job", "usenet-provider-job"]);
    expect((await jobs.get(torrent.record.jobId))?.receivedBytes).toBe(250);
    expect((await jobs.get(usenet.record.jobId))?.receivedBytes).toBe(604);
  });

  it("keeps a download the client no longer has and reports it once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-lost-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const bus = new EventBus(db);
    const delivered: EventEnvelope[] = [];
    bus.subscribe(EventTypes.DownloadFailed, (event) => { delivered.push(event); });
    const lost = await jobs.create({
      itemKey: "lost.item", title: "Lost", source: "usenet",
      providerPluginId: "provider-lost", providerJobId: "lost-job",
      sourceRef: `sha256:${"1".repeat(64)}`, correlationId: "operation-lost",
    });
    await jobs.updateProgress(lost.record.jobId, { state: "downloading", progressPercent: 40 });
    const finished = await jobs.create({
      itemKey: "finished.item", title: "Finished", source: "usenet",
      providerPluginId: "provider-lost", providerJobId: "finished-job",
      sourceRef: `sha256:${"2".repeat(64)}`,
    });
    await jobs.updateProgress(finished.record.jobId, { state: "completed", progressPercent: 100 });
    const container = new ServiceContainer();
    // Over plugin RPC the typed code arrives as message text.
    container.register({
      pluginId: "provider-lost",
      capability: "dev.tantalar.capability.download-client",
      invoke: async (_operation, payload) => { throw new Error(`unknown_download: unknown download ${String(payload.downloadId)}`); },
    });
    const reportLost = (job: Parameters<typeof reportLostDownload>[2]) => reportLostDownload(db!, bus, job);

    expect(await syncDownloadJobs(jobs, container, undefined, reportLost)).toBe(2);
    expect(await syncDownloadJobs(jobs, container, undefined, reportLost)).toBe(2);
    expect(await jobs.getOrThrow(lost.record.jobId)).toMatchObject({
      state: "failed", removed: false, progressPercent: 40, failureReason: LOST_DOWNLOAD_REASON,
    });
    const logged = await bus.read({ typePrefix: EventTypes.DownloadFailed });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      producer: "core",
      correlationId: "operation-lost",
      payload: { downloadId: "lost-job", itemKey: "lost.item", state: "failed", error: LOST_DOWNLOAD_REASON },
    });
    expect(delivered.map((event) => event.eventId)).toEqual([logged[0]!.eventId]);
    const finishedAfter = await jobs.getOrThrow(finished.record.jobId);
    expect(finishedAfter).toMatchObject({ state: "completed", removed: false });
    expect(finishedAfter.warnings).toEqual([
      "The download client no longer reports this completed download, so it cannot be imported. Remove it from the queue.",
    ]);
  });

  it("does not fail or report a lost download that the user removed during the sync", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-lost-removed-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const bus = new EventBus(db);
    const { record } = await jobs.create({
      itemKey: "removing.item", title: "Removing", source: "torrent",
      providerPluginId: "provider-removing", providerJobId: "removing-job",
      sourceRef: `sha256:${"3".repeat(64)}`,
    });
    const container = new ServiceContainer();
    // The queue Remove action finishes while the status call is in flight.
    container.register({
      pluginId: "provider-removing",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => {
        await jobs.remove(record.jobId);
        throw new DownloadClientError("unknown_download", "unknown download");
      },
    });

    await syncDownloadJobs(jobs, container, undefined, (job) => reportLostDownload(db!, bus, job));
    expect(await bus.read({ typePrefix: EventTypes.DownloadFailed })).toEqual([]);
    expect(await jobs.getOrThrow(record.jobId)).toMatchObject({ removed: true, state: "queued", failureReason: null });
  });

  it("commits a lost download's failure and event together", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-lost-atomic-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    class FailingOnceBus extends EventBus {
      failNext = true;
      override async append(input: PublishInput, target?: Kysely<Db>): Promise<EventEnvelope> {
        if (this.failNext) {
          this.failNext = false;
          throw new Error("event log unavailable");
        }
        return super.append(input, target);
      }
    }
    const bus = new FailingOnceBus(db);
    const { record } = await jobs.create({
      itemKey: "unreported.item", title: "Unreported", source: "usenet",
      providerPluginId: "provider-lost", providerJobId: "unreported-job",
      sourceRef: `sha256:${"4".repeat(64)}`,
    });
    await jobs.updateProgress(record.jobId, { state: "downloading" });
    const healthy = await jobs.create({
      itemKey: "healthy.item", title: "Healthy", source: "usenet",
      providerPluginId: "provider-healthy", providerJobId: "healthy-job",
      sourceRef: `sha256:${"5".repeat(64)}`,
    });
    const container = new ServiceContainer();
    container.register({
      pluginId: "provider-lost",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => { throw new DownloadClientError("unknown_download", "unknown download"); },
    });
    container.register({
      pluginId: "provider-healthy",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => ({ downloadId: "healthy-job", itemKey: "healthy.item", state: "downloading", progressPercent: 30, sizeBytes: 1000 }),
    });
    const reportLost = (job: Parameters<typeof reportLostDownload>[2]) => reportLostDownload(db!, bus, job);

    await expect(syncDownloadJobs(jobs, container, undefined, reportLost)).rejects.toThrow("event log unavailable");
    expect(await jobs.getOrThrow(record.jobId)).toMatchObject({ state: "downloading", failureReason: null });
    // The failed report does not stop the other jobs in the same tick.
    expect(await jobs.getOrThrow(healthy.record.jobId)).toMatchObject({ state: "downloading", progressPercent: 30 });
    await syncDownloadJobs(jobs, container, undefined, reportLost);
    await syncDownloadJobs(jobs, container, undefined, reportLost);
    expect(await bus.read({ typePrefix: EventTypes.DownloadFailed })).toHaveLength(1);
    expect(await jobs.getOrThrow(record.jobId)).toMatchObject({ state: "failed", failureReason: LOST_DOWNLOAD_REASON });
  });

  it.each([
    ["The release is damaged and has no PAR2 recovery files.", 0, "No data or PAR2 recovery files arrived. Search for another release."],
    ["The release is damaged and has no PAR2 recovery files.", 80, "The download is incomplete and has no PAR2 recovery files. Search for another release."],
    ["PAR2 could not recover this release: it needs 1 more recovery block. private-key", 80, "Repair needs 1 more recovery block. Search for another release."],
    ["PAR2 could not recover this release: it needs 628 more recovery blocks. private-key", 80, "Repair needs 628 more recovery blocks. Search for another release."],
  ])("reports a missing recovery set or a measured block deficit (%s, %i bytes)", async (error, receivedBytes, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-repair-failure-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const pluginId = "dev.tantalar.plugin.usenet-native";
    const { record } = await jobs.create({ itemKey: "test", title: "Test", source: "usenet", providerPluginId: pluginId, providerJobId: "test", sourceRef: `sha256:${"a".repeat(64)}` });
    const container = new ServiceContainer();
    container.register({ pluginId, capability: "dev.tantalar.capability.download-client", invoke: async () => ({
      downloadId: "test", itemKey: "test", state: "failed", progressPercent: receivedBytes, sizeBytes: 100, receivedBytes, error,
    }) });
    await syncDownloadJobs(jobs, container);
    expect((await jobs.getOrThrow(record.jobId)).failureReason).toBe(expected);
  });

  it.each([
    ["PAR2 repair could not start.", "The repair tool could not start. Check the free memory of the server, then retry.", false],
    ["PAR2 repair stopped before it finished.", "The repair tool stopped before it finished. Check the memory and the download disk of the server, then retry.", false],
    ["ENOSPC: no space left on device, write '/data/downloads/Archive.CRC.par2'", "The server could not use the download files. Check the free space and the permissions of the download folder, then retry.", false],
    ["EIO: i/o error, copyfile '/data/Password/movie.rar' -> '/data/Password/archive'", "The server could not use the download files. Check the free space and the permissions of the download folder, then retry.", false],
    ["PAR2 could not recover this release. Search for another release or add a fill server.", "Recovery data could not repair this release. Search for another release or add a fill server.", true],
    ["NNTP server Archive Fill failed: NNTP TLS connection failed", "The Usenet server did not answer correctly. Check its connection and settings, then retry.", false],
    ["NNTP server Main failed: NNTP password is not configured", "The Usenet server rejected authentication. Check credentials and the provider connection limit, then retry.", false],
    ["NNTP server Main failed: NNTP article exceeds 1048576 bytes", "An article of this release is larger than Tantalar accepts. Search for another release.", true],
    ["A download article is not valid yEnc data.", "Downloaded data failed its integrity check. Retry or search for another release.", true],
    ["Recovery files contain no playable media.", "This release contains no playable video. Search for another release.", true],
    ["SABnzbd: Repair failed, not enough repair blocks (12 short)", "SABnzbd stopped this download: Repair failed, not enough repair blocks (12 short). Search for another release.", true],
    ["SABnzbd: URL Fetching failed; https://user:pw@indexer.test/get?apikey=private-key", "SABnzbd stopped this download: URL Fetching failed. Search for another release.", true],
    ["SABnzbd: Unpacking failed, write error or disk is full?", "SABnzbd stopped this download: Unpacking failed, write error or disk is full. Check the free space and the folder permissions of SABnzbd, then retry.", false],
    ["SABnzbd: Unpacking failed, unable to find Lost.in.Space.r05", "SABnzbd stopped this download: Unpacking failed, unable to find Lost.in.Space.r05. Search for another release.", true],
    ["SABnzbd: ", "SABnzbd stopped this download and gave no reason. Search for another release.", true],
    ["qBittorrent: missingFiles", "qBittorrent cannot find the files of this download. Check its download folder, then retry.", false],
    ["qBittorrent: error", "qBittorrent stopped this download with an error. Check its log, free space and folder permissions, then retry.", false],
  ])("keeps a download that Retry can resume, and replaces a bad release (%s)", async (error, expected, replaced) => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-release-fault-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const pluginId = "dev.tantalar.plugin.usenet-native";
    const { record } = await jobs.create({ itemKey: "test", title: "Test", source: "usenet", providerPluginId: pluginId, providerJobId: "test", sourceRef: `sha256:${"a".repeat(64)}` });
    const container = new ServiceContainer();
    container.register({ pluginId, capability: "dev.tantalar.capability.download-client", invoke: async () => ({
      downloadId: "test", itemKey: "test", state: "failed", progressPercent: 100, sizeBytes: 100, receivedBytes: 100, error,
    }) });
    await syncDownloadJobs(jobs, container);
    const failed = await jobs.getOrThrow(record.jobId);
    expect(failed.failureReason).toBe(expected);
    expect(isReleaseFault(failed)).toBe(replaced);
  });

  it("persists useful failure details without retaining provider secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-failure-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const { record } = await jobs.create({ itemKey: "missing.item", title: "Missing item", source: "usenet", providerPluginId: "provider-failed", providerJobId: "failed-job", sourceRef: `sha256:${"a".repeat(64)}` });
    const container = new ServiceContainer();
    container.register({ pluginId: "provider-failed", capability: "dev.tantalar.capability.download-client", invoke: async () => ({ downloadId: "failed-job", itemKey: "missing.item", state: "failed", progressPercent: 5, sizeBytes: 1000, error: "segment private-key unavailable on all configured servers" }) });
    await syncDownloadJobs(jobs, container);
    const failed = await jobs.get(record.jobId);
    expect(failed?.state).toBe("failed");
    expect(failed?.receivedBytes).toBe(50);
    expect(failed?.failureReason).toBe("A Usenet article is missing on all configured servers. Search for another release or add a fill server.");
    expect(failed?.failureReason).not.toContain("private-key");
    await jobs.updateProgress(record.jobId, { state: "downloading" });
    expect((await jobs.get(record.jobId))?.failureReason).toBeNull();
    container.resolve("dev.tantalar.capability.download-client").invoke = async () => ({
      downloadId: "failed-job", itemKey: "missing.item", state: "failed", progressPercent: 0, sizeBytes: 0,
      error: "Saved progress is ambiguous: private-key",
    });
    await syncDownloadJobs(jobs, container);
    const reason = (await jobs.getOrThrow(record.jobId)).failureReason;
    expect(await jobs.getOrThrow(record.jobId)).toMatchObject({ progressPercent: 5, sizeBytes: 1000, receivedBytes: 50 });
    expect(reason).toContain("Keep the files");
    expect(reason).not.toMatch(/retry|private-key/);
  });

  it.each([
    ["import unavailable", "library importer failed"],
    ["Not enough free space at the import destination", "insufficient free space"],
    ["io_error: The file stays in the library, because it could not be copied to the recycle bin: ENOSPC: no space left on device, write", "The old file stays in the library"],
    ["staged copy verification failed", "checksum"],
    ["Source file changed during import.", "source file changed"],
    ["import-in-progress", "still running"],
    ["request call import timed out", "restart the importer plugin"],
  ])("holds a failed import across scheduler ticks and restart until explicit retry (%s)", async (error, detail) => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-handoff-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const created = await jobs.create({
      itemKey: "movie-handoff",
      title: "Movie Handoff 1080p",
      source: "torrent",
      providerPluginId: "provider-completed",
      providerJobId: "completed-job",
      sourceRef: `sha256:${"9".repeat(64)}`,
      correlationId: "operation-handoff",
    });
    const container = new ServiceContainer();
    container.register({
      pluginId: "provider-completed",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => ({
        downloadId: "completed-job",
        itemKey: "movie-handoff",
        state: "completed",
        progressPercent: 100,
        sizeBytes: 1000,
      }),
    });
    let attempts = 0;
    const handoff = async (job: { correlationId: string | null }) => {
      expect(job.correlationId).toBe("operation-handoff");
      attempts++;
      if (attempts === 1) throw new Error(error);
      return { destinationPath: "/library/Movie Handoff.mkv", cleanupSource: null };
    };

    await expect(syncDownloadJobs(jobs, container, handoff)).rejects.toThrow("Import failed");
    expect((await jobs.getOrThrow(created.record.jobId)).warnings[0]).toContain(detail);
    expect((await jobs.getOrThrow(created.record.jobId)).importHandoffPath).toBeNull();
    expect(await jobs.list()).toHaveLength(1);
    expect(await syncDownloadJobs(jobs, container, handoff)).toBe(0);
    await db.destroy();
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    const reopened = new DownloadJobStore(db);
    expect(await syncDownloadJobs(reopened, container, handoff)).toBe(0);
    expect(attempts).toBe(1);
    await reopened.retryImport(created.record.jobId);
    expect(await syncDownloadJobs(reopened, container, handoff)).toBe(1);
    expect((await reopened.getOrThrow(created.record.jobId)).importHandoffPath).toBe("/library/Movie Handoff.mkv");
    expect(attempts).toBe(2);
    expect(await reopened.list()).toEqual([]);
    expect(await reopened.list({ includeHistory: true })).toHaveLength(1);
  });

  it("clears previously imported jobs without contacting the provider or importing again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-imported-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const { record } = await jobs.create({
      itemKey: "already-imported", title: "Already imported", source: "usenet",
      providerPluginId: "offline-provider", providerJobId: "completed-job",
      sourceRef: `sha256:${"8".repeat(64)}`,
    });
    await jobs.updateProgress(record.jobId, { state: "completed", progressPercent: 100 });
    await jobs.recordImportHandoff(record.jobId, "/library/Already imported.mkv");
    const handoff = async () => { throw new Error("must not import again"); };

    expect(await syncDownloadJobs(jobs, new ServiceContainer(), handoff)).toBe(1);
    expect(await jobs.list()).toEqual([]);
    expect(await jobs.getOrThrow(record.jobId)).toMatchObject({
      state: "completed", removed: true, importHandoffPath: "/library/Already imported.mkv", warnings: [],
    });
    expect(await syncDownloadJobs(jobs, new ServiceContainer(), handoff)).toBe(0);
  });

  it("rejects malformed provider state, redacts outages, and reconciles removed engine jobs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-sync-errors-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const malformed = await jobs.create({
      itemKey: "malformed.item",
      title: "Malformed",
      source: "torrent",
      providerPluginId: "provider-malformed",
      providerJobId: "malformed-job",
      sourceRef: `sha256:${"c".repeat(64)}`,
    });
    const outage = await jobs.create({
      itemKey: "outage.item",
      title: "Outage",
      source: "usenet",
      providerPluginId: "provider-outage",
      providerJobId: "outage-job",
      sourceRef: `sha256:${"d".repeat(64)}`,
    });
    const removed = await jobs.create({
      itemKey: "removed.item",
      title: "Removed",
      source: "usenet",
      providerPluginId: "provider-removed",
      providerJobId: "removed-job",
      sourceRef: `sha256:${"e".repeat(64)}`,
    });
    await jobs.updateProgress(removed.record.jobId, { state: "paused" });
    const drifted = await jobs.create({
      itemKey: "drifted.item",
      title: "Drifted",
      source: "torrent",
      providerPluginId: "provider-drifted",
      providerJobId: "drifted-job",
      sourceRef: `sha256:${"f".repeat(64)}`,
    });
    await jobs.updateProgress(drifted.record.jobId, { state: "paused" });
    const container = new ServiceContainer();
    container.register({
      pluginId: "provider-malformed",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => ({ downloadId: "malformed-job", itemKey: "malformed.item", state: "downloading", progressPercent: Number.NaN, sizeBytes: 1 }),
    });
    container.register({
      pluginId: "provider-outage",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => { throw new Error("https://tracker.invalid/private-passkey/announce"); },
    });
    container.register({
      pluginId: "provider-removed",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => { throw new DownloadClientError("unknown_download", "unknown download"); },
    });
    container.register({
      pluginId: "provider-drifted",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => ({ downloadId: "drifted-job", itemKey: "drifted.item", state: "downloading", progressPercent: 12, sizeBytes: 100 }),
    });

    expect(await syncDownloadJobs(jobs, container)).toBe(2);
    const malformedAfter = await jobs.getOrThrow(malformed.record.jobId);
    const outageAfter = await jobs.getOrThrow(outage.record.jobId);
    expect(malformedAfter.progressPercent).toBe(0);
    expect(malformedAfter.warnings).toEqual(["Download provider status unavailable."]);
    expect(outageAfter.warnings).toEqual(["Download provider status unavailable."]);
    expect(JSON.stringify(outageAfter)).not.toContain("private-passkey");
    expect(await jobs.getOrThrow(removed.record.jobId)).toMatchObject({
      removed: false, state: "failed", failureReason: LOST_DOWNLOAD_REASON,
    });
    expect((await jobs.getOrThrow(drifted.record.jobId)).state).toBe("downloading");
  });

  it("computes a rolling etaAt from real bytes and clears it on pause, activity, outage, completion, failure or percent-only status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-download-eta-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const { record } = await jobs.create({
      itemKey: "movie:eta-sample",
      title: "Sample.Film.2026.2160p",
      source: "usenet",
      providerPluginId: "provider-eta",
      providerJobId: "eta-job",
      sourceRef: `sha256:${"a".repeat(64)}`,
      sizeBytes: 100_000_000,
    });
    let mono = 10_000;
    let wall = Date.parse("2026-12-20T12:00:00.000Z");
    const owners = new QueueJobOwners(() => mono, () => wall);
    let providerError: Error | null = null;
    let currentStatus: Record<string, unknown> = {
      downloadId: "eta-job",
      itemKey: "movie:eta-sample",
      state: "downloading",
      progressPercent: 10,
      sizeBytes: 100_000_000,
      receivedBytes: 10_000_000,
    };
    const container = new ServiceContainer();
    container.register({
      pluginId: "provider-eta",
      capability: "dev.tantalar.capability.download-client",
      invoke: async () => {
        if (providerError) throw providerError;
        return currentStatus;
      },
    });

    // First sample establishes baseline: no ETA yet.
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBeNull();

    // 2 s later: 10 MB received -> 5 MB/s -> 80 MB left = 16 s.
    mono += 2_000;
    wall += 2_000;
    currentStatus = { ...currentStatus, progressPercent: 20, receivedBytes: 20_000_000 };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBe("2026-12-20T12:00:18.000Z");

    // Provider outage clears etaAt immediately instead of leaving a stale countdown.
    mono += 2_000;
    wall += 2_000;
    providerError = new Error("connection timed out");
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBeNull();
    providerError = null;

    // Resuming after outage needs a fresh pair of samples, then sets etaAt again.
    mono += 2_000;
    wall += 2_000;
    currentStatus = { ...currentStatus, progressPercent: 30, receivedBytes: 30_000_000 };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBeNull();

    mono += 2_000;
    wall += 2_000;
    currentStatus = { ...currentStatus, progressPercent: 40, receivedBytes: 40_000_000 };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBe("2026-12-20T12:00:20.000Z");

    // Entering a non-transfer activity clears etaAt.
    mono += 2_000;
    wall += 2_000;
    currentStatus = { ...currentStatus, activity: { phase: "verifying", elapsedMs: 1_000 } };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBeNull();

    // Percent-only status (without real receivedBytes) never fabricates an ETA.
    mono += 2_000;
    wall += 2_000;
    currentStatus = { downloadId: "eta-job", itemKey: "movie:eta-sample", state: "downloading", progressPercent: 50, sizeBytes: 100_000_000 };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    mono += 2_000;
    wall += 2_000;
    currentStatus = { downloadId: "eta-job", itemKey: "movie:eta-sample", state: "downloading", progressPercent: 51, sizeBytes: 100_000_000 };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBeNull();

    // Build an active ETA again, then verify failure clears it.
    mono += 2_000;
    wall += 2_000;
    currentStatus = { downloadId: "eta-job", itemKey: "movie:eta-sample", state: "downloading", progressPercent: 60, sizeBytes: 100_000_000, receivedBytes: 60_000_000 };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    mono += 2_000;
    wall += 2_000;
    currentStatus = { ...currentStatus, progressPercent: 70, receivedBytes: 70_000_000 };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).not.toBeNull();

    mono += 2_000;
    wall += 2_000;
    currentStatus = { ...currentStatus, state: "failed", error: "NNTP server Main failed: timed out" };
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBeNull();

    // Pausing or completing directly in the store clears etaAt automatically.
    await jobs.updateProgress(record.jobId, { state: "downloading", etaAt: "2026-12-20T12:10:00.000Z" });
    await jobs.updateProgress(record.jobId, { state: "paused" });
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBeNull();

    await jobs.updateProgress(record.jobId, { state: "downloading", etaAt: "2026-12-20T12:10:00.000Z" });
    await jobs.updateProgress(record.jobId, { state: "completed", progressPercent: 100, receivedBytes: 100_000_000 });
    expect((await jobs.getOrThrow(record.jobId)).etaAt).toBeNull();

    // Tracker handles min span, slow ticks (10-15 s), stalls (>= 4 s), retry bumps and extreme durations.
    let t = 0;
    let clock = Date.parse("2026-12-20T13:00:00.000Z");
    const tracker = new DownloadEtaTracker(() => t, () => clock);
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 0, sizeBytes: 1_000, retryCount: 0, hasActivity: false })).toBeNull();
    t += 200; // below minimum span
    clock += 200;
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 100, sizeBytes: 1_000, retryCount: 0, hasActivity: false })).toBeNull();
    t += 800; // 1 s span, 200 B/s, 800 B left -> 4 s
    clock += 800;
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 200, sizeBytes: 1_000, retryCount: 0, hasActivity: false })).toBe("2026-12-20T13:00:05.000Z");
    // Slow tick 12 s later (within 15 s stale limit) still computes an ETA.
    t += 12_000;
    clock += 12_000;
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 440, sizeBytes: 1_000, retryCount: 0, hasActivity: false })).toBe("2026-12-20T13:00:41.000Z");
    // Normal 2 s tick, then one quiet 2 s tick keeps a steady ETA, and 4 s flat clears it.
    t += 2_000;
    clock += 2_000;
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 500, sizeBytes: 1_000, retryCount: 0, hasActivity: false })).not.toBeNull();
    t += 2_000;
    clock += 2_000;
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 500, sizeBytes: 1_000, retryCount: 0, hasActivity: false })).not.toBeNull();
    t += 2_000;
    clock += 2_000;
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 500, sizeBytes: 1_000, retryCount: 0, hasActivity: false })).toBeNull();
    // Retry count bump resets the window.
    t += 2_000;
    clock += 2_000;
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 500, sizeBytes: 1_000, retryCount: 1, hasActivity: false })).toBeNull();
    // Extremely slow transfer (> 99 days) produces null.
    t += 2_000;
    clock += 2_000;
    expect(tracker.sample("j1", { state: "downloading", receivedBytes: 501, sizeBytes: 10_000_000_000, retryCount: 1, hasActivity: false })).toBeNull();
  });
});

afterAll(() => cleanupTempDirectories());
