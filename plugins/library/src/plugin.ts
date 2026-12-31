/**
 * Library / import post-processor plugin.
 *
 * Provides `dev.tantalar.capability.importer`: safe configurable rename
 * schemes, hardlink-first import with cross-device copy fallback, atomic
 * file placement (temp name + rename), collision handling, quality-upgrade
 * replacement with verified rollback (the old copy is only removed after
 * the new copy is fully in place), and an in-process media-library record
 * set plus calendar entries derived from monitored media.
 *
 * Security invariants:
 *  - source paths must sit inside a configured import root;
 *  - symlinks are rejected by default (conservative);
 *  - resolved destinations must stay inside the library root (no path
 *    traversal or symlink escape);
 *  - every accepted operation is event-traced with correlationId and is
 *    idempotent on (itemKey + versionId + source hash). The source hash is the
 *    sha256 of the bytes, or the inode identity of a new hardlink.
 */
import { runPlugin, definePlugin, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import { preserveReplacedFile, recycleEntries, cleanupRecycleBin, recycleFile } from "./recycle-bin.js";
import {
  HashCache,
  ProgressTracker,
  copyWithHash,
  ensureFreeSpace,
  hashFile,
  hashWithCache,
  linkUnsupported,
  pathExists,
  publishNoClobber,
  removeQuietly,
  tryHardlink,
  type ReportProgress,
} from "./import-io.js";
import {
  PROTOCOL_VERSION,
  renderMediaName,
  sanitizeMediaName as sanitizeName,
  validateManifest,
  EventTypes,
  ImportError,
  validateRenameTemplate,
  type ImportMethod,
  type ImportMode,
  type ImportPlan,
} from "@tantalar/contracts";

import {
  accessSync,
  constants,
  realpathSync,
  lstatSync,
  statSync,
  mkdirSync,
  linkSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  existsSync,
  readdirSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, dirname, resolve as pathResolve, basename, extname, relative, sep } from "node:path";

const IMPORTER_CAPABILITY = "dev.tantalar.capability.importer";
const PLUGIN_ID = "dev.tantalar.plugin.library";

const manifest = validateManifest({
  id: PLUGIN_ID,
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: [IMPORTER_CAPABILITY],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
  subscriptions: [],
  entry: { command: "node dist/plugin.js" },
});

// ---- Naming templates ---------------------------------------------------------

interface CompiledScheme {
  readonly name: string;
  readonly episodeTemplate: string;
  readonly movieTemplate: string;
}

function defaultSchemes(): Map<string, CompiledScheme> {
  const out = new Map<string, CompiledScheme>();
  out.set("default", {
    name: "default",
    episodeTemplate: "{series}/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2} {quality}",
    movieTemplate: "{title} ({year})/{title} ({year}) {quality}",
  });
  return out;
}

function ledgerKey(itemKey: string, versionId: string, hash: string): string {
  // Preserve legacy default keys when restoring old ledgers.
  return versionId === "default" ? `${itemKey}:${hash}` : JSON.stringify([itemKey, versionId, hash]);
}
function latestVersion(records: LibraryFileRecord[]): LibraryFileRecord[] {
  return [...new Map(records.map(record => [record.versionId, record])).values()];
}

function renderTemplate(
  template: string,
  values: Record<string, string>,
): string {
  const cleaned = template.split(/[\\/]/).filter((p) => p.length > 0 && p !== "." && p !== "..");
  return cleaned
    // Each substituted value is sanitized: no separators, no traversal.
    .map((segment) => renderMediaName(segment, values))
    .join("/");
}

// ---- In-process state -----------------------------------------------------------

interface LibraryFileRecord {
  readonly versionId: string;
  readonly itemKey: string;
  readonly destinationPath: string;
  readonly method: ImportMethod;
  readonly quality: string;
  /** sha256 of source content at import time. */
  readonly sourceHash: string;
  readonly importedAt: string;
}

interface CalendarEntry {
  readonly itemKey: string;
  readonly kind: "series" | "movie";
  readonly title: string;
  /** ISO date of the upcoming release/air date. */
  readonly date: string;
}

let emitFn:
  | ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>)
  | null = null;

const importRoots: string[] = [];
const sourceRoots: string[] = []; // configured download/completed dirs
const schemes = defaultSchemes();
/** itemKey -> current file record (history kept per import below). */
const libraryItems = new Map<string, LibraryFileRecord[]>();
/** Idempotency ledger per item, version and source hash. Default keys retain the legacy format. */
const importLedger = new Map<string, ImportOutcome>();
// Keep staging names and the idempotency ledger serial while file I/O yields to health pings.
let importWork = Promise.resolve();
let pendingFileWork = 0;
function queueFileWork<T>(operation: () => T | Promise<T>): Promise<T> {
  pendingFileWork++;
  const work = importWork.then(operation);
  importWork = work.then(() => undefined, () => undefined);
  return work.finally(() => { pendingFileWork--; });
}
// Recovery must not sit behind a long import beyond the 10-second IPC deadline.
async function waitForFileWork(deadlineAt: number): Promise<boolean> {
  while (pendingFileWork && performance.now() < deadlineAt) {
    await new Promise(resolve => setTimeout(resolve, Math.min(50, deadlineAt - performance.now())));
  }
  return performance.now() < deadlineAt;
}
/** Callers cannot extend recovery past the server's IPC deadline. Invalid budgets give 0, which reports busy. */
const MAX_RECOVERY_WAIT_MS = 2000;
function recoveryWaitMs(value: unknown): number {
  const ms = Number(value);
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RECOVERY_WAIT_MS) : 0;
}
const calendarEntries = new Map<string, CalendarEntry>();
/** Hashes of unchanged files by identity, so a retried import reads neither file again. */
const hashCache = new HashCache();

/** Durable storage bridge; null when storage is unavailable. */
let store: PluginContext["storage"] | null = null;
const DOC_KEY = "state";

/** Snapshot library items + calendar into the durable document store. */
async function persist(required = false): Promise<void> {
  if (!store) return;
  try {
    await store.put(DOC_KEY, {
      items: [...libraryItems.entries()].map(([key, list]) => ({ key, list })),
      ledger: [...importLedger.entries()].map(([k, v]) => ({ k, v })),
      calendar: [...calendarEntries.values()],
      schemes: [...schemes.values()],
      hashes: hashCache.entries(),
    });
  } catch (error) {
    if (required) throw error;
    /* durability resumes on the next mutation */
  }
}

