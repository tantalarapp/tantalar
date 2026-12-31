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
  { table: "media_catalog", columns: ["file_id", "library_id", "item_key", "path", "quality"] },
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

/** Settings that most requests of a viewer read: libraries, the libraries of each viewer, version profiles and custom artwork. */
const SETTING_ROWS: readonly WatchedRows[] = [
  { table: "libraries" },
  { table: "ui_preferences" },
  { table: "plugin_documents", owners: [...VERSION_PROFILE_OWNERS, MANAGED_ARTWORK_OWNER] },
];

/** Give the answer of `read` again while its rows are the same. Callers share the answer and do not change it. */
function keptRead<T>(db: Kysely<Db>, counter: string, rows: readonly WatchedRows[], read: () => Promise<T>): () => Promise<T> {
  const revisionNow = rowRevision(db, counter, rows);
  let kept: { readonly revision: string; readonly answer: Promise<T> } | undefined;
  return () => {
    const revision = revisionNow();
    if (revision === null) return read();
    if (kept?.revision !== revision) {
      const answer = read();
      kept = { revision, answer };
      answer.catch(() => { if (kept?.answer === answer) kept = undefined; });
    }
    return kept.answer;
  };
}

/** A read of `SETTING_ROWS` that runs again only after one of them changed. */
export const keptSetting = <T>(db: Kysely<Db>, read: () => Promise<T>) => keptRead(db, "setting_changes", SETTING_ROWS, read);

/** The catalog quality and the path of files. A file is read again only after a change of the catalog. */
export function createFileFacts(db: Kysely<Db>): (fileIds: readonly string[]) => Promise<ReadonlyMap<string, { readonly quality: string; readonly path: string }>> {
  const current = keptRead(db, "list_changes", LIST_ROWS, async () => new Map<string, { quality: string; path: string }>());
  return async (fileIds) => {
    const kept = await current();
    const missing = fileIds.filter(fileId => !kept.has(fileId));
    if (missing.length > 0) {
      const query = db.selectFrom("media_catalog").select(["fileId", "quality", "path"]);
      // A small page reads only its own rows. More files need one table read, not thousands of bound values.
      const files = await (missing.length <= 500 ? query.where("fileId", "in", missing) : query).execute();
      for (const file of files) kept.set(file.fileId, { quality: file.quality, path: file.path });
    }
    return kept;
  };
}

/** The revision of every list input outside the serving provider, or null when one is unknown. `probes` counts the changes of the measured files. */
export function createListRevision(db: Kysely<Db>, container: ServiceContainer, probes: () => number = () => 0): () => Promise<string | null> {
  return revisionOf(withProbes(rowRevision(db, "list_changes", LIST_ROWS), probes), container);
}

const withProbes = (rows: () => string | null, probes: () => number) => () => { const core = rows(); return core === null ? null : `${core}:${probes()}`; };

/** The revision of every input of the list of managed titles. `probes` counts the changes of the measured files. */
export function createManagedRevision(db: Kysely<Db>, container: ServiceContainer, probes: () => number): () => Promise<string | null> {
  return revisionOf(withProbes(rowRevision(db, "managed_changes", MANAGED_ROWS), probes), container);
}

function revisionOf(rows: () => string | null, container: ServiceContainer): () => Promise<string | null> {
  return async () => {
    const core = rows();
    if (core === null) return null;
    const providers = await Promise.all(ROW_PROVIDERS.map(capability => providerRevision(container, capability)));
    return providers.includes(null) ? null : [core, ...providers].join("|");
  };
}

