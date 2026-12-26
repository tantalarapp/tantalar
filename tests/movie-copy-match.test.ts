import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";
import { defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";
import { fileIssues } from "../apps/server/src/file-issues.js";

const movieCap = "dev.tantalar.capability.automation.movies";
const servingCap = "dev.tantalar.capability.serving";
const manifest = (id: string, capability: string, entry: string) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides: [capability], requires: [], subscriptions: [], entry: { command: `node ${resolve(entry)}` } });
let kernel: Kernel, app: Awaited<ReturnType<typeof buildServer>>, root: string, headers: Record<string, string>;
let libraryId: string, otherLibraryId: string, movieId: string, installedId: string, installedPath: string, sourceId: string, sourcePath: string;
let refreshed: string[];
const movies = () => kernel.container.resolve(movieCap);
const catalog = () => new MediaCatalogRepository(kernel.db);
const match = (payload: Record<string, unknown>, id = movieId) => app.inject({ method: "POST",
  url: `/api/v1/acquisition/managed/movie/${id}/match`, headers, payload: { fileId: sourceId, ...payload } });
const confirmation = () => ({ installedFileId: installedId, installedPath, sourcePath });
const audits = () => kernel.db.selectFrom("audit_log").selectAll().where("action", "like", "managed-media.file.%").execute();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-copy-match-"));
  kernel = await boot({ env: {}, skipConfigPlugins: true,
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", movieCap, "plugins/movies/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.serving", servingCap, "plugins/serving/dist/plugin.js"), { stateFile: join(root, "serving.json") });
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", "dev.tantalar.capability.importer", "plugins/library/dist/plugin.js"), {});
  const libraries = new LibraryRepository(kernel.db);
  await mkdir(join(root, "movies"));
  await mkdir(join(root, "other"));
  libraryId = (await libraries.create({ name: "Movies", kind: "movie", rootPath: join(root, "movies") })).id;
  otherLibraryId = (await libraries.create({ name: "Other", kind: "movie", rootPath: join(root, "other") })).id;
  movieId = (await movies().invoke("add-movie", { title: "Fixture Movie", year: 2024, monitored: true }) as { movieId: string }).movieId;
  installedPath = join(root, "movies", "Fixture Movie (2024)", "Fixture Movie (2024) 1080p.mkv");
  sourcePath = join(root, "movies", "Fixture Movie (2024)", "Fixture.Movie.2024.PROPER.1080p.mkv");
  await mkdir(join(root, "movies", "Fixture Movie (2024)"));
  await writeFile(installedPath, "installed bytes");
  await writeFile(sourcePath, "proper bytes");
  installedId = (await catalog().put({ libraryId, itemKey: movieId, path: installedPath, quality: "1080p", method: "copy", sourceHash: "a".repeat(64) })).record.fileId;
  await movies().invoke("mark-acquired", { movieId, guid: `file:${installedId}` });
  sourceId = "existing:proper";
  await catalog().put({ fileId: sourceId, libraryId, itemKey: sourceId, path: sourcePath, quality: "1080p", method: "existing", sourceHash: "proper" });
  refreshed = [];
  const library = new LibraryService({ bus: kernel.bus, libraries, mediaCatalog: catalog(), onCatalogUpsert: async record => { refreshed.push(record.fileId); } });
  const admin = await kernel.auth.createUser("admin", "fixture-password", "admin");
  const session = await kernel.auth.createSession(admin);
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  app = await buildServer({ auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor, container: kernel.container,
    library, ready: () => true, ops: { auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor,
      container: kernel.container, ready: () => true, dataDir: root } });
});
afterEach(async () => {
  await app?.close();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

async function assertUnchanged() {
  expect(await catalog().get(sourceId)).toMatchObject({ itemKey: sourceId, versionId: "default", path: sourcePath });
  expect(await catalog().get(installedId)).toMatchObject({ itemKey: movieId, versionId: "default", path: installedPath });
  expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: `file:${installedId}` });
  expect(await audits()).toEqual([]);
}

