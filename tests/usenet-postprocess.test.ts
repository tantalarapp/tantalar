import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveUnpacker, Par2FileRepairer, postprocessTools } from "../plugins/usenet-native/src/postprocess.js";
import { MemoryNntpEngine, MemoryNntpTransport, crc32, type NntpServerConfig } from "../plugins/usenet-native/src/engine.js";
import { encodeYenc } from "../plugins/usenet-native/src/fixtures.js";

const limit = 64 * 1024 * 1024;

it("extracts a real RAR5 archive", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-rar5-"));
  try {
    // Tiny generated fixture from libarchive/libarchive: test_read_format_rar5_stored.rar.uu.
    const data = "UmFyIRoHAQAzkrXlCgEFBgAFAQGAgAA4MAZjLAIDC50ABJ0ApIMCtEOglYAAAQ5oZWxsb3dvcmxkLnR4dAoDE34Oq1tW6Q4aaGVsbG8gbGliYXJjaGl2ZSB0ZXN0IHN1aXRlIQodd1ZRAwUEAA==";
    writeFileSync(join(root, "fixture.rar"), Buffer.from(data, "base64"));
    const result = await new ArchiveUnpacker(limit, 0).unpack(join(root, "fixture.rar"), root);
    expect(result.unpacked).toBe(true);
    expect(readFileSync(join(root, "helloworld.txt"), "utf8")).toBe("hello libarchive test suite!\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("extracts a .7z archive that contains folders", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-7z-folder-"));
  try {
    mkdirSync(join(root, "Release", "Subs"), { recursive: true });
    writeFileSync(join(root, "Release", "movie.mkv"), "video");
    writeFileSync(join(root, "Release", "Subs", "movie.srt"), "text");
    execFileSync(postprocessTools.archive!, ["a", "release.7z", "Release"], { cwd: root, stdio: "pipe" });
    const { files } = await new ArchiveUnpacker(limit, 0).unpack(join(root, "release.7z"), join(root, "out"));
    expect([...files].sort()).toEqual([join(root, "out/Release/Subs/movie.srt"), join(root, "out/Release/movie.mkv")]);
    expect(readFileSync(join(root, "out/Release/movie.mkv"), "utf8")).toBe("video");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("repairs a damaged multipart archive, extracts it, and completes with exact video bytes", async () => {
  expect(postprocessTools.par2, "Install par2cmdline for the integration tests").toBeTruthy();
  expect(postprocessTools.archive, "Install 7-Zip for the integration tests").toBeTruthy();
  const root = mkdtempSync(join(tmpdir(), "tantalar-postprocess-"));
  const payload = randomBytes(128 * 1024);
  writeFileSync(join(root, "movie.mp4"), payload);
  execFileSync(postprocessTools.archive!, ["a", "-v32k", "movie.7z", "movie.mp4"], { cwd: root, stdio: "pipe" });
  const volumes = readdirSync(root).filter(name => /^movie\.7z\.\d+$/.test(name));
  execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s4096", "-r100", "movie.par2", ...volumes], { cwd: root, stdio: "pipe" });
  const files = readdirSync(root).filter(name => /\.par2$|\.7z\.\d+$/.test(name)).sort();
  const articles = new Map<string, string>();
  let id = 0;
  const xml = files.map(name => {
    const data = readFileSync(join(root, name));
    const chunks = Array.from({ length: Math.ceil(data.length / 4096) }, (_, n) => data.subarray(n * 4096, (n + 1) * 4096));
    return `<file subject="${name}"><segments>${chunks.map((chunk, n) => {
      const messageId = `part-${id++}@fixture.invalid`;
      if (!(name === volumes[0] && n === 1)) articles.set(messageId, encodeYenc(chunk, name, n + 1, chunks.length).replace(`crc32=${crc32(chunk)}`, `pcrc32=${crc32(chunk)}${n === chunks.length - 1 ? ` crc32=${crc32(data)}` : ""}`));
      return `<segment number="${n + 1}" bytes="${chunk.length}">${messageId}</segment>`;
    }).join("")}</segments></file>`;
  }).join("");
  writeFileSync(join(root, "movie.nzb"), `<nzb>${xml}</nzb>`);
  const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 1 };
  const deps = { passMs: 0, servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer: new Par2FileRepairer(limit, 0), unpacker: new ArchiveUnpacker(limit, 0) };
  let engine = new MemoryNntpEngine(deps);
  try {
    const source = { sourceKind: "nzb-path" as const, sourcePath: join(root, "movie.nzb"), downloadPath: join(root, "download") };
    const job = await engine.add(source);
    await engine.advance(job.id);
    await engine.advance(job.id);
    const resume = engine.snapshot(job.id);
    expect(resume.needsRepair).toBe(true);
    await engine.close();
    engine = new MemoryNntpEngine(deps);
    await engine.add({ ...source, resume });
    for (let i = 0; i <= job.segmentsTotal + 1; i++) await engine.advance(job.id);
    expect(engine.get(job.id)?.failureReason).toBeUndefined();
    expect(engine.get(job.id)?.state).toBe("completed");
    expect(engine.get(job.id)?.repair?.repaired).toBe(true);
    expect(engine.get(job.id)?.outputFiles).toContain("movie.mp4");
    expect(readFileSync(join(root, "download/movie.mp4"))).toEqual(payload);
    const again = await new ArchiveUnpacker(limit, 0).unpack(join(root, "download", volumes[0]!), join(root, "download"));
    expect(again.unpacked).toBe(true);
  } finally { await engine.close(); rmSync(root, { recursive: true, force: true }); }
});

it("rejects archive links, oversized extraction, and PAR2 references outside the download", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-postprocess-safety-"));
  try {
    writeFileSync(join(root, "data.mp4"), randomBytes(1024));
    execFileSync(postprocessTools.archive!, ["a", "data.zip", "data.mp4"], { cwd: root, stdio: "pipe" });
    await expect(new ArchiveUnpacker(10, 0).unpack(join(root, "data.zip"), root)).rejects.toThrow(/size limit/);
    symlinkSync("/tmp", join(root, "outside"));
    execFileSync(postprocessTools.archive!, ["a", "-snl", "links.7z", "outside"], { cwd: root, stdio: "pipe" });
    await expect(new ArchiveUnpacker(limit, 0).unpack(join(root, "links.7z"), root)).rejects.toThrow(/links|special/);
    execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s256", "-r100", "data.par2", "data.mp4"], { cwd: root, stdio: "pipe" });
    await expect(new Par2FileRepairer(limit, 0).repair(root, ["unrelated.mp4"])).rejects.toThrow(/outside this download/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("cancels extraction before pausing or removing a job", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-postprocess-cancel-"));
  const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 1 };
  const articles = new Map([["archive@fixture.invalid", encodeYenc(Buffer.from("fixture"), "movie.zip")]]);
  writeFileSync(join(root, "movie.nzb"), '<nzb><file subject="movie.zip"><segments><segment number="1" bytes="7">archive@fixture.invalid</segment></segments></file></nzb>');
  let entered!: () => void;
  let started = new Promise<void>(done => { entered = done; });
  const signals: AbortSignal[] = [];
  const engine = new MemoryNntpEngine({ servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer: new Par2FileRepairer(limit, 0), unpacker: { unpack: async (_path, _root, signal) => {
    signals.push(signal!);
    entered();
    return new Promise((_done, reject) => signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
  } } });
  try {
    const job = await engine.add({ sourceKind: "nzb-path", sourcePath: join(root, "movie.nzb"), downloadPath: join(root, "download") });
    const first = engine.advance(job.id);
    await started;
    engine.pause(job.id);
    await first;
    expect(signals[0]?.aborted).toBe(true);
    expect(engine.get(job.id)?.state).toBe("paused");
    started = new Promise<void>(done => { entered = done; });
    engine.resume(job.id);
    const second = engine.advance(job.id);
    await started;
    await engine.remove(job.id, { keepFiles: false });
    await second;
    expect(signals[1]?.aborted).toBe(true);
    expect(engine.get(job.id)).toBeUndefined();
  } finally { await engine.close(); rmSync(root, { recursive: true, force: true }); }
});

it("repairs one renamed RAR set without publishing the PAR2 filenames", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-rar-parity-"));
  try {
    const data = [randomBytes(1024), randomBytes(1024)];
    const original = ["opaque.part001.rar", "opaque.part002.rar"];
    const targets = ["Movie.part01.rar", "Movie.part02.rar"];
    original.forEach((name, i) => writeFileSync(join(root, name), data[i]!));
    execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s256", "-r100", "data.par2", ...original], { cwd: root });
    original.forEach(name => rmSync(join(root, name)));
    writeFileSync(join(root, targets[0]!), data[0]!);
    writeFileSync(join(root, targets[1]!), data[1]!.subarray(256));
    const repairer = new Par2FileRepairer(limit, 0);
    await expect(repairer.repair(root, ["Movie.part1.rar", "Other.part2.rar"])).rejects.toThrow(/outside this download/);
    await expect(repairer.repair(root, ["Movie.part1.rar", "Movie.part01.rar"])).rejects.toThrow(/outside this download/);
    await repairer.repair(root, targets);
    targets.forEach((name, i) => expect(readFileSync(join(root, name))).toEqual(data[i]));
    expect(readdirSync(root).some(name => name.startsWith("opaque"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// An earlier version discarded six recovery volumes at their first missing article.
// Each volume here holds recovery slices at 0, 5460, 10888 and 16532. Article
// 3 (bytes 8192-12288) breaks only the second and third slice, so one slice
// before and one after each gap stays intact: six slices in all.
async function gappedParity(dataGaps: number) {
  const root = mkdtempSync(join(tmpdir(), "tantalar-par2-gaps-"));
  const payload = randomBytes(128 * 1024);
  writeFileSync(join(root, "Movie.mp4"), payload);
  execFileSync(postprocessTools.archive!, ["a", "-v32k", "Movie.7z", "Movie.mp4"], { cwd: root, stdio: "pipe" });
  const volumes = readdirSync(root).filter(name => /^Movie\.7z\.\d+$/.test(name)).sort();
  execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s4096", "-c12", "-u", "-n3", "Movie.par2", ...volumes], { cwd: root, stdio: "pipe" });
  const parity = readdirSync(root).filter(name => /\.vol\d+\+\d+\.par2$/.test(name)).sort();
  // Indexers rename volumes. par2cmdline does not find these names by itself.
  parity.forEach((name, i) => renameSync(join(root, name), join(root, `Movie.vol-0${i + 1}.par2`)));
  const files = [...volumes, "Movie.par2", ...parity.map((_, i) => `Movie.vol-0${i + 1}.par2`)];
  // Lose whole blocks from the first data volumes: one article per volume, then the next.
  const lost = new Set<string>();
  for (let n = 0; n < dataGaps; n++) lost.add(`${volumes[n % 4]}:${2 + Math.floor(n / 4) * 3}`);
  for (const name of files.filter(file => /vol-/.test(file))) lost.add(`${name}:2`);
  const articles = new Map<string, string>();
  let id = 0;
  const xml = files.map(name => {
    const data = readFileSync(join(root, name));
    const chunks = Array.from({ length: Math.ceil(data.length / 4096) }, (_, n) => data.subarray(n * 4096, (n + 1) * 4096));
    return `<file subject="${name}"><segments>${chunks.map((chunk, n) => {
      const messageId = `gap-${id++}@fixture.invalid`;
      if (!lost.has(`${name}:${n}`)) articles.set(messageId, encodeYenc(chunk, name, n + 1, chunks.length).replace(`crc32=${crc32(chunk)}`, `pcrc32=${crc32(chunk)}${n === chunks.length - 1 ? ` crc32=${crc32(data)}` : ""}`));
      return `<segment number="${n + 1}" bytes="${chunk.length}">${messageId}</segment>`;
    }).join("")}</segments></file>`;
  }).join("");
  writeFileSync(join(root, "Movie.nzb"), `<nzb>${xml}</nzb>`);
  const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 4 };
  const engine = new MemoryNntpEngine({ servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer: new Par2FileRepairer(limit, 0), unpacker: new ArchiveUnpacker(limit, 0) });
  const job = await engine.add({ sourceKind: "nzb-path", sourcePath: join(root, "Movie.nzb"), downloadPath: join(root, "download") });
  for (let i = 0; i <= job.segmentsTotal + 1 && !["completed", "failed"].includes(engine.get(job.id)!.state); i++) await engine.advance(job.id);
  return { root, payload, engine, job: engine.get(job.id)! };
}

it("repairs from intact PAR2 packets before and after missing recovery articles", async () => {
  const { root, payload, engine, job } = await gappedParity(5);
  try {
    expect(job.failureReason).toBeUndefined();
    expect(job.state).toBe("completed");
    expect(job.repair?.repaired).toBe(true);
    expect(readFileSync(join(root, "download/Movie.mp4"))).toEqual(payload);
    expect(job.warnings.some(w => /Optional file/.test(w))).toBe(false);
  } finally { await engine.close(); rmSync(root, { recursive: true, force: true }); }
});

it("fails safely when the intact PAR2 packets still hold too few recovery blocks", async () => {
  const { root, engine, job } = await gappedParity(7);
  try {
    expect(job.state).toBe("failed");
    expect(job.failureReason).toMatch(/PAR2 could not recover this release: it needs 1 more recovery block\./);
    expect(job.outputFiles).not.toContain("Movie.mp4");
    expect(readdirSync(join(root, "download")).some(name => name === "Movie.mp4" || name.startsWith(".tantalar-"))).toBe(false);
  } finally { await engine.close(); rmSync(root, { recursive: true, force: true }); }
});

function fileDescPacket(name: string, setId: Buffer, forged: boolean): Buffer {
  const label = Buffer.alloc(Math.ceil(name.length / 4) * 4);
  label.write(name);
  const packet = Buffer.concat([Buffer.alloc(64), Buffer.alloc(56), label]);
  packet.write("PAR2\0PKT", 0, "latin1");
  packet.writeBigUInt64LE(BigInt(packet.length), 8);
  setId.copy(packet, 32);
  packet.write("PAR 2.0\0FileDesc", 48, "latin1");
  packet.writeBigUInt64LE(16n, 64 + 48);
  createHash("md5").update(packet.subarray(32)).digest().copy(packet, 16);
  if (forged) packet[16] ^= 1;
  return packet;
}

it("stops a recovery scan when invalid headers exhaust its read budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-par2-budget-"));
  try {
    writeFileSync(join(root, "bad.par2"), Buffer.alloc(64 * 1024, "PAR2\0PKT"));
    await expect(new Par2FileRepairer(limit, 0).repair(root, ["data.mp4"])).rejects.toThrow(/too damaged to read/);
    expect(readdirSync(root)).toEqual(["bad.par2"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("ignores unverified packet headers in a PAR2 gap and refuses verified unsafe names", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-par2-forged-"));
  try {
    const data = randomBytes(16 * 1024);
    writeFileSync(join(root, "data.mp4"), data);
    execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s4096", "-c2", "-n1", "data.par2", "data.mp4"], { cwd: root, stdio: "pipe" });
    const volume = readdirSync(root).find(name => /\.vol/.test(name))!;
    const parity = readFileSync(join(root, volume));
    const setId = parity.subarray(32, 48);
    // A gap cut the first recovery slice. A header with a bad MD5 follows it.
    writeFileSync(join(root, volume), Buffer.concat([parity.subarray(0, 1000), fileDescPacket("../evil.mp4", setId, true), parity.subarray(4200)]));
    writeFileSync(join(root, "data.mp4"), Buffer.concat([data.subarray(0, 4096), data.subarray(8192)]));
    const repairer = new Par2FileRepairer(limit, 0);
    await repairer.repair(root, ["data.mp4"]);
    expect(readFileSync(join(root, "data.mp4"))).toEqual(data);
    expect(readdirSync(root).filter(name => name.startsWith(".tantalar-") || /evil/.test(name))).toEqual([]);
    writeFileSync(join(root, volume), Buffer.concat([parity.subarray(0, 1000), fileDescPacket("../evil.mp4", setId, false), parity.subarray(4200)]));
    await expect(repairer.repair(root, ["data.mp4"])).rejects.toThrow(/unsafe filename|outside this download/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("completes intact media without repair when PAR2 volumes have gaps", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-par2-intact-"));
  try {
    const payload = randomBytes(32 * 1024);
    writeFileSync(join(root, "Movie.mkv"), payload);
    execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s4096", "-c8", "-u", "-n2", "Movie.par2", "Movie.mkv"], { cwd: root, stdio: "pipe" });
    const files = readdirSync(root).filter(name => /\.(?:mkv|par2)$/.test(name)).sort();
    const articles = new Map<string, string>();
    let id = 0;
    const xml = files.map(name => {
      const data = readFileSync(join(root, name));
      const chunks = Array.from({ length: Math.ceil(data.length / 4096) }, (_, n) => data.subarray(n * 4096, (n + 1) * 4096));
      return `<file subject="${name}"><segments>${chunks.map((chunk, n) => {
        const messageId = `intact-${id++}@fixture.invalid`;
        if (!(/\.vol/.test(name) && n === 1)) articles.set(messageId, encodeYenc(chunk, name, n + 1, chunks.length).replace(`crc32=${crc32(chunk)}`, `pcrc32=${crc32(chunk)}${n === chunks.length - 1 ? ` crc32=${crc32(data)}` : ""}`));
        return `<segment number="${n + 1}" bytes="${chunk.length}">${messageId}</segment>`;
      }).join("")}</segments></file>`;
    }).join("");
    writeFileSync(join(root, "Movie.nzb"), `<nzb>${xml}</nzb>`);
    const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 4 };
    const engine = new MemoryNntpEngine({ servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer: new Par2FileRepairer(limit, 0), unpacker: new ArchiveUnpacker(limit, 0) });
    try {
      const job = await engine.add({ sourceKind: "nzb-path", sourcePath: join(root, "Movie.nzb"), downloadPath: join(root, "download") });
      for (let i = 0; i <= job.segmentsTotal && engine.get(job.id)!.state !== "completed"; i++) await engine.advance(job.id);
      const done = engine.get(job.id)!;
      expect(done.state).toBe("completed");
      expect(done.repair).toBeUndefined();
      expect(done.warnings.filter(w => /Some recovery data is unavailable/.test(w))).toHaveLength(2);
      expect(readFileSync(join(root, "download/Movie.mkv"))).toEqual(payload);
    } finally { await engine.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe("a release with one PAR2 set for each file", () => {
  const names = ["Extras.mkv", "Movie.mkv"];
  function twoSets() {
    const root = mkdtempSync(join(tmpdir(), "tantalar-par2-sets-"));
    for (const name of names) {
      writeFileSync(join(root, name), randomBytes(64 * 1024));
      execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s4096", "-r50", name.replace(".mkv", ".par2"), name], { cwd: root, stdio: "pipe" });
    }
    return { root, original: new Map(names.map(name => [name, readFileSync(join(root, name))])) };
  }

  it.each(names)("repairs a missing article of %s from its own recovery data", async damaged => {
    const { root, original } = twoSets();
    try {
      const data = original.get(damaged)!;
      writeFileSync(join(root, damaged), Buffer.concat([data.subarray(0, 8192), data.subarray(12288)]));
      const result = await new Par2FileRepairer(limit, 0).repair(root, readdirSync(root));
      expect([...result.recoveredFiles].sort()).toEqual(names);
      for (const name of names) expect(readFileSync(join(root, name)).equals(original.get(name)!)).toBe(true);
      expect(readdirSync(root).filter(name => name.startsWith(".tantalar-"))).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(names)("repairs damage in %s that keeps the file size", async damaged => {
    const { root, original } = twoSets();
    try {
      const data = Buffer.from(original.get(damaged)!);
      data[10_000]! ^= 1;
      writeFileSync(join(root, damaged), data);
      await new Par2FileRepairer(limit, 0).repair(root, readdirSync(root));
      for (const name of names) expect(readFileSync(join(root, name)).equals(original.get(name)!)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("changes no file when one set cannot repair its file", async () => {
    const { root, original } = twoSets();
    try {
      const extras = Buffer.from(original.get("Extras.mkv")!);
      extras[10_000]! ^= 1;
      const lost = original.get("Movie.mkv")!.subarray(0, 4096);
      writeFileSync(join(root, "Extras.mkv"), extras);
      writeFileSync(join(root, "Movie.mkv"), lost);
      await expect(new Par2FileRepairer(limit, 0).repair(root, readdirSync(root))).rejects.toThrow(/could not recover/);
      expect(readFileSync(join(root, "Extras.mkv")).equals(extras)).toBe(true);
      expect(readFileSync(join(root, "Movie.mkv")).equals(lost)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
