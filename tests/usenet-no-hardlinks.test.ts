/** Usenet repair and extraction on a disk without hard links (exFAT, many SMB shares). link(2) gives EPERM there. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs/promises", async original => ({ ...await original<typeof import("node:fs/promises")>(),
  link: async (from: string, to: string) => { throw Object.assign(new Error(`EPERM: operation not permitted, link '${from}' -> '${to}'`), { code: "EPERM", syscall: "link" }); } }));
const { ArchiveUnpacker, Par2FileRepairer, postprocessTools } = await import("../plugins/usenet-native/src/postprocess.js");

const limit = 64 * 1024 * 1024;
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tantalar-usenet-no-links-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Records the bytes of each space check. From check number `holdFrom`, another download holds the disk. */
function spaceChecks(holdFrom = Infinity) {
  const needed: number[] = [];
  return { needed, reserved: async (_dir: string, bytes: number) => needed.push(bytes) >= holdFrom ? Number.MAX_SAFE_INTEGER : 0 };
}

it("repairs a damaged video", async () => {
  const video = randomBytes(64 * 1024);
  writeFileSync(join(root, "Movie.mkv"), video);
  execFileSync(postprocessTools.par2!, ["c", "-q", "-t2", "-T1", "-s4096", "-r50", "Movie.par2", "Movie.mkv"], { cwd: root, stdio: "pipe" });
  const files = readdirSync(root).sort();
  const recoveryBytes = files.filter(name => name.endsWith(".par2")).reduce((sum, name) => sum + statSync(join(root, name)).size, 0);
  writeFileSync(join(root, "Movie.mkv"), Buffer.concat([video.subarray(0, 8192), video.subarray(12288)]));
  const { needed, reserved } = spaceChecks();
  await new Par2FileRepairer(limit, 0, reserved).repair(root, files);
  // The repair keeps two copies of the video, and this disk also needs a copy of each recovery file.
  expect(needed).toEqual([2 * video.length + recoveryBytes]);
  expect(readFileSync(join(root, "Movie.mkv")).equals(video)).toBe(true);
  expect(readdirSync(root).sort()).toEqual(files);
});

it("extracts a video and never replaces a different file", async () => {
  const video = randomBytes(64 * 1024);
  writeFileSync(join(root, "Movie.mkv"), video);
  execFileSync(postprocessTools.archive!, ["a", "Movie.7z", "Movie.mkv"], { cwd: root, stdio: "pipe" });
  rmSync(join(root, "Movie.mkv"));
  const unpack = () => new ArchiveUnpacker(limit, 0).unpack(join(root, "Movie.7z"), root);
  expect((await unpack()).unpacked).toBe(true);
  expect(readFileSync(join(root, "Movie.mkv")).equals(video)).toBe(true);
  // The same archive again finds its own output. Another file with this name stays.
  expect((await unpack()).unpacked).toBe(true);
  writeFileSync(join(root, "Movie.mkv"), "another file");
  await expect(unpack()).rejects.toThrow(/conflicts/);
  expect(readFileSync(join(root, "Movie.mkv"), "utf8")).toBe("another file");
  expect(readdirSync(root).sort()).toEqual(["Movie.7z", "Movie.mkv"]);
});

it("extracts a RAR set whose volume numbers need new names", async () => {
  // Fixture from libarchive: test_read_format_rar5_stored.rar.uu. The second part has the wrong number of digits.
  const data = "UmFyIRoHAQAzkrXlCgEFBgAFAQGAgAA4MAZjLAIDC50ABJ0ApIMCtEOglYAAAQ5oZWxsb3dvcmxkLnR4dAoDE34Oq1tW6Q4aaGVsbG8gbGliYXJjaGl2ZSB0ZXN0IHN1aXRlIQodd1ZRAwUEAA==";
  writeFileSync(join(root, "movie.part01.rar"), Buffer.from(data, "base64"));
  writeFileSync(join(root, "movie.part002.rar"), "not used by the first volume");
  await new ArchiveUnpacker(limit, 0).unpack(join(root, "movie.part01.rar"), root);
  expect(readFileSync(join(root, "helloworld.txt"), "utf8")).toBe("hello libarchive test suite!\n");
});

it("counts the copies of the RAR volumes in the space check, before it makes them", async () => {
  const data = "UmFyIRoHAQAzkrXlCgEFBgAFAQGAgAA4MAZjLAIDC50ABJ0ApIMCtEOglYAAAQ5oZWxsb3dvcmxkLnR4dAoDE34Oq1tW6Q4aaGVsbG8gbGliYXJjaGl2ZSB0ZXN0IHN1aXRlIQodd1ZRAwUEAA==";
  writeFileSync(join(root, "movie.part01.rar"), Buffer.from(data, "base64"));
  writeFileSync(join(root, "movie.part002.rar"), "not used by the first volume");
  const volumes = Buffer.from(data, "base64").length + 28, video = 29;
  const unpack = (reserved: ReturnType<typeof spaceChecks>["reserved"]) => new ArchiveUnpacker(limit, 0, reserved).unpack(join(root, "movie.part01.rar"), root);
  const noRoomForCopies = spaceChecks(1);
  await expect(unpack(noRoomForCopies.reserved)).rejects.toMatchObject({ name: "SpaceWaitError", neededBytes: volumes });
  // The wait removes the copies, so the next attempt needs the space for both.
  await expect(unpack(spaceChecks(2).reserved)).rejects.toMatchObject({ name: "SpaceWaitError", neededBytes: volumes + video });
  expect(readdirSync(root).sort()).toEqual(["movie.part002.rar", "movie.part01.rar"]);
  const free = spaceChecks();
  await unpack(free.reserved);
  expect(free.needed).toEqual([volumes, video]);
});
