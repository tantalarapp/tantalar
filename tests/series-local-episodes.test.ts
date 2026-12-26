import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { sql } from "kysely";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { refreshManagedMetadata } from "../apps/server/src/managed-metadata-refresh.js";
import { managedReleaseContext } from "../apps/server/src/acquisition/managed-search.js";
import type { ServiceContainer } from "../apps/server/src/container.js";

// Files of episodes that the provider does not list: three specials and the
// first episode of a later season. The provider lists fewer specials and seasons.

const SERIES = "dev.tantalar.capability.automation.series";
const FILES = {
  spark: "Star Wars Rebels/Specials/Star Wars Rebels - S00E08 - Spark of Rebellion.mkv",
  recon: "Star Wars Rebels/Specials/Star Wars Rebels - S00E09 - Rebels Recon #2- Inside “Droids in Distress”.mkv",
  siege: "Star Wars Rebels/Specials/Star Wars Rebels - S00E12 - The Siege of Lothal.mkv",
  dexter: "Dexter/Season 9/Dexter - S09E01 - Cold Snap - WEBDL-1080p.mkv",
  lost: "Lost/Season 1/Lost - S01E25 - 0p BluRay.mkv",
};
const REBELS_SPECIALS = ["Clone Wars", "Recon", "The Machine in the Ghost", "Art Attack", "Spark of Rebellion", "The Siege of Lothal"];
const episodes = (season: number, titles: string[]) => titles.map((title, index) => ({ season, episode: index + 1, title }));
const dexterEpisodes = () => [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap(season => episodes(season, [`Dexter ${season} A`, `Dexter ${season} B`]));

let kernel: Kernel, root: string, address: string, tvLibrary: string;
let rebels: string, dexter: string, lost: string;
let headers: Record<string, string>;
const fileIds: Record<string, string> = {};

async function start() {
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser(`admin${Date.now()}`, "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken,
    "content-type": "application/json" };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-series-local-"));
  await start();
  const series = kernel.container.resolve(SERIES);
  rebels = (await series.invoke("add-series", { name: "Star Wars Rebels", provider: "tmdb", externalId: "60554", monitored: true,
    episodes: [...episodes(0, REBELS_SPECIALS), ...episodes(1, ["Spark of Rebellion Part 1", "Droids in Distress"])] }) as { seriesId: string }).seriesId;
  dexter = (await series.invoke("add-series", { name: "Dexter", provider: "tmdb", externalId: "1405", monitored: true,
    episodes: dexterEpisodes() }) as { seriesId: string }).seriesId;
  lost = (await series.invoke("add-series", { name: "Lost", provider: "tmdb", externalId: "4607", monitored: true,
    episodes: episodes(1, ["Pilot"]) }) as { seriesId: string }).seriesId;
  const libraryRoot = join(root, "tv");
  tvLibrary = (await new LibraryRepository(kernel.db).create({ name: "TV", rootPath: libraryRoot, kind: "series" })).id;
  for (const [name, file] of Object.entries(FILES)) {
    const path = join(libraryRoot, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, name);
    fileIds[name] = (await new MediaCatalogRepository(kernel.db).put({ libraryId: tvLibrary, itemKey: `existing:${name}`, path,
      quality: "1080p", method: "existing", sourceHash: name })).record.fileId;
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

const match = (kind: string, id: string, file: keyof typeof FILES, episodeKey: string | undefined, allowLocalEpisodes?: unknown) =>
  fetch(`${address}/api/v1/acquisition/managed/${kind}/${id}/match`, { method: "POST", headers,
    body: JSON.stringify({ fileId: fileIds[file], ...(episodeKey ? { episodeKey } : {}), ...(allowLocalEpisodes !== undefined ? { allowLocalEpisodes } : {}) }) });
const row = (file: keyof typeof FILES) => kernel.db.selectFrom("media_catalog").select(["itemKey", "versionId", "updatedAt"])
  .where("fileId", "=", fileIds[file]!).executeTakeFirstOrThrow();
type SeriesRecord = { seasons: number; episodeCount: number; acquiredEpisodeKeys: string[]; episodes: Array<{ episodeKey: string; title?: string; local?: boolean; season: number }> };
const record = async (seriesId: string) => await kernel.container.resolve(SERIES).invoke("get-series", { seriesId }) as SeriesRecord;
const episode = async (seriesId: string, key: string) => (await record(seriesId)).episodes.find(item => item.episodeKey === key);
const wanted = async () => ((await kernel.container.resolve(SERIES).invoke("wanted", {})) as { wanted: Array<{ seriesId: string; episodeKey: string }> }).wanted;

describe("manual series match with local episodes", () => {
  it("keeps the old rejection without the flag and with a false flag", async () => {
    for (const flag of [undefined, false]) {
      const before = await row("dexter");
      const response = await match("series", dexter, "dexter", "S09E01", flag);
      expect(response.status).toBe(409);
      expect((await response.json() as { error: string }).error).toContain("Dexter has no episode S09E01");
      expect(await row("dexter")).toEqual(before);
      expect(await episode(dexter, "S09E01")).toBeUndefined();
    }
  });

  it("adds Dexter S09E01 as one local episode with its file title, and never wants it", async () => {
    const before = await record(dexter);
    const response = await match("series", dexter, "dexter", "S09E01", true);
    expect(response.status).toBe(200);
    // The response shape is the same as a normal match.
    expect(await response.json()).toEqual({ matched: true, itemKey: `${dexter}:S09E01`, versionId: "default", warnings: [] });
    expect((await row("dexter")).itemKey).toBe(`${dexter}:S09E01`);
    const after = await record(dexter);
    expect(after.episodes.find(item => item.episodeKey === "S09E01")).toMatchObject({ season: 9, title: "Cold Snap", local: true });
    // No season of invented episodes, and the provider's episodes are unchanged.
    expect(after.episodes.filter(item => item.season === 9)).toHaveLength(1);
    expect(after.seasons).toBe(before.seasons);
    expect(after.episodes.filter(item => item.episodeKey !== "S09E01")).toEqual(before.episodes);
    expect(after.acquiredEpisodeKeys).toEqual(["S09E01"]);
    expect((await wanted()).filter(item => item.seriesId === dexter).map(item => item.episodeKey)).not.toContain("S09E01");
    await expect(managedReleaseContext(kernel.container, "series", dexter, "S09E01")).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("local episode") });
    const audit = await kernel.db.selectFrom("audit_log").select("detail").where("action", "=", "managed-media.file.matched").executeTakeFirstOrThrow();
    expect(JSON.parse(String(audit.detail))).toMatchObject({ episodeKey: "S09E01", localEpisode: true });
  });

  it("adds Rebels specials S00E08, S00E09 and S00E12 without changing the provider's specials", async () => {
    const provider = (await record(rebels)).episodes;
    for (const [file, key] of [["spark", "S00E08"], ["recon", "S00E09"], ["siege", "S00E12"]] as const) {
      expect((await match("series", rebels, file, key, true)).status).toBe(200);
    }
    const after = await record(rebels);
    expect(after.episodes.filter(item => item.local).map(item => [item.episodeKey, item.title])).toEqual([
      ["S00E08", "Spark of Rebellion"], ["S00E09", "Rebels Recon #2- Inside “Droids in Distress”"], ["S00E12", "The Siege of Lothal"]]);
    expect(after.episodes.filter(item => !item.local)).toEqual(provider);
    expect(after.acquiredEpisodeKeys.sort()).toEqual(["S00E08", "S00E09", "S00E12"]);
    const listed = await fetch(`${address}/api/v1/acquisition/managed/series/${rebels}/episodes?pageSize=100`, { headers });
    const page = await listed.json() as { items: Array<{ episodeKey: string; local?: boolean }> };
    expect(page.items.filter(item => item.local).map(item => item.episodeKey)).toEqual(["S00E08", "S00E09", "S00E12"]);
  });

  it("names the first wanted episode for the release search, with the specials last", async () => {
    const series = kernel.container.resolve(SERIES);
    const { seriesId } = await series.invoke("add-series", { name: "Severance", provider: "tmdb", externalId: "95396", monitored: true, episodes: [
      { season: 0, episode: 1, title: "Special", airDate: "2022-01-01" },
      ...[1, 2, 3].map(number => ({ season: 1, episode: number, title: `Episode ${number}`, airDate: "2022-02-18" })),
      { season: 2, episode: 1, title: "Later", airDate: "2999-01-01" }] }) as { seriesId: string };
    const next = async () => ((await (await fetch(`${address}/api/v1/acquisition/managed/series/${seriesId}`, { headers })).json()) as { item: { wantedEpisodeKey?: string } }).item.wantedEpisodeKey;
    expect(await next()).toBe("S01E01");
    for (const [episodeKey, after] of [["S01E01", "S01E02"], ["S01E02", "S01E03"], ["S01E03", "S00E01"]] as const) {
      await series.invoke("mark-acquired", { seriesId, episodeKey });
      expect(await next()).toBe(after);
    }
    // Nothing is wanted now: the last episode has no release yet.
    await series.invoke("mark-acquired", { seriesId, episodeKey: "S00E01" });
    expect(await next()).toBeUndefined();
  });

  it.each([
    // 7 pm on 24 December in Los Angeles. The episode of 25 December comes tomorrow.
    ["America/Los_Angeles", "2026-12-25T03:00:00Z", undefined],
    // 9 am on 25 December in Sydney.
    ["Australia/Sydney", "2026-12-24T22:00:00Z", "S01E01"],
  ])("opens the release search on an episode that aired on the day of the server in %s", async (zone, now, expected) => {
    const { seriesId } = await kernel.container.resolve(SERIES).invoke("add-series", { name: "Prime Time", provider: "tmdb", externalId: "1", monitored: true,
      episodes: [{ season: 1, episode: 1, title: "Story", airDate: "2026-12-25" }] }) as { seriesId: string };
    const before = process.env.TZ;
    process.env.TZ = zone;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
    try {
      const response = await fetch(`${address}/api/v1/acquisition/managed/series/${seriesId}`, { headers });
      expect(response.status).toBe(200);
      expect((await response.json() as { item: { wantedEpisodeKey?: string } }).item.wantedEpisodeKey).toBe(expected);
    } finally {
      vi.useRealTimers();
      if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
    }
  });

  it("matches a listed key normally and leaves out an unclear title", async () => {
    expect((await match("series", rebels, "siege", "S00E06", true)).status).toBe(200);
    expect(await episode(rebels, "S00E06")).not.toHaveProperty("local");
    expect((await match("series", lost, "lost", "S01E25", true)).status).toBe(200);
    expect(await episode(lost, "S01E25")).not.toHaveProperty("title");
    expect(await episode(lost, "S01E25")).toMatchObject({ local: true });
  });

  it("rejects malformed keys, movies and the wrong library before any series write", async () => {
    const invoke = vi.spyOn(kernel.container.resolve(SERIES), "invoke");
    for (const key of ["S09E00", "S09E001", "S201E01", "S009E01"]) expect((await match("series", dexter, "dexter", key, true)).status).toBe(409);
    expect((await match("series", dexter, "dexter", "S09E01", "yes")).status).toBe(400);
    expect((await match("movie", "movie-x", "dexter", undefined, true)).status).toBe(400);
    expect(invoke.mock.calls.map(([op]) => op)).not.toContain("mark-acquired");
    invoke.mockRestore();
    const other = (await new LibraryRepository(kernel.db).create({ name: "Other", rootPath: join(root, "other"), kind: "series" })).id;
    await kernel.container.resolve(SERIES).invoke("update-series", { seriesId: dexter, destinationLibraryId: other });
    expect((await match("series", dexter, "dexter", "S09E01", true)).status).toBe(409);
    expect(await episode(dexter, "S09E01")).toBeUndefined();
    expect((await row("dexter")).itemKey).toBe("existing:dexter");
  });

  it("adds the local episode for a row that already has the missing key", async () => {
    await kernel.db.updateTable("media_catalog").set({ itemKey: `${dexter}:S09E01` }).where("fileId", "=", fileIds.dexter!).execute();
    expect((await match("series", dexter, "dexter", "S09E01")).status).toBe(409);
    expect((await match("series", dexter, "dexter", "S09E01", true)).status).toBe(200);
    expect(await episode(dexter, "S09E01")).toMatchObject({ local: true, title: "Cold Snap" });
    expect((await row("dexter")).itemKey).toBe(`${dexter}:S09E01`);
  });

  it("keeps the file's previous match and adds nothing when the series write fails", async () => {
    const series = kernel.container.resolve(SERIES);
    const invoke = series.invoke.bind(series);
    vi.spyOn(series, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "mark-acquired") throw new Error("series state unavailable");
      return invoke(operation, payload);
    });
    const before = await row("dexter");
    expect((await match("series", dexter, "dexter", "S09E01", true)).status).toBe(503);
    expect(await row("dexter")).toEqual(before);
    vi.restoreAllMocks();
    expect(await episode(dexter, "S09E01")).toBeUndefined();
  });

  it("reports a local episode only after the series saved it durably", async () => {
    // The store refuses every write of the series plugin.
    for (const event of ["INSERT", "UPDATE"]) {
      await sql.raw(`CREATE TRIGGER refuse_series_${event} BEFORE ${event} ON plugin_documents WHEN NEW.plugin_id = 'dev.tantalar.plugin.series'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`).execute(kernel.db);
    }
    const before = await row("dexter");
    expect((await match("series", dexter, "dexter", "S09E01", true)).status).toBe(503);
    expect(await row("dexter")).toEqual(before);
    expect(await episode(dexter, "S09E01")).toBeUndefined();
    expect((await record(dexter)).acquiredEpisodeKeys).toEqual([]);
    // A normal match keeps the in-memory answer when the store fails, as before.
    expect((await match("series", rebels, "siege", "S00E06", true)).status).toBe(200);
    expect((await record(rebels)).acquiredEpisodeKeys).toEqual(["S00E06"]);
    for (const event of ["INSERT", "UPDATE"]) await sql.raw(`DROP TRIGGER refuse_series_${event}`).execute(kernel.db);
    expect((await match("series", dexter, "dexter", "S09E01", true)).status).toBe(200);
    await kernel.shutdown();
    await start();
    expect(await episode(dexter, "S09E01")).toMatchObject({ local: true });
  });

  it("keeps local episodes through metadata refresh and restart until the provider lists the key", async () => {
    expect((await match("series", dexter, "dexter", "S09E01", true)).status).toBe(200);
    let providerEpisodes = dexterEpisodes();
    const metadata = { invoke: async (operation: string) => {
      if (operation !== "details") throw new Error(`unexpected ${operation}`);
      return { found: true, metadata: { kind: "series", provider: "tmdb", externalId: "1405", name: "Dexter" }, episodes: providerEpisodes };
    } };
    const container = { resolve: (capability: string) => capability === "dev.tantalar.capability.metadata-provider" ? metadata : kernel.container.resolve(capability) } as unknown as ServiceContainer;
    // An ordinary refresh needs no review and keeps the local episode.
    await refreshManagedMetadata(container, "series", dexter);
    expect(await episode(dexter, "S09E01")).toMatchObject({ local: true, title: "Cold Snap" });
    expect((await record(dexter)).acquiredEpisodeKeys).toEqual(["S09E01"]);

    await kernel.shutdown();
    await start();
    expect(await episode(dexter, "S09E01")).toMatchObject({ local: true, title: "Cold Snap" });
    expect((await record(dexter)).acquiredEpisodeKeys).toEqual(["S09E01"]);
    expect((await wanted()).some(item => item.seriesId === dexter && item.episodeKey === "S09E01")).toBe(false);

    // The provider now lists the key. Its metadata replaces the local episode, and the file stays acquired.
    providerEpisodes = [...dexterEpisodes(), { season: 9, episode: 1, title: "Provider Title" }];
    await refreshManagedMetadata(container, "series", dexter);
    expect(await episode(dexter, "S09E01")).toEqual(expect.objectContaining({ title: "Provider Title" }));
    expect(await episode(dexter, "S09E01")).not.toHaveProperty("local");
    expect((await record(dexter)).acquiredEpisodeKeys).toEqual(["S09E01"]);
  });
});
