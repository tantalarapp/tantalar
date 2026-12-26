import { it, expect } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { LibraryRepository } from "@tantalar/db";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { boot } from "../apps/server/src/kernel.js";

type Item = { fileId: string; itemKey: string; kind: string };
type Home = {
  items: Item[]; total: number; continueWatching: Array<{ fileId: string }>;
  shelves?: { library: string[]; movies: string[]; series: string[] };
  titleTotals?: { movie: number; series: number };
};

// A library that lists many episodes of one series first used to give Home
// one title: the first 12 files were all episodes. The Movies shelf then
// disappeared, although the library held 30 movies.
it("fills Home shelves with distinct titles from a bounded response and keeps viewer grants", async () => {
  const dir = mkdtempSync(join(tmpdir(), "home-shelves-"));
  const seriesRoot = join(dir, "tv");
  const movieRoot = join(dir, "movies");
  mkdirSync(seriesRoot);
  mkdirSync(movieRoot);
  const options = { env: {}, cliOverrides: {
    server: { port: 0 },
    jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(dir, "shelves.db") } },
  } };
  let kernel: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    kernel = await boot(options);
    const tv = await new LibraryRepository(kernel.db).create({ name: "TV Shows", rootPath: seriesRoot, kind: "series" });
    const films = await new LibraryRepository(kernel.db).create({ name: "Movies", rootPath: movieRoot, kind: "movie" });
    const now = new Date().toISOString();
    const row = (fileId: string, libraryId: string, itemKey: string, path: string) => ({
      fileId, libraryId, itemKey, path, quality: "1080p", method: "existing" as const, sourceHash: fileId, importedAt: now, updatedAt: now,
    });
    const rows = [
      // 40 episodes of one series, listed first.
      ...Array.from({ length: 40 }, (_, i) => row(`ep-a${i}`, tv.id, `harbour-lights/s01e${String(i + 1).padStart(2, "0")}`, join(seriesRoot, `a${i}.mkv`))),
      ...Array.from({ length: 30 }, (_, i) => row(`mv${i}`, films.id, `movie-${i}`, join(movieRoot, `m${i}.mkv`))),
      // A second version of the first movie: one card, not two.
      row("mv0-4k", films.id, "movie-0", join(movieRoot, "m0-4k.mkv")),
      ...Array.from({ length: 3 }, (_, i) => row(`ep-b${i}`, tv.id, `quiet-coast/s01e0${i + 1}`, join(seriesRoot, `b${i}.mkv`))),
    ];
    await kernel.db.insertInto("media_catalog").values(rows).execute();
    await kernel.db.insertInto("ui_preferences")
      .values({ userId: "libaccess:film-viewer", preferences: JSON.stringify({ libraryIds: [films.id] }), updatedAt: now }).execute();
    await kernel.shutdown();
    kernel = await boot(options);
    const url = await kernel.listen("127.0.0.1", 0);

    await kernel.auth.createUser("shelf-admin", "password-shelf-admin-1", "admin");
    const login = await fetch(`${url}/api/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "shelf-admin", password: "password-shelf-admin-1" }),
    });
    const cookie = (login.headers.getSetCookie?.() ?? []).map(value => value.split(";")[0]).join("; ");
    const csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
    const headers = { cookie: `${cookie}; tantalar_csrf=${csrf}`, "x-csrf-token": csrf };
    const home = async (query = "") => {
      const response = await fetch(`${url}/api/v1/library?view=home${query}`, { headers });
      expect(response.status).toBe(200);
      return await response.json() as Home;
    };

    // Expected shelves: the first file of each title, in full browse order.
    const full = await (await fetch(`${url}/api/v1/library`, { headers })).json() as { items: Item[] };
    const titleKey = (item: Item) => item.kind === "series" ? `s:${item.itemKey.split("/")[0]}` : `m:${item.itemKey}`;
    const firsts = full.items.filter((item, index) => full.items.findIndex(other => titleKey(other) === titleKey(item)) === index);
    const admin = await home();
    expect(admin.total).toBe(rows.length);
    expect(admin.titleTotals).toEqual({ movie: 30, series: 2 });
    expect(admin.shelves?.library).toEqual(firsts.slice(0, 12).map(item => item.fileId));
    expect(admin.shelves?.movies).toEqual(firsts.filter(item => item.kind === "movie").slice(0, 18).map(item => item.fileId));
    expect(admin.shelves?.series.map(id => id.slice(0, 4)).sort()).toEqual(["ep-a", "ep-b"]);
    expect(admin.shelves?.series).toEqual(firsts.filter(item => item.kind === "series").map(item => item.fileId));
    // Only the shelf files are returned, never the full catalog.
    const ids = admin.items.map(item => item.fileId);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...new Set([...admin.shelves!.library, ...admin.shelves!.movies, ...admin.shelves!.series])].sort());
    // Two versions of one movie give one card.
    expect(ids.filter(id => id.startsWith("mv0")).length).toBeLessThanOrEqual(1);

    // A viewer with only the Movies grant gets no series and no series count.
    const viewer = await home("&viewerId=film-viewer");
    expect(viewer.total).toBe(31);
    expect(viewer.titleTotals).toEqual({ movie: 30, series: 0 });
    expect(viewer.items.every(item => item.kind === "movie")).toBe(true);
    expect(viewer.shelves?.series).toEqual([]);
    // One kind only: the kind shelves would repeat In your library, so they stay empty.
    expect(viewer.shelves?.movies).toEqual([]);
    expect(viewer.items).toHaveLength(12);

    const none = await home("&viewerId=nobody");
    expect(none).toMatchObject({ items: [], total: 0, titleTotals: { movie: 0, series: 0 }, shelves: { library: [], movies: [], series: [] } });
  } finally {
    await kernel?.shutdown();
    cleanupTempDirectories();
  }
}, 60_000);
