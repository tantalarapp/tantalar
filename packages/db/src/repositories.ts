/**
 * Durable repositories for media state.
 *
 *  - PluginDocumentStore: JSON documents per (pluginId, key). This is the
 *    backing store for the supervisor storage bridge; plugins reach it ONLY
 *    through that bridge (they never see a DB handle).
 *  - LibraryRepository: core-owned library definitions. Removal NEVER
 *    deletes media files — deleting files requires a separate explicit
 *    confirmDeleteMedia step performed by LibraryService.
 *  - MediaCatalogRepository: durable fileId → path/import-identity records.
 *    Imports are idempotent on (sourceHash, destinationPath) enforced by a
 *    unique index; put() is an upsert so a re-import of identical content
 *    to the same destination is a no-op, not a duplicate row.
 *
 * Path containment and symlink safety are enforced by the service layer;
 * these repositories fail closed on obviously invalid rows (empty ids,
 * empty paths) but do not touch the filesystem themselves.
 */
import { sql, type Kysely, type Selectable } from "kysely";
import { getSqliteDatabase, type Db, type LibrariesTable, type MediaCatalogTable, type PluginDocumentsTable } from "./index.js";
import { uuidv7, type MediaCatalogRecord } from "@tantalar/contracts";

/**
 * A JSON column as text on both databases, for JSON.parse. SQLite stores text.
 * PostgreSQL otherwise returns a parsed JSONB value: an object fails in
 * JSON.parse, a stored text looks like unparsed JSON, and the driver plugin
 * changes snake_case keys. After selectAll(), this column replaces the parsed one.
 */
export function jsonText<const Column extends string>(column: Column) {
  return sql<string>`cast(${sql.ref(column)} as text)`.as(column);
}

// ---- Plugin document store ---------------------------------------------------

export class PluginDocumentStore {
  readonly #db: Kysely<Db>;
  constructor(db: Kysely<Db>) {
    this.#db = db;
  }

  async get(pluginId: string, docKey: string): Promise<{ doc: unknown; updatedAt: string } | null> {
    if (!pluginId || !docKey) throw new Error("pluginId and docKey required");
    const [row] = await this.#db
      .selectFrom("plugin_documents")
      .select(["updatedAt", jsonText("doc")])
      .where("pluginId", "=", pluginId)
      .where("docKey", "=", docKey)
      .execute();
    if (!row) return null;
    return { doc: JSON.parse(row.doc) as unknown, updatedAt: row.updatedAt };
  }

  async put(pluginId: string, docKey: string, doc: unknown): Promise<void> {
    if (!pluginId || !docKey) throw new Error("pluginId and docKey required");
    const serialized = JSON.stringify(doc ?? null);
    await this.#db
      .insertInto("plugin_documents")
      .values({
        pluginId,
        docKey,
        doc: serialized,
        updatedAt: new Date().toISOString(),
      })
      .onConflict((oc) =>
        oc.columns(["pluginId", "docKey"]).doUpdateSet({
          doc: serialized,
          updatedAt: new Date().toISOString(),
        }),
      )
      .execute();
  }

  async delete(pluginId: string, docKey: string): Promise<boolean> {
    const result = await this.#db
      .deleteFrom("plugin_documents")
      .where("pluginId", "=", pluginId)
      .where("docKey", "=", docKey)
      .executeTakeFirst();
    return Number(result?.numDeletedRows ?? 0) > 0;
  }
}

// ---- Library repository --------------------------------------------------------

