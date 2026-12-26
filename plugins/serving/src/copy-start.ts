/**
 * Where a copied stream starts when playback does not start at the beginning.
 *
 * A copy can start only at a keyframe, and only FFmpeg knows which one its
 * seek reaches: for H.264 with B-frames in MKV it can be one keyframe earlier
 * than the last one before the position. So FFmpeg answers, with the same
 * seek as the worker.
 */
import { spawn, type ChildProcess } from "node:child_process";

/** The player loads and decodes everything before the position, so a keyframe far away is worse than an encode. */
const MAX_LEAD_SECONDS = 15;
/** A sleeping hard disk needs some seconds to start, and an encoder would wait for it too. */
const ANSWER_LIMIT_MS = 8_000;
/** A copy without its first segment after this time gives way to the encoder, which then has time inside the 12 seconds that a start can take. */
export const COPY_PLAYLIST_LIMIT_MS = 5_000;
/** The same limit for a copy from the start of the film. No question came before it, so it can have to wait for a sleeping disk. */
export const FIRST_COPY_PLAYLIST_LIMIT_MS = 8_000;

const seekArgs = (positionMs: number) => ["-ss", String(positionMs / 1000), "-noaccurate_seek"];

/**
 * Input options of a worker that copies from the keyframe before the position.
 * The read speed limit applies from input time zero, which is the position.
 * The offset moves that point, so the segment with the position comes at once.
 * At the start of a film it gives the first segment at once, also when the
 * second keyframe comes late. The offset moves picture and sound equally, and
 * HLS keeps only relative time.
 */
export function copyInputArgs(positionMs: number): string[] {
  return ["-itsoffset", String(-MAX_LEAD_SECONDS), ...(positionMs > 0 ? seekArgs(positionMs) : [])];
}

/**
 * Pictures where a player can start, by codec. H.264 has only IDR pictures: other keyframes (open GOP) get no
 * parameter sets in the stream. HEVC gets them for a CRA picture (21) too, and a decoder leaves out the pictures
 * before it that need older ones. AV1 repeats its sequence header (1) where a decoder can start.
 */
const START_PICTURES: Readonly<Record<string, string>> = { h264: "5", hevc: "19-21", av1: "1" };

/** Questions whose FFmpeg process still runs. A process that waits for a dead disk stays until the disk answers. */
let running = 0;

/**
 * Title milliseconds of stream time zero for a copy that reaches this
 * position, or null when a copy is not safe or FFmpeg gives no usable answer
 * in time. `audioMap` is the sound that the worker maps, and `fmp4` the kind
 * of its segments. Never throws.
 */
export function copyStartMs(command: string, inputPath: string, videoCodec: string, audioMap: string, positionMs: number, maxRunning: number, fmp4 = false): Promise<number | null> {
  if (running >= maxRunning) return Promise.resolve(null);
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(command, [
        "-v", "error", "-nostdin", ...seekArgs(positionMs), "-i", inputPath,
        // The second picture stream keeps only pictures where a player can start.
        "-map", "0:v:0", "-map", "0:v:0", "-map", audioMap, "-c", "copy", "-bsf:v:1", `filter_units=pass_types=${START_PICTURES[videoCodec]}`,
        // Title time: the first timestamp of a file is not always zero.
        "-copyts", "-start_at_zero", "-frames:v", "24", "-f", "framecrc", "-",
      ], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve(null);
      return;
    }
    running++;
    let output = "";
    let ended = false;
    const end = (startMs: number | null) => {
      if (ended) return;
      ended = true;
      running--;
      clearTimeout(limit);
      resolve(startMs);
    };
    const limit = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(null);
    }, ANSWER_LIMIT_MS);
    // Without a free file handle there is no output pipe, and only the error event arrives.
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString("latin1"); });
    child.once("error", () => end(null));
    child.once("close", code => end(code === 0 ? readAnswer(output, positionMs, fmp4) : null));
  });
}

/** Reads the framecrc rows `stream, dts, pts, ...` of the first packets: 0 is the picture, 1 its start pictures, 2 the sound. */
export function readAnswer(output: string, positionMs: number, fmp4 = false): number | null {
  const tickMs = [...output.matchAll(/^#tb \d+: (\d+)\/(\d+)$/gm)].map(([, num, den]) => Number(num) * 1000 / Number(den));
  const packets = [...output.matchAll(/^(\d), *\S+, *(-?\d+),/gm)].map(([, stream, pts]) =>
    ({ stream: Number(stream), ms: Number(pts) * (tickMs[Number(stream)] ?? Number.NaN) }));
  // FFmpeg writes the smallest 64-bit number for a time that it does not know, as in AVI files with B-frames.
  if (packets.some(packet => packet.ms < -86_400_000)) return null;
  const picture = packets.find(packet => packet.stream === 0);
  const start = packets.find(packet => packet.stream === 1);
  if (!picture || picture.ms !== start?.ms || picture.ms > positionMs) return null;
  // The player counts from the first picture or sound, and the sound often starts a few packets earlier.
  // In fMP4 it counts from the first picture in the file. An open GOP then has pictures with an earlier time.
  const counted = fmp4 ? [picture, ...packets.filter(packet => packet.stream === 2)] : packets;
  const startMs = Math.max(0, Math.floor(Math.min(...counted.map(packet => packet.ms))));
  return positionMs - startMs <= MAX_LEAD_SECONDS * 1000 ? startMs : null;
}
