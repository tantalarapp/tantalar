import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository, ReleaseDecisionStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { autoSearchManaged, listManagedWanted, runAutomaticAcquisition, searchManagedReleases } from "../apps/server/src/acquisition/managed-search.js";
import { runUpgradeSearch } from "../apps/server/src/acquisition/upgrade-search.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { QualitySettings } from "../apps/server/src/quality-settings.js";

// Runs the real series plugin in this process, so that the test controls its saved document.
const SERIES = "dev.tantalar.capability.automation.series";
type Handler = (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
const captured = vi.hoisted(() => ({ plugins: [] as unknown[] }));
vi.mock("@tantalar/plugin-sdk", async (original) => ({
  ...(await original() as object),
  runPlugin: (plugin: unknown) => { captured.plugins.push(plugin); },
}));

describe("automatic searches for specials", () => {
  let db: Kysely<Db>, dir: string, container: ServiceContainer, series: Handler, docs: Map<string, any>, asked: string[];
  /** Starts the plugin as a new process does: only the saved document stays. */
  const start = async () => {
    vi.resetModules();
    captured.plugins.length = 0;
    await import("../plugins/series/src/plugin.js");
    const plugin = captured.plugins[0] as { mount(ctx: unknown): Promise<void>; handlers: Record<string, Handler> };
    await plugin.mount({ config: {}, emit: async () => {}, log: () => {}, storage: {
      get: async (key: string) => docs.has(key) ? { doc: structuredClone(docs.get(key)) } : null,
      put: async (key: string, doc: unknown) => { docs.set(key, structuredClone(doc)); },
    } });
    series = plugin.handlers[SERIES]!;
  };
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tantalar-specials-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    docs = new Map();
    asked = [];
    await start();
    container = new ServiceContainer();
    container.register({ pluginId: "series", capability: SERIES, invoke: (operation, payload) => series(operation, payload) });
    container.register({ pluginId: "dev.tantalar.core.configured-indexers", capability: "dev.tantalar.capability.indexer", invoke: async (operation, payload) => {
      if (operation === "status") return { automatic: true };
      if (operation === "search") asked.push(String(payload.query));
      return { releases: [], hasMore: false, remainingInWindow: null };
    } });
  });
  afterEach(async () => { await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

  const stores = () => [new ReleaseDecisionStore(db), new DownloadJobStore(db), new EventBus(db)] as const;
  const show = { name: "Harbour", provider: "tmdb", externalId: "tmdb-1", monitorMode: "missing", minimumAvailability: "released", episodes: [
    { season: 0, episode: 1, airDate: "2020-01-01" }, { season: 1, episode: 1, airDate: "2020-02-01" }, { season: 10, episode: 1, airDate: "2020-03-01" }] };
  const regular = ["Harbour S01E01", "Harbour S10E01"];
  const every = ["Harbour S00E01", ...regular];
  const add = async (extra: object = {}) => (await series("add-series", { ...show, ...extra }) as { seriesId: string }).seriesId;
  const choose = (seriesId: string, searchSpecials: boolean) => series("update-series", { seriesId, searchSpecials });
  const queries = async (search: () => Promise<unknown>) => { asked = []; await search(); return asked.sort(); };
  const scheduled = () => queries(() => runAutomaticAcquisition(container, ...stores()));

  it("leaves out the specials of a series that is monitored already, and still lists them as wanted", async () => {
    const id = await add();
    await start();
    expect(await scheduled()).toEqual(regular);
    expect((await listManagedWanted(container)).map(item => item.episodeKey)).toEqual(["S00E01", "S01E01", "S10E01"]);
    expect((await listManagedWanted(container, undefined, true)).map(item => item.episodeKey)).toEqual(["S01E01", "S10E01"]);
    expect(await series("get-series", { seriesId: id })).toMatchObject({ monitored: true, monitorMode: "missing" });
    expect(await series("missing-episodes", { held: { [id]: [] } })).toMatchObject({ series: { [id]: { episodes: 2, specials: 1 } } });
  });

  it("searches for the specials of only the series that chose it, until the choice is removed", async () => {
    const id = await add();
    await add({ name: "Lantern", externalId: "tmdb-2" });
    await choose(id, true);
    const chosen = [...every, "Lantern S01E01", "Lantern S10E01"];
    expect(await scheduled()).toEqual(chosen);
    // A restart, a metadata refresh, another add and a monitoring change keep the choice.
    await start();
    await series("add-series", { ...show, refresh: true });
    await add();
    await series("set-monitoring", { seriesId: id, monitored: false });
    expect(await scheduled()).toEqual(["Lantern S01E01", "Lantern S10E01"]);
    await series("set-monitoring", { seriesId: id, monitored: true });
    expect(await scheduled()).toEqual(chosen);
    await choose(id, false);
    await start();
    expect(await scheduled()).toEqual([...regular, "Lantern S01E01", "Lantern S10E01"]);
  });

  it("still finds specials when a person starts the search", async () => {
    const id = await add();
    const auto = (filter: object, manual?: boolean) => queries(() => autoSearchManaged(container, ...stores(), undefined, "series", id, filter, { manual }));
    expect(await auto({}, true)).toEqual(every);
    expect(await auto({ episodeKey: "S00E01" }, true)).toEqual(["Harbour S00E01"]);
    expect(await auto({})).toEqual(regular);
    expect(await queries(() => searchManagedReleases(container, stores()[0], "series", id, "interactive", "S00E01"))).toEqual(["Harbour S00E01"]);
  });

  it("upgrades the files of specials only for a series that chose it", async () => {
    const libraryId = (await new LibraryRepository(db).create({ name: "TV", kind: "series", rootPath: dir })).id;
    const id = await add({ destinationLibraryId: libraryId, profile: { name: "hd", preferredQualities: ["1080p", "720p"] } });
    for (const episodeKey of ["S00E01", "S01E01", "S10E01"]) {
      const path = join(dir, `Harbour ${episodeKey}.mkv`);
      writeFileSync(path, episodeKey);
      await new MediaCatalogRepository(db).put({ libraryId, itemKey: `${id}:${episodeKey}`, versionId: "default", path, quality: "720p", method: "existing", sourceHash: episodeKey });
    }
    const [decisions, jobs, bus] = stores();
    const upgrades = () => queries(async () => {
      expect((await runUpgradeSearch(db, container, jobs, decisions, bus, new QualitySettings(db), "run")).counts).toMatchObject({ failed: 0 });
    });
    expect(await upgrades()).toEqual(regular);
    await choose(id, true);
    expect(await upgrades()).toEqual(every);
  });
});
