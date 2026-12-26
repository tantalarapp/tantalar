import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { sql } from "kysely";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

// The last resort for one file when metadata search has no right title, is
// offline, or cannot add it: an unmonitored title with no provider identity.
// Example: "Outnumbered/Christmas Special (2009)/Christmas Special (2009).mkv"
// has no managed show.

const SERIES = "dev.tantalar.capability.automation.series";
const MOVIES = "dev.tantalar.capability.automation.movies";
const FILE = "Outnumbered/Christmas Special (2009)/Christmas Special (2009).mkv";

let kernel: Kernel, root: string, address: string, fileId: string, libraryId: string;
let headers: Record<string, string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-local-title-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken,
    "content-type": "application/json" };
  const libraryRoot = join(root, "tv");
  const library = await new LibraryRepository(kernel.db).create({ name: "TV", rootPath: libraryRoot, kind: "series" });
  libraryId = library.id;
  const path = join(libraryRoot, FILE);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "outnumbered");
  fileId = (await new MediaCatalogRepository(kernel.db).put({ libraryId, itemKey: "existing:outnumbered", path,
    quality: "1080p", method: "existing", sourceHash: "outnumbered" })).record.fileId;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

const addLocal = (body: Record<string, unknown>) => fetch(`${address}/api/v1/acquisition/managed/local`,
  { method: "POST", headers, body: JSON.stringify(body) });
const match = (kind: string, id: string, body: Record<string, unknown>) => fetch(`${address}/api/v1/acquisition/managed/${kind}/${id}/match`,
  { method: "POST", headers, body: JSON.stringify({ fileId, ...body }) });
const series = (seriesId: string) => kernel.container.resolve(SERIES).invoke("get-series", { seriesId }) as Promise<Record<string, unknown>>;
const movie = (movieId: string) => kernel.container.resolve(MOVIES).invoke("get-movie", { movieId }) as Promise<Record<string, unknown>>;
const itemKey = async () => (await kernel.db.selectFrom("media_catalog").select("itemKey").where("fileId", "=", fileId).executeTakeFirstOrThrow()).itemKey;

