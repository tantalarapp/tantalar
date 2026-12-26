import { beforeEach, describe, expect, it, vi } from "vitest";
import { representative } from "../apps/server/src/home-discovery.js";
import { buildStructure } from "../apps/server/src/jellyfin/catalog.js";
import { seriesScopeOf } from "../apps/server/src/series-correction.js";
import { groupSeries } from "../apps/server/src/series-groups.js";

type Handler = (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
type Plugin = { mount(ctx: unknown): Promise<void> | void; handlers: Record<string, Handler> };
const captured = vi.hoisted(() => ({ plugins: [] as unknown[] }));
vi.mock("@tantalar/plugin-sdk", async (original) => ({ ...(await original() as object), runPlugin: (plugin: unknown) => { captured.plugins.push(plugin); } }));

const EPISODES = [{ season: 1, episode: 1, title: "Pilot" }, { season: 1, episode: 2, title: "First Date" }];
let shows: unknown;
/** Starts the series plugin with the saved state `shows`. */
const start = async () => {
  vi.resetModules();
  captured.plugins.length = 0;
  await import("../plugins/series/src/plugin.js");
  const plugin = captured.plugins[0] as Plugin;
  await plugin.mount({ config: {}, emit: async () => {}, log: () => {}, invoke: async () => ({}),
    storage: { get: async () => shows ? { doc: structuredClone(shows) } : null, put: async (_key: string, doc: unknown) => { shows = structuredClone(doc); } } });
  return async (name: string, externalId: string) => (await plugin.handlers["dev.tantalar.capability.automation.series"]!("add-series",
    { name, externalId, provider: "tmdb", monitored: false, episodes: EPISODES }) as { seriesId: string }).seriesId;
};
beforeEach(() => { shows = undefined; });

/** The show and episode of one file as a Jellyfin app gets them. */
const show = async (seriesId: string, name: string) => {
  const record = { fileId: "f", libraryId: "tv", itemKey: `${seriesId}:S01E01-E02`, versionId: "default", path: `/tv/${name}/${name} S01E01-E02.mkv`, quality: "1080p", method: "existing", sourceHash: "f", importedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const library = { id: "tv", name: "TV", kind: "series", rootPath: "/tv", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" };
  const built = await buildStructure("key", { libraries: async () => [library], catalog: async () => [record] } as never);
  return [...built.byId.values()].filter(node => node.type === "Series" || node.type === "Episode")
    .map(node => ({ type: node.type, seriesId: node.type === "Series" ? node.seriesId : undefined, poster: node.artwork.Primary !== undefined, end: node.type === "Episode" ? node.episodeNumberEnd : undefined }));
};

describe("a show whose name has no Latin letter", () => {
  it("is a managed show in Jellyfin apps", async () => {
    const add = await start();
    const latin = await add("Agency", "s1"), korean = await add("대행사", "s2"), second = await add("마이 데몬", "s3");
    expect(new Set([latin, korean, second]).size).toBe(3);
    expect(korean).toMatch(/^series-[a-z0-9]/);
    for (const [id, name] of [[latin, "Agency"], [korean, "대행사"], [second, "마이 데몬"]] as const) {
      expect(await show(id, name)).toMatchObject([{ type: "Series", seriesId: id, poster: true }, { type: "Episode", end: 2 }]);
    }
  });

  it("keeps the ID that an older version saved", async () => {
    // Older versions gave the first show of this kind the ID "series-".
    shows = { shows: [{ id: "series-", name: "대행사", monitored: false, monitorMode: "none", profile: { name: "hd", preferredQualities: [] }, seasons: 1, episodesPerSeason: 1,
      provider: "tmdb", externalId: "s2", episodes: [{ seriesId: "series-", season: 1, episode: 1, query: "대행사 S01E01" }], acquiredEpisodeKeys: ["S01E01"] }] };
    const add = await start();
    expect(await add("대행사", "s2")).toBe("series-");
    expect(await add("마이 데몬", "s3")).not.toBe("series-");
    expect(await show("series-", "대행사")).toMatchObject([{ type: "Series", seriesId: "series-", poster: true }, { type: "Episode", end: 2 }]);
  });

  it("groups and corrects the files with the saved ID", () => {
    const item = (fileId: string, itemKey: string) => ({ fileId, itemKey, kind: "series", libraryId: "tv", title: fileId });
    const items = [item("a", "series-:S01E01"), item("b", "series-:S01E02-E03"), item("c", "existing:c")];
    // The file name of "a" has two episodes. Its saved key is what counts.
    const files = new Map([["a", "대행사/대행사 S01E01-E02.mkv"], ["b", "대행사/대행사 S01E02-E03.mkv"], ["c", "Other/Other S01E01.mkv"]]
      .map(([fileId, relativePath]) => [fileId!, { libraryId: "tv", relativePath: relativePath! }]));
    const group = groupSeries(items, files).find(entry => entry.members.some(member => member.item.fileId === "a"))!;
    expect(group.members.map(member => member.item.fileId)).toEqual(["a", "b"]);
    expect(seriesScopeOf(items, files, "a")![0]).toMatchObject({ fileId: "a", episodeKey: "S01E01" });
    expect(representative({ key: "k", kind: "series", members: [items[2], items[0]], order: 0 } as never)).toMatchObject({ fileId: "a" });
  });
});
