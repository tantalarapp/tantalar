/**
 * Core library management service.
 *
 * Decisions implemented here:
 *  - library removal NEVER deletes media files; deleting files requires the
 *    separate explicit `confirmDeleteMedia` call (removeMedia);
 *  - path containment and symlink safety fail closed: a root that resolves
 *    through a symlink, or a path escaping its root, is rejected;
 *  - cross-device copy/move behavior is explicit: validate() reports the
 *    filesystem identity (st_dev) of each root so operators can see which
 *    libraries live on another device from their import roots;
 *  - every mutation emits a traceable event with correlationId support;
 *  - catalog writes are idempotent by (sourceHash, destinationPath).
 */
import { VIDEO_EXTENSIONS } from "./video-extensions.js";
import { catalogIdentity, nameClaim } from "./catalog-identification.js";
import { parseFileEpisodes } from "./episode-resolution.js";
import { withoutArticle, withoutTags } from "./movie-evidence.js";
import { realpathSync, statSync, existsSync, unlinkSync } from "node:fs";
import { access, constants as fsConstants, lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, extname, isAbsolute, join, parse, relative, sep, resolve as pathResolve } from "node:path";
import { EventTypes, detectFileQuality, episodeKeysOf, formatEpisodeKey, parseEpisodeItemKey, seriesOfItemKey } from "@tantalar/contracts";
import {
  LibraryRepository,
  MediaCatalogRepository,
  type LibraryRecord,
  type MediaCatalogRecord,
  type PluginDocumentStore,
} from "@tantalar/db";
import type { EventBus } from "./events.js";
import { createLimit } from "./gate.js";

export class LibraryError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
    this.name = "LibraryError";
  }
}

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

/** True when `child` (already resolved) sits inside `root` (already real). */
function isInside(root: string, child: string): boolean {
  return child === root || child.startsWith(root + sep);
}

export interface ValidationIssue {
  readonly code:
    | "root_missing"
    | "root_not_directory"
    | "root_symlink"
    | "root_unreadable"
    | "path_missing"
    | "path_escape"
    | "cross_device";
  readonly detail: string;
}

export interface ValidationResult {
  readonly library: LibraryRecord;
  readonly ok: boolean;
  readonly issues: ValidationIssue[];
  /** st_dev of the library root, when it exists — cross-device visibility. */
  readonly device?: number;
  /** Access of the Tantalar process to the root folder, when the root exists. */
  readonly access?: LibraryAccess;
}

/**
 * What the server process may do in a library root. `write: false` is not an
 * issue: a read-only library still plays, but imports into it fail.
 * `writeBlockedBy` names the cause: a read-only mount (EROFS) or file permissions.
 */
export interface LibraryAccess {
  readonly read: boolean;
  readonly write: boolean;
  readonly writeBlockedBy?: "read_only_mount" | "permission";
}

/** Ask the kernel with access(2). This creates no file and reads no media. */
async function rootAccess(root: string): Promise<LibraryAccess> {
  const denied = async (mode: number): Promise<string | null> => {
    try {
      await access(root, mode);
      return null;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code ?? "UNKNOWN";
    }
  };
  const read = (await denied(fsConstants.R_OK | fsConstants.X_OK)) === null;
  const writeError = await denied(fsConstants.W_OK | fsConstants.X_OK);
  if (writeError === null) return { read, write: true };
  return { read, write: false, writeBlockedBy: writeError === "EROFS" ? "read_only_mount" : "permission" };
}

/** A video on the disk, in the folder of a library. */
export interface DiskFile { readonly path: string; readonly rootPath: string }

export interface LibraryServiceOptions {
  bus: EventBus;
  libraries: LibraryRepository;
  mediaCatalog: MediaCatalogRepository;
  /**
   * `scanFiles` lists every file that the running scan found, also files not catalogued yet.
   * `replaces` is the row of this file under its earlier name.
   */
  onCatalogUpsert?: (record: MediaCatalogRecord, library: LibraryRecord, scanning?: boolean, scanFiles?: readonly string[], replaces?: string) => Promise<void>;
  /** A scan reaches this unmatched file soon. Provider answers can be on their way before the scan needs them. */
  onScanAhead?: (record: MediaCatalogRecord, library: LibraryRecord) => void;
  /** Finish the scanned files that wait for a batch. Returns an error text for each file that failed. */
  onFilesScanned?: (libraryId: string) => Promise<string[]>;
  onScanEnd?: () => Promise<void>;
  onCatalogRemove?: (fileId: string) => Promise<void>;
  /** Rows that a completed scan removed because their files are deleted. `confirmed` is true when the user confirmed "Remove missing titles". */
  onFilesDeleted?: (deleted: readonly MediaCatalogRecord[], elsewhere: readonly DiskFile[], confirmed?: boolean) => Promise<void>;
  /** Facts that the last scan saved of a file. They show that a file with a new name has the same content. */
  savedMedia?: { size(fileId: string): number | undefined; same(fileId: string, path: string): Promise<boolean> };
  /** Keeps the notes of the last scan of each library (ScanNotes). Without it, each scan knows only the files that are there now. */
  documents?: Pick<PluginDocumentStore, "get" | "put" | "delete">;
  /** Measured duration of a file, such as from ffprobe. Without it, a file named as a sample stays in the catalog. */
  mediaDurationMs?: (path: string) => Promise<number | undefined>;
  /** Logger for skipped symlinks, disc images (.iso) and scan diagnostics. */
  log?: { info?(fields: object, message: string): void; warn?(fields: object, message: string): void };
}

/**
 * Live progress of a running scan. Memory only: the service writes nothing
 * to the database for each file. `discovering`: walking folders, `found`
 * grows. `cataloguing`: `checked` of `total` found files are processed.
 */
export interface LibraryScanProgress {
  readonly phase: "discovering" | "cataloguing";
  readonly found: number;
  readonly checked: number;
  readonly total: number | null;
}

type MutableScanProgress = { -readonly [K in keyof LibraryScanProgress]: LibraryScanProgress[K] };

export interface LibraryScanResult {
  readonly checked: number;
  readonly discovered: number;
  readonly existing: number;
  readonly missingRemoved: number;
  readonly skipped: number;
  readonly errors: string[];
  /** Set when the scan kept the records of missing files, because their disk can be absent. Also in `errors`. */
  readonly notice?: string;
  /**
   * Set when the scan kept the records of missing titles: one record of each title, and the mark of all the missing files.
   * A person can confirm that these files are gone.
   */
  readonly missing?: { readonly titles: readonly MediaCatalogRecord[]; readonly list: string };
}

const isVideoName = (name: string) => VIDEO_EXTENSIONS.has(extname(name).toLowerCase());

/** macOS writes resource forks as "._name" files, or in ".AppleDouble" folders. Each starts with this magic number. */
const APPLE_DOUBLE_MAGIC = Buffer.from([0x00, 0x05, 0x16, 0x07]);

const appleDoubleName = (name: string, directory: string) => name.startsWith("._") || basename(directory) === ".AppleDouble";

async function appleDouble(path: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, "r");
    const head = Buffer.alloc(4);
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    return bytesRead === 4 && head.equals(APPLE_DOUBLE_MAGIC);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/** "Show - S05E07-sample.mkv", "sample-movie.mkv" or a file in a "Sample" folder. A title word alone is not proof. */
const SAMPLE_NAME = /(?:^|[\s._-])sample(?:$|[\s._-])/i;
const sampleName = (name: string, directory: string) => SAMPLE_NAME.test(basename(name, extname(name))) || /^samples?$/i.test(basename(directory));
/** Release samples are clips of about one minute. Episodes and films are longer. */
export const SAMPLE_MAX_MS = 5 * 60_000;

