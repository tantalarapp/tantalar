/**
 * The series saves its complete list each time it records an episode. A scan
 * records the episodes of one show folder together, so a first scan does not
 * save the list again for each file. Matches, warnings and serving entries stay.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

vi.mock("../apps/server/src/media-probe.js", async original => ({ ...await original<object>(),
  probeMedia: async () => ({ summary: { durationMs: 1_500_000, videoCodec: "h264", audioTracks: [] }, detail: { durationMs: 1_500_000, streams: [{ index: 0, type: "video" }] } }) }));

const SHOWS = ["Alpha Station", "Beta Harbour"].map((name, index) => ({ kind: "series", name, year: 2001, provider: "tmdb", externalId: String(index + 1) }));
const FILM = { kind: "movie", name: "Arrival", year: 2016, provider: "tmdb", externalId: "329865" };
const EPISODES = Array.from({ length: 60 }, (_, index) => ({ season: 1, episode: index + 1, title: `Chapter ${index + 1}` }));
const key = (episode: number) => `S01E${String(episode).padStart(2, "0")}`;
const episode = (show: string, number: number) => `${show} (2001)/Season 1/${show} - ${key(number)}.mkv`;

let dir: string, kernel: Kernel, library: string, headers: Record<string, string>, address: string;
let series: Map<string, Record<string, unknown>>, recorded: Array<{ seriesId: string; keys: string[] }>, lists: number, served: Array<{ path: string; itemKey: string }>;
let onRecord: (keys: string[]) => Promise<void>, failServing: (itemKey: string) => boolean;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "tantalar-scan-batch-")));
  series = new Map();
  recorded = []; served = []; lists = 0;
  onRecord = async () => {}; failServing = () => false;
  kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false }, plugins: { requiredCapabilities: [] },
    database: { dialect: "sqlite", sqlite: { path: join(dir, "kernel.db") } } } });
  const provide = (name: string, invoke: (operation: string, payload: any) => Promise<unknown>) =>
    kernel.container.register({ pluginId: name, capability: `dev.tantalar.capability.${name}`, invoke });
  provide("metadata-provider", async (operation, payload) => {
    if (operation === "search") return { candidates: [...SHOWS, FILM].filter(item => item.name === payload.query) };
    const found = [...SHOWS, FILM].find(item => item.externalId === payload.externalId)!;
    return { found: true, metadata: found, episodes: found.kind === "series" ? EPISODES : [] };
  });
  provide("automation.series", async (operation, payload) => {
    if (operation === "list-series") { lists++; return { series: [...series.values()] }; }
    if (operation === "get-series") return { ...series.get(payload.seriesId), episodes: EPISODES.map(entry => ({ ...entry, episodeKey: key(entry.episode) })) };
    if (operation === "add-series") {
      const seriesId = `series-${payload.externalId}`;
      series.set(seriesId, { seriesId, name: payload.name, provider: payload.provider, externalId: payload.externalId });
      return { seriesId };
    }
    if (operation !== "mark-acquired") return {};
    const keys = payload.episodeKeys ?? [payload.episodeKey];
    await onRecord(keys);
    recorded.push({ seriesId: payload.seriesId, keys });
    return { marked: true };
  });
  provide("automation.movies", async operation => operation === "list-movies" ? { movies: [] } : { movieId: "movie-arrival" });
  provide("serving", async (operation, payload) => {
    if (operation !== "register-entry" && operation !== "register-scan-entry") return {};
    if (failServing(payload.itemKey)) throw new Error("serving unavailable");
    const row = await kernel.db.selectFrom("media_catalog").select("path").where("fileId", "=", payload.fileId).executeTakeFirstOrThrow();
    served.push({ path: row.path.slice(library.length + 1), itemKey: payload.itemKey });
    return { registered: payload.fileId };
  });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken, "content-type": "application/json" };
  library = join(dir, "tv");
  await mkdir(library);
});
afterEach(async () => { await kernel.shutdown(); await rm(dir, { recursive: true, force: true }); });

let id = "";
async function scan(files: string[], kind: "series" | "mixed" = "series") {
  for (const path of files) {
    await mkdir(dirname(join(library, path)), { recursive: true });
    await writeFile(join(library, path), "video bytes");
  }
  if (files.length) {
    id = (await new LibraryRepository(kernel.db).create({ name: "TV", rootPath: library, kind })).id;
  }
  const response = await fetch(`${address}/api/v1/libraries/${id}/rescan`, { method: "POST", headers, body: "{}" });
  expect(response.status).toBe(200);
  return await response.json() as { checked: number; errors: string[] };
}
const rows = async () => Object.fromEntries((await kernel.db.selectFrom("media_catalog").select(["path", "itemKey"]).orderBy("path").execute())
  .map(row => [row.path.slice(library.length + 1), row.itemKey]));

describe("a library scan with new episodes", () => {
  it("records each show folder in batches of 50 and lists every file under its episode", async () => {
    const alpha = Array.from({ length: 60 }, (_, index) => episode("Alpha Station", index + 1)), beta = [1, 2].map(number => episode("Beta Harbour", number));
    expect(await scan([...alpha, ...beta])).toMatchObject({ checked: 62, errors: [] });
    expect(recorded.map(entry => [entry.seriesId, entry.keys.length])).toEqual([["series-1", 50], ["series-1", 10], ["series-2", 2]]);
    // Two batches add a show: the list before and after it. The other batch reads the list once.
    expect(lists).toBeLessThanOrEqual(5);
    const saved = await rows();
    expect(saved[alpha[0]!]).toBe("series-1:S01E01");
    expect(saved[alpha[59]!]).toBe("series-1:S01E60");
    expect(saved[beta[1]!]).toBe("series-2:S01E02");
    expect(Object.fromEntries(served.map(entry => [entry.path, entry.itemKey]))).toEqual(saved);
    expect(served).toHaveLength(62);
    // Nothing is new for the next scan.
    recorded = [];
    expect(await scan([])).toMatchObject({ checked: 62, errors: [] });
    expect(recorded).toEqual([]);
  });

  it("keeps a refused episode unmatched and lists it, and records the others", async () => {
    onRecord = async keys => { if (keys.includes("S01E02")) throw new Error("unknown episode S01E02"); };
    const files = [1, 2, 3].map(number => episode("Alpha Station", number));
    expect(await scan(files)).toMatchObject({ checked: 3, errors: [] });
    const saved = await rows();
    expect([saved[files[0]!], saved[files[2]!]]).toEqual(["series-1:S01E01", "series-1:S01E03"]);
    expect(saved[files[1]!]).toMatch(/^existing:/);
    expect(Object.fromEntries(served.map(entry => [entry.path, entry.itemKey]))).toEqual(saved);
  });

  it("leaves a batch that the series did not record for the next scan", async () => {
    onRecord = async () => { throw new Error("series plugin restarting"); };
    const files = [1, 2].map(number => episode("Alpha Station", number));
    expect(await scan(files)).toMatchObject({ checked: 2, errors: [] });
    expect(Object.values(await rows()).every(value => value.startsWith("existing:"))).toBe(true);
    expect(served).toHaveLength(2);
    onRecord = async () => {};
    await scan([]);
    expect(Object.values(await rows())).toEqual(["series-1:S01E01", "series-1:S01E02"]);
  });

  it("names a waiting file that serving did not take, and keeps its match", async () => {
    failServing = itemKey => itemKey === "series-1:S01E02";
    const files = [1, 2, 3].map(number => episode("Alpha Station", number));
    expect(await scan(files)).toMatchObject({ checked: 3, errors: [`${files[1]}: serving unavailable`] });
    expect((await rows())[files[1]!]).toBe("series-1:S01E02");
  });

  it("keeps a manual match that is saved while the episode waits", async () => {
    const files = [1, 2].map(number => episode("Alpha Station", number));
    onRecord = async () => {
      await kernel.db.updateTable("media_catalog").set({ itemKey: "series-9:S09E09" }).where("path", "=", join(library, files[0]!)).execute();
    };
    expect(await scan(files)).toMatchObject({ checked: 2, errors: [] });
    expect(await rows()).toEqual({ [files[0]!]: "series-9:S09E09", [files[1]!]: "series-1:S01E02" });
    expect(Object.fromEntries(served.map(entry => [entry.path, entry.itemKey]))).toEqual(await rows());
  });

  it("matches films and episodes of a mixed library", async () => {
    const files = [episode("Alpha Station", 1), "Arrival (2016)/Arrival (2016).mkv", episode("Beta Harbour", 1)];
    expect(await scan(files, "mixed")).toMatchObject({ checked: 3, errors: [] });
    expect(Object.values(await rows()).sort()).toEqual(["movie-arrival", "series-1:S01E01", "series-2:S01E01"]);
  });
});
