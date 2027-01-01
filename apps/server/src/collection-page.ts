import { foldText, fuzzyMatcher, NUMBER_OR_DATE } from "./fuzzy-search.js";
import { nameRanker } from "./name-rank.js";

export { foldText };

const numericCollator = new Intl.Collator(undefined, { numeric: true });

/** Where each title initial first appears in a sorted result. */
export interface CollectionIndex {
  /** Initial (A–Z or #) to the zero-based offset of its first row in the sorted result. */
  readonly initials: Record<string, number>;
}

export interface CollectionOptions {
  readonly index?: boolean;
  /** Fields that a search does not match. */
  readonly filterOnly?: readonly string[];
  readonly fuzzy?: boolean;
  /** Fields whose rows without a value come last in both directions of a sort. */
  readonly unknownLast?: readonly string[];
}

/**
 * Bound collection responses after provider authorization and enrichment.
 * With `index`, rows without a sort are in title order and the response also
 * names the offset of each initial, so a client can jump inside the full
 * result without filtering it.
 */
export function collectionPage<T>(items: readonly T[], query: Record<string, unknown>, fields: Record<string, (item: T) => unknown>, options: CollectionOptions = {}): OrderedCollection<T> {
  return pageOf(orderCollection(items, query, fields, options), query);
}

/** One result: its rows in order, their count and, when asked, the offset of each initial. */
export interface OrderedCollection<T> {
  items: T[];
  total: number;
  index?: CollectionIndex;
  /** True when a search by relevance found only titles that are spelled almost the same. */
  approximate?: true;
}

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

/**
 * The complete filtered and sorted result, before paging. A search does not match the fields of `filterOnly`.
 * `sort=relevance` puts the closest titles first, then the rows that another field matched.
 */
export function orderCollection<T>(items: readonly T[], query: Record<string, unknown>, fields: Record<string, (item: T) => unknown>, options: CollectionOptions = {}): OrderedCollection<T> {
  const text = (value: unknown) => value == null ? "" : String(value).toLocaleLowerCase();
  const search = text(query.search).trim();
  const matches = searchMatcher(search);
  const activeFilters: Array<(item: T) => boolean> = [];
  for (const [id, get] of Object.entries(fields)) {
    const filter = query[`filter_${id}`];
    if (!filter) continue;
    const wanted = text(filter);
    // Many rows share few values, so each distinct one is compared one time.
    const compared = new Map<unknown, boolean>();
    const isWanted = (value: unknown) => {
      let same = compared.get(value);
      if (same === undefined) compared.set(value, same = text(value) === wanted);
      return same;
    };
    activeFilters.push(item => {
      const value = get(item);
      return Array.isArray(value) ? value.some(isWanted) : isWanted(value);
    });
  }
  const getters = search ? Object.entries(fields).filter(([id]) => !options.filterOnly?.includes(id)).map(([, get]) => get) : [];
  const chosen = items.filter(item => activeFilters.every(keeps => keeps(item)));
  // Each entry of a list stands alone: the end of one name and the start of the next one are not a match.
  const found = (matcher: (value: unknown) => boolean, from = getters) => chosen.filter(item => from.some(get => {
    const value = get(item);
    return Array.isArray(value) ? value.some(matcher) : matcher(value);
  }));
  const titleOf = search && query.sort === "relevance" ? fields.title : undefined;
  let approximate = false;
  let filtered = search ? found(matches) : chosen;
  if (search && options.fuzzy && filtered.length === 0) {
    const fuzzy = fuzzyMatcher(search);
    if (fuzzy) filtered = found(fuzzy, titleOf ? [titleOf] : getters);
    approximate = !!titleOf && filtered.length > 0;
  }
  if (titleOf) {
    const rank = nameRanker(search);
    filtered = filtered.map(item => ({ item, title: text(titleOf(item)), rank: rank(titleOf(item)) }))
      .sort((a, b) => a.rank - b.rank || numericCollator.compare(a.title, b.title))
      .map(entry => entry.item);
  }
  const sortId = typeof query.sort === "string" && Object.hasOwn(fields, query.sort) ? query.sort : !titleOf && options.index && fields.title ? "title" : undefined;
  const sort = sortId ? fields[sortId] : undefined;
  if (sort) {
    const desc = query.desc === "true";
    const unknownLast = options.unknownLast?.includes(sortId!);
    // Schwartzian transform: extract and normalize sort keys once per item instead of O(N log N) times.
    const keyed = filtered.map((item) => {
      const raw = sort(item);
      const isNum = typeof raw === "number";
      return { item, isNum, num: isNum ? raw : 0, str: isNum && Number.isFinite(raw) ? String(raw) : text(raw) };
    });
    keyed.sort((a, b) => {
      if (unknownLast && (a.str === "" || b.str === "")) return Number(a.str === "") - Number(b.str === "");
      const cmp = a.isNum && b.isNum ? a.num - b.num : numericCollator.compare(a.str, b.str);
      return desc ? -cmp : cmp;
    });
    filtered = keyed.map((entry) => entry.item);
  }
  const result = { items: filtered, total: filtered.length, ...(approximate ? { approximate: true as const } : {}) };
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
  const text = String(title ?? "");
  if (/^[a-z]/i.test(text)) return text.charAt(0).toUpperCase();
  // "ß" upper-cases to "SS", so take the first character again.
  const first = text.trim().charAt(0).normalize("NFD").charAt(0).toUpperCase().charAt(0);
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

const ratingTexts = new Map<number, string>();

/** A rating with one decimal. Titles share few ratings, and the text of a number is slow to make. */
function ratingText(rating: number): string {
  let known = ratingTexts.get(rating);
  if (known === undefined) {
    if (ratingTexts.size >= 10_000) ratingTexts.clear();
    ratingTexts.set(rating, known = rating.toFixed(1));
  }
  return known;
}

export const mediaCollectionFields: Record<string, (item: Record<string, unknown>) => unknown> = {
  title: item => item.title,
  kind: item => item.kind,
  year: item => item.year,
  rating: item => {
    const snapshot = item.metadataSnapshot as Record<string, unknown> | undefined;
    return typeof snapshot?.rating === "number" && Number(snapshot.voteCount) > 0 ? ratingText(snapshot.rating) : null;
  },
  certification: item => (item.metadataSnapshot as Record<string, unknown> | undefined)?.certification,
  actors: item => (item.metadataSnapshot as Record<string, unknown> | undefined)?.actors,
  directors: item => (item.metadataSnapshot as Record<string, unknown> | undefined)?.directors,
  genres: item => (item.metadataSnapshot as Record<string, unknown> | undefined)?.genres,
  qualityProfile: item => item.qualityProfile,
  // A row for several files has a list. A caller puts this field and the next one in `filterOnly`, because the values are not words of a title.
  videoCodec: item => item.videoCodecs ?? item.videoCodec,
  bluRayRemux: item => item.bluRayRemux,
};
export function collectionFacets<T>(items: readonly T[], fields: Record<string, (item: T) => unknown>) {
  const out: Record<string, string[]> = {};
  for (const [id, get] of Object.entries(fields)) {
    if (id === "title") continue;
    const values = new Set<unknown>();
    let last: unknown;
    for (const item of items) {
      const value = get(item);
      // The episodes of a show follow each other and share their lists.
      if (value === last) continue;
      last = value;
      if (Array.isArray(value)) for (const one of value) values.add(one);
      else values.add(value);
    }
    const texts = new Set([...values].filter(value => value !== null && value !== undefined && value !== "").map(String));
    out[id] = [...texts].sort(numericCollator.compare);
  }
  return out;
}
