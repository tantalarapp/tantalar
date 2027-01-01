import { paced } from "./metadata-pacing.js";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { sql, type Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { VersionProfiles, wantedVersionProfileIds } from "./version-profiles.js";
import type { FileMaintenance } from "./file-maintenance.js";
import type { ServiceContainer } from "./container.js";
import { savedDurations } from "./catalog-probes.js";
import { catalogArtefact, SAMPLE_MAX_MS } from "./library.js";
import { editionTail, extraBeside, matchedCopy, movieExtra, providerIds, sameTitle, sameTitleOrArticle, showExtra, withoutTags } from "./movie-evidence.js";
import { episodeKeysOf, formatEpisodeKey, MAX_EPISODES_PER_FILE, parseEpisodeItemKey, parseEpisodeKey, type EpisodeSpan } from "@tantalar/contracts";
import { episodeMarker, parseFileEpisodes, resolveFileEpisodes, withoutPart, type ProviderEpisode } from "./episode-resolution.js";

/** Episode markers override a library's default type. Explicit matches override both. */
export function catalogIdentity(path: string, itemKey = "", defaultKind: "movie" | "series" | "mixed" = "movie") {
  const filename = basename(path, extname(path)).replace(/[._]+/g, " ");
  // "S01E01E02" starts with an episode marker too.
  const marker = episodeMarker(filename);
  // "2x01" is weaker evidence than S02E01: in a film library, before a year or as the first word it can be a film title.
  const series = itemKey.startsWith("series-") || !itemKey.startsWith("movie-") && defaultKind === "series";
  const episode = marker?.cross && !series && (itemKey.startsWith("movie-") || defaultKind === "movie" || marker.index === 0
    || /^[\s([]*(?:19|20)\d{2}\b/.test(filename.slice(marker.index + marker.length))) ? null : marker;
  const year = /\(((?:19|20)\d{2})\)/.exec(filename)
    ?? [...filename.matchAll(/\b((?:19|20)\d{2})\b/g)].filter(match => match.index > 0).at(-1);
  const end = episode?.index ?? year?.index ?? filename.search(/\b(?:bluray|web[ -]?dl|webrip|hdtv|dvdrip|\d{3,4}p)\b/i);
  const title = (end >= 0 ? filename.slice(0, end) : filename).replace(/[\s([\]-]+$/, "").trim();
  return {
    title,
    kind: itemKey.startsWith("series-") ? "series" as const : itemKey.startsWith("movie-") ? "movie" as const : episode || defaultKind === "series" ? "series" as const : "movie" as const,
    ...(year && !episode ? { year: Number(year[1]) } : {}),
    ...(episode ? { episodeKey: `S${episode.season.padStart(2, "0")}E${episode.episode.padStart(2, "0")}` } : {}),
  };
}

const normalized = (value: unknown) => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const spelledOut = (value: unknown) => String(value ?? "").replace(/&/g, " and ");
/** Two spellings of one name. File names can leave out "&" or write it as "and", e.g. "Mike.and.Molly" for "Mike & Molly". */
const sameName = (a: unknown, b: unknown) => normalized(a) === normalized(b) || normalized(spelledOut(a)) === normalized(spelledOut(b));
const withoutArticle = (value: unknown) => normalized(String(value ?? "").replace(/^\s*(?:the|a|an)\s+/i, ""));

/** Season folders below a show folder, e.g. "Season 02", "S02" and "Specials". */
export const SEASON_FOLDER = /^(?:season|series|staffel|saison|temporada)[\s._-]*\d{1,3}$|^s\d{1,3}$|^specials?$/i;

type Candidate = Record<string, unknown>;
type Details = { found?: boolean; metadata?: Record<string, unknown>; episodes?: Array<Record<string, unknown>> };
type Memo<T> = WeakMap<ServiceContainer, Map<string, { at: number; result: Promise<T> }>>;
const MEMO_MS = 60 * 60_000;
/** More same-title candidates than this are left for manual identification. Each one costs a details request. */
const MAX_TIE_CANDIDATES = 5;
// Every episode file of a series, and concurrent scans of one title, share one provider search.
const searchMemos: Memo<Candidate[]> = new WeakMap();
// Episode lists are large. Only the titles of one scan's tie-breaks are kept.
const detailMemos: Memo<Details> = new WeakMap();
const tieMemos: Memo<FolderChoice | null> = new WeakMap();
const tagMemos: Memo<Pick<Naming, "year" | "country"> | null> = new WeakMap();

/** Failed calls are not remembered, so the next file or scan asks again. */
function remember<T>(memos: Memo<T>, container: ServiceContainer, key: string, limit: number, load: () => Promise<T>): Promise<T> {
  let memo = memos.get(container);
  if (!memo) memos.set(container, memo = new Map());
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.result;
  const result = load();
  memo.delete(key);
  memo.set(key, { at: Date.now(), result });
  if (memo.size > limit) memo.delete(memo.keys().next().value!);
  result.catch(() => { if (memo.get(key)?.result === result) memo.delete(key); });
  return result;
}

/** `year` is used only for a title of one character, such as "M": without a year such a search finds nearly every title, so none is sent. */
function scanSearch(container: ServiceContainer, kind: "movie" | "series", title: string, year?: number): Promise<Candidate[]> {
  const dated = title.trim().length < 2;
  if (dated && year === undefined) return Promise.resolve([]);
  const metadata = container.resolve("dev.tantalar.capability.metadata-provider");
  // Twenty is one provider page. Titles with many namesakes, such as remakes, need the full page.
  return remember(searchMemos, container, `${kind}:${normalized(title)}${dated ? `:${year}` : ""}`, 5000, () => paced(() => metadata.invoke("search", { kind, query: title, limit: 20, background: true, ...(dated ? { year } : {}) }))
    .then(response => (response as { candidates?: Candidate[] }).candidates ?? []));
}

function scanDetails(container: ServiceContainer, kind: "movie" | "series", candidate: Candidate): Promise<Details> {
  const metadata = container.resolve("dev.tantalar.capability.metadata-provider");
  return remember(detailMemos, container, `${kind}:${String(candidate.provider)}:${String(candidate.externalId)}`, 200,
    () => paced(() => metadata.invoke("details", { kind, externalId: candidate.externalId, name: candidate.name, background: true })) as Promise<Details>);
}

const sameDetails = (details: Details, kind: string, candidate: Candidate) => details.found === true && details.metadata !== undefined
  && details.metadata.kind === kind && details.metadata.externalId === candidate.externalId && details.metadata.provider === candidate.provider;

const COUNTRIES: Record<string, string> = { US: "US", UK: "GB", GB: "GB", AU: "AU", NZ: "NZ", CA: "CA", IE: "IE" };
interface Naming { title: string; year?: number; country?: string }

/**
 * Splits a show or movie name such as "The Office (US)", "Benidorm (2007)" or
 * "The Big Bang Theory S02". Only bracketed years count: a bare year can be part
 * of a title. Two different years or countries make the name malformed.
 */
function naming(text: string, seasonTag: boolean): Naming | null {
  let rest = text.replace(/[._]+/g, " ");
  let year: number | undefined;
  let country: string | undefined;
  for (;;) {
    rest = rest.replace(/[\s-]+$/, "");
    const id = /\s*[{[](?:tmdb|tvdb|imdb)(?:id)?[-=][^}\]]*[}\]]$/i.exec(rest);
    if (id) { rest = rest.slice(0, id.index); continue; }
    const bracketYear = /\s*[([]((?:19|20)\d{2})[)\]]$/.exec(rest);
    if (bracketYear) {
      if (year !== undefined && year !== Number(bracketYear[1])) return null;
      year = Number(bracketYear[1]);
      rest = rest.slice(0, bracketYear.index);
      continue;
    }
    const tag = /\s*\(([a-z]{2})\)$/i.exec(rest);
    const code = tag ? COUNTRIES[tag[1]!.toUpperCase()] : undefined;
    if (tag && code) {
      if (country !== undefined && country !== code) return null;
      country = code;
      rest = rest.slice(0, tag.index);
      continue;
    }
    const season = seasonTag ? /\s+S\d{1,3}$/i.exec(rest) : null;
    if (season) { rest = rest.slice(0, season.index); continue; }
    break;
  }
  const title = rest.trim();
  return title ? { title, ...(year !== undefined ? { year } : {}), ...(country ? { country } : {}) } : null;
}

interface EpisodeFile { marker: NonNullable<ReturnType<typeof parseFileEpisodes>>; path: string; naming: Naming; episodeKey: string; tail: string; range: boolean; itemKey?: string }

/** A scan and a group correction must agree on files that span multiple episodes. */
export function multiEpisode(fileName: string): boolean {
  const name = fileName.replace(/[._]+/g, " ");
  return (name.match(/\bS\d{1,3}E\d{1,4}/gi) ?? []).length > 1
    || /\bS\d{1,3}E\d{1,4}(?:\s*[-+&]?\s*E\d{1,4}\b|-\d{1,4}\b)/i.test(name)
    // Two "2x01" markers: one file with several episodes, or one that cannot be placed.
    || !!episodeMarker(name)?.cross && parseFileEpisodes(name)?.episodes.length !== 1;
}

const PART_WORDS = ["one", "two", "three", "four", "five"];
/** Episode title text. "Orientation, Part One" and "Orientation (1)" compare equal. */
const episodeText = (value: unknown) => normalized(String(value ?? "")
  .replace(/\bpart[\s-]+(one|two|three|four|five|[1-5])\b/gi, (_, part: string) => String(PART_WORDS.indexOf(part.toLowerCase()) + 1 || part)));

/**
 * The first episode marker of a file. A range file, such as S01E01-E02, can show
 * which series a folder holds, but it never gets an episode number here.
 */
function episodeFile(path: string): EpisodeFile | null {
  const name = basename(path, extname(path));
  const marker = parseFileEpisodes(name);
  if (!marker) return null;
  const show = naming(name.slice(0, marker.start).replace(/[._]+/g, " "), true);
  if (!show) return null;
  return { path, marker, naming: show, episodeKey: formatEpisodeKey(marker.season, marker.episodes[0]!),
    tail: episodeText(name.slice(marker.end)), range: marker.episodes.length > 1 };
}

/** The show or movie folder that holds a file, below season folders. Never the library root or a folder outside it. */
function titleFolder(path: string, root: string | undefined, kind: "movie" | "series"): string | undefined {
  if (!root) return undefined;
  const parts = relative(root, path).split(sep);
  if (parts.length < 2 || parts[0] === ".." || isAbsolute(parts[0]!)) return undefined;
  parts.pop();
  if (kind === "series") while (parts.length > 0 && SEASON_FOLDER.test(parts.at(-1)!)) parts.pop();
  return parts.length > 0 ? join(root, ...parts) : undefined;
}

/**
 * The name of the folder that names the title of a file. Disc and release folders need not repeat the title,
 * so the folder above counts when only that one has the title. Stays inside the library.
 */
function namingFolder(path: string, root: string | undefined, kind: "movie" | "series", same: (title: string) => boolean): string | undefined {
  const folder = titleFolder(path, root, kind);
  if (!folder || !root) return undefined;
  const names = (candidate: string) => { const named = naming(basename(candidate), kind === "series"); return !!named && same(named.title); };
  const parent = dirname(folder);
  return basename(!names(folder) && relative(root, parent) && names(parent) ? parent : folder);
}

/**
 * All that the identification reads in the name of a file and of its folder: title, years, country and provider IDs.
 * Two names of one file with the same claim get the same answer. Episode numbers are not in it.
 */
export function nameClaim(path: string, root: string, libraryKind: "movie" | "series" | "mixed"): string {
  const { kind, title, year } = catalogIdentity(withoutTags(basename(path)), "", libraryKind);
  const series = kind === "series";
  const own: Naming = (series ? episodeFile(path)?.naming : undefined) ?? { title, ...(year !== undefined ? { year } : {}) };
  const full = series ? undefined : titleWithYear(path, own.title, year);
  const same = (name: string) => !own.title || (series ? sameName(name, own.title) : sameTitleOrArticle(name, own.title) || sameTitle(name, full));
  const folderName = namingFolder(path, root, kind, same);
  const folder = folderName ? naming(folderName, series) : null;
  // A folder with another title, such as "Films 2025", says nothing about this file.
  const read = folder && same(folder.title) ? folder : undefined;
  const tagged = read ? folderName! : "";
  return JSON.stringify([withoutArticle(spelledOut(own.title || read?.title)), [...new Set([own.year, read?.year])].filter(Boolean).sort(),
    ...(series ? [[...new Set([own.country, read?.country])].filter(Boolean).sort(), tmdbTag(basename(path), tagged) ?? ""] : [providerIds(basename(path), tagged)])]);
}

const showFolder = (path: string, root: string | undefined) => titleFolder(path, root, "series") ?? dirname(path);

/** A possessive owner before a show name, e.g. "Marvel's" or "Tom Clancy's". */
const OWNER = /^\s*[\p{L}\p{N}.&-]+(?:\s+[\p{L}\p{N}.&-]+)?['’]s\s+/u;
/** Spellings of one name: exact, without a leading article, and without an owner prefix. */
function nameForms(name: unknown): Set<string> {
  const text = String(name ?? "");
  const owned = text.replace(OWNER, "");
  return new Set([text, owned].flatMap(name => [name, spelledOut(name)]).flatMap(name => [normalized(name), withoutArticle(name)]).filter(Boolean));
}
const relatedNames = (a: unknown, b: unknown) => { const forms = nameForms(a); return [...nameForms(b)].some(form => forms.has(form)); };

/**
 * Episode files of the same show, the file itself included: files in this show
 * folder whose title passes `sameShow`. A show in a nested folder is a different show.
 * A first scan catalogues one file at a time, so the scan's own file list adds the rest.
 */
async function showFiles(file: EpisodeFile, folder: string, libraryId: string, root: string | undefined,
  db: Kysely<Db> | undefined, scanFiles: readonly string[] | undefined, sameShow: (title: string) => boolean): Promise<EpisodeFile[]> {
  const prefix = folder + sep;
  // A lexical range on paths depends on database collation. Compare the literal prefix instead.
  const rows = db ? await db.selectFrom("media_catalog").select(["path", "itemKey"]).where("libraryId", "=", libraryId)
    .where(sql<string>`substr(path, 1, ${Array.from(prefix).length})`, "=", prefix).limit(5000).execute() : [];
  const files = new Map([[file.path, file]]);
  const add = (path: string, itemKey?: string) => {
    if (!path.startsWith(prefix) || showFolder(path, root) !== folder) return;
    const other = episodeFile(path);
    if (!other || !sameShow(other.naming.title)) return;
    if (other.naming.year !== undefined && file.naming.year !== undefined && other.naming.year !== file.naming.year) return;
    if (other.naming.country !== undefined && file.naming.country !== undefined && other.naming.country !== file.naming.country) return;
    files.set(path, { ...other, ...(itemKey !== undefined ? { itemKey } : {}) });
  };
  for (const path of scanFiles ?? []) add(path);
  for (const row of rows) add(row.path, row.itemKey);
  return [...files.values()];
}

const GENERIC_TITLE = /^(?:episode|chapter|part|pilot|untitled|tba|tbd)\d*$/;
/** Generic provider names, such as "Pilot" or "Episode 7", and the show's own name are not evidence. */
const distinctive = (title: string | undefined, show: Set<string>): title is string => !!title && title.length >= 5
  && !GENERIC_TITLE.test(title) && !show.has(title);

const episodeKeyOf = (episode: Record<string, unknown>) => `S${String(episode.season).padStart(2, "0")}E${String(episode.episode).padStart(2, "0")}`;
const titleMap = (episodes: Array<Record<string, unknown>>) => new Map(episodes.map(episode => [episodeKeyOf(episode), episodeText(episode.title)]));

const COUNTRY_TAGS = ["", ...Object.keys(COUNTRIES).map(code => code.toLowerCase())];
/** The file names this episode title. Some file names repeat the show title, and a country, before the episode title. */
const namesTitle = (file: EpisodeFile, title: string | undefined, show: Set<string>) => distinctive(title, show)
  && (file.tail.startsWith(title) || [...show].some(form => COUNTRY_TAGS.some(code => file.tail.startsWith(form + code + title))));

/**
 * The file's title belongs to a different episode of the same series, e.g. a
 * finale numbered E24 in the file and E23 at the provider. Episode order is not decided here.
 */
function orderConflict(file: EpisodeFile, titles: Map<string, string>, show: Set<string>): boolean {
  if (namesTitle(file, titles.get(file.episodeKey), show)) return false;
  for (const [key, title] of titles) if (key !== file.episodeKey && namesTitle(file, title, show)) return true;
  return false;
}

export type SeriesEvidence = "id" | "single" | "managed" | "titles";
/**
 * The series a file belongs to, without its episode. `titles` are the chosen
 * series' episode titles by key, normalized, when the choice read them.
 */
export interface SeriesChoice {
  candidate: Candidate; evidence: SeriesEvidence; titles?: Map<string, string>; rivals?: Array<Map<string, string>>;
  /** The year or country came from other files of the folder, not this file. Its own title must then agree. */
  folderTag?: true;
  alternateSeason?: number;
}

/**
 * The year and country that every tagged file of the show folder states, e.g.
 * "The Office (US)" beside untagged "The Office" files. Null without two tagged
 * files or when they disagree.
 */
async function siblingTags(file: EpisodeFile, folder: string, libraryId: string, assignment: ScanAssignment | undefined): Promise<Pick<Naming, "year" | "country"> | null> {
  const files = await showFiles(file, folder, libraryId, assignment?.root, assignment?.db, assignment?.scanFiles, title => sameName(title, file.naming.title));
  const tagged = files.filter(entry => entry.naming.year !== undefined || entry.naming.country !== undefined);
  const years = new Set(tagged.map(entry => entry.naming.year));
  const countries = new Set(tagged.map(entry => entry.naming.country));
  if (tagged.length < 2 || years.size > 1 || countries.size > 1) return null;
  const [year] = years, [country] = countries;
  return { ...(year !== undefined ? { year } : {}), ...(country !== undefined ? { country } : {}) };
}

/** A tmdb tag such as {tmdb-1408} or [tmdbid=1408]. Two different tags make the name malformed. */
function tmdbTag(...names: Array<string | undefined>): string | null | undefined {
  const ids = new Set(names.flatMap(name => [...(name ?? "").matchAll(/[{[]tmdb(?:id)?[-=](\d+)[}\]]/gi)].map(match => match[1]!)));
  return ids.size > 1 ? null : ids.size === 1 ? `tmdb-${[...ids][0]!}` : undefined;
}

// The provider returns found=false with a valid snapshot for an empty listing.
// An absent response or one with a different identity is still an unknown rival.
function seriesTitles(details: Details, candidate: Candidate) {
  if (!details.episodes) return null;
  if (!details.episodes.length && candidate.year == null && details.metadata?.year == null
    && sameDetails({ ...details, found: true }, "series", candidate)) return new Map<string, string>();
  return details.episodes.length && sameDetails(details, "series", candidate) ? titleMap(details.episodes) : null;
}

interface FolderChoice { candidate: Candidate; evidence: SeriesEvidence; pool: Candidate[]; alternateSeason?: number }

/**
 * Chooses among the candidates of one show folder. Positive evidence only:
 * 1. Distinctive episode titles at the file's numbers that exactly one candidate has.
 *    A title that two candidates share, as a remake's pilot can, only corroborates.
 *    One candidate needs two such episodes and every rival needs none.
 * 2. Without title evidence, managed episode files of this folder that name one
 *    candidate, if that series' saved episodes hold most of the folder's numbers.
 *    A sibling matched to the wrong show cannot carry the folder this way.
 * 3. Without either, one exact namesake in a folder whose name agrees with the files.
 * A missing episode never rejects a series. It leaves only that file unassigned.
 * Provider order, popularity and season counts are never used.
 */
async function folderChoice(container: ServiceContainer, file: EpisodeFile, want: Naming, results: Candidate[], near: Candidate[],
  trusted: boolean, libraryId: string, folder: string, assignment: ScanAssignment | undefined): Promise<FolderChoice | null> {
  const fitsNear = (candidate: Candidate) => (want.country === undefined || (Array.isArray(candidate.originCountry) && candidate.originCountry.includes(want.country)))
    && (want.year === undefined || (typeof candidate.year === "number" && Math.abs(candidate.year - want.year) <= 1));
  // A sibling cannot choose among several search results for an alias.
  // An abbreviated suffix of initials can confirm a managed shorter title.
  const short = want.title.replace(/(?:\s+\p{L}){2,}$/u, "");
  const fits = near.length || !trusted ? [] : results.filter(fitsNear);
  const aliases = fits.filter(candidate => fits.length === 1 || (short !== want.title && sameName(candidate.name, short)));
  const sameShow = (title: string) => relatedNames(title, want.title) || aliases.some(candidate => relatedNames(candidate.name, title));
  const files = await showFiles(file, folder, libraryId, assignment?.root, assignment?.db, assignment?.scanFiles, sameShow);
  if (assignment?.acquisitions) {
    for (const entry of files) {
      const pending = assignment.acquisitions.keyFor(entry.path);
      if (pending) entry.itemKey = pending;
    }
  }
  const pool = near.length ? near : aliases;
  if (pool.length === 0 || pool.length > MAX_TIE_CANDIDATES) return null;
  const show = new Set([...nameForms(want.title), ...pool.flatMap(candidate => [...nameForms(candidate.name)])]);
  const numbered = files.filter(entry => !entry.range);

  // 1. Titles. Unavailable details for any candidate leave this step undecided.
  const titles: Array<Map<string, string> | null> = [];
  for (const candidate of near) {
    const details = await scanDetails(container, "series", candidate);
    titles.push(seriesTitles(details, candidate));
  }
  // A sibling alias requires the saved provider ID below. Never select one by result order or title votes.
  if (near.length && titles.every(Boolean)) {
    const unique = pool.map(() => new Set<string>());
    for (const entry of numbered) {
      const votes = pool.flatMap((_, index) => namesTitle(entry, titles[index]!.get(entry.episodeKey), show) ? [index] : []);
      if (votes.length === 1) unique[votes[0]!]!.add(entry.episodeKey);
    }
    const evidenced = unique.flatMap((keys, index) => keys.size > 0 ? [index] : []);
    if (evidenced.length > 1) return null;
    if (evidenced.length === 1) {
      const index = evidenced[0]!;
      if (unique[index]!.size < 2) return null;
      // A candidate one year from the stated year can win here, only by titles that no candidate of that year has.
      return { candidate: pool[index]!, evidence: "titles", pool };
    }
    // A provider can restart a revived series at season one. Require a single
    // local season absent from all candidates and independent matching titles
    // at the same episode numbers, all pointing to one provider season.
    const source = file.marker.season;
    if (source > 1 && numbered.length >= 3 && numbered.length === files.length
      && files.every(entry => entry.marker.season === source && (!entry.itemKey || entry.itemKey.startsWith("existing:")))
      && titles.every(list => ![...list!.keys()].some(key => key.startsWith(file.episodeKey.split("E")[0]! + "E")))) {
      let revival: FolderChoice | undefined;
      const hits = new Set<string>();
      for (const [index, list] of titles.entries()) {
        for (const [key, title] of list!) {
          const [season, episode] = key.slice(1).split("E").map(Number);
          if (!season || !numbered.some(entry => entry.marker.episodes[0] === episode && namesTitle(entry, title, show))) continue;
          if (revival && (revival.candidate !== pool[index] || revival.alternateSeason !== season)) return null;
          revival = { candidate: pool[index]!, pool, evidence: "titles", alternateSeason: season };
          hits.add(key);
        }
      }
      if (hits.size >= 3 && revival) return revival;
    }
  }

  // 2. Managed files of this folder.
  const managed = new Set(files.flatMap(entry => /^(series-[^:]*):S\d+E\d+$/i.exec(entry.itemKey ?? "")?.[1] ?? []));
  if (trusted && managed.size === 1) {
    const provider = container.resolve("dev.tantalar.capability.automation.series");
    const listed = await provider.invoke("list-series", {}) as { series?: Candidate[] };
    const seriesId = [...managed][0]!;
    const record = listed.series?.find(item => item.seriesId === seriesId);
    const named = pool.filter(candidate => record && candidate.externalId === record.externalId && candidate.provider === record.provider);
    if (named.length === 1) {
      const saved = await provider.invoke("get-series", { seriesId }) as { episodes?: Array<Record<string, unknown>> };
      const keys = Array.isArray(saved?.episodes) ? new Set(saved.episodes.filter(episode => episode.local !== true).map(episode => String(episode.episodeKey ?? episodeKeyOf(episode)))) : null;
      // A series that lacks most numbers of the folder, as a two-part miniseries for a long show, is not followed.
      if (!keys || numbered.filter(entry => keys.has(entry.episodeKey)).length * 2 > numbered.length) {
        return { candidate: named[0]!, evidence: "managed", pool };
      }
    }
    return null;
  }

  // 3. One exact namesake of the stated year.
  const exact = pool.filter(candidate => sameName(candidate.name, want.title) && (want.year === undefined || candidate.year === want.year));
  return trusted && exact.length === 1 && pool.length === 1 ? { candidate: exact[0]!, evidence: "single", pool } : null;
}

/**
 * The series of an episode file, chosen from the file name, its show folder and
 * other files of that folder. Range files are supported. Returns null without
 * enough positive evidence. The episode number is not checked here.
 */
export async function chooseSeries(container: ServiceContainer, path: string, libraryId: string, assignment?: ScanAssignment): Promise<SeriesChoice | null> {
  const file = episodeFile(path);
  if (!file) return null;
  const root = assignment?.root;
  const folder = titleFolder(path, root, "series");
  const folderName = namingFolder(path, root, "series", title => sameName(title, file.naming.title));
  const folderNaming = folderName ? naming(folderName, true) : null;
  // The folder agrees with the file. Its year, country and tag then apply to the file.
  const validated = !!folderNaming && sameName(folderNaming.title, file.naming.title);
  let want = file.naming;
  if (validated) {
    if ((want.year !== undefined && folderNaming.year !== undefined && want.year !== folderNaming.year)
      || (want.country !== undefined && folderNaming.country !== undefined && want.country !== folderNaming.country)) return null;
    want = { title: want.title, ...(want.year ?? folderNaming.year ? { year: want.year ?? folderNaming.year } : {}),
      ...(want.country ?? folderNaming.country ? { country: want.country ?? folderNaming.country } : {}) };
  }
  const tag = tmdbTag(basename(path), validated ? folderName : undefined);
  if (tag === null) return null;
  if (tag) {
    const tagged: Candidate = { kind: "series", provider: "tmdb", externalId: tag, name: want.title };
    const details = await scanDetails(container, "series", tagged);
    if (!sameDetails(details, "series", tagged) || !details.episodes?.length) return null;
    const { name, year } = details.metadata!;
    return { candidate: { ...tagged, name: typeof name === "string" ? name : want.title, ...(typeof year === "number" ? { year } : {}) },
      evidence: "id", titles: titleMap(details.episodes) };
  }
  // A show folder inside another show's folder, such as "Show A/Show B", needs a name that agrees with its files or a strong tag.
  const nested = !!folder && !!root && relative(root, folder).split(sep).length > 1;
  const trusted = !nested || validated || want.year !== undefined || want.country !== undefined;
  const results = (await scanSearch(container, "series", want.title, want.year)).filter(candidate => candidate.kind === "series");
  // Providers and folder names can differ by one year, e.g. "Battlestar Galactica (2003)". Those candidates are compared, never chosen by year.
  // A spelling variant, such as an owner prefix, counts only when no candidate has the exact name.
  const nearFor = (named: Naming) => {
    const fits = results.filter(candidate => (named.country === undefined || (Array.isArray(candidate.originCountry) && candidate.originCountry.includes(named.country)))
      && (named.year === undefined || (typeof candidate.year === "number" && Math.abs(candidate.year - named.year) <= 1)));
    const exactNames = fits.filter(candidate => normalized(candidate.name) === normalized(named.title));
    if (exactNames.length > 0) return exactNames;
    const spelled = fits.filter(candidate => sameName(candidate.name, named.title));
    return spelled.length > 0 ? spelled : fits.filter(candidate => relatedNames(candidate.name, named.title));
  };
  let near = nearFor(want);
  let folderTag = false;
  if (near.length > MAX_TIE_CANDIDATES && validated && want.year === undefined && want.country === undefined) {
    const tags = await remember(tagMemos, container, [libraryId, folder, normalized(want.title)].join("\0"), 5000, () => siblingTags(file, folder!, libraryId, assignment));
    if (tags) { want = { ...want, ...tags }; near = nearFor(want); folderTag = true; }
  }
  // Preserve a distinctive ellipsis when punctuation removal made many names identical.
  // It narrows the search only. The episode titles still have to agree.
  if (near.length > MAX_TIE_CANDIDATES && want.title.includes("…")) {
    near = near.filter(candidate => /…|\.{3}/.test(String(candidate.name)));
    if (!near.length) return null;
    folderTag = true;
  }
  if (near.length > MAX_TIE_CANDIDATES) return null;
  const exact = near.filter(candidate => sameName(candidate.name, want.title) && (want.year === undefined || candidate.year === want.year));
  if (trusted && near.length === 1 && exact.length === 1 && !folderTag) return { candidate: exact[0]!, evidence: "single" };
  if (!near.length && !validated) {
    // An alias in the file can differ from the parent, but both the provider
    // search and distinctive episode titles must confirm the parent.
    if (!folderNaming || nested) return null;
    near = nearFor({ ...want, title: folderNaming.title });
    if (!near.length || near.length > MAX_TIE_CANDIDATES) return null;
    folderTag = true;
  }
  const ids = (near.length > 0 ? near : results).map(candidate => `${String(candidate.provider)}:${String(candidate.externalId)}`).sort().join(",");
  const key = [libraryId, folder ?? dirname(path), normalized(file.naming.title), want.year ?? "", want.country ?? "", trusted, ids].join("\0");
  const chosen = await remember(tieMemos, container, key, 5000,
    () => folderChoice(container, file, want, results, near, trusted, libraryId, folder ?? dirname(path), assignment));
  if (!chosen || (folderTag && chosen.evidence !== "titles")) return null;
  const titles: Array<Map<string, string>> = [];
  if (chosen.evidence === "titles") {
    for (const candidate of chosen.pool) {
      const details = await scanDetails(container, "series", candidate);
      const map = seriesTitles(details, candidate);
      if (!map) return null;
      titles.push(map);
    }
  }
  const index = chosen.pool.indexOf(chosen.candidate);
  return { candidate: chosen.candidate, evidence: chosen.evidence, ...(chosen.alternateSeason ? { alternateSeason: chosen.alternateSeason } : {}), ...(folderTag ? { folderTag: true as const } : {}),
    ...(titles.length ? { titles: titles[index]!, rivals: titles.filter((_, other) => other !== index) } : {}) };
}

/**
 * Some providers list a double broadcast as one episode. Only collapse ranges
 * in a complete season that has one file per provider entry. Require continuous
 * numbering, a distinct title on every range and positive evidence after a shift.
 */
function combinedSeason(path: string, season: number, saved: readonly ProviderEpisode[], paths: readonly string[]) {
  const file = episodeFile(path);
  if (!file || season === 0) return null;
  const dir = dirname(path) + sep;
  const episodes = saved.filter(ep => ep.season === season).sort((a, b) => a.episode - b.episode);
  const local = paths.flatMap(p => {
    if (!p.startsWith(dir) || p.slice(dir.length).includes(sep)) return [];
    const other = episodeFile(p);
    if (!other || other.marker.season !== season || !sameName(other.naming.title, file.naming.title)) return [];
    return [other];
  }).sort((a, b) => a.marker.episodes[0]! - b.marker.episodes[0]!);
  if (local.length !== episodes.length || !local.some(entry => entry.range)) return null;
  const show = nameForms(file.naming.title);
  const titles = episodes.map(ep => episodeText(ep.title));
  let next = 1, hits = 0, shifted = 0;
  for (const [index, entry] of local.entries()) {
    if (episodes[index]!.episode !== index + 1 || entry.marker.episodes[0] !== next) return null;
    const matches = titles.flatMap((title, i) => namesTitle(entry, title, show) || (distinctive(title, show) && namesTitle(entry, "the" + title, show)) ? [i] : []);
    if (matches.length && !matches.includes(index)) return null;
    // A release can truncate the title after the show and country, e.g. "The Office US Training".
    if (!matches.length && !entry.range) {
      for (const form of show) for (const country of COUNTRY_TAGS) {
        const prefix = form + country;
        if (!entry.tail.startsWith(prefix)) continue;
        const fragment = entry.tail.slice(prefix.length);
        if (fragment.length >= 8 && titles[index]?.startsWith(fragment) && titles.filter(t => t.startsWith(fragment)).length === 1) matches.push(index);
      }
    }
    const confirmed = matches.length === 1;
    if (entry.range && !confirmed) return null;
    if (confirmed) {
      hits++;
      if (next !== index + 1) shifted++;
    }
    next += entry.marker.episodes.length;
  }
  const position = local.findIndex(entry => entry.path === path);
  if (position < 0 || hits < 2 || !shifted) return null;
  const episodeKey = formatEpisodeKey(season, position + 1);
  return { status: "resolved", basis: "title", episodeKey, episodeKeys: [episodeKey] } as const;
}

/**
 * The file names its own episode's title without the provider's part suffix,
 * e.g. "The Watcher Disappeared" for "The Watcher Disappeared? (1)". The
 * shortened name says nothing when another title of the season extends it.
 * The episode resolver applies the same rule with the saved metadata.
 */
async function namesOwnPart(container: ServiceContainer, file: EpisodeFile, candidate: Candidate, show: Set<string>): Promise<boolean> {
  const details = await scanDetails(container, "series", candidate);
  if (!seriesTitles(details, candidate)) return false;
  const season = providerEpisodes(details.episodes).filter(ep => ep.season === file.marker.season);
  const own = season.find(ep => ep.episode === file.marker.episodes[0])?.title;
  if (own === undefined) return false;
  const base = episodeText(withoutPart(own));
  if (base === episodeText(own) || !namesTitle(file, base, show)) return false;
  return !season.some(ep => { const other = episodeText(withoutPart(ep.title ?? "")); return other.length > base.length && other.startsWith(base); });
}

/** Check competing show evidence before the episode resolver checks every number in the file. */
async function seriesCandidate(container: ServiceContainer, path: string, libraryId: string, assignment: ScanAssignment | undefined) {
  const choice = await chooseSeries(container, path, libraryId, assignment);
  if (!choice) return null;
  if (!choice.titles) return choice.folderTag ? null : choice;
  const file = episodeFile(path)!;
  const show = new Set([...nameForms(file.naming.title), ...nameForms(choice.candidate.name)]);
  if (choice.alternateSeason) {
    // A previous scan may have selected this season before the range arrived.
    if (file.range) return null;
    const key = formatEpisodeKey(choice.alternateSeason, file.marker.episodes[0]!);
    return namesTitle(file, choice.titles.get(key), show) ? choice : null;
  }
  const agrees = namesTitle(file, choice.titles.get(file.episodeKey), show);
  if (!agrees && choice.rivals?.some(rival => namesTitle(file, rival.get(file.episodeKey), show))) return null;
  // A title without its part suffix is enough for the file's own agreement, never against a rival.
  if (!agrees && choice.folderTag && (file.range || !await namesOwnPart(container, file, choice.candidate, show))) return null;
  // A range may span a provider's combined episode. The resolver checks it against the entire season.
  if (!file.range && choice.titles.has(file.episodeKey) && orderConflict(file, choice.titles, show)) return null;
  return choice;
}

/**
 * Runtime is the evidence for same-title movies, for a release year one away
 * from the provider's, and for titles that differ only by a leading article.
 * The file needs a year, one runtime match and every other title far away.
 * A claimed year that names a different title, as a folder can, is a conflict.
 */
async function movieByRuntime(container: ServiceContainer, titled: Candidate[], years: number[], durationMs: number | undefined) {
  if (!durationMs || durationMs <= 0 || years.length === 0) return null;
  const pool = titled.filter(candidate => typeof candidate.year === "number" && years.some(year => Math.abs(year - (candidate.year as number)) <= 1));
  if (pool.length === 0 || pool.length > MAX_TIE_CANDIDATES) return null;
  const minutes = durationMs / 60_000;
  const runtimes: Array<number | null> = [];
  for (const candidate of pool) {
    const details = await scanDetails(container, "movie", candidate);
    const runtime = sameDetails(details, "movie", candidate) ? details.metadata!.runtimeMinutes : null;
    runtimes.push(typeof runtime === "number" && runtime > 0 ? runtime : null);
  }
  const gap = (index: number) => Math.abs(runtimes[index]! - minutes);
  const matched = pool.filter((_, index) => runtimes[index] !== null && gap(index) <= Math.max(3, runtimes[index]! * 0.04));
  if (matched.length !== 1) return null;
  const chosen = matched[0]!;
  if (pool.some((candidate, index) => candidate !== chosen && !(runtimes[index] !== null && gap(index) > Math.max(10, runtimes[index]! * 0.1)))) return null;
  if (years.some(year => year !== chosen.year && titled.some(candidate => candidate.year === year))) return null;
  return chosen;
}

/** A provider ID in the file or folder name is explicit evidence. It still must not contradict the stated year or IMDb ID. */
async function movieById(container: ServiceContainer, externalId: string, title: string, imdb: string | undefined, years: Set<number>) {
  const candidate: Candidate = { kind: "movie", provider: "tmdb", externalId, name: title };
  const details = await scanDetails(container, "movie", candidate);
  if (!sameDetails(details, "movie", candidate)) return null;
  const metadata = details.metadata!;
  const year = typeof metadata.year === "number" ? metadata.year : undefined;
  if (year !== undefined && [...years].some(stated => Math.abs(stated - year) > 1)) return null;
  const known = (metadata.externalIds as Record<string, unknown> | undefined)?.imdb;
  if (imdb !== undefined && typeof known === "string" && known.toLowerCase() !== imdb) return null;
  const chosen: Candidate = { ...candidate, name: metadata.name ?? title, ...(year !== undefined ? { year } : {}) };
  return chosen;
}

/** An IMDb ID selects one of the searched titles by the provider's own record. It never adds a title the search did not find. */
async function movieByImdb(container: ServiceContainer, pool: Candidate[], imdb: string) {
  if (pool.length === 0 || pool.length > MAX_TIE_CANDIDATES) return null;
  const named: Candidate[] = [];
  for (const candidate of pool) {
    const details = await scanDetails(container, "movie", candidate);
    const known = sameDetails(details, "movie", candidate) ? (details.metadata!.externalIds as Record<string, unknown> | undefined)?.imdb : undefined;
    if (typeof known === "string" && known.toLowerCase() === imdb) named.push(candidate);
  }
  return named.length === 1 ? named[0]! : null;
}

/**
 * Original titles are aliases, e.g. "Serbuan Maut" for "The Raid". They are read only
 * when no search result has the file's title, and only for results near a stated year.
 */
async function movieAliases(container: ServiceContainer, candidates: Candidate[], title: string, years: number[]) {
  const near = candidates.filter(candidate => typeof candidate.year === "number" && years.some(year => Math.abs(year - (candidate.year as number)) <= 1));
  if (near.length === 0 || near.length > MAX_TIE_CANDIDATES) return [];
  const aliased: Candidate[] = [];
  for (const candidate of near) {
    const details = await scanDetails(container, "movie", candidate);
    if (sameDetails(details, "movie", candidate) && sameTitle(details.metadata!.originalTitle, title)) aliased.push(candidate);
  }
  return aliased;
}

/**
 * The full title of a file name whose last word can be a year or a part of the title, e.g. "Blade Runner 2049.mkv".
 * Undefined when the year is in brackets or when other words, except release words, follow it.
 */
function titleWithYear(path: string, title: string, year: number | undefined): string | undefined {
  if (year === undefined) return undefined;
  const name = withoutTags(basename(path, extname(path)).replace(/[._]+/g, " "));
  const full = `${title} ${year}`;
  return name.startsWith(full) && /^\s*(?:$|[[(]?(?:bluray|web[ -]?dl|webrip|hdtv|dvdrip|remux|\d{3,4}p)\b)/i.test(name.slice(full.length)) ? full : undefined;
}

/** The number at the end of a title, as in "Blade Runner 2049", is a release year only when no better evidence shows that it is not. */
async function movieCandidate(container: ServiceContainer, path: string, parsedTitle: string, fileYear: number | undefined, root: string | undefined, durationMs: number | undefined) {
  const full = titleWithYear(path, withoutTags(parsedTitle), fileYear);
  const folderName = full ? namingFolder(path, root, "movie", title => sameTitle(title, full) || sameTitle(title, withoutTags(parsedTitle))) : undefined;
  const folderNaming = folderName ? naming(folderName, false) : null;
  // A folder such as "Blade Runner 2049 (2017)" gives the full title and the release year.
  if (full && folderNaming?.year !== undefined && sameTitle(folderNaming.title, full)) {
    const named = await movieByTitle(container, path, full, undefined, root, durationMs);
    if (named) return named;
  }
  const dated = await movieByTitle(container, path, parsedTitle, fileYear, root, durationMs);
  // A folder with the shorter title shows that the number is the release year.
  if (dated || !full || (folderNaming && sameTitle(folderNaming.title, withoutTags(parsedTitle)))) return dated;
  const named = await movieByTitle(container, path, full, undefined, root, durationMs);
  return named && sameTitle(named.name, full) ? named : null;
}

async function movieByTitle(container: ServiceContainer, path: string, parsedTitle: string, fileYear: number | undefined, root: string | undefined, durationMs: number | undefined) {
  const title = withoutTags(parsedTitle);
  if (!title) return null;
  const folderName = namingFolder(path, root, "movie", name => sameTitleOrArticle(name, title));
  const folderNaming = folderName ? naming(folderName, false) : null;
  const agrees = folderNaming && sameTitleOrArticle(folderNaming.title, title);
  // A folder tag identifies the film, not its extras or other films in a mixed folder.
  const ids = providerIds(basename(path), agrees ? folderName! : "");
  if (!ids) return null;
  const years = new Set<number>(fileYear !== undefined ? [fileYear] : []);
  if (agrees && folderNaming.year !== undefined) years.add(folderNaming.year);
  if (ids.tmdb !== undefined) return movieById(container, `tmdb-${ids.tmdb}`, title, ids.imdb, years);
  const candidates = (await scanSearch(container, "movie", title, [...years][0])).filter(candidate => candidate.kind === "movie");
  let titled = candidates.filter(candidate => sameTitleOrArticle(candidate.name, title));
  if (ids.imdb !== undefined) return movieByImdb(container, titled, ids.imdb);
  let exact = candidates.filter(candidate => sameTitle(candidate.name, title));
  if (!titled.length) exact = titled = candidates.filter(candidate => normalized(candidate.name) === normalized(title));
  const near = (candidate: Candidate) => typeof candidate.year === "number" && [...years].some(year => Math.abs(year - (candidate.year as number)) <= 1);
  if (years.size > 0 && !titled.some(near)) {
    exact = titled = await movieAliases(container, candidates, title, [...years]);
  }
  if (years.size <= 1) {
    const [year] = years;
    const direct = exact.filter(candidate => year === undefined || candidate.year === year);
    if (direct.length === 1) return direct[0]!;
  }
  // The runtime of another cut, such as an extended edition, is not evidence.
  return movieByRuntime(container, titled, [...years], editionTail(path) ? undefined : durationMs);
}

export interface ScanAssignment {
  db: Kysely<Db>;
  fileId: string;
  versionId?: string;
  /** The key the scan read. A file whose key changed since then, such as by a manual match, is kept. */
  itemKey?: string;
  /** Library root. Show and movie folders inside it add years and countries. */
  root?: string;
  /** Probed file duration. Breaks ties between movies with the same title. */
  durationMs?: number;
  /** Every file the running scan found. Episode files of one show are evidence before they are catalogued. */
  scanFiles?: readonly string[];
  /**
   * Scans give this list. Earlier versions gave a trailer the match of its film. When the film file is found,
   * it takes the match, and the file IDs of the extras that lost it are added here. The caller registers them again.
   */
  releasedExtras?: string[];
  /** The row of this file under its earlier name, which a person changed on the disk. It is no other copy. */
  replaces?: string;
  /** Series reads and episode records shared by a batch of files of a scan or an automatic retry. */
  acquisitions?: SeriesAcquisitions;
}

interface DeferredEpisode { fileId: string; path: string; seriesId: string; episodeKey: string; itemKey: string; expected: string; showName: string }

/**
 * The caller holds the library lock until flush finishes. Keep the candidate
 * keys visible to sibling and overlap checks, but only publish them to the
 * catalog after the series records them. An interrupted batch remains eligible
 * for retry. The series accepts repeated keys without a second write.
 */
export class SeriesAcquisitions {
  #listed: Promise<Array<Record<string, unknown>>> | null = null;
  readonly #pending: DeferredEpisode[] = [];

  get size(): number { return this.#pending.length; }
  has(fileId: string): boolean { return this.#pending.some(entry => entry.fileId === fileId); }

  /**
   * The saved series that `match` selects. A batch reads the list once. When
   * the saved list has no such series, it reads the list again, so a series
   * added meanwhile is not added a second time.
   */
  async find(provider: { invoke(operation: string, payload: Record<string, unknown>): Promise<unknown> },
    match: (item: Record<string, unknown>) => boolean): Promise<Record<string, unknown> | undefined> {
    const read = () => {
      const listed = provider.invoke("list-series", {}).then(result => (result as { series?: Array<Record<string, unknown>> }).series ?? []);
      listed.catch(() => { if (this.#listed === listed) this.#listed = null; });
      return this.#listed = listed;
    };
    const cached = this.#listed;
    const hit = (await (cached ?? read())).find(match);
    return hit || !cached ? hit : (await read()).find(match);
  }

  /** A new series makes the saved list out of date. */
  added(): void { this.#listed = null; }

  defer(entry: DeferredEpisode): void { this.#pending.push(entry); }
  get endsWithRange(): boolean {
    const last = this.#pending.at(-1);
    return last !== undefined && episodeKeysOf(last.episodeKey).length > 1;
  }
  keyFor(path: string) { return this.#pending.find(entry => entry.path === path)?.itemKey; }
  overlapping(keys: readonly string[]) { return this.#pending.filter(entry => keys.includes(entry.itemKey)); }

  /**
   * Record the deferred episodes. The result has each deferred file: null when
   * the series and catalog recorded its episodes, or the error. A refusal
   * or a fault leaves the affected files available for another retry.
   */
  async flush(db: Kysely<Db>, container: ServiceContainer): Promise<Map<string, unknown>> {
    const results = new Map<string, unknown>();
    const pending = this.#pending.splice(0);
    if (!pending.length) return results;
    const provider = container.resolve("dev.tantalar.capability.automation.series");
    const rows = await db.selectFrom("media_catalog").select(["fileId", "itemKey"])
      .where("fileId", "in", pending.map(entry => entry.fileId)).execute();
    const current = new Map(rows.map(row => [row.fileId, row.itemKey]));
    const changed = () => Object.assign(new Error("The catalog file changed during matching."), { statusCode: 409 });
    for (const entry of pending) {
      if (current.get(entry.fileId) !== entry.expected) results.set(entry.fileId, changed());
    }
    for (const seriesId of new Set(pending.map(entry => entry.seriesId))) {
      let open = pending.filter(entry => entry.seriesId === seriesId && !results.has(entry.fileId));
      while (open.length) {
        const keys = [...new Set(open.flatMap(entry => episodeKeysOf(entry.episodeKey)))];
        try {
          await provider.invoke("mark-acquired", { seriesId, episodeKeys: keys, durable: true });
          for (const entry of open) {
            try {
              const updated = await db.updateTable("media_catalog").set({ itemKey: entry.itemKey, updatedAt: new Date().toISOString() })
                .where("fileId", "=", entry.fileId).where("itemKey", "=", entry.expected).executeTakeFirst();
              results.set(entry.fileId, updated.numUpdatedRows === 1n ? null : changed());
            } catch (error) { results.set(entry.fileId, error); }
          }
          break;
        } catch (error) {
          // The series records all keys or none. Only a refused episode is left out of a new try.
          const key = /^unknown episode (S\d+E\d+)$/.exec((error as Error).message)?.[1];
          const unknown = key && keys.includes(key) ? key : undefined;
          const refused = unknown ? open.filter(entry => episodeKeysOf(entry.episodeKey).includes(unknown)) : open;
          for (const entry of refused) {
            results.set(entry.fileId, unknown ? Object.assign(new Error(`${entry.showName} has no episode ${unknown} in its saved metadata. Refresh the series or identify the file manually`), { statusCode: 409 }) : error);
          }
          open = open.filter(entry => !refused.includes(entry));
        }
      }
    }
    return results;
  }
}

/** Every item key of one series whose episodes include an episode of the span. */
function overlappingKeys(seriesId: string, span: EpisodeSpan): string[] {
  const keys: string[] = [];
  for (let first = Math.max(1, span.first - MAX_EPISODES_PER_FILE + 1); first <= span.last; first++) {
    for (let last = Math.max(first, span.first); last < first + MAX_EPISODES_PER_FILE; last++) {
      keys.push(`${seriesId}:${formatEpisodeKey(span.season, first, last)}`);
    }
  }
  return keys;
}

/**
 * An extra of one episode, e.g. "Show S01E03-trailer.mkv". A long file with such a name is an episode with that title.
 * The specials of a show can be its trailers.
 */
function episodeExtra(path: string, durationMs = 0): boolean {
  const name = basename(path, extname(path));
  const marker = parseFileEpisodes(name);
  return !!marker && marker.season > 0 && durationMs < SAMPLE_MAX_MS && showExtra([], name.slice(marker.end)) === "name";
}

/** An extra in a show folder below the library folder, e.g. "Show/Featurettes/Making of.mkv" or "Show/Show - Trailer.mkv". */
function extraOfShow(path: string, root: string): ReturnType<typeof showExtra> {
  const inside = relative(root, path);
  if (inside.startsWith("..") || isAbsolute(inside)) return null;
  const folders = inside.split(sep).slice(0, -1);
  if (!folders.length) return null;
  const plain = (text: string) => text.replace(/[._]+/g, " ").toLowerCase();
  const file = plain(basename(path, extname(path)));
  const shows = folders.map(folder => plain(naming(folder, true)?.title ?? folder));
  const show = shows.findLast(name => file.startsWith(name)) ?? "";
  // A show can have the name "Extras". Its files start with that name.
  return showExtra(folders.filter((_, index) => index > 0 && shows[index] !== show), file.slice(show.length));
}

/**
 * True when an episode-numbered file sits inside an extras or trailers subfolder
 * of its own show (for example "Show/Trailers/Show S01E01.mkv"), while allowing
 * an unrelated show nested under a folder whose name disagrees with the files.
 */
function seriesExtraFolder(path: string, root: string, title: string): boolean {
  const inside = relative(root, path);
  if (inside.startsWith("..") || isAbsolute(inside)) return false;
  const folders = inside.split(sep).slice(0, -1);
  if (folders.length < 2) return false;
  const plain = (text: string) => text.replace(/[._]+/g, " ").toLowerCase();
  const file = plain(basename(path, extname(path)));
  const shows = folders.map(folder => plain(naming(folder, true)?.title ?? folder));
  const show = shows.findLast(name => file.startsWith(name)) ?? "";
  const extraIndex = folders.findIndex((folder, index) => index > 0 && shows[index] !== show && showExtra([folder], "") === "folder");
  if (extraIndex < 1) return false;
  return folders.slice(0, extraIndex).some(folder => {
    const folderTitle = naming(folder, true)?.title ?? folder;
    return sameTitleOrArticle(folderTitle, title) || relatedNames(folderTitle, title);
  });
}

/**
 * Titles that lost a file: `lost` rows are deleted, or their files have another match now. A movie version or
 * an episode without any other file is no longer acquired, so a monitored title is wanted again.
 * An unmatched file with the same name, in any library, can be the renamed or moved file, so that title does not change.
 * Without a readable episode number, such a file holds all episodes of its show. The extras of a show hold nothing.
 * `elsewhere` are files in the folders of other libraries that no scan has found yet. They count as unmatched files.
 */
export async function releaseMissingTitles(
  db: Kysely<Db>,
  container: ServiceContainer,
  lost: ReadonlyArray<{ itemKey: string; versionId: string; path: string }>,
  elsewhere: ReadonlyArray<{ path: string; rootPath: string }> = [],
  options: { unmonitor?: boolean } = {},
): Promise<void> {
  const unmatchedFiles = elsewhere.map(file => ({ fileId: `disk:${file.path}`, ...file }));
  unmatchedFiles.push(...await db.selectFrom("media_catalog").innerJoin("libraries", "libraries.id", "media_catalog.libraryId")
    .select(["media_catalog.fileId", "media_catalog.path", "libraries.rootPath"]).where("itemKey", "like", "existing:%").execute());
  const fileTitle = (path: string) => catalogIdentity(withoutTags(basename(path)), "", "mixed").title;
  const spaced = (text: string) => ` ${spelledOut(text).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const folderTitles = (path: string) => [basename(dirname(path)), basename(dirname(dirname(path)))]
    .filter(name => !SEASON_FOLDER.test(name)).flatMap(name => naming(name, true)?.title ?? []);
  const extras = new Map(unmatchedFiles.map(({ fileId, path, rootPath }) => [fileId, movieExtra(path, rootPath) ? "folder" : extraOfShow(path, rootPath) ?? (episodeExtra(path) ? "name" : null)]));
  // An episode can have the title "Trailer" or "Sample". A long file with such a name is no extra.
  const durations = await savedDurations(db, unmatchedFiles.filter(({ fileId, path }) => extras.get(fileId) === "name" || catalogArtefact(path)).map(file => file.fileId));
  const unmatched = unmatchedFiles.filter(({ fileId, path }) => extras.get(fileId) !== "folder" && !catalogArtefact(path, durations.get(fileId))
    && !(extras.get(fileId) === "name" && (durations.get(fileId) ?? 0) < SAMPLE_MAX_MS)).map(({ path }) => ({ name: spaced(basename(path, extname(path))),
    titles: [fileTitle(path), ...folderTitles(path)], marker: parseFileEpisodes(basename(path, extname(path))) }));
  const automation = (kind: "movies" | "series") => container.resolve(`dev.tantalar.capability.automation.${kind}`);
  const episodes = new Map<string, Set<string>>();
  const checked = new Set<string>();
  for (const row of lost) {
    const itemKey = row.itemKey;
    if (itemKey.startsWith("existing:") || checked.has(`${itemKey}\0${row.versionId}`)) continue;
    checked.add(`${itemKey}\0${row.versionId}`);
    const episode = parseEpisodeItemKey(itemKey);
    const files = await db.selectFrom("media_catalog").select(["fileId", "itemKey", "path"])
      .where("itemKey", "in", episode ? overlappingKeys(episode.seriesId, episode) : [itemKey])
      .$if(!episode, query => query.where("versionId", "=", row.versionId)).execute();
    // Earlier versions gave the trailer of an episode the match of that episode.
    const lengths = await savedDurations(db, files.filter(file => episodeExtra(file.path)).map(file => file.fileId));
    const left = files.filter(file => !episode || !episodeExtra(file.path, lengths.get(file.fileId)));
    if (episode) {
      const held = new Set(left.flatMap(other => parseEpisodeItemKey(other.itemKey)?.episodeKeys ?? []));
      const show = fileTitle(row.path) || folderTitles(row.path)[0] || "";
      const unreadable = unmatched.some(file => !file.marker && (file.titles.some(title => relatedNames(title, show)) || (spaced(show).trim() && file.name.startsWith(spaced(show)))));
      if (unreadable) continue;
      for (const file of unmatched) {
        if (file.marker?.season === episode.season && file.titles.some(title => relatedNames(title, show))) for (const number of file.marker.episodes) held.add(formatEpisodeKey(episode.season, number));
      }
      const keys = episodes.get(episode.seriesId) ?? new Set();
      episodes.set(episode.seriesId, keys);
      for (const key of episode.episodeKeys) if (!held.has(key)) keys.add(key);
    } else if (!left.length) {
      const record = await automation("movies").invoke("get-movie", { movieId: itemKey }).catch(() => null) as { title?: unknown; monitored?: boolean } | null;
      const names = [record?.title, fileTitle(row.path)];
      if (!record || (!options.unmonitor && unmatched.some(file => !file.marker && file.titles.some(title => names.some(name => sameTitleOrArticle(name, title)))))) continue;
      if (options.unmonitor && record.monitored) {
        await automation("movies").invoke("set-monitoring", { movieId: itemKey, monitored: false }).catch(() => undefined);
      }
      await automation("movies").invoke("release-acquired", { movieId: itemKey, versionId: row.versionId });
    }
  }
  for (const [seriesId, keys] of episodes) {
    if (!keys.size) continue;
    if (options.unmonitor) {
      await automation("series").invoke("set-monitoring", { seriesId, monitored: false }).catch(() => undefined);
    }
    await automation("series").invoke("release-acquired", { seriesId, episodeKeys: [...keys] });
  }
}

/**
 * A removed title that was added again. `added` is the answer of the title plugin: `returned` means that the
 * provider identity is the same. The library still has its files, so they count as acquired and are not wanted.
 */
export async function acquireReturnedFiles(db: Kysely<Db>, container: ServiceContainer, kind: "movie" | "series", id: string, added: unknown): Promise<void> {
  if ((added as { returned?: unknown } | null)?.returned !== true) return;
  const provider = container.resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`);
  if (kind === "movie") {
    const rows = await db.selectFrom("media_catalog").select(["fileId", "versionId"]).where("itemKey", "=", id).orderBy("importedAt").orderBy("fileId").execute();
    const first = new Map(rows.reverse().map(row => [row.versionId, row.fileId]));
    for (const [versionId, fileId] of first) await provider.invoke("mark-acquired", { movieId: id, versionId, guid: `file:${fileId}` });
    return;
  }
  const rows = await db.selectFrom("media_catalog").select("itemKey").where("itemKey", "like", `${id}:S%`).execute();
  const { episodes = [] } = await provider.invoke("get-series", { seriesId: id }) as { episodes?: Array<{ episodeKey: string }> };
  const known = new Set(episodes.map(episode => episode.episodeKey));
  const episodeKeys = [...new Set(rows.flatMap(row => {
    const episode = parseEpisodeItemKey(row.itemKey);
    return episode?.seriesId === id ? episode.episodeKeys : [];
  }))].filter(key => known.has(key));
  if (episodeKeys.length) await provider.invoke("mark-acquired", { seriesId: id, episodeKeys });
}

/**
 * Ask the provider about a film that the running scan reaches soon. It decides
 * nothing: the scan takes the same steps later and finds the answers in the memos.
 */
export async function prepareFilm(container: ServiceContainer, db: Kysely<Db>, record: { fileId: string; path: string }, libraryId: string, libraryKind: "movie" | "series" | "mixed", root: string): Promise<void> {
  const identity = catalogIdentity(withoutTags(basename(record.path)), "", libraryKind);
  if (identity.kind !== "movie" || !identity.title || movieExtra(record.path, root) || await matchedCopy(db, libraryId, [record.fileId], record.path)) return;
  const candidate = await movieCandidate(container, record.path, identity.title, identity.year, root, undefined);
  if (candidate) await scanDetails(container, "movie", candidate);
}

/**
 * Only unique exact title/year matches, or ties settled by the evidence above,
 * are automatic. Ambiguous and malformed files remain available for manual identification.
 */
export async function identifyCatalogFile(container: ServiceContainer, path: string, libraryId: string, libraryKind: "movie" | "series" | "mixed" = "movie", assignment?: ScanAssignment): Promise<string | null> {
  const identity = catalogIdentity(withoutTags(basename(path)), "", libraryKind);
  if (!identity.title || identity.kind === "series" && !identity.episodeKey) return null;
  // A trailer names its film, but it must not take the film's place. A person can still match it by hand.
  if (identity.kind === "movie" && movieExtra(path, assignment?.root)) {
    throw Object.assign(new Error("This file is a trailer or another extra of a film. It was left unmatched"), { statusCode: 409 });
  }
  if (identity.kind === "series" && (episodeExtra(path, assignment?.durationMs) || (assignment?.root && seriesExtraFolder(path, assignment.root, identity.title)))) {
    throw Object.assign(new Error("This file is a trailer or another extra of an episode. It was left unmatched"), { statusCode: 409 });
  }
  if (identity.kind === "movie" && assignment) {
    // A second copy of a matched movie keeps its row unmatched. Which copy fills a version is a manual choice.
    const { root, releasedExtras, replaces } = assignment;
    const copy = await matchedCopy(assignment.db, libraryId, [assignment.fileId, ...(replaces ? [replaces] : [])], path,
      releasedExtras && root ? other => movieExtra(other, root) : undefined);
    if (copy) throw Object.assign(new Error(`Another copy of this movie is already matched in this folder (${basename(copy.path)}). This file was left unmatched`), { statusCode: 409 });
  }
  const fileName = basename(path, extname(path));
  // Episodes that cannot be placed safely, such as two seasons in one file, stay unmatched.
  const marker = identity.kind === "series" ? parseFileEpisodes(fileName) : null;
  if (identity.kind === "series" && !marker) return null;
  const choice = identity.kind === "series" ? await seriesCandidate(container, path, libraryId, assignment) : null;
  const candidate = identity.kind === "series" ? choice?.candidate
    : await movieCandidate(container, path, identity.title, identity.year, assignment?.root, assignment?.durationMs);
  if (!candidate) return null;
  if (typeof candidate.externalId !== "string" || typeof candidate.provider !== "string") return null;
  const provider = container.resolve(`dev.tantalar.capability.automation.${identity.kind === "movie" ? "movies" : "series"}`);
  const managed = (item: Record<string, unknown>) => item.externalId === candidate.externalId && item.provider === candidate.provider;
  const batch = identity.kind === "series" ? assignment?.acquisitions : undefined;
  const existing = batch ? await batch.find(provider, managed)
    // `only` limits the answer to this title. A provider that does not know it returns the complete list.
    : ((await provider.invoke(identity.kind === "movie" ? "list-movies" : "list-series", { only: { provider: candidate.provider, externalId: candidate.externalId } }) as Record<string, Array<Record<string, unknown>>>)[identity.kind === "movie" ? "movies" : "series"] ?? []).find(managed);
  let id = existing?.[identity.kind === "movie" ? "movieId" : "seriesId"];
  const showName = String(existing?.name ?? candidate.name ?? "");
  const resolve = (episodes: ProviderEpisode[]): ReturnType<typeof resolveFileEpisodes> => {
    if (choice?.alternateSeason) {
      const number = marker!.episodes[0]!;
      const episode = episodes.find(ep => ep.season === choice.alternateSeason && ep.episode === number);
      const episodeKey = formatEpisodeKey(choice.alternateSeason, number);
      if (!episode || episodeText(episode.title) !== choice.titles?.get(episodeKey)) {
        return { status: "unresolved", reason: "The saved season does not agree with the episode title." };
      }
      return { status: "resolved", basis: "title", episodeKey, episodeKeys: [episodeKey] };
    }
    return (assignment?.scanFiles && combinedSeason(path, marker!.season, episodes, assignment.scanFiles))
      ?? resolveFileEpisodes(marker!, episodes, showName, assignment?.durationMs);
  };
  let resolution: ReturnType<typeof resolveFileEpisodes> | undefined;
  let added: Record<string, unknown> | undefined;
  if (!id) {
    const details = await scanDetails(container, identity.kind, candidate);
    if (!sameDetails(details, identity.kind, candidate)) return null;
    if (identity.kind === "series") {
      resolution = resolve(providerEpisodes(details.episodes));
      if (resolution.status !== "resolved") return null;
    }
    added = await provider.invoke(identity.kind === "movie" ? "add-movie" : "add-series", {
      ...candidate, ...details.metadata,
      title: details.metadata!.name ?? candidate.name, name: details.metadata!.name ?? candidate.name,
      destinationLibraryId: libraryId, monitored: false, monitorMode: "none", source: "library-scan",
      // Release searches refuse a movie without this date.
      ...(identity.kind === "movie" ? { minimumAvailability: "released", ...(details.metadata!.releaseDate ? { availableAt: details.metadata!.releaseDate } : {}) } : {}),
      ...(details.episodes ? { episodes: details.episodes } : {}),
    }) as Record<string, unknown>;
    batch?.added();
    id = added[identity.kind === "movie" ? "movieId" : "seriesId"];
  }
  if (typeof id !== "string") return null;
  if (assignment) await acquireReturnedFiles(assignment.db, container, identity.kind, id, added);
  if (assignment && identity.kind === "movie") {
    if (await takeMatchFromExtras(container, id, path, libraryId, assignment)) return id;
    await assignCatalogFile(assignment.db, container, identity.kind, id, assignment.fileId, undefined, assignment.versionId,
      undefined, false, assignment.itemKey !== undefined ? { expectedItemKey: assignment.itemKey } : undefined);
    return id;
  }
  if (identity.kind === "series" && !resolution) {
    const saved = await savedEpisodes(container, id);
    // Without a saved list there is no title evidence. The numbers go to mark-acquired, which checks them.
    resolution = saved.length > 0 ? resolve(saved) : {
      status: "resolved", basis: "number", episodeKey: formatEpisodeKey(marker!.season, marker!.episodes[0]!, marker!.episodes.at(-1)!),
      episodeKeys: marker!.episodes.map(episode => formatEpisodeKey(marker!.season, episode)),
    };
  }
  if (resolution?.status === "unresolved") {
    // The series is managed, but its saved episode list cannot place this file. No episode is guessed.
    throw Object.assign(new Error(resolution.missing && marker!.episodes.length === 1
      ? `${showName} has no episode ${identity.episodeKey} in its saved metadata. Refresh the series or identify the file manually`
      : `${showName}: ${resolution.reason} Identify the file manually`), { statusCode: 409 });
  }
  const episodeKey = resolution?.episodeKey;
  const itemKey = `${id}:${episodeKey}`;
  if (assignment && resolution) {
    // A shifted file and a file with the provider's original number must not
    // share watched state. Check both scan orders. Keep ordinary duplicate encodes.
    // Enumerate the bounded spans that intersect this file to keep the item_key index usable.
    const span = parseEpisodeKey(resolution.episodeKey);
    if (!span) return null;
    const overlaps = overlappingKeys(id, span);
    const occupied = await assignment.db.selectFrom("media_catalog").select(["path", "itemKey"])
      .where("itemKey", "in", overlaps).where("fileId", "not in", [assignment.fileId, ...(assignment.replaces ? [assignment.replaces] : [])]).execute();
    if (batch) occupied.push(...batch.overlapping(overlaps));
    if (occupied.some(row => row.itemKey !== itemKey || catalogIdentity(row.path, "", "series").episodeKey !== identity.episodeKey)) return null;
  }
  // Without a batch, claim immediately. A scan and the automatic retry publish a whole batch under the library lock.
  let expected: string | undefined;
  if (assignment) {
    expected = assignment.itemKey ?? (await assignment.db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", assignment.fileId).executeTakeFirst())?.itemKey;
    if (!expected?.startsWith("existing:")) return null;
    // Only series files come here. The assignment above does the same for movies.
    if (await replaceRemovedDestination(assignment.db, container, "series", id, existing?.destinationLibraryId, libraryId)) batch?.added();
    if (batch && episodeKey) {
      batch.defer({ fileId: assignment.fileId, path, seriesId: id, episodeKey, itemKey, expected, showName });
      return itemKey;
    }
    const claimed = await assignment.db.updateTable("media_catalog").set({ itemKey, updatedAt: new Date().toISOString() })
      .where("fileId", "=", assignment.fileId).where("itemKey", "=", expected).executeTakeFirst();
    if (claimed.numUpdatedRows !== 1n) return null;
  }
  try {
    await provider.invoke("mark-acquired", identity.kind === "movie"
      ? { movieId: id, guid: `file:${path}` }
      : acquiredPayload(id, episodeKey!)) as { marked?: boolean };
  } catch (error) {
    if (assignment && expected) {
      await assignment.db.updateTable("media_catalog").set({ itemKey: expected, updatedAt: new Date().toISOString() })
        .where("fileId", "=", assignment.fileId).where("itemKey", "=", itemKey).execute();
    }
    // The saved episode list changed after the check. No episode is guessed.
    const unknown = /^unknown episode (S\d+E\d+)$/.exec((error as Error).message);
    if (identity.kind === "series" && unknown) {
      throw Object.assign(new Error(`${showName} has no episode ${unknown[1]} in its saved metadata. Refresh the series or identify the file manually`), { statusCode: 409 });
    }
    throw error;
  }
  return identity.kind === "movie" ? id : itemKey;
}

/**
 * Move the match of a film from its extras to the film file. False when the film has no file, or a file
 * that is no extra beside this one. Nothing new was acquired, so the movie only gets its new primary file.
 */
async function takeMatchFromExtras(container: ServiceContainer, movieId: string, path: string, libraryId: string, assignment: ScanAssignment): Promise<boolean> {
  const { db, fileId, root, releasedExtras, versionId = "default" } = assignment;
  if (!releasedExtras || !root) return false;
  const holders = await db.selectFrom("media_catalog").select(["fileId", "itemKey", "path", "libraryId", "versionId"])
    .where("itemKey", "=", movieId).where("versionId", "=", versionId).where("fileId", "!=", fileId).execute();
  if (!holders.length || !holders.every(row => row.libraryId === libraryId && extraBeside(row.path, path, root))) return false;
  const file = await db.selectFrom("media_catalog").select(["itemKey", "versionId"]).where("fileId", "=", fileId).executeTakeFirst();
  if (!file?.itemKey.startsWith("existing:") || (assignment.itemKey !== undefined && file.itemKey !== assignment.itemKey) || file.versionId !== versionId) return false;
  const provider = container.resolve("dev.tantalar.capability.automation.movies");
  const acquired = async () => {
    const record = await provider.invoke("get-movie", { movieId }) as { acquiredGuid?: string | null; versionAcquisitions?: Record<string, { acquiredGuid?: string | null }> };
    return record.versionAcquisitions?.[versionId]?.acquiredGuid ?? (versionId === "default" ? record.acquiredGuid : null) ?? null;
  };
  const expectedGuid = await acquired(), guid = `file:${fileId}`;
  const unmatched = (id: string) => id.startsWith("existing:") ? id : `existing:${id}`;
  // All rows change or none, and only while each still has the match that was read.
  const change = (rows: ReadonlyArray<{ fileId: string; from: string; to: string }>) => db.transaction().execute(async trx => {
    const updatedAt = new Date().toISOString();
    for (const row of rows) {
      const updated = await trx.updateTable("media_catalog").set({ itemKey: row.to, updatedAt })
        .where("fileId", "=", row.fileId).where("itemKey", "=", row.from).where("versionId", "=", versionId).executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) throw Object.assign(new Error("The catalog assignment changed during the scan. It was kept"), { statusCode: 409 });
    }
  });
  const moves = [{ fileId, from: file.itemKey, to: movieId }, ...holders.map(row => ({ fileId: row.fileId, from: row.itemKey, to: unmatched(row.fileId) }))];
  await change(moves);
  try {
    if (expectedGuid !== guid) await provider.invoke("replace-acquired", { movieId, versionId, expectedGuid, guid });
  } catch (error) {
    // A lost answer can follow a saved change.
    if (await acquired().catch(() => null) !== guid) {
      await change(moves.map(row => ({ fileId: row.fileId, from: row.to, to: row.from })));
      throw error;
    }
  }
  releasedExtras.push(...holders.map(row => row.fileId));
  return true;
}

/** Only manual assignment may reuse a local episode. It supplies no provider evidence. */
function providerEpisodes(episodes: unknown, includeLocal = false): ProviderEpisode[] {
  return (Array.isArray(episodes) ? episodes : []).flatMap(value => {
    const episode = value as Record<string, unknown> | null;
    const season = Number(episode?.season), number = Number(episode?.episode);
    return episode && (includeLocal || episode.local !== true) && Number.isInteger(season) && Number.isInteger(number)
      ? [{ season, episode: number, ...(typeof episode.runtimeMinutes === "number" ? { runtimeMinutes: episode.runtimeMinutes } : {}),
        ...(typeof episode.title === "string" ? { title: episode.title } : {}) }] : [];
  });
}

// A scan reads every file of a show. One saved episode list serves all of them for a short time.
const savedMemos = new WeakMap<ServiceContainer, Map<string, { at: number; result: Promise<ProviderEpisode[]> }>>();
/** A manual retry must see corrections and new metadata since the previous scan. */
export function resetIdentificationMemos(container: ServiceContainer): void {
  for (const memo of [searchMemos, detailMemos, tieMemos, tagMemos, savedMemos]) memo.delete(container);
}

const SAVED_MS = 30_000;
function savedEpisodes(container: ServiceContainer, seriesId: string): Promise<ProviderEpisode[]> {
  let memo = savedMemos.get(container);
  if (!memo) savedMemos.set(container, memo = new Map());
  const hit = memo.get(seriesId);
  if (hit && Date.now() - hit.at < SAVED_MS) return hit.result;
  // A failed read must not be cached as an empty season.
  const result = container.resolve("dev.tantalar.capability.automation.series").invoke("get-series", { seriesId })
    .then(record => {
      const episodes = (record as { episodes?: unknown }).episodes;
      const listed = providerEpisodes(episodes);
      // A local-only list must not fall through to the legacy number-only matcher.
      if (!listed.length && Array.isArray(episodes) && episodes.some(ep => ep?.local === true)) {
        throw Object.assign(new Error("This series only has local episodes. Match the file manually."), { statusCode: 409 });
      }
      return listed;
    });
  memo.set(seriesId, { at: Date.now(), result });
  if (memo.size > 200) memo.delete(memo.keys().next().value!);
  result.catch(() => { if (memo.get(seriesId)?.result === result) memo.delete(seriesId); });
  return result;
}

/** A range marks all of its episodes in one plugin call, so a failure marks none of them. */
function acquiredPayload(seriesId: string, episodeKey: string): Record<string, unknown> {
  const keys = episodeKeysOf(episodeKey);
  return keys.length > 1 ? { seriesId, episodeKeys: keys } : { seriesId, episodeKey };
}

/** Scan warnings separate refused matches, such as missing episodes, from metadata provider failures. */
export function catalogIdentificationWarning(error: unknown): string {
  const status = (error as { statusCode?: number }).statusCode;
  return status === 400 || status === 409
    ? `catalog identification refused: ${(error as Error).message}; file remains playable`
    : "catalog metadata matching unavailable; file remains playable";
}

const seriesLabel = (record: Record<string, unknown>) => `${String(record.name ?? record.seriesId)}${typeof record.year === "number" ? ` (${record.year})` : ""}`;

/**
 * The one saved episode, of this series or of a managed series with the same
 * name, whose title is exactly the title in the file name, e.g. "Gigg" in
 * "Reno 911! - S07E19 - Gigg - WEBDL-1080p.mkv". The title must be the whole
 * text between the episode marker and the next " - ". Null when the file names
 * no such title, the title is generic, or two episodes have it.
 */
async function namesakeEpisode(provider: { invoke(operation: string, payload: Record<string, unknown>): Promise<unknown> },
  record: Record<string, unknown>, seriesId: string, refused: string, path: string) {
  const file = episodeFile(path);
  if (!file || file.range) return null;
  const name = basename(path, extname(path));
  const title = normalized(name.slice(file.marker.end).replace(/^[\s._-]+/, "").split(/\s+-\s+/)[0]);
  if (!title || /^\d+$/.test(title) || GENERIC_TITLE.test(title) || nameForms(record.name).has(title)) return null;
  const listed = ((await provider.invoke("list-series", {})) as { series?: Array<Record<string, unknown>> }).series ?? [];
  const namesakes = await Promise.all(listed.filter(item => item.seriesId !== seriesId && relatedNames(record.name, item.name))
    .map(item => provider.invoke("get-series", { seriesId: item.seriesId }) as Promise<Record<string, unknown>>));
  const found = [{ ...record, seriesId }, ...namesakes].flatMap(series => providerEpisodes(series.episodes)
    .filter(episode => normalized(episode.title) === title)
    .map(episode => ({ series, title: episode.title!, episodeKey: formatEpisodeKey(episode.season, episode.episode) }))
    .filter(episode => episode.series.seriesId !== seriesId || episode.episodeKey !== refused));
  return found.length === 1 ? found[0]! : null;
}

/** A refused episode keeps the file's previous match. The message names the episode that the file title has, if exactly one has it. */
async function unknownEpisode(provider: { invoke(operation: string, payload: Record<string, unknown>): Promise<unknown> },
  record: Record<string, unknown>, seriesId: string, refused: string, path: string): Promise<never> {
  const suggestion = await namesakeEpisode(provider, record, seriesId, refused, path).catch(() => null);
  throw Object.assign(new Error(`${seriesLabel(record)} has no episode ${refused} in the saved list. `
    + (suggestion
      ? `${seriesLabel(suggestion.series)} has "${suggestion.title}" as ${suggestion.episodeKey}. Enter that episode and select the series.`
      : "Select the correct series and episode, or refresh the series metadata.")), { statusCode: 409 });
}

/**
 * A key that a manual match can add as a local episode: one canonical episode,
 * such as S00E08 or S09E01, inside the limits of the series plugin.
 */
export function localEpisodeKey(episodeKey: string): boolean {
  const span = parseEpisodeKey(episodeKey);
  return !!span && span.first === span.last && span.season <= 200 && span.first <= 9999
    && formatEpisodeKey(span.season, span.first) === episodeKey;
}

const RELEASE_TAG = /\b\d{3,4}p\b|\b\d+p\b|bluray|blu-ray|web-?dl|webrip|hdtv|dvdrip|remux|\bx26[45]\b|\bhevc\b|\bh\.?26[45]\b/i;

/**
 * The episode title of a file name such as "Dexter - S09E01 - Cold Snap - WEBDL-1080p.mkv".
 * The title is the whole text between " - " after the marker and the next " - ".
 * Undefined when that text is absent, an episode marker, a number, a generic
 * name, the series name, or a release tag.
 */
export function localEpisodeTitle(path: string, seriesName: unknown): string | undefined {
  const file = episodeFile(path);
  if (!file || file.range) return undefined;
  const name = basename(path, extname(path));
  const after = /^\s+-\s+(.*)$/.exec(name.slice(file.marker.end));
  const title = after?.[1]!.split(/\s+-\s+/)[0]!.trim().slice(0, 300);
  if (!title) return undefined;
  const plain = normalized(title);
  if (!plain || /^\d+$/.test(plain) || GENERIC_TITLE.test(plain) || /^s\d+e\d+/.test(plain)
    || RELEASE_TAG.test(title) || nameForms(seriesName).has(plain)) return undefined;
  return title;
}

/**
 * The destination library of a title or version. A library that was removed is no
 * destination: a library that is added again has a new ID.
 */
export async function presentDestination(db: Kysely<Db>, destinationLibraryId: unknown): Promise<string | undefined> {
  if (typeof destinationLibraryId !== "string" || !destinationLibraryId) return undefined;
  return (await db.selectFrom("libraries").select("id").where("id", "=", destinationLibraryId).executeTakeFirst())?.id;
}

/** A title whose destination library was removed gets the library of its matched file, so new downloads have a destination again. */
export async function replaceRemovedDestination(db: Kysely<Db>, container: ServiceContainer, kind: "movie" | "series", id: string,
  destinationLibraryId: unknown, libraryId: string): Promise<boolean> {
  if (typeof destinationLibraryId !== "string" || !destinationLibraryId || await presentDestination(db, destinationLibraryId)) return false;
  await container.resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`)
    .invoke(kind === "movie" ? "update-movie" : "update-series", { ...(kind === "movie" ? { movieId: id } : { seriesId: id }), destinationLibraryId: libraryId });
  return true;
}

/** The installed file and the unmatched file of a manual Default movie match. A confirmation repeats these exact values. */
export interface MovieCopy { installedFileId: string; installedPath: string; sourcePath: string }

function failCopy(message: string, copy: MovieCopy): never {
  throw Object.assign(new Error(message), { statusCode: 409, code: "movie_copy_conflict", copy });
}

/** Both manual identification and library scans use the same assignment checks. */
export async function assignCatalogFile(db: Kysely<Db>, container: ServiceContainer, kind: "movie" | "series", id: string,
  fileId: string, episodeKey?: string, versionId = "default", versions = new VersionProfiles(db), confirmMove = false,
  move?: { maintenance?: FileMaintenance; previewOnly?: boolean; expectedPath?: string; expectedItemKey?: string; manualCopy?: { confirm?: MovieCopy };
    /** Only an administrator's manual series match sets this. A valid key that the provider does not list becomes a local episode. */
    allowLocalEpisodes?: boolean }) {
  const fail = (message: string, statusCode = 409): never => { throw Object.assign(new Error(message), { statusCode }); };
  const provider = container.resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`);
  const record = await provider.invoke(kind === "movie" ? "get-movie" : "get-series", kind === "movie" ? { movieId: id } : { seriesId: id }) as Record<string, unknown>;
  if (kind === "series" && versionId !== "default") fail("Series support only the default version.", 400);
  if (kind === "series" && !episodeKey) fail("Choose the episode this file satisfies.", 400);
  if (kind === "movie" && !wantedVersionProfileIds(record).includes(versionId)) fail("This version is not wanted by the movie.", 400);
  const profile = kind === "movie" ? await versions.get(versionId) : null;
  const file = await db.selectFrom("media_catalog").selectAll().where("fileId", "=", fileId).executeTakeFirst();
  if (!file) return fail("Catalog file not found.", 404);
  let localEpisode: { episodeKey: string; title?: string } | undefined;
  if (kind === "series") {
    const saved = new Set(providerEpisodes(record.episodes, true).map(episode => formatEpisodeKey(episode.season, episode.episode)));
    const keys = episodeKeysOf(episodeKey!);
    const refused = keys.length > 1 ? keys.find(key => !saved.has(key)) : saved.has(episodeKey!) ? undefined : episodeKey;
    if (refused && move?.allowLocalEpisodes === true && keys.length === 1 && localEpisodeKey(refused)) {
      const title = localEpisodeTitle(file.path, record.name);
      localEpisode = { episodeKey: refused, ...(title ? { title } : {}) };
    } else if (refused) await unknownEpisode(provider, record, id, refused, file.path);
  }
  // A library scan names the key it read, so it never replaces a match saved while it waited for the provider.
  if (move?.expectedItemKey !== undefined && file.itemKey !== move.expectedItemKey) fail("The file was matched while the scan ran. Its assignment was kept.");
  const destination = await presentDestination(db, profile?.destinationLibraryId ?? record.destinationLibraryId);
  if (destination && destination !== file.libraryId) {
    // A film that moved to another library: it had a file, and its own library has no file of it now.
    const own = kind === "movie" && versionId === "default" && record.hadFile === true ? await db.selectFrom("media_catalog").select("fileId")
      .where("itemKey", "=", id).where("versionId", "=", versionId).where("libraryId", "=", destination).executeTakeFirst() : { fileId };
    if (own) fail("The file is outside this version's destination library.");
  }
  const itemKey = kind === "series" ? `${id}:${episodeKey}` : id;
  const identifiedMovie = kind === "movie" && !file.itemKey.startsWith("existing:");
  const moving = identifiedMovie && file.versionId !== versionId;
  const correctingDefault = file.versionId === "default" && versionId === "default";
  if ((identifiedMovie && file.itemKey !== itemKey && !correctingDefault)
    || (moving && file.versionId !== "default")) {
    fail("The file already belongs to another title or version. Its assignment was kept.");
  }
  // Repair retries of older partial moves, whose catalog row already names the target.
  const repairing = identifiedMovie && file.itemKey === itemKey && versionId !== "default"
    && file.versionId === versionId && record.acquiredGuid === `file:${fileId}`;
  const versionMove = moving || repairing;
  const installedRows = await db.selectFrom("media_catalog").select(["fileId", "path", "libraryId"]).where("itemKey", "=", itemKey)
    .where("versionId", "=", versionId).where("fileId", "!=", fileId).orderBy("fileId").execute();
  // The acquired file is the installed file. Other rows are earlier additional copies.
  const installed = installedRows.find(row => `file:${row.fileId}` === record.acquiredGuid) ?? installedRows[0];
  // Only a manual match of an unmatched Default file in the installed file's library can add a copy.
  const additionalCopy = move?.manualCopy !== undefined && kind === "movie" && versionId === "default"
    && file.itemKey.startsWith("existing:") && file.versionId === "default" && installed?.libraryId === file.libraryId;
  if (kind === "movie" && installed && !additionalCopy) fail("This version already has a file. Its file was kept.");
  if (additionalCopy) {
    const copy: MovieCopy = { installedFileId: installed!.fileId, installedPath: installed!.path, sourcePath: file.path };
    const confirm = move!.manualCopy!.confirm;
    if (!confirm) failCopy("This version already has a file. Its file was kept. Confirm to keep this file as another copy.", copy);
    if (confirm!.installedFileId !== copy.installedFileId || confirm!.installedPath !== copy.installedPath || confirm!.sourcePath !== copy.sourcePath) {
      failCopy("The installed file or this file changed. Review the copy again.", copy);
    }
  } else if (move?.manualCopy?.confirm) {
    fail("The installed file or this file changed. Review the match again.");
  }
  if (versionMove) {
    const job = await db.selectFrom("download_jobs").select("jobId").where("itemKey", "=", itemKey)
      .where("versionId", "=", versionId).where("removed", "=", 0).executeTakeFirst();
    if (job) fail("A download for this version is active. Finish or remove it before moving the file.");
  }
  if (versionMove && !container.hasProviders("dev.tantalar.capability.importer")) {
    fail("The library importer is unavailable. Restore it before moving the file.", 503);
  }
  const importer = versionMove ? container.resolve("dev.tantalar.capability.importer") : undefined;
  const libraryImporter = importer?.pluginId === "dev.tantalar.plugin.library" ? importer : undefined;
  if (move?.previewOnly && !versionMove) fail("This file does not need a version move.", 400);
  if (versionMove && !move?.maintenance) fail("Tantalar cannot move files now. Turn on the Library plugin in Plugins, then try again.", 503);
  const rename = versionMove ? await move!.maintenance!.prepareVersionMove(file, versionId) : undefined;
  if (move?.expectedPath && rename?.destination !== move.expectedPath) fail("The target file name changed. Preview the move again.");
  if (move?.previewOnly && rename) return { matched: false as const, itemKey, versionId, rename: { source: rename.source, destination: rename.destination } };
  if (versionMove && !confirmMove) fail("Moving this file from Default to another version needs confirmation.");
  // A confirmation must name the reviewed destination, so an unreviewed rename cannot run.
  if (versionMove && !move?.expectedPath) fail("Preview the move and confirm the reviewed file name.");
  if (!profile?.destinationLibraryId) await replaceRemovedDestination(db, container, kind, id, record.destinationLibraryId, file.libraryId);
  // Claim the row before plugin IPC. The caller holds the library lock during moves.
  const updatedAt = new Date().toISOString();
  const updated = await db.updateTable("media_catalog").set({ itemKey, versionId, updatedAt })
    .where("fileId", "=", fileId).where("itemKey", "=", file.itemKey).where("versionId", "=", file.versionId).executeTakeFirst();
  if (updated.numUpdatedRows !== 1n) fail("The catalog assignment changed. Reload the file before matching it.");
  let ledgerAttempted = false, acquiredAttempted = false, renameAttempted = false, upgrade = false;
  let writtenDefaultGuid: string | null = null;
  try {
    if (libraryImporter) {
      ledgerAttempted = true;
      const result = await libraryImporter.invoke("set-file-version", { path: file.path, versionId }) as { busy?: boolean };
      if (result.busy) { ledgerAttempted = false; fail("An import is running. Try again when it finishes."); }
    }
    if (rename) {
      renameAttempted = true;
      await move!.maintenance!.renameFile(file.libraryId, rename, true);
    }
    const remainingDefault = versionMove ? await db.selectFrom("media_catalog").select("fileId")
      .where("itemKey", "=", itemKey).where("versionId", "=", "default").executeTakeFirst() : undefined;
    writtenDefaultGuid = remainingDefault ? `file:${remainingDefault.fileId}` : null;
    acquiredAttempted = true;
    // An additional copy keeps the acquisition of the installed file.
    const acquired = additionalCopy ? undefined : await provider.invoke(versionMove ? "move-acquired" : "mark-acquired", kind === "movie"
      ? { movieId: id, versionId, guid: `file:${fileId}`,
        ...(versionMove ? { remainingDefaultGuid: writtenDefaultGuid, expectedDefaultGuid: record.acquiredGuid ?? null } : {}) }
      : { ...acquiredPayload(id, episodeKey!), ...(localEpisode ? { localEpisodes: [localEpisode] } : {}) }) as { upgrade?: boolean };
    upgrade = acquired?.upgrade === true;
  } catch (error) {
    if (!versionMove && kind === "series") {
      // The series did not record the episode. The row gets its previous match back, unless it changed meanwhile.
      const reverted = await db.updateTable("media_catalog").set({ itemKey: file.itemKey, versionId: file.versionId, updatedAt: file.updatedAt })
        .where("fileId", "=", fileId).where("itemKey", "=", itemKey).where("versionId", "=", versionId)
        .where("updatedAt", "=", updatedAt).where("path", "=", file.path).executeTakeFirst();
      if (reverted.numUpdatedRows !== 1n) fail("The catalog assignment changed. Reload the file before matching it.");
      // The saved episode list changed after the read above.
      const refused = /^unknown episode (S\d+E\d+)$/.exec((error as Error).message)?.[1];
      if (refused) await unknownEpisode(provider, record, id, refused, file.path);
    }
    if (!versionMove) throw error;
    const failures: unknown[] = [];
    if (renameAttempted && rename) {
      try { await move!.maintenance!.undoRename(file.libraryId, rename); }
      catch { fail(`The file move failed and could not be fully restored. Retry the move to finish recovery. Recovery paths: ${rename.source} and ${rename.destination}.`, 503); }
    }
    // Compensate even when an IPC response failed after its plugin committed.
    if (acquiredAttempted) {
      try {
        const acquisitions = record.versionAcquisitions as Record<string, { acquiredGuid?: string | null }> | undefined;
        await provider.invoke("restore-acquisitions", { movieId: id, versionId,
          defaultGuid: record.acquiredGuid ?? null, targetGuid: acquisitions?.[versionId]?.acquiredGuid ?? null,
          expectedDefaultGuid: writtenDefaultGuid, expectedTargetGuid: `file:${fileId}` });
      } catch (rollbackError) { failures.push(rollbackError); }
    }
    if (ledgerAttempted) {
      try {
        const result = await libraryImporter!.invoke("set-file-version", { path: file.path, versionId: file.versionId, recovery: true, waitMs: 2000 }) as { busy?: boolean };
        if (result.busy) throw new Error("An import blocked ledger recovery.");
      }
      catch (rollbackError) { failures.push(rollbackError); }
    }
    const reverted = await db.updateTable("media_catalog").set({ itemKey: file.itemKey, versionId: file.versionId, updatedAt: file.updatedAt })
      .where("fileId", "=", fileId).where("itemKey", "=", itemKey).where("versionId", "=", versionId)
      .where("path", "=", file.path).executeTakeFirst();
    if (reverted.numUpdatedRows !== 1n || failures.length) {
      fail(`The file move failed and could not be fully restored. Retry the move to finish recovery. Recovery paths: ${file.path} and ${rename?.destination ?? file.path}.`, 503);
    }
    throw error;
  }
  const warnings: string[] = [];
  if (!versionMove && file.itemKey !== itemKey) {
    await releaseMissingTitles(db, container, [file])
      .catch(() => { warnings.push("The match was saved, but the title that lost this file could not be marked as missing."); });
  }
  // State is committed now. A lost event response must not roll back a completed move.
  if (versionMove) {
    try { await provider.invoke("publish-acquired", { movieId: id, versionId, guid: `file:${fileId}`, upgrade }); }
    catch { warnings.push("The move was saved, but its acquisition event could not be published."); }
  }
  return { matched: true as const, itemKey, versionId, warnings, ...(additionalCopy ? { additionalCopy: true as const } : {}),
    ...(localEpisode ? { localEpisode: true as const } : {}),
    ...(versionMove ? { previousVersionId: "default", rename: { source: file.path, destination: rename!.destination } } : {}) };
}

export type SeriesFileAssignment =
  | { status: "matched"; unrecorded?: string; local?: true }
  | { status: "skipped" | "failed"; reason: string };

/**
 * Match many files to single episodes of one series, with the checks of
 * `assignCatalogFile` for the default version. The caller holds the library
 * lock and the version-profile lock. Each row keeps its own compare-and-set.
 * The series records all new episodes in one plugin call, so its state is
 * written once and not once for each file. The function throws only before
 * it changes a row.
 *
 * A file with `local` names an episode that the series does not list. The
 * series adds it as a local episode in the same call. When the series cannot
 * add it, the file gets its previous match back and the result is "failed",
 * so no file stays matched to an episode that the series does not have.
 */
export async function assignSeriesFiles(db: Kysely<Db>, container: ServiceContainer, seriesId: string,
  destinationLibraryId: string | undefined,
  files: ReadonlyArray<{ fileId: string; expectedItemKey: string; episodeKey: string; local?: { title?: string } }>) {
  const results = new Map<string, SeriesFileAssignment>();
  if (!files.length) return results;
  const provider = container.resolve("dev.tantalar.capability.automation.series");
  const rows = new Map((await db.selectFrom("media_catalog").select(["fileId", "itemKey", "versionId", "libraryId", "updatedAt", "path"])
    .where("fileId", "in", files.map(file => file.fileId)).execute()).map(row => [row.fileId, row]));
  const saved: typeof files[number][] = [];
  const destination = await presentDestination(db, destinationLibraryId);
  const updatedAt = new Date().toISOString();
  for (const file of files) {
    const row = rows.get(file.fileId);
    // A scan or another correction can change a file after the review.
    if (!row || row.itemKey !== file.expectedItemKey) { results.set(file.fileId, { status: "skipped", reason: "The file changed after the review." }); continue; }
    if (destination && destination !== row.libraryId) {
      results.set(file.fileId, { status: "failed", reason: "The file is outside this version's destination library." });
      continue;
    }
    try {
      const updated = await db.updateTable("media_catalog").set({ itemKey: `${seriesId}:${file.episodeKey}`, versionId: "default", updatedAt })
        .where("fileId", "=", file.fileId).where("itemKey", "=", row.itemKey).where("versionId", "=", row.versionId).executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) {
        results.set(file.fileId, { status: "failed", reason: "The catalog assignment changed. Reload the file before matching it." });
        continue;
      }
    } catch {
      results.set(file.fileId, { status: "failed", reason: "The file state could not be read. Check its match in Control." });
      continue;
    }
    results.set(file.fileId, { status: "matched" });
    saved.push(file);
  }
  // The caller sends the files of one library.
  if (saved.length) {
    // The matches are saved. A title without a new destination only needs one before its next download.
    await replaceRemovedDestination(db, container, "series", seriesId, destinationLibraryId, rows.get(saved[0]!.fileId)!.libraryId).catch(() => false);
  }
  // The catalog rows change before the series records the episodes.
  // A saved match stays matched when the series cannot record its episode.
  const reasonOf = (error: unknown) => (error as { statusCode?: number }).statusCode ? (error as Error).message : "The file could not be matched.";
  let keys = [...new Set(saved.map(file => file.episodeKey))];
  const localTitles = new Map<string, string | undefined>();
  for (const file of saved) if (file.local && !localTitles.get(file.episodeKey)) localTitles.set(file.episodeKey, file.local.title);
  // A local episode that the series did not add is not claimed: its files get their previous match back.
  const restore = async (file: typeof saved[number], reason: string) => {
    const row = rows.get(file.fileId)!;
    try {
      const reverted = await db.updateTable("media_catalog").set({ itemKey: row.itemKey, versionId: row.versionId, updatedAt: row.updatedAt })
        .where("fileId", "=", file.fileId).where("itemKey", "=", `${seriesId}:${file.episodeKey}`).where("versionId", "=", "default")
        .where("updatedAt", "=", updatedAt).executeTakeFirst();
      results.set(file.fileId, { status: "failed", reason: reverted.numUpdatedRows === 1n ? reason
        : "The catalog assignment changed. Reload the file before matching it." });
    } catch {
      results.set(file.fileId, { status: "failed", reason: "The file state could not be read. Check its match in Control." });
    }
  };
  const unrecorded = async (refused: readonly string[], reason: string) => {
    for (const file of saved) {
      if (!refused.includes(file.episodeKey)) continue;
      if (localTitles.has(file.episodeKey)) await restore(file, `The series could not add ${file.episodeKey} as a local episode. ${reason}`);
      else results.set(file.fileId, { status: "matched", unrecorded: reason });
    }
  };
  while (keys.length) {
    const local = keys.filter(key => localTitles.has(key)).map(key => {
      const title = localTitles.get(key);
      return { episodeKey: key, ...(title ? { title } : {}) };
    });
    try {
      await provider.invoke("mark-acquired", { seriesId, episodeKeys: keys, ...(local.length ? { localEpisodes: local } : {}) });
      for (const file of saved) if (localTitles.has(file.episodeKey) && keys.includes(file.episodeKey)) results.set(file.fileId, { status: "matched", local: true });
      break;
    } catch (error) {
      // The batch records all episodes or none. Only a refused episode is left out of a new try.
      // A fault, such as a timeout, is not replayed: the series did not record any of the episodes.
      const refused = /^unknown episode (S\d+E\d+)$/.exec((error as Error).message)?.[1];
      if (!refused || !keys.includes(refused)) { await unrecorded(keys, reasonOf(error)); break; }
      await unrecorded([refused], `${refused} is not in the saved metadata of the series.`);
      keys = keys.filter(key => key !== refused);
    }
  }
  // The matches are saved. A title that lost its files only stays available when this fails.
  await releaseMissingTitles(db, container, saved.filter(file => results.get(file.fileId)?.status === "matched")
    .map(file => rows.get(file.fileId)!)).catch(() => undefined);
  return results;
}