/**
 * Catalog rows that automatic matching must leave alone: AppleDouble names, and
 * sample names without a saved duration of an episode or film. Reads no file.
 */
export function catalogArtefact(path: string, durationMs?: number): boolean {
  const name = basename(path), directory = dirname(path);
  if (appleDoubleName(name, directory)) return true;
  if (!sampleName(name, directory)) return false;
  return !(typeof durationMs === "number" && durationMs >= SAMPLE_MAX_MS);
}

/** The identity of a scanned file: its first path below the library folder. The row keeps it after a rename. */
const scanIdentity = (libraryId: string, relativePath: string) => createHash("sha256")
  .update(`existing\0${libraryId}\0${relativePath}`)
  .digest("hex");

/** Earlier folders of a library. The identity of a scanned file proves which part of its path was the folder. */
function earlierRoots(rows: readonly MediaCatalogRecord[], root: string): Set<string> {
  const roots = new Set<string>();
  for (const row of rows) {
    const path = pathResolve(row.path);
    if (isInside(root, path) || !row.fileId.startsWith("existing:")) continue;
    const parts = path.split(sep);
    for (let i = parts.length - 1; i > 1; i--) {
      if (row.fileId !== `existing:${scanIdentity(row.libraryId, parts.slice(i).join("/"))}`) continue;
      roots.add(parts.slice(0, i).join(sep));
      break;
    }
  }
  return roots;
}

interface FolderMove { readonly row: MediaCatalogRecord; readonly oldRoot: string }

/**
 * Where the files of an earlier library folder are when they kept their place below
 * the present folder. Matched rows come first. The caller checks that the file exists.
 */
function folderMoves(rows: readonly MediaCatalogRecord[], oldRoots: Iterable<string>, root: string): Map<string, FolderMove> {
  const held = new Set(rows.map((row) => pathResolve(row.path)));
  const unmatched = (row: MediaCatalogRecord) => Number(row.itemKey.startsWith("existing:"));
  const outside = rows.filter((row) => !isInside(root, pathResolve(row.path))).sort((a, b) => unmatched(a) - unmatched(b));
  const moves = new Map<string, FolderMove>();
  for (const oldRoot of oldRoots) {
    for (const row of outside) {
      const path = pathResolve(row.path);
      if (!isInside(oldRoot, path)) continue;
      const target = join(root, relative(oldRoot, path));
      if (!held.has(target) && !moves.has(target)) moves.set(target, { row, oldRoot });
    }
  }
  return moves;
}

/** Entries that a system or a NAS makes by itself. An absent disk can leave them in its mount folder. */
const SYSTEM_ENTRY = /^(?:\..*|lost\+found|@eaDir|#recycle|\$RECYCLE\.BIN|System Volume Information|Thumbs\.db|desktop\.ini)$/i;
const holdsContent = async (folder: string) => (await readdir(folder)).some((name) => !SYSTEM_ENTRY.test(name));

/** The highest folder of a deleted file that is empty, unreadable or missing. `titles` counts the matched titles that lost files in it. */
interface LostFolder { readonly folder: string; readonly state: "empty" | "missing"; readonly titles: number }

/** One entry for each row. Null when all folders of the file hold other content. */
async function lostFolders(root: string, deleted: readonly MediaCatalogRecord[]): Promise<Array<LostFolder | null>> {
  const states = new Map<string, Promise<"present" | "empty" | "missing">>();
  const stateOf = (folder: string) => {
    let result = states.get(folder);
    if (!result) states.set(folder, result = holdsContent(folder).then((content) => content ? "present" : "empty",
      (err) => (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "empty"));
    return result;
  };
  const folders = await Promise.all(deleted.map(async (row) => {
    const parts = relative(root, pathResolve(row.path)).split(sep);
    for (let i = 1; i < parts.length; i++) {
      const folder = join(root, ...parts.slice(0, i));
      const state = await stateOf(folder);
      if (state !== "present") return { folder, state };
    }
    return null;
  }));
  const titles = new Map<string, Set<string>>();
  deleted.forEach((row, i) => {
    const folder = folders[i]?.folder;
    if (folder && !row.itemKey.startsWith("existing:")) titles.set(folder, (titles.get(folder) ?? new Set()).add(seriesOfItemKey(row.itemKey)));
  });
  return folders.map((lost) => lost && { ...lost, titles: titles.get(lost.folder)?.size ?? 0 });
}

/**
 * A disk that is mounted below the library folder can be absent while the rest is there. Its folder is then
 * empty, unreadable or missing. Rows in an empty or unreadable folder never make a title wanted. A missing folder
 * can also be a title that a person deleted, so it holds its rows only when it lost the files of several titles.
 */
async function withoutAbsentDisks(root: string, deleted: readonly MediaCatalogRecord[]): Promise<MediaCatalogRecord[]> {
  const folders = await lostFolders(root, deleted);
  return deleted.filter((_, i) => !folders[i] || (folders[i]!.state === "missing" && folders[i]!.titles === 1));
}

/**
 * One scan in which more titles than this lose all their files, or a folder with files, can miss a disk of a
 * pooled folder. It removes no record of a missing file and makes no title wanted. A person can confirm the list.
 */
const MAX_LOST_TITLES = 5;

/**
 * What a scan writes down for the next scan. After a scan, a new file in the folder of an absent disk is a known file.
 * Without these notes, the missing files then look like a few deleted files of a library that is there.
 */
interface ScanNotes {
  /** The end of the last complete scan that found all files. */
  readonly at?: string;
  /** The missing files that wait for their disk, or for a person who confirms that they are gone. */
  readonly missing: readonly string[];
  /** The empty folders that can be the mount folder of an absent disk. The missing files below one do not wait after a person deleted it. */
  readonly emptied?: readonly string[];
}
const SCAN_NOTES = "scan-notes";
const notesOwner = (libraryId: string) => `core.library.${libraryId}`;

/** The file was there at the last scan that found all files, or it is as old as each missing file. A newer file can be in the folder of an absent disk. */
const wasThereWith = (gone: readonly MediaCatalogRecord[], notes: ScanNotes) => (row: MediaCatalogRecord) =>
  (notes.at !== undefined && row.importedAt <= notes.at) || gone.every((missing) => row.importedAt <= missing.importedAt);

/** What one row holds: each episode, or the title, always of one version. */
function contentOf(row: MediaCatalogRecord): string[] {
  const title = seriesOfItemKey(row.itemKey);
  return (parseEpisodeItemKey(row.itemKey)?.episodeKeys ?? [""]).map((episode) => JSON.stringify([title, episode, row.versionId]));
}

/** What the name of a file says that it holds: its title, or each of its episodes with the title and also with the folder. */
function namedContent(path: string, kind: LibraryRecord["kind"]): { byTitle: string[]; byFolder: string[] } {
  const title = withoutArticle(catalogIdentity(withoutTags(basename(path)), "", "mixed").title);
  const stated = statedEpisodes(path, kind);
  if (stated === undefined) return { byTitle: title ? [title] : [], byFolder: [] };
  const episodes = episodeKeysOf(stated).length ? episodeKeysOf(stated) : [stated];
  return { byTitle: title ? episodes.map((episode) => JSON.stringify([title, episode])) : [], byFolder: episodes.map((episode) => JSON.stringify([dirname(path), episode])) };
}

/**
 * Rows of missing files whose disk can be absent, with the reasons for the person. The scan keeps them.
 * `gone` are the rows without a file, `present` the rows with one, and `added` the files without a row.
 * `confirmed` is the list of missing files that a person confirmed as deleted.
 */
async function rowsOfAbsentDisks(root: string, kind: LibraryRecord["kind"], gone: readonly MediaCatalogRecord[], present: readonly MediaCatalogRecord[],
  added: readonly string[], notes: ScanNotes, confirmed?: string): Promise<{ kept: Set<string>; reasons: string[]; emptied: string[]; missing?: { titles: MediaCatalogRecord[]; list: string } }> {
  const kept = new Set<string>(), reasons: string[] = [];
  if (!gone.length) return { kept, reasons, emptied: [] };
  // 1. An empty folder that held the folders of titles, or several films, can be the mount folder of a disk.
  // The empty folder of one film is not: a person can delete only the file in it.
  const folders = await lostFolders(root, gone);
  const mounts = new Set<string>();
  gone.forEach((row, i) => {
    const lost = folders[i];
    if (lost?.state !== "empty" || (lost.titles < 2 && dirname(pathResolve(row.path)) === lost.folder)) return;
    kept.add(row.fileId);
    mounts.add(lost.folder);
  });
  if (mounts.size) {
    const names = [...mounts].map((folder) => `"${relative(root, folder)}"`);
    reasons.push(`${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""} ${names.length === 1 ? "is an empty folder" : "are empty folders"}, so a disk can be absent. `
      + "Tantalar kept the records of the files. Connect the disk and scan again. If you deleted the files, delete the empty folder and scan again.");
  }
  const deletedFolders = (notes.emptied ?? []).filter((folder) => !existsSync(folder));
  const emptied = [...new Set([...mounts, ...notes.emptied ?? []])].filter((folder) => !deletedFolders.includes(folder));
  // 2. Titles that lost files. A better copy of the same title or episode is a replacement, not a loss.
  const newer = present.filter((row) => notes.at !== undefined && row.importedAt > notes.at).map((row) => pathResolve(row.path));
  const named = [...added, ...newer].map((path) => namedContent(path, kind));
  const replaced = new Set(named.flatMap(({ byTitle, byFolder }) => [...byTitle, ...byFolder]));
  const isReplaced = (path: string) => {
    const { byTitle, byFolder } = namedContent(path, kind);
    return [byTitle, byFolder].some((content) => content.length > 0 && content.every((part) => replaced.has(part)));
  };
  const left = new Set(present.flatMap(contentOf));
  const waiting = new Set(notes.missing);
  const lost = new Map<string, MediaCatalogRecord>();
  let counted = 0, waits = false;
  for (const row of gone) {
    if (kept.has(row.fileId)) continue;
    if (contentOf(row).every((part) => left.has(part)) && existsSync(dirname(pathResolve(row.path)))) continue;
    if (isReplaced(pathResolve(row.path))) continue;
    waits ||= waiting.has(row.fileId) && !deletedFolders.some((folder) => isInside(folder, pathResolve(row.path)));
    const title = seriesOfItemKey(row.itemKey);
    if (lost.has(title)) continue;
    lost.set(title, row);
    // While other files are there, an unmatched file does not count as a title. When all files are gone, each one counts.
    if (!present.length || !title.startsWith("existing:")) counted += 1;
  }
  // No file is there that was there together with the missing ones. So the content of the folder says nothing about the disk.
  const onlyNew = !present.some(wasThereWith(gone, notes));
  if (!lost.size || (counted <= MAX_LOST_TITLES && !waits && !onlyNew)) return { kept, reasons, emptied };
  const files = gone.filter((row) => !kept.has(row.fileId)).map((row) => row.fileId);
  // A person confirms these files, so another file is never removed with them.
  const list = createHash("sha256").update(JSON.stringify([...files].sort())).digest("hex").slice(0, 32);
  if (list === confirmed) return { kept, reasons, emptied: [...mounts] };
  for (const fileId of files) kept.add(fileId);
  reasons.push(`${lost.size === 1 ? "1 title" : `${lost.size} titles`} lost files in this library, so a disk can be absent. Tantalar kept the records of the files and does not search for them again. `
    + "Connect the disk and scan again. If you deleted the files, open Libraries in Control and choose \"Remove missing titles\".");
  return { kept, reasons, emptied, missing: { titles: [...lost.values()], list } };
}

/** The episodes that a file name states, such as "S01E02-E03". Undefined without an episode number. */
function statedEpisodes(path: string, kind: LibraryRecord["kind"]): string | undefined {
  const { episodeKey } = catalogIdentity(path, "", kind);
  const file = episodeKey === undefined ? null : parseFileEpisodes(basename(path, extname(path)));
  return file ? formatEpisodeKey(file.season, file.episodes[0]!, file.episodes.at(-1)!) : episodeKey;
}

/** Two names of one file that say the same. Then the match stays without a new look at the name. */
const sameClaim = (root: string, a: string, b: string, kind: LibraryRecord["kind"]) =>
  nameClaim(a, root, kind) === nameClaim(b, root, kind) && statedEpisodes(a, kind) === statedEpisodes(b, kind);

/** Videos below a folder, without links and recycled files. A folder that cannot be read has none. */
async function videosBelow(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== ".tantalar-recycle") found.push(...await videosBelow(path));
    else if (entry.isFile() && isVideoName(entry.name)) found.push(path);
  }
  return found;
}

