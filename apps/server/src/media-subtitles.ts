/**
 * Text subtitles of one catalog file, found on disk and served as WebVTT.
 *
 * Two sources:
 *  - sidecar files next to the media file: `<stem>.srt` / `<stem>.vtt`,
 *    optionally tagged (`<stem>.en.forced.srt`);
 *  - embedded text streams that ffprobe reported (`isText`).
 *
 * Track ids are opaque (`sidecar-<hash>`, `embedded-<streamIndex>`): no path
 * ever reaches a client, and a client never supplies one. Every read lists
 * the sources again from the resolved media path, re-checks media-root
 * containment and reads at most a bounded number of bytes. Embedded streams
 * convert on demand with FFmpeg: the index of a Matroska file gives the blocks
 * of the requested track, and without a usable index one pass over the file
 * converts all tracks. A bounded memory cache answers later reads until the
 * file changes.
 * Sidecar SRT converts in process.
 */
import { VIDEO_EXTENSIONS } from "./video-extensions.js";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, open, opendir, stat } from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { configuredFfmpegCommand } from "./ffmpeg-command.js";
import { readIndexedTrack } from "./matroska-subtitles.js";
import type { MediaProbeDetail } from "./media-probe.js";
import { srtToVtt, isWebVtt } from "./jellyfin/subtitles.js";

/** Largest sidecar file that is read. */
export const MAX_SIDECAR_BYTES = 5 * 1024 * 1024;
/** Largest WebVTT output of one embedded track. */
export const MAX_CONVERTED_BYTES = 8 * 1024 * 1024;
/** Directory entries looked at when searching for sidecars. */
export const MAX_DIRECTORY_ENTRIES = 5_000;
/** Sidecars listed for one media file. */
export const MAX_SIDECARS = 32;
/** Time limit of one FFmpeg conversion. */
export const CONVERSION_TIMEOUT_MS = 60_000;
/** FFmpeg conversions that run at the same time. */
export const MAX_RUNNING_CONVERSIONS = 2;
/** Conversions that may wait for a free slot; more get 503. */
export const MAX_WAITING_CONVERSIONS = 8;
/** Embedded tracks that one FFmpeg run converts. */
export const MAX_TRACKS_PER_CONVERSION = 32;
/** Memory of all cached WebVTT texts, counted as two bytes for each character. */
export const MAX_CACHED_BYTES = 32 * 1024 * 1024;
/** Embedded tracks remembered in the cache. */
export const MAX_CACHED_TRACKS = 256;

export interface MediaSubtitleTrack {
  trackId: string;
  source: "sidecar" | "embedded";
  /** Source format: `srt` or `vtt` for sidecars, the ffprobe codec for embedded streams. */
  format: string;
  lang: string;
  label: string;
  default: boolean;
  forced: boolean;
  hearingImpaired: boolean;
}

interface Sidecar extends MediaSubtitleTrack {
  source: "sidecar";
  path: string;
}

interface Embedded extends MediaSubtitleTrack {
  source: "embedded";
  streamIndex: number;
}

export interface SubtitleLocation {
  /** Real path of the media file, already contained in a media root. */
  mediaPath: string;
  /** Real media roots. A sidecar must resolve inside one of them. */
  roots: readonly string[];
  detail?: MediaProbeDetail;
}

export class SubtitleUnavailable extends Error {
  constructor(readonly statusCode: 404 | 413 | 499 | 502 | 503 | 504) {
    super(statusCode === 404 ? "subtitle track not found"
      : statusCode === 413 ? "subtitle track is too large"
        : statusCode === 499 ? "subtitle request was cancelled"
          : statusCode === 503 ? "too many subtitle conversions are waiting"
            : statusCode === 504 ? "subtitle conversion timed out"
              : "subtitle conversion failed");
  }
}

const SIDECAR_EXTENSIONS = new Set([".srt", ".vtt"]);
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/;
const HEARING_IMPAIRED_TAGS = new Set(["sdh", "cc", "hi"]);
const FLAG_TAGS = new Set(["default", "forced", ...HEARING_IMPAIRED_TAGS]);

const inside = (root: string, child: string) => child.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