export interface LibraryRecord {
  id: string;
  name: string;
  rootPath: string;
  kind: "series" | "movie" | "mixed";
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

function rowToLibrary(row: LibrariesTable): LibraryRecord {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.rootPath,
    kind: row.kind,
    enabled: row.enabled === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const libraryError = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
const nameTaken = (name: string) => libraryError(`a library named \"${name}\" already exists`, 409);
/** The unique library name. SQLite names the constraint in the message, PostgreSQL gives a code. */
const isUniqueViolation = (err: unknown) => String((err as Error).message).includes("UNIQUE") || (err as { code?: string }).code === "23505";

export class LibraryRepository {
  readonly #db: Kysely<Db>;
  constructor(db: Kysely<Db>) {
    this.#db = db;
  }

  async create(input: { name: string; rootPath: string; kind: "series" | "movie" | "mixed" }): Promise<LibraryRecord> {
    if (!input.name.trim()) throw libraryError("library name required", 400);
    if (!input.rootPath.trim()) throw new Error("library rootPath required");
    const now = new Date().toISOString();
    const row: LibrariesTable = {
      id: uuidv7(),
      name: input.name,
      rootPath: input.rootPath,
      kind: input.kind,
      enabled: 1,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.#db.insertInto("libraries").values(row).execute();
    } catch (err) {
      throw isUniqueViolation(err) ? nameTaken(input.name) : err;
    }
    return rowToLibrary(row);
  }

  async list(): Promise<LibraryRecord[]> {
    const rows = await this.#db.selectFrom("libraries").selectAll().orderBy("createdAt asc").execute();
    return rows.map(rowToLibrary);
  }

  async get(id: string): Promise<LibraryRecord | null> {
    const [row] = await this.#db.selectFrom("libraries").selectAll().where("id", "=", id).execute();
    return row ? rowToLibrary(row) : null;
  }

  async update(
    id: string,
    patch: Partial<{ name: string; rootPath: string; kind: "series" | "movie" | "mixed"; enabled: boolean }>,
  ): Promise<LibraryRecord | null> {
    const updates: Partial<LibrariesTable> = { updatedAt: new Date().toISOString() };
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw libraryError("library name required", 400);
      updates.name = patch.name;
    }
    if (patch.rootPath !== undefined) {
      if (!patch.rootPath.trim()) throw new Error("library rootPath required");
      updates.rootPath = patch.rootPath;
    }
    if (patch.kind !== undefined) updates.kind = patch.kind;
    if (patch.enabled !== undefined) updates.enabled = patch.enabled ? 1 : 0;
    try {
      const result = await this.#db
        .updateTable("libraries")
        .set(updates)
        .where("id", "=", id)
        .executeTakeFirst();
      if (Number(result?.numUpdatedRows ?? 0) === 0) return null;
    } catch (err) {
      throw isUniqueViolation(err) ? nameTaken(String(patch.name)) : err;
    }
    return this.get(id);
  }

  /**
   * Remove the library ROW only. Media files on disk are never touched here;
   * catalog rows cascade via FK where supported and the service layer owns
   * any explicit media deletion decision.
   */
  async remove(id: string): Promise<boolean> {
    // Delete catalog entries for this library first (SQLite lacks the FK
    // cascade we did not declare; explicit is safer than implicit).
    await this.#db.deleteFrom("media_catalog").where("libraryId", "=", id).execute();
    const result = await this.#db.deleteFrom("libraries").where("id", "=", id).executeTakeFirst();
    return Number(result?.numDeletedRows ?? 0) > 0;
  }

  /** Catalog paths recorded under this library (used by explicit media deletion). */
  async mediaPaths(id: string): Promise<string[]> {
    const rows = await this.#db
      .selectFrom("media_catalog")
      .select("path")
      .where("libraryId", "=", id)
      .execute();
    return rows.map((r) => r.path);
  }
}

// ---- Media catalog repository ----------------------------------------------------

export type { MediaCatalogRecord } from "@tantalar/contracts";

function rowToCatalog(row: Selectable<MediaCatalogTable>): MediaCatalogRecord {
  return {
    fileId: row.fileId,
    libraryId: row.libraryId,
    itemKey: row.itemKey,
    versionId: row.versionId ?? "default",
    path: row.path,
    quality: row.quality,
    method: row.method,
    sourceHash: row.sourceHash,
    importedAt: row.importedAt,
    updatedAt: row.updatedAt,
  };
}

export class MediaCatalogRepository {
  readonly #db: Kysely<Db>;
  constructor(db: Kysely<Db>) {
    this.#db = db;
  }

  async get(fileId: string): Promise<MediaCatalogRecord | null> {
    if (!fileId) throw new Error("fileId required");
    const [row] = await this.#db
      .selectFrom("media_catalog")
      .selectAll()
      .where("fileId", "=", fileId)
      .execute();
    return row ? rowToCatalog(row) : null;
  }

  async findByImportIdentity(sourceHash: string, destinationPath: string): Promise<MediaCatalogRecord | null> {
    if (!sourceHash || !destinationPath) throw new Error("sourceHash and destinationPath required");
    const [row] = await this.#db
      .selectFrom("media_catalog")
      .selectAll()
      .where("sourceHash", "=", sourceHash)
      .where("path", "=", destinationPath)
      .execute();
    return row ? rowToCatalog(row) : null;
  }

  async findByItemKey(itemKey: string): Promise<MediaCatalogRecord[]> {
    const rows = await this.#db
      .selectFrom("media_catalog")
      .selectAll()
      .where("itemKey", "=", itemKey)
      .orderBy("importedAt asc")
      .execute();
    return rows.map(rowToCatalog);
  }

