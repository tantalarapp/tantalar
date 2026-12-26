import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 as zlibCrc32 } from "node:zlib";
import { EXTRACTION_FAILURE_REASONS, extractionFailureReason, validateDownloadStatus } from "../packages/contracts/src/index.js";
import {
  MemoryNntpEngine, MemoryNntpTransport, type EngineJob, type NntpServerConfig, type NntpTransport, type Par2Repairer, type Unpacker,
} from "../plugins/usenet-native/src/engine.js";
import { encodeYenc } from "../plugins/usenet-native/src/fixtures.js";
import { archiveTool, ArchiveUnpacker, Par2FileRepairer, postprocessTools } from "../plugins/usenet-native/src/postprocess.js";

const limit = 64 * 1024 * 1024;
const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 4 };
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tantalar-extraction-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const PAYLOAD = Buffer.from("ABCDEFGHIJKL");
/** A stored RAR5 set of 12 one-byte volumes. The last volume holds the CRC of the whole file. */
function volume(index: number, crc = zlibCrc32(PAYLOAD)): Buffer {
  const u32 = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
  const header = (...fields: number[]) => {
    const body = Buffer.from([fields.length, ...fields]);
    return Buffer.concat([u32(zlibCrc32(body)), body]);
  };
  const split = (index > 0 ? 8 : 0) | (index < 11 ? 16 : 0);
  const data = PAYLOAD.subarray(index, index + 1);
  return Buffer.concat([
    Buffer.from("526172211a070100", "hex"),
    index === 0 ? header(1, 0, 1) : header(1, 0, 3, index),
    header(2, 2 | split, 1, 4, 12, 0, ...u32(index < 11 ? zlibCrc32(data) : crc), 0, 0, 8, ...Buffer.from("test.mp4")),
    data,
    header(5, 0, index < 11 ? 1 : 0),
  ]);
}
/** These cases need a 7-Zip that opens RAR archives. CI installs one. */
const rarIt = it.skipIf(postprocessTools.rar === "none");
/** Part names that change width: part01 to part09, then part010. */
const partName = (index: number) => `movie.part0${index + 1}.rar`;

/** Post `files` one article each. Each yEnc CRC matches the posted bytes, so only the archive check can see a fault. */
async function runRelease(files: ReadonlyMap<string, Buffer>, log: string[] = []) {
  const articles = new Map<string, string>();
  const xml = [...files].map(([name, data], n) => {
    articles.set(`a-${n}@fixture.invalid`, encodeYenc(data, name, 1, 1));
    return `<file subject="${name}"><segments><segment number="1" bytes="${data.length}">a-${n}@fixture.invalid</segment></segments></file>`;
  }).join("");
  writeFileSync(join(root, "movie.nzb"), `<nzb>${xml}</nzb>`);
  const engine = new MemoryNntpEngine({
    servers: [server], transports: [new MemoryNntpTransport(server, articles)],
    repairer: new Par2FileRepairer(limit, 0), unpacker: new ArchiveUnpacker(limit, 0), log: (_level, message) => log.push(message),
  });
  try {
    const { id } = await engine.add({ sourceKind: "nzb-path", sourcePath: join(root, "movie.nzb"), downloadPath: join(root, "download") });
    for (let i = 0; i < 60 && !["completed", "failed"].includes(engine.get(id)!.state); i++) await engine.advance(id);
    return engine.get(id)!;
  } finally { await engine.close(); }
}

/** PAR2 files for the original names and bytes of a release. */
function parityFor(files: ReadonlyMap<string, Buffer>): Map<string, Buffer> {
  const dir = mkdtempSync(join(root, "par2-"));
  for (const [name, data] of files) writeFileSync(join(dir, name), data);
  execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s64", "-c12", "-n1", "movie.par2", ...files.keys()], { cwd: dir, stdio: "pipe" });
  return new Map(readdirSync(dir).filter(name => name.endsWith(".par2")).map(name => [name, readFileSync(join(dir, name))]));
}