function sidecarId(name: string): string {
  return `sidecar-${createHash("sha256").update(name).digest("hex").slice(0, 16)}`;
}

/**
 * Tags of a sidecar name for one video stem, or null when the name belongs
 * to another title: every tag must be a language code or a known flag.
 */
function sidecarTags(name: string, stem: string): string[] | null {
  const lower = name.toLowerCase();
  const extension = extname(lower);
  if (!SIDECAR_EXTENSIONS.has(extension)) return null;
  const body = lower.slice(0, lower.length - extension.length);
  if (body === stem) return [];
  if (!body.startsWith(`${stem}.`)) return null;
  const tags = body.slice(stem.length + 1).split(".");
  return tags.every((tag) => LANGUAGE_TAG.test(tag) || FLAG_TAGS.has(tag)) ? tags : null;
}

/**
 * Sidecar subtitle files of a media file, in name order. Never throws.
 * Only regular files in the real folder of the media file count: symbolic
 * links are never followed, so a sidecar cannot lead to another library.
 */
export async function findSidecars(location: SubtitleLocation): Promise<Sidecar[]> {
  const folder = dirname(location.mediaPath);
  if (!location.roots.some((root) => inside(root, folder) || root === folder)) return [];
  const own = basename(location.mediaPath).toLowerCase();
  const stem = own.slice(0, own.length - extname(own).length);
  const candidates: string[] = [];
  const otherStems: string[] = [];
  try {
    const dir = await opendir(folder);
    let seen = 0;
    for await (const entry of dir) {
      if (++seen > MAX_DIRECTORY_ENTRIES) break;
      if (!entry.isFile()) continue; // Dirent types come from lstat: no links.
      const lower = entry.name.toLowerCase();
      const extension = extname(lower);
      if (VIDEO_EXTENSIONS.has(extension) && lower !== own) {
        const other = lower.slice(0, lower.length - extension.length);
        if (other.length > stem.length && other.startsWith(`${stem}.`)) otherStems.push(other);
      } else if (sidecarTags(entry.name, stem)) {
        candidates.push(entry.name);
      }
    }
  } catch {
    return [];
  }
  candidates.sort();
  const out: Sidecar[] = [];
  for (const name of candidates) {
    if (out.length >= MAX_SIDECARS) break;
    // A longer video stem that also matches owns this sidecar.
    if (otherStems.some((other) => sidecarTags(name, other))) continue;
    const tags = sidecarTags(name, stem)!;
    out.push({
      trackId: sidecarId(name),
      source: "sidecar",
      format: extname(name).slice(1).toLowerCase(),
      lang: tags.find((tag) => LANGUAGE_TAG.test(tag) && !FLAG_TAGS.has(tag)) ?? "und",
      label: tags.length ? tags.join(" ") : "External",
      default: tags.includes("default"),
      forced: tags.includes("forced"),
      hearingImpaired: tags.some((tag) => HEARING_IMPAIRED_TAGS.has(tag)),
      path: join(folder, name),
    });
  }
  return out;
}

/** Embedded text subtitle streams from a probe. Image subtitles are left out. */
export function embeddedTextSubtitles(detail: MediaProbeDetail | undefined): Embedded[] {
  return (detail?.streams ?? [])
    .filter((stream) => stream.type === "subtitle" && stream.isText === true && Number.isSafeInteger(stream.index) && stream.index >= 0)
    .map((stream) => ({
      trackId: `embedded-${stream.index}`,
      source: "embedded" as const,
      format: stream.codec ?? "unknown",
      lang: stream.language?.toLowerCase() || "und",
      label: (stream.title || stream.language || "Embedded").slice(0, 120),
      default: stream.isDefault,
      forced: stream.isForced,
      hearingImpaired: false,
      streamIndex: stream.index,
    }));
}

const publicTrack = ({ trackId, source, format, lang, label, default: isDefault, forced, hearingImpaired }: MediaSubtitleTrack): MediaSubtitleTrack =>
  ({ trackId, source, format, lang, label, default: isDefault, forced, hearingImpaired });

