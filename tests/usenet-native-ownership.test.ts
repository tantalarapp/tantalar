/**
 * Engine job ownership after a failed restart restore.
 *
 * Engine ids restart at un-0001 for each engine instance. A durable download
 * whose restore failed kept its old engine id, so a new download that the new
 * engine numbered the same way was read, advanced and controlled through the
 * old record. These tests prove that a download can only use an engine job
 * that the current engine gave to it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";

const fixture = vi.hoisted(() => ({ articles: new Map<string, string>() }));

// Production uses TLS NNTP; these tests serve legal synthetic articles from memory.
vi.mock("../plugins/usenet-native/src/nntp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/usenet-native/src/nntp.js")>();
  const { MemoryNntpTransport } = await import("../plugins/usenet-native/src/engine.js");
  class FixtureTransport extends MemoryNntpTransport {
    constructor(server: ConstructorParameters<typeof MemoryNntpTransport>[0]) {
      super(server, fixture.articles);
    }
  }
  return { ...actual, TlsNntpTransport: FixtureTransport };
});

import plugin, { setPassTime } from "../plugins/usenet-native/src/plugin.js";
import { encodeYenc, makeSyntheticNzb, yencBodyFor } from "../plugins/usenet-native/src/fixtures.js";

const CLIENT = "dev.tantalar.capability.download-client";
const ENGINE = "dev.tantalar.capability.usenet.engine";
const SERVER = {
  id: "fixture",
  name: "Fixture",
  host: "127.0.0.1",
  port: 563,
  tls: "implicit",
  username: "fixture",
  passwordEnv: "TANTALAR_SECRET_TEST_USENET_PASSWORD",
  priority: 0,
  connections: 1,
};

interface Stored {
  itemKey: string;
  title: string;
  jobId: string;
  nzbPath: string;
  downloadPath: string;
  queuePosition: number;
  resume?: { needsRepair?: boolean; segmentsMissing?: number; cursor: number; segmentsDone: number; receivedBytes: number; warnings: string[]; files: Array<{ fileName: string; bytesWritten: number; declaredCrc: string | null }> };
  failedReason?: string;
  ownershipConflict?: string;
}
interface Status {
  downloadId: string;
  itemKey: string;
  state: string;
  receivedBytes?: number;
  error?: string;
}

let root: string;
let downloads: string;
let nzbs: string;
let docs: Map<string, unknown>;
let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
let mounted = false;

const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload);
const engineCap = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[ENGINE]!(operation, payload);
const status = async (downloadId: string) => (await client("status", { downloadId })) as Status;
const stored = () => (docs.get("resume-state") as { jobs: Record<string, Stored>; seq: number }).jobs;

function nzb(name: string, dir = nzbs, fileCount = 3) {
  const made = makeSyntheticNzb(dir, name, { fileCount, fileBytes: 4 * 1024 });
  for (const [index, fileName] of made.fileNames.entries()) {
    fixture.articles.set(`<synthetic-${name}-${index + 1}@fixture.invalid>`, yencBodyFor(made.payloads, fileName));
  }
  return made;
}

/** A record written by an earlier process. */
function legacy(itemKey: string, jobId: string, nzbPath: string, downloadId: string, queuePosition: number, resumeFile = "old.part1"): Stored {
  return {
    itemKey,
    title: itemKey,
    jobId,
    nzbPath,
    downloadPath: join(downloads, downloadId),
    queuePosition,
    resume: { cursor: 0, segmentsDone: 0, receivedBytes: 0, warnings: [], files: [{ fileName: resumeFile, bytesWritten: 0, declaredCrc: null }] },
  };
}

async function mount(): Promise<void> {
  await plugin.mount!(ctx);
  mounted = true;
}
async function unmount(): Promise<void> {
  if (mounted) await plugin.unmount!(ctx);
  mounted = false;
}
async function add(itemKey: string, nzbPath: string): Promise<Status> {
  return (await client("add", { kind: "nzb", itemKey, title: itemKey, sourceUrl: nzbPath })) as Status;
}
async function advance(): Promise<Status[]> {
  return ((await client("advance")) as { downloads: Status[] }).downloads;
}

