import { expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { ArchiveUnpacker } from "../plugins/usenet-native/src/postprocess.js";

// A stored RAR5 file split over 12 volumes, one byte per volume. All header
// lengths and variable-length fields in this fixture fit in a single byte.
function volume(index: number) {
  function header(...fields: number[]) {
    const body = Buffer.from([fields.length, ...fields]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32LE(crc32(body));
    return Buffer.concat([checksum, body]);
  }
  const split = (index > 0 ? 8 : 0) | (index < 11 ? 16 : 0);
  return Buffer.concat([
    Buffer.from("526172211a070100", "hex"),
    index === 0 ? header(1, 0, 1) : header(1, 0, 3, index),
    header(2, 2 | split, 1, 0, 12, 0, 0, 0, 8, ...Buffer.from("test.mp4")),
    Buffer.from([65 + index]),
    header(5, 0, index < 11 ? 1 : 0),
  ]);
}

it("extracts RAR parts 01 through 012 without changing the saved volume names", async () => {
  const root = mkdtempSync(join(tmpdir(), "tantalar-rar-parts-"));
  try {
    for (let i = 0; i < 12; i++) writeFileSync(join(root, `movie.part0${i + 1}.rar`), volume(i));
    const before = readdirSync(root);
    const archive = join(root, "movie.part01.rar");
    const unpacker = new ArchiveUnpacker(1024, 0);
    await unpacker.unpack(archive, root);
    expect(readFileSync(join(root, "test.mp4"), "ascii")).toBe("ABCDEFGHIJKL");
    expect(readdirSync(root).sort()).toEqual([...before, "test.mp4"].sort());
    writeFileSync(join(root, "movie.part10.rar"), volume(9));
    await expect(unpacker.unpack(archive, root)).rejects.toThrow(/ambiguous/i);
    rmSync(join(root, "movie.part10.rar"));
    rmSync(join(root, "movie.part010.rar"));
    await expect(unpacker.unpack(archive, root)).rejects.toThrow(/incomplete/i);
    symlinkSync(archive, join(root, "movie.part010.rar"));
    await expect(unpacker.unpack(archive, root)).rejects.toThrow(/regular file/i);
    expect(readdirSync(root).sort()).toEqual([...before, "test.mp4"].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});
