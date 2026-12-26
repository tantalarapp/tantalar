/** "More like this": relevance rules for a small library of mixed genres, and the authorized route. */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { RELATED_LIMIT, relatedMatch, relatedTitles } from "../apps/server/src/related-titles.js";
import { registerServingRoutes } from "../apps/server/src/serving.js";
const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

interface Extra { directors?: string[]; actors?: string[]; rating?: number; externalId?: string; libraryId?: string }
const title = (name: string, genres: string[], extra: Extra = {}) => ({
  fileId: `f-${name}`, itemKey: name, kind: "movie", title: name, libraryId: extra.libraryId ?? "films",
  metadataSnapshot: { provider: "tmdb", externalId: extra.externalId ?? name, genres, directors: extra.directors ?? [], actors: extra.actors ?? [], rating: extra.rating ?? 7, voteCount: 100 },
});
const DEEP = title("12 Feet Deep", ["Thriller", "Horror"], { rating: 5.4 });
const SUMMER = title("(500) Days of Summer", ["Comedy", "Drama", "Romance"], { rating: 7.3 });
const PARASITE = title("Parasite", ["Comedy", "Thriller", "Drama"], { rating: 8.5 });
const HAIL_MARY = title("Project Hail Mary", ["Science Fiction", "Adventure", "Comedy"], { rating: 8.2 });
const PULP = title("Pulp Fiction", ["Thriller", "Crime", "Comedy"], { rating: 8.5 });
const LIBRARY = [DEEP, SUMMER, PARASITE, HAIL_MARY, PULP];
const names = (rows: Array<Record<string, unknown>>) => rows.map(row => row.title);
const facts = (genres: string[], extra: { directors?: string[]; actors?: string[] } = {}) => ({ genres, directors: extra.directors ?? [], actors: extra.actors ?? [], rating: null });
const matches = (a: string[], b: string[]) => relatedMatch(facts(a), facts(b)) !== null;

describe("related titles", () => {
  it.each([PARASITE, HAIL_MARY, PULP].map(row => [row.title, row] as const))("suggests no weak genre match for %s", (_name, source) => {
    expect(relatedTitles(source, LIBRARY.filter(row => row !== source))).toEqual([]);
  });

  it("keeps close genre mixes and names what they share", () => {
    const horror = title("Close horror", ["Horror", "Thriller"]);
    const mystery = title("Close mystery", ["Thriller", "Horror", "Mystery"], { rating: 5 });
    const romance = title("Close romance", ["Romance", "Comedy"]);
    expect(relatedTitles(DEEP, [...LIBRARY.slice(1), horror, mystery, romance])).toEqual([
      { ...mystery, relatedBy: { genres: ["Thriller", "Horror"], directors: [], cast: [] } },
      { ...horror, relatedBy: { genres: ["Thriller", "Horror"], directors: [], cast: [] } },
    ]);
    expect(names(relatedTitles(SUMMER, [DEEP, PARASITE, HAIL_MARY, PULP, horror, romance]))).toEqual(["Close romance"]);
  });

  it("needs each lead genre, more than half of the mix and an informative genre", () => {
    expect(matches(["Comedy", "Drama", "Romance"], ["Drama", "Romance"])).toBe(false);
    expect(matches(["Comedy", "Romance"], ["Music", "Comedy", "Romance"])).toBe(false);
    expect(matches(["Thriller", "Horror"], ["Thriller", "Horror", "Mystery", "Crime"])).toBe(false);
    expect(matches(["Comedy", "Drama", "Romance"], ["Comedy", "Drama"])).toBe(false);
    expect(matches(["Comedy", "Drama"], ["Drama", "Comedy"])).toBe(true);
    expect(matches(["Comedy", "Drama"], ["Comedy", "Thriller", "Drama"])).toBe(false);
    expect(matches(["Comedy"], ["Comedy"])).toBe(false);
    expect(matches(["Documentary"], ["Documentary"])).toBe(true);
    expect(matches([], [])).toBe(false);
  });

  it("accepts the same director or two lead cast members only with a shared genre", () => {
    const pulp = facts(["Thriller", "Crime"], { directors: ["Quentin Tarantino"], actors: ["John Travolta", "Uma Thurman", "Bruce Willis"] });
    expect(relatedMatch(pulp, facts(["Action", "Crime"], { directors: ["Quentin Tarantino"] }))?.reason)
      .toEqual({ genres: ["Crime"], directors: ["Quentin Tarantino"], cast: [] });
    expect(relatedMatch(pulp, facts(["Comedy", "Crime"], { actors: ["Bruce Willis", "Uma Thurman", "John Travolta"] }))?.reason.cast).toEqual(["John Travolta", "Uma Thurman"]);
    expect(relatedMatch(pulp, facts(["Comedy", "Crime"], { actors: ["Uma Thurman"] }))).toBeNull();
    expect(relatedMatch(pulp, facts(["Western"], { directors: ["Quentin Tarantino"] }))).toBeNull();
  });

  it("orders by closeness before rating, skips second imports and stays bounded", () => {
    const same = title("Same mix", ["Thriller", "Horror"], { rating: 5 });
    const swapped = title("Swapped mix", ["Horror", "Thriller"], { rating: 9 });
    const again = title("Same mix, second import", ["Thriller", "Horror"], { externalId: "Same mix" });
    const self = title("12 Feet Deep, second import", ["Thriller", "Horror"], { externalId: "12 Feet Deep" });
    expect(names(relatedTitles(DEEP, [swapped, self, same, again]))).toEqual(["Same mix", "Swapped mix"]);
    const many = Array.from({ length: 30 }, (_, index) => title(`t${index}`, ["Thriller", "Horror"]));
    expect(relatedTitles(DEEP, many)).toHaveLength(RELATED_LIMIT);
  });
});

