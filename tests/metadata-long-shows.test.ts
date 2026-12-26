import { beforeEach, describe, expect, it, vi } from "vitest";

// Runs the real plugin code in this process, so that the test controls the transport.
type Handler = (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
type Plugin = { mount(ctx: unknown): Promise<void> | void; handlers: Record<string, Handler> };
const captured = vi.hoisted(() => ({ plugins: [] as unknown[] }));
vi.mock("@tantalar/plugin-sdk", async (original) => ({
  ...(await original() as object),
  runPlugin: (plugin: unknown) => { captured.plugins.push(plugin); },
}));

const METADATA = "dev.tantalar.capability.metadata-provider";
const context = (config: Record<string, unknown> = {}) => {
  const docs = new Map<string, unknown>();
  return { config, emit: async () => {}, log: () => {}, invoke: async () => ({}),
    storage: { get: async (key: string) => docs.has(key) ? { doc: structuredClone(docs.get(key)) } : null,
      put: async (key: string, doc: unknown) => { docs.set(key, structuredClone(doc)); } } };
};

beforeEach(() => {
  vi.resetModules();
  captured.plugins.length = 0;
});

describe("metadata provider", () => {
  const load = async (count: number) => {
    const requested: number[] = [];
    const metadata = await import("../plugins/metadata-tmdb-tvdb/src/plugin.js") as unknown as { setTransport(next: unknown): unknown };
    const plugin = captured.plugins.at(-1) as Plugin;
    metadata.setTransport(async (url: string) => {
      const season = /\/season\/(\d+)/.exec(String(url));
      if (season) requested.push(Number(season[1]));
      const body = season
        ? { id: 9000 + Number(season[1]), season_number: Number(season[1]), episodes: [{ id: 100 + Number(season[1]), season_number: Number(season[1]), episode_number: 1, name: "One", air_date: "2020-01-01" }] }
        : { id: 1667, name: "Late Show", first_air_date: "1975-10-11", status: "Returning Series",
          seasons: Array.from({ length: count }, (_, index) => ({ id: index + 1, season_number: index, episode_count: 1 })) };
      return { status: 200, body: JSON.stringify(body) };
    });
    await plugin.mount(context({ fixtureMode: false, apiKey: "test-key" }));
    const read = async (background: boolean) => {
      requested.length = 0;
      const details = await plugin.handlers[METADATA]!("details", { kind: "series", externalId: "tmdb-1667", name: "Late Show", refresh: true, ...(background ? { background: true } : {}) }) as { found: boolean; episodes: Array<{ season: number }> };
      expect(details.found).toBe(true);
      return { seasons: details.episodes.map(item => item.season), requests: requested.length };
    };
    return read;
  };

  it("returns the newest season of a show with more than 50 seasons", async () => {
    const { seasons } = await (await load(53))(false);
    expect(seasons).toEqual(Array.from({ length: 53 }, (_, season) => season));
  });

  it("keeps the newest seasons and a limited number of requests for a longer show, also in the background", async () => {
    const read = await load(130);
    const { seasons, requests } = await read(true);
    expect(seasons).toEqual(Array.from({ length: 80 }, (_, index) => index + 50));
    expect(requests).toBe(80);
  });
});