describe("extraction of a complete transfer", () => {
  const good = () => new Map(Array.from({ length: 12 }, (_, i) => [partName(i), volume(i)]));

  rarIt.each([
    ["volumes whose names are in the wrong order", (files: Map<string, Buffer>) => { files.set(partName(4), volume(5)); files.set(partName(5), volume(4)); }],
    ["changed bytes of the same length", (files: Map<string, Buffer>) => {
      const data = Buffer.from(files.get(partName(6))!);
      data[data.length - 9]! ^= 1; // The stored byte, before the 8-byte end header.
      files.set(partName(6), data);
    }],
    ["a volume that lost its end", (files: Map<string, Buffer>) => { files.set(partName(6), volume(6).subarray(0, 40)); }],
  ])("uses PAR2 after the archive check finds %s", async (_name, damage) => {
    const files = good();
    const parity = parityFor(files);
    damage(files);
    const log: string[] = [];
    const job = await runRelease(new Map([...files, ...parity]), log);
    expect(job.segmentsMissing).toBe(0);
    expect(job.failureReason).toBeUndefined();
    expect(job.state).toBe("completed");
    expect(readFileSync(join(root, "download/test.mp4"))).toEqual(PAYLOAD);
    expect(log.filter(line => /archive is damaged \(exit code 2\); PAR2 repair starts/.test(line))).toHaveLength(1);
    expect(log.join()).not.toContain("test.mp4");
    expect(readdirSync(join(root, "download")).some(name => name.startsWith(".tantalar-"))).toBe(false);
  });

  it("uses PAR2 after the archive check finds damage in a 7z archive", async () => {
    writeFileSync(join(root, "test.mp4"), PAYLOAD);
    execFileSync(postprocessTools.archive!, ["a", "-mx0", "movie.7z", "test.mp4"], { cwd: root, stdio: "pipe" });
    const files = new Map([["movie.7z", readFileSync(join(root, "movie.7z"))]]);
    const parity = parityFor(files);
    const data = Buffer.from(files.get("movie.7z")!);
    data[32]! ^= 1; // The first stored byte, after the 32-byte signature header.
    const job = await runRelease(new Map([["movie.7z", data], ...parity]));
    expect(job.failureReason).toBeUndefined();
    expect(readFileSync(join(root, "download/test.mp4"))).toEqual(PAYLOAD);
  });

  rarIt("reports damage without PAR2 files", async () => {
    const files = good();
    files.set(partName(11), volume(11, 1));
    const log: string[] = [];
    const job = await runRelease(files, log);
    expect(job.state).toBe("failed");
    expect(extractionFailureReason(job.failureReason!)).toBe(EXTRACTION_FAILURE_REASONS.damaged);
    expect(log.at(-1)).toMatch(/extraction failed: damaged \(exit code 2\)$/);
    expect(existsSync(join(root, "download/test.mp4"))).toBe(false);
  });

  rarIt("repairs once, then says that the archive matches its PAR2 data", async () => {
    const files = good();
    files.set(partName(11), volume(11, 1)); // Posted damaged: PAR2 protects the same bytes.
    const job = await runRelease(new Map([...files, ...parityFor(files)]));
    expect(job.state).toBe("failed");
    expect(extractionFailureReason(job.failureReason!)).toBe(EXTRACTION_FAILURE_REASONS["damaged-verified"]);
  });
});

