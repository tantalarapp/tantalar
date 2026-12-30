/**
 * dev.tantalar.plugin.usenet-native — embedded Usenet engine.
 *
 * NO SABnzbd or external download daemon: NNTP transport, yEnc decoding,
 * CRC verification, and bounded file writes run in-process. The production
 * transport is a certificate-validating TLS NNTP client. Tests can inject
 * MemoryNntpTransport with legal synthetic fixtures.
 *
 * Tantalar owns server priorities, connection pools, scheduling, yEnc/CRC,
 * storage safety, and durable segment checkpoints. The plugin blocks PAR2
 * and archive post-processing until reviewed implementations ship.
 */

import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs";
import { lstat, mkdir, readFile, truncate } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import * as zlib from "node:zlib";
import { decodeYencSimd } from "./yenc-simd.js";
import { isVideoFile, type DownloadAvailability, type ExtractionFailureCode } from "@tantalar/contracts";

// ---- yEnc ---------------------------------------------------------------------

const YBEGIN_CRC_RE = /crc32=([0-9a-fA-F]{8})/;
const YEND_CRC_RE = /(?:^|\s)crc32=([0-9a-fA-F]{8})(?:\s|$)/;
const YEND_PCRC_RE = /pcrc32=([0-9a-fA-F]{8})/;
const YEND_SIZE_RE = /(?:^|\s)size=(\d+)(?:\s|$)/;

/** Bit 7 of a byte is set when one of the bytes in `x` is zero. The bytes above it can be wrong, so test only for zero. */
const zeroByte = (x: number): number => (x - 0x01010101) & ~x & 0x80808080;

/**
 * Decode the data lines from `start` to `end` into `out`, and return the end offset. Four bytes at a time,
 * until one of them is an escape or a line end. `out` has a place for each byte of `buf`.
 * Only processors without SIMD use this.
 */
export function decodeYencWords(buf: Buffer, start: number, end: number, out: Buffer, outOffset: number): number {
  const source = new DataView(buf.buffer, buf.byteOffset, buf.length);
  const target = new DataView(out.buffer, out.byteOffset, out.length);
  let outLength = outOffset;
  let i = start;
  while (i < end) {
    while (i <= end - 4) {
      const x = source.getInt32(i, true);
      if (zeroByte(x ^ 0x3d3d3d3d) | zeroByte(x ^ 0x0d0d0d0d) | zeroByte(x ^ 0x0a0a0a0a)) break;
      // Subtract 42 from each byte. No byte borrows from the next one, because its top bit is set first and corrected after.
      target.setInt32(outLength, ((x | 0x80808080) - 0x2a2a2a2a) ^ (~x & 0x80808080), true);
      i += 4;
      outLength += 4;
    }
    for (const next = Math.min(i + 4, end); i < next;) {
      const c = buf[i++]!;
      if (c === 61 /* '=' */) {
        if (i >= end || buf[i] === 10 || buf[i] === 13) {
          throw new Error("invalid truncated yEnc escape");
        }
        out[outLength++] = buf[i++]! - 106;
      } else if (c !== 10 && c !== 13) {
        out[outLength++] = c - 42;
      }
    }
  }
  return outLength;
}

const decodeYencData = decodeYencSimd ?? decodeYencWords;

/**
 * Decode a yEnc-encoded body (string or raw latin1 Buffer). yEnc escapes
 * CR/LF/NULL/'=' via =XX octets. Returns the decoded bytes and the CRC32 the
 * encoder declared, when present.
 */
export function decodeYenc(body: string | Buffer): {
  data: Buffer;
  declaredCrc32: string | null;
  declaredPartCrc32: string | null;
} {
  const buf = typeof body === "string" ? Buffer.from(body, "latin1") : body;
  const len = buf.length;
  const out = Buffer.allocUnsafe(len);
  let outLength = 0;
  let declaredCrc32: string | null = null;
  let declaredPartCrc32: string | null = null;
  let declaredSize: number | null = null;
  let sawBegin = false;
  let sawEnd = false;

  // Locate header lines (=ybegin / =ypart) and trailer (=yend) by scanning line boundaries
  // only at the start and end; the bulk data block runs through decodeYencData in one pass.
  let pos = 0;
  const parseControlLine = (line: string): boolean => {
    if (line.startsWith("=ybegin ")) {
      sawBegin = true;
      const m = YBEGIN_CRC_RE.exec(line);
      if (m) declaredCrc32 = m[1]!.toLowerCase();
      return true;
    }
    if (line.startsWith("=yend ")) {
      sawEnd = true;
      const m = YEND_CRC_RE.exec(line);
      if (m) declaredCrc32 = m[1]!.toLowerCase();
      const part = YEND_PCRC_RE.exec(line);
      if (part) declaredPartCrc32 = part[1]!.toLowerCase();
      const size = YEND_SIZE_RE.exec(line);
      if (size) declaredSize = Number(size[1]);
      return true;
    }
    return line.startsWith("=ypart ");
  };

  const readLine = (from: number): { line: string; next: number } => {
    let end = from;
    while (end < len && buf[end] !== 10) end++;
    const trimEnd = end > from && buf[end - 1] === 13 ? end - 1 : end;
    return { line: buf.toString("latin1", from, trimEnd), next: end < len ? end + 1 : len };
  };

  // Scan leading control lines (typically =ybegin and optional =ypart).
  while (pos < len && pos + 6 < len && buf[pos] === 61 && buf[pos + 1] === 121) {
    const { line, next } = readLine(pos);
    if (!parseControlLine(line)) break;
    pos = next;
  }

  // Locate =yend from the tail (always at the end of a valid yEnc body).
  let dataEnd = len;
  let tailStart = -1;
  if (sawBegin && !sawEnd) {
    const yendMarker = buf.lastIndexOf("=yend ", len, "latin1");
    if (yendMarker >= pos && (yendMarker === 0 || buf[yendMarker - 1] === 10 || buf[yendMarker - 1] === 13)) {
      dataEnd = yendMarker;
      tailStart = yendMarker;
    }
  }

  // Decode the bulk payload in a single tight native-compiled pass (unless another =y control line sits inside).
  if (tailStart >= 0) {
    outLength = decodeYencData(buf, pos, dataEnd, out, outLength);
    pos = tailStart;
    while (pos < len) {
      const { line, next } = readLine(pos);
      if (line.length > 0 && !parseControlLine(line)) {
        outLength = decodeYencData(buf, pos, next, out, outLength);
      }
      pos = next;
    }
  } else {
    // Fallback for unusual layouts (e.g. leading non-control lines before =ybegin).
    while (pos < len) {
      const { line, next } = readLine(pos);
      if (!(line.startsWith("=y") && parseControlLine(line))) {
        outLength = decodeYencData(buf, pos, next, out, outLength);
      }
      pos = next;
    }
  }

  if (!sawBegin || !sawEnd) throw new Error("NNTP article does not contain a complete yEnc body");
  if (declaredSize !== null && declaredSize !== outLength) throw new Error("yEnc body size does not match its trailer");
  return { data: out.subarray(0, outLength), declaredCrc32, declaredPartCrc32 };
}

export function crc32(buf: Buffer): string {
  return crcText(updateCrc32(buf, 0));
}

function crcText(crc: number): string {
  return crc.toString(16).padStart(8, "0");
}

function updateCrc32(buf: Buffer, previous: number): number {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf, previous);
  // Retain support for runtimes without the native checksum implementation.
  let crc = previous ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let b = 0; b < 8; b++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---- NZB (minimal XML subset parser — no external dependency) ------------------

export interface NzbFileEntry {
  readonly subject: string;
  readonly fileName: string;
  readonly groups: readonly string[];
  readonly segments: readonly { bytes: number; number: number; messageId: string }[];
}

export interface ParsedNzb {
  readonly name: string;
  readonly files: readonly NzbFileEntry[];
}

const XML_ENTITY_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|quot|apos|lt|gt|amp);/g;
const ATTR_BYTES_RE = /(?:^|\s)bytes="([^"]*)"/;
const ATTR_NUMBER_RE = /(?:^|\s)number="([^"]*)"/;
/** A segment as almost every NZB writes it. One search then reads all three values. */
const USUAL_SEGMENT = /\s*<segment bytes="(\d+)" number="(\d+)">([^<&\s\0]+)<\/segment>/y;

function decodeXmlText(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(XML_ENTITY_RE, (entity, decimal, hex) => {
    if (decimal) return String.fromCodePoint(Number(decimal));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    switch (entity) {
      case "&quot;": return '"';
      case "&apos;": return "'";
      case "&lt;": return "<";
      case "&gt;": return ">";
      case "&amp;": return "&";
      default: return entity;
    }
  });
}

function xmlAttribute(attributes: string, pattern: RegExp): string | null {
  const match = pattern.exec(attributes);
  return match ? decodeXmlText(match[1]!) : null;
}

