/**
 * Read-only file issue review for one library. Issues come from catalog rows and
 * title records only: no file system scan, no file changes, no rename, no delete.
 *
 * Suggested paths match FileMaintenance.planFile and the library plugin's
 * preview-rename. Templates come from one list-schemes call, and title records
 * from one batch call for each automation capability, so the IPC count does not
 * grow with the file count.
 */
import { realpath } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";
import { Type } from "@sinclair/typebox";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { renderMediaName, sanitizeMediaName, validateRenameTemplate } from "@tantalar/contracts";
import type { ServiceContainer } from "./container.js";
import { VersionProfiles } from "./version-profiles.js";
import { safeJobError } from "./scheduler.js";
import { duplicateGroups } from "./duplicate-evidence.js";

export type FileIssueKind = "duplicate" | "misplaced" | "name";
/** duplicateGroup is an opaque ID that all files of one suspected duplicate group share. */
export interface FileIssue { fileId: string; source: string; destination: string; issues: FileIssueKind[]; duplicateGroup?: string; error?: string }
/** The part of the issue list that a person looks at. It covers all pages. */
export interface FileIssueFilter { issue?: FileIssueKind; duplicateGroup?: string; search?: string }
interface Scheme { name: string; episodeTemplate: string; movieTemplate: string }
type SeriesRecord = { name?: string; year?: number; episodes?: Array<{ episodeKey: string; title?: string | null }> };
type MovieRecord = { title?: string; year?: number };

const LIBRARY_PLUGIN = "dev.tantalar.plugin.library";
const IMPORTER = "dev.tantalar.capability.importer";
const SERIES = "dev.tantalar.capability.automation.series";
const MOVIES = "dev.tantalar.capability.automation.movies";
const EPISODE = /^(.*):(S(\d{2,3})E(\d{2,4}))$/;
const MULTI_EPISODE = /:S\d+E\d+-E\d+$/i;
/** An import takes these from the release name. The catalog does not keep them, so a name that contains them cannot be checked. */
const IMPORT_ONLY = /\{(?:codec|language|group|edition)\}/;
const CHUNK = 500;

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Same rules as renderFor and renderTemplate in plugins/library/src/plugin.ts. */
function render(req: Record<string, unknown>, scheme: Scheme): string {
  const kind = req.kind === "movie" ? "movie" : "series";
  const template = validateRenameTemplate(kind === "movie" ? scheme.movieTemplate : scheme.episodeTemplate);
  const season = typeof req.season === "number" ? String(Math.trunc(req.season)) : "00";
  const episode = typeof req.episode === "number" ? String(Math.trunc(req.episode)) : "00";
  const values: Record<string, string> = {
    series: String(req.series ?? req.title ?? "Unknown"), title: String(req.title ?? "Unknown"),
    season, seasonPad2: season.padStart(2, "0"), episode, episodePad2: episode.padStart(2, "0"),
    year: typeof req.year === "number" ? String(Math.trunc(req.year)) : "",
    quality: String(req.quality ?? "unknown"), codec: "", language: "", group: "", edition: "",
  };
  return template.split(/[\\/]/).filter(part => part.length > 0 && part !== "." && part !== "..")
    .map(segment => renderMediaName(segment, values))
    .join("/");
}

/** A failed lookup must never be reported as a clean library. */
async function records<T>(container: ServiceContainer, capability: string, operation: string, payload: Record<string, unknown>, field: string): Promise<Map<string, T>> {
  try {
    const result = await container.resolve(capability).invoke(operation, payload) as Record<string, Record<string, T> | undefined>;
    const entries = result[field];
    if (entries && typeof entries === "object" && !Array.isArray(entries)) return new Map(Object.entries(entries));
  } catch { /* Report the same unavailable state for a missing provider or a failed call. */ }
  throw fail(`Could not load ${field === "movies" ? "movie" : "series"} details. Retry the file check.`, 503);
}

