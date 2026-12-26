import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, rename, rm, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { ExtractionError, SpaceWaitError, type Par2Repairer, type ProgressReport, type RepairResult, type SpaceWait, type Unpacker, type UnpackResult } from "./engine.js";

const run = promisify(execFile);
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const TIMEOUT = 30 * 60 * 1000;

/** Fixed text: core recognises a stalled PAR2 repair by this prefix. It names no file. */
export const PAR2_TIMEOUT_MESSAGE = "PAR2 repair made no progress for 30 minutes and was stopped.";

/** "stored" opens RAR archives but cannot decompress them. Distribution packages often omit the RAR codec. */
type RarSupport = "full" | "stored" | "none";

/** The installed 7-Zip with the best RAR support. The first name wins a tie. */
export function archiveTool(names: string[]): { archive: string | null; rar: RarSupport } {
  const found = names.flatMap(archive => {
    const { error, stdout } = spawnSync(archive, ["i"], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5000 });
    if (error) return [];
    const rar: RarSupport = !/\sRar5?\s+rar\s/.test(stdout) ? "none" : /\s403\d\d\s+Rar\d/.test(stdout) ? "full" : "stored";
    return [{ archive, rar }];
  });
  return found.find(tool => tool.rar === "full") ?? found.find(tool => tool.rar === "stored") ?? found[0] ?? { archive: null, rar: "none" };
}

export const postprocessTools = {
  par2: spawnSync("par2", ["-V"], { stdio: "ignore", timeout: 5000 }).error ? null : "par2",
  ...archiveTool(["7zz", "7z"]),
};

async function regular(path: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Post-processing input must be a regular file.");
}

function safeName(name: string): string {
  if (!name || isAbsolute(name) || /[\\:\x00-\x1f\x7f]/.test(name) || name.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Archive or recovery data contains an unsafe filename.");
  }
  return name;
}

async function safeDirectory(root: string, directory: string): Promise<void> {
  const path = relative(root, directory);
  if (path && (path.startsWith("..") || isAbsolute(path))) throw new Error("Post-processing path escapes the download directory.");
  let current = root;
  for (const part of ["", ...path.split(sep).filter(Boolean)]) {
    if (part) current = join(current, part);
    await mkdir(current, { recursive: false }).catch(error => { if (error.code !== "EEXIST") throw error; });
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Post-processing directory must not be a symlink.");
  }
}

/**
 * PAR2 repair copies the protected files into a stage directory, and par2
 * writes a new file for each damaged one there: up to twice their size.
 */
export const REPAIR_SPACE_FACTOR = 2;

/** Outstanding bytes of other unfinished jobs on the filesystem of a job directory. */
export type ReservedBytes = (jobDir: string, bytes: number, stage: SpaceWait["stage"], available: number, minFreeBytes: number) => Promise<number>;

const noReservations: ReservedBytes = async () => 0;

/**
 * The size limit is a hard failure. Too little free space is not: it throws
 * SpaceWaitError, and the job waits with its files until the space is free.
 */
async function capacity(stage: SpaceWait["stage"], root: string, bytes: number, maxBytes: number, minFreeBytes: number, reserved: ReservedBytes,
  /** Bytes that this stage already wrote. A wait removes them, so the next attempt needs them again. */
  written = 0): Promise<void> {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxBytes) {
    throw new Error("Post-processing size limit exceeded.");
  }
  const disk = await statfs(root);
  const available = disk.bavail * disk.bsize;
  const others = await reserved(root, bytes, stage, available, minFreeBytes);
  if (available - bytes - others < minFreeBytes) {
    throw new SpaceWaitError(stage, bytes + written, `Waiting for free space for ${stage === "repair" ? "PAR2 repair" : "extraction"}: needs ${bytes} bytes, other active downloads ${others} bytes, reserve ${minFreeBytes} bytes, available ${available} bytes.`);
  }
}

/** The errors of link(2) on a disk without hard links, such as exFAT and many network shares. */
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EXDEV", "EACCES"]);
const linkUnsupported = (error: unknown) => LINK_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "");

/** False on a disk where linkOrCopy must copy, so that the space check can count the copies first. */
async function canLink(source: string, stage: string): Promise<boolean> {
  const probe = join(stage, "link-probe");
  try { await link(source, probe); }
  catch (error) {
    if (!linkUnsupported(error)) throw error;
    return false;
  }
  await rm(probe);
  return true;
}

/** Give a download file a second, private name. A disk without hard links gets a copy. */
async function linkOrCopy(source: string, target: string): Promise<void> {
  try { await link(source, target); }
  catch (error) {
    if (!linkUnsupported(error)) throw error;
    await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  }
}