/** File types of a Usenet post. A release title can also end like a name with an extension, for example ".h264". */
const POSTED_FILE = /\.(?:rar|r\d{2,3}|s\d{2}|zip|7z|\d{3}|par2|nfo|sfv|srr|nzb|srt|sub|idx|sup|txt|jpe?g|png|iso)$/i;

/** The subject of a real post is some hundred characters long. The searches below are slow in a text of many thousands. */
const MAX_SUBJECT = 2_000;

/** Return a single safe output name or fail before any directory is created. */
export function nzbOutputFileName(subject: string): string {
  if (subject.length > MAX_SUBJECT) throw new Error("nzb contains a subject that is too long");
  // An apostrophe is a normal part of a name, so single quotes count only in a subject without double quotes.
  const quotes = [...subject.matchAll(/"([^"]+)"/g)].map(match => match[1]!.trim());
  const quoted = quotes.find(name => isVideoFile(name) || POSTED_FILE.test(name)) ?? quotes.find(name => /\.[a-z0-9]{2,5}$/i.test(name)) ?? quotes[0]
    ?? subject.match(/(?:^|\s)'([^']+)'(?=\s|$)/)?.[1];
  // Without quotes, the name stands between the last file counter, such as "[01/10] - ", and "yEnc (1/50)".
  const candidate = (quoted ?? subject
    .replace(/\syEnc\s*(?=\(\d+\/\d+\)|$)/i, " ")
    .replace(/(\S)\s*\(\d+\/\d+\)(?:[^.]|\.\d)*$/, "$1")
    .replace(/^.*[[(]\d+\/\d+[\])][\s-]*/, "")).trim();
  if (
    candidate.length === 0 ||
    candidate.length > 240 ||
    candidate === "." ||
    candidate === ".." ||
    isAbsolute(candidate) ||
    /[\\/\0\r\n]/.test(candidate) ||
    basename(candidate) !== candidate
  ) {
    throw new Error("nzb contains an unsafe output filename");
  }
  return candidate;
}

/** Each `<file … subject="…" …>…</file>`. The search only goes forward, so a damaged file with many open tags is read quickly. */
function* nzbFiles(xml: string): Generator<{ subject: string; body: string }> {
  const mark = 'subject="';
  const open = /<file\b/g;
  while (open.exec(xml)) {
    const tagEnd = xml.indexOf(">", open.lastIndex);
    if (tagEnd < 0) return;
    const inTag = xml.slice(open.lastIndex, tagEnd).lastIndexOf(mark);
    if (inTag < 0) {
      open.lastIndex = tagEnd;
      continue;
    }
    // A subject can hold a ">", so the end of the tag is after the subject.
    const start = open.lastIndex + inTag + mark.length;
    const quote = xml.indexOf('"', start);
    const bodyStart = quote < 0 ? -1 : xml.indexOf(">", quote);
    const end = bodyStart < 0 ? -1 : xml.indexOf("</file>", bodyStart);
    if (end < 0) return;
    yield { subject: xml.slice(start, quote), body: xml.slice(bodyStart + 1, end) };
    open.lastIndex = end;
  }
}

/** Parse the minimal NZB XML subset Tantalar emits/consumes. Fails closed. */
export function parseNzb(xml: string): ParsedNzb {
  const files: NzbFileEntry[] = [];
  for (const file of nzbFiles(xml)) {
    const subject = decodeXmlText(file.subject);
    const fileName = nzbOutputFileName(subject);
    const groups: string[] = [];
    const groupRe = /<group>([^<]+)<\/group>/g;
    let g: RegExpExecArray | null;
    while ((g = groupRe.exec(file.body)) !== null) groups.push(g[1]!.trim());
    const segments: { bytes: number; number: number; messageId: string }[] = [];
    // Rising numbers cannot repeat, so the set exists only after a number that does not rise.
    let seenNumbers: Set<number> | undefined;
    let prevNumber = -1;
    // A damaged segment also matches, without an id, so the search never reads its text again.
    const segRe = /<segment\b([^>]*)(?:$|>(?:([^<]+)<\/segment>)?)/g;
    let s: RegExpExecArray | null;
    for (;;) {
      USUAL_SEGMENT.lastIndex = segRe.lastIndex;
      const usual = USUAL_SEGMENT.exec(file.body);
      let bytes: number, number: number, messageId: string;
      if (usual) {
        segRe.lastIndex = USUAL_SEGMENT.lastIndex;
        bytes = Number(usual[1]);
        number = Number(usual[2]);
        messageId = usual[3]!;
      } else {
        if ((s = segRe.exec(file.body)) === null) break;
        if (!s[2]) continue;
        bytes = Number(xmlAttribute(s[1]!, ATTR_BYTES_RE));
        number = Number(xmlAttribute(s[1]!, ATTR_NUMBER_RE));
        messageId = decodeXmlText(s[2]).trim();
      }
      if (!Number.isSafeInteger(bytes) || bytes < 1 || !Number.isSafeInteger(number) || number < 1) {
        throw new Error(`nzb file "${subject}" contains invalid segment metadata`);
      }
      if (messageId.length === 0 || messageId.length > 998 || /[\0\r\n]/.test(messageId)) {
        throw new Error(`nzb file "${subject}" contains an invalid message id`);
      }
      if (number <= prevNumber) seenNumbers ??= new Set(segments.map(segment => segment.number));
      if (seenNumbers?.has(number)) {
        throw new Error(`nzb file "${subject}" contains duplicate segment numbers`);
      }
      seenNumbers?.add(number);
      prevNumber = number;
      segments.push({ bytes, number, messageId });
    }
    if (segments.length === 0) throw new Error(`nzb file "${subject}" has no segments`);
    if (seenNumbers) segments.sort((a, b) => a.number - b.number);
    files.push({ subject, fileName, groups, segments });
  }
  if (files.length === 0) throw new Error("nzb contains no files");
  const names = new Set<string>();
  for (const file of files) {
    const key = file.fileName.toLocaleLowerCase("en-US");
    if (names.has(key)) throw new Error(`nzb contains a duplicate output filename: ${file.fileName}`);
    names.add(key);
  }
  const name = files[0]!.subject.replace(/\(\d+\/\d+\).*$/, "").trim() || "download";
  return { name, files };
}

// ---- Free space for post-processing ---------------------------------------------

/** The post-processing stage that waits for free space, and the bytes that the stage writes. */
export interface SpaceWait {
  readonly stage: "repair" | "extract";
  readonly neededBytes: number;
}

/**
 * Thrown by a repairer or an unpacker when the filesystem cannot hold the
 * stage now. The job keeps its files and waits; it does not fail.
 */
export class SpaceWaitError extends Error {
  constructor(readonly stage: SpaceWait["stage"], readonly neededBytes: number, message: string) {
    super(message);
    this.name = "SpaceWaitError";
  }
}

/**
 * A failed extraction with its cause. The message holds fixed text only.
 * `detail` is an exit code, signal or system error code for the log.
 */
export class ExtractionError extends Error {
  constructor(readonly code: ExtractionFailureCode, text: string, readonly detail?: string) {
    super(`Archive extraction failed [${code}]: ${text}`);
    this.name = "ExtractionError";
  }
}

/**
 * Missing articles of a checkpoint. A checkpoint from before this count
 * has one "Missing segment" warning for each missing payload article.
 */
function restoredMissing(resume: EngineResumeState | undefined): number {
  if (Number.isSafeInteger(resume?.segmentsMissing) && resume!.segmentsMissing! >= 0) return resume!.segmentsMissing!;
  return resume?.warnings.filter(warning => warning.startsWith("Missing segment ")).length ?? 0;
}

function validSpaceWait(value: unknown): SpaceWait | undefined {
  const wait = value as Partial<SpaceWait> | undefined;
  if (!wait || (wait.stage !== "repair" && wait.stage !== "extract")) return undefined;
  if (!Number.isSafeInteger(wait.neededBytes) || wait.neededBytes! < 0) return undefined;
  return { stage: wait.stage, neededBytes: wait.neededBytes! };
}

// ---- Post-processing activity ---------------------------------------------------

/** A step of post-processing and its real progress, when the tool reports one. */
export interface StageProgress {
  readonly step?: "checksums" | "preparing" | "loading" | "scanning" | "constructing" | "solving" | "rebuilding" | "rechecking";
  /** 0..100 of this step. Absent when no real measure exists. */
  readonly percent?: number;
}

export type ProgressReport = (progress: StageProgress) => void;

/** What post-processing does now. Memory only: a restart starts the stage again. */
export interface EngineActivity extends StageProgress {
  readonly phase: "verifying" | "repairing" | "extracting";
  /** Epoch ms when this phase started. */
  readonly startedAt: number;
}

// ---- PAR2 (repair seam) ----------------------------------------------------------

export interface RepairResult {
  readonly repaired: boolean;
  readonly missingBlocks: number;
  readonly recoveredFiles: readonly string[];
  readonly detail: string;
}

