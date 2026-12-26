import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { catalogIdentificationWarning, identifyCatalogFile } from "../apps/server/src/catalog-identification.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { editionTail, movieExtra, providerIds, sameTitle, withoutTags } from "../apps/server/src/movie-evidence.js";

type Film = { kind: "movie"; name: string; externalId: string; provider: string; year: number };
type Facts = { runtime?: number | null; originalTitle?: string; imdb?: string };
const film = (externalId: string, name: string, year: number): Film => ({ kind: "movie", name, externalId, provider: "tmdb", year });
const minutes = (value: number) => value * 60_000;

/** A metadata provider and a movie manager that record every call. */
function world(search: Record<string, Film[]>, facts: Record<string, Facts> = {}, managed: Array<Record<string, unknown>> = [], extra: Film[] = []) {
  const container = new ServiceContainer();
  const searches: string[] = [];
  const years: unknown[] = [];
  const details: string[] = [];
  const manager: string[] = [];
  const all = [...Object.values(search).flat(), ...extra];
  container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async (operation, payload) => {
    if (operation === "search") {
      searches.push(String(payload.query));
      if (payload.year !== undefined) years.push(payload.year);
      return { candidates: search[String(payload.query)] ?? [] };
    }
    details.push(String(payload.externalId));
    const candidate = all.find(item => item.externalId === payload.externalId);
    if (!candidate) return { found: false };
    const fact = facts[candidate.externalId] ?? {};
    return { found: true, episodes: [], metadata: { ...candidate, runtimeMinutes: fact.runtime ?? null,
      originalTitle: fact.originalTitle ?? candidate.name, externalIds: { tmdb: candidate.externalId.slice(5), ...(fact.imdb ? { imdb: fact.imdb } : {}) } } };
  } });
  container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: async (operation, payload) => {
    manager.push(operation);
    if (operation === "list-movies") return { movies: managed };
    if (operation === "add-movie") return { movieId: `movie-${String(payload.externalId)}` };
    if (operation === "get-movie") return { movieId: payload.movieId };
    return { marked: true };
  } });
  return { container, searches, years, details, manager };
}

describe("movie names", () => {
  it("reads provider ID tags from Plex, Jellyfin and Radarr names and refuses conflicts", () => {
    expect(providerIds("Heat (1995) {tmdb-949}.mkv", "Heat (1995) [imdbid-tt0113277]")).toEqual({ tmdb: "949", imdb: "tt0113277" });
    expect(providerIds("Heat (1995) [tmdbid=949].mkv", "Heat (1995) {tmdb-949}")).toEqual({ tmdb: "949" });
    expect(providerIds("Heat (1995) {tmdb-949}.mkv", "Heat (1995) {tmdb-950}")).toBeNull();
    expect(providerIds("Heat (1995) {tmdb-abc}.mkv")).toBeNull();
    expect(providerIds("Heat (1995).mkv")).toEqual({});
    expect(withoutTags("Heat {tmdb-949} {edition-Director's Cut}")).toBe("Heat");
  });

  it("treats & and and as one word and keeps other words", () => {
    expect(sameTitle("Deadpool and Wolverine", "Deadpool & Wolverine")).toBe(true);
    expect(sameTitle("Deadpool Wolverine", "Deadpool & Wolverine")).toBe(false);
  });

  it("finds edition tags only after the year, so titles keep their words", () => {
    expect(editionTail("/m/Alien (1979)/Alien (1979) Director's Cut Bluray-1080p.mkv")).toBe(true);
    expect(editionTail("/m/Blade Runner (1982) {edition-Final Cut}.mkv")).toBe(true);
    expect(editionTail("/m/Uncut Gems (2019)/Uncut Gems (2019) WEBDL-1080p.mkv")).toBe(false);
    expect(editionTail("/m/Extended Family (2023).mkv")).toBe(false);
  });
});

