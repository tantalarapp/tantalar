/**
 * Text tools of a site file: templates, filters, dates and sizes.
 *
 * A site file is a YAML definition in the Cardigann format. This reader is
 * written from the public description of the format.
 */

export type Value = string | readonly string[] | null | undefined;
/** Variables by full name, for example ".Config.sort". */
export type Scope = ReadonlyMap<string, Value>;

export class SiteFileError extends Error {
  override readonly name = "SiteFileError";
}

const asText = (value: Value): string => (typeof value === "string" ? value : value ? value.join(",") : "");
const isTrue = (value: Value): boolean => (typeof value === "string" ? value.trim() !== "" : Boolean(value?.length));

// ---- Regular expressions --------------------------------------------------------

/** Unicode blocks by their .NET name. */
const BLOCKS: Readonly<Record<string, string>> = {
  Cyrillic: "\\u0400-\\u04FF", Greek: "\\u0370-\\u03FF", Hebrew: "\\u0590-\\u05FF", Arabic: "\\u0600-\\u06FF", Thai: "\\u0E00-\\u0E7F",
  Hiragana: "\\u3040-\\u309F", Katakana: "\\u30A0-\\u30FF", CJKUnifiedIdeographs: "\\u4E00-\\u9FFF", HangulSyllables: "\\uAC00-\\uD7AF",
};

const patterns = new Map<string, RegExp>();

/** Site files use .NET patterns. Translate the parts that JavaScript writes in another way. */
export function pattern(source: string): RegExp {
  let made = patterns.get(source);
  if (!made) {
    let flags = "g";
    const text = source
      .replace(/\(\?([ims]+)\)/g, (_, letters: string) => {
        for (const letter of letters) if (!flags.includes(letter)) flags += letter;
        return "";
      })
      .replace(/\\p\{Is(\w+)\}/g, (all, block: string) => BLOCKS[block] ?? all)
      .replace(/\\A/g, "^").replace(/\\[zZ]/g, "$");
    // JavaScript reads \p only in Unicode mode.
    if (/\\[pP]\{/.test(text)) flags += "u";
    try {
      made = new RegExp(text, flags);
    } catch {
      throw new SiteFileError(`it uses a search pattern that Tantalar cannot read: ${source.slice(0, 80)}`);
    }
    patterns.set(source, made);
  }
  made.lastIndex = 0;
  return made;
}

/** "$0" and "${1}" of .NET are "$&" and "$1" here. */
const replacement = (text: string): string => text.replace(/\$\{(\w+)\}/g, (_, name: string) => (/^\d+$/.test(name) ? `$${name}` : `$<${name}>`)).replace(/\$0/g, "$$&");

// ---- Templates --------------------------------------------------------------------

type Expression = { readonly call: string; readonly args: readonly Expression[] } | { readonly name: string } | { readonly literal: string };
type Node =
  | { readonly text: string }
  | { readonly value: Expression }
  | { readonly when: Expression; readonly then: readonly Node[]; readonly otherwise: readonly Node[] }
  | { readonly each: Expression; readonly index?: string; readonly item?: string; readonly body: readonly Node[] };

const FUNCTIONS = new Set(["and", "or", "eq", "ne", "join", "re_replace"]);

function parseExpression(source: string): Expression {
  const tokens = source.match(/"(?:\\.|[^"\\])*"|`[^`]*`|[()]|[^\s()"`]+/g) ?? [];
  let at = 0;
  const one = (): Expression => {
    const token = tokens[at++];
    if (token === undefined || token === ")") throw new SiteFileError(`it has a template that Tantalar cannot read: ${source.slice(0, 80)}`);
    if (token === "(") {
      const inner = many();
      if (tokens[at++] !== ")") throw new SiteFileError(`it has a template that Tantalar cannot read: ${source.slice(0, 80)}`);
      return inner;
    }
    if (token.startsWith("\"")) return { literal: token.slice(1, -1).replace(/\\(["\\])/g, "$1") };
    if (token.startsWith("`")) return { literal: token.slice(1, -1) };
    if (/^[.$]/.test(token)) return { name: token };
    throw new SiteFileError(`it uses the template function "${token.slice(0, 40)}", which Tantalar does not support`);
  };
  const many = (): Expression => {
    const call = tokens[at];
    if (call === undefined || !FUNCTIONS.has(call)) return one();
    at++;
    const args: Expression[] = [];
    while (at < tokens.length && tokens[at] !== ")") args.push(one());
    return { call, args };
  };
  const parsed = many();
  if (at !== tokens.length) throw new SiteFileError(`it has a template that Tantalar cannot read: ${source.slice(0, 80)}`);
  return parsed;
}

