/**
 * Saves for a plugin that keeps many records in one document.
 *
 * A save of the complete document costs the same for one changed record as for
 * all of them, so a scan of many new titles was quadratic. Between two complete
 * documents, a save writes only the records that changed since then, into a
 * second, small document. Both carry the same revision.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "./runtime.js";

/**
 * The complete document follows this long after the last change. A release that
 * does not know the changes reads only that document, so after a sudden stop it
 * misses at most the changes of this time.
 */
export const COMPLETE_AFTER_MS = 30_000;

export interface RecordSavesOptions {
  storage: Pick<PluginContext["storage"], "get" | "put">;
  /** Key of the complete document. The changes are beside it, in `<key>-changes`. */
  key: string;
  /** Name of the record list in the document. Each record has an `id`. Without a name, the document holds each record under its ID. */
  list?: string;
  /** The present record as it is saved, or null when it does not exist. */
  record: (id: string) => object | null;
  /** The complete document. */
  document: () => Record<string, unknown>;
  /** Number of records in the complete document. */
  size: () => number;
}

type Changes = { revision?: unknown; records?: Array<{ id?: unknown; record?: object | null } | null> } | null | undefined;

/** A save writes all changes again, so few and many of them both cost more: the best number grows with the root of the size. */
const changesLimit = (size: number) => Math.max(16, Math.ceil(Math.sqrt(2 * size)));

export class RecordSaves {
  readonly #options: RecordSavesOptions;
  readonly #changed = new Set<string>();
  #unsaved = false;
  #complete = false;
  /**
   * Revision of the complete document that this process wrote and that the
   * store confirmed. Null means that the next save writes a complete document:
   * after each start, and after a save that failed or has no known result.
   */
  #revision: string | null = null;
  #writes: Promise<void> = Promise.resolve();
  #completeLater: NodeJS.Timeout | undefined;

  constructor(options: RecordSavesOptions) {
    this.#options = options;
  }

  /** The last save failed, or a change waits for its save. */
  get unsaved(): boolean { return this.#unsaved; }

  /** The complete document together with the changes that belong to it. A failed read rejects. */
  async load(): Promise<Record<string, unknown> | null> {
    const { storage, key, list } = this.#options;
    const document = (await storage.get(key))?.doc as Record<string, unknown> | null | undefined;
    if (!document || typeof document !== "object" || Array.isArray(document)) return null;
    const { revision, ...saved } = document;
    if (typeof revision !== "string") return document;
    const changes = (await storage.get(`${key}-changes`))?.doc as Changes;
    // Changes with another revision belong to an older complete document, which this one already includes.
    if (changes?.revision !== revision || !Array.isArray(changes.records)) return saved;
    // A damaged record without an ID keeps its place, so that the plugin can count it and leave it out.
    const before: Array<readonly [unknown, unknown]> = list === undefined ? Object.entries(saved)
      : Array.isArray(saved[list]) ? (saved[list] as Array<{ id?: unknown } | null>).map((record, index) => [record?.id ?? index, record]) : [];
    const records = new Map(before);
    for (const change of changes.records) {
      if (typeof change?.id !== "string") continue;
      if (change.record) records.set(change.id, change.record);
      else records.delete(change.id);
    }
    // An older release reads only the complete document, so it must not wait for the next change.
    this.#unsaved = this.#complete = true;
    this.#later();
    return list === undefined ? Object.fromEntries(records) as Record<string, unknown> : { ...saved, [list]: [...records.values()] };
  }

  /** Save the change of one record. Without an ID, save the complete document. Rejects when the save failed. */
  save(id?: string): Promise<void> {
    if (id === undefined) this.#complete = true;
    else this.#changed.add(id);
    this.#unsaved = true;
    // One write at a time. A write includes every change that was made before it starts.
    const saved = this.#writes.then(() => this.#write());
    this.#writes = saved.catch(() => undefined);
    return saved;
  }

  /** The plugin stops. The next start reads the changes. */
  stop(): void { clearTimeout(this.#completeLater); }

  async #write(): Promise<void> {
    if (!this.#unsaved) return;
    this.#unsaved = false;
    clearTimeout(this.#completeLater);
    const { storage, key, record, document, size } = this.#options;
    const base = this.#revision;
    this.#revision = null;
    try {
      if (base && !this.#complete && this.#changed.size <= changesLimit(size())) {
        // Present records, not steps, so the same changes can be read again and again.
        await storage.put(`${key}-changes`, { revision: base, records: [...this.#changed].map(id => ({ id, record: record(id) })) });
        this.#revision = base;
        this.#later();
      } else {
        const revision = randomUUID();
        // Changes that arrive during this write belong to the next one.
        this.#complete = false;
        this.#changed.clear();
        await storage.put(key, { ...document(), revision });
        this.#revision = revision;
      }
    } catch (error) {
      this.#unsaved = true;
      this.#later();
      throw error;
    }
  }

  /** Write the complete document after a quiet time, or try a failed save again. */
  #later(): void {
    clearTimeout(this.#completeLater);
    this.#completeLater = setTimeout(() => void this.save().catch(() => undefined), COMPLETE_AFTER_MS);
    this.#completeLater.unref();
  }
}