/** Apply each saved record. A damaged one is left out and logged, so that the next save keeps the others. */
function restoreEach<T>(kind: string, records: readonly T[] | undefined, apply: (record: T) => void, log: PluginContext["log"]): void {
  let damaged = 0;
  for (const record of records ?? []) {
    try { apply(record); } catch { damaged++; }
  }
  if (damaged) log("error", `${damaged} damaged saved ${kind} left out`);
}

/** Restore from the durable document store at mount (crash/restart recovery). */
async function restore(log: PluginContext["log"]): Promise<void> {
  if (!store) return;
  // A failed read must stop the start: an empty start would replace the saved document at the next save.
  const hit = await store.get(DOC_KEY);
  const doc = hit?.doc as
    | {
        items?: Array<{ key: string; list: LibraryFileRecord[] }>;
        ledger?: Array<{ k: string; v: ImportOutcome }>;
        calendar?: CalendarEntry[];
        schemes?: CompiledScheme[];
        hashes?: unknown;
      }
    | undefined;
  restoreEach("library items", doc?.items, (it) => libraryItems.set(it.key, it.list.map(record => ({ ...record, versionId: record.versionId ?? "default" }))), log);
  restoreEach("imports", doc?.ledger, (l) => importLedger.set(l.k, { ...l.v, versionId: l.v.versionId ?? "default" }), log);
  restoreEach("calendar entries", doc?.calendar, (c) => calendarEntries.set(c.itemKey, c), log);
  // The built-in default is a fallback. An administrator can edit it like any other scheme.
  for (const s of doc?.schemes ?? []) {
    try {
      schemes.set(s.name, { name: s.name, episodeTemplate: validateRenameTemplate(s.episodeTemplate),
        movieTemplate: validateRenameTemplate(s.movieTemplate) });
    } catch { /* Ignore a corrupt saved scheme without dropping the remaining ones. */ }
  }
  if (Array.isArray(doc?.hashes)) for (const entry of doc.hashes) {
    if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") hashCache.set(entry[0], entry[1]);
  }
}

/**
 * Test-only fault injection. When TANTALAR_FAULT is set, the named fault
 * fires once at the matching point in the import path. Production runs
 * never set it, so behavior is unchanged.
 */
function injectFault(name: string, stagingPath = ""): void {
  const cfg = process.env.TANTALAR_FAULT;
  if (cfg !== name) return;
  delete process.env.TANTALAR_FAULT;
  // The import passes its own unique staging path; the armed path is a fallback.
  const target = stagingPath || process.env.TANTALAR_FAULT_PATH || "";
  switch (name) {
    case "short-copy": {
      // Simulate a truncated staged copy: shrink it after the copy step.
      if (target && existsSync(target)) truncateSync(target, 1);
      break;
    }
    case "corrupt-copy": {
      // Same size as the source but different bytes: defeats size checks,
      // forcing the staged-hash verification to catch it.
      if (target && existsSync(target)) {
        const buf = readFileSync(target);
        buf[0] = buf[0] === 0x58 ? 0x59 : 0x58; // flip one byte, keep length
        writeFileSync(target, buf);
      }
      break;
    }
    case "swap-fail":
      // Failure between staging and swap-in (e.g. rename fails).
      throw new ImportError("io_error", "injected swap failure between staging and swap-in");
    default:
      break;
  }
}

interface ImportOutcome {
  readonly versionId: string;
  readonly itemKey: string;
  readonly destinationPath: string;
  readonly method: ImportMethod;
  readonly sourceHash: string;
  readonly upgraded: boolean;
  readonly replacedPath?: string;
}

interface PlannedImport {
  readonly review: ImportPlan;
  readonly root: string;
  readonly existing?: LibraryFileRecord;
  readonly deduplicatedOutcome?: ImportOutcome;
  readonly persistDeduplication: boolean;
}

/** True when `child` resolves inside `root` (both already realpaths). */
function isInside(root: string, child: string): boolean {
  return child === root || child.startsWith(root + sep);
}

/** Resolve without following symlinks for the final component. */
function assertInsideRoot(p: string, roots: readonly string[], what: string): string {
  const abs = pathResolve(p);
  let realParent: string;
  try {
    realParent = realpathSync(dirname(abs));
  } catch {
    throw new ImportError("outside_root", `${what}: parent directory does not exist`);
  }
  const realPath = join(realParent, basename(abs));
  if (!roots.some((r) => isInside(r, realPath)))
    throw new ImportError("outside_root", `${what} outside configured roots: ${abs}`);
  return abs;
}

function rejectSymlink(p: string): void {
  try {
    if (lstatSync(p).isSymbolicLink())
      throw new ImportError("symlink_rejected", `symlinks rejected: ${p}`);
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError("io_error", `cannot stat ${p}`);
  }
}

function ensureRoots(config: Record<string, unknown>): void {
  const cfg = config as { importRoots?: unknown; sourceRoots?: unknown };
  const imports = Array.isArray(cfg.importRoots) ? cfg.importRoots.filter((r): r is string => typeof r === "string" && r.length > 0).map(r => realpathSync(r)) : [...importRoots];
  const sources = Array.isArray(cfg.sourceRoots) ? cfg.sourceRoots.filter((r): r is string => typeof r === "string" && r.length > 0).map(r => realpathSync(r)) : [...sourceRoots];
  if (Array.isArray(cfg.importRoots)) {
    importRoots.length = 0;
    importRoots.push(...imports);
  }
  if (Array.isArray(cfg.sourceRoots)) {
    sourceRoots.length = 0;
    sourceRoots.push(...sources);
  }
}

function renderFor(req: Record<string, unknown>, scheme: CompiledScheme): string {
  const kind = req.kind === "movie" ? "movie" : "series";
  const template = validateRenameTemplate(kind === "movie" ? scheme.movieTemplate : scheme.episodeTemplate);
  const season = typeof req.season === "number" ? String(Math.trunc(req.season)) : "00";
  const episode = typeof req.episode === "number" ? String(Math.trunc(req.episode)) : "00";
  const values: Record<string, string> = {
    series: String(req.series ?? req.title ?? "Unknown"),
    title: String(req.title ?? "Unknown"),
    season,
    seasonPad2: season.padStart(2, "0"),
    episode,
    episodePad2: episode.padStart(2, "0"),
    year: typeof req.year === "number" ? String(Math.trunc(req.year)) : "",
    quality: String(req.quality ?? "unknown"),
    codec: String(req.codec ?? ""),
    language: String(req.language ?? ""),
    group: String(req.releaseGroup ?? ""),
    edition: String(req.edition ?? ""),
  };
  return renderTemplate(template, values);
}

