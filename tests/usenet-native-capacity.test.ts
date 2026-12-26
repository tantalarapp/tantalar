/**
 * Native Usenet staging space, checked separately for download, repair and
 * extraction. The plugin runs in-process with a stub engine, a fixed
 * free-space probe and a test clock, so each byte budget and each recheck is
 * exact. NZB fixtures use 768,000-byte segments, a common article size, and
 * release totals of a 2160p and a 1080p movie. No real data or provider is used.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { existsSync, readFileSync } from "node:fs";
import {
  SPACE_RECHECK_MS,
  decideSpace,
  releaseBytes,
  type StorageInfo,
} from "../plugins/usenet-native/src/capacity.js";
import { ArchiveUnpacker, Par2FileRepairer, postprocessTools } from "../plugins/usenet-native/src/postprocess.js";
import {
  MemoryNntpEngine,
  MemoryNntpTransport,
  SpaceWaitError,
  parseNzb,
  type EngineJob,
  type EngineNzbSource,
  type EngineResumeState,
  type NntpEngine,
  type NntpServerConfig,
  type SpaceWait,
} from "../plugins/usenet-native/src/engine.js";
import { encodeYenc } from "../plugins/usenet-native/src/fixtures.js";
import { spaceWaitWarning, validateDownloadStatus } from "../packages/contracts/src/index.js";

const GB = 1_000_000_000;
const SEGMENT = 768_000;

/** One NZB file entry with real-size segments that sum exactly to `bytes`. */
function nzbFile(name: string, bytes: number): string {
  const segments: string[] = [];
  let left = bytes;
  for (let number = 1; left > 0; number++) {
    const size = Math.min(SEGMENT, left);
    segments.push(`<segment bytes="${size}" number="${number}">${name}.${number}@fixture.invalid</segment>`);
    left -= size;
  }
  return `<file subject="&quot;${name}&quot; yEnc"><groups><group>alt.binaries.test</group></groups><segments>${segments.join("")}</segments></file>`;
}

function writeNzb(dir: string, name: string, files: ReadonlyArray<[string, number]>): string {
  const path = join(dir, `${name}.nzb`);
  writeFileSync(path, `<?xml version="1.0"?><nzb>${files.map(([file, bytes]) => nzbFile(file, bytes)).join("")}</nzb>`);
  return path;
}

/** Six 9.727488 GB RAR volumes (58.364928 GB) and 2.947584 GB of PAR2 data: 61.312512 GB declared. */
function uhdRelease(dir: string, name: string): string {
  return writeNzb(dir, name, [
    ...Array.from({ length: 6 }, (_, i) => [`${name}.part${i + 1}.rar`, 12_666 * SEGMENT] as [string, number]),
    [`${name}.par2`, 3_840_000],
    [`${name}.vol000+512.par2`, 3_833 * SEGMENT],
  ]);
}

/** A 10.752 GB 1080p MKV with no PAR2 data. */
function hdRelease(dir: string, name: string): string {
  return writeNzb(dir, name, [[`${name}.mkv`, 14_000 * SEGMENT]]);
}

afterAll(() => cleanupTempDirectories());

// ---- Pure space arithmetic ---------------------------------------------------------

describe("space arithmetic", () => {
  it("counts the declared release bytes, without a PAR2 allowance", () => {
    const parsed = parseNzb(`<nzb>${nzbFile("a.part1.rar", 12_666 * SEGMENT)}${nzbFile("a.par2", 3_840_000)}</nzb>`);
    expect(releaseBytes(parsed.files)).toBe(9_727_488_000 + 3_840_000);
  });

  it("fits at the exact boundary and waits one byte below it", () => {
    const exact = 10_752_000_000 + 4 * GB + 20 * GB;
    const input = { minFreeBytes: 20 * GB, competingBytes: 4 * GB, neededBytes: 10_752_000_000 };
    expect(decideSpace({ ...input, availableBytes: exact }).fits).toBe(true);
    const waiting = decideSpace({ ...input, availableBytes: exact - 1 });
    expect(waiting).toMatchObject({ fits: false, requiredBytes: exact });
  });

  it("gives core reviewed queue text and validates the provider numbers", () => {
    expect(spaceWaitWarning({ stage: "extract", requiredBytes: 94_400_000_000, availableBytes: 70_000_000_000 })).toBe(
      "Waiting for free space to extract. Needs 88 GB, 65 GB free. Continues automatically.",
    );
    const base = { downloadId: "un-0001", itemKey: "movie", state: "queued", progressPercent: 0, sizeBytes: 1 };
    expect(validateDownloadStatus({ ...base, spaceWait: { stage: "repair", requiredBytes: 2, availableBytes: 1 } }).spaceWait)
      .toEqual({ stage: "repair", requiredBytes: 2, availableBytes: 1 });
    expect(() => validateDownloadStatus({ ...base, spaceWait: { stage: "/etc", requiredBytes: 2, availableBytes: 1 } })).toThrow(/spaceWait/);
    expect(() => validateDownloadStatus({ ...base, spaceWait: { stage: "download", requiredBytes: -1, availableBytes: 1 } })).toThrow(/spaceWait/);
  });
});

