/**
 * Recycle one reviewed extra copy of a suspected duplicate. The file moves into the
 * library plugin's recycle bin with its bytes and metadata; nothing is deleted. A
 * preview names the file to remove and the related file to keep, and the recycle
 * repeats every check under the library lock before anything moves.
 */
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { relative, sep } from "node:path";
import type { FastifyInstance } from "fastify";
import { Type } from "@sinclair/typebox";
import type { Kysely } from "kysely";
import { PluginDocumentStore, type Db, type MediaCatalogRecord } from "@tantalar/db";
import type { ServiceContainer } from "./container.js";
import type { LibraryService } from "./library.js";
import { fileBluRayRemux, remuxField, type FileSource } from "./file-sources.js";
import { fileVideoCodec, type MediaProbeDetail } from "./media-probe.js";
import type { FileVideoCodecName } from "@tantalar/contracts";
import { QualitySettings } from "./quality-settings.js";
import { VersionProfiles } from "./version-profiles.js";
import { safeJobError } from "./scheduler.js";
import { duplicateGroups, duplicateReason } from "./duplicate-evidence.js";

type Reason = "item" | "content" | "name";
interface FileView { fileId: string; path: string; quality: string; videoCodec?: FileVideoCodecName; bluRayRemux?: true; sizeBytes: number }
interface Snapshot { fileId: string; libraryId: string; itemKey: string; versionId: string; path: string; fingerprint: string }
/**
 * The kept file takes over the removed file's title. `assign`: the kept file is unmatched and gets the title.
 * `replace`: the removed file is the movie's primary file and the kept file becomes primary. `primary` is the acquired guid seen at review.
 */
interface Transfer { movieId: string; versionId: string; primary: string; assign: boolean; replace: boolean }
interface Plan { token: string; createdAt: string; reason: Reason; remove: Snapshot; keep: Snapshot; transfer?: Transfer }
interface Checked { reason: Reason; root: string; remove: Snapshot; keep: Snapshot; removeView: FileView; keepView: FileView; canSwap: boolean; transfer?: Transfer }
interface Rule { denied?: string; transfer?: Transfer }

const OWNER = "dev.tantalar.core.duplicate-recycle";
const IMPORTER = "dev.tantalar.capability.importer";
const SERVING = "dev.tantalar.capability.serving";
const MOVIES = "dev.tantalar.capability.automation.movies";
const LIBRARY_PLUGIN = "dev.tantalar.plugin.library";
const PLAN_TTL_MS = 15 * 60_000;
const unmatched = (row: MediaCatalogRecord) => row.itemKey.startsWith("existing:");
const isMovie = (row: MediaCatalogRecord) => !unmatched(row) && !/:S\d+E\d+(?:-E\d+)?$/i.test(row.itemKey);
const refuse = (message: string, statusCode = 409): never => { throw Object.assign(new Error(message), { statusCode }); };

export class DuplicateRecycle {
  private readonly store: PluginDocumentStore;
  /** A title transfer holds the same version lock as a manual match, so the two cannot interleave. */
  constructor(private readonly db: Kysely<Db>, private readonly library: LibraryService, private readonly container: ServiceContainer,
    private readonly versions = new VersionProfiles(db), private readonly probeDetail?: (fileId: string) => MediaProbeDetail | undefined,
    private readonly importedSource?: (fileId: string) => FileSource | undefined) {
    this.store = new PluginDocumentStore(db);
  }

  private importer() {
    if (!this.container.hasProviders(IMPORTER)) refuse("The library importer is unavailable. Restore it before recycling a file.", 503);
    const provider = this.container.resolve(IMPORTER);
    if (provider.pluginId !== LIBRARY_PLUGIN) refuse("Recycling a file requires the Tantalar library provider.");
    return provider;
  }