describe("extraction causes", () => {
  const sevenZip = (...args: string[]) => execFileSync(postprocessTools.archive!, args, { cwd: root, stdio: "pipe" });
  const code = async (archive: string, stallMs?: number) => {
    const error = await new ArchiveUnpacker(limit, 0, undefined, stallMs).unpack(join(root, archive), root).then(() => null, e => e as { code?: string });
    return error?.code ?? error;
  };

  it("separates an encrypted archive from a truncated one", async () => {
    // The name holds the text of another cause. Only fixed line positions count.
    writeFileSync(join(root, "Wrong password? Unsupported Method.mp4"), Buffer.alloc(200_000, 7));
    sevenZip("a", "-mx0", "-psecret", "-mhe", "headers.7z", "*.mp4");
    sevenZip("a", "-mx0", "-psecret", "data.zip", "*.mp4");
    sevenZip("a", "-mx0", "plain.zip", "*.mp4");
    const plain = readFileSync(join(root, "plain.zip"));
    writeFileSync(join(root, "short.zip"), plain.subarray(0, 100_000));
    const changed = Buffer.from(plain);
    changed[50_000]! ^= 1;
    writeFileSync(join(root, "changed.zip"), changed);
    expect(await code("headers.7z")).toBe("password");
    expect(await code("data.zip")).toBe("password");
    expect(await code("short.zip")).toBe("damaged");
    expect(await code("changed.zip")).toBe("damaged");
  });

  rarIt("reports a missing volume", async () => {
    for (let i = 0; i < 12; i++) if (i !== 4) writeFileSync(join(root, `movie.part${String(i + 1).padStart(2, "0")}.rar`), volume(i));
    expect(await code("movie.part01.rar")).toBe("incomplete");
  });

  describe("with a scripted 7-Zip", () => {
    const original = { ...postprocessTools };
    afterEach(() => { Object.assign(postprocessTools, original); });
    const script = (extract: string) => {
      const path = join(root, "7zz-fixture.sh");
      writeFileSync(path, `#!/bin/sh\nif [ "$1" = l ]; then printf 'Path = a.mp4\\nFolder = -\\nSize = 6\\n'; exit 0; fi\n${extract}\n`);
      chmodSync(path, 0o755);
      postprocessTools.archive = path;
      writeFileSync(join(root, "a.zip"), "x");
    };

    it("lets a slow extraction that advances pass the limit, and stops one that does not", async () => {
      script("for i in 1 2 3 4 5 6; do printf x; sleep 0.25; done");
      expect(await code("a.zip", 1_000)).toBeNull();
      rmSync(join(root, "a.mp4"));
      script("printf x; exec sleep 30");
      expect(await code("a.zip", 300)).toBe("stalled");
    });

    it("never calls a RAR archive damaged, or repairs it, when 7-Zip has no RAR support", async () => {
      script("exit 2");
      postprocessTools.rar = "none";
      const files = new Map(Array.from({ length: 12 }, (_, i) => [partName(i), volume(i)]));
      const log: string[] = [];
      const job = await runRelease(new Map([...files, ...parityFor(files)]), log);
      expect(extractionFailureReason(job.failureReason!)).toBe(EXTRACTION_FAILURE_REASONS["no-rar"]);
      expect(log.join()).not.toContain("PAR2 repair starts");
    });

    it("blames the tool, not the release, when 7-Zip lacks only the RAR codec", async () => {
      script("echo 'ERROR: Unsupported Method : a.mp4' >&2; exit 2");
      writeFileSync(join(root, "a.rar"), volume(0));
      postprocessTools.rar = "stored";
      expect(await code("a.rar")).toBe("no-rar");
      expect(await code("a.zip")).toBe("unsupported");
      postprocessTools.rar = "full";
      expect(await code("a.rar")).toBe("unsupported");
    });

    it("selects the installed 7-Zip with the best RAR support", () => {
      const tool = (name: string, ...lines: string[]) => {
        const path = join(root, name);
        writeFileSync(path, `#!/bin/sh\ncat <<'END'\nFormats:\n   ...F.. zip zip\n${lines.join("\n")}\nEND\n`);
        chmodSync(path, 0o755);
        return path;
      };
      const format = " 0  ...F..................  Rar5     rar r00       R a r ! 1A 07 01 00";
      const none = tool("none"), stored = tool("stored", format), full = tool("full", format, "Codecs:", "     D     40305 Rar5");
      expect(archiveTool([none, stored, full])).toEqual({ archive: full, rar: "full" });
      expect(archiveTool([none, stored])).toEqual({ archive: stored, rar: "stored" });
      expect(archiveTool([join(root, "absent"), none])).toEqual({ archive: none, rar: "none" });
      expect(archiveTool([join(root, "absent")])).toEqual({ archive: null, rar: "none" });
    });

    it.each([
      ["kill -9 $$", "stopped"],
      ["echo 'ERROR: Unsupported Method : a.mp4' >&2; exit 2", "unsupported"],
      ["exit 8", "memory"],
      ["echo 'ERROR: something new : Data Error' >&2; exit 2", "unknown"],
    ])("maps %s to its cause", async (extract, expected) => {
      script(extract);
      expect(await code("a.zip")).toBe(expected);
    });
  });

  it("maps only known codes to reviewed text and never returns provider text", () => {
    expect(extractionFailureReason("PAR2 could not recover this release.")).toBeUndefined();
    expect(extractionFailureReason("Archive extraction failed [toString]: /secret/path")).toBeUndefined();
    expect(extractionFailureReason("Archive extraction failed [constructor]: /secret/path")).toBe(EXTRACTION_FAILURE_REASONS.unknown);
    expect(extractionFailureReason("Archive extraction failed [stopped]: /secret/path")).toBe(EXTRACTION_FAILURE_REASONS.stopped);
  });
});

