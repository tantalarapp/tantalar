import type { PluginDocumentStore } from "@tantalar/db";

const OWNER = "dev.tantalar.core.jobs";

/** After this many deferred searches in a row, a run leaves the other items of the same kind for a later run. */
const DEFERRED_IN_A_ROW = 10;

/**
 * The saved turns of a scheduled search. `order` holds each item that had a turn, with the oldest turn first.
 * `now` holds the items that had their turn in the current round.
 * `migrated` is true after the position of an older version was read.
 */
interface Turns { order: string[]; now: string[]; migrated: boolean }

async function read(store: PluginDocumentStore, name: string): Promise<Turns> {
  const doc = (await store.get(OWNER, name))?.doc as Partial<Turns> | null | undefined;
  return { order: Array.isArray(doc?.order) ? doc.order : [], now: Array.isArray(doc?.now) ? doc.now : [], migrated: doc?.migrated === true };
}

function withTurns(turns: Turns, keys: readonly string[]): Turns {
  const done = new Set(keys);
  const add = (list: string[]) => [...list.filter(key => !done.has(key)), ...done];
  return { ...turns, order: add(turns.order), now: add(turns.now) };
}

/** Record the turn of an item that was searched outside the scheduled run. */
export async function markTurn(store: PluginDocumentStore | undefined, name: string, key: string): Promise<void> {
  if (store) await store.put(OWNER, name, withTurns(await read(store, name), [key]));
}

interface TurnOptions<T> {
  readonly store: PluginDocumentStore | undefined;
  readonly name: string;
  readonly items: readonly T[];
  readonly key: (item: T) => string;
  readonly kind: (item: T) => string;
  /** Episodes and versions of a title share its place among the other titles. */
  readonly group?: (item: T) => string;
  /** Include temporarily unavailable episodes when looking up the last turn of a title. */
  readonly groupItems?: readonly T[];
  /** The keys to remember. */
  readonly known: ReadonlySet<string>;
  /** The document with the position that older versions saved. The items up to it had their turn. */
  readonly cursor?: string;
}

/**
 * One run through the items. Items without a turn in this round come first, and the longest wait comes first.
 * Movies and series can use different indexers, so each kind has its own rounds and stops on its own.
 * A kind starts its next round when none of its waiting items could take a turn.
 */
export class SearchTurns<T> {
  readonly #opts: TurnOptions<T>;
  readonly #waiting: T[];
  readonly #again: T[];
  readonly #passed: readonly string[];
  readonly #took = new Set<string>();
  readonly #inARow = new Map<string, number>();
  #newRound: string[] = [];
  #done: string[] = [];

  private constructor(opts: TurnOptions<T>, turns: Turns, passed: readonly string[]) {
    this.#opts = opts;
    this.#passed = passed;
    const had = new Set([...turns.now, ...passed]);
    const age = new Map(turns.order.map((key, index) => [key, index]));
    const sorted = [...opts.items].sort((a, b) => (age.get(opts.key(a)) ?? -1) - (age.get(opts.key(b)) ?? -1));
    const last = new Map<string, number>();
    const group = opts.group;
    if (group) for (const item of opts.groupItems ?? sorted) {
      const id = group(item);
      last.set(id, Math.max(last.get(id) ?? -1, age.get(opts.key(item)) ?? -1));
    }
    // Take one item per title before taking a second. If capacity ran out halfway
    // through a pass, start with the titles that have waited longest.
    const share = (items: T[]) => {
      if (!group) return items;
      const counts = new Map<string, number>();
      return items.map(item => {
        const id = group(item);
        const round = counts.get(id) ?? 0;
        counts.set(id, round + 1);
        return { item, round, last: last.get(id)! };
      }).sort((a, b) => a.round - b.round || a.last - b.last).map(row => row.item);
    };
    this.#waiting = share(sorted.filter(item => !had.has(opts.key(item))));
    this.#again = share(sorted.filter(item => had.has(opts.key(item))));
  }

  static async open<T>(opts: TurnOptions<T>): Promise<SearchTurns<T>> {
    const turns = opts.store ? await read(opts.store, opts.name) : { order: [], now: [], migrated: true };
    const last = opts.store && opts.cursor && !turns.migrated ? (await opts.store.get(OWNER, opts.cursor))?.doc : undefined;
    const passed = typeof last === "string" ? opts.items.map(opts.key).filter(key => key.localeCompare(last) <= 0) : [];
    return new SearchTurns(opts, turns, passed);
  }

  *items(): Generator<T> {
    const { kind } = this.#opts;
    for (const item of this.#waiting) if (!this.#stopped(kind(item))) yield item;
    const next = this.#again.filter(item => !this.#took.has(kind(item)));
    for (const item of next) if (!this.#stopped(kind(item))) yield item;
  }

  /** The indexers deferred the search, so the item keeps its place. */
  deferred(item: T): void {
    const kind = this.#opts.kind(item);
    this.#inARow.set(kind, (this.#inARow.get(kind) ?? 0) + 1);
  }

  /** The item had its turn. Call `save` to keep it. */
  done(item: T, searched: boolean): void {
    const { key, kind } = this.#opts;
    if (searched) this.#inARow.delete(kind(item));
    if (!this.#took.has(kind(item)) && this.#again.includes(item)) {
      this.#newRound.push(...this.#again.filter(other => kind(other) === kind(item)).map(key));
    }
    this.#took.add(kind(item));
    this.#done.push(key(item));
  }

  async save(): Promise<void> {
    const { store, name, known, cursor } = this.#opts;
    if (!store || !this.#done.length) return;
    // Read again, because a search that a person started can record a turn during a scheduled run.
    let turns = await read(store, name);
    if (cursor && !turns.migrated) {
      const add = (list: string[]) => [...this.#passed.filter(key => !list.includes(key)), ...list];
      turns = { order: add(turns.order), now: add(turns.now), migrated: true };
    }
    const reset = new Set(this.#newRound);
    turns = withTurns({ ...turns, now: turns.now.filter(key => !reset.has(key)) }, this.#done);
    await store.put(OWNER, name, { ...turns, order: turns.order.filter(key => known.has(key)), now: turns.now.filter(key => known.has(key)) });
    this.#newRound = [];
    this.#done = [];
  }

  #stopped(kind: string): boolean {
    return (this.#inARow.get(kind) ?? 0) >= DEFERRED_IN_A_ROW;
  }
}