/** Event context that a caller passes through to the events a library operation emits. */
export interface LibraryEventContext {
  correlationId?: string;
  causationId?: string;
  metadata?: Record<string, unknown>;
}

/** Unmatched files after the current one that a scan prepares at the same time. */
const SCAN_AHEAD = 8;

export class LibraryService {
  readonly #busy = new Set<string>();
  /** True while a scan or an import holds this library's file lock. */
  isBusy(id: string): boolean { return this.#busy.has(id); }
  readonly #progress = new Map<string, MutableScanProgress>();
  /** Live progress of a running scan, or null when no scan of this library runs in this process. */
  scanProgress(id: string): LibraryScanProgress | null {
    const p = this.#progress.get(id);
    return p ? { ...p } : null;
  }
  async exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (this.#busy.has(id)) throw new LibraryError("Library file work is already running. Retry after it finishes.", 409);
    this.#busy.add(id);
    try { return await work(); } finally { this.#busy.delete(id); }
  }
  readonly #bus: EventBus;
  readonly #libraries: LibraryRepository;
  readonly #mediaCatalog: MediaCatalogRepository;
  readonly #onCatalogUpsert?: LibraryServiceOptions["onCatalogUpsert"];
  readonly #onScanAhead?: LibraryServiceOptions["onScanAhead"];
  readonly #onFilesScanned?: LibraryServiceOptions["onFilesScanned"];
  readonly #onScanEnd?: LibraryServiceOptions["onScanEnd"];
  readonly #onCatalogRemove?: LibraryServiceOptions["onCatalogRemove"];
  readonly #onFilesDeleted?: LibraryServiceOptions["onFilesDeleted"];
  readonly #mediaDurationMs?: LibraryServiceOptions["mediaDurationMs"];
  readonly #savedMedia?: LibraryServiceOptions["savedMedia"];
  readonly #documents?: LibraryServiceOptions["documents"];
  readonly #log?: LibraryServiceOptions["log"];

  constructor(opts: LibraryServiceOptions) {
    this.#bus = opts.bus;
    this.#libraries = opts.libraries;
    this.#mediaCatalog = opts.mediaCatalog;
    this.#onCatalogUpsert = opts.onCatalogUpsert;
    this.#onScanAhead = opts.onScanAhead;
    this.#onFilesScanned = opts.onFilesScanned;
    this.#onScanEnd = opts.onScanEnd;
    this.#onCatalogRemove = opts.onCatalogRemove;
    this.#onFilesDeleted = opts.onFilesDeleted;
    this.#mediaDurationMs = opts.mediaDurationMs;
    this.#savedMedia = opts.savedMedia;
    this.#documents = opts.documents;
    this.#log = opts.log;
  }

  /** Confirmed AppleDouble files and samples are not media. Without proof, a file stays. */
  async #notMedia(path: string, name: string, directory: string): Promise<boolean> {
    if (appleDoubleName(name, directory) && await appleDouble(path)) return true;
    if (!this.#mediaDurationMs || !sampleName(name, directory)) return false;
    const duration = await this.#mediaDurationMs(path).catch(() => undefined);
    return typeof duration === "number" && duration > 0 && duration < SAMPLE_MAX_MS;
  }

  /** One catalog file by its ID, for the admin match pane. */
  async catalogFile(fileId: string): Promise<MediaCatalogRecord> {
    const record = await this.#mediaCatalog.get(fileId);
    if (!record) throw new LibraryError("Catalog file not found.", 404);
    return record;
  }

  /** Remove the probe and serving entries of a catalog row that the caller already deleted. */
  async forgetCatalogEntry(fileId: string): Promise<void> {
    await this.#onCatalogRemove?.(fileId);
  }

  async refreshCatalogEntry(fileId: string): Promise<void> {
    const record = await this.#mediaCatalog.get(fileId);
    if (!record) throw new LibraryError("Catalog file not found.", 404);
    const library = await this.get(record.libraryId);
    await this.#onCatalogUpsert?.(record, library);
  }

  /**
   * Refresh several entries through the scan path, so serving writes one
   * snapshot at the end instead of one per file. Each file is refreshed even
   * when an earlier one fails; the first error is thrown after the snapshot.
   */
  async refreshCatalogEntries(fileIds: readonly string[]): Promise<void> {
    const libraries = new Map<string, LibraryRecord>();
    let failure: unknown;
    try {
      for (const fileId of fileIds) {
        try {
          const record = await this.#mediaCatalog.get(fileId);
          if (!record) throw new LibraryError("Catalog file not found.", 404);
          let library = libraries.get(record.libraryId);
          if (!library) libraries.set(record.libraryId, library = await this.get(record.libraryId));
          await this.#onCatalogUpsert?.(record, library, true);
        } catch (error) { failure ??= error; }
      }
    } finally {
      await this.#onScanEnd?.();
    }
    if (failure) throw failure;
  }

  async #emit(type: string, payload: Record<string, unknown>, context?: string | LibraryEventContext): Promise<void> {
    const { correlationId, causationId, metadata } = typeof context === "string" ? { correlationId: context } as LibraryEventContext : context ?? {};
    await this.#bus.publish({
      type,
      producer: "core",
      payload,
      ...(correlationId !== undefined ? { correlationId } : {}),
      ...(causationId !== undefined ? { causationId } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    });
  }