export interface Par2Repairer {
  readonly available?: boolean;
  /**
   * Verify + repair the files in `dir` using PAR2 recovery data. Returns a
   * truthful result; never invents content it could not recover.
   */
  repair(dir: string, targetFiles: readonly string[], signal?: AbortSignal, progress?: ProgressReport): Promise<RepairResult>;
}

/**
 * MemoryPar2Repairer (test seam): a file is "damaged" when its on-disk bytes
 * differ from the fixture payload; recovery data restores it. Mirrors what a
 * real PAR2 tool guarantees without shipping one.
 */
export class MemoryPar2Repairer implements Par2Repairer {
  constructor(
    private readonly fixtures: ReadonlyMap<string, Buffer>, // abs path -> original bytes
  ) {}

  async repair(dir: string, targetFiles: readonly string[]): Promise<RepairResult> {
    const { readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const recovered: string[] = [];
    let missing = 0;
    for (const f of targetFiles) {
      const abs = join(dir, f);
      const original = this.fixtures.get(abs);
      if (!original) {
        missing += 1;
        continue;
      }
      let current: Buffer;
      try {
        current = readFileSync(abs);
      } catch {
        current = Buffer.alloc(0);
      }
      if (!current.equals(original)) {
        if (current.length === 0) missing += 1;
        writeFileSync(abs, original); // recovery data applied
        recovered.push(f);
      }
    }
    return {
      repaired: recovered.length > 0,
      missingBlocks: missing,
      recoveredFiles: recovered,
      detail: recovered.length > 0 ? `recovered ${recovered.length} file(s)` : "all files verified intact",
    };
  }
}

// ---- Unpack seam -------------------------------------------------------------------

export interface UnpackResult {
  readonly unpacked: boolean;
  readonly files: readonly string[];
  readonly detail: string;
}

export interface Unpacker {
  unpack(archivePath: string, destDir: string, signal?: AbortSignal, progress?: ProgressReport): Promise<UnpackResult>;
}

/**
 * MemoryUnpacker (test seam): "archives" are marker files; unpacking
 * materializes the fixture payload files next to them.
 */
export class MemoryUnpacker implements Unpacker {
  constructor(
    private readonly contents: ReadonlyMap<string, Buffer>, // archive abs path -> concatenated payload
  ) {}

  async unpack(archivePath: string, destDir: string): Promise<UnpackResult> {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { basename, join } = await import("node:path");
    const payload = this.contents.get(archivePath);
    if (!payload) return { unpacked: false, files: [], detail: `no unpack data for ${archivePath}` };
    mkdirSync(destDir, { recursive: true });
    const stem = basename(archivePath).replace(/\.(rar|7z|zip)$/i, "");
    const out = join(destDir, `${stem}.bin`);
    writeFileSync(out, payload);
    return { unpacked: true, files: [out], detail: "unpacked 1 file" };
  }
}

// ---- NNTP transport seam ------------------------------------------------------------

export interface NntpArticle {
  readonly messageId: string;
  readonly body: string; // yEnc text body
}

export interface NntpTransport {
  /** Connect and authenticate; called once per pooled connection. */
  connect(): Promise<void>;
  /** Fetch one article body by message-id. */
  article(messageId: string): Promise<NntpArticle>;
  /** Optional zero-copy Buffer variant avoiding latin1 string conversion. */
  articleBuffer?(messageId: string): Promise<{ messageId: string; body: Buffer }>;
  /** Optional: true when the server lists the article (223), false when it does not (430). Any other reply throws. */
  stat?(messageId: string): Promise<boolean>;
  close(): Promise<void>;
}

export interface NntpServerConfig {
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly username?: string;
  readonly password?: string; // secret; transport-internal only, never logged
  readonly priority: number; // lower fills first
  readonly maxConnections: number;
}

/**
 * MemoryNntpTransport (test seam): serves articles from an in-memory pool.
 * `fillServer` is a lower-priority backup; the pool tries servers in priority
 * order and falls back when a higher-priority server misses a segment.
 */
export class MemoryNntpTransport implements NntpTransport {
  readonly servedFrom = new Map<string, string>(); // messageId -> server name

  constructor(
    private readonly server: NntpServerConfig,
    private readonly articles: ReadonlyMap<string, string>, // messageId -> body
  ) {}

  async connect(): Promise<void> {
    if (!this.server.host) throw new Error("no host configured");
  }

  async article(messageId: string): Promise<NntpArticle> {
    const body = this.articles.get(messageId);
    if (body === undefined) {
      const err = new Error(`ARTICLE 430 ${messageId}: not found on ${this.server.name}`) as Error & { code?: string };
      err.code = "ARTICLE_MISSING";
      throw err;
    }
    this.servedFrom.set(messageId, this.server.name);
    return { messageId, body };
  }

  async close(): Promise<void> {
    /* pooled connection teardown */
  }
}

// ---- Engine --------------------------------------------------------------------------

export interface EngineNzbSource {
  readonly sourceKind: "nzb-path";
  readonly sourcePath: string;
  readonly downloadPath: string;
  readonly resume?: EngineResumeState;
}

export interface EngineResumeState {
  readonly paused?: boolean;
  readonly needsRepair?: boolean;
  /** Post-processing waits for free space. The worker checks space before it tries again. */
  readonly spaceWait?: SpaceWait;
  readonly cursor: number;
  readonly receivedBytes: number;
  readonly segmentsDone: number;
  /** Articles that no server delivered intact. Older checkpoints lack it. */
  readonly segmentsMissing?: number;
  readonly warnings: readonly string[];
  readonly files: readonly {
    readonly fileName: string;
    readonly bytesWritten: number;
    readonly declaredCrc: string | null;
  }[];
}

export interface EngineJob {
  readonly id: string;
  readonly name: string;
  readonly state: "queued" | "downloading" | "paused" | "completed" | "failed";
  readonly totalBytes: number;
  readonly receivedBytes: number;
  readonly segmentsDone: number;
  readonly segmentsTotal: number;
  /** Checked articles that no server delivered intact; PAR2 may still repair them. */
  readonly segmentsMissing: number;
  readonly warnings: readonly string[];
  readonly failureReason?: string;
  readonly repair?: RepairResult;
  readonly unpack?: UnpackResult;
  readonly outputFiles: readonly string[];
  /** Set while post-processing waits for free space. The state is then "queued" or "paused". */
  readonly spaceWait?: SpaceWait;
  /** Set while verification, repair or extraction runs for this job. */
  readonly activity?: EngineActivity;
  /** Result of the availability sample before the transfer. Memory only. */
  readonly availability?: DownloadAvailability;
}

export interface NntpEngine {
  add(src: EngineNzbSource, signal?: AbortSignal): Promise<{ id: string; totalBytes: number; segmentsTotal: number }>;
  get(id: string): EngineJob | undefined;
  advance(id: string): Promise<void>;
  pause(id: string): void;
  resume(id: string): void;
  repair(id: string): Promise<RepairResult>;
  unpack(id: string): Promise<UnpackResult>;
  remove(id: string, opts: { keepFiles: boolean; verifiedOutputs?: readonly string[] }): Promise<void>;
  snapshot(id: string): EngineResumeState;
  /**
   * Put new servers into the running engine. `next` is the full pool in
   * priority order and keeps every current transport. Jobs, checkpoints and
   * running repairs stay. A pass that already started keeps its pool.
   */
  addServers?(next: readonly NntpPoolEntry[]): void;
  /** Running passes ask for no more articles, so the next passes start with the current settings. */
  endPasses?(): void;
  close(): Promise<void>;
}

export interface NntpPoolEntry {
  readonly server: NntpServerConfig;
  readonly transport: NntpTransport;
}

interface EngineState {
  needsRepair: boolean;
  spaceWait?: SpaceWait;
  activity?: EngineActivity;
  availability?: DownloadAvailability;
  sampleDone?: boolean;
  /** Servers that failed for this job. It uses the other servers until the time passes. */
  skipped?: Map<NntpTransport, { until: number; error: unknown }>;
  id: string;
  name: string;
  downloadPath: string;
  sourcePath: string;
  state: "queued" | "downloading" | "paused" | "completed" | "failed";
  totalBytes: number;
  receivedBytes: number;
  segmentsDone: number;
  segmentsTotal: number;
  segmentsMissing: number;
  warnings: string[];
  failureReason?: string;
  repair?: RepairResult;
  unpack?: UnpackResult;
  outputFiles: string[];
  files: Array<{
    entry: NzbFileEntry;
    bytesWritten: number;
    declaredCrc: string | null;
    /** CRC of all bytes, kept while this process writes the file. Without it, the check at the end reads the file. */
    writtenCrc?: number;
    needsTruncate?: boolean;
  }>;
  /** Precomputed file-major flattened segment order. */
  flat: Array<{ fileIdx: number; segIdx: number }>;
  hasVideo: boolean;
  hasArchive: boolean;
  hasPar2: boolean;
  cursor: number; // next segment index across the flattened list
}

export interface NntpEngineDeps {
  /** Let the plugin acquire a processing slot before starting repair or extraction. */
  canFinalize?(): boolean;
  /** Test seam: the time in which one pass asks for articles. With 0, a pass asks for one article on each connection. */
  passMs?: number;
  /** Servers in priority order (index 0 fills first). */
  servers: readonly NntpServerConfig[];
  transports: readonly NntpTransport[];
  repairer: Par2Repairer;
  unpacker: Unpacker;
  log?(level: "debug" | "info" | "warn" | "error", message: string): void;
  /** Epoch ms clock for activity times (tests). */
  now?(): number;
}

function containedPath(root: string, name: string): string {
  const resolvedRoot = resolve(root);
  const candidate = resolve(resolvedRoot, name);
  if (candidate === resolvedRoot || !candidate.startsWith(`${resolvedRoot}${sep}`)) {
    throw new Error("nzb output path escapes the job root");
  }
  return candidate;
}

function assertSafeExistingFile(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("nzb output target is not a regular file");
}

function assertSafeJobRoot(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("job download path is not a regular directory");
}

function openContainedAppend(path: string): number {
  assertSafeExistingFile(path);
  const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0);
  // Media, not a secret: the umask of the process decides who can read it.
  const fd = openSync(path, flags, 0o666);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("nzb output target is not a regular file");
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
}