beforeEach(() => {
  setPassTime(0); // One group of articles for each `advance`.
  // The worker interval would advance jobs between assertions; the tests drive it explicitly.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  root = mkdtempSync(join(tmpdir(), "tantalar-usenet-owner-"));
  downloads = join(root, "downloads");
  nzbs = join(root, "nzb");
  mkdirSync(downloads);
  mkdirSync(nzbs);
  fixture.articles.clear();
  process.env.TANTALAR_SECRET_TEST_USENET_PASSWORD = "fixture-password";
  process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [downloads], maxConcurrent: 2, servers: [SERVER] });
  docs = new Map();
  ctx = {
    pluginId: "dev.tantalar.plugin.usenet-native",
    config: {},
    emit: async () => undefined,
    log: () => undefined,
    invoke: async () => ({ allowDispatch: true }),
    storage: {
      get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
      put: async (key: string, doc: unknown) => void docs.set(key, structuredClone(doc)),
      delete: async (key: string) => docs.delete(key),
    },
  } as unknown as typeof ctx;
});

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
  cleanupTempDirectories();
});

describe("usenet-native engine job ownership", () => {
  it("retains a failed transfer across restarts until explicit retry", async () => {
    await mount();
    const source = nzb("damaged", nzbs, 1);
    const articles = new Map(fixture.articles);
    fixture.articles.clear();
    const job = await add("movie:damaged", source.nzbPath);
    await advance();
    const failure = await status(job.downloadId);
    expect(failure.state).toBe("failed");
    await unmount();
    for (const [key, body] of articles) fixture.articles.set(key, body);
    await mount();
    await advance();
    expect(await status(job.downloadId)).toEqual(failure);
    await client("retry", { downloadId: job.downloadId });
    await advance();
    expect((await status(job.downloadId)).state).toBe("completed");
  });

  it.each([false, true])("retries empty trailing PAR2 volumes once with saved article counts %s", async counted => {
    const data = Buffer.concat([Buffer.alloc(256, 42), Buffer.alloc(256, 43)]);
    writeFileSync(join(nzbs, "movie.mp4"), data);
    execFileSync("par2", ["c", "-q", "-t2", "-T1", "-s256", "-c1", "movie.par2", "movie.mp4"], { cwd: nzbs });
    const files = ["movie.mp4", "movie.par2", "movie.vol0+1.par2"];
    const parts = files.map(name => readFileSync(join(nzbs, name)));
    const path = join(nzbs, "movie.nzb");
    writeFileSync(path, "<nzb>" + files.map((name, i) =>
      `<file subject="${name}"><segments><segment number="1" bytes="${parts[i]!.length}">part-${i}@fixture.invalid</segment></segments></file>`
    ).join("") + "</nzb>");
    const id = "un-0002";
    const job = legacy("movie:retry", "un-0001", path, id, 1);
    mkdirSync(job.downloadPath);
    const saved = [data.subarray(0, 256), parts[1]!, Buffer.alloc(0)];
    for (const i of [0, 1]) writeFileSync(join(job.downloadPath, files[i]!), saved[i]!);
    job.failedReason = "PAR2 could not recover this release.";
    job.resume = {
      needsRepair: true, cursor: 3, segmentsDone: 3, receivedBytes: 256 + parts[1]!.length,
      ...(counted ? { segmentsMissing: 2 } : {}),
      warnings: [
        counted ? "Some recovery data is unavailable; PAR2 will use the intact packets: movie.vol0+1.par2"
          : "Optional file is unavailable on all configured servers: movie.vol0+1.par2",
        "Optional file is damaged: movie.nfo",
      ],
      files: files.map((fileName, i) => ({ fileName, bytesWritten: saved[i]!.length, declaredCrc: null })),
    };
    docs.set("resume-state", { seq: 2, jobs: { [id]: job } });
    fixture.articles.set("part-2@fixture.invalid", encodeYenc(parts[2]!, files[2]!));
    await mount();
    await advance();
    expect((await status(id)).state).toBe("failed");
    expect(stored()[id]!.resume!.cursor).toBe(3);
    await client("retry", { downloadId: id });
    expect(stored()[id]!.resume!.cursor).toBe(2);
    if (counted) expect(await status(id)).toMatchObject({ articles: { checked: 2, total: 3, missing: 1 } });
    await advance();
    expect((await status(id)).state).toBe("completed");
    expect(readFileSync(join(job.downloadPath, "movie.mp4"))).toEqual(data);
    expect(stored()[id]!.resume!.warnings).toEqual(["Optional file is damaged: movie.nfo"]);
  });

  it("keeps failed old records away from new jobs that reuse their engine ids (old before new)", async () => {
    const missing = join(root, "data-gone");
    const oldA = legacy("movie:old-a", "un-0001", join(missing, "old-a.nzb"), "un-0002", 2);
    const oldB = legacy("movie:old-b", "un-0002", join(missing, "old-b.nzb"), "un-0003", 3);
    docs.set("resume-state", { seq: 3, jobs: { "un-0002": oldA, "un-0003": oldB } });
    await mount();

    const gremlins = await add("movie:gremlins", nzb("gremlins").nzbPath);
    const elf = await add("movie:elf-me", nzb("elf-me").nzbPath);
    expect([gremlins.downloadId, elf.downloadId]).toEqual(["un-0004", "un-0005"]);
    // The new engine numbered the new jobs un-0001 and un-0002.
    expect(stored()["un-0004"]!.jobId).toBe("un-0001");
    expect(stored()["un-0005"]!.jobId).toBe("un-0002");
    // The failed records no longer carry an engine id from the old engine.
    expect(stored()["un-0002"]!.jobId).toBe("");
    expect(stored()["un-0003"]!.jobId).toBe("");

    // Status of the old records is their own failure, not the new jobs' progress.
    const old = await status("un-0002");
    expect(old.state).toBe("failed");
    expect(old.receivedBytes).toBe(0);
    expect(old.error).toMatch(/Restart restore failed/);
    expect(old.error).not.toMatch(/recovery|archive|password|PAR2|CRC|data-gone/i);

    // The worker advances and saves checkpoints for the new records only.
    await advance();
    expect(stored()["un-0004"]!.resume!.cursor).toBe(1);
    expect(stored()["un-0005"]!.resume!.cursor).toBe(1);
    expect(stored()["un-0002"]!.resume).toEqual(oldA.resume);
    expect(stored()["un-0003"]!.resume).toEqual(oldB.resume);

    // Controls on the old records cannot reach the new jobs.
    await expect(client("pause", { downloadId: "un-0002" })).rejects.toThrow(/no engine job/);
    await expect(client("resume", { downloadId: "un-0003" })).rejects.toThrow(/no engine job/);
    await expect(engineCap("verify-crc", { downloadId: "un-0002" })).rejects.toThrow(/no engine job/);
    await expect(engineCap("repair", { downloadId: "un-0002" })).rejects.toThrow(/no engine job/);
    await expect(engineCap("unpack", { downloadId: "un-0003" })).rejects.toThrow(/no engine job/);
    await engineCap("queue-position", { downloadId: "un-0002", queuePosition: 1 });
    expect(stored()["un-0002"]!.jobId).toBe("");
    expect((await status("un-0004")).state).toBe("downloading");

    // Retry of an old record with its storage still missing fails without removing a new job.
    await expect(client("retry", { downloadId: "un-0003" })).rejects.toThrow();
    expect((await status("un-0005")).state).toBe("downloading");
    expect((await status("un-0003")).error).toMatch(/Retry could not restore/);

    for (let step = 0; step < 4; step++) await advance();
    expect((await status("un-0004")).state).toBe("completed");
    const files = (await client("completed-files", { downloadId: "un-0004" })) as { files: Array<{ path: string }> };
    expect(files.files).toHaveLength(3);
    expect(await client("completed-files", { downloadId: "un-0002" })).toEqual({ files: [] });

    // Removal with file deletion cannot act on files that the record cannot prove are its own.
    await expect(client("remove", { downloadId: "un-0002", keepFiles: false })).rejects.toThrow(/keepFiles/);
    await client("remove", { downloadId: "un-0002", keepFiles: true });
    await client("remove", { downloadId: "un-0003", keepFiles: true });
    expect(Object.keys(stored()).sort()).toEqual(["un-0004", "un-0005"]);
    expect((await status("un-0004")).state).toBe("completed");
    expect(files.files.every((file) => existsSync(file.path))).toBe(true);
    expect((await status("un-0005")).state).toBe("completed");
  });

  it("keeps a failed record away from a job that an earlier record restored into its old id (reverse order)", async () => {
    const gremlins = nzb("gremlins");
    const restored = legacy("movie:gremlins", "un-0007", gremlins.nzbPath, "un-0004", 1);
    delete restored.resume;
    const oldA = legacy("movie:old-a", "un-0001", join(root, "data-gone", "old-a.nzb"), "un-0002", 2);
    docs.set("resume-state", { seq: 4, jobs: { "un-0004": restored, "un-0002": oldA } });
    await mount();

    expect(stored()["un-0004"]!.jobId).toBe("un-0001");
    expect(stored()["un-0002"]!.jobId).toBe("");
    expect((await status("un-0004")).state).toBe("queued");
    expect((await status("un-0002")).state).toBe("failed");
    await advance();
    expect(stored()["un-0002"]!.resume).toEqual(oldA.resume);
    await expect(client("pause", { downloadId: "un-0002" })).rejects.toThrow(/no engine job/);
    expect((await status("un-0004")).state).toBe("downloading");

    // A later restart does not see a false conflict and keeps both outcomes.
    await unmount();
    await mount();
    expect(stored()["un-0004"]!.ownershipConflict).toBeUndefined();
    expect(stored()["un-0002"]!.ownershipConflict).toBeUndefined();
    expect((await status("un-0004")).state).toBe("downloading");
    expect(stored()["un-0004"]!.resume!.cursor).toBe(1);
    expect((await status("un-0002")).state).toBe("failed");
  });

  it("refuses to restore persisted records that share one engine id and keeps their data", async () => {
    // State after the defect: the old record un-0002 holds Gremlins' checkpoint.
    const old = nzb("old-a", nzbs, 1);
    const gremlins = nzb("gremlins", nzbs, 1);
    const oldA = legacy("movie:old-a", "un-0001", old.nzbPath, "un-0002", 2, "gremlins.part1");
    oldA.failedReason = "Previous write failed";
    const newer = legacy("movie:gremlins", "un-0001", gremlins.nzbPath, "un-0004", 4, "gremlins.part1");
    const single = legacy("movie:elf-me", "un-0002", nzb("elf-me", nzbs, 1).nzbPath, "un-0005", 5, "elf-me.part1");
    docs.set("resume-state", { seq: 5, jobs: { "un-0002": oldA, "un-0004": newer, "un-0005": single } });
    await mount();

    for (const id of ["un-0002", "un-0004"]) {
      const current = await status(id);
      expect(current.state).toBe("failed");
      expect(current.error).toMatch(/ambiguous/);
      expect(current.error).not.toMatch(/recovery|archive|password/i);
      expect(stored()[id]!.ownershipConflict).toMatch(/engine job un-0001/);
      await expect(client("retry", { downloadId: id })).rejects.toThrow(/ambiguous/);
      await expect(client("pause", { downloadId: id })).rejects.toThrow(/ambiguous/);
    }
    // The saved checkpoints and ids stay as evidence; nothing is guessed or rewritten.
    expect(stored()["un-0002"]!.resume).toEqual(oldA.resume);
    expect(stored()["un-0004"]!.resume).toEqual(newer.resume);
    expect(stored()["un-0004"]!.jobId).toBe("un-0001");
    // The record without a shared id restores normally and owns its own engine job.
    expect(stored()["un-0005"]!.jobId).toBe("un-0001");
    expect((await status("un-0005")).state).toBe("queued");
    await advance();
    expect((await status("un-0005")).state).toBe("completed");
    expect((await status("un-0002")).state).toBe("failed");

    // The refusal survives a restart, and a new add for the item is a new download.
    await unmount();
    await mount();
    expect((await status("un-0004")).error).toMatch(/ambiguous/);
    const again = await add("movie:gremlins", gremlins.nzbPath);
    expect(again.downloadId).toBe("un-0006");
    await client("remove", { downloadId: "un-0004", keepFiles: true });
    expect(stored()["un-0004"]).toBeUndefined();
  });

  it("restores a failed record when its storage returns, through retry and through reconfigure", async () => {
    const offline = join(root, "data");
    const oldA = legacy("movie:old-a", "un-0001", join(offline, "old-a.nzb"), "un-0002", 2);
    const oldB = legacy("movie:old-b", "un-0002", join(offline, "old-b.nzb"), "un-0003", 3);
    delete oldA.resume;
    delete oldB.resume;
    docs.set("resume-state", { seq: 3, jobs: { "un-0002": oldA, "un-0003": oldB } });
    await mount();
    expect((await status("un-0002")).state).toBe("failed");
    const fresh = await add("movie:fresh", nzb("fresh").nzbPath);
    expect(stored()[fresh.downloadId]!.jobId).toBe("un-0001");
    await advance();

    // The old storage comes back.
    nzb("old-a", offline);
    nzb("old-b", offline);

    // Retry restores un-0003 without touching the fresh job.
    const retried = (await client("retry", { downloadId: "un-0003" })) as Status;
    expect(retried.state).toBe("queued");
    expect(stored()["un-0003"]!.jobId).toBe("un-0002");
    expect((await status(fresh.downloadId)).state).toBe("downloading");

    // Reconfigure replaces the engine and restores every record into new ids.
    await engineCap("configure", { servers: [SERVER] });
    const jobs = stored();
    const ids = [jobs["un-0002"]!.jobId, jobs["un-0003"]!.jobId, jobs[fresh.downloadId]!.jobId];
    expect(new Set(ids).size).toBe(3);
    expect(ids.every(Boolean)).toBe(true);
    expect(Object.values(jobs).every((job) => !job.ownershipConflict)).toBe(true);
    expect(jobs[fresh.downloadId]!.resume!.cursor).toBe(1);

    // Three jobs of three segments each, two jobs advance in each pass.
    for (let step = 0; step < 8; step++) await advance();
    for (const id of ["un-0002", "un-0003", fresh.downloadId]) {
      expect((await status(id)).state).toBe("completed");
      expect(((await client("completed-files", { downloadId: id })) as { files: unknown[] }).files).toHaveLength(3);
    }
  });

  it("keeps an unfinished job bound to its engine when reconfigure cannot save", async () => {
    await mount();
    const first = await add("movie:first", nzb("first").nzbPath);
    await advance();
    const put = ctx.storage.put;
    ctx.storage.put = async (key: string, doc: unknown) => {
      if (key === "server-configuration") throw new Error("storage write failed");
      return put(key, doc);
    };
    await expect(engineCap("configure", { servers: [SERVER] })).rejects.toThrow(/storage write failed/);
    // The record now owns a job in the new engine, so a new download cannot take its old id.
    expect(stored()[first.downloadId]!.jobId).toBe("un-0001");
    expect((await status(first.downloadId)).state).toBe("downloading");
    const second = await add("movie:second", nzb("second").nzbPath);
    expect(stored()[second.downloadId]!.jobId).toBe("un-0002");
    ctx.storage.put = put;
    await unmount();
    await mount();
    expect(Object.values(stored()).every((job) => !job.ownershipConflict)).toBe(true);
    expect(stored()[first.downloadId]!.resume!.cursor).toBe(1);
  });
});