  /**
   * Fail-closed root resolution: the configured root must already exist as a
   * real directory and must NOT be (or pass through) a symlink.
   */
  static resolveRoot(rootPath: string): string {
    if (!isAbsolute(rootPath)) {
      throw new LibraryError("library root must be an absolute path", 400);
    }
    const abs = pathResolve(rootPath);
    if (!existsSync(abs)) throw new LibraryError(`library root does not exist: ${abs}`, 400);
    if (!statSync(abs).isDirectory()) throw new LibraryError(`library root is not a directory: ${abs}`, 400);
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      throw new LibraryError(`library root cannot be resolved: ${abs}`, 400);
    }
    if (real !== abs) throw new LibraryError(`library root must not be a symlink: ${abs}`, 400);
    // Windows and macOS open one folder under several names: other capitals, a short name, or a drive
    // letter for a network share. Keep the name that the scan gets, or no file seems to be inside.
    real = realpathSync.native(abs);
    if (parse(real).root === real) throw new LibraryError("Choose a folder on this drive, not the whole drive.", 400);
    return real;
  }

  async create(input: {
    name: string;
    rootPath: string;
    kind: "series" | "movie" | "mixed";
    correlationId?: string;
  }): Promise<LibraryRecord> {
    if (!["series", "movie", "mixed"].includes(input.kind)) {
      throw new LibraryError("kind must be series, movie or mixed", 400);
    }
    // Fail closed BEFORE any durable write: an unusable root never becomes
    // a library row.
    const realRoot = LibraryService.resolveRoot(input.rootPath);
    await this.#refuseUsedFolder(realRoot);
    let record: LibraryRecord;
    try {
      record = await this.#libraries.create({ name: input.name.trim(), rootPath: realRoot, kind: input.kind });
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 409)
        throw new LibraryError((err as Error).message, 409);
      throw err;
    }
    await this.#emit(
      EventTypes.LibraryCreated,
      { libraryId: record.id, name: record.name, rootPath: record.rootPath, kind: record.kind },
      input.correlationId,
    );
    return record;
  }

  /** Two libraries with one folder show each file two times. Libraries that already share one keep working. */
  async #refuseUsedFolder(rootPath: string): Promise<void> {
    const used = (await this.#libraries.list()).find(library => library.rootPath === rootPath);
    if (used) throw new LibraryError(`The library "${used.name}" already uses this folder. Choose another folder.`, 409);
  }

  async list(): Promise<LibraryRecord[]> {
    return this.#libraries.list();
  }

  async get(id: string): Promise<LibraryRecord> {
    const rec = await this.#libraries.get(id);
    if (!rec) throw httpError("unknown library", 404);
    return rec;
  }

  async edit(
    id: string,
    patch: Partial<{ name: string; rootPath: string; kind: "series" | "movie" | "mixed" }>,
    correlationId?: string,
  ): Promise<LibraryRecord> {
    const existing = await this.get(id);
    if (patch.rootPath !== undefined) patch = { ...patch, rootPath: LibraryService.resolveRoot(patch.rootPath) };
    if (patch.rootPath !== undefined && patch.rootPath !== existing.rootPath) await this.#refuseUsedFolder(patch.rootPath);
    const update = async (): Promise<LibraryRecord> => {
      let record: LibraryRecord | null;
      try {
        record = await this.#libraries.update(id, patch);
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 409)
          throw new LibraryError((err as Error).message, 409);
        throw err;
      }
      if (!record) throw httpError("unknown library", 404);
      return record;
    };
    // A scan or an import must not use the old folder while the rows move to the new one.
    const updated = patch.rootPath === undefined || patch.rootPath === existing.rootPath ? await update()
      : await this.exclusive(id, async () => {
        const record = await update();
        await this.#followFolder(record, existing.rootPath);
        return record;
      });
    await this.#emit(
      EventTypes.LibraryEdited,
      { libraryId: id, changedFields: Object.keys(patch), previousRootPath: existing.rootPath },
      correlationId,
    );
    return updated;
  }

  /** Rows whose files are at the same place below the new folder move there and keep their match. Others wait for the scan. */
  async #followFolder(library: LibraryRecord, oldRoot: string): Promise<void> {
    const planned = [...folderMoves(await this.#mediaCatalog.listByLibrary(library.id), [pathResolve(oldRoot)], library.rootPath)];
    const exists = async (path: string) => {
      try { return (await lstat(path)).isFile() && await realpath(path) === path; } catch { return false; }
    };
    for (let offset = 0; offset < planned.length; offset += 32) {
      const chunk = planned.slice(offset, offset + 32);
      const found = await Promise.all(chunk.map(async ([target, { row }]) => await exists(target)
        && !(isInside(oldRoot, library.rootPath) && await exists(pathResolve(row.path)))));
      await this.#mediaCatalog.movePaths(chunk.filter((_, i) => found[i])
        .map(([target, { row }]) => ({ fileId: row.fileId, from: row.path, to: target })));
    }
  }

  async setEnabled(id: string, enabled: boolean, correlationId?: string): Promise<LibraryRecord> {
    await this.get(id);
    const updated = await this.#libraries.update(id, { enabled });
    if (!updated) throw httpError("unknown library", 404);
    await this.#emit(
      EventTypes.LibraryEnabledChanged,
      { libraryId: id, enabled },
      correlationId,
    );
    return updated;
  }

  /**
   * Remove the library definition. Media files are NEVER touched here —
   * deleting files requires removeMedia(confirmDelete=true) as a separate,
   * explicit step. The event payload states this explicitly for auditability.
   */
  async remove(id: string, correlationId?: string): Promise<{ removed: true; mediaFilesDeleted: false }> {
    await this.get(id);
    const catalog = await this.#mediaCatalog.listByLibrary(id);
    await this.#libraries.remove(id); // cascades catalog rows only
    await this.#documents?.delete(notesOwner(id), SCAN_NOTES);
    for (const row of catalog) await this.#onCatalogRemove?.(row.fileId);
    await this.#emit(EventTypes.LibraryRemoved, { libraryId: id, mediaFilesDeleted: false }, correlationId);
    return { removed: true, mediaFilesDeleted: false };
  }

  /**
   * Explicit media deletion. Requires confirmDelete=true; refuses to delete
   * anything outside the library's recorded root (fail closed on escape).
   */
  async removeMedia(libraryId: string, confirmDelete: boolean, correlationId?: string): Promise<{ deletedFiles: number }> {
    const library = await this.get(libraryId);
    if (!confirmDelete) {
      throw new LibraryError(
        "deleting media requires explicit confirmation (confirmDelete: true); removing the library alone never deletes files",
        400,
      );
    }
    const paths = await this.#libraries.mediaPaths(libraryId);
    let deleted = 0;
    for (const p of paths) {
      const abs = pathResolve(p);
      if (!isInside(pathResolve(library.rootPath), abs)) continue; // fail closed
      try {
        if (existsSync(abs)) {
          unlinkSync(abs);
          deleted += 1;
        }
      } catch {
        /* unreadable/already-gone file: keep going, report the count */
      }
    }
    await this.#emit(EventTypes.MediaDeleted, { libraryId, deletedFiles: deleted }, correlationId);
    return { deletedFiles: deleted };
  }

  /**
   * Validate one library (or all when id omitted): containment + existence + device + root access.
   * `rootOnly` checks the root folder only and skips the per-file catalog check,
   * so a manual or setup check does not touch each media file.
   */
  async validate(id?: string, correlationId?: string, options: { rootOnly?: boolean } = {}): Promise<ValidationResult[]> {
    const targets = id ? [await this.get(id)] : await this.#libraries.list();
    const out: ValidationResult[] = [];
    for (const lib of targets) {
      const issues: ValidationIssue[] = [];
      let device: number | undefined;
      let rootAccessResult: LibraryAccess | undefined;
      const abs = pathResolve(lib.rootPath);
      if (!existsSync(abs)) {
        issues.push({ code: "root_missing", detail: `root does not exist: ${abs}` });
      } else {
        const directory = statSync(abs).isDirectory();
        if (!directory) issues.push({ code: "root_not_directory", detail: abs });
        try {
          const real = realpathSync(abs);
          if (real !== abs) issues.push({ code: "root_symlink", detail: `${abs} -> ${real}` });
          device = statSync(real).dev;
          if (directory) {
            rootAccessResult = await rootAccess(real);
            if (!rootAccessResult.read) issues.push({ code: "root_unreadable", detail: `Tantalar cannot read ${abs}` });
          }
          // Catalog containment re-check.
          const catalog = options.rootOnly ? [] : await this.#mediaCatalog.listByLibrary(lib.id);
          for (const m of catalog) {
            const mp = pathResolve(m.path);
            if (!isInside(real, mp)) {
              issues.push({ code: "path_escape", detail: `${m.fileId}: ${mp} outside ${real}` });
              continue;
            }
            if (!existsSync(mp)) issues.push({ code: "path_missing", detail: `${m.fileId}: ${mp}` });
          }
        } catch {
          issues.push({ code: "root_missing", detail: `root cannot be resolved: ${abs}` });
        }
      }
      const result: ValidationResult = {
        library: lib,
        ok: issues.length === 0,
        issues,
        ...(device !== undefined ? { device } : {}),
        ...(rootAccessResult ? { access: rootAccessResult } : {}),
      };
      out.push(result);
      await this.#emit(
        EventTypes.LibraryValidated,
        { libraryId: lib.id, ok: result.ok, issueCodes: issues.map((i) => i.code) },
        correlationId,
      );
    }
    return out;
  }

  /**
   * Files that got another name outside Tantalar: the new path and the row. The pair is certain: this missing file and
   * this new file are the only ones of their size in the library, and all saved media facts are the same.
   */
  async #renamedFiles(gone: readonly MediaCatalogRecord[], present: readonly MediaCatalogRecord[], added: readonly string[]): Promise<Map<string, MediaCatalogRecord>> {
    const renamed = new Map<string, MediaCatalogRecord>();
    const saved = this.#savedMedia;
    if (!saved || !gone.length || !added.length) return renamed;
    const sizes = new Map<number, { rows: MediaCatalogRecord[]; paths: string[] }>();
    for (const row of gone) {
      const size = saved.size(row.fileId);
      if (!size) continue;
      if (!sizes.has(size)) sizes.set(size, { rows: [], paths: [] });
      sizes.get(size)!.rows.push(row);
    }
    for (const row of present) sizes.delete(saved.size(row.fileId) ?? 0);
    if (!sizes.size) return renamed;
    for (const path of added) sizes.get((await stat(path).catch(() => null))?.size ?? 0)?.paths.push(path);
    for (const { rows, paths } of sizes.values()) {
      if (rows.length === 1 && paths.length === 1 && await saved.same(rows[0]!.fileId, paths[0]!)) renamed.set(paths[0]!, rows[0]!);
    }
    return renamed;
  }

  /** Videos in the folders of the other libraries that can hold the same titles. */
  async #filesElsewhere(library: LibraryRecord): Promise<DiskFile[]> {
    const found: DiskFile[] = [];
    for (const other of await this.#libraries.list()) {
      if (other.id === library.id || (other.kind !== library.kind && other.kind !== "mixed" && library.kind !== "mixed")) continue;
      for (const path of await videosBelow(other.rootPath)) if (!isInside(library.rootPath, path)) found.push({ path, rootPath: other.rootPath });
    }
    return found;
  }

  /** Missing files that are in another library now, with the same name and size, and without a match of their own. */
  async #movedAway(gone: readonly MediaCatalogRecord[], elsewhere: readonly DiskFile[], catalogued: ReadonlyMap<string, MediaCatalogRecord>, diskIsThere: boolean, at?: string): Promise<Set<string>> {
    const moved = new Set<string>();
    // A copy in another library proves no move when the disk of this library can be absent.
    if (!diskIsThere) return moved;
    const byName = new Map<string, string[]>();
    for (const { path } of elsewhere) {
      const copy = catalogued.get(path);
      // An older copy in another library proves nothing.
      if (copy && (!copy.itemKey.startsWith("existing:") || (at !== undefined && copy.importedAt <= at))) continue;
      byName.set(basename(path), [...byName.get(basename(path)) ?? [], path]);
    }
    for (const row of gone) {
      const size = this.#savedMedia?.size(row.fileId);
      if (!size) continue;
      for (const path of byName.get(basename(row.path)) ?? []) if ((await stat(path).catch(() => null))?.size === size) moved.add(row.fileId);
    }
    return moved;
  }

  /**
   * Discover supported videos recursively, without following symlinks.
   * `context` is a correlation id, or the full event context of a caller
   * such as a flow run (causation and `metadata.flowChain` for the loop guard).
   * `removeMissingTitles` is the list of missing files that a person confirmed as deleted (`missing.list` of a scan). Then
   * the scan removes their records and searches for none of them. When other files are missing now, it keeps all.
   */
  async rescan(id: string, context?: string | LibraryEventContext, removeMissingTitles?: string): Promise<LibraryScanResult> {
    return this.exclusive(id, async () => {
      this.#progress.set(id, { phase: "discovering", found: 0, checked: 0, total: null });
      try {
        return await this.#rescan(id, context, removeMissingTitles);
      } finally {
        this.#progress.delete(id);
        // Files still wait only when the scan failed. An error here must not hide that failure: the next scan matches these files.
        await this.#onFilesScanned?.(id).catch(() => undefined);
        await this.#onScanEnd?.();
      }
    });
  }

  async #rescan(id: string, context?: string | LibraryEventContext, confirmed?: string): Promise<LibraryScanResult> {
    const lib = await this.get(id);
    const root = LibraryService.resolveRoot(lib.rootPath);
    const { dev: device } = await stat(root);
    const progress: MutableScanProgress = this.#progress.get(id) ?? { phase: "discovering", found: 0, checked: 0, total: null };
    const rows = await this.#mediaCatalog.listByLibrary(lib.id);
    const byPath = new Map(rows.map((row) => [pathResolve(row.path), row]));
    // The folder of the library can have changed since these rows were written.
    const planned = folderMoves(rows, earlierRoots(rows, root), root);
    const notMedia = new Set<string>();
    const errors: string[] = [];
    const skippedSymlinks: string[] = [];
    const skippedIsoFiles: string[] = [];
    let skipped = 0;

    // Scan-wide limits, so nested directories never multiply in-flight IO or probes.
    const io = createLimit(8);
    const oneProbe = createLimit(1);
    const isLink = async (path: string) => await io(() => realpath(path)) !== path;

    /** Reads a file only when its name says that it can be a sample or a resource fork. Null for a file that is a link now. */
    const readsAsMedia = async (path: string, name: string, directory: string): Promise<boolean | null> => {
      // A matched row stays in the scan: its match was a choice.
      const known = byPath.get(path) ?? planned.get(path)?.row;
      if (known?.itemKey.startsWith("existing:") === false) return true;
      if (!(appleDoubleName(name, directory) || sampleName(name, directory))) return true;
      return oneProbe(async () => !(await lstat(path)).isFile() || await isLink(path) ? null : !await this.#notMedia(path, name, directory));
    };

    /** The videos below a real directory, by name. */
    const walk = async (directory: string): Promise<{ files: string[]; errors: string[] }> => {
      const failed = (path: string, err: unknown) => ({ files: [], errors: [`${relative(root, path) || "."}: ${(err as Error).message}`] });
      let entries;
      try {
        entries = await io(() => readdir(directory, { withFileTypes: true }));
      } catch (err) {
        return failed(directory, err);
      }
      const candidates: string[] = [];
      for (const entry of entries) {
        if (entry.name === ".tantalar-recycle") {
          skipped += 1;
          continue;
        }
        if (entry.isSymbolicLink()) {
          skipped += 1;
          skippedSymlinks.push(relative(root, join(directory, entry.name)).split(sep).join("/"));
          continue;
        }
        if (entry.isFile() && !isVideoName(entry.name)) {
          skipped += 1;
          if (extname(entry.name).toLowerCase() === ".iso") {
            skippedIsoFiles.push(relative(root, join(directory, entry.name)).split(sep).join("/"));
          }
          continue;
        }
        candidates.push(entry.name);
      }
      candidates.sort((a, b) => a.localeCompare(b));
      const found = await Promise.all(candidates.map(async (name): Promise<{ files: string[]; errors: string[] }> => {
        let path = join(directory, name);
        try {
          // Look again, so that a file that became a link after the directory was read is still rejected.
          const info = await io(() => lstat(path));
          if (info.isSymbolicLink()) {
            skipped += 1;
            skippedSymlinks.push(relative(root, path).split(sep).join("/"));
            return { files: [], errors: [] };
          }
          // A disk can list a name with accents in another form than the catalog has.
          if (info.isDirectory() || !/^[ -~]+$/.test(name)) path = await io(() => realpath(path));
          const inside = isInside(root, path);
          if (inside && info.isDirectory()) return await walk(path);
          const media = inside && info.isFile() && isVideoName(name) ? await readsAsMedia(path, name, directory) : null;
          if (media) {
            progress.found += 1;
            return { files: [path], errors: [] };
          }
          skipped += 1;
          if (media === false) notMedia.add(path);
          return { files: [], errors: [] };
        } catch (err) {
          return failed(path, err);
        }
      }));
      return { files: found.flatMap((part) => part.files), errors: found.flatMap((part) => part.errors) };
    };

    const walked = await walk(root);
    errors.push(...walked.errors);
    // The probes can take minutes. A file without a row gets none when it is a link after them, or when a folder above it is.
    const files = (await Promise.all(walked.files.map(async (path) => {
      try {
        if (byPath.has(path) || !await isLink(path)) return [path];
        skipped += 1;
        skippedSymlinks.push(relative(root, path).split(sep).join("/"));
      } catch (err) {
        errors.push(`${relative(root, path)}: ${(err as Error).message}`);
      }
      return [];
    }))).flat();
    if (skippedSymlinks.length > 0) {
      this.#log?.info?.(
        { libraryId: lib.id, count: skippedSymlinks.length, examples: skippedSymlinks.slice(0, 10) },
        `library scan skipped ${skippedSymlinks.length} symbolic ${skippedSymlinks.length === 1 ? "link" : "links"} (symlinks are not followed)`,
      );
    }
    if (skippedIsoFiles.length > 0) {
      this.#log?.info?.(
        { libraryId: lib.id, count: skippedIsoFiles.length, examples: skippedIsoFiles.slice(0, 10) },
        `library scan skipped ${skippedIsoFiles.length} .iso disc ${skippedIsoFiles.length === 1 ? "image" : "images"} (disc images are not supported)`,
      );
    }
    const seen = new Set(files);
    progress.phase = "cataloguing";
    progress.total = files.length;
    let missingRemoved = 0;
    // Check the other rows with bounded parallel lstat, then apply
    // removals and errors sequentially in deterministic row order.
    const statChecks = await Promise.all(rows.map(async (row) => {
      const resolved = pathResolve(row.path);
      if (seen.has(resolved)) return { kind: "ok" as const };
      if (notMedia.has(resolved)) return { kind: "notMedia" as const };
      // After a change of the library folder, a file outside it cannot play. Its row leaves the catalog, unless
      // it moves to the new folder below. The file stays on disk.
      const outside = !isInside(root, resolved);
      try {
        await io(() => lstat(resolved));
        return { kind: outside ? "outside" as const : "ok" as const };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "enoent" as const };
        if (outside) return { kind: "outside" as const };
        return { kind: "error" as const, message: (err as Error).message };
      }
    }));
    // An absent disk or share leaves its mount folder empty, so every file looks deleted.
    // A change of device means that the disk came or went while the scan ran.
    if (statChecks.some((check) => check.kind === "enoent" || check.kind === "outside")) {
      const available = await stat(root)
        .then(async (info) => info.dev === device && await holdsContent(root))
        .catch(() => false);
      if (!available) {
        throw new LibraryError(
          `The folder of "${lib.name}" is empty or not available, so its disk or network share is probably not connected. `
          + "Tantalar removed nothing. Connect the disk and scan again. If you deleted all files on purpose, remove the library and add it again.",
          409,
        );
      }
    }
    // A file at its old place below a new library folder keeps its row. When the new folder is inside
    // the old one and the old file is still there, these are two files, so the row stays with the old file.
    const present = new Set(rows.filter((_, i) => ["ok", "outside"].includes(statChecks[i]!.kind)).map((row) => row.fileId));
    const moves = new Map<string, { fileId: string; from: string; to: string }>();
    for (const path of files) {
      const move = planned.get(path);
      if (!move || moves.has(move.row.fileId) || (isInside(move.oldRoot, root) && present.has(move.row.fileId))) continue;
      moves.set(move.row.fileId, { fileId: move.row.fileId, from: move.row.path, to: path });
    }
    const moved = await this.#mediaCatalog.movePaths([...moves.values()]);
    const fileIds = new Set(rows.map((row) => row.fileId));
    const held = rows.filter((row, i) => statChecks[i]!.kind === "ok" || moved.has(row.fileId));
    const added = files.filter((path) => !byPath.has(path) && !moved.has(planned.get(path)?.row.fileId ?? ""));
    let gone = rows.filter((row, i) => statChecks[i]!.kind === "enoent" && !moved.has(row.fileId) && isInside(root, pathResolve(row.path)));
    // A file with a new name keeps its row. When its new name says something else, the name is looked at first (below).
    const renamed = await this.#renamedFiles(gone, held, added);
    const direct = [...renamed].filter(([path, row]) => row.itemKey.startsWith("existing:") || sameClaim(root, pathResolve(row.path), path, lib.kind));
    for (const fileId of await this.#mediaCatalog.movePaths(direct.map(([path, row]) => ({ fileId: row.fileId, from: row.path, to: path })))) moved.add(fileId);
    for (const [path, row] of direct) {
      renamed.delete(path);
      if (moved.has(row.fileId)) moves.set(row.fileId, { fileId: row.fileId, from: row.path, to: path });
    }
    const relabelled = new Set([...renamed.values()].map((row) => row.fileId));
    gone = gone.filter((row) => !moved.has(row.fileId) && !relabelled.has(row.fileId));
    // A file with a new name shows, as each file at its place, that the disk is there.
    const there = rows.filter((row, i) => statChecks[i]!.kind === "ok" || moved.has(row.fileId));
    const catalogued = new Map<string, MediaCatalogRecord>();
    let elsewhere: DiskFile[] | undefined;
    const lookElsewhere = async () => {
      if (elsewhere) return elsewhere;
      elsewhere = await this.#filesElsewhere(lib);
      if (elsewhere.length) for (const other of await this.catalogList()) catalogued.set(pathResolve(other.path), other);
      return elsewhere;
    };
    const notes = (await this.#documents?.get(notesOwner(lib.id), SCAN_NOTES))?.doc as ScanNotes | undefined ?? { missing: [] };
    let lost = gone;
    let absent = await rowsOfAbsentDisks(root, lib.kind, lost, there, added, notes, confirmed);
    if (absent.missing) {
      // A person can move many titles to another library.
      const movedAway = await this.#movedAway(gone, await lookElsewhere(), catalogued, there.some(wasThereWith(gone, notes)), notes.at);
      if (movedAway.size) {
        lost = gone.filter((row) => !movedAway.has(row.fileId));
        absent = await rowsOfAbsentDisks(root, lib.kind, lost, there, added, notes, confirmed);
      }
    }
    errors.push(...absent.reasons);
    // Write this down before the new files are in the catalog, so a scan that stops halfway does not lose it. A scan with a
    // confirmed list writes it only at the end, so after a stop the rest of the list still waits.
    const missing = [...absent.kept], { emptied } = absent;
    if (missing.length && confirmed === undefined && !isDeepStrictEqual([missing, emptied], [notes.missing, notes.emptied])) {
      await this.#documents?.put(notesOwner(lib.id), SCAN_NOTES, { ...notes, missing, emptied } satisfies ScanNotes);
    }
    const deleted: MediaCatalogRecord[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const check = statChecks[i]!;
      if (moved.has(row.fileId)) {
        const path = moves.get(row.fileId)!.to;
        byPath.set(path, { ...row, path });
        continue;
      }
      // An unmatched row of a confirmed sample or AppleDouble file leaves the catalog. The file stays on disk.
      // A match saved while the scan ran keeps its row.
      if (check.kind === "notMedia") {
        if (!await this.#mediaCatalog.delete(row.fileId, row.itemKey)) continue;
        fileIds.delete(row.fileId);
        try {
          await this.#onCatalogRemove?.(row.fileId);
        } catch (hookError) {
          errors.push(`${relative(root, row.path)}: ${(hookError as Error).message}`);
        }
        continue;
      }
      if (check.kind === "ok" || absent.kept.has(row.fileId) || relabelled.has(row.fileId)) continue;
      if (check.kind === "error") {
        errors.push(`${relative(root, row.path)}: ${check.message}`);
        continue;
      }
      await this.#mediaCatalog.delete(row.fileId);
      // The file outside the folder still exists. A file with its name in the new folder is another file.
      if (check.kind !== "outside") fileIds.delete(row.fileId);
      // After a change of folder, a file can still be on the disk of the old folder.
      if (check.kind === "enoent" && isInside(root, pathResolve(row.path)) && !row.itemKey.startsWith("existing:")) deleted.push(row);
      try {
        await this.#onCatalogRemove?.(row.fileId);
      } catch (hookError) {
        errors.push(`${relative(root, row.path)}: ${(hookError as Error).message}`);
      }
      missingRemoved += 1;
    }

    // Precompute and batch-insert newly discovered files in chunks of 500 inside transactions.
    const newEntries: Array<{
      path: string;
      relativePath: string;
      input: {
        fileId: string;
        libraryId: string;
        itemKey: string;
        path: string;
        quality: string;
        method: "existing";
        sourceHash: string;
      };
    }> = [];
    const qualitiesByPath = new Map<string, { relativePath: string; quality: string }>();
    for (const path of files) {
      const relativePath = relative(root, path).split(sep).join("/");
      const quality = detectFileQuality(relativePath);
      qualitiesByPath.set(path, { relativePath, quality });
      if (!byPath.has(path)) {
        let identity = scanIdentity(lib.id, relativePath);
        // A renamed file keeps the identity of its first name. A new file with that name is another file.
        if (fileIds.has(`existing:${identity}`)) identity = scanIdentity(lib.id, `${relativePath}\0${randomUUID()}`);
        newEntries.push({
          path,
          relativePath,
          input: {
            fileId: `existing:${identity}`,
            libraryId: lib.id,
            itemKey: `existing:${identity}`,
            path,
            quality,
            method: "existing",
            sourceHash: identity,
          },
        });
      }
    }
    const insertedByPath = new Map<string, { record: MediaCatalogRecord; created: boolean }>();
    for (let offset = 0; offset < newEntries.length; offset += 500) {
      const chunk = newEntries.slice(offset, offset + 500);
      const outputs = await this.#mediaCatalog.putBatch(chunk.map((item) => item.input));
      for (let i = 0; i < chunk.length; i++) insertedByPath.set(chunk[i]!.path, outputs[i]!);
    }

    const unmatched = files.map((path) => byPath.get(path) ?? insertedByPath.get(path)!.record).filter((record) => record.itemKey.startsWith("existing:"));
    let reached = 0;
    let ahead = 0;
    let discovered = 0;
    let existing = 0;
    // `checked` counts files whose catalog work is complete, or waits for the batch of its show folder.
    for (const path of files) {
      let current = byPath.get(path);
      const { relativePath, quality } = qualitiesByPath.get(path)!;
      if (this.#onScanAhead && (current ?? insertedByPath.get(path)!.record).itemKey.startsWith("existing:")) {
        reached += 1;
        ahead = Math.max(ahead, reached);
        while (ahead < unmatched.length && ahead < reached + SCAN_AHEAD) this.#onScanAhead(unmatched[ahead++]!, lib);
      }
      if (current) {
        existing += 1;
        // Re-read quality from the filename when a file was renamed or when an
        // existing file's filename quality label changed.
        if (quality !== "unknown" && current.quality !== quality && (current.method === "existing" || moved.has(current.fileId))) {
          if (current.method === "existing" && current.quality === "unknown") {
            current = await this.#mediaCatalog.fillExistingQuality(current.fileId, quality) ?? current;
          } else {
            current = (await this.#mediaCatalog.put({
              fileId: current.fileId,
              libraryId: current.libraryId,
              itemKey: current.itemKey,
              versionId: current.versionId,
              path: current.path,
              quality,
              method: current.method,
              sourceHash: current.sourceHash,
            })).record;
          }
        }
        try {
          await this.#onCatalogUpsert?.(current, lib, true, files);
        } catch (err) {
          errors.push(`${relative(root, path)}: ${(err as Error).message}`);
        }
        progress.checked += 1;
        continue;
      }
      const out = insertedByPath.get(path)!;
      if (out.created) discovered += 1;
      else existing += 1;
      try {
        await this.#onCatalogUpsert?.(out.record, lib, true, files, renamed.get(path)?.fileId);
      } catch (err) {
        errors.push(`${relativePath}: ${(err as Error).message}`);
      }
      progress.checked += 1;
    }
    // The steps below read the matches of all files.
    errors.push(...await this.#onFilesScanned?.(lib.id) ?? []);
    for (const [path, row] of renamed) {
      const inserted = insertedByPath.get(path)!.record;
      const itemKey = (await this.#mediaCatalog.get(inserted.fileId))?.itemKey;
      if (itemKey === undefined) continue;
      try {
        // A new episode number that the provider does not list still says that this is another episode.
        const episodes = statedEpisodes(path, lib.kind);
        const sameEpisodes = episodes === undefined || episodes === statedEpisodes(row.path, lib.kind) || row.itemKey.endsWith(`:${episodes}`);
        if (itemKey === row.itemKey || (itemKey.startsWith("existing:") && sameEpisodes)) {
          // The new name gives no other title, so the file keeps its match and its positions.
          await this.#mediaCatalog.delete(inserted.fileId);
          await this.#mediaCatalog.movePaths([{ fileId: row.fileId, from: row.path, to: path }]);
          const renamedQuality = detectFileQuality(relative(root, path).split(sep).join("/"));
          let updatedRow: MediaCatalogRecord = { ...row, path };
          if (renamedQuality !== "unknown" && renamedQuality !== row.quality) {
            updatedRow = (await this.#mediaCatalog.put({
              fileId: row.fileId,
              libraryId: row.libraryId,
              itemKey: row.itemKey,
              versionId: row.versionId,
              path,
              quality: renamedQuality,
              method: row.method,
              sourceHash: row.sourceHash,
            })).record;
          }
          await this.#onCatalogRemove?.(inserted.fileId);
          await this.#onCatalogUpsert?.(updatedRow, lib, true, files);
          // A name with a year, an ID or an episode states a title. The person does not see that the match is still the old one.
          const file = relative(root, path);
          const [, ...yearsAndIds] = JSON.parse(nameClaim(path, root, lib.kind)) as unknown[];
          const statesTitle = episodes !== undefined || /\d/.test(JSON.stringify(yearsAndIds));
          if (itemKey !== row.itemKey && statesTitle && !errors.some((error) => error.startsWith(`${file}: `))) {
            errors.push(`${file}: Tantalar found no title for this new name, so the old match stays. If the file is another title now, match it in Matching.`);
          }
          discovered -= 1;
          existing += 1;
        } else {
          await this.#mediaCatalog.delete(row.fileId);
          deleted.push(row);
          missingRemoved += 1;
          await this.#onCatalogRemove?.(row.fileId);
        }
      } catch (err) {
        errors.push(`${relative(root, path)}: ${(err as Error).message}`);
      }
    }
    // When a person confirms "Remove missing titles", release the deleted files' acquired status
    // AND unmonitor them so they neither stay falsely "Available (No file)" nor re-download.
    if (deleted.length && this.#onFilesDeleted) {
      if (confirmed !== undefined) {
        await this.#onFilesDeleted(deleted, [], true);
      } else {
        const left = new Set((await this.#mediaCatalog.listByLibrary(lib.id)).map((row) => seriesOfItemKey(row.itemKey)));
        const lost = new Set<string>();
        for (const row of deleted) {
          const title = seriesOfItemKey(row.itemKey);
          if (!left.has(title) || !existsSync(dirname(pathResolve(row.path)))) lost.add(title);
        }
        if (lost.size > MAX_LOST_TITLES) {
          errors.push(`${lost.size} titles lost a folder or all their files in this library. A disk can be absent, so Tantalar does not search for them again. `
            + "If you deleted the files and want a title again, remove the title and add it again.");
        } else {
          const missing = await withoutAbsentDisks(root, deleted);
          // A file that moved to another library can wait there for the next scan of that library.
          if (missing.length) await this.#onFilesDeleted(missing, (await lookElsewhere()).filter((file) => !catalogued.has(file.path)), false);
        }
      }
    }
    await this.#documents?.put(notesOwner(lib.id), SCAN_NOTES, { at: missing.length ? notes.at : new Date().toISOString(), missing, emptied: missing.length ? emptied : [] } satisfies ScanNotes);
    const result: LibraryScanResult = {
      checked: files.length,
      discovered,
      existing,
      missingRemoved,
      skipped,
      errors,
      ...(absent.reasons.length ? { notice: absent.reasons.join(" ") } : {}),
    };
    await this.#emit(
      EventTypes.LibraryRescanCompleted,
      { libraryId: lib.id, ...result },
      context,
    );
    return { ...result, ...(absent.missing ? { missing: { titles: absent.missing.titles, list: absent.missing.list } } : {}) };
  }

  /** Free space on the library root's filesystem (bytes available). */
  freeSpace(id: string): { availableBytes: number | null } {
    // Node has no portable statvfs; report null rather than guess.
    void id;
    return { availableBytes: null };
  }

  /** Durable catalog upsert keyed by import identity (idempotent imports). */
  async catalog(input: {
    libraryId: string;
    itemKey: string;
    versionId?: string;
    path: string;
    quality: string;
    method: "hardlink" | "copy" | "existing";
    sourceHash: string;
    fileId?: string;
    correlationId?: string;
  }): Promise<{ record: MediaCatalogRecord; created: boolean }> {
    const lib = await this.get(input.libraryId);
    // Fail closed on escape before any write.
    const realRoot = realpathSync(lib.rootPath);
    const abs = pathResolve(input.path);
    if (!isInside(realRoot, abs)) throw new LibraryError("destination escapes the library root", 400);
    const out = await this.#mediaCatalog.put({
      fileId: input.fileId,
      libraryId: lib.id,
      itemKey: input.itemKey,
      versionId: input.versionId ?? "default",
      path: abs,
      quality: input.quality,
      method: input.method,
      sourceHash: input.sourceHash,
    });
    if (out.created) {
      await this.#emit(
        EventTypes.MediaCataloged,
        { fileId: out.record.fileId, libraryId: lib.id, itemKey: input.itemKey, path: out.record.path },
        input.correlationId,
      );
    }
    await this.#onCatalogUpsert?.(out.record, lib);
    return out;
  }

  async catalogList(libraryId?: string): Promise<MediaCatalogRecord[]> {
    return libraryId ? this.#mediaCatalog.listByLibrary(libraryId) : this.list().then(async (libs) => {
      const all: MediaCatalogRecord[] = [];
      for (const l of libs) all.push(...(await this.#mediaCatalog.listByLibrary(l.id)));
      return all;
    });
  }
}