/** The state of the memory of a provider, or null when it is unknown. */
async function providerRevision(container: ServiceContainer, capability: string): Promise<string | null> {
  try {
    const answer = await container.resolve(capability).invoke("revision", {}) as { revision?: unknown } | null | undefined;
    return typeof answer?.revision === "string" ? answer.revision : null;
  } catch { return null; }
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
    this.#cleanup ??= this.#expireIn(KEPT_MAX_AGE_MS);
    const known = kept.lists.get(key) as Promise<T> | undefined;
    // One list can be built from another one, so all of them leave together.
    const drop = () => { if (this.#viewers.get(viewerId) === kept) this.#viewers.delete(viewerId); };
    const list = known ?? compute(drop);
    if (!known) list.catch(drop);
    touch(kept.lists, key, list, KEPT_LISTS);
    return list;
  }

  /** Immediately clear kept lists for one viewer (or all viewers) after watch-state changes. */
  invalidate(viewerId?: string): void {
    if (viewerId !== undefined) this.#viewers.delete(viewerId);
    else this.#viewers.clear();
  }

  /** The timer starts again only while a viewer has lists. */
  #removeExpired(): void {
    const now = performance.now();
    for (const [viewerId, kept] of this.#viewers) if (kept.expires <= now) this.#viewers.delete(viewerId);
    const next = Math.min(...[...this.#viewers.values()].map(kept => kept.expires));
    this.#cleanup = this.#viewers.size > 0 ? this.#expireIn(next - now) : undefined;
  }

  /** The timer does not hold these lists: the lists of a Jellyfin item tree leave the memory together with the tree. */
  #expireIn(ms: number): NodeJS.Timeout {
    const reference = new WeakRef(this);
    return setTimeout(() => {
      const lists = reference.deref();
      if (lists) lists.#removeExpired();
    }, ms).unref();
  }
}

/** What a provider said about each title, for as long as its revision is the same. A title that it does not know has the value null. */
export class KeptAnswers<T> {
  readonly #container: ServiceContainer;
  readonly #capability: string;
  #revision: string | null = null;
  #answers = new Map<string, T | null>();
  #cleanup: NodeJS.Timeout | undefined;

  constructor(container: ServiceContainer, capability: string) {
    this.#container = container;
    this.#capability = capability;
  }

  /**
   * The answers that are still true. The caller asks the provider for the others and adds them, so
   * an answer is never older than the revision. With an unknown revision, only this caller has the map.
   */
  async current(): Promise<Map<string, T | null>> {
    const revision = await providerRevision(this.#container, this.#capability);
    if (revision === null) return new Map();
    if (revision !== this.#revision) {
      this.#revision = revision;
      this.#answers = new Map();
      clearTimeout(this.#cleanup);
      this.#cleanup = setTimeout(() => { this.#revision = null; this.#answers = new Map(); }, KEPT_MAX_AGE_MS).unref();
    }
    return this.#answers;
  }
}

/** Answers of the serving provider that are kept: some viewers with a few pages, and the pictures of one page for each. */
const KEPT_SERVING_ANSWERS = 256;
/** A show with a file that has no match gives the rows of every show. So many of those answers would fill the memory. */
const KEPT_ANSWER_ROWS = 500;

/**
 * Calls of the serving provider. Each request of a viewer first sends the grant of that viewer, and most
 * ask for a few rows, Home or History. The last answers are still true until the provider says that
 * something changed. Callers share them and do not change them. The rows of the complete library are not
 * kept here: the lists that are made from them are (see `KeptLists`).
 */
export function createServingInvoke(container: ServiceContainer): (operation: string, payload: Record<string, unknown>) => Promise<unknown> {
  const capability = "dev.tantalar.capability.serving";
  const answers = new KeptAnswers<unknown>(container, capability);
  return async (operation, payload) => {
    const send = () => container.resolve(capability).invoke(operation, payload);
    const keep = operation === "browse" ? payload.view ?? payload.seriesOf : ["set-viewer", "lookup", "history"].includes(operation);
    if (!keep) return send();
    const kept = await answers.current();
    const question = `${operation} ${JSON.stringify(payload)}`;
    const answer = kept.has(question) ? kept.get(question) : await send();
    const small = Object.values(answer ?? {}).every(part => !Array.isArray(part) || part.length <= KEPT_ANSWER_ROWS);
    if (small) touch(kept, question, answer, KEPT_SERVING_ANSWERS);
    return answer;
  };
}

/** Make an entry the newest one and remove the oldest entries above the limit. */
function touch<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value!);
}