/** All servable text subtitle tracks of a media file, without paths. */
export async function listMediaSubtitles(location: SubtitleLocation): Promise<MediaSubtitleTrack[]> {
  return [...await findSidecars(location), ...embeddedTextSubtitles(location.detail)].map(publicTrack);
}

/** Read at most `limit` bytes of a file; throws 413 when it is larger. */
async function readBounded(path: string, limit: number): Promise<Buffer> {
  // O_NOFOLLOW: a sidecar replaced by a link after listing is refused.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new SubtitleUnavailable(404);
    if (info.size > limit) throw new SubtitleUnavailable(413);
    // The file can grow after stat: read one byte past the limit to see it.
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit) throw new SubtitleUnavailable(413);
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/** Detect UTF-16 by its byte order mark. Older SRT files can also use Windows-1252, which includes Latin-1. */
function decodeText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export interface FfmpegRunner {
  command?: string;
  timeoutMs?: number;
  /** Aborted when the HTTP client goes away: its read ends with 499. */
  signal?: AbortSignal;
}

let running = 0;
const waiting: Array<() => void> = [];

/** Wait for a conversion slot; the returned function frees it. */
async function conversionSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw new SubtitleUnavailable(499);
  if (running >= MAX_RUNNING_CONVERSIONS) {
    if (waiting.length >= MAX_WAITING_CONVERSIONS) throw new SubtitleUnavailable(503);
    // A conversion that nobody waits for gives its slot away.
    [...conversions.values()].find(({ started, readers }) => started && readers === 0)?.stop();
    await new Promise<void>((resolveWait, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", cancel);
        resolveWait();
      };
      const cancel = () => {
        const at = waiting.indexOf(wake);
        if (at >= 0) waiting.splice(at, 1);
        reject(new SubtitleUnavailable(499));
      };
      waiting.push(wake);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  } else {
    running++;
  }
  let freed = false;
  return () => {
    if (freed) return;
    freed = true;
    // The slot passes straight to the next waiter, so `running` stays.
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
}

/**
 * Result for one embedded track: its WebVTT text, the status code of its
 * failure, or null when a run for several tracks gave no answer for this one
 * and it must run alone.
 */
type Converted = string | 413 | 502 | null;

/** One track in a small Matroska file, and the start time of the film that FFmpeg subtracts from each time. */
interface IndexedTrack { data: Buffer; startTime: string }

/** Convert embedded text streams to WebVTT in one FFmpeg run: bounded time and output. */
function runFfmpeg(mediaPath: string, streamIndexes: readonly number[], runner: FfmpegRunner, indexed?: IndexedTrack): Promise<Map<number, Converted>> {
  // The first track goes to stdout, the others to file descriptors 3 and up.
  const tracks = streamIndexes.map((streamIndex, at) => ({
    streamIndex, fd: at === 0 ? 1 : at + 2, chunks: [] as Buffer[], size: 0, result: undefined as Converted | undefined,
  }));
  const args = ["-nostdin", "-hide_banner", "-loglevel", "error",
    ...indexed ? ["-copyts", "-itsoffset", `-${indexed.startTime}`.replace(/^--/, ""), "-f", "matroska", "-i", "pipe:0"] : ["-i", mediaPath],
    ...tracks.flatMap(({ streamIndex, fd }) => ["-map", `0:${indexed ? 0 : streamIndex}`, "-c:s", "webvtt", "-f", "webvtt", `pipe:${fd}`])];
  return new Promise((resolvePromise, reject) => {
    if (runner.signal?.aborted) return reject(new SubtitleUnavailable(499));
    const child = spawn(runner.command ?? configuredFfmpegCommand(), args,
      { stdio: [indexed ? "pipe" : "ignore", "pipe", "ignore", ...tracks.slice(1).map(() => "pipe" as const)] });
    const noAnswer = tracks.length > 1 ? null : 502;
    // First: a process that cannot start has no pipes, and the lines below then throw.
    child.on("error", () => { for (const track of tracks) track.result = noAnswer; });
    // A process that ends early closes its input. Its exit code gives the result.
    child.stdin?.on("error", () => {}).end(indexed!.data);
    let total = 0;
    let failure: SubtitleUnavailable | null = null;
    const stop = (error: SubtitleUnavailable) => {
      failure ??= error;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(new SubtitleUnavailable(504)), runner.timeoutMs ?? CONVERSION_TIMEOUT_MS);
    const abort = () => stop(new SubtitleUnavailable(499));
    runner.signal?.addEventListener("abort", abort, { once: true });
    for (const track of tracks) {
      child.stdio[track.fd]!.on("data", (chunk: Buffer) => {
        if (failure || track.result !== undefined) return;
        track.size += chunk.length;
        total += chunk.length;
        if (track.size > MAX_CONVERTED_BYTES) track.result = 413;
        // The run keeps no more than the cache can hold. The first track always stays.
        else if (track !== tracks[0] && total * 2 > MAX_CACHED_BYTES) track.result = null;
        else return void track.chunks.push(chunk);
        total -= track.size;
        track.chunks = [];
        if (tracks.every(({ result }) => result !== undefined)) child.kill("SIGKILL");
      });
    }
    child.on("close", (code) => {
      clearTimeout(timer);
      runner.signal?.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      resolvePromise(new Map(tracks.map(({ streamIndex, chunks, result }) => {
        if (result !== undefined) return [streamIndex, result];
        const text = Buffer.concat(chunks).toString("utf8");
        return [streamIndex, code === 0 && isWebVtt(text) ? text : noAnswer];
      })));
    });
  });
}

/** Start time of a media file in seconds, as FFmpeg finds it, or null. */
function startTimeOf(mediaPath: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile("ffprobe", ["-v", "error", "-show_entries", "format=start_time", "-of", "default=nw=1:nk=1", mediaPath], { signal },
      (error, stdout) => resolvePromise(!error && /^-?\d+\.\d+$/.test(stdout.trim()) ? stdout.trim() : null));
  });
}