/** Move a finished file to a free name. Throws EEXIST when the name is in use. */
async function publish(temp: string, destination: string): Promise<void> {
  try { await link(temp, destination); }
  catch (error) {
    if (!linkUnsupported(error)) throw error;
    const used = await lstat(destination).catch(failure => { if (failure.code === "ENOENT") return null; throw failure; });
    if (used) throw Object.assign(new Error("The name is in use."), { code: "EEXIST" });
    await rename(temp, destination);
  }
}

async function hash(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

async function isRar(path: string): Promise<boolean> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return (await file.read(Buffer.alloc(4), 0, 4, 0)).buffer.toString("latin1") === "Rar!"; }
  finally { await file.close(); }
}

// Some NZBs prefix every RAR part number with a zero (01, 02, ..., 010).
// 7-Zip increments a fixed-width number and stops after 09. Give it a
// private, contiguous set of names without renaming the checkpoint files.
// A disk without hard links gets copies. `copied` gives their size, and `room` checks the free space for them.
async function archiveForExtraction(path: string, stage: string, room: (bytes: number) => Promise<void>, signal?: AbortSignal): Promise<{ input: string; copied: number }> {
  const first = /^(.+)\.part(0*1)\.rar$/i.exec(basename(path));
  if (!first) return { input: path, copied: 0 };
  const dir = dirname(path);
  const parts = new Map<number, string>();
  let normalize = false;
  for (const name of await readdir(dir)) {
    const match = /^(.+)\.part(\d{1,8})\.rar$/i.exec(name);
    if (!match || match[1] !== first[1]) continue;
    const part = Number(match[2]);
    if (parts.has(part)) throw new ExtractionError("unsafe", "Ambiguous RAR volume number.");
    parts.set(part, name);
    if (match[2] !== String(part).padStart(first[2]!.length, "0")) normalize = true;
  }
  if (!normalize) return { input: path, copied: 0 };
  const sources: string[] = [];
  let copied = 0;
  for (let part = 1; part <= parts.size; part++) {
    signal?.throwIfAborted();
    const name = parts.get(part);
    if (!name) throw new ExtractionError("incomplete", "Incomplete RAR volume sequence.");
    const source = join(dir, name);
    await regular(source);
    sources.push(source);
    copied += (await lstat(source)).size;
  }
  if (await canLink(sources[0]!, stage).catch(error => { throw storageFailure(error); })) copied = 0;
  else await room(copied);
  for (const [index, source] of sources.entries()) {
    signal?.throwIfAborted();
    await linkOrCopy(source, join(stage, `volume.part${index + 1}.rar`)).catch(error => { throw storageFailure(error); });
  }
  return { input: join(stage, "volume.part1.rar"), copied };
}

/** 7-Zip diagnostics kept for the cause. The first lines name it. */
const MAX_STDERR = 64 * 1024;

/** A file-system error names a path, and a path can hold any word. Keep only its code. */
function storageFailure(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException).code;
  return !(error instanceof ExtractionError) && /^(?:ENOSPC|EDQUOT|EFBIG|EACCES|EPERM|EROFS|EIO|EXDEV|EMLINK|ENOTSUP|EOPNOTSUPP)$/.test(code ?? "")
    ? new ExtractionError("storage", "The extracted files could not be written.", code) : error;
}

/**
 * The cause that 7-Zip printed. A file name can hold any text, so each rule
 * matches the fixed start or end of a line, never the name in it.
 */
