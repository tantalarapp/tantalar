import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository, PluginDocumentStore, ReleaseDecisionStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { runAutomaticAcquisition } from "../apps/server/src/acquisition/managed-search.js";
import { runUpgradeSearch } from "../apps/server/src/acquisition/upgrade-search.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { QualitySettings } from "../apps/server/src/quality-settings.js";

const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const numbered = (count: number, name: string) => Array.from({ length: count }, (_, index) => `${name}-${String(index).padStart(2, "0")}`);

describe("the turns of the scheduled searches", () => {
  let db: Kysely<Db>, dir: string, container: ServiceContainer, asked: string[];
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tantalar-search-turns-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    container = new ServiceContainer();
    asked = [];
    container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer", invoke: async (_, payload) => {
      asked.push(String(payload.query));
      return { releases: [] };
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

    it("asks the indexers only for files that a release can improve", async () => {
      await add(numbered(30, "best"), "1080p");
      await add(["above"], "2160p");
      await add(["unread"], "unknown");
      const lower = numbered(23, "lower");
      await add(lower, "720p");
      const first = await run();
      expect(first.counts).toEqual({ searched: 20, grabbed: 0, skipped: 52, failed: 0 });
      const second = await run();
      expect(second.counts).toEqual({ searched: 3, grabbed: 0, skipped: 3, failed: 0 });
      expect([...first.asked, ...second.asked].sort()).toEqual(lower);
      // The next run starts again with the first file.
      expect((await run()).asked).toEqual(first.asked);
    });

    it("uses the current quality rules in each run", async () => {
      await add(["movie"], "1080p");
      expect((await run()).asked).toEqual([]);
      const settings = new QualitySettings(db), value = await settings.read();
      value.profiles = value.profiles.map(profile => profile.name === "hd" ? { ...profile, preferredQualities: ["2160p", "1080p"], cutoff: "2160p" } : profile);
      await settings.save(value);
      expect((await run()).asked).toEqual(["movie"]);
    });

    it("stops after the usual number of files when the movie plugin gives no answer", async () => {
      await add(numbered(30, "movie"), "720p");
      title = async () => { throw new Error("The plugin does not answer."); };
      expect((await run()).counts).toEqual({ searched: 0, grabbed: 0, skipped: 0, failed: 20 });
      expect((await run()).counts).toEqual({ searched: 0, grabbed: 0, skipped: 0, failed: 10 });
    });
  });
});
