import { beforeEach, describe, expect, it, vi } from "vitest";
import { localEpisodeKey } from "../apps/server/src/catalog-identification.js";
import { localEpisode } from "../apps/server/src/local-title.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { refreshManagedMetadata } from "../apps/server/src/managed-metadata-refresh.js";
import { seriesSnapshot } from "../plugins/metadata-tmdb-tvdb/src/tmdb.js";

// Runs the real plugin code in this process.
type Handler = (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
type Plugin = { mount(ctx: unknown): Promise<void> | void; handlers: Record<string, Handler> };
const captured = vi.hoisted(() => ({ plugins: [] as unknown[] }));
vi.mock("@tantalar/plugin-sdk", async (original) => ({
  ...(await original() as object),
  runPlugin: (plugin: unknown) => { captured.plugins.push(plugin); },
}));

const SERIES = "dev.tantalar.capability.automation.series";
const context = (config: Record<string, unknown> = {}) => {
  const docs = new Map<string, unknown>();
  return { config, emit: async () => {}, log: () => {}, invoke: async () => ({}),
    storage: { get: async (key: string) => docs.has(key) ? { doc: structuredClone(docs.get(key)) } : null,
      put: async (key: string, doc: unknown) => { docs.set(key, structuredClone(doc)); } } };
};

let series: Handler;
beforeEach(async () => {
  vi.resetModules();
  captured.plugins.length = 0;
  await import("../plugins/series/src/plugin.js");
  const plugin = captured.plugins[0] as Plugin;
  await plugin.mount(context());
  series = plugin.handlers[SERIES]!;
});

describe("series records", () => {
  it("keeps episode 1001 of a long season", async () => {
    const { seriesId } = await series("add-series", { name: "Long Anime", provider: "tmdb", externalId: "tmdb-3", monitorMode: "all",
      episodes: [999, 1000, 1001, 1002].map(episode => ({ season: 1, episode, airDate: "2020-01-01" })) }) as { seriesId: string };
    const record = await series("get-series", { seriesId }) as { episodes: Array<{ episodeKey: string }> };
    expect(record.episodes.map(item => item.episodeKey)).toEqual(["S01E999", "S01E1000", "S01E1001", "S01E1002"]);
    // A manual match can add a local episode with such a number too.
    await series("mark-acquired", { seriesId, episodeKey: "S01E1003", localEpisodes: [{ episodeKey: "S01E1003", title: "Extra" }] });
    expect(((await series("get-series", { seriesId })) as { acquiredEpisodeKeys: string[] }).acquiredEpisodeKeys).toEqual(["S01E1003"]);
    expect(localEpisodeKey("S01E1003")).toBe(true);
    expect(localEpisode("S01E1003")).toEqual({ season: 1, episode: 1003 });
  });
});

describe("country of a show", () => {
  it("is saved by the next metadata refresh and stays after a restart", async () => {
    const ctx = context(), container = new ServiceContainer();
    const start = async () => {
      vi.resetModules();
      captured.plugins.length = 0;
      await import("../plugins/series/src/plugin.js");
      const plugin = captured.plugins[0] as Plugin;
      await plugin.mount(ctx);
      return plugin.handlers[SERIES]!;
    };
    series = await start();
    container.register({ pluginId: "series", capability: SERIES, invoke: (operation, payload) => series(operation, payload) });
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async () => ({ found: true, episodes: [{ season: 1, episode: 1 }],
      metadata: seriesSnapshot({ id: 2316, name: "The Office", first_air_date: "2005-03-24", origin_country: ["US"] },
        { externalId: "tmdb-2316", locale: "en-US", fetchedAt: "2026-12-25T00:00:00.000Z", source: "direct" }) }) });
    const country = async (seriesId: string) => (await series("get-series", { seriesId }) as { originCountry?: string[] }).originCountry;
    // An older version saved no country.
    const { seriesId } = await series("add-series", { name: "The Office", provider: "tmdb", externalId: "tmdb-2316", episodes: [{ season: 1, episode: 1 }] }) as { seriesId: string };
    expect(await country(seriesId)).toBeUndefined();
    await refreshManagedMetadata(container, "series", seriesId);
    expect(await country(seriesId)).toEqual(["US"]);
    series = await start();
    expect(await country(seriesId)).toEqual(["US"]);
  });
});

describe("removed titles", () => {
  it.each([
    ["series", { name: "Return" }, { episodes: [{ season: 1, episode: 1 }] }],
    ["movies", { title: "Return", year: 2001 }, {}],
  ] as const)("recognises the same title after a restart of the %s plugin", async (kind, name, extra) => {
    const ctx = context();
    const start = async () => {
      vi.resetModules();
      captured.plugins.length = 0;
      if (kind === "series") await import("../plugins/series/src/plugin.js"); else await import("../plugins/movies/src/plugin.js");
      const plugin = captured.plugins[0] as Plugin;
      await plugin.mount(ctx);
      return plugin.handlers[`dev.tantalar.capability.automation.${kind}`]!;
    };
    const one = kind === "series" ? "series" : "movie", field = `${one}Id`;
    const add = async (invoke: Handler, externalId: string) => await invoke(`add-${one}`, { ...name, ...extra, provider: "tmdb", externalId }) as Record<string, unknown>;
    let invoke = await start();
    const first = await add(invoke, "tmdb-1");
    expect(first.returned).toBeUndefined();
    await invoke(`delete-${one}`, { [field]: first[field] });
    invoke = await start();
    const other = await add(invoke, "tmdb-2");
    expect(other).toMatchObject({ created: true });
    expect(other[field]).not.toBe(first[field]);
    expect(other.returned).toBeUndefined();
    expect(await add(invoke, "tmdb-1")).toEqual({ [field]: first[field], created: true, returned: true });
  });
});