const templates = new Map<string, readonly Node[]>();

export function parseTemplate(source: string): readonly Node[] {
  const known = templates.get(source);
  if (known) return known;
  const parts = source.split(/\{\{-?(.*?)-?\}\}/s).map((part, index) => (index % 2 === 0 ? part : part.trim()));
  let at = 0;
  const block = (nested: boolean): { nodes: Node[]; stop: string } => {
    const nodes: Node[] = [];
    while (at < parts.length) {
      const part = parts[at]!;
      if (at++ % 2 === 0) {
        if (part) nodes.push({ text: part });
        continue;
      }
      if (part === "end" || part === "else") {
        if (!nested) throw new SiteFileError(`it has a template with an extra "${part}"`);
        return { nodes, stop: part };
      }
      const word = /^(if|range)\b\s*(.*)$/s.exec(part);
      if (word?.[1] === "if") {
        const when = parseExpression(word[2]!);
        const then = block(true);
        const otherwise = then.stop === "else" ? block(true).nodes : [];
        nodes.push({ when, then: then.nodes, otherwise });
      } else if (word) {
        const names = /^(\$\w+)\s*,\s*(\$\w+)\s*:=\s*(.*)$/s.exec(word[2]!);
        const each = parseExpression(names?.[3] ?? word[2]!);
        nodes.push({ each, ...(names ? { index: names[1]!, item: names[2]! } : {}), body: block(true).nodes });
      } else {
        nodes.push({ value: parseExpression(part) });
      }
    }
    if (nested) throw new SiteFileError("it has a template without its \"end\"");
    return { nodes, stop: "" };
  };
  const parsed = block(false).nodes;
  templates.set(source, parsed);
  return parsed;
}

function evaluate(node: Expression, scope: Scope): Value {
  if ("literal" in node) return node.literal;
  if ("name" in node) return node.name === ".True" ? "True" : node.name === ".False" ? null : scope.get(node.name);
  const args = node.args.map((arg) => evaluate(arg, scope));
  switch (node.call) {
    case "and": return args.find((arg) => !isTrue(arg)) ?? (args.every(isTrue) ? args.at(-1) : null);
    case "or": return args.find(isTrue) ?? args.at(-1);
    case "eq": return asText(args[0]) === asText(args[1]) ? "True" : null;
    case "ne": return asText(args[0]) === asText(args[1]) ? null : "True";
    case "join": return typeof args[0] === "string" ? args[0] : (args[0] ?? []).join(asText(args[1]));
    default: return asText(args[0]).replace(pattern(asText(args[1])), replacement(asText(args[2])));
  }
}

/** Fill a template. `escape` changes only the inserted values, not the text of the file. */
export function fill(source: string, scope: Scope, escape: (value: string) => string = (value) => value): string {
  if (!source.includes("{{")) return source;
  const run = (nodes: readonly Node[], variables: Scope): string => nodes.map((node) => {
    if ("text" in node) return node.text;
    if ("value" in node) return escape(asText(evaluate(node.value, variables)));
    if ("when" in node) return run(isTrue(evaluate(node.when, variables)) ? node.then : node.otherwise, variables);
    const list = evaluate(node.each, variables);
    return (typeof list === "string" ? [list] : list ?? []).map((item, index) =>
      run(node.body, new Map([...variables, [".", item], ...(node.index ? [[node.index, String(index)] as const, [node.item!, item] as const] : [])]))).join("");
  }).join("");
  return run(parseTemplate(source), scope);
}

// ---- Dates ------------------------------------------------------------------------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ZONE = "(?<zone>Z|UTC|GMT|[+-]\\d{1,2}(?::?\\d{2})?)";
const PIECES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^y{3,}/, "(?<year>\\d{4})"], [/^y+/, "(?<year>\\d{2})"],
  [/^MMM+/, "(?<month>\\p{L}{3,})"], [/^M+/, "(?<month>\\d{1,2})"],
  [/^ddd+/, "\\p{L}+"], [/^d+/, "(?<day>\\d{1,2})"],
  [/^[Hh]+/, "(?<hour>\\d{1,2})"], [/^m+/, "(?<minute>\\d{1,2})"], [/^s+/, "(?<second>\\d{1,2})"],
  [/^[fF]+/, "\\d+"], [/^t+/, "(?<half>[AaPp])[Mm]?"], [/^z+/, ZONE], [/^K/, `${ZONE}?`],
  [/^\s+/, "\\s+"], [/^'([^']*)'/, ""],
];

