/**
 * Downloads shows what a native Usenet job does: verification, PAR2 repair
 * and extraction with real progress, the time of the phase, and the article
 * counts of a job that missed articles. PAR2 tests run the real par2cmdline
 * 0.8.1 on generated data; the stall timer tests use small shell scripts
 * that print par2cmdline progress lines. No real release or provider is used.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { DownloadJobStore, migrate, openDatabase, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import {
  PAR2_TIMEOUT_MESSAGE,
  Par2FileRepairer,
  Par2Progress,
  postprocessTools,
  runPar2,
} from "../plugins/usenet-native/src/postprocess.js";
import {
  MemoryNntpEngine,
  MemoryNntpTransport,
  crc32,
  type EngineJob,
  type EngineNzbSource,
  type EngineResumeState,
  type NntpEngine,
  type NntpServerConfig,
  type Par2Repairer,
  type StageProgress,
  type Unpacker,
} from "../plugins/usenet-native/src/engine.js";
import { encodeYenc } from "../plugins/usenet-native/src/fixtures.js";
import { EXTRACTION_FAILURE_REASONS, validateDownloadStatus } from "../packages/contracts/src/index.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { DownloadActivities, PAR2_TIMEOUT_REASON, QueueJobOwners, syncDownloadJobs } from "../apps/server/src/download-manager.js";

afterAll(() => cleanupTempDirectories());

const limit = 256 * 1024 * 1024;
const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 4 };

// ---- PAR2 progress from the real tool ------------------------------------------------

describe("PAR2 progress", () => {
  it("reports real par2cmdline 0.8.1 progress for each repair step, with no file names", async () => {
    expect(postprocessTools.par2, "Install par2cmdline for the integration tests").toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), "tantalar-par2-progress-"));
    // A private-looking name: no report may contain it.
    const name = "Private.Release.Name.2160p.mkv";
    const payload = randomBytes(6 * 1024 * 1024);
    writeFileSync(join(dir, name), payload);
    writeFileSync(join(dir, "small.bin"), randomBytes(256 * 1024));
    execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s65536", "-r10", "recovery.par2", name, "small.bin"], { cwd: dir, stdio: "pipe" });
    const damaged = Buffer.from(payload);
    damaged.fill(0, 1_000_000, 1_200_000);
    writeFileSync(join(dir, name), damaged);
    const reports: StageProgress[] = [];
    const result = await new Par2FileRepairer(limit, 0).repair(dir, readdirSync(dir), undefined, p => reports.push(p));
    expect(result.repaired).toBe(true);
    expect(readFileSync(join(dir, name)).equals(payload)).toBe(true);
    expect(JSON.stringify(reports)).not.toMatch(/Private|Release|mkv|par2/);
    // The steps arrive in order, and each one reaches its end.
    const steps = reports.map(r => r.step).filter((step, i, all) => step !== all[i - 1]);
    expect(steps).toEqual(["preparing", "loading", "scanning", "constructing", "solving", "rebuilding", "rechecking"]);
    for (const step of ["preparing", "loading", "scanning", "rechecking"] as const) {
      const percents = reports.filter(r => r.step === step && r.percent !== undefined).map(r => r.percent!);
      expect(percents.length, step).toBeGreaterThan(1);
      // Within a step the percent never moves back.
      expect(percents.every((value, i) => i === 0 || value >= percents[i - 1]!), step).toBe(true);
      expect(Math.max(...percents), step).toBeGreaterThanOrEqual(99);
    }
    expect(reports.filter(r => r.step === "rebuilding").some(r => (r.percent ?? 0) > 50)).toBe(true);
  });

  it("counts empty and corrupt files and recognises the two matrix steps before rebuilding", () => {
    const reports: StageProgress[] = [];
    const parser = new Par2Progress(new Map([["a", 30], ["b", 70]]), 1, p => reports.push(p));
    parser.push('Verifying source files:\nTarget: "a" - empty.\nFile: "b" - no data found.\n');
    expect(reports.at(-1)).toEqual({ step: "scanning", percent: 100 });
    parser.push("Computing Reed Solomon matrix.\nConstructing: 72.0%\rSolving: 4.0%\rRepairing: 0.1%\r");
    expect(reports.slice(-3)).toEqual([
      { step: "constructing", percent: 72 }, { step: "solving", percent: 4 }, { step: "rebuilding", percent: 0.1 },
    ]);
    parser.push('Verifying repaired files:\nOpening: "a"\nScanning: 50.0%\r');
    expect(reports.at(-1)).toEqual({ step: "rechecking", percent: 15 });
  });

  it("keeps one bounded line, drops an overlong one and reads multi-file scans by bytes", () => {
    const reports: StageProgress[] = [];
    const parser = new Par2Progress(new Map([["a.rar", 300], ["b.rar", 100]]), 2, p => reports.push(p));
    parser.push(`Loading "x".\nLoading: 50.0%\rLoaded 4 new packets\n`);
    parser.push(`${"Scanning: 99.0%".padStart(5_000, "x")}\r`);
    parser.push("Verifying source files:\n\nOpening: \"a.rar\"\nScanning: 50.0%\r");
    parser.push("Target: \"a.rar\" - damaged. Found 1 of 3 data blocks.\nOpening: \"b.rar\"\nScanning: 50.0%\r");
    parser.push("Target: \"b.rar\" - found.\n");
    expect(reports.map(r => [r.step, r.percent])).toEqual([
      ["loading", 25], ["loading", 50],
      ["scanning", 0], ["scanning", 37.5], ["scanning", 75], ["scanning", 87.5], ["scanning", 100],
    ]);
    // The tail for the final message is bounded.
    parser.push("x".repeat(200_000));
    expect(parser.tail.length).toBeLessThanOrEqual(64 * 1024);
  });
});

// ---- The PAR2 stall timer --------------------------------------------------------------

describe("PAR2 stall timer", () => {
  const scripts = mkdtempSync(join(tmpdir(), "tantalar-par2-scripts-"));
  const script = (name: string, body: string) => {
    const path = join(scripts, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o700);
    return path;
  };
  const parser = () => new Par2Progress(new Map([["a", 100]]), 1, () => undefined);

  it("restarts on real advance, so a long repair that moves continues", async () => {
    const advancing = script("advancing.sh", `printf 'Verifying source files:\\nOpening: "a"\\n'\nfor i in 1 2 3 4 5 6 7 8; do printf 'Scanning: %d0.0%%\\r' $i; sleep 0.1; done\nexit 0`);
    // 0.8 s in total, longer than the 350 ms limit, but never 350 ms without an advance.
    await expect(runPar2(advancing, [], scripts, parser(), 350)).resolves.toBeUndefined();
  });

  it("stops a repair whose output repeats without advance and says it made no progress", async () => {
    const stalled = script("stalled.sh", `printf 'Verifying source files:\\nOpening: "a"\\n'\nfor i in 1 2 3 4 5 6 7 8 9 10; do printf 'Scanning: 5.0%%\\r'; sleep 0.1; done\nexit 0`);
    await expect(runPar2(stalled, [], scripts, parser(), 350)).rejects.toThrow(PAR2_TIMEOUT_MESSAGE);
  });

  it("keeps missing recovery blocks and cancellation apart from a timeout", async () => {
    const short = script("short.sh", `printf 'Repair is not possible.\\nYou need 12 more recovery blocks to be able to repair.\\n'\nexit 2`);
    const error = await runPar2(short, [], scripts, parser(), 10_000).catch((e: unknown) => e as Error);
    expect(error.message).toBe("PAR2 could not recover this release: it needs 12 more recovery blocks. Search for another release or add a fill server.");
    const slow = script("slow.sh", "sleep 5");
    const controller = new AbortController();
    const cancelled = runPar2(slow, [], scripts, parser(), 10_000, controller.signal);
    setTimeout(() => controller.abort(), 50);
    const aborted = await cancelled.catch((e: unknown) => e as Error);
    expect(aborted.name).toBe("AbortError");
    expect(aborted.message).not.toContain("no progress");
  });

  it.each([
    ["the system stops it", "kill -9 $$", false],
    ["it cannot read or write a file", "exit 6", false],
    ["it has not enough memory", "exit 8", false],
    ["the repair is not possible", "exit 2", true],
    ["the recovery data is not sufficient", "exit 4", true],
    ["the repaired files are not correct", "exit 5", true],
  ])("blames the release only when the repair itself fails: %s", async (_name, end, releaseFault) => {
    const tool = script("ends.sh", end);
    const error = await runPar2(tool, [], scripts, parser(), 10_000).catch((e: unknown) => e as Error);
    expect(error?.message).toBe(releaseFault ? "PAR2 could not recover this release. Search for another release or add a fill server." : "PAR2 repair stopped before it finished.");
  });

  it("gives the engine the timeout text when the real par2 stalls past its limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-par2-timeout-"));
    writeFileSync(join(dir, "a.bin"), randomBytes(2 * 1024 * 1024));
    execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-r10", "a.par2", "a.bin"], { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "a.bin"), randomBytes(2 * 1024 * 1024));
    // A 1 ms limit expires before par2cmdline prints its first line.
    await expect(new Par2FileRepairer(limit, 0, undefined, 1).repair(dir, readdirSync(dir))).rejects.toThrow(PAR2_TIMEOUT_MESSAGE);
    expect(readdirSync(dir).some(name => name.startsWith(".tantalar-"))).toBe(false);
  });
});

// ---- Engine phases and article counts ------------------------------------------------

/** An NZB of one video and one PAR2 file. Articles in `missing` are absent on the server. */
function release(dir: string, missing: (file: string, n: number) => boolean) {
  const files: Array<[string, Buffer]> = [["movie.mkv", randomBytes(32 * 1024)], ["movie.par2", randomBytes(40 * 1024)]];
  const articles = new Map<string, string>();
  let id = 0;
  const xml = files.map(([name, data]) => {
    const chunks = Array.from({ length: Math.ceil(data.length / 8192) }, (_, n) => data.subarray(n * 8192, (n + 1) * 8192));
    return `<file subject="${name}"><segments>${chunks.map((chunk, n) => {
      const messageId = `a-${id++}@fixture.invalid`;
      if (!missing(name, n)) articles.set(messageId, encodeYenc(chunk, name, n + 1, chunks.length).replace(`crc32=${crc32(chunk)}`, `pcrc32=${crc32(chunk)}`));
      return `<segment number="${n + 1}" bytes="${chunk.length}">${messageId}</segment>`;
    }).join("")}</segments></file>`;
  }).join("");
  writeFileSync(join(dir, "release.nzb"), `<nzb>${xml}</nzb>`);
  return { articles, video: files[0]![1], source: { sourceKind: "nzb-path" as const, sourcePath: join(dir, "release.nzb"), downloadPath: join(dir, "download") } };
}