describe("availability sample", () => {
  const unpacker: Unpacker = { unpack: async () => ({ unpacked: false, files: [], detail: "" }) };
  class StatTransport extends MemoryNntpTransport implements NntpTransport {
    readonly asked: string[] = [];
    fetched = 0;
    active = 0;
    peak = 0;
    constructor(articles: ReadonlyMap<string, string>, private readonly reply: (id: string) => boolean | Promise<boolean>) { super(server, articles); }
    async stat(id: string): Promise<boolean> {
      this.asked.push(id);
      this.peak = Math.max(this.peak, ++this.active);
      try { await Promise.resolve(); return await this.reply(id); } finally { this.active--; }
    }
    override async article(id: string) { this.fetched++; return super.article(id); }
  }
  /** 200 video articles, plus optional files that the sample must not count. */
  async function start(options: { par2: boolean; lost?: string[]; replies: Array<(id: string) => boolean | Promise<boolean>> }) {
    const articles = new Map<string, string>();
    const file = (name: string, count: number) => `<file subject="${name}"><segments>${Array.from({ length: count }, (_, n) => {
      const id = `${name}-${n}@fixture.invalid`;
      if (!options.lost?.includes(id)) articles.set(id, encodeYenc(Buffer.from([n & 255]), name, n + 1, count).replace(/ crc32=\w+/, ""));
      return `<segment number="${n + 1}" bytes="1">${id}</segment>`;
    }).join("")}</segments></file>`;
    writeFileSync(join(root, "movie.nzb"), `<nzb>${file("movie.mkv", 200)}${file("movie.nfo", 5)}${options.par2 ? file("movie.par2", 5) : ""}</nzb>`);
    const transports = options.replies.map(reply => new StatTransport(articles, reply));
    const repairer: Par2Repairer = { available: true, repair: async () => { throw new Error("not reached"); } };
    const engine = new MemoryNntpEngine({ servers: transports.map(() => server), transports, repairer, unpacker, passMs: 0 });
    const { id } = await engine.add({ sourceKind: "nzb-path", sourcePath: join(root, "movie.nzb"), downloadPath: join(root, "download") });
    return { engine, id, transports, job: (): EngineJob => engine.get(id)! };
  }
  const video = (n: number) => `movie.mkv-${n}@fixture.invalid`;

  it("asks 64 spread articles once, within the connection limit, and never blocks a repairable release", async () => {
    const run = await start({ par2: true, replies: [() => false, id => id !== video(0) && id !== video(199)] });
    await run.engine.advance(run.id);
    expect(run.job().availability).toEqual({ sampled: 64, missing: 2 });
    expect(run.job().state).toBe("downloading");
    expect(run.job().segmentsDone).toBe(4);
    const asked = run.transports[0]!.asked;
    expect(new Set(asked).size).toBe(64);
    expect(asked.every(id => id.startsWith("movie.mkv-"))).toBe(true);
    expect(run.transports[0]!.peak).toBeLessThanOrEqual(4);
    await run.engine.advance(run.id);
    expect(asked).toHaveLength(64);
    await run.engine.close();
  });

  it("fails before the transfer only when PAR2 cannot help and ARTICLE confirms the loss", async () => {
    const run = await start({ par2: false, lost: [video(199)], replies: [id => id !== video(199)] });
    await run.engine.advance(run.id);
    expect(run.job()).toMatchObject({ state: "failed", receivedBytes: 0 });
    expect(run.job().failureReason).toMatch(/unavailable on all configured servers/);
    expect(run.transports[0]!.fetched).toBe(1);
    await run.engine.close();
  });

  it("ignores a wrong STAT reply when the article can be read", async () => {
    const run = await start({ par2: false, replies: [() => false] });
    await run.engine.advance(run.id);
    expect(run.job()).toMatchObject({ state: "downloading", segmentsDone: 4 });
    expect(run.job().availability).toBeUndefined();
    await run.engine.close();
  });

  it("stops asking after a refused STAT and downloads normally", async () => {
    const run = await start({ par2: false, replies: [() => { throw new Error("500"); }] });
    await run.engine.advance(run.id);
    expect(run.transports[0]!.asked.length).toBeLessThanOrEqual(4);
    expect(run.job()).toMatchObject({ state: "downloading", segmentsDone: 4 });
    expect(run.job().availability).toBeUndefined();
    await run.engine.close();
  });

  it("stops on pause without waiting for the servers", async () => {
    const run = await start({ par2: true, replies: [() => new Promise<boolean>(() => undefined)] });
    const pass = run.engine.advance(run.id);
    await vi.waitFor(() => expect(run.transports[0]!.asked).toHaveLength(4));
    run.engine.pause(run.id);
    await pass;
    expect(run.job()).toMatchObject({ state: "paused", segmentsDone: 0 });
  });

  it("starts the transfer at the time limit and keeps the connection limit for late replies", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const late: Array<(found: boolean) => void> = [];
      const run = await start({ par2: true, replies: [id => id === video(0) ? true : new Promise<boolean>(done => late.push(done))] });
      const pass = run.engine.advance(run.id);
      await vi.waitFor(() => expect(late).toHaveLength(4));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(run.transports[0]!.fetched).toBe(0);
      late.forEach(done => done(false));
      await pass;
      // Replies after the limit do not change the result.
      expect(run.job().availability).toEqual({ sampled: 1, missing: 0 });
      expect(run.job().segmentsDone).toBe(4);
      await run.engine.close();
    } finally { vi.useRealTimers(); }
  });

  it("drops invalid counts from a provider status", () => {
    const base = { downloadId: "d", itemKey: "i", state: "downloading", progressPercent: 1, sizeBytes: 1 };
    expect(validateDownloadStatus({ ...base, availability: { sampled: 1, missing: 2 } })).not.toHaveProperty("availability");
    expect(validateDownloadStatus({ ...base, availability: { sampled: 64, missing: 2, name: "x" } }).availability).toEqual({ sampled: 64, missing: 2 });
  });
});