describe("related titles route", () => {
  const visible = title("Visible", ["Thriller", "Horror"]);
  const hidden = title("Hidden", ["Thriller", "Horror"], { libraryId: "private" });
  const show = (id: string, episode: number) => ({ ...title("Show", ["Thriller", "Horror"]), fileId: `${id}-${episode}`, itemKey: `series-${id}:S01E0${episode}`, kind: "series", title: `Show ${id}` });
  const rows: Array<Record<string, unknown> & { libraryId: string }> = [DEEP, { ...DEEP, fileId: "f-deep-uhd", versionId: "uhd" }, visible, hidden, PULP, show("1", 1), show("1", 2), show("2", 1)];
  const build = () => {
    let granted: string[] = [];
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      resolveLibraryAccess: async () => ["films"],
      invoke: async (operation: string, payload: { userId: string; libraries?: string[] }) => {
        expect(payload.userId).toBe("viewer");
        if (operation === "set-viewer") { granted = payload.libraries!; return {}; }
        if (operation !== "browse") throw new Error(`unexpected ${operation}`);
        return { items: rows.filter(row => granted.includes(row.libraryId)).map(({ metadataSnapshot: _snapshot, ...row }) => row), collections: [], continueWatching: [] };
      },
      enrichItems: async (items: Array<Record<string, unknown>>) => items.map(item => {
        expect(item.libraryId).toBe("films");
        const { metadataSnapshot } = rows.find(row => row.fileId === item.fileId)!;
        const externalId = String(item.itemKey).split(":")[0];
        return { ...item, metadataSnapshot: { ...metadataSnapshot as object, externalId } };
      }),
      seriesFiles: async () => new Map(), resolvePath: () => null, mediaRoots: [],
    } as never);
    return app;
  };
  const get = async (app: ReturnType<typeof build>, fileId: string) => app.inject(`/api/v1/library?relatedTo=${encodeURIComponent(fileId)}`);

  it("ranks only titles that the viewer may see, for any version of the open title", async () => {
    const app = build();
    try {
      for (const fileId of [DEEP.fileId, "f-deep-uhd"]) {
        const response = await get(app, fileId);
        expect(response.statusCode).toBe(200);
        expect(names(response.json().items)).toEqual(["Visible"]);
        expect(response.json().items[0].relatedBy).toEqual({ genres: ["Thriller", "Horror"], directors: [], cast: [] });
        expect(response.body).not.toContain("Hidden");
      }
    } finally { await app.close(); }
  });

  it("answers the same for a hidden title and an unknown one", async () => {
    const app = build();
    try {
      const [denied, unknown] = [await get(app, hidden.fileId), await get(app, "nothing")];
      expect([denied.statusCode, unknown.statusCode]).toEqual([404, 404]);
      expect(denied.body).toBe(unknown.body);
    } finally { await app.close(); }
  });

  it("compares shows with shows and returns one card per show", async () => {
    const app = build();
    try {
      const { items } = (await get(app, "1-2")).json();
      expect(items).toEqual([expect.objectContaining({ fileId: "2-1", title: "Show 2", kind: "series", episodeCount: 1 })]);
    } finally { await app.close(); }
  });
});