/** Each file of the library with at least one issue, sorted by source path. Paths are relative to the library root. */
export async function fileIssues(db: Kysely<Db>, container: ServiceContainer, libraryId: string, schemeName: string): Promise<FileIssue[]> {
  const library = await db.selectFrom("libraries").select(["rootPath"]).where("id", "=", libraryId).executeTakeFirst();
  if (!library) throw fail("Library not found.", 404);
  if (!container.hasProviders(IMPORTER) || container.resolve(IMPORTER).pluginId !== LIBRARY_PLUGIN) {
    throw fail("Tantalar needs its Library plugin for this. Turn it on in Plugins.", 409);
  }
  const { schemes } = await container.resolve(IMPORTER).invoke("list-schemes", {}) as { schemes: Scheme[] };
  const scheme = schemes.find(entry => entry.name === schemeName);
  if (!scheme) throw fail(`Unknown naming scheme ${schemeName}.`, 400);
  try { validateRenameTemplate(scheme.episodeTemplate); validateRenameTemplate(scheme.movieTemplate); }
  catch (error) { throw fail(safeJobError(error), 400); }
  // planFile and preview-rename use the real root. An offline root keeps its saved path.
  const root = await realpath(library.rootPath).catch(() => resolve(library.rootPath));
  const files = await db.selectFrom("media_catalog").select(["fileId", "itemKey", "versionId", "path", "quality", "method", "sourceHash"])
    .where("libraryId", "=", libraryId).orderBy("fileId").execute();

  const episodeKeys = new Map<string, Set<string>>(), movieIds = new Set<string>();
  for (const { itemKey } of files) {
    if (itemKey.startsWith("existing:") || MULTI_EPISODE.test(itemKey)) continue;
    const episode = EPISODE.exec(itemKey);
    if (episode) episodeKeys.set(episode[1]!, (episodeKeys.get(episode[1]!) ?? new Set()).add(episode[2]!));
    else movieIds.add(itemKey);
  }
  const [series, movies, profiles] = await Promise.all([
    episodeKeys.size ? records<SeriesRecord>(container, SERIES, "get-series-batch", { seriesIds: [...episodeKeys.keys()], enrichOnly: true,
      episodeKeys: Object.fromEntries([...episodeKeys].map(([id, keys]) => [id, [...keys]])) }, "series") : new Map<string, SeriesRecord>(),
    movieIds.size ? records<MovieRecord>(container, MOVIES, "get-movies", { movieIds: [...movieIds], enrichOnly: true }, "movies") : new Map<string, MovieRecord>(),
    new VersionProfiles(db).list(),
  ]);
  const versionNames = new Map(profiles.map(profile => [profile.id, profile.name]));

  const plans = files.map(file => {
    const plan: { file: typeof file; destination: string; planned: boolean; error?: string } = { file, destination: file.path, planned: false };
    try {
      if (!file.path.startsWith(root + sep)) throw new Error("File is outside the library or is a symlink.");
      if (file.itemKey.startsWith("existing:")) throw new Error("Identify this file before renaming it.");
      if (MULTI_EPISODE.test(file.itemKey)) throw new Error("Renaming files with several episodes is not supported.");
      const episode = EPISODE.exec(file.itemKey);
      const id = episode?.[1] ?? file.itemKey;
      const found = episode ? series : movies;
      const record = found.get(id) as (SeriesRecord & MovieRecord) | undefined;
      if (!record) throw new Error(`unknown ${episode ? "series" : "movie"} ${id}`);
      const versionName = episode || file.versionId === "default" ? "" : versionNames.get(file.versionId);
      if (versionName === undefined) throw new Error("Version profile not found.");
      const title = episode ? record.episodes?.find(entry => entry.episodeKey === episode[2])?.title ?? episode[2] : record.title;
      const rel = render({ kind: episode ? "series" : "movie", title, series: record.name, year: record.year, quality: file.quality,
        ...(episode ? { season: Number(episode[3]), episode: Number(episode[4]) } : {}) }, scheme);
      const destination = `${root}/${rel}${versionName ? ` - ${sanitizeMediaName(versionName)}` : ""}${extname(file.path) || ".mkv"}`;
      if (!destination.startsWith(root + sep) || relative(root, destination).split(sep).includes("..")) throw new Error("Destination escapes its library.");
      plan.destination = destination;
      plan.planned = true;
    } catch (error) { plan.error = safeJobError(error); }
    return plan;
  });

  // A destination that another catalog row holds, in any library, as planFile checks.
  const moves = plans.filter(plan => plan.planned && !plan.error && plan.destination !== plan.file.path);
  const wanted = [...new Set(moves.map(plan => plan.destination))];
  const holders = new Map<string, string[]>();
  for (let offset = 0; offset < wanted.length; offset += CHUNK) {
    const rows = await db.selectFrom("media_catalog").select(["fileId", "path"]).where("path", "in", wanted.slice(offset, offset + CHUNK)).execute();
    for (const row of rows) holders.set(row.path, [...holders.get(row.path) ?? [], row.fileId]);
  }
  const targets = new Map<string, number>();
  for (const plan of plans) if (plan.planned && !plan.error) targets.set(plan.destination, (targets.get(plan.destination) ?? 0) + 1);
  for (const plan of moves) {
    if ((holders.get(plan.destination) ?? []).some(fileId => fileId !== plan.file.fileId)) plan.error = "Destination belongs to another catalog file.";
    else if (targets.get(plan.destination)! > 1) plan.error = "Two files map to the same destination.";
  }

  // Suspected duplicates, as duplicate-evidence.ts defines them. Unmatched files count too.
  const duplicateGroup = duplicateGroups(files.map(file => ({ ...file, libraryId })));

  const items: FileIssue[] = [];
  for (const { file, destination, planned, error } of plans) {
    const issues: FileIssueKind[] = [];
    const group = duplicateGroup.get(file.fileId);
    if (group) issues.push("duplicate");
    const template = EPISODE.test(file.itemKey) ? scheme.episodeTemplate : scheme.movieTemplate;
    if (planned && !IMPORT_ONLY.test(dirname(template)) && dirname(destination) !== dirname(file.path)) issues.push("misplaced");
    if (planned && !IMPORT_ONLY.test(basename(template)) && basename(destination) !== basename(file.path)) issues.push("name");
    if (issues.length) items.push({ fileId: file.fileId, source: relative(root, file.path), destination: relative(root, destination), issues, ...(group ? { duplicateGroup: group } : {}), ...(error ? { error } : {}) });
  }
  return items.sort((a, b) => compare(a.source, b.source) || compare(a.fileId, b.fileId));
}

