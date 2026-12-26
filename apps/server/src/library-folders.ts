/**
 * Admin folder browser for library roots: GET /api/v1/libraries/folders.
 *
 * Security model (fail closed):
 *  - only directories under the trusted media roots are listed. The roots
 *    come from TANTALAR_MEDIA_ROOTS (absolute paths separated by ":", or by
 *    ";" on Windows) and
 *    default to /media, the container mount in every Docker setup;
 *  - the requested path is checked lexically against the roots BEFORE any
 *    filesystem access, so a request cannot probe paths outside them;
 *  - the resolved path must equal the requested path: a symlink anywhere
 *    below a root is refused, which blocks symlink escapes;
 *  - only directory names are returned. Files, symlinks and hidden (dot)
 *    entries are never listed;
 *  - a root is usable only when it is a real directory that is not "/" and
 *    does not resolve through a symlink, so /media -> / cannot widen scope;
 *  - each listing reads at most MAX_SCANNED entries. The optional search
 *    filters names BEFORE the MAX_FOLDERS cap, and `truncated` flags any
 *    incomplete result.
 */
import { realpath as realpathCallback } from "node:fs";
import { lstat, opendir, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, normalize, parse, sep } from "node:path";
import { promisify } from "node:util";

// Unlike the version in node:fs/promises, this keeps "Z:\" for a network drive on Windows.
const realpath = promisify(realpathCallback);

export const MAX_FOLDERS = 500;
export const MAX_SCANNED = 20000;
export const MAX_QUERY_LENGTH = 255;
export const MAX_PATH_LENGTH = 4096;
export const DEFAULT_MEDIA_ROOTS: readonly string[] = ["/media"];

export type FolderErrorCode =
  | "invalid_path"
  | "invalid_query"
  | "outside_roots"
  | "not_found"
  | "not_directory"
  | "symlink"
  | "access_denied"
  | "unavailable";

export class FolderBrowseError extends Error {
  readonly statusCode: number;
  readonly code: FolderErrorCode;
  constructor(code: FolderErrorCode, message: string, statusCode: number) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    this.name = "FolderBrowseError";
  }
}

export interface FolderRoot {
  readonly path: string;
  readonly available: boolean;
}

export interface FolderEntry {
  readonly name: string;
  readonly path: string;
}

export interface FolderListing {
  readonly roots: readonly FolderRoot[];
  /** The listed directory; null when the response lists the roots. */
  readonly path: string | null;
  /** Parent directory inside the roots; null at a root or at the root list. */
  readonly parent: string | null;
  readonly folders: readonly FolderEntry[];
  /** True when the listing hit a bound: more matching folders may exist. */
  readonly truncated: boolean;
}

function normalizePath(path: string): string {
  const normalized = normalize(path);
  const root = parse(normalized).root; // "/", or a drive such as "D:\\"
  return normalized.length > root.length && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

/** Parse TANTALAR_MEDIA_ROOTS. Relative or empty entries are ignored. */
export function mediaRootsFromEnv(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === "") return DEFAULT_MEDIA_ROOTS;
  const roots = value
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "" && isAbsolute(entry))
    .map(normalizePath)
    .filter((entry) => entry !== "/");
  return [...new Set(roots)];
}

