import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, rmdirSync } from "node:fs";
import { lstat, readdir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { ImportError } from "@tantalar/contracts";
import { copyWithHash, ensureFreeSpace, fileIdentity, linkUnsupported, removeQuietly, type ProgressTracker } from "./import-io.js";

function inside(root: string, path: string) { return path.startsWith(root + sep); }
/** The recycle folder of a library. It is made when it does not exist. */
function binRoot(root: string): string {
  const realRoot = realpathSync(root);
  const bin = join(realRoot, ".tantalar-recycle");
  if (!existsSync(bin)) mkdirSync(bin, { mode: 0o700 });
  if (lstatSync(bin).isSymbolicLink() || realpathSync(bin) !== bin) throw new Error("Recycle bin must be a real directory inside the library.");
  return bin;
}

/**
 * The recycle folder of a library, or null. A disk can need 10 seconds or more to wake, so the
 * functions that only look at the folder or clean it never use a call that stops this process.
 */
async function existingBin(root: string): Promise<string | null> {
  const bin = join(await realpath(root), ".tantalar-recycle");
  const info = await lstat(bin).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
  if (!info) return null;
  if (info.isSymbolicLink() || await realpath(bin) !== bin) throw new Error("Recycle bin must be a real directory inside the library.");
  return bin;
}

/** A copy has this name until it is complete, so a stop of the server never leaves an incomplete `file`. */
const PARTIAL = "file.partial";
/** Another server process can still write a partial copy that is newer than this. */
const PARTIAL_STOPPED_MS = 86_400_000;

/** Copy a file when the recycle bin is on another disk. The file stays at its path: the caller replaces or removes it later. */
async function copyToBin(path: string, target: string, progress?: ProgressTracker, phase: "copying" | "recycling" = "copying"): Promise<void> {
  const partial = join(dirname(target), PARTIAL);
  try {
    const { size } = lstatSync(path), identity = fileIdentity(path);
    ensureFreeSpace(dirname(target), size);
    progress?.start(phase, size);
    const { bytes } = await copyWithHash(path, partial, progress);
    if (bytes !== size || lstatSync(partial).size !== size || fileIdentity(path) !== identity) throw new Error("the copy is not equal to the file");
    renameSync(partial, target);
  } catch (error) {
    removeQuietly(partial);
    throw new ImportError("io_error", `The file stays in the library, because it could not be copied to the recycle bin: ${(error as Error).message}`);
  }
}

/** Remove the entries that a stop of the server left during a copy. Their files are still in the library. */
async function removeStoppedCopies(bin: string): Promise<{ removed: number; bytes: number }> {
  let removed = 0, bytes = 0;
  for (const id of await readdir(bin)) {
    const dir = join(bin, id);
    if (!/^[a-f0-9-]{36}$/.test(id) || !(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) continue;
    const names = await readdir(dir);
    // An entry with `file` is complete. An unknown file is not ours.
    if (!names.includes(PARTIAL) || names.some(name => name !== PARTIAL && name !== "entry.json")) continue;
    const info = await Promise.all(names.map(name => lstat(join(dir, name))));
    const partial = info[names.indexOf(PARTIAL)]!;
    if (!info.every(item => item.isFile()) || partial.mtimeMs > Date.now() - PARTIAL_STOPPED_MS) continue;
    for (const name of names) await unlink(join(dir, name));
    try { await rmdir(dir); } catch { /* An unexpected new file remains untouched. */ }
    removed++; bytes += partial.size;
  }
  return { removed, bytes };
}

/**
 * Preserve old bytes before a replacement. Failure stops the replacement.
 * `moved` is true when the filesystem has no hard links: the old file is then only in the recycle bin.
 * `undo` puts the old file back at its path and removes the entry, if the replacement fails.
 */
export async function preserveReplacedFile(root: string, source: string, progress?: ProgressTracker): Promise<{ entry: string; moved: boolean; undo: () => void }> {
  const realRoot = realpathSync(root);
  const path = realpathSync(source);
  if (!inside(realRoot, path) || lstatSync(source).isSymbolicLink() || !lstatSync(path).isFile()) throw new Error("Replacement source is outside its library.");
  const bin = binRoot(realRoot);
  const entry = join(bin, randomUUID()), target = join(entry, "file"), metadata = join(entry, "entry.json");
  mkdirSync(entry, { mode: 0o700 });
  const removeEntry = () => { rmSync(metadata, { force: true }); rmdirSync(entry); };
  let moved = false, copied = "";
  try {
    // The entry is complete before the file moves, so an interrupted import leaves a valid recycle entry.
    writeFileSync(metadata, JSON.stringify({ version: 1, originalPath: relative(realRoot, path), name: basename(path), recycledAt: new Date().toISOString(), size: lstatSync(path).size }), { flag: "wx", mode: 0o600 });
    // Hardlink keeps the previous inode alive even when the destination is atomically replaced.
    try { linkSync(path, target); }
    catch (error) {
      if (!linkUnsupported(error)) throw error;
      try {
        renameSync(path, target);
        moved = true;
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code !== "EXDEV") throw renameError;
        // The new file was copied and verified before, so this copy has its own phase.
        await copyToBin(path, target, progress, "recycling");
        copied = fileIdentity(path);
      }
    }
  } catch (error) {
    try { removeEntry(); } catch { /* keep an unexpected entry */ }
    throw error;
  }
  return { entry, moved, undo: () => {
    if (!existsSync(path)) renameSync(target, path);
    else if (copied ? fileIdentity(path) !== copied : moved || lstatSync(path).ino !== lstatSync(target).ino) throw new Error(`Replaced file could not be restored: ${relative(realRoot, path)} exists.`);
    else unlinkSync(target);
    removeEntry();
  } };
}

/** A canonical regular file inside the root, with its bigint identity. NAS inode numbers exceed safe JS numbers. */
function reviewedFile(realRoot: string, path: string, fingerprint: string) {
  const info = lstatSync(path, { bigint: true });
  if (info.isSymbolicLink() || !info.isFile() || realpathSync(path) !== path || !inside(realRoot, path)
    || relative(realRoot, path).split(sep).includes(".tantalar-recycle")) throw new Error("File is outside its library or is a symlink.");
  if (`${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}` !== fingerprint) throw new Error("File changed since preview. Review the duplicate again.");
  return info;
}

/**
 * Move one reviewed library file into the recycle bin, while its reviewed peer stays. The rename keeps
 * the inode, bytes and timestamps. Both files must be canonical regular files inside the root that still
 * have their reviewed fingerprints. When the recycle bin is on another disk, the file is copied, and `finish`
 * removes it from the library after the other steps. `restore` puts the file back if a later step fails.
 */
export async function recycleFile(root: string, source: string, fingerprint: string, keep: { path: string; fingerprint: string }, progress?: ProgressTracker): Promise<{ id: string; finish: () => void; restore: () => void }> {
  const realRoot = realpathSync(root);
  const review = () => {
    const info = reviewedFile(realRoot, source, fingerprint);
    const kept = reviewedFile(realRoot, keep.path, keep.fingerprint);
    if (source === keep.path || (kept.dev === info.dev && kept.ino === info.ino)) throw new Error("Both entries name the same file. It was kept.");
    return info;
  };
  const info = review();
  const bin = binRoot(realRoot);
  const id = randomUUID();
  const entry = join(bin, id), target = join(entry, "file"), metadata = join(entry, "entry.json");
  mkdirSync(entry, { mode: 0o700 });
  let copied = false;
  try {
    writeFileSync(metadata, JSON.stringify({ version: 1, originalPath: relative(realRoot, source), name: basename(source), recycledAt: new Date().toISOString(), size: Number(info.size) }), { flag: "wx", mode: 0o600 });
    try { renameSync(source, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyToBin(source, target, progress);
      copied = true;
      review();
    }
  } catch (error) {
    if (copied) removeQuietly(target);
    try { unlinkSync(metadata); } catch { /* not written */ }
    try { rmdirSync(entry); } catch { /* keep an unexpected entry */ }
    throw error;
  }
  return { id, finish: () => {
    if (!copied) return;
    review();
    unlinkSync(source);
  }, restore: () => {
    if (copied) unlinkSync(target);
    else {
      if (existsSync(source)) throw new Error(`Recycled file could not be restored: ${relative(realRoot, source)} exists.`);
      renameSync(target, source);
    }
    unlinkSync(metadata);
    rmdirSync(entry);
  } };
}

export async function recycleEntries(roots: readonly string[], days: number) {
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error("Invalid recycle-bin retention.");
  const entries: Array<{ id: string; name: string; recycledAt: string; size: number; expired: boolean; directory: string; fingerprint: string }> = [];
  for (const root of roots) {
    const bin = await existingBin(root);
    if (!bin) continue;
    for (const id of (await readdir(bin)).sort()) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue;
      const dir = join(bin, id);
      // An import or a cleanup can remove an entry while this reads the list. A link has another real path.
      if (await realpath(dir).catch(() => null) !== dir) continue;
      const metadataPath = join(dir, "entry.json"), filePath = join(dir, "file");
      const [info, metaInfo] = await Promise.all([filePath, metadataPath].map(path => lstat(path).catch(() => null)));
      if (!info?.isFile() || !metaInfo?.isFile() || metaInfo.size > 4096) continue;
      try {
        const raw = await readFile(metadataPath, "utf8");
        const record = JSON.parse(raw);
        if (record.version !== 1 || typeof record.name !== "string" || !Number.isFinite(Date.parse(record.recycledAt)) || record.size !== info.size) continue;
        entries.push({ id, name: record.name, recycledAt: record.recycledAt, size: info.size, expired: days > 0 && Date.parse(record.recycledAt) < Date.now() - days * 86_400_000,
          directory: dir, fingerprint: createHash("sha256").update(`${raw}:${info.ino}:${info.size}:${info.mtimeMs}`).digest("hex") });
      } catch { /* Unrecognised entries are never deletion candidates. */ }
      if (entries.length >= 1000) return entries;
    }
  }
  return entries;
}

export async function cleanupRecycleBin(roots: readonly string[], days: number, expected?: ReadonlyArray<{ id: string; fingerprint: string }>) {
  const entries = (await recycleEntries(roots, days)).filter(e => e.expired);
  const approved = expected ? new Map(expected.map(e => [e.id, e.fingerprint])) : null;
  let removed = 0, bytes = 0;
  for (const entry of entries) {
    if (approved && approved.get(entry.id) !== entry.fingerprint) continue;
    // Re-read the managed entry immediately before deletion. Never recursively remove a directory.
    if ((await lstat(entry.directory)).isSymbolicLink() || await realpath(entry.directory) !== entry.directory) continue;
    const file = join(entry.directory, "file"), metadata = join(entry.directory, "entry.json");
    const info = await lstat(file), metaInfo = await lstat(metadata);
    if (!info.isFile() || info.isSymbolicLink() || !metaInfo.isFile() || metaInfo.isSymbolicLink() || metaInfo.size > 4096) continue;
    const raw = await readFile(metadata, "utf8");
    if (createHash("sha256").update(`${raw}:${info.ino}:${info.size}:${info.mtimeMs}`).digest("hex") !== entry.fingerprint) continue;
    await unlink(file);
    await unlink(metadata);
    try { await rmdir(entry.directory); } catch { /* Unexpected extra files remain untouched. */ }
    removed++; bytes += entry.size;
  }
  // An approved list removes only the entries that the person saw.
  if (!approved) for (const root of roots) {
    const bin = await existingBin(root);
    const stopped = bin ? await removeStoppedCopies(bin) : { removed: 0, bytes: 0 };
    removed += stopped.removed; bytes += stopped.bytes;
  }
  return { removed, bytes };
}