function normalizeImportMode(value: unknown): ImportMode {
  if (value === undefined || value === "automatic") return "automatic";
  if (value === "copy") return "copy";
  throw new ImportError("invalid_mode", "mode must be automatic or copy");
}

/** Resolve the existing path prefix without creating the destination tree. */
function plannedDestinationPath(root: string, candidate: string): string {
  const absolute = pathResolve(candidate);
  if (!isInside(root, absolute)) {
    throw new ImportError("path_escape", "destination escapes the library root");
  }
  let existingParent = dirname(absolute);
  while (!existsSync(existingParent)) {
    const parent = dirname(existingParent);
    if (parent === existingParent) throw new ImportError("outside_root", "destination parent cannot be resolved");
    existingParent = parent;
  }
  const resolvedParent = realpathSync(existingParent);
  if (!isInside(root, resolvedParent)) {
    throw new ImportError("path_escape", "resolved destination escapes the library root");
  }
  const destination = join(resolvedParent, relative(existingParent, absolute));
  if (!isInside(root, destination)) {
    throw new ImportError("path_escape", "resolved destination escapes the library root");
  }
  return destination;
}

/** dev:ino of a path, or null when it cannot be stated. */
function inodeOf(path: string): string | null {
  try {
    const info = lstatSync(path, { bigint: true });
    return info.isFile() ? `${info.dev}:${info.ino}` : null;
  } catch { return null; }
}

async function hashExisting(path: string, reportProgress?: ReportProgress): Promise<string> {
  const progress = new ProgressTracker(reportProgress);
  if (!hashCache.lookup(path)) progress.start("hashing", statSync(path).size);
  return hashWithCache(path, hashCache, progress);
}

/** Source facts that detect a change while the import reads the file. */
interface SourceState { readonly dev: bigint; readonly ino: bigint; readonly size: bigint; readonly mtimeNs: bigint }

function sourceState(path: string): SourceState {
  const info = statSync(path, { bigint: true });
  return { dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs };
}

/**
 * Import identity of a new hardlink, in place of a hash of its bytes. Both names
 * share the bytes, so reading them proves nothing. Without ctime, which link(2) changes.
 */
function hardlinkIdentity(source: SourceState): string {
  return createHash("sha256").update(`hardlink:${source.dev}:${source.ino}:${source.size}:${source.mtimeNs}`).digest("hex");
}

function sharesInode(path: string, source: SourceState): boolean {
  try {
    const info = lstatSync(path, { bigint: true });
    return info.dev === source.dev && info.ino === source.ino;
  } catch { return false; }
}

function assertSourceUnchanged(path: string, before: SourceState): void {
  const now = sourceState(path);
  if (now.dev !== before.dev || now.ino !== before.ino || now.size !== before.size || now.mtimeNs !== before.mtimeNs) {
    throw new ImportError("io_error", "Source file changed during import.");
  }
}

/** Request facts that need no content reads. */
interface PreparedImport {
  readonly payload: Record<string, unknown>;
  readonly itemKey: string;
  readonly versionId: string;
  readonly quality: string;
  readonly title: string;
  readonly mode: ImportMode;
  readonly scheme: string;
  readonly sourcePath: string;
  readonly source: SourceState;
  readonly root: string;
  readonly renderedPath: string;
  readonly target: string;
  readonly catalogAuthoritative: boolean;
  readonly existingPath: unknown;
  /** Epoch ms before this attempt reads any content. Hashes read later are cached only for settled files. */
  readonly readStartedAt: number;
}

function prepareImport(payload: Record<string, unknown>): PreparedImport {
  if (importRoots.length === 0) throw new ImportError("outside_root", "no import roots configured");
  const readStartedAt = Date.now();
  const sourceInput = String(payload.sourcePath ?? "");
  if (!sourceInput) throw new ImportError("io_error", "sourcePath required");
  const itemKey = String(payload.itemKey ?? "");
  if (!itemKey) throw new ImportError("io_error", "itemKey required");
  const versionId = String(payload.versionId ?? "default");
  const quality = String(payload.quality ?? "unknown");
  const title = String(payload.title ?? "");
  if (!title) throw new ImportError("io_error", "title required");
  const mode = normalizeImportMode(payload.mode);

  const sourcePath = assertInsideRoot(sourceInput, [...importRoots, ...sourceRoots], "source");
  rejectSymlink(sourcePath);
  const sourceStat = statSync(sourcePath);
  if (!sourceStat.isFile()) throw new ImportError("io_error", "source must be a regular file");
  const source = sourceState(sourcePath);

  const scheme = String(payload.scheme ?? "default");
  const compiledScheme = schemes.get(scheme);
  if (!compiledScheme) throw new ImportError("invalid_template", `unknown scheme ${scheme}`);
  const requestedRoot = typeof payload.destinationRoot === "string" ? realpathSync(payload.destinationRoot) : importRoots[0]!;
  if (!importRoots.includes(requestedRoot)) {
    throw new ImportError("outside_root", "destinationRoot is not a configured import root");
  }
  const versionName = versionId === "default" ? "" : sanitizeName(String(payload.versionName ?? versionId));
  const renderedPath = join(requestedRoot, renderFor(payload, compiledScheme))
    + (versionName ? ` - ${versionName}` : "") + extname(sourcePath);
  // Check new destinations before reading a potentially multi-gigabyte source.
  // Existing files can still satisfy an idempotent retry without a write.
  const target = plannedDestinationPath(requestedRoot, renderedPath);
  if (!existsSync(target) || lstatSync(target).size !== sourceStat.size) {
    let parent = dirname(target);
    while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
    try { accessSync(parent, constants.W_OK | constants.X_OK); }
    catch { throw new ImportError("io_error", `Import destination is not writable: ${parent}`); }
  }
  // Kernel imports name the installed catalog file, or null when this version is empty.
  const catalogAuthoritative = Object.hasOwn(payload, "existingPath");
  const existingPath = typeof payload.existingPath === "string" && !existsSync(payload.existingPath) ? null : payload.existingPath;
  return {
    payload, itemKey, versionId, quality, title, mode, scheme, sourcePath, source,
    root: requestedRoot, renderedPath, target, catalogAuthoritative, existingPath, readStartedAt,
  };
}

/**
 * A fresh import has no destination file, no installed file and no ledger
 * entry that could redirect it, so it can hash while it copies.
 */
function isFreshImport(prep: PreparedImport): boolean {
  if (pathExists(prep.target)) return false;
  if (prep.catalogAuthoritative) return typeof prep.existingPath !== "string";
  if (libraryItems.get(prep.itemKey)?.some(record => record.versionId === prep.versionId)) return false;
  for (const outcome of importLedger.values()) {
    if (outcome.itemKey === prep.itemKey && outcome.versionId === prep.versionId) return false;
  }
  return true;
}

