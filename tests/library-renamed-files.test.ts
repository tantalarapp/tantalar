/**
 * Files that get another name or another library outside Tantalar. The real server, plugins, ffprobe and scan run.
 * Only the metadata provider is a fake.
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const FILMS = [...["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"].entries()].map(([index, name]) =>
  ({ kind: "movie", externalId: `tmdb-${index + 1}`, name, year: 2001 + index, provider: "tmdb" }));
const film = (index: number) => `${FILMS[index]!.name} (${2001 + index})/${FILMS[index]!.name} (${2001 + index}).mkv`;
const SHOW = { kind: "series", externalId: "tmdb-9", name: "Some Show", year: 2008, provider: "tmdb" };
/** Titles with one name. Only the year or the ID in a folder name tells them apart. */
const TWINS = [{ kind: "movie", externalId: "tmdb-20", name: "Alpha", year: 2019, provider: "tmdb" },
  ...["US", "GB"].map((country, index) => ({ kind: "series", externalId: `tmdb-4${index}`, name: "Office", year: 2005 - index, originCountry: [country], provider: "tmdb" })),
  ...[2008, 2020].map((year, index) => ({ kind: "series", externalId: `tmdb-3${index}`, name: "Twin Show", year, provider: "tmdb" }))];

describe("files that changed outside Tantalar", () => {
  let root: string;
  let kernel: Kernel;
  let address: string;
  let headers: Record<string, string>;
  let count = 0;
  const call = (method: string, url: string, body?: object) => fetch(`${address}/api/v1/${url}`, { method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const rows = (libraryId: string) => kernel.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryId).orderBy("path").execute();
  const provider = (kind: "movies" | "series") => kernel.container.resolve(`dev.tantalar.capability.automation.${kind}`);
  /** Each clip has its own content, so its own size and length. */
  const clip = async (path: string, index: number) => {
    await mkdir(dirname(path), { recursive: true });
    await copyFile(join(root, `clip-${index}.mkv`), path);
  };
  const scan = async (id: string) => { const response = await call("POST", `libraries/${id}/rescan`); return { status: response.status, ...await response.json() as Record<string, unknown> }; };
  const library = async (names: string[], first = 0) => {
    const folder = join(root, `Library ${++count}`);
    await mkdir(folder);
    await writeFile(join(folder, "poster.jpg"), "poster");
    for (const [index, name] of names.entries()) await clip(join(folder, name), first + index);
    const { library: { id } } = await (await call("POST", "libraries", { name: `Library ${count}`, rootPath: folder, kind: "mixed" })).json() as { library: { id: string } };
    expect(await scan(id)).toMatchObject({ status: 200, errors: [] });
    return { id, folder };
  };
  const match = async (libraryId: string, title: string, ending: string) => {
    const { movieId } = await provider("movies").invoke("add-movie", { title, year: 1990, provider: "tmdb", externalId: `x-${title}`, monitored: false, destinationLibraryId: libraryId }) as { movieId: string };
    const { fileId } = (await rows(libraryId)).find(row => row.path.endsWith(ending))!;
    expect((await call("POST", `acquisition/managed/movie/${movieId}/match`, { fileId })).status).toBe(200);
    return { movieId, fileId };
  };
  const monitor = async () => {
    for (const { movieId } of (await provider("movies").invoke("list-movies", {}) as { movies: Array<{ movieId: string }> }).movies) await provider("movies").invoke("set-monitoring", { movieId, monitored: true });
    for (const { seriesId } of (await provider("series").invoke("list-series", {}) as { series: Array<{ seriesId: string }> }).series) await provider("series").invoke("set-monitoring", { seriesId, monitored: true });
  };
  const wanted = async () => [
    ...(await provider("movies").invoke("scan", {}) as { wanted: Array<{ movieId: string }> }).wanted.map(item => item.movieId),
    ...(await provider("series").invoke("wanted", {}) as { wanted: Array<{ seriesId: string; episodeKey: string }> }).wanted.map(item => `${item.seriesId}:${item.episodeKey}`),
  ].sort();
  const serving = () => kernel.container.resolve("dev.tantalar.capability.serving");

  beforeAll(async () => {
    root = await realpath(mkdtempSync(join(tmpdir(), "tantalar-renamed-")));
    for (let index = 0; index < 8; index++) {
      execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=32x32:r=5:d=${index + 2}`, "-c:v", "mpeg4", join(root, `clip-${index}.mkv`)]);
    }
    kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
      database: { dialect: "sqlite", sqlite: { path: join(root, "catalog.db") } } } });
    address = await kernel.listen("127.0.0.1", 0);
    const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "fixture-password", "admin"));
    headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    vi.spyOn(kernel.container.resolve("dev.tantalar.capability.metadata-provider"), "invoke").mockImplementation(async (operation, payload) => {
      const titles = [...FILMS, SHOW, ...TWINS];
      if (operation === "search") return { candidates: titles.filter(title => title.kind === payload.kind && title.name.toLowerCase() === String(payload.query).toLowerCase()) };
      const title = titles.find(entry => entry.externalId === payload.externalId);
      return title ? { found: true, metadata: { ...title, runtimeMinutes: 120 }, episodes: title.kind === "series" ? [1, 2, 3].map(episode => ({ season: 1, episode, title: `Story ${episode}`, airDate: "2008-01-01" })) : [] } : { found: false };
    });
  }, 60_000);
  afterAll(async () => { await kernel?.shutdown(); vi.restoreAllMocks(); cleanupTempDirectories(); });
  beforeEach(async () => {
    for (const { id } of await kernel.db.selectFrom("libraries").select("id").execute()) await call("DELETE", `libraries/${id}`);
    for (const { movieId } of (await provider("movies").invoke("list-movies", {}) as { movies: Array<{ movieId: string }> }).movies) await provider("movies").invoke("delete-movie", { movieId });
    for (const { seriesId } of (await provider("series").invoke("list-series", {}) as { series: Array<{ seriesId: string }> }).series) await provider("series").invoke("delete-series", { seriesId });
  });

  it.each([
    ["without a title", "holiday clip.mkv", "Trips/our week.mkv"],
    ["with the same title", "Alpha (2001).mkv", "Alpha.2001.1080p.mkv"],
  ])("keeps the manual match and the position of each viewer after a file gets another name %s", async (_, before, after) => {
    const { id, folder } = await library([`${before === "Alpha (2001).mkv" ? "x " : ""}${before}`, film(1)]);
    const { movieId, fileId } = await match(id, "Family", before);
    if (before === "Alpha (2001).mkv") {
      await rename(join(folder, `x ${before}`), join(folder, before));
      await kernel.db.updateTable("media_catalog").set({ path: join(folder, before) }).where("fileId", "=", fileId).execute();
      await scan(id);
    }
    await serving().invoke("set-viewer", { userId: "viewer", libraries: [id] });
    await serving().invoke("set-resume", { userId: "viewer", fileId, positionMs: 1000, durationMs: 2000 });
    const point = await serving().invoke("resume-point", { userId: "viewer", fileId });
    expect(point).toMatchObject({ resumePoint: { positionMs: 1000 } });
    await mkdir(dirname(join(folder, after)), { recursive: true });
    await rename(join(folder, before), join(folder, after));
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, existing: 2, missingRemoved: 0, errors: [] });
    expect((await rows(id)).find(row => row.fileId === fileId)).toMatchObject({ itemKey: movieId, path: join(folder, after) });
    expect(await rows(id)).toHaveLength(2);
    expect(await serving().invoke("resume-point", { userId: "viewer", fileId })).toEqual(point);
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, existing: 2, missingRemoved: 0, errors: [] });
  }, 60_000);

  it("uses the new name when it names another film or another episode", async () => {
    const { id, folder } = await library([film(0), "Some Show/Season 1/Some Show S01E01.mkv", film(6)]);
    await monitor();
    await rename(join(folder, "Alpha (2001)"), join(folder, "Bravo (2002)"));
    await rename(join(folder, "Bravo (2002)/Alpha (2001).mkv"), join(folder, film(1)));
    await rename(join(folder, "Some Show/Season 1/Some Show S01E01.mkv"), join(folder, "Some Show/Season 1/Some Show S01E02.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, errors: [] });
    expect((await rows(id)).map(row => row.itemKey)).toEqual(["movie-bravo-2002", "movie-golf-2007", "series-some-show:S01E02"]);
    expect(await wanted()).toEqual(["movie-alpha-2001", "series-some-show:S01E01", "series-some-show:S01E03"]);
  }, 60_000);

  it.each([
    ["Alpha (2001)/Alpha.mkv", "Alpha (2019)/Alpha.mkv", "movie-alpha-2001", "movie-alpha-2019"],
    ["Alpha [tmdbid-1]/Alpha.mkv", "Alpha [tmdbid-20]/Alpha.mkv", "movie-alpha-2001", "movie-alpha-2019"],
    ["Alpha (2001)/Alpha.mkv", "Alpha (2001) [tmdbid-20]/Alpha.mkv", "movie-alpha-2001", "movie-alpha-2001"],
    ["Twin Show (2008)/Season 1/Twin Show S01E01.mkv", "Twin Show (2020)/Season 1/Twin Show S01E01.mkv", "series-twin-show:S01E01", "series-twin-show-tmdb-tmdb-31:S01E01"],
    ["Twin Show {tmdb-30}/Season 1/Twin Show S01E01.mkv", "Twin Show {tmdb-31}/Season 1/Twin Show S01E01.mkv", "series-twin-show:S01E01", "series-twin-show-tmdb-tmdb-31:S01E01"],
    ["Twin Show (2008)/Disc 1/Twin Show S01E01.mkv", "Twin Show (2020)/Disc 1/Twin Show S01E01.mkv", "series-twin-show:S01E01", "series-twin-show-tmdb-tmdb-31:S01E01"],
    ["Alpha (2001)/Disc 1/Alpha.mkv", "Alpha (2019)/Disc 1/Alpha.mkv", "movie-alpha-2001", "movie-alpha-2019"],
    ["Alpha (UK) (2001)/Alpha.mkv", "Alpha (UK) (2019)/Alpha.mkv", "movie-alpha-2001", "movie-alpha-2019"],
    ["Twin Show (2008)/Season 1/Twin Show (2008) - S01E01.mkv", "Twin Show (2008) {tmdb-31}/Season 1/Twin Show (2008) - S01E01.mkv", "series-twin-show:S01E01", "series-twin-show-tmdb-tmdb-31:S01E01"],
    ["Twin Show {tmdb-30}/Season 1/Twin Show (2008) - S01E01.mkv", "Twin Show {tmdb-31}/Season 1/Twin Show (2008) - S01E01.mkv", "series-twin-show:S01E01", "series-twin-show-tmdb-tmdb-31:S01E01"],
    ["Office (US)/Season 1/Office S01E01.mkv", "Office (UK)/Season 1/Office S01E01.mkv", "series-office:S01E01", "series-office-tmdb-tmdb-41:S01E01"],
    ["Office (US)/Season 1/Office S01E01.mkv", "Office (US) {tmdb-41}/Season 1/Office S01E01.mkv", "series-office:S01E01", "series-office-tmdb-tmdb-41:S01E01"],
  ])("corrects the match when the folder of %s becomes %s", async (before, after, old, corrected) => {
    const { id, folder } = await library([before, film(6)]);
    const [row] = (await rows(id)).filter(row => !row.path.endsWith("Golf (2007).mkv"));
    expect(row!.itemKey).toBe(old);
    await mkdir(join(folder, dirname(after)), { recursive: true });
    await rename(join(folder, before), join(folder, after));
    await rm(join(folder, before.split("/")[0]!), { recursive: true });
    // The year and the ID of the third name are of two films, so no title fits and the old match stays.
    expect(await scan(id)).toMatchObject({ status: 200, errors: after === "Alpha (2001) [tmdbid-20]/Alpha.mkv" ? [expect.stringContaining("the old match stays")] : [] });
    expect((await rows(id)).filter(row => !row.path.endsWith("Golf (2007).mkv")).map(({ path, itemKey }) => ({ path, itemKey })))
      .toEqual([{ path: join(folder, after), itemKey: corrected }]);
  }, 60_000);

  it("says that a new name was not checked when the film database does not answer", async () => {
    const { id, folder } = await library(["Alpha (2001)/Alpha.mkv", film(6)]);
    const metadata = vi.mocked(kernel.container.resolve("dev.tantalar.capability.metadata-provider").invoke);
    const answer = metadata.getMockImplementation()!;
    metadata.mockImplementation(async () => { throw new Error("fetch failed"); });
    try {
      // No test asked for this film before, so the server has no saved answer.
      await rename(join(folder, "Alpha (2001)"), join(folder, "Alpha (2019) {tmdb-99}"));
      expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, missingRemoved: 0,
        errors: [expect.stringMatching(/^Alpha \(2019\) \{tmdb-99\}\/Alpha\.mkv: The film database did not answer/)] });
      expect((await rows(id)).map(row => row.itemKey)).toEqual(["movie-alpha-2001", "movie-golf-2007"]);
    } finally { metadata.mockImplementation(answer); }
  }, 60_000);

  it("says that the old match stays when the film database knows no title for the new name", async () => {
    const { id, folder } = await library(["Alpha (2001)/Alpha.mkv", film(6)]);
    await rename(join(folder, "Alpha (2001)/Alpha.mkv"), join(folder, "Alpha (2001)/Our holiday (2020).mkv"));
    await rename(join(folder, "Alpha (2001)"), join(folder, "Our holiday (2020)"));
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, missingRemoved: 0,
      errors: [expect.stringMatching(/^Our holiday \(2020\)\/Our holiday \(2020\)\.mkv: Tantalar found no title for this new name, so the old match stays\./)] });
    expect((await rows(id)).map(row => row.itemKey).sort()).toEqual(["movie-alpha-2001", "movie-golf-2007"]);
    // It says so one time.
    expect(await scan(id)).toMatchObject({ existing: 2, errors: [] });
  }, 60_000);

  it("uses the year that a person adds to the name of a film", async () => {
    const { id, folder } = await library(["Films/Alpha.mkv", film(6)]);
    const { fileId } = (await rows(id)).find(row => row.path.endsWith("Alpha.mkv"))!;
    const { movieId } = await provider("movies").invoke("add-movie", { ...FILMS[0], title: "Alpha", monitored: false, destinationLibraryId: id }) as { movieId: string };
    expect((await call("POST", `acquisition/managed/movie/${movieId}/match`, { fileId })).status).toBe(200);
    await rename(join(folder, "Films/Alpha.mkv"), join(folder, "Films/Alpha (2019).mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, errors: [] });
    expect((await rows(id)).map(row => row.itemKey)).toEqual(["movie-alpha-2019", "movie-golf-2007"]);
  }, 60_000);

  it("keeps a manual match when only a folder above the title gets another name", async () => {
    const { id, folder } = await library(["Kids/Alpha (2001)/Alpha.mkv", "Shows/Twin Show (2008)/Season 1/Twin Show S01E01.mkv", film(6)]);
    const { movieId, fileId } = await match(id, "Family", "Alpha.mkv");
    for (const [from, to] of [["Kids", "For children"], ["Shows", "Series"], ["Series/Twin Show (2008)/Season 1", "Series/Twin Show (2008)/S01"]]) await rename(join(folder, from!), join(folder, to!));
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, existing: 3, missingRemoved: 0 });
    expect((await rows(id)).find(row => row.fileId === fileId)).toMatchObject({ itemKey: movieId, path: join(folder, "For children/Alpha (2001)/Alpha.mkv") });
  }, 60_000);

  it.each([
    ["Unsorted/Alpha (2001)/Alpha.mkv", "Sorted 2026/Alpha (2001)/Alpha.mkv"],
    ["Films 2025/Alpha (2001)/Alpha.mkv", "Films 2026/Alpha (2001)/Alpha.mkv"],
    ["Films 2025/Alpha (2001).mkv", "Films 2026/Alpha (2001).mkv"],
    ["Unsorted/Alpha (2001).mkv", "Family/Alpha (2001).mkv"],
    ["Media 2025/Films 2025/Alpha (2001)/Alpha.mkv", "Media 2026/Films 2026/Alpha (2001)/Alpha.mkv"],
    ["Films {tmdb-5}/Alpha (2001)/Alpha.mkv", "Films/Alpha (2001)/Alpha.mkv"],
    ["2025/Alpha (2001).mkv", "2026/Alpha (2001).mkv"],
    ["Alpha (2001)/Alpha.mkv", "Alpha/Alpha (2001).mkv"],
    ["The Alpha (2001)/Alpha.mkv", "Alpha.2001.1080p/Alpha.2001.mkv"],
  ])("keeps a manual match when a person moves %s to %s", async (before, after) => {
    const { id, folder } = await library([before, film(6)]);
    const { movieId, fileId } = await match(id, "Family film", before);
    await mkdir(join(folder, dirname(after)), { recursive: true });
    await rename(join(folder, before), join(folder, after));
    await rm(join(folder, before.split("/")[0]!), { recursive: true });
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, existing: 2, missingRemoved: 0 });
    expect((await rows(id)).find(row => row.fileId === fileId)).toMatchObject({ itemKey: movieId, path: join(folder, after) });
  }, 60_000);

  it("keeps the episode that a person chose when a folder above the show gets a year", async () => {
    const { id, folder } = await library(["Shows/Some Show/Some Show S01E02.mkv", film(6)]);
    const { fileId } = (await rows(id)).find(row => row.path.endsWith("S01E02.mkv"))!;
    expect((await call("POST", "acquisition/managed/series/series-some-show/match", { fileId, episodeKey: "S01E03" })).status).toBe(200);
    await rename(join(folder, "Shows"), join(folder, "Shows 2026"));
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, existing: 2, missingRemoved: 0 });
    expect((await rows(id)).find(row => row.fileId === fileId)).toMatchObject({ itemKey: "series-some-show:S01E03" });
  }, 60_000);

  it("drops the match when the new name has an episode number that the provider does not list", async () => {
    const { id, folder } = await library(["Some Show/Some Show S01E01.mkv", "Some Show/Some Show S01E02-E03.mkv"]);
    await monitor();
    await rename(join(folder, "Some Show/Some Show S01E01.mkv"), join(folder, "Some Show/Some Show S01E09.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1 });
    expect((await rows(id)).map(row => row.itemKey)).toEqual(["series-some-show:S01E02-E03", expect.stringMatching(/^existing:/)]);
    expect(await wanted()).toEqual(["series-some-show:S01E01"]);
  }, 60_000);

  it("uses the new name when a file of two episodes gets the name of one", async () => {
    const { id, folder } = await library(["Some Show/Some Show S01E01.mkv", "Some Show/Some Show S01E02-E03.mkv"]);
    await rename(join(folder, "Some Show/Some Show S01E02-E03.mkv"), join(folder, "Some Show/Some Show S01E02.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200 });
    expect((await rows(id)).map(row => row.itemKey)).toEqual(["series-some-show:S01E01", "series-some-show:S01E02"]);
  }, 60_000);

  it.each([
    ["the same episode number", "Some Show (2008)/Some Show S01E09.mkv"],
    ["the number of the matched episode in an unknown show", "Unknown Show/Unknown Show S01E03.mkv"],
    ["no episode number", "Some Show/a clip.mkv"],
  ])("keeps the match of an episode when the new name has %s", async (_, after) => {
    const { id, folder } = await library(["Some Show/Some Show S01E01.mkv", "Some Show/Some Show S01E09.mkv"]);
    const { fileId } = (await rows(id)).find(row => row.path.endsWith("S01E09.mkv"))!;
    expect((await call("POST", "acquisition/managed/series/series-some-show/match", { fileId, episodeKey: "S01E03" })).status).toBe(200);
    await mkdir(join(folder, dirname(after)), { recursive: true });
    await rename(join(folder, "Some Show/Some Show S01E09.mkv"), join(folder, after));
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, existing: 2, missingRemoved: 0 });
    expect((await rows(id)).find(row => row.fileId === fileId)).toMatchObject({ itemKey: "series-some-show:S01E03", path: join(folder, after) });
  }, 60_000);

  it("does not guess between two files with the same content", async () => {
    const { id, folder } = await library(["one clip.mkv", film(1)]);
    const { fileId } = await match(id, "Family", "one clip.mkv");
    await copyFile(join(folder, "one clip.mkv"), join(folder, "two clip.mkv"));
    await rename(join(folder, "one clip.mkv"), join(folder, "three clip.mkv"));
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 2, missingRemoved: 1 });
    expect((await rows(id)).filter(row => row.path.includes("clip")).map(row => row.itemKey)).toEqual([expect.stringMatching(/^existing:/), expect.stringMatching(/^existing:/)]);
    expect((await rows(id)).some(row => row.fileId === fileId)).toBe(false);
  }, 60_000);

  it("does not guess when no facts of the file can be read", async () => {
    const { id, folder } = await library([film(1)]);
    await writeFile(join(folder, "one clip.mkv"), "a".repeat(5000));
    await scan(id);
    const { fileId } = await match(id, "Family", "one clip.mkv");
    await rm(join(folder, "one clip.mkv"));
    await writeFile(join(folder, "two clip.mkv"), "b".repeat(5000));
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 1, missingRemoved: 1 });
    expect((await rows(id)).some(row => row.fileId === fileId)).toBe(false);
  }, 60_000);

  it("keeps the rows of many files that get another name in one step", async () => {
    const { id, folder } = await library(FILMS.map((_, index) => film(index)));
    const before = await rows(id);
    for (const [index, { name, year }] of FILMS.entries()) await rename(join(folder, dirname(film(index))), join(folder, `${name} [${year}] new`));
    expect(await scan(id)).toMatchObject({ status: 200, discovered: 0, existing: 7, missingRemoved: 0, errors: [] });
    expect((await rows(id)).map(({ fileId, itemKey }) => ({ fileId, itemKey }))).toEqual(before.map(({ fileId, itemKey }) => ({ fileId, itemKey })));
  }, 60_000);

  it("wants a deleted film again when the only other film got another name", async () => {
    const { id, folder } = await library([film(0), film(1)]);
    await monitor();
    await rename(join(folder, film(0)), join(folder, "Alpha (2001)/Alpha.2001.1080p.mkv"));
    await rm(join(folder, "Bravo (2002)"), { recursive: true });
    expect(await scan(id)).toMatchObject({ status: 200, missingRemoved: 1, errors: [] });
    expect(await wanted()).toEqual(["movie-bravo-2002"]);
  }, 60_000);

  it("wants nothing after a film and an episode moved to a library that was not scanned yet", async () => {
    const one = await library([film(0), film(1), film(2), "Some Show/Season 1/Some Show S01E01.mkv", "Some Show/Season 1/Some Show S01E02-E03.mkv"]);
    const two = await library([film(6)], 6);
    await monitor();
    await mkdir(join(two.folder, "Classics"));
    await rename(join(one.folder, "Alpha (2001)"), join(two.folder, "Classics/Alpha (2001)"));
    await rename(join(one.folder, "Some Show"), join(two.folder, "Some Show"));
    // This film is really gone. Another film stays, so the disk is there.
    await rm(join(one.folder, "Bravo (2002)"), { recursive: true });
    await clip(join(one.folder, "Other.mkv"), 5);
    expect(await scan(one.id)).toMatchObject({ status: 200, missingRemoved: 4, errors: [] });
    expect(await wanted()).toEqual(["movie-bravo-2002"]);
    await scan(two.id);
    expect((await rows(two.id)).map(row => row.itemKey)).toEqual(["movie-alpha-2001", "movie-golf-2007", "series-some-show:S01E01", "series-some-show:S01E02-E03"]);
    expect(await wanted()).toEqual(["movie-bravo-2002"]);
  }, 60_000);

  it("keeps the match of a film when its disk is absent and another library has a copy that no scan has seen", async () => {
    const one = await library(["holiday clip.mkv", film(1)]);
    const two = await library([film(6)], 6);
    await match(one.id, "Family", "holiday clip.mkv");
    const before = await rows(one.id);
    await copyFile(join(one.folder, "holiday clip.mkv"), join(two.folder, "holiday clip.mkv"));
    // The disk goes away, and a new file comes into its empty mount folder.
    await rename(one.folder, `${one.folder} detached`);
    await clip(join(one.folder, "stray.mkv"), 5);
    for (let n = 0; n < 2; n++) {
      expect(await scan(one.id)).toMatchObject({ status: 200, missingRemoved: 0, errors: [expect.stringMatching(/^2 titles lost files /)] });
      expect((await rows(one.id)).filter(row => !row.path.endsWith("/stray.mkv"))).toEqual(before);
    }
    await rm(one.folder, { recursive: true });
    await rename(`${one.folder} detached`, one.folder);
    expect(await scan(one.id)).toMatchObject({ status: 200, errors: [] });
    expect(await rows(one.id)).toEqual(before);
  }, 60_000);

  it.each([["before", false], ["after", true]])("matches many films in the library to which they moved, with the first scan %s the scan of that library", async (_, newFirst) => {
    const one = await library(FILMS.map((_, index) => film(index)));
    const two = await library(["other.mkv"], 7);
    await monitor();
    for (let index = 0; index < 6; index++) await rename(join(one.folder, dirname(film(index))), join(two.folder, dirname(film(index))));
    if (newFirst) await scan(two.id);
    expect(await scan(one.id)).toMatchObject({ status: 200, missingRemoved: 6 });
    expect(await wanted()).toEqual([]);
    await scan(two.id);
    expect((await rows(two.id)).map(row => row.itemKey)).toEqual([...FILMS.slice(0, 6).map((title, index) => `movie-${title.name.toLowerCase()}-${2001 + index}`), expect.stringMatching(/^existing:/)]);
  }, 60_000);
});
