import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { chooseSeries, identifyCatalogFile } from "../apps/server/src/catalog-identification.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { LibraryService } from "../apps/server/src/library.js";
import { showHits } from "../plugins/metadata-tmdb-tvdb/src/tmdb.js";

type Candidate = { kind: "series" | "movie"; name: string; externalId: string; provider: string; year?: number | null; originCountry?: string[] };
type Episode = { season: number; episode: number; title: string };

const show = (externalId: string, name: string, year: number, extra: Partial<Candidate> = {}): Candidate =>
  ({ kind: "series", name, externalId, provider: "tmdb", year, ...extra });
const film = (externalId: string, name: string, year: number): Candidate => ({ kind: "movie", name, externalId, provider: "tmdb", year });
const numbered = (season: number, count: number, title = (episode: number) => `Episode ${episode}`): Episode[] =>
  Array.from({ length: count }, (_, index) => ({ season, episode: index + 1, title: title(index + 1) }));

/** A metadata provider and series and movie managers that record every call. */
function world(options: {
  search: Record<string, Candidate[]>;
  episodes?: Record<string, Episode[]>;
  runtimes?: Record<string, number | null>;
  managed?: Array<Record<string, unknown>>;
  /** Saved episodes of managed series, by series ID. */
  saved?: Record<string, Episode[]>;
  markFails?: string;
  unavailable?: string;
}) {
  const container = new ServiceContainer();
  const searches: string[] = [];
  const details: string[] = [];
  const manager: Array<{ operation: string; payload: Record<string, unknown> }> = [];
  const all = Object.values(options.search).flat();
  container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async (operation, payload) => {
    if (operation === "search") {
      searches.push(String(payload.query));
      return { candidates: options.search[String(payload.query)] ?? [] };
    }
    details.push(String(payload.externalId));
    const candidate = all.find(item => item.externalId === payload.externalId)!;
    if (candidate.externalId === options.unavailable) return { found: false };
    const runtime = options.runtimes?.[candidate.externalId];
    return {
      found: true,
      metadata: { ...candidate, ...(runtime !== undefined ? { runtimeMinutes: runtime } : {}) },
      episodes: candidate.kind === "series" ? options.episodes?.[candidate.externalId] ?? [] : [],
    };
  } });
  const handler = async (operation: string, payload: Record<string, unknown>) => {
    manager.push({ operation, payload });
    if (operation === "list-series") return { series: options.managed ?? [] };
    if (operation === "list-movies") return { movies: options.managed ?? [] };
    if (operation === "add-series") return { seriesId: `series-${String(payload.externalId)}` };
    if (operation === "add-movie") return { movieId: `movie-${String(payload.externalId)}` };
    if (operation === "get-movie") return { movieId: payload.movieId };
    if (operation === "get-series" && options.saved) return { seriesId: payload.seriesId, episodes: options.saved[String(payload.seriesId)] ?? [] };
    if (operation === "mark-acquired" && options.markFails) throw new Error(options.markFails);
    return { marked: true };
  };
  container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: handler });
  container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: handler });
  return { container, searches, details, marked: () => manager.filter(call => call.operation === "mark-acquired").map(call => call.payload) };
}

describe("series names from file names", () => {
  it("uses a bracketed year for the series and searches without it", async () => {
    const { container, searches } = world({ search: { Benidorm: [show("b7", "Benidorm", 2007), show("b20", "Benidorm", 2020)] }, episodes: { b7: numbered(9, 7) } });
    expect(await identifyCatalogFile(container, "/tv/Benidorm (2007) - S09E07 - Episode 7 WEBRip-1080p.mkv", "tv", "series")).toBe("series-b7:S09E07");
    expect(searches).toEqual(["Benidorm"]);
  });

  it("uses a country tag with the provider's origin country", async () => {
    const { container } = world({ search: { "The Office": [
      show("uk", "The Office", 2001, { originCountry: ["GB"] }),
      show("us", "The Office", 2005, { originCountry: ["US"] }),
      show("unknown", "The Office", 2019),
    ] }, episodes: { us: numbered(9, 16) } });
    expect(await identifyCatalogFile(container, "/tv/The Office (US) - S09E16 - Moving On - WEBDL-1080p.mkv", "tv", "series")).toBe("series-us:S09E16");
  });

  it("matches a show with & in its name when the files write it as and", async () => {
    const mike = show("mike", "Mike & Molly", 2010), episodes = { mike: numbered(1, 3), other: numbered(1, 3) };
    const spelled = (candidates: Candidate[]) => world({ search: { "Mike and Molly": candidates, "Mike & Molly": candidates, "Mike Molly": candidates }, episodes }).container;
    const file = (name: string) => `/tv/${name}/Season 1/${name.replaceAll(" ", ".")}.S01E02.1080p.WEB-DL.mkv`;
    expect(await identifyCatalogFile(spelled([mike]), file("Mike and Molly"), "tv", "series")).toBe("series-mike:S01E02");
    expect(await identifyCatalogFile(spelled([mike]), file("Mike & Molly"), "tv", "series")).toBe("series-mike:S01E02");
    // Files that leave out the sign matched before.
    expect(await identifyCatalogFile(spelled([mike]), file("Mike Molly"), "tv", "series")).toBe("series-mike:S01E02");
    // The exact name wins, "and" is not optional, and another name stays unmatched.
    expect(await identifyCatalogFile(spelled([mike, show("other", "Mike and Molly", 1990)]), file("Mike and Molly"), "tv", "series")).toBe("series-other:S01E02");
    expect(await identifyCatalogFile(spelled([show("other", "Mike and Molly", 1990)]), file("Mike Molly"), "tv", "series")).toBeNull();
    expect(await identifyCatalogFile(spelled([show("other", "Mike & Holly", 1990)]), file("Mike and Molly"), "tv", "series")).toBeNull();
  });

  it("removes a season tag after the show title", async () => {
    const { container, searches } = world({ search: { "The Big Bang Theory": [show("tbbt", "The Big Bang Theory", 2007)] }, episodes: { tbbt: numbered(2, 1) } });
    expect(await identifyCatalogFile(container, "/tv/The Big Bang Theory S02 - S02E01 - The Big Bang Theory The Bad Fish Paradigm AMZN WEB DDP5 1.mkv", "tv", "series"))
      .toBe("series-tbbt:S02E01");
    expect(searches).toEqual(["The Big Bang Theory"]);
  });

  it("leaves the trailer of an episode unmatched, but not an episode or a special with that name", async () => {
    const { container } = world({ search: { Lanterns: [show("l", "Lanterns", 2020)] }, episodes: { l: [...numbered(1, 3), ...numbered(0, 3)] } });
    const identify = (name: string, durationMs?: number) => identifyCatalogFile(container, `/tv/Lanterns/${name}.mkv`, "tv", "series",
      { root: "/tv", durationMs } as Parameters<typeof identifyCatalogFile>[4]);
    await expect(identify("Lanterns S01E03-trailer", 90_000)).rejects.toThrow("trailer or another extra of an episode");
    await expect(identify("Lanterns - S01E03 - Trailer")).rejects.toThrow("trailer or another extra of an episode");
    await expect(identify("Lanterns - S01E03 - Trailer", 22 * 60_000)).rejects.not.toThrow("trailer or another extra");
    await expect(identify("Lanterns - S00E03 - Trailer", 90_000)).rejects.not.toThrow("trailer or another extra");
  });

  // Multi-episode files are resolved in tests/episode-resolution.test.ts. Without a candidate they stay unmatched.
  it("leaves multi-episode files unmatched when the show has no candidate", async () => {
    const { container, searches } = world({ search: {} });
    for (const marker of ["S01E01-E02", "S01E01-02", "S01E01.S01E02", "S01E01-S01E02", "S01E01+E02", "S01E01 E02", "S01E01 - E02", "S01E01 & E02", "S01E01E02"]) {
      expect(await identifyCatalogFile(container, `/tv/Lanterns - ${marker} - Two.mkv`, "tv", "series")).toBeNull();
    }
    // One shared search for the show, as for single-episode files.
    expect(searches).toEqual(["Lanterns"]);
  });
});

