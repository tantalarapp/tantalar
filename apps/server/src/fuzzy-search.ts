/**
 * Text folding and bounded typo matching for local library and table search.
 * Exact and folded substring matches always run first; typo matching runs only
 * when exact search finds nothing (or only scattered words in library search).
 */

/** Words without accents, apostrophes and separators: "léon: the professional" gives "leon the professional". */
export function foldText(lowercase: string): string {
  if (!/[^a-z0-9 ]/.test(lowercase)) return lowercase;
  // Only the accents of European scripts go. The marks of other scripts, such as Japanese, make a different letter.
  return lowercase.replace(/[^\x00-\x7f]+/g, part => part.normalize("NFKD").replace(/[\u0300-\u036f’‘ʼ´]/g, "").normalize("NFC").toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " "))
    .replace(/['`]+/g, "").replace(/[^a-z0-9\x80-\uffff]+/g, " ").trim();
}

/** A number or a date. It has no other form to find. */
export const NUMBER_OR_DATE = /^\d+(\.\d+)?$|^\d{4}-\d\d-\d\d/;

/** Drop a leading English article when another word follows: "the paper" -> "paper". */
export const withoutArticle = (value: string) => value.replace(/^(?:the|an?) (?=.)/, "");

/** Match quality for a typo match: lower distance and lower position rank first. */
export interface FuzzyHit {
  readonly distance: number;
  /** 0: full text, 1: start of text, 2: later contiguous words, 3: apart words. */
  readonly position: 0 | 1 | 2 | 3;
}

export interface FuzzyQuery {
  readonly wanted: string;
  readonly words: readonly string[];
  readonly maxEdits: number;
  readonly wordCaps: readonly number[];
  /** The letters a to z of `wanted`, one bit each. */
  readonly letters: number;
}

const HAS_LETTER = /\p{L}/u;
const HAS_DIGIT = /\d/;
const MAX_FUZZY_WORDS = 12;
const MAX_CANDIDATES_PER_WORD = 6;

function lettersOf(text: string): number {
  let letters = 0;
  for (let i = 0; i < text.length; i++) {
    const letter = text.charCodeAt(i) - 97;
    if (letter >= 0 && letter < 26) letters |= 1 << letter;
  }
  return letters;
}

const digitsOf = (value: string) => HAS_DIGIT.test(value) ? value.replace(/\D+/g, "") : "";

// Single-threaded scratch rows for boundedDamerau so large catalogs do not churn TypedArrays.
let rowA = new Int32Array(64);
let rowB = new Int32Array(64);
let rowC = new Int32Array(64);
function ensureRows(size: number) {
  if (size <= rowA.length) return;
  let next = rowA.length;
  while (next < size) next *= 2;
  rowA = new Int32Array(next);
  rowB = new Int32Array(next);
  rowC = new Int32Array(next);
}

/**
 * Restricted Damerau-Levenshtein (optimal string alignment) distance, capped at `max`.
 * Counts each substitution, insertion, deletion and adjacent transposition as 1 edit.
 * Returns `max + 1` as soon as the true distance cannot fit within `max`.
 */
export function boundedDamerau(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (max <= 0) return 1;
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > max) return max + 1;
  if (m === 0) return n;
  if (n === 0) return m;
  ensureRows(n + 1);
  let prev2 = rowA;
  let prev1 = rowB;
  let curr = rowC;
  for (let j = 0; j <= n; j++) prev1[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);
    const aiPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1);
      let best = prev1[j - 1]! + (ai === bj ? 0 : 1);
      const del = prev1[j]! + 1;
      if (del < best) best = del;
      const ins = curr[j - 1]! + 1;
      if (ins < best) best = ins;
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && aiPrev === bj) {
        const trans = prev2[j - 2]! + 1;
        if (trans < best) best = trans;
      }
      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > max) return max + 1;
    const swap = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = swap;
  }
  return prev1[n]! <= max ? prev1[n]! : max + 1;
}