function sevenZipFailure(stderr: string, exit: number | null, signal: string | null): ExtractionError {
  const detail = signal ? `signal ${signal}` : `exit code ${exit ?? "unknown"}`;
  if (/^(?:ERROR: .*: )?Cannot open encrypted archive\. Wrong password\?\r?$/m.test(stderr)
    || /^ERROR: (?:CRC Failed|Data Error) in encrypted file\. Wrong password\? : /m.test(stderr)) {
    return new ExtractionError("password", "The archive is encrypted.", detail);
  }
  if (signal) return new ExtractionError("stopped", "7-Zip was stopped.", detail);
  if (/^(?:ERROR = )?Missing volume : /m.test(stderr)) return new ExtractionError("incomplete", "A volume is missing.", detail);
  if (/^ERROR: Unsupported Method : /m.test(stderr)) return new ExtractionError("unsupported", "Unsupported compression method.", detail);
  if (exit === 8 || /^(?:ERROR: )?Can't allocate required memory/m.test(stderr)) return new ExtractionError("memory", "Not enough memory.", detail);
  if (/^(?:ERROR: (?:CRC Failed|Data Error|Headers Error|Unexpected end of (?:archive|data)) : |(?:ERROR = )?(?:Unexpected end of archive|Headers Error)\r?$|Open ERROR: Cannot open the file as |ERROR: .*: Cannot open the file as (?:\[\w+\] )?archive\r?$)/m.test(stderr)) {
    return new ExtractionError("damaged", "The archive did not pass its integrity check.", detail);
  }
  return new ExtractionError("unknown", "7-Zip reported an error.", detail);
}

export class ArchiveUnpacker implements Unpacker {
  constructor(
    private readonly maxBytes: number,
    private readonly minFreeBytes: number,
    private readonly reserved: ReservedBytes = noReservations,
    /** Extraction stops when no byte arrives for this long. Only tests change it. */
    private readonly stallMs: number = TIMEOUT,
  ) {}

  async unpack(archivePath: string, destDir: string, signal?: AbortSignal, progress?: ProgressReport): Promise<UnpackResult> {
    signal?.throwIfAborted();
    const binary = postprocessTools.archive;
    if (!binary) throw new Error("Archive extraction requires 7-Zip. Install 7zz or 7z and restart Tantalar.");
    await safeDirectory(destDir, destDir);
    await regular(archivePath);
    // Without RAR support, 7-Zip reports an intact RAR archive as damaged.
    const rar = await isRar(archivePath);
    if (rar && postprocessTools.rar === "none") throw new ExtractionError("no-rar", "This 7-Zip has no RAR support.");
    const stage = await mkdtemp(join(destDir, ".tantalar-unpack-"));
    try {
      const { input, copied } = await archiveForExtraction(archivePath, stage,
        bytes => capacity("extract", destDir, bytes, Number.MAX_SAFE_INTEGER, this.minFreeBytes, this.reserved), signal);
      return await this.#extract(binary, input, copied, destDir, stage, signal, progress);
    } catch (error) {
      if (rar && postprocessTools.rar === "stored" && error instanceof ExtractionError && error.code === "unsupported") {
        throw new ExtractionError("no-rar", "This 7-Zip has no RAR codec.", error.detail);
      }
      throw error;
    } finally { await rm(stage, { recursive: true, force: true }); }
  }

  async #extract(binary: string, archivePath: string, copied: number, destDir: string, stage: string, signal?: AbortSignal, progress?: ProgressReport): Promise<UnpackResult> {
    let listing: string;
    try { listing = (await run(binary, ["l", "-slt", "-ba", "-p-", "--", archivePath], { signal, timeout: 60_000, maxBuffer: MAX_LIST_BYTES })).stdout; }
    catch (error) {
      signal?.throwIfAborted();
      const failure = error as { stderr?: string; code?: unknown; signal?: string | null; killed?: boolean };
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new ExtractionError("unsafe", "The archive listing is too large.");
      if (failure.killed) throw new ExtractionError("list-timeout", "The archive listing timed out.");
      const exit = typeof failure.code === "number" ? failure.code : null;
      const cause = sevenZipFailure(failure.stderr ?? "", exit, failure.signal ?? null);
      if (cause.code !== "unknown") throw cause;
      // With -ba, 7-Zip hides the archive header, and only the header names a missing volume or a short archive.
      const header = await run(binary, ["l", "-slt", "-p-", "--", archivePath], { signal, timeout: 60_000, maxBuffer: MAX_LIST_BYTES })
        .then(result => result.stdout, again => String((again as { stdout?: string }).stdout ?? ""));
      signal?.throwIfAborted();
      throw sevenZipFailure(header.split(/^-{10}\r?$/m, 1)[0]!, exit, null);
    }
    const entries = listing.trim().split(/\r?\n\r?\n/).filter(Boolean).map(block => {
      const fields: Record<string, string> = Object.create(null);
      for (const line of block.split(/\r?\n/)) {
        const match = /^([^=]+) =(?: (.*))?$/.exec(line);
        if (!match || fields[match[1]!] !== undefined) throw new ExtractionError("unsafe", "Unsupported archive listing.");
        fields[match[1]!] = match[2] ?? "";
      }
      let name: string;
      // 7-Zip lists the separator of the system. On Windows no file name can contain a backslash.
      try { name = safeName(sep === "\\" ? (fields.Path ?? "").replaceAll("\\", "/") : fields.Path ?? ""); }
      catch { throw new ExtractionError("unsafe", "The archive contains an unsafe filename."); }
      if (fields.Encrypted === "+") throw new ExtractionError("password", "This archive requires a password.");
      if (fields["Symbolic Link"] || fields["Hard Link"] || fields["Copy Link"] || fields["Alternate Stream"] === "+" || /(?:^|\s)[lbcp]/.test(fields.Attributes ?? "")) throw new ExtractionError("unsafe", "Archive links and special files are not supported.");
      // A .7z listing has no Folder field; there only the attributes tell: "D drwxr-xr-x".
      return { name, directory: fields.Folder === "+" || /^[A-Z]*D/.test(fields.Attributes ?? ""), size: Number(fields.Size) };
    });
    if (entries.length > 10_000 || new Set(entries.map(e => e.name)).size !== entries.length) throw new ExtractionError("unsafe", "Archive has too many or duplicate entries.");
    const files = entries.filter(e => !e.directory);
    if (!files.length || files.some(e => !Number.isSafeInteger(e.size) || e.size < 0)) throw new ExtractionError("unsafe", "Archive has no valid files.");
    const totalBytes = files.reduce((sum, e) => sum + e.size, 0);
    await capacity("extract", destDir, totalBytes, this.maxBytes, this.minFreeBytes, this.reserved, copied);
    const output: string[] = [];
    // Bytes written against the listed sizes: a real measure, never an estimate.
    let extracted = 0;
    progress?.({ ...(totalBytes > 0 ? { percent: 0 } : {}) });
    for (const [index, entry] of files.entries()) {
      signal?.throwIfAborted();
      const temp = join(stage, String(index));
      const child = spawn(binary, ["x", "-so", "-spd", "-y", "-p-", "--", archivePath, entry.name], { signal, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      let stalled = false;
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(0, MAX_STDERR); });
      const exited = new Promise<void>((accept, reject) => {
        child.once("error", () => reject(new ExtractionError("unknown", "7-Zip could not start.")));
        child.once("close", (code, killed) => {
          if (code === 0) accept();
          else if (stalled) reject(new ExtractionError("stalled", "Extraction made no progress for 30 minutes."));
          else reject(sevenZipFailure(stderr, code, killed));
        });
      });
      // Observe both promises even when the stream fails first.
      void exited.catch(() => undefined);
      // A stall limit, like PAR2: each chunk restarts it, so a slow disk that still advances can finish.
      const timer = setTimeout(() => { stalled = true; child.kill("SIGKILL"); }, this.stallMs);
      let bytes = 0;
      try {
        await pipeline(child.stdout!, new Transform({ transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          if (!stalled) timer.refresh();
          extracted += chunk.length;
          if (totalBytes > 0) progress?.({ percent: Math.min(100, extracted * 100 / totalBytes) });
          callback(bytes > entry.size ? new ExtractionError("damaged", "Archive output exceeds its declared size.") : null, chunk);
        } }), createWriteStream(temp, { flags: "wx" }));
        await exited;
        if (bytes !== entry.size) throw new ExtractionError("damaged", "Archive output is incomplete.");
      } catch (error) {
        signal?.throwIfAborted();
        throw storageFailure(error);
      } finally { clearTimeout(timer); child.kill("SIGKILL"); await exited.catch(() => undefined); }
      signal?.throwIfAborted();
      const destination = resolve(destDir, entry.name);
      await safeDirectory(destDir, dirname(destination)).catch(error => { throw storageFailure(error); });
      try { await publish(temp, destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw storageFailure(error);
        await regular(destination);
        if (await hash(temp) !== await hash(destination)) throw new ExtractionError("conflict", "Archive output conflicts with an existing file.");
      }
      output.push(destination);
    }
    return { unpacked: true, files: output, detail: `Extracted ${output.length} files.` };
  }
}

