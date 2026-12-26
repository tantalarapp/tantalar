import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { link, lstat, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as filesystem from "node:fs/promises";
import { join, resolve } from "node:path";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository, PluginDocumentStore } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import { FileMaintenance } from "../apps/server/src/file-maintenance.js";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";
import { defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rmdir: vi.fn(actual.rmdir) };
});

const movieCap = "dev.tantalar.capability.automation.movies";
const moviePlugin = "dev.tantalar.plugin.movies";
const servingCap = "dev.tantalar.capability.serving";
const manifest = (id: string, capability: string, entry: string) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides: [capability], requires: [], subscriptions: [], entry: { command: `node ${resolve(entry)}` } });
let kernel: Kernel, app: Awaited<ReturnType<typeof buildServer>>, root: string;
let headers: Record<string, string>, libraryId: string, otherLibraryId: string, versionId: string, movieId: string, fileId: string;
let library: LibraryService;
const movies = () => kernel.container.resolve(movieCap);
const catalog = () => new MediaCatalogRepository(kernel.db);
const send = (payload: Record<string, unknown>) => app.inject({ method: "POST",
  url: `/api/v1/acquisition/managed/movie/${movieId}/match`, headers, payload: { fileId, versionId, ...payload } });
/** Confirmed moves send the previewed destination, as the UI does. */
const request = async (payload: Record<string, unknown>) => {
  if (payload.confirmMove !== true || "expectedPath" in payload) return send(payload);
  const preview = await send({ ...payload, confirmMove: undefined, previewMove: true });
  const expectedPath = preview.statusCode === 200 ? preview.json().rename?.destination : undefined;
  return send(expectedPath ? { ...payload, expectedPath } : payload);
};
const profile = () => ({ name: "4K HDR", qualityProfile: defaultQualityConfiguration().profiles[2]!, destinationLibraryId: libraryId });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-version-move-"));
  kernel = await boot({ env: {}, skipConfigPlugins: true,
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount(manifest(moviePlugin, movieCap, "plugins/movies/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.serving", servingCap, "plugins/serving/dist/plugin.js"), { stateFile: join(root, "serving.json") });
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", "dev.tantalar.capability.importer", "plugins/library/dist/plugin.js"), {});
  const libraries = new LibraryRepository(kernel.db);
  await mkdir(join(root, "movies"));
  await mkdir(join(root, "other"));
  libraryId = (await libraries.create({ name: "Movies 4K", kind: "movie", rootPath: join(root, "movies") })).id;
  otherLibraryId = (await libraries.create({ name: "Other", kind: "movie", rootPath: join(root, "other") })).id;
  versionId = (await new VersionProfiles(kernel.db).save(profile())).id;
  movieId = (await movies().invoke("add-movie", { title: "Fixture Movie", year: 2024, monitored: true,
    destinationLibraryId: otherLibraryId, wantedVersionProfileIds: ["default", versionId] }) as { movieId: string }).movieId;
  const path = join(root, "movies", "Fixture Movie (2024) 2160p.mkv");
  await writeFile(path, "unchanged video bytes");
  fileId = (await catalog().put({ libraryId, itemKey: movieId, path, quality: "2160p", method: "existing", sourceHash: "fixture" })).record.fileId;
  await movies().invoke("mark-acquired", { movieId, guid: `file:${fileId}` });
  // Exercise the route's real refresh hook and serving IPC with the updated catalog row.
  library = new LibraryService({ bus: kernel.bus, libraries, mediaCatalog: catalog(), onCatalogUpsert: async record => {
    await kernel.container.resolve(servingCap).invoke("register-entry", { ...record, kind: "movie", title: "Fixture Movie",
      container: "mp4", videoCodec: "h264", audioCodec: "aac", sizeBytes: 21, subtitles: [] });
  } });
  await library.refreshCatalogEntry(fileId);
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

async function assertKept() {
  expect(await catalog().get(fileId)).toMatchObject({ itemKey: movieId, versionId: "default" });
  expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: `file:${fileId}` });
  expect(await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "managed-media.file.moved").execute()).toEqual([]);
}