// ---- The plugin with a stub engine and fixed budgets -------------------------------

interface StubJob {
  id: string; name: string; state: EngineJob["state"]; totalBytes: number; receivedBytes: number; downloadPath: string; spaceWait?: SpaceWait;
}

class StubEngine implements NntpEngine {
  readonly jobs = new Map<string, StubJob>();
  readonly advanced: string[] = [];
  #seq = 0;
  async add(src: EngineNzbSource) {
    const parsed = parseNzb(readFileSync(src.sourcePath, "utf8"));
    const totalBytes = releaseBytes(parsed.files);
    const id = `stub-${++this.#seq}`;
    this.jobs.set(id, {
      id, name: parsed.name, state: src.resume?.paused ? "paused" : "queued", totalBytes,
      receivedBytes: src.resume?.receivedBytes ?? 0, downloadPath: src.downloadPath,
      ...(src.resume?.spaceWait ? { spaceWait: src.resume.spaceWait } : {}),
    });
    return { id, totalBytes, segmentsTotal: 1 };
  }
  get(id: string): EngineJob | undefined {
    const job = this.jobs.get(id);
    return job && { ...job, segmentsDone: 0, segmentsTotal: 1, warnings: [], outputFiles: [] };
  }
  async advance(id: string) { this.advanced.push(id); }
  pause(id: string) { const job = this.jobs.get(id); if (job && job.state !== "completed" && job.state !== "failed") job.state = "paused"; }
  resume(id: string) { const job = this.jobs.get(id); if (job?.state === "paused") job.state = "queued"; }
  async repair(): Promise<never> { throw new Error("not used"); }
  async unpack(): Promise<never> { throw new Error("not used"); }
  async remove(id: string) { this.jobs.delete(id); }
  snapshot(id: string): EngineResumeState {
    const job = this.jobs.get(id);
    return { paused: job?.state === "paused", cursor: 0, receivedBytes: job?.receivedBytes ?? 0, segmentsDone: 0, warnings: [], files: [], ...(job?.spaceWait ? { spaceWait: job.spaceWait } : {}) };
  }
  async close() {}
}

type Plugin = typeof import("../plugins/usenet-native/src/plugin.js");

