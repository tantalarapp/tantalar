import { describe, expect, it } from "vitest";
import { decodeYenc, decodeYencWords } from "../plugins/usenet-native/src/engine.js";
import { decodeYencSimd } from "../plugins/usenet-native/src/yenc-simd.js";

/** The rule of yEnc, one byte at a time. */
function decodeBytes(data: Buffer): Buffer | "invalid" {
  const out: number[] = [];
  for (let i = 0; i < data.length; i++) {
    const c = data[i]!;
    if (c === 10 || c === 13) continue;
    if (c !== 61) { out.push((c - 42) & 0xff); continue; }
    const next = data[++i];
    if (next === undefined || next === 10 || next === 13) return "invalid";
    out.push((next - 106) & 0xff);
  }
  return Buffer.from(out);
}

/** Both decoders and the whole article. `name` moves the data to another place in memory. */
function check(data: Buffer, name = "") {
  const only = decodeBytes(data);
  const source = Buffer.concat([Buffer.from(name), data]);
  // A processor without SIMD has only the second one.
  for (const decode of [decodeYencSimd, decodeYencWords].filter(decode => decode !== null)) {
    const target = Buffer.alloc(source.length + name.length);
    const run = () => target.subarray(name.length, decode(source, name.length, source.length, target, name.length));
    if (only === "invalid") expect(run).toThrow("invalid truncated yEnc escape");
    else if (!run().equals(only)) expect(run().toString("hex")).toBe(only.toString("hex"));
  }
  const article = Buffer.concat([Buffer.from(`=ybegin line=128 size=1 name=${name}\r\n`), data, Buffer.from("\r\n=yend size=")]);
  const expected = decodeBytes(Buffer.concat([data, Buffer.from("\r\n")]));
  if (expected === "invalid") {
    expect(() => decodeYenc(Buffer.concat([article, Buffer.from("1\r\n")]))).toThrow("invalid truncated yEnc escape");
    return;
  }
  const decoded = decodeYenc(Buffer.concat([article, Buffer.from(`${expected.length}\r\n`)])).data;
  if (!decoded.equals(expected)) expect(decoded.toString("hex")).toBe(expected.toString("hex"));
}

// A small generator with a fixed start, so a failure repeats.
let seed = 1;
const random = (below: number) => {
  seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
  return (seed >>> 0) % below;
};

describe("yEnc data that is decoded in blocks", () => {
  it("decodes each byte value at each place", () => {
    for (let value = 0; value < 256; value++) {
      if (value === 61) continue;
      for (let place = 0; place < 8; place++) {
        const data = Buffer.alloc(12, "k");
        data[place] = value;
        check(data);
        check(Buffer.concat([data.subarray(0, place), Buffer.from([61, value]), data.subarray(place)]));
      }
    }
  });

  it("finds escapes and line ends at each place of short and long data", () => {
    for (let length = 1; length <= 40; length++) {
      for (let place = 0; place < length; place++) {
        for (const text of ["=", "==", "=}", "=\r", "\r\n", "\r\n=J", "\n."]) {
          const data = Buffer.alloc(length, "k");
          data.write(text, place, "latin1");
          check(data, "x".repeat(place % 4));
        }
      }
    }
  });

  it("decodes random data with many escapes and line ends", () => {
    for (let round = 0; round < 500; round++) {
      const data = Buffer.from(Array.from({ length: random(600) }, () => (random(6) === 0 ? [61, 13, 10][random(3)]! : random(256))));
      // Two bytes that start a control line are not data.
      if (/(?:^|[\r\n])=y/.test(data.toString("latin1"))) continue;
      check(data, "x".repeat(round % 8));
    }
  });

  it("keeps an escape that two chunks share", () => {
    const chunk = 256 * 1024;
    for (const place of [chunk - 2, chunk - 1, chunk, 2 * chunk - 2, 2 * chunk - 1]) {
      for (const text of ["=J", "==", "==J", "===J", "=\r", "\r\n"]) {
        const data = Buffer.alloc(2 * chunk + 40, "k");
        data.write(text, place, "latin1");
        check(data);
      }
    }
    check(Buffer.concat([Buffer.alloc(chunk - 1, "k"), Buffer.from("=")]));
  });

  it("does not read a checksum or a trailer from the data", () => {
    // These bytes encode to text that looks like a field of the trailer.
    for (const text of ["crc32=J1234567", "pcrc32=J1234567", " size=J5", "a=yend size=J3", "=Jyend size=3"]) {
      check(Buffer.from(text));
      check(Buffer.from(`${"k".repeat(100)}\r\nk${text}\r\n${text}`));
    }
  });
});
