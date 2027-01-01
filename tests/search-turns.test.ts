import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository, PluginDocumentStore, ReleaseDecisionStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { autoSearchManaged, DEFERRED_REASON, runAutomaticAcquisition, searchManagedReleases } from "../apps/server/src/acquisition/managed-search.js";
import { runUpgradeSearch } from "../apps/server/src/acquisition/upgrade-search.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { QualitySettings } from "../apps/server/src/quality-settings.js";

const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const numbered = (count: number, name: string) => Array.from({ length: count }, (_, index) => `${name}-${String(index).padStart(2, "0")}`);

describe("the turns of the scheduled searches", () => {
  let db: Kysely<Db>, dir: string, container: ServiceContainer, asked: string[];
  /** The requests that the indexers still accept, and the titles that they defer. */
  let savedWaits: string[], budget: number, repeated: Set<string>, answers: Record<string, unknown[]>;
  let requests: Array<Record<string, unknown>>, unsuccessful: unknown[];
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tantalar-search-turns-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    container = new ServiceContainer();
    asked = [];
    savedWaits = []; budget = Infinity; repeated = new Set(); answers = {}; requests = []; unsuccessful = [];
    container.register({ pluginId: "dev.tantalar.core.configured-indexers", capability: "dev.tantalar.capability.indexer", invoke: async (operation, payload) => {
      if (operation === "status") return { automatic: true };
      if (operation === "waiting") return { repeatKeys: (payload.items as { repeatKey: string }[]).map(item => item.repeatKey).filter(key => savedWaits.includes(key)) };
      if (operation === "unsuccessful") { unsuccessful.push(payload); return {}; }
      requests.push(payload);
      const query = String(payload.query);
      if (budget <= 0 || repeated.has(query)) return { releases: [], hasMore: false, remainingInWindow: null, deferred: true };
      budget--;
      asked.push(query);
      return { releases: answers[query] ?? [], hasMore: false, remainingInWindow: null };
    } });
  });
  afterEach(async () => { await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

  describe("missing movies", () => {
    interface Movie { availableAt?: string | null; minimumAvailability?: string }
    let movies: Record<string, Movie>;
    beforeEach(() => {
      container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: async (operation, payload) =>
        operation === "scan" ? { wanted: Object.entries(movies).map(([movieId, movie]) => ({ movieId, ...movie })) }
          : { title: payload.movieId, year: 2020, minimumAvailability: "released", ...movies[String(payload.movieId)] } });
    });
    const run = async (limit = 10) => {
      asked = [];
      const result = await runAutomaticAcquisition(container, new ReleaseDecisionStore(db), new DownloadJobStore(db), new EventBus(db),
        limit, undefined, undefined, new PluginDocumentStore(db));
      return { asked: [...asked], result };
    };
    const add = (names: string[], movie: Movie) => { for (const name of names) movies[name] = movie; };

    it("asks the indexers only for titles that can be downloaded now", async () => {
      movies = {};
      add(numbered(30, "a-future"), { availableAt: day(30), minimumAvailability: "released" });
      add(numbered(5, "b-undated"), { availableAt: null, minimumAvailability: "released" });
      add(["c-announced"], { availableAt: day(30), minimumAvailability: "announced" });
      const old = numbered(12, "d-old");
      add(old, { availableAt: "2001-01-01", minimumAvailability: "released" });
      add(["e-no-field"], {});
      const active = "d-old-03";
      await new DownloadJobStore(db).create({ itemKey: active, title: active, source: "usenet", providerPluginId: "client",
        providerJobId: "job-1", sourceRef: `sha256:${"1".repeat(64)}` });
      const first = await run();
      expect(first.asked).toEqual(["c-announced", ...old.filter(name => name !== active)].slice(0, 10));
      expect(first.result).toMatchObject({ eligible: 49, searched: 10, grabbed: 0, failed: 0, skipped: 39 });
      expect((await run()).asked).toEqual([...old.slice(10), "e-no-field"]);
      expect((await run()).asked).toEqual(first.asked);
    });

    it("searches new titles in each run, and gives the other titles their turn", async () => {
      movies = {};
      const old = numbered(20, "a-old"), fresh = numbered(3, "z-new");
      add(old, { availableAt: day(-8), minimumAvailability: "released" });
      add(fresh, { availableAt: day(-1), minimumAvailability: "released" });
      const seen: string[] = [];
      for (let i = 0; i < 3; i++) {
        const { asked: names } = await run();
        expect(names.slice(0, 3)).toEqual(fresh);
        expect(names.length).toBeLessThanOrEqual(10);
        seen.push(...names.slice(3));
      }
      expect(seen).toEqual(old);
    });

    it("never gives more than half of the places to new titles while others wait", async () => {
      movies = {};
      const old = numbered(10, "a-old"), fresh = numbered(12, "z-new");
      add(old, { availableAt: "2001-01-01", minimumAvailability: "released" });
      add(fresh, { availableAt: day(0), minimumAvailability: "released" });
      expect((await run()).asked).toEqual([...fresh.slice(0, 5), ...old.slice(0, 5)]);
      expect((await run()).asked).toEqual([...fresh.slice(5, 10), ...old.slice(5)]);
      expect((await run()).asked).toEqual([...fresh.slice(10), ...old.slice(0, 8)]);
      for (const name of old) delete movies[name];
      expect((await run()).asked).toEqual(fresh.slice(0, 10));
    });
  });

  it("shares single requests across series and gives a new title the next free request after a pause", async () => {
    let scans = 0;
    const shows = ["atlas", "birch", "cedar"];
    const episodes = Array.from({ length: 60 }, (_, i) => ({
      episodeKey: `S01E${String(i + 1).padStart(2, "0")}`, airDate: "2001-01-01",
    }));
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async (operation, payload) => {
      if (operation === "wanted") scans++;
      return operation === "wanted" ? { wanted: shows.flatMap(seriesId => episodes.map(ep => ({ ...ep, seriesId, minimumAvailability: "released" }))) }
        : { name: payload.seriesId, monitored: true, minimumAvailability: "released", episodes };
    } });
    const pass = async (count: number) => {
      scans = 0;
      budget = count;
      asked = [];
      await runAutomaticAcquisition(container, new ReleaseDecisionStore(db), new DownloadJobStore(db), new EventBus(db),
        20, undefined, undefined, new PluginDocumentStore(db));
      expect(scans).toBe(1);
      return asked;
    };
    expect(await pass(1)).toEqual(["atlas S01E01"]);
    expect(await pass(1)).toEqual(["birch S01E01"]);
    expect(await pass(1)).toEqual(["cedar S01E01"]);
    shows.push("zinc");
    expect(await pass(0)).toEqual([]);
    expect(await pass(1)).toEqual(["zinc S01E01"]);
    expect(await pass(4)).toEqual(["atlas S01E02", "birch S01E02", "cedar S01E02", "zinc S01E02"]);
  });

  describe("deferred searches", () => {
    let movies: Record<string, string>, episodes: string[];
    beforeEach(() => {
      movies = {}; episodes = [];
      container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: async (operation, payload) =>
        operation === "scan" ? { wanted: Object.entries(movies).map(([movieId, availableAt]) => ({ movieId, availableAt, minimumAvailability: "released" })) }
          : { title: payload.movieId, year: 2020, monitored: true, minimumAvailability: "released", availableAt: movies[String(payload.movieId)] } });
      container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async operation =>
        operation === "wanted" ? { wanted: episodes.map(episodeKey => ({ seriesId: "show", episodeKey, airDate: "2001-01-01", minimumAvailability: "released" })) }
          : { name: "show", monitored: true, minimumAvailability: "released", episodes: episodes.map(episodeKey => ({ episodeKey, airDate: "2001-01-01" })) } });
    });
    const add = (names: string[], availableAt: string) => { for (const name of names) movies[name] = availableAt; };
    const decisions = () => new ReleaseDecisionStore(db);
    const run = async (requestBudget: number, limit = 10) => {
      asked = []; requests = []; budget = requestBudget;
      const result = await runAutomaticAcquisition(container, decisions(), new DownloadJobStore(db), new EventBus(db),
        limit, undefined, undefined, new PluginDocumentStore(db));
      return { asked: [...asked], result };
    };
    const release = (title: string, indexerId = "indexer-a") => ({ guid: title, title, kind: "torrent", downloadUrl: "magnet:?xt=urn:btih:" + "3".repeat(40),
      sizeBytes: 2_000, publishedAt: "2026-08-26T12:00:00.000Z", seeders: 1, categories: [1000], indexerId });

    it("keeps a newly managed old film ahead of an unsearched backlog across a local pause", async () => {
      add(numbered(250, "a-old"), "2001-01-01");
      await run(3);
      add(["z-added"], "2001-01-01");
      expect((await run(0)).asked).toEqual([]);
      expect((await run(1)).asked).toEqual(["z-added"]);
      expect((await run(1)).asked).toEqual(["a-old-03"]);
    });

    it("keeps the turn of each deferred title and reports no failure and no missing release", async () => {
      const old = numbered(12, "old");
      add(old, "2001-01-01");
      const first = await run(4);
      expect(first.asked).toEqual(old.slice(0, 4));
      expect(first.result).toMatchObject({ searched: 4, failed: 0, skipped: 8, deferred: 8 });
      expect(await run(0)).toMatchObject({ asked: [], result: { searched: 0, failed: 0, skipped: 12 } });
      const events = await new EventBus(db).read({ typePrefix: "dev.tantalar.event.release.decision.recorded" });
      expect(events).toHaveLength(4);
      expect((await run(4)).asked).toEqual(old.slice(4, 8));
      expect((await run(4)).asked).toEqual(old.slice(8));
      expect((await run(4)).asked).toEqual(old.slice(0, 4));
    });

    it("asks for the new titles first, and only once for each place", async () => {
      add(numbered(20, "a-old"), "2001-01-01");
      expect((await run(5)).asked).toEqual(numbered(5, "a-old"));
      add(["z-new"], day(-1));
      expect((await run(3)).asked).toEqual(["z-new", "a-old-05", "a-old-06"]);
      expect(requests[0]?.refusedIndexers).toBeInstanceOf(Set);
      expect(new Set(requests.map(request => request.refusedIndexers)).size).toBe(1);
      // A new title that had a search a short time ago takes no place from the others.
      repeated.add("z-new");
      expect((await run(10)).asked).toEqual(numbered(17, "a-old").slice(7));
    });

    it("continues with series when the indexers defer each movie", async () => {
      add(numbered(40, "a-movie"), "2001-01-01");
      episodes = ["S01E01", "S01E02"];
      for (const name of Object.keys(movies)) repeated.add(name);
      const { asked: names, result } = await run(5);
      expect(names).toEqual(["show S01E01", "show S01E02"]);
      expect(result).toMatchObject({ searched: 2, failed: 0, deferred: 10 });
      repeated.clear();
      expect((await run(3)).asked).toEqual(numbered(3, "a-movie"));
    });

    it("reaches a title that was added behind a list of recently searched titles", async () => {
      const old = numbered(30, "a-old");
      add(old, "2001-01-01");
      for (let i = 0; i < 3; i++) await run(10);
      for (const name of old) repeated.add(name);
      add(["z-added"], "2001-01-01");
      expect((await run(10)).asked).toEqual(["z-added"]);
    });

    it("starts the next round of a kind while the indexers defer the other kind", async () => {
      add(numbered(15, "a-movie"), "2001-01-01");
      episodes = ["S01E01", "S01E02"];
      for (const name of Object.keys(movies)) repeated.add(name);
      for (let i = 0; i < 3; i++) expect((await run(5)).asked).toEqual(["show S01E01", "show S01E02"]);
      repeated.clear();
      expect((await run(5)).asked.filter(name => name.startsWith("a-movie"))).toHaveLength(5);
    });

    it("continues with the old titles when a new title becomes old after a recent search", async () => {
      const old = numbered(20, "a-old");
      add(old, "2001-01-01");
      add(["n-recent"], day(-6));
      expect((await run(30, 20)).asked).toEqual(["n-recent", ...old.slice(0, 19)]);
      repeated.add("n-recent");
      expect((await run(30, 20)).asked).toEqual(["a-old-19"]);
      movies["n-recent"] = day(-8);
      expect((await run(30, 20)).asked).toEqual(old);
    });

    it("continues from the position that an older version saved", async () => {
      add(numbered(6, "old"), "2001-01-01");
      await new PluginDocumentStore(db).put("dev.tantalar.core.jobs", "wanted-cursor", JSON.stringify(["old-02", "default"]));
      expect((await run(10)).asked).toEqual(["old-03", "old-04", "old-05"]);
      expect((await run(2)).asked).toEqual(["old-00", "old-01"]);
    });

    it("keeps the saved position when a person searches before the first scheduled run", async () => {
      add(numbered(6, "old"), "2001-01-01");
      const progress = new PluginDocumentStore(db);
      await progress.put("dev.tantalar.core.jobs", "wanted-cursor", JSON.stringify(["old-02", "default"]));
      budget = 1;
      await autoSearchManaged(container, decisions(), new DownloadJobStore(db), new EventBus(db), undefined, "movie", "old-05", {}, { manual: true, progress });
      expect((await run(10)).asked).toEqual(["old-03", "old-04"]);
      expect((await run(4)).asked).toEqual(["old-00", "old-01", "old-02", "old-05"]);
    });

    it("marks a search that a person started, and gives each search the same key for the item", async () => {
      add(["old"], "2001-01-01");
      await run(1);
      const start = (options = {}) => autoSearchManaged(container, decisions(), new DownloadJobStore(db), new EventBus(db), undefined, "movie", "old", {}, options);
      await start();
      budget = 1;
      await start({ manual: true });
      const repeatKey = JSON.stringify(["old", "default"]);
      expect(requests).toHaveLength(3);
      expect(requests).toMatchObject([{ mode: "automatic", repeatKey }, { repeatKey }, { mode: "automatic", repeatKey, manual: true }]);
      expect(requests[0]).not.toHaveProperty("manual");
      expect(requests[1]).not.toHaveProperty("manual");
      budget = 0;
      expect((await start({ manual: true })).attempts).toMatchObject([{ outcome: "skipped", searched: false, reason: DEFERRED_REASON }]);
      expect((await decisions().listForItem("old"))).toEqual([]);
    });

    it("counts a title that a person searched as a turn of the scheduled search", async () => {
      add(["a", "b"], "2001-01-01");
      budget = 1;
      await autoSearchManaged(container, decisions(), new DownloadJobStore(db), new EventBus(db), undefined, "movie", "a", {},
        { manual: true, progress: new PluginDocumentStore(db) });
      expect((await run(1)).asked).toEqual(["b"]);
    });

    it("names the indexers whose releases did not qualify, for automatic searches only", async () => {
      add(["old"], "2001-01-01");
      answers.old = [release("Another Film 2020 1080p"), release("Another Film 2020 720p", "indexer-b"), release("Other 2020", "indexer-b")];
      expect((await run(1)).result).toMatchObject({ searched: 1, grabbed: 0 });
      expect(unsuccessful).toEqual([{ repeatKey: JSON.stringify(["old", "default"]), indexerIds: ["indexer-a", "indexer-b"] }]);
      unsuccessful = []; budget = 1;
      await searchManagedReleases(container, decisions(), "movie", "old", "interactive");
      expect(requests.at(-1)).not.toHaveProperty("repeatKey");
      expect(unsuccessful).toEqual([]);
      answers.old = [];
      await run(1);
      answers.old = [release("old 2020 1080p")];
      await run(1);
      expect(unsuccessful).toEqual([]);
    });

    it("uses no request for a title that is not available yet", async () => {
      add(["future"], day(30));
      const result = await autoSearchManaged(container, decisions(), new DownloadJobStore(db), new EventBus(db), undefined, "movie", "future");
      expect(result.attempts).toMatchObject([{ outcome: "not-available-yet", searched: false }]);
      expect(requests).toEqual([]);
    });

    it("tells a person that the release search is incomplete", async () => {
      add(["old"], "2001-01-01");
      budget = 0;
      const result = await searchManagedReleases(container, decisions(), "movie", "old", "interactive");
      expect(result).toMatchObject({ deferred: true, failures: [{ reason: "rate_limited", message: expect.stringContaining("Search again later") }] });
    });

    it("uses the answer of another provider, and keeps its failure", async () => {
      add(["old"], "2001-01-01");
      let other: () => unknown = () => ({ releases: [release("old 2020 1080p")] });
      container.register({ pluginId: "other", capability: "dev.tantalar.capability.indexer", invoke: async () => other() });
      budget = 0;
      const search = () => searchManagedReleases(container, decisions(), "movie", "old", "automatic");
      expect(await search()).toMatchObject({ deferred: false, verdict: { winnerGuid: "old 2020 1080p" } });
      other = () => { throw new Error("offline"); };
      expect((await run(0)).result).toMatchObject({ searched: 0, failed: 1, deferred: 1 });
      other = () => ({ releases: [] });
      expect(await search()).toMatchObject({ deferred: true, failures: [] });
    });

    it("asks an indexer of a plugin no more in a run after it refuses, and keeps the turns of the titles", async () => {
      add(numbered(12, "old"), "2001-01-01");
      let calls = 0, left = 2;
      container.register({ pluginId: "other", capability: "dev.tantalar.capability.indexer", invoke: async () => {
        calls++;
        if (left-- <= 0) throw new Error("rate_limited: provider reported rate limiting (HTTP 429)");
        return { releases: [] };
      } });
      const { result } = await run(0);
      expect(calls).toBe(3);
      // The other indexer answered two titles. The rest keep their turn.
      expect(result).toMatchObject({ failed: 0, searched: 2, deferred: 12 });
    });

    it("continues with the healthy indexers while an indexer of a plugin refuses", async () => {
      add(numbered(15, "old"), "2001-01-01");
      container.register({ pluginId: "other", capability: "dev.tantalar.capability.indexer", invoke: async () => { throw new Error("rate_limited: wait"); } });
      const { asked: names, result } = await run(100, 100);
      expect(names).toHaveLength(15);
      expect(result).toMatchObject({ searched: 15, failed: 0 });
    });

    it("stops after ten searches when no download can start", async () => {
      const old = numbered(25, "old");
      add(old, "2001-01-01");
      for (const name of old) answers[name] = [release(`${name} 2020 1080p`)];
      const { asked: names, result } = await run(100, 100);
      expect(names).toHaveLength(10);
      expect(result).toMatchObject({ failed: 10, grabbed: 0 });
    });
  });

  describe("better quality", () => {
    let libraryId: string, title: (id: string) => Promise<Record<string, unknown>>;
    beforeEach(async () => {
      libraryId = (await new LibraryRepository(db).create({ name: "Movies", kind: "movie", rootPath: dir })).id;
      title = async id => ({ title: id, year: 2020, monitored: true, availableAt: "2001-01-01", minimumAvailability: "released",
        destinationLibraryId: libraryId, profile: { name: "hd", preferredQualities: ["1080p", "720p"] } });
      container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies", invoke: async (_, payload) => title(String(payload.movieId)) });
    });
    const add = async (names: string[], quality: string) => {
      for (const name of names) {
        const path = join(dir, `${name}.mkv`);
        writeFileSync(path, name);
        await new MediaCatalogRepository(db).put({ libraryId, itemKey: name, versionId: "default", path, quality, method: "existing", sourceHash: name });
      }
    };
    const run = async () => {
      asked = [];
      const result = await runUpgradeSearch(db, container, new DownloadJobStore(db), new ReleaseDecisionStore(db), new EventBus(db), new QualitySettings(db), "run");
      return { asked: [...asked], ...result };
    };

    it("reaches an upgrade behind ten files waiting after empty searches", async () => {
      await add(numbered(11, "lower"), "720p");
      const ordered = await db.selectFrom("media_catalog").select("itemKey").orderBy("fileId").execute();
      for (const { itemKey } of ordered.slice(0, 10)) {
        repeated.add(itemKey);
        savedWaits.push(JSON.stringify([itemKey, "default"]));
      }
      expect((await run()).asked).toEqual([ordered[10]!.itemKey]);
      expect(requests).toHaveLength(1);
    });

    it("asks the indexers only for files that a release can improve", async () => {
      await add(numbered(30, "best"), "1080p");
      await add(["above"], "2160p");
      await add(["unread"], "unknown");
      const lower = numbered(103, "lower");
      await add(lower, "720p");
      const first = await run();
      expect(first.counts).toEqual({ searched: 100, grabbed: 0, skipped: 132, failed: 0 });
      const second = await run();
      expect(second.counts).toEqual({ searched: 3, grabbed: 0, skipped: 3, failed: 0 });
      expect([...first.asked, ...second.asked].sort()).toEqual([...lower].sort());
      // The next run starts again with the first file.
      expect((await run()).asked).toEqual(first.asked);
    });

    it("keeps deferred files in line without starting a separate missing media search", async () => {
      const lower = numbered(15, "lower");
      await add(lower, "720p");
      title = async id => id === "undefined" ? { wanted: [{ movieId: "z-new", availableAt: day(-1), minimumAvailability: "released" }] }
        : { title: id, year: 2020, monitored: true, availableAt: "2001-01-01", minimumAvailability: "released",
          destinationLibraryId: libraryId, profile: { name: "hd", preferredQualities: ["1080p", "720p"] } };
      budget = 5;
      const first = await run();
      expect(first.asked).not.toContain("z-new");
      expect(first.asked).toHaveLength(5);
      expect(first).toMatchObject({ state: "succeeded", counts: { searched: 5, grabbed: 0, skipped: 15, failed: 0 }, reasons: expect.arrayContaining([DEFERRED_REASON]) });
      budget = 20;
      const second = await run();
      expect(second.asked).toHaveLength(10);
      expect([...first.asked, ...second.asked].sort()).toEqual(lower);
    });

    it("counts a deferred search with a failed provider as failed, not as searched", async () => {
      await add(["movie"], "720p");
      container.register({ pluginId: "other", capability: "dev.tantalar.capability.indexer", invoke: async () => { throw new Error("offline"); } });
      budget = 0;
      expect(await run()).toMatchObject({ state: "blocked", counts: { searched: 0, failed: 1 } });
    });

    it("uses the current quality rules in each run", async () => {
      await add(["movie"], "1080p");
      expect((await run()).asked).toEqual([]);
      const settings = new QualitySettings(db), value = await settings.read();
      value.profiles = value.profiles.map(profile => profile.name === "hd" ? { ...profile, preferredQualities: ["2160p", "1080p"], cutoff: "2160p" } : profile);
      await settings.save(value);
      expect((await run()).asked).toEqual(["movie"]);
    });

    it("stops after ten files when the movie plugin gives no answer", async () => {
      await add(numbered(30, "movie"), "720p");
      title = async () => { throw new Error("The plugin does not answer."); };
      expect((await run()).counts).toEqual({ searched: 0, grabbed: 0, skipped: 0, failed: 10 });
      expect((await run()).counts).toEqual({ searched: 0, grabbed: 0, skipped: 0, failed: 10 });
    });
  });
});