/** Read a date in a .NET format. A date without a zone is UTC. A date without a year is the last one in the past. */
export function parseDate(text: string, format: string, now = Date.now()): number | null {
  let source = "";
  for (let rest = format.trim(); rest;) {
    const piece = PIECES.find(([start]) => start.test(rest));
    const length = piece ? piece[0].exec(rest)![0].length : 1;
    source += piece?.[1] || (piece ? rest.slice(1, length - 1) : rest[0]!).replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
    rest = rest.slice(length);
  }
  let found: RegExpExecArray | null;
  try { found = new RegExp(`^${source}$`, "u").exec(text.trim()); } catch { return null; }
  if (!found) return null;
  const part = found.groups ?? {};
  const today = new Date(now);
  const month = part.month === undefined ? (part.day === undefined ? today.getUTCMonth() : 0)
    : /^\d/.test(part.month) ? Number(part.month) - 1 : MONTHS.indexOf(part.month.slice(0, 3).toLowerCase());
  const day = part.day === undefined ? (part.month === undefined && part.year === undefined ? today.getUTCDate() : 1) : Number(part.day);
  let hour = Number(part.hour ?? 0);
  if (part.half) hour = (hour % 12) + (/p/i.test(part.half) ? 12 : 0);
  const [minute, second] = [Number(part.minute ?? 0), Number(part.second ?? 0)];
  if (month < 0 || month > 11 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const year = part.year === undefined ? today.getUTCFullYear() : part.year.length === 2 ? 2000 + Number(part.year) : Number(part.year);
  const zone = /^([+-])(\d{1,2}):?(\d{2})?$/.exec(part.zone ?? "");
  const offset = zone ? (zone[1] === "-" ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3] ?? 0)) : 0;
  const at = (value: number) => Date.UTC(value, month, day, hour, minute, second) - offset * 60_000;
  const time = at(year);
  // One day of tolerance: the site can be in a zone that is ahead.
  return part.year === undefined && time > now + 86_400_000 ? at(year - 1) : time;
}

const UNITS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^mo/, 30 * 86_400], [/^s/, 1], [/^m/, 60], [/^h/, 3_600], [/^d/, 86_400], [/^w/, 7 * 86_400], [/^y/, 365 * 86_400],
];

/** "2 hours and 1 day ago", "9hr,12m", "now". */
export function parseAge(text: string, now = Date.now()): number | null {
  const words = text.toLowerCase().replace(/\ban?\b/g, "1");
  if (/^\s*(?:just\s+)?now\s*$/.test(words)) return now;
  let seconds = 0;
  let known = false;
  for (const match of words.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) {
    const unit = UNITS.find(([start]) => start.test(match[2]!));
    if (!unit) continue;
    known = true;
    seconds += Number(match[1]) * unit[1];
  }
  return known ? now - seconds * 1_000 : null;
}

const SHORT_DATES = ["MM-dd yyyy", "MM-dd HH:mm", "MM-dd", "MM/dd/yyyy", "d MMM yyyy", "d MMM", "MMM d yyyy", "MMM d", "MMM. d"];

/** A date in any of the usual forms, or null. */
export function parseAnyDate(input: string, now = Date.now()): number | null {
  const text = input.trim().replace(/\s+/g, " ");
  if (!text) return null;
  if (/^\d{9,10}$/.test(text)) return Number(text) * 1_000;
  if (/^\d{13}$/.test(text)) return Number(text);
  const clock = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(text);
  const dayAt = (days: number) => {
    const start = new Date(now);
    return Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + days, Number(clock?.[1] ?? 0), Number(clock?.[2] ?? 0), Number(clock?.[3] ?? 0));
  };
  const named = /^(today|yesterday|tomorrow|(sun|mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?)(?:day)?)\b(?!,? \d{1,2} )/i.exec(text);
  if (named) {
    const word = named[1]!.toLowerCase();
    if (word === "today") return dayAt(0);
    if (word === "yesterday") return dayAt(-1);
    if (word === "tomorrow") return dayAt(1);
    const back = (new Date(now).getUTCDay() - DAYS.indexOf(word.slice(0, 3)) + 7) % 7;
    return dayAt(-back);
  }
  for (const format of SHORT_DATES) {
    const time = parseDate(text, format, now);
    if (time !== null) return time;
  }
  if (/\d{4}/.test(text)) {
    const zoned = /(?:Z|UTC|GMT|[+-]\d{2}:?\d{2})$/i.test(text);
    const time = Date.parse(zoned ? text : `${text}${/^\d{4}-\d{2}-\d{2}T/.test(text) ? "Z" : " UTC"}`);
    if (!Number.isNaN(time)) return time;
  }
  return parseAge(text, now);
}

