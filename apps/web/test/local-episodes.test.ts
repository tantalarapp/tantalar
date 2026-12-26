import { describe, expect, it } from "vitest";
import type { ManagedMediaItem } from "../src/api";
import { identifyTargetFromPath, managedChoices, nextFreeSpecial, takenEpisodes } from "../src/shell/IdentifyFile";

// Paths of specials and local episodes that a provider does not list.
const target = (path: string) => identifyTargetFromPath({ fileId: "f", path, itemKey: "existing:abc" });

describe("manual match prefill for local episodes", () => {
  it("searches the show of an unnumbered special in a TV folder, not a movie", () => {
    expect(target("/media/TV_Shows/Specials/Benidorm Christmas Special.mkv").query).toBe("Benidorm");
    expect(target("/media/TV/TV_Shows/Dexter/Special.mkv").query).toBe("Dexter");
    expect(target("/media/TV_Shows/Benidorm/Benidorm Christmas Special.mkv")).toMatchObject({ kind: "series", query: "Benidorm", episode: "" });
    expect(target("/media/TV_Shows/Outnumbered/Christmas Special (2009)/Christmas Special (2009).mkv")).toMatchObject({ kind: "series", query: "Outnumbered", episode: "" });
  });

  it("finds the show of a special outside a TV folder from its name or folders", () => {
    expect(target("/library/Benidorm/Specials/Benidorm Easter Special.mkv")).toMatchObject({ kind: "series", query: "Benidorm", episode: "" });
  });

  it("keeps numbered episodes and movies as they were", () => {
    expect(target("/media/TV_Shows/Dexter/Season 9/Dexter - S09E01 - Cold Snap - WEBDL-1080p.mkv")).toMatchObject({ kind: "series", query: "Dexter", episode: "S09E01" });
    expect(target("/media/TV_Shows/Star Wars Rebels/Specials/Star Wars Rebels - S00E08 - Spark of Rebellion.mkv")).toMatchObject({ kind: "series", query: "Star Wars Rebels", episode: "S00E08" });
    expect(target("/media/Movies/This Is the End (2013)/This Is the End (2013) WEBRip-2160p.mkv")).toMatchObject({ kind: "movie", query: "This Is the End" });
  });

  it("gives the special number after every listed or matched special", () => {
    // Star Wars Rebels: the series lists specials 1 to 6, and files already play as S00E08 and S00E12.
    const taken = takenEpisodes({
      item: { episodes: ["S00E01", "S00E02", "S00E03", "S00E04", "S00E05", "S00E06", "S01E01"].map(episodeKey => ({ episodeKey, title: "" })) },
      files: [{ itemKey: "series-star-wars-rebels:S00E08" }, { itemKey: "series-star-wars-rebels:S00E12" }, { itemKey: "series-star-wars-rebels:S02E01" }],
    });
    expect(nextFreeSpecial(taken)).toBe("S00E13");
    expect(nextFreeSpecial([])).toBe("S00E01");
    expect(nextFreeSpecial(["S01E01"])).toBe("S00E01");
  });

  it("finds exact managed titles in any script and of one character, and wider names only when the search gives nothing", () => {
    const items = [
      { id: "series-aot", kind: "series", title: "進撃の巨人", monitored: false },
      { id: "movie-m", kind: "movie", title: "M", monitored: false },
      { id: "series-kanzlei", kind: "series", title: "Die Kanzlei", provider: "tmdb", externalId: "66336", monitored: false },
      { id: "series-pokemon", kind: "series", title: "Pokémon", monitored: false },
    ] as ManagedMediaItem[];
    expect(managedChoices(items, "series", "進撃の巨人", true).map(choice => choice.key)).toEqual(["managed:series-aot"]);
    expect(managedChoices(items, "movie", "m", true).map(choice => choice.key)).toEqual(["managed:movie-m"]);
    expect(managedChoices(items, "series", "M", true)).toEqual([]);
    expect(managedChoices(items, "series", "pokemon", true).map(choice => choice.key)).toEqual(["managed:series-pokemon"]);
    expect(managedChoices(items, "series", "Kanzlei", true)).toEqual([]);
    expect(managedChoices(items, "series", "Kanzlei", false).map(choice => choice.key)).toEqual(["managed:series-kanzlei"]);
  });
});
