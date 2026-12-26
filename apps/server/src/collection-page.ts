const numericCollator = new Intl.Collator(undefined, { numeric: true });

/** Where each title initial first appears in a sorted result. */
export interface CollectionIndex {
  /** Initial (A–Z or #) to the zero-based offset of its first row in the sorted result. */
  readonly initials: Record<string, number>;
}

/**
 * Bound collection responses after provider authorization and enrichment.
 * With `index`, rows without a sort are in title order and the response also
 * names the offset of each initial, so a client can jump inside the full
 * result without filtering it.
 */
export function collectionPage<T>(items: readonly T[], query: Record<string, unknown>, fields: Record<string, (item: T) => unknown>, options: { index?: boolean; filterOnly?: readonly string[] } = {}): OrderedCollection<T> {
  return pageOf(orderCollection(items, query, fields, options), query);
}

/** One result: its rows in order, their count and, when asked, the offset of each initial. */
export interface OrderedCollection<T> { items: T[]; total: number; index?: CollectionIndex }

/** The page of an ordered result that `query` names. Its total and index describe the full result. */
export function pageOf<R extends OrderedCollection<unknown>>(ordered: R, query: Record<string, unknown>) {
  const integer = (value: unknown, fallback: number, max: number) => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
  };
  const pageSize = integer(query.pageSize, 25, 100);
  const page = integer(query.page, 1, 1_000_000);
  return { ...ordered, items: ordered.items.slice((page - 1) * pageSize, page * pageSize) };
}