const PAR2_MAGIC = Buffer.from("PAR2\0PKT");
const SCAN_CHUNK = 1024 * 1024;

/** The packets of one recovery set in one recovery file. A release can hold several sets, for example one for each film. */
interface Par2Scan {
  readonly setId: string;
  /** Byte ranges of the packets whose MD5 matches, in file order. */
  readonly packets: Array<{ offset: number; length: number }>;
  readonly names: Map<string, number>;
  readonly main: boolean;
  /** False when the file has other bytes than these packets: a gap, damaged data or another set. */
  readonly intact: boolean;
}

/**
 * Find the PAR2 packets of a recovery file that pass their MD5 check. A
 * missing article leaves a gap. The scan continues at the next packet header,
 * so the packets before and after the gap stay usable. Only these packets
 * give output names to the repair executable. Memory stays bounded: the
 * scan hashes each packet in chunks.
 */
async function scanRecoveryFile(path: string, signal?: AbortSignal): Promise<Par2Scan[]> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const sets = new Map<string, { packets: Array<{ offset: number; length: number }>; names: Map<string, number>; main: boolean }>();
  let intact = true;
  try {
    const size = (await file.stat()).size;
    const header = Buffer.alloc(64), chunk = Buffer.alloc(SCAN_CHUNK);
    // Bound repeated work from long packets and closely spaced false headers.
    let budget = 4 * size + 256 * 1024 * 1024;
    const charge = (bytes: number) => {
      budget -= bytes;
      if (budget < 0) throw new Error("PAR2 recovery data is too damaged to read.");
    };
    const valid = async (offset: number, length: number) => {
      charge(length);
      const digest = createHash("md5");
      for (let at = offset + 32; at < offset + length;) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, offset + length - at), at);
        if (!bytesRead) return false;
        digest.update(chunk.subarray(0, bytesRead));
        at += bytesRead;
      }
      return digest.digest().equals(header.subarray(16, 32));
    };
    const nextHeader = async (from: number) => {
      // Avoid reading a full chunk for every closely spaced invalid header.
      let window = 256;
      for (let at = from; at + PAR2_MAGIC.length <= size;) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(chunk, 0, Math.min(window, size - at), at);
        // Each rescan costs at least 64 KiB of budget, even for an invalid length.
        charge(Math.max(64 * 1024, bytesRead));
        const found = chunk.subarray(0, bytesRead).indexOf(PAR2_MAGIC);
        if (found >= 0) return at + found;
        if (bytesRead < PAR2_MAGIC.length) break;
        at += bytesRead - PAR2_MAGIC.length + 1;
        window = Math.min(window * 2, chunk.length);
      }
      return size;
    };
    let offset = 0;
    while (offset < size) {
      const read = (await file.read(header, 0, 64, offset)).bytesRead;
      const length = read === 64 ? Number(header.readBigUInt64LE(8)) : 0;
      if (read !== 64 || !header.subarray(0, 8).equals(PAR2_MAGIC) || !Number.isSafeInteger(length) ||
          length < 64 || length % 4 || offset + length > size || !await valid(offset, length)) {
        intact = false;
        offset = await nextHeader(offset + 1);
        continue;
      }
      const setId = header.toString("hex", 32, 48);
      const set = sets.get(setId) ?? { packets: [], names: new Map<string, number>(), main: false };
      sets.set(setId, set);
      const type = header.subarray(48, 64).toString("ascii");
      if (type === "PAR 2.0\0FileDesc") {
        if (length < 124 || length > 8192) throw new Error("Invalid PAR2 file description.");
        const body = Buffer.alloc(length - 64);
        if ((await file.read(body, 0, body.length, offset + 64)).bytesRead !== body.length) throw new Error("Incomplete PAR2 file description.");
        const name = safeName(body.subarray(56).toString("utf8").replace(/\0+$/, ""));
        if (name !== basename(name)) throw new Error("PAR2 references a file outside this download.");
        const bytes = Number(body.readBigUInt64LE(48));
        if (!Number.isSafeInteger(bytes) || (set.names.has(name) && set.names.get(name) !== bytes)) throw new Error("Invalid PAR2 file size.");
        set.names.set(name, bytes);
      } else if (type === "PAR 2.0\0Main\0\0\0\0") set.main = true;
      else if (type.includes("UniFile")) throw new Error("Unsupported PAR2 filename extension.");
      set.packets.push({ offset, length });
      offset += length;
    }
  } finally { await file.close(); }
  return [...sets].map(([setId, set]) => ({ setId, ...set, intact: intact && sets.size === 1 }));
}

