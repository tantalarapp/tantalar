/**
 * Episode resolution and multi-episode files across scan assignment,
 * acquisition, serving and playback. The series and serving providers are the
 * real plugins. Provider titles are public episode titles in TMDB order. The
 * file names use an alternative episode order.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import {
  episodeKeysOf, formatEpisodeKey, isEpisodeItemKey, parseEpisodeItemKey, parseEpisodeKey, seriesOfItemKey,
  type LibraryEntry, type MediaCatalogRecord,
} from "@tantalar/contracts";
import { parseFileEpisodes, resolveFileEpisodes, withoutPart, type ProviderEpisode } from "../apps/server/src/episode-resolution.js";
import { catalogIdentity, identifyCatalogFile, multiEpisode } from "../apps/server/src/catalog-identification.js";
import { groupSeries } from "../apps/server/src/series-groups.js";
import { buildStructure, type EpisodeNode } from "../apps/server/src/jellyfin/catalog.js";
import { createMovieMetadataService } from "../apps/server/src/movie-metadata.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { DEFAULT_HLS_FFMPEG_ARGS } from "../apps/server/src/kernel.js";

const season = (number: number, titles: string[]): ProviderEpisode[] => titles.map((title, index) => ({ season: number, episode: index + 1, title }));
// Lost in TMDB order: the finales of seasons 4 and 6 are one long episode each.
const LOST_4 = season(4, ["The Beginning of the End", "Confirmed Dead", "The Economist", "Eggtown", "The Constant", "The Other Woman",
  "Ji Yeon", "Meet Kevin Johnson", "The Shape of Things to Come", "Something Nice Back Home", "Cabin Fever",
  "There's No Place Like Home (1)", "There's No Place Like Home (2)"]);
const LOST_6 = season(6, ["LA X (1)", "LA X (2)", "What Kate Does", "The Substitute", "Lighthouse", "Sundown", "Dr. Linus", "Recon",
  "Ab Aeterno", "The Package", "Happily Ever After", "Everybody Loves Hugo", "The Last Recruit", "The Candidate", "Across the Sea",
  "What They Died For", "The End"]);
const LOST_1 = season(1, [...Array.from({ length: 22 }, (_, index) => index === 0 ? "Pilot (1)" : index === 1 ? "Pilot (2)" : `Title ${index + 1}`),
  "Exodus (1)", "Exodus (2)"]);
const MODERN_11 = season(11, [...Array.from({ length: 16 }, (_, index) => `Story ${index + 1}`), "Finale (1)", "Finale (2)"]);
const LOST = [LOST_1, LOST_4, LOST_6].flatMap((items, i) => items.map((episode, j) => ({
  ...episode, runtimeMinutes: j === items.length - 1 ? [87, 85, 105][i]! : 43,
})));

const file = (name: string) => parseFileEpisodes(name)!;

describe("episode item keys", () => {
  it("formats, parses and expands single episodes and ranges", () => {
    expect(formatEpisodeKey(6, 1)).toBe("S06E01");
    expect(formatEpisodeKey(6, 1, 2)).toBe("S06E01-E02");
    expect(episodeKeysOf("S06E01-E03")).toEqual(["S06E01", "S06E02", "S06E03"]);
    expect(parseEpisodeItemKey("series-lost:S06E01-E02")).toMatchObject({ seriesId: "series-lost", season: 6, first: 1, last: 2, episodeKeys: ["S06E01", "S06E02"] });
    expect(parseEpisodeItemKey("series-lost:S04E13")).toMatchObject({ seriesId: "series-lost", episodeKey: "S04E13", episodeKeys: ["S04E13"] });
    expect(seriesOfItemKey("series-lost:S06E01-E02")).toBe("series-lost");
    expect(seriesOfItemKey("series-lost:S06E03")).toBe("series-lost");
    expect(isEpisodeItemKey("series-lost:S06E01-E02") && isEpisodeItemKey("series-lost:S6E1")).toBe(true);
  });

  it("rejects reversed, empty, oversized and movie keys", () => {
    for (const key of ["S06E02-E01", "S06E02-E02", "S06E01-E07", "S6E1", "S06E00"]) expect(parseEpisodeKey(key)).toBeNull();
    expect(episodeKeysOf("S06E02-E01")).toEqual([]);
    expect(parseEpisodeItemKey("movie-lost-2004")).toBeNull();
    expect(parseEpisodeItemKey(":S01E01")).toBeNull();
  });
});

describe("episode markers in file names", () => {
  it("reads six multi-episode formats and single files", () => {
    const names = ["Lanterns - S01E01-E02 - Two", "Lanterns - S01E01-02 - Two", "Lanterns.S01E01.S01E02.Two", "Lanterns - S01E01-S01E02 - Two",
      "Lanterns - S01E01+E02 - Two", "Lanterns - S01E01 E02 - Two", "Lanterns - S01E01 - E02 - Two", "Lanterns - S01E01 & E02 - Two", "Lanterns - S01E01E02 - Two"];
    for (const name of names) expect(parseFileEpisodes(name), name).toMatchObject({ season: 1, episodes: [1, 2], tail: "two" });
    expect(parseFileEpisodes("Lanterns - S01E01-E03 - Three")).toMatchObject({ episodes: [1, 2, 3] });
    expect(parseFileEpisodes("Lost - S04E13-14 - There's No Place Like Home - Bluray-1080p")).toMatchObject({ season: 4, episodes: [13, 14], tail: "theresnoplacelikehomebluray1080p" });
    expect(parseFileEpisodes("Lanterns - S01E05-1080p")).toMatchObject({ episodes: [5] });
    expect(parseFileEpisodes("Lanterns.S01E05.Pilot.WEBDL-720p")).toMatchObject({ episodes: [5], tail: "pilotwebdl720p" });
  });

  it("refuses cross-season files, gaps, reversed ranges, packs and a second marker", () => {
    for (const name of ["Lanterns - S01E24-S02E01", "Lanterns - S01E01E03", "Lanterns - S01E03-E01", "Lanterns - S01E01-E09",
      "Lanterns - S01E01 - Recap of S01E05", "Lanterns - No marker"]) expect(parseFileEpisodes(name), name).toBeNull();
  });

  it("never reads a single episode from a name that the scan treats as several", () => {
    const names = ["A S01E01-E02", "A S01E01-02", "A S01E01.S01E02", "A S01E01 S01E03", "A S01E01+E02", "A S01E01 & E02", "A S01E01E02",
      "A S01E01 x S01E02", "A S02E01-S03E01", "A S01E01 E09", "A S01E01", "A S01E01-1080p", "A S01E02 - 2 Parts"];
    for (const name of names) {
      const parsed = parseFileEpisodes(name);
      if (multiEpisode(name)) expect(parsed === null || parsed.episodes.length > 1, name).toBe(true);
    }
    for (const name of ["A 2x01-2x02", "A 2x01x02", "A 2x01 - 3x01"]) expect(multiEpisode(name), name).toBe(true);
    for (const name of ["A 2x01", "A 2x01 1920x1080 x264"]) expect(multiEpisode(name), name).toBe(false);
  });

  it("reads a repeated identical marker as one episode", () => {
    expect(parseFileEpisodes("24 - S01E01 - S01E01")).toMatchObject({ season: 1, episodes: [1], tail: "" });
    expect(parseFileEpisodes("24 - S01E01 - S01E01 - S01E02")).toMatchObject({ episodes: [1, 2] });
    expect(parseFileEpisodes("24 - S01E02 - S01E01")).toBeNull();
  });

  it("reads 2x01 as season 2, episode 1", () => {
    expect(parseFileEpisodes("Breaking Bad - 2x01 - Seven Thirty-Seven")).toMatchObject({ season: 2, episodes: [1], tail: "seventhirtyseven" });
    expect(parseFileEpisodes("breaking_bad.2X01.1920x1080.x264-GRP")).toMatchObject({ season: 2, episodes: [1] });
    for (const name of ["Breaking Bad - 2x01-2x02 - Two", "Breaking Bad 2x01x02 Two", "Breaking.Bad.2x01.2x02.Two", "Breaking Bad - 2x01-02 - Two", "Breaking Bad 2x01+02 Two", "Breaking Bad 2x01&02 Two"]) {
      expect(parseFileEpisodes(name), name).toMatchObject({ season: 2, episodes: [1, 2], tail: "two" });
    }
    expect(parseFileEpisodes("Breaking Bad 2x01 x265")).toMatchObject({ episodes: [1] });
    expect(parseFileEpisodes("Breaking Bad 2x01x265")).toMatchObject({ episodes: [1] });
    for (const name of ["Breaking Bad 2x01 - 3x01", "Breaking Bad 2x01 - Recap of 1x05", "Breaking Bad 2x01+03", "Breaking Bad 4x400m Relay", "Breaking Bad 1920x1080", "Breaking Bad 720x576",
      "Breaking Bad DTS5.1x264", "Breaking Bad 5.1x265", "Breaking Bad 2x1080p", "Breaking Bad 16x9"]) expect(parseFileEpisodes(name), name).toBeNull();
    // The usual form decides when a name has both.
    expect(parseFileEpisodes("Breaking Bad 2x03 S02E01")).toMatchObject({ season: 2, episodes: [1] });
  });

  it("does not take a film title or a resolution for an episode", () => {
    const show = { title: "Breaking Bad", kind: "series", episodeKey: "S02E01" };
    expect(catalogIdentity("/tv/Breaking Bad - 2x01.mkv", "", "series")).toEqual(show);
    expect(catalogIdentity("/media/Breaking Bad - 2x01.mkv", "", "mixed")).toEqual(show);
    for (const kind of ["movie", "mixed"] as const) {
      expect(catalogIdentity("/films/10x10 (2018).mkv", "", kind)).toEqual({ title: "10x10", kind: "movie", year: 2018 });
      expect(catalogIdentity("/films/24x36 A Movie About Movie Posters (2016).mkv", "", kind)).toMatchObject({ kind: "movie", year: 2016 });
      expect(catalogIdentity("/films/Heat (1995) 1920x1080 DTS5.1x264.mkv", "", kind)).toEqual({ title: "Heat", kind: "movie", year: 1995 });
    }
  });

  it("removes part suffixes from provider titles", () => {
    expect(withoutPart("There's No Place Like Home (2)")).toBe("There's No Place Like Home");
    expect(withoutPart("The Gift, Part 2")).toBe("The Gift");
    expect(withoutPart("Catch-22")).toBe("Catch-22");
  });
});

describe("resolving file episodes against saved metadata", () => {
  it("assigns real ranges by number when every episode exists", () => {
    expect(resolveFileEpisodes(file("Lost - S06E01-02 - LA X - Bluray-1080p"), LOST)).toEqual(
      { status: "resolved", basis: "number", episodeKey: "S06E01-E02", episodeKeys: ["S06E01", "S06E02"] });
    expect(resolveFileEpisodes(file("Modern Family - S11E17-18 - Finale"), MODERN_11)).toMatchObject(
      { status: "resolved", basis: "number", episodeKey: "S11E17-E18" });
  });

  it("leaves a range intact when a stale list has only the first matching title", () => {
    const harbour = season(2, ["First Day", "The Long Night"]);
    const marker = file("Harbour - S02E02-E03 - The Long Night + The Morning After - WEBDL-1080p");
    expect(resolveFileEpisodes(marker, harbour)).toMatchObject({ status: "unresolved", missing: true });
    expect(resolveFileEpisodes(file("Harbour - S02E02-E03 - The Long Night"), harbour)).toMatchObject({ status: "unresolved" });
  });

  it("requires a long provider runtime and a matching probe for a combined finale", () => {
    const marker = file("Lost - S06E17-18 - The End");
    expect(resolveFileEpisodes(marker, LOST)).toMatchObject({ status: "unresolved" });
    expect(resolveFileEpisodes(marker, LOST, "", 42 * 60_000)).toMatchObject({ status: "unresolved" });
    expect(resolveFileEpisodes(marker, LOST.map(e => ({ ...e, runtimeMinutes: 43 })), "", 43 * 60_000))
      .toMatchObject({ status: "unresolved" });
  });

  it("does not use a release tag to move a file to another episode", () => {
    const episodes = season(1, ["Fresh Start", "Proper", "Extended"]);
    expect(resolveFileEpisodes(file("Show.S01E01.PROPER.720p.HDTV"), episodes)).toMatchObject({ episodeKey: "S01E01" });
  });

  it("places an alternative order only with title evidence", () => {
    // The file's episodes 13 and 14 are the second half of one long TMDB episode.
    expect(resolveFileEpisodes(file("Lost - S04E13-14 - There's No Place Like Home - Bluray-1080p"), LOST, "", 84 * 60_000)).toEqual(
      { status: "resolved", basis: "title", episodeKey: "S04E13", episodeKeys: ["S04E13"] });
    expect(resolveFileEpisodes(file("Lost - S06E17-18 - The End - Bluray-1080p"), LOST, "", 105 * 60_000)).toMatchObject(
      { status: "resolved", basis: "title", episodeKey: "S06E17" });
    expect(resolveFileEpisodes(file("Lost - S01E24-25 - Exodus"), LOST, "", 87 * 60_000)).toMatchObject({ status: "resolved", basis: "title", episodeKey: "S01E24" });
  });

  it("leaves untitled and contradicting files unresolved", () => {
    expect(resolveFileEpisodes(file("Lost - S06E17-18 - 0p BluRay"), LOST)).toMatchObject({ status: "unresolved", missing: true });
    expect(resolveFileEpisodes(file("Lost - S01E25 - 0p BluRay"), LOST)).toMatchObject({ status: "unresolved", missing: true });
    // The short title LA X gives no distinctive evidence. Both numbered episodes exist.
    expect(resolveFileEpisodes(file("Lost - S06E02-03 - LA X"), LOST)).toMatchObject({ status: "resolved", basis: "number" });
    expect(resolveFileEpisodes(file("Lost - S06E03-04 - The Substitute"), LOST)).toMatchObject({ status: "unresolved" });
    // A range whose numbers do not exist and whose title is elsewhere is not moved.
    expect(resolveFileEpisodes(file("Lost - S06E18-19 - Recon"), LOST)).toMatchObject({ status: "unresolved", missing: true });
    // Several possible titles for a missing number.
    expect(resolveFileEpisodes(file("Lost - S01E25 - Exodus"), LOST)).toMatchObject({ status: "unresolved", missing: true });
  });

  it("keeps single files on their number unless the title names one other episode", () => {
    expect(resolveFileEpisodes(file("Lost - S06E03 - What Kate Does"), LOST)).toMatchObject({ basis: "number", episodeKey: "S06E03" });
    expect(resolveFileEpisodes(file("Lost - S06E03 - WEBDL-1080p"), LOST)).toMatchObject({ basis: "number", episodeKey: "S06E03" });
    expect(resolveFileEpisodes(file("Lost - S06E03 - Lighthouse"), LOST)).toMatchObject({ basis: "title", episodeKey: "S06E05" });
    // A shorter title that another title extends is not evidence.
    const blacklist = season(7, ["Louis T. Steinhil (1)", "Louis T. Steinhil: Conclusion (2)", "Les Fleurs du Mal"]);
    expect(resolveFileEpisodes(file("The Blacklist - S07E02 - Louis T. Steinhil- The Conclusion (2)"), blacklist)).toMatchObject({ basis: "number", episodeKey: "S07E02" });
    // A whole season in another order moves one file at a time, each on its own title.
    const superstore = season(2, ["Olympics", "Strike", "Back to Work", "Guns, Pills and Birds"]);
    expect(resolveFileEpisodes(file("Superstore - S02E01 - Strike WEBRip-1080p"), superstore)).toMatchObject({ basis: "title", episodeKey: "S02E02" });
    expect(resolveFileEpisodes(file("Superstore - S02E04 - Spokesman Scandal WEBRip-1080p"), superstore)).toMatchObject({ basis: "number", episodeKey: "S02E04" });
    // A generic numbered title cannot be contradicted.
    expect(resolveFileEpisodes(file("Modern Family - S11E03 - Finale"), MODERN_11)).toMatchObject({ status: "unresolved" });
    // The show name before the episode title is allowed.
    expect(resolveFileEpisodes(file("Lost - S06E18 - Lost The End"), LOST, "Lost")).toMatchObject({ basis: "title", episodeKey: "S06E17" });
    // A single file whose missing number has two titled parts is not guessed.
    expect(resolveFileEpisodes(file("Lost - S04E14 - There's No Place Like Home"), LOST)).toMatchObject({ status: "unresolved", missing: true });
  });
});

describe("scan assignment of multi-episode files with the real series plugin", () => {
  const policy = { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 };
  const SERIES = "dev.tantalar.capability.automation.series";
  let db: Kysely<Db>;
  let container: ServiceContainer;
  let supervisor: Supervisor;
  let catalog: MediaCatalogRepository;
  let libraryId: string;
  const root = "/srv/tv";
  const shows = {
    Lost: { kind: "series", name: "Lost", externalId: "4607", provider: "tmdb", year: 2004 },
    "Modern Family": { kind: "series", name: "Modern Family", externalId: "1421", provider: "tmdb", year: 2009 },
  } as const;
  const episodes: Record<string, ProviderEpisode[]> = { "4607": LOST, "1421": MODERN_11 };
  const series = (operation: string, payload: Record<string, unknown> = {}) => container.resolve(SERIES).invoke(operation, payload) as Promise<any>;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-episodes-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    container = new ServiceContainer();
    for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"]) container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async (operation, payload) => {
      if (operation === "search") return { candidates: [shows[payload.query as keyof typeof shows]].filter(Boolean) };
      const show = Object.values(shows).find(item => item.externalId === payload.externalId)!;
      return { found: true, metadata: show, episodes: episodes[show.externalId] };
    } });
    supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000), restartPolicy: policy, healthIntervalMs: 500,
      resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/series/dist/plugin.js")] }) });
    const runtime = await supervisor.mount({ id: "dev.tantalar.plugin.series", version: "0.1.0", protocolVersion: 1, provides: [SERIES],
      requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"], subscriptions: [], entry: { command: "node plugin.js" } }, {});
    expect(runtime.state).toBe("healthy");
    catalog = new MediaCatalogRepository(db);
    libraryId = (await new LibraryRepository(db).create({ name: "TV", rootPath: root, kind: "series" })).id;
  });
  afterAll(async () => { try { await supervisor.stopAll(); await db.destroy(); } finally { cleanupTempDirectories(); } });
  beforeEach(async () => { await db.deleteFrom("media_catalog").execute(); });

  let hash = 0;
  const scan = async (relative: string, durationMs?: number) => {
    const path = `${root}/${relative}`;
    const row = (await catalog.put({ libraryId, itemKey: `existing:${relative}`, versionId: "default", path, quality: "1080p", method: "existing",
      sourceHash: (++hash).toString(16).padStart(64, "0") })).record as MediaCatalogRecord;
    const result = await identifyCatalogFile(container, path, libraryId, "series", { db, fileId: row.fileId, itemKey: row.itemKey, root, durationMs })
      .catch((error: Error & { statusCode?: number }) => error);
    const saved = await db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", row.fileId).executeTakeFirstOrThrow();
    return { result, itemKey: saved.itemKey };
  };
  const acquired = async (id: string) => ((await series("get-series", { seriesId: id })).acquiredEpisodeKeys as string[]).sort();

  it("records a range for real multi-episode files and marks every episode", async () => {
    expect(await scan("Lost/Season 6/Lost - S06E01-02 - LA X - Bluray-1080p.mkv")).toEqual({ result: "series-lost:S06E01-E02", itemKey: "series-lost:S06E01-E02" });
    expect(await scan("Modern Family/Season 11/Modern Family - S11E17-18 - Finale - WEBDL-1080p.mkv"))
      .toEqual({ result: "series-modern-family:S11E17-E18", itemKey: "series-modern-family:S11E17-E18" });
    expect(await acquired("series-lost")).toEqual(["S06E01", "S06E02"]);
    expect(await acquired("series-modern-family")).toEqual(["S11E17", "S11E18"]);
    // Neither episode of a range is wanted again.
    const wanted = (await series("wanted", {})).wanted as Array<{ seriesId: string; episodeKey: string }>;
    expect(await series("set-monitor-mode", { seriesId: "series-modern-family", monitorMode: "all" })).toMatchObject({ monitored: true });
    const after = ((await series("wanted", {})).wanted as Array<{ seriesId: string; episodeKey: string }>).filter(item => item.seriesId === "series-modern-family");
    expect(wanted.filter(item => item.seriesId === "series-modern-family")).toEqual([]);
    expect(after.map(item => item.episodeKey)).not.toContain("S11E17");
    expect(after.map(item => item.episodeKey)).not.toContain("S11E18");
    expect(after).toHaveLength(16);
  });

  it("places alternative-order finales on the one provider episode they hold", async () => {
    expect(await scan("Lost/Season 4/Lost - S04E13-14 - There's No Place Like Home - Bluray-1080p.mkv", 84 * 60_000)).toEqual({ result: "series-lost:S04E13", itemKey: "series-lost:S04E13" });
    expect(await scan("Lost/Season 6/Lost - S06E17-18 - The End - Bluray-1080p.mkv", 105 * 60_000)).toEqual({ result: "series-lost:S06E17", itemKey: "series-lost:S06E17" });
    expect(await acquired("series-lost")).toEqual(["S04E13", "S06E01", "S06E02", "S06E17"]);
  });

  it("keeps ordinary single files on their number and leaves unplaceable files unmatched without a partial mark", async () => {
    expect(await scan("Lost/Season 6/Lost - S06E03 - What Kate Does - Bluray-1080p.mkv")).toMatchObject({ itemKey: "series-lost:S06E03" });
    expect(await scan("Lost/Season 6/Lost - S06E03 - S06E03.mkv")).toMatchObject({ itemKey: "series-lost:S06E03" });
    const before = await acquired("series-lost");
    const untitled = await scan("Lost/Season 1/Lost - S01E24-25 - 0p BluRay.mkv");
    expect(untitled.itemKey).toBe("existing:Lost/Season 1/Lost - S01E24-25 - 0p BluRay.mkv");
    expect(untitled.result).toMatchObject({ statusCode: 409, message: expect.stringMatching(/^Lost: The saved metadata has no episode S01E24-E25\./) });
    const missing = await scan("Lost/Season 1/Lost - S01E25 - 0p BluRay.mkv");
    expect(missing.result).toMatchObject({ statusCode: 409, message: "Lost has no episode S01E25 in its saved metadata. Refresh the series or identify the file manually" });
    expect(await scan("Lost/Season 1/Lost - S01E01E03 - Pilot.mkv")).toMatchObject({ result: null, itemKey: "existing:Lost/Season 1/Lost - S01E01E03 - Pilot.mkv" });
    expect(await acquired("series-lost")).toEqual([...before].sort());
  });

  it("marks all episodes of a range or none in the plugin", async () => {
    const before = await acquired("series-lost");
    await expect(series("mark-acquired", { seriesId: "series-lost", episodeKeys: ["S06E04", "S06E18"] })).rejects.toThrow("unknown episode S06E18");
    expect(await acquired("series-lost")).toEqual(before);
    expect(await series("mark-acquired", { seriesId: "series-lost", episodeKeys: ["S06E04", "S06E05"] })).toMatchObject({ marked: true });
    expect(await acquired("series-lost")).toEqual([...before, "S06E04", "S06E05"].sort());
  });

  it("matches files that name their episode as 6x01", async () => {
    expect(await scan("Lost/Season 6/Lost - 6x03.mkv")).toEqual({ result: "series-lost:S06E03", itemKey: "series-lost:S06E03" });
    expect(await scan("Lost/Season 6/Lost - 6x01-6x02 - LA X.mkv")).toEqual({ result: "series-lost:S06E01-E02", itemKey: "series-lost:S06E01-E02" });
  });
});

describe("multi-episode files in serving and playback", () => {
  const item = (fileId: string, itemKey: string) => ({ fileId, itemKey, kind: "series", title: "Lost" });

  it("groups a range with its show and orders it by its first episode", () => {
    const [group, ...rest] = groupSeries([item("e3", "series-lost:S06E03"), item("e1", "series-lost:S06E01-E02"), item("e17", "series-lost:S06E17")], new Map());
    expect(rest).toEqual([]);
    expect(group!.members.map(member => [member.item.fileId, member.episode, member.episodeEnd])).toEqual([["e1", 1, 2], ["e3", 3, undefined], ["e17", 17, undefined]]);
  });

  it("gives Jellyfin clients the first and last episode of a range", async () => {
    const record = (fileId: string, itemKey: string, path: string) => ({ fileId, libraryId: "tv", itemKey, versionId: "default", path,
      quality: "1080p", method: "existing", sourceHash: fileId.padStart(64, "0"), importedAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z" });
    const structure = await buildStructure("key", {
      libraries: async () => [{ id: "tv", name: "TV", rootPath: "/srv/tv", kind: "series", enabled: true, createdAt: "2026-12-16T00:00:00.000Z" } as never],
      catalog: async () => [record("a", "series-lost:S06E01-E02", "/srv/tv/Lost/Lost - S06E01-02 - LA X.mkv"), record("b", "series-lost:S06E03", "/srv/tv/Lost/Lost - S06E03.mkv")],
      serving: () => null,
      probe: () => undefined,
    });
    const episodesOf = [...structure.byId.values()].filter((node): node is EpisodeNode => node.type === "Episode");
    expect(episodesOf.map(node => [node.itemKey, node.season.number, node.episodeNumber, node.episodeNumberEnd]).sort()).toEqual([
      ["series-lost:S06E01-E02", 6, 1, 2], ["series-lost:S06E03", 6, 3, undefined]]);
    expect(new Set(episodesOf.map(node => node.season.series.id)).size).toBe(1);
  });

  it("shows every title and the total runtime of a range", async () => {
    const container = new ServiceContainer();
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async () => ({
      seriesId: "series-lost", name: "Lost", episodes: [
        { episodeKey: "S06E01", title: "LA X (1)", runtimeMinutes: 43 }, { episodeKey: "S06E02", title: "LA X (2)", runtimeMinutes: 42 },
        { episodeKey: "S06E03", title: "What Kate Does", runtimeMinutes: 43 }],
    }) });
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async () => ({ found: false }) });
    const enriched = await createMovieMetadataService(container).enrichItems([item("a", "series-lost:S06E01-E02"), item("b", "series-lost:S06E03")]) as Array<Record<string, any>>;
    expect(enriched[0]!.episode).toMatchObject({ episodeKey: "S06E01-E02", title: "LA X (1) / LA X (2)", runtimeMinutes: 85 });
    expect(enriched[1]!.episode).toMatchObject({ episodeKey: "S06E03", title: "What Kate Does", runtimeMinutes: 43 });
  });

  describe("serving plugin", () => {
    const ID = "dev.tantalar.plugin.serving", CAP = "dev.tantalar.capability.serving";
    let db: Kysely<Db>;
    let supervisor: Supervisor;
    const container = new ServiceContainer();
    const invoke = (operation: string, payload: Record<string, unknown> = {}) => container.resolve(CAP).invoke(operation, payload) as Promise<any>;
    const entry = (fileId: string, itemKey: string) => invoke("register-entry", {
      fileId, itemKey, versionId: "default", title: "Lost", kind: "series", libraryId: "main", container: "mp4", videoCodec: "h264",
      audioCodec: "aac", sizeBytes: 1000, height: 1080, durationMs: 600_000, subtitles: [],
    } satisfies Partial<LibraryEntry> & Record<string, unknown>);

    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), "tantalar-episode-serving-"));
      db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
      await migrate(db);
      for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"]) container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
      supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
        restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10000, maxRestartsInWindow: 5 },
        healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
      await supervisor.mount({ id: ID, version: "0.1.0", protocolVersion: 1, provides: [CAP],
        requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"], subscriptions: [], entry: { command: "node plugin.js" } },
      { stateFile: join(dir, "state.json"), ffmpegArgs: DEFAULT_HLS_FFMPEG_ARGS });
      await entry("range", "series-lost:S06E01-E02");
      await entry("range-alt", "series-lost:S06E01-E02");
      await entry("single", "series-lost:S06E01");
      await entry("next", "series-lost:S06E03");
      await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
    });
    afterAll(async () => { try { await supervisor.stopAll(); await db.destroy(); } finally { cleanupTempDirectories(); } });

    it("keeps one show card and marks a range watched with all of its files only", async () => {
      const home = await invoke("browse", { userId: "viewer", view: "home", limit: 10 }) as { titleTotals: Record<string, number> };
      expect(home.titleTotals.series).toBe(1);
      await invoke("set-watched", { userId: "viewer", fileId: "range", watched: true });
      const items = new Map(((await invoke("browse", { userId: "viewer" })).items as Array<{ fileId: string; watched: boolean }>).map(row => [row.fileId, row.watched]));
      expect(Object.fromEntries(items)).toEqual({ range: true, "range-alt": true, single: false, next: false });
    });
  });
});
