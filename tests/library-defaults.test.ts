import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";

let kernel: Kernel, app: Awaited<ReturnType<typeof buildServer>>, root: string, headers: Record<string, string>;
let libraries: LibraryRepository, imports: string, movies: string, tv: string;
const request = (method: "GET" | "PUT", url: string, payload?: unknown, as = headers) =>
  app.inject({ method, url, headers: as, ...(payload ? { payload } : {}) });
const destinations = async (kind: "movie" | "series") => (await request("GET", `/api/v1/acquisition/destinations?kind=${kind}`)).json();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-library-defaults-"));
  kernel = await boot({ env: {}, skipConfigPlugins: true,
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  for (const folder of ["imports", "movies", "tv"]) await mkdir(join(root, folder));
  libraries = new LibraryRepository(kernel.db);
  // Two writable movie libraries. "Movie imports" is first by name.
  imports = (await libraries.create({ name: "Movie imports", kind: "movie", rootPath: join(root, "imports") })).id;
  movies = (await libraries.create({ name: "Movies", kind: "movie", rootPath: join(root, "movies") })).id;
  tv = (await libraries.create({ name: "TV", kind: "series", rootPath: join(root, "tv") })).id;
  const user = await kernel.auth.createUser("admin", "fixture-password", "admin");
  const session = await kernel.auth.createSession(user);
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  const deps = { auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor, container: kernel.container, ready: () => true };
  app = await buildServer({ ...deps, ops: { ...deps, dataDir: root } });
});
afterEach(async () => {
  await app?.close();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

describe("default libraries for new titles", () => {
  it("never selects the first library by name when several are eligible and no default exists", async () => {
    expect(await destinations("movie")).toEqual({
      libraries: [{ id: imports, name: "Movie imports" }, { id: movies, name: "Movies" }], defaultLibraryId: null, selectedLibraryId: null,
    });
  });

  it("selects the only eligible library without a default", async () => {
    expect(await destinations("series")).toMatchObject({ defaultLibraryId: null, selectedLibraryId: tv });
  });

  it("saves the movie and series defaults independently", async () => {
    const saved = await request("PUT", "/api/v1/acquisition/library-defaults", { movie: movies });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().saved).toEqual({ movie: movies, series: null });
    expect(await destinations("movie")).toMatchObject({ defaultLibraryId: movies, selectedLibraryId: movies });
    await request("PUT", "/api/v1/acquisition/library-defaults", { series: tv });
    const state = (await request("GET", "/api/v1/acquisition/library-defaults")).json();
    expect(state.movie).toMatchObject({ defaultLibraryId: movies, selectedLibraryId: movies });
    expect(state.series).toMatchObject({ defaultLibraryId: tv, selectedLibraryId: tv });
    // Clearing one default leaves the other.
    await request("PUT", "/api/v1/acquisition/library-defaults", { movie: null });
    expect((await request("GET", "/api/v1/acquisition/library-defaults")).json()).toMatchObject({
      movie: { defaultLibraryId: null, selectedLibraryId: null }, series: { defaultLibraryId: tv },
    });
  });

  it("keeps both defaults when a movie save and a series save run at the same time", async () => {
    const results = await Promise.all([
      request("PUT", "/api/v1/acquisition/library-defaults", { movie: movies }),
      request("PUT", "/api/v1/acquisition/library-defaults", { series: tv }),
    ]);
    expect(results.map(result => result.statusCode)).toEqual([200, 200]);
    expect((await request("GET", "/api/v1/acquisition/library-defaults")).json()).toMatchObject({
      movie: { defaultLibraryId: movies }, series: { defaultLibraryId: tv },
    });
  });

  it("rejects a library of another media type, a disabled library and an unknown library", async () => {
    for (const body of [{ movie: tv }, { series: movies }, { movie: "missing" }]) {
      const result = await request("PUT", "/api/v1/acquisition/library-defaults", body);
      expect(result.statusCode).toBe(400);
    }
    await libraries.update(imports, { enabled: false });
    expect((await request("PUT", "/api/v1/acquisition/library-defaults", { movie: imports })).statusCode).toBe(400);
    expect((await request("PUT", "/api/v1/acquisition/library-defaults", {})).statusCode).toBe(400);
    expect((await request("GET", "/api/v1/acquisition/library-defaults")).json()).toMatchObject({
      movie: { defaultLibraryId: null }, series: { defaultLibraryId: null },
    });
  });

  it.skipIf(process.getuid?.() === 0)("rejects a read-only library", async () => {
    await chmod(join(root, "imports"), 0o555);
    try {
      expect((await request("PUT", "/api/v1/acquisition/library-defaults", { movie: imports })).statusCode).toBe(400);
    } finally { await chmod(join(root, "imports"), 0o755); }
  });

  it("reports a stale default and asks for a choice, without a change to the saved value", async () => {
    await request("PUT", "/api/v1/acquisition/library-defaults", { movie: movies });
    await libraries.update(movies, { enabled: false });
    // One eligible library is left, so it is selected.
    expect(await destinations("movie")).toEqual({
      libraries: [{ id: imports, name: "Movie imports" }], defaultLibraryId: movies, selectedLibraryId: imports,
      unavailableDefault: { id: movies, name: "Movies" },
    });
    await libraries.create({ name: "Archive", kind: "movie", rootPath: join(root, "tv") });
    expect(await destinations("movie")).toMatchObject({ defaultLibraryId: movies, selectedLibraryId: null, unavailableDefault: { id: movies } });
    await libraries.remove(movies);
    expect(await destinations("movie")).toMatchObject({ selectedLibraryId: null, unavailableDefault: { id: movies, name: null } });
  });

  it("requires an admin session and CSRF for a change", async () => {
    const { "x-csrf-token": _, ...noCsrf } = headers;
    expect((await request("PUT", "/api/v1/acquisition/library-defaults", { movie: movies }, noCsrf)).statusCode).toBe(403);
    const viewer = await kernel.auth.createUser("viewer", "fixture-password", "viewer");
    const session = await kernel.auth.createSession(viewer);
    const user = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    expect((await request("GET", "/api/v1/acquisition/library-defaults", undefined, user)).statusCode).toBe(403);
    expect((await request("PUT", "/api/v1/acquisition/library-defaults", { movie: movies }, user)).statusCode).toBe(403);
  });
});
