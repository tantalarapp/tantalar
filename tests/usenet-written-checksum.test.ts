/** The check of a complete download uses the checksum of the bytes that were written, and reads the file only when it must. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryNntpEngine, MemoryNntpTransport, crc32, type EngineResumeState, type NntpServerConfig, type Par2Repairer,
} from "../plugins/usenet-native/src/engine.js";
import { encodeYenc } from "../plugins/usenet-native/src/fixtures.js";

const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 2 };
const PART = 1000, PARTS = 9;
const film = randomBytes(PART * PARTS - 300);
let root: string, target: string, reads: string[];
let repairer: Par2Repairer & { runs: number };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tantalar-written-checksum-"));
  target = join(root, "download", "film.mkv");
  reads = [];
  const { createReadStream } = fs;
  vi.spyOn(fs, "createReadStream").mockImplementation((path, options) => { reads.push(String(path)); return createReadStream(path, options as never); });
  syncBuiltinESMExports();
  repairer = { available: true, runs: 0, async repair() {
    this.runs++;
    writeFileSync(target, film);
    return { repaired: true, missingBlocks: 0, recoveredFiles: ["film.mkv"], detail: "" };
  } };
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true });
});

/** Post the film in parts. Each part has its own checksum and the checksum of the complete film. */
function engine(options: { whole?: string; lost?: number } = {}) {
  const articles = new Map<string, string>();
  const segments = Array.from({ length: PARTS }, (_, n) => {
    const part = film.subarray(n * PART, (n + 1) * PART);
    if (n !== options.lost) articles.set(`p${n}@fixture.invalid`, encodeYenc(part, "film.mkv", n + 1, PARTS)
      .replace(`crc32=${crc32(part)}`, `pcrc32=${crc32(part)} crc32=${options.whole ?? crc32(film)}`));
    return `<segment number="${n + 1}" bytes="${part.length}">p${n}@fixture.invalid</segment>`;
  });
  articles.set("par@fixture.invalid", encodeYenc(Buffer.from("recovery"), "film.par2", 1, 1));
  writeFileSync(join(root, "film.nzb"), `<nzb><file subject="film.mkv"><segments>${segments.join("")}</segments></file>`
    + `<file subject="film.par2"><segments><segment number="1" bytes="8">par@fixture.invalid</segment></segments></file></nzb>`);
  return new MemoryNntpEngine({ passMs: 0, servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer,
    unpacker: { available: true, unpack: async () => { throw new Error("no archive"); } } as never });
}
const add = (current: MemoryNntpEngine, resume?: EngineResumeState) =>
  current.add({ sourceKind: "nzb-path", sourcePath: join(root, "film.nzb"), downloadPath: join(root, "download"), ...(resume ? { resume } : {}) });
async function finish(current: MemoryNntpEngine, id: string) {
  for (let i = 0; i < 40 && !["completed", "failed"].includes(current.get(id)!.state); i++) await current.advance(id);
  return current.get(id)!;
}
const filmReads = () => reads.filter(path => path === target).length;

describe("the checksum of a complete Usenet download", () => {
  it("does not read an intact film again", async () => {
    const current = engine();
    const { id } = await add(current);
    expect(await finish(current, id)).toMatchObject({ state: "completed" });
    expect(readFileSync(target)).toEqual(film);
    expect(filmReads()).toBe(0);
    expect(repairer.runs).toBe(0);
  });

  it.each([
    ["the checksum of the complete film is different", { whole: "00000001" }],
    ["a part is missing", { lost: 4 }],
  ])("repairs the film when %s", async (_name, options) => {
    const current = engine(options);
    const { id } = await add(current);
    expect(await finish(current, id)).toMatchObject({ state: "completed" });
    expect(repairer.runs).toBe(1);
    expect(readFileSync(target)).toEqual(film);
  });

  it.each([["intact", 0], ["damaged on the disk", 1]])("reads a film that is %s after a restart in the middle", async (_name, damaged) => {
    const first = engine();
    const { id } = await add(first);
    await first.advance(id);
    const saved = JSON.parse(JSON.stringify(first.snapshot(id))) as EngineResumeState;
    expect(saved.files[0]).toEqual({ fileName: "film.mkv", bytesWritten: 2 * PART, declaredCrc: crc32(film) });
    await first.close();
    if (damaged) {
      const data = readFileSync(target);
      data[10]! ^= 0xff;
      writeFileSync(target, data);
    }
    const second = engine();
    const resumed = await add(second, saved);
    expect(await finish(second, resumed.id)).toMatchObject({ state: "completed" });
    expect(filmReads()).toBe(1);
    expect(repairer.runs).toBe(damaged);
    expect(readFileSync(target)).toEqual(film);
  });

  it("reads a film that has another size than the written bytes", async () => {
    const current = engine();
    const { id } = await add(current);
    await current.advance(id);
    appendFileSync(target, "x");
    expect(await finish(current, id)).toMatchObject({ state: "completed" });
    expect(filmReads()).toBe(1);
    expect(repairer.runs).toBe(1);
  });

  it("reads the film after a write error", async () => {
    const current = engine();
    const { id } = await add(current);
    await current.advance(id);
    const { closeSync } = fs;
    const close = vi.spyOn(fs, "closeSync").mockImplementationOnce(fd => { closeSync(fd); throw new Error("EIO"); });
    syncBuiltinESMExports();
    await expect(current.advance(id)).rejects.toThrow("EIO");
    expect(close).toHaveBeenCalled();
    expect(await finish(current, id)).toMatchObject({ state: "completed" });
    expect(filmReads()).toBe(1);
    expect(repairer.runs).toBe(0);
  });
});