/** Write only the validated packets of a damaged recovery file to a new private file. */
async function writePackets(source: string, packets: Par2Scan["packets"], output: string, signal?: AbortSignal): Promise<void> {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const out = await open(output, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const chunk = Buffer.alloc(SCAN_CHUNK);
      for (const { offset, length } of packets) {
        for (let at = offset; at < offset + length;) {
          signal?.throwIfAborted();
          const { bytesRead } = await input.read(chunk, 0, Math.min(chunk.length, offset + length - at), at);
          if (!bytesRead) throw new Error("PAR2 recovery file changed during repair.");
          await out.writeFile(chunk.subarray(0, bytesRead));
          at += bytesRead;
        }
      }
    } finally { await out.close(); }
  } finally { await input.close(); }
}

// Some indexers rename every volume in a RAR set. Match only a complete,
// unambiguous sequence. PAR2 names are used inside the private stage only.
function repairTargets(names: Map<string, number>, allowed: Set<string>) {
  const targets = new Map<string, string>();
  if ([...names.keys()].every(name => allowed.has(name))) {
    for (const name of names.keys()) targets.set(name, name);
    return targets;
  }
  const refuse = () => { throw new Error("PAR2 references a file outside this download."); };
  const volumes = (files: Iterable<string>) => {
    const parts = new Map<number, string>();
    let stem: string | undefined;
    for (const name of files) {
      const match = /^(.+)\.part(\d{1,8})\.rar$/i.exec(safeName(name));
      if (!match || name !== basename(name)) return refuse();
      const part = Number(match[2]);
      if ((stem && stem !== match[1]) || parts.has(part)) return refuse();
      stem = match[1];
      parts.set(part, name);
    }
    return parts;
  };
  const sources = volumes(names.keys());
  const files = volumes([...allowed].filter(name => /\.rar$/i.test(name)));
  if (sources.size < 2 || sources.size !== files.size) return refuse();
  for (let i = 1; i <= sources.size; i++) {
    const source = sources.get(i), target = files.get(i);
    if (!source || !target) return refuse();
    targets.set(source, target);
  }
  return targets;
}