describe("engine activity", () => {
  it("reports the repair phase and its step while PAR2 runs, then clears it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-engine-activity-"));
    const { articles, video, source } = release(dir, (file, n) => file === "movie.mkv" && n === 2);
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    let clock = 1_000;
    let seen: EngineJob["activity"];
    const repairer: Par2Repairer = {
      available: true,
      async repair(path, _targets, _signal, progress) {
        progress?.({ step: "rebuilding", percent: 42.5 });
        clock = 61_000;
        seen = engine.get(job.id)?.activity;
        await gate;
        writeFileSync(join(path, "movie.mkv"), video);
        return { repaired: true, missingBlocks: 0, recoveredFiles: ["movie.mkv"], detail: "" };
      },
    };
    const unpacker: Unpacker = { unpack: async () => ({ unpacked: false, files: [], detail: "" }) };
    const engine: NntpEngine = new MemoryNntpEngine({ servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer, unpacker, now: () => clock });
    const job = await engine.add(source);
    try {
      const running = (async () => { for (let i = 0; i < 20 && engine.get(job.id)?.state !== "completed"; i++) await engine.advance(job.id); })();
      for (let i = 0; i < 100 && !seen; i++) await new Promise(resolve => setTimeout(resolve, 10));
      expect(seen).toEqual({ phase: "repairing", step: "rebuilding", percent: 42.5, startedAt: 1_000 });
      expect(engine.get(job.id)).toMatchObject({ segmentsMissing: 1, activity: { phase: "repairing" } });
      open();
      await running;
      expect(engine.get(job.id)?.state).toBe("completed");
      expect(engine.get(job.id)?.activity).toBeUndefined();
    } finally { open(); await engine.close(); }
  });

  it("counts every checked article that no server delivered, and keeps the count across restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-engine-missing-"));
    // Every payload article is missing and no byte arrives.
    const { articles, source } = release(dir, file => file === "movie.mkv");
    const repairer: Par2Repairer = { available: true, repair: async () => { throw new Error("not reached"); } };
    const unpacker: Unpacker = { unpack: async () => ({ unpacked: false, files: [], detail: "" }) };
    const deps = { passMs: 0, servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer, unpacker };
    let engine: NntpEngine = new MemoryNntpEngine(deps);
    const job = await engine.add(source);
    await engine.advance(job.id);
    expect(engine.get(job.id)).toMatchObject({ receivedBytes: 0, segmentsDone: 4, segmentsTotal: 9, segmentsMissing: 4 });
    const resume = engine.snapshot(job.id);
    expect(resume.segmentsMissing).toBe(4);
    await engine.close();
    engine = new MemoryNntpEngine(deps);
    await engine.add({ ...source, resume });
    expect(engine.get(job.id)?.segmentsMissing).toBe(4);
    // A checkpoint from before the count: one warning for each missing payload article.
    const { segmentsMissing: _, ...older } = resume;
    engine = new MemoryNntpEngine(deps);
    await engine.add({ ...source, resume: older as EngineResumeState });
    expect(engine.get(job.id)?.segmentsMissing).toBe(4);
    await engine.close();
  });
});