describe("usenet-native space for each stage", () => {
  let mod: Plugin;
  let base: string;
  let newRoot: string;
  let oldRoot: string;
  let nzbDir: string;
  let stub: StubEngine;
  let docs: Map<string, unknown>;
  let probes: string[];
  let logs: string[];
  let time = 0;
  const budget = new Map<string, StorageInfo>();
  let ctx: Parameters<NonNullable<Plugin["default"]["mount"]>>[0];

  const client = () => mod.default.handlers["dev.tantalar.capability.download-client"]!;
  const add = (itemKey: string, sourceUrl: string) => client()("add", { kind: "nzb", itemKey, title: itemKey, sourceUrl });
  const status = (downloadId: string) => client()("status", { downloadId });
  /** One worker pass. The interval timer is unreferenced and slower than these calls. */
  const pass = () => client()("advance", {});

  async function mount(config: Record<string, unknown>, keepDocs = false): Promise<void> {
    process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({
      downloadRoots: [newRoot, oldRoot],
      servers: [{ id: "fixture", name: "Fixture", host: "127.0.0.1", port: 9, tls: "implicit", username: "fixture", passwordEnv: "TANTALAR_SECRET_TEST_USENET_PASSWORD", priority: 0, connections: 1 }],
      ...config,
    });
    if (!keepDocs) docs = new Map();
    logs = [];
    ctx = {
      pluginId: "dev.tantalar.plugin.usenet-native",
      config: {},
      emit: async () => undefined,
      log: (_level: string, message: string) => { logs.push(message); },
      invoke: async () => ({ allowDispatch: true }),
      storage: {
        get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
        put: async (key: string, doc: unknown) => { docs.set(key, structuredClone(doc)); },
        delete: async (key: string) => docs.delete(key),
      },
    } as unknown as typeof ctx;
    stub = new StubEngine();
    // The mount creates a real engine and restores saved jobs into it. Restore into the stub instead.
    await mod.default.mount!(ctx);
    mod.setEngine(stub);
    probes = [];
    mod.setStorageProbe((dir) => {
      probes.push(dir);
      const root = [newRoot, oldRoot].find(r => resolve(dir) === r || resolve(dir).startsWith(r + "/"));
      return root ? budget.get(root)! : null;
    });
  }

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), "tantalar-capacity-"));
    newRoot = join(base, "media-downloads-usenet");
    oldRoot = join(base, "sqlite-downloads-usenet");
    nzbDir = join(base, "nzb");
    for (const dir of [newRoot, oldRoot, nzbDir]) execFileSync("mkdir", ["-p", dir]);
    process.env.TANTALAR_SECRET_TEST_USENET_PASSWORD = "fixture-password";
    process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [newRoot] });
    mod = await import("../plugins/usenet-native/src/plugin.js");
    mod.setSpaceClock(() => time);
  });

  afterEach(async () => {
    await mod.default.unmount!(ctx);
  });

  it("adds a large release and downloads it without a speculative PAR2 allowance", async () => {
    // A 61.3 GB release with PAR2 data, 70 GB free and no reserve.
    // The old check asked for 61.3 GB + 116.7 GB of PAR2 space and refused at once.
    budget.set(newRoot, { availableBytes: 70_000_000_000, device: 1 });
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await mount({ minFreeBytes: 0 });
    await expect(add("movie-uhd", uhdRelease(nzbDir, "Fixture.Movie.2160p"))).resolves.toMatchObject({ downloadId: "un-0001", state: "queued" });
    await pass();
    expect(stub.advanced).toEqual(["stub-1"]);
    const shown = await status("un-0001");
    expect(shown.spaceWait).toBeUndefined();
    expect(shown.error).toBeUndefined();
  });

  it("keeps a download that does not fit queued, then continues it when space is free", async () => {
    // 30 GB free, 10 GB reserve: one 10.752 GB job fits (20.752 GB); two need 31.504 GB.
    budget.set(newRoot, { availableBytes: 30 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 30 * GB, device: 2 });
    await mount({ minFreeBytes: 10 * GB });
    await add("movie-a", hdRelease(nzbDir, "Fixture.A.1080p"));
    await expect(add("movie-b", hdRelease(nzbDir, "Fixture.B.1080p"))).resolves.toMatchObject({ downloadId: "un-0002", state: "queued" });
    await pass();
    expect(stub.advanced).toEqual(["stub-1"]);
    await expect(status("un-0002")).resolves.toMatchObject({
      state: "queued",
      spaceWait: { stage: "download", requiredBytes: 31_504_000_000, availableBytes: 30 * GB },
    });
    expect((await status("un-0002")).error).toBeUndefined();
    expect(logs.filter(line => line.startsWith("un-0002: Waiting for free space"))).toEqual([
      `un-0002: Waiting for free space in ${newRoot} for download. Needs 31.5 GB: this stage 10.8 GB, other active downloads 10.8 GB, reserve 10.0 GB. Available 30.0 GB.`,
    ]);

    // Job A downloads 6 GB. The bytes move from its reservation to the disk: B still waits.
    stub.jobs.get("stub-1")!.receivedBytes = 6 * GB;
    budget.set(newRoot, { availableBytes: 24 * GB, device: 1 });
    time += SPACE_RECHECK_MS;
    await pass();
    expect(stub.advanced.filter(id => id === "stub-2")).toEqual([]);

    // Job A completes and its files are imported elsewhere.
    stub.jobs.get("stub-1")!.state = "completed";
    budget.set(newRoot, { availableBytes: 30 * GB, device: 1 });
    // The recheck waits for its interval.
    await pass();
    expect(stub.advanced.filter(id => id === "stub-2")).toEqual([]);
    time += SPACE_RECHECK_MS;
    await pass();
    expect(stub.advanced.filter(id => id === "stub-2")).toEqual(["stub-2"]);
    await expect(status("un-0002")).resolves.not.toHaveProperty("spaceWait");
  });

  it("measures a waiting job at most once in each recheck interval", async () => {
    budget.set(newRoot, { availableBytes: 5 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await mount({});
    await add("movie-wait", hdRelease(nzbDir, "Fixture.Wait.1080p"));
    probes = [];
    for (let i = 0; i < 20; i++) await pass();
    await client()("list", {});
    await status("un-0001");
    expect(probes).toEqual([newRoot]);
    time += SPACE_RECHECK_MS - 1;
    await pass();
    expect(probes).toEqual([newRoot]);
    time += 1;
    await pass();
    expect(probes).toEqual([newRoot, newRoot]);
    expect(stub.advanced).toEqual([]);
  });

  it("does not measure an admitted download again", async () => {
    budget.set(newRoot, { availableBytes: 200 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await mount({});
    await add("movie-idle", hdRelease(nzbDir, "Fixture.Idle.1080p"));
    await pass();
    probes = [];
    time += 10 * SPACE_RECHECK_MS;
    for (let i = 0; i < 5; i++) await pass();
    await client()("list", {});
    await status("un-0001");
    expect(stub.advanced).toHaveLength(6);
    expect(probes).toEqual([]);
  });

  it("lets a smaller job that fits run while a larger job waits", async () => {
    budget.set(newRoot, { availableBytes: 40 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await mount({ minFreeBytes: 5 * GB, maxConcurrent: 1 });
    await add("movie-uhd", uhdRelease(nzbDir, "Fixture.Big.2160p"));
    await add("movie-hd", hdRelease(nzbDir, "Fixture.Small.1080p"));
    await pass();
    // The waiting UHD job does not take the only slot.
    expect(stub.advanced).toEqual(["stub-2"]);
    await expect(status("un-0001")).resolves.toMatchObject({ state: "queued", spaceWait: { stage: "download" } });
  });

  it("checks the actual filesystem and counts old-root jobs only when they share it", async () => {
    budget.set(newRoot, { availableBytes: 30 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 1 * GB, device: 2 });
    await mount({ minFreeBytes: 5 * GB, maxConcurrent: 3 });
    // An unfinished job from before the root change, in the old root.
    const legacy = await add("movie-legacy", hdRelease(nzbDir, "Fixture.Legacy"));
    const legacyPath = join(oldRoot, "un-0001");
    const saved = (docs.get("resume-state") as { jobs: Record<string, { downloadPath: string; jobId: string }> }).jobs[legacy.downloadId]!;
    saved.downloadPath = legacyPath;
    stub.jobs.get(saved.jobId)!.downloadPath = legacyPath;
    stub.jobs.get(saved.jobId)!.receivedBytes = 2 * GB;
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await add("movie-new", hdRelease(nzbDir, "Fixture.New.1080p"));
    await pass();
    expect(stub.advanced).toEqual(["stub-1", "stub-2"]);

    // Same pool for both roots: the legacy job's 8.752 GB remaining counts for a third job.
    // 10.752 + 8.752 + 10.752 + 5 = 35.256 GB > 30 GB.
    budget.set(oldRoot, { availableBytes: 30 * GB, device: 1 });
    await add("movie-third", hdRelease(nzbDir, "Fixture.Third.1080p"));
    await pass();
    await expect(status("un-0003")).resolves.toMatchObject({ spaceWait: { stage: "download", requiredBytes: 35_256_000_000 } });
  });

  it("keeps the quota refusal and does not refuse a job for free space", async () => {
    budget.set(newRoot, { availableBytes: 4 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await mount({ minFreeBytes: 5 * GB, maxJobBytes: 8 * GB });
    await expect(add("movie-big", hdRelease(nzbDir, "Fixture.Big.1080p"))).rejects.toThrow(/job size 10752000000 exceeds quota 8000000000/);
    // Below the reserve: the job is added and waits; the reserve stays free.
    await mod.default.unmount!(ctx);
    await mount({ minFreeBytes: 5 * GB });
    await expect(add("movie-low", hdRelease(nzbDir, "Fixture.Low.1080p"))).resolves.toMatchObject({ state: "queued" });
    await pass();
    expect(stub.advanced).toEqual([]);
    await expect(status("un-0001")).resolves.toMatchObject({ spaceWait: { requiredBytes: 15_752_000_000, availableBytes: 4 * GB } });
  });

  it("retries a failed job without a space refusal; the worker checks its remaining bytes", async () => {
    budget.set(newRoot, { availableBytes: 40 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await mount({ minFreeBytes: 5 * GB });
    await add("movie-one", hdRelease(nzbDir, "Fixture.One.1080p"));
    const one = stub.jobs.get("stub-1")!;
    one.receivedBytes = 1 * GB;
    await pass(); // Saves the 1 GB checkpoint.
    one.state = "failed";
    budget.set(newRoot, { availableBytes: 6 * GB, device: 1 });
    await expect(client()("retry", { downloadId: "un-0001" })).resolves.toMatchObject({ downloadId: "un-0001" });
    await pass();
    // 9.752 GB remaining + 5 GB reserve = 14.752 GB.
    await expect(status("un-0001")).resolves.toMatchObject({ state: "queued", spaceWait: { requiredBytes: 14_752_000_000 } });
  });

  it("reserves a resumed repair before admitting a second transfer", async () => {
    budget.set(newRoot, { availableBytes: 15 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await mount({ minFreeBytes: 0, maxConcurrent: 2 });
    await add("movie-a", hdRelease(nzbDir, "Fixture.A.1080p"));
    await pass();
    const first = stub.jobs.get("stub-1")!;
    first.receivedBytes = first.totalBytes;
    first.spaceWait = { stage: "repair", neededBytes: 10 * GB };
    time += SPACE_RECHECK_MS;
    await add("movie-b", hdRelease(nzbDir, "Fixture.B.1080p"));
    await pass();
    expect(stub.advanced).toEqual(["stub-1", "stub-1"]);
    await expect(status("un-0002")).resolves.toMatchObject({
      spaceWait: { stage: "download", requiredBytes: 20_752_000_000, availableBytes: 15 * GB },
    });
    first.state = "completed";
    time += SPACE_RECHECK_MS;
    await pass();
    expect(stub.advanced.at(-1)).toBe("stub-2");
  });

  it("waits for repair space, respects Pause and Remove, and keeps the wait across restart", async () => {
    budget.set(newRoot, { availableBytes: 100 * GB, device: 1 });
    budget.set(oldRoot, { availableBytes: 900 * GB, device: 2 });
    await mount({ minFreeBytes: 10 * GB });
    await add("movie-repair", hdRelease(nzbDir, "Fixture.Repair.1080p"));
    await pass();
    // The engine finished the download and reported that repair needs 120 GB now.
    const job = stub.jobs.get("stub-1")!;
    job.receivedBytes = job.totalBytes;
    job.spaceWait = { stage: "repair", neededBytes: 120 * GB };
    // The first wait after a stage change must be visible immediately.
    await pass();
    expect(stub.advanced).toEqual(["stub-1"]);
    await expect(status("un-0001")).resolves.toMatchObject({
      state: "queued", progressPercent: 99, spaceWait: { stage: "repair", requiredBytes: 130 * GB, availableBytes: 100 * GB },
    });

    // Explicit Pause wins: no space check, no advance, no wait shown.
    await client()("pause", { downloadId: "un-0001" });
    probes = [];
    time += SPACE_RECHECK_MS;
    await pass();
    expect(probes).toEqual([]);
    expect(stub.advanced).toEqual(["stub-1"]);
    const paused = await status("un-0001");
    expect(paused.state).toBe("paused");
    expect(paused.spaceWait).toBeUndefined();
    await client()("resume", { downloadId: "un-0001" });

    // Restart: the saved checkpoint keeps the repair wait and the saved bytes.
    await pass();
    await mod.default.unmount!(ctx);
    await mount({ minFreeBytes: 10 * GB }, true);
    // The mount restored the job into a real engine; restore it again into the stub.
    const saved = (docs.get("resume-state") as { jobs: Record<string, { resume: EngineResumeState }> }).jobs["un-0001"]!;
    expect(saved.resume.spaceWait).toEqual({ stage: "repair", neededBytes: 120 * GB });

    budget.set(newRoot, { availableBytes: 131 * GB, device: 1 });
    stub.jobs.clear();
    await expect(client()("retry", { downloadId: "un-0001" })).resolves.toMatchObject({ state: "queued" });
    expect(stub.jobs.get("stub-1")?.spaceWait).toEqual({ stage: "repair", neededBytes: 120 * GB });
    await pass();
    expect(stub.advanced).toEqual(["stub-1"]);

    // Remove still works and forgets the wait.
    await expect(client()("remove", { downloadId: "un-0001", keepFiles: true })).resolves.toEqual({ removed: true });
  });
});

// ---- Post-processing waits instead of failing ---------------------------------------

describe("post-processing space", () => {
  const limit = 64 * 1024 * 1024;

  it("reports a space wait for extraction and repair when other active downloads hold the free space", async () => {
    const root = mkdtempSync(join(tmpdir(), "tantalar-capacity-post-"));
    writeFileSync(join(root, "data.mp4"), randomBytes(64 * 1024));
    execFileSync(postprocessTools.archive!, ["a", "data.zip", "data.mp4"], { cwd: root, stdio: "pipe" });
    execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s4096", "-r10", "data.par2", "data.mp4"], { cwd: root, stdio: "pipe" });
    const seen: string[] = [];
    // More than any disk holds, so space that another process frees cannot end the wait.
    const holdAll = async (dir: string) => { seen.push(dir); return Number.MAX_SAFE_INTEGER; };

    const extract = new ArchiveUnpacker(limit, 0, holdAll).unpack(join(root, "data.zip"), join(root, "out"));
    await expect(extract).rejects.toBeInstanceOf(SpaceWaitError);
    await expect(extract).rejects.toMatchObject({ stage: "extract", neededBytes: 65_536 });
    const repair = new Par2FileRepairer(limit, 0, holdAll).repair(root, ["data.mp4", "data.par2"]);
    await expect(repair).rejects.toMatchObject({ stage: "repair", neededBytes: 131_072 });
    expect(seen).toEqual([join(root, "out"), root]);

    // The size limit stays a failure, not a wait.
    const tooBig = new ArchiveUnpacker(10, 0).unpack(join(root, "data.zip"), join(root, "out"));
    await expect(tooBig).rejects.toThrow(/size limit/);
    await expect(tooBig).rejects.not.toBeInstanceOf(SpaceWaitError);

    // Without competing downloads the same extraction succeeds.
    const result = await new ArchiveUnpacker(limit, 0, async () => 0).unpack(join(root, "data.zip"), join(root, "out"));
    expect(result.files).toEqual([join(root, "out", "data.mp4")]);
  });

  it("keeps the engine job queued with its files, saves the wait, and completes after restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "tantalar-capacity-engine-"));
    const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 1 };
    const articles = new Map([["archive@fixture.invalid", encodeYenc(Buffer.from("fixture"), "movie.zip", 1, 1)]]);
    writeFileSync(join(root, "movie.nzb"), '<nzb><file subject="movie.zip"><segments><segment number="1" bytes="7">archive@fixture.invalid</segment></segments></file></nzb>');
    let space = false;
    const unpacker = {
      unpack: async (_path: string, dir: string) => {
        if (!space) throw new SpaceWaitError("extract", 5_000, "Waiting for free space for extraction.");
        writeFileSync(join(dir, "movie.mp4"), "video");
        return { unpacked: true, files: [join(dir, "movie.mp4")], detail: "Extracted 1 files." };
      },
    };
    const deps = { servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer: new Par2FileRepairer(limit, 0), unpacker };
    let engine = new MemoryNntpEngine(deps);
    try {
      const source = { sourceKind: "nzb-path" as const, sourcePath: join(root, "movie.nzb"), downloadPath: join(root, "download") };
      const job = await engine.add(source);
      await engine.advance(job.id);
      expect(engine.get(job.id)).toMatchObject({ state: "queued", spaceWait: { stage: "extract", neededBytes: 5_000 } });
      expect(engine.get(job.id)?.failureReason).toBeUndefined();
      expect(existsSync(join(root, "download", "movie.zip"))).toBe(true);
      const resume = engine.snapshot(job.id);
      expect(resume.spaceWait).toEqual({ stage: "extract", neededBytes: 5_000 });

      // Pause while waiting stays paused.
      engine.pause(job.id);
      await engine.advance(job.id);
      expect(engine.get(job.id)?.state).toBe("paused");
      engine.resume(job.id);

      await engine.close();
      engine = new MemoryNntpEngine(deps);
      const restored = await engine.add({ ...source, resume });
      expect(engine.get(restored.id)?.spaceWait).toEqual({ stage: "extract", neededBytes: 5_000 });
      space = true;
      await engine.advance(restored.id);
      expect(engine.get(restored.id)).toMatchObject({ state: "completed" });
      expect(engine.get(restored.id)?.spaceWait).toBeUndefined();
      expect(engine.get(restored.id)?.outputFiles).toContain("movie.mp4");
    } finally { await engine.close(); }
  });
});