describe("movie evidence", () => {
  let directory: string;
  let db: Kysely<Db>;
  let catalog: MediaCatalogRepository;
  let libraryId: string;
  const root = "/srv/movies";

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "tantalar-movie-evidence-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(directory, "test.db") });
    await migrate(db);
    catalog = new MediaCatalogRepository(db);
    libraryId = (await new LibraryRepository(db).create({ name: "Movies", rootPath: root, kind: "movie" })).id;
  });
  afterAll(async () => { await db.destroy(); await rm(directory, { recursive: true, force: true }); });
  beforeEach(async () => { await db.deleteFrom("media_catalog").execute(); });

  const row = async (path: string, itemKey?: string) =>
    (await catalog.put({ fileId: `existing:${path}`, libraryId, itemKey: itemKey ?? `existing:${path}`, path, quality: "unknown", method: "existing", sourceHash: path })).record;
  const identify = async (path: string, setup: ReturnType<typeof world>, durationMs?: number) => {
    const record = (await catalog.get(`existing:${path}`)) ?? await row(path);
    return identifyCatalogFile(setup.container, path, libraryId, "movie",
      { db, fileId: record.fileId, versionId: record.versionId, itemKey: record.itemKey, root, ...(durationMs !== undefined ? { durationMs } : {}) });
  };
  const itemKey = async (path: string) => (await catalog.get(`existing:${path}`))?.itemKey;

  describe("provider IDs", () => {
    it("uses a TMDB tag without a title search", async () => {
      const path = `${root}/Heat (1995) {tmdb-949}/Heat (1995) Bluray-1080p.mkv`;
      const setup = world({}, {}, [], [film("tmdb-949", "Heat", 1995)]);
      expect(await identify(path, setup)).toBe("movie-tmdb-949");
      expect(setup.searches).toEqual([]);
      expect(await itemKey(path)).toBe("movie-tmdb-949");
    });

    it("keeps a folder ID off extras and unrelated titles", async () => {
      const folder = `${root}/Heat (1995) {tmdb-949}`;
      const setup = world({ Casino: [film("tmdb-524", "Casino", 1995)] }, {}, [], [film("tmdb-949", "Heat", 1995)]);
      expect(await identify(`${folder}/Deleted Scenes.mkv`, setup)).toBeNull();
      expect(await identify(`${folder}/Casino (1995).mkv`, setup)).toBe("movie-tmdb-524");
      expect(await identify(`${folder}/Heat (1995).mkv`, setup)).toBe("movie-tmdb-949");
    });

    it("distinguishes tagged namesakes and never reads an ID as a year", async () => {
      await row(`${root}/Loose/Zodiac {tmdb-2020}.mkv`, "movie-other");
      const setup = world({}, {}, [], [film("tmdb-1949", "Zodiac", 2007)]);
      expect(await identify(`${root}/Loose/Zodiac {tmdb-1949}.mkv`, setup)).toBe("movie-tmdb-1949");
    });

    it("refuses a TMDB tag that contradicts the stated year, the IMDb tag or a second tag", async () => {
      const heat = [film("tmdb-949", "Heat", 1995)];
      const year = `${root}/Heat (2005)/Heat (2005) {tmdb-949}.mkv`;
      expect(await identify(year, world({}, {}, [], heat))).toBeNull();
      const imdb = `${root}/Heat (1995)/Heat (1995) {tmdb-949} {imdb-tt0000001}.mkv`;
      expect(await identify(imdb, world({}, { "tmdb-949": { imdb: "tt0113277" } }, [], heat))).toBeNull();
      const twice = `${root}/Heat (1995) {tmdb-950}/Heat (1995) {tmdb-949}.mkv`;
      const conflict = world({ Heat: heat }, {}, [], heat);
      expect(await identify(twice, conflict)).toBeNull();
      expect(conflict.details).toEqual([]);
      for (const path of [year, imdb, twice]) expect(await itemKey(path)).toMatch(/^existing:/);
    });

    it("refuses an unknown TMDB ID instead of searching by title", async () => {
      const path = `${root}/Heat (1995)/Heat (1995) {tmdb-404}.mkv`;
      const setup = world({ Heat: [film("tmdb-949", "Heat", 1995)] });
      expect(await identify(path, setup)).toBeNull();
      expect(setup.searches).toEqual([]);
    });

    it("chooses between namesakes by an IMDb tag and never adds an unsearched title", async () => {
      const raids = { "The Raid": [film("tmdb-94329", "The Raid", 2012), film("tmdb-444686", "The Raid", 2012)] };
      const facts = { "tmdb-94329": { imdb: "tt1899353" }, "tmdb-444686": { imdb: "tt1872204" } };
      const path = `${root}/The Raid (2012) [imdbid-tt1899353]/The Raid (2012) Bluray-2160p.mkv`;
      expect(await identify(path, world(raids, facts))).toBe("movie-tmdb-94329");
      const unknown = `${root}/The Raid (2012) [imdbid-tt9999999]/The Raid (2012) Bluray-2160p.mkv`;
      expect(await identify(unknown, world(raids, facts))).toBeNull();
      expect(await itemKey(unknown)).toMatch(/^existing:/);
    });
  });

  describe("aliases", () => {
    it("matches & and and in the title", async () => {
      const path = `${root}/Deadpool and Wolverine (2024)/Deadpool and Wolverine (2024) WEBDL-2160p.mkv`;
      const search = { "Deadpool and Wolverine": [film("tmdb-533535", "Deadpool & Wolverine", 2024), film("tmdb-1386628", "Marvel Studios Assembled: The Making of Deadpool & Wolverine", 2024)] };
      expect(await identify(path, world(search))).toBe("movie-tmdb-533535");
    });

    it("uses an original title near the stated year, with the same runtime rules", async () => {
      const search = { "Serbuan Maut": [film("tmdb-94329", "The Raid", 2012), film("tmdb-180299", "The Raid 2", 2014)] };
      const facts = { "tmdb-94329": { originalTitle: "Serbuan Maut", runtime: 101 }, "tmdb-180299": { originalTitle: "The Raid 2: Berandal", runtime: 150 } };
      const exact = `${root}/Serbuan Maut (2012)/Serbuan Maut (2012).mkv`;
      expect(await identify(exact, world(search, facts))).toBe("movie-tmdb-94329");
      await db.deleteFrom("media_catalog").execute();
      // A year one away needs runtime evidence, as for any title.
      const near = `${root}/Serbuan Maut (2011)/Serbuan Maut (2011).mkv`;
      expect(await identify(near, world(search, facts))).toBeNull();
      expect(await identify(near, world(search, facts), minutes(101.1))).toBe("movie-tmdb-94329");
    });

    it("reads no aliases when a result already has the title or no year is stated", async () => {
      const search = { Split: [film("tmdb-381288", "Split", 2017), film("tmdb-1", "Other", 2017)] };
      const titled = world(search);
      await identify(`${root}/Split (2017)/Split (2017).mkv`, titled);
      expect(titled.details).toEqual(["tmdb-381288"]);
      const undated = world({ "Serbuan Maut": [film("tmdb-94329", "The Raid", 2012)] }, { "tmdb-94329": { originalTitle: "Serbuan Maut" } });
      expect(await identify(`${root}/Serbuan Maut/Serbuan Maut.mkv`, undated)).toBeNull();
      expect(undated.details).toEqual([]);
    });
  });

  describe("a number at the end of a title", () => {
    const blade = film("tmdb-335984", "Blade Runner 2049", 2017);
    const films = { "Blade Runner": [film("tmdb-78", "Blade Runner", 1982)], "Blade Runner 2049": [blade] };

    it("matches the full title when only the folder states the release year", async () => {
      expect(await identify(`${root}/Blade Runner 2049 (2017)/Blade Runner 2049.mkv`, world(films))).toBe("movie-tmdb-335984");
    });

    it("matches the full title without a folder when no film has that release year", async () => {
      expect(await identify(`${root}/Blade.Runner.2049.1080p.BluRay.mkv`, world(films))).toBe("movie-tmdb-335984");
    });

    it("keeps the number as the release year when a film fits", async () => {
      const setup = world({ Heat: [film("tmdb-949", "Heat", 1995)], "Heat 1995": [film("tmdb-1", "Heat 1995", 2020)] });
      expect(await identify(`${root}/Heat 1995.mkv`, setup)).toBe("movie-tmdb-949");
      expect(setup.searches).toEqual(["Heat"]);
    });

    it("leaves the file unmatched without an exact full title", async () => {
      const other = world({ "Heat 1995": [film("tmdb-1", "Heat", 2005), film("tmdb-2", "The Making of Heat 1995", 2020)] });
      expect(await identify(`${root}/Heat 1995.mkv`, other)).toBeNull();
      const two = world({ "Blade Runner 2049": [blade, film("tmdb-3", "Blade Runner 2049", 2018)] });
      expect(await identify(`${root}/Blade Runner 2049.mkv`, two)).toBeNull();
      // The folder shows that 1995 is the year.
      const folder = world({ "Heat 1995": [film("tmdb-1", "Heat 1995", 2020)] });
      expect(await identify(`${root}/Heat (1995)/Heat 1995.mkv`, folder)).toBeNull();
      // Other words after the number belong to the name.
      expect(await identify(`${root}/Blade Runner 2049 Fan Film.mkv`, world(films))).toBeNull();
    });
  });

  describe("a title of one character", () => {
    const films = { M: [film("tmdb-832", "M", 1931), film("tmdb-1", "M", 1951)], "9": [film("tmdb-12244", "9", 2009), film("tmdb-2", "District 9", 2009)] };

    it("matches the film when the name states the year", async () => {
      const setup = world(films);
      expect(await identify(`${root}/M (1931).mkv`, setup)).toBe("movie-tmdb-832");
      expect(await identify(`${root}/9.2009.720p.mkv`, setup)).toBe("movie-tmdb-12244");
      expect(setup.years).toEqual([1931, 2009]);
    });

    it("sends no search without a year and leaves the file unmatched", async () => {
      const setup = world({ M: [film("tmdb-832", "M", 1931)] });
      expect(await identify(`${root}/M.mkv`, setup)).toBeNull();
      expect(setup.searches).toEqual([]);
      expect(await identify(`${root}/M (1999).mkv`, setup)).toBeNull();
    });
  });

  describe("editions", () => {
    const arrivals = { Arrival: [film("tmdb-short", "Arrival", 2016), film("tmdb-arr", "Arrival", 2016)] };
    const runtimes = { "tmdb-short": { runtime: 22 }, "tmdb-arr": { runtime: 116 } };

    it("does not use the runtime of an edition to choose between namesakes", async () => {
      const cut = `${root}/Arrival (2016)/Arrival (2016) Extended Bluray-2160p.mkv`;
      const setup = world(arrivals, runtimes);
      expect(await identify(cut, setup, minutes(116.5))).toBeNull();
      expect(setup.details).toEqual([]);
      const plain = `${root}/Arrival (2016)/Arrival (2016) Bluray-2160p.mkv`;
      expect(await identify(plain, world(arrivals, runtimes), minutes(116.5))).toBe("movie-tmdb-arr");
    });

    it("keeps a unique title and year match for an edition", async () => {
      const path = `${root}/Alien (1979)/Alien (1979) Director's Cut Bluray-1080p.mkv`;
      expect(await identify(path, world({ Alien: [film("tmdb-348", "Alien", 1979)] }))).toBe("movie-tmdb-348");
    });

    it("keeps edition words that are part of the title", async () => {
      const path = `${root}/Uncut Gems (2019)/Uncut Gems (2019) WEBDL-1080p.mkv`;
      const setup = world({ "Uncut Gems": [film("tmdb-473033", "Uncut Gems", 2019)] });
      expect(await identify(path, setup)).toBe("movie-tmdb-473033");
      expect(setup.searches).toEqual(["Uncut Gems"]);
    });
  });

  describe("copies", () => {
    it("leaves a second copy beside a matched file unmatched, without a provider call", async () => {
      await row(`${root}/Rv/RV (2006) Bluray-1080p.mp4`, "movie-rv-2006");
      const copy = `${root}/Rv/Rv.mp4`;
      const setup = world({ Rv: [film("tmdb-9530", "RV", 2006)] }, {}, [{ movieId: "movie-rv-2006", externalId: "tmdb-9530", provider: "tmdb" }]);
      const refusal = await identify(copy, setup).catch(error => error as Error & { statusCode?: number });
      expect(refusal).toMatchObject({ statusCode: 409 });
      expect(catalogIdentificationWarning(refusal)).toMatch(/^catalog identification refused: Another copy of this movie is already matched in this folder \(RV \(2006\) Bluray-1080p\.mp4\)/);
      expect(setup.searches).toEqual([]);
      expect(setup.manager).toEqual([]);
      expect(await itemKey(copy)).toMatch(/^existing:/);
      expect(await itemKey(`${root}/Rv/RV (2006) Bluray-1080p.mp4`)).toBe("movie-rv-2006");
    });

    it("keeps both copies of a first scan: the first is matched and the second is left unmatched", async () => {
      const folder = `${root}/Deadpool & Wolverine (2024)`;
      const paths = [`${folder}/Deadpool & Wolverine (2024) WEBDL-2160p Proper.mkv`, `${folder}/Deadpool & Wolverine (2024) WEBDL-2160p.mkv`];
      for (const path of paths) await row(path);
      const setup = world({ "Deadpool & Wolverine": [film("tmdb-533535", "Deadpool & Wolverine", 2024)] });
      expect(await identify(paths[0]!, setup)).toBe("movie-tmdb-533535");
      await expect(identify(paths[1]!, setup)).rejects.toMatchObject({ statusCode: 409 });
      expect(await itemKey(paths[0]!)).toBe("movie-tmdb-533535");
      expect(await itemKey(paths[1]!)).toMatch(/^existing:/);
    });

    it("does not treat other titles, other years or other folders as copies", async () => {
      await row(`${root}/Loose/Heat (1995).mkv`, "movie-heat");
      await row(`${root}/Split (2017)/Split (2017) Bluray.mkv`, "movie-split-2017");
      await row(`${root}/Arrival (2016)/Arrival (2016).mkv`, "movie-arr");
      const other = `${root}/Loose/Ronin (1998).mkv`;
      expect(await identify(other, world({ Ronin: [film("tmdb-8195", "Ronin", 1998)] }))).toBe("movie-tmdb-8195");
      const year = `${root}/Split (2017)/Split (2016) WEBDL-1080p.mkv`;
      const split = world({ Split: [film("tmdb-381288", "Split", 2017), film("tmdb-409583", "Split", 2016)] });
      expect(await identify(year, split)).toBeNull();
      expect(split.searches).toEqual(["Split"]);
      const elsewhere = `${root}/Arrival (2016) Copy/Arrival (2016).mkv`;
      expect(await identify(elsewhere, world({ Arrival: [film("tmdb-arr", "Arrival", 2016)] }))).toBe("movie-tmdb-arr");
    });
  });
});