describe("local title for one file", () => {
  it("adds an unmonitored series with only the stated episode and no provider identity, then matches the file", async () => {
    const metadata = vi.spyOn(kernel.container.resolve("dev.tantalar.capability.metadata-provider"), "invoke");
    const response = await addLocal({ kind: "series", title: "Outnumbered", year: 2009, episodeKey: "S00E01" });
    expect(response.status).toBe(201);
    const body = await response.json() as { item: { id: string; kind: string; title: string; monitored: boolean }; created: boolean };
    expect(body).toMatchObject({ created: true, item: { kind: "series", title: "Outnumbered", monitored: false } });
    expect(metadata).not.toHaveBeenCalled();
    const saved = await series(body.item.id);
    expect(saved).toMatchObject({ name: "Outnumbered", year: 2009, monitored: false, monitorMode: "none", episodeCount: 1 });
    expect(saved.episodes).toEqual([expect.objectContaining({ episodeKey: "S00E01", local: true })]);
    expect(saved.externalId).toBeUndefined();
    expect(saved.provider).toBeUndefined();
    expect(saved.overview).toBeUndefined();
    expect(saved.artworkUrl).toBeUndefined();
    expect(saved.destinationLibraryId).toBeUndefined();
    expect((saved.episodes as Array<Record<string, unknown>>).map(({ episodeKey, title, airDate }) => ({ episodeKey, title, airDate })))
      .toEqual([{ episodeKey: "S00E01", title: undefined, airDate: undefined }]);
    const matched = await match("series", body.item.id, { episodeKey: "S00E01" });
    expect(matched.status).toBe(200);
    expect(await itemKey()).toBe(`${body.item.id}:S00E01`);
    const wanted = await kernel.container.resolve(SERIES).invoke("wanted", {}) as { wanted: unknown[] };
    expect(wanted.wanted).toEqual([]);
    const audit = await kernel.db.selectFrom("audit_log").select(["action", "targetId"]).where("action", "=", "managed-media.local-added").execute();
    expect(audit).toEqual([{ action: "managed-media.local-added", targetId: body.item.id }]);
  });

  it("adds an unmonitored movie with no provider identity", async () => {
    const response = await addLocal({ kind: "movie", title: "Home Video" });
    expect(response.status).toBe(201);
    const { item } = await response.json() as { item: { id: string; monitored: boolean } };
    expect(item.monitored).toBe(false);
    const saved = await movie(item.id);
    expect(saved).toMatchObject({ title: "Home Video", monitored: false });
    expect(saved.year).toBeUndefined();
    expect(saved.externalId).toBeUndefined();
    expect(saved.provider).toBeUndefined();
    expect((await match("movie", item.id, { versionId: "default" })).status).toBe(200);
    expect(await itemKey()).toBe(item.id);
  });

  it.each(["series", "movie"])("keeps distinct local %s titles without Latin letters", async kind => {
    const ids = new Set<string>();
    for (const title of ["千と千尋の神隠し", "もののけ姫", "..."]) {
      const body = { kind, title, ...(kind === "series" ? { episodeKey: "S00E01" } : {}) };
      const response = await addLocal(body);
      expect(response.status).toBe(201);
      const { item } = await response.json() as { item: { id: string } };
      expect(item.id).toMatch(/^(series|movie)-[a-z0-9]+/);
      expect((await addLocal(body)).status).toBe(409);
      ids.add(item.id);
    }
    expect(ids.size).toBe(3);
  });

  it("never changes a managed series whose name gives the same id, and names it so the person can use it", async () => {
    const plugin = kernel.container.resolve(SERIES);
    const { seriesId } = await plugin.invoke("add-series", { name: "Outnumbered", year: 2007, provider: "tmdb", externalId: "1234", monitorMode: "all",
      profile: { name: "uhd", preferredQualities: ["2160p"] }, episodes: [{ season: 1, episode: 1, title: "Pilot" }] }) as { seriesId: string };
    const before = await series(seriesId);
    const response = await addLocal({ kind: "series", title: "Outnumbered", episodeKey: "S00E01" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "local_title_exists", item: { id: seriesId, kind: "series", title: "Outnumbered" } });
    expect(await series(seriesId)).toEqual(before);
    expect(await itemKey()).toBe("existing:outnumbered");
  });

  it("never changes a managed movie of the same name and year", async () => {
    const plugin = kernel.container.resolve(MOVIES);
    const { movieId } = await plugin.invoke("add-movie", { title: "Home Video", year: 2001, monitored: true, wantedVersionProfileIds: ["extended"],
      profile: { name: "uhd", preferredQualities: ["2160p"] } }) as { movieId: string };
    const before = await movie(movieId);
    const response = await addLocal({ kind: "movie", title: "Home Video", year: 2001 });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "local_title_exists", item: { id: movieId, kind: "movie", wantedVersionProfileIds: ["extended"] } });
    expect(await movie(movieId)).toEqual(before);
  });

  it("creates one title when the same request repeats or races", async () => {
    const responses = await Promise.all([1, 2, 3].map(() => addLocal({ kind: "series", title: "Outnumbered", episodeKey: "S00E01" })));
    expect(responses.map(response => response.status).sort()).toEqual([201, 409, 409]);
    const listed = await kernel.container.resolve(SERIES).invoke("list-series", {}) as { series: Array<{ name: string }> };
    expect(listed.series.filter(item => item.name === "Outnumbered")).toHaveLength(1);
    expect((await addLocal({ kind: "series", title: "Outnumbered", episodeKey: "S00E01" })).status).toBe(409);
  });

  it("reports a failed save and keeps no title, so a retry creates it", async () => {
    for (const [kind, plugin, title, episode] of [["series", "series", "Outnumbered", { episodeKey: "S00E01" }], ["movie", "movies", "Home Video", {}]] as const) {
      for (const event of ["INSERT", "UPDATE"]) {
        await sql.raw(`CREATE TRIGGER fail_${plugin}_${event.toLowerCase()} BEFORE ${event} ON plugin_documents
          WHEN NEW.plugin_id = 'dev.tantalar.plugin.${plugin}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`).execute(kernel.db);
      }
      const failed = await addLocal({ kind, title, ...episode });
      expect(failed.status, kind).toBe(503);
      for (const event of ["insert", "update"]) await sql.raw(`DROP TRIGGER fail_${plugin}_${event}`).execute(kernel.db);
      const retried = await addLocal({ kind, title, ...episode });
      expect(retried.status, kind).toBe(201);
    }
  });

  it("rejects bad input and requests without an administrator session or CSRF token", async () => {
    for (const body of [
      { kind: "series", title: "Outnumbered" },
      { kind: "series", title: "Outnumbered", episodeKey: "S01E00" },
      { kind: "series", title: "Outnumbered", episodeKey: "S01E001" },
      { kind: "series", title: "Outnumbered", episodeKey: "1x01" },
      { kind: "movie", title: "   " },
      { kind: "movie", title: "Home Video", episodeKey: "S01E01" },
    ]) expect((await addLocal(body)).status, JSON.stringify(body)).toBe(400);
    const noCsrf = await fetch(`${address}/api/v1/acquisition/managed/local`, { method: "POST",
      headers: { cookie: headers.cookie!, "content-type": "application/json" }, body: JSON.stringify({ kind: "movie", title: "Home Video" }) });
    expect(noCsrf.status).toBe(403);
    const viewer = await kernel.auth.createSession(await kernel.auth.createUser("viewer", "password-viewer-1", "viewer"));
    const asViewer = await fetch(`${address}/api/v1/acquisition/managed/local`, { method: "POST", headers: {
      cookie: `tantalar_session=${viewer.token}; tantalar_csrf=${viewer.csrfToken}`, "x-csrf-token": viewer.csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ kind: "movie", title: "Home Video" }) });
    expect(asViewer.status).toBe(403);
    const listed = await kernel.container.resolve(MOVIES).invoke("list-movies", {}) as { movies: unknown[] };
    expect(listed.movies).toEqual([]);
    // The server keeps no provider identity that a client sends.
    const sent = await addLocal({ kind: "movie", title: "Home Video", provider: "tmdb", externalId: "tmdb-1", overview: "Invented" });
    const { item } = await sent.json() as { item: { id: string } };
    const saved = await movie(item.id);
    expect([saved.provider, saved.externalId, saved.overview]).toEqual([undefined, undefined, undefined]);
  });
});