const STEP_RANK = { loading: 0, scanning: 1, constructing: 2, solving: 3, rebuilding: 4, rechecking: 5 } as const;

/** At most this many characters of one output line are kept; a longer line is dropped. */
const MAX_LINE = 4096;
/** Characters of output kept for the final "You need N more recovery blocks" check. */
const MAX_TAIL = 64 * 1024;

/**
 * Reads the progress of par2cmdline 0.8.1 (`par2 r` without -q) as it
 * arrives. It keeps at most one partial line and reports numbers only:
 * file names in the output are matched against the known sizes and then
 * dropped, so no release text leaves this class.
 *
 *   Loading "x".  Loading: N%           -> loading, over the recovery files
 *   Verifying source files:  Opening / Scanning: N% / Target: "x" - ...
 *                                       -> scanning, over the protected bytes
 *   Repairing: N%                       -> rebuilding
 *   Verifying repaired files:           -> rechecking, over the damaged files
 */
export class Par2Progress {
  #line = "";
  #dropping = false;
  #step: keyof typeof STEP_RANK = "loading";
  #loaded = 0;
  #done = 0;
  #current = 0;
  #rechecked = 0;
  readonly #damaged = new Set<string>();
  readonly #total: number;
  /** The furthest point reached: step rank, then percent. Only a later point is an advance. */
  #furthest: [number, number] = [-1, -1];
  /** Called when the repair moves past its furthest point. Repeated output does not call it. */
  onAdvance: () => void = () => undefined;
  /** The end of the output, bounded, for the final result. */
  tail = "";