async function crc32File(path: string, signal: AbortSignal, onBytes?: (bytes: number) => void): Promise<string> {
  assertSafeExistingFile(path);
  let crc = 0;
  const stream = createReadStream(path, {
    fd: openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)),
    highWaterMark: 1024 * 1024,
    signal,
  });
  for await (const chunk of stream) {
    crc = updateCrc32(chunk as Buffer, crc);
    onBytes?.((chunk as Buffer).length);
  }
  return crcText(crc);
}

function firstArchiveVolume(name: string): boolean {
  return /(?:\.rar|\.7z|\.zip|\.7z\.001|\.zip\.001)$/i.test(name) && (!/\.part\d+\.rar$/i.test(name) || /\.part0*1\.rar$/i.test(name));
}

/** With media in the release, these files are not necessary: their loss never fails the job. */
const OPTIONAL_FILE = /\.(?:nfo|sfv|srr|txt|jpe?g|png|par2)$/i;
/** Articles that the availability sample asks for. A release with no more than this many skips the sample. */
const AVAILABILITY_SAMPLE = 64;
/** The transfer starts after this time, also when the sample is not complete. */
const AVAILABILITY_TIMEOUT_MS = 10_000;

/** Upper bound for one job's simultaneous segment fetches (matches the server connection limit). */
const MAX_SEGMENT_CONCURRENCY = 32;
/** Upper bound for the declared bytes of articles that are not written yet, so wide pools cannot hold unbounded article memory. */
const MAX_AHEAD_BYTES = 64 * 1024 * 1024;
/** A pass asks for new articles for this time. Then it ends, and the caller saves the progress and checks the queue and the VPN. */
const PASS_MS = 2_000;
/** An article that needs this many times the usual time, while a connection has nothing to do, is asked for a second time. */
const SLOW_FACTOR = 3;
const SLOW_CHECK_MS = 100;

