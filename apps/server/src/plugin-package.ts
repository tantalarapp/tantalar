/** Verified gzip/tar packages. Reading never runs plugin code or writes files. */
import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { validateManifest, type PluginManifest } from "@tantalar/contracts";
import { packageEntryPaths } from "@tantalar/plugin-sdk";
import { PLUGIN_SIGNING_KEYS, type PluginSigningKey, type SignedPluginTier } from "./plugin-signing-keys.js";

const require = createRequire(import.meta.url);
/** Loads with the first package, not with each start of the server. */
const tar = () => require("tar-stream") as typeof import("tar-stream");

export const PACKAGE_SIGNATURE_FILE = "tantalar-signature.json";
export type PluginTier = SignedPluginTier | "unlisted";
export interface PluginPackageLimits {
  maxCompressedBytes: number;
  maxUnpackedBytes: number;
  maxFileBytes: number;
  maxEntries: number;
  maxPathBytes: number;
  maxTarBytes: number;
}
/** Conservative memory-bounded defaults; all counts include the signature.
 * maxEntries counts files AND explicit directories. maxTarBytes also bounds
 * hidden PAX/GNU headers, tar padding, and decompression bombs before parsing.
 */
export const DEFAULT_PLUGIN_PACKAGE_LIMITS: Readonly<PluginPackageLimits> = Object.freeze({
  maxCompressedBytes: 32 * 1024 * 1024,
  maxUnpackedBytes: 128 * 1024 * 1024,
  maxFileBytes: 32 * 1024 * 1024,
  maxEntries: 4096,
  maxPathBytes: 240,
  maxTarBytes: 136 * 1024 * 1024,
});
export interface PluginPackageOptions {
  limits?: Partial<PluginPackageLimits>;
  /** Host-selected trust store. Tests/offline inspection may use their own keys.
   * The upload/install API must never accept this value from the client.
   */
  trustedKeys?: Readonly<Record<string, PluginSigningKey>>;
}
export interface PackageSignatureStatement {
  formatVersion: 1;
  pluginId: string;
  pluginVersion: string;
  tier: SignedPluginTier;
  digest: string;
  keyId: string;
}
export interface PluginPackageInspection {
  manifest: PluginManifest;
  tier: PluginTier;
  digest: string;
  fileCount: number;
  unpackedSize: number;
  entryCommand: PluginManifest["entry"];
  provides: readonly string[];
  requires: readonly string[];
  facts: { nativeAddonPaths: string[]; executablePaths: string[] };
}
interface PackageFile { path: string; data: Buffer; executable: boolean }
interface ParsedPackage {
  files: PackageFile[];
  manifest: PluginManifest;
  digest: string;
  unpackedSize: number;
}
type PackageInput = Buffer | Readable;