/** Convert one track through the index of the film, without a read of the film. Null when only a full read can give it. */
async function runIndexed(mediaPath: string, streamIndex: number, runner: FfmpegRunner): Promise<Map<number, Converted> | null> {
  const limit = AbortSignal.timeout(runner.timeoutMs ?? CONVERSION_TIMEOUT_MS);
  const signal = runner.signal ? AbortSignal.any([runner.signal, limit]) : limit;
  const data = await readIndexedTrack(mediaPath, streamIndex, signal);
  const startTime = data && await startTimeOf(mediaPath, signal);
  // The full read is slower than the index, so it would not end in time either.
  if (limit.aborted) throw new SubtitleUnavailable(504);
  if (!data || startTime === null) return null;
  const converted = await runFfmpeg(mediaPath, [streamIndex], runner, { data, startTime });
  return converted.get(streamIndex) === 502 ? null : converted;
}

/** Converted tracks by file version and stream, least recently used first. */
const cache = new Map<string, Converted>();
let cachedBytes = 0;

const cacheKey = (file: string, streamIndex: number) => `${streamIndex}:${file}`;
const textBytes = (converted: Converted | undefined) => typeof converted === "string" ? converted.length * 2 : 0;

function remember(key: string, converted: Converted): void {
  cachedBytes += textBytes(converted) - textBytes(cache.get(key));
  cache.delete(key);
  cache.set(key, converted);
  for (const [oldest, value] of cache) {
    if (cachedBytes <= MAX_CACHED_BYTES && cache.size <= MAX_CACHED_TRACKS) break;
    cachedBytes -= textBytes(value);
    cache.delete(oldest);
  }
}

/** One conversion that every read of the same file version shares. */
interface Conversion {
  result: Promise<Map<number, Converted>>;
  readers: number;
  /** False while it waits for a slot. */
  started: boolean;
  stop: () => void;
}

const conversions = new Map<string, Conversion>();

/**
 * Join the conversion of these tracks, or start it. A reader that leaves ends
 * only its own wait. A started conversion without readers goes on, because a
 * seek asks for the same file again; it stops at the time limit or as soon as
 * another conversion needs its slot.
 */