export function filterIssues(all: readonly FileIssue[], filter: FileIssueFilter): FileIssue[] {
  const search = filter.search?.trim().toLowerCase();
  return all.filter(item => (!filter.issue || item.issues.includes(filter.issue)) && (!filter.duplicateGroup || item.duplicateGroup === filter.duplicateGroup)
    && (!search || item.source.toLowerCase().includes(search) || item.destination.toLowerCase().includes(search)));
}

/** A rename can fix this file. Suspected duplicates and files with an error need a person. */
export const canFixIssue = (item: FileIssue): boolean => !item.error && !item.issues.includes("duplicate") && item.source !== item.destination;

const Query = Type.Object({
  libraryId: Type.String({ minLength: 1, maxLength: 200 }),
  scheme: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
  pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  search: Type.Optional(Type.String({ maxLength: 200 })),
  sort: Type.Optional(Type.Union([Type.Literal("source"), Type.Literal("destination")])),
  dir: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),
  issue: Type.Optional(Type.Union([Type.Literal("duplicate"), Type.Literal("misplaced"), Type.Literal("name")])),
  duplicateGroup: Type.Optional(Type.String({ pattern: "^[a-f0-9]{16}$" })),
}, { additionalProperties: false });

export function registerFileIssueRoutes(app: FastifyInstance, deps: { db: Kysely<Db>; container: ServiceContainer; requireAdmin: (request: any, reply: any) => Promise<unknown> }): void {
  app.get("/api/v1/jobs/file-issues", { schema: { querystring: Query } }, async (request, reply) => {
    if (!await deps.requireAdmin(request, reply)) return;
    const query = request.query as { libraryId: string; scheme?: string; page?: number; pageSize?: number; search?: string; sort?: "source" | "destination"; dir?: "asc" | "desc"; issue?: FileIssueKind; duplicateGroup?: string };
    let all: FileIssue[];
    try { all = await fileIssues(deps.db, deps.container, query.libraryId, query.scheme ?? "default"); }
    catch (error) { return reply.code((error as { statusCode?: number }).statusCode ?? 500).send({ error: safeJobError(error) }); }
    const counts = { duplicate: 0, misplaced: 0, name: 0 };
    for (const item of all) for (const issue of item.issues) counts[issue]++;
    const field = query.sort ?? "source", direction = query.dir === "desc" ? -1 : 1;
    const matched = filterIssues(all, query)
      .sort((a, b) => direction * compare(a[field], b[field]) || compare(a.fileId, b.fileId));
    const pageSize = query.pageSize ?? 25, start = ((query.page ?? 1) - 1) * pageSize;
    return { items: matched.slice(start, start + pageSize), total: matched.length, fixable: matched.filter(canFixIssue).length, counts };
  });
}
