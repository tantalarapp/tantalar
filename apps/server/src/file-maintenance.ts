import { randomUUID } from "node:crypto";
import { access, lstat, readdir, realpath, rmdir } from "node:fs/promises";
import { basename, dirname, extname, relative, sep } from "node:path";
import { constants } from "node:fs";
import { PluginDocumentStore, type Db, type MediaCatalogRecord } from "@tantalar/db";
import { sql, type Kysely } from "kysely";
import type { CapabilityProvider, ServiceContainer } from "./container.js";
import type { LibraryService } from "./library.js";
import type { Scheduler, JobProgress, JobResult } from "./scheduler.js";
import { safeJobError } from "./scheduler.js";
import { QualitySettings } from "./quality-settings.js";
import type { EventBus } from "./events.js";
import { VersionProfiles } from "./version-profiles.js";
import { canFixIssue, compare, fileIssues, filterIssues, type FileIssue, type FileIssueFilter } from "./file-issues.js";

/** `itemKey` is the identity that the plan was made for. Plans without it (version moves and older plans) skip that check. */
export interface RenameItem { fileId: string; versionId: string; itemKey?: string; source: string; destination: string; fingerprint: string; error?: string; createdDirectories?: Array<{ path: string; fingerprint: string }> }
interface RecycleItem { id: string; name: string; recycledAt: string; size: number; expired: boolean; fingerprint: string }
interface Plan { token: string; kind: "rename" | "recycle"; libraryId: string; createdAt: string; root: string; items: RenameItem[]; entries: RecycleItem[];
  /** A review of all file issues that match a filter. `items` holds only files that can move, and `skipped` all others. */
  review?: { scheme: string; skipped: SkippedFix[] } }