describe("manual movie copy confirmation", () => {
  it("names the installed file in a 409 conflict and changes nothing", async () => {
    const response = await match({});
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toEqual({ error: expect.stringMatching(/already has a file/), code: "movie_copy_conflict", copy: confirmation() });
    const explicitDefault = await match({ versionId: "default" });
    expect(explicitDefault.json()).toMatchObject({ code: "movie_copy_conflict", copy: confirmation() });
    await assertUnchanged();
  });

  it("links the file as another copy and keeps both files and the primary acquisition", async () => {
    const before = await movies().invoke("get-movie", { movieId });
    const response = await match({ confirmCopy: confirmation() });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ matched: true, itemKey: movieId, versionId: "default", additionalCopy: true, warnings: [] });
    expect(response.json()).not.toHaveProperty("rename");
    expect(await catalog().get(sourceId)).toMatchObject({ itemKey: movieId, versionId: "default", path: sourcePath, libraryId });
    expect(await catalog().get(installedId)).toMatchObject({ itemKey: movieId, versionId: "default", path: installedPath });
    expect(await readFile(installedPath, "utf8")).toBe("installed bytes");
    expect(await readFile(sourcePath, "utf8")).toBe("proper bytes");
    const after = await movies().invoke("get-movie", { movieId }) as Record<string, unknown>;
    expect(after.acquiredGuid).toBe(`file:${installedId}`);
    expect(after.versionAcquisitions).toEqual((before as Record<string, unknown>).versionAcquisitions);
    expect(refreshed).toEqual([sourceId]);
    const audit = await audits();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "managed-media.file.copy-matched", targetType: "movie", targetId: movieId });
    expect(JSON.parse(audit[0]!.detail)).toEqual({ fileId: sourceId, versionId: "default", additionalCopy: true,
      installedFileId: installedId, installedPath, sourcePath });
    // File issues shows both copies as one duplicate group.
    const issues = await fileIssues(kernel.db, kernel.container, libraryId, "default");
    const duplicates = issues.filter(item => item.issues.includes("duplicate"));
    expect(duplicates.map(item => item.fileId).sort()).toEqual([installedId, sourceId].sort());
    expect(new Set(duplicates.map(item => item.duplicateGroup)).size).toBe(1);
  });

  it.each([
    ["installed file", () => ({ ...confirmation(), installedFileId: "another-file" })],
    ["installed path", () => ({ ...confirmation(), installedPath: join(root, "movies", "moved.mkv") })],
    ["source path", () => ({ ...confirmation(), sourcePath: join(root, "movies", "other.mkv") })],
  ])("fails a confirmation with a stale %s", async (_name, confirm) => {
    const response = await match({ confirmCopy: confirm() });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ code: "movie_copy_conflict", copy: confirmation(), error: expect.stringMatching(/changed/) });
    await assertUnchanged();
  });

  it("fails a confirmation when the installed file is gone", async () => {
    await kernel.db.deleteFrom("media_catalog").where("fileId", "=", installedId).execute();
    const response = await match({ confirmCopy: confirmation() });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toMatch(/changed/);
    expect(await catalog().get(sourceId)).toMatchObject({ itemKey: sourceId });
    expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: `file:${installedId}` });
  });

  it("fails a confirmation for a source that is already matched", async () => {
    await kernel.db.updateTable("media_catalog").set({ itemKey: movieId }).where("fileId", "=", sourceId).execute();
    const response = await match({ confirmCopy: confirmation() });
    expect(response.statusCode).toBe(409);
    expect(response.json()).not.toHaveProperty("code");
  });

  it("keeps the plain conflict for another library", async () => {
    await kernel.db.updateTable("media_catalog").set({ libraryId: otherLibraryId }).where("fileId", "=", installedId).execute();
    const plain = await match({});
    expect(plain.statusCode).toBe(409);
    expect(plain.json()).toEqual({ error: "This version already has a file. Its file was kept." });
    const confirmed = await match({ confirmCopy: confirmation() });
    expect(confirmed.statusCode).toBe(409);
    expect(confirmed.json()).not.toHaveProperty("code");
    expect(await catalog().get(sourceId)).toMatchObject({ itemKey: sourceId });
  });

  it("keeps the plain conflict for another version", async () => {
    const versionId = (await new VersionProfiles(kernel.db).save({ name: "4K HDR", qualityProfile: defaultQualityConfiguration().profiles[2]! })).id;
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default", versionId] });
    await kernel.db.updateTable("media_catalog").set({ versionId }).where("fileId", "=", installedId).execute();
    const response = await match({ versionId, confirmCopy: confirmation() });
    expect(response.statusCode).toBe(409);
    expect(response.json()).not.toHaveProperty("code");
    expect(await catalog().get(sourceId)).toMatchObject({ itemKey: sourceId });
  });

  it("rejects a confirmation for a series match", async () => {
    const response = await app.inject({ method: "POST", url: "/api/v1/acquisition/managed/series/any/match", headers,
      payload: { fileId: sourceId, episodeKey: "S01E01", confirmCopy: confirmation() } });
    expect(response.statusCode).toBe(400);
    expect(await catalog().get(sourceId)).toMatchObject({ itemKey: sourceId });
  });

  it("rejects a malformed confirmation", async () => {
    const response = await match({ confirmCopy: { installedFileId: installedId } });
    expect(response.statusCode).toBe(400);
    await assertUnchanged();
  });
});