function assertNotOtherVersion(destinationPath: string, itemKey: string, versionId: string): void {
  // The history keeps the path of a deleted file. Only a file that exists can block its path.
  if (!pathExists(destinationPath)) return;
  for (const records of libraryItems.values()) for (const record of latestVersion(records)) {
    if (record.destinationPath === destinationPath && (record.itemKey !== itemKey || record.versionId !== versionId)) {
      throw new ImportError("collision", "destination belongs to another media version");
    }
  }
}

/**
 * Hash the source and, when needed, the destination. Reviews always hash an
 * occupied destination. Execution reads it only when the sizes are equal:
 * a different size already proves different content.
 */
async function planImport(prep: PreparedImport, progress: ProgressTracker, needDestinationHash: boolean): Promise<PlannedImport> {
  const { payload, itemKey, versionId, quality, title, mode, scheme, sourcePath, renderedPath, catalogAuthoritative, existingPath } = prep;
  const requestedRoot = prep.root;
  const hashesDestination = (path: string): boolean => {
    try {
      const info = lstatSync(path);
      return info.isFile() && (needDestinationHash || BigInt(info.size) === prep.source.size);
    } catch { return false; }
  };
  // One hashing phase with a fixed total. The destination depends on the
  // source hash, so count the largest candidate; only one is read.
  let destinationBytes = 0;
  for (const outcome of [{ destinationPath: renderedPath }, ...importLedger.values()]) {
    const candidate = outcome.destinationPath;
    const own = candidate === renderedPath || ("itemKey" in outcome && outcome.itemKey === itemKey && outcome.versionId === versionId
      && (!catalogAuthoritative || candidate === existingPath));
    if (own && hashesDestination(candidate) && !hashCache.lookup(candidate)) destinationBytes = Math.max(destinationBytes, lstatSync(candidate).size);
  }
  // A retry of a hardlink import finds its own link at the destination and needs no read. Both names share the
  // bytes, so the result keeps its first hash, also when a download client gave the file another time.
  const linked = [...importLedger.values()].findLast(outcome => outcome.itemKey === itemKey && outcome.versionId === versionId
    && sharesInode(!catalogAuthoritative || outcome.destinationPath === existingPath ? outcome.destinationPath : renderedPath, prep.source));
  const sourceBytes = linked || hashCache.lookup(sourcePath) ? 0 : Number(prep.source.size);
  if (sourceBytes + destinationBytes > 0) progress.start("hashing", sourceBytes + destinationBytes);
  const sourceHash = linked ? linked.sourceHash : await hashWithCache(sourcePath, hashCache, progress);
  const recorded = importLedger.get(ledgerKey(itemKey, versionId, sourceHash));
  const prior = !catalogAuthoritative || recorded?.destinationPath === existingPath ? recorded : undefined;
  const destinationPath = plannedDestinationPath(requestedRoot, prior?.destinationPath ?? renderedPath);
  let destinationHash: string | null = null;
  let destinationDiffers = false;
  if (pathExists(destinationPath)) {
    rejectSymlink(destinationPath);
    const destinationStat = statSync(destinationPath);
    if (!destinationStat.isFile()) throw new ImportError("collision", "destination is not a regular file");
    if (hashesDestination(destinationPath)) {
      // A hardlinked import shares the source inode, whose bytes were just hashed.
      const sourceNow = statSync(sourcePath);
      const sameInode = destinationStat.dev === sourceNow.dev && destinationStat.ino === sourceNow.ino;
      destinationHash = sameInode ? sourceHash : await hashWithCache(destinationPath, hashCache, progress);
    } else {
      destinationDiffers = true;
    }
  }

  const records = libraryItems.get(itemKey)?.filter(record => record.versionId === versionId);
  const existing = catalogAuthoritative
    ? records?.findLast(record => record.destinationPath === existingPath)
    : records?.at(-1);
  if (typeof existingPath === "string" && !existing) {
    throw new ImportError("io_error", "The catalog's existing file was not registered.");
  }
  assertNotOtherVersion(destinationPath, itemKey, versionId);
  const occupiedByOther = destinationDiffers || (destinationHash !== null && destinationHash !== sourceHash);
  if (occupiedByOther && (!existing || existing.destinationPath !== destinationPath)) {
    throw new ImportError("collision", "destination is occupied by another file");
  }
  const deduplicatedOutcome = prior ?? (destinationHash === sourceHash
    ? {
        itemKey,
        versionId,
        destinationPath,
        method: existing?.method ?? "copy",
        sourceHash,
        upgraded: false,
      }
    : undefined);
  if (existing && !deduplicatedOutcome && !payload.force) {
    const rank = ["480p", "720p", "1080p", "2160p"];
    const currentIndex = rank.indexOf(existing.quality);
    const nextIndex = rank.indexOf(quality);
    if (currentIndex >= 0 && nextIndex >= 0 && nextIndex <= currentIndex) {
      throw new ImportError("collision", `existing ${existing.quality} is not worse than ${quality}`);
    }
  }

  const kind = payload.kind === "movie" ? "movie" : "series";
  const action: ImportPlan["action"] = deduplicatedOutcome ? "deduplicate" : existing ? "upgrade" : "import";
  const publicPlan: Omit<ImportPlan, "fingerprint"> = {
    itemKey,
    versionId,
    sourcePath,
    destinationPath,
    sourceHash,
    quality,
    title,
    kind,
    ...(typeof payload.series === "string" ? { series: payload.series } : {}),
    ...(typeof payload.season === "number" && Number.isFinite(payload.season) ? { season: Math.trunc(payload.season) } : {}),
    ...(typeof payload.episode === "number" && Number.isFinite(payload.episode) ? { episode: Math.trunc(payload.episode) } : {}),
    ...(typeof payload.year === "number" && Number.isFinite(payload.year) ? { year: Math.trunc(payload.year) } : {}),
    scheme,
    ...(typeof payload.codec === "string" ? { codec: payload.codec } : {}),
    ...(typeof payload.language === "string" ? { language: payload.language } : {}),
    ...(typeof payload.releaseGroup === "string" ? { releaseGroup: payload.releaseGroup } : {}),
    ...(typeof payload.edition === "string" ? { edition: payload.edition } : {}),
    mode,
    action,
  };
  // Only reviews and reviewed imports compare fingerprints; both always hash an occupied destination.
  const fingerprint = createHash("sha256").update(JSON.stringify({
    plan: publicPlan,
    destinationHash,
    existing: existing ? {
      destinationPath: existing.destinationPath,
      quality: existing.quality,
      sourceHash: existing.sourceHash,
    } : null,
  })).digest("hex");
  return {
    review: { ...publicPlan, fingerprint },
    root: requestedRoot,
    ...(existing ? { existing } : {}),
    ...(deduplicatedOutcome ? { deduplicatedOutcome } : {}),
    persistDeduplication: Boolean(deduplicatedOutcome && !prior),
  };
}