/**
 * Prepare a query for typo matching. Returns null when the query is too short,
 * contains no letters, or is a number or date.
 */
export function prepareFuzzy(search: unknown): FuzzyQuery | null {
  const raw = String(search ?? "").trim().slice(0, 300);
  if (!raw || NUMBER_OR_DATE.test(raw)) return null;
  const wanted = foldText(raw.toLocaleLowerCase()).trim();
  if (wanted.length < 4 || !HAS_LETTER.test(wanted)) return null;
  const words = wanted.split(" ").filter(Boolean);
  if (words.length === 0 || words.length > MAX_FUZZY_WORDS) return null;
  // A word containing digits (year, episode code, resolution) never takes typo edits.
  // A short 3-letter word ("thr") may take 1 edit only when another word anchors the query.
  const wordCaps = words.map(word => HAS_DIGIT.test(word) ? 0 : word.length < 3 ? 0 : word.length === 3 ? (words.length >= 2 ? 1 : 0) : word.length < 8 ? 1 : 2);
  const maxEdits = wanted.length >= 8 ? 2 : 1;
  return { wanted, words, maxEdits, wordCaps, letters: lettersOf(wanted) };
}

function wordDistance(qw: string, tw: string, cap: number, isLast: boolean): { distance: number; prefix: boolean } | null {
  if (tw === qw) return { distance: 0, prefix: false };
  if ((isLast || qw.length >= 3) && tw.startsWith(qw)) return { distance: 0, prefix: true };
  if (cap === 0) return null;
  const full = boundedDamerau(qw, tw, cap);
  let best = full <= cap ? { distance: full, prefix: false } : null;
  // While typing a longer final word ("interstela" for "interstellar"), compare against its leading prefix too.
  if (isLast && qw.length >= 5 && tw.length > qw.length && (!best || best.distance > 1)) {
    const prefixCap = Math.min(cap, 1);
    for (const len of [qw.length, qw.length + 1, qw.length - 1]) {
      if (len < 4 || len >= tw.length) continue;
      const d = boundedDamerau(qw, tw.slice(0, len), prefixCap);
      if (d <= prefixCap && (!best || d < best.distance)) best = { distance: d, prefix: true };
    }
  }
  return best;
}

/**
 * Score how closely `foldedTarget` matches a prepared typo query.
 * Handles substitutions, insertions, deletions, adjacent transpositions,
 * missing or extra spaces ("spiderman" / "bat man"), and words that appear apart.
 */
