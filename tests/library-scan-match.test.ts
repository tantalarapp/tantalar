/** What a scan matches, through the real server, plugins and scan. Only the metadata provider is a fake. */
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const TITLES = [
  { kind: "movie", externalId: "tmdb-949", name: "Heat", year: 1995 },
  { kind: "movie", externalId: "tmdb-600", name: "Ronin", year: 1998 },
  { kind: "movie", externalId: "tmdb-1538", name: "Collateral", year: 2004 },
  { kind: "movie", externalId: "tmdb-27205", name: "Inception", year: 2010 },
  { kind: "movie", externalId: "tmdb-9994", name: "Trailer Park Boys", year: 2006 },
  { kind: "movie", externalId: "tmdb-318846", name: "The Big Short", year: 2015 },
  { kind: "movie", externalId: "tmdb-11524", name: "Thief", year: 1981 },
  { kind: "movie", externalId: "tmdb-273481", name: "Sicario", year: 2015 },
  { kind: "series", externalId: "tmdb-1396", name: "Some Show", year: 2008 },
];
const EPISODES = [{ season: 1, episode: 1, title: "Pilot" }, { season: 1, episode: 2, title: "Second Story" }];
const plain = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

describe("matching during library scans", () => {
  let root: string;
  let kernel: Kernel;
  let address: string;
  let headers: Record<string, string>;
  let provider: Server;
  const call = (method: string, url: string, body?: object) => fetch(`${address}/api/v1/${url}`, { method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const rows = (libraryId: string) => kernel.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryId).orderBy("path").execute();
  /** File name to item key. */
  const keys = async (libraryId: string) => Object.fromEntries((await rows(libraryId)).map(row => [row.path.split("/").at(-1)!, row.itemKey]));
  const library = async (name: string, folder: string, kind = "movie") =>
    (await (await call("POST", "libraries", { name, rootPath: folder, kind })).json() as { library: { id: string } }).library.id;
  const files = async (folder: string, names: string[]) => {
    for (const name of names) { await mkdir(dirname(join(folder, name)), { recursive: true }); await writeFile(join(folder, name), name); }
    return folder;
  };
  const scan = async (id: string) => { const response = await call("POST", `libraries/${id}/rescan`); expect(response.status).toBe(200); return response.json(); };
  const automation = (kind: "movies" | "series") => kernel.container.resolve(`dev.tantalar.capability.automation.${kind}`);

  beforeAll(async () => {
    root = await realpath(mkdtempSync(join(tmpdir(), "tantalar-scan-match-")));
    // The film "M" goes through the real metadata plugin to this copy of the provider.
    provider = createServer((request, response) => {
      const film = { id: 832, title: "M", overview: "", release_date: "1931-05-11", runtime: 111, genres: [] };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(request.url!.includes("/search/") ? { results: [film] } : film));
    });
    await new Promise<void>(done => provider.listen(0, "127.0.0.1", done));
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
      plugins: { set: { "dev.tantalar.plugin.metadata-tmdb-tvdb": { config: { metadataGatewayUrl: providerUrl, tmdbBaseUrl: providerUrl } } } },
      database: { dialect: "sqlite", sqlite: { path: join(root, "catalog.db") } } } });
    address = await kernel.listen("127.0.0.1", 0);
    const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "fixture-password", "admin"));
    headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    const metadata = kernel.container.resolve("dev.tantalar.capability.metadata-provider"), real = metadata.invoke.bind(metadata);
    vi.spyOn(metadata, "invoke").mockImplementation(async (operation, payload) => {
      if (payload.query === "M" || payload.externalId === "tmdb-832") return real(operation, payload);
      if (operation === "search") return { candidates: TITLES.filter(title => title.kind === payload.kind && plain(title.name).includes(plain(String(payload.query))))
        .map(title => ({ ...title, provider: "tmdb" })) };
      const title = TITLES.find(entry => entry.externalId === payload.externalId);
      return title ? { found: true, metadata: { ...title, provider: "tmdb", runtimeMinutes: 120 }, episodes: title.kind === "series" ? EPISODES : [] } : { found: false };
    });
  });
  afterAll(async () => { await kernel?.shutdown(); provider?.close(); vi.restoreAllMocks(); cleanupTempDirectories(); });

  it("matches films and shows again after their library is removed and added again", async () => {
    const films = await files(join(root, "Films"), ["Heat (1995)/Heat (1995).mkv", "holiday.mkv"]);
    const shows = await files(join(root, "Shows"), ["Some Show/Season 1/Some Show - S01E01 - Pilot.mkv"]);
    const first = { films: await library("Films", films), shows: await library("Shows", shows, "series") };
    await scan(first.films);
    await scan(first.shows);
    expect(await keys(first.films)).toMatchObject({ "Heat (1995).mkv": "movie-heat-1995" });
    const [episode] = await rows(first.shows);
    const seriesId = episode!.itemKey.split(":")[0]!;
    expect(episode!.itemKey).toBe(`${seriesId}:S01E01`);
    const { movieId } = await automation("movies").invoke("add-movie", { title: "Holiday", year: 2001, provider: "tmdb", externalId: "x-holiday", monitored: false, destinationLibraryId: first.films }) as { movieId: string };

    for (const id of Object.values(first)) expect((await call("DELETE", `libraries/${id}`)).status).toBe(200);
    const second = { films: await library("Films", films), shows: await library("Shows", shows, "series") };
    await scan(second.films);
    await scan(second.shows);
    expect(await keys(second.films)).toMatchObject({ "Heat (1995).mkv": "movie-heat-1995" });
    expect((await rows(second.shows))[0]!.itemKey).toBe(`${seriesId}:S01E01`);
    // New downloads for these titles go to the library that holds them now.
    expect(await automation("movies").invoke("get-movie", { movieId: "movie-heat-1995" })).toMatchObject({ destinationLibraryId: second.films });
    expect(await automation("series").invoke("get-series", { seriesId })).toMatchObject({ destinationLibraryId: second.shows });

    const holiday = (await rows(second.films)).find(row => row.path.endsWith("holiday.mkv"))!;
    expect((await call("POST", `acquisition/managed/movie/${movieId}/match`, { fileId: holiday.fileId })).status).toBe(200);
    expect(await automation("movies").invoke("get-movie", { movieId })).toMatchObject({ destinationLibraryId: second.films });
  }, 60_000);

  it("matches a film with a title of one character", async () => {
    const id = await library("Short", await files(join(root, "Short"), ["M (1931)/M (1931).mkv"]));
    await scan(id);
    expect(await keys(id)).toEqual({ "M (1931).mkv": "movie-m-1931" });
  }, 60_000);

  it("matches the film and not its trailer or its extras", async () => {
    const id = await library("Extras", await files(join(root, "Extras"), ["Inception (2010)/Extras/Inception (2010).mp4", "Inception (2010)/Inception (2010)-trailer.mkv",
      "Inception (2010)/Inception (2010).mkv", "Trailer Park Boys (2006)/Trailer Park Boys (2006).mkv", "The Big Short (2015).mkv"]));
    await scan(id);
    const matched = await keys(id);
    expect(matched).toMatchObject({ "Inception (2010).mkv": "movie-inception-2010", "Trailer Park Boys (2006).mkv": "movie-trailer-park-boys-2006", "The Big Short (2015).mkv": "movie-the-big-short-2015" });
    expect(matched["Inception (2010)-trailer.mkv"]).toMatch(/^existing:/);
    expect(matched["Inception (2010).mp4"]).toMatch(/^existing:/);
  }, 60_000);

  it("gives the match to the film when its trailer comes first in the folder, and Play starts the film", async () => {
    const id = await library("Trailer first", await files(join(root, "TrailerFirst"), ["Sicario (2015)/Sicario (2015)-trailer.mkv", "Sicario (2015)/Sicario (2015).mkv"]));
    await scan(id);
    const film = (await rows(id)).find(row => row.path.endsWith("Sicario (2015).mkv"))!;
    expect((await rows(id)).filter(row => row.itemKey === "movie-sicario-2015").map(row => row.path)).toEqual([film.path]);
    const serving = kernel.container.resolve("dev.tantalar.capability.serving");
    await serving.invoke("set-viewer", { userId: "trailers", libraries: [id] });
    const { items } = await serving.invoke("browse", { userId: "trailers" }) as { items: Array<{ fileId: string; itemKey: string }> };
    expect(items.filter(item => item.itemKey === "movie-sicario-2015").map(item => item.fileId)).toEqual([film.fileId]);
  }, 60_000);

  it("moves the match of a film from its trailer to the film file", async () => {
    // A scan of an earlier version saved this state. A match by hand gives the same state.
    const folder = await files(join(root, "Earlier"), ["Ronin (1998)/Extras/Ronin (1998).mp4", "Ronin (1998)/Ronin (1998)-trailer.mkv", "Collateral (2004)/Collateral (2004)-trailer.mkv"]);
    const id = await library("Earlier", folder);
    await scan(id);
    const add = async (title: string, year: number, externalId: string) => (await automation("movies").invoke("add-movie",
      { title, year, provider: "tmdb", externalId, monitored: false, destinationLibraryId: id }) as { movieId: string }).movieId;
    const match = async (movieId: string, ending: string) => {
      const file = (await rows(id)).find(row => row.path.endsWith(ending))!;
      expect((await call("POST", `acquisition/managed/movie/${movieId}/match`, { fileId: file.fileId })).status).toBe(200);
      return file.fileId;
    };
    const ronin = await add("Ronin", 1998, "tmdb-600"), collateral = await add("Collateral", 2004, "tmdb-1538");
    const trailer = await match(ronin, "Ronin (1998)-trailer.mkv");
    await match(collateral, "Collateral (2004)-trailer.mkv");
    const serving = kernel.container.resolve("dev.tantalar.capability.serving");
    await serving.invoke("set-viewer", { userId: "viewer", libraries: [id] });
    await serving.invoke("set-watched", { userId: "viewer", fileId: trailer, watched: true });

    // Without a film file, nothing changes.
    await scan(id);
    expect(await keys(id)).toMatchObject({ "Ronin (1998)-trailer.mkv": ronin, "Collateral (2004)-trailer.mkv": collateral });

    await files(folder, ["Ronin (1998)/Ronin (1998).mkv"]);
    await scan(id);
    const after = await keys(id);
    expect(after).toMatchObject({ "Ronin (1998).mkv": ronin, "Collateral (2004)-trailer.mkv": collateral });
    expect(after["Ronin (1998)-trailer.mkv"]).toMatch(/^existing:/);
    expect(after["Ronin (1998).mp4"]).toMatch(/^existing:/);
    const film = (await rows(id)).find(row => row.itemKey === ronin)!;
    expect(await automation("movies").invoke("get-movie", { movieId: ronin })).toMatchObject({ acquiredGuid: `file:${film.fileId}` });
    // Playback and the watched mark follow the title.
    const { items } = await serving.invoke("browse", { userId: "viewer" }) as { items: Array<{ fileId: string; itemKey: string; watched: boolean }> };
    expect(items.filter(item => item.itemKey === ronin)).toMatchObject([{ fileId: film.fileId, watched: true }]);
    // The next scan keeps this state.
    await scan(id);
    expect(await keys(id)).toEqual(after);
  }, 60_000);

  it("moves the match from a file in an extras folder, and never from another film file", async () => {
    const folder = await files(join(root, "Folders"), ["Thief (1981)/Extras/Thief (1981).mkv", "Thief (1981)/Thief (1981).mp4"]);
    const id = await library("Folders", folder);
    const { movieId } = await automation("movies").invoke("add-movie", { title: "Thief", year: 1981, provider: "tmdb", externalId: "tmdb-11524", monitored: false, destinationLibraryId: id }) as { movieId: string };
    await scan(id);
    const [extra, film] = [(await rows(id)).find(row => row.path.includes("/Extras/"))!, (await rows(id)).find(row => row.path.endsWith(".mp4"))!];
    await kernel.db.updateTable("media_catalog").set({ itemKey: movieId }).where("fileId", "=", extra.fileId).execute();
    await kernel.db.updateTable("media_catalog").set({ itemKey: film.fileId }).where("fileId", "=", film.fileId).execute();
    await scan(id);
    expect((await rows(id)).find(row => row.itemKey === movieId)?.fileId).toBe(film.fileId);
    // A second copy of the film does not take the match from the first.
    await files(folder, ["Thief (1981)/Thief (1981) 1080p.mkv"]);
    await scan(id);
    expect((await rows(id)).filter(row => row.itemKey === movieId).map(row => row.fileId)).toEqual([film.fileId]);
  }, 60_000);

  it("still refuses a file outside a destination library that exists", async () => {
    const own = await library("Own", await files(join(root, "Own"), ["note.txt"]));
    const other = await library("Other", await files(join(root, "Other"), ["Collateral (2004)/Collateral (2004).mkv"]));
    const { movieId } = await automation("movies").invoke("add-movie", { title: "Collateral", year: 2004, provider: "tmdb", externalId: "tmdb-1538", monitored: false, destinationLibraryId: own }) as { movieId: string };
    await scan(other);
    const [file] = await rows(other);
    expect(file!.itemKey).toMatch(/^existing:/);
    expect((await call("POST", `acquisition/managed/movie/${movieId}/match`, { fileId: file!.fileId })).status).toBe(409);
    expect(await automation("movies").invoke("get-movie", { movieId })).toMatchObject({ destinationLibraryId: own });
  }, 60_000);
});
