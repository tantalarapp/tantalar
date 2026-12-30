import { foldText, searchMatcher } from "./collection-page.js";
import { fuzzyMatch, prepareFuzzy, withoutArticle, type FuzzyHit } from "./fuzzy-search.js";

/** Titles and people in one answer of the Media search. */
export const SEARCH_TITLES = 20;
export const SEARCH_PEOPLE = 5;

type Card = Record<string, unknown>;
export interface FoundPerson {
  readonly name: string;
  /** A title that credits the person. Its saved cast has the portrait. */
  readonly fileId: string;
  readonly titles: number;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const folded = (value: unknown) => foldText(String(value ?? "").toLocaleLowerCase()).trim();

/** How close a text is, closest first. "tom" is a full word in "Tom Hanks", but only the start of one in "Tomorrow". */
const SAME = 0, FIRST_WORDS = 1, START = 2, LATER_WORDS = 3, LATER_START = 4, INSIDE = 5, APART = 6;
/** Typo matches always rank after exact matches, closer edits and earlier positions first. */
const FUZZY_BASE = 10;
const fuzzyRank = (hit: FuzzyHit) => FUZZY_BASE + hit.distance * 4 + hit.position;

function closeness(text: string, wanted: string): number {
  if (!text.includes(wanted)) return INSIDE;
  const forms = [text, withoutArticle(text)];
  if (forms.includes(wanted)) return SAME;
  if (forms.some(form => form.startsWith(`${wanted} `))) return FIRST_WORDS;
  if (forms.some(form => form.startsWith(wanted))) return START;
  if (` ${text} `.includes(` ${wanted} `)) return LATER_WORDS;
  return ` ${text}`.includes(` ${wanted}`) ? LATER_START : INSIDE;
}

interface Credit { name: string; fileId: string; titles: number; rank: number; acted: boolean; last: Card }

/** The folded names of a saved cast or crew. A person types several searches, and the saved lists stay the same between them. */
const foldedLists = new WeakMap<readonly unknown[], readonly string[]>();
function foldedNames(list: readonly unknown[]): readonly string[] {
  let names = foldedLists.get(list);
  if (!names) foldedLists.set(list, names = list.map(name => typeof name === "string" ? folded(name) : ""));
  return names;
}

/** The people whom the cards credit and `rankOf` accepts. A null rank refuses a name. */
function creditedPeople(cards: readonly Card[], rankOf: (name: string) => number | null): Credit[] {
  const people = new Map<string, Credit>();
  // Many titles credit the same people, so each name is compared one time.
  const ranks = new Map<string, number | null>();
  for (const card of cards) {
    const snapshot = card.metadataSnapshot as { actors?: unknown; directors?: unknown } | undefined;
    for (const list of [snapshot?.actors, snapshot?.directors]) {
      if (!Array.isArray(list)) continue;
      const names = foldedNames(list);
      for (let i = 0; i < names.length; i++) {
        const text = names[i]!;
        let rank = ranks.get(text);
        if (rank === undefined) ranks.set(text, rank = rankOf(text));
        const name: unknown = list[i];
        if (rank === null || typeof name !== "string" || !name) continue;
        const key = name.toLocaleLowerCase();
        let person = people.get(key);
        if (!person) {
          people.set(key, person = { name, fileId: String(card.metadataFileId ?? card.fileId), titles: 1, rank, acted: false, last: card });
        } else if (person.last !== card) {
          person.last = card;
          person.titles++;
        } else if (person.titles === 1) {
          person.name = name; // One title can credit a person in two spellings.
        }
        // Only a cast credit has a portrait, so the first one names the title.
        if (list === snapshot?.actors && !person.acted) { person.acted = true; person.fileId = String(card.metadataFileId ?? card.fileId); }
      }
    }
  }
  return [...people.values()];
}

/**
 * Titles by name and people by credit, closest name first. `cards` are the
 * authorised title cards of one viewer, so the answer names nothing else.
 * `peopleFirst` is true when the closest person is closer than the closest title.
 */
export function searchLibrary(cards: readonly Card[], search: string): { items: Card[]; total: number; people: FoundPerson[]; peopleFirst: boolean } {
  const wanted = folded(search);
  const matches = searchMatcher(search);
  // "harry potter stone" finds "Harry Potter and the Philosopher's Stone".
  const words = wanted.split(" ").filter(Boolean).map(searchMatcher);
  const titles: Array<{ card: Card; title: string; rank: number }> = [];
  for (const card of cards) {
    const title = String(card.title ?? "");
    if (matches(title)) titles.push({ card, title, rank: closeness(folded(title), wanted) });
    else if (words.length > 1 && words.every(word => word(title))) titles.push({ card, title, rank: APART });
  }
  // Letters inside a name are noise: "ann" must not name each Joanna.
  let people = wanted ? creditedPeople(cards, name => { const rank = closeness(name, wanted); return rank < INSIDE ? rank : null; }) : [];

  // Typo fallback: runs when exact search finds nothing, or only scattered words with no people match
  // (e.g. "thr paper" matching "Three Papers" apart should still surface "The Paper").
  const fuzzy = people.length === 0 && titles.every(entry => entry.rank === APART) ? prepareFuzzy(search) : null;
  if (fuzzy) {
    const exactEmpty = titles.length === 0;
    const matched = new Set(titles.map(entry => entry.card));
    for (const card of cards) {
      if (matched.has(card)) continue;
      const title = String(card.title ?? "");
      const hit = fuzzyMatch(fuzzy, folded(title), { allowApart: exactEmpty });
      if (hit) titles.push({ card, title, rank: fuzzyRank(hit) });
    }
    if (exactEmpty) people = creditedPeople(cards, name => { const hit = fuzzyMatch(fuzzy, name); return hit && fuzzyRank(hit); });
  }

  titles.sort((a, b) => a.rank - b.rank || collator.compare(a.title, b.title) || Number(b.card.year ?? 0) - Number(a.card.year ?? 0));
  const found = people.sort((a, b) => a.rank - b.rank || b.titles - a.titles || collator.compare(a.name, b.name));
  return {
    items: titles.slice(0, SEARCH_TITLES).map(entry => entry.card),
    total: titles.length,
    people: found.slice(0, SEARCH_PEOPLE).map(({ name, fileId, titles }) => ({ name, fileId, titles })),
    peopleFirst: found.length > 0 && (titles.length === 0 || found[0]!.rank < titles[0]!.rank),
  };
}