/** Paths are relative to the library root. */
interface SkippedFix { fileId: string; source: string; reason: string }
export interface ReviewQuery { view: "ready" | "skipped"; page?: number; pageSize?: number; search?: string; sort?: "source" | "destination" | "reason"; dir?: "asc" | "desc" }
const owner = "dev.tantalar.core.file-plans";
/** A review can hold a whole library, so these plans do not stay after they expire. */
const reviewOwner = "dev.tantalar.core.file-reviews";
const PLAN_AGE = 24 * 60 * 60_000;
const settingsOwner = "dev.tantalar.core.rename-settings";
/** Scheduler key of the automatic rename job in a library's owner. */
export const AUTO_RENAME_JOB = "auto-rename";
export const AUTO_RENAME_POLICY = "Automatic renames follow the rename settings of the library. Change them in Media > Matching > Rename.";
export interface RenameSettings { libraryId: string; enabled: boolean; scheme: string; time: string }
/** The saved settings and the scheme templates that the administrator approved when they turned automatic renames on. */
interface StoredRenameSettings { enabled: boolean; scheme: string; time: string; templates?: { episodeTemplate: string; movieTemplate: string } }
export type RenameScope = { fileIds: string[] } | { titles: Array<{ kind: "movie" | "series"; id: string }> };
/** Batch-read records by "movie:id" and "series:id". A kind in `failed` falls back to one read per file. */
interface MetadataRecords { found: Map<string, Record<string, unknown>>; failed: Set<"movie" | "series"> }
/** With `strict`, every field that the scheme templates use must exist, and an episode must exist in its series. */
interface PlanOptions { records?: MetadataRecords; sidecars?: (source: string) => void; strict?: { episodeTemplate: string; movieTemplate: string } }
const EPISODE_KEY = /^(.*):(S(\d{2,3})E(\d{2,4}))$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const PAGE = 100;
/** Playback learns the new paths of a review job after this many files. The refresh is slow, so a larger group stops the progress for seconds. */
const REFRESH_GROUP = 20;
const CHANGED = "The file or its details changed. Review the fixes again.";
const PLAYBACK_ACTIVE = "File has an active playback session.";
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const scopeError = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
const nonEmpty = (value: unknown) => typeof value === "string" && value.trim() !== "";
const fingerprint = (s: Awaited<ReturnType<typeof lstat>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;

function selectItems(plan: Plan, fileIds: readonly string[]): RenameItem[] {
  if (plan.kind !== "rename") throw scopeError("Only a rename preview accepts selected files.");
  const ids = new Set(fileIds);
  if (!ids.size) throw scopeError("Select at least one file.");
  const selected = plan.items.filter(item => ids.has(item.fileId));
  if (selected.length !== ids.size) throw scopeError("A selected file is not in this preview.");
  return selected;
}

/** A rename moves one file. Its subtitles and other companion files would stay behind under the old name. */
function refuseSidecars(source: string, listing: readonly string[], catalogPaths: ReadonlySet<string>) {
  const folder = dirname(source), name = basename(source);
  const companion = new RegExp(`^${escapeRegExp(basename(source, extname(source)))}[.\\s_\\[-]`, "i");
  if (listing.some(entry => /^(subs?|subtitles?)$/i.test(entry)
    || (entry !== name && companion.test(entry) && !catalogPaths.has(`${folder}${sep}${entry}`)))) {
    throw new Error("Sidecar files, for example subtitles, belong to this file. Tantalar does not move them. Rename all of them by hand, then scan the library.");
  }
}

export class FileMaintenance {
  private readonly store: PluginDocumentStore;
  constructor(private readonly db: Kysely<Db>, private readonly library: LibraryService, private readonly container: ServiceContainer, private readonly scheduler: Scheduler | undefined, private readonly bus: EventBus) { this.store = new PluginDocumentStore(db); }
  private async importer() {
    const provider = this.container.resolve("dev.tantalar.capability.importer");
    if (provider.pluginId !== "dev.tantalar.plugin.library") throw new Error("Tantalar needs its Library plugin for this. Turn it on in Plugins.");
    await provider.invoke("configure-roots", { importRoots: (await this.library.list()).filter(l => l.enabled).map(l => l.rootPath) });
    return provider;
  }
  private async planFile(file: MediaCatalogRecord, root: string, provider: CapabilityProvider, versionId: string, scheme: string, options: PlanOptions = {}): Promise<RenameItem> {
    const item: RenameItem = { fileId: file.fileId, versionId, itemKey: file.itemKey, source: file.path, destination: file.path, fingerprint: "" };
    try {
      const info = await lstat(file.path);
      if (info.isSymbolicLink() || !info.isFile() || !((await realpath(file.path)).startsWith(root + sep))) throw new Error("File is outside the library or is a symlink.");
      item.fingerprint = fingerprint(info);
      if (file.itemKey.startsWith("existing:")) throw new Error("Identify this file before renaming it.");
      if (/:S\d+E\d+-E\d+$/i.test(file.itemKey)) throw new Error("Renaming files with several episodes is not supported.");
      const episode = EPISODE_KEY.exec(file.itemKey);
      if (options.strict && episode && versionId !== "default") throw new Error("Review the episode version before renaming this file.");
      const mediaKind = episode ? "series" : "movie", id = episode?.[1] ?? file.itemKey;
      let record: Record<string, unknown>;
      if (options.records && !options.records.failed.has(mediaKind)) {
        const found = options.records.found.get(`${mediaKind}:${id}`);
        if (!found) throw new Error(`unknown ${mediaKind} ${id}`);
        record = found;
      } else record = await this.container.resolve(`dev.tantalar.capability.automation.${episode ? "series" : "movies"}`).invoke(episode ? "get-series" : "get-movie", episode ? { seriesId: id } : { movieId: id }) as Record<string, unknown>;
      const episodeRecord = Array.isArray(record.episodes) ? record.episodes.find(e => e.episodeKey === episode?.[2]) : undefined;
      // Automatic renames never guess a name from an episode code or a missing field.
      if (options.strict) {
        const template = episode ? options.strict.episodeTemplate : options.strict.movieTemplate;
        const uses = (field: string) => template.includes(`{${field}}`);
        // Existing catalog files lack the extra fields available during import.
        if (["codec", "language", "group", "edition"].some(uses)
          || (uses("year") && typeof record.year !== "number")
          || (uses("quality") && (!nonEmpty(file.quality) || file.quality.toLowerCase() === "unknown"))
          || (episode
            ? !episodeRecord || (uses("series") && !nonEmpty(record.name)) || (uses("title") && !nonEmpty(episodeRecord.title))
            : !nonEmpty(record.title) || ["series", "season", "seasonPad2", "episode", "episodePad2"].some(uses))) {
          throw new Error("Metadata is incomplete. Rename this file after a review.");
        }
      }
      const version = episode ? null : await new VersionProfiles(this.db).get(versionId);
      const result = await provider.invoke("preview-rename", { scheme, destinationRoot: root, kind: mediaKind, title: episode ? episodeRecord?.title ?? episode[2] : record.title,
        versionId, versionName: version?.name,
        // Automatic runs render with the approved templates, so a template saved during the run cannot replace them.
        ...(options.strict ? { episodeTemplate: options.strict.episodeTemplate, movieTemplate: options.strict.movieTemplate } : {}),
        series: record.name, year: record.year, quality: file.quality, ext: extname(file.path), ...(episode ? { season: Number(episode[3]), episode: Number(episode[4]) } : {}) }) as { path: string };
      item.destination = result.path;
      if (!result.path.startsWith(root + sep) || relative(root, result.path).split(sep).includes("..")) throw new Error("Destination escapes its library.");
      const occupied = await this.db.selectFrom("media_catalog").select("fileId").where("path", "=", result.path).where("fileId", "!=", file.fileId).executeTakeFirst();
      if (occupied) throw new Error("Destination belongs to another catalog file.");
      if (result.path !== file.path) {
        const target = await lstat(result.path).catch(error => { if (error.code === "ENOENT") return null; throw error; });
        if (target && (options.strict || !target.isFile() || target.dev !== info.dev || target.ino !== info.ino)) throw new Error("Destination already exists.");
        options.sidecars?.(file.path);
      }
    } catch (error) { item.error = safeJobError(error); }
    return item;
  }
  private async noPlayback(fileId: string) {
    if (!this.container.hasProviders("dev.tantalar.capability.serving")) return;
    const { sessions } = await this.container.resolve("dev.tantalar.capability.serving").invoke("playback-sessions", {}) as { sessions: Array<{ fileId: string; endedAt?: unknown }> };
    if (sessions.some(session => session.fileId === fileId && !session.endedAt)) throw new Error(PLAYBACK_ACTIVE);
  }
  /** The sidecar check of the automatic renames, for a known set of files: one listing for each folder and one query. */
  private async sidecarCheck(sources: readonly string[]): Promise<(source: string) => void> {
    const folders = [...new Set(sources.map(source => dirname(source)))];
    const listings = new Map<string, string[] | Error>();
    for (const folder of folders) listings.set(folder, await readdir(folder).catch((error: Error) => error));
    const siblings = folders.length ? await this.db.selectFrom("media_catalog").select("path")
      .where(eb => eb.or(folders.map(folder => eb(sql`substr(${sql.ref("path")}, 1, ${[...folder].length + 1})`, "=", folder + sep)))).execute() : [];
    const catalogPaths = new Set(siblings.map(row => row.path));
    return source => {
      const listing = listings.get(dirname(source))!;
      if (listing instanceof Error && (listing as NodeJS.ErrnoException).code !== "ENOENT") throw listing;
      // A retry of an interrupted rename finds the file under its new name already.
      if (listing instanceof Error || !listing.includes(basename(source))) return;
      refuseSidecars(source, listing, catalogPaths);
    };
  }
  /** A rename must keep the inode: both folders are writable and on the same filesystem. */
  private async checkMove(item: RenameItem) {
    if (item.source === item.destination) return;
    await access(dirname(item.source), constants.W_OK | constants.X_OK);
    let parent = dirname(item.destination);
    while (!(await lstat(parent).catch(error => { if (error.code === "ENOENT") return null; throw error; }))) parent = dirname(parent);
    await access(parent, constants.W_OK | constants.X_OK);
    if ((await lstat(parent)).dev !== (await lstat(item.source)).dev) throw new Error("The target name is on another filesystem.");
  }
  /** Read the movie and series records of several files in two batch calls. */
  private async records(files: readonly MediaCatalogRecord[]): Promise<MetadataRecords> {
    const records: MetadataRecords = { found: new Map(), failed: new Set() };
    const series = new Map<string, Set<string>>(), movies = new Set<string>();
    for (const file of files) {
      if (file.itemKey.startsWith("existing:") || /:S\d+E\d+-E\d+$/i.test(file.itemKey)) continue;
      const episode = EPISODE_KEY.exec(file.itemKey);
      if (!episode) { movies.add(file.itemKey); continue; }
      const keys = series.get(episode[1]!) ?? new Set<string>();
      keys.add(episode[2]!); series.set(episode[1]!, keys);
    }
    try {
      if (series.size) {
        const result = await this.container.resolve("dev.tantalar.capability.automation.series").invoke("get-series-batch", {
          seriesIds: [...series.keys()], enrichOnly: true, episodeKeys: Object.fromEntries([...series].map(([id, keys]) => [id, [...keys]])),
        }) as { series?: Record<string, Record<string, unknown>> };
        for (const [id, record] of Object.entries(result.series ?? {})) records.found.set(`series:${id}`, record);
      }
    } catch { records.failed.add("series"); }
    try {
      if (movies.size) {
        const result = await this.container.resolve("dev.tantalar.capability.automation.movies").invoke("get-movies", { movieIds: [...movies], enrichOnly: true }) as { movies?: Record<string, Record<string, unknown>> };
        for (const [id, record] of Object.entries(result.movies ?? {})) records.found.set(`movie:${id}`, record);
      }
    } catch { records.failed.add("movie"); }
    return records;
  }
  async prepareVersionMove(file: MediaCatalogRecord, versionId: string): Promise<RenameItem> {
    const provider = this.container.resolve("dev.tantalar.capability.importer");
    const status = await provider.invoke("file-work-status", {}) as { busy: boolean };
    if (status.busy) throw Object.assign(new Error("An import is running. Try again when it finishes."), { statusCode: 409 });
    try {
      const library = await this.library.get(file.libraryId);
      if (!library.enabled) throw new Error("Library is disabled.");
      const root = await realpath(library.rootPath);
      const { itemKey: _itemKey, ...item } = await this.planFile(file, root, await this.importer(), versionId, "default", { sidecars: await this.sidecarCheck([file.path]) });
      // The match writes its new identity before the move, so a version move does not compare it.
      if (item.error) throw new Error(item.error);
      await this.noPlayback(file.fileId);
      await this.checkMove(item);
      return item;
    } catch (error) { throw Object.assign(error as Error, { statusCode: 409 }); }
  }
  /** Shared reviewed rename execution. The caller holds the library lock. */
  async renameFile(libraryId: string, item: RenameItem, refuseBusy = false, recovery = false): Promise<void> {
    if (item.source === item.destination) return;
    const root = await realpath((await this.library.get(libraryId)).rootPath);
    const provider = await this.importer();
    const current = await this.db.selectFrom("media_catalog").selectAll().where("fileId", "=", item.fileId).executeTakeFirst();
    if (!current || current.libraryId !== libraryId || current.versionId !== item.versionId || ![item.source, item.destination].includes(current.path)
      || (item.itemKey !== undefined && current.itemKey !== item.itemKey)) throw new Error("Catalog changed since preview.");
    const occupied = await this.db.selectFrom("media_catalog").select("fileId").where("path", "=", item.destination).where("fileId", "!=", item.fileId).executeTakeFirst();
    if (occupied) throw new Error("Destination belongs to another catalog file.");
    await this.noPlayback(item.fileId);
    const result = await provider.invoke("rename-file", { root, source: item.source, destination: item.destination, fingerprint: item.fingerprint, refuseBusy, recovery,
      // Leave most of the 10-second IPC budget for persistence after admission.
      ...(recovery ? { waitMs: 2000 } : {}) }) as { busy?: boolean; createdDirectories?: RenameItem["createdDirectories"] };
    if (result.busy) throw Object.assign(new Error("An import is running. Try again when it finishes."), { statusCode: 409 });
    item.createdDirectories = result.createdDirectories;
    await this.db.transaction().execute(async trx => {
      const updatedAt = new Date().toISOString();
      await trx.updateTable("media_catalog").set({ path: item.destination, updatedAt }).where("fileId", "=", item.fileId).execute();
      await trx.updateTable("download_jobs").set({ importHandoffPath: item.destination, updatedAt })
        .where("itemKey", "=", current.itemKey).where("importHandoffPath", "=", item.source).execute();
    });
  }
  async undoRename(libraryId: string, item: RenameItem): Promise<void> {
    if (item.source === item.destination) return;
    const target = await lstat(item.destination).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (target) {
      if (fingerprint(target) !== item.fingerprint) throw new Error("The renamed file changed before recovery.");
      await this.renameFile(libraryId, { ...item, source: item.destination, destination: item.source }, false, true);
    } else if (fingerprint(await lstat(item.source)) !== item.fingerprint) throw new Error("The source file changed before recovery.");
    for (const directory of item.createdDirectories ?? []) {
      try {
        const current = await lstat(directory.path);
        if (!current.isDirectory() || `${current.dev}:${current.ino}` !== directory.fingerprint) continue;
        await rmdir(directory.path);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          console.warn("Move recovery could not remove an empty directory.", directory.path, safeJobError(error));
        }
      }
    }
  }
  /** File ids of a rename scope, in file id order. A scope is never widened: a file or title outside the library fails. */
  private async scopeFileIds(libraryId: string, scope: RenameScope): Promise<string[]> {
    if ("fileIds" in scope) {
      const ids = [...new Set(scope.fileIds)];
      if (!ids.length) throw scopeError("Select at least one file.");
      const rows = await this.db.selectFrom("media_catalog").select("fileId").where("libraryId", "=", libraryId).where("fileId", "in", ids).execute();
      if (rows.length !== ids.length) throw scopeError("A selected file is not in this library.");
      return rows.map(row => row.fileId).sort();
    }
    const titles = [...new Map(scope.titles.map(title => [`${title.kind}:${title.id}`, title])).values()];
    if (!titles.length) throw scopeError("Select at least one title.");
    const ids = new Set<string>();
    for (let index = 0; index < titles.length; index += 100) {
      const chunk = titles.slice(index, index + 100);
      const rows = await this.db.selectFrom("media_catalog").select(["fileId", "itemKey"]).where("libraryId", "=", libraryId)
        .where(eb => eb.or(chunk.map(title => title.kind === "movie" ? eb("itemKey", "=", title.id)
          : eb(sql`substr(${sql.ref("itemKey")}, 1, ${title.id.length + 2})`, "=", `${title.id}:S`)))).execute();
      for (const title of chunk) {
        const episode = new RegExp(`^${escapeRegExp(title.id)}:S\\d+E\\d+(?:-E\\d+)?$`, "i");
        const matched = rows.filter(row => title.kind === "movie" ? row.itemKey === title.id : episode.test(row.itemKey));
        if (!matched.length) throw scopeError(`A selected ${title.kind === "movie" ? "movie" : "series"} has no files in this library.`);
        for (const row of matched) ids.add(row.fileId);
      }
    }
    return [...ids].sort();
  }
  async preview(libraryId: string, kind: "rename" | "recycle", scheme = "default", page = 1, scope?: RenameScope) {
    if (scope && kind !== "rename") throw scopeError("Only a rename preview accepts selected files or titles.");
    const lib = await this.library.get(libraryId);
    if (!lib.enabled) throw new Error("Library is disabled.");
    const root = await realpath(lib.rootPath);
    const provider = await this.importer();
    const plan: Plan = { token: randomUUID(), kind, libraryId, root, createdAt: new Date().toISOString(), items: [], entries: [] };
    let total: number;
    if (kind === "recycle") {
      const settings = await new QualitySettings(this.db).read();
      plan.entries = ((await provider.invoke("recycle-preview", { root, days: settings.recycleBinDays })) as { entries: RecycleItem[] }).entries;
      total = plan.entries.length;
    } else {
      let files: MediaCatalogRecord[];
      if (scope) {
        const ids = await this.scopeFileIds(libraryId, scope);
        total = ids.length;
        const pageIds = ids.slice((page - 1) * PAGE, page * PAGE);
        files = pageIds.length ? await this.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryId).where("fileId", "in", pageIds).orderBy("fileId").execute() : [];
      } else {
        total = Number((await this.db.selectFrom("media_catalog").select(eb => eb.fn.countAll<number>().as("count")).where("libraryId", "=", libraryId).executeTakeFirstOrThrow()).count);
        files = await this.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryId).orderBy("fileId").limit(PAGE).offset((page - 1) * PAGE).execute();
      }
      const records = await this.records(files);
      const sidecars = await this.sidecarCheck(files.map(file => file.path));
      const destinations = new Map<string, RenameItem>();
      for (const file of files) {
        const item = await this.planFile(file, root, provider, file.versionId, scheme, { records, sidecars });
        const other = item.error ? undefined : destinations.get(item.destination);
        // Mark both files, so a subset cannot apply one of them.
        if (other) { item.error = "Two files map to the same destination."; other.error ??= item.error; }
        if (!item.error) destinations.set(item.destination, item);
        plan.items.push(item);
      }
    }
    await this.store.put(owner, plan.token, plan);
    return { ...plan, root: undefined, total, items: plan.items.map(({ fingerprint: _fingerprint, ...item }) => ({ ...item, source: relative(root, item.source), destination: relative(root, item.destination) })), entries: plan.entries.map(({ fingerprint: _fingerprint, ...entry }) => entry) };
  }
  private async plan(token: string): Promise<Plan | undefined> {
    return (await this.store.get(owner, token) ?? await this.store.get(reviewOwner, token))?.doc as Plan | undefined;
  }
  private async currentPlan(token: string): Promise<Plan> {
    const plan = await this.plan(token);
    if (!plan || Date.parse(plan.createdAt) < Date.now() - PLAN_AGE) throw new Error("Preview expired. Create a new preview.");
    return plan;
  }
  /**
   * Review every file issue that matches the filter, over all pages of the list. The checks are those of the daily
   * rename, so a file with missing details, a companion file or an occupied target stays in place.
   * Returns a summary. `reviewPage` reads the files.
   */
  async reviewFixes(libraryId: string, scheme: string, filter: FileIssueFilter) {
    const lib = await this.library.get(libraryId);
    if (!lib.enabled) throw new Error("Library is disabled.");
    const root = await realpath(lib.rootPath);
    const provider = await this.importer();
    const strict = await this.scheme(scheme);
    if (!strict) throw scopeError(`Unknown naming scheme ${scheme}.`);
    const matched = filterIssues(await fileIssues(this.db, this.container, libraryId, scheme), filter);
    const items: RenameItem[] = [], skipped: SkippedFix[] = [];
    const skip = ({ fileId, source }: FileIssue, reason: string) => skipped.push({ fileId, source, reason });
    const candidates = matched.filter(issue => {
      if (canFixIssue(issue)) return true;
      skip(issue, issue.issues.includes("duplicate") ? "Suspected duplicate. Compare the copies first." : issue.error ?? "No change");
      return false;
    });
    for (let index = 0; index < candidates.length; index += PAGE) {
      const chunk = candidates.slice(index, index + PAGE);
      const files = new Map((await this.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryId)
        .where("fileId", "in", chunk.map(issue => issue.fileId)).execute()).map(file => [file.fileId, file]));
      const records = await this.records([...files.values()]);
      const sidecars = await this.sidecarCheck([...files.values()].map(file => file.path));
      for (const issue of chunk) {
        const file = files.get(issue.fileId);
        if (!file) { skip(issue, CHANGED); continue; }
        const item = await this.planFile(file, root, provider, file.versionId, scheme, { records, sidecars, strict });
        try {
          if (item.error) throw new Error(item.error);
          if (relative(root, item.source) !== issue.source || relative(root, item.destination) !== issue.destination) throw new Error(CHANGED);
          await this.checkMove(item);
          items.push(item);
        } catch (error) { skip(issue, safeJobError(error)); }
      }
    }
    const plan: Plan = { token: randomUUID(), kind: "rename", libraryId, root, createdAt: new Date().toISOString(), items, entries: [], review: { scheme, skipped } };
    await this.db.deleteFrom("plugin_documents").where("pluginId", "=", reviewOwner).where("updatedAt", "<", new Date(Date.now() - PLAN_AGE).toISOString()).execute();
    await this.store.put(reviewOwner, plan.token, plan);
    const names = items.filter(item => basename(item.source) !== basename(item.destination)).length;
    const folders = items.filter(item => dirname(item.source) !== dirname(item.destination)).length;
    const reasons = new Map<string, number>();
    for (const { reason } of skipped) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    return { token: plan.token, libraryId, scheme, total: matched.length, ready: items.length, names, folders, both: names + folders - items.length,
      skipped: skipped.length, reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || compare(a.reason, b.reason)).slice(0, 5) };
  }
  /** One page of a stored review. */
  async reviewPage(token: string, query: ReviewQuery) {
    const plan = await this.currentPlan(token);
    if (!plan.review) throw scopeError("This preview is not a review of all fixes.");
    const all: Array<{ fileId: string; source: string; destination?: string; reason?: string }> = query.view === "skipped" ? plan.review.skipped
      : plan.items.map(item => ({ fileId: item.fileId, source: relative(plan.root, item.source), destination: relative(plan.root, item.destination) }));
    const search = query.search?.trim().toLowerCase();
    const field = query.sort ?? "source", direction = query.dir === "desc" ? -1 : 1;
    const matched = all.filter(item => !search || [item.source, item.destination, item.reason].some(text => text?.toLowerCase().includes(search)))
      .sort((a, b) => direction * compare(a[field] ?? "", b[field] ?? "") || compare(a.source, b.source) || compare(a.fileId, b.fileId));
    const pageSize = Math.min(PAGE, query.pageSize ?? 25), start = ((query.page ?? 1) - 1) * pageSize;
    return { items: matched.slice(start, start + pageSize), total: matched.length };
  }
  /** Start an approved plan. With fileIds, only those files of a rename plan run, and only they must be free of errors. */
  async apply(token: string, fileIds?: string[]) {
    const plan = await this.currentPlan(token);
    if (plan.review && !plan.items.length) throw new Error("This review has no files to rename.");
    const selected = fileIds ? selectItems(plan, fileIds) : plan.items;
    if (selected.some(item => item.error)) throw new Error(fileIds ? "Resolve preview errors in the selected files before applying changes." : "Resolve preview errors before applying changes.");
    if (!this.scheduler) throw new Error("Jobs are unavailable, so the change cannot start. Restart Tantalar, then try again.");
    return this.scheduler.dispatch(`core.library.${plan.libraryId}::${plan.kind === "rename" ? "rename" : "recycle-cleanup"}`, null, { planToken: token, ...(fileIds ? { fileIds: selected.map(item => item.fileId) } : {}) });
  }
  async renameSettings(libraryId: string): Promise<RenameSettings> {
    await this.library.get(libraryId);
    const { enabled, scheme, time } = await this.storedSettings(libraryId);
    return { libraryId, enabled, scheme, time };
  }
  private async storedSettings(libraryId: string): Promise<StoredRenameSettings> {
    const doc = (await this.store.get(settingsOwner, libraryId))?.doc as Partial<StoredRenameSettings> | undefined;
    return { enabled: doc?.enabled === true, scheme: typeof doc?.scheme === "string" ? doc.scheme : "default", time: typeof doc?.time === "string" && TIME.test(doc.time) ? doc.time : "04:00", ...(doc?.templates ? { templates: doc.templates } : {}) };
  }
  /**
   * Save the rename policy of a library. Turning it on records the scheme templates as approved;
   * a run refuses to start after they change, until an administrator saves the settings again.
   */
  async saveRenameSettings(input: RenameSettings & Pick<StoredRenameSettings, "templates">): Promise<RenameSettings> {
    if (!TIME.test(input.time)) throw scopeError("Use a time of HH:mm in UTC.");
    await this.library.get(input.libraryId);
    const stored: StoredRenameSettings = { enabled: input.enabled, scheme: input.scheme, time: input.time };
    if (input.enabled) {
      const found = await this.scheme(input.scheme);
      if (!found) throw scopeError("Unknown naming scheme.");
      if (!input.templates) throw scopeError("Review both naming templates before enabling daily renames.");
      if (found.episodeTemplate !== input.templates.episodeTemplate || found.movieTemplate !== input.templates.movieTemplate) {
        throw Object.assign(new Error("The naming scheme changed. Review the current templates before saving again."), { statusCode: 409 });
      }
      stored.templates = found;
    }
    await this.store.put(settingsOwner, input.libraryId, stored);
    await this.syncSchedule(input.libraryId);
    return { libraryId: input.libraryId, enabled: stored.enabled, scheme: stored.scheme, time: stored.time };
  }
  /** A removed library keeps no rename policy, so a later library never inherits it. */
  async forgetLibrary(libraryId: string) { await this.store.delete(settingsOwner, libraryId); }
  /** Make the scheduler row follow the saved policy. No write when it already does. */
  async syncSchedule(libraryId: string) {
    if (!this.scheduler) return;
    const settings = await this.storedSettings(libraryId);
    await this.scheduler.applyPolicy(`core.library.${libraryId}::${AUTO_RENAME_JOB}`, `daily ${settings.time}`, settings.enabled);
  }
  private async scheme(name: string) {
    const { schemes } = await (await this.importer()).invoke("list-schemes", {}) as { schemes?: Array<{ name: string; episodeTemplate: string; movieTemplate: string }> };
    const found = schemes?.find(scheme => scheme.name === name);
    return found ? { episodeTemplate: found.episodeTemplate, movieTemplate: found.movieTemplate } : undefined;
  }
  /**
   * Remove the incomplete copies that a stop of the server left in the recycle folder. A scan calls this, because
   * the disk is awake then: a recycle folder that keeps files forever has no daily cleanup.
   */
  async removeStoppedCopies(libraryId: string): Promise<void> {
    if ((await new QualitySettings(this.db).read()).recycleBinDays) return;
    const root = await realpath((await this.library.get(libraryId)).rootPath);
    await (await this.importer()).invoke("recycle-cleanup", { root, days: 0 });
  }
  async run(libraryId: string, kind: "rename" | "recycle", runId: string, token?: string, fileIds?: string[], progress?: (progress: JobProgress) => void): Promise<JobResult> {
    return this.library.exclusive(libraryId, async (): Promise<JobResult> => {
      const lib = await this.library.get(libraryId);
      if (!lib.enabled) return { state: "skipped", outcome: "Library is disabled." };
      const days = kind === "recycle" ? (await new QualitySettings(this.db).read()).recycleBinDays : undefined;
      // Do not wake an offline library for a disabled schedule. Manual plans still validate the root.
      if (days === 0 && !token) return { state: "skipped", outcome: "Recycle-bin cleanup is disabled by the retention policy." };
      const root = await realpath(lib.rootPath);
      const plan = token ? await this.plan(token) : undefined;
      if (token && (!plan || plan.libraryId !== libraryId || plan.kind !== kind || plan.root !== root)) throw new Error("Preview no longer matches this library.");
      const provider = await this.importer();
      if (kind === "recycle") {
        if (!days) return { state: "skipped", outcome: "Recycle-bin cleanup is disabled by the retention policy." };
        const result = await provider.invoke("recycle-cleanup", { root, days, ...(plan ? { entries: plan.entries.filter(e => e.expired).map(({ id, fingerprint }) => ({ id, fingerprint })) } : {}) }) as { removed: number; bytes: number };
        return { outcome: `${result.removed} expired recycle-bin files removed.`, counts: { ...result } };
      }
      if (!plan) return { state: "blocked", outcome: "Create and approve a rename preview in Media > Matching > Rename." };
      const items = fileIds ? selectItems(plan, fileIds) : plan.items;
      if (items.some(i => i.error)) throw new Error("Rename preview contains errors.");
      if (plan.review) return this.runReview(plan, items, runId, progress);
      let renamed = 0, unchanged = 0, failed = 0;
      const reasons: string[] = [];
      // A subtitle can arrive after the preview.
      const sidecars = await this.sidecarCheck(items.filter(item => item.source !== item.destination).map(item => item.source));
      for (const item of items) {
        if (item.source === item.destination) { unchanged++; continue; }
        try {
          sidecars(item.source);
          await this.renameFile(libraryId, item);
          await this.library.refreshCatalogEntry(item.fileId);
          await this.bus.publish({ type: "dev.tantalar.event.job.file.renamed", producer: "dev.tantalar.core.scheduler", subject: item.fileId, correlationId: runId, payload: { libraryId, fileId: item.fileId } });
          renamed++;
        } catch (error) { failed++; reasons.push(`${relative(root, item.source)}: ${safeJobError(error)}`); }
      }
      return { state: failed ? "partial" : "succeeded", outcome: `${renamed} renamed, ${unchanged} unchanged, ${failed} failed.`, counts: { renamed, unchanged, failed }, reasons };
    });
  }

  /**
   * Rename the files of an approved review. The caller holds the library lock. Each group of files is compared with the
   * current catalog first: a file that is now a suspected duplicate, has another target or shares it stays in place.
   */
  private async runReview(plan: Plan, items: readonly RenameItem[], runId: string, progress?: (progress: JobProgress) => void): Promise<JobResult> {
    const { libraryId, root } = plan, { scheme } = plan.review!;
    const counts = { renamed: 0, unchanged: 0, changed: 0, failed: 0, deferred: 0 };
    const reasons: string[] = [];
    let done = 0, stopped = false, refreshFailed = false;
    const note = (item: RenameItem, reason: string) => reasons.push(`${relative(root, item.source)}: ${reason}`);
    const renamed: string[] = [];
    const refresh = async () => {
      const fileIds = renamed.splice(0);
      if (!fileIds.length) return;
      try { await this.library.refreshCatalogEntries(fileIds); }
      catch (error) {
        refreshFailed = true;
        reasons.unshift(`Renamed files are saved, but playback could not refresh: ${safeJobError(error)} Restart the server before playback.`);
      }
      for (const fileId of fileIds) await this.bus.publish({ type: "dev.tantalar.event.job.file.renamed", producer: "dev.tantalar.core.scheduler", subject: fileId, correlationId: runId, payload: { libraryId, fileId } });
    };
    progress?.({ done, total: items.length });
    for (let index = 0; index < items.length && !stopped; index += PAGE) {
      const chunk = items.slice(index, index + PAGE);
      let issues: Map<string, FileIssue>, paths: Map<string, string>, sidecars: (source: string) => void;
      try {
        issues = new Map((await fileIssues(this.db, this.container, libraryId, scheme)).map(issue => [issue.fileId, issue]));
        paths = new Map((await this.db.selectFrom("media_catalog").select(["fileId", "path"]).where("fileId", "in", chunk.map(item => item.fileId)).execute()).map(row => [row.fileId, row.path]));
        sidecars = await this.sidecarCheck(chunk.map(item => item.source));
      } catch (error) {
        if (!index) throw error;
        // Files moved already, so the run keeps its counts and leaves the rest in place.
        reasons.unshift(`The check of the next files failed: ${safeJobError(error)}`);
        break;
      }
      for (const item of chunk) {
        const issue = issues.get(item.fileId);
        try {
          // A retry finds the files that the first run moved.
          if (paths.get(item.fileId) === item.destination) counts.unchanged++;
          else if (issue?.issues.includes("duplicate")) { counts.changed++; note(item, "Now a suspected duplicate. Compare the copies first."); }
          else if (!issue || issue.error || issue.source !== relative(root, item.source) || issue.destination !== relative(root, item.destination)) {
            counts.changed++; note(item, issue?.error ?? CHANGED);
          } else {
            sidecars(item.source);
            // After an interrupted move the file has its new name already. The rename then only corrects the catalog.
            await this.checkMove(item).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
            await this.renameFile(libraryId, item, true);
            counts.renamed++;
            renamed.push(item.fileId);
          }
        } catch (error) {
          if (error instanceof Error && error.message === PLAYBACK_ACTIVE) { counts.deferred++; note(item, PLAYBACK_ACTIVE); }
          else if ((error as { statusCode?: number }).statusCode === 409 && /import is running/i.test((error as Error).message)) {
            reasons.unshift("An import started, so the remaining files stay in place. Review the fixes again after it.");
            stopped = true;
            break;
          } else { counts.failed++; note(item, safeJobError(error)); }
        }
        progress?.({ done: ++done, total: items.length });
        if (renamed.length >= REFRESH_GROUP) await refresh();
      }
      await refresh();
    }
    counts.deferred += items.length - done;
    const parts = [`${counts.renamed} renamed`, ...(counts.unchanged ? [`${counts.unchanged} already correct`] : []), ...(counts.changed ? [`${counts.changed} changed since the review`] : []),
      ...(counts.failed ? [`${counts.failed} failed`] : []), ...(counts.deferred ? [`${counts.deferred} left for later`] : [])];
    return { state: counts.changed || counts.failed || counts.deferred || refreshFailed ? "partial" : "succeeded", outcome: `${parts.join(", ")}.`, counts, reasons };
  }

  /**
   * Daily automatic renames of one library. Each identified file goes through the reviewed planFile checks again,
   * and only files that pass every check move. Suspected duplicates, files with sidecars, shared destinations,
   * incomplete metadata and plan errors stay in place for a review. Nothing is deleted.
   */
  async autoRename(libraryId: string, runId: string): Promise<JobResult> {
    if (this.library.isBusy(libraryId)) return { state: "blocked", outcome: "Library file work is running. Automatic renames will retry at the next scheduled time." };
    return this.library.exclusive(libraryId, async (): Promise<JobResult> => {
      const settings = await this.storedSettings(libraryId);
      if (!settings.enabled) return { state: "skipped", outcome: "Automatic renames are off for this library. Turn them on in Media > Matching > Rename." };
      const lib = await this.library.get(libraryId);
      if (!lib.enabled) return { state: "skipped", outcome: "Library is disabled." };
      const root = await realpath(lib.rootPath);
      const provider = await this.importer();
      const templates = await this.scheme(settings.scheme);
      if (!templates || templates.episodeTemplate !== settings.templates?.episodeTemplate || templates.movieTemplate !== settings.templates?.movieTemplate) {
        return { state: "blocked", outcome: `The naming scheme "${settings.scheme}" changed after automatic renames were turned on. Review it, then save the rename settings again in Media > Matching > Rename.` };
      }
      if ((await provider.invoke("file-work-status", {}) as { busy: boolean }).busy) return { state: "blocked", outcome: "An import is running. Automatic renames run again at the next scheduled time." };
      const files = await this.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryId).orderBy("fileId").execute();
      // Suspected duplicates need a review, never a rename: one managed item and version with several files, or one
      // imported content hash and version with several files, also when the files name different items.
      const sameItem = new Set((await this.db.selectFrom("media_catalog").select(["itemKey", "versionId"]).where("libraryId", "=", libraryId)
        .where("itemKey", "not like", "existing:%").groupBy(["itemKey", "versionId"]).having(eb => eb.fn.countAll(), ">", 1).execute())
        .map(row => `${row.itemKey}\u0000${row.versionId}`));
      const sameContent = new Set((await this.db.selectFrom("media_catalog").select(["sourceHash", "versionId"]).where("libraryId", "=", libraryId)
        .where("method", "!=", "existing").groupBy(["sourceHash", "versionId"]).having(eb => eb.fn.countAll(), ">", 1).execute())
        .map(row => `${row.sourceHash}\u0000${row.versionId}`));
      const duplicate = (file: MediaCatalogRecord) => sameItem.has(`${file.itemKey}\u0000${file.versionId}`)
        || (file.method !== "existing" && sameContent.has(`${file.sourceHash}\u0000${file.versionId}`));
      const catalogPaths = new Set(files.map(file => file.path));
      const review: string[] = [], failures: string[] = [];
      const note = (path: string, reason: string) => review.push(`${relative(root, path)}: ${reason}`);
      let unchanged = 0;
      const planned: RenameItem[] = [];
      const candidates = files.filter(file => {
        if (file.itemKey.startsWith("existing:")) return false;
        if (duplicate(file)) { note(file.path, "Suspected duplicate. Review it in Media > Matching > File issues."); return false; }
        return true;
      });
      for (let index = 0; index < candidates.length; index += 200) {
        const batch = candidates.slice(index, index + 200);
        const records = await this.records(batch);
        for (const file of batch) {
          const item = await this.planFile(file, root, provider, file.versionId, settings.scheme, { records, strict: templates });
          if (item.error) note(file.path, item.error);
          else if (item.source === item.destination) unchanged++;
          else planned.push(item);
        }
      }
      const targets = new Map<string, number>();
      for (const item of planned) targets.set(item.destination, (targets.get(item.destination) ?? 0) + 1);
      const listings = new Map<string, string[]>();
      const renamed: RenameItem[] = [];
      let failed = 0, deferred = 0;
      for (const [index, item] of planned.entries()) {
        try {
          if (targets.get(item.destination)! > 1) throw new Error("Two files map to the same destination.");
          const folder = dirname(item.source);
          if (!listings.has(folder)) listings.set(folder, await readdir(folder));
          refuseSidecars(item.source, listings.get(folder)!, catalogPaths);
          await this.checkMove(item);
        } catch (error) { note(item.source, safeJobError(error)); continue; }
        try {
          await this.renameFile(libraryId, item, true);
          renamed.push(item);
        } catch (error) {
          if (error instanceof Error && error.message === PLAYBACK_ACTIVE) {
            deferred++;
            continue;
          }
          if ((error as { statusCode?: number }).statusCode === 409 && /import is running/i.test((error as Error).message)) {
            deferred += planned.length - index;
            break;
          }
          failed++;
          failures.push(`${relative(root, item.source)}: ${safeJobError(error)}`);
        }
      }
      let refreshFailed = false;
      if (renamed.length) {
        try { await this.library.refreshCatalogEntries(renamed.map(item => item.fileId)); }
        catch (error) {
          refreshFailed = true;
          failures.unshift(`Renamed files are saved, but playback could not refresh: ${safeJobError(error)} Restart the server before playback.`);
        }
        for (const item of renamed) await this.bus.publish({ type: "dev.tantalar.event.job.file.renamed", producer: "dev.tantalar.core.scheduler", subject: item.fileId, correlationId: runId, payload: { libraryId, fileId: item.fileId, automatic: true } });
      }
      const counts = { renamed: renamed.length, unchanged, review: review.length, failed, deferred };
      return {
        state: failed || deferred || refreshFailed ? "partial" : "succeeded",
        outcome: `${counts.renamed} renamed, ${unchanged} unchanged, ${review.length} need review, ${failed} failed${deferred ? `, ${deferred} deferred during playback or import` : ""}.`,
        counts, reasons: [...failures, ...review],
      };
    });
  }
}
