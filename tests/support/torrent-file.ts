/** Torrent files for the simulated apps: one file of 40,000 bytes, without a tracker. */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

export function makeTorrent(data: Buffer, name: string): Buffer {
  const pieces = Buffer.concat([0, 1, 2].map((index) => createHash("sha1").update(data.subarray(index * 16_384, (index + 1) * 16_384)).digest()));
  return Buffer.concat([Buffer.from(`d4:infod6:lengthi${data.length}e4:name${name.length}:${name}12:piece lengthi16384e6:pieces${pieces.length}:`), pieces, Buffer.from("ee")]);
}

export const randomMagnet = () => `magnet:?xt=urn:btih:${randomBytes(20).toString("hex")}&dn=Example`;

/** What an app reads from a torrent file or a magnet link, or undefined when it is not valid. */
export function readTorrent(source: Buffer | string): { hash: string; name: string; size: number } | undefined {
  if (typeof source === "string") {
    const magnet = /^magnet:\?xt=urn:btih:([0-9a-fA-F]{40})(?:&dn=([^&]*))?$/.exec(source);
    return magnet ? { hash: magnet[1]!.toLowerCase(), name: magnet[2] ?? magnet[1]!, size: 0 } : undefined;
  }
  const text = source.toString("latin1");
  const size = Number(/6:lengthi(\d+)e/.exec(text)?.[1]);
  const name = /4:name\d+:(.*?)12:piece length/.exec(text)?.[1];
  return size && name ? { hash: createHash("sha1").update(source.subarray(text.indexOf("4:info") + 6, -1)).digest("hex"), name, size } : undefined;
}

export const hasFile = (folder: string, name: string, size: number): boolean => size > 0 && existsSync(join(folder, name)) && statSync(join(folder, name)).size === size;
