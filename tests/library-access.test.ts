/**
 * Library root access check. Reports read and write access with access(2),
 * without a probe file, and keeps a read-only library valid for playback.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase, LibraryRepository, MediaCatalogRepository, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { EventBus } from "../apps/server/src/events.js";
import { LibraryService } from "../apps/server/src/library.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

// A Docker read-only bind mount makes access(2) fail with EROFS. Simulate it for one folder.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    access: async (path: string, mode?: number) => {
      if (String(path).endsWith("read-only-mount") && mode !== undefined && (mode & actual.constants.W_OK)) {
        throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
      }
      return actual.access(path, mode);
    },
  };
});

let db: Kysely<Db>;
let service: LibraryService;
let dir: string;
const isRoot = process.getuid?.() === 0;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-library-access-")));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
  await migrate(db);
  service = new LibraryService({ bus: new EventBus(db), libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db) });
});

afterAll(async () => {
  await db.destroy();
  cleanupTempDirectories();
});

describe("library folder", () => {
  it("refuses a second library with the same folder, and names the library that uses it", async () => {
    const root = join(dir, "shared");
    mkdirSync(join(root, "kids"), { recursive: true });
    const first = await service.create({ name: "Films", rootPath: root, kind: "movie" });
    const refused = { statusCode: 409, message: 'The library "Films" already uses this folder. Choose another folder.' };
    await expect(service.create({ name: "More films", rootPath: `${root}/`, kind: "movie" })).rejects.toMatchObject(refused);
    // A folder inside it stays possible.
    const nested = await service.create({ name: "Kids", rootPath: join(root, "kids"), kind: "movie" });
    await expect(service.edit(nested.id, { rootPath: root })).rejects.toMatchObject(refused);
    // A library that shares its folder since an earlier version keeps working.
    const { id } = await new LibraryRepository(db).create({ name: "Old twin", rootPath: root, kind: "movie" });
    expect(await service.edit(id, { name: "Twin", rootPath: root })).toMatchObject({ name: "Twin", rootPath: root });
    for (const library of [first.id, nested.id, id]) await service.remove(library);
  });
});

describe("library root access", () => {
  it("reports read and write access for a writable root and creates no file", async () => {
    const root = join(dir, "writable");
    mkdirSync(root);
    const lib = await service.create({ name: "Writable", rootPath: root, kind: "movie" });
    const [result] = await service.validate(lib.id, undefined, { rootOnly: true });
    expect(result).toMatchObject({ ok: true, issues: [], access: { read: true, write: true } });
    expect(result?.access?.writeBlockedBy).toBeUndefined();
    expect(readdirSync(root)).toEqual([]);
  });

  it("keeps a read-only mount valid and names the mount as the cause", async () => {
    const root = join(dir, "read-only-mount");
    mkdirSync(root);
    const lib = await service.create({ name: "Mounted", rootPath: root, kind: "movie" });
    const [result] = await service.validate(lib.id, undefined, { rootOnly: true });
    expect(result).toMatchObject({ ok: true, issues: [], access: { read: true, write: false, writeBlockedBy: "read_only_mount" } });
  });

  it.skipIf(isRoot)("names file permissions as the cause when the folder mode denies writes", async () => {
    const root = join(dir, "no-write");
    mkdirSync(root);
    const lib = await service.create({ name: "Locked", rootPath: root, kind: "series" });
    chmodSync(root, 0o555);
    try {
      const [result] = await service.validate(lib.id, undefined, { rootOnly: true });
      expect(result).toMatchObject({ ok: true, access: { read: true, write: false, writeBlockedBy: "permission" } });
    } finally {
      chmodSync(root, 0o755);
    }
  });

  it.skipIf(isRoot)("fails a root that Tantalar cannot read", async () => {
    const root = join(dir, "no-read");
    mkdirSync(root);
    const lib = await service.create({ name: "Hidden", rootPath: root, kind: "movie" });
    chmodSync(root, 0o000);
    try {
      const [result] = await service.validate(lib.id, undefined, { rootOnly: true });
      expect(result?.ok).toBe(false);
      expect(result?.issues.map((issue) => issue.code)).toEqual(["root_unreadable"]);
      expect(result?.access?.read).toBe(false);
    } finally {
      chmodSync(root, 0o755);
    }
  });

  it("reports a file root as not a directory, without an access result", async () => {
    const root = join(dir, "folder-then-file");
    mkdirSync(root);
    const lib = await service.create({ name: "Replaced", rootPath: root, kind: "movie" });
    rmdirSync(root);
    writeFileSync(root, "x");
    const [result] = await service.validate(lib.id, undefined, { rootOnly: true });
    expect(result?.issues.map((issue) => issue.code)).toEqual(["root_not_directory"]);
    expect(result?.access).toBeUndefined();
  });

  it("checks catalogued files only in a full validation, not in a root-only check", async () => {
    const root = join(dir, "catalogued");
    mkdirSync(root);
    const lib = await service.create({ name: "Catalogued", rootPath: root, kind: "movie" });
    const file = join(root, "Film.mkv");
    writeFileSync(file, "x");
    await service.catalog({ libraryId: lib.id, itemKey: "m:film", path: file, quality: "1080p", method: "hardlink", sourceHash: "h-film" });
    unlinkSync(file);
    const [rootOnly] = await service.validate(lib.id, undefined, { rootOnly: true });
    expect(rootOnly).toMatchObject({ ok: true, issues: [] });
    const [full] = await service.validate(lib.id);
    expect(full?.issues.map((issue) => issue.code)).toContain("path_missing");
    expect(full?.access).toEqual({ read: true, write: true });
  });
});
