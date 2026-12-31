import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

const MOVIES = "dev.tantalar.capability.automation.movies";
const SERIES = "dev.tantalar.capability.automation.series";
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

let kernel: Kernel, root: string, address: string, tv: string, kids: string, films: string;
let admin: Record<string, string>, viewer: Record<string, string>, viewerId: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-upcoming-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  address = await kernel.listen("127.0.0.1", 0);
  const signIn = async (id: string) => ({ cookie: `tantalar_session=${(await kernel.auth.createSession(id)).token}` });
  admin = await signIn(await kernel.auth.createUser("upcoming-admin", "password-admin-1", "admin"));
  viewerId = await kernel.auth.createUser("upcoming-viewer", "password-viewer-1", "viewer");
  viewer = await signIn(viewerId);

  const libraries = new LibraryRepository(kernel.db);
  tv = (await libraries.create({ name: "TV", rootPath: join(root, "tv"), kind: "series" })).id;
  kids = (await libraries.create({ name: "Kids", rootPath: join(root, "kids"), kind: "series" })).id;
  films = (await libraries.create({ name: "Films", rootPath: join(root, "films"), kind: "movie" })).id;
  await grant([kids, films]);

  const show = async (name: string, episodes: unknown[], extra: Record<string, unknown> = {}) =>
    (await kernel.container.resolve(SERIES).invoke("add-series", { name, monitored: true, episodes, ...extra }) as { seriesId: string }).seriesId;
  const film = (title: string, availableAt: string, extra: Record<string, unknown> = {}) =>
    kernel.container.resolve(MOVIES).invoke("add-movie", { title, year: 2026, monitored: true, availableAt, ...extra });
  const file = (libraryId: string, folder: string, itemKey: string) => new MediaCatalogRepository(kernel.db)
    .put({ libraryId, itemKey, path: join(root, folder, `${itemKey.replace(":", " ")}.mkv`), quality: "1080p", method: "existing", sourceHash: itemKey });

  const old = { season: 1, episode: 1, title: "Old", airDate: day(-30) };
  const grown = await show("Grown Show", [old, { season: 1, episode: 2, title: "Next", airDate: day(3) }]);
  await file(tv, "tv", `${grown}:S01E01`);
  const child = await show("Kids Show", [old, { season: 1, episode: 2, title: "Soon", airDate: day(1) }, { season: 1, episode: 3, airDate: day(1) }]);
  await file(kids, "kids", `${child}:S01E01`);
  await show("Ignored Show", [{ season: 1, episode: 1, airDate: day(2) }], { monitored: false, destinationLibraryId: kids });
  await film("Placed Film", day(2), { destinationLibraryId: films });
  await film("Loose Film", `${day(4)}T00:00:00Z`);
  await film("Past Film", day(-2), { destinationLibraryId: films });
}, 30_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

const grant = async (libraryIds: string[]) => {
  await kernel.db.deleteFrom("ui_preferences").where("userId", "=", `libaccess:${viewerId}`).execute();
  await kernel.db.insertInto("ui_preferences").values({ userId: `libaccess:${viewerId}`, preferences: JSON.stringify({ libraryIds }), updatedAt: new Date().toISOString() }).execute();
};
type Entry = { title: string; date: string; episodeKey?: string; episodeTitle?: string };
const upcoming = async (headers: Record<string, string>, query = "") => {
  const response = await fetch(`${address}/api/v1/upcoming${query}`, { headers });
  expect(response.status).toBe(200);
  return (await response.json() as { upcoming: Entry[] }).upcoming;
};
const titles = (entries: Entry[]) => entries.map(entry => [entry.title, entry.episodeKey].filter(Boolean).join(" "));

