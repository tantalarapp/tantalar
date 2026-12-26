/**
 * Pure rules for the file management panel: scope limits, safe selection,
 * schedule and scheme validation, and path display.
 */
import type { FileIssue, FileIssueKind, FileMaintenancePreview } from "../api";

/** The server takes at most 100 chosen files or 500 chosen titles in one preview. */
export const MAX_PREVIEW_FILES = 100;
export const MAX_PREVIEW_TITLES = 500;
/** Each rename preview page holds up to this many files. */
export const PREVIEW_PAGE_SIZE = 100;
export const DEFAULT_RENAME_TIME = "04:00";
export const RUNS_HREF = "#/admin/jobs?tab=runs";

export interface ManagedTitleRef {
  readonly id: string;
  readonly kind: "movie" | "series";
  readonly title: string;
  readonly destinationLibraryId?: string;
  /** Local files of the title. The server rejects a title without files, so 0 leaves the title out. */
  readonly localFileCount?: number;
  readonly localLibraryIds?: readonly string[];
}

export const ISSUE_LABELS: Record<FileIssueKind, string> = {
  duplicate: "Suspected duplicate",
  misplaced: "Wrong folder",
  name: "Name differs",
};
export const ISSUE_ORDER: readonly FileIssueKind[] = ["duplicate", "misplaced", "name"];

/** HH:mm, 00:00 to 23:59. */
export function validTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function plural(value: number, noun: string, many = `${noun}s`): string {
  return `${value.toLocaleString()} ${value === 1 ? noun : many}`;
}

/**
 * A fix is safe to select when the file gets a new path, has no error and is
 * not a suspected duplicate. Suspected duplicates are for review only.
 */
export function canFixIssue(issue: FileIssue): boolean {
  return !issue.error && !issue.issues.includes("duplicate") && issue.source !== issue.destination
    && (issue.issues.includes("misplaced") || issue.issues.includes("name"));
}

type RenameItem = FileMaintenancePreview["items"][number];
export const changes = (item: RenameItem) => item.source !== item.destination;
export const canApplyItem = (item: RenameItem) => !item.error && changes(item);

// A version can be stored outside the download destination. Older servers only give the destination.
function locations(title: ManagedTitleRef): readonly string[] {
  return title.localLibraryIds ?? (title.destinationLibraryId ? [title.destinationLibraryId] : []);
}

/**
 * The titles to preview in one library, and the titles left out.
 * - `known`: the title's library is this library.
 * - `unsure`: the library is not known. The server matches only files in this library.
 * - `skipped`: no local files, or another library. The server rejects a title
 *   without files, so one such title must not block the others.
 */
export function titlesForLibrary(titles: readonly ManagedTitleRef[], libraryId: string | null): { known: ManagedTitleRef[]; unsure: ManagedTitleRef[]; noFiles: ManagedTitleRef[] } {
  const result = { known: [] as ManagedTitleRef[], unsure: [] as ManagedTitleRef[], noFiles: [] as ManagedTitleRef[] };
  if (!libraryId) return result;
  for (const title of titles) {
    const ids = locations(title);
    if (ids.length && !ids.includes(libraryId)) continue;
    if (title.localFileCount === 0) result.noFiles.push(title);
    else (ids.length ? result.known : result.unsure).push(title);
  }
  return result;
}

/** The libraries that hold the given titles, in first-seen order. Null when a title has no known library. */
export function titleLibraryIds(titles: readonly ManagedTitleRef[]): string[] | null {
  const withFiles = titles.filter(title => title.localFileCount !== 0);
  const list = withFiles.length ? withFiles : titles;
  const ids = list.map(locations);
  if (!ids.length || ids.some(group => !group.length)) return null;
  return [...new Set(ids.flat())];
}

export function pageCount(total: number | undefined, fallbackRows: number): number {
  return Math.max(1, Math.ceil((total ?? fallbackRows) / PREVIEW_PAGE_SIZE));
}

export function splitPath(path: string): { folder: string; name: string } {
  const index = path.lastIndexOf("/");
  return index < 0 ? { folder: "", name: path } : { folder: path.slice(0, index), name: path.slice(index + 1) };
}

/** The file name without its extension. It finds the other copies of a suspected duplicate. */
export function fileStem(path: string): string {
  const { name } = splitPath(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Example values for naming previews. Catalog files carry these fields only, so examples match real renames. */
export const EXAMPLE_EPISODE = { kind: "series", title: "The Long Way", series: "The Long Way", season: 1, episode: 2, year: 2024, quality: "1080p" } as const;
export const EXAMPLE_MOVIE = { kind: "movie", title: "Night Harbour", year: 2019, quality: "2160p" } as const;
/** Placeholders that existing catalog files can fill. */
export const PLACEHOLDERS = ["{series}", "{season}", "{seasonPad2}", "{episode}", "{episodePad2}", "{title}", "{year}", "{quality}"] as const;
/** The importer also knows these, but existing catalog files have no value for them, so they stay empty. */
export const IMPORT_ONLY_PLACEHOLDERS = ["{codec}", "{language}", "{group}", "{edition}"] as const;
const KNOWN_PLACEHOLDERS: readonly string[] = [...PLACEHOLDERS, ...IMPORT_ONLY_PLACEHOLDERS];

/** Import-only placeholders a template uses. They are allowed, with a warning. */
export function importOnlyPlaceholders(...templates: string[]): string[] {
  return IMPORT_ONLY_PLACEHOLDERS.filter(token => templates.some(template => template.includes(token)));
}

/** Checks before the server validates the templates fail-closed. */
export function schemeProblems(input: { name: string; episodeTemplate: string; movieTemplate: string }): string[] {
  const problems: string[] = [];
  const name = input.name.trim();
  if (!name) problems.push("Enter a scheme name.");
  else if (name.length > 120) problems.push("Use 120 characters or fewer for the scheme name.");
  for (const [label, template] of [["episode", input.episodeTemplate], ["movie", input.movieTemplate]] as const) {
    if (!template.trim()) { problems.push(`Enter the ${label} template.`); continue; }
    const unknown = [...template.matchAll(/\{([^}]*)\}/g)].map(match => `{${match[1]}}`).filter(token => !KNOWN_PLACEHOLDERS.includes(token));
    if (unknown.length) problems.push(`The ${label} template has unknown placeholders: ${[...new Set(unknown)].join(", ")}.`);
    if (/^[a-z]:/i.test(template) || template.startsWith("/")) problems.push(`The ${label} template must use a relative path inside the library folder.`);
    else if (template.includes("..") || template.split("/").includes(".")) problems.push(`The ${label} template must stay inside the library folder.`);
  }
  return problems;
}
