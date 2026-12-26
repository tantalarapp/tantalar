import { foldText, searchMatcher } from "./collection-page.js";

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
const withoutArticle = (value: string) => value.replace(/^(?:the|an?) (?=.)/, "");

/** How close a text is, closest first. "tom" is a full word in "Tom Hanks", but only the start of one in "Tomorrow". */
const SAME = 0, FIRST_WORDS = 1, START = 2, LATER_WORDS = 3, LATER_START = 4, INSIDE = 5, APART = 6;
function closeness(text: string, wanted: string): number {
  const forms = [text, withoutArticle(text)];
  if (forms.includes(wanted)) return SAME;
  if (forms.some(form => form.startsWith(`${wanted} `))) return FIRST_WORDS;
  if (forms.some(form => form.startsWith(wanted))) return START;
  if (` ${text} `.includes(` ${wanted} `)) return LATER_WORDS;
  return ` ${text}`.includes(` ${wanted}`) ? LATER_START : INSIDE;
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
  const people = new Map<string, { name: string; fileId: string; titles: number; rank: number; acted: boolean }>();
  for (const card of cards) {
    const title = String(card.title ?? "");
    if (matches(title)) titles.push({ card, title, rank: closeness(folded(title), wanted) });
    else if (words.length > 1 && words.every(word => word(title))) titles.push({ card, title, rank: APART });

    if (!wanted) continue;
    const snapshot = card.metadataSnapshot as { actors?: unknown; directors?: unknown } | undefined;
    // Only a cast credit has a portrait, so the first one names the title.
    const acts = new Set(Array.isArray(snapshot?.actors) ? snapshot.actors.map(name => String(name).toLocaleLowerCase()) : []);
    const fileId = String(card.metadataFileId ?? card.fileId);
    const names = new Map([snapshot?.actors, snapshot?.directors]
      .flatMap(list => Array.isArray(list) ? list : [])
      .flatMap(name => typeof name === "string" && name ? [[name.toLocaleLowerCase(), name] as const] : []));
    for (const [key, name] of names) {
      const known = people.get(key);
      if (known) {
        known.titles++;
        if (!known.acted && acts.has(key)) { known.acted = true; known.fileId = fileId; }
        continue;
      }
      const rank = closeness(folded(name), wanted);
      // Letters inside a name are noise: "ann" must not name each Joanna.
      if (rank < INSIDE) people.set(key, { name, fileId, titles: 1, rank, acted: acts.has(key) });
    }
  }
  titles.sort((a, b) => a.rank - b.rank || collator.compare(a.title, b.title) || Number(b.card.year ?? 0) - Number(a.card.year ?? 0));
  const found = [...people.values()].sort((a, b) => a.rank - b.rank || b.titles - a.titles || collator.compare(a.name, b.name));
  return {
    items: titles.slice(0, SEARCH_TITLES).map(entry => entry.card),
    total: titles.length,
    people: found.slice(0, SEARCH_PEOPLE).map(({ rank: _rank, acted: _acted, ...person }) => person),
    peopleFirst: found.length > 0 && (titles.length === 0 || found[0]!.rank < titles[0]!.rank),
  };
}