/**
 * Put the source bytes at `staging`: a hardlink when automatic mode allows
 * it, else one streamed pass that copies and hashes. `knownHash` comes from
 * a plan that already read the source; a copy must reproduce it. A new hardlink
 * is not read, unless strict verification asks for it.
 */
async function stageSource(
  src: string,
  staging: string,
  mode: ImportMode,
  before: SourceState,
  progress: ProgressTracker,
  onCreated: () => void,
  strict: boolean,
  knownHash?: string,
): Promise<{ method: ImportMethod; hash: string }> {
  const size = Number(before.size);
  if (mode === "automatic") {
    // Look up before linking: link(2) changes the inode ctime.
    const cached = knownHash ?? (strict ? hashCache.lookup(src) : undefined);
    if (tryHardlink(src, staging)) {
      onCreated();
      let hash = cached;
      if (!hash && strict) {
        progress.start("hashing", size);
        hash = await hashFile(staging, progress);
      }
      if (!hash) {
        // A name for bytes that this process cannot read must not reach the library.
        accessSync(staging, constants.R_OK);
        hash = hardlinkIdentity(before);
      }
      assertSourceUnchanged(src, before);
      return { method: "hardlink", hash };
    }
  }
  ensureFreeSpace(dirname(staging), size);
  progress.start("copying", size);
  const copied = await copyWithHash(src, staging, progress, onCreated);
  assertSourceUnchanged(src, before);
  if (copied.bytes !== size) throw new ImportError("io_error", "partial copy detected (size mismatch)");
  if (knownHash && copied.hash !== knownHash) throw new ImportError("io_error", "staged copy verification failed");
  return { method: "copy", hash: copied.hash };
}

function correlation(payload: Record<string, unknown>): { correlationId: string } | undefined {
  return typeof payload.correlationId === "string" ? { correlationId: payload.correlationId } : undefined;
}

/**
 * Stage, verify and publish one file. The destination appears only as a
 * complete, verified file: new files through a no-clobber link or rename,
 * upgrades through an atomic rename after the old bytes are preserved.
 */
async function placeImport(
  prep: PreparedImport,
  root: string,
  dest: string,
  progress: ProgressTracker,
  existing?: LibraryFileRecord,
  knownHash?: string,
): Promise<ImportOutcome & { deduplicated: boolean }> {
  const { payload, itemKey, versionId, quality, mode, sourcePath: src } = prep;
  const corr = correlation(payload);
  await emitFn?.(EventTypes.ImportStarted, { itemKey, sourcePath: src, quality }, corr);

  // Upgrade safety: the only good copy is never deleted before replacement verification.
  // A unique staging name per attempt: cleanup removes only the file this attempt created.
  const staging = join(dirname(dest), `.tantalar-import-${randomUUID()}.${existing ? "upgrade-staging" : "partial"}`);
  // dev:ino of the staging file this attempt created. Rollback removes the name only while it still holds that inode.
  let created: string | null = null;
  let published = false;
  let preserved: Awaited<ReturnType<typeof preserveReplacedFile>> | undefined;
  let firstCreated: string | undefined;
  try {
    // Create the destination directory tree first, then verify containment
    // against real paths so a symlinked segment cannot escape.
    firstCreated = mkdirSync(dirname(dest), { recursive: true });
    if (plannedDestinationPath(root, dest) !== dest) {
      throw new ImportError("path_escape", "resolved destination changed after review");
    }
    const { method, hash } = await stageSource(src, staging, mode, prep.source, progress, () => { created = inodeOf(staging); }, payload.strictVerification === true, knownHash);
    injectFault("short-copy", staging);
    injectFault("corrupt-copy", staging);
    if (statSync(staging).size !== Number(prep.source.size)) {
      throw new ImportError("io_error", existing ? "partial staged copy (size mismatch)" : "partial copy detected (size mismatch)");
    }
    // Upgrades always read the staged bytes back before they replace a file.
    // New copies do so on request. A hardlink shares the source inode.
    if (existing || (method === "copy" && payload.strictVerification === true)) {
      progress.start("verifying", Number(prep.source.size));
      if (await hashFile(staging, progress) !== hash) throw new ImportError("io_error", "staged copy verification failed");
    }
    injectFault("swap-fail");
    if (existing) {
      const replacedPath = existing.destinationPath;
      preserved = await preserveReplacedFile(root, replacedPath, progress);
      if (replacedPath === dest && !preserved.moved) renameSync(staging, dest); // atomic swap-in of verified new bytes
      else publishNoClobber(staging, dest);
      published = true;
      // Only now remove superseded copies that are NOT this destination.
      // A moved file is already gone, and its old name can be an alias of the new one.
      if (replacedPath !== dest && !preserved.moved) {
        try {
          unlinkSync(replacedPath);
        } catch {
          /* best effort; history keeps the record */
        }
      }
    } else {
      publishNoClobber(staging, dest);
      published = true;
    }

    const rec: LibraryFileRecord = {
      itemKey,
      versionId,
      destinationPath: dest,
      method,
      quality,
      sourceHash: hash,
      importedAt: new Date().toISOString(),
    };
    // Another title recorded this path before its file was deleted. The path now belongs to this item.
    for (const [key, records] of libraryItems) {
      const kept = records.filter(record => record.destinationPath !== dest || (record.itemKey === itemKey && record.versionId === versionId));
      if (kept.length === records.length) continue;
      if (kept.length) libraryItems.set(key, kept); else libraryItems.delete(key);
    }
    for (const [key, recorded] of [...importLedger]) {
      if (recorded.destinationPath === dest && (recorded.itemKey !== itemKey || recorded.versionId !== versionId)) importLedger.delete(key);
    }
    const list = libraryItems.get(itemKey) ?? [];
    list.push(rec);
    libraryItems.set(itemKey, list);

    const outcome: ImportOutcome = {
      itemKey,
      versionId,
      destinationPath: dest,
      method,
      sourceHash: hash,
      upgraded: Boolean(existing),
      ...(existing ? { replacedPath: existing.destinationPath } : {}),
    };
    importLedger.set(ledgerKey(itemKey, versionId, hash), outcome);
    // A retry of this import then needs no reads of a settled source or of
    // the copy this attempt wrote. A hardlink shares the source inode, and
    // link(2) just changed its ctime, so neither name is cached for it.
    if (method === "copy") {
      hashCache.remember(src, hash, prep.readStartedAt);
      hashCache.rememberPublished(dest, hash);
    }
    await persist();

    if (existing) {
      await emitFn?.(
        EventTypes.UpgradeReplaced,
        { itemKey, old: existing.destinationPath, new: dest, oldQuality: existing.quality, quality },
        corr,
      );
    }
    await emitFn?.(
      EventTypes.ImportCompleted,
      {
        itemKey, destinationPath: dest, method, upgraded: outcome.upgraded,
        title: payload.title, quality, libraryId: payload.libraryId, libraryName: payload.libraryName,
      },
      corr,
    );
    return { ...outcome, deduplicated: false };
  } catch (err) {
    // Rollback: put the original file back when it is in the recycle bin,
    // then remove staged leftovers.
    if (!published) {
      try { preserved?.undo(); } catch { /* The recycle bin keeps the original file. */ }
      if (created !== null && inodeOf(staging) === created) removeQuietly(staging);
      // Remove only the empty directories this attempt created; rmdir refuses non-empty ones.
      for (let path = dirname(dest); firstCreated && isInside(firstCreated, path); path = dirname(path)) {
        try { rmdirSync(path); } catch { break; }
        if (path === firstCreated) break;
      }
    }
    await emitFn?.(EventTypes.ImportFailed, { itemKey, sourcePath: src, error: (err as Error).message }, corr);
    throw err;
  }
}

