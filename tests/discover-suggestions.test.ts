import { describe, expect, it } from "vitest";
import { genreMatch, suggestionGroups, watchedTitleIds, type SuggestionCandidate, type SuggestionSeed } from "../apps/server/src/discover-suggestions.js";

const futurama: SuggestionSeed = { title: "Futurama", kind: "series", source: "added", genres: ["Animation", "Comedy", "Sci-Fi & Fantasy"] };
const title = (externalId: string, kind: "movie" | "series", genres: string[]): SuggestionCandidate => ({ provider: "tmdb", externalId, kind, genres });

describe("Discover suggestion relevance", () => {
  it.each([
    ["one shared genre", title("running-man", "series", ["Comedy", "Reality"])],
    ["another kind, even with the same genres", title("film", "movie", ["Animation", "Comedy"])],
    ["two genres that are a small part of the title", title("mix", "series", ["Animation", "Comedy", "Family", "Kids", "Mystery"])],
    ["no genres", title("unknown", "series", [])],
  ])("rejects %s", (_name, candidate) => expect(genreMatch(futurama, candidate)).toBeNull());

  it("rejects a single-genre seed, even for an identical title", () => {
    expect(genreMatch({ ...futurama, genres: ["Comedy"] }, title("comedy", "series", ["Comedy"]))).toBeNull();
  });

  it("orders titles by overlap and names the shared genres", () => {
    const [group] = suggestionGroups([futurama], [
      title("pair", "series", ["Comedy", "Animation"]),
      title("full", "series", ["Sci-Fi & Fantasy", "Animation", "Comedy"]),
      title("weak", "series", ["Comedy"]),
    ]);
    expect(group?.items).toEqual([
      { provider: "tmdb", externalId: "full", sharedGenres: ["Sci-Fi & Fantasy", "Animation", "Comedy"] },
      { provider: "tmdb", externalId: "pair", sharedGenres: ["Comedy", "Animation"] },
    ]);
  });

  it("puts a watched seed before an added seed that has more matches", () => {
    const watched: SuggestionSeed = { title: "Lost", kind: "series", source: "watched", genres: ["Mystery", "Drama"] };
    const groups = suggestionGroups([futurama, watched], [
      title("a", "series", ["Animation", "Comedy"]), title("b", "series", ["Animation", "Comedy"]), title("c", "series", ["Mystery", "Drama"]),
    ]);
    expect(groups.map(group => group.title)).toEqual(["Lost", "Futurama"]);
  });

  it("reads titles in progress, then the latest finished titles, once per series", () => {
    expect(watchedTitleIds({
      items: [
        { fileId: "0", itemKey: "undated", watched: true },
        { fileId: "1", itemKey: "old", watched: true, watchedAt: "2026-01-01T00:00:00.000Z" },
        { fileId: "2", itemKey: "show:S01E01", watched: true, watchedAt: "2026-02-01T00:00:00.000Z" },
        { fileId: "3", itemKey: "show:S01E02", watched: true, watchedAt: "2026-02-02T00:00:00.000Z" },
        { fileId: "4", itemKey: "unseen", watched: false, watchedAt: "2026-03-01T00:00:00.000Z" },
        { fileId: "5", itemKey: "current", watched: false },
      ],
      continueWatching: [{ fileId: "5" }, { fileId: "gone" }],
    })).toEqual(["current", "show", "old", "undated"]);
    expect(watchedTitleIds(null)).toEqual([]);
  });
});