export function fuzzyMatch(query: FuzzyQuery, foldedTarget: string, options: { allowApart?: boolean } = {}): FuzzyHit | null {
  // One edit gives back one missing letter, so a text without more letters than that cannot match.
  let missing = query.letters & ~lettersOf(foldedTarget);
  for (let edit = 0; edit < query.maxEdits; edit++) missing &= missing - 1;
  if (missing) return null;
  const target = foldedTarget.trim();
  if (!target) return null;
  const tWords = target.split(" ").filter(Boolean);
  if (tWords.length === 0) return null;
  const hasArticle = withoutArticle(target) !== target;
  const k = query.words.length;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestPosition: 0 | 1 | 2 | 3 = 3;
  const offer = (distance: number, position: 0 | 1 | 2 | 3) => {
    if (distance < bestDistance || (distance === bestDistance && position < bestPosition)) {
      bestDistance = distance;
      bestPosition = position;
    }
  };
  const result = (): FuzzyHit | null => Number.isFinite(bestDistance) ? { distance: bestDistance, position: bestPosition } : null;
  const spanPosition = (start: number, count: number, prefix: boolean): 0 | 1 | 2 => {
    const full = !prefix && ((start === 0 && count === tWords.length) || (hasArticle && start === 1 && count === tWords.length - 1));
    if (full) return 0;
    return start === 0 || (hasArticle && start === 1) ? 1 : 2;
  };

  // 1. Missing or extra space across adjacent words ("spiderman" <-> "spider man", "rocky2" <-> "rocky 2").
  const wantedLen = query.wanted.length;
  const wantedDigits = digitsOf(query.wanted);
  for (let start = 0; start < tWords.length; start++) {
    let joined = "";
    for (let end = start; end < tWords.length; end++) {
      const count = end - start + 1;
      joined = end === start ? tWords[end]! : `${joined} ${tWords[end]!}`;
      if (joined.length > wantedLen + 2) break;
      if (count !== k + 1 && !(k > 1 && count === k - 1)) continue;
      // Never edit digits in a space-typo match ("rocky2" matches "rocky 2", not "rocky 3").
      if (digitsOf(joined) !== wantedDigits) continue;
      const cap = k === 1 && count === 2 && wantedLen >= 8 && !wantedDigits ? 2 : 1;
      const d = boundedDamerau(query.wanted, joined, cap);
      if (d <= cap) offer(d, spanPosition(start, count, false));
    }
  }

  // 2. Contiguous word-aligned spans with per-word edit caps.
  if (tWords.length >= k) {
    for (let start = 0; start <= tWords.length - k; start++) {
      let total = 0;
      let prefix = false;
      let matched = true;
      for (let i = 0; i < k; i++) {
        const hit = wordDistance(query.words[i]!, tWords[start + i]!, query.wordCaps[i]!, i === k - 1);
        if (!hit || total + hit.distance > query.maxEdits) { matched = false; break; }
        total += hit.distance;
        if (hit.prefix) prefix = true;
      }
      if (matched) offer(total, spanPosition(start, k, prefix));
    }
  }

  // 3. Multi-word queries whose words appear apart or in another order ("harry philsophers").
  if (options.allowApart !== false && k >= 2 && tWords.length >= k && bestDistance > 0) {
    const candidates: Array<Array<{ ti: number; d: number }>> = [];
    for (let i = 0; i < k; i++) {
      const hits: Array<{ ti: number; d: number }> = [];
      for (let ti = 0; ti < tWords.length; ti++) {
        const hit = wordDistance(query.words[i]!, tWords[ti]!, query.wordCaps[i]!, i === k - 1);
        if (hit) hits.push({ ti, d: hit.distance });
      }
      if (hits.length === 0) return result();
      hits.sort((a, b) => a.d - b.d || a.ti - b.ti);
      candidates.push(hits.slice(0, MAX_CANDIDATES_PER_WORD));
    }
    // Search the words with the fewest candidate matches first to prune quickly.
    const order = candidates.map((_, index) => index).sort((a, b) => candidates[a]!.length - candidates[b]!.length);
    const used = new Set<number>();
    let bestApart = Number.isFinite(bestDistance) ? Math.min(query.maxEdits, bestDistance - 1) : query.maxEdits;
    let foundApart: number | null = null;
    const search = (step: number, sum: number) => {
      if (sum > bestApart) return;
      if (step === k) {
        foundApart = sum;
        bestApart = sum - 1;
        return;
      }
      const list = candidates[order[step]!]!;
      for (let c = 0; c < list.length; c++) {
        const { ti, d } = list[c]!;
        if (sum + d > bestApart) break;
        if (used.has(ti)) continue;
        used.add(ti);
        search(step + 1, sum + d);
        used.delete(ti);
      }
    };
    search(0, 0);
    if (foundApart !== null) offer(foundApart, 3);
  }

  return result();
}

/** Predicate form for table and catalog fallback search. Skips numbers, dates and empty values. */
export function fuzzyMatcher(search: unknown): ((value: unknown) => boolean) | null {
  const query = prepareFuzzy(search);
  if (!query) return null;
  const check = (value: unknown): boolean => {
    if (value == null || typeof value === "number") return false;
    if (Array.isArray(value)) return value.some(check);
    const text = String(value).toLocaleLowerCase();
    if (!text || NUMBER_OR_DATE.test(text)) return false;
    return fuzzyMatch(query, foldText(text)) !== null;
  };
  return check;
}
