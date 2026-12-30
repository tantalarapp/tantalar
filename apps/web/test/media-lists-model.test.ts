import { describe, expect, it } from "vitest";
import type { LibraryItem } from "../src/api";
import {
  applyFavouritesOp, applyPlaylistsOp, indexLibrary, EMPTY_FAVOURITES, EMPTY_PLAYLISTS, favouriteKey, firstInPlaylist, inspectFavourites, inspectPlaylists, LIMITS, nextInPlaylist, previousInPlaylist,
  readFavourites, readPlaylists, type PlaylistsDoc,
} from "../src/media/lists";

const movie = (n: number): LibraryItem => ({ fileId: `m${n}`, itemKey: `movie-${n}`, kind: "movie", libraryId: "l1", title: `Movie ${n}` });
const episode = (n: number): LibraryItem => ({
  fileId: `ep${n}`, itemKey: `series-show:S01E0${n}`, kind: "series", libraryId: "l1", title: "Show",
  episode: { episodeKey: `S01E0${n}`, title: `Chapter ${n}` },
});
const doc = (entries: string[]): PlaylistsDoc => ({ version: 1, playlists: [{ id: "p1", name: "Road trip", entries: entries.map((fileId) => ({ fileId, title: fileId })) }] });

describe("media list model", () => {
  it("keys a series once for every episode and stores only minimal fields", () => {
    expect(favouriteKey(episode(1))).toBe(favouriteKey(episode(2)));
    const { doc: added, outcome } = applyFavouritesOp({ version: 1, items: [] }, { type: "add", item: episode(1) });
    expect(outcome).toBe("changed");
    expect(added.items).toEqual([{ key: "series:series-show", fileId: "ep1", title: "Show" }]);
    expect(applyFavouritesOp(added, { type: "add", item: episode(2) }).outcome).toBe("unchanged");
    const { doc: playlists } = applyPlaylistsOp(EMPTY_PLAYLISTS, { type: "create", id: "p1", name: "  Late   night ", item: episode(1) });
    expect(playlists.playlists).toEqual([{ id: "p1", name: "Late night", entries: [{ fileId: "ep1", title: "Show", itemKey: "series-show:S01E01" }] }]);
  });

  it("reads saved lists above the limits without truncating them", () => {
    const favourites = Array.from({ length: LIMITS.favourites + 5 }, (_, n) => ({ key: `movie:${n}`, fileId: `m${n}`, title: `M${n}` }));
    expect(readFavourites({ version: 1, items: favourites }).items).toHaveLength(LIMITS.favourites + 5);
    const entries = Array.from({ length: LIMITS.entries + 5 }, (_, n) => ({ fileId: `m${n}`, title: `M${n}` }));
    const playlists = Array.from({ length: LIMITS.playlists + 2 }, (_, n) => ({ id: `p${n}`, name: `List ${n}`, entries }));
    const read = readPlaylists({ version: 1, playlists });
    expect(read.playlists).toHaveLength(LIMITS.playlists + 2);
    expect(read.playlists[0]!.entries).toHaveLength(LIMITS.entries + 5);
  });

  it("drops exact repeats but marks any unreadable value as damaged", () => {
    expect(inspectFavourites(undefined)).toEqual({ doc: EMPTY_FAVOURITES, damaged: false });
    expect(inspectFavourites({ version: 1, items: [{ key: "k", fileId: "f", title: "T" }, { key: "k", fileId: "g", title: "U" }] }))
      .toEqual({ doc: { version: 1, items: [{ key: "k", fileId: "f", title: "T" }] }, damaged: false });
    expect(inspectFavourites({ version: 1, items: [null, { key: "k", fileId: "f", title: "T" }] }))
      .toEqual({ doc: { version: 1, items: [{ key: "k", fileId: "f", title: "T" }] }, damaged: true });
    expect(inspectFavourites({ version: 2, items: [] }).damaged).toBe(true);
    expect(inspectFavourites("nonsense").damaged).toBe(true);
    expect(inspectPlaylists(null)).toEqual({ doc: EMPTY_PLAYLISTS, damaged: false });
    const playlists = inspectPlaylists({ version: 1, playlists: [{ id: "p", name: " ", entries: [] }, { id: "q", name: "Q", entries: [{ fileId: "a", title: "A" }, { fileId: "a", title: "A" }] }] });
    expect(playlists).toEqual({ doc: { version: 1, playlists: [{ id: "q", name: "Q", entries: [{ fileId: "a", title: "A" }] }] }, damaged: true });
    expect(inspectPlaylists({ version: 1, playlists: [{ id: "q", name: "Q", entries: [4] }] }).damaged).toBe(true);
    expect(inspectPlaylists({ version: 1, playlists: [{ id: "q", name: "Q" }] }).damaged).toBe(true);
    expect(readPlaylists("nonsense")).toEqual(EMPTY_PLAYLISTS);
  });

  it("refuses additions at a limit and reports it", () => {
    const full = { version: 1 as const, items: Array.from({ length: LIMITS.favourites }, (_, n) => ({ key: `movie:x${n}`, fileId: `x${n}`, title: "X" })) };
    expect(applyFavouritesOp(full, { type: "add", item: movie(1) })).toEqual({ doc: full, outcome: "limit" });
    const fullList = doc(Array.from({ length: LIMITS.entries }, (_, n) => `x${n}`));
    expect(applyPlaylistsOp(fullList, { type: "add", id: "p1", item: movie(1) }).outcome).toBe("limit");
    const many: PlaylistsDoc = { version: 1, playlists: Array.from({ length: LIMITS.playlists }, (_, n) => ({ id: `p${n}`, name: "L", entries: [] })) };
    expect(applyPlaylistsOp(many, { type: "create", id: "new", name: "New" }).outcome).toBe("limit");
  });

  it("keeps an upgraded episode in order without substituting another version or episode", () => {
    const saved = { ...episode(2), versionId: "hd" };
    const replacement = { ...saved, fileId: "new" };
    const created = applyPlaylistsOp(doc(["m1"]), { type: "add", id: "p1", item: saved }).doc;
    const restored = readPlaylists(JSON.parse(JSON.stringify(created)));
    const wrong = [episode(1), { ...replacement, versionId: "sd" }];
    expect(nextInPlaylist(restored.playlists[0], "m1", indexLibrary(wrong))).toBeNull();
    expect(nextInPlaylist(restored.playlists[0], "m1", indexLibrary([...wrong, replacement]))).toBe("new");
    expect(applyPlaylistsOp(restored, { type: "add", id: "p1", item: replacement }).outcome).toBe("unchanged");
    expect(applyPlaylistsOp(restored, { type: "add", id: "p1", item: { ...movie(3), title: "" } }).outcome).toBe("invalid");
  });

  it("reports a playlist that was deleted elsewhere", () => {
    expect(applyPlaylistsOp(EMPTY_PLAYLISTS, { type: "add", id: "gone", item: movie(1) }).outcome).toBe("missing");
    expect(applyPlaylistsOp(EMPTY_PLAYLISTS, { type: "delete", id: "gone" }).outcome).toBe("missing");
  });

  it("adds, moves, removes and renames entries in order", () => {
    let current = doc(["m1", "m2"]);
    current = applyPlaylistsOp(current, { type: "add", id: "p1", item: movie(3) }).doc;
    expect(applyPlaylistsOp(current, { type: "add", id: "p1", item: movie(3) }).outcome).toBe("unchanged");
    current = applyPlaylistsOp(current, { type: "move", id: "p1", fileId: "m3", offset: -1 }).doc;
    expect(current.playlists[0]!.entries.map((entry) => entry.fileId)).toEqual(["m1", "m3", "m2"]);
    expect(applyPlaylistsOp(current, { type: "move", id: "p1", fileId: "m1", offset: -1 }).outcome).toBe("unchanged");
    current = applyPlaylistsOp(current, { type: "remove", id: "p1", fileId: "m1" }).doc;
    current = applyPlaylistsOp(current, { type: "rename", id: "p1", name: "Sunday" }).doc;
    expect(current.playlists[0]).toMatchObject({ name: "Sunday", entries: [{ fileId: "m3" }, { fileId: "m2" }] });
  });

  it("plays in playlist order and skips entries this account cannot play", () => {
    const playlist = doc(["m1", "gone", "m3"]).playlists[0];
    const available = indexLibrary([movie(1), movie(3)]);
    expect(firstInPlaylist(playlist, available)).toBe("m1");
    expect(nextInPlaylist(playlist, "m1", available)).toBe("m3");
    expect(nextInPlaylist(playlist, "m3", available)).toBeNull();
    expect(nextInPlaylist(playlist, "not-in-list", available)).toBeNull();
    expect(previousInPlaylist(playlist, "m3", available)).toBe("m1");
    expect(previousInPlaylist(playlist, "m1", available)).toBeNull();
    expect(previousInPlaylist(playlist, "not-in-list", available)).toBeNull();
    expect(firstInPlaylist(playlist, indexLibrary([]))).toBeNull();
  });

  it("resolves a favourite to another file of the same title, never to another title", () => {
    expect(indexLibrary([movie(1), episode(2)]).favourite({ key: "series:series-show", fileId: "gone", title: "Show" })?.fileId).toBe("ep2");
    expect(indexLibrary([movie(1), episode(2)]).favourite({ key: "movie:movie-9", fileId: "m9", title: "Movie 9" }, [movie(1)])).toBeUndefined();
  });
});
