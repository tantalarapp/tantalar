import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { detectVideoCodec, isBlurayRemux, type VideoCodecName } from "@tantalar/contracts";
import type { Db, MediaCatalogRecord, PluginDocumentStore } from "@tantalar/db";
import type { Kysely } from "kysely";

const OWNER = "dev.tantalar.core.file-sources.v1";
/** What the release name of an import says about its file. */
export interface FileSource { readonly bluRayRemux?: true; readonly videoCodec?: VideoCodecName }
type Entry = FileSource & { readonly identity: string };

interface Handoff { readonly importHandoffPath: string | null; readonly title: string; readonly createdAt: string; readonly updatedAt: string }

/** Null when the names say nothing, or not the same. */
function sourceOf(releaseNames: readonly string[]): FileSource | null {
  const codecs = new Set(releaseNames.map(detectVideoCodec));
  const videoCodec = codecs.size === 1 ? [...codecs][0] : undefined;
  const source = { ...remuxField(releaseNames.length > 0 && releaseNames.every(isBlurayRemux)), ...(videoCodec ? { videoCodec } : {}) };
  return Object.keys(source).length ? source : null;
}

/** Size and modification time. A rename keeps both, and another file with the same name has others. */
async function identityOf(path: string): Promise<string> {
  const info = await stat(path, { bigint: true });
  if (!info.isFile()) throw new Error("catalog path is not a file");
  return `${info.size}:${info.mtimeNs}`;
}

/** A library file is a Blu-ray remux when the release of its import said so, or when its own name does. A folder proves nothing. */
export const fileBluRayRemux = (imported: FileSource | undefined, path: string): boolean => imported?.bluRayRemux === true || isBlurayRemux(basename(path));

/** The API field. It is true or absent, because a missing label does not prove another source. */
export const remuxField = (remux: unknown): { bluRayRemux?: true } => remux === true ? { bluRayRemux: true } : {};

/**
 * What the release name said about imported catalog files. The import can give the file a name without those labels, and no
 * measurement of the file shows its source. Each entry names one exact file, so a replaced file loses it at the next scan.
 * `holdsImport` tells, without reading the file, if the file at `path` still has the bytes of the import `sourceHash`.
 */
export function fileSources(db: Kysely<Db>, documents: PluginDocumentStore, holdsImport: (path: string, sourceHash: string) => Promise<boolean>) {
  const known = new Map<string, Entry>();
  let changes = 0;
  /** Finished imports of each title, for the files that were imported before this record existed. */
  let handoffs: Promise<Map<string, Handoff[]>> | undefined;
  const readHandoffs = async () => {
    const byItem = new Map<string, Handoff[]>();
    for (const job of await db.selectFrom("download_jobs").select(["importHandoffPath", "itemKey", "title", "createdAt", "updatedAt"])
      .where("importHandoffPath", "is not", null).execute()) {
      const jobs = byItem.get(job.itemKey);
      if (jobs) jobs.push(job); else byItem.set(job.itemKey, [job]);
    }
    return byItem;
  };
  const save = async (fileId: string, { bluRayRemux, videoCodec }: FileSource, identity: string) => {
    const entry: Entry = { ...remuxField(bluRayRemux), ...(videoCodec ? { videoCodec } : {}), identity };
    await documents.put(OWNER, fileId, entry);
    known.set(fileId, entry);
    changes++;
  };
  const remove = async (fileId: string) => {
    if (!known.delete(fileId)) return;
    changes++;
    await documents.delete(OWNER, fileId);
  };
  return {
    /** Counts the changes of `get`. */
    changes: () => changes,
    get: (fileId: string): FileSource | undefined => known.get(fileId),
    remove,
    async restore() {
      const rows = await db.selectFrom("plugin_documents").innerJoin("media_catalog", "media_catalog.fileId", "plugin_documents.docKey")
        .where("pluginId", "=", OWNER).select(["docKey", "doc"]).execute();
      for (const { docKey, doc } of rows) {
        try {
          const value = (typeof doc === "string" ? JSON.parse(doc) : doc) as Entry | null;
          if (typeof value?.identity === "string") known.set(docKey, value);
        } catch { /* A damaged entry is a miss. */ }
      }
      changes++;
    },
    /** Record what the release name says about a file that was just imported. */
    async imported(record: MediaCatalogRecord, releaseName: string) {
      const source = sourceOf([releaseName]);
      if (source) await save(record.fileId, source, await identityOf(record.path));
      else await remove(record.fileId);
    },
    /** Keep an entry only for the same file. `replaces` is the row of this file under its earlier name. */
    async check(fileId: string, path: string, replaces?: string) {
      const source = known.get(fileId) ?? (replaces ? known.get(replaces) : undefined);
      if (!source) return;
      const identity = await identityOf(path);
      if (source.identity !== identity) await remove(fileId);
      else if (!known.has(fileId)) await save(fileId, source, identity);
    },
    /**
     * Find the release of an earlier import. The download must have existed when the catalog row was made, and its import
     * must have this title and path. When more downloads of the title fit that time, only labels that all of them have
     * count. The file must still have the bytes of its catalog row. Without that proof the file gets no entry.
     */
    async recover(record: MediaCatalogRecord, path: string) {
      if (record.method === "existing" || known.has(record.fileId)) return;
      const jobs = (await (handoffs ??= readHandoffs())).get(record.itemKey)
        ?.filter(job => job.createdAt <= record.importedAt && record.importedAt <= job.updatedAt) ?? [];
      const source = jobs.some(job => job.importHandoffPath === record.path) ? sourceOf(jobs.map(job => job.title)) : null;
      if (!source) return;
      const identity = await identityOf(path);
      if (await holdsImport(path, record.sourceHash) && await identityOf(path) === identity) await save(record.fileId, source, identity);
    },
    /** The next scan reads the finished imports again. */
    scanEnded() { handoffs = undefined; },
  };
}
