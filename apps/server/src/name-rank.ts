import { foldText, withoutArticle } from "./fuzzy-search.js";

/** Lowercase text without accents, apostrophes and separators. */
export const folded = (value: unknown) => foldText(String(value ?? "").toLocaleLowerCase()).trim();

/** How close a text is, closest first. "tom" is a full word in "Tom Hanks", but only the start of one in "Tomorrow". */
export const SAME = 0, FIRST_WORDS = 1, START = 2, LATER_WORDS = 3, LATER_START = 4, INSIDE = 5, APART = 6;
/** The name does not contain the search text. Another field matched, for example the cast. */
export const OTHER_FIELD = 8;

export function closeness(text: string, wanted: string): number {
  if (!text.includes(wanted)) return INSIDE;
  const forms = [text, withoutArticle(text)];
  if (forms.includes(wanted)) return SAME;
  if (forms.some(form => form.startsWith(`${wanted} `))) return FIRST_WORDS;
  if (forms.some(form => form.startsWith(wanted))) return START;
  if (` ${text} `.includes(` ${wanted} `)) return LATER_WORDS;
  return ` ${text}`.includes(` ${wanted}`) ? LATER_START : INSIDE;
}

/** Ranks a name for one search text. A lower rank is closer. */
export function nameRanker(search: unknown): (name: unknown) => number {
  const wanted = folded(search);
  return name => {
    const text = folded(name);
    return wanted && text.includes(wanted) ? closeness(text, wanted) : OTHER_FIELD;
  };
}

const SEASON_FOLDER = /^(?:season|series|staffel|saison|temporada)[ ._-]*\d+$|^specials?$/i;
const withoutYear = (name: string) => name.replace(/\s*[[(]\d{4}[\])].*$/, "");

/** Match each directory and the file separately, below the library root. */
export function libraryNames(path: string, libraryRoot = ""): string[] {
  const parts = (value: string) => value.split(/[\\/]+/).filter(Boolean);
  const all = parts(path), root = parts(libraryRoot);
  const inside = root.length && root.every((part, index) => all[index] === part) ? all.slice(root.length) : all.slice(-3);
  if (inside.length) inside[inside.length - 1] = inside.at(-1)!.replace(/\.[A-Za-z0-9]{2,4}$/, "");
  return inside;
}

/**
 * The names that a file has for its title: its own name before the episode
 * code, and its folder inside the library. The library folder and an episode
 * title are not names of the title.
 */
export function titleNamesOf(path: string, libraryRoot = ""): string[] {
  const inside = libraryNames(path, libraryRoot);
  const stem = (inside.pop() ?? "").replace(/(?:^|[ ._-]+)S\d{1,3}[ ._-]*E\d+.*$/i, "");
  const folder = inside.filter(name => !SEASON_FOLDER.test(name)).pop() ?? "";
  return [stem, folder].map(withoutYear).filter(Boolean);
}