async function doImport(payload: Record<string, unknown>, progress: ProgressTracker): Promise<ImportOutcome & { deduplicated: boolean }> {
  const prep = prepareImport(payload);
  const suppliedFingerprint = payload.reviewFingerprint;
  // Reviewed imports revalidate the full plan before any mutation.
  if (suppliedFingerprint === undefined && isFreshImport(prep)) {
    assertNotOtherVersion(prep.target, prep.itemKey, prep.versionId);
    return placeImport(prep, prep.root, prep.target, progress);
  }
  const planned = await planImport(prep, progress, suppliedFingerprint !== undefined);
  const { review, root, existing, deduplicatedOutcome, persistDeduplication } = planned;
  if (suppliedFingerprint !== undefined && suppliedFingerprint !== review.fingerprint) {
    throw new ImportError("review_stale", "import review changed; review again");
  }

  const { itemKey, versionId, destinationPath: dest, sourceHash: hash } = review;
  if (deduplicatedOutcome) {
    if (persistDeduplication) {
      importLedger.set(ledgerKey(itemKey, versionId, hash), deduplicatedOutcome);
      await persist();
    }
    return { ...deduplicatedOutcome, sourceHash: deduplicatedOutcome.sourceHash ?? hash, deduplicated: true };
  }
  return placeImport(prep, root, dest, progress, existing, hash);
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  async mount(ctx) {
    emitFn = async (type, payload, opts) => ctx.emit(type, payload, opts);
    store = ctx.storage ?? null;
    ensureRoots(ctx.config);
    await restore(ctx.log);
    ctx.log("info", "library importer mounted");
  },
  unmount(ctx) {
    emitFn = null;
    store = null;
    ctx.log("info", "library importer unmounted");
  },
  handlers: {
    // reportProgress is the agreed optional third argument; older SDKs omit it.
    [IMPORTER_CAPABILITY]: async (operation: string, payload: Record<string, unknown>, reportProgress?: ReportProgress) => {
      switch (operation) {
        case "configure-roots":
          ensureRoots(payload);
          return { configured: true };
        case "set-scheme": {
          const name = String(payload.name ?? "");
          if (!name) throw new ImportError("invalid_template", "scheme name required");
          const ep = validateRenameTemplate(String(payload.episodeTemplate ?? ""));
          const mv = validateRenameTemplate(String(payload.movieTemplate ?? ""));
          schemes.set(name, { name, episodeTemplate: ep, movieTemplate: mv });
          await persist();
          return { set: name };
        }
        case "list-schemes":
          return { schemes: [...schemes.values()], roots: [...importRoots] };
        case "preview-rename": {
          // Live preview of the output path for a candidate scheme
          // and item without touching disk. Throws on an invalid template so
          // invalid schemes can never be saved by the caller.
          const kind = payload.kind === "movie" ? "movie" : "series";
          const schemeName = String(payload.scheme ?? "default");
          const scheme = schemes.get(schemeName);
          if (!scheme) throw new ImportError("invalid_template", `unknown scheme ${schemeName}`);
          const episodeTemplate = validateRenameTemplate(
            typeof payload.episodeTemplate === "string" ? payload.episodeTemplate : scheme.episodeTemplate,
          );
          const movieTemplate = validateRenameTemplate(
            typeof payload.movieTemplate === "string" ? payload.movieTemplate : scheme.movieTemplate,
          );
          const rel = renderFor({ ...payload, kind }, { name: schemeName, episodeTemplate, movieTemplate });
          const ext = typeof payload.ext === "string" && payload.ext ? payload.ext : ".mkv";
          const root = typeof payload.destinationRoot === "string" ? realpathSync(payload.destinationRoot) : importRoots[0] ?? "(no import root configured)";
          if (payload.destinationRoot && !importRoots.includes(root)) throw new Error("Unknown library root.");
          const versionName = kind === "movie" && String(payload.versionId ?? "default") !== "default"
            ? sanitizeName(String(payload.versionName ?? payload.versionId)) : "";
          const relativePath = `${rel}${versionName ? ` - ${versionName}` : ""}${ext}`;
          return { path: `${root}/${relativePath}`, relativePath, scheme: schemeName, kind };
        }
        case "rename-plan": {
          // Bulk review — re-render every imported item under a
          // candidate scheme and report which destinations would change.
          // Nothing moves; the result is reviewable before any bulk change.
          const schemeName = String(payload.scheme ?? "default");
          const scheme = schemes.get(schemeName);
          if (!scheme) throw new ImportError("invalid_template", `unknown scheme ${schemeName}`);
          const root = importRoots[0];
          if (!root) throw new ImportError("invalid_template", "no import root configured");
          const plan: Array<{ itemKey: string; versionId: string; currentPath: string; newPath: string; changes: boolean; error?: string }> = [];
          const versionNames = payload.versionNames as Record<string, string> | undefined;
          for (const [itemKey, records] of libraryItems) {
            for (const last of latestVersion(records)) {
              if (!existsSync(last.destinationPath)) continue;
              const kind = itemKey.startsWith("movie") ? "movie" : "series";
              const title = itemKey.split(":").slice(1).join(":") || itemKey;
              let newPath = last.destinationPath, error: string | undefined;
              try {
                const rel = renderFor({ kind, title, series: title, quality: last.quality }, scheme);
                const currentRoot = [...importRoots].sort((a, b) => b.length - a.length).find(value => last.destinationPath.startsWith(value + sep));
                if (!currentRoot) throw new Error("File is outside the configured library roots.");
                const versionName = kind === "movie" && last.versionId !== "default" ? versionNames?.[last.versionId] : "";
                if (kind === "movie" && last.versionId !== "default" && !versionName) throw new Error("Version profile is unavailable. Restore the profile, then rename the file in Media > Matching > Rename.");
                newPath = join(currentRoot, rel) + (versionName ? ` - ${sanitizeName(versionName)}` : "") + extname(last.destinationPath);
              } catch (err) {
                error = (err as Error).message;
              }
              plan.push({ itemKey, versionId: last.versionId, currentPath: last.destinationPath, newPath, changes: !error && newPath !== last.destinationPath, ...(error ? { error } : {}) });
            }
          }
          const destinations = new Map<string, typeof plan>();
          for (const item of plan) {
            if (item.error) continue;
            const group = destinations.get(item.newPath) ?? [];
            group.push(item); destinations.set(item.newPath, group);
          }
          for (const group of destinations.values()) if (group.length > 1) {
            for (const item of group) { item.error = "Two files map to the same destination."; item.changes = false; }
          }
          plan.sort((a, b) => a.itemKey.localeCompare(b.itemKey));
          return { scheme: schemeName, total: plan.length, changed: plan.filter((p) => p.changes).length, plan };
        }
        case "recycle-preview": {
          // A copy: the list of roots can change while a disk wakes.
          const roots = importRoots.filter(root => !payload.root || root === payload.root);
          if (payload.root && roots.length !== 1) throw new Error("Unknown library root.");
          return { entries: (await recycleEntries(roots, Number(payload.days ?? 7))).map(({ directory: _directory, ...entry }) => entry) };
        }
        case "file-work-status": return { busy: pendingFileWork > 0 };
        case "set-file-version": {
          const deadlineAt = performance.now() + recoveryWaitMs(payload.waitMs);
          if (payload.recovery) {
            if (!Number.isFinite(deadlineAt) || !await waitForFileWork(deadlineAt)) return { busy: true };
          } else if (pendingFileWork) return { busy: true };
          return queueFileWork(async () => {
            if (payload.recovery && performance.now() >= deadlineAt) return { busy: true };
            const path = String(payload.path ?? "");
            const versionId = String(payload.versionId ?? "");
            if (!path || !versionId) throw new Error("File path and version are required.");
            const previousItems = new Map(libraryItems);
            const previousLedger = new Map(importLedger);
            let updated = 0;
            try {
              for (const [key, records] of libraryItems) {
                libraryItems.set(key, records.map(record => {
                  if (record.destinationPath !== path) return record;
                  updated++;
                  return { ...record, versionId };
                }));
              }
              for (const [key, outcome] of [...importLedger]) {
                if (outcome.destinationPath !== path) continue;
                importLedger.delete(key);
                importLedger.set(ledgerKey(outcome.itemKey, versionId, outcome.sourceHash), { ...outcome, versionId });
              }
              await persist(true);
              return { updated };
            } catch (error) {
              libraryItems.clear();
              for (const [key, records] of previousItems) libraryItems.set(key, records);
              importLedger.clear();
              for (const [key, outcome] of previousLedger) importLedger.set(key, outcome);
              throw error;
            }
          });
        }
        case "register-existing": {
          return queueFileWork(async () => {
            const itemKey = String(payload.itemKey ?? "");
            if (!itemKey) throw new Error("Missing media identity.");
            const versionId = String(payload.versionId ?? "default");
            if (!existsSync(String(payload.path))) return { registered: false };
            const path = assertInsideRoot(String(payload.path), importRoots, "existing file");
            if (libraryItems.get(itemKey)?.filter(record => record.versionId === versionId).at(-1)?.destinationPath === path) return { registered: false };
            rejectSymlink(path);
            if (!statSync(path).isFile()) throw new Error("Existing media is not a file.");
            const record: LibraryFileRecord = { itemKey, versionId, destinationPath: path, quality: String(payload.quality ?? "unknown"), method: "copy", sourceHash: await hashExisting(path, reportProgress), importedAt: new Date().toISOString() };
            libraryItems.set(itemKey, [...(libraryItems.get(itemKey) ?? []), record]);
            await persist();
            return { registered: true };
          });
        }
        case "holds-import": {
          // Does this file still have the bytes of that import? The answer needs no read: a hardlink keeps its identity, and
          // the hash of a copy is known until the file changes. False also means that nothing proves it.
          const path = String(payload.path ?? ""), hash = String(payload.sourceHash ?? "");
          try { return { holds: hardlinkIdentity(sourceState(path)) === hash || hashCache.lookup(path) === hash }; }
          catch { return { holds: false }; }
        }
        case "rename-file": {
          const deadlineAt = performance.now() + recoveryWaitMs(payload.waitMs);
          if (payload.recovery) {
            if (!Number.isFinite(deadlineAt) || !await waitForFileWork(deadlineAt)) return { busy: true };
          } else if (payload.refuseBusy && pendingFileWork) return { busy: true };
          return queueFileWork(async () => {
            if (payload.recovery && performance.now() >= deadlineAt) return { busy: true };
            const root = realpathSync(String(payload.root));
            if (!importRoots.includes(root)) throw new Error("Unknown library root.");
            const source = assertInsideRoot(String(payload.source), [root], "rename source");
            const destination = plannedDestinationPath(root, String(payload.destination));
            if (relative(root, destination).split(sep).includes(".tantalar-recycle")) throw new Error("Cannot rename media into the recycle bin.");
            const path = existsSync(source) ? source : destination;
            rejectSymlink(path);
            const info = statSync(path);
            const fingerprint = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
            if (!info.isFile() || fingerprint !== payload.fingerprint) throw new Error("File changed since preview. Create a new rename preview.");
            const createdDirectories: Array<{ path: string; fingerprint: string }> = [];
            if (payload.recovery && performance.now() >= deadlineAt) return { busy: true };
            if (source !== destination && existsSync(source)) {
              let moved = false;
              const firstCreated = mkdirSync(dirname(destination), { recursive: true });
              if (firstCreated) {
                for (let path = dirname(destination); ; path = dirname(path)) {
                  const directory = lstatSync(path);
                  createdDirectories.push({ path, fingerprint: `${directory.dev}:${directory.ino}` });
                  if (path === firstCreated) break;
                }
              }
              if (plannedDestinationPath(root, destination) !== destination) throw new Error("Rename destination changed.");
              // link is atomic and refuses an occupied destination. Retry can recover between link and unlink.
              if (existsSync(destination)) {
                rejectSymlink(destination);
                const target = statSync(destination);
                if (target.dev !== info.dev || target.ino !== info.ino) throw new Error("Rename destination already exists.");
                // Recovery requires two distinct directory entries. A case or folder
                // alias can resolve to the source even when other hard links exist.
                const from = statSync(dirname(source), { bigint: true });
                const to = statSync(dirname(destination), { bigint: true });
                if (from.dev === to.dev && from.ino === to.ino) {
                  const entries = readdirSync(dirname(destination));
                  if (basename(source) === basename(destination) || !entries.includes(basename(source)) || !entries.includes(basename(destination))) {
                    throw new Error("Both paths refer to the same directory entry. The file was left in place.");
                  }
                }
              } else {
                try { linkSync(source, destination); }
                catch (error) {
                  if (!linkUnsupported(error)) throw error;
                  // Without hard links, use a rename after a final check. A rename replaces an occupied destination.
                  if (pathExists(destination)) throw new Error("Rename destination already exists.");
                  renameSync(source, destination);
                  moved = true;
                }
              }
              if (!moved) unlinkSync(source);
            }
            for (const records of libraryItems.values()) for (let i = 0; i < records.length; i++) if (records[i]!.destinationPath === source) records[i] = { ...records[i]!, destinationPath: destination };
            for (const [key, outcome] of importLedger) if (outcome.destinationPath === source) importLedger.set(key, { ...outcome, destinationPath: destination });
            await persist();
            return { destination, createdDirectories };
          });
        }
        case "recycle-file": {
          // A reviewed duplicate goes to the recycle bin, never to a permanent delete.
          if (pendingFileWork) return { busy: true };
          return queueFileWork(async () => {
            const root = realpathSync(String(payload.root));
            if (!importRoots.includes(root)) throw new Error("Unknown library root.");
            const path = String(payload.path ?? "");
            const previousItems = new Map(libraryItems);
            const previousLedger = new Map(importLedger);
            const recycled = await recycleFile(root, path, String(payload.fingerprint ?? ""), { path: String(payload.keepPath ?? ""), fingerprint: String(payload.keepFingerprint ?? "") }, new ProgressTracker(reportProgress));
            let saved = false;
            try {
              // A ledger entry for a recycled path must not satisfy a later import.
              for (const [key, records] of libraryItems) {
                const kept = records.filter(record => record.destinationPath !== path);
                if (kept.length === records.length) continue;
                if (kept.length) libraryItems.set(key, kept); else libraryItems.delete(key);
              }
              for (const [key, outcome] of [...importLedger]) if (outcome.destinationPath === path) importLedger.delete(key);
              await persist(true);
              saved = true;
              recycled.finish();
            } catch (error) {
              libraryItems.clear();
              for (const [key, records] of previousItems) libraryItems.set(key, records);
              importLedger.clear();
              for (const [key, outcome] of previousLedger) importLedger.set(key, outcome);
              recycled.restore();
              if (saved) await persist();
              throw error;
            }
            return { recycled: true, entryId: recycled.id };
          });
        }
        case "recycle-cleanup": {
          return queueFileWork(() => {
            // A copy: the list of roots can change while a disk wakes.
            const roots = importRoots.filter(root => !payload.root || root === payload.root);
            if (payload.root && roots.length !== 1) throw new Error("Unknown library root.");
            return cleanupRecycleBin(roots, Number(payload.days ?? 7), Array.isArray(payload.entries) ? payload.entries : undefined);
          });
        }
        case "review-import":
          return (await planImport(prepareImport(payload), new ProgressTracker(reportProgress), true)).review;
        case "import": {
          return queueFileWork(() => doImport(payload, new ProgressTracker(reportProgress)));
        }
        case "library": {
          const out: Array<{ itemKey: string; versionId: string; path: string; quality: string; method: string; importedAt: string }> = [];
          for (const [key, records] of libraryItems) {
            for (const last of latestVersion(records)) out.push({
              itemKey: key,
              versionId: last.versionId,
              path: last.destinationPath,
              quality: last.quality,
              method: last.method,
              importedAt: last.importedAt,
            });
          }
          return { items: out };
        }
        case "history": {
          const key = String(payload.itemKey ?? "");
          const recs = libraryItems.get(key) ?? [];
          return {
            history: recs.map((r) => ({
              versionId: r.versionId,
              path: r.destinationPath,
              quality: r.quality,
              method: r.method,
              importedAt: r.importedAt,
            })),
          };
        }
        case "calendar": {
          // Calendar data derived from monitored media: callers register
          // monitored items via `register-monitored`; entries with dates.
          // The day where the server is (`TZ`), as in the series plugin.
          const at = new Date();
          const now = [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
          const all = [...calendarEntries.values()].sort((a, b) => a.date.localeCompare(b.date));
          const upcoming = payload.includePast ? all : all.filter((c) => c.date >= now);
          return { upcoming };
        }
        case "register-monitored": {
          const itemKey = String(payload.itemKey ?? "");
          const title = String(payload.title ?? "");
          const date = String(payload.date ?? "");
          const kind = payload.kind === "movie" ? "movie" : "series";
          if (!itemKey || !title || Number.isNaN(Date.parse(date)))
            throw new Error("itemKey, title, and ISO date required");
          calendarEntries.set(itemKey, { itemKey, kind, title, date: date.slice(0, 10) });
          await persist();
          return { registered: itemKey };
        }
        case "conformance-probe":
          return { ok: true };
        case "inject-fault": {
          // Test-only: arm the next single fault in this plugin process.
          const name = String(payload.name ?? "");
          if (!["short-copy", "corrupt-copy", "swap-fail"].includes(name))
            throw new Error(`unknown fault ${name}`);
          process.env.TANTALAR_FAULT = name;
          if (typeof payload.path === "string") process.env.TANTALAR_FAULT_PATH = payload.path;
          else delete process.env.TANTALAR_FAULT_PATH;
          return { armed: name };
        }
        default:
          throw new Error(`unknown operation ${operation}`);
      }
    },
  },
});

runPlugin(plugin);
