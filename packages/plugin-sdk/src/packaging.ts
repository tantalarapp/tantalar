/**
 * Plugin packaging tooling: load a manifest from disk, verify the
 * package contents, and pack/unpack `.tpk` archives (uncompressed tar of
 * manifest.json + entry assets). Security invariants:
 *  - reject path traversal anywhere in archive member names;
 *  - reject symlinks / special files inside packages;
 *  - reject absolute paths;
 *  - enforce a per-file and total size cap;
 *  - manifest must validate against the canonical contract.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { validateManifest, type PluginManifest } from "@tantalar/contracts";

export const TPK_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const TPK_MAX_TOTAL_BYTES = 200 * 1024 * 1024;

export class PackageError extends Error {}

function assertSafeMemberName(name: string): void {
  if (name.length === 0) throw new PackageError("package: empty member name");
  if (name.includes("\\")) throw new PackageError(`package: backslash in member name ${name}`);
  if (name.startsWith("/")) throw new PackageError(`package: absolute member path ${name}`);
  const parts = name.split("/");
  if (parts.some((p) => p === "..")) {
    throw new PackageError(`package: path traversal in member ${name}`);
  }
}

export interface LoadedPackage {
  readonly root: string;
  readonly manifest: PluginManifest;
}

/** Shared local-entry rules for directory loading and verified archives. */
export function packageEntryPaths(manifest: PluginManifest): string[] {
  const tokens = manifest.entry.command.trim().split(/\s+/);
  const args = manifest.entry.args ?? [];
  if (!tokens[0] || !Array.isArray(args) || args.some(arg => typeof arg !== "string")) {
    throw new PackageError("package: invalid entry command or args");
  }
  // Check args too: an absolute script must not bypass the command check.
  for (const token of [...tokens, ...args]) {
    if (token.startsWith("/") || /^[A-Za-z]:/.test(token) || token.includes("\\")
      || token.split("/").includes("..")) {
      throw new PackageError(`package: entry escapes package root (${token})`);
    }
  }
  const paths: string[] = [];
  const executable = tokens[0]!;
  if (executable.includes("/")) paths.push(executable.replace(/^\.\//, ""));
  const script = tokens[1] ?? args[0];
  if (script !== undefined && !script.startsWith("-") && script.includes("/")) {
    paths.push(script.replace(/^\.\//, ""));
  }
  return paths;
}

/** Load + fully validate a plugin package directory. */
export async function loadPackage(root: string): Promise<LoadedPackage> {
  const absRoot = resolve(root);
  let raw: string;
  try {
    raw = await fs.readFile(join(absRoot, "manifest.json"), "utf8");
  } catch {
    throw new PackageError(`package: manifest.json not found under ${absRoot}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new PackageError(`package: malformed manifest.json: ${(err as Error).message}`);
  }
  const manifest = validateManifest(parsed);

  // Entry command must resolve within the package for local-path entries
  // ("node dist/plugin.js" style); bare commands (on PATH) pass through.
  for (const script of packageEntryPaths(manifest)) {
    const target = resolve(absRoot, script);
    if (!target.startsWith(absRoot + sep)) {
      throw new PackageError(`package: entry escapes package root (${script})`);
    }
    try {
      await fs.access(target);
    } catch {
      throw new PackageError(`package: entry script missing (${script})`);
    }
  }

  return { root: absRoot, manifest };
}

export interface TpkEntry {
  readonly name: string;
  readonly data: Buffer;
}

function splitUstarName(name: string): { fileName: string; prefix: string } {
  const bytes = Buffer.byteLength(name, "utf8");
  if (bytes <= 100) return { fileName: name, prefix: "" };
  for (let idx = name.indexOf("/"); idx !== -1; idx = name.indexOf("/", idx + 1)) {
    const prefix = name.slice(0, idx);
    const fileName = name.slice(idx + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(fileName, "utf8") <= 100) {
      return { fileName, prefix };
    }
  }
  throw new PackageError(`package: member path too long for tar header (${name})`);
}

/** Build a deterministic gzipped POSIX ustar tar archive (.tpk) accepted by the server importer. */
export function createTpkArchive(entries: readonly TpkEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    assertSafeMemberName(entry.name);
    const { fileName, prefix } = splitUstarName(entry.name);
    const header = Buffer.alloc(512, 0);
    header.write(fileName, 0, 100, "utf8");
    header.write("0000600\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${entry.data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (prefix) header.write(prefix, 345, 155, "utf8");
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header);
    if (entry.data.length > 0) {
      chunks.push(entry.data);
      const rem = entry.data.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  const gz = gzipSync(Buffer.concat(chunks));
  // Normalize gzip mtime (bytes 4..7) and OS byte (byte 9) for deterministic archives across hosts.
  gz.writeUInt32LE(0, 4);
  gz[9] = 3;
  return gz;
}

/**
 * Pack a validated package directory into .tpk entries plus a deterministic
 * gzipped tar archive accepted by the server plugin importer.
 * Skips node_modules and .git by default (before symlink checks so package
 * manager symlink trees inside node_modules do not fail packing).
 */
export async function packPlugin(
  root: string,
  opts: { skip?: (relPath: string) => boolean } = {},
): Promise<{ entries: TpkEntry[]; sha256: string; archive: Buffer }> {
  const pkg = await loadPackage(root);
  const skip = opts.skip ?? ((p) => p === "node_modules" || p.startsWith("node_modules/") || p === ".git" || p.startsWith(".git/"));
  const entries: TpkEntry[] = [];
  let total = 0;

  async function walk(dir: string): Promise<void> {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const d of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, d.name);
      const rel = abs.slice(pkg.root.length + 1).split(sep).join("/");
      if (skip(rel) || (d.isDirectory() && skip(`${rel}/`))) continue;
      if (d.isSymbolicLink()) throw new PackageError(`package: symlink not allowed in tpk (${rel})`);
      if (d.isDirectory()) {
        await walk(abs);
        continue;
      }
      if (!d.isFile()) throw new PackageError(`package: non-regular file not allowed (${rel})`);
      assertSafeMemberName(rel);
      const stat = await fs.stat(abs);
      if (stat.size > TPK_MAX_FILE_BYTES) throw new PackageError(`package: ${rel} exceeds file size cap`);
      total += stat.size;
      if (total > TPK_MAX_TOTAL_BYTES) throw new PackageError("package: total size cap exceeded");
      entries.push({ name: rel, data: await fs.readFile(abs) });
    }
  }
  await walk(pkg.root);

  const hash = createHash("sha256");
  for (const e of entries) {
    hash.update(e.name);
    hash.update(e.data);
  }
  const archive = createTpkArchive(entries);
  return { entries, sha256: hash.digest("hex"), archive };
}

/**
 * Verify a set of .tpk entries WITHOUT extracting to disk paths blindly:
 * returns the manifest after checking every member for traversal/symlinks and
 * revalidating it against the canonical contract.
 */
export async function verifyTpkEntries(entries: readonly TpkEntry[]): Promise<LoadedManifestFromEntries> {
  const names = new Set<string>();
  let total = 0;
  for (const e of entries) {
    assertSafeMemberName(e.name);
    if (names.has(e.name)) throw new PackageError(`package: duplicate member ${e.name}`);
    names.add(e.name);
    total += e.data.byteLength;
    if (e.data.byteLength > TPK_MAX_FILE_BYTES)
      throw new PackageError(`package: ${e.name} exceeds file size cap`);
    if (total > TPK_MAX_TOTAL_BYTES) throw new PackageError("package: total size cap exceeded");
  }
  const manifestEntry = entries.find((e) => e.name === "manifest.json");
  if (!manifestEntry) throw new PackageError("package: manifest.json missing from tpk");
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestEntry.data.toString("utf8"));
  } catch (err) {
    throw new PackageError(`package: malformed manifest.json: ${(err as Error).message}`);
  }
  return { manifest: validateManifest(parsed), files: [...entries] };
}

export interface LoadedManifestFromEntries {
  readonly manifest: PluginManifest;
  readonly files: readonly TpkEntry[];
}

/** Install layout helper: safe destination dir for an installed plugin id. */
export function installDirFor(pluginsRoot: string, pluginId: string): string {
  if (!/^[a-z0-9.-]+$/.test(pluginId)) throw new PackageError(`install: unsafe plugin id ${pluginId}`);
  return join(resolve(pluginsRoot), ...pluginId.split("."));
}

/** Extract verified entries into an install dir (already safety-checked). */
export async function extractTo(entries: readonly TpkEntry[], dest: string): Promise<void> {
  for (const e of entries) {
    const target = join(dest, e.name);
    if (!resolve(target).startsWith(resolve(dest) + sep) && basename(target) !== e.name.split("/").pop()) {
      throw new PackageError(`install: refusing ${e.name}`);
    }
    await fs.mkdir(dirname(target), { recursive: true });
    await fs.writeFile(target, e.data);
  }
}