  async listByLibrary(libraryId: string): Promise<MediaCatalogRecord[]> {
    const rows = await this.#db
      .selectFrom("media_catalog")
      .selectAll()
      .where("libraryId", "=", libraryId)
      .orderBy("importedAt asc")
      .execute();
    return rows.map(rowToCatalog);
  }

  /**
   * Idempotent upsert keyed by import identity (sourceHash + destination).
   * Returns { record, created }. When a row with the same identity already
   * exists the existing record is returned unchanged (created=false), so a
   * retried import can never duplicate durable state.
   */
  async put(input: {
    fileId?: string;
    libraryId: string;
    itemKey: string;
    versionId?: string;
    path: string;
    quality: string;
    method: "hardlink" | "copy" | "existing";
    sourceHash: string;
  }): Promise<{ record: MediaCatalogRecord; created: boolean }> {
    if (!input.libraryId || !input.itemKey || !input.path || !input.sourceHash)
      throw new Error("libraryId, itemKey, path and sourceHash required");
    const existing = await this.findByImportIdentity(input.sourceHash, input.path);
    if (existing) {
      // Same identity may legitimately update metadata (quality label),
      // but keep fileId and importedAt stable.
      await this.#db
        .updateTable("media_catalog")
        .set({ quality: input.quality, method: input.method, updatedAt: new Date().toISOString() })
        .where("fileId", "=", existing.fileId)
        .execute();
      const updated = await this.get(existing.fileId);
      return { record: updated ?? existing, created: false };
    }
    const now = new Date().toISOString();
    const row: Selectable<MediaCatalogTable> = {
      fileId: input.fileId ?? uuidv7(),
      libraryId: input.libraryId,
      itemKey: input.itemKey,
      versionId: input.versionId ?? "default",
      path: input.path,
      quality: input.quality,
      method: input.method,
      sourceHash: input.sourceHash,
      importedAt: now,
      updatedAt: now,
    };
    try {
      await this.#db.insertInto("media_catalog").values(row).execute();
    } catch (err) {
      const msg = String((err as Error).message);
      if (msg.includes("UNIQUE") || (err as { code?: string }).code === "23505") {
        // Lost a race against a concurrent identical import: re-read.
        const winner = await this.findByImportIdentity(input.sourceHash, input.path);
        if (winner) return { record: winner, created: false };
      }
      throw err;
    }
    return { record: rowToCatalog(row), created: true };
  }

