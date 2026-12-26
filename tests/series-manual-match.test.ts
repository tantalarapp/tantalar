import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

// The local release calls "Gigg" S07E19. The provider lists it as S01E19
// of the 2020 revival. A rejected match must not change the catalog row.

const SERIES = "dev.tantalar.capability.automation.series";
const FILE = "Reno 911!/Season 07/Reno 911! - S07E19 - Gigg - WEBDL-1080p.mkv";
const episodes = (season: number, titles: string[]) => titles.map((title, index) => ({ season, episode: index + 1, title }));

let kernel: Kernel, root: string, address: string, fileId: string, reno2003: string, reno2020: string;
let headers: Record<string, string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-series-manual-match-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken,
    "content-type": "application/json" };
  const series = kernel.container.resolve(SERIES);
  // The original series has no seventh season.
  reno2003 = (await series.invoke("add-series", { name: "Reno 911!", year: 2003, provider: "tmdb", externalId: "2003", monitored: false,
    episodes: episodes(6, Array.from({ length: 15 }, (_, index) => `Season Six ${index + 1}`)) }) as { seriesId: string }).seriesId;
  reno2020 = (await series.invoke("add-series", { name: "Reno 911!", year: 2020, provider: "tmdb", externalId: "2020", monitored: false,
    episodes: episodes(1, [...Array.from({ length: 18 }, (_, index) => `Revival ${index + 1}`), "Gigg", "Revival 20"]) }) as { seriesId: string }).seriesId;
  expect(reno2003).not.toBe(reno2020);
  const libraryRoot = join(root, "tv");
  const library = await new LibraryRepository(kernel.db).create({ name: "TV", rootPath: libraryRoot, kind: "series" });
  const path = join(libraryRoot, FILE);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "reno");
  fileId = (await new MediaCatalogRepository(kernel.db).put({ libraryId: library.id, itemKey: "existing:reno", path,
    quality: "1080p", method: "existing", sourceHash: "reno" })).record.fileId;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

const match = (seriesId: string, episodeKey: string) => fetch(`${address}/api/v1/acquisition/managed/series/${seriesId}/match`,
  { method: "POST", headers, body: JSON.stringify({ fileId, episodeKey }) });
const row = () => kernel.db.selectFrom("media_catalog").select(["itemKey", "versionId", "updatedAt"]).where("fileId", "=", fileId).executeTakeFirstOrThrow();
const acquired = async (seriesId: string) => (await kernel.container.resolve(SERIES).invoke("get-series", { seriesId }) as { acquiredEpisodeKeys: string[] }).acquiredEpisodeKeys;

describe("manual match of one series file", () => {
  it("keeps the file's identity and names the namesake episode when the series has no such episode", async () => {
    const before = await row();
    const response = await match(reno2003, "S07E19");
    const body = await response.json() as { error: string };
    expect(await row()).toEqual(before);
    expect(response.status).toBe(409);
    expect(body.error).toContain("Reno 911! (2003) has no episode S07E19");
    expect(body.error).toContain('Reno 911! (2020) has "Gigg" as S01E19');
    expect(await acquired(reno2003)).toEqual([]);
    expect(await acquired(reno2020)).toEqual([]);
  });

  it("matches the file after the administrator selects the suggested series and episode", async () => {
    await match(reno2003, "S07E19");
    const response = await match(reno2020, "S01E19");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ matched: true, itemKey: `${reno2020}:S01E19` });
    expect((await row()).itemKey).toBe(`${reno2020}:S01E19`);
    expect(await acquired(reno2020)).toEqual(["S01E19"]);
    const saved = await row();
    expect((await match(reno2003, "S07E19")).status).toBe(409);
    expect(await row()).toEqual(saved);
  });

  it("keeps the file's identity when the episode leaves the series after the metadata read", async () => {
    const series = kernel.container.resolve(SERIES);
    const invoke = series.invoke.bind(series);
    // The route reads a stale record that still lists S07E19. The series then refuses it.
    vi.spyOn(series, "invoke").mockImplementation(async (operation, payload) => {
      const result = await invoke(operation, payload);
      if (operation !== "get-series" || payload.seriesId !== reno2003) return result;
      const record = result as { episodes: Array<Record<string, unknown>> };
      return { ...record, episodes: [...record.episodes, { episodeKey: "S07E19", season: 7, episode: 19, title: "Gigg" }] };
    });
    const before = await row();
    const response = await match(reno2003, "S07E19");
    const body = await response.json() as { error: string };
    expect(await row()).toEqual(before);
    expect(response.status).toBe(409);
    expect(body.error).toContain("Reno 911! (2003) has no episode S07E19");
    expect(await acquired(reno2003)).toEqual([]);
  });

  it("keeps the file's identity when the series fails to record the episode", async () => {
    const series = kernel.container.resolve(SERIES);
    const invoke = series.invoke.bind(series);
    vi.spyOn(series, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "mark-acquired") throw new Error("series state unavailable");
      return invoke(operation, payload);
    });
    const before = await row();
    const response = await match(reno2020, "S01E19");
    expect(response.status).toBe(503);
    expect(await row()).toEqual(before);
  });

  it("does not suggest a series on the strength of a part number", async () => {
    await kernel.db.updateTable("media_catalog").set({ path: join(root, "Reno 911! - S07E19 - Part 1.mkv") }).where("fileId", "=", fileId).execute();
    await kernel.container.resolve(SERIES).invoke("add-series", { name: "Reno 911!", year: 2022, provider: "tmdb", externalId: "2022", monitored: false,
      episodes: episodes(1, ["Part 1"]) });
    const response = await match(reno2003, "S07E19");
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("2022");
  });

  it("rejects zero or extra padding before it tries to record the episode", async () => {
    const invoke = vi.spyOn(kernel.container.resolve(SERIES), "invoke");
    for (const key of ["S01E00", "S01E001"]) expect((await match(reno2020, key)).status).toBe(409);
    expect(invoke.mock.calls.map(([op]) => op)).not.toContain("mark-acquired");
  });

  it("gives no suggestion when the episode title is not unique among namesakes", async () => {
    await kernel.container.resolve(SERIES).invoke("add-series", { name: "Reno 911!", year: 2022, provider: "tmdb", externalId: "2022", monitored: false,
      episodes: episodes(1, ["Gigg"]) });
    const response = await match(reno2003, "S07E19");
    const body = await response.json() as { error: string };
    expect(response.status).toBe(409);
    expect(body.error).toContain("Reno 911! (2003) has no episode S07E19");
    expect(body.error).not.toContain("Gigg");
    expect((await row()).itemKey).toBe("existing:reno");
  });
});
