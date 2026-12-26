/**
 * Kept explorer lists: the ordered Movies and Series lists of a few viewers,
 * so a scroll page does not enrich and sort the complete library again. Control
 * keeps its list of managed titles in the same way.
 *
 * A list is used only while its revision is the same, and the revision covers
 * every input of a row (see `createListRevision` and the serving provider's
 * `set-viewer`). An unknown state has no revision: the request then computes
 * its own list and keeps nothing. Every list also has a maximum age.
 */
import { getSqliteDatabase, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { ServiceContainer } from "./container.js";
import { MANAGED_ARTWORK_OWNER } from "./managed-artwork.js";
import { VERSION_PROFILE_OWNERS } from "./version-profiles.js";

type Sqlite = NonNullable<ReturnType<typeof getSqliteDatabase>>;

/** Capabilities whose own memory shapes a row. Their providers count each change (`revision`). */
const ROW_PROVIDERS = [
  "dev.tantalar.capability.automation.movies",
  "dev.tantalar.capability.automation.series",
  "dev.tantalar.capability.metadata-provider",
];

/** Rows that a counter watches: all rows of `table`, or only those of `owners`. With `columns`, an update counts only when one of them differs. */
interface WatchedRows { readonly table: string; readonly owners?: readonly string[]; readonly columns?: readonly string[] }

/** Count the changes of rows. TEMP triggers see every write on this connection, in its transaction. Read the count with `get()`. */
export function countChanges(sqlite: Sqlite, counter: string, watched: readonly WatchedRows[]): { get(): unknown } {
  sqlite.exec(`CREATE TEMP TABLE IF NOT EXISTS ${counter} (n INTEGER NOT NULL)`);
  sqlite.exec(`INSERT INTO temp.${counter} SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM temp.${counter})`);
  for (const { table, owners, columns } of watched) {
    for (const change of ["INSERT", "UPDATE", "DELETE"]) {
      const when = owners ? `WHEN ${change === "DELETE" ? "OLD" : "NEW"}.plugin_id IN (${owners.map(id => `'${id}'`).join(", ")})`
        : columns && change === "UPDATE" ? `WHEN ${columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")}` : "";
      sqlite.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${counter}_${table}_${change} AFTER ${change} ON main.${table} ${when} BEGIN UPDATE ${counter} SET n = n + 1; END`);
    }
  }
  return sqlite.prepare(`SELECT n FROM temp.${counter}`).pluck();
}

/** The core rows that shape a list: file quality and location, libraries, version profiles and custom artwork. */
const LIST_ROWS: readonly WatchedRows[] = [
  { table: "libraries" },
  { table: "plugin_documents", owners: [...VERSION_PROFILE_OWNERS, MANAGED_ARTWORK_OWNER] },
  // A rescan writes each row again. Only a different value changes a list.
  { table: "media_catalog", columns: ["file_id", "library_id", "path", "quality"] },
];

/** The owner of the document that holds the tags of one title. */
export const MEDIA_TAGS_OWNER = "dev.tantalar.core.media-tags";

/** The core rows that shape the list of managed titles in Control. */
const MANAGED_ROWS: readonly WatchedRows[] = [
  { table: "plugin_documents", owners: [MEDIA_TAGS_OWNER, MANAGED_ARTWORK_OWNER] },
  { table: "media_catalog", columns: ["file_id", "library_id", "item_key", "quality"] },
];

/** The state of those rows. `data_version` sees the commits of other connections. PostgreSQL, an open transaction and a failed read are unknown. */
function rowRevision(db: Kysely<Db>, counter: string, rows: readonly WatchedRows[]): () => string | null {
  const sqlite = getSqliteDatabase(db);
  let changes: ReturnType<typeof countChanges> | undefined;
  return () => {
    if (!sqlite?.open || sqlite.inTransaction) return null;
    try {
      changes ??= countChanges(sqlite, counter, rows);
      return `${String(changes.get())}:${String(sqlite.pragma("data_version", { simple: true }))}`;
    } catch { return null; }
  };
}

/** The revision of every list input outside the serving provider, or null when one is unknown. */
export function createListRevision(db: Kysely<Db>, container: ServiceContainer): () => Promise<string | null> {
  return revisionOf(rowRevision(db, "list_changes", LIST_ROWS), container);
}

/** The revision of every input of the list of managed titles. `probes` counts the changes of the measured file qualities. */
export function createManagedRevision(db: Kysely<Db>, container: ServiceContainer, probes: () => number): () => Promise<string | null> {
  const rows = rowRevision(db, "managed_changes", MANAGED_ROWS);
  return revisionOf(() => { const core = rows(); return core === null ? null : `${core}:${probes()}`; }, container);
}

function revisionOf(rows: () => string | null, container: ServiceContainer): () => Promise<string | null> {
  return async () => {
    const core = rows();
    if (core === null) return null;
    const providers = await Promise.all(ROW_PROVIDERS.map(async capability => {
      try {
        const answer = await container.resolve(capability).invoke("revision", {}) as { revision?: unknown } | null | undefined;
        return typeof answer?.revision === "string" ? answer.revision : null;
      } catch { return null; }
    }));
    return providers.includes(null) ? null : [core, ...providers].join("|");
  };
}

/**
 * Viewers with kept lists, and lists for each viewer. The least recently used one leaves first.
 * Home, Movies, Series and one title page use 8 lists. The others are for filters, sorts and searches.
 */
export const KEPT_VIEWERS = 4;
export const KEPT_LISTS = 16;
/**
 * An input without a change signal stays hidden for this time, or two times as long when a new list
 * is built from an old one at the limit. The memory of a viewer who left is free again after it.
 */
export const KEPT_MAX_AGE_MS = 5 * 60_000;

interface Kept { readonly revision: string; readonly expires: number; readonly lists: Map<string, Promise<unknown>> }

export class KeptLists {
  readonly #viewers = new Map<string, Kept>();
  #cleanup: NodeJS.Timeout | undefined;

  /**
   * The viewer's list `key` at `revision`. Callers read the revision before
   * they call. Parallel callers share one computation. A computation that
   * fails, or that calls `incomplete`, leaves no list behind.
   */
  get<T>(viewerId: string, revision: string | null, key: string, compute: (incomplete: () => void) => Promise<T>): Promise<T> {
    if (revision === null) return compute(() => undefined);
    const current = this.#viewers.get(viewerId);
    const now = performance.now();
    const kept: Kept = current?.revision === revision && now < current.expires ? current : { revision, expires: now + KEPT_MAX_AGE_MS, lists: new Map() };
    touch(this.#viewers, viewerId, kept, KEPT_VIEWERS);
    this.#cleanup ??= setTimeout(() => this.#removeExpired(), KEPT_MAX_AGE_MS).unref();
    const known = kept.lists.get(key) as Promise<T> | undefined;
    // One list can be built from another one, so all of them leave together.
    const drop = () => { if (this.#viewers.get(viewerId) === kept) this.#viewers.delete(viewerId); };
    const list = known ?? compute(drop);
    if (!known) list.catch(drop);
    touch(kept.lists, key, list, KEPT_LISTS);
    return list;
  }

  /** The timer starts again only while a viewer has lists. */
  #removeExpired(): void {
    const now = performance.now();
    for (const [viewerId, kept] of this.#viewers) if (kept.expires <= now) this.#viewers.delete(viewerId);
    const next = Math.min(...[...this.#viewers.values()].map(kept => kept.expires));
    this.#cleanup = this.#viewers.size > 0 ? setTimeout(() => this.#removeExpired(), next - now).unref() : undefined;
  }
}

/** Make an entry the newest one and remove the oldest entries above the limit. */
function touch<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value!);
}