describe("catalog evidence", () => {
  let directory: string;
  let db: Kysely<Db>;
  let catalog: MediaCatalogRepository;
  let libraryId: string;
  const root = "/srv/tv";

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "tantalar-identify-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(directory, "test.db") });
    await migrate(db);
    catalog = new MediaCatalogRepository(db);
    libraryId = (await new LibraryRepository(db).create({ name: "TV", rootPath: root, kind: "series" })).id;
  });
  afterAll(async () => { await db.destroy(); await rm(directory, { recursive: true, force: true }); });
  beforeEach(async () => { await db.deleteFrom("media_catalog").execute(); });

  const file = async (path: string, itemKey?: string) =>
    (await catalog.put({ fileId: `existing:${path}`, libraryId, itemKey: itemKey ?? `existing:${path}`, path, quality: "unknown", method: "existing", sourceHash: path })).record;
  const assignment = async (path: string, extra: { scanFiles?: string[]; durationMs?: number } = {}) => {
    const record = (await catalog.get(`existing:${path}`)) ?? await file(path);
    return { db, fileId: record.fileId, versionId: record.versionId, itemKey: record.itemKey, root, ...extra };
  };

  it("gives each scanned file the scan's full file list, also on a first scan", async () => {
    const top = await realpath(directory);
    const folder = join(top, "media", "Show", "Season 01");
    await mkdir(folder, { recursive: true });
    const paths = [join(folder, "Show - S01E01.mkv"), join(folder, "Show - S01E02.mkv")];
    for (const path of paths) await writeFile(path, "");
    const seen: Array<{ path: string; scanFiles?: readonly string[] }> = [];
    const service = new LibraryService({ bus: new EventBus(db), libraries: new LibraryRepository(db), mediaCatalog: catalog,
      onCatalogUpsert: async (record, _library, scanning, scanFiles) => { if (scanning) seen.push({ path: record.path, scanFiles }); } });
    const library = await service.create({ name: "Scan list", rootPath: join(top, "media"), kind: "series" });
    await service.rescan(library.id);
    expect(seen.map(entry => entry.path).sort()).toEqual(paths);
    expect(seen.every(entry => [...entry.scanFiles!].sort().join() === paths.join())).toBe(true);
  });

  describe("show folders", () => {
    it("takes the year from the show folder and skips a folder whose year conflicts", async () => {
      const path = `${root}/Arrow (2012)/Season 01/Arrow - S01E14 - The Odyssey Bluray-1080p.mp4`;
      const { container } = world({ search: { Arrow: [show("a12", "Arrow", 2012), show("a01", "Arrow", 2001)] }, episodes: { a12: numbered(1, 23) } });
      expect(await identifyCatalogFile(container, path, libraryId, "series", await assignment(path))).toBe("series-a12:S01E14");
      expect((await catalog.get(`existing:${path}`))?.itemKey).toBe("series-a12:S01E14");

      const conflict = `${root}/Benidorm (2008)/Season 09/Benidorm (2007) - S09E07.mkv`;
      const refused = world({ search: { Benidorm: [show("b7", "Benidorm", 2007)] } });
      expect(await identifyCatalogFile(refused.container, conflict, libraryId, "series", await assignment(conflict))).toBeNull();
      expect(refused.searches).toEqual([]);
    });

    it("does not substitute a dated parent show for a spin-off", async () => {
      const path = `${root}/NCIS (2003)/Season 05/NCIS LA - S05E01 - Title.mkv`;
      const ncis = world({ search: { NCIS: [show("n", "NCIS", 2003)] }, episodes: { n: numbered(5, 1) } });
      expect(await identifyCatalogFile(ncis.container, path, libraryId, "series", await assignment(path))).toBeNull();
      expect(ncis.searches).toEqual(["NCIS LA"]);

      const other = `${root}/Comedy (2010)/Foo - S01E01.mkv`;
      const unrelated = world({ search: { Comedy: [show("c", "Comedy", 2010)] }, episodes: { c: numbered(1, 1) } });
      expect(await identifyCatalogFile(unrelated.container, other, libraryId, "series", await assignment(other))).toBeNull();
      expect(unrelated.searches).toEqual(["Foo"]);
    });
  });

  describe("same-title series", () => {
    const pad = (value: number) => String(value).padStart(2, "0");
    const modern = (season: number, episode: number) => `${root}/Modern Family/Season ${pad(season)}/Modern Family - S${pad(season)}E${pad(episode)} - Episode WEBDL-1080p.mkv`;
    const families = { "Modern Family": [show("mf09", "Modern Family", 2009), show("mf19", "Modern Family", 2019), show("mf21", "Modern Family", 2021)] };
    const mfEpisodes = { mf09: [...numbered(1, 24), ...numbered(2, 24), ...numbered(4, 24)], mf19: numbered(1, 10), mf21: numbered(1, 30) };

    it("uses distinctive titles across seasons from the scan list on a first scan", async () => {
      const paths = [modern(1, 1).replace("Episode", "Bicycle Ride"), modern(2, 5).replace("Episode", "At the Arcade"), modern(4, 21)];
      const { container, details } = world({ search: families, episodes: { ...mfEpisodes, mf09: [
        ...numbered(1, 1, () => "Bicycle Ride"), ...numbered(2, 5, () => "At the Arcade"), ...numbered(4, 21),
      ] } });
      // Only this file is catalogued yet. The scan's own list gives the other seasons.
      const target = await assignment(paths[2]!, { scanFiles: paths });
      expect(await identifyCatalogFile(container, paths[2]!, libraryId, "series", target)).toBe("series-mf09:S04E21");
      expect((await catalog.get(target.fileId))?.itemKey).toBe("series-mf09:S04E21");
      // One details request for each candidate. The add reuses the chosen one.
      expect(details.sort()).toEqual(["mf09", "mf19", "mf21"]);
    });

    it("never chooses a longer namesake from season coverage, and a special with different numbering stays alone", async () => {
      const search = { "The Bureau": [show("uk", "The Bureau", 2010), show("us", "The Bureau", 2014)] };
      const episodeTitle = (n: number) => `Border Crossing ${n}`;
      const uk = [...numbered(1, 6, episodeTitle), ...numbered(2, 6, episodeTitle)];
      const paths = uk.map(ep => `${root}/The Bureau/The Bureau - S${pad(ep.season)}E${pad(ep.episode)} - ${ep.title}.mkv`);
      paths.push(`${root}/The Bureau/The Bureau - S03E01 - Christmas Special.mkv`);
      const { container, marked } = world({ search, episodes: {
        uk: [...uk, ...numbered(0, 1, () => "Christmas Special")],
        us: [...numbered(1, 20), ...numbered(2, 20), ...numbered(3, 20)],
      } });
      const results = [];
      for (const path of paths) results.push(await identifyCatalogFile(container, path, libraryId, "series", await assignment(path, { scanFiles: paths })));
      // Twelve titles only the UK series has. The special is not in its numbering, so only that file is left.
      expect(results.slice(0, 12)).toEqual(uk.map(ep => `series-uk:S${pad(ep.season)}E${pad(ep.episode)}`));
      expect(results[12]).toBeNull();
      expect(marked().every(call => call.seriesId === "series-uk")).toBe(true);
    });

    it("does not treat unavailable provider details as evidence against a namesake", async () => {
      const paths = [modern(1, 1).replace("Episode", "First Day"), modern(1, 2).replace("Episode", "Second Day"), modern(2, 1)];
      const { container } = world({ search: families, unavailable: "mf19", episodes: { ...mfEpisodes,
        mf09: [...numbered(1, 2, n => n === 1 ? "First Day" : "Second Day"), ...numbered(2, 1)] } });
      expect(await identifyCatalogFile(container, paths[0]!, libraryId, "series", await assignment(paths[0]!, { scanFiles: paths }))).toBeNull();
    });

    it("leaves files of one season unresolved without episode title evidence", async () => {
      const paths = [modern(1, 1), modern(1, 2), modern(1, 3)];
      const { container, marked } = world({ search: families, episodes: mfEpisodes });
      const target = await assignment(paths[0]!, { scanFiles: paths });
      expect(await identifyCatalogFile(container, paths[0]!, libraryId, "series", target)).toBeNull();
      expect((await catalog.get(target.fileId))?.itemKey).toBe(target.itemKey);
      expect(marked()).toEqual([]);
    });

    it("chooses by two distinctive episode titles at the expected numbers, never by one", async () => {
      const titles = ["Pilot", "Honor Thy Father", "Lone Gunmen", "An Innocent Man"];
      const arrows = { Arrow: [show("a12", "Arrow", 2012), show("a19", "Arrow", 2019)] };
      const episodes = { a12: numbered(1, 23, episode => titles[episode - 1] ?? `Title ${episode}`), a19: numbered(1, 23) };
      const path = (episode: number, title: string) => `${root}/Arrow/Season 01/Arrow - S01E0${episode} - ${title} Bluray-1080p.mp4`;
      const two = [path(1, "Pilot"), path(2, "Honor Thy Father"), path(3, "Lone Gunmen")];
      const chosen = world({ search: arrows, episodes });
      expect(await identifyCatalogFile(chosen.container, two[0]!, libraryId, "series", await assignment(two[0]!, { scanFiles: two }))).toBe("series-a12:S01E01");

      await db.deleteFrom("media_catalog").execute();
      // "Pilot" is generic, so one distinctive title remains.
      const one = [path(1, "Pilot"), path(2, "Honor Thy Father")];
      const unresolved = world({ search: arrows, episodes });
      expect(await identifyCatalogFile(unresolved.container, one[0]!, libraryId, "series", await assignment(one[0]!, { scanFiles: one }))).toBeNull();
    });

    it("follows managed episode files of the same show folder", async () => {
      const dexter = (episode: number) => `${root}/Dexter/Season 01/Dexter - S01E0${episode} - Episode.mkv`;
      await file(dexter(1), "series-dex:S01E01");
      const { container, details } = world({
        search: { Dexter: [show("d06", "Dexter", 2006), show("d99", "Dexter", 1999)] },
        managed: [{ seriesId: "series-dex", externalId: "d06", provider: "tmdb", name: "Dexter" }],
      });
      expect(await identifyCatalogFile(container, dexter(2), libraryId, "series", await assignment(dexter(2)))).toBe("series-dex:S01E02");
      // Titles are read once for each namesake, so a sibling matched to the wrong show cannot decide alone.
      expect(details.sort()).toEqual(["d06", "d99"]);
    });
  });

  describe("series identity by unique evidence", () => {
    const pad = (value: number) => String(value).padStart(2, "0");
    const key = (season: number, episode: number) => `S${pad(season)}E${pad(episode)}`;
    const titled = (season: number, titles: string[]): Episode[] => titles.map((title, index) => ({ season, episode: index + 1, title }));
    const scan = async (container: ServiceContainer, paths: string[]) => {
      const results: Array<string | null> = [];
      for (const path of paths) results.push(await identifyCatalogFile(container, path, libraryId, "series", await assignment(path, { scanFiles: paths })));
      return results;
    };

    it("aligns a complete season when the provider combines double broadcasts", async () => {
      const paths = ["S04E01 S04E02 - The Office US Fun Run", "S04E03-04 - Dunder Mifflin Infinity",
        "S04E05 - The Chair Model", "S04E06 - Job Fair"].map(name => `${root}/The Office (2005)/Season 4/The Office - ${name}.mkv`);
      const { container } = world({ search: { "The Office": [show("us", "The Office", 2005)] },
        episodes: { us: titled(4, ["Fun Run", "Dunder Mifflin Infinity", "Chair Model", "Job Fair"]) } });
      expect(await scan(container, paths)).toEqual([1, 2, 3, 4].map(n => `series-us:S04E0${n}`));
    });

    it("does not reuse a number already assigned to a different special", async () => {
      const prior = `${root}/Space/Specials/Space - S00E01 - Different Special.mkv`;
      await file(prior, "series-space:S00E01");
      const next = `${root}/Space/Specials/Space - S00E03 - Season Preview.mkv`;
      const { container, marked } = world({ search: { Space: [show("space", "Space", 2005)] },
        episodes: { space: titled(0, ["Season Preview", "Trailer"]) } });
      expect(await scan(container, [next])).toEqual([null]);
      expect(marked()).toEqual([]);
    });

    it("requires independent episode titles for an alias that agrees with the parent folder", async () => {
      const search = { "Star Wars - Andor": [show("a", "Andor", 2022)] };
      const paths = ["Kassa", "That Would Be Me", "Reckoning"].map((title, i) =>
        `${root}/Andor/Season 1/Star Wars - Andor - S01E0${i + 1} - ${title}.mkv`);
      const episodes = { a: titled(1, ["Kassa", "That Would Be Me", "Reckoning"]) };
      expect(await scan(world({ search, episodes }).container, paths.slice(0, 1))).toEqual([null]);
      expect(await scan(world({ search, episodes }).container, paths)).toEqual(["series-a:S01E01", "series-a:S01E02", "series-a:S01E03"]);
    });

    it("compares dated namesakes when an undated listing is explicitly empty", async () => {
      const paths = ["Crisis Point", "Morning Routine"].map((title, i) => `${root}/Studio/Studio - S01E0${i + 1} - ${title}.mkv`);
      const search = { Studio: [show("one", "Studio", 2010), show("none", "Studio", 2000, { year: null })] };
      const episodes = { one: titled(1, ["Crisis Point", "Morning Routine"]), none: [] };
      expect(await scan(world({ search, episodes }).container, paths)).toEqual(["series-one:S01E01", "series-one:S01E02"]);
    });

    it("requires the same episode titles and numbers before changing a revival's season", async () => {
      const search = { Revival: [show("old", "Revival", 1999), show("new", "Revival", 2024)] };
      const names = ["Back Again", "Fire Engine", "Citizens Arrest", "Different Title"];
      const paths = names.map((title, i) => `${root}/Revival/Season 7/Revival - S07E0${i + 1} - ${title}.mkv`);
      const episodes = { old: numbered(1, 4), new: titled(1, [...names.slice(0, 3), "Farewell Party"]) };
      expect(await scan(world({ search, episodes }).container, paths.slice(0, 2))).toEqual([null, null]);
      const { container, marked } = world({ search, episodes });
      expect(await scan(container, paths)).toEqual(["series-new:S01E01", "series-new:S01E02", "series-new:S01E03", null]);
      // The next scan can reuse the folder choice. It must still check the new file's complete span.
      expect(await scan(container, [`${root}/Revival/Season 7/Revival - S07E04-E05 - Farewell Party.mkv`])).toEqual([null]);
      expect(marked()).toHaveLength(3);
    });

    it("refuses a shifted episode already covered by a range", async () => {
      await file(`${root}/Harbour/Harbour - S01E01-E02.mkv`, "series-h:S01E01-E02");
      const { container, marked } = world({ search: { Harbour: [show("h", "Harbour", 2024)] },
        episodes: { h: titled(1, ["Long Night", "Morning After", "On the Water"]) } });
      expect(await scan(container, [`${root}/Harbour/Harbour - S01E03 - Morning After.mkv`])).toEqual([null]);
      expect(marked()).toEqual([]);
    });

    it("refuses a range when a shifted file already holds its last episode", async () => {
      await file(`${root}/Harbour/Harbour - S01E03 - Morning After.mkv`, "series-h:S01E02");
      const { container, marked } = world({ search: { Harbour: [show("h", "Harbour", 2024)] },
        episodes: { h: titled(1, ["Long Night", "Morning After", "On the Water"]) } });
      expect(await scan(container, [`${root}/Harbour/Harbour - S01E01-E02.mkv`])).toEqual([null]);
      expect(marked()).toEqual([]);
    });

    it("never expands a short alias to the spin-off named by its siblings", async () => {
      const search = { CSI: [show("original", "CSI: Crime Scene Investigation", 2000), show("miami", "CSI: Miami", 2002)] };
      const path = `${root}/CSI/Season 1/CSI - S01E02 - Cool Change.mkv`;
      const siblings = ["Golden Parachute", "Wet Foot Dry Foot"].map((title, i) => `${root}/CSI/Season 1/CSI Miami - S01E0${i + 1} - ${title}.mkv`);
      const episodes = { original: titled(1, ["Pilot", "Cool Change"]), miami: titled(1, ["Golden Parachute", "Wet Foot Dry Foot"]) };
      const target = await assignment(path, { scanFiles: [...siblings, path] });
      expect(await identifyCatalogFile(world({ search, episodes }).container, path, libraryId, "series", target)).toBeNull();
      await file(siblings[0]!, "series-miami:S01E01");
      const managed = [{ seriesId: "series-miami", externalId: "miami", provider: "tmdb" }];
      expect(await identifyCatalogFile(world({ search, episodes, managed }).container, path, libraryId, "series", target)).toBeNull();
    });

    it.each(["Disc 1", "Lanterns.S01.1080p.WEB"])("checks the show parent above %s", async sub => {
      const path = `${root}/Lanterns/${sub}/Lanterns - S01E01.mkv`;
      const { container } = world({ search: { Lanterns: [show("l", "Lanterns", 2024)] }, episodes: { l: numbered(1, 4) } });
      expect(await identifyCatalogFile(container, path, libraryId, "series", await assignment(path))).toBe("series-l:S01E01");
    });

    // A remake shares a few episode titles with the original and lacks its later seasons.
    const original = [...titled(1, ["Pilot", "Purple Giraffe", "Sweet Taste of Liberty", "Return of the Shirt"]), ...titled(2, ["Where Were We", "The Scorpion and the Toad"])];
    const remake = titled(1, ["Pilot", "Purple Giraffe", "Okay Awesome", "Belly Full of Turkey"]);
    const mother = (season: number, episode: number, title: string) => `${root}/Mother/Season ${season}/Mother - ${key(season, episode)} - ${title} - WEBDL-1080p.mkv`;
    const search = { Mother: [show("us", "Mother", 2005, { originCountry: ["US"] }), show("ru", "Mother", 2010, { originCountry: ["RU"] })] };

    it("chooses the series with unique titles; shared titles only corroborate; a missing number stays alone", async () => {
      const paths = [mother(1, 1, "Pilot"), mother(1, 2, "Purple Giraffe"), mother(1, 3, "Sweet Taste of Liberty"),
        mother(2, 2, "The Scorpion and the Toad"), mother(1, 25, "Lost Episode")];
      const { container } = world({ search, episodes: { us: original, ru: remake } });
      expect(await scan(container, paths)).toEqual(["series-us:S01E01", "series-us:S01E02", "series-us:S01E03", "series-us:S02E02", null]);
    });

    it("leaves a folder unassigned when only shared titles agree", async () => {
      const paths = [mother(1, 1, "Pilot"), mother(1, 2, "Purple Giraffe")];
      const { container, marked } = world({ search, episodes: { us: original, ru: remake } });
      expect(await scan(container, paths)).toEqual([null, null]);
      expect(marked()).toEqual([]);
    });

    it("leaves a folder unassigned when a rival also has a unique title", async () => {
      const paths = [mother(1, 3, "Sweet Taste of Liberty"), mother(1, 4, "Return of the Shirt"), mother(1, 4, "Belly Full of Turkey")];
      const { container, marked } = world({ search, episodes: { us: original, ru: remake } });
      expect(await scan(container, paths)).toEqual([null, null, null]);
      expect(marked()).toEqual([]);
    });

    it("leaves a file whose title belongs to another episode, and assigns the rest", async () => {
      const paths = [mother(1, 3, "Sweet Taste of Liberty"), mother(2, 1, "Where Were We"), mother(1, 4, "Sweet Taste of Liberty")];
      const { container } = world({ search, episodes: { us: original, ru: remake } });
      expect(await scan(container, paths)).toEqual(["series-us:S01E03", "series-us:S02E01", null]);
    });

    it("compares Part One with (1)", async () => {
      const paths = [`${root}/Agents/Season 05/Agents - S05E01 - Orientation, Part One.mkv`, `${root}/Agents/Season 05/Agents - S05E02 - Orientation, Part Two.mkv`];
      const { container } = world({ search: { Agents: [show("a13", "Agents", 2013), show("a99", "Agents", 1999)] },
        episodes: { a13: titled(5, ["Orientation (1)", "Orientation (2)"]), a99: numbered(5, 2) } });
      expect(await scan(container, paths)).toEqual(["series-a13:S05E01", "series-a13:S05E02"]);
    });

    describe("a part suffix at the provider", () => {
      // The file names leave out the provider's "(1)".
      const names = ["What if… The Hulk Fought the Mech Avengers", "What if… Agatha Went to Hollywood", "What if… The Red Guardian Stopped The Winter Soldier",
        "What if… Howard the Duck Got Hitched", "What if… The Emergence Destroyed the Earth", "What If…1872", "What If…The Watcher Disappeared", "What If…What If! (2)"];
      const provider = ["What If... The Hulk Fought the Mech Avengers?", "What If... Agatha Went to Hollywood?", "What If... The Red Guardian Stopped the Winter Soldier?",
        "What If... Howard the Duck Got Hitched?", "What If... The Emergence Destroyed the Earth?", "What If... 1872?", "What If... The Watcher Disappeared? (1)", "What If... What If? (2)"];
      const whatIf = (episode: number, title: string) => `${root}/What If…!/Season 3/What If…! - ${key(3, episode)} - ${title} WEBDL-2160p.mkv`;
      // Many namesakes normalize to "whatif". Only the ellipsis narrows them, so each file's own title must agree.
      const search = { "What If…!": [show("w21", "What If...?", 2021), show("w1", "What If", 2019), show("w2", "What If?", 2014), show("w3", "What If", 2022),
        show("w4", "What If", 2010), show("w5", "What If!", 2008)] };

      it("accepts a file title without the provider's part suffix", async () => {
        const paths = names.map((title, index) => whatIf(index + 1, title));
        const { container, marked } = world({ search, episodes: { w21: titled(3, provider) } });
        expect(await scan(container, paths)).toEqual(names.map((_, index) => `series-w21:${key(3, index + 1)}`));
        expect(marked()).toHaveLength(8);
      });

      it("respects a rival's full title even after the folder decision was cached", async () => {
        const rivals = { "What If…!": [...search["What If…!"], show("rival", "What If…", 2018)] };
        const { container } = world({ search: rivals, episodes: {
          w21: titled(3, provider), rival: titled(3, [...Array(6).fill("Other story"), names[6]!]),
        } });
        const paths = names.slice(0, 3).map((title, index) => whatIf(index + 1, title));
        expect(await scan(container, paths)).toEqual(["series-w21:S03E01", "series-w21:S03E02", "series-w21:S03E03"]);
        const later = whatIf(7, names[6]!);
        expect(await identifyCatalogFile(container, later, libraryId, "series", await assignment(later, { scanFiles: [...paths, later] }))).toBeNull();
      });

      it("still refuses a part title at another number, and a part name that another title extends", async () => {
        // S03E08's own title is "What If... What If? (2)". This file names S03E07 without its part.
        const paths = [...names.slice(0, 6).map((title, index) => whatIf(index + 1, title)), whatIf(8, "What If…The Watcher Disappeared")];
        const { container } = world({ search, episodes: { w21: titled(3, provider) } });
        expect((await scan(container, paths)).at(-1)).toBeNull();

        await db.deleteFrom("media_catalog").execute();
        // Here "The Watcher Disappeared" is only the start of S03E08's title, so it does not name S03E07.
        const extended = provider.map((title, index) => index === 7 ? "What If... The Watcher Disappeared Forever? (2)" : title);
        const own = names.slice(0, 7).map((title, index) => whatIf(index + 1, title));
        const next = world({ search, episodes: { w21: titled(3, extended) } });
        expect((await scan(next.container, own)).at(-1)).toBeNull();
      });
    });

    it("never gives a dated folder's episodes to a managed namesake from another year", async () => {
      // Recorded TMDB search for "The Office". No 2015 series is in it.
      const recorded = [["2316", 2005, "US"], ["2996", 2001, "GB"], ["90762", 2019, "IN"], ["256480", 2024, "AU"], ["24876", 1995, "US"],
        ["37054", 2010, "IL"], ["70633", 2017, "FI"]] as const;
      const search = { "The Office": [...recorded.map(([id, year, country]) => show(id, "The Office", year, { originCountry: [country] })),
        show("128822", "The Office PL", 2021, { originCountry: ["PL"] }), show("213307", "The Office (SA)", 2022, { originCountry: ["SA"] })] };
      // US season 6 order (23 minutes, from saved metadata) and 13 local files of 48 to 50 minutes.
      const us = titled(6, ["Gossip", "The Meeting", "The Promotion", "Niagara", "Mafia", "The Lover", "Koi Pond", "Double Date", "Murder",
        "Shareholder Meeting", "Scott's Tots", "Secret Santa", "The Banker", "Sabre"]);
      const paths = Array.from({ length: 13 }, (_, index) => `${root}/The Office/Season 6/The Office (2015) - ${key(6, index + 1)} - TBA WEBDL-1080p.mkv`);
      await file(`${root}/The Office/Season 5/The Office - S05E01 - Weight Loss.mkv`, "series-the-office:S05E01");
      const { container, marked } = world({ search, episodes: { 2316: us }, saved: { "series-the-office": us },
        managed: [{ seriesId: "series-the-office", externalId: "2316", provider: "tmdb", name: "The Office" }] });
      const results: Array<string | null> = [];
      for (const path of paths) {
        results.push(await identifyCatalogFile(container, path, libraryId, "series", await assignment(path, { scanFiles: paths, durationMs: 49 * 60_000 })));
      }
      expect(results).toEqual(paths.map(() => null));
      expect(marked()).toEqual([]);
    });

    describe("a dated folder", () => {
      const galactica = { Galactica: [show("g04", "Galactica", 2004, { originCountry: ["US"] }), show("g03", "Galactica", 2003, { originCountry: ["CA"] }), show("g78", "Galactica", 1978)] };
      const series = [...titled(0, ["The Story So Far"]), ...titled(1, ["33", "Water", "Bastille Day", "Act of Contrition", "You Can't Go Home Again"])];
      const mini = [...titled(0, ["The Lowdown"]), ...titled(1, ["Part 1", "Part 2"])];
      const path = (episode: number, title: string) => `${root}/Galactica (2003)/Season 1/Galactica (2003) - ${key(1, episode)} - ${title} - WEBDL-1080p.mkv`;
      const managed = [{ seriesId: "series-mini", externalId: "g03", provider: "tmdb", name: "Galactica" }];
      const saved = { "series-mini": mini };

      it("does not follow a dated two-part namesake that contradicts the titles, nor its misidentified siblings", async () => {
        await file(path(1, "33"), "series-mini:S01E01");
        await file(path(2, "Water"), "series-mini:S01E02");
        const paths = [path(3, "Bastille Day"), path(4, "Act of Contrition"), path(5, "You Can't Go Home Again")];
        const { container } = world({ search: galactica, managed, saved, episodes: { g04: series, g03: mini, g78: numbered(1, 21) } });
        expect(await scan(container, paths)).toEqual(["series-g04:S01E03", "series-g04:S01E04", "series-g04:S01E05"]);
        // Saved matches are kept. Only the owner or a manual correction changes them.
        expect((await catalog.get(`existing:${path(1, "33")}`))?.itemKey).toBe("series-mini:S01E01");
      });

      it("leaves the folder unassigned without title evidence, also when siblings name the namesake", async () => {
        await file(path(1, "33"), "series-mini:S01E01");
        const paths = [`${root}/Galactica (2003)/Season 1/Galactica (2003) - S01E03 - WEBDL-1080p.mkv`];
        const { container, marked } = world({ search: galactica, managed, saved, episodes: { g04: series, g03: mini, g78: numbered(1, 21) } });
        expect(await scan(container, paths)).toEqual([null]);
        expect(marked()).toEqual([]);
      });
    });

    describe("names that differ from the provider", () => {
      const agents = { "Agents Of S H I E L D": [show("shield", "Marvel's Agents of S.H.I.E.L.D.", 2013), show("sling", "Marvel's Agents of S.H.I.E.L.D.: Slingshot", 2016)] };
      const agentsEpisodes = { shield: [...numbered(1, 2), ...numbered(5, 2)], sling: numbered(1, 6) };
      const shortName = `${root}/Agents Of S H I E L D/Season 5/Agents Of S H I E L D - S05E01 - Marvels Agents of S H I E L D AMZN WEB.mkv`;

      it("follows managed siblings that use the provider's name for an owner-prefix variant", async () => {
        await file(`${root}/Agents Of S H I E L D/Season 1/Marvel's Agents of S.H.I.E.L.D. - S01E01 - Pilot - Bluray-1080p.mkv`, "series-shield:S01E01");
        const { container } = world({ search: agents, episodes: agentsEpisodes, saved: { "series-shield": agentsEpisodes.shield },
          managed: [{ seriesId: "series-shield", externalId: "shield", provider: "tmdb", name: "Marvel's Agents of S.H.I.E.L.D." }] });
        expect(await identifyCatalogFile(container, shortName, libraryId, "series", await assignment(shortName))).toBe("series-shield:S05E01");
      });

      it("does not accept a name variant without evidence", async () => {
        const { container, marked } = world({ search: agents, episodes: agentsEpisodes });
        expect(await identifyCatalogFile(container, shortName, libraryId, "series", await assignment(shortName))).toBeNull();
        expect(marked()).toEqual([]);
      });

      it("keeps an exact name direct when the provider also has a spelling variant", async () => {
        const path = `${root}/Grey's Anatomy/Season 01/Grey's Anatomy - S01E01 - A Hard Day's Night.mkv`;
        const { container, details } = world({ search: { "Grey's Anatomy": [show("ga", "Grey's Anatomy", 2005), show("an", "Anatomy", 2019)] }, episodes: { ga: numbered(1, 9) } });
        expect(await identifyCatalogFile(container, path, libraryId, "series", await assignment(path))).toBe("series-ga:S01E01");
        // Only the add reads details.
        expect(details).toEqual(["ga"]);
      });

      const house = { "House M D": [show("h", "House", 2004, { originCountry: ["US"] }), show("kr", "When I leave the house, I feel like I'm going to die", 2025)] };
      const houseFile = `${root}/House M D/Season 1/House M D - S01E01 - House M D.mkv`;

      it("uses the name of managed siblings in the same folder when the file's name matches no candidate", async () => {
        await file(`${root}/House M D/Season 1/House - S01E07 - Fidelity - WEBDL-1080p.mkv`, "series-house:S01E07");
        const { container } = world({ search: house, episodes: { h: numbered(1, 22) }, saved: { "series-house": numbered(1, 22) },
          managed: [{ seriesId: "series-house", externalId: "h", provider: "tmdb", name: "House" }] });
        expect(await identifyCatalogFile(container, houseFile, libraryId, "series", await assignment(houseFile))).toBe("series-house:S01E01");
      });

      it("uses the managed series when both shortened names share titles in reverse provider order", async () => {
        await file(`${root}/House M D/Season 1/House - S01E01 - Pilot.mkv`, "series-house:S01E01");
        const paths = ["Paternity", "Occam's Razor"].map((title, i) => `${root}/House M D/Season 1/House M D - S01E0${i + 2} - ${title}.mkv`);
        const shared = titled(1, ["Pilot", "Paternity", "Occam's Razor"]);
        const { container, details } = world({ search: { "House M D": [show("remake", "House", 2024), show("h", "House", 2004)] },
          episodes: { h: shared, remake: shared }, saved: { "series-house": shared },
          managed: [{ seriesId: "series-house", externalId: "h", provider: "tmdb", name: "House" }] });
        expect(await scan(container, paths)).toEqual(["series-house:S01E02", "series-house:S01E03"]);
        expect(details).toEqual([]);
      });

      it("leaves the shortened name unassigned without managed siblings", async () => {
        const { container, searches } = world({ search: house, episodes: { h: numbered(1, 22) } });
        expect(await identifyCatalogFile(container, houseFile, libraryId, "series", await assignment(houseFile))).toBeNull();
        expect(searches).toEqual(["House M D"]);
      });

      it("uses a tmdb tag in the show folder without a search", async () => {
        const tagged = `${root}/House M D {tmdb-h}/Season 1/House M D - S01E02 - Paternity.mkv`.replace("{tmdb-h}", "{tmdb-1408}");
        const { container, searches } = world({ search: { tagged: [show("tmdb-1408", "House", 2004)] }, episodes: { "tmdb-1408": numbered(1, 22) } });
        expect(await identifyCatalogFile(container, tagged, libraryId, "series", await assignment(tagged))).toBe("series-tmdb-1408:S01E02");
        expect(searches).toEqual([]);
        const conflict = `${root}/House M D {tmdb-1408}/Season 1/House M D {tmdb-9} - S01E02.mkv`;
        expect(await identifyCatalogFile(container, conflict, libraryId, "series", await assignment(conflict))).toBeNull();
      });
    });

    describe("nested show folders", () => {
      it("identifies a show inside another show's folder by its own name and country, ignoring the outer show", async () => {
        await file(`${root}/Titans/Season 1/Titans - S01E01 - To You, in 2000 Years - WEBDL-1080p.mkv`, "series-titans:S01E01");
        const office = (episode: number, title: string) => `${root}/Titans/The Office/Season 1/The Office (US) - ${key(1, episode)} - ${title} - WEBDL-1080p.mkv`;
        const paths = [office(1, "Pilot"), office(2, "Diversity Day"), office(3, "Health Care")];
        const { container } = world({ search: { "The Office": [show("us05", "The Office", 2005, { originCountry: ["US"] }),
          show("uk", "The Office", 2001, { originCountry: ["GB"] }), show("us95", "The Office", 1995, { originCountry: ["US"] })] },
        episodes: { us05: titled(1, ["Pilot", "Diversity Day", "Health Care"]), us95: titled(1, ["Pilot", "Laboring Pains"]) },
        managed: [{ seriesId: "series-titans", externalId: "aot", provider: "tmdb" }] });
        expect(await scan(container, paths)).toEqual(["series-us05:S01E01", "series-us05:S01E02", "series-us05:S01E03"]);
      });

      it("takes a country that every tagged file of the folder states, and then needs the file's own title", async () => {
        const office = (name: string) => `${root}/Titans/The Office/Season 2/${name}.mkv`;
        const paths = [office("The Office (US) - S02E01 - The Dundies"), office("The Office (US) - S02E02 - Sexual Harassment"),
          office("The Office - S02E03 - The Office US Office Olympics AMZN WEB"), office("The Office - S02E04 - The Office The")];
        const namesakes = ["us05:US:2005", "uk:GB:2001", "in:IN:2019", "au:AU:2024", "us95:US:1995", "il:IL:2010"]
          .map(entry => entry.split(":")).map(([id, country, year]) => show(id!, "The Office", Number(year), { originCountry: [country!] }));
        const { container } = world({ search: { "The Office": namesakes },
          episodes: { us05: titled(2, ["The Dundies", "Sexual Harassment", "Office Olympics", "The Fire"]), us95: titled(1, ["Pilot"]) } });
        expect(await scan(container, paths)).toEqual(["series-us05:S02E01", "series-us05:S02E02", "series-us05:S02E03", null]);

        await db.deleteFrom("media_catalog").execute();
        const mixed = [office("The Office (US) - S02E01 - The Dundies"), office("The Office (UK) - S02E02 - Appraisals"), office("The Office - S02E03 - Office Olympics")];
        const refused = world({ search: { "The Office": namesakes }, episodes: { us05: titled(2, ["The Dundies", "Sexual Harassment", "Office Olympics"]) } });
        // The tagged files disagree, so the untagged file gets no country and six namesakes remain.
        expect((await scan(refused.container, mixed))[2]).toBeNull();
      });

      it("needs titles when a nested folder's name disagrees with the files", async () => {
        const nested = (episode: number, title: string) => `${root}/Bio/Extras/Friends - ${key(1, episode)} - ${title}.mkv`;
        const search = { Friends: [show("f", "Friends", 1994)] };
        const episodes = { f: titled(1, ["Pilot", "The One with the Sonogram at the End", "The One with the Thumb"]) };
        const bare = world({ search, episodes });
        expect(await scan(bare.container, [nested(1, "Pilot")])).toEqual([null]);
        await db.deleteFrom("media_catalog").execute();
        const titledFiles = [nested(2, "The One with the Sonogram at the End"), nested(3, "The One with the Thumb")];
        expect(await scan(world({ search, episodes }).container, titledFiles)).toEqual(["series-f:S01E02", "series-f:S01E03"]);
      });
    });

    it("chooses the series for a range file without giving it an episode", async () => {
      const lost = (marker: string, title: string) => `${root}/Lost/Season 4/Lost - ${marker} - ${title} - Bluray-1080p.mkv`;
      const paths = [lost("S04E01", "The Beginning of the End"), lost("S04E02", "Confirmed Dead"), lost("S04E13-14", "There's No Place Like Home")];
      const { container, marked } = world({ search: { Lost: [show("l04", "Lost", 2004), show("l21", "Lost", 2021)] },
        episodes: { l04: titled(4, ["The Beginning of the End", "Confirmed Dead"]), l21: numbered(1, 10) } });
      const choice = await chooseSeries(container, paths[2]!, libraryId, await assignment(paths[2]!, { scanFiles: paths }));
      expect(choice).toMatchObject({ candidate: { externalId: "l04" }, evidence: "titles" });
      expect(await identifyCatalogFile(container, paths[2]!, libraryId, "series", await assignment(paths[2]!, { scanFiles: paths }))).toBeNull();
      expect(marked()).toEqual([]);
    });
  });

  describe("manual matches", () => {
    it("keeps a series match saved while the scan waited for the provider", async () => {
      const path = `${root}/Lanterns/Lanterns - S01E01.mkv`;
      const target = await assignment(path);
      await db.updateTable("media_catalog").set({ itemKey: "series-manual:S01E01" }).where("fileId", "=", target.fileId).execute();
      const { container, marked } = world({ search: { Lanterns: [show("l", "Lanterns", 2024)] }, managed: [{ seriesId: "series-l", externalId: "l", provider: "tmdb" }] });
      expect(await identifyCatalogFile(container, path, libraryId, "series", target)).toBeNull();
      expect((await catalog.get(target.fileId))?.itemKey).toBe("series-manual:S01E01");
      expect(marked()).toEqual([]);
    });

    it("releases the claim when the series refuses the episode", async () => {
      const path = `${root}/Lanterns/Lanterns - S01E09.mkv`;
      const target = await assignment(path);
      const { container } = world({ search: { Lanterns: [show("l", "Lanterns", 2024)] },
        managed: [{ seriesId: "series-l", externalId: "l", provider: "tmdb", name: "Lanterns" }], markFails: "unknown episode S01E09" });
      await expect(identifyCatalogFile(container, path, libraryId, "series", target)).rejects.toMatchObject({ statusCode: 409 });
      expect((await catalog.get(target.fileId))?.itemKey).toBe(target.itemKey);
    });

    it("keeps a movie match through the shared assignment checks", async () => {
      const path = `${root}/Arrival (2016)/Arrival (2016) Bluray-2160p.mkv`;
      const target = await assignment(path);
      await db.updateTable("media_catalog").set({ itemKey: "movie-manual" }).where("fileId", "=", target.fileId).execute();
      const { container, marked } = world({ search: { Arrival: [film("arr", "Arrival", 2016)] }, managed: [{ movieId: "movie-arr", externalId: "arr", provider: "tmdb" }] });
      await expect(identifyCatalogFile(container, path, libraryId, "movie", target)).rejects.toMatchObject({ statusCode: 409 });
      expect((await catalog.get(target.fileId))?.itemKey).toBe("movie-manual");
      expect(marked()).toEqual([]);
    });
  });

  describe("same-title movies", () => {
    const minutes = (value: number) => value * 60_000;
    const identify = async (path: string, search: Record<string, Candidate[]>, runtimes: Record<string, number | null>, durationMs?: number) => {
      await db.deleteFrom("media_catalog").execute();
      const target = await assignment(path, durationMs === undefined ? {} : { durationMs });
      const setup = world({ search, runtimes });
      const result = await identifyCatalogFile(setup.container, path, libraryId, "movie", target);
      return { result, ...setup, row: await catalog.get(target.fileId) };
    };

    it("breaks a same-year tie by runtime", async () => {
      const arrival = await identify(`${root}/Arrival (2016)/Arrival (2016) Bluray-2160p.mkv`,
        { Arrival: [film("short", "Arrival", 2016), film("arr", "Arrival", 2016)] }, { short: 22, arr: 116 }, minutes(116.5));
      expect(arrival.result).toBe("movie-arr");
      expect(arrival.row?.itemKey).toBe("movie-arr");
      const aftersun = await identify(`${root}/Aftersun (2022)/Aftersun (2022) WEBDL-1080p.mkv`,
        { Aftersun: [film("as", "Aftersun", 2022), film("as2", "Aftersun", 2022)] }, { as: 101, as2: 70 }, minutes(101.4));
      expect(aftersun.result).toBe("movie-as");
    });

    it("leaves Split unresolved when the folder year names a title whose runtime disagrees", async () => {
      const split = await identify(`${root}/Split (2017)/Split (2016) Bluray-2160p.mkv`, { Split: [
        film("m17", "Split", 2017), film("s1", "Split", 2016), film("s2", "Split", 2016), film("s3", "Split", 2016), film("s4", "Split", 2016),
      ] }, { m17: 117, s1: 121, s2: 150, s3: 80, s4: 90 }, minutes(92.5));
      expect(split.result).toBeNull();
      expect(split.row?.itemKey).toMatch(/^existing:/);
      expect(split.marked()).toEqual([]);
    });

    it("accepts a year one away only with a runtime match", async () => {
      const brick = await identify(`${root}/Brick (2006)/Brick (2005) Bluray-1080p.mp4`, { Brick: [film("brick", "Brick", 2006)] }, { brick: 110 }, minutes(110.3));
      expect(brick.result).toBe("movie-brick");
      const deep = await identify(`${root}/12 Feet Deep (2017)/12 Feet Deep (2017) WEBDL-1080p.mkv`, { "12 Feet Deep": [film("deep", "12 Feet Deep", 2016)] }, { deep: 85 }, minutes(85.5));
      expect(deep.result).toBe("movie-deep");
      const unprobed = await identify(`${root}/First Reformed (2017)/First Reformed (2017).mkv`, { "First Reformed": [film("fr", "First Reformed", 2018)] }, { fr: 113 });
      expect(unprobed.result).toBeNull();
      expect(unprobed.details).toEqual([]);
    });

    it("matches a missing leading article only with a runtime match", async () => {
      const search = { "School of Rock": [film("rock", "The School of Rock", 2003)] };
      const rock = await identify(`${root}/School of Rock (2003)/School of Rock (2003) Bluray-1080p.mkv`, search, { rock: 109 }, minutes(109.2));
      expect(rock.result).toBe("movie-rock");
      const off = await identify(`${root}/School of Rock (2003)/School of Rock (2003) Bluray-1080p.mkv`, search, { rock: 109 }, minutes(95));
      expect(off.result).toBeNull();
    });

    it("skips close and missing runtimes", async () => {
      const search = { Coherence: [film("c1", "Coherence", 2013), film("c2", "Coherence", 2013)] };
      const close = await identify(`${root}/Coherence (2013)/Coherence (2013).mkv`, search, { c1: 89, c2: 95 }, minutes(89.2));
      expect(close.result).toBeNull();
      const missing = await identify(`${root}/Coherence (2013)/Coherence (2013).mkv`, search, { c1: 89, c2: null }, minutes(89.2));
      expect(missing.result).toBeNull();
    });

    it("keeps a unique exact title and year direct, without runtime requests", async () => {
      const direct = await identify(`${root}/Bronson (2008)/Bronson (2008).mkv`, { Bronson: [film("b", "Bronson", 2008), film("b2", "Bronson", 1990)] }, {});
      expect(direct.result).toBe("movie-b");
      // Only the add reads details.
      expect(direct.details).toEqual(["b"]);
    });
  });
});

it("returns the movie id for a movie identified without a scan assignment", async () => {
  const { container, marked } = world({ search: { Bronson: [film("b", "Bronson", 2008)] } });
  expect(await identifyCatalogFile(container, "/movies/Bronson (2008).mkv", "movies", "movie")).toBe("movie-b");
  expect(marked()).toEqual([{ movieId: "movie-b", guid: "file:/movies/Bronson (2008).mkv" }]);
});

it("keeps the origin country of TMDB show search hits", () => {
  expect(showHits({ results: [{ id: 2316, name: "The Office", first_air_date: "2005-03-24", origin_country: ["US", "x"] }, { id: 2996, name: "The Office" }] })
    .map(hit => hit.originCountry)).toEqual([["US"], undefined]);
});