describe("confirmed movie file moves", () => {
  it("moves and renames Default, restores Wanted, refreshes serving, and audits both IDs", async () => {
    const original = (await catalog().get(fileId))!;
    const response = await request({ confirmMove: true });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ matched: true, previousVersionId: "default", versionId });
    const renamed = (await catalog().get(fileId))!;
    expect(renamed).toMatchObject({ itemKey: movieId, versionId, libraryId });
    expect(renamed.path).toBe(join(root, "movies", "Fixture Movie (2024)", "Fixture Movie (2024) 2160p - 4K HDR.mkv"));
    await expect(readFile(original.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(renamed.path, "utf8")).toBe("unchanged video bytes");
    expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: null,
      versionAcquisitions: { default: { acquiredGuid: null, acquisitionState: "wanted" }, [versionId]: { acquiredGuid: `file:${fileId}`, acquisitionState: "available" } } });
    const wanted = await app.inject({ method: "GET", url: "/api/v1/acquisition/wanted", headers });
    expect(wanted.statusCode, wanted.body).toBe(200);
    expect(wanted.json().items).toEqual([expect.objectContaining({ id: movieId, versionId: "default", state: "missing" })]);
    const serving = kernel.container.resolve(servingCap);
    await serving.invoke("set-viewer", { userId: "viewer", libraries: ["*"] });
    const negotiation = await serving.invoke("negotiate", { userId: "viewer", fileId, versionId,
      capabilities: { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"], canDirectSubtitles: [] } }) as any;
    expect(negotiation).toMatchObject({ versionId, versions: [expect.objectContaining({ fileId, id: versionId })] });
    await serving.invoke("close-session", { sessionId: negotiation.decision.sessionId });
    const audit = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "managed-media.file.moved").execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUsername: "admin", targetType: "movie", targetId: movieId });
    expect(JSON.parse(audit[0]!.detail)).toEqual({ fileId, versionId, oldVersionId: "default", newVersionId: versionId,
      oldPath: original.path, newPath: renamed.path });
    const rename = await new FileMaintenance(kernel.db, library, kernel.container, kernel.scheduler, kernel.bus).preview(libraryId, "rename");
    expect(rename.items).toEqual([expect.objectContaining({ fileId, versionId, destination: join("Fixture Movie (2024)", "Fixture Movie (2024) 2160p - 4K HDR.mkv") })]);
    await kernel.supervisor.unmount(moviePlugin);
    await kernel.supervisor.mount(manifest(moviePlugin, movieCap, "plugins/movies/dist/plugin.js"), {});
    expect(await movies().invoke("scan", {})).toMatchObject({ wanted: [expect.objectContaining({ movieId, versionId: "default" })] });
  });

  it("requires explicit confirmation", async () => {
    const response = await request({});
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/needs confirmation/);
    await assertKept();
  });

  it("rejects a version that is not wanted", async () => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"] });
    const response = await request({ confirmMove: true });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error).toMatch(/not wanted/);
    await assertKept();
  });

  it("rejects an occupied target version", async () => {
    await catalog().put({ libraryId, itemKey: movieId, versionId, path: join(root, "movies", "occupied.mkv"), quality: "2160p", method: "existing", sourceHash: "occupied" });
    const response = await request({});
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/already has a file/);
    await assertKept();
  });

  it("rejects a version move to another movie", async () => {
    const otherMovie = (await movies().invoke("add-movie", { title: "Another Movie", year: 2024,
      destinationLibraryId: libraryId, wantedVersionProfileIds: ["default", versionId] }) as { movieId: string }).movieId;
    const response = await app.inject({ method: "POST", url: `/api/v1/acquisition/managed/movie/${otherMovie}/match`, headers,
      payload: { fileId, versionId, confirmMove: true } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/another title or version/);
    await assertKept();
  });

  it("allows Default-to-Default correction to another movie", async () => {
    const otherMovie = (await movies().invoke("add-movie", { title: "Correct Movie", year: 2024,
      destinationLibraryId: libraryId }) as { movieId: string }).movieId;
    const response = await app.inject({ method: "POST", url: `/api/v1/acquisition/managed/movie/${otherMovie}/match`, headers,
      payload: { fileId, versionId: "default" } });
    expect(response.statusCode, response.body).toBe(200);
    expect(await catalog().get(fileId)).toMatchObject({ itemKey: otherMovie, versionId: "default" });
  });

  it("rejects files outside the target destination library", async () => {
    await new VersionProfiles(kernel.db).save({ ...profile(), destinationLibraryId: otherLibraryId }, versionId);
    const response = await request({ confirmMove: true });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/outside this version's destination library/);
    await assertKept();
  });

  it.each(["default", "named"])("rejects moves from a named version to %s", async target => {
    const sourceVersion = (await new VersionProfiles(kernel.db).save({ ...profile(), name: "Standard HD" })).id;
    await kernel.db.updateTable("media_catalog").set({ versionId: sourceVersion }).where("fileId", "=", fileId).execute();
    await movies().invoke("update-movie", { movieId, destinationLibraryId: libraryId, wantedVersionProfileIds: ["default", sourceVersion, versionId] });
    const response = await request({ versionId: target === "default" ? "default" : versionId, confirmMove: true });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/another title or version/);
    expect((await catalog().get(fileId))?.versionId).toBe(sourceVersion);
  });

  it("keeps series restricted to Default", async () => {
    kernel.container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async () => ({}) });
    const response = await app.inject({ method: "POST", url: "/api/v1/acquisition/managed/series/series-example/match", headers,
      payload: { fileId, episodeKey: "S01E01", versionId, confirmMove: true } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/Series support only the default/);
    await assertKept();
  });

  it("does not require confirmation for unidentified files", async () => {
    await kernel.db.updateTable("media_catalog").set({ itemKey: "existing:scan" }).where("fileId", "=", fileId).execute();
    const response = await request({});
    expect(response.statusCode, response.body).toBe(200);
    expect(await catalog().get(fileId)).toMatchObject({ itemKey: movieId, versionId });
  });

  it("keeps Default acquired when another Default file remains", async () => {
    const remaining = (await catalog().put({ libraryId, itemKey: movieId, path: join(root, "movies", "remaining.mkv"), quality: "1080p", method: "existing", sourceHash: "remaining" })).record;
    expect((await request({ confirmMove: true })).statusCode).toBe(200);
    expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: `file:${remaining.fileId}`,
      versionAcquisitions: { default: { acquiredGuid: `file:${remaining.fileId}`, acquisitionState: "available" } } });
    expect(await movies().invoke("scan", {})).toMatchObject({ wanted: [] });
  });

  it("does not add Default to Wanted after its assignment was removed", async () => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: [versionId] });
    expect((await request({ confirmMove: true })).statusCode).toBe(200);
    expect(await movies().invoke("scan", {})).toMatchObject({ wanted: [] });
  });

  it("requires administrator access", async () => {
    const viewer = await kernel.auth.createUser("viewer", "fixture-password", "viewer");
    const session = await kernel.auth.createSession(viewer);
    const response = await app.inject({ method: "POST", url: `/api/v1/acquisition/managed/movie/${movieId}/match`,
      headers: { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken },
      payload: { fileId, versionId, confirmMove: true } });
    expect(response.statusCode).toBe(403);
    await assertKept();
  });

  it("keeps installed release exclusions after a move and a later rename", async () => {
    const jobs = new DownloadJobStore(kernel.db);
    const sourceRef = `sha256:${"a".repeat(64)}`;
    const job = (await jobs.create({ itemKey: movieId, title: "Fixture Movie", source: "torrent",
      providerPluginId: "fixture", providerJobId: "imported-job", sourceRef })).record;
    await jobs.updateProgress(job.jobId, { state: "completed", progressPercent: 100 });
    await jobs.recordImportHandoff(job.jobId, (await catalog().get(fileId))!.path);
    await jobs.remove(job.jobId);
    expect(await jobs.siblingSourceRefs(movieId, versionId)).toEqual([sourceRef]);
    expect((await request({ confirmMove: true })).statusCode).toBe(200);
    expect(await jobs.siblingSourceRefs(movieId, "default")).toEqual([sourceRef]);
    expect(await jobs.siblingSourceRefs(movieId, versionId)).toEqual([]);
    await new VersionProfiles(kernel.db).save({ ...profile(), name: "4K Cinema" }, versionId);
    const maintenance = new FileMaintenance(kernel.db, library, kernel.container, kernel.scheduler, kernel.bus);
    const plan = await maintenance.preview(libraryId, "rename");
    expect(await maintenance.run(libraryId, "rename", "move-rename-test", plan.token)).toMatchObject({ state: "succeeded", counts: { renamed: 1 } });
    expect((await jobs.get(job.jobId))?.importHandoffPath).toBe((await catalog().get(fileId))?.path);
    expect(await jobs.siblingSourceRefs(movieId, "default")).toEqual([sourceRef]);
    // Acquisition history retains the originally requested version.
    expect((await jobs.get(job.jobId))?.versionId).toBe("default");
  });
  async function importedDefault(withHistory = false) {
    const importer = kernel.container.resolve("dev.tantalar.capability.importer");
    await importer.invoke("configure-roots", { importRoots: [join(root, "movies"), join(root, "other")], sourceRoots: [root] });
    if (withHistory) {
      const sourcePath = join(root, "older-480p.mkv");
      await writeFile(sourcePath, "older imported video");
      await importer.invoke("import", { itemKey: movieId, versionId: "default", title: "Fixture Movie", year: 2024,
        quality: "480p", sourcePath, destinationRoot: join(root, "movies"), mode: "copy", kind: "movie" });
    }
    const sourcePath = join(root, "original-720p.mkv");
    await writeFile(sourcePath, "original imported video");
    const result = await importer.invoke("import", { itemKey: movieId, versionId: "default", title: "Fixture Movie", year: 2024,
      quality: "720p", sourcePath, destinationRoot: join(root, "movies"), mode: "copy", kind: "movie" }) as any;
    await kernel.db.updateTable("media_catalog").set({ path: result.destinationPath, quality: "720p", sourceHash: result.sourceHash })
      .where("fileId", "=", fileId).execute();
    return importer;
  }

  it.each([
    { rename: false, quality: "1080p", destination: "movies" },
    { rename: true, quality: "1080p", destination: "movies" },
    { rename: false, quality: "720p", destination: "movies" },
    { rename: false, quality: "720p", destination: "other" },
    { rename: true, quality: "480p", destination: "other" },
  ])("preserves a moved import during a new Default import ($rename, $quality, $destination)", async ({ rename, quality, destination }) => {
    const importer = await importedDefault(quality === "1080p");
    expect((await request({ confirmMove: true })).statusCode).toBe(200);
    const duplicate = await importer.invoke("import", { itemKey: movieId, versionId, versionName: "4K HDR", title: "Fixture Movie", year: 2024,
      quality: "720p", sourcePath: join(root, "original-720p.mkv"), destinationRoot: join(root, "movies"), mode: "copy", kind: "movie" });
    expect(duplicate).toMatchObject({ versionId, deduplicated: true });
    const maintenance = new FileMaintenance(kernel.db, library, kernel.container, kernel.scheduler, kernel.bus);
    if (rename) {
      const plan = await maintenance.preview(libraryId, "rename");
      expect(await maintenance.run(libraryId, "rename", "ledger-move-rename", plan.token)).toMatchObject({ state: "succeeded" });
    }
    const moved = (await catalog().get(fileId))!;
    const plan = await importer.invoke("rename-plan", { versionNames: { [versionId]: "4K HDR" } }) as any;
    expect(plan.plan).toEqual([expect.objectContaining({ itemKey: movieId, versionId, currentPath: moved.path })]);
    // Verify the new version also survives importer restart.
    await kernel.supervisor.unmount("dev.tantalar.plugin.library");
    await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", "dev.tantalar.capability.importer", "plugins/library/dist/plugin.js"),
      { importRoots: [join(root, "movies"), join(root, "other")], sourceRoots: [root] });
    const sourcePath = join(root, "new-default.mkv");
    await writeFile(sourcePath, "new Default video");
    const result = await kernel.container.resolve("dev.tantalar.capability.importer").invoke("import", {
      itemKey: movieId, versionId: "default", existingPath: null, title: "Fixture Movie", year: 2024, quality, sourcePath,
      destinationRoot: join(root, destination), mode: "copy", kind: "movie",
    }) as any;
    expect(result).toMatchObject({ upgraded: false, deduplicated: false });
    expect(result.replacedPath).toBeUndefined();
    expect(await readFile(result.destinationPath, "utf8")).toBe("new Default video");
    await catalog().put({ libraryId: destination === "movies" ? libraryId : otherLibraryId, itemKey: movieId, versionId: "default",
      path: result.destinationPath, quality, method: result.method, sourceHash: result.sourceHash });
    expect(await readFile(moved.path, "utf8")).toBe("original imported video");
    expect(await catalog().get(fileId)).toMatchObject({ path: moved.path, versionId });
    expect(await catalog().findByItemKey(movieId)).toHaveLength(2);
  });

  it.each(["720p", "1080p"])("imports a new %s Default through kernel reconciliation after moving an upgraded file", async quality => {
    await importedDefault(true);
    await movies().invoke("update-movie", { movieId, destinationLibraryId: libraryId });
    expect((await request({ confirmMove: true })).statusCode).toBe(200);
    const moved = (await catalog().get(fileId))!;
    const sourcePath = join(root, "other", "download-1080p.mkv");
    await writeFile(sourcePath, "new kernel Default video");
    kernel.container.register({ pluginId: "move-fixture-client", capability: "dev.tantalar.capability.download-client", invoke: async operation => {
      if (operation === "status") return { downloadId: "new-default", itemKey: movieId, state: "completed", progressPercent: 100, sizeBytes: 24 };
      if (operation === "completed-files") return { files: [{ path: sourcePath, sizeBytes: 24 }] };
      return { removed: true };
    } });
    const jobs = new DownloadJobStore(kernel.db);
    const job = (await jobs.create({ itemKey: movieId, title: `Fixture Movie 2024 ${quality}`, source: "torrent",
      providerPluginId: "move-fixture-client", providerJobId: "new-default", sourceRef: `sha256:${"c".repeat(64)}` })).record;
    await syncQueue();
    expect(await jobs.get(job.jobId)).toMatchObject({ removed: true, importHandoffPath: expect.any(String) });
    expect(await readFile(moved.path, "utf8")).toBe("original imported video");
    expect(await catalog().findByItemKey(movieId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ fileId, versionId, path: moved.path }), expect.objectContaining({ versionId: "default", quality }),
    ]));
  });

  it.each(["before", "after"])("restores catalog, ledger, and acquired state when movie IPC fails %s mutation", async phase => {
    const importer = await importedDefault();
    const original = (await catalog().get(fileId))!;
    const provider = movies();
    const invoke = provider.invoke.bind(provider);
    let fail = true;
    const spy = vi.spyOn(provider, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "move-acquired" && fail) {
        fail = false;
        if (phase === "after") await invoke(operation, payload);
        throw new Error("fixture move IPC failure");
      }
      return invoke(operation, payload);
    });
    try {
      expect((await request({ confirmMove: true })).statusCode).toBe(503);
      await assertKept();
      expect(await catalog().get(fileId)).toEqual(original);
      expect(await importer.invoke("library", {})).toMatchObject({ items: [expect.objectContaining({ path: original.path, versionId: "default" })] });
      expect((await request({ confirmMove: true })).statusCode).toBe(200);
      expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: null });
      const audit = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "managed-media.file.moved").execute();
      expect(audit).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });

  it("restores the catalog and ledger when importer IPC fails after mutation", async () => {
    const importer = await importedDefault();
    const invoke = importer.invoke.bind(importer);
    let fail = true;
    const spy = vi.spyOn(importer, "invoke").mockImplementation(async (operation, payload) => {
      const result = await invoke(operation, payload);
      if (operation === "set-file-version" && fail) { fail = false; throw new Error("fixture ledger IPC failure"); }
      return result;
    });
    try {
      expect((await request({ confirmMove: true })).statusCode).toBe(503);
      await assertKept();
      expect(await importer.invoke("library", {})).toMatchObject({ items: [expect.objectContaining({ versionId: "default" })] });
      expect((await request({ confirmMove: true })).statusCode).toBe(200);
    } finally { spy.mockRestore(); }
  });

  it("repairs a stale Default marker on a confirmed retry and audits a move", async () => {
    const importer = await importedDefault();
    await kernel.db.updateTable("media_catalog").set({ versionId }).where("fileId", "=", fileId).execute();
    const response = await request({ confirmMove: true });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ previousVersionId: "default", versionId });
    expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: null });
    expect(await importer.invoke("library", {})).toMatchObject({ items: [expect.objectContaining({ versionId })] });
    expect(await kernel.db.selectFrom("audit_log").select("action").where("targetId", "=", movieId).execute())
      .toEqual([{ action: "managed-media.file.moved" }]);
  });

  it.each(["queued", "completed"] as const)("refuses a move while a target download is %s", async state => {
    const jobs = new DownloadJobStore(kernel.db);
    const job = (await jobs.create({ itemKey: movieId, versionId, title: "Fixture Movie", source: "torrent",
      providerPluginId: "fixture", providerJobId: "target-job", sourceRef: `sha256:${"b".repeat(64)}` })).record;
    if (state === "completed") await jobs.updateProgress(job.jobId, { state });
    const response = await request({});
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/download.*version|version.*download/i);
    await assertKept();
  });

  it("refuses a move during a named import and keeps both files in their own versions", async () => {
    const importer = await importedDefault();
    const sourcePath = join(root, "target-download.mkv");
    await writeFile(sourcePath, "target imported video");
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const importWork = library.exclusive(libraryId, async () => {
      await barrier;
      const result = await importer.invoke("import", { itemKey: movieId, versionId, versionName: "4K HDR", title: "Fixture Movie", year: 2024,
        quality: "2160p", sourcePath, destinationRoot: join(root, "movies"), mode: "copy", kind: "movie" }) as any;
      await catalog().put({ libraryId, itemKey: movieId, versionId, path: result.destinationPath,
        quality: "2160p", method: result.method, sourceHash: result.sourceHash });
    });
    try {
      const response = await request({ confirmMove: true });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toMatch(/work is already running/);
      await assertKept();
    } finally { release(); await importWork; }
    expect((await request({ confirmMove: true })).statusCode).toBe(409);
    expect((await catalog().findByItemKey(movieId)).filter(file => file.versionId === versionId)).toHaveLength(1);
  });

  it("keeps the assignment unchanged while the importer is unavailable", async () => {
    await importedDefault();
    await kernel.supervisor.unmount("dev.tantalar.plugin.library");
    const response = await request({ confirmMove: true });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatch(/importer is unavailable/);
    await assertKept();
  });

  it("holds the library lock through move IPC so a scan cannot interleave", async () => {
    const provider = movies();
    const invoke = provider.invoke.bind(provider);
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(provider, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "move-acquired") { entered(); await barrier; }
      return invoke(operation, payload);
    });
    const moving = request({ confirmMove: true }).then(response => response);
    try {
      await started;
      await expect(library.rescan(libraryId)).rejects.toThrow(/work is already running/);
    } finally { release(); await moving; spy.mockRestore(); }
    expect((await catalog().get(fileId))?.versionId).toBe(versionId);
  });

  it("previews both names and refuses an occupied rename target without confirmation", async () => {
    const before = (await catalog().get(fileId))!;
    const preview = await request({ previewMove: true });
    expect(preview.statusCode, preview.body).toBe(200);
    const rename = preview.json().rename;
    expect(rename.source).toBe(before.path);
    expect(rename.destination).toMatch(/2160p - 4K HDR\.mkv$/);
    expect(await catalog().get(fileId)).toEqual(before);
    await mkdir(join(root, "movies", "Fixture Movie (2024)"), { recursive: true });
    await writeFile(rename.destination, "keep occupied target");
    const response = await request({});
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/already exists/);
    await assertKept();
    expect(await readFile(before.path, "utf8")).toBe("unchanged video bytes");
    expect(await readFile(rename.destination, "utf8")).toBe("keep occupied target");
  });

  it("does not move a movie away from its subtitle file", async () => {
    const before = (await catalog().get(fileId))!;
    const subtitle = before.path.replace(/\.mkv$/, ".en.srt");
    await writeFile(subtitle, "subtitle");
    const refused = await request({ confirmMove: true });
    // The video and its subtitles are still together.
    expect(await readFile(before.path, "utf8").catch(() => "moved away")).toBe("unchanged video bytes");
    expect(await readFile(subtitle, "utf8")).toBe("subtitle");
    expect(refused.statusCode, refused.body).toBe(409);
    const response = await request({ previewMove: true });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toMatch(/subtitles/);
    expect(await catalog().get(fileId)).toEqual(before);
  });

  it("finishes a move interrupted between link and unlink", async () => {
    const before = (await catalog().get(fileId))!;
    const target = (await request({ previewMove: true })).json().rename.destination;
    await mkdir(join(root, "movies", "Fixture Movie (2024)"));
    await link(before.path, target);
    expect((await lstat(before.path)).ino).toBe((await lstat(target)).ino);
    const response = await request({ confirmMove: true });
    expect(response.statusCode, response.body).toBe(200);
    await expect(lstat(before.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(target, "utf8")).toBe("unchanged video bytes");
    expect(await catalog().get(fileId)).toMatchObject({ path: target, versionId });
  });

  it.each(["new", "existing", "populated"])("cleans only an empty folder created by an undone move (%s)", async folder => {
    const directory = join(root, "movies", "Fixture Movie (2024)");
    if (folder === "existing") await mkdir(directory);
    const provider = movies(), invoke = provider.invoke.bind(provider);
    const spy = vi.spyOn(provider, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "move-acquired") {
        if (folder === "populated") await writeFile(join(directory, "keep.txt"), "keep");
        throw new Error("fixture movie outage");
      }
      return invoke(operation, payload);
    });
    try {
      expect((await request({ confirmMove: true })).statusCode).toBe(503);
      await assertKept();
      if (folder === "new") await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
      else expect((await lstat(directory)).isDirectory()).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it("restores every move record when directory cleanup fails", async () => {
    const before = (await catalog().get(fileId))!;
    const importer = kernel.container.resolve("dev.tantalar.capability.importer");
    await importer.invoke("configure-roots", { importRoots: [join(root, "movies"), join(root, "other")] });
    await importer.invoke("register-existing", { itemKey: movieId, path: before.path, quality: "2160p" });
    const provider = movies(), invoke = provider.invoke.bind(provider);
    const movieSpy = vi.spyOn(provider, "invoke").mockImplementation(async (operation, payload) => {
      const result = await invoke(operation, payload);
      if (operation === "move-acquired") throw new Error("fixture lost move response");
      return result;
    });
    const cleanupSpy = vi.spyOn(filesystem, "rmdir").mockRejectedValueOnce(Object.assign(new Error("fixture directory cleanup failure"), { code: "EACCES" }));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await request({ confirmMove: true });
      expect(response.statusCode, response.body).toBe(503);
      expect(response.json().error).not.toContain("could not be fully restored");
      expect(await catalog().get(fileId)).toEqual(before);
      await assertKept();
      expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ versionAcquisitions: { [versionId]: { acquiredGuid: null } } });
      expect(await readFile(before.path, "utf8")).toBe("unchanged video bytes");
      expect(await importer.invoke("library", {})).toMatchObject({ items: [expect.objectContaining({ path: before.path, versionId: "default" })] });
      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(
        "Move recovery could not remove an empty directory.", expect.any(String), "fixture directory cleanup failure",
      );
    } finally { movieSpy.mockRestore(); cleanupSpy.mockRestore(); warning.mockRestore(); }
  });

  it("rejects a confirmation without the reviewed destination before mutation", async () => {
    const before = (await catalog().get(fileId))!;
    const response = await send({ confirmMove: true });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/Preview the move/);
    expect(await catalog().get(fileId)).toEqual(before);
    expect(await readFile(before.path, "utf8")).toBe("unchanged video bytes");
  });

  it("rejects a changed reviewed destination before mutation", async () => {
    const before = (await catalog().get(fileId))!;
    const response = await request({ confirmMove: true, expectedPath: join(root, "wrong-target.mkv") });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/target file name changed/);
    expect(await catalog().get(fileId)).toEqual(before);
  });

  it("audits a committed move before a failed serving refresh and returns a warning", async () => {
    const refresh = vi.spyOn(library, "refreshCatalogEntry").mockRejectedValueOnce(new Error("fixture serving outage"));
    try {
      const response = await request({ confirmMove: true });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().warnings).toEqual([expect.stringMatching(/playback catalog could not refresh/)]);
      expect(await kernel.db.selectFrom("audit_log").select("action").where("targetId", "=", movieId).execute())
        .toEqual([{ action: "managed-media.file.moved" }]);
      expect((await catalog().get(fileId))?.versionId).toBe(versionId);
    } finally { refresh.mockRestore(); }
  });

  it("returns immediate busy refusal while an import in another library is running", async () => {
    const importer = await importedDefault();
    const before = (await catalog().get(fileId))!;
    const sourcePath = join(root, "slow-import.mkv");
    await writeFile(sourcePath, "slow import video");
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const put = PluginDocumentStore.prototype.put;
    let block = true;
    const spy = vi.spyOn(PluginDocumentStore.prototype, "put").mockImplementation(async function(pluginId, key, doc) {
      if (pluginId === "dev.tantalar.plugin.library" && block) { block = false; entered(); await barrier; }
      return put.call(this, pluginId, key, doc);
    });
    const importing = importer.invoke("import", { itemKey: "movie-other", versionId: "default", title: "Other", year: 2024,
      quality: "720p", sourcePath, destinationRoot: join(root, "other"), mode: "copy", kind: "movie" });
    try {
      await started;
      expect(await importer.invoke("set-file-version", { path: before.path, versionId })).toEqual({ busy: true });
      const response = await request({ confirmMove: true });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error).toBe("An import is running. Try again when it finishes.");
      expect(await catalog().get(fileId)).toEqual(before);
      await assertKept();
    } finally { release(); await importing; spy.mockRestore(); }
  });

  it.each(["rename", "ledger"])("waits for another library's import during %s recovery", async phase => {
    const importer = await importedDefault(), importInvoke = importer.invoke.bind(importer);
    const before = (await catalog().get(fileId))!;
    const sourcePath = join(root, "recovery-import.mkv");
    await writeFile(sourcePath, "other library bytes");
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let block = false, importing: Promise<unknown> | undefined;
    const put = PluginDocumentStore.prototype.put;
    const putSpy = vi.spyOn(PluginDocumentStore.prototype, "put").mockImplementation(async function(pluginId, key, doc) {
      if (pluginId === "dev.tantalar.plugin.library" && block) { block = false; entered(); await barrier; }
      return put.call(this, pluginId, key, doc);
    });
    const interrupt = async () => {
      block = true;
      importing = importInvoke("import", { itemKey: "movie-recovery-other", title: "Recovery Other", year: 2024,
        quality: "720p", sourcePath, destinationRoot: join(root, "other"), mode: "copy", kind: "movie" });
      await started;
      expect(await importInvoke("file-work-status", {})).toEqual({ busy: true });
      setTimeout(release, 150);
      throw new Error("fixture move IPC failure");
    };
    const provider = movies(), movieInvoke = provider.invoke.bind(provider);
    const movieSpy = vi.spyOn(provider, "invoke").mockImplementation(async (operation, payload) => {
      if (phase === "rename" && operation === "move-acquired") return interrupt();
      return movieInvoke(operation, payload);
    });
    let failLedger = phase === "ledger";
    const importSpy = vi.spyOn(importer, "invoke").mockImplementation(async (operation, payload) => {
      const result = await importInvoke(operation, payload);
      if (operation === "set-file-version" && failLedger) { failLedger = false; return interrupt(); }
      return result;
    });
    try {
      const response = await request({ confirmMove: true });
      expect(response.statusCode, response.body).toBe(503);
      expect(response.json().error).not.toContain("could not be fully restored");
      await assertKept();
      expect(await catalog().get(fileId)).toEqual(before);
      expect(await importInvoke("library", {})).toMatchObject({ items: expect.arrayContaining([
        expect.objectContaining({ itemKey: movieId, path: before.path, versionId: "default" }),
      ]) });
    } finally { release?.(); await importing; movieSpy.mockRestore(); importSpy.mockRestore(); putSpy.mockRestore(); }
  });

  it("bounds recovery waits without queueing a later ledger mutation", async () => {
    const importer = await importedDefault();
    const before = (await catalog().get(fileId))!;
    const sourcePath = join(root, "held-import.mkv");
    await writeFile(sourcePath, "held import bytes");
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const put = PluginDocumentStore.prototype.put;
    let block = true;
    const spy = vi.spyOn(PluginDocumentStore.prototype, "put").mockImplementation(async function(pluginId, key, doc) {
      if (pluginId === "dev.tantalar.plugin.library" && block) { block = false; entered(); await barrier; }
      return put.call(this, pluginId, key, doc);
    });
    const importing = importer.invoke("import", { itemKey: "movie-held", title: "Held", year: 2024,
      quality: "720p", sourcePath, destinationRoot: join(root, "other"), mode: "copy", kind: "movie" });
    try {
      await started;
      const start = Date.now();
      expect(await importer.invoke("set-file-version", { path: before.path, versionId, recovery: true, waitMs: 300 })).toEqual({ busy: true });
      expect(Date.now() - start).toBeGreaterThanOrEqual(250);
    } finally { release(); await importing; spy.mockRestore(); }
    expect(await importer.invoke("library", {})).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ itemKey: movieId, path: before.path, versionId: "default" }),
    ]) });
  });

  it("recovers an upgrade written before the catalog commit after importer restart", async () => {
    const importer = await importedDefault();
    const old = (await catalog().get(fileId))!;
    const sourcePath = join(root, "other", "crash-upgrade.mkv");
    const bytes = "recovered upgraded video";
    await writeFile(sourcePath, bytes);
    const imported = await importer.invoke("import", { itemKey: movieId, versionId: "default", existingPath: old.path,
      title: "Fixture Movie", year: 2024, quality: "1080p", sourcePath, destinationRoot: join(root, "movies"), mode: "copy", kind: "movie" }) as any;
    expect(imported.upgraded).toBe(true);
    await expect(readFile(old.path)).rejects.toMatchObject({ code: "ENOENT" });
    await kernel.supervisor.unmount("dev.tantalar.plugin.library");
    await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", "dev.tantalar.capability.importer", "plugins/library/dist/plugin.js"),
      { importRoots: [join(root, "movies"), join(root, "other")], sourceRoots: [root] });
    const restored = kernel.container.resolve("dev.tantalar.capability.importer");
    expect(await restored.invoke("register-existing", { itemKey: movieId, versionId: "default", path: old.path, quality: "720p" })).toEqual({ registered: false });
    const retry = await restored.invoke("import", { itemKey: movieId, versionId: "default", existingPath: old.path,
      title: "Fixture Movie", year: 2024, quality: "1080p", sourcePath, destinationRoot: join(root, "movies"), mode: "copy", kind: "movie" }) as any;
    expect(retry).toMatchObject({ destinationPath: imported.destinationPath, deduplicated: true });
    expect(await readFile(retry.destinationPath, "utf8")).toBe(bytes);
    await movies().invoke("update-movie", { movieId, destinationLibraryId: libraryId });
    kernel.container.register({ pluginId: "crash-fixture-client", capability: "dev.tantalar.capability.download-client", invoke: async operation => {
      if (operation === "status") return { downloadId: "crash-retry", itemKey: movieId, state: "completed", progressPercent: 100, sizeBytes: Buffer.byteLength(bytes) };
      if (operation === "completed-files") return { files: [{ path: sourcePath, sizeBytes: Buffer.byteLength(bytes) }] };
      return { removed: true };
    } });
    const jobs = new DownloadJobStore(kernel.db);
    const job = (await jobs.create({ itemKey: movieId, title: "Fixture Movie 2024 1080p", source: "torrent",
      providerPluginId: "crash-fixture-client", providerJobId: "crash-retry", sourceRef: `sha256:${"d".repeat(64)}` })).record;
    await syncQueue();
    expect(await jobs.get(job.jobId)).toMatchObject({ removed: true, importHandoffPath: retry.destinationPath });
    expect(await catalog().get(fileId)).toBeNull();
    expect(await catalog().findByItemKey(movieId)).toEqual([expect.objectContaining({ versionId: "default", path: retry.destinationPath, quality: "1080p" })]);
  });

  it.each(["before", "after"])("preserves a new Default marker written %s the move mutation", async phase => {
    const before = (await catalog().get(fileId))!;
    const provider = movies(), invoke = provider.invoke.bind(provider);
    const nextPath = join(root, "other", "new-default.mkv");
    await writeFile(nextPath, "new Default video");
    let nextId = "";
    const spy = vi.spyOn(provider, "invoke").mockImplementation(async (operation, payload) => {
      if (operation !== "move-acquired") return invoke(operation, payload);
      if (phase === "after") await invoke(operation, payload);
      const next = (await catalog().put({ libraryId: otherLibraryId, itemKey: movieId, versionId: "default", path: nextPath,
        quality: "1080p", method: "existing", sourceHash: "new-default" })).record;
      nextId = next.fileId;
      await invoke("mark-acquired", { movieId, guid: `file:${nextId}` });
      if (phase === "after") throw new Error("fixture lost response after concurrent Default import");
      return invoke(operation, payload);
    });
    try {
      const response = await request({ confirmMove: true });
      expect(response.statusCode).toBe(phase === "after" ? 503 : 200);
      expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: `file:${nextId}` });
      if (phase === "after") {
        expect(await catalog().get(fileId)).toEqual(before);
        expect(await readFile(before.path, "utf8")).toBe("unchanged video bytes");
      }
      const events = await kernel.bus.read({ typePrefix: "dev.tantalar.event.movie.acquired" });
      const moved = events.filter(event => (event.payload as any).versionId === versionId);
      expect(moved).toHaveLength(phase === "after" ? 0 : 1);
    } finally { spy.mockRestore(); }
  });

  it("reports failed compensation and both recovery paths", async () => {
    const before = (await catalog().get(fileId))!;
    const target = (await request({ previewMove: true })).json().rename.destination;
    const provider = movies(), invoke = provider.invoke.bind(provider);
    const spy = vi.spyOn(provider, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "restore-acquisitions") throw new Error("fixture compensation outage");
      if (operation === "move-acquired") { await invoke(operation, payload); throw new Error("fixture lost response"); }
      return invoke(operation, payload);
    });
    try {
      const response = await request({ confirmMove: true });
      expect(response.statusCode).toBe(503);
      expect(response.json().error).toContain("could not be fully restored");
      expect(response.json().error).toContain(before.path);
      expect(response.json().error).toContain(target);
      expect(await readFile(before.path, "utf8")).toBe("unchanged video bytes");
      const events = await kernel.bus.read({ typePrefix: "dev.tantalar.event.movie.acquired" });
      expect(events.filter(event => (event.payload as any).versionId === versionId)).toHaveLength(0);
    } finally { spy.mockRestore(); }
  });

  it("keeps the renamed file reachable and reports both paths when rename-back fails", async () => {
    const before = (await catalog().get(fileId))!;
    const target = (await request({ previewMove: true })).json().rename.destination;
    const provider = movies(), invoke = provider.invoke.bind(provider);
    const importer = kernel.container.resolve("dev.tantalar.capability.importer"), importInvoke = importer.invoke.bind(importer);
    const movieSpy = vi.spyOn(provider, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "move-acquired") throw new Error("fixture movie outage");
      return invoke(operation, payload);
    });
    const importSpy = vi.spyOn(importer, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "rename-file" && payload.source === target) throw new Error("fixture rename-back failure");
      return importInvoke(operation, payload);
    });
    try {
      const response = await request({ confirmMove: true });
      expect(response.statusCode).toBe(503);
      expect(response.json().error).toContain(before.path);
      expect(response.json().error).toContain(target);
      expect(response.json().error).toContain("Retry the move");
      const detail = await app.inject({ method: "GET", url: `/api/v1/acquisition/managed/movie/${movieId}`, headers });
      expect(detail.json().item.acquiredGuid).toBe(`file:${fileId}`);
      expect(await catalog().get(fileId)).toMatchObject({ path: target, versionId });
      expect(await readFile(target, "utf8")).toBe("unchanged video bytes");
    } finally { movieSpy.mockRestore(); importSpy.mockRestore(); }
    const retry = await request({ confirmMove: true });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: null });
  });

});

/** Imports run in the background, one at a time: sync, then let each completed job import. */
async function syncQueue() {
  for (let pass = 0; pass < 3; pass++) {
    await kernel.scheduler.runNow("core::download-sync");
    await kernel.queueOwners.drain();
  }
}
