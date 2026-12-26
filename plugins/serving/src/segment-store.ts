import { readdirSync, rmSync, statSync } from "node:fs";

/** Not the init segment (init.mp4) of an fMP4 stream: each part needs it. */
const SEGMENT_RE = /^seg(\d+)\.(?:ts|m4s)$/;

/** Number of a stored part, from its file name. */
export function segmentNumber(name: unknown): number | null {
  const match = typeof name === "string" ? SEGMENT_RE.exec(name) : null;
  return match ? Number(match[1]) : null;
}

/**
 * Part of the limit that stays behind the part that the player asked for last. The player holds up to 30 seconds or
 * 60 MB that it did not show yet, and hls.js jumps to the end of a stream when its position leaves the playlist.
 */
const KEEP_BEHIND = 1 / 2;
/** The worker still writes a little after each check. */
const FULL = 0.9;
/** The oldest parts go until this much is left, so that not each check deletes one. */
const TRIMMED = 0.8;

/**
 * Keep the output folder of one stream below its limit. The worker never deletes its parts, so the oldest ones
 * behind the viewer go when the folder is almost full. `full` means that the worker must wait for the viewer, and
 * `freeBytes` is what it can still write below the limit.
 */
export function makeRoom(dir: string, limitBytes: number, viewerSegment: number): { full: boolean; firstSegment: number | null; freeBytes: number } {
  const parts: Array<{ name: string; number: number; bytes: number }> = [];
  let total = 0;
  for (const name of readdirSync(dir)) {
    let bytes: number;
    try { bytes = statSync(`${dir}/${name}`).size; } catch { continue; /* A temporary file can disappear. */ }
    total += bytes;
    const number = segmentNumber(name);
    if (number !== null) parts.push({ name, number, bytes });
  }
  let firstSegment: number | null = null;
  if (total > limitBytes * FULL) {
    parts.sort((a, b) => a.number - b.number);
    let behind = parts.reduce((sum, part) => part.number < viewerSegment ? sum + part.bytes : sum, 0);
    for (const part of parts) {
      behind -= part.bytes;
      if (part.number >= viewerSegment || behind < limitBytes * KEEP_BEHIND || total <= limitBytes * TRIMMED) break;
      rmSync(`${dir}/${part.name}`, { force: true });
      total -= part.bytes;
      firstSegment = part.number + 1;
    }
  }
  return { full: total > limitBytes * FULL, firstSegment, freeBytes: limitBytes - total };
}
