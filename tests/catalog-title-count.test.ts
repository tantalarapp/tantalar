import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

let kernel: Kernel, root: string, address: string, headers: Record<string, string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-title-count-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("count-admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}` };
});
afterEach(async () => {
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

const library = async (name: string, kind: "movie" | "series" | "mixed", files: Record<string, string>) => {
  const rootPath = join(root, name);
  const { id: libraryId } = await new LibraryRepository(kernel.db).create({ name, rootPath, kind });
  for (const [path, itemKey] of Object.entries(files)) {
    await new MediaCatalogRepository(kernel.db).put({ libraryId, itemKey, path: join(rootPath, path), quality: "1080p", method: "existing", sourceHash: path });
  }
};
const counts = async () => {
  const response = await fetch(`${address}/api/v1/system/diagnostics`, { headers });
  expect(response.status).toBe(200);
  return (await response.json() as { libraries: { catalog: Record<string, number> } }).libraries.catalog;
};

describe("titles in the library", () => {
  it("counts a show with many episode files as one title", async () => {
    await library("tv", "series", {
      "Lost/Season 1/Lost - S01E01.mkv": "series-lost:S01E01",
      "Lost/Season 1/Lost - S01E02.mkv": "series-lost:S01E02",
      "Lost/Season 6/Lost - S06E17-E18.mkv": "series-lost:S06E17-E18",
      "Dexter/Season 1/Dexter - S01E01.mkv": "existing:a",
      "Dexter/Season 1/Dexter - S01E02.mkv": "existing:b",
    });
    expect(await counts()).toEqual({ files: 5, items: 2, movies: 0, series: 2, mixed: 0 });
  }, 30_000);

  it("counts an imported episode in the folder of a matched show with that show", async () => {
    await library("tv", "series", {
      "Lost/Season 1/Lost - S01E01.mkv": "series-lost:S01E01",
      "Lost/Season 1/Lost - S01E02.mkv": "existing:a",
      "Dexter/Season 1/Dexter - S01E01.mkv": "existing:b",
    });
    expect(await counts()).toEqual({ files: 3, items: 2, movies: 0, series: 2, mixed: 0 });
  }, 30_000);

  it("does not read the path of each file when all files are matched", async () => {
    await library("tv", "series", { "Lost/Lost - S01E01.mkv": "series-lost:S01E01", "Lost/Lost - S01E02.mkv": "series-lost:S01E02" });
    const run = vi.spyOn(kernel.db.getExecutor(), "executeQuery");
    expect(await counts()).toMatchObject({ files: 2, series: 1 });
    const reads = run.mock.calls.flatMap(([query], index) => /media_catalog.*path|path.*media_catalog/s.test(query.sql) ? [run.mock.results[index]!.value as Promise<{ rows: unknown[] }>] : []);
    expect((await Promise.all(reads)).flatMap(result => result.rows)).toEqual([]);
    run.mockRestore();
  }, 30_000);

  it("counts films and shows of a mixed library, and two copies of a film once", async () => {
    await library("films", "movie", { "Alien (1979).mkv": "movie-alien-1979", "Alien (1979) 4K.mkv": "movie-alien-1979", "Heat (1995).mkv": "existing:heat" });
    await library("all", "mixed", { "Up (2009).mkv": "movie-up-2009", "Friends/Friends - S01E01.mkv": "existing:c", "Friends/Friends - S01E02.mkv": "existing:d" });
    expect(await counts()).toEqual({ files: 6, items: 4, movies: 2, series: 0, mixed: 2 });
  }, 30_000);
});