function limitsFor(options: PluginPackageOptions): PluginPackageLimits {
  const limits = { ...DEFAULT_PLUGIN_PACKAGE_LIMITS, ...options.limits };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`package: invalid limit ${key}`);
  }
  return limits;
}
function byteLimit(max: number, label: string): Transform {
  let count = 0;
  return new Transform({ transform(chunk: Buffer, _encoding, next) {
    count += chunk.length;
    next(count > max ? new Error(`package: ${label} limit exceeded (${max} bytes)`) : null, chunk);
  } });
}
function safePath(name: string, directory: boolean, limits: PluginPackageLimits): string {
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new Error(`package: absolute path ${name}`);
  if (name.split("/").includes("..")) throw new Error(`package: path traversal ${name}`);
  if (Buffer.byteLength(name) > limits.maxPathBytes) throw new Error(`package: path length limit exceeded (${name})`);
  const path = directory && name.endsWith("/") ? name.slice(0, -1) : name;
  // Reject aliases on Windows/macOS too. Only canonical relative paths enter the digest.
  if (!path || path.normalize("NFC") !== path || /[\\\x00-\x1f\x7f:]/.test(path)
    || path.split("/").some(part => !part || part === "." || /[. ]$/.test(part)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error(`package: non-canonical path ${name}`);
  }
  return path;
}

/** SHA-256 of UTF-8 JSON.stringify(sorted [path, lowercase SHA256(bytes)] pairs).
 * Sort paths by UTF-8 byte order. Exclude only the root signature file.
 * Directories, permissions, ownership, times and archive ordering are excluded.
 * Extraction normalizes permissions; archive executable bits are facts only.
 */
function packageDigest(files: readonly PackageFile[]): string {
  const records = files.filter(file => file.path !== PACKAGE_SIGNATURE_FILE)
    .map(file => [file.path, createHash("sha256").update(file.data).digest("hex")])
    .sort((a, b) => Buffer.compare(Buffer.from(a[0]!), Buffer.from(b[0]!)));
  return createHash("sha256").update(JSON.stringify(records), "utf8").digest("hex");
}

async function readPackage(input: PackageInput, options: PluginPackageOptions): Promise<ParsedPackage> {
  const limits = limitsFor(options);
  const files: PackageFile[] = [];
  const names = new Set<string>();
  const tree = new Map<string, { spelling: string; directory: boolean }>();
  let count = 0;
  let total = 0;
  const extractor = tar().extract();
  extractor.on("entry", (header, stream, next) => {
    try {
      if (header.type !== "file" && header.type !== "directory") {
        throw new Error(`package: forbidden entry type ${header.type} (${header.name})`);
      }
      const directory = header.type === "directory";
      const path = safePath(header.name, directory, limits);
      if (path.toLowerCase() === PACKAGE_SIGNATURE_FILE && (path !== PACKAGE_SIGNATURE_FILE || directory)) {
        throw new Error("package: signature must be the root regular file tantalar-signature.json");
      }
      if (++count > limits.maxEntries) throw new Error("package: entry count limit exceeded");
      const key = path.toLowerCase();
      if (names.has(key)) throw new Error(`package: duplicate path (case-insensitive) ${path}`);
      names.add(key);
      const components = path.split("/");
      for (let i = 1; i <= components.length; i++) {
        const prefix = components.slice(0, i).join("/");
        const isDirectory = i < components.length || directory;
        const prior = tree.get(prefix.toLowerCase());
        if (prior && (prior.spelling !== prefix || prior.directory !== isDirectory)) {
          throw new Error(`package: conflicting path ${path}`);
        }
        tree.set(prefix.toLowerCase(), { spelling: prefix, directory: isDirectory });
      }
      const size = header.size ?? 0;
      if (!Number.isSafeInteger(size) || size < 0 || (directory && size !== 0)) {
        throw new Error(`package: invalid entry size (${path})`);
      }
      if (size > limits.maxFileBytes) throw new Error(`package: file size limit exceeded (${path})`);
      total += size;
      if (total > limits.maxUnpackedBytes) throw new Error("package: unpacked size limit exceeded");
      const chunks: Buffer[] = [];
      let received = 0;
      stream.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > size) extractor.destroy(new Error(`package: entry size mismatch (${path})`));
        else chunks.push(chunk);
      });
      stream.on("error", error => extractor.destroy(error));
      stream.on("end", () => {
        if (received !== size) return next(new Error(`package: entry size mismatch (${path})`));
        if (!directory) files.push({ path, data: Buffer.concat(chunks), executable: !!((header.mode ?? 0) & 0o111) });
        next();
      });
    } catch (error) { next(error); }
  });
  try {
    await pipeline(Buffer.isBuffer(input) ? Readable.from([input]) : input,
      byteLimit(limits.maxCompressedBytes, "compressed size"), createGunzip(),
      byteLimit(limits.maxTarBytes, "tar size"), extractor);
  } catch (error) {
    throw new Error(`package: archive rejected: ${(error as Error).message}`, { cause: error });
  }
  const manifestFile = files.find(file => file.path === "manifest.json");
  if (!manifestFile) throw new Error("package: root manifest.json missing");
  let manifest: PluginManifest;
  try { manifest = validateManifest(JSON.parse(manifestFile.data.toString("utf8"))); }
  catch (error) { throw new Error(`package: invalid manifest: ${(error as Error).message}`); }
  // validateManifest checks the server's exact PROTOCOL_VERSION.
  for (const path of packageEntryPaths(manifest)) {
    if (!files.some(file => file.path === path)) throw new Error(`package: entry script missing (${path})`);
  }
  return { files, manifest, digest: packageDigest(files), unpackedSize: total };
}