describe("extras of a film", () => {
  it.each([
    "/m/Alien (1979)/Alien (1979)-trailer.mkv",
    "/m/Alien (1979)/Alien (1979)-trailer2.mkv",
    "/m/Alien (1979)/Alien (1979) - Trailer 1.mkv",
    "/m/Alien.1979.TRAILER.1080p.WEB-DL.mkv",
    "/m/Alien.1979.1080p-trailer.mkv",
    "/m/Alien {tmdb-348}-trailer.mkv",
    "/m/Alien (1979)/Alien (1979)-behindthescenes.mkv",
    "/m/Alien (1979)/Alien (1979)-short.mkv",
    "/m/Alien (1979)/Alien (1979) Bluray-1080p Proper Cut-other.mkv",
    "/m/Alien (1979)/Extras/Alien (1979).mkv",
    "/m/Alien (1979)/Extras/Disc 2/Alien (1979).mkv",
    "/m/Alien (1979)/Behind The Scenes/Alien 1979.mkv",
    "/m/Alien (1979)/Interviews/Alien 1979.mkv",
    "/m/Alien (1979)/Extras/Making of.mkv",
    "/m/Alien/Extras/Alien (1979).mkv",
  ])("finds %s", path => expect(movieExtra(path, "/m")).toBe(true));

  it.each([
    "/m/Alien (1979)/Alien (1979).mkv",
    "/m/Trailer Park Boys (2006)/Trailer Park Boys (2006).mkv",
    "/m/Trailer.Park.Boys.The.Movie.2006.1080p.mkv",
    "/m/Trailer Park Boys.mkv",
    "/m/The Big Short (2015).mkv",
    "/m/The-Big-Short.mkv",
    "/m/The.Interview.2014.1080p.mkv",
    "/m/Short Cuts (1993)/Short Cuts (1993).mkv",
    "/m/Alien.1979.1080p.BluRay.x264-OTHER.mkv",
    "/m/Alien.1979.1080p.x264-short.mkv",
    "/m/Alien.1979.1080p.WEB-DL.DDP5.1-other.mkv",
    "/m/Shorts/Bao (2018).mkv",
    "/m/Pixar Shorts (2007)/Shorts/Piper (2016).mkv",
    "/m/Bonus/Alien (1979).mkv",
    "/m/Trailers/Alien (1979).mkv",
    "/m/Trailers/Alien (1979)/Alien (1979).mkv",
    "/m/Extras/Extras (2005).mkv",
  ])("keeps %s as a film", path => expect(movieExtra(path, "/m")).toBe(false));

  it("ignores the folders above the library", () => {
    expect(movieExtra("/disk/Extras/Films/Alien (1979).mkv", "/disk/Extras/Films")).toBe(false);
    expect(movieExtra("/disk/Trailers/Alien (1979).mkv", "/disk/Trailers")).toBe(false);
  });
});