// ---- Plugin status ------------------------------------------------------------------------

type Plugin = typeof import("../plugins/usenet-native/src/plugin.js");

class FixedEngine implements NntpEngine {
  job: Partial<EngineJob> = {};
  #id = "";
  async add(_src: EngineNzbSource) { this.#id = "fixed-1"; return { id: this.#id, totalBytes: 9_000, segmentsTotal: 5_200 }; }
  get(id: string): EngineJob | undefined {
    if (id !== this.#id) return undefined;
    return { id, name: "x", state: "queued", totalBytes: 9_000, receivedBytes: 0, segmentsDone: 0, segmentsTotal: 5_200, segmentsMissing: 0, warnings: [], outputFiles: [], ...this.job };
  }
  async advance() {}
  pause() {}
  resume() {}
  async repair(): Promise<never> { throw new Error("not used"); }
  async unpack(): Promise<never> { throw new Error("not used"); }
  async remove() {}
  snapshot(): EngineResumeState { return { cursor: 0, receivedBytes: 0, segmentsDone: 0, warnings: [], files: [] }; }
  async close() {}
}

describe("usenet-native status", () => {
  let mod: Plugin;
  let ctx: Parameters<NonNullable<Plugin["default"]["mount"]>>[0];
  afterEach(async () => { await mod.default.unmount!(ctx); });

  it("reports checked and missing articles, the repair phase and its time, without names", async () => {
    const root = mkdtempSync(join(tmpdir(), "tantalar-status-"));
    const nzb = join(root, "Private.Name.nzb");
    execFileSync("mkdir", ["-p", join(root, "downloads")]);
    writeFileSync(nzb, `<nzb><file subject="&quot;Private.Name.mkv&quot; yEnc"><segments><segment bytes="9000" number="1">p-1@fixture.invalid</segment></segments></file></nzb>`);
    process.env.TANTALAR_SECRET_TEST_USENET_PASSWORD = "fixture-password";
    process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({
      downloadRoots: [join(root, "downloads")],
      servers: [{ id: "fixture", name: "Fixture", host: "127.0.0.1", port: 9, tls: "implicit", username: "fixture", passwordEnv: "TANTALAR_SECRET_TEST_USENET_PASSWORD", priority: 0, connections: 1 }],
    });
    mod = await import("../plugins/usenet-native/src/plugin.js");
    const now = 5_000_000;
    mod.setSpaceClock(() => now);
    const docs = new Map<string, unknown>();
    ctx = {
      pluginId: "dev.tantalar.plugin.usenet-native", config: {}, emit: async () => undefined, log: () => undefined,
      invoke: async () => ({ allowDispatch: true }),
      storage: {
        get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
        put: async (key: string, doc: unknown) => { docs.set(key, structuredClone(doc)); },
        delete: async (key: string) => docs.delete(key),
      },
    } as unknown as typeof ctx;
    await mod.default.mount!(ctx);
    const engine = new FixedEngine();
    mod.setEngine(engine);
    const client = mod.default.handlers["dev.tantalar.capability.download-client"]!;
    const added = await client("add", { kind: "nzb", itemKey: "movie", title: "movie", sourceUrl: nzb }) as { downloadId: string };
    const status = async () => validateDownloadStatus(await client("status", { downloadId: added.downloadId }));
    expect(await status()).toMatchObject({ state: "queued" });
    expect((await status()).articles).toBeUndefined();
    // 4,900 of 5,200 articles checked, every one missing, no byte received.
    engine.job = { state: "downloading", segmentsDone: 4_900, segmentsMissing: 4_900 };
    expect(await status()).toMatchObject({ state: "downloading", progressPercent: 0, articles: { checked: 4_900, total: 5_200, missing: 4_900 } });
    engine.job = { state: "downloading", receivedBytes: 8_000, segmentsDone: 5_200, segmentsMissing: 3, activity: { phase: "repairing", step: "scanning", percent: 12.34, startedAt: now - 125_000 } };
    const repairing = await status();
    expect(repairing.state).toBe("downloading");
    expect(repairing.activity).toEqual({ phase: "repairing", step: "scanning", elapsedMs: 125_000, percent: 12.3 });
    expect(JSON.stringify(repairing)).not.toContain("Private");
    // The sample is advice for the transfer only. Repair already uses the real counts.
    engine.job = { ...engine.job, availability: { sampled: 64, missing: 2 } };
    expect((await status()).availability).toBeUndefined();
    engine.job = { state: "downloading", receivedBytes: 100, segmentsDone: 50, availability: { sampled: 64, missing: 2 } };
    expect((await status()).availability).toEqual({ sampled: 64, missing: 2 });
    // Every article arrived: the yEnc overhead in the NZB size must not read as a transfer that stopped at 97%.
    engine.job = { state: "failed", receivedBytes: 8_730, segmentsDone: 5_200, failureReason: "Archive extraction failed [damaged]: x" };
    expect(await status()).toMatchObject({ state: "failed", progressPercent: 100, receivedBytes: 8_730 });
    engine.job = { ...engine.job, segmentsMissing: 1 };
    expect((await status()).progressPercent).toBe(97);
    // A paused job shows its state, not old work.
    engine.job = { state: "paused", receivedBytes: 8_000, segmentsDone: 5_200, segmentsMissing: 3 };
    expect((await status()).activity).toBeUndefined();
    expect((await status()).articles).toBeUndefined();
  });
});

// ---- Core ------------------------------------------------------------------------------------

describe("core queue", () => {
  let db: Kysely<Db> | null = null;
  afterEach(async () => db?.destroy());

  it("drops invalid activity and article counts instead of failing the status", () => {
    const base = { downloadId: "d", itemKey: "i", state: "downloading", progressPercent: 1, sizeBytes: 1 };
    const invalid = validateDownloadStatus({ ...base, activity: { phase: "rm -rf", elapsedMs: 1 }, articles: { checked: 2, total: 1, missing: 0 } });
    expect(invalid).not.toHaveProperty("activity");
    expect(invalid).not.toHaveProperty("articles");
    expect(validateDownloadStatus({ ...base, activity: { phase: "extracting", elapsedMs: 1, percent: 101 } }).activity).toEqual({ phase: "extracting", elapsedMs: 1 });
    expect(validateDownloadStatus({ ...base, articles: { checked: 3, total: 4, missing: 3 } }).articles).toEqual({ checked: 3, total: 4, missing: 3 });
    expect(validateDownloadStatus({ ...base, articles: { checked: 3, total: 4, missing: 4 } })).not.toHaveProperty("articles");
  });

  it("keeps live activity in memory, ages its time and drops it when no sync confirms it", () => {
    let now = 0;
    const live = new DownloadActivities(() => now);
    live.set("a", { activity: { phase: "verifying", step: "checksums", elapsedMs: 1_000, percent: 5 } });
    now = 2_000;
    expect(live.get("a")).toEqual({ activity: { phase: "verifying", step: "checksums", elapsedMs: 3_000, percent: 5 } });
    now = 20_000;
    expect(live.get("a")).toEqual({});
  });

  it.each([
    [PAR2_TIMEOUT_MESSAGE, PAR2_TIMEOUT_REASON],
    ["PAR2 could not recover this release: it needs 12 more recovery blocks. Search for another release or add a fill server.",
      "Repair needs 12 more recovery blocks. Search for another release."],
    ["Archive extraction failed [stopped]: 7-Zip was stopped.", EXTRACTION_FAILURE_REASONS.stopped],
    // The text after the code holds the words of other rules. The code decides.
    ["Archive extraction failed [storage]: password timed out PAR2 CRC", EXTRACTION_FAILURE_REASONS.storage],
  ])("gives a stalled PAR2 repair its own queue text, apart from missing blocks (%s)", async (error, reason) => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-par2-reason-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const pluginId = "dev.tantalar.plugin.usenet-native";
    const { record } = await jobs.create({ itemKey: "m", title: "m", source: "usenet", providerPluginId: pluginId, providerJobId: "m", sourceRef: `sha256:${"b".repeat(64)}` });
    const container = new ServiceContainer();
    let state = "downloading";
    container.register({ pluginId, capability: "dev.tantalar.capability.download-client", invoke: async () => ({
      downloadId: "m", itemKey: "m", state, progressPercent: 96, sizeBytes: 1000,
      ...(state === "failed" ? { error } : { activity: { phase: "repairing", step: "rebuilding", elapsedMs: 1_740_000 } }),
    }) });
    const owners = new QueueJobOwners();
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect(owners.activities.get(record.jobId).activity).toMatchObject({ phase: "repairing", step: "rebuilding" });
    state = "failed";
    await syncDownloadJobs(jobs, container, undefined, undefined, owners);
    expect((await jobs.getOrThrow(record.jobId)).failureReason).toBe(reason);
    // A failed job shows no old repair activity.
    expect(owners.activities.get(record.jobId)).toEqual({});
  });
});