/** Canonical statement bytes: UTF-8 JSON, these exact fields in this order. */
export function canonicalSignatureStatement(statement: PackageSignatureStatement): Buffer {
  return Buffer.from(JSON.stringify({
    formatVersion: statement.formatVersion,
    pluginId: statement.pluginId,
    pluginVersion: statement.pluginVersion,
    tier: statement.tier,
    digest: statement.digest,
    keyId: statement.keyId,
  }), "utf8");
}
function verifiedTier(pkg: ParsedPackage, options: PluginPackageOptions): PluginTier {
  const file = pkg.files.find(file => file.path === PACKAGE_SIGNATURE_FILE);
  let tier: PluginTier = "unlisted";
  if (file) {
    let signature: Record<string, unknown>;
    try { signature = JSON.parse(file.data.toString("utf8")); }
    catch { throw new Error("package: malformed signature JSON"); }
    if (!signature || typeof signature !== "object" || Array.isArray(signature)
      || Object.keys(signature).sort().join(",") !== "digest,formatVersion,keyId,pluginId,pluginVersion,signature,tier"
      || signature.formatVersion !== 1 || typeof signature.keyId !== "string"
      || !signature.keyId || (signature.tier !== "official" && signature.tier !== "community")
      || typeof signature.signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature.signature)) {
      throw new Error("package: invalid signature format");
    }
    if (signature.pluginId !== pkg.manifest.id) throw new Error("package: signature plugin id mismatch");
    if (signature.pluginVersion !== pkg.manifest.version) throw new Error("package: signature plugin version mismatch");
    if (signature.digest !== pkg.digest) throw new Error("package: signature digest mismatch");
    const keys = options.trustedKeys ?? PLUGIN_SIGNING_KEYS;
    const key = Object.hasOwn(keys, signature.keyId) ? keys[signature.keyId] : undefined;
    if (!key?.publicKeyPem) throw new Error(`package: unknown or unconfigured signing key ${signature.keyId}`);
    if (key.tier !== signature.tier) throw new Error("package: signing key may not sign this tier");
    const publicKey = createPublicKey(key.publicKeyPem);
    if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("package: signing key must be Ed25519");
    const statement = signature as unknown as PackageSignatureStatement;
    if (!verify(null, canonicalSignatureStatement(statement), publicKey, Buffer.from(signature.signature, "base64"))) {
      throw new Error("package: invalid Ed25519 signature");
    }
    tier = signature.tier;
  }
  if (pkg.manifest.id.startsWith("dev.tantalar.") && tier !== "official") {
    throw new Error("package: reserved dev.tantalar.* id requires an Official signature");
  }
  return tier;
}
function inspection(pkg: ParsedPackage, options: PluginPackageOptions): PluginPackageInspection {
  return {
    manifest: pkg.manifest, tier: verifiedTier(pkg, options), digest: pkg.digest,
    fileCount: pkg.files.length, unpackedSize: pkg.unpackedSize,
    entryCommand: pkg.manifest.entry, provides: pkg.manifest.provides, requires: pkg.manifest.requires,
    facts: {
      nativeAddonPaths: pkg.files.filter(file => /\.node$/i.test(file.path)).map(file => file.path).sort(),
      executablePaths: pkg.files.filter(file => file.executable).map(file => file.path).sort(),
    },
  };
}
export async function inspectPluginPackage(input: PackageInput, options: PluginPackageOptions = {}): Promise<PluginPackageInspection> {
  return inspection(await readPackage(input, options), options);
}

/** The caller owns stagingRoot and must exclude concurrent hostile filesystem
 * changes. Create a fresh private child; never extract into an existing tree.
 * Return its path for the installer. The caller removes it after use.
 * No ownership, executable bits, setuid bits or timestamps survive extraction.
 */
export async function extractPluginPackage(input: PackageInput, stagingRoot: string, options: PluginPackageOptions = {}): Promise<{
  inspection: PluginPackageInspection; stagingDirectory: string;
}> {
  const pkg = await readPackage(input, options);
  const result = inspection(pkg, options);
  const root = await realpath(stagingRoot);
  const stagingDirectory = await mkdtemp(join(root, "plugin-"));
  try {
    for (const file of pkg.files) {
      const target = resolve(stagingDirectory, file.path);
      if (!target.startsWith(stagingDirectory + sep)) throw new Error(`package: extraction escape (${file.path})`);
      const parent = target.slice(0, target.lastIndexOf(sep));
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(file.data); } finally { await handle.close(); }
    }
    return { inspection: result, stagingDirectory };
  } catch (error) {
    await rm(stagingDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function archiveFiles(files: readonly PackageFile[], limits: PluginPackageLimits): Promise<Buffer> {
  const pack = tar().pack();
  const chunks: Buffer[] = [];
  const output = new Transform({ transform(chunk: Buffer, _encoding, next) { chunks.push(chunk); next(); } });
  const finished = pipeline(pack, createGzip(), byteLimit(limits.maxCompressedBytes, "compressed size"), output);
  // Attach a handler immediately, before feeding entries.
  void finished.catch(() => undefined);
  try {
    for (const file of files) {
      await Promise.race([new Promise<void>((done, reject) => pack.entry({ name: file.path, type: "file", size: file.data.length,
        mode: file.executable ? 0o700 : 0o600, mtime: new Date(0), uid: 0, gid: 0 }, file.data,
      error => error ? reject(error) : done())), finished]);
    }
    pack.finalize();
    await finished;
    return Buffer.concat(chunks);
  } catch (error) { pack.destroy(); await finished.catch(() => undefined); throw error; }
}

/** Maintainer packer. Includes dependencies/assets; skips only .git. Never runs
 * build hooks. The operator must prepare a self-contained directory first.
 * Allows unsigned Official IDs so they can subsequently receive a signature.
 */
export async function packPluginDirectory(directory: string, options: PluginPackageOptions = {}): Promise<Buffer> {
  const root = await realpath(directory);
  const limits = limitsFor(options);
  const files: PackageFile[] = [];
  let entries = 0;
  let total = 0;
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const name of (await readdir(dir)).sort()) {
      if (name === ".git") continue;
      const path = prefix + name;
      const full = join(dir, name);
      const stat = await lstat(full);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1)) {
        throw new Error(`package: links and special files are forbidden (${path})`);
      }
      safePath(path, stat.isDirectory(), limits);
      if (++entries > limits.maxEntries) throw new Error("package: entry count limit exceeded");
      if (stat.isDirectory()) { await walk(full, path + "/"); continue; }
      if (path === PACKAGE_SIGNATURE_FILE) throw new Error("package: remove existing signature before packing");
      if (stat.size > limits.maxFileBytes) throw new Error(`package: file size limit exceeded (${path})`);
      total += stat.size;
      if (total > limits.maxUnpackedBytes) throw new Error("package: unpacked size limit exceeded");
      const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
      let data: Buffer;
      try {
        // A concurrent writer cannot cause an unbounded readFile allocation.
        const chunks: Buffer[] = [];
        let received = 0;
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          received += chunk.length;
          if (received > stat.size) throw new Error(`package: source changed (${path})`);
          chunks.push(chunk);
        }
        data = Buffer.concat(chunks);
      } finally { await handle.close(); }
      if (data.length !== stat.size) throw new Error(`package: source changed (${path})`);
      files.push({ path, data, executable: !!(stat.mode & 0o111) });
    }
  }
  await walk(root, "");
  const archive = await archiveFiles(files, limits);
  await readPackage(archive, options);
  return archive;
}