  /** A canonical regular file inside the root: no symlink, no aliased folder, not in the recycle bin. Stats are bigint: NAS inodes exceed safe numbers. */
  private async inspect(row: MediaCatalogRecord, root: string): Promise<{ fingerprint: string; size: number; key: string }> {
    const info = await lstat(row.path, { bigint: true }).catch(() => refuse("A file of this pair is missing. Scan the library, then review again."));
    if (info.isSymbolicLink() || !info.isFile()) refuse("A file of this pair is a symlink or not a regular file.");
    const real = await realpath(row.path);
    if (real !== row.path || !real.startsWith(root + sep) || relative(root, real).split(sep).includes(".tantalar-recycle")) {
      refuse("A file of this pair is outside its library or is reached through an alias.");
    }
    return { fingerprint: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`, size: Number(info.size), key: `${info.dev}:${info.ino}` };
  }

  /** The acquired file ID of a matched movie version, or undefined. A lookup failure refuses: the primary file is never guessed. */
  private async primaryFileId(row: MediaCatalogRecord): Promise<string | undefined> {
    const guid = await this.acquiredGuid(row.itemKey, row.versionId);
    if (guid === undefined) return refuse("Could not confirm the movie's primary file. Both files were kept.", 503);
    return typeof guid === "string" && guid.startsWith("file:") ? guid.slice(5) : undefined;
  }

  /** The acquired guid of one movie version; undefined when the movies plugin cannot answer. */
  private async acquiredGuid(movieId: string, versionId: string): Promise<string | null | undefined> {
    let record: { acquiredGuid?: string | null; versionAcquisitions?: Record<string, { acquiredGuid?: string | null }> };
    try { record = await this.container.resolve(MOVIES).invoke("get-movie", { movieId }) as typeof record; }
    catch { return undefined; }
    return record.versionAcquisitions?.[versionId]?.acquiredGuid ?? (versionId === "default" ? record.acquiredGuid ?? null : null);
  }

  /**
   * The rules for one pair. A matched file goes only when another file of its own item and version stays,
   * and a matched movie only when its primary file is established. Without `transfer` the primary file
   * stays and an unmatched file never replaces a matched one. With `transfer` (an administrator chose the
   * file to keep) a movie's title and primary role move to the kept file before the other file moves.
   */
  private async allowed(remove: MediaCatalogRecord, keep: MediaCatalogRecord, rows: readonly MediaCatalogRecord[], transfer = false): Promise<Rule> {
    if (keep.libraryId !== remove.libraryId || keep.versionId !== remove.versionId) return { denied: "These files are in different libraries or versions." };
    if (unmatched(remove)) return {};
    if (unmatched(keep) && !(transfer && isMovie(remove))) return { denied: "Keep the matched file. Recycle the unmatched copy instead." };
    if (!unmatched(keep) && keep.itemKey !== remove.itemKey) return { denied: "This is the last file of its title and version. It was kept." };
    if (!isMovie(remove)) return {};
    const primary = await this.primaryFileId(remove);
    if (!primary || !rows.some(row => row.fileId === primary && row.itemKey === remove.itemKey && row.versionId === remove.versionId)) {
      return { denied: "The movie's primary file could not be confirmed. Both files were kept." };
    }
    const replace = primary === remove.fileId;
    if (replace && !transfer) return { denied: "This is the movie's primary file. It was kept." };
    if (!replace && !unmatched(keep)) return {};
    return { transfer: { movieId: remove.itemKey, versionId: remove.versionId, primary: `file:${primary}`, assign: unmatched(keep), replace } };
  }

  private async check(fileId: string, keepFileId?: string, compare = false, transfer = false): Promise<Checked> {
    if (keepFileId === fileId) refuse("Choose two different files.");
    const remove = await this.db.selectFrom("media_catalog").selectAll().where("fileId", "=", fileId).executeTakeFirst();
    if (!remove) return refuse("Catalog file not found.", 404);
    const library = await this.library.get(remove.libraryId);
    if (!library.enabled) refuse("Library is disabled.");
    const root = await realpath(library.rootPath).catch(() => refuse("The library folder is unavailable."));
    this.importer();
    // Peers come from the same suspected duplicate group, as File issues shows it, and must relate directly.
    const rows = await this.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", remove.libraryId).orderBy("fileId").execute();
    const groups = duplicateGroups(rows);
    const group = groups.get(remove.fileId);
    if (!group) refuse("This file has no suspected duplicate. It was kept.");
    const peers = rows.filter(row => row.fileId !== remove.fileId && groups.get(row.fileId) === group && duplicateReason(remove, row));
    let keep: MediaCatalogRecord | undefined;
    let moved: Transfer | undefined;
    if (keepFileId !== undefined) {
      keep = peers.find(row => row.fileId === keepFileId);
      if (!keep) refuse("The file to keep is not a related copy of this file. Both files were kept.");
      const rule = await this.allowed(remove, keep!, rows, transfer);
      if (rule.denied) refuse(rule.denied);
      moved = rule.transfer;
    } else {
      // Prefer the movie's primary file, then a matched file. The administrator confirms the pair in the preview.
      const open: MediaCatalogRecord[] = [];
      let denied: string | undefined;
      for (const row of peers) { const rule = await this.allowed(remove, row, rows); if (rule.denied) denied ??= rule.denied; else if (!rule.transfer) open.push(row); }
      // Compare is available on either row. Only a preview without a chosen pair can reverse the proposal.
      // The proposal always keeps the primary file. Only an explicit choice moves the title.
      if (compare && !open.length) {
        for (const row of peers) {
          const rule = await this.allowed(row, remove, rows);
          if (!rule.denied && !rule.transfer) return this.check(row.fileId, remove.fileId, false, transfer);
        }
      }
      if (!open.length) refuse(denied ?? "No related copy of this file was found. It was kept.");
      const movie = isMovie(remove) ? remove : open.find(isMovie);
      const primary = movie ? await this.primaryFileId(movie) : undefined;
      keep = open.find(row => row.fileId === primary) ?? open.find(row => !unmatched(row)) ?? open[0];
    }
    // A second library can index the very same path under a different file ID.
    // Its primary and playback protections cannot be checked through this ID.
    const shared = await this.db.selectFrom("media_catalog").select("fileId")
      .where("path", "=", remove.path).where("fileId", "!=", remove.fileId).executeTakeFirst();
    if (shared) refuse("Another catalog entry uses this path. Check for overlapping libraries before removing a copy.");
    const reason = duplicateReason(remove, keep!)!;
    const [removeFile, keepFile] = [await this.inspect(remove, root), await this.inspect(keep!, root)];
    if (removeFile.key === keepFile.key) refuse("Both catalog entries name the same file. It was kept.");
    const active = await this.db.selectFrom("download_jobs").select("jobId").where("importHandoffPath", "=", remove.path).where("removed", "=", 0).executeTakeFirst();
    if (active) refuse("A download still uses this file. Finish or remove it first.");
    if (moved) {
      // An import for this version would replace the primary file that this choice changes.
      const pending = await this.db.selectFrom("download_jobs").select("jobId").where("itemKey", "=", moved.movieId).where("versionId", "=", moved.versionId)
        .where("removed", "=", 0).where("state", "not in", ["failed", "cancelled"]).where("importHandoffPath", "is", null).executeTakeFirst();
      if (pending) refuse("A download for this movie version is active. Finish or remove it before you change the kept file.");
    }
    const snapshot = (row: MediaCatalogRecord, fingerprint: string): Snapshot =>
      ({ fileId: row.fileId, libraryId: row.libraryId, itemKey: row.itemKey, versionId: row.versionId, path: row.path, fingerprint });
    const view = (row: MediaCatalogRecord, sizeBytes: number): FileView => {
      const videoCodec = fileVideoCodec(this.probeDetail?.(row.fileId), row.path, this.importedSource?.(row.fileId)?.videoCodec);
      return { fileId: row.fileId, path: relative(root, row.path), quality: row.quality, ...(videoCodec ? { videoCodec } : {}),
        ...remuxField(fileBluRayRemux(this.importedSource?.(row.fileId), row.path)), sizeBytes };
    };
    const canSwap = !(await this.allowed(keep!, remove, rows, transfer)).denied;
    return { reason, root, canSwap, ...(moved ? { transfer: moved } : {}), remove: snapshot(remove, removeFile.fingerprint), keep: snapshot(keep!, keepFile.fingerprint),
      removeView: view(remove, removeFile.size), keepView: view(keep!, keepFile.size) };
  }

  private async noPlayback(fileId: string) {
    if (!this.container.hasProviders(SERVING)) return;
    const { sessions } = await this.container.resolve(SERVING).invoke("playback-sessions", {}) as { sessions: Array<{ fileId: string; endedAt?: unknown }> };
    if (sessions.some(session => session.fileId === fileId && !session.endedAt)) refuse("This file has an active playback session. Try again when it ends.");
  }

  async preview(fileId: string, keepFileId?: string, compare = false, transfer = false) {
    const checked = await this.check(fileId, keepFileId, compare, transfer);
    await this.noPlayback(checked.remove.fileId);
    const plan: Plan = { token: randomUUID(), createdAt: new Date().toISOString(), reason: checked.reason, remove: checked.remove, keep: checked.keep,
      ...(checked.transfer ? { transfer: checked.transfer } : {}) };
    await this.db.deleteFrom("plugin_documents").where("pluginId", "=", OWNER)
      .where("updatedAt", "<", new Date(Date.now() - PLAN_TTL_MS).toISOString()).execute();
    await this.store.put(OWNER, plan.token, plan);
    const { recycleBinDays } = await new QualitySettings(this.db).read();
    return { remove: checked.removeView, keep: checked.keepView, reason: checked.reason, token: plan.token, recycleBinDays, canSwap: checked.canSwap,
      transfer: Boolean(checked.transfer) };
  }

  /** The kept row can already have its title even if the primary change or the recycle failed. */
  private async failedMove(checked: Checked, message: string, primaryReplaced: boolean | null, statusCode = 409): Promise<never> {
    const transfer = checked.transfer;
    if (transfer?.assign) {
      try { await this.library.refreshCatalogEntry(checked.keep.fileId); }
      catch { message += " Playback could not refresh. Scan the library before playback."; }
    }
    // A missing response and failed readback leave the primary unknown. Do not report a definite refusal.
    const partial = transfer && (transfer.assign || primaryReplaced !== false);
    throw Object.assign(new Error(message), { statusCode, ...(partial ? { transfer, primaryReplaced } : {}) });
  }

  /**
   * Give the kept file the title and, for the primary file, the acquisition. Each write is a compare-and-set.
   * A failed plugin call refuses before any file moves. Nothing is undone after it: a timed-out call can
   * still save later, and a kept file that holds the title is a consistent state either way.
   */
  private async moveTitle(checked: Checked): Promise<void> {
    const transfer = checked.transfer!, keep = checked.keep;
    if (transfer.assign) {
      const updated = await this.db.updateTable("media_catalog").set({ itemKey: transfer.movieId, updatedAt: new Date().toISOString() })
        .where("fileId", "=", keep.fileId).where("itemKey", "=", keep.itemKey).where("versionId", "=", keep.versionId).where("path", "=", keep.path)
        .executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) refuse("The files changed since the preview. Review the duplicate again.");
    }
    if (!transfer.replace) return;
    const guid = `file:${keep.fileId}`;
    try {
      await this.container.resolve(MOVIES).invoke("replace-acquired", { movieId: transfer.movieId, versionId: transfer.versionId, expectedGuid: transfer.primary, guid });
    } catch (error) {
      // A lost response can follow a saved change.
      const current = await this.acquiredGuid(transfer.movieId, transfer.versionId);
      if (current === guid) return;
      const matched = transfer.assign ? ` ${checked.keepView.path} is now matched to the movie as another copy.` : "";
      return this.failedMove(checked, `Could not confirm a change of the movie's primary file. Both files were kept.${matched} Review the files again before you retry. ${safeJobError(error)}`,
        current === transfer.primary ? false : null, current === transfer.primary ? 409 : 503);
    }
  }

  async recycle(fileId: string, keepFileId: string, token: string, transfer = false): Promise<{ recycled: true; warnings: string[]; libraryId: string; reason: Reason; path: string; entryId: string; transfer?: Transfer }> {
    const plan = (await this.store.get(OWNER, token))?.doc as Plan | undefined;
    if (!plan || plan.remove.fileId !== fileId || plan.keep.fileId !== keepFileId) return refuse("Preview not found. Review the duplicate again.");
    if (Date.parse(plan.createdAt) < Date.now() - PLAN_TTL_MS) { await this.store.delete(OWNER, token); refuse("Preview expired. Review the duplicate again."); }
    // A title transfer needs the reviewed intent twice: in the preview and in this request. Older previews have none.
    if (Boolean(plan.transfer) !== transfer) refuse("This choice changes which file holds the title. Review the duplicate again.");
    const work = () => this.library.exclusive(plan.remove.libraryId, async () => {
      // A token approves one attempt. Any failure needs a new review.
      if (!await this.store.delete(OWNER, token)) refuse("Preview not found. Review the duplicate again.");
      // The confirmed pair is checked again as a pair. Nothing outside it can move.
      const checked = await this.check(fileId, keepFileId, false, Boolean(plan.transfer));
      const same = (a: Snapshot, b: Snapshot) => a.fileId === b.fileId && a.libraryId === b.libraryId && a.itemKey === b.itemKey
        && a.versionId === b.versionId && a.path === b.path && a.fingerprint === b.fingerprint;
      const sameTransfer = (a?: Transfer, b?: Transfer) => a === b || (a !== undefined && b !== undefined && a.movieId === b.movieId
        && a.versionId === b.versionId && a.primary === b.primary && a.assign === b.assign && a.replace === b.replace);
      if (checked.reason !== plan.reason || !same(checked.remove, plan.remove) || !same(checked.keep, plan.keep) || !sameTransfer(checked.transfer, plan.transfer)) {
        refuse("The files changed since the preview. Review the duplicate again.");
      }
      await this.noPlayback(fileId);
      const importer = this.importer();
      await importer.invoke("configure-roots", { importRoots: (await this.library.list()).filter(entry => entry.enabled).map(entry => entry.rootPath) });
      if (checked.transfer) await this.moveTitle(checked);
      const kept = checked.transfer ? ` ${checked.keepView.path} is now the movie's file.` : "";
      // A failure after the title moved still reports the move, so the route can audit it.
      const fail = (message: string) => this.failedMove(checked, message, checked.transfer?.replace ?? false);
      let result: { busy?: boolean; entryId?: string };
      try {
        result = await importer.invoke("recycle-file", { root: checked.root, path: checked.remove.path, fingerprint: checked.remove.fingerprint,
          keepPath: checked.keep.path, keepFingerprint: checked.keep.fingerprint }) as typeof result;
      } catch (error) {
        // A timed-out request can still move the file, so the title stays with the kept file.
        return fail(`Could not confirm the move.${kept} Check the recycle bin and scan the library before you retry. ${safeJobError(error)}`);
      }
      if (result.busy) return fail(`An import is running.${kept} Try again when it finishes.`);
      const warnings: string[] = [];
      // The file is in the recycle bin now. Its row names a missing path, so it goes whatever its match became.
      try {
        const current = await this.db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", fileId).executeTakeFirst();
        await this.db.deleteFrom("media_catalog").where("fileId", "=", fileId).where("path", "=", checked.remove.path).execute();
        if (current && current.itemKey !== checked.remove.itemKey) warnings.push("The file was matched again during the recycle. Check its title.");
      } catch {
        warnings.push("The file is in the recycle bin, but its catalog entry could not refresh. Scan the library.");
      }
      if (checked.transfer) {
        // The kept file now plays as the movie. It comes first, so that it gets the saved positions of the removed file.
        try { await this.library.refreshCatalogEntry(keepFileId); }
        catch (error) { warnings.push(`The kept file holds the title, but playback could not refresh: ${safeJobError(error)} Restart the server before playback.`); }
      }
      try { await this.library.forgetCatalogEntry(fileId); }
      catch (error) { warnings.push(`The file is in the recycle bin, but playback could not refresh: ${safeJobError(error)} Restart the server before playback.`); }
      return { recycled: true as const, warnings, libraryId: checked.remove.libraryId, reason: checked.reason, path: checked.removeView.path,
        entryId: String(result.entryId ?? ""), ...(checked.transfer ? { transfer: checked.transfer } : {}) };
    });
    return plan.transfer ? this.versions.exclusive(work) : work();
  }
}