describe("upcoming releases", () => {
  it("shows an administrator every monitored title with a date from today, in date order", async () => {
    const entries = await upcoming(admin);
    expect(titles(entries)).toEqual(["Kids Show S01E02", "Kids Show S01E03", "Placed Film", "Grown Show S01E02", "Loose Film"]);
    expect(entries[0]).toMatchObject({ kind: "series", date: day(1), episodeTitle: "Soon" });
    expect(entries[4]).toMatchObject({ kind: "movie", date: day(4) });
  });

  it("shows a viewer only the titles of the libraries of that viewer", async () => {
    // "Grown Show" is in the TV library. "Loose Film" has no file and no library.
    expect(titles(await upcoming(viewer))).toEqual(["Kids Show S01E02", "Kids Show S01E03", "Placed Film"]);
    await grant([]);
    expect(await upcoming(viewer)).toEqual([]);
  });

  it("starts at the day that the page sends, and rejects a value that is not a date", async () => {
    expect(titles(await upcoming(admin, `?from=${day(2)}`))).toEqual(["Placed Film", "Grown Show S01E02", "Loose Film"]);
    expect(titles(await upcoming(admin, `?from=${day(-2)}`))[0]).toBe("Past Film");
    for (const from of ["yesterday", "2026-02-30", "2026-1-5", ""]) {
      expect((await fetch(`${address}/api/v1/upcoming?from=${from}`, { headers: admin })).status).toBe(400);
    }
  });

  it("starts at the day of the server for a program that sends no day", async () => {
    await kernel.container.resolve(SERIES).invoke("add-series", { name: "Prime Time", monitored: true,
      episodes: [24, 25].map((date, index) => ({ season: 1, episode: index + 1, airDate: `2026-12-${date}` })) });
    const before = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    // 7 pm on 24 December in Los Angeles.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T03:00:00Z") });
    try {
      // The other titles have dates near the real day, so they can come first.
      expect(titles(await upcoming(admin)).filter(title => title.startsWith("Prime Time"))).toEqual(["Prime Time S01E01", "Prime Time S01E02"]);
    } finally {
      vi.useRealTimers();
      if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
    }
  });

  it("needs a sign-in, and an API key with the right scope for a named viewer", async () => {
    expect((await fetch(`${address}/api/v1/upcoming`)).status).toBe(401);
    const status = async (scopes: string[], query = `?viewerId=${viewerId}`) => {
      const { key } = await kernel.auth.createApiKey("upcoming", scopes);
      return (await fetch(`${address}/api/v1/upcoming${query}`, { headers: { authorization: `Bearer ${key}` } })).status;
    };
    expect(await status(["plugins.read"])).toBe(403);
    expect(await status(["serving.read"], "")).toBe(400);
    const { key } = await kernel.auth.createApiKey("upcoming", ["serving.read"]);
    expect(titles(await upcoming({ authorization: `Bearer ${key}` }, `?viewerId=${viewerId}`))).toEqual(["Kids Show S01E02", "Kids Show S01E03", "Placed Film"]);
    // A viewer cannot ask for another account.
    expect((await fetch(`${address}/api/v1/upcoming?viewerId=someone`, { headers: viewer })).status).toBe(403);
  });

  it("answers with an error, not with an empty list, when the titles cannot be read", async () => {
    vi.spyOn(kernel.container.resolve(SERIES), "invoke").mockRejectedValue(new Error("plugin stopped"));
    const response = await fetch(`${address}/api/v1/upcoming`, { headers: admin });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Upcoming releases are not available now." });
  });
});

describe("the backlog of missing episodes", () => {
  const read = async (headers: Record<string, string>) => fetch(`${address}/api/v1/acquisition/backlog`, { headers });

  it("names each large backlog to an administrator only", async () => {
    const episodes = Array.from({ length: 120 }, (_, i) => ({ season: 1, episode: i + 1, airDate: day(-200 + i) }));
    const { seriesId } = await kernel.container.resolve(SERIES).invoke("add-series", { name: "Daily Show", monitored: true, episodes }) as { seriesId: string };
    const response = await read(admin);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ series: [{ seriesId, name: "Daily Show", missing: 120, monitorMode: "all" }] });
    expect((await read(viewer)).status).toBe(403);
    expect((await read({})).status).toBe(401);
  });

  it("answers with an error when the series cannot be read", async () => {
    vi.spyOn(kernel.container.resolve(SERIES), "invoke").mockRejectedValue(new Error("plugin stopped"));
    expect((await read(admin)).status).toBe(503);
  });
});