  /**
   * Batch idempotent upsert for library rescans. Preserves exact `put()` conflict
   * semantics while executing inside one transaction instead of N autocommits.
   */
  async putBatch(inputs: ReadonlyArray<{
    fileId?: string;
    libraryId: string;
    itemKey: string;
    versionId?: string;
    path: string;
    quality: string;
    method: "hardlink" | "copy" | "existing";
    sourceHash: string;
  }>): Promise<Array<{ record: MediaCatalogRecord; created: boolean }>> {
    if (inputs.length === 0) return [];
    for (const input of inputs) {
      if (!input.libraryId || !input.itemKey || !input.path || !input.sourceHash)
        throw new Error("libraryId, itemKey, path and sourceHash required");
    }
    const sqlite = getSqliteDatabase(this.#db);
    if (sqlite && sqlite.open && !sqlite.inTransaction) {
      const insertStmt = sqlite.prepare(
        `INSERT INTO media_catalog (
          file_id, library_id, item_key, version_id, path, quality, method, source_hash, imported_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source_hash, path) DO NOTHING`,
      );
      const findStmt = sqlite.prepare(
        `SELECT file_id AS fileId, library_id AS libraryId, item_key AS itemKey, version_id AS versionId,
                path, quality, method, source_hash AS sourceHash, imported_at AS importedAt, updated_at AS updatedAt
           FROM media_catalog WHERE source_hash = ? AND path = ? LIMIT 1`,
      );
      const updateStmt = sqlite.prepare(
        `UPDATE media_catalog SET quality = ?, method = ?, updated_at = ? WHERE file_id = ?`,
      );
      const runBatch = sqlite.transaction((batch: typeof inputs) => {
        const now = new Date().toISOString();
        const results: Array<{ record: MediaCatalogRecord; created: boolean }> = new Array(batch.length);
        for (let i = 0; i < batch.length; i++) {
          const input = batch[i]!;
          const fileId = input.fileId ?? uuidv7();
          const versionId = input.versionId ?? "default";
          const info = insertStmt.run(
            fileId, input.libraryId, input.itemKey, versionId, input.path,
            input.quality, input.method, input.sourceHash, now, now,
          );
          if (info.changes > 0) {
            results[i] = {
              record: {
                fileId,
                libraryId: input.libraryId,
                itemKey: input.itemKey,
                versionId,
                path: input.path,
                quality: input.quality,
                method: input.method,
                sourceHash: input.sourceHash,
                importedAt: now,
                updatedAt: now,
              },
              created: true,
            };
          } else {
            const existing = findStmt.get(input.sourceHash, input.path) as Selectable<MediaCatalogTable> | undefined;
            if (!existing) throw new Error(`media_catalog unique conflict without matching import identity for ${input.path}`);
            const updatedAt = new Date().toISOString();
            updateStmt.run(input.quality, input.method, updatedAt, existing.fileId);
            results[i] = {
              record: rowToCatalog({ ...existing, quality: input.quality, method: input.method, updatedAt }),
              created: false,
            };
          }
        }
        return results;
      });
      return runBatch(inputs);
    }
    const runFallback = async (trx: Kysely<Db>): Promise<Array<{ record: MediaCatalogRecord; created: boolean }>> => {
      const results: Array<{ record: MediaCatalogRecord; created: boolean }> = [];
      for (const input of inputs) {
        const [existing] = await trx
          .selectFrom("media_catalog")
          .selectAll()
          .where("sourceHash", "=", input.sourceHash)
          .where("path", "=", input.path)
          .execute();
        if (existing) {
          const updatedAt = new Date().toISOString();
          await trx
            .updateTable("media_catalog")
            .set({ quality: input.quality, method: input.method, updatedAt })
            .where("fileId", "=", existing.fileId)
            .execute();
          results.push({ record: rowToCatalog({ ...existing, quality: input.quality, method: input.method, updatedAt }), created: false });
          continue;
        }
        const now = new Date().toISOString();
        const row: Selectable<MediaCatalogTable> = {
          fileId: input.fileId ?? uuidv7(),
          libraryId: input.libraryId,
          itemKey: input.itemKey,
          versionId: input.versionId ?? "default",
          path: input.path,
          quality: input.quality,
          method: input.method,
          sourceHash: input.sourceHash,
          importedAt: now,
          updatedAt: now,
        };
        await trx.insertInto("media_catalog").values(row).execute();
        results.push({ record: rowToCatalog(row), created: true });
      }
      return results;
    };
    return this.#db.isTransaction ? runFallback(this.#db) : this.#db.transaction().execute(runFallback);
  }

  /**
   * Record a detected quality for a file that Tantalar did not import.
   * Only an `existing` row whose quality is still unknown changes, so a
   * quality recorded by an import is never overwritten.
   */
  async fillExistingQuality(fileId: string, quality: string): Promise<MediaCatalogRecord | null> {
    if (quality === "unknown") return null;
    const result = await this.#db
      .updateTable("media_catalog")
      .set({ quality, updatedAt: new Date().toISOString() })
      .where("fileId", "=", fileId)
      .where("method", "=", "existing")
      .where("quality", "=", "unknown")
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0) > 0 ? this.get(fileId) : null;
  }

  /**
   * Give rows the new path of their file. Everything else, such as the match, stays.
   * A row that changed meanwhile, or whose import identity exists at the new path, is
   * left out. Returns the file IDs that moved.
   */
  async movePaths(moves: ReadonlyArray<{ fileId: string; from: string; to: string }>): Promise<Set<string>> {
    const moved = new Set<string>();
    if (!moves.length) return moved;
    await this.#db.transaction().execute(async (trx) => {
      const updatedAt = new Date().toISOString();
      for (const { fileId, from, to } of moves) {
        const result = await trx.updateTable("media_catalog").set({ path: to, updatedAt })
          .where("fileId", "=", fileId).where("path", "=", from)
          .where(({ not, exists, selectFrom }) => not(exists(selectFrom("media_catalog as other").select("other.fileId")
            .where("other.path", "=", to).whereRef("other.sourceHash", "=", "media_catalog.sourceHash"))))
          .executeTakeFirst();
        if (Number(result.numUpdatedRows) > 0) moved.add(fileId);
      }
    });
    return moved;
  }

  /** With `expectedItemKey`, a row whose match changed meanwhile is kept. */
  async delete(fileId: string, expectedItemKey?: string): Promise<boolean> {
    let query = this.#db.deleteFrom("media_catalog").where("fileId", "=", fileId);
    if (expectedItemKey !== undefined) query = query.where("itemKey", "=", expectedItemKey);
    const result = await query.executeTakeFirst();
    return Number(result?.numDeletedRows ?? 0) > 0;
  }
}