const PreviewBody = Type.Object({ compare: Type.Optional(Type.Boolean()), transfer: Type.Optional(Type.Boolean()), fileId: Type.String({ minLength: 1, maxLength: 300 }), keepFileId: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })) }, { additionalProperties: false });
const RecycleBody = Type.Object({ fileId: Type.String({ minLength: 1, maxLength: 300 }), keepFileId: Type.String({ minLength: 1, maxLength: 300 }),
  token: Type.String({ pattern: "^[a-f0-9-]{36}$" }), transfer: Type.Optional(Type.Boolean()) }, { additionalProperties: false });

export function registerDuplicateRecycleRoutes(app: FastifyInstance, deps: {
  db: Kysely<Db>; library: LibraryService; container: ServiceContainer; versions?: VersionProfiles;
  probeDetail?: (fileId: string) => MediaProbeDetail | undefined;
  importedSource?: (fileId: string) => FileSource | undefined;
  requireAdmin: (request: any, reply: any) => Promise<{ userId: string; username: string } | null | undefined>;
  audit: (actor: { userId: string; username: string }, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>) => Promise<void>;
}): void {
  const service = new DuplicateRecycle(deps.db, deps.library, deps.container, deps.versions, deps.probeDetail, deps.importedSource);
  const failure = (reply: any, error: unknown) => {
    const status = (error as { statusCode?: number }).statusCode;
    return reply.code(typeof status === "number" && status >= 400 && status < 600 ? status : 500).send({ error: safeJobError(error) });
  };
  app.post("/api/v1/catalog/duplicates/preview", { schema: { body: PreviewBody } }, async (request, reply) => {
    if (!await deps.requireAdmin(request, reply)) return;
    const body = request.body as { fileId: string; keepFileId?: string; compare?: boolean; transfer?: boolean };
    try { return await service.preview(body.fileId, body.keepFileId, body.compare, body.transfer === true); }
    catch (error) { return failure(reply, error); }
  });
  app.post("/api/v1/catalog/duplicates/recycle", { schema: { body: RecycleBody } }, async (request, reply) => {
    const admin = await deps.requireAdmin(request, reply);
    if (!admin) return;
    const body = request.body as { fileId: string; keepFileId: string; token: string; transfer?: boolean };
    let result: Awaited<ReturnType<DuplicateRecycle["recycle"]>>;
    try { result = await service.recycle(body.fileId, body.keepFileId, body.token, body.transfer === true); }
    catch (error) {
      const { transfer: moved, primaryReplaced } = error as { transfer?: Transfer; primaryReplaced?: boolean | null };
      if (moved) {
        await deps.audit(admin, "catalog.duplicate.title-moved", "file", body.keepFileId, { removeFileId: body.fileId, movieId: moved.movieId,
          versionId: moved.versionId, titleMoved: moved.assign, primaryReplaced, previousPrimary: moved.primary }).catch(() => undefined);
      }
      return failure(reply, error);
    }
    const warnings = [...result.warnings];
    try {
      await deps.audit(admin, "catalog.duplicate.recycled", "file", body.fileId,
        { libraryId: result.libraryId, keepFileId: body.keepFileId, reason: result.reason, path: result.path, recycleEntryId: result.entryId,
          ...(result.transfer ? { movieId: result.transfer.movieId, versionId: result.transfer.versionId, titleMoved: result.transfer.assign,
            primaryReplaced: result.transfer.replace, previousPrimary: result.transfer.primary } : {}) });
    } catch { warnings.push("The file is in the recycle bin, but the audit record could not be saved."); }
    return { recycled: true, warnings };
  });
}
