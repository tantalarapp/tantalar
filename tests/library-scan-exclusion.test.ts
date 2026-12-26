import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { LibraryService } from "../apps/server/src/library.js";

/** The header of an AppleDouble file (`file` reports "AppleDouble encoded Macintosh file"). */
const APPLE_DOUBLE = Buffer.concat([Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]), Buffer.alloc(4088)]);

describe("library scan eligibility", () => {
  let directory: string;
  let db: Kysely<Db>;
  let catalog: MediaCatalogRepository;

  beforeAll(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "tantalar-scan-exclusion-")));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(directory, "test.db") });
    await migrate(db);
    catalog = new MediaCatalogRepository(db);
  });
  afterAll(async () => { await db.destroy(); await rm(directory, { recursive: true, force: true }); });

  async function library(name: string, files: Record<string, Buffer | string>, durations: Record<string, number> = {}, probe = true) {
    const root = join(directory, name);
    for (const [path, body] of Object.entries(files)) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), body);
    }
    const probed: string[] = [];
    const upserts: string[] = [];
    const removed: string[] = [];
    const service = new LibraryService({ bus: new EventBus(db), libraries: new LibraryRepository(db), mediaCatalog: catalog,
      onCatalogUpsert: async record => { upserts.push(record.path.slice(root.length + 1)); },
      onCatalogRemove: async fileId => { removed.push(fileId); },
      ...(probe ? { mediaDurationMs: async (path: string) => { const relative = path.slice(root.length + 1); probed.push(relative); return durations[relative]; } } : {}) });
    const record = await service.create({ name, rootPath: root, kind: "series" });
    const paths = async () => (await catalog.listByLibrary(record.id)).map(row => row.path.slice(root.length + 1)).sort();
    return { root, service, id: record.id, probed, upserts, removed, paths };
  }

  it("skips confirmed AppleDouble files and samples and keeps legitimate names", async () => {
    const lib = await library("tv", {
      "An Idiot Abroad/Season 2/._S02E01.mp4": APPLE_DOUBLE,
      "An Idiot Abroad/Season 2/S02E01.mp4": "video",
      "Show/.AppleDouble/Show - S01E01.mkv": APPLE_DOUBLE,
      // A file named like a fork without the AppleDouble header is media.
      "Show/._Show - S01E02.mkv": "video",
      "Agents/Season 5/Agents - S05E07 - title-sample.mkv": "clip",
      "Agents/Season 5/Agents - S05E08 - title.mkv": "video",
      "Films/Sample/clip.mkv": "clip",
      // A title word is not proof: the probe shows a full film.
      "Films/Sample People (2000).mkv": "video",
      "Films/Uncut Gems (2019) WEBDL-1080p.mkv": "video",
      // An unreadable duration is not proof either.
      "Films/movie-sample.mkv": "clip",
    }, {
      "Agents/Season 5/Agents - S05E07 - title-sample.mkv": 62_000,
      "Films/Sample/clip.mkv": 30_000,
      "Films/Sample People (2000).mkv": 5_640_000,
    });
    const result = await lib.service.rescan(lib.id);
    expect(await lib.paths()).toEqual([
      "Agents/Season 5/Agents - S05E08 - title.mkv",
      "An Idiot Abroad/Season 2/S02E01.mp4",
      "Films/Sample People (2000).mkv",
      "Films/Uncut Gems (2019) WEBDL-1080p.mkv",
      "Films/movie-sample.mkv",
      "Show/._Show - S01E02.mkv",
    ]);
    expect(result).toMatchObject({ checked: 6, discovered: 6, skipped: 4, errors: [] });
    // Only names that look like samples are probed during discovery.
    expect(lib.probed.sort()).toEqual(["Agents/Season 5/Agents - S05E07 - title-sample.mkv", "Films/Sample People (2000).mkv", "Films/Sample/clip.mkv", "Films/movie-sample.mkv"]);
    // Excluded files stay on disk.
    expect(existsSync(join(lib.root, "An Idiot Abroad/Season 2/._S02E01.mp4"))).toBe(true);
    expect(existsSync(join(lib.root, "Agents/Season 5/Agents - S05E07 - title-sample.mkv"))).toBe(true);
  });

  it("keeps a file named as a sample when no duration source exists", async () => {
    const lib = await library("unprobed", { "Show - S01E01-sample.mkv": "clip" }, {}, false);
    await lib.service.rescan(lib.id);
    expect(await lib.paths()).toEqual(["Show - S01E01-sample.mkv"]);
  });

  it("removes unmatched rows of excluded files, keeps matched rows and keeps the files", async () => {
    const lib = await library("rows", {
      "Season 2/._S02E01.mp4": APPLE_DOUBLE,
      "Season 5/S05E07-sample.mkv": "clip",
      "Season 5/S05E06-sample.mkv": "clip",
      "Season 5/S05E08.mkv": "video",
    }, { "Season 5/S05E07-sample.mkv": 62_000, "Season 5/S05E06-sample.mkv": 62_000 });
    const put = (path: string, itemKey?: string) => catalog.put({ fileId: `existing:${path}`, libraryId: lib.id, itemKey: itemKey ?? `existing:${path}`,
      path: join(lib.root, path), quality: "unknown", method: "existing", sourceHash: path });
    await put("Season 2/._S02E01.mp4");
    await put("Season 5/S05E07-sample.mkv");
    // A manual match is a choice. The scan keeps it and does not probe it.
    await put("Season 5/S05E06-sample.mkv", "series-show:S05E06");
    const result = await lib.service.rescan(lib.id);
    expect(await lib.paths()).toEqual(["Season 5/S05E06-sample.mkv", "Season 5/S05E08.mkv"]);
    expect((await catalog.get("existing:Season 5/S05E06-sample.mkv"))?.itemKey).toBe("series-show:S05E06");
    expect(lib.removed.sort()).toEqual(["existing:Season 2/._S02E01.mp4", "existing:Season 5/S05E07-sample.mkv"]);
    expect(lib.upserts.sort()).toEqual(["Season 5/S05E06-sample.mkv", "Season 5/S05E08.mkv"]);
    expect(lib.probed).toEqual(["Season 5/S05E07-sample.mkv"]);
    expect(result).toMatchObject({ missingRemoved: 0, skipped: 2, errors: [] });
    expect(existsSync(join(lib.root, "Season 2/._S02E01.mp4"))).toBe(true);
    expect(existsSync(join(lib.root, "Season 5/S05E07-sample.mkv"))).toBe(true);
  });

  it("keeps a row that was matched while the scan ran", async () => {
    const lib = await library("race", { "S01E01-sample.mkv": "clip" }, {});
    await catalog.put({ fileId: "existing:race", libraryId: lib.id, itemKey: "existing:race", path: join(lib.root, "S01E01-sample.mkv"),
      quality: "unknown", method: "existing", sourceHash: "race" });
    // The probe answers after a manual match is saved.
    const service = new LibraryService({ bus: new EventBus(db), libraries: new LibraryRepository(db), mediaCatalog: catalog,
      mediaDurationMs: async () => {
        await db.updateTable("media_catalog").set({ itemKey: "series-show:S01E01" }).where("fileId", "=", "existing:race").execute();
        return 60_000;
      } });
    await service.rescan(lib.id);
    expect((await catalog.get("existing:race"))?.itemKey).toBe("series-show:S01E01");
  });
});