/** "1.4 GB", "1,234.5 MiB", "700 Mo" or a number of bytes. */
export function parseSize(input: string): number {
  const match = /(\d[\d.,\s]*)\s*([kmgtp]?)(?:i?b|o|bytes)?/i.exec(input);
  if (!match) return 0;
  let digits = match[1]!.replace(/\s/g, "").replace(/[.,]$/, "");
  digits = /\..*,/.test(digits) ? digits.replace(/\./g, "").replace(",", ".")
    : /,.*[.,]|,\d{3}$/.test(digits) ? digits.replace(/,/g, "") : digits.replace(",", ".");
  const bytes = Number(digits) * 1024 ** " kmgtp".indexOf(match[2]!.toLowerCase() || " ");
  return Number.isFinite(bytes) ? Math.round(bytes) : 0;
}

/** The first whole number of a text, or null. */
export function parseCount(input: string): number | null {
  const match = /\d+/.exec(input.replace(/(\d)[,\s](?=\d{3}\b)/g, "$1"));
  return match ? Number(match[0]) : null;
}

// ---- Filters ----------------------------------------------------------------------

export interface Filter {
  readonly name: string;
  readonly args: readonly string[];
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const dateText = (time: number | null, value: string): string => (time === null ? value : new Date(time).toISOString());
const strip = (value: string, letter: string): string => {
  let [start, end] = [0, value.length];
  while (start < end && value[start] === letter) start++;
  while (end > start && value[end - 1] === letter) end--;
  return value.slice(start, end);
};

const FILTERS: Readonly<Record<string, (value: string, args: readonly string[]) => string>> = {
  querystring: (value, [key = ""]) => {
    const query = value.includes("?") ? value.slice(value.indexOf("?") + 1) : value;
    return new URLSearchParams(query.split("#")[0]).get(key) ?? "";
  },
  regexp: (value, [source = ""]) => pattern(source).exec(value)?.[1] ?? "",
  re_replace: (value, [source = "", text = ""]) => value.replace(pattern(source), replacement(text)),
  replace: (value, [from = "", to = ""]) => (from ? value.replaceAll(from, () => to) : value),
  split: (value, [mark = "", index = "0"]) => (mark ? value.split(mark[0]!).at(Number(index)) ?? "" : value),
  trim: (value, [letter]) => (letter ? strip(value, letter[0]!) : value.trim()),
  prepend: (value, [text = ""]) => text + value,
  append: (value, [text = ""]) => value + text,
  tolower: (value) => value.toLowerCase(),
  toupper: (value) => value.toUpperCase(),
  urldecode: (value) => { try { return decodeURIComponent(value.replace(/\+/g, " ")); } catch { return value; } },
  urlencode: (value) => encodeURIComponent(value).replace(/%20/g, "+"),
  htmldecode: (value) => value.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, dec?: string, hex?: string, name?: string) => {
    if (name) return Object.hasOwn(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()]! : all;
    const code = dec ? Number(dec) : parseInt(hex!, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  }),
  dateparse: (value, [format = ""]) => dateText(parseDate(value, format), value),
  timeparse: (value, [format = ""]) => dateText(parseDate(value, format), value),
  timeago: (value) => dateText(parseAge(value), value),
  reltime: (value) => dateText(parseAge(value), value),
  fuzzytime: (value) => dateText(parseAnyDate(value), value),
  validfilename: (value) => value.replace(/[/\0]/g, "_"),
  diacritics: (value) => value.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC"),
  validate: (value, [words = ""]) => {
    const marks = /[, /.)(;[\]"|:]+/;
    const given = new Set(value.toLowerCase().split(marks));
    return words.split(marks).filter((word) => word && given.has(word.toLowerCase())).map((word) => word.replace(/_/g, " ")).join(", ");
  },
  strdump: (value) => value,
  hexdump: (value) => value,
};

/** The argument that is a template. The pattern of re_replace and regexp is never one. */
const takesTemplate = (name: string, index: number): boolean => ["prepend", "append"].includes(name) || (["replace", "re_replace"].includes(name) && index === 1);

export function checkFilters(filters: readonly Filter[]): void {
  for (const filter of filters) {
    if (!Object.hasOwn(FILTERS, filter.name)) throw new SiteFileError(`it uses the filter "${filter.name.slice(0, 40)}", which Tantalar does not support`);
    if (filter.name === "regexp" || filter.name === "re_replace") pattern(filter.args[0] ?? "");
    for (const [index, arg] of filter.args.entries()) if (takesTemplate(filter.name, index)) parseTemplate(arg);
  }
}

export function applyFilters(value: string, filters: readonly Filter[], scope: Scope): string {
  return filters.reduce((text, { name, args }) =>
    FILTERS[name]!(text, args.map((arg, index) => (takesTemplate(name, index) ? fill(arg, scope) : arg))), value);
}