/** Sign an unsigned archive offline. The signature never grants a key more
 * authority: inspection always requires a separate host-selected trust store.
 */
export async function signPluginPackage(input: PackageInput, privateKey: KeyObject, tier: SignedPluginTier, keyId: string,
  options: PluginPackageOptions = {}): Promise<Buffer> {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") throw new Error("package: private key must be Ed25519");
  if ((tier !== "official" && tier !== "community") || !keyId) throw new Error("package: signing tier and key id required");
  const pkg = await readPackage(input, options);
  if (pkg.files.some(file => file.path === PACKAGE_SIGNATURE_FILE)) throw new Error("package: archive already has a signature");
  if (pkg.manifest.id.startsWith("dev.tantalar.") && tier !== "official") throw new Error("package: reserved id requires Official signing");
  const statement: PackageSignatureStatement = { formatVersion: 1, pluginId: pkg.manifest.id,
    pluginVersion: pkg.manifest.version, tier, digest: pkg.digest, keyId };
  const signature = sign(null, canonicalSignatureStatement(statement), privateKey).toString("base64");
  const files = [...pkg.files, { path: PACKAGE_SIGNATURE_FILE, data: Buffer.from(JSON.stringify({ ...statement, signature }) + "\n"), executable: false }];
  const archive = await archiveFiles(files, limitsFor(options));
  // The added signature must fit every input limit, including entry count.
  await readPackage(archive, options);
  return archive;
}

/** Re-verify the extracted tree, including its signature, before each mount. */
export async function inspectInstalledPlugin(directory: string, options: PluginPackageOptions = {}): Promise<PluginPackageInspection> {
  const limits = limitsFor(options);
  const files: PackageFile[] = [];
  let total = 0;
  let entries = 0;
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const name of await readdir(dir)) {
      const path = prefix + name;
      const full = join(dir, name);
      const info = await lstat(full);
      if (++entries > limits.maxEntries) throw new Error("installed package: entry count limit exceeded");
      safePath(path, info.isDirectory(), limits);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) || info.nlink > 1 && info.isFile()) {
        throw new Error("installed package: links and special files are forbidden");
      }
      if (info.isDirectory()) { await walk(full, path + "/"); continue; }
      total += info.size;
      if (info.size > limits.maxFileBytes || total > limits.maxUnpackedBytes) throw new Error("installed package: size limit exceeded");
      const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          size += chunk.length;
          if (size > info.size) throw new Error("installed package: file changed during verification");
          chunks.push(chunk);
        }
      } finally { await handle.close(); }
      files.push({ path, data: Buffer.concat(chunks), executable: false });
    }
  }
  if (!(await lstat(directory)).isDirectory()) throw new Error("installed package: directory required");
  await walk(directory, "");
  const file = files.find(f => f.path === "manifest.json");
  if (!file) throw new Error("installed package: manifest missing");
  const manifest = validateManifest(JSON.parse(file.data.toString("utf8")));
  for (const path of packageEntryPaths(manifest)) {
    if (!files.some(f => f.path === path)) throw new Error("installed package: entry script missing");
  }
  return inspection({ files, manifest, digest: packageDigest(files), unpackedSize: total }, options);
}