/** A job uses its other servers for this time after one could not be reached. */
const SERVER_SKIP_MS = 60_000;
/** Failures of the server itself, not of one article. */
const CONNECTION_FAILURE = new Set(["NNTP_CLOSED", "NNTP_CONNECT_TIMEOUT", "NNTP_RESPONSE_TIMEOUT", "NNTP_CERTIFICATE", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED"]);

type SegmentFetch =
  | { kind: "body"; decoded: ReturnType<typeof decodeYenc>; missedOn: number[]; damagedOn: number[]; serverError?: { server: number; error: unknown } }
  | { kind: "invalid" | "crc"; missedOn: number[] }
  | { kind: "missing"; missedOn: number[] }
  | { kind: "error"; server: number; error: unknown; missedOn: number[] }
  | { kind: "aborted"; missedOn: number[] };

/**
 * MemoryNntpEngine: drives NZB jobs segment-by-segment through the pooled
 * transports with priority fill-server behavior, yEnc decode + CRC check,
 * PAR2 repair and unpacking. All state is in-memory; the plugin layer owns
 * durable persistence.
 */
export class MemoryNntpEngine implements NntpEngine {
  readonly #jobs = new Map<string, EngineState>();
  readonly #active = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  /** Segment fetches in flight across all jobs of this engine. */
  #fetching = 0;
  readonly #fetchWaiters: Array<() => void> = [];
  #seq = 0;
  readonly #deps: NntpEngineDeps;
  /** Replaced to end the running passes. */
  #passes = {};
  /** Servers in priority order. Replaced as a whole, so a pass can keep the pool it started with. */
  #pool: readonly NntpPoolEntry[];

  constructor(deps: NntpEngineDeps) {
    this.#deps = deps;
    this.#pool = deps.servers.map((server, index) => ({ server, transport: deps.transports[index]! }));
  }

  addServers(next: readonly NntpPoolEntry[]): void {
    const kept = new Set(next.map(entry => entry.transport));
    if (this.#pool.some(entry => !kept.has(entry.transport))) {
      throw new Error("addServers can only add servers; every current server must stay");
    }
    this.#pool = [...next];
    this.endPasses();
  }

  endPasses(): void { this.#passes = {}; }

  async add(src: EngineNzbSource, signal?: AbortSignal): Promise<{ id: string; totalBytes: number; segmentsTotal: number }> {
    signal?.throwIfAborted();
    if (!isAbsolute(src.sourcePath)) throw new Error("NZB source path must be absolute");
    if (!isAbsolute(src.downloadPath)) throw new Error("job download path must be absolute");
    const xml = await readFile(src.sourcePath, { encoding: "utf8", ...(signal ? { signal } : {}) });
    signal?.throwIfAborted();
    const parsed = parseNzb(xml);
    let rootStat: Stats | null = null;
    try {
      rootStat = await lstat(src.downloadPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    signal?.throwIfAborted();
    if (!rootStat) {
      await mkdir(src.downloadPath, { recursive: true, mode: 0o700 });
      signal?.throwIfAborted();
      rootStat = await lstat(src.downloadPath);
      signal?.throwIfAborted();
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error("job download path is not a regular directory");
    }

    const resume = src.resume;
    if (resume && (resume.cursor !== resume.segmentsDone || resume.cursor < 0)) {
      throw new Error("stored NNTP segment cursor is invalid");
    }
    if (resume && resume.files.length !== parsed.files.length) {
      throw new Error("stored NNTP file checkpoint does not match the NZB");
    }

    const files: EngineState["files"] = [];
    for (let index = 0; index < parsed.files.length; index++) {
      signal?.throwIfAborted();
      const entry = parsed.files[index]!;
      const saved = resume?.files[index];
      if (saved && saved.fileName !== entry.fileName) {
        throw new Error("stored NNTP file checkpoint does not match the NZB");
      }
      const bytesWritten = saved?.bytesWritten ?? 0;
      if (!Number.isSafeInteger(bytesWritten) || bytesWritten < 0) {
        throw new Error("stored NNTP byte checkpoint is invalid");
      }
      const target = containedPath(src.downloadPath, entry.fileName);
      let stat: Stats | null = null;
      try {
        stat = await lstat(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      signal?.throwIfAborted();
      let needsTruncate = false;
      if (stat) {
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error("nzb output target is not a regular file");
        }
        if (!resume) throw new Error(`job output already exists: ${entry.fileName}`);
        if (stat.size < bytesWritten) throw new Error(`stored NNTP byte checkpoint exceeds ${entry.fileName}`);
        // Defer truncation until the job actually advances so recovery stays read-only
        // on existing files and a cancelled restore can never modify kept files.
        if (stat.size > bytesWritten) needsTruncate = true;
      } else if (bytesWritten > 0) {
        throw new Error(`stored NNTP output is missing: ${entry.fileName}`);
      }
      files.push({
        entry,
        bytesWritten,
        declaredCrc: saved?.declaredCrc ?? null,
        ...(stat ? {} : { writtenCrc: 0 }),
        ...(needsTruncate ? { needsTruncate: true } : {}),
      });
    }
    signal?.throwIfAborted();
    const flat: Array<{ fileIdx: number; segIdx: number }> = [];
    for (let fi = 0; fi < files.length; fi++) {
      const segs = files[fi]!.entry.segments;
      for (let si = 0; si < segs.length; si++) flat.push({ fileIdx: fi, segIdx: si });
    }
    const hasVideo = files.some(f => isVideoFile(f.entry.fileName));
    const hasArchive = files.some(f => firstArchiveVolume(f.entry.fileName));
    const hasPar2 = files.some(f => /\.par2$/i.test(f.entry.fileName));
    const totalBytes = files.reduce((a, f) => a + f.entry.segments.reduce((b, s) => b + s.bytes, 0), 0);
    const segmentsTotal = flat.length;
    const cursor = resume?.cursor ?? 0;
    if (!Number.isSafeInteger(cursor) || cursor > segmentsTotal) {
      throw new Error("stored NNTP segment cursor is invalid");
    }
    const receivedBytes = resume?.receivedBytes ?? 0;
    if (
      !Number.isSafeInteger(receivedBytes) ||
      receivedBytes < 0 ||
      receivedBytes !== files.reduce((sum, file) => sum + file.bytesWritten, 0)
    ) {
      throw new Error("stored NNTP received byte checkpoint is invalid");
    }
    this.#seq += 1;
    const id = `un-${String(this.#seq).padStart(4, "0")}`;
    this.#jobs.set(id, {
      needsRepair: resume?.needsRepair ?? false,
      ...(validSpaceWait(resume?.spaceWait) ? { spaceWait: validSpaceWait(resume?.spaceWait)! } : {}),
      id,
      name: parsed.name,
      downloadPath: src.downloadPath,
      sourcePath: src.sourcePath,
      state: src.resume?.paused === true ? "paused" : "queued",
      totalBytes,
      receivedBytes,
      segmentsDone: resume?.segmentsDone ?? 0,
      segmentsTotal,
      segmentsMissing: restoredMissing(resume),
      warnings: [...(resume?.warnings ?? [])],
      outputFiles: files.filter((file) => file.bytesWritten > 0).map((file) => file.entry.fileName),
      files,
      flat,
      hasVideo,
      hasArchive,
      hasPar2,
      cursor,
    });
    return { id, totalBytes, segmentsTotal };
  }

  get(id: string): EngineJob | undefined {
    const j = this.#jobs.get(id);
    if (!j) return undefined;
    return {
      id: j.id,
      name: j.name,
      state: j.state,
      totalBytes: j.totalBytes,
      receivedBytes: j.receivedBytes,
      segmentsDone: j.segmentsDone,
      segmentsTotal: j.segmentsTotal,
      segmentsMissing: j.segmentsMissing,
      warnings: [...j.warnings],
      ...(j.failureReason !== undefined ? { failureReason: j.failureReason } : {}),
      ...(j.repair !== undefined ? { repair: j.repair } : {}),
      ...(j.unpack !== undefined ? { unpack: j.unpack } : {}),
      outputFiles: [...j.outputFiles],
      ...(j.spaceWait ? { spaceWait: j.spaceWait } : {}),
      ...(j.activity ? { activity: j.activity } : {}),
      ...(j.availability ? { availability: j.availability } : {}),
    };
  }

  /**
   * Advance one bounded batch of segments across the whole job. Fill-server
   * behavior: try transports in server priority order; a missing segment on a
   * higher-priority server falls through to the next (recorded as a warning).
   */
  async advance(id: string): Promise<void> {
    const active = this.#active.get(id);
    if (active) return active.promise;
    return this.#operate(id, signal => this.#advance(id, signal));
  }

  #operate<T>(id: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#active.has(id)) throw new Error("A download operation is already running.");
    const controller = new AbortController();
    const promise = operation(controller.signal).finally(() => this.#active.delete(id));
    this.#active.set(id, { controller, promise: promise.then(() => undefined, () => undefined) });
    return promise;
  }

  /**
   * Segments fetched at once for one job. Every segment tries the
   * highest-priority server first, so its configured connection count is the
   * useful width. Each transport pool still enforces its own server's cap.
   */
  #segmentConcurrency(): number {
    const connections = this.#pool[0]?.server.maxConnections ?? 1;
    return Number.isInteger(connections) ? Math.min(MAX_SEGMENT_CONCURRENCY, Math.max(1, connections)) : 1;
  }

  /**
   * Jobs advance at the same time, so one job's width is not a limit
   * on the connections in use. Every fetch takes one of the primary server's
   * connection permits, shared by all jobs, in FIFO order. A waiting fetch has
   * no timeout; only cancellation of its job releases it.
   */
  #acquireFetch(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.#fetching < this.#segmentConcurrency()) {
      this.#fetching += 1;
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      const grant = () => {
        signal.removeEventListener("abort", cancel);
        resolve(true);
      };
      const cancel = () => {
        const index = this.#fetchWaiters.indexOf(grant);
        if (index >= 0) this.#fetchWaiters.splice(index, 1);
        resolve(false);
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.#fetchWaiters.push(grant);
    });
  }

  #releaseFetch(): void {
    const next = this.#fetchWaiters.shift();
    if (next) next();
    else this.#fetching = Math.max(0, this.#fetching - 1);
  }

  async #limitedFetch(j: EngineState, pool: readonly NntpPoolEntry[], messageId: string, single: boolean, signal: AbortSignal, answered = () => false): Promise<SegmentFetch> {
    if (!(await this.#acquireFetch(signal))) return { kind: "aborted", missedOn: [] };
    try {
      return await this.#fetchSegment(j, pool, messageId, single, () => signal.aborted || answered());
    } finally {
      this.#releaseFetch();
    }
  }

  /**
   * Do not ask a server again for each article after it failed: 60 seconds after a connection failure,
   * and the rest of the job after a refused login, because a provider can lock an account.
   */
  #skipServer(j: EngineState, transport: NntpTransport, error: unknown): void {
    const { code = "", message = "" } = error as { code?: string; message?: string };
    const refused = code === "NNTP_AUTH_FAILED" && !message.includes("connection limit reached");
    if (!refused && code !== "NNTP_AUTH_FAILED" && !CONNECTION_FAILURE.has(code)) return;
    (j.skipped ??= new Map()).set(transport, { until: refused ? Infinity : this.#now() + SERVER_SKIP_MS, error });
  }

  #now(): number { return this.#deps.now?.() ?? Date.now(); }

  /** Try every server in priority order. Never rejects; the caller applies the result in segment order. */
  async #fetchSegment(j: EngineState, pool: readonly NntpPoolEntry[], messageId: string, single: boolean, stopped: () => boolean): Promise<SegmentFetch> {
    const missedOn: number[] = [];
    const damagedOn: number[] = [];
    let failure: "invalid" | "crc" | "missing" = "missing";
    const errors = new Map<number, unknown>();
    const firstError = () => errors.size ? { server: Math.min(...errors.keys()), error: errors.get(Math.min(...errors.keys())) } : undefined;
    const order = pool.map((_, t) => t), waiting: number[] = [];
    let lastTry = false;
    for (let next = 0; ; next++) {
      if (next === order.length) {
        // Without the article the job fails, so ask a waiting server once more. PAR2 can fill a gap of the main server.
        const canRepair = this.#deps.repairer.available && j.hasPar2;
        if (lastTry || damagedOn.length || (canRepair && missedOn.includes(0))) break;
        lastTry = true;
        order.push(...waiting);
        if (next === order.length) break;
      }
      const t = order[next]!, transport = pool[t]!.transport;
      if (stopped()) return { kind: "aborted", missedOn };
      const skip = pool.length > 1 && !lastTry ? j.skipped?.get(transport) : undefined;
      if (skip && this.#now() < skip.until) {
        errors.set(t, skip.error);
        if (skip.until !== Infinity) waiting.push(t);
        continue;
      }
      // Only one article tests the server again. The others continue on the next server.
      if (skip) skip.until = this.#now() + SERVER_SKIP_MS;
      try {
        const body = transport.articleBuffer
          ? (await transport.articleBuffer(messageId)).body
          : (await transport.article(messageId)).body;
        j.skipped?.delete(transport);
        let decoded: ReturnType<typeof decodeYenc>;
        try { decoded = decodeYenc(body); }
        catch {
          damagedOn.push(t);
          failure = "invalid";
          continue;
        }
        // A multipart CRC covers the entire file. Only pcrc32 covers this article.
        const checksum = decoded.declaredPartCrc32 ?? (single ? decoded.declaredCrc32 : null);
        if (checksum && crc32(decoded.data) !== checksum) {
          damagedOn.push(t);
          failure = "crc";
          continue;
        }
        return { kind: "body", decoded, missedOn, damagedOn, ...(firstError() ? { serverError: firstError()! } : {}) };
      } catch (err) {
        if (stopped()) return { kind: "aborted", missedOn };
        if ((err as { code?: string }).code === "ARTICLE_MISSING") {
          j.skipped?.delete(transport);
          errors.delete(t);
          missedOn.push(t);
          continue;
        }
        // A failed server says nothing about the article. A later server can still have it.
        errors.set(t, err);
        this.#skipServer(j, transport, err);
      }
    }
    // A broken article already qualifies for PAR2, also when a fill server failed.
    const serverError = firstError();
    if (serverError && !damagedOn.length) return { kind: "error", ...serverError, missedOn };
    return { kind: failure, missedOn };
  }

  /**
   * Ask the servers whether an even sample of the necessary articles exists,
   * before the first byte. STAT does not read an article, so the result never
   * proves that the data is intact. It is advice when PAR2 can repair. Without
   * PAR2, one missing article always fails the job; the sample then finds that
   * article first, and a real ARTICLE request must confirm it.
   */
  async #sampleAvailability(j: EngineState, pool: readonly NntpPoolEntry[], signal: AbortSignal): Promise<void> {
    if (pool.some(entry => !entry.transport.stat)) return;
    const required = j.flat.filter(ref => !OPTIONAL_FILE.test(j.files[ref.fileIdx]!.entry.fileName));
    if (required.length <= AVAILABILITY_SAMPLE) return;
    const segmentOf = (ref: { fileIdx: number; segIdx: number }) => j.files[ref.fileIdx]!.entry.segments[ref.segIdx]!;
    const sample = Array.from({ length: AVAILABILITY_SAMPLE }, (_, i) =>
      required[Math.floor(i * (required.length - 1) / (AVAILABILITY_SAMPLE - 1))]!);
    const missing: typeof sample = [];
    let next = 0, answered = 0, open = true;
    const worker = async (): Promise<void> => {
      while (open && !signal.aborted && next < sample.length) {
        const ref = sample[next++]!;
        if (!(await this.#acquireFetch(signal))) return;
        let asked: NntpTransport | undefined;
        try {
          let found = false;
          for (const { transport } of pool) {
            if (!open || signal.aborted) return;
            asked = transport;
            if ((found = await transport.stat!(segmentOf(ref).messageId))) break;
          }
          if (!open) return;
          answered++;
          if (!found) missing.push(ref);
        } catch (error) {
          if (asked && (error as { code?: string }).code === "NNTP_AUTH_FAILED") this.#skipServer(j, asked, error);
          // No STAT support or a connection fault: unknown, not missing. The transfer reports real faults.
          open = false;
        } finally {
          this.#releaseFetch();
        }
      }
    };
    let timer: NodeJS.Timeout | undefined;
    let cancel: () => void = () => undefined;
    // A STAT in flight at the time limit keeps its connection permit until the server answers.
    await Promise.race([
      Promise.all(Array.from({ length: this.#segmentConcurrency() }, worker)),
      new Promise<void>(done => { timer = setTimeout(done, AVAILABILITY_TIMEOUT_MS); }),
      new Promise<void>(done => { cancel = done; signal.addEventListener("abort", cancel, { once: true }); }),
    ]);
    open = false;
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    if (signal.aborted || answered === 0) return;
    this.#deps.log?.("info", `engine job ${j.id}: availability sample: ${missing.length} of ${answered} articles not listed by any server`);
    if (missing.length > 0 && !(this.#deps.repairer.available && j.hasPar2)) {
      const ref = missing[0]!;
      const segments = j.files[ref.fileIdx]!.entry.segments;
      const result = await this.#limitedFetch(j, pool, segmentOf(ref).messageId, segments.length === 1, signal);
      if (result.kind === "missing" && !signal.aborted) {
        j.state = "failed";
        j.failureReason = `segment ${segmentOf(ref).messageId} unavailable on all configured servers`;
      }
      // A served article proves that STAT is not reliable here, so its counts are not shown.
      return;
    }
    j.availability = { sampled: answered, missing: missing.length };
  }

  async #flushPendingTruncates(j: EngineState, signal: AbortSignal): Promise<void> {
    for (const file of j.files) {
      if (!file.needsTruncate) continue;
      if (signal.aborted) return;
      assertSafeJobRoot(j.downloadPath);
      const target = containedPath(j.downloadPath, file.entry.fileName);
      assertSafeExistingFile(target);
      await truncate(target, file.bytesWritten);
      file.needsTruncate = false;
    }
  }

  /**
   * Fetch up to the primary server's connection count of segments at once, for
   * a limited time, and append the validated bytes strictly in cursor order. A
   * failure or cancellation stops the pass after the last in-order segment, so the
   * checkpoint never records a segment whose predecessors are not on disk.
   */
  async #advance(id: string, signal: AbortSignal): Promise<void> {
    const j = this.#jobs.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    if (j.state === "paused" || j.state === "completed" || j.state === "failed") return;
    await this.#flushPendingTruncates(j, signal);
    if (signal.aborted) return;
    if (j.segmentsDone >= j.segmentsTotal) {
      await this.#finalize(id, signal);
      return;
    }
    j.state = "downloading";

    const flat = j.flat;
    const next = flat[j.cursor];
    if (!next) {
      await this.#finalize(id, signal);
      return;
    }
    const hasVideo = j.hasVideo;
    const skipsRecovery = (fileIdx: number) =>
      hasVideo && !this.#deps.repairer.available && /\.par2$/i.test(j.files[fileIdx]!.entry.fileName);
    if (skipsRecovery(next.fileIdx)) {
      this.#skipOptionalFile(j, j.files[next.fileIdx]!, next.segIdx, "Recovery file is not needed for an intact video");
      return;
    }

    // One pool for the whole pass: server indexes in the results stay valid
    // when a server is added during the pass. The next pass uses the new pool.
    const pool = this.#pool;
    if (pool.length === 0) {
      j.state = "failed";
      j.failureReason = "no NNTP servers are configured";
      return;
    }

    if (j.cursor === 0 && !j.sampleDone) {
      j.sampleDone = true;
      await this.#sampleAvailability(j, pool, signal);
      // pause() and removal abort the signal while the sample waits.
      if (signal.aborted || (j.state as EngineState["state"]) === "failed") return;
    }

    // Each free connection gets the next article at once, so a slow article holds up only the
    // write order and not the other connections.
    const width = this.#segmentConcurrency();
    interface Article { index: number; bytes: number; since: number; asked: number; open: number; answer: Promise<SegmentFetch>; resolve(result: SegmentFetch): void }
    const running = new Set<Promise<void>>();
    const ahead: Article[] = [];
    const unanswered = new Set<Promise<SegmentFetch>>();
    const passes = this.#passes;
    let aheadBytes = 0, nextIndex = j.cursor, asking = true, finished = 0, finishedMs = 0;
    const request = (article: Article): void => {
      const ref = flat[article.index]!, segments = j.files[ref.fileIdx]!.entry.segments, since = performance.now();
      article.asked += 1;
      article.open += 1;
      const fetch = this.#limitedFetch(j, pool, segments[ref.segIdx]!.messageId, segments.length === 1, signal, () => !unanswered.has(article.answer)).then(result => {
        running.delete(fetch);
        if (result.kind === "body") {
          finished += 1;
          finishedMs += performance.now() - since;
        }
        article.open -= 1;
        // Of two requests for one article, the first one that brings it counts.
        if (result.kind === "body" || article.open === 0) {
          unanswered.delete(article.answer);
          article.resolve(result);
          // A failed server: do not ask it again before the job handled the error.
          if (result.kind === "error") asking = false;
        }
        ask();
      });
      running.add(fetch);
    };
    const ask = (): void => {
      while (asking && passes === this.#passes && !signal.aborted && nextIndex < flat.length && running.size < width) {
        const ref = flat[nextIndex]!;
        const { bytes } = j.files[ref.fileIdx]!.entry.segments[ref.segIdx]!;
        if (skipsRecovery(ref.fileIdx)) { asking = false; return; }
        if (ahead.length > 0 && aheadBytes + bytes > MAX_AHEAD_BYTES) return;
        let resolve!: Article["resolve"];
        const answer = new Promise<SegmentFetch>(done => { resolve = done; });
        const article: Article = { index: nextIndex++, bytes, since: performance.now(), asked: 0, open: 0, answer, resolve };
        ahead.push(article);
        unanswered.add(answer);
        aheadBytes += bytes;
        request(article);
      }
    };
    ask();
    const passMs = this.#deps.passMs ?? PASS_MS;
    const passTimer = setTimeout(() => { asking = false; }, passMs);
    if (passMs === 0) asking = false;
    // The first article in the order holds up all others. When a connection is free for a while, it asks for this article too.
    const slowTimer = setInterval(() => {
      const first = ahead[0];
      if (first && unanswered.has(first.answer) && first.asked === 1 && running.size < width && !signal.aborted
        && finished > 0 && performance.now() - first.since > SLOW_FACTOR * finishedMs / finished) request(first);
    }, SLOW_CHECK_MS);
    let output: { fileIdx: number; fd: number } | undefined;
    const closeOutput = (): void => {
      const open = output;
      output = undefined;
      if (open) closeSync(open.fd);
    };
    const writeSegment = (fileIdx: number, fileName: string, data: Buffer) => {
      // The write order ends one file before the next one starts.
      if (output?.fileIdx !== fileIdx) {
        closeOutput();
        assertSafeJobRoot(j.downloadPath);
        output = { fileIdx, fd: openContainedAppend(containedPath(j.downloadPath, fileName)) };
      }
      writeAllSync(output!.fd, data);
    };
    // The saved state is as old as the start of the pass. It names the bytes of these files, so they stay until the end.
    const leftOut: string[] = [];
    let closeError: unknown;
    let failed = false;
    try {
      while (ahead.length > 0) {
        const { index, bytes, answer } = ahead[0]!;
        const result = await answer;
        if (signal.aborted || result.kind === "aborted") return;
        // The articles before the cursor belong to an optional file that was left out.
        if (index >= j.cursor && !this.#applySegment(j, flat[index]!, result, pool, writeSegment, path => leftOut.push(path))
          && (j.state as EngineState["state"]) === "failed") return;
        ahead.shift();
        aheadBytes -= bytes;
        nextIndex = Math.max(nextIndex, j.cursor);
        ask();
      }
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      try {
        closeOutput();
        if (leftOut.length) assertSafeJobRoot(j.downloadPath);
        for (const path of leftOut) rmSync(path, { force: true });
      } catch (err) {
        if (!failed) closeError = err;
      }
      // Keep the connection use bounded: never leave fetches running after this pass. Only the slower one of
      // two requests can still run. It keeps its connection permit, and nobody uses its answer or its failure.
      asking = false;
      clearTimeout(passTimer);
      clearInterval(slowTimer);
      await Promise.all(unanswered);
      // After a write error only the file itself shows what is on the disk.
      if (failed || closeError !== undefined) for (const file of j.files) delete file.writtenCrc;
      if (closeError !== undefined) throw closeError;
    }
    if (!signal.aborted && j.segmentsDone >= j.segmentsTotal && this.#deps.canFinalize?.() !== false) await this.#finalize(id, signal);
  }

  /** Apply one fetched segment at the cursor. Returns false when the pass must stop. */
  #applySegment(
    j: EngineState,
    ref: { fileIdx: number; segIdx: number },
    result: Exclude<SegmentFetch, { kind: "aborted" }>,
    pool: readonly NntpPoolEntry[],
    writeSegment: (fileIdx: number, fileName: string, data: Buffer) => void,
    leaveOut: (path: string) => void,
  ): boolean {
    const file = j.files[ref.fileIdx]!;
    const seg = file.entry.segments[ref.segIdx]!;
    for (const t of result.missedOn) {
      const msg = `segment ${seg.number} of "${file.entry.fileName}" missing on server ${pool[t]?.server.name ?? t}; falling back`;
      if (!j.warnings.includes(msg)) j.warnings.push(msg);
      this.#deps.log?.("warn", msg);
    }
    const canRepair = this.#deps.repairer.available && j.hasPar2;
    // When the main server does not have the article and only a fill server failed, PAR2 can still
    // repair the gap. Any other server failure stops the job: the article is not proven missing.
    if (result.kind === "error" && !(canRepair && result.missedOn.includes(0))) {
      j.state = "failed";
      j.failureReason = `NNTP server ${pool[result.server]?.server.name ?? result.server} failed: ${String((result.error as Error).message ?? result.error)}`;
      return false;
    }
    const serverError = result.kind === "error" ? result : result.kind === "body" ? result.serverError : undefined;
    if (serverError) {
      const warning = `News server ${pool[serverError.server]?.server.name ?? serverError.server} failed: ${String((serverError.error as Error).message ?? serverError.error)}`;
      if (!j.warnings.includes(warning)) j.warnings.push(warning);
    }
    const hasPayload = j.hasVideo || j.hasArchive;
    if (result.kind !== "body" && this.#deps.repairer.available && /\.par2$/i.test(file.entry.fileName)) {
      // Keep the PAR2 packets before and after the gap. The repairer checks the
      // MD5 of every packet, so a gap never reaches par2cmdline. A recovery
      // file is not a repair target, so its gap alone does not require repair.
      const warning = `Some recovery data is unavailable; PAR2 will use the intact packets: ${file.entry.fileName}`;
      if (!j.warnings.includes(warning)) j.warnings.push(warning);
      j.segmentsMissing++;
      j.cursor++;
      j.segmentsDone++;
      return true;
    }
    if (result.kind === "missing" || result.kind === "error") {
      if (hasPayload && OPTIONAL_FILE.test(file.entry.fileName)) {
        this.#skipOptionalFile(j, file, ref.segIdx, "Optional file is unavailable on all configured servers", leaveOut);
        return false;
      }
      if (canRepair) {
        j.needsRepair = true;
        j.warnings.push(`Missing segment ${seg.number}; PAR2 repair will run after download.`);
        j.segmentsMissing++;
        j.cursor++;
        j.segmentsDone++;
        return true;
      }
      j.state = "failed";
      j.failureReason = `segment ${seg.messageId} unavailable on all configured servers`;
      return false;
    }
    if (result.kind !== "body") {
      if (hasPayload && OPTIONAL_FILE.test(file.entry.fileName)) {
        this.#skipOptionalFile(j, file, ref.segIdx, "Optional file is damaged", leaveOut);
        return false;
      }
      if (canRepair) {
        j.needsRepair = true;
        j.segmentsMissing++;
        j.cursor++;
        j.segmentsDone++;
        return true;
      }
      j.state = "failed";
      j.failureReason = result.kind === "crc"
        ? `segment ${seg.number} of ${file.entry.fileName} failed its yEnc CRC check`
        : "A download article is not valid yEnc data.";
      return false;
    }
    for (const t of result.damagedOn) {
      const warning = `A fill server replaced damaged data from ${pool[t]?.server.name ?? t}.`;
      if (!j.warnings.includes(warning)) j.warnings.push(warning);
    }
    const { data, declaredCrc32 } = result.decoded;
    if (declaredCrc32 && file.declaredCrc === null) file.declaredCrc = declaredCrc32;
    writeSegment(ref.fileIdx, file.entry.fileName, data);
    if (file.writtenCrc !== undefined) file.writtenCrc = updateCrc32(data, file.writtenCrc);
    file.bytesWritten += data.length;
    if (!j.outputFiles.includes(file.entry.fileName)) j.outputFiles.push(file.entry.fileName);
    j.receivedBytes += data.length;
    j.segmentsDone += 1;
    j.cursor += 1;
    return true;
  }

  #skipOptionalFile(j: EngineState, file: EngineState["files"][number], segmentIndex: number, reason: string, remove: (path: string) => void = rmSync): void {
    const path = containedPath(j.downloadPath, file.entry.fileName);
    assertSafeJobRoot(j.downloadPath);
    assertSafeExistingFile(path);
    if (file.bytesWritten > 0) remove(path);
    j.receivedBytes -= file.bytesWritten;
    file.bytesWritten = 0;
    file.declaredCrc = null;
    j.outputFiles = j.outputFiles.filter(name => name !== file.entry.fileName);
    const remaining = file.entry.segments.length - segmentIndex;
    j.cursor += remaining;
    j.segmentsDone += remaining;
    j.warnings.push(`${reason}: ${file.entry.fileName}`);
  }

  /** Verify, repair when required, then extract before publishing completion. */
  async #finalize(id: string, signal: AbortSignal): Promise<void> {
    const j = this.#jobs.get(id);
    if (!j) return;
    j.spaceWait = undefined;
    const now = () => this.#deps.now?.() ?? Date.now();
    const begin = (phase: EngineActivity["phase"], step?: StageProgress["step"]) => {
      j.activity = { phase, ...(step ? { step } : {}), startedAt: now() };
    };
    // A report changes the step and the percent, never the phase start.
    const report: ProgressReport = progress => {
      if (!j.activity) return;
      const percent = progress.percent !== undefined && Number.isFinite(progress.percent)
        ? Math.max(0, Math.min(100, progress.percent)) : undefined;
      j.activity = {
        phase: j.activity.phase,
        startedAt: j.activity.startedAt,
        ...(progress.step ? { step: progress.step } : {}),
        ...(percent !== undefined ? { percent } : {}),
      };
    };
    /** CRC of every checked file, with progress over the bytes that it must read. */
    const checksums = async (step: NonNullable<StageProgress["step"]>, skipMissing: boolean, onMismatch: () => void) => {
      const checked = j.files.filter(f => f.declaredCrc && !/\.par2$/i.test(f.entry.fileName));
      const paths = checked.map(f => containedPath(j.downloadPath, f.entry.fileName));
      const sizes = paths.map(path => existsSync(path) ? lstatSync(path).size : 0);
      const written = checked.map((f, index) => sizes[index] === f.bytesWritten ? f.writtenCrc : undefined);
      const total = sizes.reduce((sum, size, index) => sum + (written[index] === undefined ? size : 0), 0);
      let done = 0;
      report({ step, ...(total > 0 ? { percent: 0 } : {}) });
      for (const [index, f] of checked.entries()) {
        const path = paths[index]!;
        assertSafeJobRoot(j.downloadPath);
        assertSafeExistingFile(path);
        if (skipMissing && !existsSync(path)) continue;
        const known = written[index];
        if (known !== undefined) {
          if (crcText(known) !== f.declaredCrc) onMismatch();
          continue;
        }
        const actualCrc = await crc32File(path, signal, bytes => {
          done += bytes;
          if (total > 0) report({ step, percent: Math.min(100, done * 100 / total) });
        });
        if (actualCrc !== f.declaredCrc) onMismatch();
      }
    };
    try {
    // A recovery file may keep a gap. The repairer validates its packets.
    begin("verifying", "checksums");
    for (const f of j.files) {
      containedPath(j.downloadPath, f.entry.fileName);
      assertSafeJobRoot(j.downloadPath);
    }
    await checksums("checksums", false, () => { j.needsRepair = true; });
    let repaired = false;
    const repair = async () => {
      begin("repairing", "preparing");
      j.repair = await this.#deps.repairer.repair(j.downloadPath, j.files.map(f => f.entry.fileName), signal, report);
      if (!j.repair.repaired) throw new Error("PAR2 could not repair the downloaded data.");
      // The repaired files are in place: record their sizes before anything can stop this pass.
      for (const f of j.files) {
        delete f.writtenCrc;
        // PAR2 verified these bytes. The yEnc CRC describes the posted bytes, which can be the wrong ones.
        if (j.repair.recoveredFiles.includes(f.entry.fileName)) f.declaredCrc = null;
        const path = containedPath(j.downloadPath, f.entry.fileName);
        assertSafeExistingFile(path);
        if (existsSync(path)) {
          f.bytesWritten = lstatSync(path).size;
          if (!j.outputFiles.includes(f.entry.fileName)) j.outputFiles.push(f.entry.fileName);
        }
      }
      j.receivedBytes = j.files.reduce((sum, file) => sum + file.bytesWritten, 0);
      signal.throwIfAborted();
      await checksums("rechecking", true, () => { throw new Error("CRC mismatch after PAR2 repair."); });
      j.needsRepair = false;
      repaired = true;
    };
    if (j.needsRepair) await repair();
    const hasVideo = j.outputFiles.some(name => isVideoFile(name));
    const archives = j.outputFiles.filter(firstArchiveVolume);
    if (archives.length) begin("extracting");
    for (const archive of archives) {
      const extract = () => this.#deps.unpacker.unpack(containedPath(j.downloadPath, archive), j.downloadPath, signal, report);
      const result = await extract().catch(async error => {
        // The article checks cannot see each fault: some posts have no part CRC, and an NZB can
        // omit an article. The archive check found damage, so use PAR2 once, then extract again.
        if (signal.aborted || !(error instanceof ExtractionError) || error.code !== "damaged") throw error;
        if (!repaired) {
          if (!this.#deps.repairer.available || !j.hasPar2) throw error;
          this.#deps.log?.("warn", `engine job ${j.id}: archive is damaged (${error.detail ?? "no exit code"}); PAR2 repair starts`);
          j.needsRepair = true;
          await repair();
          begin("extracting");
          try { return await extract(); }
          catch (again) {
            if (!(again instanceof ExtractionError) || again.code !== "damaged") throw again;
            error = again;
          }
        }
        // Claim a PAR2 match only for an archive that the PAR2 set covers.
        if (!j.repair?.recoveredFiles.includes(archive)) throw error;
        throw new ExtractionError("damaged-verified", "The archive matches its PAR2 data.", (error as ExtractionError).detail);
      });
      signal.throwIfAborted();
      if (!result.unpacked) throw new Error("Archive extraction did not produce files.");
      j.unpack = result;
      for (const path of result.files) {
        const name = relative(j.downloadPath, path);
        containedPath(j.downloadPath, name);
        assertSafeExistingFile(path);
        if (!j.outputFiles.includes(name)) j.outputFiles.push(name);
      }
    }
    if (!hasVideo && !archives.length && j.files.some(f => /\.par2$/i.test(f.entry.fileName))) throw new Error("Recovery files contain no playable media.");
    j.state = "completed";
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof SpaceWaitError) {
        // Keep every file and the repair flag. The worker continues when the space is free.
        j.spaceWait = { stage: error.stage, neededBytes: error.neededBytes };
        if (j.state !== "paused") j.state = "queued";
        this.#deps.log?.("info", error.message);
        return;
      }
      j.state = "failed";
      j.failureReason = String((error as Error).message ?? "Post-processing failed.");
      if (error instanceof ExtractionError) {
        this.#deps.log?.("warn", `engine job ${j.id}: extraction failed: ${error.code}${error.detail ? ` (${error.detail})` : ""}`);
      }
    } finally {
      j.activity = undefined;
    }
  }

  pause(id: string): void {
    const j = this.#jobs.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    if (j.state === "downloading" || j.state === "queued") {
      j.state = "paused";
      this.#active.get(id)?.controller.abort();
    }
  }

  resume(id: string): void {
    const j = this.#jobs.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    if (j.state === "paused") j.state = j.segmentsDone > 0 ? "downloading" : "queued";
  }

  /** Run the PAR2 repair seam over the job's output files. */
  async repair(id: string): Promise<RepairResult> {
    const j = this.#jobs.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    if (j.state !== "completed") throw new Error(`job ${id} not completed`);
    return this.#operate(id, async signal => {
    const result = await this.#deps.repairer.repair(j.downloadPath, j.outputFiles, signal);
    signal.throwIfAborted();
    j.repair = result;
    if (result.repaired && !j.warnings.includes("par2 repair ran")) j.warnings.push("par2 repair ran");
    return result;
    });
  }

  /** Unpack archives produced by the job (RAR/7z/zip markers). */
  async unpack(id: string): Promise<UnpackResult> {
    const j = this.#jobs.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    if (j.state !== "completed") throw new Error(`job ${id} not completed`);
    return this.#operate(id, async signal => {
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const archives = j.outputFiles.filter((f) => firstArchiveVolume(f) && existsSync(join(j.downloadPath, f)));
    if (archives.length === 0) {
      const r = { unpacked: false, files: [], detail: "no archives to unpack" };
      j.unpack = r;
      return r;
    }
    const results: UnpackResult[] = [];
    for (const archive of archives) results.push(await this.#deps.unpacker.unpack(join(j.downloadPath, archive), j.downloadPath, signal));
    signal.throwIfAborted();
    const merged: UnpackResult = {
      unpacked: results.some((r) => r.unpacked),
      files: results.flatMap((r) => [...r.files]),
      detail: results.map((r) => r.detail).join("; "),
    };
    for (const f of merged.files) {
      const rel = relative(j.downloadPath, f);
      containedPath(j.downloadPath, rel);
      assertSafeExistingFile(f);
      if (!j.outputFiles.includes(rel)) j.outputFiles.push(rel);
    }
    j.unpack = merged;
    return merged;
    });
  }

  async remove(id: string, opts: { keepFiles: boolean; verifiedOutputs?: readonly string[] }): Promise<void> {
    const j = this.#jobs.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    const active = this.#active.get(id);
    if (opts.verifiedOutputs) {
      // Automatic cleanup unlinks only the subset checked by the plugin.
      // Never yield or interrupt a writer between validation and unlink.
      const outputs = new Set(j.outputFiles);
      if (active || j.state !== "completed" || opts.verifiedOutputs.some(file => !outputs.has(file))) {
        throw new Error("Cannot clean up a busy or changed download.");
      }
    } else {
      active?.controller.abort();
      await active?.promise;
    }
    if (!opts.keepFiles) {
      for (const f of opts.verifiedOutputs ?? j.outputFiles) {
        assertSafeJobRoot(j.downloadPath);
        const abs = containedPath(j.downloadPath, f);
        assertSafeExistingFile(abs);
        rmSync(abs, { force: true });
      }
    }
    this.#jobs.delete(id);
  }

  snapshot(id: string): EngineResumeState {
    const j = this.#jobs.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    return {
      paused: j.state === "paused",
      needsRepair: j.needsRepair,
      ...(j.spaceWait ? { spaceWait: j.spaceWait } : {}),
      cursor: j.cursor,
      receivedBytes: j.receivedBytes,
      segmentsDone: j.segmentsDone,
      segmentsMissing: j.segmentsMissing,
      warnings: [...j.warnings],
      files: j.files.map((file) => ({
        fileName: file.entry.fileName,
        bytesWritten: file.bytesWritten,
        declaredCrc: file.declaredCrc,
      })),
    };
  }

  async close(): Promise<void> {
    for (const active of this.#active.values()) active.controller.abort();
    await Promise.allSettled(this.#pool.map(({ transport }) => transport.close()));
    await Promise.allSettled([...this.#active.values()].map(active => active.promise));
  }
}