/** Words without accents, apostrophes and separators: "léon: the professional" gives "leon the professional". */
export function foldText(lowercase: string): string {
  if (!/[^a-z0-9 ]/.test(lowercase)) return lowercase;
  // Only the accents of European scripts go. The marks of other scripts, such as Japanese, make a different letter.
  return lowercase.replace(/[^\x00-\x7f]+/g, part => part.normalize("NFKD").replace(/[\u0300-\u036f’‘ʼ´]/g, "").normalize("NFC").toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " "))
    .replace(/['`]+/g, "").replace(/[^a-z0-9\x80-\uffff]+/g, " ").trim();
}

/** A number or a date. It has no other form to find. */
const NUMBER_OR_DATE = /^\d+(\.\d+)?$|^\d{4}-\d\d-\d\d/;

/**
 * True when a text contains the search text, or when its folded form has the
 * folded search text from the start of a word. The word start keeps short
 * texts, such as "up", from matching inside more words than before.
 */
export function searchMatcher(search: unknown): (value: unknown) => boolean {
  const wanted = String(search ?? "").toLocaleLowerCase().trim().slice(0, 300);
  const folded = foldText(wanted);
  const firstWord = folded.split(" ", 1)[0]!;
  // A sign after the last word ends that word: "100%" finds "100% Wolf" and "100 Wolves", but not "1000 Wolves".
  const end = foldText(`${wanted}x`).endsWith(" x") ? " " : "";
  return value => {
    const text = value == null ? "" : String(value).toLocaleLowerCase();
    if (text.includes(wanted)) return true;
    if (folded === "" || typeof value === "number" || NUMBER_OR_DATE.test(text)) return false;
    // Without accents and apostrophes a word keeps its letters, so most texts need no folding.
    if (!text.includes(firstWord) && !/[^\x00-\x7f]|['`]/.test(text)) return false;
    return ` ${foldText(text)} `.includes(` ${folded}${end}`);
  };
}

/** The complete filtered and sorted result, before paging. A search does not match the fields of `filterOnly`. */
export function orderCollection<T>(items: readonly T[], query: Record<string, unknown>, fields: Record<string, (item: T) => unknown>, options: { index?: boolean; filterOnly?: readonly string[] } = {}): OrderedCollection<T> {
  const text = (value: unknown) => value == null ? "" : String(value).toLocaleLowerCase();
  const search = text(query.search).trim();
  const matches = searchMatcher(search);
  const activeFilters: Array<readonly [(item: T) => unknown, string]> = [];
  for (const [id, get] of Object.entries(fields)) {
    const filter = query[`filter_${id}`];
    if (filter) activeFilters.push([get, text(filter)]);
  }
  const getters = search ? Object.entries(fields).filter(([id]) => !options.filterOnly?.includes(id)).map(([, get]) => get) : [];
  let filtered: T[];
  if (activeFilters.length === 0 && !search) {
    filtered = [...items];
  } else {
    filtered = [];
    outer: for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      for (let f = 0; f < activeFilters.length; f++) {
        const [get, want] = activeFilters[f]!;
        const value = get(item);
        if (Array.isArray(value)) {
          let matched = false;
          for (let j = 0; j < value.length; j++) {
            if (text(value[j]) === want) { matched = true; break; }
          }
          if (!matched) continue outer;
        } else if (text(value) !== want) {
          continue outer;
        }
      }
      if (search) {
        let matched = false;
        for (let g = 0; g < getters.length; g++) {
          if (matches(getters[g]!(item))) { matched = true; break; }
        }
        if (!matched) continue outer;
      }
      filtered.push(item);
    }
  }
  const sortId = typeof query.sort === "string" && Object.hasOwn(fields, query.sort) ? query.sort : options.index && fields.title ? "title" : undefined;
  const sort = sortId ? fields[sortId] : undefined;
  if (sort) {
    const desc = query.desc === "true";
    // Schwartzian transform: extract and normalize sort keys once per item instead of O(N log N) times.
    const keyed = filtered.map((item) => {
      const raw = sort(item);
      const isNum = typeof raw === "number";
      return { item, isNum, num: isNum ? raw : 0, str: isNum && Number.isFinite(raw) ? String(raw) : text(raw) };
    });
    keyed.sort((a, b) => {
      const cmp = a.isNum && b.isNum ? a.num - b.num : numericCollator.compare(a.str, b.str);
      return desc ? -cmp : cmp;
    });
    filtered = keyed.map((entry) => entry.item);
  }
  const result = { items: filtered, total: filtered.length };
  if (!options.index) return result;
  const initials: Record<string, number> = {};
  if (sortId === "title") {
    const getTitle = fields.title;
    for (let offset = 0; offset < filtered.length; offset++) {
      const initial = titleInitial(getTitle?.(filtered[offset]!));
      if (initials[initial] === undefined) initials[initial] = offset;
    }
  }
  return { ...result, index: { initials } };
}

// Letters that do not split into a base letter and a mark under NFD.
const FOLDED: Record<string, string> = { "Æ": "A", "Ð": "D", "Đ": "D", "Ł": "L", "Ø": "O", "Œ": "O", "Þ": "T" };

/** The first letter of a title as A–Z after accent folding, or "#" for any other initial. */
export function titleInitial(title: unknown): string {
  // "ß" upper-cases to "SS", so take the first character again.
  const first = String(title ?? "").trim().normalize("NFD").charAt(0).toUpperCase().charAt(0);
  const letter = FOLDED[first] ?? first;
  return letter >= "A" && letter <= "Z" ? letter : "#";
}

/** Keep titles whose initial is `initial` (A–Z or #). Any other value keeps every title. */
export function filterByInitial<T extends Record<string, unknown>>(items: readonly T[], initial: unknown): readonly T[] {
  const wanted = typeof initial === "string" ? initial.toUpperCase() : "";
  return /^[A-Z#]$/.test(wanted) ? items.filter(item => titleInitial(item.title) === wanted) : items;
}

/**
 * Keep watched or unwatched titles for `filter_watched` ("watched" or
 * "unwatched", any case). A show is watched when every visible episode is.
 * Any other value keeps every title. It is not a collection field, so search
 * never matches the words.
 */
export function filterByWatched<T extends Record<string, unknown>>(items: readonly T[], value: unknown): readonly T[] {
  const wanted = typeof value === "string" ? value.toLowerCase() : "";
  if (wanted !== "watched" && wanted !== "unwatched") return items;
  return items.filter(item => (item.watched === true) === (wanted === "watched"));
}

export const mediaCollectionFields: Record<string, (item: Record<string, unknown>) => unknown> = {
  title: item => item.title,
  kind: item => item.kind,
  year: item => item.year,
  rating: item => {
    const snapshot = item.metadataSnapshot as Record<string, unknown> | undefined;
    return typeof snapshot?.rating === "number" && Number(snapshot.voteCount) > 0 ? snapshot.rating.toFixed(1) : null;
  },
  certification: item => (item.metadataSnapshot as Record<string, unknown> | undefined)?.certification,
  actors: item => (item.metadataSnapshot as Record<string, unknown> | undefined)?.actors,
  directors: item => (item.metadataSnapshot as Record<string, unknown> | undefined)?.directors,
  genres: item => (item.metadataSnapshot as Record<string, unknown> | undefined)?.genres,
  qualityProfile: item => item.qualityProfile,
};
export function collectionFacets<T>(items: readonly T[], fields: Record<string, (item: T) => unknown>) {
  const entries = Object.entries(fields).filter(([id]) => id !== "title");
  const sets = entries.map(() => new Set<string>());
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    for (let f = 0; f < entries.length; f++) {
      const value = entries[f]![1](item);
      if (value === null || value === undefined || value === "") continue;
      const set = sets[f]!;
      if (Array.isArray(value)) {
        for (let j = 0; j < value.length; j++) {
          const v = value[j];
          if (v !== null && v !== undefined && v !== "") set.add(String(v));
        }
      } else {
        set.add(String(value));
      }
    }
  }
  const out: Record<string, string[]> = {};
  for (let f = 0; f < entries.length; f++) {
    out[entries[f]![0]] = [...sets[f]!].sort(numericCollator.compare);
  }
  return out;
}
