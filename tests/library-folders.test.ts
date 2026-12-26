/**
 * Library root folder browser: GET /api/v1/libraries/folders.
 *
 * Covers: admin-only access, directory-only listings under the trusted media
 * roots, hidden entries, traversal and symlink escapes, missing mounts,
 * access denied, bounded listings and the TANTALAR_MEDIA_ROOTS parser.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, rmSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kysely } from "kysely";
import { migrate, openDatabase, LibraryRepository, MediaCatalogRepository, type Db } from "@tantalar/db";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import { browseFolders, mediaRootsFromEnv, MAX_FOLDERS } from "../apps/server/src/library-folders.js";

let db: Kysely<Db>;
let auth: AuthService;
let app: Awaited<ReturnType<typeof buildServer>>;
let address = "";
let dir = "";
let media = "";
let secret = "";
let adminCookie = "";
let viewerCookie = "";
const previousRoots = process.env["TANTALAR_MEDIA_ROOTS"];

async function login(username: string, password: string): Promise<string> {
  const res = await fetch(`${address}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c?.startsWith("tantalar_session=")) ?? "";
}

async function browse(path?: string, cookie = adminCookie): Promise<Response> {
  const query = path === undefined ? "" : `?${new URLSearchParams({ path })}`;
  return fetch(`${address}/api/v1/libraries/folders${query}`, { headers: cookie ? { cookie } : {} });
}

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-folders-")));
  media = join(dir, "media");
  secret = join(dir, "secret");
  mkdirSync(join(media, "library", "movies"), { recursive: true });
  mkdirSync(join(media, "library", "series"), { recursive: true });
  mkdirSync(join(media, "downloads"), { recursive: true });
  mkdirSync(join(media, ".hidden-config"), { recursive: true });
  writeFileSync(join(media, "library", "notes.txt"), "not a folder");
  mkdirSync(join(secret, "keys"), { recursive: true });
  symlinkSync(secret, join(media, "escape"));
  symlinkSync(join(media, "library"), join(media, "library-link"));
  process.env["TANTALAR_MEDIA_ROOTS"] = `${media}:${join(dir, "unmounted")}`;

  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  auth = new AuthService(db);
  const bus = new EventBus(db);
  const container = new ServiceContainer();
  const library = new LibraryService({ bus, libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db) });
  app = await buildServer({
    auth,
    db,
    bus,
    supervisor: { list: () => [] } as unknown as Supervisor,
    container,
    ready: () => true,
    library,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  address = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  await auth.createUser("admin", "password-admin-1", "admin");
  await auth.createUser("viewer", "password-viewer-1", "viewer");
  adminCookie = await login("admin", "password-admin-1");
  viewerCookie = await login("viewer", "password-viewer-1");
});

afterAll(async () => {
  if (previousRoots === undefined) delete process.env["TANTALAR_MEDIA_ROOTS"];
  else process.env["TANTALAR_MEDIA_ROOTS"] = previousRoots;
  try {
    await app.close();
    await db.destroy();
  } finally {
    chmodSync(join(media, "library", "series"), 0o755);
    cleanupTempDirectories();
  }
});

describe("folder browser access", () => {
  it("requires a signed-in administrator", async () => {
    expect((await browse(undefined, "")).status).toBe(401);
    expect((await browse(media, viewerCookie)).status).toBe(403);
  });
});

describe("folder browser listings", () => {
  it("lists only real, visible folders of the single mounted root by default", async () => {
    const res = await browse();
    expect(res.status).toBe(200);
    const body = await res.json() as { path: string; parent: string | null; folders: Array<{ name: string; path: string }>; roots: Array<{ path: string; available: boolean }> };
    expect(body.path).toBe(media);
    expect(body.parent).toBeNull();
    expect(body.folders.map((folder) => folder.name)).toEqual(["downloads", "library"]);
    expect(body.roots).toEqual([
      { path: media, available: true },
      { path: join(dir, "unmounted"), available: false },
    ]);
  });

  it("keeps the trailing space when two folder names differ only by a space", async () => {
    const spaced = join(media, "library", "movies ");
    mkdirSync(spaced);
    try {
      expect((await browseFolders([media], spaced)).path).toBe(spaced);
    } finally { rmSync(spaced, { recursive: true }); }
  });

  it("lists nested folders without files and reports the parent", async () => {
    const body = await (await browse(join(media, "library"))).json() as { path: string; parent: string; folders: Array<{ name: string; path: string }> };
    expect(body.parent).toBe(media);
    expect(body.folders).toEqual([
      { name: "movies", path: join(media, "library", "movies") },
      { name: "series", path: join(media, "library", "series") },
    ]);
  });

  it("refuses paths outside the roots before touching the disk", async () => {
    for (const path of [secret, "/etc", `${media}/../secret`, `${media}-other`, "/"]) {
      const res = await browse(path);
      expect(res.status, path).toBe(403);
      expect((await res.json() as { code: string }).code).toBe("outside_roots");
    }
  });

  it("refuses relative, oversized and repeated paths", async () => {
    expect((await browse("media/library")).status).toBe(400);
    expect((await browse(`/${"a".repeat(5000)}`)).status).toBe(400);
    const repeated = await fetch(`${address}/api/v1/libraries/folders?path=${encodeURIComponent(media)}&path=%2Fetc`, { headers: { cookie: adminCookie } });
    expect(repeated.status).toBe(400);
  });

  it("refuses symlink escapes and links inside the root", async () => {
    for (const path of [join(media, "escape"), join(media, "escape", "keys"), join(media, "library-link")]) {
      const res = await browse(path);
      expect(res.status, path).toBe(400);
      expect((await res.json() as { code: string }).code).toBe("symlink");
    }
  });

  it("reports missing folders, files and unmounted roots with distinct codes", async () => {
    const missing = await browse(join(media, "nope"));
    expect(missing.status).toBe(404);
    expect((await missing.json() as { code: string }).code).toBe("not_found");
    const file = await browse(join(media, "library", "notes.txt"));
    expect(file.status).toBe(400);
    expect((await file.json() as { code: string }).code).toBe("not_directory");
    const unmounted = await browse(join(dir, "unmounted", "movies"));
    expect(unmounted.status).toBe(404);
    expect((await unmounted.json() as { error: string }).error).toMatch(/not mounted/);
  });

  it.skipIf(process.getuid?.() === 0)("reports access denied without listing", async () => {
    const locked = join(media, "library", "series");
    chmodSync(locked, 0o000);
    try {
      const res = await browse(locked);
      expect(res.status).toBe(403);
      expect((await res.json() as { code: string }).code).toBe("access_denied");
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

describe("browseFolders", () => {
  it("bounds a large listing and marks it truncated", async () => {
    const big = join(dir, "big");
    for (let index = 0; index < MAX_FOLDERS + 5; index += 1) mkdirSync(join(big, `f${index}`), { recursive: true });
    const listing = await browseFolders([big], big);
    expect(listing.folders).toHaveLength(MAX_FOLDERS);
    expect(listing.truncated).toBe(true);
    expect(listing.folders[0]?.name).toBe("f0");
    expect(listing.folders[1]?.name).toBe("f1");
  });

  it("filters by search before the cap and flags incomplete matches", async () => {
    const big = join(dir, "search");
    for (let index = 0; index < MAX_FOLDERS + 20; index += 1) mkdirSync(join(big, `Movie ${index}`), { recursive: true });
    mkdirSync(join(big, "Zulu Archive"), { recursive: true });
    const unfiltered = await browseFolders([big], big);
    expect(unfiltered.truncated).toBe(true);
    expect(unfiltered.folders.some((folder) => folder.name === "Zulu Archive")).toBe(false);

    const found = await browseFolders([big], big, "  zulu ");
    expect(found.folders).toEqual([{ name: "Zulu Archive", path: join(big, "Zulu Archive") }]);
    expect(found.truncated).toBe(false);

    const many = await browseFolders([big], big, "movie");
    expect(many.folders).toHaveLength(MAX_FOLDERS);
    expect(many.truncated).toBe(true);
    await expect(browseFolders([big], big, "x".repeat(300))).rejects.toMatchObject({ code: "invalid_query" });
  });

  it("never treats the filesystem root or a symlinked root as browsable", async () => {
    const toRoot = join(dir, "media-to-root");
    const toSecret = join(dir, "media-to-secret");
    symlinkSync("/", toRoot);
    symlinkSync(secret, toSecret);
    for (const root of ["/", toRoot, toSecret]) {
      const listing = await browseFolders([root]);
      expect(listing.roots, root).toEqual([{ path: root, available: false }]);
      expect(listing.folders, root).toEqual([]);
      await expect(browseFolders([root], root), root).rejects.toMatchObject({ code: "not_found" });
    }
    await expect(browseFolders([toRoot], join(toRoot, "etc"))).rejects.toMatchObject({ code: "not_found" });
    await expect(browseFolders(["/"], "/etc")).rejects.toMatchObject({ code: "not_found" });
    expect(mediaRootsFromEnv("/:/media")).toEqual(["/media"]);
  });

  it("refuses a whole drive as a library folder, with the next step", () => {
    expect(() => LibraryService.resolveRoot("/")).toThrow("Choose a folder on this drive, not the whole drive.");
    expect(LibraryService.resolveRoot(join(media, "library"))).toBe(join(media, "library"));
  });

  it("searches through the HTTP route", async () => {
    const body = await (await fetch(`${address}/api/v1/libraries/folders?${new URLSearchParams({ path: join(media, "library"), q: "MOV" })}`, { headers: { cookie: adminCookie } })).json() as { folders: Array<{ name: string }>; truncated: boolean };
    expect(body.folders.map((folder) => folder.name)).toEqual(["movies"]);
    expect(body.truncated).toBe(false);
  });

  it("returns the root list when several roots are mounted", async () => {
    const other = join(dir, "other");
    mkdirSync(other, { recursive: true });
    const listing = await browseFolders([media, other]);
    expect(listing.path).toBeNull();
    expect(listing.folders.map((folder) => folder.path)).toEqual([media, other]);
  });

  it("returns an empty root list when nothing is mounted", async () => {
    const listing = await browseFolders([join(dir, "absent")]);
    expect(listing.folders).toEqual([]);
    expect(listing.roots).toEqual([{ path: join(dir, "absent"), available: false }]);
  });

  it("parses TANTALAR_MEDIA_ROOTS and defaults to /media", () => {
    expect(mediaRootsFromEnv(undefined)).toEqual(["/media"]);
    expect(mediaRootsFromEnv("  ")).toEqual(["/media"]);
    expect(mediaRootsFromEnv("/media/:relative:/srv/films//:/media")).toEqual(["/media", "/srv/films"]);
  });
});
