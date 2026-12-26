/**
 * Import file I/O: one-pass copy with hashing, cached hashes for unchanged
 * files, free-space checks, no-clobber publication and throttled progress.
 */
import { createReadStream, linkSync, lstatSync, renameSync, statSync, statfsSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { ImportError } from "@tantalar/contracts";

export type ImportPhase = "hashing" | "copying" | "verifying" | "recycling";
export interface ImportProgress { phase: ImportPhase; bytes: number; totalBytes: number }
/** Optional third handler argument. Defined here so the plugin builds against SDKs without it. */
export type ReportProgress = (progress: ImportProgress) => void;

const CHUNK_BYTES = 8 * 1024 * 1024;
export const PROGRESS_INTERVAL_MS = 1000;
const PHASE_ORDER: Record<ImportPhase, number> = { hashing: 0, copying: 1, verifying: 2, recycling: 3 };

/**
 * Reports absolute bytes for the current phase, at most once per interval
 * plus at phase start and end. Phases only move forward: hashing, copying,
 * verifying, recycling, at most once each. The total is fixed when a phase starts and
 * reported bytes never pass it, so a phase only ever reports more bytes.
 */
export class ProgressTracker {
  #phase: ImportPhase | null = null;
  #bytes = 0;
  #total = 0;
  #last = -Infinity;
  constructor(
    private readonly report?: ReportProgress,
    private readonly intervalMs = PROGRESS_INTERVAL_MS,
    private readonly now: () => number = () => performance.now(),
  ) {}

  start(phase: ImportPhase, totalBytes: number): void {
    if (this.#phase && PHASE_ORDER[phase] <= PHASE_ORDER[this.#phase]) return;
    this.#phase = phase;
    this.#bytes = 0;
    this.#total = totalBytes;
    this.#emit(true);
  }

  advance(bytes: number): void {
    this.#bytes += bytes;
    this.#emit(this.#bytes >= this.#total);
  }

  #emit(force: boolean): void {
    if (!this.report || !this.#phase) return;
    const at = this.now();
    if (!force && at - this.#last < this.intervalMs) return;
    this.#last = at;
    try { this.report({ phase: this.#phase, bytes: Math.min(this.#bytes, this.#total), totalBytes: this.#total }); }
    catch { /* Progress is advisory and never fails file work. */ }
  }
}

/**
 * Timestamps repeat inside one filesystem tick: 4 ms on ext4 with HZ=250,
 * 2 s for FAT modification times. A same-size rewrite in that tick keeps the
 * whole identity. A hash read from a file is therefore cached only when the
 * file last changed at least this long before the read started. Any later
 * change then gets a newer ctime. The comparison uses the local clock, so a
 * file server whose clock is behind by more than this margin weakens it.
 */
export const SETTLED_MS = 2000;

interface Identity { readonly key: string; readonly ctimeNs: bigint }

function identityOf(path: string): Identity {
  const info = statSync(path, { bigint: true });
  // The version prefix drops entries that older releases cached without the settled rule.
  return { key: `v2:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`, ctimeNs: info.ctimeNs };
}

/** Content identity of an unchanged file. ctime changes on every write, link, chmod or utimes call. */
export function fileIdentity(path: string): string {
  return identityOf(path).key;
}

const IDENTITY_KEY = /^v2:\d+:\d+:\d+:\d+:\d+$/;

/** Bounded map from file identity to sha256, so retries do not read unchanged files again. */
export class HashCache {
  readonly #entries = new Map<string, string>();
  constructor(private readonly limit = 512) {}

  lookup(path: string): string | undefined {
    try { return this.#entries.get(fileIdentity(path)); } catch { return undefined; }
  }

  /**
   * Cache a hash of bytes read from `path` at or after `readStartedAt`
   * (epoch milliseconds). A file that changed less than SETTLED_MS before
   * that read is not cached, because a rewrite in the same tick would keep
   * its identity. A change during or after the read also fails this test.
   */
  remember(path: string, hash: string, readStartedAt: number): void {
    try {
      const identity = identityOf(path);
      if (identity.ctimeNs + BigInt(SETTLED_MS) * 1_000_000n <= BigInt(Math.floor(readStartedAt)) * 1_000_000n) this.set(identity.key, hash);
    } catch { /* A file that cannot be stated is not cached. */ }
  }

  /**
   * Cache the hash of a file that the importer wrote under an exclusive
   * staging name and has just published. Its last ctime change is that
   * publication. Only a foreign write to the new name within the same
   * timestamp tick could keep this identity. Never use this for a file
   * that shares an inode with a download.
   */
  rememberPublished(path: string, hash: string): void {
    try { this.set(fileIdentity(path), hash); } catch { /* A file that cannot be stated is not cached. */ }
  }

  set(identity: string, hash: string): void {
    if (typeof identity !== "string" || !IDENTITY_KEY.test(identity) || !/^[a-f0-9]{64}$/.test(hash)) return;
    this.#entries.delete(identity);
    this.#entries.set(identity, hash);
    while (this.#entries.size > this.limit) this.#entries.delete(this.#entries.keys().next().value!);
  }

  entries(): Array<[string, string]> { return [...this.#entries]; }
}

export async function hashFile(path: string, progress?: ProgressTracker): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: CHUNK_BYTES }) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    progress?.advance(chunk.length);
  }
  return hash.digest("hex");
}

/** Hash a file, or reuse the hash of the same settled file. The caller starts the progress phase. */
export async function hashWithCache(path: string, cache: HashCache, progress?: ProgressTracker): Promise<string> {
  const known = cache.lookup(path);
  if (known) return known;
  const readStartedAt = Date.now();
  const before = fileIdentity(path);
  const hash = await hashFile(path, progress);
  if (fileIdentity(path) === before) cache.remember(path, hash, readStartedAt);
  return hash;
}

/**
 * Copy `source` to a new `staging` file and hash the same bytes in one pass.
 * The staging file must not exist. Its data is flushed before return.
 */
export async function copyWithHash(
  source: string,
  staging: string,
  progress?: ProgressTracker,
  onCreated?: () => void,
): Promise<{ hash: string; bytes: number }> {
  const hash = createHash("sha256");
  const mode = statSync(source).mode & 0o777;
  const output = await open(staging, "wx", mode);
  onCreated?.();
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(source, { highWaterMark: CHUNK_BYTES }) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
        offset += bytesWritten;
      }
      bytes += chunk.length;
      progress?.advance(chunk.length);
    }
    try { await output.chmod(mode); } catch { /* Some network shares refuse mode changes. */ }
    await output.datasync();
  } finally {
    await output.close();
  }
  return { hash: hash.digest("hex"), bytes };
}

/** Refuse a copy that cannot fit, before any bytes are written. Unknown free space does not block. */
export function ensureFreeSpace(directory: string, bytes: number): void {
  let available: bigint;
  try {
    const info = statfsSync(directory, { bigint: true });
    available = info.bavail * info.bsize;
  } catch { return; }
  if (available < BigInt(bytes)) {
    throw new ImportError("io_error", `Not enough free space at the import destination: ${bytes} bytes needed, ${available} bytes available.`);
  }
}

export function pathExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function removeQuietly(path: string): void {
  try { unlinkSync(path); } catch { /* absent is fine */ }
}

/** Hardlink when the filesystem allows it. Any failure falls back to a copy. */
export function tryHardlink(source: string, staging: string): boolean {
  try { linkSync(source, staging); return true; } catch { return false; }
}

const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EXDEV", "EACCES"]);

/** True for the errors of link(2) on a filesystem without hard links, such as exFAT and many network shares. */
export function linkUnsupported(error: unknown): boolean {
  return LINK_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "");
}

/**
 * Move a verified staging file to a destination that must not exist.
 * link(2) refuses an occupied name atomically. Filesystems without links
 * use a same-directory rename after a final existence check.
 */
export function publishNoClobber(staging: string, destination: string): void {
  try {
    linkSync(staging, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ImportError("collision", "destination appeared during import");
    if (!linkUnsupported(error)) throw error;
    if (pathExists(destination)) throw new ImportError("collision", "destination appeared during import");
    renameSync(staging, destination);
    return;
  }
  removeQuietly(staging);
}