async function convertShared(mediaPath: string, file: string, streamIndexes: readonly number[], runner: FfmpegRunner): Promise<Map<number, Converted>> {
  const { signal } = runner;
  if (signal?.aborted) throw new SubtitleUnavailable(499);
  const key = `${streamIndexes.length > 1 ? "all" : streamIndexes[0]}:${file}`;
  let conversion = conversions.get(key);
  if (!conversion) {
    const stopped = new AbortController();
    const forget = () => { if (conversions.get(key) === created) conversions.delete(key); };
    const run = async () => {
      const release = await conversionSlot(stopped.signal);
      created.started = true;
      try {
        const options = { ...runner, signal: stopped.signal };
        const converted = await runIndexed(mediaPath, streamIndexes[0]!, options) ?? await runFfmpeg(mediaPath, streamIndexes, options);
        // A failure can be temporary, so 502 is not remembered.
        // The requested track comes last, so the size bound removes it last.
        for (const [streamIndex, value] of [...converted].reverse()) if (value !== 502) remember(cacheKey(file, streamIndex), value);
        return converted;
      } finally {
        release();
      }
    };
    const created: Conversion = {
      result: Promise.resolve().then(run).finally(forget),
      readers: 0,
      started: false,
      stop: () => { forget(); stopped.abort(); },
    };
    conversions.set(key, created);
    conversion = created;
  }
  const joined = conversion;
  joined.readers++;
  let leave = () => {};
  try {
    return await new Promise((resolvePromise, reject) => {
      leave = () => reject(new SubtitleUnavailable(499));
      signal?.addEventListener("abort", leave, { once: true });
      joined.result.then(resolvePromise, reject);
    });
  } finally {
    signal?.removeEventListener("abort", leave);
    if (--joined.readers === 0 && (!joined.started || waiting.length > 0)) joined.stop();
  }
}

/** WebVTT text of one embedded track, from the cache or from FFmpeg. */
async function readEmbeddedVtt(mediaPath: string, streamIndex: number, textIndexes: readonly number[], runner: FfmpegRunner): Promise<string> {
  // Taken before FFmpeg reads: a file that changes later gets another key.
  const info = await stat(mediaPath).catch(() => { throw new SubtitleUnavailable(502); });
  const file = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${mediaPath}`;
  const key = cacheKey(file, streamIndex);
  let converted = cache.get(key);
  if (converted === undefined) {
    // Without the tracks that an earlier run converted, so a file with many tracks needs few runs.
    const others = textIndexes.filter((index) => index !== streamIndex && !cache.has(cacheKey(file, index)));
    const all = await convertShared(mediaPath, file, [streamIndex, ...others.slice(0, MAX_TRACKS_PER_CONVERSION - 1)], runner);
    converted = all.get(streamIndex);
  } else {
    remember(key, converted);
  }
  converted ??= (await convertShared(mediaPath, file, [streamIndex], runner)).get(streamIndex);
  if (typeof converted !== "string") throw new SubtitleUnavailable(converted ?? 502);
  return converted;
}

/** WebVTT text of one track, found again from the media path. */
export async function readSubtitleVtt(location: SubtitleLocation, trackId: string, runner: FfmpegRunner = {}): Promise<string> {
  if (trackId.startsWith("sidecar-")) {
    const sidecar = (await findSidecars(location)).find((track) => track.trackId === trackId);
    if (!sidecar) throw new SubtitleUnavailable(404);
    let bytes: Buffer;
    try {
      bytes = await readBounded(sidecar.path, MAX_SIDECAR_BYTES);
    } catch (error) {
      if (error instanceof SubtitleUnavailable) throw error;
      throw new SubtitleUnavailable(404);
    }
    const text = decodeText(bytes);
    if (sidecar.format === "vtt") {
      if (!isWebVtt(text)) throw new SubtitleUnavailable(502);
      return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    }
    return srtToVtt(text);
  }
  const embedded = embeddedTextSubtitles(location.detail);
  const track = embedded.find((candidate) => candidate.trackId === trackId);
  if (!track) throw new SubtitleUnavailable(404);
  return readEmbeddedVtt(location.mediaPath, track.streamIndex, embedded.map(({ streamIndex }) => streamIndex), runner);
}