function inside(root: string, child: string): boolean {
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

function fsError(err: unknown, path: string): FolderBrowseError {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return new FolderBrowseError("not_found", `Folder does not exist: ${path}`, 404);
  if (code === "ENOTDIR") return new FolderBrowseError("not_directory", `Not a folder: ${path}`, 400);
  if (code === "EACCES" || code === "EPERM")
    return new FolderBrowseError("access_denied", `Tantalar cannot read this folder: ${path}`, 403);
  return new FolderBrowseError("unavailable", `Tantalar cannot open this folder: ${path}`, 503);
}

/** Resolve each configured root. A missing or unreadable root is unavailable, not an error. */
async function resolveRoots(configured: readonly string[]): Promise<Array<FolderRoot & { real: string | null }>> {
  return Promise.all(
    configured.map(async (path) => {
      try {
        const real = await realpath(path);
        // Fail closed: "/" or a root that resolves elsewhere (a symlink such
        // as /media -> /) is never browsable.
        const usable = real !== "/" && real === path && (await stat(real)).isDirectory();
        return { path, available: usable, real: usable ? real : null };
      } catch {
        return { path, available: false, real: null };
      }
    }),
  );
}

async function listDirectory(
  dir: string,
  display: string,
  query: string,
): Promise<{ folders: FolderEntry[]; truncated: boolean }> {
  const folders: FolderEntry[] = [];
  let scanned = 0;
  let truncated = false;
  let handle;
  try {
    handle = await opendir(dir, { bufferSize: 128 });
  } catch (err) {
    throw fsError(err, display);
  }
  try {
    for await (const entry of handle) {
      if (++scanned > MAX_SCANNED) {
        truncated = true;
        break;
      }
      if (entry.name.startsWith(".")) continue;
      if (query !== "" && !entry.name.toLocaleLowerCase().includes(query)) continue;
      let isDir = entry.isDirectory();
      if (!isDir && !entry.isSymbolicLink() && !entry.isFile()) {
        // Some filesystems report an unknown type; lstat never follows links.
        isDir = await lstat(join(dir, entry.name)).then((info) => info.isDirectory(), () => false);
      }
      if (isDir) folders.push({ name: entry.name, path: join(display, entry.name) });
    }
  } catch (err) {
    throw fsError(err, display);
  } finally {
    // for-await closes the handle itself; a second close rejects, which is fine.
    await handle.close().catch(() => undefined);
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
  if (folders.length > MAX_FOLDERS) {
    truncated = true;
    folders.length = MAX_FOLDERS;
  }
  return { folders, truncated };
}

/**
 * List the folders in `requested`, or the root list when it is absent. With
 * exactly one available root, an absent path lists that root directly.
 */
export async function browseFolders(
  configuredRoots: readonly string[],
  requested?: string,
  search?: string,
): Promise<FolderListing> {
  if (search !== undefined && (search.length > MAX_QUERY_LENGTH || search.includes("\0"))) {
    throw new FolderBrowseError("invalid_query", "Search text is too long.", 400);
  }
  const query = search?.trim().toLocaleLowerCase() ?? "";
  const roots = await resolveRoots(configuredRoots);
  const publicRoots = roots.map(({ path, available }) => ({ path, available }));
  const available = roots.filter((root) => root.available);

  let target = requested?.trimStart() ?? "";
  if (target === "") {
    if (available.length !== 1) {
      return {
        roots: publicRoots,
        path: null,
        parent: null,
        folders: available
          .filter((root) => query === "" || root.path.toLocaleLowerCase().includes(query))
          .map((root) => ({ name: root.path, path: root.path })),
        truncated: false,
      };
    }
    target = available[0]!.path;
  }

  if (target.length > MAX_PATH_LENGTH || target.includes("\0") || !isAbsolute(target)) {
    throw new FolderBrowseError("invalid_path", "Enter an absolute folder path.", 400);
  }
  const normalized = normalizePath(target);
  // Lexical containment first: nothing outside the roots is touched on disk.
  const root = roots.find((candidate) => inside(candidate.path, normalized));
  if (!root) {
    throw new FolderBrowseError(
      "outside_roots",
      `Folder is outside the media folders Tantalar can browse: ${normalized}`,
      403,
    );
  }
  if (root.real === null) {
    throw new FolderBrowseError("not_found", `Media folder is not mounted: ${root.path}`, 404);
  }

  // Map the request onto the real root, then require that nothing below the
  // root resolves elsewhere (no symlink anywhere in the chain).
  const expected = root.real + normalized.slice(root.path.length);
  let real: string;
  try {
    real = await realpath(expected);
  } catch (err) {
    throw fsError(err, normalized);
  }
  if (real !== expected || !inside(root.real, real)) {
    throw new FolderBrowseError("symlink", `Folder is a link. Choose the real folder instead: ${normalized}`, 400);
  }
  let isDir: boolean;
  try {
    isDir = (await stat(real)).isDirectory();
  } catch (err) {
    throw fsError(err, normalized);
  }
  if (!isDir) throw new FolderBrowseError("not_directory", `Not a folder: ${normalized}`, 400);

  const listed = await listDirectory(real, normalized, query);
  return {
    roots: publicRoots,
    path: normalized,
    parent: normalized === root.path ? null : dirname(normalized),
    folders: listed.folders,
    truncated: listed.truncated,
  };
}
