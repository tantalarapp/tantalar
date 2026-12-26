/** Media files from Usenet follow the file mask of the process, as UMASK in Docker promises. */
import { afterEach, beforeEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryNntpEngine, MemoryNntpTransport, crc32, type NntpServerConfig } from "../plugins/usenet-native/src/engine.js";
import { encodeYenc } from "../plugins/usenet-native/src/fixtures.js";
import { ArchiveUnpacker, Par2FileRepairer, postprocessTools } from "../plugins/usenet-native/src/postprocess.js";

const limit = 64 * 1024 * 1024;
let root: string, before: number;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tantalar-usenet-modes-")); before = process.umask(0o002); });
afterEach(() => { process.umask(before); rmSync(root, { recursive: true, force: true }); });

it("lets the group read a downloaded video and a video from an archive", async () => {
  writeFileSync(join(root, "extracted.mkv"), Buffer.alloc(9000, 7));
  execFileSync(postprocessTools.archive!, ["a", "movie.7z", "extracted.mkv"], { cwd: root, stdio: "pipe" });
  const files = new Map([["direct.mkv", Buffer.alloc(5000, 3)], ["movie.7z", readFileSync(join(root, "movie.7z"))]]);
  const articles = new Map([...files].map(([name, data]) => [`${name}@fixture.invalid`, encodeYenc(data, name, 1, 1).replace(`pcrc32=`, "crc32=")]));
  writeFileSync(join(root, "movie.nzb"), `<nzb>${[...files].map(([name, data]) =>
    `<file subject="${name}"><segments><segment number="1" bytes="${data.length}">${name}@fixture.invalid</segment></segments></file>`).join("")}</nzb>`);
  const server: NntpServerConfig = { name: "fixture", host: "localhost", port: 563, tls: true, username: "fixture", password: "fixture", priority: 0, maxConnections: 1 };
  const engine = new MemoryNntpEngine({ servers: [server], transports: [new MemoryNntpTransport(server, articles)], repairer: new Par2FileRepairer(limit, 0), unpacker: new ArchiveUnpacker(limit, 0) });
  try {
    const job = await engine.add({ sourceKind: "nzb-path", sourcePath: join(root, "movie.nzb"), downloadPath: join(root, "download") });
    for (let i = 0; i < 12 && engine.get(job.id)?.state !== "completed"; i++) await engine.advance(job.id);
    expect(engine.get(job.id)?.failureReason).toBeUndefined();
    expect(engine.get(job.id)?.state).toBe("completed");
    const mode = (name: string) => (statSync(join(root, "download", name)).mode & 0o777).toString(8);
    expect({ direct: mode("direct.mkv"), extracted: mode("extracted.mkv") }).toEqual({ direct: "664", extracted: "664" });
    expect(crc32(readFileSync(join(root, "download", "direct.mkv")))).toBe(crc32(files.get("direct.mkv")!));
  } finally { await engine.close(); }
});