  constructor(
    private readonly sizes: ReadonlyMap<string, number>,
    private readonly recoveryFiles: number,
    private readonly report: ProgressReport,
  ) {
    this.#total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  }

  push(chunk: string): void {
    this.tail = (this.tail + chunk).slice(-MAX_TAIL);
    for (const char of chunk) {
      if (char === "\r" || char === "\n") {
        if (!this.#dropping) this.#parse(this.#line);
        this.#line = "";
        this.#dropping = false;
      } else if (!this.#dropping) {
        this.#line += char;
        if (this.#line.length > MAX_LINE) { this.#line = ""; this.#dropping = true; }
      }
    }
  }

  #emit(percent?: number): void {
    const rank = STEP_RANK[this.#step];
    const value = percent !== undefined && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : -1;
    const [furthestRank, furthestPercent] = this.#furthest;
    if (rank > furthestRank || (rank === furthestRank && value > furthestPercent)) {
      this.#furthest = [rank, value];
      this.onAdvance();
    }
    this.report({ step: this.#step, ...(percent !== undefined && Number.isFinite(percent) ? { percent: Math.max(0, Math.min(100, percent)) } : {}) });
  }

  #start(step: Par2Progress["step"]): void {
    this.#step = step;
    this.#done = 0;
    this.#current = 0;
    this.#emit(step === "constructing" ? undefined : 0);
  }

  get step(): keyof typeof STEP_RANK { return this.#step; }

  #size(quoted: string | undefined): number {
    return quoted === undefined ? 0 : this.sizes.get(quoted) ?? 0;
  }

  #parse(line: string): void {
    let match: RegExpExecArray | null;
    if (line === "Verifying source files:") return this.#start("scanning");
    if (line === "Verifying repaired files:") {
      this.#rechecked = [...this.#damaged].reduce((sum, name) => sum + this.#size(name), 0);
      return this.#start("rechecking");
    }
    if (line === "Computing Reed Solomon matrix.") return this.#start("constructing");
    if (this.#step === "loading") {
      if (/^(?:Loaded \d+ new packets|No new packets found)/.test(line)) {
        this.#loaded++;
        return this.#emit(this.#loaded * 100 / Math.max(this.recoveryFiles, this.#loaded));
      }
      if ((match = /^Loading: (\d{1,3}(?:\.\d)?)%$/.exec(line))) {
        return this.#emit((this.#loaded + Number(match[1]) / 100) * 100 / Math.max(this.recoveryFiles, this.#loaded + 1));
      }
      return;
    }
    if (this.#step === "constructing" || this.#step === "solving" || this.#step === "rebuilding") {
      if ((match = /^(Constructing|Solving|Repairing): (\d{1,3}(?:\.\d)?)%$/.exec(line))) {
        this.#step = match[1] === "Constructing" ? "constructing" : match[1] === "Solving" ? "solving" : "rebuilding";
        this.#emit(Number(match[2]));
      }
      return;
    }
    // Scanning or rechecking: progress over the bytes of the files par2 reads.
    const total = this.#step === "scanning" ? this.#total : this.#rechecked;
    if ((match = /^Opening: "(.*)"$/.exec(line))) {
      this.#current = this.#size(match[1]);
      return;
    }
    if ((match = /^(?:Target|File): "(.*?)" - (found|damaged|missing|is a match|no data found|empty)/.exec(line))) {
      if (this.#step === "scanning" && match[2] !== "found") this.#damaged.add(match[1]!);
      this.#done += this.#size(match[1]);
      this.#current = 0;
      return total > 0 ? this.#emit(this.#done * 100 / total) : undefined;
    }
    if ((match = /^Scanning: (?:".*": )?(\d{1,3}(?:\.\d)?)%$/.exec(line))) {
      const percent = Number(match[1]);
      // Without known sizes the file's own percent is still a real measure.
      return this.#emit(total > 0 ? (this.#done + this.#current * percent / 100) * 100 / total : percent);
    }
  }
}

/**
 * Run par2cmdline with its progress output. The timer is a stall limit: it
 * restarts each time the parsed progress moves past its furthest point, so
 * a long repair that advances continues, and identical output never extends
 * it. When it expires it kills the process and throws PAR2_TIMEOUT_MESSAGE,
 * which differs from a repair that lacks recovery blocks. Cancellation
 * throws the abort reason.
 */
export async function runPar2(binary: string, args: readonly string[], cwd: string, parser: Par2Progress, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const child = spawn(binary, [...args], { cwd, signal, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
  let timedOut = false;
  const expire = () => { timedOut = true; child.kill("SIGKILL"); };
  let timer = setTimeout(expire, timeoutMs);
  parser.onAdvance = () => {
    if (timedOut) return;
    clearTimeout(timer);
    timer = setTimeout(expire, timeoutMs);
  };
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => parser.push(chunk));
  try {
    const code = await new Promise<number | null>((accept, reject) => {
      child.once("error", reject);
      child.once("close", accept);
    }).catch(error => {
      if (signal?.aborted) throw signal.reason ?? error;
      if (timedOut) return null;
      throw new Error("PAR2 repair could not start.");
    });
    signal?.throwIfAborted();
    // A finished repair counts, even if the timer fired as it exited.
    if (code === 0) return;
    if (timedOut) throw new Error(PAR2_TIMEOUT_MESSAGE);
    // Only these exit codes are about the release: no repair possible, not enough recovery data, or a wrong result.
    // The system can also stop par2cmdline, or its memory or its disk can fail. Then the release can be good.
    if (code !== 2 && code !== 4 && code !== 5) throw new Error("PAR2 repair stopped before it finished.");
    const need = /You need (\d+) more recovery blocks?/.exec(parser.tail);
    throw new Error(`PAR2 could not recover this release${need ? `: it needs ${need[1]} more recovery block${need[1] === "1" ? "" : "s"}` : ""}. Search for another release or add a fill server.`);
  } finally {
    parser.onAdvance = () => undefined;
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}

export class Par2FileRepairer implements Par2Repairer {
  readonly available = Boolean(postprocessTools.par2);
  constructor(
    private readonly maxBytes: number,
    private readonly minFreeBytes: number,
    private readonly reserved: ReservedBytes = noReservations,
    /** The par2cmdline time limit. Only tests change it. */
    private readonly timeoutMs: number = TIMEOUT,
  ) {}

  async repair(dir: string, targetFiles: readonly string[], signal?: AbortSignal, progress?: ProgressReport): Promise<RepairResult> {
    const report: ProgressReport = progress ?? (() => undefined);
    signal?.throwIfAborted();
    if (!postprocessTools.par2) throw new Error("PAR2 repair requires par2cmdline. Install par2 and restart Tantalar.");
    await safeDirectory(dir, dir);
    const allowed = new Set(targetFiles.filter(name => !/\.par2$/i.test(name)));
    const parity = (await readdir(dir)).filter(name => /\.par2$/i.test(name)).sort();
    if (!parity.length) throw new Error("The release is damaged and has no PAR2 recovery files.");
    const names = new Map<string, number>();
    const scans: Array<Par2Scan & { name: string; bytes: number }> = [];
    // Preparing: read every recovery file, then copy the protected files. Progress counts
    // finished files' bytes. The total counts every present download file, so it can only
    // overstate the copies: the percent never moves back, and ends at 100 before par2 starts.
    const paritySizes: number[] = [];
    for (const name of parity) paritySizes.push((await lstat(join(dir, name))).size);
    let prepared = 0, preparing = paritySizes.reduce((a, b) => a + b, 0);
    for (const name of allowed) {
      try { preparing += (await lstat(join(dir, name))).size; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const advance = (bytes: number) => {
      prepared += bytes;
      if (preparing > 0) report({ step: "preparing", percent: Math.min(100, prepared * 100 / preparing) });
    };
    report({ step: "preparing", ...(preparing > 0 ? { percent: 0 } : {}) });
    for (const [index, name] of parity.entries()) {
      await regular(join(dir, name));
      const found = await scanRecoveryFile(join(dir, name), signal);
      advance(paritySizes[index]!);
      for (const scan of found) {
        for (const [file, size] of scan.names) {
          if (names.has(file) && names.get(file) !== size) throw new Error("Invalid PAR2 file size.");
          names.set(file, size);
        }
        scans.push({ ...scan, name, bytes: scan.packets.reduce((sum, packet) => sum + packet.length, 0) });
      }
    }
    if (!names.size) throw new Error("PAR2 recovery data has no file descriptions.");
    const targets = repairTargets(names, allowed);
    const stage = await mkdtemp(join(dir, ".tantalar-repair-"));
    let recoveredFiles: string[];
    try {
      // A damaged recovery file is copied without its gaps, and a disk without hard links gets a copy of each one: count those copies.
      const intact = scans.find(scan => scan.intact);
      const linked = !intact || await canLink(join(dir, intact.name), stage);
      const copies = scans.filter(scan => !scan.intact || !linked).reduce((sum, scan) => sum + scan.bytes, 0);
      await capacity("repair", dir, [...names.values()].reduce((a, b) => a + b, 0) * REPAIR_SPACE_FACTOR + copies, this.maxBytes * REPAIR_SPACE_FACTOR + copies, this.minFreeBytes, this.reserved);
      // Private names: a renamed volume (Movie.vol-01.par2) does not match the
      // names par2cmdline looks for, so every recovery file is an argument.
      // par2cmdline reads only the recovery set of its first argument, so each set gets its own run.
      const sets = new Map<string, { main?: string; files: string[]; names: Map<string, number> }>();
      for (const [index, scan] of scans.entries()) {
        signal?.throwIfAborted();
        const path = join(stage, `recovery-${index}.par2`);
        if (scan.intact) await linkOrCopy(join(dir, scan.name), path);
        else await writePackets(join(dir, scan.name), scan.packets, path, signal);
        const set = sets.get(scan.setId) ?? { files: [], names: new Map<string, number>() };
        sets.set(scan.setId, set);
        set.files.push(path);
        if (scan.main) set.main ??= path;
        for (const [file, size] of scan.names) set.names.set(file, size);
      }
      const usable = [...sets.values()].filter(set => set.main && set.names.size);
      if (!usable.length) throw new Error("PAR2 could not recover this release. Its recovery data has no main packet.");
      for (const [name, target] of targets) {
        signal?.throwIfAborted();
        try {
          await regular(join(dir, target));
          await copyFile(join(dir, target), join(stage, name), constants.COPYFILE_FICLONE);
          advance((await lstat(join(stage, name))).size);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      report({ step: "preparing", percent: 100 });
      const verified = new Set<string>();
      for (const set of usable) {
        const args = [set.main!, ...set.files.filter(file => file !== set.main)];
        // No -q: the progress lines are the only measure of a long repair. The parser keeps no names.
        const parser = new Par2Progress(set.names, set.files.length, report);
        // Scanning percentages have no file name. Hash one file at a time and keep two repair threads.
        await runPar2(postprocessTools.par2, ["r", "-m256", "-t2", "-T1", `-B${stage}`, "--", ...args], stage, parser, this.timeoutMs, signal);
        for (const name of set.names.keys()) verified.add(name);
      }
      for (const [name, size] of names) {
        signal?.throwIfAborted();
        const output = join(stage, name);
        await regular(output);
        if ((await lstat(output)).size !== size) throw new Error("PAR2 output is incomplete.");
      }
      for (const [name, target] of targets) {
        signal?.throwIfAborted();
        await rename(join(stage, name), join(dir, target));
      }
      // A file of a set without its main packet was not checked, so the caller must still compare its checksum.
      recoveredFiles = [...targets].filter(([name]) => verified.has(name)).map(([, target]) => target);
    } finally { await rm(stage, { recursive: true, force: true }); }
    return { repaired: true, missingBlocks: 0, recoveredFiles, detail: "PAR2 verification and repair completed." };
  }
}
